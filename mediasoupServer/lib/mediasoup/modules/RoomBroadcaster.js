// RoomBroadcaster.js - Audio/video observer management and broadcasting

export class RoomBroadcaster {
    constructor(roomCore, peerManager) {
        this._roomCore = roomCore;
        this._peerManager = peerManager;
        this._lastSpeakingKey = '';
        this._lastSpeakingBroadcastAtMs = 0;

        this._setupAudioLevelObserver();
        this._setupActiveSpeakerObserver();
    }

    // broadcast the set of currently speaking peers to every joined
    // peer. Broadcasts fire when the speaking SET changes, plus a 1s
    // keepalive while speech continues (clients hold the state under a 1.5s
    // TTL, so the keepalive refreshes it and a dropped message cannot leave a
    // username stuck lit). A speaker holding the floor costs ~1 msg/s/room
    // instead of one per observer tick.
    _setupAudioLevelObserver() {
        this._roomCore.audioLevelObserver.on('volumes', (volumes) => {
            const speakingPeerIds = Array.from(new Set(
                volumes
                    .map((entry) => (entry?.producer?.appData?.peerId ?? ''))
                    .filter(Boolean)
            )).sort();
            this._broadcastSpeakingState(speakingPeerIds);
        });

        this._roomCore.audioLevelObserver.on('silence', () => {
            this._broadcastSpeakingState([]);
        });
    }

    _broadcastSpeakingState(speakingPeerIds) {
        const speakingKey = speakingPeerIds.join(',');
        const nowMs = Date.now();
        if (speakingKey === this._lastSpeakingKey && nowMs - this._lastSpeakingBroadcastAtMs < 1000) {
            return;
        }
        this._lastSpeakingKey = speakingKey;
        this._lastSpeakingBroadcastAtMs = nowMs;
        this._notifyJoinedPeers('voiceSpeakingState', {
            roomId: String(this._roomCore._roomId),
            speakingPeerIds
        });
    }

    _notifyJoinedPeers(event, data) {
        for (const peer of this._peerManager.getJoinedPeers()) {
            this._peerManager.notifyPeer(peer.id, event, data).catch(() => {
                // Error already logged in notifyPeer
            });
        }
    }

    _setupActiveSpeakerObserver() {
        this._roomCore.activeSpeakerObserver.on('dominantspeaker', (dominantSpeaker) => {
            // Currently just logging, but could be extended to notify peers
            // console.log('activeSpeakerObserver "dominantspeaker" event [producerId:%s]', dominantSpeaker.producer.id);
        });
    }
}

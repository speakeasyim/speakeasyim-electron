import BaseHandler from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { getSoundboardSoundMetadata, getSoundboardSettings } from '../../soundboardDb.js';
import { peerConnections } from '../../mediasoup/peerManager.js';
import { requireRoomAccess } from '../../conversationAccessService.js';
import { canonicalSoundboardPeerUserId, recordSoundboardBroadcastSkip, sendSoundboardRoomBroadcast } from '../../soundboardBroadcast.js';
import { consumeSoundboardTriggerCooldown } from '../../soundboardCooldown.js';
import { DEFAULT_SOUNDBOARD_SETTINGS } from '../../soundboardPolicy.js';
import { assertExactSocketData } from '../roomDtoValidation.js';

const TRIGGER_SOUNDBOARD_SOUND_FIELDS = Object.freeze(['roomId', 'soundId']);

function soundboardError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

export default class SoundboardTriggerHandler extends BaseHandler {
    constructor() {
        super();
        this.requiredPermissions = [];
        this.auditLog = false;
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_SOUNDBOARD_CONTROL;
    }

    getMetadata() {
        return {
            event: 'triggerSoundboardSound',
            category: 'soundboard',
            description: 'Trigger playback of a soundboard sound to all room peers',
            requiresAuth: true
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = assertExactSocketData(message, 'triggerSoundboardSound', TRIGGER_SOUNDBOARD_SOUND_FIELDS);
        if (typeof data.roomId !== 'string' || data.roomId.trim() !== data.roomId || data.roomId.length === 0) {
            throw soundboardError('BAD_REQUEST', 'roomId must be a canonical non-empty string');
        }
        if (!Number.isSafeInteger(data.soundId) || data.soundId < 1) {
            throw soundboardError('BAD_REQUEST', 'soundId must be a positive safe integer');
        }
    }

    async execute(socket, message, context) {
        const { soundId, roomId } = message.data || {};
        if (!soundId || !roomId) {
            throw new Error('Missing soundId or roomId');
        }

        const userId = context?.user?.id;
        if (!userId) {
            throw new Error('Authentication required');
        }
        await requireRoomAccess({ userId, roomId, action: 'view', surface: 'soundboard' });
        const peer = typeof socket.peerId === 'string' ? peerConnections.get(socket.peerId) : null;
        if (!peer || peer.socket !== socket || peer.roomId !== roomId) {
            throw soundboardError('FORBIDDEN', 'Soundboard trigger requires an active room join');
        }

        const sound = await getSoundboardSoundMetadata(soundId);
        if (!sound) {
            throw soundboardError('NOT_FOUND', 'Sound not found');
        }
        // Sound must be server-wide or belong to this room.
        if (sound.roomId && sound.roomId !== roomId) {
            throw soundboardError('NOT_FOUND', 'Sound not found in this room');
        }

        // Check settings
        const settings = await getSoundboardSettings(roomId) || {};

        // Check if soundboard is enabled for this room
        if (settings.enabled === false) {
            throw soundboardError('NOT_APPLICABLE', 'Soundboard is disabled for this room');
        }

        const cooldown = settings.cooldownMs ?? DEFAULT_SOUNDBOARD_SETTINGS.cooldownMs;
        await requireRoomAccess({ userId, roomId, action: 'view', surface: 'soundboard' });
        const currentPeer = typeof socket.peerId === 'string' ? peerConnections.get(socket.peerId) : null;
        if (!currentPeer || currentPeer.socket !== socket || currentPeer.roomId !== roomId) {
            throw soundboardError('FORBIDDEN', 'Soundboard trigger requires an active room join');
        }
        const now = Date.now();
        if (!consumeSoundboardTriggerCooldown({ userId, roomId, cooldownMs: cooldown, now })) {
            throw soundboardError('RATE_LIMIT_EXCEEDED', `Cooldown active (${cooldown}ms)`);
        }

        // Broadcast trigger event to all peers in the room
        const triggerPayload = {
            event: 'soundboardSoundTriggered',
            data: {
                soundId: sound.soundId,
                roomId,
                triggeredBy: userId,
                name: sound.name,
                mimeType: sound.mimeType,
                durationMs: sound.durationMs
            }
        };

        // Broadcast to all peers in the room via peerConnections
        const payloadStr = JSON.stringify(triggerPayload);
        const sentSockets = new Set();
        for (const [, peer] of peerConnections) {
            if (peer.roomId === roomId && peer.socket?.readyState === 1 && sentSockets.has(peer.socket)) {
                recordSoundboardBroadcastSkip({
                    userId: canonicalSoundboardPeerUserId(peer),
                    roomId,
                    surface: 'soundboard_trigger_broadcast',
                    skippedReason: 'duplicate_socket'
                });
                continue;
            }
            if (peer.roomId === roomId && peer.socket?.readyState === 1) {
                const result = await sendSoundboardRoomBroadcast({
                    socket: peer.socket,
                    userId: canonicalSoundboardPeerUserId(peer),
                    roomId,
                    payload: payloadStr,
                    surface: 'soundboard_trigger_broadcast'
                });
                if (result.sent) {
                    sentSockets.add(peer.socket);
                }
            }
        }

        await this.sendSuccess(socket, {
            event: 'soundboardTriggerAck',
            data: { success: true },
            id: message.id
        });
    }

}

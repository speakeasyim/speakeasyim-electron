import { SocketClientError } from '../SocketClientError.js';
import { EventEmitter } from 'events';
import Logger from '../Logger.js';
import config from '../../config.js';
import callManager from '../callManager.js';
import { assertExactConsumerRelationStateDTO } from '../../../shared/roomDtoContract.mjs';
import { retainedResourceRooms } from './roomManager.js';

// Import modular components
import { RoomCore } from './modules/RoomCore.js';
import { RoomPeerManager } from './modules/RoomPeerManager.js';
import { RoomTransportManager } from './modules/RoomTransportManager.js';
import { PRODUCE_TARGET_RETIRED, RoomMediaProducer } from './modules/RoomMediaProducer.js';
import {
    CONSUMER_TARGET_GONE_ERROR_CODE,
    RoomMediaConsumer
} from './modules/RoomMediaConsumer.js';
import { RoomBroadcaster } from './modules/RoomBroadcaster.js';
import { RoomScreenShareWatchManager } from './modules/RoomScreenShareWatchManager.js';
import { requireMediaRoomAccess } from '../socketHandlers/media/mediaRoomAccess.js';

const logger = new Logger('Room');

class Room extends EventEmitter {

    static async createRoom({
        mediasoupWorker = null,
        roomId,
        roomName,
        roomType = 'voice',
        isCallRoom,
        maxParticipants = null,
        maxFileSize = null,
        consumerReplicas = null
    }) {
        if (mediasoupWorker === null) {
            throw new Error('mediasoupWorker is required');
        }
        const normalizedRoomId = typeof roomId === 'string' ? roomId : '';
        const normalizedRoomName = typeof roomName === 'string' ? roomName.trim() : '';
        if (!normalizedRoomId) {
            throw new Error('Room.createRoom requires canonical roomId');
        }
        if (!normalizedRoomName) {
            throw new Error('Room.createRoom requires canonical roomName');
        }
        if (!['voice', 'text', 'forum'].includes(roomType)) {
            throw new Error('Room.createRoom requires roomType voice, text, or forum');
        }
        if (typeof isCallRoom !== 'boolean') {
            throw new Error('Room.createRoom requires boolean isCallRoom');
        }
        const normalizedMaxParticipants = Number(maxParticipants);
        if (!Number.isSafeInteger(normalizedMaxParticipants) || normalizedMaxParticipants <= 0) {
            throw new Error('Room.createRoom requires positive maxParticipants');
        }
        const normalizedMaxFileSize = Number(maxFileSize);
        if (!Number.isSafeInteger(normalizedMaxFileSize) || normalizedMaxFileSize <= 0) {
            throw new Error('Room.createRoom requires positive maxFileSize');
        }
        const normalizedConsumerReplicas = consumerReplicas === null
            ? 0
            : Number(consumerReplicas);
        if (!Number.isSafeInteger(normalizedConsumerReplicas) || normalizedConsumerReplicas < 0) {
            throw new Error('Room.createRoom requires non-negative consumerReplicas');
        }

        const routerOptions = {
            mediaCodecs: config.mediasoup.routerOptions.mediaCodecs
        };

        const mediasoupRouter = await mediasoupWorker.createRouter(routerOptions);

        try {
            const [audioLevelObserver, activeSpeakerObserver] = await Promise.all([
                mediasoupRouter.createAudioLevelObserver({
                    maxEntries: 16,
                    threshold: -55,
                    interval: 300
                }),
                mediasoupRouter.createActiveSpeakerObserver()
            ]);

            return new Room({
                roomId: normalizedRoomId,
                webRtcServer: mediasoupWorker.appData.webRtcServer,
                mediasoupWorkerPid: mediasoupWorker.pid,
                mediasoupWorker,
                mediasoupRouter,
                audioLevelObserver,
                activeSpeakerObserver,
                consumerReplicas: normalizedConsumerReplicas,
                roomName: normalizedRoomName,
                roomType,
                isCallRoom,
                maxParticipants: normalizedMaxParticipants,
                maxFileSize: normalizedMaxFileSize
            });
        } catch (error) {
            try {
                mediasoupRouter.close();
            } catch (cleanupError) {
                throw new AggregateError(
                    [error, cleanupError],
                    'Room creation and router cleanup failed',
                    { cause: error }
                );
            }
            throw error;
        }
    }

    constructor({
        roomId,
        webRtcServer,
        mediasoupWorkerPid,
        mediasoupWorker = null,
        mediasoupRouter,
        audioLevelObserver,
        activeSpeakerObserver,
        consumerReplicas,
        roomName,
        roomType = 'voice',
        isCallRoom,
        maxParticipants,
        maxFileSize
    }) {
        super();
        this.setMaxListeners(Infinity);
        const normalizedMaxFileSize = Number(maxFileSize);
        if (!Number.isSafeInteger(normalizedMaxFileSize) || normalizedMaxFileSize <= 0) {
            throw new Error('Room constructor requires positive maxFileSize');
        }
        const normalizedMaxParticipants = Number(maxParticipants);
        if (!Number.isSafeInteger(normalizedMaxParticipants) || normalizedMaxParticipants <= 0) {
            throw new Error('Room constructor requires positive maxParticipants');
        }
        if (typeof isCallRoom !== 'boolean') {
            throw new Error('Room constructor requires boolean isCallRoom');
        }

        // Initialize core room functionality
        this._core = new RoomCore({
            roomId,
            webRtcServer,
            mediasoupWorkerPid,
            mediasoupRouter,
            audioLevelObserver,
            activeSpeakerObserver,
            consumerReplicas,
            roomName,
            isCallRoom,
            maxParticipants: normalizedMaxParticipants
        });
        if (mediasoupWorker) this._core.retainWorker(mediasoupWorker);

        // Initialize managers
        this._peerManager = new RoomPeerManager(this._core);
        this._transportManager = new RoomTransportManager(this._core, this._peerManager);
        this._mediaProducer = new RoomMediaProducer(this._core, this._peerManager);
        this._mediaConsumer = new RoomMediaConsumer(this._core, this._peerManager, {
            requireConsumerAccess: (userId) => requireMediaRoomAccess({ userId, room: this, roomId: this._roomId, action: 'view', surface: 'media_consume' })
        });
        this._broadcaster = new RoomBroadcaster(this._core, this._peerManager);
        this._screenShareWatch = new RoomScreenShareWatchManager({
            core: this._core,
            peerManager: this._peerManager,
            transportManager: this._transportManager,
            mediaConsumer: this._mediaConsumer,
        });
        retainedResourceRooms.add(this);
        this._peerRetirements = new Map();
        this._consumerFanoutRetries = new Map();
        this._consumerFanoutPending = new Set();

        // Store room type
        this._roomType = roomType;
        this._isCallRoom = isCallRoom;
        this._maxParticipants = normalizedMaxParticipants;
        this._maxFileSize = normalizedMaxFileSize;

        // Expose core properties for compatibility
        this._roomId = this._core.roomId;
        this._closed = this._core.closed;
        this._roomName = this._core.roomName;
        this._mediasoupRouter = this._core.mediasoupRouter;
        this._peers = this._core.peers;
        this._broadcasters = this._core.broadcasters;
        this._producers = this._core.producers;
        this._consumers = this._core.consumers;
        this._producerTransportIds = this._core.producerTransportIds;
        this._consumerTransportIds = this._core.consumerTransportIds;
        this._consumerReplicas = this._core.consumerReplicas;
        this._audioLevelObserver = this._core.audioLevelObserver;
        this._activeSpeakerObserver = this._core.activeSpeakerObserver;
        this._webRtcServer = this._core.webRtcServer;
        
        // Expose bot setter/getter
        Object.defineProperty(this, '_bot', {
            get: () => this._core.bot,
            set: (bot) => { this._core.bot = bot; }
        });
    }

    get screenShareWatch() {
        return this._screenShareWatch;
    }

    // Peer Management methods
    async createPeer(peerId) {
        return this._peerManager.createPeer(peerId);
    }

    async requestToPeer(peerId, event, data) {
        return this._peerManager.requestToPeer(peerId, event, data);
    }

    async notifyPeer(peerId, event, data) {
        return this._peerManager.notifyPeer(peerId, event, data);
    }

    fencePeer(peerId, { expectedPeer = this._core.peers.get(peerId) } = {}) {
        if (this._peerRetirements.has(expectedPeer)) return this._peerRetirements.get(expectedPeer);
        if (!expectedPeer || this._core.peers.get(peerId) !== expectedPeer) return null;
        const call = this._isCallRoom ? callManager.getCall(this._conversationCallId) : null;
        const participation = call
            ? Array.from(call.participantLifetimes.values()).find((owner) => owner.peerId === peerId) || null
            : null;
        this._cancelConsumerFanoutRetries((entry) => entry.consumerPeer === expectedPeer || entry.producerPeer === expectedPeer);
        const retirement = { local: this._peerManager.fencePeer(expectedPeer), participation, settlement: null };
        this._peerRetirements.set(expectedPeer, retirement);
        return retirement;
    }

    async closePeer(peerId, { expectedPeer = this._core.peers.get(peerId) } = {}) {
        this.fencePeer(peerId, { expectedPeer });
        await this.joinPeerRetirement(peerId);
    }

    async joinPeerRetirement(peerId) {
        const results = await Promise.allSettled([...this._peerRetirements]
            .filter(([peer]) => peer.id === peerId)
            .map(([peer, retirement]) => {
                retirement.settlement ??= this._retirePeer(peerId, peer, retirement);
                return retirement.settlement;
            }));
        const failures = results.filter((entry) => entry.status === 'rejected').map((entry) => entry.reason);
        if (failures.length) throw new AggregateError(failures, 'Peer retirement join failed');
    }

    async _retirePeer(peerId, peer, retirement) {
        try {
            const results = await Promise.allSettled([
                this._peerManager.closePeer(peerId, retirement.local),
                ...[...this._consumerFanoutPending]
                    .filter((entry) => entry.consumerPeer === peer || entry.producerPeer === peer)
                    .map((entry) => entry.settlement)
            ]);
            const failures = results.filter((entry) => entry.status === 'rejected').map((entry) => entry.reason);
            if (failures.length) throw new AggregateError(failures, 'Peer consumer fanout retirement failed');
        } catch (error) {
            throw new AggregateError([error], 'Peer retirement failed');
        } finally {
            this._peerRetirements.delete(peer);
            if (this._core.peers.get(peerId) !== peer) {
                this.emit('peerClosed', { peerId, participation: retirement.participation });
                this.emit('peerLeft', { peerId });
            }
        }
    }

    async joinRoom(peerId, displayName, rtpCapabilities) {
        const peer = this._peerManager.prepareRoomJoin(peerId, displayName, rtpCapabilities);

        const tasks = [];
        for (const joinedPeer of this._getJoinedPeers()) {
            for (const producer of joinedPeer.data.producers.values()) {
                tasks.push(this._createConsumerWithRetry({ consumerPeer: peer, producerPeer: joinedPeer, producer }));
            }
        }
        await Promise.all(tasks);

        let result;
        try {
            result = await this._peerManager.commitRoomJoin(peerId);
        } catch (error) {
            try {
                await this.closePeer(peerId);
            } catch (cleanupError) {
                throw new AggregateError([error, cleanupError], `Room join commit failed for peer ${peerId}`, {
                    cause: error
                });
            }
            throw error;
        }
        if (result === null) return null;

        return {
            peers: result.peerInfos,
            rosterRevision: result.rosterRevision
        };
    }

    // Transport Management methods
    async createWebRtcTransport(peerId, forceTcp, producing, consuming) {
        return this._transportManager.createWebRtcTransport(peerId, forceTcp, producing, consuming);
    }

    async connectWebRtcTransport(peerId, transportId, dtlsParameters) {
        return this._transportManager.connectWebRtcTransport(peerId, transportId, dtlsParameters);
    }

    async closeWebRtcTransport(peerId, transportId) {
        return this._transportManager.closeWebRtcTransport(peerId, transportId);
    }

    // Media Production methods
    async produce(peerId, transportId, kind, rtpParameters, appData) {
        const result = await this._mediaProducer.produce(peerId, transportId, kind, rtpParameters, appData);
        if (result === PRODUCE_TARGET_RETIRED) return result;

        const peer = this._peers.get(peerId);
        const producer = peer.data.producers.get(result.id);
        await Promise.all(this._getConsumerTargetPeers({ excludePeer: peer }).map((consumerPeer) =>
            this._createConsumerWithRetry({ consumerPeer, producerPeer: peer, producer })));

        const isScreenShareVideo = producer?.appData?.share === true && producer?.kind === 'video';
        if (isScreenShareVideo) {
            await this._screenShareWatch.onScreenShareProducerCreated(producer, peerId);
        }

        // Notify ghost peers if this is a screen share producer
        if (appData?.share === true) {
            await this._screenShareWatch.notifyGhostPeersOfNewScreenShare(producer);
        }

        return result;
    }

    async closeProducer(peerId, producerId) {
        this._cancelConsumerFanoutRetries((entry) => entry.producer.id === producerId);
        const results = await Promise.allSettled([
            this._mediaProducer.closeProducer(peerId, producerId),
            ...[...this._consumerFanoutPending]
                .filter((entry) => entry.producer.id === producerId).map((entry) => entry.settlement)
        ]);
        const failures = results.filter((entry) => entry.status === 'rejected').map((entry) => entry.reason);
        if (failures.length) throw new AggregateError(failures, 'Producer consumer fanout retirement failed');
        this._screenShareWatch.forgetScreenShareOwner(producerId);

        return results[0].value;
    }

    async pauseProducer(peerId, producerId) {
        return this._mediaProducer.pauseProducer(peerId, producerId);
    }

    async resumeProducer(peerId, producerId) {
        return this._mediaProducer.resumeProducer(peerId, producerId);
    }

    // Media Consumption methods
    async pauseConsumer(peerId, consumerId) {
        return this._mediaConsumer.pauseConsumer(peerId, consumerId);
    }

    async resumeConsumer(peerId, consumerId) {
        return this._mediaConsumer.resumeConsumer(peerId, consumerId);
    }

    async setConsumerPreferredLayers(peerId, consumerId, spatialLayer, temporalLayer) {
        return this._mediaConsumer.setConsumerPreferredLayers(peerId, consumerId, spatialLayer, temporalLayer);
    }

    async setConsumerPriority(peerId, consumerId, priority) {
        return this._mediaConsumer.setConsumerPriority(peerId, consumerId, priority);
    }

    async requestConsumerKeyFrame(peerId, consumerId) {
        return this._mediaConsumer.requestConsumerKeyFrame(peerId, consumerId);
    }

    async closeConsumer(peerId, consumerId, options) {
        return this._mediaConsumer.closeConsumer(peerId, consumerId, options);
    }

    // Private helper methods
    _getJoinedPeers({ excludePeer = undefined } = {}) {
        return this._peerManager.getJoinedPeers({ excludePeer });
    }

    _getConsumerTargetPeers({ excludePeer = undefined } = {}) {
        return this._peerManager.getConsumerTargetPeers({ excludePeer });
    }

    async watchWebcamProducer(peerId, producerId) {
        const consumerPeer = this._peers.get(peerId);
        if (!consumerPeer?.data?.joined) {
            throw new Error('Watching peer is not joined to the room');
        }

        const producer = this._producers.get(producerId);
        if (!producer) {
            throw new SocketClientError('NOT_FOUND', 'Webcam producer not found');
        }
        if (producer.kind !== 'video' || producer.appData?.producerType !== 'webcam') {
            throw new Error('Producer is not a webcam');
        }

        const producerPeerId = producer.appData?.peerId;
        const producerPeer = this._peers.get(producerPeerId);
        if (!producerPeer?.data?.joined) {
            throw new Error('Webcam producer peer is not joined to the room');
        }

        return this._createConsumer({
            consumerPeer,
            producerPeer,
            producer,
            forceManualVideo: true
        });
    }

    async _createConsumer({ consumerPeer, producerPeer, producer, forceManualVideo = false }) {
        return this._mediaConsumer.createConsumer({ consumerPeer, producerPeer, producer, forceManualVideo });
    }

    async _createConsumerWithRetry(target) {
        try {
            await this._createConsumer(target);
        } catch (error) {
            await this._scheduleConsumerFanoutRetry({ ...target, error });
        }
    }

    _cancelConsumerFanoutRetries(matches) {
        for (const [key, entry] of this._consumerFanoutRetries) {
            if (!matches(entry)) continue;
            clearTimeout(entry.timer);
            entry.producer.observer.removeListener('close', entry.onProducerClose);
            this._consumerFanoutRetries.delete(key);
        }
    }

    async _scheduleConsumerFanoutRetry({ consumerPeer, producerPeer, producer, error }) {
        if (error?.code === CONSUMER_TARGET_GONE_ERROR_CODE) return;
        if (this._closed || consumerPeer.retiring || producerPeer.retiring || producer.closed
            || this._peers.get(consumerPeer.id) !== consumerPeer || this._peers.get(producerPeer.id) !== producerPeer) {
            logger.error('[Room] consumer fan-out failed', { roomId: this._roomId, consumerPeerId: consumerPeer.id, producerId: producer.id, error });
            return;
        }
        const key = `${consumerPeer.id}:${producer.id}`;
        if (this._consumerFanoutRetries.has(key)) return;
        const entry = { consumerPeer, producerPeer, producer, error, notificationFailure: null, attempt: 0, timer: null, settlement: null, onProducerClose: null };
        const remove = () => this._cancelConsumerFanoutRetries((candidate) => candidate === entry);
        entry.onProducerClose = remove;
        producer.observer.once('close', remove);
        this._consumerFanoutRetries.set(key, entry);
        const schedule = () => {
            const delay = [1000, 4000, 15000, 30000][Math.min(entry.attempt, 3)];
            logger.debug('[Room] scheduling consumer fan-out retry', { roomId: this._roomId, consumerPeerId: consumerPeer.id, producerId: producer.id, attempt: entry.attempt + 1, delay });
            entry.timer = setTimeout(() => {
                entry.attempt += 1;
                this._consumerFanoutPending.add(entry);
                entry.settlement = (async () => {
                    try {
                        await this._createConsumer({ consumerPeer, producerPeer, producer });
                        if (this._consumerFanoutRetries.get(key) === entry) await this._publishConsumerRelationState(entry, 'ready');
                        remove();
                    } catch (retryError) {
                        if (this._consumerFanoutRetries.get(key) !== entry) {
                            if (retryError?.code !== CONSUMER_TARGET_GONE_ERROR_CODE) {
                                logger.error('[Room] consumer fan-out failed', { roomId: this._roomId, consumerPeerId: consumerPeer.id, producerId: producer.id, error: retryError });
                            }
                            return;
                        }
                        if (retryError?.code === CONSUMER_TARGET_GONE_ERROR_CODE) {
                            remove();
                        } else {
                            entry.error = retryError;
                            await this._publishConsumerRelationState(entry, 'retrying');
                            if (this._consumerFanoutRetries.get(key) === entry) schedule();
                        }
                    } finally {
                        this._consumerFanoutPending.delete(entry);
                    }
                })();
            }, delay);
        };
        schedule();
        await this._publishConsumerRelationState(entry, 'retrying');
    }

    async _publishConsumerRelationState(entry, state) {
        const data = {
            roomId: this._roomId,
            peerId: entry.producerPeer.id,
            producerId: entry.producer.id,
            state,
            reason: state === 'ready' ? null : entry.error?.code === 'ROOM_CONSUMER_CAPACITY_REACHED' ? 'capacity-reached' : 'temporary-failure'
        };
        assertExactConsumerRelationStateDTO(data);
        try {
            await this.notifyPeer(entry.consumerPeer.id, 'consumerRelationState', data);
            entry.notificationFailure = null;
        } catch (error) {
            entry.notificationFailure = error;
            logger.error('[Room] consumer relation notification failed', { roomId: this._roomId, error });
        }
    }

    hasRetainedTransport(peerId, transportId) {
        return this._transportManager.hasRetainedTransport(peerId, transportId);
    }
    // Core room methods
    getRouterRtpCapabilities() {
        return this._core.getRouterRtpCapabilities();
    }

    captureRevocationRuntimeTargets(userId, peerIds) {
        return {
            peers: peerIds.map((peerId) => ({ peerId, peer: this._peers.get(peerId) })).filter((entry) => entry.peer),
            ...this._screenShareWatch.captureRevocationRuntimeTargets(userId)
        };
    }

    fenceRevocationRuntimeTargets(captured) {
        for (const { peerId, peer } of captured.peers) this.fencePeer(peerId, { expectedPeer: peer });
    }

    async enforceRevocationMediaCutoffForUser(userId, peerIds, reason = 'membership-revoked', captured = this.captureRevocationRuntimeTargets(userId, peerIds)) {
        return this._settleRevocationRuntimeTargets(captured, reason, 'Captured room revocation failed');
    }

    captureDeviceRevocationRuntimeTargets(userId, deviceId, peerIds = []) {
        return {
            peers: peerIds.map((peerId) => ({ peerId, peer: this._peers.get(peerId) })).filter((entry) => entry.peer),
            ...this._screenShareWatch.captureDeviceRevocationRuntimeTargets(userId, deviceId)
        };
    }

    async enforceRevocationMediaCutoffForDevice(peerIds, captured, reason) {
        return this._settleRevocationRuntimeTargets(captured, reason, 'Device revocation cutoff failed');
    }

    async _settleRevocationRuntimeTargets(captured, reason, failureMessage) {
        this.fenceRevocationRuntimeTargets(captured);
        const failures = [];
        let removedGhostPeerCount = 0;
        let closedConsumerCount = 0;
        let closedProducerCount = 0;
        const peerTasks = [];
        for (const { peerId, peer } of captured.peers) {
            const retirement = this._peerRetirements.get(peer);
            if (!retirement) continue;
            closedConsumerCount += retirement.local.closedConsumerCount;
            closedProducerCount += retirement.local.closedProducerCount;
            retirement.settlement ??= this._retirePeer(peerId, peer, retirement);
            peerTasks.push(retirement.settlement);
        }
        const ghostTask = this._screenShareWatch.removeCapturedGhostPeers(captured, reason)
            .then((count) => { removedGhostPeerCount = count; });
        const results = await Promise.allSettled([...peerTasks, ghostTask]);
        failures.push(...results.filter((entry) => entry.status === 'rejected').map((entry) => entry.reason));
        if (failures.length) throw new AggregateError(failures, failureMessage);
        return { removedGhostPeerCount, closedConsumerCount, closedProducerCount };
    }

    // Override close to clean up ghost peers
    async close() {
        this._closeSettlement ??= this._closeRuntime();
        return await this._closeSettlement;
    }

    fenceMediaAdmission() {
        this._screenShareWatch.fenceRoomAdmission();
        for (const peer of this._peers.values()) peer.retiring = true;
        this._cancelConsumerFanoutRetries(() => true);
    }

    async _closeRuntime() {
        logger.debug('Closing room with ghost peer cleanup');
        this._closed = true;
        const failures = [];
        try {
            this.fenceMediaAdmission();
        } catch (error) {
            failures.push(error);
        }

        const fanout = await Promise.allSettled([...this._consumerFanoutPending].map((entry) => entry.settlement));
        failures.push(...fanout.filter(result => result.status === 'rejected').map(result => result.reason));

        try {
            await this._mediaProducer.closeAllProducers();
        } catch (error) {
            failures.push(error);
        }
        try {
            await this._screenShareWatch.close();
        } catch (error) {
            failures.push(error);
        }
        try {
            await this._mediaConsumer.closeAllConsumers();
        } catch (error) {
            failures.push(error);
        }
        try {
            await this._mediaProducer.cleanup();
        } catch (error) {
            failures.push(error);
        }
        try {
            this._core.close();
        } catch (error) {
            failures.push(error);
        }
        try {
            await this._transportManager.reconcileRetainedTransports();
        } catch (error) {
            failures.push(error);
        }
        try {
            this._mediaConsumer.cleanup();
        } catch (error) {
            failures.push(error);
        }
        try {
            this.emit('close');
        } catch (error) {
            failures.push(error);
        }
        if (failures.length > 0) {
            throw new AggregateError(failures, `Failed to close room ${this._roomId}`);
        }
        if (!this._transportManager.hasPendingRetainedResources()) retainedResourceRooms.delete(this);
    }
}

export default Room;

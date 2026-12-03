import { SocketClientError } from '../../SocketClientError.js';
import { projectPublicProducerAppData } from '../../../../shared/mediaProduceContract.mjs';
import { recordMediaResourceEvent, readMediaResourceEvents } from '../mediaResourceDiagnostics.js';
// RoomMediaProducer.js - Media production and data channel management
import Logger from '../../Logger.js';
import runtime from '../../../serverRuntime.js';
import { broadcastRoomsChanged } from '../../socketMessageUtils.js';
import h264ProfileLevelId from 'h264-profile-level-id';
import { errors } from 'mediasoup';
import { peerConnections } from '../peerManager.js';
import { getPeerUser } from '../peerManager.js';
import { recordClosedProducer } from '../closedProducerLedger.js';
import { assertTemporalLayerRtpContract } from '../../../../shared/temporalLayerRtpContract.mjs';

const logger = new Logger('RoomMediaProducer');
export const PRODUCE_TARGET_RETIRED = Object.freeze({ outcome: 'retired' });
const { generateProfileLevelIdStringForAnswer, isSameProfile } = h264ProfileLevelId;

// Stats collection interval for screen share producers (ms)
const PRODUCER_STATS_INTERVAL = 2000;
const PRODUCER_RTP_STAT_TYPE = 'inbound-rtp';

function createMediaError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

function deriveProducerRole(kind, appData) {
    if (kind !== 'audio' && kind !== 'video') {
        throw createMediaError('MEDIA_PRODUCER_ROLE_INVALID', `Unsupported producer kind: ${kind}`);
    }
    const surfaceType = appData?.mediaSurfaceType;
    if (surfaceType !== 'room_media' && surfaceType !== 'screen_share') {
        throw createMediaError('MEDIA_PRODUCER_ROLE_INVALID', `Unsupported mediaSurfaceType: ${surfaceType}`);
    }
    if ((appData.share === true) !== (surfaceType === 'screen_share')) {
        throw createMediaError('MEDIA_PRODUCER_ROLE_INVALID', 'Producer share state does not match media surface');
    }
    if (surfaceType === 'room_media' && kind === 'video' && appData.producerType !== 'webcam') {
        throw createMediaError('MEDIA_PRODUCER_ROLE_INVALID', 'Room video producer requires producerType webcam');
    }
    if (!(surfaceType === 'room_media' && kind === 'video') && appData.producerType !== undefined) {
        throw createMediaError('MEDIA_PRODUCER_ROLE_INVALID', 'producerType is only supported for room video');
    }
    return `${surfaceType}:${kind}`;
}

function areProducerScoreArraysEqual(previous = [], next = []) {
    if (!Array.isArray(previous) || !Array.isArray(next) || previous.length !== next.length) {
        return false;
    }

    for (let i = 0; i < previous.length; i += 1) {
        if (previous[i] !== next[i]) {
            return false;
        }
    }

    return true;
}

function areProducerScoresEqual(previous, next) {
    if (Object.is(previous, next)) {
        return true;
    }

    if (!previous || !next || typeof previous !== 'object' || typeof next !== 'object') {
        return false;
    }

    return (
        previous.score === next.score &&
        previous.producerScore === next.producerScore &&
        areProducerScoreArraysEqual(previous.producerScores, next.producerScores)
    );
}

function findProducerRtpStat(stats) {
    if (!Array.isArray(stats)) {
        return null;
    }

    return stats.find((stat) => stat?.type === PRODUCER_RTP_STAT_TYPE) ?? null;
}


function pushProducerDebugEvent(producer, event, detail = null) {
    recordMediaResourceEvent(producer, event, detail);
}

function getPacketizationMode(parameters = {}) {
    if (parameters['packetization-mode'] === undefined || parameters['packetization-mode'] === null) {
        return '0';
    }

    return String(parameters['packetization-mode']);
}

function cloneJsonCompatible(value) {
    return JSON.parse(JSON.stringify(value));
}

function findMatchingRouterH264Codec(producerCodec, routerCapabilities) {
    const producerParameters = producerCodec?.parameters || {};
    const producerPacketizationMode = getPacketizationMode(producerParameters);
    const codecs = Array.isArray(routerCapabilities?.codecs) ? routerCapabilities.codecs : [];

    for (const routerCodec of codecs) {
        if (String(routerCodec?.mimeType || '').toLowerCase() !== 'video/h264') {
            continue;
        }
        if (producerCodec.clockRate !== routerCodec.clockRate) {
            continue;
        }

        const routerParameters = routerCodec.parameters || {};
        if (producerPacketizationMode !== getPacketizationMode(routerParameters)) {
            continue;
        }
        if (!isSameProfile(producerParameters, routerParameters)) {
            continue;
        }

        return routerCodec;
    }

    return null;
}

function normalizeProducerH264RtpParametersForRouter(rtpParameters, routerCapabilities) {
    if (!rtpParameters || typeof rtpParameters !== 'object' || !Array.isArray(rtpParameters.codecs)) {
        return { rtpParameters, changed: false, details: [] };
    }

    let changed = false;
    const details = [];
    const normalized = cloneJsonCompatible(rtpParameters);

    for (const codec of normalized.codecs) {
        if (String(codec?.mimeType || '').toLowerCase() !== 'video/h264') {
            continue;
        }

        const routerCodec = findMatchingRouterH264Codec(codec, routerCapabilities);
        if (!routerCodec) {
            details.push({
                payloadType: codec.payloadType,
                matched: false,
                profileLevelId: codec.parameters?.['profile-level-id'] ?? null,
                packetizationMode: codec.parameters?.['packetization-mode'] ?? null
            });
            continue;
        }

        const previousParameters = codec.parameters || {};
        const routerParameters = routerCodec.parameters || {};
        let profileLevelId = routerParameters['profile-level-id'];
        try {
            profileLevelId = generateProfileLevelIdStringForAnswer(previousParameters, routerParameters) ?? profileLevelId;
        } catch (error) {
            details.push({
                payloadType: codec.payloadType,
                matched: true,
                canonicalized: false,
                error: error instanceof Error ? error.message : String(error)
            });
            continue;
        }

        const nextParameters = {
            ...previousParameters,
            'packetization-mode': routerParameters['packetization-mode'] ?? previousParameters['packetization-mode'] ?? 0,
            'level-asymmetry-allowed': routerParameters['level-asymmetry-allowed'] ?? previousParameters['level-asymmetry-allowed'] ?? 0
        };
        if (profileLevelId) {
            nextParameters['profile-level-id'] = String(profileLevelId).toLowerCase();
        } else {
            delete nextParameters['profile-level-id'];
        }

        if (JSON.stringify(previousParameters) !== JSON.stringify(nextParameters)) {
            codec.parameters = nextParameters;
            changed = true;
        }

        details.push({
            payloadType: codec.payloadType,
            matched: true,
            canonicalized: true,
            routerPayloadType: routerCodec.preferredPayloadType ?? null,
            profileLevelId: codec.parameters?.['profile-level-id'] ?? null,
            packetizationMode: codec.parameters?.['packetization-mode'] ?? null
        });
    }

    return {
        rtpParameters: changed ? normalized : rtpParameters,
        changed,
        details
    };
}

export class RoomMediaProducer {
    constructor(roomCore, peerManager) {
        if (
            typeof roomCore?.registerProducerFinalizer !== 'function'
            || typeof roomCore?.getProducerFinalizer !== 'function'
            || typeof roomCore?.finalizeProducer !== 'function'
            || !(roomCore?.producerFinalizers instanceof Map)
        ) {
            throw new TypeError('RoomMediaProducer requires RoomCore producer finalizer ownership');
        }
        this._roomCore = roomCore;
        this._peerManager = peerManager;
        // Track active screen-share producers for shared stats collection.
        this._trackedStatsProducers = new Map();
        this._statsInterval = null;
        this._statsCollectionInFlight = false;
        // Track producer scores
        this._producerScores = new Map();
        this._producerReservationsByPeerId = new Map();
        this._productionTasks = new Set();
        this._producerControlTasks = new Set();
        this._producerControlTails = new Map();
        this._pendingTasks = new Set();
        this._closed = false;

        this._handleRoomCoreNewListener = (eventName) => {
            if (eventName !== 'producerStats' || this._trackedStatsProducers.size === 0) {
                return;
            }

            queueMicrotask(() => {
                this._ensureProducerStatsCollection();
            });
        };

        this._handleRoomCoreRemoveListener = (eventName) => {
            if (eventName === 'producerStats' && !this._hasProducerStatsListeners()) {
                this._stopAllProducerStatsCollection();
            }
        };

        this._roomCore.on('newListener', this._handleRoomCoreNewListener);
        this._roomCore.on('removeListener', this._handleRoomCoreRemoveListener);
    }

    _hasProducerStatsListeners() {
        return this._roomCore.listenerCount('producerStats') > 0;
    }

    _ensureProducerStatsCollection() {
        if (
            this._statsInterval ||
            this._trackedStatsProducers.size === 0 ||
            !this._hasProducerStatsListeners()
        ) {
            return;
        }

        logger.debug(`Starting shared stats collection for ${this._trackedStatsProducers.size} producer(s)`);

        this._statsInterval = setInterval(() => {
            void this._collectTrackedProducerStats();
        }, PRODUCER_STATS_INTERVAL);
    }

    _stopAllProducerStatsCollection() {
        if (!this._statsInterval) {
            return;
        }

        clearInterval(this._statsInterval);
        this._statsInterval = null;
        logger.debug('Stopped shared producer stats collection');
    }

    async _collectTrackedProducerStats() {
        if (this._statsCollectionInFlight) {
            return;
        }

        if (this._trackedStatsProducers.size === 0 || !this._hasProducerStatsListeners()) {
            this._stopAllProducerStatsCollection();
            return;
        }

        this._statsCollectionInFlight = true;

        try {
            const trackedProducers = Array.from(this._trackedStatsProducers.values());

            await Promise.allSettled(
                trackedProducers.map(async ({ producer, peerId, roomId }) => {
                    if (producer.closed) {
                        this._roomCore.finalizeProducer(producer.id, 'stats-observed-close');
                        return;
                    }

                    const stats = await producer.getStats();
                    const processedStats = this._processProducerStats(stats, producer.id, peerId, roomId);

                    if (processedStats) {
                        this._roomCore.emit('producerStats', processedStats);
                    }
                })
            );
        } finally {
            this._statsCollectionInFlight = false;

            if (this._trackedStatsProducers.size === 0 || !this._hasProducerStatsListeners()) {
                this._stopAllProducerStatsCollection();
            }
        }
    }

    _notifyPeer(peerId, event, data) {
        this._peerManager.notifyPeer(peerId, event, data).catch(() => {});
    }

    _notifyJoinedPeers(excludePeer, event, data) {
        for (const otherPeer of this._peerManager.getJoinedPeers({ excludePeer })) {
            this._notifyPeer(otherPeer.id, event, data);
        }
    }

    _notifyProducerScoreIfChanged(peerId, producer, score) {
        const hadPreviousScore = this._producerScores.has(producer.id);
        const previousScore = this._producerScores.get(producer.id);

        if (hadPreviousScore && areProducerScoresEqual(previousScore, score)) {
            return;
        }

        this._producerScores.set(producer.id, score);
        this._notifyPeer(peerId, 'producerScore', { producerId: producer.id, score });
    }

    _trackTask(task, label, context) {
        const tracked = Promise.resolve(task)
            .catch((error) => {
                logger.error(label, {
                    ...context,
                    error: error instanceof Error ? error.message : String(error)
                });
            })
            .finally(() => {
                this._pendingTasks.delete(tracked);
            });
        this._pendingTasks.add(tracked);
        return tracked;
    }

    async _drainPendingTasks() {
        while (this._pendingTasks.size > 0) {
            await Promise.all(Array.from(this._pendingTasks));
        }
    }

    _startFreezeTraceActivation(producer, peerId) {
        if (process.env.ENABLE_FREEZE_TRACE_EVENTS !== '1' || producer.appData?.share !== true) {
            return;
        }
        const traceTypes = producer.kind === 'video'
            ? ['nack', 'pli', 'fir', 'sr']
            : ['nack', 'sr'];
        const activation = producer.enableTraceEvent(traceTypes).then(() => {
            if (producer.closed) {
                return;
            }
            producer.on('trace', (trace) => {
                this._roomCore.emit('producerTrace', {
                    producerId: producer.id,
                    peerId,
                    ts: Date.now(),
                    workerTs: trace.timestamp,
                    type: trace.type,
                    direction: trace.direction,
                    info: trace.info
                });
            });
        });
        this._trackTask(activation, 'Producer trace activation failed', {
            roomId: this._roomCore.roomId,
            peerId,
            producerId: producer.id,
            kind: producer.kind,
            traceTypes
        });
    }

    _scheduleDirectoryRefresh(producer, state) {
        if (runtime.servingRuntimeDraining || this._roomCore.isCallRoom || producer.appData?.share !== true || producer.kind !== 'video') {
            return;
        }
        this._trackTask(broadcastRoomsChanged({}), 'Screen share directory refresh failed', {
            roomId: this._roomCore.roomId,
            producerId: producer.id,
            state
        });
    }

    /**
     * Start collecting stats for a screen share producer
     */
    _startProducerStatsCollection(producer, peerId, roomId) {
        // Only collect stats for video screen share producers
        if (producer.kind !== 'video' || producer.appData?.share !== true) {
            return;
        }

        this._trackedStatsProducers.set(producer.id, { producer, peerId, roomId });
        this._ensureProducerStatsCollection();
    }

    /**
     * Stop collecting stats for a producer
     */
    _stopProducerStatsCollection(producerId) {
        const hadTrackedProducer = this._trackedStatsProducers.delete(producerId);
        this._producerScores.delete(producerId);

        if (hadTrackedProducer) {
            logger.debug(`Stopped stats collection for producer ${producerId}`);
        }

        if (this._trackedStatsProducers.size === 0) {
            this._stopAllProducerStatsCollection();
        }
    }

    /**
     * Process raw producer stats into structured format
     */
    _processProducerStats(stats, producerId, peerId, roomId) {
        const rtpStat = findProducerRtpStat(stats);
        if (!rtpStat) {
            return null;
        }

        const processed = {
            timestamp: Date.now(),
            producerId,
            peerId,
            roomId,
            type: 'producer',
            score: this._producerScores.has(producerId)
                ? this._producerScores.get(producerId)
                : null
        };

        processed.kind = rtpStat.kind;
        processed.mimeType = rtpStat.mimeType;
        processed.bitrate = rtpStat.bitrate || 0;
        processed.byteCount = rtpStat.byteCount || 0;
        processed.packetCount = rtpStat.packetCount || 0;
        processed.packetsLost = rtpStat.packetsLost || 0;
        processed.jitter = rtpStat.jitter || 0;
        processed.firCount = rtpStat.firCount || 0;
        processed.pliCount = rtpStat.pliCount || 0;
        processed.nackCount = rtpStat.nackCount || 0;
        processed.framesEncoded = rtpStat.framesEncoded || 0;
        processed.rtxSsrc = rtpStat.rtxSsrc;
        processed.recentEvents = readMediaResourceEvents(this._roomCore.producers.get(producerId));

        return processed;
    }

    _createProducerFinalizer(producer, peer) {
        const state = {
            committed: false,
            finalized: false,
            unfinishedSteps: null,
            error: null,
            notifications: null,
            notificationTask: null
        };
        const finalizer = (reason = 'producer-close') => {
            if (state.finalized) {
                return false;
            }
            const failures = [];
            if (!state.unfinishedSteps) {
                const ownsCore = this._roomCore.producers.get(producer.id) === producer;
                const ownsPeer = peer.data.producers.get(producer.id) === producer;
                const coreStillOriginal = () => !this._roomCore.producers.has(producer.id) || this._roomCore.producers.get(producer.id) === producer;
                const peerStillOriginal = () => !peer.data.producers.has(producer.id) || peer.data.producers.get(producer.id) === producer;
                state.unfinishedSteps = new Set([
                    () => recordClosedProducer({
                        producerId: producer.id, roomId: this._roomCore.roomId, peerId: peer.id,
                        userId: getPeerUser(peer.id)?.id, kind: producer.kind
                    }),
                    () => pushProducerDebugEvent(producer, 'close', { reason }),
                    () => {
                        if (ownsCore && coreStillOriginal()) this._roomCore.producers.delete(producer.id);
                    },
                    () => {
                        if (ownsCore && coreStillOriginal()) this._roomCore.producerTransportIds.delete(producer.id);
                    },
                    () => {
                        if (ownsCore && coreStillOriginal()) this._producerScores.delete(producer.id);
                    },
                    () => {
                        if (ownsPeer && peerStillOriginal()) peer.data.producers.delete(producer.id);
                    },
                    () => {
                        if (ownsPeer && peerStillOriginal()) peer.data.producerAppDataMap?.delete(producer.id);
                    },
                    () => {
                        if (this._trackedStatsProducers.get(producer.id)?.producer === producer) this._stopProducerStatsCollection(producer.id);
                    },
                    () => {
                        if (this._roomCore.getProducerFinalizer(producer.id) === finalizer) this._roomCore.producerFinalizers.delete(producer.id);
                    },
                    () => {
                        if (state.committed) this._scheduleDirectoryRefresh(producer, 'stopped');
                    }
                ]);
            }
            for (const operation of state.unfinishedSteps) {
                try {
                    operation();
                    state.unfinishedSteps.delete(operation);
                } catch (error) { failures.push(error); }
            }
            if (state.committed) this._trackTask(finalizer.reconcileNotifications(), 'Producer closure notification failed', { producerId: producer.id });
            if (failures.length > 0) {
                state.error = new AggregateError(
                    failures,
                    `Producer ${producer.id} finalization failed`,
                    { cause: failures[0] }
                );
                throw state.error;
            }
            state.finalized = true;
            state.error = null;
            return true;
        };
        finalizer.getFailure = () => state.error;
        finalizer.reconcileNotifications = () => {
            if (!state.committed) return Promise.resolve();
            if (state.notificationTask) return state.notificationTask;
            if (!state.notifications) state.notifications = this._peerManager.getJoinedPeers({ excludePeer: null })
                .map((recipient) => ({ peerId: recipient.id, sent: false }));
            state.notificationTask = Promise.allSettled(state.notifications.filter((entry) => !entry.sent).map(async (entry) => {
                await this._peerManager.notifyPeer(entry.peerId, 'producerClosed', {
                    roomId: this._roomCore.roomId, producerId: producer.id
                });
                entry.sent = true;
            })).then((results) => {
                const failures = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
                if (failures.length) throw new AggregateError(failures, 'Producer closure notification failed');
            }).finally(() => { state.notificationTask = null; });
            return state.notificationTask;
        };
        finalizer.markCommitted = () => {
            if (state.finalized) throw new Error(`Producer ${producer.id} finalized before commit`);
            state.committed = true;
        };
        return finalizer;
    }

    _closeThenFinalize(producer, reason, retainedFinalizer = null) {
        const finalizer = retainedFinalizer || this._roomCore.getProducerFinalizer(producer.id);
        const failures = [];
        const previousFailure = finalizer?.getFailure();
        try {
            if (!producer.closed) producer.close();
        } catch (error) {
            failures.push(error);
        }
        try {
            if (!finalizer) throw new Error(`Producer ${producer.id} is missing its finalizer`);
            const observerFailure = finalizer.getFailure();
            if (observerFailure && observerFailure !== previousFailure) throw observerFailure;
            finalizer(reason);
        } catch (error) {
            if (!failures.includes(error)) failures.push(error);
        }
        if (failures.length > 0) {
            throw new AggregateError(failures, `Producer ${producer.id} close and finalization failed`, {
                cause: failures[0]
            });
        }
        return true;
    }

    _isLiveProduceTarget(peerId, peer, transportId, transport) {
        return !this._closed && Boolean(peer) && this._roomCore.peers.get(peerId) === peer && !peer.retiring
            && peer.data.joined === true && Boolean(transport) && peer.data.transports.get(transportId) === transport
            && transport.closed !== true;
    }

    produce(peerId, transportId, kind, rtpParameters, appData) {
        const peer = this._roomCore.peers.get(peerId);
        const transport = peer?.data.transports.get(transportId);
        if (!this._isLiveProduceTarget(peerId, peer, transportId, transport)) return PRODUCE_TARGET_RETIRED;
        if (transport.appData?.producing !== true) {
            throw createMediaError('MEDIA_PRODUCING_TRANSPORT_REQUIRED', `Transport ${transportId} is not producing`);
        }
        const role = deriveProducerRole(kind, appData);
        const occupied = Array.from(peer.data.producers.values()).some((producer) => (
            producer.closed !== true && deriveProducerRole(producer.kind, producer.appData) === role
        ));
        let reservations = this._producerReservationsByPeerId.get(peerId);
        if (!reservations) {
            reservations = new Set();
            this._producerReservationsByPeerId.set(peerId, reservations);
        }
        if (occupied || reservations.has(role)) {
            throw createMediaError('MEDIA_PRODUCER_SLOT_OCCUPIED', `Producer slot ${role} is occupied`);
        }
        reservations.add(role);

        const production = { disposalFailures: [] };
        const task = this._produceReserved({
                peerId,
                transportId,
                kind,
                rtpParameters,
                appData,
                peer,
                transport,
                production
            }).finally(() => {
                reservations.delete(role);
                if (reservations.size === 0) {
                    this._producerReservationsByPeerId.delete(peerId);
                }
                this._productionTasks.delete(production);
            });
        production.settled = Promise.allSettled([task]);
        this._productionTasks.add(production);
        return task;
    }

    async _produceReserved({ peerId, transportId, kind, rtpParameters, appData, peer, transport, production }) {

        const displayName = typeof peer.data?.displayName === 'string'
            ? peer.data.displayName.trim()
            : '';
        appData = {
            ...appData,
            peerId: peer.id,
            displayName
        };

        const normalizedProducerParameters = kind === 'video'
            ? normalizeProducerH264RtpParametersForRouter(
                rtpParameters,
                this._roomCore.getRouterRtpCapabilities()
            )
            : { rtpParameters, changed: false, details: [] };

        if (kind === 'video' && appData.mediaSurfaceType === 'screen_share') {
            assertTemporalLayerRtpContract(
                normalizedProducerParameters.rtpParameters,
                'Screen share producer RTP parameters'
            );
        }

        if (normalizedProducerParameters.details.length > 0) {
            logger.info('Producer H264 RTP parameters normalized against router capabilities', {
                peerId,
                transportId,
                changed: normalizedProducerParameters.changed,
                details: normalizedProducerParameters.details
            });
        }

        const produceOptions = {
            kind,
            rtpParameters: normalizedProducerParameters.rtpParameters,
            appData
        };
        if (kind === 'video' && appData.mediaSurfaceType === 'screen_share') {
            produceOptions.id = appData.mediaSurfaceId;
        }

        let producer = null;
        let producerFinalizer = null;
        let committed = false;
        try {
            producer = await transport.produce(produceOptions);
            producerFinalizer = this._createProducerFinalizer(producer, peer);
            this._roomCore.registerProducerFinalizer(producer.id, producerFinalizer);
            producer.observer.once('close', () => {
                try {
                    producerFinalizer('observer-close');
                } catch (error) {
                    logger.error('Producer observer finalization failed', {
                        roomId: this._roomCore.roomId,
                        peerId: peer.id,
                        producerId: producer.id,
                        error: error instanceof Error ? error.message : String(error)
                    });
                }
            });

        // A peer disconnecting mid-produce runs closePeer's transport-close
        // cascade while the worker round-trip is in flight; a producer that
        // resolves afterwards was never in the transport's map at close time,
        // so it never fires 'close' and would live forever in the room maps.
        // Re-check liveness before wiring/registering/broadcasting it.
        if (producer.closed || !this._isLiveProduceTarget(peerId, peer, transportId, transport)) {
            logger.info(
                `Discarding producer ${producer.id} created during peer disconnect ` +
                `[peerId:${peerId}, transportClosed:${transport.closed}, producerClosed:${producer.closed}]`
            );
            this._closeThenFinalize(producer, 'creation-orphan', producerFinalizer);
            return PRODUCE_TARGET_RETIRED;
        }

        if (kind === 'video') {
            logger.debug(`Video producer created for peer ${peerId}`);
            pushProducerDebugEvent(producer, 'created', {
                kind,
                share: appData?.share === true
            });

            // Track producer score for diagnostics
            producer.on('score', (score) => {
                pushProducerDebugEvent(producer, 'score', { scores: score });
                this._notifyProducerScoreIfChanged(peer.id, producer, score);
            });

            // Start stats collection for screen share producers
            if (appData?.share === true) {
                this._startProducerStatsCollection(producer, peerId, this._roomCore.roomId);

            }
        }

        this._startFreezeTraceActivation(producer, peer.id);

        // Store the producer instance
        peer.data.producers.set(producer.id, producer);
        // Keep appData map to persist metadata for consumers
        peer.data.producerAppDataMap = peer.data.producerAppDataMap || new Map();
        peer.data.producerAppDataMap.set(producer.id, appData);
        this._roomCore.producers.set(producer.id, producer);
        this._roomCore.producerTransportIds.set(producer.id, transport.id);

        logger.debug(`Created ${producer.kind} producer [producerId:${producer.id}, peerId:${peerId}]`);

        // Add into the AudioLevelObserver and ActiveSpeakerObserver. Screen share's
        // system-audio producer (appData.share === true) is excluded: it carries the
        // same appData.peerId as the mic producer, so loud shared audio would be
        // reported as the sharer "speaking".
        if (producer.kind === 'audio' && appData?.share !== true) {
            this._roomCore.audioLevelObserver.addProducer({ producerId: producer.id })
                .catch((error) => logger.error('Error adding producer to AudioLevelObserver:', error));

            this._roomCore.activeSpeakerObserver.addProducer({ producerId: producer.id })
                .catch((error) => logger.error('Error adding producer to active speaker observer:', error));
        }

        const newProducerNotification = {
            peerId: peer.id,
            id: producer.id,
            kind: producer.kind,
            appData: projectPublicProducerAppData(peer.data.producerAppDataMap?.get(producer.id) || producer.appData)
        };
        producerFinalizer.markCommitted();
        this._notifyJoinedPeers(peer, 'newProducer', newProducerNotification);
        this._scheduleDirectoryRefresh(producer, 'started');

        committed = true;
        return { id: producer.id };
        } catch (error) {
            if (!committed && producer) {
                try {
                    this._closeThenFinalize(producer, 'creation-rollback', producerFinalizer);
                } catch (cleanupError) {
                    production.disposalFailures.push(cleanupError);
                    throw new AggregateError([error, cleanupError], 'Producer creation rollback failed', {
                        cause: error
                    });
                }
            }
            throw error;
        }
    }

    closeProducersForPeer(peerId) {
        const peer = this._roomCore.peers.get(peerId);
        const producers = peer?.data?.producers;
        if (!producers || producers.size === 0) {
            return 0;
        }
        let closedCount = 0;
        for (const producer of Array.from(producers.values())) {
            const wasClosed = producer.closed === true;
            this._closeThenFinalize(producer, 'peer-producer-close');
            if (!wasClosed) closedCount += 1;
        }
        return closedCount;
    }

    async closeAllProducers() {
        this._closed = true;
        const controls = Array.from(this._producerControlTasks);
        const failures = [];
        for (const producer of Array.from(this._roomCore.producers.values())) {
            try {
                this._closeThenFinalize(producer, 'room-producer-close');
            } catch (error) {
                failures.push(error);
            }
        }
        while (this._productionTasks.size > 0) {
            const productions = Array.from(this._productionTasks);
            await Promise.all(productions.map((production) => production.settled));
            failures.push(...productions.flatMap((production) => production.disposalFailures));
        }
        await Promise.all(controls.map((control) => control.settled));
        failures.push(...controls.flatMap((control) => control.disposalFailures));
        await this._drainPendingTasks();
        if (
            this._roomCore.producers.size !== 0
            || this._roomCore.producerTransportIds.size !== 0
            || this._roomCore.producerFinalizers.size !== 0
            || this._trackedStatsProducers.size !== 0
            || this._producerReservationsByPeerId.size !== 0
        ) {
            failures.push(new Error('RoomMediaProducer terminal state is not empty'));
        }
        if (failures.length > 0) {
            throw new AggregateError(failures, 'Failed to close all producers');
        }
    }

    async closeProducer(peerId, producerId) {
        logger.debug(`closeProducer: peerId=${peerId}, producerId=${producerId}`);

        const peer = await this._roomCore.peers.get(peerId);
        if (!peer.data.joined) {
            throw new Error('Peer not yet joined');
        }

        const producer = peer.data.producers.get(producerId);

        if (!producer) {
            throw new SocketClientError('NOT_FOUND', `producer with id "${producerId}" not found`);
        }

        this._closeThenFinalize(producer, 'explicit-producer-close');

        return "Success";
    }

    captureProducerTarget(peerId, producerId) {
        const peer = this._roomCore.peers.get(peerId);
        const producer = peer?.data.producers.get(producerId);
        const roomProducer = this._roomCore.producers.get(producerId);
        if (peer && !peer.retiring && producer && !producer.closed && roomProducer && !roomProducer.closed && producer !== roomProducer) {
            throw new Error(`Producer "${producerId}" has inconsistent room ownership`);
        }
        const transportId = this._roomCore.producerTransportIds.get(producerId);
        const transport = peer?.data.transports.get(transportId);
        const target = { peerId, peer, producerId, producer, transportId, transport, connection: peerConnections.get(peerId), connectionUserId: peerConnections.get(peerId)?.user?.id };
        return this.isProducerTargetCurrent(target) ? target : { outcome: 'refused' };
    }

    isProducerTargetCurrent(target) {
        const { peerId, peer, producerId, producer, transportId, transport, connection, connectionUserId } = target;
        return !this._closed && !this._roomCore.closed && Boolean(peer) && !peer.retiring
            && this._roomCore.peers.get(peerId) === peer && Boolean(connection) && peerConnections.get(peerId) === connection && connection.user?.id === connectionUserId
            && Boolean(producer) && !producer.closed && peer.data.producers.get(producerId) === producer
            && this._roomCore.producers.get(producerId) === producer
            && this._roomCore.producerTransportIds.get(producerId) === transportId
            && Boolean(transport) && !transport.closed && peer.data.transports.get(transportId) === transport;
    }

    async _runProducerOperation(target, method) {
        if (!this.isProducerTargetCurrent(target)) return { outcome: 'refused' };
        let result;
        try { result = await target.producer[method](); }
        catch (error) {
            if (!(error instanceof AggregateError) && (error instanceof errors.NotFoundError
                || (error instanceof errors.WorkerClosedError && !this.isProducerTargetCurrent(target)))) return { outcome: 'refused' };
            throw error;
        }
        return this.isProducerTargetCurrent(target) ? result : { outcome: 'refused' };
    }

    async runAuditedProducerControl(target, method, writeAudit) {
        if (!['pause', 'resume'].includes(method) || typeof writeAudit !== 'function') {
            throw new TypeError('Audited producer control requires pause/resume and writeAudit');
        }
        if (!this.isProducerTargetCurrent(target)) return Promise.resolve({ outcome: 'refused' });
        const previous = this._producerControlTails.get(target.producer);
        const control = { disposalFailures: [] };
        const task = (async () => {
            if (previous) await previous.settled;
            if (!this.isProducerTargetCurrent(target)) return { outcome: 'refused' };
            if (!target.peer.data.joined) throw new Error('Peer not yet joined');
            const wasPaused = target.producer.paused;
            const result = await this._runProducerOperation(target, method);
            if (result?.outcome === 'refused') return result;
            try {
                const auditResult = await writeAudit();
                if (auditResult?.outcome === 'refused') return auditResult;
            } catch (auditError) {
                try {
                    if (wasPaused !== (method === 'pause')) {
                        await this._runProducerOperation(target, wasPaused ? 'pause' : 'resume');
                    }
                } catch (revertError) {
                    control.disposalFailures.push(revertError);
                    throw new AggregateError([auditError, revertError], 'Producer control audit failed and its effect could not be reverted');
                }
                throw auditError;
            }
            return this.isProducerTargetCurrent(target) ? 'Success' : { outcome: 'refused' };
        })().finally(() => {
            this._producerControlTasks.delete(control);
            if (this._producerControlTails.get(target.producer) === control) {
                this._producerControlTails.delete(target.producer);
            }
        });
        control.settled = Promise.allSettled([task]);
        this._producerControlTails.set(target.producer, control);
        this._producerControlTasks.add(control);
        return task;
    }

    async pauseProducer(peerId, producerId) {
        const target = this.captureProducerTarget(peerId, producerId);
        if (target.outcome === 'refused') return target;
        if (!target.peer.data.joined) throw new Error('Peer not yet joined');
        const result = await this._runProducerOperation(target, 'pause');
        return result?.outcome === 'refused' ? result : 'Success';
    }

    async resumeProducer(peerId, producerId) {
        const target = this.captureProducerTarget(peerId, producerId);
        if (target.outcome === 'refused') return target;
        if (!target.peer.data.joined) throw new Error('Peer not yet joined');
        const result = await this._runProducerOperation(target, 'resume');
        return result?.outcome === 'refused' ? result : 'Success';
    }

    async collectProducerStats(target) {
        return this._runProducerOperation(target, 'getStats');
    }

    async getProducerStats(producerId) {
        const producer = this._roomCore.producers.get(producerId);
        const target = this.captureProducerTarget(producer?.appData?.peerId, producerId);
        if (target.outcome === 'refused') return target;
        const stats = await this.collectProducerStats(target);
        if (stats?.outcome === 'refused') return stats;
        const score = this._producerScores.has(producerId)
            ? this._producerScores.get(producerId)
            : null;

        return {
            producerId,
            stats,
            score,
            kind: producer.kind,
            paused: producer.paused,
            closed: producer.closed
        };
    }

    /**
     * Cleanup all stats collection intervals
     */
    async cleanup() {
        logger.debug('Cleaning up producer stats collection');
        await this._drainPendingTasks();
        this._stopAllProducerStatsCollection();
        if (this._trackedStatsProducers.size !== 0) {
            throw new Error('Producer stats ownership remains during cleanup');
        }
        this._producerScores.clear();
        this._roomCore.off('newListener', this._handleRoomCoreNewListener);
        this._roomCore.off('removeListener', this._handleRoomCoreRemoveListener);
    }

}

import { projectPublicProducerAppData } from '../../../../shared/mediaProduceContract.mjs';
import { recordMediaResourceEvent, readMediaResourceEvents } from '../mediaResourceDiagnostics.js';
// RoomMediaConsumer.js - Media consumption and data channel consumption management
import Logger from '../../Logger.js';
import { errors } from 'mediasoup';
import { peerConnections } from '../peerManager.js';
import { normalizeConsumerRtpParametersForPeer } from './H264RtpParameterNormalizer.js';
import { attachConsumerFreezeTraceDiagnostics } from './ConsumerFreezeTrace.js';

const logger = new Logger('RoomMediaConsumer');
const CONSUMABLE_TRACK_SLOTS_PER_PARTICIPANT = 4;
export const CONSUMER_TARGET_GONE_ERROR_CODE = 'ROOM_CONSUMER_TARGET_GONE';

export function isNativeConsumerTargetGoneError(error) {
    return !(error instanceof AggregateError) && error instanceof errors.NotFoundError;
}

// Stats collection interval for room video consumers (ms)
const CONSUMER_STATS_INTERVAL = 5000;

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

function areConsumerScoresEqual(previous, next) {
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

function normalizeConsumerLayers(layers) {
    return {
        spatialLayer: layers?.spatialLayer ?? null,
        temporalLayer: layers?.temporalLayer ?? null
    };
}

function areConsumerLayersEqual(previous, next) {
    if (!previous || !next) {
        return previous === next;
    }

    return (
        previous.spatialLayer === next.spatialLayer &&
        previous.temporalLayer === next.temporalLayer
    );
}


function pushConsumerDebugEvent(consumer, event, detail = null) {
    recordMediaResourceEvent(consumer, event, detail);
}

export function createConsumerTargetGoneError(cause = null) {
    const error = new Error('Consumer target left during creation', cause ? { cause } : undefined);
    error.code = CONSUMER_TARGET_GONE_ERROR_CODE;
    return error;
}

export class RoomMediaConsumer {
    constructor(roomCore, peerManager, { requireConsumerAccess }) {
        if (typeof requireConsumerAccess !== 'function') throw new TypeError('Consumer access dependency is required');
        this._requireConsumerAccess = requireConsumerAccess;
        this._roomCore = roomCore;
        this._peerManager = peerManager;
        // Track active room video consumers for shared stats collection.
        this._trackedStatsConsumers = new Map();
        this._statsInterval = null;
        this._statsCollectionInFlight = false;
        // Track consumer scores
        this._consumerScores = new Map();
        // Track consumer layer snapshots to avoid duplicate notifications.
        this._consumerLayers = new Map();
        this._relationTasksByPeer = new Map();
        this._pendingConsumerSlotsByPeer = new Map();
        this._consumerLifecycles = new Map();
        this._closed = false;

        this._handleRoomCoreNewListener = (eventName) => {
            if (eventName !== 'consumerStats' || this._trackedStatsConsumers.size === 0) {
                return;
            }

            queueMicrotask(() => {
                this._ensureConsumerStatsCollection();
            });
        };

        this._handleRoomCoreRemoveListener = (eventName) => {
            if (eventName === 'consumerStats' && !this._hasConsumerStatsListeners()) {
                this._stopAllConsumerStatsCollection();
            }
        };

        this._roomCore.on('newListener', this._handleRoomCoreNewListener);
        this._roomCore.on('removeListener', this._handleRoomCoreRemoveListener);
    }

    _hasConsumerStatsListeners() {
        return this._roomCore.listenerCount('consumerStats') > 0;
    }

    _ensureConsumerStatsCollection() {
        if (
            this._statsInterval ||
            this._trackedStatsConsumers.size === 0 ||
            !this._hasConsumerStatsListeners()
        ) {
            return;
        }

        logger.debug(`Starting shared stats collection for ${this._trackedStatsConsumers.size} consumer(s)`);

        this._statsInterval = setInterval(() => {
            void this._collectTrackedConsumerStats();
        }, CONSUMER_STATS_INTERVAL);
    }

    _stopAllConsumerStatsCollection() {
        if (!this._statsInterval) {
            return;
        }

        clearInterval(this._statsInterval);
        this._statsInterval = null;
        logger.debug('Stopped shared consumer stats collection');
    }

    async _collectTrackedConsumerStats() {
        if (this._statsCollectionInFlight) {
            return;
        }

        if (this._trackedStatsConsumers.size === 0 || !this._hasConsumerStatsListeners()) {
            this._stopAllConsumerStatsCollection();
            return;
        }

        this._statsCollectionInFlight = true;

        try {
            const trackedConsumers = Array.from(this._trackedStatsConsumers.values());

            await Promise.allSettled(
                trackedConsumers.map(async ({ consumer, peerId, roomId }) => {
                    if (consumer.closed) {
                        this._stopConsumerStatsCollection(consumer.id);
                        return;
                    }

                    const stats = await consumer.getStats();
                    const processedStats = this._processConsumerStats(stats, consumer.id, peerId, roomId);

                    if (!processedStats) {
                        return;
                    }

                    processedStats.score = this._consumerScores.has(consumer.id)
                        ? this._consumerScores.get(consumer.id)
                        : consumer.score;
                    processedStats.currentLayers = consumer.currentLayers;
                    processedStats.preferredLayers = consumer.preferredLayers;

                    this._roomCore.emit('consumerStats', processedStats);
                })
            );
        } finally {
            this._statsCollectionInFlight = false;

            if (this._trackedStatsConsumers.size === 0 || !this._hasConsumerStatsListeners()) {
                this._stopAllConsumerStatsCollection();
            }
        }
    }

    _notifyPeer(peerId, event, data) {
        this._peerManager.notifyPeer(peerId, event, data).catch(() => {});
    }

    _notifyConsumerScoreIfChanged(peerId, consumer, score = consumer.score) {
        const hadPreviousScore = this._consumerScores.has(consumer.id);
        const previousScore = this._consumerScores.get(consumer.id);

        if (hadPreviousScore && areConsumerScoresEqual(previousScore, score)) {
            return;
        }

        this._consumerScores.set(consumer.id, score);
        this._notifyPeer(peerId, 'consumerScore', { consumerId: consumer.id, score });
    }

    _notifyConsumerLayersIfChanged(peerId, consumerId, layers) {
        const normalizedLayers = normalizeConsumerLayers(layers);
        const previousLayers = this._consumerLayers.get(consumerId);

        if (previousLayers && areConsumerLayersEqual(previousLayers, normalizedLayers)) {
            return;
        }

        this._consumerLayers.set(consumerId, normalizedLayers);
        this._notifyPeer(peerId, 'consumerLayersChanged', {
            consumerId,
            ...normalizedLayers
        });
    }

    /**
     * Start collecting stats for a room video consumer
     */
    _startConsumerStatsCollection(consumer, peerId, roomId) {
        if (consumer.kind !== 'video') {
            return;
        }

        this._trackedStatsConsumers.set(consumer.id, { consumer, peerId, roomId });
        this._ensureConsumerStatsCollection();
    }

    /**
     * Stop collecting stats for a consumer
     */
    _stopConsumerStatsCollection(consumerId) {
        const hadTrackedConsumer = this._trackedStatsConsumers.delete(consumerId);
        this._consumerScores.delete(consumerId);
        this._consumerLayers.delete(consumerId);

        if (hadTrackedConsumer) {
            logger.debug(`Stopped stats collection for consumer ${consumerId}`);
        }

        if (this._trackedStatsConsumers.size === 0) {
            this._stopAllConsumerStatsCollection();
        }
    }

    async closeConsumersForPeer(peerId) {
        const peer = this._roomCore.peers.get(peerId);
        const consumers = peer?.data?.consumers;
        if (!consumers || consumers.size === 0) {
            return 0;
        }
        let closedCount = 0;
        const failures = [];
        for (const consumer of Array.from(consumers.values())) {
            try {
                await this.closeConsumer(peerId, consumer.id, { notifyPeer: false });
                closedCount += 1;
            } catch (error) {
                failures.push(error);
            }
        }
        if (failures.length > 0) {
            throw new AggregateError(failures, `Failed to close consumers for peer ${peerId}`);
        }
        return closedCount;
    }

    /**
     * Process raw consumer stats into structured format
     */
    _processConsumerStats(stats, consumerId, peerId, roomId) {
        const processed = {
            timestamp: Date.now(),
            consumerId,
            peerId,
            roomId,
            type: 'consumer'
        };

        // Read the receiver statistics reported by the consumer.
        for (const stat of stats) {
            if (stat.type === 'outbound-rtp') {
                processed.kind = stat.kind;
                processed.mimeType = stat.mimeType;
                processed.bitrate = stat.bitrate || 0;
                processed.byteCount = stat.byteCount || 0;
                processed.packetCount = stat.packetCount || 0;
                processed.packetsLost = stat.packetsLost || 0;
                processed.packetsDiscarded = stat.packetsDiscarded || 0;
                processed.packetsRepaired = stat.packetsRepaired || 0;
                processed.packetsRetransmitted = stat.packetsRetransmitted || 0;
                processed.jitter = stat.jitter || 0;
            }
        }

        processed.recentEvents = readMediaResourceEvents(this._roomCore.consumers.get(consumerId));

        return processed;
    }

    _logConsumerEvidence(consumer, event, detail = null) {
        if (consumer.kind !== 'video' || !logger.debug.enabled) return;
        logger.debug('consumer-evidence %s', JSON.stringify({
            observedAtMs: Date.now(), roomId: this._roomCore.roomId,
            consumerId: consumer.id, producerId: consumer.producerId, event, detail
        }));
    }

    _attachConsumerEvidence(consumer, transport) {
        if (consumer.kind !== 'video') return;
        const log = (event, detail = null) => this._logConsumerEvidence(consumer, event, detail);
        consumer.on('score', score => log('score', score));
        consumer.on('producerpause', () => log('producerpause'));
        consumer.on('producerresume', () => log('producerresume'));
        consumer.observer.on('pause', () => log('pause'));
        consumer.observer.on('resume', () => log('resume'));
        consumer.on('layerschange', layers => {
            const observedAtMs = Date.now();
            const selectedLayers = layers ? normalizeConsumerLayers(layers) : null;
            log('layerschange', selectedLayers);
            if (!logger.debug.enabled) return;
            const producer = this._roomCore.producers.get(consumer.producerId);
            if (!producer || producer.closed) {
                log('producer-rtp-unavailable', { layersChangedAtMs: observedAtMs, reason: 'producer-closed' });
                return;
            }
            void producer.getStats().then(stats => {
                log('producer-rtp', {
                    layersChangedAtMs: observedAtMs, layers: selectedLayers,
                    encodings: stats.filter(stat => stat.type === 'inbound-rtp').slice(0, 8).map(stat => ({
                        timestamp: stat.timestamp,
                        rid: producer.rtpParameters?.encodings?.find(encoding => encoding.ssrc === stat.ssrc)?.rid ?? null,
                        ssrc: stat.ssrc,
                        byteCount: stat.byteCount, packetCount: stat.packetCount, bitrate: stat.bitrate
                    }))
                });
            }).catch(error => log('producer-rtp-failed', {
                layersChangedAtMs: observedAtMs, name: error.name, code: error.code ?? null
            }));
        });
        log('registered', {
            paused: consumer.paused, producerPaused: consumer.producerPaused,
            layers: consumer.currentLayers ?? null, score: consumer.score,
            preferredLayers: consumer.preferredLayers ?? null
        });
        if (transport && process.env.ENABLE_FREEZE_TRACE_EVENTS === '1') {
            const traceListener = trace => {
                if (trace.type !== 'bwe') return;
                log('bwe', {
                    transportId: transport.id, timestamp: trace.timestamp,
                    availableBitrate: trace.info?.availableBitrate ?? null,
                    desiredBitrate: trace.info?.desiredBitrate ?? null,
                    effectiveDesiredBitrate: trace.info?.effectiveDesiredBitrate ?? null
                });
            };
            transport.on('trace', traceListener);
            consumer.observer.once('close', () => transport.off('trace', traceListener));
            void transport.enableTraceEvent(['bwe']).catch(error => log('bwe-trace-failed', {
                name: error.name, code: error.code ?? null
            }));
        }
    }

    registerConsumer({ consumer, consumerPeer, producerPeerId, transportId, notificationMode }) {
        if (!consumer || !consumer.id || !consumer.observer) {
            throw new TypeError('registerConsumer requires consumer');
        }
        if (!consumerPeer || !consumerPeer.id || !consumerPeer.data?.consumers) {
            throw new TypeError('registerConsumer requires consumerPeer');
        }
        if (typeof producerPeerId !== 'string' || producerPeerId.trim() === '') {
            throw new TypeError('registerConsumer requires producerPeerId');
        }
        if (typeof transportId !== 'string' || transportId.trim() === '') {
            throw new TypeError('registerConsumer requires transportId');
        }
        if (notificationMode !== 'room' && notificationMode !== 'ghost') {
            throw new TypeError('registerConsumer requires notificationMode');
        }

        const lifecycle = {
            consumer,
            consumerPeer,
            producerPeerId,
            transportId,
            notificationMode,
            announced: false,
            closeNotified: false,
            finalized: false,
            finalize: null
        };
        lifecycle.finalize = () => {
            if (lifecycle.finalized) {
                return;
            }
            if (consumerPeer.data.consumers.get(consumer.id) === consumer) {
                consumerPeer.data.consumers.delete(consumer.id);
            }
            if (this._roomCore.consumers.get(consumer.id) === consumer) {
                this._roomCore.consumers.delete(consumer.id);
                this._roomCore.consumerTransportIds.delete(consumer.id);
                this._consumerScores.delete(consumer.id);
                this._consumerLayers.delete(consumer.id);
            }
            if (this._consumerLifecycles.get(consumer.id) === lifecycle) {
                this._consumerLifecycles.delete(consumer.id);
            }
            if (this._trackedStatsConsumers.get(consumer.id)?.consumer === consumer) this._stopConsumerStatsCollection(consumer.id);
            lifecycle.finalized = true;
        };

        consumer.observer.once('close', lifecycle.finalize);
        consumerPeer.data.consumers.set(consumer.id, consumer);
        this._roomCore.consumers.set(consumer.id, consumer);
        this._roomCore.consumerTransportIds.set(consumer.id, transportId);
        this._consumerLifecycles.set(consumer.id, lifecycle);
        this._attachConsumerEvidence(consumer, consumerPeer.data.transports.get(transportId));
        return lifecycle;
    }

    _notifyConsumerClosed(lifecycle) {
        if (lifecycle.closeNotified || lifecycle.notificationMode !== 'room') {
            return Promise.resolve();
        }
        if (lifecycle.notificationTask) return lifecycle.notificationTask;
        lifecycle.notificationTask = this._peerManager.notifyPeer(lifecycle.consumerPeer.id, 'consumerClosed', {
            roomId: this._roomCore.roomId,
            consumerId: lifecycle.consumer.id,
            peerId: lifecycle.producerPeerId
        }).then(() => { lifecycle.closeNotified = true; }).finally(() => { lifecycle.notificationTask = null; });
        return lifecycle.notificationTask;
    }

    async closeConsumer(peerId, consumerId, { notifyPeer }) {
        if (typeof notifyPeer !== 'boolean') {
            throw new TypeError('closeConsumer requires notifyPeer');
        }
        const lifecycle = this._consumerLifecycles.get(consumerId);
        const consumer = lifecycle?.consumer;
        if (!consumer || lifecycle.consumerPeer.id !== peerId) {
            throw new Error(`consumer with id "${consumerId}" not found`);
        }
        if (!consumer.closed) {
            consumer.close();
        }
        lifecycle.finalize();
        if (notifyPeer) {
            await this._notifyConsumerClosed(lifecycle);
        }
        return {
            consumerId,
            producerPeerId: lifecycle.producerPeerId,
            kind: consumer.kind
        };
    }

    createConsumer({ consumerPeer, producerPeer, producer, forceManualVideo = false }) {
        const producerAppData = producerPeer.data.producerAppDataMap?.get(producer.id) || producer.appData;
        const isScreenShareProducer = producerAppData?.share === true;
        const isManualWebcamProducer = (
            producer.kind === 'video' &&
            producerAppData?.producerType === 'webcam'
        );

        if (isScreenShareProducer) {
            logger.debug(
                `Skipping room consumer creation for screen share producer ` +
                `[consumerPeer:${consumerPeer.id}, producerPeer:${producerPeer.id}, producerId:${producer.id}]`
            );
            return;
        }
        if (isManualWebcamProducer && forceManualVideo !== true) {
            logger.debug(
                `Skipping automatic room consumer creation for webcam producer ` +
                `[consumerPeer:${consumerPeer.id}, producerPeer:${producerPeer.id}, producerId:${producer.id}]`
            );
            return;
        }

        const canConsume = Boolean(
            consumerPeer.data.rtpCapabilities &&
            this._roomCore.mediasoupRouter.canConsume({
                producerId: producer.id,
                rtpCapabilities: consumerPeer.data.rtpCapabilities
            })
        );

        // NOTE: Don't create the Consumer if the remote Peer cannot consume it.
        if (!canConsume) {
            return;
        }

        const transport = Array.from(consumerPeer.data.transports.values())
            .find((t) => t.appData.consuming);

        logger.debug(`Creating consumer for ${producer.kind} [consumerPeer:${consumerPeer.id}, producerPeer:${producerPeer.id}, producerId:${producer.id}]`);

        if (!transport) {
            throw new Error(`No consuming transport found for peer ${consumerPeer.id}`);
        }

        if (this._closed) {
            throw new Error('RoomMediaConsumer is closed');
        }
        if (!Number.isSafeInteger(this._roomCore.maxParticipants) || this._roomCore.maxParticipants < 1) {
            throw new Error('RoomMediaConsumer requires positive maxParticipants');
        }
        if (!Number.isSafeInteger(this._roomCore.consumerReplicas) || this._roomCore.consumerReplicas < 0) {
            throw new Error('RoomMediaConsumer requires non-negative consumerReplicas');
        }

        const consumerCount = 1 + this._roomCore.consumerReplicas;
        const maxConsumersPerPeer = this._roomCore.maxParticipants
            * CONSUMABLE_TRACK_SLOTS_PER_PARTICIPANT
            * consumerCount;
        if (!Number.isSafeInteger(maxConsumersPerPeer) || maxConsumersPerPeer < 1) {
            throw new Error('RoomMediaConsumer capacity is invalid');
        }
        const liveConsumers = Array.from(consumerPeer.data.consumers.values())
            .filter((consumer) => consumer.producerId === producer.id && consumer.closed !== true);
        if (liveConsumers.length >= consumerCount) {
            return Promise.resolve(liveConsumers.slice(0, consumerCount));
        }

        let peerRelations = this._relationTasksByPeer.get(consumerPeer);
        if (!peerRelations) {
            peerRelations = new Map();
            this._relationTasksByPeer.set(consumerPeer, peerRelations);
        }
        const existingRelation = peerRelations.get(producer.id);
        if (existingRelation) {
            return existingRelation.task;
        }

        const missingCount = consumerCount - liveConsumers.length;
        const pendingSlots = this._pendingConsumerSlotsByPeer.get(consumerPeer) || 0;
        const activeConsumers = Array.from(consumerPeer.data.consumers.values())
            .filter((consumer) => consumer.closed !== true).length;
        if (activeConsumers + pendingSlots + missingCount > maxConsumersPerPeer) {
            const error = new Error('Consumer capacity reached');
            error.code = 'ROOM_CONSUMER_CAPACITY_REACHED';
            throw error;
        }
        this._pendingConsumerSlotsByPeer.set(consumerPeer, pendingSlots + missingCount);

        const producerPeerConnection = peerConnections.get(producerPeer.id);
        const producerUserId = producerPeerConnection?.user?.id;

        if (!producerUserId) {
            logger.warn(`Missing userId for producer peer ${producerPeer.id} in newConsumer event`);
        }

        const relation = { task: null };
        const task = this._createConsumerRelation({
            consumerPeer,
            producerPeer,
            producer,
            producerAppData,
            producerUserId,
            transport,
            liveConsumers,
            missingCount
        });
        relation.task = task;
        peerRelations.set(producer.id, relation);
        const clearRelation = () => {
            if (peerRelations.get(producer.id) === relation) {
                peerRelations.delete(producer.id);
                if (peerRelations.size === 0) {
                    this._relationTasksByPeer.delete(consumerPeer);
                }
            }
        };
        task.then(clearRelation, clearRelation);
        return task;
    }

    async _createConsumerRelation({
        consumerPeer,
        producerPeer,
        producer,
        producerAppData,
        producerUserId,
        transport,
        liveConsumers,
        missingCount
    }) {
        let remainingReservation = missingCount;
        const creations = Array.from({ length: missingCount }, () => this._createSingleConsumer({
            consumerPeer,
            producerPeer,
            producer,
            producerAppData,
            producerUserId,
            transport,
            onRegistered: () => {
                remainingReservation -= 1;
                this._releasePendingConsumerSlots(consumerPeer, 1);
            }
        }));
        const settled = await Promise.allSettled(creations);
        const failures = settled.filter((result) => result.status === 'rejected').map((result) => result.reason);
        const created = settled.filter((result) => result.status === 'fulfilled').map((result) => result.value);
        try {
            if (failures.length > 0) {
                const cleanupFailures = [];
                for (const consumer of created) {
                    try {
                        if (!consumer.closed) {
                            consumer.close();
                        }
                        this._consumerLifecycles.get(consumer.id)?.finalize();
                    } catch (error) {
                        cleanupFailures.push(error);
                    }
                }
                if (cleanupFailures.length === 0 && failures.every(error => error?.code === CONSUMER_TARGET_GONE_ERROR_CODE)) {
                    throw createConsumerTargetGoneError(new AggregateError(failures, 'Media delivery targets retired'));
                }
                if (failures.length + cleanupFailures.length > 1) {
                    throw new AggregateError([...failures, ...cleanupFailures], 'Consumer relation creation failed', { cause: failures[0] });
                }
                throw failures[0];
            }
            return [...liveConsumers, ...created];
        } finally {
            if (remainingReservation > 0) {
                this._releasePendingConsumerSlots(consumerPeer, remainingReservation);
            }
        }
    }

    _releasePendingConsumerSlots(consumerPeer, count) {
        const remaining = (this._pendingConsumerSlotsByPeer.get(consumerPeer) || 0) - count;
        if (remaining < 0) {
            throw new Error(`Consumer reservation underflow for peer ${consumerPeer.id}`);
        }
        if (remaining === 0) {
            this._pendingConsumerSlotsByPeer.delete(consumerPeer);
        } else {
            this._pendingConsumerSlotsByPeer.set(consumerPeer, remaining);
        }
    }

    async _assertConsumerAccess(consumerPeer) {
        const userId = peerConnections.get(consumerPeer.id)?.user?.id;
        if (!userId) throw createConsumerTargetGoneError();
        try {
            await this._requireConsumerAccess(userId);
        } catch (error) {
            if (error?.code === 'CONVERSATION_ACCESS_DENIED') throw createConsumerTargetGoneError(error);
            throw error;
        }
    }

    async _createSingleConsumer({
        consumerPeer,
        producerPeer,
        producer,
        producerAppData,
        producerUserId,
        transport,
        onRegistered
    }) {
        let consumer = null;
        let lifecycle = null;
        let registeredConsumerCurrent = null;
        const creationContextCurrent = () => (
            !this._closed
            && !consumerPeer.retiring
            && !producerPeer.retiring
            && !transport.closed
            && !producer.closed
            && this._roomCore.peers.get(consumerPeer.id) === consumerPeer
            && consumerPeer.data.transports.get(transport.id) === transport
            && this._roomCore.peers.get(producerPeer.id) === producerPeer
            && producerPeer.data.producers.get(producer.id) === producer
            && this._roomCore.producers.get(producer.id) === producer
        );
        try {
            if (!creationContextCurrent()) throw createConsumerTargetGoneError();
            await this._assertConsumerAccess(consumerPeer);
            if (!creationContextCurrent()) throw createConsumerTargetGoneError();
            consumer = await transport.consume({
                producerId: producer.id,
                rtpCapabilities: consumerPeer.data.rtpCapabilities,
                enableRtx: true,
                paused: true
            });
            if (!creationContextCurrent() || consumer.closed) {
                throw createConsumerTargetGoneError();
            }

            lifecycle = this.registerConsumer({
                consumer,
                consumerPeer,
                producerPeerId: producerPeer.id,
                transportId: transport.id,
                notificationMode: 'room'
            });
            registeredConsumerCurrent = () => (
                creationContextCurrent()
                && !consumer.closed
                && this._roomCore.consumers.get(consumer.id) === consumer
                && consumerPeer.data.consumers.get(consumer.id) === consumer
            );
            onRegistered();
            pushConsumerDebugEvent(consumer, 'created', {
                producerId: producer.id,
                share: producerAppData?.share === true
            });

            consumer.on('transportclose', () => {
                pushConsumerDebugEvent(consumer, 'transportclose');
                this._notifyConsumerClosed(lifecycle).catch((error) => {
                    logger.error('Failed to notify consumer transport close', {
                        consumerId: consumer.id,
                        error: error?.message || String(error)
                    });
                });
            });
            consumer.on('producerclose', () => {
                pushConsumerDebugEvent(consumer, 'producerclose');
                this._notifyConsumerClosed(lifecycle).catch((error) => {
                    logger.error('Failed to notify consumer producer close', {
                        consumerId: consumer.id,
                        error: error?.message || String(error)
                    });
                });
            });
            consumer.on('producerpause', () => {
                pushConsumerDebugEvent(consumer, 'producerpause');
                this._notifyPeer(consumerPeer.id, 'consumerPaused', {
                    roomId: this._roomCore.roomId,
                    consumerId: consumer.id,
                    peerId: producerPeer.id
                });
            });
            consumer.on('producerresume', () => {
                pushConsumerDebugEvent(consumer, 'producerresume');
                this._notifyPeer(consumerPeer.id, 'consumerResumed', {
                    roomId: this._roomCore.roomId,
                    consumerId: consumer.id,
                    peerId: producerPeer.id
                });
            });
            consumer.on('score', (score) => {
                pushConsumerDebugEvent(consumer, 'score', score);
                this._notifyConsumerScoreIfChanged(consumerPeer.id, consumer, score);
            });
            consumer.on('layerschange', (layers) => {
                pushConsumerDebugEvent(consumer, 'layerschange', normalizeConsumerLayers(layers));
                this._notifyConsumerLayersIfChanged(consumerPeer.id, consumer.id, layers);
            });

            if (consumer.kind === 'video') {
                await attachConsumerFreezeTraceDiagnostics(consumer, this._roomCore, consumerPeer.id);
            }

            const normalizedConsumerRtp = normalizeConsumerRtpParametersForPeer(
                consumer.rtpParameters,
                consumerPeer.data.rtpCapabilities
            );
            await this._peerManager.requestToPeer(
                consumerPeer.id,
                'newConsumer',
                {
                    peerId: producerPeer.id,
                    userId: producerUserId,
                    producerId: producer.id,
                    id: consumer.id,
                    kind: consumer.kind,
                    rtpParameters: normalizedConsumerRtp.rtpParameters,
                    type: consumer.type,
                    appData: projectPublicProducerAppData(producerAppData),
                    producerPaused: consumer.producerPaused,
                    roomId: this._roomCore.roomId
                }
            );
            lifecycle.announced = true;
            if (!registeredConsumerCurrent()) {
                throw createConsumerTargetGoneError();
            }
            await consumer.resume();
            if (!registeredConsumerCurrent()) throw createConsumerTargetGoneError();
            if (consumer.kind === 'video') {
                this._startConsumerStatsCollection(consumer, consumerPeer.id, this._roomCore.roomId);
            }
            this._notifyConsumerScoreIfChanged(consumerPeer.id, consumer);
            return consumer;
        } catch (error) {
            const targetGone = registeredConsumerCurrent !== null && !registeredConsumerCurrent();
            const failures = [error];
            if (consumer) {
                try {
                    if (!consumer.closed) {
                        consumer.close();
                    }
                    lifecycle?.finalize();
                } catch (cleanupError) {
                    failures.push(cleanupError);
                }
                if (lifecycle?.announced) {
                    try {
                        await this._notifyConsumerClosed(lifecycle);
                    } catch (notificationError) {
                        failures.push(notificationError);
                    }
                }
            }
            if (failures.length > 1) {
                throw new AggregateError(failures, error.message, { cause: error });
            }
            if (error?.code === CONSUMER_TARGET_GONE_ERROR_CODE) {
                throw error;
            }
            if (targetGone || !creationContextCurrent()) {
                throw createConsumerTargetGoneError(error);
            }
            throw error;
        }
    }

    async closeAllConsumers() {
        this._closed = true;
        const failures = [];
        const pendingTasks = Array.from(this._relationTasksByPeer.values())
            .flatMap((relations) => Array.from(relations.values()).map((relation) => relation.task));
        const pendingResults = await Promise.allSettled(pendingTasks);
        failures.push(...pendingResults
            .filter((result) => result.status === 'rejected' && result.reason?.code !== CONSUMER_TARGET_GONE_ERROR_CODE)
            .map((result) => result.reason));
        for (const [consumerId, lifecycle] of Array.from(this._consumerLifecycles.entries())) {
            try {
                if (!lifecycle.consumer.closed) {
                    lifecycle.consumer.close();
                }
                lifecycle.finalize();
            } catch (error) {
                failures.push(error);
            }
            if (this._consumerLifecycles.get(consumerId) === lifecycle) {
                failures.push(new Error(`Consumer ${consumerId} did not finalize`));
            }
        }
        if (
            this._consumerLifecycles.size !== 0
            || this._roomCore.consumers.size !== 0
            || this._roomCore.consumerTransportIds.size !== 0
            || this._relationTasksByPeer.size !== 0
            || this._pendingConsumerSlotsByPeer.size !== 0
        ) {
            failures.push(new Error('RoomMediaConsumer terminal state is not empty'));
        }
        if (failures.length > 0) {
            throw new AggregateError(failures, 'Failed to close all consumers');
        }
    }

    resolveConsumerTarget(peerId, consumerId) {
        const peer = this._roomCore.peers.get(peerId);
        const consumer = peer?.data.consumers.get(consumerId);
        if (!peer || !consumer || consumer.closed || this._roomCore.consumers.get(consumerId) !== consumer) {
            return { outcome: 'refused', code: CONSUMER_TARGET_GONE_ERROR_CODE };
        }
        return { peer, consumer };
    }

    async _runConsumerNativeOperation(consumer, method, ...args) {
        try {
            return await consumer[method](...args);
        } catch (error) {
            if (!isNativeConsumerTargetGoneError(error)) throw error;
            return { outcome: 'refused', code: CONSUMER_TARGET_GONE_ERROR_CODE };
        }
    }

    captureConsumerTarget(peerId, consumerId) {
        const resolved = this.resolveConsumerTarget(peerId, consumerId);
        if (resolved.outcome === 'refused') return resolved;
        const transportId = this._roomCore.consumerTransportIds.get(consumerId);
        const connection = peerConnections.get(peerId);
        const lifecycle = this._consumerLifecycles.get(consumerId);
        const ghostOwnership = lifecycle?.notificationMode === 'ghost' && lifecycle.consumerPeer === resolved.peer
            && lifecycle.consumer === resolved.consumer ? lifecycle : null;
        const target = { ...resolved, peerId, consumerId, transportId, ghostOwnership,
            transport: resolved.peer.data.transports.get(transportId), connection, connectionUserId: connection?.user?.id };
        return this.isConsumerTargetCurrent(target) ? target : { outcome: 'refused', code: CONSUMER_TARGET_GONE_ERROR_CODE };
    }

    isConsumerTargetCurrent(target) {
        const { peerId, peer, consumerId, consumer, transportId, transport, connection, connectionUserId, ghostOwnership } = target;
        const connectionCurrent = connection
            ? peerConnections.get(peerId) === connection && connection.user?.id === connectionUserId
            : Boolean(ghostOwnership) && this._consumerLifecycles.get(consumerId) === ghostOwnership
                && ghostOwnership.notificationMode === 'ghost' && ghostOwnership.consumerPeer === peer
                && ghostOwnership.consumer === consumer && !peerConnections.has(peerId);
        return !this._closed && !this._roomCore.closed && !peer.retiring && connectionCurrent
            && this._roomCore.peers.get(peerId) === peer
            && !consumer.closed && peer.data.consumers.get(consumerId) === consumer
            && this._roomCore.consumers.get(consumerId) === consumer
            && this._roomCore.consumerTransportIds.get(consumerId) === transportId
            && Boolean(transport) && !transport.closed && peer.data.transports.get(transportId) === transport;
    }

    async _runOwnedConsumerOperation(target, method) {
        if (!this.isConsumerTargetCurrent(target)) return { outcome: 'refused', code: CONSUMER_TARGET_GONE_ERROR_CODE };
        let result;
        try { result = await target.consumer[method](); }
        catch (error) {
            if (!(error instanceof AggregateError) && (error instanceof errors.NotFoundError
                || (error instanceof errors.WorkerClosedError && !this.isConsumerTargetCurrent(target)))) {
                return { outcome: 'refused', code: CONSUMER_TARGET_GONE_ERROR_CODE };
            }
            throw error;
        }
        return this.isConsumerTargetCurrent(target) ? result : { outcome: 'refused', code: CONSUMER_TARGET_GONE_ERROR_CODE };
    }

    async pauseConsumer(peerId, consumerId) {
        const target = this.captureConsumerTarget(peerId, consumerId);
        if (target.outcome === 'refused') return target;
        const { peer } = target;
        if (!peer.data.joined)
            throw new Error('Peer not yet joined');

        const outcome = await this._runOwnedConsumerOperation(target, 'pause');
        if (outcome?.outcome === 'refused') return outcome;
        return "Success";
    }

    async resumeConsumer(peerId, consumerId) {
        const target = this.captureConsumerTarget(peerId, consumerId);
        if (target.outcome === 'refused') return target;
        const { peer } = target;
        if (!peer.data.joined)
            throw new Error('Peer not yet joined');

        const outcome = await this._runOwnedConsumerOperation(target, 'resume');
        if (outcome?.outcome === 'refused') return outcome;
        return "Success";
    }

    async setConsumerPreferredLayers(peerId, consumerId, spatialLayer, temporalLayer) {
        const target = this.resolveConsumerTarget(peerId, consumerId);
        if (target.outcome === 'refused') return target;
        const { peer, consumer } = target;
        if (!peer.data.joined)
            throw new Error('Peer not yet joined');

        const previousSpatialLayer = consumer.preferredLayers?.spatialLayer ?? null;
        const previousTemporalLayer = consumer.preferredLayers?.temporalLayer ?? null;
        const outcome = await this._runConsumerNativeOperation(consumer, 'setPreferredLayers', { spatialLayer, temporalLayer });
        if (outcome?.outcome === 'refused') return outcome;
        const effectiveSpatialLayer = consumer.preferredLayers?.spatialLayer ?? null;
        const effectiveTemporalLayer = consumer.preferredLayers?.temporalLayer ?? null;
        this._logConsumerEvidence(consumer, 'preferred-layers-applied', {
            requested: { spatialLayer, temporalLayer },
            effective: { spatialLayer: effectiveSpatialLayer, temporalLayer: effectiveTemporalLayer }
        });
        if (
            previousSpatialLayer !== effectiveSpatialLayer ||
            previousTemporalLayer !== effectiveTemporalLayer
        ) {
            await this._notifyNativeProducerKeyframeRequested(consumer, 'preferred-layers-changed');
        }
        return "Success";
    }

    async setConsumerPriority(peerId, consumerId, priority) {
        const peer = await this._roomCore.peers.get(peerId);
        if (!peer.data.joined)
            throw new Error('Peer not yet joined');
        const consumer = peer.data.consumers.get(consumerId);

        if (!consumer)
            throw new Error(`consumer with id "${consumerId}" not found`);

        await consumer.setPriority(priority);
        return "Success";
    }

    async requestConsumerKeyFrame(peerId, consumerId) {
        const target = this.resolveConsumerTarget(peerId, consumerId);
        if (target.outcome === 'refused') return target;
        const { peer, consumer } = target;
        if (!peer.data.joined)
            throw new Error('Peer not yet joined');

        const outcome = await this._runConsumerNativeOperation(consumer, 'requestKeyFrame');
        if (outcome?.outcome === 'refused') return outcome;
        this._logConsumerEvidence(consumer, 'keyframe-request-forwarded', { reason: 'consumer-request' });
        await this._notifyNativeProducerKeyframeRequested(consumer, 'consumer-request');

        return "Success";
    }

    async _notifyNativeProducerKeyframeRequested(consumer, reason) {
        const producer = this._roomCore.producers.get(consumer.producerId);
        if (producer?.appData?.share === true) {
            for (const producerPeer of this._roomCore.peers.values()) {
                if (producerPeer.data.producers.has(producer.id)) {
                    this._logConsumerEvidence(consumer, 'producer-keyframe-request-forwarded', { reason });
                    await this._notifyPeer(producerPeer.id, 'producerKeyframeRequested', {
                        producerId: producer.id
                    });
                    return;
                }
            }
        }
    }

    captureConsumerStatsTarget(peerId, consumerId) {
        const target = this.captureConsumerTarget(peerId, consumerId);
        if (target.outcome === 'refused') return target;
        const producer = this._roomCore.producers.get(target.consumer.producerId);
        if (!producer || producer.closed) return { outcome: 'refused', code: CONSUMER_TARGET_GONE_ERROR_CODE };
        const sourcePeer = Array.from(this._roomCore.peers.values()).find(peer => peer.data.producers.get(producer.id) === producer);
        const sourceTransportId = this._roomCore.producerTransportIds.get(producer?.id);
        const sourceTransport = sourcePeer?.data.transports.get(sourceTransportId);
        const statsTarget = { ...target, producer, sourcePeer, sourceTransportId, sourceTransport,
            sourceConnection: peerConnections.get(sourcePeer?.id), sourceUserId: peerConnections.get(sourcePeer?.id)?.user?.id };
        return this.isConsumerStatsTargetCurrent(statsTarget) ? statsTarget : { outcome: 'refused', code: CONSUMER_TARGET_GONE_ERROR_CODE };
    }

    isConsumerStatsTargetCurrent(target) {
        const { producer, sourcePeer, sourceTransportId, sourceTransport, sourceConnection, sourceUserId } = target;
        return this.isConsumerTargetCurrent(target) && Boolean(producer) && !producer.closed
            && this._roomCore.producers.get(target.consumer.producerId) === producer
            && Boolean(sourcePeer) && !sourcePeer.retiring && this._roomCore.peers.get(sourcePeer.id) === sourcePeer
            && Boolean(sourceConnection) && peerConnections.get(sourcePeer.id) === sourceConnection && sourceConnection.user?.id === sourceUserId && sourcePeer.data.producers.get(producer.id) === producer
            && this._roomCore.producerTransportIds.get(producer.id) === sourceTransportId
            && Boolean(sourceTransport) && !sourceTransport.closed && sourcePeer.data.transports.get(sourceTransportId) === sourceTransport;
    }

    async collectConsumerStats(target) {
        if (!this.isConsumerStatsTargetCurrent(target)) return { outcome: 'refused', code: CONSUMER_TARGET_GONE_ERROR_CODE };
        const operations = [[target.consumer, 'getStats'], [target.consumer, 'dump'],
            [target.transport, 'getStats'], [target.producer, 'getStats']];
        const results = await Promise.allSettled(operations.map(async ([resource, method]) => resource[method]()));
        const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
        const resourceRetired = (resource) => {
            if (resource === target.consumer) return !this.isConsumerTargetCurrent(target);
            const source = resource === target.producer;
            const peer = source ? target.sourcePeer : target.peer;
            const transport = source ? target.sourceTransport : target.transport;
            const transportId = source ? target.sourceTransportId : target.transportId;
            const connection = source ? target.sourceConnection : target.connection;
            const connectionUserId = source ? target.sourceUserId : target.connectionUserId;
            const current = !this._closed && !this._roomCore.closed && !peer.retiring && !resource.closed && !transport.closed
                && this._roomCore.peers.get(peer.id) === peer && peerConnections.get(peer.id) === connection
                && connection?.user?.id === connectionUserId && peer.data.transports.get(transportId) === transport
                && (!source || (this._roomCore.producerTransportIds.get(resource.id) === transportId
                    && this._roomCore.producers.get(resource.id) === resource && peer.data.producers.get(resource.id) === resource));
            return !current;
        };
        const independentFailures = [...new Set(results.flatMap((result, index) => {
            if (result.status !== 'rejected') return [];
            const error = result.reason;
            if (!(error instanceof AggregateError) && (error instanceof errors.NotFoundError
                || (error instanceof errors.WorkerClosedError && resourceRetired(operations[index][0])))) return [];
            return [error];
        }))];
        if (independentFailures.length === 1) throw independentFailures[0];
        if (independentFailures.length > 1) throw new AggregateError(independentFailures, 'Consumer stats collection failed');
        if (failures.length || !this.isConsumerStatsTargetCurrent(target)) return { outcome: 'refused', code: CONSUMER_TARGET_GONE_ERROR_CODE };
        const [stats, dump, transportStats, producerStats] = results.map(result => result.value);
        return { stats, dump, transportStats, producerStats, producer: target.producer };
    }

    async getConsumerStats(consumerId) {
        const peerId = this._consumerLifecycles.get(consumerId)?.consumerPeer.id;
        const target = this.captureConsumerStatsTarget(peerId, consumerId);
        if (target.outcome === 'refused') return target;
        const { consumer } = target;
        const collected = await this.collectConsumerStats(target);
        if (collected.outcome === 'refused') return collected;
        const { stats, dump } = collected;
        const score = this._consumerScores.has(consumerId)
            ? this._consumerScores.get(consumerId)
            : consumer.score;

        const targetSpatialLayer = Number(dump?.targetSpatialLayer);
        const targetTemporalLayer = Number(dump?.targetTemporalLayer);
        const targetLayers = Number.isSafeInteger(targetSpatialLayer) && Number.isSafeInteger(targetTemporalLayer)
            ? { spatialLayer: targetSpatialLayer, temporalLayer: targetTemporalLayer }
            : null;
        const rtpStreamTemporalLayers = Number(dump?.rtpStream?.params?.temporalLayers);

        return {
            consumerId,
            stats,
            score,
            kind: consumer.kind,
            paused: consumer.paused,
            producerPaused: consumer.producerPaused,
            currentLayers: consumer.currentLayers,
            preferredLayers: consumer.preferredLayers,
            targetLayers,
            layerCapacity: {
                consumerEncodings: dump?.rtpParameters?.encodings || [],
                consumableEncodings: dump?.consumableRtpEncodings || [],
                rtpStreamTemporalLayers: Number.isSafeInteger(rtpStreamTemporalLayers)
                    ? rtpStreamTemporalLayers
                    : null
            }
        };
    }

    /**
     * Cleanup all stats collection intervals
     */
    cleanup() {
        logger.debug('Cleaning up consumer stats collection');
        this._stopAllConsumerStatsCollection();

        for (const consumerId of this._trackedStatsConsumers.keys()) {
            this._stopConsumerStatsCollection(consumerId);
        }

        this._trackedStatsConsumers.clear();
        this._consumerScores.clear();
        this._consumerLayers.clear();
        this._roomCore.off('newListener', this._handleRoomCoreNewListener);
        this._roomCore.off('removeListener', this._handleRoomCoreRemoveListener);
    }
}

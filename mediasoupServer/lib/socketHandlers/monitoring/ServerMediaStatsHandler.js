import { filterRoomTelemetryRows } from '../../conversationAccessService.js';
import { readMediaResourceEvents } from '../../mediasoup/mediaResourceDiagnostics.js';
/**
 * Handler for subscribing to detailed media stats for screen share diagnostics
 *
 * Provides real-time producer/consumer stats to help diagnose:
 * - Screen share hitching
 * - Bandwidth issues
 * - Packet loss patterns
 * - Encoding/decoding performance
 */

import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import Logger from '../../Logger.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { sendSocketMessage } from '../../socketMessageUtils.js';
import { createPermissionChecker } from '../../rbac.js';
import { reduceMediaScoreToNumber } from '../../mediasoup/reduceMediaScore.js';

const logger = new Logger('ServerMediaStatsHandler');

// Track subscribed sockets for detailed media stats
const mediaStatsSubscribers = new Map();
const PRODUCER_RTP_STAT_TYPE = 'inbound-rtp';
const CONSUMER_RTP_STAT_TYPE = 'outbound-rtp';
const TRANSPORT_STAT_TYPE = 'webrtc-transport';

let mediaStreamingTimeout = null;
let mediaStreamingActive = false;
let mediaStreamingInFlight = false;
let mediaStreamingGeneration = 0;
const MEDIA_STREAMING_INTERVAL_MS = Math.max(500, Math.min(
    parseInt(process.env.SERVER_MEDIA_STATS_INTERVAL_MS, 10) || 2000,
    60000
)); // Env-configurable, clamped to [500ms, 60s]

// Cache for producer/consumer stats (updated by room events)
const producerStatsCache = new Map();
const consumerStatsCache = new Map();

const mediaStatsPermissionChecker = createPermissionChecker({ cacheMode: 'shared' });

/**
 * Start listening to room stats events
 */
function setupRoomStatsListeners() {
    for (const [, room] of allRooms) {
        if (!room._mediaStatsListenerAttached) {
            room.on('producerStats', (stats) => {
                producerStatsCache.set(stats.producerId, {
                    ...stats,
                    lastUpdate: Date.now()
                });
            });

            room.on('consumerStats', (stats) => {
                consumerStatsCache.set(stats.consumerId, {
                    ...stats,
                    lastUpdate: Date.now()
                });
            });

            room._mediaStatsListenerAttached = true;
        }
    }
}

/**
 * Clean up stale stats (older than 10 seconds)
 */
function cleanupStaleStats() {
    const now = Date.now();
    const staleThreshold = 10000; // 10 seconds

    for (const [id, stats] of producerStatsCache) {
        if (now - stats.lastUpdate > staleThreshold) {
            producerStatsCache.delete(id);
        }
    }

    for (const [id, stats] of consumerStatsCache) {
        if (now - stats.lastUpdate > staleThreshold) {
            consumerStatsCache.delete(id);
        }
    }
}

function findConsumerPeerId(room, consumerId) {
    if (!room?._peers || !consumerId) {
        return null;
    }

    for (const peer of room._peers.values()) {
        if (peer?.data?.consumers?.has(consumerId)) {
            return peer.id;
        }
    }

    return null;
}

function findProducerRtpStat(stats) {
    if (!Array.isArray(stats)) {
        return null;
    }

    return stats.find((stat) => stat?.type === PRODUCER_RTP_STAT_TYPE) ?? null;
}

function findTransportStat(stats) {
    if (!Array.isArray(stats)) {
        return null;
    }

    return stats.find((stat) => stat?.type === TRANSPORT_STAT_TYPE) ?? null;
}

function requireProducerKind(producer, producerId) {
    const kind = String(producer?.kind ?? '').trim();
    if (!kind) {
        throw new Error(`Producer "${producerId}" is missing canonical kind`);
    }

    return kind;
}

function requireConsumerKind(consumer, consumerId) {
    const kind = String(consumer?.kind ?? '').trim();
    if (!kind) {
        throw new Error(`Consumer "${consumerId}" is missing canonical kind`);
    }

    return kind;
}

function requireMediaStatsSubscriberId(socket) {
    const socketId = (socket?.id ?? '');
    if (!socketId) {
        throw new Error('Media stats subscription requires canonical socket.id');
    }

    return socketId;
}

async function buildTransportSummary(transport) {
    if (!transport || transport.closed) {
        return null;
    }

    try {
        const stats = await transport.getStats();
        const transportStat = findTransportStat(stats);

        return {
            id: transport.id,
            iceState: transport.iceState || null,
            dtlsState: transport.dtlsState || null,
            sctpState: transport.sctpState || null,
            selectedTuple: transport.iceSelectedTuple || null,
            bytesReceived: transportStat?.bytesReceived || 0,
            recvBitrate: transportStat?.recvBitrate || 0,
            bytesSent: transportStat?.bytesSent || 0,
            sendBitrate: transportStat?.sendBitrate || 0,
            rtpBytesReceived: transportStat?.rtpBytesReceived || 0,
            rtpRecvBitrate: transportStat?.rtpRecvBitrate || 0,
            rtpBytesSent: transportStat?.rtpBytesSent || 0,
            rtpSendBitrate: transportStat?.rtpSendBitrate || 0,
            rtxBytesReceived: transportStat?.rtxBytesReceived || 0,
            rtxRecvBitrate: transportStat?.rtxRecvBitrate || 0,
            rtxBytesSent: transportStat?.rtxBytesSent || 0,
            rtxSendBitrate: transportStat?.rtxSendBitrate || 0,
            probationBytesSent: transportStat?.probationBytesSent || 0,
            probationSendBitrate: transportStat?.probationSendBitrate || 0,
            rtpPacketLossReceived: transportStat?.rtpPacketLossReceived ?? null,
            rtpPacketLossSent: transportStat?.rtpPacketLossSent ?? null,
            availableOutgoingBitrate: transportStat?.availableOutgoingBitrate || 0,
            availableIncomingBitrate: transportStat?.availableIncomingBitrate || 0,
            recentEvents: readMediaResourceEvents(transport)
        };
    } catch (error) {
        logger.debug(`Failed to collect transport stats for ${transport.id}: ${error.message}`);
        return null;
    }
}

async function collectRoomTransportSummaries(room) {
    if (!room?._peers) {
        return new Map();
    }

    const summaries = new Map();
    const tasks = [];
    const seenTransportIds = new Set();

    for (const peer of room._peers.values()) {
        if (!peer?.data?.transports) {
            continue;
        }

        for (const transport of peer.data.transports.values()) {
            if (!transport) {
                continue;
            }
            if (seenTransportIds.has(transport.id)) {
                continue;
            }

            seenTransportIds.add(transport.id);

            tasks.push(
                buildTransportSummary(transport).then((summary) => {
                    if (summary) {
                        summaries.set(transport.id, summary);
                    }
                })
            );
        }
    }

    await Promise.all(tasks);
    return summaries;
}

async function collectRoomProducerStats(room, transportSummaries = new Map()) {
    if (!room?._producers || !room?._mediaProducer) {
        return [];
    }

    const producers = Array.from(room._producers.entries());
    const entries = await Promise.all(producers.map(async ([producerId, producer]) => {
        try {
            const result = await room._mediaProducer.getProducerStats(producerId);
            const rtpStat = findProducerRtpStat(result?.stats);
            const transportId = room._producerTransportIds?.get(producerId) || null;

            if (!rtpStat) {
                return null;
            }

            return {
                id: producerId,
                roomId: room._roomId,
                peerId: producer?.appData?.peerId || null,
                kind: requireProducerKind(producer, producerId),
                mimeType: rtpStat.mimeType || null,
                bitrate: rtpStat.bitrate || 0,
                packetCount: rtpStat.packetCount || 0,
                packetsLost: rtpStat.packetsLost || 0,
                jitter: rtpStat.jitter || 0,
                score: reduceMediaScoreToNumber(result?.score),
                framesEncoded: rtpStat.framesEncoded || 0,
                pliCount: rtpStat.pliCount || 0,
                nackCount: rtpStat.nackCount || 0,
                firCount: rtpStat.firCount || 0,
                recentEvents: readMediaResourceEvents(producer),
                transportId,
                transport: transportId ? transportSummaries.get(transportId) || null : null,
                isScreenShare: producer?.appData?.share === true,
                timestamp: Date.now()
            };
        } catch (error) {
            logger.debug(`Failed to collect producer stats for ${producerId}: ${error.message}`);
            return null;
        }
    }));

    return entries.filter(Boolean);
}

async function collectRoomConsumerStats(room, transportSummaries = new Map()) {
    if (!room?._consumers || !room?._mediaConsumer) {
        return [];
    }

    const consumers = Array.from(room._consumers.entries());
    const entries = await Promise.all(consumers.map(async ([consumerId, consumer]) => {
        try {
            const result = await room._mediaConsumer.getConsumerStats(consumerId);
            const consumerPeerId = findConsumerPeerId(room, consumerId);
            const transportId = room._consumerTransportIds?.get(consumerId) || null;
            const outbound = Array.isArray(result?.stats)
                ? result.stats.find((stat) => stat.type === CONSUMER_RTP_STAT_TYPE)
                : null;

            if (!outbound) {
                return null;
            }

            return {
                id: consumerId,
                roomId: room._roomId,
                peerId: consumerPeerId,
                kind: requireConsumerKind(consumer, consumerId),
                producerId: consumer?.producerId || null,
                bitrate: outbound.bitrate || 0,
                packetCount: outbound.packetCount || 0,
                packetsLost: outbound.packetsLost || 0,
                packetsDiscarded: outbound.packetsDiscarded || 0,
                packetsRepaired: outbound.packetsRepaired || 0,
                packetsRetransmitted: outbound.packetsRetransmitted || 0,
                jitter: outbound.jitter || 0,
                score: reduceMediaScoreToNumber(result?.score),
                framesDecoded: outbound.framesDecoded || 0,
                currentLayers: result?.currentLayers || null,
                preferredLayers: result?.preferredLayers || null,
                targetLayers: result?.targetLayers || null,
                layerCapacity: result?.layerCapacity || null,
                recentEvents: readMediaResourceEvents(consumer),
                transportId,
                transport: transportId ? transportSummaries.get(transportId) || null : null,
                isScreenShare: consumer?.appData?.share === true,
                timestamp: Date.now()
            };
        } catch (error) {
            logger.debug(`Failed to collect consumer stats for ${consumerId}: ${error.message}`);
            return null;
        }
    }));

    return entries.filter(Boolean);
}

/**
 * Start the detailed media stats streaming interval
 */
function scheduleMediaStreamingTick(delayMs) {
    if (!mediaStreamingActive || mediaStreamingInFlight || mediaStreamingTimeout) {
        return;
    }
    const generation = mediaStreamingGeneration;
    mediaStreamingTimeout = setTimeout(() => {
        mediaStreamingTimeout = null;
        void runMediaStreamingTick(generation);
    }, delayMs);
}

function startMediaStreamingIfNeeded() {
    if (!mediaStreamingActive) {
        mediaStreamingActive = true;
        mediaStreamingGeneration += 1;
        logger.info('Starting detailed media stats streaming');
    }
    scheduleMediaStreamingTick(0);
}

/**
 * Stop the media stats streaming interval
 */
function stopMediaStreaming() {
    if (mediaStreamingActive || mediaStreamingTimeout) {
        mediaStreamingActive = false;
        mediaStreamingGeneration += 1;
        if (mediaStreamingTimeout) {
            clearTimeout(mediaStreamingTimeout);
            mediaStreamingTimeout = null;
        }
        logger.info('Stopped detailed media stats streaming');
    }
}

/**
 * Collect detailed media stats from all rooms
 */
async function collectDetailedMediaStats() {
    const stats = {
        timestamp: Date.now(),
        producers: [],
        consumers: [],
        roomSummaries: [],
        systemHealth: {
            nodeMemory: process.memoryUsage(),
            uptime: process.uptime(),
            eventLoopLag: await measureEventLoopLag()
        }
    };

    // Collect room summaries with live producer/consumer counts
    for (const [roomId, room] of allRooms) {
        const producers = room._producers?.size || 0;
        const consumers = room._consumers?.size || 0;
        const peers = room._peers?.size || 0;

        if (peers + producers + consumers > 0) {
            // Get screen share producers specifically
            let screenShareCount = 0;
            if (room._producers) {
                for (const producer of room._producers.values()) {
                    if (producer.appData?.share === true) {
                        screenShareCount++;
                    }
                }
            }

            stats.roomSummaries.push({
                roomId,
                roomName: room._roomName,
                peerCount: peers,
                producerCount: producers,
                consumerCount: consumers,
                screenShareCount,
                hasActiveScreenShare: screenShareCount > 0
            });

            const transportSummaries = await collectRoomTransportSummaries(room);
            const [producerEntries, consumerEntries] = await Promise.all([
                collectRoomProducerStats(room, transportSummaries),
                collectRoomConsumerStats(room, transportSummaries)
            ]);

            stats.producers.push(...producerEntries);
            stats.consumers.push(...consumerEntries);
        }
    }

    return stats;
}

/**
 * Measure event loop lag (potential cause of hitching)
 */
async function measureEventLoopLag() {
    const start = process.hrtime.bigint();
    return new Promise(resolve => {
        setImmediate(() => {
            const lag = Number(process.hrtime.bigint() - start) / 1e6; // Convert to ms
            resolve(lag);
        });
    });
}

/**
 * Broadcast stats to all subscribers
 */
async function broadcastMediaStats(stats, subscribers) {
    await Promise.all(subscribers.map(async ([socketId, record]) => {
        if (mediaStatsSubscribers.get(socketId) !== record) {
            return;
        }
        try {
            const allowed = await mediaStatsPermissionChecker.can(
                record.userId,
                'system.view_admin_panel'
            );
            if (!allowed || mediaStatsSubscribers.get(socketId) !== record) {
                removeMediaStatsSubscriber(socketId, record);
                return;
            }
            const visibleStats = await filterDetailedMediaStatsForViewer(record.userId, stats);
            if (mediaStatsSubscribers.get(socketId) !== record) return;
            await sendSocketMessage(record.socket, { event: 'serverMediaStats', data: visibleStats });
        } catch (err) {
            removeMediaStatsSubscriber(socketId, record);
            const log = Number(record.socket?.readyState) >= 2 ? logger.debug : logger.error;
            if (log.enabled) {
                log('Server media stats subscriber send failed', {
                    socketId,
                    userId: record.userId,
                    code: err?.code,
                    error: err?.message || String(err)
                });
            }
        }
    }));
}

async function authorizeMediaStatsSubscribers() {
    const authorized = [];
    for (const [socketId, record] of mediaStatsSubscribers) {
        try {
            const allowed = await mediaStatsPermissionChecker.can(
                record.userId,
                'system.view_admin_panel'
            );
            if (!allowed) {
                removeMediaStatsSubscriber(socketId, record);
                continue;
            }
            authorized.push([socketId, record]);
        } catch (error) {
            removeMediaStatsSubscriber(socketId, record);
            if (logger.error.enabled) {
                logger.error('Server media stats subscriber permission recheck failed', {
                    socketId,
                    userId: record.userId,
                    error: error?.message || String(error)
                });
            }
        }
    }
    return authorized;
}

async function runMediaStreamingTick(generation) {
    if (!mediaStreamingActive || generation !== mediaStreamingGeneration || mediaStreamingInFlight) {
        return;
    }
    mediaStreamingInFlight = true;
    try {
        const authorized = await authorizeMediaStatsSubscribers();
        if (authorized.length === 0) {
            return;
        }
        setupRoomStatsListeners();
        cleanupStaleStats();
        const stats = await collectDetailedMediaStats();
        await broadcastMediaStats(stats, authorized);
    } catch (error) {
        if (logger.error.enabled) {
            logger.error('Error collecting detailed media stats', {
                error: error?.message || String(error),
                stack: error?.stack
            });
        }
    } finally {
        mediaStreamingInFlight = false;
        if (mediaStreamingActive && mediaStatsSubscribers.size > 0) {
            scheduleMediaStreamingTick(MEDIA_STREAMING_INTERVAL_MS);
        }
    }
}

/**
 * Remove a socket from subscribers
 */
export function removeMediaStatsSubscriber(socketId, expectedRecord = null) {
    const record = mediaStatsSubscribers.get(socketId);
    if (!record || (expectedRecord && record !== expectedRecord)) {
        return false;
    }
    mediaStatsSubscribers.delete(socketId);
    record.disposeCloseListener();
    if (mediaStatsSubscribers.size === 0) {
        stopMediaStreaming();
    }
    return true;
}

function prepareMediaStatsSubscriber(socket, userId) {
    const socketId = requireMediaStatsSubscriberId(socket);
    removeMediaStatsSubscriber(socketId);
    let record;
    const closeListener = () => {
        removeMediaStatsSubscriber(socketId, record);
    };
    record = {
        socket,
        userId,
        disposeCloseListener: () => socket.off('close', closeListener)
    };
    socket.once('close', closeListener);
    mediaStatsSubscribers.set(socketId, record);
    return { socketId, record };
}

export class ServerMediaStatsHandler extends BaseHandler {
    constructor() {
        super();

        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MONITORING_CONTROL;
        this.requiredPermissions = ['system.view_admin_panel'];
        this.permissionDeniedCode = 'SERVER_MEDIA_STATS_PERMISSION_REQUIRED';
        // Require authentication
        this.requireAuth = true;

        this.auditLog = false;

        this.metadata = {
            description: 'Subscribe to detailed media stats for screen share diagnostics',
            version: '1.0.0',
            category: 'monitoring'
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);

        const { data } = message;
        if (data && typeof data !== 'object') {
            throw new Error('Invalid subscription data');
        }
    }

    async execute(socket, message, context) {
        // Gate: disable all media stats collection when DISABLE_SERVER_MEDIA_STATS=1.
        // Must be before subscriber registration and initial collectDetailedMediaStats().
        if (process.env.DISABLE_SERVER_MEDIA_STATS === '1') {
            logger.info('Server media stats disabled via DISABLE_SERVER_MEDIA_STATS=1');
            const result = {
                success: true,
                subscribed: false,
                disabled: true
            };
            await this.logAction(socket, message, context, result);
            await this.sendSuccess(socket, {
                event: 'serverMediaStatsSubscribed',
                data: {
                    subscribed: false,
                    disabled: true
                },
                id: message.id
            });

            return result;
        }

        const { socketId, record } = prepareMediaStatsSubscriber(socket, context.user.id);
        logger.info(`Socket ${socketId} subscribed to detailed media stats`);
        const result = {
            success: true,
            subscribed: true,
            interval: MEDIA_STREAMING_INTERVAL_MS
        };
        try {
            await this.logAction(socket, message, context, result);
            await this.sendSuccess(socket, {
                event: 'serverMediaStatsSubscribed',
                data: {
                    subscribed: true,
                    interval: MEDIA_STREAMING_INTERVAL_MS
                },
                id: message.id
            });
        } catch (error) {
            removeMediaStatsSubscriber(socketId, record);
            throw error;
        }
        startMediaStreamingIfNeeded();
        return result;
    }
}

export default ServerMediaStatsHandler;

export async function filterDetailedMediaStatsForViewer(userId, stats) {
    const roomSummaries = await filterRoomTelemetryRows(userId, stats.roomSummaries, 'roomId');
    const roomIds = new Set(roomSummaries.map(room => room.roomId));
    const producers = stats.producers.filter(row => roomIds.has(row.roomId));
    const consumers = stats.consumers.filter(row => roomIds.has(row.roomId));
    return {
        ...stats,
        roomSummaries,
        producers,
        consumers,
        aggregates: {
            totalProducers: producers.length,
            totalConsumers: consumers.length,
            avgProducerBitrate: producers.length > 0
                ? producers.reduce((sum, p) => sum + (p.bitrate || 0), 0) / producers.length
                : 0,
            avgConsumerBitrate: consumers.length > 0
                ? consumers.reduce((sum, c) => sum + (c.bitrate || 0), 0) / consumers.length
                : 0,
            totalPacketsLost: producers.reduce((sum, p) => sum + (p.packetsLost || 0), 0) +
                consumers.reduce((sum, c) => sum + (c.packetsLost || 0), 0),
            activeScreenShares: roomSummaries.reduce((sum, room) => sum + room.screenShareCount, 0)
        }
    };
}

import { collectMonitoringRooms, countRoomMedia, isActiveMonitoringRoom, scopeWorkerRouterCounts } from '../../lib/monitoringRoomStats.js';
import { canViewRoomTelemetry, filterRoomTelemetryRows } from '../../lib/conversationAccessService.js';
import { httpIdValidation } from './shared/httpValidation.js';
import { parseBetterAuthId, parseUuidId, parseMediaRoomId } from '../../../shared/idFamilyContract.mjs';
// Admin diagnostics routes: streaming telemetry, server diagnostics feed,
// per-room debug dumps, and mediasoup worker/room monitoring. Registered by
// the parent apiRoutes plugin with no prefix (inherits /api).
import { requireAuth } from '../../lib/authMiddleware.js';
import { createPermissionChecker } from '../../lib/rbac.js';
import { allRooms } from '../../lib/mediasoup/roomManager.js';
import { getWorkers, getWorkerStats } from '../../lib/mediasoup/workers.js';
import { memoizedImport } from './shared/memoizedImport.js';

const loadTelemetryDb = memoizedImport(() => import('../../lib/telemetryDb.js'));
const loadServerDiagnostics = memoizedImport(() => import('../../lib/serverDiagnostics.js'));

async function requireMonitoringRoom(reply, { userId, roomId, surface }) {
  const room = allRooms.get(roomId);
  if (!room || !await canViewRoomTelemetry(userId, room, surface)) {
    return reply.code(404).send({ error: 'Room not found' });
  }
}

export function buildDiagnosticsRoutes({
  requireAuthHandler = requireAuth,
  permissionChecker = createPermissionChecker({ cacheMode: 'shared' }),
  loadTelemetryDbHandler = loadTelemetryDb,
  loadServerDiagnosticsHandler = loadServerDiagnostics
} = {}) {
  return async function diagnosticsRoutes(fastify) {
    const permChecker = permissionChecker;

    const parseServerDiagnosticsHistoryLimit = (value, defaultLimit = 36) => {
        const parsed = Number.parseInt(value, 10);
        if (!Number.isFinite(parsed)) {
            return defaultLimit;
        }

        return Math.max(1, Math.min(180, parsed));
    };

    // ==========================================
    // TELEMETRY ENDPOINTS
    // ==========================================

    // Get telemetry overview stats
    fastify.get('/telemetry/stats', {
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'system.view_admin_panel');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        try {
            const telemetryDb = await loadTelemetryDbHandler();
            const rooms = await filterRoomTelemetryRows(request.user.id, await telemetryDb.getTelemetryRoomStats(), 'room_id');
            const { sessions, events, snapshots, summaries } = telemetryDb.sumTelemetryRoomStats(rooms);
            const aggregateStats = await telemetryDb.getAggregateStats({ visibleRoomIds: rooms.map(room => room.room_id) });

            reply.send({
                database: { sessions, events, snapshots, summaries },
                aggregate: aggregateStats
            });
        } catch (err) {
            request.log.error({ err: err }, 'Failed to fetch telemetry stats');
            reply.code(500).send({ error: 'Failed to fetch telemetry stats' });
        }
    });

    // Get active streaming sessions
    fastify.get('/telemetry/sessions/active', {
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'system.view_admin_panel');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        try {
            const telemetryDb = await loadTelemetryDbHandler();
            const roomIds = await telemetryDb.getVisibleTelemetryRoomIds(request.user.id);
            reply.send({ sessions: await telemetryDb.getActiveSessions(roomIds) });
        } catch (err) {
            request.log.error({ err: err }, 'Failed to fetch active sessions');
            reply.code(500).send({ error: 'Failed to fetch active sessions' });
        }
    });

    // Get all sessions with filtering
    fastify.get('/telemetry/sessions', {
        preValidation: httpIdValidation({ 'query.userId': parseBetterAuthId, 'query.roomId': parseUuidId }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'system.view_admin_panel');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        const { limit = 50, offset = 0, userId, roomId, status, startDate, endDate, minHitches } = request.query;

        try {
            const telemetryDb = await loadTelemetryDbHandler();
            const visibleRoomIds = await telemetryDb.getVisibleTelemetryRoomIds(request.user.id);
            const result = await telemetryDb.getSessions({
                visibleRoomIds,
                limit: parseInt(limit),
                offset: parseInt(offset),
                userId: userId || null,
                roomId: roomId || null,
                status: status || null,
                startDate: startDate || null,
                endDate: endDate || null,
                minHitches: minHitches ? parseInt(minHitches) : null
            });

            reply.send(result);
        } catch (err) {
            if (err?.code === 'TIMESTAMP_ZONE_REQUIRED') {
                reply.code(400).send({ code: err.code, error: err.message });
                return;
            }
            request.log.error({ err: err }, 'Failed to fetch sessions');
            reply.code(500).send({ error: 'Failed to fetch sessions' });
        }
    });

    // Get single session details
    fastify.get('/telemetry/sessions/:sessionId', {
        preValidation: httpIdValidation({ 'params.sessionId': parseUuidId }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'system.view_admin_panel');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        const { sessionId } = request.params;

        try {
            const telemetryDb = await loadTelemetryDbHandler();
            const session = await telemetryDb.getSession(sessionId);
            if (!session || (await filterRoomTelemetryRows(request.user.id, [session], 'room_id')).length === 0) {
                reply.code(404).send({ error: 'Session not found' });
                return;
            }

            // Get events and snapshots for the session
            const [events, snapshots] = await Promise.all([
                telemetryDb.getSessionEvents(sessionId, { limit: 500 }),
                telemetryDb.getSessionSnapshots(sessionId, { limit: 500 })
            ]);

            reply.send({
                session,
                events,
                snapshots
            });
        } catch (err) {
            request.log.error({ err: err }, 'Failed to fetch session details');
            reply.code(500).send({ error: 'Failed to fetch session details' });
        }
    });

     fastify.post('/telemetry/cleanup', {
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'telemetry.manage');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        try {
            const telemetryDb = await loadTelemetryDbHandler();
            const options = telemetryDb.normalizeTelemetryCleanupBody(request.body);
            const deleted = { sessions: 0, events: 0, snapshots: 0, summaries: 0, timedOutSessions: 0 };
            let hasMore;
            do {
                const result = await telemetryDb.cleanOldTelemetry({ ...options, actorId: request.user.id });
                for (const key of Object.keys(deleted)) deleted[key] += result.deleted[key];
                hasMore = result.hasMore;
            } while (hasMore);
            reply.send({ success: true, deleted });
        } catch (err) {
            if (err?.code === 'TELEMETRY_CLEANUP_VALIDATION_FAILED') {
                reply.code(400).send({ code: err.code, error: err.message });
                return;
            }
            request.log.error({ err: err }, 'Failed to cleanup telemetry');
            reply.code(500).send({ error: 'Failed to cleanup telemetry' });
        }
    });

    fastify.get('/server-diagnostics/summary', {
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'system.view_admin_panel');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        try {
            const serverDiagnostics = await loadServerDiagnosticsHandler();
            const historyLimit = parseServerDiagnosticsHistoryLimit(request.query?.historyLimit, 36);
            const payload = await serverDiagnostics.getServerDiagnosticsFeed(request.user.id, { historyLimit });

            reply.send(payload);
        } catch (err) {
            request.log.error({ err: err }, 'Failed to fetch server diagnostics summary');
            reply.code(500).send({ error: 'Failed to fetch server diagnostics summary' });
        }
    });

    fastify.get('/server-diagnostics/history', {
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'system.view_admin_panel');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        try {
            const serverDiagnostics = await loadServerDiagnosticsHandler();
            const historyLimit = parseServerDiagnosticsHistoryLimit(request.query?.limit, 36);
            const payload = await serverDiagnostics.getServerDiagnosticsFeed(request.user.id, { historyLimit });

            reply.send({
                intervalMs: payload.intervalMs,
                history: payload.history,
                sampler: payload.sampler
            });
        } catch (err) {
            request.log.error({ err: err }, 'Failed to fetch server diagnostics history');
            reply.code(500).send({ error: 'Failed to fetch server diagnostics history' });
        }
    });

    // ==========================================
    // DEBUG/DIAGNOSTICS ENDPOINTS
    // ==========================================

    // Get room diagnostics overview (all rooms)
    fastify.get('/debug/rooms', {
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'system.view_admin_panel');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        try {
            const roomDiagnostics = Array.from(allRooms.values()).map(room => ({
                roomId: room._roomId,
                roomName: room._roomName,
                roomType: room._roomType || 'voice',
                peerCount: room._peers?.size || 0,
                producerCount: room._producers?.size || 0,
                consumerCount: room._consumers?.size || 0,
                ghostPeerCount: room.screenShareWatch.getGhostPeerCount(),
                closed: room._closed || false
            }));

            const rooms = await filterRoomTelemetryRows(request.user.id, roomDiagnostics, 'roomId');
            reply.send({
                timestamp: Date.now(),
                roomCount: rooms.length,
                rooms
            });
        } catch (err) {
            request.log.error({ err: err }, 'Failed to fetch room diagnostics');
            reply.code(500).send({ error: 'Failed to fetch room diagnostics' });
        }
    });

    // Get detailed diagnostics for a specific room
    fastify.get('/debug/rooms/:roomId', {
        preValidation: httpIdValidation({ 'params.roomId': parseMediaRoomId }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'system.view_admin_panel');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
                return;
            }
            return requireMonitoringRoom(rep, {
                userId: req.user.id,
                roomId: req.params.roomId,
                surface: 'api.debug_room'
            });
        }]
    }, async (request, reply) => {
        const { roomId } = request.params;
        const room = allRooms.get(roomId);

        if (!room) {
            reply.code(404).send({ error: 'Room not found' });
            return;
        }

        try {
            // Collect peer details
            const peers = [];
            if (room._peers) {
                for (const [peerId, peer] of room._peers) {
                    peers.push({
                        id: peerId,
                        displayName: peer.data?.displayName || 'Unknown',
                        joinedAt: peer.data?.joinedAt,
                        producerCount: peer.data?.producerIds?.size || 0,
                        consumerCount: peer.data?.consumerIds?.size || 0
                    });
                }
            }

            // Collect producer details
            const producers = [];
            if (room._producers) {
                for (const [producerId, producer] of room._producers) {
                    producers.push({
                        id: producerId,
                        kind: producer.kind,
                        type: producer.type,
                        paused: producer.paused,
                        score: producer.score
                    });
                }
            }

            // Collect transport stats if available
            const transportStats = [];
            if (room._core?.transports) {
                for (const [transportId, transport] of room._core.transports) {
                    try {
                        const stats = await transport.getStats();
                        transportStats.push({
                            id: transportId,
                            type: transport.appData?.producing ? 'send' : 'recv',
                            stats: stats
                        });
                    } catch (e) {
                        transportStats.push({ id: transportId, error: e.message });
                    }
                }
            }

            reply.send({
                roomId: room._roomId,
                roomName: room._roomName,
                roomType: room._roomType,
                timestamp: Date.now(),
                closed: room._closed || false,
                peers,
                producers,
                transportStats,
                consumerCount: room._consumers?.size || 0,
                ghostPeerCount: room.screenShareWatch.getGhostPeerCount()
            });
        } catch (err) {
            request.log.error({ err: err }, 'Failed to fetch room details');
            reply.code(500).send({ error: 'Failed to fetch room details' });
        }
    });

    // ==========================================
    // MONITORING ENDPOINTS
    // ==========================================

    // Get worker stats overview
    fastify.get('/monitoring/workers', {
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'system.view_admin_panel');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        try {
            const workers = getWorkers();
            const rooms = await filterRoomTelemetryRows(request.user.id, collectMonitoringRooms(), 'roomId');
            const stats = scopeWorkerRouterCounts(await getWorkerStats(), rooms);

            reply.send({
                timestamp: Date.now(),
                workerCount: workers.length,
                workers: stats.map(s => ({
                    pid: s.pid,
                    cpuPercent: s.cpuPercent,
                    memoryRss: s.memoryRss,
                    routerCount: s.routerCount,
                    resourceUsage: s.resourceUsage
                }))
            });
        } catch (err) {
            request.log.error({ err: err }, 'Failed to fetch worker stats');
            reply.code(500).send({ error: 'Failed to fetch worker stats' });
        }
    });

    // Get aggregated worker metrics
    fastify.get('/monitoring/workers/aggregate', {
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'system.view_admin_panel');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        try {
            const rooms = await filterRoomTelemetryRows(request.user.id, collectMonitoringRooms(), 'roomId');
            const stats = scopeWorkerRouterCounts(await getWorkerStats(), rooms);

            if (stats.length === 0) {
                reply.send({
                    timestamp: Date.now(),
                    workerCount: 0,
                    avgCpuPercent: 0,
                    maxCpuPercent: 0,
                    totalMemoryMb: 0,
                    totalRouters: 0
                });
                return;
            }

            const aggregate = {
                timestamp: Date.now(),
                workerCount: stats.length,
                avgCpuPercent: stats.reduce((sum, s) => sum + s.cpuPercent, 0) / stats.length,
                maxCpuPercent: Math.max(...stats.map(s => s.cpuPercent)),
                totalMemoryMb: stats.reduce((sum, s) => sum + (s.memoryRss / 1024 / 1024), 0),
                totalRouters: stats.reduce((sum, s) => sum + s.routerCount, 0)
            };

            reply.send(aggregate);
        } catch (err) {
            request.log.error({ err: err }, 'Failed to fetch aggregate worker stats');
            reply.code(500).send({ error: 'Failed to fetch aggregate worker stats' });
        }
    });

    // Get producer stats for a room
    fastify.get('/monitoring/rooms/:roomId/producers', {
        preValidation: httpIdValidation({ 'params.roomId': parseMediaRoomId }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'system.view_admin_panel');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
                return;
            }
            return requireMonitoringRoom(rep, {
                userId: req.user.id,
                roomId: req.params.roomId,
                surface: 'api.monitoring_room_producers'
            });
        }]
    }, async (request, reply) => {
        const { roomId } = request.params;
        const room = allRooms.get(roomId);

        if (!room) {
            reply.code(404).send({ error: 'Room not found' });
            return;
        }

        try {
            const producers = [];

            if (room._producers) {
                for (const [producerId, producer] of room._producers) {
                    let stats = null;
                    let score = null;

                    try {
                        stats = await producer.getStats();
                        score = producer.score;
                    } catch (e) {
                        // Producer might be closed
                    }

                    producers.push({
                        id: producerId,
                        kind: producer.kind,
                        type: producer.type,
                        paused: producer.paused,
                        closed: producer.closed,
                        score,
                        appData: producer.appData,
                        stats: stats ? stats.map(s => ({
                            type: s.type,
                            bitrate: s.bitrate,
                            byteCount: s.byteCount,
                            packetCount: s.packetCount,
                            packetsLost: s.packetsLost,
                            firCount: s.firCount,
                            pliCount: s.pliCount,
                            nackCount: s.nackCount,
                            jitter: s.jitter
                        })) : null
                    });
                }
            }

            reply.send({
                timestamp: Date.now(),
                roomId,
                producerCount: producers.length,
                producers
            });
        } catch (err) {
            request.log.error({ err: err }, 'Failed to fetch producer stats');
            reply.code(500).send({ error: 'Failed to fetch producer stats' });
        }
    });

    // Get consumer stats for a room
    fastify.get('/monitoring/rooms/:roomId/consumers', {
        preValidation: httpIdValidation({ 'params.roomId': parseMediaRoomId }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'system.view_admin_panel');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
                return;
            }
            return requireMonitoringRoom(rep, {
                userId: req.user.id,
                roomId: req.params.roomId,
                surface: 'api.monitoring_room_consumers'
            });
        }]
    }, async (request, reply) => {
        const { roomId } = request.params;
        const room = allRooms.get(roomId);

        if (!room) {
            reply.code(404).send({ error: 'Room not found' });
            return;
        }

        try {
            const consumers = [];

            if (room._consumers) {
                for (const [consumerId, consumer] of room._consumers) {
                    let stats = null;
                    let score = null;

                    try {
                        stats = await consumer.getStats();
                        score = consumer.score;
                    } catch (e) {
                        // Consumer might be closed
                    }

                    consumers.push({
                        id: consumerId,
                        producerId: consumer.producerId,
                        kind: consumer.kind,
                        type: consumer.type,
                        paused: consumer.paused,
                        producerPaused: consumer.producerPaused,
                        closed: consumer.closed,
                        score,
                        currentLayers: consumer.currentLayers,
                        preferredLayers: consumer.preferredLayers,
                        stats: stats ? stats.map(s => ({
                            type: s.type,
                            bitrate: s.bitrate,
                            byteCount: s.byteCount,
                            packetCount: s.packetCount,
                            packetsLost: s.packetsLost,
                            packetsDiscarded: s.packetsDiscarded,
                            packetsRetransmitted: s.packetsRetransmitted,
                            jitter: s.jitter
                        })) : null
                    });
                }
            }

            reply.send({
                timestamp: Date.now(),
                roomId,
                consumerCount: consumers.length,
                consumers
            });
        } catch (err) {
            request.log.error({ err: err }, 'Failed to fetch consumer stats');
            reply.code(500).send({ error: 'Failed to fetch consumer stats' });
        }
    });

    // Get transport stats for a room
    fastify.get('/monitoring/rooms/:roomId/transports', {
        preValidation: httpIdValidation({ 'params.roomId': parseMediaRoomId }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'system.view_admin_panel');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
                return;
            }
            return requireMonitoringRoom(rep, {
                userId: req.user.id,
                roomId: req.params.roomId,
                surface: 'api.monitoring_room_transports'
            });
        }]
    }, async (request, reply) => {
        const { roomId } = request.params;
        const room = allRooms.get(roomId);

        if (!room) {
            reply.code(404).send({ error: 'Room not found' });
            return;
        }

        try {
            const transports = [];

            // Check various ways transports might be stored
            const transportMap = room._transports || room._core?.transports;

            if (transportMap) {
                for (const [transportId, transport] of transportMap) {
                    let stats = null;

                    try {
                        stats = await transport.getStats();
                    } catch (e) {
                        // Transport might be closed
                    }

                    transports.push({
                        id: transportId,
                        iceState: transport.iceState,
                        dtlsState: transport.dtlsState,
                        sctpState: transport.sctpState,
                        closed: transport.closed,
                        appData: transport.appData,
                        stats: stats ? stats.map(s => ({
                            type: s.type,
                            iceState: s.iceState,
                            dtlsState: s.dtlsState,
                            bytesReceived: s.bytesReceived,
                            bytesSent: s.bytesSent,
                            rtpBytesReceived: s.rtpBytesReceived,
                            rtpBytesSent: s.rtpBytesSent,
                            availableOutgoingBitrate: s.availableOutgoingBitrate,
                            availableIncomingBitrate: s.availableIncomingBitrate
                        })) : null
                    });
                }
            }

            reply.send({
                timestamp: Date.now(),
                roomId,
                transportCount: transports.length,
                transports
            });
        } catch (err) {
            request.log.error({ err: err }, 'Failed to fetch transport stats');
            reply.code(500).send({ error: 'Failed to fetch transport stats' });
        }
    });

    // Get overall system monitoring summary
    fastify.get('/monitoring/summary', {
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'system.view_admin_panel');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        try {
            const workers = getWorkers();
            const workerStats = await getWorkerStats();

            const rooms = await filterRoomTelemetryRows(request.user.id, collectMonitoringRooms(), 'roomId');

            // Calculate worker averages
            const avgCpu = workerStats.length > 0
                ? workerStats.reduce((sum, s) => sum + s.cpuPercent, 0) / workerStats.length
                : 0;
            const maxCpu = workerStats.length > 0
                ? Math.max(...workerStats.map(s => s.cpuPercent))
                : 0;
            const totalMemoryMb = workerStats.reduce((sum, s) => sum + (s.memoryRss / 1024 / 1024), 0);

            reply.send({
                timestamp: Date.now(),
                workers: {
                    count: workers.length,
                    avgCpuPercent: avgCpu,
                    maxCpuPercent: maxCpu,
                    totalMemoryMb
                },
                rooms: {
                    total: rooms.length,
                    active: rooms.filter(isActiveMonitoringRoom).length
                },
                media: countRoomMedia(rooms),
                uptime: process.uptime(),
                nodeMemory: process.memoryUsage()
            });
        } catch (err) {
            request.log.error({ err: err }, 'Failed to fetch monitoring summary');
            reply.code(500).send({ error: 'Failed to fetch monitoring summary' });
        }
    });
  };
}

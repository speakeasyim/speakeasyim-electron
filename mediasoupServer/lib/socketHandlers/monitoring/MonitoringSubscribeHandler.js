import { filterRoomTelemetryRows } from '../../conversationAccessService.js';
/**
 * Handler for subscribing to real-time monitoring stats
 *
 * Allows admin users to subscribe to streaming stats including:
 * - Worker resource usage
 * - Producer/Consumer metrics
 * - Transport statistics
 */

import { BaseHandler } from '../base/BaseHandler.js';
import Logger from '../../Logger.js';
import { getWorkerStats } from '../../mediasoup/workers.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { sendSocketMessage } from '../../socketMessageUtils.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { createPermissionChecker } from '../../rbac.js';

const logger = new Logger('MonitoringSubscribeHandler');

const monitoringSubscribers = new Map();
let streamingInterval = null;
let streamingInFlight = false;
let monitoringStatsCollectionPromise = null;
const monitoringPermissionChecker = createPermissionChecker({ cacheMode: 'shared' });
const STREAMING_INTERVAL_MS = 3000;

async function broadcastMonitoringUpdate() {
    await broadcastMonitoringSubscribers({
        subscribers: monitoringSubscribers,
        permissionChecker: monitoringPermissionChecker,
        getStats: collectMonitoringStats,
        sendMessage: sendSocketMessage,
        removeSubscriber: removeMonitoringSubscriber,
        reportPermissionError: (details) => logger.error('Monitoring subscriber permission recheck failed', details),
        reportSendError: (details) => logger.error('Monitoring subscriber send failed', details)
    });
}

function startStreamingIfNeeded() {
    if (streamingInterval) return;

    logger.info('Starting monitoring stats streaming');

    streamingInterval = setInterval(() => {
        if (streamingInFlight) {
            return;
        }
        streamingInFlight = true;
        void broadcastMonitoringUpdate()
            .catch((error) => {
                logger.error('Error broadcasting monitoring stats', {
                    error: error?.message || String(error)
                });
            })
            .finally(() => {
                streamingInFlight = false;
            });
    }, STREAMING_INTERVAL_MS);

    streamingInterval.unref?.();
}

function stopStreaming() {
    if (streamingInterval) {
        clearInterval(streamingInterval);
        streamingInterval = null;
        logger.info('Stopped monitoring stats streaming');
    }
}

async function collectMonitoringStatsSnapshot() {
    const workerStats = await getWorkerStats();

    // Collect room stats
    const roomStats = [];
    for (const [roomId, room] of allRooms) {
        const producerCount = room._producers?.size || 0;
        const consumerCount = room._consumers?.size || 0;
        const peerCount = room._peers?.size || 0;

        if (peerCount > 0 || producerCount > 0) {
            roomStats.push({
                roomId,
                roomName: room._roomName,
                peerCount,
                producerCount,
                consumerCount
            });
        }
    }

    // Calculate totals
    let totalPeers = 0;
    let totalProducers = 0;
    let totalConsumers = 0;
    for (const room of roomStats) {
        totalPeers += room.peerCount;
        totalProducers += room.producerCount;
        totalConsumers += room.consumerCount;
    }

    return {
        timestamp: Date.now(),
        workers: workerStats.map(s => ({
            pid: s.pid,
            cpuPercent: s.cpuPercent,
            memoryRss: s.memoryRss,
            routerCount: s.routerCount
        })),
        rooms: roomStats,
        totals: {
            workers: workerStats.length,
            avgCpu: workerStats.length > 0
                ? workerStats.reduce((sum, s) => sum + s.cpuPercent, 0) / workerStats.length
                : 0,
            maxCpu: workerStats.length > 0
                ? Math.max(...workerStats.map(s => s.cpuPercent))
                : 0,
            totalMemoryMb: workerStats.reduce((sum, s) => sum + (s.memoryRss / 1024 / 1024), 0),
            activeRooms: roomStats.length,
            totalPeers,
            totalProducers,
            totalConsumers
        },
        nodeMemory: process.memoryUsage(),
        uptime: process.uptime()
    };
}

async function collectMonitoringStats() {
    if (!monitoringStatsCollectionPromise) {
        monitoringStatsCollectionPromise = collectMonitoringStatsSnapshot()
            .finally(() => {
                monitoringStatsCollectionPromise = null;
            });
    }

    return monitoringStatsCollectionPromise;
}

export async function broadcastMonitoringSubscribers({
    subscribers,
    permissionChecker,
    getStats,
    sendMessage,
    removeSubscriber,
    reportPermissionError,
    reportSendError
}) {
    const authorizedSubscribers = [];
    for (const [socketId, subscriber] of subscribers.entries()) {
        try {
            const allowed = await permissionChecker.can(subscriber.userId, 'system.view_admin_panel');
            if (subscribers.get(socketId) !== subscriber) {
                continue;
            }
            if (!allowed) {
                removeSubscriber(socketId, subscriber);
                continue;
            }
            authorizedSubscribers.push([socketId, subscriber]);
        } catch (error) {
            removeSubscriber(socketId, subscriber);
            reportPermissionError({
                socketId,
                userId: subscriber.userId,
                error: error?.message || String(error)
            });
        }
    }

    if (authorizedSubscribers.length === 0) {
        return;
    }

    const stats = await getStats();
    for (const [socketId, subscriber] of authorizedSubscribers) {
        if (subscribers.get(socketId) !== subscriber) {
            continue;
        }
        try {
            const allowed = await permissionChecker.can(subscriber.userId, 'system.view_admin_panel');
            if (subscribers.get(socketId) !== subscriber) {
                continue;
            }
            if (!allowed) {
                removeSubscriber(socketId, subscriber);
                continue;
            }
        } catch (error) {
            removeSubscriber(socketId, subscriber);
            reportPermissionError({
                socketId,
                userId: subscriber.userId,
                error: error?.message || String(error)
            });
            continue;
        }
        try {
            const visibleStats = { ...stats, rooms: await filterRoomTelemetryRows(subscriber.userId, stats.rooms, 'roomId') };
            if (subscribers.get(socketId) !== subscriber) continue;
            await sendMessage(subscriber.socket, {
                event: 'monitoringStats',
                data: visibleStats
            });
        } catch (error) {
            removeSubscriber(socketId, subscriber);
            reportSendError({
                socketId,
                userId: subscriber.userId,
                error: error?.message || String(error)
            });
        }
    }
}

export function prepareMonitoringSubscriber(socketId, socket, userId) {
    const previousSubscriber = monitoringSubscribers.get(socketId) || null;
    if (previousSubscriber && previousSubscriber.socket !== socket) {
        const error = new Error('Monitoring subscription socket identity is already active');
        error.code = 'CONFLICT';
        throw error;
    }
    let closed = false;
    let attached = true;
    const subscriber = {
        socket,
        userId,
        closed: false,
        disposeCloseListener: () => {}
    };

    function onMonitoringSocketClose() {
        closed = true;
        subscriber.closed = true;
        removeMonitoringSubscriber(socketId, subscriber);
    }

    socket.once('close', onMonitoringSocketClose);
    subscriber.disposeCloseListener = () => {
        if (!attached) {
            return;
        }
        attached = false;
        if (typeof socket.off === 'function') {
            socket.off('close', onMonitoringSocketClose);
        } else if (typeof socket.removeListener === 'function') {
            socket.removeListener('close', onMonitoringSocketClose);
        }
    };

    return {
        subscriber,
        install() {
            if (closed) {
                subscriber.disposeCloseListener();
                if (monitoringSubscribers.size === 0) {
                    stopStreaming();
                }
                const error = new Error('Monitoring subscription socket closed before acquisition');
                error.code = 'NOT_APPLICABLE';
                throw error;
            }
            monitoringSubscribers.set(socketId, subscriber);
            startStreamingIfNeeded();
        },
        finalize() {
            previousSubscriber?.disposeCloseListener();
        },
        rollback() {
            if (monitoringSubscribers.get(socketId) === subscriber) {
                monitoringSubscribers.delete(socketId);
            }
            subscriber.disposeCloseListener();
            if (!closed && previousSubscriber && previousSubscriber.closed !== true) {
                monitoringSubscribers.set(socketId, previousSubscriber);
                startStreamingIfNeeded();
            } else {
                previousSubscriber?.disposeCloseListener();
            }
            if (monitoringSubscribers.size === 0) {
                stopStreaming();
            }
        }
    };
}

function assertExactMonitoringSubscribeData(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 0) {
        throw new Error('monitoringSubscribe data must be an exact empty object');
    }
    return data;
}

export function removeMonitoringSubscriber(socketId, expectedSubscriber = null) {
    const subscriber = monitoringSubscribers.get(socketId);
    if (!subscriber || (expectedSubscriber && subscriber !== expectedSubscriber)) {
        return false;
    }

    monitoringSubscribers.delete(socketId);
    subscriber.disposeCloseListener();
    if (monitoringSubscribers.size === 0) {
        stopStreaming();
    }

    return true;
}

export function requireMonitoringSubscriberSocketId(socket) {
    const socketId = (socket?.id ?? '');
    if (!socketId) {
        throw new Error('Monitoring subscription requires canonical socket.id');
    }

    return socketId;
}

export class MonitoringSubscribeHandler extends BaseHandler {
    constructor({
        getStats = collectMonitoringStats,
        permissionChecker = monitoringPermissionChecker,
        sendMessage = sendSocketMessage
    } = {}) {
        super();

        this.requireAuth = true;
        this.requiredPermissions = ['system.view_admin_panel'];
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MONITORING_CONTROL;
        this.auditLog = false;
        this.getStats = getStats;
        this.permissionChecker = permissionChecker;
        this.sendMessage = sendMessage;

        this.metadata = {
            description: 'Subscribe to real-time monitoring stats',
            version: '1.0.0',
            category: 'monitoring',
            rateLimitPolicyId: this.rateLimitPolicyId
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);

        assertExactMonitoringSubscribeData(message.data);
    }

    async execute(socket, message, context) {
        const socketId = requireMonitoringSubscriberSocketId(socket);
        const acquisition = prepareMonitoringSubscriber(socketId, socket, context.user.id);
        try {
            const allowed = await this.permissionChecker.can(context.user.id, 'system.view_admin_panel');
            if (!allowed) {
                const error = new Error('Required permission missing: system.view_admin_panel for MonitoringSubscribeHandler');
                error.code = 'FORBIDDEN';
                throw error;
            }
            const initialStats = await this.getStats();
            const result = {
                success: true,
                subscribed: true,
                interval: STREAMING_INTERVAL_MS
            };
            await this.logAction(socket, message, context, result);
            if (!await this.permissionChecker.can(context.user.id, 'system.view_admin_panel')) {
                const error = new Error('Required permission missing: system.view_admin_panel for MonitoringSubscribeHandler');
                error.code = 'FORBIDDEN';
                throw error;
            }
            const visibleStats = { ...initialStats, rooms: await filterRoomTelemetryRows(context.user.id, initialStats.rooms, 'roomId') };
            acquisition.install();
            await this.sendMessage(socket, {
                event: 'monitoringStats',
                data: visibleStats,
                id: message.id
            });
            acquisition.finalize();
            logger.info(`Socket ${socketId} subscribed to monitoring stats`);
            return result;
        } catch (error) {
            acquisition.rollback();
            throw error;
        }
    }
}

export default MonitoringSubscribeHandler;

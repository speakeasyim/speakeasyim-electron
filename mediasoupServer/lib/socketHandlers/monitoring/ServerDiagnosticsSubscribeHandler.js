/**
 * Handler for subscribing to authenticated server diagnostics snapshots.
 */

import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import Logger from '../../Logger.js';
import { sendSocketMessage } from '../../socketMessageUtils.js';
import { createPermissionChecker } from '../../rbac.js';
import {
    getServerDiagnosticsFeed,
    filterServerDiagnosticsFeedForViewer,
    SERVER_DIAGNOSTICS_DEFAULT_HISTORY_LIMIT,
    SERVER_DIAGNOSTICS_MAX_HISTORY_SAMPLES,
    SERVER_DIAGNOSTICS_SAMPLE_INTERVAL_MS
} from '../../serverDiagnostics.js';

const logger = new Logger('ServerDiagnosticsSubscribeHandler');

const diagnosticsSubscribers = new Map();
let diagnosticsStreamingInterval = null;
let diagnosticsStreamingInFlight = false;
const diagnosticsPermissionChecker = createPermissionChecker({ cacheMode: 'shared' });

function normalizeHistoryLimit(value) {
    if (!Number.isSafeInteger(value) || value < 1 || value > SERVER_DIAGNOSTICS_MAX_HISTORY_SAMPLES) {
        throw new Error(`historyLimit must be a safe integer from 1 to ${SERVER_DIAGNOSTICS_MAX_HISTORY_SAMPLES}`);
    }
    return value;
}

function assertExactDiagnosticsSubscribeData(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('serverDiagnosticsSubscribe data must be an object');
    }
    const fields = Object.keys(value);
    if (fields.length !== 1 || fields[0] !== 'historyLimit') {
        throw new Error('serverDiagnosticsSubscribe data must contain exactly historyLimit');
    }
    normalizeHistoryLimit(value.historyLimit);
    return value;
}

export async function broadcastServerDiagnosticsSubscribers({
    subscribers,
    permissionChecker,
    getFeed,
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
    const requestedHistoryLimits = authorizedSubscribers.map(([, subscriber]) => subscriber.historyLimit);
    const maxHistoryLimit = requestedHistoryLimits.length > 0
        ? Math.max(...requestedHistoryLimits)
        : SERVER_DIAGNOSTICS_DEFAULT_HISTORY_LIMIT;
    const feed = await getFeed({ historyLimit: maxHistoryLimit });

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
            const trimmedFeed = subscriber.historyLimit >= feed.history.length
                ? feed
                : {
                    ...feed,
                    history: feed.history.slice(-subscriber.historyLimit)
                };

            const visibleFeed = await filterServerDiagnosticsFeedForViewer(subscriber.userId, trimmedFeed);
            if (subscribers.get(socketId) !== subscriber) continue;
            await sendMessage(subscriber.socket, {
                event: 'serverDiagnostics',
                data: visibleFeed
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

async function broadcastDiagnosticsUpdate() {
    if (diagnosticsSubscribers.size === 0) {
        stopDiagnosticsStreaming();
        return;
    }
    await broadcastServerDiagnosticsSubscribers({
        subscribers: diagnosticsSubscribers,
        permissionChecker: diagnosticsPermissionChecker,
        getFeed: getServerDiagnosticsFeed,
        sendMessage: sendSocketMessage,
        removeSubscriber: removeServerDiagnosticsSubscriber,
        reportPermissionError: (details) => logger.error('Server diagnostics subscriber permission recheck failed', details),
        reportSendError: (details) => logger.error('Server diagnostics subscriber send failed', details)
    });
}

function startDiagnosticsStreamingIfNeeded() {
    if (diagnosticsStreamingInterval) {
        return;
    }

    diagnosticsStreamingInterval = setInterval(() => {
        if (diagnosticsStreamingInFlight) {
            return;
        }
        diagnosticsStreamingInFlight = true;
        void broadcastDiagnosticsUpdate()
            .catch((error) => {
                logger.error('Error broadcasting server diagnostics', {
                    error: error?.message || String(error)
                });
            })
            .finally(() => {
                diagnosticsStreamingInFlight = false;
            });
    }, SERVER_DIAGNOSTICS_SAMPLE_INTERVAL_MS);

    diagnosticsStreamingInterval.unref?.();
}

function stopDiagnosticsStreaming() {
    if (!diagnosticsStreamingInterval) {
        return;
    }

    clearInterval(diagnosticsStreamingInterval);
    diagnosticsStreamingInterval = null;
}

function createServerDiagnosticsCloseDisposer(socket, socketId, subscriber, markClosed) {
    function onServerDiagnosticsSocketClose() {
        markClosed();
        removeServerDiagnosticsSubscriber(socketId, subscriber);
    }

    socket.once('close', onServerDiagnosticsSocketClose);
    let attached = true;

    return function disposeServerDiagnosticsCloseListener() {
        if (!attached) {
            return;
        }
        attached = false;

        if (typeof socket.off === 'function') {
            socket.off('close', onServerDiagnosticsSocketClose);
        } else if (typeof socket.removeListener === 'function') {
            socket.removeListener('close', onServerDiagnosticsSocketClose);
        }
    };
}

export function prepareServerDiagnosticsSubscriber(socketId, socket, userId, historyLimit) {
    const existingSubscriber = diagnosticsSubscribers.get(socketId) || null;
    if (existingSubscriber && existingSubscriber.socket !== socket) {
        const error = new Error('Server diagnostics subscription socket identity is already active');
        error.code = 'CONFLICT';
        throw error;
    }
    let closed = false;
    const subscriber = {
        socket,
        userId,
        historyLimit,
        closed: false,
        disposeCloseListener: () => {}
    };

    try {
        const disposeCloseListener = createServerDiagnosticsCloseDisposer(
            socket,
            socketId,
            subscriber,
            () => {
                closed = true;
                subscriber.closed = true;
            }
        );
        subscriber.disposeCloseListener = () => {
            disposeCloseListener();
        };
    } catch (error) {
        subscriber.disposeCloseListener();
        if (diagnosticsSubscribers.size === 0) {
            stopDiagnosticsStreaming();
        }
        throw error;
    }

    return {
        subscriber,
        install() {
            if (closed) {
                subscriber.disposeCloseListener();
                if (diagnosticsSubscribers.size === 0) {
                    stopDiagnosticsStreaming();
                }
                const error = new Error('Server diagnostics subscription socket closed before acquisition');
                error.code = 'NOT_APPLICABLE';
                throw error;
            }
            diagnosticsSubscribers.set(socketId, subscriber);
            startDiagnosticsStreamingIfNeeded();
        },
        finalize() {
            existingSubscriber?.disposeCloseListener();
        },
        rollback() {
            if (diagnosticsSubscribers.get(socketId) === subscriber) {
                diagnosticsSubscribers.delete(socketId);
            }
            subscriber.disposeCloseListener();
            if (!closed && existingSubscriber && existingSubscriber.closed !== true) {
                diagnosticsSubscribers.set(socketId, existingSubscriber);
                startDiagnosticsStreamingIfNeeded();
            } else {
                existingSubscriber?.disposeCloseListener();
            }
            if (diagnosticsSubscribers.size === 0) {
                stopDiagnosticsStreaming();
            }
        }
    };
}

export function removeServerDiagnosticsSubscriber(socketId, expectedSubscriber = null) {
    const subscriber = diagnosticsSubscribers.get(socketId);
    if (!subscriber || (expectedSubscriber && subscriber !== expectedSubscriber)) {
        return false;
    }

    diagnosticsSubscribers.delete(socketId);
    subscriber.disposeCloseListener();

    if (diagnosticsSubscribers.size === 0) {
        stopDiagnosticsStreaming();
    }

    return true;
}

export function requireServerDiagnosticsSubscriberSocketId(socket) {
    const socketId = (socket?.id ?? '');
    if (!socketId) {
        throw new Error('Server diagnostics subscription requires canonical socket.id');
    }

    return socketId;
}

export class ServerDiagnosticsSubscribeHandler extends BaseHandler {
    constructor({
        getFeed = getServerDiagnosticsFeed,
        permissionChecker = diagnosticsPermissionChecker
    } = {}) {
        super();

        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MONITORING_CONTROL;
        this.requireAuth = true;
        this.requiredPermissions = ['system.view_admin_panel'];
        this.auditLog = false;
        this.getFeed = getFeed;
        this.permissionChecker = permissionChecker;
        this.metadata = {
            description: 'Subscribe to authenticated server diagnostics snapshots',
            version: '1.0.0',
            category: 'monitoring'
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);

        assertExactDiagnosticsSubscribeData(message.data);
    }

    async execute(socket, message, context) {
        const socketId = requireServerDiagnosticsSubscriberSocketId(socket);
        const historyLimit = normalizeHistoryLimit(message.data?.historyLimit);
        const acquisition = prepareServerDiagnosticsSubscriber(
            socketId,
            socket,
            context.user.id,
            historyLimit
        );

        try {
            const feed = await this.getFeed({ historyLimit });
            const result = {
                success: true,
                subscribed: true,
                interval: SERVER_DIAGNOSTICS_SAMPLE_INTERVAL_MS
            };
            await this.logAction(socket, message, context, result);
            const allowed = await this.permissionChecker.can(context.user.id, 'system.view_admin_panel');
            if (!allowed) {
                const error = new Error('Required permission missing: system.view_admin_panel for ServerDiagnosticsSubscribeHandler');
                error.code = 'FORBIDDEN';
                throw error;
            }
            const visibleFeed = await filterServerDiagnosticsFeedForViewer(context.user.id, feed);
            acquisition.install();
            await this.sendSuccess(socket, {
                event: 'serverDiagnostics',
                data: visibleFeed,
                id: message.id
            });
            acquisition.finalize();
            return result;
        } catch (error) {
            acquisition.rollback();
            throw error;
        }
    }
}

export default ServerDiagnosticsSubscribeHandler;

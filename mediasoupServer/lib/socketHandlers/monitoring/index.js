/**
 * Monitoring WebSocket Handlers
 *
 * These handlers support real-time monitoring of server resources,
 * worker stats, media metrics, and authenticated user diagnostics feeds.
 *
 * Message Types:
 * - monitoringSubscribe: Subscribe to real-time monitoring stats
 * - monitoringUnsubscribe: Unsubscribe from monitoring stats
 * - serverMediaStatsSubscribe: Subscribe to detailed media stats for screen share diagnostics
 * - serverDiagnosticsSubscribe: Subscribe to authenticated server diagnostics snapshots
 * - serverDiagnosticsUnsubscribe: Unsubscribe from authenticated server diagnostics snapshots
 * - serverDiagnosticsCorrelation: Request high-resolution worker correlation sample buffer
 *
 * Events Pushed to Subscribers:
 * - monitoringStats: Periodic stats update with worker/room/media metrics
 * - serverMediaStats: Detailed producer/consumer stats for diagnostics
 */

import { MonitoringSubscribeHandler } from './MonitoringSubscribeHandler.js';
import { MonitoringUnsubscribeHandler } from './MonitoringUnsubscribeHandler.js';
import { ServerMediaStatsHandler } from './ServerMediaStatsHandler.js';
import { ServerDiagnosticsSubscribeHandler } from './ServerDiagnosticsSubscribeHandler.js';
import { ServerDiagnosticsUnsubscribeHandler } from './ServerDiagnosticsUnsubscribeHandler.js';
import { ServerDiagnosticsCorrelationHandler } from './ServerDiagnosticsCorrelationHandler.js';
import { FreezeTraceHandler } from './FreezeTraceHandler.js';
import Logger from '../../Logger.js';

const logger = new Logger('MonitoringHandlers');
export const MONITORING_MESSAGE_TYPES = [
    'monitoringSubscribe',
    'monitoringUnsubscribe',
    'serverMediaStatsSubscribe',
    'serverDiagnosticsSubscribe',
    'serverDiagnosticsUnsubscribe',
    'serverDiagnosticsCorrelation',
    'freezeTraceBuffer',

];

/**
 * Register all monitoring handlers with the message router
 *
 * @param {WebSocketMessageRouter} router - The message router instance
 * @returns {Array<Object>} Array of registered handler metadata
 */
export function registerMonitoringHandlers(router) {
    const handlers = [
        {
            event: 'monitoringSubscribe',
            handler: new MonitoringSubscribeHandler(),
            description: 'Subscribe to real-time monitoring stats'
        },
        {
            event: 'monitoringUnsubscribe',
            handler: new MonitoringUnsubscribeHandler(),
            description: 'Unsubscribe from monitoring stats'
        },
        {
            event: 'serverMediaStatsSubscribe',
            handler: new ServerMediaStatsHandler(),
            description: 'Subscribe to detailed media stats for screen share diagnostics'
        },
        {
            event: 'serverDiagnosticsSubscribe',
            handler: new ServerDiagnosticsSubscribeHandler(),
            description: 'Subscribe to authenticated server diagnostics snapshots'
        },
        {
            event: 'serverDiagnosticsUnsubscribe',
            handler: new ServerDiagnosticsUnsubscribeHandler(),
            description: 'Unsubscribe from authenticated server diagnostics snapshots'
        },
        {
            event: 'serverDiagnosticsCorrelation',
            handler: new ServerDiagnosticsCorrelationHandler(),
            description: 'Request high-resolution worker correlation sample buffer'
        },
        {
            event: 'freezeTraceBuffer',
            handler: new FreezeTraceHandler(),
            description: 'Request freeze trace event ring buffer (BWE, NACK, PLI, FIR)'
        },

    ];

    const registered = [];

    for (const { event, handler, description } of handlers) {
        router.registerHandler(event, handler);
        registered.push({ event, description, handler: handler.handlerName });
        logger.debug(`Registered monitoring handler: ${event}`);
    }

    logger.info(`Registered ${registered.length} monitoring handlers`);

    return registered;
}

export {
    MonitoringSubscribeHandler,
    MonitoringUnsubscribeHandler,
    ServerMediaStatsHandler,
    ServerDiagnosticsSubscribeHandler,
    ServerDiagnosticsUnsubscribeHandler,
    ServerDiagnosticsCorrelationHandler,
    FreezeTraceHandler
};

export default { registerMonitoringHandlers, MONITORING_MESSAGE_TYPES };

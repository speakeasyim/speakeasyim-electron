
import { TelemetrySessionStartHandler } from './TelemetrySessionStartHandler.js';
import { TelemetrySnapshotHandler } from './TelemetrySnapshotHandler.js';
import { TelemetryEventHandler } from './TelemetryEventHandler.js';
import { TelemetrySessionEndHandler } from './TelemetrySessionEndHandler.js';
import Logger from '../../Logger.js';

const logger = new Logger();
export const TELEMETRY_MESSAGE_TYPES = [
  'telemetrySessionStart',
  'telemetrySnapshot',
  'telemetryEvent',
  'telemetrySessionEnd'
];

/**
 * Register all telemetry handlers with the message router
 *
 * @param {WebSocketMessageRouter} router - The message router instance
 * @returns {Array<Object>} Array of registered handler metadata
 */
export function registerTelemetryHandlers(router) {
  const handlers = [
    {
      event: 'telemetrySessionStart',
      handler: new TelemetrySessionStartHandler(),
      description: 'Start telemetry session for screen share'
    },
    {
      event: 'telemetrySnapshot',
      handler: new TelemetrySnapshotHandler(),
      description: 'Record a telemetry snapshot'
    },
    {
      event: 'telemetryEvent',
      handler: new TelemetryEventHandler(),
      description: 'Record a telemetry event'
    },
    {
      event: 'telemetrySessionEnd',
      handler: new TelemetrySessionEndHandler(),
      description: 'End telemetry session'
    }
  ];

  const registered = [];

  for (const { event, handler, description } of handlers) {
    router.registerHandler(event, handler);
    registered.push({ event, description, handler: handler.handlerName });
    logger.debug(`Registered telemetry handler: ${event}`);
  }

  logger.info(`Registered ${registered.length} telemetry handlers`);

  return registered;
}

export {
  TelemetrySessionStartHandler,
  TelemetrySnapshotHandler,
  TelemetryEventHandler,
  TelemetrySessionEndHandler
};

export default { registerTelemetryHandlers, TELEMETRY_MESSAGE_TYPES };

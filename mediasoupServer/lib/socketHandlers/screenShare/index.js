/**
 * Screen share handlers registration module
 * Exports a function to register all screen share-related WebSocket message handlers
 */

import GetActiveScreenSharesHandler from './GetActiveScreenSharesHandler.js';
import WatchScreenShareHandler from './WatchScreenShareHandler.js';
import StopWatchingScreenHandler from './StopWatchingScreenHandler.js';
import UpdateScreenShareLifecycleHandler from './UpdateScreenShareLifecycleHandler.js';
import ConnectGhostTransportHandler from './ConnectGhostTransportHandler.js';
import ResumeGhostConsumerHandler from './ResumeGhostConsumerHandler.js';

const SCREEN_SHARE_HANDLER_DEFINITIONS = Object.freeze([
    {
        event: 'getActiveScreenShares',
        HandlerClass: GetActiveScreenSharesHandler,
        group: 'discovery'
    },
    {
        event: 'watchScreenShare',
        HandlerClass: WatchScreenShareHandler,
        group: 'viewing'
    },
    {
        event: 'stopWatchingScreen',
        HandlerClass: StopWatchingScreenHandler,
        group: 'viewing'
    },
    {
        event: 'updateScreenShareLifecycle',
        HandlerClass: UpdateScreenShareLifecycleHandler,
        group: 'viewing'
    },
    {
        event: 'connectGhostTransport',
        HandlerClass: ConnectGhostTransportHandler,
        group: 'viewing'
    },
    {
        event: 'resumeGhostConsumer',
        HandlerClass: ResumeGhostConsumerHandler,
        group: 'viewing'
    }
]);

let cachedScreenShareHandlersMetadata = null;

/**
 * Register all screen share handlers with the WebSocket message router
 * 
 * @param {Object} router - The message router instance to register handlers with
 */
export function registerScreenShareHandlers(router) {
    const registeredHandlers = [];
    for (const { event, HandlerClass } of SCREEN_SHARE_HANDLER_DEFINITIONS) {
        const handler = new HandlerClass();
        router.registerHandler(event, handler);
        registeredHandlers.push({
            event,
            handler: handler.handlerName || HandlerClass.name
        });
    }
    return registeredHandlers;
}

/**
 * Get metadata about all registered screen share handlers
 * Useful for debugging and documentation
 * 
 * @returns {Object} Handler metadata grouped by category
 */
export function getScreenShareHandlersMetadata() {
    if (!cachedScreenShareHandlersMetadata) {
        cachedScreenShareHandlersMetadata = {
            discovery: {},
            viewing: {}
        };

        for (const { event, HandlerClass, group } of SCREEN_SHARE_HANDLER_DEFINITIONS) {
            cachedScreenShareHandlersMetadata[group][event] = new HandlerClass().getMetadata();
        }
    }

    return cachedScreenShareHandlersMetadata;
}

/**
 * List of all screen share handler message types
 * Used for validation and router setup
 */
export const SCREEN_SHARE_MESSAGE_TYPES = [
    ...SCREEN_SHARE_HANDLER_DEFINITIONS.map(({ event }) => event)
];

export default {
    registerScreenShareHandlers,
    getScreenShareHandlersMetadata,
    SCREEN_SHARE_MESSAGE_TYPES
};

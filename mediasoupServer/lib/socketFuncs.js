import { getDroppedRequestFieldCount } from './socketHandlers/roomDtoValidation.js';
import { UNSUPPORTED_REQUEST_CODE } from '../../shared/requestRefusalContract.mjs';
import Logger from './Logger.js';
const logger = new Logger();
import { recordServerDiagnosticsError } from './serverDiagnostics.js';
import {
    sendSocketMessage,
    sendError,
    authenticatedSocketMessageQueues,
    sanitizeInput,
    can
} from './socketMessageUtils.js';
import { logSocketHandlerError } from './socketHandlers/base/expectedErrors.js';
import { assertSocketRequestId } from '../../shared/socketEnvelopeContract.mjs';

// Handler system config (no circular dependency)
import {
    isNewHandlerSystemEnabled,
    getFeatureFlags
} from './handlerConfig.js';

// Handler modules are loaded dynamically to break the circular dependency:
// socketFuncs.js → socketHandlers/*.js → socketFuncs.js
// Handlers only need pure utilities (sendSocketMessage, sendError, etc.) from this file,
// while this file only needs the handler system for message routing.
let WebSocketMessageRouter = null;
let setupAllHandlers = null;
let getNewHandlerMessageTypes = null;

function isAnyHandlerLoggingEnabled({
    infoLoggingEnabled,
    debugLoggingEnabled,
    warnLoggingEnabled,
    errorLoggingEnabled
}) {
    if (infoLoggingEnabled) {
        return true;
    }
    if (debugLoggingEnabled) {
        return true;
    }
    if (warnLoggingEnabled) {
        return true;
    }
    return errorLoggingEnabled;
}

// sanitizeInput is imported from ./socketMessageUtils.js

// All messaging utilities, RBAC, and sanitization are imported from ./socketMessageUtils.js
// to break circular dependencies (socketFuncs.js <-> socketHandlers/*.js)

// ====================================================================
// WEBSOCKET HANDLER INITIALIZATION
// ====================================================================

let unsupportedRequestCount = 0;
let messageRouter = null;
let handlerSetupResult = null;

// Feature flags for WebSocket handlers
const USE_NEW_HANDLERS = isNewHandlerSystemEnabled();
const FEATURE_FLAGS = getFeatureFlags();
let NEW_HANDLER_MESSAGE_TYPES = new Set();
let handlerSystemReady = false;

function isSocketRetired(socket) {
    return socket.readyState !== 1 || authenticatedSocketMessageQueues.get(socket)?.closed === true;
}

export function isRetiredSocketDeliveryError(socket, error) {
    return isSocketRetired(socket) && error?.socketId === socket.id
        && (error.code === 'SOCKET_NOT_OPEN' || (error.code === 'SOCKET_SEND_FAILED' && Object.hasOwn(error, 'cause')));
}

function retiredSocketDelivery(socket) {
    logger.debug('Socket delivery refused after connection retirement', { socketId: socket.id });
    return 'connection-retired';
}

/**
 * Initialize the WebSocket message router and register all handlers.
 * Uses dynamic import() to break the circular dependency:
 *   socketFuncs.js -> socketHandlers/*.js -> socketFuncs.js
 * Must be called (and awaited) once before processing messages.
 */
async function initHandlerSystem() {
    const debugLoggingEnabled = logger.debug.enabled === true;
    const infoLoggingEnabled = logger.info.enabled === true;
    const warnLoggingEnabled = logger.warn.enabled === true;
    const errorLoggingEnabled = logger.error.enabled === true;

    if (handlerSystemReady || !USE_NEW_HANDLERS) {
        if (!USE_NEW_HANDLERS && infoLoggingEnabled) {
            logger.info('Socket handler dispatch is disabled');
        }
        return;
    }

    try {
        // Dynamic imports break the circular dependency
        const [handlerIndex, handlerSetup] = await Promise.all([
            import('./socketHandlers/index.js'),
            import('./socketHandlers/setupHandlers.js')
        ]);
        WebSocketMessageRouter = handlerIndex.WebSocketMessageRouter;
        setupAllHandlers = handlerSetup.setupAllHandlers;
        getNewHandlerMessageTypes = handlerSetup.getNewHandlerMessageTypes;

        messageRouter = new WebSocketMessageRouter();
        NEW_HANDLER_MESSAGE_TYPES = getNewHandlerMessageTypes(FEATURE_FLAGS);

        if (infoLoggingEnabled) {
            logger.info('Initializing WebSocket handlers…');
        }
        handlerSetupResult = setupAllHandlers(messageRouter, {
            enableLogging: isAnyHandlerLoggingEnabled({
                infoLoggingEnabled,
                debugLoggingEnabled,
                warnLoggingEnabled,
                errorLoggingEnabled
            }),
            featureFlags: FEATURE_FLAGS
        });

        if (handlerSetupResult.success && infoLoggingEnabled) {
            logger.info('WebSocket handlers initialized successfully', {
                handlersRegistered: handlerSetupResult.totalHandlersRegistered,
                categoriesEnabled: handlerSetupResult.categoriesEnabled,
                setupTime: handlerSetupResult.setupTime
            });
        } else if (!handlerSetupResult.success && warnLoggingEnabled) {
            logger.warn('WebSocket handler initialization failed', {
                reason: handlerSetupResult.reason
            });
        }

        handlerSystemReady = true;
    } catch (error) {
        if (errorLoggingEnabled) {
            logger.error('Failed to initialize WebSocket handlers', {
                error: error.message,
                stack: error.stack
            });
        }
        throw error;
    }
}

/**
 * Check whether a message type has an available registered handler
 * 
 * @param {string} eventType - WebSocket message event type
 * @returns {boolean} True if the router can dispatch the event to its registered handler
 */
function shouldUseNewHandler(eventType) {
    return handlerSystemReady &&
           handlerSetupResult?.success &&
           NEW_HANDLER_MESSAGE_TYPES.has(eventType) &&
           messageRouter?.getHandler(eventType) !== null;
}

/**
 * Get handler system statistics for monitoring
 * 
 * @returns {Object} Handler system statistics
 */
function getHandlerSystemStats() {
    return {
        unsupportedRequestCount,
        droppedRequestFieldCount: getDroppedRequestFieldCount(),
        newHandlerSystemEnabled: USE_NEW_HANDLERS,
        setupResult: handlerSetupResult,
        routerStats: USE_NEW_HANDLERS && messageRouter ? messageRouter.getStats() : null,
        featureFlags: FEATURE_FLAGS,
        newHandlerTypes: Array.from(NEW_HANDLER_MESSAGE_TYPES)
    };
}

// ====================================================================

 async function parseSocketMessageRedux(socket, messageBuffer) {
    const debugLoggingEnabled = logger.debug.enabled === true;
    const infoLoggingEnabled = logger.info.enabled === true;
    const warnLoggingEnabled = logger.warn.enabled === true;
    const errorLoggingEnabled = logger.error.enabled === true;
    const captureTimings = infoLoggingEnabled || errorLoggingEnabled;
    const requestStart = captureTimings ? Date.now() : 0;

    try {
        // Parse the incoming message
        const parsedMessage = JSON.parse(messageBuffer);
        const messageId = assertSocketRequestId(parsedMessage.id, 'WebSocket request id');
        const eventType = parsedMessage.event;

        // Debug: Log ALL telemetry messages
        if (debugLoggingEnabled && eventType && eventType.startsWith('telemetry')) {
            logger.debug(`Telemetry message received: ${eventType}`, {
                socketId: socket?.id,
                hasUser: !!socket?.user,
                userId: socket?.user?.id,
                dataKeys: parsedMessage.data ? Object.keys(parsedMessage.data) : []
            });
        }

        // Ignore handshake or malformed messages
        if (!eventType) {
            if (debugLoggingEnabled) {
                logger.debug('Ignoring message without event type', { socketId: socket?.id });
            }
            return;
        }
        
        // Enhanced user authentication validation for ALL messages
        const user = socket.user;
        if (!sanitizeInput.validateUser(user)) {
            if (warnLoggingEnabled) {
                logger.warn('Unauthenticated socket message attempt', {
                    event: eventType,
                    socketId: socket?.id,
                    userId: user?.id
                });
            }
            await sendError(socket, { code: 'UNAUTHORIZED', message: 'User not authenticated' });
            return;
        }

        // ==================================================================
        // Dispatch the message to its registered handler
        // ==================================================================
        
        if (USE_NEW_HANDLERS && handlerSetupResult?.success) {
            const handlerStart = captureTimings ? Date.now() : 0;
            
            // Check if we have a specific handler for this event type
            if (messageRouter.getHandler(eventType)) {
                try {
                    if (infoLoggingEnabled) {
                        logger.info(`Processing with registered handler: ${eventType}`, {
                            userId: user.id,
                            socketId: socket.id,
                            messageId,
                            requestId: messageId // Use messageId as requestId for correlation
                        });
                    }
                    
                    const result = await messageRouter.processMessage(socket, parsedMessage);
                    
                    if (infoLoggingEnabled) {
                        const processingTime = Date.now() - handlerStart;
                        logger.info(`WebSocket handler completed successfully`, {
                            eventType,
                            userId: user.id,
                            processingTime: `${processingTime}ms`,
                            totalTime: `${Date.now() - requestStart}ms`
                        });
                    }
                    
                    return result;
                    
                } catch (error) {
                    if (isRetiredSocketDeliveryError(socket, error)) return retiredSocketDelivery(socket);
                    recordServerDiagnosticsError('websocket');
                    const errorPayload = {
                        eventType,
                        userId: user.id,
                        error: error.message,
                        stack: error.stack
                    };
                    if (captureTimings) {
                        errorPayload.processingTime = `${Date.now() - handlerStart}ms`;
                    }
                    logSocketHandlerError(logger, 'WebSocket handler processing failed', errorPayload, error);
                    if (isSocketRetired(socket)) return;
                    
                    // Send error response to client only if not already handled
                    if (!error.handled) {
                        await sendError(socket, {
                            code: 'HANDLER_ERROR',
                            message: 'Failed to process message',
                            id: messageId
                        });
                    }
                    return;
                }
            } else {
                unsupportedRequestCount += 1;
                logger.debug('Unsupported socket request', { eventType, messageId });
                await sendError(socket, {
                    code: UNSUPPORTED_REQUEST_CODE,
                    message: 'This server does not support this request',
                    id: messageId,
                    details: { request: eventType }
                });
                return;
            }
        } else {
            // WebSocket handlers are disabled or initialization failed
            const reason = !USE_NEW_HANDLERS ? 'NEW_HANDLERS_DISABLED' : 'SETUP_FAILED';
            if (warnLoggingEnabled) {
                logger.warn(`⚠️  Handler system unavailable for: ${eventType}`, {
                    userId: user.id,
                    socketId: socket.id,
                    messageId,
                    reason,
                    setupResult: handlerSetupResult
                });
            }
            
            // Send service unavailable response
            await sendError(socket, {
                code: 'SERVICE_UNAVAILABLE',
                message: 'Message handling service is currently unavailable',
                id: messageId
            });
            return;
        }
        
    } catch (parseError) {
        if (isRetiredSocketDeliveryError(socket, parseError)) return retiredSocketDelivery(socket);
        recordServerDiagnosticsError('websocket');
        if (errorLoggingEnabled) {
            const errorPayload = {
                error: parseError.message,
                stack: parseError.stack,
                socketId: socket?.id,
                userId: socket?.user?.id,
                messageType: typeof messageBuffer,
                messageLength: typeof messageBuffer === 'string' ? messageBuffer.length : null
            };
            if (captureTimings) {
                errorPayload.totalTime = `${Date.now() - requestStart}ms`;
            }
            logger.error('💥 Message parsing error', errorPayload);
        }
        if (isSocketRetired(socket)) return;

        // Send generic error response
        try {
            await sendError(socket, {
                code: 'PARSE_ERROR',
                message: 'Failed to parse message'
            });
        } catch (deliveryError) {
            if (isRetiredSocketDeliveryError(socket, deliveryError)) return retiredSocketDelivery(socket);
            throw deliveryError;
        }
    }
}


export {
    sendSocketMessage,
    sendError,
    parseSocketMessageRedux,
    sanitizeInput,
    can,
    // WebSocket handler exports
    initHandlerSystem,
    messageRouter,
    shouldUseNewHandler,
    getHandlerSystemStats,
    handlerSetupResult
}

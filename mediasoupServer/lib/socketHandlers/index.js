import Logger from '../Logger.js';
import { BaseHandler } from './base/BaseHandler.js';
import { defaultMiddleware, composeMiddleware } from './base/middleware.js';
import { sendError } from '../socketMessageUtils.js';
import { createPermissionChecker } from '../rbac.js';
import { randomUUID } from 'crypto';
import { clientSocketErrorMessage, logSocketHandlerError } from './base/expectedErrors.js';

const logger = new Logger();
const sharedPermissionChecker = createPermissionChecker({ cacheMode: 'shared' });

export class WebSocketMessageRouter {
    constructor() {
        /**
         * Map of message event types to handler instances
         * @type {Map<string, BaseHandler>}
         */
        this.handlers = new Map();
        
        /**
         * Global middleware stack applied to all handlers
         * @type {Function[]}
         */
        this.globalMiddleware = [...defaultMiddleware];
        
        /**
         * Handler-specific middleware overrides
         * @type {Map<string, Function[]>}
         */
        this.handlerMiddleware = new Map();
        
        /**
         * Router statistics
         * @type {Object}
         */
        this.stats = {
            messagesProcessed: 0,
            handlerExecutions: new Map(),
            errors: new Map(),
            startTime: Date.now()
        };
        
        if (logger.info.enabled) {
            logger.info('WebSocketMessageRouter initialized');
        }
    }
    
    /**
     * Register a handler for a specific message event type
     * 
     * @param {string} eventType - WebSocket message event type
     * @param {BaseHandler} handler - Handler instance
     * @param {Function[]} middleware - Optional handler-specific middleware
     * @throws {Error} If handler is invalid
     */
    registerHandler(eventType, handler, middleware = null) {
        if (!eventType || typeof eventType !== 'string') {
            throw new Error('Event type must be a non-empty string');
        }
        
        if (!(handler instanceof BaseHandler)) {
            throw new Error('Handler must be an instance of BaseHandler');
        }
        
        if (this.handlers.has(eventType)) {
            if (logger.warn.enabled) {
                logger.warn(`Handler for event type '${eventType}' already exists, replacing`, {
                    oldHandler: this.handlers.get(eventType).handlerName,
                    newHandler: handler.handlerName
                });
            }
        }
        
        this.handlers.set(eventType, handler);
        
        if (middleware) {
            this.handlerMiddleware.set(eventType, middleware);
        }
        
        // Initialize stats for this handler
        this.stats.handlerExecutions.set(eventType, 0);
        this.stats.errors.set(eventType, 0);
        
        if (logger.info.enabled) {
            logger.info(`Handler registered for event type '${eventType}'`, {
                handlerName: handler.handlerName,
                hasCustomMiddleware: !!middleware,
                metadata: handler.getMetadata()
            });
        }
    }
    
    /**
     * Get a handler for a specific message event type
     * 
     * @param {string} eventType - WebSocket message event type
     * @returns {BaseHandler|null} Handler instance or null if not found
     */
    getHandler(eventType) {
        return this.handlers.get(eventType) || null;
    }
    
    /**
     * Get all registered handlers
     * 
     * @returns {Map<string, BaseHandler>} Map of event types to handlers
     */
    getAllHandlers() {
        return new Map(this.handlers);
    }
    
    /**
     * Process an incoming WebSocket message
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} message - Parsed WebSocket message
     * @returns {Promise<any>} Handler execution result
     */
    async processMessage(socket, message) {
        const requestId = randomUUID();
        const startTime = Date.now();
        
        this.stats.messagesProcessed++;
        
        try {
            // Validate message structure
            if (!message || typeof message !== 'object' || !message.event) {
                throw new Error('Invalid message format');
            }
            
            const eventType = message.event;
            const handler = this.handlers.get(eventType);
            
            // Handle unknown message types
            if (!handler) {
                return await this.handleUnknownMessage(socket, message, requestId);
            }
            
            // Update handler execution count
            const currentCount = this.stats.handlerExecutions.get(eventType) || 0;
            this.stats.handlerExecutions.set(eventType, currentCount + 1);
            
            // Create execution context
            const context = this.createHandlerContext(socket, message, handler, requestId, startTime);
            
            // Get middleware stack for this handler
            const middleware = this.getMiddlewareForHandler(eventType);
            
            // Execute handler with middleware
            const result = await this.executeWithMiddleware(handler, context, middleware);
            
            if (logger.debug.enabled) {
                logger.debug('Message processed successfully', {
                    requestId,
                    eventType,
                    handler: handler.handlerName,
                    duration: Date.now() - startTime
                });
            }
            
            return result;
            
        } catch (error) {
            const eventType = message?.event || 'unknown';
            const currentErrorCount = this.stats.errors.get(eventType) || 0;
            this.stats.errors.set(eventType, currentErrorCount + 1);
            
            logSocketHandlerError(logger, 'Message processing error', {
                requestId,
                eventType,
                error: error.message,
                stack: error.stack,
                duration: Date.now() - startTime
            }, error);
            
            // Send error response to client if not already handled
            if (!error.handled) {
                await sendError(socket, {
                    code: 'MESSAGE_PROCESSING_ERROR',
                    message: clientSocketErrorMessage(error),
                    id: message?.id
                });
                error.handled = true;
            }
            
            throw error;
        }
    }
    
    /**
     * Handle unknown message types
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} message - Parsed WebSocket message
     * @param {string} requestId - Request ID
     * @returns {Promise<any>}
     * @private
     */
    async handleUnknownMessage(socket, message, requestId) {
        if (logger.warn.enabled) {
            logger.warn('Unknown message type reached the router', {
                requestId,
                socketId: socket?.id
            });
        }

        throw new Error('Unknown message type reached the router');
    }
    
    /**
     * Create handler execution context
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} message - Parsed WebSocket message
     * @param {BaseHandler} handler - Handler instance
     * @param {string} requestId - Request ID
     * @param {number} startTime - Request start time
     * @returns {Object} Handler context
     * @private
     */
    createHandlerContext(socket, message, handler, requestId, startTime) {
        return {
            socket,
            message,
            user: socket.user || null,
            handler,
            requestId,
            startTime,
            metadata: {
                userAgent: socket.userAgent,
                ipAddress: socket.ipAddress,
                roomId: socket.roomId
            },
            permissions: sharedPermissionChecker
        };
    }
    
    /**
     * Get middleware stack for a specific handler
     * 
     * @param {string} eventType - WebSocket message event type
     * @returns {Function[]} Middleware stack
     * @private
     */
    getMiddlewareForHandler(eventType) {
        const handlerSpecific = this.handlerMiddleware.get(eventType);
        return handlerSpecific || this.globalMiddleware;
    }
    
    /**
     * Execute handler with middleware
     * 
     * @param {BaseHandler} handler - Handler instance
     * @param {Object} context - Handler context
     * @param {Function[]} middleware - Middleware stack
     * @returns {Promise<any>} Handler result
     * @private
     */
    async executeWithMiddleware(handler, context, middleware) {
        const composedMiddleware = composeMiddleware(middleware);
        
        // The final handler in the middleware chain
        const finalHandler = async (ctx) => {
            return handler.handle(ctx.socket, ctx.message, ctx);
        };
        
        return composedMiddleware(context, finalHandler);
    }
    
    /**
     * Get router statistics
     * 
     * @returns {Object} Router statistics
     */
    getStats() {
        return {
            ...this.stats,
            uptime: Date.now() - this.stats.startTime,
            registeredHandlers: this.handlers.size,
            handlerExecutions: Object.fromEntries(this.stats.handlerExecutions),
            errors: Object.fromEntries(this.stats.errors)
        };
    }
    
    /**
     * Reset router statistics
     */
    resetStats() {
        this.stats = {
            messagesProcessed: 0,
            handlerExecutions: new Map(),
            errors: new Map(),
            startTime: Date.now()
        };
        
        // Reinitialize stats for registered handlers
        for (const eventType of this.handlers.keys()) {
            this.stats.handlerExecutions.set(eventType, 0);
            this.stats.errors.set(eventType, 0);
        }
        
        if (logger.info.enabled) {
            logger.info('Router statistics reset');
        }
    }
    
    /**
     * Health check - verifies router is functioning properly
     * 
     * @returns {Object} Health check result
     */
    healthCheck() {
        const stats = this.getStats();
        const isHealthy = this.handlers.size > 0;
        
        return {
            status: isHealthy ? 'healthy' : 'unhealthy',
            timestamp: new Date().toISOString(),
            uptime: stats.uptime,
            handlersRegistered: stats.registeredHandlers,
            messagesProcessed: stats.messagesProcessed,
            errorRate: stats.messagesProcessed > 0 
                ? Object.values(stats.errors).reduce((a, b) => a + b, 0) / stats.messagesProcessed 
                : 0
        };
    }
}

// Create and export singleton instance
const messageRouter = new WebSocketMessageRouter();

export { messageRouter };
export default messageRouter;

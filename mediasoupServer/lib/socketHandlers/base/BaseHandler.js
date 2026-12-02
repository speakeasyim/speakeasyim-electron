import { SocketClientError } from '../../SocketClientError.js';
import { CONVERSATION_ACCESS_DENIED_CODE } from '../../../../shared/e2eeDeliveryContract.mjs';
import { conversationAccessDenial } from '../../conversationAccessDenial.js';
import Logger from '../../Logger.js';
import { assertSocketIngressIds } from '../../../../shared/socketIngressIdContract.mjs';
import { sendSocketOutcome, sendError } from '../../socketMessageUtils.js';
import { logAudit } from '../../auditLogger.js';
import { clientSocketErrorMessage, logSocketHandlerError } from './expectedErrors.js';
import { isMediaOperationRefusal } from '../../../../shared/mediaOperationRefusalContract.mjs';
import { mediaRefusalReason, sendMediaOperationRefusal } from '../media/mediaOperationRefusal.js';

const logger = new Logger();
const SUCCESS_RESPONSE_FIELDS = Object.freeze(['event', 'message', 'data', 'id']);

function assertExactSuccessResponse(responseData) {
    if (!responseData || typeof responseData !== 'object' || Array.isArray(responseData)) {
        throw new Error('success response must be an object');
    }

    const allowed = new Set(SUCCESS_RESPONSE_FIELDS);
    const unexpected = Object.keys(responseData).filter((fieldName) => !allowed.has(fieldName));
    if (unexpected.length > 0) {
        throw new Error(`success response contains unsupported field(s): ${unexpected.join(', ')}`);
    }

    if (typeof responseData.event !== 'string' || responseData.event.trim().length === 0) {
        throw new Error('success response event must be a non-empty string');
    }

    if (responseData.message !== undefined && typeof responseData.message !== 'string') {
        throw new Error('success response message must be a string when provided');
    }

    return responseData;
}

function requiredPermissionMissingMessage(handlerName, permission) {
    return `Required permission missing: ${permission} for ${handlerName}`;
}

/**
 * Abstract base class for all WebSocket message handlers.
 * Implements the template method pattern for consistent message processing.
 * 
 * @abstract
 */
export class BaseHandler {
    constructor() {
        if (this.constructor === BaseHandler) {
            throw new Error('BaseHandler is abstract and cannot be instantiated directly');
        }
        
        /**
         * Array of required permissions for this handler
         * @type {string[]}
         */
        this.requiredPermissions = [];
        this.permissionDeniedCode = 'FORBIDDEN';
        
        /**
         * Whether authentication is required for this handler
         * @type {boolean}
         */
        this.requireAuth = true;

        /**
         * Whether to log this handler's actions for audit trail
         * @type {boolean}
         */
        this.auditLog = true;

        /**
         * Whether to verify that message peerId matches the authenticated session
         * @type {boolean}
         */
        this.verifyPeerId = true;

        /**
         * Optional runtime-configured rate-limit policy id for this handler
         * @type {string|null}
         */
        this.rateLimitPolicyId = null;
        
        /**
         * Handler name for logging and debugging
         * @type {string}
         */
        this.handlerName = this.constructor.name;
        
        /**
         * Additional metadata for this handler
         * @type {Record<string, any>}
         */
        this.metadata = {};
    }
    
    /**
     * Main handler method using template method pattern.
     * This method orchestrates the entire handler lifecycle.
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @returns {Promise<any>} Handler execution result
     */
    async handle(socket, message, context) {
        const startTime = Date.now();
        let result = null;
        let error = null;
        
        try {
            // Pre-processing: validation, auth, permissions, rate limiting
            await this.beforeHandle(socket, message, context);
            
            // Main execution: delegate to subclass implementation
            result = await this.execute(socket, message, context);
            
            // Post-processing: logging, cleanup, notifications
            await this.afterHandle(socket, message, context, result);
            
            return result;
        } catch (err) {
            const reason = mediaRefusalReason(message, err);
            if (reason) return await sendMediaOperationRefusal(socket, message, reason);
            error = err;
            await this.handleError(socket, message, context, err);
            // Mark error as handled to prevent duplicate error responses from router
            err.handled = true;
            throw err;
        } finally {
            const duration = Date.now() - startTime;
            await this.finalizeHandler(socket, message, context, result, error, duration);
        }
    }
    
    /**
     * Pre-processing hook: validation, authentication, authorization, rate limiting
     * Override this method to customize pre-processing logic.
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @protected
     */
    async beforeHandle(socket, message, context) {
        // Validate authentication if required
        if (this.requireAuth) {
            await this.validateAuth(socket, context);
        }
        
        // Verify peerId matches authenticated session
        if (this.verifyPeerId && message?.data?.peerId && socket.peerId && message.data.peerId !== socket.peerId) {
            throw new Error('PeerId does not match authenticated session');
        }

        // Validate message data
        await this.validateMessage(message, context);
    }
    
    /**
     * Main execution method - must be implemented by subclasses.
     * This is where the actual handler logic is implemented.
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @returns {Promise<any>} Handler execution result
     * @abstract
     */
    async execute(socket, message, context) {
        throw new Error(`Handler ${this.handlerName} must implement execute() method`);
    }
    
    /**
     * Post-processing hook: success logging, notifications, cleanup
     * Override this method to customize post-processing logic.
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @param {any} result - Handler execution result
     * @protected
     */
    async afterHandle(socket, message, context, result) {
        // Log successful action for audit trail
        if (this.auditLog && context.user && !isMediaOperationRefusal(result)) {
            await this.logAction(socket, message, context, result);
        }
    }
    
    /**
     * Error handling hook: logs error and sends error response
     * Override this method to customize error handling logic.
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @param {Error} error - The error that occurred
     * @protected
     */
    async handleError(socket, message, context, error) {
        logSocketHandlerError(logger, `Handler ${this.handlerName} error:`, {
            error: error.message,
            stack: error.stack,
            messageType: message?.event,
            userId: context.user?.id,
            socketId: socket?.id
        }, error);
        
        // Send error response to client (real error already logged above)
        const denial = error.code === CONVERSATION_ACCESS_DENIED_CODE ? conversationAccessDenial(error) : null;
        await this.sendError(socket, {
            code: typeof error.code === 'string' && error.code.trim() ? error.code : 'HANDLER_ERROR',
            details: denial ? { reason: denial.reason } : null,
            message: denial ? denial.message : clientSocketErrorMessage(error),
            id: message?.id
        });
    }
    
    /**
     * Finalization hook: cleanup, metrics, final logging
     * This runs after both success and error cases.
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @param {any} result - Handler execution result (null on error)
     * @param {Error|null} error - Error if handler failed
     * @param {number} duration - Handler execution time in milliseconds
     * @protected
     */
    async finalizeHandler(socket, message, context, result, error, duration) {
        // Log performance metrics
        if (logger.debug.enabled) {
            logger.debug(`Handler ${this.handlerName} completed`, {
                duration,
                success: !error,
                messageType: message?.event,
                userId: context.user?.id
            });
        }
        
        // Record metrics if available
        if (context.recordMetric) {
            context.recordMetric('handler_duration', duration, {
                handler: this.handlerName,
                success: !error
            });
        }
    }
    
    /**
     * Validate user authentication
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} context - Handler execution context
     * @throws {Error} If authentication fails
     * @protected
     */
    async validateAuth(socket, context) {
        if (!socket.user || !context.user) {
            throw new Error('Authentication required');
        }
        
        // Additional auth validation can be added here
        if (!socket.user.id || typeof socket.user.id !== 'string') {
            throw new Error('Invalid user authentication');
        }
    }
    
    /**
     * Check required permissions using RBAC system
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} context - Handler execution context
     * @throws {Error} If permission check fails
     * @protected
     */
    async checkPermissions(socket, context) {
        const { can } = context.permissions;
        const userId = context.user.id;
        
        for (const permission of this.requiredPermissions) {
            const hasPermission = await can(userId, permission);
            if (!hasPermission) {
                throw new SocketClientError(this.permissionDeniedCode, requiredPermissionMissingMessage(this.handlerName, permission));
            }
        }
    }

    /**
     * Validate message data structure and content
     * Override this method to implement handler-specific validation.
     * 
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @throws {Error} If message validation fails
     * @protected
     */
    async validateMessage(message, context) {
        // Base validation - ensure message has required structure
        if (!message || typeof message !== 'object') {
            throw new Error('Invalid message format');
        }
        
        if (!message.event || typeof message.event !== 'string') {
            throw new Error('Missing or invalid message event');
        }
        
        assertSocketIngressIds(message);
    }
    
    /**
     * Log action for audit trail
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @param {any} result - Handler execution result
     * @protected
     */
    async logAction(socket, message, context, result) {
        const targetId = message.id === undefined || message.id === null
            ? null
            : String(message.id);

        await logAudit({
            actorId: context.user.id,
            action: message.event,
            targetType: 'socket_message',
            targetId,
            data: {
                handlerName: this.handlerName,
                ipAddress: socket.ipAddress ?? null,
                success: true
            }
        });
    }
    
    /**
     * Send successful response to client
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} responseData - Response data
     * @protected
     */
    async sendSuccess(socket, responseData) {
        return sendSocketOutcome(socket, assertExactSuccessResponse(responseData));
    }
    
    /**
     * Send error response to client
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} errorData - Error data
     * @protected
     */
    async sendError(socket, errorData) {
        return sendError(socket, errorData);
    }

    async sendRefusal(socket, message, reason) {
        return sendMediaOperationRefusal(socket, message, reason);
    }
    
    /**
     * Get handler metadata for registration and debugging
     * 
     * @returns {Object} Handler metadata
     */
    getMetadata() {
        return {
            name: this.handlerName,
            requiredPermissions: [...this.requiredPermissions],
            requireAuth: this.requireAuth,
            auditLog: this.auditLog,
            ...this.metadata
        };
    }
}

export default BaseHandler;

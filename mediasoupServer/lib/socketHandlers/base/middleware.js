import { SocketClientError } from '../../SocketClientError.js';
import Logger from '../../Logger.js';
import { createPermissionChecker } from '../../rbac.js';
import { sendError } from '../../socketMessageUtils.js';
import {
    RateLimitExceededError,
    applyWebSocketRateLimit,
    buildWebSocketRateLimitErrorPayload
} from '../../rateLimitService.js';
import { logSocketHandlerError } from './expectedErrors.js';
import { tryRateLimitedMediaCleanup } from '../media/mediaCleanupAdmission.js';
import { sendMediaOperationRefusal } from '../media/mediaOperationRefusal.js';
import { MEDIA_REFUSAL_OPERATIONS } from '../../../../shared/mediaOperationRefusalContract.mjs';

const logger = new Logger();

function requiredPermissionMissingMessage(handler, permission) {
    return `Required permission missing: ${permission} for ${handler.handlerName}`;
}

/**
 * Middleware execution context
 * @typedef {Object} MiddlewareContext
 * @property {WebSocket} socket - WebSocket connection
 * @property {Object} message - Parsed WebSocket message
 * @property {Object} user - Authenticated user
 * @property {BaseHandler} handler - Handler instance
 * @property {string} requestId - Unique request ID
 * @property {number} startTime - Request start time
 * @property {Record<string, any>} metadata - Additional metadata
 * @property {Function} permissions - Permission checking functions
 * @property {Function} rateLimit - Rate limiting functions
 */

/**
 * Middleware function signature
 * @typedef {function} MiddlewareFunction
 * @param {MiddlewareContext} context - Middleware context
 * @param {function} next - Next middleware function
 * @returns {Promise<void>}
 */

/**
 * Authentication middleware - validates user authentication
 * 
 * @param {MiddlewareContext} context - Middleware context
 * @param {function} next - Next middleware function
 * @throws {Error} If authentication is required but user not authenticated
 */
export async function authMiddleware(context, next) {
    const { socket, handler } = context;
    
    // Skip auth check if handler doesn't require it
    if (!handler.requireAuth) {
        return next();
    }
    
    // Check if socket has authenticated user
    if (!socket.user || !socket.user.id) {
        throw new Error('Authentication required');
    }
    
    // Validate user object structure
    if (typeof socket.user.id !== 'string' || socket.user.id.trim().length === 0) {
        throw new Error('Invalid user authentication');
    }
    
    // Set user in context for downstream middleware and handler
    context.user = socket.user;
    
    if (logger.debug.enabled) {
        logger.debug('Authentication middleware passed', {
            userId: socket.user.id,
            handler: handler.handlerName
        });
    }
    
    return next();
}

/**
 * Permission checking middleware - validates user permissions using RBAC
 * 
 * @param {MiddlewareContext} context - Middleware context
 * @param {function} next - Next middleware function
 * @throws {Error} If user lacks required permissions
 */
export async function permissionMiddleware(context, next) {
    const { handler, user, socket, message } = context;
    
    // Skip permission check if no permissions required
    if (!handler.requiredPermissions || handler.requiredPermissions.length === 0) {
        return next();
    }
    
    // Ensure user is available (should be set by authMiddleware)
    if (!user || !user.id) {
        throw new Error('User authentication required for permission check');
    }
    
    // Reuse any precomputed global permission helpers from the router context.
    if (!context.permissions) {
        const { can } = createPermissionChecker({ cacheMode: 'shared' });
        context.permissions = { can };
    }
    const { can } = context.permissions;
    
    // Check each required permission
    for (const permission of handler.requiredPermissions) {
        let hasPermission;
        try {
            hasPermission = await can(user.id, permission);
        } catch (dbError) {
            if (logger.error.enabled) {
                logger.error('Permission check database error', {
                    userId: user.id,
                    permission,
                    error: dbError.message,
                    stack: dbError.stack
                });
            }
            await sendError(socket, {
                code: 'PERMISSION_CHECK_FAILED',
                message: `Permission check failed: ${permission}`,
                id: message?.id
            });
            const err = new Error(`Permission check failed: ${permission}`);
            err.handled = true;
            throw err;
        }
        if (!hasPermission) {
            const errorMessage = requiredPermissionMissingMessage(handler, permission);
            if (logger.debug.enabled) {
                logger.debug('Required WebSocket permission missing', {
                    userId: user.id,
                    permission,
                    handler: handler.handlerName
                });
            }
            await sendError(socket, {
                code: handler.permissionDeniedCode,
                message: errorMessage,
                id: message?.id
            });
            const err = new SocketClientError(handler.permissionDeniedCode, errorMessage);
            err.handled = true;
            throw err;
        }
    }
    
    if (logger.debug.enabled) {
        logger.debug('Permission middleware passed', {
            userId: user.id,
            permissions: handler.requiredPermissions,
            handler: handler.handlerName
        });
    }
    
    return next();
}

/**
 * Rate limiting middleware - applies runtime-configured limits to handlers that declare a policy id
 *
 * @param {MiddlewareContext} context - Middleware context
 * @param {function} next - Next middleware function
 */
export async function rateLimitMiddleware(context, next) {
    const { socket, handler, message } = context;
    const policyId = typeof handler?.rateLimitPolicyId === 'string'
        ? handler.rateLimitPolicyId
        : '';

    if (!policyId) {
        return next();
    }

    const result = await applyWebSocketRateLimit(policyId, socket, context);
    context.rateLimit = result;

    if (result.allowed) {
        return next();
    }

    if (await tryRateLimitedMediaCleanup(context)) return next();
    if (Object.hasOwn(MEDIA_REFUSAL_OPERATIONS, message.event)) {
        await handler.beforeHandle(socket, message, context);
        return sendMediaOperationRefusal(socket, message, 'rate-limited', result.retryAfterMs);
    }

    const payload = buildWebSocketRateLimitErrorPayload(result);
    await sendError(socket, {
        code: payload.code,
        message: payload.message,
        details: payload.details,
        id: message?.id
    });

    const error = new RateLimitExceededError(result);
    error.handled = true;
    throw error;
}

/**
 * Logging middleware - logs request start and metadata
 * 
 * @param {MiddlewareContext} context - Middleware context
 * @param {function} next - Next middleware function
 */
export async function loggingMiddleware(context, next) {
    const { message, handler, user, requestId } = context;
    
    if (logger.info.enabled) {
        logger.info('Handler request started', {
            requestId,
            event: message.event,
            handler: handler.handlerName,
            userId: user?.id,
            messageId: message.id,
            hasData: !!message.data
        });
    }

    try {
        return await next();
    } catch (error) {
        logSocketHandlerError(logger, 'Handler request failed', {
            requestId,
            event: message.event,
            handler: handler.handlerName,
            userId: user?.id,
            error: error.message
        }, error);
        throw error;
    }
}

/**
 * Validation middleware - performs basic message validation
 * 
 * @param {MiddlewareContext} context - Middleware context
 * @param {function} next - Next middleware function
 * @throws {Error} If message validation fails
 */
export async function validationMiddleware(context, next) {
    const { message, handler } = context;
    
    // Basic message structure validation
    if (!message || typeof message !== 'object') {
        throw new Error('Invalid message format');
    }
    
    if (!message.event || typeof message.event !== 'string') {
        throw new Error('Missing or invalid message event');
    }
    
    // Validate message ID if present
    if (message.id !== undefined && typeof message.id !== 'string') {
        throw new Error('Invalid message ID format');
    }
    
    if (logger.debug.enabled) {
        logger.debug('Validation middleware passed', {
            event: message.event,
            handler: handler.handlerName,
            hasId: !!message.id,
            hasData: !!message.data
        });
    }
    
    return next();
}

/**
 * Metrics middleware - records performance metrics
 * 
 * @param {MiddlewareContext} context - Middleware context
 * @param {function} next - Next middleware function
 */
export async function metricsMiddleware(context, next) {
    const metricRecorder = typeof context.metricRecorder === 'function'
        ? context.metricRecorder
        : null;
    const shouldLogMetrics = logger.debug.enabled;

    if (!metricRecorder && !shouldLogMetrics) {
        return next();
    }

    const startTime = Date.now();
    const { handler, message, user } = context;
    
    // Add metric recording function to context
    context.recordMetric = (name, value, tags = {}) => {
        const metricTags = {
            handler: handler.handlerName,
            event: message.event,
            userId: user?.id,
            ...tags
        };

        if (metricRecorder) {
            metricRecorder(name, value, metricTags);
        }

        if (shouldLogMetrics) {
            logger.debug('Metric recorded', {
                name,
                value,
                tags: metricTags
            });
        }
    };
    
    let success = false;
    try {
        const result = await next();
        success = true;
        return result;
    } finally {
        const duration = Date.now() - startTime;
        context.recordMetric('handler_request_duration', duration, {
            success,
            handler: handler.handlerName,
            event: message.event
        });
        
        context.recordMetric('handler_request_count', 1, {
            success,
            handler: handler.handlerName,
            event: message.event
        });
    }
}

/**
 * Default middleware stack for all handlers
 * Order matters - middleware is executed in the order defined here
 */
export const defaultMiddleware = [
    validationMiddleware,
    loggingMiddleware,
    metricsMiddleware,
    authMiddleware,
    rateLimitMiddleware,
    permissionMiddleware
];

/**
 * Middleware composer - composes multiple middleware functions into a single function
 * 
 * @param {MiddlewareFunction[]} middleware - Array of middleware functions
 * @returns {function} Composed middleware function
 */
export function composeMiddleware(middleware = []) {
    return async function composedMiddleware(context, finalHandler) {
        let index = -1;
        
        async function dispatch(i) {
            if (i <= index) {
                throw new Error('next() called multiple times');
            }
            index = i;
            
            let fn = middleware[i];
            if (i === middleware.length) {
                fn = finalHandler;
            }
            
            if (!fn) {
                return;
            }
            
            return fn(context, () => dispatch(i + 1));
        }
        
        return dispatch(0);
    };
}

/**
 * Create a custom middleware that runs before the default stack
 * 
 * @param {MiddlewareFunction} customMiddleware - Custom middleware function
 * @returns {MiddlewareFunction[]} Middleware array with custom middleware prepended
 */
export function withCustomMiddleware(customMiddleware) {
    return [customMiddleware, ...defaultMiddleware];
}

/**
 * Create a custom middleware that runs after authentication but before permissions
 * 
 * @param {MiddlewareFunction} customMiddleware - Custom middleware function
 * @returns {MiddlewareFunction[]} Middleware array with custom middleware inserted
 */
export function withMiddlewareAfterAuth(customMiddleware) {
    const stack = [...defaultMiddleware];
    const authIndex = stack.indexOf(authMiddleware);
    stack.splice(authIndex + 1, 0, customMiddleware);
    return stack;
}

export default {
    authMiddleware,
    rateLimitMiddleware,
    permissionMiddleware,
    loggingMiddleware,
    validationMiddleware,
    metricsMiddleware,
    defaultMiddleware,
    composeMiddleware,
    withCustomMiddleware,
    withMiddlewareAfterAuth
};

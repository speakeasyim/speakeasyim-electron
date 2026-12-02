import { BaseHandler } from '../base/BaseHandler.js';
import { SocketClientError } from '../../SocketClientError.js';
import { UNEXPECTED_SOCKET_ERROR_MESSAGE } from '../base/expectedErrors.js';
import Logger from '../../Logger.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';

const logger = new Logger();

export class PingHandler extends BaseHandler {
    constructor() {
        super();
        
        // Ping doesn't require authentication
        this.requireAuth = false;
        
        // No special permissions required
        this.requiredPermissions = [];
        
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_PING;
        
        // Don't log ping/pong in audit trail (too noisy)
        this.auditLog = false;
        
        // Set handler metadata
        this.metadata = {
            description: 'Simple ping/pong handler for connection health checks',
            version: '1.0.0',
            category: 'connection',
            rateLimitPolicyId: this.rateLimitPolicyId
        };
    }
    
    /**
     * Validate ping message structure
     * 
     * @param {Object} message - WebSocket message
     * @param {Object} context - Handler context
     * @throws {Error} If validation fails
     */
    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        
        // Ping messages can have optional data
        if (message.data && typeof message.data !== 'object') {
            throw new SocketClientError('PING_ERROR', 'Ping failed: Ping message data must be an object if provided');
        }
        
        // Validate timestamp if provided (for latency measurement)
        if (message.data?.timestamp) {
            const timestamp = message.data.timestamp;
            if (typeof timestamp !== 'number' || timestamp < 0) {
                throw new SocketClientError('PING_ERROR', 'Ping failed: Invalid timestamp in ping message');
            }
            
             const now = Date.now();
            const maxAge = 60000; // 60 seconds
            if (Math.abs(now - timestamp) > maxAge) {
                throw new SocketClientError('PING_ERROR', 'Ping failed: Ping timestamp too old or invalid');
            }
        }
        
        // Validate custom ping ID if provided
        if (message.data?.pingId && typeof message.data.pingId !== 'string') {
            throw new SocketClientError('PING_ERROR', 'Ping failed: Ping ID must be a string if provided');
        }
    }
    
    /**
     * Execute ping handler - respond with pong
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @returns {Promise<Object>} Pong response data
     */
    async execute(socket, message, context) {
        const receivedAt = Date.now();
        const { requestId } = context;
        
        logger.debug('Processing ping message', {
            requestId,
            socketId: socket.id,
            messageId: message.id,
            hasTimestamp: !!message.data?.timestamp,
            hasPingId: !!message.data?.pingId
        });
        
        // Prepare pong response data
        const pongData = {
            type: 'pong',
            requestId,
            receivedAt,
            server: {
                name: 'mediasoup-server',
                version: '1.0.0'
            }
        };
        
        // Include original timestamp for latency calculation
        if (message.data?.timestamp) {
            pongData.originalTimestamp = message.data.timestamp;
            pongData.latency = receivedAt - message.data.timestamp;
        }
        
        // Echo back custom ping ID
        if (message.data?.pingId) {
            pongData.pingId = message.data.pingId;
        }
        
        // Include any additional data from ping message
        if (message.data && Object.keys(message.data).length > 0) {
            pongData.echo = { ...message.data };
        }
        
        // Send pong response
        await this.sendSuccess(socket, {
            event: 'pong',
            data: pongData,
            id: message.id
        });
        
        logger.debug('Pong response sent', {
            requestId,
            socketId: socket.id,
            latency: pongData.latency,
            pingId: pongData.pingId
        });
        
        return pongData;
    }
    
    /**
     * Custom error handling for ping messages
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @param {Error} error - The error that occurred
     */
    async handleError(socket, message, context, error) {
        logger.error('Ping handler error', {
            error: error.message,
            stack: error.stack,
            requestId: context.requestId,
            socketId: socket.id,
            messageId: message?.id
        });
        
        // Send specific ping error response
        await this.sendError(socket, {
            code: 'PING_ERROR',
            message: error instanceof SocketClientError ? error.message : UNEXPECTED_SOCKET_ERROR_MESSAGE,
            id: message?.id
        });
    }
}

export default PingHandler;

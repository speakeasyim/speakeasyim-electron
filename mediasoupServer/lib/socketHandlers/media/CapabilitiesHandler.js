import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { requireRoomAccess } from '../../conversationAccessService.js';
import { accessRefusalReason } from './mediaOperationRefusal.js';

/**
 * Handler for getRtpCapabilities WebSocket message
 * Handles requests for MediaSoup router RTP capabilities
 */
export class CapabilitiesHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'CapabilitiesHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
        this.requireAuth = true;
        this.auditLog = false; // RTP capabilities requests don't need audit logging
        // Permission check is done per-room, not globally
        this.requiredPermissions = [];
    }

    /**
     * Custom permission validation for specific room
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} context - Handler execution context
     * @throws {Error} If permission check fails
     * @protected
     */
    async checkPermissions(socket, context) {
        // Permission check is done in execute method for specific room
        return true;
    }

    /**
     * Validate message data structure for capabilities request
     * 
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @throws {Error} If message validation fails
     * @protected
     */
    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        
        if (!message.data || typeof message.data !== 'object') {
            throw new Error('Missing message data');
        }
        
        if (!message.data.roomId || typeof message.data.roomId !== 'string') {
            throw new Error('Missing or invalid roomId');
        }
    }

    /**
     * Execute the RTP capabilities retrieval logic
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @returns {Promise<Object>} RTP capabilities result data
     */
    async execute(socket, message, context) {
        const user = socket.user;
        const messageId = message.id;
        
        // Get the room
        const room = allRooms.get(message.data.roomId);
        if (!room) {
            return this.sendRefusal(socket, message, 'target-unavailable');
        }

        if (room._isCallRoom) {
            try {
                await requireRoomAccess({
                    userId: user.id,
                    roomId: room._conversationRoomId,
                    action: 'call',
                    surface: 'media_capabilities'
                });
            } catch (error) {
                if (error?.code !== 'CONVERSATION_ACCESS_DENIED') throw error;
                return this.sendRefusal(socket, message, accessRefusalReason(error));
            }
        } else {
            try {
                await requireRoomAccess({
                    userId: user.id,
                    roomId: room._roomId,
                    action: 'view',
                    surface: 'media_capabilities'
                });
            } catch (error) {
                if (error?.code !== 'CONVERSATION_ACCESS_DENIED') throw error;
                return this.sendRefusal(socket, message, accessRefusalReason(error));
            }
        }

        // Check if this is a text-only room (no WebRTC capabilities)
        if (room._isTextOnly) {
            return this.sendRefusal(socket, message, 'media-not-applicable');
        }

        // Get router RTP capabilities from the room
        const rtpCapabilities = room.getRouterRtpCapabilities();

        // Send successful response
        await this.sendSuccess(socket, { 
            event: 'returnRtpCapabilities', 
            message: 'Returning RTP Capabilities of room', 
            data: rtpCapabilities, 
            id: messageId 
        });

        return { 
            roomId: room._roomId,
            capabilitiesReturned: true
        };
    }

    /**
     * Override audit logging since RTP capabilities requests don't need auditing
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @param {any} result - Handler execution result
     * @protected
     */
    async logAction(socket, message, context, result) {
        // No audit logging for RTP capabilities requests
        return;
    }
}

export default CapabilitiesHandler;

/*
Example usage test:
===================

const handler = new CapabilitiesHandler();
const mockSocket = { 
    user: { id: 'user123', email: 'test@example.com' },
    send: (data) => console.log('Sent:', data)
};
const mockMessage = {
    event: 'getRtpCapabilities',
    id: 'msg123',
    data: {
        roomId: 'room456'
    }
};
const mockContext = {
    user: mockSocket.user,
    permissions: { can: (userId, permission, roomId) => Promise.resolve(true) }
};

// This would call the handler
// await handler.handle(mockSocket, mockMessage, mockContext);

// Expected response structure:
// {
//     event: 'returnRtpCapabilities',
//     message: 'Returning RTP Capabilities of room',
//     data: {
//         codecs: [...],
//         headerExtensions: [...],
//         fecMechanisms: [...]
//     },
//     id: 'msg123'
// }
*/

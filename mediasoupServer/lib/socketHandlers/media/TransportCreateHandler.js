import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { RoomTransportRetiredError } from '../../mediasoup/modules/RoomTransportManager.js';
import { logAudit } from '../../auditLogger.js';
import { requireRoomAccess } from '../../conversationAccessService.js';
import { accessRefusalReason } from './mediaOperationRefusal.js';

/**
 * Handler for createWebRtcTransport WebSocket message
 * Handles WebRTC transport creation for media streaming
 */
export class TransportCreateHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'TransportCreateHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
        this.requireAuth = true;
        this.auditLog = true;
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
     * Validate message data structure for transport creation request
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

        // Optional parameters have type checks but aren't required
        if (message.data.forceTcp !== undefined && typeof message.data.forceTcp !== 'boolean') {
            throw new Error('Invalid forceTcp parameter');
        }

        if (message.data.producing !== undefined && typeof message.data.producing !== 'boolean') {
            throw new Error('Invalid producing parameter');
        }

        if (message.data.consuming !== undefined && typeof message.data.consuming !== 'boolean') {
            throw new Error('Invalid consuming parameter');
        }
    }

    /**
     * Execute the WebRTC transport creation logic
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @returns {Promise<Object>} Transport creation result data
     */
    async execute(socket, message, context) {
        const user = socket.user;
        const messageId = message.id;
        const peerId = socket.peerId;
        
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
                    surface: 'media_transport'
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
                    action: 'join',
                    surface: 'media_transport'
                });
            } catch (error) {
                if (error?.code !== 'CONVERSATION_ACCESS_DENIED') throw error;
                return this.sendRefusal(socket, message, accessRefusalReason(error));
            }
        }

        if (!peerId) {
            await this.sendError(socket, {
                code: 'BAD_REQUEST',
                message: 'Authenticated peer is required',
                id: messageId
            });
            return;
        }

        // Text rooms don't use WebRTC transports
        if (room._isTextOnly) {
            return this.sendRefusal(socket, message, 'media-not-applicable');
        }

        if (!room._peers?.has(peerId)) {
            return this.sendRefusal(socket, message, 'target-unavailable');
        }

        // Extract parameters with defaults
        const forceTcp = message.data.forceTcp;
        const producing = message.data.producing;
        const consuming = message.data.consuming;

        // Call MediaSoup room createWebRtcTransport method
        let transport;
        try {
            transport = await room.createWebRtcTransport(peerId, forceTcp, producing, consuming);
        } catch (error) {
            if (error instanceof RoomTransportRetiredError) {
                return this.sendRefusal(socket, message, 'target-unavailable');
            }
            throw error;
        }

        // Send successful response
        await this.sendSuccess(socket, { 
            event: 'createdWebRtcTransport', 
            message: 'Created WebRTC Transport', 
            data: transport, 
            id: messageId 
        });

        // Log audit with transport details
        await logAudit({ 
            actorId: user.id, 
            action: 'ws.create_transport', 
            targetType: 'transport', 
            targetId: transport.id, 
            data: { 
                roomId: room._roomId, 
                peerId, 
                producing, 
                consuming 
            } 
        });

        return { 
            transportId: transport.id,
            peerId: peerId,
            roomId: room._roomId 
        };
    }
}

export default TransportCreateHandler;

/*
Example usage test:
===================

const handler = new TransportCreateHandler();
const mockSocket = { 
    user: { id: 'user123', email: 'test@example.com' },
    send: (data) => console.log('Sent:', data)
};
const mockMessage = {
    event: 'createWebRtcTransport',
    id: 'msg123',
    data: {
        roomId: 'room456',
        peerId: 'peer789',
        forceTcp: false,           // optional
        producing: true,           // optional
        consuming: true            // optional
    }
};
const mockContext = {
    user: mockSocket.user,
    permissions: { can: (userId, permission, roomId) => Promise.resolve(true) }
};

// This would call the handler
// await handler.handle(mockSocket, mockMessage, mockContext);
*/

import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { logAudit } from '../../auditLogger.js';
import { requireRoomAccess } from '../../conversationAccessService.js';
import { accessRefusalReason } from './mediaOperationRefusal.js';

/**
 * Handler for connectWebRtcTransport WebSocket message
 * Handles WebRTC transport connection with DTLS parameters
 */
export class TransportConnectHandler extends BaseHandler {
    constructor({ accessChecker = requireRoomAccess, auditWriter = logAudit } = {}) {
        super();
        if (typeof accessChecker !== 'function' || typeof auditWriter !== 'function') throw new TypeError('TransportConnectHandler requires access and audit functions');
        this.accessChecker = accessChecker;
        this.auditWriter = auditWriter;
        this.handlerName = 'TransportConnectHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
        this.requireAuth = true;
        this.auditLog = true;
        this.verifyPeerId = false;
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
     * Validate message data structure for transport connection request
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

        if (message.data.peerId !== undefined && typeof message.data.peerId !== 'string') {
            throw new Error('Missing or invalid peerId');
        }

        if (!message.data.transportId || typeof message.data.transportId !== 'string') {
            throw new Error('Missing or invalid transportId');
        }

        if (!message.data.dtlsParameters || typeof message.data.dtlsParameters !== 'object') {
            throw new Error('Missing or invalid dtlsParameters');
        }

        if (Object.hasOwn(message.data, 'isGhostPeer')) {
            throw new Error('Ghost transports connect through connectGhostTransport');
        }
    }

    /**
     * Execute the WebRTC transport connection logic
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @returns {Promise<Object>} Transport connection result data
     */
    async execute(socket, message, context) {
        const user = socket.user;
        const messageId = message.id;
        const roomId = message.data.roomId;
        const transportId = message.data.transportId;
        const peerId = socket.peerId;
        
        // Get the room
        const room = allRooms.get(roomId);
        if (!room) {
            return this.sendRefusal(socket, message, 'target-unavailable');
        }

        if (room._isCallRoom) {
            try {
                await this.accessChecker({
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
                await this.accessChecker({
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

        // Call MediaSoup room connectWebRtcTransport method
        const data = await room.connectWebRtcTransport(
            peerId,
            transportId,
            message.data.dtlsParameters
        );
        if (data === 'retired') return this.sendRefusal(socket, message, 'target-unavailable');

        // Send successful response
        await this.sendSuccess(socket, { 
            event: 'connectedWebRtcTransport', 
            message: 'Connected WebRTC Transport', 
            data: data, 
            id: messageId 
        });

        // Log audit with transport connection details
        await this.auditWriter({
            actorId: user.id, 
            action: 'ws.connect_transport', 
            targetType: 'transport', 
            targetId: transportId,
            data: { 
                roomId: room._roomId, 
                peerId: peerId
            } 
        });

        return { 
            transportId: transportId,
            peerId,
            roomId: room._roomId 
        };
    }
}

export default TransportConnectHandler;

/*
Example usage test:
===================

const handler = new TransportConnectHandler();
const mockSocket = { 
    user: { id: 'user123', email: 'test@example.com' },
    send: (data) => console.log('Sent:', data)
};
const mockMessage = {
    event: 'connectWebRtcTransport',
    id: 'msg123',
    data: {
        roomId: 'room456',
        peerId: 'peer789',
        transportId: 'transport123',
        dtlsParameters: {
            role: 'auto',
            fingerprints: [
                {
                    algorithm: 'sha-256',
                    value: 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99'
                }
            ]
        }
    }
};
const mockContext = {
    user: mockSocket.user,
    permissions: { can: (userId, permission, roomId) => Promise.resolve(true) }
};

// This would call the handler
// await handler.handle(mockSocket, mockMessage, mockContext);
*/

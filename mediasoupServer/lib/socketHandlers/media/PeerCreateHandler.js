import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { logAudit } from '../../auditLogger.js';
import { requireRoomAccess } from '../../conversationAccessService.js';
import { assertExactCreatedPeerDTO } from '../../../../shared/roomDtoContract.mjs';
import { conversationAccessDenial } from '../../conversationAccessDenial.js';

/**
 * Handler for createPeer WebSocket message
 * Handles MediaSoup peer creation for WebRTC connections
 */
export class PeerCreateHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'PeerCreateHandler';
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
     * Validate message data structure for peer creation request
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
     * Execute the peer creation logic
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @returns {Promise<Object>} Peer creation result data
     */
    async execute(socket, message, context) {
        const user = socket.user;
        const messageId = message.id;
        const peerId = socket.peerId;

        // Get the room
        const room = allRooms.get(message.data.roomId);
        if (!room) {
            await this.sendError(socket, {
                code: 'NOT_FOUND',
                message: 'Room not found',
                id: messageId
            });
            return;
        }

        if (room._isCallRoom) {
            try {
                await requireRoomAccess({
                    userId: user.id,
                    roomId: room._conversationRoomId,
                    action: 'call',
                    surface: 'media_peer'
                });
            } catch (error) {
                if (error?.code !== 'CONVERSATION_ACCESS_DENIED') {
                    throw error;
                }
                await this.sendError(socket, {
                    code: error.code,
                    message: 'Not authorized for this call room',
                    details: { reason: conversationAccessDenial(error).reason },
                    id: messageId
                });
                return;
            }
        } else {
            try {
                await requireRoomAccess({
                    userId: user.id,
                    roomId: room._roomId,
                    action: 'join',
                    surface: 'media_peer'
                });
            } catch (error) {
                if (error?.code !== 'CONVERSATION_ACCESS_DENIED') {
                    throw error;
                }
                await this.sendError(socket, {
                    code: error.code,
                    message: 'Required permission missing: room.join for peer creation',
                    details: { reason: conversationAccessDenial(error).reason },
                    id: messageId
                });
                return;
            }
        }

        // Text rooms don't use MediaSoup peers
        if (room._isTextOnly) {
            await this.sendError(socket, {
                code: 'NOT_APPLICABLE',
                message: 'Text rooms do not support MediaSoup peers. Use WebSocket chat API instead.',
                id: messageId
            });
            return;
        }

        if (!peerId) {
            await this.sendError(socket, {
                code: 'BAD_REQUEST',
                message: 'Authenticated peer is required',
                id: messageId
            });
            return;
        }

        const peer = await room.createPeer(peerId);

        // Send successful response
        await this.sendSuccess(socket, {
            event: 'createdPeer',
            message: 'Created Peer',
            data: assertExactCreatedPeerDTO({ roomId: room._roomId, id: peer.id }),
            id: messageId
        });

        // Log audit with peer creation details
        await logAudit({
            actorId: user.id,
            action: 'ws.create_peer',
            targetType: 'peer',
            targetId: peerId,
            data: {
                roomId: room._roomId
            }
        });

        return {
            peerId,
            roomId: room._roomId
        };
    }

}

export default PeerCreateHandler;

/*
Example usage test:
===================

const handler = new PeerCreateHandler();
const mockSocket = { 
    user: { id: 'user123', email: 'test@example.com' },
    send: (data) => console.log('Sent:', data)
};
const mockMessage = {
    event: 'createPeer',
    id: 'msg123',
    data: {
        roomId: 'room456',
        peerId: 'peer789'
    }
};
const mockContext = {
    user: mockSocket.user,
    permissions: { can: (userId, permission, roomId) => Promise.resolve(true) }
};

// This would call the handler
// await handler.handle(mockSocket, mockMessage, mockContext);
*/

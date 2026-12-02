import { SocketClientError } from '../../SocketClientError.js';
import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { logAudit } from '../../auditLogger.js';
import { broadcastRoomsChanged } from '../../socketMessageUtils.js';
import { assertJoinedRoomDTO } from '../roomDtoValidation.js';
import { peerConnections } from '../../mediasoup/peerManager.js';
import { requireRoomAccess } from '../../conversationAccessService.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { prepareRoomPostAckConvergence } from '../../roomPostAckConvergence.js';

function createRoomJoinError(code, message, cause = null) {
    const error = new Error(message);
    error.code = code;
    if (cause) {
        error.cause = cause;
    }
    return error;
}

/**
 * Handler for join WebSocket message
 * Handles joining both text and voice rooms with different logic
 */
export class RoomJoinHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'RoomJoinHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_ROOM_CONTROL;
        this.requireAuth = true;
        this.auditLog = false;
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
     * Validate message data structure for join request
     * 
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @throws {Error} If message validation fails
     * @protected
     */
    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        
        const data = assertExactSocketData(message, 'join', [
            'roomId',
            'displayName',
            'rtpCapabilities'
        ], {
            requiredFields: ['roomId']
        });
        
        if (!data.roomId || typeof data.roomId !== 'string') {
            throw new Error('Missing or invalid roomId');
        }

        // For voice rooms, additional parameters are required
        // Note: We don't validate them here as text rooms don't need them
    }

    /**
     * Execute the room join logic
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @returns {Promise<Object>} Join result data
     */
    async execute(socket, message, context) {
        const user = socket.user;
        const messageId = message.id;
        const peerId = socket.peerId;
        let room, data;
        
        // Get the room
        room = allRooms.get(message.data.roomId);
        
        if (!room) {
            throw new SocketClientError('NOT_FOUND', 'Room not found');
        }

        if (room._isCallRoom) {
            await requireRoomAccess({
                userId: user.id,
                roomId: room._conversationRoomId,
                action: 'call',
                surface: 'room_join'
            });
        } else {
            await requireRoomAccess({
                userId: user.id,
                roomId: room._roomId,
                action: 'join',
                surface: 'room_join'
            });
        }

        if (!peerId) {
            throw new SocketClientError('BAD_REQUEST', 'Authenticated peer is required');
        }

        // Check if peer is currently in a different room and close them from it first
        const peerInfo = peerConnections.get(peerId);
        if (peerInfo && peerInfo.roomId && peerInfo.roomId !== message.data.roomId) {
            const oldRoom = allRooms.get(peerInfo.roomId);
            if (oldRoom) {
                await oldRoom.closePeer(peerId).catch((error) => {
                    throw createRoomJoinError(
                        'ROOM_SWITCH_CLOSE_FAILED',
                        `Failed to close previous room peer during room switch: ${error.message}`,
                        error
                    );
                });
            }
        }

        // Handle text-only rooms differently
        if (room._isTextOnly) {
            // For text-only rooms, just return basic room info without MediaSoup setup
            data = assertJoinedRoomDTO({
                roomId: room._roomId,
                roomName: room._roomName,
                roomType: room._roomType,
                joined: true,
                peers: [], // Text rooms don't track MediaSoup peers
                message: 'Joined text room - use WebSocket chat API for messaging'
            });
            socket.roomId = room._roomId;
        } else {
            // Voice rooms use full MediaSoup setup
            const joinData = await room.joinRoom(
                peerId,
                message.data.displayName,
                message.data.rtpCapabilities
            );
            if (joinData === null) {
                return { roomId: room._roomId, roomType: room._roomType, joined: false };
            }
            data = assertJoinedRoomDTO({
                roomId: room._roomId,
                roomName: room._roomName,
                roomType: room._roomType,
                ...joinData
            });
            socket.roomId = room._roomId;
        }
        
        // Audit log with appropriate data based on room type
        const auditData = room._isTextOnly ? 
            { roomType: 'text' } : 
            { peerId, displayName: message.data.displayName, roomType: 'voice' };
        
        await logAudit({ 
            actorId: user.id, 
            action: 'ws.join_room', 
            targetType: 'room', 
            targetId: room._roomId, 
            data: auditData 
        });

        const schedulePostAck = !room._isTextOnly && !room._isCallRoom
            ? prepareRoomPostAckConvergence({
                operation: 'room-join',
                roomId: room._roomId,
                tasks: [() => broadcastRoomsChanged({})]
            })
            : null;
        await this.sendSuccess(socket, {
            event: 'joinedRoom',
            message: room._isTextOnly ? 'Joined text room' : 'Joined room',
            data,
            id: messageId
        });
        if (schedulePostAck) {
            schedulePostAck();
        }

        return { roomId: room._roomId, roomType: room._roomType };
    }
}

export default RoomJoinHandler;

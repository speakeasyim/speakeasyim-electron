import { logEvent } from '../../auditDb.js';
import BaseHandler from '../base/BaseHandler.js';
import roomsDb from '../../roomsDb.js';
import { peerConnections } from '../../mediasoup/peerManager.js';
import { broadcastRoomsChanged } from '../../socketMessageUtils.js';
import Logger from '../../Logger.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { requireRoomDeletionAccess } from '../../conversationAccessService.js';
import { E2EE_ROOM_MLS_ACCESS_MUTATION_BLOCKED_CODE } from '../../e2eeRoomMutationGuards.js';
import { disableRoomWithLiveTeardown } from '../../roomLifecycleService.js';
import {
    assertAdminRoomDeletedDTO,
    assertExactSocketData,
    assertRoomDeletedDTO
} from '../roomDtoValidation.js';
import { prepareRoomPostAckConvergence, sendRoomPostAckMessages } from '../../roomPostAckConvergence.js';

const logger = new Logger();

export default class AdminDeleteRoomHandler extends BaseHandler {
    constructor() {
        super('AdminDeleteRoomHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_ADMIN_ROOM_WRITE;
        this.auditLog = false;
    }

    getMetadata() {
        return {
            event: 'adminDeleteRoom',
            category: 'admin',
            description: 'Delete room with admin privileges',
            requiresAuth: true,
            rateLimitPolicyId: this.rateLimitPolicyId
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = assertExactSocketData(message, 'adminDeleteRoom', ['roomId']);
        if (typeof data.roomId !== 'string' || !data.roomId) {
            throw new Error('roomId is required');
        }
    }

    async execute(socket, message) {
        const { roomId } = message.data;

        if (!roomId) {
            throw new Error('roomId is required');
        }

        try {
            await requireRoomDeletionAccess({
                userId: socket.user.id,
                roomId,
                surface: 'ws.admin_delete_room'
            });

            // Get room from database first to validate it exists
            const room = await roomsDb.getRoomById(roomId);
            if (!room) {
                throw new Error('Room not found');
            }

            // One sequencer owns the durable soft delete plus the live-room teardown. Its
            // RoomLifecycleError already carries ROOM_DELETE_CLOSE_FAILED, so it is re-raised as-is.
            await disableRoomWithLiveTeardown(roomId, (trx) => logEvent({
                actorId: socket.user.id, action: 'ws.admin_delete_room', targetType: 'room',
                targetId: roomId, data: { roomName: room.name, handlerName: this.handlerName }, queryDb: trx
            }));

            logger.info('Admin deleted room', {
                hasAdminUserId: Boolean(socket.user?.id),
                hasRoomId: Boolean(roomId),
                timestamp: new Date().toISOString()
            });

            // Notify connected clients in the deleted room via raw WebSocket
            const roomDeletedDTO = assertRoomDeletedDTO({ roomId });
            const notification = JSON.stringify({
                event: 'roomDeleted',
                data: roomDeletedDTO
            });
            const targetSockets = Array.from(peerConnections.values())
                .filter((peer) => peer.roomId === roomId && peer.socket?.readyState === 1)
                .map((peer) => peer.socket);
            const schedulePostAck = prepareRoomPostAckConvergence({
                operation: 'admin-room-delete',
                roomId,
                tasks: [
                    () => sendRoomPostAckMessages({ sockets: targetSockets, message: notification }),
                    () => broadcastRoomsChanged({})
                ]
            });

            await this.sendSuccess(socket, {
                event: 'adminRoomDeleted',
                data: assertAdminRoomDeletedDTO({ roomId }),
                id: message.id
            });
            schedulePostAck();

            return { success: true, roomId };

        } catch (error) {
            logger.error('Error in admin delete room handler', {
                error: error.message,
                roomId,
                adminUserId: socket.user?.id
            });
            throw error;
        }
    }

    async handleError(socket, message, context, error) {
        if (error?.code === E2EE_ROOM_MLS_ACCESS_MUTATION_BLOCKED_CODE) {
            logger.error('Admin delete room blocked by room MLS authority guard', {
                roomId: error.roomId ?? null,
                adminUserId: context.user?.id,
                code: E2EE_ROOM_MLS_ACCESS_MUTATION_BLOCKED_CODE
            });
            await this.sendError(socket, {
                code: E2EE_ROOM_MLS_ACCESS_MUTATION_BLOCKED_CODE,
                message: 'Room conversation MLS access mutation blocked',
                id: message?.id,
                details: {
                    roomId: error.roomId || null,
                    userId: error.userId || null,
                    deviceId: error.deviceId || null
                }
            });
            return;
        }
        await super.handleError(socket, message, context, error);
    }
}

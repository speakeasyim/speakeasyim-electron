import { logEvent } from '../../auditDb.js';
import BaseHandler from '../base/BaseHandler.js';
import { peerConnections } from '../../mediasoup/peerManager.js';
import { broadcastRoomsChanged } from '../../socketMessageUtils.js';
import Logger from '../../Logger.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { requireRoomRenameAccess } from '../../conversationAccessService.js';
import { renameRoomWithLiveSync } from '../../roomLifecycleService.js';
import {
    assertAdminRoomRenamedDTO,
    assertExactSocketData,
    assertRoomRenamedDTO
} from '../roomDtoValidation.js';
import { logSocketHandlerError } from '../base/expectedErrors.js';
import { prepareRoomPostAckConvergence, sendRoomPostAckMessages } from '../../roomPostAckConvergence.js';

const logger = new Logger();

export default class AdminRenameRoomHandler extends BaseHandler {
    constructor() {
        super('AdminRenameRoomHandler');
        this.requiredPermissions = ['room.update'];
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_ADMIN_ROOM_WRITE;
        this.auditLog = false;
    }

    getMetadata() {
        return {
            event: 'adminRenameRoom',
            category: 'admin',
            description: 'Rename room with admin privileges',
            requiresAuth: true,
            requiredPermissions: ['room.update'],
            rateLimitPolicyId: this.rateLimitPolicyId
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = assertExactSocketData(message, 'adminRenameRoom', ['roomId', 'newName']);
        if (typeof data.roomId !== 'string' || !data.roomId) {
            throw new Error('roomId is required');
        }
        if (typeof data.newName !== 'string' || !data.newName.trim()) {
            throw new Error('newName must be a non-empty string');
        }
    }

    async execute(socket, message) {
        const { roomId, newName } = message.data;

        if (!roomId || !newName) {
            throw new Error('roomId and newName are required');
        }

        if (typeof newName !== 'string' || newName.trim().length === 0) {
            throw new Error('newName must be a non-empty string');
        }

        const trimmedName = newName.trim();

        if (trimmedName.length > 100) {
            throw new Error('Room name cannot exceed 100 characters');
        }

        try {
            // One sequencer owns the durable rename plus the live-room name sync.
            const { oldName } = await renameRoomWithLiveSync(roomId, trimmedName,
                (trx) => requireRoomRenameAccess({ userId: socket.user.id, roomId, surface: 'ws.admin_rename_room', trx }),
                (trx, renamed) => logEvent({
                    actorId: socket.user.id, action: 'ws.admin_rename_room', targetType: 'room',
                    targetId: roomId, data: { oldName: renamed.oldName, newName: trimmedName, handlerName: this.handlerName }, queryDb: trx
                }));

            logger.debug('Admin renamed room', {
                hasAdminUserId: Boolean(socket.user?.id),
                hasRoomId: Boolean(roomId),
                oldNameLength: typeof oldName === 'string' ? oldName.length : 0,
                newNameLength: trimmedName.length,
                timestamp: new Date().toISOString()
            });

            // Notify clients in the room about the name change via raw WebSocket
            const roomRenamedDTO = assertRoomRenamedDTO({ roomId, newName: trimmedName });
            const notification = JSON.stringify({
                event: 'roomRenamed',
                data: roomRenamedDTO
            });
            const targetSockets = Array.from(peerConnections.values())
                .filter((peer) => peer.roomId === roomId && peer.socket?.readyState === 1)
                .map((peer) => peer.socket);
            const schedulePostAck = prepareRoomPostAckConvergence({
                operation: 'admin-room-rename',
                roomId,
                tasks: [
                    () => sendRoomPostAckMessages({ sockets: targetSockets, message: notification }),
                    () => broadcastRoomsChanged({})
                ]
            });

            await this.sendSuccess(socket, {
                event: 'adminRoomRenamed',
                data: assertAdminRoomRenamedDTO({ roomId, newName: trimmedName, oldName: oldName }),
                id: message.id
            });
            schedulePostAck();

            return { success: true, roomId };

        } catch (error) {
            logSocketHandlerError(logger, 'Error in admin rename room handler', {
                error: error.message,
                roomId,
                newName: trimmedName,
                adminUserId: socket.user?.id
            }, error);
            throw error;
        }
    }
}

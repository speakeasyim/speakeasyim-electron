import BaseHandler from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { requirePrivateRoomRenameAccess } from '../../conversationAccessService.js';
import { logEvent } from '../../auditDb.js';
import { renameRoomWithLiveSync } from '../../roomLifecycleService.js';
import { broadcastRoomsChanged } from '../../socketMessageUtils.js';
import { peerConnections } from '../../mediasoup/peerManager.js';
import { prepareRoomPostAckConvergence, sendRoomPostAckMessages } from '../../roomPostAckConvergence.js';
import { assertExactSocketData, assertRoomRenamedDTO } from '../roomDtoValidation.js';

export default class RenamePrivateRoomHandler extends BaseHandler {
    constructor() {
        super('RenamePrivateRoomHandler');
        this.requiredPermissions = [];
        this.auditLog = false;
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_CHAT_WRITE;
    }

    getMetadata() {
        return { event: 'renamePrivateRoom', category: 'room', requiresAuth: true, requiredPermissions: [], rateLimitPolicyId: this.rateLimitPolicyId };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = assertExactSocketData(message, 'renamePrivateRoom', ['roomId', 'name']);
        if (typeof data.name !== 'string' || data.name.trim().length < 1 || data.name.trim().length > 100) {
            throw new TypeError('Group name must be between 1 and 100 characters');
        }
    }

    async handleError(socket, message, context, error) {
        await super.handleError(socket, message, context, error);
    }

    async execute(socket, message) {
        const { roomId } = message.data;
        const name = message.data.name.trim();
        await renameRoomWithLiveSync(roomId, name,
            (trx) => requirePrivateRoomRenameAccess({ userId: socket.user.id, roomId, surface: 'ws.rename_private_room', trx }),
            (trx, renamed) => logEvent({ actorId: socket.user.id, action: 'ws.rename_private_room', targetType: 'room', targetId: roomId, data: { oldName: renamed.oldName, newName: name, handlerName: this.handlerName }, queryDb: trx }));
        const notification = JSON.stringify({ event: 'roomRenamed', data: assertRoomRenamedDTO({ roomId, newName: name }) });
        const sockets = Array.from(peerConnections.values()).filter((peer) => peer.roomId === roomId && peer.socket?.readyState === 1).map((peer) => peer.socket);
        const schedulePostAck = prepareRoomPostAckConvergence({ operation: 'private-room-rename', roomId, tasks: [
            () => sendRoomPostAckMessages({ sockets, message: notification }),
            () => broadcastRoomsChanged({})
        ] });
        await this.sendSuccess(socket, { event: 'privateRoomRenamed', data: { roomId, name }, id: message.id });
        schedulePostAck();
        return { roomId, name };
    }
}

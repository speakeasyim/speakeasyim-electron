import { SocketClientError } from '../../SocketClientError.js';
import { BaseHandler } from '../base/BaseHandler.js';
import { logAudit } from '../../auditLogger.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { requireMediaRoomAccess } from './mediaRoomAccess.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { beginMediaCleanup } from './mediaCleanupAdmission.js';
import { accessRefusalReason } from './mediaOperationRefusal.js';

export default class CloseConsumerHandler extends BaseHandler {
    constructor({ requireRoomAccess = requireMediaRoomAccess, audit = logAudit } = {}) {
        super();
        if (typeof requireRoomAccess !== 'function' || typeof audit !== 'function') throw new TypeError('CloseConsumerHandler requires access and audit functions');
        this._requireRoomAccess = requireRoomAccess;
        this._audit = audit;
        this.handlerName = 'CloseConsumerHandler';
        this.requiredPermissions = [];
        this.auditLog = false;
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const { consumerId } = assertExactSocketData(message, 'closeConsumer', ['consumerId']);
        if (typeof consumerId !== 'string' || !consumerId || consumerId.trim() !== consumerId || consumerId.length > 256) {
            throw new SocketClientError('BAD_REQUEST', 'consumerId must be a canonical identifier');
        }
    }

    async execute(socket, message, context) {
        const { consumerId } = message.data;
        let cleanup = context.mediaCleanup;
        if (!cleanup) {
            let candidate = null;
            for (const room of allRooms.values()) {
                if (room._isTextOnly) continue;
                for (const peer of room._peers.values()) {
                    const consumer = peer.data.consumers.get(consumerId);
                    if (consumer) { candidate = { room, peer, peerId: peer.id, resource: consumer, event: message.event, data: message.data }; break; }
                }
                if (candidate) break;
            }
            if (!candidate) return this.sendRefusal(socket, message, 'target-unavailable');
            const own = candidate.peerId === socket.peerId
                || candidate.room.screenShareWatch.getGhostPeerByConsumerId(socket, consumerId)?.id === candidate.peerId;
            try {
                await this._requireRoomAccess({ room: candidate.room, userId: context.user.id, roomId: candidate.room._roomId,
                    action: own ? 'view' : 'moderate_media', surface: 'media_close_consumer' });
            } catch (error) {
                if (error?.code !== 'CONVERSATION_ACCESS_DENIED') throw error;
                return this.sendRefusal(socket, message, own ? accessRefusalReason(error) : 'target-unavailable');
            }
            if (candidate.room._peers.get(candidate.peerId) !== candidate.peer || candidate.peer.data.consumers.get(consumerId) !== candidate.resource) {
                return this.sendRefusal(socket, message, 'target-unavailable');
            }
            cleanup = beginMediaCleanup({ ...candidate, notifyPeer: !own });
        }
        await cleanup.retirement;
        if (cleanup.first) await this._audit({ actorId: context.user.id, action: 'ws.close_consumer', targetType: 'consumer', targetId: consumerId,
            data: { roomId: cleanup.room._roomId, peerId: cleanup.peerId, isOwnConsumer: cleanup.peerId === socket.peerId || cleanup.notifyPeer !== true } });
        await this.sendSuccess(socket, { event: 'consumerClosed', data: { roomId: cleanup.room._roomId, consumerId }, id: message.id });
        return { consumerId };
    }
}

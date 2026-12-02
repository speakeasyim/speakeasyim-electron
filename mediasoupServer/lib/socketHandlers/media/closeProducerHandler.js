import { SocketClientError } from '../../SocketClientError.js';
import { BaseHandler } from '../base/BaseHandler.js';
import { logAudit } from '../../auditLogger.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { requireMediaRoomAccess } from './mediaRoomAccess.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { getRecentClosedProducer, isSameClosedProducerOwner } from '../../mediasoup/closedProducerLedger.js';
import { beginMediaCleanup } from './mediaCleanupAdmission.js';
import { accessRefusalReason } from './mediaOperationRefusal.js';

export default class CloseProducerHandler extends BaseHandler {
    constructor({ accessChecker = requireMediaRoomAccess, auditWriter = logAudit } = {}) {
        super();
        this.handlerName = 'CloseProducerHandler';
        this.requiredPermissions = [];
        this.auditLog = false;
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
        if (typeof accessChecker !== 'function' || typeof auditWriter !== 'function') throw new TypeError('CloseProducerHandler requires access and audit functions');
        this.accessChecker = accessChecker;
        this.auditWriter = auditWriter;
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const { producerId } = assertExactSocketData(message, 'closeProducer', ['producerId']);
        if (typeof producerId !== 'string' || !producerId || producerId.trim() !== producerId || producerId.length > 256) {
            throw new SocketClientError('BAD_REQUEST', 'producerId must be a canonical identifier');
        }
    }

    async execute(socket, message, context) {
        const { producerId } = message.data;
        let cleanup = context.mediaCleanup;
        if (!cleanup) {
            let candidate = null;
            for (const room of allRooms.values()) {
                if (room._isTextOnly) continue;
                for (const peer of room._peers.values()) {
                    const producer = peer.data.producers.get(producerId);
                    if (producer) { candidate = { room, peer, peerId: peer.id, resource: producer, event: message.event, data: message.data }; break; }
                }
                if (candidate) break;
            }
            if (!candidate) {
                const receipt = getRecentClosedProducer(producerId);
                if (!isSameClosedProducerOwner(receipt, { peerId: socket.peerId, userId: context.user.id })) {
                    return this.sendRefusal(socket, message, 'target-unavailable');
                }
                await this.sendSuccess(socket, { event: 'producerClosed', data: { roomId: receipt.roomId, producerId }, id: message.id });
                return { producerId, idempotent: true };
            }
            const isOwnProducer = candidate.peerId === socket.peerId;
            try {
                await this.accessChecker({ room: candidate.room, userId: context.user.id, roomId: candidate.room._roomId,
                    action: isOwnProducer ? 'view' : 'moderate_media', surface: 'media_close_producer' });
            } catch (error) {
                if (error?.code !== 'CONVERSATION_ACCESS_DENIED') throw error;
                return this.sendRefusal(socket, message, isOwnProducer ? accessRefusalReason(error) : 'target-unavailable');
            }
            if (candidate.room._peers.get(candidate.peerId) !== candidate.peer || candidate.peer.data.producers.get(producerId) !== candidate.resource) {
                return this.sendRefusal(socket, message, 'target-unavailable');
            }
            cleanup = beginMediaCleanup(candidate);
        }
        await cleanup.retirement;
        if (cleanup.first) await this.auditWriter({ actorId: context.user.id, action: 'ws.close_producer', targetType: 'producer', targetId: producerId,
            data: { roomId: cleanup.room._roomId, peerId: cleanup.peerId } });
        await this.sendSuccess(socket, { event: 'producerClosed', data: { roomId: cleanup.room._roomId, producerId }, id: message.id });
        return { producerId };
    }
}

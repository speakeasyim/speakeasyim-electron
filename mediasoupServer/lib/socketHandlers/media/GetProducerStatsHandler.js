import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { canAccessPeerMediaStats } from './mediaStatsAuthorization.js';
import { sendMediaOperationRefusal } from './mediaOperationRefusal.js';

export class GetProducerStatsHandler extends BaseHandler {
    constructor({ accessChecker = canAccessPeerMediaStats } = {}) {
        super();
        if (typeof accessChecker !== 'function') throw new TypeError('Producer stats requires accessChecker');
        this.accessChecker = accessChecker;
        this.handlerName = 'GetProducerStatsHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
        this.requireAuth = true;
        this.requiredPermissions = [];
        this.auditLog = false;
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);

        if (!message.data?.producerId) {
            throw new Error('producerId is required');
        }
    }

    async execute(socket, message, context) {
        const { producerId } = message.data;

        let producer = null;
        let producerRoomId = null;
        let producerRoom = null;
        let ownerPeerId = null;

        for (const [roomId, room] of allRooms.entries()) {
            if (!room || !room._peers) continue;
            for (const [peerId, peer] of room._peers.entries()) {
                if (peer.data?.producers?.has(producerId)) {
                    producer = peer.data.producers.get(producerId);
                    producerRoomId = roomId;
                    producerRoom = room;
                    ownerPeerId = peerId;
                    break;
                }
            }
            if (producer) break;
        }

        if (!producerRoom) return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        const target = producerRoom._mediaProducer.captureProducerTarget(ownerPeerId, producerId);
        if (target.outcome === 'refused') return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        const current = () => allRooms.get(producerRoomId) === producerRoom && !producerRoom._closed
            && producerRoom._mediaProducer.isProducerTargetCurrent(target);
        const checkAccess = async (...args) => {
            try { return await this.accessChecker(...args); }
            catch (error) {
                if (!['FORBIDDEN', 'CONVERSATION_ACCESS_DENIED'].includes(error?.code)) throw error;
                return false;
            }
        };
        const allowed = await checkAccess(socket, producerRoomId, ownerPeerId);
        if (!allowed) return sendMediaOperationRefusal(socket, message, 'access-denied');
        if (!current()) return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        const stats = await producerRoom._mediaProducer.collectProducerStats(target);
        if (stats?.outcome === 'refused') return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        if (!current()) return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        const stillAllowed = await checkAccess(socket, producerRoomId, ownerPeerId);
        if (!stillAllowed) return sendMediaOperationRefusal(socket, message, 'access-denied');
        if (!current()) return sendMediaOperationRefusal(socket, message, 'target-unavailable');

        await this.sendSuccess(socket, {
            event: 'producerStats',
            data: stats,
            id: message.id
        });

        return { producerId, ownerPeerId, roomId: producerRoomId };
    }
}

export default GetProducerStatsHandler;

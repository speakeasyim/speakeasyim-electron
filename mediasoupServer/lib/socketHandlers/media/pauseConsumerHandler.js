import { BaseHandler } from '../base/BaseHandler.js';
import Logger from '../../Logger.js';
import { logAudit } from '../../auditLogger.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { requireMediaRoomAccess } from './mediaRoomAccess.js';
import { sendMediaOperationRefusal, accessRefusalReason } from './mediaOperationRefusal.js';

const logger = new Logger();

function requireIdentifier(value, label) {
    if (typeof value !== 'string' || value.trim() === '' || value.length > 256) {
        throw new Error(`${label} must be a non-empty string no longer than 256 characters`);
    }
    return value;
}

export default class PauseConsumerHandler extends BaseHandler {
    constructor({ accessChecker = requireMediaRoomAccess } = {}) {
        super();
        if (typeof accessChecker !== 'function') throw new TypeError('PauseConsumerHandler requires accessChecker');
        this.accessChecker = accessChecker;
        this.handlerName = 'PauseConsumerHandler';
        this.requireAuth = true;
        this.requiredPermissions = [];
        this.auditLog = false;
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
    }

    getMetadata() {
        return {
            event: 'pauseConsumer',
            category: 'media',
            description: 'Pause an owned media consumer',
            requiresAuth: true,
            requiredPermissions: ['room.view'],
            rateLimitPolicyId: this.rateLimitPolicyId
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = assertExactSocketData(message, 'pauseConsumer', ['roomId', 'consumerId']);
        requireIdentifier(data.roomId, 'roomId');
        requireIdentifier(data.consumerId, 'consumerId');
    }

    async execute(socket, message, context) {
        const { roomId, consumerId } = message.data;
        const peerId = requireIdentifier(socket.peerId, 'socket.peerId');
        const room = allRooms.get(roomId);
        if (!room) return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        const target = room._mediaConsumer.captureConsumerTarget(peerId, consumerId);
        if (target.outcome === 'refused') return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        const current = () => allRooms.get(roomId) === room && !room._closed && room._mediaConsumer.isConsumerTargetCurrent(target);

        try {
            await this.accessChecker({
                room,
                userId: context.user.id,
                roomId,
                action: 'view',
                surface: 'media_pause_consumer'
            });
        } catch (error) {
            if (!['FORBIDDEN', 'CONVERSATION_ACCESS_DENIED'].includes(error?.code)) throw error;
            return sendMediaOperationRefusal(socket, message, accessRefusalReason(error));
        }
        if (!current()) return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        const outcome = await room.pauseConsumer(peerId, consumerId);
        if (outcome?.outcome === 'refused') return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        if (!current()) return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        await logAudit({
            actorId: context.user.id,
            action: 'ws.pause_consumer',
            targetType: 'consumer',
            targetId: consumerId,
            data: { roomId, peerId }
        });
        if (!current()) return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        logger.debug('Consumer paused', { roomId, peerId, consumerId });
        await this.sendSuccess(socket, {
            event: 'consumerPaused',
            data: { roomId, consumerId },
            id: message.id
        });
        return { consumerId };
    }
}

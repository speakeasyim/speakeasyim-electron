import { BaseHandler } from '../base/BaseHandler.js';
import Logger from '../../Logger.js';
import { logAudit } from '../../auditLogger.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { getPeerUser } from '../../mediasoup/peerManager.js';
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

export default class ResumeProducerHandler extends BaseHandler {
    constructor({ accessChecker = requireMediaRoomAccess } = {}) {
        super();
        if (typeof accessChecker !== 'function') throw new TypeError('Producer handler requires accessChecker');
        this.accessChecker = accessChecker;
        this.handlerName = 'ResumeProducerHandler';
        this.requireAuth = true;
        this.requiredPermissions = [];
        this.auditLog = false;
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
    }

    getMetadata() {
        return {
            event: 'resumeProducer',
            category: 'media',
            description: 'Resume a media producer',
            requiresAuth: true,
            requiredPermissions: ['room.view', 'room.moderate'],
            rateLimitPolicyId: this.rateLimitPolicyId
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = assertExactSocketData(message, 'resumeProducer', ['roomId', 'producerId']);
        requireIdentifier(data.roomId, 'roomId');
        requireIdentifier(data.producerId, 'producerId');
    }

    async execute(socket, message, context) {
        const { roomId, producerId } = message.data;
        const room = allRooms.get(roomId);
        if (!room) return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        const producer = room._producers.get(producerId);
        if (!producer) return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        const peerId = requireIdentifier(producer.appData?.peerId, 'producer.appData.peerId');
        const target = room._mediaProducer.captureProducerTarget(peerId, producerId);
        if (target.outcome === 'refused') return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        const producerUser = getPeerUser(peerId);
        const isSelfResume = socket.peerId === peerId || producerUser?.id === context.user.id;
        const current = () => allRooms.get(roomId) === room && !room._closed && room._mediaProducer.isProducerTargetCurrent(target);

        try {
            await this.accessChecker({
                room,
                userId: context.user.id,
                roomId,
                action: isSelfResume ? 'view' : 'moderate_media',
                surface: 'media_resume_producer'
            });
        } catch (error) {
            if (!['FORBIDDEN', 'CONVERSATION_ACCESS_DENIED'].includes(error?.code)) throw error;
            return sendMediaOperationRefusal(socket, message, accessRefusalReason(error));
        }
        if (!current()) return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        const outcome = await room._mediaProducer.runAuditedProducerControl(target, 'resume', async () => {
            if (!current()) return { outcome: 'refused' };
            await logAudit({
                actorId: context.user.id,
                action: 'ws.resume_producer',
                targetType: 'producer',
                targetId: producerId,
                data: { roomId, peerId }
            });
        });
        if (outcome?.outcome === 'refused') return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        if (!current()) return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        logger.debug('Producer resumed', { roomId, peerId, producerId, isSelfResume });
        await this.sendSuccess(socket, {
            event: 'resumedProducer',
            message: 'Resumed Producer',
            data: outcome,
            id: message.id
        });
        return { producerId };
    }
}

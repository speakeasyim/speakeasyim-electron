import { SocketClientError } from '../../SocketClientError.js';
import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { logAudit } from '../../auditLogger.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { requireMediaRoomAccess } from '../media/mediaRoomAccess.js';
import { GHOST_WATCH_OPERATIONS, createGhostWatchOperationResult } from '../../../../shared/ghostConsumerDtoContract.mjs';

function requireIdentifier(value, label) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 256 || value.trim() !== value) {
        throw new SocketClientError('BAD_REQUEST', `${label} must be a canonical identifier`);
    }
}

export class ResumeGhostConsumerHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'ResumeGhostConsumerHandler';
        this.requiredPermissions = [];
        this.auditLog = true;
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = assertExactSocketData(message, GHOST_WATCH_OPERATIONS.resume.request, ['roomId', 'consumerId', 'ghostPeerId', 'targetProducerId']);
        for (const key of ['roomId', 'consumerId', 'ghostPeerId', 'targetProducerId']) requireIdentifier(data[key], key);
    }

    async execute(socket, message, context) {
        const { roomId, consumerId, ghostPeerId, targetProducerId } = message.data;
        const room = allRooms.get(roomId);
        let outcome = 'retired';
        if (room && !room._closed) {
            await requireMediaRoomAccess({ room, userId: context.user.id, roomId, action: 'view', surface: 'media_resume_consumer' });
            outcome = await room.screenShareWatch.resumeGhostConsumer(socket, { consumerId, ghostPeerId, targetProducerId });
        }
        const identity = { roomId, ghostPeerId, targetProducerId, consumerId };
        if (outcome !== GHOST_WATCH_OPERATIONS.resume.completed) return this.sendRefusal(socket, message, outcome === 'retired' ? 'target-unavailable' : outcome);
        const result = createGhostWatchOperationResult('resume', identity, outcome);
        await this.sendSuccess(socket, { event: GHOST_WATCH_OPERATIONS.resume.response, id: message.id, data: result });
        return result;
    }

    async logAction(socket, message, context, result) {
        await logAudit({
            actorId: context.user.id, action: 'ws.resume_consumer', targetType: 'consumer', targetId: result.consumerId,
            data: { roomId: result.roomId, peerId: result.ghostPeerId, ownerType: 'ghost', outcome: result.outcome }
        });
    }
}

export default ResumeGhostConsumerHandler;

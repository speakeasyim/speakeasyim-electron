import { BAD_REQUEST_CODE, FORBIDDEN_CODE, INTERNAL_ERROR_CODE } from '../../../../shared/requestRefusalContract.mjs';
import { SocketClientError } from '../../SocketClientError.js';
import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import Logger from '../../Logger.js';
import { retainedResourceRooms } from '../../mediasoup/roomManager.js';
import { sendError } from '../../socketMessageUtils.js';
import { logAudit } from '../../auditLogger.js';
import { requireMediaRoomAccess } from '../media/mediaRoomAccess.js';
import { UNEXPECTED_SOCKET_ERROR_MESSAGE, logSocketHandlerError } from '../base/expectedErrors.js';

const logger = new Logger();

function canonicalId(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value;
}

export class StopWatchingScreenHandler extends BaseHandler {
    constructor({ accessChecker = requireMediaRoomAccess, auditWriter = logAudit } = {}) {
        super();
        if (typeof accessChecker !== 'function' || typeof auditWriter !== 'function') throw new TypeError('Watch stop requires access and audit functions');
        this.accessChecker = accessChecker;
        this.auditWriter = auditWriter;
        this.requiredPermissions = [];
        this.auditLog = true;
        this.handlerName = 'StopWatchingScreenHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = message.data;
        if (!data || typeof data !== 'object' || Array.isArray(data)
            || Object.keys(data).sort().join(',') !== 'ghostPeerId,producerId,roomId,watchRequestId'
            || !canonicalId(message.id) || !canonicalId(data.roomId) || !canonicalId(data.producerId)
            || !canonicalId(data.watchRequestId) || (data.ghostPeerId !== null && !canonicalId(data.ghostPeerId))) {
            throw new SocketClientError(BAD_REQUEST_CODE, 'Stop requires exact room, producer, watch request and nullable ghost identity');
        }
    }

    async execute(socket, message, context) {
        const { roomId, producerId, watchRequestId, ghostPeerId } = message.data;
        const room = context.mediaCleanup?.room ?? Array.from(retainedResourceRooms).find((candidate) => candidate._roomId === roomId);
        if (room && !context.mediaCleanup) await this.accessChecker({ room, roomId, userId: context.user.id, action: 'view', surface: 'media_watch_stop' });
        const outcome = context.mediaCleanup ? await context.mediaCleanup.retirement : room
            ? await room.screenShareWatch.stopGhostWatchSession(socket, { producerId, watchRequestId, ghostPeerId })
            : 'already-retired';
        const result = { roomId, producerId, watchRequestId, ghostPeerId, outcome: context.mediaCleanup?.first === false ? 'already-retired' : outcome };
        await this.sendSuccess(socket, { event: 'stopWatchingScreenAck', id: message.id, data: result });
        return result;
    }

    async logAction(socket, message, context, result) {
        if (result.outcome !== 'stopped') return;
        await this.auditWriter({
            actorId: context.user.id, action: 'ws.stop_watching_screen', targetType: 'screen_share',
            targetId: result.producerId,
            data: { roomId: result.roomId, producerId: result.producerId, watchRequestId: result.watchRequestId, outcome: result.outcome }
        });
    }

    async handleError(socket, message, context, error) {
        const expected = error instanceof SocketClientError
            && [BAD_REQUEST_CODE, FORBIDDEN_CODE, 'WATCH_CONNECTION_RETIRED'].includes(error.code);
        logSocketHandlerError(logger, 'StopWatchingScreenHandler error', {
            error: error.message, stack: error.stack, messageType: message?.event,
            hasUserId: Boolean(context.user?.id), hasSocketId: Boolean(socket?.id)
        }, error, expected);
        await sendError(socket, {
            code: expected ? error.code : INTERNAL_ERROR_CODE,
            message: expected ? error.message : UNEXPECTED_SOCKET_ERROR_MESSAGE, id: message?.id
        });
    }
}

export default StopWatchingScreenHandler;

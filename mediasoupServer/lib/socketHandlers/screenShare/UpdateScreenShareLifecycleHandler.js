import { SocketClientError } from '../../SocketClientError.js';
import { BAD_REQUEST_CODE, FORBIDDEN_CODE, INTERNAL_ERROR_CODE } from '../../../../shared/requestRefusalContract.mjs';
import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import Logger from '../../Logger.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { sendError } from '../../socketMessageUtils.js';
import { requireRoomAccess } from '../../conversationAccessService.js';
import { clientSocketErrorMessage, logSocketHandlerError } from '../base/expectedErrors.js';

const logger = new Logger();

function normalizeDimension(value) {
    if (!Number.isFinite(Number(value))) {
        return null;
    }

    const normalized = Math.max(0, Math.round(Number(value)));
    return normalized > 0 ? normalized : 0;
}

function createScreenShareLifecycleAccessDenied() {
    return new SocketClientError(FORBIDDEN_CODE, 'Screen share lifecycle update is not available');
}

export class UpdateScreenShareLifecycleHandler extends BaseHandler {
    constructor() {
        super();
        this.requiredPermissions = [];
        this.auditLog = false;
        this.handlerName = 'UpdateScreenShareLifecycleHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);

        const { data } = message;
        if (!data || typeof data !== 'object') {
            throw new SocketClientError(BAD_REQUEST_CODE, 'Message data is required');
        }

        const { roomId, producerId, state } = data;
        if (!roomId || typeof roomId !== 'string') {
            throw new SocketClientError(BAD_REQUEST_CODE, 'roomId is required');
        }
        if (!producerId || typeof producerId !== 'string') {
            throw new SocketClientError(BAD_REQUEST_CODE, 'producerId is required');
        }
        if (state !== 'resizing' && state !== 'ready') {
            throw new SocketClientError(BAD_REQUEST_CODE, 'state must be "resizing" or "ready"');
        }
    }

    async execute(socket, message, context) {
        const { roomId, producerId, state, reason, width, height, occurredAtMs } = message.data || {};
        const room = allRooms.get(roomId);
        if (!room || room._isTextOnly) {
            throw createScreenShareLifecycleAccessDenied();
        }
        return room.screenShareWatch.runScreenShareLifecycleOperation(producerId, async (nextSequence) => {
            await requireRoomAccess({
                userId: context.user.id,
                roomId: room._isCallRoom ? room._conversationRoomId : room._roomId,
                action: room._isCallRoom ? 'call' : 'produce',
                surface: 'screen_share_lifecycle'
            });
            const ownerPeerId = room.screenShareWatch.getScreenShareOwnerPeerId(producerId);
            if (!ownerPeerId) {
                return this.sendRefusal(socket, message, 'target-unavailable');
            }
            if (!socket?.peerId || socket.peerId !== ownerPeerId) {
                return this.sendRefusal(socket, message, 'access-denied');
            }
            const producer = room._producers?.get(producerId) || null;
            if (!producer || producer.closed) {
                return this.sendRefusal(socket, message, 'target-unavailable');
            }
            if (producer.appData?.share !== true || producer.kind !== 'video') throw new TypeError('Screen share lifecycle publication is invalid');
            const payload = {
                roomId,
                producerId,
                state,
                reason: typeof reason === 'string' ? reason : '',
                width: normalizeDimension(width),
                height: normalizeDimension(height),
                occurredAtMs: Number.isFinite(Number(occurredAtMs))
                    ? Math.max(0, Math.round(Number(occurredAtMs)))
                    : Date.now(),
                sequence: nextSequence(),
                ownerPeerId
            };
            await room.screenShareWatch.broadcastScreenShareLifecycle(producerId, payload, { ownerPeerId });
            await this.sendSuccess(socket, {
                event: 'screenShareLifecycleUpdated',
                data: payload,
                id: message.id
            });
            return payload;
        });
    }

    async handleError(socket, message, context, error) {
        logSocketHandlerError(logger, 'UpdateScreenShareLifecycleHandler error', {
            error: error.message,
            stack: error.stack,
            messageType: message?.event,
            hasUserId: Boolean(context.user?.id),
            hasSocketId: Boolean(socket?.id)
        }, error);

        await sendError(socket, {
            code: typeof error.code === 'string' && error.code ? error.code : INTERNAL_ERROR_CODE,
            message: clientSocketErrorMessage(error),
            id: message?.id
        });
    }
}

export default UpdateScreenShareLifecycleHandler;

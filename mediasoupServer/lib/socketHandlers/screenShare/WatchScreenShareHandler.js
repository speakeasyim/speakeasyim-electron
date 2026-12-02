import { SocketClientError } from '../../SocketClientError.js';
import { BAD_REQUEST_CODE, FORBIDDEN_CODE, INTERNAL_ERROR_CODE } from '../../../../shared/requestRefusalContract.mjs';
import { BaseHandler } from '../base/BaseHandler.js';
import { WatchRoomRetiredError } from '../../mediasoup/modules/RoomScreenShareWatchManager.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import Logger from '../../Logger.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { sendError } from '../../socketMessageUtils.js';
import { logAudit } from '../../auditLogger.js';
import { requireRoomAccess } from '../../conversationAccessService.js';
import { UNEXPECTED_SOCKET_ERROR_MESSAGE, logSocketHandlerError } from '../base/expectedErrors.js';
import { assertExactScreenWatchAdmissionResult, SCREEN_WATCH_REJECTION_CODES } from '../../../../shared/ghostConsumerDtoContract.mjs';
import { MEDIA_OPERATION_REFUSED_EVENT, isMediaOperationRefusal } from '../../../../shared/mediaOperationRefusalContract.mjs';

const logger = new Logger();

function badRequest(message) {
    return new SocketClientError(BAD_REQUEST_CODE, message);
}

function canonicalId(value) {
    return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

export class WatchScreenShareHandler extends BaseHandler {
    constructor({ roomResolver = (roomId) => allRooms.get(roomId), accessChecker = requireRoomAccess, auditWriter = logAudit } = {}) {
        super();
        if (typeof roomResolver !== 'function' || typeof accessChecker !== 'function' || typeof auditWriter !== 'function') {
            throw new TypeError('WatchScreenShareHandler dependencies are required');
        }
        this.roomResolver = roomResolver;
        this.accessChecker = accessChecker;
        this.auditWriter = auditWriter;
        this.requiredPermissions = [];
        this.auditLog = false;
        this.handlerName = 'WatchScreenShareHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
        this._admissionRequests = new WeakMap();
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = message.data;
        if (!data || typeof data !== 'object' || Array.isArray(data)
            || Object.keys(data).sort().join(',') !== 'producerId,roomId,rtpCapabilities,watcherDeviceId'
            || !canonicalId(message.id) || !canonicalId(data.roomId)
            || !canonicalId(data.producerId) || !canonicalId(data.watcherDeviceId)
            || !data.rtpCapabilities || typeof data.rtpCapabilities !== 'object' || Array.isArray(data.rtpCapabilities)) {
            throw badRequest('Watch requires exact room, producer, device, request and RTP capabilities');
        }
    }

    async execute(socket, message, context) {
        const { roomId, producerId, watcherDeviceId, rtpCapabilities } = message.data;
        const user = context.user;
        if (!canonicalId(message.id) || !canonicalId(roomId) || !canonicalId(producerId)
            || !canonicalId(watcherDeviceId) || !canonicalId(user?.id)) throw badRequest('Watch identity is required');
        if (socket.e2eeDeviceId !== watcherDeviceId || socket.e2eeUserId !== user.id) {
            throw new SocketClientError(FORBIDDEN_CODE, 'Watch requires its authenticated device connection');
        }
        const userDisplayName = String(user.displayName ?? '').trim();
        if (!userDisplayName) throw badRequest('Authenticated display name is required');
        this._admissionRequests.set(message, null);
        const room = this.roomResolver(roomId);
        if (!room || room._closed) throw new SocketClientError(FORBIDDEN_CODE, 'No permission to view this room');
        const watchOwner = room.screenShareWatch;
        this._admissionRequests.set(message, room);
        const accessArgs = {
            userId: user.id,
            roomId: room._isCallRoom ? room._conversationRoomId : roomId,
            action: room._isCallRoom ? 'call' : 'view',
            surface: 'screen_share_watch'
        };
        const requireCurrentAccess = async () => {
            if (this.roomResolver(roomId) !== room || room._closed) {
                throw new WatchRoomRetiredError(watchOwner);
            }
            await this.accessChecker(accessArgs);
            if (this.roomResolver(roomId) !== room || room._closed) {
                throw new WatchRoomRetiredError(watchOwner);
            }
        };
        return await watchOwner.createGhostWatchSession({
            socket, userId: user.id, userDisplayName, targetProducerId: producerId,
            watcherPeerId: socket.peerId || null, rtpCapabilities, requireCurrentAccess,
            watchRequestId: message.id,
            completeAdmission: async (result, assertCurrent) => {
                assertExactScreenWatchAdmissionResult(result);
                await assertCurrent();
                await this.logAction(socket, message, context, result);
                await assertCurrent();
                await this.sendSuccess(socket, { event: isMediaOperationRefusal(result) ? MEDIA_OPERATION_REFUSED_EVENT : 'screenShareWatchResult', id: message.id, data: result });
            }
        });
    }

    async logAction(socket, message, context, result) {
        await this.auditWriter({
            actorId: context.user.id, action: 'ws.watch_screen_share', targetType: 'screen_share',
            targetId: message.data.producerId,
            data: { roomId: result.roomId, producerId: result.producerId, ghostPeerId: result.ghostPeerId, outcome: result.outcome }
        });
    }

    async handleError(socket, message, context, error) {
        const expected = error instanceof SocketClientError
            && error.code !== INTERNAL_ERROR_CODE && SCREEN_WATCH_REJECTION_CODES.includes(error.code);
        const code = expected ? error.code : INTERNAL_ERROR_CODE;
        logSocketHandlerError(logger, 'WatchScreenShareHandler error', {
            error: error.message, stack: error.stack, messageType: message?.event, hasSocketId: Boolean(socket?.id)
        }, error, expected);
        const room = this._admissionRequests.get(message);
        const details = this._admissionRequests.has(message) ? assertExactScreenWatchAdmissionResult({
            version: 1, outcome: 'rejected', roomId: message.data.roomId, producerId: message.data.producerId,
            connectionId: socket.id, code, disposal: room ? room.screenShareWatch.admissionDisposal(socket, message.id) : 'complete'
        }) : null;
        await sendError(socket, { code, message: expected ? error.message : UNEXPECTED_SOCKET_ERROR_MESSAGE, id: message?.id, details });
    }
}

export default WatchScreenShareHandler;

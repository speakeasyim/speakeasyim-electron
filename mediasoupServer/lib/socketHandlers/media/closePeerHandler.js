import { BaseHandler } from '../base/BaseHandler.js';
import Logger from '../../Logger.js';
import { logAudit } from '../../auditLogger.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { broadcastRoomsChanged, sendError } from '../../socketMessageUtils.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { prepareRoomPostAckConvergence } from '../../roomPostAckConvergence.js';
import { assertExactPeerClosedDTO } from '../../../../shared/roomDtoContract.mjs';
import { beginMediaCleanup } from './mediaCleanupAdmission.js';
import { requireMediaRoomAccess } from './mediaRoomAccess.js';
import { assertExactSocketData } from '../roomDtoValidation.js';

const logger = new Logger();

export default class ClosePeerHandler extends BaseHandler {
    constructor({ accessChecker = requireMediaRoomAccess, auditWriter = logAudit } = {}) {
        super();
        if (typeof accessChecker !== 'function' || typeof auditWriter !== 'function') throw new TypeError('Peer close requires access and audit functions');
        this.accessChecker = accessChecker;
        this.auditWriter = auditWriter;
        this.handlerName = 'ClosePeerHandler';
        this.requiredPermissions = [];
        this.requireAuth = true;
        this.auditLog = false;
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
    }

    getMetadata() {
        return {
            event: 'closePeer',
            category: 'media',
            description: 'Close own peer connection',
            requiresAuth: true,
            requiredPermissions: [],
            rateLimitPolicyId: this.rateLimitPolicyId
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const { roomId } = assertExactSocketData(message, 'closePeer', ['roomId']);
        if (typeof roomId !== 'string' || !roomId || roomId.trim() !== roomId || roomId.length > 256) {
            throw new Error('roomId is required');
        }
    }

    async execute(socket, message, context) {
        const roomId = message.data.roomId;
        const peerId = socket.peerId;
        const user = socket.user;
        const messageId = message.id;

        try {
            if (!peerId) {
                const error = new Error('Authenticated peer is required');
                error.code = 'BAD_REQUEST';
                throw error;
            }

            const room = allRooms.get(roomId);
            const isMediaRoom = Boolean(room) && room._isTextOnly !== true;

            if (!context.mediaCleanup && (!isMediaRoom || !room._peers.has(peerId))) {
                if (isMediaRoom) await room.joinPeerRetirement(peerId);
                await this.sendSuccess(socket, {
                    event: 'peerClosed',
                    message: 'Peer already retired',
                    data: assertExactPeerClosedDTO({ roomId, peerId, reason: 'already-retired' }),
                    id: messageId
                });
                return;
            }

            let cleanup = context.mediaCleanup;
            if (!cleanup) {
                const peer = room._peers.get(peerId);
                await this.accessChecker({ room, roomId, userId: context.user.id, action: 'view', surface: 'media_close_peer' });
                if (room._peers.get(peerId) !== peer) {
                    await room.joinPeerRetirement(peerId);
                    await this.sendSuccess(socket, { event: 'peerClosed', message: 'Peer already retired',
                        data: assertExactPeerClosedDTO({ roomId, peerId, reason: 'already-retired' }), id: messageId });
                    return;
                }
                cleanup = beginMediaCleanup({ room, peerId, resource: peer, event: message.event, data: message.data });
            }
            await cleanup.retirement;

            // Log audit trail
            if (cleanup.first) await this.auditWriter({
                actorId: user?.id || 'unknown',
                action: 'ws.leave_room',
                targetType: 'peer',
                targetId: peerId,
                data: { roomId: roomId, selfClose: true }
            });

            logger.info('Peer left', {
                hasUserId: Boolean(user?.id),
                hasRoomId: Boolean(roomId),
                hasPeerId: Boolean(peerId),
                selfClose: true
            });

            const schedulePostAck = cleanup.first && !room._isCallRoom
                ? prepareRoomPostAckConvergence({
                    operation: 'room-leave',
                    roomId,
                    tasks: [() => broadcastRoomsChanged({})]
                })
                : null;
            // Send success response with message id to resolve callback
            await this.sendSuccess(socket, {
                event: 'peerClosed',
                message: 'Left room',
                data: assertExactPeerClosedDTO({ roomId, peerId, reason: 'peer-left' }),
                id: messageId
            });
            if (schedulePostAck) {
                schedulePostAck();
            }

        } catch (error) {
            throw error;
        }
    }

    async handleError(socket, message, context, error) {
        logger.error('ClosePeerHandler error:', {
            error: error.message,
            code: error.code || 'HANDLER_ERROR',
            hasPeerId: Boolean(socket?.peerId),
            hasRoomId: Boolean(message?.data?.roomId),
            hasUserId: Boolean(context?.user?.id)
        });
        await sendError(socket, {
            code: error.code || 'HANDLER_ERROR',
            message: error.message,
            id: message?.id
        });
    }
}

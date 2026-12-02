import { SocketClientError } from '../../SocketClientError.js';
import { BaseHandler } from '../base/BaseHandler.js';
import Logger from '../../Logger.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { retainedResourceRooms } from '../../mediasoup/roomManager.js';
import { requireMediaRoomAccess } from './mediaRoomAccess.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { beginMediaCleanup } from './mediaCleanupAdmission.js';

const logger = new Logger();

export class CloseWebRtcTransportHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'CloseWebRtcTransportHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
        this.requireAuth = true;
        this.auditLog = false;
        this.requiredPermissions = [];
    }

    getMetadata() {
        return {
            event: 'closeWebRtcTransport',
            category: 'media',
            description: 'Close a WebRTC transport owned by the requesting peer',
            requiresAuth: true,
            requiredPermissions: [],
            rateLimitPolicyId: this.rateLimitPolicyId
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);

        const { transportId } = assertExactSocketData(message, 'closeWebRtcTransport', ['transportId']);
        if (typeof transportId !== 'string' || !transportId || transportId.trim() !== transportId || transportId.length > 256) {
            throw new SocketClientError('BAD_REQUEST', 'transportId must be a canonical identifier');
        }
    }

    async execute(socket, message, context) {
        const { transportId } = message.data;
        const peerId = socket.peerId;
        const messageId = message.id;

        let cleanup = context.mediaCleanup;
        let room = cleanup?.room ?? null;
        if (!cleanup && peerId) {
            for (const candidateRoom of retainedResourceRooms) {
                if (candidateRoom.hasRetainedTransport(peerId, transportId)) {
                    room = candidateRoom;
                    break;
                }
            }
        }

        if (!room) {
            logger.debug('closeWebRtcTransport for an already-released transport', {
                hasPeerId: Boolean(peerId),
                hasTransportId: Boolean(transportId)
            });

            await this.sendSuccess(socket, {
                event: 'webRtcTransportClosed',
                data: { roomId: null, transportId },
                id: messageId
            });

            return { transportId, idempotent: true };
        }

        if (!cleanup) {
            await requireMediaRoomAccess({ room, userId: context.user.id, roomId: room._roomId, action: 'view', surface: 'media_close_webrtc_transport' });
            const retained = room._transportManager._retainedTransports.get(transportId);
            if (retained.error) throw retained.error;
            cleanup = retained.retirement ? { retirement: retained.retirement, first: false }
                : beginMediaCleanup({ room, resource: retained.transport, peerId, event: message.event, data: message.data });
        }
        await cleanup.retirement;

        logger.info('WebRTC transport closed by owning peer', {
            hasUserId: Boolean(socket.user?.id),
            hasRoomId: Boolean(room._roomId),
            hasPeerId: Boolean(peerId),
            hasTransportId: Boolean(transportId)
        });

        await this.sendSuccess(socket, {
            event: 'webRtcTransportClosed',
            data: { roomId: room._roomId, transportId },
            id: messageId
        });

        return { transportId };
    }
}

export default CloseWebRtcTransportHandler;

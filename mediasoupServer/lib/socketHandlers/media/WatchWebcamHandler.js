import { BaseHandler } from '../base/BaseHandler.js';
import Logger from '../../Logger.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { logAudit } from '../../auditLogger.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { requireMediaRoomAccess } from './mediaRoomAccess.js';

const logger = new Logger();

function requireIdentifier(value, label) {
    if (typeof value !== 'string' || value.trim() === '' || value.length > 256) {
        throw new Error(`${label} must be a non-empty string no longer than 256 characters`);
    }
    return value;
}

export default class WatchWebcamHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'WatchWebcamHandler';
        this.requireAuth = true;
        this.requiredPermissions = [];
        this.auditLog = false;
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
    }

    getMetadata() {
        return {
            event: 'watchWebcam',
            category: 'media',
            description: 'Create an explicit consumer for a webcam producer',
            requiresAuth: true,
            requiredPermissions: ['room.view'],
            rateLimitPolicyId: this.rateLimitPolicyId
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = assertExactSocketData(message, 'watchWebcam', ['roomId', 'producerId']);
        requireIdentifier(data.roomId, 'roomId');
        requireIdentifier(data.producerId, 'producerId');
    }

    async execute(socket, message, context) {
        const user = context.user;
        const { roomId, producerId } = message.data;
        const room = allRooms.get(roomId);
        if (!room) {
            throw new Error('Room not found');
        }
        if (!socket.peerId) {
            throw new Error('Authenticated peer is required');
        }

        await requireMediaRoomAccess({
            userId: user.id,
            room,
            roomId,
            action: 'view',
            surface: 'webcam_watch'
        });

        const createdConsumers = await room.watchWebcamProducer(socket.peerId, producerId);
        if (!Array.isArray(createdConsumers) || createdConsumers.length === 0) {
            throw new Error('Failed to create webcam consumer');
        }

        await this.sendSuccess(socket, {
            event: 'webcamWatched',
            data: {
                roomId,
                producerId
            },
            id: message.id
        });

        await logAudit({
            actorId: user.id,
            action: 'ws.watch_webcam',
            targetType: 'producer',
            targetId: producerId,
            data: {
                roomId,
                peerId: socket.peerId
            }
        });

        logger.info('Webcam watch consumer created', {
            hasUserId: Boolean(user?.id),
            hasRoomId: Boolean(roomId),
            hasProducerId: Boolean(producerId)
        });

        return { roomId, producerId };
    }
}

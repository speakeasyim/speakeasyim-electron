import { SocketClientError } from '../../SocketClientError.js';
import { BaseHandler } from '../base/BaseHandler.js';
import Logger from '../../Logger.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { requireMediaRoomAccess } from './mediaRoomAccess.js';
import { sendMediaOperationRefusal } from './mediaOperationRefusal.js';

const logger = new Logger();

function requireIdentifier(value, label) {
    if (typeof value !== 'string' || value.trim() === '' || value.length > 256) {
        throw new Error(`${label} must be a non-empty string no longer than 256 characters`);
    }
    return value;
}

function createNotFound(message) {
    return new SocketClientError('NOT_FOUND', message);
}

export default class RequestConsumerKeyFrameHandler extends BaseHandler {
    constructor({ accessChecker = requireMediaRoomAccess } = {}) {
        super();
        if (typeof accessChecker !== 'function') throw new TypeError('RequestConsumerKeyFrameHandler requires accessChecker');
        this.accessChecker = accessChecker;
        this.handlerName = 'RequestConsumerKeyFrameHandler';
        this.requireAuth = true;
        this.requiredPermissions = [];
        this.auditLog = false;
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
    }

    getMetadata() {
        return {
            event: 'requestConsumerKeyFrame',
            category: 'media',
            description: 'Request a keyframe for an owned consumer',
            requiresAuth: true,
            requiredPermissions: ['room.view'],
            rateLimitPolicyId: this.rateLimitPolicyId
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = assertExactSocketData(message, 'requestConsumerKeyFrame', ['roomId', 'consumerId']);
        requireIdentifier(data.roomId, 'roomId');
        requireIdentifier(data.consumerId, 'consumerId');
    }

    async execute(socket, message, context) {
        const { roomId, consumerId } = message.data;
        const room = allRooms.get(roomId);
        if (!room) {
            throw createNotFound(`Room "${roomId}" not found`);
        }
        let peerId = null;
        const ownPeer = typeof socket.peerId === 'string' ? room._peers.get(socket.peerId) : null;
        if (ownPeer?.data?.consumers?.has(consumerId)) {
            peerId = socket.peerId;
        } else {
            peerId = room.screenShareWatch.getGhostPeerByConsumerId(socket, consumerId)?.id || null;
        }
        if (!peerId) {
            throw createNotFound(`Consumer "${consumerId}" not found for requesting socket in room "${roomId}"`);
        }

        await this.accessChecker({
            room,
            userId: context.user.id,
            roomId,
            action: 'view',
            surface: 'media_request_consumer_key_frame'
        });
        const outcome = await room.requestConsumerKeyFrame(peerId, consumerId);
        if (outcome?.outcome === 'refused') return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        logger.debug('Consumer keyframe requested', { roomId, peerId, consumerId });
        await this.sendSuccess(socket, {
            event: 'consumerKeyFrameRequested',
            data: { roomId, consumerId },
            id: message.id
        });
        return { consumerId };
    }
}

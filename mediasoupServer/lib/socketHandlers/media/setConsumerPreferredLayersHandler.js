import { SocketClientError } from '../../SocketClientError.js';
import { BaseHandler } from '../base/BaseHandler.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { requireMediaRoomAccess } from './mediaRoomAccess.js';
import { sendMediaOperationRefusal } from './mediaOperationRefusal.js';

function requireIdentifier(value, label) {
    if (typeof value !== 'string' || value.trim() === '' || value.length > 256) {
        throw new Error(`${label} must be a non-empty string no longer than 256 characters`);
    }
    return value;
}

function requireLayer(value, label) {
    if (!Number.isSafeInteger(value) || value < 0 || value > 2) {
        throw new Error(`${label} must be an integer from 0 through 2`);
    }
    return value;
}

function createNotFound(message) {
    return new SocketClientError('NOT_FOUND', message);
}

export default class SetConsumerPreferredLayersHandler extends BaseHandler {
    constructor({ accessChecker = requireMediaRoomAccess } = {}) {
        super();
        if (typeof accessChecker !== 'function') {
            throw new TypeError('SetConsumerPreferredLayersHandler requires accessChecker');
        }
        this.accessChecker = accessChecker;
        this.handlerName = 'SetConsumerPreferredLayersHandler';
        this.requireAuth = true;
        this.requiredPermissions = [];
        this.auditLog = false;
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
    }

    getMetadata() {
        return {
            event: 'setConsumerPreferredLayers',
            category: 'media',
            description: 'Set preferred layers for an owned ghost consumer',
            requiresAuth: true,
            requiredPermissions: ['room.view'],
            rateLimitPolicyId: this.rateLimitPolicyId
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = assertExactSocketData(message, 'setConsumerPreferredLayers', [
            'roomId',
            'ghostPeerId',
            'consumerId',
            'spatialLayer',
            'temporalLayer'
        ]);
        requireIdentifier(data.roomId, 'roomId');
        requireIdentifier(data.ghostPeerId, 'ghostPeerId');
        requireIdentifier(data.consumerId, 'consumerId');
        requireLayer(data.spatialLayer, 'spatialLayer');
        requireLayer(data.temporalLayer, 'temporalLayer');
    }

    async execute(socket, message, context) {
        const { roomId, ghostPeerId, consumerId, spatialLayer, temporalLayer } = message.data;
        const room = allRooms.get(roomId);
        if (!room) {
            throw createNotFound(`Room "${roomId}" not found`);
        }
        const ghostPeer = room.screenShareWatch.getGhostPeerById(socket, ghostPeerId);
        const peer = ghostPeer ? room._peers.get(ghostPeer.id) : null;
        const consumer = peer?.data?.consumers?.get(consumerId);
        if (!ghostPeer || !peer || !consumer || room._consumers.get(consumerId) !== consumer) {
            throw createNotFound(`Ghost consumer "${consumerId}" not found in room "${roomId}"`);
        }

        await this.accessChecker({
            room,
            userId: context.user.id,
            roomId,
            action: 'view',
            surface: 'media_set_consumer_preferred_layers'
        });
        const target = room._mediaConsumer.resolveConsumerTarget(ghostPeer.id, consumerId);
        if (target.outcome === 'refused') return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        const selection = await ghostPeer.applyGhostConsumerLayers(
            consumerId,
            { spatialLayer, temporalLayer },
            () => room.setConsumerPreferredLayers(
                ghostPeer.id,
                consumerId,
                spatialLayer,
                temporalLayer
            )
        );
        if (selection?.outcome === 'refused') {
            return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        }
        const result = { consumerId, spatialLayer, temporalLayer };
        await this.sendSuccess(socket, {
            event: 'consumerPreferredLayersSet',
            data: result,
            id: message.id
        });
        return result;
    }
}

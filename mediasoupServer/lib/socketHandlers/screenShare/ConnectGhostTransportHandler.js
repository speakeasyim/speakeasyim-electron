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

export class ConnectGhostTransportHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'ConnectGhostTransportHandler';
        this.requiredPermissions = [];
        this.auditLog = true;
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = assertExactSocketData(message, GHOST_WATCH_OPERATIONS.connect.request,
            ['roomId', 'ghostPeerId', 'targetProducerId', 'transportId', 'dtlsParameters']);
        for (const key of ['roomId', 'ghostPeerId', 'targetProducerId', 'transportId']) requireIdentifier(data[key], key);
        if (!data.dtlsParameters || typeof data.dtlsParameters !== 'object' || Array.isArray(data.dtlsParameters)) {
            throw new SocketClientError('BAD_REQUEST', 'dtlsParameters must be an object');
        }
    }

    async execute(socket, message, context) {
        const { roomId, ghostPeerId, targetProducerId, transportId, dtlsParameters } = message.data;
        const room = allRooms.get(roomId);
        let outcome = 'retired';
        if (room && !room._closed) {
            await requireMediaRoomAccess({ room, userId: context.user.id, roomId, action: 'view', surface: 'media_transport' });
            outcome = await room.screenShareWatch.connectGhostTransport(socket, { ghostPeerId, targetProducerId, transportId, dtlsParameters });
        }
        const identity = { roomId, ghostPeerId, targetProducerId, transportId };
        if (outcome !== GHOST_WATCH_OPERATIONS.connect.completed) return this.sendRefusal(socket, message, outcome === 'retired' ? 'target-unavailable' : outcome);
        const result = createGhostWatchOperationResult('connect', identity, outcome);
        await this.sendSuccess(socket, { event: GHOST_WATCH_OPERATIONS.connect.response, id: message.id, data: result });
        return result;
    }

    async logAction(socket, message, context, result) {
        await logAudit({
            actorId: context.user.id, action: 'ws.connect_transport', targetType: 'transport', targetId: result.transportId,
            data: { roomId: result.roomId, peerId: result.ghostPeerId, outcome: result.outcome }
        });
    }
}

export default ConnectGhostTransportHandler;

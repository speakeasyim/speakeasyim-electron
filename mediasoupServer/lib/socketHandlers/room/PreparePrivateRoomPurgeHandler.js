import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { preparePrivateRoomPurge } from '../../privateRoomMembership/roomPurge.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import {
    PREPARE_PRIVATE_ROOM_PURGE_REQUEST_FIELDS,
    assertPreparePrivateRoomPurgeRequest,
    assertPrivateRoomPurgePreparedDTO
} from '../../../../shared/roomDtoContract.mjs';

function normalizeRequiredText(value, label) {
    const normalized = (value ?? '');
    if (!normalized) {
        throw new Error(`${label} is required`);
    }
    return normalized;
}

export class PreparePrivateRoomPurgeHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'PreparePrivateRoomPurgeHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_ROOM_CONTROL;
        this.requiredPermissions = [];
        this.requireAuth = true;
        this.auditLog = false;
    }

    getMetadata() {
        return {
            event: 'preparePrivateRoomPurge',
            category: 'room',
            description: 'Prepare a short-lived destructive private-room purge confirmation',
            requiresAuth: true
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = assertExactSocketData(
            message,
            'preparePrivateRoomPurge',
            PREPARE_PRIVATE_ROOM_PURGE_REQUEST_FIELDS
        );
        assertPreparePrivateRoomPurgeRequest(data, 'preparePrivateRoomPurge data');
    }

    async execute(socket, message, context) {
        const actorUserId = normalizeRequiredText(context.user?.id, 'authenticated user id');
        const roomId = normalizeRequiredText(message.data.roomId, 'preparePrivateRoomPurge data.roomId');
        const actorDeviceId = normalizeRequiredText(socket.e2eeDeviceId, 'bound E2EE device id');
        const data = assertPrivateRoomPurgePreparedDTO(await preparePrivateRoomPurge({
            roomId,
            actorUserId,
            actorDeviceId
        }));
        if (data.roomId !== roomId) {
            throw new Error('PrivateRoomPurgePreparedDTO.roomId must match requested room');
        }

        await this.sendSuccess(socket, {
            event: 'privateRoomPurgePrepared',
            data,
            id: message.id
        });

        return data;
    }
}

export default PreparePrivateRoomPurgeHandler;

import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { confirmPrivateRoomPurge } from '../../privateRoomMembership/roomPurge.js';
import { broadcastRoomsChanged } from '../../socketMessageUtils.js';
import {
    closePurgedRoomRuntime,
    detachPurgedRoomRuntime
} from '../../roomLifecycleService.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import Logger from '../../Logger.js';
import {
    CONFIRM_PRIVATE_ROOM_PURGE_REQUEST_FIELDS,
    assertConfirmPrivateRoomPurgeRequest,
    assertPrivateRoomPurgedDTO
} from '../../../../shared/roomDtoContract.mjs';

const logger = new Logger();

function normalizeRequiredText(value, label) {
    const normalized = (value ?? '');
    if (!normalized) {
        throw new Error(`${label} is required`);
    }
    return normalized;
}

export class ConfirmPrivateRoomPurgeHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'ConfirmPrivateRoomPurgeHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_ROOM_CONTROL;
        this.requiredPermissions = [];
        this.requireAuth = true;
        this.auditLog = false;
    }

    getMetadata() {
        return {
            event: 'confirmPrivateRoomPurge',
            category: 'room',
            description: 'Execute an explicitly confirmed destructive purge for a zero-crypto private room',
            requiresAuth: true
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = assertExactSocketData(
            message,
            'confirmPrivateRoomPurge',
            CONFIRM_PRIVATE_ROOM_PURGE_REQUEST_FIELDS
        );
        assertConfirmPrivateRoomPurgeRequest(data, 'confirmPrivateRoomPurge data');
    }

    async execute(socket, message, context) {
        const actorUserId = normalizeRequiredText(context.user?.id, 'authenticated user id');
        const roomId = normalizeRequiredText(message.data.roomId, 'confirmPrivateRoomPurge data.roomId');
        const purgeOperationId = normalizeRequiredText(
            message.data.purgeOperationId,
            'confirmPrivateRoomPurge data.purgeOperationId'
        );
        const actorDeviceId = normalizeRequiredText(socket.e2eeDeviceId, 'bound E2EE device id');

        const purgeResult = await confirmPrivateRoomPurge({
            roomId,
            purgeOperationId,
            actorUserId,
            actorDeviceId,
            proof: message.data.proof
        });
        const data = assertPrivateRoomPurgedDTO(purgeResult);
        if (data.roomId !== roomId) {
            throw new Error('PrivateRoomPurgedDTO.roomId must match requested room');
        }
        const detached = detachPurgedRoomRuntime(roomId);
        await this.sendSuccess(socket, {
            event: 'privateRoomPurged',
            data,
            id: message.id
        });
        setImmediate(async () => {
            const outcomes = await Promise.allSettled([
                closePurgedRoomRuntime(detached),
                broadcastRoomsChanged({})
            ]);
            const failures = outcomes
                .filter((outcome) => outcome.status === 'rejected')
                .map((outcome) => outcome.reason);
            if (failures.length > 0) {
                const error = new AggregateError(failures, 'Private room purge convergence failed after ACK');
                logger.error(error.message, {
                    roomId,
                    failureCount: failures.length,
                    errors: failures.map((failure) => String(failure?.message || failure))
                });
            }
        });

        return data;
    }
}

export default ConfirmPrivateRoomPurgeHandler;

import { CONVERSATION_ACCESS_DENIED_CODE } from '../../../../shared/e2eeDeliveryContract.mjs';
import { conversationAccessDenial } from '../../../lib/conversationAccessDenial.js';
// Shared room-access guards for /api route modules: MLS access-mutation
// 409 mapping and the conversation-access precondition wrapper.
import {
    requireRoomAccess,
    requireRoomDeletionAccess,
    requireRoomRoleAssignmentAccess,
    requireRoomRemovalAccess
} from '../../../lib/conversationAccessService.js';
import { E2EE_ROOM_MLS_ACCESS_MUTATION_BLOCKED_CODE } from '../../../lib/e2eeRoomMutationGuards.js';

export function sendRoomMlsAccessMutationBlocked(reply, err) {
    if (err?.code === CONVERSATION_ACCESS_DENIED_CODE) {
        sendConversationAccessDenied(reply, err);
        return true;
    }
    if (err?.code === 'ADMIN_ACCESS_IMPACT_CHANGED') {
        reply.code(409).send({ code: err.code, error: 'Who loses access changed; review again', preview: err.preview });
        return true;
    }
    if (err?.code === 'ROOM_POLICY_REMOVES_ACTOR_MANAGEMENT') {
        reply.code(409).send({ code: err.code, error: err.message });
        return true;
    }
    if (err?.code === 'E2EE_AUTHORITY_TRANSITION_CONFLICT') {
        reply.code(409).send({
            error: 'Room authority transition conflicts with this mutation',
            code: err.code,
            ...(err.details === undefined ? {} : { details: err.details })
        });
        return true;
    }
    if (err?.code !== E2EE_ROOM_MLS_ACCESS_MUTATION_BLOCKED_CODE) {
        return false;
    }
    reply.code(409).send({
        error: 'Room conversation MLS access mutation blocked',
        code: E2EE_ROOM_MLS_ACCESS_MUTATION_BLOCKED_CODE,
        roomId: err.roomId || null,
        userId: err.userId || null,
        deviceId: err.deviceId || null
    });
    return true;
}

export async function requireApiRoomAccess(reply, options) {
    try {
        await requireRoomAccess(options);
        return true;
    } catch (err) {
        if (err?.code === CONVERSATION_ACCESS_DENIED_CODE) {
            sendConversationAccessDenied(reply, err);
            return false;
        }
        throw err;
    }
}

export async function requireApiRoomRoleAssignmentAccess(reply, options) {
    try {
        await requireRoomRoleAssignmentAccess(options);
        return true;
    } catch (err) {
        if (err?.code === CONVERSATION_ACCESS_DENIED_CODE) {
            sendConversationAccessDenied(reply, err);
            return false;
        }
        throw err;
    }
}

export async function requireApiRoomRemovalAccess(reply, options) {
    try {
        await requireRoomRemovalAccess(options);
        return true;
    } catch (err) {
        if (err?.code === CONVERSATION_ACCESS_DENIED_CODE) {
            sendConversationAccessDenied(reply, err);
            return false;
        }
        throw err;
    }
}

export async function requireApiRoomDeletionAccess(reply, options) {
    try {
        await requireRoomDeletionAccess(options);
        return true;
    } catch (err) {
        if (err?.code === CONVERSATION_ACCESS_DENIED_CODE) {
            sendConversationAccessDenied(reply, err);
            return false;
        }
        throw err;
    }
}

export function sendConversationAccessDenied(reply, error) {
    const { reason, message } = conversationAccessDenial(error);
    reply.code(403).send({ code: CONVERSATION_ACCESS_DENIED_CODE, reason,
        error: message });
}

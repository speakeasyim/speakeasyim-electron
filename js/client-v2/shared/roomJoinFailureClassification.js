import { isExpectedPreconditionError } from './preconditionErrorCodes.js';

const ROOM_MLS_LOCAL_STATE_LOST_CODE = 'E2EE_CONVERSATION_LOCAL_STATE_LOST';
const ROOM_JOIN_AUTHORITY_REJECTED_CODE = 'E2EE_ROOM_JOIN_AUTHORITY_REJECTED';
const AUTHORITY_REJECTED_MESSAGE_PATTERN = /room identity authority rejected member credential/;
const MAX_ERROR_WALK_NODES = 32;

function walkErrorGraph(error, visit) {
    const seen = new Set();
    const queue = [error];
    while (queue.length > 0 && seen.size < MAX_ERROR_WALK_NODES) {
        const current = queue.shift();
        if (!current || typeof current !== 'object' || seen.has(current)) {
            continue;
        }
        seen.add(current);
        const result = visit(current);
        if (result) {
            return result;
        }
        if (current.cause) {
            queue.push(current.cause);
        }
        if (Array.isArray(current.errors)) {
            queue.push(...current.errors);
        }
    }
    return null;
}

export function findRoomJoinMlsFailureCode(error) {
    return walkErrorGraph(error, (current) => {
        const code = String(current.code ?? '').trim();
        if (code === ROOM_MLS_LOCAL_STATE_LOST_CODE) {
            return ROOM_MLS_LOCAL_STATE_LOST_CODE;
        }
        if (AUTHORITY_REJECTED_MESSAGE_PATTERN.test(String(current.message || ''))) {
            return ROOM_JOIN_AUTHORITY_REJECTED_CODE;
        }
        return null;
    });
}

export function isRoomJoinLocalStateLost(error) {
    return findRoomJoinMlsFailureCode(error) === ROOM_MLS_LOCAL_STATE_LOST_CODE;
}

export function isExpectedRoomJoinFailure(error) {
    return isExpectedPreconditionError(error) || findRoomJoinMlsFailureCode(error) !== null;
}

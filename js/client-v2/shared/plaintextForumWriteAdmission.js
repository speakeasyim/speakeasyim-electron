import { FORUM_TARGET_UNAVAILABLE_CODE, ROOM_CLASSIFICATION_REFUSED_CODE } from './preconditionErrorCodes.js';
import { resolveForumWriteRoomId } from '../core/appStore/forumReducer.js';

export const FORUM_OPERATION_RETIRED_CODE = 'CLIENT_V2_SOCKET_CONNECTION_STALE';
export const ROOM_CLASSIFICATION_UNAVAILABLE_CODE = 'ROOM_CLASSIFICATION_UNAVAILABLE';

const responseAuthorities = new WeakMap();

export function forumResponseAuthority(reply) {
    return responseAuthorities.get(reply);
}

export function bindForumResponseAuthority(reply, authority) {
    if (reply !== null && typeof reply === 'object') responseAuthorities.set(reply, authority);
    return reply;
}

export async function runPlaintextForumOperation({ target, state, getRoomClassificationPins, emit, posting = true, authority = {} }) {
    const resolvedRoomId = target === null ? null : resolveForumWriteRoomId(state.forums, target);
    const roomId = target === null ? null : target.roomId;
    authority.roomId = roomId;
    const pinOf = await getRoomClassificationPins(authority);
    const decision = pinOf(roomId);
    const paused = decision?.code === ROOM_CLASSIFICATION_UNAVAILABLE_CODE;
    if (decision?.outcome === 'refused' && (posting || !paused)) return decision;
    if (decision !== null && !paused) return Object.freeze({ outcome: 'refused', code: ROOM_CLASSIFICATION_REFUSED_CODE, roomId });
    if (target !== null && resolvedRoomId === null) return Object.freeze({ outcome: 'refused', code: FORUM_TARGET_UNAVAILABLE_CODE, roomId });
    let result;
    try { result = await emit(authority); }
    catch (error) {
        if (!authority.connectionLease?.isCancellation(error)) throw error;
        return Object.freeze({ outcome: 'refused', code: FORUM_OPERATION_RETIRED_CODE, roomId });
    }
    if (result && typeof result === 'object') responseAuthorities.set(result, authority);
    return result;
}

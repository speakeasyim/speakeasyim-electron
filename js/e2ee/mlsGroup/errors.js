import { markExpectedPrecondition } from '../../client-v2/shared/preconditionErrorCodes.js';

export const ROOM_MLS_NOT_READY_CODE = 'E2EE_ROOM_MLS_NOT_READY';

export const ROOM_HISTORY_ROOT_UNVERIFIABLE_CODE = 'room_history_root_unverifiable';

export const ROOM_MLS_LOCAL_STATE_LOST_CODE = 'E2EE_CONVERSATION_LOCAL_STATE_LOST';
export const ROOM_MLS_OPERATION_STALE_CODE = 'E2EE_ROOM_MLS_OPERATION_STALE';
export const ROOM_MLS_RESET_REQUIRED_CODE = 'E2EE_CONVERSATION_RESET_REQUIRED';
export const ROOM_MLS_KEY_CHANGE_NOTICE_EVENT_KIND = 'device_notice';
export const ROOM_MLS_KEY_CHANGE_NOTICE_REASON = 'key-change-security-notice-required-before-rejoin';

export const ROOM_MLS_MAILBOX_TARGETS_EMPTY_CODE = 'E2EE_MAILBOX_TARGETS_EMPTY';
export const ROOM_MLS_UNAUTHORIZED_ADMISSION_CODE = 'E2EE_ROOM_MLS_UNAUTHORIZED_ADMISSION';

const TRUSTED_ROOT_PIN_STALE_OUTCOMES = new WeakSet();

export function createTrustedRootPinStaleOutcome(cause) {
    const outcome = new Error('Encrypted identity trust changed; try again', { cause });
    outcome.code = 'E2EE_TRUSTED_ROOT_PIN_STALE';
    TRUSTED_ROOT_PIN_STALE_OUTCOMES.add(outcome);
    return outcome;
}

export function isTrustedRootPinStaleOutcome(outcome) {
    return TRUSTED_ROOT_PIN_STALE_OUTCOMES.has(outcome);
}

export function createRoomMlsError(message) {
    const error = new Error(`[MLSGroupManager] ${message}`);
    error.code = ROOM_MLS_NOT_READY_CODE;
    return error;
}

export function createRoomMlsContextError(message, cause) {
    const error = new Error(message, { cause });
    if (typeof cause?.code === 'string' && cause.code) error.code = cause.code;
    if (cause?.details !== undefined && cause.details !== null) error.details = cause.details;
    if (isTrustedRootPinStaleOutcome(cause)) TRUSTED_ROOT_PIN_STALE_OUTCOMES.add(error);
    return error;
}

export function createRoomMlsOperationStaleError({ roomId, reason = 'operation lease invalidated', cause } = {}) {
    const normalizedRoomId = typeof roomId === 'string' && roomId ? roomId : '(unknown)';
    const error = new Error(
        `[MLSGroupManager] stale room MLS operation rejected for roomId=${normalizedRoomId}: ${reason}`, { cause }
    );
    error.code = ROOM_MLS_OPERATION_STALE_CODE;
    error.roomId = normalizedRoomId;
    error.reason = reason;
    return markExpectedPrecondition(error);
}

export function createLocalRoomMlsStateLostError({ roomId, mlsGroupId, reason }) {
    const error = new Error(
        `[MLSGroupManager] local room MLS state is lost for roomId=${roomId} mlsGroupId=${mlsGroupId} reason=${reason}; ${ROOM_MLS_KEY_CHANGE_NOTICE_REASON}`
    );
    error.code = ROOM_MLS_LOCAL_STATE_LOST_CODE;
    error.roomId = roomId;
    error.mlsGroupId = mlsGroupId;
    error.reason = reason;
    error.requiredSecurityNotice = Object.freeze({
        eventKind: ROOM_MLS_KEY_CHANGE_NOTICE_EVENT_KIND,
        reason: ROOM_MLS_KEY_CHANGE_NOTICE_REASON
    });
    return error;
}

export function createRoomMlsResetRequiredError({ roomId, mlsGroupId, reason }) {
    const error = new Error(
        `[MLSGroupManager] room/device MLS reset is required for roomId=${roomId} mlsGroupId=${mlsGroupId} reason=${reason}`
    );
    error.code = ROOM_MLS_RESET_REQUIRED_CODE;
    error.roomId = roomId;
    error.mlsGroupId = mlsGroupId;
    error.reason = reason;
    return error;
}

// a room conversation commit admitted a device other than the committer.
// Every legitimate admission is an external join in which the committer adds its
// own leaf, so a third-party add is unauthorized regardless of what its AAD says.
export function createRoomMlsUnauthorizedAdmissionError({ roomId, mlsGroupId, addedDeviceIds, committerDeviceId }) {
    const error = new Error(
        `[MLSGroupManager] room MLS commit admitted devices the committer is not authorized to add ` +
        `roomId=${roomId} mlsGroupId=${mlsGroupId} committerDeviceId=${committerDeviceId} ` +
        `addedDeviceIds=${addedDeviceIds.join(',')}`
    );
    error.code = ROOM_MLS_UNAUTHORIZED_ADMISSION_CODE;
    error.roomId = roomId;
    error.mlsGroupId = mlsGroupId;
    return error;
}

export function createRoomMlsEnrollmentParkedError({ roomId, mlsGroupId, parkedAt }) {
    const error = new Error(
        `[MLSGroupManager] room MLS external join is parked for roomId=${roomId} mlsGroupId=${mlsGroupId}: ` +
        `the room has no reachable member devices (parked at ${parkedAt}); ` +
        // the park is session-scoped, so eligibility changes the tuple
        // cannot see (device trust, room access grants) clear it on restart.
        'a membership, device, or room-access change clears the park on the next session'
    );
    error.code = ROOM_MLS_MAILBOX_TARGETS_EMPTY_CODE;
    error.roomId = roomId;
    error.mlsGroupId = mlsGroupId;
    error.parkedAt = parkedAt;
    return error;
}

export function createExternalJoinDiscardAggregateError({ roomId, commitError, discardError }) {
    const error = new AggregateError(
        [commitError, discardError],
        `[MLSGroupManager] external join commit failed and pending-state discard also failed for roomId=${roomId}`
    );
    error.code = 'ROOM_MLS_EXTERNAL_JOIN_COMMIT_AND_DISCARD_FAILED';
    error.roomId = roomId;
    error.cause = commitError;
    return error;
}

export function isLocalRoomMlsStateLostError(error) {
    let current = error;
    while (current) {
        if (current?.code === 'group_state_missing') {
            return true;
        }
        current = current.cause;
    }
    return false;
}

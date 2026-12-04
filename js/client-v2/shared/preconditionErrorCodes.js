import { RATE_LIMIT_EXCEEDED_CODE, rateLimitRetryAfterMs } from '../../../shared/rateLimitContract.mjs';
import { MLS_SENDER_GENERATION_BUDGET_REACHED, MLS_SENDER_REMOVED_CODE } from '../../e2ee/conversationCrypto/contracts.js';
import { MLS_SENDER_MISMATCH_CODE } from '../../e2ee/conversationCrypto/errors.js';
import { UNSUPPORTED_REQUEST_CODE } from '../../../shared/requestRefusalContract.mjs';
import { WATCH_CLEANUP_FAILED_CODE } from '../../../shared/ghostConsumerDtoContract.mjs';
import { UPLOAD_CHUNK_REFUSAL_CODES } from '../../../shared/roomUploadChunkContract.mjs';
import { ROOM_CHAT_REFUSAL_CODES } from '../../../shared/chatDtoContract.mjs';
import { UNRESOLVABLE_COMMIT_CODES, ATTACHMENT_UPLOAD_REFUSAL_CODES, TERMINAL_MUTATION_REFUSAL_CODES } from '../../../shared/e2eeDeliveryContract.mjs';

export const CONVERSATION_REPLY_REFUSED_CODE = 'CONVERSATION_REPLY_REFUSED';
export const RETAINED_ROOM_HISTORY_PENDING_CODE = 'E2EE_RETAINED_HISTORY_PENDING';
export const CUSTOM_EMOJI_CATALOG_UNREACHABLE_CODE = 'CUSTOM_EMOJI_CATALOG_UNREACHABLE';
export const ATTACHMENT_NOT_FOUND_CODE = 'E2EE_ATTACHMENT_NOT_FOUND';
export const DEVICE_REVOKED_CODE = 'E2EE_DEVICE_REVOKED';
export const DEVICE_ACCESS_REFUSAL_CODES = Object.freeze(new Set([
    DEVICE_REVOKED_CODE,
    'E2EE_LOCAL_IDENTITY_RECOVERY_REQUIRED',
    'E2EE_DEVICE_ROOT_MISMATCH',
    'E2EE_DEVICE_STALE_GENERATION'
]));

export const ROOM_CLASSIFICATION_REFUSED_CODE = 'ROOM_CLASSIFICATION_REFUSED';
export const E2EE_SETUP_WORKER_RESTART_PENDING_CODE = 'E2EE_SETUP_WORKER_RESTART_PENDING';
export const FORUM_TARGET_UNAVAILABLE_CODE = 'FORUM_TARGET_UNAVAILABLE';

export const EXPECTED_PRECONDITION_ERROR_CODES = Object.freeze(new Set([
    'CLIPBOARD_PASTE_ACTIVATION_REQUIRED',
    'CLIPBOARD_PASTE_FRAME_NOT_FOCUSED',
    'CLIPBOARD_PASTE_UNAVAILABLE',
    'CLIPBOARD_PASTE_PERMISSION_DENIED',
    'CLIPBOARD_PASTE_NO_TEXT',
    'CLIPBOARD_PASTE_TARGET_GONE',
    'CLIPBOARD_PASTE_INSERT_FAILED',
    CUSTOM_EMOJI_CATALOG_UNREACHABLE_CODE,
    FORUM_TARGET_UNAVAILABLE_CODE,
    UNSUPPORTED_REQUEST_CODE,
    WATCH_CLEANUP_FAILED_CODE,
    'recovery_registration_expired',
    MLS_SENDER_GENERATION_BUDGET_REACHED,
    MLS_SENDER_REMOVED_CODE,
    MLS_SENDER_MISMATCH_CODE,
    'profile_record_unavailable',
    'profile_storage_unavailable',
    'e2ee_worker_crashed',
    'e2ee_worker_unavailable',
    E2EE_SETUP_WORKER_RESTART_PENDING_CODE,
    'profile_storage_verification_unavailable',
    'socket_closed',
    'E2EE_LINK_DEVICE_KEY_MISMATCH',
    'E2EE_LINK_DEVICE_ALREADY_REGISTERED',
    'E2EE_IDENTITY_CEREMONY_PENDING',
    'OUTBOX_DISCARD_PARENT_UNCONFIRMED',
    'OUTBOX_DELIVERY_UNCONFIRMED',
    'OUTBOX_NOT_PENDING',
    'OUTBOX_CHANGED',
    'OUTBOX_BYTES_UNAVAILABLE',
    'OUTBOX_STORAGE_FULL',
    UPLOAD_CHUNK_REFUSAL_CODES.socketBusy, UPLOAD_CHUNK_REFUSAL_CODES.invalidChunk, UPLOAD_CHUNK_REFUSAL_CODES.invalidFile, UPLOAD_CHUNK_REFUSAL_CODES.sessionMissing,
    ATTACHMENT_UPLOAD_REFUSAL_CODES.storageFull,
    'OUTBOX_WRITE_FAILED',
    'E2EE_DM_INVITATION_PENDING',
    'E2EE_DM_INVITATION_ENDED',
    'PRIVATE_ROOM_ADMISSION_NOT_PENDING',
    'PRIVATE_ROOM_ADMISSION_ALREADY_ACCEPTED',
    'PRIVATE_ROOM_ADMISSION_END_FORBIDDEN',
    'PRIVATE_ROOM_ADMISSION_OWNER_NOT_ACTIVE_OWNER',
    ATTACHMENT_UPLOAD_REFUSAL_CODES.sessionMissing,
    'NATIVE_CAPTURE_DEVICE_LOST',
    'ROOM_POLICY_REMOVES_ACTOR_MANAGEMENT',
    'ROOM_MAX_FILE_SIZE_OUT_OF_RANGE',
    'ROOM_NAME_EXISTS',
    'SOUNDBOARD_SETTING_INVALID',
    'ACCOUNT_DELETION_PENDING',
    'ATTACHMENT_HTTP_STATUS',
    'AUTH_SERVER_UNREACHABLE',
    'AUTH_SERVER_UNAVAILABLE',
    'AUTH_RATE_LIMITED',
    'AUTH_CREDENTIALS_REJECTED',
    'E2EE_AUTHORITY_TRANSITION_EXPIRED',
    'E2EE_AUTHORITY_TRANSITION_CANCELLED',
    ROOM_CHAT_REFUSAL_CODES.reactionsDisabled,
    ROOM_CHAT_REFUSAL_CODES.repliesDisabled,
    ROOM_CHAT_REFUSAL_CODES.editsDisabled,
    ROOM_CHAT_REFUSAL_CODES.editWindowClosed,
    ROOM_CHAT_REFUSAL_CODES.messageTooLong,
    ...TERMINAL_MUTATION_REFUSAL_CODES, ...UNRESOLVABLE_COMMIT_CODES,
    'ROOM_JOIN_CAPACITY_REACHED',
    'PRIVATE_ROOM_RESERVATION_GLOBAL_CAPACITY_REACHED',
    'PRIVATE_ROOM_RESERVATION_CREATOR_CAPACITY_REACHED',
    'PRIVATE_ROOM_RESERVATION_CAPACITY_RETRY_REQUIRED',
    'PRIVATE_ROOM_RESERVATION_INVITEE_LIMIT_EXCEEDED',

    'E2EE_SEND_READINESS_REQUIRED',
    'E2EE_ROOM_MEDIA_KEYS_ENDED',

    'CONVERSATION_ACCESS_DENIED',

    'CLIENT_V2_SOCKET_TRANSPORT_UNAVAILABLE',

    'CLIENT_V2_SOCKET_CONNECTION_STALE',

    'NOT_FOUND',
    ATTACHMENT_NOT_FOUND_CODE,
    'ROOM_CONSUMER_TARGET_GONE',

    'CALL_NOT_FOUND',
    'CALL_NOT_PARTICIPANT',

    'SOCKET_SEND_UNAVAILABLE',

    'E2EE_DEVICE_HAS_NO_ACTIVE_CERTIFICATE',
    'E2EE_DEVICE_IDENTITY_NOT_READY',
    'E2EE_DEVICE_PENDING_LINK',

    ...DEVICE_ACCESS_REFUSAL_CODES,
    'E2EE_DEVICE_NOT_TRUSTED',
    'E2EE_ROOT_REVOCATION_TARGET_NOT_TRUSTED',

    'E2EE_ROOM_MLS_ACCESS_MUTATION_BLOCKED',

    'E2EE_ROOM_MLS_PUBLICATION_FORK',
    'E2EE_ROOM_MLS_PUBLICATION_EXTERNAL_PUB_MISSING',

    'E2EE_ROOM_MLS_ACCESS_LOST',

    'CLIENT_V2_KERNEL_DESTROYED',
    'CLIENT_V2_OPERATION_CANCELLED',

    'E2EE_CONVERSATION_SYNC_PENDING',
    RETAINED_ROOM_HISTORY_PENDING_CODE,

    'E2EE_STALE_SESSION_OPERATION',

    'E2EE_STALE_OPERATION',

    'E2EE_STALE_RECOVERY_OPERATION',
    'E2EE_RECOVERY_ATTEMPT_BACKOFF',
    'E2EE_RECOVERY_HISTORY_RESTORE_RUNNING',
    'E2EE_RECOVERY_KEY_REPLACEMENT_ABANDONED',
    'E2EE_RECOVERY_KEY_REPLACEMENT_UNAVAILABLE',
    'E2EE_RECOVERY_MODE_NOT_OFFERED',
    'E2EE_RECOVERY_THRESHOLD_QUORUM_UNPINNED',
    'E2EE_RECOVERY_WORKER_NOT_PROVISIONED',
    'E2EE_SCOPE_HELD_ELSEWHERE',
    'E2EE_TRUSTED_ROOT_PIN_STALE',

    'E2EE_ROOM_MLS_OPERATION_STALE',

    'SERVER_PROFILE_METADATA_STALE',

    'CAPTURE_PROVIDER_DESTROYED',

    'SHARE_START_CANCELLED',

    'CLIENT_V2_SOCKET_INGRESS_FATAL',

    'E2EE_EVENT_PAYLOAD_TOO_LARGE',
    ATTACHMENT_UPLOAD_REFUSAL_CODES.disabled,
  ATTACHMENT_UPLOAD_REFUSAL_CODES.tooLarge,
  'E2EE_ATTACHMENT_UPLOAD_SESSION_LIMIT',
    ATTACHMENT_UPLOAD_REFUSAL_CODES.storageQuota,
    'E2EE_LINK_REQUEST_LIMIT',
    'RATE_LIMIT_EXCEEDED',

    'E2EE_HISTORY_TRANSFER_MEMBERSHIP_REQUIRED',

    'E2EE_HISTORY_TRANSFER_REQUEST_EXPIRED',
    'E2EE_HISTORY_TRANSFER_ALREADY_APPROVED',
    'E2EE_HISTORY_TRANSFER_PROTOCOL_UNSUPPORTED',
    'E2EE_HISTORY_TRANSFER_REAPPROVAL_REQUIRED',
    'E2EE_HISTORY_TRANSFER_SNAPSHOT_CONFLICT',
    'E2EE_HISTORY_TRANSFER_SENDER_UNTRUSTED',
    'E2EE_HISTORY_TRANSFER_REQUESTER_UNTRUSTED',
    'E2EE_HISTORY_TRANSFER_RECIPIENT_ROOT_UNVERIFIED',
    'E2EE_HISTORY_TRANSFER_RETENTION_EXPIRED',
    'E2EE_HISTORY_TRANSFER_RECORD_TOO_LARGE',
    'E2EE_HISTORY_TRANSFER_TOO_LARGE',

    'E2EE_PRIVATE_ROOM_GENERATION_STALE',
    'E2EE_ROOM_LEAF_REMOVAL_PENDING',

    'PRIVATE_ROOM_ADMISSION_DIRECT_ROOM_IMMUTABLE',

    'PRIVATE_ROOM_CREATE_RESERVATION_EXPIRED',
    'SERVER_MEDIA_STATS_PERMISSION_REQUIRED',
    'INVITE_CODE_REQUIRED',
    'INVITE_CODE_UNAVAILABLE',
    'INVITE_CODE_ALREADY_REDEEMED',
    'INVITE_SIGNUP_CLAIM_INVALID',
    'USER_DISPLAY_NAME_INVALID',
    'ACCOUNT_INACTIVE',
    'AUTH_REGISTER_INPUT_INVALID',
    'TWO_FACTOR_REQUIRED',
    'PTT_RESTART_BACKOFF',
    'DESKTOP_SOURCES_UNAVAILABLE'
]));

export function isExpectedPreconditionError(error) {
    if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every(isExpectedPreconditionError);
    return isReportedWorkerLossError(error) || EXPECTED_PRECONDITION_ERROR_CODES.has(error?.code);
}

const reportedWorkerLossErrors = new WeakSet();

export function isReportedWorkerLossError(error) {
    const visiting = new Set();
    const reported = failure => {
        if (!failure || typeof failure !== 'object' || visiting.has(failure)) return false;
        visiting.add(failure);
        try {
            if (failure instanceof AggregateError) return failure.errors.length > 0 && failure.errors.every(reported);
            return reportedWorkerLossErrors.has(failure) || reported(failure.cause);
        } finally {
            visiting.delete(failure);
        }
    };
    return reported(error);
}

export function workerLossLogLevel(error, ordinaryLevel = 'error') {
    return isExpectedPreconditionError(error) && isReportedWorkerLossError(error) ? 'debug' : ordinaryLevel;
}

export function markReportedWorkerLoss(error) {
    if (error instanceof AggregateError) {
        for (const inner of error.errors) markReportedWorkerLoss(inner);
    } else if (error?.code === 'e2ee_worker_closed' || error?.code === 'e2ee_worker_crashed' || error?.code === 'e2ee_worker_unavailable') {
        reportedWorkerLossErrors.add(error);
        markExpectedPrecondition(error);
    }
    return error;
}

export const TEMPORARY_SERVER_REFUSAL_CODES = Object.freeze(new Set([
    RATE_LIMIT_EXCEEDED_CODE,
    'RATE_LIMIT_UNAVAILABLE'
]));

export function isTemporaryServerRefusal(error) {
    return TEMPORARY_SERVER_REFUSAL_CODES.has(error?.code);
}

const expectedPreconditionErrors = new WeakSet();

export function markExpectedPrecondition(error) {
    expectedPreconditionErrors.add(error);
    return error;
}

export function isBrandedExpectedPrecondition(error) {
    return expectedPreconditionErrors.has(error);
}

export function validatedRateLimitWait(error) {
    if (error?.code !== RATE_LIMIT_EXCEEDED_CODE || error.details === null || typeof error.details !== 'object') return null;
    const { policyId } = error.details;
    if (typeof policyId !== 'string' || policyId.length === 0 || policyId.trim() !== policyId) return null;
    return rateLimitRetryAfterMs(error, policyId);
}

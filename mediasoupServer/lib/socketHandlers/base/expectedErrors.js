import { UNSUPPORTED_REQUEST_CODE } from '../../../../shared/requestRefusalContract.mjs';
import { WATCH_CLEANUP_FAILED_CODE } from '../../../../shared/ghostConsumerDtoContract.mjs';
import { UPLOAD_CHUNK_REFUSAL_CODES } from '../../../../shared/roomUploadChunkContract.mjs';
import { UNRESOLVABLE_COMMIT_CODES, ATTACHMENT_UPLOAD_REFUSAL_CODES, CONVERSATION_ACCESS_DENIED_CODE, TERMINAL_MUTATION_REFUSAL_CODES } from '../../../../shared/e2eeDeliveryContract.mjs';
import { ROOM_CHAT_REFUSAL_CODES } from '../../../../shared/chatDtoContract.mjs';

const EXPECTED_SOCKET_ERROR_CODES = new Set([
    UNSUPPORTED_REQUEST_CODE,
    WATCH_CLEANUP_FAILED_CODE,
    'E2EE_DM_INVITATION_ENDED',
    'E2EE_UPLOAD_ERROR', ATTACHMENT_UPLOAD_REFUSAL_CODES.sessionMissing,
    UPLOAD_CHUNK_REFUSAL_CODES.socketBusy, UPLOAD_CHUNK_REFUSAL_CODES.invalidChunk, UPLOAD_CHUNK_REFUSAL_CODES.invalidFile, UPLOAD_CHUNK_REFUSAL_CODES.sessionMissing,
  ATTACHMENT_UPLOAD_REFUSAL_CODES.storageFull,
    'ACCOUNT_DELETION_PENDING',
    CONVERSATION_ACCESS_DENIED_CODE,
    'ROOM_POLICY_REMOVES_ACTOR_MANAGEMENT',
    'ROOM_MAX_FILE_SIZE_OUT_OF_RANGE',
    'ROOM_NAME_EXISTS',
    'SOUNDBOARD_SETTING_INVALID',
    'BAD_REQUEST',
    'CONFLICT',
    ATTACHMENT_UPLOAD_REFUSAL_CODES.storageQuota,
    ATTACHMENT_UPLOAD_REFUSAL_CODES.disabled,
  ATTACHMENT_UPLOAD_REFUSAL_CODES.tooLarge,
  'E2EE_ATTACHMENT_UPLOAD_SESSION_LIMIT',
    'E2EE_DEVICE_NOT_TRUSTED',
    'E2EE_DEVICE_REVOKED',
    'E2EE_EVENT_PAYLOAD_TOO_LARGE',
    'E2EE_HISTORY_TRANSFER_MEMBERSHIP_REQUIRED',
    'E2EE_HISTORY_TRANSFER_REQUEST_EXPIRED',
    'E2EE_HISTORY_TRANSFER_ALREADY_APPROVED',
  'E2EE_HISTORY_TRANSFER_SENDER_UNTRUSTED',
  'E2EE_HISTORY_TRANSFER_REQUESTER_UNTRUSTED',
  'E2EE_HISTORY_TRANSFER_RETENTION_EXPIRED',
    'E2EE_HISTORY_TRANSFER_PROTOCOL_UNSUPPORTED',
    'E2EE_HISTORY_TRANSFER_REAPPROVAL_REQUIRED',
    'E2EE_HISTORY_TRANSFER_SNAPSHOT_CONFLICT',
    'E2EE_HISTORY_TRANSFER_RECORD_TOO_LARGE',
    'E2EE_HISTORY_TRANSFER_TOO_LARGE',
    'E2EE_LINK_REQUEST_LIMIT',
    'E2EE_PRIVATE_ROOM_GENERATION_STALE',
    'E2EE_RECOVERY_ATTEMPT_BACKOFF',
    'E2EE_RECOVERY_MODE_NOT_OFFERED',
    'E2EE_RECOVERY_THRESHOLD_QUORUM_UNPINNED',
    'E2EE_RECOVERY_CEREMONY_ALREADY_ACTIVE',
    'E2EE_RECOVERY_HISTORY_RESTORE_RUNNING',
    'E2EE_RECOVERY_KEY_REPLACEMENT_ABANDONED',
    'E2EE_RECOVERY_KEY_REPLACEMENT_UNAVAILABLE',
    'E2EE_RECOVERY_LOGIN_TOKEN_EXPIRED',
    'E2EE_RECOVERY_LOGIN_TOKEN_INVALID',
    'E2EE_RECOVERY_LOGIN_TOKEN_USED',
    'E2EE_RECOVERY_THRESHOLD_APPROVAL_REQUIRED',
    'E2EE_ROOM_LEAF_REMOVAL_PENDING',
    'E2EE_ROOM_MLS_ACCESS_MUTATION_BLOCKED',
    'E2EE_ROOM_MLS_CREATE_IN_PROGRESS',
    'E2EE_ROOM_MLS_PUBLICATION_FORK',
    'E2EE_ROOM_MLS_PUBLICATION_EXTERNAL_PUB_MISSING',
    'FORBIDDEN',
    'NOT_APPLICABLE',
    'NOT_FOUND',
    'PAYLOAD_TOO_LARGE',
    'RATE_LIMIT_EXCEEDED',
    ROOM_CHAT_REFUSAL_CODES.reactionsDisabled,
    ROOM_CHAT_REFUSAL_CODES.repliesDisabled,
    ROOM_CHAT_REFUSAL_CODES.editsDisabled,
    ROOM_CHAT_REFUSAL_CODES.editWindowClosed,
    ROOM_CHAT_REFUSAL_CODES.messageTooLong,
    ...TERMINAL_MUTATION_REFUSAL_CODES, ...UNRESOLVABLE_COMMIT_CODES,
    'TELEMETRY_SESSION_ALREADY_ACTIVE',
    'TELEMETRY_SESSION_EXPIRED',
    'UNAUTHORIZED',
    'UNSUPPORTED_CAPABILITY',
    'UNSUPPORTED_MOBILE_BROWSER'
]);

const EXPECTED_SOCKET_ERROR_PREFIXES = Object.freeze([
    'CHAT_DELETE_',
    'CUSTOM_EMOJI_',
    'PENDING_ADD_',
    'PRIVATE_ROOM_',
    'ROOM_CONSUMER_',
    'ROOM_JOIN_',
    'SERVER_ICON_',
    'USER_AVATAR_'
]);

const EXPECTED_SOCKET_ERROR_MESSAGES = Object.freeze([
    /^Conversation access denied:/,
    /^Required permission missing:/,
    /^Forum reply target must be a non-hidden message in the same thread$/,
    /^Forum thread is locked$/,
    /^No forum /,
    /^Unsupported producerType:/,
    /^a private direct room already exists or is reserved for this pair$/,
    /^deviceId is not a trusted device for the authenticated user$/,
    /^removeRoomPolicyMember target user is not a room-scoped member:/,
    /^e2eeCreateEncryptedRoomAttachmentDownloadTicket does not allow field /,
    /^threshold recovery /,
    /^recovering user cannot approve their own threshold recovery$/,
    /^enclave_attestation provider check is required$/,
    /^external_helper_authorization provider check is required$/,
    /^provider check kind does not match recovery mode$/,
    /^warning override is only allowed for hardware-enclave recovery$/,
    /^provider assertion signature is invalid$/,
    /^provider assertion nonce was already used$/,
    /^provider assertion does not match the recovery record$/,
    /^provider assertion provider does not match the recovery record$/,
    /^provider assertion kind does not match the recovery provider$/,
    /^provider assertion decision is not supported$/,
    /^recovery provider has no enrolled identity key$/,
    /^warning override is only allowed for hardware-enclave attestation$/,
    /^user warning override must be submitted by the recovering user$/,
    /^provider check authority is not supported$/,
    /^room MLS external join attempt is stale$/
]);

export function isExpectedSocketHandlerError(error) {
    const code = String(error?.code || '').trim().toUpperCase();
    if (code) {
        if (EXPECTED_SOCKET_ERROR_CODES.has(code)) {
            return true;
        }
        if (EXPECTED_SOCKET_ERROR_PREFIXES.some((prefix) => code.startsWith(prefix))) {
            return true;
        }
    }

    const message = String(error?.message || '').trim();
    if (!message) {
        return false;
    }
    return EXPECTED_SOCKET_ERROR_MESSAGES.some((pattern) => pattern.test(message));
}

function isSecurityCutoffRefusal(error) {
    return error?.code === 'E2EE_AUTHORITY_TRANSITION_CANCELLED' && error.details?.reason === 'security_cutoff';
}

export const UNEXPECTED_SOCKET_ERROR_MESSAGE = 'Internal server error';

function isExpectedSocketFailure(error) {
    return isExpectedSocketHandlerError(error) || isSecurityCutoffRefusal(error);
}

export function clientSocketErrorMessage(error) {
    return isExpectedSocketFailure(error) ? error.message : UNEXPECTED_SOCKET_ERROR_MESSAGE;
}

export function logSocketHandlerError(logger, label, payload, error) {
    if (isExpectedSocketFailure(error)) {
        if (logger.debug.enabled) {
            logger.debug(label, payload);
        }
        return;
    }
    if (logger.error.enabled) {
        logger.error(label, payload);
    }
}

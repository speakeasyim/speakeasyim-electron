import { conversationAccessDenial } from '../../conversationAccessDenial.js';
import { SocketClientError } from '../../SocketClientError.js';
import { ROOM_MLS_OLD_DEVICE_REPLACEMENT_PENDING_CODE } from '../../../../shared/roomAuthorityTransitionContract.mjs';
import { INTERNAL_ERROR_CODE, UNSUPPORTED_REQUEST_CODE } from '../../../../shared/requestRefusalContract.mjs';
import { WATCH_CLEANUP_FAILED_CODE } from '../../../../shared/ghostConsumerDtoContract.mjs';
import { UPLOAD_CHUNK_REFUSAL_CODES } from '../../../../shared/roomUploadChunkContract.mjs';
import { UNRESOLVABLE_COMMIT_CODES, ATTACHMENT_UPLOAD_REFUSAL_CODES, CONVERSATION_ACCESS_DENIED_CODE, TERMINAL_MUTATION_REFUSAL_CODES } from '../../../../shared/e2eeDeliveryContract.mjs';
import { ROOM_CHAT_REFUSAL_CODES } from '../../../../shared/chatDtoContract.mjs';

const EXPECTED_SOCKET_ERROR_CODES = new Set([
    UNSUPPORTED_REQUEST_CODE,
    ROOM_MLS_OLD_DEVICE_REPLACEMENT_PENDING_CODE,
    WATCH_CLEANUP_FAILED_CODE,
    'E2EE_DM_INVITATION_ENDED',
    'E2EE_UPLOAD_ERROR', ATTACHMENT_UPLOAD_REFUSAL_CODES.sessionMissing,
    UPLOAD_CHUNK_REFUSAL_CODES.socketBusy, UPLOAD_CHUNK_REFUSAL_CODES.invalidChunk, UPLOAD_CHUNK_REFUSAL_CODES.invalidFile, UPLOAD_CHUNK_REFUSAL_CODES.sessionMissing,
  ATTACHMENT_UPLOAD_REFUSAL_CODES.storageFull,
    'ACCOUNT_DELETION_PENDING',
    'E2EE_GROUP_EPOCH_CONFLICT',
    'E2EE_GROUP_SEQUENCE_CONFLICT',
    'E2EE_IDENTITY_CEREMONY_PENDING',
    'E2EE_IDENTITY_REPLACEMENT_ROOM_STATE',
    'E2EE_DM_INVITATION_PENDING',
    'E2EE_ATTACHMENT_NOT_FOUND',
    'E2EE_LINK_DEVICE_ALREADY_REGISTERED',
    'E2EE_LINK_DEVICE_KEY_MISMATCH',
    'E2EE_ROOT_REVOCATION_TARGET_NOT_TRUSTED',
    'E2EE_REAUTH_TOKEN_INVALID',
    'E2EE_REAUTH_TOKEN_USED',
    'E2EE_REAUTH_TOKEN_EXPIRED',
    'E2EE_RECOVERY_THRESHOLD_REQUEST_NOT_FOUND',
    'CHAT_DELETE_FOR_ME_TARGET_NOT_FOUND',
    'CUSTOM_EMOJI_VALIDATION_ERROR',
    'SERVER_ICON_VALIDATION_ERROR',
    'SERVER_ICON_BINARY_INVALID',
    'SERVER_ICON_MIME_MISMATCH',
    'SERVER_ICON_MIME_NOT_ALLOWED',
    'SERVER_ICON_SIZE_INVALID',
    'SERVER_ICON_SIZE_MISMATCH',
    'SERVER_ICON_TOO_LARGE',
    'USER_AVATAR_VALIDATION_ERROR',
    'USER_AVATAR_BINARY_INVALID',
    'USER_AVATAR_MIME_MISMATCH',
    'USER_AVATAR_MIME_NOT_ALLOWED',
    'USER_AVATAR_SIZE_INVALID',
    'USER_AVATAR_SIZE_MISMATCH',
    'USER_AVATAR_TOO_LARGE',
    'USER_AVATAR_USER_ID_INVALID',
    'ROOM_CONSUMER_CAPACITY_REACHED',
    'ROOM_CONSUMER_TARGET_GONE',
    'ROOM_JOIN_CAPACITY_REACHED',
    'ROOM_JOIN_GHOST_PARTICIPANT_FORBIDDEN',
    'ROOM_JOIN_PEER_ALREADY_EXISTS',
    'ROOM_JOIN_PEER_RESERVATION_REQUIRED',
    'PRIVATE_ROOM_ADMISSION_ALREADY_ACCEPTED',
    'PRIVATE_ROOM_ADMISSION_BATCH_LIMIT_EXCEEDED',
    'PRIVATE_ROOM_ADMISSION_DIRECT_ROOM_IMMUTABLE',
    'PRIVATE_ROOM_ADMISSION_END_FORBIDDEN',
    'PRIVATE_ROOM_ADMISSION_NOT_PENDING',
    'PRIVATE_ROOM_ADMISSION_OWNER_NOT_ACTIVE_OWNER',
    'PRIVATE_ROOM_ADMISSION_TARGET_ALREADY_MEMBER',
    'PRIVATE_ROOM_ADMISSION_TARGET_ALREADY_PENDING',
    'PRIVATE_ROOM_CREATE_CREATOR_IN_INVITEES',
    'PRIVATE_ROOM_CREATE_RESERVATION_EXPIRED',
    'PRIVATE_ROOM_CREATE_RESERVATION_NOT_PENDING',
    'PRIVATE_ROOM_DIRECT_ALREADY_RESERVED_OR_EXISTS',
    'PRIVATE_ROOM_MEMBER_NOT_FOUND',
    'PRIVATE_ROOM_OWNER_REMOVE_REQUIRES_TRANSFER',
    'PRIVATE_ROOM_OWNER_SELF_LEAVE_REQUIRES_SIGNED_TRANSITION',
    'PRIVATE_ROOM_RESERVATION_CAPACITY_RETRY_REQUIRED',
    'PRIVATE_ROOM_RESERVATION_CREATOR_CAPACITY_REACHED',
    'PRIVATE_ROOM_RESERVATION_GLOBAL_CAPACITY_REACHED',
    'PRIVATE_ROOM_RESERVATION_INVITEE_LIMIT_EXCEEDED',
    'ROOM_POLICY_REMOVES_ACTOR_MANAGEMENT',
    'ROOM_MAX_FILE_SIZE_OUT_OF_RANGE',
    'ROOM_NAME_EXISTS',
    'SOUNDBOARD_SETTING_INVALID',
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
    ROOM_CHAT_REFUSAL_CODES.reactionsDisabled,
    ROOM_CHAT_REFUSAL_CODES.repliesDisabled,
    ROOM_CHAT_REFUSAL_CODES.editsDisabled,
    ROOM_CHAT_REFUSAL_CODES.editWindowClosed,
    ROOM_CHAT_REFUSAL_CODES.messageTooLong,
    ...TERMINAL_MUTATION_REFUSAL_CODES, ...UNRESOLVABLE_COMMIT_CODES,
    'TELEMETRY_SESSION_ALREADY_ACTIVE',
    'TELEMETRY_SESSION_EXPIRED',
    'UNSUPPORTED_CAPABILITY',
    'UNSUPPORTED_MOBILE_BROWSER'
]);

const EXPECTED_SOCKET_ERROR_MESSAGES = Object.freeze([
    /^current password is incorrect$/,
    /^Password reauth is unavailable for this account\. E2EE identity replacement requires a password account\.$/,
    /^Conversation access denied: [a-z_-]+$/,
    /^Required permission missing: [a-z_.]+(?: for (?:[\w.]+|global soundboard deletion))?$/,
    /^Forum reply target must be a non-hidden message in the same thread$/,
    /^Forum thread is locked$/,
    /^Unsupported producerType: [\w-]+$/,
    /^a private direct room already exists or is reserved for this pair$/,
    /^deviceId is not a trusted device for the authenticated user$/,
    /^e2eeCreateEncryptedRoomAttachmentDownloadTicket does not allow field \w+$/,
    /^threshold recovery requires (?:a latest backup generation|distinct other-admin quorum approval|a valid k-of-n policy)$/,
    /^threshold recovery approval request is required$/,
    /^threshold recovery request (?:requires a threshold recovery record|requires a latest backup|was not found|is expired)$/,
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
    if (error instanceof SocketClientError) return error.code !== INTERNAL_ERROR_CODE;
    if (error?.code !== undefined) return EXPECTED_SOCKET_ERROR_CODES.has(error.code);

    return typeof error?.message === 'string' && EXPECTED_SOCKET_ERROR_MESSAGES.some(pattern => pattern.test(error.message));
}

function isSecurityCutoffRefusal(error) {
    return error?.code === 'E2EE_AUTHORITY_TRANSITION_CANCELLED' && error.details?.reason === 'security_cutoff';
}

export const UNEXPECTED_SOCKET_ERROR_MESSAGE = 'Internal server error';

function isExpectedSocketFailure(error) {
    return isExpectedSocketHandlerError(error) || isSecurityCutoffRefusal(error);
}

export function clientSocketErrorMessage(error) {
    if (error?.code === CONVERSATION_ACCESS_DENIED_CODE) return conversationAccessDenial(error).message;
    if (error instanceof SocketClientError || isExpectedSocketFailure(error)) return error.message;
    switch (error?.code) {
        case 'AUTHORITY_COMMIT_PUBLICATION_FAILED': return 'Authority mutation committed but publication failed';
        case 'E2EE_COMMIT_ACK_UNCONFIRMED': return 'Could not settle the attachment request. Retry to check delivery.';
        case 'E2EE_AUTHORITY_TRANSITION_EXPIRED': return 'Authority transition expired';
        case 'E2EE_AUTHORITY_TRANSITION_CANCELLED': return 'Authority transition cancelled';
        default: return UNEXPECTED_SOCKET_ERROR_MESSAGE;
    }
}

export function logSocketHandlerError(logger, label, payload, error, expected = isExpectedSocketFailure(error)) {
    if (expected) {
        if (logger.debug.enabled) {
            logger.debug(label, payload);
        }
        return;
    }
    if (logger.error.enabled) {
        logger.error(label, payload, error);
    }
}

import { ValidationRefusal } from '../clientRecordContract.js';
import {
    ENCRYPTED_ROOM_HISTORY_PAGE_LIMIT,
    ROOM_ADMISSION_AUTHENTICATED_DATA_FIELDS
} from '../../../shared/e2eeDeliveryContract.mjs';

export const E2EE_PROTOCOL = 'speakeasy-e2ee-v1';
export const E2EE_CIPHERSUITE = 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519';
export const E2EE_MLS_PROTOCOL_VERSION = 'mls-1.0';
export const SOURCE = 'client-v2-e2ee-conversation-crypto-manager';
export const APPLICATION_EVENT_KIND = 'application';
export const ROOM_MLS_KEY_CHANGE_NOTICE_EVENT_KIND = 'device_notice';
export const ROOM_MLS_KEY_CHANGE_NOTICE_REASON = 'key-change-security-notice-required-before-rejoin';
export const ROOM_MLS_IDENTITY_REPLACEMENT_NOTICE_REASON = 'identity-replacement-room-rekey';
export const ROOM_SECURITY_NOTICE_KIND_IDENTITY_REPLACEMENT = 'identity_replacement_room_rekey';
export const ROOM_MLS_DEVICE_NOTICE_REASONS = new Set([
    ROOM_MLS_KEY_CHANGE_NOTICE_REASON,
    ROOM_MLS_IDENTITY_REPLACEMENT_NOTICE_REASON
]);
export const ROOM_MLS_PROTOCOL_CONTROL_EVENT_VERSION = 'speakeasy-room-protocol-control-event-v1';
export const ROOM_SECURITY_NOTICE_PAYLOAD_VERSION = 'speakeasy-room-security-notice-v1';
export const ROOM_EPHEMERAL_EVENT_VERSION = 'speakeasy-room-ephemeral-event-v1';
export const ROOM_EPHEMERAL_EXPORT_LABEL = 'speakeasy-room-ephemeral-v1';
export const ROOM_EPHEMERAL_AAD_FIELDS = Object.freeze([
    'protocol',
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'epoch',
    'visibleEventType',
    'senderUserId',
    'senderDeviceId',
    'createdAt'
]);
// : replay suppression is the receiver's job; the iv keys the cache.
export const ROOM_EPHEMERAL_MAX_AGE_MS = 120000;
export const ROOM_EPHEMERAL_REPLAY_CACHE_MAX_PER_ROOM = 256;
// : the generic 50k-node cap still admits ~25k poll options, and the renderer
// builds several DOM nodes each. Oversized payloads are rejected, never truncated
// — truncated plaintext would disagree with the authenticated ciphertext.
export const MAX_POLL_OPTION_COUNT = 32;
export const MAX_POLL_OPTION_LENGTH = 300;
export const MAX_MENTION_COUNT = 128;
export const MAX_ATTACHMENT_COUNT = 32;
export const USER_DEVICE_IDENTITY_CHANGED_EVENT = 'e2eeUserDeviceIdentityChanged';
export const SNAPSHOT_LIMIT = 50;
export const ENCRYPTED_ROOM_HISTORY_OPERATION_TIMEOUT_MS = 60000;
export const IDENTITY_CHANGE_REPLAY_LIMIT = ENCRYPTED_ROOM_HISTORY_PAGE_LIMIT;
export const ROOM_DELIVERY_GAP_POLL_INTERVAL_MS = 60000;
export const RECENT_APPLICATION_TIMING_LIMIT = 60;
export const ROOM_MLS_LOCAL_STATE_LOST_CODE = 'E2EE_CONVERSATION_LOCAL_STATE_LOST';
export const ROOM_MLS_SYNC_PENDING_CODE = 'E2EE_CONVERSATION_SYNC_PENDING';
export const MLS_GENERATION_GAP_CODE = 'mls_generation_gap';
export const MLS_SENDER_REMOVED_CODE = 'mls_sender_removed';
export const MLS_SENDER_GENERATION_BUDGET_REACHED = 'mls_sender_generation_budget_reached';
export const UNVERIFIED_USER_ROOT_CHANGE_CODE = 'root_signing_pinned_root_mismatch';
export const NOTICE_SENDER_DISPLAY_NAME_MAX_LENGTH = 120;
// : controls/line breaks/bidi overrides can restructure a notice sentence.
// Markdown metacharacters are deliberately allowed — system rows render as plain
// text, so they are inert, and "Owner (admin)" is a legitimate name.
export const NOTICE_DISPLAY_NAME_FORBIDDEN_PATTERN = /[\x00--‎‏‪-‮⁦-⁩]/;
export const DECRYPTED_EVENT_CACHE_SCHEMA_VERSION = 'speakeasy-room-decrypted-application-event-cache-v7-authenticated-envelope';
export const APPLICATION_EVENT_PLAINTEXT_VERSION = 'speakeasy-room-application-event-v1';
export const DECRYPTED_PROTOCOL_CONTROL_CACHE_SCHEMA_VERSION = 'speakeasy-room-decrypted-protocol-control-event-cache-v5';
export const DECRYPTED_EVENT_CACHE_KIND = 'decrypted-application-event-cache';
export const DECRYPTED_PROTOCOL_CONTROL_CACHE_KIND = 'decrypted-protocol-control-event-cache';
export const ATTACHMENT_MLS_METADATA_VERSION_V2 = 'speakeasy-room-attachment-v2';
export const ATTACHMENT_MLS_METADATA_FIELDS_V2 = Object.freeze(['version', 'attachmentId', 'messageId', 'filename', 'mimeType', 'plaintextSize', 'attachmentKey', 'noncePrefix', 'ciphertextSize']);
export const ATTACHMENT_MLS_METADATA_VERSION = 'speakeasy-room-attachment-v1';
export const ATTACHMENT_MLS_METADATA_FIELDS = Object.freeze([
    'version',
    'attachmentId',
    'messageId',
    'filename',
    'mimeType',
    'plaintextSize',
    'attachmentKey',
    'fileNonce',
    'ciphertextSize',
    'ciphertextSha256'
]);
export const EMPTY_AVATAR_METADATA = Object.freeze({
    avatarUrl: null,
    avatarVersion: null,
    avatarHash: null,
    avatarMimeType: null,
    avatarFileSize: null,
    avatarUpdatedAt: null
});

export const RESPONSE_EVENTS = Object.freeze({
    sequenceReserved: 'e2eeEncryptedRoomEventSequenceReserved',
    eventCommitted: 'e2eeEncryptedRoomEventCommitted',
    eventAvailable: 'e2eeEncryptedRoomEventAvailable',
    ephemeralEvent: 'e2eeEphemeralRoomEvent',
    ephemeralEventSent: 'e2eeEphemeralRoomEventSent',
    protocolControlEventStored: 'e2eeEncryptedRoomProtocolControlEventStored',
    roomSecurityNotices: 'e2eeRoomSecurityNotices',
    roomGroupSequenceHighWaterMark: 'e2eeRoomGroupSequenceHighWaterMark',
    historyPage: 'e2eeEncryptedRoomHistoryPage',
    eventsRead: 'e2eeEncryptedRoomEventsRead',
    unreadCounts: 'e2eeEncryptedRoomUnreadCounts',
    uploadSession: 'e2eeEncryptedRoomFileUploadSessionCreated',
    uploadDiscarded: 'e2eeEncryptedRoomFileUploadDiscarded',
    fileChunkStored: 'e2eeEncryptedRoomFileChunkStored',
    fileBinaryStored: 'e2eeEncryptedRoomFileBinaryStored',
    fileUploaded: 'e2eeEncryptedFileUploaded',
    fileDeleted: 'e2eeEncryptedRoomFileAttachmentDeleted',
    downloadTicket: 'e2eeEncryptedRoomAttachmentDownloadTicketCreated'
});

export const AAD_FIELDS = Object.freeze([
    'protocol',
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'eventKind',
    'senderUserId',
    'senderDeviceId',
    'clientEventId',
    'createdAt'
]);
export { ROOM_ADMISSION_AUTHENTICATED_DATA_FIELDS };

export const APPLICATION_AUTHENTICATED_DATA_FIELDS = Object.freeze([
    'protocol',
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'eventKind',
    'visibleEventType',
    'visibleTargetEventId',
    'visibleTargetAttachmentId',
    'senderUserId',
    'senderDeviceId',
    'clientEventId',
    'createdAt'
]);
export const APPLICATION_EVENT_SEQUENCE_RESERVATION_FIELDS = Object.freeze([
    'serverProfileId',
    'reservationId',
    'roomId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'clientEventId',
    'senderDeviceId',
    'expiresAt',
    'replayPreparedContext'
]);
export const ROOM_MLS_KEY_CHANGE_NOTICE_PLAINTEXT_FIELDS = Object.freeze([
    'version',
    'reason',
    'visibleNotice',
    'payload'
]);
export const ROOM_MLS_KEY_CHANGE_NOTICE_PAYLOAD_FIELDS = Object.freeze([
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'senderUserId',
    'senderDeviceId',
    'userIdentityGeneration',
    'senderDisplayName'
]);
export const ROOM_SECURITY_NOTICE_PAYLOAD_FIELDS = Object.freeze([
    'version',
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'noticeKind',
    'replacementId',
    'actorUserId',
    'actorDeviceId',
    'actorDisplayName',
    'affectedUserId',
    'affectedDeviceId',
    'userIdentityGeneration',
    'visibleNotice',
    'createdAt'
]);
export const ROOM_SECURITY_NOTICE_FIELDS = Object.freeze([
    'noticeId',
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'noticeKind',
    'replacementId',
    'actorUserId',
    'actorDeviceId',
    'actorDisplayName',
    'affectedUserId',
    'affectedDeviceId',
    'userIdentityGeneration',
    'visibleNotice',
    'canonicalPayload',
    'deviceSignature',
    'createdAt'
]);
export const USER_DEVICE_IDENTITY_CHANGED_FIELDS = Object.freeze([
    'serverProfileId',
    'userId',
    'device',
    'revokedDeviceIds',
    'affectedRoomIds',
    'previousUserIdentityRoot',
    'activeUserIdentityRoot',
    'localUser'
]);

export function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function requirePlainObject(value, fieldName) {
    if (!isPlainObject(value)) {
        throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${fieldName} must be an object`);
    }
    return value;
}

export function requireExactPlainObject(value, allowedFields, fieldName) {
    const object = requirePlainObject(value, fieldName);
    const allowed = new Set(allowedFields);
    for (const field of Object.keys(object)) {
        if (!allowed.has(field)) {
            throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${fieldName}.${field} is not allowed`);
        }
    }
    for (const field of allowedFields) {
        if (!Object.prototype.hasOwnProperty.call(object, field)) {
            throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${fieldName}.${field} is required`);
        }
    }
    return object;
}

export function requireString(value, fieldName) {
    const normalized = (value ?? '');
    if (!normalized) {
        throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${fieldName} is required`);
    }
    return normalized;
}

export function requireNoticeSenderDisplayName(value, fieldName) {
    const normalized = requireString(value, fieldName);
    if (normalized.length > NOTICE_SENDER_DISPLAY_NAME_MAX_LENGTH) {
        throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${fieldName} is too long`);
    }
    if (NOTICE_DISPLAY_NAME_FORBIDDEN_PATTERN.test(normalized)) {
        throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${fieldName} contains forbidden formatting characters`);
    }
    return normalized;
}

export function requireNullableString(value, fieldName) {
    if (value === null || value === undefined) {
        return null;
    }
    return requireString(value, fieldName);
}

export function requireSafeInteger(value, fieldName, { min = 0 } = {}) {
    if (typeof value !== 'number' && typeof value !== 'string') {
        throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${fieldName} must be a safe integer`);
    }
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < min) {
        throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${fieldName} must be a safe integer`);
    }
    return number;
}

export function requireArray(value, fieldName) {
    if (!Array.isArray(value)) {
        throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${fieldName} must be an array`);
    }
    return value;
}

export function assertExactObjectFields(value, fields, fieldName) {
    const object = requirePlainObject(value, fieldName);
    const expected = new Set(fields);
    for (const key of Object.keys(object)) {
        if (!expected.has(key)) {
            throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${fieldName}.${key} is not supported`);
        }
    }
    for (const key of fields) {
        if (!Object.prototype.hasOwnProperty.call(object, key)) {
            throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${fieldName}.${key} is required`);
        }
    }
    return object;
}

export function assertNoLegacyRoomFields(value, fieldName) {
    if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index += 1) {
            assertNoLegacyRoomFields(value[index], `${fieldName}[${index}]`);
        }
        return;
    }
    if (!isPlainObject(value)) {
        return;
    }
    for (const key of Object.keys(value)) {
        if (key === 'channelId' || key === 'chatChannelId' || key === 'channel_id') {
            throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${fieldName}.${key} is not supported`);
        }
        assertNoLegacyRoomFields(value[key], `${fieldName}.${key}`);
    }
}

export function requireBase64UrlBytes(value, fieldName, expectedLength = null) {
    const normalized = requireString(value, fieldName);
    if (!/^[A-Za-z0-9_-]+$/.test(normalized)) {
        throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${fieldName} must be base64url`);
    }
    const padded = normalized.replace(/-/g, '+').replace(/_/g, '/').padEnd(
        Math.ceil(normalized.length / 4) * 4,
        '='
    );
    let binary = '';
    try {
        binary = atob(padded);
    } catch {
        throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${fieldName} must be base64url`);
    }
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    if (expectedLength !== null && bytes.length !== expectedLength) {
        throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${fieldName} must be ${expectedLength} bytes`);
    }
    return normalized;
}

export function withOperationTimeout(promise, timeoutMs, description, getDetail = null, onTimeout = null) {
    const normalizedTimeoutMs = Math.max(1, Number(timeoutMs || 10000));
    let timeoutId = null;
    const timeoutPromise = new Promise((resolve, reject) => {
        timeoutId = setTimeout(() => {
            const detail = typeof getDetail === 'function' ? String(getDetail() || '') : '';
            const timeoutError = new Error(
                `[ConversationCryptoManager] ${description} timed out after ${normalizedTimeoutMs}ms${detail}`
            );
            try {
                onTimeout?.();
            } catch (abortError) {
                reject(new AggregateError(
                    [timeoutError, abortError],
                    `[ConversationCryptoManager] ${description} timed out and abort failed`
                ));
                return;
            }
            reject(timeoutError);
        }, normalizedTimeoutMs);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
        clearTimeout(timeoutId);
    });
}

export function base64UrlEncode(bytes) {
    let binary = '';
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let offset = 0; offset < view.length; offset += 0x8000) {
        const slice = view.subarray(offset, offset + 0x8000);
        binary += String.fromCharCode(...slice);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlDecode(value, fieldName) {
    const normalized = requireString(value, fieldName);
    const padded = normalized
        .replace(/-/g, '+')
        .replace(/_/g, '/')
        .padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

export function canonicalJson(value, fields) {
    return JSON.stringify(Object.fromEntries(fields.map((field) => [field, value[field]])));
}

export function canonicalBase64UrlJson(value, fields) {
    return base64UrlEncode(new TextEncoder().encode(canonicalJson(value, fields)));
}

export const ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_VERSION = 'speakeasy-encrypted-attachment-download-proof-v1';
export const ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_FIELDS = Object.freeze([
    'version',
    'serverProfileId',
    'roomId',
    'attachmentId',
    'ticket',
    'requesterDeviceId',
    'signedAt'
]);
export const ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_HEADER_FIELDS = Object.freeze([
    'canonicalPayload',
    'deviceSignature'
]);

  export async function createEncryptedAttachmentDownloadProofHeader({ worker, deviceId, proof }) {
    if (!worker || typeof worker.signDevicePayload !== 'function') {
        throw new Error('[ConversationCryptoManager] attachmentDownloadProof.worker is required');
    }
    const normalizedDeviceId = requireString(deviceId, 'attachmentDownloadProof.deviceId');
    const canonicalPayload = canonicalBase64UrlJson(
        assertExactObjectFields(proof, ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_FIELDS, 'attachmentDownloadProof'),
        ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_FIELDS
    );
    const signed = await worker.signDevicePayload({ deviceId: normalizedDeviceId, payload: canonicalPayload });
    assertExactObjectFields(signed, ['deviceId', 'signature'], 'signDevicePayload output');
    if (signed.deviceId !== normalizedDeviceId) {
        throw new Error('[ConversationCryptoManager] attachmentDownloadProof signer deviceId does not match');
    }
    return base64UrlEncode(new TextEncoder().encode(JSON.stringify({
        canonicalPayload,
        deviceSignature: requireString(signed.signature, 'attachmentDownloadProof.deviceSignature')
    })));
}


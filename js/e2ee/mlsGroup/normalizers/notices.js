import {
    E2EE_ENCRYPTED_ROOM_EVENT_FIELDS, ROOM_MLS_KEY_CHANGE_NOTICE_PAYLOAD_FIELDS,
    ROOM_MLS_KEY_CHANGE_NOTICE_PLAINTEXT_FIELDS, ROOM_SECURITY_NOTICE_FIELDS,
    ROOM_SECURITY_NOTICE_PAYLOAD_FIELDS
} from '../wireContracts.js';
import {
    requireArray, requireExactObject, requireInteger, requireNoticeSenderDisplayName,
    requireNullableString, requirePlainObject, requireString, requireWireInteger
} from '../wireValidation.js';
import { ROOM_MLS_KEY_CHANGE_NOTICE_REASON } from '../errors.js';
import { normalizeReplayPreparedContext } from './group.js';

export const ROOM_MLS_IDENTITY_REPLACEMENT_NOTICE_REASON = 'identity-replacement-room-rekey';
export const ROOM_SECURITY_NOTICE_KIND_IDENTITY_REPLACEMENT = 'identity_replacement_room_rekey';
export const ROOM_MLS_DEVICE_NOTICE_REASONS = new Set([
    ROOM_MLS_KEY_CHANGE_NOTICE_REASON,
    ROOM_MLS_IDENTITY_REPLACEMENT_NOTICE_REASON
]);
export const ROOM_MLS_PROTOCOL_CONTROL_EVENT_VERSION = 'speakeasy-room-protocol-control-event-v1';
export const ROOM_SECURITY_NOTICE_PAYLOAD_VERSION = 'speakeasy-room-security-notice-v1';
export const PROTOCOL_CONTROL_EVENT_KINDS = new Set(['history_request', 'history_grant', 'owner_role_transition']);

export function noticeTemplate(reason, senderDisplayName) {
    const displayName = requireNoticeSenderDisplayName(senderDisplayName, 'senderDisplayName');
    if (reason === ROOM_MLS_KEY_CHANGE_NOTICE_REASON) {
        return `Security notice: encrypted chat keys changed for ${displayName} before rejoin.`;
    }
    if (reason === ROOM_MLS_IDENTITY_REPLACEMENT_NOTICE_REASON) {
        return `Security notice: encrypted chat identity replacement rekey by ${displayName}.`;
    }
    throw new Error('[MLSGroupManager] unsupported device notice reason');
}

const ROOM_SECURITY_NOTICE_V1_DISPLAY_NAME_MAX_LENGTH = 120;
const ROOM_SECURITY_NOTICE_V1_DISPLAY_NAME_FORBIDDEN_PATTERN = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

function requireRoomSecurityNoticeV1ActorDisplayName(value, fieldName) {
    if (typeof value !== 'string' || value.length === 0) throw new Error(`[MLSGroupManager] ${fieldName} is required`);
    if (value.length > ROOM_SECURITY_NOTICE_V1_DISPLAY_NAME_MAX_LENGTH) throw new Error(`[MLSGroupManager] ${fieldName} is too long`);
    if (ROOM_SECURITY_NOTICE_V1_DISPLAY_NAME_FORBIDDEN_PATTERN.test(value)) throw new Error(`[MLSGroupManager] ${fieldName} contains forbidden formatting characters`);
    return value;
}

function renderRoomSecurityNoticeV1({ noticeKind, actorDisplayName }) {
    if (noticeKind === ROOM_SECURITY_NOTICE_KIND_IDENTITY_REPLACEMENT) {
        return `Security notice: encrypted chat identity replacement rekey by ${actorDisplayName}.`;
    }
    throw new Error('[MLSGroupManager] unsupported room security notice kind');
}

export const ROOM_SECURITY_NOTICE_READERS = Object.freeze({
    [ROOM_SECURITY_NOTICE_PAYLOAD_VERSION]: Object.freeze({
        noticeKinds: Object.freeze([ROOM_SECURITY_NOTICE_KIND_IDENTITY_REPLACEMENT]),
        requireActorDisplayName: requireRoomSecurityNoticeV1ActorDisplayName,
        render: renderRoomSecurityNoticeV1
    })
});

function roomSecurityNoticeReader(version, fieldName) {
    if (!Object.hasOwn(ROOM_SECURITY_NOTICE_READERS, version)) {
        throw new Error(`[MLSGroupManager] ${fieldName}.version is unsupported`);
    }
    return ROOM_SECURITY_NOTICE_READERS[version];
}

export function normalizeRoomSecurityNoticePayload(payload, fieldName) {
    requireExactObject(payload, ROOM_SECURITY_NOTICE_PAYLOAD_FIELDS, fieldName);
    const version = requireString(payload.version, `${fieldName}.version`);
    const reader = roomSecurityNoticeReader(version, fieldName);
    const normalized = Object.freeze({
        version,
        serverProfileId: requireString(payload.serverProfileId, `${fieldName}.serverProfileId`),
        roomId: requireString(payload.roomId, `${fieldName}.roomId`),
        mlsGroupId: requireString(payload.mlsGroupId, `${fieldName}.mlsGroupId`),
        noticeKind: requireString(payload.noticeKind, `${fieldName}.noticeKind`),
        replacementId: requireNullableString(payload.replacementId, `${fieldName}.replacementId`),
        actorUserId: requireString(payload.actorUserId, `${fieldName}.actorUserId`),
        actorDeviceId: requireString(payload.actorDeviceId, `${fieldName}.actorDeviceId`),
        actorDisplayName: reader.requireActorDisplayName(payload.actorDisplayName, `${fieldName}.actorDisplayName`),
        affectedUserId: requireString(payload.affectedUserId, `${fieldName}.affectedUserId`),
        affectedDeviceId: requireString(payload.affectedDeviceId, `${fieldName}.affectedDeviceId`),
        userIdentityGeneration: requireWireInteger(payload.userIdentityGeneration, `${fieldName}.userIdentityGeneration`, { min: 1 }),
        visibleNotice: requireString(payload.visibleNotice, `${fieldName}.visibleNotice`),
        createdAt: requireString(payload.createdAt, `${fieldName}.createdAt`)
    });
    if (!reader.noticeKinds.includes(normalized.noticeKind)) {
        throw new Error(`[MLSGroupManager] ${fieldName}.noticeKind is unsupported`);
    }
    return normalized;
}

export function requireRoomSecurityNotice(notice, fieldName) {
    requireExactObject(notice, ROOM_SECURITY_NOTICE_FIELDS, fieldName);
    const payload = normalizeRoomSecurityNoticePayload(
        requirePlainObject(notice.canonicalPayload, `${fieldName}.canonicalPayload`),
        `${fieldName}.canonicalPayload`
    );
    const normalized = Object.freeze({
        noticeId: requireString(notice.noticeId, `${fieldName}.noticeId`),
        serverProfileId: requireString(notice.serverProfileId, `${fieldName}.serverProfileId`),
        roomId: requireString(notice.roomId, `${fieldName}.roomId`),
        mlsGroupId: requireString(notice.mlsGroupId, `${fieldName}.mlsGroupId`),
        noticeKind: requireString(notice.noticeKind, `${fieldName}.noticeKind`),
        replacementId: requireNullableString(notice.replacementId, `${fieldName}.replacementId`),
        actorUserId: requireString(notice.actorUserId, `${fieldName}.actorUserId`),
        actorDeviceId: requireString(notice.actorDeviceId, `${fieldName}.actorDeviceId`),
        actorDisplayName: roomSecurityNoticeReader(payload.version, fieldName).requireActorDisplayName(notice.actorDisplayName, `${fieldName}.actorDisplayName`),
        affectedUserId: requireString(notice.affectedUserId, `${fieldName}.affectedUserId`),
        affectedDeviceId: requireString(notice.affectedDeviceId, `${fieldName}.affectedDeviceId`),
        userIdentityGeneration: requireInteger(notice.userIdentityGeneration, `${fieldName}.userIdentityGeneration`),
        visibleNotice: requireString(notice.visibleNotice, `${fieldName}.visibleNotice`),
        canonicalPayload: payload,
        deviceSignature: requireNullableString(notice.deviceSignature, `${fieldName}.deviceSignature`),
        createdAt: requireString(notice.createdAt, `${fieldName}.createdAt`)
    });
    for (const field of ROOM_SECURITY_NOTICE_PAYLOAD_FIELDS) {
        if (field === 'version') {
            continue;
        }
        if (normalized[field] !== payload[field]) {
            throw new Error(`[MLSGroupManager] ${fieldName}.${field} does not match canonicalPayload`);
        }
    }
    return normalized;
}

export function roomSecurityNoticeDisplayText(notice) {
    return roomSecurityNoticeReader(notice.canonicalPayload.version, 'roomSecurityNotice.canonicalPayload').render(notice.canonicalPayload);
}

export function requireEncryptedRoomProtocolControlEvent(event, fieldName) {
    requireExactObject(event, E2EE_ENCRYPTED_ROOM_EVENT_FIELDS, fieldName);
    const eventKind = requireString(event.eventKind, `${fieldName}.eventKind`);
    const ownerRoleTransitionSignature = event.ownerRoleTransitionSignature === null
        ? null
        : requireString(
            event.ownerRoleTransitionSignature,
            `${fieldName}.ownerRoleTransitionSignature`
        );
    const ownerRoleTransitionSignerCertificateChain = (
        event.ownerRoleTransitionSignerCertificateChain === null
            ? null
            : Object.freeze(requireArray(
                event.ownerRoleTransitionSignerCertificateChain,
                `${fieldName}.ownerRoleTransitionSignerCertificateChain`
            ).map((entry, index) => Object.freeze({
                ...requirePlainObject(
                    entry,
                    `${fieldName}.ownerRoleTransitionSignerCertificateChain[${index}]`
                )
            })))
    );
    const normalized = Object.freeze({
        eventId: requireInteger(event.eventId, `${fieldName}.eventId`),
        serverProfileId: requireString(event.serverProfileId, `${fieldName}.serverProfileId`),
        roomId: requireString(event.roomId, `${fieldName}.roomId`),
        mlsGroupId: requireString(event.mlsGroupId, `${fieldName}.mlsGroupId`),
        groupSequence: requireInteger(event.groupSequence, `${fieldName}.groupSequence`),
        epoch: requireInteger(event.epoch, `${fieldName}.epoch`),
        eventKind,
        visibleEventType: requireNullableString(event.visibleEventType, `${fieldName}.visibleEventType`),
        visibleTargetEventId: event.visibleTargetEventId === null
            ? null
            : requireInteger(event.visibleTargetEventId, `${fieldName}.visibleTargetEventId`),
        retractedAt: requireNullableString(event.retractedAt, `${fieldName}.retractedAt`),
        retractedBy: requireNullableString(event.retractedBy, `${fieldName}.retractedBy`),
        senderUserId: requireString(event.senderUserId, `${fieldName}.senderUserId`),
        senderDeviceId: requireString(event.senderDeviceId, `${fieldName}.senderDeviceId`),
        recipientDeviceId: requireNullableString(event.recipientDeviceId, `${fieldName}.recipientDeviceId`),
        clientEventId: requireString(event.clientEventId, `${fieldName}.clientEventId`),
        mlsMessage: requireString(event.mlsMessage, `${fieldName}.mlsMessage`),
        authenticatedData: requireString(event.authenticatedData, `${fieldName}.authenticatedData`),
        authenticatedDataJson: requirePlainObject(event.authenticatedDataJson, `${fieldName}.authenticatedDataJson`),
        roomAdmissionAuthorization: event.roomAdmissionAuthorization,
        ownerRoleTransitionSignature,
        ownerRoleTransitionSignerCertificateChain,
        replayPreparedContext: normalizeReplayPreparedContext(requirePlainObject(
            event.replayPreparedContext,
            `${fieldName}.replayPreparedContext`
        ), `${fieldName}.replayPreparedContext`),
        ciphersuite: requireString(event.ciphersuite, `${fieldName}.ciphersuite`),
        mlsProtocolVersion: requireString(event.mlsProtocolVersion, `${fieldName}.mlsProtocolVersion`),
        createdAt: requireString(event.createdAt, `${fieldName}.createdAt`)
    });
    if (normalized.roomAdmissionAuthorization !== null) {
        throw new Error(`[MLSGroupManager] ${fieldName}.roomAdmissionAuthorization must be null`);
    }
    if (
        normalized.eventKind === 'owner_role_transition'
        && (
            normalized.ownerRoleTransitionSignature === null
            || normalized.ownerRoleTransitionSignerCertificateChain === null
        )
    ) {
        throw new Error(`[MLSGroupManager] ${fieldName} owner-role transition proof is required`);
    }
    if (
        normalized.eventKind !== 'owner_role_transition'
        && (
            normalized.ownerRoleTransitionSignature !== null
            || normalized.ownerRoleTransitionSignerCertificateChain !== null
        )
    ) {
        throw new Error(`[MLSGroupManager] ${fieldName} carries proof for a non-owner transition`);
    }
    if (!PROTOCOL_CONTROL_EVENT_KINDS.has(normalized.eventKind)) {
        throw new Error(`[MLSGroupManager] ${fieldName}.eventKind is not a protocol-control event`);
    }
    if (normalized.visibleEventType !== null) {
        throw new Error(`[MLSGroupManager] ${fieldName}.visibleEventType must be null`);
    }
    if (normalized.visibleTargetEventId !== null) {
        throw new Error(`[MLSGroupManager] ${fieldName}.visibleTargetEventId must be null`);
    }
    if (normalized.retractedAt !== null || normalized.retractedBy !== null) {
        throw new Error(`[MLSGroupManager] ${fieldName} must not be retracted`);
    }
    return normalized;
}

export function normalizeKeyChangeNoticePlaintext(value, fieldName) {
    requireExactObject(value, ROOM_MLS_KEY_CHANGE_NOTICE_PLAINTEXT_FIELDS, fieldName);
    const payload = requireExactObject(value.payload, ROOM_MLS_KEY_CHANGE_NOTICE_PAYLOAD_FIELDS, `${fieldName}.payload`);
    const normalized = Object.freeze({
        version: requireString(value.version, `${fieldName}.version`),
        reason: requireString(value.reason, `${fieldName}.reason`),
        visibleNotice: requireString(value.visibleNotice, `${fieldName}.visibleNotice`),
        payload: Object.freeze({
            serverProfileId: requireString(payload.serverProfileId, `${fieldName}.payload.serverProfileId`),
            roomId: requireString(payload.roomId, `${fieldName}.payload.roomId`),
            mlsGroupId: requireString(payload.mlsGroupId, `${fieldName}.payload.mlsGroupId`),
            senderUserId: requireString(payload.senderUserId, `${fieldName}.payload.senderUserId`),
            senderDeviceId: requireString(payload.senderDeviceId, `${fieldName}.payload.senderDeviceId`),
            userIdentityGeneration: requireInteger(payload.userIdentityGeneration, `${fieldName}.payload.userIdentityGeneration`),
            senderDisplayName: requireNoticeSenderDisplayName(
                payload.senderDisplayName,
                `${fieldName}.payload.senderDisplayName`
            )
        })
    });
    if (normalized.version !== ROOM_MLS_PROTOCOL_CONTROL_EVENT_VERSION) {
        throw new Error(`[MLSGroupManager] ${fieldName}.version is unsupported`);
    }
    if (!ROOM_MLS_DEVICE_NOTICE_REASONS.has(normalized.reason)) {
        throw new Error(`[MLSGroupManager] ${fieldName}.reason is unsupported`);
    }
    if (normalized.visibleNotice !== noticeTemplate(normalized.reason, normalized.payload.senderDisplayName)) {
        throw new Error(`[MLSGroupManager] ${fieldName}.visibleNotice does not match senderDisplayName`);
    }
    return normalized;
}

export function normalizeLocalRoomMlsDeviceNoticeEvent(event, fieldName) {
    requirePlainObject(event, fieldName);
    return Object.freeze({
        eventId: requireInteger(event.eventId, `${fieldName}.eventId`),
        serverProfileId: requireString(event.serverProfileId, `${fieldName}.serverProfileId`),
        roomId: requireString(event.roomId, `${fieldName}.roomId`),
        mlsGroupId: requireString(event.mlsGroupId, `${fieldName}.mlsGroupId`),
        groupSequence: requireInteger(event.groupSequence, `${fieldName}.groupSequence`),
        epoch: requireInteger(event.epoch, `${fieldName}.epoch`),
        eventKind: requireString(event.eventKind, `${fieldName}.eventKind`),
        visibleEventType: requireNullableString(event.visibleEventType, `${fieldName}.visibleEventType`),
        senderUserId: requireString(event.senderUserId, `${fieldName}.senderUserId`),
        senderDeviceId: requireString(event.senderDeviceId, `${fieldName}.senderDeviceId`),
        clientEventId: requireString(event.clientEventId, `${fieldName}.clientEventId`),
        authenticatedData: requireString(event.authenticatedData, `${fieldName}.authenticatedData`)
    });
}

export function localDeviceNoticeClientEventKey(record) {
    return [
        record.senderUserId,
        record.senderDeviceId,
        record.clientEventId
    ].join('\u001f');
}

export function localDeviceNoticeMetadataKey(record) {
    return [
        record.serverProfileId,
        record.roomId,
        record.mlsGroupId,
        String(record.groupSequence),
        String(record.epoch),
        record.eventKind,
        record.senderUserId,
        record.senderDeviceId,
        record.clientEventId,
        record.authenticatedData
    ].join('\u001f');
}

export function localDeviceNoticeComparableRecord(record) {
    return JSON.stringify({
        serverProfileId: record.serverProfileId,
        roomId: record.roomId,
        mlsGroupId: record.mlsGroupId,
        groupSequence: record.groupSequence,
        epoch: record.epoch,
        eventKind: record.eventKind,
        senderUserId: record.senderUserId,
        senderDeviceId: record.senderDeviceId,
        clientEventId: record.clientEventId,
        authenticatedData: record.authenticatedData,
        plaintextJson: record.plaintextJson
    });
}

import { DECRYPTED_CACHE_EVENT_ANNOTATION_FIELDS } from '../../../shared/e2eeDeliveryContract.mjs';
import { ValidationRefusal } from '../clientRecordContract.js';
import { createSenderMismatchError } from './errors.js';
import {
    ROOM_MLS_KEY_CHANGE_NOTICE_EVENT_KIND,
    ROOM_MLS_KEY_CHANGE_NOTICE_REASON,
    ROOM_MLS_IDENTITY_REPLACEMENT_NOTICE_REASON,
    ROOM_MLS_DEVICE_NOTICE_REASONS,
    ROOM_MLS_PROTOCOL_CONTROL_EVENT_VERSION,
    AAD_FIELDS,
    ROOM_ADMISSION_AUTHENTICATED_DATA_FIELDS,
    APPLICATION_AUTHENTICATED_DATA_FIELDS,
    APPLICATION_EVENT_SEQUENCE_RESERVATION_FIELDS,
    ROOM_MLS_KEY_CHANGE_NOTICE_PLAINTEXT_FIELDS,
    ROOM_MLS_KEY_CHANGE_NOTICE_PAYLOAD_FIELDS,
    USER_DEVICE_IDENTITY_CHANGED_FIELDS,
    requirePlainObject,
    requireString,
    requireNoticeSenderDisplayName,
    requireNullableString,
    requireSafeInteger,
    requireArray,
    assertExactObjectFields,
    canonicalBase64UrlJson,
    assertNoLegacyRoomFields
} from './contracts.js';

export function noticeTemplate(reason, senderDisplayName) {
    const displayName = requireNoticeSenderDisplayName(senderDisplayName, 'senderDisplayName');
    if (reason === ROOM_MLS_KEY_CHANGE_NOTICE_REASON) {
        return `Security notice: encrypted chat keys changed for ${displayName} before rejoin.`;
    }
    if (reason === ROOM_MLS_IDENTITY_REPLACEMENT_NOTICE_REASON) {
        return `Security notice: encrypted chat identity replacement rekey by ${displayName}.`;
    }
    throw new Error('[ConversationCryptoManager] unsupported device notice reason');
}

export function normalizeCurrentUser(user) {
    requirePlainObject(user, 'currentUser');
    return Object.freeze({
        id: requireString(user.id, 'currentUser.id'),
        displayName: requireString(user.displayName, 'currentUser.displayName'),
        avatarUrl: requireNullableString(user.avatarUrl, 'currentUser.avatarUrl'),
        avatarVersion: user.avatarVersion ?? null,
        avatarHash: user.avatarHash ?? null,
        avatarMimeType: user.avatarMimeType ?? null,
        avatarFileSize: user.avatarFileSize ?? null,
        avatarUpdatedAt: user.avatarUpdatedAt ?? null
    });
}

export function normalizeStoredEvent(event) {
    requirePlainObject(event, 'encrypted event');
    assertNoLegacyRoomFields(event, 'encrypted event');
    const retractedAt = requireNullableString(event.retractedAt ?? null, 'event.retractedAt');
    const retractedBy = requireNullableString(event.retractedBy ?? null, 'event.retractedBy');
    if ((retractedAt === null) !== (retractedBy === null)) {
        throw new ValidationRefusal('record_invalid', '[ConversationCryptoManager] event retraction fields must be set together');
    }
    const eventKind = requireString(event.eventKind, 'event.eventKind');
    const roomAdmissionAuthorization = eventKind === 'mls_commit'
        ? (event.roomAdmissionAuthorization === null
            ? null
            : requirePlainObject(
                event.roomAdmissionAuthorization,
                'event.roomAdmissionAuthorization'
            ))
        : null;
    if (
        eventKind !== 'mls_commit'
        && event.roomAdmissionAuthorization !== null
        && event.roomAdmissionAuthorization !== undefined
    ) {
        throw new ValidationRefusal('record_invalid', '[ConversationCryptoManager] only MLS commits may carry room admission authorization');
    }
    const ownerRoleTransitionSignature = eventKind === 'owner_role_transition'
        ? requireString(event.ownerRoleTransitionSignature, 'event.ownerRoleTransitionSignature')
        : null;
    const ownerRoleTransitionSignerCertificateChain = eventKind === 'owner_role_transition'
        ? Object.freeze(requireArray(
            event.ownerRoleTransitionSignerCertificateChain,
            'event.ownerRoleTransitionSignerCertificateChain'
        ).map((entry, index) => Object.freeze({
            ...requirePlainObject(
                entry,
                `event.ownerRoleTransitionSignerCertificateChain[${index}]`
            )
        })))
        : null;
    if (
        eventKind !== 'owner_role_transition'
        && (
            (event.ownerRoleTransitionSignature !== null
                && event.ownerRoleTransitionSignature !== undefined)
            || (event.ownerRoleTransitionSignerCertificateChain !== null
                && event.ownerRoleTransitionSignerCertificateChain !== undefined)
        )
    ) {
        throw new ValidationRefusal('record_invalid', '[ConversationCryptoManager] non-transition event carries owner-role transition proof');
    }
    return Object.freeze({
        eventId: requireSafeInteger(event.eventId, 'event.eventId', { min: 1 }),
        serverProfileId: requireString(event.serverProfileId, 'event.serverProfileId'),
        roomId: requireString(event.roomId, 'event.roomId'),
        mlsGroupId: requireString(event.mlsGroupId, 'event.mlsGroupId'),
        groupSequence: requireSafeInteger(event.groupSequence, 'event.groupSequence', { min: 1 }),
        epoch: requireSafeInteger(event.epoch, 'event.epoch'),
        eventKind,
        visibleEventType: requireNullableString(event.visibleEventType, 'event.visibleEventType'),
        visibleTargetEventId: event.visibleTargetEventId === null
            ? null
            : requireSafeInteger(event.visibleTargetEventId, 'event.visibleTargetEventId', { min: 1 }),
        visibleTargetAttachmentId: requireNullableString(
            event.visibleTargetAttachmentId,
            'event.visibleTargetAttachmentId'
        ),
        retractedAt,
        retractedBy,
        senderUserId: requireString(event.senderUserId, 'event.senderUserId'),
        senderDeviceId: requireString(event.senderDeviceId, 'event.senderDeviceId'),
        recipientDeviceId: requireNullableString(event.recipientDeviceId, 'event.recipientDeviceId'),
        clientEventId: requireString(event.clientEventId, 'event.clientEventId'),
        mlsMessage: retractedAt === null
            ? requireString(event.mlsMessage, 'event.mlsMessage')
            : null,
        authenticatedData: requireString(event.authenticatedData, 'event.authenticatedData'),
        authenticatedDataJson: event.authenticatedDataJson === undefined
            ? undefined
            : requirePlainObject(event.authenticatedDataJson, 'event.authenticatedDataJson'),
        roomAdmissionAuthorization,
        ownerRoleTransitionSignature,
        ownerRoleTransitionSignerCertificateChain,
        replayPreparedContext: requirePlainObject(event.replayPreparedContext, 'event.replayPreparedContext'),
        ciphersuite: event.ciphersuite === undefined
            ? undefined
            : requireString(event.ciphersuite, 'event.ciphersuite'),
        mlsProtocolVersion: event.mlsProtocolVersion === undefined
            ? undefined
            : requireString(event.mlsProtocolVersion, 'event.mlsProtocolVersion'),
        createdAt: requireString(event.createdAt, 'event.createdAt')
    });
}

export function projectDecryptedProfileCacheEvent(event) {
    const stored = normalizeStoredEvent(event);
    return Object.freeze({
        eventId: stored.eventId,
        serverProfileId: stored.serverProfileId,
        roomId: stored.roomId,
        mlsGroupId: stored.mlsGroupId,
        groupSequence: stored.groupSequence,
        epoch: stored.epoch,
        eventKind: stored.eventKind,
        visibleEventType: stored.visibleEventType,
        visibleTargetEventId: stored.visibleTargetEventId,
        visibleTargetAttachmentId: stored.visibleTargetAttachmentId,
        retractedAt: stored.retractedAt,
        retractedBy: stored.retractedBy,
        senderUserId: stored.senderUserId,
        senderDeviceId: stored.senderDeviceId,
        recipientDeviceId: stored.recipientDeviceId,
        clientEventId: stored.clientEventId,
        mlsMessage: stored.mlsMessage,
        authenticatedData: stored.authenticatedData,
        roomAdmissionAuthorization: stored.roomAdmissionAuthorization,
        ownerRoleTransitionSignature: stored.ownerRoleTransitionSignature,
        ownerRoleTransitionSignerCertificateChain: stored.ownerRoleTransitionSignerCertificateChain,
        replayPreparedContext: stored.replayPreparedContext,
        createdAt: stored.createdAt
    });
}

export function canonicalizeDecryptedProfileCacheEvent(event) {
    const input = { ...event };
    for (const field of DECRYPTED_CACHE_EVENT_ANNOTATION_FIELDS) input[field] = {};
    const identity = { ...projectDecryptedProfileCacheEvent(input) };
    for (const field of DECRYPTED_CACHE_EVENT_ANNOTATION_FIELDS) delete identity[field];
    return Object.freeze(identity);
}

export function parseJson(value, fieldName) {
    try {
        return JSON.parse(value);
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${fieldName} must be JSON`);
    }
}

export function decodeBase64UrlJson(value, fieldName) {
    if (typeof value !== 'string') throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${fieldName} must be a string`);
    const normalized = requireString(value, fieldName);
    const padded = normalized.replace(/-/g, '+').replace(/_/g, '/').padEnd(
        Math.ceil(normalized.length / 4) * 4,
        '='
    );
    let binary;
    try {
        binary = atob(padded);
    } catch (error) {
        if (!(error instanceof DOMException) || error.name !== 'InvalidCharacterError') throw error;
        throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${fieldName} must be base64url JSON`);
    }
    return parseJson(new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0))), fieldName);
}

export function normalizeKeyChangeNoticePayload(value, fieldName) {
    assertExactObjectFields(value, ROOM_MLS_KEY_CHANGE_NOTICE_PAYLOAD_FIELDS, fieldName);
    return Object.freeze({
        serverProfileId: requireString(value.serverProfileId, `${fieldName}.serverProfileId`),
        roomId: requireString(value.roomId, `${fieldName}.roomId`),
        mlsGroupId: requireString(value.mlsGroupId, `${fieldName}.mlsGroupId`),
        senderUserId: requireString(value.senderUserId, `${fieldName}.senderUserId`),
        senderDeviceId: requireString(value.senderDeviceId, `${fieldName}.senderDeviceId`),
        userIdentityGeneration: requireSafeInteger(value.userIdentityGeneration, `${fieldName}.userIdentityGeneration`, { min: 1 }),
        senderDisplayName: requireNoticeSenderDisplayName(value.senderDisplayName, `${fieldName}.senderDisplayName`)
    });
}

export function normalizeKeyChangeNoticePlaintext(value, fieldName) {
    assertExactObjectFields(value, ROOM_MLS_KEY_CHANGE_NOTICE_PLAINTEXT_FIELDS, fieldName);
    assertExactObjectFields(value.payload, ROOM_MLS_KEY_CHANGE_NOTICE_PAYLOAD_FIELDS, `${fieldName}.payload`);
    const normalized = Object.freeze({
        version: requireString(value.version, `${fieldName}.version`),
        reason: requireString(value.reason, `${fieldName}.reason`),
        visibleNotice: requireString(value.visibleNotice, `${fieldName}.visibleNotice`),
        payload: normalizeKeyChangeNoticePayload(value.payload, `${fieldName}.payload`)
    });
    if (normalized.version !== ROOM_MLS_PROTOCOL_CONTROL_EVENT_VERSION) {
        throw new Error(`[ConversationCryptoManager] ${fieldName}.version is unsupported`);
    }
    if (!ROOM_MLS_DEVICE_NOTICE_REASONS.has(normalized.reason)) {
        throw new Error(`[ConversationCryptoManager] ${fieldName}.reason is unsupported`);
    }
    if (normalized.visibleNotice !== noticeTemplate(normalized.reason, normalized.payload.senderDisplayName)) {
        throw new Error(`[ConversationCryptoManager] ${fieldName}.visibleNotice does not match senderDisplayName`);
    }
    return normalized;
}

function normalizeStoredAuthenticatedData(event, fields, fieldName) {
    const aad = decodeBase64UrlJson(event.authenticatedData, fieldName);
    assertExactObjectFields(aad, fields, fieldName);
    if (canonicalBase64UrlJson(aad, fields) !== event.authenticatedData) {
        throw new Error(`[ConversationCryptoManager] ${fieldName} must be canonical JSON bytes`);
    }
    const normalized = Object.freeze({
        protocol: requireString(aad.protocol, `${fieldName}.protocol`),
        serverProfileId: requireString(aad.serverProfileId, `${fieldName}.serverProfileId`),
        roomId: requireString(aad.roomId, `${fieldName}.roomId`),
        mlsGroupId: requireString(aad.mlsGroupId, `${fieldName}.mlsGroupId`),
        groupSequence: requireSafeInteger(aad.groupSequence, `${fieldName}.groupSequence`, { min: 1 }),
        epoch: requireSafeInteger(aad.epoch, `${fieldName}.epoch`),
        eventKind: requireString(aad.eventKind, `${fieldName}.eventKind`),
        senderUserId: requireString(aad.senderUserId, `${fieldName}.senderUserId`),
        senderDeviceId: requireString(aad.senderDeviceId, `${fieldName}.senderDeviceId`),
        clientEventId: requireString(aad.clientEventId, `${fieldName}.clientEventId`),
        ...(fields === ROOM_ADMISSION_AUTHENTICATED_DATA_FIELDS
            ? {
                admissionAuthorizationId: requireString(
                    aad.admissionAuthorizationId,
                    `${fieldName}.admissionAuthorizationId`
                ),
                admissionAuthorizationHash: requireString(
                    aad.admissionAuthorizationHash,
                    `${fieldName}.admissionAuthorizationHash`
                )
            }
            : {}),
        createdAt: requireString(aad.createdAt, `${fieldName}.createdAt`)
    });
    for (const field of [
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
    ]) {
        if (normalized[field] !== event[field]) {
            if (field === 'senderUserId' || field === 'senderDeviceId') {
                throw createSenderMismatchError(`[ConversationCryptoManager] ${fieldName}.${field} does not match event`);
            }
            throw new Error(`[ConversationCryptoManager] ${fieldName}.${field} does not match event`);
        }
    }
    return normalized;
}

export function normalizeBaseStoredAuthenticatedData(event, fieldName = 'event.authenticatedData') {
    return normalizeStoredAuthenticatedData(event, AAD_FIELDS, fieldName);
}

export function normalizeCommitStoredAuthenticatedData(event, fieldName = 'event.authenticatedData') {
    const aad = decodeBase64UrlJson(event.authenticatedData, fieldName);
    const hasAdmissionAuthorizationFields = Object.hasOwn(aad, 'admissionAuthorizationId')
        || Object.hasOwn(aad, 'admissionAuthorizationHash');
    return normalizeStoredAuthenticatedData(
        event,
        hasAdmissionAuthorizationFields ? ROOM_ADMISSION_AUTHENTICATED_DATA_FIELDS : AAD_FIELDS,
        fieldName
    );
}

export function normalizeProtocolControlAuthenticatedData(event) {
    const normalized = normalizeBaseStoredAuthenticatedData(
        event,
        'protocolControlEvent.authenticatedData'
    );
    if (normalized.eventKind !== ROOM_MLS_KEY_CHANGE_NOTICE_EVENT_KIND) {
        throw new Error('[ConversationCryptoManager] protocol-control notice AAD eventKind is unsupported');
    }
    return normalized;
}

export function normalizeUserDeviceIdentityChangedData(data) {
    const object = assertExactObjectFields(
        data,
        USER_DEVICE_IDENTITY_CHANGED_FIELDS,
        'e2eeUserDeviceIdentityChanged.data'
    );
    const affectedRoomIds = requireArray(object.affectedRoomIds, 'e2eeUserDeviceIdentityChanged.affectedRoomIds')
        .map((roomId, index) => requireString(roomId, `e2eeUserDeviceIdentityChanged.affectedRoomIds[${index}]`));
    const revokedDeviceIds = requireArray(object.revokedDeviceIds, 'e2eeUserDeviceIdentityChanged.revokedDeviceIds')
        .map((deviceId, index) => requireString(deviceId, `e2eeUserDeviceIdentityChanged.revokedDeviceIds[${index}]`));
    requirePlainObject(object.device, 'e2eeUserDeviceIdentityChanged.device');
    if (object.previousUserIdentityRoot !== null) {
        requirePlainObject(object.previousUserIdentityRoot, 'e2eeUserDeviceIdentityChanged.previousUserIdentityRoot');
    }
    requirePlainObject(object.activeUserIdentityRoot, 'e2eeUserDeviceIdentityChanged.activeUserIdentityRoot');
    if (object.localUser !== true && object.localUser !== false) {
        throw new Error('[ConversationCryptoManager] e2eeUserDeviceIdentityChanged.localUser must be a boolean');
    }
    return Object.freeze({
        serverProfileId: requireString(object.serverProfileId, 'e2eeUserDeviceIdentityChanged.serverProfileId'),
        userId: requireString(object.userId, 'e2eeUserDeviceIdentityChanged.userId'),
        device: object.device,
        revokedDeviceIds: Object.freeze(revokedDeviceIds),
        affectedRoomIds: Object.freeze(affectedRoomIds),
        previousUserIdentityRoot: object.previousUserIdentityRoot,
        activeUserIdentityRoot: object.activeUserIdentityRoot,
        localUser: object.localUser
    });
}

export function rehydrateHistoryPageEvents(data) {
    const identityAuthorities = requireArray(data.identityAuthorities, 'history page identityAuthorities');
    return requireArray(data.events, 'history page events').map((event, eventIndex) => {
        const ref = event?.replayPreparedContext?.identityAuthorityRef;
        if (ref === undefined) {
            return event;
        }
        const index = requireSafeInteger(ref, `events[${eventIndex}].replayPreparedContext.identityAuthorityRef`, { min: 0, max: identityAuthorities.length - 1 });
        const { identityAuthorityRef: _identityAuthorityRef, ...replayPreparedContext } = event.replayPreparedContext;
        return {
            ...event,
            replayPreparedContext: {
                ...replayPreparedContext,
                identityAuthority: requirePlainObject(identityAuthorities[index], `history page identityAuthorities[${index}]`)
            }
        };
    });
}

export function normalizeHistoryPageReadState(readState) {
    const normalized = requirePlainObject(readState, 'history page readState');
    assertExactObjectFields(normalized, ['lastReadEventId', 'unreadCount'], 'history page readState');
    const lastReadEventId = normalized.lastReadEventId === null
        ? null
        : requireString(normalized.lastReadEventId, 'history page readState.lastReadEventId');
    return {
        lastReadEventId,
        unreadCount: requireSafeInteger(normalized.unreadCount, 'history page readState.unreadCount', { min: 0 })
    };
}

export function parseStoredAuthenticatedData(authenticatedData, fieldName) {
    const normalized = requireString(authenticatedData, fieldName);
    const parsed = decodeBase64UrlJson(normalized, fieldName);
    assertExactObjectFields(parsed, APPLICATION_AUTHENTICATED_DATA_FIELDS, fieldName);
    const aad = Object.freeze({
        protocol: requireString(parsed.protocol, `${fieldName}.protocol`),
        serverProfileId: requireString(parsed.serverProfileId, `${fieldName}.serverProfileId`),
        roomId: requireString(parsed.roomId, `${fieldName}.roomId`),
        mlsGroupId: requireString(parsed.mlsGroupId, `${fieldName}.mlsGroupId`),
        groupSequence: requireSafeInteger(parsed.groupSequence, `${fieldName}.groupSequence`, { min: 1 }),
        epoch: requireSafeInteger(parsed.epoch, `${fieldName}.epoch`),
        eventKind: requireString(parsed.eventKind, `${fieldName}.eventKind`),
        visibleEventType: requireNullableString(parsed.visibleEventType, `${fieldName}.visibleEventType`),
        visibleTargetEventId: parsed.visibleTargetEventId === null
            ? null
            : requireSafeInteger(parsed.visibleTargetEventId, `${fieldName}.visibleTargetEventId`, { min: 1 }),
        visibleTargetAttachmentId: requireNullableString(
            parsed.visibleTargetAttachmentId,
            `${fieldName}.visibleTargetAttachmentId`
        ),
        senderUserId: requireString(parsed.senderUserId, `${fieldName}.senderUserId`),
        senderDeviceId: requireString(parsed.senderDeviceId, `${fieldName}.senderDeviceId`),
        clientEventId: requireString(parsed.clientEventId, `${fieldName}.clientEventId`),
        createdAt: requireString(parsed.createdAt, `${fieldName}.createdAt`)
    });
    if (canonicalBase64UrlJson(aad, APPLICATION_AUTHENTICATED_DATA_FIELDS) !== normalized) {
        throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${fieldName} must be canonical JSON bytes`);
    }
    return aad;
}

export function normalizeApplicationEventSequenceReservation(data, expected) {
    assertExactObjectFields(data, APPLICATION_EVENT_SEQUENCE_RESERVATION_FIELDS, 'application event sequence reservation');
    const reservation = {
        serverProfileId: requireString(data.serverProfileId, 'reservation.serverProfileId'),
        reservationId: requireString(data.reservationId, 'reservation.reservationId'),
        roomId: requireString(data.roomId, 'reservation.roomId'),
        mlsGroupId: requireString(data.mlsGroupId, 'reservation.mlsGroupId'),
        groupSequence: requireSafeInteger(data.groupSequence, 'reservation.groupSequence', { min: 1 }),
        epoch: requireSafeInteger(data.epoch, 'reservation.epoch'),
        clientEventId: requireString(data.clientEventId, 'reservation.clientEventId'),
        senderDeviceId: requireString(data.senderDeviceId, 'reservation.senderDeviceId'),
        expiresAt: requireString(data.expiresAt, 'reservation.expiresAt'),
        replayPreparedContext: requirePlainObject(data.replayPreparedContext, 'reservation.replayPreparedContext')
    };
    if (
        reservation.serverProfileId !== expected.serverProfileId ||
        reservation.roomId !== expected.roomId ||
        reservation.mlsGroupId !== expected.mlsGroupId ||
        reservation.clientEventId !== expected.clientEventId ||
        reservation.senderDeviceId !== expected.senderDeviceId
    ) {
        throw new Error('[ConversationCryptoManager] application event sequence reservation does not match request');
    }
    const replayGroupContext = requirePlainObject(
        reservation.replayPreparedContext.groupContext,
        'reservation.replayPreparedContext.groupContext'
    );
    if (
        replayGroupContext.serverProfileId !== reservation.serverProfileId ||
        replayGroupContext.roomId !== reservation.roomId ||
        replayGroupContext.mlsGroupId !== reservation.mlsGroupId
    ) {
        throw new Error('[ConversationCryptoManager] application event sequence reservation groupContext does not match');
    }
    const identityAuthority = requirePlainObject(
        reservation.replayPreparedContext.identityAuthority,
        'reservation.replayPreparedContext.identityAuthority'
    );
    if (
        identityAuthority.serverProfileId !== reservation.serverProfileId ||
        identityAuthority.roomId !== reservation.roomId
    ) {
        throw new Error('[ConversationCryptoManager] application event sequence reservation identityAuthority does not match');
    }
    if (!Array.isArray(identityAuthority.devices)) {
        throw new Error('[ConversationCryptoManager] application event sequence reservation identityAuthority.devices must be an array');
    }
    return Object.freeze({
        ...reservation,
        replayPreparedContext: Object.freeze({
            ...reservation.replayPreparedContext,
            groupContext: replayGroupContext,
            identityAuthority
        })
    });
}


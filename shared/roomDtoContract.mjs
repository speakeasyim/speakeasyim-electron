import { parseBase64UrlId, parseUuidId, parseBetterAuthId, parsePeerId, parseMediaRoomId, parseSequenceIdText } from './idFamilyContract.mjs';
import {
    assertNoForbiddenRoomDTOFields
} from './roomDtoForbiddenFields.mjs';

export const CLIENT_ROOM_DTO_FIELDS = Object.freeze([
    'roomId',
    'name',
    'roomType',
    'encryptionMode',
    'maxFileSize',
    'isPrivate',
    'privateRoomKind',
    'members',
    'canJoin',
    'peerCount',
    'peers'
]);

export const ADMIN_ROOM_DTO_FIELDS = Object.freeze([
    'roomId',
    'name',
    'roomType',
    'maxFileSize',
    'isPrivate',
    'privateRoomKind',
    'maxParticipants',
    'memberCount',
    'occupancy',
    'createdAt'
]);

export const ROOM_MEMBER_DTO_FIELDS = Object.freeze([
    'userId',
    'displayName',
    'avatarUrl',
    'avatarVersion',
    'role',
    'membershipGeneration',
    'membershipEventId',
    'membershipLifecycleState'
]);

export const ROOM_MEMBER_ROLES = Object.freeze(['owner', 'admin', 'member']);

export const PRIVATE_ROOM_ADMISSION_BATCH_MAX = 100;
export const PRIVATE_ROOM_RESERVATION_INVITEE_MAX = 99;
export const PRIVATE_ROOM_RESERVATION_REQUEST_FIELDS = Object.freeze(['memberUserIds', 'name']);
export const ROOM_ATTACHMENT_AES_GCM_TAG_BYTES = 16;
export const ROOM_UPLOAD_CHUNK_BYTES = 1048576;
export const ROOM_ATTACHMENT_CHUNK_PLAINTEXT_BYTES = ROOM_UPLOAD_CHUNK_BYTES - ROOM_ATTACHMENT_AES_GCM_TAG_BYTES;
export const ROOM_UPLOAD_MAX_CHUNKS = 2 ** 31 - 1;
export const ROOM_ATTACHMENT_MAX_PLAINTEXT_BYTES_LIMIT = ROOM_UPLOAD_MAX_CHUNKS * ROOM_ATTACHMENT_CHUNK_PLAINTEXT_BYTES;
export function attachmentChunkCount(plaintextSize) {
    if (!Number.isSafeInteger(plaintextSize) || plaintextSize < 0 || plaintextSize > ROOM_ATTACHMENT_MAX_PLAINTEXT_BYTES_LIMIT) throw new TypeError('Invalid attachment plaintext size');
    return Math.max(1, Math.ceil(plaintextSize / ROOM_ATTACHMENT_CHUNK_PLAINTEXT_BYTES));
}
export function attachmentCiphertextSize(plaintextSize) {
    return plaintextSize + ROOM_ATTACHMENT_AES_GCM_TAG_BYTES * attachmentChunkCount(plaintextSize);
}

export function assertRoomMaxFileSize(value, label, ceiling) {
    if (!Number.isSafeInteger(ceiling) || ceiling < 1) throw new TypeError(`${label} ceiling must be a positive safe integer`);
    if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) {
        const error = new Error(`${label} must be between 1 and ${ceiling} bytes`);
        error.code = 'ROOM_MAX_FILE_SIZE_OUT_OF_RANGE';
        error.maxFileSizeCeilingBytes = ceiling;
        throw error;
    }
    return value;
}

export const ROOM_ATTACHMENT_MIN_PLAINTEXT_BYTES = 1024;
export const DEFAULT_ROOM_ATTACHMENT_MAX_PLAINTEXT_BYTES = 64 * 1024 * 1024;
export const PRIVATE_ROOM_PURGE_CONFIRMATION_VERSION = 'speakeasy-private-room-purge-confirmation-v1';
export const PRIVATE_ROOM_PURGE_CONFIRMATION_PAYLOAD_FIELDS = Object.freeze([
    'version',
    'roomId',
    'purgeOperationId',
    'actorUserId',
    'actorDeviceId',
    'zeroCryptoPredicateHash',
    'issuedAt',
    'expiresAt'
]);
export const PRIVATE_ROOM_PURGE_PROOF_FIELDS = Object.freeze(['canonicalPayload', 'deviceSignature']);
export const PREPARE_PRIVATE_ROOM_PURGE_REQUEST_FIELDS = Object.freeze(['roomId']);
export const PRIVATE_ROOM_PURGE_PREPARED_FIELDS = Object.freeze([
    'roomId',
    'purgeOperationId',
    'zeroCryptoPredicateHash',
    'expiresAt',
    'confirmationPayload',
    'wouldPurge'
]);
export const CONFIRM_PRIVATE_ROOM_PURGE_REQUEST_FIELDS = Object.freeze([
    'roomId',
    'purgeOperationId',
    'proof'
]);
export const PRIVATE_ROOM_PURGED_FIELDS = Object.freeze([
    'roomId',
    'purgeOperationId',
    'purged',
    'revokedAdmissionAuthorizationCount',
    'activeAppMemberCount',
    'activeMlsLeafCount'
]);

function assertExactRequiredObject(value, fields, label) {
    assertExactObject(value, fields, label);
    const missing = fields.filter((field) => !Object.prototype.hasOwnProperty.call(value, field));
    if (missing.length > 0) {
        throw new Error(`${label} is missing required field(s): ${missing.join(', ')}`);
    }
    return value;
}

function normalizeIsoTimestamp(value, label) {
    const normalized = normalizeRequiredString(value, label);
    const parsed = new Date(normalized);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== normalized) {
        throw new Error(`${label} must be a canonical ISO timestamp`);
    }
    return normalized;
}

export function assertPrivateRoomPurgeConfirmationPayload(value, label = 'PrivateRoomPurgeConfirmationPayload') {
    assertExactRequiredObject(value, PRIVATE_ROOM_PURGE_CONFIRMATION_PAYLOAD_FIELDS, label);
    if (value.version !== PRIVATE_ROOM_PURGE_CONFIRMATION_VERSION) {
        throw new Error(`${label}.version is unsupported`);
    }
    parseUuidId(value.roomId, `${label}.roomId`);
    parseUuidId(value.purgeOperationId, `${label}.purgeOperationId`);
    parseBetterAuthId(value.actorUserId, `${label}.actorUserId`);
    parseUuidId(value.actorDeviceId, `${label}.actorDeviceId`);
    normalizeRequiredString(value.zeroCryptoPredicateHash, `${label}.zeroCryptoPredicateHash`);
    const issuedAt = normalizeIsoTimestamp(value.issuedAt, `${label}.issuedAt`);
    const expiresAt = normalizeIsoTimestamp(value.expiresAt, `${label}.expiresAt`);
    if (new Date(expiresAt).getTime() <= new Date(issuedAt).getTime()) {
        throw new Error(`${label}.expiresAt must be after issuedAt`);
    }
    return value;
}

export function canonicalizePrivateRoomPurgeConfirmationPayload(value) {
    assertPrivateRoomPurgeConfirmationPayload(value);
    return JSON.stringify(Object.fromEntries(
        PRIVATE_ROOM_PURGE_CONFIRMATION_PAYLOAD_FIELDS.map((field) => [field, value[field]])
    ));
}

export function assertExactPrivateRoomPurgeProof(value, label = 'PrivateRoomPurgeProof') {
    assertExactRequiredObject(value, PRIVATE_ROOM_PURGE_PROOF_FIELDS, label);
    normalizeRequiredString(value.canonicalPayload, `${label}.canonicalPayload`);
    normalizeRequiredString(value.deviceSignature, `${label}.deviceSignature`);
    return value;
}

export function assertPreparePrivateRoomPurgeRequest(value, label = 'PreparePrivateRoomPurgeRequest') {
    assertExactRequiredObject(value, PREPARE_PRIVATE_ROOM_PURGE_REQUEST_FIELDS, label);
    parseUuidId(value.roomId, `${label}.roomId`);
    return value;
}

export function assertPrivateRoomPurgePreparedDTO(value, label = 'PrivateRoomPurgePreparedDTO') {
    assertExactRequiredObject(value, PRIVATE_ROOM_PURGE_PREPARED_FIELDS, label);
    parseUuidId(value.roomId, `${label}.roomId`);
    parseUuidId(value.purgeOperationId, `${label}.purgeOperationId`);
    normalizeRequiredString(value.zeroCryptoPredicateHash, `${label}.zeroCryptoPredicateHash`);
    normalizeIsoTimestamp(value.expiresAt, `${label}.expiresAt`);
    normalizeRequiredString(value.confirmationPayload, `${label}.confirmationPayload`);
    if (value.wouldPurge !== true) {
        throw new Error(`${label}.wouldPurge must be true`);
    }
    return value;
}

export function assertConfirmPrivateRoomPurgeRequest(value, label = 'ConfirmPrivateRoomPurgeRequest') {
    assertExactRequiredObject(value, CONFIRM_PRIVATE_ROOM_PURGE_REQUEST_FIELDS, label);
    parseUuidId(value.roomId, `${label}.roomId`);
    parseUuidId(value.purgeOperationId, `${label}.purgeOperationId`);
    assertExactPrivateRoomPurgeProof(value.proof, `${label}.proof`);
    return value;
}

export function assertPrivateRoomPurgedDTO(value, label = 'PrivateRoomPurgedDTO') {
    assertExactRequiredObject(value, PRIVATE_ROOM_PURGED_FIELDS, label);
    parseUuidId(value.roomId, `${label}.roomId`);
    parseUuidId(value.purgeOperationId, `${label}.purgeOperationId`);
    if (value.purged !== true) {
        throw new Error(`${label}.purged must be true`);
    }
    assertSafeNonNegativeInteger(value.revokedAdmissionAuthorizationCount, `${label}.revokedAdmissionAuthorizationCount`);
    assertSafeNonNegativeInteger(value.activeAppMemberCount, `${label}.activeAppMemberCount`);
    assertSafeNonNegativeInteger(value.activeMlsLeafCount, `${label}.activeMlsLeafCount`);
    return value;
}

export function normalizePrivateRoomAdmissionTargetUserIds(
    value,
    label = 'private room admission targetUserIds'
) {
    assertPrivateRoomAdmissionBatchSize(value, label);
    const normalized = value.map((entry, index) => {
        parseBetterAuthId(entry, `${label}[${index}]`);
        if (typeof entry !== 'string' || entry.length === 0 || entry.trim() !== entry) {
            throw new Error(`${label}[${index}] must be a canonical non-empty string`);
        }
        return entry;
    });
    if (new Set(normalized).size !== normalized.length) {
        throw new Error(`${label} must not contain duplicates`);
    }
    return normalized;
}

export function assertPrivateRoomAdmissionBatchSize(value, label) {
    if (!Array.isArray(value)) {
        throw new Error(`${label} must be an array`);
    }
    if (value.length === 0) {
        throw new Error(`${label} must be non-empty`);
    }
    if (value.length > PRIVATE_ROOM_ADMISSION_BATCH_MAX) {
        const error = new Error(`${label} must contain at most ${PRIVATE_ROOM_ADMISSION_BATCH_MAX} entries`);
        error.code = 'PRIVATE_ROOM_ADMISSION_BATCH_LIMIT_EXCEEDED';
        throw error;
    }
}

export function normalizePrivateRoomReservationRequest(value, label = 'PrivateRoomReservationRequest') {
    assertExactObject(value, PRIVATE_ROOM_RESERVATION_REQUEST_FIELDS, label);
    const missing = PRIVATE_ROOM_RESERVATION_REQUEST_FIELDS.filter(
        (field) => !Object.prototype.hasOwnProperty.call(value, field)
    );
    if (missing.length > 0) {
        throw new Error(`${label} is missing required field(s): ${missing.join(', ')}`);
    }
    if (!Array.isArray(value.memberUserIds)) {
        throw new Error(`${label}.memberUserIds must be an array`);
    }
    if (value.memberUserIds.length === 0 || value.memberUserIds.length > PRIVATE_ROOM_RESERVATION_INVITEE_MAX) {
        const error = new Error(`${label}.memberUserIds must contain 1 to ${PRIVATE_ROOM_RESERVATION_INVITEE_MAX} entries`);
        error.code = 'PRIVATE_ROOM_RESERVATION_INVITEE_LIMIT_EXCEEDED';
        throw error;
    }
    const memberUserIds = value.memberUserIds.map((userId, index) => {
        parseBetterAuthId(userId, `${label}.memberUserIds[${index}]`);
        if (typeof userId !== 'string' || userId.length === 0 || userId.trim() !== userId) {
            throw new Error(`${label}.memberUserIds[${index}] must be a canonical non-empty string`);
        }
        return userId;
    });
    if (new Set(memberUserIds).size !== memberUserIds.length) {
        throw new Error(`${label}.memberUserIds must not contain duplicates`);
    }
    if (memberUserIds.length === 1 && value.name !== null) {
        throw new Error(`${label}.name must be null for a direct conversation`);
    }
    if (
        memberUserIds.length > 1
        && (typeof value.name !== 'string' || value.name.length === 0 || value.name.trim() !== value.name)
    ) {
        throw new Error(`${label}.name must be a canonical non-empty string for a group conversation`);
    }
    return {
        memberUserIds,
        name: value.name
    };
}

export const ROOM_PEER_DTO_FIELDS = Object.freeze([
    'id',
    'userId',
    'displayName',
    'avatarUrl',
    'avatarVersion',
    'avatarHash',
    'producers'
]);

export const ROOM_PEER_PRODUCER_DTO_FIELDS = Object.freeze([
    'id',
    'kind',
    'appData'
]);

export const ROOM_PEER_ROSTER_DTO_FIELDS = Object.freeze([
    'roomId',
    'rosterRevision',
    'peers'
]);

export const CREATED_PEER_DTO_FIELDS = Object.freeze(['roomId', 'id']);
export const PEER_CLOSED_DTO_FIELDS = Object.freeze(['roomId', 'peerId', 'reason']);

export const PEER_CLOSED_RESPONSE_REASONS = Object.freeze(['peer-left', 'already-retired']);

export const PEER_CLOSED_REASONS = Object.freeze([
    ...PEER_CLOSED_RESPONSE_REASONS,
    'room-access-revoked',
    'private-room-member-removed',
    'private-room-member-left',
    'account-deletion-requested',
    'users-deleted',
    'device-revoked',
    'device-certificate-revoked',
    'device-trust-revoked',
    'identity-replaced',
    'identity-replacement-abandoned',
    'room-mls-leaf-removed'
]);

function assertExactObject(value, allowedFields, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${label} must be an object`);
    }

    const allowed = new Set(allowedFields);
    const unexpected = Object.keys(value).filter((fieldName) => !allowed.has(fieldName));
    if (unexpected.length > 0) {
        throw new Error(`${label} contains unsupported field(s): ${unexpected.join(', ')}`);
    }
}

function normalizeRequiredString(value, label) {
    const normalized = (value ?? '');
    if (!normalized) {
        throw new Error(`${label} is required`);
    }
    return normalized;
}

function assertNullableString(value, label) {
    if (value !== null && typeof value !== 'string') {
        throw new Error(`${label} must be a string or null`);
    }
    return value;
}

function assertSafeNonNegativeInteger(value, label) {
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error(`${label} must be a non-negative safe integer`);
    }
}

function assertSafePositiveInteger(value, label) {
    if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error(`${label} must be a positive safe integer`);
    }
}

function expectedEncryptionModeForRoomType(roomType) {
    if (roomType === 'voice') {
        return 'media_mls_v1';
    }
    if (roomType === 'text') {
        return 'mls_v2';
    }
    if (roomType === 'forum') {
        return 'plaintext_forum';
    }
    throw new Error(`Unsupported roomType for encryptionMode: ${roomType}`);
}

function assertNullableSafePositiveInteger(value, label) {
    if (value !== null && (!Number.isSafeInteger(value) || value <= 0)) {
        throw new Error(`${label} must be a positive safe integer or null`);
    }
}

export function assertExactRoomPeerProducerDTO(producer, label = 'RoomPeerProducerDTO') {
    assertExactObject(producer, ROOM_PEER_PRODUCER_DTO_FIELDS, label);
    parseUuidId(producer.id, `${label}.id`);
    normalizeRequiredString(producer.kind, `${label}.kind`);
    if (!Object.prototype.hasOwnProperty.call(producer, 'appData')) {
        throw new Error(`${label}.appData is required`);
    }
    if (!producer.appData || typeof producer.appData !== 'object' || Array.isArray(producer.appData)) {
        throw new Error(`${label}.appData must be an object`);
    }
    return producer;
}

export function assertExactRoomPeerDTO(peer, label = 'RoomPeerDTO') {
    assertExactObject(peer, ROOM_PEER_DTO_FIELDS, label);
    parsePeerId(peer.id, `${label}.id`);
    parseBetterAuthId(peer.userId, `${label}.userId`);
    normalizeRequiredString(peer.displayName, `${label}.displayName`);
    assertNullableString(peer.avatarUrl, `${label}.avatarUrl`);
    assertNullableSafePositiveInteger(peer.avatarVersion, `${label}.avatarVersion`);
    assertNullableString(peer.avatarHash, `${label}.avatarHash`);
    if (!Array.isArray(peer.producers)) {
        throw new Error(`${label}.producers must be an array`);
    }
    peer.producers.forEach((producer, index) => {
        assertExactRoomPeerProducerDTO(producer, `${label}.producers[${index}]`);
    });
    return peer;
}

export function assertExactRoomPeerRosterDTO(value, label = 'RoomPeerRosterDTO') {
    assertExactObject(value, ROOM_PEER_ROSTER_DTO_FIELDS, label);
    parseMediaRoomId(value.roomId, `${label}.roomId`);
    if (typeof value.roomId !== 'string' || value.roomId.trim() !== value.roomId) {
        throw new Error(`${label}.roomId must be a canonical string`);
    }
    assertSafePositiveInteger(value.rosterRevision, `${label}.rosterRevision`);
    if (!Array.isArray(value.peers)) {
        throw new Error(`${label}.peers must be an array`);
    }
    const peerIds = new Set();
    const producerIds = new Set();
    let previousPeerId = null;
    value.peers.forEach((peer, peerIndex) => {
        assertExactRoomPeerDTO(peer, `${label}.peers[${peerIndex}]`);
        if (typeof peer.id !== 'string' || peer.id.trim() !== peer.id) {
            throw new Error(`${label}.peer id must be a canonical string`);
        }
        if (peerIds.has(peer.id)) {
            throw new Error(`${label}.peers contains duplicate peer id ${peer.id}`);
        }
        if (previousPeerId !== null && previousPeerId.localeCompare(peer.id) >= 0) {
            throw new Error(`${label}.peers must be ordered by peer id`);
        }
        peerIds.add(peer.id);
        previousPeerId = peer.id;
        let previousProducerId = null;
        peer.producers.forEach((producer) => {
            if (typeof producer.id !== 'string' || producer.id.trim() !== producer.id) {
                throw new Error(`${label}.producer id must be a canonical string`);
            }
            if (producerIds.has(producer.id)) {
                throw new Error(`${label}.peers contains duplicate producer id ${producer.id}`);
            }
            if (previousProducerId !== null && previousProducerId.localeCompare(producer.id) >= 0) {
                throw new Error(`${label}.peer producers must be ordered by producer id`);
            }
            producerIds.add(producer.id);
            previousProducerId = producer.id;
        });
    });
    return value;
}

export function assertExactCreatedPeerDTO(value, label = 'CreatedPeerDTO') {
    assertExactRequiredObject(value, CREATED_PEER_DTO_FIELDS, label);
    parseMediaRoomId(value.roomId, `${label}.roomId`);
    parsePeerId(value.id, `${label}.id`);
    return value;
}

export function assertExactPeerClosedDTO(value, label = 'PeerClosedDTO') {
    assertExactObject(value, PEER_CLOSED_DTO_FIELDS, label);
    parseMediaRoomId(value.roomId, `${label}.roomId`);
    parsePeerId(value.peerId, `${label}.peerId`);
    for (const field of ['roomId', 'peerId']) {
        if (typeof value[field] !== 'string' || !value[field] || value[field].trim() !== value[field]) {
            throw new Error(`${label}.${field} must be a canonical non-empty string`);
        }
    }
    if (!PEER_CLOSED_REASONS.includes(value.reason)) {
        throw new Error(`${label}.reason must be one of ${PEER_CLOSED_REASONS.join(', ')}`);
    }
    return value;
}

export function assertExactRoomMemberDTO(member, label = 'RoomMemberDTO') {
    assertExactObject(member, ROOM_MEMBER_DTO_FIELDS, label);
    parseBetterAuthId(member.userId, `${label}.userId`);
    normalizeRequiredString(member.displayName, `${label}.displayName`);
    assertNullableString(member.avatarUrl, `${label}.avatarUrl`);
    assertNullableSafePositiveInteger(member.avatarVersion, `${label}.avatarVersion`);
    if (!ROOM_MEMBER_ROLES.includes(member.role)) {
        throw new Error(`${label}.role must be one of: ${ROOM_MEMBER_ROLES.join(', ')}`);
    }
    assertSafePositiveInteger(member.membershipGeneration, `${label}.membershipGeneration`);
    assertSafePositiveInteger(member.membershipEventId, `${label}.membershipEventId`);
    if (member.membershipLifecycleState !== 'active') {
        throw new Error(`${label}.membershipLifecycleState must be active`);
    }
    return member;
}

export function assertExactClientRoomDTO(room, label = 'ClientRoomDTO') {
    assertNoForbiddenRoomDTOFields(room, label, { recursive: false });
    assertExactObject(room, CLIENT_ROOM_DTO_FIELDS, label);
    parseUuidId(room.roomId, `${label}.roomId`);
    normalizeRequiredString(room.name, `${label}.name`);
    const roomType = normalizeRequiredString(room.roomType, `${label}.roomType`);
    const encryptionMode = normalizeRequiredString(room.encryptionMode, `${label}.encryptionMode`);
    if (encryptionMode !== expectedEncryptionModeForRoomType(roomType)) {
        throw new Error(`${label}.encryptionMode must be ${expectedEncryptionModeForRoomType(roomType)} for roomType ${roomType}`);
    }
    assertSafePositiveInteger(room.maxFileSize, `${label}.maxFileSize`);
    if (typeof room.isPrivate !== 'boolean') {
        throw new Error(`${label}.isPrivate must be a boolean`);
    }
    if (room.isPrivate) {
        if (room.privateRoomKind !== 'direct' && room.privateRoomKind !== 'private_group') {
            throw new Error(`${label}.privateRoomKind must be direct or private_group for a private room`);
        }
    } else if (room.privateRoomKind !== null) {
        throw new Error(`${label}.privateRoomKind must be null for a public room`);
    }
    if (!Array.isArray(room.members)) {
        throw new Error(`${label}.members must be an array`);
    }
    if (!room.isPrivate && room.members.length > 0) {
        throw new Error(`${label}.members must be empty for a public room`);
    }
    if (room.isPrivate && room.members.length === 0) {
        throw new Error(`${label}.members must be non-empty for a private room`);
    }
    room.members.forEach((member, index) => {
        assertExactRoomMemberDTO(member, `${label}.members[${index}]`);
    });
    if (typeof room.canJoin !== 'boolean') {
        throw new Error(`${label}.canJoin must be a boolean`);
    }
    assertSafeNonNegativeInteger(room.peerCount, `${label}.peerCount`);
    if (!Array.isArray(room.peers)) {
        throw new Error(`${label}.peers must be an array`);
    }
    if (room.peerCount !== room.peers.length) {
        throw new Error(`${label}.peerCount must equal peers.length`);
    }
    room.peers.forEach((peer, index) => {
        assertExactRoomPeerDTO(peer, `${label}.peers[${index}]`);
    });
    return room;
}

export function assertExactClientRoomDTOList(rooms, label = 'ClientRoomDTO[]') {
    if (!Array.isArray(rooms)) {
        throw new Error(`${label} must be an array`);
    }
    rooms.forEach((room, index) => {
        assertExactClientRoomDTO(room, `${label}[${index}]`);
    });
    return rooms;
}

export const REMOVED_ROOM_DTO_FIELDS = Object.freeze(['roomId', 'name', 'roomType', 'historyTransfer', 'retainedMailbox']);

export function assertExactRemovedRoomDTOList(value, label = 'RemovedRoomDTO[]') {
    if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
    const ids = new Set();
    value.forEach((room, index) => {
        const rowLabel = `${label}[${index}]`;
        assertExactObject(room, REMOVED_ROOM_DTO_FIELDS, rowLabel);
        parseUuidId(room.roomId, `${rowLabel}.roomId`);
        normalizeRequiredString(room.name, `${rowLabel}.name`);
        expectedEncryptionModeForRoomType(room.roomType);
        if (!['offered', 'not-available'].includes(room.historyTransfer)) throw new Error(`${rowLabel}.historyTransfer is invalid`);
        if (room.retainedMailbox !== null) {
            if (room.roomType !== 'text') throw new Error(`${rowLabel}.retainedMailbox requires a text room`);
            assertExactObject(room.retainedMailbox, ['mlsGroupId', 'throughEpoch', 'historyEndEventId'], `${rowLabel}.retainedMailbox`);
            parseSequenceIdText(room.retainedMailbox.historyEndEventId, `${rowLabel}.retainedMailbox.historyEndEventId`);
            parseBase64UrlId(room.retainedMailbox.mlsGroupId, `${rowLabel}.retainedMailbox.mlsGroupId`);
            if (!Number.isSafeInteger(room.retainedMailbox.throughEpoch) || room.retainedMailbox.throughEpoch < 0) {
                throw new Error(`${rowLabel}.retainedMailbox.throughEpoch must be a non-negative safe integer`);
            }
        }
        if (ids.has(room.roomId)) throw new Error(`${label} contains duplicate roomId`);
        ids.add(room.roomId);
    });
    return value;
}

export const LISTED_ROOMS_DTO_FIELDS = Object.freeze(['rooms', 'directoryRevision', 'removedRooms']);

export function assertExactListedRoomsDTO(value, label = 'ListedRoomsDTO') {
    assertExactObject(value, LISTED_ROOMS_DTO_FIELDS, label);
    assertExactClientRoomDTOList(value.rooms, `${label}.rooms`);
    assertSafePositiveInteger(value.directoryRevision, `${label}.directoryRevision`);
    assertExactRemovedRoomDTOList(value.removedRooms, `${label}.removedRooms`);
    return value;
}

export function assertExactAdminRoomDTO(room, label = 'AdminRoomDTO') {
    assertNoForbiddenRoomDTOFields(room, label, { recursive: false });
    assertExactObject(room, ADMIN_ROOM_DTO_FIELDS, label);
    parseUuidId(room.roomId, `${label}.roomId`);
    normalizeRequiredString(room.name, `${label}.name`);
    normalizeRequiredString(room.roomType, `${label}.roomType`);
    assertSafePositiveInteger(room.maxFileSize, `${label}.maxFileSize`);
    if (typeof room.isPrivate !== 'boolean') throw new Error(`${label}.isPrivate must be a boolean`);
    if (room.isPrivate ? !['direct', 'private_group'].includes(room.privateRoomKind) : room.privateRoomKind !== null) {
        throw new Error(`${label}.privateRoomKind does not match room privacy`);
    }
    assertSafeNonNegativeInteger(room.memberCount, `${label}.memberCount`);
    assertSafeNonNegativeInteger(room.occupancy, `${label}.occupancy`);
    normalizeRequiredString(room.createdAt, `${label}.createdAt`);
    return room;
}

export function assertExactAdminRoomDTOList(rooms, label = 'AdminRoomDTO[]') {
    if (!Array.isArray(rooms)) {
        throw new Error(`${label} must be an array`);
    }
    rooms.forEach((room, index) => {
        assertExactAdminRoomDTO(room, `${label}[${index}]`);
    });
    return rooms;
}

export function getClientRoomDTOFields() {
    return [...CLIENT_ROOM_DTO_FIELDS];
}

export function getAdminRoomDTOFields() {
    return [...ADMIN_ROOM_DTO_FIELDS];
}

export function getRoomMemberDTOFields() {
    return [...ROOM_MEMBER_DTO_FIELDS];
}

export function getRoomPeerDTOFields() {
    return [...ROOM_PEER_DTO_FIELDS];
}

export function getRoomPeerProducerDTOFields() {
    return [...ROOM_PEER_PRODUCER_DTO_FIELDS];
}

export const CONSUMER_RELATION_STATE_FIELDS = Object.freeze(['roomId', 'peerId', 'producerId', 'state', 'reason']);

export function assertExactConsumerRelationStateDTO(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)
        || Object.keys(data).length !== CONSUMER_RELATION_STATE_FIELDS.length
        || CONSUMER_RELATION_STATE_FIELDS.some(field => !Object.hasOwn(data, field))) {
        throw new TypeError('Consumer relation state requires exact fields');
    }
    parseMediaRoomId(data.roomId);
    parsePeerId(data.peerId);
    parseUuidId(data.producerId);
    if (!['retrying', 'ready'].includes(data.state) || !['temporary-failure', 'capacity-reached', null].includes(data.reason)
        || (data.state === 'ready') !== (data.reason === null)) throw new TypeError('Invalid consumer relation state');
    return data;
}

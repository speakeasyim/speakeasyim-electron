import { UPLOAD_CHUNK_STORED_FIELDS, normalizeUploadChunkStoredDTO } from '../../../shared/roomUploadChunkContract.mjs';
import { CONSUMER_RELATION_STATE_FIELDS, assertExactConsumerRelationStateDTO } from '../../../shared/roomDtoContract.mjs';
import { DEVICE_LINK_DECISION_FIELDS, assertSocketClientIds } from '../../../shared/socketClientIdContract.mjs';
import { SOUNDBOARD_SOUND_DELETED_DTO_FIELDS, assertExactSoundboardSoundDeletedDTO } from '../../../shared/soundboardContract.mjs';
import { MEDIA_OPERATION_REFUSAL_FIELDS, assertExactMediaOperationRefusal } from '../../../shared/mediaOperationRefusalContract.mjs';
import {
    AUTHORITY_TRANSITION_RESPONSE_FIELDS,
    AUTHORITY_TRANSITION_CHANGED_FIELDS,
    assertAuthorityTransitionResponse,
    assertAuthorityTransitionChanged
} from '../../../shared/roomAuthorityTransitionContract.mjs';
import {
    ROOM_OWNER_AUTHORITY_FIELDS,
    ROOM_OWNER_AUTHORITY_OWNER_FIELDS,
    ROOM_ADMISSION_OWNER_AUTHORITY_CHAIN_ENTRY_FIELDS,
    ROOM_AUTHORITY_HEAD_FIELDS,
    ROOM_LEAF_REMOVAL_REQUIRED_FIELDS,
    ROOM_MLS_STATE_PAGE_FIELDS,
    ROOM_MLS_STATE_ROSTER_PAGE_FIELDS,
    assertRoomMlsStatePage,
    assertRoomAuthorityHead,
    assertRoomLeafRemovalRequired,
    E2EE_ENCRYPTED_FILE_UPLOADED_FIELDS,
    E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
    ENCRYPTED_ROOM_UNDELIVERABLE_EVENT_FIELDS,
    ROOM_ADMISSION_AUTHORIZATION_EVIDENCE_FIELDS,
    ROOM_ADMISSION_JOIN_PREPARED_FIELDS,
    ROOM_ADMISSION_PENDING_ADD_JOIN_PREPARED_FIELDS,
    ROOM_AUTHORITY_RESPONSE_FIELDS,
    ROOM_AUTHORITY_RESPONSE_EVENTS,
    ROOM_AUTHORITY_PREPARED_TARGET_FIELDS
} from '../../../shared/e2eeDeliveryContract.mjs';
import {
    SERVER_DIAGNOSTICS_FEED_FIELDS,
    SERVER_DIAGNOSTICS_SAMPLER_FIELDS
} from '../../../shared/serverDiagnosticsContract.mjs';
import {
    LISTED_ROOMS_DTO_FIELDS,
    CREATED_PEER_DTO_FIELDS,
    PEER_CLOSED_DTO_FIELDS,
    ROOM_PEER_DTO_FIELDS,
    ROOM_PEER_PRODUCER_DTO_FIELDS,
    ROOM_PEER_ROSTER_DTO_FIELDS,
    assertExactListedRoomsDTO,
    assertExactRemovedRoomDTOList,
    assertExactCreatedPeerDTO,
    assertExactPeerClosedDTO,
    assertExactRoomPeerRosterDTO
} from '../../../shared/roomDtoContract.mjs';
import { ACCOUNT_DELETION_TASK_FIELDS } from '../../../shared/accountDeletionContract.mjs';
import {
    GHOST_CONSUMER_DTO_FIELDS,
    assertExactScreenShareVideoLayers,
    GHOST_WATCH_OPERATIONS,
    assertExactGhostWatchOperationResult,
    assertExactScreenWatchAdmissionResult,
    assertExactScreenWatchStopResult
} from '../../../shared/ghostConsumerDtoContract.mjs';
import { PRODUCED_FIELDS, assertExactProducedResult } from '../../../shared/mediaProduceContract.mjs';

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function hasOwn(value, key) {
    return Object.prototype.hasOwnProperty.call(value || {}, key);
}

function normalizeDirection(envelope) {
    const direction = String(envelope?.direction || '').trim().toLowerCase();
    if (direction === 'response' || direction === 'push') {
        return direction;
    }
    return envelope?.id !== undefined && envelope?.id !== null ? 'response' : 'push';
}

function findUnexpectedFields(value, allowedFields, path = '') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return [];
    }

    const allowed = new Set(allowedFields);
    return Object.keys(value)
        .filter((key) => !allowed.has(key))
        .map((key) => (path ? `${path}.${key}` : key));
}

function requireFields(dto, fields) {
    return fields.filter((field) => !hasOwn(dto, field));
}

function pickFields(source, fields) {
    return Object.fromEntries(fields
        .filter((field) => hasOwn(source, field))
        .map((field) => [field, source[field]]));
}

function normalizeAuthorityBoundResponse(data) {
    assertAuthorityTransitionResponse(data.authorityTransition);
    return data;
}

function createDescriptor(eventName, descriptor) {
    const isRoomAuthorityResponse = ROOM_AUTHORITY_RESPONSE_EVENTS.includes(eventName);
    const allowedFields = isRoomAuthorityResponse
        ? [...new Set([...descriptor.allowedFields, ...ROOM_AUTHORITY_RESPONSE_FIELDS])]
        : descriptor.allowedFields;
    const requiredFields = isRoomAuthorityResponse
        ? [...new Set([...descriptor.requiredFields, ...ROOM_AUTHORITY_RESPONSE_FIELDS])]
        : descriptor.requiredFields;
    return Object.freeze({
        eventName,
        canonicalName: descriptor.canonicalName,
        sourceDomain: descriptor.sourceDomain,
        directions: Object.freeze(descriptor.directions),
        allowedFields: Object.freeze(allowedFields),
        requiredFields: Object.freeze(requiredFields),
        nested: Object.freeze(descriptor.nested || {}),
        normalize: isRoomAuthorityResponse
            ? normalizeAuthorityBoundResponse
            : descriptor.normalize || ((data) => pickFields(data, allowedFields))
    });
}

const SOUND_DTO_FIELDS = Object.freeze([
    'soundId',
    'roomId',
    'name',
    'fileName',
    'mimeType',
    'fileSizeBytes',
    'durationMs',
    'uploadedBy',
    'createdAt',
    'updatedAt'
]);

const SOUNDBOARD_SETTINGS_DTO_FIELDS = Object.freeze([
    'roomId',
    'enabled',
    'maxSounds',
    'maxFileSizeBytes',
    'maxDurationMs',
    'allowedFormats',
    'cooldownMs',
    'updatedBy',
    'updatedAt'
]);

const SCREEN_SHARE_WATCHER_DTO_FIELDS = Object.freeze([
    'userId',
    'displayName',
    'peerId',
    'joinedAt'
]);
const E2EE_LINK_REQUEST_DTO_FIELDS = Object.freeze([
    'requestId',
    'userId',
    'requestingDeviceId',
    'requestingDevice',
    'verifierHash',
    'status',
    'approvedByDeviceId',
    'approvalSignature',
    'expiresAt',
    'createdAt',
    'decidedAt'
]);
const E2EE_DEVICE_DTO_FIELDS = Object.freeze([
    'deviceId',
    'userId',
    'deviceLabel',
    'identityPublicKey',
    'hpkePublicKey',
    'publicCredential',
    'rootDelegationCertificate',
    'deviceFingerprint',
    'trustState',
    'userIdentityPublicKey',
    'userIdentityGeneration',
    'identityEligibility',
    'linkedByDeviceId',
    'linkedAt',
    'createdAt',
    'lastSeenAt'
]);
const E2EE_ROOT_DELEGATION_CERTIFICATE_DTO_FIELDS = Object.freeze([
    'certificateHash',
    'userId',
    'rootGeneration',
    'subjectDeviceId',
    'subjectDevicePublicKey',
    'issuerDeviceId',
    'issuerCertificateHash',
    'capabilities',
    'canDelegate',
    'depth',
    'signedCertificate',
    'issuedAt',
    'revokedAt',
    'revocation',
    'createdAt'
]);
const E2EE_ROOM_SECURITY_NOTICE_DTO_FIELDS = Object.freeze([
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
const E2EE_HISTORY_TRANSFER_REQUEST_DTO_FIELDS = Object.freeze([
    'failureReason',
    'approvingDeviceId',
    'storedGrantChunkCount',
    'grantChunkCount',
    'recipientKeyHeader',
    'recipientKeySignature',
    'recipientImportedAt',
    'requestId',
    'transferKind',
    'roomId',
    'requesterUserId',
    'requesterDeviceId',
    'requesterDevice',
    'startEventId',
    'endEventId',
    'status',
    'decidedByUserId',
    'createdAt',
    'expiresAt',
    'decidedAt'
]);
const E2EE_HISTORY_TRANSFER_GRANT_DTO_FIELDS = Object.freeze([
    'grantId',
    'requestId',
    'senderUserId',
    'recipientDeviceId',
    'senderDeviceId',
    'grantChunkIndex',
    'grantChunkCount',
    'ciphertext',
    // The signed bytes the recipient verifies the approval against.
    'approvalHeader',
    'approvalSignature',
    'createdAt'
]);
const E2EE_SEND_TIMING_DIAGNOSTIC_FIELDS = Object.freeze([
    'transactionTotalMs',
    'transactionBeginMs',
    'transactionWorkMs',
    'transactionCommitMs',
    'roomAccessCheckMs',
    'trustedSenderCheckMs',
    'roomConversationCheckMs',
    'groupLockSelectMs',
    'activeSenderCheckMs',
    'authenticatedDataDecodeMs',
    'storeEventMs',
    'mailboxTargetSelectMs',
    'mailboxBulkInsertMs',
    'mailboxTargetDeviceCount',
    'mailboxDeliveryRowCount'
]);
const E2EE_EPHEMERAL_ROOM_EVENT_DTO_FIELDS = Object.freeze([
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'epoch',
    'eventKind',
    'visibleEventType',
    'senderUserId',
    'senderDeviceId',
    'ciphertext',
    'authenticatedData',
    'createdAt'
]);
const E2EE_RECOVERY_POLICY_DTO_FIELDS = Object.freeze([
    'source',
    'defaultMode',
    'defaultProviderId',
    'defaultProviderTrust',
    'defaultSecretKind',
    'defaultFailurePolicy',
    'defaultAuthGate',
    'defaultIdentityKeyMode',
    'defaultRotationAccessBehavior',
    'maxBackupBytes',
    'maxRetainedGenerations',
    'threshold',
    'defaultThresholdApprovalTtlHours',
    'updatedAt'
]);
const E2EE_RECOVERY_PROVIDER_DTO_FIELDS = Object.freeze([
    'providerId',
    'providerSlug',
    'providerKind',
    'displayName',
    'identityPublicKey',
    'keyFingerprint',
    'endpointUrl',
    'isEnabled',
    'healthState',
    'updatedAt'
]);
const E2EE_RECOVERY_SECRET_POLICY_DTO_FIELDS = Object.freeze([
    'secretKind',
    'secretFormat',
    'minLength',
    'maxLength'
]);
const E2EE_RECOVERY_FAILURE_POLICY_DTO_FIELDS = Object.freeze([
    'failurePolicy',
    'maxAttempts',
    'backoffSeconds'
]);
const E2EE_RECOVERY_RECORD_DTO_FIELDS = Object.freeze([
    'recordId',
    'serverProfileId',
    'recoveryMode',
    'providerId',
    'providerTrust',
    'secretKind',
    'failurePolicy',
    'authGate',
    'identityKeyMode',
    'rotationAccessBehavior',
    'backupQuotaBytes',
    'opaqueCredentialIdentifier',
    'state',
    'createdAt',
    'updatedAt'
]);
const E2EE_RECOVERY_ADMIN_RECORD_DTO_FIELDS = Object.freeze([
    ...E2EE_RECOVERY_RECORD_DTO_FIELDS,
    'userId'
]);
const E2EE_RECOVERY_BACKUP_DTO_FIELDS = Object.freeze([
    'recoveryProtocol',
    'serverProfileId',
    'backupId',
    'recordId',
    'recoveryGeneration',
    'recoveryMode',
    'ciphertextSizeBytes',
    'ciphertextSha256',
    'backupNonce',
    'aadSha256',
    'signedByDeviceId',
    'backupSignature',
    'retentionState',
    'createdAt',
    'compactedAt'
]);
const E2EE_ROOT_ESCROW_STATUS_DTO_FIELDS = Object.freeze([
    'serverProfileId',
    'rootGeneration',
    'hasActiveEscrowBlob'
]);
const E2EE_ROOT_ESCROW_DTO_FIELDS = Object.freeze([
    'id',
    'userId',
    'rootGeneration',
    'kdfProfile',
    'envelope',
    'createdAt',
    'rotatedOutAt'
]);
const E2EE_RECOVERY_CONSENT_DTO_FIELDS = Object.freeze([
    'consentId',
    'recordId',
    'consentKind',
    'oldValue',
    'newValue',
    'consentState',
    'createdAt',
    'decidedAt'
]);
const E2EE_RECOVERY_THRESHOLD_REQUEST_DTO_FIELDS = Object.freeze([
    'requestId',
    'recordId',
    'userId',
    'serverProfileId',
    'recoveryGeneration',
    'requestedApprovalTtlHours',
    'requestState',
    'createdAt',
    'expiresAt',
    'consumedAt'
]);
const E2EE_RECOVERY_THRESHOLD_APPROVAL_DTO_FIELDS = Object.freeze([
    'approvalId',
    'requestId',
    'recordId',
    'userId',
    'approvedByUserId',
    'approvalState',
    'createdAt',
    'expiresAt',
    'consumedAt',
    'revokedAt'
]);
const E2EE_RECOVERY_SECURITY_NOTICE_DTO_FIELDS = Object.freeze([
    'noticeId',
    'recordId',
    'noticeKind',
    'visibleNotice',
    'encryptedNoticeRef',
    'createdAt'
]);
const E2EE_RECOVERY_PROVIDER_CHECK_DTO_FIELDS = Object.freeze([
    'providerCheckId',
    'recordId',
    'userId',
    'providerId',
    'submittedByUserId',
    'checkKind',
    'checkState',
    'quorumK',
    'quorumN',
    'evidenceSha256',
    'providerAssertion',
    'createdAt'
]);
const E2EE_RECOVERY_PROVIDER_ASSERTION_DTO_FIELDS = Object.freeze([
    'assertionVersion',
    'providerId',
    'providerKind',
    'checkKind',
    'serverProfileId',
    'userId',
    'recordId',
    'recoveryGeneration',
    'decision',
    'quorumK',
    'quorumN',
    'evidenceSha256',
    'nonce',
    'issuedAt',
    'expiresAt',
    'signature'
]);
const E2EE_RECOVERY_PROVIDER_KEY_METADATA_DTO_FIELDS = Object.freeze([
    'providerId',
    'providerKind',
    'identityPublicKey',
    'keyFingerprint',
    'healthState'
]);
const E2EE_RECOVERED_DEVICE_DTO_FIELDS = Object.freeze([
    'serverProfileId',
    'recoveryRecordId',
    'recoveryGeneration',
    'recoveryId',
    'device',
    'replacement',
    'rooms',
    'previousUserIdentityRoot',
    'identityKeyMode',
    'replacementId',
    'revokedDeviceIds',
    'affectedRoomIds'
]);

const CONVERSATION_CALL_DTO_FIELDS = Object.freeze([
    'callId',
    'roomId',
    'roomType',
    'sfuRoomId',
    'title',
    'status',
    'startedByUserId',
    'startedAt',
    'participantUserIds',
    'ringingUserIds',
    'declinedUserIds',
    'unansweredUserIds',
    'revision'
]);

const JOINED_ROOM_DTO_FIELDS = Object.freeze([
    'roomId',
    'roomName',
    'roomType',
    'joined',
    'peers',
    'rosterRevision',
    'peer',
    'peerInfos',
    'message',
    'routerRtpCapabilities',
    'sendTransportOptions',
    'recvTransportOptions'
]);

function createConversationCallDescriptor(eventName, options = {}) {
    return createDescriptor(eventName, {
        canonicalName: 'ConversationCallDTO',
        sourceDomain: 'realtime-media',
        directions: ['response', 'push'],
        allowedFields: CONVERSATION_CALL_DTO_FIELDS,
        requiredFields: options.requiredFields || ['callId', 'roomId', 'roomType', 'sfuRoomId', 'title', 'status', 'revision']
    });
}

function createMediaDescriptor(eventName, options) {
    return createDescriptor(eventName, {
        canonicalName: options.canonicalName,
        sourceDomain: 'media',
        directions: options.directions || ['push'],
        allowedFields: options.allowedFields,
        requiredFields: options.requiredFields,
        nested: options.nested,
        normalize: options.normalize
    });
}

const DESCRIPTORS = Object.freeze({
    e2eeAuthorityTransition: createDescriptor('e2eeAuthorityTransition', {
        canonicalName: 'E2eeAuthorityTransitionDTO', sourceDomain: 'e2ee', directions: ['response'],
        allowedFields: [...new Set(Object.values(AUTHORITY_TRANSITION_RESPONSE_FIELDS).flat())],
        requiredFields: AUTHORITY_TRANSITION_RESPONSE_FIELDS.not_found,
        normalize: assertAuthorityTransitionResponse
    }),
    e2eeAuthorityTransitionChanged: createDescriptor('e2eeAuthorityTransitionChanged', {
        canonicalName: 'E2eeAuthorityTransitionChangedDTO', sourceDomain: 'e2ee', directions: ['push'],
        allowedFields: AUTHORITY_TRANSITION_CHANGED_FIELDS,
        requiredFields: AUTHORITY_TRANSITION_CHANGED_FIELDS,
        normalize: assertAuthorityTransitionChanged
    }),
    roomsChanged: createDescriptor('roomsChanged', {
        canonicalName: 'RoomsChangedDTO',
        sourceDomain: 'room',
        directions: ['push'],
        allowedFields: ['rooms', 'reason', 'roomId', 'producerId', 'directoryRevision', 'removedRooms'],
        requiredFields: ['rooms', 'directoryRevision', 'removedRooms'],
        normalize(data) {
            return {
                ...pickFields(data, ['reason', 'roomId', 'producerId', 'directoryRevision']),
                removedRooms: assertExactRemovedRoomDTOList(data.removedRooms).map(room => ({ ...room })),
                rooms: Array.isArray(data.rooms) ? data.rooms.map((room) => ({ ...room })) : null
            };
        }
    }),
    listedRooms: createDescriptor('listedRooms', {
        canonicalName: 'ListedRoomsDTO',
        sourceDomain: 'room',
        directions: ['response'],
        allowedFields: LISTED_ROOMS_DTO_FIELDS,
        requiredFields: LISTED_ROOMS_DTO_FIELDS,
        normalize: assertExactListedRoomsDTO
    }),
    roomDeleted: createDescriptor('roomDeleted', {
        canonicalName: 'RoomDeletedDTO',
        sourceDomain: 'room',
        directions: ['push'],
        allowedFields: ['roomId'],
        requiredFields: ['roomId']
    }),
    roomRenamed: createDescriptor('roomRenamed', {
        canonicalName: 'RoomRenamedDTO',
        sourceDomain: 'room',
        directions: ['push'],
        allowedFields: ['roomId', 'newName'],
        requiredFields: ['roomId', 'newName'],
        normalize(data) {
            if (typeof data.newName !== 'string') throw new TypeError('RoomRenamedDTO newName must be a string');
            return data;
        }
    }),
    serverMetadataUpdated: createDescriptor('serverMetadataUpdated', {
        canonicalName: 'ServerMetadataUpdatedDTO',
        sourceDomain: 'profile-session',
        directions: ['push'],
        allowedFields: ['server'],
        requiredFields: ['server']
    }),
    userAvatarUpdated: createDescriptor('userAvatarUpdated', {
        canonicalName: 'UserAvatarUpdatedDTO',
        sourceDomain: 'profile-session',
        directions: ['push'],
        allowedFields: [
            'userId',
            'avatarUrl',
            'avatarVersion',
            'avatarHash',
            'avatarMimeType',
            'avatarFileSize',
            'avatarUpdatedAt'
        ],
        requiredFields: ['userId', 'avatarUrl']
    }),
    userDisplayNameUpdated: createDescriptor('userDisplayNameUpdated', {
        canonicalName: 'UserDisplayNameUpdatedDTO',
        sourceDomain: 'profile-session',
        directions: ['push'],
        allowedFields: ['userId', 'displayName', 'previousDisplayName'],
        requiredFields: ['userId', 'displayName']
    }),
    e2eeDeviceState: createDescriptor('e2eeDeviceState', {
        canonicalName: 'E2eeDeviceStateDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'activeUserIdentityRoot', 'trustedDevices', 'pendingLinkRequests', 'pendingIdentityReplacement'],
        requiredFields: ['serverProfileId', 'activeUserIdentityRoot', 'trustedDevices', 'pendingLinkRequests', 'pendingIdentityReplacement'],
        nested: {
            pendingIdentityReplacement: { type: 'object', nullable: true, allowedFields: ['serverProfileId', 'replacement', 'rooms', 'device', 'previousUserIdentityRoot'], requiredFields: ['serverProfileId', 'replacement', 'rooms', 'device', 'previousUserIdentityRoot'] },
            trustedDevices: { type: 'array', allowedFields: E2EE_DEVICE_DTO_FIELDS, requiredFields: ['deviceId', 'userId', 'deviceLabel', 'identityPublicKey', 'hpkePublicKey', 'publicCredential', 'deviceFingerprint', 'trustState'] },
            pendingLinkRequests: { type: 'array', allowedFields: E2EE_LINK_REQUEST_DTO_FIELDS, requiredFields: E2EE_LINK_REQUEST_DTO_FIELDS }
        }
    }),
    e2eeDevicesListed: createDescriptor('e2eeDevicesListed', {
        canonicalName: 'E2eeDevicesListedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'devices', 'pendingLinkRequests'],
        requiredFields: ['serverProfileId', 'devices', 'pendingLinkRequests'],
        nested: {
            devices: { type: 'array', allowedFields: E2EE_DEVICE_DTO_FIELDS, requiredFields: ['deviceId', 'userId', 'deviceLabel', 'identityPublicKey', 'hpkePublicKey', 'publicCredential', 'deviceFingerprint', 'trustState'] },
            pendingLinkRequests: { type: 'array', allowedFields: E2EE_LINK_REQUEST_DTO_FIELDS, requiredFields: E2EE_LINK_REQUEST_DTO_FIELDS }
        }
    }),
    e2eeDeviceLinkRequestCreated: createDescriptor('e2eeDeviceLinkRequestCreated', {
        canonicalName: 'E2eeDeviceLinkRequestCreatedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: DEVICE_LINK_DECISION_FIELDS,
        requiredFields: DEVICE_LINK_DECISION_FIELDS,
        nested: {
            linkRequest: {
                type: 'object',
                nullable: true,
                allowedFields: E2EE_LINK_REQUEST_DTO_FIELDS,
                requiredFields: ['requestId', 'userId', 'requestingDeviceId', 'requestingDevice', 'verifierHash', 'status']
            },
            device: {
                type: 'object',
                nullable: true,
                allowedFields: E2EE_DEVICE_DTO_FIELDS,
                requiredFields: ['deviceId', 'userId', 'deviceLabel', 'identityPublicKey', 'hpkePublicKey', 'publicCredential', 'rootDelegationCertificate', 'deviceFingerprint', 'trustState']
            }
        }
    }),
    e2eeDeviceLinkDecision: createDescriptor('e2eeDeviceLinkDecision', {
        canonicalName: 'E2eeDeviceLinkDecisionDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: DEVICE_LINK_DECISION_FIELDS,
        requiredFields: DEVICE_LINK_DECISION_FIELDS,
        nested: {
            linkRequest: {
                type: 'object',
                nullable: true,
                allowedFields: E2EE_LINK_REQUEST_DTO_FIELDS,
                requiredFields: ['requestId', 'userId', 'requestingDeviceId', 'requestingDevice', 'verifierHash', 'status']
            },
            device: {
                type: 'object',
                nullable: true,
                allowedFields: E2EE_DEVICE_DTO_FIELDS,
                requiredFields: ['deviceId', 'userId', 'deviceLabel', 'identityPublicKey', 'hpkePublicKey', 'publicCredential', 'rootDelegationCertificate', 'deviceFingerprint', 'trustState']
            }
        }
    }),
    e2eeDeviceLinkRequestApproved: createDescriptor('e2eeDeviceLinkRequestApproved', {
        canonicalName: 'E2eeDeviceLinkRequestApprovedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: DEVICE_LINK_DECISION_FIELDS,
        requiredFields: DEVICE_LINK_DECISION_FIELDS,
        nested: {
            linkRequest: {
                type: 'object',
                nullable: true,
                allowedFields: E2EE_LINK_REQUEST_DTO_FIELDS,
                requiredFields: ['requestId', 'userId', 'requestingDeviceId', 'requestingDevice', 'verifierHash', 'status']
            },
            device: {
                type: 'object',
                nullable: true,
                allowedFields: E2EE_DEVICE_DTO_FIELDS,
                requiredFields: ['deviceId', 'userId', 'deviceLabel', 'identityPublicKey', 'hpkePublicKey', 'publicCredential', 'rootDelegationCertificate', 'deviceFingerprint', 'trustState']
            }
        }
    }),
    e2eeDeviceLinkRequestRejected: createDescriptor('e2eeDeviceLinkRequestRejected', {
        canonicalName: 'E2eeDeviceLinkRequestRejectedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: DEVICE_LINK_DECISION_FIELDS,
        requiredFields: DEVICE_LINK_DECISION_FIELDS,
        nested: {
            linkRequest: {
                type: 'object',
                nullable: true,
                allowedFields: E2EE_LINK_REQUEST_DTO_FIELDS,
                requiredFields: ['requestId', 'userId', 'requestingDeviceId', 'requestingDevice', 'verifierHash', 'status']
            },
            device: {
                type: 'object',
                nullable: true,
                allowedFields: E2EE_DEVICE_DTO_FIELDS,
                requiredFields: ['deviceId', 'userId', 'deviceLabel', 'identityPublicKey', 'hpkePublicKey', 'publicCredential', 'rootDelegationCertificate', 'deviceFingerprint', 'trustState']
            }
        }
    }),
    e2eeDeviceLinkRequestPending: createDescriptor('e2eeDeviceLinkRequestPending', {
        canonicalName: 'E2eeDeviceLinkRequestPendingDTO',
        sourceDomain: 'e2ee',
        directions: ['push'],
        allowedFields: ['serverProfileId', 'linkRequest'],
        requiredFields: ['serverProfileId', 'linkRequest'],
        nested: {
            linkRequest: {
                type: 'object',
                allowedFields: E2EE_LINK_REQUEST_DTO_FIELDS,
                requiredFields: ['requestId', 'userId', 'requestingDeviceId', 'requestingDevice', 'verifierHash', 'status']
            }
        }
    }),
    e2eeDeviceLinkRequestDecided: createDescriptor('e2eeDeviceLinkRequestDecided', {
        canonicalName: 'E2eeDeviceLinkRequestDecidedDTO',
        sourceDomain: 'e2ee',
        directions: ['push'],
        allowedFields: ['serverProfileId', 'linkRequest', 'device'],
        requiredFields: ['serverProfileId', 'linkRequest', 'device'],
        nested: {
            linkRequest: {
                type: 'object',
                allowedFields: E2EE_LINK_REQUEST_DTO_FIELDS,
                requiredFields: ['requestId', 'userId', 'requestingDeviceId', 'requestingDevice', 'verifierHash', 'status']
            },
            device: {
                type: 'object',
                nullable: true,
                allowedFields: E2EE_DEVICE_DTO_FIELDS,
                requiredFields: ['deviceId', 'userId', 'deviceLabel', 'identityPublicKey', 'hpkePublicKey', 'publicCredential', 'rootDelegationCertificate', 'deviceFingerprint', 'trustState']
            }
        }
    }),
    e2eeUserDeviceIdentityChanged: createDescriptor('e2eeUserDeviceIdentityChanged', {
        canonicalName: 'E2eeUserDeviceIdentityChangedDTO',
        sourceDomain: 'e2ee',
        directions: ['push'],
        allowedFields: ['serverProfileId', 'userId', 'device', 'revokedDeviceIds', 'affectedRoomIds', 'previousUserIdentityRoot', 'activeUserIdentityRoot', 'localUser'],
        requiredFields: ['serverProfileId', 'userId', 'device', 'revokedDeviceIds', 'affectedRoomIds', 'previousUserIdentityRoot', 'activeUserIdentityRoot', 'localUser'],
        nested: {
            device: {
                type: 'object',
                allowedFields: E2EE_DEVICE_DTO_FIELDS,
                requiredFields: ['deviceId', 'userId', 'deviceLabel', 'identityPublicKey', 'hpkePublicKey', 'publicCredential', 'deviceFingerprint', 'trustState']
            }
        }
    }),
    e2eeRootDelegationCertificateIssued: createDescriptor('e2eeRootDelegationCertificateIssued', {
        canonicalName: 'E2eeRootDelegationCertificateIssuedDTO',
        sourceDomain: 'e2ee',
        directions: ['push'],
        allowedFields: ['serverProfileId', 'userId', 'certificate'],
        requiredFields: ['serverProfileId', 'userId', 'certificate'],
        nested: {
            certificate: {
                type: 'object',
                allowedFields: E2EE_ROOT_DELEGATION_CERTIFICATE_DTO_FIELDS,
                requiredFields: E2EE_ROOT_DELEGATION_CERTIFICATE_DTO_FIELDS
            }
        }
    }),
    e2eeRootDelegationCertificateStored: createDescriptor('e2eeRootDelegationCertificateStored', {
        canonicalName: 'E2eeRootDelegationCertificateStoredDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'userId', 'certificate'],
        requiredFields: ['serverProfileId', 'userId', 'certificate'],
        nested: {
            certificate: {
                type: 'object',
                allowedFields: E2EE_ROOT_DELEGATION_CERTIFICATE_DTO_FIELDS,
                requiredFields: E2EE_ROOT_DELEGATION_CERTIFICATE_DTO_FIELDS
            }
        }
    }),
    e2eeRootDelegationCertificateRevoked: createDescriptor('e2eeRootDelegationCertificateRevoked', {
        canonicalName: 'E2eeRootDelegationCertificateRevokedDTO',
        sourceDomain: 'e2ee',
        directions: ['response', 'push'],
        allowedFields: ['serverProfileId', 'userId', 'certificateHash', 'revocation', 'revocationPending', 'pendingRemovalRoomIds'],
        requiredFields: ['serverProfileId', 'userId', 'certificateHash', 'revocation', 'revocationPending', 'pendingRemovalRoomIds'],
        nested: {
            revocation: {
                type: 'object',
                allowedFields: ['revocation', 'signature'],
                requiredFields: ['revocation', 'signature']
            }
        }
    }),
    e2eePendingDeviceRevocationsListed: createDescriptor('e2eePendingDeviceRevocationsListed', {
        canonicalName: 'E2eePendingDeviceRevocationsListedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'userId', 'pendingRevocations'],
        requiredFields: ['serverProfileId', 'userId', 'pendingRevocations'],
        nested: {
            pendingRevocations: {
                type: 'array',
                allowedFields: ['deviceId', 'pendingRemovalRoomIds'],
                requiredFields: ['deviceId', 'pendingRemovalRoomIds']
            }
        }
    }),
    e2eeRootDelegationCertificatesListed: createDescriptor('e2eeRootDelegationCertificatesListed', {
        canonicalName: 'E2eeRootDelegationCertificatesListedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'userId', 'activeRootGeneration', 'certificates'],
        requiredFields: ['serverProfileId', 'userId', 'activeRootGeneration', 'certificates'],
        nested: {
            certificates: {
                type: 'array',
                allowedFields: E2EE_ROOT_DELEGATION_CERTIFICATE_DTO_FIELDS,
                requiredFields: E2EE_ROOT_DELEGATION_CERTIFICATE_DTO_FIELDS
            }
        }
    }),
    e2eeEncryptedRoomEventCommitted: createDescriptor('e2eeEncryptedRoomEventCommitted', {
        canonicalName: 'E2eeEncryptedRoomEventCommittedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'roomId', 'mlsGroupId', 'event', 'mailboxTargetDeviceCount', 'mailboxDeliveryRowCount', 'timingDiagnostics'],
        requiredFields: ['serverProfileId', 'roomId', 'mlsGroupId', 'event', 'mailboxTargetDeviceCount', 'mailboxDeliveryRowCount'],
        nested: {
            event: {
                type: 'object',
                allowedFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
                requiredFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS
            },
            timingDiagnostics: {
                type: 'object',
                allowedFields: E2EE_SEND_TIMING_DIAGNOSTIC_FIELDS,
                requiredFields: E2EE_SEND_TIMING_DIAGNOSTIC_FIELDS
            }
        }
    }),
    e2eeEncryptedRoomEventSequenceReserved: createDescriptor('e2eeEncryptedRoomEventSequenceReserved', {
        canonicalName: 'E2eeEncryptedRoomEventSequenceReservedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'reservationId', 'roomId', 'mlsGroupId', 'groupSequence', 'epoch', 'clientEventId', 'senderDeviceId', 'expiresAt', 'replayPreparedContext'],
        requiredFields: ['serverProfileId', 'reservationId', 'roomId', 'mlsGroupId', 'groupSequence', 'epoch', 'clientEventId', 'senderDeviceId', 'expiresAt', 'replayPreparedContext']
    }),
    e2eeEncryptedRoomEventAvailable: createDescriptor('e2eeEncryptedRoomEventAvailable', {
        canonicalName: 'E2eeEncryptedRoomEventAvailableDTO',
        sourceDomain: 'e2ee',
        directions: ['push'],
        allowedFields: ['serverProfileId', 'event'],
        requiredFields: ['serverProfileId', 'event'],
        nested: {
            event: {
                type: 'object',
                allowedFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
                requiredFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS
            }
        }
    }),
    e2eeEphemeralRoomEvent: createDescriptor('e2eeEphemeralRoomEvent', {
        canonicalName: 'E2eeEphemeralRoomEventDTO',
        sourceDomain: 'e2ee',
        directions: ['push'],
        allowedFields: ['serverProfileId', 'event'],
        requiredFields: ['serverProfileId', 'event'],
        nested: {
            event: {
                type: 'object',
                allowedFields: E2EE_EPHEMERAL_ROOM_EVENT_DTO_FIELDS,
                requiredFields: E2EE_EPHEMERAL_ROOM_EVENT_DTO_FIELDS
            }
        }
    }),
    e2eeEphemeralRoomEventSent: createDescriptor('e2eeEphemeralRoomEventSent', {
        canonicalName: 'E2eeEphemeralRoomEventSentDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'roomId', 'mlsGroupId', 'senderDeviceId'],
        requiredFields: ['serverProfileId', 'roomId', 'mlsGroupId', 'senderDeviceId']
    }),
    e2eeEncryptedRoomProtocolControlEventStored: createDescriptor('e2eeEncryptedRoomProtocolControlEventStored', {
        canonicalName: 'E2eeEncryptedRoomProtocolControlEventStoredDTO',
        sourceDomain: 'e2ee',
        directions: ['response', 'push'],
        allowedFields: ['serverProfileId', 'event'],
        requiredFields: ['serverProfileId', 'event'],
        nested: {
            event: {
                type: 'object',
                allowedFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
                requiredFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS
            }
        }
    }),
    e2eeRoomConversationMlsState: createDescriptor('e2eeRoomConversationMlsState', {
        canonicalName: 'E2eeRoomConversationMlsStateDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ROOM_MLS_STATE_PAGE_FIELDS,
        requiredFields: ROOM_MLS_STATE_PAGE_FIELDS,
        normalize: assertRoomMlsStatePage,
        nested: {
            latestCommit: {
                type: 'object',
                nullable: true,
                allowedFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
                requiredFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS
            },
            rosterPage: {
                type: 'object',
                allowedFields: ROOM_MLS_STATE_ROSTER_PAGE_FIELDS,
                requiredFields: ROOM_MLS_STATE_ROSTER_PAGE_FIELDS
            }
        }
    }),
    e2eeRoomGroupSequenceHighWaterMark: createDescriptor('e2eeRoomGroupSequenceHighWaterMark', {
        canonicalName: 'E2eeRoomGroupSequenceHighWaterMarkDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'roomId', 'requesterDeviceId', 'epoch', 'latestSequence'],
        requiredFields: ['serverProfileId', 'roomId', 'requesterDeviceId', 'epoch', 'latestSequence']
    }),
    e2eeIdentityReplacementRoomMlsState: createDescriptor('e2eeIdentityReplacementRoomMlsState', {
        canonicalName: 'E2eeIdentityReplacementRoomMlsStateDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'replacementId', 'roomId', 'replacementDeviceId', 'replacementRoom', 'group', 'externalJoinInfo', 'preparedContext', 'requesterMembership', 'latestCommit', 'activeMembers'],
        requiredFields: ['serverProfileId', 'replacementId', 'roomId', 'replacementDeviceId', 'replacementRoom', 'group', 'externalJoinInfo', 'preparedContext', 'requesterMembership', 'latestCommit', 'activeMembers'],
        nested: {
            latestCommit: {
                type: 'object',
                nullable: true,
                allowedFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
                requiredFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS
            }
        }
    }),
    e2eeRoomConversationMlsCreatePrepared: createDescriptor('e2eeRoomConversationMlsCreatePrepared', {
        canonicalName: 'E2eeRoomConversationMlsCreatePreparedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'roomId', 'requesterDeviceId', 'mlsGroupId', 'group', 'externalJoinInfo', 'preparedContext', 'requesterMembership', 'latestCommit', 'activeMembers', 'clientEventId', 'authenticatedData', 'roomAdmissionAuthorization', 'authorizationId'],
        requiredFields: ['serverProfileId', 'roomId', 'requesterDeviceId', 'mlsGroupId', 'group', 'externalJoinInfo', 'preparedContext', 'requesterMembership', 'latestCommit', 'activeMembers', 'clientEventId', 'authenticatedData', 'roomAdmissionAuthorization', 'authorizationId'],
        nested: {
            latestCommit: {
                type: 'object',
                nullable: true,
                allowedFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
                requiredFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS
            },
            roomAdmissionAuthorization: {
                type: 'object',
                nullable: true,
                allowedFields: ROOM_ADMISSION_AUTHORIZATION_EVIDENCE_FIELDS,
                requiredFields: ROOM_ADMISSION_AUTHORIZATION_EVIDENCE_FIELDS
            }
        }
    }),
    e2eeRoomConversationMlsCreated: createDescriptor('e2eeRoomConversationMlsCreated', {
        canonicalName: 'E2eeRoomConversationMlsCreatedDTO',
        sourceDomain: 'e2ee',
        directions: ['response', 'push'],
        allowedFields: ['serverProfileId', 'roomId', 'mlsGroupId', 'group', 'event', 'externalJoinInfo'],
        requiredFields: ['serverProfileId', 'roomId', 'mlsGroupId', 'group', 'event', 'externalJoinInfo'],
        nested: {
            event: {
                type: 'object',
                allowedFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
                requiredFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS
            }
        }
    }),
    e2eeRoomAuthorityHead: createDescriptor('e2eeRoomAuthorityHead', {
        canonicalName: 'E2eeRoomAuthorityHeadDTO',
        sourceDomain: 'e2ee',
        directions: ['push'],
        allowedFields: ROOM_AUTHORITY_HEAD_FIELDS,
        requiredFields: ROOM_AUTHORITY_HEAD_FIELDS,
        normalize: assertRoomAuthorityHead
    }),
    e2eeRoomLeafRemovalRequired: createDescriptor('e2eeRoomLeafRemovalRequired', {
        canonicalName: 'E2eeRoomLeafRemovalRequiredDTO',
        sourceDomain: 'e2ee',
        directions: ['push'],
        allowedFields: ROOM_LEAF_REMOVAL_REQUIRED_FIELDS,
        requiredFields: ROOM_LEAF_REMOVAL_REQUIRED_FIELDS,
        normalize: assertRoomLeafRemovalRequired
    }),
    e2eeRoomConversationExternalJoinInfoPublished: createDescriptor('e2eeRoomConversationExternalJoinInfoPublished', {
        canonicalName: 'E2eeRoomConversationExternalJoinInfoPublishedDTO',
        sourceDomain: 'e2ee',
        directions: ['response', 'push'],
        allowedFields: ['serverProfileId', 'roomId', 'mlsGroupId', 'externalJoinInfo', 'publication'],
        requiredFields: ['serverProfileId', 'roomId', 'mlsGroupId', 'externalJoinInfo', 'publication']
    }),
    e2eeRoomConversationExternalJoinPrepared: createDescriptor('e2eeRoomConversationExternalJoinPrepared', {
        canonicalName: 'E2eeRoomConversationExternalJoinPreparedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ROOM_ADMISSION_JOIN_PREPARED_FIELDS,
        requiredFields: ROOM_ADMISSION_JOIN_PREPARED_FIELDS,
        nested: {
            roomAdmissionAuthorization: {
                type: 'object',
                nullable: true,
                allowedFields: ROOM_ADMISSION_AUTHORIZATION_EVIDENCE_FIELDS,
                requiredFields: ROOM_ADMISSION_AUTHORIZATION_EVIDENCE_FIELDS
            }
        }
    }),
    e2eeRoomConversationExternalJoinCommitted: createDescriptor('e2eeRoomConversationExternalJoinCommitted', {
        canonicalName: 'E2eeRoomConversationExternalJoinCommittedDTO',
        sourceDomain: 'e2ee',
        directions: ['response', 'push'],
        allowedFields: ['serverProfileId', 'roomId', 'mlsGroupId', 'ratchetTree', 'event', 'externalJoinInfo'],
        requiredFields: ['serverProfileId', 'roomId', 'mlsGroupId', 'ratchetTree', 'event', 'externalJoinInfo'],
        nested: {
            event: {
                type: 'object',
                allowedFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
                requiredFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS
            }
        }
    }),
    e2eeRoomConversationPendingAddExternalJoinPrepared: createDescriptor('e2eeRoomConversationPendingAddExternalJoinPrepared', {
        canonicalName: 'E2eeRoomConversationPendingAddExternalJoinPreparedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ROOM_ADMISSION_PENDING_ADD_JOIN_PREPARED_FIELDS,
        requiredFields: ROOM_ADMISSION_PENDING_ADD_JOIN_PREPARED_FIELDS,
        nested: {
            roomAdmissionAuthorization: {
                type: 'object',
                nullable: true,
                allowedFields: ROOM_ADMISSION_AUTHORIZATION_EVIDENCE_FIELDS,
                requiredFields: ROOM_ADMISSION_AUTHORIZATION_EVIDENCE_FIELDS
            }
        }
    }),
    e2eeRoomConversationPendingAddExternalJoinCommitted: createDescriptor('e2eeRoomConversationPendingAddExternalJoinCommitted', {
        canonicalName: 'E2eeRoomConversationPendingAddExternalJoinCommittedDTO',
        sourceDomain: 'e2ee',
        directions: ['response', 'push'],
        allowedFields: ['serverProfileId', 'authorizationId', 'roomId', 'mlsGroupId', 'ratchetTree', 'event', 'externalJoinInfo', 'member'],
        requiredFields: ['serverProfileId', 'authorizationId', 'roomId', 'mlsGroupId', 'ratchetTree', 'event', 'externalJoinInfo', 'member'],
        nested: {
            event: {
                type: 'object',
                allowedFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
                requiredFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS
            }
        }
    }),
    e2eeIdentityReplacementRoomJoinPrepared: createDescriptor('e2eeIdentityReplacementRoomJoinPrepared', {
        canonicalName: 'E2eeIdentityReplacementRoomJoinPreparedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'replacementId', 'roomId', 'replacementDeviceId', 'mlsGroupId', 'groupSequence', 'epoch', 'group', 'externalJoinInfo', 'preparedContext', 'clientEventId', 'authenticatedData', 'roomAdmissionAuthorization', 'genesisCreatorDevice', 'oldDeviceIds', 'oldLeafIndexes'],
        requiredFields: ['serverProfileId', 'replacementId', 'roomId', 'replacementDeviceId', 'mlsGroupId', 'groupSequence', 'epoch', 'group', 'externalJoinInfo', 'preparedContext', 'clientEventId', 'authenticatedData', 'roomAdmissionAuthorization', 'genesisCreatorDevice', 'oldDeviceIds', 'oldLeafIndexes']
    }),
    e2eeIdentityReplacementRoomJoinCommitted: createDescriptor('e2eeIdentityReplacementRoomJoinCommitted', {
        canonicalName: 'E2eeIdentityReplacementRoomJoinCommittedDTO',
        sourceDomain: 'e2ee',
        directions: ['response', 'push'],
        allowedFields: ['serverProfileId', 'replacementId', 'roomId', 'replacementDeviceId', 'mlsGroupId', 'event', 'externalJoinInfo'],
        requiredFields: ['serverProfileId', 'replacementId', 'roomId', 'replacementDeviceId', 'mlsGroupId', 'event', 'externalJoinInfo'],
        nested: {
            event: {
                type: 'object',
                allowedFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
                requiredFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS
            }
        }
    }),
    e2eeIdentityReplacementRoomNoticeStored: createDescriptor('e2eeIdentityReplacementRoomNoticeStored', {
        canonicalName: 'E2eeIdentityReplacementRoomNoticeStoredDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'replacementId', 'roomId', 'mlsGroupId', 'notice'],
        requiredFields: ['serverProfileId', 'replacementId', 'roomId', 'mlsGroupId', 'notice']
    }),
    e2eeRoomConversationMemberRemovePrepared: createDescriptor('e2eeRoomConversationMemberRemovePrepared', {
        canonicalName: 'E2eeRoomConversationMemberRemovePreparedDTO', sourceDomain: 'e2ee', directions: ['response'],
        allowedFields: ROOM_AUTHORITY_PREPARED_TARGET_FIELDS.room_member_remove,
        requiredFields: ROOM_AUTHORITY_PREPARED_TARGET_FIELDS.room_member_remove
    }),
    e2eeRoomConversationMemberRemoved: createDescriptor('e2eeRoomConversationMemberRemoved', {
        canonicalName: 'E2eeRoomConversationMemberRemovedDTO', sourceDomain: 'e2ee', directions: ['response'],
        allowedFields: ['serverProfileId', 'roomId', 'ownerDeviceId', 'targetUserId', 'mlsGroupId', 'event', 'externalJoinInfo', 'removedMember'],
        requiredFields: ['serverProfileId', 'roomId', 'ownerDeviceId', 'targetUserId', 'mlsGroupId', 'event', 'externalJoinInfo', 'removedMember'],
        nested: {
            event: {
                type: 'object',
                allowedFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
                requiredFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS
            }
        }
    }),
    e2eeRoomConversationMemberSelfRemovePrepared: createDescriptor('e2eeRoomConversationMemberSelfRemovePrepared', {
        canonicalName: 'E2eeRoomConversationMemberSelfRemovePreparedDTO', sourceDomain: 'e2ee', directions: ['response'],
        allowedFields: ROOM_AUTHORITY_PREPARED_TARGET_FIELDS.room_self_remove,
        requiredFields: ROOM_AUTHORITY_PREPARED_TARGET_FIELDS.room_self_remove
    }),
    e2eeRoomConversationMemberSelfRemoveUploaded: createDescriptor('e2eeRoomConversationMemberSelfRemoveUploaded', {
        canonicalName: 'E2eeRoomConversationMemberSelfRemoveUploadedDTO', sourceDomain: 'e2ee', directions: ['response'],
        allowedFields: ['serverProfileId', 'roomId', 'mlsGroupId', 'leaverDeviceId', 'userId', 'status', 'pendingSelfRemoves', 'membershipGeneration', 'viableCommitter', 'ownerSelfLeave', 'ownerTransfer'],
        requiredFields: ['serverProfileId', 'roomId', 'mlsGroupId', 'leaverDeviceId', 'userId', 'status', 'pendingSelfRemoves', 'membershipGeneration', 'viableCommitter', 'ownerSelfLeave', 'ownerTransfer']
    }),
    e2eeRoomConversationMemberSelfRemoveDrainPrepared: createDescriptor('e2eeRoomConversationMemberSelfRemoveDrainPrepared', {
        canonicalName: 'E2eeRoomConversationMemberSelfRemoveDrainPreparedDTO', sourceDomain: 'e2ee', directions: ['response'],
        allowedFields: ROOM_AUTHORITY_PREPARED_TARGET_FIELDS.room_drain_remove,
        requiredFields: ROOM_AUTHORITY_PREPARED_TARGET_FIELDS.room_drain_remove
    }),
    e2eeRoomConversationMemberSelfRemoveDrained: createDescriptor('e2eeRoomConversationMemberSelfRemoveDrained', {
        canonicalName: 'E2eeRoomConversationMemberSelfRemoveDrainedDTO', sourceDomain: 'e2ee', directions: ['response'],
        allowedFields: ['serverProfileId', 'roomId', 'committerDeviceId', 'targetUserId', 'mlsGroupId', 'event', 'externalJoinInfo', 'removedMember'],
        requiredFields: ['serverProfileId', 'roomId', 'committerDeviceId', 'targetUserId', 'mlsGroupId', 'event', 'externalJoinInfo', 'removedMember'],
        nested: {
            event: {
                type: 'object',
                allowedFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
                requiredFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS
            }
        }
    }),
    e2eeRoomConversationDeviceRemovePrepared: createDescriptor('e2eeRoomConversationDeviceRemovePrepared', {
        canonicalName: 'E2eeRoomConversationDeviceRemovePreparedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'roomId', 'mlsGroupId', 'groupSequence', 'epoch', 'group', 'preparedContext', 'committerDeviceId', 'targetDeviceId', 'targetLeafIndex', 'clientEventId', 'authenticatedData'],
        requiredFields: ['serverProfileId', 'roomId', 'mlsGroupId', 'groupSequence', 'epoch', 'group', 'preparedContext', 'committerDeviceId', 'targetDeviceId', 'targetLeafIndex', 'clientEventId', 'authenticatedData']
    }),    e2eeRoomConversationSelfUpdatePrepared: createDescriptor('e2eeRoomConversationSelfUpdatePrepared', {
        canonicalName: 'E2eeRoomConversationSelfUpdatePreparedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'roomId', 'mlsGroupId', 'groupSequence', 'epoch', 'group', 'preparedContext', 'committerDeviceId', 'clientEventId', 'authenticatedData'],
        requiredFields: ['serverProfileId', 'roomId', 'mlsGroupId', 'groupSequence', 'epoch', 'group', 'preparedContext', 'committerDeviceId', 'clientEventId', 'authenticatedData']
    }),
    e2eeRoomConversationDeviceRemoved: createDescriptor('e2eeRoomConversationDeviceRemoved', {
        canonicalName: 'E2eeRoomConversationDeviceRemovedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'roomId', 'committerDeviceId', 'targetDeviceId', 'mlsGroupId', 'event', 'externalJoinInfo', 'remainingRevocationRoomIds', 'revocationFinalized'],
        requiredFields: ['serverProfileId', 'roomId', 'committerDeviceId', 'targetDeviceId', 'mlsGroupId', 'event', 'externalJoinInfo', 'remainingRevocationRoomIds', 'revocationFinalized'],
        nested: {
            event: {
                type: 'object',
                allowedFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
                requiredFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS
            }
        }
    }),    e2eeRoomConversationSelfUpdated: createDescriptor('e2eeRoomConversationSelfUpdated', {
        canonicalName: 'E2eeRoomConversationSelfUpdatedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'roomId', 'committerDeviceId', 'mlsGroupId', 'event', 'externalJoinInfo'],
        requiredFields: ['serverProfileId', 'roomId', 'committerDeviceId', 'mlsGroupId', 'event', 'externalJoinInfo'],
        nested: {
            event: {
                type: 'object',
                allowedFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
                requiredFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS
            }
        }
    }),
    e2eeIdentityReplacementRoomRemovePrepared: createDescriptor('e2eeIdentityReplacementRoomRemovePrepared', {
        canonicalName: 'E2eeIdentityReplacementRoomRemovePreparedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'replacementId', 'roomId', 'replacementDeviceId', 'mlsGroupId', 'groupSequence', 'epoch', 'group', 'preparedContext', 'oldDeviceIds', 'oldLeafIndexes', 'clientEventId', 'authenticatedData'],
        requiredFields: ['serverProfileId', 'replacementId', 'roomId', 'replacementDeviceId', 'mlsGroupId', 'groupSequence', 'epoch', 'group', 'preparedContext', 'oldDeviceIds', 'oldLeafIndexes', 'clientEventId', 'authenticatedData']
    }),
    e2eeIdentityReplacementRoomRemoveCommitted: createDescriptor('e2eeIdentityReplacementRoomRemoveCommitted', {
        canonicalName: 'E2eeIdentityReplacementRoomRemoveCommittedDTO',
        sourceDomain: 'e2ee',
        directions: ['response', 'push'],
        allowedFields: ['serverProfileId', 'replacementId', 'roomId', 'replacementDeviceId', 'mlsGroupId', 'event', 'externalJoinInfo'],
        requiredFields: ['serverProfileId', 'replacementId', 'roomId', 'replacementDeviceId', 'mlsGroupId', 'event', 'externalJoinInfo'],
        nested: {
            event: {
                type: 'object',
                allowedFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
                requiredFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS
            }
        }
    }),
    e2eeEncryptedRoomHistoryPage: createDescriptor('e2eeEncryptedRoomHistoryPage', {
        canonicalName: 'E2eeEncryptedRoomHistoryPageDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'roomId', 'mlsGroupId', 'requesterDeviceId', 'events', 'identityAuthorities', 'hasMore', 'undeliverableEvent', 'readState'],
        requiredFields: ['serverProfileId', 'roomId', 'mlsGroupId', 'requesterDeviceId', 'events', 'identityAuthorities', 'hasMore', 'undeliverableEvent', 'readState'],
        nested: {
            undeliverableEvent: { type: 'object', nullable: true, allowedFields: ENCRYPTED_ROOM_UNDELIVERABLE_EVENT_FIELDS, requiredFields: ENCRYPTED_ROOM_UNDELIVERABLE_EVENT_FIELDS },
            events: {
                type: 'array',
                allowedFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
                requiredFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS
            }
        }
    }),
    e2eeRoomSecurityNotices: createDescriptor('e2eeRoomSecurityNotices', {
        canonicalName: 'E2eeRoomSecurityNoticesDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'roomId', 'requesterDeviceId', 'notices', 'hasMore'],
        requiredFields: ['serverProfileId', 'roomId', 'requesterDeviceId', 'notices', 'hasMore'],
        nested: {
            notices: {
                type: 'array',
                allowedFields: E2EE_ROOM_SECURITY_NOTICE_DTO_FIELDS,
                requiredFields: E2EE_ROOM_SECURITY_NOTICE_DTO_FIELDS
            }
        }
    }),
    e2eeEncryptedRoomCatchUpPage: createDescriptor('e2eeEncryptedRoomCatchUpPage', {
        canonicalName: 'E2eeEncryptedRoomCatchUpPageDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'roomId', 'mlsGroupId', 'requesterDeviceId', 'events', 'identityAuthorities', 'hasMore', 'undeliverableEvent', 'latestEpoch'],
        requiredFields: ['serverProfileId', 'roomId', 'mlsGroupId', 'requesterDeviceId', 'events', 'identityAuthorities', 'hasMore', 'undeliverableEvent', 'latestEpoch'],
        nested: {
            undeliverableEvent: { type: 'object', nullable: true, allowedFields: ENCRYPTED_ROOM_UNDELIVERABLE_EVENT_FIELDS, requiredFields: ENCRYPTED_ROOM_UNDELIVERABLE_EVENT_FIELDS },
            events: {
                type: 'array',
                allowedFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
                requiredFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS
            }
        }
    }),
    e2eeRoomOwnerAuthority: createDescriptor('e2eeRoomOwnerAuthority', {
        canonicalName: 'E2eeRoomOwnerAuthorityDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ROOM_OWNER_AUTHORITY_FIELDS,
        requiredFields: ROOM_OWNER_AUTHORITY_FIELDS,
        nested: {
            owner: { type: 'object', nullable: true, allowedFields: ROOM_OWNER_AUTHORITY_OWNER_FIELDS, requiredFields: ROOM_OWNER_AUTHORITY_OWNER_FIELDS },
            ownerAuthorityChain: { type: 'array', allowedFields: ROOM_ADMISSION_OWNER_AUTHORITY_CHAIN_ENTRY_FIELDS, requiredFields: ROOM_ADMISSION_OWNER_AUTHORITY_CHAIN_ENTRY_FIELDS }
        }
    }),
    e2eeEncryptedRoomEventsRead: createDescriptor('e2eeEncryptedRoomEventsRead', {
        canonicalName: 'E2eeEncryptedRoomEventsReadDTO',
        sourceDomain: 'e2ee',
        directions: ['response', 'push'],
        allowedFields: ['serverProfileId', 'roomId', 'readerDeviceId', 'eventIds', 'readAt'],
        requiredFields: ['serverProfileId', 'roomId', 'readerDeviceId', 'eventIds', 'readAt']
    }),
    e2eeEncryptedRoomUnreadCounts: createDescriptor('e2eeEncryptedRoomUnreadCounts', {
        canonicalName: 'E2eeEncryptedRoomUnreadCountsDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'requesterDeviceId', 'counts'],
        requiredFields: ['serverProfileId', 'requesterDeviceId', 'counts']
    }),
    e2eeEncryptedRoomFileUploadSessionCreated: createDescriptor('e2eeEncryptedRoomFileUploadSessionCreated', {
        canonicalName: 'E2eeEncryptedRoomFileUploadSessionCreatedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'uploadId', 'roomId', 'attachmentId', 'ciphertextSize'],
        requiredFields: ['serverProfileId', 'uploadId', 'roomId', 'attachmentId', 'ciphertextSize']
    }),
    e2eeEncryptedRoomFileUploadDiscarded: createDescriptor('e2eeEncryptedRoomFileUploadDiscarded', {
        canonicalName: 'E2eeEncryptedRoomFileUploadDiscardedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['uploadId', 'discarded'],
        requiredFields: ['uploadId', 'discarded']
    }),
    e2eeEncryptedRoomFileChunkStored: createDescriptor('e2eeEncryptedRoomFileChunkStored', {
        canonicalName: 'E2eeUploadChunkStoredDTO', sourceDomain: 'e2ee', directions: ['push'],
        allowedFields: UPLOAD_CHUNK_STORED_FIELDS, requiredFields: UPLOAD_CHUNK_STORED_FIELDS, normalize: normalizeUploadChunkStoredDTO
    }),
    e2eeEncryptedRoomFileBinaryStored: createDescriptor('e2eeEncryptedRoomFileBinaryStored', {
        canonicalName: 'E2eeEncryptedRoomFileBinaryStoredDTO',
        sourceDomain: 'e2ee',
        directions: ['push'],
        allowedFields: ['uploadId', 'serverProfileId', 'roomId', 'attachmentId', 'ciphertextSize', 'success'],
        requiredFields: ['uploadId', 'serverProfileId', 'roomId', 'attachmentId', 'ciphertextSize', 'success']
    }),
    e2eeEncryptedFileUploaded: createDescriptor('e2eeEncryptedFileUploaded', {
        canonicalName: 'E2eeEncryptedFileUploadedDTO',
        sourceDomain: 'e2ee',
        directions: ['response', 'push'],
        allowedFields: E2EE_ENCRYPTED_FILE_UPLOADED_FIELDS,
        requiredFields: E2EE_ENCRYPTED_FILE_UPLOADED_FIELDS,
        nested: {
            event: {
                type: 'object',
                allowedFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
                requiredFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS
            }
        }
    }),
    e2eeEncryptedRoomFileAttachmentDeleted: createDescriptor('e2eeEncryptedRoomFileAttachmentDeleted', {
        canonicalName: 'E2eeEncryptedRoomFileAttachmentDeletedDTO',
        sourceDomain: 'e2ee',
        directions: ['response', 'push'],
        allowedFields: ['serverProfileId', 'roomId', 'attachmentId', 'event'],
        requiredFields: ['serverProfileId', 'roomId', 'attachmentId', 'event'],
        nested: {
            event: {
                type: 'object',
                allowedFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
                requiredFields: E2EE_ENCRYPTED_ROOM_EVENT_FIELDS
            }
        }
    }),
    e2eeRoomHistoryTransferImportCompleted: createDescriptor('e2eeRoomHistoryTransferImportCompleted', { canonicalName: 'e2eeRoomHistoryTransferImportCompletedDTO', sourceDomain: 'e2ee', directions: ['response'], allowedFields: ['serverProfileId', 'roomId', 'requestId', 'recipientImportedAt'], requiredFields: ['serverProfileId', 'roomId', 'requestId', 'recipientImportedAt'] }),
    e2eeRoomHistoryTransferRequestPending: createDescriptor('e2eeRoomHistoryTransferRequestPending', { canonicalName: 'e2eeRoomHistoryTransferRequestPendingDTO', sourceDomain: 'e2ee', directions: ['push'], allowedFields: ['serverProfileId', 'roomId', 'requestId', 'transferKind', 'requesterDeviceId'], requiredFields: ['serverProfileId', 'roomId', 'requestId', 'transferKind', 'requesterDeviceId'] }),
    e2eeRoomHistoryTransferRequestDecided: createDescriptor('e2eeRoomHistoryTransferRequestDecided', { canonicalName: 'e2eeRoomHistoryTransferRequestDecidedDTO', sourceDomain: 'e2ee', directions: ['push'], allowedFields: ['serverProfileId', 'roomId', 'requestId', 'transferKind', 'outcome'], requiredFields: ['serverProfileId', 'roomId', 'requestId', 'transferKind', 'outcome'] }),
    e2eeRoomHistoryTransferRequestCreated: createDescriptor('e2eeRoomHistoryTransferRequestCreated', {
        canonicalName: 'E2eeRoomHistoryTransferRequestCreatedDTO',
        sourceDomain: 'e2ee',
        directions: ['response', 'push'],
        allowedFields: ['serverProfileId', 'request'],
        requiredFields: ['serverProfileId', 'request'],
        nested: {
            request: {
                type: 'object',
                allowedFields: E2EE_HISTORY_TRANSFER_REQUEST_DTO_FIELDS,
                requiredFields: ['requestId', 'transferKind', 'roomId', 'requesterUserId', 'requesterDeviceId', 'status', 'createdAt', 'expiresAt']
            }
        }
    }),
    e2eeRoomHistoryTransferRequests: createDescriptor('e2eeRoomHistoryTransferRequests', {
        canonicalName: 'E2eeRoomHistoryTransferRequestsDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'transferKind', 'roomId', 'requesterDeviceId', 'requests'],
        requiredFields: ['serverProfileId', 'transferKind', 'roomId', 'requesterDeviceId', 'requests'],
        nested: {
            requests: {
                type: 'array',
                allowedFields: E2EE_HISTORY_TRANSFER_REQUEST_DTO_FIELDS,
                requiredFields: ['requestId', 'transferKind', 'roomId', 'requesterUserId', 'requesterDeviceId', 'status', 'createdAt', 'expiresAt']
            }
        }
    }),
    e2eeRoomHistoryTransferGrantSubmitted: createDescriptor('e2eeRoomHistoryTransferGrantSubmitted', {
        canonicalName: 'E2eeRoomHistoryTransferGrantSubmittedDTO',
        sourceDomain: 'e2ee',
        directions: ['response', 'push'],
        allowedFields: ['serverProfileId', 'grant'],
        requiredFields: ['serverProfileId', 'grant'],
        nested: {
            grant: {
                type: 'object',
                allowedFields: E2EE_HISTORY_TRANSFER_GRANT_DTO_FIELDS,
                requiredFields: ['grantId', 'requestId', 'senderUserId', 'recipientDeviceId', 'senderDeviceId', 'grantChunkIndex', 'grantChunkCount', 'ciphertext', 'approvalHeader', 'approvalSignature', 'createdAt']
            }
        }
    }),
    e2eeRoomHistoryTransferGrants: createDescriptor('e2eeRoomHistoryTransferGrants', {
        canonicalName: 'E2eeRoomHistoryTransferGrantsDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'requestId', 'roomId', 'transferKind', 'recipientDeviceId', 'senderAuthority', 'grants'],
        requiredFields: ['serverProfileId', 'requestId', 'roomId', 'transferKind', 'recipientDeviceId', 'senderAuthority', 'grants'],
        nested: {
            senderAuthority: {
                type: 'object',
                nullable: true,
                allowedFields: ['userId', 'deviceId', 'deviceSigningPublicKey', 'revokedAt', 'certificateChain'],
                requiredFields: ['userId', 'deviceId', 'deviceSigningPublicKey', 'revokedAt', 'certificateChain'],
                nested: { certificateChain: { type: 'array', allowedFields: ['signedCertificate', 'revokedAt'], requiredFields: ['signedCertificate', 'revokedAt'] } }
            },
            grants: {
                type: 'array',
                allowedFields: E2EE_HISTORY_TRANSFER_GRANT_DTO_FIELDS,
                requiredFields: ['grantId', 'requestId', 'senderUserId', 'recipientDeviceId', 'senderDeviceId', 'grantChunkIndex', 'grantChunkCount', 'ciphertext', 'approvalHeader', 'approvalSignature', 'createdAt']
            }
        }
    }),
    e2eeRoomHistoryTransferRequestRejected: createDescriptor('e2eeRoomHistoryTransferRequestRejected', {
        canonicalName: 'E2eeRoomHistoryTransferRequestRejectedDTO',
        sourceDomain: 'e2ee',
        directions: ['response', 'push'],
        allowedFields: ['serverProfileId', 'request'],
        requiredFields: ['serverProfileId', 'request'],
        nested: {
            request: {
                type: 'object',
                allowedFields: E2EE_HISTORY_TRANSFER_REQUEST_DTO_FIELDS,
                requiredFields: ['requestId', 'transferKind', 'roomId', 'requesterUserId', 'requesterDeviceId', 'status', 'createdAt', 'expiresAt']
            }
        }
    }),
    e2eeRecoveryMetadata: createDescriptor('e2eeRecoveryMetadata', {
        canonicalName: 'E2eeRecoveryMetadataDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: [
            'serverProfileId',
            'recoveryProtocol',
            'policy',
            'allowedModes',
            'allowedProviderTrust',
            'allowedSecretKinds',
            'secretPolicies',
            'allowedFailurePolicies',
            'failurePolicies',
            'thresholdApprovalTtlHoursOptions',
            'allowedAuthGates',
            'allowedIdentityKeyModes',
            'allowedRotationAccessBehaviors',
            'providers',
            'records',
            'latestBackup',
            'consentRequirements',
            'thresholdRequests',
            'rootEscrowStatus',
            'securityNotices',
            'historyRestores'
        ],
        requiredFields: [
            'serverProfileId',
            'recoveryProtocol',
            'policy',
            'allowedModes',
            'allowedProviderTrust',
            'allowedSecretKinds',
            'secretPolicies',
            'allowedFailurePolicies',
            'failurePolicies',
            'thresholdApprovalTtlHoursOptions',
            'allowedAuthGates',
            'allowedIdentityKeyModes',
            'allowedRotationAccessBehaviors',
            'providers',
            'records',
            'latestBackup',
            'consentRequirements',
            'thresholdRequests',
            'rootEscrowStatus',
            'securityNotices',
            'historyRestores'
        ],
        nested: {
            policy: {
                type: 'object',
                allowedFields: E2EE_RECOVERY_POLICY_DTO_FIELDS,
                requiredFields: E2EE_RECOVERY_POLICY_DTO_FIELDS
            },
            providers: {
                type: 'array',
                allowedFields: E2EE_RECOVERY_PROVIDER_DTO_FIELDS,
                requiredFields: ['providerId', 'providerSlug', 'providerKind', 'displayName', 'isEnabled', 'healthState']
            },
            secretPolicies: {
                type: 'array',
                allowedFields: E2EE_RECOVERY_SECRET_POLICY_DTO_FIELDS,
                requiredFields: E2EE_RECOVERY_SECRET_POLICY_DTO_FIELDS
            },
            failurePolicies: {
                type: 'array',
                allowedFields: E2EE_RECOVERY_FAILURE_POLICY_DTO_FIELDS,
                requiredFields: E2EE_RECOVERY_FAILURE_POLICY_DTO_FIELDS
            },
            historyRestores: {
                type: 'array',
                allowedFields: ['deviceId', 'deviceLabel', 'recordId'],
                requiredFields: ['deviceId', 'deviceLabel', 'recordId']
            },
            records: {
                type: 'array',
                allowedFields: E2EE_RECOVERY_RECORD_DTO_FIELDS,
                requiredFields: ['recordId', 'serverProfileId', 'recoveryMode', 'providerTrust', 'secretKind', 'failurePolicy', 'authGate', 'identityKeyMode', 'rotationAccessBehavior', 'backupQuotaBytes', 'opaqueCredentialIdentifier', 'state']
            },
            latestBackup: {
                type: 'object',
                nullable: true,
                allowedFields: E2EE_RECOVERY_BACKUP_DTO_FIELDS,
                requiredFields: ['recoveryProtocol', 'serverProfileId', 'backupId', 'recordId', 'recoveryGeneration', 'recoveryMode', 'ciphertextSizeBytes', 'ciphertextSha256', 'backupNonce', 'aadSha256', 'signedByDeviceId', 'backupSignature', 'retentionState']
            },
            consentRequirements: {
                type: 'array',
                allowedFields: E2EE_RECOVERY_CONSENT_DTO_FIELDS,
                requiredFields: E2EE_RECOVERY_CONSENT_DTO_FIELDS
            },
            thresholdRequests: {
                type: 'array',
                allowedFields: E2EE_RECOVERY_THRESHOLD_REQUEST_DTO_FIELDS,
                requiredFields: E2EE_RECOVERY_THRESHOLD_REQUEST_DTO_FIELDS
            },
            rootEscrowStatus: {
                type: 'object',
                nullable: true,
                allowedFields: E2EE_ROOT_ESCROW_STATUS_DTO_FIELDS,
                requiredFields: E2EE_ROOT_ESCROW_STATUS_DTO_FIELDS
            },
            securityNotices: {
                type: 'array',
                allowedFields: E2EE_RECOVERY_SECURITY_NOTICE_DTO_FIELDS,
                requiredFields: E2EE_RECOVERY_SECURITY_NOTICE_DTO_FIELDS
            }
        }
    }),
    e2eeRecoveryRegistrationStarted: createDescriptor('e2eeRecoveryRegistrationStarted', {
        canonicalName: 'E2eeRecoveryRegistrationStartedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: [
            'serverProfileId',
            'registrationSessionId',
            'registrationResponse',
            'opaqueServerPublicKey',
            'opaqueCredentialIdentifier'
        ],
        requiredFields: [
            'serverProfileId',
            'registrationSessionId',
            'registrationResponse',
            'opaqueServerPublicKey',
            'opaqueCredentialIdentifier'
        ]
    }),
    e2eeRecoveryRegistrationFinished: createDescriptor('e2eeRecoveryRegistrationFinished', {
        canonicalName: 'E2eeRecoveryRegistrationFinishedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'record'],
        requiredFields: ['serverProfileId', 'record'],
        nested: {
            record: {
                type: 'object',
                allowedFields: E2EE_RECOVERY_RECORD_DTO_FIELDS,
                requiredFields: ['recordId', 'serverProfileId', 'recoveryMode', 'providerTrust', 'secretKind', 'failurePolicy', 'authGate', 'identityKeyMode', 'rotationAccessBehavior', 'backupQuotaBytes', 'opaqueCredentialIdentifier', 'state']
            }
        }
    }),
    e2eeRecoveryLoginStarted: createDescriptor('e2eeRecoveryLoginStarted', {
        canonicalName: 'E2eeRecoveryLoginStartedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'recordId', 'loginSessionId', 'credentialResponse'],
        requiredFields: ['serverProfileId', 'recordId', 'loginSessionId', 'credentialResponse']
    }),
    e2eeRecoveryLoginFinished: createDescriptor('e2eeRecoveryLoginFinished', {
        canonicalName: 'E2eeRecoveryLoginFinishedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
          allowedFields: ['serverProfileId', 'recordId', 'loginSessionId', 'accepted', 'recoveryLoginToken'],
        requiredFields: ['serverProfileId', 'recordId', 'loginSessionId', 'accepted', 'recoveryLoginToken']
    }),
    e2eeRecoveryBackupUploaded: createDescriptor('e2eeRecoveryBackupUploaded', {
        canonicalName: 'E2eeRecoveryBackupUploadedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'backup'],
        requiredFields: ['serverProfileId', 'backup'],
        nested: {
            backup: {
                type: 'object',
                allowedFields: E2EE_RECOVERY_BACKUP_DTO_FIELDS,
                requiredFields: ['recoveryProtocol', 'serverProfileId', 'backupId', 'recordId', 'recoveryGeneration', 'recoveryMode', 'ciphertextSizeBytes', 'ciphertextSha256', 'backupNonce', 'aadSha256', 'signedByDeviceId', 'backupSignature', 'retentionState']
            }
        }
    }),
    e2eeRecoveryBackupFetched: createDescriptor('e2eeRecoveryBackupFetched', {
        canonicalName: 'E2eeRecoveryBackupFetchedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'backup', 'backupCiphertext'],
        requiredFields: ['serverProfileId', 'backup', 'backupCiphertext'],
        nested: {
            backup: {
                type: 'object',
                allowedFields: E2EE_RECOVERY_BACKUP_DTO_FIELDS,
                requiredFields: ['recoveryProtocol', 'serverProfileId', 'backupId', 'recordId', 'recoveryGeneration', 'recoveryMode', 'ciphertextSizeBytes', 'ciphertextSha256', 'backupNonce', 'aadSha256', 'signedByDeviceId', 'backupSignature', 'retentionState']
            }
        }
    }),
    e2eeRecoveryHistoryRecordsUploaded: createDescriptor('e2eeRecoveryHistoryRecordsUploaded', {
        canonicalName: 'E2eeRecoveryHistoryRecordsUploadedDTO', sourceDomain: 'e2ee', directions: ['response'],
        allowedFields: ['serverProfileId', 'outcome', 'recordId', 'roomId', 'results', 'recordStoredCount'],
        requiredFields: ['serverProfileId', 'outcome', 'recordId', 'roomId', 'results', 'recordStoredCount'],
        nested: { results: { type: 'array', allowedFields: ['eventId', 'status'], requiredFields: ['eventId', 'status'] } }
    }),
    e2eeRecoveryHistoryCoverage: createDescriptor('e2eeRecoveryHistoryCoverage', {
        canonicalName: 'E2eeRecoveryHistoryCoverageDTO', sourceDomain: 'e2ee', directions: ['response'],
        allowedFields: ['serverProfileId', 'outcome', 'recordId', 'roomId', 'storedEventIds', 'unavailableEventIds', 'recordStoredCount'],
        requiredFields: ['serverProfileId', 'outcome', 'recordId', 'roomId', 'storedEventIds', 'unavailableEventIds', 'recordStoredCount']
    }),
    e2eeRecoveryHistoryPage: createDescriptor('e2eeRecoveryHistoryPage', {
        canonicalName: 'E2eeRecoveryHistoryPageDTO', sourceDomain: 'e2ee', directions: ['response'],
        allowedFields: ['serverProfileId', 'outcome', 'recordId', 'records', 'skippedRooms', 'nextAfterEventId'],
        requiredFields: ['serverProfileId', 'outcome', 'recordId', 'records', 'skippedRooms', 'nextAfterEventId'],
        nested: { skippedRooms: { type: 'array', allowedFields: ['roomId', 'roomName', 'reason', 'count'], requiredFields: ['roomId', 'roomName', 'reason', 'count'] }, records: { type: 'array', allowedFields: ['eventId', 'roomId', 'nonce', 'ciphertext', 'ciphertextSha256'], requiredFields: ['eventId', 'roomId', 'nonce', 'ciphertext', 'ciphertextSha256'] } }
    }),
    e2eeRecoveryHistoryRestoreSettled: createDescriptor('e2eeRecoveryHistoryRestoreSettled', {
        canonicalName: 'E2eeRecoveryHistoryRestoreSettledDTO', sourceDomain: 'e2ee', directions: ['response'],
        allowedFields: ['serverProfileId', 'recordId', 'requestingDeviceId', 'historyRestoreState'],
        requiredFields: ['serverProfileId', 'recordId', 'requestingDeviceId', 'historyRestoreState']
    }),
    e2eeRootEscrowBlobStored: createDescriptor('e2eeRootEscrowBlobStored', {
        canonicalName: 'E2eeRootEscrowBlobStoredDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'userId', 'escrow'],
        requiredFields: ['serverProfileId', 'userId', 'escrow'],
        nested: {
            escrow: {
                type: 'object',
                allowedFields: E2EE_ROOT_ESCROW_DTO_FIELDS,
                requiredFields: E2EE_ROOT_ESCROW_DTO_FIELDS
            }
        }
    }),
    e2eeRootEscrowBlobFetched: createDescriptor('e2eeRootEscrowBlobFetched', {
        canonicalName: 'E2eeRootEscrowBlobFetchedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'userId', 'escrow'],
        requiredFields: ['serverProfileId', 'userId', 'escrow'],
        nested: {
            escrow: {
                type: 'object',
                allowedFields: E2EE_ROOT_ESCROW_DTO_FIELDS,
                requiredFields: E2EE_ROOT_ESCROW_DTO_FIELDS
            }
        }
    }),
    e2eeRecoveryConsentSubmitted: createDescriptor('e2eeRecoveryConsentSubmitted', {
        canonicalName: 'E2eeRecoveryConsentSubmittedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'consent'],
        requiredFields: ['serverProfileId', 'consent'],
        nested: {
            consent: {
                type: 'object',
                allowedFields: E2EE_RECOVERY_CONSENT_DTO_FIELDS,
                requiredFields: E2EE_RECOVERY_CONSENT_DTO_FIELDS
            }
        }
    }),
    e2eeThresholdRecoveryRequestCreated: createDescriptor('e2eeThresholdRecoveryRequestCreated', {
        canonicalName: 'E2eeThresholdRecoveryRequestCreatedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'thresholdRequest'],
        requiredFields: ['serverProfileId', 'thresholdRequest'],
        nested: {
            thresholdRequest: {
                type: 'object',
                allowedFields: E2EE_RECOVERY_THRESHOLD_REQUEST_DTO_FIELDS,
                requiredFields: E2EE_RECOVERY_THRESHOLD_REQUEST_DTO_FIELDS
            }
        }
    }),
    e2eeThresholdRecoveryApprovalSubmitted: createDescriptor('e2eeThresholdRecoveryApprovalSubmitted', {
        canonicalName: 'E2eeThresholdRecoveryApprovalSubmittedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'thresholdRequest', 'thresholdApproval'],
        requiredFields: ['serverProfileId', 'thresholdRequest', 'thresholdApproval'],
        nested: {
            thresholdRequest: {
                type: 'object',
                allowedFields: E2EE_RECOVERY_THRESHOLD_REQUEST_DTO_FIELDS,
                requiredFields: E2EE_RECOVERY_THRESHOLD_REQUEST_DTO_FIELDS
            },
            thresholdApproval: {
                type: 'object',
                allowedFields: E2EE_RECOVERY_THRESHOLD_APPROVAL_DTO_FIELDS,
                requiredFields: E2EE_RECOVERY_THRESHOLD_APPROVAL_DTO_FIELDS
            }
        }
    }),
    e2eeRecoveryProviderCheckSubmitted: createDescriptor('e2eeRecoveryProviderCheckSubmitted', {
        canonicalName: 'E2eeRecoveryProviderCheckSubmittedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'providerCheck'],
        requiredFields: ['serverProfileId', 'providerCheck'],
        nested: {
            providerCheck: {
                type: 'object',
                allowedFields: E2EE_RECOVERY_PROVIDER_CHECK_DTO_FIELDS,
                requiredFields: E2EE_RECOVERY_PROVIDER_CHECK_DTO_FIELDS,
                nested: {
                    providerAssertion: {
                        type: 'object',
                        nullable: true,
                        allowedFields: E2EE_RECOVERY_PROVIDER_ASSERTION_DTO_FIELDS,
                        requiredFields: E2EE_RECOVERY_PROVIDER_ASSERTION_DTO_FIELDS
                    }
                }
            }
        }
    }),
    e2eeRecoveryProviderKeyEnrolled: createDescriptor('e2eeRecoveryProviderKeyEnrolled', {
        canonicalName: 'E2eeRecoveryProviderKeyEnrolledDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['provider'],
        requiredFields: ['provider'],
        nested: {
            provider: {
                type: 'object',
                allowedFields: E2EE_RECOVERY_PROVIDER_KEY_METADATA_DTO_FIELDS,
                requiredFields: E2EE_RECOVERY_PROVIDER_KEY_METADATA_DTO_FIELDS
            }
        }
    }),
    e2eeRecoveryAdminState: createDescriptor('e2eeRecoveryAdminState', {
        canonicalName: 'E2eeRecoveryAdminStateDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: [
            'serverProfileId',
            'policy',
            'allowedModes',
            'allowedProviderTrust',
            'allowedSecretKinds',
            'secretPolicies',
            'allowedFailurePolicies',
            'failurePolicies',
            'thresholdApprovalTtlHoursOptions',
            'providers',
            'records',
            'providerChecks',
            'adminApprovals',
            'thresholdRequests',
            'thresholdApprovals',
            'consentRequirements'
        ],
        requiredFields: [
            'serverProfileId',
            'policy',
            'allowedModes',
            'allowedProviderTrust',
            'allowedSecretKinds',
            'secretPolicies',
            'allowedFailurePolicies',
            'failurePolicies',
            'thresholdApprovalTtlHoursOptions',
            'providers',
            'records',
            'providerChecks',
            'adminApprovals',
            'thresholdRequests',
            'thresholdApprovals',
            'consentRequirements'
        ],
        nested: {
            records: {
                type: 'array',
                allowedFields: E2EE_RECOVERY_ADMIN_RECORD_DTO_FIELDS,
                requiredFields: E2EE_RECOVERY_ADMIN_RECORD_DTO_FIELDS
            }
        }
    }),
    e2eeRecoveryPolicyUpdated: createDescriptor('e2eeRecoveryPolicyUpdated', {
        canonicalName: 'E2eeRecoveryPolicyUpdatedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: [
            'serverProfileId',
            'policy',
            'allowedModes',
            'allowedProviderTrust',
            'allowedSecretKinds',
            'secretPolicies',
            'allowedFailurePolicies',
            'failurePolicies',
            'thresholdApprovalTtlHoursOptions',
            'providers',
            'records',
            'providerChecks',
            'adminApprovals',
            'thresholdRequests',
            'thresholdApprovals',
            'consentRequirements'
        ],
        requiredFields: [
            'serverProfileId',
            'policy',
            'allowedModes',
            'allowedProviderTrust',
            'allowedSecretKinds',
            'secretPolicies',
            'allowedFailurePolicies',
            'failurePolicies',
            'thresholdApprovalTtlHoursOptions',
            'providers',
            'records',
            'providerChecks',
            'adminApprovals',
            'thresholdRequests',
            'thresholdApprovals',
            'consentRequirements'
        ],
        nested: {
            records: {
                type: 'array',
                allowedFields: E2EE_RECOVERY_ADMIN_RECORD_DTO_FIELDS,
                requiredFields: E2EE_RECOVERY_ADMIN_RECORD_DTO_FIELDS
            }
        }
    }),
    e2eeRecoveredDeviceRegistered: createDescriptor('e2eeRecoveredDeviceRegistered', {
        canonicalName: 'E2eeRecoveredDeviceRegisteredDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: E2EE_RECOVERED_DEVICE_DTO_FIELDS,
        requiredFields: E2EE_RECOVERED_DEVICE_DTO_FIELDS,
        nested: {
            device: {
                type: 'object',
                allowedFields: E2EE_DEVICE_DTO_FIELDS,
                requiredFields: ['deviceId', 'userId', 'deviceLabel', 'identityPublicKey', 'hpkePublicKey', 'publicCredential', 'deviceFingerprint', 'trustState']
            }
        }
    }),
    e2eeAccountReauthTokenCreated: createDescriptor('e2eeAccountReauthTokenCreated', {
        canonicalName: 'E2eeAccountReauthTokenCreatedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'purpose', 'accountReauthToken', 'expiresAt'],
        requiredFields: ['serverProfileId', 'purpose', 'accountReauthToken', 'expiresAt']
    }),
    e2eeFirstDeviceRegistered: createDescriptor('e2eeFirstDeviceRegistered', {
        canonicalName: 'E2eeFirstDeviceRegisteredDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'outcome', 'device'],
        requiredFields: ['serverProfileId', 'outcome', 'device'],
        nested: {
            device: {
                type: 'object',
                nullable: true,
                allowedFields: E2EE_DEVICE_DTO_FIELDS,
                requiredFields: ['deviceId', 'userId', 'deviceLabel', 'identityPublicKey', 'hpkePublicKey', 'publicCredential', 'deviceFingerprint', 'trustState']
            }
        }
    }),
    e2eeEncryptedRoomAttachmentDownloadTicketCreated: createDescriptor('e2eeEncryptedRoomAttachmentDownloadTicketCreated', {
        canonicalName: 'E2eeEncryptedRoomAttachmentDownloadTicketCreatedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'roomId', 'attachmentId', 'ticket', 'expiresAt'],
        requiredFields: ['serverProfileId', 'roomId', 'attachmentId', 'ticket', 'expiresAt']
    }),
    e2eeIdentityReplacementBegun: createDescriptor('e2eeIdentityReplacementBegun', {
        canonicalName: 'E2eeIdentityReplacementBegunDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'replacement', 'device', 'rooms', 'previousUserIdentityRoot'],
        requiredFields: ['serverProfileId', 'replacement', 'device', 'rooms', 'previousUserIdentityRoot'],
        nested: {
            device: {
                type: 'object',
                allowedFields: E2EE_DEVICE_DTO_FIELDS,
                requiredFields: ['deviceId', 'userId', 'deviceLabel', 'identityPublicKey', 'hpkePublicKey', 'publicCredential', 'deviceFingerprint', 'trustState']
            }
        }
    }),
    e2eeIdentityReplacementCompleted: createDescriptor('e2eeIdentityReplacementCompleted', {
        canonicalName: 'E2eeIdentityReplacementCompletedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'replacementId', 'device', 'revokedDeviceIds', 'affectedRoomIds', 'activeUserIdentityRoot'],
        requiredFields: ['serverProfileId', 'replacementId', 'device', 'revokedDeviceIds', 'affectedRoomIds', 'activeUserIdentityRoot'],
        nested: {
            device: {
                type: 'object',
                allowedFields: E2EE_DEVICE_DTO_FIELDS,
                requiredFields: ['deviceId', 'userId', 'deviceLabel', 'identityPublicKey', 'hpkePublicKey', 'publicCredential', 'deviceFingerprint', 'trustState']
            }
        }
    }),
    e2eeIdentityReplacementAbandoned: createDescriptor('e2eeIdentityReplacementAbandoned', {
        canonicalName: 'E2eeIdentityReplacementAbandonedDTO',
        sourceDomain: 'e2ee',
        directions: ['response'],
        allowedFields: ['serverProfileId', 'replacementId', 'deviceId', 'status'],
        requiredFields: ['serverProfileId', 'replacementId', 'deviceId', 'status']
    }),
    accountDeletionTasks: createDescriptor('accountDeletionTasks', {
        canonicalName: 'AccountDeletionTasksDTO',
        sourceDomain: 'account-deletion',
        directions: ['response', 'push'],
        allowedFields: ['tasks'],
        requiredFields: ['tasks'],
        nested: {
            tasks: {
                type: 'array',
                allowedFields: ACCOUNT_DELETION_TASK_FIELDS,
                requiredFields: ACCOUNT_DELETION_TASK_FIELDS
            }
        }
    }),
    conversationCallIncoming: createConversationCallDescriptor('conversationCallIncoming'),
    conversationCallStarted: createConversationCallDescriptor('conversationCallStarted'),
    conversationCallJoined: createConversationCallDescriptor('conversationCallJoined'),
    conversationCallDeclined: createConversationCallDescriptor('conversationCallDeclined'),
    conversationCallLeft: createConversationCallDescriptor('conversationCallLeft'),
    conversationCallEnded: createConversationCallDescriptor('conversationCallEnded', {
        requiredFields: ['callId', 'roomId', 'roomType', 'sfuRoomId', 'title', 'status', 'revision']
    }),
    activeConversationCalls: createDescriptor('activeConversationCalls', {
        canonicalName: 'ActiveConversationCallsDTO',
        sourceDomain: 'realtime-media',
        directions: ['response'],
        allowedFields: ['calls'],
        requiredFields: ['calls'],
        nested: {
            calls: {
                type: 'array',
                allowedFields: CONVERSATION_CALL_DTO_FIELDS,
                requiredFields: ['callId', 'roomId', 'roomType', 'sfuRoomId', 'title', 'status', 'revision']
            }
        }
    }),
    producerClosed: createDescriptor('producerClosed', {
        canonicalName: 'ProducerClosedDTO',
        sourceDomain: 'realtime-media',
        directions: ['response', 'push'],
        allowedFields: ['producerId', 'roomId'],
        requiredFields: ['producerId', 'roomId']
    }),
    newConsumer: createMediaDescriptor('newConsumer', {
        canonicalName: 'NewConsumerDTO',
        allowedFields: [
            'roomId',
            'peerId',
            'userId',
            'producerId',
            'targetProducerId',
            'ghostPeerId',
            'id',
            'kind',
            'rtpParameters',
            'type',
            'availableVideoLayers',
            'appData',
            'producerPaused',
            'consumerPaused'
        ],
        requiredFields: [
            'roomId',
            'peerId',
            'userId',
            'producerId',
            'id',
            'kind',
            'rtpParameters',
            'type',
            'appData',
            'producerPaused'
        ]
    }),
    producerScore: createMediaDescriptor('producerScore', {
        canonicalName: 'ProducerScoreDTO',
        allowedFields: ['roomId', 'producerId', 'score'],
        requiredFields: ['roomId', 'producerId', 'score']
    }),
    webcamWatched: createMediaDescriptor('webcamWatched', {
        canonicalName: 'WebcamWatchedDTO',
        directions: ['response'],
        allowedFields: ['roomId', 'producerId'],
        requiredFields: ['roomId', 'producerId']
    }),
    consumerRelationState: createMediaDescriptor('consumerRelationState', {
        canonicalName: 'ConsumerRelationStateDTO',
        allowedFields: CONSUMER_RELATION_STATE_FIELDS,
        requiredFields: CONSUMER_RELATION_STATE_FIELDS,
        normalize: assertExactConsumerRelationStateDTO
    }),
    newProducer: createMediaDescriptor('newProducer', {
        canonicalName: 'NewProducerDTO',
        allowedFields: ['roomId', 'peerId', 'id', 'kind', 'appData'],
        requiredFields: ['roomId', 'peerId', 'id', 'kind', 'appData']
    }),
    roomPeerRoster: createMediaDescriptor('roomPeerRoster', {
        canonicalName: 'RoomPeerRosterDTO',
        allowedFields: ROOM_PEER_ROSTER_DTO_FIELDS,
        requiredFields: ROOM_PEER_ROSTER_DTO_FIELDS,
        nested: {
            peers: {
                type: 'array',
                allowedFields: ROOM_PEER_DTO_FIELDS,
                requiredFields: ROOM_PEER_DTO_FIELDS,
                nested: {
                    producers: {
                        type: 'array',
                        allowedFields: ROOM_PEER_PRODUCER_DTO_FIELDS,
                        requiredFields: ROOM_PEER_PRODUCER_DTO_FIELDS
                    }
                }
            }
        },
        normalize(data) {
            assertExactRoomPeerRosterDTO(data, 'RoomPeerRosterDTO');
            return pickFields(data, ROOM_PEER_ROSTER_DTO_FIELDS);
        }
    }),
    peerClosed: createDescriptor('peerClosed', {
        canonicalName: 'PeerClosedDTO',
        sourceDomain: 'room',
        directions: ['response', 'push'],
        allowedFields: PEER_CLOSED_DTO_FIELDS,
        requiredFields: PEER_CLOSED_DTO_FIELDS,
        normalize(data) {
            return pickFields(assertExactPeerClosedDTO(data, 'PeerClosedDTO'), PEER_CLOSED_DTO_FIELDS);
        }
    }),
    produced: createMediaDescriptor('produced', {
        canonicalName: 'ProducedResult',
        directions: ['response'],
        allowedFields: PRODUCED_FIELDS,
        requiredFields: ['id'],
        normalize: assertExactProducedResult
    }),
    consumerClosed: createMediaDescriptor('consumerClosed', {
        canonicalName: 'ConsumerClosedDTO',
        directions: ['response', 'push'],
        // peerId (producing peer) rides on push events so pending-consumer
        // markers can be swept on peer departure; request responses omit it.
        allowedFields: ['roomId', 'consumerId', 'targetProducerId', 'peerId'],
        requiredFields: ['roomId', 'consumerId']
    }),
    consumerPaused: createMediaDescriptor('consumerPaused', {
        canonicalName: 'ConsumerPausedDTO',
        directions: ['response', 'push'],
        allowedFields: ['roomId', 'consumerId', 'peerId'],
        requiredFields: ['roomId', 'consumerId']
    }),
    consumerResumed: createMediaDescriptor('consumerResumed', {
        canonicalName: 'ConsumerResumedDTO',
        directions: ['response', 'push'],
        allowedFields: ['roomId', 'consumerId', 'peerId'],
        requiredFields: ['roomId', 'consumerId']
    }),
    consumerLayersChanged: createMediaDescriptor('consumerLayersChanged', {
        canonicalName: 'ConsumerLayersChangedDTO',
        allowedFields: ['roomId', 'consumerId', 'spatialLayer', 'temporalLayer'],
        requiredFields: ['roomId', 'consumerId', 'spatialLayer', 'temporalLayer']
    }),
    consumerScore: createMediaDescriptor('consumerScore', {
        canonicalName: 'ConsumerScoreDTO',
        allowedFields: ['roomId', 'consumerId', 'score'],
        requiredFields: ['roomId', 'consumerId', 'score']
    }),
    producerKeyframeRequested: createMediaDescriptor('producerKeyframeRequested', {
        canonicalName: 'ProducerKeyframeRequestedDTO',
        directions: ['push'],
        allowedFields: ['roomId', 'producerId'],
        requiredFields: ['roomId', 'producerId']
    }),
    serverMediaStats: createMediaDescriptor('serverMediaStats', {
        canonicalName: 'ServerMediaStatsDTO',
        directions: ['response', 'push'],
        allowedFields: ['timestamp', 'producers', 'consumers', 'roomSummaries', 'systemHealth', 'aggregates'],
        requiredFields: ['timestamp', 'producers', 'consumers', 'roomSummaries', 'systemHealth', 'aggregates']
    }),
    serverDiagnostics: createMediaDescriptor('serverDiagnostics', {
        canonicalName: 'ServerDiagnosticsDTO',
        directions: ['response', 'push'],
        allowedFields: SERVER_DIAGNOSTICS_FEED_FIELDS,
        requiredFields: SERVER_DIAGNOSTICS_FEED_FIELDS,
        nested: {
            sampler: {
                type: 'object',
                allowedFields: SERVER_DIAGNOSTICS_SAMPLER_FIELDS,
                requiredFields: SERVER_DIAGNOSTICS_SAMPLER_FIELDS
            }
        }
    }),
    transportClosed: createMediaDescriptor('transportClosed', {
        canonicalName: 'TransportClosedDTO',
        allowedFields: ['roomId', 'transportId', 'reason'],
        requiredFields: ['roomId', 'transportId', 'reason']
    }),
    createdPeer: createMediaDescriptor('createdPeer', {
        canonicalName: 'CreatedPeerDTO',
        directions: ['response', 'push'],
        allowedFields: CREATED_PEER_DTO_FIELDS,
        requiredFields: CREATED_PEER_DTO_FIELDS,
        normalize: assertExactCreatedPeerDTO
    }),
    joinedRoom: createMediaDescriptor('joinedRoom', {
        canonicalName: 'JoinedRoomDTO',
        directions: ['response'],
        allowedFields: JOINED_ROOM_DTO_FIELDS,
        requiredFields: ['roomId', 'roomName', 'roomType'],
        nested: {
            peers: {
                type: 'array',
                allowedFields: ROOM_PEER_DTO_FIELDS,
                requiredFields: ['id', 'userId', 'displayName', 'avatarUrl', 'avatarVersion', 'avatarHash', 'producers'],
                nested: {
                    producers: {
                        type: 'array',
                        allowedFields: ROOM_PEER_PRODUCER_DTO_FIELDS,
                        requiredFields: ROOM_PEER_PRODUCER_DTO_FIELDS
                    }
                }
            }
        },
        normalize(data) {
            if (data.roomType === 'voice') {
                assertExactRoomPeerRosterDTO({
                    roomId: data.roomId,
                    rosterRevision: data.rosterRevision,
                    peers: data.peers
                }, 'JoinedRoomDTO roster');
            }
            return pickFields(data, JOINED_ROOM_DTO_FIELDS);
        }
    }),
    mediaOperationRefused: createDescriptor('mediaOperationRefused', {
        canonicalName: 'MediaOperationRefusal', sourceDomain: 'media', directions: ['response'],
        allowedFields: MEDIA_OPERATION_REFUSAL_FIELDS, requiredFields: MEDIA_OPERATION_REFUSAL_FIELDS,
        normalize: assertExactMediaOperationRefusal
    }),
    screenShareWatchResult: createDescriptor('screenShareWatchResult', {
        canonicalName: 'ScreenWatchAdmissionResult',
        sourceDomain: 'ghost-consumer',
        directions: ['response'],
        allowedFields: [
            'version', 'outcome', 'roomId', 'producerId', 'connectionId',
            'ghostPeerId', 'transport', 'routerRtpCapabilities', 'reason'
        ],
        requiredFields: ['version', 'outcome', 'roomId', 'producerId', 'connectionId'],
        normalize(data) {
            assertExactScreenWatchAdmissionResult(data);
            if (data.outcome === 'rejected') throw new TypeError('Watch rejection requires an error envelope');
            return data;
        }
    }),
    stopWatchingScreenAck: createDescriptor('stopWatchingScreenAck', {
        canonicalName: 'ScreenWatchStopResult',
        sourceDomain: 'ghost-consumer',
        directions: ['response'],
        allowedFields: ['roomId', 'producerId', 'watchRequestId', 'ghostPeerId', 'outcome'],
        requiredFields: ['roomId', 'producerId', 'watchRequestId', 'ghostPeerId', 'outcome'],
        normalize: assertExactScreenWatchStopResult
    }),
    ghostTransportConnectResult: createDescriptor('ghostTransportConnectResult', {
        canonicalName: 'GhostTransportConnectResult',
        sourceDomain: 'ghost-consumer',
        directions: ['response'],
        allowedFields: [...GHOST_WATCH_OPERATIONS.connect.identity, 'outcome', 'reason'],
        requiredFields: [...GHOST_WATCH_OPERATIONS.connect.identity, 'outcome'],
        normalize: (data) => assertExactGhostWatchOperationResult('connect', data)
    }),
    ghostConsumerResumeResult: createDescriptor('ghostConsumerResumeResult', {
        canonicalName: 'GhostConsumerResumeResult',
        sourceDomain: 'ghost-consumer',
        directions: ['response'],
        allowedFields: [...GHOST_WATCH_OPERATIONS.resume.identity, 'outcome', 'reason'],
        requiredFields: [...GHOST_WATCH_OPERATIONS.resume.identity, 'outcome'],
        normalize: (data) => assertExactGhostWatchOperationResult('resume', data)
    }),
    ghostConsumer: createDescriptor('ghostConsumer', {
        canonicalName: 'GhostConsumerDTO',
        sourceDomain: 'ghost-consumer',
        directions: ['push'],
        allowedFields: GHOST_CONSUMER_DTO_FIELDS,
        requiredFields: GHOST_CONSUMER_DTO_FIELDS,
        normalize: data => {
            if (data.kind === 'video') assertExactScreenShareVideoLayers(data.availableVideoLayers);
            return data;
        }
    }),
    ghostConsumerClosed: createDescriptor('ghostConsumerClosed', {
        canonicalName: 'GhostConsumerClosedDTO',
        sourceDomain: 'ghost-consumer',
        directions: ['push'],
        allowedFields: ['consumerId', 'producerId', 'targetProducerId', 'ghostPeerId', 'roomId', 'reason'],
        requiredFields: ['consumerId', 'producerId', 'targetProducerId', 'ghostPeerId', 'roomId', 'reason']
    }),
    ghostConsumerPaused: createDescriptor('ghostConsumerPaused', {
        canonicalName: 'GhostConsumerPausedDTO',
        sourceDomain: 'ghost-consumer',
        directions: ['push'],
        allowedFields: ['consumerId', 'producerId', 'targetProducerId', 'ghostPeerId', 'roomId'],
        requiredFields: ['consumerId', 'producerId', 'targetProducerId', 'ghostPeerId', 'roomId']
    }),
    ghostConsumerResumed: createDescriptor('ghostConsumerResumed', {
        canonicalName: 'GhostConsumerResumedDTO',
        sourceDomain: 'ghost-consumer',
        directions: ['push'],
        allowedFields: ['consumerId', 'producerId', 'targetProducerId', 'ghostPeerId', 'roomId'],
        requiredFields: ['consumerId', 'producerId', 'targetProducerId', 'ghostPeerId', 'roomId']
    }),
    screenShareWatcherRoster: createDescriptor('screenShareWatcherRoster', {
        canonicalName: 'ScreenShareWatcherRosterDTO',
        sourceDomain: 'realtime-media',
        directions: ['push'],
        allowedFields: ['roomId', 'producerId', 'sequence', 'reason', 'watchers', 'totalWatchers', 'timestamp'],
        requiredFields: ['roomId', 'producerId', 'sequence', 'watchers', 'totalWatchers', 'timestamp'],
        nested: {
            watchers: {
                type: 'array',
                allowedFields: SCREEN_SHARE_WATCHER_DTO_FIELDS,
                requiredFields: ['userId', 'displayName', 'joinedAt']
            }
        },
        normalize(data) {
            return {
                ...pickFields(data, ['roomId', 'producerId', 'sequence', 'reason', 'totalWatchers', 'timestamp']),
                watchers: Array.isArray(data.watchers) ? data.watchers.map((watcher) => ({ ...watcher })) : null
            };
        }
    }),
    screenShareWatcherDelta: createDescriptor('screenShareWatcherDelta', {
        canonicalName: 'ScreenShareWatcherDeltaDTO',
        sourceDomain: 'realtime-media',
        directions: ['push'],
        allowedFields: ['roomId', 'producerId', 'sequence', 'change', 'reason', 'watcher', 'totalWatchers', 'timestamp'],
        requiredFields: ['roomId', 'producerId', 'sequence', 'change', 'watcher', 'totalWatchers', 'timestamp'],
        nested: {
            watcher: {
                type: 'object',
                allowedFields: SCREEN_SHARE_WATCHER_DTO_FIELDS,
                requiredFields: ['userId', 'displayName', 'joinedAt']
            }
        }
    }),
    screenShareWatcherLifecycle: createDescriptor('screenShareWatcherLifecycle', {
        canonicalName: 'ScreenShareWatcherLifecycleDTO',
        sourceDomain: 'realtime-media',
        directions: ['push'],
        allowedFields: [
            'roomId',
            'producerId',
            'sharerPeerId',
            'sharerUserId',
            'sequence',
            'reason',
            'eventType',
            'watcherUserId',
            'watcherPeerId',
            'watcherDisplayName',
            'watcherJoinedAt',
            'occurredAt',
            'idempotencyKey'
        ],
        requiredFields: ['roomId', 'producerId', 'eventType', 'watcherUserId', 'occurredAt']
    }),
    screenShareLifecycle: createDescriptor('screenShareLifecycle', {
        canonicalName: 'ScreenShareLifecycleDTO',
        sourceDomain: 'realtime-media',
        directions: ['push'],
        allowedFields: ['roomId', 'producerId', 'state', 'reason', 'width', 'height', 'occurredAtMs', 'sequence', 'ownerPeerId'],
        requiredFields: ['roomId', 'producerId', 'state', 'occurredAtMs', 'sequence']
    }),
    soundboardSoundAdded: createDescriptor('soundboardSoundAdded', {
        canonicalName: 'SoundboardSoundAddedDTO',
        sourceDomain: 'soundboard',
        directions: ['push'],
        allowedFields: ['sound', 'roomId'],
        requiredFields: ['sound', 'roomId'],
        nested: {
            sound: {
                type: 'object',
                allowedFields: SOUND_DTO_FIELDS,
                requiredFields: ['soundId', 'name', 'fileName', 'mimeType', 'fileSizeBytes', 'durationMs']
            }
        }
    }),
    soundboardSoundTriggered: createDescriptor('soundboardSoundTriggered', {
        canonicalName: 'SoundboardSoundTriggeredDTO',
        sourceDomain: 'soundboard',
        directions: ['push'],
        allowedFields: ['soundId', 'roomId', 'triggeredBy', 'name', 'mimeType', 'durationMs'],
        requiredFields: ['soundId', 'roomId', 'triggeredBy']
    }),
    soundboardSoundDeleted: createDescriptor('soundboardSoundDeleted', {
        canonicalName: 'SoundboardSoundDeletedDTO',
        sourceDomain: 'soundboard',
        directions: ['push'],
        allowedFields: SOUNDBOARD_SOUND_DELETED_DTO_FIELDS,
        requiredFields: SOUNDBOARD_SOUND_DELETED_DTO_FIELDS,
        normalize: assertExactSoundboardSoundDeletedDTO
    }),
    soundboardSettingsUpdated: createDescriptor('soundboardSettingsUpdated', {
        canonicalName: 'SoundboardSettingsUpdatedDTO',
        sourceDomain: 'soundboard',
        directions: ['response', 'push'],
        allowedFields: ['settings'],
        requiredFields: ['settings'],
        nested: {
            settings: {
                type: 'object',
                allowedFields: SOUNDBOARD_SETTINGS_DTO_FIELDS,
                requiredFields: ['roomId', 'enabled', 'maxSounds', 'maxFileSizeBytes', 'maxDurationMs', 'allowedFormats', 'cooldownMs']
            }
        }
    })
});

export const EXACT_SOURCE_DOMAINS = Object.freeze(['e2ee', 'ghost-consumer', 'media', 'realtime-media']);

function pruneUnknownFields(source, descriptor, parentPath = '') {
    const data = {};
    const droppedFields = [];
    for (const [field, value] of Object.entries(source)) {
        const fieldPath = parentPath ? `${parentPath}.${field}` : field;
        if (!descriptor.allowedFields.includes(field)) {
            droppedFields.push(fieldPath);
            continue;
        }
        const nested = descriptor.nested?.[field];
        data[field] = value;
        if (!nested || value === null) continue;
        const prune = (entry, path) => {
            if (!asObject(entry)) return entry;
            const result = pruneUnknownFields(entry, nested, path);
            droppedFields.push(...result.droppedFields);
            return result.data;
        };
        if (nested.type === 'array' && Array.isArray(value)) data[field] = value.map((entry, index) => prune(entry, `${fieldPath}[${index}]`));
        else if (nested.type === 'object') data[field] = prune(value, fieldPath);
    }
    return { data, droppedFields: droppedFields.sort() };
}

function validateNestedObject(value, descriptor, path) {
    const source = asObject(value);
    if (!source) {
        return [`${path} must be an object`];
    }

    return [
        ...findUnexpectedFields(source, descriptor.allowedFields, path)
            .map((field) => `Unexpected field ${field}`),
        ...requireFields(source, descriptor.requiredFields)
            .map((field) => `${path} missing required field ${field}`),
        ...validateNestedFields(source, descriptor, path)
    ];
}

function validateNestedFields(data, descriptor, parentPath = '') {
    const errors = [];

    for (const [field, nestedDescriptor] of Object.entries(descriptor.nested || {})) {
        if (!hasOwn(data, field)) {
            continue;
        }

        const value = data[field];
        const fieldPath = parentPath ? `${parentPath}.${field}` : field;
        if (value === null && nestedDescriptor.nullable === true) {
            continue;
        }
        if (nestedDescriptor.type === 'array') {
            if (!Array.isArray(value)) {
                errors.push(`${fieldPath} must be an array`);
                continue;
            }
            value.forEach((entry, index) => {
                errors.push(...validateNestedObject(entry, nestedDescriptor, `${fieldPath}[${index}]`));
            });
            continue;
        }

        errors.push(...validateNestedObject(value, nestedDescriptor, fieldPath));
    }

    return errors;
}

export function createNonChatSocketContractRegistry() {
    function getDescriptor(eventName) {
        return DESCRIPTORS[String(eventName || '').trim()] || null;
    }

    function validateEnvelope(envelope) {
        const eventName = String(envelope?.event || '').trim();
        const descriptor = getDescriptor(eventName);
        const direction = normalizeDirection(envelope);

        if (!descriptor) {
            return {
                known: false,
                accepted: true,
                eventName,
                direction
            };
        }

        const rawData = envelope?.data;
        if (!asObject(rawData)) {
            return {
                known: true,
                accepted: false,
                eventName,
                canonicalName: descriptor.canonicalName,
                sourceDomain: descriptor.sourceDomain,
                direction,
                reason: 'invalid-data-shape',
                errors: [`${descriptor.canonicalName} data must be an object`]
            };
        }
        if (
            eventName === 'e2eeEncryptedRoomEventAvailable' &&
            direction === 'push' &&
            hasOwn(rawData, 'timingDiagnostics')
        ) {
            return {
                known: true,
                accepted: false,
                eventName,
                canonicalName: descriptor.canonicalName,
                sourceDomain: descriptor.sourceDomain,
                direction,
                reason: 'unexpected-fields',
                errors: [`${descriptor.canonicalName} push contains unexpected field timingDiagnostics`]
            };
        }

        const { data, droppedFields } = EXACT_SOURCE_DOMAINS.includes(descriptor.sourceDomain)
            ? { data: rawData, droppedFields: [] } : pruneUnknownFields(rawData, descriptor);
        const unexpectedRawFields = findUnexpectedFields(data, descriptor.allowedFields);
        const missingFields = requireFields(data, descriptor.requiredFields);
        const nestedErrors = validateNestedFields(data, descriptor);
        if (unexpectedRawFields.length > 0 || missingFields.length > 0 || nestedErrors.length > 0) {
            return {
                known: true,
                accepted: false,
                eventName,
                canonicalName: descriptor.canonicalName,
                sourceDomain: descriptor.sourceDomain,
                direction,
                reason: unexpectedRawFields.length > 0
                    ? 'unexpected-fields'
                    : missingFields.length > 0
                        ? 'missing-required-fields'
                        : 'invalid-nested-data-shape',
                errors: [
                    ...unexpectedRawFields.map((field) => `${descriptor.canonicalName} contains unexpected field ${field}`),
                    ...missingFields.map((field) => `${descriptor.canonicalName} missing required field ${field}`),
                    ...nestedErrors
                ]
            };
        }

        if (!descriptor.directions.includes(direction)) {
            return {
                known: true,
                accepted: false,
                eventName,
                canonicalName: descriptor.canonicalName,
                sourceDomain: descriptor.sourceDomain,
                direction,
                reason: 'invalid-direction',
                errors: [`${descriptor.canonicalName} does not allow ${direction} direction`]
            };
        }

        let dto;
        try {
            assertSocketClientIds(eventName, data);
            dto = descriptor.normalize(data);
        } catch (error) {
            return {
                known: true,
                accepted: false,
                eventName,
                canonicalName: descriptor.canonicalName,
                sourceDomain: descriptor.sourceDomain,
                direction,
                reason: 'invalid-canonical-data',
                errors: [error?.message || String(error)]
            };
        }
        if (!dto || typeof dto !== 'object' || Array.isArray(dto)) {
            return {
                known: true,
                accepted: false,
                eventName,
                canonicalName: descriptor.canonicalName,
                sourceDomain: descriptor.sourceDomain,
                direction,
                reason: 'normalizer-returned-empty',
                errors: [`${descriptor.canonicalName} normalizer returned empty DTO`]
            };
        }

        return {
            known: true,
            accepted: true,
            eventName,
            canonicalName: descriptor.canonicalName,
            sourceDomain: descriptor.sourceDomain,
            direction,
            dto: clone(dto),
            droppedFields
        };
    }

    return Object.freeze({
        getDescriptor,
        validateEnvelope,
        getDiagnostics() {
            return {
                source: 'client-v2-non-chat-socket-contract-registry',
                canonicalDtoNames: Array.from(new Set(
                    Object.values(DESCRIPTORS).map((descriptor) => descriptor.canonicalName)
                )).sort(),
                events: Object.fromEntries(Object.entries(DESCRIPTORS).map(([eventName, descriptor]) => [
                    eventName,
                    {
                        canonicalName: descriptor.canonicalName,
                        sourceDomain: descriptor.sourceDomain,
                        directions: [...descriptor.directions],
                        allowedFields: [...descriptor.allowedFields],
                        requiredFields: [...descriptor.requiredFields]
                    }
                ]))
            };
        }
    });
}

export const DECRYPTED_CACHE_EVENT_ANNOTATION_FIELDS = Object.freeze(['replayPreparedContext']);
import { parseUuidId as assertRoomAuthorityUuid, parseBetterAuthId, parseServerProfileId, parseBase64UrlId, parseSequenceId } from './idFamilyContract.mjs';
import { SOCKET_OUTBOUND_MESSAGE_MAX_BYTES } from './socketEnvelopeContract.mjs';
import { assertDeviceCredentialIds } from './e2eeIdentityIdContract.mjs';
import { assertAuthorityCounter } from './authorityValueContract.mjs';
import { ROOM_CHAT_REFUSAL_CODES } from './chatDtoContract.mjs';

// Shared client/server contract values for E2EE room event delivery.
// These are per-response page budgets, not total history limits. Clients keep
// following the returned cursor/hasMore contract until they have caught up.
export const ENCRYPTED_ROOM_HISTORY_PAGE_LIMIT = 100;
// Room MLS state can include a large active roster and per-device authority.
// Fetch it in deterministic roster pages and reassemble client-side before use.
export const E2EE_ROOM_MLS_STATE_ROSTER_PAGE_LIMIT = 100;
export const ROOM_MLS_STATE_PAGE_FIELDS = Object.freeze([
  'serverProfileId', 'authorityScope', 'roomId', 'requesterDeviceId', 'group', 'externalJoinInfo',
  'preparedContext', 'requesterMembership', 'latestCommit', 'activeMembers', 'genesisCreatorDevice',
  'rosterPage', 'pendingLeafRemovals', 'pendingSelfLeaves'
]);
export const ROOM_MLS_STATE_ROSTER_PAGE_FIELDS = Object.freeze([
  'offset', 'limit', 'returnedCount', 'totalCount', 'nextOffset'
]);
export const ROOM_MEMBER_REMOVED_CODE = 'ROOM_MEMBER_REMOVED';
export const ROOM_OWNER_AUTHORITY_FIELDS = Object.freeze(['serverProfileId', 'roomId', 'mlsGroupId', 'requesterDeviceId', 'owner', 'ownerAuthorityChain']);
export const ROOM_OWNER_AUTHORITY_OWNER_FIELDS = Object.freeze(['userId', 'membershipGeneration', 'ownerRoleEpoch']);
export const CONVERSATION_ACCESS_DENIED_CODE = 'CONVERSATION_ACCESS_DENIED';
export const ROOM_MLS_MEMBERSHIP_REQUIRED_CODE = 'E2EE_ROOM_MLS_MEMBERSHIP_REQUIRED';
export const MEMBERSHIP_COMMIT_REFUSAL_CODES = Object.freeze([CONVERSATION_ACCESS_DENIED_CODE, ROOM_MLS_MEMBERSHIP_REQUIRED_CODE]);
export const APP_EVENT_RESERVATION_NOT_FOUND_CODE = 'E2EE_APP_EVENT_RESERVATION_NOT_FOUND';
export const APP_EVENT_RESERVATION_CONSUMED_CODE = 'E2EE_APP_EVENT_RESERVATION_CONSUMED';
export const UNRESOLVABLE_COMMIT_CODES = Object.freeze([APP_EVENT_RESERVATION_NOT_FOUND_CODE, APP_EVENT_RESERVATION_CONSUMED_CODE]);

export const ROOM_MUTATION_TARGET_NOT_FOUND_CODE = 'E2EE_MUTATION_TARGET_NOT_FOUND';
export const ROOM_MUTATION_NOT_AUTHOR_CODE = 'E2EE_MUTATION_NOT_AUTHOR';
export const MESSAGE_DELETE_TARGET_NOT_FOUND_CODE = 'E2EE_DELETE_TARGET_NOT_FOUND';
export const MESSAGE_DELETE_TARGET_ALREADY_RETRACTED_CODE = 'E2EE_DELETE_TARGET_ALREADY_RETRACTED';
export const MESSAGE_DELETE_PERMISSION_DENIED_CODE = 'E2EE_DELETE_PERMISSION_DENIED';
export const MESSAGE_EDIT_PERMISSION_DENIED_CODE = 'E2EE_EDIT_PERMISSION_DENIED';
export const TERMINAL_MUTATION_REFUSAL_CODES = Object.freeze([
  ROOM_MUTATION_TARGET_NOT_FOUND_CODE, ROOM_MUTATION_NOT_AUTHOR_CODE,
  MESSAGE_DELETE_TARGET_NOT_FOUND_CODE, MESSAGE_DELETE_TARGET_ALREADY_RETRACTED_CODE,
  MESSAGE_DELETE_PERMISSION_DENIED_CODE, MESSAGE_EDIT_PERMISSION_DENIED_CODE
]);
export const SETTLED_COMMIT_REFUSAL_CODES = Object.freeze([
  ...TERMINAL_MUTATION_REFUSAL_CODES, ...MEMBERSHIP_COMMIT_REFUSAL_CODES,
  ROOM_CHAT_REFUSAL_CODES.reactionsDisabled, ROOM_CHAT_REFUSAL_CODES.editsDisabled, ROOM_CHAT_REFUSAL_CODES.editWindowClosed
]);
export const ATTACHMENT_UPLOAD_REFUSAL_CODES = Object.freeze({
  disabled: 'E2EE_ATTACHMENT_UPLOAD_DISABLED', tooLarge: 'E2EE_ATTACHMENT_TOO_LARGE',
  storageQuota: 'E2EE_ATTACHMENT_STORAGE_QUOTA', storageFull: 'UPLOAD_STORAGE_FULL', sessionMissing: 'E2EE_UPLOAD_SESSION_MISSING'
});
export const ATTACHMENT_COMPLETION_REFUSAL_CODES = Object.freeze([
  ...SETTLED_COMMIT_REFUSAL_CODES, ...Object.values(ATTACHMENT_UPLOAD_REFUSAL_CODES)
]);
export const NON_COMMIT_PROOF_REFUSAL_CODES = Object.freeze(SETTLED_COMMIT_REFUSAL_CODES.filter(code => code !== CONVERSATION_ACCESS_DENIED_CODE));
export const ATTACHMENT_COMPLETION_PROOF_CODES = Object.freeze(ATTACHMENT_COMPLETION_REFUSAL_CODES.filter(code => code !== CONVERSATION_ACCESS_DENIED_CODE));
export const MESSAGE_HIDE_EVENT_TYPE = 'message.hide';
export const AUTHOR_ONLY_ROOM_MUTATIONS = Object.freeze({
  'message.edit': Object.freeze({ eventName: 'chatMessageEdited', actorField: 'editedBy' }),
  'attachment.add': Object.freeze({ eventName: 'messageFileAttached', actorField: 'uploadedBy' })
});
const AUTHOR_ONLY_CONVERSATION_ACTOR_FIELDS = new Map(Object.values(AUTHOR_ONLY_ROOM_MUTATIONS)
  .map(({ eventName, actorField }) => [eventName, actorField]));

export function isAuthorOnlyRoomMutation(visibleEventType) {
  return Object.hasOwn(AUTHOR_ONLY_ROOM_MUTATIONS, visibleEventType);
}

export function isNonAuthorConversationMutation(message, eventName, dto) {
  const actorField = AUTHOR_ONLY_CONVERSATION_ACTOR_FIELDS.get(eventName);
  return actorField !== undefined && dto[actorField] !== message.userId;
}

export const ROOM_MLS_STATE_REFUSAL_CODES = Object.freeze([
  CONVERSATION_ACCESS_DENIED_CODE, 'E2EE_ROOM_AUTHORITY_RETIRED', 'E2EE_DEVICE_REVOKED'
]);

export function isRoomMlsStateRefusalCode(code) {
  return ROOM_MLS_STATE_REFUSAL_CODES.includes(code);
}

export function assertRoomMlsStateResult(result) {
  if (result?.outcome === 'available') {
    assertRoomAuthorityObject(result, ['outcome', 'value'], 'room MLS state result');
    if (!result.value || typeof result.value !== 'object' || Array.isArray(result.value)) {
      throw new TypeError('available room MLS state value must be an object');
    }
  } else {
    assertRoomAuthorityObject(result, ['outcome', 'code'], 'room MLS state result');
    if (result.outcome !== 'refused' || !isRoomMlsStateRefusalCode(result.code)) {
      throw new TypeError('room MLS state refusal is invalid');
    }
  }
  return result;
}

export function roomMlsStateAvailable(value) {
  return Object.freeze(assertRoomMlsStateResult({ outcome: 'available', value }));
}

export function roomMlsStateRefused(code) {
  return Object.freeze(assertRoomMlsStateResult({ outcome: 'refused', code }));
}

export function assertRoomMlsStateRosterPage(rosterPage, expectedOffset = rosterPage?.offset) {
  assertRoomAuthorityObject(rosterPage, ROOM_MLS_STATE_ROSTER_PAGE_FIELDS, 'e2eeRoomConversationMlsState.rosterPage');
  for (const field of ['offset', 'limit', 'returnedCount', 'totalCount']) {
    if (!Number.isSafeInteger(rosterPage[field]) || rosterPage[field] < 0) {
      throw new TypeError(`[MLSGroupManager] rosterPage.${field} must be a JSON safe integer`);
    }
  }
  const { offset, limit, returnedCount, totalCount, nextOffset } = rosterPage;
  if (limit !== E2EE_ROOM_MLS_STATE_ROSTER_PAGE_LIMIT) {
    throw new Error('[MLSGroupManager] rosterPage.limit does not match the room MLS state page contract');
  }
  if (offset !== expectedOffset) {
    throw new Error('[MLSGroupManager] rosterPage.offset does not match the requested page offset');
  }
  if (nextOffset !== null && (!Number.isSafeInteger(nextOffset) || nextOffset < 0)) {
    throw new TypeError('[MLSGroupManager] rosterPage.nextOffset must be a JSON safe integer');
  }
  if (offset > totalCount || offset + returnedCount > totalCount || returnedCount > limit) {
    throw new Error('[MLSGroupManager] rosterPage counts exceed the page budget or totalCount');
  }
  if (nextOffset !== null && nextOffset !== offset + returnedCount) {
    throw new Error('[MLSGroupManager] rosterPage.nextOffset must equal offset plus returnedCount');
  }
  if (nextOffset !== null && returnedCount === 0) {
    throw new Error('[MLSGroupManager] rosterPage.nextOffset cannot advance from an empty page');
  }
  if (nextOffset === null && offset + returnedCount !== totalCount) {
    throw new Error('[MLSGroupManager] final rosterPage does not reach totalCount');
  }
  return rosterPage;
}

export function assertRoomMlsStatePage(data) {
  assertRoomAuthorityObject(data, ROOM_MLS_STATE_PAGE_FIELDS, 'e2eeRoomConversationMlsState');
  for (const field of ['serverProfileId', 'roomId', 'requesterDeviceId']) {
    assertRoomAuthorityString(data[field], `state.${field}`);
  }
  assertRoomAuthorityScope(data.authorityScope);
  assertPendingLeafRemovals(data.pendingLeafRemovals, E2EE_ROOM_MLS_STATE_ROSTER_PAGE_LIMIT);
  assertPendingSelfLeaves(data.pendingSelfLeaves, E2EE_ROOM_MLS_STATE_ROSTER_PAGE_LIMIT);
  assertRoomMlsStateRosterPage(data.rosterPage);
  if (!Array.isArray(data.activeMembers) || data.activeMembers.length !== data.rosterPage.returnedCount) {
    throw new Error('[MLSGroupManager] activeMembers length does not match rosterPage.returnedCount');
  }
  return data;
}
export const ENCRYPTED_ROOM_HISTORY_PAGE_MAX_BYTES = 2_500_000;
export const ENCRYPTED_ROOM_PAGE_ENVELOPE_RESERVE_BYTES = 64_000;
export const ENCRYPTED_ROOM_SINGLE_EVENT_PAGE_MAX_BYTES = SOCKET_OUTBOUND_MESSAGE_MAX_BYTES - ENCRYPTED_ROOM_PAGE_ENVELOPE_RESERVE_BYTES;
export const ENCRYPTED_ROOM_UNDELIVERABLE_EVENT_FIELDS = Object.freeze(['eventId', 'groupSequence', 'epoch', 'eventKind', 'visibleEventType', 'senderUserId', 'senderDeviceId', 'createdAt', 'byteLength']);
export const ROOM_HISTORY_PAGE_EVENT_KINDS = Object.freeze(['application', 'mls_commit']);
export const ROOM_PROTOCOL_CONTROL_PAGE_EVENT_KINDS = Object.freeze(['history_request', 'history_grant', 'owner_role_transition']);
export const ROOM_CATCH_UP_PAGE_EVENT_KINDS = Object.freeze([...ROOM_HISTORY_PAGE_EVENT_KINDS, ...ROOM_PROTOCOL_CONTROL_PAGE_EVENT_KINDS]);

export function readUndeliverableRoomEvent(data, allowedEventKinds, label) {
  const name = `${label}.undeliverableEvent`;
  if (!data || !Object.hasOwn(data, 'undeliverableEvent')) throw new TypeError(`${name} is required`);
  const event = data.undeliverableEvent;
  if (event === null) return null;
  if (!event || typeof event !== 'object' || Array.isArray(event)
      || Object.keys(event).length !== ENCRYPTED_ROOM_UNDELIVERABLE_EVENT_FIELDS.length
      || ENCRYPTED_ROOM_UNDELIVERABLE_EVENT_FIELDS.some(field => !Object.hasOwn(event, field))) throw new TypeError(`${name} fields are invalid`);
  parseSequenceId(event.eventId, `${name}.eventId`);
  if (!Number.isSafeInteger(event.groupSequence) || event.groupSequence < 1
      || !Number.isSafeInteger(event.epoch) || event.epoch < 0
      || !allowedEventKinds.includes(event.eventKind)
      || (event.visibleEventType !== null && typeof event.visibleEventType !== 'string')
      || typeof event.createdAt !== 'string' || !Number.isFinite(Date.parse(event.createdAt))
      || new Date(event.createdAt).toISOString() !== event.createdAt
      || !Number.isSafeInteger(event.byteLength) || event.byteLength <= ENCRYPTED_ROOM_SINGLE_EVENT_PAGE_MAX_BYTES
      || !Array.isArray(data.events) || data.events.length !== 0) throw new TypeError(`${name} is invalid`);
  if (event.senderUserId !== null) parseBetterAuthId(event.senderUserId, `${name}.senderUserId`);
  if (event.senderDeviceId !== null) assertRoomAuthorityUuid(event.senderDeviceId, `${name}.senderDeviceId`);
  return Object.freeze({ ...event });
}

export const ENCRYPTED_ROOM_EVENT_MAX_PAYLOAD_BYTES = 1_000_000;
export const ENCRYPTED_ROOM_EVENT_MAX_AUTHENTICATED_DATA_BYTES = 64_000;

// History-transfer grants are chunked HPKE seals of decrypted history.
// One transfer is fetched in a single response (one request_id), so the whole
// grant set must stay inside the 5 MB client ingress guard: 32 chunks x 96 KB
// of ciphertext plus per-row approval header/signature overhead. The approving
// client refuses to submit a transfer needing more chunks than this, and the
// server refuses any chunk larger than the byte cap, so no accepted grant set
// can be undeliverable once stored.
export const HISTORY_TRANSFER_MAX_CHUNK_CIPHERTEXT_BYTES = 96 * 1024;
export const HISTORY_TRANSFER_MAX_CHUNK_COUNT = 32;
export const HISTORY_TRANSFER_MAX_PARTITION_COUNT = 32;
export const HISTORY_TRANSFER_MAX_TOTAL_CHUNK_COUNT = HISTORY_TRANSFER_MAX_CHUNK_COUNT * HISTORY_TRANSFER_MAX_PARTITION_COUNT;
export const HISTORY_TRANSFER_PROTOCOL = 'speakeasy-room-history-transfer-v2';
export const HISTORY_TRANSFER_SOURCE_REFUSAL_REASONS = Object.freeze(['E2EE_HISTORY_TRANSFER_TOO_LARGE', 'E2EE_HISTORY_TRANSFER_RECORD_TOO_LARGE']);

export const ROOM_ADMISSION_AUTHORIZATION_FIELDS = Object.freeze([
  'protocol',
  'authorizationKind',
  'authorizationId',
  'roomId',
  'mlsGroupId',
  'targetUserId',
  'targetMembershipGeneration',
  'authorizingOwnerUserId',
  'authorizingOwnerDeviceId',
  'authorizingDevicePublicKey',
  'authorizingDeviceTrustEpoch',
  'authorizingOwnerMembershipGeneration',
  'authorizingOwnerRoleEpoch',
  'authorizedAt'
]);

export const ROOM_ADMISSION_AUTHORIZATION_EVIDENCE_FIELDS = Object.freeze([
  'authorizationId',
  'authorization',
  'canonicalBytes',
  'canonicalHash',
  'signature',
  'signerCertificateChain',
  'ownerAuthorityChain'
]);

export const ROOM_ADMISSION_OWNER_AUTHORITY_CHAIN_ENTRY_FIELDS = Object.freeze([
  'transition',
  'canonicalBytes',
  'transitionHash',
  'signature',
  'signerCertificateChain'
]);

export const ROOM_ADMISSION_AUTHENTICATED_DATA_FIELDS = Object.freeze([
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
  'admissionAuthorizationId',
  'admissionAuthorizationHash',
  'createdAt'
]);

export const ROOM_ADMISSION_JOIN_PREPARED_FIELDS = Object.freeze([
  'authorityTransition',
  'roomIncarnationId',
  'serverAuthorityRevision',
  'expectedTransitionRevision',
  'serverProfileId',
  'roomId',
  'joinerDeviceId',
  'mlsGroupId',
  'groupSequence',
  'epoch',
  'group',
  'externalJoinInfo',
  'preparedContext',
  'clientEventId',
  'authenticatedData',
  'roomAdmissionAuthorization',
  'genesisCreatorDevice',
  'resyncLeafIndex'
]);

export const ROOM_ADMISSION_PENDING_ADD_JOIN_PREPARED_FIELDS = Object.freeze([
  ...ROOM_ADMISSION_JOIN_PREPARED_FIELDS,
  'authorizationId'
]);

export const E2EE_ENCRYPTED_ROOM_EVENT_FIELDS = Object.freeze([
  'eventId',
  'serverProfileId',
  'roomId',
  'mlsGroupId',
  'groupSequence',
  'epoch',
  'eventKind',
  'visibleEventType',
  'visibleTargetEventId',
  'visibleTargetAttachmentId',
  'retractedAt',
  'retractedBy',
  'senderUserId',
  'senderDeviceId',
  'recipientDeviceId',
  'clientEventId',
  'mlsMessage',
  'authenticatedData',
  'authenticatedDataJson',
  'roomAdmissionAuthorization',
  'ownerRoleTransitionSignature',
  'ownerRoleTransitionSignerCertificateChain',
  'replayPreparedContext',
  'ciphersuite',
  'mlsProtocolVersion',
  'createdAt'
]);

export const E2EE_ENCRYPTED_FILE_UPLOADED_FIELDS = Object.freeze([
  'uploadId',
  'serverProfileId',
  'roomId',
  'attachmentId',
  'ciphertextSize',
  'event',
  'success'
]);

export const ROOM_AUTHORITY_RESPONSE_FIELDS = Object.freeze([
  'authorityTransition', 'roomIncarnationId', 'serverAuthorityRevision', 'expectedTransitionRevision'
]);
export const ROOM_AUTHORITY_RESPONSE_EVENTS = Object.freeze([
  'e2eeRoomConversationMlsCreatePrepared', 'e2eeRoomConversationMlsCreated',
  'e2eeRoomConversationExternalJoinPrepared', 'e2eeRoomConversationExternalJoinCommitted',
  'e2eeRoomConversationPendingAddExternalJoinPrepared', 'e2eeRoomConversationPendingAddExternalJoinCommitted',
  'e2eeRoomConversationMemberRemovePrepared', 'e2eeRoomConversationMemberRemoved',
  'e2eeRoomConversationDeviceRemovePrepared', 'e2eeRoomConversationDeviceRemoved',
  'e2eeRoomConversationSelfUpdatePrepared', 'e2eeRoomConversationSelfUpdated',
  'e2eeRoomConversationMemberSelfRemovePrepared', 'e2eeRoomConversationMemberSelfRemoveUploaded',
  'e2eeRoomConversationMemberSelfRemoveDrainPrepared', 'e2eeRoomConversationMemberSelfRemoveDrained',
  'e2eeIdentityReplacementRoomJoinPrepared', 'e2eeIdentityReplacementRoomJoinCommitted',
  'e2eeIdentityReplacementRoomRemovePrepared', 'e2eeIdentityReplacementRoomRemoveCommitted',
  'e2eeRoomConversationExternalJoinInfoPublished', 'e2eeEncryptedRoomProtocolControlEventStored'
]);
export const ROOM_EXTERNAL_JOIN_PUBLICATION_COMMITTED_STATUS = 'committed';
export const ROOM_AUTHORITY_REQUEST_FIELDS = Object.freeze([
  'operationId', 'transitionId', 'expectedTransitionRevision'
]);

const roomAuthorityCommonPreparationFields = ['serverProfileId', 'roomId', 'mlsGroupId', 'groupSequence', 'epoch', 'group', 'preparedContext', 'clientEventId', 'authenticatedData'];
export const ROOM_AUTHORITY_PREPARED_TARGET_FIELDS = Object.freeze({
  room_bootstrap: ['serverProfileId', 'roomId', 'authorizationId', 'mlsGroupId', 'group', 'externalJoinInfo', 'preparedContext', 'requesterMembership', 'latestCommit', 'activeMembers', 'clientEventId', 'authenticatedData', 'roomAdmissionAuthorization'],
  room_external_join: [...roomAuthorityCommonPreparationFields, 'externalJoinInfo', 'roomAdmissionAuthorization', 'genesisCreatorDevice', 'resyncLeafIndex'],
  room_pending_add: [...roomAuthorityCommonPreparationFields, 'authorizationId', 'externalJoinInfo', 'roomAdmissionAuthorization', 'genesisCreatorDevice'],
  room_member_remove: [...roomAuthorityCommonPreparationFields, 'ownerDeviceId', 'targetUserId', 'targetLeafIndexes'],
  room_device_remove: [...roomAuthorityCommonPreparationFields, 'committerDeviceId', 'targetDeviceId', 'targetLeafIndex'],
  room_self_update: [...roomAuthorityCommonPreparationFields, 'committerDeviceId'],
  room_self_remove: [...roomAuthorityCommonPreparationFields, 'leaverDeviceId', 'targetLeafIndexes', 'viableCommitter', 'ownerSelfLeave', 'ownerTransfer'],
  room_drain_remove: [...roomAuthorityCommonPreparationFields, 'pendingSelfRemoveIds', 'committerDeviceId', 'targetUserId', 'pendingSelfRemoves'],
  room_identity_replace_join: [...roomAuthorityCommonPreparationFields, 'replacementId', 'externalJoinInfo', 'roomAdmissionAuthorization', 'genesisCreatorDevice', 'oldDeviceIds', 'oldLeafIndexes'],
  room_identity_replace_remove: [...roomAuthorityCommonPreparationFields, 'replacementId', 'oldDeviceIds', 'oldLeafIndexes'],
  room_external_join_publish: ['serverProfileId', 'roomId', 'requesterDeviceId', 'mlsGroupId', 'externalJoinId', 'groupSequence', 'epoch', 'preparedContext', 'clientEventId'],
  room_protocol_control: ['serverProfileId', 'roomId', 'senderDeviceId', 'recipientDeviceId', 'mlsGroupId', 'groupSequence', 'epoch', 'eventKind', 'preparedContext', 'clientEventId', 'authenticatedData', 'ownerRoleTransition'],
  room_enrollment_satisfied: ['serverProfileId', 'roomId', 'mlsGroupId', 'epoch'],
  room_device_remove_satisfied: ['serverProfileId', 'roomId', 'mlsGroupId', 'epoch'],
  room_drain_remove_satisfied: ['serverProfileId', 'roomId', 'mlsGroupId', 'epoch']
});
const roomAuthoritySubjectFields = Object.freeze({
  room_bootstrap: ['authorizationId'], room_external_join: [], room_pending_add: ['authorizationId'],
  room_member_remove: ['targetUserId'], room_device_remove: ['targetDeviceId'], room_self_update: [], room_self_remove: [],
  room_drain_remove: ['pendingSelfRemoveIds'], room_identity_replace_join: ['replacementId'],
  room_identity_replace_remove: ['replacementId'], room_external_join_publish: [],
  room_protocol_control: ['eventKind'], room_enrollment_satisfied: [], room_device_remove_satisfied: [], room_drain_remove_satisfied: []
});
const roomAuthorityReceiptResultFields = Object.freeze([
  'event', 'externalJoinInfo', 'group', 'publication', 'member', 'removedMember',
  'remainingRevocationRoomIds', 'selfRemove', 'ownerTransitionHash'
]);

function assertRoomAuthorityObject(value, fields, label) {
  if (!fields || !value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).length !== fields.length || fields.some(field => !Object.hasOwn(value, field))) {
    throw new Error(`${label} fields are invalid`);
  }
  return value;
}

function assertRoomAuthorityString(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} is invalid`);
}



export function assertRoomAuthorityRosterContext(value) {
  assertRoomAuthorityObject(value, ['groupContext', 'identityAuthority', 'users'], 'room authority roster context');
  const group = assertRoomAuthorityObject(value.groupContext, [
    'extensionVersion', 'serverProfileId', 'roomId', 'mlsGroupId', 'conversationType',
    'admissionAuthorizationRequired', 'historyTransferEnabled'
  ], 'room authority group context');
  parseServerProfileId(group.serverProfileId, 'serverProfileId');
  assertRoomAuthorityUuid(group.roomId, 'roomId');
  parseBase64UrlId(group.mlsGroupId, 'mlsGroupId');
  if (group.extensionVersion !== 'speakeasy-room-conversation-mls-v2'
      || !['text', 'voice'].includes(group.conversationType)
      || typeof group.admissionAuthorizationRequired !== 'boolean' || typeof group.historyTransferEnabled !== 'boolean') throw new Error('room authority group context is invalid');
  const authority = assertRoomAuthorityObject(value.identityAuthority, [
    'serverProfileId', 'roomId', 'revokedDeviceIds', 'revokedCertificates', 'devices'
  ], 'room identity authority');
  if (authority.serverProfileId !== group.serverProfileId || authority.roomId !== group.roomId
      || !Array.isArray(authority.revokedDeviceIds) || !Array.isArray(authority.devices) || !Array.isArray(value.users)) throw new Error('room identity authority scope is invalid');
  for (const deviceId of authority.revokedDeviceIds) assertRoomAuthorityUuid(deviceId, 'revokedDeviceId');
  if (!Array.isArray(authority.revokedCertificates)) throw new Error('room revoked certificates must be an array');
  for (const entry of authority.revokedCertificates) {
    assertRoomAuthorityObject(entry, ['certificateHash', 'revokedAt'], 'revoked certificate');
    if (typeof entry.certificateHash !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(entry.certificateHash) ||
        typeof entry.revokedAt !== 'string' || !Number.isFinite(Date.parse(entry.revokedAt)) || new Date(entry.revokedAt).toISOString() !== entry.revokedAt) {
      throw new Error('room revoked certificate is invalid');
    }
  }
  const credentialFields = ['credentialVersion', 'serverProfileId', 'userId', 'userIdentityPublicKey',
    'userIdentityGeneration', 'deviceId', 'deviceIdentityPublicKey', 'deviceLabel', 'createdAt',
    'issuerCertificateChain', 'deviceSignatureByUserIdentityKey'];
  for (const device of authority.devices) {
    assertRoomAuthorityObject(device, ['userId', 'deviceId', 'credential', 'deviceSigningPublicKey',
      'userIdentityPublicKey', 'userIdentityGeneration', 'trustState'], 'room identity authority device');
    parseBetterAuthId(device.userId, 'room authority device userId');
    assertRoomAuthorityUuid(device.deviceId, 'deviceId');
    const credential = assertRoomAuthorityObject(device.credential, credentialFields, 'room device credential');
    assertDeviceCredentialIds(credential);
    if (!['trusted', 'replacement_pending', 'revocation_pending', 'revoked'].includes(device.trustState)
        || !Number.isSafeInteger(device.userIdentityGeneration) || device.userIdentityGeneration < 0
        || credential.serverProfileId !== group.serverProfileId
        || credential.deviceIdentityPublicKey !== device.deviceSigningPublicKey) throw new Error('room authority device identity is invalid');
    for (const field of ['userId', 'deviceId', 'userIdentityPublicKey', 'userIdentityGeneration']) {
      if (device[field] !== credential[field]) throw new Error('room authority credential binding is invalid');
    }
  }
  for (const user of value.users) {
    assertRoomAuthorityObject(user, ['userId', 'userIdentityPublicKey', 'devices'], 'room authority user');
    parseBetterAuthId(user.userId, 'userId');
    if (!Array.isArray(user.devices)) throw new Error('room authority user devices are invalid');
    for (const device of user.devices) {
      assertRoomAuthorityObject(device, ['deviceId', 'credential'], 'room authority user device');
      assertRoomAuthorityUuid(device.deviceId, 'deviceId');
      assertRoomAuthorityObject(device.credential, credentialFields, 'room user device credential');
      assertDeviceCredentialIds(device.credential);
    }
  }
  return value;
}

export function assertRoomAuthorityPreparedTarget(kind, value) {
  assertRoomAuthorityObject(value, ROOM_AUTHORITY_PREPARED_TARGET_FIELDS[kind], 'room authority prepared target');
  parseServerProfileId(value.serverProfileId, 'serverProfileId');
  assertRoomAuthorityUuid(value.roomId, 'roomId');
  parseBase64UrlId(value.mlsGroupId, 'mlsGroupId');
  for (const field of ['groupSequence', 'epoch', 'targetLeafIndex']) {
    if (Object.hasOwn(value, field) && (!Number.isSafeInteger(value[field]) || value[field] < 0)) throw new Error(`${field} is invalid`);
  }
  if (Object.hasOwn(value, 'resyncLeafIndex')) assertResyncLeafIndex(value.resyncLeafIndex);
  if (Object.hasOwn(value, 'clientEventId')) assertRoomAuthorityUuid(value.clientEventId, 'clientEventId');
  if (Object.hasOwn(value, 'authenticatedData')) assertRoomAuthorityString(value.authenticatedData, 'authenticatedData');
  for (const field of ['replacementId', 'authorizationId', 'recipientDeviceId']) {
    if (Object.hasOwn(value, field) && value[field] !== null) assertRoomAuthorityUuid(value[field], field);
  }
  if (Object.hasOwn(value, 'preparedContext')) assertRoomAuthorityRosterContext(value.preparedContext);
  for (const field of ['oldDeviceIds', 'oldLeafIndexes', 'targetLeafIndexes', 'pendingSelfRemoves', 'activeMembers']) {
    if (Object.hasOwn(value, field) && !Array.isArray(value[field])) throw new Error(`${field} is invalid`);
  }
  if (kind === 'room_protocol_control' && value.ownerRoleTransition !== null) {
    assertRoomAuthorityObject(value.ownerRoleTransition, [
      'protocol', 'operationKind', 'serverProfileId', 'roomId', 'mlsGroupId', 'groupSequence', 'epoch', 'eventKind',
      'priorOwnerUserId', 'priorOwnerDeviceId', 'priorOwnerMembershipGeneration', 'priorOwnerRoleEpoch',
      'successorUserId', 'nextOwnerRoleEpoch', 'priorTransitionHash', 'nonce', 'issuedAt', 'expiresAt'
    ], 'owner role transition');
  }
  return value;
}

export function assertRoomAuthorityPreparation(kind, value) {
  assertRoomAuthorityObject(value, ['request', 'result'], 'room authority preparation');
  const request = assertRoomAuthorityObject(value.request, [
    'serverProfileId', 'roomId', 'operationId', 'transitionId', 'deviceId', 'executionKind', 'subject'
  ], 'room authority preparation request');
  if (request.executionKind !== kind) throw new Error('room authority preparation kind mismatch');
  for (const field of ['roomId', 'operationId', 'transitionId', 'deviceId']) assertRoomAuthorityUuid(request[field], field);
  parseServerProfileId(request.serverProfileId, 'serverProfileId');
  assertRoomAuthorityObject(request.subject, roomAuthoritySubjectFields[kind], 'room authority subject');
  assertRoomAuthorityPreparedTarget(kind, value.result);
  if (value.result.roomId !== request.roomId || value.result.serverProfileId !== request.serverProfileId
      || (Object.hasOwn(value.result, 'clientEventId') && value.result.clientEventId !== request.operationId)) throw new Error('room authority preparation identity mismatch');
  return value;
}

export function assertRoomAuthorityReceipt(kind, value) {
  assertRoomAuthorityObject(value, ['serverProfileId', 'operationId', 'transitionId', 'roomId', 'roomIncarnationId', 'executionKind', 'result'], 'room authority receipt');
  if (value.executionKind !== kind) throw new Error('room authority receipt kind mismatch');
  parseServerProfileId(value.serverProfileId, 'serverProfileId');
  for (const field of ['operationId', 'transitionId', 'roomId', 'roomIncarnationId']) assertRoomAuthorityUuid(value[field], field);
  const result = assertRoomAuthorityObject(value.result, roomAuthorityReceiptResultFields, 'room authority receipt result');
  if (result.event !== null) {
    assertRoomAuthorityObject(result.event, E2EE_ENCRYPTED_ROOM_EVENT_FIELDS, 'accepted room event');
    if (result.event.roomId !== value.roomId || result.event.clientEventId !== value.operationId) throw new Error('accepted room event identity mismatch');
  }
  if (!Array.isArray(result.remainingRevocationRoomIds)) throw new Error('remaining revocation rooms are invalid');
  if (kind === 'room_external_join_publish' && result.publication === null) throw new Error('accepted publication is missing');
  if (kind === 'room_external_join_publish' && result.publication.publicationStatus !== ROOM_EXTERNAL_JOIN_PUBLICATION_COMMITTED_STATUS) throw new Error('accepted publication status is invalid');
  if (kind === 'room_self_remove' && result.selfRemove === null) throw new Error('accepted self remove is missing');
  if (!['room_external_join_publish', 'room_self_remove', 'room_enrollment_satisfied', 'room_device_remove_satisfied', 'room_drain_remove_satisfied'].includes(kind) && result.event === null) throw new Error('accepted room event is missing');
  return value;
}

export function assertResyncLeafIndex(value) {
  if (value !== null && (!Number.isSafeInteger(value) || value < 0)) throw new Error('resyncLeafIndex is invalid');
  return value;
}

export const ROOM_LEAF_REMOVAL_REQUIRED_FIELDS = Object.freeze(['serverProfileId', 'roomId']);
export const PENDING_LEAF_REMOVAL_FIELDS = Object.freeze(['deviceId', 'leafIndex']);

export function assertRoomLeafRemovalRequired(value) {
  assertRoomAuthorityObject(value, ROOM_LEAF_REMOVAL_REQUIRED_FIELDS, 'room leaf removal requirement');
  parseServerProfileId(value.serverProfileId, 'serverProfileId');
  assertRoomAuthorityUuid(value.roomId, 'roomId');
  return value;
}

export function assertPendingLeafRemovals(value, limit) {
  if (!Array.isArray(value) || value.length > limit) throw new Error('pendingLeafRemovals is invalid');
  let previous = -1;
  for (const entry of value) {
    assertRoomAuthorityObject(entry, PENDING_LEAF_REMOVAL_FIELDS, 'pending leaf removal');
    assertRoomAuthorityUuid(entry.deviceId, 'pendingLeafRemovals.deviceId');
    if (!Number.isSafeInteger(entry.leafIndex) || entry.leafIndex <= previous) throw new Error('pendingLeafRemovals must be strictly ascending by leafIndex');
    previous = entry.leafIndex;
  }
  return value;
}

export const PENDING_SELF_LEAVE_FIELDS = Object.freeze(['userId', 'membershipGeneration', 'pendingSelfRemoveIds']);

export function assertPendingSelfLeaves(value, limit) {
  if (!Array.isArray(value) || value.length > limit) throw new Error('pendingSelfLeaves is invalid');
  let previousUserId = null;
  for (const entry of value) {
    assertRoomAuthorityObject(entry, PENDING_SELF_LEAVE_FIELDS, 'pending self leave');
    parseBetterAuthId(entry.userId, 'pendingSelfLeaves.userId');
    if (previousUserId !== null && entry.userId <= previousUserId) throw new Error('pendingSelfLeaves must be strictly ascending by userId');
    previousUserId = entry.userId;
    if (!Number.isSafeInteger(entry.membershipGeneration) || entry.membershipGeneration < 1) throw new Error('pendingSelfLeaves.membershipGeneration is invalid');
    if (!Array.isArray(entry.pendingSelfRemoveIds) || entry.pendingSelfRemoveIds.length === 0) throw new Error('pendingSelfLeaves.pendingSelfRemoveIds is invalid');
    let previousId = null;
    for (const id of entry.pendingSelfRemoveIds) {
      assertRoomAuthorityUuid(id, 'pendingSelfLeaves.pendingSelfRemoveIds');
      if (previousId !== null && id <= previousId) throw new Error('pendingSelfLeaves.pendingSelfRemoveIds must be strictly ascending');
      previousId = id;
    }
  }
  return value;
}

export const ROOM_AUTHORITY_SCOPE_FIELDS = Object.freeze(['roomIncarnationId', 'serverAuthorityRevision']);
export const ROOM_AUTHORITY_HEAD_FIELDS = Object.freeze([
  'serverProfileId', 'roomId', 'roomIncarnationId', 'serverAuthorityRevision', 'roomMlsGroupId', 'roomMlsEpoch'
]);

export function assertRoomAuthorityScope(value) {
  assertRoomAuthorityObject(value, ROOM_AUTHORITY_SCOPE_FIELDS, 'room authority scope');
  assertRoomAuthorityUuid(value.roomIncarnationId, 'roomIncarnationId');
  assertAuthorityCounter(value.serverAuthorityRevision);
  return value;
}

export function assertRoomAuthorityHead(value) {
  assertRoomAuthorityObject(value, ROOM_AUTHORITY_HEAD_FIELDS, 'room authority head');
  parseServerProfileId(value.serverProfileId, 'serverProfileId');
  assertRoomAuthorityUuid(value.roomId, 'roomId');
  assertRoomAuthorityScope({ roomIncarnationId: value.roomIncarnationId, serverAuthorityRevision: value.serverAuthorityRevision });
  if (value.roomMlsGroupId === null) {
    if (value.roomMlsEpoch !== null) throw new Error('room authority head epoch requires a room MLS group');
    return value;
  }
  parseBase64UrlId(value.roomMlsGroupId, 'roomMlsGroupId');
  if (!Number.isSafeInteger(value.roomMlsEpoch) || value.roomMlsEpoch < 0) throw new Error('roomMlsEpoch is invalid');
  return value;
}

import { loadRoomMlsObserverStateForCommit, observerSnapshotWriteColumns, observeRoomMlsPublicationOfAcceptedState } from './roomMlsObserverState.js';
import { ROOM_AUTHORITY_REQUEST_FIELDS } from '../../../shared/e2eeDeliveryContract.mjs';
import { runRoomAuthorityDomainTransaction } from './mlsLifecycleKernel.js';
import { requireRoomAccess } from '../conversationAccessService.js';
import { isoTimestamp, toDbTimestamp } from '../serverDateTime.js';
import { decodePublicDeviceCredential } from '../e2eeDeviceCredentialDb.js';
import {
  validateRoomConversationMlsCommit
} from '../e2eeMlsObserver.js';
import { db } from '../kyselyDb.js';
import {
  attachRoomAdmissionAuthorizationEvidenceToEvent,
  getActiveRoomAdmissionAuthorizationForTargetUnderLock
} from '../privateRoomMembership/roomAdmissionAuthorization.js';
import {
  BASE_CONTRACT_FIELDS,
  buffersEqual,
  createAuthenticatedData,
  createRoomAdmissionAuthenticatedData,
  decodeAuthenticatedData,
  decodeRoomAdmissionAuthenticatedData,
  decodeBase64Url,
  encodeBase64Url,
  deliveryMembershipGeneration,
  fromJsonColumn,
  fromJsonValueColumn,
  normalizeGroupContext,
  normalizeObservedMembers,
  normalizePreparedRoomConversationContext,
  requireBase64Url,
  requireNullableBase64Url,
  requireSafeInteger,
  requireSecurityNoticeDisplayName,
  requireString,
  requireUuid,
  ROOM_SECURITY_NOTICE_KIND_IDENTITY_REPLACEMENT,
  sameBytes
} from './contracts.js';
import {
  activeRoomMlsMemberExists,
  assertObservedRosterEqualsPriorMinusTargetDevices,
  buildPreparedRoomMlsRosterContext,
  canonicalRoomSecurityNoticePayload,
  deliveryDevicesForEvent,
  encryptedRoomEventAvailableFanout,
  filterPreparedRoomConversationContextForRosterPage,
  getActiveRoomMlsMembership,
  insertDeliveryRowsForDevices,
  listActiveRoomMlsLeafRowsForGroup,
  listActiveRoomMlsMembers,
  listRoomMlsMemberDeviceIdSet,
  loadGenesisCreatorAuthorityDevice,
  mapEventRow,
  mapExternalJoinInfoFromGroupRow,
  mapGroupRow,
  mapRequesterRoomMlsMembership,
  mapRoomSecurityNoticeRow,
  requireActiveRoomMlsMember,
  requireExternalJoinInfoFromGroupRow,
  requireRoomConversation,
  storedExternalJoinInfoMatchesRoomGroup,
  storeRoomEventInTransaction,
  syncRoomMlsMembers
} from './mlsLifecycleKernel.js';
import { normalizeBaseContract } from './serverProfileContract.js';
import {
  assertDeliveryPersistenceReady,
  createCodedError,
  lockForUpdate,
  runAuthorityWriteTransaction,
  toJsonColumn
} from './transactionInfra.js';
import crypto from 'crypto';
import { sql } from 'kysely';

const PREPARE_IDENTITY_REPLACEMENT_ROOM_JOIN_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'replacementId',
  'roomId',
  'replacementDeviceId',
  'clientEventId'
]);
const GET_IDENTITY_REPLACEMENT_ROOM_MLS_STATE_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  'replacementId',
  'roomId',
  'replacementDeviceId'
]);
const COMMIT_IDENTITY_REPLACEMENT_ROOM_JOIN_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'replacementId',
  'roomId',
  'replacementDeviceId',
  'mlsGroupId',
  'groupSequence',
  'epoch',
  'clientEventId',
  'mlsMessage',
  'externalJoinGroupInfo',
  'ratchetTree',
  'authenticatedData'
]);
const STORE_IDENTITY_REPLACEMENT_ROOM_NOTICE_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  'replacementId',
  'roomId',
  'mlsGroupId',
  'replacementDeviceId',
  'deviceSignature'
]);
const PREPARE_IDENTITY_REPLACEMENT_ROOM_REMOVE_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'replacementId',
  'roomId',
  'replacementDeviceId',
  'clientEventId'
]);
const COMMIT_IDENTITY_REPLACEMENT_ROOM_REMOVE_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'replacementId',
  'roomId',
  'replacementDeviceId',
  'mlsGroupId',
  'groupSequence',
  'epoch',
  'clientEventId',
  'mlsMessage',
  'externalJoinGroupInfo',
  'ratchetTree',
  'authenticatedData'
]);

async function resolveIdentityReplacementAdmissionAuthorization(trx, {
  access,
  group,
  serverProfileId,
  roomId,
  mlsGroupId,
  targetUserId,
  label
}) {
  const admissionAuthorizationRequired = normalizeGroupContext(
    fromJsonColumn(group.group_context, 'e2ee_conversation_groups.group_context'),
    { serverProfileId, roomId, mlsGroupId },
    `${label}.groupContext`
  ).admissionAuthorizationRequired;
  const targetMembershipGeneration = deliveryMembershipGeneration(access);
  if (admissionAuthorizationRequired !== (targetMembershipGeneration !== null)) {
    throw new Error(
      `${label} group admission policy does not match server-verified room membership policy`
    );
  }
  if (!admissionAuthorizationRequired) {
    return null;
  }
  const admissionAuthorization = await getActiveRoomAdmissionAuthorizationForTargetUnderLock({
    trx,
    roomId,
    mlsGroupId,
    targetUserId
  });
  if (
    admissionAuthorization.targetMembershipGeneration
    !== targetMembershipGeneration
  ) {
    throw createCodedError(
      'ROOM_ADMISSION_AUTHORIZATION_UNAVAILABLE',
      'room_admission_authorization_unavailable'
    );
  }
  return admissionAuthorization;
}

    
export async function requireReplacementPendingDevice(trx, { serverProfileId, userId, deviceId, replacementId, roomId, expectedStates }) {
  const normalizedDeviceId = requireUuid(deviceId, 'replacementDeviceId');
  const normalizedReplacementId = requireUuid(replacementId, 'replacementId');
  const normalizedRoomId = requireUuid(roomId, 'roomId');
  const allowedStates = new Set(expectedStates);
  const row = await trx
    .selectFrom('e2ee_identity_replacement_intents as intent')
    .innerJoin('e2ee_identity_replacement_rooms as replacement_room', (join) => join
      .onRef('replacement_room.replacement_id', '=', 'intent.replacement_id')
      .on('replacement_room.room_id', '=', normalizedRoomId))
    .innerJoin('e2ee_devices as device', 'device.device_id', 'intent.replacement_device_id')
    .select([
      'intent.replacement_id as replacement_id',
      'intent.user_id as user_id',
      'intent.server_profile_id as server_profile_id',
      'intent.replacement_device_id as replacement_device_id',
      'intent.replacement_root_public_key as replacement_root_public_key',
      'intent.replacement_root_generation as replacement_root_generation',
      'replacement_room.room_id as room_id',
      'replacement_room.mls_group_id as mls_group_id',
      'replacement_room.state as room_state',
      'replacement_room.old_device_ids_json as old_device_ids_json',
      'replacement_room.old_leaf_indexes_json as old_leaf_indexes_json',
      'device.public_credential as public_credential',
      'device.identity_public_key as identity_public_key',
      'device.trust_state as trust_state'
    ])
    .where('intent.replacement_id', '=', normalizedReplacementId)
    .where('intent.user_id', '=', userId)
    .where('intent.server_profile_id', '=', serverProfileId)
    .where('intent.status', '=', 'pending')
    .where('intent.replacement_device_id', '=', normalizedDeviceId)
    .$call(lockForUpdate)
    .executeTakeFirst();
  if (!row) {
    throw createCodedError('E2EE_IDENTITY_REPLACEMENT_NOT_FOUND', 'active identity replacement room was not found');
  }
  if (String(row.trust_state) !== 'replacement_pending') {
    throw createCodedError('E2EE_IDENTITY_REPLACEMENT_DEVICE_MISMATCH', 'replacement device is not pending');
  }
  if (!allowedStates.has(String(row.room_state))) {
    const error = createCodedError('E2EE_IDENTITY_REPLACEMENT_ROOM_STATE', 'identity replacement room state does not allow this operation');
    error.details = {
      replacementId: normalizedReplacementId,
      roomId: normalizedRoomId,
      replacementDeviceId: normalizedDeviceId,
      currentState: String(row.room_state),
      allowedStates: Array.from(allowedStates)
    };
    throw error;
  }
  const credential = decodePublicDeviceCredential(row.public_credential, 'replacement pending device credential');
  if (
    credential.serverProfileId !== serverProfileId ||
    credential.userId !== userId ||
    credential.deviceId !== normalizedDeviceId ||
    credential.userIdentityPublicKey !== String(row.replacement_root_public_key) ||
    credential.userIdentityGeneration !== Number(row.replacement_root_generation)
  ) {
    throw createCodedError('E2EE_DEVICE_ROOT_MISMATCH', 'replacement pending device credential does not match replacement intent');
  }
  const oldDeviceIds = fromJsonValueColumn(row.old_device_ids_json, 'replacement room oldDeviceIds');
  const oldLeafIndexes = fromJsonValueColumn(row.old_leaf_indexes_json, 'replacement room oldLeafIndexes');
  if (!Array.isArray(oldDeviceIds) || !Array.isArray(oldLeafIndexes)) {
    throw new Error('replacement room old-device snapshot is invalid');
  }
  return {
    replacementId: normalizedReplacementId,
    roomId: normalizedRoomId,
    mlsGroupId: Buffer.from(row.mls_group_id),
    mlsGroupIdText: encodeBase64Url(row.mls_group_id),
    replacementDeviceId: normalizedDeviceId,
    roomState: String(row.room_state),
    oldDeviceIds: oldDeviceIds.map(String).sort(),
    oldLeafIndexes: oldLeafIndexes.map(Number).sort((left, right) => left - right),
    pendingDevice: {
      userId,
      deviceId: normalizedDeviceId,
      credential,
      deviceSigningPublicKey: credential.deviceIdentityPublicKey,
      userIdentityPublicKey: credential.userIdentityPublicKey,
      userIdentityGeneration: credential.userIdentityGeneration,
      trustState: 'trusted'
    }
  };
}

function mapIdentityReplacementRoomRow(row) {
  if (!row) {
    return null;
  }
  const oldDeviceIds = fromJsonValueColumn(row.old_device_ids_json, 'identity replacement room oldDeviceIds');
  const oldLeafIndexes = fromJsonValueColumn(row.old_leaf_indexes_json, 'identity replacement room oldLeafIndexes');
  if (!Array.isArray(oldDeviceIds) || !Array.isArray(oldLeafIndexes)) {
    throw new Error('identity replacement room old-device snapshot is invalid');
  }
  return {
    replacementId: requireUuid(row.replacement_id, 'identityReplacementRoom.replacementId'),
    roomId: requireUuid(row.room_id, 'identityReplacementRoom.roomId'),
    mlsGroupId: encodeBase64Url(row.mls_group_id),
    state: requireString(row.state, 'identityReplacementRoom.state'),
    oldDeviceIds: oldDeviceIds.map(String).sort(),
    oldLeafIndexes: oldLeafIndexes.map(Number).sort((left, right) => left - right),
    joinEventId: row.join_event_id === null || row.join_event_id === undefined ? null : Number(row.join_event_id),
    joinGroupSequence: row.join_group_sequence === null || row.join_group_sequence === undefined ? null : Number(row.join_group_sequence),
    joinEpoch: row.join_epoch === null || row.join_epoch === undefined ? null : Number(row.join_epoch),
    noticeEventId: row.notice_event_id === null || row.notice_event_id === undefined ? null : Number(row.notice_event_id),
    noticeGroupSequence: row.notice_group_sequence === null || row.notice_group_sequence === undefined ? null : Number(row.notice_group_sequence),
    noticeEpoch: row.notice_epoch === null || row.notice_epoch === undefined ? null : Number(row.notice_epoch),
    removeEventId: row.remove_event_id === null || row.remove_event_id === undefined ? null : Number(row.remove_event_id),
    removeGroupSequence: row.remove_group_sequence === null || row.remove_group_sequence === undefined ? null : Number(row.remove_group_sequence),
    removeEpoch: row.remove_epoch === null || row.remove_epoch === undefined ? null : Number(row.remove_epoch),
    createdAt: isoTimestamp(row.created_at, 'identityReplacementRoom.createdAt'),
    updatedAt: isoTimestamp(row.updated_at, 'identityReplacementRoom.updatedAt'),
    completedAt: row.completed_at === null || row.completed_at === undefined
      ? null
      : isoTimestamp(row.completed_at, 'identityReplacementRoom.completedAt')
  };
}

async function getUserDisplayNameForSecurityNotice(trx, userId) {
  const row = await trx
    .selectFrom('user as account')
    .leftJoin('user_profiles as profile', 'profile.user_id', 'account.id')
    .select(sql`COALESCE(profile.display_name, account.name, account.email, account.id)`.as('display_name'))
    .where('account.id', '=', userId)
    .executeTakeFirst();
  return requireSecurityNoticeDisplayName(row?.display_name, 'security notice actor display name');
}

// Identity replacement rekeys only validate the group's existing leaves plus the
// replacement device itself, so the response context must not carry the full
// room-authorized authority set (it scales with total users and can exceed the
// client's inbound WebSocket payload cap).
function filterPreparedContextForIdentityReplacement(preparedContext, activeMembers, replacementDeviceId) {
  return filterPreparedRoomConversationContextForRosterPage(preparedContext, [
    ...activeMembers,
    { deviceId: replacementDeviceId }
  ]);
}

async function loadIdentityReplacementRoomEventReplay(trx, {
  replacementId,
  roomId,
  replacementDeviceId,
  mlsGroupId,
  groupSequence,
  epoch,
  senderUserId,
  senderDeviceId,
  recipientDeviceId,
  clientEventId,
  eventKind,
  mlsMessage,
  authenticatedDataBytes,
  eventIdColumn,
  groupSequenceColumn,
  epochColumn
}) {
  const expectedRecipientDeviceId = recipientDeviceId === null
    ? null
    : requireUuid(recipientDeviceId, 'recipientDeviceId');
  const row = await trx
    .selectFrom('e2ee_group_events')
    .selectAll()
    .where('sender_device_id', '=', senderDeviceId)
    .where('client_event_id', '=', clientEventId)
    .executeTakeFirst();
  if (!row) {
    return null;
  }
  const sameEvent = (
    String(row.room_id) === roomId &&
    Buffer.compare(Buffer.from(row.mls_group_id), Buffer.from(mlsGroupId)) === 0 &&
    Number(row.group_sequence) === groupSequence &&
    Number(row.epoch) === epoch &&
    String(row.event_kind) === eventKind &&
    (row.visible_event_type === null || row.visible_event_type === undefined) &&
    String(row.sender_user_id) === senderUserId &&
    String(row.sender_device_id) === senderDeviceId &&
    (row.recipient_device_id === null ? null : String(row.recipient_device_id)) === expectedRecipientDeviceId &&
    buffersEqual(row.mls_message, mlsMessage) &&
    buffersEqual(row.authenticated_data_bytes, authenticatedDataBytes)
  );
  if (!sameEvent) {
    throw createCodedError('E2EE_IDEMPOTENCY_CONFLICT', 'clientEventId was already used for a different identity replacement room event');
  }
  const replacementRoom = await trx
    .selectFrom('e2ee_identity_replacement_rooms')
    .selectAll()
    .where('replacement_id', '=', replacementId)
    .where('room_id', '=', roomId)
    .executeTakeFirst();
  if (!replacementRoom) {
    throw createCodedError('E2EE_IDEMPOTENCY_CONFLICT', 'identity replacement room event exists without a matching replacement room');
  }
  const sameReplacementRoom = (
    String(replacementRoom.replacement_id) === replacementId &&
    String(replacementRoom.room_id) === roomId &&
    String(replacementRoom.replacement_device_id) === replacementDeviceId &&
    Buffer.compare(Buffer.from(replacementRoom.mls_group_id), Buffer.from(mlsGroupId)) === 0 &&
    Number(replacementRoom[eventIdColumn]) === Number(row.event_id) &&
    Number(replacementRoom[groupSequenceColumn]) === groupSequence &&
    Number(replacementRoom[epochColumn]) === epoch
  );
  if (!sameReplacementRoom) {
    throw createCodedError('E2EE_IDEMPOTENCY_CONFLICT', 'identity replacement room state conflicts with duplicate clientEventId');
  }
  const group = await trx
    .selectFrom('e2ee_conversation_groups')
    .selectAll()
    .where('room_id', '=', roomId)
    .where('mls_group_id', '=', mlsGroupId)
    .executeTakeFirstOrThrow();
  return {
    event: await attachRoomAdmissionAuthorizationEvidenceToEvent(trx, mapEventRow(row)),
    externalJoinInfo: mapExternalJoinInfoFromGroupRow(group),
    deliveryDevices: []
  };
}

export async function getIdentityReplacementRoomMlsState({ userId, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    GET_IDENTITY_REPLACEMENT_ROOM_MLS_STATE_FIELDS,
    'e2eeGetIdentityReplacementRoomMlsState data'
  );
  const replacementId = requireUuid(data.replacementId, 'replacementId');
  const roomId = requireUuid(data.roomId, 'roomId');
  const replacementDeviceId = requireUuid(data.replacementDeviceId, 'replacementDeviceId');
  const state = await db().transaction().execute(async (trx) => {
    await requireRoomAccess({ userId, roomId, action: 'read', surface: 'e2ee_identity_replacement_room_state', queryDb: trx });
    const replacement = await requireReplacementPendingDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: replacementDeviceId,
      replacementId,
      roomId,
      expectedStates: ['pending_join', 'join_committed', 'notice_stored', 'complete']
    });
    await requireRoomConversation(trx, { roomId });
    const replacementRoom = await trx
      .selectFrom('e2ee_identity_replacement_rooms')
      .selectAll()
      .where('replacement_id', '=', replacementId)
      .where('room_id', '=', roomId)
      .executeTakeFirstOrThrow();
    const group = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', replacement.mlsGroupId)
      .executeTakeFirst();
    const mlsGroupId = group ? encodeBase64Url(group.mls_group_id) : null;
    const requesterMembership = group
      ? await getActiveRoomMlsMembership(trx, { roomId, deviceId: replacementDeviceId, forUpdate: false })
      : null;
    const activeMembers = await listActiveRoomMlsMembers(trx, {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId,
      forUpdate: false,
      replacementPendingDevice: replacement.pendingDevice
    });
    const latestCommit = group
      ? await trx
        .selectFrom('e2ee_group_events')
        .selectAll()
        .where('room_id', '=', roomId)
        .where('mls_group_id', '=', group.mls_group_id)
        .where('event_kind', '=', 'mls_commit')
        .orderBy('group_sequence', 'desc')
        .limit(1)
        .executeTakeFirst()
      : null;
    const preparedContext = group
      ? normalizePreparedRoomConversationContext(
        await buildPreparedRoomMlsRosterContext(trx, {
          serverProfileId: base.serverProfileId,
          roomId,
          mlsGroupId,
          forUpdate: false,
          extraDevices: [replacement.pendingDevice]
        }),
        {
          serverProfileId: base.serverProfileId,
          roomId,
          mlsGroupId
        }
      )
      : null;
    const memberDeviceIds = latestCommit
      ? await listRoomMlsMemberDeviceIdSet(trx, { roomId, mlsGroupId: group.mls_group_id })
      : null;
    return {
      replacementRoom: mapIdentityReplacementRoomRow(replacementRoom),
      group: mapGroupRow(group),
      externalJoinInfo: group ? mapExternalJoinInfoFromGroupRow(group) : null,
      preparedContext: filterPreparedContextForIdentityReplacement(preparedContext, activeMembers, replacementDeviceId),
      requesterMembership: mapRequesterRoomMlsMembership(requesterMembership),
      latestCommit: latestCommit
        ? await attachRoomAdmissionAuthorizationEvidenceToEvent(trx, mapEventRow(latestCommit, { memberDeviceIds }))
        : null,
      activeMembers
    };
  });
  return {
    serverProfileId: base.serverProfileId,
    replacementId,
    roomId,
    replacementDeviceId,
    ...state
  };
}
















export async function prepareIdentityReplacementRoomJoin({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    PREPARE_IDENTITY_REPLACEMENT_ROOM_JOIN_FIELDS,
    'e2eePrepareIdentityReplacementRoomJoin data'
  );
  const roomId = requireUuid(data.roomId, 'roomId');
  const replacementDeviceId = requireUuid(data.replacementDeviceId, 'replacementDeviceId');
  const replacementId = requireUuid(data.replacementId, 'replacementId');
  const clientEventId = requireUuid(data.clientEventId, 'clientEventId');
  const prepared = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_identity_replace_join', phase: 'prepare' }, async (trx) => {
    const access = await requireRoomAccess({
      userId,
      roomId,
      action: 'read',
      surface: 'e2ee_identity_replacement_join_prepare',
      queryDb: trx
    });
    await requireRoomConversation(trx, { roomId, forUpdate: true });
    const replacement = await requireReplacementPendingDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: replacementDeviceId,
      replacementId,
      roomId,
      expectedStates: ['pending_join']
    });
    const group = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', replacement.mlsGroupId)
      .$call(lockForUpdate)
      .executeTakeFirstOrThrow();
    const admissionAuthorization = await resolveIdentityReplacementAdmissionAuthorization(trx, {
      access,
      group,
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: replacement.mlsGroupIdText,
      targetUserId: userId,
      label: 'identity replacement join prepare'
    });
    if (await activeRoomMlsMemberExists(trx, { roomId, deviceId: replacementDeviceId })) {
      throw createCodedError('E2EE_ROOM_MLS_ALREADY_MEMBER', 'replacement device is already an active room MLS member');
    }
    const activeMembers = await listActiveRoomMlsMembers(trx, {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: replacement.mlsGroupIdText,
      forUpdate: false,
      replacementPendingDevice: replacement.pendingDevice
    });
    const preparedContext = normalizePreparedRoomConversationContext(
      await buildPreparedRoomMlsRosterContext(trx, {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: replacement.mlsGroupIdText,
        forUpdate: false,
        extraDevices: [replacement.pendingDevice]
      }),
      {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: replacement.mlsGroupIdText
      }
    );
    const externalJoinInfo = requireExternalJoinInfoFromGroupRow(group);
    if (!storedExternalJoinInfoMatchesRoomGroup({ group, externalJoinInfo, preparedContext })) {
      throw createCodedError('E2EE_ROOM_MLS_JOIN_INFO_INVALID', 'room MLS external join info does not match stored group state');
    }
    const groupSequence = Number(group.latest_sequence) + 1;
    const epoch = Number(group.epoch);
    const authenticatedDataFields = {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: replacement.mlsGroupIdText,
      groupSequence,
      epoch,
      eventKind: 'mls_commit',
      senderUserId: userId,
      senderDeviceId: replacementDeviceId,
      clientEventId
    };
    const authenticatedData = admissionAuthorization === null
      ? createAuthenticatedData(authenticatedDataFields)
      : createRoomAdmissionAuthenticatedData({
        ...authenticatedDataFields,
        admissionAuthorizationId: admissionAuthorization.authorizationId,
        admissionAuthorizationHash:
          admissionAuthorization.roomAdmissionAuthorization.canonicalHash
      });
    return {
      mlsGroupId: replacement.mlsGroupIdText,
      groupSequence,
      epoch,
      group: mapGroupRow(group),
      externalJoinInfo,
      preparedContext: filterPreparedContextForIdentityReplacement(preparedContext, activeMembers, replacementDeviceId),
      clientEventId,
      authenticatedData: authenticatedData.encoded,
      roomAdmissionAuthorization:
        admissionAuthorization?.roomAdmissionAuthorization ?? null,
      genesisCreatorDevice: await loadGenesisCreatorAuthorityDevice(trx, {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: replacement.mlsGroupIdText
      }),
      oldDeviceIds: replacement.oldDeviceIds,
      oldLeafIndexes: replacement.oldLeafIndexes
    };
  });
  return {
    authorityTransition: prepared.authorityTransition,
    roomIncarnationId: prepared.authorityTransition.roomIncarnationId,
    serverAuthorityRevision: prepared.authorityTransition.serverAuthorityRevision,
    expectedTransitionRevision: prepared.authorityTransition.transitionRevision,
    serverProfileId: base.serverProfileId,
    replacementId,
    roomId,
    replacementDeviceId,
    ...prepared
  };
}

export async function commitIdentityReplacementRoomJoin({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    COMMIT_IDENTITY_REPLACEMENT_ROOM_JOIN_FIELDS,
    'e2eeCommitIdentityReplacementRoomJoin data'
  );
  const roomId = requireUuid(data.roomId, 'roomId');
  const replacementId = requireUuid(data.replacementId, 'replacementId');
  const replacementDeviceId = requireUuid(data.replacementDeviceId, 'replacementDeviceId');
  const mlsGroupIdText = requireBase64Url(data.mlsGroupId, 'mlsGroupId');
  const mlsGroupId = decodeBase64Url('mlsGroupId', mlsGroupIdText);
  const groupSequence = requireSafeInteger(data.groupSequence, 'groupSequence', { min: 1 });
  const epoch = requireSafeInteger(data.epoch, 'epoch');
  const clientEventId = requireUuid(data.clientEventId, 'clientEventId');
  const mlsMessage = decodeBase64Url('mlsMessage', data.mlsMessage);
  const externalJoinGroupInfo = decodeBase64Url('externalJoinGroupInfo', data.externalJoinGroupInfo);
  const ratchetTree = requireNullableBase64Url(data.ratchetTree, 'ratchetTree');
  const stored = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_identity_replace_join', phase: 'commit' }, async (trx) => {
    const access = await requireRoomAccess({
      userId,
      roomId,
      action: 'read',
      surface: 'e2ee_identity_replacement_join_commit',
      queryDb: trx
    });
    await requireRoomConversation(trx, { roomId, forUpdate: true });
    const currentGroup = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .$call(lockForUpdate)
      .executeTakeFirstOrThrow();
    const admissionAuthorization = await resolveIdentityReplacementAdmissionAuthorization(trx, {
      access,
      group: currentGroup,
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: mlsGroupIdText,
      targetUserId: userId,
      label: 'identity replacement join commit'
    });
    const authenticatedDataFields = {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: mlsGroupIdText,
      groupSequence,
      epoch,
      eventKind: 'mls_commit',
      senderUserId: userId,
      senderDeviceId: replacementDeviceId,
      clientEventId
    };
    const aad = admissionAuthorization === null
      ? decodeAuthenticatedData(data.authenticatedData, authenticatedDataFields)
      : decodeRoomAdmissionAuthenticatedData(data.authenticatedData, {
        ...authenticatedDataFields,
        admissionAuthorizationId: admissionAuthorization.authorizationId,
        admissionAuthorizationHash:
          admissionAuthorization.roomAdmissionAuthorization.canonicalHash
      });
    const replay = await loadIdentityReplacementRoomEventReplay(trx, {
      replacementId,
      roomId,
      replacementDeviceId,
      mlsGroupId,
      groupSequence,
      epoch,
      senderUserId: userId,
      senderDeviceId: replacementDeviceId,
      recipientDeviceId: null,
      clientEventId,
      eventKind: 'mls_commit',
      mlsMessage,
      authenticatedDataBytes: aad.bytes,
      eventIdColumn: 'join_event_id',
      groupSequenceColumn: 'join_group_sequence',
      epochColumn: 'join_epoch'
    });
    if (replay) { throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room operation already has a domain record'); }
    const replacement = await requireReplacementPendingDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: replacementDeviceId,
      replacementId,
      roomId,
      expectedStates: ['pending_join']
    });
    if (!sameBytes(replacement.mlsGroupId, mlsGroupId)) {
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', 'replacement room MLS group does not match');
    }
    if (Number(currentGroup.latest_sequence) + 1 !== groupSequence || Number(currentGroup.epoch) !== epoch) {
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', 'replacement join sequence is stale');
    }
    const observerState = await loadRoomMlsObserverStateForCommit(trx, { serverProfileId: base.serverProfileId, roomId, mlsGroupId, mlsGroupIdText });
    const groupContext = normalizeGroupContext(
      fromJsonColumn(observerState.group_context, 'e2ee_mls_observer_states.group_context'),
      { serverProfileId: base.serverProfileId, roomId, mlsGroupId: mlsGroupIdText },
      'identityReplacementJoin.groupContext'
    );
    const preparedContext = normalizePreparedRoomConversationContext(
      await buildPreparedRoomMlsRosterContext(trx, {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: mlsGroupIdText,
        forUpdate: false,
        extraDevices: [replacement.pendingDevice]
      }),
      { serverProfileId: base.serverProfileId, roomId, mlsGroupId: mlsGroupIdText }
    );
    const observedCommit = validateRoomConversationMlsCommit({
      observerSnapshot: encodeBase64Url(observerState.external_snapshot),
      groupContext,
      identityAuthority: preparedContext.identityAuthority,
      mlsMessage: data.mlsMessage,
      cachedProposals: []
    });
    if (!observedCommit.isExternal) {
      throw new Error('replacement join commit must be an MLS external commit');
    }
    if (
      observedCommit.appliedProposalTypes.length !== 1 ||
      observedCommit.appliedProposalTypes[0] !== 'external_init'
    ) {
      throw new Error('replacement join commit must apply exactly one external_init proposal');
    }
    if (observedCommit.authenticatedData !== aad.encoded || observedCommit.acceptedEpoch !== epoch + 1) {
      throw new Error('replacement join commit authenticated data or epoch does not match');
    }
    const observedMembers = normalizeObservedMembers(observedCommit.members, 'replacementJoinCommit');
    if (!observedMembers.some((member) => member.deviceId === replacementDeviceId && member.userId === userId)) {
      throw new Error('replacement join commit did not add the replacement device');
    }
    const observedJoinInfo = observeRoomMlsPublicationOfAcceptedState({
      groupInfo: data.externalJoinGroupInfo,
      ratchetTree,
      groupContext,
      identityAuthority: preparedContext.identityAuthority,
      acceptedObserverSnapshot: observedCommit.observerSnapshot
    });
    const storedEvent = await storeRoomEventInTransaction(trx, {
      base,
      userId,
      roomId,
      mlsGroupId,
      groupSequence,
      epoch,
      eventKind: 'mls_commit',
      visibleEventType: null,
      senderDeviceId: replacementDeviceId,
      recipientDeviceId: null,
      clientEventId,
      mlsMessage,
      authenticatedData: aad.encoded,
      admissionAuthorizationId: admissionAuthorization?.authorizationId ?? null,
      authenticatedDataDecoder: (value, expected) => (admissionAuthorization === null
        ? decodeAuthenticatedData(value, expected)
        : decodeRoomAdmissionAuthenticatedData(value, {
          ...expected,
          admissionAuthorizationId: admissionAuthorization.authorizationId,
          admissionAuthorizationHash: admissionAuthorization.roomAdmissionAuthorization.canonicalHash
        })),
      replayPreparedContext: preparedContext,
      observedMemberDeviceIds: observedMembers.map((member) => member.deviceId),
      updateGroup: false,
      requireActiveSender: false,
      requireTrustedSender: false,
      deferDelivery: true
    });
    const nextEpoch = Number(observedCommit.acceptedEpoch);
    await syncRoomMlsMembers(trx, {
      roomId,
      mlsGroupId,
      members: observedMembers,
      epoch: nextEpoch,
      replacementPendingDeviceId: replacementDeviceId
    });
    await trx
      .updateTable('e2ee_mls_observer_states')
      .set({
        ...observerSnapshotWriteColumns(observedCommit.observerSnapshot),
        current_epoch: nextEpoch,
        updated_sequence: groupSequence,
        updated_at: new Date()
      })
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .execute();
    await trx
      .updateTable('e2ee_conversation_groups')
      .set({
        epoch: nextEpoch,
        latest_sequence: groupSequence,
        external_join_id: crypto.randomUUID(),
        external_join_epoch: Number(observedJoinInfo.epoch),
        external_join_group_info: externalJoinGroupInfo,
        external_join_ratchet_tree: ratchetTree === null ? null : decodeBase64Url('ratchetTree', ratchetTree),
        external_join_created_by_device_id: replacementDeviceId,
        external_join_created_at: new Date(),
        updated_at: new Date()
      })
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .execute();
    const updatedGroup = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .executeTakeFirstOrThrow();
    await trx
      .updateTable('e2ee_identity_replacement_rooms')
      .set({
        state: 'join_committed',
        join_event_id: Number(storedEvent.event.eventId),
        join_group_sequence: groupSequence,
        join_epoch: epoch,
        updated_at: new Date()
      })
      .where('replacement_id', '=', replacementId)
      .where('room_id', '=', roomId)
      .where('state', '=', 'pending_join')
      .execute();
    const deliveryDevices = await deliveryDevicesForEvent(trx, {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId,
      eventEpoch: epoch,
      allowedTransitionalDeviceIds: [replacementDeviceId]
    });
    await insertDeliveryRowsForDevices(trx, {
      eventId: Number(storedEvent.event.eventId),
      devices: deliveryDevices,
      senderDeviceId: replacementDeviceId
    });
    storedEvent.event = await attachRoomAdmissionAuthorizationEvidenceToEvent(
      trx,
      storedEvent.event
    );
    storedEvent.deliveryDevices = deliveryDevices;
    storedEvent.externalJoinInfo = requireExternalJoinInfoFromGroupRow(updatedGroup);
    return storedEvent;
  });
  return {
    authorityTransition: stored.authorityTransition,
    roomIncarnationId: stored.authorityTransition.roomIncarnationId,
    serverAuthorityRevision: stored.authorityTransition.serverAuthorityRevision,
    expectedTransitionRevision: stored.authorityTransition.transitionRevision,
    serverProfileId: base.serverProfileId,
    replacementId,
    roomId,
    replacementDeviceId,
    mlsGroupId: mlsGroupIdText,
    event: stored.event,
    externalJoinInfo: stored.externalJoinInfo,
    postAckFanout: encryptedRoomEventAvailableFanout(base.serverProfileId, stored)
  };
}

export async function storeIdentityReplacementRoomNotice({ userId, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    STORE_IDENTITY_REPLACEMENT_ROOM_NOTICE_FIELDS,
    'e2eeStoreIdentityReplacementRoomNotice data'
  );
  const roomId = requireUuid(data.roomId, 'roomId');
  const replacementId = requireUuid(data.replacementId, 'replacementId');
  const replacementDeviceId = requireUuid(data.replacementDeviceId, 'replacementDeviceId');
  const mlsGroupIdText = requireBase64Url(data.mlsGroupId, 'mlsGroupId');
  const mlsGroupId = decodeBase64Url('mlsGroupId', mlsGroupIdText);
  const deviceSignature = requireNullableBase64Url(data.deviceSignature, 'deviceSignature');
  const notice = await runAuthorityWriteTransaction(async (trx) => {
    await requireRoomAccess({ userId, roomId, action: 'read', surface: 'e2ee_identity_replacement_notice', queryDb: trx });
    await requireRoomConversation(trx, { roomId, forUpdate: true });
    const replacement = await requireReplacementPendingDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: replacementDeviceId,
      replacementId,
      roomId,
      expectedStates: ['join_committed', 'notice_stored']
    });
    if (Buffer.compare(Buffer.from(replacement.mlsGroupId), Buffer.from(mlsGroupId)) !== 0) {
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', 'replacement room notice mlsGroupId does not match');
    }
    await requireActiveRoomMlsMember(trx, { roomId, deviceId: replacementDeviceId });
    const existing = await trx
      .selectFrom('e2ee_room_security_notices')
      .selectAll()
      .where('server_profile_id', '=', base.serverProfileId)
      .where('room_id', '=', roomId)
      .where('notice_kind', '=', ROOM_SECURITY_NOTICE_KIND_IDENTITY_REPLACEMENT)
      .where('replacement_id', '=', replacementId)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (existing) {
      if (String(replacement.roomState) === 'join_committed') {
        await trx
          .updateTable('e2ee_identity_replacement_rooms')
          .set({
            state: 'notice_stored',
            updated_at: new Date()
          })
          .where('replacement_id', '=', replacementId)
          .where('room_id', '=', roomId)
          .where('state', '=', 'join_committed')
          .execute();
      }
      return mapRoomSecurityNoticeRow(existing);
    }
    if (String(replacement.roomState) !== 'join_committed') {
      throw createCodedError('E2EE_IDENTITY_REPLACEMENT_NOTICE_MISSING', 'identity replacement room notice is missing');
    }
    const createdAtForDb = toDbTimestamp(new Date(), 'roomSecurityNotice.createdAt');
    const createdAt = isoTimestamp(createdAtForDb, 'roomSecurityNotice.createdAt');
    const actorDisplayName = await getUserDisplayNameForSecurityNotice(trx, userId);
    const payload = canonicalRoomSecurityNoticePayload({
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: mlsGroupIdText,
      noticeKind: ROOM_SECURITY_NOTICE_KIND_IDENTITY_REPLACEMENT,
      replacementId,
      actorUserId: userId,
      actorDeviceId: replacementDeviceId,
      actorDisplayName,
      affectedUserId: userId,
      affectedDeviceId: replacementDeviceId,
      userIdentityGeneration: replacement.pendingDevice.credential.userIdentityGeneration,
      createdAt
    });
    const inserted = await trx
      .insertInto('e2ee_room_security_notices')
      .values({
        notice_id: crypto.randomUUID(),
        server_profile_id: base.serverProfileId,
        room_id: roomId,
        mls_group_id: mlsGroupId,
        notice_kind: ROOM_SECURITY_NOTICE_KIND_IDENTITY_REPLACEMENT,
        replacement_id: replacementId,
        actor_user_id: userId,
        actor_device_id: replacementDeviceId,
        actor_display_name: actorDisplayName,
        affected_user_id: userId,
        affected_device_id: replacementDeviceId,
        user_identity_generation: replacement.pendingDevice.credential.userIdentityGeneration,
        canonical_payload_json: toJsonColumn(payload),
        device_signature: deviceSignature,
        created_at: createdAtForDb
      })
      .onConflict((oc) => oc.doNothing())
      .returningAll()
      .executeTakeFirst();
    const row = inserted || await trx
      .selectFrom('e2ee_room_security_notices')
      .selectAll()
      .where('server_profile_id', '=', base.serverProfileId)
      .where('room_id', '=', roomId)
      .where('notice_kind', '=', ROOM_SECURITY_NOTICE_KIND_IDENTITY_REPLACEMENT)
      .where('replacement_id', '=', replacementId)
      .executeTakeFirstOrThrow();
    await trx
      .updateTable('e2ee_identity_replacement_rooms')
      .set({
        state: 'notice_stored',
        notice_event_id: null,
        notice_group_sequence: null,
        notice_epoch: null,
        updated_at: new Date()
      })
      .where('replacement_id', '=', replacementId)
      .where('room_id', '=', roomId)
      .where('state', '=', 'join_committed')
      .execute();
    return mapRoomSecurityNoticeRow(row);
  });
  return {
    serverProfileId: base.serverProfileId,
    replacementId,
    roomId,
    mlsGroupId: mlsGroupIdText,
    notice
  };
}

export async function prepareIdentityReplacementRoomRemove({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    PREPARE_IDENTITY_REPLACEMENT_ROOM_REMOVE_FIELDS,
    'e2eePrepareIdentityReplacementRoomRemove data'
  );
  const roomId = requireUuid(data.roomId, 'roomId');
  const replacementId = requireUuid(data.replacementId, 'replacementId');
  const replacementDeviceId = requireUuid(data.replacementDeviceId, 'replacementDeviceId');
  const clientEventId = requireUuid(data.clientEventId, 'clientEventId');
  const prepared = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_identity_replace_remove', phase: 'prepare' }, async (trx) => {
    await requireRoomAccess({ userId, roomId, action: 'read', surface: 'e2ee_identity_replacement_remove_prepare', queryDb: trx });
    await requireRoomConversation(trx, { roomId, forUpdate: true });
    const replacement = await requireReplacementPendingDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: replacementDeviceId,
      replacementId,
      roomId,
      expectedStates: ['notice_stored']
    });
    await requireActiveRoomMlsMember(trx, { roomId, deviceId: replacementDeviceId });
    const group = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', replacement.mlsGroupId)
      .$call(lockForUpdate)
      .executeTakeFirstOrThrow();
    const groupSequence = Number(group.latest_sequence) + 1;
    const epoch = Number(group.epoch);
    const authenticatedData = createAuthenticatedData({
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: replacement.mlsGroupIdText,
      groupSequence,
      epoch,
      eventKind: 'mls_commit',
      senderUserId: userId,
      senderDeviceId: replacementDeviceId,
      clientEventId
    });
    const activeMembers = await listActiveRoomMlsMembers(trx, {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: replacement.mlsGroupIdText,
      forUpdate: false,
      replacementPendingDevice: replacement.pendingDevice
    });
    const preparedContext = normalizePreparedRoomConversationContext(
      await buildPreparedRoomMlsRosterContext(trx, {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: replacement.mlsGroupIdText,
        forUpdate: false,
        extraDevices: [replacement.pendingDevice]
      }),
      { serverProfileId: base.serverProfileId, roomId, mlsGroupId: replacement.mlsGroupIdText }
    );
    return {
      mlsGroupId: replacement.mlsGroupIdText,
      groupSequence,
      epoch,
      group: mapGroupRow(group),
      preparedContext: filterPreparedContextForIdentityReplacement(preparedContext, activeMembers, replacementDeviceId),
      oldDeviceIds: replacement.oldDeviceIds,
      oldLeafIndexes: replacement.oldLeafIndexes,
      clientEventId,
      authenticatedData: authenticatedData.encoded
    };
  });
  return {
    authorityTransition: prepared.authorityTransition,
    roomIncarnationId: prepared.authorityTransition.roomIncarnationId,
    serverAuthorityRevision: prepared.authorityTransition.serverAuthorityRevision,
    expectedTransitionRevision: prepared.authorityTransition.transitionRevision,
    serverProfileId: base.serverProfileId,
    replacementId,
    roomId,
    replacementDeviceId,
    ...prepared
  };
}

export async function commitIdentityReplacementRoomRemove({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    COMMIT_IDENTITY_REPLACEMENT_ROOM_REMOVE_FIELDS,
    'e2eeCommitIdentityReplacementRoomRemove data'
  );
  const roomId = requireUuid(data.roomId, 'roomId');
  const replacementId = requireUuid(data.replacementId, 'replacementId');
  const replacementDeviceId = requireUuid(data.replacementDeviceId, 'replacementDeviceId');
  const mlsGroupIdText = requireBase64Url(data.mlsGroupId, 'mlsGroupId');
  const mlsGroupId = decodeBase64Url('mlsGroupId', mlsGroupIdText);
  const groupSequence = requireSafeInteger(data.groupSequence, 'groupSequence', { min: 1 });
  const epoch = requireSafeInteger(data.epoch, 'epoch');
  const clientEventId = requireUuid(data.clientEventId, 'clientEventId');
  const mlsMessage = decodeBase64Url('mlsMessage', data.mlsMessage);
  const aad = decodeAuthenticatedData(data.authenticatedData, {
    serverProfileId: base.serverProfileId,
    roomId,
    mlsGroupId: mlsGroupIdText,
    groupSequence,
    epoch,
    eventKind: 'mls_commit',
    senderUserId: userId,
    senderDeviceId: replacementDeviceId,
    clientEventId
  });
  const stored = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_identity_replace_remove', phase: 'commit' }, async (trx) => {
    await requireRoomAccess({ userId, roomId, action: 'read', surface: 'e2ee_identity_replacement_remove_commit', queryDb: trx });
    await requireRoomConversation(trx, { roomId, forUpdate: true });
    const replay = await loadIdentityReplacementRoomEventReplay(trx, {
      replacementId,
      roomId,
      replacementDeviceId,
      mlsGroupId,
      groupSequence,
      epoch,
      senderUserId: userId,
      senderDeviceId: replacementDeviceId,
      recipientDeviceId: null,
      clientEventId,
      eventKind: 'mls_commit',
      mlsMessage,
      authenticatedDataBytes: aad.bytes,
      eventIdColumn: 'remove_event_id',
      groupSequenceColumn: 'remove_group_sequence',
      epochColumn: 'remove_epoch'
    });
    if (replay) { throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room operation already has a domain record'); }
    const replacement = await requireReplacementPendingDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: replacementDeviceId,
      replacementId,
      roomId,
      expectedStates: ['notice_stored']
    });
    const currentGroup = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .$call(lockForUpdate)
      .executeTakeFirstOrThrow();
    if (Number(currentGroup.latest_sequence) + 1 !== groupSequence || Number(currentGroup.epoch) !== epoch) {
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', 'replacement remove sequence is stale');
    }
    const activeBefore = await listActiveRoomMlsLeafRowsForGroup(trx, {
      roomId,
      mlsGroupId,
      forUpdate: true
    });
    const observerState = await loadRoomMlsObserverStateForCommit(trx, { serverProfileId: base.serverProfileId, roomId, mlsGroupId, mlsGroupIdText });
    const groupContext = normalizeGroupContext(
      fromJsonColumn(observerState.group_context, 'e2ee_mls_observer_states.group_context'),
      { serverProfileId: base.serverProfileId, roomId, mlsGroupId: mlsGroupIdText },
      'identityReplacementRemove.groupContext'
    );
    const preparedContext = normalizePreparedRoomConversationContext(
      await buildPreparedRoomMlsRosterContext(trx, {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: mlsGroupIdText,
        forUpdate: false,
        extraDevices: [replacement.pendingDevice]
      }),
      { serverProfileId: base.serverProfileId, roomId, mlsGroupId: mlsGroupIdText }
    );
    const observedCommit = validateRoomConversationMlsCommit({
      observerSnapshot: encodeBase64Url(observerState.external_snapshot),
      groupContext,
      identityAuthority: preparedContext.identityAuthority,
      mlsMessage: data.mlsMessage,
      cachedProposals: []
    });
    if (observedCommit.isExternal) {
      throw new Error('replacement remove commit must be signed by the joined replacement device');
    }
    if (observedCommit.authenticatedData !== aad.encoded || observedCommit.acceptedEpoch !== epoch + 1) {
      throw new Error('replacement remove commit authenticated data or epoch does not match');
    }
    if (observedCommit.proposalRefsApplied.length !== 0) {
      throw new Error('replacement remove commit must not apply cached by-ref proposals');
    }
    if (
      observedCommit.appliedProposalTypes.length === 0 ||
      observedCommit.appliedProposalTypes.some((proposalType) => proposalType !== 'remove')
    ) {
      throw new Error('replacement remove commit must apply only old-device remove proposals');
    }
    const observedMembers = normalizeObservedMembers(observedCommit.members, 'replacementRemoveCommit');
    const remainingDeviceIds = new Set(observedMembers.map((member) => member.deviceId));
    for (const oldDeviceId of replacement.oldDeviceIds) {
      if (remainingDeviceIds.has(oldDeviceId)) {
        throw new Error('replacement remove commit did not remove every old device');
      }
    }
    if (!remainingDeviceIds.has(replacementDeviceId)) {
      throw new Error('replacement remove commit removed the replacement device');
    }
    assertObservedRosterEqualsPriorMinusTargetDevices({
      priorMembers: activeBefore,
      observedMembers,
      targetDeviceIds: replacement.oldDeviceIds,
      targetLeafIndexes: replacement.oldLeafIndexes,
      label: 'replacement remove commit'
    });
    const replacementMembership = await getActiveRoomMlsMembership(trx, {
      roomId,
      deviceId: replacementDeviceId
    });
    if (!replacementMembership || Number(replacementMembership.leaf_index) !== Number(observedCommit.committerLeafIndex)) {
      throw new Error('replacement remove commit signer is not the replacement device leaf');
    }
    const observedJoinInfo = observeRoomMlsPublicationOfAcceptedState({
      groupInfo: data.externalJoinGroupInfo,
      ratchetTree: requireNullableBase64Url(data.ratchetTree, 'ratchetTree'),
      groupContext,
      identityAuthority: preparedContext.identityAuthority,
      acceptedObserverSnapshot: observedCommit.observerSnapshot
    });
    const storedEvent = await storeRoomEventInTransaction(trx, {
      base,
      userId,
      roomId,
      mlsGroupId,
      groupSequence,
      epoch,
      eventKind: 'mls_commit',
      visibleEventType: null,
      senderDeviceId: replacementDeviceId,
      recipientDeviceId: null,
      clientEventId,
      mlsMessage,
      authenticatedData: aad.encoded,
      replayPreparedContext: preparedContext,
      observedMemberDeviceIds: observedMembers.map((member) => member.deviceId),
      updateGroup: false,
      requireActiveSender: false,
      requireTrustedSender: false,
      deferDelivery: true
    });
    const nextEpoch = Number(observedCommit.acceptedEpoch);
    await syncRoomMlsMembers(trx, {
      roomId,
      mlsGroupId,
      members: observedMembers,
      epoch: nextEpoch,
      replacementPendingDeviceId: replacementDeviceId
    });
    await trx
      .updateTable('e2ee_mls_observer_states')
      .set({
        ...observerSnapshotWriteColumns(observedCommit.observerSnapshot),
        current_epoch: nextEpoch,
        updated_sequence: groupSequence,
        updated_at: new Date()
      })
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .execute();
    await trx
      .updateTable('e2ee_conversation_groups')
      .set({
        epoch: nextEpoch,
        latest_sequence: groupSequence,
        external_join_id: crypto.randomUUID(),
        external_join_epoch: Number(observedJoinInfo.epoch),
        external_join_group_info: decodeBase64Url('externalJoinGroupInfo', data.externalJoinGroupInfo),
        external_join_ratchet_tree: data.ratchetTree === null ? null : decodeBase64Url('ratchetTree', data.ratchetTree),
        external_join_created_by_device_id: replacementDeviceId,
        external_join_created_at: new Date(),
        updated_at: new Date()
      })
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .execute();
    const updatedGroup = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .executeTakeFirstOrThrow();
    await trx
      .updateTable('e2ee_identity_replacement_rooms')
      .set({
        state: 'complete',
        remove_event_id: Number(storedEvent.event.eventId),
        remove_group_sequence: groupSequence,
        remove_epoch: epoch,
        remove_authenticated_data: aad.bytes,
        remove_authenticated_data_json: toJsonColumn(aad.json),
        completed_at: new Date(),
        updated_at: new Date()
      })
      .where('replacement_id', '=', replacementId)
      .where('room_id', '=', roomId)
      .where('state', '=', 'notice_stored')
      .execute();
    const deliveryDevices = await deliveryDevicesForEvent(trx, {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId,
      eventEpoch: epoch,
      allowedTransitionalDeviceIds: [replacementDeviceId]
    });
    await insertDeliveryRowsForDevices(trx, {
      eventId: Number(storedEvent.event.eventId),
      devices: deliveryDevices,
      senderDeviceId: replacementDeviceId
    });
    storedEvent.deliveryDevices = deliveryDevices;
    storedEvent.externalJoinInfo = requireExternalJoinInfoFromGroupRow(updatedGroup);
    return storedEvent;
  });
  return {
    authorityTransition: stored.authorityTransition,
    roomIncarnationId: stored.authorityTransition.roomIncarnationId,
    serverAuthorityRevision: stored.authorityTransition.serverAuthorityRevision,
    expectedTransitionRevision: stored.authorityTransition.transitionRevision,
    serverProfileId: base.serverProfileId,
    replacementId,
    roomId,
    replacementDeviceId,
    mlsGroupId: mlsGroupIdText,
    event: stored.event,
    externalJoinInfo: stored.externalJoinInfo,
    postAckFanout: encryptedRoomEventAvailableFanout(base.serverProfileId, stored)
  };
}

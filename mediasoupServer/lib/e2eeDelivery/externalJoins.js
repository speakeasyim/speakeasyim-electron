import { loadRoomMlsObserverStateForCommit, observerSnapshotWriteColumns, observeRoomMlsPublicationOfAcceptedState } from './roomMlsObserverState.js';
import { publishCommittedPrivateRoomMembershipDirectory } from '../privateRoomMembership/directoryPublication.js';
import { ROOM_AUTHORITY_REQUEST_FIELDS } from '../../../shared/e2eeDeliveryContract.mjs';
import { runRoomAuthorityDomainTransaction } from './mlsLifecycleKernel.js';
import { requireRoomAccess, requirePrivateRoomAdmissionAccess } from '../conversationAccessService.js';
import {
  validateRoomConversationMlsCommit
} from '../e2eeMlsObserver.js';
import {
  attachRoomAdmissionAuthorizationEvidenceToEvent,
  getActiveRoomAdmissionAuthorizationForTargetUnderLock,
  preparePendingRoomAdmissionAuthorizationForTargetUnderLock
} from '../privateRoomMembership/roomAdmissionAuthorization.js';
import {
  insertPrivateRoomMemberFromValidatedEffect,
  recordValidatedMembershipEventEffect
} from '../privateRoomMembership/membershipEffects.js';
import {
  withPrivateRoomMembershipMutationInTransaction
} from '../privateRoomMembership/mutationKernel.js';
import {
  BASE_CONTRACT_FIELDS,
  createAuthenticatedData,
  createRoomAdmissionAuthenticatedData,
  decodeAuthenticatedData,
  decodeBase64Url,
  decodeRoomAdmissionAuthenticatedData,
  deliveryMembershipGeneration,
  encodeBase64Url,
  fromJsonColumn,
  normalizeGroupContext,
  normalizeObservedMembers,
  normalizePreparedRoomConversationContext,
  requireBase64Url,
  requireNullableBase64Url,
  requireNullableUuid,
  requireSafeInteger,
  requireString,
  requireUuid,
  sameBytes,
  SETTLED_ATTEMPT_PREPARED_CONTEXT,
  sha256Base64Url
} from './contracts.js';
import {
  activeRoomMlsMemberExists,
  getActiveRoomMlsMembership,
  buildPreparedRoomMlsRosterContext,
  deliveryDevicesForEvent,
  encryptedRoomEventAvailableFanout,
  insertDeliveryRowsForDevices,
  loadAcceptedRoomEventReplay,
  loadGenesisCreatorAuthorityDevice,
  mapGroupRow,
  requireExternalJoinInfoFromGroupRow,
  requireNotReplacementOldDevice,
  requireRoomConversation,
  requireTrustedDevice,
  storedExternalJoinInfoMatchesRoomGroup,
  storeRoomEventInTransaction,
  syncRoomMlsMembers
} from './mlsLifecycleKernel.js';
import { normalizeBaseContract } from './serverProfileContract.js';
import {
  assertDeliveryPersistenceReady,
  assertSingleMutationRow,
  createCodedError,
  lockForUpdate,
  toJsonColumn
} from './transactionInfra.js';
import crypto from 'crypto';

const ROOM_MLS_KEY_CHANGE_NOTICE_REASON = 'key-change-security-notice-required-before-rejoin';

const PREPARE_EXTERNAL_JOIN_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'roomId',
  'joinerDeviceId',
  'clientEventId'
]);

const PREPARE_PENDING_ADD_EXTERNAL_JOIN_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'roomId',
  'authorizationId',
  'joinerDeviceId',
  'clientEventId'
]);

const COMMIT_EXTERNAL_JOIN_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'roomId',
  'joinerDeviceId',
  'mlsGroupId',
  'groupSequence',
  'epoch',
  'clientEventId',
  'recipientDeviceId',
  'mlsMessage',
  'externalJoinGroupInfo',
  'ratchetTree',
  'authenticatedData'
]);

const COMMIT_PENDING_ADD_EXTERNAL_JOIN_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'roomId',
  'authorizationId',
  'joinerDeviceId',
  'mlsGroupId',
  'groupSequence',
  'epoch',
  'clientEventId',
  'mlsMessage',
  'externalJoinGroupInfo',
  'ratchetTree',
  'authenticatedData'
]);



function assertAttemptBytesMatch(row, { mlsGroupId, authenticatedData, label }) {
  if (!sameBytes(row.mls_group_id, mlsGroupId)) {
    throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', `${label} mlsGroupId does not match prepared attempt`);
  }
  if (!sameBytes(row.authenticated_data_bytes, authenticatedData.bytes)) {
    throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', `${label} authenticatedData does not match prepared attempt`);
  }
}




async function markExternalJoinAttemptStale(trx, { attemptId }) {
  await trx
    .updateTable('e2ee_conversation_external_join_attempts')
    .set({
      attempt_status: 'stale',
      prepared_context: toJsonColumn(SETTLED_ATTEMPT_PREPARED_CONTEXT),
      stale_at: new Date(),
      updated_at: new Date()
    })
    .where('attempt_id', '=', attemptId)
    .where('attempt_status', '=', 'prepared')
    .execute();
}

function createExternalJoinAuthenticatedData(expected, admissionAuthorization) {
  if (admissionAuthorization === null) {
    return createAuthenticatedData(expected);
  }
  return createRoomAdmissionAuthenticatedData({
    ...expected,
    admissionAuthorizationId: admissionAuthorization.authorizationId,
    admissionAuthorizationHash: admissionAuthorization.roomAdmissionAuthorization.canonicalHash
  });
}

function decodeExternalJoinAuthenticatedData(value, expected, admissionAuthorization) {
  if (admissionAuthorization === null) {
    return decodeAuthenticatedData(value, expected);
  }
  return decodeRoomAdmissionAuthenticatedData(value, {
    ...expected,
    admissionAuthorizationId: admissionAuthorization.authorizationId,
    admissionAuthorizationHash: admissionAuthorization.roomAdmissionAuthorization.canonicalHash
  });
}

function groupRequiresRoomAdmissionAuthorization(group, {
  serverProfileId,
  roomId,
  mlsGroupId,
  label
}) {
  return normalizeGroupContext(
    fromJsonColumn(group.group_context, 'e2ee_conversation_groups.group_context'),
    { serverProfileId, roomId, mlsGroupId },
    `${label}.groupContext`
  ).admissionAuthorizationRequired;
}

function assertAdmissionPolicyMatchesAccess({
  admissionAuthorizationRequired,
  targetMembershipGeneration,
  label
}) {
  if (admissionAuthorizationRequired !== (targetMembershipGeneration !== null)) {
    throw new Error(
      `${label} group admission policy does not match server-verified room membership policy`
    );
  }
}

async function loadActiveRoomMlsRosterForAdmission(trx, {
  roomId,
  mlsGroupId,
  joinerDeviceId,
  label
}) {
  const rows = await trx
    .selectFrom('e2ee_room_mls_members')
    .select(['user_id', 'device_id', 'leaf_index'])
    .where('room_id', '=', roomId)
    .where('mls_group_id', '=', mlsGroupId)
    .where('member_state', '=', 'active')
    .where('leaf_index', 'is not', null)
    .$call(lockForUpdate)
    .execute();
  const membersByDevice = new Map();
  for (const row of rows) {
    const deviceId = requireUuid(row.device_id, `${label}.activeBefore.deviceId`);
    if (membersByDevice.has(deviceId)) {
      throw new Error(`${label} pre-commit active MLS roster has duplicate device ids`);
    }
    membersByDevice.set(deviceId, {
      userId: requireString(row.user_id, `${label}.activeBefore.userId`),
      deviceId,
      leafIndex: requireSafeInteger(row.leaf_index, `${label}.activeBefore.leafIndex`)
    });
  }
  if (membersByDevice.has(joinerDeviceId)) {
    throw createCodedError(
      'E2EE_ROOM_MLS_ATTEMPT_STALE',
      `${label} joining device is already active`
    );
  }
  return membersByDevice;
}

async function loadActiveRoomMlsRosterForResync(trx, { roomId, mlsGroupId }) {
  const rows = await trx
    .selectFrom('e2ee_room_mls_members')
    .select(['user_id', 'device_id', 'leaf_index'])
    .where('room_id', '=', roomId)
    .where('mls_group_id', '=', mlsGroupId)
    .where('member_state', '=', 'active')
    .$call(lockForUpdate)
    .execute();
  return rows.map((row) => ({
    userId: String(row.user_id),
    deviceId: String(row.device_id),
    leafIndex: requireSafeInteger(Number(row.leaf_index), 'resync prior leafIndex')
  }));
}

function assertExternalJoinResyncDelta({ priorMembers, observedMembers, userId, joinerDeviceId, resyncLeafIndex, label }) {
  const staleLeaf = priorMembers.find((member) => member.deviceId === joinerDeviceId);
  if (!staleLeaf || staleLeaf.userId !== userId || staleLeaf.leafIndex !== resyncLeafIndex) {
    throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', `${label} stale leaf no longer matches the prepared resync`);
  }
  const survivors = new Map(priorMembers.filter((member) => member.deviceId !== joinerDeviceId).map((member) => [member.deviceId, member]));
  const joined = observedMembers.filter((member) => member.deviceId === joinerDeviceId);
  if (joined.length !== 1 || joined[0].userId !== userId || observedMembers.length !== survivors.size + 1) {
    throw new Error(`${label} must replace exactly the requester's stale leaf with one new leaf`);
  }
  for (const observed of observedMembers) {
    if (observed.deviceId === joinerDeviceId) continue;
    const before = survivors.get(observed.deviceId);
    if (!before || before.userId !== observed.userId || before.leafIndex !== observed.leafIndex) {
      throw new Error(`${label} must not change other active MLS members`);
    }
  }
}

function assertExternalJoinAdmissionDelta({
  activeBeforeByDevice,
  observedMembers,
  userId,
  joinerDeviceId,
  label
}) {
  const targetMembers = observedMembers.filter((member) => (
    member.userId === userId && member.deviceId === joinerDeviceId
  ));
  if (targetMembers.length !== 1) {
    throw new Error(`${label} must add exactly the authenticated joining device`);
  }
  if (observedMembers.length !== activeBeforeByDevice.size + 1) {
    throw new Error(`${label} must only add the authenticated joining device`);
  }
  const observedByDevice = new Map(observedMembers.map((member) => [member.deviceId, member]));
  for (const before of activeBeforeByDevice.values()) {
    const observed = observedByDevice.get(before.deviceId);
    if (!observed || observed.userId !== before.userId || observed.leafIndex !== before.leafIndex) {
      throw new Error(`${label} must not change existing active MLS members`);
    }
  }
}

export async function prepareRoomConversationExternalJoin({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(data, PREPARE_EXTERNAL_JOIN_FIELDS, 'e2eePrepareRoomConversationExternalJoin data');
  const roomId = requireUuid(data.roomId, 'roomId');
  const joinerDeviceId = requireUuid(data.joinerDeviceId, 'joinerDeviceId');
  const clientEventId = requireUuid(data.clientEventId, 'clientEventId');
  const prepared = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_external_join', phase: 'prepare' }, async (trx, authorityTurn) => {
    const access = await requireRoomAccess({
      userId,
      roomId,
      action: 'read',
      surface: 'e2ee_room_external_join_prepare',
      queryDb: trx
    });
    const targetMembershipGeneration = deliveryMembershipGeneration(access);
    const joinerDevice = await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: joinerDeviceId,
      purpose: 'room conversation MLS external join prepare',
      forUpdate: false
    });
    await requireNotReplacementOldDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: joinerDeviceId,
      purpose: 'room conversation MLS external join prepare'
    });
    await requireRoomConversation(trx, { roomId, forUpdate: false });
    const replay = await trx
      .selectFrom('e2ee_conversation_external_join_attempts')
      .selectAll()
      .where('joiner_device_id', '=', joinerDeviceId)
      .where('client_event_id', '=', clientEventId)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (replay) { throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room operation already has a domain record'); }
    const activeAttempt = await trx
      .selectFrom('e2ee_conversation_external_join_attempts')
      .select(['attempt_id'])
      .where('room_id', '=', roomId)
      .where('joiner_device_id', '=', joinerDeviceId)
      .where('attempt_status', '=', 'prepared')
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (activeAttempt) {
      await markExternalJoinAttemptStale(trx, { attemptId: activeAttempt.attempt_id });
    }
    const group = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .executeTakeFirst();
    if (!group) {
      throw createCodedError('E2EE_ROOM_MLS_GROUP_NOT_FOUND', 'room conversation MLS group is not available');
    }
    const mlsGroupIdText = encodeBase64Url(group.mls_group_id);
    const admissionAuthorizationRequired = groupRequiresRoomAdmissionAuthorization(group, {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: mlsGroupIdText,
      label: 'external join'
    });
    assertAdmissionPolicyMatchesAccess({
      admissionAuthorizationRequired,
      targetMembershipGeneration,
      label: 'external join'
    });
    const admissionAuthorization = admissionAuthorizationRequired
      ? await getActiveRoomAdmissionAuthorizationForTargetUnderLock({
        trx,
        roomId,
        mlsGroupId: mlsGroupIdText,
        targetUserId: userId
      })
      : null;
    if (
      admissionAuthorization !== null
      && admissionAuthorization.targetMembershipGeneration !== targetMembershipGeneration
    ) {
      throw createCodedError(
        'ROOM_ADMISSION_AUTHORIZATION_UNAVAILABLE',
        'room_admission_authorization_unavailable'
      );
    }
    const staleLeaf = await getActiveRoomMlsMembership(trx, { roomId, deviceId: joinerDeviceId });
    if (staleLeaf && authorityTurn.target.localStateLost !== true) {
      throw createCodedError(
        'E2EE_CONVERSATION_LOCAL_STATE_LOST',
        `active room MLS member cannot external-join without local group state; ${ROOM_MLS_KEY_CHANGE_NOTICE_REASON}`
      );
    }
    const resyncLeafIndex = staleLeaf ? requireSafeInteger(Number(staleLeaf.leaf_index), 'resyncLeafIndex') : null;
    const preparedContext = normalizePreparedRoomConversationContext(
      await buildPreparedRoomMlsRosterContext(trx, {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: mlsGroupIdText,
        forUpdate: false,
        extraDevices: [{ userId, deviceId: joinerDeviceId, credential: joinerDevice.credential }]
      }),
      {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: mlsGroupIdText
      }
    );
    const externalJoinInfo = requireExternalJoinInfoFromGroupRow(group);
    if (!storedExternalJoinInfoMatchesRoomGroup({ group, externalJoinInfo, preparedContext })) {
      throw createCodedError('E2EE_ROOM_MLS_JOIN_INFO_INVALID', 'room MLS external join info does not match stored group state');
    }
    const groupSequence = Number(group.latest_sequence) + 1;
    const epoch = Number(group.epoch);
    const authenticatedData = createExternalJoinAuthenticatedData({
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: mlsGroupIdText,
      groupSequence,
      epoch,
      eventKind: 'mls_commit',
      senderUserId: userId,
      senderDeviceId: joinerDeviceId,
      clientEventId
    }, admissionAuthorization);
    await trx
      .insertInto('e2ee_conversation_external_join_attempts')
      .values({
        attempt_id: crypto.randomUUID(),
        authority_transition_id: data.transitionId,
        room_id: roomId,
        mls_group_id: group.mls_group_id,
        server_profile_id: base.serverProfileId,
        requester_user_id: userId,
        joiner_device_id: joinerDeviceId,
        client_event_id: clientEventId,
        external_join_id: externalJoinInfo.externalJoinId,
        attempt_status: 'prepared',
        group_sequence: groupSequence,
        epoch,
        authenticated_data_bytes: authenticatedData.bytes,
        authenticated_data_json: toJsonColumn(authenticatedData.json),
        admission_authorization_id: admissionAuthorization?.authorizationId ?? null,
        prepared_context: toJsonColumn(preparedContext)
      })
      .executeTakeFirstOrThrow();
    return {
      mlsGroupId: mlsGroupIdText,
      groupSequence,
      epoch,
      group: mapGroupRow(group),
      externalJoinInfo,
      preparedContext,
      clientEventId,
      authenticatedData: authenticatedData.encoded,
      roomAdmissionAuthorization: admissionAuthorization?.roomAdmissionAuthorization ?? null,
      genesisCreatorDevice: await loadGenesisCreatorAuthorityDevice(trx, {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: mlsGroupIdText
      }),
      resyncLeafIndex
    };
  });
  return {
    authorityTransition: prepared.authorityTransition,
    roomIncarnationId: prepared.authorityTransition.roomIncarnationId,
    serverAuthorityRevision: prepared.authorityTransition.serverAuthorityRevision,
    expectedTransitionRevision: prepared.authorityTransition.transitionRevision,
    serverProfileId: base.serverProfileId,
    roomId,
    joinerDeviceId,
    ...prepared
  };
}

export async function prepareRoomConversationPendingAddExternalJoin({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    PREPARE_PENDING_ADD_EXTERNAL_JOIN_FIELDS,
    'e2eePrepareRoomConversationPendingAddExternalJoin data'
  );
  const authorizationId = requireString(data.authorizationId, 'authorizationId');
  const joinerDeviceId = requireUuid(data.joinerDeviceId, 'joinerDeviceId');
  const clientEventId = requireUuid(data.clientEventId, 'clientEventId');
  const prepared = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_pending_add', phase: 'prepare' }, async (trx) => {
    const pendingAdmissionAuthorization = await preparePendingRoomAdmissionAuthorizationForTargetUnderLock({
      trx,
      authorizationId,
      targetUserId: userId
    });
    const roomId = pendingAdmissionAuthorization.roomId;
    await requirePrivateRoomAdmissionAccess({ userId, roomId, surface: 'e2ee_room_admission_external_join_prepare', queryDb: trx });
    const joinerDevice = await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: joinerDeviceId,
      purpose: 'private-room invite external join prepare',
      forUpdate: false
    });
    await requireNotReplacementOldDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: joinerDeviceId,
      purpose: 'private-room invite external join prepare'
    });
    await requireRoomConversation(trx, { roomId, forUpdate: false });
    const replay = await trx
      .selectFrom('e2ee_conversation_external_join_attempts')
      .selectAll()
      .where('joiner_device_id', '=', joinerDeviceId)
      .where('client_event_id', '=', clientEventId)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (replay) { throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room operation already has a domain record'); }
    const activeAttempt = await trx
      .selectFrom('e2ee_conversation_external_join_attempts')
      .select(['attempt_id'])
      .where('room_id', '=', roomId)
      .where('joiner_device_id', '=', joinerDeviceId)
      .where('attempt_status', '=', 'prepared')
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (activeAttempt) {
      await markExternalJoinAttemptStale(trx, { attemptId: activeAttempt.attempt_id });
    }
    const group = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .executeTakeFirst();
    if (!group) {
      throw createCodedError(
        'ROOM_ADMISSION_AUTHORIZATION_UNAVAILABLE',
        'room_admission_authorization_unavailable'
      );
    }
    const mlsGroupIdText = encodeBase64Url(group.mls_group_id);
    if (!groupRequiresRoomAdmissionAuthorization(group, {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: mlsGroupIdText,
      label: 'private-room invite external join'
    })) {
      throw new Error(
        'private-room invite external join requires admission authorization in group context'
      );
    }
    if (pendingAdmissionAuthorization.mlsGroupId !== mlsGroupIdText) {
      throw createCodedError(
        'ROOM_ADMISSION_AUTHORIZATION_UNAVAILABLE',
        'room_admission_authorization_unavailable'
      );
    }
    if (await activeRoomMlsMemberExists(trx, {
      roomId,
      deviceId: joinerDeviceId
    })) {
      throw createCodedError(
        'E2EE_CONVERSATION_LOCAL_STATE_LOST',
        ROOM_MLS_KEY_CHANGE_NOTICE_REASON
      );
    }
    // Roster-scoped with the joiner injected; see the plain external
    // join prepare above for the contract.
    const preparedContext = normalizePreparedRoomConversationContext(
      await buildPreparedRoomMlsRosterContext(trx, {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: mlsGroupIdText,
        forUpdate: false,
        extraDevices: [{ userId, deviceId: joinerDeviceId, credential: joinerDevice.credential }]
      }),
      {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: mlsGroupIdText
      }
    );
    const externalJoinInfo = requireExternalJoinInfoFromGroupRow(group);
    if (!storedExternalJoinInfoMatchesRoomGroup({ group, externalJoinInfo, preparedContext })) {
      throw createCodedError('E2EE_ROOM_MLS_JOIN_INFO_INVALID', 'room MLS external join info does not match stored group state');
    }
    const groupSequence = Number(group.latest_sequence) + 1;
    const epoch = Number(group.epoch);
    const authenticatedData = createExternalJoinAuthenticatedData({
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: mlsGroupIdText,
      groupSequence,
      epoch,
      eventKind: 'mls_commit',
      senderUserId: userId,
      senderDeviceId: joinerDeviceId,
      clientEventId
    }, pendingAdmissionAuthorization);
    await trx
      .insertInto('e2ee_conversation_external_join_attempts')
      .values({
        attempt_id: crypto.randomUUID(),
        authority_transition_id: data.transitionId,
        room_id: roomId,
        mls_group_id: group.mls_group_id,
        server_profile_id: base.serverProfileId,
        requester_user_id: userId,
        joiner_device_id: joinerDeviceId,
        client_event_id: clientEventId,
        external_join_id: externalJoinInfo.externalJoinId,
        attempt_status: 'prepared',
        group_sequence: groupSequence,
        epoch,
        authenticated_data_bytes: authenticatedData.bytes,
        authenticated_data_json: toJsonColumn(authenticatedData.json),
        admission_authorization_id: pendingAdmissionAuthorization.authorizationId,
        prepared_context: toJsonColumn(preparedContext)
      })
      .executeTakeFirstOrThrow();
    return {
      mlsGroupId: mlsGroupIdText,
      groupSequence,
      epoch,
      group: mapGroupRow(group),
      externalJoinInfo,
      preparedContext,
      clientEventId,
      authenticatedData: authenticatedData.encoded,
      roomAdmissionAuthorization: pendingAdmissionAuthorization.roomAdmissionAuthorization,
      genesisCreatorDevice: await loadGenesisCreatorAuthorityDevice(trx, {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: mlsGroupIdText
      })
    };
  });
  return {
    authorityTransition: prepared.authorityTransition,
    roomIncarnationId: prepared.authorityTransition.roomIncarnationId,
    serverAuthorityRevision: prepared.authorityTransition.serverAuthorityRevision,
    expectedTransitionRevision: prepared.authorityTransition.transitionRevision,
    serverProfileId: base.serverProfileId,
    roomId: prepared.roomAdmissionAuthorization.authorization.roomId,
    joinerDeviceId,
    resyncLeafIndex: null,
    ...prepared
  };
}

export async function commitRoomConversationExternalJoin({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(data, COMMIT_EXTERNAL_JOIN_FIELDS, 'e2eeCommitRoomConversationExternalJoin data');
  const roomId = requireUuid(data.roomId, 'roomId');
  const joinerDeviceId = requireUuid(data.joinerDeviceId, 'joinerDeviceId');
  const mlsGroupIdText = requireBase64Url(data.mlsGroupId, 'mlsGroupId');
  const mlsGroupId = decodeBase64Url('mlsGroupId', mlsGroupIdText);
  const groupSequence = requireSafeInteger(data.groupSequence, 'groupSequence', { min: 1 });
  const epoch = requireSafeInteger(data.epoch, 'epoch');
  const clientEventId = requireUuid(data.clientEventId, 'clientEventId');
  const recipientDeviceId = requireNullableUuid(data.recipientDeviceId, 'recipientDeviceId');
  if (recipientDeviceId !== null) {
    throw new Error('room MLS external join commit must set recipientDeviceId to null');
  }
  const mlsMessage = decodeBase64Url('mlsMessage', data.mlsMessage);
  const externalJoinGroupInfo = decodeBase64Url('externalJoinGroupInfo', data.externalJoinGroupInfo);
  const ratchetTree = requireNullableBase64Url(data.ratchetTree, 'ratchetTree');
  const stored = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_external_join', phase: 'commit' }, async (trx, authorityTurn) => {
    const resyncLeafIndex = authorityTurn.prepared_target.resyncLeafIndex;
    const access = await requireRoomAccess({
      userId,
      roomId,
      action: 'read',
      surface: 'e2ee_room_external_join_commit',
      queryDb: trx
    });
    const targetMembershipGeneration = deliveryMembershipGeneration(access);
    const admissionGroup = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .executeTakeFirst();
    if (!admissionGroup) {
      throw createCodedError(
        'E2EE_ROOM_MLS_GROUP_NOT_FOUND',
        'room conversation MLS group is not available'
      );
    }
    const admissionAuthorizationRequired = groupRequiresRoomAdmissionAuthorization(
      admissionGroup,
      {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: mlsGroupIdText,
        label: 'external join commit'
      }
    );
    assertAdmissionPolicyMatchesAccess({
      admissionAuthorizationRequired,
      targetMembershipGeneration,
      label: 'external join commit'
    });
    const admissionAuthorization = admissionAuthorizationRequired
      ? await getActiveRoomAdmissionAuthorizationForTargetUnderLock({
        trx,
        roomId,
        mlsGroupId: mlsGroupIdText,
        targetUserId: userId
      })
      : null;
    if (
      admissionAuthorization !== null
      && admissionAuthorization.targetMembershipGeneration !== targetMembershipGeneration
    ) {
      throw createCodedError(
        'ROOM_ADMISSION_AUTHORIZATION_UNAVAILABLE',
        'room_admission_authorization_unavailable'
      );
    }
    const aad = decodeExternalJoinAuthenticatedData(data.authenticatedData, {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: mlsGroupIdText,
      groupSequence,
      epoch,
      eventKind: 'mls_commit',
      senderUserId: userId,
      senderDeviceId: joinerDeviceId,
      clientEventId
    }, admissionAuthorization);
    await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: joinerDeviceId,
      purpose: 'room conversation MLS external join commit',
      forUpdate: false
    });
    await requireNotReplacementOldDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: joinerDeviceId,
      purpose: 'room conversation MLS external join commit'
    });
    await requireRoomConversation(trx, { roomId, forUpdate: false });
    const replay = await loadAcceptedRoomEventReplay(trx, {
      roomId,
      mlsGroupId,
      senderDeviceId: joinerDeviceId,
      clientEventId,
      eventKind: 'mls_commit',
      groupSequence,
      epoch,
      mlsMessage,
      authenticatedDataBytes: aad.bytes
    });
    if (replay) { throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room operation already has a domain record'); }
    const attempt = await trx
      .selectFrom('e2ee_conversation_external_join_attempts')
      .selectAll()
      .where('joiner_device_id', '=', joinerDeviceId)
      .where('client_event_id', '=', clientEventId)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (!attempt) {
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_NOT_FOUND', 'room MLS external join commit requires a prepared attempt');
    }
    if (String(attempt.room_id) !== roomId || String(attempt.requester_user_id) !== userId) {
      throw createCodedError('E2EE_IDEMPOTENCY_CONFLICT', 'clientEventId was prepared for a different room MLS external join attempt');
    }
    if (String(attempt.attempt_status) !== 'prepared') {
      await markExternalJoinAttemptStale(trx, { attemptId: attempt.attempt_id });
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_EXPIRED', 'room MLS external join attempt is not prepared');
    }
    if (
      (admissionAuthorization === null && attempt.admission_authorization_id !== null)
      || (
        admissionAuthorization !== null
        && String(attempt.admission_authorization_id) !== admissionAuthorization.authorizationId
      )
    ) {
      await markExternalJoinAttemptStale(trx, { attemptId: attempt.attempt_id });
      throw createCodedError(
        'E2EE_ROOM_MLS_ATTEMPT_STALE',
        'room MLS external join admission authorization changed'
      );
    }
    assertAttemptBytesMatch(attempt, {
      mlsGroupId,
      authenticatedData: aad,
      label: 'room MLS external join commit'
    });
    if (Number(attempt.group_sequence) !== groupSequence || Number(attempt.epoch) !== epoch) {
      await markExternalJoinAttemptStale(trx, { attemptId: attempt.attempt_id });
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', 'room MLS external join attempt sequence is stale');
    }
    const currentGroup = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (!currentGroup) {
      await markExternalJoinAttemptStale(trx, { attemptId: attempt.attempt_id });
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', 'room conversation MLS group was not found');
    }
    if (Number(currentGroup.latest_sequence) + 1 !== groupSequence || Number(currentGroup.epoch) !== epoch) {
      await markExternalJoinAttemptStale(trx, { attemptId: attempt.attempt_id });
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', 'room MLS external join attempt is stale');
    }
    if (String(currentGroup.external_join_id) !== String(attempt.external_join_id)) {
      await markExternalJoinAttemptStale(trx, { attemptId: attempt.attempt_id });
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', 'room MLS external join info changed');
    }
    const resyncPriorMembers = resyncLeafIndex === null ? null : await loadActiveRoomMlsRosterForResync(trx, { roomId, mlsGroupId });
    const activeBeforeByDevice = admissionAuthorization === null || resyncPriorMembers !== null
      ? null
      : await loadActiveRoomMlsRosterForAdmission(trx, {
        roomId,
        mlsGroupId,
        joinerDeviceId,
        label: 'private-room external join commit'
      });
    const observerState = await loadRoomMlsObserverStateForCommit(trx, { serverProfileId: base.serverProfileId, roomId, mlsGroupId, mlsGroupIdText });
    const groupContext = normalizeGroupContext(
      fromJsonColumn(observerState.group_context, 'e2ee_mls_observer_states.group_context'),
      {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: mlsGroupIdText
      },
      'externalJoinCommit.observerState.groupContext'
    );
    const preparedContext = normalizePreparedRoomConversationContext(
      fromJsonColumn(attempt.prepared_context, 'e2ee_conversation_external_join_attempts.prepared_context'),
      {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: mlsGroupIdText
      }
    );
    const observedCommit = validateRoomConversationMlsCommit({
      observerSnapshot: encodeBase64Url(observerState.external_snapshot),
      groupContext,
      identityAuthority: preparedContext.identityAuthority,
      mlsMessage: data.mlsMessage,
      cachedProposals: []
    });
    if (!observedCommit.isExternal) {
      throw new Error('external join commit must be an MLS external commit');
    }
    if (observedCommit.authenticatedData !== aad.encoded) {
      throw new Error('external join commit authenticated data does not match');
    }
    if (observedCommit.acceptedEpoch !== epoch + 1) {
      throw new Error('external join commit must advance exactly one epoch');
    }
    const observedJoinInfo = observeRoomMlsPublicationOfAcceptedState({
      groupInfo: data.externalJoinGroupInfo,
      ratchetTree,
      groupContext,
      identityAuthority: preparedContext.identityAuthority,
      acceptedObserverSnapshot: observedCommit.observerSnapshot
    });
    const observedMembers = normalizeObservedMembers(observedCommit.members, 'observedCommit');
    if (resyncPriorMembers !== null) {
      assertExternalJoinResyncDelta({
        priorMembers: resyncPriorMembers,
        observedMembers,
        userId,
        joinerDeviceId,
        resyncLeafIndex,
        label: 'room MLS resync external join commit'
      });
    }
    if (activeBeforeByDevice !== null) {
      assertExternalJoinAdmissionDelta({
        activeBeforeByDevice,
        observedMembers,
        userId,
        joinerDeviceId,
        label: 'private-room external join commit'
      });
    }
    const storedEvent = await storeRoomEventInTransaction(trx, {
      base,
      userId,
      roomId,
      mlsGroupId,
      groupSequence,
      epoch,
      eventKind: 'mls_commit',
      visibleEventType: null,
      senderDeviceId: joinerDeviceId,
      recipientDeviceId: null,
      clientEventId,
      mlsMessage,
      authenticatedData: aad.encoded,
      admissionAuthorizationId: admissionAuthorization?.authorizationId ?? null,
      authenticatedDataDecoder: (value, expected) => decodeExternalJoinAuthenticatedData(
        value,
        expected,
        admissionAuthorization
      ),
      replayPreparedContext: preparedContext,
      observedMemberDeviceIds: observedMembers.map((member) => member.deviceId),
      updateGroup: false,
      requireActiveSender: false,
      requireTrustedSender: false,
      roomConversationForUpdate: false,
      deferDelivery: true
    });
    const nextEpoch = Number(observedCommit.acceptedEpoch);
    await syncRoomMlsMembers(trx, {
      roomId,
      mlsGroupId,
      members: observedMembers,
      epoch: nextEpoch,
      rejoinedDeviceId: joinerDeviceId
    });
    const observerUpdate = await trx
      .updateTable('e2ee_mls_observer_states')
      .set({
        ...observerSnapshotWriteColumns(observedCommit.observerSnapshot),
        current_epoch: nextEpoch,
        updated_sequence: groupSequence,
        updated_at: new Date()
      })
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .where('current_epoch', '=', Number(observerState.current_epoch))
      .where('updated_sequence', '=', Number(observerState.updated_sequence))
      .executeTakeFirst();
    assertSingleMutationRow(observerUpdate, 'E2EE_ROOM_MLS_ATTEMPT_STALE', 'room MLS observer state changed during external join commit');
    const groupUpdate = await trx
      .updateTable('e2ee_conversation_groups')
      .set({
        epoch: nextEpoch,
        latest_sequence: groupSequence,
        external_join_id: crypto.randomUUID(),
        external_join_epoch: Number(observedJoinInfo.epoch),
        external_join_group_info: externalJoinGroupInfo,
        external_join_ratchet_tree: ratchetTree === null ? null : decodeBase64Url('ratchetTree', ratchetTree),
        external_join_created_by_device_id: joinerDeviceId,
        external_join_created_at: new Date(),
        updated_at: new Date()
      })
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .where('external_join_id', '=', String(currentGroup.external_join_id))
      .where('latest_sequence', '=', Number(currentGroup.latest_sequence))
      .where('epoch', '=', Number(currentGroup.epoch))
      .executeTakeFirst();
    assertSingleMutationRow(groupUpdate, 'E2EE_ROOM_MLS_ATTEMPT_STALE', 'room MLS group changed during external join commit');
    const updatedGroup = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .$call(lockForUpdate)
      .executeTakeFirstOrThrow();
    const joinAttemptUpdate = await trx
      .updateTable('e2ee_conversation_external_join_attempts')
      .set({
        attempt_status: 'committed',
        prepared_context: toJsonColumn(SETTLED_ATTEMPT_PREPARED_CONTEXT),
        committed_event_id: Number(storedEvent.event.eventId),
        replacement_external_join_id: String(updatedGroup.external_join_id),
        committed_at: new Date(),
        updated_at: new Date()
      })
      .where('attempt_id', '=', attempt.attempt_id)
      .where('attempt_status', '=', 'prepared')
      .executeTakeFirst();
    assertSingleMutationRow(joinAttemptUpdate, 'E2EE_ROOM_MLS_ATTEMPT_STALE', 'room MLS external join attempt changed during commit');
    const deliveryDevices = await deliveryDevicesForEvent(trx, {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId,
      eventEpoch: epoch,
      allowedTransitionalDeviceIds: [joinerDeviceId]
    });
    await insertDeliveryRowsForDevices(trx, {
      eventId: Number(storedEvent.event.eventId),
      devices: deliveryDevices,
      senderDeviceId: joinerDeviceId
    });
    storedEvent.event = await attachRoomAdmissionAuthorizationEvidenceToEvent(trx, storedEvent.event);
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
    roomId,
    mlsGroupId: mlsGroupIdText,
    ratchetTree,
    event: stored.event,
    externalJoinInfo: stored.externalJoinInfo,
    postAckFanout: encryptedRoomEventAvailableFanout(base.serverProfileId, stored)
  };
}

export async function commitRoomConversationPendingAddExternalJoin({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    COMMIT_PENDING_ADD_EXTERNAL_JOIN_FIELDS,
    'e2eeCommitRoomConversationPendingAddExternalJoin data'
  );
  const authorizationId = requireString(data.authorizationId, 'authorizationId');
  const joinerDeviceId = requireUuid(data.joinerDeviceId, 'joinerDeviceId');
  const mlsGroupIdText = requireBase64Url(data.mlsGroupId, 'mlsGroupId');
  const mlsGroupId = decodeBase64Url('mlsGroupId', mlsGroupIdText);
  const groupSequence = requireSafeInteger(data.groupSequence, 'groupSequence', { min: 1 });
  const epoch = requireSafeInteger(data.epoch, 'epoch');
  const clientEventId = requireUuid(data.clientEventId, 'clientEventId');
  const mlsMessage = decodeBase64Url('mlsMessage', data.mlsMessage);
  const externalJoinGroupInfo = decodeBase64Url('externalJoinGroupInfo', data.externalJoinGroupInfo);
  const ratchetTree = requireNullableBase64Url(data.ratchetTree, 'ratchetTree');
  decodeBase64Url('authenticatedData', data.authenticatedData);
  const stored = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_pending_add', phase: 'commit' }, async (trx) => {
    await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: joinerDeviceId,
      purpose: 'private-room invite external join commit',
      forUpdate: false
    });
    await requireNotReplacementOldDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: joinerDeviceId,
      purpose: 'private-room invite external join commit'
    });
    const existingAttempt = await trx
      .selectFrom('e2ee_conversation_external_join_attempts')
      .selectAll()
      .where('joiner_device_id', '=', joinerDeviceId)
      .where('client_event_id', '=', clientEventId)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (existingAttempt && String(existingAttempt.attempt_status) === 'committed') { throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room operation already has a domain record'); }
    const pendingAdmissionAuthorization = await preparePendingRoomAdmissionAuthorizationForTargetUnderLock({
      trx,
      authorizationId,
      targetUserId: userId
    });
    const roomId = pendingAdmissionAuthorization.roomId;
    await requirePrivateRoomAdmissionAccess({ userId, roomId, surface: 'e2ee_room_admission_external_join_commit', queryDb: trx });
    if (pendingAdmissionAuthorization.mlsGroupId !== mlsGroupIdText) {
      throw createCodedError(
        'ROOM_ADMISSION_AUTHORIZATION_UNAVAILABLE',
        'room_admission_authorization_unavailable'
      );
    }
    const aad = decodeExternalJoinAuthenticatedData(data.authenticatedData, {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: mlsGroupIdText,
      groupSequence,
      epoch,
      eventKind: 'mls_commit',
      senderUserId: userId,
      senderDeviceId: joinerDeviceId,
      clientEventId
    }, pendingAdmissionAuthorization);
    await requireRoomConversation(trx, { roomId, forUpdate: false });
    const attempt = existingAttempt;
    if (!attempt) {
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_NOT_FOUND', 'private-room invite external join commit requires a prepared attempt');
    }
    if (String(attempt.room_id) !== roomId || String(attempt.requester_user_id) !== userId) {
      throw createCodedError('E2EE_IDEMPOTENCY_CONFLICT', 'clientEventId was prepared for a different private-room invite external join attempt');
    }
    if (String(attempt.attempt_status) !== 'prepared') {
      await markExternalJoinAttemptStale(trx, { attemptId: attempt.attempt_id });
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_EXPIRED', 'private-room invite external join attempt is not prepared');
    }
    if (String(attempt.admission_authorization_id) !== pendingAdmissionAuthorization.authorizationId) {
      await markExternalJoinAttemptStale(trx, { attemptId: attempt.attempt_id });
      throw createCodedError(
        'E2EE_ROOM_MLS_ATTEMPT_STALE',
        'private-room invite external join admission authorization changed'
      );
    }
    assertAttemptBytesMatch(attempt, {
      mlsGroupId,
      authenticatedData: aad,
      label: 'private-room invite external join commit'
    });
    if (Number(attempt.group_sequence) !== groupSequence || Number(attempt.epoch) !== epoch) {
      await markExternalJoinAttemptStale(trx, { attemptId: attempt.attempt_id });
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', 'private-room invite external join attempt sequence is stale');
    }
    const currentGroup = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (!currentGroup) {
      await markExternalJoinAttemptStale(trx, { attemptId: attempt.attempt_id });
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', 'room conversation MLS group was not found');
    }
    if (!groupRequiresRoomAdmissionAuthorization(currentGroup, {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: mlsGroupIdText,
      label: 'private-room invite external join commit'
    })) {
      throw new Error(
        'private-room invite external join requires admission authorization in group context'
      );
    }
    if (Number(currentGroup.latest_sequence) + 1 !== groupSequence || Number(currentGroup.epoch) !== epoch) {
      await markExternalJoinAttemptStale(trx, { attemptId: attempt.attempt_id });
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', 'private-room invite external join attempt is stale');
    }
    if (String(currentGroup.external_join_id) !== String(attempt.external_join_id)) {
      await markExternalJoinAttemptStale(trx, { attemptId: attempt.attempt_id });
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', 'room MLS external join info changed');
    }
    const activeBeforeByDevice = await loadActiveRoomMlsRosterForAdmission(trx, {
      roomId,
      mlsGroupId,
      joinerDeviceId,
      label: 'private-room invite external join commit'
    });
    const observerState = await loadRoomMlsObserverStateForCommit(trx, { serverProfileId: base.serverProfileId, roomId, mlsGroupId, mlsGroupIdText });
    const groupContext = normalizeGroupContext(
      fromJsonColumn(observerState.group_context, 'e2ee_mls_observer_states.group_context'),
      {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: mlsGroupIdText
      },
      'roomAdmissionExternalJoinCommit.observerState.groupContext'
    );
    const preparedContext = normalizePreparedRoomConversationContext(
      fromJsonColumn(attempt.prepared_context, 'e2ee_conversation_external_join_attempts.prepared_context'),
      {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: mlsGroupIdText
      }
    );
    const observedCommit = validateRoomConversationMlsCommit({
      observerSnapshot: encodeBase64Url(observerState.external_snapshot),
      groupContext,
      identityAuthority: preparedContext.identityAuthority,
      mlsMessage: data.mlsMessage,
      cachedProposals: []
    });
    if (!observedCommit.isExternal) {
      throw new Error('private-room invite external join commit must be an MLS external commit');
    }
    if (observedCommit.authenticatedData !== aad.encoded) {
      throw new Error('private-room invite external join commit authenticated data does not match');
    }
    if (observedCommit.acceptedEpoch !== epoch + 1) {
      throw new Error('private-room invite external join commit must advance exactly one epoch');
    }
    const normalizedObservedMembers = normalizeObservedMembers(observedCommit.members, 'observedCommit');
    assertExternalJoinAdmissionDelta({
      activeBeforeByDevice,
      observedMembers: normalizedObservedMembers,
      userId,
      joinerDeviceId,
      label: 'private-room invite external join commit'
    });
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
      senderDeviceId: joinerDeviceId,
      recipientDeviceId: null,
      clientEventId,
      mlsMessage,
      authenticatedData: aad.encoded,
      admissionAuthorizationId: pendingAdmissionAuthorization.authorizationId,
      authenticatedDataDecoder: (value, expected) => decodeExternalJoinAuthenticatedData(
        value,
        expected,
        pendingAdmissionAuthorization
      ),
      replayPreparedContext: preparedContext,
      observedMemberDeviceIds: normalizedObservedMembers.map((member) => member.deviceId),
      updateGroup: false,
      requireActiveSender: false,
      requireTrustedSender: false,
      requireRoomAccessCheck: false,
      roomConversationForUpdate: false,
      deferDelivery: true
    });
    const nextEpoch = Number(observedCommit.acceptedEpoch);
    await syncRoomMlsMembers(trx, {
      roomId,
      mlsGroupId,
      members: normalizedObservedMembers,
      epoch: nextEpoch
    });
    const membershipMutation = await withPrivateRoomMembershipMutationInTransaction({
      trx,
      transitionId: data.transitionId,
      roomId,
      operationId: clientEventId,
      operationKind: 'room_admission_external_join',
      actorUserId: userId,
      actorDeviceId: joinerDeviceId,
      evidence: {
        eventId: Number(storedEvent.event.eventId),
        effect: 'add_member',
        expectedEpoch: epoch,
        expectedGroupSequence: groupSequence
      },
      fn: async (membershipCtx) => {
        const effect = await recordValidatedMembershipEventEffect(membershipCtx, {
          eventId: Number(storedEvent.event.eventId),
          userId,
          effect: 'add_member',
          expectedEpoch: epoch,
          expectedGroupSequence: groupSequence,
          canonicalDeltaHash: sha256Base64Url(mlsMessage),
          removedLeafIndexes: []
        });
        const insertedMember = await insertPrivateRoomMemberFromValidatedEffect(membershipCtx, {
          effectId: effect.effectId,
          eventId: Number(storedEvent.event.eventId),
          userId,
          role: 'member',
          admissionAuthorizationId: pendingAdmissionAuthorization.authorizationId
        });
        return { insertedMember };
      }
    });
    const { insertedMember } = membershipMutation;
    const observerUpdate = await trx
      .updateTable('e2ee_mls_observer_states')
      .set({
        ...observerSnapshotWriteColumns(observedCommit.observerSnapshot),
        current_epoch: nextEpoch,
        updated_sequence: groupSequence,
        updated_at: new Date()
      })
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .where('current_epoch', '=', Number(observerState.current_epoch))
      .where('updated_sequence', '=', Number(observerState.updated_sequence))
      .executeTakeFirst();
    assertSingleMutationRow(observerUpdate, 'E2EE_ROOM_MLS_ATTEMPT_STALE', 'room MLS observer state changed during private-room invite external join commit');
    const groupUpdate = await trx
      .updateTable('e2ee_conversation_groups')
      .set({
        epoch: nextEpoch,
        latest_sequence: groupSequence,
        external_join_id: crypto.randomUUID(),
        external_join_epoch: Number(observedJoinInfo.epoch),
        external_join_group_info: externalJoinGroupInfo,
        external_join_ratchet_tree: ratchetTree === null ? null : decodeBase64Url('ratchetTree', ratchetTree),
        external_join_created_by_device_id: joinerDeviceId,
        external_join_created_at: new Date(),
        updated_at: new Date()
      })
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .where('external_join_id', '=', String(currentGroup.external_join_id))
      .where('latest_sequence', '=', Number(currentGroup.latest_sequence))
      .where('epoch', '=', Number(currentGroup.epoch))
      .executeTakeFirst();
    assertSingleMutationRow(groupUpdate, 'E2EE_ROOM_MLS_ATTEMPT_STALE', 'room MLS group changed during private-room invite external join commit');
    const updatedGroup = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .$call(lockForUpdate)
      .executeTakeFirstOrThrow();
    const joinAttemptUpdate = await trx
      .updateTable('e2ee_conversation_external_join_attempts')
      .set({
        attempt_status: 'committed',
        prepared_context: toJsonColumn(SETTLED_ATTEMPT_PREPARED_CONTEXT),
        committed_event_id: Number(storedEvent.event.eventId),
        replacement_external_join_id: String(updatedGroup.external_join_id),
        committed_at: new Date(),
        updated_at: new Date()
      })
      .where('attempt_id', '=', attempt.attempt_id)
      .where('attempt_status', '=', 'prepared')
      .executeTakeFirst();
    assertSingleMutationRow(joinAttemptUpdate, 'E2EE_ROOM_MLS_ATTEMPT_STALE', 'private-room invite external join attempt changed during commit');
    const deliveryDevices = await deliveryDevicesForEvent(trx, {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId,
      eventEpoch: epoch,
      allowedTransitionalDeviceIds: [joinerDeviceId]
    });
    await insertDeliveryRowsForDevices(trx, {
      eventId: Number(storedEvent.event.eventId),
      devices: deliveryDevices,
      senderDeviceId: joinerDeviceId
    });
    storedEvent.event = await attachRoomAdmissionAuthorizationEvidenceToEvent(trx, storedEvent.event);
    storedEvent.deliveryDevices = deliveryDevices;
    storedEvent.externalJoinInfo = requireExternalJoinInfoFromGroupRow(updatedGroup);
    storedEvent.insertedMember = insertedMember;
    storedEvent.authorizationId = pendingAdmissionAuthorization.authorizationId;
    return storedEvent;
  });
  return {
    authorityTransition: stored.authorityTransition,
    roomIncarnationId: stored.authorityTransition.roomIncarnationId,
    serverAuthorityRevision: stored.authorityTransition.serverAuthorityRevision,
    expectedTransitionRevision: stored.authorityTransition.transitionRevision,
    serverProfileId: base.serverProfileId,
    authorizationId,
    roomId: stored.event.roomId,
    mlsGroupId: mlsGroupIdText,
    ratchetTree,
    event: stored.event,
    externalJoinInfo: stored.externalJoinInfo,
    member: stored.insertedMember,
    postAckFanout: encryptedRoomEventAvailableFanout(base.serverProfileId, stored),
    postAckTask: () => publishCommittedPrivateRoomMembershipDirectory(stored.event.roomId)
  };
}

export {
  ROOM_MLS_KEY_CHANGE_NOTICE_REASON,
  PREPARE_EXTERNAL_JOIN_FIELDS,
  PREPARE_PENDING_ADD_EXTERNAL_JOIN_FIELDS,
  COMMIT_EXTERNAL_JOIN_FIELDS,
  COMMIT_PENDING_ADD_EXTERNAL_JOIN_FIELDS,
  assertAttemptBytesMatch,
  markExternalJoinAttemptStale
};

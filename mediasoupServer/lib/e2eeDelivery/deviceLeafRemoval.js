import { loadRoomMlsObserverStateForCommit, observerSnapshotWriteColumns, observeRoomMlsPublicationOfAcceptedState } from './roomMlsObserverState.js';
import { sql } from 'kysely';
import { ROOM_AUTHORITY_REQUEST_FIELDS, E2EE_ROOM_MLS_STATE_ROSTER_PAGE_LIMIT } from '../../../shared/e2eeDeliveryContract.mjs';
import { runRoomAuthorityDomainTransaction } from './mlsLifecycleKernel.js';
import { listAuthorizedUserIdsForRoom, requireRoomAccess } from '../conversationAccessService.js';
import { db } from '../kyselyDb.js';
import Logger from '../Logger.js';
import { getServerProfileIdInTransaction } from '../e2eeServerProfileDb.js';
import { broadcastE2eeEventToDevice, getConnectedE2eeDeviceConnectionIds } from '../e2eeSocketEvents.js';
import {
  validateRoomConversationMlsCommit,
} from '../e2eeMlsObserver.js';
import {
  BASE_CONTRACT_FIELDS,
  createAuthenticatedData,
  decodeAuthenticatedData,
  decodeBase64Url,
  encodeBase64Url,
  fromJsonColumn,
  normalizeGroupContext,
  normalizeObservedMembers,
  normalizePreparedRoomConversationContext,
  requireBase64Url,
  requireNullableBase64Url,
  requireSafeInteger,
  requireUuid,
} from './contracts.js';
import {
  buildPreparedRoomMlsRosterContext,
  deliveryDevicesForEvent,
  encryptedRoomEventAvailableFanout,
  getActiveRoomMlsMembership,
  insertDeliveryRowsForDevices,
  isPendingRoomLeafRemovalTargetInTransaction,
  listPendingRoomSelfLeavesInTransaction,
  listRoomLeafRemovalDemandsInTransaction,
  mapGroupRow,
  requireActiveRoomMlsDevice,
  requireTrustedDevice,
  requireExternalJoinInfoFromGroupRow,
  requireRoomConversation,
  storeRoomEventInTransaction,
  syncRoomMlsMembers,
  listActiveRoomMlsLeafRowsForGroup,
  loadAcceptedRoomEventReplay
} from './mlsLifecycleKernel.js';
import { normalizeBaseContract } from './serverProfileContract.js';
import {
  afterAuthorityCommit,
  assertDeliveryPersistenceReady,
  assertSingleMutationRow,
  createCodedError,
  lockForUpdate,
} from './transactionInfra.js';
import crypto from 'crypto';

const logger = new Logger('DeviceLeafRemoval');

export function deviceRemoveRemainingRoomScope(userId, deviceId) {
  return { userId, deviceId };
}

const PREPARE_DEVICE_REMOVE_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'roomId',
  'committerDeviceId',
  'targetDeviceId',
  'clientEventId'
]);

const COMMIT_DEVICE_REMOVE_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'roomId',
  'committerDeviceId',
  'targetDeviceId',
  'mlsGroupId',
  'groupSequence',
  'epoch',
  'clientEventId',
  'mlsMessage',
  'externalJoinGroupInfo',
  'ratchetTree',
  'authenticatedData'
]);

function assertObservedRosterEqualsPriorMinusTargetDevice({ priorMembers, observedMembers, targetDeviceId, targetLeafIndex, label }) {
  const expected = new Map();
  for (const member of priorMembers) {
    if (member.deviceId === targetDeviceId) {
      if (Number(member.leafIndex) !== Number(targetLeafIndex)) {
        throw new Error(`${label} target device leaf index does not match its active leaf`);
      }
      continue;
    }
    expected.set(member.deviceId, member);
  }
  if (observedMembers.length !== expected.size) {
    throw new Error(`${label} must remove exactly the target device's active MLS leaf`);
  }
  for (const observed of observedMembers) {
    const before = expected.get(observed.deviceId);
    if (!before || before.userId !== observed.userId || Number(before.leafIndex) !== Number(observed.leafIndex)) {
      throw new Error(`${label} must not add, remove, or alter non-target MLS members`);
    }
  }
}

export async function requireDeviceRemoveTarget(trx, { userId, deviceId, roomId }) {
  if (!await isPendingRoomLeafRemovalTargetInTransaction(trx, { roomId, targetDeviceId: deviceId, committerUserId: userId })) {
    throw createCodedError('E2EE_ROOM_LEAF_REMOVAL_TARGET_INVALID', 'device remove target is not a pending room leaf removal');
  }
  return await trx
    .selectFrom('e2ee_devices')
    .select(['user_id', 'trust_state'])
    .where('device_id', '=', deviceId)
    .executeTakeFirstOrThrow();
}

export function selectLeafRemovalExecutor({ activeLeaves, pendingDeviceIds, deviceConnectionIds, authorizedUserIds, failedConnectionIds }) {
  const pending = new Set(pendingDeviceIds);
  const authorized = new Set(authorizedUserIds);
  const failed = new Set(failedConnectionIds);
  const eligible = activeLeaves
    .filter((leaf) => leaf.trustState === 'trusted' && authorized.has(leaf.userId) && !pending.has(leaf.deviceId)
      && deviceConnectionIds.has(leaf.deviceId) && deviceConnectionIds.get(leaf.deviceId).some((connectionId) => !failed.has(connectionId)))
    .sort((left, right) => left.leafIndex - right.leafIndex);
  return eligible[0] ?? null;
}

async function loadRoomLeafRemovalRequirement(roomId) {
  return await db().transaction().execute(async (trx) => {
    const pending = await listRoomLeafRemovalDemandsInTransaction(trx, { roomId });
    const pendingSelfLeaves = await listPendingRoomSelfLeavesInTransaction(trx, { roomId, limit: E2EE_ROOM_MLS_STATE_ROSTER_PAGE_LIMIT });
    if (pending.length === 0 && pendingSelfLeaves.length === 0) return null;
    const group = await trx.selectFrom('e2ee_conversation_groups').select('mls_group_id').where('room_id', '=', roomId).executeTakeFirstOrThrow();
    const leaves = await trx
      .selectFrom('e2ee_room_mls_members as member')
      .innerJoin('e2ee_devices as device', 'device.device_id', 'member.device_id')
      .select(['member.device_id as device_id', 'member.user_id as user_id', 'member.leaf_index as leaf_index', 'device.trust_state as trust_state', 'member.removal_required_reason as removal_required_reason'])
      .where('member.room_id', '=', roomId)
      .where('member.mls_group_id', '=', group.mls_group_id)
      .where('member.member_state', '=', 'active')
      .execute();
    const scope = await trx.selectFrom('e2ee_room_authority_scopes')
      .select(['server_profile_id', sql`CAST(authority_revision AS TEXT)`.as('authority_revision')])
      .where('room_id', '=', roomId).executeTakeFirst();
    const failedTurns = scope ? await trx.selectFrom('e2ee_room_authority_transitions')
      .select('executor_connection_id')
      .where('room_id', '=', roomId)
      .where('intent_kind', 'in', ['room_device_remove', 'room_drain_remove'])
      .where((eb) => eb.or([
        eb('state', 'in', ['rejected', 'expired']),
        eb.and([eb('state', '=', 'cancelled'), eb('terminal_reason', '=', 'owner_cancelled')])
      ]))
      .where(sql`CAST(server_authority_revision AS TEXT)`, '=', scope.authority_revision)
      .where('executor_connection_id', 'is not', null)
      .execute() : [];
    return {
      serverProfileId: await getServerProfileIdInTransaction(trx),
      pendingSelfLeaveCount: pendingSelfLeaves.length,
      pendingCount: pending.reduce((count, entry) => count + entry.pendingCount, 0),
      pendingDeviceIds: leaves.filter((leaf) => leaf.removal_required_reason === 'access_revoked').map((leaf) => String(leaf.device_id)),
      roomWideDemand: pendingSelfLeaves.length > 0 || pending.some((entry) => !entry.ownerOnly),
      ownerUserIds: [...new Set(pending.filter((entry) => entry.ownerOnly).map((entry) => entry.userId))].sort(),
      activeLeaves: leaves.map((leaf) => ({
        deviceId: String(leaf.device_id), userId: String(leaf.user_id), leafIndex: Number(leaf.leaf_index), trustState: String(leaf.trust_state)
      })),
      authorizedUserIds: await listAuthorizedUserIdsForRoom({ roomId, action: 'read', queryDb: trx }),
      failedConnectionIds: failedTurns.map((turn) => String(turn.executor_connection_id))
    };
  });
}

export async function publishRoomLeafRemovalRequirements({ roomIds }) {
  const results = await Promise.allSettled([...new Set(roomIds)].sort().map(async (roomId) => {
    const requirement = await loadRoomLeafRemovalRequirement(roomId);
    if (requirement === null) return;
    const deviceConnectionIds = getConnectedE2eeDeviceConnectionIds();
    const electorates = [
      ...(requirement.roomWideDemand ? [requirement.authorizedUserIds] : []),
      ...requirement.ownerUserIds.filter((userId) => requirement.authorizedUserIds.includes(userId)).map((userId) => [userId])
    ];
    const executorDeviceIds = new Set();
    for (const authorizedUserIds of electorates) {
      const executor = selectLeafRemovalExecutor({ ...requirement, authorizedUserIds, deviceConnectionIds });
      if (executor !== null) executorDeviceIds.add(executor.deviceId);
    }
    if (executorDeviceIds.size === 0) {
      logger.debug('Room leaf removal requirement has no connected executor', { roomId, pendingCount: requirement.pendingCount, pendingSelfLeaveCount: requirement.pendingSelfLeaveCount });
      return;
    }
    for (const deviceId of executorDeviceIds) {
      await broadcastE2eeEventToDevice({ deviceId, event: 'e2eeRoomLeafRemovalRequired', data: { serverProfileId: requirement.serverProfileId, roomId } });
    }
  }));
  const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
  if (failures.length > 0) {
    const error = new AggregateError(failures, 'Room leaf removal requirement publication failed');
    error.code = 'E2EE_ROOM_LEAF_REMOVAL_PUBLICATION_FAILED';
    throw error;
  }
}

export async function publishRoomLeafRemovalRequirementsForDevice({ deviceId, roomIds }) {
  const leafRooms = await db()
    .selectFrom('e2ee_room_mls_members as member')
    .innerJoin('e2ee_conversation_groups as grp', (join) => join
      .onRef('grp.room_id', '=', 'member.room_id')
      .onRef('grp.mls_group_id', '=', 'member.mls_group_id'))
    .select('member.room_id as room_id')
    .where('member.device_id', '=', deviceId)
    .where('member.member_state', '=', 'active')
    .execute();
  await publishRoomLeafRemovalRequirements({ roomIds: [...roomIds, ...leafRooms.map((row) => String(row.room_id))] });
}

export function schedulePendingRoomLeafRemovalPublication(trx, { roomIds }) {
  afterAuthorityCommit(trx, () => publishRoomLeafRemovalRequirements({ roomIds }));
}

async function listActiveLeafRoomIdsForDevice(trx, { userId, deviceId }) {
  const rows = await trx
    .selectFrom('e2ee_room_mls_members')
    .select(['room_id'])
    .where('user_id', '=', userId)
    .where('device_id', '=', deviceId)
    .where('member_state', '=', 'active')
    .execute();
  return rows.map((row) => String(row.room_id)).sort();
}

export async function prepareRoomConversationDeviceRemove({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    PREPARE_DEVICE_REMOVE_FIELDS,
    'e2eePrepareRoomConversationDeviceRemove data'
  );
  const roomId = requireUuid(data.roomId, 'roomId');
  const committerDeviceId = requireUuid(data.committerDeviceId, 'committerDeviceId');
  const targetDeviceId = requireUuid(data.targetDeviceId, 'targetDeviceId');
  const clientEventId = requireUuid(data.clientEventId, 'clientEventId');
  if (targetDeviceId === committerDeviceId) {
    throw createCodedError('E2EE_DEVICE_REMOVE_COMMITTER_IS_TARGET', 'a device cannot commit its own revocation leaf removal');
  }
  const prepared = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_device_remove', phase: 'prepare' }, async (trx) => {
    await requireRoomAccess({
      userId,
      roomId,
      action: 'read',
      surface: 'e2ee_room_device_remove_prepare',
      queryDb: trx
    });
    await requireRoomConversation(trx, { roomId, forUpdate: true });
    const targetDevice = await requireDeviceRemoveTarget(trx, { userId, deviceId: targetDeviceId, roomId });
    const group = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .$call(lockForUpdate)
      .executeTakeFirstOrThrow();
    const mlsGroupId = Buffer.from(group.mls_group_id);
    const mlsGroupIdText = encodeBase64Url(mlsGroupId);
    await requireActiveRoomMlsDevice(trx, {
      roomId,
      mlsGroupId,
      userId,
      deviceId: committerDeviceId
    });
    const activeLeaves = await listActiveRoomMlsLeafRowsForGroup(trx, {
      roomId,
      mlsGroupId,
      forUpdate: true
    });
    const targetLeaf = activeLeaves.find((member) => (
      member.deviceId === targetDeviceId && member.userId === String(targetDevice.user_id)
    )) || null;
    if (!targetLeaf) {
      throw createCodedError('E2EE_ROOM_MLS_TARGET_DEVICE_HAS_NO_ACTIVE_LEAF', 'revocation target device has no active MLS leaf in this room');
    }
    const groupSequence = Number(group.latest_sequence) + 1;
    const epoch = Number(group.epoch);
    const authenticatedData = createAuthenticatedData({
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: mlsGroupIdText,
      groupSequence,
      epoch,
      eventKind: 'mls_commit',
      senderUserId: userId,
      senderDeviceId: committerDeviceId,
      clientEventId
    });
    const preparedContext = normalizePreparedRoomConversationContext(
      await buildPreparedRoomMlsRosterContext(trx, {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: mlsGroupIdText,
        forUpdate: false
      }),
      { serverProfileId: base.serverProfileId, roomId, mlsGroupId: mlsGroupIdText }
    );
    return {
      mlsGroupId: mlsGroupIdText,
      groupSequence,
      epoch,
      group: mapGroupRow(group),
      preparedContext,
      committerDeviceId,
      targetDeviceId,
      targetLeafIndex: targetLeaf.leafIndex,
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
    roomId,
    ...prepared
  };
}

export async function commitRoomConversationDeviceRemove({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    COMMIT_DEVICE_REMOVE_FIELDS,
    'e2eeCommitRoomConversationDeviceRemove data'
  );
  const roomId = requireUuid(data.roomId, 'roomId');
  const committerDeviceId = requireUuid(data.committerDeviceId, 'committerDeviceId');
  const targetDeviceId = requireUuid(data.targetDeviceId, 'targetDeviceId');
  if (targetDeviceId === committerDeviceId) {
    throw createCodedError('E2EE_DEVICE_REMOVE_COMMITTER_IS_TARGET', 'a device cannot commit its own revocation leaf removal');
  }
  const mlsGroupIdText = requireBase64Url(data.mlsGroupId, 'mlsGroupId');
  const mlsGroupId = decodeBase64Url('mlsGroupId', mlsGroupIdText);
  const groupSequence = requireSafeInteger(data.groupSequence, 'groupSequence', { min: 1 });
  const epoch = requireSafeInteger(data.epoch, 'epoch');
  const clientEventId = requireUuid(data.clientEventId, 'clientEventId');
  const mlsMessage = decodeBase64Url('mlsMessage', data.mlsMessage);
  const externalJoinGroupInfo = decodeBase64Url('externalJoinGroupInfo', data.externalJoinGroupInfo);
  const ratchetTree = requireNullableBase64Url(data.ratchetTree, 'ratchetTree');
  const aad = decodeAuthenticatedData(data.authenticatedData, {
    serverProfileId: base.serverProfileId,
    roomId,
    mlsGroupId: mlsGroupIdText,
    groupSequence,
    epoch,
    eventKind: 'mls_commit',
    senderUserId: userId,
    senderDeviceId: committerDeviceId,
    clientEventId
  });
  const stored = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_device_remove', phase: 'commit' }, async (trx) => {
    await requireRoomAccess({
      userId,
      roomId,
      action: 'read',
      surface: 'e2ee_room_device_remove_commit',
      queryDb: trx
    });
    await requireRoomConversation(trx, { roomId, forUpdate: true });
    await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: committerDeviceId,
      purpose: 'room device remove commit'
    });
    const replay = await loadAcceptedRoomEventReplay(trx, {
      roomId,
      mlsGroupId,
      senderDeviceId: committerDeviceId,
      clientEventId,
      eventKind: 'mls_commit',
      groupSequence,
      epoch,
      mlsMessage,
      authenticatedDataBytes: aad.bytes
    });
    if (replay) { throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room operation already has a domain record'); }
    const targetDevice = await requireDeviceRemoveTarget(trx, { userId, deviceId: targetDeviceId, roomId });
    const currentGroup = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .$call(lockForUpdate)
      .executeTakeFirstOrThrow();
    if (Number(currentGroup.latest_sequence) + 1 !== groupSequence || Number(currentGroup.epoch) !== epoch) {
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', 'device remove sequence is stale');
    }
    await requireActiveRoomMlsDevice(trx, {
      roomId,
      mlsGroupId,
      userId,
      deviceId: committerDeviceId
    });
    const activeBefore = await listActiveRoomMlsLeafRowsForGroup(trx, {
      roomId,
      mlsGroupId,
      forUpdate: true
    });
    const targetLeaf = activeBefore.find((member) => (
      member.deviceId === targetDeviceId && member.userId === String(targetDevice.user_id)
    )) || null;
    if (!targetLeaf) {
      throw createCodedError('E2EE_ROOM_MLS_TARGET_DEVICE_HAS_NO_ACTIVE_LEAF', 'revocation target device has no active MLS leaf in this room');
    }
    const observerState = await loadRoomMlsObserverStateForCommit(trx, { serverProfileId: base.serverProfileId, roomId, mlsGroupId, mlsGroupIdText });
    const groupContext = normalizeGroupContext(
      fromJsonColumn(observerState.group_context, 'e2ee_mls_observer_states.group_context'),
      { serverProfileId: base.serverProfileId, roomId, mlsGroupId: mlsGroupIdText },
      'deviceRemoveCommit.groupContext'
    );
    const preparedContext = normalizePreparedRoomConversationContext(
      await buildPreparedRoomMlsRosterContext(trx, {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: mlsGroupIdText,
        forUpdate: false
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
      throw new Error('device remove commit must be signed by an active committer device');
    }
    if (observedCommit.authenticatedData !== aad.encoded || observedCommit.acceptedEpoch !== epoch + 1) {
      throw new Error('device remove commit authenticated data or epoch does not match');
    }
    if (observedCommit.proposalRefsApplied.length !== 0) {
      throw new Error('device remove commit must not apply cached by-ref proposals');
    }
    if (
      observedCommit.appliedProposalTypes.length !== 1 ||
      observedCommit.appliedProposalTypes[0] !== 'remove'
    ) {
      throw new Error('device remove commit must apply exactly the target-device remove proposal');
    }
    const committerMembership = await getActiveRoomMlsMembership(trx, {
      roomId,
      deviceId: committerDeviceId
    });
    if (!committerMembership || Number(committerMembership.leaf_index) !== Number(observedCommit.committerLeafIndex)) {
      throw new Error('device remove commit signer is not the committer device leaf');
    }
    const observedMembers = normalizeObservedMembers(observedCommit.members, 'deviceRemoveCommit');
    assertObservedRosterEqualsPriorMinusTargetDevice({
      priorMembers: activeBefore,
      observedMembers,
      targetDeviceId,
      targetLeafIndex: targetLeaf.leafIndex,
      label: 'device remove commit'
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
      senderDeviceId: committerDeviceId,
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
    await trx
      .insertInto('e2ee_device_remove_event_effects')
      .values({
        event_id: Number(storedEvent.event.eventId),
        room_id: roomId,
        target_device_id: targetDeviceId,
        created_at: new Date()
      })
      .executeTakeFirstOrThrow();
    const nextEpoch = Number(observedCommit.acceptedEpoch);
    await syncRoomMlsMembers(trx, {
      roomId,
      mlsGroupId,
      members: observedMembers,
      epoch: nextEpoch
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
    assertSingleMutationRow(observerUpdate, 'E2EE_ROOM_MLS_ATTEMPT_STALE', 'room MLS observer state changed during device remove commit');
    const groupUpdate = await trx
      .updateTable('e2ee_conversation_groups')
      .set({
        epoch: nextEpoch,
        latest_sequence: groupSequence,
        external_join_id: crypto.randomUUID(),
        external_join_epoch: Number(observedJoinInfo.epoch),
        external_join_group_info: externalJoinGroupInfo,
        external_join_ratchet_tree: ratchetTree === null ? null : decodeBase64Url('ratchetTree', ratchetTree),
        external_join_created_by_device_id: committerDeviceId,
        external_join_created_at: new Date(),
        updated_at: new Date()
      })
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .where('latest_sequence', '=', Number(currentGroup.latest_sequence))
      .where('epoch', '=', Number(currentGroup.epoch))
      .executeTakeFirst();
    assertSingleMutationRow(groupUpdate, 'E2EE_ROOM_MLS_ATTEMPT_STALE', 'room MLS group changed during device remove commit');
    const updatedGroup = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .executeTakeFirstOrThrow();
    const deliveryDevices = await deliveryDevicesForEvent(trx, {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId,
      eventEpoch: epoch
    });
    await insertDeliveryRowsForDevices(trx, {
      eventId: Number(storedEvent.event.eventId),
      devices: deliveryDevices,
      senderDeviceId: committerDeviceId
    });
    storedEvent.deliveryDevices = deliveryDevices;
    storedEvent.externalJoinInfo = requireExternalJoinInfoFromGroupRow(updatedGroup);
    storedEvent.remainingRevocationRoomIds = await listActiveLeafRoomIdsForDevice(
      trx,
      deviceRemoveRemainingRoomScope(userId, targetDeviceId)
    );
    return storedEvent;
  });
  return {
    authorityTransition: stored.authorityTransition,
    roomIncarnationId: stored.authorityTransition.roomIncarnationId,
    serverAuthorityRevision: stored.authorityTransition.serverAuthorityRevision,
    expectedTransitionRevision: stored.authorityTransition.transitionRevision,
    serverProfileId: base.serverProfileId,
    roomId,
    committerDeviceId,
    targetDeviceId,
    mlsGroupId: mlsGroupIdText,
    event: stored.event,
    externalJoinInfo: stored.externalJoinInfo,
    remainingRevocationRoomIds: stored.remainingRevocationRoomIds,
    postAckFanout: encryptedRoomEventAvailableFanout(base.serverProfileId, stored)
  };
}

export {
  loadRoomLeafRemovalRequirement,
  PREPARE_DEVICE_REMOVE_FIELDS,
  COMMIT_DEVICE_REMOVE_FIELDS,
  assertObservedRosterEqualsPriorMinusTargetDevice,
  listActiveLeafRoomIdsForDevice
};

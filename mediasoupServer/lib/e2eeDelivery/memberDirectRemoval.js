import { loadRoomMlsObserverStateForCommit, observerSnapshotWriteColumns, observeRoomMlsPublicationOfAcceptedState } from './roomMlsObserverState.js';
import { publishCommittedPrivateRoomMembershipDirectory } from '../privateRoomMembership/directoryPublication.js';
import { ROOM_AUTHORITY_REQUEST_FIELDS, ROOM_MLS_MEMBERSHIP_REQUIRED_CODE } from '../../../shared/e2eeDeliveryContract.mjs';
import { runRoomAuthorityDomainTransaction } from './mlsLifecycleKernel.js';
import { requireRoomAccess } from '../conversationAccessService.js';
import { captureRoomSecurityMutationInTransaction } from '../e2eeRoomAuthorityTransitions.js';
import {
  validateRoomConversationMlsCommit,
} from '../e2eeMlsObserver.js';
import { withOperationProtectedTableScope } from '../kyselyDb.js';
import {
  deletePrivateRoomMemberFromValidatedEffect,
  recordValidatedMembershipEventEffect
} from '../privateRoomMembership/membershipEffects.js';
import {
  withPrivateRoomMembershipMutationInTransaction
} from '../privateRoomMembership/mutationKernel.js';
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
  requireString,
  requireUuid,
  sha256Base64Url
} from './contracts.js';
import {
  buildPreparedRoomMlsRosterContext,
  deliveryDevicesForEvent,
  encryptedRoomEventAvailableFanout,
  getActiveRoomMlsMembership,
  insertDeliveryRowsForDevices,
  mapGroupRow,
  requireActiveRoomMlsDevice,
  requireExternalJoinInfoFromGroupRow,
  requireRoomConversation,
  requireTrustedDevice,
  storeRoomEventInTransaction,
  syncRoomMlsMembers,
  assertObservedRosterEqualsPriorMinusTarget,
  listActiveRoomMlsLeafRowsForGroup,
  loadAcceptedRoomEventReplay
} from './mlsLifecycleKernel.js';
import { normalizeBaseContract } from './serverProfileContract.js';
import {
  assertDeliveryPersistenceReady,
  assertSingleMutationRow,
  createCodedError,
  lockForUpdate,
} from './transactionInfra.js';
import crypto from 'crypto';


const PREPARE_MEMBER_REMOVE_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'roomId',
  'ownerDeviceId',
  'targetUserId',
  'clientEventId'
]);

const COMMIT_MEMBER_REMOVE_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'roomId',
  'ownerDeviceId',
  'targetUserId',
  'mlsGroupId',
  'groupSequence',
  'epoch',
  'clientEventId',
  'mlsMessage',
  'externalJoinGroupInfo',
  'ratchetTree',
  'authenticatedData'
]);

async function requireRemovablePrivateRoomMembershipForOwnerRemove(trx, {
  roomId,
  targetUserId
}) {
  const member = await withOperationProtectedTableScope({
    reason: 'e2eeDeliveryDb.requireRemovablePrivateRoomMembershipForOwnerRemove.member',
    tables: ['private_room_members'],
    actions: ['select']
  }, () => trx
    .selectFrom('private_room_members')
    .select([
      'role',
      'membership_event_id',
      'membership_generation',
      'membership_lifecycle_state',
      'membership_authority_operation_id',
      'owner_role_epoch'
    ])
    .where('room_id', '=', roomId)
    .where('user_id', '=', targetUserId)
    .$call(lockForUpdate)
    .executeTakeFirst());
  if (!member) {
    throw createCodedError('PRIVATE_ROOM_MEMBER_NOT_FOUND', 'remove target is not a private room member');
  }
  if (String(member.role) === 'owner') {
    throw createCodedError('PRIVATE_ROOM_OWNER_REMOVE_REQUIRES_TRANSFER', 'owner direct remove cannot remove the owner role');
  }

  const lifecycleState = String(member.membership_lifecycle_state);
  const membershipGeneration = Number(member.membership_generation);
  if (lifecycleState === 'active') {
    return {
      roomId,
      userId: targetUserId,
      role: String(member.role),
      membershipEventId: Number(member.membership_event_id),
      membershipGeneration,
      lifecycleState,
      membershipAuthorityOperationId: String(member.membership_authority_operation_id),
      ownerRoleEpoch: Number(member.owner_role_epoch)
    };
  }
  if (lifecycleState === 'pending_leave') {
    throw createCodedError('PRIVATE_ROOM_PENDING_LEAVE_DRAIN_REQUIRED', 'pending-leave member is removed by the automatic drain');
  }
  throw createCodedError('PRIVATE_ROOM_MEMBER_NOT_FOUND', 'remove target is not an active private room member');
}

export async function prepareRoomConversationMemberRemove({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    PREPARE_MEMBER_REMOVE_FIELDS,
    'e2eePrepareRoomConversationMemberRemove data'
  );
  const roomId = requireUuid(data.roomId, 'roomId');
  const ownerDeviceId = requireUuid(data.ownerDeviceId, 'ownerDeviceId');
  const targetUserId = requireString(data.targetUserId, 'targetUserId');
  const clientEventId = requireUuid(data.clientEventId, 'clientEventId');
  if (targetUserId === userId) {
    throw createCodedError('PRIVATE_ROOM_SELF_REMOVE_REQUIRES_LEAVE', 'owner direct remove cannot target the owner user');
  }
  const prepared = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_member_remove', phase: 'prepare' }, async (trx) => {
    await requireRoomAccess({
      userId,
      roomId,
      action: 'manage_private_members',
      surface: 'e2ee_room_member_remove_prepare',
      queryDb: trx
    });
    await requireRoomConversation(trx, { roomId, forUpdate: true });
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
      deviceId: ownerDeviceId
    });
    const _targetMembership = await requireRemovablePrivateRoomMembershipForOwnerRemove(trx, {
      roomId,
      targetUserId
    });
    const activeLeaves = await listActiveRoomMlsLeafRowsForGroup(trx, {
      roomId,
      mlsGroupId,
      forUpdate: true
    });
    const targetLeaves = activeLeaves.filter((member) => member.userId === targetUserId);
    if (targetLeaves.length === 0) {
      throw createCodedError('PRIVATE_ROOM_TARGET_HAS_NO_ACTIVE_MLS_LEAVES', 'remove target has no active MLS leaves');
    }
    const ownerLeaf = activeLeaves.find((member) => member.deviceId === ownerDeviceId && member.userId === userId);
    if (!ownerLeaf) {
      throw createCodedError(ROOM_MLS_MEMBERSHIP_REQUIRED_CODE, 'owner device is not an active room MLS member');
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
      senderDeviceId: ownerDeviceId,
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
      ownerDeviceId,
      targetUserId,
      targetLeafIndexes: targetLeaves.map((member) => member.leafIndex).sort((left, right) => left - right),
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

export async function commitRoomConversationMemberRemove({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    COMMIT_MEMBER_REMOVE_FIELDS,
    'e2eeCommitRoomConversationMemberRemove data'
  );
  const roomId = requireUuid(data.roomId, 'roomId');
  const ownerDeviceId = requireUuid(data.ownerDeviceId, 'ownerDeviceId');
  const targetUserId = requireString(data.targetUserId, 'targetUserId');
  if (targetUserId === userId) {
    throw createCodedError('PRIVATE_ROOM_SELF_REMOVE_REQUIRES_LEAVE', 'owner direct remove cannot target the owner user');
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
    senderDeviceId: ownerDeviceId,
    clientEventId
  });
  const stored = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_member_remove', phase: 'commit' }, async (trx) => {
    await requireRoomAccess({
      userId,
      roomId,
      action: 'manage_private_members',
      surface: 'e2ee_room_member_remove_commit',
      queryDb: trx
    });
    await requireRoomConversation(trx, { roomId, forUpdate: true });
    // Verify device ownership and trust before serving a stored membership event.
    await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: ownerDeviceId,
      purpose: 'room member remove commit'
    });
    const replay = await loadAcceptedRoomEventReplay(trx, {
      roomId,
      mlsGroupId,
      senderDeviceId: ownerDeviceId,
      clientEventId,
      eventKind: 'mls_commit',
      groupSequence,
      epoch,
      mlsMessage,
      authenticatedDataBytes: aad.bytes
    });
    if (replay) { throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room operation already has a domain record'); }
    const currentGroup = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .$call(lockForUpdate)
      .executeTakeFirstOrThrow();
    if (Number(currentGroup.latest_sequence) + 1 !== groupSequence || Number(currentGroup.epoch) !== epoch) {
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', 'member remove sequence is stale');
    }
    await requireActiveRoomMlsDevice(trx, {
      roomId,
      mlsGroupId,
      userId,
      deviceId: ownerDeviceId
    });
    const _targetMembership = await requireRemovablePrivateRoomMembershipForOwnerRemove(trx, {
      roomId,
      targetUserId
    });
    const activeBefore = await listActiveRoomMlsLeafRowsForGroup(trx, {
      roomId,
      mlsGroupId,
      forUpdate: true
    });
    const targetLeaves = activeBefore.filter((member) => member.userId === targetUserId);
    if (targetLeaves.length === 0) {
      throw createCodedError('PRIVATE_ROOM_TARGET_HAS_NO_ACTIVE_MLS_LEAVES', 'remove target has no active MLS leaves');
    }
    const removedLeafIndexes = targetLeaves.map((member) => member.leafIndex).sort((left, right) => left - right);
    const observerState = await loadRoomMlsObserverStateForCommit(trx, { serverProfileId: base.serverProfileId, roomId, mlsGroupId, mlsGroupIdText });
    const groupContext = normalizeGroupContext(
      fromJsonColumn(observerState.group_context, 'e2ee_mls_observer_states.group_context'),
      { serverProfileId: base.serverProfileId, roomId, mlsGroupId: mlsGroupIdText },
      'memberRemoveCommit.groupContext'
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
      throw new Error('member remove commit must be signed by an active owner device');
    }
    if (observedCommit.authenticatedData !== aad.encoded || observedCommit.acceptedEpoch !== epoch + 1) {
      throw new Error('member remove commit authenticated data or epoch does not match');
    }
    if (observedCommit.proposalRefsApplied.length !== 0) {
      throw new Error('member remove commit must not apply cached by-ref proposals');
    }
    if (
      observedCommit.appliedProposalTypes.length !== removedLeafIndexes.length ||
      observedCommit.appliedProposalTypes.some((proposalType) => proposalType !== 'remove')
    ) {
      throw new Error('member remove commit must apply exactly the target-user remove proposals');
    }
    const ownerMembership = await getActiveRoomMlsMembership(trx, {
      roomId,
      deviceId: ownerDeviceId
    });
    if (!ownerMembership || Number(ownerMembership.leaf_index) !== Number(observedCommit.committerLeafIndex)) {
      throw new Error('member remove commit signer is not the owner device leaf');
    }
    const observedMembers = normalizeObservedMembers(observedCommit.members, 'memberRemoveCommit');
    assertObservedRosterEqualsPriorMinusTarget({
      priorMembers: activeBefore,
      observedMembers,
      targetUserId,
      removedLeafIndexes,
      label: 'member remove commit'
    });
    const observedJoinInfo = observeRoomMlsPublicationOfAcceptedState({
      groupInfo: data.externalJoinGroupInfo,
      ratchetTree,
      groupContext,
      identityAuthority: preparedContext.identityAuthority,
      acceptedObserverSnapshot: observedCommit.observerSnapshot
    });
    await captureRoomSecurityMutationInTransaction(trx, { roomIds: [roomId], transitionId: data.transitionId });
    const storedEvent = await storeRoomEventInTransaction(trx, {
      base,
      userId,
      roomId,
      mlsGroupId,
      groupSequence,
      epoch,
      eventKind: 'mls_commit',
      visibleEventType: null,
      senderDeviceId: ownerDeviceId,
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
      epoch: nextEpoch
    });
    const membershipMutation = await withPrivateRoomMembershipMutationInTransaction({
      trx,
      transitionId: data.transitionId,
      roomId,
      operationId: clientEventId,
      operationKind: 'remove_member',
      actorUserId: userId,
      actorDeviceId: ownerDeviceId,
      evidence: {
        eventId: Number(storedEvent.event.eventId),
        effect: 'remove_member',
        targetUserId,
        expectedEpoch: epoch,
        expectedGroupSequence: groupSequence
      },
      fn: async (membershipCtx) => {
        const effect = await recordValidatedMembershipEventEffect(membershipCtx, {
          eventId: Number(storedEvent.event.eventId),
          userId: targetUserId,
          effect: 'remove_member',
          expectedEpoch: epoch,
          expectedGroupSequence: groupSequence,
          canonicalDeltaHash: sha256Base64Url(mlsMessage),
          removedLeafIndexes
        });
        const removedMember = await deletePrivateRoomMemberFromValidatedEffect(membershipCtx, {
          effectId: effect.effectId,
          eventId: Number(storedEvent.event.eventId),
          userId: targetUserId
        });
        return { removedMember };
      }
    });
    const { removedMember } = membershipMutation;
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
    assertSingleMutationRow(observerUpdate, 'E2EE_ROOM_MLS_ATTEMPT_STALE', 'room MLS observer state changed during member remove commit');
    const groupUpdate = await trx
      .updateTable('e2ee_conversation_groups')
      .set({
        epoch: nextEpoch,
        latest_sequence: groupSequence,
        external_join_id: crypto.randomUUID(),
        external_join_epoch: Number(observedJoinInfo.epoch),
        external_join_group_info: externalJoinGroupInfo,
        external_join_ratchet_tree: ratchetTree === null ? null : decodeBase64Url('ratchetTree', ratchetTree),
        external_join_created_by_device_id: ownerDeviceId,
        external_join_created_at: new Date(),
        updated_at: new Date()
      })
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .where('latest_sequence', '=', Number(currentGroup.latest_sequence))
      .where('epoch', '=', Number(currentGroup.epoch))
      .executeTakeFirst();
    assertSingleMutationRow(groupUpdate, 'E2EE_ROOM_MLS_ATTEMPT_STALE', 'room MLS group changed during member remove commit');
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
      senderDeviceId: ownerDeviceId
    });
    storedEvent.deliveryDevices = deliveryDevices;
    storedEvent.externalJoinInfo = requireExternalJoinInfoFromGroupRow(updatedGroup);
    storedEvent.removedMember = removedMember;
    return storedEvent;
  });
  return {
    authorityTransition: stored.authorityTransition,
    roomIncarnationId: stored.authorityTransition.roomIncarnationId,
    serverAuthorityRevision: stored.authorityTransition.serverAuthorityRevision,
    expectedTransitionRevision: stored.authorityTransition.transitionRevision,
    serverProfileId: base.serverProfileId,
    roomId,
    ownerDeviceId,
    targetUserId,
    mlsGroupId: mlsGroupIdText,
    event: stored.event,
    externalJoinInfo: stored.externalJoinInfo,
    removedMember: stored.removedMember,
    postAckFanout: encryptedRoomEventAvailableFanout(base.serverProfileId, stored),
    postAckTask: () => publishCommittedPrivateRoomMembershipDirectory(stored.event.roomId)
  };
}

export {
  PREPARE_MEMBER_REMOVE_FIELDS,
  COMMIT_MEMBER_REMOVE_FIELDS,
  requireRemovablePrivateRoomMembershipForOwnerRemove
};

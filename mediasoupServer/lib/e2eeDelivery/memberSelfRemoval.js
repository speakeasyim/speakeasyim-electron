import { schedulePendingRoomLeafRemovalPublication } from './deviceLeafRemoval.js';
import { loadRoomMlsObserverStateForCommit, observerSnapshotWriteColumns, observeRoomMlsPublicationOfAcceptedState } from './roomMlsObserverState.js';
import { publishCommittedPrivateRoomMembershipDirectory } from '../privateRoomMembership/directoryPublication.js';
import { ROOM_AUTHORITY_REQUEST_FIELDS } from '../../../shared/e2eeDeliveryContract.mjs';
import { runRoomAuthorityDomainTransaction } from './mlsLifecycleKernel.js';
import { requireRoomAccess } from '../conversationAccessService.js';
import { captureRoomSecurityMutationInTransaction } from '../e2eeRoomAuthorityTransitions.js';
import {
  validateRoomConversationMlsCommit,
  validateRoomConversationMlsProposal
} from '../e2eeMlsObserver.js';
import { withOperationProtectedTableScope } from '../kyselyDb.js';
import {
  deletePrivateRoomMemberFromValidatedEffect,
  getActivePrivateRoomMembership,
  markPrivateRoomMemberPendingLeave,
  recordValidatedMembershipEventEffect
} from '../privateRoomMembership/membershipEffects.js';
import {
  withPrivateRoomMembershipMutationInTransaction
} from '../privateRoomMembership/mutationKernel.js';
import {
  assertExactObject,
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


const PREPARE_SELF_REMOVE_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'roomId',
  'leaverDeviceId',
  'clientEventId'
]);

const SELF_REMOVE_PROPOSAL_FIELDS = Object.freeze([
  'mlsMessage',
  'authenticatedData'
]);

const UPLOAD_SELF_REMOVE_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'roomId',
  'leaverDeviceId',
  'mlsGroupId',
  'groupSequence',
  'epoch',
  'clientEventId',
  'proposals'
]);

const PREPARE_SELF_REMOVE_DRAIN_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'roomId',
  'committerDeviceId',
  'pendingSelfRemoveIds',
  'clientEventId'
]);

const COMMIT_SELF_REMOVE_DRAIN_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'roomId',
  'committerDeviceId',
  'pendingSelfRemoveIds',
  'mlsGroupId',
  'groupSequence',
  'epoch',
  'clientEventId',
  'mlsMessage',
  'externalJoinGroupInfo',
  'ratchetTree',
  'authenticatedData'
]);

async function findViableSelfRemoveCommitter(trx, { roomId, mlsGroupId, leaverUserId }) {
  const row = await withOperationProtectedTableScope({
    reason: 'e2eeDeliveryDb.findViableSelfRemoveCommitter',
    tables: ['private_room_members'],
    actions: ['select']
  }, () => trx
    .selectFrom('private_room_members as prm')
    .innerJoin('e2ee_room_mls_members as mls', (join) => join
      .onRef('mls.room_id', '=', 'prm.room_id')
      .onRef('mls.user_id', '=', 'prm.user_id'))
    .innerJoin('e2ee_devices as device', 'device.device_id', 'mls.device_id')
    .innerJoin('user_profiles as profile', 'profile.user_id', 'prm.user_id')
    .select(['prm.user_id as user_id', 'mls.device_id as device_id'])
    .where('prm.room_id', '=', roomId)
    .where('prm.user_id', '!=', leaverUserId)
    .where('prm.membership_lifecycle_state', '=', 'active')
    .where('mls.mls_group_id', '=', mlsGroupId)
    .where('mls.member_state', '=', 'active')
    .where('mls.leaf_index', 'is not', null)
    .where('device.trust_state', '=', 'trusted')
    .where('profile.status', '=', 'ACTIVE')
    .where(({ not, exists, selectFrom }) => not(exists(
      selectFrom('account_deletion_jobs as deletion')
        .select('deletion.job_id')
        .whereRef('deletion.user_id', '=', 'prm.user_id')
        .where('deletion.state', '=', 'pending')
    )))
    .orderBy('prm.user_id', 'asc')
    .orderBy('mls.device_id', 'asc')
    .executeTakeFirst());
  if (!row) {
    throw createCodedError('PRIVATE_ROOM_SELF_LEAVE_REQUIRES_VIABLE_COMMITTER', 'self-leave requires another trusted active MLS member to commit the removal');
  }
  return {
    userId: requireString(row.user_id, 'viableSelfRemoveCommitter.userId'),
    deviceId: requireUuid(row.device_id, 'viableSelfRemoveCommitter.deviceId')
  };
}


function normalizeSelfRemoveProposalUploads(value) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('self-remove proposals must be a non-empty array');
  }
  return value.map((proposal, index) => {
    assertExactObject(proposal, SELF_REMOVE_PROPOSAL_FIELDS, `selfRemove.proposals[${index}]`);
    return {
      mlsMessage: requireBase64Url(proposal.mlsMessage, `selfRemove.proposals[${index}].mlsMessage`),
      authenticatedData: requireBase64Url(proposal.authenticatedData, `selfRemove.proposals[${index}].authenticatedData`)
    };
  });
}

function normalizePendingSelfRemoveIds(value) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('pendingSelfRemoveIds must be a non-empty array');
  }
  const ids = value.map((entry, index) => requireString(entry, `pendingSelfRemoveIds[${index}]`));
  if (new Set(ids).size !== ids.length) {
    throw new Error('pendingSelfRemoveIds must be unique');
  }
  return ids;
}

function assertActiveLeavesCoveredBySelfRemove({ pendingRows, targetLeaves }) {
  if (targetLeaves.length === 0) {
    throw createCodedError('PRIVATE_ROOM_SELF_LEAVE_NO_ACTIVE_MLS_LEAVES', 'self-remove drain requires the leaver to hold active MLS leaves');
  }
  return targetLeaves.map((leaf) => {
    const row = pendingRows.find((candidate) => String(candidate.removed_device_id) === leaf.deviceId
      && Number(candidate.removed_leaf_index) === Number(leaf.leafIndex));
    if (!row) throw createCodedError('PRIVATE_ROOM_SELF_REMOVE_LEAF_SET_CHANGED', 'an active leaf of the leaver has no matching self-remove row');
    return row;
  });
}

export async function prepareRoomConversationMemberSelfRemove({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    PREPARE_SELF_REMOVE_FIELDS,
    'e2eePrepareRoomConversationMemberSelfRemove data'
  );
  const roomId = requireUuid(data.roomId, 'roomId');
  const leaverDeviceId = requireUuid(data.leaverDeviceId, 'leaverDeviceId');
  const clientEventId = requireUuid(data.clientEventId, 'clientEventId');
  const prepared = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_self_remove', phase: 'prepare' }, async (trx) => {
    await requireRoomAccess({
      userId,
      roomId,
      action: 'read',
      surface: 'e2ee_room_member_self_remove_prepare',
      queryDb: trx
    });
    await requireRoomConversation(trx, { roomId, forUpdate: true });
    const membership = await getActivePrivateRoomMembership({ queryDb: trx, roomId, userId });
    if (!membership) {
      throw createCodedError('PRIVATE_ROOM_MEMBER_NOT_FOUND', 'self-leave requires an active private room membership');
    }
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
      deviceId: leaverDeviceId
    });
    const activeLeaves = await listActiveRoomMlsLeafRowsForGroup(trx, {
      roomId,
      mlsGroupId,
      forUpdate: true
    });
    const targetLeaves = activeLeaves.filter((member) => member.userId === userId);
    if (targetLeaves.length === 0) {
      throw createCodedError('PRIVATE_ROOM_SELF_LEAVE_NO_ACTIVE_MLS_LEAVES', 'self-leave requires active MLS leaves');
    }
    if (membership.role === 'owner') {
      throw createCodedError(
        'PRIVATE_ROOM_OWNER_SELF_LEAVE_REQUIRES_SIGNED_TRANSITION',
        'owner self-leave requires completing an owner_role_transition before self removal'
      );
    }
    const ownerSelfLeave = false;
    const ownerTransfer = null;
    const viableCommitter = await findViableSelfRemoveCommitter(trx, {
      roomId,
      mlsGroupId,
      leaverUserId: userId
    });
    const groupSequence = Number(group.latest_sequence) + 1;
    const epoch = Number(group.epoch);
    const authenticatedData = createAuthenticatedData({
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: mlsGroupIdText,
      groupSequence,
      epoch,
      eventKind: 'mls_self_remove_proposal',
      senderUserId: userId,
      senderDeviceId: leaverDeviceId,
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
      roomId,
      mlsGroupId: mlsGroupIdText,
      groupSequence,
      epoch,
      group: mapGroupRow(group),
      preparedContext,
      leaverDeviceId,
      targetLeafIndexes: targetLeaves.map((member) => member.leafIndex).sort((left, right) => left - right),
      viableCommitter,
      ownerSelfLeave,
      ownerTransfer: ownerTransfer
        ? {
          successorUserId: ownerTransfer.userId,
          successorDeviceId: ownerTransfer.deviceId
        }
        : null,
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
    ...prepared
  };
}

export async function uploadRoomConversationMemberSelfRemove({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    UPLOAD_SELF_REMOVE_FIELDS,
    'e2eeUploadRoomConversationMemberSelfRemove data'
  );
  const roomId = requireUuid(data.roomId, 'roomId');
  const leaverDeviceId = requireUuid(data.leaverDeviceId, 'leaverDeviceId');
  const mlsGroupIdText = requireBase64Url(data.mlsGroupId, 'mlsGroupId');
  const mlsGroupId = decodeBase64Url('mlsGroupId', mlsGroupIdText);
  const groupSequence = requireSafeInteger(data.groupSequence, 'groupSequence', { min: 1 });
  const epoch = requireSafeInteger(data.epoch, 'epoch');
  const clientEventId = requireUuid(data.clientEventId, 'clientEventId');
  const proposals = normalizeSelfRemoveProposalUploads(data.proposals);
  const stored = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_self_remove', phase: 'commit' }, async (trx) => {
    // Verify device ownership and trust before serving a stored membership event.
    await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: leaverDeviceId,
      purpose: 'room member self-remove upload'
    });
    const replayRows = await withOperationProtectedTableScope({
      reason: 'e2eeDeliveryDb.uploadRoomConversationMemberSelfRemove.replay',
      tables: ['private_room_pending_self_removes'],
      actions: ['select']
    }, () => trx
      .selectFrom('private_room_pending_self_removes')
      .select([
        'pending_self_remove_id',
        'proposal_ref',
        'removed_leaf_index',
        'removed_device_id',
        'membership_generation',
        'viable_committer_user_id',
        'viable_committer_device_id',
        'status'
      ])
      .where('room_id', '=', roomId)
      .where('user_id', '=', userId)
      .where('client_event_id', '=', clientEventId)
      .orderBy('removed_leaf_index', 'asc')
      .execute());
    if (replayRows.length > 0) { throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room operation already has a domain record'); }

    await requireRoomAccess({
      userId,
      roomId,
      action: 'read',
      surface: 'e2ee_room_member_self_remove_upload',
      queryDb: trx
    });
    await requireRoomConversation(trx, { roomId, forUpdate: true });
    const membership = await getActivePrivateRoomMembership({ queryDb: trx, roomId, userId });
    if (!membership) {
      throw createCodedError('PRIVATE_ROOM_MEMBER_NOT_FOUND', 'self-leave requires an active private room membership');
    }
    const currentGroup = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .$call(lockForUpdate)
      .executeTakeFirstOrThrow();
    if (Number(currentGroup.latest_sequence) + 1 !== groupSequence || Number(currentGroup.epoch) !== epoch) {
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', 'self-remove proposal sequence is stale');
    }
    await requireActiveRoomMlsDevice(trx, {
      roomId,
      mlsGroupId,
      userId,
      deviceId: leaverDeviceId
    });
    const activeBefore = await listActiveRoomMlsLeafRowsForGroup(trx, {
      roomId,
      mlsGroupId,
      forUpdate: true
    });
    const targetLeaves = activeBefore.filter((member) => member.userId === userId);
    if (targetLeaves.length === 0) {
      throw createCodedError('PRIVATE_ROOM_SELF_LEAVE_NO_ACTIVE_MLS_LEAVES', 'self-leave requires active MLS leaves');
    }
    if (proposals.length !== targetLeaves.length) {
      throw createCodedError('PRIVATE_ROOM_SELF_LEAVE_INCOMPLETE_PROPOSALS', 'self-leave must upload one remove proposal for each active leaver leaf');
    }
    const targetLeafSet = new Set(targetLeaves.map((member) => Number(member.leafIndex)));
    if (membership.role === 'owner') {
      throw createCodedError(
        'PRIVATE_ROOM_OWNER_SELF_LEAVE_REQUIRES_SIGNED_TRANSITION',
        'owner self-leave requires completing an owner_role_transition before self removal'
      );
    }
    const ownerSelfLeave = false;
    const ownerTransfer = null;
    const viableCommitter = await findViableSelfRemoveCommitter(trx, {
      roomId,
      mlsGroupId,
      leaverUserId: userId
    });
    const observerState = await loadRoomMlsObserverStateForCommit(trx, { serverProfileId: base.serverProfileId, roomId, mlsGroupId, mlsGroupIdText });
    const groupContext = normalizeGroupContext(
      fromJsonColumn(observerState.group_context, 'e2ee_mls_observer_states.group_context'),
      { serverProfileId: base.serverProfileId, roomId, mlsGroupId: mlsGroupIdText },
      'selfRemoveProposal.groupContext'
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
    const observed = [];
    const seenRefs = new Set();
    const seenRemovedLeaves = new Set();
    for (const proposal of proposals) {
      const aad = decodeAuthenticatedData(proposal.authenticatedData, {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: mlsGroupIdText,
        groupSequence,
        epoch,
        eventKind: 'mls_self_remove_proposal',
        senderUserId: userId,
        senderDeviceId: leaverDeviceId,
        clientEventId
      });
      const proposalObservation = validateRoomConversationMlsProposal({
        observerSnapshot: encodeBase64Url(observerState.external_snapshot),
        groupContext,
        identityAuthority: preparedContext.identityAuthority,
        mlsMessage: proposal.mlsMessage
      });
      if (proposalObservation.authenticatedData !== aad.encoded) {
        throw new Error('self-remove proposal authenticated data does not match');
      }
      if (
        proposalObservation.proposalType !== 'remove' ||
        proposalObservation.senderUserId !== userId ||
        proposalObservation.senderDeviceId !== leaverDeviceId ||
        proposalObservation.removedUserId !== userId ||
        Number(proposalObservation.proposalEpoch) !== epoch
      ) {
        throw new Error('self-remove proposal does not match the leaver device/user/epoch');
      }
      if (!targetLeafSet.has(Number(proposalObservation.removedLeafIndex))) {
        throw new Error('self-remove proposal targets a non-active leaver leaf');
      }
      if (seenRefs.has(proposalObservation.proposalRef)) {
        throw new Error('self-remove proposals must have unique proposal refs');
      }
      if (seenRemovedLeaves.has(Number(proposalObservation.removedLeafIndex))) {
        throw new Error('self-remove proposals must target unique leaver leaves');
      }
      seenRefs.add(proposalObservation.proposalRef);
      seenRemovedLeaves.add(Number(proposalObservation.removedLeafIndex));
      observed.push({
        ...proposalObservation,
        mlsMessage: proposal.mlsMessage,
        authenticatedData: aad.encoded
      });
    }
    if (seenRemovedLeaves.size !== targetLeafSet.size || [...targetLeafSet].some((leafIndex) => !seenRemovedLeaves.has(leafIndex))) {
      throw createCodedError('PRIVATE_ROOM_SELF_LEAVE_INCOMPLETE_PROPOSALS', 'self-leave proposals must cover every active leaver leaf');
    }

    const membershipMutation = await withPrivateRoomMembershipMutationInTransaction({
      trx,
      transitionId: data.transitionId,
      roomId,
      operationId: clientEventId,
      operationKind: 'self_leave',
      actorUserId: userId,
      actorDeviceId: leaverDeviceId,
      evidence: {
        effect: 'self_leave_pending',
        ownerSelfLeave,
        proposalCount: observed.length
      },
      fn: async (membershipCtx) => {
        const pendingLeave = await markPrivateRoomMemberPendingLeave(membershipCtx, {
          userId,
          viableCommitterUserId: viableCommitter.userId,
          viableCommitterDeviceId: viableCommitter.deviceId
        });
        return { pendingLeave };
      }
    });
    const { pendingLeave } = membershipMutation;
    const rows = observed
      .sort((left, right) => Number(left.removedLeafIndex) - Number(right.removedLeafIndex))
      .map((proposal) => ({
        pendingSelfRemoveId: crypto.randomUUID(),
        proposal
      }));
    await withOperationProtectedTableScope({
      reason: 'e2eeDeliveryDb.uploadRoomConversationMemberSelfRemove.insertPending',
      tables: ['private_room_pending_self_removes'],
      actions: ['insert']
    }, () => trx
      .insertInto('private_room_pending_self_removes')
      .values(rows.map(({ pendingSelfRemoveId, proposal }) => ({
        pending_self_remove_id: pendingSelfRemoveId,
        room_id: roomId,
        mls_group_id: mlsGroupId,
        user_id: userId,
        proposer_device_id: leaverDeviceId,
        client_event_id: clientEventId,
        proposal_ref: proposal.proposalRef,
        proposal_message: decodeBase64Url('selfRemoveProposal.mlsMessage', proposal.mlsMessage),
        cached_proposal: decodeBase64Url('selfRemoveProposal.cachedProposal', proposal.cachedProposal),
        proposal_message_hash: proposal.proposalMessageBytesHash,
        proposal_epoch: Number(proposal.proposalEpoch),
        authenticated_data: proposal.authenticatedData,
        removed_leaf_index: Number(proposal.removedLeafIndex),
        removed_device_id: proposal.removedDeviceId,
        membership_generation: pendingLeave.membershipGeneration,
        viable_committer_user_id: viableCommitter.userId,
        viable_committer_device_id: viableCommitter.deviceId,
        status: 'pending',
        created_at: new Date()
      })))
      .execute());
    schedulePendingRoomLeafRemovalPublication(trx, { roomIds: [roomId] });
    return {
      roomId,
      mlsGroupId: mlsGroupIdText,
      leaverDeviceId,
      userId,
      status: 'pending',
      pendingSelfRemoves: rows.map(({ pendingSelfRemoveId, proposal }) => ({
        pendingSelfRemoveId,
        proposalRef: proposal.proposalRef,
        removedLeafIndex: Number(proposal.removedLeafIndex),
        removedDeviceId: proposal.removedDeviceId
      })),
      membershipGeneration: pendingLeave.membershipGeneration,
      viableCommitter,
      ownerSelfLeave,
      ownerTransfer: ownerTransfer
        ? {
          successorUserId: ownerTransfer.userId,
          successorDeviceId: ownerTransfer.deviceId,
          ownerRoleEpoch: Number(pendingLeave.ownerTransfer.ownerRoleEpoch)
        }
        : null
    };
  });
  return {
    authorityTransition: stored.authorityTransition,
    roomIncarnationId: stored.authorityTransition.roomIncarnationId,
    serverAuthorityRevision: stored.authorityTransition.serverAuthorityRevision,
    expectedTransitionRevision: stored.authorityTransition.transitionRevision,
    serverProfileId: base.serverProfileId,
    roomId: stored.roomId,
    mlsGroupId: stored.mlsGroupId,
    leaverDeviceId: stored.leaverDeviceId,
    userId: stored.userId,
    status: stored.status,
    pendingSelfRemoves: stored.pendingSelfRemoves,
    membershipGeneration: stored.membershipGeneration,
    viableCommitter: stored.viableCommitter,
    ownerSelfLeave: stored.ownerSelfLeave,
    ownerTransfer: stored.ownerTransfer,
    postAckTask: () => publishCommittedPrivateRoomMembershipDirectory(stored.roomId)
  };
}

export async function prepareRoomConversationMemberSelfRemoveDrain({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    PREPARE_SELF_REMOVE_DRAIN_FIELDS,
    'e2eePrepareRoomConversationMemberSelfRemoveDrain data'
  );
  const roomId = requireUuid(data.roomId, 'roomId');
  const committerDeviceId = requireUuid(data.committerDeviceId, 'committerDeviceId');
  const pendingSelfRemoveIds = normalizePendingSelfRemoveIds(data.pendingSelfRemoveIds);
  const clientEventId = requireUuid(data.clientEventId, 'clientEventId');
  const prepared = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_drain_remove', phase: 'prepare' }, async (trx) => {
    await requireRoomAccess({
      userId,
      roomId,
      action: 'read',
      surface: 'e2ee_room_member_self_remove_drain_prepare',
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
      deviceId: committerDeviceId
    });
    const pendingRows = await withOperationProtectedTableScope({
      reason: 'e2eeDeliveryDb.prepareRoomConversationMemberSelfRemoveDrain.pending',
      tables: ['private_room_pending_self_removes'],
      actions: ['select']
    }, () => trx
      .selectFrom('private_room_pending_self_removes')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('pending_self_remove_id', 'in', pendingSelfRemoveIds)
      .where('status', '=', 'pending')
      .$call(lockForUpdate)
      .orderBy('removed_leaf_index', 'asc')
      .execute());
    if (pendingRows.length !== pendingSelfRemoveIds.length) {
      throw createCodedError('PRIVATE_ROOM_SELF_REMOVE_PENDING_NOT_FOUND', 'selected pending self-remove proposals are not all pending');
    }
    const targetUserIds = new Set(pendingRows.map((row) => String(row.user_id)));
    if (targetUserIds.size !== 1) {
      throw new Error('self-remove drain must select one leaver at a time');
    }
    const targetUserId = [...targetUserIds][0];
    if (targetUserId === userId) {
      throw createCodedError('PRIVATE_ROOM_SELF_REMOVE_DRAIN_REQUIRES_OTHER_COMMITTER', 'leaver cannot commit their own self-remove');
    }
    const activeLeaves = await listActiveRoomMlsLeafRowsForGroup(trx, { roomId, mlsGroupId, forUpdate: true });
    const targetLeaves = activeLeaves.filter((member) => member.userId === targetUserId);
    const coveringRows = assertActiveLeavesCoveredBySelfRemove({ pendingRows, targetLeaves });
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
      roomId,
      mlsGroupId: mlsGroupIdText,
      groupSequence,
      epoch,
      group: mapGroupRow(group),
      preparedContext,
      committerDeviceId,
      targetUserId,
      pendingSelfRemoves: coveringRows.map((row) => ({
        pendingSelfRemoveId: String(row.pending_self_remove_id),
        proposalRef: String(row.proposal_ref),
        proposalMessage: encodeBase64Url(row.proposal_message),
        cachedProposal: encodeBase64Url(row.cached_proposal),
        removedLeafIndex: Number(row.removed_leaf_index),
        removedDeviceId: String(row.removed_device_id)
      })),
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
    ...prepared
  };
}

export async function commitRoomConversationMemberSelfRemoveDrain({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    COMMIT_SELF_REMOVE_DRAIN_FIELDS,
    'e2eeCommitRoomConversationMemberSelfRemoveDrain data'
  );
  const roomId = requireUuid(data.roomId, 'roomId');
  const committerDeviceId = requireUuid(data.committerDeviceId, 'committerDeviceId');
  const pendingSelfRemoveIds = normalizePendingSelfRemoveIds(data.pendingSelfRemoveIds);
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
  const stored = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_drain_remove', phase: 'commit' }, async (trx) => {
    await requireRoomAccess({
      userId,
      roomId,
      action: 'read',
      surface: 'e2ee_room_member_self_remove_drain_commit',
      queryDb: trx
    });
    await requireRoomConversation(trx, { roomId, forUpdate: true });
    // Verify device ownership and trust before serving a stored membership event.
    await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: committerDeviceId,
      purpose: 'room member self-remove drain commit'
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
    const currentGroup = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .$call(lockForUpdate)
      .executeTakeFirstOrThrow();
    if (Number(currentGroup.latest_sequence) + 1 !== groupSequence || Number(currentGroup.epoch) !== epoch) {
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', 'self-remove drain sequence is stale');
    }
    await requireActiveRoomMlsDevice(trx, {
      roomId,
      mlsGroupId,
      userId,
      deviceId: committerDeviceId
    });
    const pendingRows = await withOperationProtectedTableScope({
      reason: 'e2eeDeliveryDb.commitRoomConversationMemberSelfRemoveDrain.pending',
      tables: ['private_room_pending_self_removes'],
      actions: ['select']
    }, () => trx
      .selectFrom('private_room_pending_self_removes')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('pending_self_remove_id', 'in', pendingSelfRemoveIds)
      .where('status', '=', 'pending')
      .$call(lockForUpdate)
      .orderBy('removed_leaf_index', 'asc')
      .execute());
    if (pendingRows.length !== pendingSelfRemoveIds.length) {
      throw createCodedError('PRIVATE_ROOM_SELF_REMOVE_PENDING_NOT_FOUND', 'selected pending self-remove proposals are not all pending');
    }
    const targetUserIds = new Set(pendingRows.map((row) => String(row.user_id)));
    if (targetUserIds.size !== 1) {
      throw new Error('self-remove drain must select one leaver at a time');
    }
    const targetUserId = [...targetUserIds][0];
    if (targetUserId === userId) {
      throw createCodedError('PRIVATE_ROOM_SELF_REMOVE_DRAIN_REQUIRES_OTHER_COMMITTER', 'leaver cannot commit their own self-remove');
    }
    const activeBefore = await listActiveRoomMlsLeafRowsForGroup(trx, { roomId, mlsGroupId, forUpdate: true });
    const targetLeaves = activeBefore.filter((member) => member.userId === targetUserId);
    assertActiveLeavesCoveredBySelfRemove({ pendingRows, targetLeaves });
    const removedLeafIndexes = targetLeaves.map((member) => Number(member.leafIndex)).sort((left, right) => left - right);
    const observerState = await loadRoomMlsObserverStateForCommit(trx, { serverProfileId: base.serverProfileId, roomId, mlsGroupId, mlsGroupIdText });
    const groupContext = normalizeGroupContext(
      fromJsonColumn(observerState.group_context, 'e2ee_mls_observer_states.group_context'),
      { serverProfileId: base.serverProfileId, roomId, mlsGroupId: mlsGroupIdText },
      'selfRemoveDrain.groupContext'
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
      throw new Error('self-remove drain commit must be signed by a remaining member device');
    }
    if (observedCommit.authenticatedData !== aad.encoded || observedCommit.acceptedEpoch !== epoch + 1) {
      throw new Error('self-remove drain commit authenticated data or epoch does not match');
    }
    if (observedCommit.proposalRefsApplied.length !== 0) {
      throw new Error('self-remove drain commit must not apply cached by-ref proposals');
    }
    if (
      observedCommit.appliedProposalTypes.length !== removedLeafIndexes.length ||
      observedCommit.appliedProposalTypes.some((proposalType) => proposalType !== 'remove')
    ) {
      throw new Error('self-remove drain commit must apply exactly the selected remove proposals');
    }
    const committerMembership = await getActiveRoomMlsMembership(trx, {
      roomId,
      deviceId: committerDeviceId
    });
    if (!committerMembership || Number(committerMembership.leaf_index) !== Number(observedCommit.committerLeafIndex)) {
      throw new Error('self-remove drain commit signer is not the committer device leaf');
    }
    const observedMembers = normalizeObservedMembers(observedCommit.members, 'selfRemoveDrainCommit');
    assertObservedRosterEqualsPriorMinusTarget({
      priorMembers: activeBefore,
      observedMembers,
      targetUserId,
      removedLeafIndexes,
      label: 'self-remove drain commit'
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
      operationKind: 'self_leave',
      actorUserId: userId,
      actorDeviceId: committerDeviceId,
      evidence: {
        eventId: Number(storedEvent.event.eventId),
        effect: 'self_leave_remove',
        targetUserId,
        expectedEpoch: epoch,
        expectedGroupSequence: groupSequence
      },
      fn: async (membershipCtx) => {
        const effect = await recordValidatedMembershipEventEffect(membershipCtx, {
          eventId: Number(storedEvent.event.eventId),
          userId: targetUserId,
          effect: 'self_leave_remove',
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
    await withOperationProtectedTableScope({
      reason: 'e2eeDeliveryDb.commitRoomConversationMemberSelfRemoveDrain.markCommitted',
      tables: ['private_room_pending_self_removes'],
      actions: ['update']
    }, () => trx
      .updateTable('private_room_pending_self_removes')
      .set({
        status: 'committed',
        drain_event_id: Number(storedEvent.event.eventId),
        committed_at: new Date()
      })
      .where('room_id', '=', roomId)
      .where('pending_self_remove_id', 'in', pendingSelfRemoveIds)
      .where('status', '=', 'pending')
      .execute());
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
    assertSingleMutationRow(observerUpdate, 'E2EE_ROOM_MLS_ATTEMPT_STALE', 'room MLS observer state changed during self-remove drain commit');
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
    assertSingleMutationRow(groupUpdate, 'E2EE_ROOM_MLS_ATTEMPT_STALE', 'room MLS group changed during self-remove drain commit');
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
    committerDeviceId,
    targetUserId: stored.removedMember.userId,
    mlsGroupId: mlsGroupIdText,
    event: stored.event,
    externalJoinInfo: stored.externalJoinInfo,
    removedMember: stored.removedMember,
    postAckFanout: encryptedRoomEventAvailableFanout(base.serverProfileId, stored),
    postAckTask: () => publishCommittedPrivateRoomMembershipDirectory(stored.event.roomId)
  };
}

export {
  PREPARE_SELF_REMOVE_FIELDS,
  SELF_REMOVE_PROPOSAL_FIELDS,
  UPLOAD_SELF_REMOVE_FIELDS,
  PREPARE_SELF_REMOVE_DRAIN_FIELDS,
  COMMIT_SELF_REMOVE_DRAIN_FIELDS,
  findViableSelfRemoveCommitter,
  normalizeSelfRemoveProposalUploads,
  normalizePendingSelfRemoveIds,
  assertActiveLeavesCoveredBySelfRemove
};

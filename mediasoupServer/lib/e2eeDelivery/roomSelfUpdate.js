import { loadRoomMlsObserverStateForCommit, observerSnapshotWriteColumns, observeRoomMlsPublicationOfAcceptedState } from './roomMlsObserverState.js';
import { requireRoomAccess } from '../conversationAccessService.js';
import { ROOM_AUTHORITY_REQUEST_FIELDS } from '../../../shared/e2eeDeliveryContract.mjs';
import { runRoomAuthorityDomainTransaction } from './mlsLifecycleKernel.js';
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
  assertDeliveryPersistenceReady,
  assertSingleMutationRow,
  createCodedError,
  lockForUpdate,
} from './transactionInfra.js';
import crypto from 'crypto';

const PREPARE_SELF_UPDATE_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'roomId',
  'committerDeviceId',
  'clientEventId'
]);

const COMMIT_SELF_UPDATE_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'roomId',
  'committerDeviceId',
  'mlsGroupId',
  'groupSequence',
  'epoch',
  'clientEventId',
  'mlsMessage',
  'externalJoinGroupInfo',
  'ratchetTree',
  'authenticatedData'
]);

export async function prepareRoomConversationSelfUpdate({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    PREPARE_SELF_UPDATE_FIELDS,
    'e2eePrepareRoomConversationSelfUpdate data'
  );
  const roomId = requireUuid(data.roomId, 'roomId');
  const committerDeviceId = requireUuid(data.committerDeviceId, 'committerDeviceId');
  const clientEventId = requireUuid(data.clientEventId, 'clientEventId');
  const prepared = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_self_update', phase: 'prepare' }, async (trx) => {
    await requireRoomAccess({
      userId,
      roomId,
      action: 'read',
      surface: 'e2ee_room_self_update_prepare',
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

export async function commitRoomConversationSelfUpdate({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    COMMIT_SELF_UPDATE_FIELDS,
    'e2eeCommitRoomConversationSelfUpdate data'
  );
  const roomId = requireUuid(data.roomId, 'roomId');
  const committerDeviceId = requireUuid(data.committerDeviceId, 'committerDeviceId');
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
  const stored = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_self_update', phase: 'commit' }, async (trx) => {
    await requireRoomAccess({
      userId,
      roomId,
      action: 'read',
      surface: 'e2ee_room_self_update_commit',
      queryDb: trx
    });
    await requireRoomConversation(trx, { roomId, forUpdate: true });
    await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: committerDeviceId,
      purpose: 'room self update commit'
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
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', 'self update sequence is stale');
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
    const observerState = await loadRoomMlsObserverStateForCommit(trx, { serverProfileId: base.serverProfileId, roomId, mlsGroupId, mlsGroupIdText });
    const groupContext = normalizeGroupContext(
      fromJsonColumn(observerState.group_context, 'e2ee_mls_observer_states.group_context'),
      { serverProfileId: base.serverProfileId, roomId, mlsGroupId: mlsGroupIdText },
      'selfUpdateCommit.groupContext'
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
    if (observedCommit.isExternal !== false) {
      throw new Error('self update commit must be signed by an active committer device');
    }
    if (observedCommit.authenticatedData !== aad.encoded || observedCommit.acceptedEpoch !== epoch + 1) {
      throw new Error('self update commit authenticated data or epoch does not match');
    }
    if (observedCommit.proposalRefsApplied.length !== 0) {
      throw new Error('self update commit must not apply cached by-ref proposals');
    }
    if (observedCommit.appliedProposalCount !== 0 || observedCommit.appliedProposalTypes.length !== 0) {
      throw new Error('self update commit must not apply proposals');
    }
    const committerMembership = await getActiveRoomMlsMembership(trx, {
      roomId,
      deviceId: committerDeviceId
    });
    if (!committerMembership || Number(committerMembership.leaf_index) !== Number(observedCommit.committerLeafIndex)) {
      throw new Error('self update commit signer is not the committer device leaf');
    }
    const observedMembers = normalizeObservedMembers(observedCommit.members, 'selfUpdateCommit');
    if (observedMembers.length !== activeBefore.length || observedMembers.some(member => !activeBefore.some(before =>
      before.deviceId === member.deviceId && before.userId === member.userId && before.leafIndex === member.leafIndex))) {
      throw new Error('self update commit must preserve every active MLS leaf');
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
    assertSingleMutationRow(observerUpdate, 'E2EE_ROOM_MLS_ATTEMPT_STALE', 'room MLS observer state changed during self update commit');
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
    assertSingleMutationRow(groupUpdate, 'E2EE_ROOM_MLS_ATTEMPT_STALE', 'room MLS group changed during self update commit');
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
    mlsGroupId: mlsGroupIdText,
    event: stored.event,
    externalJoinInfo: stored.externalJoinInfo,
    postAckFanout: encryptedRoomEventAvailableFanout(base.serverProfileId, stored)
  };
}

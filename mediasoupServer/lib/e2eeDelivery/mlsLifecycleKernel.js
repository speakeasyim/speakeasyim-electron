import { resolveRoomChatPolicy, assertRoomEventAllowedByChatSettings } from '../roomChatSettingsPolicy.js';
import { peerConnections, isSocketOpen } from '../mediasoup/peerManager.js';
import { stopDeviceForwardingAfterCommit } from '../mediaForwardingCutoff.js';
import { hasPendingAccountDeletionRoomTask } from '../accountAccess.js';
import {
  APP_EVENT_RESERVATION_NOT_FOUND_CODE, APP_EVENT_RESERVATION_CONSUMED_CODE, ROOM_MLS_MEMBERSHIP_REQUIRED_CODE,
  ROOM_MUTATION_TARGET_NOT_FOUND_CODE, ROOM_MUTATION_NOT_AUTHOR_CODE,
  MESSAGE_DELETE_TARGET_NOT_FOUND_CODE, MESSAGE_DELETE_TARGET_ALREADY_RETRACTED_CODE,
  MESSAGE_DELETE_PERMISSION_DENIED_CODE, MESSAGE_EDIT_PERMISSION_DENIED_CODE, isAuthorOnlyRoomMutation,
  assertRoomAuthorityPreparation,
  assertRoomAuthorityPreparedTarget,
  assertRoomAuthorityReceipt,
  MESSAGE_HIDE_EVENT_TYPE
} from '../../../shared/e2eeDeliveryContract.mjs';
import { canonicalAuthorityJson, assertAuthorityCounter } from '../../../shared/authorityValueContract.mjs';
import { assertRoomAuthorityPrepareRefusal, isRoomAuthorityPrepareRefusalCode, ROOM_MLS_OLD_DEVICE_REPLACEMENT_PENDING_CODE } from '../../../shared/roomAuthorityTransitionContract.mjs';
import {
  assertAuthorityTransitionInTransaction,
  assertRoomTurnExclusiveInTransaction,
  prepareAuthorityTransition,
  commitAuthorityTransitionInTransaction,
  terminateAuthorityTransitionInTransaction,
  advanceRoomAuthorityRevisionInTransaction,
  captureRoomSecurityMutationInTransaction,
  wakeRoomAuthorityQueueInTransaction,
  authorityClockInTransaction
} from '../e2eeRoomAuthorityTransitions.js';
import {
  listAuthorizedUserIdsForRoom,
  requireRoomAccess,
  requirePrivateRoomAdmissionAccess,
  evaluateRoomAccess
} from '../conversationAccessService.js';
import {
  decodePublicDeviceCredential,
  requireEligibleE2eeDevice,
  verifyStoredDeviceCredentialBindingInTransaction
} from '../e2eeDeviceCredentialDb.js';
import {
  E2EE_CIPHERSUITE,
  E2EE_MLS_PROTOCOL_VERSION
} from '../e2eeServerProfileDb.js';
import { observeRoomConversationMlsGroup } from '../e2eeMlsObserver.js';
import {
  db,
  isPostgres,
  isSqlite,
  withOperationProtectedTableScope
} from '../kyselyDb.js';
import { createPermissionChecker } from '../rbac.js';
import {
  isoTimestamp as persistedIsoTimestamp,
  normalizeDate,
  toDbTimestamp
} from '../serverDateTime.js';
import {
  assertPlainObject,
  buffersEqual,
  canonicalDeviceCredentialDto,
  canonicalObject,
  compareAuthorityDevices,
  compareCanonicalStrings,
  decodeAuthenticatedData,
  createAuthenticatedData,
  decodeOwnerRoleTransitionAuthenticatedData,
  decodeApplicationAuthenticatedData,
  decodeBase64Url,
  deliveryMembershipGeneration,
  encodeBase64Url,
  fromJsonColumn,
  fromJsonValueColumn,
  GROUP_CONTEXT_VERSION,
  isoTimestamp,
  MLS_IDENTITY_AUTHORITY_TRUST_STATES,
  normalizeGroupContext,
  normalizePreparedRoomConversationContext,
  requireBase64Url,
  requireSafeInteger,
  requireSecurityNoticeDisplayName,
  requireString,
  requireUuid,
  ROOM_CONVERSATION_TYPES,
  ROOM_SECURITY_NOTICE_KIND_IDENTITY_REPLACEMENT,
  ROOM_SECURITY_NOTICE_PAYLOAD_FIELDS,
  sha256Base64Url
} from './contracts.js';
import { getServerProfileIdInTransaction } from '../e2eeServerProfileDb.js';
import {
  assertDeliveryPersistenceReady,
  assertAuthorityWriteTransaction,
  runAuthorityWriteTransaction,
  assertSingleMutationRow,
  createCodedError,
  lockForUpdate,
  nowTimingMs,
  toJsonColumn
} from './transactionInfra.js';
import { sql } from 'kysely';

async function requireRoomAuthorityAccess(trx, { userId, roomId, kind, eventKind, action = 'read' }) {
  if (kind === 'room_protocol_control' && eventKind === 'owner_role_transition'
      && await hasPendingAccountDeletionRoomTask({ userId, roomId, actions: ['owner_transfer'], database: trx })) return;
  await requireRoomAccess({ userId, roomId, action, surface: 'room_authority_intent', queryDb: trx });
}

export async function authorizeRoomAuthorityIntentInTransaction(trx, { userId, data }) {
  assertAuthorityWriteTransaction(trx);
  const roomId = requireUuid(data.roomId, 'roomId');
  const deviceId = requireUuid(data.requesterDeviceId, 'requesterDeviceId');
  const serverProfileId = requireString(data.serverProfileId, 'serverProfileId');
  const kind = data.intentKind;
  if (kind === 'room_pending_add') {
    const { preparePendingRoomAdmissionAuthorizationForTargetUnderLock } = await import('../privateRoomMembership/roomAdmissionAuthorization.js');
    const authorization = await preparePendingRoomAdmissionAuthorizationForTargetUnderLock({
      trx, authorizationId: data.target.authorizationId, targetUserId: userId
    });
    if (authorization.roomId !== roomId) throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'pending admission belongs to another room');
    await requirePrivateRoomAdmissionAccess({ userId, roomId, surface: 'room_authority_intent', queryDb: trx });
    await requireTrustedDevice(trx, { serverProfileId, userId, deviceId, purpose: 'room pending admission authority' });
    return;
  }
  if (kind === 'room_enrollment') {
    if (data.target.localStateLost === true && data.target.authorizationId !== null) {
      throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'local state resync is limited to public room enrollment');
    }
    const group = await trx.selectFrom('e2ee_conversation_groups').select('room_id').where('room_id', '=', roomId).executeTakeFirst();
    if (!group) {
      const { requireRoomConversationCreateBootstrapAccess } = await import('./mlsGroupCreation.js');
      await requireRoomConversationCreateBootstrapAccess(trx, { userId, roomId, action: 'read', surface: 'room_authority_bootstrap' });
      const room = await requireRoomConversation(trx, { roomId, forUpdate: false });
      if (room.is_private === true || room.is_private === 1) {
        const { getStoredReservedOwnerRoomAdmissionAuthorizationByIdForGroupCreate } = await import('../privateRoomMembership/roomReservation.js');
        await getStoredReservedOwnerRoomAdmissionAuthorizationByIdForGroupCreate({
          trx, roomId, authorizationId: data.target.authorizationId, ownerUserId: userId
        });
      } else if (data.target.authorizationId !== null) {
        throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'public bootstrap authorization must be null');
      }
      await requireTrustedDevice(trx, { serverProfileId, userId, deviceId, purpose: 'room bootstrap authority' });
      return;
    }
  }
  await requireRoomAuthorityAccess(trx, {
    userId, roomId, kind, eventKind: data.target.eventKind,
    action: kind === 'room_member_remove' ? 'manage_private_members' : 'read'
  });
  if (kind === 'room_identity_replace_join' || kind === 'room_identity_replace_remove') {
    const { requireReplacementPendingDevice } = await import('./identityReplacement.js');
    await requireReplacementPendingDevice(trx, {
      serverProfileId, userId, deviceId, roomId, replacementId: data.target.replacementId,
      expectedStates: kind === 'room_identity_replace_join' ? ['pending_join'] : ['notice_stored']
    });
    return;
  }
  await requireTrustedDevice(trx, { serverProfileId, userId, deviceId, purpose: 'room authority intent' });
  if (kind === 'room_enrollment') return;
  const group = await trx.selectFrom('e2ee_conversation_groups').select('mls_group_id').where('room_id', '=', roomId).executeTakeFirstOrThrow();
  await requireActiveRoomMlsDevice(trx, { roomId, mlsGroupId: group.mls_group_id, userId, deviceId });
  if (kind === 'room_member_remove') {
    if (data.target.targetUserId === userId) throw createCodedError('PRIVATE_ROOM_SELF_REMOVE_REQUIRES_LEAVE', 'owner removal cannot target the owner');
    const { requireRemovablePrivateRoomMembershipForOwnerRemove } = await import('./memberDirectRemoval.js');
    await requireRemovablePrivateRoomMembershipForOwnerRemove(trx, { roomId, targetUserId: data.target.targetUserId });
  } else if (kind === 'room_device_remove') {
    if (data.target.targetDeviceId === deviceId) throw createCodedError('E2EE_DEVICE_REMOVE_COMMITTER_IS_TARGET', 'device cannot remove itself');
  } else if (kind === 'room_self_remove') {
    const { getActivePrivateRoomMembership } = await import('../privateRoomMembership/membershipEffects.js');
    if (!await getActivePrivateRoomMembership({ queryDb: trx, roomId, userId })) throw createCodedError('PRIVATE_ROOM_MEMBER_NOT_FOUND', 'self-removal requires private membership');
  } else if (kind === 'room_drain_remove') {
    const ids = data.target.pendingSelfRemoveIds;
    const rows = await withOperationProtectedTableScope({
      reason: 'roomAuthority.authorizeDrain', tables: ['private_room_pending_self_removes'], actions: ['select']
    }, () => trx.selectFrom('private_room_pending_self_removes').select(['pending_self_remove_id', 'user_id'])
      .where('room_id', '=', roomId).where('pending_self_remove_id', 'in', ids).where('status', 'in', ['pending', 'committed']).execute());
    if (rows.length !== ids.length || rows.some(row => String(row.user_id) === userId)
        || new Set(rows.map(row => String(row.user_id))).size !== 1) {
      throw createCodedError('PRIVATE_ROOM_SELF_REMOVE_PENDING_NOT_FOUND', 'drain must select one other pending leaver');
    }
  }
  if (kind === 'room_protocol_control' && data.target.eventKind === 'owner_role_transition') {
    const owner = await withOperationProtectedTableScope({
      reason: 'roomAuthority.authorizeOwnerTransfer', tables: ['private_room_members'], actions: ['select']
    }, () => trx.selectFrom('private_room_members').select('role')
      .where('room_id', '=', roomId).where('user_id', '=', userId).where('membership_lifecycle_state', '=', 'active').executeTakeFirst());
    if (owner?.role !== 'owner') throw createCodedError('E2EE_AUTHORITY_TRANSITION_OWNER_MISMATCH', 'owner role transition requires the current owner');
  }
}

export async function prepareRoomAuthorityBaselineInTransaction(trx, { userId, transition }) {
  assertAuthorityWriteTransaction(trx);
  const executionKind = transition.execution_kind;
  if (!['room_external_join_publish', 'room_protocol_control', 'room_enrollment_satisfied'].includes(executionKind)) {
    throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room baseline preparation kind is invalid');
  }
  const roomId = String(transition.room_id);
  const serverProfileId = String(transition.server_profile_id);
  const deviceId = String(transition.executor_device_id);
  const operationId = String(transition.operation_id);
  await requireRoomAuthorityAccess(trx, { userId, roomId, kind: executionKind, eventKind: transition.target.eventKind });
  const group = await trx.selectFrom('e2ee_conversation_groups').selectAll().where('room_id', '=', roomId).executeTakeFirstOrThrow();
  const mlsGroupId = encodeBase64Url(group.mls_group_id);
  await requireActiveRoomMlsDevice(trx, { roomId, mlsGroupId: group.mls_group_id, userId, deviceId });
  const request = {
    serverProfileId, roomId, operationId, transitionId: String(transition.transition_id), deviceId, executionKind,
    subject: executionKind === 'room_protocol_control' ? { eventKind: transition.target.eventKind } : {}
  };
  if (executionKind === 'room_enrollment_satisfied') {
    const preparation = { request, result: { serverProfileId, roomId, mlsGroupId, epoch: Number(group.epoch) } };
    assertRoomAuthorityPreparation(executionKind, preparation);
    return preparation;
  }
  const preparedContext = await buildPreparedRoomMlsRosterContext(trx, { serverProfileId, roomId, mlsGroupId, forUpdate: false });
  const result = executionKind === 'room_external_join_publish' ? {
    serverProfileId, roomId, requesterDeviceId: deviceId, mlsGroupId,
    externalJoinId: requireExternalJoinInfoFromGroupRow(group).externalJoinId,
    groupSequence: Number(group.latest_sequence), epoch: Number(group.epoch),
    preparedContext, clientEventId: operationId
  } : {
    serverProfileId, roomId, senderDeviceId: deviceId, mlsGroupId,
    groupSequence: Number(group.latest_sequence) + 1, epoch: Number(group.epoch),
    eventKind: transition.target.eventKind, preparedContext, clientEventId: operationId,
    recipientDeviceId: null,
    authenticatedData: createAuthenticatedData({
      serverProfileId, roomId, mlsGroupId, groupSequence: Number(group.latest_sequence) + 1,
      epoch: Number(group.epoch), eventKind: transition.target.eventKind,
      senderUserId: userId, senderDeviceId: deviceId, clientEventId: operationId
    }).encoded,
    ownerRoleTransition: null
  };
  const preparation = { request, result };
  assertRoomAuthorityPreparation(executionKind, preparation);
  return preparation;
}

export async function validateRoomAuthoritySealedTargetInTransaction(trx, { userId, data, transition }) {
  assertAuthorityWriteTransaction(trx);
  const kind = transition.execution_kind;
  const target = assertRoomAuthorityPreparedTarget(kind, data.preparedTarget);
  const prepared = transition.preparation.result;
  const ownerProof = kind === 'room_protocol_control' && prepared.eventKind === 'owner_role_transition';
  for (const field of Object.keys(prepared)) {
    if (ownerProof && ['ownerRoleTransition', 'authenticatedData'].includes(field)) continue;
    if (kind === 'room_protocol_control' && !ownerProof && field === 'recipientDeviceId') continue;
    if (canonicalAuthorityJson(target[field]) !== canonicalAuthorityJson(prepared[field])) {
      throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room sealed target changed its preparation');
    }
  }
  if (target.preparedContext) {
    normalizePreparedRoomConversationContext(target.preparedContext, {
      serverProfileId: String(transition.server_profile_id), roomId: String(transition.room_id), mlsGroupId: target.mlsGroupId
    });
  }
  if (kind === 'room_protocol_control' && target.recipientDeviceId !== null) {
    const recipientDeviceId = requireUuid(target.recipientDeviceId, 'recipientDeviceId');
    const recipient = await trx.selectFrom('e2ee_devices').select('user_id').where('device_id', '=', recipientDeviceId).executeTakeFirstOrThrow();
    await requireTrustedDevice(trx, {
      serverProfileId: target.serverProfileId, userId: String(recipient.user_id),
      deviceId: recipientDeviceId, purpose: 'room protocol recipient'
    });
    await requireRoomAccess({ userId: String(recipient.user_id), roomId: target.roomId, action: 'read', surface: 'room_protocol_recipient', queryDb: trx });
    await requireActiveRoomMlsDevice(trx, {
      roomId: target.roomId, mlsGroupId: decodeBase64Url('mlsGroupId', target.mlsGroupId),
      userId: String(recipient.user_id), deviceId: recipientDeviceId
    });
  }
  if (!ownerProof) return target;
  const proof = decodeOwnerRoleTransitionAuthenticatedData(target.authenticatedData, {
    serverProfileId: String(transition.server_profile_id), roomId: String(transition.room_id),
    mlsGroupId: target.mlsGroupId, groupSequence: target.groupSequence, epoch: target.epoch,
    eventKind: 'owner_role_transition', senderUserId: userId,
    senderDeviceId: String(transition.executor_device_id), clientEventId: String(transition.operation_id)
  }).transition;
  if (canonicalAuthorityJson(proof) !== canonicalAuthorityJson(target.ownerRoleTransition)
      || normalizeDate(proof.expiresAt, 'owner proof expiresAt').getTime() > normalizeDate(transition.expires_at, 'authority turn expiresAt').getTime()) {
    throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room owner transition proof is not exactly bound');
  }
  await withOperationProtectedTableScope({
    reason: 'roomAuthority.sealOwnerTransition',
    tables: ['private_room_members', 'private_room_owner_role_transitions'],
    actions: ['select']
  }, async () => {
    const owner = await trx.selectFrom('private_room_members')
      .select(['role', 'membership_generation', 'owner_role_epoch', 'membership_lifecycle_state'])
      .where('room_id', '=', target.roomId).where('user_id', '=', userId).executeTakeFirst();
    const successor = await trx.selectFrom('private_room_members')
      .select(['membership_lifecycle_state']).where('room_id', '=', target.roomId)
      .where('user_id', '=', proof.successorUserId).executeTakeFirst();
    const head = await trx.selectFrom('private_room_owner_role_transitions')
      .select(['transition_hash', 'next_owner_role_epoch']).where('room_id', '=', target.roomId)
      .orderBy('next_owner_role_epoch', 'desc').executeTakeFirst();
    if (!owner || owner.role !== 'owner' || owner.membership_lifecycle_state !== 'active'
        || Number(owner.membership_generation) !== proof.priorOwnerMembershipGeneration
        || Number(owner.owner_role_epoch) !== proof.priorOwnerRoleEpoch
        || successor?.membership_lifecycle_state !== 'active'
        || proof.priorTransitionHash !== (head ? String(head.transition_hash) : 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')
        || (head && Number(head.next_owner_role_epoch) !== proof.priorOwnerRoleEpoch)) {
      throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room owner transition authority is stale');
    }
  });
  return target;
}

const roomAuthorityDomains = new WeakMap();
const roomAuthorityDomainSubjects = Object.freeze({
  room_bootstrap: ['authorizationId'], room_external_join: [], room_pending_add: ['authorizationId'],
  room_member_remove: ['targetUserId'], room_device_remove: ['targetDeviceId'], room_self_update: [], room_self_remove: [],
  room_drain_remove: ['pendingSelfRemoveIds'], room_identity_replace_join: ['replacementId'],
  room_identity_replace_remove: ['replacementId'], room_external_join_publish: [],
  room_protocol_control: ['eventKind']
});
const roomAuthorityDomainDevices = Object.freeze({
  room_bootstrap: ['requesterDeviceId', 'creatorDeviceId'], room_external_join: ['joinerDeviceId'],
  room_pending_add: ['joinerDeviceId'], room_member_remove: ['ownerDeviceId'],
  room_device_remove: ['committerDeviceId'], room_self_update: ['committerDeviceId'], room_self_remove: ['leaverDeviceId'],
  room_drain_remove: ['committerDeviceId'], room_identity_replace_join: ['replacementDeviceId'],
  room_identity_replace_remove: ['replacementDeviceId'], room_external_join_publish: ['requesterDeviceId'],
  room_protocol_control: ['senderDeviceId']
});

function roomAuthorityDomainRequest(data, executionKind) {
  const deviceField = roomAuthorityDomainDevices[executionKind].find(field => Object.hasOwn(data, field));
  const deviceId = requireUuid(data[deviceField], 'room authority executor device');
  const operationId = requireUuid(data.operationId, 'operationId');
  if (requireUuid(data.clientEventId, 'clientEventId') !== operationId) {
    throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room event identity must equal its authority operation');
  }
  assertAuthorityCounter(data.expectedTransitionRevision);
  return {
    serverProfileId: requireString(data.serverProfileId, 'serverProfileId'),
    roomId: requireUuid(data.roomId, 'roomId'),
    operationId,
    transitionId: requireUuid(data.transitionId, 'transitionId'),
    deviceId,
    executionKind,
    subject: Object.fromEntries(roomAuthorityDomainSubjects[executionKind].map(field => [field, data[field]]))
  };
}

function requireRoomAuthorityDomainSubject(turn, request) {
  if (turn.execution_kind !== request.executionKind || String(turn.room_id) !== request.roomId
      || String(turn.executor_device_id) !== request.deviceId) {
    throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room authority execution binding mismatch');
  }
  for (const [field, value] of Object.entries(request.subject)) {
    if (canonicalAuthorityJson(turn.target[field]) !== canonicalAuthorityJson(value)) {
      throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room authority subject changed');
    }
  }
}

function roomAuthorityAcceptedResult(result) {
  return {
    event: result.event ?? null,
    externalJoinInfo: result.externalJoinInfo ?? null,
    group: result.group ?? null,
    publication: result.publication ?? null,
    member: result.insertedMember ?? null,
    removedMember: result.removedMember ?? null,
    remainingRevocationRoomIds: result.remainingRevocationRoomIds ?? [],
    selfRemove: result.pendingSelfRemoves ? {
      roomId: result.roomId, mlsGroupId: result.mlsGroupId, leaverDeviceId: result.leaverDeviceId,
      userId: result.userId, status: result.status, pendingSelfRemoves: result.pendingSelfRemoves,
      membershipGeneration: result.membershipGeneration, viableCommitter: result.viableCommitter,
      ownerSelfLeave: result.ownerSelfLeave, ownerTransfer: result.ownerTransfer
    } : null,
    ownerTransitionHash: result.ownerTransitionHash ?? null
  };
}

function roomAuthorityReplayResult(receipt) {
  const result = receipt.result;
  return {
    ...result,
    ...result.selfRemove,
    insertedMember: result.member,
    deliveryDevices: [],
    availabilityDevices: []
  };
}

export async function projectCommittedRoomAuthorityApplicationInTransaction(trx, { row, userId, socket }) {
  assertAuthorityWriteTransaction(trx);
  const denied = () => createCodedError('E2EE_AUTHORITY_TRANSITION_OWNER_MISMATCH', 'committed room application is not authorized for this connection');
  if (row.state !== 'committed'
      || !socket?.id || socket.e2eeUserId !== userId || !socket.e2eeDeviceId
      || peerConnections.get(socket.id)?.socket !== socket || !isSocketOpen(socket)) throw denied();
  const deviceId = requireUuid(socket.e2eeDeviceId, 'deviceId');
  const receipt = row.accepted_receipt;
  assertRoomAuthorityReceipt(row.execution_kind, receipt);
  const originalOwner = ['initiator', 'executor'].some(role => (
    row[`${role}_user_id`] === userId && row[`${role}_device_id`] === deviceId
    && row[`${role}_connection_id`] === socket.id
  ));
  if (originalOwner) return receipt;
  if (row.initiator_user_id === userId && row.initiator_device_id === deviceId) {
    await requireTrustedDevice(trx, {
      serverProfileId: row.server_profile_id, userId, deviceId, purpose: 'committed room authority owner'
    });
    return receipt;
  }
  const recipient = row.accepted_recipients?.find(candidate => candidate.deviceId === deviceId);
  const event = receipt.result.event;
  if (!recipient || !event || event.roomId !== row.room_id || event.clientEventId !== row.operation_id
      || (event.recipientDeviceId !== null && event.recipientDeviceId !== deviceId)) throw denied();
  await requireTrustedDevice(trx, {
    serverProfileId: row.server_profile_id, userId, deviceId, purpose: 'committed room authority recipient'
  });
  const access = await requireRoomAccess({
    userId, roomId: row.room_id, action: 'read', surface: 'committed_room_authority_recipient', queryDb: trx
  });
  if (recipient.membershipGeneration !== deliveryMembershipGeneration(access)) throw denied();
  const mlsGroupId = decodeBase64Url('mlsGroupId', event.mlsGroupId);
  await requireActiveRoomMlsDevice(trx, { roomId: row.room_id, mlsGroupId, userId, deviceId });
  const membership = await trx.selectFrom('e2ee_room_mls_members').select('added_epoch')
    .where('room_id', '=', row.room_id).where('mls_group_id', '=', mlsGroupId)
    .where('device_id', '=', deviceId).where('user_id', '=', userId)
    .where('member_state', '=', 'active').executeTakeFirstOrThrow();
  if (Number(membership.added_epoch) > event.epoch) throw denied();
  const projection = {
    ...receipt,
    result: roomAuthorityAcceptedResult({
      event,
      group: receipt.result.group,
      externalJoinInfo: receipt.result.externalJoinInfo
    })
  };
  assertRoomAuthorityReceipt(row.execution_kind, projection);
  return projection;
}

export async function runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind, phase }, work) {
  const request = roomAuthorityDomainRequest(data, executionKind);
  let ownsTurn = false;
  try {
    return await runAuthorityWriteTransaction(async trx => {
      const turn = await assertAuthorityTransitionInTransaction(trx, {
        userId, socket, data,
        states: phase === 'prepare' ? ['held', 'prepared'] : ['sealed', 'committed']
      });
      requireRoomAuthorityDomainSubject(turn, request);
      if (turn.state === 'committed') {
        const authorityTransition = await commitAuthorityTransitionInTransaction(trx, {
          userId, socket, data, receipt: turn.accepted_receipt
        });
        return { ...roomAuthorityReplayResult(authorityTransition.acceptedReceipt), authorityTransition };
      }
      if (phase === 'prepare' && turn.state === 'prepared') {
        if (canonicalAuthorityJson(turn.preparation.request) !== canonicalAuthorityJson(request)) {
          throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room preparation request changed');
        }
        const authorityTransition = await prepareAuthorityTransition(trx, { userId, socket, data, preparation: turn.preparation });
        return { ...turn.preparation.result, authorityTransition };
      }
      if (phase === 'commit') {
        const target = turn.prepared_target;
        assertRoomAuthorityPreparedTarget(executionKind, target);
        for (const field of ['mlsGroupId', 'groupSequence', 'epoch', 'clientEventId', 'authenticatedData', 'externalJoinId', 'recipientDeviceId']) {
          if (Object.hasOwn(target, field) && Object.hasOwn(data, field)
              && canonicalAuthorityJson(target[field]) !== canonicalAuthorityJson(data[field])) {
            throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room commit changed its sealed input');
          }
        }
        if (executionKind === 'room_protocol_control' && target.ownerRoleTransition !== null) {
          const observed = decodeOwnerRoleTransitionAuthenticatedData(data.authenticatedData, {
            serverProfileId: request.serverProfileId, roomId: request.roomId, mlsGroupId: target.mlsGroupId,
            groupSequence: target.groupSequence, epoch: target.epoch, eventKind: target.eventKind,
            senderUserId: userId, senderDeviceId: request.deviceId, clientEventId: request.operationId
          }).transition;
          if (canonicalAuthorityJson(observed) !== canonicalAuthorityJson(target.ownerRoleTransition)) {
            throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room owner proof changed after seal');
          }
        }
      }
      ownsTurn = true;
      await assertRoomTurnExclusiveInTransaction(trx, { roomId: request.roomId, transitionId: request.transitionId });
      roomAuthorityDomains.set(trx, request);
      try {
        const result = await work(trx, turn);
        if (phase === 'prepare') {
          const preparedResult = { serverProfileId: request.serverProfileId, roomId: request.roomId, ...result, ...request.subject };
          if (executionKind === 'room_bootstrap') preparedResult.mlsGroupId = preparedResult.preparedContext.groupContext.mlsGroupId;
          preparedResult.preparedContext = normalizePreparedRoomConversationContext(preparedResult.preparedContext, {
            serverProfileId: request.serverProfileId, roomId: request.roomId, mlsGroupId: preparedResult.mlsGroupId
          });
          const preparation = { request, result: preparedResult };
          assertRoomAuthorityPreparation(executionKind, preparation);
          const authorityTransition = await prepareAuthorityTransition(trx, { userId, socket, data, preparation });
          return { ...preparedResult, authorityTransition };
        }
        if (executionKind !== 'room_external_join_publish' && (executionKind !== 'room_protocol_control' || data.eventKind === 'owner_role_transition')) {
          await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds: [request.roomId] });
        }
        const receipt = {
          serverProfileId: request.serverProfileId, operationId: request.operationId,
          transitionId: request.transitionId, roomId: request.roomId,
          roomIncarnationId: String(turn.room_incarnation_id), executionKind,
          result: roomAuthorityAcceptedResult(result)
        };
        assertRoomAuthorityReceipt(executionKind, receipt);
        const authorityTransition = await commitAuthorityTransitionInTransaction(trx, { userId, socket, data, receipt });
        return { ...result, authorityTransition };
      } finally {
        roomAuthorityDomains.delete(trx);
      }
    });
  } catch (error) {
    if (!ownsTurn && error.code !== 'E2EE_AUTHORITY_TRANSITION_EXPIRED') throw error;
    try {
      const authorityTransition = await runAuthorityWriteTransaction(trx => terminateAuthorityTransitionInTransaction(trx, {
        userId, socket, data, state: error.code === 'E2EE_AUTHORITY_TRANSITION_EXPIRED' ? 'expired' : 'rejected',
        reason: error.code ?? 'E2EE_ROOM_AUTHORITY_DOMAIN_REJECTED', stage: phase
      }));
      if (phase === 'prepare' && isRoomAuthorityPrepareRefusalCode(error.code)) {
        error.details = assertRoomAuthorityPrepareRefusal({
          outcome: 'refused', code: error.code, authorityTransition, details: error.details ?? null
        });
      }
    } catch (outcomeError) {
      const unresolved = createCodedError('E2EE_AUTHORITY_TRANSITION_UNRESOLVED', 'room authority rejection outcome could not be established');
      unresolved.cause = new AggregateError([error, outcomeError], 'room authority operation and terminalization failed');
      throw unresolved;
    }
    throw error;
  }
}

export async function listActiveRoomMlsLeafRowsForGroup(trx, { roomId, mlsGroupId, forUpdate = true }) {
  const rows = await trx
    .selectFrom('e2ee_room_mls_members')
    .select(['user_id', 'device_id', 'leaf_index'])
    .where('room_id', '=', roomId)
    .where('mls_group_id', '=', mlsGroupId)
    .where('member_state', '=', 'active')
    .where('leaf_index', 'is not', null)
    .$if(forUpdate, (query) => query.$call(lockForUpdate))
    .orderBy('leaf_index', 'asc')
    .execute();
  const seenDevices = new Set();
  const seenLeafIndexes = new Set();
  return rows.map((row, index) => {
    const deviceId = requireUuid(row.device_id, `activeRoomMlsLeaves[${index}].deviceId`);
    const userId = requireString(row.user_id, `activeRoomMlsLeaves[${index}].userId`);
    const leafIndex = requireSafeInteger(row.leaf_index, `activeRoomMlsLeaves[${index}].leafIndex`);
    if (seenDevices.has(deviceId)) {
      throw new Error('active room MLS leaves must have unique device ids');
    }
    if (seenLeafIndexes.has(leafIndex)) {
      throw new Error('active room MLS leaves must have unique leaf indexes');
    }
    seenDevices.add(deviceId);
    seenLeafIndexes.add(leafIndex);
    return { userId, deviceId, leafIndex };
  });
}

export function assertObservedRosterEqualsPriorMinusTarget({ priorMembers, observedMembers, targetUserId, removedLeafIndexes, label }) {
  const removedLeafSet = new Set(removedLeafIndexes.map((leafIndex) => Number(leafIndex)));
  const expected = new Map();
  for (const member of priorMembers) {
    if (member.userId === targetUserId) {
      if (!removedLeafSet.has(Number(member.leafIndex))) {
        throw new Error(`${label} target remove leaf set is incomplete`);
      }
      continue;
    }
    expected.set(member.deviceId, member);
  }
  if (observedMembers.length !== expected.size) {
    throw new Error(`${label} must remove exactly the target user's active MLS leaves`);
  }
  for (const observed of observedMembers) {
    const before = expected.get(observed.deviceId);
    if (!before || before.userId !== observed.userId || Number(before.leafIndex) !== Number(observed.leafIndex)) {
      throw new Error(`${label} must not add, remove, or alter non-target MLS members`);
    }
  }
}

    export function assertObservedRosterEqualsPriorMinusTargetDevices({
  priorMembers,
  observedMembers,
  targetDeviceIds,
  targetLeafIndexes,
  label
}) {
  const targetDeviceSet = new Set(targetDeviceIds.map((deviceId) => String(deviceId)));
  const targetLeafSet = new Set(targetLeafIndexes.map((leafIndex) => Number(leafIndex)));
  const expected = new Map();
  for (const member of priorMembers) {
    const isTargetDevice = targetDeviceSet.has(member.deviceId);
    const isTargetLeaf = targetLeafSet.has(Number(member.leafIndex));
    if (isTargetDevice !== isTargetLeaf) {
      throw new Error(`${label} target device and leaf snapshot disagree with the active MLS roster`);
    }
    if (isTargetDevice) {
      continue;
    }
    expected.set(member.deviceId, member);
  }
  if (observedMembers.length !== expected.size) {
    throw new Error(`${label} must remove exactly the target devices' active MLS leaves`);
  }
  for (const observed of observedMembers) {
    const before = expected.get(observed.deviceId);
    if (!before || before.userId !== observed.userId || Number(before.leafIndex) !== Number(observed.leafIndex)) {
      throw new Error(`${label} must not add, remove, or alter non-target MLS members`);
    }
  }
}

export async function loadAcceptedRoomEventReplay(trx, {
  roomId,
  mlsGroupId,
  senderDeviceId,
  clientEventId,
  eventKind,
  groupSequence,
  epoch,
  mlsMessage,
  authenticatedDataBytes
}) {
  requireSafeInteger(groupSequence, 'acceptedRoomEventReplay.groupSequence', { min: 1 });
  requireSafeInteger(epoch, 'acceptedRoomEventReplay.epoch');
  if (!Buffer.isBuffer(mlsMessage)) {
    throw new Error('acceptedRoomEventReplay.mlsMessage must be a Buffer');
  }
  if (!Buffer.isBuffer(authenticatedDataBytes)) {
    throw new Error('acceptedRoomEventReplay.authenticatedDataBytes must be a Buffer');
  }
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
    String(row.event_kind) === eventKind &&
    Number(row.group_sequence) === groupSequence &&
    Number(row.epoch) === epoch &&
    buffersEqual(row.mls_message, mlsMessage) &&
    buffersEqual(row.authenticated_data_bytes, authenticatedDataBytes)
  );
  if (!sameEvent) {
    throw createCodedError('E2EE_IDEMPOTENCY_CONFLICT', 'clientEventId was already used for a different room MLS event');
  }
  const group = await trx
    .selectFrom('e2ee_conversation_groups')
    .selectAll()
    .where('room_id', '=', roomId)
    .where('mls_group_id', '=', mlsGroupId)
    .executeTakeFirstOrThrow();
  return {
    group: mapGroupRow(group),
    event: mapEventRow(row),
    externalJoinInfo: mapExternalJoinInfoFromGroupRow(group),
    deliveryDevices: []
  };
}

async function requireTrustedDevice(trx, { serverProfileId, userId, deviceId, purpose, forUpdate = true }) {
  return await requireEligibleE2eeDevice(trx, {
    serverProfileId,
    userId,
    deviceId,
    purpose,
    forUpdate
  });
}

async function requireTrustedRoomEventSender(trx, { serverProfileId, userId, deviceId }) {
  return await requireTrustedDevice(trx, {
    serverProfileId,
    userId,
    deviceId,
    purpose: 'encrypted room event',
    forUpdate: false
  });
}

async function requireRoomConversation(trx, { roomId, conversationType = null, forUpdate = false }) {
  const room = await trx
    .selectFrom('rooms')
    .select([
      'id',
      'room_type',
      'is_private',
      'encryption_mode',
      'history_transfer_enabled',
      'allow_file_upload',
      'max_file_size',
      'max_message_length',
      'message_retention_days',
      'allow_reactions',
      'allow_replies',
      'allow_edits',
      'edit_time_limit_minutes'
    ])
    .where('id', '=', roomId)
    .where('status', '=', 'ENABLED')
    .$if(forUpdate, (query) => query.$call(lockForUpdate))
    .executeTakeFirst();
  if (!room) {
    throw new Error('Room not found');
  }
  const roomType = String(room.room_type);
  if (!ROOM_CONVERSATION_TYPES.has(roomType)) {
    throw new Error('room type does not support conversation MLS');
  }
  const expectedEncryptionMode = roomType === 'voice' ? 'media_mls_v1' : 'mls_v2';
  if (String(room.encryption_mode) !== expectedEncryptionMode) {
    throw new Error(`room must use ${expectedEncryptionMode} encryption_mode`);
  }
  if (conversationType !== null && String(room.room_type) !== conversationType) {
    throw new Error('groupContext.conversationType does not match room type');
  }
  return room;
}


// extraDevices injects verified not-yet-member devices (the external-join
// joiner, the create-prepare creator) into the roster-scoped authority. Each
// entry carries the decoded credential already verified by
// requireEligibleE2eeDevice; commit-time validation replays this stored
// context to verify the injected device's new leaf.
async function buildPreparedRoomMlsRosterContext(trx, {
  serverProfileId,
  roomId,
  mlsGroupId,
  forUpdate = false,
  extraDevices = []
}) {
  const room = await requireRoomConversation(trx, { roomId, forUpdate });
  const rows = await trx
    .selectFrom('e2ee_room_mls_members as member')
    .innerJoin('e2ee_devices as device', 'device.device_id', 'member.device_id')
    .leftJoin('e2ee_user_identity_roots as root', (join) => join
      .onRef('root.user_id', '=', 'member.user_id')
      .on('root.server_profile_id', '=', serverProfileId)
      .on('root.is_active', '=', true))
    .select([
      'member.user_id as user_id',
      'device.device_id as device_id',
      'device.device_label as device_label',
      'device.identity_public_key as identity_public_key',
      'device.public_credential as public_credential',
      'device.trust_state as trust_state',
      'root.root_public_key as active_root_public_key',
      'root.generation as active_root_generation'
    ])
    .where('member.room_id', '=', roomId)
    .where('member.mls_group_id', '=', decodeBase64Url('mlsGroupId', mlsGroupId))
    .where('member.member_state', '=', 'active')
    .orderBy('member.user_id', 'asc')
    .orderBy('device.device_id', 'asc')
    .$if(forUpdate, (query) => query.$call(lockForUpdate))
    .execute();
  const usersById = new Map();
  const authorityDevices = [];
  for (const row of rows) {
    const memberUserId = String(row.user_id);
    const deviceId = String(row.device_id);
    const trustState = requireString(row.trust_state, `room MLS roster device ${deviceId}.trustState`);
    if (!MLS_IDENTITY_AUTHORITY_TRUST_STATES.has(trustState)) {
      throw new Error(`room MLS roster device ${deviceId} has unsupported trust_state`);
    }
    const credential = decodePublicDeviceCredential(row.public_credential, `room MLS roster device ${deviceId}`);
    if (trustState === 'trusted') {
      await verifyStoredDeviceCredentialBindingInTransaction(trx, credential, {
        serverProfileId,
        userId: memberUserId,
        deviceId,
        deviceLabel: String(row.device_label),
        identityPublicKey: encodeBase64Url(row.identity_public_key),
        rootPublicKey: String(row.active_root_public_key),
        rootGeneration: Number(row.active_root_generation),
        label: `room MLS roster device ${deviceId}`
      });
    } else if (
      credential.serverProfileId !== serverProfileId ||
      credential.userId !== memberUserId ||
      credential.deviceId !== deviceId
    ) {
      throw new Error(`room MLS roster device ${deviceId} credential does not match member row`);
    }
    const credentialDto = canonicalDeviceCredentialDto(credential);
    if (!usersById.has(memberUserId)) {
      usersById.set(memberUserId, {
        userId: memberUserId,
        userIdentityPublicKey: trustState === 'trusted' ? String(row.active_root_public_key) : credentialDto.userIdentityPublicKey,
        devices: []
      });
    }
    authorityDevices.push({
      userId: memberUserId,
      deviceId,
      credential: credentialDto,
      deviceSigningPublicKey: credentialDto.deviceIdentityPublicKey,
      userIdentityPublicKey: credentialDto.userIdentityPublicKey,
      userIdentityGeneration: credentialDto.userIdentityGeneration,
      trustState
    });
    if (trustState === 'trusted') {
      usersById.get(memberUserId).devices.push({
        deviceId,
        credential: credentialDto
      });
    }
  }
  const rosterDeviceIds = new Set(authorityDevices.map((device) => device.deviceId));
  for (const [index, extraDevice] of extraDevices.entries()) {
    assertPlainObject(extraDevice, `extraDevices[${index}]`);
    const extraUserId = requireString(extraDevice.userId, `extraDevices[${index}].userId`);
    const extraDeviceId = requireUuid(extraDevice.deviceId, `extraDevices[${index}].deviceId`);
    const credentialDto = canonicalDeviceCredentialDto(extraDevice.credential);
    if (
      credentialDto.serverProfileId !== serverProfileId ||
      credentialDto.userId !== extraUserId ||
      credentialDto.deviceId !== extraDeviceId
    ) {
      throw new Error(`extraDevices[${index}] credential does not match the injected device`);
    }
    if (rosterDeviceIds.has(extraDeviceId)) {
      continue;
    }
    rosterDeviceIds.add(extraDeviceId);
    if (!usersById.has(extraUserId)) {
      usersById.set(extraUserId, {
        userId: extraUserId,
        userIdentityPublicKey: credentialDto.userIdentityPublicKey,
        devices: []
      });
    }
    authorityDevices.push({
      userId: extraUserId,
      deviceId: extraDeviceId,
      credential: credentialDto,
      deviceSigningPublicKey: credentialDto.deviceIdentityPublicKey,
      userIdentityPublicKey: credentialDto.userIdentityPublicKey,
      userIdentityGeneration: credentialDto.userIdentityGeneration,
      trustState: 'trusted'
    });
    usersById.get(extraUserId).devices.push({
      deviceId: extraDeviceId,
      credential: credentialDto
    });
  }
  authorityDevices.sort((left, right) => (
    left.userId === right.userId
      ? compareCanonicalStrings(left.deviceId, right.deviceId)
      : compareCanonicalStrings(left.userId, right.userId)
  ));
  const users = Array.from(usersById.values()).sort((left, right) => compareCanonicalStrings(left.userId, right.userId));
  for (const user of users) {
    user.devices.sort((left, right) => compareCanonicalStrings(left.deviceId, right.deviceId));
  }
  const authorityUserIds = Array.from(new Set(authorityDevices.map((device) => device.userId))).sort(compareCanonicalStrings);
  const revokedDeviceRows = authorityUserIds.length === 0
    ? []
    : await trx
      .selectFrom('e2ee_devices')
      .select(['device_id'])
      .where('user_id', 'in', authorityUserIds)
      .where('trust_state', '=', 'revoked')
      .orderBy('device_id', 'asc')
      .execute();
  const revokedCertificateRows = authorityUserIds.length === 0 ? [] : await trx
    .selectFrom('e2ee_root_delegation_certificates').select(['certificate_hash', 'revoked_at'])
    .where('user_id', 'in', authorityUserIds).where('revoked_at', 'is not', null).orderBy('certificate_hash', 'asc').execute();
  return {
    groupContext: {
      extensionVersion: GROUP_CONTEXT_VERSION,
      serverProfileId,
      roomId,
      mlsGroupId,
      conversationType: String(room.room_type),
      admissionAuthorizationRequired: room.is_private === true || room.is_private === 1,
      historyTransferEnabled: room.history_transfer_enabled === true || room.history_transfer_enabled === 1
    },
    identityAuthority: {
      serverProfileId,
      roomId,
      revokedDeviceIds: revokedDeviceRows.map((row) => String(row.device_id)),
      revokedCertificates: revokedCertificateRows.map((row) => ({ certificateHash: String(row.certificate_hash), revokedAt: persistedIsoTimestamp(row.revoked_at) })),
      devices: authorityDevices
    },
    users
  };
}

export {
  buildPreparedRoomMlsRosterContext,
  requireRoomConversation,
  requireTrustedDevice
};

const ROOM_SECURITY_NOTICE_PAYLOAD_VERSION = 'speakeasy-room-security-notice-v1';
const ROOM_SECURITY_NOTICE_V1_DISPLAY_NAME_MAX_LENGTH = 120;

function invalidRoomSecurityNoticeRecord(message) {
  return createCodedError('E2EE_SECURITY_NOTICE_RECORD_INVALID', message);
}

function normalizeRoomSecurityNoticePayloadV1(stored) {
  const payload = canonicalObject(stored, ROOM_SECURITY_NOTICE_PAYLOAD_FIELDS, 'roomSecurityNotice.canonicalPayload');
  requireString(payload.serverProfileId, 'roomSecurityNotice.canonicalPayload.serverProfileId');
  requireUuid(payload.roomId, 'roomSecurityNotice.canonicalPayload.roomId');
  requireBase64Url(payload.mlsGroupId, 'roomSecurityNotice.canonicalPayload.mlsGroupId');
  if (payload.noticeKind !== ROOM_SECURITY_NOTICE_KIND_IDENTITY_REPLACEMENT) {
    throw invalidRoomSecurityNoticeRecord('room security notice kind is not supported by its version');
  }
  if (payload.replacementId !== null) requireUuid(payload.replacementId, 'roomSecurityNotice.canonicalPayload.replacementId');
  requireString(payload.actorUserId, 'roomSecurityNotice.canonicalPayload.actorUserId');
  requireUuid(payload.actorDeviceId, 'roomSecurityNotice.canonicalPayload.actorDeviceId');
  if (requireString(payload.actorDisplayName, 'roomSecurityNotice.canonicalPayload.actorDisplayName').length > ROOM_SECURITY_NOTICE_V1_DISPLAY_NAME_MAX_LENGTH) {
    throw invalidRoomSecurityNoticeRecord('room security notice actorDisplayName exceeds its version limit');
  }
  requireString(payload.affectedUserId, 'roomSecurityNotice.canonicalPayload.affectedUserId');
  requireUuid(payload.affectedDeviceId, 'roomSecurityNotice.canonicalPayload.affectedDeviceId');
  requireSafeInteger(payload.userIdentityGeneration, 'roomSecurityNotice.canonicalPayload.userIdentityGeneration', { min: 1 });
  requireString(payload.visibleNotice, 'roomSecurityNotice.canonicalPayload.visibleNotice');
  requireString(payload.createdAt, 'roomSecurityNotice.canonicalPayload.createdAt');
  return Object.freeze(payload);
}

const ROOM_SECURITY_NOTICE_PAYLOAD_READERS = Object.freeze({
  [ROOM_SECURITY_NOTICE_PAYLOAD_VERSION]: normalizeRoomSecurityNoticePayloadV1
});


function mapExternalJoinInfoFromGroupRow(row) {
  if (!row || row.external_join_id === null || row.external_join_id === undefined) {
    return null;
  }
  return {
    externalJoinId: String(row.external_join_id),
    roomId: String(row.room_id),
    mlsGroupId: encodeBase64Url(row.mls_group_id),
    epoch: Number(row.external_join_epoch),
    groupInfo: encodeBase64Url(row.external_join_group_info),
    ratchetTree: row.external_join_ratchet_tree === null ? null : encodeBase64Url(row.external_join_ratchet_tree),
    createdByDeviceId: String(row.external_join_created_by_device_id),
    createdAt: persistedIsoTimestamp(row.external_join_created_at, 'roomMlsGroup.externalJoinCreatedAt')
  };
}

function requireExternalJoinInfoFromGroupRow(row) {
  const externalJoinInfo = mapExternalJoinInfoFromGroupRow(row);
  if (!externalJoinInfo) {
    throw new Error('room conversation external join info is not available');
  }
  return externalJoinInfo;
}

function storedExternalJoinInfoMatchesRoomGroup({ group, externalJoinInfo, preparedContext }) {
  const mlsGroupId = encodeBase64Url(group.mls_group_id);
  const observed = observeRoomConversationMlsGroup({
    groupInfo: externalJoinInfo.groupInfo,
    ratchetTree: externalJoinInfo.ratchetTree,
    groupContext: preparedContext.groupContext,
    identityAuthority: preparedContext.identityAuthority
  });
  return observed.mlsGroupId === mlsGroupId && Number(observed.epoch) === Number(group.epoch);
}

async function requireNotReplacementOldDevice(trx, { serverProfileId, userId, deviceId, purpose }) {
  const intent = await trx
    .selectFrom('e2ee_identity_replacement_intents')
    .select(['replacement_id', 'old_device_ids_json'])
    .where('server_profile_id', '=', serverProfileId)
    .where('user_id', '=', userId)
    .where('status', '=', 'pending')
    .executeTakeFirst();
  if (!intent) {
    return;
  }
  const oldDeviceIds = fromJsonValueColumn(intent.old_device_ids_json, 'pending replacement oldDeviceIds');
  if (!Array.isArray(oldDeviceIds)) {
    throw new Error('pending identity replacement old-device snapshot is invalid');
  }
  if (oldDeviceIds.map(String).includes(String(deviceId))) {
    const error = createCodedError(
      ROOM_MLS_OLD_DEVICE_REPLACEMENT_PENDING_CODE,
      `${purpose}: device is being replaced by a pending identity replacement and cannot establish new room MLS membership`
    );
    error.details = {
      replacementId: String(intent.replacement_id),
      deviceId: String(deviceId)
    };
    throw error;
  }
}

async function trustedDeviceIsEligible(trx, { deviceId, serverProfileId }) {
  const row = await trx
    .selectFrom('e2ee_devices as device')
    .innerJoin('e2ee_user_identity_roots as root', (join) => join
      .onRef('root.user_id', '=', 'device.user_id')
      .on('root.server_profile_id', '=', serverProfileId)
      .on('root.is_active', '=', true))
    .select([
      'device.user_id as user_id',
      'device.device_label as device_label',
      'device.identity_public_key as identity_public_key',
      'device.public_credential as public_credential',
      'root.root_public_key as root_public_key',
      'root.generation as root_generation'
    ])
    .where('device.device_id', '=', deviceId)
    .where('device.trust_state', '=', 'trusted')
    .executeTakeFirst();
  if (!row) {
    return false;
  }
  const credential = decodePublicDeviceCredential(row.public_credential, 'trusted device publicCredential');
  // a trust_state='trusted' row joined to an ACTIVE identity root whose
  // stored credential fails its binding is an integrity fault, not an
  // ineligibility signal. Both callers run inside the MLS write transaction and
  // propagate coded errors, so the failure must surface instead of silently
  // downgrading the device to "not eligible".
  await verifyStoredDeviceCredentialBindingInTransaction(trx, credential, {
    serverProfileId,
    userId: String(row.user_id),
    deviceId,
    deviceLabel: String(row.device_label),
    identityPublicKey: encodeBase64Url(row.identity_public_key),
    rootPublicKey: String(row.root_public_key),
    rootGeneration: Number(row.root_generation),
    label: 'trusted device publicCredential'
  });
  return true;
}

function roomMlsApplicationSnapshotHash(replayPreparedContext) {
  return sha256Base64Url(Buffer.from(JSON.stringify(replayPreparedContext), 'utf8'));
}

async function upsertRoomMlsApplicationEventSnapshot(trx, {
  serverProfileId,
  roomId,
  mlsGroupId,
  forUpdate = false
}) {
  const mlsGroupIdText = encodeBase64Url(mlsGroupId);
  const replayPreparedContext = normalizePreparedRoomConversationContext(
    await buildPreparedRoomMlsRosterContext(trx, {
      serverProfileId,
      roomId,
      mlsGroupId: mlsGroupIdText,
      forUpdate
    }),
    { serverProfileId, roomId, mlsGroupId: mlsGroupIdText }
  );
  const snapshotHash = roomMlsApplicationSnapshotHash(replayPreparedContext);
  const activeDeviceCount = replayPreparedContext.identityAuthority.devices.length;
  const updatedAt = new Date();
  await trx
    .insertInto('e2ee_room_mls_application_event_snapshots')
    .values({
      room_id: roomId,
      mls_group_id: mlsGroupId,
      replay_prepared_context: toJsonColumn(replayPreparedContext),
      snapshot_hash: snapshotHash,
      active_device_count: activeDeviceCount,
      updated_at: updatedAt
    })
    .onConflict((oc) => oc.columns(['room_id', 'mls_group_id']).doUpdateSet({
      replay_prepared_context: toJsonColumn(replayPreparedContext),
      snapshot_hash: snapshotHash,
      active_device_count: activeDeviceCount,
      updated_at: updatedAt
    }))
    .execute();
  return {
    replayPreparedContext,
    snapshotHash,
    activeDeviceCount,
    updatedAt: updatedAt.toISOString()
  };
}

async function activeRoomMlsMemberExists(trx, { roomId, deviceId }) {
  const activeMember = await getActiveRoomMlsMembership(trx, { roomId, deviceId });
  return Boolean(activeMember);
}

async function getActiveRoomMlsMembership(trx, { roomId, deviceId, forUpdate = true }) {
  return await trx
    .selectFrom('e2ee_room_mls_members')
    .select(['mls_group_id', 'leaf_index', 'member_state', 'added_epoch'])
    .where('room_id', '=', roomId)
    .where('device_id', '=', deviceId)
    .where('member_state', '=', 'active')
    .$if(forUpdate, (query) => query.$call(lockForUpdate))
    .executeTakeFirst();
}

function mapRequesterRoomMlsMembership(row) {
  if (!row) {
    return null;
  }
  return {
    memberState: String(row.member_state),
    mlsGroupId: encodeBase64Url(row.mls_group_id),
    leafIndex: Number(row.leaf_index),
    addedEpoch: Number(row.added_epoch)
  };
}

function roomSecurityNoticeText({ noticeKind, actorDisplayName }) {
  if (noticeKind === ROOM_SECURITY_NOTICE_KIND_IDENTITY_REPLACEMENT) {
    return `Security notice: encrypted chat identity replacement rekey by ${actorDisplayName}.`;
  }
  throw new Error(`unsupported room security notice kind: ${noticeKind}`);
}

function canonicalRoomSecurityNoticePayload({
  serverProfileId,
  roomId,
  mlsGroupId,
  noticeKind,
  replacementId,
  actorUserId,
  actorDeviceId,
  actorDisplayName,
  affectedUserId,
  affectedDeviceId,
  userIdentityGeneration,
  createdAt
}) {
  const normalizedActorDisplayName = requireSecurityNoticeDisplayName(actorDisplayName, 'roomSecurityNotice.actorDisplayName');
  return canonicalObject({
    version: ROOM_SECURITY_NOTICE_PAYLOAD_VERSION,
    serverProfileId: requireString(serverProfileId, 'roomSecurityNotice.serverProfileId'),
    roomId: requireUuid(roomId, 'roomSecurityNotice.roomId'),
    mlsGroupId: requireBase64Url(mlsGroupId, 'roomSecurityNotice.mlsGroupId'),
    noticeKind: requireString(noticeKind, 'roomSecurityNotice.noticeKind'),
    replacementId: replacementId === null ? null : requireUuid(replacementId, 'roomSecurityNotice.replacementId'),
    actorUserId: requireString(actorUserId, 'roomSecurityNotice.actorUserId'),
    actorDeviceId: requireUuid(actorDeviceId, 'roomSecurityNotice.actorDeviceId'),
    actorDisplayName: normalizedActorDisplayName,
    affectedUserId: requireString(affectedUserId, 'roomSecurityNotice.affectedUserId'),
    affectedDeviceId: requireUuid(affectedDeviceId, 'roomSecurityNotice.affectedDeviceId'),
    userIdentityGeneration: requireSafeInteger(userIdentityGeneration, 'roomSecurityNotice.userIdentityGeneration', { min: 1 }),
    visibleNotice: roomSecurityNoticeText({
      noticeKind,
      actorDisplayName: normalizedActorDisplayName
    }),
    createdAt: isoTimestamp(createdAt, 'roomSecurityNotice.createdAt')
  }, ROOM_SECURITY_NOTICE_PAYLOAD_FIELDS, 'roomSecurityNotice.payload');
}

function mapRoomSecurityNoticeRow(row) {
  const columns = {
    serverProfileId: String(row.server_profile_id),
    roomId: String(row.room_id),
    mlsGroupId: encodeBase64Url(row.mls_group_id),
    noticeKind: requireString(row.notice_kind, 'roomSecurityNotice.noticeKind'),
    replacementId: row.replacement_id === null || row.replacement_id === undefined ? null : String(row.replacement_id),
    actorUserId: String(row.actor_user_id),
    actorDeviceId: String(row.actor_device_id),
    actorDisplayName: String(row.actor_display_name),
    affectedUserId: String(row.affected_user_id),
    affectedDeviceId: String(row.affected_device_id),
    userIdentityGeneration: Number(row.user_identity_generation),
    createdAt: persistedIsoTimestamp(row.created_at, 'roomSecurityNotice.createdAt')
  };
  const stored = fromJsonValueColumn(row.canonical_payload_json, 'room security notice canonical payload');
  assertPlainObject(stored, 'roomSecurityNotice.canonicalPayload');
  const version = requireString(stored.version, 'roomSecurityNotice.canonicalPayload.version');
  if (!Object.hasOwn(ROOM_SECURITY_NOTICE_PAYLOAD_READERS, version)) {
    throw invalidRoomSecurityNoticeRecord('room security notice version is not supported');
  }
  const payload = ROOM_SECURITY_NOTICE_PAYLOAD_READERS[version](stored);
  for (const [field, value] of Object.entries(columns)) {
    if (payload[field] !== value) {
      throw invalidRoomSecurityNoticeRecord(`room security notice ${field} does not match its row`);
    }
  }
  return Object.freeze({
    noticeId: requireUuid(row.notice_id, 'roomSecurityNotice.noticeId'),
    serverProfileId: payload.serverProfileId,
    roomId: payload.roomId,
    mlsGroupId: payload.mlsGroupId,
    noticeKind: payload.noticeKind,
    replacementId: payload.replacementId,
    actorUserId: payload.actorUserId,
    actorDeviceId: payload.actorDeviceId,
    actorDisplayName: payload.actorDisplayName,
    affectedUserId: payload.affectedUserId,
    affectedDeviceId: payload.affectedDeviceId,
    userIdentityGeneration: payload.userIdentityGeneration,
    visibleNotice: payload.visibleNotice,
    canonicalPayload: Object.freeze(payload),
    deviceSignature: row.device_signature === null || row.device_signature === undefined
      ? null
      : requireBase64Url(row.device_signature, 'roomSecurityNotice.deviceSignature'),
    createdAt: payload.createdAt
  });
}

async function listActiveRoomMlsMembers(trx, { serverProfileId, roomId, mlsGroupId, forUpdate = false, replacementPendingDevice = null }) {
  if (mlsGroupId === null) {
    return [];
  }
  const replacementDeviceId = replacementPendingDevice === null
    ? null
    : requireUuid(replacementPendingDevice.deviceId, 'replacementPendingDevice.deviceId');
  let query = trx
    .selectFrom('e2ee_room_mls_members as member')
    .innerJoin('e2ee_devices as device', 'device.device_id', 'member.device_id')
    .leftJoin('e2ee_user_identity_roots as root', (join) => join
      .onRef('root.user_id', '=', 'member.user_id')
      .on('root.server_profile_id', '=', serverProfileId)
      .on('root.is_active', '=', true))
    .select([
      'member.user_id as user_id',
      'member.device_id as device_id',
      'member.leaf_index as leaf_index',
      'device.trust_state as trust_state',
      'device.public_credential as public_credential',
      'root.root_public_key as identity_root_public_key',
      'root.generation as identity_root_generation'
    ])
    .where('member.room_id', '=', roomId)
    .where('member.mls_group_id', '=', decodeBase64Url('mlsGroupId', mlsGroupId))
    .where('member.member_state', '=', 'active')
    .where('member.leaf_index', 'is not', null)
    .$if(forUpdate, (builder) => builder.$call(lockForUpdate))
    .orderBy('member.leaf_index', 'asc');
  const rows = await query.execute();
  const seenLeafIndexes = new Set();
  return rows.map((row, index) => {
    const leafIndex = requireSafeInteger(row.leaf_index, `activeMembers[${index}].leafIndex`);
    if (seenLeafIndexes.has(leafIndex)) {
      throw new Error('activeMembers leafIndex values must be unique');
    }
    seenLeafIndexes.add(leafIndex);
    const deviceId = requireUuid(row.device_id, `activeMembers[${index}].deviceId`);
    const isReplacementPendingMember = replacementPendingDevice !== null && deviceId === replacementDeviceId;
    const trustState = requireString(row.trust_state, `activeMembers[${index}].trustState`);
    if (!MLS_IDENTITY_AUTHORITY_TRUST_STATES.has(trustState)) {
      throw new Error(`activeMembers[${index}].trustState is not supported`);
    }
    const credential = isReplacementPendingMember
      ? canonicalDeviceCredentialDto(replacementPendingDevice.credential)
      : canonicalDeviceCredentialDto(decodePublicDeviceCredential(row.public_credential, `activeMembers[${index}].credential`));
    if (credential.serverProfileId !== serverProfileId || credential.userId !== String(row.user_id) || credential.deviceId !== deviceId) {
      throw new Error(`activeMembers[${index}].credential does not match member row`);
    }
    return {
      userId: requireString(row.user_id, `activeMembers[${index}].userId`),
      deviceId,
      leafIndex,
      identityRootPublicKey: isReplacementPendingMember
        ? requireString(
          replacementPendingDevice.userIdentityPublicKey,
          `activeMembers[${index}].identityRootPublicKey`
        )
        : credential.userIdentityPublicKey,
      identityRootGeneration: isReplacementPendingMember
        ? requireSafeInteger(
          replacementPendingDevice.userIdentityGeneration,
          `activeMembers[${index}].identityRootGeneration`,
          { min: 1 }
        )
        : requireSafeInteger(credential.userIdentityGeneration, `activeMembers[${index}].identityRootGeneration`, { min: 1 })
    };
  });
}

async function listActiveRoomMlsMemberDevicesForRooms({ roomIds, excludeUserId = null } = {}) {
  assertDeliveryPersistenceReady();
  if (!Array.isArray(roomIds) || roomIds.length === 0) {
    return [];
  }
  const normalizedRoomIds = [...new Set(roomIds.map((roomId, index) => requireUuid(roomId, `roomIds[${index}]`)))].sort();
  const normalizedExcludeUserId = excludeUserId === null ? null : requireString(excludeUserId, 'excludeUserId');
  const rows = await db()
    .selectFrom('e2ee_room_mls_members as member')
    .innerJoin('e2ee_devices as device', 'device.device_id', 'member.device_id')
    .select([
      'member.room_id as room_id',
      'member.user_id as user_id',
      'member.device_id as device_id',
      'member.leaf_index as leaf_index'
    ])
    .where('member.room_id', 'in', normalizedRoomIds)
    .where('member.member_state', '=', 'active')
    .where('member.leaf_index', 'is not', null)
    .where('device.trust_state', '=', 'trusted')
    .$if(normalizedExcludeUserId !== null, (query) => query.where('member.user_id', '!=', normalizedExcludeUserId))
    .orderBy('member.room_id', 'asc')
    .orderBy('member.user_id', 'asc')
    .orderBy('member.device_id', 'asc')
    .execute();
  const members = [];
  for (const [index, row] of rows.entries()) {
    const roomId = requireUuid(row.room_id, `activeRoomMlsMemberDevices[${index}].roomId`);
    const userId = requireString(row.user_id, `activeRoomMlsMemberDevices[${index}].userId`);
    let access = null;
    try {
      access = await requireRoomAccess({
        userId,
        roomId,
        action: 'read',
        surface: 'e2ee_room_mls_member_devices_for_identity_fanout'
      });
    } catch (error) {
      if (error?.code === 'CONVERSATION_ACCESS_DENIED') {
        continue;
      }
      throw error;
    }
    members.push({
      roomId,
      userId,
      deviceId: requireUuid(row.device_id, `activeRoomMlsMemberDevices[${index}].deviceId`),
      leafIndex: requireSafeInteger(row.leaf_index, `activeRoomMlsMemberDevices[${index}].leafIndex`),
      membershipGeneration: access.policy?.roomIsPrivate === true ? Number(access.policy.membershipGeneration) : null
    });
  }
  return members;
}

       function filterPreparedRoomConversationContextForRosterPage(preparedContext, activeMembersPage) {
  if (preparedContext === null) {
    return null;
  }
  const pageDeviceIds = new Set(activeMembersPage.map((member) => member.deviceId));
  const authorityDevices = preparedContext.identityAuthority.devices
    .filter((device) => pageDeviceIds.has(device.deviceId))
    .sort(compareAuthorityDevices);
  const authorityDeviceIds = new Set(authorityDevices.map((device) => device.deviceId));
  const missingDeviceIds = Array.from(pageDeviceIds)
    .filter((deviceId) => !authorityDeviceIds.has(deviceId));
  if (missingDeviceIds.length > 0) {
    throw new Error(`preparedContext is missing active roster page device(s): ${missingDeviceIds.join(',')}`);
  }
  const authorityUserIds = new Set(authorityDevices.map((device) => device.userId));
  const users = preparedContext.users
    .map((user) => ({
      userId: user.userId,
      userIdentityPublicKey: user.userIdentityPublicKey,
      devices: user.devices
        .filter((device) => pageDeviceIds.has(device.deviceId))
        .sort((left, right) => compareCanonicalStrings(left.deviceId, right.deviceId))
    }))
    .filter((user) => user.devices.length > 0 || authorityUserIds.has(user.userId))
    .sort((left, right) => compareCanonicalStrings(left.userId, right.userId));
  return {
    groupContext: preparedContext.groupContext,
    identityAuthority: {
      serverProfileId: preparedContext.identityAuthority.serverProfileId,
      roomId: preparedContext.identityAuthority.roomId,
      revokedCertificates: preparedContext.identityAuthority.revokedCertificates,
      revokedDeviceIds: preparedContext.identityAuthority.revokedDeviceIds,
      devices: authorityDevices
    },
    users
  };
}

export async function loadGenesisCreatorAuthorityDevice(trx, { serverProfileId, roomId, mlsGroupId }) {
  const groupRow = await trx
    .selectFrom('e2ee_conversation_groups')
    .select(['created_by_device_id'])
    .where('room_id', '=', roomId)
    .where('mls_group_id', '=', decodeBase64Url('mlsGroupId', mlsGroupId))
    .executeTakeFirst();
  if (!groupRow) {
    return null;
  }
  const creatorDeviceId = String(groupRow.created_by_device_id);
  const creatorRow = await trx
    .selectFrom('e2ee_device_authority_records')
    .select(['device_id', 'user_id', 'public_credential', 'signing_public_key', 'root_generation', 'lifecycle_state'])
    .where('device_id', '=', creatorDeviceId)
    .executeTakeFirst();
  if (!creatorRow) {
    return null;
  }
  const creatorUserId = String(creatorRow.user_id);
  const creatorTrustState = requireString(creatorRow.lifecycle_state, `room MLS creator device ${creatorDeviceId}.trustState`);
  if (!MLS_IDENTITY_AUTHORITY_TRUST_STATES.has(creatorTrustState) && creatorTrustState !== 'retired') {
    throw new Error(`room MLS creator device ${creatorDeviceId} has unsupported trust_state`);
  }
  const creatorCredential = decodePublicDeviceCredential(creatorRow.public_credential, `room MLS creator device ${creatorDeviceId}`);
  if (
    creatorCredential.serverProfileId !== serverProfileId ||
    creatorCredential.userId !== creatorUserId ||
    creatorCredential.deviceId !== creatorDeviceId ||
    creatorCredential.userIdentityGeneration !== Number(creatorRow.root_generation) ||
    creatorCredential.deviceIdentityPublicKey !== encodeBase64Url(creatorRow.signing_public_key)
  ) {
    throw new Error(`room MLS creator device ${creatorDeviceId} credential does not match its device row`);
  }
  const creatorCredentialDto = canonicalDeviceCredentialDto(creatorCredential);
  const continuityRows = await trx
    .selectFrom('e2ee_device_authority_records')
    .select(['device_id', 'public_credential', 'root_generation'])
    .where('user_id', '=', creatorUserId)
    .orderBy('root_generation', 'asc')
    .orderBy('device_id', 'asc')
    .execute();
  const continuityByGeneration = new Map();
  for (const row of continuityRows) {
    const credential = decodePublicDeviceCredential(
      row.public_credential,
      `room MLS creator continuity device ${String(row.device_id)}`
    );
    if (
      credential.serverProfileId !== serverProfileId
      || credential.userId !== creatorUserId
      || credential.deviceId !== String(row.device_id)
      || credential.userIdentityGeneration !== Number(row.root_generation)
    ) {
      throw new Error(`room MLS creator continuity device ${String(row.device_id)} credential does not match its authority row`);
    }
    if (!continuityByGeneration.has(credential.userIdentityGeneration)) {
      continuityByGeneration.set(credential.userIdentityGeneration, canonicalDeviceCredentialDto(credential));
    }
  }
  return {
    userId: creatorUserId,
    deviceId: creatorDeviceId,
    credential: creatorCredentialDto,
    deviceSigningPublicKey: creatorCredentialDto.deviceIdentityPublicKey,
    userIdentityPublicKey: creatorCredentialDto.userIdentityPublicKey,
    userIdentityGeneration: creatorCredentialDto.userIdentityGeneration,
    trustState: creatorTrustState,
    continuityCredentials: [...continuityByGeneration.values()]
  };
}

async function syncRoomMlsMembers(trx, { roomId, mlsGroupId, members, epoch, replacementPendingDeviceId = null, rejoinedDeviceId = null }) {
  assertAuthorityWriteTransaction(trx);
  const authority = roomAuthorityDomains.get(trx);
  if (!authority || authority.roomId !== roomId) throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room roster mutation requires its validated authority turn');
  await assertRoomTurnExclusiveInTransaction(trx, { roomId, transitionId: authority.transitionId });
  const activeRows = await trx
    .selectFrom('e2ee_room_mls_members')
    .select(['device_id', 'user_id'])
    .where('room_id', '=', roomId)
    .where('mls_group_id', '=', mlsGroupId)
    .where('member_state', '=', 'active')
    .$call(lockForUpdate)
    .execute();
  const activeDeviceIds = new Set(activeRows.map((row) => String(row.device_id)));
  const serverProfileId = await getServerProfileIdInTransaction(trx);
  const nextDeviceIds = new Set(members.map((member) => member.deviceId));
  const removedRows = activeRows.filter((row) => !nextDeviceIds.has(String(row.device_id)));
  if (removedRows.length) {
    await captureRoomSecurityMutationInTransaction(trx, { roomIds: [roomId], transitionId: authority.transitionId });
    stopDeviceForwardingAfterCommit(trx, {
      devices: removedRows.map((row) => ({ roomId, userId: String(row.user_id), deviceId: String(row.device_id) })),
      reason: 'room-mls-leaf-removed'
    });
  }
  for (const row of activeRows) {
    const deviceId = String(row.device_id);
    if (nextDeviceIds.has(deviceId)) {
      continue;
    }
    await trx
      .updateTable('e2ee_room_mls_members')
      .set({
        member_state: 'removed',
        removed_epoch: epoch,
        removal_required_reason: null,
        updated_at: new Date()
      })
      .where('room_id', '=', roomId)
      .where('device_id', '=', deviceId)
      .execute();
  }
  for (const member of members) {
    if (replacementPendingDeviceId !== null && member.deviceId === replacementPendingDeviceId) {
      const pending = await trx
        .selectFrom('e2ee_devices')
        .select(['device_id'])
        .where('device_id', '=', replacementPendingDeviceId)
        .where('user_id', '=', member.userId)
        .where('trust_state', '=', 'replacement_pending')
        .executeTakeFirst();
      if (!pending) {
        throw new Error('observed replacement pending room MLS member is not the replacement device');
      }
    } else {
      if (!activeDeviceIds.has(member.deviceId)) {
        await requireNotReplacementOldDevice(trx, {
          serverProfileId,
          userId: member.userId,
          deviceId: member.deviceId,
          purpose: 'observed room MLS member'
        });
      }
      const trusted = await trustedDeviceIsEligible(trx, {
        serverProfileId,
        deviceId: member.deviceId
      });
      if (!trusted && !activeDeviceIds.has(member.deviceId)) {
        await requireTrustedDevice(trx, {
          serverProfileId,
          userId: member.userId,
          deviceId: member.deviceId,
          purpose: 'observed room MLS member'
        });
      }
    }
    const upsertPatch = {
      mls_group_id: mlsGroupId,
      user_id: member.userId,
      leaf_index: member.leafIndex,
      member_state: 'active',
      removed_epoch: null,
      updated_at: new Date()
    };
    const rejoined = rejoinedDeviceId !== null && member.deviceId === rejoinedDeviceId;
    if (rejoined || !activeDeviceIds.has(member.deviceId)) {
      upsertPatch.removal_required_reason = null;
      upsertPatch.added_epoch = epoch;
    }
    await trx
      .insertInto('e2ee_room_mls_members')
      .values({
        room_id: roomId,
        mls_group_id: mlsGroupId,
        device_id: member.deviceId,
        user_id: member.userId,
        leaf_index: member.leafIndex,
        member_state: 'active',
        added_epoch: epoch,
        removed_epoch: null,
        updated_at: new Date()
      })
      .onConflict((oc) => oc.columns(['room_id', 'device_id']).doUpdateSet(upsertPatch))
      .execute();
  }
  await upsertRoomMlsApplicationEventSnapshot(trx, {
    serverProfileId,
    roomId,
    mlsGroupId
  });
}

async function currentRoomMlsGroupId(trx, roomId) {
  const group = await trx.selectFrom('e2ee_conversation_groups').select('mls_group_id').where('room_id', '=', roomId).executeTakeFirst();
  return group ? group.mls_group_id : null;
}

function activeRoomLeafRows(trx, { roomId, mlsGroupId }) {
  return trx
    .selectFrom('e2ee_room_mls_members as member')
    .innerJoin('e2ee_devices as device', 'device.device_id', 'member.device_id')
    .where('member.room_id', '=', roomId)
    .where('member.mls_group_id', '=', mlsGroupId)
    .where('member.member_state', '=', 'active')
    .where('member.leaf_index', 'is not', null);
}

function ownerRemovableLeaf(eb) {
  return eb.and([
    eb('device.trust_state', 'in', ['revocation_pending', 'revoked']),
    eb.not(eb.exists(eb.selectFrom('e2ee_identity_replacement_intents as intent')
      .select('intent.replacement_id')
      .whereRef('intent.user_id', '=', 'member.user_id')
      .where('intent.status', '=', 'pending')))
  ]);
}

function pendingRoomLeafRemovalRows(trx, { roomId, mlsGroupId, committerUserId }) {
  return activeRoomLeafRows(trx, { roomId, mlsGroupId })
    .where((eb) => eb.or([
      eb('member.removal_required_reason', '=', 'access_revoked'),
      eb.and([eb('member.user_id', '=', requireString(committerUserId, 'committerUserId')), ownerRemovableLeaf(eb)])
    ]));
}

function mapPendingRoomLeafRemovalRow(row) {
  return {
    deviceId: String(row.device_id),
    userId: String(row.user_id),
    leafIndex: requireSafeInteger(Number(row.leaf_index), 'pendingRoomLeafRemovals.leafIndex')
  };
}

async function listPendingRoomLeafRemovalsInTransaction(trx, { roomId, requesterUserId, limit }) {
  const mlsGroupId = await currentRoomMlsGroupId(trx, roomId);
  if (mlsGroupId === null) return [];
  const rows = await pendingRoomLeafRemovalRows(trx, { roomId, mlsGroupId, committerUserId: requesterUserId })
    .select(['member.device_id as device_id', 'member.user_id as user_id', 'member.leaf_index as leaf_index'])
    .orderBy('member.leaf_index', 'asc')
    .limit(requireSafeInteger(limit, 'pendingRoomLeafRemovals.limit', { min: 1 }))
    .execute();
  return rows.map(mapPendingRoomLeafRemovalRow);
}

async function listRoomLeafRemovalDemandsInTransaction(trx, { roomId }) {
  const mlsGroupId = await currentRoomMlsGroupId(trx, roomId);
  if (mlsGroupId === null) return [];
  const rows = await activeRoomLeafRows(trx, { roomId, mlsGroupId })
    .where((eb) => eb.or([eb('member.removal_required_reason', '=', 'access_revoked'), ownerRemovableLeaf(eb)]))
    .select(['member.user_id as user_id', 'member.removal_required_reason as removal_required_reason', sql`count(*)`.as('pending_count')])
    .groupBy(['member.user_id', 'member.removal_required_reason'])
    .orderBy('member.user_id', 'asc')
    .execute();
  return rows.map((row) => ({
    userId: String(row.user_id), ownerOnly: row.removal_required_reason !== 'access_revoked',
    pendingCount: requireSafeInteger(Number(row.pending_count), 'roomLeafRemovalDemands.pendingCount', { min: 1 })
  }));
}

async function listPendingRoomSelfLeavesInTransaction(trx, { roomId, limit }) {
  const mlsGroupId = await currentRoomMlsGroupId(trx, roomId);
  if (mlsGroupId === null) return [];
  const rows = await withOperationProtectedTableScope({
    reason: 'mlsLifecycleKernel.listPendingRoomSelfLeaves',
    tables: ['private_room_pending_self_removes', 'private_room_members'],
    actions: ['select']
  }, () => trx.selectFrom('private_room_pending_self_removes as pending')
    .innerJoin('private_room_members as member', (join) => join
      .onRef('member.room_id', '=', 'pending.room_id')
      .onRef('member.user_id', '=', 'pending.user_id')
      .onRef('member.membership_generation', '=', 'pending.membership_generation'))
    .select(['pending.user_id as user_id', 'pending.membership_generation as membership_generation', 'pending.pending_self_remove_id as pending_self_remove_id'])
    .where('pending.room_id', '=', roomId)
    .where('pending.status', '=', 'pending')
    .where('member.membership_lifecycle_state', '=', 'pending_leave')
    .where(({ exists, selectFrom }) => exists(selectFrom('e2ee_room_mls_members as leaf')
      .select('leaf.device_id')
      .whereRef('leaf.room_id', '=', 'pending.room_id')
      .whereRef('leaf.user_id', '=', 'pending.user_id')
      .where('leaf.mls_group_id', '=', mlsGroupId)
      .where('leaf.member_state', '=', 'active')
      .where('leaf.leaf_index', 'is not', null)))
    .execute());
  const leavers = new Map();
  for (const row of rows) {
    const userId = String(row.user_id);
    if (!leavers.has(userId)) leavers.set(userId, { userId,
      membershipGeneration: requireSafeInteger(Number(row.membership_generation), 'pendingSelfLeave.membershipGeneration', { min: 1 }),
      pendingSelfRemoveIds: [] });
    leavers.get(userId).pendingSelfRemoveIds.push(String(row.pending_self_remove_id));
  }
  return [...leavers.values()].sort((left, right) => compareCanonicalStrings(left.userId, right.userId))
    .slice(0, requireSafeInteger(limit, 'pendingSelfLeaves.limit', { min: 1 }))
    .map(leaver => ({ ...leaver, pendingSelfRemoveIds: leaver.pendingSelfRemoveIds.sort(compareCanonicalStrings) }));
}

async function hasPendingSelfRemoveRowsInTransaction(trx, { roomId, pendingSelfRemoveIds }) {
  const row = await withOperationProtectedTableScope({
    reason: 'mlsLifecycleKernel.hasPendingSelfRemoveRows',
    tables: ['private_room_pending_self_removes'],
    actions: ['select']
  }, () => trx.selectFrom('private_room_pending_self_removes').select('pending_self_remove_id')
    .where('room_id', '=', roomId).where('pending_self_remove_id', 'in', pendingSelfRemoveIds).where('status', '=', 'pending').executeTakeFirst());
  return Boolean(row);
}

async function isPendingRoomLeafRemovalTargetInTransaction(trx, { roomId, targetDeviceId, committerUserId }) {
  const mlsGroupId = await currentRoomMlsGroupId(trx, roomId);
  if (mlsGroupId === null) return false;
  return Boolean(await pendingRoomLeafRemovalRows(trx, { roomId, mlsGroupId, committerUserId })
    .select('member.device_id')
    .where('member.device_id', '=', targetDeviceId)
    .executeTakeFirst());
}

async function roomHasAccessRevokedLeafInTransaction(trx, { roomId }) {
  const mlsGroupId = await currentRoomMlsGroupId(trx, roomId);
  if (mlsGroupId === null) return false;
  const row = await trx
    .selectFrom('e2ee_room_mls_members')
    .select('device_id')
    .where('room_id', '=', roomId)
    .where('mls_group_id', '=', mlsGroupId)
    .where('member_state', '=', 'active')
    .where('removal_required_reason', '=', 'access_revoked')
    .executeTakeFirst();
  return Boolean(row);
}

async function roomHasPendingLeafRemovalInTransaction(trx, { roomId }) {
  if (await roomHasAccessRevokedLeafInTransaction(trx, { roomId })) return true;
  return await withOperationProtectedTableScope({ reason: 'roomAuthority.selfUpdatePendingRemoval', tables: ['private_room_pending_self_removes'], actions: ['select'] }, async () => Boolean(await trx
    .selectFrom('private_room_pending_self_removes').select('pending_self_remove_id')
    .where('room_id', '=', roomId).where('status', '=', 'pending').executeTakeFirst()));
}

async function expireOpenApplicationEventSequenceReservationsForGroup(trx, {
  roomId,
  mlsGroupId,
  exceptReservationId = null
}) {
  let query = trx
    .updateTable('e2ee_application_event_sequence_reservations')
    .set({ expired_at: new Date() })
    .where('room_id', '=', roomId)
    .where('mls_group_id', '=', mlsGroupId)
    .where('consumed_at', 'is', null)
    .where('expired_at', 'is', null);
  if (exceptReservationId !== null) {
    query = query.where('reservation_id', '!=', exceptReservationId);
  }
  const expired = await query.executeTakeFirst();
  if (Number(expired.numUpdatedRows) > 0) wakeRoomAuthorityQueueInTransaction(trx, { roomId, cause: 'reservation' });
}

async function markRoomLeavesForRemovalInTransaction(trx, { roomId, userIds }) {
  assertAuthorityWriteTransaction(trx);
  const mlsGroupId = await currentRoomMlsGroupId(trx, roomId);
  if (mlsGroupId === null || userIds.length === 0) return;
  await trx
    .updateTable('e2ee_room_mls_members')
    .set({ removal_required_reason: 'access_revoked', updated_at: new Date() })
    .where('room_id', '=', roomId)
    .where('mls_group_id', '=', mlsGroupId)
    .where('member_state', '=', 'active')
    .where('user_id', 'in', [...new Set(userIds)].sort())
    .where('removal_required_reason', 'is', null)
    .execute();
  await expireOpenApplicationEventSequenceReservationsForGroup(trx, { roomId, mlsGroupId });
  const { schedulePendingRoomLeafRemovalPublication } = await import('./deviceLeafRemoval.js');
  schedulePendingRoomLeafRemovalPublication(trx, { roomIds: [roomId] });
}

async function keepRoomLeavesOfRegrantedUsersInTransaction(trx, { roomId, userIds }) {
  assertAuthorityWriteTransaction(trx);
  const mlsGroupId = await currentRoomMlsGroupId(trx, roomId);
  if (mlsGroupId === null || userIds.length === 0) return;
  await trx
    .updateTable('e2ee_room_mls_members')
    .set({ removal_required_reason: null, updated_at: new Date() })
    .where('room_id', '=', roomId)
    .where('mls_group_id', '=', mlsGroupId)
    .where('member_state', '=', 'active')
    .where('user_id', 'in', [...new Set(userIds)].sort())
    .where('removal_required_reason', '=', 'access_revoked')
    .execute();
}

async function requireActiveRoomMlsDevice(trx, { roomId, mlsGroupId, userId, deviceId }) {
  const row = await trx
    .selectFrom('e2ee_room_mls_members as member')
    .innerJoin('e2ee_devices as device', 'device.device_id', 'member.device_id')
    .select(['member.device_id'])
    .where('member.room_id', '=', roomId)
    .where('member.mls_group_id', '=', mlsGroupId)
    .where('member.user_id', '=', userId)
    .where('member.device_id', '=', deviceId)
    .where('member.member_state', '=', 'active')
    .where('device.trust_state', '=', 'trusted')
    .executeTakeFirst();
  if (!row) {
    throw createCodedError(ROOM_MLS_MEMBERSHIP_REQUIRED_CODE, 'senderDeviceId is not an active room MLS member');
  }
  return row;
}

async function requireActiveRoomMlsMember(trx, { roomId, deviceId }) {
  if (!await activeRoomMlsMemberExists(trx, { roomId, deviceId })) {
    throw createCodedError(ROOM_MLS_MEMBERSHIP_REQUIRED_CODE, 'active room MLS membership is required');
  }
}

async function deliveryDevicesForEvent(trx, {
  roomId,
  mlsGroupId,
  eventEpoch,
  recipientDeviceId = null,
  allowedTransitionalDeviceIds = [],
  senderUserIdOnly = null
}) {
  const normalizedEventEpoch = requireSafeInteger(eventEpoch, 'eventEpoch');
  const transitionalDeviceIds = [...new Set(
    (Array.isArray(allowedTransitionalDeviceIds) ? allowedTransitionalDeviceIds : [])
      .map((deviceId, index) => requireUuid(deviceId, `allowedTransitionalDeviceIds[${index}]`))
  )].sort(compareCanonicalStrings);
  const transitionalDevicePredicate = transitionalDeviceIds.length === 0
    ? null
    : sql`member.device_id IN (${sql.join(transitionalDeviceIds)})`;
  let query = trx
    .selectFrom('e2ee_room_mls_members as member')
    .innerJoin('e2ee_devices as device', 'device.device_id', 'member.device_id')
    .innerJoin('rooms as room', 'room.id', 'member.room_id')
    .leftJoin('private_room_members as private_member', (join) => join
      .onRef('private_member.room_id', '=', 'member.room_id')
      .onRef('private_member.user_id', '=', 'member.user_id')
      .on('private_member.membership_lifecycle_state', '=', 'active'))
    .select([
      'member.user_id as user_id',
      'member.device_id as device_id',
      'member.removal_required_reason as removal_required_reason',
      sql`CASE WHEN ${isPostgres() ? sql`room.is_private IS TRUE` : sql`COALESCE(room.is_private, 0) = 1`} THEN private_member.membership_generation ELSE NULL END`.as('membership_generation')
    ])
    .where('member.room_id', '=', roomId)
    .where('member.mls_group_id', '=', mlsGroupId)
    .where(sql`(member.added_epoch <= ${normalizedEventEpoch}${transitionalDevicePredicate === null ? sql`` : sql` OR ${transitionalDevicePredicate}`})`)
    .where(sql`(member.removed_epoch IS NULL OR member.removed_epoch > ${normalizedEventEpoch})`)
    .where(sql`(device.trust_state = 'trusted'${transitionalDevicePredicate === null ? sql`` : sql` OR (${transitionalDevicePredicate} AND device.trust_state = 'replacement_pending')`})`)
    .where('device.public_credential', 'is not', null)
    .where('device.identity_public_key', 'is not', null)
    .$if(isPostgres(), (builder) => builder.where(sql`(room.is_private IS FALSE OR private_member.membership_generation IS NOT NULL)`))
    .$if(isSqlite(), (builder) => builder.where(sql`(COALESCE(room.is_private, 0) = 0 OR private_member.membership_generation IS NOT NULL)`))
    .orderBy('member.device_id', 'asc');
  if (recipientDeviceId !== null) {
    query = query.where('member.device_id', '=', recipientDeviceId);
  }
  if (senderUserIdOnly !== null) {
    query = query.where('member.user_id', '=', senderUserIdOnly);
  }
  const rows = await withOperationProtectedTableScope({
    reason: 'e2eeDeliveryDb.deliveryDevicesForEvent.privateRoomMembershipGeneration',
    tables: ['private_room_members'],
    actions: ['select']
  }, () => query.execute());
  const deliverable = [];
  for (const row of rows) {
    const access = await evaluateRoomAccess({
      userId: String(row.user_id),
      roomId,
      action: 'read',
      surface: 'e2ee_room_delivery_devices',
      queryDb: trx
    });
    if (access.allowed || (row.removal_required_reason === null && access.reason !== 'room_member_removed')) deliverable.push({ row, liveFanout: access.allowed });
  }
  if (recipientDeviceId !== null && (deliverable.length !== 1 || !deliverable[0].liveFanout)) {
    throw new Error('recipientDeviceId is not an active trusted room MLS member for the event epoch');
  }
  return deliverable.map(({ row, liveFanout }) => ({
    userId: String(row.user_id),
    deviceId: String(row.device_id),
    membershipGeneration: row.membership_generation === null || row.membership_generation === undefined
      ? null
      : Number(row.membership_generation),
    liveFanout
  }));
}

async function insertDeliveryRowsForDevices(trx, { eventId, devices, senderDeviceId = null }) {
  if (devices.length === 0) {
    throw createCodedError('E2EE_MAILBOX_TARGETS_EMPTY', 'durable room event has no mailbox targets');
  }
  const enqueuedAt = new Date();
  const insertedRows = await trx
    .insertInto('e2ee_device_mailbox')
    .values(devices.map((device) => ({
      event_id: eventId,
      user_id: device.userId,
      device_id: device.deviceId,
      membership_generation: device.membershipGeneration === undefined ? null : device.membershipGeneration,
      enqueued_at: enqueuedAt,
      read_at: senderDeviceId !== null && device.deviceId === senderDeviceId ? enqueuedAt : null
    })))
    .returning(['event_id', 'device_id'])
    .execute();
  if (insertedRows.length !== devices.length) {
    throw createCodedError('E2EE_MAILBOX_INSERT_COUNT_MISMATCH', 'mailbox insert row count did not match target device count');
  }
  return insertedRows.length;
}

async function lockRoomEventDeviceForeignKeysInOrder(trx, {
  senderDeviceId,
  recipientDeviceId = null,
  deliveryDevices = []
}) {
  const deviceIds = [...new Set([
    senderDeviceId,
    recipientDeviceId,
    ...deliveryDevices.map((device) => device.deviceId)
  ].filter((deviceId) => deviceId !== null))].sort(compareCanonicalStrings);
  if (!isPostgres() || deviceIds.length === 0) {
    return deviceIds;
  }
  const rows = await trx
    .selectFrom('e2ee_devices')
    .select(['device_id'])
    .where('device_id', 'in', deviceIds)
    .orderBy('device_id', 'asc')
    .forKeyShare()
    .execute();
  if (rows.length !== deviceIds.length) {
    throw new Error('room event references an unknown E2EE device');
  }
  return deviceIds;
}

function filterCurrentDeliveryGeneration(query, access, deliveryAlias = 'delivery') {
  const membershipGeneration = deliveryMembershipGeneration(access);
  if (membershipGeneration === null) {
    return query;
  }
  if (!Number.isSafeInteger(membershipGeneration) || membershipGeneration < 1) {
    throw new Error('private room delivery access requires membershipGeneration');
  }
  return query.where(`${deliveryAlias}.membership_generation`, '=', membershipGeneration);
}

function filterReplayPreparedContextToRoomMemberDevices(preparedContext, memberDeviceIds) {
  const devices = preparedContext.identityAuthority.devices
    .filter((device) => memberDeviceIds.has(device.deviceId));
  const authorityUserIds = new Set(devices.map((device) => device.userId));
  const users = preparedContext.users
    .map((user) => ({
      userId: user.userId,
      userIdentityPublicKey: user.userIdentityPublicKey,
      devices: user.devices.filter((device) => memberDeviceIds.has(device.deviceId))
    }))
    .filter((user) => user.devices.length > 0 || authorityUserIds.has(user.userId));
  return {
    groupContext: preparedContext.groupContext,
    identityAuthority: {
      serverProfileId: preparedContext.identityAuthority.serverProfileId,
      roomId: preparedContext.identityAuthority.roomId,
      revokedCertificates: preparedContext.identityAuthority.revokedCertificates,
      revokedDeviceIds: preparedContext.identityAuthority.revokedDeviceIds,
      devices
    },
    users
  };
}

async function listRoomMlsMemberDeviceIdSet(trx, { roomId, mlsGroupId }) {
  const rows = await trx
    .selectFrom('e2ee_room_mls_members')
    .select(['device_id'])
    .distinct()
    .where('room_id', '=', roomId)
    .where('mls_group_id', '=', mlsGroupId)
    .execute();
  return new Set(rows.map((row) => String(row.device_id)));
}

function mapReplayPreparedContextForEventRow(row, { identityAuthorityCollector = null, memberDeviceIds = null } = {}) {
  let replayPreparedContext = normalizePreparedRoomConversationContext(
    fromJsonColumn(row.replay_prepared_context, 'e2ee_group_events.replay_prepared_context'),
    {
      serverProfileId: String(row.server_profile_id),
      roomId: String(row.room_id),
      mlsGroupId: encodeBase64Url(row.mls_group_id)
    }
  );
  if (memberDeviceIds !== null) {
    replayPreparedContext = filterReplayPreparedContextToRoomMemberDevices(replayPreparedContext, memberDeviceIds);
  }
  if (identityAuthorityCollector === null) return replayPreparedContext;
  return {
    groupContext: replayPreparedContext.groupContext,
    identityAuthorityRef: identityAuthorityCollector.refFor(replayPreparedContext.identityAuthority)
  };
}

function mapEventRow(row, options = {}) {
  const retracted = row.retracted_at !== null && row.retracted_at !== undefined;
  const authenticatedDataJson = fromJsonColumn(
    row.authenticated_data_json,
    'e2ee_group_events.authenticated_data_json'
  );
  return {
    eventId: Number(row.event_id),
    roomId: String(row.room_id),
    mlsGroupId: encodeBase64Url(row.mls_group_id),
    groupSequence: Number(row.group_sequence),
    epoch: Number(row.epoch),
    eventKind: String(row.event_kind),
    visibleEventType: row.visible_event_type === null ? null : String(row.visible_event_type),
    visibleTargetEventId: row.visible_target_event_id === null || row.visible_target_event_id === undefined
      ? null
      : Number(row.visible_target_event_id),
    visibleTargetAttachmentId: row.visible_target_attachment_id === null || row.visible_target_attachment_id === undefined
      ? null
      : String(row.visible_target_attachment_id),
    retractedAt: retracted ? persistedIsoTimestamp(row.retracted_at, 'roomEvent.retractedAt') : null,
    retractedBy: retracted ? String(row.retracted_by) : null,
    senderUserId: row.sender_user_id === null ? null : String(row.sender_user_id),
    senderDeviceId: row.sender_device_id === null ? null : String(row.sender_device_id),
    recipientDeviceId: row.recipient_device_id === null ? null : String(row.recipient_device_id),
    clientEventId: row.client_event_id === null ? null : String(row.client_event_id),
    mlsMessage: retracted ? null : encodeBase64Url(row.mls_message),
    authenticatedData: encodeBase64Url(row.authenticated_data_bytes),
    authenticatedDataJson,
    // Always present on the wire; private-room admission commits replace null
    // through the explicit event authorization foreign key before delivery.
    roomAdmissionAuthorization: null,
    ownerRoleTransitionSignature: null,
    ownerRoleTransitionSignerCertificateChain: null,
    replayPreparedContext: mapReplayPreparedContextForEventRow(row, options),
    serverProfileId: String(row.server_profile_id),
    ciphersuite: String(row.ciphersuite),
    mlsProtocolVersion: String(row.mls_protocol_version),
    createdAt: authenticatedDataJson.createdAt
      ? isoTimestamp(authenticatedDataJson.createdAt, 'e2ee_group_events.authenticated_data_json.createdAt')
      : persistedIsoTimestamp(row.created_at, 'roomEvent.createdAt')
  };
}

function mapGroupRow(row) {
  if (!row) {
    return null;
  }
  const roomId = String(row.room_id);
  const mlsGroupId = encodeBase64Url(row.mls_group_id);
  const serverProfileId = String(row.server_profile_id);
  return {
    roomId,
    mlsGroupId,
    serverProfileId,
    ciphersuite: String(row.ciphersuite),
    mlsProtocolVersion: String(row.mls_protocol_version),
    groupContext: normalizeGroupContext(
      fromJsonColumn(row.group_context, 'e2ee_conversation_groups.group_context'),
      { serverProfileId, roomId, mlsGroupId },
      'e2ee_conversation_groups.group_context'
    ),
    epoch: Number(row.epoch),
    latestSequence: Number(row.latest_sequence),
    historyTransferEnabled: row.history_transfer_enabled === true || row.history_transfer_enabled === 1,
    externalJoinEpoch: Number(row.external_join_epoch),
    createdByDeviceId: String(row.created_by_device_id),
    createdAt: persistedIsoTimestamp(row.created_at, 'roomMlsGroup.createdAt'),
    updatedAt: persistedIsoTimestamp(row.updated_at, 'roomMlsGroup.updatedAt')
  };
}

function encryptedRoomEventAvailableFanout(serverProfileId, storedEvent) {
  return [{
    event: 'e2eeEncryptedRoomEventAvailable',
    targets: (Array.isArray(storedEvent?.deliveryDevices) ? storedEvent.deliveryDevices : []).filter((device) => device.liveFanout),
    data: {
      serverProfileId,
      event: storedEvent.event
    }
  }];
}

function encryptedRoomProtocolControlFanout(serverProfileId, storedEvent) {
  return [{
    event: 'e2eeEncryptedRoomProtocolControlEventStored',
    targets: (Array.isArray(storedEvent?.deliveryDevices) ? storedEvent.deliveryDevices : []).filter((device) => device.liveFanout),
    data: {
      authorityTransition: storedEvent.authorityTransition,
      roomIncarnationId: storedEvent.authorityTransition.roomIncarnationId,
      serverAuthorityRevision: storedEvent.authorityTransition.serverAuthorityRevision,
      expectedTransitionRevision: storedEvent.authorityTransition.transitionRevision,
      serverProfileId,
      event: storedEvent.event
    }
  }];
}

// Notify all room-authorized devices that the group is available to join.
async function roomConversationMlsAvailabilityDevices(trx, { serverProfileId, roomId }) {
  const authorizedUserIds = await listAuthorizedUserIdsForRoom({
    roomId,
    action: 'read',
    queryDb: trx
  });
  if (authorizedUserIds.length === 0) {
    return [];
  }
  const rows = await trx
    .selectFrom('e2ee_devices as device')
    .innerJoin('e2ee_user_identity_roots as root', (join) => join
      .onRef('root.user_id', '=', 'device.user_id')
      .on('root.server_profile_id', '=', serverProfileId)
      .on('root.is_active', '=', true))
    .select(['device.user_id as user_id', 'device.device_id as device_id'])
    .where('device.user_id', 'in', authorizedUserIds)
    .where('device.trust_state', '=', 'trusted')
    .where('device.public_credential', 'is not', null)
    .where('device.identity_public_key', 'is not', null)
    .orderBy('device.user_id', 'asc')
    .orderBy('device.device_id', 'asc')
    .execute();
  const membershipGenerationByUserId = new Map();
  const devices = [];
  for (const row of rows) {
    const memberUserId = String(row.user_id);
    if (!membershipGenerationByUserId.has(memberUserId)) {
      const access = await requireRoomAccess({
        userId: memberUserId,
        roomId,
        action: 'read',
        surface: 'e2ee_room_conversation_mls_availability',
        queryDb: trx
      });
      membershipGenerationByUserId.set(
        memberUserId,
        access.policy?.roomIsPrivate === true ? Number(access.policy.membershipGeneration) : null
      );
    }
    devices.push({
      userId: memberUserId,
      deviceId: String(row.device_id),
      membershipGeneration: membershipGenerationByUserId.get(memberUserId)
    });
  }
  return devices;
}

async function enforceMessageDeleteRetraction(trx, {
  userId,
  roomId,
  mlsGroupId,
  visibleTargetEventId
}) {
  const target = await trx
    .selectFrom('e2ee_group_events')
    .selectAll()
    .where('event_id', '=', visibleTargetEventId)
    .where('room_id', '=', roomId)
    .where('mls_group_id', '=', mlsGroupId)
    .where('event_kind', '=', 'application')
    .where('visible_event_type', '=', 'message.create')
    .$call(lockForUpdate)
    .executeTakeFirst();
  if (!target) {
    throw createCodedError(MESSAGE_DELETE_TARGET_NOT_FOUND_CODE, 'message.delete target event was not found in this room conversation');
  }
  if (target.retracted_at !== null && target.retracted_at !== undefined) {
    throw createCodedError(MESSAGE_DELETE_TARGET_ALREADY_RETRACTED_CODE, 'message.delete target event is already retracted');
  }
  const { can } = createPermissionChecker({ cacheMode: 'isolated', queryDb: trx });
  const requiredPermission = String(target.sender_user_id) === String(userId)
    ? 'chat.message.delete_own'
    : 'chat.message.delete_any';
  if (!(await can(userId, requiredPermission, roomId))) {
    throw createCodedError(MESSAGE_DELETE_PERMISSION_DENIED_CODE, `Required permission missing: ${requiredPermission} for message.delete`);
  }
  const retraction = await trx
    .updateTable('e2ee_group_events')
    .set({
      retracted_at: new Date(),
      retracted_by: userId,
      mls_message: Buffer.alloc(0)
    })
    .where('event_id', '=', visibleTargetEventId)
    .where('retracted_at', 'is', null)
    .executeTakeFirst();
  assertSingleMutationRow(retraction, MESSAGE_DELETE_TARGET_ALREADY_RETRACTED_CODE, 'message.delete target retraction did not apply');
  await trx.deleteFrom('e2ee_recovery_history_records').where('event_id', '=', visibleTargetEventId).execute();
}
async function enforceApplicationMutationTarget(trx, {
  userId,
  roomId,
  mlsGroupId,
  visibleEventType,
  visibleTargetEventId,
  chatPolicy
}) {
  const targetTypes = visibleEventType === 'poll.vote'
    ? ['poll.create']
    : (visibleEventType === 'reaction.add' || visibleEventType === 'reaction.remove'
      ? ['message.create', 'poll.create']
      : ['message.create']);
  const target = await trx
    .selectFrom('e2ee_group_events')
    .selectAll()
    .where('event_id', '=', visibleTargetEventId)
    .where('room_id', '=', roomId)
    .where('mls_group_id', '=', mlsGroupId)
    .where('event_kind', '=', 'application')
    .where('visible_event_type', 'in', targetTypes)
    .$call(lockForUpdate)
    .executeTakeFirst();
  if (!target || (target.retracted_at !== null && visibleEventType !== MESSAGE_HIDE_EVENT_TYPE)) {
    throw createCodedError(ROOM_MUTATION_TARGET_NOT_FOUND_CODE, `${visibleEventType} target event was not found`);
  }
  const senderOwnsTarget = String(target.sender_user_id) === String(userId);
  if (isAuthorOnlyRoomMutation(visibleEventType) && !senderOwnsTarget) {
    throw createCodedError(ROOM_MUTATION_NOT_AUTHOR_CODE, `${visibleEventType} target was sent by another user`);
  }
  if (visibleEventType === 'reaction.add' || visibleEventType === 'message.edit') {
    const reservation = target.reservation_id === null ? null : await trx
      .selectFrom('e2ee_application_event_sequence_reservations')
      .select('consumed_at')
      .where('reservation_id', '=', target.reservation_id)
      .executeTakeFirst();
    assertRoomEventAllowedByChatSettings({
      policy: chatPolicy,
      visibleEventType,
      targetCommittedAt: reservation?.consumed_at ?? null,
      now: new Date()
    });
  }
  if (visibleEventType === 'message.edit') {
    const { can } = createPermissionChecker({ cacheMode: 'isolated', queryDb: trx });
    if (!(await can(userId, 'chat.message.edit_own', roomId))) {
      throw createCodedError(MESSAGE_EDIT_PERMISSION_DENIED_CODE, 'Required permission missing: chat.message.edit_own');
    }
  }
  if (visibleEventType === 'attachment.delete' && !senderOwnsTarget) {
    const { can } = createPermissionChecker({ cacheMode: 'isolated', queryDb: trx });
    if (!(await can(userId, 'file.moderate', roomId))) {
      throw createCodedError('E2EE_ATTACHMENT_TARGET_PERMISSION_DENIED', 'attachment target is not owned by sender');
    }
  }
  return target;
}
const APPLICATION_MUTATION_TARGET_TYPES = new Set([
  'message.edit',
  'message.delete',
  MESSAGE_HIDE_EVENT_TYPE,
  'reaction.add',
  'reaction.remove',
  'poll.vote',
  'attachment.add',
  'attachment.delete'
]);
const APPLICATION_ATTACHMENT_TARGET_TYPES = new Set(['attachment.add', 'attachment.delete']);

function roomActionForRoomEvent(eventKind, visibleEventType) {
  if (eventKind !== 'application') return 'read';
  return visibleEventType === 'message.edit' || visibleEventType === 'message.delete' ? 'read' : 'send';
}

export async function requireInitialDirectInviteAccepted(trx, { roomId }) {
  const room = await trx.selectFrom('rooms').select(['private_room_kind']).where('id', '=', roomId).executeTakeFirstOrThrow();
  if (room.private_room_kind !== 'direct') return;
  const authorizations = await withOperationProtectedTableScope({
    reason: 'e2eeDelivery.requireInitialDirectInviteAccepted',
    tables: ['private_room_create_admission_authorization_reservations', 'private_room_admission_authorizations'],
    actions: ['select']
  }, () => trx.selectFrom('private_room_create_admission_authorization_reservations as reservation')
    .leftJoin('private_room_admission_authorizations as authorization', join => join
      .onRef('authorization.authorization_id', '=', 'reservation.authorization_id')
      .onRef('authorization.room_id', '=', 'reservation.room_id')
      .onRef('authorization.target_user_id', '=', 'reservation.target_user_id')
      .onRef('authorization.target_membership_generation', '=', 'reservation.target_membership_generation'))
    .select(['authorization.authorization_id', 'authorization.activated_event_id', 'authorization.status'])
    .where('reservation.room_id', '=', roomId).where('reservation.target_kind', '=', 'invitee').execute());
  if (authorizations.length !== 1 || authorizations[0].authorization_id === null) {
    throw createCodedError('E2EE_DM_ADMISSION_INTEGRITY_FAILED', 'Direct conversation must have one original invitee authorization');
  }
  if (authorizations[0].activated_event_id === null && authorizations[0].status !== 'pending') {
    throw createCodedError('E2EE_DM_INVITATION_ENDED', 'This invitation ended.');
  }
  if (authorizations[0].activated_event_id === null) {
    throw createCodedError('E2EE_DM_INVITATION_PENDING', 'Waiting for your friend to accept.');
  }
}

async function storeRoomEventInTransaction(trx, {
  base,
  userId,
  roomId,
  mlsGroupId,
  groupSequence,
  epoch,
  eventKind,
  visibleEventType,
  visibleTargetEventId = null,
  visibleTargetAttachmentId = null,
  senderDeviceId,
  recipientDeviceId,
  clientEventId,
  reservationId = null,
  mlsMessage,
  authenticatedData,
  admissionAuthorizationId = null,
  updateGroup = true,
  authenticatedDataDecoder = null,
  requireTrustedSender = true,
  requireActiveSender = true,
  replayPreparedContext = null,
  observedMemberDeviceIds = null,
  deferDelivery = false,
  requireRoomAccessCheck = true,
  roomConversationForUpdate = eventKind !== 'application',
  timingCollector = null
}) {
  assertAuthorityWriteTransaction(trx);
  if ((visibleTargetEventId !== null) !== APPLICATION_MUTATION_TARGET_TYPES.has(visibleEventType)) {
    throw createCodedError('E2EE_MUTATION_TARGET_CONTRACT_INVALID', `${visibleEventType} visibleTargetEventId contract is invalid`);
  }
  if ((visibleTargetAttachmentId !== null) !== APPLICATION_ATTACHMENT_TARGET_TYPES.has(visibleEventType)) {
    throw createCodedError('E2EE_ATTACHMENT_TARGET_CONTRACT_INVALID', `${visibleEventType} visibleTargetAttachmentId contract is invalid`);
  }
  if (visibleEventType === MESSAGE_HIDE_EVENT_TYPE && recipientDeviceId !== null) {
    throw createCodedError('E2EE_MUTATION_TARGET_CONTRACT_INVALID', "message.hide is routed to the sender's devices");
  }
  const roomConversationStartedAt = timingCollector ? nowTimingMs() : null;
  const room = await requireRoomConversation(trx, { roomId, forUpdate: roomConversationForUpdate });
  timingCollector?.recordDuration('roomConversationCheckMs', roomConversationStartedAt);
  const groupLockSelectStartedAt = timingCollector ? nowTimingMs() : null;
  const group = await trx
    .selectFrom('e2ee_conversation_groups')
    .selectAll()
    .where('room_id', '=', roomId)
    .where('mls_group_id', '=', mlsGroupId)
    .$call(lockForUpdate)
    .executeTakeFirst();
  timingCollector?.recordDuration('groupLockSelectMs', groupLockSelectStartedAt);
  if (!group) {
    throw new Error('room conversation MLS group was not found');
  }
  const mlsGroupIdText = encodeBase64Url(mlsGroupId);
  const authenticatedDataDecodeStartedAt = timingCollector ? nowTimingMs() : null;
  const decodeEventAuthenticatedData = authenticatedDataDecoder
    || (eventKind === 'application' ? decodeApplicationAuthenticatedData : decodeAuthenticatedData);
  const aad = decodeEventAuthenticatedData(authenticatedData, {
    serverProfileId: base.serverProfileId,
    roomId,
    mlsGroupId: mlsGroupIdText,
    groupSequence,
    epoch,
    eventKind,
    senderUserId: userId,
    senderDeviceId,
    clientEventId,
    ...(eventKind === 'application'
      ? { visibleEventType, visibleTargetEventId, visibleTargetAttachmentId }
      : {})
  });
  timingCollector?.recordDuration('authenticatedDataDecodeMs', authenticatedDataDecodeStartedAt);
  if (eventKind === 'application') {
    const replay = await loadCommittedApplicationEventReplay(trx, {
      roomId,
      mlsGroupId,
      groupSequence,
      epoch,
      visibleEventType,
      visibleTargetEventId,
      visibleTargetAttachmentId,
      userId,
      senderDeviceId,
      recipientDeviceId,
      clientEventId,
      mlsMessage,
      authenticatedDataBytes: aad.bytes
    });
    if (replay) {
      timingCollector?.setMailboxCounts({
        targetDeviceCount: replay.mailboxTargetDeviceCount,
        deliveryRowCount: replay.mailboxDeliveryRowCount
      });
      return { ...replay, group: mapGroupRow(group) };
    }
  }
  if (requireRoomAccessCheck) {
    const startedAt = timingCollector ? nowTimingMs() : null;
    await requireRoomAccess({ userId, roomId, action: roomActionForRoomEvent(eventKind, visibleEventType), surface: 'e2ee_room_event', queryDb: trx });
    timingCollector?.recordDuration('roomAccessCheckMs', startedAt);
  }
  if (requireTrustedSender) {
    const startedAt = timingCollector ? nowTimingMs() : null;
    await requireTrustedRoomEventSender(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: senderDeviceId
    });
    timingCollector?.recordDuration('trustedSenderCheckMs', startedAt);
  }
  if (requireActiveSender) {
    const startedAt = timingCollector ? nowTimingMs() : null;
    await requireActiveRoomMlsDevice(trx, { roomId, mlsGroupId, userId, deviceId: senderDeviceId });
    timingCollector?.recordDuration('activeSenderCheckMs', startedAt);
  }
  if (eventKind === 'application') await requireInitialDirectInviteAccepted(trx, { roomId });
  let applicationReservation = null;
  if (eventKind === 'application') {
    if (reservationId === null) {
      throw createCodedError('E2EE_APP_EVENT_RESERVATION_REQUIRED', 'encrypted room application event commit requires reservationId');
    }
    applicationReservation = await requireApplicationEventSequenceReservationForCommit(trx, {
      reservationId,
      base,
      userId,
      roomId,
      mlsGroupId,
      groupSequence,
      epoch,
      senderDeviceId,
      clientEventId
    });
  }
  if (Number(group.latest_sequence) + 1 !== groupSequence) {
    const error = createCodedError('E2EE_GROUP_SEQUENCE_CONFLICT', 'groupSequence must be gapless');
    error.details = { latestSequence: Number(group.latest_sequence), epoch: Number(group.epoch) };
    throw error;
  }
  if (Number(group.epoch) !== epoch) {
    const error = createCodedError('E2EE_GROUP_EPOCH_CONFLICT', 'epoch does not match the current group epoch');
    error.details = { latestSequence: Number(group.latest_sequence), epoch: Number(group.epoch) };
    throw error;
  }
  if (APPLICATION_MUTATION_TARGET_TYPES.has(visibleEventType) && visibleEventType !== 'message.delete') {
    await enforceApplicationMutationTarget(trx, {
      userId,
      roomId,
      mlsGroupId,
      visibleEventType,
      visibleTargetEventId,
      chatPolicy: resolveRoomChatPolicy(room)
    });
  }
  if (visibleEventType === 'message.delete') {
    await enforceMessageDeleteRetraction(trx, { userId, roomId, mlsGroupId, visibleTargetEventId });
  }
  const storedReplayPreparedContext = normalizePreparedRoomConversationContext(
    eventKind === 'application'
      ? applicationReservation.replayPreparedContext
      : (replayPreparedContext || await buildPreparedRoomMlsRosterContext(trx, {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: mlsGroupIdText,
        forUpdate: false
      })),
    {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: mlsGroupIdText
    }
  );
  // Persist only the member-scoped slice of the context: replay validation
  // needs group leaves (pre- and post-commit), never the full room-authorized
  // set, and the full set scales with total users. Member rows cover the
  // pre-commit leaves; commit callers pass the observed post-commit roster
  // because member rows are synced after the event is stored.
  const replayMemberDeviceIds = await listRoomMlsMemberDeviceIdSet(trx, { roomId, mlsGroupId });
  replayMemberDeviceIds.add(senderDeviceId);
  if (observedMemberDeviceIds !== null) {
    for (const observedDeviceId of observedMemberDeviceIds) {
      replayMemberDeviceIds.add(requireUuid(observedDeviceId, 'observedMemberDeviceIds[]'));
    }
  }
  const memberScopedReplayPreparedContext = filterReplayPreparedContextToRoomMemberDevices(
    storedReplayPreparedContext,
    replayMemberDeviceIds
  );
  const deliveryDeviceSelectStartedAt = timingCollector && !deferDelivery ? nowTimingMs() : null;
  const deliveryDevices = deferDelivery
    ? []
    : await deliveryDevicesForEvent(trx, {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId,
      eventEpoch: epoch,
      recipientDeviceId,
      senderUserIdOnly: visibleEventType === MESSAGE_HIDE_EVENT_TYPE ? String(userId) : null
    });
  if (timingCollector && !deferDelivery) {
    timingCollector.recordDuration('mailboxTargetSelectMs', deliveryDeviceSelectStartedAt);
  }
  await lockRoomEventDeviceForeignKeysInOrder(trx, {
    senderDeviceId,
    recipientDeviceId,
    deliveryDevices
  });
  const storeEventStartedAt = timingCollector ? nowTimingMs() : null;
  const inserted = await trx
    .insertInto('e2ee_group_events')
    .values({
      server_profile_id: base.serverProfileId,
      room_id: roomId,
      mls_group_id: mlsGroupId,
      group_sequence: groupSequence,
      epoch,
      event_kind: eventKind,
      visible_event_type: visibleEventType,
      visible_target_event_id: visibleTargetEventId,
      visible_target_attachment_id: visibleTargetAttachmentId,
      sender_user_id: userId,
      sender_device_id: senderDeviceId,
      recipient_device_id: recipientDeviceId,
      client_event_id: clientEventId,
      reservation_id: reservationId,
      mls_message: mlsMessage,
      authenticated_data_bytes: aad.bytes,
      authenticated_data_json: toJsonColumn(aad.json),
      admission_authorization_id: admissionAuthorizationId,
      replay_prepared_context: toJsonColumn(memberScopedReplayPreparedContext),
      created_at: toDbTimestamp(new Date(), 'roomEvent.createdAt'),
      ciphersuite: E2EE_CIPHERSUITE,
      mls_protocol_version: E2EE_MLS_PROTOCOL_VERSION
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  if (updateGroup) {
    const groupUpdate = await trx
      .updateTable('e2ee_conversation_groups')
      .set({
        latest_sequence: groupSequence,
        updated_at: new Date()
      })
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .where('latest_sequence', '=', Number(group.latest_sequence))
      .where('epoch', '=', Number(group.epoch))
      .executeTakeFirst();
    assertSingleMutationRow(groupUpdate, 'E2EE_GROUP_SEQUENCE_CONFLICT', 'room MLS group changed during event store');
  }
  if (timingCollector) {
    timingCollector.recordDuration('storeEventMs', storeEventStartedAt);
  }
  if (applicationReservation !== null) {
    await markApplicationEventSequenceReservationConsumed(trx, {
      reservationId: applicationReservation.reservationId,
      roomId: applicationReservation.roomId,
      eventId: Number(inserted.event_id)
    });
  }
  let mailboxDeliveryRowCount = 0;
  if (!deferDelivery) {
    const insertDeliveryRowsStartedAt = timingCollector ? nowTimingMs() : null;
    mailboxDeliveryRowCount = await insertDeliveryRowsForDevices(trx, {
      eventId: Number(inserted.event_id),
      devices: deliveryDevices,
      senderDeviceId
    });
    if (timingCollector) {
      timingCollector.recordDuration('mailboxBulkInsertMs', insertDeliveryRowsStartedAt);
      timingCollector.setMailboxCounts({
        targetDeviceCount: deliveryDevices.length,
        deliveryRowCount: mailboxDeliveryRowCount
      });
    }
  }
  return {
    event: mapEventRow(inserted),
    deliveryDevices,
    group: mapGroupRow(group),
    mailboxTargetDeviceCount: deliveryDevices.length,
    mailboxDeliveryRowCount,
    shouldFanout: !deferDelivery
  };
}

async function countMailboxRowsForEvent(trx, eventId) {
  const row = await trx
    .selectFrom('e2ee_device_mailbox')
    .select((eb) => eb.fn.count('event_id').as('mailbox_count'))
    .where('event_id', '=', eventId)
    .executeTakeFirst();
  return Number(row?.mailbox_count || 0);
}

async function loadCommittedApplicationEventReplay(trx, {
  roomId,
  mlsGroupId,
  groupSequence,
  epoch,
  visibleEventType,
  visibleTargetEventId,
  visibleTargetAttachmentId,
  userId,
  senderDeviceId,
  recipientDeviceId,
  clientEventId,
  mlsMessage,
  authenticatedDataBytes
}) {
  const row = await trx
    .selectFrom('e2ee_group_events')
    .selectAll()
    .where('sender_device_id', '=', senderDeviceId)
    .where('client_event_id', '=', clientEventId)
    .executeTakeFirst();
  if (!row) {
    return null;
  }
  const sameShape = (
    String(row.room_id) === roomId &&
    Buffer.compare(Buffer.from(row.mls_group_id), Buffer.from(mlsGroupId)) === 0 &&
    Number(row.group_sequence) === groupSequence &&
    Number(row.epoch) === epoch &&
    String(row.event_kind) === 'application' &&
    (row.visible_event_type === null ? null : String(row.visible_event_type)) === visibleEventType &&
    (row.visible_target_event_id === null || row.visible_target_event_id === undefined ? null : Number(row.visible_target_event_id)) === visibleTargetEventId &&
    (row.visible_target_attachment_id === null || row.visible_target_attachment_id === undefined ? null : String(row.visible_target_attachment_id)) === visibleTargetAttachmentId &&
    String(row.sender_user_id) === userId &&
    String(row.sender_device_id) === senderDeviceId &&
    (row.recipient_device_id === null ? null : String(row.recipient_device_id)) === recipientDeviceId &&
    buffersEqual(row.mls_message, mlsMessage) &&
    buffersEqual(row.authenticated_data_bytes, authenticatedDataBytes)
  );
  if (!sameShape) {
    throw createCodedError('E2EE_IDEMPOTENCY_CONFLICT', 'clientEventId was already used for a different encrypted room application event');
  }
  const mailboxCount = await countMailboxRowsForEvent(trx, Number(row.event_id));
  return {
    event: mapEventRow(row),
    deliveryDevices: [],
    mailboxTargetDeviceCount: mailboxCount,
    mailboxDeliveryRowCount: mailboxCount,
    shouldFanout: false
  };
}

function mapApplicationEventSequenceReservation(row) {
  const replayPreparedContext = fromJsonColumn(
    row.replay_prepared_context,
    'e2ee_application_event_sequence_reservations.replay_prepared_context'
  );
  return {
    reservationId: requireUuid(row.reservation_id, 'reservation.reservationId'),
    serverProfileId: requireString(row.server_profile_id, 'reservation.serverProfileId'),
    roomId: requireUuid(row.room_id, 'reservation.roomId'),
    mlsGroupId: encodeBase64Url(row.mls_group_id),
    groupSequence: requireSafeInteger(Number(row.group_sequence), 'reservation.groupSequence', { min: 1 }),
    epoch: requireSafeInteger(Number(row.epoch), 'reservation.epoch'),
    clientEventId: requireUuid(row.client_event_id, 'reservation.clientEventId'),
    senderUserId: requireString(row.sender_user_id, 'reservation.senderUserId'),
    senderDeviceId: requireUuid(row.sender_device_id, 'reservation.senderDeviceId'),
    expiresAt: persistedIsoTimestamp(row.expires_at, 'reservation.expiresAt'),
    consumedAt: row.consumed_at === null || row.consumed_at === undefined
      ? null
      : persistedIsoTimestamp(row.consumed_at, 'reservation.consumedAt'),
    expiredAt: row.expired_at === null || row.expired_at === undefined
      ? null
      : persistedIsoTimestamp(row.expired_at, 'reservation.expiredAt'),
    replayPreparedContext,
    snapshotHash: requireString(row.snapshot_hash, 'reservation.snapshotHash')
  };
}

function assertReservationMatchesCommit(reservation, {
  base,
  userId,
  roomId,
  mlsGroupId,
  groupSequence,
  epoch,
  senderDeviceId,
  clientEventId
}) {
  const mlsGroupIdText = encodeBase64Url(mlsGroupId);
  if (
    reservation.serverProfileId !== base.serverProfileId ||
    reservation.roomId !== roomId ||
    reservation.mlsGroupId !== mlsGroupIdText ||
    reservation.groupSequence !== groupSequence ||
    reservation.epoch !== epoch ||
    reservation.senderUserId !== userId ||
    reservation.senderDeviceId !== senderDeviceId ||
    reservation.clientEventId !== clientEventId
  ) {
    throw createCodedError('E2EE_APP_EVENT_RESERVATION_MISMATCH', 'encrypted room event reservation does not match commit');
  }
}

async function requireApplicationEventSequenceReservationForCommit(trx, {
  reservationId,
  base,
  userId,
  roomId,
  mlsGroupId,
  groupSequence,
  epoch,
  senderDeviceId,
  clientEventId
}) {
  const row = await trx
    .selectFrom('e2ee_application_event_sequence_reservations')
    .selectAll()
    .where('reservation_id', '=', reservationId)
    .$call(lockForUpdate)
    .executeTakeFirst();
  if (!row) {
    throw createCodedError(APP_EVENT_RESERVATION_NOT_FOUND_CODE, 'encrypted room event reservation was not found');
  }
  const reservation = mapApplicationEventSequenceReservation(row);
  assertReservationMatchesCommit(reservation, {
    base,
    userId,
    roomId,
    mlsGroupId,
    groupSequence,
    epoch,
    senderDeviceId,
    clientEventId
  });
  if (reservation.consumedAt !== null) {
    throw createCodedError(APP_EVENT_RESERVATION_CONSUMED_CODE, 'encrypted room event reservation was already consumed');
  }
  const checkedAt = await authorityClockInTransaction(trx);
  if (reservation.expiredAt !== null || normalizeDate(reservation.expiresAt, 'reservation.expiresAt').getTime() <= checkedAt.getTime()) {
    throw createCodedError('E2EE_APP_EVENT_RESERVATION_EXPIRED', 'encrypted room event reservation expired');
  }
  const replayPreparedContext = normalizePreparedRoomConversationContext(
    reservation.replayPreparedContext,
    {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: encodeBase64Url(mlsGroupId)
    }
  );
  return {
    ...reservation,
    replayPreparedContext
  };
}

async function markApplicationEventSequenceReservationConsumed(trx, { reservationId, roomId, eventId }) {
  const consumedAt = new Date();
  const updated = await trx
    .updateTable('e2ee_application_event_sequence_reservations')
    .set({
      consumed_event_id: eventId,
      consumed_at: consumedAt
    })
    .where('reservation_id', '=', reservationId)
    .where('consumed_at', 'is', null)
    .where('expired_at', 'is', null)
    .executeTakeFirst();
  assertSingleMutationRow(
    updated,
    'E2EE_APP_EVENT_RESERVATION_CONSUME_CONFLICT',
    'encrypted room event reservation changed during commit'
  );
  wakeRoomAuthorityQueueInTransaction(trx, { roomId, cause: 'reservation' });
}

async function settleRefusedApplicationEventReservation(trx, { roomId, mlsGroupId, reservationId }) {
  assertAuthorityWriteTransaction(trx);
  await trx.selectFrom('e2ee_conversation_groups').select('mls_group_id')
    .where('room_id', '=', roomId).where('mls_group_id', '=', mlsGroupId)
    .$call(lockForUpdate).executeTakeFirst();
  const reservation = await trx.selectFrom('e2ee_application_event_sequence_reservations')
    .select(['consumed_at', 'expired_at']).where('reservation_id', '=', reservationId)
    .$call(lockForUpdate).executeTakeFirst();
  if (reservation === undefined) return 'missing';
  if (reservation.consumed_at !== null) return 'consumed';
  if (reservation.expired_at === null) {
    await trx.updateTable('e2ee_application_event_sequence_reservations')
      .set({ expired_at: new Date() }).where('reservation_id', '=', reservationId)
      .where('consumed_at', 'is', null).where('expired_at', 'is', null).execute();
    wakeRoomAuthorityQueueInTransaction(trx, { roomId, cause: 'reservation' });
  }
  return 'expired';
}

export {
  enforceApplicationMutationTarget,
  ROOM_SECURITY_NOTICE_PAYLOAD_VERSION,
  mapExternalJoinInfoFromGroupRow,
  requireExternalJoinInfoFromGroupRow,
  storedExternalJoinInfoMatchesRoomGroup,
  requireNotReplacementOldDevice,
  trustedDeviceIsEligible,
  roomMlsApplicationSnapshotHash,
  upsertRoomMlsApplicationEventSnapshot,
  activeRoomMlsMemberExists,
  getActiveRoomMlsMembership,
  mapRequesterRoomMlsMembership,
  roomSecurityNoticeText,
  canonicalRoomSecurityNoticePayload,
  mapRoomSecurityNoticeRow,
  listActiveRoomMlsMembers,
  listActiveRoomMlsMemberDevicesForRooms,
  filterPreparedRoomConversationContextForRosterPage,
  syncRoomMlsMembers,
  listPendingRoomLeafRemovalsInTransaction,
  listRoomLeafRemovalDemandsInTransaction,
  listPendingRoomSelfLeavesInTransaction,
  hasPendingSelfRemoveRowsInTransaction,
  isPendingRoomLeafRemovalTargetInTransaction,
  roomHasAccessRevokedLeafInTransaction,
  roomHasPendingLeafRemovalInTransaction,
  markRoomLeavesForRemovalInTransaction,
  keepRoomLeavesOfRegrantedUsersInTransaction,
  expireOpenApplicationEventSequenceReservationsForGroup,
  requireTrustedRoomEventSender,
  requireActiveRoomMlsMember,
  requireActiveRoomMlsDevice,
  deliveryDevicesForEvent,
  lockRoomEventDeviceForeignKeysInOrder,
  insertDeliveryRowsForDevices,
  filterCurrentDeliveryGeneration,
  filterReplayPreparedContextToRoomMemberDevices,
  listRoomMlsMemberDeviceIdSet,
  mapReplayPreparedContextForEventRow,
  mapEventRow,
  mapGroupRow,
  encryptedRoomEventAvailableFanout,
  encryptedRoomProtocolControlFanout,
  roomConversationMlsAvailabilityDevices,
  enforceMessageDeleteRetraction,
  settleRefusedApplicationEventReservation,
  storeRoomEventInTransaction,
  countMailboxRowsForEvent,
  loadCommittedApplicationEventReplay,
  mapApplicationEventSequenceReservation,
  assertReservationMatchesCommit,
  requireApplicationEventSequenceReservationForCommit,
  markApplicationEventSequenceReservationConsumed
};

import crypto from 'crypto';
import { createRequire } from 'module';
import { isPostgres } from '../kyselyDb.js';
import { requireRoomAccess } from '../conversationAccessService.js';
import { hasPendingAccountDeletionRoomTask } from '../accountAccess.js';
import { normalizeDate } from '../serverDateTime.js';
import { runAuthorityWriteTransaction, assertAuthorityWriteTransaction } from '../e2eeDelivery/transactionInfra.js';
import { cancelHeldRoomTurnsInTransaction, retireRoomAuthorityScopeInTransaction } from '../e2eeRoomAuthorityTransitions.js';
import {
  PRIVATE_ROOM_PURGE_CONFIRMATION_VERSION,
  assertExactPrivateRoomPurgeProof,
  assertPrivateRoomPurgeConfirmationPayload,
  assertPrivateRoomPurgedDTO,
  canonicalizePrivateRoomPurgeConfirmationPayload
} from '../../../shared/roomDtoContract.mjs';
import {
  createMembershipError,
  ensureMutationLockRow,
  hashPurgePredicate,
  insertStrictAudit,
  jsonValue,
  normalizeNonEmptyString,
  numberFromMutationResult,
  nowValue,
  parseJsonObject,
  rethrowMembershipTransactionError,
  writeRecord
} from './mutationKernel.js';

const PURGE_CONFIRMATION_TTL_MS = 15 * 60 * 1000;
const ACTIVE = 'active';
const require = createRequire(import.meta.url);
const mlsWasm = require('../e2ee/wasm/speakeasy_e2ee_mls.js');

function encodeCanonicalPurgeConfirmation(payload) {
  return Buffer.from(canonicalizePrivateRoomPurgeConfirmationPayload(payload), 'utf8').toString('base64url');
}

function decodeCanonicalPurgeConfirmation(canonicalPayload) {
  let payload;
  try {
    payload = JSON.parse(Buffer.from(normalizeNonEmptyString(canonicalPayload, 'proof.canonicalPayload'), 'base64url').toString('utf8'));
  } catch {
    throw createMembershipError('PRIVATE_ROOM_PURGE_CONFIRMATION_PROOF_INVALID', 'private room purge confirmation payload is invalid');
  }
  try {
    assertPrivateRoomPurgeConfirmationPayload(payload);
  } catch (error) {
    throw createMembershipError('PRIVATE_ROOM_PURGE_CONFIRMATION_PROOF_INVALID', error.message);
  }
  if (encodeCanonicalPurgeConfirmation(payload) !== canonicalPayload) {
    throw createMembershipError('PRIVATE_ROOM_PURGE_CONFIRMATION_PROOF_INVALID', 'private room purge confirmation payload is not canonical');
  }
  return payload;
}

function normalizePurgeProof(proof) {
  try {
    assertExactPrivateRoomPurgeProof(proof);
  } catch (error) {
    throw createMembershipError('PRIVATE_ROOM_PURGE_CONFIRMATION_PROOF_INVALID', error.message);
  }
  return {
    canonicalPayload: String(proof.canonicalPayload),
    deviceSignature: String(proof.deviceSignature),
    payload: decodeCanonicalPurgeConfirmation(proof.canonicalPayload)
  };
}

function assertPurgeProofScope(proof, {
  roomId,
  purgeOperationId,
  actorUserId,
  actorDeviceId,
  zeroCryptoPredicateHash,
  expiresAt
}) {
  const payload = proof.payload;
  if (
    payload.version !== PRIVATE_ROOM_PURGE_CONFIRMATION_VERSION
    || payload.roomId !== roomId
    || payload.purgeOperationId !== purgeOperationId
    || payload.actorUserId !== actorUserId
    || payload.actorDeviceId !== actorDeviceId
    || payload.zeroCryptoPredicateHash !== zeroCryptoPredicateHash
    || payload.expiresAt !== expiresAt
  ) {
    throw createMembershipError('PRIVATE_ROOM_PURGE_CONFIRMATION_PROOF_MISMATCH', 'private room purge confirmation proof does not match the prepared operation');
  }
}

function verifyPurgeProofSignature(proof, devicePublicKey) {
  let verified = false;
  try {
    verified = mlsWasm.verifyDeviceSignature({
      devicePublicKey,
      payload: proof.canonicalPayload,
      signature: proof.deviceSignature
    })?.verified === true;
  } catch {
    verified = false;
  }
  if (!verified) {
    throw createMembershipError('PRIVATE_ROOM_PURGE_CONFIRMATION_SIGNATURE_INVALID', 'private room purge confirmation device signature is invalid');
  }
}

async function assertPrivateRoomPurgePredicate(trx, {
  roomId,
  actorUserId,
  actorDeviceId,
  operationId,
  lockBefore,
  surface
}) {
  let roomQuery = trx
    .selectFrom('rooms')
    .select(['id', 'status', 'is_private', 'private_room_bootstrap_state', 'private_room_kind'])
    .where('id', '=', roomId);
  if (isPostgres()) {
    roomQuery = roomQuery.forUpdate();
  }
  const room = await roomQuery.executeTakeFirst();
  if (
    !room
    || String(room.status) !== 'ENABLED'
    || !(room.is_private === true || room.is_private === 1)
    || String(room.private_room_bootstrap_state) !== 'finalized'
  ) {
    throw createMembershipError('PRIVATE_ROOM_PURGE_ROOM_NOT_FINALIZED', 'private room purge requires a finalized enabled private room', {
      roomId
    });
  }

  let actorQuery = trx
    .selectFrom('private_room_members')
    .select(['user_id', 'membership_generation', 'membership_lifecycle_state', 'role'])
    .where('room_id', '=', roomId)
    .where('user_id', '=', actorUserId);
  if (isPostgres()) {
    actorQuery = actorQuery.forUpdate();
  }
  const actorMember = await actorQuery.executeTakeFirst();
  if (!actorMember || String(actorMember.membership_lifecycle_state) !== ACTIVE) {
    throw createMembershipError('PRIVATE_ROOM_PURGE_ACTOR_NOT_ACTIVE_MEMBER', 'private room purge requires the caller to be an active private room member', {
      roomId,
      actorUserId
    });
  }
  const cleanupPurge = await hasPendingAccountDeletionRoomTask({
    userId: actorUserId,
    roomId,
    actions: ['signed_room_purge'],
    database: trx
  });
  if (!cleanupPurge) {
    await requireRoomAccess({
      userId: actorUserId,
      roomId,
      action: 'manage_private_members',
      surface,
      queryDb: trx
    });
  }

  const actorDevice = await trx
    .selectFrom('e2ee_devices as device')
    .innerJoin('e2ee_room_mls_members as member', (join) => join
      .onRef('member.device_id', '=', 'device.device_id')
      .on('member.room_id', '=', roomId)
      .on('member.user_id', '=', actorUserId)
      .on('member.member_state', '=', ACTIVE))
    .select(['device.device_id', 'device.identity_public_key', 'device.trust_state'])
    .where('device.device_id', '=', actorDeviceId)
    .where('device.user_id', '=', actorUserId)
    .executeTakeFirst();
  if (!actorDevice || String(actorDevice.trust_state) !== 'trusted') {
    throw createMembershipError(
      'PRIVATE_ROOM_PURGE_ACTOR_DEVICE_NOT_ACTIVE',
      'private room purge requires the actor device to be trusted and active in the room',
      { roomId, actorUserId, actorDeviceId }
    );
  }

  const rawActiveMlsRows = await trx
    .selectFrom('e2ee_room_mls_members')
    .select(['user_id', 'device_id'])
    .where('room_id', '=', roomId)
    .where('member_state', '=', 'active')
    .orderBy('user_id', 'asc')
    .orderBy('device_id', 'asc')
    .execute();
  const activeMemberRows = await trx
    .selectFrom('private_room_members')
    .select(['user_id'])
    .where('room_id', '=', roomId)
    .where('membership_lifecycle_state', '=', ACTIVE)
    .orderBy('user_id', 'asc')
    .execute();
  const activeAppMembers = new Set(activeMemberRows.map((row) => String(row.user_id)));
  const orphanMlsRows = rawActiveMlsRows.filter((row) => !activeAppMembers.has(String(row.user_id)));
  if (orphanMlsRows.length > 0) {
    await insertStrictAudit(trx, {
      actorUserId,
      action: 'PRIVATE_ROOM_PURGE_INVARIANT_CORRUPTION',
      targetType: 'private_room',
      targetId: roomId,
      data: {
        operationId,
        orphanActiveMlsLeafCount: orphanMlsRows.length
      }
    });
    throw createMembershipError('PRIVATE_ROOM_PURGE_ORPHAN_ACTIVE_MLS_LEAVES', 'private room purge found active MLS leaves without active app membership', {
      roomId,
      orphanActiveMlsLeafCount: orphanMlsRows.length
    });
  }

  const viableOtherRows = await trx
    .selectFrom('private_room_members as app_member')
    .innerJoin('e2ee_room_mls_members as mls_member', (join) => join
      .onRef('mls_member.room_id', '=', 'app_member.room_id')
      .onRef('mls_member.user_id', '=', 'app_member.user_id'))
    .innerJoin('e2ee_devices as device', 'device.device_id', 'mls_member.device_id')
    .select(['app_member.user_id'])
    .where('app_member.room_id', '=', roomId)
    .where('app_member.membership_lifecycle_state', '=', ACTIVE)
    .where('app_member.user_id', '!=', actorUserId)
    .where('mls_member.member_state', '=', 'active')
    .where('device.trust_state', '=', 'trusted')
    .groupBy('app_member.user_id')
    .execute();
  if (viableOtherRows.length > 0) {
    throw createMembershipError('PRIVATE_ROOM_PURGE_REQUIRES_ZERO_CRYPTO_ACTIVE_MEMBERS', 'private room purge requires no other trusted active MLS member', {
      roomId,
      viableOtherUserIds: viableOtherRows.map((row) => String(row.user_id))
    });
  }

  const predicate = {
    roomId,
    actorUserId,
    mutationVersionBefore: Number(lockBefore.mutation_version),
    actorMembershipGeneration: Number(actorMember.membership_generation),
    activeAppMemberUserIds: activeMemberRows.map((row) => String(row.user_id)),
    activeMlsLeaves: rawActiveMlsRows.map((row) => ({
      userId: String(row.user_id),
      deviceId: String(row.device_id)
    }))
  };

  return {
    room,
    actorMember,
    actorDevice,
    activeMemberRows,
    rawActiveMlsRows,
    predicate,
    zeroCryptoPredicateHash: hashPurgePredicate(predicate)
  };
}

async function deleteRoomScopedRows(trx, roomId) {
  assertAuthorityWriteTransaction(trx);
  await retireRoomAuthorityScopeInTransaction(trx, { roomId });
  const deletionCounts = {};
  const deleteRoomRows = async (tableName, fieldName = 'room_id') => {
    const result = await trx
      .deleteFrom(tableName)
      .where(fieldName, '=', roomId)
      .executeTakeFirst();
    deletionCounts[tableName] = numberFromMutationResult(result, 'numDeletedRows');
  };
  const updateRoomRows = async (tableName, values, fieldName = 'room_id') => {
    const result = await trx
      .updateTable(tableName)
      .set(values)
      .where(fieldName, '=', roomId)
      .executeTakeFirst();
    deletionCounts[`${tableName}:updated`] = numberFromMutationResult(result, 'numUpdatedRows');
  };


  await deleteRoomRows('private_room_members');
  await deleteRoomRows('private_room_membership_event_effects');
  await deleteRoomRows('private_room_admission_authorizations');
  await deleteRoomRows('private_room_pending_self_removes');
  await deleteRoomRows('private_room_create_admission_authorization_reservations');
  await deleteRoomRows('private_room_owner_role_transitions');

  await updateRoomRows('e2ee_conversation_create_attempts', { committed_event_id: null });
  await updateRoomRows('e2ee_conversation_external_join_attempts', { committed_event_id: null });
  await updateRoomRows('e2ee_history_transfer_requests', { start_event_id: null, end_event_id: null });
  await updateRoomRows('e2ee_identity_replacement_rooms', {
    notice_event_id: null,
    join_event_id: null,
    remove_event_id: null
  });

  await deleteRoomRows('e2ee_file_attachments');
  await deleteRoomRows('e2ee_history_transfer_requests');
  await deleteRoomRows('e2ee_room_security_notices');
  await deleteRoomRows('e2ee_identity_replacement_rooms');
  await deleteRoomRows('e2ee_identity_replacement_audit_events');
  await deleteRoomRows('e2ee_conversation_create_attempts');
  await deleteRoomRows('e2ee_conversation_external_join_attempts');
  await deleteRoomRows('e2ee_conversation_external_join_publications');
  await deleteRoomRows('e2ee_conversation_groups');

  await deleteRoomRows('server_consumer_stats');
  await deleteRoomRows('server_producer_stats');
  await deleteRoomRows('chat_message_user_deletions');
  await deleteRoomRows('soundboard_sounds');
  await updateRoomRows('stream_sessions', { room_id: null });

  return deletionCounts;
}

export async function overridePrivateRoomPurge({ roomId, actorUserId, deletionJobId }) {
  const normalizedRoomId = normalizeNonEmptyString(roomId, 'roomId');
  const normalizedActorUserId = normalizeNonEmptyString(actorUserId, 'actorUserId');
  const normalizedJobId = normalizeNonEmptyString(deletionJobId, 'deletionJobId');
  return await runAuthorityWriteTransaction(async (trx) => {
    let roomQuery = trx
      .selectFrom('rooms')
      .select(['id', 'name', 'is_private'])
      .where('id', '=', normalizedRoomId);
    if (isPostgres()) {
      roomQuery = roomQuery.forUpdate();
    }
    const room = await roomQuery.executeTakeFirst();
    if (!room || !(room.is_private === true || room.is_private === 1)) {
      throw createMembershipError('ACCOUNT_DELETION_OVERRIDE_PRIVATE_ROOM_REQUIRED', 'account deletion override requires an existing private room');
    }
    const deletionCounts = await deleteRoomScopedRows(trx, normalizedRoomId);
    const deleted = await trx
      .deleteFrom('rooms')
      .where('id', '=', normalizedRoomId)
      .where('is_private', '=', true)
      .executeTakeFirst();
    if (numberFromMutationResult(deleted, 'numDeletedRows') !== 1) {
      throw createMembershipError('ACCOUNT_DELETION_OVERRIDE_ROOM_DELETE_FAILED', 'account deletion override did not delete the private room');
    }
    const now = nowValue();
    await trx
      .updateTable('account_deletion_room_tasks')
      .set({ state: 'completed', completed_at: now, updated_at: now })
      .where('room_id', '=', normalizedRoomId)
      .where('state', '=', 'pending')
      .execute();
    await insertStrictAudit(trx, {
      actorUserId: normalizedActorUserId,
      action: 'ACCOUNT_DELETION_PRIVATE_ROOM_OVERRIDE',
      targetType: 'private_room',
      targetId: normalizedRoomId,
      data: {
        deletionJobId: normalizedJobId,
        roomName: String(room.name),
        deletionCounts
      }
    });
    return {
      roomId: normalizedRoomId,
      roomName: String(room.name),
      deletionCounts
    };
  }).catch(rethrowMembershipTransactionError);
}

export async function preparePrivateRoomPurge({
  purgeOperationId = crypto.randomUUID(),
  roomId,
  actorUserId,
  actorDeviceId
}) {
  const normalizedRoomId = normalizeNonEmptyString(roomId, 'roomId');
  const normalizedActorUserId = normalizeNonEmptyString(actorUserId, 'actorUserId');
  const normalizedActorDeviceId = normalizeNonEmptyString(actorDeviceId, 'actorDeviceId');
  const normalizedPurgeOperationId = normalizeNonEmptyString(purgeOperationId, 'purgeOperationId');
  const preparedAt = new Date();
  const expiresAt = new Date(preparedAt.getTime() + PURGE_CONFIRMATION_TTL_MS);

  return runAuthorityWriteTransaction(async (trx) => {
    const lockBefore = await ensureMutationLockRow(trx, normalizedRoomId);
    const predicate = await assertPrivateRoomPurgePredicate(trx, {
      roomId: normalizedRoomId,
      actorUserId: normalizedActorUserId,
      actorDeviceId: normalizedActorDeviceId,
      operationId: normalizedPurgeOperationId,
      lockBefore,
      surface: 'preparePrivateRoomPurge'
    });
    const confirmationPayload = encodeCanonicalPurgeConfirmation({
      version: PRIVATE_ROOM_PURGE_CONFIRMATION_VERSION,
      roomId: normalizedRoomId,
      purgeOperationId: normalizedPurgeOperationId,
      actorUserId: normalizedActorUserId,
      actorDeviceId: normalizedActorDeviceId,
      zeroCryptoPredicateHash: predicate.zeroCryptoPredicateHash,
      issuedAt: preparedAt.toISOString(),
      expiresAt: expiresAt.toISOString()
    });
  
    await trx
      .insertInto('private_room_membership_operations')
      .values(writeRecord({
        operation_id: normalizedPurgeOperationId,
        room_id: normalizedRoomId,
        operation_kind: 'purge',
        actor_user_id: normalizedActorUserId,
        actor_device_id: normalizedActorDeviceId,
        status: 'pending',
        evidence_json: jsonValue({
          command: 'preparePrivateRoomPurge',
          mutationVersionBefore: Number(lockBefore.mutation_version),
          actorMembershipGeneration: Number(predicate.actorMember.membership_generation),
          activeAppMemberCount: predicate.activeMemberRows.length,
          activeMlsLeafCount: predicate.rawActiveMlsRows.length,
          zeroCryptoPredicateHash: predicate.zeroCryptoPredicateHash,
          confirmationPayload,
          preparedAt: preparedAt.toISOString(),
          expiresAt: expiresAt.toISOString()
        }),
        created_at: nowValue()
      }))
      .execute();
    await insertStrictAudit(trx, {
      actorUserId: normalizedActorUserId,
      action: 'PRIVATE_ROOM_MEMBERSHIP_PURGE_PREPARE',
      targetType: 'private_room',
      targetId: normalizedRoomId,
      data: {
        operationId: normalizedPurgeOperationId,
        mutationVersionBefore: Number(lockBefore.mutation_version),
        actorMembershipGeneration: Number(predicate.actorMember.membership_generation),
        activeAppMemberCount: predicate.activeMemberRows.length,
        activeMlsLeafCount: predicate.rawActiveMlsRows.length,
        zeroCryptoPredicateHash: predicate.zeroCryptoPredicateHash,
        expiresAt: expiresAt.toISOString()
      }
    });
  
    return {
      roomId: normalizedRoomId,
      purgeOperationId: normalizedPurgeOperationId,
      zeroCryptoPredicateHash: predicate.zeroCryptoPredicateHash,
      expiresAt: expiresAt.toISOString(),
      confirmationPayload,
      wouldPurge: true
    };
  }).catch(rethrowMembershipTransactionError);
}

export async function confirmPrivateRoomPurge({
  purgeOperationId,
  roomId,
  actorUserId,
  actorDeviceId,
  proof
}) {
  const normalizedRoomId = normalizeNonEmptyString(roomId, 'roomId');
  const normalizedActorUserId = normalizeNonEmptyString(actorUserId, 'actorUserId');
  const normalizedActorDeviceId = normalizeNonEmptyString(actorDeviceId, 'actorDeviceId');
  const normalizedPurgeOperationId = normalizeNonEmptyString(purgeOperationId, 'purgeOperationId');
  const normalizedProof = normalizePurgeProof(proof);

  return runAuthorityWriteTransaction(async (trx) => {
    let operationQuery = trx
      .selectFrom('private_room_membership_operations')
      .select(['operation_id', 'room_id', 'operation_kind', 'actor_user_id', 'actor_device_id', 'status', 'evidence_json', 'created_at'])
      .where('operation_id', '=', normalizedPurgeOperationId);
    if (isPostgres()) {
      operationQuery = operationQuery.forUpdate();
    }
    const operation = await operationQuery.executeTakeFirst();
    const operationEvidence = operation
      ? parseJsonObject(operation.evidence_json, 'private_room_membership_operations.evidence_json')
      : null;
    if (operation && String(operation.status) === 'consumed') {
      const replayResult = operationEvidence?.result;
      if (
        String(operation.operation_kind) !== 'purge'
        || String(operation.actor_user_id) !== normalizedActorUserId
        || String(operation.actor_device_id) !== normalizedActorDeviceId
        || operationEvidence.roomId !== normalizedRoomId
        || operationEvidence.confirmationPayload !== normalizedProof.canonicalPayload
        || operationEvidence.deviceSignature !== normalizedProof.deviceSignature
      ) {
        throw createMembershipError('PRIVATE_ROOM_PURGE_CONFIRMATION_REPLAY_MISMATCH', 'private room purge retry does not match the consumed operation');
      }
      try {
        assertPrivateRoomPurgedDTO(replayResult);
      } catch (error) {
        throw createMembershipError('PRIVATE_ROOM_PURGE_CONFIRMATION_REPLAY_INVALID', error.message);
      }
      return { ...replayResult };
    }
    if (
      !operation
      || String(operation.room_id) !== normalizedRoomId
      || String(operation.operation_kind) !== 'purge'
      || String(operation.actor_user_id) !== normalizedActorUserId
      || String(operation.status) !== 'pending'
    ) {
      throw createMembershipError('PRIVATE_ROOM_PURGE_CONFIRMATION_NOT_PENDING', 'private room purge requires a pending purge confirmation operation', {
        roomId: normalizedRoomId,
        purgeOperationId: normalizedPurgeOperationId
      });
    }
    if (String(operation.actor_device_id ?? '') !== normalizedActorDeviceId) {
      throw createMembershipError('PRIVATE_ROOM_PURGE_CONFIRMATION_DEVICE_MISMATCH', 'private room purge confirmation device does not match prepared operation', {
        roomId: normalizedRoomId,
        purgeOperationId: normalizedPurgeOperationId
      });
    }
    if (operationEvidence.confirmationPayload !== normalizedProof.canonicalPayload) {
      throw createMembershipError('PRIVATE_ROOM_PURGE_CONFIRMATION_PROOF_MISMATCH', 'private room purge confirmation proof does not match the prepared challenge');
    }
    const expiresAt = normalizeDate(operationEvidence.expiresAt, 'purge confirmation expiresAt');
    if (expiresAt.getTime() <= Date.now()) {
      throw createMembershipError('PRIVATE_ROOM_PURGE_CONFIRMATION_EXPIRED', 'private room purge confirmation operation expired', {
        roomId: normalizedRoomId,
        purgeOperationId: normalizedPurgeOperationId
      });
    }
    assertPurgeProofScope(normalizedProof, {
      roomId: normalizedRoomId,
      purgeOperationId: normalizedPurgeOperationId,
      actorUserId: normalizedActorUserId,
      actorDeviceId: normalizedActorDeviceId,
      zeroCryptoPredicateHash: String(operationEvidence.zeroCryptoPredicateHash),
      expiresAt: expiresAt.toISOString()
    });
    const lockBefore = await ensureMutationLockRow(trx, normalizedRoomId);
    const predicate = await assertPrivateRoomPurgePredicate(trx, {
      roomId: normalizedRoomId,
      actorUserId: normalizedActorUserId,
      actorDeviceId: normalizedActorDeviceId,
      operationId: normalizedPurgeOperationId,
      lockBefore,
      surface: 'confirmPrivateRoomPurge'
    });
    verifyPurgeProofSignature(
      normalizedProof,
      Buffer.from(predicate.actorDevice.identity_public_key).toString('base64url')
    );
    if (
      String(operationEvidence.zeroCryptoPredicateHash) !== predicate.zeroCryptoPredicateHash
      || Number(operationEvidence.mutationVersionBefore) !== Number(lockBefore.mutation_version)
      || Number(operationEvidence.actorMembershipGeneration) !== Number(predicate.actorMember.membership_generation)
    ) {
      throw createMembershipError('PRIVATE_ROOM_PURGE_CONFIRMATION_PREDICATE_CHANGED', 'private room purge confirmation predicate changed before confirm', {
        roomId: normalizedRoomId,
        purgeOperationId: normalizedPurgeOperationId
      });
    }
    await cancelHeldRoomTurnsInTransaction(trx, { roomIds: [normalizedRoomId], reason: 'security_cutoff' });
  
    const revokedAdmissionsResult = await trx
      .updateTable('private_room_admission_authorizations')
      .set({ status: 'revoked', revoked_at: nowValue(), updated_at: nowValue() })
      .where('room_id', '=', normalizedRoomId)
      .where('status', 'in', ['pending', 'active'])
      .executeTakeFirst();
    const revokedAdmissionAuthorizationCount = numberFromMutationResult(
      revokedAdmissionsResult,
      'numUpdatedRows'
    );
  
    const purgeResult = {
      roomId: normalizedRoomId,
      purgeOperationId: normalizedPurgeOperationId,
      purged: true,
      revokedAdmissionAuthorizationCount,
      activeAppMemberCount: predicate.activeMemberRows.length,
      activeMlsLeafCount: predicate.rawActiveMlsRows.length
    };
    await trx
      .updateTable('private_room_membership_operations')
      .set({
        status: 'consuming',
        evidence_json: jsonValue({
          command: 'confirmPrivateRoomPurge',
          mutationVersionBefore: Number(lockBefore.mutation_version),
          actorMembershipGeneration: Number(predicate.actorMember.membership_generation),
          activeAppMemberCount: predicate.activeMemberRows.length,
          activeMlsLeafCount: predicate.rawActiveMlsRows.length,
          revokedAdmissionAuthorizationCount,
          zeroCryptoPredicateHash: predicate.zeroCryptoPredicateHash
        })
      })
      .where('operation_id', '=', normalizedPurgeOperationId)
      .execute();
  
    const deletionCounts = await deleteRoomScopedRows(trx, normalizedRoomId);
    const roomDelete = await trx
      .deleteFrom('rooms')
      .where('id', '=', normalizedRoomId)
      .where('is_private', '=', true)
      .executeTakeFirst();
    if (numberFromMutationResult(roomDelete, 'numDeletedRows') !== 1) {
      throw createMembershipError('PRIVATE_ROOM_PURGE_ROOM_DELETE_FAILED', 'private room purge did not delete exactly one room row', {
        roomId: normalizedRoomId
      });
    }
  
    await trx
      .updateTable('private_room_membership_operations')
      .set({
        status: 'consumed',
        completed_at: nowValue(),
        evidence_json: jsonValue({
          command: 'confirmPrivateRoomPurge',
          mutationVersionBefore: Number(lockBefore.mutation_version),
          actorMembershipGeneration: Number(predicate.actorMember.membership_generation),
          activeAppMemberCount: predicate.activeMemberRows.length,
          activeMlsLeafCount: predicate.rawActiveMlsRows.length,
          revokedAdmissionAuthorizationCount,
          zeroCryptoPredicateHash: predicate.zeroCryptoPredicateHash,
          roomId: normalizedRoomId,
          confirmationPayload: normalizedProof.canonicalPayload,
          deviceSignature: normalizedProof.deviceSignature,
          result: purgeResult,
          deletionCounts
        })
      })
      .where('operation_id', '=', normalizedPurgeOperationId)
      .execute();
    await insertStrictAudit(trx, {
      actorUserId: normalizedActorUserId,
      action: 'PRIVATE_ROOM_MEMBERSHIP_PURGE',
      targetType: 'private_room',
      targetId: normalizedRoomId,
      data: {
        operationId: normalizedPurgeOperationId,
        mutationVersionBefore: Number(lockBefore.mutation_version),
        actorMembershipGeneration: Number(predicate.actorMember.membership_generation),
        activeAppMemberCount: predicate.activeMemberRows.length,
        activeMlsLeafCount: predicate.rawActiveMlsRows.length,
        revokedAdmissionAuthorizationCount,
        zeroCryptoPredicateHash: predicate.zeroCryptoPredicateHash,
        deletionCounts
      }
    });
  
    return purgeResult;
  }).catch(rethrowMembershipTransactionError);
}

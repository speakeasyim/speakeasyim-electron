import crypto from 'crypto';
import { db, isPostgres } from '../kyselyDb.js';
import {
  createMembershipError,
  ensureMutationLockRow,
  jsonArrayValue,
  normalizeEffect,
  normalizeNonEmptyString,
  normalizeNonNegativeInteger,
  normalizePositiveInteger,
  normalizeRole,
  normalizeTrustState,
  nowValue,
  requireMembershipMutationContext,
  writeRecord
} from './mutationKernel.js';
import {
  activateRoomAdmissionAuthorization,
  revokeActiveRoomAdmissionAuthorizationForMember
} from './roomAdmissionAuthorization.js';
import { assertAccountAccessGrantAllowed } from '../accountAccess.js';
import { cancelHeldRoomTurnsInTransaction, advanceRoomAuthorityRevisionInTransaction, captureRoomSecurityMutationInTransaction } from '../e2eeRoomAuthorityTransitions.js';
import { stopForwardingAfterCommit, stopDeviceForwardingAfterCommit } from '../mediaForwardingCutoff.js';
import { resolveDeviceAuthorityRoomIdsInTransaction } from '../e2eeAuthoritySubjects.js';
import { assertAuthorityWriteTransaction, lockForUpdate } from '../e2eeDelivery/transactionInfra.js';

const ACTIVE = 'active';
const PENDING_LEAVE = 'pending_leave';
const VALID_EFFECT_STATUS = 'validated';
const CONSUMED_EFFECT_STATUS = 'consumed';
const MEMBER_INSERT_EFFECTS = new Set(['bootstrap_owner', 'add_member']);
const MEMBER_DELETE_EFFECTS = new Set(['remove_member', 'self_leave_remove']);

async function getValidatedEffect(trx, {
  effectId,
  roomId,
  eventId,
  userId,
  allowedEffects
}) {
  const normalizedEffectId = normalizeNonEmptyString(effectId, 'effectId');
  const normalizedEventId = normalizePositiveInteger(eventId, 'eventId');
  let query = trx
    .selectFrom('private_room_membership_event_effects')
    .selectAll()
    .where('effect_id', '=', normalizedEffectId);
  if (isPostgres()) {
    query = query.forUpdate();
  }
  const effect = await query.executeTakeFirst();
  if (!effect) {
    throw createMembershipError('PRIVATE_ROOM_MEMBERSHIP_EFFECT_NOT_FOUND', 'membership event-effect row was not found', { effectId: normalizedEffectId });
  }
  const effectName = normalizeEffect(effect.effect);
  if (String(effect.room_id) !== roomId || String(effect.user_id) !== userId || Number(effect.event_id) !== normalizedEventId) {
    throw createMembershipError('PRIVATE_ROOM_MEMBERSHIP_EFFECT_SCOPE_MISMATCH', 'membership event-effect scope does not match requested mutation', {
      effectId: normalizedEffectId,
      roomId,
      userId,
      eventId: normalizedEventId
    });
  }
  if (!allowedEffects.has(effectName)) {
    throw createMembershipError('PRIVATE_ROOM_MEMBERSHIP_EFFECT_KIND_MISMATCH', 'membership event-effect kind does not authorize requested mutation', {
      effectId: normalizedEffectId,
      effect: effectName
    });
  }
  if (String(effect.status) !== VALID_EFFECT_STATUS || String(effect.validation_status) !== 'validated') {
    throw createMembershipError('PRIVATE_ROOM_MEMBERSHIP_EFFECT_NOT_CONSUMABLE', 'membership event-effect is not validated and consumable', {
      effectId: normalizedEffectId,
      status: effect.status,
      validationStatus: effect.validation_status
    });
  }
  return effect;
}

async function consumeEffect(trx, effectId) {
  const result = await trx
    .updateTable('private_room_membership_event_effects')
    .set({ status: CONSUMED_EFFECT_STATUS, consumed_at: nowValue() })
    .where('effect_id', '=', effectId)
    .where('status', '=', VALID_EFFECT_STATUS)
    .executeTakeFirst();
  if (Number(result.numUpdatedRows) !== 1) {
    throw createMembershipError('PRIVATE_ROOM_MEMBERSHIP_EFFECT_REPLAYED', 'membership event-effect was already consumed or revoked', { effectId });
  }
}

export async function recordValidatedMembershipEventEffect(ctx, {
  effectId = crypto.randomUUID(),
  eventId,
  userId,
  effect,
  expectedEpoch,
  expectedGroupSequence,
  canonicalDeltaHash,
  removedLeafIndexes = []
}) {
  const trx = requireMembershipMutationContext(ctx, 'recordValidatedMembershipEventEffect');
  const normalizedEffect = normalizeEffect(effect);
  const normalizedEffectId = normalizeNonEmptyString(effectId, 'effectId');
  const normalizedUserId = normalizeNonEmptyString(userId, 'userId');
  const normalizedEventId = normalizePositiveInteger(eventId, 'eventId');
  const normalizedHash = normalizeNonEmptyString(canonicalDeltaHash, 'canonicalDeltaHash');

  await trx
    .insertInto('private_room_membership_event_effects')
    .values(writeRecord({
      effect_id: normalizedEffectId,
      room_id: ctx.roomId,
      event_id: normalizedEventId,
      user_id: normalizedUserId,
      effect: normalizedEffect,
      expected_epoch: normalizeNonNegativeInteger(expectedEpoch, 'expectedEpoch'),
      expected_group_sequence: normalizeNonNegativeInteger(expectedGroupSequence, 'expectedGroupSequence'),
      operation_id: ctx.operationId,
      status: VALID_EFFECT_STATUS,
      validation_status: 'validated',
      canonical_delta_hash: normalizedHash,
      removed_leaf_indexes: jsonArrayValue(removedLeafIndexes),
      reserved_at: nowValue()
    }))
    .execute();

  return {
    effectId: normalizedEffectId,
    roomId: ctx.roomId,
    eventId: normalizedEventId,
    userId: normalizedUserId,
    effect: normalizedEffect
  };
}

export async function insertPrivateRoomMemberFromValidatedEffect(ctx, {
  effectId,
  eventId,
  userId,
  role,
  ownerRoleEpoch = null,
  admissionAuthorizationId
}) {
  const trx = requireMembershipMutationContext(ctx, 'insertPrivateRoomMemberFromValidatedEffect');
  const normalizedUserId = normalizeNonEmptyString(userId, 'userId');
  const normalizedRole = normalizeRole(role);
  const normalizedEventId = normalizePositiveInteger(eventId, 'eventId');
  const normalizedAdmissionAuthorizationId = normalizeNonEmptyString(
    admissionAuthorizationId,
    'admissionAuthorizationId'
  );
  const normalizedOwnerRoleEpoch = ownerRoleEpoch === null
    ? (normalizedRole === 'owner' ? 1 : 0)
    : normalizeNonNegativeInteger(ownerRoleEpoch, 'ownerRoleEpoch');
  await getValidatedEffect(trx, {
    effectId,
    roomId: ctx.roomId,
    eventId: normalizedEventId,
    userId: normalizedUserId,
    allowedEffects: MEMBER_INSERT_EFFECTS
  });

  const existing = await trx
    .selectFrom('private_room_members')
    .select(['room_id'])
    .where('room_id', '=', ctx.roomId)
    .where('user_id', '=', normalizedUserId)
    .executeTakeFirst();
  if (existing) {
    throw createMembershipError('PRIVATE_ROOM_MEMBER_ALREADY_ACTIVE', 'private room member already exists', {
      roomId: ctx.roomId,
      userId: normalizedUserId
    });
  }

  await assertAccountAccessGrantAllowed(normalizedUserId, trx);
  await cancelHeldRoomTurnsInTransaction(trx, {
    roomIds: [ctx.roomId], transitionId: ctx.transitionId ?? null, reason: 'authority_mutation'
  });

  const activatedAuthorization = await activateRoomAdmissionAuthorization(ctx, {
    authorizationId: normalizedAdmissionAuthorizationId,
    eventId: normalizedEventId,
    targetUserId: normalizedUserId
  });
  const membershipGeneration = activatedAuthorization.targetMembershipGeneration;
  await consumeEffect(trx, effectId);
  await trx
    .insertInto('private_room_members')
    .values(writeRecord({
      room_id: ctx.roomId,
      user_id: normalizedUserId,
      role: normalizedRole,
      membership_event_id: normalizedEventId,
      membership_generation: membershipGeneration,
      membership_lifecycle_state: ACTIVE,
      membership_authority_operation_id: ctx.operationId,
      admission_authorization_id: normalizedAdmissionAuthorizationId,
      owner_role_epoch: normalizedOwnerRoleEpoch,
      joined_at: nowValue(),
      created_at: nowValue(),
      updated_at: nowValue()
    }))
    .execute();
  await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds: [ctx.roomId] });

  return {
    userId: normalizedUserId,
    role: normalizedRole,
    membershipEventId: normalizedEventId,
    membershipGeneration,
    admissionAuthorizationId: normalizedAdmissionAuthorizationId,
    lifecycleState: ACTIVE
  };
}

export async function deletePrivateRoomMemberFromValidatedEffect(ctx, {
  effectId,
  eventId,
  userId
}) {
  const trx = requireMembershipMutationContext(ctx, 'deletePrivateRoomMemberFromValidatedEffect');
  const normalizedUserId = normalizeNonEmptyString(userId, 'userId');
  const normalizedEventId = normalizePositiveInteger(eventId, 'eventId');
  await getValidatedEffect(trx, {
    effectId,
    roomId: ctx.roomId,
    eventId: normalizedEventId,
    userId: normalizedUserId,
    allowedEffects: MEMBER_DELETE_EFFECTS
  });

  const member = await trx
    .selectFrom('private_room_members')
    .select(['admission_authorization_id', 'membership_generation', 'membership_lifecycle_state'])
    .where('room_id', '=', ctx.roomId)
    .where('user_id', '=', normalizedUserId)
    .executeTakeFirst();
  if (!member) {
    throw createMembershipError('PRIVATE_ROOM_MEMBER_NOT_FOUND', 'private room member row was not found for deletion', {
      roomId: ctx.roomId,
      userId: normalizedUserId
    });
  }

  await cancelHeldRoomTurnsInTransaction(trx, {
    roomIds: [ctx.roomId], transitionId: ctx.transitionId ?? null, reason: 'authority_mutation'
  });
  await captureRoomSecurityMutationInTransaction(trx, { roomIds: [ctx.roomId], transitionId: ctx.transitionId ?? null });
  stopForwardingAfterCommit(trx, { targets: [{ roomId: ctx.roomId, userId: normalizedUserId }], reason: 'private-room-member-removed' });
  await revokeActiveRoomAdmissionAuthorizationForMember(ctx, {
    userId: normalizedUserId,
    eventId: normalizedEventId
  });
  await consumeEffect(trx, effectId);
  const result = await trx
    .deleteFrom('private_room_members')
    .where('room_id', '=', ctx.roomId)
    .where('user_id', '=', normalizedUserId)
    .executeTakeFirst();
  if (Number(result.numDeletedRows) !== 1) {
    throw createMembershipError('PRIVATE_ROOM_MEMBER_DELETE_FAILED', 'private room member delete did not delete exactly one row', {
      roomId: ctx.roomId,
      userId: normalizedUserId
    });
  }
  await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds: [ctx.roomId] });

  return {
    userId: normalizedUserId,
    membershipGeneration: Number(member.membership_generation),
    previousLifecycleState: String(member.membership_lifecycle_state)
  };
}

export async function markPrivateRoomMemberPendingLeave(ctx, {
  userId,
  viableCommitterUserId,
  viableCommitterDeviceId
}) {
  const trx = requireMembershipMutationContext(ctx, 'markPrivateRoomMemberPendingLeave');
  const normalizedUserId = normalizeNonEmptyString(userId, 'userId');
  const normalizedCommitterUserId = normalizeNonEmptyString(viableCommitterUserId, 'viableCommitterUserId');
  const normalizedCommitterDeviceId = normalizeNonEmptyString(viableCommitterDeviceId, 'viableCommitterDeviceId');
  if (normalizedCommitterUserId === normalizedUserId) {
    throw createMembershipError('PRIVATE_ROOM_PENDING_LEAVE_REQUIRES_OTHER_COMMITTER', 'pending_leave requires another active crypto member as viable committer');
  }

  const member = await trx
    .selectFrom('private_room_members')
    .select(['role', 'membership_generation', 'membership_lifecycle_state'])
    .where('room_id', '=', ctx.roomId)
    .where('user_id', '=', normalizedUserId)
    .executeTakeFirst();
  if (!member || String(member.membership_lifecycle_state) !== ACTIVE) {
    throw createMembershipError('PRIVATE_ROOM_MEMBER_NOT_ACTIVE', 'pending_leave requires an active private room member', {
      roomId: ctx.roomId,
      userId: normalizedUserId
    });
  }

  const viableCommitter = await trx
    .selectFrom('private_room_members as prm')
    .innerJoin('e2ee_room_mls_members as mls', (join) => join
      .onRef('mls.room_id', '=', 'prm.room_id')
      .onRef('mls.user_id', '=', 'prm.user_id'))
    .innerJoin('e2ee_devices as device', 'device.device_id', 'mls.device_id')
    .select(['prm.user_id'])
    .where('prm.room_id', '=', ctx.roomId)
    .where('prm.user_id', '=', normalizedCommitterUserId)
    .where('prm.membership_lifecycle_state', '=', ACTIVE)
    .where('mls.device_id', '=', normalizedCommitterDeviceId)
    .where('mls.member_state', '=', 'active')
    .where('device.trust_state', '=', 'trusted')
    .executeTakeFirst();
  if (!viableCommitter) {
    throw createMembershipError('PRIVATE_ROOM_PENDING_LEAVE_NO_VIABLE_COMMITTER', 'pending_leave requires a trusted active MLS device for another active member', {
      roomId: ctx.roomId,
      userId: normalizedUserId,
      viableCommitterUserId: normalizedCommitterUserId,
      viableCommitterDeviceId: normalizedCommitterDeviceId
    });
  }

  await assertAccountAccessGrantAllowed(normalizedCommitterUserId, trx);
  await captureRoomSecurityMutationInTransaction(trx, { roomIds: [ctx.roomId], transitionId: ctx.transitionId ?? null });
  await cancelHeldRoomTurnsInTransaction(trx, {
    roomIds: [ctx.roomId], transitionId: ctx.transitionId ?? null,
    reason: ctx.transitionId ? 'authority_mutation' : 'security_cutoff'
  });
  stopForwardingAfterCommit(trx, { targets: [{ roomId: ctx.roomId, userId: normalizedUserId }], reason: 'private-room-member-left' });
  await trx
    .updateTable('private_room_members')
    .set({
      membership_lifecycle_state: PENDING_LEAVE,
      membership_authority_operation_id: ctx.operationId,
      updated_at: nowValue()
    })
    .where('room_id', '=', ctx.roomId)
    .where('user_id', '=', normalizedUserId)
    .where('membership_lifecycle_state', '=', ACTIVE)
    .execute();
  await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds: [ctx.roomId] });

  return {
    userId: normalizedUserId,
    membershipGeneration: Number(member.membership_generation),
    lifecycleState: PENDING_LEAVE,
    viableCommitterUserId: normalizedCommitterUserId,
    viableCommitterDeviceId: normalizedCommitterDeviceId
  };
}

export async function transferPrivateRoomOwnershipUnderMembershipLock(ctx, {
  currentOwnerId,
  successorUserId
}) {
  const trx = requireMembershipMutationContext(ctx, 'transferPrivateRoomOwnershipUnderMembershipLock');
  const normalizedOwner = normalizeNonEmptyString(currentOwnerId, 'currentOwnerId');
  const normalizedSuccessor = normalizeNonEmptyString(successorUserId, 'successorUserId');
  if (normalizedOwner === normalizedSuccessor) {
    throw createMembershipError('PRIVATE_ROOM_OWNER_TRANSFER_SELF', 'successor must differ from current owner');
  }

  let query = trx
    .selectFrom('private_room_members')
    .select(['user_id', 'role', 'membership_lifecycle_state'])
    .where('room_id', '=', ctx.roomId)
    .where('user_id', 'in', [normalizedOwner, normalizedSuccessor])
    .orderBy('user_id', 'asc');
  if (isPostgres()) {
    query = query.forUpdate();
  }
  const rows = await query.execute();
  const owner = rows.find((row) => String(row.user_id) === normalizedOwner);
  const successor = rows.find((row) => String(row.user_id) === normalizedSuccessor);
  if (!owner || String(owner.role) !== 'owner' || String(owner.membership_lifecycle_state) !== ACTIVE) {
    throw createMembershipError('PRIVATE_ROOM_CURRENT_OWNER_NOT_ACTIVE_OWNER', 'current owner must be active owner');
  }
  if (!successor || String(successor.membership_lifecycle_state) !== ACTIVE) {
    throw createMembershipError('PRIVATE_ROOM_SUCCESSOR_NOT_ACTIVE_MEMBER', 'owner-transfer successor must be an active member');
  }

  const activeSuccessorLeaf = await trx
    .selectFrom('e2ee_room_mls_members as mls')
    .innerJoin('e2ee_devices as device', 'device.device_id', 'mls.device_id')
    .select(['mls.device_id'])
    .where('mls.room_id', '=', ctx.roomId)
    .where('mls.user_id', '=', normalizedSuccessor)
    .where('mls.member_state', '=', 'active')
    .where('device.trust_state', '=', 'trusted')
    .executeTakeFirst();
  if (!activeSuccessorLeaf) {
    throw createMembershipError('PRIVATE_ROOM_SUCCESSOR_NOT_CRYPTO_ACTIVE', 'owner-transfer successor must have a trusted active MLS device');
  }

  await assertAccountAccessGrantAllowed(normalizedSuccessor, trx);
  await cancelHeldRoomTurnsInTransaction(trx, {
    roomIds: [ctx.roomId], transitionId: ctx.transitionId ?? null, reason: 'authority_mutation'
  });
  await ensureMutationLockRow(trx, ctx.roomId);
  const lock = await trx
    .updateTable('private_room_membership_mutation_locks')
    .set((eb) => ({
      current_owner_role_epoch: eb('current_owner_role_epoch', '+', 1),
      updated_at: nowValue()
    }))
    .where('room_id', '=', ctx.roomId)
    .returning(['current_owner_role_epoch'])
    .executeTakeFirst();
  const nextOwnerRoleEpoch = Number(lock.current_owner_role_epoch);

  await trx
    .updateTable('private_room_members')
    .set({
      role: 'admin',
      membership_authority_operation_id: ctx.operationId,
      owner_role_epoch: nextOwnerRoleEpoch,
      updated_at: nowValue()
    })
    .where('room_id', '=', ctx.roomId)
    .where('user_id', '=', normalizedOwner)
    .execute();
  await trx
    .updateTable('private_room_members')
    .set({
      role: 'owner',
      membership_authority_operation_id: ctx.operationId,
      owner_role_epoch: nextOwnerRoleEpoch,
      updated_at: nowValue()
    })
    .where('room_id', '=', ctx.roomId)
    .where('user_id', '=', normalizedSuccessor)
    .execute();
  await trx
    .updateTable('private_room_admission_authorizations')
    .set({ status: 'revoked', revoked_at: nowValue(), updated_at: nowValue() })
    .where('room_id', '=', ctx.roomId)
    .where('authorizing_owner_user_id', '=', normalizedOwner)
    .where('status', '=', 'pending')
    .execute();
  await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds: [ctx.roomId] });

  return {
    previousOwnerId: normalizedOwner,
    newOwnerId: normalizedSuccessor,
    ownerRoleEpoch: nextOwnerRoleEpoch
  };
}

const REQUESTED_DEVICE_TRUST_STATES = new Set(['trusted', 'revoked']);

export async function recordDeviceTrustEpochChange(trx, {
  userId,
  deviceId,
  requestedTrustState,
  expectedTrustStates,
  operationId,
  reason
}) {
  assertAuthorityWriteTransaction(trx);
  const normalizedUserId = normalizeNonEmptyString(userId, 'userId');
  const normalizedDeviceId = normalizeNonEmptyString(deviceId, 'deviceId');
  if (!REQUESTED_DEVICE_TRUST_STATES.has(requestedTrustState)) {
    throw new TypeError('requestedTrustState must be trusted or revoked');
  }
  if (!Array.isArray(expectedTrustStates) || expectedTrustStates.length === 0) {
    throw new TypeError('expectedTrustStates must be a non-empty array');
  }
  const expected = new Set(expectedTrustStates.map((state) => normalizeTrustState(state, 'expectedTrustStates')));
  if (operationId !== null && typeof operationId !== 'string') {
    throw new TypeError('operationId must be a string or null');
  }
  const normalizedReason = normalizeNonEmptyString(reason, 'reason');
  const device = await trx.selectFrom('e2ee_devices').select(['trust_state'])
    .where('device_id', '=', normalizedDeviceId).where('user_id', '=', normalizedUserId)
    .$call(lockForUpdate).executeTakeFirstOrThrow();
  const currentTrustState = normalizeTrustState(device.trust_state, 'device.trust_state');
  if (!expected.has(currentTrustState)) return null;
  const leafRoomIds = [...new Set((await trx.selectFrom('e2ee_room_mls_members').select(['room_id'])
    .where('device_id', '=', normalizedDeviceId).where('member_state', '=', ACTIVE).execute())
    .map((member) => String(member.room_id)))].sort();
  const nextTrustState = requestedTrustState === 'revoked' && leafRoomIds.length > 0 ? 'revocation_pending' : requestedTrustState;
  if (nextTrustState === currentTrustState) return null;
  const roomIds = await resolveDeviceAuthorityRoomIdsInTransaction(trx, {
    deviceIds: [normalizedDeviceId],
    revokedIdentityChange: (currentTrustState === 'revoked') !== (nextTrustState === 'revoked')
  });
  if (nextTrustState !== 'trusted') {
    await captureRoomSecurityMutationInTransaction(trx, { roomIds });
    stopDeviceForwardingAfterCommit(trx, { devices: [{ roomId: null, userId: normalizedUserId, deviceId: normalizedDeviceId }], reason: normalizedReason });
  }
  await cancelHeldRoomTurnsInTransaction(trx, {
    roomIds,
    reason: nextTrustState === 'trusted' ? 'authority_mutation' : 'security_cutoff'
  });
  await trx
    .insertInto('e2ee_device_trust_epochs')
    .values(writeRecord({
      device_id: normalizedDeviceId,
      trust_epoch: 1,
      trust_state: currentTrustState,
      updated_at: nowValue()
    }))
    .onConflict((oc) => oc.column('device_id').doNothing())
    .execute();
  const epoch = await trx
    .selectFrom('e2ee_device_trust_epochs')
    .select(['trust_epoch'])
    .where('device_id', '=', normalizedDeviceId)
    .$call(lockForUpdate)
    .executeTakeFirstOrThrow();
  const trustEpoch = Number(epoch.trust_epoch) + 1;
  await trx
    .updateTable('e2ee_device_trust_epochs')
    .set({
      trust_epoch: trustEpoch,
      trust_state: nextTrustState,
      updated_at: nowValue()
    })
    .where('device_id', '=', normalizedDeviceId)
    .execute();
  await trx
    .updateTable('e2ee_devices')
    .set({ trust_state: nextTrustState, last_seen_at: nowValue() })
    .where('device_id', '=', normalizedDeviceId)
    .execute();
  await trx
    .insertInto('e2ee_device_trust_epoch_history')
    .values(writeRecord({
      device_id: normalizedDeviceId,
      trust_epoch: trustEpoch,
      previous_trust_state: currentTrustState,
      next_trust_state: nextTrustState,
      operation_id: operationId,
      created_at: nowValue()
    }))
    .execute();
  await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds });
  if (nextTrustState === 'revocation_pending') {
    const { schedulePendingRoomLeafRemovalPublication } = await import('../e2eeDelivery/deviceLeafRemoval.js');
    schedulePendingRoomLeafRemovalPublication(trx, { roomIds: leafRoomIds });
  }
  return {
    deviceId: normalizedDeviceId,
    userId: normalizedUserId,
    previousTrustState: currentTrustState,
    nextTrustState,
    trustEpoch,
    leafRoomIds,
    affectedRoomIds: roomIds
  };
}

export async function getActivePrivateRoomMembership({ queryDb = db(), roomId, userId }) {
  const normalizedRoomId = normalizeNonEmptyString(roomId, 'roomId');
  const normalizedUserId = normalizeNonEmptyString(userId, 'userId');
  const row = await queryDb
    .selectFrom('private_room_members')
    .select([
      'role',
      'membership_event_id',
      'membership_generation',
      'membership_lifecycle_state',
      'membership_authority_operation_id',
      'admission_authorization_id',
      'owner_role_epoch'
    ])
    .where('room_id', '=', normalizedRoomId)
    .where('user_id', '=', normalizedUserId)
    .where('membership_lifecycle_state', '=', ACTIVE)
    .executeTakeFirst();
  if (!row) {
    return null;
  }
  return {
    roomId: normalizedRoomId,
    userId: normalizedUserId,
    role: String(row.role),
    membershipEventId: Number(row.membership_event_id),
    membershipGeneration: Number(row.membership_generation),
    lifecycleState: String(row.membership_lifecycle_state),
    membershipAuthorityOperationId: String(row.membership_authority_operation_id),
    admissionAuthorizationId: String(row.admission_authorization_id),
    ownerRoleEpoch: Number(row.owner_role_epoch)
  };
}

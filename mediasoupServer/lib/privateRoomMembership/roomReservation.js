import { ROOM_CHAT_SETTINGS_NEW_ROOM_VALUES } from '../roomChatSettingsPolicy.js';
import crypto from 'crypto';
import { isPostgres, withOperationProtectedTableScope } from '../kyselyDb.js';
import { isoTimestamp, normalizeDate, toDbTimestamp } from '../serverDateTime.js';
import { runAuthorityWriteTransaction, assertAuthorityWriteTransaction } from '../e2eeDelivery/transactionInfra.js';
import { cancelHeldRoomTurnsInTransaction, advanceRoomAuthorityRevisionInTransaction, ensureRoomAuthorityScopeInTransaction } from '../e2eeRoomAuthorityTransitions.js';
import {
  addDays,
  allocateMembershipGeneration,
  bufferToBase64Url,
  computeDmPairKey,
  createMembershipError,
  ensureMutationLockRow,
  getRoomMlsGroup,
  insertStrictAudit,
  jsonValue,
  normalizeNonEmptyString,
  normalizePositiveInteger,
  nowValue,
  parseJsonObject,
  requireMembershipMutationContext,
  rethrowMembershipTransactionError,
  isTransientPostgresTransactionError,
  sha256Base64Url,
  withPrivateRoomMembershipMutation,
  writeRecord
} from './mutationKernel.js';
import {
  preparePendingRoomAdmissionAuthorizationForTargetUnderLock,
  createRoomAdmissionAuthorizationChallenge,
  storeSignedRoomAdmissionAuthorization
} from './roomAdmissionAuthorization.js';
import {
  insertPrivateRoomMemberFromValidatedEffect,
  recordValidatedMembershipEventEffect
} from './membershipEffects.js';
import { normalizePrivateRoomReservationRequest } from '../../../shared/roomDtoContract.mjs';

const DIRECT_CONVERSATION_ROOM_NAME = 'Direct message';
const DEFAULT_PRIVATE_ROOM_MAX_FILE_SIZE = 5242880;
const OWNER_BOOTSTRAP_TARGET_KIND = 'owner_bootstrap';
const INVITEE_TARGET_KIND = 'invitee';
export const MAX_ACTIVE_PRIVATE_ROOM_RESERVATIONS = 10000;
export const MAX_ACTIVE_PRIVATE_ROOM_RESERVATIONS_PER_CREATOR = 100;

async function assertPrivateRoomReservationCapacity(trx, creatorUserId) {
  const activeCutoff = nowValue();
  const [globalRow, creatorRow] = await Promise.all([
    trx
      .selectFrom('private_room_membership_operations')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('operation_kind', '=', 'create_reserve')
      .where('status', '=', 'pending')
      .where('expires_at', '>', activeCutoff)
      .executeTakeFirstOrThrow(),
    trx
      .selectFrom('private_room_membership_operations')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('operation_kind', '=', 'create_reserve')
      .where('status', '=', 'pending')
      .where('actor_user_id', '=', creatorUserId)
      .where('expires_at', '>', activeCutoff)
      .executeTakeFirstOrThrow()
  ]);
  if (Number(globalRow.count) >= MAX_ACTIVE_PRIVATE_ROOM_RESERVATIONS) {
    throw createMembershipError(
      'PRIVATE_ROOM_RESERVATION_GLOBAL_CAPACITY_REACHED',
      'private room reservation capacity is currently full'
    );
  }
  if (Number(creatorRow.count) >= MAX_ACTIVE_PRIVATE_ROOM_RESERVATIONS_PER_CREATOR) {
    throw createMembershipError(
      'PRIVATE_ROOM_RESERVATION_CREATOR_CAPACITY_REACHED',
      'private room reservation capacity for this creator is currently full'
    );
  }
}

function reservationContext(trx, { roomId, operationId, actorUserId, actorDeviceId }) {
  return {
    trx,
    roomId,
    operationId,
    actorUserId,
    actorDeviceId,
    membershipMutationContext: true
  };
}

async function expiredPendingReservationForRoom(trx, roomId) {
  let query = trx
    .selectFrom('private_room_membership_operations')
    .select(['operation_id', 'expires_at'])
    .where('room_id', '=', roomId)
    .where('operation_kind', '=', 'create_reserve')
    .where('status', '=', 'pending');
  if (isPostgres()) {
    query = query.forUpdate();
  }
  const reserve = await query.executeTakeFirst();
  if (!reserve || !isPrivateRoomReservationExpired(reserve)) {
    return null;
  }
  return reserve;
}

export async function reservePrivateRoomCreation({
  operationId = null,
  creatorUserId,
  memberUserIds,
  name = null,
  expiresAt = null
}) {
  const normalizedCreatorUserId = normalizeNonEmptyString(creatorUserId, 'creatorUserId');
  const request = normalizePrivateRoomReservationRequest({ memberUserIds, name });
  const invitees = request.memberUserIds;
  if (invitees.includes(normalizedCreatorUserId)) {
    throw createMembershipError(
      'PRIVATE_ROOM_CREATE_CREATOR_IN_INVITEES',
      'private room create invitees must not include the creator'
    );
  }
  const normalizedOperationId = operationId === null
    ? crypto.randomUUID()
    : normalizeNonEmptyString(operationId, 'operationId');
  const isDirect = invitees.length === 1;
  const privateRoomKind = isDirect ? 'direct' : 'private_group';
  const roomName = isDirect ? DIRECT_CONVERSATION_ROOM_NAME : request.name;
  const reservationExpiresAt = expiresAt === null ? addDays(new Date(), 1) : expiresAt;
  const dmPairKey = isDirect ? computeDmPairKey(normalizedCreatorUserId, invitees[0]) : null;

  try {
    return await runAuthorityWriteTransaction(async (trx) => {
    await assertPrivateRoomReservationCapacity(trx, normalizedCreatorUserId);
    const mlsGroupId = crypto.randomBytes(32);
    const mlsGroupIdText = bufferToBase64Url(mlsGroupId, 'mlsGroupId');
    const roomId = crypto.randomUUID();
    const authorizationIdByTarget = new Map(
      [normalizedCreatorUserId, ...invitees].map((userId) => [userId, crypto.randomUUID()])
    );
    const participantProfiles = await trx
      .selectFrom('user_profiles')
      .select(['user_id'])
      .where('user_id', 'in', [normalizedCreatorUserId, ...invitees])
      .orderBy('user_id')
      .execute();
    if (participantProfiles.length !== invitees.length + 1) {
      throw createMembershipError(
        'PRIVATE_ROOM_CREATE_PARTICIPANT_PROFILE_MISSING',
        'every private room participant must have a user profile'
      );
    }
    if (dmPairKey) {
      const existing = await trx
        .selectFrom('rooms')
        .select(['id', 'status', 'private_room_bootstrap_state'])
        .where('dm_pair_key', '=', dmPairKey)
        .executeTakeFirst();
      if (existing) {
        const blockingReserve = await expiredPendingReservationForRoom(trx, String(existing.id));
        if (!blockingReserve) {
          throw createMembershipError(
            'PRIVATE_ROOM_DIRECT_ALREADY_RESERVED_OR_EXISTS',
            'a private direct room already exists or is reserved for this pair',
            {
              roomId: String(existing.id),
              status: existing.status,
              privateRoomBootstrapState: existing.private_room_bootstrap_state
            }
          );
        }
        await abandonExpiredPrivateRoomReservation(trx, {
          roomId: String(existing.id),
          reserveOperationId: String(blockingReserve.operation_id)
        });
      }
    }
    
    await trx
      .insertInto('rooms')
      .values(writeRecord({
        ...ROOM_CHAT_SETTINGS_NEW_ROOM_VALUES,
        id: roomId,
        name: roomName,
        room_type: 'text',
        status: 'ENABLED',
        max_participants: 100,
        max_file_size: DEFAULT_PRIVATE_ROOM_MAX_FILE_SIZE,
        is_private: true,
        private_room_kind: privateRoomKind,
        private_room_bootstrap_state: 'pending',
        encryption_mode: 'mls_v2',
        created_by: normalizedCreatorUserId,
        required_role_id: null,
        dm_pair_key: dmPairKey,
        history_transfer_enabled: false,
        created_at: nowValue(),
        updated_at: nowValue()
      }))
      .execute();
    await ensureRoomAuthorityScopeInTransaction(trx, { roomId });
    await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds: [roomId] });
    await trx
      .insertInto('private_room_membership_operations')
      .values(writeRecord({
        operation_id: normalizedOperationId,
        room_id: roomId,
        operation_kind: 'create_reserve',
        actor_user_id: normalizedCreatorUserId,
        actor_device_id: null,
        status: 'pending',
        evidence_json: jsonValue({
          privateRoomKind,
          mlsGroupId: mlsGroupIdText,
          inviteeUserIds: invitees
        }),
        expires_at: toDbTimestamp(isoTimestamp(reservationExpiresAt, 'expiresAt'), 'expiresAt'),
        created_at: nowValue()
      }))
      .execute();
    await trx
      .insertInto('private_room_membership_mutation_locks')
      .values(writeRecord({
        room_id: roomId,
        mutation_version: 0,
        current_owner_role_epoch: 1,
        updated_at: nowValue()
      }))
      .execute();
    
    const reservationRows = [];
    for (const targetUserId of [normalizedCreatorUserId, ...invitees]) {
      reservationRows.push(writeRecord({
        operation_id: normalizedOperationId,
        room_id: roomId,
        mls_group_id: mlsGroupId,
        target_user_id: targetUserId,
        target_membership_generation: await allocateMembershipGeneration(trx, {
          roomId,
          userId: targetUserId
        }),
        authorization_id: authorizationIdByTarget.get(targetUserId),
        target_kind: targetUserId === normalizedCreatorUserId
          ? OWNER_BOOTSTRAP_TARGET_KIND
          : INVITEE_TARGET_KIND,
        created_at: nowValue()
      }));
    }
    await trx
      .insertInto('private_room_create_admission_authorization_reservations')
      .values(reservationRows)
      .execute();
    await insertStrictAudit(trx, {
      actorUserId: normalizedCreatorUserId,
      action: 'PRIVATE_ROOM_MEMBERSHIP_CREATE_RESERVE',
      targetType: 'private_room',
      targetId: roomId,
      data: {
        operationId: normalizedOperationId,
        mlsGroupId: mlsGroupIdText,
        privateRoomKind,
        inviteeCount: invitees.length,
        ownerAuthorizationId: authorizationIdByTarget.get(normalizedCreatorUserId)
      }
    });
    
    return {
      roomId,
      mlsGroupId: mlsGroupIdText,
      reserveOperationId: normalizedOperationId,
      privateRoomKind,
      roomName,
      ownerAuthorizationId: authorizationIdByTarget.get(normalizedCreatorUserId),
      invitees: invitees.map((userId) => ({
        userId,
        authorizationId: authorizationIdByTarget.get(userId)
      }))
    };
    }).catch(rethrowMembershipTransactionError);
  } catch (error) {
    if (isPostgres() && isTransientPostgresTransactionError(error)) {
      throw createMembershipError(
        'PRIVATE_ROOM_RESERVATION_CAPACITY_RETRY_REQUIRED',
        'private room reservation capacity changed concurrently; retry the operation'
      );
    }
    throw error;
  }
}

export function isPrivateRoomReservationExpired(reserve, now = new Date()) {
  return normalizeDate(reserve.expires_at, 'reserve.expires_at').getTime()
    <= normalizeDate(now, 'now').getTime();
}

export async function abandonExpiredPrivateRoomReservation(trx, { roomId, reserveOperationId }) {
  assertAuthorityWriteTransaction(trx);
  const reservation = await trx.selectFrom('private_room_membership_operations')
    .select(['operation_id'])
    .where('operation_id', '=', reserveOperationId)
    .where('room_id', '=', roomId)
    .where('operation_kind', '=', 'create_reserve')
    .where('status', '=', 'pending')
    .where('expires_at', '<=', nowValue())
    .executeTakeFirst();
  if (!reservation) return false;
  await cancelHeldRoomTurnsInTransaction(trx, { roomIds: [roomId], reason: 'security_cutoff' });
  await trx
    .updateTable('private_room_membership_operations')
    .set({ status: 'abandoned', completed_at: nowValue() })
    .where('operation_id', '=', reserveOperationId)
    .where('status', '=', 'pending')
    .execute();
  await trx
    .updateTable('rooms')
    .set({
      private_room_bootstrap_state: 'abandoned',
      dm_pair_key: null,
      updated_at: nowValue()
    })
    .where('id', '=', roomId)
    .where('private_room_bootstrap_state', '=', 'pending')
    .execute();
  await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds: [roomId] });
  return true;
}

async function requirePendingReservation(trx, {
  roomId,
  reserveOperationId,
  ownerUserId
}) {
  let query = trx
    .selectFrom('private_room_membership_operations')
    .select(['operation_id', 'room_id', 'operation_kind', 'actor_user_id', 'status', 'expires_at'])
    .where('operation_id', '=', reserveOperationId);
  if (isPostgres()) {
    query = query.forUpdate();
  }
  const reserve = await query.executeTakeFirst();
  if (
    !reserve
    || String(reserve.room_id) !== roomId
    || String(reserve.operation_kind) !== 'create_reserve'
    || String(reserve.actor_user_id) !== ownerUserId
    || String(reserve.status) !== 'pending'
  ) {
    throw createMembershipError(
      'PRIVATE_ROOM_CREATE_RESERVATION_NOT_PENDING',
      'private room create reservation is not pending for this room/creator',
      { reserveOperationId, roomId }
    );
  }
  if (isPrivateRoomReservationExpired(reserve)) {
    // The abandon write belongs to the retention sweep: this throw rolls back its own
    // transaction, so writing here would persist nothing.
    throw createMembershipError(
      'PRIVATE_ROOM_CREATE_RESERVATION_EXPIRED',
      'private room create reservation expired before it was finalized',
      { reserveOperationId, roomId }
    );
  }
  return reserve;
}

export async function createReservedRoomAdmissionAuthorizationChallenge({
  roomId,
  reserveOperationId,
  targetUserId,
  ownerUserId,
  ownerDeviceId,
  authorizedAt = new Date()
}) {
  const normalizedRoomId = normalizeNonEmptyString(roomId, 'roomId');
  const normalizedReserveOperationId = normalizeNonEmptyString(reserveOperationId, 'reserveOperationId');
  const normalizedTargetUserId = normalizeNonEmptyString(targetUserId, 'targetUserId');
  const normalizedOwnerUserId = normalizeNonEmptyString(ownerUserId, 'ownerUserId');
  const normalizedOwnerDeviceId = normalizeNonEmptyString(ownerDeviceId, 'ownerDeviceId');
  const authorizedAtIso = isoTimestamp(authorizedAt, 'authorizedAt');

  return runAuthorityWriteTransaction(async (trx) => {
    await ensureMutationLockRow(trx, normalizedRoomId);
    await requirePendingReservation(trx, {
      roomId: normalizedRoomId,
      reserveOperationId: normalizedReserveOperationId,
      ownerUserId: normalizedOwnerUserId
    });
    const reserved = await trx
      .selectFrom('private_room_create_admission_authorization_reservations')
      .select(['authorization_id', 'target_membership_generation', 'mls_group_id'])
      .where('operation_id', '=', normalizedReserveOperationId)
      .where('room_id', '=', normalizedRoomId)
      .where('target_user_id', '=', normalizedTargetUserId)
      .executeTakeFirst();
    if (!reserved) {
      throw createMembershipError(
        'PRIVATE_ROOM_CREATE_AUTHORIZATION_RESERVATION_NOT_FOUND',
        'target user is not in the reserved room-admission set',
        { reserveOperationId: normalizedReserveOperationId, targetUserId: normalizedTargetUserId }
      );
    }
    return createRoomAdmissionAuthorizationChallenge(
      reservationContext(trx, {
        roomId: normalizedRoomId,
        operationId: normalizedReserveOperationId,
        actorUserId: normalizedOwnerUserId,
        actorDeviceId: normalizedOwnerDeviceId
      }),
      {
        authorizationId: String(reserved.authorization_id),
        targetUserId: normalizedTargetUserId,
        targetMembershipGeneration: Number(reserved.target_membership_generation),
        ownerUserId: normalizedOwnerUserId,
        ownerDeviceId: normalizedOwnerDeviceId,
        authorizedAt: authorizedAtIso,
        reservedRoomMlsGroupId: bufferToBase64Url(reserved.mls_group_id, 'reserved.mls_group_id')
      }
    );
  }).catch(rethrowMembershipTransactionError);
}

export async function createReservedRoomAdmissionAuthorizationChallenges({
  roomId,
  reserveOperationId,
  ownerUserId,
  ownerDeviceId,
  authorizedAt = new Date()
}) {
  const normalizedRoomId = normalizeNonEmptyString(roomId, 'roomId');
  const normalizedReserveOperationId = normalizeNonEmptyString(reserveOperationId, 'reserveOperationId');
  const normalizedOwnerUserId = normalizeNonEmptyString(ownerUserId, 'ownerUserId');
  const normalizedOwnerDeviceId = normalizeNonEmptyString(ownerDeviceId, 'ownerDeviceId');
  const authorizedAtIso = isoTimestamp(authorizedAt, 'authorizedAt');

  return runAuthorityWriteTransaction(async (trx) => {
    await ensureMutationLockRow(trx, normalizedRoomId);
    await requirePendingReservation(trx, {
      roomId: normalizedRoomId,
      reserveOperationId: normalizedReserveOperationId,
      ownerUserId: normalizedOwnerUserId
    });
    const reservations = await trx
      .selectFrom('private_room_create_admission_authorization_reservations')
      .select([
        'target_user_id',
        'target_membership_generation',
        'authorization_id',
        'mls_group_id',
        'target_kind'
      ])
      .where('operation_id', '=', normalizedReserveOperationId)
      .where('room_id', '=', normalizedRoomId)
      .execute();
    if (reservations.length === 0) {
      throw createMembershipError(
        'PRIVATE_ROOM_CREATE_AUTHORIZATION_RESERVATIONS_NOT_FOUND',
        'create reservation has no room-admission targets',
        { reserveOperationId: normalizedReserveOperationId, roomId: normalizedRoomId }
      );
    }
    reservations.sort((left, right) => {
      if (left.target_kind !== right.target_kind) {
        return left.target_kind === OWNER_BOOTSTRAP_TARGET_KIND ? -1 : 1;
      }
      return String(left.target_user_id).localeCompare(String(right.target_user_id));
    });
    const ctx = reservationContext(trx, {
      roomId: normalizedRoomId,
      operationId: normalizedReserveOperationId,
      actorUserId: normalizedOwnerUserId,
      actorDeviceId: normalizedOwnerDeviceId
    });
    const challenges = [];
    for (const reserved of reservations) {
      challenges.push(await createRoomAdmissionAuthorizationChallenge(ctx, {
        authorizationId: String(reserved.authorization_id),
        targetUserId: String(reserved.target_user_id),
        targetMembershipGeneration: Number(reserved.target_membership_generation),
        ownerUserId: normalizedOwnerUserId,
        ownerDeviceId: normalizedOwnerDeviceId,
        authorizedAt: authorizedAtIso,
        reservedRoomMlsGroupId: bufferToBase64Url(reserved.mls_group_id, 'reserved.mls_group_id')
      }));
    }
    return {
      roomId: normalizedRoomId,
      mlsGroupId: bufferToBase64Url(reservations[0].mls_group_id, 'reservations[0].mls_group_id'),
      reserveOperationId: normalizedReserveOperationId,
      challenges
    };
  }).catch(rethrowMembershipTransactionError);
}
function assertSignedAuthorizationSetMatchesReservations(
  reservations,
  signedRoomAdmissionAuthorizations
) {
  if (!Array.isArray(signedRoomAdmissionAuthorizations)) {
    throw new TypeError('signedRoomAdmissionAuthorizations must be an array');
  }
  const expectedAuthorizationIds = new Set(
    reservations.map((row) => String(row.authorization_id))
  );
  const providedAuthorizationIds = new Set(
    signedRoomAdmissionAuthorizations.map((entry) => String(entry?.authorization?.authorizationId ?? ''))
  );
  if (
    expectedAuthorizationIds.size !== signedRoomAdmissionAuthorizations.length
    || expectedAuthorizationIds.size !== providedAuthorizationIds.size
    || [...expectedAuthorizationIds].some((authorizationId) => !providedAuthorizationIds.has(authorizationId))
  ) {
    throw createMembershipError(
      'PRIVATE_ROOM_CREATE_ADMISSION_AUTHORIZATION_SET_MISMATCH',
      'authorization storage must provide exactly the reserved room-admission authorizations'
    );
  }
  const reservationByAuthorizationId = new Map(
    reservations.map((row) => [String(row.authorization_id), row])
  );
  for (const entry of signedRoomAdmissionAuthorizations) {
    const authorizationId = String(entry.authorization.authorizationId);
    const reserved = reservationByAuthorizationId.get(authorizationId);
    if (
      String(entry.authorization.targetUserId) !== String(reserved.target_user_id)
      || Number(entry.authorization.targetMembershipGeneration) !== Number(reserved.target_membership_generation)
      || String(entry.authorization.mlsGroupId)
        !== bufferToBase64Url(reserved.mls_group_id, 'reserved.mls_group_id')
    ) {
      throw createMembershipError(
        'PRIVATE_ROOM_CREATE_ADMISSION_AUTHORIZATION_SCOPE_MISMATCH',
        'signed authorization does not match its reserved target/generation',
        { authorizationId }
      );
    }
  }
}

export async function storeReservedRoomAdmissionAuthorizations({
  operationId = crypto.randomUUID(),
  roomId,
  reserveOperationId,
  ownerUserId,
  ownerDeviceId,
  signedRoomAdmissionAuthorizations
}) {
  const normalizedRoomId = normalizeNonEmptyString(roomId, 'roomId');
  const normalizedReserveOperationId = normalizeNonEmptyString(reserveOperationId, 'reserveOperationId');
  const normalizedOwnerUserId = normalizeNonEmptyString(ownerUserId, 'ownerUserId');
  const normalizedOwnerDeviceId = normalizeNonEmptyString(ownerDeviceId, 'ownerDeviceId');
  const normalizedOperationId = normalizeNonEmptyString(operationId, 'operationId');
  const authorizationIds = Array.isArray(signedRoomAdmissionAuthorizations)
    ? signedRoomAdmissionAuthorizations.map((entry) => String(entry?.authorization?.authorizationId ?? ''))
    : [];
  const result = await withPrivateRoomMembershipMutation({
    roomId: normalizedRoomId,
    operationId: normalizedOperationId,
    operationKind: 'room_admission',
    actorUserId: normalizedOwnerUserId,
    actorDeviceId: normalizedOwnerDeviceId,
    evidence: {
      reserveOperationId: normalizedReserveOperationId,
      authorizationIds
    },
    fn: async (ctx) => {
      await requirePendingReservation(ctx.trx, {
        roomId: normalizedRoomId,
        reserveOperationId: normalizedReserveOperationId,
        ownerUserId: normalizedOwnerUserId
      });
      const reservations = await ctx.trx
        .selectFrom('private_room_create_admission_authorization_reservations')
        .select([
          'target_user_id',
          'target_membership_generation',
          'authorization_id',
          'mls_group_id',
        ])
        .where('operation_id', '=', normalizedReserveOperationId)
        .where('room_id', '=', normalizedRoomId)
        .execute();
      assertSignedAuthorizationSetMatchesReservations(
        reservations,
        signedRoomAdmissionAuthorizations
      );
      const authorizations = [];
      for (const entry of signedRoomAdmissionAuthorizations) {
        authorizations.push(await storeSignedRoomAdmissionAuthorization(ctx, {
          ...entry,
          reservedRoomMlsGroupId: bufferToBase64Url(
            reservations[0].mls_group_id,
            'reservations[0].mls_group_id'
          )
        }));
      }
      return {
        reserveOperationId: normalizedReserveOperationId,
        authorizations
      };
    }
  });
  return {
    roomId: result.roomId,
    reserveOperationId: result.reserveOperationId,
    authorizationOperationId: result.operationId,
    authorizations: result.authorizations
  };
}
async function getStoredReservedOwnerRoomAdmissionAuthorizationForGroupCreate({
  trx,
  roomId,
  reserveOperationId,
  ownerUserId,
}) {
  const normalizedRoomId = normalizeNonEmptyString(roomId, 'roomId');
  const normalizedReserveOperationId = normalizeNonEmptyString(reserveOperationId, 'reserveOperationId');
  const normalizedOwnerUserId = normalizeNonEmptyString(ownerUserId, 'ownerUserId');
  assertAuthorityWriteTransaction(trx);
    await ensureMutationLockRow(trx, normalizedRoomId);
    await requirePendingReservation(trx, {
      roomId: normalizedRoomId,
      reserveOperationId: normalizedReserveOperationId,
      ownerUserId: normalizedOwnerUserId
    });
    const ownerReservation = await trx
      .selectFrom('private_room_create_admission_authorization_reservations')
      .select(['authorization_id', 'target_user_id', 'target_membership_generation', 'mls_group_id'])
      .where('operation_id', '=', normalizedReserveOperationId)
      .where('room_id', '=', normalizedRoomId)
      .where('target_kind', '=', OWNER_BOOTSTRAP_TARGET_KIND)
      .executeTakeFirst();
    if (
      !ownerReservation
      || String(ownerReservation.target_user_id) !== normalizedOwnerUserId
      || Number(ownerReservation.target_membership_generation) !== 1
    ) {
      throw createMembershipError(
        'PRIVATE_ROOM_CREATE_OWNER_ADMISSION_RESERVATION_MISSING',
        'group create requires the reserved generation-1 owner self-authorization'
      );
    }
    const mlsGroupId = bufferToBase64Url(
      ownerReservation.mls_group_id,
      'ownerReservation.mls_group_id'
    );
    const prepared = await preparePendingRoomAdmissionAuthorizationForTargetUnderLock({
      trx,
      authorizationId: String(ownerReservation.authorization_id),
      targetUserId: normalizedOwnerUserId,
      reservedRoomMlsGroupId: mlsGroupId
    });
    return {
      roomId: normalizedRoomId,
      reserveOperationId: normalizedReserveOperationId,
      mlsGroupId,
      authorizationId: prepared.authorizationId,
      canonicalHash: prepared.roomAdmissionAuthorization.canonicalHash,
      roomAdmissionAuthorization: prepared.roomAdmissionAuthorization
    };
}

export async function getStoredReservedOwnerRoomAdmissionAuthorizationByIdForGroupCreate({
  trx = null,
  roomId,
  authorizationId,
  ownerUserId
}) {
  const normalizedRoomId = normalizeNonEmptyString(roomId, 'roomId');
  const normalizedAuthorizationId = normalizeNonEmptyString(authorizationId, 'authorizationId');
  const normalizedOwnerUserId = normalizeNonEmptyString(ownerUserId, 'ownerUserId');
  const work = async (queryDb) => withOperationProtectedTableScope({
    reason: 'roomReservation.getStoredReservedOwnerRoomAdmissionAuthorizationByIdForGroupCreate',
    tables: [
      'private_room_members',
      'private_room_membership_mutation_locks',
      'private_room_admission_authorizations',
      'private_room_owner_role_transitions',
      'private_room_membership_operations',
      'private_room_create_admission_authorization_reservations'
    ],
    actions: ['select', 'insert', 'update']
  }, async () => {
      assertAuthorityWriteTransaction(queryDb);
      const reservation = await queryDb
        .selectFrom('private_room_create_admission_authorization_reservations')
        .select(['operation_id', 'target_user_id', 'target_kind'])
        .where('room_id', '=', normalizedRoomId)
        .where('authorization_id', '=', normalizedAuthorizationId)
        .executeTakeFirst();
      if (
        !reservation
        || String(reservation.target_user_id) !== normalizedOwnerUserId
        || String(reservation.target_kind) !== OWNER_BOOTSTRAP_TARGET_KIND
      ) {
        throw createMembershipError(
          'PRIVATE_ROOM_CREATE_OWNER_ADMISSION_RESERVATION_MISSING',
          'group create authorizationId is not the caller-bound reserved owner self-authorization'
        );
      }
      return getStoredReservedOwnerRoomAdmissionAuthorizationForGroupCreate({
        trx: queryDb,
        roomId: normalizedRoomId,
        reserveOperationId: String(reservation.operation_id),
        ownerUserId: normalizedOwnerUserId
      });
  });
  return trx === null
    ? runAuthorityWriteTransaction(work).catch(rethrowMembershipTransactionError)
    : work(trx);
}



export async function finalizeReservedPrivateRoomCreation(ctx, {
  reserveOperationId,
  bootstrapEventId,
  creatorUserId,
  bootstrapCanonicalDeltaHash
}) {
  const trx = requireMembershipMutationContext(ctx, 'finalizeReservedPrivateRoomCreation');
  const normalizedReserveOperationId = normalizeNonEmptyString(reserveOperationId, 'reserveOperationId');
  const normalizedCreatorUserId = normalizeNonEmptyString(creatorUserId, 'creatorUserId');
  const normalizedBootstrapEventId = normalizePositiveInteger(bootstrapEventId, 'bootstrapEventId');
  const normalizedHash = normalizeNonEmptyString(bootstrapCanonicalDeltaHash, 'bootstrapCanonicalDeltaHash');

  await requirePendingReservation(trx, {
    roomId: ctx.roomId,
    reserveOperationId: normalizedReserveOperationId,
    ownerUserId: normalizedCreatorUserId
  });

  let roomQuery = trx
    .selectFrom('rooms')
    .select(['id', 'is_private', 'private_room_kind', 'private_room_bootstrap_state'])
    .where('id', '=', ctx.roomId);
  if (isPostgres()) {
    roomQuery = roomQuery.forUpdate();
  }
  const room = await roomQuery.executeTakeFirst();
  if (!room || !(room.is_private === true || room.is_private === 1) || String(room.private_room_bootstrap_state) !== 'pending') {
    throw createMembershipError(
      'PRIVATE_ROOM_CREATE_ROOM_NOT_PENDING',
      'private room create finalize requires a pending private room',
      { roomId: ctx.roomId }
    );
  }
  const existingMembers = await trx
    .selectFrom('private_room_members')
    .select(['user_id'])
    .where('room_id', '=', ctx.roomId)
    .execute();
  if (existingMembers.length !== 0) {
    throw createMembershipError(
      'PRIVATE_ROOM_CREATE_MEMBER_ROWS_EXIST_BEFORE_FINALIZE',
      'private room create reservation must not have app members before finalize',
      { roomId: ctx.roomId, memberCount: existingMembers.length }
    );
  }

  const reservations = await trx
    .selectFrom('private_room_create_admission_authorization_reservations')
    .select([
      'target_user_id',
      'target_membership_generation',
      'authorization_id',
      'mls_group_id',
      'target_kind'
    ])
    .where('operation_id', '=', normalizedReserveOperationId)
    .where('room_id', '=', ctx.roomId)
    .execute();
  const ownerReservation = reservations.find((row) => row.target_kind === OWNER_BOOTSTRAP_TARGET_KIND);
  if (!ownerReservation || String(ownerReservation.target_user_id) !== normalizedCreatorUserId) {
    throw createMembershipError(
      'PRIVATE_ROOM_CREATE_OWNER_ADMISSION_RESERVATION_MISSING',
      'room creator must have a reserved generation-1 self-authorization'
    );
  }
  const ownerAuthorizationId = String(ownerReservation.authorization_id);
  const reservedMlsGroupId = bufferToBase64Url(
    ownerReservation.mls_group_id,
    'ownerReservation.mls_group_id'
  );
  const expectedAuthorizationIds = reservations.map((row) => String(row.authorization_id));
  const storedAuthorizationRows = await trx
    .selectFrom('private_room_admission_authorizations')
    .select([
      'authorization_id',
      'target_user_id',
      'target_membership_generation',
      'mls_group_id',
      'canonical_authorization_hash',
      'status'
    ])
    .where('authorization_id', 'in', expectedAuthorizationIds)
    .execute();
  const storedAuthorizationById = new Map(
    storedAuthorizationRows.map((row) => [String(row.authorization_id), row])
  );
  if (storedAuthorizationRows.length !== reservations.length) {
    throw createMembershipError(
      'PRIVATE_ROOM_CREATE_ADMISSION_AUTHORIZATION_SET_MISMATCH',
      'finalize requires every reserved room-admission authorization to be stored'
    );
  }
  for (const reserved of reservations) {
    const authorizationId = String(reserved.authorization_id);
    const stored = storedAuthorizationById.get(authorizationId);
    if (
      !stored
      || String(stored.target_user_id) !== String(reserved.target_user_id)
      || Number(stored.target_membership_generation) !== Number(reserved.target_membership_generation)
      || bufferToBase64Url(reserved.mls_group_id, 'reserved.mls_group_id') !== reservedMlsGroupId
      || bufferToBase64Url(stored.mls_group_id, 'stored.mls_group_id') !== reservedMlsGroupId
      || String(stored.status) !== 'pending'
    ) {
      throw createMembershipError(
        'PRIVATE_ROOM_CREATE_ADMISSION_AUTHORIZATION_SCOPE_MISMATCH',
        'stored authorization does not match its pending reserved target/generation',
        { authorizationId }
      );
    }
  }

  const group = await getRoomMlsGroup(trx, ctx.roomId);
  if (bufferToBase64Url(group.mls_group_id, 'group.mls_group_id') !== reservedMlsGroupId) {
    throw createMembershipError(
      'PRIVATE_ROOM_CREATE_RESERVED_MLS_GROUP_MISMATCH',
      'created private-room MLS group does not match the reserved group id'
    );
  }

  let bootstrapEventQuery = trx
    .selectFrom('e2ee_group_events')
    .select([
      'event_id',
      'room_id',
      'event_kind',
      'group_sequence',
      'epoch',
      'sender_user_id',
      'sender_device_id',
      'mls_message',
      'mls_group_id',
      'admission_authorization_id',
      'authenticated_data_json',
    ])
    .where('event_id', '=', normalizedBootstrapEventId);
  if (isPostgres()) {
    bootstrapEventQuery = bootstrapEventQuery.forUpdate();
  }
  const bootstrapEvent = await bootstrapEventQuery.executeTakeFirst();
  if (
    !bootstrapEvent
    || String(bootstrapEvent.room_id) !== ctx.roomId
    || String(bootstrapEvent.event_kind) !== 'mls_commit'
    || Number(bootstrapEvent.group_sequence) !== 1
    || Number(bootstrapEvent.epoch) !== 0
    || String(bootstrapEvent.sender_user_id) !== normalizedCreatorUserId
    || String(bootstrapEvent.sender_device_id) !== ctx.actorDeviceId
    || String(bootstrapEvent.admission_authorization_id) !== ownerAuthorizationId
    || bufferToBase64Url(bootstrapEvent.mls_group_id, 'bootstrapEvent.mls_group_id') !== reservedMlsGroupId
    || sha256Base64Url(bootstrapEvent.mls_message) !== normalizedHash
  ) {
    throw createMembershipError(
      'PRIVATE_ROOM_CREATE_BOOTSTRAP_EVENT_MISMATCH',
      'private room create finalize bootstrap event does not match the referenced event row',
      { roomId: ctx.roomId, bootstrapEventId: normalizedBootstrapEventId }
    );
  }

  const bootstrapAuthenticatedData = parseJsonObject(
    bootstrapEvent.authenticated_data_json,
    'bootstrapEvent.authenticated_data_json'
  );
  const storedOwnerAuthorization = storedAuthorizationById.get(ownerAuthorizationId);
  if (
    !storedOwnerAuthorization
    || String(bootstrapAuthenticatedData.admissionAuthorizationId) !== ownerAuthorizationId
    || String(bootstrapAuthenticatedData.admissionAuthorizationHash)
      !== String(storedOwnerAuthorization.canonical_authorization_hash)
  ) {
    throw createMembershipError(
      'PRIVATE_ROOM_CREATE_OWNER_ADMISSION_EVIDENCE_MISMATCH',
      'bootstrap commit admission evidence does not match the signed owner self-authorization'
    );
  }

  const effect = await recordValidatedMembershipEventEffect(ctx, {
    eventId: normalizedBootstrapEventId,
    userId: normalizedCreatorUserId,
    effect: 'bootstrap_owner',
    expectedEpoch: 1,
    expectedGroupSequence: 1,
    canonicalDeltaHash: normalizedHash
  });
  const owner = await insertPrivateRoomMemberFromValidatedEffect(ctx, {
    effectId: effect.effectId,
    eventId: normalizedBootstrapEventId,
    userId: normalizedCreatorUserId,
    role: 'owner',
    ownerRoleEpoch: 1,
    admissionAuthorizationId: ownerAuthorizationId
  });

  await trx
    .updateTable('rooms')
    .set({ private_room_bootstrap_state: 'finalized', updated_at: nowValue() })
    .where('id', '=', ctx.roomId)
    .where('private_room_bootstrap_state', '=', 'pending')
    .execute();
  await trx
    .updateTable('private_room_membership_operations')
    .set({ status: 'consumed', completed_at: nowValue() })
    .where('operation_id', '=', normalizedReserveOperationId)
    .where('status', '=', 'pending')
    .execute();

  return {
    roomId: ctx.roomId,
    reserveOperationId: normalizedReserveOperationId,
    owner,
    ownerAuthorizationId,
    reservedInviteeCount: reservations.filter((row) => row.target_kind === INVITEE_TARGET_KIND).length,
    bootstrapState: 'finalized'
  };
}


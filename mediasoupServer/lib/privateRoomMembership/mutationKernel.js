import crypto from 'crypto';
import { isPostgres, isSqlite, normalizeSqliteWriteRecord, sql } from '../kyselyDb.js';
import { toDbTimestamp } from '../serverDateTime.js';
import { runAuthorityWriteTransaction, assertAuthorityWriteTransaction } from '../e2eeDelivery/transactionInfra.js';

const CONSUMABLE_EFFECTS = new Set(['bootstrap_owner', 'add_member', 'remove_member', 'self_leave_remove']);
const DEVICE_TRUST_STATES = new Set([
  'trusted',
  'revoked',
  'replacement_pending',
  'revocation_pending'
]);

export function nowValue() {
  return toDbTimestamp(new Date(), 'now');
}

export function normalizeNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${fieldName} must be a non-empty string`);
  }
  return value;
}

export function normalizeRole(role) {
  const normalized = normalizeNonEmptyString(role, 'role');
  if (normalized !== 'owner' && normalized !== 'admin' && normalized !== 'member') {
    throw new TypeError('role must be owner, admin, or member');
  }
  return normalized;
}

export function normalizeEffect(effect) {
  const normalized = normalizeNonEmptyString(effect, 'effect');
  if (!CONSUMABLE_EFFECTS.has(normalized)) {
    throw new TypeError(`unsupported private room membership effect: ${normalized}`);
  }
  return normalized;
}

export function normalizePositiveInteger(value, fieldName) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new TypeError(`${fieldName} must be a positive safe integer`);
  }
  return number;
}

export function sha256Base64Url(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('base64url');
}

export function normalizeNonNegativeInteger(value, fieldName) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new TypeError(`${fieldName} must be a non-negative safe integer`);
  }
  return number;
}

export function addDays(date, days) {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

export function bufferToBase64Url(value, fieldName) {
  if (Buffer.isBuffer(value)) {
    return value.toString('base64url');
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString('base64url');
  }
  if (typeof value === 'string' && value.length > 0) {
    return Buffer.from(value).toString('base64url');
  }
  throw new TypeError(`${fieldName} must be bytes`);
}

export function base64UrlToBuffer(value, fieldName) {
  const normalized = normalizeNonEmptyString(value, fieldName);
  if (!/^[A-Za-z0-9_-]+$/.test(normalized)) {
    throw new TypeError(`${fieldName} must be base64url`);
  }
  return Buffer.from(normalized, 'base64url');
}

export function normalizeTrustState(value, fieldName = 'trustState') {
  const normalized = normalizeNonEmptyString(value, fieldName);
  if (!DEVICE_TRUST_STATES.has(normalized)) {
    throw new TypeError(`${fieldName} must be trusted, revoked, replacement_pending, or revocation_pending`);
  }
  return normalized;
}

export function normalizeInviteeUserIds(value) {
  const invitees = Array.from(new Set((Array.isArray(value) ? value : [])
    .map((id) => normalizeNonEmptyString(id, 'memberUserIds[]'))));
  if (invitees.length === 0) {
    throw new TypeError('memberUserIds must contain at least one invitee');
  }
  if (invitees.length !== (Array.isArray(value) ? value.length : 0)) {
    throw new TypeError('memberUserIds must not contain duplicates');
  }
  return invitees;
}

export function computeDmPairKey(userIdA, userIdB) {
  const pair = Array.from(new Set([String(userIdA), String(userIdB)])).sort();
  return crypto.createHash('sha256').update(JSON.stringify(pair)).digest('hex');
}

export function jsonValue(value) {
  const serialized = JSON.stringify(value ?? {});
  return isPostgres() ? sql`${serialized}::jsonb` : serialized;
}

export function jsonArrayValue(value) {
  const array = Array.isArray(value) ? value : [];
  const serialized = JSON.stringify(array);
  return isPostgres() ? sql`${serialized}::jsonb` : serialized;
}

export function writeRecord(record) {
  return normalizeSqliteWriteRecord(record, isSqlite());
}

export function createMembershipError(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, details);
  return error;
}

export function createRoomAdmissionUnavailableError() {
  return createMembershipError(
    'ROOM_ADMISSION_UNAVAILABLE',
    'room_admission_unavailable'
  );
}

export function requireMembershipMutationContext(ctx, label) {
  const trx = ctx?.trx;
  if (!trx || ctx?.membershipMutationContext !== true) {
    throw new TypeError(`${label} requires a membership mutation context`);
  }
  assertAuthorityWriteTransaction(trx);
  return trx;
}

export function numberFromMutationResult(result, fieldName) {
  if (!result || typeof result !== 'object') {
    return 0;
  }
  const value = result[fieldName];
  if (typeof value === 'bigint') {
    return Number(value);
  }
  return Number(value ?? 0);
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  }
  return `{${Object.keys(value).sort().map((key) => (
    `${JSON.stringify(key)}:${canonicalJson(value[key])}`
  )).join(',')}}`;
}

export function hashPurgePredicate(value) {
  return crypto
    .createHash('sha256')
    .update(canonicalJson(value))
    .digest('hex');
}

export function parseJsonObject(value, fieldName) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  }
  throw createMembershipError('PRIVATE_ROOM_MEMBERSHIP_OPERATION_EVIDENCE_INVALID', `${fieldName} must be an object`);
}

export function parseJsonArray(value, fieldName) {
  if (Array.isArray(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return parsed;
    }
  }
  throw createMembershipError('PRIVATE_ROOM_MEMBERSHIP_OPERATION_EVIDENCE_INVALID', `${fieldName} must be an array`);
}

export async function insertStrictAudit(trx, {
  actorUserId = null,
  action,
  targetType = 'private_room',
  targetId,
  data
}) {
  const values = {
    id: crypto.randomUUID(),
    actor_id: actorUserId,
    actor_kind: actorUserId === null ? 'none' : 'account',
    action,
    target_type: targetType,
    target_id: targetId,
    data: jsonValue(data)
  };
  await trx.insertInto('audit_logs').values(values).execute();
}

export async function ensureMutationLockRow(trx, roomId) {
  assertAuthorityWriteTransaction(trx);
  await trx
    .insertInto('private_room_membership_mutation_locks')
    .values(writeRecord({ room_id: roomId }))
    .onConflict((oc) => oc.column('room_id').doNothing())
    .execute();

  let query = trx
    .selectFrom('private_room_membership_mutation_locks')
    .select(['room_id', 'mutation_version', 'current_owner_role_epoch'])
    .where('room_id', '=', roomId);
  if (isPostgres()) {
    query = query.forUpdate();
  }
  const lockRow = await query.executeTakeFirst();
  if (!lockRow) {
    throw createMembershipError('PRIVATE_ROOM_MEMBERSHIP_LOCK_MISSING', 'private room membership lock row was not created');
  }
  return lockRow;
}

export async function advanceMutationLock(trx, roomId) {
  assertAuthorityWriteTransaction(trx);
  const result = await trx
    .updateTable('private_room_membership_mutation_locks')
    .set((eb) => ({
      mutation_version: eb('mutation_version', '+', 1),
      updated_at: nowValue()
    }))
    .where('room_id', '=', roomId)
    .returning(['mutation_version', 'current_owner_role_epoch'])
    .executeTakeFirst();
  if (!result) {
    throw createMembershipError('PRIVATE_ROOM_MEMBERSHIP_LOCK_ADVANCE_FAILED', 'private room membership mutation lock advance failed');
  }
  return result;
}

export async function allocateMembershipGeneration(trx, { roomId, userId }) {
  assertAuthorityWriteTransaction(trx);
  let query = trx
    .selectFrom('private_room_membership_generation_counters')
    .select(['last_generation'])
    .where('room_id', '=', roomId)
    .where('user_id', '=', userId);
  if (isPostgres()) {
    query = query.forUpdate();
  }
  const existing = await query.executeTakeFirst();
  if (!existing) {
    await trx
      .insertInto('private_room_membership_generation_counters')
      .values(writeRecord({
        room_id: roomId,
        user_id: userId,
        last_generation: 1,
        updated_at: nowValue()
      }))
      .execute();
    return 1;
  }

  const nextGeneration = normalizeNonNegativeInteger(existing.last_generation, 'last_generation') + 1;
  await trx
    .updateTable('private_room_membership_generation_counters')
    .set({ last_generation: nextGeneration, updated_at: nowValue() })
    .where('room_id', '=', roomId)
    .where('user_id', '=', userId)
    .execute();
  return nextGeneration;
}


export function isTransientPostgresTransactionError(error) {
  let current = error;
  while (current) {
    const code = String(current?.code || '').trim();
    if (code === '40P01' || code === '40001' || code === '55P03') {
      return true;
    }
    current = current.cause;
  }
  return false;
}

export function isPostgresLockTimeoutError(error) {
  let current = error;
  while (current) {
    if (String(current?.code || '').trim() === '55P03') {
      return true;
    }
    current = current.cause;
  }
  return false;
}
export function rethrowMembershipTransactionError(error) {
  if (error?.code === 'E2EE_ROW_LOCK_TIMEOUT' || isPostgresLockTimeoutError(error)) {
    throw createMembershipError(
      'PRIVATE_ROOM_LOCK_TIMEOUT',
      'private room membership transaction timed out waiting for an authority lock',
      { cause: error }
    );
  }
  throw error;
}


// Read the immutable group ID for the authorization payload.
export async function getRoomMlsGroup(trx, roomId) {
  const group = await trx
    .selectFrom('e2ee_conversation_groups')
    .select(['room_id', 'mls_group_id', 'group_context'])
    .where('room_id', '=', roomId)
    .executeTakeFirst();
  if (!group) {
    throw createMembershipError('PRIVATE_ROOM_MLS_GROUP_NOT_FOUND', 'private room MLS group was not found', { roomId });
  }
  const groupContext = parseJsonObject(group.group_context, 'e2ee_conversation_groups.group_context');
  if (groupContext.admissionAuthorizationRequired !== true) {
    throw createMembershipError(
      'PRIVATE_ROOM_MLS_ADMISSION_AUTHORIZATION_NOT_REQUIRED',
      'private-room MLS group context must require admission authorization',
      { roomId }
    );
  }
  return group;
}

export async function withPrivateRoomMembershipMutation({
  roomId,
  operationId = crypto.randomUUID(),
  transitionId = null,
  operationKind,
  actorUserId = null,
  actorDeviceId = null,
  evidence = {},
  fn
}) {
  const normalizedRoomId = normalizeNonEmptyString(roomId, 'roomId');
  const normalizedOperationId = normalizeNonEmptyString(operationId, 'operationId');
  const normalizedKind = normalizeNonEmptyString(operationKind, 'operationKind');
  if (typeof fn !== 'function') {
    throw new TypeError('withPrivateRoomMembershipMutation requires fn');
  }

  return runAuthorityWriteTransaction((trx) => withPrivateRoomMembershipMutationInTransaction({
    trx,
    roomId: normalizedRoomId,
    operationId: normalizedOperationId,
    transitionId,
    operationKind: normalizedKind,
    actorUserId,
    actorDeviceId,
    evidence,
    fn
  })).catch(rethrowMembershipTransactionError);
}

export async function withPrivateRoomMembershipMutationInTransaction({
  trx,
  roomId,
  operationId = crypto.randomUUID(),
  transitionId = null,
  operationKind,
  actorUserId = null,
  actorDeviceId = null,
  evidence = {},
  fn
}) {
  if (!trx) {
    throw new TypeError('withPrivateRoomMembershipMutationInTransaction requires trx');
  }
  assertAuthorityWriteTransaction(trx);
  const normalizedRoomId = normalizeNonEmptyString(roomId, 'roomId');
  const normalizedOperationId = normalizeNonEmptyString(operationId, 'operationId');
  const normalizedKind = normalizeNonEmptyString(operationKind, 'operationKind');
  if (typeof fn !== 'function') {
    throw new TypeError('withPrivateRoomMembershipMutationInTransaction requires fn');
  }

  const lockBefore = await ensureMutationLockRow(trx, normalizedRoomId);
  const insertedOperation = await trx
    .insertInto('private_room_membership_operations')
    .values(writeRecord({
      operation_id: normalizedOperationId,
      room_id: normalizedRoomId,
      operation_kind: normalizedKind,
      actor_user_id: actorUserId,
      actor_device_id: actorDeviceId,
      status: 'pending',
      evidence_json: jsonValue(evidence)
    }))
    .onConflict((oc) => oc.column('operation_id').doNothing())
    .returning('operation_id')
    .executeTakeFirst();
  if (!insertedOperation) {
    throw createMembershipError(
      'PRIVATE_ROOM_MEMBERSHIP_OPERATION_ID_CONFLICT',
      'private room membership operation id is already in use'
    );
  }

  const context = {
    membershipMutationContext: true,
    trx,
    roomId: normalizedRoomId,
    operationId: normalizedOperationId,
    transitionId,
    operationKind: normalizedKind,
    actorUserId,
    actorDeviceId,
    mutationVersionBefore: Number(lockBefore.mutation_version)
  };
  const result = await fn(context);
  const lockAfter = await advanceMutationLock(trx, normalizedRoomId);
  await trx
    .updateTable('private_room_membership_operations')
    .set({
      status: 'consumed',
      completed_at: nowValue(),
      evidence_json: jsonValue({
        ...evidence,
        mutationVersionBefore: Number(lockBefore.mutation_version),
        mutationVersionAfter: Number(lockAfter.mutation_version)
      })
    })
    .where('operation_id', '=', normalizedOperationId)
    .execute();
  await insertStrictAudit(trx, {
    actorUserId,
    action: `PRIVATE_ROOM_MEMBERSHIP_${normalizedKind.toUpperCase()}`,
    targetType: 'private_room',
    targetId: normalizedRoomId,
    data: {
      operationId: normalizedOperationId,
      operationKind: normalizedKind,
      actorDeviceId,
      evidence,
      mutationVersionBefore: Number(lockBefore.mutation_version),
      mutationVersionAfter: Number(lockAfter.mutation_version)
    }
  });
  return {
    ...result,
    roomId: normalizedRoomId,
    operationId: normalizedOperationId,
    mutationVersionBefore: Number(lockBefore.mutation_version),
    mutationVersionAfter: Number(lockAfter.mutation_version)
  };
}

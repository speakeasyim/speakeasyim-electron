import { isPostgres } from './kyselyDb.js';
import { ROOM_MEMBER_REMOVED_CODE } from '../../shared/e2eeDeliveryContract.mjs';
import { v4 as uuidv4 } from 'uuid';
import {
  evaluateRoomAccess,
  requireRoomRoleAssignmentAccess,
  requireRoomRemovalAccess,
  requireRoomTargetBelowActor
} from './conversationAccessService.js';
import { logAudit } from './auditLogger.js';
import { clearUserPermissionCache } from './rbac.js';
import { sendRoomsChangedToUsers } from './socketMessageUtils.js';
import { assertAccountAccessGrantAllowed } from './accountAccess.js';
import { USER_VISIBLE_APPLICATION_EVENT_KINDS } from './e2eeDelivery/contracts.js';
import { runAuthorityWriteTransaction } from './e2eeDelivery/transactionInfra.js';
import { prepareRoomAccessMutationInTransaction, finishRoomAccessMutationInTransaction } from './roomAccessMutationService.js';

function requireId(value, name) {
  const normalized = (value || '');
  if (!normalized) {
    throw new TypeError(`${name} is required`);
  }
  return normalized;
}

function roomAccessChangeReason({ changed, effects, roomAccessRetained, removalLifted }, userId, roomId) {
  if (!changed) return null;
  if (removalLifted === true && roomAccessRetained === false) return 'room-access-changed';
  if (roomAccessRetained === false) return 'room-access-revoked';
  if (effects.gainedReadUsersByRoom.get(roomId)?.has(userId) === true) return 'room-access-granted';
  if (effects.roomIds.includes(roomId)) return 'room-access-changed';
  return null;
}

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function requireAssignableRoomInTransaction(trx, roomId) {
  const room = await trx.selectFrom('rooms')
    .select(['id', 'status', 'room_type', 'encryption_mode', 'is_private', 'required_role_id'])
    .where('id', '=', roomId)
    .executeTakeFirst();
  if (!room) {
    throw codedError('ROOM_ROLE_ROOM_NOT_FOUND', 'Room was not found');
  }
  if (room.is_private === true || room.is_private === 1) {
    throw codedError('ROOM_ROLE_PRIVATE_UNSUPPORTED', 'Room-scoped RBAC roles are not supported for private rooms');
  }
}

async function rolePermissionNamesInTransaction(trx, roleId) {
  const rows = await trx.selectFrom('role_permissions as rp')
    .innerJoin('permissions as p', 'p.id', 'rp.permission_id')
    .select('p.name').where('rp.role_id', '=', roleId).execute();
  return new Set(rows.map(row => row.name));
}

async function roomRoleChangeRemovesPermissions(trx, fromRoleId, toRoleId) {
  if (toRoleId === null) return true;
  const kept = await rolePermissionNamesInTransaction(trx, toRoleId);
  return [...await rolePermissionNamesInTransaction(trx, fromRoleId)].some(name => !kept.has(name));
}

export async function replaceRoomRoleAssignment({ actorUserId, userId, roomId, roleId, surface, expectedImpactDigest }) {
  const normalizedActorUserId = requireId(actorUserId, 'actorUserId');
  const normalizedUserId = requireId(userId, 'userId');
  const normalizedRoomId = requireId(roomId, 'roomId');
  const normalizedRoleId = roleId === null ? null : requireId(roleId, 'roleId');
  const transactionResult = await runAuthorityWriteTransaction(async (trx) => {
    let targetQuery = trx.selectFrom('user').select('id').where('id', '=', normalizedUserId);
    if (isPostgres()) {
      targetQuery = targetQuery.forUpdate();
    }
    if (!await targetQuery.executeTakeFirst()) {
      throw codedError('ROOM_ROLE_TARGET_NOT_FOUND', 'Target user was not found');
    }
    const assignmentAccess = await requireRoomRoleAssignmentAccess({
      userId: normalizedActorUserId,
      roomId: normalizedRoomId,
      surface,
      trx
    });
    await requireAssignableRoomInTransaction(trx, normalizedRoomId);
    const requestedRole = normalizedRoleId === null
      ? null
      : await trx.selectFrom('roles').select(['id', 'name']).where('id', '=', normalizedRoleId).executeTakeFirst();
    if (normalizedRoleId !== null && !requestedRole) {
      throw codedError('ROOM_ROLE_UNKNOWN_ROLE', 'roleId is not a valid role');
    }
    const existingScopes = await trx
      .selectFrom('user_role_scopes as scope')
      .innerJoin('roles as role', 'role.id', 'scope.role_id')
      .select(['scope.id', 'scope.role_id', 'role.name as role_name'])
      .where('scope.user_id', '=', normalizedUserId)
      .where('scope.room_id', '=', normalizedRoomId)
      .execute();
    if (existingScopes.length > 1) {
      throw codedError('ROOM_ROLE_MULTIPLE_ASSIGNMENTS', 'Target user has multiple room-scoped roles');
    }
    const existing = existingScopes[0] || null;
    if (existing !== null && normalizedUserId !== normalizedActorUserId
      && await roomRoleChangeRemovesPermissions(trx, existing.role_id, normalizedRoleId)) {
      await requireRoomTargetBelowActor({
        actorUserId: normalizedActorUserId, targetUserId: normalizedUserId, roomId: normalizedRoomId,
        evaluation: assignmentAccess, queryDb: trx
      });
    }
    const effects = await prepareRoomAccessMutationInTransaction(trx, {
      expectedImpactDigest, userIds: [normalizedUserId], roomIds: [normalizedRoomId],
      proposal: { roomRole: { userId: normalizedUserId, roomId: normalizedRoomId, roleId: normalizedRoleId } }
    });
    const removal = await trx.selectFrom('room_member_removals').select('user_id')
      .where('room_id', '=', normalizedRoomId).where('user_id', '=', normalizedUserId).executeTakeFirst() ?? null;
    if (removal === null && ((existing === null && normalizedRoleId === null) || String(existing?.role_id || '') === normalizedRoleId)) {
      return { changed: false, existing, saved: existing, roomAccessRetained: true };
    }
    if (normalizedRoleId !== null) {
      await assertAccountAccessGrantAllowed(normalizedUserId, trx);
    }
    if (removal !== null) {
      await trx.deleteFrom('room_member_removals').where('room_id', '=', normalizedRoomId).where('user_id', '=', normalizedUserId).execute();
    }
    let saved = null;
    if (existing && normalizedRoleId === null) {
      await trx.deleteFrom('user_role_scopes').where('id', '=', existing.id).execute();
    } else if (existing) {
      saved = await trx.updateTable('user_role_scopes')
        .set({ role_id: normalizedRoleId })
        .where('id', '=', existing.id)
        .returning(['id', 'user_id', 'role_id', 'room_id'])
        .executeTakeFirstOrThrow();
    } else if (normalizedRoleId !== null) {
      saved = await trx.insertInto('user_role_scopes')
        .values({
          id: uuidv4(),
          user_id: normalizedUserId,
          role_id: normalizedRoleId,
          room_id: normalizedRoomId
        })
        .returning(['id', 'user_id', 'role_id', 'room_id'])
        .executeTakeFirstOrThrow();
    }
    const access = await evaluateRoomAccess({ userId: normalizedUserId, roomId: normalizedRoomId, action: 'view', surface: 'room_role_assignment', queryDb: trx });
    await finishRoomAccessMutationInTransaction(trx, effects);
    return { changed: true, existing, saved, effects, removalLifted: removal !== null, roomAccessRetained: access.allowed, requestedRole };
  });
  clearUserPermissionCache(normalizedUserId);
  const accessChangeReason = roomAccessChangeReason(transactionResult, normalizedUserId, normalizedRoomId)
    ?? (transactionResult.removalLifted ? 'room-access-changed' : null);
  if (transactionResult.removalLifted) {
    await logAudit({ actorId: normalizedActorUserId, action: 'ROOM_MEMBER_RESTORED', targetType: 'room', targetId: normalizedRoomId, data: { targetUserId: normalizedUserId } });
  }
  if (accessChangeReason) {
    await sendRoomsChangedToUsers([normalizedUserId], {
      reason: accessChangeReason,
      roomId: normalizedRoomId
    });
  }
  return {
    changed: transactionResult.changed,
    previousAssignment: transactionResult.existing,
    savedAssignment: transactionResult.saved,
    savedRoleName: transactionResult.requestedRole?.name || null,
    roomAccessRetained: transactionResult.roomAccessRetained
  };
}

export async function removeRoomMember({ actorUserId, userId, roomId, surface, expectedImpactDigest }) {
  const normalizedActorUserId = requireId(actorUserId, 'actorUserId');
  const normalizedUserId = requireId(userId, 'userId');
  const normalizedRoomId = requireId(roomId, 'roomId');
  const result = await runAuthorityWriteTransaction(async trx => {
    let targetQuery = trx.selectFrom('user').select('id').where('id', '=', normalizedUserId);
    if (isPostgres()) targetQuery = targetQuery.forUpdate();
    if (!await targetQuery.executeTakeFirst()) throw codedError('ROOM_ROLE_TARGET_NOT_FOUND', 'Target user was not found');
    await requireRoomRemovalAccess({ actorUserId: normalizedActorUserId, targetUserId: normalizedUserId, roomId: normalizedRoomId, surface, trx });
    await requireAssignableRoomInTransaction(trx, normalizedRoomId);
    const already = await trx.selectFrom('room_member_removals as removal')
      .leftJoin('roles as role', 'role.id', 'removal.previous_role_id').select('role.name as role_name')
      .where('removal.room_id', '=', normalizedRoomId).where('removal.user_id', '=', normalizedUserId).executeTakeFirst();
    if (already) return { changed: false, previousRoleName: already.role_name, roomAccessRetained: false };
    const existingScopes = await trx.selectFrom('user_role_scopes as scope')
      .innerJoin('roles as role', 'role.id', 'scope.role_id')
      .select(['scope.id', 'scope.role_id', 'role.name as role_name'])
      .where('scope.user_id', '=', normalizedUserId).where('scope.room_id', '=', normalizedRoomId).execute();
    if (existingScopes.length > 1) throw codedError('ROOM_ROLE_MULTIPLE_ASSIGNMENTS', 'Target user has multiple room-scoped roles');
    const existing = existingScopes[0] ?? null;
    const effects = await prepareRoomAccessMutationInTransaction(trx, {
      expectedImpactDigest, userIds: [normalizedUserId], roomIds: [normalizedRoomId],
      proposal: { roomRemoval: { userId: normalizedUserId, roomId: normalizedRoomId } }
    });
    if (existing) await trx.deleteFrom('user_role_scopes').where('id', '=', existing.id).execute();
    const historyEnd = await trx.selectFrom('e2ee_group_events').select(eb => eb.fn.max('event_id').as('eventId'))
      .where('room_id', '=', normalizedRoomId).where('event_kind', 'in', [...USER_VISIBLE_APPLICATION_EVENT_KINDS]).executeTakeFirstOrThrow();
    await trx.insertInto('room_member_removals').values({
      room_id: normalizedRoomId, user_id: normalizedUserId, previous_role_id: existing?.role_id ?? null,
      removed_by_user_id: normalizedActorUserId, removed_at: new Date(),
      history_boundary_state: 'recorded', history_end_event_id: historyEnd.eventId === null ? null : Number(historyEnd.eventId)
    }).execute();
    const access = await evaluateRoomAccess({ userId: normalizedUserId, roomId: normalizedRoomId, action: 'view', surface: 'room_member_removal', queryDb: trx });
    if (access.allowed) throw new Error('Room removal left access in place');
    await finishRoomAccessMutationInTransaction(trx, effects);
    return { changed: true, previousRoleName: existing?.role_name ?? null, roomAccessRetained: false };
  });
  clearUserPermissionCache(normalizedUserId);
  if (result.changed) {
    await sendRoomsChangedToUsers([normalizedUserId], { reason: 'room-access-revoked', roomId: normalizedRoomId });
    await logAudit({ actorId: normalizedActorUserId, action: ROOM_MEMBER_REMOVED_CODE, targetType: 'room', targetId: normalizedRoomId, data: { targetUserId: normalizedUserId } });
  }
  return result;
}

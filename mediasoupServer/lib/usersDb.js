import { encodeAuthDate, isoTimestamp } from './serverDateTime.js';
import { matchesUserSearch } from './userSearchQuery.js';
import Logger from './Logger.js';
import { sql } from 'kysely';
import { db, isPostgres } from './kyselyDb.js';
import { v4 as uuidv4 } from 'uuid';
import { applyAvatarMetadata, avatarMetadataFromRow, joinUserAvatarColumns } from './userAvatarService.js';
import { clearUserPermissionCache } from './rbac.js';
import { requestAccountDeletionJobs } from './accountDeletionService.js';
import { assertAccountAccessGrantAllowed } from './accountAccess.js';
import { assertGlobalAdminAuthoritySurvives, lockGlobalAdminInvariant } from './globalAdminInvariant.js';
import { runAuthorityWriteTransaction, assertAuthorityWriteTransaction } from './e2eeDelivery/transactionInfra.js';
import { prepareRoomAccessMutationInTransaction, finishRoomAccessMutationInTransaction } from './roomAccessMutationService.js';

import { parseUuidId } from '../../shared/idFamilyContract.mjs';

const logger = new Logger();

function normalizeOptionalBoolean(value) {
  if (value === null || value === undefined) {
    return value;
  }

  return Boolean(value);
}

function normalizeUserRecord(record) {
  if (!record || typeof record !== 'object') {
    return record;
  }

  return {
    ...record,
    emailVerified: normalizeOptionalBoolean(record.emailVerified),
    requires_password_change: normalizeOptionalBoolean(record.requires_password_change)
  };
}

async function clearPermissionCacheForRoleMutation({ userId, roomId = null }) {
  clearUserPermissionCache(userId);
  return { userId, roomId, permissionCacheCleared: true };
}

function normalizeUserSearchTerm(search) {
  const value = typeof search === 'string' ? search.trim() : '';
  return value.length > 0 ? value : null;
}

function applyUserListFilters(query, { status = null, search = null } = {}) {
  let filteredQuery = query;
  if (status === 'NO_PROFILE') {
    filteredQuery = filteredQuery.where('up.user_id', 'is', null);
  } else if (status) {
    filteredQuery = filteredQuery.where('up.status', '=', status);
  }

  const searchTerm = normalizeUserSearchTerm(search);
  if (searchTerm) {
    filteredQuery = filteredQuery.where((eb) => matchesUserSearch(eb, ['u.email', 'u.name', 'up.display_name'], searchTerm));
  }

  return filteredQuery;
}

export async function insertGlobalRoleRowInTransaction(trx, { userId, roleId }) {
  return trx
      .insertInto('user_role_scopes')
      .values({
        id: uuidv4(),
        user_id: userId,
        role_id: roleId,
        room_id: null
      })
      .returning(['id', 'user_id', 'role_id', 'room_id'])
      .executeTakeFirst();
}

export async function assignRole({ userId, roleId, roomId = null }) {
  if (roomId !== null && roomId !== undefined) {
    throw new TypeError('usersDb.assignRole accepts global assignments only');
  }
  parseUuidId(roleId, 'usersDb.assignRole.roleId');
  let effects = null;
  const result = await runAuthorityWriteTransaction(async (trx) => {

    const existing = await trx
      .selectFrom('user_role_scopes')
      .select(['id', 'user_id', 'role_id', 'room_id'])
      .where('user_id', '=', userId)
      .where('role_id', '=', roleId)
      .where('room_id', 'is', null)
      .executeTakeFirst();
    if (existing) {
      return existing;
    }

    await assertAccountAccessGrantAllowed(userId, trx);
    const roleIds = (await trx.selectFrom('user_role_scopes').select('role_id').where('user_id', '=', userId).where('room_id', 'is', null).execute()).map((scope) => scope.role_id);
    effects = await prepareRoomAccessMutationInTransaction(trx, { expectedImpactDigest: null, userIds: [userId], proposal: { globalRoles: { userId, roleIds: [...roleIds, roleId] } } });

    const saved = await insertGlobalRoleRowInTransaction(trx, { userId, roleId });
    await finishRoomAccessMutationInTransaction(trx, effects);
    return saved;
  });
  await clearPermissionCacheForRoleMutation({ userId, roomId: null });
  return result;
}

export async function removeRole({ userId, roleId, roomId, roleScopeId = null, queryDb = null }) {
  if (roomId === null || roomId === undefined) {
    throw new TypeError('usersDb.removeRole requires roomId');
  }
  if (roleScopeId !== null && (!queryDb || roomId === null || roomId === undefined)) {
    throw new Error('usersDb.removeRole roleScopeId requires a room-scoped caller transaction');
  }
  if (!queryDb) {
    const result = await runAuthorityWriteTransaction((trx) => removeRole({ userId, roleId, roomId, roleScopeId, queryDb: trx }));
    clearUserPermissionCache(userId);
    return result;
  }
  assertAuthorityWriteTransaction(queryDb);
  const existing = await queryDb.selectFrom('user_role_scopes').select('id')
    .where('user_id', '=', userId).where('role_id', '=', roleId).where('room_id', '=', roomId)
    .$if(roleScopeId !== null, (query) => query.where('id', '=', roleScopeId)).executeTakeFirst();
  if (!existing) return { removed: false, effects: null };
  const effects = await prepareRoomAccessMutationInTransaction(queryDb, {
    expectedImpactDigest: null,
    userIds: [userId], roomIds: [roomId], proposal: { removeRole: { userId, roomId, roleId, roleScopeId } }
  });

  let query = queryDb
    .deleteFrom('user_role_scopes')
    .where('user_id', '=', userId)
    .where('role_id', '=', roleId);

  if (roleScopeId !== null) {
    query = query.where('id', '=', roleScopeId);
  }

  query = query.where('room_id', '=', roomId);

  try {
    const result = await query.returning('id').execute();
    if (result.length > 0) {
      await finishRoomAccessMutationInTransaction(queryDb, effects);
    }
    return {
      removed: result.length > 0,
      effects
    };
  } catch (error) {
    if (logger.error.enabled) {
      logger.error('Error removing role', {
        userId,
        roleId,
        roomId,
        error: error.message
      });
    }
    throw error;
  }
}

export async function listRoles(userId, queryDb = db()) {
  const roles = await queryDb
    .selectFrom('user_role_scopes as urs')
    .innerJoin('roles as r', 'r.id', 'urs.role_id')
    .select([
      'urs.id',
      'r.id as role_id',
      'r.name as role_name',
      'urs.room_id'
    ])
    .where('urs.user_id', '=', userId)
    .execute();
  
  return roles;
}

/**
 * Get all users with optional status filter
 * @param {string} status - Optional status filter
 * @returns {Promise<Array>} Array of user objects
 */
export async function getAllUsers(status = null) {
  let query = joinUserAvatarColumns(
    db()
      .selectFrom('user as u')
      .leftJoin('user_profiles as up', 'up.user_id', 'u.id'),
    { userIdColumn: 'u.id' }
  ).select([
    'u.id',
    'u.email',
    'u.name',
    'u.emailVerified',
    'u.createdAt',
    'up.display_name',
    'up.status',
    'up.created_at as profile_created_at'
  ]);

  if (status) {
    query = query.where('up.status', '=', status);
  }

  const rows = await query
    .orderBy((eb) => eb.fn.coalesce('up.created_at', 'u.createdAt'), 'desc')
    .execute();

  // Format the response
  return rows.map(row => ({
    ...applyAvatarMetadata({
      id: row.id,
      email: row.email,
      name: row.name,
      emailVerified: normalizeOptionalBoolean(row.emailVerified),
      displayName: row.display_name,
      avatarUrl: null,
      status: row.status || 'NO_PROFILE',
      createdAt: isoTimestamp(row.createdAt, 'user.createdAt'),
      profileCreatedAt: row.profile_created_at === null ? null : isoTimestamp(row.profile_created_at, 'userProfile.createdAt')
    }, avatarMetadataFromRow(row, row.id))
  }));
}

export async function getUsersPage({ status = null, search = null, limit = 50, offset = 0 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  const statusBucketExpression = isPostgres()
    ? sql`coalesce(up.status::text, 'NO_PROFILE')`
    : sql`coalesce(up.status, 'NO_PROFILE')`;

  const listQuery = joinUserAvatarColumns(
    db()
      .selectFrom('user as u')
      .leftJoin('user_profiles as up', 'up.user_id', 'u.id'),
    { userIdColumn: 'u.id' }
  ).select([
    'u.id',
    'u.email',
    'u.name',
    'u.emailVerified',
    'u.createdAt',
    'up.display_name',
    'up.status',
    'up.created_at as profile_created_at'
  ]);

  const [rows, totalRow, statusRows] = await Promise.all([
    applyUserListFilters(listQuery, { status, search })
      .orderBy((eb) => eb.fn.coalesce('up.created_at', 'u.createdAt'), 'desc')
      .orderBy('u.id', 'asc')
      .limit(safeLimit)
      .offset(safeOffset)
      .execute(),
    applyUserListFilters(
      db()
        .selectFrom('user as u')
        .leftJoin('user_profiles as up', 'up.user_id', 'u.id')
        .select((eb) => eb.fn.count('u.id').as('count')),
      { status, search }
    ).executeTakeFirst(),
    db()
      .selectFrom('user as u')
      .leftJoin('user_profiles as up', 'up.user_id', 'u.id')
      .select((eb) => [
        statusBucketExpression.as('status'),
        eb.fn.count('u.id').as('count')
      ])
      .groupBy(statusBucketExpression)
      .execute()
  ]);

  const statusCounts = {};
  for (const row of statusRows) {
    statusCounts[String(row.status)] = Number(row.count);
  }

  return {
    users: rows.map(row => ({
      ...applyAvatarMetadata({
        id: row.id,
        email: row.email,
        name: row.name,
        emailVerified: normalizeOptionalBoolean(row.emailVerified),
        displayName: row.display_name,
        avatarUrl: null,
        status: row.status || 'NO_PROFILE',
        createdAt: isoTimestamp(row.createdAt, 'user.createdAt'),
        profileCreatedAt: row.profile_created_at === null ? null : isoTimestamp(row.profile_created_at, 'userProfile.createdAt')
      }, avatarMetadataFromRow(row, row.id))
    })),
    total: Number(totalRow?.count || 0),
    limit: safeLimit,
    offset: safeOffset,
    statusCounts
  };
}

/**
 * Get a single user by ID with all their information
 * @param {string} userId - User ID
 * @returns {Promise<Object|null>} User object with profile and roles
 */
export async function getUserById(userId, queryDb = db()) {
  const user = await joinUserAvatarColumns(
    queryDb
      .selectFrom('user as u')
      .leftJoin('user_profiles as up', 'up.user_id', 'u.id'),
    { userIdColumn: 'u.id' }
  )
    .select([
      'u.id',
      'u.email',
      'u.name',
      'u.emailVerified',
      'u.createdAt',
      'u.updatedAt',
      'up.display_name',
      'up.status',
      'up.created_at as profile_created_at',
      'up.updated_at as profile_updated_at'
    ])
    .where('u.id', '=', userId)
    .executeTakeFirst();

  if (!user) return null;
  
  // Also get the user's roles
  const roles = await listRoles(userId, queryDb);
  const normalizedUser = normalizeUserRecord(user);
  const {
    display_name: displayName,
    profile_created_at: profileCreatedAt,
    profile_updated_at: profileUpdatedAt,
    ...restUser
  } = normalizedUser;
  
  return applyAvatarMetadata({
    ...restUser,
    createdAt: isoTimestamp(user.createdAt, 'user.createdAt'),
    updatedAt: isoTimestamp(user.updatedAt, 'user.updatedAt'),
    displayName,
    status: restUser.status || 'NO_PROFILE',
    profileCreatedAt: profileCreatedAt === null ? null : isoTimestamp(profileCreatedAt, 'userProfile.createdAt'),
    profileUpdatedAt: profileUpdatedAt === null ? null : isoTimestamp(profileUpdatedAt, 'userProfile.updatedAt'),
    avatarUrl: null,
    roles
  }, avatarMetadataFromRow(user, user.id));
}

/**
 * Permanently delete a user and every row that references them or their
 * devices. Delegates to the canonical FK-closure purge (usersPurgeDb.js),
 * which handles the E2EE/room-centric schema: MLS leaves, group events,
 * media sessions, and conversation groups the user's devices created (those
 * groups reset; surviving members re-bootstrap through the normal
 * external-join flow).
 * @param {string} userId
 * @returns {Promise<boolean>} Whether a user record was deleted
 */
export async function deleteUser({ userId, actorUserId }) {
  const [deletionJob] = await requestAccountDeletionJobs({ userIds: [userId], actorUserId });
  clearUserPermissionCache(userId);
  return deletionJob;
}

/**
 * Canonical admin user-deletion guard, shared by the single and bulk delete
 * routes so the protection rules live in exactly one place. Throws coded
 * errors; callers map codes to HTTP responses.
 *
 * Rules:
 * - USER_DELETE_SELF_FORBIDDEN: the acting admin cannot delete their own account
 * @param {{ userIds: string[], actorUserId: string }} params
 */
/**
 * Bulk variant of deleteUser: one FK-closure purge transaction for all ids,
 * then per-user permission-cache invalidation. Callers run
 * assertUsersDeletable first.
 * @param {{ userIds: string[] }} params
 * @returns {Promise<{deletedUserCount: number}>}
 */
export async function deleteUsers({ userIds, actorUserId }) {
  const deletionJobs = await requestAccountDeletionJobs({ userIds, actorUserId });
  for (const userId of userIds) {
    clearUserPermissionCache(userId);
  }
  return { deletionJobs };
}

export async function replaceGlobalUserRoles({ userId, roleIds, expectedImpactDigest }) {
  const normalizedRoleIds = Array.from(new Set(roleIds.map((roleId) => (roleId)).filter(Boolean)));
  let effects = null;
  const savedRoles = await runAuthorityWriteTransaction(async (trx) => {
    await lockGlobalAdminInvariant(trx);
    const roles = normalizedRoleIds.length > 0
      ? await trx.selectFrom('roles').select(['id']).where('id', 'in', normalizedRoleIds).execute()
      : [];
    if (roles.length !== normalizedRoleIds.length) {
      const error = new Error('roleIds contains an unknown role');
      error.code = 'USER_GLOBAL_ROLES_UNKNOWN_ROLE';
      throw error;
    }
    let existingQuery = trx
      .selectFrom('user_role_scopes')
      .select(['id', 'role_id'])
      .where('user_id', '=', userId)
      .where('room_id', 'is', null);
    if (isPostgres()) {
      existingQuery = existingQuery.forUpdate();
    }
    const existing = await existingQuery.execute();
    const requested = new Set(normalizedRoleIds);
    const removed = existing.filter((scope) => !requested.has(String(scope.role_id)));
    const existingRoleIds = new Set(existing.map((scope) => String(scope.role_id)));
    const additions = normalizedRoleIds.filter((roleId) => !existingRoleIds.has(roleId));
    effects = await prepareRoomAccessMutationInTransaction(trx, { expectedImpactDigest, userIds: [userId], proposal: { globalRoles: { userId, roleIds: normalizedRoleIds } } });
    if (removed.length > 0) {
      await trx.deleteFrom('user_role_scopes').where('id', 'in', removed.map((scope) => scope.id)).execute();
    }
    if (additions.length > 0) {
      await assertAccountAccessGrantAllowed(userId, trx);
      await trx
        .insertInto('user_role_scopes')
        .values(additions.map((roleId) => ({
          id: uuidv4(),
          user_id: userId,
          role_id: roleId,
          room_id: null
        })))
        .execute();
    }
    await assertGlobalAdminAuthoritySurvives({ trx });
    if (effects) await finishRoomAccessMutationInTransaction(trx, effects);
    return trx
      .selectFrom('user_role_scopes as scope')
      .innerJoin('roles as role', 'role.id', 'scope.role_id')
      .select(['scope.id', 'role.id as role_id', 'role.name as role_name', 'scope.room_id'])
      .where('scope.user_id', '=', userId)
      .where('scope.room_id', 'is', null)
      .execute();
  });
  clearUserPermissionCache(userId);
  return savedRoles;
}

/**
 * Update user's email verification status
 * @param {string} userId - User ID
 * @param {boolean} verified - Verification status
 * @returns {Promise<Object|null>} Updated user
 */
export async function updateEmailVerification(userId, verified) {
  const result = await db()
    .updateTable('user')
    .set({
      emailVerified: verified,
      updatedAt: encodeAuthDate(new Date())
    })
    .where('id', '=', userId)
    .returning(['id', 'email', 'name', 'emailVerified'])
    .executeTakeFirst();
  
  return result || null;
}

export default {
  assignRole,
  removeRole,
  listRoles,
  getAllUsers,
  getUsersPage,
  getUserById,
  deleteUser,
  deleteUsers,
  replaceGlobalUserRoles,
  updateEmailVerification
};

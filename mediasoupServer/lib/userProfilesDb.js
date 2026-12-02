import { PASSWORD_CHANGE_REFUSAL } from '../../shared/websocketAdmissionContract.mjs';
import { db, normalizeSqliteWriteRecord } from './kyselyDb.js';
import { clearUserPermissionCache, createPermissionChecker } from './rbac.js';
import { closeUserSockets } from './mediasoup/peerManager.js';
import { normalizeDisplayLabel, translateDisplayLabelDatabaseError } from './displayLabelInvariant.js';
import {
  assertGlobalAdminAuthoritySurvives,
  lockGlobalAdminInvariant,
  requireGlobalAdminAccountAuthority
} from './globalAdminInvariant.js';
import { logEvent } from './auditDb.js';
import { runAuthorityWriteTransaction } from './e2eeDelivery/transactionInfra.js';
import { prepareRoomAccessMutationInTransaction, finishRoomAccessMutationInTransaction } from './roomAccessMutationService.js';

function currentTimestampValue() {
  return new Date();
}

function withUpdatedTimestamp(values) {
  return normalizeSqliteWriteRecord({
    ...values,
    updated_at: currentTimestampValue()
  });
}

async function syncNonDmProjectionsForProfileStatus(userId, trx = null) {
    clearUserPermissionCache(userId);
}

async function updateUserProfileRow(userId, values, returning = 'all') {
  try {
    return await db().transaction().execute(async (trx) => {
      let query = trx
        .updateTable('user_profiles')
        .set(withUpdatedTimestamp(values))
        .where('user_id', '=', userId);

      query = returning === 'all'
        ? query.returningAll()
        : query.returning(returning);

      const result = await query.executeTakeFirst();
      if (result) {
        await syncNonDmProjectionsForProfileStatus(userId, trx);
      }
      return result || null;
    });
  } catch (error) {
    throw translateDisplayLabelDatabaseError(error);
  }
}

export async function getUsersByStatus(status, limit = 100, offset = 0) {
  const users = await db()
    .selectFrom('user as u')
    .innerJoin('user_profiles as up', 'up.user_id', 'u.id')
    .select([
      'u.id',
      'u.email',
      'up.display_name',
      'up.status',
      'up.created_at'
    ])
    .where('up.status', '=', status)
    .orderBy('up.created_at', 'asc')
    .limit(limit)
    .offset(offset)
    .execute();
  
  return users;
}

const APPROVED_PROFILE_STATUSES = new Set(['ACTIVE', 'SUSPENDED']);

export async function requireAccountApprovalAuthorityInTransaction(trx, { actorUserId, previousStatus, newStatus }) {
  if (!APPROVED_PROFILE_STATUSES.has(newStatus) || APPROVED_PROFILE_STATUSES.has(previousStatus)) return;
  if (await createPermissionChecker({ cacheMode: 'isolated', queryDb: trx }).can(actorUserId, 'user.approve', null)) return;
  const error = new Error('Forbidden');
  error.code = 'USER_APPROVE_PERMISSION_REQUIRED';
  throw error;
}

export async function transitionUserStatus({
  userId,
  requiredStatus,
  newStatus,
  actorUserId,
  auditAction,
  expectedImpactDigest
}) {
  let effects = null;
  const updated = await runAuthorityWriteTransaction(async (trx) => {
    const removesActiveAuthority = requiredStatus === 'ACTIVE' && newStatus !== 'ACTIVE';
    if (actorUserId !== null && actorUserId !== undefined) {
      await requireGlobalAdminAccountAuthority(trx, { actorUserId, userId });
    } else if (removesActiveAuthority) {
      await lockGlobalAdminInvariant(trx);
    }
    const currentProfile = await trx
      .selectFrom('user_profiles')
      .select(['user_id', 'status'])
      .where('user_id', '=', userId)
      .executeTakeFirst();
    if (!currentProfile) {
      return null;
    }
    const reviewedNoop = expectedImpactDigest !== null && currentProfile.status === newStatus;
    if (currentProfile.status !== requiredStatus && !reviewedNoop) {
      const error = new Error(`User status must be ${requiredStatus}`);
      error.code = 'USER_STATUS_TRANSITION_CONFLICT';
      throw error;
    }
    await requireAccountApprovalAuthorityInTransaction(trx, { actorUserId, previousStatus: currentProfile.status, newStatus });
    if (newStatus !== currentProfile.status || expectedImpactDigest !== null) effects = await prepareRoomAccessMutationInTransaction(trx, {
      expectedImpactDigest, userIds: [userId], proposal: { profile: { userId, status: newStatus } }
    });

    if (reviewedNoop) return currentProfile;
    const updated = await trx
      .updateTable('user_profiles')
      .set(withUpdatedTimestamp({ status: newStatus }))
      .where('user_id', '=', userId)
      .where('status', '=', requiredStatus)
      .returning(['user_id', 'status'])
      .executeTakeFirst();
    if (newStatus === 'SUSPENDED') {
      await trx
        .deleteFrom('session')
        .where('userId', '=', userId)
        .execute();
    }
    if (removesActiveAuthority) {
      await assertGlobalAdminAuthoritySurvives({ trx });
    }
    await logEvent({
      actorId: actorUserId,
      action: auditAction,
      targetType: 'user',
      targetId: userId,
      data: { previousStatus: requiredStatus, newStatus },
      queryDb: trx
    });
    if (updated && effects) await finishRoomAccessMutationInTransaction(trx, effects);
    return updated;
  });
  if (updated) {
    await syncNonDmProjectionsForProfileStatus(userId);
  }
  if (updated && newStatus === 'SUSPENDED') {
    closeUserSockets(userId, { code: 4403, reason: 'Account suspended' });
  }
  return updated
    ? { disposition: 'updated', profile: updated }
    : { disposition: 'not_found', profile: null };
}

/**
 * Create or update user profile
 * @param {string} userId - User ID
 * @param {string|null} displayName - Optional profile display name
 * @param {string} status - Initial status (default: PENDING_EMAIL_VERIFICATION)
 * @returns {Promise<Object>} Created/updated profile
 */
export async function createUserProfile(userId, displayName = null, status = 'PENDING_EMAIL_VERIFICATION') {
  const resolvedDisplayName = normalizeDisplayLabel(displayName, { nullable: true });
  let effects = null;

  try {
    const result = await runAuthorityWriteTransaction(async (trx) => {
      const current = await trx.selectFrom('user_profiles').select('status').where('user_id', '=', userId).executeTakeFirst();
      if (current?.status !== status) effects = await prepareRoomAccessMutationInTransaction(trx, {
        expectedImpactDigest: null, userIds: [userId], proposal: { profile: { userId, status } }
      });
      const profile = await trx
        .insertInto('user_profiles')
        .values(normalizeSqliteWriteRecord({
          user_id: userId,
          display_name: resolvedDisplayName,
          status,
          requires_password_change: false
        }))
        .onConflict((oc) => oc
          .column('user_id')
          .doUpdateSet(withUpdatedTimestamp({
            display_name: resolvedDisplayName,
            status
          }))
        )
        .returningAll()
        .executeTakeFirst();
      if (profile) {
        await syncNonDmProjectionsForProfileStatus(userId, trx);
        if (effects) await finishRoomAccessMutationInTransaction(trx, effects);
      }
      return profile;
    });
    return result;
  } catch (error) {
    throw translateDisplayLabelDatabaseError(error);
  }
}

/**
 * Get user profile by user ID
 * @param {string} userId - User ID
 * @returns {Promise<Object|null>} User profile or null
 */
export async function getUserProfile(userId) {
  const profile = await db()
    .selectFrom('user_profiles')
    .selectAll()
    .where('user_id', '=', userId)
    .executeTakeFirst();
  
  return profile || null;
}

/**
 * Update user status after email verification
 * @param {string} userId - User ID
 * @param {string} requiredStatus - Status that must match for update
 * @param {string} newStatus - New status to set
 * @returns {Promise<{updated: boolean, previousStatus: string|null}>} Update result
 */
export async function updateUserStatusIfMatches(userId, requiredStatus, newStatus) {
  let effects = null;
  const updatedResult = await runAuthorityWriteTransaction(async (trx) => {
    const current = await trx.selectFrom('user_profiles').select('status').where('user_id', '=', userId).executeTakeFirst();
    if (current?.status === requiredStatus && requiredStatus !== newStatus) effects = await prepareRoomAccessMutationInTransaction(trx, {
      expectedImpactDigest: null, userIds: [userId], proposal: { profile: { userId, status: newStatus } }
    });
    const updatedProfile = await trx
      .updateTable('user_profiles')
      .set(withUpdatedTimestamp({ status: newStatus }))
      .where('user_id', '=', userId)
      .where('status', '=', requiredStatus)
      .returningAll()
      .executeTakeFirst();
    if (updatedProfile) {
      if (effects) await finishRoomAccessMutationInTransaction(trx, effects);
      await syncNonDmProjectionsForProfileStatus(userId, trx);
      return {
        updated: true,
        previousStatus: requiredStatus,
        profile: updatedProfile
      };
    }

    const currentProfile = await trx
      .selectFrom('user_profiles')
      .select(['status'])
      .where('user_id', '=', userId)
      .executeTakeFirst();

    return {
      updated: false,
      previousStatus: currentProfile?.status || null
    };
  });
  return updatedResult;
}

/**
 * Update user profile display name
 * @param {string} userId - User ID
 * @param {string|null} displayName - New profile display name
 * @returns {Promise<Object|null>} Updated profile
 */
export async function updateDisplayName(userId, displayName) {
  const normalizedDisplayName = normalizeDisplayLabel(displayName, { nullable: true });
  return updateUserProfileRow(userId, { display_name: normalizedDisplayName });
}

/**
 * Update requires_password_change flag
 * @param {string} userId - User ID
 * @param {boolean} requiresChange - Whether password change is required
 * @returns {Promise<Object|null>} Updated profile
 */
export async function updatePasswordChangeRequirement(userId, requiresChange) {
  if (typeof requiresChange !== 'boolean') throw new TypeError('requiresChange must be a boolean');
  const result = await runAuthorityWriteTransaction(async (trx) => {
    const current = await trx.selectFrom('user_profiles').selectAll().where('user_id', '=', userId).executeTakeFirst();
    if (!current) return null;
    if ((current.requires_password_change === true || current.requires_password_change === 1) === requiresChange) return current;
    return trx.updateTable('user_profiles').set(withUpdatedTimestamp({ requires_password_change: requiresChange }))
      .where('user_id', '=', userId).returningAll().executeTakeFirstOrThrow();
  });
  if (requiresChange === true) {
    closeUserSockets(userId, { code: 4403, reason: PASSWORD_CHANGE_REFUSAL.code });
  }
  return result;
}

/**
 * Get all user profiles with pagination
 * @param {number} limit - Number of records to return
 * @param {number} offset - Offset for pagination
 * @returns {Promise<Array>} Array of user profiles
 */
export async function getAllUserProfiles(limit = 100, offset = 0) {
  const profiles = await db()
    .selectFrom('user_profiles as up')
    .leftJoin('user as u', 'u.id', 'up.user_id')
    .select([
      'up.user_id',
      'up.display_name',
      'up.status',
      'up.requires_password_change',
      'up.created_at',
      'up.updated_at',
      'u.email',
      'u.name'
    ])
    .orderBy('up.created_at', 'desc')
    .limit(limit)
    .offset(offset)
    .execute();
  
  return profiles;
}

/**
 * Delete user profile
 * @param {string} userId - User ID
 * @returns {Promise<boolean>} True if deleted
 */
export async function deleteUserProfile(userId) {
  let effects = null;
  const deleted = await runAuthorityWriteTransaction(async (trx) => {
    const current = await trx.selectFrom('user_profiles').select('status').where('user_id', '=', userId).executeTakeFirst();
    if (!current) return false;
    effects = await prepareRoomAccessMutationInTransaction(trx, { expectedImpactDigest: null, userIds: [userId], proposal: { profile: { userId, status: null } } });
    const result = await trx
      .deleteFrom('user_profiles')
      .where('user_id', '=', userId)
      .executeTakeFirst();

    const deleted = Number(result.numDeletedRows || 0) > 0;
    if (deleted) {
      await finishRoomAccessMutationInTransaction(trx, effects);
      await syncNonDmProjectionsForProfileStatus(userId, trx);
    }
    return deleted;
  });
  return deleted;
}

export default { 
  getUsersByStatus, 
  transitionUserStatus,
  createUserProfile, 
  getUserProfile, 
  updateUserStatusIfMatches,
  updateDisplayName,
  updatePasswordChangeRequirement,
  getAllUserProfiles,
  deleteUserProfile
};

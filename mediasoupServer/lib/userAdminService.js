import { encodeAuthDate } from './serverDateTime.js';
import { findPendingInviteSignupClaimInTransaction, finalizeInviteSignupClaimInTransaction, InviteRedemptionError } from './inviteDb.js';
import { issueAdminPasswordResetLink, retirePasswordResetLinks } from './credentialChallengeRetirement.js';
import { getCanonicalServerOrigin } from './serverOrigin.js';
import { db, isPostgres, normalizeSqliteWriteRecord } from './kyselyDb.js';
import { normalizeDisplayLabel, translateDisplayLabelDatabaseError } from './displayLabelInvariant.js';
import { logEvent } from './auditDb.js';
import { getUserById, insertGlobalRoleRowInTransaction } from './usersDb.js';
import { clearUserPermissionCache } from './rbac.js';
import { runAuthorityWriteTransaction } from './e2eeDelivery/transactionInfra.js';
import { prepareRoomAccessMutationInTransaction, finishRoomAccessMutationInTransaction } from './roomAccessMutationService.js';
import { requireAccountApprovalAuthorityInTransaction } from './userProfilesDb.js';

const PROFILE_STATUSES = new Set([
  'PENDING_EMAIL_VERIFICATION',
  'PENDING_MANUAL_APPROVAL',
  'ACTIVE',
  'SUSPENDED'
]);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizeEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new TypeError('email must be valid');
  }
  return email;
}

function normalizeUpdateInput(input) {
  const values = {};
  if (Object.hasOwn(input, 'email')) values.email = normalizeEmail(input.email);
  if (Object.hasOwn(input, 'name')) values.name = normalizeDisplayLabel(input.name);
  if (Object.hasOwn(input, 'displayName')) values.displayName = normalizeDisplayLabel(input.displayName, { nullable: true });
  if (Object.hasOwn(input, 'emailVerified')) {
    if (typeof input.emailVerified !== 'boolean') throw new TypeError('emailVerified must be a boolean');
    values.emailVerified = input.emailVerified;
  }
  if (Object.keys(values).length === 0) throw codedError('USER_UPDATE_EMPTY', 'No user changes supplied');
  return values;
}

export async function issuePasswordResetLink({ actorUserId, userId }) {
  return runAuthorityWriteTransaction(async (trx) => {
    let userQuery = trx.selectFrom('user').select('id').where('id', '=', userId);
    if (isPostgres()) userQuery = userQuery.forUpdate();
    if (!await userQuery.executeTakeFirst()) throw codedError('USER_ADMIN_NOT_FOUND', 'User not found');
    const profile = await trx.selectFrom('user_profiles').select('status').where('user_id', '=', userId).executeTakeFirst();
    if (!profile) throw codedError('USER_ADMIN_PROFILE_MISSING', 'User profile missing');
    if (profile.status === 'PENDING_DELETION') throw codedError('ACCOUNT_DELETION_PENDING', 'Account deletion is pending');
    const { token, expiresAt } = await issueAdminPasswordResetLink(trx, { userId, now: new Date() });
    await logEvent({ actorId: actorUserId, action: 'USER_PASSWORD_RESET_LINK_ISSUED', targetType: 'user', targetId: userId, data: { expiresAt }, queryDb: trx });
    return { url: new URL(`/auth/reset-password?token=${encodeURIComponent(token)}`, getCanonicalServerOrigin()).toString(), expiresAt: expiresAt.toISOString() };
  });
}

export async function updateUserAccountAndProfile({ actorUserId, userId, ...input }) {
  const values = normalizeUpdateInput(input);
  try {
    return await db().transaction().execute(async (trx) => {
      let userQuery = trx.selectFrom('user').select(['id', 'email', 'name', 'emailVerified']).where('id', '=', userId);
      let profileQuery = trx.selectFrom('user_profiles').select(['user_id', 'status', 'display_name']).where('user_id', '=', userId);
      if (isPostgres()) {
        userQuery = userQuery.forUpdate();
        profileQuery = profileQuery.forUpdate();
      }
      const storedUser = await userQuery.executeTakeFirst();
      if (!storedUser) {
        throw codedError('USER_ADMIN_NOT_FOUND', 'User not found');
      }
      const profile = await profileQuery.executeTakeFirst();
      if (!profile) {
        throw codedError('USER_ADMIN_PROFILE_MISSING', 'User profile missing');
      }
      if (profile.status === 'PENDING_DELETION') {
        throw codedError('ACCOUNT_DELETION_PENDING', 'Account deletion is pending');
      }
      const stored = { email: storedUser.email, name: storedUser.name, emailVerified: Boolean(storedUser.emailVerified), displayName: profile.display_name };
      const next = { ...stored, ...values };
      const updatedFields = Object.keys(values).filter((key) => values[key] !== stored[key]);
      if (updatedFields.length === 0) return getUserById(userId, trx);
      const updatedAt = new Date();
      if (updatedFields.some((key) => key !== 'displayName')) {
        await trx.updateTable('user').set(normalizeSqliteWriteRecord({ email: next.email, name: next.name, emailVerified: next.emailVerified, updatedAt: encodeAuthDate(updatedAt) })).where('id', '=', userId).execute();
      }
      if (updatedFields.includes('email')) await retirePasswordResetLinks(trx, { userId });
      if (updatedFields.includes('displayName')) {
        await trx.updateTable('user_profiles').set(normalizeSqliteWriteRecord({ display_name: next.displayName, updated_at: updatedAt })).where('user_id', '=', userId).execute();
      }
      await logEvent({
        actorId: actorUserId,
        action: 'USER_UPDATE',
        targetType: 'user',
        targetId: userId,
        data: { updatedFields },
        queryDb: trx
      });
      return getUserById(userId, trx);
    });
  } catch (error) {
    throw translateDisplayLabelDatabaseError(error);
  }
}

export async function createMissingUserProfile({ actorUserId, userId, displayName, status }) {
  const normalizedDisplayName = normalizeDisplayLabel(displayName, { nullable: true });
  if (!PROFILE_STATUSES.has(status)) {
    throw new TypeError('status is invalid');
  }
  let effects = null;
  try {
    const user = await runAuthorityWriteTransaction(async (trx) => {
      let userQuery = trx.selectFrom('user').select('id').where('id', '=', userId);
      if (isPostgres()) {
        userQuery = userQuery.forUpdate();
      }
      if (!await userQuery.executeTakeFirst()) {
        throw codedError('USER_ADMIN_NOT_FOUND', 'User not found');
      }
      if (await trx.selectFrom('user_profiles').select('user_id').where('user_id', '=', userId).executeTakeFirst()) {
        throw codedError('USER_ADMIN_PROFILE_EXISTS', 'User profile already exists');
      }
      await requireAccountApprovalAuthorityInTransaction(trx, { actorUserId, previousStatus: null, newStatus: status });
      effects = await prepareRoomAccessMutationInTransaction(trx, { expectedImpactDigest: null, userIds: [userId], proposal: { profile: { userId, status } } });
      await insertUserProfileRow(trx, { userId, displayName: normalizedDisplayName, status });
      await finishRoomAccessMutationInTransaction(trx, effects);
      await logEvent({
        actorId: actorUserId,
        action: 'USER_PROFILE_CREATE',
        targetType: 'user',
        targetId: userId,
        data: { status },
        queryDb: trx
      });
      return getUserById(userId, trx);
    });
    clearUserPermissionCache(userId);
    return user;
  } catch (error) {
    throw translateDisplayLabelDatabaseError(error);
  }
}

async function insertUserProfileRow(trx, { userId, displayName, status }) {
  await trx.insertInto('user_profiles').values(normalizeSqliteWriteRecord({
    user_id: userId, display_name: displayName, status, requires_password_change: false
  })).execute();
}

export async function provisionAccount({ userId, email, initialStatus, claimId, requireInviteClaim, registrationAuditData }) {
  const result = await runAuthorityWriteTransaction(async (trx) => {
    let userQuery = trx.selectFrom('user').select('id').where('id', '=', userId);
    if (isPostgres()) userQuery = userQuery.forUpdate();
    if (!await userQuery.executeTakeFirst()) throw codedError('USER_ADMIN_NOT_FOUND', 'User not found');
    const profile = await trx.selectFrom('user_profiles').select('status').where('user_id', '=', userId).executeTakeFirst();
    if (profile) return { outcome: 'existing', initialStatus: profile.status };
    const pendingClaimId = claimId ?? (requireInviteClaim ? (await findPendingInviteSignupClaimInTransaction(trx, { email }))?.id : null);
    if (!pendingClaimId && requireInviteClaim) return { outcome: 'setup-incomplete' };
    if (pendingClaimId) {
      const finalized = await finalizeInviteSignupClaimInTransaction(trx, { claimId: pendingClaimId, userId, email });
      if (finalized.outcome === 'refused') return { outcome: 'invite-refused' };
    }
    const memberRole = await trx.selectFrom('roles').select('id').where('name', '=', 'Member').executeTakeFirst();
    if (!memberRole) throw codedError('ACCOUNT_PROVISIONING_FAILED', 'Default Member role is missing');
    const effects = await prepareRoomAccessMutationInTransaction(trx, {
      expectedImpactDigest: null, userIds: [userId],
      proposal: { profile: { userId, status: initialStatus }, globalRoles: { userId, roleIds: [memberRole.id] } }
    });
    await insertUserProfileRow(trx, { userId, displayName: null, status: initialStatus });
    await insertGlobalRoleRowInTransaction(trx, { userId, roleId: memberRole.id });
    await finishRoomAccessMutationInTransaction(trx, effects);
    await logEvent({ actorId: userId, action: 'USER_REGISTER', targetType: 'user', targetId: userId, data: registrationAuditData, queryDb: trx });
    return { outcome: 'provisioned', initialStatus };
  });
  if (result.outcome === 'provisioned') clearUserPermissionCache(userId);
  if (result.outcome === 'invite-refused') throw new InviteRedemptionError('INVITE_CODE_UNAVAILABLE', 'That invite code is not available.');
  if (result.outcome === 'setup-incomplete') throw codedError('ACCOUNT_SETUP_INCOMPLETE', 'Account setup is incomplete');
  return { initialStatus: result.initialStatus };
}

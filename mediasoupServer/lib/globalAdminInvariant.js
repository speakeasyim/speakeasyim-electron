import { sql } from 'kysely';
import { isPostgres } from './kyselyDb.js';

function createGlobalAdminError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export async function lockGlobalAdminInvariant(trx) {
  if (isPostgres()) {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended('speakeasy-global-admin-invariant', 0))`.execute(trx);
  }
}

export const GLOBAL_ADMIN_REQUIRED_PERMISSIONS = Object.freeze([
  'role.assign',
  'system.view_admin_panel'
]);

export async function assertGlobalAdminAuthoritySurvives({ trx, removedUserIds = [], removedRoleScopeIds = [] }) {
  await lockGlobalAdminInvariant(trx);
  const removedUsers = new Set(removedUserIds.map(String));
  const removedScopes = new Set(removedRoleScopeIds.map(String));
  let query = trx
    .selectFrom('user_role_scopes as scope')
    .innerJoin('role_permissions as role_permission', 'role_permission.role_id', 'scope.role_id')
    .innerJoin('permissions as permission', 'permission.id', 'role_permission.permission_id')
    .innerJoin('user_profiles as profile', 'profile.user_id', 'scope.user_id')
    .select(['scope.id', 'scope.user_id', 'permission.name'])
    .where('scope.room_id', 'is', null)
    .where('profile.status', '=', 'ACTIVE')
    .where('permission.name', 'in', GLOBAL_ADMIN_REQUIRED_PERMISSIONS);
  if (isPostgres()) {
    query = query.forUpdate();
  }
  const grants = await query.execute();
  const authorityByUser = new Map();
  for (const grant of grants) {
    if (removedUsers.has(String(grant.user_id)) || removedScopes.has(String(grant.id))) {
      continue;
    }
    const permissions = authorityByUser.get(String(grant.user_id)) || new Set();
    permissions.add(String(grant.name));
    authorityByUser.set(String(grant.user_id), permissions);
  }
  const survives = [...authorityByUser.values()].some((permissions) => (
    GLOBAL_ADMIN_REQUIRED_PERMISSIONS.every((permission) => permissions.has(permission))
  ));
  if (!survives) {
    throw createGlobalAdminError(
      'GLOBAL_ADMIN_AUTHORITY_REQUIRED',
      'Operation would remove the final active administrative authority'
    );
  }
}

export async function assertGuardedUserDeletion({ trx, userIds, actorUserId }) {
  const normalizedUserIds = userIds.map(String);
  if (actorUserId !== null && normalizedUserIds.includes(String(actorUserId))) {
    throw createGlobalAdminError('USER_DELETE_SELF_FORBIDDEN', 'Admins cannot delete their own account');
  }
  await assertGlobalAdminAuthoritySurvives({ trx, removedUserIds: normalizedUserIds });
}

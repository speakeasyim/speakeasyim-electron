import { db, isPostgres, withOperationProtectedTableScope } from './kyselyDb.js';
import { isActiveUserProfileStatus } from './userProfileStatus.js';

export async function resolveAccountAccess(userId, database = db()) {
  const normalizedUserId = (userId || '');
  if (!normalizedUserId) {
    throw new TypeError('resolveAccountAccess requires userId');
  }
  const profile = await database
    .selectFrom('user_profiles')
    .select(['user_id', 'status', 'requires_password_change', 'display_name'])
    .where('user_id', '=', normalizedUserId)
    .executeTakeFirst();
  if (!profile) {
    return Object.freeze({
      userId: normalizedUserId,
      status: 'MISSING',
      requiresPasswordChange: false,
      displayName: null,
      mode: 'denied'
    });
  }
  const status = String(profile.status || 'UNKNOWN');
  const requiresPasswordChange = profile.requires_password_change === true || profile.requires_password_change === 1;
  const active = isActiveUserProfileStatus(status);
  const mode = status === 'PENDING_DELETION'
    ? 'account_deletion_cleanup'
    : !active
      ? 'denied'
      : requiresPasswordChange
        ? 'password_change_required'
        : 'normal';
  return Object.freeze({
    userId: normalizedUserId,
    status,
    requiresPasswordChange,
    displayName: profile.display_name ?? null,
    mode
  });
}

export async function assertAccountAccessGrantAllowed(userId, database = db()) {
  const normalizedUserId = (userId || '');
  if (!normalizedUserId) {
    throw new TypeError('assertAccountAccessGrantAllowed requires userId');
  }
  let query = database
    .selectFrom('user_profiles')
    .select('status')
    .where('user_id', '=', normalizedUserId);
  if (isPostgres()) {
    query = query.forUpdate();
  }
  const profile = await query.executeTakeFirst();
  if (profile?.status === 'PENDING_DELETION') {
    const error = new Error('Account deletion is pending');
    error.code = 'ACCOUNT_DELETION_PENDING';
    throw error;
  }
  return profile;
}

export async function resolvePendingAccountDeletionRoomTask({
  userId,
  roomId,
  actions = null,
  database = db()
}) {
  const normalizedUserId = (userId || '');
  const normalizedRoomId = (roomId || '');
  if (!normalizedUserId || !normalizedRoomId) {
    throw new TypeError('hasPendingAccountDeletionRoomTask requires userId and roomId');
  }
  let query = database
    .selectFrom('account_deletion_room_tasks as task')
    .innerJoin('account_deletion_jobs as job', 'job.job_id', 'task.job_id')
    .innerJoin('user_profiles as profile', 'profile.user_id', 'job.user_id')
    .leftJoin('rooms as room', 'room.id', 'task.room_id')
    .leftJoin('private_room_members as member', (join) => join
      .onRef('member.room_id', '=', 'task.room_id')
      .onRef('member.user_id', '=', 'job.user_id'))
    .select([
      'task.task_id',
      'task.action',
      'room.is_private',
      'member.membership_generation'
    ])
    .where('job.user_id', '=', normalizedUserId)
    .where('job.state', '=', 'pending')
    .where('profile.status', '=', 'PENDING_DELETION')
    .where('task.room_id', '=', normalizedRoomId)
    .where('task.assigned_user_id', '=', normalizedUserId)
    .where('task.state', '=', 'pending');
  if (actions !== null) {
    if (!Array.isArray(actions) || actions.length === 0) {
      throw new TypeError('actions must be a non-empty array or null');
    }
    query = query.where('task.action', 'in', actions);
  }
  const row = await withOperationProtectedTableScope({
    reason: 'account_deletion_cleanup_room_authority',
    tables: ['private_room_members'],
    actions: ['select']
  }, () => query.executeTakeFirst());
  if (!row) {
    return null;
  }
  return Object.freeze({
    taskId: String(row.task_id),
    action: String(row.action),
    policy: Object.freeze({
      roomIsPrivate: row.is_private === true || row.is_private === 1,
      membershipGeneration: row.membership_generation === null
        ? null
        : Number(row.membership_generation)
    })
  });
}

export async function hasPendingAccountDeletionRoomTask(options) {
  return Boolean(await resolvePendingAccountDeletionRoomTask(options));
}

import { db, isPostgres, withOperationProtectedTableScope } from './kyselyDb.js';
import {
  applyRecoveryAccountLifecycleCleanupInTransaction
} from './e2eeRecovery/accountCleanup.js';
import { userIdToPeerIds, closeUserSockets } from './mediasoup/peerManager.js';
import { assertGuardedUserDeletion } from './globalAdminInvariant.js';
import { runAuthorityWriteTransaction, assertAuthorityWriteTransaction } from './e2eeDelivery/transactionInfra.js';
import { resolveUserAuthorityRoomIdsInTransaction } from './e2eeAuthoritySubjects.js';
import { cancelHeldRoomTurnsInTransaction, advanceRoomAuthorityRevisionInTransaction, assertRoomAuthorityRuntime, inspectRoomAuthorityRetirementInTransaction, captureRoomSecurityMutationInTransaction } from './e2eeRoomAuthorityTransitions.js';
import { stopForwardingAfterCommit } from './mediaForwardingCutoff.js';

function affectedRows(result) {
  const value = result?.numDeletedRows ?? result?.numUpdatedRows ?? 0n;
  return Number(value);
}

 export async function closeZombiePeerSockets() {
  const connectedUserIds = Array.from(userIdToPeerIds.keys());
  if (connectedUserIds.length === 0) {
    return { checkedUserCount: 0, closedUserCount: 0, closedSocketCount: 0 };
  }
  const existingRows = await db()
    .selectFrom('user')
    .select('id')
    .where('id', 'in', connectedUserIds)
    .execute();
  const existingIds = new Set(existingRows.map((row) => String(row.id)));
  let closedUserCount = 0;
  let closedSocketCount = 0;
  for (const userId of connectedUserIds) {
    if (existingIds.has(userId)) {
      continue;
    }
    const closed = closeUserSockets(userId, { code: 4403, reason: 'Account no longer exists' });
    if (closed > 0) {
      closedUserCount += 1;
      closedSocketCount += closed;
    }
  }
  return { checkedUserCount: connectedUserIds.length, closedUserCount, closedSocketCount };
}

async function deleteWhereAny(trx, tableName, columns, ids, deleted) {
  if (ids.length === 0) {
    deleted[tableName] = deleted[tableName] || 0;
    return;
  }
  const result = await trx
    .deleteFrom(tableName)
    .where((eb) => eb.or(columns.map((column) => eb(column, 'in', ids))))
    .executeTakeFirst();
  deleted[tableName] = (deleted[tableName] || 0) + affectedRows(result);
}

async function deleteUserRowsInTransaction(trx, {
  userIds,
  actorUserId,
}) {
  const targetUserIds = Array.from(new Set((Array.isArray(userIds) ? userIds : [])
    .map((userId) => (userId || ''))
    .filter(Boolean))).sort();
  const deleted = {};
  if (targetUserIds.length === 0) {
    return { deleted, deletedUserCount: 0, deviceCount: 0 };
  }

    assertAuthorityWriteTransaction(trx);
    await assertGuardedUserDeletion({ trx, userIds: targetUserIds, actorUserId });
    const deviceRows = await trx
      .selectFrom('e2ee_devices')
      .select(['device_id', 'trust_state'])
      .where('user_id', 'in', targetUserIds)
      .orderBy('device_id', 'asc')
      .execute();
    if (deviceRows.some((row) => String(row.trust_state) === 'trusted')) {
      const error = new Error('account deletion media admission must be fenced before user purge');
      error.code = 'ACCOUNT_DELETION_MEDIA_ADMISSION_NOT_FENCED';
      throw error;
    }
    const deviceIds = deviceRows.map((row) => String(row.device_id));
    const unresolvedPublisherRoomIds = deviceIds.length === 0
      ? []
      : (await trx
        .selectFrom('e2ee_conversation_groups')
        .select('room_id')
        .where('external_join_created_by_device_id', 'in', deviceIds)
        .execute())
        .map((row) => String(row.room_id));
    if (unresolvedPublisherRoomIds.length > 0) {
      const error = new Error('account deletion requires a surviving external-join publication owner');
      error.code = 'ACCOUNT_DELETION_EXTERNAL_JOIN_HANDOFF_REQUIRED';
      error.roomIds = unresolvedPublisherRoomIds;
      throw error;
    }

    await deleteWhereAny(trx, 'private_room_pending_self_removes',
      ['user_id', 'viable_committer_user_id'], targetUserIds, deleted);
    await deleteWhereAny(trx, 'private_room_pending_self_removes',
      ['proposer_device_id', 'removed_device_id', 'viable_committer_device_id'], deviceIds, deleted);
    await deleteWhereAny(trx, 'private_room_membership_event_effects',
      ['user_id'], targetUserIds, deleted);
    const unresolvedMembership = await trx
      .selectFrom('private_room_members')
      .select(['room_id'])
      .where('user_id', 'in', targetUserIds)
      .executeTakeFirst();
    if (unresolvedMembership) {
      const error = new Error('account deletion requires MLS-authoritative private-room removal');
      error.code = 'ACCOUNT_DELETION_PRIVATE_ROOM_MEMBERSHIP_REMAINS';
      throw error;
    }


    await deleteWhereAny(trx, 'e2ee_application_event_sequence_reservations',
      ['sender_user_id'], targetUserIds, deleted);
    await deleteWhereAny(trx, 'e2ee_application_event_sequence_reservations',
      ['sender_device_id'], deviceIds, deleted);

    const activeLeaf = await trx
      .selectFrom('e2ee_room_mls_members')
      .select(['room_id', 'user_id'])
      .where('user_id', 'in', targetUserIds)
      .where('member_state', '=', 'active')
      .executeTakeFirst();
    if (activeLeaf) {
      const error = new Error('account deletion requires every active MLS leaf to be removed');
      error.code = 'ACCOUNT_DELETION_ACTIVE_MLS_LEAF_REMAINS';
      error.userId = String(activeLeaf.user_id);
      error.roomIds = [String(activeLeaf.room_id)];
      throw error;
    }
    await deleteWhereAny(trx, 'e2ee_room_mls_members', ['user_id'], targetUserIds, deleted);
    await deleteWhereAny(trx, 'e2ee_room_mls_members', ['device_id'], deviceIds, deleted);

    await deleteWhereAny(trx, 'chat_message_edits', ['edited_by'], targetUserIds, deleted);
    await deleteWhereAny(trx, 'chat_file_attachments', ['uploaded_by'], targetUserIds, deleted);
    await deleteWhereAny(trx, 'chat_messages', ['user_id'], targetUserIds, deleted);
    const emptiedThreads = await trx
      .deleteFrom('forum_threads')
      .where('created_by', 'in', targetUserIds)
      .where(({ not, exists, selectFrom }) => not(exists(
        selectFrom('chat_messages as message').select('message.id')
          .whereRef('message.forum_thread_id', '=', 'forum_threads.id')
      )))
      .executeTakeFirst();
    deleted.forum_threads = affectedRows(emptiedThreads);

    // Pre-empt the recovered-device -> backup RESTRICT inside the user cascade.
    await deleteWhereAny(trx, 'e2ee_recovery_recovered_devices', ['user_id'], targetUserIds, deleted);

    if (deviceIds.length > 0) {
      const approved = await trx
        .updateTable('e2ee_device_link_requests')
        .set({ approved_by_device_id: null })
        .where('approved_by_device_id', 'in', deviceIds)
        .executeTakeFirst();
      deleted['e2ee_device_link_requests.approved_by_nulled'] = affectedRows(approved);
    }

    // Delete sessions and accounts before their user to satisfy the foreign keys.
    // Deleting the user clears audit actor references through the foreign key.
    const sessions = await trx
      .deleteFrom('session')
      .where('userId', 'in', targetUserIds)
      .executeTakeFirst();
    deleted.session = affectedRows(sessions);
    const accounts = await trx
      .deleteFrom('account')
      .where('userId', 'in', targetUserIds)
      .executeTakeFirst();
    deleted.account = affectedRows(accounts);

    for (const targetUserId of targetUserIds) {
      await applyRecoveryAccountLifecycleCleanupInTransaction(trx, {
        userId: targetUserId,
        lifecycleEvent: 'account_deletion'
      });
    }
    const retiredAt = new Date();
    await trx.updateTable('e2ee_device_authority_records')
      .set({ lifecycle_state: 'retired', retired_at: retiredAt, updated_at: retiredAt })
      .where('user_id', 'in', targetUserIds).execute();
    await trx.updateTable('e2ee_user_authority_records')
      .set({ retired_at: retiredAt })
      .where('user_id', 'in', targetUserIds).execute();

    const usersResult = await trx
      .deleteFrom('user')
      .where('id', 'in', targetUserIds)
      .executeTakeFirst();
    deleted.user = affectedRows(usersResult);

    return {
      deleted,
      deletedUserCount: deleted.user,
      deviceCount: deviceIds.length
    };
}

async function retireUsersInTransaction(trx, { userIds, actorUserId }) {
  const roomIds = await resolveUserAuthorityRoomIdsInTransaction(trx, { userIds });
  await captureRoomSecurityMutationInTransaction(trx, { roomIds });
  await cancelHeldRoomTurnsInTransaction(trx, { roomIds, reason: 'security_cutoff' });
  await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds });
  stopForwardingAfterCommit(trx, { targets: userIds.map((userId) => ({ roomId: null, userId })), reason: 'users-deleted' });
  return await deleteUserRowsInTransaction(trx, { userIds, actorUserId });
}

export async function purgeUsersByIds({ userIds, actorUserId }) {
  assertRoomAuthorityRuntime();
  const normalizedActorUserId = (actorUserId || '');
  if (!normalizedActorUserId) {
    throw new TypeError('purgeUsersByIds requires actorUserId');
  }
  const targetUserIds = sortedStrings((Array.isArray(userIds) ? userIds : [])
    .map((userId) => (userId || '')).filter(Boolean));
  if (targetUserIds.length === 0) return { deleted: {}, deletedUserCount: 0, deviceCount: 0 };
  return await userDeletionScope(() => runAuthorityWriteTransaction((trx) =>
    retireUsersInTransaction(trx, { userIds: targetUserIds, actorUserId: normalizedActorUserId })));
}

export async function purgeAccountDeletionUserInTransaction(trx, { jobId, userId, actorUserId }) {
  assertRoomAuthorityRuntime();
  assertAuthorityWriteTransaction(trx);
  const eligible = await trx.selectFrom('account_deletion_jobs as job')
    .innerJoin('user_profiles as profile', 'profile.user_id', 'job.user_id')
    .select('job.job_id')
    .where('job.job_id', '=', jobId)
    .where('job.user_id', '=', userId)
    .where('job.requested_by_user_id', '=', actorUserId)
    .where('job.state', '=', 'pending')
    .where('profile.status', '=', 'PENDING_DELETION')
    .where(({ not, exists, selectFrom }) => not(exists(
      selectFrom('account_deletion_room_tasks as task').select('task.task_id')
        .whereRef('task.job_id', '=', 'job.job_id').where('task.state', '=', 'pending')
    )))
    .executeTakeFirst();
  if (!eligible) {
    throw Object.assign(new Error('Account deletion requires a pending job with completed tasks and a fenced account'), {
      code: 'ACCOUNT_DELETION_NOT_READY'
    });
  }
  return await userDeletionScope(() => deleteUserRowsInTransaction(trx, {
    userIds: [userId], actorUserId
  }));
}

function lockedQuery(query) {
  return isPostgres() ? query.forUpdate() : query;
}

function sortedStrings(values) {
  return [...new Set(values.map((value) => String(value)))].sort();
}

function mergeDeletedCounts(target, counts) {
  for (const [table, count] of Object.entries(counts || {})) {
    target[table] = Number(target[table] || 0) + Number(count || 0);
  }
  return target;
}

function userDeletionScope(callback) {
  return withOperationProtectedTableScope({
    reason: 'delete user and room membership',
    tables: [
      'private_room_pending_self_removes',
      'private_room_admission_authorizations',
      'private_room_owner_role_transitions',
      'private_room_membership_event_effects',
      'private_room_members'
    ],
    actions: ['delete', 'select', 'update']
  }, callback);
}


import { settleHistoryTransfersForUntrustedDevicesInTransaction } from './e2eeDelivery/historyTransfer.js';
import crypto from 'crypto';
import { getServerProfileId } from './e2eeServerProfileDb.js';
import Logger from './Logger.js';
import { db, isPostgres, normalizeSqliteWriteValue, withOperationProtectedTableScope } from './kyselyDb.js';
import { createCodedError, runAuthorityWriteTransaction } from './e2eeDelivery/transactionInfra.js';
import { resolveUserAuthorityRoomIdsInTransaction } from './e2eeAuthoritySubjects.js';
import { markRoomLeavesForRemovalInTransaction } from './e2eeDelivery/mlsLifecycleKernel.js';
import {
  cancelHeldRoomTurnsInTransaction,
  advanceRoomAuthorityRevisionInTransaction,
  captureRoomSecurityMutationInTransaction,
  readOwnedAuthorityTransitionScopeInTransaction
} from './e2eeRoomAuthorityTransitions.js';
import { isoTimestamp } from './serverDateTime.js';
import { assertGuardedUserDeletion } from './globalAdminInvariant.js';
import { closeUserSockets, getPeerUser, isSocketOpen, peerConnections } from './mediasoup/peerManager.js';
import { allRooms } from './mediasoup/roomManager.js';
import { stopForwardingAfterCommit } from './mediaForwardingCutoff.js';
import { purgeAccountDeletionUserInTransaction } from './usersPurgeDb.js';
import { recordDeviceTrustEpochChange } from './privateRoomMembership/membershipEffects.js';
import { broadcastE2eeEventToUser } from './e2eeSocketEvents.js';
import { overridePrivateRoomPurge } from './privateRoomMembership/roomPurge.js';
import { closePurgedRoomRuntime, detachPurgedRoomRuntime } from './roomLifecycleService.js';
import { broadcastRoomsChanged, sendSocketMessage } from './socketMessageUtils.js';
import { wakePeriodicSweep } from './periodicSweep.js';
import {
  assertAccountDeletionJobDTO,
  assertAccountDeletionTaskDTO
} from '../../shared/accountDeletionContract.mjs';
import { AUTHORITY_TRANSITION_REQUEST_FIELDS, assertAuthorityTransitionRequest } from '../../shared/roomAuthorityTransitionContract.mjs';

const logger = new Logger('AccountDeletionService');

function timestampValue() {
  return normalizeSqliteWriteValue(new Date());
}

function requireId(value, fieldName) {
  const normalized = typeof value === 'string' ? value : '';
  if (!normalized) {
    throw new TypeError(`${fieldName} is required`);
  }
  return normalized;
}

function parseDetails(value) {
  if (typeof value === 'string') {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('account deletion task details must be an object');
    }
    return parsed;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('account deletion task details must be an object');
  }
  return value;
}

function toIso(value) {
  if (value === null || value === undefined) {
    return null;
  }
  return isoTimestamp(value, 'timestamp');
}

function mapTask(row) {
  const details = parseDetails(row.details_json);
  return Object.freeze(assertAccountDeletionTaskDTO({
    taskId: String(row.task_id),
    jobId: String(row.job_id),
    roomId: String(row.room_id),
    assignedUserId: row.assigned_user_id === null ? null : String(row.assigned_user_id),
    action: String(row.action),
    state: String(row.state),
    details: Object.freeze(details),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    completedAt: toIso(row.completed_at)
  }));
}

async function loadJobDto(queryDb, jobId) {
  const job = await queryDb
    .selectFrom('account_deletion_jobs')
    .selectAll()
    .where('job_id', '=', jobId)
    .executeTakeFirst();
  if (!job) {
    const error = new Error('Account deletion job was not found');
    error.code = 'ACCOUNT_DELETION_JOB_NOT_FOUND';
    throw error;
  }
  const tasks = await queryDb
    .selectFrom('account_deletion_room_tasks')
    .selectAll()
    .where('job_id', '=', jobId)
    .orderBy('room_id', 'asc')
    .orderBy('action', 'asc')
    .execute();
  return Object.freeze(assertAccountDeletionJobDTO({
    jobId: String(job.job_id),
    userId: String(job.user_id),
    state: String(job.state),
    createdAt: toIso(job.created_at),
    updatedAt: toIso(job.updated_at),
    completedAt: toIso(job.completed_at),
    roomTasks: Object.freeze(tasks.map(mapTask))
  }));
}

async function listDeletionRoomIds(trx, userId, deviceIds) {
  const membershipRows = await trx
    .selectFrom('private_room_members')
    .select('room_id')
    .where('user_id', '=', userId)
    .execute();
  const leafRows = await trx
    .selectFrom('e2ee_room_mls_members')
    .select('room_id')
    .where('user_id', '=', userId)
    .where('member_state', '=', 'active')
    .execute();
  const publisherRows = deviceIds.length === 0
    ? []
    : await trx
      .selectFrom('e2ee_conversation_groups')
      .select('room_id')
      .where('external_join_created_by_device_id', 'in', deviceIds)
      .execute();
  const genesisCreatorRows = deviceIds.length === 0
    ? []
    : await trx
      .selectFrom('e2ee_conversation_groups')
      .select('room_id')
      .where('created_by_device_id', 'in', deviceIds)
      .execute();
  return [...new Set([
    ...membershipRows,
    ...leafRows,
    ...publisherRows,
    ...genesisCreatorRows
  ].map((row) => String(row.room_id)))].sort();
}

export const ACCOUNT_DELETION_ROOM_BUDGET = 25;

async function listDeletionRoomPage(trx, { jobId, userId, deviceIds, afterRoomId, limit }) {
  const page = (query) => (afterRoomId === null ? query : query.where('room_id', '>', afterRoomId)).orderBy('room_id', 'asc').limit(limit);
  const sources = [
    page(trx.selectFrom('private_room_members').select('room_id').where('user_id', '=', userId)),
    page(trx.selectFrom('e2ee_room_mls_members').select('room_id').where('user_id', '=', userId).where('member_state', '=', 'active')),
    page(trx.selectFrom('account_deletion_room_tasks').select('room_id').where('job_id', '=', jobId).where('state', '=', 'pending')),
    ...(deviceIds.length === 0 ? [] : [
      page(trx.selectFrom('e2ee_conversation_groups').select('room_id').where('external_join_created_by_device_id', 'in', deviceIds)),
      page(trx.selectFrom('e2ee_conversation_groups').select('room_id').where('created_by_device_id', 'in', deviceIds))
    ])
  ];
  const found = new Set();
  for (const source of sources) {
    for (const row of await source.execute()) found.add(String(row.room_id));
  }
  const roomIds = [...found].sort();
  return { roomIds: roomIds.slice(0, limit), complete: roomIds.length < limit };
}

function listRuntimeDeletionRoomIds(userId) {
  const roomIds = new Set();
  for (const [runtimeRoomId, room] of allRooms.entries()) {
    if (!room?._peers?.keys) {
      continue;
    }
    const hasUser = [...room._peers.keys()].some((peerId) => String(getPeerUser(peerId)?.id || '') === userId);
    if (!hasUser) {
      continue;
    }
    const roomId = room._isCallRoom ? String(room._conversationRoomId || '') : String(runtimeRoomId);
    if (roomId) {
      roomIds.add(roomId);
    }
  }
  for (const peer of peerConnections.values()) {
    if (String(peer?.user?.id || '') !== userId) {
      continue;
    }
    if (peer?.roomId) {
      const runtimeRoom = allRooms.get(peer.roomId);
      const roomId = runtimeRoom?._isCallRoom
        ? String(runtimeRoom._conversationRoomId || '')
        : String(peer.roomId);
      if (roomId) {
        roomIds.add(roomId);
      }
    }
  }
  return [...roomIds];
}

async function selectSuccessor(trx, { roomId, excludedUserIds }) {
  let query = trx
    .selectFrom('private_room_members as member')
    .innerJoin('user_profiles as profile', 'profile.user_id', 'member.user_id')
    .select(['member.user_id', 'member.joined_at'])
    .where('member.room_id', '=', roomId)
    .where('member.membership_lifecycle_state', '=', 'active')
    .where('profile.status', '=', 'ACTIVE')
    .where(({ exists, selectFrom }) => exists(
      selectFrom('e2ee_room_mls_members as leaf')
        .innerJoin('e2ee_devices as device', 'device.device_id', 'leaf.device_id')
        .select('leaf.device_id')
        .whereRef('leaf.room_id', '=', 'member.room_id')
        .whereRef('leaf.user_id', '=', 'member.user_id')
        .where('leaf.member_state', '=', 'active')
        .where('leaf.leaf_index', 'is not', null)
        .where('device.trust_state', '=', 'trusted')
    ))
    .where(({ not, exists, selectFrom }) => not(exists(
      selectFrom('account_deletion_jobs as deletion')
        .select('deletion.job_id')
        .whereRef('deletion.user_id', '=', 'member.user_id')
        .where('deletion.state', '=', 'pending')
    )))
    .orderBy('member.joined_at', 'asc')
    .orderBy('member.user_id', 'asc');
  if (excludedUserIds.length > 0) {
    query = query.where('member.user_id', 'not in', excludedUserIds);
  }
  const row = await query.executeTakeFirst();
  return row ? String(row.user_id) : null;
}

export async function previewAccountDeletion(userIds, queryDb = db()) {
  return withOperationProtectedTableScope({ reason: 'accountDeletionService.previewAccountDeletion', tables: ['private_room_members'], actions: ['select'] }, async () => {
    const results = [];
    const serverProfileId = await getServerProfileId();
    for (const userId of userIds) {
      const memberships = await queryDb.selectFrom('private_room_members as m').innerJoin('rooms as r', 'r.id', 'm.room_id')
        .select(['r.id', 'r.name', 'm.role']).where('m.user_id', '=', userId)
        .where('m.membership_lifecycle_state', 'in', ['active', 'pending_leave']).execute();
      const backup = await queryDb.selectFrom('e2ee_recovery_backups').select('user_id').where('user_id', '=', userId).where('server_profile_id', '=', serverProfileId).executeTakeFirst();
      const opaque = await queryDb.selectFrom('e2ee_recovery_opaque_records').select('user_id').where('user_id', '=', userId).where('server_profile_id', '=', serverProfileId).executeTakeFirst();
      const result = { userId, ownedGroupsTransferred: [], conversationsDeleted: [], removedFrom: 0, recoveryBackupDestroyed: Boolean(backup || opaque) };
      for (const room of memberships) {
        if (room.role !== 'owner') {
          result.removedFrom += 1;
          continue;
        }
        const successor = await selectSuccessor(queryDb, { roomId: room.id, excludedUserIds: userIds });
        if (successor) {
          const user = await queryDb.selectFrom('user as u').leftJoin('user_profiles as p', 'p.user_id', 'u.id')
            .select(['u.name', 'p.display_name']).where('u.id', '=', successor).executeTakeFirstOrThrow();
          result.ownedGroupsTransferred.push({ roomId: room.id, name: room.name, successorLabel: user.display_name ?? user.name });
        } else {
          result.conversationsDeleted.push({ roomId: room.id, name: room.name });
        }
      }
      results.push(result);
    }
    return { users: results };
  });
}

async function currentOwnerUserId(trx, roomId) {
  const row = await trx
    .selectFrom('private_room_members')
    .select('user_id')
    .where('room_id', '=', roomId)
    .where('role', '=', 'owner')
    .where('membership_lifecycle_state', '=', 'active')
    .executeTakeFirst();
  return row ? String(row.user_id) : null;
}

async function selectMlsSuccessor(trx, { roomId, excludedUserIds }) {
  let query = trx
    .selectFrom('e2ee_room_mls_members as member')
    .innerJoin('e2ee_devices as device', 'device.device_id', 'member.device_id')
    .innerJoin('user_profiles as profile', 'profile.user_id', 'member.user_id')
    .select(['member.user_id', 'member.added_epoch'])
    .where('member.room_id', '=', roomId)
    .where('member.member_state', '=', 'active')
    .where('device.trust_state', '=', 'trusted')
    .where('profile.status', '=', 'ACTIVE')
    .where(({ not, exists, selectFrom }) => not(exists(
      selectFrom('account_deletion_jobs as deletion')
        .select('deletion.job_id')
        .whereRef('deletion.user_id', '=', 'member.user_id')
        .where('deletion.state', '=', 'pending')
    )))
    .orderBy('member.added_epoch', 'asc')
    .orderBy('member.user_id', 'asc');
  if (excludedUserIds.length > 0) {
    query = query.where('member.user_id', 'not in', excludedUserIds);
  }
  const row = await query.executeTakeFirst();
  return row ? String(row.user_id) : null;
}

async function hasActiveMlsLeaf(trx, { roomId, userId }) {
  return Boolean(await trx
    .selectFrom('e2ee_room_mls_members')
    .select('device_id')
    .where('room_id', '=', roomId)
    .where('user_id', '=', userId)
    .where('member_state', '=', 'active')
    .executeTakeFirst());
}

async function insertTask(trx, {
  jobId,
  roomId,
  assignedUserId,
  action,
  details
}) {
  const now = timestampValue();
  await trx
    .insertInto('account_deletion_room_tasks')
    .values({
      task_id: crypto.randomUUID(),
      job_id: jobId,
      room_id: roomId,
      assigned_user_id: assignedUserId,
      action,
      state: 'pending',
      details_json: isPostgres() ? details : JSON.stringify(details),
      created_at: now,
      updated_at: now,
      completed_at: null
    })
    .onConflict((conflict) => {
      const update = conflict.columns(['job_id', 'room_id', 'action']).doUpdateSet({
        assigned_user_id: assignedUserId,
        details_json: isPostgres() ? details : JSON.stringify(details),
        updated_at: now
      });
      return update.where('account_deletion_room_tasks.state', '=', 'pending');
    })
    .execute();
}

async function readPendingOwnerTaskPlan(trx, { jobId, roomId, action }) {
  const ownerTasks = await trx
    .selectFrom('account_deletion_room_tasks')
    .selectAll()
    .where('job_id', '=', jobId)
    .where('room_id', '=', roomId)
    .where('action', 'in', ['owner_transfer', 'signed_room_purge'])
    .execute();
  const pendingTasks = ownerTasks.filter((task) => task.state === 'pending');
  if (pendingTasks.length > 1) {
    throw createCodedError('ACCOUNT_DELETION_OWNER_TASK_INVARIANT_FAILED', 'Account deletion owner task has conflicting obligations');
  }
  if (ownerTasks.some((task) => task.action === action && task.state !== 'pending')) {
    return {
      disposition: 'blocked',
      reason: {
        code: 'ACCOUNT_DELETION_OWNER_TASK_CONFLICT',
        roomId,
        taskIds: ownerTasks.map((task) => String(task.task_id)).sort()
      },
      pendingTaskId: null
    };
  }
  return { disposition: 'planned', reason: null, pendingTaskId: pendingTasks[0]?.task_id ?? null };
}

async function planPendingOwnerTask(trx, {
  jobId,
  roomId,
  assignedUserId,
  action,
  details
}) {
  const plan = await readPendingOwnerTaskPlan(trx, { jobId, roomId, action });
  if (plan.disposition === 'blocked') {
    return { disposition: plan.disposition, reason: plan.reason };
  }
  if (plan.pendingTaskId === null) {
    await insertTask(trx, { jobId, roomId, assignedUserId, action, details });
    return { disposition: 'planned', reason: null };
  }
  await trx
    .updateTable('account_deletion_room_tasks')
    .set({
      action,
      assigned_user_id: assignedUserId,
      details_json: isPostgres() ? details : JSON.stringify(details),
      updated_at: timestampValue()
    })
    .where('task_id', '=', plan.pendingTaskId)
    .where('state', '=', 'pending')
    .returning('task_id')
    .executeTakeFirstOrThrow();
  return { disposition: 'planned', reason: null };
}

async function createRoomTasks(trx, {
  jobId,
  userId,
  roomId,
  targetDeviceIds,
  deletingUserIds
}) {
  const roomRow = await trx.selectFrom('rooms').select('name').where('id', '=', roomId).executeTakeFirst();
  const roomName = roomRow ? String(roomRow.name) : roomId;
  const ownerUserId = await currentOwnerUserId(trx, roomId);
  const membership = await trx
    .selectFrom('private_room_members')
    .select(['role'])
    .where('room_id', '=', roomId)
    .where('user_id', '=', userId)
    .where('membership_lifecycle_state', 'in', ['active', 'pending_leave'])
    .executeTakeFirst();
  const successorUserId = await selectSuccessor(trx, {
    roomId,
    excludedUserIds: deletingUserIds
  });
  const mlsSuccessorUserId = await selectMlsSuccessor(trx, {
    roomId,
    excludedUserIds: deletingUserIds
  });
  const nonDeletingOwnerUserId = ownerUserId && !deletingUserIds.includes(ownerUserId) && !await hasPendingAccountDeletion(trx, ownerUserId)
    ? ownerUserId
    : null;
  if (membership?.role === 'owner' && successorUserId) {
    const plan = await planPendingOwnerTask(trx, {
      jobId,
      roomId,
      assignedUserId: userId,
      action: 'owner_transfer',
      details: { targetUserId: userId, successorUserId, roomName }
    });
    if (plan.disposition === 'blocked') {
      return plan;
    }
    await insertTask(trx, {
      jobId,
      roomId,
      assignedUserId: successorUserId,
      action: 'member_remove',
      details: {
        targetUserId: userId,
        dependsOnAction: 'owner_transfer',
        removalKind: 'private_member',
        roomName
      }
    });
  } else if (membership?.role === 'owner') {
    const plan = await planPendingOwnerTask(trx, {
      jobId,
      roomId,
      assignedUserId: userId,
      action: 'signed_room_purge',
      details: { targetUserId: userId, roomName }
    });
    if (plan.disposition === 'blocked') {
      return plan;
    }
  } else if (membership) {
    await insertTask(trx, {
      jobId,
      roomId,
      assignedUserId: nonDeletingOwnerUserId,
      action: 'member_remove',
      details: {
        targetUserId: userId,
        dependsOnAction: null,
        removalKind: 'private_member',
        roomName
      }
    });
  } else if (await hasActiveMlsLeaf(trx, { roomId, userId })) {
    await insertTask(trx, {
      jobId,
      roomId,
      assignedUserId: mlsSuccessorUserId,
      action: 'member_remove',
      details: {
        targetUserId: userId,
        dependsOnAction: null,
        removalKind: 'departed_devices',
        roomName
      }
    });
  }
  const group = await trx
    .selectFrom('e2ee_conversation_groups')
    .select('external_join_created_by_device_id')
    .where('room_id', '=', roomId)
    .executeTakeFirst();
  if (group && targetDeviceIds.includes(String(group.external_join_created_by_device_id))) {
    await insertTask(trx, {
      jobId,
      roomId,
      assignedUserId: successorUserId ?? nonDeletingOwnerUserId ?? mlsSuccessorUserId,
      action: 'external_join_handoff',
      details: {
        targetUserId: userId,
        roomName,
        previousPublisherDeviceId: String(group.external_join_created_by_device_id),
        dependsOnAction: membership?.role === 'owner' && successorUserId ? 'owner_transfer' : null
      }
    });
  }
  return { disposition: 'planned', reason: null };
}

async function hasPendingAccountDeletion(trx, userId) {
  return Boolean(await trx
    .selectFrom('account_deletion_jobs')
    .select('job_id')
    .where('user_id', '=', userId)
    .where('state', '=', 'pending')
    .executeTakeFirst());
}

async function refreshAccountDeletionTasks(trx, { jobId, userId, deviceIds, roomIds }) {
  const deletingUserIds = [userId];
  for (const roomId of roomIds) {
    const membership = await trx.selectFrom('private_room_members').select('role')
      .where('room_id', '=', roomId).where('user_id', '=', userId)
      .where('membership_lifecycle_state', 'in', ['active', 'pending_leave']).executeTakeFirst();
    if (membership?.role !== 'owner') {
      continue;
    }
    const successorUserId = await selectSuccessor(trx, { roomId, excludedUserIds: deletingUserIds });
    const plan = await readPendingOwnerTaskPlan(trx, {
      jobId, roomId, action: successorUserId ? 'owner_transfer' : 'signed_room_purge'
    });
    if (plan.disposition === 'blocked') {
      return { disposition: plan.disposition, reason: plan.reason };
    }
  }
  for (const roomId of roomIds) {
    const plan = await createRoomTasks(trx, {
      jobId,
      userId,
      roomId,
      targetDeviceIds: deviceIds,
      deletingUserIds
    });
    if (plan.disposition === 'blocked') {
      throw createCodedError('ACCOUNT_DELETION_OWNER_TASK_INVARIANT_FAILED', 'Account deletion owner task changed after preflight');
    }
  }
  const pendingTasks = roomIds.length === 0 ? [] : await trx
    .selectFrom('account_deletion_room_tasks')
    .selectAll()
    .where('job_id', '=', jobId)
    .where('state', '=', 'pending')
    .where('room_id', 'in', roomIds)
    .execute();
  for (const task of pendingTasks) {
    const roomId = String(task.room_id);
    const room = await trx.selectFrom('rooms').select('id').where('id', '=', roomId).executeTakeFirst();
    if (!room) {
      continue;
    }
    const ownerUserId = await currentOwnerUserId(trx, roomId);
    const successorUserId = await selectSuccessor(trx, { roomId, excludedUserIds: deletingUserIds });
    const mlsSuccessorUserId = await selectMlsSuccessor(trx, { roomId, excludedUserIds: deletingUserIds });
    const action = String(task.action);
    const details = parseDetails(task.details_json);
    const ownerDeleting = ownerUserId !== null && await hasPendingAccountDeletion(trx, ownerUserId);
    if (action === 'member_remove') {
      const assignedUserId = details.removalKind === 'departed_devices'
        ? mlsSuccessorUserId
        : ownerDeleting
          ? null
          : ownerUserId === userId ? successorUserId : ownerUserId;
      await insertTask(trx, {
        jobId,
        roomId,
        assignedUserId,
        action,
        details: { ...details, targetUserId: userId }
      });
    } else if (action === 'external_join_handoff') {
      const assignedUserId = ownerDeleting
        ? mlsSuccessorUserId
        : ownerUserId === userId
          ? successorUserId || mlsSuccessorUserId
          : ownerUserId || mlsSuccessorUserId;
      await insertTask(trx, {
        jobId,
        roomId,
        assignedUserId,
        action,
        details: { ...details, targetUserId: userId }
      });
    }
  }
  return { disposition: 'planned', reason: null };
}

export async function requestAccountDeletionJobs({ userIds, actorUserId }) {
  const normalizedActorUserId = requireId(actorUserId, 'actorUserId');
  const normalizedUserIds = [...new Set((Array.isArray(userIds) ? userIds : []).map((value) => requireId(value, 'userIds[]')))];
  if (normalizedUserIds.length === 0) {
    throw new TypeError('userIds must contain at least one user');
  }
  const jobIds = await withOperationProtectedTableScope({
    reason: 'account_deletion_room_task_planning',
    tables: ['private_room_members'],
    actions: ['select']
  }, () => runAuthorityWriteTransaction(async (trx) => {
    const runtimeRoomIdsByUserId = new Map(
      normalizedUserIds.map((userId) => [userId, listRuntimeDeletionRoomIds(userId)])
    );
    await assertGuardedUserDeletion({
      trx,
      userIds: normalizedUserIds,
      actorUserId: normalizedActorUserId
    });
    let usersQuery = trx
      .selectFrom('user')
      .select('id')
      .where('id', 'in', normalizedUserIds);
    if (isPostgres()) {
      usersQuery = usersQuery.forUpdate();
    }
    const users = await usersQuery.execute();
    const foundIds = new Set(users.map((row) => String(row.id)));
    const existingCompleted = await trx
      .selectFrom('account_deletion_jobs')
      .select(['job_id', 'user_id'])
      .where('user_id', 'in', normalizedUserIds)
      .execute();
    const existingByUser = new Map(existingCompleted.map((row) => [String(row.user_id), String(row.job_id)]));
    const missing = normalizedUserIds.filter((userId) => !foundIds.has(userId) && !existingByUser.has(userId));
    if (missing.length > 0) {
      const error = new Error('One or more deletion targets were not found');
      error.code = 'USER_DELETE_TARGET_NOT_FOUND';
      throw error;
    }
    const now = timestampValue();
    const mutationUserIds = normalizedUserIds.filter((userId) => !existingByUser.has(userId));
    const mutationRoomIds = [...new Set([
      ...await resolveUserAuthorityRoomIdsInTransaction(trx, { userIds: mutationUserIds }),
      ...mutationUserIds.flatMap((userId) => runtimeRoomIdsByUserId.get(userId))
    ])].sort();
    await captureRoomSecurityMutationInTransaction(trx, { roomIds: mutationRoomIds });
    stopForwardingAfterCommit(trx, { targets: mutationUserIds.map((userId) => ({ roomId: null, userId })), reason: 'account-deletion-requested' });
    const results = [];
    for (const userId of normalizedUserIds) {
      const existingJobId = existingByUser.get(userId);
      if (existingJobId) {
        results.push(existingJobId);
        continue;
      }
      const authorityRoomIds = await resolveUserAuthorityRoomIdsInTransaction(trx, { userIds: [userId] });
      await cancelHeldRoomTurnsInTransaction(trx, { roomIds: authorityRoomIds, reason: 'security_cutoff' });
      await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds: authorityRoomIds });
      const jobId = crypto.randomUUID();
      await trx
        .insertInto('account_deletion_jobs')
        .values({
          job_id: jobId,
          user_id: userId,
          requested_by_user_id: normalizedActorUserId,
          state: 'pending',
          created_at: now,
          updated_at: now,
          completed_at: null
        })
        .execute();
      await trx
        .updateTable('user_profiles')
        .set({ status: 'PENDING_DELETION', updated_at: now })
        .where('user_id', '=', userId)
        .executeTakeFirst();
      const deviceRows = await trx
        .selectFrom('e2ee_devices')
        .select('device_id')
        .where('user_id', '=', userId)
        .execute();
      const deviceIds = deviceRows.map((row) => String(row.device_id));
      const roomIds = [...new Set([
        ...await listDeletionRoomIds(trx, userId, deviceIds),
        ...runtimeRoomIdsByUserId.get(userId)
      ])].sort();
      for (const roomId of roomIds) {
        await createRoomTasks(trx, {
          jobId,
          userId,
          roomId,
          targetDeviceIds: deviceIds,
          deletingUserIds: normalizedUserIds
        });
      }
      results.push(jobId);
    }
    return results;
  }));
  for (const userId of normalizedUserIds) {
    closeUserSockets(userId, { code: 4403, reason: 'Account deletion cleanup required' });
  }
  requestAccountDeletionReconciliation();
  return await Promise.all(jobIds.map((jobId) => loadJobDto(db(), jobId)));
}

export async function getAccountDeletionJob(jobId) {
  return await loadJobDto(db(), requireId(jobId, 'jobId'));
}

export async function overrideAccountDeletionRoom({
  jobId,
  roomId,
  confirmationRoomId,
  actorUserId
}) {
  const normalizedJobId = requireId(jobId, 'jobId');
  const normalizedRoomId = requireId(roomId, 'roomId');
  if (requireId(confirmationRoomId, 'confirmationRoomId') !== normalizedRoomId) {
    const error = new Error('confirmationRoomId must exactly match roomId');
    error.code = 'ACCOUNT_DELETION_OVERRIDE_CONFIRMATION_MISMATCH';
    throw error;
  }
  const task = await db()
    .selectFrom('account_deletion_room_tasks as task')
    .innerJoin('account_deletion_jobs as job', 'job.job_id', 'task.job_id')
    .select(['task.task_id'])
    .where('task.job_id', '=', normalizedJobId)
    .where('task.room_id', '=', normalizedRoomId)
    .where('task.state', '=', 'pending')
    .where('job.state', '=', 'pending')
    .executeTakeFirst();
  if (!task) {
    const error = new Error('Deletion job has no pending work for this room');
    error.code = 'ACCOUNT_DELETION_OVERRIDE_TASK_NOT_FOUND';
    throw error;
  }
  const targetSockets = [...peerConnections.values()]
    .filter((peer) => peer?.roomId === normalizedRoomId && peer.socket?.readyState === 1)
    .map((peer) => peer.socket);
  const result = await overridePrivateRoomPurge({
    roomId: normalizedRoomId,
    actorUserId: requireId(actorUserId, 'actorUserId'),
    deletionJobId: normalizedJobId
  });
  const detached = detachPurgedRoomRuntime(normalizedRoomId);
  await closePurgedRoomRuntime(detached);
  const notification = { event: 'roomDeleted', data: { roomId: normalizedRoomId } };
  await Promise.all(targetSockets.map((socket) => sendSocketMessage(socket, notification)));
  await broadcastRoomsChanged({});
  const affectedJobs = await db()
    .selectFrom('account_deletion_room_tasks')
    .select('job_id')
    .distinct()
    .where('room_id', '=', normalizedRoomId)
    .execute();
  requestAccountDeletionReconciliation();
  return {
    roomId: normalizedRoomId,
    roomName: result.roomName,
    affectedDeletionJobIds: affectedJobs.map((row) => String(row.job_id))
  };
}

export async function listAccountDeletionTasks(userId) {
  const normalizedUserId = requireId(userId, 'userId');
  const rows = await db()
    .selectFrom('account_deletion_room_tasks as task')
    .innerJoin('account_deletion_jobs as job', 'job.job_id', 'task.job_id')
    .selectAll('task')
    .select('job.user_id as target_user_id')
    .where('task.state', '=', 'pending')
    .where((eb) => eb.or([
      eb('task.assigned_user_id', '=', normalizedUserId),
      eb('job.user_id', '=', normalizedUserId)
    ]))
    .orderBy('task.created_at', 'asc')
    .execute();
  const mapped = rows.map((row) => ({
    task: mapTask(row),
    targetUserId: String(row.target_user_id)
  }));
  const leafTargetUserIds = [...new Set(mapped
    .filter(({ task }) => task.action === 'member_remove' && task.details.removalKind === 'departed_devices')
    .map(({ targetUserId }) => targetUserId))];
  const trustedTargets = leafTargetUserIds.length === 0
    ? []
    : await db()
      .selectFrom('e2ee_devices')
      .select('user_id')
      .distinct()
      .where('user_id', 'in', leafTargetUserIds)
      .where('trust_state', '=', 'trusted')
      .execute();
  const blockedTargetUserIds = new Set(trustedTargets.map((row) => String(row.user_id)));
  return Object.freeze(mapped
    .filter(({ task, targetUserId }) => {
      if (task.action !== 'member_remove') {
        return true;
      }
      if (task.details.removalKind !== 'departed_devices') {
        return true;
      }
      return !blockedTargetUserIds.has(targetUserId);
    })
    .map(({ task }) => task));
}

async function taskIsComplete(trx, task, targetUserId, targetDeviceIds) {
  const roomId = String(task.room_id);
  const action = String(task.action);
  if (action === 'owner_transfer') {
    return await currentOwnerUserId(trx, roomId) !== targetUserId;
  }
  if (action === 'member_remove') {
    const member = await trx
      .selectFrom('private_room_members')
      .select('user_id')
      .where('room_id', '=', roomId)
      .where('user_id', '=', targetUserId)
      .executeTakeFirst();
    const leaf = await trx
      .selectFrom('e2ee_room_mls_members')
      .select('device_id')
      .where('room_id', '=', roomId)
      .where('user_id', '=', targetUserId)
      .where('member_state', '=', 'active')
      .executeTakeFirst();
    return !member && !leaf;
  }
  if (action === 'external_join_handoff') {
    const group = await trx
      .selectFrom('e2ee_conversation_groups')
      .select('external_join_created_by_device_id')
      .where('room_id', '=', roomId)
      .executeTakeFirst();
    return !group || !targetDeviceIds.includes(String(group.external_join_created_by_device_id));
  }
  if (action === 'signed_room_purge') {
    return !await trx.selectFrom('rooms').select('id').where('id', '=', roomId).executeTakeFirst();
  }
  throw new Error(`Unknown account deletion task action: ${action}`);
}

async function assertFinalizationReady(trx, { userId, deviceIds }) {
  const member = await trx.selectFrom('private_room_members').select('room_id')
    .where('user_id', '=', userId).executeTakeFirst();
  const leaf = await trx.selectFrom('e2ee_room_mls_members').select('room_id')
    .where('user_id', '=', userId).where('member_state', '=', 'active').executeTakeFirst();
  const owner = await trx.selectFrom('private_room_members').select('room_id')
    .where('user_id', '=', userId).where('role', '=', 'owner').executeTakeFirst();
  const publisher = deviceIds.length === 0 ? null : await trx
    .selectFrom('e2ee_conversation_groups').select('room_id')
    .where('external_join_created_by_device_id', 'in', deviceIds).executeTakeFirst();
  if (member || leaf || owner || publisher) {
    return false;
  }
  const missingAuthority = deviceIds.length === 0 ? null : await trx
    .selectFrom('e2ee_devices as device')
    .leftJoin('e2ee_device_authority_records as authority', 'authority.device_id', 'device.device_id')
    .select('device.device_id')
    .where('device.user_id', '=', userId)
    .where('authority.device_id', 'is', null)
    .executeTakeFirst();
  return !missingAuthority;
}

async function purgeGenesisOrphanedDebrisRooms(jobId) {
  const job = await db()
    .selectFrom('account_deletion_jobs')
    .select(['user_id', 'requested_by_user_id'])
    .where('job_id', '=', jobId)
    .where('state', '=', 'pending')
    .executeTakeFirst();
  if (!job) {
    return 0;
  }
  const deviceRows = await db()
    .selectFrom('e2ee_devices')
    .select('device_id')
    .where('user_id', '=', String(job.user_id))
    .execute();
  const deviceIds = deviceRows.map((row) => String(row.device_id));
  if (deviceIds.length === 0) {
    return 0;
  }
  const debrisRows = await withOperationProtectedTableScope({
    reason: 'account_deletion_genesis_orphan_debris_scan',
    tables: ['private_room_members'],
    actions: ['select']
  }, () => db()
    .selectFrom('e2ee_conversation_groups as conversation_group')
    .innerJoin('rooms as room', 'room.id', 'conversation_group.room_id')
    .select('conversation_group.room_id')
    .where('conversation_group.created_by_device_id', 'in', deviceIds)
    .where('room.is_private', '=', true)
    .where(({ not, exists, selectFrom }) => not(exists(
      selectFrom('e2ee_room_mls_members as leaf')
        .select('leaf.device_id')
        .whereRef('leaf.room_id', '=', 'conversation_group.room_id')
        .where('leaf.member_state', '=', 'active')
    )))
    .where(({ not, exists, selectFrom }) => not(exists(
      selectFrom('private_room_members as member')
        .select('member.user_id')
        .whereRef('member.room_id', '=', 'conversation_group.room_id')
    )))
    .execute());
  if (debrisRows.length === 0) {
    return 0;
  }
  const requesterRow = await db()
    .selectFrom('user')
    .select('id')
    .where('id', '=', String(job.requested_by_user_id))
    .executeTakeFirst();
  const auditActorUserId = requesterRow ? String(job.requested_by_user_id) : String(job.user_id);
  for (const row of debrisRows) {
    const roomId = String(row.room_id);
    await overridePrivateRoomPurge({
      roomId,
      actorUserId: auditActorUserId,
      deletionJobId: jobId
    });
    const detached = detachPurgedRoomRuntime(roomId);
    await closePurgedRoomRuntime(detached);
  }
  await broadcastRoomsChanged({});
  return debrisRows.length;
}

async function listUnmarkedLeafRemovalRoomIds(trx, { jobId, userId, pageRoomIds }) {
  if (pageRoomIds.length === 0) {
    return [];
  }
  const leafTasks = await trx
    .selectFrom('account_deletion_room_tasks')
    .select(['room_id', 'details_json'])
    .where('job_id', '=', jobId)
    .where('state', '=', 'pending')
    .where('action', '=', 'member_remove')
    .where('room_id', 'in', pageRoomIds)
    .execute();
  const roomIds = [...new Set(leafTasks
    .filter((task) => parseDetails(task.details_json).removalKind === 'departed_devices')
    .map((task) => String(task.room_id)))].sort();
  if (roomIds.length === 0) {
    return [];
  }
  const rows = await trx
    .selectFrom('e2ee_room_mls_members as leaf')
    .innerJoin('e2ee_conversation_groups as conversation_group', (join) => join
      .onRef('conversation_group.room_id', '=', 'leaf.room_id')
      .onRef('conversation_group.mls_group_id', '=', 'leaf.mls_group_id'))
    .select('leaf.room_id')
    .distinct()
    .where('leaf.room_id', 'in', roomIds)
    .where('leaf.user_id', '=', userId)
    .where('leaf.member_state', '=', 'active')
    .where('leaf.removal_required_reason', 'is', null)
    .execute();
  return rows.map((row) => String(row.room_id)).sort();
}

export async function reconcileAccountDeletionJob(jobId) {
  const normalizedJobId = requireId(jobId, 'jobId');
  await purgeGenesisOrphanedDebrisRooms(normalizedJobId);
  const state = await withOperationProtectedTableScope({
    reason: 'account_deletion_room_task_reconciliation',
    tables: ['private_room_members'],
    actions: ['select']
  }, () => runAuthorityWriteTransaction(async (trx) => {
    let jobQuery = trx
      .selectFrom('account_deletion_jobs')
      .selectAll()
      .where('job_id', '=', normalizedJobId);
    if (isPostgres()) {
      jobQuery = jobQuery.forUpdate();
    }
    const job = await jobQuery.executeTakeFirstOrThrow();
    if (String(job.state) === 'completed') {
      return { disposition: 'completed', reason: null, roomsRemaining: false, finalizedUserId: null };
    }
    const userId = String(job.user_id);
    const deviceRows = await trx.selectFrom('e2ee_devices').select('device_id').where('user_id', '=', userId).execute();
    const deviceIds = deviceRows.map((row) => String(row.device_id));
    const page = await listDeletionRoomPage(trx, {
      jobId: normalizedJobId,
      userId,
      deviceIds,
      afterRoomId: job.reconcile_room_cursor === null ? null : String(job.reconcile_room_cursor),
      limit: ACCOUNT_DELETION_ROOM_BUDGET
    });
    const plan = await refreshAccountDeletionTasks(trx, {
      jobId: normalizedJobId,
      userId,
      deviceIds,
      roomIds: page.roomIds
    });
    if (plan.disposition === 'blocked') {
      return { disposition: plan.disposition, reason: plan.reason, roomsRemaining: false, finalizedUserId: null };
    }
    const tasks = page.roomIds.length === 0 ? [] : await trx.selectFrom('account_deletion_room_tasks').selectAll()
      .where('job_id', '=', normalizedJobId).where('state', '=', 'pending').where('room_id', 'in', page.roomIds).execute();
    for (const task of tasks) {
      if (await taskIsComplete(trx, task, userId, deviceIds)) {
        const now = timestampValue();
        await trx.updateTable('account_deletion_room_tasks')
          .set({ state: 'completed', completed_at: now, updated_at: now })
          .where('task_id', '=', task.task_id).execute();
      }
    }
    const targetAuthorityTask = await trx
      .selectFrom('account_deletion_room_tasks')
      .select('task_id')
      .where('job_id', '=', normalizedJobId)
      .where('state', '=', 'pending')
      .where('assigned_user_id', '=', userId)
      .where('action', 'in', ['owner_transfer', 'signed_room_purge'])
      .executeTakeFirst();
    const remainingOwner = await trx
      .selectFrom('private_room_members')
      .select('room_id')
      .where('user_id', '=', userId)
      .where('role', '=', 'owner')
      .executeTakeFirst();
    const cleanupAuthorityReleased = !targetAuthorityTask && !remainingOwner;
    const trustedDevice = cleanupAuthorityReleased && await trx.selectFrom('e2ee_devices').select('device_id')
      .where('user_id', '=', userId).where('trust_state', '=', 'trusted').executeTakeFirst();
    if (trustedDevice) {
      const roomIds = await resolveUserAuthorityRoomIdsInTransaction(trx, { userIds: [userId] });
      await captureRoomSecurityMutationInTransaction(trx, { roomIds });
      await cancelHeldRoomTurnsInTransaction(trx, { roomIds, reason: 'security_cutoff' });
      await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds });
      stopForwardingAfterCommit(trx, { targets: [{ roomId: null, userId }], reason: 'account-deletion-requested' });
      const trustedDevices = await trx.selectFrom('e2ee_devices').select('device_id')
        .where('user_id', '=', userId).where('trust_state', '=', 'trusted').orderBy('device_id').execute();
      for (const device of trustedDevices) {
        await recordDeviceTrustEpochChange(trx, {
          userId,
          deviceId: String(device.device_id),
          requestedTrustState: 'revoked',
          expectedTrustStates: ['trusted'],
          operationId: normalizedJobId,
          reason: 'account-deletion-requested'
        });
      }
      await settleHistoryTransfersForUntrustedDevicesInTransaction(trx, { deviceIds });
    }
    if (cleanupAuthorityReleased) {
      const unmarkedLeafRoomIds = await listUnmarkedLeafRemovalRoomIds(trx, { jobId: normalizedJobId, userId, pageRoomIds: page.roomIds });
      await captureRoomSecurityMutationInTransaction(trx, { roomIds: unmarkedLeafRoomIds });
      for (const roomId of unmarkedLeafRoomIds) {
        await markRoomLeavesForRemovalInTransaction(trx, { roomId, userIds: [userId] });
      }
    }
    await trx.updateTable('account_deletion_jobs')
      .set({ reconcile_room_cursor: page.complete ? null : page.roomIds.at(-1) })
      .where('job_id', '=', normalizedJobId)
      .execute();
    const pending = await trx.selectFrom('account_deletion_room_tasks').select('task_id')
      .where('job_id', '=', normalizedJobId).where('state', '=', 'pending').executeTakeFirst();
    const ready = page.complete && !pending && await assertFinalizationReady(trx, { userId, deviceIds });
    if (ready) {
      await purgeAccountDeletionUserInTransaction(trx, {
        jobId: normalizedJobId, userId, actorUserId: String(job.requested_by_user_id)
      });
      const now = timestampValue();
      await trx.updateTable('account_deletion_jobs')
        .set({ state: 'completed', completed_at: now, updated_at: now })
        .where('job_id', '=', normalizedJobId).where('state', '=', 'pending')
        .returning('job_id').executeTakeFirstOrThrow();
      return { disposition: 'completed', reason: null, roomsRemaining: false, finalizedUserId: userId };
    }
    const assignees = await trx
      .selectFrom('account_deletion_room_tasks')
      .select('assigned_user_id')
      .distinct()
      .where('job_id', '=', normalizedJobId)
      .where('state', '=', 'pending')
      .where('assigned_user_id', 'is not', null)
      .execute();
    return {
      disposition: 'pending',
      reason: null,
      roomsRemaining: !page.complete,
      userId,
      assignedUserIds: assignees.map((row) => String(row.assigned_user_id)),
      finalizedUserId: null
    };
  }));
  if (state.finalizedUserId) {
    closeUserSockets(state.finalizedUserId, { code: 4403, reason: 'Account no longer exists' });
  }
  if (state.disposition === 'pending') {
    for (const userId of new Set([state.userId, ...state.assignedUserIds])) {
      const tasks = await listAccountDeletionTasks(userId);
      await broadcastE2eeEventToUser({
        userId,
        event: 'accountDeletionTasks',
        data: { tasks }
      });
    }
  }
  return { disposition: state.disposition, job: await loadJobDto(db(), normalizedJobId), reason: state.reason, roomsRemaining: state.roomsRemaining };
}

export const ACCOUNT_DELETION_RECONCILIATION_BATCH_SIZE = 25;

export function createPendingAccountDeletionReconciler({ batchSize }) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new Error('Pending account deletion reconciliation requires a positive batch size');
  }
  let cursor = null;
  async function runPass() {
    let query = db().selectFrom('account_deletion_jobs').select(['job_id', 'user_id', 'created_at'])
      .where('state', '=', 'pending');
    if (cursor !== null) {
      const after = cursor;
      query = query.where((eb) => eb.or([
        eb('created_at', '>', after.createdAt),
        eb.and([eb('created_at', '=', after.createdAt), eb('job_id', '>', after.jobId)])
      ]));
    }
    const rows = await query.orderBy('created_at', 'asc').orderBy('job_id', 'asc').limit(batchSize).execute();
    const hasMore = rows.length === batchSize;
    cursor = hasMore ? { createdAt: rows.at(-1).created_at, jobId: String(rows.at(-1).job_id) } : null;
    const failures = [];
    const blockedJobs = [];
    let completedCount = 0;
    let roomsRemaining = false;
    for (const row of rows) {
      try {
        const result = await reconcileAccountDeletionJob(String(row.job_id));
        roomsRemaining ||= result.roomsRemaining;
        if (result.disposition === 'completed') {
          completedCount += 1;
        } else if (result.disposition === 'blocked') {
          const blockedJob = { jobId: result.job.jobId, reason: result.reason };
          blockedJobs.push(blockedJob);
          logger.debug('Account deletion job blocked', blockedJob);
        }
      } catch (error) {
        failures.push(Object.assign(new Error(`Account deletion job ${row.job_id} reconciliation failed`, { cause: error }), {
          code: 'ACCOUNT_DELETION_RECONCILIATION_FAILED', jobId: String(row.job_id)
        }));
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, 'Pending account deletion reconciliation failed');
    }
    return { checkedCount: rows.length, completedCount, blockedJobs, hasMore: hasMore || roomsRemaining };
  }
  return Object.freeze({ runPass });
}

export function requestAccountDeletionReconciliation() {
  return wakePeriodicSweep('pendingAccountDeletion');
}

const CLEANUP_EVENT_ACTIONS = Object.freeze(new Map([
  ['e2eeGetRoomConversationMlsState', null],
  ['e2eeGetEncryptedRoomCatchUpPage', null],
  ['e2eeGetRoomOwnerAuthority', null],
  ['e2eeSendEncryptedRoomProtocolControlEvent', 'owner_transfer'],
  ['preparePrivateRoomPurge', 'signed_room_purge'],
  ['confirmPrivateRoomPurge', 'signed_room_purge']
]));

const CLEANUP_BOOTSTRAP_EVENTS = Object.freeze(new Set([
  'e2eeGetDeviceState',
  'e2eeGetDeviceLinkDecision',
  'e2eeListDevices',
  'e2eeListRootDelegationCertificates',
  'e2eeFetchRootEscrowBlob',
  'listAccountDeletionTasks',
  'ping'
]));

async function requirePendingCleanupTask(database, { userId, roomId, action }) {
  let query = database
    .selectFrom('account_deletion_room_tasks as task')
    .innerJoin('account_deletion_jobs as job', 'job.job_id', 'task.job_id')
    .select('task.task_id')
    .where('job.user_id', '=', userId)
    .where('job.state', '=', 'pending')
    .where('task.room_id', '=', roomId)
    .where('task.assigned_user_id', '=', userId)
    .where('task.state', '=', 'pending');
  if (action) query = query.where('task.action', '=', action);
  if (!await query.executeTakeFirst()) {
    throw createCodedError('ACCOUNT_DELETION_CLEANUP_TASK_SCOPE_DENIED', 'Account deletion cleanup operation is outside the assigned task scope');
  }
}

function cleanupAuthorityAction(intentKind, target) {
  if (intentKind === 'room_protocol_control' && target.eventKind === 'owner_role_transition') return 'owner_transfer';
  throw createCodedError('ACCOUNT_DELETION_CLEANUP_OPERATION_DENIED', 'Account deletion cleanup only permits the required owner transition');
}

export async function assertCleanupSocketMessageAllowed({ userId, socket, message }) {
  const event = typeof message?.event === 'string' ? message.event : '';
  if (CLEANUP_BOOTSTRAP_EVENTS.has(event)) return;
  const normalizedUserId = requireId(userId, 'userId');
  if (!socket?.id || peerConnections.get(socket.id)?.socket !== socket
      || getPeerUser(socket.id)?.id !== normalizedUserId || !isSocketOpen(socket)) {
    throw createCodedError('ACCOUNT_DELETION_CLEANUP_TASK_SCOPE_DENIED', 'Account deletion cleanup requires its authenticated connection');
  }
  if (Object.hasOwn(AUTHORITY_TRANSITION_REQUEST_FIELDS, event)) {
    const data = assertAuthorityTransitionRequest(event, message.data);
    await runAuthorityWriteTransaction(async trx => {
      let scope;
      if (event === 'e2eeAcquireAuthorityTransition') {
        if (socket.e2eeDeviceId && (socket.e2eeUserId !== normalizedUserId || socket.e2eeDeviceId !== data.requesterDeviceId)) {
          throw createCodedError('ACCOUNT_DELETION_CLEANUP_TASK_SCOPE_DENIED', 'Account deletion cleanup device does not own this connection');
        }
        scope = data;
      } else {
        scope = await readOwnedAuthorityTransitionScopeInTransaction(trx, { userId: normalizedUserId, socket, data });
        if (event === 'e2eeGetAuthorityTransition' || event === 'e2eeCancelAuthorityTransition') return;
      }
      await requirePendingCleanupTask(trx, {
        userId: normalizedUserId,
        roomId: scope.roomId,
        action: cleanupAuthorityAction(scope.intentKind, scope.target)
      });
    });
    return;
  }
  if (!CLEANUP_EVENT_ACTIONS.has(event)) {
    throw createCodedError('ACCOUNT_DELETION_CLEANUP_OPERATION_DENIED', 'Account deletion cleanup mode does not allow this operation');
  }
  if (event === 'e2eeSendEncryptedRoomProtocolControlEvent' && message?.data?.eventKind !== 'owner_role_transition') {
    throw createCodedError('ACCOUNT_DELETION_CLEANUP_OPERATION_DENIED', 'Account deletion cleanup only permits the required owner transition');
  }
  await requirePendingCleanupTask(db(), {
    userId: normalizedUserId,
    roomId: requireId(message?.data?.roomId, 'cleanup message roomId'),
    action: CLEANUP_EVENT_ACTIONS.get(event)
  });
}

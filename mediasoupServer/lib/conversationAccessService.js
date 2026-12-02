import { CONVERSATION_ACCESS_DENIED_CODE } from '../../shared/e2eeDeliveryContract.mjs';
import { SocketClientError } from './SocketClientError.js';
import { createHash } from 'node:crypto';
import { normalizeDate } from './serverDateTime.js';
import { parseUuidId, parseBetterAuthId, isUuidId, parseCallRoomId } from '../../shared/idFamilyContract.mjs';
import { db, withOperationProtectedTableScope } from './kyselyDb.js';
import { createPermissionChecker } from './rbac.js';
import { assertAuthorityWriteTransaction } from './e2eeDelivery/transactionInfra.js';
import { ACTIVE_USER_PROFILE_STATUS, isActiveUserProfileStatus } from './userProfileStatus.js';

const ACTION_PERMISSIONS = Object.freeze({
  view: 'room.view',
  list: 'room.view',
  read: 'room.view',
  join: 'room.join',
  produce: 'room.produce',
  moderate_media: 'room.moderate',
  delete_room: 'room.delete',
  history: 'room.view',
  unread: 'room.view',
  mark_read: 'room.view',
  delivered: 'room.view',
  send: 'chat.message.send',
  react: 'chat.message.send',
  edit_own: 'chat.message.edit_own',
  delete_own: 'chat.message.delete_own',
  moderate: 'chat.message.moderate',
  manage: 'room.update',
  manage_private_members: 'room.private_members.manage',
  invite: 'room.invite',
  kick: 'room.kick',
  delete: 'room.delete',
  upload: 'file.upload',
  download: 'file.download',
  file_moderate: 'file.moderate',
  media: 'room.view',
  call: 'room.view'
});

function getQueryDb(options = {}) {
  if (options.trx !== undefined && options.trx !== null) {
    return options.trx;
  }
  if (options.db !== undefined && options.db !== null) {
    return options.db;
  }
  return db();
}

function normalizeUserId(userId) {
  return parseBetterAuthId(userId, 'conversation access userId');
}

function normalizeRoomId(roomId) {
  return parseUuidId(roomId, 'conversation access roomId');
}

function normalizeAction(action) {
  const normalizedAction = String(action || 'view').trim();
  if (!Object.prototype.hasOwnProperty.call(ACTION_PERMISSIONS, normalizedAction)) {
    throw new TypeError(`conversation access received unsupported action: ${normalizedAction}`);
  }
  return normalizedAction;
}

function buildEvaluation({ allowed, reason, userId, action, surface, policy }) {
  return {
    allowed,
    reason,
    userId,
    action,
    surface,
    policy
  };
}

function createAccessDeniedError(evaluation) {
  const err = new SocketClientError(CONVERSATION_ACCESS_DENIED_CODE, `Conversation access denied: ${evaluation.reason}`);
  err.access = evaluation;
  err.reason = evaluation.reason;
  return err;
}

async function hasPrivateRoomMembership(queryDb, { roomId, userId }) {
  const membership = await withOperationProtectedTableScope({
    reason: 'conversationAccessService.hasPrivateRoomMembership',
    tables: ['private_room_members'],
    actions: ['select']
  }, () => queryDb
    .selectFrom('private_room_members')
    .select(['role', 'membership_generation', 'membership_event_id', 'membership_lifecycle_state'])
    .where('room_id', '=', roomId)
    .where('user_id', '=', userId)
    .where('membership_lifecycle_state', '=', 'active')
    .executeTakeFirst());

  return membership || null;
}

async function hasRoomScopedRole(queryDb, { roomId, userId, excludedRoleScopeId = null }) {
  let query = queryDb
    .selectFrom('user_role_scopes')
    .select(['id'])
    .where('room_id', '=', roomId)
    .where('user_id', '=', userId);
  if (excludedRoleScopeId !== null) {
    query = query.where('id', '!=', excludedRoleScopeId);
  }
  const roleScope = await query.executeTakeFirst();

  return Boolean(roleScope);
}

async function hasRoomRemoval(queryDb, { roomId, userId }) {
  const removal = await queryDb.selectFrom('room_member_removals').select('user_id')
    .where('room_id', '=', roomId).where('user_id', '=', userId).executeTakeFirst();
  return removal !== undefined;
}

export async function evaluateRetainedRoomHistoryAccess({ userId, roomId, eventCreatedAt, queryDb }) {
  const access = await evaluateRoomAccess({ userId, roomId, action: 'history', surface: 'retained_room_history', queryDb });
  if (access.allowed || access.reason !== 'room_member_removed') return access;
  const removal = await queryDb.selectFrom('room_member_removals').select('removed_at')
    .where('room_id', '=', roomId).where('user_id', '=', userId).executeTakeFirst();
  const retained = removal !== undefined && normalizeDate(eventCreatedAt, 'history event created_at').getTime() <= normalizeDate(removal.removed_at, 'room removal removed_at').getTime();
  return { ...access, allowed: retained, reason: retained ? 'retained_history' : access.reason };
}

export function removedRoomHistoryEndEventId({ historyBoundaryState, historyEndEventId, roomType }) {
  if (roomType !== 'text' || historyBoundaryState !== 'recorded' || historyEndEventId === null) return null;
  return Number(historyEndEventId);
}

async function recordedRemovalHistoryEnd(queryDb, { roomId, userId }) {
  const removal = await queryDb.selectFrom('room_member_removals as removal').innerJoin('rooms as room', 'room.id', 'removal.room_id')
    .select(['removal.history_boundary_state', 'removal.history_end_event_id', 'room.room_type'])
    .where('removal.room_id', '=', roomId).where('removal.user_id', '=', userId).executeTakeFirstOrThrow();
  return removedRoomHistoryEndEventId({ historyBoundaryState: removal.history_boundary_state, historyEndEventId: removal.history_end_event_id, roomType: removal.room_type });
}

export async function evaluateRoomMailboxReadAccess({ userId, roomId, action, surface, queryDb }) {
  if (action !== 'history' && action !== 'download') throw new TypeError('Room mailbox reads require history or download action');
  const access = await evaluateRoomAccess({ userId, roomId, action, surface, queryDb });
  if (access.allowed || access.reason !== 'room_member_removed') return { ...access, retainedHistoryEndEventId: null };
  const end = await recordedRemovalHistoryEnd(queryDb, { roomId, userId });
  return end === null ? { ...access, retainedHistoryEndEventId: null }
    : { ...access, allowed: true, reason: 'retained_history', retainedHistoryEndEventId: end };
}

export async function requireRoomMailboxReadAccess(args) {
  const evaluation = await evaluateRoomMailboxReadAccess(args);
  if (!evaluation.allowed) throw createAccessDeniedError(evaluation);
  return evaluation;
}

export function applyRoomMailboxReadWindow(query, access, eventIdColumn) {
  return access.reason === 'retained_history'
    ? query.where(eventIdColumn, '<=', access.retainedHistoryEndEventId) : query;
}

export async function readRoomMailboxTarget({ query, access, eventIdColumn }) {
  const target = await applyRoomMailboxReadWindow(query, access, eventIdColumn).executeTakeFirst();
  if (target === undefined && access.reason === 'retained_history') {
    throw createAccessDeniedError({ ...access, allowed: false, reason: 'room_member_removed' });
  }
  return target;
}

export async function evaluateRoomHistoryTransferAccess({ userId, roomId, transferKind, action, surface, queryDb }) {
  const access = await evaluateRoomAccess({ userId, roomId, action, surface, queryDb });
  if (access.allowed || transferKind !== 'linked_device' || access.reason !== 'room_member_removed') return { ...access, retainedHistoryEndEventId: null };
  const end = await recordedRemovalHistoryEnd(queryDb, { roomId, userId });
  return end === null ? { ...access, retainedHistoryEndEventId: null } : { ...access, allowed: true, reason: 'retained_history', retainedHistoryEndEventId: end };
}

export async function requireRoomHistoryTransferAccess(args) {
  const evaluation = await evaluateRoomHistoryTransferAccess(args);
  if (!evaluation.allowed) throw createAccessDeniedError(evaluation);
  return evaluation;
}

function roomActionPermissions(action) {
  return [...new Set(['room.view', ACTION_PERMISSIONS[action]])];
}

async function requireRoomActionPermission({ checker, userId, action, roomId, excludedRoleScopeId = null }) {
  for (const permissionName of roomActionPermissions(action)) {
    if (!await checker.can(userId, permissionName, roomId, { excludedRoleScopeId })) return false;
  }
  return true;
}

async function evaluateRoomAccessAgainstState({
  userId,
  roomId,
  action = 'view',
  surface = 'room',
  trx = null,
  queryDb = null,
  excludedRoleScopeId = null,
  membershipSuppliedByAdmission = false
} = {}, projection = null) {
  const normalizedUserId = normalizeUserId(userId);
  const normalizedRoomId = normalizeRoomId(roomId);
  const normalizedAction = normalizeAction(action);
  const accessDb = queryDb || getQueryDb({ trx });
  if (excludedRoleScopeId !== null && !trx && !queryDb) {
    throw new Error('evaluateRoomAccess excludedRoleScopeId requires a caller-owned query handle');
  }
  const checker = projection?.checker || (trx || queryDb
    ? createPermissionChecker({ cacheMode: 'isolated', queryDb: accessDb })
    : createPermissionChecker({ cacheMode: 'shared' }));
  const room = projection ? projection.room : await accessDb
    .selectFrom('rooms')
    .select(['id', 'status', 'room_type', 'is_private', 'encryption_mode', 'required_role_id'])
    .where('id', '=', normalizedRoomId)
    .executeTakeFirst();
  const userProfile = projection ? projection.profile : await accessDb
    .selectFrom('user_profiles')
    .select(['status'])
    .where('user_id', '=', normalizedUserId)
    .executeTakeFirst();

  const requiredRoleId = room?.required_role_id == null ? null : String(room.required_role_id);
  const policy = {
    roomId: normalizedRoomId,
    roomType: room?.room_type == null ? null : String(room.room_type),
    roomStatus: room?.status == null ? null : String(room.status),
    userStatus: userProfile?.status == null ? null : String(userProfile.status),
    roomIsPrivate: room?.is_private === true || room?.is_private === 1,
    encryptionMode: room?.encryption_mode == null ? null : String(room.encryption_mode),
    requiredRoleId
  };

  if (!room) {
    return buildEvaluation({
      allowed: false,
      reason: 'room_not_found',
      userId: normalizedUserId,
      action: normalizedAction,
      surface,
      policy
    });
  }

  const removedFromRoom = projection ? projection.removedFromRoom : await hasRoomRemoval(accessDb, { roomId: normalizedRoomId, userId: normalizedUserId });
  if (removedFromRoom) {
    return buildEvaluation({ allowed: false, reason: 'room_member_removed', userId: normalizedUserId, action: normalizedAction, surface, policy });
  }

  if (!isActiveUserProfileStatus(policy.userStatus)) {
    return buildEvaluation({
      allowed: false,
      reason: 'user_profile_not_active',
      userId: normalizedUserId,
      action: normalizedAction,
      surface,
      policy
    });
  }

  if (room.status !== 'ENABLED') {
    return buildEvaluation({
      allowed: false,
      reason: 'room_disabled',
      userId: normalizedUserId,
      action: normalizedAction,
      surface,
      policy
    });
  }

  const roomType = String(room.room_type || '');
  if (roomType === 'forum' && String(room.encryption_mode) !== 'plaintext_forum') {
    return buildEvaluation({
      allowed: false,
      reason: 'invalid_forum_room_encryption_mode',
      userId: normalizedUserId,
      action: normalizedAction,
      surface,
      policy
    });
  }
  if (roomType === 'text' && String(room.encryption_mode) !== 'mls_v2') {
    return buildEvaluation({
      allowed: false,
      reason: 'invalid_room_conversation_encryption_mode',
      userId: normalizedUserId,
      action: normalizedAction,
      surface,
      policy
    });
  }
  if (roomType === 'voice' && String(room.encryption_mode) !== 'media_mls_v1') {
    return buildEvaluation({
      allowed: false,
      reason: 'invalid_voice_room_encryption_mode',
      userId: normalizedUserId,
      action: normalizedAction,
      surface,
      policy
    });
  }

  if (policy.roomIsPrivate && membershipSuppliedByAdmission) {
    policy.authority = 'private_room_admission_rbac';
    policy.memberRole = 'member';
  } else if (policy.roomIsPrivate) {
    const membership = projection ? projection.membership : await hasPrivateRoomMembership(accessDb, {
      roomId: normalizedRoomId,
      userId: normalizedUserId
    });
    if (!membership) {
      return buildEvaluation({
        allowed: false,
        reason: 'private_room_membership_required',
        userId: normalizedUserId,
        action: normalizedAction,
        surface,
        policy: {
          ...policy,
          authority: 'private_room_members_rbac',
          memberRole: null
        }
      });
    }
    policy.authority = 'private_room_members_rbac';
    policy.memberRole = membership?.role == null ? null : String(membership.role);
    policy.membershipGeneration = Number(membership.membership_generation);
    policy.membershipEventId = Number(membership.membership_event_id);
    policy.membershipLifecycleState = String(membership.membership_lifecycle_state);
  }

  if (normalizedAction === 'manage_private_members') {
    const isOwner = policy.roomIsPrivate === true && policy.memberRole === 'owner';
    const viewAllowed = isOwner && await requireRoomActionPermission({ checker, userId: normalizedUserId, roomId: normalizedRoomId, action: 'view', excludedRoleScopeId });
    return buildEvaluation({
      allowed: viewAllowed,
      reason: isOwner
        ? (viewAllowed ? 'allowed' : 'rbac_permission_denied')
        : (policy.roomIsPrivate === true ? 'owner_required' : 'manage_private_members_requires_private_room'),
      userId: normalizedUserId,
      action: normalizedAction,
      surface,
      policy
    });
  }

  if (requiredRoleId !== null) {
    const hasRequiredRole = await checker.hasRole(
      normalizedUserId,
      requiredRoleId,
      normalizedRoomId,
      { excludedRoleScopeId }
    );
    const hasExplicitRoomScope = projection ? projection.hasExplicitRoomScope : await hasRoomScopedRole(accessDb, {
      roomId: normalizedRoomId,
      userId: normalizedUserId,
      excludedRoleScopeId
    });

    policy.requiredRoleAuthority = 'required_room_role_or_explicit_room_scope';
    policy.hasRequiredRole = hasRequiredRole;
    policy.hasExplicitRoomScope = hasExplicitRoomScope;

    if (!hasRequiredRole && !hasExplicitRoomScope) {
      return buildEvaluation({
        allowed: false,
        reason: 'required_room_role_missing',
        userId: normalizedUserId,
        action: normalizedAction,
        surface,
        policy
      });
    }
  }

  const permissionAllowed = await requireRoomActionPermission({
    checker,
    userId: normalizedUserId,
    action: normalizedAction,
    roomId: normalizedRoomId,
    excludedRoleScopeId
  });

  if (!permissionAllowed) {
    return buildEvaluation({
      allowed: false,
      reason: 'rbac_permission_denied',
      userId: normalizedUserId,
      action: normalizedAction,
      surface,
      policy
    });
  }

  return buildEvaluation({
    allowed: true,
    reason: 'allowed',
    userId: normalizedUserId,
    action: normalizedAction,
    surface,
    policy
  });
}

export async function evaluateRoomAccess(args) {
  return evaluateRoomAccessAgainstState(args);
}

export function impactDigest(impact) {
  const sortedPairs = (usersByRoom) => [...usersByRoom].flatMap(([roomId, users]) => [...users].map((userId) => `${roomId}:${userId}`)).sort();
  const consequences = {
    lostUsersByRoom: sortedPairs(impact.lostUsersByRoom),
    lostReadUsersByRoom: sortedPairs(impact.lostReadUsersByRoom),
    lostMediaUsersByRoom: sortedPairs(impact.lostMediaUsersByRoom)
  };
  return createHash('sha256').update(JSON.stringify(consequences)).digest('base64url');
}

export async function computeRoomAuthorityMutationImpactInTransaction(trx, args) {
  assertAuthorityWriteTransaction(trx);
  return computeRoomAuthorityMutationImpact(trx, args);
}

export async function computeRoomAuthorityMutationImpact(trx, { userIds = null, roomIds = null, proposal }) {
  if (userIds?.length === 0 || roomIds?.length === 0) {
    return { changedRoomIds: [], lostRoomIds: [], lostUsersByRoom: new Map(), lostReadUsersByRoom: new Map(), revokedReadUsersByRoom: new Map(), lostMediaUsersByRoom: new Map(), gainedReadUsersByRoom: new Map() };
  }
  const rooms = await trx.selectFrom('rooms').select(['id', 'status', 'room_type', 'is_private', 'encryption_mode', 'required_role_id'])
    .$if(roomIds !== null, (query) => query.where('id', 'in', roomIds)).execute();
  const profiles = await trx.selectFrom('user_profiles').select(['user_id', 'status'])
    .$if(userIds !== null, (query) => query.where('user_id', 'in', userIds)).execute();
  if (proposal.profile && !profiles.some((profile) => profile.user_id === proposal.profile.userId)) {
    profiles.push({ user_id: proposal.profile.userId, status: null });
  }
  const scopes = await trx.selectFrom('user_role_scopes').select(['id', 'user_id', 'role_id', 'room_id'])
    .$if(userIds !== null, (query) => query.where('user_id', 'in', userIds)).execute();
  const removals = await trx.selectFrom('room_member_removals').select(['room_id', 'user_id'])
    .$if(userIds !== null, query => query.where('user_id', 'in', userIds))
    .$if(roomIds !== null, query => query.where('room_id', 'in', roomIds)).execute();
  const permissions = await trx.selectFrom('role_permissions as rp').innerJoin('permissions as p', 'p.id', 'rp.permission_id')
    .select(['rp.role_id', 'p.id as permission_id', 'p.name']).execute();
  const membershipRows = await withOperationProtectedTableScope({
    reason: 'conversationAccessService.authorityMutationImpact', tables: ['private_room_members'], actions: ['select']
  }, () => trx.selectFrom('private_room_members').select(['room_id', 'user_id', 'role', 'membership_generation', 'membership_event_id', 'membership_lifecycle_state'])
    .where('membership_lifecycle_state', '=', 'active')
    .$if(userIds !== null, (query) => query.where('user_id', 'in', userIds))
    .$if(roomIds !== null, (query) => query.where('room_id', 'in', roomIds)).execute());
  const permissionCatalog = proposal.rolePermissions && proposal.rolePermissions.permissionIds.length > 0
    ? await trx.selectFrom('permissions').select(['id', 'name']).where('id', 'in', proposal.rolePermissions.permissionIds).execute() : [];
  const changedRoomIds = new Set();
  const lostRoomIds = new Set();
  const lostUsersByRoom = new Map();
  const lostReadUsersByRoom = new Map();
  const revokedReadUsersByRoom = new Map();
  const lostMediaUsersByRoom = new Map();
  const gainedReadUsersByRoom = new Map();
  const actions = [...new Map(Object.entries(ACTION_PERMISSIONS).map(([action, permission]) => [permission, action])).values()];
  for (const room of rooms) {
    for (const profile of profiles) {
      const userId = profile.user_id;
      const currentScopes = scopes.filter((scope) => scope.user_id === userId && (scope.room_id === null || scope.room_id === room.id));
      let nextScopes = currentScopes;
      if (proposal.globalRoles?.userId === userId) {
        nextScopes = currentScopes.filter((scope) => scope.room_id !== null).concat(proposal.globalRoles.roleIds.map((role_id) => ({ role_id, room_id: null })));
      }
      if (proposal.roomRole?.userId === userId && proposal.roomRole.roomId === room.id) {
        nextScopes = currentScopes.filter((scope) => scope.room_id !== room.id);
        if (proposal.roomRole.roleId !== null) nextScopes = nextScopes.concat({ role_id: proposal.roomRole.roleId, room_id: room.id });
      }
      if (proposal.removeRole?.userId === userId && proposal.removeRole.roomId === room.id) {
        nextScopes = currentScopes.filter((scope) => !(scope.room_id === room.id && scope.role_id === proposal.removeRole.roleId
          && (proposal.removeRole.roleScopeId === null || scope.id === proposal.removeRole.roleScopeId)));
      }
      const removalProposed = proposal.roomRemoval?.userId === userId && proposal.roomRemoval.roomId === room.id;
      const reAdded = proposal.roomRole?.userId === userId && proposal.roomRole.roomId === room.id;
      const removedNow = removals.some(row => row.room_id === room.id && row.user_id === userId);
      if (removalProposed) nextScopes = currentScopes.filter(scope => scope.room_id !== room.id);
      const membership = membershipRows.find((row) => row.room_id === room.id && row.user_id === userId) || null;
      const projection = (next) => {
        const selectedScopes = next ? nextScopes : currentScopes;
        const roleIds = new Set(selectedScopes.map((scope) => scope.role_id));
        const names = new Set(permissions.filter((entry) => roleIds.has(entry.role_id)
          && !(next && proposal.rolePermissions?.roleId === entry.role_id)).map((entry) => entry.name));
        if (next && proposal.rolePermissions && roleIds.has(proposal.rolePermissions.roleId)) {
          for (const permission of permissionCatalog) names.add(permission.name);
        }
        const nextProfile = next && proposal.profile?.userId === userId ? proposal.profile : null;
        const status = nextProfile && Object.hasOwn(nextProfile, 'status') ? nextProfile.status : profile.status;
        return {
          room: next && proposal.roomPolicy?.roomId === room.id ? { ...room, required_role_id: proposal.roomPolicy.requiredRoleId } : room,
          profile: { ...profile, status },
          membership,
          removedFromRoom: next ? (removalProposed || (removedNow && !reAdded)) : removedNow,
          hasExplicitRoomScope: selectedScopes.some((scope) => scope.room_id === room.id),
          checker: { can: (_user, permission) => names.has(permission), hasRole: (_user, roleId) => roleIds.has(roleId) }
        };
      };
      const before = projection(false);
      const after = projection(true);
      const readAuthority = (state) => evaluateRoomAccessAgainstState(
        { userId, roomId: room.id, action: 'read', trx },
        { ...state, profile: { ...state.profile, status: ACTIVE_USER_PROFILE_STATUS } }
      );
      if ((await readAuthority(before)).allowed && !(await readAuthority(after)).allowed) {
        if (!revokedReadUsersByRoom.has(room.id)) revokedReadUsersByRoom.set(room.id, new Set());
        revokedReadUsersByRoom.get(room.id).add(userId);
      }
      for (const action of actions) {
        const args = { userId, roomId: room.id, action, trx };
        const current = await evaluateRoomAccessAgainstState(args, before);
        const proposed = await evaluateRoomAccessAgainstState(args, after);
        if (current.allowed === proposed.allowed) continue;
        changedRoomIds.add(room.id);
        if (!current.allowed && ACTION_PERMISSIONS[action] === 'room.view') {
          if (!gainedReadUsersByRoom.has(room.id)) gainedReadUsersByRoom.set(room.id, new Set());
          gainedReadUsersByRoom.get(room.id).add(userId);
        }
        if (current.allowed) {
          lostRoomIds.add(room.id);
          if (!lostUsersByRoom.has(room.id)) lostUsersByRoom.set(room.id, new Set());
          lostUsersByRoom.get(room.id).add(userId);
          const permission = ACTION_PERMISSIONS[action];
          if (permission === 'room.view') {
            if (!lostReadUsersByRoom.has(room.id)) lostReadUsersByRoom.set(room.id, new Set());
            lostReadUsersByRoom.get(room.id).add(userId);
          }
          if (permission === 'room.view' || permission === 'room.join' || permission === 'room.produce') {
            if (!lostMediaUsersByRoom.has(room.id)) lostMediaUsersByRoom.set(room.id, new Set());
            lostMediaUsersByRoom.get(room.id).add(userId);
          }
        }
      }
    }
  }
  return { changedRoomIds: [...changedRoomIds], lostRoomIds: [...lostRoomIds], lostUsersByRoom, lostReadUsersByRoom, revokedReadUsersByRoom, lostMediaUsersByRoom, gainedReadUsersByRoom };
}

export async function requireRoomAccess(args) {
  const evaluation = await evaluateRoomAccess(args);
  if (!evaluation.allowed) {
    throw createAccessDeniedError(evaluation);
  }
  return evaluation;
}

export async function requirePrivateRoomAdmissionAccess({ userId, roomId, surface, queryDb }) {
  assertAuthorityWriteTransaction(queryDb);
  const evaluation = await evaluateRoomAccessAgainstState({ userId, roomId, action: 'read', surface, queryDb, membershipSuppliedByAdmission: true });
  if (!evaluation.allowed) {
    throw createAccessDeniedError(evaluation);
  }
  return evaluation;
}

export async function listAccessibleRoomsForUser({ userId, action = 'view', trx = null, queryDb = null } = {}) {
  const normalizedUserId = normalizeUserId(userId);
  const accessibleByUserId = await listAccessibleRoomsForUsers({
    userIds: [normalizedUserId],
    action,
    trx,
    queryDb
  });
  return accessibleByUserId.get(normalizedUserId) || [];
}

export async function listAccessibleRoomsForUsers({ userIds, action = 'view', trx = null, queryDb = null } = {}) {
  const normalizedAction = normalizeAction(action);
  const accessDb = queryDb || getQueryDb({ trx });
  const normalizedUserIds = Array.from(new Set((Array.isArray(userIds) ? userIds : [])
    .map((userId) => normalizeUserId(userId))));

  const accessibleByUserId = new Map(normalizedUserIds.map((userId) => [userId, []]));
  if (normalizedUserIds.length === 0) {
    return accessibleByUserId;
  }

  const rooms = await accessDb
    .selectFrom('rooms')
    .selectAll()
    .where('status', '=', 'ENABLED')
    .orderBy('created_at', 'asc')
    .execute();
  // Room-level denials (invalid encryption mode for the room type) apply to
  // every user identically — mirrors the invalid_*_encryption_mode branches.
  const candidateRooms = rooms.filter((room) => roomEncryptionModeIsValid(room));
  if (candidateRooms.length === 0) {
    return accessibleByUserId;
  }

  // Mirrors the user_profile_not_active denial.
  const activeProfileRows = await accessDb
    .selectFrom('user_profiles')
    .select(['user_id'])
    .where('user_id', 'in', normalizedUserIds)
    .where('status', '=', ACTIVE_USER_PROFILE_STATUS)
    .execute();
  const activeUserIds = new Set(activeProfileRows.map((row) => String(row.user_id)));

  // Mirrors checker.can(userId, permission, roomId): any role scope whose role
  // grants the permission, scoped globally (room_id null) or to that room.
  const grantRows = await accessDb
    .selectFrom('user_role_scopes as urs')
    .innerJoin('role_permissions as rp', 'rp.role_id', 'urs.role_id')
    .innerJoin('permissions as p', 'p.id', 'rp.permission_id')
    .select(['urs.user_id', 'urs.room_id', 'p.name'])
    .where('urs.user_id', 'in', normalizedUserIds)
    .where('p.name', 'in', roomActionPermissions(normalizedAction))
    .execute();
  const grantsByUserId = new Map();
  for (const row of grantRows) {
    const grantUserId = String(row.user_id);
    const permissions = grantsByUserId.get(grantUserId) || new Map();
    const grants = permissions.get(row.name) || { global: false, roomIds: new Set() };
    if (row.room_id == null) {
      grants.global = true;
    } else {
      grants.roomIds.add(String(row.room_id));
    }
    permissions.set(row.name, grants);
    grantsByUserId.set(grantUserId, permissions);
  }

  // Mirrors checker.hasRole(userId, requiredRoleId, roomId) and
  // hasRoomScopedRole(roomId): raw role scopes for the required-role branch.
  const scopeRows = await accessDb
    .selectFrom('user_role_scopes')
    .select(['user_id', 'role_id', 'room_id'])
    .where('user_id', 'in', normalizedUserIds)
    .execute();
  const removalRows = await accessDb.selectFrom('room_member_removals').select(['user_id', 'room_id'])
    .where('user_id', 'in', normalizedUserIds).execute();
  const removalsByUserId = new Map();
  for (const row of removalRows) {
    if (!removalsByUserId.has(row.user_id)) removalsByUserId.set(row.user_id, new Set());
    removalsByUserId.get(row.user_id).add(row.room_id);
  }
  const scopesByUserId = new Map();
  for (const row of scopeRows) {
    const scopeUserId = String(row.user_id);
    const scopes = scopesByUserId.get(scopeUserId) || [];
    scopes.push({
      roleId: String(row.role_id),
      roomId: row.room_id == null ? null : String(row.room_id)
    });
    scopesByUserId.set(scopeUserId, scopes);
  }

  // Mirrors hasPrivateRoomMembership: active membership rows, with role for
  // the manage_private_members owner-authority short-circuit.
  const privateRoomIds = candidateRooms
    .filter((room) => room.is_private === true || room.is_private === 1)
    .map((room) => String(room.id));
  const membershipsByUserId = new Map();
  if (privateRoomIds.length > 0) {
    const membershipRows = await withOperationProtectedTableScope({
      reason: 'conversationAccessService.listAccessibleRoomsForUsers',
      tables: ['private_room_members'],
      actions: ['select']
    }, () => accessDb
      .selectFrom('private_room_members')
      .select(['user_id', 'room_id', 'role', 'membership_generation', 'membership_event_id', 'membership_lifecycle_state'])
      .where('user_id', 'in', normalizedUserIds)
      .where('room_id', 'in', privateRoomIds)
      .where('membership_lifecycle_state', '=', 'active')
      .execute());
    for (const row of membershipRows) {
      const memberUserId = String(row.user_id);
      const memberships = membershipsByUserId.get(memberUserId) || new Map();
      memberships.set(String(row.room_id), row);
      membershipsByUserId.set(memberUserId, memberships);
    }
  }

  for (const userId of normalizedUserIds) {
    if (!activeUserIds.has(userId)) {
      continue; // user_profile_not_active denies every room
    }
    const permissions = grantsByUserId.get(userId) || new Map();
    const scopes = scopesByUserId.get(userId) || [];
    const memberships = membershipsByUserId.get(userId) || new Map();
    const accessibleRooms = accessibleByUserId.get(userId);

    for (const room of candidateRooms) {
      const roomId = String(room.id);
      const evaluation = await evaluateRoomAccessAgainstState({ userId, roomId, action: normalizedAction, queryDb: accessDb }, {
        room,
        profile: { status: ACTIVE_USER_PROFILE_STATUS },
        membership: memberships.get(roomId) || null,
        removedFromRoom: removalsByUserId.get(userId)?.has(roomId) === true,
        hasExplicitRoomScope: scopes.some((scope) => scope.roomId === roomId),
        checker: {
          can: (_userId, permissionName) => {
            const grants = permissions.get(permissionName);
            return grants?.global === true || grants?.roomIds.has(roomId) === true;
          },
          hasRole: (_userId, roleId) => scopes.some((scope) => scope.roleId === roleId && (scope.roomId === null || scope.roomId === roomId))
        }
      });
      if (evaluation.allowed) accessibleRooms.push(room);
    }
  }

  return accessibleByUserId;
}

function roomEncryptionModeIsValid(room) {
  const roomType = String(room.room_type || '');
  if (roomType === 'forum') {
    return String(room.encryption_mode) === 'plaintext_forum';
  }
  if (roomType === 'text') {
    return String(room.encryption_mode) === 'mls_v2';
  }
  if (roomType === 'voice') {
    return String(room.encryption_mode) === 'media_mls_v1';
  }
  return true;
}

export async function listAuthorizedUserIdsForRoom({ roomId, action = 'view', trx = null, queryDb = null } = {}) {
  const normalizedRoomId = normalizeRoomId(roomId);
  const normalizedAction = normalizeAction(action);
  const accessDb = queryDb || getQueryDb({ trx });

  const room = await accessDb
    .selectFrom('rooms')
    .select(['id', 'status', 'room_type', 'is_private', 'encryption_mode', 'required_role_id'])
    .where('id', '=', normalizedRoomId)
    .executeTakeFirst();

  // Room-level denials apply identically to every user: nobody is authorized.
  if (!room || room.status !== 'ENABLED' || !roomEncryptionModeIsValid(room)) {
    return [];
  }

  const roomIsPrivate = room.is_private === true || room.is_private === 1;
  const requiredRoleId = room.required_role_id == null ? null : String(room.required_role_id);

  if (normalizedAction === 'manage_private_members') {
    if (!roomIsPrivate) {
      return [];
    }
    const owners = await withOperationProtectedTableScope({
      reason: 'conversationAccessService.listAuthorizedUserIdsForRoom.owners',
      tables: ['private_room_members'],
      actions: ['select']
    }, () => accessDb
      .selectFrom('private_room_members as prm')
      .innerJoin('user_profiles as up', 'up.user_id', 'prm.user_id')
      .select('prm.user_id as id')
      .where('prm.room_id', '=', normalizedRoomId)
      .where('prm.membership_lifecycle_state', '=', 'active')
      .where('prm.role', '=', 'owner')
      .where('up.status', '=', ACTIVE_USER_PROFILE_STATUS)
      .orderBy('prm.user_id', 'asc')
      .execute());
    const visibleOwners = await listAccessibleRoomsForUsers({ userIds: owners.map((row) => String(row.id)), action: normalizedAction, queryDb: accessDb });
    return owners.map((row) => String(row.id)).filter((userId) => visibleOwners.get(userId).some((candidate) => candidate.id === normalizedRoomId));
  }

  const runQuery = () => {
    let query = accessDb
      .selectFrom('user as u')
      .innerJoin('user_profiles as up', 'up.user_id', 'u.id')
      .select('u.id')
      .where('up.status', '=', ACTIVE_USER_PROFILE_STATUS);
    query = query.where(eb => eb.not(eb.exists(
      eb.selectFrom('room_member_removals as removal').select('removal.user_id')
        .whereRef('removal.user_id', '=', 'u.id').where('removal.room_id', '=', normalizedRoomId)
    )));
    for (const permissionName of roomActionPermissions(normalizedAction)) {
      query = query.where((eb) => eb.exists(
        eb.selectFrom('user_role_scopes as urs')
          .innerJoin('role_permissions as rp', 'rp.role_id', 'urs.role_id')
          .innerJoin('permissions as p', 'p.id', 'rp.permission_id')
          .select('urs.user_id')
          .whereRef('urs.user_id', '=', 'u.id')
          .where('p.name', '=', permissionName)
          .where((inner) => inner.or([
            inner('urs.room_id', 'is', null),
            inner('urs.room_id', '=', normalizedRoomId)
          ]))
      ));
    }

    if (roomIsPrivate) {
      query = query.where((eb) => eb.exists(
        eb.selectFrom('private_room_members as prm')
          .select('prm.user_id')
          .whereRef('prm.user_id', '=', 'u.id')
          .where('prm.room_id', '=', normalizedRoomId)
          .where('prm.membership_lifecycle_state', '=', 'active')
      ));
    }

    if (requiredRoleId !== null) {
      query = query.where((eb) => eb.or([
        eb.exists(
          eb.selectFrom('user_role_scopes as required_role_scope')
            .select('required_role_scope.user_id')
            .whereRef('required_role_scope.user_id', '=', 'u.id')
            .where('required_role_scope.role_id', '=', requiredRoleId)
            .where((inner) => inner.or([
              inner('required_role_scope.room_id', 'is', null),
              inner('required_role_scope.room_id', '=', normalizedRoomId)
            ]))
        ),
        eb.exists(
          eb.selectFrom('user_role_scopes as room_scope')
            .select('room_scope.user_id')
            .whereRef('room_scope.user_id', '=', 'u.id')
            .where('room_scope.room_id', '=', normalizedRoomId)
        )
      ]));
    }

    return query.orderBy('u.id', 'asc').execute();
  };

  const users = roomIsPrivate
    ? await withOperationProtectedTableScope({
      reason: 'conversationAccessService.listAuthorizedUserIdsForRoom',
      tables: ['private_room_members'],
      actions: ['select']
    }, runQuery)
    : await runQuery();

  return users.map((row) => String(row.id));
}

export const ROOM_ROLE_ASSIGNMENT_PERMISSION = 'role.assign';

export async function requireRoomRoleAssignmentAccess({ userId, roomId, surface, trx = null, queryDb = null }) {
  const evaluation = await requireRoomAccess({ userId, roomId, action: 'manage', surface, trx, queryDb });
  const accessDb = trx || queryDb;
  const checker = accessDb
    ? createPermissionChecker({ cacheMode: 'isolated', queryDb: accessDb })
    : createPermissionChecker({ cacheMode: 'shared' });
  const allowed = await checker.can(userId, ROOM_ROLE_ASSIGNMENT_PERMISSION, null);

  if (!allowed) {
    throw createAccessDeniedError({
      ...evaluation,
      allowed: false,
      reason: 'global_role_assignment_permission_required'
    });
  }

  return evaluation;
}

async function roomPermissionNames(queryDb, userId, roomId) {
  const rows = await queryDb.selectFrom('user_role_scopes as urs')
    .innerJoin('role_permissions as rp', 'rp.role_id', 'urs.role_id')
    .innerJoin('permissions as p', 'p.id', 'rp.permission_id')
    .select('p.name').where('urs.user_id', '=', userId)
    .where(eb => eb.or([eb('urs.room_id', 'is', null), eb('urs.room_id', '=', roomId)])).execute();
  return new Set(rows.map(row => row.name));
}

export async function requireRoomTargetBelowActor({ actorUserId, targetUserId, roomId, evaluation, queryDb }) {
  const actorPermissions = await roomPermissionNames(queryDb, actorUserId, roomId);
  const targetPermissions = await roomPermissionNames(queryDb, targetUserId, roomId);
  const strictlyLower = targetPermissions.size < actorPermissions.size
    && [...targetPermissions].every(name => actorPermissions.has(name));
  if (!strictlyLower) {
    throw createAccessDeniedError({ ...evaluation, allowed: false, reason: 'room_removal_target_not_lower' });
  }
}

export async function requireRoomRemovalAccess({ actorUserId, targetUserId, roomId, surface, trx = null, queryDb = null }) {
  const evaluation = await requireRoomRoleAssignmentAccess({ userId: actorUserId, roomId, surface, trx, queryDb });
  await requireRoomTargetBelowActor({ actorUserId, targetUserId, roomId, evaluation, queryDb: queryDb ?? getQueryDb({ trx }) });
  return evaluation;
}

export const ROOM_DELETION_PERMISSION = 'room.delete';

export async function requireRoomRenameAccess({ userId, roomId, surface, trx = null, queryDb = null }) {
  const evaluation = await evaluateRoomAccess({ userId, roomId, action: 'manage', surface, trx, queryDb });
  if (evaluation.policy.roomIsPrivate === true) {
    throw createAccessDeniedError({ ...evaluation, allowed: false, reason: 'private_room_admin_rename_forbidden' });
  }
  if (!evaluation.allowed) throw createAccessDeniedError(evaluation);
  return evaluation;
}

export async function requirePrivateRoomRenameAccess({ userId, roomId, surface, trx }) {
  const view = await requireRoomAccess({ userId, roomId, action: 'view', surface, trx });
  if (view.policy.roomIsPrivate !== true) {
    throw createAccessDeniedError({ ...view, allowed: false, reason: 'private_room_required' });
  }
  const room = await trx.selectFrom('rooms').select('private_room_kind').where('id', '=', roomId).executeTakeFirstOrThrow();
  if (room.private_room_kind === 'direct') {
    throw createAccessDeniedError({ ...view, allowed: false, reason: 'private_room_direct_rename_forbidden' });
  }
  const owner = await evaluateRoomAccess({ userId, roomId, action: 'manage_private_members', surface, trx });
  if (!owner.allowed) throw createAccessDeniedError(owner);
  return owner;
}

export async function requireRoomDeletionAccess({ userId, roomId, surface, trx = null, queryDb = null }) {
  const evaluation = await requireRoomAccess({ userId, roomId, action: 'delete_room', surface, trx, queryDb });
  if (evaluation.policy.roomIsPrivate === true) {
    throw createAccessDeniedError({
      ...evaluation,
      allowed: false,
      reason: 'private_room_generic_deletion_forbidden'
    });
  }
  const accessDb = trx || queryDb;
  const checker = accessDb
    ? createPermissionChecker({ cacheMode: 'isolated', queryDb: accessDb })
    : createPermissionChecker({ cacheMode: 'shared' });
  const allowed = await checker.can(userId, ROOM_DELETION_PERMISSION, null);
  if (!allowed) {
    throw createAccessDeniedError({
      ...evaluation,
      allowed: false,
      reason: 'global_room_delete_permission_required'
    });
  }
  return evaluation;
}

export async function canViewRoomTelemetry(userId, room, surface = 'room_telemetry') {
  try {
    await requireRoomAccess({
      userId,
      roomId: room._isCallRoom ? room._conversationRoomId : room._roomId,
      action: room._isCallRoom ? 'call' : 'view',
      surface
    });
    return true;
  } catch (error) {
    if (error instanceof SocketClientError && error.code === CONVERSATION_ACCESS_DENIED_CODE) return false;
    throw error;
  }
}

export async function filterRoomTelemetryRows(userId, rows, roomIdField, callConversations) {
  const { allRooms } = await import('./mediasoup/roomManager.js');
  const visible = new Map();
  const filtered = [];
  for (const row of rows) {
    const roomId = row[roomIdField];
    if (roomId === null) continue;
    if (!visible.has(roomId)) {
      let room;
      if (isUuidId(roomId)) {
        room = { _roomId: roomId, _isCallRoom: false };
      } else {
        parseCallRoomId(roomId, 'telemetry call roomId');
        room = callConversations?.has(roomId)
          ? { _isCallRoom: true, _conversationRoomId: callConversations.get(roomId) }
          : allRooms.get(roomId);
        if (!room) continue;
      }
      visible.set(roomId, await canViewRoomTelemetry(userId, room));
    }
    if (visible.get(roomId)) filtered.push(row);
  }
  return filtered;
}

export async function requireAnyRoomAccess({ actions, ...args }) {
  const evaluations = [];
  for (const action of actions) {
    const evaluation = await evaluateRoomAccess({ ...args, action });
    if (evaluation.allowed) return evaluation;
    evaluations.push(evaluation);
  }
  throw createAccessDeniedError(evaluations[0]);
}

export async function listRoomIdsWithAccess({ userId, roomIds, action, surface, queryDb }) {
  const allowedRoomIds = [];
  for (const roomId of roomIds) {
    const evaluation = await evaluateRoomAccess({ userId, roomId, action, surface, queryDb });
    if (evaluation.allowed) allowedRoomIds.push(roomId);
  }
  return allowedRoomIds;
}

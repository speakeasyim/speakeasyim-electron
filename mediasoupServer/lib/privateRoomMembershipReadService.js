import { matchesUserSearch, orderByUserSearchLabel } from './userSearchQuery.js';
import { db } from './kyselyDb.js';
import { joinUserAvatarColumns } from './userAvatarService.js';
import { isoTimestamp, toDbTimestamp } from './serverDateTime.js';
import { createMembershipError } from './privateRoomMembership/mutationKernel.js';
import {
  assertPendingPrivateRoomInvitePageRequest,
  normalizePendingPrivateRoomInviteDTO
} from '../../shared/chatDtoContract.mjs';

const ACTIVE = 'active';

function normalizeNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${fieldName} must be a non-empty string`);
  }
  return value;
}

function normalizePositiveInteger(value, fieldName) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new TypeError(`${fieldName} must be a positive safe integer`);
  }
  return number;
}

export async function listPendingPrivateRoomAdmissionInvitesForUser({
  targetUserId,
  afterAuthorizedAt,
  afterAuthorizationId,
  limit
}) {
  const normalizedTargetUserId = normalizeNonEmptyString(targetUserId, 'targetUserId');
  const pageRequest = assertPendingPrivateRoomInvitePageRequest({
    afterAuthorizedAt,
    afterAuthorizationId,
    limit
  });
  return readPendingInvitePage(db().selectFrom('private_room_admission_authorizations')
    .where('target_user_id', '=', normalizedTargetUserId), pageRequest);
}

async function readPendingInvitePage(baseQuery, pageRequest) {
  let query = baseQuery
    .select([
      'authorization_id',
      'room_id',
      'target_user_id',
      'target_membership_generation',
      'authorizing_owner_user_id',
      'authorizing_owner_device_id',
      'authorized_at',
      'status'
    ])
    .where('status', '=', 'pending');

  if (pageRequest.afterAuthorizedAt !== null) {
    const cursorAt = toDbTimestamp(pageRequest.afterAuthorizedAt, 'afterAuthorizedAt');
    query = query.where((eb) => eb.or([
      eb('authorized_at', '>', cursorAt),
      eb.and([
        eb('authorized_at', '=', cursorAt),
        eb('authorization_id', '>', pageRequest.afterAuthorizationId)
      ])
    ]));
  }

  const rows = await query
    .orderBy('authorized_at', 'asc')
    .orderBy('authorization_id', 'asc')
    .limit(pageRequest.limit + 1)
    .execute();

  const pageRows = rows.slice(0, pageRequest.limit);
  const invites = pageRows.map((row, index) => normalizePendingPrivateRoomInviteDTO({
    authorizationId: String(row.authorization_id),
    roomId: String(row.room_id),
    targetUserId: String(row.target_user_id),
    targetMembershipGeneration: Number(row.target_membership_generation),
    authorizingOwnerUserId: String(row.authorizing_owner_user_id),
    authorizingOwnerDeviceId: String(row.authorizing_owner_device_id),
    authorizedAt: isoTimestamp(row.authorized_at, 'authorized_at'),
    status: 'pending'
  }, `PendingPrivateRoomAdmissionInviteDTO[${index}]`));

  return {
    invites,
    hasMore: rows.length > pageRequest.limit
  };
}

export async function searchPrivateRoomAddCandidates({
  actorUserId,
  roomId,
  query: rawQuery,
  limit = 10
}) {
  const normalizedActorUserId = normalizeNonEmptyString(actorUserId, 'actorUserId');
  const normalizedRoomId = normalizeNonEmptyString(roomId, 'roomId');
  const normalizedQuery = normalizeNonEmptyString(rawQuery, 'query');
  const normalizedLimit = normalizePositiveInteger(limit, 'limit');
  const qsafe = normalizedQuery.replace(/[%_]/g, '');
  if (qsafe.length < 2) {
    throw new Error('query must contain at least two non-wildcard characters');
  }

  let query = db()
    .selectFrom('user as u')
    .innerJoin('user_profiles as up', 'up.user_id', 'u.id');
  query = joinUserAvatarColumns(query, { userIdColumn: 'u.id' });
  const filtered = query
    .leftJoin('private_room_members as member', (join) => join
      .onRef('member.user_id', '=', 'u.id')
      .on('member.room_id', '=', normalizedRoomId))
    .leftJoin('private_room_admission_authorizations as admission', (join) => join
      .onRef('admission.target_user_id', '=', 'u.id')
      .on('admission.room_id', '=', normalizedRoomId)
      .on('admission.status', '=', 'pending'))
    .select([
      'u.id as id',
      'u.name as name',
      'up.display_name as displayName',
      'up.status as status'
    ])
    .where('u.id', '!=', normalizedActorUserId)
    .where('up.status', '=', 'ACTIVE')
    .where('member.user_id', 'is', null)
    .where('admission.authorization_id', 'is', null)
    .where((eb) => matchesUserSearch(eb, ['u.id', 'up.display_name', 'u.name', 'u.email'], qsafe));
  return orderByUserSearchLabel(filtered, { displayName: 'up.display_name', name: 'u.name', id: 'u.id' })
    .limit(normalizedLimit)
    .execute();
}

export async function listPendingPrivateRoomAdmissionInvitesForRoom({ actorUserId, roomId, afterAuthorizedAt, afterAuthorizationId, limit }) {
  const actor = normalizeNonEmptyString(actorUserId, 'actorUserId');
  const room = normalizeNonEmptyString(roomId, 'roomId');
  const owner = await db().selectFrom('private_room_members').select(['role', 'membership_lifecycle_state'])
    .where('room_id', '=', room).where('user_id', '=', actor).executeTakeFirst();
  if (!owner || owner.role !== 'owner' || owner.membership_lifecycle_state !== ACTIVE) {
    throw createMembershipError('PRIVATE_ROOM_ADMISSION_OWNER_NOT_ACTIVE_OWNER', 'Only an active owner can list pending invitations');
  }
  const page = assertPendingPrivateRoomInvitePageRequest({ afterAuthorizedAt, afterAuthorizationId, limit });
  return readPendingInvitePage(db().selectFrom('private_room_admission_authorizations')
    .where('room_id', '=', room).where('target_user_id', '!=', actor), page);
}

export function listActivePrivateRoomMemberUserIdsForInviteFanout({ roomId }) {
  const room = normalizeNonEmptyString(roomId, 'roomId');
  return db().selectFrom('private_room_members').select('user_id')
    .where('room_id', '=', room).where('membership_lifecycle_state', '=', ACTIVE).execute();
}

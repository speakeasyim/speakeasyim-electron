import { db, withOperationProtectedTableScope } from './kyselyDb.js';

const BLOCKED_CODE = 'E2EE_ROOM_MLS_ACCESS_MUTATION_BLOCKED';

function getQueryDb(queryDb) {
  return queryDb || db();
}

function requireNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${fieldName} must be a non-empty string`);
  }
  return value;
}

function createBlockedError({ surface, scope, row }) {
  const error = new Error(`${surface}: access-removing mutations are blocked while room conversation MLS state exists`);
  error.code = BLOCKED_CODE;
  error.scope = scope;
  error.roomId = row?.room_id ? String(row.room_id) : null;
  error.userId = row?.user_id ? String(row.user_id) : null;
  error.deviceId = row?.device_id ? String(row.device_id) : null;
  return error;
}

async function assertNoMatchingRoomMlsRow({ query, surface, scope }) {
  const row = await query.executeTakeFirst();
  if (row) {
    throw createBlockedError({ surface, scope, row });
  }
  return { checked: true, scope };
}

async function assertRoomScope({ guardDb, roomId, surface }) {
  const normalizedRoomId = requireNonEmptyString(roomId, 'roomId');
  await assertNoMatchingRoomMlsRow({
    surface,
    scope: 'room',
    query: guardDb
      .selectFrom('e2ee_conversation_groups')
      .select(['room_id'])
      .where('room_id', '=', normalizedRoomId)
      .limit(1)
  });
  return assertNoMatchingRoomMlsRow({
    surface,
    scope: 'room-create-attempt',
    query: guardDb
      .selectFrom('e2ee_conversation_create_attempts')
      .select(['room_id'])
      .where('room_id', '=', normalizedRoomId)
      .where('attempt_status', '=', 'prepared')
      .limit(1)
  });
}

async function assertUserScope({ guardDb, userId, roomId = null, surface }) {
  const normalizedUserId = requireNonEmptyString(userId, 'userId');
  if (roomId !== null && roomId !== undefined) {
    await assertRoomScope({
      guardDb,
      roomId,
      surface
    });
    return { checked: true, scope: 'user-room' };
  }

  const activeMember = await guardDb
    .selectFrom('e2ee_room_mls_members')
    .select(['room_id', 'user_id', 'device_id'])
    .where('user_id', '=', normalizedUserId)
    .where('member_state', '=', 'active')
    .limit(1)
    .executeTakeFirst();
  if (activeMember) {
    throw createBlockedError({ surface, scope: 'user', row: activeMember });
  }

  const privateMember = await withOperationProtectedTableScope({
    reason: 'e2eeRoomMutationGuards.assertUserScope',
    tables: ['private_room_members'],
    actions: ['select']
  }, () => guardDb
    .selectFrom('private_room_members as member')
    .innerJoin('e2ee_conversation_groups as mls', 'mls.room_id', 'member.room_id')
    .select(['mls.room_id', 'member.user_id'])
    .where('member.user_id', '=', normalizedUserId)
    .limit(1)
    .executeTakeFirst());
  if (privateMember) {
    throw createBlockedError({ surface, scope: 'user-private-room', row: privateMember });
  }

  return { checked: true, scope: 'user' };
}

async function assertDeviceScope({ guardDb, deviceIds, surface, excludeRoomIds = [] }) {
  const normalizedDeviceIds = Array.from(new Set(
    (Array.isArray(deviceIds) ? deviceIds : [])
      .map((deviceId) => requireNonEmptyString(deviceId, 'deviceId'))
  ));
  if (normalizedDeviceIds.length === 0) {
    return { checked: true, scope: 'device', deviceCount: 0 };
  }
  const normalizedExcludeRoomIds = Array.from(new Set(
    (Array.isArray(excludeRoomIds) ? excludeRoomIds : [])
      .map((roomId) => requireNonEmptyString(roomId, 'excludeRoomIds[]'))
  ));
  let query = guardDb
    .selectFrom('e2ee_room_mls_members')
    .select(['room_id', 'user_id', 'device_id'])
    .where('device_id', 'in', normalizedDeviceIds)
    .where('member_state', '=', 'active');
  if (normalizedExcludeRoomIds.length > 0) {
    query = query.where('room_id', 'not in', normalizedExcludeRoomIds);
  }
  return assertNoMatchingRoomMlsRow({
    surface,
    scope: 'device',
    query: query.limit(1)
  });
}

export async function assertConversationMlsAuthorityChangeAllowed({
  queryDb = null,
  scope,
  surface = 'conversation-mls-authority-change',
  roomId = null,
  userId = null,
  deviceIds = [],
  excludeRoomIds = []
} = {}) {
  const guardDb = getQueryDb(queryDb);
  const normalizedScope = requireNonEmptyString(scope, 'scope');
  if (normalizedScope === 'room') {
    return assertRoomScope({ guardDb, roomId, surface });
  }
  if (normalizedScope === 'user') {
    return assertUserScope({ guardDb, userId, roomId, surface });
  }
  if (normalizedScope === 'device') {
    return assertDeviceScope({ guardDb, deviceIds, surface, excludeRoomIds });
  }
  throw new TypeError('scope must be room, user, or device');
}

export { BLOCKED_CODE as E2EE_ROOM_MLS_ACCESS_MUTATION_BLOCKED_CODE };

import { sql } from 'kysely';
import { isPostgres, withOperationProtectedTableScope } from './kyselyDb.js';
import { assertAuthorityWriteTransaction } from './e2eeDelivery/transactionInfra.js';

const NONTERMINAL = ['queued', 'held', 'prepared', 'sealed'];

function unexpiredCondition(column) {
  return isPostgres()
    ? sql`${sql.ref(column)}::timestamptz > clock_timestamp()`
    : sql`julianday(${sql.ref(column)}) > julianday('now')`;
}

function unexpired(query, column) {
  return query.where(unexpiredCondition(column));
}

async function resolveLiveSubjectRooms(trx, ids, deviceScope, revokedIdentityChange) {
  const roomIds = new Set();
  const collect = async (query) => {
    for (const row of await query.execute()) roomIds.add(String(row.room_id));
  };
  const subject = deviceScope ? 'device_id' : 'user_id';
  const entries = [
    ['e2ee_room_mls_members', [subject], 'member_state', ['active']],
    ['private_room_admission_authorizations', deviceScope ? ['authorizing_owner_device_id'] : ['target_user_id', 'authorizing_owner_user_id'], 'status', ['pending', 'active']],
    ['private_room_pending_self_removes', deviceScope ? ['proposer_device_id', 'removed_device_id', 'viable_committer_device_id'] : ['user_id', 'viable_committer_user_id'], 'status', ['pending']],
    ['e2ee_conversation_create_attempts', [deviceScope ? 'requester_device_id' : 'requester_user_id'], 'attempt_status', ['prepared']],
    ['e2ee_conversation_external_join_attempts', [deviceScope ? 'joiner_device_id' : 'requester_user_id'], 'attempt_status', ['prepared']],
    ['e2ee_conversation_external_join_publications', [deviceScope ? 'requester_device_id' : 'requester_user_id'], 'publication_status', ['prepared']],
    ['e2ee_room_authority_transitions', deviceScope ? ['initiator_device_id', 'executor_device_id'] : ['initiator_user_id', 'executor_user_id'], 'state', NONTERMINAL]
  ];
  if (!deviceScope) entries.push(['private_room_members', ['user_id'], 'membership_lifecycle_state', ['active']]);
  for (const [table, columns, state, states] of entries) {
    let query = trx.selectFrom(table).select('room_id')
      .where((eb) => eb.or(columns.map((column) => eb(column, 'in', ids))))
      .where(state, 'in', states);
    if (state === 'publication_status') {
      query = unexpired(query, 'expires_at');
    }
    await collect(query);
  }
  await collect(unexpired(trx.selectFrom('e2ee_application_event_sequence_reservations').select('room_id')
    .where(deviceScope ? 'sender_device_id' : 'sender_user_id', 'in', ids)
    .where('consumed_at', 'is', null).where('expired_at', 'is', null), 'expires_at'));
  await collect(trx.selectFrom('e2ee_identity_replacement_rooms as replacement_room')
    .innerJoin('e2ee_identity_replacement_intents as intent', 'intent.replacement_id', 'replacement_room.replacement_id')
    .select('replacement_room.room_id').where(deviceScope ? 'intent.replacement_device_id' : 'intent.user_id', 'in', ids)
    .where('intent.status', '=', 'pending').where('replacement_room.state', 'not in', ['complete', 'expired']));
  if (deviceScope) {
    await collect(trx.selectFrom('e2ee_conversation_groups').select('room_id')
      .where('external_join_created_by_device_id', 'in', ids));
    if (revokedIdentityChange) {
      const owners = await trx.selectFrom('e2ee_devices').select('user_id').where('device_id', 'in', ids).execute();
      const userIds = [...new Set(owners.map((owner) => String(owner.user_id)))];
      if (userIds.length > 0) {
        await collect(trx.selectFrom('e2ee_room_mls_members').select('room_id')
          .where('user_id', 'in', userIds).where('member_state', '=', 'active'));
        const turns = await trx.selectFrom('e2ee_room_authority_transitions')
          .select(['room_id', 'baseline']).where('state', 'in', ['held', 'prepared', 'sealed']).execute();
        for (const turn of turns) {
          const baseline = typeof turn.baseline === 'string' ? JSON.parse(turn.baseline) : turn.baseline;
          if (baseline?.membershipAuthority?.users?.some((user) => userIds.includes(user.userId))) roomIds.add(String(turn.room_id));
        }
      }
    }
  } else {
    const scopes = await trx.selectFrom('user_role_scopes as scope')
      .innerJoin('role_permissions as grant', 'grant.role_id', 'scope.role_id')
      .innerJoin('permissions as permission', 'permission.id', 'grant.permission_id')
      .select('scope.room_id').where('scope.user_id', 'in', ids)
      .where('permission.name', '=', 'room.view').execute();
    if (scopes.length > 0) {
      let query = trx.selectFrom('rooms').select('id as room_id')
        .where('is_private', '=', isPostgres() ? false : 0);
      if (!scopes.some((scope) => scope.room_id === null)) {
        query = query.where('id', 'in', [...new Set(scopes.map((scope) => scope.room_id))]);
      }
      await collect(query);
    }
  }
  if (roomIds.size === 0) return [];
  const rooms = await trx.selectFrom('rooms').select('id').where('id', 'in', [...roomIds]).execute();
  return rooms.map((room) => String(room.id)).sort();
}

async function resolveSubjectRooms(trx, ids, deviceScope, revokedIdentityChange = false) {
  assertAuthorityWriteTransaction(trx);
  const subjects = [...new Set(ids.map(String))];
  if (subjects.length === 0) return [];
  return await withOperationProtectedTableScope({
    reason: 'e2eeAuthoritySubjects.resolveSubjectRooms',
    tables: ['private_room_members', 'private_room_admission_authorizations', 'private_room_pending_self_removes'],
    actions: ['select']
  }, () => resolveLiveSubjectRooms(trx, subjects, deviceScope, revokedIdentityChange));
}

export async function resolveUserAuthorityRoomIdsInTransaction(trx, { userIds }) {
  return await resolveSubjectRooms(trx, userIds, false);
}

export async function resolveDeviceAuthorityRoomIdsInTransaction(trx, { deviceIds, revokedIdentityChange = false }) {
  return await resolveSubjectRooms(trx, deviceIds, true, revokedIdentityChange);
}

const ROOM_OPERATION_TABLES = Object.freeze([
  'private_room_pending_self_removes',
  'private_room_membership_event_effects',
  'private_room_create_admission_authorization_reservations',
  'private_room_membership_generation_counters',
  'private_room_membership_mutation_locks',
  'private_room_membership_operations',
  'private_room_owner_role_transitions'
]);

const ROOM_MEMBER_TABLES = Object.freeze([
  'private_room_members',
  'private_room_admission_authorizations'
]);

async function deleteRowsForRooms(trx, tableNames, roomIds) {
  const deleted = [];
  for (const tableName of tableNames) {
    const result = await trx.deleteFrom(tableName).where('room_id', 'in', roomIds).executeTakeFirst();
    deleted.push({ tableName, count: Number(result.numDeletedRows) });
  }
  return deleted;
}

export function deletePrivateRoomMembershipOperationRowsForRooms(trx, roomIds) {
  return deleteRowsForRooms(trx, ROOM_OPERATION_TABLES, roomIds);
}

export function deletePrivateRoomMemberAndAdmissionRowsForRooms(trx, roomIds) {
  return deleteRowsForRooms(trx, ROOM_MEMBER_TABLES, roomIds);
}

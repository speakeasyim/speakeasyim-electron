export function listPrivateRoomMembersForRooms(executor, roomIds) {
  return executor.selectFrom('private_room_members').select(['room_id', 'user_id'])
    .where('room_id', 'in', roomIds).execute();
}

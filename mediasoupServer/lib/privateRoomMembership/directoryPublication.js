import roomsDb from '../roomsDb.js';
import { sendRoomsChangedToUsers } from '../socketMessageUtils.js';

export async function publishCommittedPrivateRoomMembershipDirectory(roomId) {
  const members = await roomsDb.getPrivateRoomMembersForRoom(roomId);
  await sendRoomsChangedToUsers(members.map(member => member.userId), {
    reason: 'private-room-membership-changed'
  });
}

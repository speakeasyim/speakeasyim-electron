import { evaluateRoomAccess } from '../../conversationAccessService.js';

export async function canAccessPeerMediaStats(socket, roomId, peerId) {
  if (!socket?.user?.id || !roomId || !peerId) {
    return false;
  }

  const access = await evaluateRoomAccess({
    userId: socket.user.id,
    roomId,
    action: socket.peerId === peerId ? 'view' : 'moderate_media',
    surface: 'media_stats'
  });
  return access.allowed;
}

export async function canAccessConsumerMediaStats(socket, room, roomId, peerId) {
  const ownedGhostPeer = room?.screenShareWatch?.getGhostPeerById?.(socket, peerId) || null;
  if (ownedGhostPeer?.id === peerId) {
    return true;
  }
  return await canAccessPeerMediaStats(socket, roomId, peerId);
}

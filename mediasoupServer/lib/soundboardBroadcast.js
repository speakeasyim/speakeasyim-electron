import { evaluateRoomAccess } from './conversationAccessService.js';
import Logger from './Logger.js';
import { sendSocketMessage } from './socketMessageUtils.js';

const logger = new Logger('SoundboardBroadcast');

export function canonicalSoundboardPeerUserId(peerOrSocket) {
  const userId = peerOrSocket?.user?.id ?? null;
  return typeof userId === 'string' && userId ? userId : null;
}

function makeBroadcastResult({
  sent = false,
  skippedReason = null,
  errorMessage = null,
  userId = null,
  roomId = null,
  surface = null
}) {
  return { sent, skippedReason, errorMessage, userId, roomId, surface };
}


export function recordSoundboardBroadcastSkip({ userId = null, roomId = null, surface = null, skippedReason }) {
  const result = makeBroadcastResult({
    userId,
    roomId,
    surface,
    skippedReason
  });
  return result;
}

export async function sendSoundboardRoomBroadcast({ socket, userId, roomId, payload, surface }) {
  const normalizedUserId = typeof userId === 'string' ? userId : '';
  const base = {
    userId: normalizedUserId || null,
    roomId: roomId ?? null,
    surface: surface ?? null
  };
  if (!socket || socket.readyState !== 1) {
    const result = makeBroadcastResult({ ...base, skippedReason: 'socket_not_open' });
    return result;
  }
  if (!normalizedUserId) {
    const result = makeBroadcastResult({ ...base, skippedReason: 'missing_user_id' });
    return result;
  }
  let access;
  try {
    access = await evaluateRoomAccess({
      userId: normalizedUserId,
      roomId,
      action: 'view',
      surface
    });
  } catch (error) {
    logger.warn('Soundboard broadcast access check failed', { roomId, userId, surface, error: error?.message });
    const result = makeBroadcastResult({ ...base, skippedReason: 'access_check_failed', errorMessage: error?.message || String(error) });
    return result;
  }
  if (!access.allowed) {
    const result = makeBroadcastResult({ ...base, skippedReason: 'access_denied' });
    return result;
  }
  try {
    await sendSocketMessage(socket, payload);
    const result = makeBroadcastResult({ ...base, sent: true });
    return result;
  } catch (error) {
    if (logger.warn.enabled) {
      logger.warn('Failed to send soundboard broadcast', {
        socketId: socket?.id,
        roomId,
        userId: normalizedUserId,
        surface,
        error: error?.message
      });
    }
    const result = makeBroadcastResult({
      ...base,
      skippedReason: 'send_error',
      errorMessage: error?.message || String(error)
    });
    return result;
  }
}

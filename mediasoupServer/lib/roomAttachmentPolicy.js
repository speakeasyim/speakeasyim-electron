import { DEFAULT_ROOM_ATTACHMENT_MAX_PLAINTEXT_BYTES, attachmentCiphertextSize } from '../../shared/roomDtoContract.mjs';
import { getRuntimeConfigValue } from './runtimeConfig.js';

export const ROOM_ATTACHMENT_MAX_PLAINTEXT_BYTES_KEY = 'chat.attachments.maxPlaintextBytes';

export async function getRoomAttachmentMaxPlaintextBytes() {
  return getRuntimeConfigValue(
    ROOM_ATTACHMENT_MAX_PLAINTEXT_BYTES_KEY,
    DEFAULT_ROOM_ATTACHMENT_MAX_PLAINTEXT_BYTES
  );
}

export function evaluateRoomUploadPolicy(room, { byteSize, kind, serverMaxPlaintextBytes }) {
  const roomLimit = room.max_file_size;
  if (!Number.isSafeInteger(roomLimit) || roomLimit <= 0) throw new Error('Room upload policy requires a positive safe max_file_size');
  if (!Number.isSafeInteger(serverMaxPlaintextBytes) || serverMaxPlaintextBytes <= 0) throw new Error('Server upload policy requires a positive safe maximum');
  if (!Number.isSafeInteger(byteSize) || byteSize <= 0 || !['encrypted', 'forum'].includes(kind)) throw new Error('Upload policy requires a byte count and kind');
  if (room.allow_file_upload !== true && room.allow_file_upload !== 1) return 'disabled';
  const limit = Math.min(roomLimit, serverMaxPlaintextBytes);
  const allowedBytes = kind === 'encrypted' ? attachmentCiphertextSize(limit) : limit;
  return byteSize > allowedBytes ? 'too_large' : null;
}

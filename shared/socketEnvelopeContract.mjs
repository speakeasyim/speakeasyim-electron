import { parseSocketCallbackId } from './idFamilyContract.mjs';
import { ROOM_UPLOAD_CHUNK_BYTES } from './roomDtoContract.mjs';

export const SOCKET_REQUEST_ID_MAX_LENGTH = 256;
export const SOCKET_OUTBOUND_MESSAGE_MAX_BYTES = 4_500_000;
export const SOCKET_OUTBOUND_HIGH_WATER_BYTES = 8_000_000;
export const SOCKET_INBOUND_JSON_MAX_BYTES = 4_000_000;
export const SOCKET_MAX_PAYLOAD_BYTES = Math.max(SOCKET_INBOUND_JSON_MAX_BYTES, ROOM_UPLOAD_CHUNK_BYTES);
export const SOCKET_PENDING_FRAME_MAX_BYTES = SOCKET_MAX_PAYLOAD_BYTES + SOCKET_INBOUND_JSON_MAX_BYTES;
export const SOCKET_PENDING_FRAME_MAX_COUNT = 64;

export function assertSocketRequestId(value, label = 'socket request id') {
    if (value === undefined || value === null) {
        return null;
    }
    return parseSocketCallbackId(value, label);
}

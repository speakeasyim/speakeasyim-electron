import { ROOM_UPLOAD_CHUNK_BYTES } from './roomDtoContract.mjs';
import { isUuidId } from './idFamilyContract.mjs';

export const ROOM_UPLOAD_CHUNK_HEADER_BYTES = 21;
export const UPLOAD_CHUNK_REFUSAL_CODES = Object.freeze({ invalidChunk: 'UPLOAD_CHUNK_INVALID', invalidFile: 'UPLOAD_FILE_INVALID', socketBusy: 'UPLOAD_SOCKET_BUSY', sessionMissing: 'UPLOAD_SESSION_MISSING' });

function invalid(message) {
    return Object.assign(new Error(message), { code: UPLOAD_CHUNK_REFUSAL_CODES.invalidChunk });
}

export function encodeRoomUploadChunk({ kind, uploadId, chunkIndex, bytes }) {
    if (!['encrypted', 'forum'].includes(kind) || !isUuidId(uploadId)) throw invalid('Invalid upload chunk owner');
    if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > 0xffffffff) throw invalid('Invalid upload chunk index');
    if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > ROOM_UPLOAD_CHUNK_BYTES) throw invalid('Invalid upload chunk length');
    const frame = new Uint8Array(ROOM_UPLOAD_CHUNK_HEADER_BYTES + bytes.length);
    frame[0] = kind === 'encrypted' ? 0 : 1;
    const identity = uploadId.replaceAll('-', '');
    for (let index = 0; index < 16; index++) frame[index + 1] = Number.parseInt(identity.slice(index * 2, index * 2 + 2), 16);
    new DataView(frame.buffer).setUint32(17, chunkIndex, false);
    frame.set(bytes, ROOM_UPLOAD_CHUNK_HEADER_BYTES);
    return frame;
}

export function decodeRoomUploadChunk(frame) {
    if (!(frame instanceof Uint8Array) || frame.length <= ROOM_UPLOAD_CHUNK_HEADER_BYTES || frame.length > ROOM_UPLOAD_CHUNK_HEADER_BYTES + ROOM_UPLOAD_CHUNK_BYTES || frame[0] > 1) throw invalid('Invalid upload chunk frame');
    const hex = Array.from(frame.subarray(1, 17), byte => byte.toString(16).padStart(2, '0')).join('');
    const uploadId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    if (!isUuidId(uploadId)) throw invalid('Invalid upload chunk owner');
    return { kind: frame[0] === 0 ? 'encrypted' : 'forum', uploadId,
        chunkIndex: new DataView(frame.buffer, frame.byteOffset + 17, 4).getUint32(0, false), bytes: frame.subarray(ROOM_UPLOAD_CHUNK_HEADER_BYTES) };
}

export const UPLOAD_CHUNK_STORED_FIELDS = Object.freeze(['uploadId', 'chunkIndex']);
export const UPLOAD_CHUNK_REFUSED_FIELDS = Object.freeze(['uploadId', 'code', 'message']);

export function normalizeUploadChunkStoredDTO(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 2
        || typeof data.uploadId !== 'string' || !Number.isSafeInteger(data.chunkIndex) || data.chunkIndex < 0 || data.chunkIndex > 0xffffffff) return null;
    return { uploadId: data.uploadId, chunkIndex: data.chunkIndex };
}

export function normalizeUploadChunkRefusedDTO(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 3
        || typeof data.uploadId !== 'string' || typeof data.code !== 'string' || !data.code || typeof data.message !== 'string' || !data.message) return null;
    return { uploadId: data.uploadId, code: data.code, message: data.message };
}

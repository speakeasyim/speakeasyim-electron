import { ValidationRefusal } from '../clientRecordContract.js';
import { ROOM_UPLOAD_CHUNK_BYTES, ROOM_ATTACHMENT_CHUNK_PLAINTEXT_BYTES, attachmentChunkCount, attachmentCiphertextSize } from '../../../shared/roomDtoContract.mjs';

import { ATTACHMENT_MLS_METADATA_VERSION_V2, ATTACHMENT_MLS_METADATA_FIELDS_V2 } from './contracts.js';
export { ATTACHMENT_MLS_METADATA_VERSION_V2 };
export const ATTACHMENT_CHUNK_PLAINTEXT_BYTES = ROOM_ATTACHMENT_CHUNK_PLAINTEXT_BYTES;
export { attachmentChunkCount, attachmentCiphertextSize };

function encode(bytes) {
    let text = '';
    for (const byte of bytes) text += String.fromCharCode(byte);
    return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

function decode(text, size) {
    if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(text)) throw new ValidationRefusal('record_invalid', 'Invalid attachment key encoding');
    let binary;
    try {
        binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
    } catch {
        throw new ValidationRefusal('record_invalid', 'Invalid attachment key encoding');
    }
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    if (bytes.length !== size || encode(bytes) !== text) throw new ValidationRefusal('record_invalid', 'Invalid attachment key size');
    return bytes;
}

export function assertAttachmentStreamMetadata(metadata) {
    const fields = ATTACHMENT_MLS_METADATA_FIELDS_V2;
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)
        || Object.keys(metadata).length !== fields.length || fields.some(field => !Object.hasOwn(metadata, field))
        || metadata.version !== ATTACHMENT_MLS_METADATA_VERSION_V2) throw new ValidationRefusal('record_invalid', 'Invalid attachment stream metadata');
    for (const field of ['attachmentId', 'filename', 'mimeType']) if (typeof metadata[field] !== 'string' || !metadata[field]) throw new ValidationRefusal('record_invalid', `Invalid attachment ${field}`);
    if (metadata.messageId !== null && (typeof metadata.messageId !== 'string' || !metadata.messageId)) throw new ValidationRefusal('record_invalid', 'Invalid attachment messageId');
    if (metadata.ciphertextSize !== attachmentCiphertextSize(metadata.plaintextSize)) throw new ValidationRefusal('record_invalid', 'Attachment ciphertext size does not match');
    decode(metadata.attachmentKey, 32);
    decode(metadata.noncePrefix, 7);
    return metadata;
}

export async function createAttachmentStreamMetadata({ attachmentId, messageId, filename, mimeType, plaintextSize }) {
    const metadata = { version: ATTACHMENT_MLS_METADATA_VERSION_V2, attachmentId, messageId, filename, mimeType, plaintextSize,
        attachmentKey: encode(crypto.getRandomValues(new Uint8Array(32))), noncePrefix: encode(crypto.getRandomValues(new Uint8Array(7))),
        ciphertextSize: attachmentCiphertextSize(plaintextSize) };
    assertAttachmentStreamMetadata(metadata);
    return metadata;
}

function nonce(metadata, chunkIndex) {
    const count = attachmentChunkCount(metadata.plaintextSize);
    if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= count) throw new Error('Invalid attachment chunk index');
    const iv = new Uint8Array(12);
    iv.set(decode(metadata.noncePrefix, 7));
    new DataView(iv.buffer).setUint32(7, chunkIndex, false);
    iv[11] = chunkIndex === count - 1 ? 1 : 0;
    return iv;
}

export async function* encryptAttachmentFile(file, metadata) {
    assertAttachmentStreamMetadata(metadata);
    if (file.size !== metadata.plaintextSize) throw new Error('Attachment file size does not match');
    const key = await crypto.subtle.importKey('raw', decode(metadata.attachmentKey, 32), 'AES-GCM', false, ['encrypt']);
    for (let index = 0; index < attachmentChunkCount(file.size); index++) {
        const bytes = await file.slice(index * ATTACHMENT_CHUNK_PLAINTEXT_BYTES, (index + 1) * ATTACHMENT_CHUNK_PLAINTEXT_BYTES).arrayBuffer();
        yield new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce(metadata, index) }, key, bytes));
    }
}

export async function* decryptAttachmentStream(stream, metadata) {
    assertAttachmentStreamMetadata(metadata);
    const key = await crypto.subtle.importKey('raw', decode(metadata.attachmentKey, 32), 'AES-GCM', false, ['decrypt']);
    let index = 0, received = 0, filled = 0;
    let chunk = new Uint8Array(Math.min(ROOM_UPLOAD_CHUNK_BYTES, metadata.ciphertextSize));
    for await (const input of stream) {
        if (!(input instanceof Uint8Array)) throw new Error('Attachment response must contain bytes');
        received += input.byteLength;
        if (received > metadata.ciphertextSize) throw new Error('Attachment ciphertext exceeds its declared size');
        let offset = 0;
        while (offset < input.length) {
            const length = Math.min(chunk.length - filled, input.length - offset);
            chunk.set(input.subarray(offset, offset + length), filled);
            filled += length; offset += length;
            if (filled === chunk.length) {
                yield new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce(metadata, index) }, key, chunk));
                index++; filled = 0;
                const remaining = metadata.ciphertextSize - index * ROOM_UPLOAD_CHUNK_BYTES;
                chunk = new Uint8Array(Math.min(ROOM_UPLOAD_CHUNK_BYTES, Math.max(0, remaining)));
            }
        }
    }
    if (received !== metadata.ciphertextSize || filled !== 0 || index !== attachmentChunkCount(metadata.plaintextSize)) throw new Error('Attachment ciphertext is truncated');
}

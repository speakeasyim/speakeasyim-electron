import { ROOM_UPLOAD_CHUNK_BYTES } from '../../../../shared/roomDtoContract.mjs';
import { UPLOAD_CHUNK_REFUSAL_CODES } from '../../../../shared/roomUploadChunkContract.mjs';
import { deleteBlob, releaseStagingBlob } from '../../fileBlobStore.js';
import Logger from '../../Logger.js';
const logger = new Logger('forumUploadSession');
export const FORUM_UPLOAD_SESSION_TTL_MS = 180000;

function normalizeId(value, label) {
    const normalized = (value ?? '');
    if (!normalized) {
        throw new Error(`${label} is required`);
    }
    return normalized;
}

export function bindForumFileUploadSession(socket, session) {
    socket.retiringForumUploadSessions ??= new Map();
    socket.activeForumUploadSession = session;
    socket.pendingForumUploadId = session.uploadId;
    refreshForumFileUploadSession(socket, session);
}

export function refreshForumFileUploadSession(socket, session) {
    if (session.expiryTimer !== null) clearTimeout(session.expiryTimer);
    session.expiresAtMs = Date.now() + FORUM_UPLOAD_SESSION_TTL_MS;
    session.expiryTimer = setTimeout(
        () => { void retireForumFileUploadSession(socket, session.uploadId).catch(error => logger.error('Failed to retire forum upload', error)); },
        session.expiresAtMs - Date.now()
    );
    session.expiryTimer.unref?.();
}

export function clearForumFileUploadSession(socket, uploadId = null) {
    if (uploadId === null && socket) {
        delete socket.terminalForumUploadSession;
    }
    const session = socket?.activeForumUploadSession || null;
    if (!session || (uploadId !== null && session.uploadId !== uploadId)) {
        const retiring = socket?.retiringForumUploadSessions;
        if (uploadId !== null) return retiring?.get(uploadId) ?? Promise.resolve(false);
        return retiring?.size ? Promise.all([...retiring.values()]).then(() => false) : Promise.resolve(false);
    }
    clearTimeout(session.expiryTimer);
    session.expiryTimer = null;
    if (socket.pendingForumUploadId === session.uploadId) {
        delete socket.pendingForumUploadId;
    }
    delete socket.activeForumUploadSession;
    const retirement = (async () => {
        await session.work;
        try {
            if (session.blobId) {
                if (session.adopted) releaseStagingBlob(session.blobId);
                else await deleteBlob(session.blobId);
            }
        } finally {
            if (session.blobId) releaseStagingBlob(session.blobId);
            session.reservation?.release();
            session.validation = null;
            session.binaryPromise = null;
        }
        return true;
    })();
    socket.retiringForumUploadSessions ??= new Map();
    socket.retiringForumUploadSessions.set(session.uploadId, retirement);
    void retirement.then(() => socket.retiringForumUploadSessions.delete(session.uploadId), () => socket.retiringForumUploadSessions.delete(session.uploadId));
    return retirement;
}

export function retireForumFileUploadSession(socket, uploadId) {
    const session = socket?.activeForumUploadSession || null;
    if (!session || session.uploadId !== uploadId) {
        return socket?.retiringForumUploadSessions?.get(uploadId) ?? Promise.resolve(false);
    }
    const receipt = { uploadId: session.uploadId, userId: session.userId, disposition: 'disposed' };
    const retirement = clearForumFileUploadSession(socket, uploadId);
    socket.terminalForumUploadSession = receipt;
    return retirement;
}

export function requireActiveForumUploadSession(socket, uploadId, userId) {
    const normalizedUploadId = normalizeId(uploadId, 'forum uploadId');
    const session = socket?.activeForumUploadSession || null;
    if (
        !session ||
        session.uploadId !== normalizedUploadId ||
        session.userId !== String(userId)
    ) {
        throw Object.assign(new Error('Forum attachment upload session is not active on this socket'), { code: UPLOAD_CHUNK_REFUSAL_CODES.invalidChunk });
    }
    if (Date.now() >= session.expiresAtMs) {
        void retireForumFileUploadSession(socket, normalizedUploadId).catch(error => logger.error('Failed to retire expired forum upload', error));
        throw Object.assign(new Error('Forum attachment upload session expired'), { code: UPLOAD_CHUNK_REFUSAL_CODES.invalidChunk });
    }
    return session;
}

export function claimForumFileUploadBinary(socket, binaryData, userId, chunkIndex) {
    const uploadId = socket?.pendingForumUploadId;
    const session = requireActiveForumUploadSession(socket, uploadId, userId);
    const byteLength = Number(binaryData?.length ?? binaryData?.byteLength);
    if (
        !Number.isSafeInteger(byteLength) ||
        byteLength <= 0 ||
        session.stored || chunkIndex !== session.nextChunkIndex ||
        byteLength !== Math.min(ROOM_UPLOAD_CHUNK_BYTES, session.size - session.writtenBytes)
    ) {
        void retireForumFileUploadSession(socket, session.uploadId).catch(error => logger.error('Failed to retire invalid forum upload', error));
        throw Object.assign(new Error('Forum attachment chunk index or size does not match'), { code: UPLOAD_CHUNK_REFUSAL_CODES.invalidChunk });
    }
    return session;
}

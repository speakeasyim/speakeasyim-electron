import { Readable } from 'node:stream';
import { readBlobChunks } from '../../lib/fileBlobStore.js';
import { CONVERSATION_ACCESS_DENIED_CODE } from '../../../shared/e2eeDeliveryContract.mjs';
import { httpIdValidation } from './shared/httpValidation.js';
import { sendConversationAccessDenied } from './shared/roomAccess.js';
import { parseSequenceIdText, parseUuidId } from '../../../shared/idFamilyContract.mjs';
    import { requireAuth } from '../../lib/authMiddleware.js';
import { getEncryptedFileAttachmentDownload } from '../../lib/e2eeDelivery/attachments.js';
import {
  E2EE_DOWNLOAD_PROOF_INVALID_CODE,
  ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_HEADER_FIELDS
} from '../../lib/e2eeDelivery/attachmentDownloadProof.js';
import { memoizedImport } from './shared/memoizedImport.js';
import { RATE_LIMIT_POLICY_IDS } from '../../lib/rateLimitPolicies.js';
import { createHttpRateLimitPreHandler } from '../../lib/rateLimitService.js';

const loadFileHandler = memoizedImport(async () => (await import('../../lib/fileHandler.js')).default);

const E2EE_DOWNLOAD_PROOF_FIELDS = ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_HEADER_FIELDS;
const E2EE_DOWNLOAD_BAD_REQUEST_CODES = new Set([
    'E2EE_DOWNLOAD_HEADERS_MISSING',
    'E2EE_DOWNLOAD_HEADERS_MALFORMED'
]);
const E2EE_DOWNLOAD_UNAUTHORIZED_CODES = new Set([
    'E2EE_DOWNLOAD_TICKET_INVALID',
    E2EE_DOWNLOAD_PROOF_INVALID_CODE
]);
const E2EE_DOWNLOAD_FORBIDDEN_CODES = new Set([
    CONVERSATION_ACCESS_DENIED_CODE,
    'E2EE_PRIVATE_ROOM_GENERATION_STALE',
    'E2EE_LOCAL_IDENTITY_RECOVERY_REQUIRED',
    'E2EE_DEVICE_REVOKED',
    'E2EE_DEVICE_STALE_GENERATION',
    'E2EE_DEVICE_ROOT_MISMATCH'
]);
const E2EE_DOWNLOAD_NOT_FOUND_CODES = new Set([
    'E2EE_ATTACHMENT_NOT_FOUND'
]);
const E2EE_DOWNLOAD_SUSPICIOUS_CODES = new Set([
    'E2EE_DOWNLOAD_HEADERS_MALFORMED',
    E2EE_DOWNLOAD_PROOF_INVALID_CODE
]);

function createE2eeDownloadHttpError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

function requireE2eeDownloadHeader(headers, name) {
    const value = headers[name.toLowerCase()];
    if (Array.isArray(value)) {
        throw createE2eeDownloadHttpError('E2EE_DOWNLOAD_HEADERS_MALFORMED', `${name} must be a single header`);
    }
    if (typeof value !== 'string' || !value.trim()) {
        throw createE2eeDownloadHttpError('E2EE_DOWNLOAD_HEADERS_MISSING', `${name} is required`);
    }
    return value.trim();
}

function assertE2eeDownloadProofShape(proof) {
    if (!proof || typeof proof !== 'object' || Array.isArray(proof)) {
        throw createE2eeDownloadHttpError('E2EE_DOWNLOAD_HEADERS_MALFORMED', 'X-E2EE-Download-Proof is malformed');
    }
    const actual = Object.keys(proof).sort();
    const expected = [...E2EE_DOWNLOAD_PROOF_FIELDS].sort();
    if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
        throw createE2eeDownloadHttpError('E2EE_DOWNLOAD_HEADERS_MALFORMED', 'X-E2EE-Download-Proof shape is invalid');
    }
}

function parseE2eeDownloadProofHeader(value) {
    try {
        const decoded = Buffer.from(value, 'base64url').toString('utf8');
        if (Buffer.from(decoded, 'utf8').toString('base64url') !== value) {
            throw new Error('proof is not canonical base64url');
        }
        const proof = JSON.parse(decoded);
        assertE2eeDownloadProofShape(proof);
        return proof;
    } catch (error) {
        if (error?.code === 'E2EE_DOWNLOAD_HEADERS_MALFORMED') {
            throw error;
        }
        throw createE2eeDownloadHttpError('E2EE_DOWNLOAD_HEADERS_MALFORMED', 'X-E2EE-Download-Proof is malformed');
    }
}

function mapE2eeDownloadErrorStatus(error) {
    const code = typeof error?.code === 'string' ? error.code : '';
    if (E2EE_DOWNLOAD_BAD_REQUEST_CODES.has(code)) {
        return 400;
    }
    if (E2EE_DOWNLOAD_UNAUTHORIZED_CODES.has(code)) {
        return 401;
    }
    if (E2EE_DOWNLOAD_FORBIDDEN_CODES.has(code)) {
        return 403;
    }
    if (E2EE_DOWNLOAD_NOT_FOUND_CODES.has(code)) {
        return 404;
    }
    return 500;
}

function createBlobDownloadStream(blobId, request, reply, message) {
    const stream = Readable.from(readBlobChunks(blobId));
    stream.once('error', error => {
        if (reply.raw.headersSent && !request.raw.aborted) {
            request.log.error({ err: error }, message);
        }
    });
    return stream;
}

export function buildApiDownloadRoutes({
    requireAuthHandler = requireAuth,
    getEncryptedDownload = getEncryptedFileAttachmentDownload
} = {}) {
  return async function apiDownloadRoutes(fastify) {
    const assetReadRateLimitPreHandler = createHttpRateLimitPreHandler(
        RATE_LIMIT_POLICY_IDS.HTTP_ASSET_READ
    );
    // Secure file download endpoint with proper security headers
    fastify.get('/files/:fileId/download/:filename', {
        preValidation: httpIdValidation({ 'params.fileId': parseSequenceIdText }),
        preHandler: [requireAuthHandler, assetReadRateLimitPreHandler]
    }, async (request, reply) => {
        try {
            const fileHandler = await loadFileHandler();
            const { fileId, filename: _filename } = request.params;
            const userId = request.user.id;

            // Get file from database with permission checking
            const fileResult = await fileHandler.getFileAttachment(parseInt(fileId), userId, false);

            // Handle error responses with proper HTTP status codes
            if (fileResult?.error) {
                reply.code(fileResult.code).send({ error: fileResult.message });
                return;
            }

            if (!fileResult) {
                reply.code(500).send({ error: 'Unexpected error retrieving file' });
                return;
            }

            const fileRecord = fileResult;

            const originalFilename = fileRecord.file_name;
            if (typeof originalFilename !== 'string' || originalFilename.trim().length === 0) {
                throw new Error('File attachment record missing canonical file_name');
            }

            console.log('📁 Download - fileId:', fileId, 'fileName:', originalFilename);

            // Sanitize filename for Content-Disposition header (remove quotes, control chars, etc.)
            const safeFilename = originalFilename
                .replace(/["\\\r\n;]/g, '') // Remove quotes, backslashes, newlines, semicolons
                .replace(/[^\x20-\x7E]/g, '') // Remove non-printable ASCII
                .substring(0, 255); // Limit length

            // Get actual MIME type from database (don't lie about content type)
            const actualMimeType = fileRecord.file_type || 'application/octet-stream';

            console.log('📁 Download - using filename:', safeFilename, 'MIME type:', actualMimeType);

            // Security headers per recommendations
            reply.headers({
                'Content-Disposition': `attachment; filename="${safeFilename}"`,
                'Content-Type': actualMimeType, // Use actual MIME type (don't lie)
                'X-Content-Type-Options': 'nosniff', // Prevent MIME sniffing
                'X-Frame-Options': 'DENY',
                'X-XSS-Protection': '1; mode=block',
                'Cache-Control': 'private, no-cache, no-store, must-revalidate',
                'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", // Very strict CSP
                'Content-Length': Number(fileRecord.file_size),
                'Pragma': 'no-cache',
                'Expires': '0',
                'Referrer-Policy': 'no-referrer'
            });

            return reply.send(createBlobDownloadStream(fileRecord.blob_id, request, reply, 'Forum attachment stream failed'));

        } catch (error) {
            console.error('File download error:', error);
            reply.code(500).send({ error: 'File download failed' });
        }
    });

    fastify.get('/e2ee/files/:attachmentId/download', {
        preValidation: httpIdValidation({ 'params.attachmentId': parseUuidId, 'headers.x-e2ee-requester-device-id': parseUuidId, 'headers.x-e2ee-download-ticket': parseUuidId }),
        preHandler: [requireAuthHandler, assetReadRateLimitPreHandler]
    }, async (request, reply) => {
        try {
            const ticket = requireE2eeDownloadHeader(request.headers, 'X-E2EE-Download-Ticket');
            const requesterDeviceId = requireE2eeDownloadHeader(request.headers, 'X-E2EE-Requester-Device-Id');
            const proof = parseE2eeDownloadProofHeader(
                requireE2eeDownloadHeader(request.headers, 'X-E2EE-Download-Proof')
            );
            const file = await getEncryptedDownload({
                userId: request.user.id,
                attachmentId: request.params.attachmentId,
                ticket,
                requesterDeviceId,
                proof
            });

            reply.headers({
                'Content-Type': 'application/octet-stream',
                'Content-Length': file.ciphertextSize,
                'X-Content-Type-Options': 'nosniff',
                'X-Frame-Options': 'DENY',
                'Cache-Control': 'private, no-cache, no-store, must-revalidate',
                'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
                'Pragma': 'no-cache',
                'Expires': '0',
                'Referrer-Policy': 'no-referrer'
            });
            return reply.send(createBlobDownloadStream(file.blobId, request, reply, 'Encrypted attachment stream failed'));
        } catch (error) {
            const status = mapE2eeDownloadErrorStatus(error);
            if (status >= 500) {
                request.log.error({ err: error }, 'Encrypted attachment download failed');
            } else {
                const rejection = {
                    code: error?.code || 'E2EE_DOWNLOAD_ERROR',
                    attachmentId: request.params.attachmentId,
                    userId: request.user?.id || null
                };
                if (E2EE_DOWNLOAD_SUSPICIOUS_CODES.has(error?.code)) {
                    request.log.warn(rejection, 'Encrypted attachment download rejected');
                } else {
                    request.log.debug(rejection, 'Encrypted attachment download rejected');
                }
            }
            if (error?.code === CONVERSATION_ACCESS_DENIED_CODE) {
                sendConversationAccessDenied(reply, error);
                return;
            }
            reply.code(status).send({
                code: status >= 500 ? 'E2EE_DOWNLOAD_ERROR' : error.code,
                error: status >= 500 ? 'Encrypted attachment download failed' : error.message
            });
        }
    });
  };
}

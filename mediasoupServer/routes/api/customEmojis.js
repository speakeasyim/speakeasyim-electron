import { UPLOAD_DESTINATIONS } from '../../lib/uploads/uploadStorageAdmission.js';
import { stageMultipartUpload, sendUploadRefusal } from '../../lib/uploads/multipartUpload.js';
import { httpIdValidation } from './shared/httpValidation.js';
import { parseSequenceIdText } from '../../../shared/idFamilyContract.mjs';
// Custom emoji management routes: catalog listing, content serving with ETag
// caching, and manage-gated create/rename/delete with realtime catalog
// broadcast. Registered by the parent apiRoutes plugin with no prefix
// (inherits /api).
import { requireAuth } from '../../lib/authMiddleware.js';
import { createPermissionChecker } from '../../lib/rbac.js';
import { hasElevatedAdminAccess } from '../../lib/middleware/adminAuth.js';
import { logEvent } from '../../lib/auditDb.js';
import { RATE_LIMIT_POLICY_IDS } from '../../lib/rateLimitPolicies.js';
import { createHttpRateLimitPreHandler } from '../../lib/rateLimitService.js';
import { memoizedImport } from './shared/memoizedImport.js';
import { loadPeerRealtimeDependencies } from './shared/realtimeDeps.js';

const loadCustomEmojiService = memoizedImport(() => import('../../lib/customEmojiService.js'));

export function buildCustomEmojiRoutes({ requireAuthHandler = requireAuth } = {}) {
  return async function customEmojiRoutes(fastify) {
    const permChecker = createPermissionChecker({ cacheMode: 'shared' });
    const assetReadRateLimitPreHandler = createHttpRateLimitPreHandler(
        RATE_LIMIT_POLICY_IDS.HTTP_ASSET_READ
    );
    const assetWriteRateLimitPreHandler = createHttpRateLimitPreHandler(
        RATE_LIMIT_POLICY_IDS.HTTP_ASSET_WRITE
    );

    const customEmojiFileExtension = (mimeType) => {
        switch (String(mimeType || '').toLowerCase()) {
        case 'image/png':
            return 'png';
        case 'image/jpeg':
            return 'jpg';
        case 'image/gif':
            return 'gif';
        case 'image/webp':
            return 'webp';
        default:
            return 'img';
        }
    };

    const customEmojiContentDisposition = (emoji) => {
        const extension = customEmojiFileExtension(emoji?.mimeType);
        const emojiId = Number(emoji?.id);
        const safeId = Number.isInteger(emojiId) && emojiId > 0 ? emojiId : 'asset';
        return `inline; filename="emoji-${safeId}.${extension}"`;
    };

    const mapCustomEmojiErrorToResponse = async (error, defaultStatusCode = 500) => {
        const { CustomEmojiValidationError } = await loadCustomEmojiService();

        if (error instanceof CustomEmojiValidationError) {
            return {
                statusCode: error.statusCode || 400,
                payload: {
                    code: error.code || 'CUSTOM_EMOJI_VALIDATION_ERROR',
                    error: error.message,
                    details: error.details || null
                }
            };
        }

        if (error?.code === '23505' || /unique/i.test(String(error?.message || ''))) {
            return {
                statusCode: 409,
                payload: {
                    code: 'EMOJI_SHORTCODE_EXISTS',
                    error: 'Custom emoji shortcode already exists'
                }
            };
        }

        return {
            statusCode: defaultStatusCode,
            payload: {
                code: 'CUSTOM_EMOJI_ERROR',
                error: 'Custom emoji operation failed'
            }
        };
    };

    const broadcastCustomEmojiCatalogUpdate = async () => {
        const { peerConnections, sendSocketMessage } = await loadPeerRealtimeDependencies();

        for (const peerInfo of peerConnections.values()) {
            const socket = peerInfo?.socket;
            if (socket && socket.readyState === 1) {
                sendSocketMessage(socket, {
                    event: 'customEmojiCatalogUpdated',
                    data: {}
                }).catch(() => {});
            }
        }
    };

    fastify.get('/custom-emojis', {
        preHandler: [requireAuthHandler, assetReadRateLimitPreHandler]
    }, async (request, reply) => {
        try {
            const customEmojiService = await loadCustomEmojiService();
            const {
                getCustomEmojiPolicy,
                isCustomEmojiFeatureEnabled,
                listCustomEmojis,
                toCustomEmojiResponse
            } = customEmojiService;
            const [featureEnabled, policy, isAdmin, hasEmojiPerm] = await Promise.all([
                isCustomEmojiFeatureEnabled(),
                getCustomEmojiPolicy(),
                hasElevatedAdminAccess(request.user.id, request.user),
                permChecker.can(request.user.id, 'chat.customEmoji.manage')
            ]);
            const canManage = isAdmin || hasEmojiPerm;
            const emojis = featureEnabled ? await listCustomEmojis() : [];

            const serialized = emojis.map(toCustomEmojiResponse);

            reply.send({
                enabled: featureEnabled,
                canManage,
                policy: canManage ? policy : null,
                emojis: featureEnabled ? serialized : []
            });
        } catch (error) {
            request.log.error({ err: error }, 'Failed to list custom emojis');
            reply.code(500).send({
                code: 'CUSTOM_EMOJI_LIST_FAILED',
                error: 'Failed to list custom emojis'
            });
        }
    });

    fastify.get('/custom-emojis/:emojiId/content', {
        preValidation: httpIdValidation({ 'params.emojiId': parseSequenceIdText }),
        preHandler: [requireAuthHandler, assetReadRateLimitPreHandler]
    }, async (request, reply) => {
        const customEmojiService = await loadCustomEmojiService();
        const { getCustomEmojiById, isCustomEmojiFeatureEnabled, normalizeCustomEmojiId } = customEmojiService;
        const emojiId = normalizeCustomEmojiId(request.params.emojiId);
        if (!emojiId) {
            reply.code(400).send({
                code: 'EMOJI_ID_INVALID',
                error: 'emojiId must be a positive integer'
            });
            return;
        }

        try {
            const featureEnabled = await isCustomEmojiFeatureEnabled();
            if (!featureEnabled) {
                reply.code(404).send({
                    code: 'EMOJI_FEATURE_DISABLED',
                    error: 'Custom emoji feature is disabled'
                });
                return;
            }

            const emoji = await getCustomEmojiById(emojiId);

            if (!emoji) {
                reply.code(404).send({
                    code: 'EMOJI_NOT_FOUND',
                    error: 'Custom emoji not found'
                });
                return;
            }

            const etag = `"${emoji.contentHash}"`;
            const rawIfNoneMatch = String(request.headers['if-none-match'] || '');
            const etagMatches = rawIfNoneMatch
                .split(',')
                .map((entry) => entry.trim())
                .includes(etag);

            if (etagMatches) {
                reply.code(304).send();
                return;
            }

            const emojiWithData = await getCustomEmojiById(emojiId, { includeData: true });
            if (!emojiWithData) {
                reply.code(404).send({
                    code: 'EMOJI_NOT_FOUND',
                    error: 'Custom emoji not found'
                });
                return;
            }

            const imageBuffer = Buffer.isBuffer(emojiWithData.imageData)
                ? emojiWithData.imageData
                : Buffer.from(emojiWithData.imageData || []);

            reply
                .header('Content-Type', emojiWithData.mimeType)
                .header('Content-Length', String(imageBuffer.length))
                .header('Cache-Control', 'private, max-age=300')
                .header('Content-Disposition', customEmojiContentDisposition(emojiWithData))
                .header('Content-Security-Policy', "default-src 'none'")
                .header('X-Content-Type-Options', 'nosniff')
                .header('ETag', etag)
                .send(imageBuffer);
        } catch (error) {
            request.log.error({ err: error }, 'Failed to load custom emoji content');
            reply.code(500).send({
                code: 'CUSTOM_EMOJI_CONTENT_FAILED',
                error: 'Failed to load custom emoji content'
            });
        }
    });

    fastify.post('/custom-emojis', {
        preHandler: [requireAuthHandler, assetWriteRateLimitPreHandler, async (req, rep) => {
            const canManage = await permChecker.can(req.user.id, 'chat.customEmoji.manage');
            const isAdmin = await hasElevatedAdminAccess(req.user.id, req.user);
            if (!canManage && !isAdmin) {
                return rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        const customEmojiService = await loadCustomEmojiService();
        const {
            createCustomEmojiWithQuota,
            getCustomEmojiPolicy,
            isCustomEmojiFeatureEnabled,
            isValidCustomEmojiBinary,
            normalizeCustomEmojiMimeType,
            normalizeCustomEmojiShortcode,
            toCustomEmojiResponse
        } = customEmojiService;
        let staged;
        try {
            const featureEnabled = await isCustomEmojiFeatureEnabled();
            if (!featureEnabled) {
                reply.code(503).send({
                    code: 'EMOJI_FEATURE_DISABLED',
                    error: 'Custom emoji feature is disabled'
                });
                return;
            }

            const policy = await getCustomEmojiPolicy();
            if (typeof request.file !== 'function') {
                reply.code(500).send({
                    code: 'EMOJI_UPLOAD_UNAVAILABLE',
                    error: 'Multipart upload support is not available'
                });
                return;
            }

            staged = await stageMultipartUpload(request, { destination: UPLOAD_DESTINATIONS.databaseAsset, fileField: 'emoji', textFields: ['shortcode'], maxFileBytes: policy.maxAssetSizeBytes });
            const upload = staged;
            const shortcode = normalizeCustomEmojiShortcode(upload.fields.shortcode);
            const normalizedMimeType = normalizeCustomEmojiMimeType(upload.mimetype);
            const imageBuffer = await upload.readAll();
            if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
                reply.code(400).send({
                    code: 'EMOJI_FILE_INVALID',
                    error: 'Uploaded custom emoji is empty'
                });
                return;
            }

            if (imageBuffer.length > policy.maxAssetSizeBytes) {
                reply.code(413).send({
                    code: 'EMOJI_FILE_TOO_LARGE',
                    error: 'Uploaded custom emoji exceeds configured maximum asset size',
                    policy,
                    fileSize: imageBuffer.length
                });
                return;
            }

            if (!isValidCustomEmojiBinary(normalizedMimeType, imageBuffer)) {
                reply.code(400).send({
                    code: 'EMOJI_MIME_MISMATCH',
                    error: 'Uploaded file content does not match the declared image type'
                });
                return;
            }

            const created = await createCustomEmojiWithQuota({
                policy,
                shortcode,
                originalFileName: upload.filename,
                mimeType: normalizedMimeType,
                fileSize: imageBuffer.length,
                imageData: imageBuffer,
                createdBy: request.user.id
            });

            await logEvent({
                actorId: request.user.id,
                action: 'CUSTOM_EMOJI_CREATE',
                targetType: 'custom_emoji',
                targetId: String(created.id),
                data: {
                    shortcode: created.shortcode,
                    fileSize: created.fileSize,
                    mimeType: created.mimeType
                }
            });

            // Broadcast catalog update to all connected clients
            try {
                await broadcastCustomEmojiCatalogUpdate();
            } catch (broadcastErr) {
                request.log.warn({ err: broadcastErr }, 'Failed to broadcast custom emoji catalog update');
            }

            reply.code(201).send({
                success: true,
                policy,
                emoji: toCustomEmojiResponse(created)
            });
        } catch (error) {
            if (sendUploadRefusal(reply, error)) return;

            const mapped = await mapCustomEmojiErrorToResponse(error);
            request.log.error({ err: error }, 'Failed to create custom emoji');
            reply.code(mapped.statusCode).send(mapped.payload);
        } finally {
            await staged?.dispose();
        }
    });

    fastify.patch('/custom-emojis/:emojiId', {
        preValidation: httpIdValidation({ 'params.emojiId': parseSequenceIdText }),
        preHandler: [requireAuthHandler, assetWriteRateLimitPreHandler, async (req, rep) => {
            const canManage = await permChecker.can(req.user.id, 'chat.customEmoji.manage');
            const isAdmin = await hasElevatedAdminAccess(req.user.id, req.user);
            if (!canManage && !isAdmin) {
                return rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        const customEmojiService = await loadCustomEmojiService();
        const {
            getCustomEmojiById,
            isCustomEmojiFeatureEnabled,
            normalizeCustomEmojiId,
            normalizeCustomEmojiShortcode,
            toCustomEmojiResponse,
            updateCustomEmojiShortcode
        } = customEmojiService;
        const emojiId = normalizeCustomEmojiId(request.params.emojiId);
        if (!emojiId) {
            reply.code(400).send({
                code: 'EMOJI_ID_INVALID',
                error: 'emojiId must be a positive integer'
            });
            return;
        }

        try {
            const featureEnabled = await isCustomEmojiFeatureEnabled();
            if (!featureEnabled) {
                reply.code(503).send({
                    code: 'EMOJI_FEATURE_DISABLED',
                    error: 'Custom emoji feature is disabled'
                });
                return;
            }

            const shortcode = normalizeCustomEmojiShortcode(request.body?.shortcode);
            const existing = await getCustomEmojiById(emojiId);

            if (!existing) {
                reply.code(404).send({
                    code: 'EMOJI_NOT_FOUND',
                    error: 'Custom emoji not found'
                });
                return;
            }

            const updated = await updateCustomEmojiShortcode(emojiId, shortcode);
            if (!updated) return reply.code(404).send({ code: 'EMOJI_NOT_FOUND', error: 'Custom emoji not found' });
            await logEvent({
                actorId: request.user.id,
                action: 'CUSTOM_EMOJI_UPDATE',
                targetType: 'custom_emoji',
                targetId: String(emojiId),
                data: {
                    previousShortcode: existing.shortcode,
                    shortcode: updated?.shortcode || shortcode
                }
            });

            // Broadcast catalog update to all connected clients
            try {
                await broadcastCustomEmojiCatalogUpdate();
            } catch (broadcastErr) {
                request.log.warn({ err: broadcastErr }, 'Failed to broadcast custom emoji catalog update');
            }

            reply.send({
                success: true,
                emoji: toCustomEmojiResponse(updated)
            });
        } catch (error) {
            const mapped = await mapCustomEmojiErrorToResponse(error);
            request.log.error({ err: error }, 'Failed to update custom emoji');
            reply.code(mapped.statusCode).send(mapped.payload);
        }
    });

    fastify.post('/custom-emojis/:emojiId/restore', {
        preValidation: httpIdValidation({ 'params.emojiId': parseSequenceIdText }),
        preHandler: [requireAuthHandler, assetWriteRateLimitPreHandler, async (req, rep) => {
            const canManage = await permChecker.can(req.user.id, 'chat.customEmoji.manage');
            const isAdmin = await hasElevatedAdminAccess(req.user.id, req.user);
            if (!canManage && !isAdmin) return rep.code(403).send({ error: 'Forbidden' });
        }]
    }, async (request, reply) => {
        try {
            const { restoreCustomEmoji, getCustomEmojiPolicy, toCustomEmojiResponse, normalizeCustomEmojiId, isCustomEmojiFeatureEnabled } = await loadCustomEmojiService();
            const emojiId = normalizeCustomEmojiId(request.params.emojiId);
            if (!emojiId) return reply.code(400).send({ code: 'EMOJI_ID_INVALID', error: 'emojiId must be a positive integer' });
            if (!await isCustomEmojiFeatureEnabled()) return reply.code(503).send({ code: 'EMOJI_FEATURE_DISABLED', error: 'Custom emoji feature is disabled' });
            const emoji = await restoreCustomEmoji(emojiId, await getCustomEmojiPolicy());
            if (!emoji) return reply.code(404).send({ code: 'EMOJI_NOT_FOUND', error: 'Custom emoji not found' });
            await logEvent({ actorId: request.user.id, action: 'CUSTOM_EMOJI_RESTORE', targetType: 'custom_emoji', targetId: String(emojiId) });
            reply.send({ success: true, emoji: toCustomEmojiResponse(emoji) });
            try {
                await broadcastCustomEmojiCatalogUpdate();
            } catch (error) {
                request.log.error({ err: error }, 'Custom emoji restore publication failed after commit');
            }
        } catch (error) {
            const mapped = await mapCustomEmojiErrorToResponse(error);
            reply.code(mapped.statusCode).send(mapped.payload);
        }
    });

    fastify.delete('/custom-emojis/:emojiId', {
        preValidation: httpIdValidation({ 'params.emojiId': parseSequenceIdText }),
        preHandler: [requireAuthHandler, assetWriteRateLimitPreHandler, async (req, rep) => {
            const canManage = await permChecker.can(req.user.id, 'chat.customEmoji.manage');
            const isAdmin = await hasElevatedAdminAccess(req.user.id, req.user);
            if (!canManage && !isAdmin) {
                return rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        const customEmojiService = await loadCustomEmojiService();
        const {
            deleteCustomEmoji,
            getCustomEmojiById,
            isCustomEmojiFeatureEnabled,
            normalizeCustomEmojiId
        } = customEmojiService;
        const emojiId = normalizeCustomEmojiId(request.params.emojiId);
        if (!emojiId) {
            reply.code(400).send({
                code: 'EMOJI_ID_INVALID',
                error: 'emojiId must be a positive integer'
            });
            return;
        }

        try {
            const featureEnabled = await isCustomEmojiFeatureEnabled();
            if (!featureEnabled) {
                reply.code(503).send({
                    code: 'EMOJI_FEATURE_DISABLED',
                    error: 'Custom emoji feature is disabled'
                });
                return;
            }

            const existing = await getCustomEmojiById(emojiId);
            if (!existing) {
                reply.code(404).send({
                    code: 'EMOJI_NOT_FOUND',
                    error: 'Custom emoji not found'
                });
                return;
            }

            const deleted = await deleteCustomEmoji(emojiId);
            if (!deleted) {
                reply.code(404).send({
                    code: 'EMOJI_NOT_FOUND',
                    error: 'Custom emoji not found'
                });
                return;
            }

            await logEvent({
                actorId: request.user.id,
                action: 'CUSTOM_EMOJI_DELETE',
                targetType: 'custom_emoji',
                targetId: String(emojiId),
                data: {
                    shortcode: existing.shortcode
                }
            });

            // Broadcast catalog update to all connected clients
            try {
                await broadcastCustomEmojiCatalogUpdate();
            } catch (broadcastErr) {
                request.log.warn({ err: broadcastErr }, 'Failed to broadcast custom emoji catalog update');
            }

            reply.code(204).send();
        } catch (error) {
            const mapped = await mapCustomEmojiErrorToResponse(error);
            request.log.error({ err: error }, 'Failed to delete custom emoji');
            reply.code(mapped.statusCode).send(mapped.payload);
        }
    });
  };
}

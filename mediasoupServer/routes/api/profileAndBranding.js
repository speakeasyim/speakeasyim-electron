import { UPLOAD_DESTINATIONS } from '../../lib/uploads/uploadStorageAdmission.js';
import { stageMultipartUpload, sendUploadRefusal } from '../../lib/uploads/multipartUpload.js';
import { httpIdValidation } from './shared/httpValidation.js';
import { parseBetterAuthId } from '../../../shared/idFamilyContract.mjs';
// Profile + server-branding routes: authenticated-user bootstrap (/me),
// self-service profile and avatar management, per-user avatar content
// serving, and server metadata/icon branding with realtime broadcast.
// Registered by the parent apiRoutes plugin with no prefix (inherits /api).
import { requireAuth } from '../../lib/authMiddleware.js';
import { canManageSettings, requireSettingsManagementAccess } from '../../lib/middleware/adminAuth.js';
import { logEvent } from '../../lib/auditDb.js';
import userProfilesDb from '../../lib/userProfilesDb.js';
import { allRooms } from '../../lib/mediasoup/roomManager.js';
import { RATE_LIMIT_POLICY_IDS } from '../../lib/rateLimitPolicies.js';
import { createHttpRateLimitPreHandler } from '../../lib/rateLimitService.js';
import { memoizedImport } from './shared/memoizedImport.js';
import { normalizeOptionalText } from './shared/text.js';
import { loadPeerRealtimeDependencies } from './shared/realtimeDeps.js';
import { buildLinkPreviewAssetRoutes } from '../linkPreviewAssets.js';
import { normalizeDisplayLabel } from '../../lib/displayLabelInvariant.js';

const loadUserAvatarService = memoizedImport(() => import('../../lib/userAvatarService.js'));
const loadServerIconService = memoizedImport(() => import('../../lib/serverIconService.js'));
const loadE2eeServerProfileDb = memoizedImport(() => import('../../lib/e2eeServerProfileDb.js'));

export function buildProfileAndBrandingRoutes({ requireAuthHandler = requireAuth } = {}) {
  return async function profileAndBrandingRoutes(fastify) {
    const assetReadRateLimitPreHandler = createHttpRateLimitPreHandler(
        RATE_LIMIT_POLICY_IDS.HTTP_ASSET_READ
    );
    const assetWriteRateLimitPreHandler = createHttpRateLimitPreHandler(
        RATE_LIMIT_POLICY_IDS.HTTP_ASSET_WRITE
    );

    const userAvatarFileExtension = (mimeType) => {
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

    const userAvatarContentDisposition = (userId, mimeType) => {
        const extension = userAvatarFileExtension(mimeType);
        const safeUserId = encodeURIComponent(String(userId || 'user'));
        return `inline; filename="avatar-${safeUserId}.${extension}"`;
    };

    const mapUserAvatarErrorToResponse = async (error, defaultStatusCode = 500) => {
        const { UserAvatarValidationError } = await loadUserAvatarService();

        if (error instanceof UserAvatarValidationError) {
            return {
                statusCode: error.statusCode || 400,
                payload: {
                    code: error.code || 'USER_AVATAR_VALIDATION_ERROR',
                    error: error.message,
                    details: error.details || null
                }
            };
        }

        return {
            statusCode: defaultStatusCode,
            payload: {
                code: 'USER_AVATAR_ERROR',
                error: 'User avatar operation failed'
            }
        };
    };

    const serverIconFileExtension = (mimeType) => {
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

    const serverIconContentDisposition = (mimeType) => {
        const extension = serverIconFileExtension(mimeType);
        return `inline; filename=\"server-icon.${extension}\"`;
    };

    const mapServerIconErrorToResponse = async (error, defaultStatusCode = 500) => {
        const { ServerIconValidationError } = await loadServerIconService();

        if (error instanceof ServerIconValidationError) {
            return {
                statusCode: error.statusCode || 400,
                payload: {
                    code: error.code || 'SERVER_ICON_VALIDATION_ERROR',
                    error: error.message,
                    details: error.details || null
                }
            };
        }

        return {
            statusCode: defaultStatusCode,
            payload: {
                code: 'SERVER_ICON_ERROR',
                error: 'Server icon operation failed'
            }
        };
    };

    const resolveServerMetadata = async (featureEnabledOverride = null) => {
        const { getServerIcon, isServerIconFeatureEnabled, toServerIconMetadata } = await loadServerIconService();
        const { getServerProfileMetadata } = await loadE2eeServerProfileDb();
        const featureEnabled = typeof featureEnabledOverride === 'boolean'
            ? featureEnabledOverride
            : await isServerIconFeatureEnabled();
        const iconMetadata = !featureEnabled
            ? toServerIconMetadata(null)
            : toServerIconMetadata(await getServerIcon());
        return {
            ...iconMetadata,
            e2ee: await getServerProfileMetadata()
        };
    };

    const normalizeRealtimeDisplayName = (displayName, defaultDisplayName = null) => {
        const trimmed = normalizeOptionalText(displayName);
        if (trimmed) {
            return trimmed;
        }

        const fallback = normalizeOptionalText(defaultDisplayName);
        if (fallback) {
            return fallback;
        }

        throw new Error('Realtime display name is required');
    };

    const resolveFirstText = (candidates, defaultValue = null) => {
        for (const candidate of candidates) {
            const normalized = normalizeOptionalText(candidate);
            if (normalized) {
                return normalized;
            }
        }
        return defaultValue;
    };

    const resolveRequestUserDefaultDisplayName = (user) => {
        const accountName = normalizeOptionalText(user?.name);
        if (!accountName) {
            throw new Error('Authenticated user is missing required name');
        }
        return accountName;
    };

    const resolveCanonicalProfileDisplayName = (profile) => {
        return normalizeOptionalText(profile?.display_name);
    };

    const resolveProfileDisplayName = ({
        profile = null,
        displayName = null,
        accountName = null,
        user = null,
        defaultDisplayName = null
    } = {}) => {
        const resolved = resolveFirstText([
            profile?.display_name,
            displayName,
            accountName,
            user?.displayName,
            user?.name
        ]);
        return normalizeRealtimeDisplayName(resolved, defaultDisplayName);
    };

    const shapeCanonicalProfileResponse = (profile, avatarMetadata, applyProfileAvatarMetadata) => {
        if (!profile) {
            return null;
        }
        if (typeof applyProfileAvatarMetadata !== 'function') {
            throw new Error('shapeCanonicalProfileResponse requires applyAvatarMetadata');
        }

        const { image, display_name: displayName, ...profileData } = profile;
        void image;
        return applyProfileAvatarMetadata({
            ...profileData,
            displayName: normalizeOptionalText(displayName),
            avatarUrl: null
        }, avatarMetadata);
    };

    const broadcastUserAvatarUpdate = async (userId, avatarMetadata) => {
        const { peerConnections, sendSocketMessage } = await loadPeerRealtimeDependencies();
        const payload = {
            userId: String(userId),
            avatarUrl: avatarMetadata?.avatarUrl || null,
            avatarVersion: avatarMetadata?.avatarVersion ?? null,
            avatarHash: avatarMetadata?.avatarHash ?? null,
            avatarMimeType: avatarMetadata?.avatarMimeType ?? null,
            avatarFileSize: avatarMetadata?.avatarFileSize ?? null,
            avatarUpdatedAt: avatarMetadata?.avatarUpdatedAt ?? null
        };

        const peers = Array.from(peerConnections.values());
        await Promise.all(peers.map(async (peerInfo) => {
            const socket = peerInfo?.socket;
            if (!socket || socket.readyState !== 1) {
                return;
            }
            try {
                await sendSocketMessage(socket, {
                    event: 'userAvatarUpdated',
                    data: payload
                });
            } catch (error) {
                fastify.log.warn({ err: error }, 'Failed broadcasting avatar update');
            }
        }));
    };

    const syncRealtimeUserAvatar = async (userId, avatarMetadata) => {
        const normalizedUserId = (userId || '');
        if (!normalizedUserId) {
            return;
        }

        const { peerConnections } = await loadPeerRealtimeDependencies();
        const avatarPatch = {
            avatarUrl: avatarMetadata?.avatarUrl || null,
            avatarVersion: avatarMetadata?.avatarVersion ?? null,
            avatarHash: avatarMetadata?.avatarHash ?? null,
            avatarMimeType: avatarMetadata?.avatarMimeType ?? null,
            avatarFileSize: avatarMetadata?.avatarFileSize ?? null,
            avatarUpdatedAt: avatarMetadata?.avatarUpdatedAt ?? null
        };

        for (const peerInfo of peerConnections.values()) {
            if (String(peerInfo?.user?.id || '') !== normalizedUserId) {
                continue;
            }

            peerInfo.user = {
                ...(peerInfo.user || {}),
                ...avatarPatch
            };
        }
    };

    const syncRealtimeUserDisplayName = async (userId, displayName) => {
        const normalizedUserId = (userId || '');
        if (!normalizedUserId) {
            return;
        }

        const normalizedDisplayName = normalizeRealtimeDisplayName(displayName);
        const { peerConnections } = await loadPeerRealtimeDependencies();

        for (const peerInfo of peerConnections.values()) {
            if (String(peerInfo?.user?.id || '') !== normalizedUserId) {
                continue;
            }

            // Only the profile-override field updates here: `name` stays the
            // Better-Auth account name set at connect, matching the DB-backed
            // OnlineUserDTO semantics.
            peerInfo.user = {
                ...(peerInfo.user || {}),
                displayName: normalizedDisplayName
            };
        }

        for (const room of allRooms.values()) {
            if (!room || typeof room._getJoinedPeers !== 'function') {
                continue;
            }

            const joinedPeers = room._getJoinedPeers();
            if (!Array.isArray(joinedPeers)) {
                continue;
            }

            for (const joinedPeer of joinedPeers) {
                const peerId = joinedPeer?.id;
                if (!peerId) {
                    continue;
                }

                if (String(peerConnections.get(peerId)?.user?.id || '') !== normalizedUserId) {
                    continue;
                }

                if (joinedPeer.data && typeof joinedPeer.data === 'object') {
                    joinedPeer.data.displayName = normalizedDisplayName;
                }
            }
        }
    };

    const broadcastUserDisplayNameUpdate = async (userId, displayName, previousDisplayName = null) => {
        const normalizedUserId = (userId || '');
        if (!normalizedUserId) {
            return;
        }

        const normalizedDisplayName = normalizeRealtimeDisplayName(displayName);
        const previous = typeof previousDisplayName === 'string'
            ? (previousDisplayName.trim() || null)
            : null;
        const { peerConnections, sendSocketMessage } = await loadPeerRealtimeDependencies();
        const payload = {
            userId: normalizedUserId,
            displayName: normalizedDisplayName,
            previousDisplayName: previous
        };

        const peers = Array.from(peerConnections.values());
        await Promise.all(peers.map(async (peerInfo) => {
            const socket = peerInfo?.socket;
            if (!socket || socket.readyState !== 1) {
                return;
            }
            try {
                await sendSocketMessage(socket, {
                    event: 'userDisplayNameUpdated',
                    data: payload
                });
            } catch (error) {
                fastify.log.warn({ err: error }, 'Failed broadcasting display name update');
            }
        }));
    };

    const broadcastServerMetadataUpdate = async (serverMetadata) => {
        const { peerConnections, sendSocketMessage } = await loadPeerRealtimeDependencies();
        const peers = Array.from(peerConnections.values());
        await Promise.all(peers.map(async (peerInfo) => {
            const socket = peerInfo?.socket;
            if (!socket || socket.readyState !== 1) {
                return;
            }
            try {
                await sendSocketMessage(socket, {
                    event: 'serverMetadataUpdated',
                    data: {
                        server: serverMetadata
                    }
                });
            } catch (error) {
                fastify.log.warn({ err: error }, 'Failed broadcasting server metadata update');
            }
        }));
    };

    // Protected endpoint - requires authentication
    fastify.get('/me', {
        preHandler: requireAuthHandler
    }, async (request, reply) => {
        try {
            const userAvatarService = await loadUserAvatarService();
            const {
                applyAvatarMetadata,
                attachAvatarMetadataToUser,
            } = userAvatarService;
            const serverMetadata = await resolveServerMetadata();
            const hydratedUser = await attachAvatarMetadataToUser(request.user);
            const accountName = resolveRequestUserDefaultDisplayName(hydratedUser);
            const profileDisplayName = resolveCanonicalProfileDisplayName({
                display_name: request.accountAccess.displayName
            });
            const hydratedAvatarMetadata = hydratedUser?.avatarUrl
                ? {
                    avatarUrl: hydratedUser.avatarUrl,
                    avatarVersion: hydratedUser.avatarVersion ?? null,
                    avatarHash: hydratedUser.avatarHash ?? null,
                    avatarMimeType: hydratedUser.avatarMimeType ?? null,
                    avatarFileSize: hydratedUser.avatarFileSize ?? null,
                    avatarUpdatedAt: hydratedUser.avatarUpdatedAt ?? null
                }
                : null;
            const userWithProfileData = applyAvatarMetadata({
                ...hydratedUser,
                name: accountName,
                avatarUrl: null,
                displayName: profileDisplayName === null ? accountName : profileDisplayName,
                requiresPasswordChange: request.accountAccess.requiresPasswordChange
            }, hydratedAvatarMetadata);

            return {
                user: userWithProfileData,
                session: request.session,
                server: serverMetadata
            };
        } catch (error) {
            fastify.log.error({ err: error }, 'Error fetching user profile in /me endpoint');
            throw error;
        }
    });

    // Update user profile (self-service) - requires auth
    fastify.put('/profile', {
        preHandler: requireAuthHandler
    }, async (request, reply) => {
        try {
            const userAvatarService = await loadUserAvatarService();
            const {
                applyAvatarMetadata,
                attachAvatarMetadataToUser,
                getUserAvatarByUserId,
                toUserAvatarMetadata
            } = userAvatarService;
            const requestBody = request.body && typeof request.body === 'object' ? request.body : {};
            const { displayName, avatar } = requestBody;
            const existingProfile = await userProfilesDb.getUserProfile(request.user.id);
            const hasDisplayNameField = Object.prototype.hasOwnProperty.call(requestBody, 'displayName');
            if (Object.prototype.hasOwnProperty.call(requestBody, 'name')) {
                reply.code(400).send({
                    code: 'USER_PROFILE_NAME_FIELD_UNSUPPORTED',
                    error: 'Account name updates are not supported by /api/profile'
                });
                return;
            }
            if (avatar !== undefined) {
                reply.code(400).send({
                    code: 'USER_AVATAR_FIELD_UNSUPPORTED',
                    error: 'Avatar updates must use /api/profile/avatar'
                });
                return;
            }
            if (!hasDisplayNameField || (displayName !== null && typeof displayName !== 'string')) {
                reply.code(400).send({
                    code: 'USER_PROFILE_DISPLAY_NAME_REQUIRED',
                    error: 'displayName must be a string or null'
                });
                return;
            }

            const normalizedProfileDisplayName = normalizeDisplayLabel(displayName, { nullable: true });

            let updatedProfile = null;
            if (typeof displayName === 'string' && !normalizedProfileDisplayName) {
                reply.code(400).send({
                    code: 'USER_PROFILE_DISPLAY_NAME_EMPTY',
                    error: 'Display name cannot be empty'
                });
                return;
            }
            updatedProfile = await userProfilesDb.updateDisplayName(request.user.id, normalizedProfileDisplayName);
            if (!updatedProfile) {
                throw new Error('Failed to update user profile displayName');
            }

            const latestProfile = updatedProfile || existingProfile;
            const avatarRow = await getUserAvatarByUserId(request.user.id);
            const avatarMetadata = avatarRow
                ? toUserAvatarMetadata(avatarRow)
                : null;
            const nextDisplayName = normalizeRealtimeDisplayName(
                resolveProfileDisplayName({
                    profile: latestProfile,
                    displayName: normalizedProfileDisplayName,
                    user: request.user,
                    defaultDisplayName: resolveRequestUserDefaultDisplayName(request.user)
                }),
                resolveRequestUserDefaultDisplayName(request.user)
            );
            const previousDisplayName = normalizeRealtimeDisplayName(
                resolveProfileDisplayName({
                    profile: existingProfile,
                    user: request.user,
                    defaultDisplayName: resolveRequestUserDefaultDisplayName(request.user)
                }),
                resolveRequestUserDefaultDisplayName(request.user)
            );

            const responseUser = await attachAvatarMetadataToUser({
                ...request.user,
                displayName: resolveCanonicalProfileDisplayName(latestProfile)
            }, { avatar: avatarRow });

            const responseProfile = shapeCanonicalProfileResponse(latestProfile, avatarMetadata, applyAvatarMetadata);

            if (nextDisplayName !== previousDisplayName) {
                await syncRealtimeUserDisplayName(request.user.id, nextDisplayName);
                setImmediate(() => {
                    broadcastUserDisplayNameUpdate(request.user.id, nextDisplayName, previousDisplayName).catch((error) => {
                        fastify.log.warn({ err: error }, 'Failed scheduling display name broadcast');
                    });
                });
            }

            reply.send({ success: true, user: responseUser, profile: responseProfile });
        } catch (err) {
            if (err?.code === 'USER_DISPLAY_NAME_TAKEN') {
                reply.code(409).send({
                    code: 'USER_DISPLAY_NAME_TAKEN',
                    error: err.message
                });
                return;
            }
            if (err?.code === 'USER_DISPLAY_NAME_INVALID') {
                reply.code(400).send({ code: err.code, error: err.message });
                return;
            }
            request.log.error({ err: err }, 'Failed to update profile');
            reply.code(500).send({ error: 'Failed to update profile' });
        }
    });

    // Upload or replace authenticated user's avatar
    fastify.post('/profile/avatar', {
        preHandler: [requireAuthHandler, assetWriteRateLimitPreHandler]
    }, async (request, reply) => {
        const userAvatarService = await loadUserAvatarService();
        const {
            USER_AVATAR_MAX_SIZE_BYTES,
            applyAvatarMetadata,
            isValidUserAvatarBinary,
            normalizeUserAvatarMimeType,
            shapeAuthenticatedUser,
            toUserAvatarMetadata,
            upsertUserAvatar
        } = userAvatarService;
        let staged;
        try {
            if (typeof request.file !== 'function') {
                reply.code(500).send({
                    code: 'USER_AVATAR_UPLOAD_UNAVAILABLE',
                    error: 'Multipart upload support is not available'
                });
                return;
            }

            staged = await stageMultipartUpload(request, { destination: UPLOAD_DESTINATIONS.databaseAsset, fileField: 'avatar', maxFileBytes: USER_AVATAR_MAX_SIZE_BYTES });
            const upload = staged;
            const normalizedMimeType = normalizeUserAvatarMimeType(upload.mimetype);
            const imageBuffer = await upload.readAll();
            if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
                reply.code(400).send({
                    code: 'USER_AVATAR_FILE_INVALID',
                    error: 'Uploaded avatar file is empty'
                });
                return;
            }

            if (imageBuffer.length > USER_AVATAR_MAX_SIZE_BYTES) {
                reply.code(413).send({
                    code: 'USER_AVATAR_TOO_LARGE',
                    error: 'Uploaded avatar exceeds maximum size',
                    details: {
                        maxSizeBytes: USER_AVATAR_MAX_SIZE_BYTES,
                        fileSize: imageBuffer.length
                    }
                });
                return;
            }

            if (!isValidUserAvatarBinary(normalizedMimeType, imageBuffer)) {
                reply.code(400).send({
                    code: 'USER_AVATAR_MIME_MISMATCH',
                    error: 'Uploaded avatar content does not match the declared image type'
                });
                return;
            }

            const avatar = await upsertUserAvatar({
                userId: request.user.id,
                mimeType: normalizedMimeType,
                imageData: imageBuffer,
                fileSize: imageBuffer.length,
                writeAudit: (trx, avatar) => logEvent({
                    actorId: request.user.id,
                    action: 'USER_AVATAR_UPDATE',
                    targetType: 'user',
                    targetId: request.user.id,
                    data: {
                        mimeType: avatar.mimeType,
                        fileSize: avatar.fileSize,
                        version: avatar.version,
                        contentHash: avatar.contentHash
                    },
                    queryDb: trx
                })
            });
            const avatarMetadata = toUserAvatarMetadata(avatar);
            const profile = await userProfilesDb.getUserProfile(request.user.id);
            const user = applyAvatarMetadata(shapeAuthenticatedUser(request.user), avatarMetadata);

            await syncRealtimeUserAvatar(request.user.id, avatarMetadata);
            setImmediate(() => {
                broadcastUserAvatarUpdate(request.user.id, avatarMetadata)
                    .catch((broadcastError) => {
                        fastify.log.warn({ err: broadcastError }, 'Avatar update broadcast failed');
                    });
            });

            reply.code(201).send({
                success: true,
                avatar: avatarMetadata,
                user,
                profile: shapeCanonicalProfileResponse(profile, avatarMetadata, applyAvatarMetadata)
            });
        } catch (error) {
            if (error.code === 'UPLOAD_TOO_LARGE') {
                return reply.code(413).send({ code: 'USER_AVATAR_TOO_LARGE', error: error.message, details: error.details });
            }
            if (sendUploadRefusal(reply, error)) return;

            const mapped = await mapUserAvatarErrorToResponse(error);
            request.log.error({ err: error }, 'Failed to upload user avatar');
            reply.code(mapped.statusCode).send(mapped.payload);
        } finally {
            await staged?.dispose();
        }
    });

    // Remove authenticated user's avatar
    fastify.delete('/profile/avatar', {
        preHandler: [requireAuthHandler, assetWriteRateLimitPreHandler]
    }, async (request, reply) => {
        try {
            const userAvatarService = await loadUserAvatarService();
            const {
                applyAvatarMetadata,
                shapeAuthenticatedUser,
                removeUserAvatar
            } = userAvatarService;

            const removed = await removeUserAvatar(request.user.id, (trx, removalResult) => logEvent({
                actorId: request.user.id,
                action: 'USER_AVATAR_DELETE',
                targetType: 'user',
                targetId: request.user.id,
                data: { removed: removalResult },
                queryDb: trx
            }));
            const profile = await userProfilesDb.getUserProfile(request.user.id);
            const clearedUser = applyAvatarMetadata({
                ...shapeAuthenticatedUser(request.user),
                avatarUrl: null
            }, null);

            await syncRealtimeUserAvatar(request.user.id, null);
            setImmediate(() => {
                broadcastUserAvatarUpdate(request.user.id, null)
                    .catch((broadcastError) => {
                        fastify.log.warn({ err: broadcastError }, 'Avatar delete broadcast failed');
                    });
            });

            reply.send({
                success: true,
                removed,
                avatar: null,
                user: clearedUser,
                profile: shapeCanonicalProfileResponse(profile, null, applyAvatarMetadata)
            });
        } catch (error) {
            const mapped = await mapUserAvatarErrorToResponse(error);
            request.log.error({ err: error }, 'Failed to remove user avatar');
            reply.code(mapped.statusCode).send(mapped.payload);
        }
    });

    // Get avatar content for a specific user
    fastify.get('/users/:userId/avatar', {
        preValidation: httpIdValidation({ 'params.userId': parseBetterAuthId }),
        preHandler: [requireAuthHandler, assetReadRateLimitPreHandler]
    }, async (request, reply) => {
        const requestedUserId = (request.params?.userId || '');
        if (!requestedUserId) {
            reply.code(400).send({
                code: 'USER_AVATAR_USER_ID_INVALID',
                error: 'userId is required'
            });
            return;
        }

        try {
            const { getUserAvatarByUserId } = await loadUserAvatarService();

            const avatar = await getUserAvatarByUserId(requestedUserId, { includeData: true });
            if (!avatar) {
                reply.code(404).send({
                    code: 'USER_AVATAR_NOT_FOUND',
                    error: 'User avatar not found'
                });
                return;
            }

            const etag = `"${avatar.contentHash}-${avatar.version}"`;
            const rawIfNoneMatch = String(request.headers['if-none-match'] || '');
            const etagMatches = rawIfNoneMatch
                .split(',')
                .map((entry) => entry.trim())
                .includes(etag);
            if (etagMatches) {
                reply.code(304).send();
                return;
            }

            const imageBuffer = Buffer.isBuffer(avatar.imageData)
                ? avatar.imageData
                : Buffer.from(avatar.imageData || []);

            reply
                .header('Content-Type', avatar.mimeType)
                .header('Content-Length', String(imageBuffer.length))
                .header('Cache-Control', 'private, max-age=300, must-revalidate')
                .header('Content-Disposition', userAvatarContentDisposition(requestedUserId, avatar.mimeType))
                .header('Content-Security-Policy', "default-src 'none'")
                .header('X-Content-Type-Options', 'nosniff')
                .header('ETag', etag)
                .send(imageBuffer);
        } catch (error) {
            const mapped = await mapUserAvatarErrorToResponse(error);
            request.log.error({ err: error }, 'Failed to fetch user avatar content');
            reply.code(mapped.statusCode).send(mapped.payload);
        }
    });

    fastify.get('/server/metadata', {
        preHandler: [requireAuthHandler, assetReadRateLimitPreHandler]
    }, async (request, reply) => {
        try {
            const { isServerIconFeatureEnabled } = await loadServerIconService();
            const featureEnabled = await isServerIconFeatureEnabled();
            const metadata = await resolveServerMetadata(featureEnabled);
            reply.send({
                enabled: featureEnabled,
                canManage: await canManageSettings(request.user.id),
                server: metadata
            });
        } catch (error) {
            request.log.error({ err: error }, 'Failed to resolve server metadata');
            reply.code(500).send({
                code: 'SERVER_METADATA_FAILED',
                error: 'Failed to fetch server metadata'
            });
        }
    });

    fastify.post('/server/icon', {
        preHandler: [requireAuthHandler, requireSettingsManagementAccess, assetWriteRateLimitPreHandler]
    }, async (request, reply) => {
        const serverIconService = await loadServerIconService();
        const {
            SERVER_ICON_MAX_SIZE_BYTES,
            isServerIconFeatureEnabled,
            normalizeServerIconMimeType,
            toServerIconMetadata,
            upsertServerIcon
        } = serverIconService;
        let staged;
        try {
            const featureEnabled = await isServerIconFeatureEnabled();
            if (!featureEnabled) {
                reply.code(503).send({
                    code: 'SERVER_ICON_FEATURE_DISABLED',
                    error: 'Server icon feature is disabled'
                });
                return;
            }

            if (typeof request.file !== 'function') {
                reply.code(500).send({
                    code: 'SERVER_ICON_UPLOAD_UNAVAILABLE',
                    error: 'Multipart upload support is not available'
                });
                return;
            }
            if (typeof request.isMultipart === 'function' && !request.isMultipart()) {
                reply.code(415).send({
                    code: 'SERVER_ICON_CONTENT_TYPE_INVALID',
                    error: 'Server icon upload must use multipart/form-data'
                });
                return;
            }

            staged = await stageMultipartUpload(request, { destination: UPLOAD_DESTINATIONS.databaseAsset, fileField: 'icon', maxFileBytes: SERVER_ICON_MAX_SIZE_BYTES });
            const upload = staged;
            const normalizedMimeType = normalizeServerIconMimeType(upload.mimetype);
            const imageBuffer = await upload.readAll();
            if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
                reply.code(400).send({
                    code: 'SERVER_ICON_FILE_INVALID',
                    error: 'Uploaded server icon file is empty'
                });
                return;
            }
            const serverIcon = await upsertServerIcon({
                mimeType: normalizedMimeType,
                imageData: imageBuffer,
                fileSize: imageBuffer.length,
                writeAudit: (trx, serverIcon) => logEvent({
                    actorId: request.user.id,
                    action: 'SERVER_ICON_UPDATE',
                    targetType: 'server',
                    targetId: 'default',
                    data: {
                        mimeType: serverIcon.mimeType,
                        fileSize: serverIcon.fileSize,
                        version: serverIcon.version,
                        contentHash: serverIcon.contentHash
                    },
                    queryDb: trx
                })
            });
            const metadata = toServerIconMetadata(serverIcon);

            setImmediate(() => {
                broadcastServerMetadataUpdate(metadata)
                    .catch((broadcastError) => {
                        fastify.log.warn({ err: broadcastError }, 'Server metadata update broadcast failed');
                    });
            });

            reply.code(201).send({
                success: true,
                server: metadata
            });
        } catch (error) {
            if (error.code === 'UPLOAD_TOO_LARGE') {
                return reply.code(413).send({ code: 'SERVER_ICON_TOO_LARGE', error: error.message, details: error.details });
            }
            if (sendUploadRefusal(reply, error)) return;
            const InvalidMultipartContentTypeError = fastify?.multipartErrors?.InvalidMultipartContentTypeError;
            if (InvalidMultipartContentTypeError && error instanceof InvalidMultipartContentTypeError) {
                reply.code(415).send({
                    code: 'SERVER_ICON_CONTENT_TYPE_INVALID',
                    error: 'Server icon upload must use multipart/form-data'
                });
                return;
            }

            const mapped = await mapServerIconErrorToResponse(error);
            request.log.error({ err: error }, 'Failed to upload server icon');
            reply.code(mapped.statusCode).send(mapped.payload);
        } finally {
            await staged?.dispose();
        }
    });

    fastify.delete('/server/icon', {
        preHandler: [requireAuthHandler, requireSettingsManagementAccess, assetWriteRateLimitPreHandler]
    }, async (request, reply) => {
        try {
            const { isServerIconFeatureEnabled, removeServerIcon, toServerIconMetadata } = await loadServerIconService();
            const featureEnabled = await isServerIconFeatureEnabled();
            if (!featureEnabled) {
                reply.code(503).send({
                    code: 'SERVER_ICON_FEATURE_DISABLED',
                    error: 'Server icon feature is disabled'
                });
                return;
            }

            const removed = await removeServerIcon((trx, removalResult) => logEvent({
                actorId: request.user.id,
                action: 'SERVER_ICON_DELETE',
                targetType: 'server',
                targetId: 'default',
                data: { removed: removalResult },
                queryDb: trx
            }));
            const clearedMetadata = toServerIconMetadata(null);

            setImmediate(() => {
                broadcastServerMetadataUpdate(clearedMetadata)
                    .catch((broadcastError) => {
                        fastify.log.warn({ err: broadcastError }, 'Server metadata delete broadcast failed');
                    });
            });

            reply.send({
                success: true,
                removed,
                server: clearedMetadata
            });
        } catch (error) {
            const mapped = await mapServerIconErrorToResponse(error);
            request.log.error({ err: error }, 'Failed to remove server icon');
            reply.code(mapped.statusCode).send(mapped.payload);
        }
    });

    fastify.get('/server/icon/content', {
        preHandler: [requireAuthHandler, assetReadRateLimitPreHandler]
    }, async (request, reply) => {
        try {
            const { getServerIcon, isServerIconFeatureEnabled } = await loadServerIconService();
            const featureEnabled = await isServerIconFeatureEnabled();
            if (!featureEnabled) {
                reply.code(503).send({
                    code: 'SERVER_ICON_FEATURE_DISABLED',
                    error: 'Server icon feature is disabled'
                });
                return;
            }

            const icon = await getServerIcon({ includeData: true });
            if (!icon) {
                reply.code(404).send({
                    code: 'SERVER_ICON_NOT_FOUND',
                    error: 'Server icon not found'
                });
                return;
            }

            const etagHash = String(icon.contentHash || '').trim().toLowerCase().slice(0, 24);
            const etag = `\"${etagHash}-${icon.version}\"`;
            const rawIfNoneMatch = String(request.headers['if-none-match'] || '');
            const etagMatches = rawIfNoneMatch
                .split(',')
                .map((entry) => entry.trim())
                .includes(etag);
            if (etagMatches) {
                reply.code(304).send();
                return;
            }

            const imageBuffer = Buffer.isBuffer(icon.imageData)
                ? icon.imageData
                : Buffer.from(icon.imageData || []);
            if (imageBuffer.length === 0) {
                reply.code(500).send({
                    code: 'SERVER_ICON_DATA_INVALID',
                    error: 'Server icon data is invalid'
                });
                return;
            }

            reply
                .header('Content-Type', icon.mimeType)
                .header('Content-Length', String(imageBuffer.length))
                .header('Cache-Control', 'public, max-age=300, must-revalidate')
                .header('Content-Disposition', serverIconContentDisposition(icon.mimeType))
                .header('Content-Security-Policy', "default-src 'none'")
                .header('X-Content-Type-Options', 'nosniff')
                .header('ETag', etag)
                .send(imageBuffer);
        } catch (error) {
            const mapped = await mapServerIconErrorToResponse(error);
            request.log.error({ err: error }, 'Failed to fetch server icon content');
            reply.code(mapped.statusCode).send(mapped.payload);
        }
    });

    await fastify.register(buildLinkPreviewAssetRoutes({ requireAuthHandler }));
  };
}

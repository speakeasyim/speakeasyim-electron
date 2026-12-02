import { UPLOAD_DESTINATIONS } from '../../lib/uploads/uploadStorageAdmission.js';
import { stageMultipartUpload, sendUploadRefusal } from '../../lib/uploads/multipartUpload.js';
import { httpIdValidation } from './shared/httpValidation.js';
import { parseSequenceIdText, parseUuidId } from '../../../shared/idFamilyContract.mjs';
import { SOUNDBOARD_UPLOAD_DISABLED } from '../../../shared/soundboardContract.mjs';
// Soundboard routes: audio download and multipart upload with room-scoped
// access checks and realtime broadcast to room peers. Registered by the
// parent apiRoutes plugin with no prefix (inherits /api).
import { requireAuth, loadUser } from '../../lib/authMiddleware.js';
import { requireRoomAccess } from '../../lib/conversationAccessService.js';
import { canonicalSoundboardPeerUserId, recordSoundboardBroadcastSkip, sendSoundboardRoomBroadcast } from '../../lib/soundboardBroadcast.js';
import { RATE_LIMIT_POLICY_IDS } from '../../lib/rateLimitPolicies.js';
import { createHttpRateLimitPreHandler } from '../../lib/rateLimitService.js';
import { parseTrustedSoundboardDurationMs } from '../../lib/soundboardAudioMetadata.js';
import { memoizedImport } from './shared/memoizedImport.js';
import { normalizeOptionalText } from './shared/text.js';
import { loadPeerRealtimeDependencies } from './shared/realtimeDeps.js';
import { DEFAULT_SOUNDBOARD_SETTINGS, detectSoundboardAudioMime } from '../../lib/soundboardPolicy.js';

const loadSoundboardDb = memoizedImport(() => import('../../lib/soundboardDb.js'));


export function buildSoundboardRoutes({ requireAuthHandler = requireAuth, loadUserHandler = loadUser } = {}) {
  return async function soundboardRoutes(fastify) {
    const soundboardReadRateLimitPreHandler = createHttpRateLimitPreHandler(
        RATE_LIMIT_POLICY_IDS.HTTP_SOUNDBOARD_READ
    );
    const soundboardWriteRateLimitPreHandler = createHttpRateLimitPreHandler(
        RATE_LIMIT_POLICY_IDS.HTTP_SOUNDBOARD_WRITE
    );

    // Soundboard audio download endpoint
    fastify.get('/soundboard/:soundId/audio', {
        preValidation: httpIdValidation({ 'params.soundId': parseSequenceIdText }),
        preHandler: [requireAuthHandler, soundboardReadRateLimitPreHandler, loadUserHandler]
    }, async (req, rep) => {
        const soundId = Number(req.params.soundId);
        if (!Number.isInteger(soundId) || soundId <= 0) {
            return rep.code(400).send({ error: 'Invalid soundId' });
        }

        const soundboardDb = await loadSoundboardDb();
        const sound = await soundboardDb.getSoundboardSoundMetadata(soundId);
        if (!sound) {
            return rep.code(404).send({ error: 'Sound not found' });
        }

        try {
            if (sound.roomId) {
                await requireRoomAccess({
                    userId: req.user.id,
                    roomId: sound.roomId,
                    action: 'view',
                    surface: 'soundboard_audio_download'
                });
            }
        } catch (error) {
            if (error?.code === 'CONVERSATION_ACCESS_DENIED') {
                return rep.code(403).send({ error: 'Forbidden' });
            }
            throw error;
        }
        const audioData = await soundboardDb.getSoundboardSoundAudioById(soundId);
        if (!audioData) {
            return rep.code(404).send({ error: 'Sound not found' });
        }

        try {
            if (sound.roomId) {
                await requireRoomAccess({
                    userId: req.user.id,
                    roomId: sound.roomId,
                    action: 'view',
                    surface: 'soundboard_audio_download'
                });
            }
        } catch (error) {
            if (error?.code === 'CONVERSATION_ACCESS_DENIED') {
                return rep.code(403).send({ error: 'Forbidden' });
            }
            throw error;
        }

        return rep
            .header('Content-Type', sound.mimeType || 'application/octet-stream')
            .header('Content-Length', audioData.length)
            .header('Content-Disposition', `attachment; filename="${encodeURIComponent((sound.fileName || 'sound').replace(/["\\\r\n;]/g, '').replace(/[^\x20-\x7E]/g, '').substring(0, 255))}"`)
            .header('Cache-Control', 'private, no-store')
            .header('X-Content-Type-Options', 'nosniff')
            .header('Content-Security-Policy', "default-src 'none'")
            .send(audioData);
    });

    // Soundboard audio upload endpoint (multipart)
    fastify.post('/soundboard/upload', {
        preValidation: httpIdValidation({ 'headers.x-room-id': parseUuidId }),
        preHandler: [requireAuthHandler, soundboardWriteRateLimitPreHandler, loadUserHandler]
    }, async (request, reply) => {
        const userId = request.user?.id;
        const roomId = typeof request.headers['x-room-id'] === 'string'
            ? request.headers['x-room-id']
            : '';
        if (!roomId) {
            return reply.code(400).send({ error: 'x-room-id header is required' });
        }
        try {
            await requireRoomAccess({
                userId,
                roomId,
                action: 'manage',
                surface: 'soundboard_upload'
            });
        } catch (error) {
            if (error?.code === 'CONVERSATION_ACCESS_DENIED') {
                return reply.code(403).send({ error: 'Forbidden' });
            }
            throw error;
        }
        const soundboardDb = await loadSoundboardDb();
        const settings = await soundboardDb.getSoundboardSettings(roomId) || DEFAULT_SOUNDBOARD_SETTINGS;
        if (!settings.enabled) {
            return reply.code(403).send(SOUNDBOARD_UPLOAD_DISABLED);
        }
        const maxFileSize = settings.maxFileSizeBytes;
        const maxDuration = settings.maxDurationMs;
        const allowedFormats = new Set(settings.allowedFormats.split(','));

        if (typeof request.file !== 'function') {
            return reply.code(500).send({ error: 'Multipart upload support is not available' });
        }

        let staged;
        try {
            staged = await stageMultipartUpload(request, { destination: UPLOAD_DESTINATIONS.databaseAsset, fileField: 'audio', textFields: ['name'], maxFileBytes: maxFileSize });
            const upload = staged;
            const audioData = await upload.readAll();
            if (!Buffer.isBuffer(audioData) || audioData.length === 0) {
                return reply.code(400).send({ error: 'Uploaded audio file is empty' });
            }

            const detectedMime = detectSoundboardAudioMime(await upload.readHead(64));
            if (!detectedMime) {
                return reply.code(400).send({ error: 'File content is not a recognized audio format' });
            }
            if (upload.mimetype !== detectedMime) {
                return reply.code(400).send({ error: 'Declared audio format does not match file content' });
            }
            if (!allowedFormats.has(detectedMime)) {
                return reply.code(400).send({ error: `Unsupported format: ${detectedMime}` });
            }

            if (audioData.length > maxFileSize) {
                return reply.code(413).send({ error: `File too large: ${audioData.length} bytes` });
            }

            const nameField = normalizeOptionalText(upload.fields.name);
            if (!nameField) {
                return reply.code(400).send({ error: 'Sound name is required' });
            }

            const uploadFilename = normalizeOptionalText(upload.filename);
            if (!uploadFilename) {
                return reply.code(400).send({ error: 'Audio filename is required' });
            }

            const name = nameField.substring(0, 100);
            let durationMs;
            try {
                durationMs = await parseTrustedSoundboardDurationMs(audioData, detectedMime);
            } catch (_error) {
                return reply.code(400).send({ error: 'Could not determine audio duration from uploaded bytes' });
            }
            if (durationMs > maxDuration) {
                return reply.code(400).send({ error: `Duration exceeds limit (${maxDuration}ms)` });
            }

            try {
                await requireRoomAccess({
                    userId,
                    roomId,
                    action: 'manage',
                    surface: 'soundboard_upload'
                });
            } catch (error) {
                if (error?.code === 'CONVERSATION_ACCESS_DENIED') {
                    return reply.code(403).send({ error: 'Forbidden' });
                }
                throw error;
            }
            let admission;
            try {
                admission = await soundboardDb.createSoundboardSoundUnderCurrentPolicy({
                    roomId,
                    name,
                    fileName: uploadFilename.substring(0, 255),
                    mimeType: detectedMime,
                    fileSize: audioData.length,
                    durationMs,
                    audioData,
                    uploadedBy: userId
                });
            } catch (error) {
                if (error?.code === 'CONVERSATION_ACCESS_DENIED') {
                    return reply.code(403).send({ error: 'Forbidden' });
                }
                throw error;
            }
            if (admission.rejection === 'disabled') {
                return reply.code(403).send(SOUNDBOARD_UPLOAD_DISABLED);
            }
            if (admission.rejection === 'file_size') {
                return reply.code(413).send({ error: `File too large: ${audioData.length} bytes` });
            }
            if (admission.rejection === 'duration') {
                return reply.code(400).send({ error: `Duration exceeds limit (${admission.settings.maxDurationMs}ms)` });
            }
            if (admission.rejection === 'format') {
                return reply.code(400).send({ error: `Unsupported format: ${detectedMime}` });
            }
            if (admission.rejection === 'count') {
                return reply.code(409).send({ error: `Sound limit reached (${admission.settings.maxSounds})` });
            }
            const sound = admission.sound;

            const { audioData: _persistedAudioData, ...metadata } = sound;

            reply.code(201).send({ success: true, sound: metadata });
            try {
                await publishSoundboardSoundAdded({ fastify, roomId, metadata });
            } catch (error) {
                request.log.error({ err: error }, 'Soundboard upload publication failed after commit');
            }
            return reply;
        } catch (error) {
            if (sendUploadRefusal(reply, error)) return;
            throw error;
        } finally {
            await staged?.dispose();
        }
    });
  };
}

async function publishSoundboardSoundAdded({ fastify, roomId, metadata }) {
    const addMessage = {
        event: 'soundboardSoundAdded',
        data: { sound: metadata, roomId }
    };
    const addPayload = JSON.stringify(addMessage);
    const sentSockets = new Set();
    if (fastify.websocketServer?.clients) {
        for (const client of fastify.websocketServer.clients) {
            if (client.roomId === roomId && client.readyState === 1) {
                const broadcastResult = await sendSoundboardRoomBroadcast({
                    socket: client,
                    userId: canonicalSoundboardPeerUserId(client),
                    roomId,
                    payload: addPayload,
                    surface: 'soundboard_upload_broadcast'
                });
                if (broadcastResult.sent) {
                    sentSockets.add(client);
                }
            }
        }
    }
    const { peerConnections } = await loadPeerRealtimeDependencies();
    for (const peer of peerConnections.values()) {
        if (peer.roomId === roomId && peer.socket?.readyState === 1 && sentSockets.has(peer.socket)) {
            recordSoundboardBroadcastSkip({
                userId: canonicalSoundboardPeerUserId(peer),
                roomId,
                surface: 'soundboard_upload_broadcast',
                skippedReason: 'duplicate_socket'
            });
            continue;
        }
        if (peer.roomId === roomId && peer.socket?.readyState === 1) {
            const broadcastResult = await sendSoundboardRoomBroadcast({
                socket: peer.socket,
                userId: canonicalSoundboardPeerUserId(peer),
                roomId,
                payload: addPayload,
                surface: 'soundboard_upload_broadcast'
            });
            if (broadcastResult.sent) {
                sentSockets.add(peer.socket);
            }
        }
    }
}

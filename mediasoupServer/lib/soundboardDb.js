import { isoTimestamp } from './serverDateTime.js';
// soundboardDb.js
// Database access layer for soundboard functionality
// Handles sounds and per-room settings

import { db, isPostgres } from './kyselyDb.js';
import { DEFAULT_SOUNDBOARD_SETTINGS } from './soundboardPolicy.js';
import { requireRoomAccess } from './conversationAccessService.js';

function soundRowToDTO(row, { includeAudioData = false } = {}) {
    if (!row) return null;
    const soundId = Number(row.id);
    if (!Number.isSafeInteger(soundId) || soundId < 1) {
        throw new Error('soundboard sound row id must be a positive safe integer');
    }
    return {
        soundId,
        roomId: row.room_id ?? null,
        name: row.name,
        fileName: row.file_name,
        mimeType: row.mime_type,
        fileSizeBytes: row.file_size,
        durationMs: row.duration_ms,
        uploadedBy: row.uploaded_by ?? null,
        createdAt: isoTimestamp(row.created_at, 'soundboardSound.createdAt'),
        updatedAt: isoTimestamp(row.updated_at, 'soundboardSound.updatedAt'),
        ...(includeAudioData ? { audioData: row.audio_data } : {})
    };
}

function settingsRowToDTO(row) {
    if (!row) return null;
    return {
        roomId: row.room_id,
        enabled: Boolean(row.enabled),
        maxSounds: row.max_sounds,
        maxFileSizeBytes: row.max_file_size_bytes,
        maxDurationMs: row.max_duration_ms,
        allowedFormats: row.allowed_formats,
        cooldownMs: row.cooldown_ms,
        updatedBy: row.updated_by ?? null,
        updatedAt: null
    };
}

export async function getSoundboardSounds(roomId) {
    let query = db()
        .selectFrom('soundboard_sounds')
        .select(['id', 'room_id', 'name', 'file_name', 'mime_type', 'file_size', 'duration_ms', 'uploaded_by', 'created_at', 'updated_at'])
        .orderBy('name', 'asc');
    if (roomId) {
        // Return sounds for this room plus server-wide sounds (room_id IS NULL)
        query = query.where(eb => eb.or([
            eb('room_id', '=', roomId),
            eb('room_id', 'is', null)
        ]));
    } else {
        // No room context — return all server-wide sounds
        query = query.where('room_id', 'is', null);
    }
    const rows = await query.execute();
    return rows.map((row) => soundRowToDTO(row));
}

export async function getSoundboardSoundById(soundId) {
    const row = await db()
        .selectFrom('soundboard_sounds')
        .selectAll()
        .where('id', '=', soundId)
        .executeTakeFirst();
    return soundRowToDTO(row, { includeAudioData: true });
}

export async function getSoundboardSoundAudioById(soundId) {
    const row = await db()
        .selectFrom('soundboard_sounds')
        .select(['id', 'audio_data'])
        .where('id', '=', soundId)
        .executeTakeFirst();
    return row?.audio_data ?? null;
}

export async function getSoundboardSoundMetadata(soundId) {
    const row = await db()
        .selectFrom('soundboard_sounds')
        .select(['id', 'room_id', 'name', 'file_name', 'mime_type', 'file_size', 'duration_ms', 'uploaded_by', 'created_at', 'updated_at'])
        .where('id', '=', soundId)
        .executeTakeFirst();
    return soundRowToDTO(row);
}

export async function deleteSoundboardSound(soundId) {
    return db()
        .deleteFrom('soundboard_sounds')
        .where('id', '=', soundId)
        .executeTakeFirst();
}

export async function getSoundboardSettings(roomId) {
    const row = await db()
        .selectFrom('soundboard_settings')
        .selectAll()
        .where('room_id', '=', roomId)
        .executeTakeFirst();
    return settingsRowToDTO(row);
}

export async function upsertSoundboardSettings(roomId, settings) {
    const values = {
        room_id: roomId,
        enabled: settings.enabled ?? DEFAULT_SOUNDBOARD_SETTINGS.enabled,
        max_sounds: settings.maxSounds ?? DEFAULT_SOUNDBOARD_SETTINGS.maxSounds,
        max_file_size_bytes: settings.maxFileSizeBytes ?? DEFAULT_SOUNDBOARD_SETTINGS.maxFileSizeBytes,
        max_duration_ms: settings.maxDurationMs ?? DEFAULT_SOUNDBOARD_SETTINGS.maxDurationMs,
        allowed_formats: settings.allowedFormats ?? DEFAULT_SOUNDBOARD_SETTINGS.allowedFormats,
        cooldown_ms: settings.cooldownMs ?? DEFAULT_SOUNDBOARD_SETTINGS.cooldownMs,
        updated_by: settings.updatedBy ?? null
    };
    const updatePatch = { updated_by: values.updated_by };
    if (settings.enabled !== undefined) updatePatch.enabled = settings.enabled;
    if (settings.maxSounds !== undefined) updatePatch.max_sounds = settings.maxSounds;
    if (settings.maxFileSizeBytes !== undefined) updatePatch.max_file_size_bytes = settings.maxFileSizeBytes;
    if (settings.maxDurationMs !== undefined) updatePatch.max_duration_ms = settings.maxDurationMs;
    if (settings.allowedFormats !== undefined) updatePatch.allowed_formats = settings.allowedFormats;
    if (settings.cooldownMs !== undefined) updatePatch.cooldown_ms = settings.cooldownMs;

    const row = await db()
        .insertInto('soundboard_settings')
        .values(values)
        .onConflict((oc) => oc.column('room_id').doUpdateSet(updatePatch))
        .returningAll()
        .executeTakeFirst();
    return settingsRowToDTO(row);
}

/**
 * Atomically check sound count and insert if under the limit.
 * Prevents TOCTOU race where two concurrent uploads both pass the count check.
 * @returns {Object|null} The created sound, or null if limit reached
 */
export async function createSoundboardSoundUnderCurrentPolicy({ roomId, name, fileName, mimeType, fileSize, durationMs, audioData, uploadedBy }) {
    if (typeof roomId !== 'string' || roomId.trim() !== roomId || roomId.length === 0) {
        throw new Error('createSoundboardSoundUnderCurrentPolicy requires canonical roomId');
    }
    return db().transaction().execute(async (trx) => {
        await trx
            .insertInto('soundboard_settings')
            .values({
                room_id: roomId,
                enabled: DEFAULT_SOUNDBOARD_SETTINGS.enabled,
                max_sounds: DEFAULT_SOUNDBOARD_SETTINGS.maxSounds,
                max_file_size_bytes: DEFAULT_SOUNDBOARD_SETTINGS.maxFileSizeBytes,
                max_duration_ms: DEFAULT_SOUNDBOARD_SETTINGS.maxDurationMs,
                allowed_formats: DEFAULT_SOUNDBOARD_SETTINGS.allowedFormats,
                cooldown_ms: DEFAULT_SOUNDBOARD_SETTINGS.cooldownMs,
                updated_by: null
            })
            .onConflict((oc) => oc.column('room_id').doNothing())
            .execute();
        let settingsQuery = trx
            .selectFrom('soundboard_settings')
            .selectAll()
            .where('room_id', '=', roomId);
        if (isPostgres()) {
            settingsQuery = settingsQuery.forUpdate();
        }
        const settings = settingsRowToDTO(await settingsQuery.executeTakeFirstOrThrow());
        if (fileSize > settings.maxFileSizeBytes) {
            return { rejection: 'file_size', settings, sound: null };
        }
        if (durationMs > settings.maxDurationMs) {
            return { rejection: 'duration', settings, sound: null };
        }
        if (!new Set(settings.allowedFormats.split(',')).has(mimeType)) {
            return { rejection: 'format', settings, sound: null };
        }
        const countRow = await trx
            .selectFrom('soundboard_sounds')
            .select((eb) => eb.fn.countAll().as('sound_count'))
            .where('room_id', '=', roomId)
            .executeTakeFirstOrThrow();
        if (Number(countRow.sound_count) >= settings.maxSounds) {
            return { rejection: 'count', settings, sound: null };
        }
        await requireRoomAccess({
            userId: uploadedBy,
            roomId,
            action: 'manage',
            surface: 'soundboard_upload_commit',
            trx,
            queryDb: trx
        });
        const row = await trx
            .insertInto('soundboard_sounds')
            .values({
                room_id: roomId,
                name,
                file_name: fileName,
                mime_type: mimeType,
                file_size: fileSize,
                duration_ms: durationMs,
                audio_data: audioData,
                uploaded_by: uploadedBy
            })
            .returningAll()
            .executeTakeFirstOrThrow();
        return { rejection: null, settings, sound: soundRowToDTO(row, { includeAudioData: true }) };
    });
}

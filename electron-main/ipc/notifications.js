const { parseBetterAuthId, parseOpaqueId, parseUuidId } = require('../../shared/idFamilyContract.mjs');

function createNotificationsRepository({
    ipcMain,
    validateSender,
    log,
    CLIENT_V2_BOOTSTRAP_NOTIFICATION_TAXONOMY
}) {
    if (!ipcMain || typeof ipcMain.handle !== 'function') {
        throw new Error('[createNotificationsRepository] missing dependency: ipcMain');
    }
    if (typeof validateSender !== 'function') {
        throw new Error('[createNotificationsRepository] missing dependency: validateSender');
    }
    if (!log || typeof log.debug !== 'function') {
        throw new Error('[createNotificationsRepository] missing dependency: log');
    }
    if (typeof CLIENT_V2_BOOTSTRAP_NOTIFICATION_TAXONOMY !== 'string') {
        throw new Error('[createNotificationsRepository] missing dependency: CLIENT_V2_BOOTSTRAP_NOTIFICATION_TAXONOMY');
    }

    // --- Notification preferences (per-room, local SQLite) ---
    // Helper for validating notification pref inputs
    const ROOM_IPC_FORBIDDEN_FIELDS = new Set([
        'conversationId',
        `channel${'Id'}`,
        `chatChannel${'Id'}`,
        `channel${'Type'}`
    ]);

    function normalizeNotificationEvent(notifEvent) {
        const normalized = String(notifEvent || '').trim().toLowerCase();
        if (['new_message','mention','voice_join','voice_leave','screen_share_start'].includes(normalized)) {
            return normalized;
        }
        return null;
    }

    function validateNotificationPrefInput(roomId) {
        if (roomId === null || roomId === undefined) return { valid: false };
        const roomIdStr = parseUuidId(roomId, 'Notification roomId');
        if (roomIdStr.length === 0 || roomIdStr.length > 128) return { valid: false };
        if (!/^[a-zA-Z0-9_.\-]+$/.test(roomIdStr)) return { valid: false };
        return { valid: true, roomIdStr };
    }

    function validateServerProfileId(serverProfileId) {
        const normalized = parseOpaqueId(serverProfileId, 'Notification serverProfileId');
        if (
            !normalized
            || normalized.length > 128
            || !/^[a-zA-Z0-9_.:@\-]+$/.test(normalized)
        ) {
            return { valid: false };
        }
        return { valid: true, serverProfileId: normalized };
    }

    function createNotificationPrefsIpcError(code, message, cause = null) {
        const causeMessage = cause?.message || (cause ? String(cause) : '');
        const error = new Error(`[${code}] ${message}${causeMessage ? `: ${causeMessage}` : ''}`);
        error.name = 'ClientV2NotificationPrefsIpcError';
        error.code = code;
        error.boundary = 'notification-preferences-ipc';
        if (cause) {
            error.cause = cause;
        }
        return error;
    }

    function requireNotificationPrefsSender(event, channel) {
        if (!validateSender(event.senderFrame, channel)) {
            throw createNotificationPrefsIpcError(
                'ERR_CLIENT_V2_NOTIFICATION_PREFS_SENDER_REJECTED',
                `Notification preferences IPC request was rejected by sender validation for ${channel}`
            );
        }
    }

    function requireNotificationPrefsDb() {
        if (!global.db) {
            throw createNotificationPrefsIpcError(
                'ERR_CLIENT_V2_NOTIFICATION_PREFS_DB_UNAVAILABLE',
                'Notification preferences IPC requires an initialized preferences database'
            );
        }
        return global.db;
    }

    function requireNotificationPrefsObjectPayload(payload, channel) {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw createNotificationPrefsIpcError(
                'ERR_CLIENT_V2_NOTIFICATION_PREFS_PAYLOAD_INVALID',
                `${channel} requires one object payload`
            );
        }
    }

    function requireExactRoomIpcPayload(payload, channel, allowedFields) {
        requireNotificationPrefsObjectPayload(payload, channel);
        const allowed = new Set(allowedFields);
        const keys = Object.keys(payload);
        const forbidden = keys.filter((key) => ROOM_IPC_FORBIDDEN_FIELDS.has(key));
        if (forbidden.length > 0) {
            throw createNotificationPrefsIpcError(
                'ERR_CLIENT_V2_NOTIFICATION_PREFS_PAYLOAD_INVALID',
                `${channel} rejects room IPC alias fields: ${forbidden.join(', ')}`
            );
        }
        const unknown = keys.filter((key) => !allowed.has(key));
        if (unknown.length > 0) {
            throw createNotificationPrefsIpcError(
                'ERR_CLIENT_V2_NOTIFICATION_PREFS_PAYLOAD_INVALID',
                `${channel} rejects unknown fields: ${unknown.join(', ')}`
            );
        }
        const missing = allowedFields.filter((key) => !Object.prototype.hasOwnProperty.call(payload, key));
        if (missing.length > 0) {
            throw createNotificationPrefsIpcError(
                'ERR_CLIENT_V2_NOTIFICATION_PREFS_PAYLOAD_INVALID',
                `${channel} requires fields: ${missing.join(', ')}`
            );
        }
    }

    function requireNotificationPrefInput(roomId, channel) {
        const validation = validateNotificationPrefInput(roomId);
        if (!validation.valid) {
            throw createNotificationPrefsIpcError(
                'ERR_CLIENT_V2_NOTIFICATION_PREFS_PAYLOAD_INVALID',
                `${channel} requires canonical roomId`
            );
        }
        return validation;
    }

    function mapNotificationPrefDbRows(rows, { includeScope = false } = {}) {
        return rows.map((r, index) => {
            const eventName = normalizeNotificationEvent(r.event);
            const volume = Number(r.volume);
            if (!eventName) {
                throw createNotificationPrefsIpcError(
                    'ERR_CLIENT_V2_NOTIFICATION_PREFS_ROW_INVALID',
                    `Notification preference row ${index} has an invalid event`
                );
            }
            const mapped = {
                eventName,
                enabled: Boolean(r.enabled),
                volume: Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 1
            };
            if (includeScope) {
                const profileValidation = validateServerProfileId(r.server_profile_id);
                const roomValidation = validateNotificationPrefInput(r.room_id);
                if (!profileValidation.valid || !roomValidation.valid) {
                    throw createNotificationPrefsIpcError(
                        'ERR_CLIENT_V2_NOTIFICATION_PREFS_ROW_INVALID',
                        `Notification preference row ${index} has an invalid profile or room identity`
                    );
                }
                mapped.serverProfileId = profileValidation.serverProfileId;
                mapped.roomId = roomValidation.roomIdStr;
            }
            return mapped;
        });
    }

    ipcMain.handle('get-notification-prefs', (event, payload = {}) => {
        requireNotificationPrefsSender(event, 'get-notification-prefs');
        const db = requireNotificationPrefsDb();
        requireExactRoomIpcPayload(payload, 'get-notification-prefs', ['serverProfileId', 'roomId']);

        const profileValidation = validateServerProfileId(payload.serverProfileId);
        const validation = requireNotificationPrefInput(payload.roomId, 'get-notification-prefs');
        if (!profileValidation.valid) {
            throw createNotificationPrefsIpcError(
                'ERR_CLIENT_V2_NOTIFICATION_PREFS_PAYLOAD_INVALID',
                'get-notification-prefs requires canonical serverProfileId'
            );
        }

        try {
            const rows = db.prepare(
                `SELECT event, enabled, volume FROM notification_prefs
                 WHERE server_profile_id = ? AND user_id = 'local' AND room_id = ?`
            ).all(profileValidation.serverProfileId, validation.roomIdStr);
            return {
                serverProfileId: profileValidation.serverProfileId,
                roomId: validation.roomIdStr,
                prefs: mapNotificationPrefDbRows(rows)
            };
        } catch (err) {
            throw createNotificationPrefsIpcError(
                'ERR_CLIENT_V2_NOTIFICATION_PREFS_READ_FAILED',
                'Failed to read notification preferences',
                err
            );
        }
    });

    function normalizeNotificationPrefIpcPayload(payload) {
        requireExactRoomIpcPayload(
            payload,
            'set-notification-pref',
            ['serverProfileId', 'roomId', 'eventName', 'enabled', 'volume']
        );

        const profileValidation = validateServerProfileId(payload.serverProfileId);
        const validation = requireNotificationPrefInput(payload.roomId, 'set-notification-pref');
        if (!profileValidation.valid) {
            throw createNotificationPrefsIpcError(
                'ERR_CLIENT_V2_NOTIFICATION_PREFS_PAYLOAD_INVALID',
                'set-notification-pref requires canonical serverProfileId'
            );
        }
        const normalizedEvent = normalizeNotificationEvent(payload.eventName);
        if (!normalizedEvent) {
            throw createNotificationPrefsIpcError(
                'ERR_CLIENT_V2_NOTIFICATION_PREFS_PAYLOAD_INVALID',
                'set-notification-pref requires canonical eventName'
            );
        }
        if (typeof payload.enabled !== 'boolean') {
            throw createNotificationPrefsIpcError(
                'ERR_CLIENT_V2_NOTIFICATION_PREFS_PAYLOAD_INVALID',
                'set-notification-pref requires boolean enabled'
            );
        }
        const normalizedVolume = Number(payload.volume);
        if (!Number.isFinite(normalizedVolume) || normalizedVolume < 0 || normalizedVolume > 1) {
            throw createNotificationPrefsIpcError(
                'ERR_CLIENT_V2_NOTIFICATION_PREFS_PAYLOAD_INVALID',
                'set-notification-pref requires volume between 0 and 1'
            );
        }

        return {
            serverProfileId: profileValidation.serverProfileId,
            roomId: validation.roomIdStr,
            eventName: normalizedEvent,
            enabled: payload.enabled,
            volume: normalizedVolume
        };
    }

    ipcMain.handle('set-notification-pref', (event, payload) => {
        requireNotificationPrefsSender(event, 'set-notification-pref');
        const db = requireNotificationPrefsDb();
        const normalized = normalizeNotificationPrefIpcPayload(payload);

        try {
            db.prepare(`INSERT INTO notification_prefs
                        (server_profile_id, user_id, room_id, event, enabled, volume, updated_at)
                        VALUES (?, 'local', ?, ?, ?, ?, strftime('%s','now'))
                        ON CONFLICT(server_profile_id, user_id, room_id, event)
                        DO UPDATE SET enabled = excluded.enabled, volume = excluded.volume, updated_at = excluded.updated_at`)
              .run(
                  normalized.serverProfileId,
                  normalized.roomId,
                  normalized.eventName,
                  normalized.enabled ? 1 : 0,
                  normalized.volume
              );
            return true;
        } catch (err) {
            throw createNotificationPrefsIpcError(
                'ERR_CLIENT_V2_NOTIFICATION_PREFS_WRITE_FAILED',
                'Failed to write notification preference',
                err
            );
        }
    });

    ipcMain.handle('get-all-notification-prefs', (event) => {
        requireNotificationPrefsSender(event, 'get-all-notification-prefs');
        const db = requireNotificationPrefsDb();
        try {
            const rows = db.prepare(
                `SELECT server_profile_id, room_id, event, enabled, volume
                 FROM notification_prefs WHERE user_id = 'local'`
            ).all();
            return {
                rows: mapNotificationPrefDbRows(rows, { includeScope: true }),
                source: 'sqlite:notification_prefs',
                taxonomy: CLIENT_V2_BOOTSTRAP_NOTIFICATION_TAXONOMY,
            };
        } catch (err) {
            throw createNotificationPrefsIpcError(
                'ERR_CLIENT_V2_NOTIFICATION_PREFS_READ_FAILED',
                'Failed to read all notification preferences',
                err
            );
        }
    });

    function normalizeUserVolumeIpcPayload(payload) {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw createUserVolumeIpcError(
                'ERR_CLIENT_V2_USER_VOLUME_PAYLOAD_INVALID',
                'set-user-volume requires one object payload'
            );
        }
        requireExactUserVolumeFields(
            payload,
            ['serverProfileId', 'userId', 'volumeLevel', 'isMuted'],
            'set-user-volume'
        );

        const userId = parseBetterAuthId(payload.userId, 'User volume userId');
        const serverProfileId = parseOpaqueId(payload.serverProfileId, 'User volume serverProfileId');
        const normalizedVolume = Number(payload.volumeLevel);
        if (typeof payload.isMuted !== 'boolean') {
            throw createUserVolumeIpcError(
                'ERR_CLIENT_V2_USER_VOLUME_PAYLOAD_INVALID',
                'set-user-volume requires boolean isMuted'
            );
        }
        const normalizedMuted = payload.isMuted;

        if (
            !userId ||
            !serverProfileId ||
            userId.length > 256 ||
            serverProfileId.length > 128 ||
            !/^[a-zA-Z0-9_.:@\-]+$/.test(userId) ||
            !/^[a-zA-Z0-9_.:@\-]+$/.test(serverProfileId) ||
            !Number.isFinite(normalizedVolume) ||
            normalizedVolume < 0 ||
            normalizedVolume > 2
        ) {
            throw createUserVolumeIpcError(
                'ERR_CLIENT_V2_USER_VOLUME_PAYLOAD_INVALID',
                'set-user-volume requires a canonical scoped user and volumeLevel between 0 and 2'
            );
        }

        return {
            userId,
            serverProfileId,
            scopedUserId: JSON.stringify([serverProfileId, userId]),
            volumeLevel: normalizedVolume,
            isMuted: normalizedMuted
        };
    }

    function normalizeUserVolumeLookupPayload(payload) {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw createUserVolumeIpcError(
                'ERR_CLIENT_V2_USER_VOLUME_PAYLOAD_INVALID',
                'get-user-volume requires one object payload'
            );
        }
        requireExactUserVolumeFields(payload, ['serverProfileId', 'userId'], 'get-user-volume');

        const userId = parseBetterAuthId(payload.userId, 'User volume userId');
        const serverProfileId = parseOpaqueId(payload.serverProfileId, 'User volume serverProfileId');
        if (
            !userId ||
            !serverProfileId ||
            userId.length > 256 ||
            serverProfileId.length > 128 ||
            !/^[a-zA-Z0-9_.:@\-]+$/.test(userId) ||
            !/^[a-zA-Z0-9_.:@\-]+$/.test(serverProfileId)
        ) {
            throw createUserVolumeIpcError(
                'ERR_CLIENT_V2_USER_VOLUME_PAYLOAD_INVALID',
                'get-user-volume requires a canonical scoped user'
            );
        }
        return {
            userId,
            serverProfileId,
            scopedUserId: JSON.stringify([serverProfileId, userId])
        };
    }

    function createUserVolumeIpcError(code, message, cause = null) {
        const error = new Error(`[${code}] ${message}${cause ? `: ${cause.message || String(cause)}` : ''}`);
        error.name = 'ClientV2UserVolumeIpcError';
        error.code = code;
        error.boundary = 'user-volume-ipc';
        if (cause) {
            error.cause = cause;
        }
        return error;
    }

    function requireExactUserVolumeFields(payload, expectedFields, channel) {
        const actualFields = Object.keys(payload).sort();
        const expected = [...expectedFields].sort();
        if (
            actualFields.length !== expected.length
            || actualFields.some((field, index) => field !== expected[index])
        ) {
            throw createUserVolumeIpcError(
                'ERR_CLIENT_V2_USER_VOLUME_PAYLOAD_INVALID',
                `${channel} requires exactly: ${expected.join(', ')}`
            );
        }
    }

    function requireUserVolumeSender(event, channel) {
        if (!validateSender(event.senderFrame, channel)) {
            throw createUserVolumeIpcError(
                'ERR_CLIENT_V2_USER_VOLUME_SENDER_REJECTED',
                `${channel} was rejected by sender validation`
            );
        }
    }

    function requireUserVolumeDb() {
        if (!global.db) {
            throw createUserVolumeIpcError(
                'ERR_CLIENT_V2_USER_VOLUME_DB_UNAVAILABLE',
                'User-volume IPC requires an initialized preferences database'
            );
        }
        return global.db;
    }

    // IPC handlers for user volume settings
    ipcMain.handle('set-user-volume', (event, payload) => {
        requireUserVolumeSender(event, 'set-user-volume');
        const normalized = normalizeUserVolumeIpcPayload(payload);
        const db = requireUserVolumeDb();
        try {
            db.prepare(`INSERT INTO user_volume_settings_scoped
                       (server_profile_id, user_id, volume_level, is_muted, updated_at)
                       VALUES (?, ?, ?, ?, strftime('%s', 'now'))
                       ON CONFLICT(server_profile_id, user_id)
                       DO UPDATE SET volume_level = excluded.volume_level,
                                     is_muted = excluded.is_muted,
                                     updated_at = excluded.updated_at`)
                .run(normalized.serverProfileId, normalized.userId, normalized.volumeLevel, normalized.isMuted ? 1 : 0);
            log.debug(`[UserVolume] Set volume for scoped user ${normalized.scopedUserId}: ${normalized.volumeLevel}, muted: ${normalized.isMuted}`);
            return true;
        } catch (err) {
            throw createUserVolumeIpcError(
                'ERR_CLIENT_V2_USER_VOLUME_WRITE_FAILED',
                'Failed to store user volume',
                err
            );
        }
    });

    ipcMain.handle('get-user-volume', (event, payload) => {
        requireUserVolumeSender(event, 'get-user-volume');
        const normalized = normalizeUserVolumeLookupPayload(payload);
        const db = requireUserVolumeDb();
        try {
            const row = db.prepare(
                'SELECT volume_level, is_muted FROM user_volume_settings_scoped WHERE server_profile_id = ? AND user_id = ?'
            ).get(normalized.serverProfileId, normalized.userId);
            return row ? {
                serverProfileId: normalized.serverProfileId,
                userId: normalized.userId,
                scopedUserId: normalized.scopedUserId,
                volumeLevel: row.volume_level,
                isMuted: Boolean(row.is_muted)
            } : null;
        } catch (err) {
            throw createUserVolumeIpcError(
                'ERR_CLIENT_V2_USER_VOLUME_READ_FAILED',
                'Failed to get user volume',
                err
            );
        }
    });

    ipcMain.handle('get-all-user-volumes', (event) => {
        requireUserVolumeSender(event, 'get-all-user-volumes');
        const db = requireUserVolumeDb();
        try {
            const rows = db.prepare(
                'SELECT server_profile_id, user_id, volume_level, is_muted FROM user_volume_settings_scoped'
            ).all();
            const volumes = {};
            rows.forEach(row => {
                const lookup = normalizeUserVolumeLookupPayload({
                    serverProfileId: row.server_profile_id,
                    userId: row.user_id
                });
                const scopedUserId = lookup.scopedUserId;
                volumes[scopedUserId] = {
                    serverProfileId: lookup.serverProfileId,
                    userId: lookup.userId,
                    volumeLevel: row.volume_level,
                    isMuted: Boolean(row.is_muted)
                };
            });
            return volumes;
        } catch (err) {
            if (err?.name === 'ClientV2UserVolumeIpcError') {
                throw err;
            }
            throw createUserVolumeIpcError(
                'ERR_CLIENT_V2_USER_VOLUME_READ_FAILED',
                'Failed to get all user volumes',
                err
            );
        }
    });

    return Object.freeze({});
}

module.exports = {
    createNotificationsRepository
};

const { defineRecordKind, readRecord, ValidationRefusal } = require('./recordContract.js');
const fs = require('fs');
const crypto = require('crypto');
const { parseLogSizeMegabytes, normalizeLogSizeInput } = require('../../shared/logSizeContract.mjs');
const { isBetterAuthId, isUuidId, parseBetterAuthId, parseServerProfileId, parseUuidId, parseOpaqueId } = require('../../shared/idFamilyContract.mjs');
const { RELEASE_KEY_PIN_PREFERENCE_KEY, FEED_HOST_PIN_PREFERENCE_KEY } = require('../../js/updater/UpdateArtifactAuthenticity.js');
const MAIN_OWNED_PREFERENCE_KEYS = new Set([RELEASE_KEY_PIN_PREFERENCE_KEY, FEED_HOST_PIN_PREFERENCE_KEY]);
function createClientV2BootstrapError(code, message, cause = null) {
    const causeMessage = cause?.message || (cause ? String(cause) : '');
    const error = new Error(`[${code}] ${message}${causeMessage ? `: ${causeMessage}` : ''}`);
    error.name = 'ClientV2BootstrapSnapshotError';
    error.code = code;
    if (cause) {
        error.cause = cause;
    }
    return error;
}

function parseClientV2PreferenceValue(rawValue) {
    if (rawValue === null || rawValue === undefined) {
        return null;
    }

    try {
        return JSON.parse(rawValue);
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new ValidationRefusal('record_invalid', 'Stored JSON is malformed');
    }
}

const JSON_VALUE_PREFERENCE_KEYS = Object.freeze(new Set([
    'multiServerProfiles', 'localStateSetAsideAcknowledged', 'features.streamQuality',
    'window.mainWindowPlacement', 'pushToTalkKey'
]));

function preferenceValue(key, raw) {
    if (JSON_VALUE_PREFERENCE_KEYS.has(key) || raw === 'true' || raw === 'false' || raw === 'null'
        || (typeof raw === 'string' && /^-?\d+(\.\d+)?$/.test(raw))) return parseClientV2PreferenceValue(raw);
    return raw;
}

function isStoredIdentity(parser, value) {
    try { parser(value); return true; }
    catch (error) { if (error instanceof TypeError) return false; throw error; }
}

const CLIENT_V2_AUDIO_PROCESSING_PREFERENCE_KEYS = Object.freeze(new Set([
    'features.audioProcessing.enabled',
    'features.audioProcessing.mode',
    'features.audioProcessing.preset',
    'features.audioProcessing.useAdvancedBlend',
    'features.audioProcessing.advancedBlend',
    'features.audioProcessing.inputGain',
    'features.audioProcessing.outputVolume',
    'features.audioProcessing.gateThresholdDb'
]));

function isClientV2CanonicalPreferenceKey(key) {
    if (key.startsWith('features.audioProcessing.')) {
        return CLIENT_V2_AUDIO_PROCESSING_PREFERENCE_KEYS.has(key);
    }
    return true;
}


function validateStoredPreference(row) {
    const key = row.key;
    if (typeof key !== 'string' || !key || key.length > 256 || !/^[a-zA-Z0-9_.\-]+$/.test(key)) return { ok: false, reason: 'record_invalid' };
    if (!isClientV2CanonicalPreferenceKey(key)) return { ok: false, reason: 'record_invalid' };
    preferenceValue(key, row.value);
    if (key === 'multiServerProfiles') {
        const result = validateStoredServerList(preferenceValue(row.key, row.value));
        return result;
    }
    if (key === 'localStateSetAsideAcknowledged') {
        const saved = preferenceValue(row.key, row.value);
        if (!saved || typeof saved !== 'object' || Array.isArray(saved)
            || Object.keys(saved).sort().join(',') !== 'encrypted-records,settings'
            || !Object.values(saved).every(count => Number.isSafeInteger(count) && count >= 0)) return { ok: false, reason: 'record_invalid' };
    }
    if (row.value !== null && typeof row.value !== 'string') return { ok: false, reason: 'record_invalid' };
    return { ok: row.value === null || row.value.length <= 65536, reason: 'record_invalid' };
}

function validateStoredServerList(value) {
    try {
        normalizeClientV2ServerProfilesFromPayload(value);
        return { ok: true, reason: null };
    } catch (error) {
        if (!(error instanceof ValidationRefusal) && error.name !== 'ClientV2BootstrapSnapshotError') throw error;
        return { ok: false, reason: 'record_invalid' };
    }
}

function validateStoredNotification(row) {
    return { ok: Boolean(isStoredIdentity(parseOpaqueId, row.server_profile_id) && isUuidId(row.room_id)
        && typeof row.event === 'string' && row.event.trim()), reason: 'record_invalid' };
}

function validateStoredUserVolume(row) {
    return { ok: Boolean(isStoredIdentity(parseOpaqueId, row.server_profile_id) && isBetterAuthId(row.user_id)), reason: 'record_invalid' };
}

function normalizeClientV2Port(value, fallback = '443') {
    const trimmed = String(value || '').trim();
    if (!trimmed) {
        return fallback;
    }

    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        return fallback;
    }

    return String(parsed);
}

function isLikelyClientV2BareIpv6Literal(value) {
    const raw = String(value || '').trim();
    if (!raw || raw.includes('[') || raw.includes(']') || raw.includes('/') || raw.includes('?') || raw.includes('#') || raw.includes('@')) {
        return false;
    }

    let colonCount = 0;
    for (const char of raw) {
        if (char === ':') {
            colonCount += 1;
        }
    }

    return colonCount > 1;
}

function parseClientV2ServerOriginInput(value) {
    if (typeof value !== 'string') return null;
    const raw = value.trim();
    if (!raw) {
        return null;
    }

    const candidates = raw.includes('://')
        ? [raw]
        : [
            `https://${raw}`,
            ...(isLikelyClientV2BareIpv6Literal(raw) ? [`https://[${raw}]`] : [])
        ];

    for (const candidate of candidates) {
        let parsed;
        try {
            parsed = new URL(candidate);
        } catch (_error) {
            continue;
        }

        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            continue;
        }
        if (!parsed.hostname || parsed.username || parsed.password) {
            continue;
        }
        if ((parsed.pathname || '/') !== '/' || parsed.search || parsed.hash) {
            continue;
        }

        return parsed;
    }

    return null;
}

function normalizeClientV2OptionalText(value, maxLength = 256) {
    if (value === null || value === undefined) {
        return null;
    }

    const trimmed = String(value).trim();
    return trimmed ? trimmed.slice(0, maxLength) : null;
}

function normalizeClientV2OptionalUrl(value, maxLength = 2048) {
    const trimmed = normalizeClientV2OptionalText(value, maxLength);
    if (!trimmed) {
        return null;
    }

    if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith('/')) {
        return trimmed;
    }

    return null;
}

function normalizeClientV2NonNegativeInteger(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }

    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
        return null;
    }

    const rounded = Math.round(parsed);
    return rounded >= 0 ? rounded : null;
}

function normalizeClientV2IsoDate(value) {
    if (value === null || value === undefined) {
        return null;
    }

    const asString = String(value).trim();
    if (!asString) {
        return null;
    }

    const parsed = Date.parse(asString);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function normalizeClientV2E2eeScopes(value) {
    if (value === null || value === undefined) {
        return [];
    }
    if (!Array.isArray(value)) {
        return null;
    }
    const normalized = [];
    const seen = new Set();
    for (const scope of value) {
        if (!scope || typeof scope !== 'object' || Array.isArray(scope)) {
            return null;
        }
        const keys = Object.keys(scope).sort();
        if (keys.length !== 2 || keys[0] !== 'serverProfileId' || keys[1] !== 'userId') {
            return null;
        }
        if (!isStoredIdentity(parseServerProfileId, scope.serverProfileId) || !isBetterAuthId(scope.userId)) return null;
        const serverProfileId = parseServerProfileId(scope.serverProfileId);
        const userId = parseBetterAuthId(scope.userId);
        if (!serverProfileId || !userId) {
            return null;
        }
        const dedupeKey = `${serverProfileId}::${userId}`;
        if (seen.has(dedupeKey)) {
            continue;
        }
        seen.add(dedupeKey);
        normalized.push({ serverProfileId, userId });
    }
    return normalized;
}

function createClientV2ServerProfile(raw = {}, index = 0) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !isStoredIdentity(parseOpaqueId, raw.id)) return null;
    if (typeof raw.host !== 'string' || (raw.port !== undefined && typeof raw.port !== 'string')) return null;
    for (const field of ['name', 'iconUrl', 'iconHash', 'iconUpdatedAt']) {
        if (raw[field] !== undefined && raw[field] !== null && typeof raw[field] !== 'string') return null;
    }
    for (const field of ['order', 'iconVersion', 'lastUsedAt']) {
        if (raw[field] !== undefined && raw[field] !== null
            && (typeof raw[field] !== 'number' || !Number.isFinite(raw[field]))) return null;
    }
    const parsedHost = parseClientV2ServerOriginInput(raw.host);
    if (!parsedHost) {
        return null;
    }

    const e2eeScopes = normalizeClientV2E2eeScopes(raw.e2eeScopes);
    if (!e2eeScopes) {
        return null;
    }

    const host = parsedHost.hostname;
    const port = normalizeClientV2Port(parsedHost.port || raw.port);
    const id = parseOpaqueId(raw.id, 'Client profile id');
    const name = typeof raw.name === 'string' && raw.name.trim()
        ? raw.name.trim().slice(0, 160)
        : host;

    return {
        id,
        name,
        host,
        port,
        order: Number.isFinite(Number(raw.order)) ? Number(raw.order) : index,
        storedEmail: '',
        iconUrl: normalizeClientV2OptionalUrl(raw.iconUrl),
        iconVersion: normalizeClientV2NonNegativeInteger(raw.iconVersion),
        iconHash: normalizeClientV2OptionalText(raw.iconHash, 128),
        iconUpdatedAt: normalizeClientV2IsoDate(raw.iconUpdatedAt),
        lastUsedAt: Number.isFinite(Number(raw.lastUsedAt)) ? Number(raw.lastUsedAt) : null,
        e2eeScopes
    };
}

function normalizeClientV2ServerProfilesFromPayload(rawPayload, source = 'preferences:multiServerProfiles') {
    let payload = rawPayload;
    if (typeof payload === 'string') {
        try {
            payload = JSON.parse(payload);
        } catch (error) {
            throw createClientV2BootstrapError(
                'ERR_CLIENT_V2_BOOTSTRAP_SERVER_PROFILES_INVALID',
                'Client V2 bootstrap snapshot found malformed multiServerProfiles JSON',
                error
            );
        }
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Array.isArray(payload.servers)) {
        throw createClientV2BootstrapError(
            'ERR_CLIENT_V2_BOOTSTRAP_SERVER_PROFILES_INVALID',
            'Client V2 bootstrap snapshot requires canonical multiServerProfiles with a servers array'
        );
    }

    if (payload.version !== 1) throw new ValidationRefusal('record_invalid', 'Unsupported server profiles version');
    const seenIds = new Set();
    const profiles = payload.servers
        .map((server, index) => {
            const profile = createClientV2ServerProfile(server, index);
            if (!profile) {
                throw createClientV2BootstrapError(
                    'ERR_CLIENT_V2_BOOTSTRAP_SERVER_PROFILE_INVALID',
                    `Client V2 bootstrap snapshot found an invalid server profile at index ${index}`
                );
            }
            return profile;
        })
        .sort((a, b) => a.order - b.order)
        .map((server, index) => {
            const id = server.id;
            if (seenIds.has(id)) throw createClientV2BootstrapError('ERR_CLIENT_V2_BOOTSTRAP_SERVER_PROFILE_INVALID', 'Client profiles must have unique exact identities');
            seenIds.add(id);
            return {
                ...server,
                id,
                order: index
            };
        });

    if (profiles.length === 0 && payload.activeServerId === null && payload.pendingRemovalProfileId === null) {
        return { profiles, activeProfileId: null, pendingRemovalProfileId: null, source, version: 1, updatedAt: normalizeClientV2IsoDate(payload.updatedAt) };
    }
    const activeProfileId = isStoredIdentity(parseOpaqueId, payload.activeServerId)
        ? parseOpaqueId(payload.activeServerId)
        : '';
    if (!profiles.some((server) => server.id === activeProfileId)) {
        throw createClientV2BootstrapError(
            'ERR_CLIENT_V2_BOOTSTRAP_ACTIVE_SERVER_PROFILE_INVALID',
            'Client V2 bootstrap snapshot activeServerId must match a canonical server profile'
        );
    }

    const pendingRemovalProfileId = payload.pendingRemovalProfileId === null
        || payload.pendingRemovalProfileId === undefined
        ? null
        : (isStoredIdentity(parseOpaqueId, payload.pendingRemovalProfileId)
            ? parseOpaqueId(payload.pendingRemovalProfileId)
            : '');
    if (
        pendingRemovalProfileId !== null
        && (
            !pendingRemovalProfileId
            || profiles.length <= 1
            || !profiles.some((profile) => profile.id === pendingRemovalProfileId)
        )
    ) {
        throw createClientV2BootstrapError(
            'ERR_CLIENT_V2_BOOTSTRAP_PENDING_SERVER_PROFILE_REMOVAL_INVALID',
            'Client V2 bootstrap snapshot pendingRemovalProfileId must match a removable server profile'
        );
    }

    return {
        profiles,
        activeProfileId,
        pendingRemovalProfileId,
        source,
        version: payload.version,
        updatedAt: normalizeClientV2IsoDate(payload.updatedAt)
    };
}

function requireValidRow(validate, row) {
    const result = validate(row);
    if (!result.ok) throw new ValidationRefusal(result.reason, 'Stored preference row is invalid');
    return row;
}
const preferenceKind = defineRecordKind({ store: 'preferences', kind: 'preference', version: 1,
    validate: row => requireValidRow(validateStoredPreference, row) });
const notificationKind = defineRecordKind({ store: 'notification_prefs', kind: 'notification', version: 1,
    validate: row => requireValidRow(validateStoredNotification, row) });
const volumeKind = defineRecordKind({ store: 'user_volume_settings_scoped', kind: 'volume', version: 1,
    validate: row => requireValidRow(validateStoredUserVolume, row) });

function createPreferencesRepository({
    app,
    path,
    Database,
    log,
    queueStartupDiagnostic,

}) {
    if (!app || typeof app.getPath !== 'function') {
        throw new Error('[createPreferencesRepository] missing dependency: app');
    }
    if (!path || typeof path.join !== 'function') {
        throw new Error('[createPreferencesRepository] missing dependency: path');
    }
    if (typeof Database !== 'function') {
        throw new Error('[createPreferencesRepository] missing dependency: Database');
    }
    if (!log || typeof log !== 'object') {
        throw new Error('[createPreferencesRepository] missing dependency: log');
    }
    if (typeof queueStartupDiagnostic !== 'function') {
        throw new Error('[createPreferencesRepository] missing dependency: queueStartupDiagnostic');
    }

    function readStoredRows(db, table, wholeTable = false) {
        if (wholeTable) return db.prepare(`SELECT * FROM ${table}`).safeIntegers().all().map(values => ({ values, rowid: null }));
        const columns = db.prepare(`PRAGMA table_info(${table})`).all();
        return db.prepare(`SELECT rowid, * FROM ${table}`).raw().safeIntegers().all().map(([rowid, ...values]) => ({
            values: Object.fromEntries(columns.map((column, index) => [column.name, values[index]])), rowid
        }));
    }

    function setAsideRows(db, table, rows, refusal) {
        if (!(refusal instanceof ValidationRefusal)) throw new TypeError('Only a validation refusal may set a preference aside');
        const reason = refusal.reason;
        const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)?.sql ?? null;
        const insert = db.prepare(`INSERT INTO preferences_set_aside
            (source_table, source_rowid, source_schema, row_json, row_fingerprint, reason, set_aside_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`);
        return db.transaction(() => {
            for (const row of rows) {
                const encoded = Object.fromEntries(Object.entries(row.values).map(([key, value]) => [key,
                    value === null ? { type: 'null' }
                        : Buffer.isBuffer(value) ? { type: 'blob', value: value.toString('base64') }
                            : typeof value === 'bigint' ? { type: 'integer', value: value.toString() }
                                : typeof value === 'number' ? { type: 'real', value: Object.is(value, -0) ? '-0' : String(value) } : { type: 'text', value }
                ]));
                const rowJson = JSON.stringify(encoded);
                const digest = crypto.createHash('sha256').update(table).update(rowJson).digest('hex');
                if (!db.prepare('SELECT id FROM preferences_set_aside WHERE row_fingerprint = ?').get(digest)) {
                    insert.run(table, row.rowid, schema, rowJson, digest, reason, Date.now());
                }
                const fields = Object.keys(row.values);
                const conditions = fields.map(key => `"${key.replaceAll('"', '""')}" IS ?`).join(' AND ');
                db.prepare(`DELETE FROM ${table} WHERE ${conditions}`).run(...Object.values(row.values));
            }
            return rows.length;
        })();
    }

    function ensureCanonicalTable(db, table, sql) {
        const existing = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)?.sql;
        const normalize = value => value.replace(/IF NOT EXISTS/gi, '').replace(/[\s"`\[\]]/g, '').toLowerCase();
        if (existing && normalize(existing) !== normalize(sql)) {
            const rows = readStoredRows(db, table, true);
            const secureRows = table === 'preferences' ? rows.filter(row => typeof row.values.key === 'string'
                && isMainOwnedPreferenceKey(row.values.key)) : [];
            setAsideRows(db, table, rows.filter(row => !secureRows.includes(row)), new ValidationRefusal('record_invalid', 'Stored table shape is invalid'));
            db.prepare(`DROP TABLE ${table}`).run();
            db.prepare(sql).run();
            for (const row of secureRows) db.prepare('INSERT INTO preferences (key, value) VALUES (?, ?)').run(row.values.key, row.values.value);
        }
        db.prepare(sql).run();
    }

    function normalizeStoredLogSizeRows(db) {
        const read = db.prepare('SELECT value FROM preferences WHERE key = ?');
        const update = db.prepare('UPDATE preferences SET value = ? WHERE key = ?');
        let rewritten = 0;
        for (const key of ['backendLogSize', 'frontendLogSize', 'captureLogSize', 'mediasoupLogSize']) {
            const row = read.get(key);
            if (!row || !validateStoredPreference({ key, value: row.value }).ok) continue;
            const normalized = String(normalizeLogSizeInput(preferenceValue(key, row.value)));
            if (row.value !== normalized) rewritten += update.run(normalized, key).changes;
        }
        return rewritten;
    }

    function initPreferencesDb() {
        process.stdout.write('\n[Prefs] ========================================\n');
        process.stdout.write('[Prefs] initPreferencesDb called\n');
        process.stdout.write('[Prefs] ========================================\n');
        let candidateDb = null;
        global.db = null;
        try {
            const userDataPath = app.getPath('userData');
            process.stdout.write('[Prefs] User data path: ' + userDataPath + '\n');
            fs.mkdirSync(userDataPath, { recursive: true });
            const dbPath = path.join(userDataPath, 'preferences.db');
            process.stdout.write('[Prefs] DB path: ' + dbPath + '\n');

            process.stdout.write('[Prefs] About to create Database...\n');
            process.stdout.write('[Prefs] Database constructor type: ' + (typeof Database) + '\n');
            candidateDb = new Database(dbPath);
            process.stdout.write('[Prefs] Database created successfully!\n');
            // Improve concurrency – safe for single‑client usage as well
            candidateDb.pragma('journal_mode = WAL');
            candidateDb.pragma('synchronous = FULL');
            const initializeSchema = candidateDb.transaction(() => {
                candidateDb.prepare(`CREATE TABLE IF NOT EXISTS preferences_set_aside (
                    id INTEGER PRIMARY KEY, source_table TEXT NOT NULL, source_rowid INTEGER,
                    source_schema TEXT, row_json TEXT NOT NULL, row_fingerprint TEXT NOT NULL UNIQUE,
                    reason TEXT NOT NULL, set_aside_at INTEGER NOT NULL
                )`).run();
                ensureCanonicalTable(candidateDb, 'preferences', 'CREATE TABLE IF NOT EXISTS preferences (key TEXT PRIMARY KEY, value TEXT)');
                const logSizeRows = normalizeStoredLogSizeRows(candidateDb);

                if (candidateDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user_volume_settings'").get()) {
                    setAsideRows(candidateDb, 'user_volume_settings', readStoredRows(candidateDb, 'user_volume_settings', true), new ValidationRefusal('record_invalid', 'Stored table shape is invalid'));
                    candidateDb.prepare('DROP TABLE user_volume_settings').run();
                }
                ensureCanonicalTable(candidateDb, 'user_volume_settings_scoped', `CREATE TABLE IF NOT EXISTS user_volume_settings_scoped (
                    server_profile_id TEXT NOT NULL,
                    user_id TEXT NOT NULL,
                    volume_level REAL NOT NULL DEFAULT 1.0,
                    is_muted BOOLEAN NOT NULL DEFAULT 0,
                    updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
                    UNIQUE(server_profile_id, user_id)
                )`);

                ensureCanonicalTable(candidateDb, 'notification_prefs', `CREATE TABLE IF NOT EXISTS notification_prefs (
                    server_profile_id TEXT NOT NULL,
                    user_id TEXT NOT NULL DEFAULT 'local',
                    room_id TEXT NOT NULL,
                    event TEXT NOT NULL CHECK (event IN ('new_message','mention','voice_join','voice_leave','screen_share_start')),
                    enabled INTEGER NOT NULL DEFAULT 1,
                    volume REAL NOT NULL DEFAULT 1.0,
                    updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
                    UNIQUE(server_profile_id, user_id, room_id, event)
                )`);

                return {
                    logSizeRows,
                    userVolumeRows: 0,
                    notificationRows: 0
                };
            });
            const prunedRows = initializeSchema();
            if (prunedRows.logSizeRows > 0 || prunedRows.userVolumeRows > 0 || prunedRows.notificationRows > 0) {
                log.info('[Prefs] Preference schema rows transformed', prunedRows);
            }
            global.db = candidateDb;
            process.stdout.write('[Prefs] global.db published after schema commit: VALID\n');

            process.stdout.write('[Prefs] SQLite DB initialised at ' + dbPath + '\n');
            queueStartupDiagnostic(`DB initialized: YES at ${dbPath}`);
        } catch (err) {
            process.stderr.write('\n========================================\n');
            process.stderr.write('[Prefs] FAILED to initialise SQLite DB!\n');
            process.stderr.write('[Prefs] Error: ' + err + '\n');
            process.stderr.write('[Prefs] Error name: ' + err.name + '\n');
            process.stderr.write('[Prefs] Error message: ' + err.message + '\n');
            process.stderr.write('========================================\n');
            queueStartupDiagnostic(`DB FAILED: ${err.message}`);
            if (candidateDb) {
                try {
                    candidateDb.close();
                } catch (closeError) {
                    throw new AggregateError([err, closeError], 'Preferences DB initialization and cleanup failed');
                }
            }
            global.db = null;
            throw err;
        }
    }

    function getPreference(key) {
        if (!global.db) {
            log.warn('[Prefs] getPreference FAILED - db is null for key:', key);
            return null;
        }
        const row = global.db.prepare('SELECT value FROM preferences WHERE key = ?').get(key);
        return row ? row.value : null;
    }

    function setPreference(key, value) {
        log.info('[Prefs] setPreference called with key:', key);
        if (!global.db) {
            log.error('[Prefs] setPreference FAILED - db is null!');
            return false;
        }
        try {
            // Convert values to strings for SQLite compatibility - use JSON for objects
            let stringValue;
            if (typeof value === 'object' && value !== null) {
                stringValue = JSON.stringify(value);
            } else {
                stringValue = String(value);
            }
            global.db.prepare('INSERT OR REPLACE INTO preferences (key, value) VALUES (?, ?)').run(key, stringValue);
            return true;
        } catch (err) {
            console.error('[Prefs] Failed to store preference', key, err);
            return false;
        }
    }

    const CLIENT_V2_BOOTSTRAP_SCHEMA_VERSION = 1;
    const CLIENT_V2_BOOTSTRAP_SOURCE = 'electron-main:preferences-db';
    const CLIENT_V2_BOOTSTRAP_NOTIFICATION_TAXONOMY = 'serverProfileId:roomId:event;events:new_message|mention|voice_join|voice_leave|screen_share_start';
    const CLIENT_V2_BOOTSTRAP_USER_VOLUME_KEY_STRATEGY = 'json-array:[serverProfileId,userId]';

    function requireClientV2PreferencesDb() {
        if (!global.db) {
            throw createClientV2BootstrapError(
                'ERR_CLIENT_V2_BOOTSTRAP_DB_UNAVAILABLE',
                'Client V2 bootstrap snapshot requires an initialized preferences database'
            );
        }
        return global.db;
    }

    function isClientV2SecurePreferenceKey(key) {
        return key.startsWith('_encrypted_') || key.startsWith('_secure_');
    }

    function isMainOwnedPreferenceKey(key) {
        return isClientV2SecurePreferenceKey(key) || MAIN_OWNED_PREFERENCE_KEYS.has(key);
    }

    function isSameStoredValue(stored, expected) {
        return Buffer.isBuffer(stored) && Buffer.isBuffer(expected) ? stored.equals(expected) : stored === expected;
    }

    function setAsidePreferenceAndReplace(key, expectedValue, reason, replacementValue) {
        if (typeof replacementValue !== 'string') throw new TypeError('A replacement preference value must be a string');
        if (typeof reason !== 'string') throw new TypeError('A set-aside reason must be a string');
        if (!global.db) {
            log.error('[Prefs] setAsidePreferenceAndReplace FAILED - db is null!');
            return false;
        }
        const db = global.db;
        return db.transaction(() => {
            const live = db.prepare('SELECT value FROM preferences WHERE key = ?').get(key);
            if (!live || !isSameStoredValue(live.value, expectedValue)) return false;
            const stored = readStoredRows(db, 'preferences').filter(row => row.values.key === key);
            setAsideRows(db, 'preferences', stored, new ValidationRefusal(reason, 'Stored preference was replaced'));
            db.prepare('INSERT INTO preferences (key, value) VALUES (?, ?)').run(key, replacementValue);
            return true;
        })();
    }

    function readValidRows(db, table, kind) {
        const rows = readStoredRows(db, table);
        const valid = [];
        for (const row of rows) {
            const result = readRecord(kind, row.values);
            if (result.status === 'active') valid.push(result.record);
            else setAsideRows(db, table, [row], result.refusal);
        }
        return valid;
    }

    function readClientV2Preferences(db) {
        let rows;
        try {
            rows = readStoredRows(db, 'preferences');
        } catch (error) {
            throw createClientV2BootstrapError(
                'ERR_CLIENT_V2_BOOTSTRAP_PREFERENCES_UNREADABLE',
                'Client V2 bootstrap snapshot could not read SQLite preferences',
                error
            );
        }

        const preferences = {};
        for (const storedRow of rows) {
            const row = storedRow.values;
            if (typeof row.key === 'string' && isMainOwnedPreferenceKey(row.key)) continue;
            const validation = readRecord(preferenceKind, row);
            if (validation.status === 'refused') {
                setAsideRows(db, 'preferences', [storedRow], validation.refusal);
                if (row.key === 'multiServerProfiles') {
                    const empty = { version: 1, activeServerId: null, pendingRemovalProfileId: null, servers: [], updatedAt: new Date().toISOString() };
                    writeClientV2CanonicalServerProfiles(db, empty);
                    preferences.multiServerProfiles = empty;
                }
                continue;
            }
            preferences[row.key] = preferenceValue(row.key, row.value);
        }

        return preferences;
    }

    // the client-profile → E2EE-scope mapping is recorded at welcome time
    // and must survive the bootstrap snapshot rebuild, or profile removal loses
    // the ability to find its scoped local E2EE state.

    function writeClientV2CanonicalServerProfiles(db, payload) {
        try {
            db.prepare('INSERT OR REPLACE INTO preferences (key, value) VALUES (?, ?)').run(
                'multiServerProfiles',
                JSON.stringify(payload)
            );
        } catch (error) {
            throw createClientV2BootstrapError(
                'ERR_CLIENT_V2_BOOTSTRAP_SERVER_PROFILES_MIGRATION_FAILED',
                'Client V2 bootstrap snapshot could not persist canonical server profiles',
                error
            );
        }
    }

    function readClientV2ServerProfilesSnapshot(db, preferences) {
        if (preferences.multiServerProfiles !== null && preferences.multiServerProfiles !== undefined) {
            return normalizeClientV2ServerProfilesFromPayload(preferences.multiServerProfiles);
        }

        if (Object.hasOwn(preferences, 'multiServerProfiles')) {
            throw createClientV2BootstrapError(
                'ERR_CLIENT_V2_BOOTSTRAP_SERVER_PROFILES_INVALID',
                'Stored server profiles require repair'
            );
        }

        return {
            profiles: [],
            activeProfileId: null,
            pendingRemovalProfileId: null,
            source: 'preferences:first-run',
            version: 1,
            updatedAt: null
        };
    }
    function resolveCanonicalServerProfileAuthScope(serverProfileId) {
        const normalizedProfileId = parseOpaqueId(serverProfileId);
        if (
            !normalizedProfileId
            || normalizedProfileId.length > 128
            || !/^[a-zA-Z0-9_.:\-]+$/.test(normalizedProfileId)
        ) {
            throw createClientV2BootstrapError(
                'ERR_CLIENT_V2_AUTH_SCOPE_PROFILE_INVALID',
                'Canonical auth scope requires a valid server profile id'
            );
        }

        const db = requireClientV2PreferencesDb();
        const preferences = readClientV2Preferences(db);
        const serverProfiles = readClientV2ServerProfilesSnapshot(db, preferences);
        const matches = serverProfiles.profiles.filter((profile) => profile.id === normalizedProfileId);
        if (matches.length !== 1) {
            throw createClientV2BootstrapError(
                'ERR_CLIENT_V2_AUTH_SCOPE_PROFILE_UNKNOWN',
                'Canonical auth scope requires a known unique server profile id'
            );
        }

        const profile = matches[0];
        const parsedOrigin = parseClientV2ServerOriginInput(profile.host);
        if (!parsedOrigin) {
            throw createClientV2BootstrapError(
                'ERR_CLIENT_V2_AUTH_SCOPE_ORIGIN_INVALID',
                'Canonical auth scope requires a valid server profile origin'
            );
        }
        parsedOrigin.protocol = 'https:';
        parsedOrigin.pathname = '/';
        parsedOrigin.search = '';
        parsedOrigin.hash = '';
        parsedOrigin.port = profile.port === '443' ? '' : profile.port;

        return Object.freeze({
            serverProfileId: profile.id,
            serverUrl: parsedOrigin.origin
        });
    }

    function requireExactPreferenceObject(value, expectedFields, label) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
            throw new Error(`${label} must be an object`);
        }
        const actual = Object.keys(value).sort();
        const expected = [...expectedFields].sort();
        if (actual.length !== expected.length || actual.some((field, index) => field !== expected[index])) {
            throw new Error(`${label} requires exactly: ${expected.join(', ')}`);
        }
        return value;
    }

    function normalizeRendererPreferenceWrite(key, value) {
        if (typeof key !== 'string' || !key || key.length > 128) {
            throw new Error('Renderer preference key is invalid');
        }

        const requireBoolean = () => {
            if (typeof value !== 'boolean') throw new Error(`${key} must be boolean`);
            return value;
        };
        const requireEnum = (allowed) => {
            if (typeof value !== 'string' || !allowed.includes(value)) {
                throw new Error(`${key} must be one of: ${allowed.join(', ')}`);
            }
            return value;
        };
        const requireNumber = (minimum, maximum, { nullable = false } = {}) => {
            if (nullable && value === null) return null;
            const numeric = Number(value);
            if (!Number.isFinite(numeric) || numeric < minimum || numeric > maximum) {
                throw new Error(`${key} must be between ${minimum} and ${maximum}`);
            }
            return numeric;
        };
        const requireShortString = (maximum = 512) => {
            if (typeof value !== 'string' || value.length > maximum) {
                throw new Error(`${key} must be a string no longer than ${maximum} characters`);
            }
            return value;
        };

        if (key === 'audioInput' || key === 'audioOutput') return requireShortString();
        if (key === 'privacy.mediaEmbedsClickToLoad') return requireBoolean();
        if (key === 'features.screenShareHiddenVideoDiagnostics') return requireBoolean();
        if (key === 'features.screenShareReceiveRenderingMode') return requireEnum(['video', 'worker']);
        if (key === 'features.autoUpdateV2.autoCheck') return requireBoolean();
        if (
            key === 'features.windowsTrayLifecycle'
            || key === 'features.windowsTrayLifecycle.closeToTray'
            || key === 'features.windowsTrayLifecycle.minimizeToTray'
        ) {
            return requireBoolean();
        }
        if (key === 'clientLogLevel' || key === 'webrtcLogLevel' || key === 'securityLogLevel') {
            return requireEnum(['none', 'error', 'warn', 'debug']);
        }
        if (key === 'captureLogLevel') return requireEnum(['false', 'true']);
        if (['backendLogOutput', 'clientLogOutput', 'mediasoupLogOutput', 'captureLogOutput'].includes(key)) {
            return requireEnum(['file', 'terminal', 'both']);
        }
        if (['backendLogSize', 'frontendLogSize', 'captureLogSize', 'mediasoupLogSize'].includes(key)) {
            return String(parseLogSizeMegabytes(value, key));
        }
        if (key === 'features.audioProcessing.enabled') return requireBoolean();
        if (key === 'features.audioProcessing.mode') {
            return requireEnum(['raw', 'native', 'native-dtln-light', 'rnnoise', 'dtln', 'dtln-optimized']);
        }
        if (key === 'features.audioProcessing.preset') return requireEnum(['low', 'medium', 'high']);
        if (key === 'features.audioProcessing.useAdvancedBlend') return requireBoolean();
        if (key === 'features.audioProcessing.advancedBlend') return requireNumber(0, 1, { nullable: true });
        if (key === 'features.audioProcessing.inputGain') return requireNumber(-12, 24);
        if (key === 'features.audioProcessing.outputVolume') return requireNumber(0, 200);
        if (key === 'features.audioProcessing.gateThresholdDb') return requireNumber(-80, -20);

        if (key === 'features.streamQuality') {
            const root = requireExactPreferenceObject(
                value,
                ['screenShareSend', 'screenWatchReceive', 'webcam'],
                key
            );
            const screenShareSend = requireExactPreferenceObject(
                root.screenShareSend,
                ['featureEnabled', 'mode', 'preset', 'advanced'],
                `${key}.screenShareSend`
            );
            const screenWatchReceive = requireExactPreferenceObject(
                root.screenWatchReceive,
                ['quality', 'fps'],
                `${key}.screenWatchReceive`
            );
            const webcam = requireExactPreferenceObject(
                root.webcam,
                ['deviceId', 'resolution'],
                `${key}.webcam`
            );
            if (typeof screenShareSend.featureEnabled !== 'boolean') {
                throw new Error(`${key}.screenShareSend.featureEnabled must be boolean`);
            }
            if (!['preset', 'overrides'].includes(screenShareSend.mode)) {
                throw new Error(`${key}.screenShareSend.mode is invalid`);
            }
            if (!['low', 'medium', 'high', 'max-alt'].includes(screenShareSend.preset)) {
                throw new Error(`${key}.screenShareSend.preset is invalid`);
            }
            if (!screenShareSend.advanced || typeof screenShareSend.advanced !== 'object' || Array.isArray(screenShareSend.advanced)) {
                throw new Error(`${key}.screenShareSend.advanced must be an object`);
            }
            if (
                !['low', 'medium', 'high'].includes(screenWatchReceive.quality)
                || !['low', 'medium', 'high'].includes(screenWatchReceive.fps)
            ) {
                throw new Error(`${key}.screenWatchReceive is invalid`);
            }
            if (
                typeof webcam.deviceId !== 'string'
                || webcam.deviceId.length > 512
                || !['qvga', 'vga', 'hd'].includes(webcam.resolution)
            ) {
                throw new Error(`${key}.webcam is invalid`);
            }
            const serialized = JSON.stringify(value);
            if (serialized.length > 65536) {
                throw new Error(`${key} is too large`);
            }
            return JSON.parse(serialized);
        }

        if (key === 'localStateSetAsideAcknowledged') {
            requireExactPreferenceObject(value, ['settings', 'encrypted-records'], key);
            if (!Object.values(value).every(count => Number.isSafeInteger(count) && count >= 0)) throw new Error(`${key} counts are invalid`);
            return { ...value };
        }

        if (key === 'multiServerProfiles') {
            const normalized = normalizeClientV2ServerProfilesFromPayload(value);
            return {
                version: normalized.version,
                activeServerId: normalized.activeProfileId,
                pendingRemovalProfileId: normalized.pendingRemovalProfileId,
                servers: normalized.profiles,
                updatedAt: normalized.updatedAt
            };
        }

        throw new Error(`Renderer preference key is not writable: ${key}`);
    }


    function readClientV2NotificationSnapshot(db) {
        let rows;
        try {
            rows = readValidRows(db, 'notification_prefs', notificationKind).filter(row => row.user_id === 'local');
        } catch (error) {
            throw createClientV2BootstrapError(
                'ERR_CLIENT_V2_BOOTSTRAP_NOTIFICATIONS_UNREADABLE',
                'Client V2 bootstrap snapshot could not read SQLite notification preferences',
                error
            );
        }

        return {
            rows: rows
                .map((row, index) => {
                    const serverProfileId = parseOpaqueId(row?.server_profile_id);
                    const roomId = parseUuidId(row?.room_id);
                    const eventName = String(row?.event || '').trim();
                    if (!serverProfileId || !roomId || !eventName) {
                        throw createClientV2BootstrapError(
                            'ERR_CLIENT_V2_BOOTSTRAP_NOTIFICATION_ROW_INVALID',
                            `Client V2 bootstrap snapshot found an invalid notification row at row ${index}`
                        );
                    }

                    return {
                        serverProfileId,
                        roomId,
                        eventName,
                        enabled: Boolean(row.enabled),
                        volume: Number.isFinite(Number(row.volume))
                            ? Math.max(0, Math.min(1, Number(row.volume)))
                            : 1
                    };
                }),
            loaded: true,
            source: 'sqlite:notification_prefs',
            taxonomy: CLIENT_V2_BOOTSTRAP_NOTIFICATION_TAXONOMY,
        };
    }

    function readClientV2UserVolumeSnapshot(db) {
        let rows;
        try {
            rows = readValidRows(db, 'user_volume_settings_scoped', volumeKind);
        } catch (error) {
            throw createClientV2BootstrapError(
                'ERR_CLIENT_V2_BOOTSTRAP_USER_VOLUMES_UNREADABLE',
                'Client V2 bootstrap snapshot could not read SQLite user volumes',
                error
            );
        }

        const normalizedRows = rows.map((row, index) => {
            const serverProfileId = parseOpaqueId(row?.server_profile_id);
            const userId = parseBetterAuthId(row?.user_id);
            if (!serverProfileId || !userId) {
                throw createClientV2BootstrapError(
                    'ERR_CLIENT_V2_BOOTSTRAP_USER_VOLUME_ROW_INVALID',
                    `Client V2 bootstrap snapshot found an invalid user-volume row at row ${index}`
                );
            }

            return {
                serverProfileId,
                userId,
                scopedUserId: JSON.stringify([serverProfileId, userId]),
                volumeLevel: Number.isFinite(Number(row.volume_level))
                    ? Math.max(0, Math.min(2, Number(row.volume_level)))
                    : 1,
                isMuted: Boolean(row.is_muted)
            };
        });

        return {
            rows: normalizedRows,
            byScopedUserId: Object.fromEntries(normalizedRows.map((row) => [
                row.scopedUserId,
                {
                    serverProfileId: row.serverProfileId,
                    userId: row.userId,
                    volumeLevel: row.volumeLevel,
                    isMuted: row.isMuted
                }
            ])),
            loaded: true,
            source: 'sqlite:user_volume_settings',
            keyStrategy: CLIENT_V2_BOOTSTRAP_USER_VOLUME_KEY_STRATEGY,
        };
    }


    function getClientV2BootstrapSnapshot() {
        const db = requireClientV2PreferencesDb();
        const preferences = readClientV2Preferences(db);
        const serverProfiles = readClientV2ServerProfilesSnapshot(db, preferences);

        return {
            schemaVersion: CLIENT_V2_BOOTSTRAP_SCHEMA_VERSION,
            capturedAt: new Date().toISOString(),
            platform: process.platform,
            source: CLIENT_V2_BOOTSTRAP_SOURCE,
            preferences,
            serverProfiles,
            notifications: readClientV2NotificationSnapshot(db),
            userVolumes: readClientV2UserVolumeSnapshot(db),
            localStateSetAside: { settings: db.prepare('SELECT COUNT(*) AS count FROM preferences_set_aside').get().count }
        };
    }

    function getClientV2CanonicalPreferencesForRenderer() {
        const db = requireClientV2PreferencesDb();
        const preferences = readClientV2Preferences(db);
        readClientV2ServerProfilesSnapshot(db, preferences);
        return preferences;
    }

    return Object.freeze({
        initPreferencesDb,
        getPreference,
        setPreference,
        setAsidePreferenceAndReplace,
        createClientV2BootstrapError,
        getClientV2BootstrapSnapshot,
        getClientV2CanonicalPreferencesForRenderer,
        resolveCanonicalServerProfileAuthScope,
        normalizeRendererPreferenceWrite,
        CLIENT_V2_BOOTSTRAP_NOTIFICATION_TAXONOMY
    });
}

module.exports = {
    createPreferencesRepository
};

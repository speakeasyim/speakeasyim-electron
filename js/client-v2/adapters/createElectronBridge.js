import { createForbiddenRoomDTOFieldSet } from '../../../shared/roomDtoForbiddenFields.mjs';
import { normalizeServerProfileE2eeScopes } from '../shared/sessionProfileContract.js';

export const BROWSER_DOWNLOAD_OUTCOME_ERROR_CODE = 'ERR_CLIENT_V2_BROWSER_DOWNLOAD_OUTCOME';
export const BROWSER_DOWNLOAD_IPC_ERROR_CODE = 'ERR_CLIENT_V2_BROWSER_DOWNLOAD_IPC';
export const BROWSER_DOWNLOAD_TRANSPORT_FAILED = 'transport-failed';
const BROWSER_DOWNLOAD_STATES = Object.freeze(['completed', 'cancelled', 'interrupted', 'not-started', 'refused', 'retired', 'browser-owned']);

function transportFailure(code, message) {
    return Object.freeze({ state: BROWSER_DOWNLOAD_TRANSPORT_FAILED, error: Object.freeze({ code, message }) });
}

function requireFunction(target, propertyName) {
    if (typeof target?.[propertyName] !== 'function') {
        throw new Error(`[ClientV2] Electron bridge requires electron.${propertyName}()`);
    }
}

function requireAuthFunction(electron, propertyName) {
    if (typeof electron?.auth?.[propertyName] !== 'function') {
        throw new Error(`[ClientV2] Electron bridge requires electron.auth.${propertyName}()`);
    }
}

function createBridgeError(code, message, cause = null) {
    const causeMessage = cause?.message || (cause ? String(cause) : '');
    const error = new Error(`${message}${causeMessage ? `: ${causeMessage}` : ''}`);
    error.name = 'ClientV2ElectronBridgeError';
    error.code = code;
    error.boundary = 'electron-bootstrap-snapshot';
    if (cause) {
        error.cause = cause;
    }
    return error;
}

const ROOM_IPC_FORBIDDEN_FIELDS = createForbiddenRoomDTOFieldSet();

function assertExactRoomIpcPayload(payload, label, allowedFields) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw createBridgeError(
            'ERR_CLIENT_V2_ROOM_IPC_PAYLOAD_INVALID',
            `[ClientV2] ${label} requires one object payload`
        );
    }

    const allowed = new Set(allowedFields);
    const keys = Object.keys(payload);
    const forbidden = keys.filter((key) => ROOM_IPC_FORBIDDEN_FIELDS.has(key));
    if (forbidden.length > 0) {
        throw createBridgeError(
            'ERR_CLIENT_V2_ROOM_IPC_PAYLOAD_INVALID',
            `[ClientV2] ${label} rejects room IPC alias fields: ${forbidden.join(', ')}`
        );
    }

    const unknown = keys.filter((key) => !allowed.has(key));
    if (unknown.length > 0) {
        throw createBridgeError(
            'ERR_CLIENT_V2_ROOM_IPC_PAYLOAD_INVALID',
            `[ClientV2] ${label} rejects unknown fields: ${unknown.join(', ')}`
        );
    }

    const missing = allowedFields.filter((key) => !Object.prototype.hasOwnProperty.call(payload, key));
    if (missing.length > 0) {
        throw createBridgeError(
            'ERR_CLIENT_V2_ROOM_IPC_PAYLOAD_INVALID',
            `[ClientV2] ${label} requires fields: ${missing.join(', ')}`
        );
    }

    return payload;
}

function assertExactObject(value, label, allowedFields) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw createBridgeError(
            'ERR_CLIENT_V2_NOTIFICATION_PREFS_INVALID',
            `[ClientV2] ${label} must be an object`
        );
    }

    const allowed = new Set(allowedFields);
    const keys = Object.keys(value);
    const unknown = keys.filter((key) => !allowed.has(key));
    if (unknown.length > 0) {
        throw createBridgeError(
            'ERR_CLIENT_V2_NOTIFICATION_PREFS_INVALID',
            `[ClientV2] ${label} rejects unknown fields: ${unknown.join(', ')}`
        );
    }

    const missing = allowedFields.filter((key) => !Object.prototype.hasOwnProperty.call(value, key));
    if (missing.length > 0) {
        throw createBridgeError(
            'ERR_CLIENT_V2_NOTIFICATION_PREFS_INVALID',
            `[ClientV2] ${label} requires fields: ${missing.join(', ')}`
        );
    }

    return value;
}

function normalizeRoomIpcString(value, label) {
    if (typeof value !== 'string' || !value) {
        throw createBridgeError(
            'ERR_CLIENT_V2_ROOM_IPC_PAYLOAD_INVALID',
            `[ClientV2] ${label} requires a non-empty string`
        );
    }
    return value;
}

function normalizeNotificationEventName(value, label) {
    const normalized = normalizeRoomIpcString(value, label).toLowerCase();
    if (['new_message', 'mention', 'voice_join', 'voice_leave', 'screen_share_start'].includes(normalized)) {
        return normalized;
    }
    throw createBridgeError(
        'ERR_CLIENT_V2_ROOM_IPC_PAYLOAD_INVALID',
        `[ClientV2] ${label} requires canonical eventName`
    );
}

function normalizeNotificationPrefsLookupPayload(payload, label) {
    const exact = assertExactRoomIpcPayload(payload, label, ['serverProfileId', 'roomId']);
    const serverProfileId = (exact.serverProfileId || '');
    if (
        !serverProfileId
        || serverProfileId.length > 128
        || !/^[a-zA-Z0-9_.:@\-]+$/.test(serverProfileId)
    ) {
        throw createBridgeError(
            'ERR_CLIENT_V2_ROOM_IPC_PAYLOAD_INVALID',
            `[ClientV2] ${label}.serverProfileId must be canonical`
        );
    }
    return {
        serverProfileId,
        roomId: normalizeRoomIpcString(exact.roomId, `${label}.roomId`)
    };
}

function normalizeNotificationPrefWritePayload(payload, label) {
    const exact = assertExactRoomIpcPayload(
        payload,
        label,
        ['serverProfileId', 'roomId', 'eventName', 'enabled', 'volume']
    );
    if (typeof exact.enabled !== 'boolean') {
        throw createBridgeError(
            'ERR_CLIENT_V2_ROOM_IPC_PAYLOAD_INVALID',
            `[ClientV2] ${label}.enabled must be boolean`
        );
    }
    const volume = Number(exact.volume);
    if (!Number.isFinite(volume) || volume < 0 || volume > 1) {
        throw createBridgeError(
            'ERR_CLIENT_V2_ROOM_IPC_PAYLOAD_INVALID',
            `[ClientV2] ${label}.volume must be between 0 and 1`
        );
    }
    return {
        ...normalizeNotificationPrefsLookupPayload({
            serverProfileId: exact.serverProfileId,
            roomId: exact.roomId
        }, label),
        eventName: normalizeNotificationEventName(exact.eventName, `${label}.eventName`),
        enabled: exact.enabled,
        volume
    };
}

function normalizePreferences(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw createBridgeError(
            'ERR_CLIENT_V2_PREFERENCES_INVALID',
            '[ClientV2] getAllPreferences must return the canonical preference object'
        );
    }

    return { ...value };
}

function normalizeAuthServerUrl(value, label) {
    if (typeof value !== 'string' || !value.trim()) {
        throw createBridgeError(
            'ERR_CLIENT_V2_AUTH_SCOPE_INVALID',
            `[ClientV2] ${label} requires authScope.serverUrl`
        );
    }

    let parsed;
    try {
        parsed = new URL(value.trim());
    } catch (error) {
        throw createBridgeError(
            'ERR_CLIENT_V2_AUTH_SCOPE_INVALID',
            `[ClientV2] ${label} requires a valid authScope.serverUrl`,
            error
        );
    }

    if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        !parsed.hostname ||
        parsed.username ||
        parsed.password ||
        (parsed.pathname || '/') !== '/' ||
        parsed.search ||
        parsed.hash
    ) {
        throw createBridgeError(
            'ERR_CLIENT_V2_AUTH_SCOPE_INVALID',
            `[ClientV2] ${label} requires an origin-only http(s) authScope.serverUrl`
        );
    }

    return parsed.origin.replace(/\/$/, '');
}

function normalizeAuthScope(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw createBridgeError(
            'ERR_CLIENT_V2_AUTH_SCOPE_INVALID',
            `[ClientV2] ${label} requires authScope`
        );
    }

    const serverProfileId = typeof value.serverProfileId === 'string'
        ? value.serverProfileId
        : '';
    if (
        !serverProfileId ||
        serverProfileId.length > 128 ||
        !/^[a-zA-Z0-9_.:@\-]+$/.test(serverProfileId)
    ) {
        throw createBridgeError(
            'ERR_CLIENT_V2_AUTH_SCOPE_INVALID',
            `[ClientV2] ${label} requires authScope.serverProfileId`
        );
    }

    return {
        serverProfileId,
        serverUrl: normalizeAuthServerUrl(value.serverUrl, label)
    };
}

function normalizeAuthBaseUrl(value, authScope, label) {
    const normalizedUrl = normalizeAuthServerUrl(value, label);
    if (normalizedUrl !== authScope.serverUrl) {
        throw createBridgeError(
            'ERR_CLIENT_V2_AUTH_SCOPE_INVALID',
            `[ClientV2] ${label} requires url to match authScope.serverUrl`
        );
    }
    return normalizedUrl;
}

function normalizeNotificationRows(value) {
    if (!Array.isArray(value)) {
        throw createBridgeError(
            'ERR_CLIENT_V2_NOTIFICATION_PREFS_INVALID',
            '[ClientV2] Canonical notification preference rows must be an array'
        );
    }

    return value.map((row, index) => {
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
            throw createBridgeError(
                'ERR_CLIENT_V2_NOTIFICATION_PREFS_INVALID',
                `[ClientV2] Canonical notification preference row ${index} must be an object`
            );
        }
        assertExactObject(
            row,
            `notification preference row ${index}`,
            ['serverProfileId', 'roomId', 'eventName', 'enabled', 'volume']
        );
        const normalized = {
            serverProfileId: String(row.serverProfileId ?? ''),
            roomId: String(row.roomId ?? ''),
            eventName: String(row.eventName ?? ''),
            enabled: row.enabled === true,
            volume: Number.isFinite(Number(row.volume)) ? Number(row.volume) : 1
        };
        if (!normalized.serverProfileId || !normalized.roomId || !normalized.eventName) {
            throw createBridgeError(
                'ERR_CLIENT_V2_NOTIFICATION_PREFS_INVALID',
                `[ClientV2] Canonical notification preference row ${index} is missing roomId or eventName`
            );
        }
        return normalized;
    });
}

function normalizeUserVolumes(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return {};
    }

    return Object.fromEntries(
        Object.entries(value)
            .filter(([userId, record]) => typeof userId === 'string' && userId.length > 0 && record && typeof record === 'object')
            .map(([scopedUserId, record]) => ({
                scopedUserId,
                serverProfileId: typeof record.serverProfileId === 'string' ? record.serverProfileId : '',
                userId: typeof record.userId === 'string' ? record.userId : '',
                volumeLevel: Number.isFinite(Number(record.volumeLevel)) ? Number(record.volumeLevel) : 1,
                isMuted: record.isMuted === true
            }))
            .filter((record) => (
                record.serverProfileId
                && record.userId
                && record.scopedUserId === JSON.stringify([record.serverProfileId, record.userId])
            ))
            .map((record) => [
                record.scopedUserId,
                {
                    serverProfileId: record.serverProfileId,
                    userId: record.userId,
                    volumeLevel: record.volumeLevel,
                    isMuted: record.isMuted
                }
            ])
    );
}

function normalizeServerProfiles(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw createBridgeError(
            'ERR_CLIENT_V2_SERVER_PROFILES_INVALID',
            '[ClientV2] Canonical bootstrap serverProfiles must be an object'
        );
    }

    if (!Array.isArray(value.profiles)) {
        throw createBridgeError(
            'ERR_CLIENT_V2_SERVER_PROFILES_INVALID',
            '[ClientV2] Canonical bootstrap serverProfiles.profiles must be an array'
        );
    }

    if (value.profiles.length === 0) {
        if (value.activeProfileId !== null || (value.pendingRemovalProfileId !== null && value.pendingRemovalProfileId !== undefined)) {
            throw createBridgeError(
                'ERR_CLIENT_V2_SERVER_PROFILES_INVALID',
                '[ClientV2] Canonical bootstrap first-run serverProfiles require a null activeProfileId and pendingRemovalProfileId'
            );
        }
        const storedEmptyList = value.source === 'preferences:multiServerProfiles';
        const validUpdatedAt = value.updatedAt === null || (storedEmptyList && typeof value.updatedAt === 'string'
            && Number.isFinite(Date.parse(value.updatedAt)) && new Date(value.updatedAt).toISOString() === value.updatedAt);
        if ((!storedEmptyList && value.source !== 'preferences:first-run') || value.version !== 1 || !validUpdatedAt) {
            throw createBridgeError(
                'ERR_CLIENT_V2_SERVER_PROFILES_INVALID',
                '[ClientV2] Canonical first-run serverProfiles require source, version, and updatedAt from main'
            );
        }
        return {
            profiles: [],
            activeProfileId: null,
            pendingRemovalProfileId: null,
            source: value.source,
            version: value.version,
            updatedAt: value.updatedAt
        };
    }

    const profiles = value.profiles.map((profile, index) => {
        if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
            throw createBridgeError(
                'ERR_CLIENT_V2_SERVER_PROFILES_INVALID',
                `[ClientV2] Canonical bootstrap server profile ${index} must be an object`
            );
        }

        const profileName = String(profile.name || '').trim();
        const profileHost = String(profile.host || '').trim();
        const normalized = {
            id: (profile.id || ''),
            name: profileName || profileHost,
            host: profileHost,
            port: String(profile.port || '').trim(),
            storedEmail: '',
            iconUrl: profile.iconUrl || null,
            iconVersion: profile.iconVersion ?? null,
            iconHash: profile.iconHash || null,
            iconUpdatedAt: profile.iconUpdatedAt || null,
            lastUsedAt: Number.isFinite(Number(profile.lastUsedAt)) ? Number(profile.lastUsedAt) : null,
            order: Number.isFinite(Number(profile.order)) ? Number(profile.order) : index,
            // the welcome-recorded E2EE scope mapping must survive every
            // bootstrap-snapshot rebuild or profile removal cannot find it.
            e2eeScopes: normalizeServerProfileE2eeScopes(profile.e2eeScopes, `bootstrap server profile ${index}`)
        };
        if (!normalized.id || !normalized.host || !normalized.port) {
            throw createBridgeError(
                'ERR_CLIENT_V2_SERVER_PROFILES_INVALID',
                `[ClientV2] Canonical bootstrap server profile ${index} requires id, host, and port`
            );
        }
        return normalized;
    });

    const activeProfileId = typeof value.activeProfileId === 'string'
        ? value.activeProfileId
        : '';
    if (!profiles.some((profile) => profile.id === activeProfileId)) {
        throw createBridgeError(
            'ERR_CLIENT_V2_SERVER_PROFILES_INVALID',
            '[ClientV2] Canonical bootstrap serverProfiles.activeProfileId must match a profile'
        );
    }

    const pendingRemovalProfileId = value.pendingRemovalProfileId === null
        || value.pendingRemovalProfileId === undefined
        ? null
        : (typeof value.pendingRemovalProfileId === 'string'
            ? value.pendingRemovalProfileId
            : '');
    if (
        pendingRemovalProfileId !== null
        && (
            !pendingRemovalProfileId
            || profiles.length <= 1
            || !profiles.some((profile) => profile.id === pendingRemovalProfileId)
        )
    ) {
        throw createBridgeError(
            'ERR_CLIENT_V2_SERVER_PROFILES_INVALID',
            '[ClientV2] Canonical bootstrap serverProfiles.pendingRemovalProfileId must match a removable profile'
        );
    }

    return {
        profiles,
        activeProfileId,
        pendingRemovalProfileId,
        source: String(value.source || 'electron-main:serverProfiles'),
        ...(Number.isFinite(Number(value.version)) ? { version: Number(value.version) } : {}),
        ...(typeof value.updatedAt === 'string' ? { updatedAt: value.updatedAt } : {})
    };
}

function normalizeCanonicalNotifications(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.rows)) {
        throw createBridgeError(
            'ERR_CLIENT_V2_NOTIFICATION_PREFS_INVALID',
            '[ClientV2] Canonical bootstrap notifications must include rows'
        );
    }
    const rows = normalizeNotificationRows(value.rows);

    return {
        rows,
        loaded: value?.loaded !== false,
        source: String(value?.source || 'sqlite:notification_prefs'),
        taxonomy: String(value?.taxonomy || 'serverProfileId:roomId:event;events:new_message|mention|voice_join|voice_leave|screen_share_start'),
    };
}

function normalizeCanonicalUserVolumes(value) {
    const byScopedUserId = normalizeUserVolumes(value?.byScopedUserId);
    const rows = Array.isArray(value?.rows)
        ? value.rows
            .filter((row) => row && typeof row === 'object')
            .map((row) => ({
                userId: String(row.userId || ''),
                serverProfileId: String(row.serverProfileId || ''),
                scopedUserId: String(row.scopedUserId || ''),
                volumeLevel: Number.isFinite(Number(row.volumeLevel)) ? Number(row.volumeLevel) : 1,
                isMuted: row.isMuted === true
            }))
            .filter((row) => (
                row.userId
                && row.serverProfileId
                && row.scopedUserId === JSON.stringify([row.serverProfileId, row.userId])
            ))
        : Object.entries(byScopedUserId).map(([scopedUserId, settings]) => ({
            scopedUserId,
            userId: settings.userId,
            serverProfileId: settings.serverProfileId,
            volumeLevel: settings.volumeLevel,
            isMuted: settings.isMuted
        })).filter((row) => (
            row.userId
            && row.serverProfileId
            && row.scopedUserId === JSON.stringify([row.serverProfileId, row.userId])
        ));

    return {
        rows,
        byScopedUserId: Object.fromEntries(rows.map((row) => [
            row.scopedUserId,
            {
                serverProfileId: row.serverProfileId,
                userId: row.userId,
                volumeLevel: row.volumeLevel,
                isMuted: row.isMuted
            }
        ])),
        loaded: value?.loaded !== false,
        source: String(value?.source || 'sqlite:user_volume_settings'),
        keyStrategy: String(value?.keyStrategy || 'json-array:[serverProfileId,userId]'),
    };
}

function normalizeClientV2BootstrapSnapshot(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw createBridgeError(
            'ERR_CLIENT_V2_BOOTSTRAP_SNAPSHOT_INVALID',
            '[ClientV2] Canonical Electron bootstrap snapshot must be an object'
        );
    }

    const schemaVersion = Number(value.schemaVersion);
    if (!Number.isInteger(schemaVersion) || schemaVersion < 1) {
        throw createBridgeError(
            'ERR_CLIENT_V2_BOOTSTRAP_SNAPSHOT_INVALID',
            '[ClientV2] Canonical Electron bootstrap snapshot has an invalid schemaVersion'
        );
    }

    const source = String(value.source || '').trim();
    if (!source) {
        throw createBridgeError(
            'ERR_CLIENT_V2_BOOTSTRAP_SNAPSHOT_INVALID',
            '[ClientV2] Canonical Electron bootstrap snapshot is missing source'
        );
    }

    if (!value.localStateSetAside || Object.keys(value.localStateSetAside).join(',') !== 'settings'
        || !Number.isSafeInteger(value.localStateSetAside.settings) || value.localStateSetAside.settings < 0) {
        throw createBridgeError('ERR_CLIENT_V2_BOOTSTRAP_SNAPSHOT_INVALID', '[ClientV2] Local state set-aside count is invalid');
    }


    return {
        schemaVersion,
        capturedAt: typeof value.capturedAt === 'string' ? value.capturedAt : null,
        platform: typeof value.platform === 'string' ? value.platform : null,
        source,
        preferences: normalizePreferences(value.preferences),
        serverProfiles: normalizeServerProfiles(value.serverProfiles),
        notifications: normalizeCanonicalNotifications(value.notifications),
        localStateSetAside: { settings: value.localStateSetAside.settings },
        userVolumes: normalizeCanonicalUserVolumes(value.userVolumes),
    };
}

export function createElectronBridge(options = {}) {
    const electron = options.electronBridge;

    if (!electron || typeof electron !== 'object') {
        throw new Error('[ClientV2] createElectronBridge requires electronBridge');
    }

    requireFunction(electron, 'getClientV2BootstrapSnapshot');

    function requireLogoutResult(value) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
            throw createBridgeError(
                'ERR_CLIENT_V2_AUTH_LOGOUT_RESULT',
                '[ClientV2] auth.logout returned an invalid result'
            );
        }
        const fields = Object.keys(value).sort().join(',');
        if (fields === 'outcome' && value.outcome === 'confirmed-revoked') {
            return Object.freeze({ outcome: 'confirmed-revoked' });
        }
        if (
            fields === 'error,outcome'
            && value.outcome === 'local-only-failure'
            && value.error
            && typeof value.error === 'object'
            && !Array.isArray(value.error)
            && Object.keys(value.error).sort().join(',') === 'code,message'
            && typeof value.error.code === 'string'
            && value.error.code.trim()
            && typeof value.error.message === 'string'
            && value.error.message.trim()
        ) {
            return Object.freeze({
                outcome: 'local-only-failure',
                error: Object.freeze({
                    code: value.error.code.trim(),
                    message: value.error.message.trim()
                })
            });
        }
        throw createBridgeError(
            'ERR_CLIENT_V2_AUTH_LOGOUT_RESULT',
            '[ClientV2] auth.logout returned an invalid result'
        );
    }

    async function invokeScopedAuth(methodName, payload, authScope) {
        requireAuthFunction(electron, methodName);
        const response = await electron.auth[methodName](payload);
        if (!response || typeof response !== 'object' || Array.isArray(response)) {
            return response;
        }

        const carriesAuthenticatedState = [
            response.user !== undefined,
            response.token !== undefined,
            response.isAuthenticated === true,
            response.status === 'valid'
        ].some((present) => present);
        if (response.authScope === undefined) {
            if (carriesAuthenticatedState) {
                throw createBridgeError(
                    'ERR_CLIENT_V2_AUTH_SCOPE_MISSING',
                    `[ClientV2] auth.${methodName} returned authenticated state without authScope`
                );
            }
            return response;
        }

        const responseScope = normalizeAuthScope(response.authScope, `auth.${methodName} response`);
        if (
            responseScope.serverProfileId !== authScope.serverProfileId
            || responseScope.serverUrl !== authScope.serverUrl
        ) {
            throw createBridgeError(
                'ERR_CLIENT_V2_AUTH_SCOPE_MISMATCH',
                `[ClientV2] auth.${methodName} response scope does not match the requested server profile`
            );
        }
        return response;
    }

    return Object.freeze({
        raw: electron,

        async awaitBrowserDownloadOutcome(url, filename) {
            requireFunction(electron, 'awaitBrowserDownloadOutcome');
            let result;
            try {
                result = await electron.awaitBrowserDownloadOutcome({ url, filename });
            } catch (error) {
                return transportFailure(BROWSER_DOWNLOAD_IPC_ERROR_CODE, error instanceof Error ? error.message : String(error));
            }
            if (!result || typeof result !== 'object' || Array.isArray(result)
                || Object.keys(result).join(',') !== 'state' || !BROWSER_DOWNLOAD_STATES.includes(result.state)) {
                return transportFailure(BROWSER_DOWNLOAD_OUTCOME_ERROR_CODE, '[ClientV2] Invalid browser download outcome');
            }
            return Object.freeze({ state: result.state });
        },

        clipboardWriteText(text) {
            requireFunction(electron, 'clipboardWriteText');
            return electron.clipboardWriteText(text);
        },

        getPlatform() {
            if (typeof electron.getPlatform === 'function') {
                return electron.getPlatform();
            }
            return typeof electron.platform === 'string' ? electron.platform : null;
        },


        onAppCloseDrainRequest(handler) {
            requireFunction(electron, 'setAppCloseDrainHandler');
            electron.setAppCloseDrainHandler(handler);
            return () => electron.setAppCloseDrainHandler(null);
        },

        hasAuthBridge() {
            return !!(electron.auth && typeof electron.auth.initialize === 'function');
        },

        auth: Object.freeze({
            async initialize({ authScope } = {}) {
                const normalizedAuthScope = normalizeAuthScope(authScope, 'auth.initialize');
                return await invokeScopedAuth('initialize', {
                    authScope: normalizedAuthScope
                }, normalizedAuthScope);
            },

            async setBaseUrl({ url, authScope } = {}) {
                requireAuthFunction(electron, 'setBaseUrl');
                const normalizedAuthScope = normalizeAuthScope(authScope, 'auth.setBaseUrl');
                return await electron.auth.setBaseUrl({
                    url: normalizeAuthBaseUrl(url, normalizedAuthScope, 'auth.setBaseUrl'),
                    authScope: normalizedAuthScope
                });
            },

            async login({ email, password, rememberMe = false, authScope } = {}) {
                const normalizedAuthScope = normalizeAuthScope(authScope, 'auth.login');
                return await invokeScopedAuth('login', {
                    email,
                    password,
                    rememberMe,
                    authScope: normalizedAuthScope
                }, normalizedAuthScope);
            },

            async verifyTwoFactor({ code, method, trustDevice = false, authScope } = {}) {
                const normalizedAuthScope = normalizeAuthScope(authScope, 'auth.verifyTwoFactor');
                return await invokeScopedAuth('verifyTwoFactor', {
                    code,
                    method,
                    trustDevice: trustDevice === true,
                    authScope: normalizedAuthScope
                }, normalizedAuthScope);
            },

            async sendTwoFactorOtp({ authScope } = {}) {
                requireAuthFunction(electron, 'sendTwoFactorOtp');
                return await electron.auth.sendTwoFactorOtp({
                    authScope: normalizeAuthScope(authScope, 'auth.sendTwoFactorOtp')
                });
            },

            async enrollTwoFactor({ password, authScope } = {}) {
                requireAuthFunction(electron, 'enrollTwoFactor');
                return await electron.auth.enrollTwoFactor({
                    password,
                    authScope: normalizeAuthScope(authScope, 'auth.enrollTwoFactor')
                });
            },

            async confirmTwoFactorEnrollment({ code, authScope } = {}) {
                requireAuthFunction(electron, 'confirmTwoFactorEnrollment');
                return await electron.auth.confirmTwoFactorEnrollment({
                    code,
                    authScope: normalizeAuthScope(authScope, 'auth.confirmTwoFactorEnrollment')
                });
            },

            async disableTwoFactor({ password, authScope } = {}) {
                requireAuthFunction(electron, 'disableTwoFactor');
                return await electron.auth.disableTwoFactor({
                    password,
                    authScope: normalizeAuthScope(authScope, 'auth.disableTwoFactor')
                });
            },

            async register({ email, password, name, inviteCode, authScope } = {}) {
                const normalizedAuthScope = normalizeAuthScope(authScope, 'auth.register');
                return await invokeScopedAuth('register', {
                    email,
                    password,
                    name,
                    inviteCode,
                    authScope: normalizedAuthScope
                }, normalizedAuthScope);
            },

            async logout({ authScope } = {}) {
                requireAuthFunction(electron, 'logout');
                const response = await electron.auth.logout({
                    authScope: normalizeAuthScope(authScope, 'auth.logout')
                });
                return requireLogoutResult(response);
            },

            async clearSessionState({ authScope } = {}) {
                requireAuthFunction(electron, 'clearSessionState');
                return await electron.auth.clearSessionState({
                    authScope: normalizeAuthScope(authScope, 'auth.clearSessionState')
                });
            },


            async checkSession({ authScope } = {}) {
                const normalizedAuthScope = normalizeAuthScope(authScope, 'auth.checkSession');
                return await invokeScopedAuth('checkSession', {
                    authScope: normalizedAuthScope
                }, normalizedAuthScope);
            },

            async getState({ authScope } = {}) {
                const normalizedAuthScope = normalizeAuthScope(authScope, 'auth.getState');
                return await invokeScopedAuth('getState', {
                    authScope: normalizedAuthScope
                }, normalizedAuthScope);
            },

            async autoReLogin({ authScope } = {}) {
                const normalizedAuthScope = normalizeAuthScope(authScope, 'auth.autoReLogin');
                return await invokeScopedAuth('autoReLogin', {
                    authScope: normalizedAuthScope
                }, normalizedAuthScope);
            },

            async getStoredEmail({ authScope } = {}) {
                requireAuthFunction(electron, 'getStoredEmail');
                return await electron.auth.getStoredEmail({
                    authScope: normalizeAuthScope(authScope, 'auth.getStoredEmail')
                });
            },

            async clearCredentials({ authScope } = {}) {
                requireAuthFunction(electron, 'clearCredentials');
                return await electron.auth.clearCredentials({
                    authScope: normalizeAuthScope(authScope, 'auth.clearCredentials')
                });
            },

            // server-profile removal: purge all sealed auth rows for a profile scope
            async purgeScopedData({ authScope } = {}) {
                requireAuthFunction(electron, 'purgeScopedData');
                return await electron.auth.purgeScopedData({
                    authScope: normalizeAuthScope(authScope, 'auth.purgeScopedData')
                });
            },

            async prepareDesktopSocialOAuth({ authScope } = {}) {
                requireAuthFunction(electron, 'prepareDesktopSocialOAuth');
                return await electron.auth.prepareDesktopSocialOAuth({
                    authScope: normalizeAuthScope(authScope, 'auth.prepareDesktopSocialOAuth')
                });
            },

            async openDesktopSocialAuthorization({ authorizationUrl, authScope } = {}) {
                requireAuthFunction(electron, 'openDesktopSocialAuthorization');
                if (typeof authorizationUrl !== 'string' || authorizationUrl.length === 0) {
                    throw new Error('auth.openDesktopSocialAuthorization requires authorizationUrl');
                }
                return await electron.auth.openDesktopSocialAuthorization({
                    authorizationUrl,
                    authScope: normalizeAuthScope(authScope, 'auth.openDesktopSocialAuthorization')
                });
            },

            async awaitDesktopSocialOAuth(payload) {
                requireAuthFunction(electron, 'awaitDesktopSocialOAuth');
                return await electron.auth.awaitDesktopSocialOAuth(payload);
            },

            async completeDesktopSocialOAuth(payload) {
                requireAuthFunction(electron, 'completeDesktopSocialOAuth');
                return await electron.auth.completeDesktopSocialOAuth(payload);
            },

            async cancelDesktopSocialOAuth(payload) {
                requireAuthFunction(electron, 'cancelDesktopSocialOAuth');
                return await electron.auth.cancelDesktopSocialOAuth(payload);
            }
        }),

        hasMethod(methodName) {
            return typeof electron[methodName] === 'function';
        },

        setActiveMediaState(payload) {
            requireFunction(electron, 'setActiveMediaState');
            electron.setActiveMediaState({
                inVoiceRoom: payload?.inVoiceRoom === true,
                isSharing: payload?.isSharing === true,
                roomName: typeof payload?.roomName === 'string' && payload.roomName.trim()
                    ? payload.roomName.trim()
                    : null
            });
        },

        onSystemSuspend(listener) {
            requireFunction(electron, 'on');
            return electron.on('system-suspend', listener);
        },

        onSystemResume(listener) {
            requireFunction(electron, 'on');
            return electron.on('system-resume', listener);
        },

        async getClientV2BootstrapSnapshot() {
            try {
                return normalizeClientV2BootstrapSnapshot(await electron.getClientV2BootstrapSnapshot());
            } catch (error) {
                throw createBridgeError(
                    'ERR_CLIENT_V2_BOOTSTRAP_ELECTRON_BOUNDARY',
                    '[ClientV2] Failed to read the canonical Electron bootstrap snapshot',
                    error
                );
            }
        },

        async getLocalPreferencesSnapshot() {
            return await this.getClientV2BootstrapSnapshot();
        },

        async getAllPreferences() {
            requireFunction(electron, 'getAllPreferences');
            return normalizePreferences(await electron.getAllPreferences());
        },

        async getAllNotificationPrefs() {
            requireFunction(electron, 'getAllNotificationPrefs');
            const response = await electron.getAllNotificationPrefs();
            if (!response || typeof response !== 'object' || Array.isArray(response)) {
                throw createBridgeError(
                    'ERR_CLIENT_V2_NOTIFICATION_PREFS_INVALID',
                    '[ClientV2] getAllNotificationPrefs must return a canonical object response'
                );
            }
            return {
                rows: normalizeNotificationRows(response.rows),
                source: String(response.source || 'sqlite:notification_prefs'),
                taxonomy: String(response.taxonomy || 'roomId:event;events:new_message|mention|voice_join|voice_leave|screen_share_start'),
            };
        },

        async getNotificationPrefs(payload = {}) {
            requireFunction(electron, 'getNotificationPrefs');
            const request = normalizeNotificationPrefsLookupPayload(payload, 'getNotificationPrefs');
            const response = await electron.getNotificationPrefs(request);
            if (!response || typeof response !== 'object' || Array.isArray(response) || !Array.isArray(response.prefs)) {
                throw createBridgeError(
                    'ERR_CLIENT_V2_NOTIFICATION_PREFS_INVALID',
                    '[ClientV2] getNotificationPrefs must return a canonical object response'
                );
            }
            assertExactObject(response, 'getNotificationPrefs response', ['serverProfileId', 'roomId', 'prefs']);
            const prefs = response.prefs.map((pref, index) => {
                if (!pref || typeof pref !== 'object' || Array.isArray(pref)) {
                    throw createBridgeError(
                        'ERR_CLIENT_V2_NOTIFICATION_PREFS_INVALID',
                        `[ClientV2] getNotificationPrefs returned invalid pref ${index}`
                    );
                }
                assertExactObject(pref, `getNotificationPrefs pref ${index}`, ['eventName', 'enabled', 'volume']);
                const normalized = {
                    eventName: String(pref.eventName ?? ''),
                    enabled: pref.enabled === true,
                    volume: Number.isFinite(Number(pref.volume)) ? Number(pref.volume) : 1
                };
                if (!normalized.eventName) {
                    throw createBridgeError(
                        'ERR_CLIENT_V2_NOTIFICATION_PREFS_INVALID',
                        `[ClientV2] getNotificationPrefs returned pref ${index} without eventName`
                    );
                }
                return normalized;
            });
            const normalizedRoomId = String(response.roomId ?? '');
            const normalizedServerProfileId = String(response.serverProfileId ?? '');
            if (!normalizedServerProfileId || !normalizedRoomId) {
                throw createBridgeError(
                    'ERR_CLIENT_V2_NOTIFICATION_PREFS_INVALID',
                    '[ClientV2] getNotificationPrefs response is missing roomId'
                );
            }
            return {
                serverProfileId: normalizedServerProfileId,
                roomId: normalizedRoomId,
                prefs
            };
        },

        async getAllUserVolumes() {
            requireFunction(electron, 'getAllUserVolumes');
            return normalizeUserVolumes(await electron.getAllUserVolumes());
        },

        async setNotificationPref(payload = {}) {
            requireFunction(electron, 'setNotificationPref');
            return await electron.setNotificationPref(
                normalizeNotificationPrefWritePayload(payload, 'setNotificationPref')
            );
        },

        async setUserVolume({ serverProfileId, userId, volumeLevel, isMuted } = {}) {
            requireFunction(electron, 'setUserVolume');
            return await electron.setUserVolume({ serverProfileId, userId, volumeLevel, isMuted });
        },

        async setPreference(key, value) {
            requireFunction(electron, 'setPreference');
            return await electron.setPreference(key, value);
        }
    });
}

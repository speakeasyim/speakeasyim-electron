import { UserVolumeManager } from '../../audio/UserVolumeManager.js';
import { ServerListStore } from '../../server/ServerListStore.js';

const CLIENT_V2_SERVER_PROFILE_STORE_SOURCE = 'client-v2-server-profile-store';
const CLIENT_V2_USER_VOLUME_MANAGER_SOURCE = 'client-v2-user-volume-manager';
const wrappedMutatingMethods = new WeakSet();

function createChangeHub() {
    const listeners = new Set();

    return {
        emit() {
            for (const listener of listeners) {
                try {
                    listener();
                } catch (error) {
                    console.error('[ClientV2] Reused store adapter listener failed', error);
                }
            }
        },

        subscribe(listener) {
            if (typeof listener !== 'function') {
                throw new Error('[ClientV2] Reused store adapter subscribe requires a function listener');
            }

            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        }
    };
}

function wrapSyncMutatingMethods(target, methodNames, onChange) {
    for (const methodName of methodNames) {
        const originalMethod = target?.[methodName];
        if (typeof originalMethod !== 'function' || wrappedMutatingMethods.has(originalMethod)) {
            continue;
        }

        const wrappedMethod = function wrappedSyncMutatingMethod(...args) {
            const result = originalMethod.apply(this, args);
            onChange();
            return result;
        };

        wrappedMutatingMethods.add(wrappedMethod);
        target[methodName] = wrappedMethod;
    }
}

function wrapPersistedMutatingMethods(target, methodNames, onChange) {
    for (const methodName of methodNames) {
        const originalMethod = target?.[methodName];
        if (typeof originalMethod !== 'function' || wrappedMutatingMethods.has(originalMethod)) {
            continue;
        }

        const wrappedMethod = function wrappedPersistedMutatingMethod(...args) {
            const operation = originalMethod.apply(this, args);
            if (!operation || typeof operation.then !== 'function') {
                throw new Error(`[ClientV2] ${methodName}() must return a persistence-bound Promise`);
            }
            return operation.then((result) => {
                onChange();
                return result;
            });
        };

        wrappedMutatingMethods.add(wrappedMethod);
        target[methodName] = wrappedMethod;
    }
}

function createLogger(runtimeObject) {
    if (runtimeObject?.appLogger?.client) {
        return runtimeObject.appLogger;
    }

    const defaultConsoleLogger = {
        debug: console.debug.bind(console),
        info: console.info.bind(console),
        warn: console.warn.bind(console),
        error: console.error.bind(console)
    };

    return {
        client: defaultConsoleLogger
    };
}

function requireRuntimeObject(runtimeObject, label) {
    if (!runtimeObject || typeof runtimeObject !== 'object') {
        throw new Error(`[ClientV2] ${label} requires runtimeObject`);
    }
}

function createElectronSeed(rawElectron, methodName, seedValue) {
    const seed = Object.create(rawElectron || null);
    Object.defineProperty(seed, methodName, {
        value: async () => seedValue,
        configurable: true,
        enumerable: true,
        writable: true
    });
    return seed;
}

function getBootstrapNotificationRows(bootstrapSnapshot) {
    return Array.isArray(bootstrapSnapshot?.notifications?.rows)
        ? bootstrapSnapshot.notifications.rows.map((row) => ({ ...row }))
        : null;
}

const CLIENT_V2_NOTIFICATION_PREF_SOURCE = 'client-v2-notification-preference-store';
const NOTIFICATION_EVENTS = Object.freeze([
    'new_message',
    'mention',
    'voice_join',
    'voice_leave',
    'screen_share_start'
]);

const NOTIFICATION_DEFAULTS = Object.freeze({
    text: Object.freeze({
        new_message: true,
        mention: true,
        voice_join: false,
        voice_leave: false,
        screen_share_start: false
    }),
    voice: Object.freeze({
        new_message: false,
        mention: false,
        voice_join: true,
        voice_leave: true,
        screen_share_start: true
    })
});

function normalizeNotificationRoomType(roomType) {
    const normalized = String(roomType || 'text').trim().toLowerCase();
    if (normalized === 'voice') return 'voice';
    if (normalized === 'text') return 'text';
    if (normalized === 'forum') return 'forum';
    return null;
}

function normalizeNotificationEvent(event) {
    const normalized = String(event || '').trim().toLowerCase();
    return NOTIFICATION_EVENTS.includes(normalized) ? normalized : null;
}

function normalizeNotificationVolume(volume, defaultVolume = 1.0) {
    const numeric = Number(volume);
    return Number.isFinite(numeric)
        ? Math.max(0, Math.min(1, numeric))
        : defaultVolume;
}

function isValidNotificationRoomId(roomId) {
    if (roomId === null || roomId === undefined) return false;
    const normalized = String(roomId);
    return normalized.length > 0 && normalized.length <= 128 && /^[a-zA-Z0-9_.-]+$/.test(normalized);
}

function createNotificationPrefKey(serverProfileId, roomId, event) {
    return JSON.stringify([String(serverProfileId), String(roomId), String(event)]);
}

function getBootstrapUserVolumes(bootstrapSnapshot) {
    if (bootstrapSnapshot?.userVolumes?.byScopedUserId && typeof bootstrapSnapshot.userVolumes.byScopedUserId === 'object') {
        return { ...bootstrapSnapshot.userVolumes.byScopedUserId };
    }

    if (Array.isArray(bootstrapSnapshot?.userVolumes?.rows)) {
        return Object.fromEntries(bootstrapSnapshot.userVolumes.rows
            .filter((row) => row?.userId && row?.serverProfileId && row?.scopedUserId)
            .map((row) => [
                String(row.scopedUserId),
                {
                    serverProfileId: String(row.serverProfileId),
                    userId: String(row.userId),
                    volumeLevel: Number.isFinite(Number(row.volumeLevel)) ? Number(row.volumeLevel) : 1,
                    isMuted: row.isMuted === true
                }
            ]));
    }

    return null;
}

function createServerProfileBootstrapPreferences(bootstrapPreferences, bootstrapSnapshot) {
    const serverProfiles = bootstrapSnapshot?.serverProfiles;
    if (!serverProfiles || !Array.isArray(serverProfiles.profiles)) {
        throw new Error('[ClientV2] Canonical bootstrap serverProfiles are required');
    }
    const activeProfileId = serverProfiles.activeProfileId;
    if (serverProfiles.profiles.length > 0 && !serverProfiles.profiles.some((profile) => profile.id === activeProfileId)) {
        throw new Error('[ClientV2] Canonical bootstrap activeProfileId must match a server profile');
    }

    return {
        ...bootstrapPreferences,
        multiServerProfiles: {
            version: serverProfiles.version,
            activeServerId: activeProfileId,
            pendingRemovalProfileId: serverProfiles.pendingRemovalProfileId ?? null,
            servers: serverProfiles.profiles.map((profile, index) => ({
                ...profile,
                order: Number.isFinite(Number(profile.order)) ? Number(profile.order) : index,
                storedEmail: ''
            })),
            updatedAt: serverProfiles.updatedAt
        }
    };
}

function resolveServerProfileName(server) {
    if (server.name) {
        return server.name;
    }
    if (server.host) {
        return server.host;
    }
    return '';
}

function normalizeServerProfile(server) {
    return {
        id: String(server.id || ''),
        name: String(resolveServerProfileName(server)),
        host: String(server.host || ''),
        port: String(server.port || ''),
        storedEmail: typeof server.storedEmail === 'string' ? server.storedEmail : '',
        iconUrl: server.iconUrl || null,
        iconVersion: server.iconVersion ?? null,
        iconHash: server.iconHash || null,
        iconUpdatedAt: server.iconUpdatedAt || null,
        lastUsedAt: Number.isFinite(Number(server.lastUsedAt)) ? Number(server.lastUsedAt) : null
    };
}

function tagOwnedRuntimeStore(store, source, pathClassification) {
    Object.defineProperties(store, {
        source: {
            value: source,
            configurable: true,
            enumerable: true,
            writable: true
        },
        pathClassification: {
            value: pathClassification,
            configurable: true,
            enumerable: true,
            writable: true
        }
    });
    return store;
}

function normalizeNotificationRows(store) {
    if (store && typeof store.getAllRows === 'function') {
        return store.getAllRows();
    }

    const rows = [];
    for (const [key, pref] of store._prefs.entries()) {
        let identity;
        try {
            identity = JSON.parse(key);
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            continue;
        }
        if (!Array.isArray(identity) || identity.length !== 3) continue;

        rows.push({
            serverProfileId: identity[0],
            roomId: identity[1],
            eventName: identity[2],
            enabled: pref.enabled === true,
            volume: Number.isFinite(Number(pref.volume)) ? Number(pref.volume) : 1
        });
    }
    return rows;
}

function createClientV2NotificationPreferenceStore({
    electronBridge,
    bootstrapSnapshot,
    getActiveServerProfileId
}) {
    if (typeof getActiveServerProfileId !== 'function') {
        throw new Error('[ClientV2] Notification preference store requires getActiveServerProfileId');
    }
    const listeners = new Set();
    const prefs = new Map();
    const bootstrapRows = getBootstrapNotificationRows(bootstrapSnapshot);
    let bootstrapRowsConsumed = false;
    let loaded = false;

    function emit() {
        for (const listener of listeners) {
            try {
                listener();
            } catch (error) {
                console.error('[ClientV2] Notification preference listener failed', error);
            }
        }
    }

    function requireActiveServerProfileId() {
        const serverProfileId = (getActiveServerProfileId() || '');
        if (!serverProfileId) {
            throw new Error('[ClientV2] Notification preferences require an active server profile');
        }
        return serverProfileId;
    }

    function setPrefValue(serverProfileId, roomId, roomType, event, enabled, volume) {
        const normalizedEvent = normalizeNotificationEvent(event);
        if (!isValidNotificationRoomId(roomId) || !normalizeNotificationRoomType(roomType) || !normalizedEvent) {
            return false;
        }

        const key = createNotificationPrefKey(serverProfileId, roomId, normalizedEvent);
        const normalized = {
            enabled: enabled === true,
            volume: normalizeNotificationVolume(volume)
        };
        const current = prefs.get(key);
        if (current && current.enabled === normalized.enabled && current.volume === normalized.volume) {
            return false;
        }

        prefs.set(key, normalized);
        return true;
    }

    function normalizeRows(value) {
        const rows = Array.isArray(value?.rows) ? value.rows : value;
        return Array.isArray(rows)
            ? rows
                .filter((row) => row && typeof row === 'object')
                .map((row) => {
                    const eventName = normalizeNotificationEvent(row.eventName);
                    if (!isValidNotificationRoomId(row.roomId) || !eventName) {
                        return null;
                    }
                    return {
                        serverProfileId: String(row.serverProfileId || ''),
                        roomId: String(row.roomId),
                        eventName,
                        enabled: row.enabled === true,
                        volume: normalizeNotificationVolume(row.volume)
                    };
                })
                .filter((row) => row && row.serverProfileId)
            : [];
    }

    async function loadRows() {
        if (bootstrapRows && !bootstrapRowsConsumed) {
            bootstrapRowsConsumed = true;
            return normalizeRows(bootstrapRows);
        }

        if (typeof electronBridge?.getAllNotificationPrefs === 'function') {
            return normalizeRows(await electronBridge.getAllNotificationPrefs());
        }

        return [];
    }

    const store = {
        source: CLIENT_V2_NOTIFICATION_PREF_SOURCE,
        pathClassification: 'client-v2-owned-notification-preference-store',
        _prefs: prefs,
        async loadAll() {
            const rows = await loadRows();
            prefs.clear();
            for (const row of rows) {
                setPrefValue(
                    row.serverProfileId,
                    row.roomId,
                    'text',
                    row.eventName,
                    row.enabled,
                    row.volume
                );
            }
            loaded = true;
            emit();
            return true;
        },
        get(roomId, roomType, event) {
            const normalizedRoomType = normalizeNotificationRoomType(roomType);
            const normalizedEvent = normalizeNotificationEvent(event);
            if (!normalizedRoomType || !normalizedEvent) {
                return { enabled: false, volume: 1.0 };
            }

            const value = prefs.get(createNotificationPrefKey(
                requireActiveServerProfileId(),
                roomId,
                normalizedEvent
            ));
            if (value) {
                return {
                    enabled: value.enabled === true,
                    volume: normalizeNotificationVolume(value.volume)
                };
            }

            return {
                enabled: NOTIFICATION_DEFAULTS[normalizedRoomType]?.[normalizedEvent] === true,
                volume: 1.0
            };
        },
        getExplicit(roomId, roomType, event) {
            const normalizedRoomType = normalizeNotificationRoomType(roomType);
            const normalizedEvent = normalizeNotificationEvent(event);
            if (!normalizedRoomType || !normalizedEvent) {
                return null;
            }

            const value = prefs.get(createNotificationPrefKey(
                requireActiveServerProfileId(),
                roomId,
                normalizedEvent
            ));
            return value
                ? {
                    enabled: value.enabled === true,
                    volume: normalizeNotificationVolume(value.volume)
                }
                : null;
        },
        getRoomPrefs(roomId, roomType) {
            return Object.fromEntries(
                NOTIFICATION_EVENTS.map((event) => [event, this.get(roomId, roomType, event)])
            );
        },
        async set(roomId, roomType, event, enabled, volume) {
            const normalizedRoomType = normalizeNotificationRoomType(roomType);
            const normalizedEvent = normalizeNotificationEvent(event);
            if (!isValidNotificationRoomId(roomId) || !normalizedRoomType || !normalizedEvent) {
                throw new Error('[ClientV2] notificationPrefsStore.set requires canonical roomId, roomType, and event');
            }

            const normalizedVolume = normalizeNotificationVolume(volume);
            const serverProfileId = requireActiveServerProfileId();
            const ok = await electronBridge.setNotificationPref({
                serverProfileId,
                roomId: String(roomId),
                eventName: normalizedEvent,
                enabled: enabled === true,
                volume: normalizedVolume
            });

            if (ok === true) {
                setPrefValue(
                    serverProfileId,
                    roomId,
                    normalizedRoomType,
                    normalizedEvent,
                    enabled === true,
                    normalizedVolume
                );
                loaded = true;
                emit();
                return true;
            }

            throw new Error('[ClientV2] notification preference write did not return true');
        },
        async setRoomMuted(roomId, roomType, muted) {
            const normalizedRoomType = normalizeNotificationRoomType(roomType);
            if (!isValidNotificationRoomId(roomId) || !normalizedRoomType) {
                throw new Error('[ClientV2] notificationPrefsStore.setRoomMuted requires canonical roomId and roomType');
            }

            const events = normalizedRoomType === 'text'
                ? ['new_message', 'mention']
                : ['voice_join', 'voice_leave', 'screen_share_start'];
            const targetEnabled = muted !== true;
            const results = [];

            for (const event of events) {
                const current = this.get(roomId, normalizedRoomType, event);
                results.push(await this.set(roomId, normalizedRoomType, event, targetEnabled, current.volume));
            }

            return results.every(Boolean);
        },
        onChange(listener) {
            if (typeof listener !== 'function') {
                throw new Error('[ClientV2] notificationPrefsStore.onChange requires a function listener');
            }
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
        getAllRows() {
            const rows = [];
            for (const [key, pref] of prefs.entries()) {
                let identity;
                try {
                    identity = JSON.parse(key);
                } catch (_error) {
                    continue;
                }
                if (!Array.isArray(identity) || identity.length !== 3) continue;

                rows.push({
                    serverProfileId: identity[0],
                    roomId: identity[1],
                    eventName: identity[2],
                    enabled: pref.enabled === true,
                    volume: normalizeNotificationVolume(pref.volume)
                });
            }
            return rows;
        },
        getDiagnostics() {
            return {
                source: CLIENT_V2_NOTIFICATION_PREF_SOURCE,
                pathClassification: 'client-v2-owned-notification-preference-store',
                loaded,
                rowCount: prefs.size,
                bootstrapSnapshotSeeded: Array.isArray(bootstrapRows)
            };
        }
    };

    return store;
}

function createClientV2ServerProfileStore({ runtimeObject, electronBridge, bootstrapPreferences }) {
    requireRuntimeObject(runtimeObject, 'createClientV2ServerProfileStore');
    const existingStore = runtimeObject.serverListStore ?? null;
    if (existingStore) {
        if (existingStore.source !== CLIENT_V2_SERVER_PROFILE_STORE_SOURCE) {
            throw new Error('[ClientV2] Runtime serverListStore must be owned by Client V2');
        }
        if (typeof existingStore.load !== 'function') {
            throw new Error('[ClientV2] Client V2 serverListStore requires load()');
        }
        existingStore.load(bootstrapPreferences);
        return existingStore;
    }
    if (!electronBridge?.raw) {
        throw new Error('[ClientV2] Client V2 server profile store requires electronBridge.raw');
    }

    const store = new ServerListStore({
        electron: electronBridge.raw,
        preferences: bootstrapPreferences,
        featureEnabled: true
    });
    tagOwnedRuntimeStore(
        store,
        CLIENT_V2_SERVER_PROFILE_STORE_SOURCE,
        'client-v2-owned-server-profile-store'
    );
    runtimeObject.serverListStore = store;
    return store;
}

export function ensureClientV2ServerProfileStore(options = {}) {
    const runtimeObject = options.runtimeObject;
    requireRuntimeObject(runtimeObject, 'ensureClientV2ServerProfileStore');
    const electronBridge = options.electronBridge;
    if (!electronBridge?.raw) {
        throw new Error('[ClientV2] ensureClientV2ServerProfileStore requires electronBridge.raw');
    }
    const bootstrapPreferences = createServerProfileBootstrapPreferences(
        options.bootstrapPreferences ?? {},
        options.bootstrapSnapshot ?? null
    );
    return createClientV2ServerProfileStore({
        runtimeObject,
        electronBridge,
        bootstrapPreferences
    });
}

function createServerProfilesAdapter({ runtimeObject, electronBridge, bootstrapPreferences }) {
    const normalizedStore = createClientV2ServerProfileStore({
        runtimeObject,
        electronBridge,
        bootstrapPreferences
    });
    const changeHub = createChangeHub();

    wrapSyncMutatingMethods(normalizedStore, ['load'], () => changeHub.emit());
    wrapPersistedMutatingMethods(
        normalizedStore,
        [
            'addServer',
            'beginServerRemoval',
            'finishServerRemoval',
            'recordE2eeScope',
            'setActiveServer',
            'updateServer'
        ],
        () => changeHub.emit()
    );

    return {
        raw: normalizedStore,
        subscribe: changeHub.subscribe,
        getSnapshot() {
            const activeProfile = normalizedStore.getActiveServer();
            const pendingRemovalProfileId = normalizedStore.getPendingRemovalProfileId();
            return {
                profiles: normalizedStore.getServers().map(normalizeServerProfile),
                activeProfileId: activeProfile?.id || null,
                pendingRemovalProfileId,
                removalStatus: pendingRemovalProfileId ? 'pending' : 'idle',
                source: CLIENT_V2_SERVER_PROFILE_STORE_SOURCE,
                pathClassification: 'client-v2-owned-server-profile-store'
            };
        },
        async setActiveProfile(profileId) {
            return await normalizedStore.setActiveServer(profileId);
        }
    };
}

async function createNotificationPrefsAdapter({
    runtimeObject,
    electronBridge,
    bootstrapSnapshot,
    getActiveServerProfileId
}) {
    const normalizedStore = runtimeObject.notificationPrefsStore?.source === CLIENT_V2_NOTIFICATION_PREF_SOURCE
        ? runtimeObject.notificationPrefsStore
        : createClientV2NotificationPreferenceStore({
            electronBridge,
            bootstrapSnapshot,
            getActiveServerProfileId
        });
    runtimeObject.notificationPrefsStore = normalizedStore;
    await normalizedStore.loadAll();

    return {
        raw: normalizedStore,
        subscribe(listener) {
            return normalizedStore.onChange(listener);
        },
        getSnapshot() {
            return {
                rows: normalizeNotificationRows(normalizedStore),
                loaded: true,
                source: CLIENT_V2_NOTIFICATION_PREF_SOURCE,
                pathClassification: 'client-v2-owned-notification-preference-store'
            };
        },
        async set(roomId, roomType, eventName, enabled, volume) {
            return await normalizedStore.set(roomId, roomType, eventName, enabled, volume);
        }
    };
}

async function createUserVolumeAdapter({ runtimeObject, electronBridge, bootstrapSnapshot }) {
    const store = runtimeObject.userVolumeManager ?? null;
    if (store && store.source !== CLIENT_V2_USER_VOLUME_MANAGER_SOURCE) {
        throw new Error('[ClientV2] Runtime userVolumeManager must be owned by Client V2');
    }

    const bootstrapUserVolumes = getBootstrapUserVolumes(bootstrapSnapshot);
    const electronForStore = bootstrapUserVolumes
        ? createElectronSeed(electronBridge.raw, 'getAllUserVolumes', bootstrapUserVolumes)
        : electronBridge.raw;
    const normalizedStore = store || new UserVolumeManager({
        electron: electronForStore,
        logger: createLogger(runtimeObject)
    });
    if (!store) {
        tagOwnedRuntimeStore(
            normalizedStore,
            CLIENT_V2_USER_VOLUME_MANAGER_SOURCE,
            'client-v2-owned-user-volume-manager'
        );
        runtimeObject.userVolumeManager = normalizedStore;
    }
    const changeHub = createChangeHub();

    wrapPersistedMutatingMethods(normalizedStore, ['loadVolumeCache'], () => changeHub.emit());
    const persistUserVolume = normalizedStore.setUserVolume;
    if (!wrappedMutatingMethods.has(persistUserVolume)) {
        const setUserVolume = async function setUserVolume(...args) {
            try {
                return await persistUserVolume.apply(this, args);
            } finally {
                changeHub.emit();
            }
        };
        wrappedMutatingMethods.add(setUserVolume);
        normalizedStore.setUserVolume = setUserVolume;
    }
    wrapSyncMutatingMethods(normalizedStore, ['removeUser'], () => changeHub.emit());
    if (!store) {
        await normalizedStore.loadVolumeCache();
    }

    return {
        raw: normalizedStore,
        subscribe: changeHub.subscribe,
        getSnapshot() {
            return {
                byScopedUserId: normalizedStore.getAllVolumeSettings(),
                loaded: true,
                source: CLIENT_V2_USER_VOLUME_MANAGER_SOURCE,
                pathClassification: 'client-v2-owned-user-volume-manager',
                keyStrategy: 'json-array:[serverProfileId,userId]'
            };
        },
        async set(payload) {
            return await normalizedStore.setUserVolume(payload);
        }
    };
}

export async function createReusedStoreAdapters(options = {}) {
    const runtimeObject = options.runtimeObject;
    requireRuntimeObject(runtimeObject, 'createReusedStoreAdapters');
    const electronBridge = options.electronBridge;
    const bootstrapPreferences = options.bootstrapPreferences || {};
    const bootstrapSnapshot = options.bootstrapSnapshot || null;
    if (!Array.isArray(bootstrapSnapshot?.serverProfiles?.profiles) || bootstrapSnapshot.serverProfiles.profiles.length === 0) {
        throw new Error('[ClientV2] Kernel composition requires a persisted server profile');
    }
    const serverProfileBootstrapPreferences = createServerProfileBootstrapPreferences(
        bootstrapPreferences,
        bootstrapSnapshot
    );

    const serverProfiles = createServerProfilesAdapter({
        runtimeObject,
        electronBridge,
        bootstrapPreferences: serverProfileBootstrapPreferences
    });

    return {
        serverProfiles,
        chat: null,
        notifications: await createNotificationPrefsAdapter({
            runtimeObject,
            electronBridge,
            bootstrapSnapshot,
            getActiveServerProfileId: () => serverProfiles.raw.getActiveServer()?.id || null
        }),
        userVolumes: await createUserVolumeAdapter({
            runtimeObject,
            electronBridge,
            bootstrapSnapshot
        })
    };
}

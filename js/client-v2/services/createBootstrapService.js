import { createProfileServerUrl } from '../shared/sessionProfileContract.js';

function createPreferenceModel(preferences, activeServerProfileId) {
    return {
        theme: typeof preferences.theme === 'string' ? preferences.theme : null,
        activeServerProfileId: activeServerProfileId || null,
        audioInputId: typeof preferences.audioInput === 'string' ? preferences.audioInput : '',
        audioOutputId: typeof preferences.audioOutput === 'string' ? preferences.audioOutput : '',
        pushToTalkKey: preferences.pushToTalkKey || null,
        raw: { ...preferences }
    };
}

function getCanonicalSnapshotSection(snapshot, sectionName) {
    const section = snapshot?.[sectionName];
    if (!section || typeof section !== 'object' || Array.isArray(section)) {
        throw new Error(`[ClientV2] Electron bootstrap snapshot requires ${sectionName}`);
    }
    return section;
}

function validateCanonicalBootstrapSections(snapshot) {
    getCanonicalSnapshotSection(snapshot, 'serverProfiles');
    getCanonicalSnapshotSection(snapshot, 'notifications');
    getCanonicalSnapshotSection(snapshot, 'userVolumes');
}

function getRequiredStoreSnapshot(reusedStores, storeName) {
    const adapter = reusedStores?.[storeName] ?? null;
    if (!adapter || typeof adapter.getSnapshot !== 'function') {
        throw new Error(`[ClientV2] Bootstrap requires ${storeName} reused store snapshot`);
    }

    const snapshot = adapter.getSnapshot();
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
        throw new Error(`[ClientV2] ${storeName} reused store returned an invalid snapshot`);
    }
    return snapshot;
}

function getActiveServerProfile(serverProfilesSnapshot) {
    const profiles = Array.isArray(serverProfilesSnapshot?.profiles)
        ? serverProfilesSnapshot.profiles
        : [];
    if (profiles.length === 0) {
        throw new Error('[ClientV2] Electron bootstrap snapshot requires non-empty serverProfiles.profiles');
    }

    const activeProfileId = (serverProfilesSnapshot?.activeProfileId || '');
    const activeProfile = profiles.find((profile) => String(profile.id || '') === activeProfileId) || null;
    if (!activeProfile) {
        throw new Error('[ClientV2] Electron bootstrap snapshot activeProfileId must match a server profile');
    }
    return activeProfile;
}

function buildServerProfileUrl(profile) {
    return createProfileServerUrl(profile, 'bootstrap active server profile');
}

function requireDependency(value, dependencyName) {
    if (!value) {
        throw new Error(`[ClientV2] createBootstrapService requires ${dependencyName}`);
    }
}

function requireFunction(value, dependencyName) {
    if (typeof value !== 'function') {
        throw new Error(`[ClientV2] createBootstrapService requires ${dependencyName}`);
    }
}

export function createBootstrapService(options = {}) {
    requireDependency(options.store, 'store');
    requireDependency(options.electronBridge, 'electronBridge');
    requireFunction(options.waitForRuntimeReady, 'waitForRuntimeReady');
    requireFunction(options.syncRuntimeState, 'syncRuntimeState');

    const store = options.store;
    const electronBridge = options.electronBridge;
    const waitForRuntimeReady = options.waitForRuntimeReady;
    const syncRuntimeState = options.syncRuntimeState;
    const reusedStores = options.reusedStores || {};
    const syncAllReusedStores = typeof options.syncAllReusedStores === 'function'
        ? options.syncAllReusedStores
        : () => {};
    const restorePersistedSession = typeof options.restorePersistedSession === 'function'
        ? options.restorePersistedSession
        : null;

    return Object.freeze({
        async bootstrap({ bootstrapSnapshot } = {}) {
            const startedAt = Date.now();
            store.dispatch({
                type: 'bootstrap/started',
                payload: {
                    startedAt
                }
            });

            try {
                const localSnapshot = bootstrapSnapshot || await electronBridge.getClientV2BootstrapSnapshot();
                const preferences = localSnapshot.preferences || {};
                validateCanonicalBootstrapSections(localSnapshot);

                await waitForRuntimeReady({ timeoutMs: 30000 });
                if (restorePersistedSession) {
                    await restorePersistedSession({
                        timeoutMs: 30000,
                        autoConnect: true
                    });
                }
                const runtimeState = syncRuntimeState();
                syncAllReusedStores();

                const serverProfilesSnapshot = getRequiredStoreSnapshot(reusedStores, 'serverProfiles');
                const notificationsSnapshot = getRequiredStoreSnapshot(reusedStores, 'notifications');
                const userVolumesSnapshot = getRequiredStoreSnapshot(reusedStores, 'userVolumes');
                const activeServerUrl = buildServerProfileUrl(getActiveServerProfile(serverProfilesSnapshot));
                const preferenceModel = createPreferenceModel(preferences, serverProfilesSnapshot.activeProfileId);

                store.dispatch({
                    type: 'bootstrap/completed',
                    payload: {
                        bootstrap: {
                            status: 'ready',
                            startedAt,
                            completedAt: Date.now(),
                            snapshotSource: localSnapshot.source ?? null,
                            snapshotSchemaVersion: localSnapshot.schemaVersion ?? null,
                        },
                        serverProfiles: serverProfilesSnapshot,
                        session: {
                            ...store.getState().session,
                            connectionStatus: runtimeState.session.connectionStatus,
                            authStatus: runtimeState.session.authStatus,
                            currentUser: runtimeState.session.currentUser,
                            serverUrl: activeServerUrl,
                            runtimeReady: runtimeState.ready === true,
                            clientId: runtimeState.session.clientId,
                            lastWelcomeAt: runtimeState.session.lastWelcomeAt
                        },
                        directory: runtimeState.directory,
                        conversations: runtimeState.conversations,
                        preferences: preferenceModel,
                        notifications: notificationsSnapshot,
                        mediaDevices: {
                            ...store.getState().mediaDevices,
                            selectedAudioInputId: preferenceModel.audioInputId,
                            selectedAudioOutputId: preferenceModel.audioOutputId
                        },
                        userVolumes: userVolumesSnapshot
                    }
                });

                return store.getState();
            } catch (error) {
                store.dispatch({
                    type: 'bootstrap/failed',
                    payload: {
                        error
                    }
                });
                throw error;
            }
        }
    });
}

import {
    getScreenWatchPreferredLayers,
    normalizeStreamQualityPreferences
} from '../../shared/streamQualityPreferences.js';

function normalizeAuthUserId(value, context) {
    const normalized = (value ?? '');
    if (!normalized) {
        throw new Error(`[ClientV2] auth session state requires ${context}`);
    }
    return normalized;
}

function normalizeAuthToken(value) {
    if (value === null || value === undefined) {
        return null;
    }
    const normalized = String(value).trim();
    return normalized || null;
}

function normalizeAuthDisplayName(value, fieldName) {
    if (typeof value !== 'string') {
        throw new Error(`[ClientV2] auth session state requires ${fieldName}`);
    }
    const normalized = value.trim();
    if (!normalized) {
        throw new Error(`[ClientV2] auth session state requires ${fieldName}`);
    }
    return normalized;
}

function normalizeAuthSessionUser(user) {
    if (user === null || user === undefined) {
        return null;
    }
    if (!user || typeof user !== 'object' || Array.isArray(user)) {
        throw new Error('[ClientV2] auth session state requires user to be an object or null');
    }

    return Object.freeze({
        ...user,
        id: normalizeAuthUserId(user.id, 'user.id'),
        displayName: normalizeAuthDisplayName(user.displayName, 'user.displayName')
    });
}

export function createAuthSessionState() {
    let currentUser = null;
    let currentUserId = null;
    let authToken = null;
    let signOutInFlight = false;
    const subscribers = new Set();

    const getSnapshot = () => ({
        source: 'client-v2-auth-session-state',
        pathClassification: 'client-v2-owned-auth-session-state',
        currentUser,
        currentUserId,
        hasToken: Boolean(authToken),
        signOutInFlight
    });
    const publishSnapshot = () => {
        const snapshot = getSnapshot();
        for (const subscriber of subscribers) {
            subscriber(snapshot);
        }
        return snapshot;
    };

    return Object.freeze({
        source: 'client-v2-auth-session-state',
        pathClassification: 'client-v2-owned-auth-session-state',
        getCurrentUser() {
            return currentUser;
        },
        getCurrentUserId() {
            return currentUserId;
        },
        getAuthToken() {
            return authToken;
        },
        setSession(session) {
            if (!session || typeof session !== 'object' || Array.isArray(session)) {
                throw new Error('[ClientV2] auth session state requires a session object');
            }
            currentUser = normalizeAuthSessionUser(session.user);
            currentUserId = currentUser ? currentUser.id : null;
            authToken = normalizeAuthToken(session.token);
            signOutInFlight = false;
            return publishSnapshot();
        },
        setAuthContext(context) {
            if (!context || typeof context !== 'object' || Array.isArray(context)) {
                throw new Error('[ClientV2] auth session state requires an auth context object');
            }
            currentUserId = normalizeAuthUserId(context.userId, 'auth context userId');
            authToken = normalizeAuthToken(context.token);
            return publishSnapshot();
        },
        clearSession() {
            currentUser = null;
            currentUserId = null;
            authToken = null;
            signOutInFlight = false;
            return publishSnapshot();
        },
        isSignOutInFlight() {
            return signOutInFlight;
        },
        // flipped synchronously at the top of the logout command, before
        // the awaited server-side revoke, so welcome-dispatch continuations can
        // self-abort instead of fetching with a just-revoked token.
        markSignOutInFlight() {
            signOutInFlight = true;
            return publishSnapshot();
        },
        clearSignOutInFlight() {
            signOutInFlight = false;
            return publishSnapshot();
        },
        subscribe(subscriber) {
            if (typeof subscriber !== 'function') {
                throw new Error('[ClientV2] auth session state subscribe requires a function');
            }
            subscribers.add(subscriber);
            return () => {
                subscribers.delete(subscriber);
            };
        },
        getSnapshot
    });
}

function normalizeSelectedAudioOutputDeviceId(value) {
    if (value == null || value === 'default') {
        return '';
    }
    return String(value);
}

export function createSelectedAudioOutputState() {
    let deviceId = '';

    const getSnapshot = () => ({
        source: 'client-v2-selected-audio-output-state',
        pathClassification: 'client-v2-owned-selected-audio-output-state',
        deviceId
    });

    return Object.freeze({
        source: 'client-v2-selected-audio-output-state',
        pathClassification: 'client-v2-owned-selected-audio-output-state',
        getDeviceId() {
            return deviceId;
        },
        setDeviceId(nextDeviceId) {
            deviceId = normalizeSelectedAudioOutputDeviceId(nextDeviceId);
            return deviceId;
        },
        getSnapshot
    });
}

export function createCaptureRuntimeState() {
    let stream = null;
    let previewPaused = false;

    return Object.freeze({
        source: 'client-v2-capture-runtime-state',
        pathClassification: 'client-v2-owned-capture-runtime-state',
        getStream() {
            return stream;
        },
        setStream(nextStream) {
            stream = nextStream || null;
        },
        clearStream() {
            stream = null;
        },
        getPreviewPaused() {
            return previewPaused;
        },
        setPreviewPaused(paused) {
            previewPaused = paused === true;
        },
        getSnapshot() {
            return {
                source: 'client-v2-capture-runtime-state',
                pathClassification: 'client-v2-owned-capture-runtime-state',
                hasStream: Boolean(stream),
                previewPaused
            };
        }
    });
}

export function createRoomDirectoryState() {
    let roomsData = Object.freeze([]);
    let pendingTextRoomsToAutoJoin = null;
    let roomTypes = Object.freeze({});
    let revision = 0;
    let connectionGeneration = 0;
    let directoryRevision = null;
    let publicationSource = 'uninitialized';
    let removedRooms = Object.freeze([]);
    let classificationRefusedRooms = Object.freeze([]);

    const freezeClone = (value) => {
        if (!value || typeof value !== 'object') {
            return value;
        }
        for (const nested of Object.values(value)) {
            freezeClone(nested);
        }
        return Object.freeze(value);
    };

    const normalizeRooms = (rooms, fieldName) => {
        if (!Array.isArray(rooms)) {
            throw new Error(`[ClientV2] room directory state requires array ${fieldName}`);
        }
        return freezeClone(structuredClone(rooms));
    };

    const normalizeRoomId = (roomId) => {
        const normalized = (roomId ?? '');
        if (!normalized) {
            throw new Error('[ClientV2] room directory state requires a non-empty room id');
        }
        return normalized;
    };

    const normalizeAuthority = (authority) => {
        if (!authority || typeof authority !== 'object' || Array.isArray(authority)) {
            throw new Error('[ClientV2] room directory publication requires authority');
        }
        const source = String(authority.source ?? '').trim();
        const nextConnectionGeneration = Number(authority.connectionGeneration);
        const nextDirectoryRevision = authority.directoryRevision == null
            ? null
            : Number(authority.directoryRevision);
        if (!source) {
            throw new Error('[ClientV2] room directory publication requires source');
        }
        if (!Number.isSafeInteger(nextConnectionGeneration) || nextConnectionGeneration < 0) {
            throw new Error('[ClientV2] room directory publication requires a non-negative connection generation');
        }
        if (
            nextDirectoryRevision !== null
            && (!Number.isSafeInteger(nextDirectoryRevision) || nextDirectoryRevision < 1)
        ) {
            throw new Error('[ClientV2] room directory publication requires a positive directory revision');
        }
        return {
            source,
            connectionGeneration: nextConnectionGeneration,
            directoryRevision: nextDirectoryRevision
        };
    };

    const getSnapshot = () => Object.freeze({
        version: 1,
        source: 'client-v2-room-directory-state',
        pathClassification: 'client-v2-owned-room-directory-state',
        publicationSource,
        revision,
        connectionGeneration,
        directoryRevision,
        roomCount: roomsData.length,
        rooms: roomsData,
        classificationRefusedRooms,
        pendingTextRoomsToAutoJoin
    });

    const publishRooms = (rooms, authority) => {
        const normalizedAuthority = normalizeAuthority(authority);
        roomsData = normalizeRooms(rooms, 'roomsData');
        roomTypes = Object.freeze(Object.fromEntries(
            roomsData.map((room) => [
                normalizeRoomId(room?.roomId),
                String(room?.roomType ?? '').trim().toLowerCase()
            ])
        ));
        publicationSource = normalizedAuthority.source;
        connectionGeneration = normalizedAuthority.connectionGeneration;
        directoryRevision = normalizedAuthority.directoryRevision;
        revision += 1;
        return getSnapshot();
    };

    return Object.freeze({
        source: 'client-v2-room-directory-state',
        pathClassification: 'client-v2-owned-room-directory-state',
        getRoomsData() {
            return roomsData;
        },
        getRemovedRooms() {
            return removedRooms;
        },
        setRemovedRooms(rooms) {
            removedRooms = normalizeRooms(rooms, 'removedRooms');
        },
        getClassificationRefusedRooms() {
            return classificationRefusedRooms;
        },
        setClassificationRefusedRooms(rooms) {
            classificationRefusedRooms = normalizeRooms(rooms, 'classificationRefusedRooms');
        },
        setRoomsData(rooms, authority) {
            return publishRooms(rooms, authority);
        },
        reset(authority) {
            removedRooms = Object.freeze([]);
            classificationRefusedRooms = Object.freeze([]);
            pendingTextRoomsToAutoJoin = null;
            return publishRooms([], authority);
        },
        findRoomById(roomId) {
            const normalizedRoomId = normalizeRoomId(roomId);
            return roomsData.find((room) => (room?.roomId ?? '') === normalizedRoomId) ?? null;
        },
        getPendingTextRoomsToAutoJoin() {
            return pendingTextRoomsToAutoJoin;
        },
        setPendingTextRoomsToAutoJoin(rooms) {
            pendingTextRoomsToAutoJoin = normalizeRooms(rooms, 'pendingTextRoomsToAutoJoin');
            return pendingTextRoomsToAutoJoin;
        },
        clearPendingTextRoomsToAutoJoin() {
            pendingTextRoomsToAutoJoin = null;
        },
        getRoomType(roomId) {
            const normalizedRoomId = normalizeRoomId(roomId);
            return roomTypes[normalizedRoomId] ?? null;
        },
        getAllRoomTypes() {
            return roomTypes;
        },
        getSnapshot
    });
}

export function createScreenSharePolicyState() {
    let screenSharePolicy = null;
    let featureFlags = Object.freeze({});

    const normalizeFeatureFlags = (flags) => {
        if (!flags || typeof flags !== 'object' || Array.isArray(flags)) {
            throw new Error('[ClientV2] screen share policy state requires a feature flags object');
        }
        return Object.freeze({ ...flags });
    };

    const normalizeScreenSharePolicy = (policy) => {
        if (policy === null) {
            return null;
        }
        if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
            throw new Error('[ClientV2] screen share policy state requires a policy object or null');
        }
        return Object.freeze({ ...policy });
    };

    const setFeatureFlags = (flags) => {
        featureFlags = normalizeFeatureFlags(flags);
        return featureFlags;
    };

    const mergeFeatureFlags = (flags) => {
        featureFlags = Object.freeze({
            ...featureFlags,
            ...normalizeFeatureFlags(flags)
        });
        return featureFlags;
    };

    const setScreenSharePolicy = (policy) => {
        screenSharePolicy = normalizeScreenSharePolicy(policy);
        return screenSharePolicy;
    };

    const getSnapshot = () => ({
        source: 'client-v2-screen-share-policy-state',
        pathClassification: 'client-v2-owned-screen-share-policy-state',
        featureFlags,
        screenSharePolicy
    });

    return Object.freeze({
        source: 'client-v2-screen-share-policy-state',
        pathClassification: 'client-v2-owned-screen-share-policy-state',
        getFeatureFlags() {
            return featureFlags;
        },
        setFeatureFlags,
        mergeFeatureFlags,
        getScreenSharePolicy() {
            return screenSharePolicy;
        },
        setScreenSharePolicy,
        applyScreenSharePolicy(policy, flags) {
            setScreenSharePolicy(policy);
            mergeFeatureFlags(flags);
            return getSnapshot();
        },
        getSnapshot
    });
}

export function createCapabilityGateState() {
    let mobilePolicy = null;
    let deviceClass = 'unknown';
    let canPublishScreenShare = false;

    const getSnapshot = () => ({
        source: 'client-v2-capability-gate-state',
        pathClassification: 'client-v2-owned-capability-gate-state',
        mobilePolicy,
        deviceClass,
        canPublishScreenShare
    });

    return Object.freeze({
        source: 'client-v2-capability-gate-state',
        pathClassification: 'client-v2-owned-capability-gate-state',
        applyCapabilityGates({ mobilePolicy: nextMobilePolicy, deviceClass: nextDeviceClass, canPublishScreenShare: nextCanPublishScreenShare }) {
            mobilePolicy = nextMobilePolicy && typeof nextMobilePolicy === 'object'
                ? Object.freeze({ ...nextMobilePolicy })
                : null;
            deviceClass = typeof nextDeviceClass === 'string' && nextDeviceClass ? nextDeviceClass : 'unknown';
            canPublishScreenShare = Boolean(nextCanPublishScreenShare);
            return getSnapshot();
        },
        getSnapshot
    });
}

export function createScreenWatchPreferencesState() {
    let hiddenVideoDiagnosticsEnabled = false;
    let screenShareReceiveRenderingMode = 'video';
    let streamQualityPreferences = normalizeStreamQualityPreferences(null);

    const normalizeReceiveRenderingMode = (mode) => {
        if (mode !== 'video' && mode !== 'worker') {
            throw new Error('[ClientV2] screen watch preferences require receive rendering mode "video" or "worker"');
        }
        return mode;
    };

    const normalizeBoolean = (value, fieldName) => {
        if (typeof value !== 'boolean') {
            throw new Error(`[ClientV2] screen watch preferences require boolean ${fieldName}`);
        }
        return value;
    };

    const getSnapshot = () => ({
        source: 'client-v2-screen-watch-preferences-state',
        pathClassification: 'client-v2-owned-screen-watch-preferences-state',
        hiddenVideoDiagnosticsEnabled,
        screenShareReceiveRenderingMode,
        workerRenderingEnabled: screenShareReceiveRenderingMode === 'worker',
        screenShareReceiveQuality: streamQualityPreferences.screenWatchReceive.quality,
        screenShareReceiveFps: streamQualityPreferences.screenWatchReceive.fps,
        defaultRequestedVideoLayers: getScreenWatchPreferredLayers(streamQualityPreferences)
    });

    return Object.freeze({
        source: 'client-v2-screen-watch-preferences-state',
        pathClassification: 'client-v2-owned-screen-watch-preferences-state',
        isHiddenVideoDiagnosticsEnabled() {
            return hiddenVideoDiagnosticsEnabled;
        },
        setHiddenVideoDiagnosticsEnabled(enabled) {
            hiddenVideoDiagnosticsEnabled = normalizeBoolean(enabled, 'hiddenVideoDiagnosticsEnabled');
            return hiddenVideoDiagnosticsEnabled;
        },
        getScreenShareReceiveRenderingMode() {
            return screenShareReceiveRenderingMode;
        },
        setScreenShareReceiveRenderingMode(mode) {
            screenShareReceiveRenderingMode = normalizeReceiveRenderingMode(mode);
            return screenShareReceiveRenderingMode;
        },
        isScreenShareWorkerRenderingEnabled() {
            return screenShareReceiveRenderingMode === 'worker';
        },
        getStreamQualityPreferences() {
            return streamQualityPreferences;
        },
        setStreamQualityPreferences(preferences) {
            streamQualityPreferences = normalizeStreamQualityPreferences(preferences);
            return streamQualityPreferences;
        },
        getScreenShareReceiveQuality() {
            return streamQualityPreferences.screenWatchReceive.quality;
        },
        setScreenShareReceiveQuality(quality) {
            streamQualityPreferences = normalizeStreamQualityPreferences({
                ...streamQualityPreferences,
                screenWatchReceive: {
                    ...streamQualityPreferences.screenWatchReceive,
                    quality
                }
            });
            return streamQualityPreferences.screenWatchReceive.quality;
        },
        getScreenShareReceiveFps() {
            return streamQualityPreferences.screenWatchReceive.fps;
        },
        setScreenShareReceiveFps(fps) {
            streamQualityPreferences = normalizeStreamQualityPreferences({
                ...streamQualityPreferences,
                screenWatchReceive: {
                    ...streamQualityPreferences.screenWatchReceive,
                    fps
                }
            });
            return streamQualityPreferences.screenWatchReceive.fps;
        },
        getDefaultRequestedVideoLayers() {
            return getScreenWatchPreferredLayers(streamQualityPreferences);
        },
        getSnapshot
    });
}

export function validateLogOutputConfigState(logOutputConfigState) {
    if (
        !logOutputConfigState
        || logOutputConfigState.source !== 'client-v2-log-output-config-state'
        || typeof logOutputConfigState.getOutputConfig !== 'function'
        || typeof logOutputConfigState.setOutputConfig !== 'function'
        || typeof logOutputConfigState.getSnapshot !== 'function'
    ) {
        throw new Error('[ClientV2] App kernel requires Client V2 log output config state');
    }
}

export function validateSelectedAudioOutputState(selectedAudioOutputState) {
    if (
        !selectedAudioOutputState
        || selectedAudioOutputState.source !== 'client-v2-selected-audio-output-state'
        || typeof selectedAudioOutputState.getDeviceId !== 'function'
        || typeof selectedAudioOutputState.setDeviceId !== 'function'
        || typeof selectedAudioOutputState.getSnapshot !== 'function'
    ) {
        throw new Error('[ClientV2] App kernel requires Client V2 selected audio output state');
    }
}

export function validateAuthSessionState(authSessionState) {
    if (
        !authSessionState
        || authSessionState.source !== 'client-v2-auth-session-state'
        || typeof authSessionState.getCurrentUser !== 'function'
        || typeof authSessionState.getCurrentUserId !== 'function'
        || typeof authSessionState.getAuthToken !== 'function'
        || typeof authSessionState.setSession !== 'function'
        || typeof authSessionState.setAuthContext !== 'function'
        || typeof authSessionState.clearSession !== 'function'
        || typeof authSessionState.isSignOutInFlight !== 'function'
        || typeof authSessionState.markSignOutInFlight !== 'function'
        || typeof authSessionState.clearSignOutInFlight !== 'function'
        || typeof authSessionState.subscribe !== 'function'
        || typeof authSessionState.getSnapshot !== 'function'
    ) {
        throw new Error('[ClientV2] App kernel requires Client V2 auth session state');
    }
}

export function validateRoomDirectoryState(roomDirectoryState) {
    if (
        !roomDirectoryState
        || roomDirectoryState.source !== 'client-v2-room-directory-state'
        || typeof roomDirectoryState.getRoomsData !== 'function'
        || typeof roomDirectoryState.setRoomsData !== 'function'
        || typeof roomDirectoryState.reset !== 'function'
        || typeof roomDirectoryState.findRoomById !== 'function'
        || typeof roomDirectoryState.getPendingTextRoomsToAutoJoin !== 'function'
        || typeof roomDirectoryState.setPendingTextRoomsToAutoJoin !== 'function'
        || typeof roomDirectoryState.clearPendingTextRoomsToAutoJoin !== 'function'
        || typeof roomDirectoryState.getRoomType !== 'function'
        || typeof roomDirectoryState.getAllRoomTypes !== 'function'
        || typeof roomDirectoryState.getSnapshot !== 'function'
    ) {
        throw new Error('[ClientV2] App kernel requires Client V2 room directory state');
    }
}

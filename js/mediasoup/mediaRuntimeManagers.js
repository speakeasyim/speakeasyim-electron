let multiRoomManager = null;
let serverMediaStatsOwner = null;
let screenWatchRenderer = null;
let screenWatchManager = null;
let realtimeSession = null;
let activeVoiceSession = null;
let remoteStreamElementFactory = null;

function requireManager(manager, label, requiredMethods) {
    if (!manager || typeof manager !== 'object') {
        throw new Error(`[MediaRuntimeManagers] ${label} is required`);
    }
    for (const methodName of requiredMethods) {
        if (typeof manager[methodName] !== 'function') {
            throw new Error(`[MediaRuntimeManagers] ${label}.${methodName} is required`);
        }
    }
}

export function attachMultiRoomManager(manager) {
    requireManager(manager, 'MultiRoomManager', [
        'setActiveVoiceSession',
        'setActiveVoiceRoom',
        'getWatchedProducerState',
        'getActiveWatchTargets',
        'destroy'
    ]);
    multiRoomManager = manager;
    return multiRoomManager;
}

export function detachMultiRoomManager(expectedManager) {
    if (multiRoomManager === expectedManager) {
        multiRoomManager = null;
    }
}

export function getMultiRoomManager() {
    return multiRoomManager;
}

export function attachServerMediaStatsOwner(owner) {
    requireManager(owner, 'ServerMediaStatsOwner', [
        'setActiveVoiceSession',
        'ensureServerMediaStatsSubscription',
        'getLatestServerMediaSnapshot',
        'getDiagnostics',
        'destroy'
    ]);
    serverMediaStatsOwner = owner;
    return serverMediaStatsOwner;
}

export function detachServerMediaStatsOwner(expectedOwner) {
    if (serverMediaStatsOwner === expectedOwner) {
        serverMediaStatsOwner = null;
    }
}

export function getServerMediaStatsOwner() {
    return serverMediaStatsOwner;
}

export function attachScreenWatchRenderer(renderer) {
    requireManager(renderer, 'ScreenWatchRenderer', [
        'attach',
        'updateTracks',
        'beginTeardown',
        'cleanup',
        'setVisualState',
        'getAllMediaElements',
        'getAudioElement',
        'getVideoElement',
        'isWorkerActive',
        'getRenderStats',
        'getPresentationState',
        'readPresentationAggregate',
        'waitForPresentationMode',
        'reattach',
        'updateAudioOutputDevice'
    ]);
    screenWatchRenderer = renderer;
    return screenWatchRenderer;
}

export function detachScreenWatchRenderer(expectedRenderer) {
    if (screenWatchRenderer === expectedRenderer) {
        screenWatchRenderer = null;
    }
}

export function getScreenWatchRenderer() {
    return screenWatchRenderer;
}

export function attachScreenWatchManager(manager) {
    requireManager(manager, 'ScreenWatchManager', [
        'watchScreenShare',
        'stopWatchingScreenShare',
        'stopAllWatchingScreenShares',
        'restartWatch',
        'restartActiveWatchesForRenderingMode',
        'isWatching',
        'getMultiRoomManager',
        'getLifecycleSnapshot',
        'subscribeLifecycle'
    ]);
    screenWatchManager = manager;
    return screenWatchManager;
}

export function detachScreenWatchManager(expectedManager) {
    if (screenWatchManager === expectedManager) {
        screenWatchManager = null;
    }
}

export function getScreenWatchManager() {
    return screenWatchManager;
}

export function attachRealtimeSession(session) {
    requireManager(session, 'RealtimeSession', [
        'switchVoiceRoom',
        'clearActiveVoiceSession',
        'getActiveVoiceSession',
        'getLifecycleSnapshot',
        'subscribeLifecycle'
    ]);
    realtimeSession = session;
    return realtimeSession;
}

export function detachRealtimeSession(expectedSession) {
    if (realtimeSession === expectedSession) {
        realtimeSession = null;
    }
}

export function getRealtimeSession() {
    return realtimeSession;
}

export function setActiveVoiceSession(session, expectedRealtimeSession) {
    if (session !== null && (!session || typeof session !== 'object')) {
        throw new Error('[MediaRuntimeManagers] Active VoiceSession must be an object or null');
    }
    if (realtimeSession === expectedRealtimeSession) {
        activeVoiceSession = session;
    }
    return session;
}

export function detachActiveVoiceSession(expectedSession) {
    if (activeVoiceSession === expectedSession) {
        activeVoiceSession = null;
    }
}

export function getActiveVoiceSession() {
    return activeVoiceSession;
}

export function attachRemoteStreamElementFactory(createRemoteStreamElement) {
    if (typeof createRemoteStreamElement !== 'function') {
        throw new Error('[MediaRuntimeManagers] Remote stream element factory is required');
    }
    remoteStreamElementFactory = createRemoteStreamElement;
    return remoteStreamElementFactory;
}

export function detachRemoteStreamElementFactory(expectedFactory) {
    if (remoteStreamElementFactory === expectedFactory) {
        remoteStreamElementFactory = null;
    }
}

export function createRemoteStreamElement(label, producerId) {
    if (typeof remoteStreamElementFactory !== 'function') {
        throw new Error('[MediaRuntimeManagers] Remote stream element factory has not been attached');
    }
    return remoteStreamElementFactory(label, producerId);
}

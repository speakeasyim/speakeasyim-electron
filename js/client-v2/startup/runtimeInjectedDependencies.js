const CLIENT_V2_SERVER_PROFILE_STORE_SOURCE = 'client-v2-server-profile-store';

export function normalizeClientV2ClientId(clientId) {
    const normalizedClientId = typeof clientId === 'string' ? clientId : '';
    if (!normalizedClientId) {
        throw new Error('[ClientV2RuntimeManagers] Client V2-owned clientId dependency is required');
    }
    return normalizedClientId;
}

export function validateClientV2ChatUI(chatUI) {
    if (!chatUI || typeof chatUI !== 'object') {
        throw new Error('[ClientV2RuntimeManagers] Client V2 chatUI dependency is required');
    }
    return chatUI;
}

export function validateClientV2AppLogger(appLogger) {
    if (!appLogger || typeof appLogger !== 'object') {
        throw new Error('[ClientV2RuntimeManagers] Client V2 appLogger dependency is required');
    }
    if (!appLogger.client || typeof appLogger.client.error !== 'function') {
        throw new Error('[ClientV2RuntimeManagers] Client V2 appLogger dependency is missing client logger methods');
    }
    if (typeof appLogger.configure !== 'function') {
        throw new Error('[ClientV2RuntimeManagers] Client V2 appLogger dependency is missing configure');
    }
    if (typeof appLogger.announceOutputConfig !== 'function') {
        throw new Error('[ClientV2RuntimeManagers] Client V2 appLogger dependency is missing announceOutputConfig');
    }
    return appLogger;
}

export function validateClientV2ElectronBridge(electronBridge) {
    if (!electronBridge || typeof electronBridge !== 'object') {
        throw new Error('[ClientV2RuntimeManagers] Client V2 electronBridge dependency is required');
    }
    if (typeof electronBridge.getAllPreferences !== 'function') {
        throw new Error('[ClientV2RuntimeManagers] Client V2 electronBridge dependency is missing getAllPreferences');
    }
    return electronBridge;
}

export function validateClientV2BrowserRuntime(browserRuntime) {
    if (!browserRuntime || typeof browserRuntime !== 'object') {
        throw new Error('[ClientV2RuntimeManagers] Client V2 browserRuntime dependency is required');
    }
    if (browserRuntime.source !== 'client-v2-browser-runtime') {
        throw new Error('[ClientV2RuntimeManagers] browserRuntime dependency is not Client V2 owned');
    }
    const requiredFunctions = [
        'getWebSocketClass',
        'createWebSocket',
        'getNavigatorInfo',
        'getLocation',
        'fetch',
        'addEventListener',
        'removeEventListener',
        'dispatchEvent',
        'openWindow',
        'getSelection',
        'getViewportSize',
        'getRuntimeProperty',
        'setRuntimeProperty',
        'deleteRuntimeProperty',
        'isDocumentFocused',
        'showAlert',
        'showModalAlert',
        'getLocalStorageItem',
        'removeLocalStorageItem',
        'getIndexedDB',
        'getLockManager',
        'getElementById',
        'querySelector',
        'getWorkerClass',
        'getMediaStreamTrackProcessorClass',
        'getHTMLCanvasElementClass',
        'getOffscreenCanvasClass',
        'setLocalStorageItem',
        'createCustomEvent',
        'requestIdleCallback',
        'cancelIdleCallback',
        'requestAnimationFrame',
        'cancelAnimationFrame',
        'scheduleTimeout',
        'clearScheduledTimeout',
        'readMonotonicTimeMs'
    ];
    for (const functionName of requiredFunctions) {
        if (typeof browserRuntime[functionName] !== 'function') {
            throw new Error(`[ClientV2RuntimeManagers] Client V2 browserRuntime dependency is missing ${functionName}`);
        }
    }
    return browserRuntime;
}

export function validateClientV2ServerListStore(serverListStore) {
    if (!serverListStore || typeof serverListStore !== 'object') {
        throw new Error('[ClientV2RuntimeManagers] Client V2 serverListStore dependency is required');
    }
    if (serverListStore.source !== CLIENT_V2_SERVER_PROFILE_STORE_SOURCE) {
        throw new Error('[ClientV2RuntimeManagers] serverListStore dependency is not Client V2 owned');
    }
    const requiredMethods = [
        'load',
        'getServers',
        'getServer',
        'getActiveServer',
        'getPendingRemovalProfileId',
        'getPendingServerRemoval',
        'getUsableServer',
        'addServer',
        'beginServerRemoval',
        'finishServerRemoval',
        'recordE2eeScope',
        'setActiveServer',
        'updateServer'
    ];
    for (const methodName of requiredMethods) {
        if (typeof serverListStore[methodName] !== 'function') {
            throw new Error(
                `[ClientV2RuntimeManagers] Client V2 serverListStore dependency is missing ${methodName}()`
            );
        }
    }
    return serverListStore;
}

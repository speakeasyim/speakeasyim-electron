import {
    createProfileAuthScope,
    createProfileServerUrl,
    requireCanonicalServerProfile
} from '../shared/sessionProfileContract.js';

function requireDependency(value, dependencyName) {
    if (!value) {
        throw new Error(`[ClientV2] createSessionSocketOwner requires ${dependencyName}`);
    }
    return value;
}

function requireFunction(target, functionName, ownerName) {
    if (typeof target?.[functionName] !== 'function') {
        throw new Error(`[ClientV2] ${ownerName} requires ${functionName}()`);
    }
    return target[functionName];
}

function normalizeString(value) {
    return (value ?? '');
}

function requireResourcePath(path) {
    const resourcePath = normalizeString(path);
    if (!resourcePath || !resourcePath.startsWith('/')) {
        throw new Error('[ClientV2] Session socket owner REST URL resolution requires an absolute resource path');
    }
    return resourcePath;
}

export function createSessionSocketOwner(options = {}) {
    requireDependency(options.reusedStores, 'reusedStores');
    requireDependency(options.connectionOperations, 'connectionOperations');
    requireDependency(options.serverSidebarOperations, 'serverSidebarOperations');
    requireFunction(options, 'syncServerProfiles', 'createSessionSocketOwner options');

    const reusedStores = options.reusedStores;
    const connectionOperations = options.connectionOperations;
    const serverSidebarOperations = options.serverSidebarOperations;
    const syncServerProfiles = options.syncServerProfiles;

    requireFunction(connectionOperations, 'getSocket', 'session socket owner connectionOperations');
    requireFunction(connectionOperations, 'getClientId', 'session socket owner connectionOperations');
    requireFunction(connectionOperations, 'isConnectedOrConnecting', 'session socket owner connectionOperations');
    requireFunction(connectionOperations, 'clearManualDisconnectFlag', 'session socket owner connectionOperations');
    requireFunction(connectionOperations, 'connect', 'session socket owner connectionOperations');
    requireFunction(connectionOperations, 'disconnect', 'session socket owner connectionOperations');
    requireFunction(serverSidebarOperations, 'onLoginSuccess', 'session socket owner serverSidebarOperations');

    function getActiveServerProfile() {
        return requireCanonicalServerProfile(
            reusedStores.serverProfiles?.raw?.getActiveServer?.(),
            'active server profile'
        );
    }

    function createAuthScope(profile = getActiveServerProfile()) {
        return createProfileAuthScope(profile, 'active server profile');
    }

    function createServerUrl(profile = getActiveServerProfile()) {
        return createProfileServerUrl(profile, 'active server profile');
    }

    function resolveServerUrl(resourcePath) {
        return `${createServerUrl()}${requireResourcePath(resourcePath)}`;
    }

    async function recordLoginSuccess({ email, rememberMe }) {
        const serverListStore = requireDependency(
            reusedStores.serverProfiles?.raw,
            'server list store dependency'
        );
        const activeServer = requireDependency(
            serverListStore.getActiveServer?.(),
            'active server profile'
        );
        if (!activeServer.id) {
            throw new Error('[ClientV2] Cannot record login success without active server id');
        }

        const updatedProfile = await requireFunction(
            serverListStore,
            'updateServer',
            'session socket owner server list store'
        ).call(serverListStore, activeServer.id, {
            storedEmail: rememberMe === true ? normalizeString(email) : ''
        });
        if (!updatedProfile) {
            throw new Error('[ClientV2] Active server profile disappeared while recording login success');
        }
        syncServerProfiles();
        serverSidebarOperations.onLoginSuccess();
        clearManualDisconnectFlag();
    }

    function getSocket() {
        return connectionOperations.getSocket() ?? null;
    }

    function getClientId() {
        return normalizeString(connectionOperations.getClientId());
    }

    function isConnectedOrConnecting() {
        return connectionOperations.isConnectedOrConnecting() === true;
    }

    function clearManualDisconnectFlag() {
        connectionOperations.clearManualDisconnectFlag();
    }

    async function connect({ autoSwitchToChat = false } = {}) {
        return await connectionOperations.connect({ autoSwitchToChat: autoSwitchToChat === true });
    }

    function disconnect({ manual = false } = {}) {
        return connectionOperations.disconnect({ manual: manual === true });
    }

    return Object.freeze({
        source: 'client-v2-session-socket-owner',
        recordLoginSuccess,
        getSocket,
        getClientId,
        isConnectedOrConnecting,
        clearManualDisconnectFlag,
        connect,
        disconnect,
        createAuthScope,
        createServerUrl,
        resolveServerUrl
    });
}

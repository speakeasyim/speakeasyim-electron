import { AuthSessionPresentationOwner } from '../../auth/AuthSessionPresentationOwner.js';
import { AuthProfileOwner } from '../../auth/AuthProfileOwner.js';
import { SocialProviderLoginOwner } from '../../auth/SocialProviderLoginOwner.js';
import { TwoFactorUiOwner } from '../../auth/TwoFactorUiOwner.js';
import { ConnectionManager } from '../../connection/ConnectionManager.js';

function requireDependency(value, dependencyName) {
    if (!value) {
        throw new Error(`[ClientV2] Session runtime owner requires ${dependencyName}`);
    }
    return value;
}

function requireFunction(target, functionName, ownerName) {
    if (typeof target?.[functionName] !== 'function') {
        throw new Error(`[ClientV2] ${ownerName} requires ${functionName}()`);
    }
    return target[functionName];
}

function requireEngine(engine, engineName) {
    if (!engine) {
        throw new Error(`[ClientV2] Session runtime owner requires ${engineName}`);
    }
    return engine;
}

function resolveConnectionSocket(connectionSocketEngine) {
    return connectionSocketEngine?.socket || null;
}

export function createSessionRuntimeOwner() {
    if (typeof AuthSessionPresentationOwner !== 'function') {
        throw new Error('[ClientV2] Session runtime owner requires AuthSessionPresentationOwner export');
    }
    if (typeof SocialProviderLoginOwner !== 'function') {
        throw new Error('[ClientV2] Session runtime owner requires SocialProviderLoginOwner export');
    }
    if (typeof AuthProfileOwner !== 'function') {
        throw new Error('[ClientV2] Session runtime owner requires AuthProfileOwner export');
    }
    if (typeof TwoFactorUiOwner !== 'function') {
        throw new Error('[ClientV2] Session runtime owner requires TwoFactorUiOwner export');
    }
    if (typeof ConnectionManager !== 'function') {
        throw new Error('[ClientV2] Session runtime owner requires ConnectionManager export');
    }

    function createConnectionAuthOperations({ authSessionState, refreshAuthSession } = {}) {
        requireDependency(authSessionState, 'authSessionState');
        requireFunction(authSessionState, 'getCurrentUser', 'connection auth authSessionState');
        requireFunction(authSessionState, 'getAuthToken', 'connection auth authSessionState');
        requireFunction({ refreshAuthSession }, 'refreshAuthSession', 'connection auth operations');

        return Object.freeze({
            getCurrentUser: () => authSessionState.getCurrentUser(),
            getAuthToken: () => authSessionState.getAuthToken(),
            refreshAuthSession: async () => refreshAuthSession()
        });
    }

    function createSessionSocketConnectionOperations({
        getConnectionSocketEngine,
        getClientId
    } = {}) {
        requireFunction({ getConnectionSocketEngine }, 'getConnectionSocketEngine', 'session socket connection operations');
        requireFunction({ getClientId }, 'getClientId', 'session socket connection operations');
        function getConnectionSocketEngineInstance() {
            return requireEngine(getConnectionSocketEngine(), 'connectionSocketEngine');
        }

        return Object.freeze({
            getSocket: () => resolveConnectionSocket(getConnectionSocketEngine()),
            getClientId: () => getClientId(),


            updateClientId: (clientId) => {
                const engine = getConnectionSocketEngineInstance();
                requireFunction(engine, 'updateClientId', 'connectionSocketEngine').call(engine, clientId);
            },

            isConnectedOrConnecting: () => {
                const engine = getConnectionSocketEngineInstance();
                return requireFunction(engine, 'isConnectedOrConnecting', 'connectionSocketEngine').call(engine) === true;
            },

            clearManualDisconnectFlag: () => {
                const engine = getConnectionSocketEngineInstance();
                requireFunction(engine, 'clearManualDisconnectFlag', 'connectionSocketEngine').call(engine);
            },

            resetReconnectBackoff: () => {
                const engine = getConnectionSocketEngineInstance();
                requireFunction(engine, 'resetReconnectBackoff', 'connectionSocketEngine').call(engine);
            },

            rearmReconnect: () => {
                const engine = getConnectionSocketEngineInstance();
                return requireFunction(engine, 'rearmReconnect', 'connectionSocketEngine').call(engine);
            },

            holdForSystemSuspend: () => {
                const engine = getConnectionSocketEngineInstance();
                return requireFunction(engine, 'holdForSystemSuspend', 'connectionSocketEngine').call(engine);
            },

            connect: async ({ autoSwitchToChat = false } = {}) => {
                const engine = getConnectionSocketEngineInstance();
                return await requireFunction(engine, 'connect', 'connectionSocketEngine')
                    .call(engine, { autoSwitchToChat: autoSwitchToChat === true });
            },

            reconnect: async ({ autoSwitchToChat = false } = {}) => {
                const engine = getConnectionSocketEngineInstance();
                requireFunction(engine, 'clearManualDisconnectFlag', 'connectionSocketEngine').call(engine);
                requireFunction(engine, 'resetReconnectBackoff', 'connectionSocketEngine').call(engine);
                return await requireFunction(engine, 'connect', 'connectionSocketEngine')
                    .call(engine, { autoSwitchToChat: autoSwitchToChat === true });
            },

            disconnect: ({ manual = false } = {}) => {
                const engine = getConnectionSocketEngineInstance();
                return requireFunction(engine, 'disconnect', 'connectionSocketEngine').call(engine, { manual: manual === true });
            }
        });
    }

    return Object.freeze({
        source: 'client-v2-session-runtime-owner',
        AuthSessionPresentationOwner,
        SocialProviderLoginOwner,
        AuthProfileOwner,
        TwoFactorUiOwner,
        ConnectionSocketEngine: ConnectionManager,
        createConnectionAuthOperations,
        createSessionSocketConnectionOperations
    });
}

import {
    requireRuntimeManager,
    requireRuntimeManagerFunction,
    validateRuntimeWebSocketStates
} from './runtimeDependencyOwners.js';

const REQUIRED_RUNTIME_SESSION_SYNC_DEPS = Object.freeze([
    'getSessionRuntimeOwner',
    'getConnectionSocketEngine',
    'getClientId',
    'getAuthSessionPresentationOwner',
    'getAuthSessionState',
    'getRestorePersistedSessionCommand',
    'getServerSidebarManager',
    'getServerListStoreOrNull',
    'getBrowserRuntimeOrNull',
    'addGlobalEventListener',
    'createProfileServerUrl',
]);

function validateRuntimeSessionSyncDeps(deps) {
    if (!deps || typeof deps !== 'object') {
        throw new Error('[RuntimeSessionSync] dependency object is required');
    }
    for (const name of REQUIRED_RUNTIME_SESSION_SYNC_DEPS) {
        if (typeof deps[name] !== 'function') {
            throw new Error(`[RuntimeSessionSync] required dependency ${name} must be a function`);
        }
    }
    return deps;
}

function createStaleAuthScopeError(context) {
    const error = new Error(`[RuntimeSessionSync] ${context} belongs to a stale connection auth scope`);
    error.code = 'AUTH_SESSION_SCOPE_STALE';
    return error;
}

function assertMatchingAuthScope(connectionScope, sessionCommitLease, context) {
    if (
        !connectionScope
        || typeof connectionScope !== 'object'
        || !sessionCommitLease
        || typeof sessionCommitLease !== 'object'
        || connectionScope.serverProfileId !== sessionCommitLease.authScope?.serverProfileId
        || connectionScope.serverUrl !== sessionCommitLease.authScope?.serverUrl
    ) {
        throw createStaleAuthScopeError(context);
    }
}

export class RuntimeSessionSync {
    constructor(deps) {
        this._deps = validateRuntimeSessionSyncDeps(deps);
        this._addGlobalEventListener = deps.addGlobalEventListener;
        this._getAuthSessionState = () => {
            const authSessionState = deps.getAuthSessionState();
            if (!authSessionState) {
                throw new Error('[ClientV2RuntimeManagers] Client V2 authSessionState dependency is not attached');
            }
            return authSessionState;
        };
        this._voiceSessionRuntimeSyncEmit = null;
        this._voiceSessionRuntimeSyncListenerAttached = false;
        this._authSessionStateUnsubscribe = null;
        this._sessionRuntimeSyncEmit = null;
        this._inFlightRefreshLeases = new Set();
        this._destroyed = false;
    }


    getConnectionAuthOperations() {
        const authSessionState = this._getAuthSessionState();
        const sessionRuntimeOwner = this._deps.getSessionRuntimeOwner();

        const getPresentationOwner = () => requireRuntimeManager(
            this._deps.getAuthSessionPresentationOwner(),
            'authSessionPresentationOwner'
        );
        const assertConnectionAuthScope = (connectionScope) => {
            if (this._destroyed) {
                throw createStaleAuthScopeError('destroyed runtime');
            }
            const presentationOwner = getPresentationOwner();
            requireRuntimeManagerFunction(
                presentationOwner,
                'authSessionPresentationOwner',
                'assertSessionCommitLease'
            ).call(presentationOwner, connectionScope?.sessionCommitLease);
            assertMatchingAuthScope(
                connectionScope,
                connectionScope?.sessionCommitLease,
                'connection attempt'
            );
            return connectionScope;
        };
        const releaseConnectionAuthScope = (connectionScope) => {
            const presentationOwner = this._deps.getAuthSessionPresentationOwner();
            if (!presentationOwner || typeof presentationOwner.revokeSessionCommitLease !== 'function') {
                return;
            }
            presentationOwner.revokeSessionCommitLease(connectionScope?.sessionCommitLease);
        };
        const captureConnectionAuthScope = ({ serverProfileId, serverUrl } = {}) => {
            if (this._destroyed) {
                throw createStaleAuthScopeError('destroyed runtime');
            }
            const presentationOwner = getPresentationOwner();
            const sessionCommitLease = requireRuntimeManagerFunction(
                presentationOwner,
                'authSessionPresentationOwner',
                'createSessionCommitLease'
            ).call(presentationOwner);
            try {
                assertMatchingAuthScope(
                    { serverProfileId, serverUrl },
                    sessionCommitLease,
                    'connection attempt capture'
                );
                requireRuntimeManagerFunction(
                    presentationOwner,
                    'authSessionPresentationOwner',
                    'assertSessionCommitLease'
                ).call(presentationOwner, sessionCommitLease);
                const currentUser = authSessionState.getCurrentUser();
                const authToken = authSessionState.getAuthToken();
                return Object.freeze({
                    source: 'client-v2-connection-auth-scope',
                    serverProfileId,
                    serverUrl,
                    authenticatedUserId: typeof currentUser?.id === 'string'
                        ? currentUser.id
                        : null,
                    hasAuthenticatedUser: Boolean(currentUser),
                    authToken: typeof authToken === 'string' && authToken ? authToken : null,
                    sessionCommitLease
                });
            } catch (error) {
                requireRuntimeManagerFunction(
                    presentationOwner,
                    'authSessionPresentationOwner',
                    'revokeSessionCommitLease'
                ).call(presentationOwner, sessionCommitLease);
                throw error;
            }
        };
        const refreshAuthSession = async (connectionScope) => {
            assertConnectionAuthScope(connectionScope);
            const presentationOwner = getPresentationOwner();
            const refreshLease = requireRuntimeManagerFunction(
                presentationOwner,
                'authSessionPresentationOwner',
                'createSessionCommitLease'
            ).call(presentationOwner);
            assertMatchingAuthScope(connectionScope, refreshLease, '4401 refresh capture');
            this._inFlightRefreshLeases.add(refreshLease);
            try {
                const restorePersistedSession = this._deps.getRestorePersistedSessionCommand();
                const restored = await restorePersistedSession({
                    autoConnect: false,
                    sessionCommitLease: refreshLease
                });
                if (this._destroyed || !this._inFlightRefreshLeases.has(refreshLease)) {
                    throw createStaleAuthScopeError('4401 refresh completion');
                }
                if (restored.outcome === 'superseded') throw createStaleAuthScopeError('4401 refresh completion');
                if (restored.outcome === 'login-required') {
                    if (!presentationOwner.isActiveAuthScope(connectionScope)) throw createStaleAuthScopeError('4401 refresh completion');
                    assertMatchingAuthScope(connectionScope, refreshLease, '4401 refresh completion');
                    return 'login-required';
                }
                if (!['restored', 'server-unavailable'].includes(restored.outcome)) throw new Error('[ClientV2] refreshAuthSession received an unknown restore outcome');
                assertConnectionAuthScope(connectionScope);
                requireRuntimeManagerFunction(presentationOwner, 'authSessionPresentationOwner', 'assertSessionCommitLease').call(presentationOwner, refreshLease);
                assertMatchingAuthScope(connectionScope, refreshLease, '4401 refresh completion');
                return restored.outcome;
            } finally {
                this._inFlightRefreshLeases.delete(refreshLease);
                requireRuntimeManagerFunction(
                    presentationOwner,
                    'authSessionPresentationOwner',
                    'revokeSessionCommitLease'
                ).call(presentationOwner, refreshLease);
            }
        };

        const baseOperations = sessionRuntimeOwner.createConnectionAuthOperations({
            authSessionState,
            refreshAuthSession
        });
        return Object.freeze({
            getCurrentUser: baseOperations.getCurrentUser,
            getAuthToken: baseOperations.getAuthToken,
            captureConnectionAuthScope,
            assertConnectionAuthScope,
            releaseConnectionAuthScope,
              refreshAuthSession
        });
    }



    getSessionSocketConnectionOperations() {
        return this._deps.getSessionRuntimeOwner().createSessionSocketConnectionOperations({
            getConnectionSocketEngine: () => this._deps.getConnectionSocketEngine(),
            getClientId: () => this._deps.getClientId()
        });
    }

    getSessionSocketServerSidebarOperations() {
        return Object.freeze({
            onLoginSuccess: () => {
                const serverSidebarManager = requireRuntimeManager(
                    this._deps.getServerSidebarManager(),
                    'serverSidebarManager'
                );
                requireRuntimeManagerFunction(serverSidebarManager, 'serverSidebarManager', 'onLoginSuccess')
                    .call(serverSidebarManager);
            }
        });
    }

    getSessionRuntimeSnapshot(options = {}) {
        const webSocketStates = options.webSocketStates;
        validateRuntimeWebSocketStates(webSocketStates);
        const lastWelcomeAt = Number(options.lastWelcomeAt || 0) || null;
        const lastRoomsLoadedAt = Number(options.lastRoomsLoadedAt || 0) || null;
        const connectionManager = this._deps.getConnectionSocketEngine();
        const connectionSnapshot = connectionManager
            ? requireRuntimeManagerFunction(connectionManager, 'connectionSocketEngine', 'getRuntimeSnapshot')
                .call(connectionManager, { webSocketStates, lastWelcomeAt, lastRoomsLoadedAt })
            : Object.freeze({
                available: false,
                connectionStatus: 'unavailable',
                socketReadyState: null
            });

        const activeServer = this._deps.getServerListStoreOrNull()?.getActiveServer?.() || null;
        const currentUser = this._deps.getAuthSessionState()?.getCurrentUser?.() || null;
        return Object.freeze({
            source: 'client-v2-session-runtime-snapshot',
            authSessionOwnerAvailable: Boolean(this._deps.getAuthSessionPresentationOwner()),
            connectionSocketOwnerAvailable: connectionSnapshot.available === true,
            connectionStatus: connectionSnapshot.connectionStatus,
            currentUser,
            serverUrl: activeServer
                ? this._deps.createProfileServerUrl(activeServer, 'runtime active server profile')
                : null,
            socketReadyState: connectionSnapshot.socketReadyState
        });
    }

    attachSessionRuntimeObservers(options = {}) {
        const wrapManagerMethod = options.wrapManagerMethod;
        const emit = options.emit;
        const onDisconnect = options.onDisconnect;
        const authSessionState = options.authSessionState;
        if (
            !authSessionState
            || authSessionState.source !== 'client-v2-auth-session-state'
            || typeof authSessionState.subscribe !== 'function'
        ) {
            throw new Error('[ClientV2RuntimeManagers] Session runtime observers require Client V2 authSessionState');
        }
        if (typeof wrapManagerMethod !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Session runtime observers require wrapManagerMethod');
        }
        if (typeof emit !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Session runtime observers require emit');
        }
        if (typeof onDisconnect !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Session runtime observers require onDisconnect');
        }
        this._sessionRuntimeSyncEmit = emit;
        if (!this._authSessionStateUnsubscribe) {
            this._authSessionStateUnsubscribe = authSessionState.subscribe(() => {
                this._sessionRuntimeSyncEmit?.();
            });
        }

        this._voiceSessionRuntimeSyncEmit = emit;
        if (!this._voiceSessionRuntimeSyncListenerAttached && this._deps.getBrowserRuntimeOrNull()) {
            this._voiceSessionRuntimeSyncListenerAttached = true;
            this._addGlobalEventListener('active-voice-session-changed', () => {
                this._voiceSessionRuntimeSyncEmit?.();
            });
        }

        const connectionManager = this._deps.getConnectionSocketEngine();
        if (connectionManager) {
            wrapManagerMethod(connectionManager, 'updateConnectionUI', function invoke(originalMethod, args) {
                const result = originalMethod.apply(this, args);
                emit();
                return result;
            });

            wrapManagerMethod(connectionManager, 'connect', function invoke(originalMethod, args) {
                const result = originalMethod.apply(this, args);
                if (result && typeof result.then === 'function') {
                    return result.finally(() => {
                        emit();
                    });
                }

                emit();
                return result;
            });

            wrapManagerMethod(connectionManager, 'disconnect', function invoke(originalMethod, args) {
                const result = originalMethod.apply(this, args);
                onDisconnect();
                emit();
                return result;
            });

            wrapManagerMethod(connectionManager, 'clearManualDisconnectFlag', function invoke(originalMethod, args) {
                const result = originalMethod.apply(this, args);
                emit();
                return result;
            });
        }

    }
    destroy() {
        if (this._destroyed) {
            return;
        }
        this._destroyed = true;
        const presentationOwner = this._deps.getAuthSessionPresentationOwner();
        if (presentationOwner?.revokeSessionCommitLease) {
            for (const refreshLease of this._inFlightRefreshLeases) {
                presentationOwner.revokeSessionCommitLease(refreshLease);
            }
        }
        this._inFlightRefreshLeases.clear();
        this._authSessionStateUnsubscribe?.();
        this._authSessionStateUnsubscribe = null;
        this._sessionRuntimeSyncEmit = null;
    }
}

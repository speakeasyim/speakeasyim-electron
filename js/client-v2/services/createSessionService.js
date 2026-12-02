import { assertLoginFailureResult } from '../../../shared/authLoginFailureContract.mjs';
import { assertStoredSessionOutcome } from '../../../shared/authPersistenceContract.mjs';
import {
    createProfileAuthScope,
    createProfileServerUrl,
    requireCanonicalServerProfile
} from '../shared/sessionProfileContract.js';

function requireDependency(value, dependencyName) {
    if (!value) {
        throw new Error(`[ClientV2] createSessionService requires ${dependencyName}`);
    }
}

function normalizeString(value) {
    return (value || '');
}

function resolveRegistrationFailureMessage(registerResult) {
    const exactFields = Object.keys(registerResult || {}).sort().join(',');
    const error = registerResult?.error;
    const exactErrorFields = Object.keys(error || {}).sort().join(',');
    const valid = exactFields === 'error,success'
        && registerResult.success === false
        && error
        && typeof error === 'object'
        && !Array.isArray(error)
        && exactErrorFields === 'code,message'
        && (error.code === null || (typeof error.code === 'string' && error.code.length > 0))
        && typeof error.message === 'string'
        && error.message.length > 0;
    if (!valid) {
        throw new Error('[ClientV2] auth.register returned an invalid failure result');
    }
    return error.message;
}

function requireFunctions(target, names, label) {
    for (const name of names) {
        if (typeof target?.[name] !== 'function') {
            throw new Error(`[ClientV2] ${label} requires ${name}()`);
        }
    }
}

function validateWebSocketClass(webSocketClass) {
    if (!webSocketClass || typeof webSocketClass.OPEN !== 'number') {
        throw new Error('[ClientV2] createSessionService requires webSocketClass');
    }
}

function resolveActiveServerProfile(reusedStores) {
    return reusedStores.serverProfiles?.raw?.getActiveServer?.() || null;
}

function requireActiveServerProfile(reusedStores) {
    return requireCanonicalServerProfile(
        resolveActiveServerProfile(reusedStores),
        'active server profile'
    );
}

function resolveServerUrl(reusedStores) {
    const activeProfile = requireActiveServerProfile(reusedStores);
    return createProfileServerUrl(activeProfile, 'active server profile');
}

function createAuthScope(reusedStores) {
    return createProfileAuthScope(requireActiveServerProfile(reusedStores), 'active server profile');
}

function normalizeBoolean(value, defaultValue) {
    return value === undefined ? defaultValue : value === true;
}

function assertSessionCheckStatus(result) {
    if (!result || typeof result !== 'object' || Array.isArray(result)
        || ![Object.prototype, null].includes(Object.getPrototypeOf(result))
        || !['valid', 'invalid', 'unavailable'].includes(result.status)) {
        throw new Error('[ClientV2] Session check returned an invalid status');
    }
    return result.status;
}

async function resolveStoredSessionEmail(reusedStores, electronAuth, sessionCommitLease, assertSessionCommitLease) {
    let storedEmail = String(resolveActiveServerProfile(reusedStores)?.storedEmail || '').trim();
    if (!storedEmail && typeof electronAuth?.getStoredEmail === 'function') {
        const storedEmailResult = await electronAuth.getStoredEmail({
            authScope: createAuthScope(reusedStores)
        });
        assertSessionCommitLease(sessionCommitLease);
        storedEmail = String(storedEmailResult?.email || '').trim();
    }

    return storedEmail;
}

async function showLoginFormForServer(authSessionPresentationOwner, reusedStores, electronAuth, sessionCommitLease, assertSessionCommitLease, storedSessionOutcome) {
    const storedEmail = await resolveStoredSessionEmail(reusedStores, electronAuth, sessionCommitLease, assertSessionCommitLease);
    return await authSessionPresentationOwner.showLoginForm({ storedEmail, sessionCommitLease, storedSessionOutcome });
}

export function createSessionService(options = {}) {
    requireDependency(options.electronBridge, 'electronBridge');
    requireDependency(options.waitForRuntimeReady, 'waitForRuntimeReady');
    requireDependency(options.waitForRuntimeState, 'waitForRuntimeState');
    requireDependency(options.syncRuntimeState, 'syncRuntimeState');
    requireDependency(options.reusedStores, 'reusedStores');
    requireDependency(options.selectServerProfile, 'selectServerProfile');
    requireDependency(options.sessionSocketOwner, 'sessionSocketOwner');
    requireDependency(options.authSessionState, 'authSessionState');
    requireDependency(options.getAuthSessionPresentationOwner, 'getAuthSessionPresentationOwner');
    requireDependency(options.directoryCommands, 'directoryCommands');
    requireDependency(options.webSocketClass, 'webSocketClass');
    requireDependency(options.markSignOutInFlight, 'markSignOutInFlight');
    requireDependency(options.clearSignOutInFlight, 'clearSignOutInFlight');
    requireDependency(options.getAccountAccessMode, 'getAccountAccessMode');
    const getDeviceIdentityManager = options.getDeviceIdentityManager;
    const electronBridge = options.electronBridge;
    const webSocketClass = options.webSocketClass;
    validateWebSocketClass(webSocketClass);
    const waitForRuntimeReady = options.waitForRuntimeReady;
    const waitForRuntimeState = options.waitForRuntimeState;
    const syncRuntimeState = options.syncRuntimeState;
    const markSignOutInFlight = options.markSignOutInFlight;
    const clearSignOutInFlight = options.clearSignOutInFlight;
    requireFunctions(options, ['waitForRuntimeReady', 'waitForRuntimeState', 'syncRuntimeState', 'markSignOutInFlight', 'clearSignOutInFlight', 'getAccountAccessMode'], 'createSessionService options');
    const reusedStores = options.reusedStores;
    const selectServerProfile = options.selectServerProfile;
    const sessionSocketOwner = options.sessionSocketOwner;
    const authSessionState = options.authSessionState;
    const getAuthSessionPresentationOwner = options.getAuthSessionPresentationOwner;
    requireFunctions(authSessionState, ['getCurrentUser'], 'authSessionState');
    requireFunctions(options, ['getAuthSessionPresentationOwner'], 'createSessionService options');
    function requireAuthSessionPresentationOwner() {
        const owner = getAuthSessionPresentationOwner();
        requireDependency(owner, 'AuthSessionPresentationOwner runtime instance');
        requireFunctions(
            owner,
            [
                'applyAuthenticatedSession',
                'admitLocalSeal',
                'showLoginForm',
                'clearSignedOutSession',
                'createSessionCommitLease',
                'beginSignOut',
                'isSessionCommitLeaseCurrent',
                'assertSessionCommitLease'
            ],
            'authSessionPresentationOwner'
        );
        return owner;
    }
    function resolveSessionCommitLease(options = {}) {
        const owner = requireAuthSessionPresentationOwner();
        return options.sessionCommitLease === undefined
            ? owner.createSessionCommitLease()
            : options.sessionCommitLease;
    }
    function assertSessionCommitLease(lease) {
        return requireAuthSessionPresentationOwner().assertSessionCommitLease(lease);
    }
    let activeAuthIpcCount = 0;
    let trackedAuthIpcSource = null;
    let trackedAuthIpcFacade = null;
    function trackedAuthIpc() {
        const auth = electronBridge.auth;
        if (!auth || typeof auth !== 'object') {
            return auth;
        }
        if (trackedAuthIpcSource !== auth) {
            trackedAuthIpcSource = auth;
            const facade = {};
            for (const key of Object.keys(auth)) {
                const value = auth[key];
                facade[key] = typeof value === 'function'
                    ? async (...args) => {
                        activeAuthIpcCount += 1;
                        try {
                            return await value.apply(auth, args);
                        } finally {
                            activeAuthIpcCount -= 1;
                        }
                    }
                    : value;
            }
            trackedAuthIpcFacade = Object.freeze(facade);
        }
        return trackedAuthIpcFacade;
    }
    const directoryCommands = options.directoryCommands;
    async function refreshDirectory({ timeoutMs = 15000, hydrateTimeoutMs = 5000 } = {}) {
        await waitForRuntimeReady({ timeoutMs });
        if (options.getAccountAccessMode() === 'account_deletion_cleanup') {
            return syncRuntimeState().directory;
        }
        const socket = sessionSocketOwner.getSocket();
        const socketReadyState = socket?.readyState;
        if (!socket || socketReadyState !== webSocketClass.OPEN) {
            throw new Error('[ClientV2] Cannot refresh directory before the socket is connected');
        }

        const startedAt = Date.now();
        const roomsListedResultPromise = waitForRuntimeState((snapshot) => {
            return snapshot.session.connectionStatus === 'connected' &&
                Number(snapshot.directory?.lastListedAt || 0) >= startedAt;
        }, {
            timeoutMs,
            description: 'directory listing'
        }).then((snapshot) => ({ snapshot }), (error) => ({ error }));

        const clientId = normalizeString(sessionSocketOwner.getClientId());
        if (!clientId) {
            throw new Error('[ClientV2] Cannot refresh directory without clientId');
        }

        if (typeof directoryCommands.refreshRooms !== 'function') {
            throw new Error('[ClientV2] directoryCommands.refreshRooms is required');
        }
        const result = await directoryCommands.refreshRooms(socket, clientId);
        const roomsListedResult = await roomsListedResultPromise;
        if (roomsListedResult.error && !Array.isArray(result?.data)) {
            throw roomsListedResult.error;
        }

        if (hydrateTimeoutMs > 0) {
            const hydrationResult = await waitForRuntimeState((snapshot) => {
                return snapshot.session.connectionStatus === 'connected' && (
                    Number(snapshot.directory?.lastHydratedAt || 0) >= startedAt ||
                    Number(snapshot.directory?.lastListedAt || 0) >= startedAt
                );
            }, {
                timeoutMs: Math.min(Number(timeoutMs), Number(hydrateTimeoutMs)),
                description: 'directory hydration'
            }).then((snapshot) => ({ snapshot }), () => ({ snapshot: null }));

            if (!hydrationResult.snapshot && !Array.isArray(result?.data)) {
                throw new Error('[ClientV2] Directory hydration did not complete');
            }
        }

        return syncRuntimeState().directory;
    }

    async function connect(options = {}) {
        const timeoutMs = Number(options.timeoutMs || 30000);
        const refreshAfterConnect = normalizeBoolean(options.refreshDirectory, true);
        const autoSwitchToChat = normalizeBoolean(options.autoSwitchToChat, false);

        await waitForRuntimeReady({ timeoutMs });
        const previousProfileId = resolveActiveServerProfile(reusedStores)?.id || null;
        if (options.profileId) {
            await selectServerProfile({
                profileId: options.profileId
            });
        }
        const activeProfileId = resolveActiveServerProfile(reusedStores)?.id || null;

        let snapshot = syncRuntimeState();
        const connectedToDifferentProfile = snapshot.session.connectionStatus === 'connected' &&
            previousProfileId &&
            activeProfileId &&
            String(previousProfileId) !== String(activeProfileId);
        if (connectedToDifferentProfile) {
            await sessionSocketOwner.disconnect({ manual: false });
            await waitForRuntimeState((nextSnapshot) => (
                nextSnapshot.session.connectionStatus !== 'connected'
            ), {
                timeoutMs: Math.min(timeoutMs, 10000),
                description: 'cross-profile disconnect'
            }).catch(() => null);
            snapshot = syncRuntimeState();
        }

        if (snapshot.session.connectionStatus === 'connected') {
            if (refreshAfterConnect) {
                await refreshDirectory({ timeoutMs });
            }
            return syncRuntimeState().session;
        }

        if (!authSessionState.getCurrentUser()) {
            throw new Error('[ClientV2] Cannot connect before login');
        }

        const startedAt = Date.now();
        sessionSocketOwner.clearManualDisconnectFlag();
        const connection = await sessionSocketOwner.connect({ autoSwitchToChat });
        if (!['already-connected', 'started', 'in-progress'].includes(connection.outcome)) return syncRuntimeState().session;

        const welcome = await waitForRuntimeState((nextSnapshot) => {
            if (nextSnapshot.session.connectionStatus === 'password-change-required') return true;
            const welcomeAt = Number(nextSnapshot.session?.lastWelcomeAt || 0);
            const listedAt = Number(nextSnapshot.directory?.lastListedAt || 0);
            const authenticatedConnected = nextSnapshot.session.connectionStatus === 'connected' &&
                nextSnapshot.session.authStatus === 'authenticated' &&
                Boolean(nextSnapshot.session.currentUser);
            const observedHandshake = welcomeAt >= startedAt || listedAt >= startedAt;
            const connectedBeforeHandshakeTimestamps = welcomeAt === 0 && listedAt === 0;
            return authenticatedConnected && (observedHandshake || connectedBeforeHandshakeTimestamps);
        }, {
            timeoutMs: Math.max(1, timeoutMs - (Date.now() - startedAt)),
            description: 'connection handshake'
        });
        if (welcome.session.connectionStatus === 'password-change-required') return welcome.session;

        if (refreshAfterConnect) {
            await refreshDirectory({ timeoutMs });
        }

        return syncRuntimeState().session;
    }

    async function disconnect(options = {}) {
        const timeoutMs = Number(options.timeoutMs || 10000);
        await waitForRuntimeReady({ timeoutMs });

        await sessionSocketOwner.disconnect({ manual: options.manual !== false });
        return syncRuntimeState().session;
    }

    async function restorePersistedSession(options = {}) {
        const timeoutMs = Number(options.timeoutMs || 30000);
        const autoConnect = normalizeBoolean(options.autoConnect, true);

        await waitForRuntimeReady({ timeoutMs });

        const electronAuth = trackedAuthIpc();
        const serverUrl = resolveServerUrl(reusedStores);
        const sessionCommitLease = resolveSessionCommitLease(options);
        const presentationOwner = requireAuthSessionPresentationOwner();

        requireFunctions(
            electronAuth,
            ['setBaseUrl', 'initialize', 'getState', 'checkSession'],
            'electron.auth bridge'
        );

        await presentationOwner.admitLocalSeal({ sessionCommitLease });
        assertSessionCommitLease(sessionCommitLease);
        const authScope = createAuthScope(reusedStores);
        await electronAuth.setBaseUrl({ url: serverUrl, authScope });
        assertSessionCommitLease(sessionCommitLease);
        const initialized = await electronAuth.initialize({ authScope });
        const storedSessionOutcome = assertStoredSessionOutcome(initialized.storedSessionOutcome);
        assertSessionCommitLease(sessionCommitLease);

        if (initialized.localAccountContext) {
            const local = initialized.localAccountContext;
            const profile = resolveActiveServerProfile(reusedStores);
            const scope = profile.e2eeScopes.find(scope => scope.userId === local.userId);
            if (scope) {
                await getDeviceIdentityManager().openLocalAccount(scope);
                assertSessionCommitLease(sessionCommitLease);
            }
        }

        const authState = await electronAuth.getState({ authScope });
        assertSessionCommitLease(sessionCommitLease);
        let restoredUser = null;
        let restoredToken = null;

        if (authState?.isAuthenticated === true) {
            const sessionCheck = await electronAuth.checkSession({ authScope });
            assertSessionCommitLease(sessionCommitLease);
            const status = assertSessionCheckStatus(sessionCheck);
            if (status === 'valid') {
                restoredUser = sessionCheck.user;
                restoredToken = sessionCheck.token || null;
            } else if (status === 'unavailable') {
                if (autoConnect) {
                    const storedEmail = await resolveStoredSessionEmail(reusedStores, electronAuth, sessionCommitLease, assertSessionCommitLease);
                    presentationOwner.presentServerUnavailable({ storedEmail, sessionCommitLease });
                }
                return Object.freeze({ outcome: 'server-unavailable', session: syncRuntimeState().session });
            } else if (typeof electronAuth.autoReLogin === 'function') {
                const reLoginResult = await electronAuth.autoReLogin({ authScope });
                assertSessionCommitLease(sessionCommitLease);
                if (reLoginResult?.success === true && reLoginResult?.user) {
                    restoredUser = reLoginResult.user;
                    restoredToken = reLoginResult.token || null;
                }
            }
        }

        if (restoredUser) {
            assertSessionCommitLease(sessionCommitLease);
            await presentationOwner.applyAuthenticatedSession({
                user: restoredUser,
                token: restoredToken,
                sessionCommitLease
            });
            if (!presentationOwner.isSessionCommitLeaseCurrent(sessionCommitLease)) {
                return Object.freeze({ outcome: 'superseded', session: syncRuntimeState().session });
            }
            assertSessionCommitLease(sessionCommitLease);

            if (autoConnect) {
                assertSessionCommitLease(sessionCommitLease);
                sessionSocketOwner.clearManualDisconnectFlag();
                await sessionSocketOwner.connect({ autoSwitchToChat: false });
            }

            return Object.freeze({ outcome: 'restored', session: syncRuntimeState().session });
        }

        const presentation = await showLoginFormForServer(
            requireAuthSessionPresentationOwner(),
            reusedStores,
            electronAuth,
            sessionCommitLease,
            assertSessionCommitLease,
            storedSessionOutcome
        );
        return Object.freeze({ outcome: presentation.outcome === 'presented' ? 'login-required' : 'superseded', session: syncRuntimeState().session });
    }

    async function login(options = {}) {
        const email = String(options.email || '').trim();
        const password = String(options.password || '');
        if (!email || !password) {
            throw new Error('[ClientV2] login requires email and password');
        }

        const timeoutMs = Number(options.timeoutMs || 30000);
        const rememberMe = options.rememberMe === true;

        await waitForRuntimeReady({ timeoutMs });
        if (options.profileId) {
            await selectServerProfile({
                profileId: options.profileId
            });
        }
        const sessionCommitLease = resolveSessionCommitLease(options);

        const electronAuth = trackedAuthIpc();
        requireFunctions(
            electronAuth,
            ['setBaseUrl', 'initialize', 'login', 'checkSession'],
            'electron.auth bridge'
        );

        const serverUrl = resolveServerUrl(reusedStores);

        const authScope = createAuthScope(reusedStores);
        await electronAuth.setBaseUrl({ url: serverUrl, authScope });
        assertSessionCommitLease(sessionCommitLease);
        await electronAuth.initialize({ authScope });
        assertSessionCommitLease(sessionCommitLease);

        const loginResult = await electronAuth.login({ email, password, rememberMe, authScope });
        assertSessionCommitLease(sessionCommitLease);
        if (loginResult?.twoFactorRequired === true) {
            const error = new Error('Two-factor authentication is required to complete sign-in');
            error.code = 'TWO_FACTOR_REQUIRED';
            error.twoFactorMethods = Array.isArray(loginResult.twoFactorMethods) ? loginResult.twoFactorMethods : [];
            throw error;
        }
        if (!loginResult?.success) {
            assertLoginFailureResult(loginResult);
            throw Object.assign(new Error(loginResult.error.message), { code: loginResult.error.code });
        }

        const sessionCheck = await electronAuth.checkSession({ authScope });
        assertSessionCommitLease(sessionCommitLease);
        if (assertSessionCheckStatus(sessionCheck) !== 'valid') {
            throw new Error('Login did not produce a valid session');
        }

        let authenticatedUser = null;
        if (sessionCheck.user) {
            authenticatedUser = sessionCheck.user;
        } else if (loginResult.user) {
            authenticatedUser = loginResult.user;
        }

        let authToken = null;
        if (sessionCheck.token) {
            authToken = sessionCheck.token;
        } else if (loginResult.token) {
            authToken = loginResult.token;
        }

        assertSessionCommitLease(sessionCommitLease);
        await requireAuthSessionPresentationOwner().applyAuthenticatedSession({
            user: authenticatedUser,
            token: authToken,
            sessionCommitLease
        });
        assertSessionCommitLease(sessionCommitLease);
        await sessionSocketOwner.recordLoginSuccess({ email, rememberMe });

        assertSessionCommitLease(sessionCommitLease);
        syncRuntimeState();

        if (options.autoConnect !== false) {
            assertSessionCommitLease(sessionCommitLease);
            await connect({
                timeoutMs,
                refreshDirectory: true,
                autoSwitchToChat: false
            });
            assertSessionCommitLease(sessionCommitLease);
        }

        return syncRuntimeState().session;
    }

    async function registerAccount(options = {}) {
        const email = String(options.email || '').trim();
        const password = String(options.password || '');
        const name = String(options.name || '').trim();
        const inviteCode = String(options.inviteCode || '');
        if (!email || !password || !name) {
            throw new Error('[ClientV2] registerAccount requires email, password, and name');
        }

        const timeoutMs = Number(options.timeoutMs || 30000);
        await waitForRuntimeReady({ timeoutMs });
        if (options.profileId) {
            await selectServerProfile({
                profileId: options.profileId
            });
        }
        const sessionCommitLease = resolveSessionCommitLease(options);

        const electronAuth = trackedAuthIpc();
        requireFunctions(
            electronAuth,
            ['setBaseUrl', 'initialize', 'register'],
            'electron.auth bridge'
        );

        const serverUrl = resolveServerUrl(reusedStores);
        const authScope = createAuthScope(reusedStores);
        await electronAuth.setBaseUrl({ url: serverUrl, authScope });
        assertSessionCommitLease(sessionCommitLease);
        await electronAuth.initialize({ authScope });
        assertSessionCommitLease(sessionCommitLease);

        const registerResult = await electronAuth.register({
            email,
            password,
            name,
            inviteCode,
            authScope
        });
        assertSessionCommitLease(sessionCommitLease);
        if (!registerResult?.success) {
            const registrationError = new Error(resolveRegistrationFailureMessage(registerResult));
            if (typeof registerResult.error.code === 'string' && registerResult.error.code) {
                registrationError.code = registerResult.error.code;
            }
            throw registrationError;
        }

        const hasAuthenticatedSession = Boolean(registerResult?.token && registerResult?.user);
        if (!hasAuthenticatedSession) {
            assertSessionCommitLease(sessionCommitLease);
            return {
                success: true,
                authenticated: false,
                message: normalizeString(registerResult?.message) || 'Account created successfully'
            };
        }

        assertSessionCommitLease(sessionCommitLease);
        await requireAuthSessionPresentationOwner().applyAuthenticatedSession({
            user: registerResult.user,
            token: registerResult.token,
            sessionCommitLease
        });
        assertSessionCommitLease(sessionCommitLease);
        await sessionSocketOwner.recordLoginSuccess({
            email,
            rememberMe: options.rememberMe === true
        });

        syncRuntimeState();

        if (options.autoConnect !== false) {
            assertSessionCommitLease(sessionCommitLease);
            await connect({
                timeoutMs,
                refreshDirectory: true,
                autoSwitchToChat: false
            });
            assertSessionCommitLease(sessionCommitLease);
        }

        return {
            success: true,
            authenticated: true,
            message: normalizeString(registerResult?.message) || 'Account created successfully',
            session: syncRuntimeState().session
        };
    }

    async function completeDesktopSocialSession(options = {}) {
        const timeoutMs = Number(options.timeoutMs || 30000);
        await waitForRuntimeReady({ timeoutMs });
        const sessionCommitLease = resolveSessionCommitLease(options);

        const electronAuth = trackedAuthIpc();
        requireFunctions(
            electronAuth,
            ['setBaseUrl', 'initialize', 'getState', 'checkSession'],
            'electron.auth bridge'
        );

        const serverUrl = resolveServerUrl(reusedStores);
        const authScope = createAuthScope(reusedStores);
        await electronAuth.setBaseUrl({ url: serverUrl, authScope });
        assertSessionCommitLease(sessionCommitLease);
        await electronAuth.initialize({ authScope });
        assertSessionCommitLease(sessionCommitLease);

        const authState = await electronAuth.getState({ authScope });
        assertSessionCommitLease(sessionCommitLease);
        if (authState?.isAuthenticated !== true) {
            throw new Error('Desktop social exchange did not install an authenticated session');
        }
        const sessionCheck = await electronAuth.checkSession({ authScope });
        assertSessionCommitLease(sessionCommitLease);
        const token = normalizeString(sessionCheck?.token);
        if (assertSessionCheckStatus(sessionCheck) !== 'valid' || !sessionCheck?.user || !token) {
            throw new Error('Desktop social session validation failed');
        }

        assertSessionCommitLease(sessionCommitLease);
        await requireAuthSessionPresentationOwner().applyAuthenticatedSession({
            user: sessionCheck.user,
            token,
            sessionCommitLease
        });
        assertSessionCommitLease(sessionCommitLease);
        assertSessionCommitLease(sessionCommitLease);
        await sessionSocketOwner.recordLoginSuccess({
            email: sessionCheck.user?.email,
            rememberMe: false
        });
        assertSessionCommitLease(sessionCommitLease);

        syncRuntimeState();

        if (options.autoConnect !== false) {
            assertSessionCommitLease(sessionCommitLease);
            await connect({
                timeoutMs,
                refreshDirectory: true,
                autoSwitchToChat: false
            });
            assertSessionCommitLease(sessionCommitLease);
        }

        return syncRuntimeState().session;
    }

    async function ensureVerifiedSession(options = {}) {
        const electronAuth = trackedAuthIpc();
        requireFunctions(electronAuth, ['checkSession'], 'electron.auth bridge');
        if (activeAuthIpcCount > 0) {
            return false;
        }
        const authScope = createAuthScope(reusedStores);
        const sessionCheck = await electronAuth.checkSession({ authScope });
        if (assertSessionCheckStatus(sessionCheck) !== 'valid') {
            return false;
        }
        const expectedUserId = normalizeString(options.userId);
        if (expectedUserId && normalizeString(sessionCheck.user?.id) !== expectedUserId) {
            return false;
        }
        return true;
    }

    async function verifyTwoFactor(options = {}) {
        const code = String(options.code || '').trim();
        const method = String(options.method || 'totp');
        if (!code) {
            throw new Error('[ClientV2] verifyTwoFactor requires code');
        }

        const timeoutMs = Number(options.timeoutMs || 30000);
        await waitForRuntimeReady({ timeoutMs });
        const sessionCommitLease = resolveSessionCommitLease(options);

        const electronAuth = trackedAuthIpc();
        requireFunctions(
            electronAuth,
            ['verifyTwoFactor', 'checkSession'],
            'electron.auth bridge'
        );

        const authScope = createAuthScope(reusedStores);
        const verifyResult = await electronAuth.verifyTwoFactor({
            code,
            method,
            trustDevice: options.trustDevice === true,
            authScope
        });
        assertSessionCommitLease(sessionCommitLease);
        if (!verifyResult?.success) {
            throw new Error(normalizeString(verifyResult?.error) || 'Two-factor verification failed');
        }

        const sessionCheck = await electronAuth.checkSession({ authScope });
        assertSessionCommitLease(sessionCommitLease);
        if (assertSessionCheckStatus(sessionCheck) !== 'valid') {
            throw new Error('Two-factor verification did not produce a valid session');
        }

        let authenticatedUser = null;
        if (sessionCheck.user) {
            authenticatedUser = sessionCheck.user;
        } else if (verifyResult.user) {
            authenticatedUser = verifyResult.user;
        }

        let authToken = null;
        if (sessionCheck.token) {
            authToken = sessionCheck.token;
        } else if (verifyResult.token) {
            authToken = verifyResult.token;
        }

        assertSessionCommitLease(sessionCommitLease);
        await requireAuthSessionPresentationOwner().applyAuthenticatedSession({
            user: authenticatedUser,
            token: authToken,
            sessionCommitLease
        });
        assertSessionCommitLease(sessionCommitLease);
        assertSessionCommitLease(sessionCommitLease);
        await sessionSocketOwner.recordLoginSuccess({
            email: authenticatedUser?.email,
            rememberMe: false
        });
        assertSessionCommitLease(sessionCommitLease);

        syncRuntimeState();

        if (options.autoConnect !== false) {
            assertSessionCommitLease(sessionCommitLease);
            await connect({
                timeoutMs,
                refreshDirectory: true,
                autoSwitchToChat: false
            });
            assertSessionCommitLease(sessionCommitLease);
        }

        return syncRuntimeState().session;
    }

    async function sendTwoFactorOtp(options = {}) {
        const timeoutMs = Number(options.timeoutMs || 15000);
        await waitForRuntimeReady({ timeoutMs });
        const sessionCommitLease = resolveSessionCommitLease(options);

        const electronAuth = trackedAuthIpc();
        requireFunctions(electronAuth, ['sendTwoFactorOtp'], 'electron.auth bridge');
        const authScope = createAuthScope(reusedStores);
        const result = await electronAuth.sendTwoFactorOtp({ authScope });
        assertSessionCommitLease(sessionCommitLease);
        if (!result?.success) {
            throw new Error('Failed to send two-factor verification code');
        }
        assertSessionCommitLease(sessionCommitLease);
        return result;
    }

    async function enrollTwoFactor(options = {}) {
        const password = String(options.password || '');
        if (!password) {
            throw new Error('[ClientV2] enrollTwoFactor requires password');
        }
        const timeoutMs = Number(options.timeoutMs || 30000);
        await waitForRuntimeReady({ timeoutMs });
        const sessionCommitLease = resolveSessionCommitLease(options);

        const electronAuth = trackedAuthIpc();
        requireFunctions(electronAuth, ['enrollTwoFactor'], 'electron.auth bridge');
        const authScope = createAuthScope(reusedStores);
        const result = await electronAuth.enrollTwoFactor({ password, authScope });
        assertSessionCommitLease(sessionCommitLease);
        if (!result?.success) {
            throw new Error(normalizeString(result?.error) || 'Failed to start two-factor enrollment');
        }
        assertSessionCommitLease(sessionCommitLease);
        return { totpURI: result.totpURI, backupCodes: result.backupCodes };
    }

    async function confirmTwoFactorEnrollment(options = {}) {
        const code = String(options.code || '').trim();
        if (!code) {
            throw new Error('[ClientV2] confirmTwoFactorEnrollment requires code');
        }
        const timeoutMs = Number(options.timeoutMs || 30000);
        await waitForRuntimeReady({ timeoutMs });
        const sessionCommitLease = resolveSessionCommitLease(options);

        const electronAuth = trackedAuthIpc();
        requireFunctions(electronAuth, ['confirmTwoFactorEnrollment'], 'electron.auth bridge');
        const authScope = createAuthScope(reusedStores);
        const result = await electronAuth.confirmTwoFactorEnrollment({ code, authScope });
        assertSessionCommitLease(sessionCommitLease);
        if (!result?.success) {
            throw new Error(normalizeString(result?.error) || 'Two-factor enrollment confirmation failed');
        }
        if (!result.user || !result.token) {
            throw new Error('Two-factor enrollment confirmation did not return a rotated session');
        }

        assertSessionCommitLease(sessionCommitLease);
        await requireAuthSessionPresentationOwner().applyAuthenticatedSession({
            user: result.user,
            token: result.token,
            sessionCommitLease
        });
        assertSessionCommitLease(sessionCommitLease);
        assertSessionCommitLease(sessionCommitLease);

        return syncRuntimeState().session;
    }

    async function disableTwoFactor(options = {}) {
        const password = String(options.password || '');
        if (!password) {
            throw new Error('[ClientV2] disableTwoFactor requires password');
        }
        const timeoutMs = Number(options.timeoutMs || 30000);
        await waitForRuntimeReady({ timeoutMs });
        const sessionCommitLease = resolveSessionCommitLease(options);

        const electronAuth = trackedAuthIpc();
        requireFunctions(electronAuth, ['disableTwoFactor'], 'electron.auth bridge');
        const authScope = createAuthScope(reusedStores);
        const result = await electronAuth.disableTwoFactor({ password, authScope });
        assertSessionCommitLease(sessionCommitLease);
        if (!result?.success) {
            throw new Error(normalizeString(result?.error) || 'Failed to disable two-factor');
        }
        if (!result.user || !result.token) {
            throw new Error('Two-factor disable did not return a rotated session');
        }

        assertSessionCommitLease(sessionCommitLease);
        await requireAuthSessionPresentationOwner().applyAuthenticatedSession({
            user: result.user,
            token: result.token,
            sessionCommitLease
        });
        assertSessionCommitLease(sessionCommitLease);
        assertSessionCommitLease(sessionCommitLease);

        return syncRuntimeState().session;
    }

    async function logout(options = {}) {
        markSignOutInFlight();
        const presentationOwner = requireAuthSessionPresentationOwner();
        const sessionCommitLease = presentationOwner.beginSignOut();
        try {
            let logoutResult;
            try {
                const timeoutMs = Number(options.timeoutMs || 15000);
                await waitForRuntimeReady({ timeoutMs });
                assertSessionCommitLease(sessionCommitLease);

                const electronAuth = trackedAuthIpc();
                requireFunctions(electronAuth, ['logout'], 'electron.auth bridge');
                const authScope = createAuthScope(reusedStores);
                logoutResult = await electronAuth.logout({ authScope });
            } catch (error) {
                logoutResult = Object.freeze({
                    outcome: 'local-only-failure',
                    error: Object.freeze({
                        code: normalizeString(error?.code) || 'AUTH_LOGOUT_BRIDGE_FAILURE',
                        message: normalizeString(error?.message) || 'Remote session revocation failed'
                    })
                });
            }

            if (!presentationOwner.isSessionCommitLeaseCurrent(sessionCommitLease)) {
                return Object.freeze({ ...logoutResult, superseded: true });
            }
            await presentationOwner.clearSignedOutSession({
                reason: normalizeString(options.reason) || 'logout'
            });
            return Object.freeze({ ...logoutResult, superseded: false });
        } finally {
            clearSignOutInFlight();
        }
    }

    return Object.freeze({
        connect,
        disconnect,
        login,
        registerAccount,
        completeDesktopSocialSession,
        logout,
        refreshDirectory,
        restorePersistedSession,
        verifyTwoFactor,
        sendTwoFactorOtp,
        enrollTwoFactor,
        confirmTwoFactorEnrollment,
        disableTwoFactor,
        ensureVerifiedSession
    });
}

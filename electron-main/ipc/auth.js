const { assertLocalSealStatus, assertLocalSealResult } = require('../../shared/localSealContract.mjs');
const { AUTH_LOGIN_FAILURE_CODES } = require('../../shared/authLoginFailureContract.mjs');
const { assertAuthPersistenceStatus, assertStoredSessionOutcome } = require('../../shared/authPersistenceContract.mjs');
const { parseOpaqueId, parseUuidId } = require('../../shared/idFamilyContract.mjs');
function createAuthIpc({
    ipcMain,
    validateSender,
    createIpcSenderRejectedResult,
    createIpcSenderRejectedError,
    getAuthService,
    resolveCanonicalServerProfileAuthScope,
    addDevelopmentCertificateAllowedUrls,
    securityLogger,
    setEmbedProviderRequestOrigin,
    validateExactObjectPayload,
    desktopSocialOAuthLoopback,
    shell
}) {
    if (!ipcMain || typeof ipcMain.handle !== 'function') {
        throw new Error('[createAuthIpc] missing dependency: ipcMain');
    }
    if (typeof validateSender !== 'function') {
        throw new Error('[createAuthIpc] missing dependency: validateSender');
    }
    if (typeof createIpcSenderRejectedResult !== 'function') {
        throw new Error('[createAuthIpc] missing dependency: createIpcSenderRejectedResult');
    }
    if (typeof createIpcSenderRejectedError !== 'function') {
        throw new Error('[createAuthIpc] missing dependency: createIpcSenderRejectedError');
    }
    if (typeof getAuthService !== 'function') {
        throw new Error('[createAuthIpc] missing dependency: getAuthService');
    }
    if (typeof resolveCanonicalServerProfileAuthScope !== 'function') {
        throw new Error('[createAuthIpc] missing dependency: resolveCanonicalServerProfileAuthScope');
    }
    if (typeof addDevelopmentCertificateAllowedUrls !== 'function') {
        throw new Error('[createAuthIpc] missing dependency: addDevelopmentCertificateAllowedUrls');
    }
    if (!securityLogger || typeof securityLogger.debug !== 'function') {
        throw new Error('[createAuthIpc] missing dependency: securityLogger');
    }
    if (typeof setEmbedProviderRequestOrigin !== 'function') {
        throw new Error('[createAuthIpc] missing dependency: setEmbedProviderRequestOrigin');
    }
    if (typeof validateExactObjectPayload !== 'function') {
        throw new Error('[createAuthIpc] missing dependency: validateExactObjectPayload');
    }
    if (
        !desktopSocialOAuthLoopback
        || typeof desktopSocialOAuthLoopback.prepare !== 'function'
        || typeof desktopSocialOAuthLoopback.awaitResult !== 'function'
        || typeof desktopSocialOAuthLoopback.complete !== 'function'
        || typeof desktopSocialOAuthLoopback.cancel !== 'function'
    ) {
        throw new Error('[createAuthIpc] missing dependency: desktopSocialOAuthLoopback');
    }
    if (!shell || typeof shell.openExternal !== 'function') {
        throw new Error('[createAuthIpc] missing dependency: shell');
    }

    function requireObjectIpcPayload(payload, channel) {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw new Error(`${channel} requires an object payload`);
        }
        return payload;
    }

    function normalizeAuthIpcServerUrl(value, channel) {
        if (typeof value !== 'string' || !value.trim()) {
            throw new Error(`${channel} requires authScope.serverUrl`);
        }

        let parsed;
        try {
            parsed = new URL(value.trim());
        } catch (error) {
            throw new Error(`${channel} requires a valid authScope.serverUrl`, { cause: error });
        }

        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error(`${channel} requires an http(s) authScope.serverUrl`);
        }
        if (!parsed.hostname || parsed.username || parsed.password) {
            throw new Error(`${channel} requires an origin-only authScope.serverUrl`);
        }
        if ((parsed.pathname || '/') !== '/' || parsed.search || parsed.hash) {
            throw new Error(`${channel} requires authScope.serverUrl without path, query, or hash`);
        }

        return parsed.origin.replace(/\/$/, '');
    }

    function normalizeAuthIpcScope(authScope, channel) {
        if (!authScope || typeof authScope !== 'object' || Array.isArray(authScope)) {
            throw new Error(`${channel} requires authScope`);
        }

        const serverProfileId = parseOpaqueId(authScope.serverProfileId);
        if (
            !serverProfileId ||
            serverProfileId.length > 128 ||
            !/^[a-zA-Z0-9_.:@\-]+$/.test(serverProfileId)
        ) {
            throw new Error(`${channel} requires authScope.serverProfileId`);
        }

        const claimedServerUrl = normalizeAuthIpcServerUrl(authScope.serverUrl, channel);
        const canonicalScope = resolveCanonicalServerProfileAuthScope(serverProfileId);
        if (
            !canonicalScope
            || typeof canonicalScope !== 'object'
            || canonicalScope.serverProfileId !== serverProfileId
        ) {
            throw new Error(`${channel} could not resolve canonical authScope`);
        }
        const canonicalServerUrl = normalizeAuthIpcServerUrl(canonicalScope.serverUrl, channel);
        if (claimedServerUrl !== canonicalServerUrl) {
            throw new Error(`${channel} requires authScope.serverUrl to match the canonical server profile origin`);
        }

        return Object.freeze({
            serverProfileId,
            serverUrl: canonicalServerUrl
        });
    }

    function getAuthScopeFromPayload(payload, channel) {
        return normalizeAuthIpcScope(requireObjectIpcPayload(payload, channel).authScope, channel);
    }

    function requireDesktopSocialOwner(event, channel) {
        if (!event?.senderFrame || event.senderFrame.parent !== null) {
            throw createIpcSenderRejectedError(channel);
        }
        const owner = {
            webContentsId: Number(event.sender?.id),
            frameProcessId: Number(event.senderFrame.processId),
            frameRoutingId: Number(event.senderFrame.routingId)
        };
        if (!Object.values(owner).every(Number.isSafeInteger)) {
            throw createIpcSenderRejectedError(channel);
        }
        return owner;
    }

    function requireDesktopSocialAttemptId(payload, channel) {
        validateExactObjectPayload(payload, ['attemptId'], channel);
        const attemptId = parseUuidId(payload.attemptId);
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(attemptId)) {
            throw new Error(`${channel} requires attemptId`);
        }
        return attemptId;
    }

    ipcMain.handle('auth-desktop-social-prepare', async (event, payload) => {
        if (!validateSender(event.senderFrame, 'auth-desktop-social-prepare')) {
            throw createIpcSenderRejectedError('auth-desktop-social-prepare');
        }
        const owner = requireDesktopSocialOwner(event, 'auth-desktop-social-prepare');
        validateExactObjectPayload(payload, ['authScope'], 'auth-desktop-social-prepare');
        validateExactObjectPayload(
            payload.authScope,
            ['serverProfileId', 'serverUrl'],
            'auth-desktop-social-prepare.authScope'
        );
        const authScope = normalizeAuthIpcScope(payload.authScope, 'auth-desktop-social-prepare');
        return desktopSocialOAuthLoopback.prepare({ authScope, owner });
    });

    ipcMain.handle('auth-desktop-social-open-authorization', async (event, payload) => {
        if (!validateSender(event.senderFrame, 'auth-desktop-social-open-authorization')) {
            throw createIpcSenderRejectedError('auth-desktop-social-open-authorization');
        }
        requireDesktopSocialOwner(event, 'auth-desktop-social-open-authorization');
        validateExactObjectPayload(
            payload,
            ['authorizationUrl', 'authScope'],
            'auth-desktop-social-open-authorization'
        );
        validateExactObjectPayload(
            payload.authScope,
            ['serverProfileId', 'serverUrl'],
            'auth-desktop-social-open-authorization.authScope'
        );
        const authScope = normalizeAuthIpcScope(
            payload.authScope,
            'auth-desktop-social-open-authorization'
        );

        let authorizationUrl;
        try {
            authorizationUrl = new URL(payload.authorizationUrl);
        } catch (error) {
            throw new Error('auth-desktop-social-open-authorization requires a valid authorizationUrl', {
                cause: error
            });
        }
        const queryFields = Array.from(authorizationUrl.searchParams.keys()).sort();
        if (
            authorizationUrl.origin !== authScope.serverUrl
            || authorizationUrl.pathname !== '/auth/desktop/social/begin'
            || authorizationUrl.username
            || authorizationUrl.password
            || authorizationUrl.hash
            || queryFields.join(',') !== 'flow,secret'
            || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
                authorizationUrl.searchParams.get('flow') || ''
            )
            || !/^[A-Za-z0-9_-]{43}$/.test(authorizationUrl.searchParams.get('secret') || '')
        ) {
            throw new Error('auth-desktop-social-open-authorization rejected the authorizationUrl contract');
        }

        await shell.openExternal(authorizationUrl.toString());
        return { success: true };
    });

    ipcMain.handle('auth-desktop-social-await', async (event, payload) => {
        if (!validateSender(event.senderFrame, 'auth-desktop-social-await')) {
            throw createIpcSenderRejectedError('auth-desktop-social-await');
        }
        const owner = requireDesktopSocialOwner(event, 'auth-desktop-social-await');
        const attemptId = requireDesktopSocialAttemptId(payload, 'auth-desktop-social-await');
        return desktopSocialOAuthLoopback.awaitResult({ attemptId, owner });
    });

    ipcMain.handle('auth-desktop-social-complete', async (event, payload) => {
        if (!validateSender(event.senderFrame, 'auth-desktop-social-complete')) {
            throw createIpcSenderRejectedError('auth-desktop-social-complete');
        }
        const owner = requireDesktopSocialOwner(event, 'auth-desktop-social-complete');
        const attemptId = requireDesktopSocialAttemptId(payload, 'auth-desktop-social-complete');
        return desktopSocialOAuthLoopback.complete({ attemptId, owner });
    });

    ipcMain.handle('auth-desktop-social-cancel', async (event, payload) => {
        if (!validateSender(event.senderFrame, 'auth-desktop-social-cancel')) {
            throw createIpcSenderRejectedError('auth-desktop-social-cancel');
        }
        const owner = requireDesktopSocialOwner(event, 'auth-desktop-social-cancel');
        const attemptId = requireDesktopSocialAttemptId(payload, 'auth-desktop-social-cancel');
        return desktopSocialOAuthLoopback.cancel({ attemptId, owner });
    });

    ipcMain.handle('auth-initialize', async (event, payload = {}) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'auth-initialize')) {
            return createIpcSenderRejectedResult('auth-initialize');
        }
        const authScope = getAuthScopeFromPayload(payload, 'auth-initialize');

        const authService = getAuthService();
        await authService.initialize(authScope);
        setEmbedProviderRequestOrigin(authScope.serverUrl);
        return {
            isAuthenticated: authService.isAuthenticated(),
            user: authService.getUser(),
            authScope: authService.getAuthScope(),
            storedSessionOutcome: assertStoredSessionOutcome(authService.getStoredSessionOutcome()),
            localAccountContext: authService.getLocalAccountContext()
        };
    });

    ipcMain.handle('auth-set-base-url', async (event, payload = {}) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'auth-set-base-url')) {
            return false;
        }
        const { url, authScope: rawAuthScope } = requireObjectIpcPayload(payload, 'auth-set-base-url');
        const authScope = normalizeAuthIpcScope(rawAuthScope, 'auth-set-base-url');
        const normalizedUrl = normalizeAuthIpcServerUrl(url, 'auth-set-base-url');
        if (normalizedUrl !== authScope.serverUrl) {
            throw new Error('auth-set-base-url requires url to match authScope.serverUrl');
        }

        const authService = getAuthService();
        await authService.initialize(authScope);
        setEmbedProviderRequestOrigin(normalizedUrl);

        const addedCertificateUrls = addDevelopmentCertificateAllowedUrls(normalizedUrl, 'auth-set-base-url');
        if (addedCertificateUrls.length > 0) {
            securityLogger.debug('Auth base URL registered for development certificate validation', {
                url: normalizedUrl,
                addedCertificateUrls
            });
        }
        return true;
    });

    ipcMain.handle('auth-login', async (event, payload = {}) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'auth-login')) {
            console.log('[Auth] auth-login blocked by validateSender');
            return createIpcSenderRejectedResult('auth-login');
        }
        const { email, password, rememberMe = false, authScope: rawAuthScope } = requireObjectIpcPayload(payload, 'auth-login');
        const authScope = normalizeAuthIpcScope(rawAuthScope, 'auth-login');
        console.log('[Auth] auth-login requested', { rememberMe: rememberMe === true });

        // Input validation
        if (typeof email !== 'string' || typeof password !== 'string') {
            console.log('[Auth] auth-login rejected: invalid input types');
            return { success: false, error: { code: null, message: 'Invalid input types' } };
        }

        // Validate rememberMe is boolean
        const shouldRemember = rememberMe === true;

        // Basic email format validation
        const emailTrimmed = email.trim().toLowerCase();
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(emailTrimmed) || emailTrimmed.length > 254) {
            console.log('[Auth] auth-login rejected: invalid email format');
            return { success: false, error: { code: null, message: 'Invalid email format' } };
        }

        // Password length validation
        if (password.length < 8 || password.length > 128) {
            console.log('[Auth] auth-login rejected: password length invalid');
            return { success: false, error: { code: null, message: 'Password must be between 8 and 128 characters' } };
        }

        const authService = getAuthService();
        try {
            const result = await authService.login(emailTrimmed, password, shouldRemember, authScope);
            console.log('[Auth] auth-login completed', {
                success: Boolean(result?.success),
                hasUser: Boolean(result?.user),
                hasToken: Boolean(result?.token)
            });
            return result;
        } catch (error) {
            console.log('[Auth] auth-login failed:', error.message);
            if (!AUTH_LOGIN_FAILURE_CODES.includes(error.code)) throw error;
            return { success: false, error: { code: error.code, message: error.message } };
        }
    });

    ipcMain.handle('auth-two-factor-verify', async (event, payload = {}) => {
        if (!validateSender(event.senderFrame, 'auth-two-factor-verify')) {
            console.log('[Auth] auth-two-factor-verify blocked by validateSender');
            return createIpcSenderRejectedResult('auth-two-factor-verify');
        }
        const { code, method, trustDevice = false, authScope: rawAuthScope } = requireObjectIpcPayload(payload, 'auth-two-factor-verify');
        const authScope = normalizeAuthIpcScope(rawAuthScope, 'auth-two-factor-verify');
        console.log('[Auth] auth-two-factor-verify requested', { method, trustDevice: trustDevice === true });

        if (typeof code !== 'string' || !code.trim()) {
            console.log('[Auth] auth-two-factor-verify rejected: invalid code');
            return { success: false, error: 'Invalid verification code' };
        }
        const trimmedCode = code.trim();
        if (trimmedCode.length < 4 || trimmedCode.length > 24) {
            console.log('[Auth] auth-two-factor-verify rejected: code length invalid');
            return { success: false, error: 'Verification code has an invalid length' };
        }

        const allowedMethods = ['totp', 'otp', 'backupCode'];
        if (!allowedMethods.includes(method)) {
            console.log('[Auth] auth-two-factor-verify rejected: invalid method');
            return { success: false, error: 'Invalid two-factor method' };
        }

        const authService = getAuthService();
        try {
            const result = await authService.verifyTwoFactor(trimmedCode, method, trustDevice === true, authScope);
            console.log('[Auth] auth-two-factor-verify completed', {
                success: Boolean(result?.success),
                hasUser: Boolean(result?.user),
                hasToken: Boolean(result?.token)
            });
            return result;
        } catch (error) {
            console.log('[Auth] auth-two-factor-verify failed:', error.message);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('auth-two-factor-send-otp', async (event, payload = {}) => {
        if (!validateSender(event.senderFrame, 'auth-two-factor-send-otp')) {
            console.log('[Auth] auth-two-factor-send-otp blocked by validateSender');
            return createIpcSenderRejectedResult('auth-two-factor-send-otp');
        }
        const { authScope: rawAuthScope } = requireObjectIpcPayload(payload, 'auth-two-factor-send-otp');
        const authScope = normalizeAuthIpcScope(rawAuthScope, 'auth-two-factor-send-otp');
        console.log('[Auth] auth-two-factor-send-otp requested');

        const authService = getAuthService();
        try {
            const result = await authService.sendTwoFactorOtp(authScope);
            console.log('[Auth] auth-two-factor-send-otp completed', { success: Boolean(result?.success) });
            return result;
        } catch (error) {
            console.log('[Auth] auth-two-factor-send-otp failed:', error.message);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('auth-two-factor-enroll', async (event, payload = {}) => {
        if (!validateSender(event.senderFrame, 'auth-two-factor-enroll')) {
            console.log('[Auth] auth-two-factor-enroll blocked by validateSender');
            return createIpcSenderRejectedResult('auth-two-factor-enroll');
        }
        const { password, authScope: rawAuthScope } = requireObjectIpcPayload(payload, 'auth-two-factor-enroll');
        const authScope = normalizeAuthIpcScope(rawAuthScope, 'auth-two-factor-enroll');

        if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
            console.log('[Auth] auth-two-factor-enroll rejected: password length invalid');
            return { success: false, error: 'Password must be between 8 and 128 characters' };
        }

        const authService = getAuthService();
        try {
            const result = await authService.enrollTwoFactor(password, authScope);
            console.log('[Auth] auth-two-factor-enroll completed', { success: Boolean(result?.success) });
            return result;
        } catch (error) {
            console.log('[Auth] auth-two-factor-enroll failed:', error.message);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('auth-two-factor-confirm-enrollment', async (event, payload = {}) => {
        if (!validateSender(event.senderFrame, 'auth-two-factor-confirm-enrollment')) {
            console.log('[Auth] auth-two-factor-confirm-enrollment blocked by validateSender');
            return createIpcSenderRejectedResult('auth-two-factor-confirm-enrollment');
        }
        const { code, authScope: rawAuthScope } = requireObjectIpcPayload(payload, 'auth-two-factor-confirm-enrollment');
        const authScope = normalizeAuthIpcScope(rawAuthScope, 'auth-two-factor-confirm-enrollment');

        if (typeof code !== 'string' || !code.trim()) {
            console.log('[Auth] auth-two-factor-confirm-enrollment rejected: invalid code');
            return { success: false, error: 'Invalid verification code' };
        }
        const trimmedCode = code.trim();
        if (trimmedCode.length < 4 || trimmedCode.length > 24) {
            console.log('[Auth] auth-two-factor-confirm-enrollment rejected: code length invalid');
            return { success: false, error: 'Verification code has an invalid length' };
        }

        const authService = getAuthService();
        try {
            const result = await authService.confirmTwoFactorEnrollment(trimmedCode, authScope);
            console.log('[Auth] auth-two-factor-confirm-enrollment completed', {
                success: Boolean(result?.success),
                hasUser: Boolean(result?.user),
                hasToken: Boolean(result?.token)
            });
            return result;
        } catch (error) {
            console.log('[Auth] auth-two-factor-confirm-enrollment failed:', error.message);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('auth-two-factor-disable', async (event, payload = {}) => {
        if (!validateSender(event.senderFrame, 'auth-two-factor-disable')) {
            console.log('[Auth] auth-two-factor-disable blocked by validateSender');
            return createIpcSenderRejectedResult('auth-two-factor-disable');
        }
        const { password, authScope: rawAuthScope } = requireObjectIpcPayload(payload, 'auth-two-factor-disable');
        const authScope = normalizeAuthIpcScope(rawAuthScope, 'auth-two-factor-disable');

        if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
            console.log('[Auth] auth-two-factor-disable rejected: password length invalid');
            return { success: false, error: 'Password must be between 8 and 128 characters' };
        }

        const authService = getAuthService();
        try {
            const result = await authService.disableTwoFactor(password, authScope);
            console.log('[Auth] auth-two-factor-disable completed', {
                success: Boolean(result?.success),
                hasUser: Boolean(result?.user),
                hasToken: Boolean(result?.token)
            });
            return result;
        } catch (error) {
            console.log('[Auth] auth-two-factor-disable failed:', error.message);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('auth-register', async (event, payload = {}) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'auth-register')) {
            const rejected = createIpcSenderRejectedResult('auth-register');
            return {
                success: false,
                error: {
                    code: rejected.code,
                    message: rejected.error
                }
            };
        }
        const { email, password, name, inviteCode, authScope: rawAuthScope } = requireObjectIpcPayload(payload, 'auth-register');
        const authScope = normalizeAuthIpcScope(rawAuthScope, 'auth-register');

        // Input validation - email, password, name are required
        if (typeof email !== 'string' || typeof password !== 'string' || typeof name !== 'string') {
            return { success: false, error: { code: null, message: 'Invalid input types' } };
        }

        // Basic email format validation
        const emailTrimmed = email.trim().toLowerCase();
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(emailTrimmed) || emailTrimmed.length > 254) {
            return { success: false, error: { code: null, message: 'Invalid email format' } };
        }

        // Password length validation
        if (password.length < 8 || password.length > 128) {
            return { success: false, error: { code: null, message: 'Password must be between 8 and 128 characters' } };
        }

        // Name validation
        const nameTrimmed = name.trim();
        if (nameTrimmed.length < 1 || nameTrimmed.length > 100) {
            return { success: false, error: { code: null, message: 'Name must be between 1 and 100 characters' } };
        }
        // Sanitize name - remove control characters
        const nameSanitized = nameTrimmed.replace(/[\x00-\x1F\x7F]/g, '');

        // Invite code validation (optional field)
        let inviteCodeSanitized = null;
        if (inviteCode !== undefined && inviteCode !== null) {
            if (typeof inviteCode !== 'string') {
                return {
                    success: false,
                    error: {
                        code: 'AUTH_REGISTER_INPUT_INVALID',
                        message: 'Invalid invite code format'
                    }
                };
            }
            inviteCodeSanitized = inviteCode;
            // Invite codes should be alphanumeric, reasonable length
            if (inviteCodeSanitized && (inviteCodeSanitized.length > 64 || !/^[A-Za-z0-9_-]*$/.test(inviteCodeSanitized))) {
                return {
                    success: false,
                    error: {
                        code: 'AUTH_REGISTER_INPUT_INVALID',
                        message: 'Invalid invite code format'
                    }
                };
            }
        }

        const authService = getAuthService();
        try {
            const result = await authService.register(emailTrimmed, password, nameSanitized, inviteCodeSanitized, authScope);
            return result;
        } catch (error) {
            return {
                success: false,
                error: {
                    code: typeof error.code === 'string' && error.code ? error.code : null,
                    message: error.message
                }
            };
        }
    });

    ipcMain.handle('auth-logout', async (event, payload = {}) => {
        if (!validateSender(event.senderFrame, 'auth-logout')) {
            throw createIpcSenderRejectedError('auth-logout');
        }
        const authScope = getAuthScopeFromPayload(payload, 'auth-logout');

        const authService = getAuthService();
        const result = await authService.logout(authScope);
        const exactFields = Object.keys(result || {}).sort().join(',');
        const confirmed = exactFields === 'outcome' && result.outcome === 'confirmed-revoked';
        const failed = exactFields === 'error,outcome'
            && result.outcome === 'local-only-failure'
            && result.error
            && typeof result.error === 'object'
            && !Array.isArray(result.error)
            && Object.keys(result.error).sort().join(',') === 'code,message'
            && typeof result.error.code === 'string'
            && result.error.code.length > 0
            && typeof result.error.message === 'string'
            && result.error.message.length > 0;
        if (!confirmed && !failed) {
            throw new Error('auth-logout received an invalid AuthService logout result');
        }
        return result;
    });

    ipcMain.handle('auth-clear-session-state', async (event, payload = {}) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'auth-clear-session-state')) {
            return false;
        }
        const authScope = getAuthScopeFromPayload(payload, 'auth-clear-session-state');

        const authService = getAuthService();

        await authService.clearAuth(authScope);
        return true;
    });

    ipcMain.handle('auth-purge-scoped-data', async (event, payload = {}) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'auth-purge-scoped-data')) {
            throw createIpcSenderRejectedError('auth-purge-scoped-data');
        }
        const authScope = getAuthScopeFromPayload(payload, 'auth-purge-scoped-data');

        const authService = getAuthService();

        // server-profile removal: deletes every sealed auth row for the
        // profile scope. Failures propagate — removal must not continue past them.
        return authService.purgeScopedAuthData(authScope);
    });


    ipcMain.handle('auth-check-session', async (event, payload = {}) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'auth-check-session')) {
            return { status: 'invalid', user: null, token: null, authScope: null };
        }
        const authScope = getAuthScopeFromPayload(payload, 'auth-check-session');

        const authService = getAuthService();
        const status = await authService.checkSession(authScope);
        const valid = status === 'valid';
        return {
            status,
            user: valid ? authService.getUser() : null,
            token: valid ? authService.getToken() : null,
            authScope: authService.getAuthScope()
        };
    });

    for (const [channel, method] of [
        ['auth-await-persistence', 'awaitAuthPersistence'],
        ['auth-retry-persistence', 'retryAuthPersistence']
    ]) {
        ipcMain.handle(channel, async (event, payload) => {
            if (!validateSender(event.senderFrame, channel)) throw createIpcSenderRejectedError(channel);
            validateExactObjectPayload(payload, ['authScope'], channel);
            const authScope = getAuthScopeFromPayload(payload, channel);
            return assertAuthPersistenceStatus(await getAuthService()[method](authScope), authScope);
        });
    }

    ipcMain.handle('auth-local-seal-status', async (event, payload) => {
        if (!validateSender(event.senderFrame, 'auth-local-seal-status')) throw createIpcSenderRejectedError('auth-local-seal-status');
        validateExactObjectPayload(payload, [], 'auth-local-seal-status');
        return assertLocalSealStatus(getAuthService().getLocalSealStatus());
    });

    ipcMain.handle('auth-local-seal-create-passphrase', async (event, payload) => {
        if (!validateSender(event.senderFrame, 'auth-local-seal-create-passphrase')) throw createIpcSenderRejectedError('auth-local-seal-create-passphrase');
        validateExactObjectPayload(payload, ['passphrase'], 'auth-local-seal-create-passphrase');
        if (typeof payload.passphrase !== 'string') throw new Error('auth-local-seal-create-passphrase requires a passphrase string');
        return assertLocalSealResult(await getAuthService().createLocalSealPassphrase(payload.passphrase), 'create');
    });

    ipcMain.handle('auth-local-seal-unlock', async (event, payload) => {
        if (!validateSender(event.senderFrame, 'auth-local-seal-unlock')) throw createIpcSenderRejectedError('auth-local-seal-unlock');
        validateExactObjectPayload(payload, ['passphrase'], 'auth-local-seal-unlock');
        if (typeof payload.passphrase !== 'string') throw new Error('auth-local-seal-unlock requires a passphrase string');
        return assertLocalSealResult(await getAuthService().unlockLocalSeal(payload.passphrase), 'unlock');
    });

    ipcMain.handle('auth-get-state', async (event, payload = {}) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'auth-get-state')) {
            return { isAuthenticated: false, user: null, token: null, authScope: null };
        }
        const authScope = getAuthScopeFromPayload(payload, 'auth-get-state');

        const authService = getAuthService();
        await authService.initialize(authScope);
        return {
            isAuthenticated: authService.isAuthenticated(),
            user: authService.getUser(),
            token: authService.getToken(),
            authScope: authService.getAuthScope()
        };
    });

    // Auto re-login with stored credentials
    ipcMain.handle('auth-auto-relogin', async (event, payload = {}) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'auth-auto-relogin')) {
            return { success: false, reason: 'access-denied' };
        }
        const authScope = getAuthScopeFromPayload(payload, 'auth-auto-relogin');

        const authService = getAuthService();
        return await authService.attemptAutoReLogin(authScope);
    });

    // Get stored email (for form pre-fill) - never returns password to renderer
    ipcMain.handle('auth-get-credentials', async (event, payload = {}) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'auth-get-credentials')) {
            return null;
        }
        const authScope = getAuthScopeFromPayload(payload, 'auth-get-credentials');

        const authService = getAuthService();
        const creds = authService.getStoredCredentials(authScope);
        // Only return email, never password to renderer for security
        return creds ? { email: creds.email, authScope: authService.getAuthScope() } : null;
    });

    // Clear stored credentials
    ipcMain.handle('auth-clear-credentials', async (event, payload = {}) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'auth-clear-credentials')) {
            return { success: false };
        }
        const authScope = getAuthScopeFromPayload(payload, 'auth-clear-credentials');

        const authService = getAuthService();
        authService.clearCredentials(authScope);
        return { success: true };
    });

    return Object.freeze({});
}

module.exports = {
    createAuthIpc
};

const { createLocalSeal } = require('../electron-main/localSeal');
const { isExpectedPreconditionError } = require('../js/client-v2/shared/preconditionErrorCodes.js');
const { isBetterAuthId, parseBetterAuthId, parseOpaqueId } = require('../shared/idFamilyContract.mjs');
const { createHash } = require('node:crypto');
const { safeStorage, net, app } = require('electron');
const log = require('electron-log');
const { safeStorageKeyDurability } = require('../electron-main/safeStorageKeyDurability');
const { SAFE_STORAGE_KEY_LOST } = require('../shared/authPersistenceContract.mjs');

// Environment detection
const isDev = !app.isPackaged;
log.info('[AuthService] Initializing - isDev:', isDev, 'app.isPackaged:', app.isPackaged);

const AUTH_RESPONSE_MAX_BYTES = 256 * 1024;
const AUTH_RESPONSE_HEADERS_TIMEOUT_MS = 10_000;
const AUTH_REQUEST_TOTAL_TIMEOUT_MS = 15_000;
const authRequestFailureCodes = new WeakMap();

function isExpectedAuthTransitionError(error) {
    return error?.code === 'AUTH_REQUEST_ABORTED'
        || error?.code === 'AUTH_TRANSITION_SUPERSEDED';
}

function parseOptionalUserId(value) {
    return value === null || value === undefined ? null : parseBetterAuthId(value);
}

function normalizeAuthScope(authScope = null) {
    if (authScope === null) {
        return null;
    }
    if (!authScope || typeof authScope !== 'object' || Array.isArray(authScope)) {
        throw new Error('[AuthService] authScope is required');
    }
    const fields = Object.keys(authScope).sort();
    if (fields.length !== 2 || fields[0] !== 'serverProfileId' || fields[1] !== 'serverUrl') {
        throw new Error('[AuthService] authScope must be exactly { serverProfileId, serverUrl }');
    }

    const serverProfileId = parseOpaqueId(authScope.serverProfileId, 'authScope.serverProfileId');

    let parsedServerUrl;
    try {
        parsedServerUrl = new URL(String(authScope.serverUrl || '').trim());
    } catch (error) {
        throw new Error('[AuthService] authScope.serverUrl is invalid', { cause: error });
    }
    if (
        !['http:', 'https:'].includes(parsedServerUrl.protocol)
        || !parsedServerUrl.hostname
        || parsedServerUrl.username
        || parsedServerUrl.password
        || parsedServerUrl.pathname !== '/'
        || parsedServerUrl.search
        || parsedServerUrl.hash
    ) {
        throw new Error('[AuthService] authScope.serverUrl must be an HTTP(S) origin');
    }

    const serverUrl = parsedServerUrl.origin;
    const profileStorageScope = `profile:${encodeURIComponent(serverProfileId)}`;
    const originFingerprint = createHash('sha256').update(serverUrl).digest('base64url');
    return {
        storageScope: `${profileStorageScope}:origin:${originFingerprint}`,
        profileStorageScope,
        serverProfileId,
        serverUrl
    };
}

function toPublicAuthScope(scope) {
    if (!scope) return null;
    return {
        serverProfileId: scope.serverProfileId,
        serverUrl: scope.serverUrl
    };
}

function extractAuthCookiePair(setCookieHeaders, cookieName) {
    for (const line of setCookieHeaders) {
        const attributes = String(line).split(';');
        const pair = attributes[0];
        const eq = pair.indexOf('=');
        if (eq === -1) continue;
        const name = pair.slice(0, eq).trim();
        if (name !== cookieName && !name.endsWith(`.${cookieName}`)) continue;
        const value = pair.slice(eq + 1).trim();
        // better-auth clears a cookie by re-setting it with Max-Age=0.
        const cleared = !value || attributes.some((attribute) => {
            const [attrName, attrValue] = attribute.split('=');
            return attrName.trim().toLowerCase() === 'max-age' && Number(attrValue) <= 0;
        });
        return { pair: pair.trim(), cleared };
    }
    return null;
}

/**
 * Make an HTTP request using Electron's net module.
 * Uses the default session's setCertificateVerifyProc configured in main.js,
 * which shows certificate trust dialogs (Accept Once / Trust Permanently / Reject)
 * for self-signed certificates in development mode.
 *
 * @param {string} url - The URL to request
 * @param {Object} options - Request options
 * @param {string} options.method - HTTP method (GET, POST, etc.)
 * @param {Object} options.headers - Request headers
 * @param {string} options.body - Request body (for POST/PUT)
 * @returns {Promise<{ok: boolean, status: number, headers: Object, json: Function}>}
 */
async function makeAuthRequest(url, options = {}) {
    return new Promise((resolve, reject) => {
        const method = options.method || 'GET';
        log.debug(`[AuthService] Making ${method} request to:`, url);

        let request = null;
        let response = null;
        let responseData = [];
        let responseBytes = 0;
        let responseHeaders = {};
        let statusCode = 0;
        let responseHeadersTimeout = null;
        let totalTimeout = null;
        let settled = false;
        const signal = options.signal || null;
        const createRequestAbortedError = () => {
            const error = new Error('Authentication request was superseded');
            error.code = 'AUTH_REQUEST_ABORTED';
            return error;
        };
        const onSignalAbort = () => {
            rejectOnce(createRequestAbortedError(), true);
        };

        const clearTimers = () => {
            clearTimeout(responseHeadersTimeout);
            clearTimeout(totalTimeout);
            responseHeadersTimeout = null;
            totalTimeout = null;
            signal?.removeEventListener?.('abort', onSignalAbort);
        };
        const detachResponseListeners = () => {
            if (!response || typeof response.removeListener !== 'function') return;
            response.removeListener('data', onResponseData);
            response.removeListener('end', onResponseEnd);
            response.removeListener('error', onResponseError);
            response.removeListener('aborted', onResponseAborted);
        };
        const rejectOnce = (error, abortRequest = false) => {
            if (settled) return;
            settled = true;
            clearTimers();
            detachResponseListeners();
            responseData = [];
            if (abortRequest && request && typeof request.abort === 'function') {
                try {
                    request.abort();
                } catch (abortError) {
                    reject(new AggregateError([error, abortError], 'Authentication request failed and could not be aborted'));
                    return;
                }
            }
            reject(error);
        };
        const resolveOnce = (value) => {
            if (settled) return;
            settled = true;
            clearTimers();
            detachResponseListeners();
            responseData = [];
            resolve(value);
        };
        const responseLimitError = () => {
            const error = new Error(`Authentication response exceeded ${AUTH_RESPONSE_MAX_BYTES}-byte limit`);
            error.code = 'AUTH_RESPONSE_TOO_LARGE';
            return error;
        };

        function onResponseData(chunk) {
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (responseBytes + bytes.length > AUTH_RESPONSE_MAX_BYTES) {
                rejectOnce(responseLimitError(), true);
                return;
            }
            responseBytes += bytes.length;
            responseData.push(bytes);
        }

        function onResponseEnd() {
            const body = Buffer.concat(responseData, responseBytes).toString('utf8');
            const result = {
                ok: statusCode >= 200 && statusCode < 300,
                status: statusCode,
                headers: {
                    get: (name) => {
                        const headerValue = responseHeaders[name.toLowerCase()];
                        return Array.isArray(headerValue) ? headerValue[0] : headerValue;
                    }
                },
                getSetCookie: () => {
                    const raw = responseHeaders['set-cookie'];
                    if (!raw) return [];
                    return Array.isArray(raw) ? raw : [raw];
                },
                json: async () => {
                    try {
                        return JSON.parse(body);
                    } catch (error) {
                        log.error('[AuthService] Failed to parse JSON response:', error.message);
                        throw new Error('Invalid JSON response');
                    }
                },
                text: async () => body
            };
            resolveOnce(result);
        }

        function onResponseError(error) {
            rejectOnce(error);
        }

        function onResponseAborted() {
            const error = new Error('Authentication response was aborted');
            error.code = 'AUTH_RESPONSE_ABORTED';
            rejectOnce(error);
        }

        if (signal?.aborted) {
            rejectOnce(createRequestAbortedError());
            return;
        }
        signal?.addEventListener?.('abort', onSignalAbort, { once: true });

        try {
            const requestOptions = { method, url };
            if (options.redirect) requestOptions.redirect = options.redirect;
            if (typeof options.useSessionCookies === 'boolean') {
                requestOptions.useSessionCookies = options.useSessionCookies;
            }
            request = net.request(requestOptions);

            request.once('response', (incomingResponse) => {
                if (settled) return;
                if (responseHeadersTimeout !== null) {
                    clearTimeout(responseHeadersTimeout);
                    responseHeadersTimeout = null;
                }
                response = incomingResponse;
                statusCode = response.statusCode;
                responseHeaders = response.headers;

                const rawContentLength = responseHeaders['content-length'];
                const contentLengthValue = Array.isArray(rawContentLength)
                    ? rawContentLength[0]
                    : rawContentLength;
                if (contentLengthValue !== undefined && /^\d+$/.test(String(contentLengthValue).trim())) {
                    const declaredBytes = Number(contentLengthValue);
                    if (Number.isSafeInteger(declaredBytes) && declaredBytes > AUTH_RESPONSE_MAX_BYTES) {
                        rejectOnce(responseLimitError(), true);
                        return;
                    }
                }

                response.on('data', onResponseData);
                response.once('end', onResponseEnd);
                response.once('error', onResponseError);
                response.once('aborted', onResponseAborted);
            });

            request.once('error', (error) => {
                if (/certificate|net::ERR_CERT_/i.test(error.message)) {
                    const rejected = new Error(`Certificate validation failed: ${error.message}. The server certificate may have been rejected.`, { cause: error });
                    authRequestFailureCodes.set(rejected, 'AUTH_SERVER_CERTIFICATE_REJECTED');
                    rejectOnce(rejected);
                    return;
                }
                authRequestFailureCodes.set(error, 'AUTH_SERVER_UNREACHABLE');
                rejectOnce(error);
            });

            if (options.headers) {
                for (const [key, value] of Object.entries(options.headers)) {
                    request.setHeader(key, value);
                }
            }

            responseHeadersTimeout = setTimeout(() => {
                const error = new Error(
                    `Authentication request timed out waiting for response headers after ${AUTH_RESPONSE_HEADERS_TIMEOUT_MS}ms`
                );
                error.code = 'AUTH_RESPONSE_HEADERS_TIMEOUT';
                rejectOnce(error, true);
            }, AUTH_RESPONSE_HEADERS_TIMEOUT_MS);
            totalTimeout = setTimeout(() => {
                const error = new Error(`Authentication request timed out after ${AUTH_REQUEST_TOTAL_TIMEOUT_MS}ms`);
                error.code = 'AUTH_REQUEST_TIMEOUT';
                rejectOnce(error, true);
            }, AUTH_REQUEST_TOTAL_TIMEOUT_MS);
            responseHeadersTimeout.unref?.();
            totalTimeout.unref?.();

            if (options.body) {
                request.write(options.body);
            }
            request.end();
        } catch (error) {
            rejectOnce(error, true);
        }
    });
}

class AuthService {
    constructor() {
        this.tokenKey = 'speakeasy-auth-token';
        this.userKey = 'speakeasy-user-data';
        this.credentialsKey = 'speakeasy-auth-credentials';
        this.activeUserKey = 'speakeasy-auth-active-user';
        this.trustDeviceKey = 'speakeasy-auth-two-factor-trust';
        this._token = null;
        this._user = null;
        this._initialized = false;
        this._authScope = null;
        this._localSeal = createLocalSeal({ safeStorage, getDb: () => global.db });
        this._verifiedSessionContext = null;
        // Abandoned challenges are overwritten by the next login for this scope or expire server-side.
        this._pendingTwoFactorCookies = new Map();
        this._transitionGeneration = 0;
        this._activeTransition = null;
        this._desktopSocialTransitionLeases = new WeakMap();
        this._pendingAuthRows = new Map();
        this._pendingAuthRowsCommit = null;
        this._authPersistenceFailure = null;
        this._storedSessionOutcome = null;
        this._unreadableAuthRowFamilies = new Set();
    }

    _serverKeysForScope(authScope) {
        const normalizedScope = normalizeAuthScope(authScope);
        if (!normalizedScope) {
            throw new Error('[AuthService] server profile auth scope is required');
        }
        return {
            scope: normalizedScope,
            activeUserKey: `${this.activeUserKey}::${normalizedScope.storageScope}`,
            legacyTrustDeviceKey: `${this.trustDeviceKey}::${normalizedScope.storageScope}`
        };
    }

    _trustDeviceKeyForEmail(serverKeys, email) {
        return `${this.trustDeviceKey}::${serverKeys.scope.storageScope}::email:${createHash('sha256').update(email.trim().toLowerCase()).digest('hex')}`;
    }

    _accountKeysForScope(normalizedScope, userId) {
        if (!normalizedScope?.storageScope || !normalizedScope?.serverProfileId || !normalizedScope?.serverUrl) {
            throw new Error('[AuthService] account-scoped auth storage requires a normalized server profile scope');
        }
        const normalizedUserId = parseOptionalUserId(userId);
        if (!normalizedUserId) {
            throw new Error('[AuthService] account-scoped auth storage requires user.id');
        }
        const accountScope = `${normalizedScope.storageScope}::user:${normalizedUserId}`;
        return {
            scope: normalizedScope,
            userId: normalizedUserId,
            accountScope,
            tokenKey: `${this.tokenKey}::${accountScope}`,
            userKey: `${this.userKey}::${accountScope}`,
            credentialsKey: `${this.credentialsKey}::${accountScope}`
        };
    }

    getAuthScope() {
        return toPublicAuthScope(this._authScope);
    }

    _invalidateVerifiedSession() {
        this._verifiedSessionContext = null;
    }

    _invalidateAuthTransition() {
        this._transitionGeneration += 1;
        const activeTransition = this._activeTransition;
        this._activeTransition = null;
        activeTransition?.abortController.abort();
    }

    _isAuthTransitionCurrent(transition) {
        return Boolean(
            transition
            && this._activeTransition === transition
            && transition.generation === this._transitionGeneration
            && transition.storageScope === this._authScope?.storageScope
            && transition.serverProfileId === this._authScope?.serverProfileId
            && transition.serverUrl === this._authScope?.serverUrl
            && transition.abortController.signal.aborted !== true
        );
    }

    _assertAuthTransition(transition, operation) {
        if (this._isAuthTransitionCurrent(transition)) {
            return;
        }
        const error = new Error(`[AuthService] ${operation} was superseded by a newer auth transition`);
        error.code = 'AUTH_TRANSITION_SUPERSEDED';
        throw error;
    }

    _beginAuthTransition(authScope) {
        const serverKeys = this._activateScope(authScope);
        this._invalidateAuthTransition();
        const transition = Object.freeze({
            generation: this._transitionGeneration,
            storageScope: serverKeys.scope.storageScope,
            serverProfileId: serverKeys.scope.serverProfileId,
            serverUrl: serverKeys.scope.serverUrl,
            abortController: new AbortController()
        });
        this._activeTransition = transition;
        return Object.freeze({ serverKeys, transition });
    }

    _markVerifiedSession(serverKeys, user) {
        const userId = parseOptionalUserId(user?.id);
        if (!userId) {
            throw new Error('[AuthService] verified session requires user.id');
        }
        this._verifiedSessionContext = Object.freeze({
            authServerProfileId: serverKeys.scope.serverProfileId,
            authServerUrl: serverKeys.scope.serverUrl,
            userId
        });
        this._storedSessionOutcome = null;
    }

    getVerifiedSessionContext() {
        return this._verifiedSessionContext;
    }

    getLocalAccountContext() {
        if (!this._authScope) return null;
        const userId = this._readActiveUserId(this._authScope);
        return userId ? { authServerProfileId: this._authScope.serverProfileId, userId } : null;
    }

    async verifyE2eeStorageScope(serverProfileId) {
        const context = this._verifiedSessionContext;
        const transition = this._activeTransition;
        if (!context || !this._isAuthTransitionCurrent(transition) || !this._token) return { status: 'unavailable' };
        let response;
        try {
            response = await makeAuthRequest(`${transition.serverUrl}/api/server/metadata`, {
                method: 'GET',
                headers: { Authorization: `Bearer ${this._token}` },
                signal: transition.abortController.signal
            });
        } catch (_error) {
            this._assertAuthTransition(transition, 'E2EE scope verification');
            return { status: 'unavailable' };
        }
        this._assertAuthTransition(transition, 'E2EE scope verification response');
        if (this._verifiedSessionContext !== context) return { status: 'unavailable' };
        if (!response.ok) return { status: 'unavailable' };
        const metadata = await response.json();
        this._assertAuthTransition(transition, 'E2EE scope verification body');
        if (this._verifiedSessionContext !== context) return { status: 'unavailable' };
        return { status: metadata?.server?.e2ee?.serverProfileId === serverProfileId ? 'ok' : 'mismatch' };
    }

    getStoredSessionOutcome() {
        return this._storedSessionOutcome;
    }

    _readActiveUserId(normalizedScope) {
        const activeUserId = this.getSecureData(`${this.activeUserKey}::${normalizedScope.storageScope}`);
        return parseOptionalUserId(activeUserId);
    }

    _writeActiveUserId(serverKeys, userId) {
        const normalizedUserId = parseOptionalUserId(userId);
        if (!normalizedUserId) {
            throw new Error('[AuthService] active auth account requires user.id');
        }
        this.setSecureData(serverKeys.activeUserKey, normalizedUserId);
    }

    _deleteActiveUserId(serverKeys) {
        this.deleteSecureData(serverKeys.activeUserKey);
    }

    _loadStoredSession(serverKeys) {
        this._storedSessionOutcome = null;
        const activeUserRow = this._readSealedAuthRow(serverKeys.activeUserKey);
        if (activeUserRow.status === 'unreadable') {
            this._storedSessionOutcome = SAFE_STORAGE_KEY_LOST;
            return false;
        }
        const activeUserId = parseOptionalUserId(activeUserRow.value);
        if (!activeUserId) {
            return false;
        }
        const accountKeys = this._accountKeysForScope(serverKeys.scope, activeUserId);
        const tokenRow = this._readSealedAuthRow(accountKeys.tokenKey);
        const userRow = this._readSealedAuthRow(accountKeys.userKey);
        if (tokenRow.status === 'unreadable' || userRow.status === 'unreadable') {
            this._storedSessionOutcome = SAFE_STORAGE_KEY_LOST;
            return false;
        }
        const savedToken = tokenRow.value;
        const savedUser = userRow.value;

        if (savedToken && savedUser) {
            this._token = savedToken;
            this._user = JSON.parse(savedUser);
            if (parseOptionalUserId(this._user?.id) !== activeUserId) {
                throw new Error('[AuthService] stored active account user.id does not match active pointer');
            }
            log.info('[AuthService] Restored stored session from secure storage', {
                storageScope: this._authScope.storageScope,
                serverProfileId: this._authScope.serverProfileId,
                userId: activeUserId
            });
            return true;
        }

        return false;
    }

    async initialize(authScope) {
        const serverKeys = this._serverKeysForScope(authScope);
        const scopeChanged = this._authScope?.storageScope !== serverKeys.scope.storageScope;
        if (this._initialized && !scopeChanged) return;
        this._invalidateAuthTransition();
        this._invalidateVerifiedSession();

        try {
            this._authScope = serverKeys.scope;
            this._token = null;
            this._user = null;

             this._purgePlaintextEntries();

            // Load only rows bound to this exact server profile and origin.
            this._loadStoredSession(serverKeys);

            this._initialized = true;
        } catch (error) {
            log.error('Failed to initialize auth service:', error);
            this._initialized = false;
            this._invalidateVerifiedSession();
            throw error;
        }
    }

    _activateScope(authScope) {
        const serverKeys = this._serverKeysForScope(authScope);
        if (this._authScope?.storageScope !== serverKeys.scope.storageScope) {
            this._invalidateAuthTransition();
            this._invalidateVerifiedSession();
            this._token = null;
            this._user = null;
            this._authScope = serverKeys.scope;
            this._loadStoredSession(serverKeys);
            return serverKeys;
        }
        this._authScope = serverKeys.scope;
        return serverKeys;
    }

    _authRequestHeaders(serverKeys, headers = {}) {
        return {
            ...headers,
            Origin: serverKeys.scope.serverUrl
        };
    }

    async exchangeDesktopSocialOAuth(payload, authScope = null) {
        const expectedFields = ['code', 'codeVerifier', 'redirectUri'];
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw new Error('Desktop social exchange requires an object payload');
        }
        const actualFields = Object.keys(payload).sort();
        if (
            actualFields.length !== expectedFields.length
            || actualFields.some((field, index) => field !== expectedFields[index])
        ) {
            throw new Error('Desktop social exchange payload fields are invalid');
        }
        const code = String(payload.code || '');
        const redirectUri = String(payload.redirectUri || '');
        const codeVerifier = String(payload.codeVerifier || '');
        if (!/^[A-Za-z0-9_-]{43}$/.test(code)) {
            throw new Error('Desktop social exchange code is invalid');
        }
        if (!/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)) {
            throw new Error('Desktop social exchange verifier is invalid');
        }
        const { serverKeys, transition } = this._beginAuthTransition(authScope);
        const serverOrigin = serverKeys.scope.serverUrl;

        const response = await makeAuthRequest(`${serverOrigin}/auth/desktop/social/exchange`, {
            method: 'POST',
            redirect: 'error',
            useSessionCookies: false,
            headers: {
                Origin: serverOrigin,
                'Content-Type': 'application/json',
                Accept: 'application/json'
            },
            body: JSON.stringify({ code, redirectUri, codeVerifier }),
            signal: transition.abortController.signal
        });
        this._assertAuthTransition(transition, 'desktop social exchange response');
        const data = await response.json().catch(() => ({}));
        this._assertAuthTransition(transition, 'desktop social exchange body');
        if (!response.ok) {
            throw new Error(
                typeof data?.error === 'string' && data.error
                    ? data.error
                    : 'Desktop social exchange failed'
            );
        }
        if (
            !data
            || typeof data !== 'object'
            || Array.isArray(data)
            || Object.keys(data).sort().join(',') !== 'status,token,user'
            || data.status !== 'completed'
            || typeof data.token !== 'string'
            || !data.token.trim()
            || !data.user
            || typeof data.user !== 'object'
            || Array.isArray(data.user)
        ) {
            throw new Error('Desktop social exchange returned an invalid response');
        }
        const verifiedSession = Object.freeze({
            status: 'completed',
            token: data.token,
            user: Object.freeze({ ...data.user })
        });
        this._assertAuthTransition(transition, 'desktop social exchange lease recording');
        this._desktopSocialTransitionLeases.set(verifiedSession, transition);
        return verifiedSession;
    }
    persistDesktopSocialOAuthSession(verifiedSession, authScope) {
        if (
            !verifiedSession
            || typeof verifiedSession !== 'object'
            || Array.isArray(verifiedSession)
            || Object.keys(verifiedSession).sort().join(',') !== 'status,token,user'
            || verifiedSession.status !== 'completed'
            || typeof verifiedSession.token !== 'string'
            || !verifiedSession.token.trim()
            || !verifiedSession.user
            || typeof verifiedSession.user !== 'object'
            || Array.isArray(verifiedSession.user)
        ) {
            throw new Error('Desktop social session persistence requires a verified exchange result');
        }
        const serverKeys = this._serverKeysForScope(authScope);
        const transition = this._desktopSocialTransitionLeases.get(verifiedSession);
        this._assertAuthTransition(transition, 'desktop social session persistence');
        if (transition.storageScope !== serverKeys.scope.storageScope) {
            throw new Error('[AuthService] desktop social session scope does not match its verified exchange');
        }
        this._persistAuthenticatedSession(verifiedSession, authScope, serverKeys, {}, transition);
        this._assertAuthTransition(transition, 'desktop social session lease cleanup');
        this._desktopSocialTransitionLeases.delete(verifiedSession);
        return Object.freeze({ status: 'completed' });
    }


    async login(email, password, rememberMe = false, authScope) {
        const { serverKeys, transition } = this._beginAuthTransition(authScope);
        const url = `${serverKeys.scope.serverUrl}/api/auth/sign-in/email`;
        log.info('[AuthService] login called, URL:', url);
        try {
            log.info('[AuthService] Sending request via electron.net...');
            const loginHeaders = this._authRequestHeaders(serverKeys, {
                'Content-Type': 'application/json'
            });
            const slotKey = this._trustDeviceKeyForEmail(serverKeys, email);
            const accountTrust = this.getSecureData(slotKey);
            const legacyTrust = accountTrust ? null : this.getSecureData(serverKeys.legacyTrustDeviceKey);
            const trustCookie = accountTrust ?? legacyTrust;
            if (trustCookie) loginHeaders.Cookie = trustCookie;
            const response = await makeAuthRequest(url, {
                method: 'POST',
                headers: loginHeaders,
                body: JSON.stringify({ email, password }),
                signal: transition.abortController.signal
            });
            this._assertAuthTransition(transition, 'login response');
            log.info('[AuthService] Response status:', response.status);

            const text = await response.text();
            let data;
            try { data = JSON.parse(text); } catch (cause) {
                const error = new Error('Sign-in server is unavailable', { cause });
                error.code = response.status === 429 ? 'AUTH_RATE_LIMITED' : 'AUTH_SERVER_UNAVAILABLE';
                throw error;
            }
            this._assertAuthTransition(transition, 'login response body');

            if (!response.ok) {
                const code = response.status === 429 ? 'AUTH_RATE_LIMITED' : response.status >= 500 ? 'AUTH_SERVER_UNAVAILABLE' : data.code === 'ACCOUNT_INACTIVE' ? 'ACCOUNT_INACTIVE' : 'AUTH_CREDENTIALS_REJECTED';
                const error = new Error(typeof data.message === 'string' && data.message.trim() ? data.message : 'Sign-in failed');
                error.code = code;
                throw error;
            }

            const bearerToken = data.token;

            this._captureTrustDeviceCookie(response, { slotKey, legacyKey: legacyTrust ? serverKeys.legacyTrustDeviceKey : null }, transition);

            if (data?.twoFactorRedirect === true) {
                const twoFactorCookie = extractAuthCookiePair(response.getSetCookie(), 'two_factor');
                if (!twoFactorCookie || twoFactorCookie.cleared) {
                    throw new Error('Two-factor challenge did not return a correlation cookie');
                }
                this._assertAuthTransition(transition, 'two-factor challenge persistence');
                this._pendingTwoFactorCookies.set(serverKeys.scope.storageScope, { cookiePair: twoFactorCookie.pair, trustSlotKey: slotKey });
                return {
                    success: false,
                    twoFactorRequired: true,
                    twoFactorMethods: Array.isArray(data.twoFactorMethods) ? data.twoFactorMethods : [],
                    authScope: toPublicAuthScope(serverKeys.scope)
                };
            }

            if (!bearerToken) {
                const failureCode = typeof data?.code === 'string' ? data.code.trim() : '';
                const failureStatus = typeof data?.status === 'string' ? data.status.trim() : '';
                const failureMessage = typeof data?.message === 'string' && data.message.trim()
                    ? data.message.trim()
                    : 'Login succeeded without a bearer token';
                const detailSuffix = [
                    failureCode || null,
                    failureStatus || null
                ].filter(Boolean).join(' / ');

                throw new Error(
                    detailSuffix
                        ? `${failureMessage} [${detailSuffix}]`
                        : failureMessage
                );
            }

            const persisted = this._persistAuthenticatedSession(
                data,
                authScope,
                serverKeys,
                { rememberMe, email, password },
                transition
            );

            log.info('[AuthService] User logged in successfully');

            return persisted;
        } catch (cause) {
            const failureCode = authRequestFailureCodes.get(cause) ?? (['AUTH_REQUEST_TIMEOUT', 'AUTH_RESPONSE_HEADERS_TIMEOUT', 'AUTH_RESPONSE_ABORTED'].includes(cause.code) ? 'AUTH_SERVER_UNREACHABLE' : null);
            const error = failureCode ? Object.assign(new Error(failureCode === 'AUTH_SERVER_CERTIFICATE_REJECTED' ? 'Server certificate was rejected' : 'Sign-in server cannot be reached', { cause }), { code: failureCode }) : cause;
            const writeLog = (isExpectedAuthTransitionError(error) || isExpectedPreconditionError(error)) ? log.debug.bind(log) : log.error.bind(log);
            writeLog('[AuthService] Login error:', error.message);
            writeLog('[AuthService] Error name:', error.name);
            if (error.cause) {
                writeLog('[AuthService] Cause code:', error.cause.code);
                writeLog('[AuthService] Cause message:', error.cause.message);
            }
            throw error;
        }
    }

    async register(email, password, name, inviteCode = null, authScope) {
        const { serverKeys, transition } = this._beginAuthTransition(authScope);
        try {
            const body = { email, password, name };
            if (inviteCode) {
                body.inviteCode = inviteCode;
            }

            const response = await makeAuthRequest(`${serverKeys.scope.serverUrl}/api/auth/sign-up/email`, {
                method: 'POST',
                headers: this._authRequestHeaders(serverKeys, {
                    'Content-Type': 'application/json'
                }),
                body: JSON.stringify(body),
                signal: transition.abortController.signal
            });
            this._assertAuthTransition(transition, 'registration response');

            if (!response.ok) {
                const errorBody = await response.json();
                this._assertAuthTransition(transition, 'registration error response');
                const message = typeof errorBody?.message === 'string' && errorBody.message.trim()
                    ? errorBody.message
                    : 'Registration failed';
                const registrationError = new Error(message);
                const code = typeof errorBody?.code === 'string' ? errorBody.code.trim() : '';
                if (code) {
                    registrationError.code = code;
                }
                throw registrationError;
            }

            const data = await response.json();
            this._assertAuthTransition(transition, 'registration response body');

            const bearerToken = data.token;

            // Auto-login after registration if token provided
            if (bearerToken) {
                this._persistAuthenticatedSession(data, authScope, serverKeys, {}, transition);
            }

            log.info('[AuthService] User registered successfully');

            return {
                success: true,
                user: data.user,
                message: typeof data.message === 'string' ? data.message : null,
                token: bearerToken,
                authScope: toPublicAuthScope(serverKeys.scope)
            };
        } catch (error) {
            const writeLog = isExpectedAuthTransitionError(error) ? log.debug.bind(log) : log.error.bind(log);
            writeLog('Registration error:', error);
            throw error;
        }
    }

    _persistAuthenticatedSession(
        data,
        authScope,
        serverKeys,
        { rememberMe = false, email = null, password = null } = {},
        transition
    ) {
        this._assertAuthTransition(transition, 'authenticated session persistence');
        const bearerToken = data.token;
        const user = data.user;
        const accountKeys = this._accountKeysForScope(serverKeys.scope, user?.id);

        this._assertAuthTransition(transition, 'authenticated token persistence');
        this.setSecureData(accountKeys.tokenKey, bearerToken);
        this._assertAuthTransition(transition, 'authenticated user persistence');
        this.setSecureData(accountKeys.userKey, JSON.stringify(user));
        this._assertAuthTransition(transition, 'active authenticated account persistence');
        this._writeActiveUserId(serverKeys, accountKeys.userId);

        if (rememberMe && email && password) {
            this._assertAuthTransition(transition, 'remembered credential persistence');
            this.storeCredentials(email, password, authScope, {
                userId: accountKeys.userId,
                transition
            });
        }

        this._assertAuthTransition(transition, 'authenticated token commit');
        this._token = bearerToken;
        this._assertAuthTransition(transition, 'authenticated user commit');
        this._user = user;
        this._assertAuthTransition(transition, 'verified session commit');
        this._markVerifiedSession(serverKeys, user);
        return {
            success: true,
            user,
            token: bearerToken,
            authScope: toPublicAuthScope(serverKeys.scope)
        };
    }

    _captureTrustDeviceCookie(response, trustSlot, transition) {
        const trustCookie = extractAuthCookiePair(response.getSetCookie(), 'trust_device');
        if (!trustCookie) {
            return;
        }
        this._assertAuthTransition(transition, 'trust-device cookie persistence');
        if (trustCookie.cleared) {
            this.deleteSecureData(trustSlot.slotKey);
            return;
        }
        if (this.setSecureData(trustSlot.slotKey, trustCookie.pair) && trustSlot.legacyKey) this.deleteSecureData(trustSlot.legacyKey);
    }

    _twoFactorRequestHeaders(serverKeys) {
        const headers = this._authRequestHeaders(serverKeys, { 'Content-Type': 'application/json' });
        const cookiePair = this._pendingTwoFactorCookies.get(serverKeys.scope.storageScope)?.cookiePair;
        if (cookiePair) {
            headers.Cookie = cookiePair;
        }
        return headers;
    }

    async verifyTwoFactor(code, method, trustDevice = false, authScope) {
        const { serverKeys, transition } = this._beginAuthTransition(authScope);
        const endpoint = method === 'otp' ? 'verify-otp'
            : method === 'backupCode' ? 'verify-backup-code'
            : 'verify-totp';
        const response = await makeAuthRequest(`${serverKeys.scope.serverUrl}/api/auth/two-factor/${endpoint}`, {
            method: 'POST',
            headers: this._twoFactorRequestHeaders(serverKeys),
            body: JSON.stringify({ code, trustDevice: trustDevice === true }),
            signal: transition.abortController.signal
        });
        this._assertAuthTransition(transition, 'two-factor verification response');
        if (!response.ok) {
            const error = await response.json();
            this._assertAuthTransition(transition, 'two-factor verification error response');
            throw new Error(error.message || 'Two-factor verification failed');
        }
        const data = await response.json();
        this._assertAuthTransition(transition, 'two-factor verification response body');
        if (!data.token) {
            throw new Error('Two-factor verification succeeded without a bearer token');
        }
        const pending = this._pendingTwoFactorCookies.get(serverKeys.scope.storageScope);
        if (pending) this._captureTrustDeviceCookie(response, { slotKey: pending.trustSlotKey, legacyKey: null }, transition);
        const persisted = this._persistAuthenticatedSession(data, authScope, serverKeys, {}, transition);
        this._assertAuthTransition(transition, 'two-factor challenge cleanup');
        this._pendingTwoFactorCookies.delete(serverKeys.scope.storageScope);
        log.info('[AuthService] Two-factor verification completed');
        return persisted;
    }

    async sendTwoFactorOtp(authScope) {
        const { serverKeys, transition } = this._beginAuthTransition(authScope);
        const response = await makeAuthRequest(`${serverKeys.scope.serverUrl}/api/auth/two-factor/send-otp`, {
            method: 'POST',
            headers: this._twoFactorRequestHeaders(serverKeys),
            body: JSON.stringify({}),
            signal: transition.abortController.signal
        });
        this._assertAuthTransition(transition, 'two-factor OTP response');
        if (!response.ok) {
            const error = await response.json();
            this._assertAuthTransition(transition, 'two-factor OTP error response');
            throw new Error(error.message || 'Failed to send verification code');
        }
        return { success: true };
    }

    async enrollTwoFactor(password, authScope) {
        const { serverKeys, transition } = this._beginAuthTransition(authScope);
        const token = this._token;
        if (!token) {
            throw new Error('Two-factor enrollment requires an authenticated session');
        }
        const response = await makeAuthRequest(`${serverKeys.scope.serverUrl}/api/auth/two-factor/enable`, {
            method: 'POST',
            headers: this._authRequestHeaders(serverKeys, {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            }),
            body: JSON.stringify({ password }),
            signal: transition.abortController.signal
        });
        this._assertAuthTransition(transition, 'two-factor enrollment response');
        if (!response.ok) {
            const error = await response.json();
            this._assertAuthTransition(transition, 'two-factor enrollment error response');
            throw new Error(error.message || 'Failed to enable two-factor');
        }
        const data = await response.json();
        this._assertAuthTransition(transition, 'two-factor enrollment response body');
        if (typeof data?.totpURI !== 'string' || !data.totpURI || !Array.isArray(data?.backupCodes)) {
            throw new Error('[AuthService] Enable two-factor response is missing totpURI or backupCodes');
        }
        log.info('[AuthService] Two-factor enrollment started');
        return { success: true, totpURI: data.totpURI, backupCodes: data.backupCodes };
    }

    async confirmTwoFactorEnrollment(code, authScope) {
        const { serverKeys, transition } = this._beginAuthTransition(authScope);
        const token = this._token;
        if (!token) {
            throw new Error('Two-factor enrollment confirmation requires an authenticated session');
        }
        const response = await makeAuthRequest(`${serverKeys.scope.serverUrl}/api/auth/two-factor/verify-totp`, {
            method: 'POST',
            headers: this._authRequestHeaders(serverKeys, {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            }),
            body: JSON.stringify({ code }),
            signal: transition.abortController.signal
        });
        this._assertAuthTransition(transition, 'two-factor enrollment confirmation response');
        if (!response.ok) {
            const error = await response.json();
            this._assertAuthTransition(transition, 'two-factor enrollment confirmation error response');
            throw new Error(error.message || 'Incorrect verification code');
        }
        const data = await response.json();
        this._assertAuthTransition(transition, 'two-factor enrollment confirmation response body');
        if (!data.token) {
            throw new Error('Two-factor enrollment confirmation succeeded without a bearer token');
        }
        const persisted = this._persistAuthenticatedSession(
            { ...data, user: { ...data.user, twoFactorEnabled: true } },
            authScope,
            serverKeys,
            {},
            transition
        );
        log.info('[AuthService] Two-factor enrollment confirmed');
        return persisted;
    }

    async disableTwoFactor(password, authScope) {
        const { serverKeys, transition } = this._beginAuthTransition(authScope);
        const token = this._token;
        if (!token) {
            throw new Error('Two-factor disable requires an authenticated session');
        }
        const response = await makeAuthRequest(`${serverKeys.scope.serverUrl}/api/auth/two-factor/disable`, {
            method: 'POST',
            headers: this._authRequestHeaders(serverKeys, {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            }),
            body: JSON.stringify({ password }),
            signal: transition.abortController.signal
        });
        this._assertAuthTransition(transition, 'two-factor disable response');
        if (!response.ok) {
            const error = await response.json();
            this._assertAuthTransition(transition, 'two-factor disable error response');
            throw new Error(error.message || 'Failed to disable two-factor');
        }
        const data = await response.json();
        this._assertAuthTransition(transition, 'two-factor disable response body');
        if (!data.token) {
            throw new Error('Two-factor disable succeeded without a bearer token');
        }
        const persisted = this._persistAuthenticatedSession(
            { ...data, user: { ...data.user, twoFactorEnabled: false } },
            authScope,
            serverKeys,
            {},
            transition
        );
        log.info('[AuthService] Two-factor disabled');
        return persisted;
    }

    async logout(authScope) {
        const { serverKeys, transition } = this._beginAuthTransition(authScope);
        const revokedToken = this._token;

        this._assertAuthTransition(transition, 'logout local cleanup');
        this._clearAuthState(serverKeys);
        if (!revokedToken) {
            return Object.freeze({ outcome: 'confirmed-revoked' });
        }

        const retirementAbortController = new AbortController();
        try {
            const response = await makeAuthRequest(`${serverKeys.scope.serverUrl}/api/auth/sign-out`, {
                method: 'POST',
                headers: this._authRequestHeaders(serverKeys, {
                    'Authorization': `Bearer ${revokedToken}`
                }),
                signal: retirementAbortController.signal
            });
            if (!response.ok) {
                const error = new Error(`Remote session revocation failed with HTTP ${response.status}`);
                error.code = 'AUTH_LOGOUT_HTTP_STATUS';
                throw error;
            }
            const result = await response.json();
            if (
                !result
                || typeof result !== 'object'
                || Array.isArray(result)
                || Object.keys(result).sort().join(',') !== 'success'
                || result.success !== true
            ) {
                const error = new Error('Remote session revocation returned an invalid success response');
                error.code = 'AUTH_LOGOUT_INVALID_RESPONSE';
                throw error;
            }

            const sessionResponse = await makeAuthRequest(`${serverKeys.scope.serverUrl}/api/auth/get-session`, {
                method: 'GET',
                headers: this._authRequestHeaders(serverKeys, {
                    'Authorization': `Bearer ${revokedToken}`
                }),
                signal: retirementAbortController.signal
            });
            if (!sessionResponse.ok) {
                const error = new Error(`Remote session revocation verification failed with HTTP ${sessionResponse.status}`);
                error.code = 'AUTH_LOGOUT_VERIFY_HTTP_STATUS';
                throw error;
            }
            const session = await sessionResponse.json();
            if (session !== null) {
                const error = new Error('Remote session remained active after revocation');
                error.code = 'AUTH_LOGOUT_SESSION_STILL_ACTIVE';
                throw error;
            }
            return Object.freeze({ outcome: 'confirmed-revoked' });
        } catch (error) {
            const code = typeof error?.code === 'string' && error.code.trim()
                ? error.code.trim()
                : 'AUTH_LOGOUT_REMOTE_FAILURE';
            const message = typeof error?.message === 'string' && error.message.trim()
                ? error.message.trim()
                : 'Remote session revocation failed';
            return Object.freeze({
                outcome: 'local-only-failure',
                error: Object.freeze({ code, message })
            });
        }
    }

    async checkSession(authScope) {
        const { serverKeys, transition } = this._beginAuthTransition(authScope);
        const token = this._token;
        if (!token) {
            this._assertAuthTransition(transition, 'empty session verification');
            this._invalidateVerifiedSession();
            return 'invalid';
        }
        let response;
        try {
            response = await makeAuthRequest(`${serverKeys.scope.serverUrl}/api/auth/get-session`, {
                method: 'GET',
                headers: this._authRequestHeaders(serverKeys, { Authorization: `Bearer ${token}` }),
                signal: transition.abortController.signal
            });
        } catch (error) {
            this._assertAuthTransition(transition, 'session verification request');
            log.debug('Session verification unavailable:', error);
            this._invalidateVerifiedSession();
            return 'unavailable';
        }
        this._assertAuthTransition(transition, 'session verification response');
        if (response.status === 401) {
            this._clearRejectedSession(serverKeys);
            return 'invalid';
        }
        if (!response.ok) {
            log.debug('checkSession: non-OK status', response.status);
            this._invalidateVerifiedSession();
            return 'unavailable';
        }
        let data;
        try {
            data = await response.json();
        } catch (error) {
            this._assertAuthTransition(transition, 'session verification response body');
            log.debug('Session verification response unavailable:', error);
            this._invalidateVerifiedSession();
            return 'unavailable';
        }
        this._assertAuthTransition(transition, 'session verification response body');
        if (data === null || (isPlainSessionObject(data) && (data.user === undefined || data.user === null))) {
            this._clearRejectedSession(serverKeys);
            return 'invalid';
        }
        if (!isPlainSessionObject(data) || !isSessionResponseUser(data.user)) {
            this._invalidateVerifiedSession();
            throw Object.assign(new Error('checkSession: session response user is malformed'), { code: 'AUTH_SESSION_RESPONSE_INVALID' });
        }
        const user = data.user;
        const activeUserId = this._readActiveUserId(serverKeys.scope);
        if (activeUserId && user.id !== activeUserId) {
            this._clearRejectedSession(serverKeys);
            return 'invalid';
        }
        this._assertAuthTransition(transition, 'session user commit');
        this._user = user;
        if (activeUserId) {
            const accountKeys = this._accountKeysForScope(serverKeys.scope, activeUserId);
            this._assertAuthTransition(transition, 'verified session user persistence');
            this.setSecureData(accountKeys.userKey, JSON.stringify(user));
        }
        this._assertAuthTransition(transition, 'verified session context commit');
        this._markVerifiedSession(serverKeys, user);
        return 'valid';
    }

    _clearRejectedSession(serverKeys) {
        const activeUserId = this._readActiveUserId(serverKeys.scope);
        this._invalidateVerifiedSession();
        this._token = null;
        this._user = null;
        if (activeUserId) {
            const accountKeys = this._accountKeysForScope(serverKeys.scope, activeUserId);
            this.deleteSecureData(accountKeys.tokenKey);
            this.deleteSecureData(accountKeys.userKey);
        }
    }

    _clearAuthState(serverKeys) {
        const activeUserId = parseOptionalUserId(this._user?.id) || this._readActiveUserId(serverKeys.scope);
        this._invalidateVerifiedSession();
        this._token = null;
        this._user = null;

        try {
            if (activeUserId) {
                const accountKeys = this._accountKeysForScope(serverKeys.scope, activeUserId);
                this.deleteSecureData(accountKeys.tokenKey);
                this.deleteSecureData(accountKeys.userKey);
            }
            this._deleteActiveUserId(serverKeys);
        } catch (error) {
            log.error('Failed to clear auth data:', error);
        }
    }

    async clearAuth(authScope = null) {
        this._invalidateAuthTransition();
        const serverKeys = this._activateScope(authScope);
        this._clearAuthState(serverKeys);
    }


    getToken() {
        return this._token;
    }

    getUser() {
        return this._user;
    }

    isAuthenticated() {
        return !!this._token && !!this._user;
    }

    // Credential storage for "Remember Me" functionality
    storeCredentials(email, password, authScope, options = {}) {
        const serverKeys = this._activateScope(authScope);
        if (options.transition) {
            this._assertAuthTransition(options.transition, 'remembered credential persistence');
        }
        const activeUserId = parseOptionalUserId(options?.userId) || parseOptionalUserId(this._user?.id) || this._readActiveUserId(serverKeys.scope);  
        if (!activeUserId) {
            throw new Error('[AuthService] cannot store remembered credentials without an active account');
        }
        const accountKeys = this._accountKeysForScope(serverKeys.scope, activeUserId);
        try {
            const credentials = JSON.stringify({ email, password });
            if (options.transition) {
                this._assertAuthTransition(options.transition, 'remembered credential secure write');
            }
            const stored = this.setSecureData(accountKeys.credentialsKey, credentials);
            if (!stored) {
                log.debug('[AuthService] Remember-me remains session-only because durable auth storage is unavailable');
                return false;
            }
            log.info('[AuthService] Credentials stored securely');
            return true;
        } catch (error) {
            log.error('[AuthService] Failed to store credentials:', error);
            throw error;
        }
    }

    getStoredCredentials(authScope = null) {
        const serverKeys = this._activateScope(authScope);
        const activeUserId = this._readActiveUserId(serverKeys.scope);
        if (!activeUserId) return null;
        const accountKeys = this._accountKeysForScope(serverKeys.scope, activeUserId);
        try {
            const data = this.getSecureData(accountKeys.credentialsKey);
            if (!data) return null;
            return JSON.parse(data);
        } catch (error) {
            log.error('[AuthService] Failed to get stored credentials:', error);
            return null;
        }
    }

    clearCredentials(authScope = null) {
        const serverKeys = this._activateScope(authScope);
        const activeUserId = this._readActiveUserId(serverKeys.scope);
        try {
            if (activeUserId) {
                const accountKeys = this._accountKeysForScope(serverKeys.scope, activeUserId);
                this.deleteSecureData(accountKeys.credentialsKey);
            }
            log.info('[AuthService] Credentials cleared');
        } catch (error) {
            log.error('[AuthService] Failed to clear credentials:', error);
            throw error;
        }
    }

    async attemptAutoReLogin(authScope = null) {
        const credentials = this.getStoredCredentials(authScope);
        if (!credentials) {
            log.info('[AuthService] No stored credentials for auto re-login');
            return { success: false, reason: 'no-credentials' };
        }

        try {
            log.info('[AuthService] Attempting auto re-login with stored credentials');
            const result = await this.login(credentials.email, credentials.password, true, authScope);
            log.info('[AuthService] Auto re-login successful');
            return { success: true, user: result.user, token: result.token, authScope: result.authScope };
        } catch (error) {
            const writeLog = isExpectedAuthTransitionError(error) ? log.debug.bind(log) : log.warn.bind(log);
            writeLog('[AuthService] Auto re-login failed:', error.message);
            return { success: false, reason: 'login-failed', error: error.message };
        }
    }

    _isPersistedAuthRowKey(rowKey) {
        const authKeyFamilies = [
            this.tokenKey,
            this.userKey,
            this.credentialsKey,
            this.activeUserKey,
            this.trustDeviceKey
        ];
        return ['_encrypted_', '_secure_'].some((namespace) => (
            authKeyFamilies.some((key) => (
                rowKey === `${namespace}${key}` || rowKey.startsWith(`${namespace}${key}::`)
            ))
        ));
    }

    _listPersistedAuthRowKeys() {
        if (!global.db) return [];
        return global.db
            .prepare("SELECT key FROM preferences WHERE key GLOB '_encrypted_*' OR key GLOB '_secure_*'")
            .all()
            .map((row) => row.key)
            .filter((rowKey) => this._isPersistedAuthRowKey(rowKey));
    }

    getLocalSeal() { return this._localSeal; }
    getLocalSealStatus() { return this._localSeal.status(); }
    async createLocalSealPassphrase(passphrase) { return this._localSeal.createPassphrase(passphrase); }
    async unlockLocalSeal(passphrase) {
        const result = await this._localSeal.unlock(passphrase);
        if (result.status === 'unlocked' && !this.isAuthenticated()) this._initialized = false;
        return result;
    }

    setSecureData(key, value) {
        try {
            if (!this._localSeal.canSeal()) {
                this._pendingAuthRows.set(key, value);
                return false;
            }
            if (!safeStorageKeyDurability.isDurable() || this._authPersistenceFailure !== null) {
                this._pendingAuthRows.set(key, value);
                if (this._authPersistenceFailure === null) this._scheduleAuthRowCommit();
                return true;
            }
            this._sealAuthRow(key, value);
            this._pendingAuthRows.delete(key);
            return true;
        } catch (error) {
            log.error('Failed to encrypt data:', error);
            throw error;
        }
    }

    _sealAuthRow(key, value) {
        const encrypted = this._localSeal.seal(value);
        global.db.prepare('INSERT OR REPLACE INTO preferences (key, value) VALUES (?, ?)').run(`_encrypted_${key}`, encrypted.toString('base64'));
    }

    _scheduleAuthRowCommit() {
        if (this._pendingAuthRowsCommit !== null) return;
        log.debug('[AuthService] Holding auth rows in memory until the safeStorage key is in Local State');
        this._pendingAuthRowsCommit = safeStorageKeyDurability.awaitDurable()
            .then(() => this._commitPendingAuthRows())
            .catch((error) => this._failPendingAuthRows(error))
            .finally(() => {
                this._pendingAuthRowsCommit = null;
            });
    }

    _commitPendingAuthRows() {
        const rows = [...this._pendingAuthRows];
        if (rows.length === 0) return;
        global.db.transaction(() => {
            for (const [key, value] of rows) this._sealAuthRow(key, value);
        })();
        this._pendingAuthRows.clear();
        this._authPersistenceFailure = null;
        log.debug(`[AuthService] Committed ${rows.length} queued auth row(s) after the safeStorage key became durable`);
    }

    _failPendingAuthRows(error) {
        this._authPersistenceFailure = error;
        log.error('[AuthService] Sign-in could not be saved; queued rows retained for retry', error);
    }

    hasPendingAuthRowsCommit() {
        return this._pendingAuthRowsCommit !== null;
    }

    async awaitPendingAuthRowsCommit() {
        await this._pendingAuthRowsCommit;
    }

    async awaitAuthPersistence(authScope) {
        const scope = normalizeAuthScope(authScope);
        await this._pendingAuthRowsCommit;
        return this._authPersistenceStatus(scope);
    }

    _authPersistenceStatus(scope) {
        const pending = [...this._pendingAuthRows.keys()].some(key => key.endsWith(`::${scope.storageScope}`)
            || key.includes(`::${scope.storageScope}::`));
        const current = this._authScope?.storageScope === scope.storageScope && this.isAuthenticated();
        const status = !current ? 'retired' : pending ? 'storage-unavailable' : 'saved';
        return {
            authScope: { serverProfileId: scope.serverProfileId, serverUrl: scope.serverUrl },
            status,
            code: status === 'storage-unavailable' ? 'AUTH_STORAGE_UNAVAILABLE' : null
        };
    }

    async retryAuthPersistence(authScope) {
        const scope = normalizeAuthScope(authScope);
        if (this._authPersistenceStatus(scope).status === 'retired') return this._authPersistenceStatus(scope);
        if (!this._localSeal.canSeal()) return this._authPersistenceStatus(scope);
        if (this._pendingAuthRowsCommit === null && this._pendingAuthRows.size > 0) {
            this._authPersistenceFailure = null;
            this._scheduleAuthRowCommit();
        }
        return this.awaitAuthPersistence(authScope);
    }

    getSecureData(key) {
        try {
            return this._readSealedAuthRow(key).value;
        } catch (error) {
            log.error('Failed to decrypt data:', error);
            throw error;
        }
    }

    _readSealedAuthRow(key) {
        if (this._pendingAuthRows.has(key)) return Object.freeze({ status: 'readable', value: this._pendingAuthRows.get(key) });
        const row = global.db.prepare('SELECT value FROM preferences WHERE key = ?').get(`_encrypted_${key}`);
        if (!row) return Object.freeze({ status: 'absent', value: null });
        const opened = this._localSeal.open(Buffer.from(row.value, 'base64'));
        if (opened.status === 'unreadable') this._reportUnreadableAuthRow(key, opened.error);
        return opened;
    }

    _reportUnreadableAuthRow(key, error) {
        const keyFamily = key.split('::')[0];
        if (this._unreadableAuthRowFamilies.has(keyFamily)) return;
        this._unreadableAuthRowFamilies.add(keyFamily);
        log.warn('[AuthService] Saved auth row is unreadable with the current OS keystore; kept until the next sign-in', { keyFamily, message: error.message });
    }

    _purgePlaintextEntries() {
        try {
            if (!global.db) return;
            const deleted = global.db.prepare("DELETE FROM preferences WHERE key GLOB '_secure_*'").run();
            if (deleted.changes > 0) {
                log.warn(`[AuthService] Purged ${deleted.changes} plaintext secure-storage entries`);
            }
        } catch (error) {
            log.error('[AuthService] Failed to purge plaintext entries:', error);
        }
    }

    deleteSecureData(key) {
        try {
            this._pendingAuthRows.delete(key);
            global.db.prepare('DELETE FROM preferences WHERE key = ?').run(`_encrypted_${key}`);
            global.db.prepare('DELETE FROM preferences WHERE key = ?').run(`_secure_${key}`);
        } catch (error) {
            log.error('Failed to delete secure data:', error);
            throw error;
        }
    }

    /**
     * Server-profile removal purge: delete every sealed auth row for the
     * given profile scope without activating it (removal may target a profile
     * that is not the in-memory active scope). Throws on failure or residue —
     * profile removal must not proceed silently past a failed purge.
     */
    purgeScopedAuthData(authScope) {
        this._invalidateAuthTransition();
        const normalizedScope = normalizeAuthScope(authScope);
        if (!normalizedScope) {
            throw new Error('[AuthService] purgeScopedAuthData requires a profile-scoped authScope');
        }
        if (!global.db) {
            throw new Error('[AuthService] purgeScopedAuthData requires the preferences database');
        }

        const rowBelongsToProfile = (rowKey) => {
            const scopeStart = rowKey.indexOf('::');
            if (scopeStart === -1) return false;
            const scopedKey = rowKey.slice(scopeStart + 2);
            if (scopedKey === normalizedScope.profileStorageScope) return true;
            if (scopedKey.startsWith(`${normalizedScope.profileStorageScope}:origin:`)) return true;
            return scopedKey.startsWith(`${normalizedScope.profileStorageScope}::user:`);
        };
        const matchingRows = this._listPersistedAuthRowKeys().filter(rowBelongsToProfile);
        let deletedRows = 0;
        for (const rowKey of matchingRows) {
            deletedRows += global.db
                .prepare('DELETE FROM preferences WHERE key = ?')
                .run(rowKey)
                .changes;
        }

        for (const pendingKey of [...this._pendingAuthRows.keys()]) {
            if (rowBelongsToProfile(pendingKey)) this._pendingAuthRows.delete(pendingKey);
        }

        const residueRows = [...this._listPersistedAuthRowKeys(), ...this._pendingAuthRows.keys()].filter(rowBelongsToProfile);
        if (residueRows.length !== 0) {
            throw new Error(
                `[AuthService] purgeScopedAuthData left ${residueRows.length} rows for profile ${normalizedScope.serverProfileId}`
            );
        }

        if (this._authScope?.serverProfileId === normalizedScope.serverProfileId) {
            this._invalidateVerifiedSession();
            this._token = null;
            this._user = null;
        }
        for (const storageScope of this._pendingTwoFactorCookies.keys()) {
            if (
                storageScope === normalizedScope.profileStorageScope
                || storageScope.startsWith(`${normalizedScope.profileStorageScope}:origin:`)
            ) {
                this._pendingTwoFactorCookies.delete(storageScope);
            }
        }

        log.info(
            `[AuthService] Purged scoped auth data for profile ${normalizedScope.serverProfileId} (${deletedRows} rows)`
        );
        return { deletedRows };
    }
}

// Create singleton instance
const authService = new AuthService();

module.exports = authService;

function isPlainSessionObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype;
}

function isSessionResponseUser(user) {
    return isPlainSessionObject(user) && isBetterAuthId(user.id)
        && typeof user.name === 'string' && user.name.trim() !== '';
}

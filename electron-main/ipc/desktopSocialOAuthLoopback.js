const DEFAULT_TTL_MS = 4 * 60 * 1000;
const CALLBACK_PREFIX = '/auth/desktop/social/callback/';
const BASE64URL_32_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const ERROR_PATTERN = /^[A-Za-z0-9._~-]{1,128}$/;

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

function exactKeys(value, keys, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${label} must be an object`);
    }
    const expected = [...keys].sort();
    const actual = Object.keys(value).sort();
    if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
        throw new Error(`${label} fields are invalid`);
    }
    return value;
}

function ownerKey(owner) {
    exactKeys(owner, ['webContentsId', 'frameProcessId', 'frameRoutingId'], 'desktop social owner');
    const webContentsId = Number(owner.webContentsId);
    const frameProcessId = Number(owner.frameProcessId);
    const frameRoutingId = Number(owner.frameRoutingId);
    if (![webContentsId, frameProcessId, frameRoutingId].every(Number.isSafeInteger)) {
        throw new Error('desktop social owner identity is invalid');
    }
    return `${webContentsId}:${frameProcessId}:${frameRoutingId}`;
}

function countRawHostHeaders(rawHeaders) {
    const values = [];
    for (let index = 0; index < rawHeaders.length; index += 2) {
        if (String(rawHeaders[index]).toLowerCase() === 'host') values.push(String(rawHeaders[index + 1] || ''));
    }
    return values;
}

function sendRejected(response, statusCode) {
    response.writeHead(statusCode, {
        'Cache-Control': 'no-store',
        Connection: 'close',
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Content-Type-Options': 'nosniff'
    });
    response.end('Invalid sign-in response.');
}

function sendAccepted(response, success, onFlushed) {
    const message = success
        ? 'Sign-in response received. You may close this window and return to Speakeasy.'
        : 'Sign-in failed. You may close this window and return to Speakeasy.';
    const body = `<!doctype html><meta charset="utf-8"><title>Speakeasy Sign-In</title><p>${message}</p>`;
    response.writeHead(200, {
        'Cache-Control': 'no-store',
        Pragma: 'no-cache',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        'Content-Type': 'text/html; charset=utf-8',
        Connection: 'close'
    });
    response.end(body, onFlushed);
}

function createDesktopSocialOAuthLoopback(dependencies = {}) {
    const http = dependencies.http || require('node:http');
    const crypto = dependencies.crypto || require('node:crypto');
    const now = typeof dependencies.now === 'function' ? dependencies.now : Date.now;
    const setTimer = dependencies.setTimer || setTimeout;
    const clearTimer = dependencies.clearTimer || clearTimeout;
    const exchangeDesktopSocialOAuth = dependencies.exchangeDesktopSocialOAuth;
    if (typeof exchangeDesktopSocialOAuth !== 'function') {
        throw new Error('createDesktopSocialOAuthLoopback requires exchangeDesktopSocialOAuth');
    }
    const persistDesktopSocialOAuthSession = dependencies.persistDesktopSocialOAuthSession;
    if (typeof persistDesktopSocialOAuthSession !== 'function') {
        throw new Error('createDesktopSocialOAuthLoopback requires persistDesktopSocialOAuthSession');
    }


    const ttlMs = Math.min(DEFAULT_TTL_MS, Math.max(1, Number(dependencies.ttlMs) || DEFAULT_TTL_MS));
    let activeAttempt = null;
    let destroyed = false;

    function randomBase64Url32() {
        return crypto.randomBytes(32).toString('base64url');
    }

    function eraseExchangeSecrets(attempt) {
        attempt.codeVerifier = null;
        attempt.stateBytes = null;
        attempt.state = null;
        attempt.codeChallenge = null;
        attempt.callbackPath = null;
        attempt.redirectUri = null;
        attempt.code = null;
    }

    function eraseSecrets(attempt) {
        eraseExchangeSecrets(attempt);
        attempt.authScope = null;
        attempt.verifiedSession = null;
    }

    function closeTransport(attempt, preserveSocket = null) {
        if (attempt.timer !== null) {
            clearTimer(attempt.timer);
            attempt.timer = null;
        }
        try {
            attempt.server.close();
        } catch {
            // Closing an owner that lost a prepare race is intentionally idempotent.
        }
        for (const socket of attempt.sockets) {
            if (socket === preserveSocket) continue;
            socket.destroy();
        }
    }

    function finish(attempt, result = null, error = null) {
        if (attempt.terminal) return false;
        attempt.terminal = true;
        attempt.status = result?.status || 'failed';
        closeTransport(attempt);
        eraseSecrets(attempt);
        if (error) attempt.deferred.reject(error);
        else attempt.deferred.resolve(result);
        return true;
    }
    function markExchangeReady(attempt, verifiedSession) {
        if (attempt.terminal || activeAttempt !== attempt || attempt.status !== 'exchanging') return false;
        attempt.status = 'exchange-ready';
        closeTransport(attempt);
        eraseExchangeSecrets(attempt);
        attempt.verifiedSession = verifiedSession;
        attempt.deferred.resolve(Object.freeze({ status: 'completed' }));
        return true;
    }


    function cancelAttempt(attempt) {
        if (
            !attempt
            || attempt.terminal
            || !['binding', 'listening', 'callback-received', 'exchanging', 'exchange-ready'].includes(attempt.status)
        ) return false;
        return finish(attempt, { status: 'cancelled' });
    }

    function releaseAfterAwait(attempt) {
        attempt.resultObserved = true;
        if (activeAttempt === attempt && attempt.terminal) activeAttempt = null;
    }

    function isOwner(attempt, owner) {
        return attempt.ownerKey === ownerKey(owner);
    }

    function rejectRequest(request, response, attempt, statusCode = 400) {
        if (attempt.terminal) {
            request.socket.destroy();
            return;
        }
        sendRejected(response, statusCode);
    }

    function parseCallback(request, attempt) {
        if (request.socket.localAddress !== '127.0.0.1' || request.socket.localPort !== attempt.port) {
            return { ok: false, statusCode: 400 };
        }
        const hostHeaders = countRawHostHeaders(request.rawHeaders || []);
        if (hostHeaders.length !== 1 || hostHeaders[0] !== attempt.expectedHost) {
            return { ok: false, statusCode: 400 };
        }
        if (request.method !== 'GET') return { ok: false, statusCode: 400 };
        const target = String(request.url || '');
        if (!target.startsWith('/') || target.startsWith('//')) return { ok: false, statusCode: 400 };

        let parsed;
        try {
            parsed = new URL(target, attempt.expectedOrigin);
        } catch {
            return { ok: false, statusCode: 400 };
        }
        if (
            parsed.origin !== attempt.expectedOrigin
            || parsed.pathname !== attempt.callbackPath
            || parsed.hostname !== '127.0.0.1'
            || Number(parsed.port) !== attempt.port
        ) {
            return { ok: false, statusCode: 404 };
        }

        const keys = Array.from(parsed.searchParams.keys());
        const uniqueKeys = new Set(keys);
        const successShape = keys.length === 2
            && uniqueKeys.size === 2
            && uniqueKeys.has('code')
            && uniqueKeys.has('state');
        const errorShape = (keys.length === 2 || keys.length === 3)
            && uniqueKeys.size === keys.length
            && uniqueKeys.has('error')
            && uniqueKeys.has('state')
            && (keys.length === 2 || uniqueKeys.has('error_description'));
        if (!successShape && !errorShape) return { ok: false, statusCode: 400 };

        const receivedState = parsed.searchParams.get('state') || '';
        if (!BASE64URL_32_PATTERN.test(receivedState)) return { ok: false, statusCode: 400 };
        const receivedStateBytes = Buffer.from(receivedState, 'base64url');
        if (
            receivedStateBytes.length !== attempt.stateBytes.length
            || !crypto.timingSafeEqual(receivedStateBytes, attempt.stateBytes)
        ) {
            return { ok: false, statusCode: 400 };
        }

        if (successShape) {
            const code = parsed.searchParams.get('code') || '';
            if (!CODE_PATTERN.test(code)) return { ok: false, statusCode: 400 };
            return { ok: true, code };
        }
        const error = parsed.searchParams.get('error') || '';
        const errorDescription = parsed.searchParams.has('error_description')
            ? parsed.searchParams.get('error_description')
            : null;
        if (!ERROR_PATTERN.test(error)) return { ok: false, statusCode: 400 };
        if (
            errorDescription !== null
            && (errorDescription.length > 512 || /[\u0000-\u001f\u007f]/.test(errorDescription))
        ) {
            return { ok: false, statusCode: 400 };
        }
        return { ok: true, error, errorDescription };
    }

    async function exchangeAcceptedCode(attempt, code) {
        if (attempt.terminal || attempt.status !== 'callback-received') return;
        attempt.status = 'exchanging';
        const redirectUri = attempt.redirectUri;
        const codeVerifier = attempt.codeVerifier;
        const authScope = attempt.authScope;
        attempt.code = code;
        try {
            const result = await exchangeDesktopSocialOAuth({ code, redirectUri, codeVerifier }, authScope);
            exactKeys(result, ['status', 'token', 'user'], 'desktop social exchange response');
            if (
                result.status !== 'completed'
                || typeof result.token !== 'string'
                || !result.token.trim()
                || !result.user
                || typeof result.user !== 'object'
                || Array.isArray(result.user)
            ) {
                throw new Error('Desktop social exchange response is invalid');
            }
            markExchangeReady(attempt, result);
        } catch (error) {
            finish(attempt, null, error);
        } finally {
            attempt.code = null;
            attempt.codeVerifier = null;
            attempt.redirectUri = null;
        }
    }

    function handleRequest(request, response, attempt) {
        if (activeAttempt !== attempt || attempt.terminal || attempt.status !== 'listening') {
            rejectRequest(request, response, attempt, 404);
            return;
        }
        const parsed = parseCallback(request, attempt);
        if (!parsed.ok) {
            rejectRequest(request, response, attempt, parsed.statusCode);
            return;
        }

        // This synchronous transition is the sole callback/cancel/replay winner.
        attempt.status = 'callback-received';
        if (attempt.timer !== null) {
            clearTimer(attempt.timer);
            attempt.timer = null;
        }
        try {
            attempt.server.close();
        } catch {
            // The accepted callback already owns the terminal transition.
        }
        for (const socket of attempt.sockets) {
            if (socket !== request.socket) socket.destroy();
        }

        if (parsed.error) {
            sendAccepted(response, false, () => {
                request.socket.destroy();
                finish(attempt, {
                    status: 'provider-error',
                    error: parsed.error,
                    errorDescription: parsed.errorDescription
                });
            });
            return;
        }

        sendAccepted(response, true, () => request.socket.destroy());
        void exchangeAcceptedCode(attempt, parsed.code);
    }

    async function prepare({ authScope, owner }) {
        if (destroyed) throw new Error('Desktop social OAuth loopback owner is destroyed');
        ownerKey(owner);
        if (activeAttempt) {
            cancelAttempt(activeAttempt);
            activeAttempt = null;
        }
        exactKeys(authScope, ['serverProfileId', 'serverUrl'], 'desktop social authScope');

        const attemptId = crypto.randomUUID();
        const codeVerifier = randomBase64Url32();
        const state = randomBase64Url32();
        const callbackHandle = randomBase64Url32();
        const codeChallenge = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
        const deferred = createDeferred();
        // A terminal attempt may reject before the renderer invokes await; keep
        // Node from treating the deliberately retained result as unhandled.
        deferred.promise.catch(() => {});
        const attempt = {
            attemptId,
            ownerKey: ownerKey(owner),
            ownerWebContentsId: Number(owner.webContentsId),
            authScope: { ...authScope },
            codeVerifier,
            state,
            stateBytes: Buffer.from(state, 'base64url'),
            codeChallenge,
            callbackPath: `${CALLBACK_PREFIX}${callbackHandle}`,
            redirectUri: null,
            expectedOrigin: null,
            expectedHost: null,
            port: null,
            code: null,
            server: null,
            sockets: new Set(),
            timer: null,
            status: 'binding',
            terminal: false,
            awaitClaimed: false,
            resultObserved: false,
            verifiedSession: null,
            deferred
        };
        const server = http.createServer((request, response) => handleRequest(request, response, attempt));
        attempt.server = server;
        server.on('connection', (socket) => {
            attempt.sockets.add(socket);
            socket.on('close', () => attempt.sockets.delete(socket));
        });
        activeAttempt = attempt;

        try {
            await new Promise((resolve, reject) => {
                const onError = (error) => {
                    server.off('error', onError);
                    server.off('listening', onListening);
                    reject(error);
                };
                const onListening = () => {
                    server.off('error', onError);
                    server.off('listening', onListening);
                    resolve();
                };
                server.once('error', onError);
                server.once('listening', onListening);
                try {
                    server.listen({ host: '127.0.0.1', port: 0, exclusive: true });
                } catch (error) {
                    onError(error);
                }
            });
        } catch (error) {
            finish(attempt, { status: 'failed' }, error);
            if (activeAttempt === attempt) activeAttempt = null;
            throw error;
        }
        if (activeAttempt !== attempt || attempt.terminal) {
            closeTransport(attempt);
            throw new Error('Desktop social OAuth prepare was cancelled');
        }
        const address = server.address();
        if (
            !address
            || typeof address !== 'object'
            || address.family !== 'IPv4'
            || address.address !== '127.0.0.1'
            || !Number.isInteger(address.port)
            || address.port <= 0
        ) {
            cancelAttempt(attempt);
            throw new Error('Desktop social OAuth listener did not bind IPv4 loopback');
        }
        attempt.port = address.port;
        attempt.expectedHost = `127.0.0.1:${address.port}`;
        attempt.expectedOrigin = `http://${attempt.expectedHost}`;
        attempt.redirectUri = `${attempt.expectedOrigin}${attempt.callbackPath}`;
        attempt.status = 'listening';
        server.unref();
        const expiresAtMs = now() + ttlMs;
        attempt.timer = setTimer(() => {
            if (activeAttempt === attempt && attempt.status === 'listening') {
                finish(attempt, { status: 'timeout' });
            }
        }, ttlMs);
        attempt.timer?.unref?.();

        return Object.freeze({
            attemptId,
            redirectUri: attempt.redirectUri,
            state,
            codeChallenge,
            codeChallengeMethod: 'S256',
            expiresAt: new Date(expiresAtMs).toISOString()
        });
    }

    async function awaitResult({ attemptId, owner }) {
        const attempt = activeAttempt;
        if (!attempt || attempt.attemptId !== attemptId || !isOwner(attempt, owner)) {
            throw new Error('Desktop social OAuth attempt is not owned by this renderer');
        }
        if (attempt.awaitClaimed) throw new Error('Desktop social OAuth attempt already has an awaiter');
        attempt.awaitClaimed = true;
        try {
            return await attempt.deferred.promise;
        } finally {
            releaseAfterAwait(attempt);
        }
    }
    function complete({ attemptId, owner }) {
        const attempt = activeAttempt;
        if (
            !attempt
            || attempt.attemptId !== attemptId
            || !isOwner(attempt, owner)
            || attempt.terminal
            || attempt.status !== 'exchange-ready'
            || !attempt.verifiedSession
            || !attempt.authScope
        ) {
            throw new Error('Desktop social OAuth attempt is not ready for completion');
        }

        const verifiedSession = attempt.verifiedSession;
        const authScope = attempt.authScope;
        attempt.status = 'persisting';
        try {
            persistDesktopSocialOAuthSession(verifiedSession, authScope);
            attempt.terminal = true;
            attempt.status = 'accepted';
            closeTransport(attempt);
            eraseSecrets(attempt);
            if (activeAttempt === attempt) activeAttempt = null;
            return Object.freeze({ completed: true });
        } catch (error) {
            attempt.terminal = true;
            attempt.status = 'failed';
            closeTransport(attempt);
            eraseSecrets(attempt);
            if (activeAttempt === attempt) activeAttempt = null;
            throw error;
        }
    }


    function cancel({ attemptId, owner }) {
        const attempt = activeAttempt;
        if (!attempt || attempt.attemptId !== attemptId || !isOwner(attempt, owner)) {
            return { cancelled: false };
        }
        return { cancelled: cancelAttempt(attempt) };
    }

    function cancelForOwner(owner) {
        const attempt = activeAttempt;
        if (!attempt) return false;
        const matches = typeof owner === 'number'
            ? attempt.ownerWebContentsId === owner
            : isOwner(attempt, owner);
        return matches ? cancelAttempt(attempt) : false;
    }

    function cancelActive() {
        return cancelAttempt(activeAttempt);
    }

    function destroy() {
        destroyed = true;
        const attempt = activeAttempt;
        const cancelled = cancelAttempt(attempt);
        if (activeAttempt === attempt && !attempt?.awaitClaimed) activeAttempt = null;
        return cancelled;
    }

    function getDiagnostics() {
        return Object.freeze({
            active: Boolean(activeAttempt && !activeAttempt.terminal),
            status: activeAttempt?.status || 'idle',
            ownerWebContentsId: activeAttempt?.ownerWebContentsId || null,
            destroyed
        });
    }

    return Object.freeze({ prepare, awaitResult, complete, cancel, cancelForOwner, cancelActive, destroy, getDiagnostics });
}

module.exports = { createDesktopSocialOAuthLoopback };

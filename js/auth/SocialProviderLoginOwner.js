function requireFunction(dependencies, name) {
    if (typeof dependencies?.[name] !== 'function') {
        throw new Error(`SocialProviderLoginOwner requires function dependency: ${name}`);
    }
    return dependencies[name];
}

function resolveErrorMessage(error) {
    if (typeof error === 'string') return error;
    if (typeof error?.message === 'string' && error.message.trim()) return error.message.trim();
    return 'Unknown error';
}

function resolveFirstText(candidates, fallback = '') {
    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate) return candidate;
    }
    return fallback;
}

function isTransientFetchMessage(message) {
    return ['failed to fetch', 'networkerror', 'network error', 'fetch failed', 'econnrefused', 'econnreset', 'socket hang up']
        .some((candidate) => message.includes(candidate));
}

function requireExactObjectFields(value, fields, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${label} must be an object`);
    }
    const expected = [...fields].sort();
    const actual = Object.keys(value).sort();
    if (actual.length !== expected.length || actual.some((field, index) => field !== expected[index])) {
        throw new Error(`${label} fields are invalid`);
    }
    return value;
}

function requireNonEmptyText(value, label) {
    const normalized = (value || '');
    if (!normalized) throw new Error(`${label} is required`);
    return normalized;
}

function validatePreparePayload(value) {
    const payload = requireExactObjectFields(value, [
        'attemptId',
        'redirectUri',
        'state',
        'codeChallenge',
        'codeChallengeMethod',
        'expiresAt'
    ], 'Desktop social prepare response');
    const attemptId = requireNonEmptyText(payload.attemptId, 'Desktop social prepare response.attemptId');
    const redirectUri = requireNonEmptyText(payload.redirectUri, 'Desktop social prepare response.redirectUri');
    const state = requireNonEmptyText(payload.state, 'Desktop social prepare response.state');
    const codeChallenge = requireNonEmptyText(payload.codeChallenge, 'Desktop social prepare response.codeChallenge');
    const expiresAt = requireNonEmptyText(payload.expiresAt, 'Desktop social prepare response.expiresAt');
    if (payload.codeChallengeMethod !== 'S256') throw new Error('Desktop social prepare response method is invalid');
    if (!/^[A-Za-z0-9_-]{43}$/.test(state) || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
        throw new Error('Desktop social prepare response PKCE fields are invalid');
    }
    const parsedRedirect = new URL(redirectUri);
    if (
        parsedRedirect.protocol !== 'http:'
        || parsedRedirect.hostname !== '127.0.0.1'
        || !parsedRedirect.port
        || parsedRedirect.username
        || parsedRedirect.password
        || parsedRedirect.search
        || parsedRedirect.hash
        || !/^\/auth\/desktop\/social\/callback\/[A-Za-z0-9_-]{43}$/.test(parsedRedirect.pathname)
        || parsedRedirect.toString() !== redirectUri
    ) {
        throw new Error('Desktop social prepare response redirectUri is invalid');
    }
    if (!Number.isFinite(Date.parse(expiresAt))) throw new Error('Desktop social prepare response expiry is invalid');
    return Object.freeze({ attemptId, redirectUri, state, codeChallenge, codeChallengeMethod: 'S256', expiresAt });
}

function validateStartPayload(value, getServerAuthUrl) {
    const payload = requireExactObjectFields(value, ['authorizationUrl', 'expiresAt'], 'Desktop social start response');
    const authorizationUrl = new URL(requireNonEmptyText(payload.authorizationUrl, 'Desktop social start response.authorizationUrl'));
    const serverOrigin = new URL(getServerAuthUrl('/')).origin;
    if (
        !['http:', 'https:'].includes(authorizationUrl.protocol)
        || authorizationUrl.username
        || authorizationUrl.password
        || authorizationUrl.origin !== serverOrigin
    ) {
        throw new Error('Desktop social authorization URL is invalid');
    }
    const expiresAt = requireNonEmptyText(payload.expiresAt, 'Desktop social start response.expiresAt');
    if (!Number.isFinite(Date.parse(expiresAt))) throw new Error('Desktop social start response expiry is invalid');
    return Object.freeze({ authorizationUrl: authorizationUrl.toString(), expiresAt });
}

function validateAwaitPayload(value) {
    const status = String(value?.status || '');
    const fields = {
        completed: ['status'],
        'provider-error': ['status', 'error', 'errorDescription'],
        timeout: ['status'],
        cancelled: ['status']
    }[status];
    if (!fields) throw new Error('Desktop social completion status is invalid');
    requireExactObjectFields(value, fields, `Desktop social ${status} response`);
    if (status === 'provider-error') {
        if (!String(value.error || '').trim() || (value.errorDescription !== null && typeof value.errorDescription !== 'string')) {
            throw new Error('Desktop social provider error response is invalid');
        }
    }
    return value;
}
function validateCompletePayload(value) {
    const payload = requireExactObjectFields(value, ['completed'], 'Desktop social complete response');
    if (payload.completed !== true) {
        throw new Error('Desktop social complete response is invalid');
    }
    return payload;
}


function createCancellationError() {
    const error = new Error('Social login cancelled');
    error.code = 'SOCIAL_LOGIN_CANCELLED';
    return error;
}

export class SocialProviderLoginOwner {
    #deps;
    #state;

    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('SocialProviderLoginOwner requires a dependencies object');
        }
        this.#deps = Object.freeze({
            logger: dependencies.logger,
            isAvailable: requireFunction(dependencies, 'isAvailable'),
            getDocument: requireFunction(dependencies, 'getDocument'),
            getServerAuthUrl: requireFunction(dependencies, 'getServerAuthUrl'),
            getAuthScope: requireFunction(dependencies, 'getAuthScope'),
            fetch: requireFunction(dependencies, 'fetch'),
            openDesktopSocialAuthorization: requireFunction(dependencies, 'openDesktopSocialAuthorization'),
            prepareDesktopSocialOAuth: requireFunction(dependencies, 'prepareDesktopSocialOAuth'),
            awaitDesktopSocialOAuth: requireFunction(dependencies, 'awaitDesktopSocialOAuth'),
            completeDesktopSocialOAuth: requireFunction(dependencies, 'completeDesktopSocialOAuth'),
            cancelDesktopSocialOAuth: requireFunction(dependencies, 'cancelDesktopSocialOAuth'),
            completeDesktopSocialSession: requireFunction(dependencies, 'completeDesktopSocialSession'),
            admitSocialLogin: requireFunction(dependencies, 'admitSocialLogin'),
            finishSocialLogin: requireFunction(dependencies, 'finishSocialLogin'),
            createSessionCommitLease: requireFunction(dependencies, 'createSessionCommitLease'),
            revokeSessionCommitLease: requireFunction(dependencies, 'revokeSessionCommitLease'),
            createAbortController: requireFunction(dependencies, 'createAbortController'),
            setTimer: requireFunction(dependencies, 'setTimer'),
            clearTimer: requireFunction(dependencies, 'clearTimer')
        });
        this.#state = {
            installedTarget: null,
            clickHandler: null,
            providers: [],
            generation: 0,
            phase: 'idle',
            controllers: new Set(),
            children: new Set(),
            retirements: new Set(),
            stopped: false,
            waitTimer: null,
            waitReject: null,
            activeAttemptId: null,
            pendingPrepare: null,
            sessionCommitLease: null,
            acceptedGeneration: null,
            lastError: null,
            destroyed: false
        };
        Object.freeze(this);
    }

    install() {
        this.#assertUsable();
        this.#state.stopped = false;
        const target = this.#getDocument().getElementById('socialLoginButtons');
        if (target === this.#state.installedTarget) return;
        this.#removeClickHandler();
        if (!target) return;
        const clickHandler = async (event) => {
            const button = event.target?.closest?.('button[data-provider-id]');
            if (!button) return;
            event.preventDefault();
            await this.startProviderLogin(button.dataset.providerId);
        };
        target.addEventListener('click', clickHandler);
        this.#state.installedTarget = target;
        this.#state.clickHandler = clickHandler;
    }

    refreshProviders() {
        this.#assertUsable();
        if (this.#state.stopped) return Promise.resolve();
        const { generation, cancellation } = this.#beginGeneration('provider-metadata');
        return this.#runChild(generation, null, (record) => this.#refreshProviders(record, cancellation));
    }

    async #refreshProviders(record, cancellation) {
        const { generation } = record;
        await cancellation;
        if (!this.#isCurrent(generation)) return;
        const section = this.#getDocument().getElementById('socialLoginSection');
        if (!section) return this.#finishGeneration(generation);
        this.#state.providers = [];
        this.#renderProviders([]);
        if (!this.#deps.isAvailable()) return this.#finishGeneration(generation);

        this.#setStatus('');
        const providersUrl = this.#deps.getServerAuthUrl('/auth/social-providers');
        for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
                const response = await this.#fetchWithAbort(providersUrl, {
                    method: 'GET',
                    credentials: 'include',
                    cache: 'no-store',
                    headers: { Accept: 'application/json' }
                }, generation);
                this.#requireCurrent(generation);
                if (!response.ok) return this.#finishGeneration(generation);
                const payload = await response.json().catch(() => ({}));
                this.#requireCurrent(generation);
                const providers = Boolean(payload?.enabled) && Array.isArray(payload?.providers)
                    ? payload.providers.map((provider) => this.#normalizeProvider(provider)).filter(Boolean)
                    : [];
                this.#state.providers = providers;
                this.#renderProviders(providers);
                return this.#finishGeneration(generation);
            } catch (error) {
                if (!this.#isCurrent(generation) || error?.code === 'SOCIAL_LOGIN_CANCELLED' || error?.name === 'AbortError') return;
                if (attempt === 0 && this.#isTransientFetchError(error)) {
                    try {
                        await this.#wait(250, generation);
                    } catch (waitError) {
                        if (!this.#isCurrent(generation) || waitError?.code === 'SOCIAL_LOGIN_CANCELLED') return;
                        throw waitError;
                    }
                    continue;
                }
                this.#state.lastError = 'provider-metadata-failed';
                this.#deps.logger?.client?.warn('[SocialProviderLoginOwner] Failed to load social provider metadata', error);
                this.#state.providers = [];
                this.#renderProviders([]);
                return this.#finishGeneration(generation);
            }
        }
    }

    startProviderLogin(providerId) {
        const stopped = this.#state.destroyed || this.#state.stopped;
        if (stopped || this.#state.retirements.size > 0) {
            return Promise.resolve({ outcome: 'refused', reason: 'login-unavailable' });
        }
        const normalizedProviderId = (providerId || '');
        if (!normalizedProviderId || !this.#deps.isAvailable()) return Promise.resolve();
        const admission = this.#deps.admitSocialLogin();
        if (admission.outcome === 'refused') return Promise.resolve(admission);
        if (admission.outcome !== 'admitted' || !admission.operation) {
            throw new Error('SocialProviderLoginOwner received invalid login admission');
        }
        const availableProvider = this.#state.providers.find((provider) => provider.id === normalizedProviderId);
        if (!availableProvider) {
            this.#setStatus('Selected provider is unavailable.', 'error');
            this.#deps.finishSocialLogin(admission.operation, 'disposed');
            return Promise.resolve();
        }

        const { generation, cancellation } = this.#beginGeneration('starting');
        this.#setBusy(true);
        this.#setStatus(`Opening ${availableProvider.name} sign-in...`, 'info');
        this.#clearPasswordLoginStatus();
        return this.#runChild(generation, admission.operation, (record) => (
            this.#startProviderLogin(record, cancellation, normalizedProviderId)
        ));
    }

    async #startProviderLogin(record, cancellation, normalizedProviderId) {
        const { generation } = record;
        let attemptId = null;
        let preparePromise = null;
        let disposition = 'failed';

        try {
            await cancellation;
            disposition = 'disposed';
            this.#requireCurrent(generation);
            const sessionCommitLease = this.#deps.createSessionCommitLease();
            record.sessionCommitLease = sessionCommitLease;
            this.#state.sessionCommitLease = sessionCommitLease;
            preparePromise = this.#deps.prepareDesktopSocialOAuth({ authScope: this.#deps.getAuthScope() });
            record.pendingPrepare = preparePromise;
            this.#state.pendingPrepare = preparePromise;
            const prepared = validatePreparePayload(await preparePromise);
            if (this.#state.pendingPrepare === preparePromise) this.#state.pendingPrepare = null;
            attemptId = prepared.attemptId;
            record.attemptId = attemptId;
            this.#requireCurrent(generation);
            this.#state.activeAttemptId = attemptId;

            const inviteCode = this.#readSocialInviteCode();
            const startResponse = await this.#fetchWithAbort(this.#deps.getServerAuthUrl('/auth/desktop/social/start'), {
                method: 'POST',
                credentials: 'omit',
                cache: 'no-store',
                redirect: 'error',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json'
                },
                body: JSON.stringify({
                    provider: normalizedProviderId,
                    redirectUri: prepared.redirectUri,
                    state: prepared.state,
                    codeChallenge: prepared.codeChallenge,
                    codeChallengeMethod: 'S256',
                    ...(inviteCode === '' ? {} : { inviteCode })
                })
            }, generation);
            const startPayload = await startResponse.json().catch(() => ({}));
            this.#requireCurrent(generation);
            if (!startResponse.ok) throw new Error(startPayload?.error || 'Unable to start social login');
            const start = validateStartPayload(startPayload, this.#deps.getServerAuthUrl);

            this.#state.phase = 'opening-provider';
            const openResult = await this.#deps.openDesktopSocialAuthorization({
                authorizationUrl: start.authorizationUrl,
                authScope: this.#deps.getAuthScope()
            });
            this.#requireCurrent(generation);
            if (openResult && openResult.success === false) {
                throw new Error(openResult.error || 'Failed to open provider sign-in page');
            }

            this.#setStatus('Waiting for provider confirmation...', 'info');
            this.#state.phase = 'awaiting-loopback';
            const completion = validateAwaitPayload(await this.#deps.awaitDesktopSocialOAuth({ attemptId }));
            this.#requireCurrent(generation);
            if (completion.status === 'provider-error') {
                this.#setStatus('Provider sign-in was not completed. Please try again.', 'error');
                return;
            }
            if (completion.status === 'timeout') {
                this.#setStatus('Social login timed out. Please try again.', 'error');
                return;
            }
            if (completion.status === 'cancelled') return;
            if (this.#state.acceptedGeneration === generation) return;

            this.#state.acceptedGeneration = generation;
            this.#state.phase = 'accepting-session';
            validateCompletePayload(await this.#deps.completeDesktopSocialOAuth({ attemptId }));
            this.#requireCurrent(generation);
            this.#state.phase = 'completing-session';
            await this.#deps.completeDesktopSocialSession({
                autoConnect: true,
                sessionCommitLease
            });
            disposition = 'adopted';
            this.#requireCurrent(generation);
            this.#setStatus('Login successful!', 'success');
        } catch (error) {
            if (this.#isCurrent(generation) && error?.code !== 'SOCIAL_LOGIN_CANCELLED' && error?.name !== 'AbortError') {
                this.#state.lastError = 'social-login-failed';
                this.#deps.logger?.client?.error('[SocialProviderLoginOwner] Social login error', error);
                this.#setStatus(error?.message || 'Social login failed. Please try again.', 'error');
            }
        } finally {
            try {
                await this.#disposeAttempt(record);
                this.#revokeLease(record);
                if (this.#isCurrent(generation)) {
                    this.#state.sessionCommitLease = null;
                    if (this.#state.activeAttemptId === attemptId) this.#state.activeAttemptId = null;
                    this.#state.pendingPrepare = null;
                    this.#clearWait();
                    this.#abortRequests();
                    this.#state.phase = 'idle';
                }
            } catch (error) {
                disposition = 'failed';
                this.#deps.finishSocialLogin(record.operation, disposition);
                throw error;
            }
            this.#deps.finishSocialLogin(record.operation, disposition);
        }
    }

    cancel() {
        if (this.#state.destroyed) return Promise.resolve();
        const { cancellation, children } = this.#beginGeneration('idle');
        this.#setStatus('');
        const retirement = this.#settleChildren([cancellation, ...children.map((record) => record.body)]);
        this.#state.retirements.add(retirement);
        retirement.then(() => this.#state.retirements.delete(retirement), () => {});
        return retirement;
    }

    async stop() {
        if (this.#state.destroyed) return;
        this.#state.stopped = true;
        this.#removeClickHandler();
        this.#setBusy(true);
        await this.cancel();
        this.#state.providers = [];
        this.#state.lastError = null;
        this.#renderProviders([]);
    }

    async destroy() {
        if (this.#state.destroyed) return;
        await this.stop();
        this.#state.destroyed = true;
    }

    getDiagnostics() {
        return Object.freeze({
            installed: Boolean(this.#state.installedTarget),
            providerIds: Object.freeze(this.#state.providers.map((provider) => provider.id)),
            generation: this.#state.generation,
            phase: this.#state.phase,
            activeRequestCount: this.#state.controllers.size,
            waitTimerActive: this.#state.waitTimer !== null,
            hasActiveAttempt: Array.from(this.#state.children).some((record) => Boolean(record.attemptId || record.pendingPrepare)),
            lastError: this.#state.lastError,
            destroyed: this.#state.destroyed
        });
    }

    #assertUsable() {
        if (this.#state.destroyed) throw new Error('SocialProviderLoginOwner is destroyed');
    }

    #getDocument() {
        const document = this.#deps.getDocument();
        if (!document || typeof document.getElementById !== 'function' || typeof document.createElement !== 'function') {
            throw new Error('SocialProviderLoginOwner requires a browser document');
        }
        return document;
    }

    #beginGeneration(phase) {
        const children = Array.from(this.#state.children);
        this.#state.generation += 1;
        const generation = this.#state.generation;
        this.#state.phase = phase;
        this.#state.activeAttemptId = null;
        this.#state.pendingPrepare = null;
        this.#state.sessionCommitLease = null;
        this.#state.acceptedGeneration = null;
        this.#state.lastError = null;
        this.#clearWait(createCancellationError());
        this.#abortRequests();
        for (const record of children) this.#revokeLease(record);
        const cancellation = this.#settleChildren(children.map((record) => this.#disposeAttempt(record)));
        return { generation, cancellation, children };
    }

    #runChild(generation, operation, body) {
        const record = {
            generation, operation, body: null, attemptId: null,
            pendingPrepare: null, sessionCommitLease: null, disposal: null
        };
        this.#state.children.add(record);
        record.body = Promise.resolve().then(() => body(record));
        record.body.then(() => this.#state.children.delete(record), () => {});
        return record.body;
    }

    async #settleChildren(promises) {
        const results = await Promise.allSettled(promises);
        const failures = [...new Set(results.filter((result) => result.status === 'rejected').map((result) => result.reason))];
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) throw new AggregateError(failures, 'Social login retirement failed');
    }

    #revokeLease(record) {
        if (record.sessionCommitLease === null) return;
        this.#deps.revokeSessionCommitLease(record.sessionCommitLease);
        record.sessionCommitLease = null;
    }

    #disposeAttempt(record) {
        if (record.disposal) return record.disposal;
        record.disposal = (async () => {
            let attemptId = record.attemptId;
            if (!attemptId && record.pendingPrepare) {
                try {
                    attemptId = validatePreparePayload(await record.pendingPrepare).attemptId;
                } catch {
                    return;
                }
            }
            if (attemptId) await this.#deps.cancelDesktopSocialOAuth({ attemptId });
        })();
        return record.disposal;
    }

    #finishGeneration(generation) {
        if (this.#isCurrent(generation)) this.#state.phase = 'idle';
    }

    #isCurrent(generation) {
        return !this.#state.destroyed && !this.#state.stopped && generation === this.#state.generation;
    }

    #requireCurrent(generation) {
        if (!this.#isCurrent(generation)) throw createCancellationError();
    }

    async #fetchWithAbort(url, options, generation) {
        this.#requireCurrent(generation);
        const controller = this.#deps.createAbortController();
        if (!controller || typeof controller.abort !== 'function' || !controller.signal) {
            throw new Error('SocialProviderLoginOwner createAbortController() returned an invalid controller');
        }
        this.#state.controllers.add(controller);
        try {
            return await this.#deps.fetch(url, { ...options, signal: controller.signal });
        } finally {
            this.#state.controllers.delete(controller);
        }
    }

    #abortRequests() {
        const controllers = Array.from(this.#state.controllers);
        this.#state.controllers.clear();
        for (const controller of controllers) {
            try {
                controller.abort();
            } catch {
                // Duplicate aborts are harmless.
            }
        }
    }

    #clearWait(error = null) {
        if (this.#state.waitTimer !== null) {
            this.#deps.clearTimer(this.#state.waitTimer);
            this.#state.waitTimer = null;
        }
        const reject = this.#state.waitReject;
        this.#state.waitReject = null;
        if (error && typeof reject === 'function') reject(error);
    }

    #wait(delayMs, generation) {
        const normalizedDelayMs = Math.max(0, Math.round(Number(delayMs) || 0));
        if (normalizedDelayMs <= 0) {
            this.#requireCurrent(generation);
            return Promise.resolve();
        }
        this.#clearWait();
        return new Promise((resolve, reject) => {
            this.#requireCurrent(generation);
            this.#state.waitReject = reject;
            this.#state.waitTimer = this.#deps.setTimer(() => {
                this.#state.waitTimer = null;
                this.#state.waitReject = null;
                if (!this.#isCurrent(generation)) return reject(createCancellationError());
                resolve();
            }, normalizedDelayMs);
        });
    }

    #isTransientFetchError(error) {
        const message = String(resolveErrorMessage(error)).toLowerCase();
        return error?.name === 'TypeError' || isTransientFetchMessage(message);
    }

    #normalizeProvider(provider) {
        const id = (provider?.id || '');
        const name = resolveFirstText([provider?.name, provider?.displayName, id]);
        return id && name ? Object.freeze({ id, name }) : null;
    }

    #renderProviders(providers) {
        const document = this.#getDocument();
        const section = document.getElementById('socialLoginSection');
        const container = document.getElementById('socialLoginButtons');
        if (!section || !container) return;
        container.replaceChildren();
        for (const provider of providers) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'secondary social-login-button';
            button.dataset.providerId = provider.id;
            button.textContent = provider.name;
            container.appendChild(button);
        }
        section.style.display = container.childElementCount > 0 ? 'block' : 'none';
        this.#setBusy(this.#state.phase !== 'idle');
    }

    #readSocialInviteCode() {
        return String(this.#getDocument().getElementById('socialInviteCode')?.value ?? '');
    }

    #setStatus(message = '', type = '') {
        const status = this.#getDocument().getElementById('socialLoginStatus');
        if (!status) return;
        status.textContent = message;
        status.className = type ? `status-text ${type}` : 'status-text';
    }

    #setBusy(isBusy) {
        const container = this.#getDocument().getElementById('socialLoginButtons');
        if (!container) return;
        const unavailable = this.#state.stopped || this.#state.retirements.size > 0;
        container.querySelectorAll('button').forEach((button) => {
            button.disabled = Boolean(isBusy || unavailable);
        });
    }

    #clearPasswordLoginStatus() {
        const status = this.#getDocument().getElementById('loginStatus');
        if (!status) return;
        status.textContent = '';
        status.className = 'status-text ';
    }

    #removeClickHandler() {
        if (this.#state.installedTarget && this.#state.clickHandler) {
            this.#state.installedTarget.removeEventListener('click', this.#state.clickHandler);
        }
        this.#state.installedTarget = null;
        this.#state.clickHandler = null;
    }
}

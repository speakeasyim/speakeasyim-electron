import { assertLocalSealStatus, assertLocalSealResult } from '../../shared/localSealContract.mjs';
import { describeSignInFailure } from '../client-v2/shared/commandResultCopy.js';
import { assertAuthPersistenceStatus, assertStoredSessionOutcome, SAFE_STORAGE_KEY_LOST } from '../../shared/authPersistenceContract.mjs';
import { parseBetterAuthId } from '../../shared/idFamilyContract.mjs';
import { assertExactRegistrationPolicyDTO } from '../../shared/registrationPolicyContract.mjs';
import { isExpectedPreconditionError } from '../client-v2/shared/preconditionErrorCodes.js';

function requireFunction(target, name, ownerName = 'AuthSessionPresentationOwner') {
    if (typeof target?.[name] !== 'function') {
        throw new Error(`${ownerName} requires function dependency: ${name}`);
    }
    return target[name].bind(target);
}

function requireOwner(owner, name, functions) {
    if (!owner || typeof owner !== 'object' || Array.isArray(owner)) {
        throw new Error(`AuthSessionPresentationOwner requires ${name}`);
    }
    for (const functionName of functions) {
        requireFunction(owner, functionName, `AuthSessionPresentationOwner ${name}`);
    }
    return owner;
}

function normalizeText(value) {
    return typeof value === 'string' ? value.trim() : '';
}

const INVITE_CODE_LABELS = new Map([
    [true, 'Invite Code (required):'],
    [false, 'Invite Code (optional):'],
    [null, 'Invite Code:']
]);
const LOGOUT_OBSERVATION_TIMEOUT_MS = 20_000;


export class AuthSessionPresentationOwner {
    #deps;
    #state;

    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) {
            throw new Error('AuthSessionPresentationOwner requires a dependencies object');
        }

        const authSessionState = dependencies.authSessionState;
        if (!authSessionState || typeof authSessionState !== 'object' || Array.isArray(authSessionState)) {
            throw new Error('AuthSessionPresentationOwner requires authSessionState');
        }
        const sessionCommands = dependencies.sessionCommands;
        if (!sessionCommands || typeof sessionCommands !== 'object' || Array.isArray(sessionCommands)) {
            throw new Error('AuthSessionPresentationOwner requires sessionCommands');
        }

        this.#deps = Object.freeze({
            logger: dependencies.logger,
            getCurrentUser: requireFunction(authSessionState, 'getCurrentUser', 'AuthSessionPresentationOwner authSessionState'),
            setSession: requireFunction(authSessionState, 'setSession', 'AuthSessionPresentationOwner authSessionState'),
            clearSession: requireFunction(authSessionState, 'clearSession', 'AuthSessionPresentationOwner authSessionState'),
            getDocument: requireFunction(dependencies, 'getDocument'),
            fetch: requireFunction(dependencies, 'fetch'),
            scheduleTimeout: requireFunction(dependencies, 'scheduleTimeout'),
            clearScheduledTimeout: requireFunction(dependencies, 'clearScheduledTimeout'),
            getActiveServerProfile: requireFunction(dependencies, 'getActiveServerProfile'),
            createProfileServerUrl: requireFunction(dependencies, 'createProfileServerUrl'),
            createProfileAuthScope: requireFunction(dependencies, 'createProfileAuthScope'),
            getLocalSealStatus: requireFunction(dependencies, 'getLocalSealStatus'),
            createLocalSealPassphrase: requireFunction(dependencies, 'createLocalSealPassphrase'),
            unlockLocalSeal: requireFunction(dependencies, 'unlockLocalSeal'),
            awaitAuthPersistence: requireFunction(dependencies, 'awaitAuthPersistence'),
            retryAuthPersistence: requireFunction(dependencies, 'retryAuthPersistence'),
            resumeIdentityAfterAuthPersistence: requireFunction(dependencies, 'resumeIdentityAfterAuthPersistence'),
            clearStoredCredentials: requireFunction(dependencies, 'clearStoredCredentials'),
            disconnect: requireFunction(dependencies, 'disconnect'),
            setSidebarConnectionStatus: requireFunction(dependencies, 'setSidebarConnectionStatus'),
            showSignInPanel: requireFunction(dependencies, 'showSignInPanel'),
            dispatchE2eeSessionSignedOut: requireFunction(dependencies, 'dispatchE2eeSessionSignedOut'),
            restorePersistedSession: requireFunction(sessionCommands, 'restorePersistedSession', 'AuthSessionPresentationOwner sessionCommands'),
            login: requireFunction(sessionCommands, 'login', 'AuthSessionPresentationOwner sessionCommands'),
            registerAccount: requireFunction(sessionCommands, 'registerAccount', 'AuthSessionPresentationOwner sessionCommands'),
            logout: requireFunction(sessionCommands, 'logout', 'AuthSessionPresentationOwner sessionCommands'),
            socialProviderLoginOwner: requireOwner(dependencies.socialProviderLoginOwner, 'socialProviderLoginOwner', [
                'install',
                'refreshProviders',
                'cancel',
                'stop',
                'getDiagnostics'
            ]),
            authProfileOwner: requireOwner(dependencies.authProfileOwner, 'authProfileOwner', [
                'install',
                'presentCurrentUser',
                'clearPresentation',
                'stop',
                'getDiagnostics'
            ]),
            twoFactorUiOwner: requireOwner(dependencies.twoFactorUiOwner, 'twoFactorUiOwner', [
                'install',
                'beginChallenge',
                'clearChallenge',
                'refreshSecurity',
                'stop',
                'getDiagnostics'
            ])
        });

        this.source = 'client-v2-auth-session-presentation-owner';
        this.#state = {
            installed: false,
            destroyed: false,
            stopped: false,
            twoFactorPending: false,
            generation: 0,
            bindings: [],
            timers: new Set(),
            inFlightByKind: new Map(),
            loginChildren: new Set(),
            serverUnavailableRetry: null,
            serverUnavailableRetryCount: 0,
            persistenceChildren: new Set(),
            localSealChildren: new Set(),
            localSealAdmission: null,
            localSealPresentation: null,
            registrationPolicyChildren: new Set(),
            sessionCommitAuthority: Symbol('auth-session-commit-authority'),
            sessionCommitGeneration: 0,
            revokedSessionCommitLeases: new WeakSet(),
            phase: 'idle',
            lastStatus: null,
            lastError: null,
            inviteCodeRequired: null,
            handlers: {
                loginClick: this.#handleLoginEvent.bind(this),
                signupClick: this.#handleSignupEvent.bind(this),
                resetClick: this.#handlePasswordResetEvent.bind(this),
                logoutClick: this.#handleLogoutEvent.bind(this),
                loginSubmit: this.#handleLoginEvent.bind(this),
                signupSubmit: this.#handleSignupEvent.bind(this),
                resetSubmit: this.#handlePasswordResetEvent.bind(this),
                passwordConfirmation: this.#handlePasswordConfirmation.bind(this),
                forgetMe: this.#handleForgetMeEvent.bind(this),
                showSignup: this.#handleShowSignup.bind(this),
                showLogin: this.#handleShowLogin.bind(this),
                showReset: this.#handleShowReset.bind(this),
                backToLogin: this.#handleShowLogin.bind(this)
            }
        };
    }

    #assertUsable() {
        if (this.#state.destroyed) {
            throw new Error('AuthSessionPresentationOwner is destroyed');
        }
    }

    #document() {
        const documentObject = this.#deps.getDocument();
        if (!documentObject || typeof documentObject.getElementById !== 'function') {
            throw new Error('AuthSessionPresentationOwner requires a document runtime');
        }
        return documentObject;
    }

    #element(id) {
        return this.#document().getElementById(id);
    }

    #bind(target, type, handler) {
        if (!target) return;
        if (typeof target.addEventListener !== 'function' || typeof target.removeEventListener !== 'function') {
            throw new Error(`AuthSessionPresentationOwner target for ${type} must support event listeners`);
        }
        target.addEventListener(type, handler);
        this.#state.bindings.push({ target, type, handler });
    }

    #unbindAll() {
        for (const binding of this.#state.bindings.splice(0)) {
            binding.target.removeEventListener(binding.type, binding.handler);
        }
        this.#state.installed = false;
    }

    #clearTimers() {
        for (const handle of this.#state.timers) {
            this.#deps.clearScheduledTimeout(handle);
        }
        this.#state.timers.clear();
    }

    #invalidate() {
        this.#state.generation += 1;
        this.#clearTimers();
        const login = this.#state.inFlightByKind.get('login');
        this.#state.inFlightByKind.clear();
        if (login) this.#state.inFlightByKind.set('login', login);
        return this.#state.generation;
    }

    #isCurrent(generation) {
        return !this.#state.destroyed && this.#state.generation === generation;
    }

    #invalidateSessionCommitLeases() {
        this.#retireServerUnavailableRetry();
        this.#state.serverUnavailableRetryCount = 0;
        this.#hidePersistenceNotice();
        this.#state.sessionCommitGeneration += 1;
        this.#state.sessionCommitAuthority = Symbol('auth-session-commit-authority');
        this.#state.revokedSessionCommitLeases = new WeakSet();
    }

    createSessionCommitLease() {
        this.#assertUsable();
        const profile = this.#deps.getActiveServerProfile();
        const authScope = this.#deps.createProfileAuthScope(profile);
        return Object.freeze({
            authority: this.#state.sessionCommitAuthority,
            generation: this.#state.sessionCommitGeneration,
            authScope
        });
    }

    beginSignOut() {
        this.#assertUsable();
        this.#invalidateSessionCommitLeases();
        return this.createSessionCommitLease();
    }

    isSessionCommitLeaseCurrent(lease) {
        if (this.#state.destroyed) return false;
        const profile = this.#deps.getActiveServerProfile();
        const currentAuthScope = this.#deps.createProfileAuthScope(profile);
        return Boolean(lease
            && typeof lease === 'object'
            && lease.authority === this.#state.sessionCommitAuthority
            && lease.generation === this.#state.sessionCommitGeneration
            && lease.authScope?.serverProfileId === currentAuthScope.serverProfileId
            && lease.authScope?.serverUrl === currentAuthScope.serverUrl
            && !this.#state.revokedSessionCommitLeases.has(lease));
    }

    assertSessionCommitLease(lease) {
        this.#assertUsable();
        if (!this.isSessionCommitLeaseCurrent(lease)) {
            const error = new Error('Authentication command belongs to a stale server-profile session scope');
            error.code = 'AUTH_SESSION_SCOPE_STALE';
            throw error;
        }
        return lease;
    }

    revokeSessionCommitLease(lease) {
        if (lease && typeof lease === 'object') {
            this.#state.revokedSessionCommitLeases.add(lease);
        }
    }

    #schedule(callback, delayMs, generation = this.#state.generation) {
        let handle = null;
        handle = this.#deps.scheduleTimeout(() => {
            this.#state.timers.delete(handle);
            if (this.#isCurrent(generation)) callback();
        }, delayMs);
        this.#state.timers.add(handle);
        return handle;
    }

    #claimOperation(kind) {
        if (this.#state.inFlightByKind.has(kind)) return null;
        const token = Symbol(kind);
        this.#state.inFlightByKind.set(kind, token);
        return token;
    }

    #isOperationCurrent(kind, token, generation) {
        return this.#isCurrent(generation) && this.#state.inFlightByKind.get(kind) === token;
    }

    #releaseOperation(kind, token) {
        if (this.#state.inFlightByKind.get(kind) === token) {
            this.#state.inFlightByKind.delete(kind);
        }
    }

    #isLoginSurfaceAvailable() {
        return this.#state.installed && !this.#state.destroyed && !this.#state.stopped
            && !this.#state.twoFactorPending && !this.#deps.getCurrentUser();
    }

    #projectLoginAdmission() {
        const available = this.#isLoginSurfaceAvailable();
        const operation = this.#state.inFlightByKind.get('login');
        const passwordButton = this.#element('btn_login');
        if (passwordButton) passwordButton.disabled = !available || Boolean(operation && operation.kind !== 'social');
        const socialUnavailable = Boolean(operation) || this.#state.serverUnavailableRetry !== null;
        this.#element('socialLoginButtons')?.querySelectorAll('button').forEach((button) => {
            button.disabled = !available || socialUnavailable;
        });
        this.#projectServerUnavailableNotice();
    }

    #projectServerUnavailableNotice() {
        const notice = this.#element('serverUnavailableNotice');
        if (notice) notice.hidden = this.#state.serverUnavailableRetry === null;
    }

    #reserveLoginOperation(kind) {
        if (kind === 'social' && this.#state.serverUnavailableRetry !== null) return null;
        if (!this.#isLoginSurfaceAvailable()) return null;
        const current = this.#state.inFlightByKind.get('login');
        if (current && !(kind === 'password' && current.kind === 'social')) return null;
        const operation = { kind, body: null };
        this.#state.inFlightByKind.set('login', operation);
        this.#projectLoginAdmission();
        return operation;
    }

    #beginLoginTransition(kind, excludeChild = null) {
        this.#invalidate();
        const operation = Object.freeze({ kind, children: Array.from(this.#state.loginChildren).filter((child) => child !== excludeChild).map((child) => child.body) });
        this.#state.inFlightByKind.set('login', operation);
        this.#projectLoginAdmission();
        return operation;
    }

    async #joinLoginChildren(operation) {
        const results = await Promise.allSettled(operation.children);
        const failures = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) throw new AggregateError(failures, 'Authentication login retirement failed');
    }

    #isLoginOperationCurrent(operation) {
        return !this.#state.destroyed && !this.#state.stopped
            && this.#state.inFlightByKind.get('login') === operation;
    }

    #finishLoginOperation(operation, disposition) {
        if (!['adopted', 'disposed', 'failed'].includes(disposition)) {
            throw new Error('AuthSessionPresentationOwner received an invalid login disposition');
        }
        if (disposition !== 'failed') this.#releaseOperation('login', operation);
        this.#projectLoginAdmission();
    }

    admitSocialLogin() {
        const operation = this.#reserveLoginOperation('social');
        return operation ? { outcome: 'admitted', operation } : { outcome: 'refused', reason: 'login-unavailable' };
    }

    finishSocialLogin(operation, disposition) {
        this.#finishLoginOperation(operation, disposition);
    }

    #setStatus(elementId, message, type, category = null) {
        const element = this.#element(elementId);
        if (element) {
            element.textContent = message;
            element.className = `status-text${type ? ` ${type}` : ''}`;
        }
        this.#state.lastStatus = category;
    }

    #setDisplay(id, display) {
        const element = this.#element(id);
        if (element) element.style.display = display;
    }

    #setForgetMeVisibility(visible) {
        const display = visible ? 'inline' : 'none';
        this.#setDisplay('forgetMeLink', display);
        this.#setDisplay('forgetMeSeparator', display);
    }

    #clearForm(formId) {
        const form = this.#element(formId);
        if (!form) return;
        for (const input of form.querySelectorAll('input:not([type="checkbox"])')) {
            input.value = '';
        }
        for (const checkbox of form.querySelectorAll('input[type="checkbox"]')) {
            checkbox.checked = false;
        }
        for (const statusElement of form.querySelectorAll('.status-text')) {
            statusElement.textContent = '';
            statusElement.className = 'status-text';
        }
    }

    #resetOwnedForms() {
        this.#clearForm('loginForm');
        this.#clearForm('signupForm');
        this.#clearForm('passwordResetForm');
        for (const id of ['btn_login', 'btn_signup', 'btn_resetPassword']) {
            const button = this.#element(id);
            if (button) button.disabled = false;
        }
        const confirmation = this.#element('signupConfirmPassword');
        confirmation?.setCustomValidity?.('');
        this.#applyRegistrationPolicy();
        this.#projectLoginAdmission();
    }

    #applyRegistrationPolicy() {
        const required = this.#state.inviteCodeRequired;
        const label = this.#element('inviteCodeLabel');
        if (label) label.textContent = INVITE_CODE_LABELS.get(required);
        const input = this.#element('inviteCode');
        if (!input) return;
        if (required === true) {
            input.setAttribute?.('required', '');
            return;
        }
        input.removeAttribute?.('required');
    }

    #refreshRegistrationPolicy(generation) {
        if (this.#state.stopped || !this.#isCurrent(generation)) return Promise.resolve();
        const child = this.#readRegistrationPolicy(generation);
        this.#state.registrationPolicyChildren.add(child);
        const settled = () => this.#state.registrationPolicyChildren.delete(child);
        void child.then(settled, settled);
        return child;
    }

    async #readRegistrationPolicy(generation) {
        try {
            const profile = this.#deps.getActiveServerProfile();
            const serverUrl = this.#deps.createProfileServerUrl(profile);
            const response = await this.#deps.fetch(`${serverUrl}/auth/registration-policy`, {
                method: 'GET',
                headers: { Accept: 'application/json' },
                cache: 'no-store'
            });
            if (!this.#isCurrent(generation)) return;
            if (!response.ok) {
                throw new Error(`Registration policy request failed: ${response.status}`);
            }
            const payload = await response.json();
            if (!this.#isCurrent(generation)) return;
            this.#state.inviteCodeRequired = assertExactRegistrationPolicyDTO(payload).inviteCodeRequired;
        } catch (error) {
            if (!this.#isCurrent(generation)) return;
            this.#state.inviteCodeRequired = null;
            this.#state.lastError = 'registration-policy-unavailable';
            this.#deps.logger?.client?.debug('[AuthSessionPresentationOwner] Registration policy unavailable', error);
        }
        if (!this.#isCurrent(generation)) return;
        this.#applyRegistrationPolicy();
    }

    #setAuthenticatedPresentationVisible(visible) {
        this.#setDisplay('settingsProfileSection', visible ? 'block' : 'none');
        this.#setDisplay('userStatusDisplay', visible ? 'flex' : 'none');
        this.#setDisplay('sidebarAuthActions', visible ? 'block' : 'none');
        this.#setDisplay('fs_connection', 'block');
    }

    async #presentLoginForm({ storedEmail = '', clearSession = true, cancelSocial = true, operation = null, excludeChild = null, storedSessionOutcome = null } = {}) {
        this.#assertUsable();
        if (clearSession) {
            this.#invalidateSessionCommitLeases();
        }
        operation ??= this.#beginLoginTransition('presentation', excludeChild);
        const generation = this.#state.generation;
        this.#state.phase = 'signed-out';
        if (cancelSocial) await this.#deps.socialProviderLoginOwner.cancel();
        await this.#joinLoginChildren(operation);
        if (!this.#isLoginOperationCurrent(operation)) return 'superseded';
        this.#deps.authProfileOwner.clearPresentation();
        this.#deps.twoFactorUiOwner.clearChallenge();
        this.#state.twoFactorPending = false;
        const endingSession = clearSession && this.#deps.getCurrentUser() !== null;
        if (clearSession) this.#deps.clearSession();
        if (endingSession) {
            await this.#observeRetirementReceipt(this.#deps.dispatchE2eeSessionSignedOut('session-ended'), [
                new Promise(resolve => resolve(this.#deps.disconnect({ manual: true })))
            ]);
            if (!this.#isLoginOperationCurrent(operation)) return 'superseded';
        }

        const loginEmail = this.#element('loginEmail');
        const preservedEmail = normalizeText(storedEmail) || normalizeText(loginEmail?.value);
        this.#setAuthenticatedPresentationVisible(false);
        this.showAuthForm('login');
        const localSeal = assertLocalSealStatus(await this.#deps.getLocalSealStatus());
        if (!this.#isLoginOperationCurrent(operation)) return 'superseded';
        if (localSeal.state === 'ready') this.#hideLocalSealNotice();
        else this.#showLocalSealNotice({
            mode: localSeal.protection === 'keyring' ? 'create' : 'unlock',
            onDone: localSeal.protection === 'keyring' ? async () => {} : () => this.#deps.restorePersistedSession({
                autoConnect: true,  sessionCommitLease: this.createSessionCommitLease()
            })
        });
        this.#resetOwnedForms();
        if (storedSessionOutcome === SAFE_STORAGE_KEY_LOST) {
            this.#setStatus('loginStatus', 'Saved sign-in on this device can no longer be read; sign in again', 'info', 'saved-sign-in-unreadable');
        }
        this.#deps.showSignInPanel();
        if (loginEmail) loginEmail.value = preservedEmail;
        this.#setForgetMeVisibility(Boolean(preservedEmail));

        await this.#refreshRegistrationPolicy(generation);
        if (!this.#isLoginOperationCurrent(operation)) return 'superseded';

        try {
            await this.#deps.socialProviderLoginOwner.refreshProviders();
        } catch (error) {
            if (this.#isCurrent(generation)) {
                this.#state.lastError = 'provider-refresh-failed';
                throw error;
            }
        }
        if (!this.#isLoginOperationCurrent(operation)) return 'superseded';
        this.#finishLoginOperation(operation, 'disposed');
        return 'presented';
    }

    async #handleLoginEvent(event) {
        event?.preventDefault?.();
        await this.#handleLogin();
    }

    async #handleSignupEvent(event) {
        event?.preventDefault?.();
        await this.#handleSignup();
    }

    async #handlePasswordResetEvent(event) {
        event?.preventDefault?.();
        await this.#handlePasswordReset();
    }

    async #handleLogoutEvent(event) {
        event?.preventDefault?.();
        const token = this.#claimOperation('logout');
        if (!token) return;
        this.#invalidateSessionCommitLeases();
        const operation = this.#beginLoginTransition('logout');
        this.#state.inFlightByKind.set('logout', token);
        const generation = this.#state.generation;
        try {
            await this.#deps.socialProviderLoginOwner.cancel();
            await this.#joinLoginChildren(operation);
            if (!this.#isLoginOperationCurrent(operation)) return;
            await this.#deps.logout({ reason: 'logout' });
        } catch (error) {
            if (!this.#isOperationCurrent('logout', token, generation)) return;
            this.#state.lastError = 'logout-failed';
            this.#deps.logger?.client?.error('[AuthSessionPresentationOwner] Logout failed', error);
            await this.clearSignedOutSession({ reason: 'logout' });
        } finally {
            this.#releaseOperation('logout', token);
        }
    }

    #handlePasswordConfirmation() {
        const password = this.#element('signupPassword');
        const confirmation = this.#element('signupConfirmPassword');
        if (!confirmation) return;
        confirmation.setCustomValidity(password && password.value !== confirmation.value
            ? 'Passwords do not match'
            : '');
    }

    async #handleForgetMeEvent(event) {
        event?.preventDefault?.();
        const token = this.#claimOperation('forget-me');
        if (!token) return;
        const generation = this.#state.generation;
        try {
            const profile = this.#deps.getActiveServerProfile();
            const authScope = this.#deps.createProfileAuthScope(profile);
            await this.#deps.clearStoredCredentials({ authScope });
            if (!this.#isOperationCurrent('forget-me', token, generation)) return;
            const loginEmail = this.#element('loginEmail');
            if (loginEmail) loginEmail.value = '';
            this.#setForgetMeVisibility(false);
            this.#deps.logger?.client?.info('[AuthSessionPresentationOwner] Stored credentials cleared');
        } catch (error) {
            if (!this.#isOperationCurrent('forget-me', token, generation)) return;
            this.#state.lastError = 'forget-me-failed';
            this.#deps.logger?.client?.error('[AuthSessionPresentationOwner] Failed to clear credentials', error);
        } finally {
            this.#releaseOperation('forget-me', token);
        }
    }

    #handleShowSignup(event) {
        event?.preventDefault?.();
        this.#refreshRegistrationPolicy(this.#state.generation);
        this.showAuthForm('signup');
    }

    #handleShowLogin(event) {
        event?.preventDefault?.();
        this.showAuthForm('login');
    }

    #handleShowReset(event) {
        event?.preventDefault?.();
        this.showAuthForm('reset');
    }

    async #handleLogin() {
        const email = normalizeText(this.#element('loginEmail')?.value);
        const password = String(this.#element('loginPassword')?.value ?? '');
        const rememberMe = this.#element('rememberMe')?.checked === true;
        if (!email || !password) {
            this.#setStatus('loginStatus', 'Please enter both email and password', 'error', 'login-validation');
            return;
        }

        const token = this.#reserveLoginOperation('password');
        if (!token) return;
        const retired = this.#retireServerUnavailableRetry();
        this.#state.loginChildren.add(token);
        token.body = this.#runPasswordLogin(token, { email, password, rememberMe, priorRetryBody: retired?.child?.body ?? null });
        token.body.then(() => this.#state.loginChildren.delete(token), () => {});
        await token.body;
    }

    async #runPasswordLogin(token, { email, password, rememberMe, priorRetryBody }) {
        const generation = this.#state.generation;
        const button = this.#element('btn_login');
        if (button) button.disabled = true;
        this.#setStatus('loginStatus', 'Logging in...', 'info', 'login-pending');
        let disposition = 'failed';
        try {
            await this.#deps.socialProviderLoginOwner.cancel();
            if (!this.#isLoginOperationCurrent(token)) return;
            if (priorRetryBody) {
                await priorRetryBody;
                if (!this.#isLoginOperationCurrent(token)) return;
            }
            disposition = 'disposed';
            const sessionCommitLease = this.createSessionCommitLease();
            await this.#deps.login({
                email,
                password,
                rememberMe,
                autoConnect: true,
                sessionCommitLease
            });
            if (!this.#isOperationCurrent('login', token, generation)) return;
            this.#clearForm('loginForm');
            this.#setStatus('loginStatus', 'Login successful!', 'success', 'login-success');
        } catch (error) {
            if (!this.#isOperationCurrent('login', token, generation)) return;
            if (error?.code === 'TWO_FACTOR_REQUIRED') {
                this.#state.twoFactorPending = true;
                const passwordInput = this.#element('loginPassword');
                if (passwordInput) passwordInput.value = '';
                this.#deps.twoFactorUiOwner.beginChallenge(error.twoFactorMethods);
                this.#state.lastStatus = 'two-factor-required';
                return;
            }
            this.#state.lastError = 'login-failed';
            const level = isExpectedPreconditionError(error) ? 'debug' : 'error';
            this.#deps.logger?.client?.[level]('[AuthSessionPresentationOwner] Login failed', error);
            const copy = describeSignInFailure({ code: error.code ?? null, message: error.message });
            this.#setStatus('loginStatus', copy.text, 'error', 'login-failed');
        } finally {
            this.#finishLoginOperation(token, this.#deps.getCurrentUser() ? 'adopted' : disposition);
        }
    }

    async #handleSignup() {
        const email = normalizeText(this.#element('signupEmail')?.value);
        const password = String(this.#element('signupPassword')?.value ?? '');
        const confirmPassword = String(this.#element('signupConfirmPassword')?.value ?? '');
        const name = normalizeText(this.#element('signupDisplayName')?.value);
        const inviteCode = this.#element('inviteCode')?.value || '';
        if (!email || !password || !confirmPassword || !name) {
            this.#setStatus('signupStatus', 'Please fill in all required fields', 'error', 'signup-validation');
            return;
        }
        if (this.#state.inviteCodeRequired === true && !inviteCode) {
            this.#setStatus('signupStatus', 'An invite code is required to register.', 'error', 'signup-validation');
            return;
        }
        if (password !== confirmPassword) {
            this.#setStatus('signupStatus', 'Passwords do not match', 'error', 'signup-validation');
            return;
        }
        if (password.length < 8) {
            this.#setStatus('signupStatus', 'Password must be at least 8 characters', 'error', 'signup-validation');
            return;
        }

        const token = this.#claimOperation('signup');
        if (!token) return;
        const retired = this.#retireServerUnavailableRetry();
        const generation = this.#state.generation;
        const button = this.#element('btn_signup');
        if (button) button.disabled = true;
        this.#setStatus('signupStatus', 'Creating account...', 'info', 'signup-pending');
        try {
            if (retired?.child?.body) {
                await retired.child.body;
                if (!this.#isOperationCurrent('signup', token, generation)) return;
            }
            const sessionCommitLease = this.createSessionCommitLease();
            const result = await this.#deps.registerAccount({
                email,
                password,
                name,
                inviteCode,
                autoConnect: true,
                sessionCommitLease
            });
            if (!this.#isOperationCurrent('signup', token, generation)) return;
            if (result?.authenticated !== true) {
                this.#clearForm('signupForm');
            }
            this.#setStatus('signupStatus', result?.message || 'Account created successfully!', 'success', 'signup-success');
            if (result?.authenticated !== true) {
                this.#schedule(() => this.showAuthForm('login'), 2000, generation);
            }
        } catch (error) {
            if (!this.#isOperationCurrent('signup', token, generation)) return;
            this.#state.lastError = 'signup-failed';
            if (isExpectedPreconditionError(error)) {
                this.#deps.logger?.client?.debug('[AuthSessionPresentationOwner] Signup failed', error);
            } else {
                this.#deps.logger?.client?.error('[AuthSessionPresentationOwner] Signup failed', error);
            }
            this.#setStatus('signupStatus', error?.message || 'Network error. Please try again.', 'error', 'signup-failed');
        } finally {
            if (this.#isOperationCurrent('signup', token, generation) && button) button.disabled = false;
            this.#releaseOperation('signup', token);
        }
    }

    async #handlePasswordReset() {
        const email = normalizeText(this.#element('resetEmail')?.value);
        if (!email) {
            this.#setStatus('resetStatus', 'Please enter your email address', 'error', 'reset-validation');
            return;
        }

        const token = this.#claimOperation('password-reset');
        if (!token) return;
        const generation = this.#state.generation;
        const button = this.#element('btn_resetPassword');
        if (button) button.disabled = true;
        this.#setStatus('resetStatus', 'Sending reset link...', 'info', 'reset-pending');
        try {
            const profile = this.#deps.getActiveServerProfile();
            const serverUrl = this.#deps.createProfileServerUrl(profile);
            const response = await this.#deps.fetch(`${serverUrl}/api/auth/request-password-reset`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email })
            });
            if (!this.#isOperationCurrent('password-reset', token, generation)) return;
            if (response.ok) {
                this.#clearForm('passwordResetForm');
                this.#setStatus('resetStatus', 'Password reset link sent! Check your email.', 'success', 'reset-success');
                this.#schedule(() => this.showAuthForm('login'), 2000, generation);
                return;
            }
            let message = `Server error: ${response.status} ${response.statusText}`;
            try {
                const result = await response.json();
                if (!this.#isOperationCurrent('password-reset', token, generation)) return;
                message = normalizeText(result?.message) || `Error: ${response.status}`;
            } catch {
                // The HTTP status remains the canonical error when the body is not JSON.
            }
            this.#setStatus('resetStatus', message, 'error', 'reset-failed');
        } catch (error) {
            if (!this.#isOperationCurrent('password-reset', token, generation)) return;
            this.#state.lastError = 'password-reset-failed';
            this.#deps.logger?.client?.error('[AuthSessionPresentationOwner] Password reset failed', error);
            this.#setStatus('resetStatus', 'Network error. Please try again.', 'error', 'reset-failed');
        } finally {
            if (this.#isOperationCurrent('password-reset', token, generation) && button) button.disabled = false;
            this.#releaseOperation('password-reset', token);
        }
    }

    install() {
        this.#assertUsable();
        this.#unbindAll();
        const handlers = this.#state.handlers;
        this.#bind(this.#element('btn_login'), 'click', handlers.loginClick);
        this.#bind(this.#element('btn_signup'), 'click', handlers.signupClick);
        this.#bind(this.#element('btn_resetPassword'), 'click', handlers.resetClick);
        this.#bind(this.#element('btn_logout'), 'click', handlers.logoutClick);
        this.#bind(this.#element('loginForm'), 'submit', handlers.loginSubmit);
        this.#bind(this.#element('signupForm'), 'submit', handlers.signupSubmit);
        this.#bind(this.#element('passwordResetForm'), 'submit', handlers.resetSubmit);
        this.#bind(this.#element('signupConfirmPassword'), 'input', handlers.passwordConfirmation);
        this.#bind(this.#element('forgetMeLink'), 'click', handlers.forgetMe);
        this.#bind(this.#element('btn_showSignup'), 'click', handlers.showSignup);
        this.#bind(this.#element('btn_showLogin'), 'click', handlers.showLogin);
        this.#bind(this.#element('forgotPasswordLink'), 'click', handlers.showReset);
        this.#bind(this.#element('btn_backToLogin'), 'click', handlers.backToLogin);
        this.#deps.socialProviderLoginOwner.install();
        this.#deps.authProfileOwner.install();
        this.#deps.twoFactorUiOwner.install();
        this.#state.installed = true;
        this.#state.stopped = false;
        this.#state.phase = 'installed';
        this.#projectLoginAdmission();
    }

    async stop() {
        if (this.#state.destroyed) return;
        this.#state.stopped = true;
        this.#invalidateSessionCommitLeases();
        const operation = this.#beginLoginTransition('retirement');
        this.#unbindAll();
        await this.#deps.socialProviderLoginOwner.stop();
        await this.#joinLoginChildren(operation);
        if (this.#state.persistenceChildren.size > 0) this.#deps.logger?.client?.debug('[AuthSessionPresentationOwner] stop waits for sign-in persistence', { pending: this.#state.persistenceChildren.size });
        await Promise.all(this.#state.persistenceChildren);
        await Promise.all(this.#state.localSealChildren);
        await Promise.all(this.#state.registrationPolicyChildren);
        this.#deps.authProfileOwner.stop();
        this.#deps.twoFactorUiOwner.stop();
        this.#resetOwnedForms();
        this.#projectLoginAdmission();
        this.#state.phase = 'stopped';
    }

    async destroy() {
        if (this.#state.destroyed) return;
        await this.stop();
        this.#state.destroyed = true;
        this.#state.phase = 'destroyed';
    }

    showAuthForm(formType) {
        this.#assertUsable();
        const normalized = normalizeText(formType);
        if (!['login', 'signup', 'reset'].includes(normalized)) {
            throw new Error(`AuthSessionPresentationOwner received unknown auth form: ${normalized || '<empty>'}`);
        }
        this.#setDisplay('loginForm', normalized === 'login' ? 'block' : 'none');
        this.#setDisplay('signupForm', normalized === 'signup' ? 'block' : 'none');
        this.#setDisplay('passwordResetForm', normalized === 'reset' ? 'block' : 'none');
        this.#state.phase = `${normalized}-form`;
    }

    async showLoginForm({ storedEmail = '', sessionCommitLease, storedSessionOutcome = null }) {
        assertStoredSessionOutcome(storedSessionOutcome);
        this.assertSessionCommitLease(sessionCommitLease);
        const retry = this.#state.serverUnavailableRetry;
        const parentChild = retry && retry.lease === sessionCommitLease ? retry.child : null;
        const outcome = await this.#presentLoginForm({ storedEmail, clearSession: true, excludeChild: parentChild, storedSessionOutcome });
        this.#deps.logger?.client?.debug('[AuthSessionPresentationOwner] Login transition intentionally invalidated the supplied session commit lease');
        return Object.freeze({ outcome });
    }

    async showUserStatus(user = this.#deps.getCurrentUser()) {
        this.#assertUsable();
        const expectedUserId = parseBetterAuthId(user?.id);
        if (!expectedUserId) {
            throw new Error('AuthSessionPresentationOwner requires a canonical authenticated user');
        }
        const generation = this.#state.generation;
        this.#setDisplay('loginForm', 'none');
        this.#setDisplay('signupForm', 'none');
        this.#setDisplay('passwordResetForm', 'none');
        this.#setAuthenticatedPresentationVisible(true);
        const resolvedUser = await this.#deps.authProfileOwner.presentCurrentUser(user);
        if (!this.#isCurrent(generation) || !resolvedUser) return null;
        const currentUser = this.#deps.getCurrentUser();
        if ((currentUser?.id ? parseBetterAuthId(currentUser.id) : null) !== expectedUserId) return null;
        this.#deps.twoFactorUiOwner.refreshSecurity(currentUser);
        this.#state.phase = 'authenticated';
        this.#deps.logger?.client?.debug('[AuthSessionPresentationOwner] Presented authenticated user', {
            userId: currentUser.id,
            hasDisplayName: Boolean(currentUser.displayName),
            hasAvatar: Boolean(currentUser.avatarUrl)
        });
        return currentUser;
    }

    #settleLocalSealAdmission(outcome) {
        const admission = this.#state.localSealAdmission;
        this.#state.localSealAdmission = null;
        admission?.resolve(outcome);
    }

    #hideLocalSealNotice() {
        this.#state.localSealPresentation = null;
        const notice = this.#element('localSealNotice');
        if (notice) notice.hidden = true;
        const form = this.#element('localSealForm');
        if (form) form.onsubmit = null;
        const skip = this.#element('localSealSkip');
        if (skip) skip.onclick = null;
        for (const id of ['localSealPassphrase', 'localSealPassphraseConfirm']) {
            const input = this.#element(id);
            if (input) input.value = '';
        }
    }

    #showLocalSealNotice({ mode, onDone }) {
        this.#hideLocalSealNotice();
        const notice = this.#element('localSealNotice');
        const form = this.#element('localSealForm');
        const passphrase = this.#element('localSealPassphrase');
        const confirmation = this.#element('localSealPassphraseConfirm');
        const submit = this.#element('localSealSubmit');
        const skip = this.#element('localSealSkip');
        const status = this.#element('localSealStatus');
        const presentation = { mode };
        this.#state.localSealPresentation = presentation;
        notice.hidden = false;
        notice.dataset.mode = mode;
        this.#element('localSealNoticeText').textContent = mode === 'create'
            ? "No system keyring is running, so this device can't save sign-ins or encryption keys. Saved sign-ins are kept and come back when a keyring such as GNOME Keyring or KWallet is running. To use encrypted chat now, protect this device with a passphrase."
            : 'Saved sign-ins and encryption keys on this device are protected with a passphrase.';
        confirmation.hidden = mode !== 'create';
        passphrase.autocomplete = mode === 'create' ? 'new-password' : 'current-password';
        submit.textContent = mode === 'create' ? 'Protect with passphrase' : 'Unlock';
        submit.disabled = false;
        skip.hidden = mode !== 'unlock-startup';
        status.textContent = '';
        skip.onclick = () => {
            this.#settleLocalSealAdmission('skipped');
            this.#hideLocalSealNotice();
        };
        form.onsubmit = event => {
            event.preventDefault();
            if (submit.disabled || this.#state.stopped || this.#state.localSealPresentation !== presentation) return;
            const value = passphrase.value;
            const confirm = confirmation.value;
            passphrase.value = '';
            confirmation.value = '';
            if (mode === 'create' && value !== confirm) {
                status.textContent = 'The passphrases do not match.';
                return;
            }
            submit.disabled = true;
            status.textContent = '';
            const task = (async () => {
                try {
                    const action = mode === 'create' ? 'create' : 'unlock';
                    const result = assertLocalSealResult(await (action === 'create'
                        ? this.#deps.createLocalSealPassphrase(value) : this.#deps.unlockLocalSeal(value)), action);
                    if (this.#state.stopped || this.#state.localSealPresentation !== presentation) return;
                    if (result.status === 'wrong-passphrase') status.textContent = 'That passphrase is not correct.';
                    else if (result.status === 'too-short') status.textContent = 'Use at least 8 characters.';
                    else if (result.status === 'created' || result.status === 'unlocked') {
                        this.#hideLocalSealNotice();
                        await onDone();
                    } else status.textContent = 'Device protection changed. Reopen this screen to continue.';
                } catch (error) {
                    this.#deps.logger?.client?.error('[AuthSessionPresentationOwner] Device protection failed', error);
                    if (this.#state.localSealPresentation === presentation) status.textContent = 'Could not open device protection. Try again.';
                } finally {
                    if (this.#state.localSealPresentation === presentation) submit.disabled = false;
                }
            })().finally(() => this.#state.localSealChildren.delete(task));
            this.#state.localSealChildren.add(task);
            return task;
        };
    }

    async admitLocalSeal({ sessionCommitLease }) {
        this.assertSessionCommitLease(sessionCommitLease);
        const status = assertLocalSealStatus(await this.#deps.getLocalSealStatus());
        this.assertSessionCommitLease(sessionCommitLease);
        if (status.protection !== 'passphrase' || status.state !== 'locked') return 'ready';
        this.#settleLocalSealAdmission('superseded');
        const admitted = new Promise(resolve => { this.#state.localSealAdmission = { resolve }; });
        this.#showLocalSealNotice({ mode: 'unlock-startup', onDone: async () => this.#settleLocalSealAdmission('unlocked') });
        return admitted;
    }

    #hidePersistenceNotice() {
        this.#settleLocalSealAdmission('superseded');
        this.#hideLocalSealNotice();
        const notice = this.#element('authPersistenceNotice');
        if (notice) notice.hidden = true;
        const retry = this.#element('authPersistenceRetry');
        if (retry) retry.onclick = null;
    }

    #watchPersistence(lease, retry) {
        if (!this.isSessionCommitLeaseCurrent(lease) || this.#state.stopped) return;
        const button = this.#element('authPersistenceRetry');
        if (button) button.disabled = true;
        const task = this.#observePersistence(lease, retry).finally(() => {
            this.#state.persistenceChildren.delete(task);
        });
        this.#state.persistenceChildren.add(task);
    }

    async #observePersistence(lease, retry) {
        const startedAtMs = Date.now();
        let outcome = 'unobserved';
        try {
            const persistence = retry ? this.#deps.retryAuthPersistence : this.#deps.awaitAuthPersistence;
            const result = await persistence({ authScope: lease.authScope });
            assertAuthPersistenceStatus(result, lease.authScope);
            outcome = result.status;
            if (!this.isSessionCommitLeaseCurrent(lease) || this.#state.stopped) return;
            if (result.status !== 'storage-unavailable') {
                if (retry && result.status === 'saved') {
                    await this.#deps.resumeIdentityAfterAuthPersistence({
                        clientProfileId: lease.authScope.serverProfileId,
                        userId: parseBetterAuthId(this.#deps.getCurrentUser().id)
                    });
                    if (!this.isSessionCommitLeaseCurrent(lease) || this.#state.stopped) return;
                }
                this.#hidePersistenceNotice();
                return;
            }
            const localSeal = assertLocalSealStatus(await this.#deps.getLocalSealStatus());
            if (!this.isSessionCommitLeaseCurrent(lease) || this.#state.stopped) return;
            if (localSeal.state !== 'ready') {
                this.#element('authPersistenceNotice').hidden = true;
                this.#showLocalSealNotice({ mode: localSeal.protection === 'keyring' ? 'create' : 'unlock',
                    onDone: async () => this.#watchPersistence(lease, true) });
                return;
            }
        } catch (error) {
            outcome = typeof error?.code === 'string' ? error.code : 'error';
            this.#deps.logger?.client?.error('[AuthSessionPresentationOwner] Could not observe sign-in persistence', error);
            if (!this.isSessionCommitLeaseCurrent(lease) || this.#state.stopped) return;
        } finally {
            this.#deps.logger?.client?.debug('[AuthSessionPresentationOwner] sign-in persistence settled', { elapsedMs: Date.now() - startedAtMs, outcome });
        }
        this.#element('authPersistenceNotice').hidden = false;
        const button = this.#element('authPersistenceRetry');
        button.disabled = false;
        button.onclick = () => this.#watchPersistence(lease, true);
    }

    async applyAuthenticatedSession({ user, token = null, sessionCommitLease } = {}) {
        this.#assertUsable();
        this.assertSessionCommitLease(sessionCommitLease);
        this.#invalidate();
        this.#state.serverUnavailableRetry = null;
        this.#state.serverUnavailableRetryCount = 0;
        this.#deps.setSession({ user, token });
        this.#watchPersistence(sessionCommitLease, false);
        this.#projectLoginAdmission();
        try {
            return await this.showUserStatus(this.#deps.getCurrentUser());
        } catch (error) {
            this.#state.lastError = 'authenticated-profile-presentation-failed';
            this.#deps.logger?.client?.error(
                '[AuthSessionPresentationOwner] Authenticated session committed but profile presentation failed',
                error
            );
            return this.#deps.getCurrentUser();
        }
    }

    async clearSignedOutSession({ reason = 'logout' } = {}) {
        this.#assertUsable();
        this.#invalidateSessionCommitLeases();
        const operation = this.#beginLoginTransition('sign-out');
        this.#deps.twoFactorUiOwner.stop();
        this.#deps.authProfileOwner.stop();
        this.#deps.setSidebarConnectionStatus('disconnected');
        this.#deps.clearSession();
        const retirement = this.#deps.dispatchE2eeSessionSignedOut(normalizeText(reason) || 'logout');
        return await this.#observeSignedOutRetirement(retirement, operation, () => this.#presentLoginForm({ clearSession: false, cancelSocial: false, operation }));
    }

    #observeSignedOutRetirement(retirement, operation, presentation = () => undefined) {
        const run = task => {
            try { return Promise.resolve(task()); }
            catch (error) { return Promise.reject(error); }
        };
        const socialCancellation = run(() => this.#deps.socialProviderLoginOwner.cancel());
        const loginChildren = run(() => this.#joinLoginChildren(operation));
        const presentationReady = Promise.allSettled([socialCancellation, loginChildren]).then(outcomes => {
            if (outcomes.some(outcome => outcome.status === 'rejected')) return;
            return run(presentation);
        });
        return this.#observeRetirementReceipt(retirement, [
            socialCancellation,
            loginChildren,
            run(() => this.#deps.disconnect({ manual: true })),
            presentationReady
        ]);
    }

    #observeRetirementReceipt(retirement, tasks) {
        if (!retirement || typeof retirement.settled?.then !== 'function' || typeof retirement.requestClose !== 'function') {
            throw new TypeError('AuthSessionPresentationOwner requires the signed-out retirement receipt');
        }
        let timer;
        const observation = new Promise((resolve, reject) => {
            timer = this.#deps.scheduleTimeout(() => {
                try {
                    retirement.requestClose();
                    resolve(Object.freeze({ outcome: 'pending-retirement', settled }));
                } catch (error) { reject(error); }
            }, LOGOUT_OBSERVATION_TIMEOUT_MS);
        });
        const settled = Promise.allSettled([retirement.settled, ...tasks]).then(outcomes => {
            const failures = outcomes.filter(outcome => outcome.status === 'rejected').map(outcome => outcome.reason);
            if (failures.length === 1) throw failures[0];
            if (failures.length) throw new AggregateError(failures, 'Signed-out retirement failed');
            return Object.freeze({ outcome: 'retired' });
        });
        settled.then(
            () => this.#deps.clearScheduledTimeout(timer),
            error => {
                this.#deps.clearScheduledTimeout(timer);
                this.#deps.logger?.client?.error('[AuthSessionPresentationOwner] Signed-out retirement failed', error);
            }
        );
        return Promise.race([settled, observation]);
    }

    async handleServerProfileSwitch(serverProfile, options = {}) {
        this.#assertUsable();
        if (!serverProfile || typeof serverProfile !== 'object' || Array.isArray(serverProfile)) {
            throw new Error('AuthSessionPresentationOwner requires a server profile');
        }
        if (typeof options.commitActiveProfile !== 'function') {
            throw new Error('AuthSessionPresentationOwner requires commitActiveProfile');
        }
        this.#invalidateSessionCommitLeases();
        const operation = this.#beginLoginTransition('server-profile-switch');
        this.#deps.twoFactorUiOwner.stop();
        this.#deps.authProfileOwner.stop();
        this.#deps.clearSession();
        const observation = await this.#observeSignedOutRetirement(this.#deps.dispatchE2eeSessionSignedOut('server-profile-switch'), operation);
        if (observation.outcome === 'pending-retirement') await observation.settled;
        if (!this.#isLoginOperationCurrent(operation)) return false;
        await options.commitActiveProfile();
        if (!this.#isLoginOperationCurrent(operation)) return false;
        this.#finishLoginOperation(operation, 'disposed');
        await this.#deps.restorePersistedSession({ autoConnect: true,  sessionCommitLease: this.createSessionCommitLease() });
        return true;
    }

    isActiveAuthScope(authScope) {
        if (this.#state.destroyed) return false;
        const current = this.#deps.createProfileAuthScope(this.#deps.getActiveServerProfile());
        return authScope?.serverProfileId === current.serverProfileId && authScope?.serverUrl === current.serverUrl;
    }

    presentServerUnavailable({ storedEmail = '', sessionCommitLease }) {
        this.#assertUsable();
        this.assertSessionCommitLease(sessionCommitLease);
        const firstProjection = this.#state.phase !== 'server-unavailable';
        this.#setAuthenticatedPresentationVisible(false);
        this.showAuthForm('login');
        if (firstProjection) this.#resetOwnedForms();
        const loginEmail = this.#element('loginEmail');
        if (loginEmail && !normalizeText(loginEmail.value)) loginEmail.value = normalizeText(storedEmail);
        this.#setForgetMeVisibility(Boolean(normalizeText(loginEmail?.value)));
        this.#state.lastStatus = 'server-unavailable';
        this.#state.phase = 'server-unavailable';
        this.#projectLoginAdmission();
        this.#scheduleServerUnavailableRetry();
    }

    #retireServerUnavailableRetry() {
        const record = this.#state.serverUnavailableRetry;
        if (!record) return null;
        if (record.handle !== null) {
            this.#deps.clearScheduledTimeout(record.handle);
            this.#state.timers.delete(record.handle);
        }
        this.revokeSessionCommitLease(record.lease);
        this.#state.serverUnavailableRetry = null;
        this.#projectLoginAdmission();
        return record;
    }

    #scheduleServerUnavailableRetry() {
        this.#retireServerUnavailableRetry();
        const lease = this.createSessionCommitLease();
        const delayMs = Math.min(30000, 2000 * 2 ** Math.min(this.#state.serverUnavailableRetryCount, 4));
        this.#state.serverUnavailableRetryCount += 1;
        const record = { lease, handle: null, child: null };
        this.#state.serverUnavailableRetry = record;
        record.handle = this.#schedule(() => this.#runServerUnavailableRetry(record), delayMs);
        this.#projectLoginAdmission();
    }

    #runServerUnavailableRetry(record) {
        if (this.#state.serverUnavailableRetry !== record || !this.isSessionCommitLeaseCurrent(record.lease)) return;
        const child = { kind: 'server-unavailable-retry', body: null };
        record.child = child;
        this.#state.loginChildren.add(child);
        child.body = this.#deps.restorePersistedSession({ autoConnect: true,  sessionCommitLease: record.lease })
            .then(() => undefined, (error) => {
                if (!this.isSessionCommitLeaseCurrent(record.lease)) {
                    this.#deps.logger?.client?.debug('[AuthSessionPresentationOwner] Superseded server-unavailable retry', error);
                    return;
                }
                this.#deps.logger?.client?.warn('[AuthSessionPresentationOwner] Server-unavailable retry failed', error);
                this.#scheduleServerUnavailableRetry();
            });
        void child.body.then(() => this.#state.loginChildren.delete(child));
    }

    getDiagnostics() {
        const currentUser = this.#deps.getCurrentUser();
        return Object.freeze({
            source: this.source,
            installed: this.#state.installed,
            destroyed: this.#state.destroyed,
            generation: this.#state.generation,
            listenerCount: this.#state.bindings.length,
            timerCount: this.#state.timers.size,
            loginChildCount: this.#state.loginChildren.size,
            serverUnavailableRetryArmed: this.#state.serverUnavailableRetry !== null,
            inFlightKinds: Object.freeze(Array.from(this.#state.inFlightByKind.keys()).sort()),
            phase: this.#state.phase,
            authenticated: Boolean(currentUser),
            currentUserId: currentUser?.id ? parseBetterAuthId(currentUser.id) : null || null,
            lastStatus: this.#state.lastStatus,
            lastError: this.#state.lastError
        });
    }
}

import { parseBetterAuthId } from '../../shared/idFamilyContract.mjs';
const QR_CODE_BUNDLE_URL = new URL('./vendor/qrcode.js', import.meta.url).href;
let qrCodeBundleLoadPromise = null;

function requireFunction(dependencies, name) {
    if (typeof dependencies?.[name] !== 'function') {
        throw new Error(`TwoFactorUiOwner requires function dependency: ${name}`);
    }
    return dependencies[name];
}

function requireStateFunction(state, name) {
    if (typeof state?.[name] !== 'function') {
        throw new Error(`TwoFactorUiOwner authSessionState requires ${name}()`);
    }
    return state[name].bind(state);
}

function normalizeOptionalText(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizeChallengeMethods(methods) {
    const normalized = [];
    if (!Array.isArray(methods)) return normalized;
    for (const method of methods) {
        const value = normalizeOptionalText(method);
        if ((value === 'totp' || value === 'otp') && !normalized.includes(value)) {
            normalized.push(value);
        }
    }
    return normalized;
}

function extractTotpSecretFromUri(totpURI) {
    const parsed = new URL(totpURI);
    const secret = parsed.searchParams.get('secret');
    if (!secret) {
        throw new Error('[TwoFactorUiOwner] TOTP URI is missing secret parameter');
    }
    return secret;
}

function describeError(error) {
    return {
        message: normalizeOptionalText(error?.message) ?? 'Unknown error',
        code: normalizeOptionalText(error?.code)
    };
}

async function loadQrCodeBundle(importModule) {
    if (!qrCodeBundleLoadPromise) {
        qrCodeBundleLoadPromise = importModule(QR_CODE_BUNDLE_URL).then(() => {
            const qrcode = globalThis.QRCode;
            if (!qrcode || typeof qrcode.toCanvas !== 'function') {
                throw new Error('QR code bundle did not expose globalThis.QRCode.toCanvas');
            }
            return qrcode;
        }).catch((error) => {
            qrCodeBundleLoadPromise = null;
            throw error;
        });
    }
    return await qrCodeBundleLoadPromise;
}

export class TwoFactorUiOwner {
    #deps;
    #state;

    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('TwoFactorUiOwner requires a dependencies object');
        }
        const authSessionState = dependencies.authSessionState;
        if (!authSessionState || typeof authSessionState !== 'object') {
            throw new Error('TwoFactorUiOwner requires authSessionState dependency');
        }
        const sessionCommands = dependencies.sessionCommands;
        if (!sessionCommands || typeof sessionCommands !== 'object') {
            throw new Error('TwoFactorUiOwner requires sessionCommands dependency');
        }

        this.#deps = Object.freeze({
            logger: dependencies.logger,
            getCurrentUser: requireStateFunction(authSessionState, 'getCurrentUser'),
            getDocument: requireFunction(dependencies, 'getDocument'),
            importModule: requireFunction(dependencies, 'importModule'),
            showLoginForm: requireFunction(dependencies, 'showLoginForm'),
            verifyTwoFactor: requireFunction(sessionCommands, 'verifyTwoFactor'),
            sendTwoFactorOtp: requireFunction(sessionCommands, 'sendTwoFactorOtp'),
            enrollTwoFactor: requireFunction(sessionCommands, 'enrollTwoFactor'),
            confirmTwoFactorEnrollment: requireFunction(sessionCommands, 'confirmTwoFactorEnrollment'),
            disableTwoFactor: requireFunction(sessionCommands, 'disableTwoFactor'),
            createSessionCommitLease: requireFunction(dependencies, 'createSessionCommitLease'),
            revokeSessionCommitLease: requireFunction(dependencies, 'revokeSessionCommitLease')
        });

        this.#state = {
            installed: false,
            destroyed: false,
            generation: 0,
            bindings: [],
            inFlightByKind: new Map(),
            sessionCommitLeaseByToken: new Map(),
            pendingChallenge: false,
            challengeMethod: 'totp',
            challengeMethods: [],
            phase: 'idle',
            backupCodes: null,
            qrLoading: false,
            lastStatus: null,
            lastError: null,
            handlers: {
                verify: this.#handleVerify.bind(this),
                cancelChallenge: this.#handleCancelChallenge.bind(this),
                sendOtp: this.#handleSendOtp.bind(this),
                useBackupCode: this.#handleUseBackupCode.bind(this),
                showEnrollment: this.#handleShowEnrollment.bind(this),
                showDisable: this.#handleShowDisable.bind(this),
                confirmDisable: this.#handleConfirmDisable.bind(this),
                cancelDisable: this.#handleCancelDisable.bind(this),
                continueEnrollment: this.#handleContinueEnrollment.bind(this),
                confirmEnrollment: this.#handleConfirmEnrollment.bind(this),
                finishEnrollment: this.#handleFinishEnrollment.bind(this),
                cancelEnrollment: this.#handleCancelEnrollment.bind(this)
            }
        };
    }

    #assertUsable() {
        if (this.#state.destroyed) {
            throw new Error('TwoFactorUiOwner is destroyed');
        }
    }

    #document() {
        const documentObject = this.#deps.getDocument();
        if (!documentObject || typeof documentObject.getElementById !== 'function') {
            throw new Error('TwoFactorUiOwner requires a document runtime');
        }
        return documentObject;
    }

    #element(id) {
        return this.#document().getElementById(id);
    }

    #bind(target, type, handler) {
        if (!target) return;
        if (typeof target.addEventListener !== 'function' || typeof target.removeEventListener !== 'function') {
            throw new Error(`TwoFactorUiOwner target for ${type} must support event listeners`);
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

    #invalidate() {
        const inFlightTokens = new Set(this.#state.inFlightByKind.values());
        for (const [token, lease] of this.#state.sessionCommitLeaseByToken) {
            if (inFlightTokens.has(token)) {
                continue;
            }
            if (lease !== null && lease !== undefined) {
                this.#deps.revokeSessionCommitLease(lease);
            }
            this.#state.sessionCommitLeaseByToken.delete(token);
        }
        this.#state.generation += 1;
        return this.#state.generation;
    }

    #isCurrent(generation) {
        return !this.#state.destroyed && this.#state.generation === generation;
    }

    #claimOperation(kind) {
        if (this.#state.inFlightByKind.has(kind)) return null;
        const token = Symbol(kind);
        this.#state.inFlightByKind.set(kind, token);
        this.#state.sessionCommitLeaseByToken.set(token, this.#deps.createSessionCommitLease());
        return token;
    }

    #getSessionCommitLease(token) {
        const lease = this.#state.sessionCommitLeaseByToken.get(token);
        if (!lease) {
            throw new Error('TwoFactorUiOwner operation is missing its auth session commit lease');
        }
        return lease;
    }

    #releaseOperation(kind, token) {
        const lease = this.#state.sessionCommitLeaseByToken.get(token);
        if (lease !== null && lease !== undefined) {
            this.#deps.revokeSessionCommitLease(lease);
        }
        this.#state.sessionCommitLeaseByToken.delete(token);
        if (this.#state.inFlightByKind.get(kind) === token) {
            this.#state.inFlightByKind.delete(kind);
        }
    }

    #setStatus(elementId, message, type = '', category = null) {
        const element = this.#element(elementId);
        if (element) {
            element.textContent = message;
            element.className = `status-text${type ? ` ${type}` : ''}`;
        }
        this.#state.lastStatus = category;
    }

    #resetButton(id) {
        const button = this.#element(id);
        if (button) button.disabled = false;
    }

    #clearQrCanvas() {
        const canvas = this.#element('twoFactorEnrollQrCanvas');
        if (!canvas || typeof canvas.getContext !== 'function') return;
        const context = canvas.getContext('2d');
        if (context && typeof context.clearRect === 'function') {
            context.clearRect(0, 0, Number(canvas.width) || 0, Number(canvas.height) || 0);
        }
    }

    #resetChallengeDom({ hide = true } = {}) {
        const loginPassword = this.#element('loginPassword');
        const codeInput = this.#element('twoFactorCode');
        const trustCheckbox = this.#element('trustThisDevice');
        const form = this.#element('twoFactorForm');
        const sendOtpLink = this.#element('sendTwoFactorOtpLink');
        const methodSeparator = this.#element('twoFactorMethodSeparator');
        if (loginPassword) loginPassword.value = '';
        if (codeInput) {
            codeInput.value = '';
            codeInput.placeholder = '123456';
        }
        if (trustCheckbox) trustCheckbox.checked = false;
        if (form && hide) form.style.display = 'none';
        if (sendOtpLink) sendOtpLink.style.display = 'none';
        if (methodSeparator) methodSeparator.style.display = 'none';
        this.#setStatus('twoFactorStatus', '', '', null);
        this.#resetButton('btn_verifyTwoFactor');
        this.#state.pendingChallenge = false;
        this.#state.challengeMethod = 'totp';
        this.#state.challengeMethods = [];
    }

    #resetDisableDom() {
        const confirm = this.#element('twoFactorDisableConfirm');
        const password = this.#element('twoFactorDisablePassword');
        if (confirm) confirm.style.display = 'none';
        if (password) password.value = '';
        this.#resetButton('btn_confirmDisableTwoFactor');
    }

    #resetEnrollmentDom({ hide = true } = {}) {
        const modal = this.#element('twoFactorEnrollmentModal');
        const passwordStep = this.#element('twoFactorEnrollPasswordStep');
        const setupStep = this.#element('twoFactorEnrollSetupStep');
        const backupStep = this.#element('twoFactorEnrollBackupCodesStep');
        const passwordInput = this.#element('twoFactorEnrollPassword');
        const secretInput = this.#element('twoFactorEnrollSecret');
        const confirmInput = this.#element('twoFactorEnrollConfirmCode');
        const backupList = this.#element('twoFactorEnrollBackupCodesList');
        if (modal && hide) modal.style.display = 'none';
        if (passwordStep) passwordStep.style.display = 'block';
        if (setupStep) setupStep.style.display = 'none';
        if (backupStep) backupStep.style.display = 'none';
        if (passwordInput) passwordInput.value = '';
        if (secretInput) secretInput.value = '';
        if (confirmInput) confirmInput.value = '';
        if (backupList && typeof backupList.replaceChildren === 'function') backupList.replaceChildren();
        this.#clearQrCanvas();
        this.#setStatus('twoFactorEnrollStatus', '', '', null);
        this.#resetButton('btn_twoFactorEnrollContinue');
        this.#resetButton('btn_twoFactorEnrollConfirm');
        this.#state.backupCodes = null;
        this.#state.qrLoading = false;
    }

    #scrubOwnedDom({ hideSecurity = false } = {}) {
        this.#resetChallengeDom();
        this.#resetDisableDom();
        this.#resetEnrollmentDom();
        if (hideSecurity) {
            const section = this.#element('settingsSecuritySection');
            const securityStatus = this.#element('twoFactorSecurityStatus');
            const enableButton = this.#element('btn_enableTwoFactor');
            const disableButton = this.#element('btn_disableTwoFactor');
            if (section) section.style.display = 'none';
            if (securityStatus) {
                securityStatus.textContent = '';
                securityStatus.className = 'status-text';
            }
            if (enableButton) enableButton.style.display = 'inline-block';
            if (disableButton) disableButton.style.display = 'none';
        }
        this.#state.phase = 'idle';
        this.#state.lastError = null;
    }

    #renderSecurity(seedUser = null) {
        const canonicalUser = this.#deps.getCurrentUser();
        const seedId = seedUser?.id ? parseBetterAuthId(seedUser.id) : null;
        const canonicalId = canonicalUser?.id ? parseBetterAuthId(canonicalUser.id) : null;
        if (seedId && seedId !== canonicalId) {
            throw new Error('Two-factor security user must match the canonical auth session');
        }
        const section = this.#element('settingsSecuritySection');
        const enableButton = this.#element('btn_enableTwoFactor');
        const disableButton = this.#element('btn_disableTwoFactor');
        const status = this.#element('twoFactorSecurityStatus');
        if (!canonicalUser || !canonicalId) {
            if (section) section.style.display = 'none';
            if (status) status.textContent = '';
            return null;
        }
        const enabled = canonicalUser.twoFactorEnabled === true;
        if (section) section.style.display = 'block';
        if (enableButton) enableButton.style.display = enabled ? 'none' : 'inline-block';
        if (disableButton) disableButton.style.display = enabled ? 'inline-block' : 'none';
        if (status) {
            status.textContent = enabled
                ? 'Two-factor authentication is enabled.'
                : 'Two-factor authentication is not enabled.';
            status.className = 'status-text';
        }
        if (!enabled) this.#resetDisableDom();
        return canonicalUser;
    }

    #log(level, label, error) {
        const logger = this.#deps.logger?.client;
        if (typeof logger?.[level] !== 'function') return;
        logger[level](`[TwoFactorUiOwner] ${label}`, describeError(error));
    }

    install() {
        this.#assertUsable();
        this.#unbindAll();
        const handlers = this.#state.handlers;
        this.#bind(this.#element('twoFactorForm'), 'submit', handlers.verify);
        this.#bind(this.#element('btn_verifyTwoFactor'), 'click', handlers.verify);
        this.#bind(this.#element('btn_cancelTwoFactor'), 'click', handlers.cancelChallenge);
        this.#bind(this.#element('sendTwoFactorOtpLink'), 'click', handlers.sendOtp);
        this.#bind(this.#element('useBackupCodeLink'), 'click', handlers.useBackupCode);
        this.#bind(this.#element('btn_enableTwoFactor'), 'click', handlers.showEnrollment);
        this.#bind(this.#element('btn_disableTwoFactor'), 'click', handlers.showDisable);
        this.#bind(this.#element('btn_confirmDisableTwoFactor'), 'click', handlers.confirmDisable);
        this.#bind(this.#element('btn_cancelDisableTwoFactor'), 'click', handlers.cancelDisable);
        this.#bind(this.#element('btn_twoFactorEnrollContinue'), 'click', handlers.continueEnrollment);
        this.#bind(this.#element('btn_twoFactorEnrollConfirm'), 'click', handlers.confirmEnrollment);
        this.#bind(this.#element('btn_twoFactorEnrollDone'), 'click', handlers.finishEnrollment);
        this.#bind(this.#element('btn_twoFactorEnrollCancel'), 'click', handlers.cancelEnrollment);
        this.#bind(this.#element('btn_twoFactorEnrollCancel2'), 'click', handlers.cancelEnrollment);
        this.#state.installed = true;
    }

    beginChallenge(twoFactorMethods = []) {
        this.#assertUsable();
        if (!this.#state.installed) this.install();
        this.#invalidate();
        this.#scrubOwnedDom({ hideSecurity: true });
        const methods = normalizeChallengeMethods(twoFactorMethods);
        const showOtp = methods.includes('otp');
        this.#state.pendingChallenge = true;
        this.#state.challengeMethods = methods;
        this.#state.challengeMethod = methods.includes('totp') ? 'totp' : (showOtp ? 'otp' : 'totp');
        this.#state.phase = 'challenge';

        for (const id of ['settingsProfileSection', 'userStatusDisplay', 'sidebarAuthActions', 'loginForm', 'signupForm', 'passwordResetForm']) {
            const element = this.#element(id);
            if (element) element.style.display = 'none';
        }
        const form = this.#element('twoFactorForm');
        const sendOtpLink = this.#element('sendTwoFactorOtpLink');
        const separator = this.#element('twoFactorMethodSeparator');
        if (form) form.style.display = 'block';
        if (sendOtpLink) sendOtpLink.style.display = showOtp ? 'inline' : 'none';
        if (separator) separator.style.display = showOtp ? 'inline' : 'none';
        this.#state.lastStatus = 'challenge-opened';
    }

    clearChallenge() {
        this.#assertUsable();
        this.#invalidate();
        this.#scrubOwnedDom({ hideSecurity: true });
    }

    refreshSecurity(seedUser = null) {
        this.#assertUsable();
        if (!this.#state.installed) this.install();
        if (this.#state.pendingChallenge || this.#state.phase === 'challenge') {
            this.#invalidate();
            this.#resetChallengeDom();
            this.#state.phase = 'idle';
        }
        return this.#renderSecurity(seedUser);
    }

    showEnrollment() {
        this.#assertUsable();
        if (!this.#state.installed) this.install();
        this.#invalidate();
        this.#resetChallengeDom();
        this.#resetDisableDom();
        this.#resetEnrollmentDom({ hide: false });
        const modal = this.#element('twoFactorEnrollmentModal');
        if (!modal) return false;
        modal.style.display = 'flex';
        this.#state.phase = 'enrollment-password';
        this.#state.lastStatus = 'enrollment-opened';
        const passwordInput = this.#element('twoFactorEnrollPassword');
        try {
            passwordInput?.focus?.();
        } catch (_) {}
        return true;
    }

    async #handleVerify(event) {
        event?.preventDefault?.();
        const statusId = 'twoFactorStatus';
        const codeInput = this.#element('twoFactorCode');
        const trustCheckbox = this.#element('trustThisDevice');
        const button = this.#element('btn_verifyTwoFactor');
        const code = String(codeInput?.value ?? '').trim();
        if (!code) {
            this.#setStatus(statusId, 'Please enter the verification code', 'error', 'challenge-code-required');
            return;
        }
        if (!this.#state.pendingChallenge) {
            this.#setStatus(statusId, 'Login session expired. Please sign in again.', 'error', 'challenge-expired');
            await this.#deps.showLoginForm({
                sessionCommitLease: this.#deps.createSessionCommitLease()
            });
            return;
        }
        const token = this.#claimOperation('verify');
        if (!token) return;
        const generation = this.#state.generation;
        if (button) button.disabled = true;
        this.#setStatus(statusId, 'Verifying...', 'info', 'challenge-verifying');
        try {
            await this.#deps.verifyTwoFactor({
                code,
                method: this.#state.challengeMethod,
                trustDevice: trustCheckbox?.checked === true,
                autoConnect: true,
                sessionCommitLease: this.#getSessionCommitLease(token)
            });
            if (!this.#isCurrent(generation)) {
                this.#log('debug', 'Two-factor verification superseded mid-flight; the session commit already applied');
                return;
            }
            const canonicalUser = this.#deps.getCurrentUser();
            if (!canonicalUser?.id) {
                throw new Error('Two-factor verification did not update the canonical auth session');
            }
            this.#renderSecurity(canonicalUser);
            this.#resetChallengeDom();
            this.#state.phase = 'idle';
            this.#state.lastStatus = 'challenge-verified';
            this.#state.lastError = null;
        } catch (error) {
            if (!this.#isCurrent(generation)) {
                this.#log('debug', 'Two-factor verification failed after being superseded mid-flight', error);
                return;
            }
            this.#state.lastError = 'challenge-verification-rejected';
            this.#log('debug', 'Two-factor verification rejected', error);
            this.#setStatus(statusId, normalizeOptionalText(error?.message) ?? 'Verification failed. Please try again.', 'error', 'challenge-rejected');
        } finally {
            if (this.#isCurrent(generation) && button) button.disabled = false;
            this.#releaseOperation('verify', token);
        }
    }

    async #handleSendOtp(event) {
        event?.preventDefault?.();
        if (!this.#state.pendingChallenge) return;
        const token = this.#claimOperation('send-otp');
        if (!token) return;
        const generation = this.#state.generation;
        try {
            await this.#deps.sendTwoFactorOtp({
                sessionCommitLease: this.#getSessionCommitLease(token)
            });
            if (!this.#isCurrent(generation)) return;
            this.#state.challengeMethod = 'otp';
            this.#state.lastError = null;
            this.#setStatus('twoFactorStatus', 'Code sent. Check your email.', 'info', 'otp-sent');
        } catch (error) {
            if (!this.#isCurrent(generation)) return;
            this.#state.lastError = 'otp-send-failed';
            this.#log('debug', 'Failed to send two-factor OTP', error);
            this.#setStatus('twoFactorStatus', normalizeOptionalText(error?.message) ?? 'Failed to send code. Please try again.', 'error', 'otp-send-failed');
        } finally {
            this.#releaseOperation('send-otp', token);
        }
    }

    #handleUseBackupCode(event) {
        event?.preventDefault?.();
        if (!this.#state.pendingChallenge) return;
        this.#state.challengeMethod = 'backupCode';
        const codeInput = this.#element('twoFactorCode');
        if (codeInput) {
            codeInput.value = '';
            codeInput.placeholder = 'XXXXX-XXXXX';
        }
        this.#setStatus('twoFactorStatus', 'Enter one of your backup codes.', 'info', 'backup-code-selected');
    }

    async #handleCancelChallenge(event) {
        event?.preventDefault?.();
        this.clearChallenge();
        await this.#deps.showLoginForm({
            sessionCommitLease: this.#deps.createSessionCommitLease()
        });
    }

    #handleShowEnrollment(event) {
        event?.preventDefault?.();
        this.showEnrollment();
    }

    #handleShowDisable(event) {
        event?.preventDefault?.();
        this.#invalidate();
        this.#resetDisableDom();
        const confirm = this.#element('twoFactorDisableConfirm');
        if (confirm) confirm.style.display = 'block';
        this.#state.phase = 'disable-confirm';
        this.#state.lastStatus = 'disable-confirm-opened';
    }

    #handleCancelDisable(event) {
        event?.preventDefault?.();
        this.#invalidate();
        this.#resetDisableDom();
        this.#state.phase = 'idle';
        this.#state.lastStatus = 'disable-cancelled';
    }

    async #handleConfirmDisable(event) {
        event?.preventDefault?.();
        const passwordInput = this.#element('twoFactorDisablePassword');
        let password = String(passwordInput?.value ?? '');
        if (password.length === 0) return;
        const token = this.#claimOperation('disable');
        if (!token) return;
        const generation = this.#state.generation;
        const button = this.#element('btn_confirmDisableTwoFactor');
        if (button) button.disabled = true;
        try {
            const commandPromise = this.#deps.disableTwoFactor({
                password,
                sessionCommitLease: this.#getSessionCommitLease(token)
            });
            if (passwordInput) passwordInput.value = '';
            password = '';
            await commandPromise;
            if (!this.#isCurrent(generation)) return;
            const canonicalUser = this.#deps.getCurrentUser();
            if (!canonicalUser?.id) {
                throw new Error('Two-factor disable did not update the canonical auth session');
            }
            this.#renderSecurity(canonicalUser);
            this.#resetDisableDom();
            this.#state.phase = 'idle';
            this.#state.lastStatus = 'disabled';
            this.#state.lastError = null;
        } catch (error) {
            if (!this.#isCurrent(generation)) return;
            this.#state.lastError = 'disable-failed';
            this.#log('error', 'Disable two-factor failed', error);
            this.#setStatus('twoFactorSecurityStatus', normalizeOptionalText(error?.message) ?? 'Failed to disable two-factor.', 'error', 'disable-failed');
        } finally {
            password = '';
            if (this.#isCurrent(generation) && button) button.disabled = false;
            this.#releaseOperation('disable', token);
        }
    }

    async #handleContinueEnrollment(event) {
        event?.preventDefault?.();
        const passwordInput = this.#element('twoFactorEnrollPassword');
        let password = String(passwordInput?.value ?? '');
        if (password.length === 0) {
            this.#setStatus('twoFactorEnrollStatus', 'Please enter your password.', 'error', 'enrollment-password-required');
            return;
        }
        const token = this.#claimOperation('enroll');
        if (!token) return;
        const generation = this.#state.generation;
        const button = this.#element('btn_twoFactorEnrollContinue');
        if (button) button.disabled = true;
        let totpURI = null;
        try {
            const commandPromise = this.#deps.enrollTwoFactor({
                password,
                sessionCommitLease: this.#getSessionCommitLease(token)
            });
            if (passwordInput) passwordInput.value = '';
            password = '';
            const result = await commandPromise;
            if (!this.#isCurrent(generation)) return;
            totpURI = normalizeOptionalText(result?.totpURI);
            if (!totpURI) throw new Error('Two-factor enrollment did not return a TOTP URI');
            if (!Array.isArray(result?.backupCodes)) {
                throw new Error('Two-factor enrollment did not return backup codes');
            }
            const backupCodes = result.backupCodes.map((code) => String(code));
            const secret = extractTotpSecretFromUri(totpURI);
            this.#state.backupCodes = backupCodes;
            const secretInput = this.#element('twoFactorEnrollSecret');
            const confirmInput = this.#element('twoFactorEnrollConfirmCode');
            const passwordStep = this.#element('twoFactorEnrollPasswordStep');
            const setupStep = this.#element('twoFactorEnrollSetupStep');
            if (secretInput) secretInput.value = secret;
            if (confirmInput) confirmInput.value = '';
            if (passwordStep) passwordStep.style.display = 'none';
            if (setupStep) setupStep.style.display = 'block';
            this.#setStatus('twoFactorEnrollStatus', '', '', null);
            this.#state.phase = 'enrollment-setup';
            this.#state.qrLoading = true;

            const documentObject = this.#document();
            const stagingCanvas = documentObject.createElement('canvas');
            const targetCanvas = this.#element('twoFactorEnrollQrCanvas');
            stagingCanvas.width = Number(targetCanvas?.width) || 200;
            stagingCanvas.height = Number(targetCanvas?.height) || 200;
            const qrcode = await loadQrCodeBundle(this.#deps.importModule);
            if (!this.#isCurrent(generation)) return;
            await qrcode.toCanvas(stagingCanvas, totpURI);
            if (!this.#isCurrent(generation)) return;
            const targetContext = targetCanvas?.getContext?.('2d');
            if (!targetContext || typeof targetContext.drawImage !== 'function') {
                throw new Error('Two-factor enrollment QR canvas is unavailable');
            }
            targetContext.clearRect(0, 0, Number(targetCanvas.width) || 0, Number(targetCanvas.height) || 0);
            targetContext.drawImage(stagingCanvas, 0, 0);
            this.#state.qrLoading = false;
            this.#state.lastStatus = 'enrollment-setup-ready';
            this.#state.lastError = null;
        } catch (error) {
            if (!this.#isCurrent(generation)) return;
            this.#state.qrLoading = false;
            this.#state.lastError = 'enrollment-start-failed';
            this.#log('error', 'Two-factor enrollment failed', error);
            this.#setStatus('twoFactorEnrollStatus', normalizeOptionalText(error?.message) ?? 'Failed to start enrollment.', 'error', 'enrollment-start-failed');
        } finally {
            password = '';
            totpURI = null;
            if (this.#isCurrent(generation) && button) button.disabled = false;
            this.#releaseOperation('enroll', token);
        }
    }

    async #handleConfirmEnrollment(event) {
        event?.preventDefault?.();
        const codeInput = this.#element('twoFactorEnrollConfirmCode');
        const code = String(codeInput?.value ?? '').trim();
        if (!code) {
            this.#setStatus('twoFactorEnrollStatus', 'Please enter the code from your authenticator app.', 'error', 'enrollment-code-required');
            return;
        }
        const token = this.#claimOperation('confirm-enrollment');
        if (!token) return;
        const generation = this.#state.generation;
        const button = this.#element('btn_twoFactorEnrollConfirm');
        const cancelButtons = [this.#element('btn_twoFactorEnrollCancel'), this.#element('btn_twoFactorEnrollCancel2')];
        if (button) button.disabled = true;
        for (const cancelButton of cancelButtons) {
            if (cancelButton) cancelButton.disabled = true;
        }
        this.#setStatus('twoFactorEnrollStatus', 'Finishing setup...', '', null);
        try {
            await this.#deps.confirmTwoFactorEnrollment({
                code,
                sessionCommitLease: this.#getSessionCommitLease(token)
            });
            if (!this.#isCurrent(generation)) return;
            const canonicalUser = this.#deps.getCurrentUser();
            if (!canonicalUser?.id) {
                throw new Error('Two-factor confirmation did not update the canonical auth session');
            }
            this.#renderSecurity(canonicalUser);
            const setupStep = this.#element('twoFactorEnrollSetupStep');
            const backupStep = this.#element('twoFactorEnrollBackupCodesStep');
            const secretInput = this.#element('twoFactorEnrollSecret');
            const backupList = this.#element('twoFactorEnrollBackupCodesList');
            if (setupStep) setupStep.style.display = 'none';
            if (backupStep) backupStep.style.display = 'block';
            if (secretInput) secretInput.value = '';
            if (codeInput) codeInput.value = '';
            this.#clearQrCanvas();
            if (backupList && typeof backupList.replaceChildren === 'function') {
                backupList.replaceChildren();
                for (const backupCode of this.#state.backupCodes ?? []) {
                    const codeElement = this.#document().createElement('div');
                    codeElement.className = 'backup-code';
                    codeElement.textContent = backupCode;
                    backupList.appendChild(codeElement);
                }
            }
            this.#setStatus('twoFactorEnrollStatus', '', '', null);
            this.#state.phase = 'enrollment-backup';
            this.#state.lastStatus = 'enrollment-confirmed';
            this.#state.lastError = null;
        } catch (error) {
            if (!this.#isCurrent(generation)) return;
            this.#state.lastError = 'enrollment-confirmation-rejected';
            this.#log('debug', 'Two-factor enrollment confirmation rejected', error);
            this.#setStatus('twoFactorEnrollStatus', normalizeOptionalText(error?.message) ?? 'Incorrect code.', 'error', 'enrollment-confirmation-rejected');
        } finally {
            if (this.#isCurrent(generation)) {
                if (button) button.disabled = false;
                for (const cancelButton of cancelButtons) {
                    if (cancelButton) cancelButton.disabled = false;
                }
            }
            this.#releaseOperation('confirm-enrollment', token);
        }
    }

    #handleFinishEnrollment(event) {
        event?.preventDefault?.();
        this.#invalidate();
        this.#resetEnrollmentDom();
        this.#state.phase = 'idle';
        this.#state.lastStatus = 'enrollment-finished';
    }

    #handleCancelEnrollment(event) {
        event?.preventDefault?.();
        if (this.#state.inFlightByKind.has('confirm-enrollment')) return;
        this.#invalidate();
        this.#resetEnrollmentDom();
        this.#state.phase = 'idle';
        this.#state.lastStatus = 'enrollment-cancelled';
    }

    getDiagnostics() {
        return Object.freeze({
            source: 'two-factor-ui-owner',
            installed: this.#state.installed,
            destroyed: this.#state.destroyed,
            generation: this.#state.generation,
            pendingChallenge: this.#state.pendingChallenge,
            challengeMethod: this.#state.challengeMethod,
            listenerCount: this.#state.bindings.length,
            inFlightKinds: Object.freeze(Array.from(this.#state.inFlightByKind.keys()).sort()),
            phase: this.#state.phase,
            enrollmentModalOpen: this.#state.phase.startsWith('enrollment-'),
            disableConfirmOpen: this.#state.phase === 'disable-confirm',
            backupCodeCount: this.#state.backupCodes?.length ?? 0,
            qrLoading: this.#state.qrLoading,
            lastStatus: this.#state.lastStatus,
            lastError: this.#state.lastError
        });
    }

    stop() {
        if (this.#state.destroyed) return;
        this.#invalidate();
        for (const [token, lease] of this.#state.sessionCommitLeaseByToken) {
            if (lease !== null && lease !== undefined) {
                this.#deps.revokeSessionCommitLease(lease);
                this.#state.sessionCommitLeaseByToken.set(token, null);
            }
        }
        this.#state.inFlightByKind.clear();
        this.#unbindAll();
        this.#scrubOwnedDom({ hideSecurity: true });
    }

    destroy() {
        if (this.#state.destroyed) return;
        this.stop();
        this.#state.destroyed = true;
    }
}

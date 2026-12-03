import { RATE_LIMIT_EXCEEDED_CODE } from '../../shared/rateLimitContract.mjs';
import { DEVICE_IDENTITY_RATE_LIMIT_WAIT_CHANGED_EVENT } from './DeviceIdentityManager.js';
import { SETUP_ACTIONS } from './deviceIdentity/setupReconciler.js';
import { generateRecoverySecret, createRecoveryKeyToken, parseRecoveryKeyToken, recoveryKeysEqual } from './recoveryKeyToken.js';
import { validatedRateLimitWait, workerLossLogLevel } from '../client-v2/shared/preconditionErrorCodes.js';
import {

    RECOVERY_HISTORY_SKIP_COPY,
    RECOVERY_STATE_CHANGED_EVENT,
    RECOVERY_REGISTRATION_MISMATCH_CODE,
    E2EE_STALE_RECOVERY_OPERATION_CODE,
    createOpaqueCredentialIdentifier,
    normalizeRecoveryPhraseForComparison,
    recoveryBackupMismatch,
    requireFunction,
    requirePlainObject,
    requireSafeInteger,
    requireString
} from './recoveryContracts.js';
const STALE_COVERAGE_MESSAGES = Object.freeze({
    'recovery-key-not-on-device': 'This device does not hold the recovery key for your backup, so it cannot update it. Open Security on the device where you set up recovery, or set up recovery again here.'
});

const RESTORE_SKIP_COPY = Object.freeze({ ...RECOVERY_HISTORY_SKIP_COPY,
    unreadable: 'These saved messages could not be read from the backup.',
    mismatch: 'These saved messages did not match their room.',
    'import-failed': 'These saved messages could not be stored on this device.' });

function count(n, noun) { return `${n} ${noun}${n === 1 ? '' : 's'}`; }

const RESTORE_INTERRUPTED_CODES = Object.freeze(['E2EE_STALE_OPERATION', E2EE_STALE_RECOVERY_OPERATION_CODE]);

const SETUP_DRAFT_FIELDS = Object.freeze(['recoveryKeyConfirm']);
const RECOVERY_KEY_SECRET_LENGTH = 43;
const RESTORE_DRAFT_FIELDS = Object.freeze([
    'restoreRecordId',
    'restoreDeviceLabel',
    'restoreRecoveryKey'
]);

const COPY = Object.freeze({
    setupUnfinished: 'Recovery setup is incomplete. Finish uploading your backup.',
    uploadUnfinished: 'Your backup has not finished uploading. Reconnect, then choose Finish backup.',
    saveHeading: 'Save your recovery key',
    saveBody: 'Keep this key somewhere outside this device. Anyone with it and access to your account can restore your encryption identity on a new device.',
    replaceWarning: "Your current recovery key keeps working until your new key's backup is saved. After that, only the new key works.",
    pasteLabel: 'Paste your saved key to continue',
    mismatch: 'This key does not match the one shown. Paste the key you saved.',
    interrupted: 'Recovery setup did not finish. Set up your recovery key again.',
    ceremonyActive: 'A recovery setup that did not finish is still open. Try again in 15 minutes.',
    restoreRunningRefused: 'A device started restoring saved messages, so this new key was not saved. Replace your recovery key after the restore finishes.',
    notHolder: 'This device does not hold your encryption identity, so it cannot create a recovery key. Set it up on another of your devices.',
    escrowMissing: 'Your recovery key setup is incomplete. Replace your recovery key to finish.',
    unavailable: 'This server does not offer recovery keys. Ask the server owner to enable software-only recovery.',
    keyMalformed: 'This is not a Speakeasy recovery key. Paste the key you saved.',
    keyOtherAccount: 'This recovery key belongs to a different account or server.',
    keyWrong: 'This recovery key could not unlock your backup. Check the saved key and try again.',
    restoreInterrupted: 'Encryption state changed during recovery. Try again when this tab is ready.',
    restoreUnfinished: 'Restore did not finish. Check your connection and try again.',
});

function rateLimitMinutes(retryAfterMs) {
    const minutes = Math.max(1, Math.ceil(retryAfterMs / 60000));
    return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

const restoreRateLimitRefusal = retryAfterMs => `Too many requests to the server. Wait ${rateLimitMinutes(retryAfterMs)}, then choose Restore again.`;
const restoreRateLimitWait = retryAfterMs => `Too many requests to the server. Restore will continue in about ${rateLimitMinutes(retryAfterMs)}.`;

function restoreResultText({ identityKeyMode, revokedDeviceIds }) {
    if (identityKeyMode === 'preserve') return 'This computer was added to your devices. Your other devices stay trusted. Untrust a lost device from Trusted Devices.';
    const count = revokedDeviceIds.length;
    const untrusted = count === 1 ? '1 other device is no longer trusted.' : `${count} other devices are no longer trusted.`;
    return `This computer is recovered. ${untrusted} People in your rooms may be asked to confirm your new identity.`;
}

const SETUP_UNFINISHED_STATES = Object.freeze(['pending-finish', 'unknown', 'custody']);

function pendingBackupPromptText(attempt) {
    if (attempt === null) return null;
    if (attempt.failure !== null && [...SETUP_UNFINISHED_STATES, 'uploading'].includes(attempt.state)) return COPY.uploadUnfinished;
    return SETUP_UNFINISHED_STATES.includes(attempt.state) ? COPY.setupUnfinished : null;
}

function recoveryKeyError(error) {
    return error?.code === 'opaque_recovery_failed' ? Object.assign(new Error(COPY.keyWrong, { cause: error }), { code: error.code }) : error;
}

const RECOVERY_SETUP_ERROR_COPY = Object.freeze({
    E2EE_RECOVERY_CEREMONY_ALREADY_ACTIVE: COPY.ceremonyActive,
    E2EE_RECOVERY_HISTORY_RESTORE_RUNNING: COPY.restoreRunningRefused,
    E2EE_RECOVERY_KEY_REPLACEMENT_ABANDONED: COPY.interrupted,
    E2EE_RECOVERY_KEY_REPLACEMENT_UNAVAILABLE: COPY.interrupted
});

const RECOVERY_SETUP_KEY_DISCARDED_CODES = Object.freeze([
    'E2EE_RECOVERY_HISTORY_RESTORE_RUNNING',
    'E2EE_RECOVERY_KEY_REPLACEMENT_ABANDONED',
    'E2EE_RECOVERY_KEY_REPLACEMENT_UNAVAILABLE'
]);

function recoverySetupError(error) {
    return Object.hasOwn(RECOVERY_SETUP_ERROR_COPY, error?.code ?? '')
        ? Object.assign(new Error(RECOVERY_SETUP_ERROR_COPY[error.code], { cause: error }), { code: error.code })
        : error;
}

function restoreRunningText(historyRestores) {
    const labels = historyRestores.map(restore => restore.deviceLabel).join(', ');
    return `Saved messages are still being restored on ${labels}. You can replace your recovery key after that finishes, or untrust that device in Trusted Devices.`;
}

function normalizePanelError(error) {
    if (!error) {
        return null;
    }
    return Object.freeze({
        name: String(error.name ?? 'Error'),
        message: String(error.message ?? error),
        code: error.code == null ? null : String(error.code),
        stage: error.stage == null ? null : String(error.stage),
        reason: error.reason == null ? null : String(error.reason)
    });
}

export class RecoverySecurityPanel {
    constructor(dependencies = {}) {
        this.logger = dependencies.logger || console;
        this._getRecoveryBackupManager = requireFunction(
            dependencies.getRecoveryBackupManager,
            'getRecoveryBackupManager'
        );
        this._getDeviceIdentityManager = requireFunction(
            dependencies.getDeviceIdentityManager,
            'getDeviceIdentityManager'
        );
        this.addGlobalEventListener = requireFunction(
            dependencies.addGlobalEventListener,
            'addGlobalEventListener'
        );
        this.removeGlobalEventListener = requireFunction(
            dependencies.removeGlobalEventListener,
            'removeGlobalEventListener'
        );
        requireFunction(dependencies.createCustomEvent, 'createCustomEvent');
        requireFunction(dependencies.dispatchGlobalEvent, 'dispatchGlobalEvent');
        this.getLocalStorageItem = requireFunction(dependencies.getLocalStorageItem, 'getLocalStorageItem');
        this.setLocalStorageItem = requireFunction(dependencies.setLocalStorageItem, 'setLocalStorageItem');
        this._metadata = null;
        this._lastError = null;
        this._restoreFailure = null;
        this._staleCoverageReason = null;
        this._attemptRegistration = null;
        this._lastRestoreStartedAt = null;
        this._lastRestoreResult = null;
        this._historyRestore = null;
        this._keyInputNotice = null;
        this._recoveryKeyCeremony = null;
        this._promptDismissed = false;
        this._securityContent = null;
        this._renderedDraftScopeKey = null;
        this._sessionOwner = {};
        this._onSecurityClick = (event) => {
            const action = event.target?.closest?.('[data-e2ee-recovery-action]')?.dataset.e2eeRecoveryAction;
            const session = this._sessionOwner;
            const task = this._handleSecurityClick(event);
            const publishesOwnFailure = (action === 'confirm-recovery-key' || action === 'setup')
                && this._recoveryBackupManager()._journal.captureSetupOwner() !== null;
            task.catch((error) => {
                if (session === this._sessionOwner && !publishesOwnFailure) this._setError(error);
            });
        };
        this._onIdentityRateLimitWaitChanged = () => {
            if (this._recoveryBackupManager()._journal.getActivity().restoreInProgress) this.renderSecurityControls();
        };
        this._onRecoveryStateChanged = (event) => {
            this._applyCoreState(event?.detail);
            this.renderSecurityControls();
        };
    }

    setupEventHandlers() {
        this._ensureSecurityPanel();
        this.addGlobalEventListener(RECOVERY_STATE_CHANGED_EVENT, this._onRecoveryStateChanged);
        this.addGlobalEventListener(DEVICE_IDENTITY_RATE_LIMIT_WAIT_CHANGED_EVENT, this._onIdentityRateLimitWaitChanged);
        this._renderNow();
    }

    destroy() {
        this._rotationConfirmation?.(false);
        this.removeGlobalEventListener(RECOVERY_STATE_CHANGED_EVENT, this._onRecoveryStateChanged);
        this.removeGlobalEventListener(DEVICE_IDENTITY_RATE_LIMIT_WAIT_CHANGED_EVENT, this._onIdentityRateLimitWaitChanged);
        this.clearSessionState();
        this._securityContent = null;
    }

    clearSessionState() {
        this._sessionOwner = {};
        this._rotationConfirmation?.(false);
        this._attemptRegistration = null;
        this._recoveryKeyCeremony = null;
        this._metadata = null;
        this._lastError = null;
        this._restoreFailure = null;
        this._staleCoverageReason = null;
        this._lastRestoreStartedAt = null;
        this._lastRestoreResult = null;
        this._historyRestore = null;
        this._keyInputNotice = null;
        this._promptDismissed = false;
        this.renderSecurityControls({ preserveFieldValues: false });
    }

    getSnapshot() {
        return Object.freeze({
            setupPromptVisible: this.isSetupPromptVisible(),
            setupPromptDismissed: this._promptDismissed,
            setupInProgress: this._recoveryBackupManager()._journal.getActivity().setupInProgress,
            pendingRegistration: this._attemptRegistration,
            lastSetupStartedAt: this._recoveryBackupManager()._journal.getActivity().setupStartedAt,
            restoreInProgress: this._recoveryBackupManager()._journal.getActivity().restoreInProgress,
            restoreRateLimitWait: this._recoveryBackupManager()._journal.getActivity().restoreInProgress ? this._getDeviceIdentityManager().getRateLimitWait() : null,
            lastRestoreStartedAt: this._lastRestoreStartedAt,
            lastRestoreResult: this._lastRestoreResult,
            lastError: normalizePanelError(this._lastError)
        });
    }

    isSetupPromptVisible() {
        if (this._promptDismissed || !this._metadata) {
            return false;
        }
        return !this._recoveryBackupManager().getState().custodyUnavailable
            && this._metadata.policy.defaultMode !== 'disabled' && this._metadata.records.length === 0;
    }

    dismissSetupPrompt() {
        const scope = this._recoveryScope();
        this._promptDismissed = true;
        this.setLocalStorageItem(this._dismissedStorageKey(scope), '1');
        this._renderNow();
    }

    _recoveryBackupManager() {
        const manager = this._getRecoveryBackupManager();
        if (!manager || typeof manager.getState !== 'function') {
            throw new Error('[RecoverySecurityPanel] RecoveryBackupManager is unavailable');
        }
        return manager;
    }

    _applyCoreState(state) {
        const coreState = state && typeof state === 'object'
            ? state
            : this._recoveryBackupManager().getState();
        this._historyRestore = coreState.historyRestore;
        this._metadata = coreState.metadata || null;
        this._staleCoverageReason = coreState.staleCoverageReason || null;
        this._attemptRegistration = coreState.pendingRegistration || null;
        if (this._restoreFailure && this._recoveryBackupManager().getRestoreSetupRefusal()?.setupDisposition === 'ready') this._restoreFailure = null;
        this._lastError = this._restoreFailure ?? (coreState.lastError || null);
        if (this._metadata) {
            const deviceIdentityManager = this._getDeviceIdentityManager();
            if (deviceIdentityManager.hasInitializedAccountScope()) {
                const scope = this._recoveryScope();
                this._promptDismissed = this.getLocalStorageItem(this._dismissedStorageKey(scope)) === '1';
            } else {
                // Sign-out clears the identity scope before late RECOVERY_STATE_CHANGED
                // events stop arriving; the dismissed-prompt flag is scoped per account,
                // so without an initialized scope it is simply not dismissed.
                this._promptDismissed = false;
            }
        }
    }

    _renderNow() {
        this._applyCoreState(this._recoveryBackupManager().getState());
        this.renderSecurityControls();
    }

    _setError(error) {
        this._lastError = {
            message: error instanceof Error ? error.message : 'Recovery backup operation failed',
            code: typeof error?.code === 'string' ? error.code : 'recovery_backup_error'
        };
        this.renderSecurityControls();
    }

    _restoreFailureError(error) {
        const shown = recoveryKeyError(error);
        if (shown !== error) return shown;
        if (RESTORE_INTERRUPTED_CODES.includes(error?.code)) return Object.assign(new Error(COPY.restoreInterrupted, { cause: error }), { code: error.code });
        const retryAfterMs = validatedRateLimitWait(error);
        if (retryAfterMs !== null) return Object.assign(new Error(restoreRateLimitRefusal(retryAfterMs), { cause: error }), { code: RATE_LIMIT_EXCEEDED_CODE });
        if (typeof error?.code === 'string') return error;
        this.logger?.client?.[workerLossLogLevel(error)]?.('[RecoverySecurityPanel] Restore failed', { error: error instanceof Error ? error.message : String(error) });
        return Object.assign(new Error(COPY.restoreUnfinished, { cause: error }), { code: 'recovery_backup_error' });
    }

    _dismissedStorageKey(scope) {
        return `speakeasy.e2ee.recoveryPromptDismissed.${scope.serverProfileId}.${scope.userId}`;
    }

    async _handleSecurityClick(event) {
        const button = event.target?.closest?.('[data-e2ee-recovery-action]');
        if (!button) {
            return;
        }
        const action = requireString(button.dataset.e2eeRecoveryAction, 'recovery action');
        if (action === 'refresh') {
            await this._recoveryBackupManager().refreshMetadata();
            await this._recoveryBackupManager().resumeRecoveryAttempt();
            return;
        }
        if (action === 'finish-backup') {
            await this._recoveryBackupManager().resumeRecoveryAttempt();
            return;
        }
        if (action === 'unlock-backup') {
            const key = this._readRecoveryKeyInput();
            if (key === null) return;
            try {
                const result = await this._recoveryBackupManager().unlockRecoveryBackup({ recordId: this._recoveryFieldValue('restoreRecordId'), recoverySecret: key.recoverySecret });
                this._showRecoveryLoginStopped(result);
            } catch (error) { throw recoveryKeyError(error); }
            return;
        }
        if (action === 'dismiss') {
            this.dismissSetupPrompt();
            return;
        }
        if (action === 'setup') {
            await this._beginRecoveryKeySetup();
            return;
        }
        if (action === 'copy-recovery-key') {
            await this._copyRecoveryKey();
            return;
        }
        if (action === 'save-recovery-key') {
            this._saveRecoveryKeyFile();
            return;
        }
        if (action === 'confirm-recovery-key') {
            await this._confirmRecoveryKey();
            return;
        }
        if (action === 'cancel-recovery-key') {
            if (!this._recoveryBackupManager()._journal.canBeginSetup()) return;
            this._recoveryKeyCeremony = null;
            this.renderSecurityControls({ preserveFieldValues: false });
            return;
        }
        if (action === 'restore') {
            const session = this._sessionOwner;
            try {
                await this._restoreReplacementDeviceFromSecurityForm();
            } catch (error) {
                const shown = this._restoreFailureError(error);
                if (session === this._sessionOwner) this._restoreFailure = { message: shown.message, code: typeof shown.code === 'string' ? shown.code : 'recovery_backup_error' };
                throw shown;
            }
            return;
        }
        if (action === 'accept-consent' || action === 'reject-consent') {
            await this._recoveryBackupManager().submitRecoveryConsent({
                consentId: requireString(button.dataset.e2eeRecoveryConsentId, 'consentId'),
                consentState: action === 'accept-consent' ? 'accepted' : 'rejected'
            });
            return;
        }
        throw new Error(`[RecoveryBackupManager] unsupported recovery action: ${action}`);
    }

    _ensureSecurityPanel() {
        const panel = document.getElementById('settingsPanel');
        const tabs = panel?.querySelector('.settings-panel-tabs');
        const body = panel?.querySelector('.settings-panel-body');
        if (!panel || !tabs || !body) {
            throw new Error('[RecoveryBackupManager] settings panel is required');
        }
        if (!tabs.querySelector('[data-settings-tab="security"]')) {
            const button = document.createElement('button');
            button.className = 'settings-tab-btn';
            button.dataset.settingsTab = 'security';
            button.type = 'button';
            button.textContent = 'Security';
            tabs.appendChild(button);
        }

        let content = document.getElementById('settingsSecurityContent');
        if (!content) {
            content = document.createElement('div');
            content.id = 'settingsSecurityContent';
            content.style.display = 'none';
            body.appendChild(content);
        }

        let recoveryContent = document.getElementById('e2eeRecoveryBackupContent');
        if (!recoveryContent) {
            recoveryContent = document.createElement('div');
            recoveryContent.id = 'e2eeRecoveryBackupContent';
            content.appendChild(recoveryContent);
        }
        this._securityContent = content;
    }

    _restoreStatus() {
        const restoring = this._recoveryBackupManager()._journal.getActivity().restoreInProgress;
        const wait = restoring ? this._getDeviceIdentityManager().getRateLimitWait() : null;
        if (wait !== null) return { text: restoreRateLimitWait(wait.retryAfterMs), state: 'warning' };
        if (this._attemptRegistration) {
            const text = this._attemptRegistration.status === 'unknown'
                ? 'Recovery setup confirmation is pending. Use Refresh to check its status.'
                : 'Recovery setup is awaiting completion';
            return { text: this._lastError ? `${text} ${this._lastError.message}` : text, state: 'warning' };
        }
        if (this._lastError) return { text: this._lastError.message, state: 'error' };
        return restoring ? { text: 'Recovery restore in progress', state: null } : null;
    }

    renderSecurityControls({ preserveFieldValues = true } = {}) {
        const root = document.getElementById('e2eeRecoveryBackupContent');
        if (!root) {
            return;
        }
        const draftScopeKey = this._metadata ? this._currentDraftScopeKey() : null;
        const draft = preserveFieldValues ? this._captureFieldDraft(root) : null;
        root.replaceChildren();

        const fieldset = document.createElement('fieldset');
        fieldset.className = 'control-group e2ee-recovery-section';

        const legend = document.createElement('legend');
        legend.textContent = 'Recovery';
        fieldset.appendChild(legend);

        const status = document.createElement('div');
        status.className = 'e2ee-recovery-status';
        const restoreStatus = this._restoreStatus();
        if (restoreStatus) {
            status.textContent = restoreStatus.text;
            if (restoreStatus.state !== null) status.dataset.state = restoreStatus.state;
        } else if (this._recoveryBackupManager()._journal.getActivity().setupInProgress) {
            status.textContent = 'Recovery setup in progress';
        } else if (this._staleCoverageReason) {
            status.dataset.state = 'warning';
            if (!Object.hasOwn(STALE_COVERAGE_MESSAGES, this._staleCoverageReason)) {
                throw new Error('Unknown stale recovery coverage reason');
            }
            status.textContent = STALE_COVERAGE_MESSAGES[this._staleCoverageReason];
        } else if (!this._metadata) {
            status.textContent = 'Recovery status unavailable';
        } else if (this.isSetupPromptVisible()) {
            status.dataset.state = 'warning';
            status.textContent = 'Recovery is not set up';
        } else if (this._metadata.records.length > 0) {
            status.textContent = this._metadata.latestBackup ? 'Recovery backup available' : COPY.setupUnfinished;
        } else {
            status.textContent = 'Recovery is not enabled';
        }
        fieldset.appendChild(status);
        if (this._lastRestoreResult) fieldset.appendChild(this._renderRestoreResult());
        if (this._historyRestore) fieldset.appendChild(this._renderHistoryRestore());

        const toolbar = document.createElement('div');
        toolbar.className = 'e2ee-recovery-actions';
        toolbar.appendChild(this._createActionButton('refresh', 'Refresh recovery status'));
        if (this.isSetupPromptVisible()) {
            toolbar.appendChild(this._createActionButton('dismiss', 'Dismiss recovery setup reminder'));
        }
        const { attempt, custodyUnavailable } = this._recoveryBackupManager().getState();
        if (custodyUnavailable) {
            status.dataset.state = 'error';
            status.textContent = `${custodyUnavailable.message} ${custodyUnavailable.setAsideCount} saved recovery record(s) set aside.`;
        }
        const pendingBackupText = pendingBackupPromptText(attempt);
        if (pendingBackupText !== null) {
            if (!this._restoreFailure) status.textContent = pendingBackupText;
            toolbar.appendChild(this._createActionButton('finish-backup', 'Finish backup'));
        }
        const coverage = document.createElement('p');
        coverage.textContent = 'This backup restores your encryption identity and the messages it has saved.';
        fieldset.appendChild(coverage);
        fieldset.appendChild(toolbar);

        if (this._metadata) {
            if (!custodyUnavailable && !this._attemptRegistration
                && !(attempt && ['pending-finish', 'unknown', 'custody', 'uploading'].includes(attempt.state))
                && this._metadata.policy.defaultMode !== 'disabled') {
                fieldset.appendChild(this._renderSetupControls());
            }
            if (this._metadata.records.length > 0) {
                if (this._recoveryBackupManager().getRestoreSetupRefusal()) {
                    const unlock = document.createElement('div');
                    unlock.appendChild(this._createRecoveryRecordField());
                    unlock.appendChild(this._createRecoveryKeyField());
                    unlock.appendChild(this._createActionButton('unlock-backup', 'Unlock backup'));
                    fieldset.appendChild(unlock);
                }
                fieldset.appendChild(this._renderRestoreControls());
            }
            fieldset.appendChild(this._renderBackupSummary());
            fieldset.appendChild(this._renderConsentRequirements());
            fieldset.appendChild(this._renderSecurityNotices());
        }

        root.appendChild(fieldset);
        this._renderedDraftScopeKey = draftScopeKey;
        if (draft && draft.scopeKey === draftScopeKey) {
            this._reapplyFieldDraft(root, draft);
        }
    }

    _currentDraftScopeKey() {
        const deviceIdentityManager = this._getDeviceIdentityManager();
        if (deviceIdentityManager.hasInitializedAccountScope() !== true) {
            return null;
        }
        const scope = this._recoveryScope();
        return JSON.stringify([
            requireString(scope.serverProfileId, 'draft scope serverProfileId'),
            requireString(scope.userId, 'draft scope userId'),
            requireString(scope.profileStorageId, 'draft scope profileStorageId')
        ]);
    }

    _captureFieldDraft(root) {
        if (!this._renderedDraftScopeKey) {
            return null;
        }
        const fields = Array.from(root.querySelectorAll('[data-e2ee-recovery-field]'));
        if (fields.length === 0) {
            return null;
        }
        const values = Object.create(null);
        let focusedField = null;
        for (const field of fields) {
            const fieldName = field.dataset.e2eeRecoveryField;
            values[fieldName] = String(field.value ?? '');
            if (document.activeElement === field) {
                focusedField = Object.freeze({
                    fieldName,
                    selectionStart: Number.isSafeInteger(field.selectionStart) ? field.selectionStart : null,
                    selectionEnd: Number.isSafeInteger(field.selectionEnd) ? field.selectionEnd : null,
                    selectionDirection: typeof field.selectionDirection === 'string' ? field.selectionDirection : null
                });
            }
        }
        return Object.freeze({
            scopeKey: this._renderedDraftScopeKey,
            values: Object.freeze(values),
            focusedField
        });
    }

    _reapplyFieldDraft(root, draft) {
        const fields = new Map(Array.from(root.querySelectorAll('[data-e2ee-recovery-field]')).map((field) => [
            field.dataset.e2eeRecoveryField,
            field
        ]));
        const reapplied = new Set();
        const hasDraftField = (fieldName) => (
            Object.prototype.hasOwnProperty.call(draft.values, fieldName) && fields.has(fieldName)
        );
        const hasSelectValue = (fieldName) => {
            const field = fields.get(fieldName);
            return hasDraftField(fieldName) && Array.from(field.options || []).some((option) => (
                option.value === draft.values[fieldName]
            ));
        };
        const setupValid = SETUP_DRAFT_FIELDS.every(hasDraftField);
        if (setupValid) {
            for (const fieldName of SETUP_DRAFT_FIELDS) {
                fields.get(fieldName).value = draft.values[fieldName];
                reapplied.add(fieldName);
            }
        }
        const restoreValid = RESTORE_DRAFT_FIELDS.every(hasDraftField)
            && hasSelectValue('restoreRecordId');
        if (restoreValid) {
            for (const fieldName of RESTORE_DRAFT_FIELDS) {
                fields.get(fieldName).value = draft.values[fieldName];
                reapplied.add(fieldName);
            }
        }
        const focused = draft.focusedField;
        if (!focused || !reapplied.has(focused.fieldName)) {
            return;
        }
        const field = fields.get(focused.fieldName);
        field.focus({ preventScroll: true });
        if (
            focused.selectionStart !== null
            && focused.selectionEnd !== null
            && typeof field.setSelectionRange === 'function'
        ) {
            field.setSelectionRange(
                focused.selectionStart,
                focused.selectionEnd,
                focused.selectionDirection || 'none'
            );
        }
    }

    _renderConsentRequirements() {
        const section = document.createElement('div');
        section.className = 'e2ee-recovery-list';
        const heading = document.createElement('h3');
        heading.textContent = 'Consent';
        section.appendChild(heading);
        if (this._metadata.consentRequirements.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'settings-muted-text';
            empty.textContent = 'No consent required';
            section.appendChild(empty);
            return section;
        }
        for (const consent of this._metadata.consentRequirements) {
            const row = document.createElement('div');
            row.className = 'e2ee-recovery-row';
            const details = document.createElement('div');
            details.className = 'e2ee-recovery-row-details';
            const primary = document.createElement('strong');
            primary.textContent = consent.consentKind.replace(/_/g, ' ');
            const secondary = document.createElement('span');
            secondary.textContent = `${consent.consentState}, ${consent.createdAt}`;
            details.appendChild(primary);
            details.appendChild(secondary);
            row.appendChild(details);
            if (consent.consentState === 'pending') {
                const actions = document.createElement('div');
                actions.className = 'e2ee-recovery-actions';
                actions.appendChild(this._createConsentButton('accept-consent', `Accept ${primary.textContent}`, consent.consentId));
                actions.appendChild(this._createConsentButton('reject-consent', `Reject ${primary.textContent}`, consent.consentId));
                row.appendChild(actions);
            }
            section.appendChild(row);
        }
        return section;
    }

    _renderSecurityNotices() {
        const section = document.createElement('div');
        section.className = 'e2ee-recovery-list';
        const heading = document.createElement('h3');
        heading.textContent = 'Security Notices';
        section.appendChild(heading);
        if (this._metadata.securityNotices.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'settings-muted-text';
            empty.textContent = 'No security notices';
            section.appendChild(empty);
            return section;
        }
        for (const notice of this._metadata.securityNotices.slice(0, 5)) {
            const row = document.createElement('div');
            row.className = 'e2ee-recovery-row';
            const details = document.createElement('div');
            details.className = 'e2ee-recovery-row-details';
            const primary = document.createElement('strong');
            primary.textContent = notice.noticeKind.replace(/_/g, ' ');
            const secondary = document.createElement('span');
            secondary.textContent = `${notice.visibleNotice} ${notice.createdAt}`;
            details.appendChild(primary);
            details.appendChild(secondary);
            row.appendChild(details);
            section.appendChild(row);
        }
        return section;
    }

    _renderSetupControls() {
        const section = document.createElement('div');
        section.className = 'e2ee-recovery-setup';
        const heading = document.createElement('h3');
        heading.textContent = 'Recovery key';
        section.appendChild(heading);
        const available = this._metadata.allowedModes.includes('software_only')
            && this._metadata.allowedSecretKinds.includes('passphrase')
            && this._metadata.secretPolicies.some(p => p.secretKind === 'passphrase' && p.minLength <= RECOVERY_KEY_SECRET_LENGTH && RECOVERY_KEY_SECRET_LENGTH <= p.maxLength);
        const message = text => {
            const node = document.createElement('div');
            node.className = 'settings-muted-text';
            node.textContent = text;
            section.appendChild(node);
        };
        const setupButton = label => {
            const button = this._createActionButton('setup', label);
            button.disabled = !this._setupAdmitted() || !this._recoveryBackupManager()._journal.canBeginSetup();
            return button;
        };
        const ceremony = this._currentRecoveryKeyCeremony();
        if (!available) {
            message(COPY.unavailable);
        } else if (ceremony) {
            section.appendChild(this._renderRecoveryKeyCeremony(ceremony));
        } else if (this._recoveryBackupManager().getState().attempt?.canResumeRegistration === true) {
            message(COPY.interrupted);
            section.appendChild(setupButton('Set up recovery key'));
        } else if (this._metadata.records.length === 0) {
            section.appendChild(setupButton('Set up recovery key'));
        } else if (this._metadata.historyRestores.length > 0) {
            message(restoreRunningText(this._metadata.historyRestores));
        } else {
            if (this._metadata.rootEscrowStatus?.hasActiveEscrowBlob !== true) message(COPY.escrowMissing);
            section.appendChild(setupButton('Replace recovery key'));
        }
        return section;
    }

    _createRecoveryKeyField() {
        const wrapper = document.createElement('div');
        wrapper.appendChild(this._createPasswordField('restoreRecoveryKey', 'Recovery key'));
        if (this._keyInputNotice !== null) {
            const notice = document.createElement('div');
            notice.className = 'settings-muted-text';
            notice.dataset.e2eeRecoveryKeyNotice = 'true';
            notice.textContent = this._keyInputNotice;
            wrapper.appendChild(notice);
        }
        return wrapper;
    }

    _readRecoveryKeyInput() {
        const parsed = parseRecoveryKeyToken(this._optionalRecoveryFieldValue('restoreRecoveryKey'), this._recoveryScope());
        if (parsed.status !== 'ok') {
            this._keyInputNotice = parsed.status === 'other-account' ? COPY.keyOtherAccount : COPY.keyMalformed;
            this.renderSecurityControls();
            return null;
        }
        this._keyInputNotice = null;
        return parsed.key;
    }

    _renderHistoryRestore() {
        const view = this._historyRestore;
        const block = document.createElement('div');
        block.className = 'settings-muted-text';
        block.dataset.e2eeHistoryRestore = view.state;
        block.dataset.status = view.status;
        block.dataset.restoredCount = String(view.restoredCount);
        block.dataset.restoredRoomCount = String(view.restoredRoomCount);
        block.dataset.skippedCount = String(view.skippedCount);
        const line = document.createElement('div');
        const soFar = `${count(view.restoredCount, 'message')} in ${count(view.restoredRoomCount, 'room')} restored so far.`;
        if (view.state === 'complete') {
            line.textContent = `Restored ${count(view.restoredCount, 'message')} in ${count(view.restoredRoomCount, 'room')}.`;
            if (view.outcome === 'record-inactive') line.textContent += ' This backup is no longer active, so the remaining saved messages could not be restored.';
        } else {
            const messages = {
                restoring: 'Restoring saved messages. ',
                waiting: 'Saved messages will finish restoring when encrypted chat is ready. ',
                paused: 'Message restore paused. It continues when you are back online. ',
                'no-custody': 'Unlock your backup to finish restoring messages. ',
                failed: 'Message restore stopped. It continues the next time encrypted chat is ready. '
            };
            if (!Object.hasOwn(messages, view.status)) throw new Error('Unknown history restore status');
            line.textContent = messages[view.status] + soFar;
        }
        block.appendChild(line);
        const list = document.createElement('ul');
        for (const room of view.rooms) {
            for (const skip of room.skipped) {
                if (!Object.hasOwn(RESTORE_SKIP_COPY, skip.reason)) throw new Error('Unknown history restore skip reason');
                const item = document.createElement('li');
                item.dataset.e2eeHistoryRestoreSkip = skip.reason;
                item.textContent = `${room.roomName ?? 'One room'}: ${count(skip.count, 'message')} not restored. ${RESTORE_SKIP_COPY[skip.reason]}`;
                list.appendChild(item);
            }
        }
        block.appendChild(list);
        return block;
    }

    _renderRestoreResult() {
        const result = document.createElement('div');
        result.className = 'settings-muted-text';
        result.dataset.e2eeRecoveryResult = this._lastRestoreResult.identityKeyMode;
        result.textContent = restoreResultText(this._lastRestoreResult);
        return result;
    }

    _renderRestoreControls() {
        const section = document.createElement('div');
        section.className = 'e2ee-recovery-setup';
        const heading = document.createElement('h3');
        heading.textContent = 'Restore';
        section.appendChild(heading);

        const setupRefusal = this._recoveryBackupManager().getRestoreSetupRefusal();
        if (setupRefusal) {
            if (!this._lastRestoreResult && !this._recoveryBackupManager()._journal.getActivity().restoreInProgress) {
                const message = document.createElement('div');
                message.className = 'settings-muted-text';
                message.textContent = setupRefusal.message;
                section.appendChild(message);
            }
            return section;
        }

        section.appendChild(this._createRecoveryRecordField());
        section.appendChild(this._createTextField('restoreDeviceLabel', 'Device Label', 'Recovered device'));
        section.appendChild(this._createRecoveryKeyField());

        const actions = document.createElement('div');
        actions.className = 'e2ee-recovery-actions';
        const restore = this._createActionButton('restore', 'Restore');
        restore.disabled = this._recoveryBackupManager()._journal.getActivity().restoreInProgress || !this._metadata.latestBackup;
        actions.appendChild(restore);
        actions.appendChild(this._createActionButton('unlock-backup', 'Unlock backup'));
        section.appendChild(actions);
        return section;
    }

    _renderBackupSummary() {
        const section = document.createElement('div');
        section.className = 'e2ee-recovery-list';
        const heading = document.createElement('h3');
        heading.textContent = 'Latest Backup';
        section.appendChild(heading);
        if (!this._metadata.latestBackup) {
            const empty = document.createElement('div');
            empty.className = 'settings-muted-text';
            empty.textContent = 'No backup uploaded';
            section.appendChild(empty);
            return section;
        }
        const row = document.createElement('div');
        row.className = 'e2ee-recovery-row';
        const details = document.createElement('div');
        details.className = 'e2ee-recovery-row-details';
        const primary = document.createElement('strong');
        primary.textContent = `Generation ${this._metadata.latestBackup.recoveryGeneration}`;
        const secondary = document.createElement('span');
        secondary.textContent = `${this._metadata.latestBackup.ciphertextSizeBytes} bytes, ${this._metadata.latestBackup.createdAt}`;
        details.appendChild(primary);
        details.appendChild(secondary);
        row.appendChild(details);
        section.appendChild(row);
        return section;
    }

    _createActionButton(action, label) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'secondary';
        button.dataset.e2eeRecoveryAction = action;
        button.textContent = label;
        button.addEventListener('click', this._onSecurityClick);
        return button;
    }

    _createRecoveryRecordField() {
        const label = document.createElement('label');
        label.className = 'e2ee-recovery-field';
        const text = document.createElement('span');
        text.textContent = 'Recovery backup';
        const select = document.createElement('select');
        select.dataset.e2eeRecoveryField = 'restoreRecordId';
        for (const record of this._metadata.records) {
            const option = document.createElement('option');
            option.value = record.recordId;
            option.textContent = `${record.recoveryMode.replace(/_/g, ' ')} ${record.createdAt}`;
            select.appendChild(option);
        }
        label.appendChild(text);
        label.appendChild(select);
        for (const record of this._metadata.records) {
            if (!this._metadata.allowedModes.includes(record.recoveryMode)) {
                const notice = document.createElement('span');
                notice.className = 'settings-muted-text';
                notice.textContent = `This backup uses ${record.recoveryMode.replace(/_/g, ' ')} recovery, which this server does not offer. Set up recovery again to keep a backup you can restore.`;
                label.appendChild(notice);
            }
        }
        return label;
    }

    _createTextField(fieldName, labelText, value = '') {
        const label = document.createElement('label');
        label.className = 'e2ee-recovery-field';
        const text = document.createElement('span');
        text.textContent = labelText;
        const input = document.createElement('input');
        input.type = 'text';
        input.value = value;
        input.dataset.e2eeRecoveryField = fieldName;
        label.appendChild(text);
        label.appendChild(input);
        return label;
    }

    _createPasswordField(fieldName, labelText) {
        const label = document.createElement('label');
        label.className = 'e2ee-recovery-field';
        const text = document.createElement('span');
        text.textContent = labelText;
        const input = document.createElement('input');
        input.type = 'password';
        input.autocomplete = 'new-password';
        input.dataset.e2eeRecoveryField = fieldName;
        label.appendChild(text);
        label.appendChild(input);
        return label;
    }

    _createConsentButton(action, label, consentId) {
        const button = this._createActionButton(action, label);
        button.dataset.e2eeRecoveryConsentId = consentId;
        return button;
    }

    _recoveryFieldValue(fieldName) {
        const value = this._securityContent?.querySelector(`[data-e2ee-recovery-field="${fieldName}"]`)?.value;
        return requireString(value, fieldName);
    }

    _optionalRecoveryFieldValue(fieldName) {
        const value = this._securityContent?.querySelector(`[data-e2ee-recovery-field="${fieldName}"]`)?.value;
        return typeof value === 'string' && value.trim() ? value.trim() : null;
    }

    _setupAdmitted() {
        return SETUP_ACTIONS[this._getDeviceIdentityManager().getDeviceLinkingState().setup.kind].includes('enrolEscrow');
    }

    async _beginRecoveryKeySetup() {
        const manager = this._recoveryBackupManager();
        if (this._currentRecoveryKeyCeremony() !== null || !manager._journal.canBeginSetup() || !this._setupAdmitted()) return;
        const scope = this._trustedScope();
        const deviceIdentityManager = this._getDeviceIdentityManager();
        const operation = Object.freeze({ scope, worker: deviceIdentityManager.getRecoveryWorkerIdentity(), manager });
        manager._journal.beginSetup(operation);
        this._lastError = null;
        this._renderNow();
        try {
            const status = await deviceIdentityManager.refreshLocalRootKeyStatus();
            if (!this._isSetupOperationCurrent(operation)) return;
            this._assertSameAccountScope(scope, 'recovery key generation');
            if (status !== 'held') {
                this._lastError = { code: 'E2EE_RECOVERY_NOT_ROOT_HOLDER', message: COPY.notHolder };
                return;
            }
            const generated = await deviceIdentityManager.getWorkerClient().generateRootRecoveryPhrase({});
            if (!this._isSetupOperationCurrent(operation)) return;
            this._assertSameAccountScope(scope, 'recovery key generation');
            const recoveryPhrase = normalizeRecoveryPhraseForComparison(requireString(generated.recoveryPhrase, 'generated recoveryPhrase'));
            const key = Object.freeze({ serverProfileId: scope.serverProfileId, userId: scope.userId, recoverySecret: generateRecoverySecret(), recoveryPhrase });
            this._recoveryKeyCeremony = Object.freeze({ owner: operation, key, token: createRecoveryKeyToken(key),
                replacing: this._metadata.records.some((record) => record.state === 'active'), confirmed: false, registrationStart: null, notice: null });
        } catch (error) {
            if (this._isSetupOperationCurrent(operation)) this._setError(error);
            throw error;
        } finally {
            const current = this._isSetupOperationCurrent(operation);
            manager._journal.finishSetup(operation);
            if (current) this.renderSecurityControls({ preserveFieldValues: this._recoveryKeyCeremony === null });
        }
    }

    _renderRecoveryKeyCeremony(ceremony) {
        const section = document.createElement('div');
        section.dataset.e2eeRecoveryKeyCeremony = 'true';
        const heading = document.createElement('h3');
        heading.textContent = COPY.saveHeading;
        section.appendChild(heading);
        const body = document.createElement('p');
        body.textContent = COPY.saveBody;
        section.appendChild(body);
        if (ceremony.replacing) {
            const warning = document.createElement('p');
            warning.textContent = COPY.replaceWarning;
            section.appendChild(warning);
        }
        const key = document.createElement('textarea');
        key.readOnly = true;
        key.rows = 4;
        key.value = ceremony.token;
        key.dataset.e2eeRecoveryKey = 'true';
        section.appendChild(key);
        const actions = document.createElement('div');
        actions.className = 'e2ee-recovery-actions';
        actions.appendChild(this._createActionButton('copy-recovery-key', 'Copy key'));
        actions.appendChild(this._createActionButton('save-recovery-key', 'Save to file'));
        section.appendChild(actions);
        section.appendChild(this._createPasswordField('recoveryKeyConfirm', COPY.pasteLabel));
        if (ceremony.notice === 'mismatch') {
            const notice = document.createElement('div');
            notice.dataset.e2eeRecoveryKeyNotice = 'true';
            notice.textContent = COPY.mismatch;
            section.appendChild(notice);
        }
        const controls = document.createElement('div');
        controls.className = 'e2ee-recovery-actions';
        const confirm = this._createActionButton('confirm-recovery-key', ceremony.notice === 'failed' ? 'Try again' : 'Continue');
        const cancel = this._createActionButton('cancel-recovery-key', 'Cancel');
        confirm.disabled = !this._recoveryBackupManager()._journal.canBeginSetup();
        cancel.disabled = confirm.disabled;
        controls.appendChild(confirm);
        controls.appendChild(cancel);
        section.appendChild(controls);
        return section;
    }

    _currentRecoveryKeyCeremony() {
        const ceremony = this._recoveryKeyCeremony;
        if (ceremony && !this._isCeremonyOwnerBound(ceremony.owner)) this._recoveryKeyCeremony = null;
        return this._recoveryKeyCeremony;
    }

    async _copyRecoveryKey() {
        const ceremony = this._currentRecoveryKeyCeremony();
        if (!ceremony) return;
        try {
            await navigator.clipboard.writeText(ceremony.token);
        } catch (error) {
            if (this._currentRecoveryKeyCeremony()?.owner === ceremony.owner) throw error;
        }
    }

    _saveRecoveryKeyFile() {
        const ceremony = this._currentRecoveryKeyCeremony();
        if (!ceremony) return;
        const url = URL.createObjectURL(new Blob([ceremony.token + '\n'], { type: 'text/plain' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'speakeasy-recovery-key.txt';
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 0);
    }

    async _confirmRecoveryKey() {
        const ceremony = this._currentRecoveryKeyCeremony();
        if (!ceremony || !this._recoveryBackupManager()._journal.canBeginSetup()) return;
        const parsed = parseRecoveryKeyToken(this._optionalRecoveryFieldValue('recoveryKeyConfirm'), ceremony.owner.scope);
        if (parsed.status !== 'ok' || !recoveryKeysEqual(parsed.key, ceremony.key)) {
            this._recoveryKeyCeremony = Object.freeze({ ...ceremony, notice: 'mismatch' });
            this.renderSecurityControls();
            return;
        }
        const confirmed = Object.freeze({ ...ceremony, confirmed: true, notice: null });
        this._recoveryKeyCeremony = confirmed;
        await this._runConfirmedRecoverySetup(confirmed);
    }

    _requireConfirmedRecoveryKey(ceremony) {
        if (ceremony !== this._recoveryKeyCeremony || ceremony.confirmed !== true) throw new Error('[RecoverySecurityPanel] recovery key is not confirmed');
        return ceremony.key;
    }

    async _runConfirmedRecoverySetup(confirmed) {
        let ceremony = confirmed;
        const key = this._requireConfirmedRecoveryKey(ceremony);
        const operation = ceremony.owner;
        const manager = operation.manager;
        if (!manager._journal.canBeginSetup() || manager.getState().pendingRegistration) return;
        const policy = this._metadata.policy;
        manager._journal.beginSetup(operation);
        this._lastError = null;
        this._renderNow();
        let setupSucceeded = false;
        try {
            const registrationStart = ceremony.registrationStart ?? await manager.startRecoveryRegistration({
                recoverySecret: key.recoverySecret, recoveryMode: 'software_only', providerId: null,
                providerTrust: policy.defaultProviderTrust, secretKind: 'passphrase', failurePolicy: policy.defaultFailurePolicy,
                authGate: policy.defaultAuthGate, identityKeyMode: policy.defaultIdentityKeyMode,
                rotationAccessBehavior: policy.defaultRotationAccessBehavior, backupQuotaBytes: policy.maxBackupBytes,
                opaqueCredentialIdentifier: createOpaqueCredentialIdentifier(operation.scope)
            });
            this._assertSetupOperationCurrent(operation);
            if (ceremony.registrationStart === null) {
                ceremony = Object.freeze({ ...ceremony, registrationStart });
                this._recoveryKeyCeremony = ceremony;
            }
            await this._enrollRootEscrow(operation, key.recoveryPhrase, registrationStart.registrationSessionId);
            this._assertSetupOperationCurrent(operation);
            this._requireConfirmedRecoveryKey(ceremony);
            let registrationFinish;
            try {
                registrationFinish = await manager.finishRecoveryRegistration({
                    recoverySecret: key.recoverySecret,
                    registrationSessionId: registrationStart.registrationSessionId,
                    clientRegistrationState: registrationStart.clientRegistrationState,
                    registrationResponse: registrationStart.registrationResponse
                });
            } finally {
                if (this._isSetupOperationCurrent(operation) && manager.getState().attempt?.state !== 'key-shown') this._recoveryKeyCeremony = null;
            }
            this._assertSetupOperationCurrent(operation);
            await manager.uploadInitialRecoveryBackup({
                record: registrationFinish.record,
                recoveryKeyHandle: registrationFinish.recoveryKeyHandle
            });
            this._assertSetupOperationCurrent(operation);
            setupSucceeded = true;
            this._applyCoreState(manager.getState());
        } catch (error) {
            const shown = recoverySetupError(error);
            if (this._isSetupOperationCurrent(operation)) {
                if (this._recoveryKeyCeremony === ceremony) {
                    this._recoveryKeyCeremony = RECOVERY_SETUP_KEY_DISCARDED_CODES.includes(error?.code) ? null : Object.freeze({ ...ceremony, notice: 'failed' });
                }
                this._applyCoreState(manager.getState());
                this._setError(shown);
            }
            throw shown;
        } finally {
            const current = this._isSetupOperationCurrent(operation);
            manager._journal.finishSetup(operation);
            if (current) this.renderSecurityControls({ preserveFieldValues: !setupSucceeded });
        }
    }

    async _enrollRootEscrow(operation, recoveryPhrase, registrationSessionId) {
        const { scope, manager } = operation;
        const metadata = this._metadata || await manager.refreshMetadata();
        this._assertSetupOperationCurrent(operation);
        const rootGeneration = metadata.rootEscrowStatus?.rootGeneration;
        if (!Number.isSafeInteger(rootGeneration) || rootGeneration < 1) {
            throw new Error('[RecoveryBackupManager] active root generation is unavailable for root escrow enrollment');
        }
        this._assertSameAccountScope(scope, 'root escrow enrollment before sealing');
        const worker = this._getDeviceIdentityManager().getWorkerClient();
        const sealed = await worker.sealRootEscrowWithStoredRoot({
            rootHolderDeviceId: scope.deviceId,
            recoveryPhrase
        });
        this._assertSetupOperationCurrent(operation);
        const envelope = requirePlainObject(sealed.sealedEscrow, 'sealedEscrow');
        const canonicalized = await worker.canonicalizeRootEscrowEnvelope({ envelope });
        this._assertSetupOperationCurrent(operation);
        const signed = await worker.createRootEscrowEnrollmentWithStoredRoot({
            rootHolderDeviceId: scope.deviceId,
            enrollment: {
                userId: scope.userId,
                serverProfileId: scope.serverProfileId,
                rootGeneration,
                enrollingDeviceId: scope.deviceId,
                envelopeCanonicalHash: requireString(canonicalized.canonicalHash, 'canonicalHash'),
                enrolledAt: new Date().toISOString()
            }
        });
        this._assertSetupOperationCurrent(operation);
        this._assertSameAccountScope(scope, 'root escrow enrollment before storing');
        await manager.storeRootEscrowBlob({
            registrationSessionId,
            rootGeneration,
            envelope,
            signedEnrollment: {
                enrollment: requirePlainObject(signed.payload, 'signedEnrollment.enrollment'),
                signature: requireString(signed.signature, 'signedEnrollment.signature')
            }
        });
        this._assertSetupOperationCurrent(operation);
        await manager.refreshMetadata();
    }

    _isSetupOperationCurrent(operation) {
        return operation.manager._journal.ownsSetup(operation) && this._isCeremonyOwnerBound(operation);
    }

    _isCeremonyOwnerBound(operation) {
        if (!this._getDeviceIdentityManager().hasInitializedAccountScope()) return false;
        const scope = this._recoveryScope();
        return scope.serverProfileId === operation.scope.serverProfileId
            && scope.userId === operation.scope.userId
            && scope.profileStorageId === operation.scope.profileStorageId
            && this._getDeviceIdentityManager().getRecoveryWorkerIdentity() === operation.worker
            && this._recoveryBackupManager() === operation.manager;
    }

    _assertSetupOperationCurrent(operation) {
        if (!this._isSetupOperationCurrent(operation)) {
            throw new Error('[RecoverySecurityPanel] recovery setup owner is retired');
        }
    }

    _showSupersededRecovery(result) {
        if (result?.status !== 'superseded') return false;
        this._restoreFailure = this._lastError = { code: 'E2EE_SCOPE_SUPERSEDED', message: COPY.restoreInterrupted };
        this.renderSecurityControls();
        return true;
    }

    _showRecoveryLoginStopped(result) {
        if (this._showSupersededRecovery(result)) return true;
        if (result?.status !== 'setup-required') return false;
        this._restoreFailure = this._lastError = { code: result.code, message: result.message };
        this.renderSecurityControls();
        return true;
    }

    _restoreSetupStopped(outcome) {
        if (this._showSupersededRecovery(outcome.result)) return true;
        if (outcome.disposition === 'retired') {
            this._restoreFailure = this._lastError = { code: 'E2EE_SCOPE_SUPERSEDED', message: COPY.restoreInterrupted };
            return true;
        }
        const refusal = outcome.refusal;
        if (outcome.disposition === 'retry' || refusal) {
            const shown = outcome.reason === 'rate-limited' || outcome.result?.code === RECOVERY_REGISTRATION_MISMATCH_CODE
                ? this._restoreFailureError(outcome.result) : null;
            this._restoreFailure = this._lastError = shown ? { code: shown.code, message: shown.message } : refusal ?? { message: 'Encrypted chat restore stopped. Try again.' };
            return true;
        }
        return false;
    }

    _confirmRecoveryRotation(devices, notice = null) {
        return new Promise((resolve) => {
            const dialog = document.createElement('dialog');
            const message = document.createElement('p');
            message.textContent = 'Create a new encrypted identity? Contacts will be asked to verify it. This does not restore old messages.';
            dialog.append(message);
            if (notice) {
                const changed = document.createElement('p');
                changed.textContent = notice;
                dialog.append(changed);
            }
            for (const device of devices) {
                const row = document.createElement('p');
                row.textContent = `${device.deviceLabel} (${device.deviceId.slice(0, 8)})`;
                dialog.append(row);
            }
            const keep = document.createElement('p');
            keep.textContent = 'To keep a device, link this computer from it instead.';
            const cancel = document.createElement('button');
            cancel.textContent = 'Cancel';
            const confirm = document.createElement('button');
            confirm.textContent = `Untrust these ${devices.length} devices`;
            let settled = false;
            const settle = (value) => {
                if (settled) return;
                settled = true;
                this._rotationConfirmation = null;
                dialog.remove();
                resolve(value);
            };
            this._rotationConfirmation = settle;
            cancel.addEventListener('click', () => settle(false), { once: true });
            confirm.addEventListener('click', () => settle(true), { once: true });
            dialog.addEventListener('cancel', () => settle(false), { once: true });
            dialog.append(keep, cancel, confirm);
            document.body.append(dialog);
            dialog.showModal();
        });
    }

    async _restoreReplacementDeviceFromSecurityForm() {
        const setupRefusal = this._recoveryBackupManager().getRestoreSetupRefusal();
        if (setupRefusal) return setupRefusal;
        if (!this._recoveryBackupManager()._journal.canBeginRestore()) {
            return;
        }
        const metadata = this._metadata;
        if (!metadata) {
            throw new Error('[RecoveryBackupManager] recovery metadata is unavailable');
        }
        const recordId = this._recoveryFieldValue('restoreRecordId');
        const record = metadata.records.find((candidate) => candidate.recordId === recordId);
        if (!record) {
            throw new Error('[RecoveryBackupManager] restore record is not available');
        }
        const latestBackup = metadata.latestBackup;
        if (latestBackup?.recordId !== recordId) throw recoveryBackupMismatch();
        const key = this._readRecoveryKeyInput();
        if (key === null) return;
        const recoverySecret = key.recoverySecret;
        const deviceLabel = this._recoveryFieldValue('restoreDeviceLabel');
        const identityKeyMode = requireString(record.identityKeyMode, 'record.identityKeyMode');
        const preservesUserKey = identityKeyMode === 'preserve_user_key';
        const recoveryPhrase = preservesUserKey ? key.recoveryPhrase : null;
        let scope = this._recoveryScope();
        const manager = this._recoveryBackupManager();
        const operation = { scope, manager };
        manager._journal.beginRestore(operation);
        const ownsOperation = () => {
            if (!manager._journal.ownsRestore(operation) || !this._getDeviceIdentityManager().hasInitializedAccountScope()) return false;
            const current = this._recoveryScope();
            return current.serverProfileId === scope.serverProfileId && current.userId === scope.userId
                && current.profileStorageId === scope.profileStorageId && this._recoveryBackupManager() === manager;
        };
        const mayContinue = () => {
            if (!ownsOperation()) return false;
            if (manager.getRestoreSetupRefusal()) {
                this.renderSecurityControls();
                return false;
            }
            return true;
        };
        this._lastRestoreStartedAt = new Date().toISOString();
        this._lastRestoreResult = null;
        this._lastError = null;
        this._restoreFailure = null;
        this._renderNow();
        let restoreSucceeded = false;
        let untrustDeviceIds = [];
        try {
            const provisioning = await this._getDeviceIdentityManager().ensureRemediationWorkerReady();
            if (!manager._journal.ownsRestore(operation) || !this._getDeviceIdentityManager().hasInitializedAccountScope()) return;
            const provisionedScope = this._recoveryScope();
            if (provisionedScope.serverProfileId !== scope.serverProfileId || provisionedScope.userId !== scope.userId
                || this._recoveryBackupManager() !== manager) return;
            if (this._restoreSetupStopped(provisioning)) return provisioning.result;
            scope = provisionedScope;
            operation.scope = scope;
            if (!mayContinue()) return;
            if (!preservesUserKey) {
                const refreshed = await this._getDeviceIdentityManager().refreshDeviceLinkingState();
                if (!mayContinue() || this._restoreSetupStopped(refreshed)) return;
                const state = this._getDeviceIdentityManager().getDeviceLinkingState();
                const confirmed = await this._confirmRecoveryRotation(state.trustedDevices);
                if (!mayContinue() || !confirmed) return;
                untrustDeviceIds = state.trustedDevices.map((device) => device.deviceId).sort();
            }
            const loginStart = await manager.startRecoveryLogin({
                recoverySecret,
                recordId
            });
            if (!mayContinue()) return;
            if (this._showRecoveryLoginStopped(loginStart)) return loginStart;
            const loginFinish = await manager.finishRecoveryLogin({
                recoverySecret,
                loginSessionId: loginStart.loginSessionId,
                clientLoginState: loginStart.clientLoginState,
                credentialResponse: loginStart.credentialResponse
            });
            if (!mayContinue()) return;
            if (this._showRecoveryLoginStopped(loginFinish)) return loginFinish;
            const fetched = await manager.fetchRecoveryBackup({
                record, latestBackup,
                recoveryLoginToken: loginFinish.recoveryLoginToken
            });
            if (!mayContinue()) return;
            const readiness = await this._getDeviceIdentityManager().ensureRemediationWorkerReady();
            if (!mayContinue()) return;
            if (this._restoreSetupStopped(readiness)) return readiness.result;
            const worker = this._recoveryWorkerClient();
            const decrypted = await worker.decryptRecoveryBackup({
                serverProfileId: scope.serverProfileId,
                userId: scope.userId,
                backupMetadata: fetched.backup,
                backupCiphertext: fetched.backupCiphertext,
                recoveryKeyHandle: loginFinish.recoveryKeyHandle
            });
            if (!mayContinue()) return;
            const rootEscrow = preservesUserKey
                ? await manager.fetchRootEscrowBlob({
                    recordId,
                    recoveryLoginToken: loginFinish.recoveryLoginToken,
                    rootGeneration: requireSafeInteger(
                        decrypted.backupPlaintext?.contents?.userIdentityDeviceState?.activeUserIdentityRoot?.generation,
                        'backupPlaintext active root generation',
                        1
                    )
                })
                : null;
            if (!mayContinue()) return;
            const outcome = await this._getDeviceIdentityManager().runOwnedSetupAction('restore', turn => manager.restoreReplacementDevice({
                turn,
                recordId,
                recoveryGeneration: latestBackup.recoveryGeneration,
                recoveryLoginToken: loginFinish.recoveryLoginToken,
                deviceLabel,
                identityKeyMode,
                untrustDeviceIds,
                confirmChangedDeviceSet: async () => {
                    if (!mayContinue()) return null;
                    const identity = this._getDeviceIdentityManager();
                    const reconciled = await identity.reconcileSetup('recovery-roster-changed', { turn });
                    if (!mayContinue()) return null;
                    const state = identity.getDeviceLinkingState();
                    if (this._showSupersededRecovery(reconciled)) return null;
                    const message = 'Your devices changed. Review the list and confirm again.';
                    this._restoreFailure = this._lastError = { code: 'E2EE_REPLACEMENT_UNTRUST_SET_CHANGED', message };
                    const confirmed = await this._confirmRecoveryRotation(state.trustedDevices, message);
                    if (!mayContinue() || !confirmed) return null;
                    return state.trustedDevices.map((device) => device.deviceId).sort();
                },
                rotationAccessBehavior: record.rotationAccessBehavior,
                backupPlaintext: decrypted.backupPlaintext,
                ...(preservesUserKey ? {
                    recoveryPhrase,
                    sealedRootEscrow: rootEscrow.escrow.envelope
                } : {})
            }));
            if (outcome.disposition === 'retired' || !manager._journal.ownsRestore(operation)) return;
            if (outcome.disposition === 'retry') {
                this._restoreSetupStopped(outcome);
                return;
            }
            const restored = outcome.result;
            if (this._showSupersededRecovery(restored)) return restored;
            if (restored.status === 'refused') {
                this._restoreFailure = this._lastError = { code: restored.code, message: restored.message };
                return restored;
            }
            if (restored.status === 'cancelled' || restored.status === 'setup-required') return restored;
            this._lastRestoreResult = restored;
            this._restoreFailure = null;
            restoreSucceeded = true;
        } finally {
            if (manager._journal.ownsRestore(operation)) {
                manager._journal.finishRestore(operation);
                this._applyCoreState(manager.getState());
                this.renderSecurityControls({ preserveFieldValues: !restoreSucceeded });
            }
        }
    }


    _assertSameAccountScope(capturedScope, stage) {
        const scope = this._readyScope();
        if (
            capturedScope.serverProfileId !== scope.serverProfileId
            || capturedScope.userId !== scope.userId
            || capturedScope.deviceId !== scope.deviceId
        ) {
            throw new Error(`[RecoveryBackupManager] account scope changed during ${requireString(stage, 'stage')}`);
        }
        return scope;
    }

    _readyScope() {
        return this._getDeviceIdentityManager().getReadyScope();
    }

    _trustedScope() {
        return this._getDeviceIdentityManager().getReadyScope();
    }

    _recoveryScope() {
        return this._getDeviceIdentityManager().getRecoveryScope();
    }

    _recoveryWorkerClient() {
        return this._getDeviceIdentityManager().getRecoveryWorkerClient();
    }
}

export default RecoverySecurityPanel;

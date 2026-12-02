function resolveSavedIndicatorTarget(element) {
    const inputGroup = element.closest('.input-group');
    if (inputGroup) {
        return inputGroup;
    }
    const label = element.closest('label');
    if (label) {
        return label;
    }
    return element.parentElement;
}

const APPLY_REFUSAL_PRESENTATIONS = Object.freeze({
    'update-awaiting-restart': Object.freeze({ status: 'Restart needed', guidance: 'An earlier update is waiting for Speakeasy to restart. Quit and reopen Speakeasy, then select Install.' }),
    'service-disposed': Object.freeze({ status: 'Restart needed', guidance: 'The updater has stopped. Quit and reopen Speakeasy, then select Install.' }),
    'update-authority-changed': Object.freeze({ status: 'Update changed', guidance: 'The update changed while it was being installed. Quit and reopen Speakeasy, then install the current update.' }),
    'update-installer-unavailable': Object.freeze({ status: 'Installer not found', guidance: 'The downloaded installer could not be found. Quit and reopen Speakeasy to check the download.' }),
    'updater-missing-install-verified-update': Object.freeze({ status: 'Install not supported', guidance: 'This copy of Speakeasy cannot install updates itself. Install the new version manually.' }),
    'updater-not-configured': Object.freeze({ status: 'Updates are not configured', guidance: 'Speakeasy has no update settings loaded. Quit and reopen Speakeasy, then select Install.' }),
    'update-not-downloaded': Object.freeze({ status: 'Download needed', guidance: 'The update download is no longer held. Quit and reopen Speakeasy, then download the update again.' })
});
const UNVERIFIED_APPLY_REFUSAL = Object.freeze({ status: 'Update not installed', guidance: 'Speakeasy could not verify the downloaded update. Quit and reopen Speakeasy to check it again.' });
const APPLY_FAILURE_DOWNLOAD_KEPT = Object.freeze({ status: 'Install did not start', guidance: 'Speakeasy could not start the update. The download is kept. Select Install to try again. If it keeps failing, quit and reopen Speakeasy, then select Install.' });
const APPLY_FAILURE_DOWNLOAD_REMOVED = Object.freeze({ status: 'Download needed', guidance: 'Speakeasy could not install the downloaded update and removed it. Select Check Now, then download the update again.' });
const APPLY_FAILURE_EVENTS = new Set(['apply-handoff-failed', 'apply-authenticity-failed']);
const TYPED_APPLY_OUTCOMES = new Set(['unconfirmed', 'refused', 'failed']);

export class AppUpdateController {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('AppUpdateController requires a dependencies object');
        }
        const requiredFunctions = [
            'getAutoUpdateState',
            'checkForAppUpdates',
            'downloadAppUpdate',
            'applyAppUpdate',
            'onAutoUpdateStatus',
            'setPreference',
            'openLicenseDocument'
        ];
        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`AppUpdateController requires function dependency: ${fnName}`);
            }
        }
        this.logger = dependencies.logger;
        this.getAutoUpdateState = dependencies.getAutoUpdateState;
        this.checkForAppUpdates = dependencies.checkForAppUpdates;
        this.downloadAppUpdate = dependencies.downloadAppUpdate;
        this.applyAppUpdate = dependencies.applyAppUpdate;
        this.onAutoUpdateStatus = dependencies.onAutoUpdateStatus;
        this.setPreference = dependencies.setPreference;
        this.openLicenseDocument = dependencies.openLicenseDocument;

        this.elementCache = new Map();
        this._handlers = [];
        this._appUpdateState = null;
        this._appUpdateStatusCleanup = null;
        this._preferenceWrites = new Map();
        this._applyRefusal = null;
        this._installRequestVersion = null;
    }

    _getElement(id) {
        if (this.elementCache.has(id)) {
            return this.elementCache.get(id);
        }
        const element = document.getElementById(id);
        if (element) {
            this.elementCache.set(id, element);
        }
        return element;
    }

    _queuePreferenceSave(key, value, element) {
        const previous = this._preferenceWrites.get(key) || Promise.resolve();
        const operation = previous
            .catch(() => {})
            .then(async () => {
                element.disabled = true;
                const persisted = await this.setPreference(key, value);
                if (persisted !== true) {
                    throw new Error(`Preference persistence rejected ${key}`);
                }
                this._showSavedIndicator(element);
                await this._refreshAppUpdateState();
                return true;
            });
        this._preferenceWrites.set(key, operation);
        return operation.finally(() => {
            if (this._preferenceWrites.get(key) === operation) {
                this._preferenceWrites.delete(key);
                element.disabled = false;
            }
        });
    }

    _showSavedIndicator(element) {
        const target = resolveSavedIndicatorTarget(element);
        if (!target) return;
        target.classList.remove('setting-saved');
        void target.offsetWidth;
        target.classList.add('setting-saved');
        setTimeout(() => target.classList.remove('setting-saved'), 1000);
    }

    _formatAppUpdateTime(value) {
        if (!value) {
            return 'Never';
        }
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) {
            return 'Unknown';
        }
        return date.toLocaleString();
    }

    _getAppUpdateStatusText(state) {
        if (!state) {
            return 'Not checked';
        }
        if (!state.configured) {
            return state.lastError || 'Updates are not configured';
        }
        if (state.checkInProgress) {
            return 'Checking';
        }
        if (state.downloadInProgress) {
            return 'Downloading';
        }
        if (state.lastEvent === 'apply-elevation-requested') {
            return 'Installer starting: approve the Windows permission prompt';
        }
        if (state.updateDownloaded) {
            return state.lastEvent === 'apply-requested' && state.downloadedVersion === this._installRequestVersion ? 'Install requested' : 'Ready to install';
        }
        if (state.updateAvailable) {
            return 'Update available';
        }
        if (state.lastEvent === 'update-not-available') {
            return 'Up to date';
        }
        if (state.lastEvent === 'check-failed' || state.lastEvent === 'updater-error' || state.lastError) {
            return 'Update error';
        }
        return 'Ready';
    }

    _renderAppUpdateState(state = this._appUpdateState) {
        const refusal = this._applyRefusal;
        const failure = this._getApplyFailurePresentation(state);
        const notice = refusal || failure;
        const stateError = failure ? null : state?.lastError;
        const currentVersionEl = this._getElement('appUpdateCurrentVersion');
        const latestVersionEl = this._getElement('appUpdateLatestVersion');
        const lastCheckEl = this._getElement('appUpdateLastCheck');
        const statusEl = this._getElement('appUpdateStatus');
        const errorEl = this._getElement('appUpdateError');
        const autoCheckEl = this._getElement('appUpdateAutoCheck');
        const checkBtn = this._getElement('appUpdateCheckBtn');
        const downloadBtn = this._getElement('appUpdateDownloadBtn');
        const installBtn = this._getElement('appUpdateInstallBtn');

        if (currentVersionEl) currentVersionEl.textContent = state?.currentVersion || 'Unknown';
        if (latestVersionEl) latestVersionEl.textContent = state?.latestVersion || 'Unknown';
        if (lastCheckEl) lastCheckEl.textContent = this._formatAppUpdateTime(state?.lastCheckAt);
        if (statusEl) statusEl.textContent = notice && !state?.checkInProgress ? notice.status : this._getAppUpdateStatusText(state);
        if (errorEl) errorEl.textContent = [notice?.guidance, stateError].filter(Boolean).join(' ');
        if (autoCheckEl && typeof state?.autoCheck === 'boolean') autoCheckEl.checked = state.autoCheck;
        if (checkBtn) checkBtn.disabled = Boolean(state?.checkInProgress);
        if (downloadBtn) {
            downloadBtn.disabled = !this._canDownloadUpdate(state);
        }
        if (installBtn) installBtn.disabled = !this._canInstallUpdate(state, refusal);
    }

    _canDownloadUpdate(state) {
        return Boolean(
            state?.configured
            && state.updateAvailable
            && !state.updateDownloaded
            && !state.downloadInProgress
            && !state.lastError
        );
    }

    _canInstallUpdate(state, refusal) {
        return Boolean(!refusal && state?.updateDownloaded && state.configured);
    }

    _getApplyFailurePresentation(state) {
        if (state?.lastEvent === 'apply-windows-signature-failed') {
            return { status: 'Update not installed', guidance: state.lastError };
        }
        if (!APPLY_FAILURE_EVENTS.has(state?.lastEvent)) {
            return null;
        }
        return state.updateDownloaded === true ? APPLY_FAILURE_DOWNLOAD_KEPT : APPLY_FAILURE_DOWNLOAD_REMOVED;
    }

    _showAppUpdateActionError(error) {
        const message = error?.message || String(error);
        this._appUpdateState = {
            ...(this._appUpdateState || {}),
            configured: Boolean(this._appUpdateState?.configured),
            lastError: message,
            lastEvent: 'action-failed'
        };
        this._renderAppUpdateState(this._appUpdateState);
    }

    _acceptAppUpdateState(state) {
        this._appUpdateState = state;
        if (this._applyRefusal && !(state?.updateDownloaded === true && state.downloadedVersion === this._applyRefusal.downloadedVersion)) {
            this._applyRefusal = null;
        }
        this._renderAppUpdateState(state);
    }

    async _refreshAppUpdateState() {
        const state = await this.getAutoUpdateState();
        this._acceptAppUpdateState(state);
        return state;
    }

    async _checkForAppUpdates() {
        const result = await this.checkForAppUpdates();
        await this._refreshAppUpdateState();
        if (result?.success === false) {
            throw new Error(result.error || 'Update check failed');
        }
        return result;
    }

    async _downloadAppUpdate() {
        const result = await this.downloadAppUpdate();
        await this._refreshAppUpdateState();
        if (result?.success === false && result.outcome !== 'deferred-for-servers') {
            throw new Error(result.error || 'Update download failed');
        }
        return result;
    }

    async _installAppUpdate() {
        const offeredVersion = this._appUpdateState?.downloadedVersion;
        this._installRequestVersion = offeredVersion;
        let result = null;
        try {
            result = await this.applyAppUpdate();
        } finally {
            if (result?.success !== true) {
                this._installRequestVersion = null;
            }
        }
        if (result?.outcome === 'refused') {
            this._recordApplyRefusal(result.error, offeredVersion);
        }
        if (result?.outcome === 'failed') {
            this.logger?.client?.debug?.('[AppUpdateController] Update install failed:', result.error);
        }
        await this._refreshAppUpdateState();
        if (result?.success === false && !TYPED_APPLY_OUTCOMES.has(result.outcome)) {
            throw new Error(result.error || 'Update install failed');
        }
        return result;
    }

    _recordApplyRefusal(reason, downloadedVersion) {
        const presentation = Object.hasOwn(APPLY_REFUSAL_PRESENTATIONS, reason)
            ? APPLY_REFUSAL_PRESENTATIONS[reason]
            : UNVERIFIED_APPLY_REFUSAL;
        if (presentation === UNVERIFIED_APPLY_REFUSAL) {
            this.logger?.client?.error?.('[AppUpdateController] Update install refused: the verified update no longer verifies:', reason);
        } else {
            this.logger?.client?.debug?.('[AppUpdateController] Update install refused:', reason);
        }
        this._applyRefusal = Object.freeze({ reason, downloadedVersion, ...presentation });
    }

    loadPrefs(prefs = {}) {
        const autoCheckEl = this._getElement('appUpdateAutoCheck');
        if (autoCheckEl) {
            const rawValue = prefs['features.autoUpdateV2.autoCheck'];
            autoCheckEl.checked = this._parseAutoUpdateAutoCheckPreference(rawValue);
        }
        this._refreshAppUpdateState().catch((error) => {
            this.logger?.client?.warn?.('[AppUpdateController] Failed to load app update state:', error);
        });
    }

    _parseAutoUpdateAutoCheckPreference(rawValue) {
        if (rawValue === undefined) {
            return true;
        }
        if (rawValue === null) {
            return true;
        }
        if (rawValue === '') {
            return true;
        }
        if (rawValue === true) {
            return true;
        }
        return rawValue === 'true';
    }

    _wireLicenseDocumentButton(elementId, documentId) {
        const el = this._getElement(elementId);
        if (!el) return;
        const handler = () => {
            this._openLicenseDocument(documentId).catch((error) => {
                this.logger?.client?.warn?.(`[AppUpdateController] ${elementId} failed:`, error);
                const errorEl = this._getElement('licenseDocumentError');
                if (errorEl) errorEl.textContent = `Speakeasy could not open this file: ${error.message}`;
            });
        };
        el.addEventListener('click', handler);
        this._handlers.push({ el, event: 'click', fn: handler });
    }

    async _openLicenseDocument(documentId) {
        const errorEl = this._getElement('licenseDocumentError');
        if (errorEl) errorEl.textContent = '';
        const result = await this.openLicenseDocument(documentId);
        if (result?.success !== true) {
            throw new Error(result?.error || 'the file did not open');
        }
    }

    setupControls() {
        const autoCheckEl = this._getElement('appUpdateAutoCheck');
        if (autoCheckEl) {
            const handler = () => {
                this._queuePreferenceSave('features.autoUpdateV2.autoCheck', autoCheckEl.checked, autoCheckEl).catch(async (error) => {
                    this.logger?.client?.error?.('[AppUpdateController] Failed to persist automatic update preference:', error);
                    this._showAppUpdateActionError(error);
                    try {
                        await this._refreshAppUpdateState();
                    } catch (refreshError) {
                        this.logger?.client?.warn?.('[AppUpdateController] Failed to restore app update state after preference error:', refreshError);
                    }
                });
            };
            autoCheckEl.addEventListener('change', handler);
            this._handlers.push({ el: autoCheckEl, event: 'change', fn: handler });
        }

        const wireButton = (elementId, fn) => {
            const el = this._getElement(elementId);
            if (!el) return;
            const handler = () => {
                fn().catch((error) => {
                    this.logger?.client?.error?.(`[AppUpdateController] ${elementId} failed:`, error);
                    this._showAppUpdateActionError(error);
                    this._refreshAppUpdateState().catch((refreshError) => {
                        this.logger?.client?.warn?.('[AppUpdateController] Failed to refresh app update state after action error:', refreshError);
                    });
                });
            };
            el.addEventListener('click', handler);
            this._handlers.push({ el, event: 'click', fn: handler });
        };

        wireButton('appUpdateCheckBtn', () => this._checkForAppUpdates());
        wireButton('appUpdateDownloadBtn', () => this._downloadAppUpdate());
        wireButton('appUpdateInstallBtn', () => this._installAppUpdate());
        this._wireLicenseDocumentButton('openLicenseBtn', 'license');
        this._wireLicenseDocumentButton('openThirdPartyNoticesBtn', 'third-party-notices');

        if (!this._appUpdateStatusCleanup) {
            this._appUpdateStatusCleanup = this.onAutoUpdateStatus((payload) => {
                this._acceptAppUpdateState(payload?.state || this._appUpdateState);
            });
        }

        this._refreshAppUpdateState().catch((error) => {
            this.logger?.client?.warn?.('[AppUpdateController] Failed to initialise app update controls:', error);
        });
    }

    destroy() {
        if (typeof this._appUpdateStatusCleanup === 'function') {
            try { this._appUpdateStatusCleanup(); } catch (_) {}
            this._appUpdateStatusCleanup = null;
        }
        for (const { el, event, fn } of this._handlers) {
            try { el.removeEventListener(event, fn); } catch (_) {}
        }
        this._handlers = [];
    }
}

export default AppUpdateController;

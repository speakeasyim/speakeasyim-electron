import { applyRefusalNotice, updateFailureNotice } from '../updater/updateFailureNotice.mjs';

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
            return 'Updates are not configured';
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
            return state.lastEvent === 'apply-requested' ? 'Install requested' : 'Ready to install';
        }
        if (state.updateAvailable) {
            return 'Update available';
        }
        if (state.lastEvent === 'update-not-available') {
            return 'Up to date';
        }
        return 'Ready';
    }

    _renderAppUpdateState(state = this._appUpdateState, actionFailure = null) {
        const refusal = state?.applyRefusal ? applyRefusalNotice(state.applyRefusal) : null;
        const failure = actionFailure ?? (state?.lastError != null ? updateFailureNotice(state.lastEvent, state.lastError) : null);
        const notice = refusal ?? failure;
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
        if (statusEl) {
            statusEl.textContent = notice && !state?.checkInProgress && !state?.downloadInProgress
                ? notice.status : this._getAppUpdateStatusText(state);
        }
        if (errorEl) errorEl.textContent = [refusal?.guidance, failure?.guidance].filter(Boolean).join(' ');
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

    _acceptAppUpdateState(state) {
        this._appUpdateState = state;
        this._renderAppUpdateState(state);
    }

    async _refreshAppUpdateState() {
        const previous = this._appUpdateState;
        const state = await this.getAutoUpdateState();
        if (state?.success === false) throw new Error(state.error);
        if (previous === this._appUpdateState) this._acceptAppUpdateState(state);
        return this._appUpdateState;
    }

    async _runUpdateAction(action, failureEvent) {
        try {
            const result = await action();
            const state = await this._refreshAppUpdateState();
            if (!result?.success && result?.outcome !== 'deferred-for-servers' && result?.outcome !== 'unconfirmed') {
                this.logger?.client?.debug?.('[AppUpdateController] Update action failed:', result?.error);
                if (!state?.lastError && !state?.applyRefusal) {
                    this._renderAppUpdateState(state, updateFailureNotice(failureEvent));
                }
            }
            return result;
        } catch (error) {
            this.logger?.client?.error?.('[AppUpdateController] Update action failed:', error);
            this._renderAppUpdateState(this._appUpdateState, updateFailureNotice(failureEvent));
        }
    }

    _checkForAppUpdates() {
        return this._runUpdateAction(this.checkForAppUpdates, 'check-failed');
    }

    _downloadAppUpdate() {
        return this._runUpdateAction(this.downloadAppUpdate, 'download-failed');
    }

    _installAppUpdate() {
        return this._runUpdateAction(this.applyAppUpdate, 'install-failed');
    }

    loadPrefs(prefs = {}) {
        const autoCheckEl = this._getElement('appUpdateAutoCheck');
        if (autoCheckEl) {
            const rawValue = prefs['features.autoUpdateV2.autoCheck'];
            autoCheckEl.checked = this._parseAutoUpdateAutoCheckPreference(rawValue);
        }
        this._refreshAppUpdateState().catch((error) => {
            this.logger?.client?.warn?.('[AppUpdateController] Failed to load app update state:', error);
            this._renderAppUpdateState(this._appUpdateState, updateFailureNotice('state-unavailable'));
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
                    try {
                        await this._refreshAppUpdateState();
                    } catch (refreshError) {
                        this.logger?.client?.warn?.('[AppUpdateController] Failed to restore app update state after preference error:', refreshError);
                    }
                    this._renderAppUpdateState(this._appUpdateState, updateFailureNotice('preference-failed'));
                });
            };
            autoCheckEl.addEventListener('change', handler);
            this._handlers.push({ el: autoCheckEl, event: 'change', fn: handler });
        }

        const wireButton = (elementId, fn) => {
            const el = this._getElement(elementId);
            if (!el) return;
            el.addEventListener('click', fn);
            this._handlers.push({ el, event: 'click', fn });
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
            this._renderAppUpdateState(this._appUpdateState, updateFailureNotice('state-unavailable'));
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

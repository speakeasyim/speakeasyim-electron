import { mediaRefusalMessage } from '../../shared/mediaOperationRefusalContract.mjs';
import { getCapabilityGateMessage } from '../client-v2/shared/clientCapabilityGates.js';
import { isExpectedPreconditionError } from '../client-v2/shared/preconditionErrorCodes.js';
import { ScreenShareSourcePicker } from './screenShare/ScreenShareSourcePicker.js';
import { ScreenShareEncodingForm } from './screenShare/ScreenShareEncodingForm.js';

function resolveScreenShareButtonDisabled(startInProgress, stopInProgress, hasActiveVoiceSession, isSharing) {
    if (startInProgress || stopInProgress) {
        return true;
    }
    if (isSharing) {
        return false;
    }
    return !hasActiveVoiceSession;
}

function resolveElectronPlatform(electronBridge) {
    if (electronBridge?.platform) {
        return String(electronBridge.platform).toLowerCase();
    }
    const bridgePlatform = electronBridge?.getPlatform?.();
    return bridgePlatform ? String(bridgePlatform).toLowerCase() : '';
}

function isBrowserWebClient(electronBridge) {
    return electronBridge?.isWebClient === true || resolveElectronPlatform(electronBridge) === 'web';
}

/**
 * Orchestrates screen-share modal shell state and share lifecycle.
 * #btn_shareScreen and #share_screen_status are shared with ScreenShareWatcherUXManager.
 */
export class ScreenShareModal {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('ScreenShareModal requires a dependencies object');
        }
        const requiredFunctions = [
            'addGlobalEventListener',
            'removeGlobalEventListener',
            'getActiveVoiceSession',
            'getRealtimeSession',
            'getScreenShareEncodingConfig',
            'getScreenSharePolicy',
            'setScreenSharePolicy',
            'getFeatureFlags',
            'setFeatureFlags',
            'isScreenSharePublishGated',
            'persistStreamQualityPreferencePatch'
        ];
        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`ScreenShareModal requires function dependency: ${fnName}`);
            }
        }
        if (!dependencies.captureProviderLifecycleOwner) {
            throw new Error('ScreenShareModal requires dependency: captureProviderLifecycleOwner');
        }
        for (const methodName of [
            'getLifecycleSnapshot',
            'setScreenShareModal',
            'startBrowserDisplayMediaShare',
            'startShareWithSource',
            'stopCapture'
        ]) {
            if (typeof dependencies.captureProviderLifecycleOwner[methodName] !== 'function') {
                throw new Error(`ScreenShareModal requires CaptureProviderLifecycleOwner.${methodName}()`);
            }
        }
        if (!dependencies.electronBridge || typeof dependencies.electronBridge !== 'object') {
            throw new Error('ScreenShareModal requires dependency: electronBridge');
        }

        this.logger = dependencies.logger;
        this.captureProviderLifecycleOwner = dependencies.captureProviderLifecycleOwner;
        this.electronBridge = dependencies.electronBridge;
        this.addGlobalEventListener = dependencies.addGlobalEventListener;
        this.removeGlobalEventListener = dependencies.removeGlobalEventListener;
        this.getActiveVoiceSession = dependencies.getActiveVoiceSession;
        this.getRealtimeSession = dependencies.getRealtimeSession;
        this.isScreenSharePublishGated = dependencies.isScreenSharePublishGated;

        this.modal = document.getElementById('screenShareModal');
        this.shareButton = document.getElementById('btn_shareScreen');
        this.shareIcon = document.getElementById('share_screen_icon');
        this.shareStatus = document.getElementById('share_screen_status');
        this.closeBtn = null;
        this.tabButtons = null;
        this.tabContents = null;
        this.errorDialog = null;
        this.errorDialogMessage = null;
        this.errorDialogCloseButton = null;
        this.errorDialogActionButton = null;
        this._errorDialogAction = null;

        this.isSharing = false;
        this._stopShareInProgress = false;
        this._startShareInProgress = false;
        this._onActiveVoiceSessionChanged = this._onActiveVoiceSessionChanged.bind(this);
        this._modalUiInitialized = false;
        this._shareButtonClickHandler = null;
        this._closeClickHandler = null;
        this._modalClickHandler = null;
        this._tabClickHandlers = new Map();
        this._documentKeydownHandler = null;
        this._errorDialogCloseHandler = null;
        this._errorDialogActionHandler = null;
        this._operationGeneration = 0;
        this._destroyed = false;

        const getPlatform = () => resolveElectronPlatform(this.electronBridge);
        const isBrowserWeb = () => isBrowserWebClient(this.electronBridge);
        this.sourcePicker = new ScreenShareSourcePicker({
            logger: this.logger,
            electronBridge: this.electronBridge,
            modal: this.modal,
            getPlatform,
            isBrowserWeb,
            onSourceSelected: (sourceItem) => this.handleSourceClick(sourceItem),
            onBrowserPickerClicked: () => this.handleBrowserPickerClick()
        });
        this.encodingForm = new ScreenShareEncodingForm({
            logger: this.logger,
            electronBridge: this.electronBridge,
            persistStreamQualityPreferencePatch: dependencies.persistStreamQualityPreferencePatch,
            addGlobalEventListener: dependencies.addGlobalEventListener,
            removeGlobalEventListener: dependencies.removeGlobalEventListener,
            getScreenShareEncodingConfig: dependencies.getScreenShareEncodingConfig,
            getScreenSharePolicy: dependencies.getScreenSharePolicy,
            setScreenSharePolicy: dependencies.setScreenSharePolicy,
            getFeatureFlags: dependencies.getFeatureFlags,
            setFeatureFlags: dependencies.setFeatureFlags,
            getSelectedAudioProcessIds: () => this.sourcePicker.getSelectedAudioProcessIds(),
            reloadAudioProcesses: (audioMode) => this.sourcePicker.reloadAudioProcesses(audioMode),
            getActiveTab: () => Array.from(this.tabButtons || [])
                .find((button) => button.classList.contains('active'))?.dataset?.tab,
            getPlatform,
            isBrowserWeb,
            setActiveShareWarning: (message) => {
                if (this.shareButton && this.isSharing) {
                    this.shareButton.title = message;
                }
            }
        });

        this._shareButtonClickHandler = () => {
            const actionPromise = this._isScreenShareActive() ? this.stopShare() : this.show();
            Promise.resolve(actionPromise).then(receipt => {
                this.shareButton?.dispatchEvent(new CustomEvent('screen-share-action-settled', { detail: receipt }));
            }).catch((error) => {
                this.logger?.client?.error('[ScreenShareModal] Share button action failed:', error);
            });
        };
        this.shareButton?.addEventListener('click', this._shareButtonClickHandler);

        this.addGlobalEventListener('active-voice-session-changed', this._onActiveVoiceSessionChanged);
        this.updateButtonState(false);
        if (this.modal) {
            this.captureProviderLifecycleOwner.setScreenShareModal(this);
        } else {
            this.logger?.client?.warn('[ScreenShareModal] Modal element not found');
        }
    }

    _hasActiveVoiceSession() {
        const activeVoiceSession = this.getActiveVoiceSession();
        return Boolean(activeVoiceSession?.roomId);
    }

    _getCaptureLifecycleSnapshot() {
        return this.captureProviderLifecycleOwner.getLifecycleSnapshot();
    }

    _isScreenShareActive() {
        return this._getCaptureLifecycleSnapshot().isScreenShareActive === true;
    }

    _getShareButtonTitle(isSharing) {
        if (isSharing) {
            return 'Stop Share';
        }

        if (!this._hasActiveVoiceSession()) {
            return 'Join a voice room to share your screen';
        }

        if (this.isScreenSharePublishGated()) {
            return getCapabilityGateMessage('screen-share-publish-unsupported-web');
        }

        return 'Share Screen';
    }

    _syncShareButtonDisabledState() {
        if (!this.shareButton) {
            return;
        }

        this.shareButton.disabled = resolveScreenShareButtonDisabled(
            this._startShareInProgress,
            this._stopShareInProgress,
            this._hasActiveVoiceSession(),
            this._isScreenShareActive()
        ) || this.isScreenSharePublishGated();
    }

    _logCommandFailure(message, error) {
        const level = isExpectedPreconditionError(error) ? 'debug' : 'error';
        this.logger?.client?.[level]?.(message, error);
    }

    _normalizeScreenShareError(errorOrMessage) {
        if (errorOrMessage instanceof Error && typeof errorOrMessage.message === 'string') {
            return errorOrMessage.message.trim();
        }
        if (typeof errorOrMessage === 'string') {
            return errorOrMessage.trim();
        }
        const message = errorOrMessage?.message;
        if (typeof message === 'string') {
            return message.trim();
        }
        return '';
    }

    _ensureScreenShareErrorDialog() {
        if (this.errorDialog && this.errorDialog.isConnected) {
            return this.errorDialog;
        }

        const dialog = document.createElement('div');
        dialog.id = 'screenShareErrorDialog';
        dialog.className = 'screen-share-error-dialog';
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.setAttribute('aria-labelledby', 'screenShareErrorTitle');
        dialog.setAttribute('data-testid', 'screen-share-error-dialog');
        dialog.style.display = 'none';

        const panel = document.createElement('div');
        panel.className = 'screen-share-error-panel';

        const header = document.createElement('div');
        header.className = 'screen-share-error-header';

        const title = document.createElement('h3');
        title.id = 'screenShareErrorTitle';
        title.textContent = 'Screen Share Failed';

        const closeButton = document.createElement('button');
        closeButton.type = 'button';
        closeButton.className = 'screen-share-error-close';
        closeButton.setAttribute('aria-label', 'Close screen share error');
        closeButton.textContent = 'Close';
        this._errorDialogCloseHandler = () => this.hideScreenShareError();
        closeButton.addEventListener('click', this._errorDialogCloseHandler);

        header.appendChild(title);
        header.appendChild(closeButton);

        const message = document.createElement('p');
        message.className = 'screen-share-error-message';
        message.setAttribute('data-testid', 'screen-share-error-message');

        const actionButton = document.createElement('button');
        actionButton.type = 'button';
        actionButton.className = 'screen-share-error-action';
        actionButton.setAttribute('data-testid', 'screen-share-error-action');
        actionButton.hidden = true;
        this._errorDialogActionHandler = () => this._errorDialogAction?.();
        actionButton.addEventListener('click', this._errorDialogActionHandler);

        panel.appendChild(header);
        panel.appendChild(message);
        panel.appendChild(actionButton);
        dialog.appendChild(panel);
        this._errorDialogBackdropHandler = (event) => {
            if (event.target === dialog) this.hideScreenShareError();
        };
        dialog.addEventListener('click', this._errorDialogBackdropHandler);
        this._errorDialogKeyHandler = (event) => {
            if (event.key === 'Escape') this.hideScreenShareError();
        };
        dialog.addEventListener('keydown', this._errorDialogKeyHandler);
        document.body.appendChild(dialog);

        this.errorDialog = dialog;
        this.errorDialogMessage = message;
        this.errorDialogCloseButton = closeButton;
        this.errorDialogActionButton = actionButton;
        return dialog;
    }

    showScreenShareError(errorOrMessage, title = 'Screen Share Failed', action = null) {
        if (this._destroyed) {
            this.logger?.client?.debug?.('[ScreenShareModal] Suppressing screen-share error dialog after teardown');
            return;
        }
        if (action !== null && (
            typeof action !== 'object' ||
            Reflect.ownKeys(action).length !== 2 ||
            !Object.hasOwn(action, 'label') ||
            !Object.hasOwn(action, 'onSelect') ||
            typeof action.label !== 'string' ||
            typeof action.onSelect !== 'function'
        )) {
            throw new TypeError('Screen share error action must be null or { label, onSelect }');
        }
        const message = this._normalizeScreenShareError(errorOrMessage);
        const displayMessage = message || 'Screen share failed to start.';
        const dialog = this._ensureScreenShareErrorDialog();
        dialog.querySelector('#screenShareErrorTitle').textContent = title;

        if (this.errorDialogMessage) {
            this.errorDialogMessage.textContent = displayMessage;
        }
        dialog.style.display = 'flex';
        this._errorDialogAction = action ? () => {
            this.hideScreenShareError();
            Promise.resolve(action.onSelect()).catch(error => this._logCommandFailure('[ScreenShareModal] Screen share error action failed:', error));
        } : null;
        this.errorDialogActionButton.hidden = action === null;
        this.errorDialogActionButton.textContent = action ? action.label : '';
        if (action) this.errorDialogActionButton.focus();
        else this.errorDialogCloseButton?.focus?.();
    }

    hideScreenShareError() {
        this._errorDialogAction = null;
        if (this.errorDialog) {
            this.errorDialog.style.display = 'none';
        }
    }

    _onActiveVoiceSessionChanged() {
        if (!this._hasActiveVoiceSession() && this.modal?.style?.display === 'flex') {
            this.hide();
        }

        this.updateButtonState(this._isScreenShareActive());
    }


    _ensureModalUiInitialized() {
        if (this._modalUiInitialized || !this.modal) {
            return;
        }
        this.closeBtn = document.getElementById('btn_closeScreenShareModal');
        this.tabButtons = this.modal.querySelectorAll('.screenshare-tab-btn');
        this.tabContents = this.modal.querySelectorAll('.screenshare-tab-content');
        this.sourcePicker.initDom();
        this.encodingForm.initDom();
        this.sourcePicker.bindEvents();
        this.encodingForm.bindEvents();
        this.bindEvents();
        this._modalUiInitialized = true;
    }

    bindEvents() {
        this._closeClickHandler = () => this.hide();
        this.closeBtn?.addEventListener('click', this._closeClickHandler);
        this._modalClickHandler = (event) => {
            if (event.target === this.modal) {
                this.hide();
            }
        };
        this.modal.addEventListener('click', this._modalClickHandler);
        this.tabButtons?.forEach((button) => {
            const handler = () => this.switchTab(button.dataset.tab);
            this._tabClickHandlers.set(button, handler);
            button.addEventListener('click', handler);
        });
        this._documentKeydownHandler = (event) => {
            if (event.key === 'Escape' && this.modal.style.display === 'flex') {
                this.hide();
            }
        };
        document.addEventListener('keydown', this._documentKeydownHandler);
    }

    _captureSessionIdentity() {
        const session = this.getRealtimeSession().getLifecycleSnapshot().session;
        return session ? Object.freeze({
            requestOwner: session.requestOwner,
            roomId: session.roomId,
            connectionGeneration: session.connectionGeneration
        }) : null;
    }

    async show() {
        if (this.isSharing) return this.stopShare();
        const operationId = crypto.randomUUID();
        const sessionIdentity = this._captureSessionIdentity();
        const voice = this.getRealtimeSession().getLifecycleSnapshot();
        if (!sessionIdentity || voice.phase !== 'active' || !voice.readiness.membershipActive) {
            this.updateButtonState(this.isSharing);
            return Object.freeze({
                status: 'refused', operationId,
                reason: sessionIdentity ? 'voice-not-active' : 'voice-unavailable',
                expectedSessionIdentity: sessionIdentity, currentSessionIdentity: sessionIdentity
            });
        }
        this._ensureModalUiInitialized();
        if (!this.modal) throw new Error('Screen share modal is unavailable');
        this.modal.style.display = 'flex';
        this.switchTab('windows');
        const preferencesPromise = this.encodingForm.ensureLoaded();
        const refreshPromise = isBrowserWebClient(this.electronBridge)
            ? Promise.resolve(this.sourcePicker.renderBrowserPickerAction())
            : this.sourcePicker.refreshSources({ types: ['window'] });
        await preferencesPromise;
        this.encodingForm.collectEncoderSettings();
        await refreshPromise;
        const currentSessionIdentity = this._captureSessionIdentity();
        const currentVoice = this.getRealtimeSession().getLifecycleSnapshot();
        if (currentSessionIdentity?.requestOwner !== sessionIdentity.requestOwner
            || currentSessionIdentity?.connectionGeneration !== sessionIdentity.connectionGeneration || currentSessionIdentity?.roomId !== sessionIdentity.roomId
            || currentVoice.phase !== 'active' || !currentVoice.readiness.membershipActive) {
            this.hide();
            return Object.freeze({
                status: 'refused', operationId, reason: 'voice-changed',
                expectedSessionIdentity: sessionIdentity, currentSessionIdentity
            });
        }
        return Object.freeze({ status: 'opened', sessionIdentity });
    }

    hide() {
        this.modal.style.display = 'none';
    }

    switchTab(tabName) {
        const effectiveTabName = isBrowserWebClient(this.electronBridge) && tabName === 'monitors'
            ? 'windows'
            : tabName;
        this.tabButtons?.forEach((button) => {
            button.classList.toggle('active', button.dataset.tab === effectiveTabName);
        });
        this.tabContents?.forEach((content) => {
            const contentTabName = content.id.replace('Tab', '');
            content.classList.toggle('active', contentTabName === effectiveTabName);
        });
        this.sourcePicker.applyTabState(effectiveTabName, {
            audioMode: this.encodingForm.getAudioMode()
        });
    }

    async handleSourceClick(sourceItem) {
        const generation = this._operationGeneration;
        const expectedSessionIdentity = this._captureSessionIdentity();
        try {
            // The rendered dataset identifies which row was clicked; every
            // capture-authoritative field comes from the picker's fresh
            // enumeration, because OS source ids and handles are reusable.
            const selection = await this.sourcePicker.resolveSelection(sourceItem.dataset.id);
            if (this._destroyed || generation !== this._operationGeneration) {
                this.logger?.client?.debug?.('[ScreenShareModal] Dropping source selection resolved after teardown');
                return;
            }
            if (!selection) {
                this.logger?.client?.debug?.('[ScreenShareModal] Clicked source is no longer enumerated');
                this.showScreenShareError('That window or screen is no longer available. Select Refresh and try again.');
                return;
            }
            if (resolveElectronPlatform(this.electronBridge) === 'win32' && selection.handle === null) {
                this.logger?.client?.debug?.('[ScreenShareModal] Windows source has no native handle');
                this.showScreenShareError('Unable to share this source - no native handle available. Select Refresh and try again.');
                return;
            }

            const encoderSettings = this.encodingForm.collectEncoderSettings(
                selection.videoSettings,
                selection.type,
                { requireLinuxProcessSelection: true }
            );
            this.hide();
            return await this.startShare(
                selection.type,
                selection.handle,
                selection.name,
                encoderSettings,
                selection.sourceId,
                selection.metadata,
                { expectedSessionIdentity }
            );
        } catch (err) {
            this._logCommandFailure('[ScreenShareModal] Error starting share:', err);
            this.showScreenShareError(err);
        }
    }

    async handleBrowserPickerClick() {
        try {
            const encoderSettings = this.encodingForm.collectEncoderSettings(null, 'monitor');
            this.hide();
            return await this.startBrowserPickerShare(encoderSettings);
        } catch (err) {
            this._logCommandFailure('[ScreenShareModal] Error starting browser screen share:', err);
            this.showScreenShareError(err);
        }
    }

    async startBrowserPickerShare(encoderSettings, options = {}) {
        const expectedSessionIdentity = options.expectedSessionIdentity === undefined
            ? this._captureSessionIdentity() : options.expectedSessionIdentity;
        this._startShareInProgress = true;
        this._syncShareButtonDisabledState();
        const generation = this._operationGeneration;
        try {
            const receipt = await this.captureProviderLifecycleOwner.startBrowserDisplayMediaShare(
                encoderSettings,
                { expectedSessionIdentity, prepare: () => this.encodingForm.persistEncodingPreferences(encoderSettings) }
            );
            if (receipt.refusal && !this._destroyed && generation === this._operationGeneration) {
                this.logger?.client?.debug('[ScreenShareModal] Screen share refused', receipt.refusal);
                this.showScreenShareError(mediaRefusalMessage(receipt.refusal), 'Screen Share Unavailable');
            }
            if (receipt.status === 'started' && !this._destroyed && generation === this._operationGeneration) {
                this.isSharing = true;
                this.updateButtonState(true);
            }
            return receipt;
        } finally {
            this._startShareInProgress = false;
            if (!this._destroyed && generation === this._operationGeneration) this._syncShareButtonDisabledState();
        }
    }

    /**
     * Start screen sharing with the selected source
     */
    async startShare(type, handle, name, encoderSettings, sourceId = null, sourceMetadata = null, options = {}) {
        const expectedSessionIdentity = options.expectedSessionIdentity === undefined
            ? this._captureSessionIdentity() : options.expectedSessionIdentity;
        this._startShareInProgress = true;
        this._syncShareButtonDisabledState();
        const generation = this._operationGeneration;
        try {
            const receipt = await this.captureProviderLifecycleOwner.startShareWithSource(
                type, handle, name, encoderSettings, sourceId, sourceMetadata,
                { expectedSessionIdentity, prepare: () => this.encodingForm.persistEncodingPreferences(encoderSettings) }
            );
            if (receipt.sourceInvalid && !this._destroyed && generation === this._operationGeneration) {
                this.logger?.client?.debug('[ScreenShareModal] Screen share source is invalid', receipt.sourceInvalid);
                this.showScreenShareError(`The selected source is unavailable (${receipt.sourceInvalid.width}×${receipt.sourceInvalid.height}). Restore the window and start sharing again.`, 'Screen Share Unavailable');
            }
            if (receipt.refusal && !this._destroyed && generation === this._operationGeneration) {
                this.logger?.client?.debug('[ScreenShareModal] Screen share refused', receipt.refusal);
                this.showScreenShareError(mediaRefusalMessage(receipt.refusal), 'Screen Share Unavailable');
            }
            if (receipt.status === 'started' && !this._destroyed && generation === this._operationGeneration) {
                this.isSharing = true;
                this.updateButtonState(true);
            }
            return receipt;
        } finally {
            this._startShareInProgress = false;
            if (!this._destroyed && generation === this._operationGeneration) this._syncShareButtonDisabledState();
        }
    }

    /**
     * Stop the current screen share
     */
    async stopShare() {
        this._operationGeneration += 1;
        this._stopShareInProgress = true;
        this._syncShareButtonDisabledState();
        const generation = this._operationGeneration;
        try {
            const receipt = await this.captureProviderLifecycleOwner.stopCapture();
            if (!this._destroyed && generation === this._operationGeneration && receipt.status !== 'superseded') {
                this.isSharing = false;
                this.updateButtonState(false);
            }
            return receipt;
        } catch (error) {
            this._logCommandFailure('[ScreenShareModal] Error stopping share:', error);
            this.showScreenShareError(error);
            throw error;
        } finally {
            this._stopShareInProgress = false;
            if (!this._destroyed && generation === this._operationGeneration) this._syncShareButtonDisabledState();
        }
    }

    /**
     * Update the share button state (Share/Stop)
     */
    updateButtonState(isSharing) {
        this.isSharing = isSharing;

        if (this.shareIcon) {
            const monitorPath = 'M4 2H20V4H22V18H20V20H4V18H2V4H4V2ZM5 5V17H19V5ZM11 6H13V7H14V8H15V9H16V10H14V15H10V10H8V9H9V8H10V7H11V6Z';
            const stopPath = 'M8 7H16V8H17V16H16V17H8V16H7V8H8V7Z';
            const pathEl = this.shareIcon.querySelector('path');
            if (pathEl) pathEl.setAttribute('d', isSharing ? stopPath : monitorPath);
        }

        if (this.shareStatus) {
            this.shareStatus.textContent = isSharing ? 'Stop' : 'Share';
        }

        if (this.shareButton) {
            this.shareButton.title = this._getShareButtonTitle(isSharing);
            this.shareButton.classList.toggle('sharing', isSharing);
        }

        this._syncShareButtonDisabledState();
    }


    onShareStopped() {
        this.isSharing = false;
        this.updateButtonState(false);
    }

    /**
     * Called externally when share starts (e.g., from CaptureProviderLifecycleOwner).
     */
    onShareStarted() {
        this.isSharing = true;
        this.updateButtonState(true);
    }


    showPolicyWarning(message) {
        this.encodingForm.showPolicyWarning(message);
    }
    destroy() {
        if (this._destroyed) {
            return;
        }
        this._destroyed = true;
        this._operationGeneration += 1;
        this.shareButton?.removeEventListener('click', this._shareButtonClickHandler);
        this.removeGlobalEventListener('active-voice-session-changed', this._onActiveVoiceSessionChanged);
        this.closeBtn?.removeEventListener('click', this._closeClickHandler);
        this.modal?.removeEventListener('click', this._modalClickHandler);
        for (const [button, handler] of this._tabClickHandlers.entries()) {
            button.removeEventListener('click', handler);
        }
        this._tabClickHandlers.clear();
        if (this._documentKeydownHandler) {
            document.removeEventListener('keydown', this._documentKeydownHandler);
        }
        if (this.errorDialogCloseButton && this._errorDialogCloseHandler) {
            this.errorDialogCloseButton.removeEventListener('click', this._errorDialogCloseHandler);
        }
        if (this.errorDialogActionButton && this._errorDialogActionHandler) {
            this.errorDialogActionButton.removeEventListener('click', this._errorDialogActionHandler);
        }
        this.sourcePicker.destroy();
        this.encodingForm.destroy();
        this.captureProviderLifecycleOwner.setScreenShareModal(null);
        this.errorDialog?.remove();
        this.errorDialog = null;
        this.errorDialogMessage = null;
        this.errorDialogCloseButton = null;
        this.errorDialogActionButton = null;
        this._errorDialogAction = null;
    }

}

export default ScreenShareModal;

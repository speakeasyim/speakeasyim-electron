import { createOwnerScope } from '../../client-v2/shared/createOwnerScope.js';
import { reportOwnerFailure } from '../voiceOwnerResults.js';
import {
    STREAM_QUALITY_PREFERENCE_KEY,
    normalizeStreamQualityPreferences
} from '../../client-v2/shared/streamQualityPreferences.js';
import { isExpectedPreconditionError } from '../../client-v2/shared/preconditionErrorCodes.js';

function isExpectedWebcamPresentationError(error) {
    return isExpectedPreconditionError(error);
}

export class WebcamControlManager {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('WebcamControlManager requires a dependencies object');
        }
        const requiredFunctions = [
            'addGlobalEventListener',
            'removeGlobalEventListener',
            'getActiveVoiceSession',
            'showModalAlert',
            'persistStreamQualityPreferencePatch'
        ];
        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`WebcamControlManager requires function dependency: ${fnName}`);
            }
        }
        if (!dependencies.electron || typeof dependencies.electron !== 'object') {
            throw new Error('WebcamControlManager requires dependency: electron');
        }

        this.logger = dependencies.logger;
        this.electron = dependencies.electron;
        this.elements = dependencies.elements || {};
        this.addGlobalEventListener = dependencies.addGlobalEventListener;
        this.removeGlobalEventListener = dependencies.removeGlobalEventListener;
        this.getActiveVoiceSession = dependencies.getActiveVoiceSession;
        this.showModalAlert = dependencies.showModalAlert;
        this.persistStreamQualityPreferencePatch = dependencies.persistStreamQualityPreferencePatch;

        this._streamQualityPreferences = normalizeStreamQualityPreferences(null);
        this._initialized = false;
        this._initializationPromise = null;
        this._destroyPromise = null;
        this._refreshDevicesPromise = null;
        this._transitionTail = Promise.resolve();
        this._lateDisposals = [];
        this._owner = createOwnerScope({ name: 'webcam-controls', onLateDisposal: event => {
            this._lateDisposals.push(event);
            if (event.failure) reportOwnerFailure(this.logger, event.failure);
        } });
        this._eventsBound = false;
        this._destroyed = false;
        this._cameraDeviceCount = 0;
        this._lastCameraDevices = [];
        this._toggleHandler = (event) => {
            event?.preventDefault?.();
            this._handleToggleClick().catch((error) => this._handleControlError('toggle webcam', error));
        };
        this._deviceChangeHandler = () => {
            this._handleDeviceSelectChange().catch((error) => this._handleControlError('change webcam device', error));
        };
        this._qualityChangeHandler = () => {
            this._handleQualitySelectChange().catch((error) => this._handleControlError('change webcam quality', error));
        };
        this._activeVoiceSessionChangedHandler = this._handleActiveVoiceSessionChanged.bind(this);
        this._mediaDeviceChangeHandler = this._handleMediaDeviceChange.bind(this);
        this._settingsPanelOpenedHandler = this._handleSettingsPanelOpened.bind(this);
    }

    _bindEvents() {
        if (this._eventsBound) {
            return;
        }
        this._eventsBound = true;
        this.elements.toggleButton?.addEventListener?.('click', this._toggleHandler);
        this.elements.deviceSelect?.addEventListener?.('change', this._deviceChangeHandler);
        this.elements.qualitySelect?.addEventListener?.('change', this._qualityChangeHandler);
        this.addGlobalEventListener('active-voice-session-changed', this._activeVoiceSessionChangedHandler);
        this.addGlobalEventListener('settings-panel-opened', this._settingsPanelOpenedHandler);
        navigator.mediaDevices?.addEventListener?.('devicechange', this._mediaDeviceChangeHandler);
    }

    _unbindEvents() {
        if (!this._eventsBound) {
            return;
        }
        this._eventsBound = false;
        this.elements.toggleButton?.removeEventListener?.('click', this._toggleHandler);
        this.elements.deviceSelect?.removeEventListener?.('change', this._deviceChangeHandler);
        this.elements.qualitySelect?.removeEventListener?.('change', this._qualityChangeHandler);
        this.removeGlobalEventListener('active-voice-session-changed', this._activeVoiceSessionChangedHandler);
        this.removeGlobalEventListener('settings-panel-opened', this._settingsPanelOpenedHandler);
        navigator.mediaDevices?.removeEventListener?.('devicechange', this._mediaDeviceChangeHandler);
    }

    async initialize() {
        if (this._destroyed) {
            throw new Error('[WebcamControlManager] Cannot initialize a destroyed manager');
        }
        if (this._initialized) {
            return;
        }
        if (this._initializationPromise) {
            return this._initializationPromise;
        }

        const scope = this._owner.scope;
        const initialization = scope.run('webcam-initialization', async scope => {
            this._bindEvents();
            this._syncControls(scope);
            await this._loadPreferences(scope);
            await this.refreshDevices(scope);
            scope.commit('webcam-initialized', () => {
                this._syncControls(scope);
                this._initialized = true;
            });
        }).catch((error) => {
            if (!scope.isCancellation(error)) reportOwnerFailure(this.logger, { owner: 'webcam-controls', stage: 'initialization', error });
            throw error;
        });
        this._initializationPromise = initialization;
        return initialization;
    }

    _serializeTransition(operation) {
        if (this._destroyed || (!this._initialized && !this._initializationPromise)) {
            return Promise.reject(new Error('[WebcamControlManager] manager is not active'));
        }
        const previous = this._transitionTail;
        const transition = this._owner.scope.run('webcam-transition', async scope => {
            await scope.run('webcam-transition-queue', () => previous);
            if (!this._initialized) await scope.run('webcam-initialization', () => this.initialize());
            return await scope.run('webcam-transition-body', operation);
        });
        this._transitionTail = transition.then(() => undefined, () => undefined);
        return transition;
    }

    async _loadPreferences(scope) {
        if (typeof this.electron.getAllPreferences !== 'function') {
            throw new Error('WebcamControlManager requires electron.getAllPreferences');
        }
        const preferences = await scope.wait('webcam-preferences', () => this.electron.getAllPreferences());
        scope.commit('webcam-preferences-loaded', () => {
            this._streamQualityPreferences = normalizeStreamQualityPreferences(
                preferences?.[STREAM_QUALITY_PREFERENCE_KEY]
            );
        });
        this._applyPreferencesToControls(scope);
    }

    async _persistWebcamPreferences(patch, scope) {
        const committed = await scope.run('webcam-preference-patch', () => this.persistStreamQualityPreferencePatch({
            webcam: patch
        }));
        scope.commit('webcam-preferences-publication', () => { this._streamQualityPreferences = committed; });
        return committed;
    }

    _applyPreferencesToControls(scope = this._owner.scope) {
        scope.commit('webcam-current', () => {});
        const webcam = this._streamQualityPreferences.webcam;
        if (this.elements.qualitySelect) {
            this.elements.qualitySelect.value = webcam.resolution;
        }
        if (this.elements.deviceSelect && webcam.deviceId) {
            this.elements.deviceSelect.value = webcam.deviceId;
        }
    }

    async refreshDevices(scope = this._owner.scope) {
        scope.commit('webcam-current', () => {});
        if (this._refreshDevicesPromise) {
            const cameras = await scope.run('webcam-inventory-coalesced', () => this._refreshDevicesPromise);
            scope.commit('webcam-current', () => {});
            return cameras;
        }

        const refresh = scope.run('webcam-inventory', current => this._refreshDevices(current));
        this._refreshDevicesPromise = refresh;
        try {
            return await scope.run('webcam-inventory-result', () => refresh);
        } finally {
            try {
                scope.commit('webcam-inventory-settled', () => {
                    if (this._refreshDevicesPromise === refresh) this._refreshDevicesPromise = null;
                });
            } catch (error) {
                if (!scope.isCancellation(error)) throw error;
            }
        }
    }

    async _refreshDevices(scope) {
        const select = this.elements.deviceSelect;
        if (!select) {
            scope.commit('webcam-current', () => {});
            return [];
        }

        const devices = await scope.wait('webcam-enumeration', () => navigator.mediaDevices.enumerateDevices(), () => {});
        scope.commit('webcam-current', () => {});
        return scope.commit('webcam-inventory-publication', () => {
            const cameras = devices.filter((device) => device.kind === 'videoinput');
            const previousValue = this._streamQualityPreferences.webcam.deviceId || select.value;
            const fragment = document.createDocumentFragment();

            for (const [index, device] of cameras.entries()) {
                const option = document.createElement('option');
                option.value = device.deviceId;
                option.textContent = device.label || `Camera ${index + 1}`;
                fragment.appendChild(option);
            }
            if (cameras.length === 0) {
                const option = document.createElement('option');
                option.value = '';
                option.textContent = 'No cameras found';
                fragment.appendChild(option);
            }

            this._cameraDeviceCount = cameras.length;
            this._lastCameraDevices = cameras.map((device) => ({
                deviceId: device.deviceId,
                groupId: device.groupId,
                kind: device.kind,
                label: device.label
            }));
            select.replaceChildren(fragment);
            if (previousValue && cameras.some((device) => device.deviceId === previousValue)) {
                select.value = previousValue;
            } else if (cameras[0]) {
                select.value = cameras[0].deviceId;
            } else {
                select.value = '';
            }

            return cameras;
        });
    }

    getDeviceSelectSnapshot() {
        const select = this.elements.deviceSelect || null;
        const options = select
            ? Array.from(select.options || []).map((option) => ({
                value: String(option.value || ''),
                label: String(option.textContent || '')
            }))
            : [];
        return {
            source: 'WebcamControlManager.getDeviceSelectSnapshot',
            cameraDeviceCount: this._cameraDeviceCount,
            selectedDeviceId: select ? String(select.value || '') : '',
            disabled: select ? select.disabled === true : true,
            options,
            lastCameraDevices: this._lastCameraDevices.map((device) => ({ ...device }))
        };
    }

    _getActiveSession() {
        return this.getActiveVoiceSession() || null;
    }

    _hasActiveSession(activeVoiceSession = this._getActiveSession()) {
        return Boolean(activeVoiceSession?.roomId && activeVoiceSession.hiddenRoom !== true);
    }

    _isWebcamEnabled(activeVoiceSession = this._getActiveSession()) {
        if (!this._hasActiveSession(activeVoiceSession)) {
            return false;
        }
        if (!activeVoiceSession?.getWebcamState) {
            return Boolean(activeVoiceSession?.webcamProducer);
        }
        return activeVoiceSession.getWebcamState().enabled === true;
    }

    _hasSendTransport(activeVoiceSession = this._getActiveSession()) {
        const sendTransport = activeVoiceSession?.transportManager?.sendTransport;
        return Boolean(sendTransport && sendTransport.closed !== true && sendTransport.connectionState !== 'closed');
    }

    _canToggleWebcam(activeVoiceSession = this._getActiveSession()) {
        if (!this._hasActiveSession(activeVoiceSession)) {
            return false;
        }
        if (this._isWebcamEnabled(activeVoiceSession)) {
            return true;
        }
        return this._hasSendTransport(activeVoiceSession);
    }

    _classifyWebcamStartFailure(error) {
        const name = String(error?.name || '').trim();
        const message = String(error?.message || error || '').trim();  
        const combined = `${name} ${message}`.toLowerCase();
        const cause = name ? `${name}: ${message || 'No error message'}` : (message || 'Unknown error');

        if (name === 'NotAllowedError' || name === 'SecurityError' || combined.includes('permission denied')) {
            return {
                title: 'Camera blocked',
                message: 'Speakeasy could not start your camera because camera permission was denied. Allow camera access in your system or browser permissions, then try again.'
            };
        }
        if (
            name === 'NotFoundError'
            || name === 'DevicesNotFoundError'
            || combined.includes('no camera')
            || combined.includes('no video input')
            || combined.includes('webcam device not found')
            || combined.includes('getusermedia returned no video track')
        ) {
            return {
                title: 'No camera found',
                message: 'Speakeasy could not find the selected camera. Connect a camera or choose another camera in Preferences, then try again.'
            };
        }
        if (
            name === 'NotReadableError'
            || name === 'TrackStartError'
            || combined.includes('device in use')
            || combined.includes('could not start video source')
            || combined.includes('busy')
        ) {
            return {
                title: 'Camera is in use',
                message: 'Speakeasy could not open the selected camera because another app or process is using it. Close the other app or choose a different camera, then try again.'
            };
        }
        if (
            name === 'OverconstrainedError'
            || name === 'ConstraintNotSatisfiedError'
            || combined.includes('unsupported webcam resolution')
        ) {
            return {
                title: 'Camera settings unsupported',
                message: 'Speakeasy could not start the selected camera with the requested quality settings. Choose a lower camera quality in Preferences, then try again.'
            };
        }
        if (name === 'NotSupportedError' || combined.includes('getusermedia is not a function')) {
            return {
                title: 'Camera unavailable',
                message: 'Speakeasy could not access camera capture in this runtime. Check that camera capture is available and try again.'
            };
        }

        return {
            title: 'Camera failed to start',
            message: `Speakeasy could not start your camera. Check that the selected camera is connected and available, then try again. Error: ${cause}`
        };
    }

    _webcamRefusalFailure(outcome) {
        if (outcome.disposition !== 'refused' || outcome.reason !== 'camera-device-unavailable') return null;
        return Object.freeze({ name: outcome.value.errorName });
    }

    _showWebcamStartFailureModal(error) {
        const failure = this._classifyWebcamStartFailure(error);
        try {
            this.showModalAlert(failure.message, {
                title: failure.title,
                kind: 'webcam-error',
                acceptLabel: 'OK'
            });
        } catch (modalError) {
            this.logger?.client?.error?.('[WebcamControlManager] Failed to show webcam start failure modal:', modalError);
        }
    }

    _handleControlError(action, error) {
        if (this._owner.scope.isCancellation(error)) return;
        if (this._owner.scope.retired) {
            reportOwnerFailure(this.logger, { owner: 'webcam-controls', stage: action, error });
            return;
        }
        this._syncControls();
        if (isExpectedWebcamPresentationError(error)) {
            this.logger?.client?.debug?.(`[WebcamControlManager] Ignored ${action}; expected voice session lifecycle fencing`, error);
            return;
        }
        this.logger?.client?.error?.(`[WebcamControlManager] Failed to ${action}:`, error);
    }

    _syncControls(scope = this._owner.scope) {
        if (scope.retired) {
            return;
        }
        const activeVoiceSession = this._getActiveSession();
        const hasActiveSession = this._hasActiveSession(activeVoiceSession);
        const webcamEnabled = this._isWebcamEnabled(activeVoiceSession);

        if (this.elements.toggleButton) {
            this.elements.toggleButton.disabled = !hasActiveSession;
            this.elements.toggleButton.classList.toggle('sharing', webcamEnabled);
            this.elements.toggleButton.title = hasActiveSession
                ? (webcamEnabled ? 'Turn camera off' : 'Turn camera on')
                : (activeVoiceSession?.hiddenRoom === true ? 'Camera is not available in calls' : 'Join a voice room to turn camera on');
            const iconPath = this.elements.toggleButton.querySelector?.('svg path');
            if (iconPath) {
                const cameraPath = 'M16 9H18V7H20V5H22V19H20V17H18V15H16V19H2V5H16V9ZM4 17H14V7H4V17Z';
                const stopPath = 'M8 7H16V8H17V16H16V17H8V16H7V8H8V7Z';
                iconPath.setAttribute('d', webcamEnabled ? stopPath : cameraPath);
            }
        }
        if (this.elements.status) {
            this.elements.status.textContent = webcamEnabled ? 'Stop' : 'Camera';
        }
        if (this.elements.deviceSelect) {
            this.elements.deviceSelect.disabled = this._cameraDeviceCount === 0;
        }
        if (this.elements.qualitySelect) {
            this.elements.qualitySelect.disabled = false;
        }
    }

    _readSelectedWebcamConfiguration() {
        const selectedDeviceId = this.elements.deviceSelect?.value;
        const deviceId = selectedDeviceId || this._streamQualityPreferences.webcam.deviceId;
        return {
            deviceId: deviceId || '',
            resolution: this.elements.qualitySelect?.value || this._streamQualityPreferences.webcam.resolution
        };
    }

    async _applySelectedWebcamState(
        activeVoiceSession,
        scope,
        configuration = this._readSelectedWebcamConfiguration()
    ) {
        if (!configuration.deviceId) {
            throw new Error('No camera devices found');
        }
        if (typeof activeVoiceSession?.setWebcamConfiguration !== 'function') {
            throw new Error('Active voice session requires setWebcamConfiguration()');
        }
        const result = await scope.run('webcam-configuration', () => activeVoiceSession.setWebcamConfiguration(configuration));
        scope.commit('webcam-current', () => {});
        if (result.disposition === 'failed') throw result.failure;
        return result;
    }

    _handleToggleClick() {
        return this._serializeTransition(async (scope) => {
            const activeVoiceSession = this._getActiveSession();
            if (!activeVoiceSession) {
                this._syncControls(scope);
                return;
            }
            if (!this._canToggleWebcam(activeVoiceSession)) {
                this._syncControls(scope);
                return;
            }

            let result;
            if (this._isWebcamEnabled(activeVoiceSession)) {
                result = await scope.run('webcam-disable', () => activeVoiceSession.disableWebcam());
                scope.commit('webcam-current', () => {});
            } else {
                try {
                    const configuration = this._readSelectedWebcamConfiguration();
                    const configured = await this._applySelectedWebcamState(activeVoiceSession, scope, configuration);
                    if (configured.disposition !== 'applied') {
                        const failure = this._webcamRefusalFailure(configured);
                        if (failure) scope.commit('webcam-start-failure', () => this._showWebcamStartFailureModal(failure));
                        this._syncControls(scope);
                        return configured;
                    }
                    if (
                        this._getActiveSession() !== activeVoiceSession
                        || !this._hasActiveSession(activeVoiceSession)
                        || !this._hasSendTransport(activeVoiceSession)
                    ) {
                        this._syncControls(scope);
                        return;
                    }
                    result = await scope.run('webcam-enable', () => activeVoiceSession.enableWebcam());
                    scope.commit('webcam-current', () => {});
                    if (result.disposition === 'failed') throw result.failure;
                    const enableFailure = this._webcamRefusalFailure(result);
                    if (enableFailure) scope.commit('webcam-start-failure', () => this._showWebcamStartFailureModal(enableFailure));
                } catch (error) {
                    if (scope.isCancellation(error) || scope.retired) throw error;
                    if (!isExpectedWebcamPresentationError(error)) {
                        scope.commit('webcam-start-failure', () => this._showWebcamStartFailureModal(error));
                    }
                    throw error;
                }
            }

            this._syncControls(scope);
            return result;
        });
    }

    _handleDeviceSelectChange() {
        return this._serializeTransition((scope) => {
            return this._handleSelectedConfigurationChange(scope, 'deviceId');
        });
    }

    _handleQualitySelectChange() {
        return this._serializeTransition((scope) => {
            return this._handleSelectedConfigurationChange(scope, 'resolution');
        });
    }

    async _handleSelectedConfigurationChange(scope, field) {
        const configuration = this._readSelectedWebcamConfiguration();
        const activeVoiceSession = this._getActiveSession();
        let result;
        if (
            activeVoiceSession
            && this._hasActiveSession(activeVoiceSession)
            && configuration.deviceId
        ) {
            result = await this._applySelectedWebcamState(activeVoiceSession, scope, configuration);
            if (result.disposition !== 'applied') {
                scope.commit('webcam-selection-revert', () => this._revertSelectedConfiguration(activeVoiceSession));
                const failure = this._webcamRefusalFailure(result);
                if (failure) scope.commit('webcam-start-failure', () => this._showWebcamStartFailureModal(failure));
                this._syncControls(scope);
                return result;
            }
        }
        await this._persistWebcamPreferences({ [field]: configuration[field] }, scope);
        this._syncControls(scope);
        return result;
    }

    _revertSelectedConfiguration(activeVoiceSession) {
        if (!this._isWebcamEnabled(activeVoiceSession)) {
            this._applyPreferencesToControls();
            return;
        }
        const webcam = activeVoiceSession.getWebcamState();
        if (this.elements.deviceSelect) this.elements.deviceSelect.value = webcam.deviceId;
        if (this.elements.qualitySelect) this.elements.qualitySelect.value = webcam.resolution;
    }

    _observeControlRefresh(stage, refresh) {
        if (this._owner.scope.retired) return;
        this._owner.scope.run(stage, async scope => {
            await scope.run('webcam-initialization', () => this._initializationPromise);
            if (refresh) await this.refreshDevices(scope);
            scope.commit('webcam-controls-publication', () => this._syncControls(scope));
        }).catch(error => this._handleControlError(stage, error));
    }

    _handleActiveVoiceSessionChanged() {
        this._observeControlRefresh('voice-session-changed', false);
    }

    _handleMediaDeviceChange() {
        this._observeControlRefresh('webcam-devices-changed', true);
    }

    _handleSettingsPanelOpened() {
        this._handleMediaDeviceChange();
    }

    async destroy() {
        if (this._destroyPromise) {
            return await this._destroyPromise;
        }
        if (this._destroyed) {
            return;
        }

        this._destroyed = true;
        this._initialized = false;
        this._destroyPromise = this._owner.retire('webcam-controls-destroyed');
        this._unbindEvents();
        return await this._destroyPromise;
    }
}

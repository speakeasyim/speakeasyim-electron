import { createOwnerScope } from '../client-v2/shared/createOwnerScope.js';
import { reportOwnerFailure } from '../mediasoup/voiceOwnerResults.js';
import {
    normalizeAudioOutputDeviceId,
    getMediaSinkTarget,
    routeMediaSinks
} from './MediaSinkRouter.js';

function describeCaptureRefusal(result) {
    const errorName = result.disposition === 'refused' && result.reason === 'microphone-device-unavailable' ? result.value.errorName : null;
    switch (errorName) {
        case 'NotReadableError': return 'it is being used by another app.';
        case 'NotFoundError':
        case 'OverconstrainedError': return 'it is not connected.';
        case 'NotAllowedError': return 'microphone access is blocked.';
        default: return 'something went wrong.';
    }
}

export class AudioDeviceManager {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('AudioDeviceManager requires a dependencies object');
        }
        const requiredFunctions = [
            'getActiveVoiceSession',
            'getSoundManager',
            'getSelectedAudioOutput',
            'setSelectedAudioOutput',
            'getScreenWatchRenderer',
            'getSharedMicManager',
            'addGlobalEventListener',
            'removeGlobalEventListener'
        ];
        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`AudioDeviceManager requires function dependency: ${fnName}`);
            }
        }

        this.electron = dependencies.electron;
        this.logger = dependencies.logger;
        this.elements = dependencies.elements;
        this.getActiveVoiceSession = dependencies.getActiveVoiceSession;
        this.getSharedMicManager = dependencies.getSharedMicManager;
        this.addGlobalEventListener = dependencies.addGlobalEventListener;
        this.removeGlobalEventListener = dependencies.removeGlobalEventListener;
        this.getSoundManager = dependencies.getSoundManager;
        this.getSelectedAudioOutput = dependencies.getSelectedAudioOutput;
        this.setSelectedAudioOutput = dependencies.setSelectedAudioOutput;
        this.getScreenWatchRenderer = dependencies.getScreenWatchRenderer;
        
        this.devices = {
            input: [],
            output: []
        };
        this._availableInputDeviceIds = new Set();
        this._availableOutputDeviceIds = new Set();
        this._preferencesCache = null;
        this._preferenceLoadPromise = null;
        this._transitionTail = Promise.resolve();
        this._initialized = false;
        this._destroyed = false;
        this._lateDisposals = [];
        this._owner = createOwnerScope({ name: 'audio-devices', onLateDisposal: event => {
            this._lateDisposals.push(event);
            if (event.failure) reportOwnerFailure(this.logger, event.failure);
        } });
        this._destroyPromise = null;
        this._elementCache = new Map();
        this._runtimeSelectedAudioInputId = null;
        this._runtimeSelectedAudioOutputId = null;
        this._captureAbsentInputIds = new Set();
        this._inputTopologyKey = null;
        this._unavailableAtTopologyKey = null;
        this._previousCaptureState = 'idle';
    }

    async initialize() {
        if (this._initialized || this._destroyed) {
            throw new Error('[AudioDeviceManager] initialize requires a live uninitialized manager');
        }
        this._initialized = true;
        this.setupEventListeners();
        await this.queueDeviceRefresh();
    }

    _serializeTransition(operation) {
        if (!this._initialized || this._destroyed) {
            return Promise.reject(new Error('[AudioDeviceManager] manager is not active'));
        }
        const previous = this._transitionTail;
        const transition = this._owner.scope.run('device-transition', async scope => {
            await scope.run('device-transition-queue', () => previous);
            return await scope.run('device-transition-body', operation);
        });
        this._transitionTail = transition.then(() => undefined, () => undefined);
        return transition;
    }

    setupEventListeners() {
        // Store handler references for cleanup
        this._inputChangeHandler = async () => {
            try {
                await this.handleInputDeviceChange();
            } catch (error) {
                if (this._owner.scope.isCancellation(error)) return;
                reportOwnerFailure(this.logger, { owner: 'audio-devices', stage: 'device-command', error });
                if (!this._owner.scope.retired) this.showDeviceChangeNotification('Failed to change audio input: ' + (error?.message || String(error)), 'error');
            }
        };
        this._outputChangeHandler = async () => {
            try {
                await this.handleOutputDeviceChange();
            } catch (error) {
                if (this._owner.scope.isCancellation(error)) return;
                reportOwnerFailure(this.logger, { owner: 'audio-devices', stage: 'device-command', error });
                if (!this._owner.scope.retired) this.showDeviceChangeNotification('Failed to change audio output: ' + (error?.message || String(error)), 'error');
            }
        };
        this._deviceChangeHandler = async () => {
            try {
                this.logger.client.debug('Audio devices changed, refreshing list');
                this._captureAbsentInputIds.clear();
                await this.queueDeviceRefresh();
            } catch (error) {
                if (this._owner.scope.isCancellation(error)) return;
                reportOwnerFailure(this.logger, { owner: 'audio-devices', stage: 'device-command', error });
            }
        };

        // Input device change handler
        if (this.elements.audioInputSelect) {
            this.elements.audioInputSelect.addEventListener('change', this._inputChangeHandler);
        }

        // Output device change handler
        if (this.elements.audioOutputSelect) {
            this.elements.audioOutputSelect.addEventListener('change', this._outputChangeHandler);
        }

        // Listen for device changes (when devices are plugged/unplugged)
        navigator.mediaDevices.addEventListener('devicechange', this._deviceChangeHandler);

        this._captureChangedHandler = event => this._handleCaptureChanged(event.detail);
        this.addGlobalEventListener('microphone-capture-changed', this._captureChangedHandler);
    }

    _handleCaptureChanged(next) {
        const previous = this._previousCaptureState;
        this._previousCaptureState = next.state;
        this._unavailableAtTopologyKey = next.state === 'unavailable' ? this._inputTopologyKey : null;
        if (next.state !== previous) {
            if (next.state === 'requested-absent') {
                this.showDeviceChangeNotification('Your microphone was disconnected. Using the default microphone until it is reconnected.', 'warning');
            } else if (next.state === 'unavailable') {
                this.showDeviceChangeNotification('No microphone is available. Reconnect one, then click the microphone button to try again.', 'error');
            } else if (next.state === 'live' && (previous === 'requested-absent' || previous === 'unavailable')) {
                this.showDeviceChangeNotification('Microphone reconnected.', 'info');
            }
        }
        if (this._destroyed || !this._initialized) return;
        this.queueSelectionRefresh().catch(error => {
            if (this._owner.scope.isCancellation(error)) return;
            reportOwnerFailure(this.logger, { owner: 'audio-devices', stage: 'device-command', error });
        });
    }

    _dispatchSelectedAudioOutputChanged(deviceId) {
        try {
            window.dispatchEvent(new CustomEvent('selectedAudioOutputChanged', {
                detail: { deviceId }
            }));
        } catch (error) {
            this.logger?.client?.warn?.('[AudioDeviceManager] Failed to dispatch selected audio output change:', error);
        }
    }

    _normalizeOutputDeviceId(deviceId) {
        return normalizeAudioOutputDeviceId(deviceId);
    }

    _normalizeInputDeviceId(deviceId) {
        if (deviceId == null) {
            return '';
        }
        return String(deviceId);
    }

    _recordRuntimeAudioInputSelection(deviceId) {
        const normalizedDeviceId = this._normalizeInputDeviceId(deviceId);
        this._runtimeSelectedAudioInputId = normalizedDeviceId;
        this.updateCachedPreference('audioInput', normalizedDeviceId);
        return normalizedDeviceId;
    }

    _recordRuntimeAudioOutputSelection(deviceId) {
        const normalizedDeviceId = this._normalizeOutputDeviceId(deviceId);
        this._runtimeSelectedAudioOutputId = normalizedDeviceId;
        this.updateCachedPreference('audioOutput', normalizedDeviceId);
        return normalizedDeviceId;
    }

    /**
     * Cleanup event listeners to prevent memory leaks
     */
    async destroy() {
        if (this._destroyPromise) return await this._destroyPromise;
        this._destroyed = true;
        this._destroyPromise = this._owner.retire('audio-devices-destroyed');
        // Remove select element listeners
        if (this.elements.audioInputSelect && this._inputChangeHandler) {
            this.elements.audioInputSelect.removeEventListener('change', this._inputChangeHandler);
        }
        if (this.elements.audioOutputSelect && this._outputChangeHandler) {
            this.elements.audioOutputSelect.removeEventListener('change', this._outputChangeHandler);
        }

        // Remove device change listener
        if (this._deviceChangeHandler) {
            navigator.mediaDevices.removeEventListener('devicechange', this._deviceChangeHandler);
        }

        if (this._captureChangedHandler) {
            this.removeGlobalEventListener('microphone-capture-changed', this._captureChangedHandler);
        }
        this._captureChangedHandler = null;

        // Clear handler references
        this._inputChangeHandler = null;
        this._outputChangeHandler = null;
        this._deviceChangeHandler = null;

        this.logger.client.debug('[AudioDeviceManager] Cleanup complete');
        this._elementCache.clear();
        this._availableInputDeviceIds.clear();
        this._availableOutputDeviceIds.clear();
        return await this._destroyPromise;
    }

    loadDevices(scope = this._owner.scope) {
        return scope.run('device-inventory', current => this._loadDevices(current));
    }

    async _loadDevices(scope) {
        const devices = await scope.wait('device-enumeration', () => navigator.mediaDevices.enumerateDevices(), () => {});
        scope.commit('device-current', () => {});

        return scope.commit('device-inventory-publication', () => {
            // Clear existing options
            this.clearSelectOptions(this.elements.audioInputSelect);
            this.clearSelectOptions(this.elements.audioOutputSelect);

            // Reset device arrays
            this.devices.input = [];
            this.devices.output = [];
            this._availableInputDeviceIds = new Set();
            this._availableOutputDeviceIds = new Set();
            this._inputTopologyKey = devices.filter(device => device.kind === 'audioinput').map(device => device.deviceId).sort().join('\n');

            devices.forEach(device => {
                if (device.kind === 'audioinput') {
                    this.devices.input.push(device);
                    this._availableInputDeviceIds.add(device.deviceId);
                    this.addDeviceOption(this.elements.audioInputSelect, device, 'Microphone');
                } else if (device.kind === 'audiooutput') {
                    this.devices.output.push(device);
                    this._availableOutputDeviceIds.add(device.deviceId);
                    this.addDeviceOption(this.elements.audioOutputSelect, device, 'Speaker');
                }
            });

            this.logger.client.debug(`Loaded ${this.devices.input.length} input and ${this.devices.output.length} output devices`);
        });
    }

    clearSelectOptions(selectElement) {
        if (!selectElement) return;
        selectElement.replaceChildren();
        const defaultOption = document.createElement('option');
        defaultOption.value = '';
        defaultOption.text = 'Default';
        selectElement.appendChild(defaultOption);
    }

    _labelDefaultOption(selectElement, absentLabel) {
        const defaultOption = selectElement?.options?.[0];
        if (!defaultOption || defaultOption.value !== '') return;
        defaultOption.text = absentLabel ?? 'Default';
    }

    addDeviceOption(selectElement, device, deviceType) {
        if (!selectElement) return;
        
        const option = document.createElement('option');
        option.value = device.deviceId;
        option.text = device.label || `${deviceType} ${selectElement.options.length}`;
        selectElement.appendChild(option);
    }

    queueDeviceRefresh() {
        return this._serializeTransition(async (scope) => {
            await this.loadDevices(scope);
            scope.commit('device-current', () => {});
            await this.applySavedPreferences(scope);
            scope.commit('device-current', () => {});
            await this._reconcileActiveMicrophone(scope);
        });
    }

    queueSelectionRefresh() {
        return this._serializeTransition(scope => this.applySavedPreferences(scope));
    }

    getRequestedInputDevice() {
        return this._runtimeSelectedAudioInputId ?? '';
    }

    isInputDeviceAvailable(deviceId) {
        if (deviceId === '' || deviceId === 'default') return true;
        return this._availableInputDeviceIds.has(deviceId) && !this._captureAbsentInputIds.has(deviceId);
    }

    resolveCaptureInputDevice() {
        const requestedDeviceId = this.getRequestedInputDevice();
        return Object.freeze({
            requestedDeviceId,
            effectiveDeviceId: this.isInputDeviceAvailable(requestedDeviceId) ? requestedDeviceId : ''
        });
    }

    markInputDeviceAbsent(deviceId) {
        this._captureAbsentInputIds.add(deviceId);
        return this.resolveCaptureInputDevice();
    }

    async _reconcileActiveMicrophone(scope) {
        const sharedMic = this.getSharedMicManager();
        if (!sharedMic.isActive()) return;
        const intent = this.resolveCaptureInputDevice();
        const capture = sharedMic.getCaptureState();
        const settled = capture.state === 'unavailable'
            ? this._unavailableAtTopologyKey === this._inputTopologyKey
            : capture.requestedDeviceId === intent.requestedDeviceId && capture.effectiveDeviceId === intent.effectiveDeviceId;
        if (settled) return;
        const session = this.getActiveVoiceSession();
        const result = session?.audioProducer?.isEnabled()
            ? await scope.run('follow-input-intent', () => session.audioProducer.followCaptureIntent())
            : await scope.run('follow-shared-input-intent', () => sharedMic.followCaptureIntent());
        scope.commit('device-current', () => {});
        if (result.disposition !== 'applied') {
            this.logger.client.debug('[AudioDeviceManager] Capture did not follow the saved microphone', { disposition: result.disposition, reason: result.reason });
        }
    }

    getCachedElement(id) {
        const cachedElement = this._elementCache.get(id);
        if (cachedElement && cachedElement.isConnected !== false) {
            return cachedElement;
        }

        const element = document.getElementById(id);
        if (element) {
            this._elementCache.set(id, element);
            return element;
        }

        this._elementCache.delete(id);
        return null;
    }

    async loadPreferences() {
        if (this._preferencesCache) {
            return this._preferencesCache;
        }

        if (this._preferenceLoadPromise) {
            return this._preferenceLoadPromise;
        }

        this._preferenceLoadPromise = this._owner.scope.run('device-preferences-load', async scope => {
            try {
                if (!this.electron || typeof this.electron.getAllPreferences !== 'function') {
                    throw new Error('[AudioDeviceManager] Electron getAllPreferences is required to load audio preferences');
                }
                const preferences = await scope.wait('device-preferences', () => this.electron.getAllPreferences());
                scope.commit('device-preferences-publication', () => { this._preferencesCache = preferences; });
            } finally {
                try {
                    scope.commit('device-preferences-settled', () => { this._preferenceLoadPromise = null; });
                } catch (error) {
                    if (!scope.isCancellation(error)) throw error;
                }
            }
            return this._preferencesCache;
        });

        return this._preferenceLoadPromise;
    }

    updateCachedPreference(key, value) {
        if (!this._preferencesCache) {
            this._preferencesCache = {};
        }

        this._preferencesCache[key] = value || '';
    }

    getOutputSinkTargets() {
        const targets = [];
        const seen = new Set();
        const append = (element, label) => {
            if (!element || seen.has(element)) return;
            seen.add(element);
            const target = getMediaSinkTarget(element, label);
            if (target) targets.push(target);
        };
        append(this.getCachedElement('remoteAudio'), 'settings test speaker audio');
        for (const element of document.querySelectorAll('.media-attachment audio, .media-attachment video')) {
            append(element, 'chat media attachment');
        }
        const session = this.getActiveVoiceSession();
        for (const element of session?.videoConsumer?._videoElements?.values() ?? []) append(element, 'webcam stream video');
        for (const element of session?.audioConsumer?._audioElements?.values() ?? []) append(element, 'peer audio');
        const watch = this.getScreenWatchRenderer()?.getAllMediaElements();
        for (const element of watch?.audioElements ?? []) append(element, 'screen watch audio');
        return targets;
    }

    handleInputDeviceChange() {
        return this._serializeTransition((scope) => this._handleInputDeviceChange(scope));
    }

    async _switchActiveMicrophone(deviceId, scope) {
        const session = this.getActiveVoiceSession();
        if (session?.audioProducer?.isEnabled()) {
            return await scope.run('change-input-device', () => session.changeAudioDevice(deviceId));
        }
        const sharedMic = this.getSharedMicManager();
        if (sharedMic.isActive()) {
            return await scope.run('change-shared-input-device', () => sharedMic.updateInputDevice(deviceId));
        }
        return null;
    }

    _inputLabel(deviceId) {
        const options = Array.from(this.elements.audioInputSelect.options ?? []);
        return options.find(option => option.value === deviceId)?.text ?? 'the selected microphone';
    }

    async _handleInputDeviceChange(scope) {
        const deviceId = this._normalizeInputDeviceId(this.elements.audioInputSelect.value);
        this.logger.client.debug('Selected audio input device changed:', deviceId);
        const activeId = this.resolveCaptureInputDevice().effectiveDeviceId;
        const result = await this._switchActiveMicrophone(deviceId, scope);
        scope.commit('device-current', () => {});
        if (result && result.disposition !== 'applied' && result.replacementCommitted !== true) {
            const attemptedLabel = this._inputLabel(deviceId);
            scope.commit('input-switch-revert', () => {
                this.elements.audioInputSelect.value = activeId;
                this._setCurrentAudioInputLabel();
            });
            if (result.disposition !== 'cancelled') {
                this._publishDeviceFeedback(scope, `Couldn't switch to ${attemptedLabel}: ${describeCaptureRefusal(result)} Still using ${this._inputLabel(activeId)}.`, 'error');
            }
            return result;
        }

        scope.commit('input-selection-publication', () => {
            this._recordRuntimeAudioInputSelection(deviceId);
            this._setCurrentAudioInputLabel();
        });
        if (!this.electron || typeof this.electron.setPreference !== 'function') {
            throw new Error('[AudioDeviceManager] Electron setPreference is required to save audio input');
        }
        const inputSaved = await scope.wait('save-input-preference', () => this.electron.setPreference('audioInput', deviceId));
        scope.commit('device-current', () => {});
        if (inputSaved !== true) {
            throw new Error('[AudioDeviceManager] Failed to persist audioInput preference');
        }
        if (result) {
            this.logger.client.debug('Audio input device changed successfully');
            this._publishDeviceFeedback(scope, 'Audio device changed successfully', 'success');
        }
        return result;
    }

    _setCurrentAudioInputLabel() {
        const currentAudioInput = this.getCachedElement('currentAudioInput');
        if (!currentAudioInput) return;
        const selectedOption = this.elements.audioInputSelect.options[this.elements.audioInputSelect.selectedIndex];
        currentAudioInput.textContent = selectedOption ? selectedOption.text : 'Default';
    }

    handleOutputDeviceChange() {
        return this._serializeTransition((scope) => this._handleOutputDeviceChange(scope));
    }

    async _handleOutputDeviceChange(scope) {
        const deviceId = this._recordRuntimeAudioOutputSelection(this.elements.audioOutputSelect.value);
        this.logger.client.debug('Audio output device changed to:', deviceId);

        // Update the audio output display in Room tab
        const currentAudioOutput = this.getCachedElement('currentAudioOutput');
        if (currentAudioOutput) {
            const selectedOption = this.elements.audioOutputSelect.options[this.elements.audioOutputSelect.selectedIndex];
            currentAudioOutput.textContent = selectedOption ? selectedOption.text : 'Default';
        }

        // Save the preference
        if (!this.electron || typeof this.electron.setPreference !== 'function') {
            throw new Error('[AudioDeviceManager] Electron setPreference is required to save audio output');
        }
        const outputSaved = await scope.wait('save-output-preference', () => this.electron.setPreference('audioOutput', deviceId));
        scope.commit('device-current', () => {});
        if (outputSaved !== true) {
            throw new Error('[AudioDeviceManager] Failed to persist audioOutput preference');
        }
        // Store globally for new audio elements
        this.setSelectedAudioOutput(deviceId);
        this.logger.client.debug('Set selectedAudioOutput:', this.getSelectedAudioOutput());
        this._dispatchSelectedAudioOutputChanged(deviceId);

        // Apply to all existing audio elements
        await this.applyOutputDeviceToElements(deviceId, scope);
        scope.commit('device-current', () => {});

        const soundManager = this.getSoundManager();
        if (soundManager && typeof soundManager.setOutputDevice === 'function') {
            await scope.run('change-sound-output', () => soundManager.setOutputDevice(deviceId));
            scope.commit('device-current', () => {});
            this.logger.client.debug('[AudioDeviceManager] Applied output sink to SoundManager');
        }
    }

    applyOutputDeviceToElements(deviceId, scope = this._owner.scope) {
        return scope.run('output-routing', current => this._applyOutputDeviceToElements(deviceId, current));
    }

    async _applyOutputDeviceToElements(deviceId, scope) {
        const normalizedDeviceId = this._normalizeOutputDeviceId(deviceId);

        if (typeof Audio.prototype.setSinkId === 'undefined') {
            this.logger.client.debug('Skipping setSinkId - browser does not support output device selection');
            return;
        }

        const result = await scope.run('output-sink-routing', () => routeMediaSinks(this.getOutputSinkTargets(), normalizedDeviceId, { scope }));
        scope.commit('output-routing-diagnostics', () => this.logger.client.debug('[AudioDeviceManager] Routed media sinks', {
            deviceId: normalizedDeviceId,
            targetCount: result.results.length,
            appliedCount: result.results.filter((entry) => entry.applied).length,
            skippedCount: result.results.filter((entry) => entry.skipped).length
        }));
    }

    async applySavedPreferences(scope = this._owner.scope) {
        try {
            const prefs = await this.loadPreferences();
            scope.commit('device-current', () => {});
            if (this._runtimeSelectedAudioInputId === null) {
                scope.commit('device-current', () => { this._runtimeSelectedAudioInputId = this._normalizeInputDeviceId(prefs.audioInput); });
            }
            if (this._runtimeSelectedAudioOutputId === null) {
                scope.commit('device-current', () => { this._runtimeSelectedAudioOutputId = this._normalizeOutputDeviceId(prefs.audioOutput); });
            }
            const { requestedDeviceId, effectiveDeviceId } = this.resolveCaptureInputDevice();
            const requestedOutput = this._runtimeSelectedAudioOutputId;
            const effectiveOutput = requestedOutput === '' || this._availableOutputDeviceIds.has(requestedOutput) ? requestedOutput : '';

            this.logger.client.debug('[AudioDeviceManager] Applying saved preferences:', {
                requestedDeviceId,
                effectiveDeviceId,
                requestedOutput,
                effectiveOutput,
                inputSelectOptions: this.elements.audioInputSelect?.options.length,
                outputSelectOptions: this.elements.audioOutputSelect?.options.length
            });

            const inputAbsent = requestedDeviceId !== effectiveDeviceId;
            const outputAbsent = requestedOutput !== effectiveOutput;
            scope.commit('device-preference-publication', () => {
                this._labelDefaultOption(this.elements.audioInputSelect, inputAbsent ? 'Default (saved microphone not connected)' : 'Default');
                this._labelDefaultOption(this.elements.audioOutputSelect, outputAbsent ? 'Default (saved speaker not connected)' : 'Default');
                this.elements.audioInputSelect.value = effectiveDeviceId;
                this.elements.audioOutputSelect.value = effectiveOutput;
                this._setCurrentAudioInputLabel();
            });

            this.setSelectedAudioOutput(effectiveOutput);
            this._dispatchSelectedAudioOutputChanged(effectiveOutput);
            await this.applyOutputDeviceToElements(effectiveOutput, scope);
            scope.commit('device-current', () => {});
            const soundManager = this.getSoundManager();
            if (soundManager && typeof soundManager.setOutputDevice === 'function') {
                await scope.run('change-sound-output', () => soundManager.setOutputDevice(effectiveOutput));
                scope.commit('device-current', () => {});
                this.logger.client.debug('[AudioDeviceManager] Restored SoundManager sink from preferences');
            }
        } catch (error) {
            if (this._owner.scope.isCancellation(error)) throw error;
            reportOwnerFailure(this.logger, { owner: 'audio-devices', stage: 'device-command', error });
            throw error;
        }
    }

    _publishDeviceFeedback(scope, message, type) {
        try {
            scope.commit('device-feedback', () => this.showDeviceChangeNotification(message, type));
        } catch (error) {
            if (!scope.isCancellation(error)) throw error;
        }
    }

    showDeviceChangeNotification(message, type) {
        const feedbackDiv = document.createElement('div');
        feedbackDiv.className = 'device-change-feedback';
        feedbackDiv.textContent = message;

        const rootStyle = getComputedStyle(document.documentElement);
        const getVar = (name, fallback) => rootStyle.getPropertyValue(name).trim() || fallback;

        let backgroundColor;
        let duration;
        switch (type) {
            case 'success':
                backgroundColor = getVar('--success-color', '#4CAF50');
                duration = 3000;
                break;
            case 'error':
                backgroundColor = getVar('--error-color', '#F44336');
                duration = 5000;
                break;
            case 'warning':
                backgroundColor = getVar('--warning-color', '#FF9800');
                duration = 4000;
                break;
            case 'info':
                backgroundColor = getVar('--primary-color', '#2196F3');
                duration = 3000;
                break;
            default:
                backgroundColor = getVar('--primary-color', '#2196F3');
                duration = 3000;
        }

        feedbackDiv.style.cssText = `
            position: fixed; 
            top: 20px; 
            right: 20px; 
            background: ${backgroundColor}; 
            color: ${getVar('--text-on-primary', '#ffffff')}; 
            padding: 10px 15px; 
            border-radius: 0; 
            z-index: 9999; 
            box-shadow: 0 2px 5px rgba(0,0,0,0.2);
            max-width: 300px;
            word-wrap: break-word;
        `;
        
        document.body.appendChild(feedbackDiv);
        setTimeout(() => feedbackDiv.remove(), duration);
    }

    // Public methods for external use
    getSelectedInputDevice() {
        return this.elements.audioInputSelect?.value || '';
    }

    getSelectedOutputDevice() {
        return this.elements.audioOutputSelect?.value || '';
    }

    async refreshDevices() {
        await this.queueDeviceRefresh();
    }

    getAvailableDevices() {
        return {
            input: [...this.devices.input],
            output: [...this.devices.output]
        };
    }
}

export default AudioDeviceManager;

import {
    STREAM_QUALITY_PREFERENCE_KEY,
    normalizeStreamQualityPreferences
} from '../../client-v2/shared/streamQualityPreferences.js';

const SCREEN_SHARE_QUICK_RESOLUTIONS = Object.freeze([
    Object.freeze({ value: 'source', width: null, height: null }),
    Object.freeze({ value: '480p', width: 854, height: 480 }),
    Object.freeze({ value: '720p', width: 1280, height: 720 }),
    Object.freeze({ value: '1080p', width: 1920, height: 1080 }),
    Object.freeze({ value: '1440p', width: 2560, height: 1440 }),
    Object.freeze({ value: '2160p', width: 3840, height: 2160 })
]);
const SCREEN_SHARE_QUICK_FPS_VALUES = Object.freeze([15, 30, 60, 90, 120, 144, 165, 240]);
const SCREEN_SHARE_VISIBLE_PRESETS = Object.freeze(['low', 'medium', 'high', 'max-alt']);
const DEFAULT_SCREEN_SHARE_PRESET = 'high';

function resolveEncodingMode(selectedMode, resolvedSettings) {
    if (selectedMode) {
        return selectedMode;
    }
    if (resolvedSettings?.mode) {
        return resolvedSettings.mode;
    }
    return 'preset';
}

function resolveEncodingPreset(selectedPreset, resolvedSettings, defaultPreset) {
    if (selectedPreset) {
        return selectedPreset;
    }
    if (resolvedSettings?.preset) {
        return resolvedSettings.preset;
    }
    return defaultPreset;
}

function resolvePresetLabel(resolvedSettings) {
    if (resolvedSettings.presetProfile?.label) {
        return resolvedSettings.presetProfile.label;
    }
    if (resolvedSettings.preset) {
        return resolvedSettings.preset;
    }
    return 'Preset';
}

export class ScreenShareEncodingForm {
    constructor({
        logger,
        electronBridge,
        persistStreamQualityPreferencePatch,
        addGlobalEventListener,
        removeGlobalEventListener,
        getScreenShareEncodingConfig,
        getScreenSharePolicy,
        setScreenSharePolicy,
        getFeatureFlags,
        setFeatureFlags,
        getSelectedAudioProcessIds,
        reloadAudioProcesses,
        getActiveTab,
        getPlatform,
        isBrowserWeb,
        setActiveShareWarning
    }) {
        const requiredFunctions = {
            persistStreamQualityPreferencePatch,
            addGlobalEventListener,
            removeGlobalEventListener,
            getScreenShareEncodingConfig,
            getScreenSharePolicy,
            setScreenSharePolicy,
            getFeatureFlags,
            setFeatureFlags,
            getSelectedAudioProcessIds,
            reloadAudioProcesses,
            getActiveTab,
            getPlatform,
            isBrowserWeb,
            setActiveShareWarning
        };
        for (const [name, dependency] of Object.entries(requiredFunctions)) {
            if (typeof dependency !== 'function') {
                throw new Error(`ScreenShareEncodingForm requires ${name} function`);
            }
        }
        this.logger = logger;
        this.electronBridge = electronBridge;
        Object.assign(this, requiredFunctions);
        this.encoderElements = {};
        this.encodingFeatureEnabled = true;
        this.lastResolvedEncodingSettings = null;
        this._streamQualityPreferences = normalizeStreamQualityPreferences(null);
        this._audioModeUserSelected = false;
        this._encodingPreferencesLoadPromise = null;
        this._onScreenSharePolicy = this._onScreenSharePolicy.bind(this);
        this._domBindings = [];
        this._destroyed = false;
        this._operationGeneration = 0;
    }

    initDom() {
        this.encoderElements = {
            mode: document.getElementById('screenShareEncodingMode'),
            preset: document.getElementById('screenShareEncodingPreset'),
            presetRow: document.getElementById('screenSharePresetRow'),
            resolution: document.getElementById('screenShareEncodingResolution'),
            fpsQuickSelect: document.getElementById('screenShareEncodingFps'),
            presetSummary: document.getElementById('screenSharePresetSummary'),
            policyStatus: document.getElementById('screenSharePolicyStatus'),
            advancedHeading: document.getElementById('screenShareAdvancedHeading'),
            advancedSettings: document.getElementById('screenShareAdvancedSettings'),
            width: document.getElementById('modalEncoderWidth'),
            height: document.getElementById('modalEncoderHeight'),
            fps: document.getElementById('modalEncoderFps'),
            bitrate: document.getElementById('modalEncoderBitrate'),
            gopSize: document.getElementById('modalEncoderGopSize'),
            minBitrate: document.getElementById('modalEncoderMinBitrate'),
            maxBitrate: document.getElementById('modalEncoderMaxBitrate'),
            cabac: document.getElementById('modalEncoderCABAC'),
            lowLatency: document.getElementById('modalEncoderLowLatency'),
            rateControlMode: document.getElementById('modalEncoderRateControlMode'),
            audioMode: document.getElementById('modalCaptureAudioMode'),
            resetBtn: document.getElementById('modalResetEncoderSettings')
        };
        if (this.encoderElements.audioMode && (this.isBrowserWeb() || !['win32', 'linux'].includes(this.getPlatform()))) {
            this.encoderElements.audioMode.querySelector('option[value="process"]')?.remove();
        }
        if (this.encoderElements.audioMode && this.getPlatform() === 'linux') {
            this.encoderElements.audioMode.querySelector('option[value="auto"]')?.remove();
            this.encoderElements.audioMode.value = 'process';
        }
    }

    bindEvents() {
        const elements = this.encoderElements;
        const bind = (target, eventName, handler) => {
            if (!target) {
                return;
            }
            target.addEventListener(eventName, handler);
            this._domBindings.push({ target, eventName, handler });
        };
        bind(elements.mode, 'change', () => {
            if (this._getSelectedEncodingMode() === 'preset') {
                this._applyPresetBaseToForm();
                this._syncQuickSelectorsFromAdvancedForm();
            }
            this._syncEncodingModeUi();
            this.collectEncoderSettings();
            this._persistCurrentEncodingPreferences();
        });
        bind(elements.preset, 'change', () => {
            this._applyPresetBaseToForm();
            this._syncQuickSelectorsFromAdvancedForm();
            this.collectEncoderSettings();
            this._persistCurrentEncodingPreferences();
        });
        bind(elements.resolution, 'change', () => this._handleQuickResolutionChange());
        bind(elements.fpsQuickSelect, 'change', () => this._handleQuickFpsChange());
        bind(elements.resetBtn, 'click', () => this.resetEncoderSettings());

        const advancedInputs = [
            elements.width, elements.height, elements.fps, elements.bitrate,
            elements.gopSize, elements.minBitrate, elements.maxBitrate,
            elements.cabac, elements.lowLatency, elements.rateControlMode
        ].filter(Boolean);
        advancedInputs.forEach((input) => {
            const eventName = input.type === 'checkbox' || input.tagName === 'SELECT' ? 'change' : 'input';
            bind(input, eventName, () => {
                if ([elements.width, elements.height, elements.fps].includes(input)) {
                    this._syncQuickSelectorsFromAdvancedForm();
                }
                this.collectEncoderSettings();
                this._persistCurrentEncodingPreferences();
            });
        });
        bind(elements.audioMode, 'change', () => {
            this._audioModeUserSelected = true;
            void this.reloadAudioProcesses(elements.audioMode.value);
            this._persistCurrentEncodingPreferences();
        });
        this.addGlobalEventListener('screen-share-bitrate-policy', this._onScreenSharePolicy);
        this.addGlobalEventListener('screenShareBitratePolicyApplied', this._onScreenSharePolicy);
        this._applyPresetBaseToForm();
        this._syncQuickSelectorsFromAdvancedForm();
        this._syncEncodingModeUi();
    }

    getAudioMode() {
        return this.encoderElements.audioMode?.value || '';
    }

    _getEncodingConfig() {
        return this.getScreenShareEncodingConfig();
    }


    ensureLoaded() {
        if (this._encodingPreferencesLoadPromise) {
            return this._encodingPreferencesLoadPromise;
        }

        this._encodingPreferencesLoadPromise = this._loadEncodingPreferences()
            .finally(() => {
                this._syncEncodingModeUi();
            });

        return this._encodingPreferencesLoadPromise;
    }


    _getDefaultAudioModeForCaptureType(captureType) {
        return captureType === 'monitor' ? 'system' : 'auto';
    }

    _resolveAudioModeForCaptureType(captureType) {
        const rawMode = this.encoderElements.audioMode?.value;
        const normalizedMode = typeof rawMode === 'string' ? rawMode.trim().toLowerCase() : '';
        const platform = this.getPlatform();

        if (captureType === 'window') {
            if (platform === 'win32') {
                if (this._audioModeUserSelected && ['auto', 'system', 'process', 'none'].includes(normalizedMode)) {
                    return normalizedMode;
                }
                return 'auto';
            }
            if (platform === 'linux') {
                if (this._audioModeUserSelected && ['system', 'process', 'none'].includes(normalizedMode)) {
                    return normalizedMode;
                }
                return 'process';
            }
            return 'none';
        }

        if (['auto', 'system', 'process', 'none'].includes(normalizedMode)) {
            return normalizedMode;
        }

        return this._getDefaultAudioModeForCaptureType(captureType);
    }


    _applyResolvedAudioOptions(targetSettings, selectedCaptureType, options = {}) {
        const audioMode = this._resolveAudioModeForCaptureType(selectedCaptureType);
        targetSettings.audioMode = audioMode;
        const requireLinuxProcessSelection = options.requireLinuxProcessSelection === true;

        if (audioMode === 'process') {
            const audioProcessIds = this.getSelectedAudioProcessIds();
            if (audioProcessIds.length > 0) {
                targetSettings.audioProcessIds = audioProcessIds;
                return;
            }
            if (requireLinuxProcessSelection && this.getPlatform() === 'linux') {
                throw new Error('Linux selected-application audio requires choosing an audio process before starting screen share.');
            }
        }

        delete targetSettings.audioProcessIds;
    }

    /**
     * Collect resolved encoder settings from preset/override controls.
     */
    collectEncoderSettings(videoSettings = null, captureType = null, options = {}) {
        const mode = this._getEffectiveEncodingMode();
        const preset = this._getSelectedPreset();
        const advancedSettings = mode === 'overrides'
            ? this._collectAdvancedSettings()
            : this._getEncodingDefaults();
        const activeTab = this.getActiveTab();
        const selectedCaptureType = captureType === 'monitor' || captureType === 'window'
            ? captureType
            : (activeTab === 'monitors' ? 'monitor' : 'window');
        const isMonitorCapture = selectedCaptureType === 'monitor';
        const supportsExplicitAudioMode = isMonitorCapture ||
            (!this.isBrowserWeb() && new Set(['win32', 'linux']).has(this.getPlatform()));

        const resolver = this._getEncodingConfig();
        if (!resolver?.resolveScreenShareEncodingSettings) {
            throw new Error('[ScreenShareModal] screen share encoding resolver module is required');
        }

        const resolved = resolver.resolveScreenShareEncodingSettings({
            featureEnabled: this.encodingFeatureEnabled,
            mode,
            preset,
            advanced: advancedSettings,
            adminPolicy: this.getScreenSharePolicy(),
            videoSettings
        });
        // The envelope carries its videoSettings so the share-start
        // re-resolution against the fresh server policy can rebuild the same
        // preset output dimensions.
        resolved.videoSettings = videoSettings || null;

        if (supportsExplicitAudioMode) {
            this._applyResolvedAudioOptions(resolved, selectedCaptureType, options);
        }
        this.lastResolvedEncodingSettings = resolved;
        this._renderEncodingSummary(resolved);
        return resolved;
    }


    _getEncodingDefaults() {
        const defaults = this._getEncodingConfig()?.DEFAULT_ADVANCED_SETTINGS;
        if (!defaults) {
            throw new Error('[ScreenShareEncodingForm] encoding defaults are required');
        }
        return defaults;
    }

    _getSelectedEncodingMode() {
        const modeValue = this.encoderElements.mode?.value;
        if (modeValue === 'advanced') {
            return 'overrides';
        }
        return modeValue === 'overrides' ? 'overrides' : 'preset';
    }

    _getEffectiveEncodingMode() {
        return this.encodingFeatureEnabled ? this._getSelectedEncodingMode() : 'overrides';
    }

    _isSelectablePreset(preset) {
        return SCREEN_SHARE_VISIBLE_PRESETS.includes(preset);
    }

    _getDefaultPreset() {
        const configuredPreset = this._getEncodingConfig()?.DEFAULT_SCREEN_SHARE_ENCODING?.preset;
        return this._isSelectablePreset(configuredPreset)
            ? configuredPreset
            : DEFAULT_SCREEN_SHARE_PRESET;
    }

    _getSelectedPreset() {
        const selectedPreset = this.encoderElements.preset?.value;
        return this._isSelectablePreset(selectedPreset)
            ? selectedPreset
            : this._getDefaultPreset();
    }

    _getPresetBaseSettings(videoSettings = null) {
        const resolver = this._getEncodingConfig();
        const resolved = resolver.resolveScreenShareEncodingSettings({
            featureEnabled: true,
            mode: 'preset',
            preset: this._getSelectedPreset(),
            advanced: this._getEncodingDefaults(),
            adminPolicy: null,
            videoSettings
        });
        return resolved.captureParams;
    }

    _applyPresetBaseToForm(videoSettings = null) {
        const baseSettings = this._getPresetBaseSettings(videoSettings);
        this._applyAdvancedSettingsToForm(baseSettings);
        return baseSettings;
    }

    _ensureOverridesMode() {
        if (this.encoderElements.mode) {
            this.encoderElements.mode.value = 'overrides';
        }
        this._syncEncodingModeUi();
    }

    _deriveQuickResolutionSelection(currentSettings, baseSettings) {
        if (currentSettings.width === baseSettings.width && currentSettings.height === baseSettings.height) {
            return 'preset';
        }

        const matchedResolution = SCREEN_SHARE_QUICK_RESOLUTIONS.find((option) =>
            option.width === currentSettings.width &&
            option.height === currentSettings.height
        );

        return matchedResolution ? matchedResolution.value : 'custom';
    }

    _deriveQuickFpsSelection(currentSettings, baseSettings) {
        if (currentSettings.fps === baseSettings.fps) {
            return 'preset';
        }

        return SCREEN_SHARE_QUICK_FPS_VALUES.includes(currentSettings.fps)
            ? String(currentSettings.fps)
            : 'custom';
    }

    _syncQuickSelectorsFromAdvancedForm(baseSettings = null) {
        const currentSettings = this._collectAdvancedSettings();
        const resolvedBaseSettings = baseSettings || this._getPresetBaseSettings();

        if (this.encoderElements.resolution) {
            this.encoderElements.resolution.value = this._deriveQuickResolutionSelection(currentSettings, resolvedBaseSettings);
        }

        if (this.encoderElements.fpsQuickSelect) {
            this.encoderElements.fpsQuickSelect.value = this._deriveQuickFpsSelection(currentSettings, resolvedBaseSettings);
        }
    }

    _applyQuickResolutionSelection(selection) {
        if (selection === 'custom') {
            this._ensureOverridesMode();
            this.encoderElements.width?.focus();
            return;
        }

        const baseSettings = this._getPresetBaseSettings();
        let targetWidth = baseSettings.width;
        let targetHeight = baseSettings.height;

        if (selection !== 'preset') {
            const matchedResolution = SCREEN_SHARE_QUICK_RESOLUTIONS.find((option) => option.value === selection);
            if (!matchedResolution) {
                return;
            }
            targetWidth = matchedResolution.width;
            targetHeight = matchedResolution.height;
        }

        if (this.encoderElements.width) {
            this.encoderElements.width.value = targetWidth === null ? '' : String(targetWidth);
        }
        if (this.encoderElements.height) {
            this.encoderElements.height.value = targetHeight === null ? '' : String(targetHeight);
        }

        this._syncQuickSelectorsFromAdvancedForm(baseSettings);
    }

    _applyQuickFpsSelection(selection) {
        if (selection === 'custom') {
            this._ensureOverridesMode();
            this.encoderElements.fps?.focus();
            return;
        }

        const baseSettings = this._getPresetBaseSettings();
        let targetFps = baseSettings.fps;

        if (selection !== 'preset') {
            const numericFps = Number(selection);
            if (!Number.isFinite(numericFps)) {
                return;
            }
            targetFps = Math.round(numericFps);
        }

        if (this.encoderElements.fps) {
            this.encoderElements.fps.value = String(targetFps);
        }

        this._syncQuickSelectorsFromAdvancedForm(baseSettings);
    }

    _handleQuickResolutionChange() {
        const selection = this.encoderElements.resolution?.value || 'preset';
        if (selection !== 'preset') {
            this._ensureOverridesMode();
        }

        this._applyQuickResolutionSelection(selection);
        this.collectEncoderSettings();
        this._persistCurrentEncodingPreferences();
    }

    _handleQuickFpsChange() {
        const selection = this.encoderElements.fpsQuickSelect?.value || 'preset';
        if (selection !== 'preset') {
            this._ensureOverridesMode();
        }

        this._applyQuickFpsSelection(selection);
        this.collectEncoderSettings();
        this._persistCurrentEncodingPreferences();
    }

    /**
     * Reset encoder settings to defaults.
     */
    resetEncoderSettings() {
        if (this.encoderElements.mode) this.encoderElements.mode.value = 'preset';
        if (this.encoderElements.preset) this.encoderElements.preset.value = this._getDefaultPreset();
        if (this.encoderElements.audioMode) {
            this.encoderElements.audioMode.value = this.getPlatform() === 'linux'
                ? 'process'
                : 'system';
        }
        this._audioModeUserSelected = false;

        this._applyPresetBaseToForm();
        this._syncQuickSelectorsFromAdvancedForm();
        this._syncEncodingModeUi();
        this.collectEncoderSettings();
        this._persistCurrentEncodingPreferences();
    }

    /**
     * Called externally when share stops (e.g., from CaptureProviderLifecycleOwner).
     */

    showPolicyWarning(message) {
        if (!message) return;

        if (this.encoderElements.policyStatus) {
            this.encoderElements.policyStatus.textContent = message;
            this.encoderElements.policyStatus.style.color = 'var(--error-color)';
        }

        this.setActiveShareWarning(message);
    }

    /**
     * Load running audio processes from main process for process-specific capture
     */

    async _loadEncodingPreferences() {
        if (typeof this.electronBridge?.getAllPreferences !== 'function') {
            throw new Error('ScreenShareModal requires electronBridge.getAllPreferences');
        }

        const generation = this._operationGeneration;
        const preferences = await this.electronBridge.getAllPreferences();
        if (this._destroyed || generation !== this._operationGeneration) {
            return;
        }
        this._streamQualityPreferences = normalizeStreamQualityPreferences(preferences[STREAM_QUALITY_PREFERENCE_KEY]);
        const sendPrefs = this._streamQualityPreferences.screenShareSend;

        this.encodingFeatureEnabled = sendPrefs.featureEnabled;

        if (this.encoderElements.mode) {
            this.encoderElements.mode.value = sendPrefs.mode;
        }
        if (this.encoderElements.preset) {
            this.encoderElements.preset.value = sendPrefs.preset;
        }

        this._applyPresetBaseToForm();

        if (sendPrefs.mode === 'overrides') {
            this._applyAdvancedSettingsToForm(sendPrefs.advanced);
        }

        this._syncQuickSelectorsFromAdvancedForm();

        this.setFeatureFlags({
            ...(this.getFeatureFlags() || {}),
            encodingPresetsV2: this.encodingFeatureEnabled
        });
    }

    async persistEncodingPreferences(resolvedSettings) {
        const generation = this._operationGeneration;
        const activeMode = resolveEncodingMode(this._getSelectedEncodingMode(), resolvedSettings);
        const activePreset = resolveEncodingPreset(this._getSelectedPreset(), resolvedSettings, this._getDefaultPreset());
        const advancedSettings = this._collectAdvancedSettings();

        const committed = await this.persistStreamQualityPreferencePatch({
            screenShareSend: {
                featureEnabled: this.encodingFeatureEnabled,
                mode: activeMode,
                preset: activePreset,
                advanced: advancedSettings
            }
        });
        if (!this._destroyed && generation === this._operationGeneration) {
            this._streamQualityPreferences = committed;
        }
        return committed;
    }

    _persistCurrentEncodingPreferences() {
        return this.persistEncodingPreferences(this.lastResolvedEncodingSettings || this.collectEncoderSettings())
            .catch((error) => {
                this.logger?.client?.error('[ScreenShareModal] Failed to persist stream quality preferences:', error);
            });
    }

    _collectAdvancedSettings() {
        const defaults = this._getEncodingDefaults();

        const getNumber = (el, defaultValue, transform = (value) => value) => {
            if (!el || el.value === '') return defaultValue;
            const numericValue = Number(el.value);
            if (!Number.isFinite(numericValue)) return defaultValue;
            return transform(numericValue);
        };

        const rawSettings = {
            width: getNumber(this.encoderElements.width, defaults.width, Math.round),
            height: getNumber(this.encoderElements.height, defaults.height, Math.round),
            fps: getNumber(this.encoderElements.fps, defaults.fps, Math.round),
            bitrate: getNumber(this.encoderElements.bitrate, defaults.bitrate, (value) => Math.round(value * 1_000_000)),
            gopSize: getNumber(this.encoderElements.gopSize, defaults.gopSize, Math.round),
            minBitrate: getNumber(this.encoderElements.minBitrate, defaults.minBitrate, (value) => Math.round(value * 1_000_000)),
            maxBitrate: getNumber(this.encoderElements.maxBitrate, defaults.maxBitrate, (value) => Math.round(value * 1_000_000)),
            enableCABAC: this.encoderElements.cabac?.checked ?? defaults.enableCABAC,
            lowLatencyMode: this.encoderElements.lowLatency?.checked ?? defaults.lowLatencyMode,
            rateControlMode: getNumber(this.encoderElements.rateControlMode, defaults.rateControlMode, Math.round)
        };

        const resolver = this._getEncodingConfig();
        return resolver.normalizeAdvancedSettings(rawSettings);
    }

    _applyAdvancedSettingsToForm(settings) {
        const resolver = this._getEncodingConfig();
        const normalized = resolver.normalizeAdvancedSettings(settings);

        const formatMbps = (bps) => {
            const mbps = Number(bps) / 1_000_000;
            if (!Number.isFinite(mbps)) return '';
            return Number.isInteger(mbps) ? String(mbps) : mbps.toFixed(2).replace(/\.?0+$/, '');
        };

        if (this.encoderElements.width) this.encoderElements.width.value = normalized.width === null ? '' : String(normalized.width);
        if (this.encoderElements.height) this.encoderElements.height.value = normalized.height === null ? '' : String(normalized.height);
        if (this.encoderElements.fps) this.encoderElements.fps.value = String(normalized.fps ?? '');
        if (this.encoderElements.bitrate) this.encoderElements.bitrate.value = formatMbps(normalized.bitrate);
        if (this.encoderElements.gopSize) this.encoderElements.gopSize.value = String(normalized.gopSize ?? '');
        if (this.encoderElements.minBitrate) this.encoderElements.minBitrate.value = formatMbps(normalized.minBitrate);
        if (this.encoderElements.maxBitrate) this.encoderElements.maxBitrate.value = formatMbps(normalized.maxBitrate);
        if (this.encoderElements.cabac) this.encoderElements.cabac.checked = normalized.enableCABAC !== false;
        if (this.encoderElements.lowLatency) this.encoderElements.lowLatency.checked = normalized.lowLatencyMode !== false;
        if (this.encoderElements.rateControlMode) this.encoderElements.rateControlMode.value = normalized.rateControlMode === null ? '' : String(normalized.rateControlMode);
    }

    _syncEncodingModeUi() {
        const effectiveMode = this._getEffectiveEncodingMode();
        const presetModeActive = effectiveMode === 'preset';

        if (this.encoderElements.mode) {
            this.encoderElements.mode.disabled = !this.encodingFeatureEnabled;
            if (!this.encodingFeatureEnabled) {
                this.encoderElements.mode.value = 'overrides';
            }
        }

        if (this.encoderElements.presetRow) {
            this.encoderElements.presetRow.style.display = '';
        }
        if (this.encoderElements.advancedHeading) {
            this.encoderElements.advancedHeading.style.display = presetModeActive ? 'none' : '';
        }
        if (this.encoderElements.advancedSettings) {
            this.encoderElements.advancedSettings.style.display = presetModeActive ? 'none' : 'grid';
        }
    }

    _renderEncodingSummary(resolvedSettings) {
        const summaryEl = this.encoderElements.presetSummary;
        const policyEl = this.encoderElements.policyStatus;
        if (!summaryEl && !policyEl) return;

        if (!resolvedSettings) {
            if (summaryEl) summaryEl.textContent = '';
            if (policyEl) policyEl.textContent = '';
            return;
        }

        if (summaryEl) {
            if (resolvedSettings.mode === 'preset') {
                const profile = resolvedSettings.presetProfile;
                summaryEl.textContent = `Preset ${profile?.label || resolvedSettings.preset}: ` +
                    `${profile?.height || '?'}p${profile?.fps || '?'} target ` +
                    `${Math.round((profile?.targetBitrateBps || 0) / 1000)} kbps (max ${Math.round((profile?.maxBitrateBps || 0) / 1000)} kbps)`;
            } else {
                const captureParams = resolvedSettings.captureParams || {};
                const targetResolution = resolvedSettings.diagnostics?.targetResolution;
                const basePresetLabel = resolvePresetLabel(resolvedSettings);
                const advancedFps = Number.isFinite(Number(captureParams.fps))
                    ? Math.round(Number(captureParams.fps))
                    : 0;
                const targetKbps = Number.isFinite(Number(captureParams.bitrate))
                    ? Math.round(Number(captureParams.bitrate) / 1000)
                    : 0;
                const maxKbps = Number.isFinite(Number(captureParams.maxBitrate))
                    ? Math.round(Number(captureParams.maxBitrate) / 1000)
                    : targetKbps;
                const resolutionSummary = targetResolution && targetResolution !== 'source'
                    ? `${targetResolution}, `
                    : 'source, ';
                summaryEl.textContent = `Overrides on ${basePresetLabel}: ${resolutionSummary}${advancedFps} fps, target ${targetKbps} kbps, max ${maxKbps} kbps`;
            }
        }

        if (policyEl) {
            const adminPolicy = resolvedSettings.adminPolicy;
            if (resolvedSettings.adminCapApplied) {
                policyEl.textContent = resolvedSettings.adminCapWarning;
                policyEl.style.color = 'var(--error-color)';
            } else if (adminPolicy?.enabled && adminPolicy?.effectiveCapBitrateBps) {
                policyEl.textContent = `Admin cap active: ${Math.round(adminPolicy.effectiveCapBitrateBps / 1000)} kbps`;
                policyEl.style.color = 'var(--text-light)';
            } else {
                policyEl.textContent = '';
                policyEl.style.color = '';
            }
        }
    }

    _onScreenSharePolicy(event) {
        const rawPolicy = event?.detail && typeof event.detail === 'object' ? event.detail : event;
        const policy = this._normalizeScreenSharePolicy(rawPolicy);
        if (!policy) return;
        this.setScreenSharePolicy(policy);
        this.collectEncoderSettings();
    }

    _normalizeScreenSharePolicy(policy) {
        if (!policy || typeof policy !== 'object') {
            return null;
        }

        const normalizeFromConfig = this._getEncodingConfig()?.normalizeAdminPolicy;
        if (typeof normalizeFromConfig === 'function') {
            return {
                ...policy,
                ...normalizeFromConfig(policy)
            };
        }

        const effectiveCapBitrateBps = Number(policy.effectiveCapBitrateBps);
        const hasCap = Number.isFinite(effectiveCapBitrateBps) && effectiveCapBitrateBps > 0;
        const maxBitrateKbps = hasCap ? Math.round(effectiveCapBitrateBps / 1000) : null;

        return {
            ...policy,
            enabled: policy.enabled !== false && hasCap,
            effectiveCapBitrateBps: hasCap ? Math.round(effectiveCapBitrateBps) : null,
            maxBitrateKbps,
            clamped: Boolean(policy.clamped),
            warning: typeof policy.warning === 'string' ? policy.warning : ''
        };
    }
    destroy() {
        this._destroyed = true;
        this._operationGeneration += 1;
        for (const { target, eventName, handler } of this._domBindings) {
            target.removeEventListener(eventName, handler);
        }
        this._domBindings = [];
        this.removeGlobalEventListener('screen-share-bitrate-policy', this._onScreenSharePolicy);
        this.removeGlobalEventListener('screenShareBitratePolicyApplied', this._onScreenSharePolicy);
        this._encodingPreferencesLoadPromise = null;
    }

}

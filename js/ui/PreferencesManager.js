import { normalizeLogSizeInput } from '../../shared/logSizeContract.mjs';
import {
    STREAM_QUALITY_PREFERENCE_KEY,
    normalizeStreamQualityPreferences
} from '../client-v2/shared/streamQualityPreferences.js';
import {
    createPushToTalkConfigurationFailure,
    normalizePushToTalkConfigurationResult
} from '../audio/PushToTalkManager.js';

const MEDIA_EMBEDS_CLICK_TO_LOAD_KEY = 'privacy.mediaEmbedsClickToLoad';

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

export class PreferencesManager {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('PreferencesManager requires a dependencies object');
        }
        const requiredFunctions = [
            'setLogOutputConfig',
            'getAppLogger',
            'getPushToTalkManager',
            'getActiveVoiceSession',
            'isScreenShareHiddenVideoDiagnosticsEnabled',
            'setScreenShareHiddenVideoDiagnosticsEnabled',
            'getScreenShareReceiveRenderingMode',
            'assertScreenShareReceiveRenderingModeSupported',
            'isScreenShareReceiveRenderingModeSupported',
            'setScreenShareReceiveRenderingMode',
            'setStreamQualityPreferences',
            'setScreenShareReceivePreference',
            'setMediaEmbedsClickToLoadEnabled'
        ];
        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`PreferencesManager requires function dependency: ${fnName}`);
            }
        }

        this.electron = dependencies.electron;
        this.logger = dependencies.logger;
        this.elements = dependencies.elements;
        this.setLogOutputConfig = dependencies.setLogOutputConfig;
        this.getAppLogger = dependencies.getAppLogger;
        this.getPushToTalkManager = dependencies.getPushToTalkManager;
        this.getActiveVoiceSession = dependencies.getActiveVoiceSession;
        this.getLoopbackManager = dependencies.getLoopbackManager || null;
        this.isScreenShareHiddenVideoDiagnosticsEnabled = dependencies.isScreenShareHiddenVideoDiagnosticsEnabled;
        this.setScreenShareHiddenVideoDiagnosticsEnabled = dependencies.setScreenShareHiddenVideoDiagnosticsEnabled;
        this.getScreenShareReceiveRenderingMode = dependencies.getScreenShareReceiveRenderingMode;
        this.assertScreenShareReceiveRenderingModeSupported = dependencies.assertScreenShareReceiveRenderingModeSupported;
        this.isScreenShareReceiveRenderingModeSupported = dependencies.isScreenShareReceiveRenderingModeSupported;
        this.setScreenShareReceiveRenderingMode = dependencies.setScreenShareReceiveRenderingMode;
        this.setStreamQualityPreferences = dependencies.setStreamQualityPreferences;
        this.setScreenShareReceivePreference = dependencies.setScreenShareReceivePreference;
        this.setMediaEmbedsClickToLoadEnabled = dependencies.setMediaEmbedsClickToLoadEnabled;
        this.elementCache = new Map();
        this._pendingSecondaryPrefs = null;
        this._secondaryPrefsHydrationScheduled = false;
        this._handlers = [];
        this._debouncedHandlers = new Set();
        this._savedIndicatorTimers = new Map();
        this._preferenceWriteTails = new Map();
        this._inFlightSaves = new Set();
        this._closeLedger = null;
        this._closeAdmission = 'open';
        this._closeDrain = null;
        this._screenShareReceiveRenderingRunMode = null;
        this._savedScreenShareReceiveRenderingMode = null;
        this._lifecycleGeneration = 0;
        this._logStorageGeneration = 0;
        this._destroyed = false;

        // Catch miswired DI providers early (e.g. () => (() => roomClient)).
        const roomClientProbe = this.getActiveVoiceSession();
        if (typeof roomClientProbe === 'function') {
            throw new Error('PreferencesManager dependency getActiveVoiceSession() must return the roomClient object, not a function');
        }
    }

    _applyClientLoggerConfig(clientLevel, captureEnabled) {
        if (!['none', 'error', 'warn', 'debug'].includes(clientLevel)) {
            throw new Error(`[PreferencesManager] clientLogLevel must be none|error|warn|debug, got: ${String(clientLevel)}`);
        }
        const appLogger = this.getAppLogger();
        if (appLogger && typeof appLogger.configure === 'function') {
            appLogger.configure({
                client: clientLevel,
                capture: captureEnabled ? 'debug' : 'none'
            });
        }
    }

    _resolveScreenShareDiagnosticsEnabled(rawValue) {
        if (rawValue === true || rawValue === 'true') {
            return true;
        }
        if (rawValue === false || rawValue === 'false') {
            return false;
        }

        if (rawValue === undefined || rawValue === null || rawValue === '') {
            return this.isScreenShareHiddenVideoDiagnosticsEnabled();
        }

        throw new Error('[PreferencesManager] features.screenShareHiddenVideoDiagnostics must be boolean or "true"/"false"');
    }

    _applyScreenShareDiagnosticsPreference(rawValue) {
        const enabled = this._resolveScreenShareDiagnosticsEnabled(rawValue);

        this.setScreenShareHiddenVideoDiagnosticsEnabled(enabled);
        return enabled;
    }

    _showScreenShareReceiveRenderingModeNotice() {
        const notice = this._getElement('screenShareReceiveRenderingModeNotice');
        if (!notice) return;
        const downgraded = this._screenShareReceiveRenderingRunMode !== this._savedScreenShareReceiveRenderingMode;
        notice.hidden = !downgraded;
        notice.textContent = downgraded
            ? 'Canvas Worker rendering is not available on this device, so Plain Video is used. Your setting is kept.'
            : '';
    }

    _resolveScreenShareReceiveRenderingMode(rawValue) {
        const normalized = typeof rawValue === 'string'
            ? rawValue.trim().toLowerCase()
            : '';

        if (normalized === '') {
            return this.getScreenShareReceiveRenderingMode();
        }
        if (normalized === 'worker' || normalized === 'video') {
            return normalized;
        }
        throw new Error('[PreferencesManager] features.screenShareReceiveRenderingMode must be "video" or "worker"');
    }

    async _applyScreenShareReceiveRenderingModePreference(rawValue) {
        const mode = this._resolveScreenShareReceiveRenderingMode(rawValue);

        return await this.setScreenShareReceiveRenderingMode(mode);
    }

    _applyStreamQualityPreference(rawValue) {
        const streamQuality = normalizeStreamQualityPreferences(rawValue);
        this.setStreamQualityPreferences(streamQuality);
        return streamQuality;
    }

    _resolveMediaEmbedsClickToLoad(rawValue) {
        if (rawValue === true || rawValue === 'true') {
            return true;
        }
        if (rawValue === undefined || rawValue === null || rawValue === '') {
            return false;
        }
        if (rawValue === false || rawValue === 'false') {
            return false;
        }
        throw new Error(`[PreferencesManager] ${MEDIA_EMBEDS_CLICK_TO_LOAD_KEY} must be boolean or "true"/"false"`);
    }

    _applyMediaEmbedsClickToLoadPreference(rawValue) {
        const enabled = this._resolveMediaEmbedsClickToLoad(rawValue);
        this.setMediaEmbedsClickToLoadEnabled(enabled);
        return enabled;
    }

    _debounce(fn, ms) {
        let timer = null;
        let lastArgs = [];
        const debounced = (...args) => {
            if (this._closeAdmission !== 'open') {
                debounced.cancel();
                fn(...args);
                return;
            }
            lastArgs = args;
            if (timer) {
                clearTimeout(timer);
            }
            timer = setTimeout(() => {
                timer = null;
                fn(...args);
            }, ms);
        };
        debounced.flush = () => {
            if (!timer) return;
            clearTimeout(timer);
            timer = null;
            fn(...lastArgs);
        };
        debounced.cancel = () => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
        };
        this._debouncedHandlers.add(debounced);
        return debounced;
    }

    _createStatusText(text, color) {
        const element = document.createElement('small');
        element.textContent = text;
        if (color) {
            element.style.color = color;
        }
        return element;
    }

    _replaceElementChildren(element, ...children) {
        if (!element) return;
        element.replaceChildren(...children);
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

    _applySecondaryPrefsUi(prefs = {}) {
        const valueBindings = [
            ['backendLogSize', 'backendLogSize'],
            ['frontendLogSize', 'frontendLogSize'],
            ['captureLogSize', 'captureLogSize'],
            ['mediasoupLogSize', 'mediasoupLogSize'],
            ['backendLogOutput', 'backendLogOutput'],
            ['clientLogOutput', 'clientLogOutput'],
            ['mediasoupLogOutput', 'mediasoupLogOutput'],
            ['captureLogOutput', 'captureLogOutput'],
            ['webrtcLogLevel', 'webrtcLogLevel'],
            ['clientLogLevel', 'clientLogLevel'],
            ['captureLogLevel', 'captureLogLevel'],
            ['securityLogLevel', 'securityLogLevel']
        ];

        for (const [prefKey, elementId] of valueBindings) {
            if (prefs[prefKey] === undefined || prefs[prefKey] === null) {
                continue;
            }
            const element = this._getElement(elementId);
            if (element) {
                element.value = prefs[prefKey];
            }
        }

        const screenShareDiagnosticsEl = this._getElement('screenShareHiddenVideoDiagnostics');
        if (screenShareDiagnosticsEl) {
            screenShareDiagnosticsEl.checked = this._resolveScreenShareDiagnosticsEnabled(
                prefs['features.screenShareHiddenVideoDiagnostics']
            );
        }

        const screenShareReceiveRenderingModeEl = this._getElement('screenShareReceiveRenderingMode');
        if (screenShareReceiveRenderingModeEl) {
            screenShareReceiveRenderingModeEl.value = this._screenShareReceiveRenderingRunMode;
        }
        this._showScreenShareReceiveRenderingModeNotice();

        const streamQuality = this._applyStreamQualityPreference(prefs[STREAM_QUALITY_PREFERENCE_KEY]);
        const receiveQualityEl = this._getElement('screenShareReceiveQuality');
        if (receiveQualityEl) {
            receiveQualityEl.value = streamQuality.screenWatchReceive.quality;
        }
        const receiveFpsEl = this._getElement('screenShareReceiveFps');
        if (receiveFpsEl) {
            receiveFpsEl.value = streamQuality.screenWatchReceive.fps;
        }

        const mediaEmbedsClickToLoadEl = this._getElement('mediaEmbedsClickToLoad');
        if (mediaEmbedsClickToLoadEl) {
            mediaEmbedsClickToLoadEl.checked = this._applyMediaEmbedsClickToLoadPreference(
                prefs[MEDIA_EMBEDS_CLICK_TO_LOAD_KEY]
            );
        } else {
            this._applyMediaEmbedsClickToLoadPreference(prefs[MEDIA_EMBEDS_CLICK_TO_LOAD_KEY]);
        }

        this.initLogStoragePath(prefs.logStoragePath).catch((error) => {
            this.logger?.client?.warn?.('[PreferencesManager] Failed to initialise log storage path UI:', error);
        });

        this._loadTrayLifecyclePrefs(prefs);
        this._loadMicProcessingPrefs(prefs);
    }

    _scheduleSecondaryPrefsHydration(prefs = {}) {
        this._pendingSecondaryPrefs = prefs;
        if (this._secondaryPrefsHydrationScheduled) {
            return;
        }

        this._secondaryPrefsHydrationScheduled = true;
        const generation = this._lifecycleGeneration;
        const schedule = typeof queueMicrotask === 'function'
            ? queueMicrotask
            : (fn) => Promise.resolve().then(fn);

        schedule(() => {
            if (this._destroyed || generation !== this._lifecycleGeneration) {
                return;
            }
            this._secondaryPrefsHydrationScheduled = false;
            const pendingPrefs = this._pendingSecondaryPrefs;
            this._pendingSecondaryPrefs = null;
            this._applySecondaryPrefsUi(pendingPrefs || {});
        });
    }

    _bindHandler(el, event, fn, scope = 'autosave') {
        el.addEventListener(event, fn);
        this._handlers.push({ el, event, fn, scope });
    }

    _removeHandlers(scope = null) {
        const retained = [];
        for (const entry of this._handlers) {
            const matchesScope = scope === null
                || (scope === 'autosave'
                    ? entry.scope !== 'log-storage' && entry.scope !== 'log-storage-note'
                    : entry.scope === scope);
            if (!matchesScope) {
                retained.push(entry);
                continue;
            }
            try {
                entry.el.removeEventListener(entry.event, entry.fn);
            } catch (error) {
                this.logger?.client?.error?.('[PreferencesManager] Failed to remove preference listener:', error);
            }
        }
        this._handlers = retained;
    }

    _queuePreferenceSave(key, value, {
        elementId,
        applyFn,
        preflightFn,
        applyBeforePersist = false,
        createRollbackFn
    } = {}) {
        if (this._closeAdmission === 'closed') return Promise.resolve(false);
        const previous = this._preferenceWriteTails.get(key) || Promise.resolve();
        const operation = previous
            .catch(() => {})
            .then(async () => {
                if (typeof preflightFn === 'function') {
                    await preflightFn();
                }
                if (this._destroyed && applyBeforePersist) {
                    return false;
                }
                const rollbackFn = applyBeforePersist && typeof createRollbackFn === 'function'
                    ? createRollbackFn()
                    : null;
                try {
                    if (applyBeforePersist && typeof applyFn === 'function') {
                        await applyFn();
                    }
                    const persisted = await this.electron.setPreference(key, value);
                    if (persisted !== true) {
                        throw new Error(`Preference persistence rejected ${key}`);
                    }
                } catch (error) {
                    if (typeof rollbackFn === 'function') {
                        try {
                            await rollbackFn();
                        } catch (rollbackError) {
                            throw new AggregateError(
                                [error, rollbackError],
                                `Preference update and runtime rollback failed ${key}`
                            );
                        }
                    }
                    throw error;
                }
                if (!applyBeforePersist && typeof applyFn === 'function' && !this._destroyed) {
                    await applyFn();
                }
                if (!this._destroyed) this._showSavedIndicator(elementId);
                return true;
            });
        this._preferenceWriteTails.set(key, operation);
        this._admitSave(key, operation);
        return operation.finally(() => {
            if (this._preferenceWriteTails.get(key) === operation) {
                this._preferenceWriteTails.delete(key);
            }
        });
    }

    _admitSave(key, operation) {
        const record = Object.freeze({ key, operation });
        this._inFlightSaves.add(record);
        if (this._closeLedger) this._closeLedger.push(record);
        const release = () => { this._inFlightSaves.delete(record); };
        operation.then(release, release);
    }

    closePreferenceAdmission() {
        if (this._closeDrain) return this._closeDrain;
        this._closeAdmission = 'draining';
        this._closeLedger = [...this._inFlightSaves];
        for (const debounced of this._debouncedHandlers) debounced.flush();
        this._closeDrain = this._drainAdmittedSaves();
        return this._closeDrain;
    }

    async _drainAdmittedSaves() {
        const failedKeys = new Set();
        let observed = 0;
        for (;;) {
            if (observed === this._closeLedger.length) {
                this._closeAdmission = 'closed';
                for (const { el } of this._handlers) if ('disabled' in el) el.disabled = true;
                return Object.freeze({ disposition: failedKeys.size ? 'failed' : 'drained', failedKeys: [...failedKeys] });
            }
            const batch = this._closeLedger.slice(observed);
            observed = this._closeLedger.length;
            const settled = await Promise.allSettled(batch.map(({ operation }) => operation));
            batch.forEach(({ key }, index) => {
                if (settled[index].status === 'rejected') failedKeys.add(key);
            });
        }
    }

    _runPreferenceSave(key, value, options = {}) {
        this._queuePreferenceSave(key, value, options).then((saved) => {
            if (saved === false && this._closeAdmission === 'closed') {
                this._showPreferenceError(options.elementId, new Error('Settings are closing. This change was not saved.'));
            }
        }).catch((error) => {
            this.logger?.client?.error?.(`[PreferencesManager] Failed to persist ${key}:`, error);
            this._showPreferenceError(options.elementId, error);
        });
    }

    _showPreferenceError(elementId, error) {
        const el = this._getElement(elementId);
        if (!el) return;
        const target = resolveSavedIndicatorTarget(el);
        if (!target) return;
        target.classList.remove('setting-saved');
        target.classList.add('setting-save-error');
        target.dataset.preferenceError = error?.message || String(error);
    }

    _showSavedIndicator(elementId) {
        const el = this._getElement(elementId);
        if (!el) return;
        const target = resolveSavedIndicatorTarget(el);
        if (!target) return;
        const previousTimer = this._savedIndicatorTimers.get(target);
        if (previousTimer) {
            clearTimeout(previousTimer);
        }
        target.classList.remove('setting-save-error');
        delete target.dataset.preferenceError;
        target.classList.remove('setting-saved');
        // Force reflow to restart animation
        void target.offsetWidth;
        target.classList.add('setting-saved');
        const timer = setTimeout(() => {
            target.classList.remove('setting-saved');
            this._savedIndicatorTimers.delete(target);
        }, 1000);
        this._savedIndicatorTimers.set(target, timer);
    }

    async setPrefs(prefs) {
        const savedMode = this._resolveScreenShareReceiveRenderingMode(prefs['features.screenShareReceiveRenderingMode']);
        this._savedScreenShareReceiveRenderingMode = savedMode;
        this._screenShareReceiveRenderingRunMode = this.isScreenShareReceiveRenderingModeSupported(savedMode) ? savedMode : 'video';
        this._scheduleSecondaryPrefsHydration(prefs);

        // Apply log output configuration
        // Default to 'both' during development so errors are visible in DevTools
        this.setLogOutputConfig({
            backend: prefs.backendLogOutput || 'both',
            client: prefs.clientLogOutput || 'both',
            mediasoup: prefs.mediasoupLogOutput || 'both',
            capture: prefs.captureLogOutput || 'both'
        });

        // Send full log config to main process
        if (this.electron.setLogConfig) {
            this.electron.setLogConfig({
                backendSize: normalizeLogSizeInput(prefs.backendLogSize),
                frontendSize: normalizeLogSizeInput(prefs.frontendLogSize),
                captureSize: normalizeLogSizeInput(prefs.captureLogSize),
                mediasoupSize: normalizeLogSizeInput(prefs.mediasoupLogSize),
                captureEnabled: prefs.captureLogLevel === true || prefs.captureLogLevel === 'true',
                backendOutput: prefs.backendLogOutput || 'file'
            });
        }

        // Apply security log level if set
        if (prefs.securityLogLevel && this.electron.setSecurityLogLevel) {
            this.electron.setSecurityLogLevel(prefs.securityLogLevel);
        }

        // Use debug logging when the preference is absent.
        this._applyClientLoggerConfig(
            prefs.clientLogLevel || 'debug',
            prefs.captureLogLevel === true || prefs.captureLogLevel === 'true'
        );

        this._applyScreenShareDiagnosticsPreference(
            prefs['features.screenShareHiddenVideoDiagnostics']
        );
        await this.setScreenShareReceiveRenderingMode(this._screenShareReceiveRenderingRunMode);
        this._applyStreamQualityPreference(prefs[STREAM_QUALITY_PREFERENCE_KEY]);
        this._applyMediaEmbedsClickToLoadPreference(prefs[MEDIA_EMBEDS_CLICK_TO_LOAD_KEY]);
    }

    setupAutoSaveHandlers() {
        if (this._destroyed) {
            throw new Error('[PreferencesManager] Cannot set up handlers after destroy');
        }
        this._removeHandlers('autosave');
        for (const debounced of this._debouncedHandlers) {
            debounced.cancel();
        }
        this._debouncedHandlers.clear();

        // --- Log level selects (immediate save) ---
        this._wireSelect('clientLogLevel', 'clientLogLevel', (val) => {
            this._applyClientLoggerConfig(val, document.getElementById('captureLogLevel')?.value === 'true');
        });
        this._wireSelect('captureLogLevel', 'captureLogLevel', (val) => {
            if (this.electron.setLogConfig) {
                this.electron.setLogConfig(this._buildLogConfig({ captureEnabled: val === 'true' }));
            }
            this._applyClientLoggerConfig(document.getElementById('clientLogLevel')?.value || 'debug', val === 'true');
        });
        this._wireSelect('webrtcLogLevel', 'webrtcLogLevel');
        this._wireSelect('securityLogLevel', 'securityLogLevel', (val) => {
            if (this.electron.setSecurityLogLevel) this.electron.setSecurityLogLevel(val);
        });
        this._wireSelect(
            'screenShareHiddenVideoDiagnostics',
            'features.screenShareHiddenVideoDiagnostics',
            (val) => this._applyScreenShareDiagnosticsPreference(val),
            (el) => el.checked
        );
        this._wireSelect(
            'screenShareReceiveRenderingMode',
            'features.screenShareReceiveRenderingMode',
            async (val) => {
                const result = await this._applyScreenShareReceiveRenderingModePreference(val);
                this._savedScreenShareReceiveRenderingMode = this._resolveScreenShareReceiveRenderingMode(val);
                this._screenShareReceiveRenderingRunMode = this._savedScreenShareReceiveRenderingMode;
                this._showScreenShareReceiveRenderingModeNotice();
                return result;
            },
            undefined,
            {
                preflightFn: (val) => this.assertScreenShareReceiveRenderingModeSupported(
                    this._resolveScreenShareReceiveRenderingMode(val)
                ),
                applyBeforePersist: true,
                createRollbackFn: () => {
                    const previousMode = this.getScreenShareReceiveRenderingMode();
                    const previousSaved = this._savedScreenShareReceiveRenderingMode;
                    const previousRun = this._screenShareReceiveRenderingRunMode;
                    return async () => {
                        await this._applyScreenShareReceiveRenderingModePreference(previousMode);
                        this._savedScreenShareReceiveRenderingMode = previousSaved;
                        this._screenShareReceiveRenderingRunMode = previousRun;
                        this._showScreenShareReceiveRenderingModeNotice();
                    };
                }
            }
        );
        this._wireStreamQualitySelect(
            'screenShareReceiveQuality',
            (value) => ({ quality: value })
        );
        this._wireStreamQualitySelect(
            'screenShareReceiveFps',
            (value) => ({ fps: value })
        );
        this._wireSelect(
            'mediaEmbedsClickToLoad',
            MEDIA_EMBEDS_CLICK_TO_LOAD_KEY,
            (val) => this._applyMediaEmbedsClickToLoadPreference(val),
            (el) => el.checked
        );

        // --- Log output selects (immediate save) ---
        const logOutputApply = () => {
            this.setLogOutputConfig({
                backend: document.getElementById('backendLogOutput')?.value || 'file',
                client: document.getElementById('clientLogOutput')?.value || 'file',
                mediasoup: document.getElementById('mediasoupLogOutput')?.value || 'file',
                capture: document.getElementById('captureLogOutput')?.value || 'file'
            });
        };
        this._wireSelect('backendLogOutput', 'backendLogOutput', logOutputApply);
        this._wireSelect('clientLogOutput', 'clientLogOutput', logOutputApply);
        this._wireSelect('mediasoupLogOutput', 'mediasoupLogOutput', logOutputApply);
        this._wireSelect('captureLogOutput', 'captureLogOutput', logOutputApply);

        // --- Log size number inputs (debounced 1s) ---
        const logSizeApply = () => {
            if (this.electron.setLogConfig) {
                this.electron.setLogConfig(this._buildLogConfig({ captureEnabled: document.getElementById('captureLogLevel')?.value === 'true' }));
            }
        };
        this._wireLogSizeInput('backendLogSize', 'backendLogSize', logSizeApply);
        this._wireLogSizeInput('frontendLogSize', 'frontendLogSize', logSizeApply);
        this._wireLogSizeInput('captureLogSize', 'captureLogSize', logSizeApply);
        this._wireLogSizeInput('mediasoupLogSize', 'mediasoupLogSize', logSizeApply);

        // --- Mic processing selects (immediate save + restart/apply) ---
        const micModeApply = () => {
            this._applyMicProcessingLiveFromUi();
        };

        this._wireSelect('micProcessingMode', 'features.audioProcessing.mode', micModeApply);
        this._wireSelect('micProcessingPreset', 'features.audioProcessing.preset', micModeApply);
        this._wireSelect('micProcessingUseAdvancedBlend', 'features.audioProcessing.useAdvancedBlend', micModeApply, (el) => el.checked);

        // --- Mic sliders (already have live preview; add debounced persist) ---
        const blendEl = document.getElementById('micProcessingAdvancedBlend');
        if (blendEl) {
            const debouncedBlendSave = this._debounce(() => {
                this._runPreferenceSave('features.audioProcessing.advancedBlend', Number(blendEl.value), {
                    elementId: 'micProcessingAdvancedBlend'
                });
            }, 500);
            const blendAutoSaveHandler = () => debouncedBlendSave();
            blendEl.addEventListener('input', blendAutoSaveHandler);
            this._handlers.push({ el: blendEl, event: 'input', fn: blendAutoSaveHandler });
        }

        const gainEl = document.getElementById('micInputGain');
        if (gainEl) {
            const debouncedGainSave = this._debounce(() => {
                this._runPreferenceSave('features.audioProcessing.inputGain', Number(gainEl.value), {
                    elementId: 'micInputGain'
                });
            }, 500);
            const gainAutoSaveHandler = () => debouncedGainSave();
            gainEl.addEventListener('input', gainAutoSaveHandler);
            this._handlers.push({ el: gainEl, event: 'input', fn: gainAutoSaveHandler });
        }

        const outputVolumeEl = document.getElementById('micOutputVolume');
        if (outputVolumeEl) {
            const debouncedOutputVolumeSave = this._debounce(() => {
                this._runPreferenceSave('features.audioProcessing.outputVolume', Number(outputVolumeEl.value), {
                    elementId: 'micOutputVolume'
                });
            }, 500);
            const outputVolumeAutoSaveHandler = () => debouncedOutputVolumeSave();
            outputVolumeEl.addEventListener('input', outputVolumeAutoSaveHandler);
            this._handlers.push({ el: outputVolumeEl, event: 'input', fn: outputVolumeAutoSaveHandler });
        }

        const gateThresholdEl = document.getElementById('micGateThreshold');
        if (gateThresholdEl) {
            const debouncedGateThresholdSave = this._debounce(() => {
                this._runPreferenceSave('features.audioProcessing.gateThresholdDb', Number(gateThresholdEl.value), {
                    elementId: 'micGateThreshold'
                });
            }, 500);
            const gateThresholdAutoSaveHandler = () => debouncedGateThresholdSave();
            gateThresholdEl.addEventListener('input', gateThresholdAutoSaveHandler);
            this._handlers.push({ el: gateThresholdEl, event: 'input', fn: gateThresholdAutoSaveHandler });
        }

        // Set up push-to-talk key binding (with immediate save)
        this.setupPushToTalkKeyBinding();
        this._setupTrayLifecycleControls();
        this._setupMicProcessingControls();
    }

    _wireSelect(elementId, prefKey, applyFn, valueExtractor, options = {}) {
        const el = document.getElementById(elementId);
        if (!el) return;
        const handler = () => {
            const value = typeof valueExtractor === 'function' ? valueExtractor(el) : el.value;
            this._runPreferenceSave(prefKey, value, {
                elementId,
                applyFn: typeof applyFn === 'function' ? () => applyFn(value) : undefined,
                preflightFn: typeof options.preflightFn === 'function'
                    ? () => options.preflightFn(value)
                    : undefined,
                applyBeforePersist: options.applyBeforePersist === true,
                createRollbackFn: options.createRollbackFn
            });
        };
        el.addEventListener('change', handler);
        this._handlers.push({ el, event: 'change', fn: handler });
    }

    _wireStreamQualitySelect(elementId, patchBuilder) {
        const el = document.getElementById(elementId);
        if (!el) return;
        const handler = () => {
            const generation = this._lifecycleGeneration;
            this.setScreenShareReceivePreference(patchBuilder(el.value))
                .then((result) => {
                    if (this._destroyed || generation !== this._lifecycleGeneration) {
                        return;
                    }
                    const streamQuality = normalizeStreamQualityPreferences(result?.streamQualityPreferences);
                    const receiveQualityEl = this._getElement('screenShareReceiveQuality');
                    if (receiveQualityEl) {
                        receiveQualityEl.value = streamQuality.screenWatchReceive.quality;
                    }
                    const receiveFpsEl = this._getElement('screenShareReceiveFps');
                    if (receiveFpsEl) {
                        receiveFpsEl.value = streamQuality.screenWatchReceive.fps;
                    }
                    this._showSavedIndicator(elementId);
                })
                .catch((error) => {
                    this.logger?.client?.error?.('[PreferencesManager] Failed to persist stream quality preference:', error);
                    this._showPreferenceError(elementId, error);
                });
        };
        el.addEventListener('change', handler);
        this._handlers.push({ el, event: 'change', fn: handler });
    }

    _buildLogConfig({ captureEnabled }) {
        return {
            backendSize: normalizeLogSizeInput(document.getElementById('backendLogSize')?.value),
            frontendSize: normalizeLogSizeInput(document.getElementById('frontendLogSize')?.value),
            captureSize: normalizeLogSizeInput(document.getElementById('captureLogSize')?.value),
            mediasoupSize: normalizeLogSizeInput(document.getElementById('mediasoupLogSize')?.value),
            captureEnabled,
            backendOutput: document.getElementById('backendLogOutput')?.value || 'file'
        };
    }

    _wireLogSizeInput(elementId, prefKey, applyFn) {
        const el = document.getElementById(elementId);
        if (!el) return;
        const save = () => {
            el.value = String(normalizeLogSizeInput(el.value));
            this._runPreferenceSave(prefKey, el.value, { elementId, applyFn });
        };
        const handler = this._debounce(save, 1000);
        el.addEventListener('change', handler);
        this._handlers.push({ el, event: 'change', fn: handler });
    }

    setupPushToTalkKeyBinding() {
        const pushToTalkKeyInput = document.getElementById('pushToTalkKey');
        const pushToTalkKeyClear = document.getElementById('pushToTalkKeyClear');
        const statusElement = document.getElementById('pushToTalkStatus');

        // Track current key configuration
        this.currentPushToTalkKey = null;
        this.isCapturingKey = false;

        if (pushToTalkKeyInput) {
            // Key capture for push-to-talk binding
            this._pttClickHandler = () => {
                if (this.isCapturingKey) return;

                this.isCapturingKey = true;
                pushToTalkKeyInput.placeholder = 'Press any key or mouse button...';
                pushToTalkKeyInput.focus();
                this._replaceElementChildren(
                    statusElement,
                    this._createStatusText('Listening for key or mouse button...', 'var(--primary-color, #007acc)')
                );

                this.logger?.client.debug('[PreferencesManager] Started key capture for push-to-talk');
            };
            pushToTalkKeyInput.addEventListener('click', this._pttClickHandler);
            this._handlers.push({ el: pushToTalkKeyInput, event: 'click', fn: this._pttClickHandler });

            // Capture keyboard keys
            this._pttKeydownHandler = (event) => {
                if (!this.isCapturingKey) return;

                event.preventDefault();
                const keyCode = event.which || event.keyCode;
                const keyName = event.code || event.key;

                this.currentPushToTalkKey = {
                    keyType: 'keyboard',
                    keyCode: keyCode,
                    keyName: keyName
                };

                this._finalizePushToTalkCapture(pushToTalkKeyInput, this.currentPushToTalkKey);

                this.logger?.client.debug('[PreferencesManager] Push-to-talk key captured:', this.currentPushToTalkKey);
            };
            pushToTalkKeyInput.addEventListener('keydown', this._pttKeydownHandler);
            this._handlers.push({ el: pushToTalkKeyInput, event: 'keydown', fn: this._pttKeydownHandler });

            // Capture mouse buttons (mousedown for better detection)
            this._pttMousedownHandler = (event) => {
                if (!this.isCapturingKey) return;
                if (event.button === 0) return; // Ignore left click (used for focus)

                event.preventDefault();
                const domButton = event.button;

                // Map DOM button numbers to C++ addon button numbers
                // DOM: 0=Left, 1=Middle, 2=Right, 3=Back(X1), 4=Forward(X2)
                // C++: 1=Left, 2=Right, 3=Middle, 4=X1, 5=X2
                const buttonMapping = { 1: 3, 2: 2, 3: 4, 4: 5 }; // DOM -> C++
                const cppButton = buttonMapping[domButton];

                const buttonNames = { 1: 'Middle', 2: 'Right', 3: 'Back (X1)', 4: 'Forward (X2)' };
                const buttonName = buttonNames[domButton] || `Button${domButton}`;

                if (cppButton) {
                    this.currentPushToTalkKey = {
                        keyType: 'mouse',
                        keyCode: cppButton,  // Use C++ addon button number
                        keyName: buttonName
                    };
                } else {
                    this.logger?.client.warn('[PreferencesManager] Unsupported mouse button:', domButton);
                    return;
                }

                this._finalizePushToTalkCapture(pushToTalkKeyInput, this.currentPushToTalkKey);

                this.logger?.client.debug('[PreferencesManager] Push-to-talk mouse button captured:', this.currentPushToTalkKey);
            };
            pushToTalkKeyInput.addEventListener('mousedown', this._pttMousedownHandler);
            this._handlers.push({ el: pushToTalkKeyInput, event: 'mousedown', fn: this._pttMousedownHandler });

            if (this.electron?.onAppCommand && !this._pttAppCommandCleanup) {
                this._pttAppCommandCleanup = this.electron.onAppCommand((payload) => {
                    if (!this.isCapturingKey) return;

                    const command = String(payload?.command || '').trim().toLowerCase();
                    const appCommandToMouseBinding = {
                        'browser-backward': { keyType: 'mouse', keyCode: 4, keyName: 'Back (X1)' },
                        'browser-forward': { keyType: 'mouse', keyCode: 5, keyName: 'Forward (X2)' }
                    };
                    const binding = appCommandToMouseBinding[command];
                    if (!binding) return;

                    this.currentPushToTalkKey = binding;
                    this._finalizePushToTalkCapture(pushToTalkKeyInput, this.currentPushToTalkKey);

                    this.logger?.client.debug('[PreferencesManager] Push-to-talk app-command mouse button captured:', this.currentPushToTalkKey);
                });
            }
        }

        if (pushToTalkKeyClear) {
            this._pttClearHandler = () => {
                if (pushToTalkKeyInput) {
                    pushToTalkKeyInput.value = '';
                    this.currentPushToTalkKey = null;

                    // Immediately persist null key
                    this._persistPushToTalkKey(null);

                    this.logger?.client.debug('[PreferencesManager] Push-to-talk key cleared');
                }
            };
            pushToTalkKeyClear.addEventListener('click', this._pttClearHandler);
            this._handlers.push({ el: pushToTalkKeyClear, event: 'click', fn: this._pttClearHandler });
        }

        // Load existing key configuration
        this.loadPushToTalkKey();
    }

    _finalizePushToTalkCapture(pushToTalkKeyInput, keyConfig) {
        if (!pushToTalkKeyInput || !keyConfig) return;

        const keyTypeStr = keyConfig.keyType === 'mouse' ? 'Mouse' : 'Keyboard';
        pushToTalkKeyInput.value = `${keyTypeStr}: ${keyConfig.keyName}`;
        pushToTalkKeyInput.placeholder = 'Click to capture key/mouse button';
        pushToTalkKeyInput.blur();
        this.isCapturingKey = false;

        // Immediately persist and activate
        this._persistPushToTalkKey(keyConfig);
    }

    _displayPushToTalkConfiguration(result) {
        this.currentPushToTalkKey = result.binding;
        const input = document.getElementById('pushToTalkKey');
        const statusElement = document.getElementById('pushToTalkStatus');
        if (input) {
            const binding = result.binding;
            input.value = binding ? `${binding.keyType === 'mouse' ? 'Mouse' : 'Keyboard'}: ${binding.keyName}` : '';
        }
        if (statusElement) {
            const pending = result.bindingState === 'pending';
            const text = pending
                ? `Push-to-talk will turn ${result.binding ? 'on' : 'off'} when the key helper restarts.`
                : result.success
                    ? result.binding ? 'Key configured and active' : 'No key configured'
                    : `Activation failed: ${result.error}`;
            const color = pending || (result.success && !result.binding)
                ? 'var(--secondary-color)'
                : result.success ? 'var(--status-online)' : 'var(--status-offline)';
            this._replaceElementChildren(statusElement, this._createStatusText(text, color));
        }
    }

    async _persistPushToTalkKey(keyConfig) {
        let result;
        try {
            result = normalizePushToTalkConfigurationResult(await this.electron.setPushToTalkKey(keyConfig));
        } catch (error) {
            this.logger?.client.warn('[PreferencesManager] Push-to-talk activation threw:', error);
            result = createPushToTalkConfigurationFailure(error);
        }
        const pushToTalkManager = this.getPushToTalkManager();
        if (pushToTalkManager) {
            result = await pushToTalkManager.updateConfiguration(keyConfig, {
                nativeAlreadyConfigured: true,
                nativeResult: result
            });
        }
        this._displayPushToTalkConfiguration(result);
        if (result.bindingState === 'pending') {
            this.logger?.client.debug('[PreferencesManager] Push-to-talk change pending helper restart:', result.binding);
        } else if (!result.success) {
            this.logger?.client.warn('[PreferencesManager] Push-to-talk activation failed:', result);
        } else {
            this.logger?.client.debug('[PreferencesManager] Push-to-talk key persisted:', result.binding);
        }
        return result;
    }

    async loadPushToTalkKey() {
        const pushToTalkManager = this.getPushToTalkManager();
        let result;
        let pushToTalkKey;
        try {
            const preferences = await this.electron.getAllPreferences();
            pushToTalkKey = preferences.pushToTalkKey ?? null;
        } catch (error) {
            this.logger?.client.warn('[PreferencesManager] Error loading push-to-talk key:', error);
            result = createPushToTalkConfigurationFailure(error);
        }
        if (pushToTalkManager) {
            result = result
                ? await pushToTalkManager.updateConfiguration(null, { nativeAlreadyConfigured: true, nativeResult: result })
                : await pushToTalkManager.updateConfiguration(pushToTalkKey);
        } else if (!result) {
            return await this._persistPushToTalkKey(pushToTalkKey);
        }
        this._displayPushToTalkConfiguration(result);
        return result;
    }

    _loadTrayLifecyclePrefs(prefs = {}) {
        const groupEl = this._getElement('trayLifecycleGroup');
        if (!groupEl) return;

        // Only show on Windows
        const isWindows = this.electron?.platform === 'win32';
        if (!isWindows) return;

        groupEl.style.display = '';

        const enabledEl = this._getElement('trayLifecycleEnabled');
        const closeEl = this._getElement('trayCloseToTray');
        const minimizeEl = this._getElement('trayMinimizeToTray');

        const featureEnabled = prefs['features.windowsTrayLifecycle'] === true
            || prefs['features.windowsTrayLifecycle'] === 'true';
        const closeToTray = prefs['features.windowsTrayLifecycle.closeToTray'] === true
            || prefs['features.windowsTrayLifecycle.closeToTray'] === 'true';
        const minimizeToTray = prefs['features.windowsTrayLifecycle.minimizeToTray'] === true
            || prefs['features.windowsTrayLifecycle.minimizeToTray'] === 'true';

        if (enabledEl) enabledEl.checked = featureEnabled;
        if (closeEl) {
            closeEl.checked = closeToTray;
            closeEl.disabled = !featureEnabled;
        }
        if (minimizeEl) {
            minimizeEl.checked = minimizeToTray;
            minimizeEl.disabled = !featureEnabled;
        }
    }

    _setupTrayLifecycleControls() {
        const enabledEl = document.getElementById('trayLifecycleEnabled');
        const closeEl = document.getElementById('trayCloseToTray');
        const minimizeEl = document.getElementById('trayMinimizeToTray');

        if (enabledEl) {
            this._trayEnabledHandler = () => {
                const enabled = enabledEl.checked;
                if (closeEl) closeEl.disabled = !enabled;
                if (minimizeEl) minimizeEl.disabled = !enabled;
                if (!enabled) {
                    if (closeEl) closeEl.checked = false;
                    if (minimizeEl) minimizeEl.checked = false;
                }
                this._saveTrayLifecyclePrefs().catch((error) => {
                    this.logger?.client?.error?.('[PreferencesManager] Failed to save tray lifecycle preferences:', error);
                    this._showPreferenceError('trayLifecycleEnabled', error);
                });
            };
            enabledEl.addEventListener('change', this._trayEnabledHandler);
            this._handlers.push({ el: enabledEl, event: 'change', fn: this._trayEnabledHandler });
        }

        if (closeEl) {
            this._trayCloseHandler = () => {
                this._saveTrayLifecyclePrefs().catch((error) => {
                    this.logger?.client?.error?.('[PreferencesManager] Failed to save close-to-tray preference:', error);
                    this._showPreferenceError('trayCloseToTray', error);
                });
            };
            closeEl.addEventListener('change', this._trayCloseHandler);
            this._handlers.push({ el: closeEl, event: 'change', fn: this._trayCloseHandler });
        }

        if (minimizeEl) {
            this._trayMinimizeHandler = () => {
                this._saveTrayLifecyclePrefs().catch((error) => {
                    this.logger?.client?.error?.('[PreferencesManager] Failed to save minimize-to-tray preference:', error);
                    this._showPreferenceError('trayMinimizeToTray', error);
                });
            };
            minimizeEl.addEventListener('change', this._trayMinimizeHandler);
            this._handlers.push({ el: minimizeEl, event: 'change', fn: this._trayMinimizeHandler });
        }
    }

    async _saveTrayLifecyclePrefs() {
        const enabledEl = document.getElementById('trayLifecycleEnabled');
        if (!enabledEl) return;

        const isWindows = this.electron?.platform === 'win32';
        if (!isWindows) return;

        const closeEl = document.getElementById('trayCloseToTray');
        const minimizeEl = document.getElementById('trayMinimizeToTray');

        const enabled = enabledEl.checked;
        const closeToTray = enabled && closeEl ? closeEl.checked : false;
        const minimizeToTray = enabled && minimizeEl ? minimizeEl.checked : false;

        await this._queuePreferenceSave('features.windowsTrayLifecycle', enabled, {
            elementId: 'trayLifecycleEnabled'
        });
        await this._queuePreferenceSave('features.windowsTrayLifecycle.closeToTray', closeToTray);
        await this._queuePreferenceSave('features.windowsTrayLifecycle.minimizeToTray', minimizeToTray);
        this.logger?.client.debug('[PreferencesManager] Tray lifecycle prefs saved:', {
            enabled, closeToTray, minimizeToTray
        });
    }

    _loadMicProcessingPrefs(prefs = {}) {
        const modeEl = this._getElement('micProcessingMode');
        const presetEl = this._getElement('micProcessingPreset');
        const useAdvancedEl = this._getElement('micProcessingUseAdvancedBlend');
        const blendEl = this._getElement('micProcessingAdvancedBlend');
        const gainEl = this._getElement('micInputGain');
        const gainValueEl = this._getElement('micInputGainValue');
        const outputVolumeEl = this._getElement('micOutputVolume');
        const outputVolumeValueEl = this._getElement('micOutputVolumeValue');
        const gateThresholdEl = this._getElement('micGateThreshold');
        const gateThresholdValueEl = this._getElement('micGateThresholdValue');

        const mode = prefs['features.audioProcessing.mode'];
        const preset = prefs['features.audioProcessing.preset'];
        const useAdvancedBlend = prefs['features.audioProcessing.useAdvancedBlend'];
        const advancedBlend = prefs['features.audioProcessing.advancedBlend'];
        const inputGain = prefs['features.audioProcessing.inputGain'];
        const outputVolume = prefs['features.audioProcessing.outputVolume'];
        const gateThresholdDb = prefs['features.audioProcessing.gateThresholdDb'];

        if (modeEl) {
            const allowedModes = ['raw', 'native', 'native-dtln-light', 'rnnoise', 'dtln', 'dtln-optimized'];
            modeEl.value = allowedModes.includes(mode) ? mode : 'dtln-optimized';
        }
        if (presetEl) presetEl.value = ['low', 'medium', 'high'].includes(preset) ? preset : 'high';
        if (useAdvancedEl) useAdvancedEl.checked = useAdvancedBlend === true;

        if (blendEl) {
            if (useAdvancedBlend === true && Number.isFinite(Number(advancedBlend))) {
                blendEl.value = String(Math.max(0, Math.min(1, Number(advancedBlend))));
            } else {
                blendEl.value = '0.5';
            }
        }

        if (gainEl) {
            const gainVal = Number.isFinite(Number(inputGain))
                ? Math.max(-12, Math.min(24, Number(inputGain)))
                : 0;
            gainEl.value = String(gainVal);
        }
        if (gainValueEl && gainEl) {
            const g = Number(gainEl.value);
            gainValueEl.textContent = `${g > 0 ? '+' : ''}${g} dB`;
        }
        if (outputVolumeEl) {
            const volumeVal = Number.isFinite(Number(outputVolume))
                ? Math.max(0, Math.min(200, Number(outputVolume)))
                : 100;
            outputVolumeEl.value = String(volumeVal);
        }
        if (outputVolumeValueEl && outputVolumeEl) {
            outputVolumeValueEl.textContent = `${Number(outputVolumeEl.value)}%`;
        }
        if (gateThresholdEl) {
            const gateVal = Number.isFinite(Number(gateThresholdDb))
                ? Math.max(-80, Math.min(-20, Number(gateThresholdDb)))
                : -50;
            gateThresholdEl.value = String(gateVal);
        }
        if (gateThresholdValueEl && gateThresholdEl) {
            gateThresholdValueEl.textContent = `${Number(gateThresholdEl.value)} dB`;
        }

        this._updateMicProcessingAdvancedVisibility();
    }

    _collectMicProcessingPrefs() {
        const modeEl = document.getElementById('micProcessingMode');
        const presetEl = document.getElementById('micProcessingPreset');
        const useAdvancedEl = document.getElementById('micProcessingUseAdvancedBlend');
        const blendEl = document.getElementById('micProcessingAdvancedBlend');
        const gainEl = document.getElementById('micInputGain');
        const outputVolumeEl = document.getElementById('micOutputVolume');
        const gateThresholdEl = document.getElementById('micGateThreshold');

        const mode = modeEl ? modeEl.value : 'dtln-optimized';

        return {
            enabled: mode !== 'raw',
            mode,
            preset: presetEl ? presetEl.value : 'high',
            useAdvancedBlend: useAdvancedEl ? useAdvancedEl.checked : false,
            advancedBlend: (useAdvancedEl && useAdvancedEl.checked && blendEl) ? Number(blendEl.value) : null,
            inputGain: gainEl && Number.isFinite(Number(gainEl.value)) ? Number(gainEl.value) : 0,
            outputVolume: outputVolumeEl && Number.isFinite(Number(outputVolumeEl.value)) ? Number(outputVolumeEl.value) : 100,
            gateThresholdDb: gateThresholdEl && Number.isFinite(Number(gateThresholdEl.value)) ? Number(gateThresholdEl.value) : -50
        };
    }

    async _applyMicProcessingLiveFromUi() {
        const prefs = this._collectMicProcessingPrefs();
        await this._queuePreferenceSave('features.audioProcessing.enabled', prefs.mode !== 'raw', {
            elementId: 'micProcessingMode'
        });
        const runtimeConfig = this._buildMicProcessingRuntimeConfig(prefs);
        await this._applyMicProcessingRuntimeAndLoopback(runtimeConfig);
    }

    _runMicProcessingLiveFromUi() {
        this._applyMicProcessingLiveFromUi().catch((error) => {
            this.logger?.client?.warn('[PreferencesManager] Failed to apply mic processing live update:', error);
            this._showPreferenceError('micProcessingMode', error);
        });
    }

    _setupMicProcessingControls() {
        const modeEl = document.getElementById('micProcessingMode');
        const blendEl = document.getElementById('micProcessingAdvancedBlend');
        const useAdvancedEl = document.getElementById('micProcessingUseAdvancedBlend');
        const gainEl = document.getElementById('micInputGain');
        const gainValueEl = document.getElementById('micInputGainValue');
        const outputVolumeEl = document.getElementById('micOutputVolume');
        const outputVolumeValueEl = document.getElementById('micOutputVolumeValue');
        const gateThresholdEl = document.getElementById('micGateThreshold');
        const gateThresholdValueEl = document.getElementById('micGateThresholdValue');

        const visibilityHandler = () => this._updateMicProcessingAdvancedVisibility();
        const modeChangeHandler = () => {
            this._updateMicProcessingAdvancedVisibility();
        };
        if (modeEl) {
            modeEl.addEventListener('change', modeChangeHandler);
            this._handlers.push({ el: modeEl, event: 'change', fn: modeChangeHandler });
        }
        if (useAdvancedEl) {
            useAdvancedEl.addEventListener('change', visibilityHandler);
            this._handlers.push({ el: useAdvancedEl, event: 'change', fn: visibilityHandler });
        }

        if (blendEl) {
            this._blendInputHandler = () => {
                this._runMicProcessingLiveFromUi();
            };
            blendEl.addEventListener('input', this._blendInputHandler);
            this._handlers.push({ el: blendEl, event: 'input', fn: this._blendInputHandler });
        }

        if (gainEl && gainValueEl) {
            this._gainInputHandler = () => {
                const g = Number(gainEl.value);
                gainValueEl.textContent = `${g > 0 ? '+' : ''}${g} dB`;
                this._runMicProcessingLiveFromUi();
            };
            gainEl.addEventListener('input', this._gainInputHandler);
            this._handlers.push({ el: gainEl, event: 'input', fn: this._gainInputHandler });
        }

        if (outputVolumeEl && outputVolumeValueEl) {
            this._outputVolumeInputHandler = () => {
                outputVolumeValueEl.textContent = `${Number(outputVolumeEl.value)}%`;
                this._runMicProcessingLiveFromUi();
            };
            outputVolumeEl.addEventListener('input', this._outputVolumeInputHandler);
            this._handlers.push({ el: outputVolumeEl, event: 'input', fn: this._outputVolumeInputHandler });
        }

        if (gateThresholdEl && gateThresholdValueEl) {
            this._gateThresholdInputHandler = () => {
                gateThresholdValueEl.textContent = `${Number(gateThresholdEl.value)} dB`;
                this._runMicProcessingLiveFromUi();
            };
            gateThresholdEl.addEventListener('input', this._gateThresholdInputHandler);
            this._handlers.push({ el: gateThresholdEl, event: 'input', fn: this._gateThresholdInputHandler });
        }

        this._updateMicProcessingAdvancedVisibility();
    }

    _updateMicProcessingAdvancedVisibility() {
        const groupEl = document.getElementById('micProcessingAdvancedGroup');
        const blendGroupEl = document.getElementById('micProcessingAdvancedBlendGroup');
        const modeEl = document.getElementById('micProcessingMode');
        const useAdvancedEl = document.getElementById('micProcessingUseAdvancedBlend');

        if (!groupEl) return;

        const mode = modeEl ? modeEl.value : 'dtln-optimized';
        const useAdvanced = useAdvancedEl ? useAdvancedEl.checked : false;
        const showAdvanced = ['dtln', 'dtln-optimized', 'native-dtln-light'].includes(mode);

        groupEl.style.display = showAdvanced ? '' : 'none';
        if (blendGroupEl) {
            blendGroupEl.style.display = showAdvanced && useAdvanced ? '' : 'none';
        }
    }

    _buildMicProcessingRuntimeConfig(micProcessingPrefs = {}) {
        return {
            enabled: micProcessingPrefs?.enabled,
            mode: micProcessingPrefs?.mode,
            preset: micProcessingPrefs?.preset,
            advancedBlend: micProcessingPrefs?.useAdvancedBlend ? micProcessingPrefs?.advancedBlend : null,
            inputGain: micProcessingPrefs?.inputGain ?? 0,
            outputVolume: micProcessingPrefs?.outputVolume ?? 100,
            gateThresholdDb: micProcessingPrefs?.gateThresholdDb ?? -50
        };
    }

    async _applyMicProcessingRuntimeAndLoopback(runtimeConfig) {
        await this._applyMicProcessingRuntime(runtimeConfig);
        await this._updateLoopbackPipelineLive(runtimeConfig);
    }

    async _applyMicProcessingRuntime(runtimeConfig) {
        const roomClient = this.getActiveVoiceSession();
        if (roomClient?.updateMicProcessingSettings) {
            await roomClient.updateMicProcessingSettings(runtimeConfig);
        } else if (roomClient?.audioProducer?.updateMicProcessingSettings) {
            await roomClient.audioProducer.updateMicProcessingSettings(runtimeConfig);
        }
    }

    async _updateLoopbackPipelineLive(runtimeConfig = null) {
        const loopbackManager = typeof this.getLoopbackManager === 'function' ? this.getLoopbackManager() : null;
        if (!loopbackManager?.isActive || !loopbackManager?.updateLoopbackProcessingConfig) return;

        const resolvedRuntimeConfig = runtimeConfig || this._buildMicProcessingRuntimeConfig(this._collectMicProcessingPrefs());
        await loopbackManager.updateLoopbackProcessingConfig(resolvedRuntimeConfig);
    }

    /**
     * Initialize log storage path UI and event handlers.
     */
    async initLogStoragePath(savedPath) {
        const generation = ++this._logStorageGeneration;
        this._removeHandlers('log-storage');
        this._removeHandlers('log-storage-note');
        const pathInput = this._getElement('logStoragePath');
        const browseBtn = this._getElement('logStoragePathBrowse');
        const resetBtn = this._getElement('logStoragePathReset');
        const noteEl = this._getElement('logStoragePathNote');

        if (!pathInput) return;

        // Store the original path for comparison
        this._originalLogStoragePath = savedPath || null;
        this._pendingLogStoragePath = savedPath || null;

        // Get default path for display
        let defaultPath = '';
        if (this.electron?.getDefaultLogPath) {
            try {
                defaultPath = await this.electron.getDefaultLogPath();
            } catch (e) {
                this.logger?.client?.warn('[PreferencesManager] Could not get default log path:', e);
            }
        }
        if (this._destroyed || generation !== this._logStorageGeneration) {
            return;
        }

        // Display current path or default
        if (savedPath) {
            pathInput.value = savedPath;
            pathInput.placeholder = `Default: ${defaultPath}`;
        } else {
            pathInput.value = '';
            pathInput.placeholder = defaultPath || 'Default location';
        }

        // Browse button handler — auto-save on selection
        if (browseBtn) {
            const browseHandler = () => {
                this.electron.selectLogStorageDirectory()
                    .then((result) => {
                        if (this._destroyed || generation !== this._logStorageGeneration) {
                            return;
                        }
                        if (result.selected) {
                            pathInput.value = result.path;
                            this._pendingLogStoragePath = result.path;
                            this._updateLogPathNote(noteEl, result.path !== this._originalLogStoragePath);
                        }
                    })
                    .catch((error) => {
                        this.logger?.client?.error?.('[PreferencesManager] Failed to select log storage directory:', error);
                        this._showPreferenceError('logStoragePath', error);
                    });
            };
            this._bindHandler(browseBtn, 'click', browseHandler, 'log-storage');
        }

        // Reset button handler — auto-save on reset
        if (resetBtn) {
            const resetHandler = () => {
                this.electron.resetLogStorageDirectory()
                    .then(() => {
                        if (this._destroyed || generation !== this._logStorageGeneration) {
                            return;
                        }
                        pathInput.value = '';
                        pathInput.placeholder = defaultPath || 'Default location';
                        this._pendingLogStoragePath = null;
                        this._updateLogPathNote(noteEl, this._originalLogStoragePath !== null);
                    })
                    .catch((error) => {
                        this.logger?.client?.error?.('[PreferencesManager] Failed to reset log storage directory:', error);
                        this._showPreferenceError('logStoragePath', error);
                    });
            };
            this._bindHandler(resetBtn, 'click', resetHandler, 'log-storage');
        }
    }

    /**
     * Update the note below log path field to show restart required.
     */
    _updateLogPathNote(noteEl, pathChanged) {
        if (!noteEl) return;
        this._removeHandlers('log-storage-note');

        if (pathChanged) {
            const status = document.createElement('span');
            status.textContent = 'Log path changed - restart required.';
            status.style.color = 'var(--status-connecting, #f59e0b)';

            const restartBtn = document.createElement('button');
            restartBtn.id = 'logStoragePathRestart';
            restartBtn.className = 'secondary';
            restartBtn.style.marginLeft = '8px';
            restartBtn.style.fontSize = '12px';
            restartBtn.textContent = 'Restart Now';
            const generation = this._logStorageGeneration;
            const restartHandler = () => {
                if (typeof this.electron?.requestAppRestart !== 'function') {
                    return;
                }
                Promise.resolve(this.electron.requestAppRestart())
                    .then(() => {
                        if (this._destroyed || generation !== this._logStorageGeneration) {
                            return;
                        }
                    })
                    .catch((error) => {
                        this.logger?.client?.error?.('[PreferencesManager] Failed to restart after log path change:', error);
                        this._showPreferenceError('logStoragePath', error);
                    });
            };
            this._bindHandler(restartBtn, 'click', restartHandler, 'log-storage-note');

            this._replaceElementChildren(noteEl, status, restartBtn);
        } else {
            const note = document.createElement('span');
            note.textContent = 'Changes require app restart to take effect.';
            note.style.color = 'var(--secondary-color, #666)';
            this._replaceElementChildren(noteEl, note);
        }
    }

    /**
     * Get the pending log storage path for saving.
     */
    getLogStoragePath() {
        return this._pendingLogStoragePath;
    }

    /**
     * Remove all stored event listeners for cleanup.
     * Called by the Client V2 runtime manager owner during shutdown.
     */
    destroy() {
        if (this._destroyed) {
            return;
        }
        const drained = this.closePreferenceAdmission();
        this._destroyed = true;
        this._lifecycleGeneration += 1;
        this._logStorageGeneration += 1;
        this._pendingSecondaryPrefs = null;
        this._secondaryPrefsHydrationScheduled = false;
        if (typeof this._pttAppCommandCleanup === 'function') {
            try { this._pttAppCommandCleanup(); } catch (_) {}
            this._pttAppCommandCleanup = null;
        }
        this._removeHandlers();
        for (const debounced of this._debouncedHandlers) {
            debounced.cancel();
        }
        this._debouncedHandlers.clear();
        for (const timer of this._savedIndicatorTimers.values()) {
            clearTimeout(timer);
        }
        this._savedIndicatorTimers.clear();
        return drained.then((outcome) => {
            if (outcome.disposition === 'failed') {
                throw new Error(`Preference saves failed during shutdown: ${outcome.failedKeys.join(', ')}`);
            }
        });
    }
}

export default PreferencesManager;

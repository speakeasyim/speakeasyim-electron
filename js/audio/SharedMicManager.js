import { createOwnerScope } from '../client-v2/shared/createOwnerScope.js';
import { mediaResult, runMediaCommand, reportOwnerFailure, captureDeviceRefusal } from '../mediasoup/voiceOwnerResults.js';
import { AudioQualityDiagnosticsRecorder } from './AudioQualityDiagnosticsRecorder.js';

function resolveCaptureIntent(options, getAudioDeviceManager) {
    if (typeof options.inputDeviceId === 'string') {
        return Object.freeze({ requestedDeviceId: options.inputDeviceId, effectiveDeviceId: options.inputDeviceId, explicit: true });
    }
    return Object.freeze({ ...getAudioDeviceManager().resolveCaptureInputDevice(), explicit: false });
}

function resolveActualInputDeviceId(rawTrack, requestedInputDeviceId) {
    const trackDeviceId = rawTrack.getSettings?.().deviceId;
    if (trackDeviceId) {
        return trackDeviceId;
    }
    if (requestedInputDeviceId) {
        return requestedInputDeviceId;
    }
    return '';
}

function isNativeCaptureMode(mode) {
    return mode === 'native' || mode === 'native-dtln-light';
}

const VALID_SHARED_MIC_OWNERS = Object.freeze(new Set([
    'room',
    'loopback',
    'audio-quality-diagnostics'
]));

function buildVoiceAudioConstraints({ inputDeviceId, processingConfig }) {
    const mode = processingConfig?.enabled === false ? 'raw' : processingConfig?.mode;
    const enableNativeProcessing = isNativeCaptureMode(mode);
    const audioConstraints = {
        echoCancellation: enableNativeProcessing,
        noiseSuppression: enableNativeProcessing,
        autoGainControl: enableNativeProcessing,
        channelCount: 1,
        sampleRate: { ideal: 48000 }
    };

    if (inputDeviceId && inputDeviceId !== 'default') {
        audioConstraints.deviceId = { exact: inputDeviceId };
    }

    return audioConstraints;
}

export class SharedMicManager {
    constructor(dependencies = {}) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('SharedMicManager requires a dependencies object');
        }

        const requiredFunctions = [
            'getAudioDeviceManager',
            'dispatchGlobalEvent',
            'getMicProcessingPipelineClass',
            'getMicProcessingConfigApi',
            'getMicProcessingWorkletUrl',
            'loadMicProcessingWasmBinary',
            'getAudioMonitoringWorkletUrl'
        ];

        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`SharedMicManager requires function dependency: ${fnName}`);
            }
        }

        this.logger = dependencies.logger;
        this.getAudioDeviceManager = dependencies.getAudioDeviceManager;
        this.dispatchGlobalEvent = dependencies.dispatchGlobalEvent;
        this.getMicProcessingPipelineClass = dependencies.getMicProcessingPipelineClass;
        this.getMicProcessingConfigApi = dependencies.getMicProcessingConfigApi;
        this.getMicProcessingWorkletUrl = dependencies.getMicProcessingWorkletUrl;
        this.loadMicProcessingWasmBinary = dependencies.loadMicProcessingWasmBinary;
        this.getAudioMonitoringWorkletUrl = dependencies.getAudioMonitoringWorkletUrl;

        this.audioContext = null;
        this.audioWorkletNode = null;
        this._nullGain = null;
        this._monitorSourceNode = null;
        this._monitorStream = null;
        this._monitor = null;
        this._monitors = new Set();
        this._cloneOwners = new WeakMap();
        this._physicalStateOwner = null;
        this._serviceOwner = createOwnerScope({ name: 'shared-microphone', onLateDisposal: event => {
            if (event.failure) this._reportFailure(event.failure);
        } });
        this._audioGraphOwner = this._serviceOwner.scope.child('monitoring-graph', { stop: () => {
            const errors = [];
            for (const node of [this.audioWorkletNode, this._nullGain]) {
                try { node?.disconnect(); } catch (error) { errors.push(error); }
            }
            if (this.audioWorkletNode?.port) this.audioWorkletNode.port.onmessage = null;
            if (errors.length) throw new AggregateError(errors, 'Microphone monitoring graph stop failed');
        } });
        this._audioGraphOwner.scope.adopt('audio-context', this, service => service.audioContext?.close());
        this._workletLoading = null;

        this._micStream = null;
        this._rawTrack = null;
        this._activeTrack = null;
        this._pipeline = null;
        this._producerTransmitting = true;
        this._loopbackProcessingActive = false;
        this._destroying = false;
        this._trackVersion = 0;
        this._activeRawTrackEndedHandler = null;

        this._owners = new Map();
        this._trackListeners = new Set();
        this._levelListeners = new Set();
        this._diagnosticsRecorder = null;
        this._diagnosticCleanups = new Set();

        this._processingConfig = this._normalizeProcessingConfig();
        this._lastCaptureConstraints = null;
        this._inputDeviceId = '';
        this._capture = Object.freeze({ state: 'idle', requestedDeviceId: '', effectiveDeviceId: '', errorName: null });
        this._status = this._buildStatusPatch({
            effectiveMode: this._effectiveMode(this._processingConfig),
            processingEngine: this._processingEngine(this._processingConfig),
            resamplerMode: this._resamplerMode(this._processingConfig),
            healthy: false
        });

        this._reconfigureLock = Promise.resolve();
        this._meterSmoothing = 0.6;
        this._meterLevel = 0;

    }

    isActive() {
        return this._owners.size > 0;
    }

    hasOwner(owner) {
        return this._owners.has(String(owner || '').trim());
    }

    getTrackVersion() {
        return this._trackVersion;
    }

    getCurrentDeviceId() {
        return this._inputDeviceId || this._capture.effectiveDeviceId;
    }

    getCaptureState() {
        return this._capture;
    }

    _publishCapture(next) {
        this._capture = next;
        try {
            this.dispatchGlobalEvent(new CustomEvent('microphone-capture-changed', { detail: next }));
        } catch (error) {
            this.logger?.client?.warn?.('[SharedMicManager] Failed to dispatch microphone-capture-changed event:', error);
        }
    }

    getAppliedTrackSettings() {
        const track = this._rawTrack;
        if (!track?.getSettings) {
            return {};
        }

        try {
            return track.getSettings();
        } catch (_) {
            return {};
        }
    }

    getStatus() {
        return {
            ...this._status,
            config: { ...this._processingConfig }
        };
    }

    setTransmitting(transmitting) {
        if (typeof transmitting !== 'boolean') {
            throw new Error('SharedMicManager.setTransmitting() requires a boolean');
        }
        this._producerTransmitting = transmitting;
        this._syncPipelineTransmitting();
    }

    setLoopbackProcessingActive(active) {
        if (typeof active !== 'boolean') {
            throw new Error('SharedMicManager.setLoopbackProcessingActive() requires a boolean');
        }
        this._loopbackProcessingActive = active;
        this._syncPipelineTransmitting();
    }

    getDebugInfo() {
        return {
            isActive: this.isActive(),
            owners: Array.from(this._owners.keys()),
            ownerCounts: Object.fromEntries(this._owners.entries()),
            deviceId: this.getCurrentDeviceId(),
            trackVersion: this._trackVersion,
            hasAudioContext: !!this.audioContext,
            hasPipeline: !!this._pipeline,
            micProcessing: this.getStatus()
        };
    }



    createTransmitPreviewTrack() {
        return this._createActiveTrackClone();
    }

    _createActiveTrackClone() {
        if (!this._activeTrack) {
            return null;
        }

        const clone = this._activeTrack.clone();
        try {
            clone.enabled = this._activeTrack.enabled !== false;
            return clone;
        } catch (error) {
            try { clone.stop(); } catch (stopError) { throw new AggregateError([error, stopError], 'Microphone clone creation and cleanup failed'); }
            throw error;
        }
    }

    _createDiagnosticTap(stageName, taps) {
        const normalizedStageName = String(stageName || '').trim();
        let sourceTrack = null;

        if (normalizedStageName === 'raw-capture') {
            sourceTrack = this._rawTrack;
        } else if (normalizedStageName === 'processed-pre-encoder') {
            sourceTrack = this._activeTrack;
        } else {
            throw new Error(`Unsupported shared mic diagnostic tap: ${normalizedStageName || '(empty)'}`);
        }

        if (!sourceTrack) {
            return null;
        }

        const clone = sourceTrack.clone();
        taps.push(clone);
        clone.enabled = sourceTrack.enabled !== false;
        return clone;
    }

    registerAudioQualityDiagnosticCleanup(cleanup) {
        if (typeof cleanup !== 'function') {
            throw new Error('SharedMicManager.registerAudioQualityDiagnosticCleanup requires a cleanup function');
        }
        this._diagnosticCleanups.add(cleanup);
        return () => {
            this._diagnosticCleanups.delete(cleanup);
        };
    }

    getAudioQualityDiagnosticsCleanupState() {
        return {
            source: 'shared-mic-manager-audio-quality-diagnostics-cleanup',
            running: Boolean(this._diagnosticsRecorder),
            tapCount: Array.isArray(this._diagnosticsRecorder?.taps)
                ? this._diagnosticsRecorder.taps.length
                : 0,
            registeredCleanupCount: this._diagnosticCleanups.size
        };
    }

    _drainAudioQualityDiagnosticCleanups() {
        const cleanups = Array.from(this._diagnosticCleanups);
        this._diagnosticCleanups.clear();
        const errors = [];
        for (const cleanup of cleanups) {
            try {
                cleanup();
            } catch (error) {
                errors.push(error);
            }
        }
        if (errors.length > 0) {
            throw new AggregateError(errors, 'Shared mic audio quality diagnostic cleanup failed');
        }
    }

    getVoiceAudioSessionSnapshot() {
        const rawSettings = this._getTrackSettings(this._rawTrack);
        const processedSettings = this._getTrackSettings(this._activeTrack);
        return {
            source: 'shared-mic-manager-voice-audio-session',
            active: Boolean(this._activeTrack),
            owners: Array.from(this._owners.keys()),
            ownerCounts: Object.fromEntries(this._owners.entries()),
            deviceId: this.getCurrentDeviceId(),
            trackVersion: this._trackVersion,
            processingConfig: { ...this._processingConfig },
            processingStatus: this.getStatus(),
            captureConstraints: this._lastCaptureConstraints ? { ...this._lastCaptureConstraints } : null,
            inputSource: { source: 'mic' },
            rawCapture: this._describeTrack(this._rawTrack, rawSettings),
            processedSend: this._describeTrack(this._activeTrack, processedSettings),
            deviceSettings: rawSettings,
            diagnosticTaps: [
                'raw-capture',
                'processed-pre-encoder'
            ]
        };
    }

    async collectDeviceInventory() {
        const scope = this._serviceOwner.scope;
        try {
            return await scope.run('device-inventory', async scope => {
                const devices = await scope.wait('device-enumeration', () => navigator.mediaDevices.enumerateDevices());
                const inventory = await scope.run('device-inventory-hashes', async scope => ({
                    source: 'shared-mic-manager-device-inventory',
                    platform: navigator.platform || '',
                    userAgent: navigator.userAgent || '',
                    selectedInputDeviceIdHash: await scope.run('selected-input-hash', () => this._hashDiagnosticValue(this.getCurrentDeviceId())),
                    selectedOutputDeviceIdHash: await scope.run('selected-output-hash', () => this._hashDiagnosticValue(
                        this.getAudioDeviceManager()?.getSelectedOutputDevice?.() || ''
                    )),
                    observedRawLevel: Number.isFinite(Number(this._meterLevel)) ? Number(this._meterLevel) : 0,
                    devices: await scope.run('device-hashes', () => Promise.all(devices.map(device => scope.run('device-hash', async scope => ({
                        kind: device.kind,
                        deviceIdHash: await scope.run('deviceId-hash', () => this._hashDiagnosticValue(device.deviceId)),
                        groupIdHash: await scope.run('groupId-hash', () => this._hashDiagnosticValue(device.groupId)),
                        labelHash: await scope.run('label-hash', () => this._hashDiagnosticValue(device.label)),
                        hasLabel: Boolean(device.label)
                    })))))
                }));
                return scope.commit('device-inventory-publication', () => inventory);
            });
        } catch (error) {
            if (scope.isCancellation(error)) return mediaResult('cancelled', 'owner-retired');
            throw error;
        }
    }

    async startAudioQualityDiagnostics(options = {}) {
        if (this._diagnosticsRecorder) throw new Error('Shared mic audio quality diagnostics are already running');
        const active = { owner: null, recorder: null, taps: [] };
        active.owner = this._serviceOwner.scope.child('audio-quality-diagnostics', { stop: () => {
            const errors = [];
            try { active.recorder?.stop(); } catch (error) { errors.push(error); }
            for (const tap of active.taps) {
                try { if (tap.readyState !== 'ended') tap.stop(); } catch (error) { errors.push(error); }
            }
            try { this._drainAudioQualityDiagnosticCleanups(); } catch (error) { errors.push(error); }
            if (this._diagnosticsRecorder === active) this._diagnosticsRecorder = null;
            if (errors.length) throw new AggregateError(errors, 'Audio quality diagnostics stop failed');
        } });
        this._diagnosticsRecorder = active;
        try {
            return await active.owner.scope.run('audio-quality-start', async scope => {
                const acquired = await this.runMediaCommand({ scope, kind: 'acquire', owner: 'audio-quality-diagnostics',
                    options, reportOwnerFailure: failure => this._reportFailure(failure) });
                if (acquired.disposition === 'failed') throw acquired.failure;
                if (acquired.disposition !== 'applied') return acquired;
                const stopped = await scope.run('diagnostic-usage-clone-retire', () => this.retireTrack(acquired.value.track));
                if (stopped.disposition === 'failed') throw stopped.failure;
                scope.commit('audio-quality-recorder', () => {
                    active.recorder = new AudioQualityDiagnosticsRecorder({ audioContext: this.audioContext,
                        ownerScope: scope, runId: options.runId, maxSeconds: options.maxSeconds });
                    this._createDiagnosticTap('raw-capture', active.taps);
                    this._createDiagnosticTap('processed-pre-encoder', active.taps);
                });
                for (const [index, tap] of active.taps.entries()) {
                    await scope.run('diagnostic-stage-start', () => active.recorder.startStage(index === 0 ? 'raw-capture' : 'processed-pre-encoder', tap));
                }
                return scope.commit('audio-quality-started', () => ({ runId: active.recorder.runId, session: this.getVoiceAudioSessionSnapshot() }));
            });
        } catch (error) {
            const outcome = await active.owner.retire('audio-quality-start-failed');
            const errors = [...new Set([error, ...[...outcome.bodyFailures, ...outcome.disposerFailures].map(failure => failure.error)])];
            if (errors.length > 1) throw new AggregateError(errors, 'Shared mic audio quality diagnostics start cleanup failed');
            throw error;
        }
    }

    async startAudioQualityDiagnosticStage(stageName, track) {
        if (!this._diagnosticsRecorder) {
            throw new Error('Shared mic audio quality diagnostics are not running');
        }
        const normalizedStageName = String(stageName || '').trim();
        if (!normalizedStageName) {
            throw new Error('Audio quality diagnostic stage name is required');
        }
        if (!track || track.kind !== 'audio') {
            throw new Error(`Audio quality diagnostic stage ${normalizedStageName} requires an audio track`);
        }
        const active = this._diagnosticsRecorder;
        await active.owner.scope.run('external-diagnostic-stage', () => active.recorder.startStage(normalizedStageName, track));
    }

    async stopAudioQualityDiagnostics(extraSummary = {}) {
        const active = this._diagnosticsRecorder;
        if (!active) {
            throw new Error('Shared mic audio quality diagnostics are not running');
        }

        const cleanupBefore = this.getAudioQualityDiagnosticsCleanupState();
        this._diagnosticsRecorder = null;
        let result = null;
        let exportError = null;
        let cleanupError = null;

        try {
            result = await active.recorder.exportResults({
                voiceAudioSession: this.getVoiceAudioSessionSnapshot(),
                audioQualityDiagnosticsCleanup: {
                    beforeStop: cleanupBefore
                },
                ...extraSummary
            });
        } catch (error) {
            exportError = error;
        }

        const outcome = await active.owner.retire('audio-quality-stopped');
        const failures = [...outcome.bodyFailures, ...outcome.disposerFailures].map(failure => failure.error);
        if (failures.length) cleanupError = new AggregateError(failures, 'Audio quality diagnostics retirement failed');

        const cleanupAfter = this.getAudioQualityDiagnosticsCleanupState();
        if (result?.summary?.audioQualityDiagnosticsCleanup) {
            result.summary.audioQualityDiagnosticsCleanup.afterStop = cleanupAfter;
        }

        const errors = [exportError, cleanupError].filter(Boolean);
        if (errors.length > 1) {
            throw new AggregateError(errors, 'Shared mic audio quality diagnostics export and cleanup failed');
        }
        if (errors.length === 1) {
            throw errors[0];
        }
        return result;
    }

    async cleanupAudioQualityDiagnosticResources(reason = 'cleanup') {
        if (this._diagnosticsRecorder) {
            return await this.stopAudioQualityDiagnostics({
                cleanupReason: String(reason || 'cleanup')
            });
        }
        const cleanupBefore = this.getAudioQualityDiagnosticsCleanupState();
        this._drainAudioQualityDiagnosticCleanups();
        const cleanupAfter = this.getAudioQualityDiagnosticsCleanupState();
        return {
            source: 'shared-mic-manager-audio-quality-diagnostics-cleanup-result',
            reason: String(reason || 'cleanup'),
            audioQualityDiagnosticsCleanup: {
                beforeStop: cleanupBefore,
                afterStop: cleanupAfter
            }
        };
    }

    subscribeTrackChanges(listener) {
        if (typeof listener !== 'function') {
            return () => {};
        }

        this._trackListeners.add(listener);
        try {
            listener(this._trackChangeSnapshot());
        } catch (error) {
            this._trackListeners.delete(listener);
            throw error;
        }
        return () => {
            this._trackListeners.delete(listener);
        };
    }

    subscribeLevel(listener) {
        if (typeof listener !== 'function') {
            return () => {};
        }

        this._levelListeners.add(listener);
        try {
            listener(this._meterLevel);
        } catch (_) {}

        return () => {
            this._levelListeners.delete(listener);
        };
    }

    async acquireUsage(owner, options = {}) {
        const normalizedOwner = this._validateOwner(owner);
        return await this._withMicLock(async () => {
            return await this._activateOwnerUnlocked(normalizedOwner, options);
        });
    }

    async release(owner) {
        const normalizedOwner = this._validateOwner(owner);
        await this._withMicLock(async () => {
            const currentOwnerCount = Number(this._owners.get(normalizedOwner) || 0);
            if (currentOwnerCount > 1) {
                this._owners.set(normalizedOwner, currentOwnerCount - 1);
                return;
            }
            this._owners.delete(normalizedOwner);
            if (this._owners.size === 0) {
                await this._teardownMicState();
            }
        });
    }

    async updateInputDevice(deviceId) {
        return await this._configure({ inputDeviceId: deviceId });
    }

    async followCaptureIntent() {
        return await this._configure({ followIntent: true });
    }

    async updateProcessingConfig(config = {}) {
        return await this._configure({ processingConfig: config });
    }





    beginMonitoring({ source }) {
        if (!source || typeof source.getTracks !== 'function') throw new TypeError('Monitoring requires a source stream');
        this._monitor?.node?.disconnect();
        const record = { source, node: null, owner: null };
        record.owner = this._serviceOwner.scope.child('monitor', { stop: () => {
            const failures = [];
            try { record.node?.disconnect(); } catch (error) { failures.push(error); }
            this._monitors.delete(record);
            if (this._monitor === record) {
                this._monitor = null;
                this._monitorStream = null;
                this._monitorSourceNode = null;
                if (!this._serviceOwner.scope.retired) {
                    const previous = [...this._monitors].at(-1);
                    if (previous) {
                        try { previous.owner.scope.commit('monitor-restored', () => this._selectMonitor(previous)); }
                        catch (error) { failures.push(error); }
                    }
                }
                this._publishLevel(0);
            }
            if (failures.length === 1) throw failures[0];
            if (failures.length) throw new AggregateError(failures, 'Microphone monitor stop failed');
        } });
        const detach = () => record.owner.retire('monitor-detached').then(outcome => {
            for (const failure of [...outcome.bodyFailures, ...outcome.disposerFailures]) this._reportFailure(failure);
            return outcome;
        });
        record.detach = detach;
        this._monitors.add(record);
        this._monitor = record;
        const ready = runMediaCommand(record.owner.scope, 'monitor-readiness', async scope => {
            await this._ensureAudioContext(scope);
            return scope.commit('monitor-publication', () => {
                record.node = this.audioContext.createMediaStreamSource(source);
                if (this._monitor === record) this._selectMonitor(record);
                return mediaResult('applied', null, source);
            });
        }, failure => this._reportFailure(failure));
        return Object.freeze({ ready, detach });
    }

    _selectMonitor(record) {
        record.node?.connect(this.audioWorkletNode);
        this._monitor = record;
        this._monitorStream = record.source;
        this._monitorSourceNode = record.node;
    }

    _reportFailure(failure) { reportOwnerFailure(this.logger, failure); }

    runMediaCommand({ scope, kind, owner, options = {}, reportOwnerFailure }) {
        if (typeof reportOwnerFailure !== 'function') throw new TypeError('Scoped microphone commands require a failure reporter');
        if (!['acquire', 'configure', 'clone'].includes(kind)) throw new TypeError('Unknown microphone command');
        let candidate = null;
        let entered = false;
        let complete;
        const completion = new Promise(resolve => { complete = resolve; });
        const usage = kind === 'acquire' ? { owner: this._validateOwner(owner), counted: false } : null;
        const clone = kind === 'configure' ? null : { track: null, owner: null };
        if (usage) scope.adopt('shared-microphone-usage', usage, async resource => {
            if (resource.counted) {
                resource.counted = false;
                await this.release(resource.owner);
            }
        });
        const command = scope.child(`microphone-${kind}`, { stop: () => {
            if (!entered) complete(mediaResult('cancelled', 'microphone-command-retired'));
            if (candidate && this._physicalStateOwner !== candidate) candidate.retire('command-retired');
        } });
        const operation = runMediaCommand(command.scope, 'microphone-command-queue', () => completion, reportOwnerFailure);
        this._withMicLock(() => {
            if (command.scope.retired) return;
            entered = true;
            return runMediaCommand(command.scope, `microphone-${kind}`, async current => {
            current.commit('microphone-command-admission', () => {});
            if (kind === 'clone') {
                return current.commit('microphone-clone-created', () => {
                    if (!this._activeTrack) return mediaResult('target-gone', 'microphone-track-unavailable');
                    clone.owner = this._physicalStateOwner.scope.child('microphone-clone', { stop: () => { clone.track?.stop(); } });
                    clone.track = this._createActiveTrackClone();
                    this._cloneOwners.set(clone.track, clone.owner);
                    scope.adopt('shared-microphone-clone', clone, async resource => {
                        const result = await this.retireTrack(resource.track, 'caller-released');
                        if (result.disposition === 'failed') throw result.failure;
                    });
                    return mediaResult('applied', null, { track: clone.track, version: this._trackVersion, deviceId: this.getCurrentDeviceId() });
                });
            }
            const configuration = { ...options, commandScope: current, onCandidate: entry => { candidate = entry; }, reportOwnerFailure };
            if (kind === 'acquire') {
                current.commit('microphone-usage-admission', () => {
                    this._owners.set(usage.owner, (this._owners.get(usage.owner) ?? 0) + 1);
                    usage.counted = true;
                });
                const result = await this._configureUnlocked({ ...configuration, ensureActive: true });
                if (result.disposition !== 'applied') return result;
                return current.commit('microphone-usage-publication', () => {
                    if (!this._activeTrack) return mediaResult('target-gone', 'microphone-track-unavailable');
                    clone.owner = this._physicalStateOwner.scope.child('microphone-clone', { stop: () => { clone.track?.stop(); } });
                    clone.track = this._createActiveTrackClone();
                    this._cloneOwners.set(clone.track, clone.owner);
                    scope.adopt('shared-microphone-clone', clone, async resource => {
                        const result = await this.retireTrack(resource.track, 'caller-released');
                        if (result.disposition === 'failed') throw result.failure;
                    });
                    return mediaResult('applied', null, { track: clone.track, version: this._trackVersion, deviceId: this.getCurrentDeviceId() });
                });
            }
            const result = await this._configureUnlocked(configuration);
            if (result.disposition !== 'applied') return result;
            return mediaResult('applied', null, this.getStatus());
        }, reportOwnerFailure).then(result => complete(result));
        }).catch(error => {
            reportOwnerFailure({ owner: 'microphone-command', stage: kind, error });
            complete(mediaResult('failed', 'microphone-command-failed', null, error));
        });
        return (async () => {
            const result = await operation;
            await command.retire('command-complete');
            if (result.disposition !== 'applied' && clone) await clone.owner?.retire('clone-command-ended');
            return result;
        })();
    }

    retireTrack(track, reason = 'microphone-track-retired') {
        const owner = this._cloneOwners.get(track);
        if (!owner) return Promise.resolve(mediaResult('already-retired', 'microphone-track-absent'));
        return owner.retire(reason).then(outcome => {
            const failures = [...outcome.disposerFailures, ...outcome.bodyFailures];
            return mediaResult(failures.length ? 'failed' : 'applied', reason, outcome, failures[0]?.error ?? null);
        });
    }

    async destroy() {
        this._destroying = true;
        const retirement = this._serviceOwner.retire('shared-microphone-destroyed');
        await this._withMicLock(async () => {
            this._owners.clear();
            await this._teardownMicState();
        });
        for (const monitor of this._monitors) monitor.detach();
        const outcome = await retirement;
        if (outcome.bodyFailures.length || outcome.disposerFailures.length) throw new AggregateError([...outcome.bodyFailures, ...outcome.disposerFailures].map(failure => failure.error), 'Shared microphone retirement failed');

        this.audioWorkletNode = null;
        this._nullGain = null;
        this._trackListeners.clear();
        this._levelListeners.clear();
        this._owners.clear();
        this._diagnosticsRecorder = null;

        this.audioContext = null;
        this._workletLoading = null;
    }

    async _activateOwner(owner, options = {}) {
        const normalizedOwner = this._validateOwner(owner);
        return await this._withMicLock(async () => {
            return await this._activateOwnerUnlocked(normalizedOwner, options);
        });
    }

    // Caller must already hold the mic lock (see _configureUnlocked).
    async _activateOwnerUnlocked(owner, options = {}) {
        const normalizedOwner = this._validateOwner(owner);
        const previousOwnerCount = Number(this._owners.get(normalizedOwner) || 0);
        this._owners.set(normalizedOwner, previousOwnerCount + 1);
        let activated = false;
        try {
            const result = await this._configureUnlocked({ ...options, ensureActive: true });
            activated = result.disposition === 'applied';
            return result;
        } finally {
            if (!activated && previousOwnerCount > 0) {
                this._owners.set(normalizedOwner, previousOwnerCount);
            } else if (!activated) {
                this._owners.delete(normalizedOwner);
            }
            if (!activated && this._owners.size === 0 && !this._activeTrack) {
                this._emitInactiveStatus();
            }
        }
    }

    async _configure(options = {}) {
        return await this._withMicLock(async () => {
            return await this._configureUnlocked(options);
        });
    }

    async _withMicLock(action) {
        if (typeof action !== 'function') {
            throw new Error('SharedMicManager lock action must be a function');
        }

        const previous = this._reconfigureLock || Promise.resolve();
        const next = previous
            .catch(() => {})
            .then(action);

        this._reconfigureLock = next;
        return await next;
    }

    _configureUnlocked({ commandScope = this._serviceOwner.scope, ...options } = {}) {
        return commandScope.run('microphone-configuration', async scope => {
            if (this._destroying) {
                return mediaResult('target-gone', 'microphone-service-destroying');
            }

            const explicitDevice = typeof options.inputDeviceId === 'string';
            const reresolve = explicitDevice ? true : options.followIntent === true || !this._activeTrack;
            const intent = reresolve
                ? resolveCaptureIntent(options, this.getAudioDeviceManager)
                : Object.freeze({ requestedDeviceId: this._capture.requestedDeviceId, effectiveDeviceId: this._capture.effectiveDeviceId, explicit: false });
            const nextConfig = this._normalizeProcessingConfig({
                ...this._processingConfig,
                ...(options.processingConfig && typeof options.processingConfig === 'object'
                    ? options.processingConfig
                    : {})
            });

            const effectiveModeChanged = this._effectiveMode(nextConfig) !== this._effectiveMode(this._processingConfig);
            const configChanged = !this._configsEqual(nextConfig, this._processingConfig);
            const deviceChanged = intent.effectiveDeviceId !== this._capture.effectiveDeviceId || this._capture.state === 'unavailable';
            const shouldBeActive = options.ensureActive === true || this._owners.size > 0;

            if (!shouldBeActive) {
                scope.commit('microphone-inactive-config', () => {
                    if (this._activeTrack || this._micStream || this._pipeline) throw new Error('Inactive microphone configuration retains physical state');
                    this._processingConfig = nextConfig;
                    this._inputDeviceId = intent.effectiveDeviceId;
                    this._capture = Object.freeze({ state: 'idle', requestedDeviceId: intent.requestedDeviceId, effectiveDeviceId: intent.effectiveDeviceId, errorName: null });
                    if (configChanged || effectiveModeChanged) this._emitInactiveStatus();
                });
                return mediaResult('applied', null, this.getStatus());
            }

            if (!this._activeTrack) {
                return await this._captureForIntent(intent, {
                    processingConfig: nextConfig,
                    commandScope: scope,
                    onCandidate: options.onCandidate,
                    reportOwnerFailure: options.reportOwnerFailure
                });
            }

            if (deviceChanged || effectiveModeChanged) {
                return await this._captureForIntent(intent, {
                    processingConfig: nextConfig,
                    commandScope: scope,
                    onCandidate: options.onCandidate,
                    reportOwnerFailure: options.reportOwnerFailure
                });
            }

            if (configChanged && this._pipeline) {
                scope.commit('microphone-config-publication', () => {
                    this._pipeline.updateConfig(nextConfig);
                    this._processingConfig = nextConfig;
                    this._syncStatusFromPipeline();
                });
            }
            return mediaResult('applied', null, this.getStatus());
        });
    }

    async _captureForIntent(intent, { commandScope = this._serviceOwner.scope, onCandidate, reportOwnerFailure, processingConfig }) {
        const activation = { commandScope, onCandidate, reportOwnerFailure, processingConfig };
        const first = await this._activateMicState({ inputDeviceId: intent.effectiveDeviceId, requestedDeviceId: intent.requestedDeviceId, ...activation });
        const absentExact = first.disposition === 'refused' && first.value.absent && intent.effectiveDeviceId !== '' && !intent.explicit;
        const result = absentExact
            ? await this._activateMicState({ inputDeviceId: this.getAudioDeviceManager().markInputDeviceAbsent(intent.effectiveDeviceId).effectiveDeviceId, requestedDeviceId: intent.requestedDeviceId, ...activation })
            : first;
        if (result.disposition === 'refused' && !this._activeTrack) {
            commandScope.commit('microphone-capture-unavailable', () => {
                this._publishCapture(Object.freeze({ state: 'unavailable', requestedDeviceId: intent.requestedDeviceId, effectiveDeviceId: intent.effectiveDeviceId, errorName: result.value.errorName }));
                this._notifyTrackChanged();
            });
        }
        return result;
    }

    async _activateMicState({ inputDeviceId = this._inputDeviceId, requestedDeviceId = this._capture.requestedDeviceId, processingConfig = this._processingConfig,
        commandScope = this._serviceOwner.scope, onCandidate = () => {}, reportOwnerFailure = failure => this._reportFailure(failure) } = {}) {
        const candidate = this._serviceOwner.scope.child('microphone-state', { onLateDisposal: event => { if (event.failure) reportOwnerFailure(event.failure); }, stop: () => {
            const errors = [];
            for (const stop of [
                () => state.pipeline?.stopMedia(),
                () => { for (const track of state.stream?.getTracks() ?? []) if (track.readyState !== 'ended') track.stop(); }
            ]) { try { stop(); } catch (error) { errors.push(error); } }
            if (errors.length) throw new AggregateError(errors, 'Microphone physical state stop failed');
        } });
        const state = { stream: null, activeTrack: null, pipeline: null, owner: candidate };
        commandScope.commit('microphone-state-admission', () => onCandidate(candidate));
        try {
            const next = await candidate.scope.run('microphone-state-build', scope => this._buildMicState({ inputDeviceId, processingConfig, scope, state }));
            const previous = this._captureCurrentState();
            const result = commandScope.commit('microphone-state-publication', () => {
                if (next.rawTrack.readyState === 'ended') return mediaResult('target-gone', 'microphone-raw-track-ended');
                this._applyMicState(next, processingConfig, requestedDeviceId, inputDeviceId);
                return mediaResult('applied', null, this.getStatus());
            });
            if (result.disposition !== 'applied') {
                await this._cleanupRetiredState(next);
                return result;
            }
            await this._cleanupRetiredState(previous);
            return result;
        } catch (error) {
            await candidate.retire('microphone-build-ended');
            if (candidate.scope.isCancellation(error) && commandScope.retired) commandScope.commit('microphone-command-ended', () => {});
            const refusal = !state.stream && !candidate.scope.isCancellation(error) ? captureDeviceRefusal(error, 'microphone-device-unavailable') : null;
            if (refusal) return refusal;
            throw error;
        }
    }


    async _buildMicState({ inputDeviceId, processingConfig, scope, state }) {
        await this._ensureAudioContext(scope);

        const audioConstraints = buildVoiceAudioConstraints({ inputDeviceId, processingConfig });
        const captureConstraints = { ...audioConstraints };

        const stream = await scope.wait('microphone-get-user-media', () => navigator.mediaDevices.getUserMedia({ audio: audioConstraints }), acquired => {
                if (state.stream === acquired) return;
                const errors = [];
                for (const track of acquired.getTracks()) { try { track.stop(); } catch (error) { errors.push(error); } }
                if (errors.length) throw new AggregateError(errors, 'Late microphone capture disposal failed');
            });
        scope.commit('microphone-stream', () => { state.stream = stream; });
        const rawTrack = stream.getAudioTracks()[0];
        if (!rawTrack) {
            throw new Error('No audio track available from microphone capture');
        }

        scope.commit('microphone-raw-intent', () => { rawTrack.enabled = true; });
        const actualDeviceId = resolveActualInputDeviceId(rawTrack, inputDeviceId);

        const MicProcessingPipeline = this.getMicProcessingPipelineClass();
        if (typeof MicProcessingPipeline !== 'function') {
            throw new Error('MicProcessingPipeline is unavailable');
        }

        const pipeline = scope.adopt('microphone-pipeline', this._createMicProcessingPipeline(MicProcessingPipeline, scope), resource => resource.teardown());
        scope.commit('microphone-pipeline', () => { state.pipeline = pipeline; });

        try {
            await scope.run('microphone-pipeline-init', () => pipeline.init(processingConfig));
            scope.commit('microphone-pipeline-intent', () => pipeline.setTransmitting(this._isPipelineTransmitting()));
            await scope.run('microphone-pipeline-prewarm', () => pipeline.prewarm());
            const activeTrack = await scope.run('microphone-pipeline-process', () => pipeline.processStream(stream));
            scope.commit('microphone-processed-track', () => { state.activeTrack = activeTrack; });
            const diagnostics = pipeline.getDiagnostics?.() || {};
            this._logPipelineProblem('[SharedMicManager] DTLN activation reported unhealthy status', diagnostics);

            return {
                owner: state.owner,
                stream,
                rawTrack,
                activeTrack,
                pipeline,
                inputDeviceId: actualDeviceId,
                captureConstraints,
                status: this._buildStatusPatch({
                    effectiveMode: diagnostics.effectiveMode || this._effectiveMode(processingConfig),
                    processingEngine: diagnostics.processingEngine || this._processingEngine(processingConfig),
                    resamplerMode: diagnostics.resamplerMode || this._resamplerMode(processingConfig),
                    healthy: !!diagnostics.healthy,
                    utilPercent: Number(diagnostics.utilPercent || 0),
                    severity: diagnostics.severity || 'none',
                    warning: diagnostics.warning || '',
                    details: diagnostics.details || ''
                })
            };
        } catch (error) {
            throw error;
        }
    }

    _applyMicState(nextState, processingConfig, requestedDeviceId, effectiveDeviceId) {
        this._detachActiveRawTrackEndedHandler();
        this._physicalStateOwner = nextState.owner;
        this._micStream = nextState.stream;
        this._rawTrack = nextState.rawTrack;
        this._activeTrack = nextState.activeTrack;
        this._pipeline = nextState.pipeline;
        this._processingConfig = processingConfig;
        this._inputDeviceId = nextState.inputDeviceId || this._inputDeviceId;
        this._lastCaptureConstraints = nextState.captureConstraints;
        this._capture = Object.freeze({
            state: requestedDeviceId === effectiveDeviceId ? 'live' : 'requested-absent',
            requestedDeviceId,
            effectiveDeviceId,
            errorName: null
        });
        this._trackVersion += 1;
        this._attachActiveRawTrackEndedHandler(nextState.rawTrack);

        if (this._pipeline) {
            this._pipeline.setStatusCallback((status) => {
                if (this._pipeline !== nextState.pipeline) {
                    return;
                }
                this._handlePipelineStatus(status);
            });
        }

        this._emitStatus(nextState.status);
        this._publishCapture(this._capture);
        this._notifyTrackChanged();
    }

    _attachActiveRawTrackEndedHandler(rawTrack) {
        if (!rawTrack || typeof rawTrack.addEventListener !== 'function') {
            throw new Error('SharedMicManager active raw track must support lifecycle events');
        }
        const handler = () => {
            void this._handleActiveRawTrackEnded(rawTrack).catch((error) => {
                this._reportFailure({ owner: 'shared-microphone', stage: 'track-recovery', error });
            });
        };
        rawTrack.addEventListener('ended', handler);
        this._activeRawTrackEndedHandler = { rawTrack, handler };
    }

    _detachActiveRawTrackEndedHandler() {
        const binding = this._activeRawTrackEndedHandler;
        this._activeRawTrackEndedHandler = null;
        if (binding && typeof binding.rawTrack?.removeEventListener === 'function') {
            binding.rawTrack.removeEventListener('ended', binding.handler);
        }
    }

    async _handleActiveRawTrackEnded(rawTrack) {
        return await this._withMicLock(async () => {
            if (this._destroying || this._rawTrack !== rawTrack) {
                return;
            }
            await this._teardownMicState();
            if (this._owners.size === 0) {
                return;
            }
            return await this._captureForIntent({ ...this.getAudioDeviceManager().resolveCaptureInputDevice(), explicit: false }, {});
        });
    }

    _handlePipelineStatus(status = {}) {
        this._emitStatus({
            effectiveMode: status.effectiveMode || this._effectiveMode(this._processingConfig),
            processingEngine: status.processingEngine || this._processingEngine(this._processingConfig),
            resamplerMode: status.resamplerMode || this._resamplerMode(this._processingConfig),
            healthy: !!status.healthy,
            utilPercent: Number(status.utilPercent || 0),
            severity: status.severity || 'none',
            warning: status.warning || '',
            details: status.details || ''
        });
    }

    _syncStatusFromPipeline() {
        if (!this._pipeline) {
            this._emitInactiveStatus();
            return;
        }

        const diagnostics = this._pipeline.getDiagnostics?.() || {};
        this._emitStatus({
            effectiveMode: diagnostics.effectiveMode || this._effectiveMode(this._processingConfig),
            processingEngine: diagnostics.processingEngine || this._processingEngine(this._processingConfig),
            resamplerMode: diagnostics.resamplerMode || this._resamplerMode(this._processingConfig),
            healthy: !!diagnostics.healthy,
            utilPercent: Number(diagnostics.utilPercent || 0),
            severity: diagnostics.severity || 'none',
            warning: diagnostics.warning || '',
            details: diagnostics.details || ''
        });
    }

    _createMicProcessingPipeline(MicProcessingPipeline, ownerScope) {
        return new MicProcessingPipeline({
            ownerScope,
            logger: this.logger,
            getMicProcessingConfigApi: this.getMicProcessingConfigApi,
            resolveWorkletUrl: this.getMicProcessingWorkletUrl,
            loadWasmBinary: this.loadMicProcessingWasmBinary,
            audioContext: this.audioContext
        });
    }

    _logPipelineProblem(message, diagnostics = {}) {
        if (diagnostics.healthy || (!diagnostics.warning && !diagnostics.details)) {
            return;
        }

        this.logger.client.debug(message, { warning: diagnostics.warning, details: diagnostics.details });
    }

    async _ensureAudioContext(scope = this._serviceOwner.scope) {
        if (!this.audioContext) {
            this.audioContext = new AudioContext({
                sampleRate: 48000,
                latencyHint: 'interactive'
            });
        }

        if (this.audioContext.state !== 'running') {
            await scope.wait('shared-audio-context-resume', () => this.audioContext.resume());
        }

        await this._ensureMonitoringWorklet(scope);
    }

    _beginMonitoringWorkletLoad(workletHref) {
        const loading = this.audioContext.audioWorklet.addModule(workletHref);
        this._workletLoading = loading;
        loading.catch(() => {
            if (this._workletLoading === loading && !this._serviceOwner.scope.retired) {
                this._serviceOwner.scope.commit('shared-monitor-module-failed', () => {
                    this._workletLoading = null;
                });
            }
        });
    }

    async _ensureMonitoringWorklet(scope) {
        if (this.audioWorkletNode) {
            return;
        }

        if (!this._workletLoading) {
            const resolvedWorkletUrl = this.getAudioMonitoringWorkletUrl();
            if (!resolvedWorkletUrl) {
                throw new Error('Audio monitoring worklet URL is unavailable');
            }

            const workletHref = String(resolvedWorkletUrl);

            this._beginMonitoringWorkletLoad(workletHref);
        }
        await scope.wait('shared-monitor-module', () => this._workletLoading);
        scope.commit('shared-monitor-graph', () => {
            if (this.audioWorkletNode) return;
            this.audioWorkletNode = new AudioWorkletNode(this.audioContext, 'audio-monitoring-processor');
            this._nullGain = this.audioContext.createGain();
            this._nullGain.gain.value = 0;
            this.audioWorkletNode.connect(this._nullGain);
            this._nullGain.connect(this.audioContext.destination);

            this.audioWorkletNode.port.onmessage = (event) => {
                if (event?.data?.type !== 'audioLevel') {
                    return;
                }

                const raw = Math.max(0, Math.min(1, Number(event.data.level) || 0));
                const smoothed = this._meterSmoothing * this._meterLevel + ((1 - this._meterSmoothing) * raw);
                this._publishLevel(smoothed);
            };
        });
    }

    _publishLevel(level) {
        this._meterLevel = Number.isFinite(level) ? level : 0;
        for (const listener of this._levelListeners) {
            try {
                listener(this._meterLevel);
            } catch (_) {}
        }
    }



    _trackChangeSnapshot() {
        return {
            version: this._trackVersion,
            status: this.getStatus(),
            deviceId: this.getCurrentDeviceId(),
            capture: this._capture
        };
    }

    _notifyTrackChanged() {
        const detail = this._trackChangeSnapshot();
        for (const listener of this._trackListeners) {
            try {
                listener(detail);
            } catch (error) {
                this.logger?.client?.warn?.('[SharedMicManager] Track-change listener failed:', error);
            }
        }
    }

    _emitStatus(patch = {}) {
        this._status = this._buildStatusPatch(patch);

        try {
            this.dispatchGlobalEvent(new CustomEvent('mic-processing-status', {
                detail: {
                    ...this._status,
                    config: { ...this._processingConfig }
                }
            }));
        } catch (error) {
            this.logger?.client?.warn?.('[SharedMicManager] Failed to dispatch mic-processing-status event:', error);
        }
    }

    _emitInactiveStatus() {
        this._emitStatus({
            effectiveMode: this._effectiveMode(this._processingConfig),
            processingEngine: this._processingEngine(this._processingConfig),
            resamplerMode: this._resamplerMode(this._processingConfig),
            healthy: false,
            utilPercent: 0,
            severity: 'none',
            warning: '',
            details: ''
        });
    }

    _buildStatusPatch(patch = {}) {
        return {
            effectiveMode: patch.effectiveMode || this._effectiveMode(this._processingConfig),
            processingEngine: patch.processingEngine || this._processingEngine(this._processingConfig),
            resamplerMode: patch.resamplerMode || this._resamplerMode(this._processingConfig),
            healthy: !!patch.healthy,
            utilPercent: Number.isFinite(Number(patch.utilPercent)) ? Number(patch.utilPercent) : 0,
            severity: patch.severity || 'none',
            warning: patch.warning || '',
            details: patch.details || ''
        };
    }

    _captureCurrentState() {
        return {
            owner: this._physicalStateOwner,
            stream: this._micStream,
            rawTrack: this._rawTrack,
            activeTrack: this._activeTrack,
            pipeline: this._pipeline
        };
    }

    _isPipelineTransmitting() {
        return this._producerTransmitting || this._loopbackProcessingActive;
    }

    _syncPipelineTransmitting() {
        this._pipeline?.setTransmitting(this._isPipelineTransmitting());
    }

    _describeTrack(track, settings = null) {
        if (!track) {
            return null;
        }

        return {
            id: track.id,
            kind: track.kind,
            label: track.label || '',
            enabled: track.enabled !== false,
            muted: track.muted === true,
            readyState: track.readyState,
            settings: settings || this._getTrackSettings(track)
        };
    }

    _getTrackSettings(track) {
        if (!track?.getSettings) {
            return {};
        }

        try {
            return track.getSettings();
        } catch (_) {
            return {};
        }
    }

    async _cleanupRetiredState(state) {
        if (!state.owner) return;
        const outcome = await state.owner.retire('microphone-state-retired');
        const failures = [...outcome.disposerFailures, ...outcome.bodyFailures];
        for (const failure of failures) this._reportFailure(failure);
        if (failures.length) throw new AggregateError(failures.map(failure => failure.error), 'Microphone state retirement failed');
    }

    async _teardownMicState() {
        const currentState = this._captureCurrentState();
        const hadState = [
            currentState.stream,
            currentState.rawTrack,
            currentState.activeTrack,
            currentState.pipeline
        ].some(Boolean);
        this._detachActiveRawTrackEndedHandler();
        this._physicalStateOwner = null;
        this._micStream = null;
        this._rawTrack = null;
        this._activeTrack = null;
        this._pipeline = null;
        if (hadState) {
            this._trackVersion += 1;
        }

        await this._cleanupRetiredState(currentState);

        this._emitInactiveStatus();
        if (this._owners.size === 0) {
            this._publishCapture(Object.freeze({ state: 'idle', requestedDeviceId: this._capture.requestedDeviceId, effectiveDeviceId: this._capture.effectiveDeviceId, errorName: null }));
        }
        if (hadState) {
            this._notifyTrackChanged();
        }
    }

    _normalizeProcessingConfig(config = {}) {
        const micProcessingConfigApi = this.getMicProcessingConfigApi();
        if (micProcessingConfigApi?.normalizeMicProcessingConfig) {
            return micProcessingConfigApi.normalizeMicProcessingConfig(config);
        }

        const advancedBlend = (config.advancedBlend === null
            || config.advancedBlend === undefined
            || config.advancedBlend === '')
            ? null
            : (Number.isFinite(Number(config.advancedBlend)) ? Number(config.advancedBlend) : null);

        return {
            enabled: config.enabled !== false,
            mode: ['raw', 'native', 'native-dtln-light', 'rnnoise', 'dtln', 'dtln-optimized'].includes(config.mode)
                ? config.mode
                : 'dtln-optimized',
            preset: ['low', 'medium', 'high'].includes(config.preset) ? config.preset : 'high',
            advancedBlend,
            inputGain: Number.isFinite(Number(config.inputGain)) ? Number(config.inputGain) : 0,
            outputVolume: Number.isFinite(Number(config.outputVolume)) ? Number(config.outputVolume) : 100
        };
    }

    _effectiveMode(config = this._processingConfig) {
        const micProcessingConfigApi = this.getMicProcessingConfigApi();
        if (micProcessingConfigApi?.getEffectiveMode) {
            return micProcessingConfigApi.getEffectiveMode(config);
        }

        return config.enabled === false ? 'raw' : (config.mode || 'native');
    }

    _processingEngine(config = this._processingConfig) {
        const micProcessingConfigApi = this.getMicProcessingConfigApi();
        if (micProcessingConfigApi?.getProcessingEngine) {
            return micProcessingConfigApi.getProcessingEngine(config);
        }

        const effectiveMode = this._effectiveMode(config);
        if (effectiveMode === 'rnnoise') {
            return 'rnnoise';
        }
        if (effectiveMode === 'dtln'
            || effectiveMode === 'dtln-optimized'
            || effectiveMode === 'native-dtln-light') {
            return 'dtln';
        }
        return 'raw';
    }

    _resamplerMode(config = this._processingConfig) {
        const micProcessingConfigApi = this.getMicProcessingConfigApi();
        if (micProcessingConfigApi?.getResamplerMode) {
            return micProcessingConfigApi.getResamplerMode(config);
        }

        const effectiveMode = this._effectiveMode(config);
        if (effectiveMode === 'dtln-optimized') {
            return 'optimized';
        }
        if (effectiveMode === 'dtln' || effectiveMode === 'native-dtln-light') {
            return 'standard';
        }
        return 'none';
    }

    _configsEqual(a, b) {
        const micProcessingConfigApi = this.getMicProcessingConfigApi();
        if (!micProcessingConfigApi?.areMicProcessingConfigsEqual) {
            throw new Error('[SharedMicManager] MicProcessingConfig equality contract is required');
        }
        return micProcessingConfigApi.areMicProcessingConfigsEqual(a, b);
    }

    _validateOwner(owner) {
        const normalizedOwner = String(owner || '').trim();
        if (!VALID_SHARED_MIC_OWNERS.has(normalizedOwner)) {
            throw new Error(`SharedMicManager owner must be one of: ${Array.from(VALID_SHARED_MIC_OWNERS).join(', ')}`);
        }
        return normalizedOwner;
    }

    async _hashDiagnosticValue(value) {
        return this._serviceOwner.scope.run('diagnostic-hash', async scope => {
            const text = String(value || '');
            if (!text) {
                return null;
            }
            const bytes = new TextEncoder().encode(text);
            const digest = await scope.run('diagnostic-digest', () => crypto.subtle.digest('SHA-256', bytes));
            return Array.from(new Uint8Array(digest))
                .map((byte) => byte.toString(16).padStart(2, '0'))
                .join('');
        });
    }
}

export default SharedMicManager;

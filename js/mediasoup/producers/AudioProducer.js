import { ProducerManager } from './ProducerManager.js';
import { mediaResult, runMediaCommand } from '../voiceOwnerResults.js';

const OPUS_PRESETS = Object.freeze({
    current: Object.freeze({
        opusStereo: false,
        opusDtx: false,
        opusFec: true,
        opusNack: true
    }),
});
const SELF_SPEAKING_LEVEL_THRESHOLD = 0.005;
const SELF_SPEAKING_RELEASE_MS = 300;

function resolveAudioInputDeviceId(sharedMicManager, requestedDeviceId, currentDeviceId) {
    const sharedDeviceId = sharedMicManager.getCurrentDeviceId();
    if (sharedDeviceId) {
        return sharedDeviceId;
    }
    if (requestedDeviceId) {
        return requestedDeviceId;
    }
    return currentDeviceId;
}

function resolveOpusPreset(presetName) {
    const normalizedPresetName = String(presetName || 'current').trim();
    const preset = OPUS_PRESETS[normalizedPresetName];
    if (!preset) {
        throw new Error(`Unsupported Opus preset: ${normalizedPresetName}`);
    }
    return {
        name: normalizedPresetName,
        codecOptions: { ...preset }
    };
}

export class AudioProducer extends ProducerManager {
    constructor(dependencies) {
        super(dependencies);
        const requiredFunctions = [
            'dispatchClientEvent',
            'getSharedMicManager',
            'getMicProcessingConfigApi',
            'getDesiredMicMuted',
            'getLoopbackMuteRequested'
        ];

        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`AudioProducer requires function dependency: ${fnName}`);
            }
        }

        this._micProducer = null;
        this.dispatchClientEvent = dependencies.dispatchClientEvent;
        this.getSharedMicManager = dependencies.getSharedMicManager;
        this.getMicProcessingConfigApi = dependencies.getMicProcessingConfigApi;
        this.getDesiredMicMuted = dependencies.getDesiredMicMuted;
        this.getLoopbackMuteRequested = dependencies.getLoopbackMuteRequested;
        this._audioInputDeviceId = dependencies.audioInputDeviceId;
        this._activeMicTrack = null;
        this._sharedMicAcquisition = null;
        this._captureUnavailable = null;
        this._appliedSharedTrackVersion = 0;
        this._micProcessingConfig = this._normalizeMicProcessingConfig(dependencies.options?.micProcessing || {});
        this._opusPreset = resolveOpusPreset('current');
        this._processingStatus = {
            effectiveMode: this._effectiveMicMode(this._micProcessingConfig),
            processingEngine: this._micProcessingEngine(this._micProcessingConfig),
            resamplerMode: this._micResamplerMode(this._micProcessingConfig),
            healthy: false,
            utilPercent: 0,
            severity: 'none',
            warning: ''
        };
        this._microphone = null;
        this._commandTail = Promise.resolve();
        this._selfSpeaking = false;
        this._selfSpeakingLastAboveMs = 0;
    }

    get micProducer() { return this._micProducer; }

    _transmissionAllowed() { return !this.getDesiredMicMuted() && !this.getLoopbackMuteRequested(); }

    enable(deviceId = null) {
        if (this._microphone && !this._microphone.owner.scope.retired) return this._microphone.startup;
        const microphone = { owner: null, current: null, producer: null, startup: null, monitor: null, monitorState: null };
        microphone.owner = this.scope.child('microphone', { stop: () => {
            microphone.monitor?.detach();
            this._setMicProcessingTransmitting(false);
            if (this._microphone === microphone) { this._micProducer = null; this._setSelfSpeaking(false); }
        } });
        this._microphone = microphone;
        microphone.startup = (async () => {
        const result = await runMediaCommand(microphone.owner.scope, 'microphone-enable', async scope => {
            if (!this.transportManager.deviceManager.canProduce('audio')) return mediaResult('refused', 'audio-unavailable');
            const service = this._getSharedMicManager();
            const acquired = await scope.run('microphone-service-acquire', () => service.runMediaCommand({ scope, reportOwnerFailure: this.reportOwnerFailure, kind: 'acquire', owner: 'room', options: {
                inputDeviceId: deviceId, processingConfig: this._micProcessingConfig
            } }));
            if (acquired.disposition !== 'applied') return acquired;
            const { track, version } = acquired.value;
            scope.commit('microphone-capture-publication', () => {
                microphone.current = { track, version, owner: null };
                this._appliedSharedTrackVersion = version;
                this._activeMicTrack = track;
                this._audioInputDeviceId = resolveAudioInputDeviceId(service, deviceId, this._audioInputDeviceId);
                track.enabled = false;
            });
            const transport = this.transportManager.sendTransport;
            const result = await scope.run('microphone-producer-create', () => this.createProducer(track, { ownerScope: scope, codecOptions: this._opusPreset.codecOptions,
                appData: { mic: true }, getTrackEnabled: () => this._transmissionAllowed() }));
            if (result.disposition !== 'applied') return result;
            const retiredAfterProduce = this.transportManager.admitContinuation(transport, scope, 'microphone-ready');
            if (retiredAfterProduce) return retiredAfterProduce;
            scope.commit('microphone-publication', () => {
                microphone.producer = result.value;
                this._micProducer = result.value;
            });
            const reconciled = await this._reconcileTransmission(microphone);
            if (reconciled.disposition !== 'applied') return reconciled;
            let replay = Promise.resolve(mediaResult('applied'));
            const unsubscribe = scope.commit('microphone-track-subscription', () => service.subscribeTrackChanges(detail => {
                if (detail.capture.state === 'unavailable') { this._markCaptureUnavailable(detail.capture.errorName); return; }
                if (detail.version === microphone.current.version) return;
                replay = this._syncProducerTrackFromSharedMic(microphone);
                replay.then(result => {
                    if (result.disposition === 'failed') this.reportOwnerFailure({ owner: 'microphone', stage: 'shared-track-change', error: result.failure });
                }, error => this.reportOwnerFailure({ owner: 'microphone', stage: 'shared-track-change', error }));
            }));
            scope.adopt('microphone-track-listener', unsubscribe, dispose => dispose());
            const caughtUp = await scope.run('microphone-track-replay', () => replay);
            if (caughtUp.disposition !== 'applied') return caughtUp;
            const monitor = await this._startLocalLevelMonitor(microphone);
            if (monitor.disposition !== 'applied') return monitor;
            return scope.commit('microphone-enabled-notification', () => {
                this._captureUnavailable = null;
                microphone.current.track.enabled = !microphone.producer.paused && this._transmissionAllowed();
                this._setMicProcessingTransmitting(microphone.current.track.enabled);
                this.emit('micEnabled', { producer: result.value });
                return result;
            });
        }, this.reportOwnerFailure);
        if (result.disposition !== 'applied') await microphone.owner.retire('microphone-start-ended');
        if (result.disposition === 'refused' && result.reason === 'microphone-device-unavailable') this._markCaptureUnavailable(result.value.errorName);
        return result;
        })();
        return microphone.startup;
    }

    disable() { return this._disableMicrophone(this._microphone); }

    async _disableMicrophone(microphone) {
        if (!microphone || microphone.owner.scope.retired) return mediaResult('already-retired', 'microphone-absent');
        const completion = microphone.owner.retire('microphone-disabled');
        this._captureUnavailable = null;
        if (this._microphone === microphone) {
            this._microphone = null;
            this._setSelfSpeaking(false);
            this.emit('micDisabled');
        }
        const outcome = await completion;
        const failures = [...outcome.disposerFailures, ...outcome.bodyFailures];
        for (const failure of failures) this.reportOwnerFailure(failure);
        return mediaResult(failures.length ? 'failed' : 'applied', 'microphone-disabled', outcome, failures[0]?.error ?? null);
    }

    _handleTrackEnded(producer) {
        if (producer === this._micProducer) this.disable().catch(error => this.reportOwnerFailure({ owner: 'microphone', stage: 'track-ended', error }));
    }

    async retireProducerFromServer(id) {
        const microphone = this._microphone;
        if (this._micProducer?.id !== id) return mediaResult('target-gone', 'microphone-producer-absent');
        const result = await super.retireProducerFromServer(id);
        await this._disableMicrophone(microphone);
        return result;
    }

    async _reconcileTransmission(microphone = this._microphone) {
        if (!microphone?.producer || microphone.owner.scope.retired) return mediaResult('target-gone', 'microphone-absent');
        return runMediaCommand(microphone.owner.scope, 'microphone-transmission', async scope => {
        const producer = microphone.producer;
        const allowed = this._transmissionAllowed();
        if (!allowed && microphone.current?.track) microphone.current.track.enabled = false;
        const result = producer.paused === !allowed ? mediaResult('applied', null, producer)
            : await scope.run('microphone-endpoint-intent', () => allowed ? this.resumeProducer(producer.id) : this.pauseProducer(producer.id));
        if (result.disposition !== 'applied') return result;
        return scope.commit('microphone-intent', () => {
            const transmitting = !producer.paused && this._transmissionAllowed();
            if (producer.track) producer.track.enabled = transmitting;
            this._setMicProcessingTransmitting(transmitting);
            this.emit(this.getTransmissionState() === 'held' ? 'micTransmissionHeld' : transmitting ? 'micUnmuted' : 'micMuted');
            return result;
        });
        }, this.reportOwnerFailure);
    }

    mute() {
        if (this._microphone?.current?.track) this._microphone.current.track.enabled = false;
        this._setMicProcessingTransmitting(false);
        return this._command('microphone-mute', () => this._reconcileTransmission());
    }
    unmute() { return this._command('microphone-unmute', () => this._reconcileTransmission()); }
    _pauseForLoopback() { return this.mute(); }
    _resumeFromLoopback() { return this.unmute(); }

    _command(stage, body, microphone = this._microphone) {
        if (!microphone || microphone.owner.scope.retired) return Promise.resolve(mediaResult('target-gone', 'microphone-absent'));
        const command = microphone.owner.scope.child(stage);
        const previous = this._commandTail;
        const task = (async () => {
            try {
                await previous;
                return await runMediaCommand(command.scope, stage, body, this.reportOwnerFailure);
            } finally { await command.retire('command-complete'); }
        })();
        this._commandTail = task.then(() => undefined);
        return task;
    }

    changeDevice(deviceId) {
        return this._command('microphone-device', async scope => {
            const result = await scope.run('microphone-device-configure', () => this._getSharedMicManager().runMediaCommand({ scope, reportOwnerFailure: this.reportOwnerFailure, kind: 'configure', options: { inputDeviceId: deviceId } }));
            if (result.disposition !== 'applied') return result;
            scope.commit('microphone-selected-device', () => { this._audioInputDeviceId = deviceId; });
            return await this._replaceSharedTrack(scope);
        });
    }

    followCaptureIntent() {
        return this._command('microphone-follow-intent', async scope => {
            const result = await scope.run('microphone-follow-intent-configure', () => this._getSharedMicManager().runMediaCommand({ scope, reportOwnerFailure: this.reportOwnerFailure, kind: 'configure', options: { followIntent: true } }));
            if (result.disposition !== 'applied') return result;
            return await this._replaceSharedTrack(scope);
        });
    }

    _markCaptureUnavailable(errorName) {
        this._captureUnavailable = Object.freeze({ errorName });
        this._setMicProcessingTransmitting(false);
        this.emit('micUnavailable', { errorName });
    }

    updateMicProcessingSettings(config = {}) {
        return this._command('microphone-config', async scope => {
            const normalized = this._normalizeMicProcessingConfig(config);
            const result = await scope.run('microphone-processing-configure', () => this._getSharedMicManager().runMediaCommand({ scope, reportOwnerFailure: this.reportOwnerFailure, kind: 'configure', options: { processingConfig: normalized } }));
            if (result.disposition !== 'applied') return result;
            scope.commit('microphone-config-publication', () => { this._micProcessingConfig = normalized; });
            return await this._replaceSharedTrack(scope);
        });
    }

    _syncProducerTrackFromSharedMic(microphone = this._microphone) { return this._command('microphone-replacement', scope => this._replaceSharedTrack(scope, microphone), microphone); }

    async _replaceSharedTrack(commandScope, microphone = this._microphone) {
        if (!microphone?.producer) return mediaResult('target-gone', 'microphone-producer-absent');
        const candidate = { owner: null, track: null, version: null };
        candidate.owner = microphone.owner.scope.child('microphone-track');
        const retireCandidate = reason => candidate.owner.retire(reason);
        const disposeCandidate = () => microphone.current === candidate ? undefined : retireCandidate('candidate-abandoned');
        commandScope.adopt('microphone-candidate', candidate, disposeCandidate);
        const old = microphone.current;
        const result = await runMediaCommand(commandScope, 'microphone-track-command', async scope => {
            const result = await scope.run('microphone-track-clone', () => this._getSharedMicManager().runMediaCommand({
                reportOwnerFailure: this.reportOwnerFailure, scope: candidate.owner.scope, kind: 'clone' }));
            if (result.disposition !== 'applied') return result;
            scope.commit('microphone-track-candidate', () => {
                candidate.track = result.value.track;
                candidate.version = result.value.version;
                candidate.track.enabled = this._transmissionAllowed();
            });
            return await scope.run('microphone-track-replace', () => this.replaceProducerTrack(microphone.producer.id, {
                scope, track: candidate.track, retire: retireCandidate, commit: () => scope.commit('microphone-track-index', () => {
                    microphone.current = candidate;
                    this._activeMicTrack = candidate.track;
                    this._appliedSharedTrackVersion = candidate.version;
                    this._captureUnavailable = null;
                    candidate.track.enabled = this._transmissionAllowed();
                }) }));
        }, this.reportOwnerFailure);
            if (!result.replacementCommitted) {
                await retireCandidate('clone-ended');
                return result;
            }
            const retired = old.owner ? null : await commandScope.run('microphone-previous-track-retire', () => this._getSharedMicManager().retireTrack(old.track, 'track-replaced'));
            const retirement = old.owner ? await old.owner.retire('track-replaced') : retired.value;
            const failures = retirement ? [...retirement.disposerFailures, ...retirement.bodyFailures] : [];
            for (const failure of failures) this.reportOwnerFailure(failure);
            if (failures.length) return Object.freeze({ ...mediaResult('failed', 'previous-track-retirement-failed', candidate.track, failures[0].error), replacementCommitted: true });
            if (microphone.monitorState && !microphone.monitorState.owner.scope.retired) {
                const retirement = await microphone.monitorState.owner.retire('monitor-track-replaced');
                const failures = [...retirement.disposerFailures, ...retirement.bodyFailures];
                for (const failure of failures) this.reportOwnerFailure(failure);
                if (failures.length) return Object.freeze({ ...mediaResult('failed', 'previous-monitor-retirement-failed', candidate.track, failures[0].error), replacementCommitted: true });
                const monitored = await this._startLocalLevelMonitor(microphone);
                if (monitored.disposition !== 'applied') return Object.freeze({ ...monitored, replacementCommitted: true });
            }
            const reconciled = await this._reconcileTransmission(microphone);
            return reconciled.disposition === 'applied' ? result : Object.freeze({ ...reconciled, replacementCommitted: true });
    }

    async _startLocalLevelMonitor(microphone) {
        if (microphone.owner.scope.retired) return mediaResult('target-gone', 'microphone-retired');
        const state = { owner: null, monitor: null, track: null };
        const owner = microphone.owner.scope.child('microphone-monitor', { stop: () => {
            state.monitor?.detach();
            if (microphone.monitorState === state) { microphone.monitor = null; microphone.monitorState = null; }
        } });
        state.owner = owner;
        const result = await runMediaCommand(owner.scope, 'microphone-monitor-start', async scope => {
            const result = await scope.run('microphone-monitor-clone', () => this._getSharedMicManager().runMediaCommand({ reportOwnerFailure: this.reportOwnerFailure, scope, kind: 'clone' }));
            if (result.disposition !== 'applied') return result;
            const track = result.value.track;
            const monitor = scope.adopt('monitor-source', this._getSharedMicManager().beginMonitoring({ source: new MediaStream([track]) }), async source => {
                const outcome = await source.detach();
                const failures = [...outcome.disposerFailures, ...outcome.bodyFailures];
                if (failures.length === 1) throw failures[0].error;
                if (failures.length) throw new AggregateError(failures.map(failure => failure.error), 'Microphone monitor retirement failed');
            });
            scope.commit('microphone-monitor-source', () => { state.monitor = monitor; microphone.monitor = monitor; microphone.monitorState = state; });
            scope.adopt('monitor-level-listener', this._getSharedMicManager().subscribeLevel(level => { if (!scope.retired) scope.commit('microphone-level', () => this._handleLocalMicLevel(level)); }), unsubscribe => unsubscribe());
            return await scope.run('microphone-monitor-ready', () => monitor.ready);
        }, this.reportOwnerFailure);
        if (result.disposition !== 'applied') await owner.retire('monitor-ended');
        return result;
    }

    isEnabled() { return Boolean(this._micProducer); }
    isMuted() {
        if (!this._micProducer) return true;
        return this._micProducer.paused || !this._micProducer.track.enabled;
    }
    getTransmissionState() {
        if (this._captureUnavailable) return 'unavailable';
        if (!this.isEnabled()) return 'disabled';
        if (this.getLoopbackMuteRequested()) return 'held';
        return this.isMuted() ? 'muted' : 'transmitting';
    }
    stopMedia() { super.stopMedia(); this._microphone?.owner.retire('microphone-stopped'); }


    _syncSharedStatusCache() {

        const sharedMicManager = this._getSharedMicManager();
        const status = sharedMicManager.getStatus?.() || {};
        this._processingStatus = {
            effectiveMode: status.effectiveMode || this._effectiveMicMode(this._micProcessingConfig),
            processingEngine: status.processingEngine || this._micProcessingEngine(this._micProcessingConfig),
            resamplerMode: status.resamplerMode || this._micResamplerMode(this._micProcessingConfig),
            healthy: !!status.healthy,
            utilPercent: Number(status.utilPercent || 0),
            severity: status.severity || 'none',
            warning: status.warning || ''
        };
    }

    _getSharedMicManager() {
        const sharedMicManager = this.getSharedMicManager();
        if (!sharedMicManager) {
            throw new Error('SharedMicManager is unavailable');
        }
        return sharedMicManager;
    }

    _setMicProcessingTransmitting(transmitting) {
        this._getSharedMicManager().setTransmitting(transmitting);
    }

    _normalizeMicProcessingConfig(config) {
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
            outputVolume: Number.isFinite(Number(config.outputVolume)) ? Number(config.outputVolume) : 100,
            gateThresholdDb: Number.isFinite(Number(config.gateThresholdDb)) ? Number(config.gateThresholdDb) : -50
        };
    }

    _effectiveMicMode(config = this._micProcessingConfig) {
        const micProcessingConfigApi = this.getMicProcessingConfigApi();
        if (micProcessingConfigApi?.getEffectiveMode) {
            return micProcessingConfigApi.getEffectiveMode(config);
        }
        return config.enabled === false ? 'raw' : (config.mode || 'native');
    }

    _micProcessingEngine(config = this._micProcessingConfig) {
        const micProcessingConfigApi = this.getMicProcessingConfigApi();
        if (micProcessingConfigApi?.getProcessingEngine) {
            return micProcessingConfigApi.getProcessingEngine(config);
        }

        const effectiveMode = this._effectiveMicMode(config);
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

    _micResamplerMode(config = this._micProcessingConfig) {
        const micProcessingConfigApi = this.getMicProcessingConfigApi();
        if (micProcessingConfigApi?.getResamplerMode) {
            return micProcessingConfigApi.getResamplerMode(config);
        }

        const effectiveMode = this._effectiveMicMode(config);
        if (effectiveMode === 'dtln-optimized') {
            return 'optimized';
        }
        if (effectiveMode === 'dtln' || effectiveMode === 'native-dtln-light') {
            return 'standard';
        }
        return 'none';
    }

    getCurrentDeviceId() {
        return this._audioInputDeviceId;
    }

    getDebugInfo() {
        this._syncSharedStatusCache();

        return {
            ...super.getDebugInfo(),
            micProducer: this._micProducer ? {
                id: this._micProducer.id,
                paused: this._micProducer.paused,
                closed: this._micProducer.closed
            } : null,
            audioInputDeviceId: this._audioInputDeviceId,
            isEnabled: this.isEnabled(),
            isMuted: this.isMuted(),
            micProcessing: {
                config: this._micProcessingConfig,
                effectiveMode: this._processingStatus.effectiveMode,
                processingEngine: this._processingStatus.processingEngine,
                resamplerMode: this._processingStatus.resamplerMode,
                utilPercent: this._processingStatus.utilPercent,
                severity: this._processingStatus.severity,
                healthy: this._processingStatus.healthy,
                warning: this._processingStatus.warning
            },
            sharedMic: this._getSharedMicManager().getDebugInfo()
        };
    }

    _handleLocalMicLevel(level) {
        const transmitting = Boolean(this._micProducer)
            && this._micProducer.closed !== true
            && !this.isMuted();
        const nowMs = Date.now();
        if (transmitting && Number(level) >= SELF_SPEAKING_LEVEL_THRESHOLD) {
            this._selfSpeakingLastAboveMs = nowMs;
            this._setSelfSpeaking(true);
            return;
        }
        if (!transmitting || nowMs - this._selfSpeakingLastAboveMs >= SELF_SPEAKING_RELEASE_MS) {
            this._setSelfSpeaking(false);
        }
    }

    _setSelfSpeaking(speaking) {
        if (this._selfSpeaking === speaking) {
            return;
        }
        this._selfSpeaking = speaking;
        this.emit('selfSpeakingChanged', {
            peerId: this.stateManager?.peerId ?? null,
            speaking
        });
    }

 }

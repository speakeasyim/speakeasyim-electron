import { reportOwnerFailure } from '../mediasoup/voiceOwnerResults.js';

export class MicProcessingPipeline {
    constructor(dependencies = {}) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('MicProcessingPipeline requires a dependencies object');
        }
        if (typeof dependencies.getMicProcessingConfigApi !== 'function') {
            throw new Error('MicProcessingPipeline requires function dependency: getMicProcessingConfigApi');
        }
        if (typeof dependencies.resolveWorkletUrl !== 'function') {
            throw new Error('MicProcessingPipeline requires function dependency: resolveWorkletUrl');
        }
        if (typeof dependencies.loadWasmBinary !== 'function') {
            throw new Error('MicProcessingPipeline requires function dependency: loadWasmBinary');
        }
        if (!dependencies.audioContext || typeof dependencies.audioContext !== 'object') {
            throw new Error('MicProcessingPipeline requires object dependency: audioContext');
        }

        if (typeof dependencies.ownerScope?.wait !== 'function') throw new TypeError('MicProcessingPipeline requires ownerScope');
        this.scope = dependencies.ownerScope;
        this.logger = dependencies.logger;
        this.getMicProcessingConfigApi = dependencies.getMicProcessingConfigApi;
        this.resolveWorkletUrl = dependencies.resolveWorkletUrl;
        this.loadWasmBinary = dependencies.loadWasmBinary;

        this.audioContext = dependencies.audioContext;
        this.sourceNode = null;
        this.workletNode = null;
        this.mixerNode = null;
        this.destinationNode = null;

        this._config = this._normalizeConfig();
        this._transmitting = true;

        this._statusCallback = null;
        this._healthy = false;
        this._initializationWaiters = new Set();
        this._lastStatus = {
            effectiveMode: 'raw',
            processingEngine: 'raw',
            resamplerMode: 'none',
            healthy: false,
            utilPercent: 0,
            severity: 'none',
            warning: '',
            details: ''
        };
        this._lastSignalMetrics = null;
    }

    init(config = {}) {
        return this.scope.commit('microphone-pipeline-config', () => {
            this._config = this._normalizeConfig(config);
            this._healthy = false;
            this._lastStatus = {
                effectiveMode: this._effectiveMode(),
                processingEngine: this._processingEngine(),
                resamplerMode: this._resamplerMode(),
                healthy: false,
                utilPercent: 0,
                severity: 'none',
                warning: '',
                details: ''
            };
        });
    }

    setStatusCallback(callback) {
        this._statusCallback = typeof callback === 'function' ? callback : null;
    }

    setTransmitting(transmitting) {
        if (typeof transmitting !== 'boolean') {
            throw new Error('MicProcessingPipeline.setTransmitting() requires a boolean');
        }
        this._transmitting = transmitting;
        this._sendTransmittingToWorklet();
    }

    processStream(stream) {
        return this.scope.run('microphone-process', async scope => {
            if (!stream || typeof stream.getAudioTracks !== 'function') {
                throw new Error('MicProcessingPipeline.processStream() requires an audio MediaStream');
            }

            const rawTrack = stream.getAudioTracks()[0];
            if (!rawTrack) {
                throw new Error('No audio track available for mic processing');
            }

            await this._ensureAudioContext();
            await this._ensureWorklet();
            return scope.commit('microphone-graph-publication', () => {
                if (this.mixerNode) this.workletNode.disconnect(this.mixerNode);
                this._disconnectProcessingGraph();

                this.sourceNode = this.audioContext.createMediaStreamSource(stream);
                this.mixerNode = this.audioContext.createGain();
                this._applyMixerGain();
                this.destinationNode = this.audioContext.createMediaStreamDestination();
                this.sourceNode.connect(this.workletNode);
                this.workletNode.connect(this.mixerNode);
                this.mixerNode.connect(this.destinationNode);

                this._sendConfigToWorklet();

                const processedTrack = this.destinationNode.stream.getAudioTracks()[0];
                if (!processedTrack) {
                    throw new Error('Failed to create processed audio track');
                }

                return processedTrack;
            });
        });
    }

    prewarm() {
        return this.scope.run('microphone-prewarm', async scope => {
            await this._ensureAudioContext();
            await this._ensureWorklet();
            await this._waitForInitializationResult();
            this._throwIfInitializationFailed();
        });
    }

    updateConfig(config = {}) {
        this._config = this._normalizeConfig({
            ...this._config,
            ...config
        });

        this._applyMixerGain();
        this._sendConfigToWorklet();
        this._emitStatus({
            effectiveMode: this._effectiveMode(),
            processingEngine: this._processingEngine(),
            resamplerMode: this._resamplerMode(),
            healthy: this._healthy
        });
    }

    isHealthy() {
        return this._healthy;
    }

    getDiagnostics() {
        return {
            ...this._lastStatus,
            config: this._config,
            signalMetrics: this._lastSignalMetrics
        };
    }

    getAudioContext() {
        return this.audioContext;
    }

    stopMedia() {
        this._resolveInitializationWaiters();
        const failures = [];
        for (const stop of [() => this._disconnectProcessingGraph(), () => this._disposeWorklet()]) {
            try { stop(); } catch (error) { failures.push(error); }
        }
        if (failures.length) throw new AggregateError(failures, 'Microphone pipeline stop failed');
    }

    teardown() {
        this._statusCallback = null;
        this.stopMedia();
        this.audioContext = null;
        this._healthy = false;
    }

    _disconnectProcessingGraph() {
        const failures = [];
        for (const node of [this.sourceNode, this.mixerNode, this.destinationNode]) {
            try { node?.disconnect(); } catch (error) { failures.push(error); }
        }
        for (const track of this.destinationNode?.stream?.getTracks() ?? []) {
            try { track.stop(); } catch (error) { failures.push(error); }
        }
        this.sourceNode = null;
        this.mixerNode = null;
        this.destinationNode = null;
        if (failures.length) throw new AggregateError(failures, 'Microphone graph disposal failed');
    }

    _disposeWorklet() {
        const worklet = this.workletNode;
        if (!worklet) return;
        const failures = [];
        if (worklet.port) {
            try { worklet.port.postMessage({ type: 'cleanup' }); } catch (error) { failures.push(error); }
            worklet.port.onmessage = null;
        }
        try { worklet.disconnect(); } catch (error) { failures.push(error); }
        this.workletNode = null;
        if (failures.length) throw new AggregateError(failures, 'Microphone worklet disposal failed');
    }

    _normalizeConfig(config) {
        const micProcessingConfigApi = this.getMicProcessingConfigApi();
        if (micProcessingConfigApi?.normalizeMicProcessingConfig) {
            return micProcessingConfigApi.normalizeMicProcessingConfig(config);
        }

        const normalizedAdvancedBlend = (config?.advancedBlend === null
            || config?.advancedBlend === undefined
            || config?.advancedBlend === '')
            ? null
            : (Number.isFinite(Number(config?.advancedBlend)) ? Number(config.advancedBlend) : null);

        return {
            enabled: true,
            mode: 'dtln-optimized',
            preset: 'high',
            inputGain: 0,
            outputVolume: 100,
            gateThresholdDb: -50,
            ...(config && typeof config === 'object' ? config : {})
            ,
            advancedBlend: normalizedAdvancedBlend
        };
    }

    _effectiveMode() {
        const micProcessingConfigApi = this.getMicProcessingConfigApi();
        if (micProcessingConfigApi?.getEffectiveMode) {
            return micProcessingConfigApi.getEffectiveMode(this._config);
        }
        return this._config.enabled ? this._config.mode : 'raw';
    }

    _processingEngine() {
        const micProcessingConfigApi = this.getMicProcessingConfigApi();
        if (micProcessingConfigApi?.getProcessingEngine) {
            return micProcessingConfigApi.getProcessingEngine(this._config);
        }

        const effectiveMode = this._effectiveMode();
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

    _resamplerMode() {
        const micProcessingConfigApi = this.getMicProcessingConfigApi();
        if (micProcessingConfigApi?.getResamplerMode) {
            return micProcessingConfigApi.getResamplerMode(this._config);
        }

        const effectiveMode = this._effectiveMode();
        if (effectiveMode === 'dtln-optimized') {
            return 'optimized';
        }
        if (effectiveMode === 'dtln' || effectiveMode === 'native-dtln-light') {
            return 'standard';
        }
        return 'none';
    }

    _blend() {
        const micProcessingConfigApi = this.getMicProcessingConfigApi();
        if (micProcessingConfigApi?.getBlendForConfig) {
            return micProcessingConfigApi.getBlendForConfig(this._config);
        }
        return 0.75;
    }

    _inputGain() {
        const micProcessingConfigApi = this.getMicProcessingConfigApi();
        if (micProcessingConfigApi?.getInputGainForConfig) {
            return micProcessingConfigApi.getInputGainForConfig(this._config);
        }
        return 0;
    }

    _outputVolume() {
        const micProcessingConfigApi = this.getMicProcessingConfigApi();
        if (micProcessingConfigApi?.getOutputVolumeForConfig) {
            return micProcessingConfigApi.getOutputVolumeForConfig(this._config);
        }
        return Number.isFinite(Number(this._config?.outputVolume))
            ? Number(this._config.outputVolume)
            : 100;
    }

    _gateThresholdDb() {
        const micProcessingConfigApi = this.getMicProcessingConfigApi();
        if (micProcessingConfigApi?.getGateThresholdForConfig) {
            return micProcessingConfigApi.getGateThresholdForConfig(this._config);
        }
        return Number.isFinite(Number(this._config?.gateThresholdDb))
            ? Number(this._config.gateThresholdDb)
            : -50;
    }

    _applyMixerGain() {
        if (!this.mixerNode?.gain) {
            return;
        }

        const outputVolume = this._outputVolume();
        this.mixerNode.gain.value = Math.max(0, outputVolume) / 100;
    }

    _ensureAudioContext() {
        return this.scope.run('microphone-context', async scope => {
            if (!this.audioContext) {
                throw new Error('MicProcessingPipeline audioContext is unavailable');
            }

            if (this.audioContext.state !== 'running') {
                await scope.wait('microphone-context-resume', () => this.audioContext.resume());
            }
        });
    }

    _ensureWorklet() {
        return this.scope.run('microphone-worklet', async scope => {
            if (this.workletNode) {
                return;
            }

            const resolvedWorkletUrl = this.resolveWorkletUrl();
            if (!resolvedWorkletUrl) {
                throw new Error('MicProcessingPipeline resolveWorkletUrl() returned an empty value');
            }
            const processingEngine = this._processingEngine();
            let wasmBinary = null;
            if (processingEngine === 'dtln') {
                wasmBinary = await scope.wait('microphone-wasm', () => this.loadWasmBinary());
                if (!wasmBinary) {
                    throw new Error('MicProcessingPipeline loadWasmBinary() returned an empty value');
                }
            }
            const workletHref = String(resolvedWorkletUrl);

            await scope.wait('microphone-worklet-module', () => this.audioContext.audioWorklet.addModule(workletHref, { type: 'module' }));
            scope.commit('microphone-worklet-publication', () => {
                this.workletNode = new AudioWorkletNode(this.audioContext, 'dtln-processor', {
                    numberOfInputs: 1,
                    numberOfOutputs: 1,
                    outputChannelCount: [1],
                    processorOptions: {
                        effectiveMode: this._effectiveMode(),
                        processingEngine,
                        resamplerMode: this._resamplerMode(),
                        blend: this._blend(),
                        inputGain: this._inputGain(),
                        gateThresholdDb: this._gateThresholdDb(),
                        wasmBinary
                    }
                });

                this.workletNode.port.onmessage = (event) => {
                    if (!scope.retired) scope.commit('microphone-worklet-message', () => this._handleWorkletMessage(event?.data || {}));
                };

                if (processingEngine === 'raw') {
                    this._sendTransmittingToWorklet();
                    this._healthy = true;
                    this._emitStatus({
                        effectiveMode: this._effectiveMode(),
                        processingEngine,
                        resamplerMode: this._resamplerMode(),
                        healthy: true,
                        severity: 'none',
                        warning: '',
                        details: ''
                    });
                    this._resolveInitializationWaiters();
                }
            });
        });
    }

    _waitForInitializationResult(timeoutMs = 5000) {
        return this.scope.run('microphone-initialize', async scope => {
            if (this._healthy) {
                return;
            }

            await scope.wait('microphone-initialization', () => new Promise((resolve) => {
                let settled = false;
                const finish = () => {
                    if (settled) {
                        return;
                    }
                    settled = true;
                    clearTimeout(timer);
                    this._initializationWaiters.delete(finish);
                    resolve();
                };

                const timer = setTimeout(() => {
                    if (scope.retired) return finish();
                    scope.commit('microphone-initialization-timeout', () => {
                        this._emitStatus({
                            effectiveMode: this._effectiveMode(),
                            processingEngine: this._processingEngine(),
                            resamplerMode: this._resamplerMode(),
                            healthy: false,
                            severity: 'red',
                            warning: 'Audio processing initialization timed out.',
                            details: `No worklet ready status was received within ${timeoutMs} ms.`
                        });
                        reportOwnerFailure(this.logger, { owner: 'microphone-pipeline', stage: 'initialization', error: new Error('Timed out waiting for audio processing worklet initialization status') });
                        finish();
                    });
                }, timeoutMs);

                this._initializationWaiters.add(finish);
                this.scope.adopt('microphone-initialization-timer', finish, dispose => dispose());
            }));
        });
    }

    _throwIfInitializationFailed() {
        if (this._processingEngine() === 'raw' || this._healthy) {
            return;
        }

        const warning = this._lastStatus.warning || 'Audio processing did not become healthy during activation.';
        const details = this._lastStatus.details ? ` ${this._lastStatus.details}` : '';
        throw new Error(`${warning}${details}`);
    }

    _resolveInitializationWaiters() {
        const waiters = Array.from(this._initializationWaiters);
        this._initializationWaiters.clear();
        for (const resolve of waiters) {
            try {
                resolve();
            } catch (_) {}
        }
    }

    _sendConfigToWorklet() {
        if (!this.workletNode?.port) {
            return;
        }

        this.workletNode.port.postMessage({
            type: 'config',
            effectiveMode: this._effectiveMode(),
            processingEngine: this._processingEngine(),
            resamplerMode: this._resamplerMode(),
            blend: this._blend(),
            inputGain: this._inputGain(),
            gateThresholdDb: this._gateThresholdDb()
        });
    }

    _sendTransmittingToWorklet() {
        if (!this.workletNode?.port) {
            return;
        }

        this.workletNode.port.postMessage({
            type: 'transmit-state',
            transmitting: this._transmitting
        });
    }

    _handleWorkletMessage(message) {
        if (!message || typeof message !== 'object') {
            return;
        }

        if (message.type === 'ready') {
            this._sendTransmittingToWorklet();
            this._healthy = true;
            this._emitStatus({
                effectiveMode: this._effectiveMode(),
                processingEngine: this._processingEngine(),
                resamplerMode: this._resamplerMode(),
                healthy: true,
                severity: 'none',
                warning: '',
                details: ''
            });
            this._resolveInitializationWaiters();
            return;
        }

        if (message.type === 'bypass') {
            const bypassReason = message.reason || 'unknown';
            const bypassDetails = typeof message.details === 'string'
                ? message.details.trim()
                : '';

            reportOwnerFailure(this.logger, { owner: 'microphone-pipeline', stage: 'bypass',
                error: new Error(`Audio processing failed: ${bypassReason}: ${bypassDetails}`) });

            this._healthy = false;
            this._emitStatus({
                effectiveMode: this._effectiveMode(),
                processingEngine: this._processingEngine(),
                resamplerMode: this._resamplerMode(),
                healthy: false,
                severity: 'red',
                warning: `Audio processing failed (${bypassReason})`,
                details: bypassDetails
            });
            this._resolveInitializationWaiters();
            return;
        }

        if (message.type === 'fatal') {
            const fatalReason = message.reason || 'unknown';
            const fatalDetails = typeof message.details === 'string'
                ? message.details.trim()
                : '';

            reportOwnerFailure(this.logger, { owner: 'microphone-pipeline', stage: 'fatal',
                error: new Error(`Audio processing fatal error: ${fatalReason}: ${fatalDetails}`) });

            this._healthy = false;
            this._emitStatus({
                effectiveMode: this._effectiveMode(),
                processingEngine: this._processingEngine(),
                resamplerMode: this._resamplerMode(),
                healthy: false,
                severity: 'red',
                warning: `Audio processing fatal error (${fatalReason})`,
                details: fatalDetails
            });
            this._resolveInitializationWaiters();
            return;
        }

        if (message.type === 'perf') {
            const utilPercent = Number(message.utilPercent || 0);
            const severity = message.severity || 'none';
            let warning = '';

            if (severity === 'yellow') {
                warning = 'Audio processing load is elevated (>35% for 10s).';
            } else if (severity === 'red') {
                warning = 'Audio processing load is critical (>60% for 5s).';
            }

            this._emitStatus({
                effectiveMode: this._effectiveMode(),
                processingEngine: this._processingEngine(),
                resamplerMode: this._resamplerMode(),
                healthy: this._healthy,
                utilPercent,
                severity,
                warning,
                frameMs: Number(message.frameMs || 0)
            });

            return;
        }

        if (message.type === 'log') {
            const level = message.level === 'error' ? 'error' : 'debug';
            const text = typeof message.message === 'string' ? message.message : 'Mic processing worklet log';
            const details = typeof message.details === 'string' ? message.details : '';
            const logger = level === 'error' ? this.logger?.client?.error : this.logger?.client?.debug;
            if (details) {
                logger?.call(this.logger?.client, `[MicProcessingPipeline] ${text}:`, details);
            } else {
                logger?.call(this.logger?.client, `[MicProcessingPipeline] ${text}`);
            }
            return;
        }

        if (message.type === 'signal') {
            this._lastSignalMetrics = {
                effectiveMode: message.effectiveMode || this._effectiveMode(),
                processingEngine: message.processingEngine || this._processingEngine(),
                resamplerMode: message.resamplerMode || this._resamplerMode(),
                blend: Number(message.blend || 0),
                inputGainDb: Number(message.inputGainDb || 0),
                inputRmsDb: Number(message.inputRmsDb || 0),
                preProcessRmsDb: Number(message.preProcessRmsDb || 0),
                outputRmsDb: Number(message.outputRmsDb || 0),
                deltaRmsDb: Number(message.deltaRmsDb || 0),
                diffRmsDb: Number(message.diffRmsDb || 0),
                inputPeakDb: Number(message.inputPeakDb || 0),
                outputPeakDb: Number(message.outputPeakDb || 0)
            };
        }
    }

    _emitStatus(patch) {
        this._lastStatus = {
            ...this._lastStatus,
            ...patch
        };

        if (this._statusCallback) {
            try {
                this._statusCallback(this._lastStatus);
            } catch (error) {
                this.logger?.client?.warn?.('[MicProcessingPipeline] Status callback failed:', error);
            }
        }
    }
}

export default MicProcessingPipeline;

import { createDtlnWasmRuntime } from './vendor/dtln-wasm-runtime.js';
import { Rnnoise } from './vendor/rnnoise.js';

const INPUT_SAMPLE_RATE = 48000;
const DTLN_SAMPLE_RATE = 16000;
const DTLN_FRAME_SIZE = 512;
const RESAMPLE_RATIO = INPUT_SAMPLE_RATE / DTLN_SAMPLE_RATE;
const INPUT_FRAME_SIZE = DTLN_FRAME_SIZE * RESAMPLE_RATIO;
const FRAME_DURATION_MS = (INPUT_FRAME_SIZE / INPUT_SAMPLE_RATE) * 1000;
const RNNOISE_FRAME_SIZE = 480;
const RNNOISE_PCM_SCALE = 32768;
const RNNOISE_FRAME_DURATION_MS = (RNNOISE_FRAME_SIZE / INPUT_SAMPLE_RATE) * 1000;
const WARN_YELLOW_UTIL = 35;
const WARN_YELLOW_DURATION_MS = 10000;
const WARN_RED_UTIL = 60;
const WARN_RED_DURATION_MS = 5000;
const SIGNAL_POST_INTERVAL_MS = 1000;
const DB_FLOOR = -120;
const GATE_THRESHOLD_MIN_DB = -80;
const GATE_THRESHOLD_MAX_DB = -20;
const GATE_ATTACK_MS = 5;      // fast — avoid clipping speech onsets
const GATE_HOLD_MS = 150;      // keep gate open through brief mid-word dips
const GATE_RELEASE_MS = 200;   // gentle — no audible chop on word endings
const GATE_DETECTOR_RELEASE_MS = 50; // envelope-detector smoothing, independent of gain smoothing

function getNowMs() {
    if (typeof globalThis.performance?.now === 'function') {
        return globalThis.performance.now();
    }

    if (typeof Date === 'function' && typeof Date.now === 'function') {
        return Date.now();
    }

    if (typeof currentTime === 'number') {
        return currentTime * 1000;
    }

    return 0;
}

function amplitudeToDbfs(amplitude) {
    if (!Number.isFinite(amplitude) || amplitude <= 0) {
        return DB_FLOOR;
    }

    return Math.max(DB_FLOOR, 20 * Math.log10(amplitude));
}

function measureSignal(frame) {
    let sumSquares = 0;
    let peak = 0;

    for (let i = 0; i < frame.length; i++) {
        const sample = Number(frame[i]) || 0;
        const abs = Math.abs(sample);
        sumSquares += sample * sample;
        if (abs > peak) {
            peak = abs;
        }
    }

    const rms = Math.sqrt(sumSquares / frame.length);
    return {
        rmsDb: amplitudeToDbfs(rms),
        peakDb: amplitudeToDbfs(peak)
    };
}

function measureDifference(a, b) {
    let sumSquares = 0;

    for (let i = 0; i < a.length; i++) {
        const diff = (Number(a[i]) || 0) - (Number(b[i]) || 0);
        sumSquares += diff * diff;
    }

    return amplitudeToDbfs(Math.sqrt(sumSquares / a.length));
}

function clampAudioSample(sample) {
    return Math.max(-1, Math.min(1, sample));
}

function normalizeProcessingEngine(engine) {
    if (engine === 'raw' || engine === 'rnnoise' || engine === 'dtln') {
        return engine;
    }
    return 'raw';
}

function normalizeResamplerMode(mode) {
    if (mode === 'optimized' || mode === 'standard' || mode === 'none') {
        return mode;
    }
    return 'none';
}

function isAllocationFailure(error) {
    const text = String(error?.message || error || '');  
    return /out of memory|oom|allocation failed|cannot allocate|array buffer allocation failed|WebAssembly\.Memory/i.test(text);
}

class DTLNProcessor extends AudioWorkletProcessor {
    constructor(options = {}) {
        super();

        const processorOptions = options.processorOptions || {};

        this._effectiveMode = typeof processorOptions.effectiveMode === 'string'
            ? processorOptions.effectiveMode
            : 'raw';
        this._processingMode = normalizeProcessingEngine(processorOptions.processingEngine);
        this._resamplerMode = normalizeResamplerMode(processorOptions.resamplerMode);
        this._blend = Number.isFinite(Number(processorOptions.blend))
            ? Math.max(0, Math.min(1, Number(processorOptions.blend)))
            : 1;
        this._inputGainDb = Number.isFinite(Number(processorOptions.inputGain))
            ? Math.max(-12, Math.min(24, Number(processorOptions.inputGain)))
            : 0;
        this._wasmBinary = this._normalizeWasmBinary(processorOptions.wasmBinary);
        this._inputGainLinear = Math.pow(10, this._inputGainDb / 20);
        this._gateThresholdDb = Number.isFinite(Number(processorOptions.gateThresholdDb))
            ? Math.max(GATE_THRESHOLD_MIN_DB, Math.min(GATE_THRESHOLD_MAX_DB, Number(processorOptions.gateThresholdDb)))
            : -50;
        this._gateThresholdLinear = Math.pow(10, this._gateThresholdDb / 20);
        // Coefficient math uses the AudioWorkletGlobalScope sampleRate global, not
        // INPUT_SAMPLE_RATE: the sample-rate bypass check only runs for non-raw
        // modes, and the gate must stay correct in raw mode too.
        this._gateAttackCoeff = Math.exp(-1 / (GATE_ATTACK_MS / 1000 * sampleRate));
        this._gateReleaseCoeff = Math.exp(-1 / (GATE_RELEASE_MS / 1000 * sampleRate));
        this._gateDetectorReleaseCoeff = Math.exp(-1 / (GATE_DETECTOR_RELEASE_MS / 1000 * sampleRate));
        this._gateHoldSamples = Math.round(GATE_HOLD_MS / 1000 * sampleRate);
        this._gateHoldSamplesRemaining = 0;
        this._gateDetectorEnvelope = 0;
        this._gateGain = 1; // start open; avoids gating the very first frame before the detector has settled

        this._inputFrame = new Float32Array(INPUT_FRAME_SIZE);
        this._dtlnInputFrame = new Float32Array(DTLN_FRAME_SIZE);
        this._dtlnOutputFrame = new Float32Array(DTLN_FRAME_SIZE);
        this._processed48kFrame = new Float32Array(INPUT_FRAME_SIZE);
        this._outputFrame = new Float32Array(INPUT_FRAME_SIZE);
        this._inputFill = 0;
        this._outputRead = INPUT_FRAME_SIZE;

        this._rnnoiseInputFrame = new Float32Array(RNNOISE_FRAME_SIZE);
        this._rnnoiseOutputFrame = new Float32Array(RNNOISE_FRAME_SIZE);
        this._rnnoiseInputFill = 0;
        this._rnnoiseOutputRead = RNNOISE_FRAME_SIZE;

        this._runtime = null;
        this._handle = 0;
        this._hasHandle = false;
        this._rnnoiseModule = null;
        this._rnnoiseState = null;

        this._ready = false;
        this._bypassReason = null;
        this._healthy = false;
        this._transmitting = true;
        this._initializing = false;
        this._initializationGeneration = 0;
        this._initializingGeneration = 0;

        this._lastPerfPostMs = 0;
        this._lastSignalPostMs = 0;
        this._over35Ms = 0;
        this._over60Ms = 0;
        this._lastSeverity = 'none';

        this.port.onmessage = (event) => {
            const data = event?.data || {};
            if (data.type === 'cleanup') {
                try {
                    this._disposeProcessingResources();
                } catch (error) {
                    this._postLog('error', 'DTLN cleanup failed', String(error?.message || error));
                }
                this._ready = false;
                this._healthy = false;
                return;
            }

            if (data.type === 'config') {
                if (typeof data.effectiveMode === 'string') {
                    this._effectiveMode = data.effectiveMode;
                }
                if (typeof data.processingEngine === 'string') {
                    this._processingMode = normalizeProcessingEngine(data.processingEngine);
                }
                if (typeof data.resamplerMode === 'string') {
                    this._resamplerMode = normalizeResamplerMode(data.resamplerMode);
                }
                if (Number.isFinite(Number(data.blend))) {
                    this._blend = Math.max(0, Math.min(1, Number(data.blend)));
                }
                if (Number.isFinite(Number(data.inputGain))) {
                    this._inputGainDb = Math.max(-12, Math.min(24, Number(data.inputGain)));
                    this._inputGainLinear = Math.pow(10, this._inputGainDb / 20);
                }
                if (Number.isFinite(Number(data.gateThresholdDb))) {
                    this._gateThresholdDb = Math.max(GATE_THRESHOLD_MIN_DB, Math.min(GATE_THRESHOLD_MAX_DB, Number(data.gateThresholdDb)));
                    this._gateThresholdLinear = Math.pow(10, this._gateThresholdDb / 20);
                }

                if (this._processingMode === 'raw') {
                    this._bypassReason = null;
                    this._ready = true;
                    this._healthy = true;
                    this._over35Ms = 0;
                    this._over60Ms = 0;
                    this._lastSeverity = 'none';
                    this.port.postMessage({ type: 'ready' });
                } else if ((!this._ready || !this._hasProcessingHandle() || this._bypassReason === 'runtime-failed') && !this._initializing) {
                    this._initialize();
                }
                return;
            }

            if (data.type === 'transmit-state') {
                this._setTransmitting(data.transmitting);
            }
        };

        this._initialize();
    }

    async _initialize() {
        if (this._initializing) {
            return;
        }
        const generation = ++this._initializationGeneration;
        this._initializing = true;
        this._initializingGeneration = generation;

        if (this._processingMode === 'raw') {
            this._bypassReason = null;
            this._ready = true;
            this._healthy = true;
            this._over35Ms = 0;
            this._over60Ms = 0;
            this._lastSeverity = 'none';
            this.port.postMessage({ type: 'ready' });
            if (this._isInitializationCurrent(generation)) {
                this._initializing = false;
                this._initializingGeneration = 0;
            }
            return;
        }

        if (sampleRate !== INPUT_SAMPLE_RATE) {
            this._setBypass('unsupported-sample-rate', `Mic processing requires ${INPUT_SAMPLE_RATE} Hz AudioContext sample rate; received ${sampleRate} Hz`);
            if (this._isInitializationCurrent(generation)) {
                this._initializing = false;
                this._initializingGeneration = 0;
            }
            return;
        }

        try {
            if (this._processingMode === 'rnnoise') {
                const rnnoiseModule = this._rnnoiseModule || await Rnnoise.load();
                if (!this._isInitializationCurrent(generation)) {
                    return;
                }
                if (rnnoiseModule.frameSize !== RNNOISE_FRAME_SIZE) {
                    throw new Error(`RNNoise frame size ${rnnoiseModule.frameSize} is not supported; expected ${RNNOISE_FRAME_SIZE}`);
                }
                const rnnoiseState = rnnoiseModule.createDenoiseState();
                if (!this._isInitializationCurrent(generation)) {
                    rnnoiseState.destroy();
                    return;
                }
                this._cleanupNativeState();
                this._rnnoiseModule = rnnoiseModule;
                this._rnnoiseState = rnnoiseState;
            } else if (!this._runtime) {
                if (!this._wasmBinary) {
                    throw new Error('DTLN wasm binary is unavailable');
                }

                const runtime = await createDtlnWasmRuntime(this._wasmBinary, {
                    onLog: (level, message) => this._postLog(level, 'DTLN wasm log', message)
                });
                if (!this._isInitializationCurrent(generation)) {
                    runtime.dispose?.();
                    return;
                }
                this._runtime = runtime;
            }

            if (!this._isInitializationCurrent(generation)) {
                return;
            }
            if (this._processingMode === 'raw') {
                this._bypassReason = null;
                this._ready = true;
                this._healthy = true;
                this.port.postMessage({ type: 'ready' });
                return;
            }

            if (this._processingMode === 'dtln') {
                this._cleanupNativeState();
                this._handle = this._runtime.create();
                this._hasHandle = true;
            }

            this._bypassReason = null;
            this._ready = true;
            this._healthy = true;
            this._over35Ms = 0;
            this._over60Ms = 0;
            this._lastSeverity = 'none';
            this.port.postMessage({ type: 'ready' });
        } catch (error) {
            if (isAllocationFailure(error)) {
                const details = String(error?.message || error);
                this._disposeProcessingResources();
                this.port.postMessage({
                    type: 'fatal',
                    reason: 'allocation-failed',
                    details
                });
                throw error;
            }
            this._setBypass('init-failed', String(error?.message || error));
        } finally {
            if (this._isInitializationCurrent(generation)) {
                this._initializing = false;
                this._initializingGeneration = 0;
            }
        }
    }

    _isInitializationCurrent(generation) {
        return this._initializationGeneration === generation
            && this._initializingGeneration === generation;
    }

    _postLog(level, message, details = '') {
        this.port.postMessage({
            type: 'log',
            level,
            message,
            details
        });
    }

    _setBypass(reason, details = '') {
        let bypassDetails = details;
        this._bypassReason = reason;
        this._ready = false;
        this._healthy = false;
        this._over35Ms = 0;
        this._over60Ms = 0;
        this._lastSeverity = 'none';

        if (reason === 'runtime-failed') {
            try {
                this._cleanupNativeState();
            } catch (error) {
                const cleanupDetails = `DTLN cleanup failed: ${String(error?.message || error)}`;
                bypassDetails = bypassDetails ? `${bypassDetails}; ${cleanupDetails}` : cleanupDetails;
            }
        }

        this.port.postMessage({
            type: 'bypass',
            reason,
            details: bypassDetails
        });
    }

    _normalizeWasmBinary(wasmBinary) {
        if (wasmBinary instanceof ArrayBuffer) {
            return wasmBinary.slice(0);
        }

        if (ArrayBuffer.isView(wasmBinary)) {
            return wasmBinary.buffer.slice(
                wasmBinary.byteOffset,
                wasmBinary.byteOffset + wasmBinary.byteLength
            );
        }

        return null;
    }

    _cleanupNativeState() {
        if (this._rnnoiseState) {
            this._rnnoiseState.destroy();
            this._rnnoiseState = null;
        }

        if (!this._runtime || !this._hasHandle) {
            return;
        }

        const handle = this._handle;
        this._handle = 0;
        this._hasHandle = false;
        this._runtime.destroy(handle);
    }

    _disposeProcessingResources() {
        this._initializationGeneration += 1;
        this._initializingGeneration = 0;
        this._initializing = false;
        this._cleanupNativeState();

        if (this._runtime?.dispose) {
            this._runtime.dispose();
        }

        this._runtime = null;
        this._wasmBinary = null;
        this._rnnoiseModule = null;
        this._bypassReason = null;
        this._ready = false;
        this._healthy = false;
        this._initializing = false;
    }

    _hasProcessingHandle() {
        if (this._processingMode === 'rnnoise') {
            return Boolean(this._rnnoiseState);
        }
        if (this._processingMode === 'dtln') {
            return this._hasHandle;
        }
        return true;
    }

    _setTransmitting(transmitting) {
        if (typeof transmitting !== 'boolean') {
            throw new Error('DTLNProcessor transmit-state requires a boolean transmitting value');
        }
        if (this._transmitting === transmitting) {
            return;
        }

        this._transmitting = transmitting;
        if (!transmitting) {
            return;
        }

        this._inputFill = 0;
        this._outputRead = INPUT_FRAME_SIZE;
        this._rnnoiseInputFill = 0;
        this._rnnoiseOutputRead = RNNOISE_FRAME_SIZE;
        this._gateDetectorEnvelope = 0;
        this._gateHoldSamplesRemaining = 0;
        this._gateGain = 0;
    }

    // noise gate: per-sample envelope follower applied before the sample
    // enters the frame buffers, so gated-out audio never reaches DTLN/RNNoise
    // (or the raw copy path) in any mode.
    _applyNoiseGate(sample) {
        const level = Math.abs(sample);
        this._gateDetectorEnvelope = level > this._gateDetectorEnvelope
            ? level
            : this._gateDetectorEnvelope * this._gateDetectorReleaseCoeff;

        const isAboveThreshold = this._gateDetectorEnvelope >= this._gateThresholdLinear;
        if (isAboveThreshold) {
            this._gateHoldSamplesRemaining = this._gateHoldSamples;
        } else if (this._gateHoldSamplesRemaining > 0) {
            this._gateHoldSamplesRemaining--;
        }

        const targetGain = (isAboveThreshold || this._gateHoldSamplesRemaining > 0) ? 1 : 0;
        const coeff = targetGain > this._gateGain ? this._gateAttackCoeff : this._gateReleaseCoeff;
        this._gateGain = (coeff * this._gateGain) + ((1 - coeff) * targetGain);

        return sample * this._gateGain;
    }

    _downsampleInputFrame() {
        for (let i = 0; i < DTLN_FRAME_SIZE; i++) {
            const source = i * RESAMPLE_RATIO;
            this._dtlnInputFrame[i] = (
                this._inputFrame[source]
                + this._inputFrame[source + 1]
                + this._inputFrame[source + 2]
            ) / RESAMPLE_RATIO;
        }
    }

    _upsampleDtlnOutputFrame() {
        if (this._resamplerMode === 'optimized') {
            this._upsampleDtlnOutputFrameOptimized();
            return;
        }

        for (let i = 0; i < DTLN_FRAME_SIZE; i++) {
            const current = this._dtlnOutputFrame[i];
            const next = i + 1 < DTLN_FRAME_SIZE ? this._dtlnOutputFrame[i + 1] : current;
            const delta = next - current;
            const target = i * RESAMPLE_RATIO;

            this._processed48kFrame[target] = current;
            this._processed48kFrame[target + 1] = current + delta / RESAMPLE_RATIO;
            this._processed48kFrame[target + 2] = current + (2 * delta) / RESAMPLE_RATIO;
        }
    }

    _upsampleDtlnOutputFrameOptimized() {
        for (let outputIndex = 0; outputIndex < INPUT_FRAME_SIZE; outputIndex++) {
            const sourcePosition = outputIndex / RESAMPLE_RATIO;
            const sourceIndex = Math.floor(sourcePosition);
            const fraction = sourcePosition - sourceIndex;
            const previous = this._dtlnOutputFrame[Math.max(0, sourceIndex - 1)];
            const current = this._dtlnOutputFrame[sourceIndex];
            const next = this._dtlnOutputFrame[Math.min(DTLN_FRAME_SIZE - 1, sourceIndex + 1)];
            const following = this._dtlnOutputFrame[Math.min(DTLN_FRAME_SIZE - 1, sourceIndex + 2)];
            const fraction2 = fraction * fraction;
            const fraction3 = fraction2 * fraction;

            this._processed48kFrame[outputIndex] = 0.5 * (
                (2 * current)
                + ((-previous + next) * fraction)
                + ((2 * previous - 5 * current + 4 * next - following) * fraction2)
                + ((-previous + 3 * current - 3 * next + following) * fraction3)
            );
        }
    }

    _copyRawInputToOutput() {
        for (let i = 0; i < INPUT_FRAME_SIZE; i++) {
            this._outputFrame[i] = clampAudioSample(this._inputFrame[i]);
        }
        this._outputRead = 0;
    }

    _processFullFrame() {
        const rawFrame = this._inputFrame;
        const gain = this._inputGainLinear;
        const inputMetrics = measureSignal(rawFrame);

        if (gain !== 1) {
            for (let i = 0; i < INPUT_FRAME_SIZE; i++) {
                rawFrame[i] *= gain;
            }
        }

        const preProcessMetrics = measureSignal(rawFrame);

        if (!this._ready || this._bypassReason || this._processingMode === 'raw') {
            this._copyRawInputToOutput();
            this._maybePostSignalMetrics(inputMetrics, preProcessMetrics);
            return;
        }

        const start = getNowMs();

        try {
            this._downsampleInputFrame();
            this._runtime.denoise(this._handle, this._dtlnInputFrame, this._dtlnOutputFrame);
            this._upsampleDtlnOutputFrame();

            const blend = this._blend;
            for (let i = 0; i < INPUT_FRAME_SIZE; i++) {
                const sample = rawFrame[i] * (1 - blend) + this._processed48kFrame[i] * blend;
                this._outputFrame[i] = clampAudioSample(sample);
            }
            this._outputRead = 0;
        } catch (error) {
            this._setBypass('runtime-failed', String(error?.message || error));
            this._copyRawInputToOutput();
            return;
        }

        const elapsedMs = Math.max(0, getNowMs() - start);
        const utilPercent = (elapsedMs / FRAME_DURATION_MS) * 100;

        if (utilPercent > WARN_YELLOW_UTIL) {
            this._over35Ms += FRAME_DURATION_MS;
        } else {
            this._over35Ms = 0;
        }

        if (utilPercent > WARN_RED_UTIL) {
            this._over60Ms += FRAME_DURATION_MS;
        } else {
            this._over60Ms = 0;
        }

        let severity = 'none';
        if (this._over60Ms >= WARN_RED_DURATION_MS) {
            severity = 'red';
        } else if (this._over35Ms >= WARN_YELLOW_DURATION_MS) {
            severity = 'yellow';
        }

        const nowMs = currentTime * 1000;
        if (severity !== this._lastSeverity || (nowMs - this._lastPerfPostMs) >= 1000) {
            this._lastSeverity = severity;
            this._lastPerfPostMs = nowMs;
            this.port.postMessage({
                type: 'perf',
                utilPercent,
                frameMs: elapsedMs,
                over35Ms: this._over35Ms,
                over60Ms: this._over60Ms,
                severity,
                healthy: this._healthy
            });
        }

        this._maybePostSignalMetrics(inputMetrics, preProcessMetrics);
    }

    _copyRawRnnoiseInputToOutput() {
        for (let i = 0; i < RNNOISE_FRAME_SIZE; i++) {
            this._rnnoiseOutputFrame[i] = clampAudioSample(this._rnnoiseInputFrame[i]);
        }
        this._rnnoiseOutputRead = 0;
    }

    _processFullRnnoiseFrame() {
        const rawFrame = this._rnnoiseInputFrame;
        const gain = this._inputGainLinear;
        const inputMetrics = measureSignal(rawFrame);

        if (gain !== 1) {
            for (let i = 0; i < RNNOISE_FRAME_SIZE; i++) {
                rawFrame[i] *= gain;
            }
        }

        const preProcessMetrics = measureSignal(rawFrame);

        if (!this._ready || this._bypassReason || !this._rnnoiseState) {
            this._copyRawRnnoiseInputToOutput();
            this._maybePostSignalMetrics(inputMetrics, preProcessMetrics);
            return;
        }

        const start = getNowMs();

        try {
            for (let i = 0; i < RNNOISE_FRAME_SIZE; i++) {
                this._rnnoiseOutputFrame[i] = Math.max(
                    -RNNOISE_PCM_SCALE,
                    Math.min(RNNOISE_PCM_SCALE - 1, rawFrame[i] * RNNOISE_PCM_SCALE)
                );
            }
            this._rnnoiseState.processFrame(this._rnnoiseOutputFrame);
            for (let i = 0; i < RNNOISE_FRAME_SIZE; i++) {
                this._rnnoiseOutputFrame[i] = clampAudioSample(
                    this._rnnoiseOutputFrame[i] / RNNOISE_PCM_SCALE
                );
            }
            this._rnnoiseOutputRead = 0;
        } catch (error) {
            this._setBypass('runtime-failed', String(error?.message || error));
            this._copyRawRnnoiseInputToOutput();
            return;
        }

        const elapsedMs = Math.max(0, getNowMs() - start);
        const utilPercent = (elapsedMs / RNNOISE_FRAME_DURATION_MS) * 100;

        if (utilPercent > WARN_YELLOW_UTIL) {
            this._over35Ms += RNNOISE_FRAME_DURATION_MS;
        } else {
            this._over35Ms = 0;
        }

        if (utilPercent > WARN_RED_UTIL) {
            this._over60Ms += RNNOISE_FRAME_DURATION_MS;
        } else {
            this._over60Ms = 0;
        }

        let severity = 'none';
        if (this._over60Ms >= WARN_RED_DURATION_MS) {
            severity = 'red';
        } else if (this._over35Ms >= WARN_YELLOW_DURATION_MS) {
            severity = 'yellow';
        }

        const nowMs = currentTime * 1000;
        if (severity !== this._lastSeverity || (nowMs - this._lastPerfPostMs) >= 1000) {
            this._lastSeverity = severity;
            this._lastPerfPostMs = nowMs;
            this.port.postMessage({
                type: 'perf',
                utilPercent,
                frameMs: elapsedMs,
                over35Ms: this._over35Ms,
                over60Ms: this._over60Ms,
                severity,
                healthy: this._healthy
            });
        }

        this._maybePostSignalMetrics(inputMetrics, preProcessMetrics, this._rnnoiseOutputFrame);
    }

    _maybePostSignalMetrics(inputMetrics, preProcessMetrics, outputFrame = this._outputFrame) {
        const nowMs = currentTime * 1000;
        if ((nowMs - this._lastSignalPostMs) < SIGNAL_POST_INTERVAL_MS) {
            return;
        }

        this._lastSignalPostMs = nowMs;
        const inputFrame = outputFrame === this._rnnoiseOutputFrame ? this._rnnoiseInputFrame : this._inputFrame;
        const outputMetrics = measureSignal(outputFrame);
        const diffRmsDb = measureDifference(outputFrame, inputFrame);

        this.port.postMessage({
            type: 'signal',
            effectiveMode: this._effectiveMode,
            processingEngine: this._processingMode,
            resamplerMode: this._resamplerMode,
            blend: this._processingMode === 'dtln' ? this._blend : 0,
            inputGainDb: this._inputGainDb,
            inputRmsDb: inputMetrics.rmsDb,
            preProcessRmsDb: preProcessMetrics.rmsDb,
            outputRmsDb: outputMetrics.rmsDb,
            deltaRmsDb: outputMetrics.rmsDb - preProcessMetrics.rmsDb,
            diffRmsDb,
            inputPeakDb: inputMetrics.peakDb,
            outputPeakDb: outputMetrics.peakDb
        });
    }

    process(inputs, outputs) {
        const inputChannel = inputs?.[0]?.[0];
        const outputChannel = outputs?.[0]?.[0];

        if (!outputChannel) {
            return true;
        }

        if (!this._transmitting) {
            outputChannel.fill(0);
            return true;
        }

        if (this._processingMode === 'rnnoise') {
            return this._processRnnoise(inputs, outputs);
        }

        for (let i = 0; i < outputChannel.length; i++) {
            const rawSample = inputChannel ? inputChannel[i] : 0;
            const sample = this._applyNoiseGate(rawSample);
            this._inputFrame[this._inputFill++] = sample;

            if (this._inputFill >= INPUT_FRAME_SIZE) {
                this._inputFill = 0;
                this._processFullFrame();
            }

            if (this._outputRead < INPUT_FRAME_SIZE) {
                outputChannel[i] = this._outputFrame[this._outputRead++];
            } else {
                outputChannel[i] = sample;
            }
        }

        return true;
    }

    _processRnnoise(inputs, outputs) {
        const inputChannel = inputs?.[0]?.[0];
        const outputChannel = outputs?.[0]?.[0];

        if (!outputChannel) {
            return true;
        }

        if (!this._transmitting) {
            outputChannel.fill(0);
            return true;
        }

        for (let i = 0; i < outputChannel.length; i++) {
            const rawSample = inputChannel ? inputChannel[i] : 0;
            const sample = this._applyNoiseGate(rawSample);
            this._rnnoiseInputFrame[this._rnnoiseInputFill++] = sample;

            if (this._rnnoiseInputFill >= RNNOISE_FRAME_SIZE) {
                this._rnnoiseInputFill = 0;
                this._processFullRnnoiseFrame();
            }

            if (this._rnnoiseOutputRead < RNNOISE_FRAME_SIZE) {
                outputChannel[i] = this._rnnoiseOutputFrame[this._rnnoiseOutputRead++];
            } else {
                outputChannel[i] = sample;
            }
        }

        return true;
    }
}

registerProcessor('dtln-processor', DTLNProcessor);

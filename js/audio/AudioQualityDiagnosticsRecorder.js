const DEFAULT_SAMPLE_RATE = 48000;
const DEFAULT_MAX_SECONDS = 8;
const CLIPPING_THRESHOLD = 0.999;
const ACTIVE_THRESHOLD = 0.01;

function clampSample(value) {
    if (!Number.isFinite(value)) {
        return 0;
    }
    return Math.max(-1, Math.min(1, value));
}

function amplitudeToDbfs(value) {
    const amplitude = Math.max(Number(value) || 0, 1e-9);
    return 20 * Math.log10(amplitude);
}

function encodeWavBase64(samples, sampleRate) {
    const dataBytes = samples.length * 2;
    const buffer = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buffer);

    const writeString = (offset, value) => {
        for (let index = 0; index < value.length; index += 1) {
            view.setUint8(offset + index, value.charCodeAt(index));
        }
    };

    writeString(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    writeString(8, 'WAVE');
    writeString(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeString(36, 'data');
    view.setUint32(40, dataBytes, true);

    let offset = 44;
    for (const sample of samples) {
        const clamped = clampSample(sample);
        const pcm = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
        view.setInt16(offset, Math.round(pcm), true);
        offset += 2;
    }

    let binary = '';
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x8000;
    for (let offsetIndex = 0; offsetIndex < bytes.length; offsetIndex += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(offsetIndex, offsetIndex + chunkSize));
    }
    return btoa(binary);
}

function summarizeSamples(samples, sampleRate) {
    let peak = 0;
    let sumSquares = 0;
    let clippingSamples = 0;
    let activeSumSquares = 0;
    let activeSamples = 0;

    for (const sample of samples) {
        const absolute = Math.abs(clampSample(sample));
        peak = Math.max(peak, absolute);
        sumSquares += absolute * absolute;
        if (absolute >= CLIPPING_THRESHOLD) {
            clippingSamples += 1;
        }
        if (absolute >= ACTIVE_THRESHOLD) {
            activeSumSquares += absolute * absolute;
            activeSamples += 1;
        }
    }

    const sampleCount = samples.length;
    const rms = sampleCount > 0 ? Math.sqrt(sumSquares / sampleCount) : 0;
    const activeRms = activeSamples > 0 ? Math.sqrt(activeSumSquares / activeSamples) : 0;

    return {
        sampleRate,
        channelCount: 1,
        sampleCount,
        durationSeconds: sampleRate > 0 ? sampleCount / sampleRate : 0,
        peak,
        peakDbfs: amplitudeToDbfs(peak),
        rms,
        rmsDbfs: amplitudeToDbfs(rms),
        activeRms,
        activeRmsDbfs: amplitudeToDbfs(activeRms),
        activeSamplePercent: sampleCount > 0 ? (activeSamples / sampleCount) * 100 : 0,
        clippingSampleCount: clippingSamples,
        clippingPercent: sampleCount > 0 ? (clippingSamples / sampleCount) * 100 : 0
    };
}

class StageRecorder {
    constructor({ audioContext, stageName, track, maxSeconds }) {
        if (!audioContext || typeof audioContext.createMediaStreamSource !== 'function') {
            throw new Error('StageRecorder requires an AudioContext');
        }
        if (!stageName) {
            throw new Error('StageRecorder requires a stage name');
        }
        if (!track || track.kind !== 'audio') {
            throw new Error(`StageRecorder ${stageName} requires an audio track`);
        }

        this.audioContext = audioContext;
        this.stageName = stageName;
        this.track = track;
        this.maxSeconds = Number.isFinite(Number(maxSeconds))
            ? Math.max(1, Number(maxSeconds))
            : DEFAULT_MAX_SECONDS;
        this.samples = [];
        this.startedAt = Date.now();
        this.stoppedAt = null;
        this.sampleRate = Math.round(audioContext.sampleRate || DEFAULT_SAMPLE_RATE);
        this.maxSamples = Math.max(this.sampleRate, Math.round(this.sampleRate * this.maxSeconds));

        this.stream = null;
        this.source = null;
        this.processor = null;
        this.silence = null;
    }

    start() {
        this.stream = new MediaStream([this.track]);
        this.source = this.audioContext.createMediaStreamSource(this.stream);
        this.processor = this.audioContext.createScriptProcessor(4096, 1, 1);
        this.silence = this.audioContext.createGain();
        this.silence.gain.value = 0;

        this.processor.onaudioprocess = (event) => {
            if (this.stoppedAt) {
                return;
            }
            const input = event.inputBuffer.getChannelData(0);
            const remaining = this.maxSamples - this.samples.length;
            if (remaining <= 0) {
                return;
            }
            const count = Math.min(remaining, input.length);
            for (let index = 0; index < count; index += 1) {
                this.samples.push(input[index]);
            }
        };

        this.source.connect(this.processor);
        this.processor.connect(this.silence);
        this.silence.connect(this.audioContext.destination);
    }

    stop() {
        if (this.stoppedAt) {
            return;
        }
        this.stoppedAt = Date.now();
        const errors = [];
        for (const node of [this.source, this.processor, this.silence]) {
            try { node?.disconnect(); } catch (error) { errors.push(error); }
        }
        if (this.processor) this.processor.onaudioprocess = null;
        if (errors.length) throw new AggregateError(errors, 'Diagnostic stage stop failed');
    }

    exportResult() {
        this.stop();
        const samples = Float32Array.from(this.samples);
        return {
            stageName: this.stageName,
            startedAt: this.startedAt,
            stoppedAt: this.stoppedAt,
            track: {
                id: this.track.id,
                label: this.track.label || '',
                readyState: this.track.readyState,
                enabled: this.track.enabled !== false,
                muted: this.track.muted === true,
                settings: typeof this.track.getSettings === 'function' ? this.track.getSettings() : {}
            },
            metrics: summarizeSamples(samples, this.sampleRate),
            wav: {
                fileName: `${this.stageName}.wav`,
                mimeType: 'audio/wav',
                base64: encodeWavBase64(samples, this.sampleRate)
            }
        };
    }
}

export class AudioQualityDiagnosticsRecorder {
    constructor(options = {}) {
        this.maxSeconds = Number.isFinite(Number(options.maxSeconds))
            ? Math.max(1, Number(options.maxSeconds))
            : DEFAULT_MAX_SECONDS;
        this.runId = String(options.runId || `audio-quality-${new Date().toISOString().replace(/[:.]/g, '-')}`);
        if (!options.audioContext || !options.ownerScope) throw new TypeError('Audio quality diagnostics require their context and owner scope');
        this.audioContext = options.audioContext;
        this.scope = options.ownerScope;
        this._stageRecorders = new Map();
        this._startedAt = Date.now();
    }

    startStage(stageName, track) {
        return this.scope.run('diagnostic-stage', async scope => {
            if (this.audioContext.state !== 'running') await scope.wait('diagnostic-context-resume', () => this.audioContext.resume());
            scope.commit('diagnostic-stage-created', () => {
                if (this._stageRecorders.has(stageName)) throw new Error(`Audio quality diagnostic stage already started: ${stageName}`);
                const recorder = new StageRecorder({ audioContext: this.audioContext, stageName, track, maxSeconds: this.maxSeconds });
                this._stageRecorders.set(stageName, recorder);
                recorder.start();
            });
        });
    }

    stop() {
        const errors = [];
        for (const recorder of this._stageRecorders.values()) {
            try { recorder.stop(); } catch (error) { errors.push(error); }
        }
        if (errors.length) throw new AggregateError(errors, 'Audio quality recorder stop failed');
    }

    exportResults(extraSummary = {}) {
        return this.scope.run('diagnostic-export', scope => scope.commit('diagnostic-result', () => {
        const stages = [];
        for (const recorder of this._stageRecorders.values()) {
            stages.push(recorder.exportResult());
        }

        return {
            runId: this.runId,
            startedAt: this._startedAt,
            completedAt: Date.now(),
            summary: {
                source: 'client-v2-audio-quality-diagnostics',
                stageCount: stages.length,
                ...extraSummary
            },
            stages
        };
        }));
    }
}

export default AudioQualityDiagnosticsRecorder;

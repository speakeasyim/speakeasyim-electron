const LIMITER_THRESHOLD = 10 ** (-1 / 20);
const METER_INTERVAL_FRAMES = 2048;

class RemotePlaybackProcessor extends AudioWorkletProcessor {
    constructor(options = {}) {
        super();
        const processorOptions = options.processorOptions || {};
        this._volume = this._normalizeVolume(processorOptions.volume);
        this._muted = processorOptions.muted === true;
        this._limiterEnabled = processorOptions.limiterEnabled !== false;
        this._framesSinceMeter = 0;
        this._preGainPeak = 0;
        this._preGainSquares = 0;
        this._postGainPeak = 0;
        this._postGainSquares = 0;
        this._postLimiterPeak = 0;
        this._postLimiterSquares = 0;
        this._sampleCount = 0;
        this._lastLimiterGainReductionDb = 0;
        this._maxLimiterGainReductionDb = 0;
        this._limiterEventCount = 0;

        this.port.onmessage = (event) => {
            const message = event.data || {};
            if (message.type === 'set-volume') {
                this._volume = this._normalizeVolume(message.volume);
            } else if (message.type === 'set-muted') {
                this._muted = message.muted === true;
            }
        };
    }

    process(inputs, outputs) {
        const input = inputs[0] || [];
        const output = outputs[0] || [];
        const channelCount = output.length;
        const gain = this._muted ? 0 : this._volume;

        for (let channelIndex = 0; channelIndex < channelCount; channelIndex += 1) {
            const inputChannel = input[channelIndex] ?? [];
            const outputChannel = output[channelIndex];
            if (!outputChannel) {
                continue;
            }
            const sampleCount = outputChannel.length;

            for (let sampleIndex = 0; sampleIndex < sampleCount; sampleIndex += 1) {
                const inputSample = Number(inputChannel[sampleIndex] || 0);
                const postGainSample = inputSample * gain;
                const limitedSample = this._limitSample(postGainSample);

                outputChannel[sampleIndex] = limitedSample;
                this._recordSample(inputSample, postGainSample, limitedSample);
            }
        }

        this._framesSinceMeter += output[0]?.length || 128;
        if (this._framesSinceMeter >= METER_INTERVAL_FRAMES) {
            this._publishMeter();
        }

        return true;
    }

    _normalizeVolume(value) {
        const numeric = Number(value);
        return Number.isFinite(numeric) ? Math.max(0, Math.min(2, numeric)) : 1;
    }

    _limitSample(sample) {
        if (!this._limiterEnabled) {
            this._lastLimiterGainReductionDb = 0;
            return sample;
        }

        const magnitude = Math.abs(sample);
        if (magnitude <= LIMITER_THRESHOLD) {
            this._lastLimiterGainReductionDb = 0;
            return sample;
        }

        const reduction = LIMITER_THRESHOLD / magnitude;
        this._lastLimiterGainReductionDb = 20 * Math.log10(reduction);
        this._maxLimiterGainReductionDb = Math.min(
            this._maxLimiterGainReductionDb,
            this._lastLimiterGainReductionDb
        );
        this._limiterEventCount += 1;
        return sample * reduction;
    }

    _recordSample(preGainSample, postGainSample, postLimiterSample) {
        const preGainAbs = Math.abs(preGainSample);
        const postGainAbs = Math.abs(postGainSample);
        const postLimiterAbs = Math.abs(postLimiterSample);

        this._preGainPeak = Math.max(this._preGainPeak, preGainAbs);
        this._postGainPeak = Math.max(this._postGainPeak, postGainAbs);
        this._postLimiterPeak = Math.max(this._postLimiterPeak, postLimiterAbs);
        this._preGainSquares += preGainSample * preGainSample;
        this._postGainSquares += postGainSample * postGainSample;
        this._postLimiterSquares += postLimiterSample * postLimiterSample;
        this._sampleCount += 1;
    }

    _publishMeter() {
        const sampleCount = Math.max(1, this._sampleCount);
        this.port.postMessage({
            type: 'meter',
            preGainPeak: this._preGainPeak,
            preGainRms: Math.sqrt(this._preGainSquares / sampleCount),
            postGainPeak: this._postGainPeak,
            postGainRms: Math.sqrt(this._postGainSquares / sampleCount),
            postLimiterPeak: this._postLimiterPeak,
            postLimiterRms: Math.sqrt(this._postLimiterSquares / sampleCount),
            limiterGainReductionDb: this._maxLimiterGainReductionDb,
            limiterEventCount: this._limiterEventCount
        });

        this._framesSinceMeter = 0;
        this._preGainPeak = 0;
        this._preGainSquares = 0;
        this._postGainPeak = 0;
        this._postGainSquares = 0;
        this._postLimiterPeak = 0;
        this._postLimiterSquares = 0;
        this._sampleCount = 0;
    }
}

registerProcessor('remote-playback-processor', RemotePlaybackProcessor);

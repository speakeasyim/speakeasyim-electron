// audio-monitoring-processor.js
// AudioWorklet processor for audio level monitoring

class AudioMonitoringProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        this.sampleCount = 0;
        // Post every 12 process calls (~32ms at 48kHz/128-sample blocks): fast
        // enough for the self speaking indicator to feel immediate, still
        // trivial postMessage traffic (~31/s).
        this.logInterval = 12;
    }

    static get parameterDescriptors() {
        return [
            {
                name: 'smoothingTimeConstant',
                defaultValue: 0.8,
                minValue: 0.0,
                maxValue: 1.0
            }
        ];
    }

    process(inputs, outputs, parameters) {
        const input = inputs[0];
        const output = outputs[0];

        // Pass audio through unchanged
        if (input && output && input.length > 0) {
            for (let channel = 0; channel < input.length; ++channel) {
                const inputChannel = input[channel];
                const outputChannel = output[channel];

                if (inputChannel && outputChannel) {
                    for (let i = 0; i < inputChannel.length; ++i) {
                        outputChannel[i] = inputChannel[i];
                    }
                }
            }
        }

        // Calculate audio level for monitoring
        if (input && input.length > 0 && input[0]) {
            const inputChannel = input[0];
            let sum = 0;
            for (let i = 0; i < inputChannel.length; ++i) {
                sum += Math.abs(inputChannel[i]);
            }
            const average = sum / inputChannel.length;

            // Send level data back to main thread periodically
            this.sampleCount++;
            if (this.sampleCount >= this.logInterval) {
                this.port.postMessage({
                    type: 'audioLevel',
                    level: average,
                    timestamp: currentTime
                });
                this.sampleCount = 0;
            }
        }

        // Keep the processor alive
        return true;
    }
}

registerProcessor('audio-monitoring-processor', AudioMonitoringProcessor);

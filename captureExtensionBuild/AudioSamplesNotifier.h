#pragma once
#include <napi.h>
#include <cstdint>

/**
 * AudioSamplesNotifier - Routes raw PCM audio samples to JavaScript
 *
 * This notifier sends raw PCM samples from LoopbackCapture (WASAPI) directly
 * to JavaScript, BEFORE AAC encoding. This allows the native mediasoup sender
 * to receive raw PCM and feed it to WebRTC's built-in Opus encoder.
 *
 * Audio format: 44.1kHz, 2 channels, 16-bit signed PCM (interleaved)
 * Timestamp: Microseconds from shared QPC base (same as video)
 */

// Initialize the audio samples notifier with a JS callback
void InitAudioSamplesNotifier(Napi::Env env, Napi::Function jsCallback);

// Call from WASAPI capture thread to send raw PCM to JS
// Params:
//   samples: Pointer to interleaved 16-bit PCM samples
//   sampleCount: Number of samples (frames * channels)
//   timestampUs: Capture timestamp in microseconds
//   channels: Number of audio channels (typically 2)
//   sampleRate: Sample rate in Hz (typically 44100)
void NotifyAudioSamplesReady(
    const int16_t* samples,
    size_t sampleCount,
    int64_t timestampUs,
    int channels,
    int sampleRate
);

void ShutdownAudioSamplesNotifier();

// Telemetry getters for monitoring queue health
uint64_t GetAudioSamplesQueued();
uint64_t GetAudioSamplesDropped();

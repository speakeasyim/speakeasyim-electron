#pragma once

#include "../../shared_abi/OwnedBoundary.h"

#include "AudioSampleQueue.h"

#include <api/media_stream_interface.h>
#include <api/notifier.h>
#include <api/scoped_refptr.h>
#include <api/make_ref_counted.h>

#include <vector>
#include <mutex>
#include <atomic>

namespace nativesender {

/**
 * CustomAudioSource - Audio source that delivers PCM samples to WebRTC
 *
 * This source receives raw PCM audio from the AudioSampleQueue (fed from
 * the capture addon's WASAPI loopback) and delivers it to WebRTC's audio
 * pipeline for Opus encoding and RTP transmission.
 *
 * Usage:
 * 1. Create the source
 * 2. WebRTC will call AddSink() when the audio track is connected
 * 3. Call DeliverAudioData() periodically to push samples to sinks
 *
 * Thread safety:
 * - AddSink/RemoveSink called from signaling thread
 * - DeliverAudioData can be called from any thread
 */
class CustomAudioSource : public webrtc::Notifier<webrtc::AudioSourceInterface> {
public:
    CustomAudioSource();
    ~CustomAudioSource() override = default;

    static webrtc::scoped_refptr<CustomAudioSource> Create() {
        return webrtc::make_ref_counted<CustomAudioSource>();
    }

    // MediaSourceInterface implementation
    SourceState state() const override {
        return RunOwnedBoundary(callbackFailure_, "custom-audio-source-state", [&]() -> SourceState {
            if (callbackFailure_.Code() != 0) return kEnded;
            return kLive;
        }, OwnedBoundaryCompletion{}, []() noexcept -> SourceState { return kEnded; });
    }
    bool remote() const override {
        return RunOwnedBoundary(callbackFailure_, "custom-audio-source-remote", [&]() -> bool {
            if (callbackFailure_.Code() != 0) return false;
            return false;
        }, OwnedBoundaryCompletion{}, []() noexcept -> bool { return false; });
    }

    // AudioSourceInterface implementation
    void SetVolume(double volume) override;
    void RegisterAudioObserver(AudioObserver* observer) override;
    void UnregisterAudioObserver(AudioObserver* observer) override;
    void AddSink(webrtc::AudioTrackSinkInterface* sink) override;
    void RemoveSink(webrtc::AudioTrackSinkInterface* sink) override;
    const webrtc::AudioOptions options() const override;

    /**
     * Deliver audio data from an AudioFrame to all registered sinks
     * Called externally when audio data is available
     *
     * @param frame The audio frame containing PCM samples
     */
    void DeliverAudioData(const AudioFrame& frame);

    /**
     * Deliver audio data directly (alternative to DeliverAudioData with frame)
     *
     * @param samples Pointer to interleaved PCM samples
     * @param sampleCount Number of int16_t samples
     * @param timestampUs Capture timestamp in microseconds
     * @param channels Number of audio channels
     * @param sampleRate Sample rate in Hz
     */
    void DeliverAudioData(
        const int16_t* samples,
        size_t sampleCount,
        int64_t timestampUs,
        int channels,
        int sampleRate
    );

    /**
     * Check if any sinks are registered
     */
    bool HasSinks() const;

    /**
     * Get number of registered sinks
     */
    size_t GetSinkCount() const;

    /**
     * Get statistics
     */
    struct Stats {
        uint64_t framesDelivered;
        uint64_t samplesDelivered;
        size_t sinkCount;
    };
    Stats GetStats() const;

private:
    mutable RetainedOwnerFailure callbackFailure_;
    mutable std::mutex mutex_;
    std::vector<webrtc::AudioTrackSinkInterface*> sinks_;
    std::vector<AudioObserver*> observers_;
    double volume_ = 1.0;

    // Timestamp tracking for absolute capture time
    std::atomic<int64_t> firstTimestampUs_{-1};

    // Statistics
    std::atomic<uint64_t> framesDelivered_{0};
    std::atomic<uint64_t> samplesDelivered_{0};
};

} // namespace nativesender

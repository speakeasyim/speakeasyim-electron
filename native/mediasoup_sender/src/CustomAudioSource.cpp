#include "CustomAudioSource.h"
#include <algorithm>
#include <chrono>

namespace nativesender {

CustomAudioSource::CustomAudioSource() = default;

void CustomAudioSource::SetVolume(double volume) {
    RunOwnedBoundary(callbackFailure_, "custom-audio-source-SetVolume", [&] {
        if (callbackFailure_.Code() != 0) return;
        std::lock_guard<std::mutex> lock(mutex_);
        volume_ = std::clamp(volume, 0.0, 10.0);

        // Notify observers
        for (auto* observer : observers_) {
            observer->OnSetVolume(volume_);
        }
    }, OwnedBoundaryCompletion{});
}

void CustomAudioSource::RegisterAudioObserver(AudioObserver* observer) {
    RunOwnedBoundary(callbackFailure_, "custom-audio-source-RegisterAudioObserver", [&] {
        if (callbackFailure_.Code() != 0) return;
        std::lock_guard<std::mutex> lock(mutex_);
        if (std::find(observers_.begin(), observers_.end(), observer) == observers_.end()) {
            observers_.push_back(observer);
        }
    }, OwnedBoundaryCompletion{});
}

void CustomAudioSource::UnregisterAudioObserver(AudioObserver* observer) {
    RunOwnedBoundary(callbackFailure_, "custom-audio-source-UnregisterAudioObserver", [&] {
        std::lock_guard<std::mutex> lock(mutex_);
        observers_.erase(
            std::remove(observers_.begin(), observers_.end(), observer),
            observers_.end()
        );
    }, OwnedBoundaryCompletion{});
}

void CustomAudioSource::AddSink(webrtc::AudioTrackSinkInterface* sink) {
    RunOwnedBoundary(callbackFailure_, "custom-audio-source-AddSink", [&] {
        if (callbackFailure_.Code() != 0) return;
        std::lock_guard<std::mutex> lock(mutex_);
        if (std::find(sinks_.begin(), sinks_.end(), sink) == sinks_.end()) {
            sinks_.push_back(sink);
        }
    }, OwnedBoundaryCompletion{});
}

void CustomAudioSource::RemoveSink(webrtc::AudioTrackSinkInterface* sink) {
    RunOwnedBoundary(callbackFailure_, "custom-audio-source-RemoveSink", [&] {
        std::lock_guard<std::mutex> lock(mutex_);
        sinks_.erase(
            std::remove(sinks_.begin(), sinks_.end(), sink),
            sinks_.end()
        );
    }, OwnedBoundaryCompletion{});
}

const webrtc::AudioOptions CustomAudioSource::options() const {
    return RunOwnedBoundary(callbackFailure_, "custom-audio-source-options", [&]() -> const webrtc::AudioOptions {
        if (callbackFailure_.Code() != 0) return {};
        webrtc::AudioOptions options;
        // Disable echo cancellation and noise suppression for system audio capture
        // (we're capturing loopback audio, not microphone)
        options.echo_cancellation = false;
        options.noise_suppression = false;
        options.auto_gain_control = false;
        options.highpass_filter = false;
        return options;
    }, OwnedBoundaryCompletion{}, []() noexcept -> const webrtc::AudioOptions { return {}; });
}

void CustomAudioSource::DeliverAudioData(const AudioFrame& frame) {
    DeliverAudioData(
        frame.samples.data(),
        frame.samples.size(),
        frame.timestampUs,
        frame.channels,
        frame.sampleRate
    );
}

void CustomAudioSource::DeliverAudioData(
    const int16_t* samples,
    size_t sampleCount,
    int64_t timestampUs,
    int channels,
    int sampleRate
) {
    std::lock_guard<std::mutex> lock(mutex_);

    if (callbackFailure_.Code() != 0 || sinks_.empty()) {
        return;
    }

    // Calculate frame count (total samples / channels)
    size_t frameCount = sampleCount / channels;

    // Calculate absolute capture timestamp in milliseconds
    // We need to convert from our microsecond timestamp to absolute time
    int64_t firstTs = firstTimestampUs_.load();
    if (firstTs < 0) {
        firstTimestampUs_.store(timestampUs);
        firstTs = timestampUs;
    }

    // Calculate absolute timestamp based on current time minus delta from first frame
    int64_t deltaUs = timestampUs - firstTs;
    auto now = std::chrono::steady_clock::now();
    int64_t nowMs = std::chrono::duration_cast<std::chrono::milliseconds>(
        now.time_since_epoch()).count();
    int64_t absoluteCaptureTimeMs = nowMs - (deltaUs / 1000);

    // Deliver to all sinks
    for (auto* sink : sinks_) {
        // Use the OnData overload with absolute capture timestamp
        sink->OnData(
            samples,              // audio_data
            16,                   // bits_per_sample (int16_t = 16 bits)
            sampleRate,           // sample_rate
            channels,             // number_of_channels
            frameCount,           // number_of_frames
            absoluteCaptureTimeMs // absolute_capture_timestamp_ms
        );
    }

    // Update statistics
    framesDelivered_++;
    samplesDelivered_ += sampleCount;
}

bool CustomAudioSource::HasSinks() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return !sinks_.empty();
}

size_t CustomAudioSource::GetSinkCount() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return sinks_.size();
}

CustomAudioSource::Stats CustomAudioSource::GetStats() const {
    std::lock_guard<std::mutex> lock(mutex_);
    Stats stats;
    stats.framesDelivered = framesDelivered_.load();
    stats.samplesDelivered = samplesDelivered_.load();
    stats.sinkCount = sinks_.size();
    return stats;
}

} // namespace nativesender

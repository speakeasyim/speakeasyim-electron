#pragma once
#include "../../shared_abi/OwnedBoundary.h"

#include "AudioSampleQueue.h"

#include <api/audio/audio_device.h>
#include <api/audio/audio_device_defines.h>
#include <api/scoped_refptr.h>
#include <api/sequence_checker.h>
#include <rtc_base/synchronization/mutex.h>
#include <rtc_base/thread.h>
#include <rtc_base/thread_annotations.h>

#include <memory>
#include <functional>
#include <atomic>
#include <cstdint>

namespace nativesender {

/**
 * CustomAudioDeviceModule - Custom AudioDeviceModule for system audio capture
 *
 * Based on WebRTC's FakeAudioCaptureModule pattern. This module:
 * - Owns a dedicated process_thread_ for audio delivery
 * - Receives PCM samples via FeedAudioSamples() (called from any thread)
 * - Delivers audio via audio_callback_->RecordedDataIsAvailable() on process_thread_
 *
 * This satisfies WebRTC's AudioSendStream RaceChecker requirements by ensuring
 * all audio delivery happens from a single, consistent thread.
 */
class CustomAudioDeviceModule : public webrtc::AudioDeviceModule {
public:
    // Audio parameters - 10ms frames
    static const int kTimePerFrameMs = 10;
    static const int kDefaultSampleRate = 48000;
    static const int kDefaultChannels = 2;
    static const int kBytesPerSample = 2;  // int16_t
    static const uint32_t kMaxVolume = 14392;

    // Factory method
    static webrtc::scoped_refptr<CustomAudioDeviceModule> Create();

    // Feed audio samples from external capture (thread-safe, called from any thread)
    void FeedAudioSamples(const int16_t* samples, size_t sampleCount,
                          int64_t timestampUs, int channels, int sampleRate);

    bool CloseOutput();
    bool OpenOutput();

    // Statistics
    uint64_t SamplesReceived() const { return samplesReceived_.load(); }
    uint64_t FramesDelivered() const { return framesDelivered_.load(); }
    struct DebugStats {
        uint64_t samplesReceived;
        uint64_t framesDelivered;
        uint64_t recordedDataCalls;
        uint64_t recordedDataErrors;
        uint64_t callbacksInFlight;
        uint64_t underruns;
        uint64_t startRecordingCalls;
        uint64_t stopRecordingCalls;
        uint64_t processIterations;
        int64_t firstFeedToFirstDeliveryMs;
        size_t sendBufferSamples;
        bool recording;
        bool playing;
        AudioSampleQueue::Stats queue;
    };
    DebugStats GetDebugStats() const RTC_LOCKS_EXCLUDED(mutex_);

    // first-delivery callback for timeline events
    using FirstDeliveryCallback = std::function<void()>;
    void SetOnFirstDelivery(FirstDeliveryCallback cb) { onFirstDelivery_ = std::move(cb); }

    // ===== webrtc::AudioDeviceModule interface =====

    int32_t ActiveAudioLayer(AudioLayer* audioLayer) const override;
    int32_t RegisterAudioCallback(webrtc::AudioTransport* audioCallback) override
        RTC_LOCKS_EXCLUDED(mutex_);

    int32_t Init() override;
    int32_t Terminate() override;
    bool Initialized() const override;

    int16_t PlayoutDevices() override;
    int16_t RecordingDevices() override;
    int32_t PlayoutDeviceName(uint16_t index,
                              char name[webrtc::kAdmMaxDeviceNameSize],
                              char guid[webrtc::kAdmMaxGuidSize]) override;
    int32_t RecordingDeviceName(uint16_t index,
                                char name[webrtc::kAdmMaxDeviceNameSize],
                                char guid[webrtc::kAdmMaxGuidSize]) override;

    int32_t SetPlayoutDevice(uint16_t index) override;
    int32_t SetPlayoutDevice(WindowsDeviceType device) override;
    int32_t SetRecordingDevice(uint16_t index) override;
    int32_t SetRecordingDevice(WindowsDeviceType device) override;

    int32_t PlayoutIsAvailable(bool* available) override;
    int32_t InitPlayout() override;
    bool PlayoutIsInitialized() const override;
    int32_t RecordingIsAvailable(bool* available) override;
    int32_t InitRecording() override;
    bool RecordingIsInitialized() const override;

    int32_t StartPlayout() RTC_LOCKS_EXCLUDED(mutex_) override;
    int32_t StopPlayout() RTC_LOCKS_EXCLUDED(mutex_) override;
    bool Playing() const RTC_LOCKS_EXCLUDED(mutex_) override;
    int32_t StartRecording() RTC_LOCKS_EXCLUDED(mutex_) override;
    int32_t StopRecording() RTC_LOCKS_EXCLUDED(mutex_) override;
    bool Recording() const RTC_LOCKS_EXCLUDED(mutex_) override;

    int32_t InitSpeaker() override;
    bool SpeakerIsInitialized() const override;
    int32_t InitMicrophone() override;
    bool MicrophoneIsInitialized() const override;

    int32_t SpeakerVolumeIsAvailable(bool* available) override;
    int32_t SetSpeakerVolume(uint32_t volume) override;
    int32_t SpeakerVolume(uint32_t* volume) const override;
    int32_t MaxSpeakerVolume(uint32_t* maxVolume) const override;
    int32_t MinSpeakerVolume(uint32_t* minVolume) const override;

    int32_t MicrophoneVolumeIsAvailable(bool* available) override;
    int32_t SetMicrophoneVolume(uint32_t volume) RTC_LOCKS_EXCLUDED(mutex_) override;
    int32_t MicrophoneVolume(uint32_t* volume) const RTC_LOCKS_EXCLUDED(mutex_) override;
    int32_t MaxMicrophoneVolume(uint32_t* maxVolume) const override;
    int32_t MinMicrophoneVolume(uint32_t* minVolume) const override;

    int32_t SpeakerMuteIsAvailable(bool* available) override;
    int32_t SetSpeakerMute(bool enable) override;
    int32_t SpeakerMute(bool* enabled) const override;

    int32_t MicrophoneMuteIsAvailable(bool* available) override;
    int32_t SetMicrophoneMute(bool enable) override;
    int32_t MicrophoneMute(bool* enabled) const override;

    int32_t StereoPlayoutIsAvailable(bool* available) const override;
    int32_t SetStereoPlayout(bool enable) override;
    int32_t StereoPlayout(bool* enabled) const override;
    int32_t StereoRecordingIsAvailable(bool* available) const override;
    int32_t SetStereoRecording(bool enable) override;
    int32_t StereoRecording(bool* enabled) const override;

    int32_t PlayoutDelay(uint16_t* delayMS) const override;

    bool BuiltInAECIsAvailable() const override {
        return RunOwnedBoundary(processFailure_, "custom-audio-device-module-BuiltInAECIsAvailable", [&]() -> bool {
            if (processFailure_.Code() != 0) return false;
            return false;
        }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> bool { return false; });
    }
    int32_t EnableBuiltInAEC(bool enable) override {
        return RunOwnedBoundary(processFailure_, "custom-audio-device-module-EnableBuiltInAEC", [&]() -> int32_t {
            if (processFailure_.Code() != 0) return -1;
            return -1;
        }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
    }
    bool BuiltInAGCIsAvailable() const override {
        return RunOwnedBoundary(processFailure_, "custom-audio-device-module-BuiltInAGCIsAvailable", [&]() -> bool {
            if (processFailure_.Code() != 0) return false;
            return false;
        }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> bool { return false; });
    }
    int32_t EnableBuiltInAGC(bool enable) override {
        return RunOwnedBoundary(processFailure_, "custom-audio-device-module-EnableBuiltInAGC", [&]() -> int32_t {
            if (processFailure_.Code() != 0) return -1;
            return -1;
        }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
    }
    bool BuiltInNSIsAvailable() const override {
        return RunOwnedBoundary(processFailure_, "custom-audio-device-module-BuiltInNSIsAvailable", [&]() -> bool {
            if (processFailure_.Code() != 0) return false;
            return false;
        }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> bool { return false; });
    }
    int32_t EnableBuiltInNS(bool enable) override {
        return RunOwnedBoundary(processFailure_, "custom-audio-device-module-EnableBuiltInNS", [&]() -> int32_t {
            if (processFailure_.Code() != 0) return -1;
            return -1;
        }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
    }

    int32_t GetPlayoutUnderrunCount() const override {
        return RunOwnedBoundary(processFailure_, "custom-audio-device-module-GetPlayoutUnderrunCount", [&]() -> int32_t {
            if (processFailure_.Code() != 0) return -1;
            return -1;
        }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
    }
    std::optional<Stats> GetStats() const override {
        return RunOwnedBoundary(processFailure_, "custom-audio-device-module-GetStats", [&]() -> std::optional<Stats> {
            if (processFailure_.Code() != 0) return {};
            return Stats();
        }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> std::optional<Stats> { return {}; });
    }

protected:
    CustomAudioDeviceModule();
    ~CustomAudioDeviceModule() override;

private:
    // Initialize internal state
    bool Initialize();

    // Check if processing should start/continue
    bool ShouldStartProcessing() RTC_EXCLUSIVE_LOCKS_REQUIRED(mutex_);

    // Start/stop the processing thread
    void UpdateProcessing(bool start) RTC_LOCKS_EXCLUDED(mutex_);

    // Processing thread entry point
    void StartProcessP();

    // Main processing loop - runs on process_thread_
    void ProcessFrameP() RTC_LOCKS_EXCLUDED(mutex_);
    void SettleProcessBoundary(bool completed) noexcept;
    mutable RetainedOwnerFailure processFailure_;

    // Send audio frame to WebRTC - runs on process_thread_
    void SendFrameP() RTC_EXCLUSIVE_LOCKS_REQUIRED(mutex_);

    // Audio callback for WebRTC
    webrtc::AudioTransport* audio_callback_ RTC_GUARDED_BY(mutex_) = nullptr;

    // State flags
    bool recording_ RTC_GUARDED_BY(mutex_) = false;
    bool playing_ RTC_GUARDED_BY(mutex_) = false;
    bool stopped_ RTC_GUARDED_BY(mutex_) = false;
    bool outputClosed_ RTC_GUARDED_BY(mutex_) = true;
    bool terminal_ RTC_GUARDED_BY(mutex_) = false;
    bool play_is_initialized_ = false;
    bool rec_is_initialized_ = false;
    bool initialized_ = false;

    // Mic level (not really used but required by interface)
    uint32_t current_mic_level_ RTC_GUARDED_BY(mutex_) = kMaxVolume;

    // Frame timing
    bool started_ RTC_GUARDED_BY(mutex_) = false;
    int64_t next_frame_time_ RTC_GUARDED_BY(process_thread_checker_) = 0;

    // Audio sample queue (thread-safe)
    AudioSampleQueue sampleQueue_;

    // Current audio parameters (from incoming samples)
    std::atomic<int> currentSampleRate_{kDefaultSampleRate};
    std::atomic<int> currentChannels_{kDefaultChannels};

    // Processing thread
    std::unique_ptr<webrtc::Thread> process_thread_;

    // Send buffer for accumulated samples (10ms worth)
    static const size_t kMaxSendBufferSize = 48000 * 2 / 100;  // 48kHz stereo 10ms = 960 samples
    int16_t send_buffer_[kMaxSendBufferSize];
    size_t send_buffer_samples_ RTC_GUARDED_BY(mutex_) = 0;

    // Statistics
    std::atomic<uint64_t> samplesReceived_{0};
    std::atomic<uint64_t> framesDelivered_{0};
    std::atomic<uint64_t> recordedDataCalls_{0};
    std::atomic<uint64_t> recordedDataErrors_{0};
    std::atomic<uint64_t> callbacksInFlight_{0};
    std::atomic<uint64_t> underruns_{0};
    std::atomic<uint64_t> startRecordingCalls_{0};
    std::atomic<uint64_t> stopRecordingCalls_{0};
    std::atomic<uint64_t> processIterations_{0};
    std::atomic<int64_t> firstFeedTimeMs_{-1};
    std::atomic<int64_t> firstDeliveryTimeMs_{-1};

    // first-delivery callback (fire-once)
    FirstDeliveryCallback onFirstDelivery_;

    // Thread safety
    mutable webrtc::Mutex mutex_;
    webrtc::SequenceChecker process_thread_checker_{webrtc::SequenceChecker::kDetached};
};

}  // namespace nativesender

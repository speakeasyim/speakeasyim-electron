#include "CustomAudioDeviceModule.h"

#include <api/make_ref_counted.h>
#include <api/units/time_delta.h>
#include <rtc_base/checks.h>
#include <rtc_base/time_utils.h>

#include <cstring>
#include <algorithm>
#include <chrono>

using ::webrtc::TimeDelta;

namespace nativesender {

// Constants for audio delivery
static const int kTotalDelayMs = 0;      // No delay for system audio capture
static const int kClockDriftMs = 0;      // No clock drift

int64_t GetSteadyTimeMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count();
}

CustomAudioDeviceModule::CustomAudioDeviceModule()
    : sampleQueue_(100)  // Buffer up to 100 frames (~1 second of audio)
{
    memset(send_buffer_, 0, sizeof(send_buffer_));
}

CustomAudioDeviceModule::~CustomAudioDeviceModule() {
    RunOwnedBoundary(processFailure_, "custom-audio-device-module-CustomAudioDeviceModule", [&] {
        {
            webrtc::MutexLock lock(&mutex_);
            stopped_ = true;
        }
        if (process_thread_) {
            process_thread_->Stop();
        }
    }, OwnedBoundaryCompletion{});
}

webrtc::scoped_refptr<CustomAudioDeviceModule> CustomAudioDeviceModule::Create() {
    auto module = webrtc::make_ref_counted<CustomAudioDeviceModule>();
    if (!module->Initialize()) {
        return nullptr;
    }
    return module;
}

bool CustomAudioDeviceModule::Initialize() {
    initialized_ = true;
    return true;
}

void CustomAudioDeviceModule::FeedAudioSamples(
    const int16_t* samples,
    size_t sampleCount,
    int64_t timestampUs,
    int channels,
    int sampleRate
) {
    webrtc::MutexLock lock(&mutex_);
    if (outputClosed_ || terminal_) {
        return;
    }
    if (!samples || sampleCount == 0) {
        return;
    }

    if (sampleRate <= 0 || sampleRate > 192000) {
        return;
    }
    if (channels <= 0 || channels > 8) {
        return;
    }

    // Update current audio parameters
    currentSampleRate_.store(sampleRate);
    currentChannels_.store(channels);
    int64_t expectedFirstFeedTimeMs = -1;
    firstFeedTimeMs_.compare_exchange_strong(expectedFirstFeedTimeMs, GetSteadyTimeMs());

    // Create an AudioFrame and queue it
    AudioFrame frame;
    frame.samples.assign(samples, samples + sampleCount);
    frame.timestampUs = timestampUs;
    frame.channels = channels;
    frame.sampleRate = sampleRate;

    sampleQueue_.Push(std::move(frame));
    samplesReceived_ += sampleCount;
}

bool CustomAudioDeviceModule::CloseOutput() {
    webrtc::MutexLock lock(&mutex_);
    if (terminal_) {
        return false;
    }
    outputClosed_ = true;
    sampleQueue_.Clear();
    send_buffer_samples_ = 0;
    memset(send_buffer_, 0, sizeof(send_buffer_));
    return true;
}

bool CustomAudioDeviceModule::OpenOutput() {
    webrtc::MutexLock lock(&mutex_);
    if (terminal_) {
        return false;
    }
    outputClosed_ = false;
    return true;
}

int32_t CustomAudioDeviceModule::ActiveAudioLayer(AudioLayer* /*audioLayer*/) const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-ActiveAudioLayer", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::RegisterAudioCallback(webrtc::AudioTransport* audioCallback) {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-RegisterAudioCallback", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        webrtc::MutexLock lock(&mutex_);
        audio_callback_ = audioCallback;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::Init() {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-Init", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        // Initialize is called by factory method
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::Terminate() {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-Terminate", [&]() -> int32_t {
        {
            webrtc::MutexLock lock(&mutex_);
            terminal_ = true;
            outputClosed_ = true;
            recording_ = false;
            playing_ = false;
            sampleQueue_.Clear();
            send_buffer_samples_ = 0;
            memset(send_buffer_, 0, sizeof(send_buffer_));
        }
        UpdateProcessing(false);
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

bool CustomAudioDeviceModule::Initialized() const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-Initialized", [&]() -> bool {
        if (processFailure_.Code() != 0) return false;
        return initialized_;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> bool { return false; });
}

int16_t CustomAudioDeviceModule::PlayoutDevices() {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-PlayoutDevices", [&]() -> int16_t {
        if (processFailure_.Code() != 0) return -1;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int16_t { return -1; });
}

int16_t CustomAudioDeviceModule::RecordingDevices() {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-RecordingDevices", [&]() -> int16_t {
        if (processFailure_.Code() != 0) return -1;
        return 1;  // We have one "recording device" (system audio capture)
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int16_t { return -1; });
}

int32_t CustomAudioDeviceModule::PlayoutDeviceName(
    uint16_t /*index*/,
    char /*name*/[webrtc::kAdmMaxDeviceNameSize],
    char /*guid*/[webrtc::kAdmMaxGuidSize]) {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-PlayoutDeviceName", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::RecordingDeviceName(
    uint16_t /*index*/,
    char name[webrtc::kAdmMaxDeviceNameSize],
    char guid[webrtc::kAdmMaxGuidSize]) {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-RecordingDeviceName", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        if (name) {
            strncpy(name, "System Audio Capture", webrtc::kAdmMaxDeviceNameSize);
            name[webrtc::kAdmMaxDeviceNameSize - 1] = '\0';
        }
        if (guid) {
            strncpy(guid, "system-audio", webrtc::kAdmMaxGuidSize);
            guid[webrtc::kAdmMaxGuidSize - 1] = '\0';
        }
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::SetPlayoutDevice(uint16_t /*index*/) {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-SetPlayoutDevice", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::SetPlayoutDevice(WindowsDeviceType /*device*/) {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-SetPlayoutDevice", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        if (play_is_initialized_) {
            return -1;
        }
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::SetRecordingDevice(uint16_t /*index*/) {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-SetRecordingDevice", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::SetRecordingDevice(WindowsDeviceType /*device*/) {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-SetRecordingDevice", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        if (rec_is_initialized_) {
            return -1;
        }
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::PlayoutIsAvailable(bool* available) {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-PlayoutIsAvailable", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        *available = false;  // We don't do playout, only recording (capture)
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::InitPlayout() {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-InitPlayout", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        play_is_initialized_ = true;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

bool CustomAudioDeviceModule::PlayoutIsInitialized() const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-PlayoutIsInitialized", [&]() -> bool {
        if (processFailure_.Code() != 0) return false;
        return play_is_initialized_;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> bool { return false; });
}

int32_t CustomAudioDeviceModule::RecordingIsAvailable(bool* available) {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-RecordingIsAvailable", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        *available = true;  // Recording (system audio capture) is available
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::InitRecording() {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-InitRecording", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        rec_is_initialized_ = true;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

bool CustomAudioDeviceModule::RecordingIsInitialized() const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-RecordingIsInitialized", [&]() -> bool {
        if (processFailure_.Code() != 0) return false;
        return rec_is_initialized_;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> bool { return false; });
}

int32_t CustomAudioDeviceModule::StartPlayout() {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-StartPlayout", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        if (!play_is_initialized_) {
            return -1;
        }
        {
            webrtc::MutexLock lock(&mutex_);
            playing_ = true;
        }
        UpdateProcessing(true);
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::StopPlayout() {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-StopPlayout", [&]() -> int32_t {
        bool start = false;
        {
            webrtc::MutexLock lock(&mutex_);
            playing_ = false;
            start = ShouldStartProcessing();
        }
        UpdateProcessing(start);
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

bool CustomAudioDeviceModule::Playing() const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-Playing", [&]() -> bool {
        if (processFailure_.Code() != 0) return false;
        webrtc::MutexLock lock(&mutex_);
        return playing_;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> bool { return false; });
}

int32_t CustomAudioDeviceModule::StartRecording() {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-StartRecording", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        if (!rec_is_initialized_) {
            return -1;
        }
        startRecordingCalls_++;
        {
            webrtc::MutexLock lock(&mutex_);
            if (terminal_) {
                return -1;
            }
            recording_ = true;
        }
        UpdateProcessing(true);
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::StopRecording() {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-StopRecording", [&]() -> int32_t {
        bool start = false;
        stopRecordingCalls_++;
        {
            webrtc::MutexLock lock(&mutex_);
            recording_ = false;
            if (outputClosed_ && !terminal_) {
                return 0;
            }
            start = ShouldStartProcessing();
        }
        UpdateProcessing(start);
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

bool CustomAudioDeviceModule::Recording() const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-Recording", [&]() -> bool {
        if (processFailure_.Code() != 0) return false;
        webrtc::MutexLock lock(&mutex_);
        return recording_;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> bool { return false; });
}

int32_t CustomAudioDeviceModule::InitSpeaker() {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-InitSpeaker", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

bool CustomAudioDeviceModule::SpeakerIsInitialized() const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-SpeakerIsInitialized", [&]() -> bool {
        if (processFailure_.Code() != 0) return false;
        return false;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> bool { return false; });
}

int32_t CustomAudioDeviceModule::InitMicrophone() {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-InitMicrophone", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

bool CustomAudioDeviceModule::MicrophoneIsInitialized() const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-MicrophoneIsInitialized", [&]() -> bool {
        if (processFailure_.Code() != 0) return false;
        return true;  // Our "microphone" (system audio) is always initialized
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> bool { return false; });
}

int32_t CustomAudioDeviceModule::SpeakerVolumeIsAvailable(bool* available) {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-SpeakerVolumeIsAvailable", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        *available = false;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::SetSpeakerVolume(uint32_t /*volume*/) {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-SetSpeakerVolume", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        return -1;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::SpeakerVolume(uint32_t* /*volume*/) const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-SpeakerVolume", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        return -1;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::MaxSpeakerVolume(uint32_t* /*maxVolume*/) const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-MaxSpeakerVolume", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        return -1;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::MinSpeakerVolume(uint32_t* /*minVolume*/) const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-MinSpeakerVolume", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        return -1;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::MicrophoneVolumeIsAvailable(bool* available) {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-MicrophoneVolumeIsAvailable", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        *available = true;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::SetMicrophoneVolume(uint32_t volume) {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-SetMicrophoneVolume", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        webrtc::MutexLock lock(&mutex_);
        current_mic_level_ = volume;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::MicrophoneVolume(uint32_t* volume) const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-MicrophoneVolume", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        webrtc::MutexLock lock(&mutex_);
        *volume = current_mic_level_;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::MaxMicrophoneVolume(uint32_t* maxVolume) const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-MaxMicrophoneVolume", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        *maxVolume = kMaxVolume;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::MinMicrophoneVolume(uint32_t* /*minVolume*/) const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-MinMicrophoneVolume", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        return -1;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::SpeakerMuteIsAvailable(bool* available) {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-SpeakerMuteIsAvailable", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        *available = false;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::SetSpeakerMute(bool /*enable*/) {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-SetSpeakerMute", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        return -1;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::SpeakerMute(bool* /*enabled*/) const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-SpeakerMute", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        return -1;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::MicrophoneMuteIsAvailable(bool* available) {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-MicrophoneMuteIsAvailable", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        *available = false;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::SetMicrophoneMute(bool /*enable*/) {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-SetMicrophoneMute", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        return -1;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::MicrophoneMute(bool* /*enabled*/) const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-MicrophoneMute", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        return -1;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::StereoPlayoutIsAvailable(bool* available) const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-StereoPlayoutIsAvailable", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        *available = true;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::SetStereoPlayout(bool /*enable*/) {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-SetStereoPlayout", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::StereoPlayout(bool* enabled) const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-StereoPlayout", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        *enabled = true;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::StereoRecordingIsAvailable(bool* available) const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-StereoRecordingIsAvailable", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        *available = true;  // We support stereo recording (system audio is stereo)
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::SetStereoRecording(bool /*enable*/) {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-SetStereoRecording", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        return 0;  // Always accept - we handle whatever format we receive
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::StereoRecording(bool* enabled) const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-StereoRecording", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        *enabled = (currentChannels_.load() == 2);
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

int32_t CustomAudioDeviceModule::PlayoutDelay(uint16_t* delayMS) const {
    return RunOwnedBoundary(processFailure_, "custom-audio-device-module-PlayoutDelay", [&]() -> int32_t {
        if (processFailure_.Code() != 0) return -1;
        *delayMS = 0;
        return 0;
    }, [this](bool completed) noexcept { const_cast<CustomAudioDeviceModule*>(this)->SettleProcessBoundary(completed); }, []() noexcept -> int32_t { return -1; });
}

bool CustomAudioDeviceModule::ShouldStartProcessing() {
    return recording_ || playing_;
}

void CustomAudioDeviceModule::UpdateProcessing(bool start) {
    if (start) {
        {
            webrtc::MutexLock lock(&mutex_);
            stopped_ = false;
        }
        if (!process_thread_) {
            process_thread_ = webrtc::Thread::Create();
            process_thread_->SetName("adm_process", nullptr);
            process_thread_->Start();
        }
        process_thread_->PostTask([this]() noexcept {
            RunOwnedBoundary(processFailure_, "audio-device-process-start", [&] { StartProcessP(); },
                [this](bool completed) noexcept { SettleProcessBoundary(completed); });
        });
    } else {
        {
            webrtc::MutexLock lock(&mutex_);
            stopped_ = true;
        }
        if (process_thread_) {
            process_thread_->Stop();
            process_thread_.reset(nullptr);
            process_thread_checker_.Detach();
        }
        webrtc::MutexLock lock(&mutex_);
        started_ = false;
    }
}

void CustomAudioDeviceModule::StartProcessP() {
    RTC_DCHECK_RUN_ON(&process_thread_checker_);
    {
        webrtc::MutexLock lock(&mutex_);
        if (started_) {
            // Already started
            return;
        }
    }
    ProcessFrameP();
}

void CustomAudioDeviceModule::ProcessFrameP() {
    RTC_DCHECK_RUN_ON(&process_thread_checker_);
    processIterations_++;

    {
        webrtc::MutexLock lock(&mutex_);
        if (stopped_) {
            started_ = false;
            return;
        }
        if (!started_) {
            next_frame_time_ = webrtc::TimeMillis();
            started_ = true;
        }

        // Send frames if recording is active
        if (recording_ && !outputClosed_ && !terminal_) {
            SendFrameP();
        }
    }

    // Pace audio independently of capture timestamps.
    next_frame_time_ += kTimePerFrameMs;
    const int64_t current_time = webrtc::TimeMillis();
    const int64_t wait_time =
        (next_frame_time_ > current_time) ? next_frame_time_ - current_time : 0;

    process_thread_->PostDelayedTask(
        [this]() noexcept {
            RunOwnedBoundary(processFailure_, "audio-device-process-timer", [&] { ProcessFrameP(); },
                [this](bool completed) noexcept { SettleProcessBoundary(completed); });
        },
        TimeDelta::Millis(wait_time)
    );
}

void CustomAudioDeviceModule::SendFrameP() {
    RTC_DCHECK_RUN_ON(&process_thread_checker_);

    if (!audio_callback_ || outputClosed_ || terminal_) {
        return;
    }

    // Get current audio parameters
    int sampleRate = currentSampleRate_.load();
    int channels = currentChannels_.load();

    if (sampleRate <= 0 || channels <= 0) {
        return;
    }

    // Calculate samples needed for 10ms frame
    size_t samplesPerChannelNeeded = (sampleRate * kTimePerFrameMs) / 1000;
    size_t totalSamplesNeeded = samplesPerChannelNeeded * channels;

    // Make sure we don't overflow send_buffer_
    if (totalSamplesNeeded > kMaxSendBufferSize) {
        totalSamplesNeeded = kMaxSendBufferSize;
        samplesPerChannelNeeded = totalSamplesNeeded / channels;
    }

    // Try to accumulate enough samples from the queue
    size_t samplesCollected = send_buffer_samples_;

    // Hold the last frame with remainder alive until after delivery
    std::optional<AudioFrame> remainderFrame;
    size_t remainderOffset = 0;
    bool queueUnderrun = false;

    while (samplesCollected < totalSamplesNeeded) {
        auto frameOpt = sampleQueue_.Pop();
        if (!frameOpt) {
            // No more samples available - fill the rest with silence.
            queueUnderrun = true;
            while (samplesCollected < totalSamplesNeeded) {
                send_buffer_[samplesCollected++] = 0;
            }
            break;
        }

        auto& frame = *frameOpt;

        // Copy samples from frame to send buffer
        size_t samplesToCopy = std::min(
            frame.samples.size(),
            totalSamplesNeeded - samplesCollected
        );

        memcpy(
            send_buffer_ + samplesCollected,
            frame.samples.data(),
            samplesToCopy * sizeof(int16_t)
        );
        samplesCollected += samplesToCopy;

        // If frame had excess samples, keep it for remainder saving
        if (samplesToCopy < frame.samples.size()) {
            remainderOffset = samplesToCopy;
            remainderFrame = std::move(*frameOpt);
        }
    }

    // Deliver to WebRTC
    bool key_pressed = false;
    uint32_t current_mic_level = current_mic_level_;
    uint32_t new_mic_level = current_mic_level;

    recordedDataCalls_++;
    callbacksInFlight_++;
    int32_t result = audio_callback_->RecordedDataIsAvailable(
        send_buffer_,           // audioSamples
        samplesPerChannelNeeded,// nSamples (samples per channel)
        kBytesPerSample,        // nBytesPerSample
        channels,               // nChannels
        sampleRate,             // samplesPerSec
        kTotalDelayMs,          // totalDelayMS
        kClockDriftMs,          // clockDrift
        current_mic_level,      // currentMicLevel
        key_pressed,            // keyPressed
        new_mic_level,
        webrtc::TimeNanos()
    );
    callbacksInFlight_--;

    if (result == 0) {
        framesDelivered_++;
        int64_t expectedFirstDeliveryTimeMs = -1;
        if (firstDeliveryTimeMs_.compare_exchange_strong(expectedFirstDeliveryTimeMs, GetSteadyTimeMs())) {
            // fire first-delivery callback (once)
            if (onFirstDelivery_) {
                onFirstDelivery_();
                onFirstDelivery_ = nullptr;
            }
        }
        current_mic_level_ = new_mic_level;
    } else {
        recordedDataErrors_++;
    }
    if (queueUnderrun) {
        underruns_++;
    }

    // Preserve leftover samples for the next SendFrameP() call.
    // Two sources of leftovers:
    // 1. Buffer already had more samples than needed (send_buffer_samples_ > totalSamplesNeeded)
    // 2. Last popped frame had excess samples (remainderFrame)
    size_t bufferLeftover = (samplesCollected > totalSamplesNeeded)
        ? samplesCollected - totalSamplesNeeded : 0;

    if (bufferLeftover > 0) {
        // Shift excess buffer samples to the front (memmove for overlapping regions)
        memmove(send_buffer_,
                send_buffer_ + totalSamplesNeeded,
                bufferLeftover * sizeof(int16_t));
        send_buffer_samples_ = bufferLeftover;
    } else if (remainderFrame && remainderOffset < remainderFrame->samples.size()) {
        size_t remainderCount = remainderFrame->samples.size() - remainderOffset;
        // Clamp to buffer capacity (shouldn't happen with typical audio chunk sizes)
        if (remainderCount > kMaxSendBufferSize) {
            remainderCount = kMaxSendBufferSize;
        }
        memcpy(send_buffer_,
               remainderFrame->samples.data() + remainderOffset,
               remainderCount * sizeof(int16_t));
        send_buffer_samples_ = remainderCount;
    } else {
        send_buffer_samples_ = 0;
    }
}

CustomAudioDeviceModule::DebugStats CustomAudioDeviceModule::GetDebugStats() const {
    const uint64_t callbacksInFlight = callbacksInFlight_.load();
    const AudioSampleQueue::Stats queueStats = sampleQueue_.GetStats();
    webrtc::MutexLock lock(&mutex_);

    const int64_t firstFeedTimeMs = firstFeedTimeMs_.load();
    const int64_t firstDeliveryTimeMs = firstDeliveryTimeMs_.load();

    DebugStats stats;
    stats.samplesReceived = samplesReceived_.load();
    stats.framesDelivered = framesDelivered_.load();
    stats.recordedDataCalls = recordedDataCalls_.load();
    stats.recordedDataErrors = recordedDataErrors_.load();
    stats.callbacksInFlight = callbacksInFlight;
    stats.underruns = underruns_.load();
    stats.startRecordingCalls = startRecordingCalls_.load();
    stats.stopRecordingCalls = stopRecordingCalls_.load();
    stats.processIterations = processIterations_.load();
    stats.firstFeedToFirstDeliveryMs =
        firstFeedTimeMs >= 0 && firstDeliveryTimeMs >= firstFeedTimeMs
            ? firstDeliveryTimeMs - firstFeedTimeMs
            : -1;
    stats.sendBufferSamples = send_buffer_samples_;
    stats.recording = recording_;
    stats.playing = playing_;
    stats.queue = queueStats;
    return stats;
}

}  // namespace nativesender

namespace nativesender {
void CustomAudioDeviceModule::SettleProcessBoundary(bool completed) noexcept {
    if (completed) return;
    webrtc::MutexLock lock(&mutex_);
    stopped_ = true;
    started_ = false;
    outputClosed_ = true;
    terminal_ = true;
}
}

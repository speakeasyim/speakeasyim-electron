#include "../../shared_abi/OwnedBoundary.h"
#include "AudioProductionOwner.h"
#include "TransportListener.h"

#include <api/audio_options.h>
#include <api/make_ref_counted.h>

#include <chrono>
#include <cstdlib>
#include <stdexcept>
#include <utility>

namespace nativesender {

namespace {

constexpr size_t kMaxAppDataJsonBytes = 16 * 1024;
constexpr int kScreenShareAudioMaxPlaybackRate = 48000;
constexpr int kScreenShareAudioMaxAverageBitrate = 160000;

class AtomicFlagResetGuard {
public:
    explicit AtomicFlagResetGuard(std::atomic<bool>& flag)
        : flag_(flag)
    {
    }

    ~AtomicFlagResetGuard()
    {
        flag_.store(false);
    }

    AtomicFlagResetGuard(const AtomicFlagResetGuard&) = delete;
    AtomicFlagResetGuard& operator=(const AtomicFlagResetGuard&) = delete;

private:
    std::atomic<bool>& flag_;
};

void ValidateJsonPayloadSize(
    const std::string& label,
    const std::string& jsonText,
    size_t maxBytes)
{
    if (jsonText.size() > maxBytes) {
        throw std::runtime_error(
            label + " exceeds maximum size of " + std::to_string(maxBytes) + " bytes");
    }
}

nlohmann::json BuildScreenShareAudioCodecOptions()
{
    return {
        {"opusStereo", true},
        {"opusDtx", false},
        {"opusFec", true},
        {"opusMaxPlaybackRate", static_cast<uint32_t>(kScreenShareAudioMaxPlaybackRate)},
        {"opusMaxAverageBitrate", static_cast<uint32_t>(kScreenShareAudioMaxAverageBitrate)}
    };
}

} // namespace

AudioProductionOwner::AudioProductionOwner(
    LogCallback log,
    ErrorCallback error,
    AudioEventCallback audioEvent,
    ProducerReadyCallback producerReady,
    ClosingCallback closing)
    : log_(std::move(log)),
      error_(std::move(error)),
      audioEvent_(std::move(audioEvent)),
      producerReady_(std::move(producerReady)),
      closing_(std::move(closing))
{
}

AudioProductionOwner::~AudioProductionOwner()
{
    Shutdown();
}

bool AudioProductionOwner::InitializeDeviceModule()
{
    std::lock_guard<std::mutex> lock(mutex_);
    Log("debug", "Creating CustomAudioDeviceModule...");
    audioDeviceModule_ = CustomAudioDeviceModule::Create();
    if (!audioDeviceModule_) {
        EmitError("INIT_FAILED", "Failed to create CustomAudioDeviceModule");
        return false;
    }
    audioDeviceModule_->SetOnFirstDelivery([this]() noexcept {
        RunOwnedBoundary(audioFailure_, "audio-first-delivery", [&] {
            EmitAudioEvent("firstRecordedDataIsAvailable");
        }, OwnedBoundaryCompletion{});
    });
    return true;
}

webrtc::scoped_refptr<CustomAudioDeviceModule> AudioProductionOwner::DeviceModule() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return audioDeviceModule_;
}

bool AudioProductionOwner::ProduceAudio(
    webrtc::PeerConnectionFactoryInterface* factory,
    mediasoupclient::SendTransport* transport,
    const std::string& appDataJson,
    const std::string& mediaEncryptionContextJson)
{
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (!transport) {
            EmitError("NO_TRANSPORT", "Send transport not created");
            return false;
        }
        if (producing_) {
            Log("warn", "Already producing audio");
            return true;
        }
        if (!audioDeviceModule_) {
            EmitError("NO_ADM", "AudioDeviceModule not created during initialization");
            return false;
        }
        if (!factory) {
            EmitError("PRODUCE_AUDIO_FAILED", "PeerConnectionFactory is unavailable");
            return false;
        }
    }

    json appData;
    try {
        ValidateJsonPayloadSize("audio produce appData JSON", appDataJson, kMaxAppDataJsonBytes);
        appData = json::parse(appDataJson);
    } catch (const std::exception& e) {
        EmitError("PRODUCE_AUDIO_FAILED", std::string("Failed to parse appData: ") + e.what());
        return false;
    }
    appData["share"] = true;

    MediaEncryptionContext mediaEncryptionContext;
    try {
        mediaEncryptionContext = ParseMediaEncryptionContextJson(mediaEncryptionContextJson);
    } catch (const std::exception& e) {
        EmitError("PRODUCE_AUDIO_FAILED", std::string("Invalid media encryption context: ") + e.what());
        return false;
    }

    Log("info", "Starting audio production on background thread...");
    audioDeviceModule_->InitRecording();

    if (audioProduceThread_.joinable()) {
        if (audioProduceThreadRunning_.load()) {
            EmitError("PRODUCE_AUDIO_IN_PROGRESS", "Audio produce attempt already in progress");
            return false;
        }
        audioProduceThread_.join();
    }

    audioProduceThreadRunning_.store(true);
    try {
        audioProduceThread_ = std::thread([
            this,
            factory,
            transport,
            appData = std::move(appData),
            mediaEncryptionContext = std::move(mediaEncryptionContext)]() mutable noexcept {
            RunOwnedBoundary(audioSettlementFailure_, "audio-produce-entry", [&] {
            const bool completed = RunOwnedBoundary(audioFailure_, "audio-produce-work", [&] {
            webrtc::MediaStreamTrackInterface* track = nullptr;
            std::unique_ptr<ProducerListener> listener;
            json codecOptions;
            webrtc::RtpEncodingParameters inactiveEncoding;
            inactiveEncoding.active = false;
            const std::vector<webrtc::RtpEncodingParameters> inactiveEncodings{inactiveEncoding};

            {
                std::lock_guard<std::mutex> lock(mutex_);
                if (closing_()) {
                    return;
                }
                if (producing_) {
                    EmitError("PRODUCE_AUDIO_FAILED", "State changed before produce task started");
                    return;
                }

                webrtc::AudioOptions audioOptions;
                audioOptions.echo_cancellation = false;
                audioOptions.noise_suppression = false;
                audioOptions.auto_gain_control = false;
                audioOptions.highpass_filter = false;

                auto audioSource = factory->CreateAudioSource(audioOptions);
                if (!audioSource) {
                    EmitError("PRODUCE_AUDIO_FAILED", "Failed to create audio source");
                    return;
                }

                audioTrack_ = factory->CreateAudioTrack("native-audio-track", audioSource.get());
                if (!audioTrack_) {
                    EmitError("PRODUCE_AUDIO_FAILED", "Failed to create audio track");
                    return;
                }

                listener = std::make_unique<ProducerListener>();
                listener->SetOnTransportCloseCallback([this]() {
                    Log("warn", "Transport closed, stopping audio producer");
                    producing_ = false;
                    if (audioDeviceModule_) {
                        audioDeviceModule_->StopRecording();
                    }
                });

                codecOptions = BuildScreenShareAudioCodecOptions();
                Log("debug", "Using audio track: " + audioTrack_->id() + " (state: " +
                    std::to_string(static_cast<int>(audioTrack_->state())) + ")");
                track = audioTrack_.get();
            }

            mediasoupclient::Producer* producer = nullptr;
            webrtc::scoped_refptr<webrtc::RtpSenderInterface> rtpSender;
            webrtc::scoped_refptr<MediaFrameEncryptor> frameEncryptor;
            bool frameEncryptorAttached = false;
            auto rollback = [&] {
                std::lock_guard<std::mutex> operation(outputOperationMutex_);
                {
                    std::lock_guard<std::mutex> lock(mutex_);
                    if (audioFrameEncryptor_ == frameEncryptor) {
                        audioFrameEncryptor_ = nullptr;
                        if (audioProducer_ == producer) {
                            audioProducer_ = nullptr;
                            audioRtpSender_ = nullptr;
                            outputOpen_ = false;
                            if (audioProducerListener_) {
                                listener = std::move(audioProducerListener_);
                            }
                            producing_ = false;
                        }
                    }
                }
                if (frameEncryptorAttached && rtpSender) {
                    try {
                        rtpSender->SetFrameEncryptor(nullptr);
                    } catch (const std::exception& e) {
                        EmitError("PRODUCE_AUDIO_FAILED", std::string("Audio encryptor rollback failed: ") + e.what());
                    } catch (...) {
                        EmitError("PRODUCE_AUDIO_FAILED", "Audio encryptor rollback failed: unknown exception");
                    }
                }
                if (producer) {
                    try {
                        producer->Close();
                    } catch (const std::exception& e) {
                        EmitError("PRODUCE_AUDIO_FAILED", std::string("Audio producer rollback failed: ") + e.what());
                    } catch (...) {
                        EmitError("PRODUCE_AUDIO_FAILED", "Audio producer rollback failed: unknown exception");
                    }
                }
            };
            try {
                {
                    std::lock_guard<std::mutex> operation(outputOperationMutex_);
                    std::lock_guard<std::mutex> lock(mutex_);
                    if (closing_()) throw NativeProductionRetired(this);
                    if (audioProducer_ || audioFrameEncryptor_) {
                        throw std::runtime_error("Audio produce attempt lost staging authority");
                    }
                    if (!audioDeviceModule_->CloseOutput()) {
                        throw std::runtime_error("Audio device output could not close before staging");
                    }
                    outputOpen_ = false;
                    frameEncryptor =
                        webrtc::make_ref_counted<MediaFrameEncryptor>(std::move(mediaEncryptionContext));
                    if (mediaKey_ && !frameEncryptor->InstallMediaEncryptionKey(*mediaKey_)) {
                        throw std::runtime_error("Retained media key does not match the audio binding");
                    }
                    audioFrameEncryptor_ = frameEncryptor;
                }
                Log("debug", "Calling sendTransport->Produce() for audio on background thread...");
                producer = transport->Produce(
                    listener.get(),
                    track,
                    &inactiveEncodings,
                    &codecOptions,
                    nullptr,
                    appData);

                if (!producer) {
                    throw std::runtime_error("Audio Produce returned null");
                }

                {
                    std::lock_guard<std::mutex> operation(outputOperationMutex_);
                    std::lock_guard<std::mutex> lock(mutex_);
                    if (closing_()) throw NativeProductionRetired(this);
                    if (audioFrameEncryptor_ != frameEncryptor || producer->IsClosed()) {
                        throw std::runtime_error("Audio produce attempt lost staging authority");
                    }
                    rtpSender = producer->GetRtpSender();
                    if (!rtpSender) {
                        throw std::runtime_error("Audio RTP sender unavailable for media encryption");
                    }
                    frameEncryptorAttached = true;
                    rtpSender->SetFrameEncryptor(frameEncryptor);
                    audioProducerListener_ = std::move(listener);
                    audioProducer_ = producer;
                    audioRtpSender_ = rtpSender;
                    Log("info", "Native audio media E2EE frame encryptor attached");
                }

                if (!producerReady_ || !producerReady_(audioProducerId_)) {
                    throw std::runtime_error("Audio producer completion could not activate video delivery");
                }
                OpenReadyOutput();
                Log("info", "Audio producer registered; output opens with the room media key");
            } catch (const SignalingRequestRetired& retired) {
                rollback();
                Log("debug", retired.what());
            } catch (const NativeProductionRetired& retired) {
                rollback();
                if (retired.IsOwnedBy(this)) Log("debug", retired.what());
                else EmitError("PRODUCE_AUDIO_FAILED", std::string("Failed to produce audio: ") + retired.what());
            } catch (const std::exception& e) {
                rollback();
                EmitError("PRODUCE_AUDIO_FAILED", std::string("Failed to produce audio: ") + e.what());
            } catch (...) {
                rollback();
                EmitError("PRODUCE_AUDIO_FAILED", "Failed to produce audio: unknown exception");
            }
            }, OwnedBoundaryCompletion{});
            if (!completed) {
                if (audioDeviceModule_) audioDeviceModule_->CloseOutput();
                EmitError("PRODUCE_AUDIO_FAILED", "Audio production boundary failed");
            }
            }, [this](bool) noexcept { audioProduceThreadRunning_.store(false); });
        });
    } catch (...) {
        audioProduceThreadRunning_.store(false);
        throw;
    }

    return true;
}

bool AudioProductionOwner::InstallMediaEncryptionKey(const MediaEncryptionKey& key)
{
    {
        std::lock_guard<std::mutex> operation(outputOperationMutex_);
        std::lock_guard<std::mutex> lock(mutex_);
        if (closing_()) throw NativeProductionRetired(this);
        if (!RetainNewerMediaEncryptionKey(mediaKey_, key)) return false;
        if (audioFrameEncryptor_ && !audioFrameEncryptor_->InstallMediaEncryptionKey(key)) return false;
    }
    return OpenReadyOutput();
}

bool AudioProductionOwner::OpenReadyOutput()
{
    std::lock_guard<std::mutex> operation(outputOperationMutex_);
    webrtc::scoped_refptr<webrtc::RtpSenderInterface> sender;
    webrtc::scoped_refptr<CustomAudioDeviceModule> adm;
    webrtc::scoped_refptr<MediaFrameEncryptor> encryptor;
    bool paused = false;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (closing_()) throw NativeProductionRetired(this);
        if (outputOpen_ || !audioRtpSender_ || !audioFrameEncryptor_ ||
            !audioFrameEncryptor_->HasMediaEncryptionKey()) return true;
        sender = audioRtpSender_;
        adm = audioDeviceModule_;
        encryptor = audioFrameEncryptor_;
        paused = outputPaused_;
    }
    auto parameters = sender->GetParameters();
    for (auto& encoding : parameters.encodings) encoding.active = !paused;
    if (!sender->SetParameters(parameters).ok()) {
        throw std::runtime_error("Audio RTP parameters could not activate output");
    }
    if (adm && adm->StartRecording() != 0) {
        for (auto& encoding : parameters.encodings) encoding.active = false;
        sender->SetParameters(parameters);
        throw std::runtime_error("Audio recording could not start for output");
    }
    std::lock_guard<std::mutex> lock(mutex_);
    if (audioRtpSender_ != sender || audioFrameEncryptor_ != encryptor) {
        throw std::runtime_error("Audio output lost staging authority");
    }
    if (closing_()) throw NativeProductionRetired(this);
    if (adm && !adm->OpenOutput()) {
        throw std::runtime_error("Audio device output could not open");
    }
    outputOpen_ = true;
    producing_ = true;
    return true;
}

bool AudioProductionOwner::SetOutputPaused(bool paused)
{
    std::lock_guard<std::mutex> operation(outputOperationMutex_);
    webrtc::scoped_refptr<webrtc::RtpSenderInterface> sender;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        outputPaused_ = paused;
        if (!outputOpen_) return true;
        sender = audioRtpSender_;
    }
    if (!sender) return true;
    auto parameters = sender->GetParameters();
    for (auto& encoding : parameters.encodings) encoding.active = !paused;
    return sender->SetParameters(parameters).ok();
}

void AudioProductionOwner::FeedAudioFrame(
    const int16_t* samples,
    size_t sampleCount,
    int64_t timestampUs,
    int channels,
    int sampleRate,
    bool paused)
{
    std::lock_guard<std::mutex> lock(mutex_);
    if (!samples || !producing_ || !outputOpen_ || outputPaused_ || paused) return;
    audioFramesReceived_++;
    audioInputSamples_.fetch_add(sampleCount);
    uint64_t nonZeroSamples = 0;
    for (size_t index = 0; index < sampleCount; ++index) {
        if (samples[index] != 0) {
            nonZeroSamples++;
        }
    }
    audioNonZeroInputSamples_.fetch_add(nonZeroSamples);
    auto deviceModule = audioDeviceModule_;
    if (deviceModule) {
        deviceModule->FeedAudioSamples(samples, sampleCount, timestampUs, channels, sampleRate);
    }
}

void AudioProductionOwner::SetProducerId(const std::string& producerId)
{
    std::lock_guard<std::mutex> lock(mutex_);
    audioProducerId_ = producerId;
}

void AudioProductionOwner::AppendDiagnostics(json& stats) const
{
    CustomAudioDeviceModule::DebugStats admStats{};
    bool haveAdmStats = false;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (audioDeviceModule_) {
            admStats = audioDeviceModule_->GetDebugStats();
            haveAdmStats = true;
        }
    }

    json frameEncryptor = nullptr;
    json output;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        output = {
            {"open", outputOpen_},
            {"paused", outputPaused_},
            {"keyRetained", mediaKey_.has_value()},
            {"keyEpoch", mediaKey_ ? json(mediaKey_->epoch) : json(nullptr)}
        };
        if (audioFrameEncryptor_) {
            frameEncryptor = audioFrameEncryptor_->GetDebugStatsSnapshot();
        }
    }
    stats["producingAudio"] = producing_.load();
    stats["audio"] = {
        {"output", std::move(output)},
        {"admCallbacksInFlight", haveAdmStats ? admStats.callbacksInFlight : 0},
        {"framesReceived", audioFramesReceived_.load()},
        {"inputSamples", audioInputSamples_.load()},
        {"nonZeroInputSamples", audioNonZeroInputSamples_.load()},
        {"framesDelivered", haveAdmStats ? admStats.framesDelivered : 0},
        {"admSamplesReceived", haveAdmStats ? admStats.samplesReceived : 0},
        {"admFramesDelivered", haveAdmStats ? admStats.framesDelivered : 0},
        {"admFramesDelivered10ms", haveAdmStats ? admStats.framesDelivered : 0},
        {"admRecordedDataCalls", haveAdmStats ? admStats.recordedDataCalls : 0},
        {"admRecordedDataErrors", haveAdmStats ? admStats.recordedDataErrors : 0},
        {"admUnderruns", haveAdmStats ? admStats.underruns : 0},
        {"admOverruns", haveAdmStats ? admStats.queue.totalDropped : 0},
        {"audioQueueDepthMs", haveAdmStats ? admStats.queue.currentQueuedDurationMs : 0},
        {"audioQueueMaxDepthMs", haveAdmStats ? admStats.queue.maxQueuedDurationMs : 0},
        {"audioQueueSize", haveAdmStats ? admStats.queue.currentSize : 0},
        {"audioQueueMaxSize", haveAdmStats ? admStats.queue.maxSize : 0},
        {"audioQueueDropped", haveAdmStats ? admStats.queue.totalDropped : 0},
        {"audioQueuePushed", haveAdmStats ? admStats.queue.totalPushed : 0},
        {"audioQueuePopped", haveAdmStats ? admStats.queue.totalPopped : 0},
        {"firstFeedToFirstDeliveryMs", haveAdmStats ? admStats.firstFeedToFirstDeliveryMs : -1},
        {"recording", haveAdmStats ? admStats.recording : false},
        {"playing", haveAdmStats ? admStats.playing : false},
        {"sendBufferSamples", haveAdmStats ? admStats.sendBufferSamples : 0},
        {"startRecordingCalls", haveAdmStats ? admStats.startRecordingCalls : 0},
        {"stopRecordingCalls", haveAdmStats ? admStats.stopRecordingCalls : 0},
        {"processIterations", haveAdmStats ? admStats.processIterations : 0},
        {"frameEncryptor", frameEncryptor}
    };
}

bool AudioProductionOwner::HasResources() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return audioDeviceModule_ || audioProducer_ || audioProducerListener_ || audioTrack_ ||
        audioFrameEncryptor_ || audioProduceThread_.joinable();
}

void AudioProductionOwner::JoinProduceThread()
{
    if (audioProduceThread_.joinable()) {
        audioProduceThread_.join();
    }
}

void AudioProductionOwner::StopRecording()
{
    std::lock_guard<std::mutex> operation(outputOperationMutex_);
    webrtc::scoped_refptr<CustomAudioDeviceModule> adm;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        outputOpen_ = false;
        producing_ = false;
        adm = audioDeviceModule_;
    }
    if (adm) adm->Terminate();
}

void AudioProductionOwner::CloseProducer()
{
    std::lock_guard<std::mutex> operation(outputOperationMutex_);
    std::lock_guard<std::mutex> lock(mutex_);
    if (audioProducer_) {
        Log("debug", "Closing audio producer...");
        try {
            audioProducer_->Close();
        } catch (const std::exception& e) {
            Log("warn", std::string("Error closing audio producer: ") + e.what());
        }
        audioProducer_ = nullptr;
    }
    audioFrameEncryptor_ = nullptr;
    audioRtpSender_ = nullptr;
    outputOpen_ = false;
}

void AudioProductionOwner::ResetListener()
{
    std::lock_guard<std::mutex> lock(mutex_);
    audioProducerListener_.reset();
}

void AudioProductionOwner::ReleaseTrack()
{
    std::lock_guard<std::mutex> lock(mutex_);
    audioTrack_ = nullptr;
}

void AudioProductionOwner::TerminateDeviceModule()
{
    std::lock_guard<std::mutex> operation(outputOperationMutex_);
    webrtc::scoped_refptr<CustomAudioDeviceModule> adm;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        adm = audioDeviceModule_;
        audioDeviceModule_ = nullptr;
    }
    if (adm) adm->Terminate();
}

void AudioProductionOwner::ResetSession()
{
    if (audioFailure_.Code() != 0) WriteOwnedBoundaryFailure("audio-produce-retirement", audioFailure_.Code());
    if (audioSettlementFailure_.Code() != 0) WriteOwnedBoundaryFailure("audio-produce-report-retirement", audioSettlementFailure_.Code());
    audioFailure_.Reset();
    audioSettlementFailure_.Reset();
    producing_ = false;
    audioProduceThreadRunning_ = false;
    audioFramesReceived_ = 0;
    audioFramesDelivered_ = 0;
    audioInputSamples_ = 0;
    audioNonZeroInputSamples_ = 0;
    std::lock_guard<std::mutex> lock(mutex_);
    audioProducerId_.clear();
    outputOpen_ = false;
    outputPaused_ = false;
    WipeMediaEncryptionKey(mediaKey_);
    if (!audioProducer_) audioFrameEncryptor_ = nullptr;
}

void AudioProductionOwner::Shutdown()
{
    JoinProduceThread();
    StopRecording();
    CloseProducer();
    ResetListener();
    ReleaseTrack();
    TerminateDeviceModule();
    ResetSession();
}

void AudioProductionOwner::EmitAudioEvent(const std::string& name) const
{
    if (audioEvent_) {
        const auto timestampMs = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now().time_since_epoch()).count();
        audioEvent_(name, timestampMs);
    }
}

void AudioProductionOwner::Log(const std::string& level, const std::string& message) const
{
    if (log_) {
        log_(level, message);
    }
}

void AudioProductionOwner::EmitError(const std::string& code, const std::string& message) const
{
    if (error_) {
        error_(code, message);
    }
}

} // namespace nativesender

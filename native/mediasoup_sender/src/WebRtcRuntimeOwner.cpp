#include "WebRtcRuntimeOwner.h"
#include "../../shared_abi/OwnedBoundary.h"

#include "H264CapabilityProfile.h"
#include "SenderFieldTrials.h"

#include <algorithm>
#include <cctype>
#include <cstdlib>
#include <stdexcept>
#include <utility>

#include <api/audio_codecs/builtin_audio_decoder_factory.h>
#include <api/audio_codecs/builtin_audio_encoder_factory.h>
#include <api/create_peerconnection_factory.h>
#include <api/field_trials.h>
#include <api/video_codecs/video_decoder.h>
#include <api/video_codecs/video_decoder_factory.h>
#include <modules/video_coding/include/video_error_codes.h>
#include <rtc_base/ssl_adapter.h>

namespace nativesender {

namespace {

class CapabilityOnlyVideoDecoder : public webrtc::VideoDecoder
{
public:
    bool Configure(const Settings& /* settings */) override
    {
        return RunOwnedBoundary(callbackFailure_, "capability-only-video-decoder-Configure", [&]() -> bool {
            if (callbackFailure_.Code() != 0) return false;
            return true;
        }, OwnedBoundaryCompletion{}, []() noexcept -> bool { return false; });
    }

    int32_t Decode(const webrtc::EncodedImage& /* input_image */, int64_t /* render_time_ms */) override
    {
        return RunOwnedBoundary(callbackFailure_, "capability-only-video-decoder-Decode", [&]() -> int32_t {
            if (callbackFailure_.Code() != 0) return -1;
            return WEBRTC_VIDEO_CODEC_OK;
        }, OwnedBoundaryCompletion{}, []() noexcept -> int32_t { return -1; });
    }

    int32_t RegisterDecodeCompleteCallback(webrtc::DecodedImageCallback* /* callback */) override
    {
        return RunOwnedBoundary(callbackFailure_, "capability-only-video-decoder-RegisterDecodeCompleteCallback", [&]() -> int32_t {
            if (callbackFailure_.Code() != 0) return -1;
            return WEBRTC_VIDEO_CODEC_OK;
        }, OwnedBoundaryCompletion{}, []() noexcept -> int32_t { return -1; });
    }

    int32_t Release() override
    {
        return RunOwnedBoundary(callbackFailure_, "capability-only-video-decoder-Release", [&]() -> int32_t {
            return WEBRTC_VIDEO_CODEC_OK;
        }, OwnedBoundaryCompletion{}, []() noexcept -> int32_t { return -1; });
    }

    DecoderInfo GetDecoderInfo() const override
    {
        return RunOwnedBoundary(callbackFailure_, "capability-only-video-decoder-GetDecoderInfo", [&]() -> DecoderInfo {
            if (callbackFailure_.Code() != 0) return {};
            DecoderInfo info;
            info.implementation_name = "CapabilityOnlyH264Decoder";
            info.is_hardware_accelerated = false;
            return info;
        }, OwnedBoundaryCompletion{}, []() noexcept -> DecoderInfo { return {}; });
    }
private:
    mutable RetainedOwnerFailure callbackFailure_;
};

class CapabilityOnlyVideoDecoderFactory : public webrtc::VideoDecoderFactory
{
public:
    std::vector<webrtc::SdpVideoFormat> GetSupportedFormats() const override
    {
        return RunOwnedBoundary(callbackFailure_, "capability-only-video-decoder-factory-GetSupportedFormats", [&]() -> std::vector<webrtc::SdpVideoFormat> {
            if (callbackFailure_.Code() != 0) return {};
            return BuildAdvertisedH264Formats();
        }, OwnedBoundaryCompletion{}, []() noexcept -> std::vector<webrtc::SdpVideoFormat> { return {}; });
    }

    CodecSupport QueryCodecSupport(
        const webrtc::SdpVideoFormat& format,
        bool /* reference_scaling */) const override
    {
        return RunOwnedBoundary(callbackFailure_, "capability-only-video-decoder-factory-QueryCodecSupport", [&]() -> CodecSupport {
            if (callbackFailure_.Code() != 0) return {};
            CodecSupport support;
            support.is_supported = (format.name == "H264");
            support.is_power_efficient = false;
            return support;
        }, OwnedBoundaryCompletion{}, []() noexcept -> CodecSupport { return {}; });
    }

    std::unique_ptr<webrtc::VideoDecoder> Create(
        const webrtc::Environment& /* env */,
        const webrtc::SdpVideoFormat& format) override
    {
        return RunOwnedBoundary(callbackFailure_, "capability-only-video-decoder-factory-Create", [&]() -> std::unique_ptr<webrtc::VideoDecoder> {
            if (callbackFailure_.Code() != 0) return {};
            if (format.name != "H264") {
                return nullptr;
            }
            return std::make_unique<CapabilityOnlyVideoDecoder>();
        }, OwnedBoundaryCompletion{}, []() noexcept -> std::unique_ptr<webrtc::VideoDecoder> { return {}; });
    }
private:
    mutable RetainedOwnerFailure callbackFailure_;
};

} // namespace

WebRtcRuntimeOwner::WebRtcRuntimeOwner(LogCallback log, ErrorCallback error)
    : log_(std::move(log)), error_(std::move(error))
{
}

WebRtcRuntimeOwner::~WebRtcRuntimeOwner()
{
    ReleasePeerConnectionOptions();
    ReleaseFactory();
    Shutdown();
}

bool WebRtcRuntimeOwner::Initialize()
{
    try {
        Log("info", "Initializing libmediasoupclient...");
        CompleteStage(InitStage::MediasoupEntry);

        mediasoupclient::Initialize();
        mediasoupInitDone_ = true;
        CompleteStage(InitStage::Mediasoup);

        webrtc::InitializeSSL();
        sslInitDone_ = true;
        CompleteStage(InitStage::Ssl);

        CompleteStage(InitStage::Global);

        Log("debug", "Creating WebRTC threads...");
        networkThread_ = webrtc::Thread::CreateWithSocketServer();
        workerThread_ = webrtc::Thread::Create();
        signalingThread_ = webrtc::Thread::Create();
        if (!networkThread_ || !workerThread_ || !signalingThread_) {
            EmitError("INIT_FAILED", "Failed to create WebRTC runtime threads");
            return false;
        }

        networkThread_->SetName("network_thread", nullptr);
        networkThread_->Start();
        workerThread_->SetName("worker_thread", nullptr);
        workerThread_->Start();
        signalingThread_->SetName("signaling_thread", nullptr);
        signalingThread_->Start();

        CompleteStage(InitStage::Threads);
        return true;
    } catch (const std::exception& e) {
        EmitError("INIT_FAILED", std::string("Runtime initialization failed: ") + e.what());
        return false;
    }
}

bool WebRtcRuntimeOwner::CreatePeerConnectionFactory(
    webrtc::scoped_refptr<CustomAudioDeviceModule> audioDeviceModule,
    std::unique_ptr<webrtc::VideoEncoderFactory> encoderFactory)
{
    try {
        Log("debug", "Creating PeerConnectionFactory...");

        const std::string fieldTrialString = kDefaultSenderFieldTrials;
        auto fieldTrials = std::make_unique<webrtc::FieldTrials>(fieldTrialString);

        peerConnectionFactory_ = webrtc::CreatePeerConnectionFactory(
            networkThread_.get(),
            workerThread_.get(),
            signalingThread_.get(),
            std::move(audioDeviceModule),
            webrtc::CreateBuiltinAudioEncoderFactory(),
            webrtc::CreateBuiltinAudioDecoderFactory(),
            std::move(encoderFactory),
            std::make_unique<CapabilityOnlyVideoDecoderFactory>(),
            nullptr,
            nullptr,
            nullptr,
            std::move(fieldTrials));

        if (!peerConnectionFactory_) {
            EmitError("INIT_FAILED", "Failed to create PeerConnectionFactory");
            return false;
        }

        Log("debug", "Creating PeerConnection::Options...");
        pcOptions_ = std::make_unique<mediasoupclient::PeerConnection::Options>();
        pcOptions_->factory = peerConnectionFactory_.get();
        CompleteStage(InitStage::Factory);
        return true;
    } catch (const std::exception& e) {
        EmitError("INIT_FAILED", std::string("PeerConnectionFactory creation failed: ") + e.what());
        return false;
    }
}

void WebRtcRuntimeOwner::CompleteStage(InitStage stage)
{
    initStageCompleted_.store(static_cast<int>(stage));
}

void WebRtcRuntimeOwner::AppendDiagnostics(json& stats) const
{
    stats["init"] = {
        {"completedStage", GetInitStageName(InitStageFromRaw(initStageCompleted_.load()))},
        {"mediasoupInitialized", mediasoupInitDone_},
        {"sslInitialized", sslInitDone_}
    };
}

bool WebRtcRuntimeOwner::HasResources() const
{
    return mediasoupInitDone_ || sslInitDone_ || networkThread_ || workerThread_ ||
        signalingThread_ || peerConnectionFactory_ || pcOptions_;
}

void WebRtcRuntimeOwner::ReleasePeerConnectionOptions()
{
    pcOptions_.reset();
}

void WebRtcRuntimeOwner::ReleaseFactory()
{
    peerConnectionFactory_ = nullptr;
}

void WebRtcRuntimeOwner::Shutdown()
{
    if (signalingThread_) {
        signalingThread_->Stop();
        signalingThread_.reset();
    }
    if (workerThread_) {
        workerThread_->Stop();
        workerThread_.reset();
    }
    if (networkThread_) {
        networkThread_->Stop();
        networkThread_.reset();
    }

    if (sslInitDone_) {
        webrtc::CleanupSSL();
        sslInitDone_ = false;
    }

    if (mediasoupInitDone_) {
        try {
            mediasoupclient::Cleanup();
        } catch (const std::exception& e) {
            Log("warn", std::string("Error in mediasoupclient::Cleanup: ") + e.what());
        }
        mediasoupInitDone_ = false;
    }

    initStageCompleted_.store(static_cast<int>(InitStage::None));
}

const char* WebRtcRuntimeOwner::GetInitStageName(InitStage stage)
{
    switch (stage) {
        case InitStage::MediasoupEntry: return "mediasoup-entry";
        case InitStage::Mediasoup: return "mediasoup";
        case InitStage::Ssl: return "ssl";
        case InitStage::Global: return "global";
        case InitStage::Threads: return "threads";
        case InitStage::Adm: return "adm";
        case InitStage::Factory: return "factory";
        case InitStage::TrackSource: return "track-source";
        case InitStage::VideoTrack: return "video-track";
        case InitStage::None:
        default: return "none";
    }
}

WebRtcRuntimeOwner::InitStage WebRtcRuntimeOwner::InitStageFromRaw(int raw)
{
    if (raw < static_cast<int>(InitStage::None) || raw > static_cast<int>(InitStage::VideoTrack)) {
        return InitStage::None;
    }
    return static_cast<InitStage>(raw);
}

void WebRtcRuntimeOwner::Log(const std::string& level, const std::string& message) const
{
    if (log_) {
        log_(level, message);
    }
}

void WebRtcRuntimeOwner::EmitError(const std::string& code, const std::string& message) const
{
    if (error_) {
        error_(code, message);
    }
}

} // namespace nativesender

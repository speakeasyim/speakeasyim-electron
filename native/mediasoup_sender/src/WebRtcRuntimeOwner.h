#pragma once

#include "CustomAudioDeviceModule.h"

#include <mediasoupclient.hpp>

#include <api/peer_connection_interface.h>
#include <api/video_codecs/video_encoder_factory.h>
#include <rtc_base/thread.h>

#include <nlohmann/json.hpp>

#include <atomic>
#include <functional>
#include <memory>
#include <string>

namespace nativesender {

class WebRtcRuntimeOwner {
public:
    using json = nlohmann::json;
    using LogCallback = std::function<void(const std::string&, const std::string&)>;
    using ErrorCallback = std::function<void(const std::string&, const std::string&)>;

    enum class InitStage : int {
        None = 0,
        MediasoupEntry,
        Mediasoup,
        Ssl,
        Global,
        Threads,
        Adm,
        Factory,
        TrackSource,
        VideoTrack
    };

    WebRtcRuntimeOwner(LogCallback log, ErrorCallback error);
    ~WebRtcRuntimeOwner();

    WebRtcRuntimeOwner(const WebRtcRuntimeOwner&) = delete;
    WebRtcRuntimeOwner& operator=(const WebRtcRuntimeOwner&) = delete;

    bool Initialize();
    bool CreatePeerConnectionFactory(
        webrtc::scoped_refptr<CustomAudioDeviceModule> audioDeviceModule,
        std::unique_ptr<webrtc::VideoEncoderFactory> encoderFactory);
    void CompleteStage(InitStage stage);

    webrtc::PeerConnectionFactoryInterface* Factory() const { return peerConnectionFactory_.get(); }
    mediasoupclient::PeerConnection::Options* PeerConnectionOptions() const { return pcOptions_.get(); }
    webrtc::Thread* WorkerThread() const { return workerThread_.get(); }
    webrtc::Thread* SignalingThread() const { return signalingThread_.get(); }

    void AppendDiagnostics(json& stats) const;
    bool HasResources() const;
    void ReleasePeerConnectionOptions();
    void ReleaseFactory();
    void Shutdown();

private:
    static const char* GetInitStageName(InitStage stage);
    static InitStage InitStageFromRaw(int raw);

    void Log(const std::string& level, const std::string& message) const;
    void EmitError(const std::string& code, const std::string& message) const;

    LogCallback log_;
    ErrorCallback error_;
    bool mediasoupInitDone_{false};
    bool sslInitDone_{false};
    std::atomic<int> initStageCompleted_{0};
    std::unique_ptr<webrtc::Thread> networkThread_;
    std::unique_ptr<webrtc::Thread> workerThread_;
    std::unique_ptr<webrtc::Thread> signalingThread_;
    webrtc::scoped_refptr<webrtc::PeerConnectionFactoryInterface> peerConnectionFactory_;
    std::unique_ptr<mediasoupclient::PeerConnection::Options> pcOptions_;
};

} // namespace nativesender

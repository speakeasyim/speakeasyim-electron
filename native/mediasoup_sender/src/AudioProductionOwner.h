#pragma once

#include "CustomAudioDeviceModule.h"
#include "MediaFrameEncryptor.h"
#include "ProducerListener.h"
#include "../../shared_abi/OwnedBoundary.h"

#include <mediasoupclient.hpp>

#include <api/peer_connection_interface.h>
#include <api/media_stream_interface.h>

#include <nlohmann/json.hpp>

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <optional>

namespace nativesender {

class AudioProductionOwner {
public:
    using json = nlohmann::json;
    using LogCallback = std::function<void(const std::string&, const std::string&)>;
    using ErrorCallback = std::function<void(const std::string&, const std::string&)>;
    using AudioEventCallback = std::function<void(const std::string&, int64_t)>;
    using ProducerReadyCallback = std::function<bool(const std::string&)>;
    using ClosingCallback = std::function<bool()>;

    AudioProductionOwner(
        LogCallback log,
        ErrorCallback error,
        AudioEventCallback audioEvent,
        ProducerReadyCallback producerReady,
        ClosingCallback closing);
    ~AudioProductionOwner();

    AudioProductionOwner(const AudioProductionOwner&) = delete;
    AudioProductionOwner& operator=(const AudioProductionOwner&) = delete;

    bool InitializeDeviceModule();
    webrtc::scoped_refptr<CustomAudioDeviceModule> DeviceModule() const;

    bool ProduceAudio(
        webrtc::PeerConnectionFactoryInterface* factory,
        mediasoupclient::SendTransport* transport,
        const std::string& appDataJson,
        const std::string& mediaEncryptionContextJson);
    bool InstallMediaEncryptionKey(const MediaEncryptionKey& key);
    bool OpenReadyOutput();
    bool SetOutputPaused(bool paused);
    void FeedAudioFrame(
        const int16_t* samples,
        size_t sampleCount,
        int64_t timestampUs,
        int channels,
        int sampleRate,
        bool paused);

    bool IsProducing() const { return producing_.load(); }
    void SetProducerId(const std::string& producerId);
    void AppendDiagnostics(json& stats) const;
    bool HasResources() const;

    void JoinProduceThread();
    void StopRecording();
    void CloseProducer();
    void ResetListener();
    void ReleaseTrack();
    void TerminateDeviceModule();
    void ResetSession();
    void Shutdown();

private:
    void EmitAudioEvent(const std::string& name) const;
    void Log(const std::string& level, const std::string& message) const;
    void EmitError(const std::string& code, const std::string& message) const;

    LogCallback log_;
    ErrorCallback error_;
    AudioEventCallback audioEvent_;
    ProducerReadyCallback producerReady_;
    ClosingCallback closing_;
    mutable std::mutex mutex_;
    std::mutex outputOperationMutex_;
    bool outputOpen_{false};
    bool outputPaused_{false};
    std::optional<MediaEncryptionKey> mediaKey_;
    webrtc::scoped_refptr<webrtc::RtpSenderInterface> audioRtpSender_;
    webrtc::scoped_refptr<CustomAudioDeviceModule> audioDeviceModule_;
    mediasoupclient::Producer* audioProducer_{nullptr};
    std::unique_ptr<ProducerListener> audioProducerListener_;
    std::string audioProducerId_;
    webrtc::scoped_refptr<webrtc::AudioTrackInterface> audioTrack_;
    webrtc::scoped_refptr<MediaFrameEncryptor> audioFrameEncryptor_;
    RetainedOwnerFailure audioFailure_;
    RetainedOwnerFailure audioSettlementFailure_;
    std::thread audioProduceThread_;
    std::atomic<bool> audioProduceThreadRunning_{false};
    std::atomic<bool> producing_{false};
    std::atomic<uint64_t> audioFramesReceived_{0};
    std::atomic<uint64_t> audioFramesDelivered_{0};
    std::atomic<uint64_t> audioInputSamples_{0};
    std::atomic<uint64_t> audioNonZeroInputSamples_{0};
};

} // namespace nativesender

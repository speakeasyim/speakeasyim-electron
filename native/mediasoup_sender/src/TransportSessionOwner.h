#pragma once

#include "PassthroughEncoderFactory.h"
#include "TransportListener.h"

#include <mediasoupclient.hpp>

#include <api/peer_connection_interface.h>
#include <rtc_base/thread.h>

#include <nlohmann/json.hpp>

#include <atomic>
#include <chrono>
#include <cstddef>
#include <functional>
#include <memory>
#include <mutex>
#include <string>

namespace nativesender {

struct TransportSessionLimits {
    size_t routerRtpCapabilitiesJsonBytes;
    size_t transportOptionsJsonBytes;
    size_t dtlsParametersJsonBytes;
    size_t produceRtpParametersJsonBytes;
    size_t produceAppDataJsonBytes;
};

class TransportSessionOwner {
public:
    using json = nlohmann::json;
    using LogCallback = std::function<void(const std::string&, const std::string&)>;
    using ErrorCallback = std::function<void(const std::string&, const std::string&)>;
    using TransportConnectCallback = std::function<void(const std::string&, const std::string&)>;
    using ProduceCallback = std::function<void(const std::string&, const std::string&, const std::string&, const std::string&)>;
    using CanonicalizeVideoCallback = std::function<json(const json&)>;
    using TransportReadyCallback = std::function<void()>;
    using ProduceResolvedCallback = std::function<void(const std::string&, const std::string&)>;
    using ClosingCallback = std::function<bool()>;

    TransportSessionOwner(
        TransportSessionLimits limits,
        LogCallback log,
        ErrorCallback error,
        TransportConnectCallback transportConnect,
        ProduceCallback produce,
        CanonicalizeVideoCallback canonicalizeVideo,
        TransportReadyCallback transportReady,
        ProduceResolvedCallback produceResolved,
        ClosingCallback closing);
    ~TransportSessionOwner();

    TransportSessionOwner(const TransportSessionOwner&) = delete;
    TransportSessionOwner& operator=(const TransportSessionOwner&) = delete;

    bool LoadDevice(
        bool initialized,
        const std::string& routerRtpCapabilitiesJson,
        webrtc::PeerConnectionFactoryInterface* factory,
        webrtc::Thread* signalingThread,
        mediasoupclient::PeerConnection::Options* pcOptions,
        PassthroughEncoderFactory* passthroughEncoderFactory);
    bool CreateSendTransport(
        const std::string& transportOptionsJson,
        mediasoupclient::PeerConnection::Options* pcOptions);
    bool ResolveTransportConnect(const std::string& requestId);
    void RejectTransportConnect(const std::string& error, const std::string& requestId);
    void RefuseTransportConnect(const std::string& requestId);
    bool ResolveProduce(const std::string& kind, const std::string& producerId, const std::string& requestId);
    void RejectProduce(const std::string& kind, const std::string& error, const std::string& requestId);
    void RefuseProduce(const std::string& kind, const std::string& requestId);

    bool IsDeviceLoaded() const { return deviceLoaded_.load(); }
    mediasoupclient::SendTransport* Transport() const;
    void AppendDiagnostics(json& stats) const;
    bool HasResources() const;

    void RejectPending();
    void CloseTransport();
    void ResetListener();
    void ResetDevice();
    void ResetSession();
    void Shutdown();

private:
    void Log(const std::string& level, const std::string& message) const;
    void EmitError(const std::string& code, const std::string& message) const;

    TransportSessionLimits limits_;
    LogCallback log_;
    ErrorCallback error_;
    TransportConnectCallback transportConnect_;
    ProduceCallback produce_;
    CanonicalizeVideoCallback canonicalizeVideo_;
    TransportReadyCallback transportReady_;
    ProduceResolvedCallback produceResolved_;
    ClosingCallback closing_;
    mutable std::mutex mutex_;
    mutable std::mutex stateMutex_;
    std::unique_ptr<mediasoupclient::Device> device_;
    mediasoupclient::SendTransport* sendTransport_{nullptr};
    std::unique_ptr<TransportListener> transportListener_;
    std::string transportId_;
    std::string currentState_;
    std::string previousState_;
    uint64_t transitionCount_{0};
    uint64_t transientDisconnectCount_{0};
    uint64_t recoveredDisconnectCount_{0};
    uint64_t terminalErrorCount_{0};
    uint64_t unexpectedCloseCount_{0};
    int64_t lastStateChangedAtMs_{0};
    int64_t disconnectedAtMs_{0};
    int64_t lastDisconnectDurationMs_{0};
    std::chrono::steady_clock::time_point disconnectedSteadyAt_{};
    bool disconnectActive_{false};
    bool terminalErrorEmitted_{false};
    json loadedRouterRtpCapabilities_{json::object()};
    json selectedVideoCodec_{nullptr};
    std::atomic<bool> deviceLoaded_{false};
};

} // namespace nativesender

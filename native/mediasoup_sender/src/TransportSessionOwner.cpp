#include "../../shared_abi/OwnedBoundary.h"
#include "TransportSessionOwner.h"

#include "SenderJsonUtil.h"

#include <algorithm>
#include <chrono>
#include <iomanip>
#include <sstream>
#include <stdexcept>
#include <utility>

namespace nativesender {

namespace {

constexpr int64_t kNativeSignalingTimeoutMs = 10000;

int64_t SystemClockNowMs()
{
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}

json SerializeRtpCapabilities(const webrtc::RtpCapabilities& caps)
{
    json out;
    out["codecs"] = json::array();
    out["headerExtensions"] = json::array();

    for (const auto& codec : caps.codecs) {
        json codecJson = {
            {"mimeType", codec.mime_type()},
            {"name", codec.name},
            {"kind", codec.kind == webrtc::MediaType::AUDIO ? "audio" : "video"},
            {"parameters", codec.parameters},
            {"rtcpFeedback", json::array()}
        };
        if (codec.preferred_payload_type.has_value()) {
            codecJson["preferredPayloadType"] = codec.preferred_payload_type.value();
        }
        if (codec.clock_rate.has_value()) {
            codecJson["clockRate"] = codec.clock_rate.value();
        }
        if (codec.num_channels.has_value()) {
            codecJson["channels"] = codec.num_channels.value();
        }
        for (const auto& feedback : codec.rtcp_feedback) {
            json feedbackJson;
            feedbackJson["type"] = static_cast<int>(feedback.type);
            if (feedback.message_type.has_value()) {
                feedbackJson["messageType"] = static_cast<int>(feedback.message_type.value());
            }
            codecJson["rtcpFeedback"].push_back(std::move(feedbackJson));
        }
        out["codecs"].push_back(std::move(codecJson));
    }

    for (const auto& ext : caps.header_extensions) {
        json extJson;
        extJson["uri"] = ext.uri;
        if (ext.preferred_id.has_value()) {
            extJson["preferredId"] = ext.preferred_id.value();
        }
        extJson["preferredEncrypt"] = ext.preferred_encrypt;
        out["headerExtensions"].push_back(std::move(extJson));
    }
    return out;
}

std::string SelectNativeH264ProfileLevelId(const json& routerCaps)
{
    const auto codecsIt = routerCaps.find("codecs");
    if (codecsIt == routerCaps.end() || !codecsIt->is_array()) {
        return "42e01f";
    }

    for (const auto& codec : *codecsIt) {
        if (!codec.is_object() || ToLowerCopy(codec.value("mimeType", "")) != "video/h264") {
            continue;
        }
        const auto paramsIt = codec.find("parameters");
        if (paramsIt == codec.end() || !paramsIt->is_object()) {
            continue;
        }
        const auto profileLevelIt = paramsIt->find("profile-level-id");
        if (profileLevelIt == paramsIt->end() || !profileLevelIt->is_string()) {
            continue;
        }
        const std::string profileLevelId = ToLowerCopy(profileLevelIt->get<std::string>());
        if (profileLevelId.size() != 6 || profileLevelId.rfind("42e0", 0) != 0) {
            continue;
        }
        try {
            const int levelIdc = std::stoi(profileLevelId.substr(4), nullptr, 16);
            const int clampedLevelIdc = std::min(levelIdc, 0x34);
            std::ostringstream selected;
            selected << "42e0" << std::hex << std::nouppercase << std::setw(2)
                     << std::setfill('0') << clampedLevelIdc;
            return selected.str();
        } catch (...) {
            continue;
        }
    }
    return "42e01f";
}

json SelectPreferredVideoCodecFromRouterCaps(const json& routerCaps)
{
    const auto codecsIt = routerCaps.find("codecs");
    if (codecsIt == routerCaps.end() || !codecsIt->is_array()) {
        return nullptr;
    }

    for (const auto& codec : *codecsIt) {
        if (!codec.is_object() || ToLowerCopy(codec.value("mimeType", "")) != "video/h264") {
            continue;
        }
        const auto paramsIt = codec.find("parameters");
        if (paramsIt != codec.end() && paramsIt->is_object()) {
            const auto packetizationIt = paramsIt->find("packetization-mode");
            if (packetizationIt != paramsIt->end() &&
                ((packetizationIt->is_string() && packetizationIt->get<std::string>() == "1") ||
                 (packetizationIt->is_number_integer() && packetizationIt->get<int>() == 1))) {
                return codec;
            }
        }
        return codec;
    }
    return nullptr;
}

} // namespace

TransportSessionOwner::TransportSessionOwner(
    TransportSessionLimits limits,
    LogCallback log,
    ErrorCallback error,
    TransportConnectCallback transportConnect,
    ProduceCallback produce,
    CanonicalizeVideoCallback canonicalizeVideo,
    TransportReadyCallback transportReady,
    ProduceResolvedCallback produceResolved,
    ClosingCallback closing)
    : limits_(limits),
      log_(std::move(log)),
      error_(std::move(error)),
      transportConnect_(std::move(transportConnect)),
      produce_(std::move(produce)),
      canonicalizeVideo_(std::move(canonicalizeVideo)),
      transportReady_(std::move(transportReady)),
      produceResolved_(std::move(produceResolved)),
      closing_(std::move(closing))
{
}

TransportSessionOwner::~TransportSessionOwner()
{
    Shutdown();
}

bool TransportSessionOwner::LoadDevice(
    bool initialized,
    const std::string& routerRtpCapabilitiesJson,
    webrtc::PeerConnectionFactoryInterface* factory,
    webrtc::Thread* signalingThread,
    mediasoupclient::PeerConnection::Options* pcOptions,
    PassthroughEncoderFactory* passthroughEncoderFactory)
{
    std::lock_guard<std::mutex> lock(mutex_);
    if (!initialized) {
        EmitError("NOT_INITIALIZED", "Cannot load device before initialization");
        return false;
    }
    if (deviceLoaded_) {
        Log("debug", "Device already loaded");
        return true;
    }

    try {
        ValidateJsonPayloadSize(
            "router RTP capabilities JSON",
            routerRtpCapabilitiesJson,
            limits_.routerRtpCapabilitiesJsonBytes);
        Log("info", "Loading device with router capabilities...");

        json routerCaps = json::parse(routerRtpCapabilitiesJson);
        if (passthroughEncoderFactory) {
            const std::string selectedProfileLevelId = SelectNativeH264ProfileLevelId(routerCaps);
            passthroughEncoderFactory->SetPreferredH264ProfileLevelId(selectedProfileLevelId);
            Log("info", "Configured local H264 profile-level-id: " + selectedProfileLevelId);
        }

        json selectedNativeVideoCodec = nullptr;
        try {
            json senderVideoCaps;
            json receiverVideoCaps;
            if (!factory || !signalingThread) {
                throw std::runtime_error("WebRTC runtime is unavailable");
            }
            RetainedOwnerFailure capabilityFailure;
            signalingThread->BlockingCall([&]() noexcept {
                RunOwnedBoundary(capabilityFailure, "transport-capability-task", [&] {
                senderVideoCaps = SerializeRtpCapabilities(
                    factory->GetRtpSenderCapabilities(webrtc::MediaType::VIDEO));
                receiverVideoCaps = SerializeRtpCapabilities(
                    factory->GetRtpReceiverCapabilities(webrtc::MediaType::VIDEO));
                }, OwnedBoundaryCompletion{});
            });
            if (capabilityFailure.Code() != 0) std::rethrow_exception(capabilityFailure.Cause());
            Log("info", "PeerConnectionFactory sender video capabilities: " + senderVideoCaps.dump());
            Log("info", "PeerConnectionFactory receiver video capabilities: " + receiverVideoCaps.dump());
        } catch (const std::exception& e) {
            Log("warn", std::string("Failed to inspect PeerConnectionFactory video capabilities: ") + e.what());
        }

        try {
            const json nativeCaps = mediasoupclient::Handler::GetNativeRtpCapabilities(pcOptions);
            selectedNativeVideoCodec = SelectPreferredVideoCodecFromRouterCaps(nativeCaps);
            if (nativeCaps.contains("codecs") && nativeCaps["codecs"].is_array()) {
                json nativeVideoCodecs = json::array();
                for (const auto& codec : nativeCaps["codecs"]) {
                    if (codec.is_object() &&
                        ToLowerCopy(codec.value("mimeType", "")).rfind("video/", 0) == 0) {
                        nativeVideoCodecs.push_back(codec);
                    }
                }
                Log("info", "Native sender video RTP capabilities: " + nativeVideoCodecs.dump());
            } else {
                Log("warn", "Native sender RTP capabilities missing codecs array");
            }
        } catch (const std::exception& e) {
            Log("warn", std::string("Failed to query native RTP capabilities: ") + e.what());
        }

        const json selectedVideoCodec = SelectPreferredVideoCodecFromRouterCaps(routerCaps);
        device_ = std::make_unique<mediasoupclient::Device>();
        device_->Load(routerCaps);
        if (!device_->CanProduce("video")) {
            EmitError(
                "DEVICE_CANNOT_PRODUCE",
                "Device cannot produce video with router capabilities");
            device_.reset();
            return false;
        }

        loadedRouterRtpCapabilities_ = routerCaps;
        selectedVideoCodec_ = !selectedNativeVideoCodec.is_null()
            ? selectedNativeVideoCodec
            : selectedVideoCodec;
        if (!selectedVideoCodec_.is_null()) {
            Log(
                "info",
                std::string("Selected explicit ") +
                    (!selectedNativeVideoCodec.is_null() ? "local" : "router") +
                    " video codec for produce: " + selectedVideoCodec_.dump());
        } else {
            Log(
                "warn",
                "No explicit H264 video codec found in router RTP capabilities; "
                "falling back to libmediasoupclient auto-selection");
        }

        deviceLoaded_ = true;
        Log("info", "Device loaded successfully - can produce video: true");
        return true;
    } catch (const json::exception& e) {
        EmitError("JSON_PARSE_ERROR", std::string("Failed to parse router caps: ") + e.what());
        return false;
    } catch (const std::exception& e) {
        EmitError("DEVICE_LOAD_FAILED", std::string("Failed to load device: ") + e.what());
        return false;
    }
}

bool TransportSessionOwner::CreateSendTransport(
    const std::string& transportOptionsJson,
    mediasoupclient::PeerConnection::Options* pcOptions)
{
    std::lock_guard<std::mutex> lock(mutex_);
    if (!deviceLoaded_) {
        EmitError("DEVICE_NOT_LOADED", "Device not loaded");
        return false;
    }
    if (sendTransport_) {
        Log("warn", "Send transport already exists");
        return true;
    }

    try {
        ValidateJsonPayloadSize(
            "transport options JSON",
            transportOptionsJson,
            limits_.transportOptionsJsonBytes);
        Log("info", "Creating send transport...");
        const json options = json::parse(transportOptionsJson);
        {
            std::lock_guard<std::mutex> stateLock(stateMutex_);
            transportId_ = options.value("id", "");
        }
        transportListener_ = std::make_unique<TransportListener>(
            std::chrono::milliseconds(kNativeSignalingTimeoutMs));

        transportListener_->SetOnConnectCallback([this](const json& dtlsParameters, const std::string& requestId) {
            Log("debug", "OnConnect callback triggered");
            if (transportConnect_) {
                transportConnect_(DumpJsonWithLimit(
                    dtlsParameters,
                    "DTLS parameters JSON",
                    limits_.dtlsParametersJsonBytes), requestId);
            }
        });

        transportListener_->SetOnProduceCallback([this](
            const std::string& kind,
            const json& rtpParameters,
            const json& appData, const std::string& requestId) {
            Log("debug", "OnProduce callback triggered for kind: " + kind);
            if (!produce_) {
                return;
            }
            if (kind != "video" && kind != "audio") {
                throw std::runtime_error("Unsupported produce kind: " + kind);
            }
            const json canonicalRtpParameters = kind == "video"
                ? canonicalizeVideo_(rtpParameters)
                : rtpParameters;
            produce_(
                kind,
                DumpJsonWithLimit(
                    canonicalRtpParameters,
                    "produce RTP parameters JSON",
                    limits_.produceRtpParametersJsonBytes),
                DumpJsonWithLimit(
                    appData,
                    "produce appData JSON",
                    limits_.produceAppDataJsonBytes), requestId);
        });

        transportListener_->SetOnConnectionStateCallback([this](const std::string& state) {
            const bool closing = closing_();
            const auto steadyNow = std::chrono::steady_clock::now();
            const int64_t systemNowMs = SystemClockNowMs();
            bool notifyReady = false;
            std::string terminalCode;
            std::string terminalMessage;
            std::string stateLog;
            std::string stateLogLevel = "info";
            {
                std::lock_guard<std::mutex> stateLock(stateMutex_);
                if (state != currentState_) {
                    previousState_ = currentState_;
                    currentState_ = state;
                    transitionCount_ += 1;
                    lastStateChangedAtMs_ = systemNowMs;
                }

                if (state == "disconnected") {
                    if (!disconnectActive_) {
                        disconnectActive_ = true;
                        disconnectedAtMs_ = systemNowMs;
                        disconnectedSteadyAt_ = steadyNow;
                        transientDisconnectCount_ += 1;
                    }
                    std::ostringstream message;
                    message << "Transport transiently disconnected"
                            << " transportId=" << transportId_
                            << " transitions=" << transitionCount_
                            << " transientDisconnects=" << transientDisconnectCount_
                            << " recoveredDisconnects=" << recoveredDisconnectCount_;
                    stateLog = message.str();
                    stateLogLevel = closing ? "debug" : "info";
                } else if (state == "connected" || state == "completed") {
                    if (disconnectActive_) {
                        lastDisconnectDurationMs_ = std::chrono::duration_cast<std::chrono::milliseconds>(
                            steadyNow - disconnectedSteadyAt_).count();
                        disconnectActive_ = false;
                        disconnectedAtMs_ = 0;
                        recoveredDisconnectCount_ += 1;
                    }
                    notifyReady = true;
                    stateLog = state == "connected"
                        ? "Transport connected - ready to send frames"
                        : "Transport completed - ready to send frames";
                } else if (state == "failed" || state == "closed") {
                    if (disconnectActive_) {
                        lastDisconnectDurationMs_ = std::chrono::duration_cast<std::chrono::milliseconds>(
                            steadyNow - disconnectedSteadyAt_).count();
                        disconnectActive_ = false;
                        disconnectedAtMs_ = 0;
                    }
                    if (closing) {
                        stateLog = "Transport entered " + state + " during expected close";
                        stateLogLevel = "debug";
                    } else if (!terminalErrorEmitted_) {
                        terminalErrorEmitted_ = true;
                        terminalErrorCount_ += 1;
                        if (state == "closed") {
                            unexpectedCloseCount_ += 1;
                        }
                        terminalCode = state == "failed" ? "TRANSPORT_FAILED" : "TRANSPORT_CLOSED";
                        std::ostringstream message;
                        message << "Native sender transport terminal state"
                                << " transportId=" << transportId_
                                << " currentState=" << currentState_
                                << " previousState=" << previousState_
                                << " transitions=" << transitionCount_
                                << " disconnectDurationMs=" << lastDisconnectDurationMs_
                                << " transientDisconnects=" << transientDisconnectCount_
                                << " recoveredDisconnects=" << recoveredDisconnectCount_
                                << " closing=false";
                        terminalMessage = message.str();
                    }
                } else {
                    stateLog = "Transport connection state: " + state;
                }
            }
            if (!stateLog.empty()) {
                Log(stateLogLevel, stateLog);
            }
            if (notifyReady) {
                transportReady_();
            }
            if (!terminalCode.empty()) {
                EmitError(terminalCode, terminalMessage);
            }
        });

        sendTransport_ = device_->CreateSendTransport(
            transportListener_.get(),
            options["id"].get<std::string>(),
            options["iceParameters"],
            options["iceCandidates"],
            options["dtlsParameters"],
            pcOptions,
            json::object());
        if (!sendTransport_) {
            EmitError("TRANSPORT_CREATE_FAILED", "CreateSendTransport returned null");
            return false;
        }
        Log("info", "Send transport created successfully: " + options["id"].get<std::string>());
        return true;
    } catch (const json::exception& e) {
        EmitError("JSON_PARSE_ERROR", std::string("Failed to parse transport options: ") + e.what());
        return false;
    } catch (const std::exception& e) {
        EmitError("TRANSPORT_CREATE_FAILED", std::string("Failed to create transport: ") + e.what());
        return false;
    }
}

bool TransportSessionOwner::ResolveTransportConnect(const std::string& requestId) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (!transportListener_ || !transportListener_->ResolveConnect(requestId)) return false;
    transportReady_();
    return true;
}

void TransportSessionOwner::RejectTransportConnect(const std::string& error, const std::string& requestId) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (transportListener_) transportListener_->RejectConnect(error, requestId);
}

void TransportSessionOwner::RefuseTransportConnect(const std::string& requestId) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (transportListener_) transportListener_->RefuseConnect(requestId);
}

bool TransportSessionOwner::ResolveProduce(const std::string& kind, const std::string& producerId, const std::string& requestId) {
    std::lock_guard<std::mutex> lock(mutex_);
    return transportListener_ && transportListener_->ResolveProduce(kind, producerId, requestId, [&] { produceResolved_(kind, producerId); });
}

void TransportSessionOwner::RejectProduce(const std::string& kind, const std::string& error, const std::string& requestId) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (transportListener_) transportListener_->RejectProduce(kind, error, requestId);
}

void TransportSessionOwner::RefuseProduce(const std::string& kind, const std::string& requestId) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (transportListener_) transportListener_->RefuseProduce(kind, requestId);
}

mediasoupclient::SendTransport* TransportSessionOwner::Transport() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return sendTransport_;
}

void TransportSessionOwner::AppendDiagnostics(json& stats) const
{
    stats["deviceLoaded"] = deviceLoaded_.load();
    const bool closing = closing_();
    std::lock_guard<std::mutex> stateLock(stateMutex_);
    const auto activeDisconnectDurationMs = disconnectActive_
        ? std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - disconnectedSteadyAt_).count()
        : 0;
    stats["transport"] = {
        {"id", transportId_.empty() ? json(nullptr) : json(transportId_)},
        {"currentState", currentState_.empty() ? json(nullptr) : json(currentState_)},
        {"previousState", previousState_.empty() ? json(nullptr) : json(previousState_)},
        {"transitionCount", transitionCount_},
        {"transientDisconnectCount", transientDisconnectCount_},
        {"recoveredDisconnectCount", recoveredDisconnectCount_},
        {"terminalErrorCount", terminalErrorCount_},
        {"unexpectedCloseCount", unexpectedCloseCount_},
        {"lastStateChangedAtMs", lastStateChangedAtMs_ > 0 ? json(lastStateChangedAtMs_) : json(nullptr)},
        {"disconnectedAtMs", disconnectedAtMs_ > 0 ? json(disconnectedAtMs_) : json(nullptr)},
        {"activeDisconnectDurationMs", disconnectActive_ ? json(activeDisconnectDurationMs) : json(nullptr)},
        {"lastDisconnectDurationMs", lastDisconnectDurationMs_ > 0 ? json(lastDisconnectDurationMs_) : json(nullptr)},
        {"disconnectActive", disconnectActive_},
        {"closing", closing}
    };
}

bool TransportSessionOwner::HasResources() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return device_ || sendTransport_ || transportListener_;
}

void TransportSessionOwner::RejectPending()
{
    std::lock_guard<std::mutex> lock(mutex_);
    if (transportListener_) {
        transportListener_->CancelPendingRequests();
    }
}

void TransportSessionOwner::CloseTransport()
{
    std::lock_guard<std::mutex> lock(mutex_);
    if (sendTransport_) {
        Log("debug", "Closing send transport...");
        try {
            sendTransport_->Close();
        } catch (const std::exception& e) {
            Log("warn", std::string("Error closing transport: ") + e.what());
        }
        sendTransport_ = nullptr;
    }
}

void TransportSessionOwner::ResetListener()
{
    std::lock_guard<std::mutex> lock(mutex_);
    transportListener_.reset();
}

void TransportSessionOwner::ResetDevice()
{
    std::lock_guard<std::mutex> lock(mutex_);
    deviceLoaded_ = false;
    device_.reset();
    loadedRouterRtpCapabilities_ = json::object();
    selectedVideoCodec_ = nullptr;
}

void TransportSessionOwner::ResetSession()
{
    std::lock_guard<std::mutex> stateLock(stateMutex_);
    transportId_.clear();
    currentState_.clear();
    previousState_.clear();
    transitionCount_ = 0;
    transientDisconnectCount_ = 0;
    recoveredDisconnectCount_ = 0;
    terminalErrorCount_ = 0;
    unexpectedCloseCount_ = 0;
    lastStateChangedAtMs_ = 0;
    disconnectedAtMs_ = 0;
    lastDisconnectDurationMs_ = 0;
    disconnectedSteadyAt_ = {};
    disconnectActive_ = false;
    terminalErrorEmitted_ = false;
}

void TransportSessionOwner::Shutdown()
{
    RejectPending();
    CloseTransport();
    ResetListener();
    ResetDevice();
    ResetSession();
}

void TransportSessionOwner::Log(const std::string& level, const std::string& message) const
{
    if (log_) {
        log_(level, message);
    }
}

void TransportSessionOwner::EmitError(const std::string& code, const std::string& message) const
{
    if (error_) {
        error_(code, message);
    }
}

} // namespace nativesender

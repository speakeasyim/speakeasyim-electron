#include "../../shared_abi/OwnedBoundary.h"
#include "../../shared_abi/OwnedNapiPromise.h"
/**
 * mediasoup_sender.cpp
 *
 * N-API bindings for the native MediaSoup screen share sender.
 *
 * Exposes the following methods to JavaScript:
 * - initialize() - Initialize the native sender
 * - registerCallback(fn) - Register callback for native events
 * - loadDevice(routerCapsJson) - Load device with router capabilities
 * - createSendTransport(optionsJson) - Create send transport
 * - resolveTransportConnect() / rejectTransportConnect(error) - Resolve DTLS connect result
 * - resolveProduce(kind, id) / rejectProduce(kind, error) - Resolve produce result
 * - produceVideo(appDataJson) - Start producing video
 * - feedEncodedFrame(frame) - Feed one EncodedVideoFrameDTO object
 * - requestKeyframe() - Request IDR
 * - pause() - Pause producer
 * - resume() - Resume producer
 * - collectStats(cursor?) - Collect statistics JSON off the JS thread
 * - isProducing() - Check if producing
 * - isDeviceLoaded() - Check if device is loaded
 * - close() - Close everything
 */

#include <napi.h>
#include "NativeSenderFacade.h"
#include "speakeasy_native_sink_abi.h"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_map>
#include <vector>

namespace {

// Threading model:
// All NAPI entry points (Initialize, Close, FeedEncodedFrame, FeedAudioFrame,
// RegisterCallback, etc.) run on the Node.js main thread, so reads of g_facade
// from those functions are inherently serialized and do not need locking.
// g_mutex protects g_facade and g_tsfn against concurrent access from native
// background threads versus the main thread. There are two such categories:
// CallJsCallback invoked by libmediasoupclient worker threads, and the native
// sink feed functions (SinkFeedVideo/SinkFeedAudio) invoked by capture-addon
// encoder/WASAPI threads. The sink fns take a shared_ptr snapshot under
// g_mutex so an in-flight feed keeps the facade alive across a concurrent
// Close() — that is why g_facade is a shared_ptr, not a unique_ptr.
std::mutex g_mutex;
RetainedOwnerFailure jsCallbackFailure;
RetainedOwnerFailure sinkCallbackFailure;

// Global singleton facade instance
std::shared_ptr<nativesender::NativeSenderFacade> g_facade;

// Thread-safe function for calling JS callbacks from native threads
Napi::ThreadSafeFunction g_tsfn;

constexpr size_t kMaxCallbackQueueSize = 0;
constexpr size_t kMaxCallbackLogArgBytes = 4096;
constexpr int kMaxEncodedVideoFrameDtoBranchIndex = 8;
constexpr int kMaxEncodedVideoFrameDtoTemporalIndex = 4;

bool IsDroppableCallbackEvent(const std::string& eventType) {
    return eventType == "log" || eventType == "audioEvent";
}

std::string TruncateCallbackArg(const std::string& value, size_t maxBytes) {
    if (value.size() <= maxBytes) {
        return value;
    }

    std::string truncated = value.substr(0, maxBytes);
    truncated += "... [truncated]";
    return truncated;
}

/**
 * Helper to call JS callback from native thread
 * @param eventType Event type string (log, error, transportConnect, transportProduce)
 * @param args Additional string arguments
 */
bool CallJsCallback(const std::string& eventType, const std::vector<std::string>& args) {
    // Copy strings into shared_ptr for thread safety
    auto eventTypeCopy = std::make_shared<std::string>(eventType);
    auto argsCopy = std::make_shared<std::vector<std::string>>(args);
    if (eventType == "log") {
        for (auto& arg : *argsCopy) {
            arg = TruncateCallbackArg(arg, kMaxCallbackLogArgBytes);
        }
    }

    auto callback = [eventTypeCopy, argsCopy](Napi::Env env, Napi::Function jsCallback) noexcept {
        RunOwnedBoundary(jsCallbackFailure, "sender-js-callback", [&] {
            std::vector<napi_value> napiArgs;
            napiArgs.push_back(Napi::String::New(env, *eventTypeCopy));

            for (const auto& arg : *argsCopy) {
                napiArgs.push_back(Napi::String::New(env, arg));
            }

            jsCallback.Call(napiArgs);
        }, OwnedBoundaryCompletion{});
    };

    std::lock_guard<std::mutex> lock(g_mutex);
    if (!g_tsfn) {
        return false;
    }

    const napi_status status = g_tsfn.NonBlockingCall(callback);
    if (status != napi_ok && !IsDroppableCallbackEvent(eventType)) {
        fprintf(
            stderr,
            "[mediasoup_sender] Failed to enqueue callback '%s' (status=%d)\n",
            eventType.c_str(),
            static_cast<int>(status));
    }

    return status == napi_ok;
}

// ===== N-API Methods =====

/**
 * Initialize the native sender
 * @return boolean - true if successful
 */
Napi::Value Initialize(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    {
        std::lock_guard<std::mutex> lock(g_mutex);
        if (g_facade) {
            // Already initialized and still alive
            return Napi::Boolean::New(env, true);
        }
    }

    auto facade = std::make_unique<nativesender::NativeSenderFacade>();

    // Set up callbacks — these call CallJsCallback which acquires g_mutex internally
    facade->SetOnLog([](const std::string& level, const std::string& msg) noexcept {
        RunOwnedBoundary(jsCallbackFailure, "sender-facade-callback", [&] {
            CallJsCallback("log", {level, msg});
        }, OwnedBoundaryCompletion{});
    });

    facade->SetOnError([](const std::string& code, const std::string& msg) noexcept {
        RunOwnedBoundary(jsCallbackFailure, "sender-facade-callback", [&] {
            CallJsCallback("error", {code, msg});
        }, OwnedBoundaryCompletion{});
    });

    facade->SetOnTransportConnect([](const std::string& dtlsParamsJson, const std::string& requestId) noexcept {
        RunOwnedBoundary(jsCallbackFailure, "sender-facade-callback", [&] {
            CallJsCallback("transportConnect", {dtlsParamsJson, requestId});
        }, OwnedBoundaryCompletion{});
    });

    facade->SetOnProduce([](const std::string& kind,
                              const std::string& rtpParamsJson,
                              const std::string& appDataJson, const std::string& requestId) noexcept {
        RunOwnedBoundary(jsCallbackFailure, "sender-facade-callback", [&] {
            CallJsCallback("transportProduce", {kind, rtpParamsJson, appDataJson, requestId});
        }, OwnedBoundaryCompletion{});
    });

    facade->SetOnKeyframeRequest([]() noexcept {
        RunOwnedBoundary(jsCallbackFailure, "sender-facade-callback", [&] {
            CallJsCallback("keyframeRequest", {});
        }, OwnedBoundaryCompletion{});
    });

    facade->SetOnKeyframeObserved([](int64_t timestampUs, uint32_t width, uint32_t height) noexcept {
        RunOwnedBoundary(jsCallbackFailure, "sender-facade-callback", [&] {
            CallJsCallback("keyframeObserved", {
                std::to_string(timestampUs),
                std::to_string(width),
                std::to_string(height)
            });
        }, OwnedBoundaryCompletion{});
    });

    facade->SetOnVideoChannelReady([]() noexcept {
        RunOwnedBoundary(jsCallbackFailure, "sender-facade-callback", [&] {
            CallJsCallback("videoChannelReady", {});
        }, OwnedBoundaryCompletion{});
    });

    facade->SetOnVideoProducerReady([](const std::string& producerId) noexcept {
        RunOwnedBoundary(jsCallbackFailure, "sender-facade-callback", [&] {
            CallJsCallback("videoProducerReady", {producerId});
        }, OwnedBoundaryCompletion{});
    });

    facade->SetOnAudioProducerReady([](const std::string& producerId) noexcept {
        RunOwnedBoundary(jsCallbackFailure, "sender-facade-callback", [&] {
            CallJsCallback("audioProducerReady", {producerId});
        }, OwnedBoundaryCompletion{});
    });

    facade->SetOnAudioEvent([](const std::string& eventName, int64_t timestampMs) noexcept {
        RunOwnedBoundary(jsCallbackFailure, "sender-facade-callback", [&] {
            CallJsCallback("audioEvent", {eventName, std::to_string(timestampMs)});
        }, OwnedBoundaryCompletion{});
    });

    bool result = facade->Initialize();
    if (result) {
        std::lock_guard<std::mutex> lock(g_mutex);
        g_facade = std::move(facade);
    }
    // If init failed, facade destructor cleans up automatically
    return Napi::Boolean::New(env, result);
}

/**
 * Register callback function for native events
 * @param callback - Function(eventType: string, ...args: string[])
 */
Napi::Value RegisterCallback(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (info.Length() < 1 || !info[0].IsFunction()) {
        Napi::TypeError::New(env, "Callback function required").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    // Create new TSFN before acquiring lock (N-API calls must be on main thread)
    auto newTsfn = Napi::ThreadSafeFunction::New(
        env,
        info[0].As<Napi::Function>(),
        "NativeSenderCallback",
        kMaxCallbackQueueSize,
        1,
        [](Napi::Env) noexcept {
            RunOwnedBoundary(jsCallbackFailure, "sender-js-finalizer", [] {},
                [](bool) noexcept { jsCallbackFailure.Reset(); });
        }
    );

    {
        std::lock_guard<std::mutex> lock(g_mutex);
        // Release existing TSFN if any
        if (g_tsfn) {
            g_tsfn.Release();
        }
        g_tsfn = std::move(newTsfn);
    }

    return env.Undefined();
}

/**
 * Load device with router RTP capabilities
 * @param routerRtpCapabilitiesJson - JSON string of router capabilities
 * @return boolean - true if successful
 */
Napi::Value LoadDevice(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (!g_facade) {
        Napi::Error::New(env, "Not initialized").ThrowAsJavaScriptException();
        return Napi::Boolean::New(env, false);
    }

    if (info.Length() < 1 || !info[0].IsString()) {
        Napi::TypeError::New(env, "Router RTP capabilities JSON required").ThrowAsJavaScriptException();
        return Napi::Boolean::New(env, false);
    }

    std::string routerCapsJson = info[0].As<Napi::String>().Utf8Value();
    bool result = g_facade->LoadDevice(routerCapsJson);
    return Napi::Boolean::New(env, result);
}

/**
 * Create send transport
 * @param transportOptionsJson - JSON string of transport options
 * @return boolean - true if successful
 */
Napi::Value CreateSendTransport(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (!g_facade) {
        return Napi::Boolean::New(env, false);
    }

    if (info.Length() < 1 || !info[0].IsString()) {
        Napi::TypeError::New(env, "Transport options JSON required").ThrowAsJavaScriptException();
        return Napi::Boolean::New(env, false);
    }

    std::string optionsJson = info[0].As<Napi::String>().Utf8Value();
    bool result = g_facade->CreateSendTransport(optionsJson);
    return Napi::Boolean::New(env, result);
}

/**
 * Resolve transport connection complete (after DTLS handshake)
 */
Napi::Value ResolveTransportConnect(const Napi::CallbackInfo& info) {
    if (!g_facade || info.Length() != 1 || !info[0].IsString()) {
        Napi::TypeError::New(info.Env(), "ResolveTransportConnect requires exact signaling identity").ThrowAsJavaScriptException();
        return info.Env().Undefined();
    }
    return Napi::Boolean::New(info.Env(), g_facade->ResolveTransportConnect(info[0].As<Napi::String>().Utf8Value()));
}

/**
 * Reject transport connection from server response
 * @param error - Error string
 */
Napi::Value RejectTransportConnect(const Napi::CallbackInfo& info) {
    if (!g_facade || info.Length() != 2 || !info[0].IsString() || !info[1].IsString()) {
        Napi::TypeError::New(info.Env(), "RejectTransportConnect requires exact signaling identity").ThrowAsJavaScriptException();
        return info.Env().Undefined();
    }
    g_facade->RejectTransportConnect(info[0].As<Napi::String>().Utf8Value(), info[1].As<Napi::String>().Utf8Value());
    return info.Env().Undefined();
}

/**
 * Start producing video
 * @param appDataJson - Optional JSON string of app data
 * @return boolean - true if successful
 */
Napi::Value ProduceVideo(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (!g_facade) {
        return Napi::Boolean::New(env, false);
    }

    std::string appDataJson = "{}";
    std::string mediaEncryptionContextJson;
    int maxBitrate = 50000000;
    int minBitrate = 0;  // 0 = let facade compute a default
    int maxFramerate = 120;
    int startBitrateKbps = 10000;
    bool deferUntilAudioReady = false;
    std::string singleStreamScalabilityMode;
    std::vector<nativesender::NativeSenderFacade::VideoEncodingConfig> videoEncodings;

    if (info.Length() > 0 && info[0].IsString()) {
        appDataJson = info[0].As<Napi::String>().Utf8Value();
    }
    if (info.Length() < 3 || !info[2].IsString()) {
        Napi::TypeError::New(env, "produceVideo requires media encryption context JSON").ThrowAsJavaScriptException();
        return env.Undefined();
    }
    mediaEncryptionContextJson = info[2].As<Napi::String>().Utf8Value();

    // Parse optional encoding options from second argument (with clamping)
    if (info.Length() > 1 && info[1].IsObject()) {
        Napi::Object options = info[1].As<Napi::Object>();
        if (!options.Has("deferUntilAudioReady") || !options.Get("deferUntilAudioReady").IsBoolean()) {
            Napi::TypeError::New(env, "produceVideo.deferUntilAudioReady must be a boolean").ThrowAsJavaScriptException();
            return env.Undefined();
        }
        deferUntilAudioReady = options.Get("deferUntilAudioReady").As<Napi::Boolean>().Value();
        if (options.Has("maxBitrate") && options.Get("maxBitrate").IsNumber()) {
            int v = options.Get("maxBitrate").As<Napi::Number>().Int32Value();
            if (v > 0 && v <= 300000000) maxBitrate = v; // 0..300 Mbps
        }
        if (options.Has("minBitrate") && options.Get("minBitrate").IsNumber()) {
            int v = options.Get("minBitrate").As<Napi::Number>().Int32Value();
            if (v > 0 && v <= 300000000) minBitrate = v; // 0..300 Mbps
        }
        if (options.Has("maxFramerate") && options.Get("maxFramerate").IsNumber()) {
            int v = options.Get("maxFramerate").As<Napi::Number>().Int32Value();
            if (v > 0 && v <= 240) maxFramerate = v; // 0..240 fps
        }
        if (options.Has("startBitrateKbps") && options.Get("startBitrateKbps").IsNumber()) {
            int v = options.Get("startBitrateKbps").As<Napi::Number>().Int32Value();
            if (v > 0 && v <= 300000) startBitrateKbps = v; // 0..300 Mbps
        }
        if (options.Has("scalabilityMode") && options.Get("scalabilityMode").IsString()) {
            singleStreamScalabilityMode = options.Get("scalabilityMode").As<Napi::String>().Utf8Value();
        } else if (options.Has("temporalLayerCount") && options.Get("temporalLayerCount").IsNumber()) {
            int v = options.Get("temporalLayerCount").As<Napi::Number>().Int32Value();
            if (v >= 1 && v <= 3) {
                singleStreamScalabilityMode = "L1T" + std::to_string(v);
            }
        }
        if (options.Has("simulcastLayers") && options.Get("simulcastLayers").IsArray()) {
            Napi::Array layers = options.Get("simulcastLayers").As<Napi::Array>();
            videoEncodings.reserve(layers.Length());
            for (uint32_t i = 0; i < layers.Length(); ++i) {
                Napi::Value layerValue = layers.Get(i);
                if (!layerValue.IsObject()) {
                    Napi::TypeError::New(
                        env,
                        "produceVideo.simulcastLayers[" + std::to_string(i) + "] must be an object")
                        .ThrowAsJavaScriptException();
                    return env.Undefined();
                }

                Napi::Object layer = layerValue.As<Napi::Object>();
                if (!layer.Has("branchIndex") || !layer.Get("branchIndex").IsNumber() ||
                    !layer.Has("width") || !layer.Get("width").IsNumber() ||
                    !layer.Has("height") || !layer.Get("height").IsNumber() ||
                    !layer.Has("maxBitrate") || !layer.Get("maxBitrate").IsNumber() ||
                    !layer.Has("maxFramerate") || !layer.Get("maxFramerate").IsNumber() ||
                    !layer.Has("rid") || !layer.Get("rid").IsString()) {
                    Napi::TypeError::New(
                        env,
                        "produceVideo.simulcastLayers[" + std::to_string(i) +
                            "] must include numeric branchIndex, width, height, maxBitrate, "
                            "maxFramerate, and string rid")
                        .ThrowAsJavaScriptException();
                    return env.Undefined();
                }

                nativesender::NativeSenderFacade::VideoEncodingConfig encoding;
                encoding.branchIndex = std::max(0, layer.Get("branchIndex").As<Napi::Number>().Int32Value());
                encoding.width = std::max(1, layer.Get("width").As<Napi::Number>().Int32Value());
                encoding.height = std::max(1, layer.Get("height").As<Napi::Number>().Int32Value());
                encoding.maxBitrateBps = std::max(100000, layer.Get("maxBitrate").As<Napi::Number>().Int32Value());
                encoding.maxFramerate = std::max(1, layer.Get("maxFramerate").As<Napi::Number>().Int32Value());
                if (layer.Has("minBitrate") && layer.Get("minBitrate").IsNumber()) {
                    encoding.minBitrateBps = std::max(100000, layer.Get("minBitrate").As<Napi::Number>().Int32Value());
                }
                if (layer.Has("startBitrateKbps") && layer.Get("startBitrateKbps").IsNumber()) {
                    encoding.startBitrateKbps = std::max(100, layer.Get("startBitrateKbps").As<Napi::Number>().Int32Value());
                }
                if (layer.Has("rid") && layer.Get("rid").IsString()) {
                    encoding.rid = layer.Get("rid").As<Napi::String>().Utf8Value();
                }
                if (layer.Has("scalabilityMode") && layer.Get("scalabilityMode").IsString()) {
                    encoding.scalabilityMode = layer.Get("scalabilityMode").As<Napi::String>().Utf8Value();
                }
                videoEncodings.push_back(std::move(encoding));
            }
        }
    }

    bool result = g_facade->ProduceVideo(
        appDataJson,
        mediaEncryptionContextJson,
        maxBitrate,
        maxFramerate,
        startBitrateKbps,
        minBitrate,
        videoEncodings,
        singleStreamScalabilityMode,
        deferUntilAudioReady);
    return Napi::Boolean::New(env, result);
}

/**
 * Start producing audio
 * @param appDataJson - Optional JSON string of app data
 * @return boolean - true if successful
 */
Napi::Value ProduceAudio(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (!g_facade) {
        return Napi::Boolean::New(env, false);
    }

    std::string appDataJson = "{}";
    std::string mediaEncryptionContextJson;
    if (info.Length() > 0 && info[0].IsString()) {
        appDataJson = info[0].As<Napi::String>().Utf8Value();
    }
    if (info.Length() < 2 || !info[1].IsString()) {
        Napi::TypeError::New(env, "produceAudio requires media encryption context JSON").ThrowAsJavaScriptException();
        return env.Undefined();
    }
    mediaEncryptionContextJson = info[1].As<Napi::String>().Utf8Value();

    bool result = g_facade->ProduceAudio(appDataJson, mediaEncryptionContextJson);
    return Napi::Boolean::New(env, result);
}

Napi::Value RefuseTransportConnect(const Napi::CallbackInfo& info) {
    if (!g_facade || info.Length() != 1 || !info[0].IsString()) {
        Napi::TypeError::New(info.Env(), "RefuseTransportConnect requires requestId").ThrowAsJavaScriptException();
        return info.Env().Undefined();
    }
    g_facade->RefuseTransportConnect(info[0].As<Napi::String>().Utf8Value());
    return info.Env().Undefined();
}

Napi::Value RefuseProduce(const Napi::CallbackInfo& info) {
    if (!g_facade || info.Length() != 2 || !info[0].IsString() || !info[1].IsString()) {
        Napi::TypeError::New(info.Env(), "RefuseProduce requires kind and requestId").ThrowAsJavaScriptException();
        return info.Env().Undefined();
    }
    g_facade->RefuseProduce(info[0].As<Napi::String>().Utf8Value(), info[1].As<Napi::String>().Utf8Value());
    return info.Env().Undefined();
}

Napi::Value InstallMediaEncryptionKey(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (!g_facade) return Napi::Boolean::New(env, false);
    if (info.Length() < 1 || !info[0].IsString()) {
        Napi::TypeError::New(env, "installMediaEncryptionKey requires media key JSON").ThrowAsJavaScriptException();
        return env.Undefined();
    }
    return Napi::Boolean::New(env, g_facade->InstallMediaEncryptionKey(info[0].As<Napi::String>().Utf8Value()));
}

/**
 * Resolve produce from server response
 * @param kind - "video" or "audio"
 * @param producerId - Producer ID string
 */
Napi::Value ResolveProduce(const Napi::CallbackInfo& info) {
    if (!g_facade || info.Length() != 3 || !info[0].IsString() || !info[1].IsString() || !info[2].IsString()) {
        Napi::TypeError::New(info.Env(), "ResolveProduce requires exact signaling identity").ThrowAsJavaScriptException();
        return info.Env().Undefined();
    }
    return Napi::Boolean::New(info.Env(), g_facade->ResolveProduce(info[0].As<Napi::String>().Utf8Value(), info[1].As<Napi::String>().Utf8Value(), info[2].As<Napi::String>().Utf8Value()));
}

/**
 * Reject produce from server response
 * @param kind - "video" or "audio"
 * @param error - Error string
 */
Napi::Value RejectProduce(const Napi::CallbackInfo& info) {
    if (!g_facade || info.Length() != 3 || !info[0].IsString() || !info[1].IsString() || !info[2].IsString()) {
        Napi::TypeError::New(info.Env(), "RejectProduce requires exact signaling identity").ThrowAsJavaScriptException();
        return info.Env().Undefined();
    }
    g_facade->RejectProduce(info[0].As<Napi::String>().Utf8Value(), info[1].As<Napi::String>().Utf8Value(), info[2].As<Napi::String>().Utf8Value());
    return info.Env().Undefined();
}

/**
 * Feed an encoded H.264 frame.
 * @param frame EncodedVideoFrameDTO:
 *   { payload, timestampUs, durationUs, enqueuedAtMs, isKeyFrame, width, height, branchIndex, temporalIndex }
 */
Napi::Value FeedEncodedFrame(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (!g_facade) {
        return env.Undefined();
    }

    if (info.Length() != 1 || !info[0].IsObject()) {
        Napi::TypeError::New(
            env,
            "feedEncodedFrame requires one EncodedVideoFrameDTO object").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    Napi::Object frame = info[0].As<Napi::Object>();
    Napi::Value payloadValue = frame.Get("payload");
    Napi::Value timestampValue = frame.Get("timestampUs");
    Napi::Value durationValue = frame.Get("durationUs");
    Napi::Value enqueuedAtValue = frame.Get("enqueuedAtMs");
    Napi::Value keyFrameValue = frame.Get("isKeyFrame");
    Napi::Value widthValue = frame.Get("width");
    Napi::Value heightValue = frame.Get("height");
    Napi::Value branchIndexValue = frame.Get("branchIndex");
    Napi::Value temporalIndexValue = frame.Get("temporalIndex");

    if (!payloadValue.IsBuffer() ||
        !timestampValue.IsNumber() ||
        !durationValue.IsNumber() ||
        !enqueuedAtValue.IsNumber() ||
        !keyFrameValue.IsBoolean() ||
        !widthValue.IsNumber() ||
        !heightValue.IsNumber() ||
        !branchIndexValue.IsNumber() ||
        (!temporalIndexValue.IsNumber() && !temporalIndexValue.IsNull())) {
        Napi::TypeError::New(
            env,
            "EncodedVideoFrameDTO must include payload Buffer, timestampUs number, "
            "durationUs number, enqueuedAtMs number, isKeyFrame boolean, width number, "
            "height number, branchIndex number, and temporalIndex number or null").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    Napi::Buffer<uint8_t> buffer = payloadValue.As<Napi::Buffer<uint8_t>>();
    int64_t timestampUs = timestampValue.As<Napi::Number>().Int64Value();
    int64_t durationUs = durationValue.As<Napi::Number>().Int64Value();
    int64_t enqueuedAtMs = enqueuedAtValue.As<Napi::Number>().Int64Value();
    bool isKeyFrame = keyFrameValue.As<Napi::Boolean>().Value();
    int width = widthValue.As<Napi::Number>().Int32Value();
    int height = heightValue.As<Napi::Number>().Int32Value();
    int branchIndex = branchIndexValue.As<Napi::Number>().Int32Value();
    std::optional<uint8_t> temporalIndex;
    if (temporalIndexValue.IsNumber()) {
        const double temporalIndexNumber = temporalIndexValue.As<Napi::Number>().DoubleValue();
        if (!std::isfinite(temporalIndexNumber) ||
            std::floor(temporalIndexNumber) != temporalIndexNumber ||
            temporalIndexNumber < 0 ||
            temporalIndexNumber >= kMaxEncodedVideoFrameDtoTemporalIndex) {
            Napi::TypeError::New(env, "temporalIndex must be null or within the WebRTC temporal layer range")
                .ThrowAsJavaScriptException();
            return env.Undefined();
        }
        temporalIndex = static_cast<uint8_t>(temporalIndexNumber);
    }

    if (width <= 0 || width > 16384 || height <= 0 || height > 16384) {
        Napi::TypeError::New(env, "Width and height must be between 1 and 16384")
            .ThrowAsJavaScriptException();
        return env.Undefined();
    }
    if (branchIndex < 0 || branchIndex >= kMaxEncodedVideoFrameDtoBranchIndex) {
        Napi::TypeError::New(env, "branchIndex must identify a configured RTP simulcast encoding")
            .ThrowAsJavaScriptException();
        return env.Undefined();
    }
    if (timestampUs < 0 || durationUs <= 0 || enqueuedAtMs <= 0) {
        Napi::TypeError::New(env, "timestampUs must be non-negative; durationUs and enqueuedAtMs must be positive")
            .ThrowAsJavaScriptException();
        return env.Undefined();
    }

    const auto nowEpochMs = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
    const int64_t bridgeQueueAgeMs = std::max<int64_t>(0, nowEpochMs - enqueuedAtMs);

    const nativesender::FeedEncodedFrameResult result = g_facade->FeedEncodedFrame(
        buffer.Data(),
        buffer.Length(),
        timestampUs,
        durationUs,
        bridgeQueueAgeMs,
        isKeyFrame,
        static_cast<uint32_t>(width),
        static_cast<uint32_t>(height),
        static_cast<uint32_t>(branchIndex),
        temporalIndex
    );

    Napi::Object jsResult = Napi::Object::New(env);
    jsResult.Set("accepted", result.accepted);
    jsResult.Set("reason", Napi::String::New(env, result.reason.data(), result.reason.size()));
    jsResult.Set("queueSize", Napi::Number::New(env, static_cast<double>(result.queueSize)));
    jsResult.Set("queueAgeMs", Napi::Number::New(env, static_cast<double>(result.queueAgeMs)));
    jsResult.Set("requestedKeyframe", result.requestedKeyframe);
    return jsResult;
}

/**
 * Feed raw PCM audio samples
 * @param buffer - Int16Array of interleaved PCM samples
 * @param timestampUs - Capture timestamp in microseconds
 * @param channels - Number of audio channels (typically 2)
 * @param sampleRate - Sample rate in Hz (typically 44100)
 */
Napi::Value FeedAudioFrame(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (!g_facade || info.Length() < 4) {
        return env.Undefined();
    }

    // Get audio samples from TypedArray (Int16Array)
    if (!info[0].IsTypedArray()) {
        Napi::TypeError::New(env, "First argument must be an Int16Array").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    Napi::TypedArray typedArray = info[0].As<Napi::TypedArray>();
    if (typedArray.TypedArrayType() != napi_int16_array) {
        Napi::TypeError::New(env, "First argument must be an Int16Array").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    Napi::Int16Array int16Array = typedArray.As<Napi::Int16Array>();
    int64_t timestampUs = info[1].As<Napi::Number>().Int64Value();
    int channels = info[2].As<Napi::Number>().Int32Value();
    int sampleRate = info[3].As<Napi::Number>().Int32Value();

    g_facade->FeedAudioFrame(
        int16Array.Data(),
        int16Array.ElementLength(),
        timestampUs,
        channels,
        sampleRate
    );

    return env.Undefined();
}

// ===== Native sink (direct C-ABI feed from the capture addon) =====
//
// These functions run on capture-addon encoder/WASAPI threads, never the Node
// main thread. They snapshot g_facade under g_mutex so an in-flight feed keeps
// the facade alive across a concurrent Close().

int32_t SinkFeedVideo(void* /*ctx*/, const SpeakeasyNativeVideoFrame* frame) {
    nativesender::MediaKeyDiagnosticOperation operation("sink-video-feed", -1, frame ? static_cast<int64_t>(frame->branchIndex) : -1);
    int32_t result = kSpeakeasyFeedRejected;
    RunOwnedBoundary(sinkCallbackFailure, "sink-feed-video", [&] {
        result = [&]() -> int32_t {
    if (!frame || !frame->data || frame->size == 0) {
        if (frame && frame->release) {
            frame->release(frame->bufferCtx);
        }
        return kSpeakeasyFeedRejected;
    }

    std::shared_ptr<nativesender::NativeSenderFacade> facade;
    {
        nativesender::MediaKeyDiagnosticOperation snapshotWait("sink-facade-lock", -1, frame->branchIndex);
        std::lock_guard<std::mutex> lock(g_mutex);
        snapshotWait.Acquired();
        facade = g_facade;
    }
    if (!facade) {
        frame->release(frame->bufferCtx);
        return kSpeakeasyFeedSinkGone;
    }

    // Same bounds the napi DTO path enforces (mediasoup_sender.cpp FeedEncodedFrame).
    if (frame->width == 0 || frame->width > 16384 ||
        frame->height == 0 || frame->height > 16384 ||
        frame->branchIndex >= kMaxEncodedVideoFrameDtoBranchIndex ||
        frame->temporalIndex >= kMaxEncodedVideoFrameDtoTemporalIndex ||
        frame->timestampUs < 0 || frame->durationUs <= 0 || frame->enqueuedAtMs == 0) {
        frame->release(frame->bufferCtx);
        return kSpeakeasyFeedRejected;
    }

    const auto nowEpochMs = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
    const int64_t bridgeQueueAgeMs =
        std::max<int64_t>(0, nowEpochMs - static_cast<int64_t>(frame->enqueuedAtMs));

    std::optional<uint8_t> temporalIndex;
    if (frame->temporalIndex >= 0) {
        temporalIndex = static_cast<uint8_t>(frame->temporalIndex);
    }

    nativesender::MediaKeyDiagnosticOperation facadeFeed("sink-facade-feed", -1, frame->branchIndex);
    const nativesender::FeedEncodedFrameResult result = facade->FeedEncodedFrameOwned(
        nativesender::NativeVideoBuffer(frame->data, frame->size, frame->bufferCtx, frame->release),
        frame->timestampUs,
        frame->durationUs,
        bridgeQueueAgeMs,
        frame->isKeyFrame != 0,
        frame->width,
        frame->height,
        frame->branchIndex,
        temporalIndex);
    facadeFeed.Complete(result.reason.data());

    return result.accepted ? kSpeakeasyFeedAccepted : kSpeakeasyFeedRejected;

        }();
    }, OwnedBoundaryCompletion{});
    operation.Complete(result == kSpeakeasyFeedAccepted ? "accepted" :
        result == kSpeakeasyFeedSinkGone ? "sink-gone" : "rejected");
    return result;
}

int32_t SinkFeedAudio(void* /*ctx*/, const SpeakeasyNativeAudioFrame* frame) {
    nativesender::MediaKeyDiagnosticOperation operation("sink-audio-feed");
    int32_t result = kSpeakeasyFeedRejected;
    RunOwnedBoundary(sinkCallbackFailure, "sink-feed-audio", [&] {
        result = [&]() -> int32_t {
    if (!frame || !frame->samples || frame->sampleCount == 0) {
        return kSpeakeasyFeedRejected;
    }

    std::shared_ptr<nativesender::NativeSenderFacade> facade;
    {
        nativesender::MediaKeyDiagnosticOperation snapshotWait("sink-facade-lock");
        std::lock_guard<std::mutex> lock(g_mutex);
        snapshotWait.Acquired();
        facade = g_facade;
    }
    if (!facade) {
        return kSpeakeasyFeedSinkGone;
    }

    nativesender::MediaKeyDiagnosticOperation facadeFeed("sink-facade-feed");
    facade->FeedAudioFrame(
        frame->samples,
        frame->sampleCount,
        frame->timestampUs,
        frame->channels,
        frame->sampleRate);
    facadeFeed.Complete("returned");
    return kSpeakeasyFeedAccepted;

        }();
    }, OwnedBoundaryCompletion{});
    operation.Complete(result == kSpeakeasyFeedAccepted ? "accepted" :
        result == kSpeakeasyFeedSinkGone ? "sink-gone" : "rejected");
    return result;
}

/**
 * Return the process-wide native sink vtable as an External for
 * captureAddon.attachNativeSink(). The vtable is static: its function
 * pointers stay valid for the module lifetime and guard on g_facade
 * themselves, so the External carries no per-call state.
 */
Napi::Value GetNativeSink(const Napi::CallbackInfo& info) {
    static SpeakeasyNativeSink sink{
        SPEAKEASY_NATIVE_SINK_ABI_VERSION,
        nullptr,
        &SinkFeedVideo,
        &SinkFeedAudio
    };
    return Napi::External<SpeakeasyNativeSink>::New(info.Env(), &sink);
}

/**
 * Request keyframe from MF encoder
 */
Napi::Value RequestKeyframe(const Napi::CallbackInfo& info) {
    if (g_facade) {
        g_facade->RequestKeyframe();
    }
    return info.Env().Undefined();
}

/**
 * Forward capture lifecycle transitions to the native sender without closing producers.
 */
Napi::Value HandleCaptureLifecycle(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (!g_facade || info.Length() < 1 || !info[0].IsString()) {
        return env.Undefined();
    }

    const std::string state = info[0].As<Napi::String>().Utf8Value();
    const std::string reason =
        (info.Length() > 1 && info[1].IsString())
            ? info[1].As<Napi::String>().Utf8Value()
            : std::string();

    g_facade->HandleCaptureLifecycleState(state, reason);
    return env.Undefined();
}

/**
 * Pause the producer
 */
Napi::Value Pause(const Napi::CallbackInfo& info) {
    if (g_facade) {
        g_facade->Pause();
    }
    return info.Env().Undefined();
}

/**
 * Resume the producer
 */
Napi::Value Resume(const Napi::CallbackInfo& info) {
    if (g_facade) {
        g_facade->Resume();
    }
    return info.Env().Undefined();
}

Napi::Value GetRateControlCursorSnapshot(const Napi::CallbackInfo& info) {
    if (info.Length() != 0 || !g_facade) {
        Napi::Error::New(info.Env(), "getRateControlCursorSnapshot requires an initialized sender and no arguments")
            .ThrowAsJavaScriptException();
        return info.Env().Null();
    }
    try {
        const auto cursor = g_facade->GetRateControlCursorSnapshot();
        if (cursor.producerGeneration > 9007199254740991ULL || cursor.rateControlCursor > 9007199254740991ULL)
            throw std::runtime_error("Rate-control cursor exceeds the JavaScript safe integer range");
        auto result = Napi::Object::New(info.Env());
        result.Set("producerGeneration", Napi::Number::New(info.Env(), static_cast<double>(cursor.producerGeneration)));
        result.Set("rateControlCursor", Napi::Number::New(info.Env(), static_cast<double>(cursor.rateControlCursor)));
        return result;
    } catch (const std::exception& error) {
        Napi::Error::New(info.Env(), error.what()).ThrowAsJavaScriptException();
        return info.Env().Null();
    }
}

struct SenderStatsSettlement {
    std::shared_ptr<nativesender::SenderStatsCollection> collection;
    std::unique_ptr<OwnedNapiPromise> deferred;
};

RetainedOwnerFailure senderStatsSettlementFailure;

std::string SenderStatsFailureMessage(std::exception_ptr failure)
{
    try {
        if (failure) std::rethrow_exception(failure);
    } catch (const std::exception& error) {
        return error.what();
    } catch (...) {
    }
    return "Native sender stats collection failed";
}

void SettleSenderStats(Napi::Env env, SenderStatsSettlement& settlement) noexcept
{
    RunOwnedBoundary(senderStatsSettlementFailure, "sender-stats-settlement", [&] {
        using Outcome = nativesender::SenderStatsCollection::Outcome;
        const Outcome outcome = settlement.collection->GetOutcome();
        if (outcome == Outcome::Failed || outcome == Outcome::Pending) {
            settlement.deferred->Reject(Napi::Error::New(env, outcome == Outcome::Failed
                ? SenderStatsFailureMessage(settlement.collection->Failure())
                : std::string("NATIVE_SENDER_STATS_COLLECTION_UNSETTLED")).Value());
            return;
        }
        auto result = Napi::Object::New(env);
        if (outcome == Outcome::Collected) {
            result.Set("outcome", "collected");
            result.Set("statsJson", settlement.collection->StatsJson());
        } else {
            result.Set("outcome", "refused");
            result.Set("reason", "retired");
        }
        settlement.deferred->Resolve(result);
    }, [&](bool completed) noexcept { settlement.deferred->SettleBoundary(completed); });
}

class SenderStatsFlightWorker;
std::unordered_map<const nativesender::SenderStatsCollectionOwner::Flight*, SenderStatsFlightWorker*> g_senderStatsFlights;

class SenderStatsFlightWorker final : public Napi::AsyncWorker {
public:
    SenderStatsFlightWorker(
        Napi::Env env,
        std::shared_ptr<nativesender::NativeSenderFacade> facade,
        std::shared_ptr<nativesender::SenderStatsCollectionOwner::Flight> flight)
        : Napi::AsyncWorker(env), facade_(std::move(facade)), flight_(std::move(flight)) {}

    void Attach(SenderStatsSettlement settlement) {
        settlements_.push_back(std::move(settlement));
    }

    void Execute() override {
        RunOwnedBoundary(executeFailure_, "sender-stats-flight-execute", [&] {
            facade_->RunStatsCollectionFlight(flight_);
        }, OwnedBoundaryCompletion{});
    }

    void OnWorkComplete(Napi::Env env, napi_status status) override {
        if (status == napi_cancelled) {
            facade_->AbandonStatsCollectionFlight(
                flight_,
                std::make_exception_ptr(std::runtime_error("NATIVE_SENDER_STATS_FLIGHT_CANCELLED")));
        }
        Settle(env);
        Destroy();
    }

    void Settle(Napi::Env env) noexcept {
        g_senderStatsFlights.erase(flight_.get());
        Napi::HandleScope scope(env);
        for (auto& settlement : settlements_) SettleSenderStats(env, settlement);
        settlements_.clear();
    }

private:
    std::shared_ptr<nativesender::NativeSenderFacade> facade_;
    std::shared_ptr<nativesender::SenderStatsCollectionOwner::Flight> flight_;
    std::vector<SenderStatsSettlement> settlements_;
    RetainedOwnerFailure executeFailure_;
};

Napi::Value CollectStats(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    std::optional<nativesender::RateControlCursorRequest> rateControlCursorRequest;
    auto throwCursorTypeError = [&]() {
        Napi::TypeError::New(
            env,
            "collectStats cursor must be exactly { producerGeneration, rateControlCursor } with nonnegative safe integers")
            .ThrowAsJavaScriptException();
    };
    if (info.Length() > 1) {
        throwCursorTypeError();
        return env.Undefined();
    }
    if (info.Length() == 1) {
        if (!info[0].IsObject() || info[0].IsArray()) {
            throwCursorTypeError();
            return env.Undefined();
        }
        const Napi::Object cursorObject = info[0].As<Napi::Object>();
        const Napi::Array propertyNames = cursorObject.GetPropertyNames();
        bool hasProducerGeneration = false;
        bool hasRateControlCursor = false;
        if (propertyNames.Length() != 2) {
            throwCursorTypeError();
            return env.Undefined();
        }
        for (uint32_t index = 0; index < propertyNames.Length(); ++index) {
            const Napi::Value propertyName = propertyNames[index];
            if (!propertyName.IsString()) {
                throwCursorTypeError();
                return env.Undefined();
            }
            const std::string name = propertyName.As<Napi::String>().Utf8Value();
            if (name == "producerGeneration") {
                hasProducerGeneration = true;
            } else if (name == "rateControlCursor") {
                hasRateControlCursor = true;
            } else {
                throwCursorTypeError();
                return env.Undefined();
            }
        }
        if (!hasProducerGeneration || !hasRateControlCursor ||
            !cursorObject.HasOwnProperty("producerGeneration") ||
            !cursorObject.HasOwnProperty("rateControlCursor")) {
            throwCursorTypeError();
            return env.Undefined();
        }
        constexpr double kMaxSafeInteger = 9007199254740991.0;
        auto parseSafeInteger = [&](const char* field, uint64_t& output) {
            const Napi::Value value = cursorObject.Get(field);
            if (!value.IsNumber()) {
                return false;
            }
            const double number = value.As<Napi::Number>().DoubleValue();
            if (!std::isfinite(number) || number < 0.0 || number > kMaxSafeInteger ||
                std::trunc(number) != number) {
                return false;
            }
            output = static_cast<uint64_t>(number);
            return true;
        };
        nativesender::RateControlCursorRequest parsedRequest;
        if (!parseSafeInteger("producerGeneration", parsedRequest.producerGeneration) ||
            !parseSafeInteger("rateControlCursor", parsedRequest.rateControlCursor)) {
            throwCursorTypeError();
            return env.Undefined();
        }
        rateControlCursorRequest = parsedRequest;
    }

    if (!g_facade) {
        auto absent = Napi::Promise::Deferred::New(env);
        auto outcome = Napi::Object::New(env);
        outcome.Set("outcome", "collected");
        outcome.Set("statsJson", "{}");
        absent.Resolve(outcome);
        return absent.Promise();
    }

    auto facade = g_facade;
    auto deferred = std::make_unique<OwnedNapiPromise>(env, "NATIVE_SENDER_STATS_SETTLEMENT_FAILED");
    auto completion = deferred->Promise();
    auto admission = facade->AdmitStatsCollection(rateControlCursorRequest);
    SenderStatsSettlement settlement{std::move(admission.collection), std::move(deferred)};
    if (!admission.flight) {
        SettleSenderStats(env, settlement);
        return completion;
    }
    if (!admission.leadsFlight) {
        g_senderStatsFlights.at(admission.flight.get())->Attach(std::move(settlement));
        return completion;
    }
    std::unique_ptr<SenderStatsFlightWorker> worker;
    try {
        worker = std::make_unique<SenderStatsFlightWorker>(env, facade, admission.flight);
        worker->Attach(std::move(settlement));
        g_senderStatsFlights.emplace(admission.flight.get(), worker.get());
        worker->Queue();
        worker.release();
    } catch (...) {
        facade->AbandonStatsCollectionFlight(admission.flight, std::current_exception());
        if (worker) {
            worker->Settle(env);
        } else {
            SettleSenderStats(env, settlement);
        }
    }
    return completion;
}

Napi::Value FinalizeRateControlEvidence(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (info.Length() > 1 || (info.Length() == 1 && !info[0].IsObject())) {
        Napi::TypeError::New(env, "finalizeRateControlEvidence requires an optional cursor object")
            .ThrowAsJavaScriptException();
        return env.Null();
    }
    if (!g_facade) {
        Napi::Error::New(env, "Native sender not initialized").ThrowAsJavaScriptException();
        return env.Null();
    }
    std::optional<nativesender::RateControlCursorRequest> request;
    if (info.Length() == 1) {
        const auto value = info[0].As<Napi::Object>();
        const auto keys = value.GetPropertyNames();
        if (
            keys.Length() != 2 || !value.HasOwnProperty("producerGeneration") ||
            !value.HasOwnProperty("rateControlCursor") ||
            !value.Get("producerGeneration").IsNumber() || !value.Get("rateControlCursor").IsNumber()
        ) {
            Napi::TypeError::New(env, "finalizeRateControlEvidence cursor fields are invalid")
                .ThrowAsJavaScriptException();
            return env.Null();
        }
        const double generation = value.Get("producerGeneration").As<Napi::Number>().DoubleValue();
        const double cursor = value.Get("rateControlCursor").As<Napi::Number>().DoubleValue();
        constexpr double kMaxSafeInteger = 9007199254740991.0;
        if (
            !std::isfinite(generation) || !std::isfinite(cursor) || generation < 0 || cursor < 0 ||
            generation > kMaxSafeInteger || cursor > kMaxSafeInteger ||
            std::trunc(generation) != generation || std::trunc(cursor) != cursor
        ) {
            Napi::TypeError::New(env, "finalizeRateControlEvidence cursor values are invalid")
                .ThrowAsJavaScriptException();
            return env.Null();
        }
        request = nativesender::RateControlCursorRequest{
            static_cast<uint64_t>(generation),
            static_cast<uint64_t>(cursor)
        };
    }
    try {
        return Napi::String::New(env, g_facade->FinalizeRateControlEvidence(request));
    } catch (const nativesender::NativeSenderProducerCloseError& error) {
        auto jsError = Napi::Error::New(env, error.what());
        jsError.Value().Set("code", "NATIVE_SENDER_PRODUCER_CLOSE_FAILED");
        jsError.ThrowAsJavaScriptException();
        return env.Null();
    } catch (const nativesender::TerminalOutboundAuthorityError& error) {
        auto jsError = Napi::Error::New(env, error.what());
        jsError.Value().Set("code", "NATIVE_SENDER_TERMINAL_AUTHORITY_INVALID");
        jsError.Value().Set("terminalStatsJson", error.TerminalStatsJson());
        jsError.ThrowAsJavaScriptException();
        return env.Null();
    } catch (const std::exception& error) {
        Napi::Error::New(env, error.what()).ThrowAsJavaScriptException();
        return env.Null();
    } catch (...) {
        Napi::Error::New(env, "Native sender rate-control finalization failed").ThrowAsJavaScriptException();
        return env.Null();
    }
}

/**
 * Check if currently producing video
 * @return boolean
 */
Napi::Value IsProducing(const Napi::CallbackInfo& info) {
    return Napi::Boolean::New(info.Env(), g_facade ? g_facade->IsProducing() : false);
}

/**
 * Check if currently producing audio
 * @return boolean
 */
Napi::Value IsProducingAudio(const Napi::CallbackInfo& info) {
    return Napi::Boolean::New(info.Env(), g_facade ? g_facade->IsProducingAudio() : false);
}

/**
 * Check if device is loaded
 * @return boolean
 */
Napi::Value IsDeviceLoaded(const Napi::CallbackInfo& info) {
    return Napi::Boolean::New(info.Env(), g_facade ? g_facade->IsDeviceLoaded() : false);
}

/**
 * Check if initialized
 * @return boolean
 */
Napi::Value IsInitialized(const Napi::CallbackInfo& info) {
    return Napi::Boolean::New(info.Env(), g_facade ? g_facade->IsInitialized() : false);
}

/**
 * Close and cleanup
 */
Napi::Value Close(const Napi::CallbackInfo& info) {
    std::shared_ptr<nativesender::NativeSenderFacade> facadeToClose;
    Napi::ThreadSafeFunction tsfnToRelease;

    {
        std::lock_guard<std::mutex> lock(g_mutex);
        facadeToClose = g_facade;
    }

    if (facadeToClose) {
        try {
            facadeToClose->Close();
        } catch (const nativesender::NativeSenderProducerCloseError& error) {
            auto jsError = Napi::Error::New(info.Env(), error.what());
            jsError.Value().Set("code", "NATIVE_SENDER_PRODUCER_CLOSE_FAILED");
            jsError.ThrowAsJavaScriptException();
            return info.Env().Null();
        }
        std::lock_guard<std::mutex> lock(g_mutex);
        if (g_facade == facadeToClose) {
            g_facade.reset();
            tsfnToRelease = std::move(g_tsfn);
            g_tsfn = Napi::ThreadSafeFunction();
        }
    }

    if (tsfnToRelease) {
        tsfnToRelease.Release();
    }

    return info.Env().Undefined();
}

/**
 * Module initialization
 */
Napi::Object Init(Napi::Env env, Napi::Object exports) {
    // Lifecycle
    exports.Set("initialize", Napi::Function::New(env, Initialize));
    exports.Set("registerCallback", Napi::Function::New(env, RegisterCallback));
    exports.Set("close", Napi::Function::New(env, Close));

    // Device/Transport/Producer (video)
    exports.Set("loadDevice", Napi::Function::New(env, LoadDevice));
    exports.Set("createSendTransport", Napi::Function::New(env, CreateSendTransport));
    exports.Set("resolveTransportConnect", Napi::Function::New(env, ResolveTransportConnect));
    exports.Set("rejectTransportConnect", Napi::Function::New(env, RejectTransportConnect));
    exports.Set("refuseProduce", Napi::Function::New(env, RefuseProduce));
    exports.Set("refuseTransportConnect", Napi::Function::New(env, RefuseTransportConnect));
    exports.Set("resolveProduce", Napi::Function::New(env, ResolveProduce));
    exports.Set("rejectProduce", Napi::Function::New(env, RejectProduce));
    exports.Set("produceVideo", Napi::Function::New(env, ProduceVideo));

    // Audio producer
    exports.Set("produceAudio", Napi::Function::New(env, ProduceAudio));
    exports.Set("installMediaEncryptionKey", Napi::Function::New(env, InstallMediaEncryptionKey));

    // Frame feeding (video)
    exports.Set("feedEncodedFrame", Napi::Function::New(env, FeedEncodedFrame));
    exports.Set("getNativeSink", Napi::Function::New(env, GetNativeSink));
    exports.Set("requestKeyframe", Napi::Function::New(env, RequestKeyframe));
    exports.Set("handleCaptureLifecycle", Napi::Function::New(env, HandleCaptureLifecycle));

    // Audio frame feeding
    exports.Set("feedAudioFrame", Napi::Function::New(env, FeedAudioFrame));

    // Control
    exports.Set("pause", Napi::Function::New(env, Pause));
    exports.Set("resume", Napi::Function::New(env, Resume));

    // Status
    exports.Set("collectStats", Napi::Function::New(env, CollectStats));
    exports.Set("getRateControlCursorSnapshot", Napi::Function::New(env, GetRateControlCursorSnapshot));
    exports.Set("finalizeRateControlEvidence", Napi::Function::New(env, FinalizeRateControlEvidence));
    exports.Set("isProducing", Napi::Function::New(env, IsProducing));
    exports.Set("isProducingAudio", Napi::Function::New(env, IsProducingAudio));
    exports.Set("isDeviceLoaded", Napi::Function::New(env, IsDeviceLoaded));
    exports.Set("isInitialized", Napi::Function::New(env, IsInitialized));

    return exports;
}

NODE_API_MODULE(mediasoup_sender, Init)

} // anonymous namespace

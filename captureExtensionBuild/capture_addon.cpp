#include "../native/shared_abi/OwnedNapiPromise.h"
#include <napi.h>
#include <exception>
#include <memory>
#include <utility>
#include "SimpleCapture.h"
#include "WindowList.h"
#include "MonitorList.h"
#include "debug_log.h"
#include "FragmentNotifier.h"
#include "AudioSamplesNotifier.h"
#include "CaptureLifecycleNotifier.h"
#include "MediaSessionManager.h"
#include "CaptureMetrics.h"
#include "NativeSinkRegistry.h"
#include "speakeasy_native_sink_abi.h"

// Global pointer to the MediaSessionManager instance

// Forward declaration for the JS callback registration helpers
Napi::Value RegisterFragmentCallback(const Napi::CallbackInfo& info);
Napi::Value RegisterAudioSamplesCallback(const Napi::CallbackInfo& info);
Napi::Value RegisterCaptureLifecycleCallback(const Napi::CallbackInfo& info);

// Forward declarations for the native sink attach/detach exports
Napi::Value AttachNativeSinkNapi(const Napi::CallbackInfo& info);
Napi::Value DetachNativeSinkNapi(const Napi::CallbackInfo& info);

// Forward declaration for logger configuration
Napi::Value ConfigureLoggerNapi(const Napi::CallbackInfo& info);

Napi::Object Init(Napi::Env env, Napi::Object exports) {
    InstallCaptureExceptionDiagnostics();
    try {
        log_debug("Initializing capture addon");
        void* retirementEnvironment = SimpleCapture::CreateRetirementEnvironment(env);

        exports.Set("listWindows", Napi::Function::New(env, WindowList::ListWindows));
        exports.Set("getWindowThumbnail", Napi::Function::New(env, WindowList::GetWindowThumbnail));
        exports.Set("listMonitors", Napi::Function::New(env, MonitorList::ListMonitors));

        exports.Set("captureSetup", Napi::Function::New(env, SimpleCapture::CaptureSetup, "captureSetup", retirementEnvironment));
        exports.Set("stopCapture", Napi::Function::New(env, SimpleCapture::StopCapture, "stopCapture", retirementEnvironment));
        exports.Set("awaitCaptureRetirement", Napi::Function::New(env, SimpleCapture::AwaitCaptureRetirement, "awaitCaptureRetirement", retirementEnvironment));
        exports.Set("isCapturing", Napi::Function::New(env, SimpleCapture::IsCapturingStatic));
        exports.Set("forceKeyframe", Napi::Function::New(env, SimpleCapture::ForceKeyframeStatic));
        exports.Set("getNextFragment", Napi::Function::New(env, SimpleCapture::GetNextFragment));
        exports.Set("getInitializationSegment", Napi::Function::New(env, SimpleCapture::GetInitializationSegment));

        // Fragment notification registration
        exports.Set("onFragmentReady", Napi::Function::New(env, RegisterFragmentCallback));

        // Direct in-process C-ABI handoff to the mediasoup sender addon
        exports.Set("attachNativeSink", Napi::Function::New(env, AttachNativeSinkNapi));
        exports.Set("detachNativeSink", Napi::Function::New(env, DetachNativeSinkNapi));

        // Raw PCM audio samples notification (for native mediasoup sender)
        exports.Set("onAudioSamples", Napi::Function::New(env, RegisterAudioSamplesCallback));
        exports.Set("onCaptureLifecycle", Napi::Function::New(env, RegisterCaptureLifecycleCallback));

        exports.Set("configureLogger", Napi::Function::New(env, ConfigureLoggerNapi));

        // Diagnostics/metrics export
        exports.Set("getStats", Napi::Function::New(env, CaptureMetrics::GetStatsNapi));
        exports.Set("resetStats", Napi::Function::New(env, CaptureMetrics::ResetStatsNapi));

        return exports;
    } catch (const std::exception& e) {
        log_debug("Exception in Init: " + std::string(e.what()));
        Napi::Error::New(env, "Failed to initialize capture addon: " + std::string(e.what())).ThrowAsJavaScriptException();
        return exports;
    } catch (...) {
        log_debug("Unknown exception in Init");
        Napi::Error::New(env, "Failed to initialize capture addon: Unknown error").ThrowAsJavaScriptException();
        return exports;
    }
}

NODE_API_MODULE(capture_addon, Init)

// JS-facing registration for fragment-ready async notification
Napi::Value RegisterFragmentCallback(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (info.Length() == 1 && info[0].IsNull()) {
        ShutdownFragmentNotifier();
        return env.Undefined();
    }
    if (info.Length() != 1 || !info[0].IsFunction()) {
        Napi::TypeError::New(env, "Function expected").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    Napi::Function cb = info[0].As<Napi::Function>();
    InitFragmentNotifier(env, cb);
    return env.Undefined();
}

// JavaScript: addon.attachNativeSink(senderAddon.getNativeSink())
// Registers the mediasoup sender's C-ABI sink; encoded video and PCM audio
// then flow addon-to-addon on the capture threads without touching JS.
Napi::Value AttachNativeSinkNapi(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (info.Length() < 1 || !info[0].IsExternal()) {
        Napi::TypeError::New(env, "attachNativeSink requires the External returned by senderAddon.getNativeSink()")
            .ThrowAsJavaScriptException();
        return Napi::Boolean::New(env, false);
    }

    auto external = info[0].As<Napi::External<SpeakeasyNativeSink>>();
    const SpeakeasyNativeSink* sink = external.Data();
    if (!sink || sink->abiVersion != SPEAKEASY_NATIVE_SINK_ABI_VERSION || !sink->feedVideo || !sink->feedAudio) {
        Napi::TypeError::New(env, "attachNativeSink: sink is missing feed functions or has an unsupported ABI version")
            .ThrowAsJavaScriptException();
        return Napi::Boolean::New(env, false);
    }

    try {
        NativeSinkRegistry::Attach(*sink);
    } catch (const std::exception& error) {
        Napi::Error::New(env, error.what()).ThrowAsJavaScriptException();
        return Napi::Boolean::New(env, false);
    }
    log_debug("AttachNativeSinkNapi: native sink attached (abiVersion=" +
              std::to_string(sink->abiVersion) +
              ", sinkStructBytes=" + std::to_string(sizeof(SpeakeasyNativeSink)) + ")");
    return Napi::Boolean::New(env, true);
}

class NativeSinkDetachWaiter final : public Napi::AsyncWorker {
public:
    NativeSinkDetachWaiter(Napi::Env env, std::shared_ptr<NativeSinkRegistry::Registration> registration, uint64_t identity)
        : Napi::AsyncWorker(env), deferred(env, "NATIVE_SINK_WAITER_BOUNDARY_FAILED"),
          registration(std::move(registration)), identity(identity) {}
    Napi::Promise Promise() const { return deferred.Promise(); }
    void Execute() override {
        RunOwnedBoundary(waiterFailure, "sink-detach-waiter-execute", [&] {
            NativeSinkRegistry::AwaitDetach(registration);
            log_retirement_stage("sink-detach", "complete", identity);
        }, OwnedBoundaryCompletion{});
    }
    void OnOK() override {
        RunOwnedBoundary(waiterFailure, "sink-detach-waiter-completion", [&] {
            if (waiterFailure.Code() != 0) { deferred.SettleBoundary(false); return; }
            deferred.Resolve(Env().Undefined());
        }, [this](bool completed) noexcept { deferred.SettleBoundary(completed); });
    }
    void OnError(const Napi::Error& error) override {
        RunOwnedBoundary(waiterFailure, "sink-detach-waiter-error", [&] { deferred.Reject(error.Value()); },
            [this](bool completed) noexcept { deferred.SettleBoundary(completed); });
    }
private:
    OwnedNapiPromise deferred;
    RetainedOwnerFailure waiterFailure;
    std::shared_ptr<NativeSinkRegistry::Registration> registration;
    uint64_t identity;
};

Napi::Value DetachNativeSinkNapi(const Napi::CallbackInfo& info) {
    const uint64_t identity = SimpleCapture::ActiveCaptureIdentity();
    log_retirement_stage("sink-detach", "enter", identity);
    try {
        auto registration = NativeSinkRegistry::BeginDetach();
        auto worker = std::make_unique<NativeSinkDetachWaiter>(info.Env(), std::move(registration), identity);
        if (info.Env().IsExceptionPending()) return info.Env().Undefined();
        auto completion = worker->Promise();
        worker->Queue();
        if (info.Env().IsExceptionPending()) return info.Env().Undefined();
        worker.release();
        return completion;
    } catch (const std::exception& error) {
        Napi::Error::New(info.Env(), error.what()).ThrowAsJavaScriptException();
        return info.Env().Undefined();
    }
}

// Napi-style wrapper for logger configuration
Napi::Value ConfigureLoggerNapi(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (info.Length() < 1 || !info[0].IsObject()) {
        Napi::TypeError::New(env, "Object with logger configuration options expected.").ThrowAsJavaScriptException();
        return env.Null();
    }

    Napi::Object options = info[0].As<Napi::Object>();

    if (options.Has("enabled")) {
        Napi::Value enabledVal = options.Get("enabled");
        if (!enabledVal.IsBoolean()) {
            Napi::TypeError::New(env, "Option 'enabled' must be a boolean.").ThrowAsJavaScriptException();
            return env.Null();
        }
        set_logger_enabled(enabledVal.As<Napi::Boolean>().Value());
    }

    if (options.Has("maxSizeMb")) {
        Napi::Value maxSizeVal = options.Get("maxSizeMb");
        if (!maxSizeVal.IsNumber()) {
            Napi::TypeError::New(env, "Option 'maxSizeMb' must be a number.").ThrowAsJavaScriptException();
            return env.Null();
        }
        uint32_t maxSizeMb = maxSizeVal.As<Napi::Number>().Uint32Value();
        if (maxSizeMb == 0) {
            Napi::TypeError::New(env, "'maxSizeMb' must be greater than 0.").ThrowAsJavaScriptException();
            return env.Null();
        }
        set_logger_max_size(maxSizeMb);
    }

    if (options.Has("filePath")) {
        Napi::Value filePathVal = options.Get("filePath");
        if (!filePathVal.IsString()) {
            Napi::TypeError::New(env, "Option 'filePath' must be a string.").ThrowAsJavaScriptException();
            return env.Null();
        }
        const std::string filePath = filePathVal.As<Napi::String>().Utf8Value();
        if (filePath.empty()) {
            Napi::TypeError::New(env, "'filePath' must be a non-empty string.").ThrowAsJavaScriptException();
            return env.Null();
        }
        set_logger_path(filePath);
    }

    return env.Null();
}

// JavaScript: addon.onAudioSamples((samples) => { ... })
// Registers callback for raw PCM audio samples (used by native mediasoup sender)
Napi::Value RegisterAudioSamplesCallback(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (info.Length() < 1 || !info[0].IsFunction()) {
        Napi::TypeError::New(env, "Function expected for audio samples callback").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    try {
        Napi::Function cb = info[0].As<Napi::Function>();
        InitAudioSamplesNotifier(env, cb);

        log_debug("RegisterAudioSamplesCallback called - audio samples callback registered");
        return env.Undefined();
    } catch (const std::exception& e) {
        log_debug("RegisterAudioSamplesCallback exception: " + std::string(e.what()));
        Napi::TypeError::New(env, "Failed to register audio samples callback: " + std::string(e.what())).ThrowAsJavaScriptException();
        return env.Undefined();
    }
}

Napi::Value RegisterCaptureLifecycleCallback(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (info.Length() < 1 || !info[0].IsFunction()) {
        Napi::TypeError::New(env, "Function expected for capture lifecycle callback").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    try {
        Napi::Function cb = info[0].As<Napi::Function>();
        InitCaptureLifecycleNotifier(env, cb);
        log_debug("RegisterCaptureLifecycleCallback called - capture lifecycle callback registered");
        return env.Undefined();
    } catch (const std::exception& e) {
        log_debug("RegisterCaptureLifecycleCallback exception: " + std::string(e.what()));
        Napi::TypeError::New(env, "Failed to register capture lifecycle callback: " + std::string(e.what())).ThrowAsJavaScriptException();
        return env.Undefined();
    }
}

#include <napi.h>
#include "KeyDetector.h"
#include "KeyEventNotifier.h"
#include "debug_log.h"

namespace {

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

    return env.Null();
}

KeyType ParseKeyTypeOrThrow(Napi::Env env, const std::string& keyTypeStr) {
    if (keyTypeStr == "keyboard") {
        return KeyType::KEYBOARD_KEY;
    }
    if (keyTypeStr == "mouse") {
        return KeyType::MOUSE_BUTTON;
    }

    Napi::TypeError::New(env, "Invalid keyType. Expected 'keyboard' or 'mouse'").ThrowAsJavaScriptException();
    return KeyType::KEYBOARD_KEY;
}

Napi::Value SetBinding(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (info.Length() < 2 || !info[0].IsString() || !info[1].IsNumber()) {
        Napi::TypeError::New(env, "Expected arguments: (keyType: string, keyCode: number)").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    const std::string keyTypeStr = info[0].As<Napi::String>().Utf8Value();
    const int keyCode = info[1].As<Napi::Number>().Int32Value();

    if (keyCode < 0 || keyCode > 65535) {
        Napi::TypeError::New(env, "Invalid keyCode. Expected an integer between 0 and 65535").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    try {
        KeyType keyType = ParseKeyTypeOrThrow(env, keyTypeStr);
        if (env.IsExceptionPending()) {
            return env.Undefined();
        }

        KeyDetector& detector = KeyDetector::GetInstance();
        if (!detector.StartMonitoring()) {
            Napi::Error::New(env, "Failed to start key detection").ThrowAsJavaScriptException();
            return env.Undefined();
        }

        detector.ClearAllKeys();
        detector.SetKeyMonitoring(keyType, keyCode, true);
        log_debug("ptt_addon: binding configured for type=" + keyTypeStr + ", code=" + std::to_string(keyCode));
        return Napi::Boolean::New(env, true);
    } catch (const std::exception& e) {
        log_debug("ptt_addon: SetBinding exception: " + std::string(e.what()));
        Napi::Error::New(env, "Failed to set push-to-talk binding: " + std::string(e.what())).ThrowAsJavaScriptException();
        return env.Undefined();
    }
}

Napi::Value ClearBinding(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    try {
        KeyDetector& detector = KeyDetector::GetInstance();
        detector.ClearAllKeys();
        detector.StopMonitoring();
        log_debug("ptt_addon: binding cleared");
        return env.Undefined();
    } catch (const std::exception& e) {
        log_debug("ptt_addon: ClearBinding exception: " + std::string(e.what()));
        Napi::Error::New(env, "Failed to clear push-to-talk binding: " + std::string(e.what())).ThrowAsJavaScriptException();
        return env.Undefined();
    }
}

Napi::Value RegisterKeyEventCallback(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (info.Length() < 1 || !info[0].IsFunction()) {
        Napi::TypeError::New(env, "Function expected for key event callback").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    try {
        Napi::Function cb = info[0].As<Napi::Function>();
        InitKeyEventNotifier(env, cb);
        log_debug("ptt_addon: key event callback registered");
        return env.Undefined();
    } catch (const std::exception& e) {
        log_debug("ptt_addon: RegisterKeyEventCallback exception: " + std::string(e.what()));
        Napi::TypeError::New(env, "Failed to register key event callback: " + std::string(e.what())).ThrowAsJavaScriptException();
        return env.Undefined();
    }
}

} // namespace

Napi::Object Init(Napi::Env env, Napi::Object exports) {
    log_debug("Initializing dedicated push-to-talk addon");
    exports.Set("configureLogger", Napi::Function::New(env, ConfigureLoggerNapi));
    exports.Set("setBinding", Napi::Function::New(env, SetBinding));
    exports.Set("clearBinding", Napi::Function::New(env, ClearBinding));
    exports.Set("onKeyEvent", Napi::Function::New(env, RegisterKeyEventCallback));
    return exports;
}

NODE_API_MODULE(ptt_addon, Init)

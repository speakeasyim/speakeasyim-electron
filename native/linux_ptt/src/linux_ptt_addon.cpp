#include <napi.h>
#include "LinuxPttSystem.h"

#include <chrono>
#include <cmath>
#include <memory>
#include <mutex>
#include <string>

namespace {


struct PttEvent {
    std::string type;
    int code = 0;
    std::string event;
    double timestamp = 0;
};

std::mutex g_callbackMutex;
std::unique_ptr<Napi::ThreadSafeFunction> g_keyEventCallback;

double NowMs() {
    using Clock = std::chrono::system_clock;
    const auto now = Clock::now().time_since_epoch();
    return static_cast<double>(std::chrono::duration_cast<std::chrono::milliseconds>(now).count());
}

bool IsIntegerNumber(const Napi::Value& value) {
    if (!value.IsNumber()) {
        return false;
    }

    const double number = value.As<Napi::Number>().DoubleValue();
    return std::isfinite(number) && std::floor(number) == number;
}

void ThrowNativeErrorWithOptionalCode(Napi::Env env, const std::string& message) {
    Napi::Error error = Napi::Error::New(env, message);
    const size_t separator = message.find(": ");
    if (separator != std::string::npos) {
        const std::string code = message.substr(0, separator);
        if (code.rfind("PTT_", 0) == 0) {
            error.Set("code", Napi::String::New(env, code));
        }
    }
    error.ThrowAsJavaScriptException();
}

void EmitKeyEvent(const Binding& binding, const std::string& eventName) {
    auto* event = new PttEvent();
    event->type = binding.keyType;
    event->code = binding.storedCode;
    event->event = eventName;
    event->timestamp = NowMs();

    std::lock_guard<std::mutex> lock(g_callbackMutex);
    if (!g_keyEventCallback) {
        delete event;
        return;
    }

    napi_status status = g_keyEventCallback->NonBlockingCall(
        event,
        [](Napi::Env env, Napi::Function callback, PttEvent* data) {
            std::unique_ptr<PttEvent> owned(data);
            Napi::Object payload = Napi::Object::New(env);
            payload.Set("type", data->type);
            payload.Set("code", Napi::Number::New(env, data->code));
            payload.Set("event", data->event);
            payload.Set("timestamp", Napi::Number::New(env, data->timestamp));
            callback.Call({ payload });
        }
    );

    if (status != napi_ok) {
        delete event;
    }
}

class LinuxPttOwner {
public:
    LinuxPttMonitor& Monitor() {
        if (!monitor_) {
            auto gate = std::make_unique<LogindSessionGate>();
            auto monitor = std::make_unique<LinuxPttMonitor>(source_, *gate, EmitKeyEvent, std::chrono::milliseconds(5000));
            gate_ = std::move(gate);
            monitor_ = std::move(monitor);
        }
        return *monitor_;
    }
    void Clear() { if (monitor_) monitor_->ClearBinding(); }
private:
    EvdevInputDeviceSource source_;
    std::unique_ptr<LogindSessionGate> gate_;
    std::unique_ptr<LinuxPttMonitor> monitor_;
};
LinuxPttOwner& Owner() { static LinuxPttOwner owner; return owner; }

Napi::Value ConfigureLoggerNapi(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (info.Length() < 1 || !info[0].IsObject()) {
        Napi::TypeError::New(env, "Object with logger configuration options expected.").ThrowAsJavaScriptException();
        return env.Null();
    }

    Napi::Object options = info[0].As<Napi::Object>();

    if (options.Has("enabled") && !options.Get("enabled").IsBoolean()) {
        Napi::TypeError::New(env, "Option 'enabled' must be a boolean.").ThrowAsJavaScriptException();
        return env.Null();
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
    }

    return env.Null();
}

Napi::Value RegisterKeyEventCallback(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (info.Length() < 1 || !info[0].IsFunction()) {
        Napi::TypeError::New(env, "Function expected for key event callback").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    std::lock_guard<std::mutex> lock(g_callbackMutex);
    if (g_keyEventCallback) {
        g_keyEventCallback->Release();
        g_keyEventCallback.reset();
    }

    g_keyEventCallback = std::make_unique<Napi::ThreadSafeFunction>(
        Napi::ThreadSafeFunction::New(
            env,
            info[0].As<Napi::Function>(),
            "LinuxPttKeyEventCallback",
            64,
            1
        )
    );
    g_keyEventCallback->Unref(env);

    return env.Undefined();
}

Napi::Value SetBinding(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (info.Length() < 3 || !info[0].IsString() || !IsIntegerNumber(info[1]) || !info[2].IsString()) {
        Napi::TypeError::New(env, "Expected arguments: (keyType: string, keyCode: number, keyName: string)").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    const std::string keyType = info[0].As<Napi::String>().Utf8Value();
    const int keyCode = info[1].As<Napi::Number>().Int32Value();
    if (keyCode < 0 || keyCode > 65535) {
        Napi::TypeError::New(env, "Invalid keyCode. Expected an integer between 0 and 65535").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    const std::string keyName = info[2].As<Napi::String>().Utf8Value();
    if (keyName.empty() || keyName.size() > 128) {
        Napi::TypeError::New(env, "Expected a non-empty keyName of at most 128 bytes").ThrowAsJavaScriptException();
        return env.Undefined();
    }
    try {
        const Binding binding = BuildBinding(keyType, keyCode, keyName);
        Owner().Monitor().SetBinding(binding);
        return Napi::Boolean::New(env, true);
    } catch (const std::exception& error) {
        ThrowNativeErrorWithOptionalCode(env, error.what());
        return env.Undefined();
    }
}

Napi::Value ClearBinding(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    try {
        Owner().Clear();
        return env.Undefined();
    } catch (const std::exception& error) {
        Napi::Error::New(env, std::string("Failed to clear push-to-talk binding: ") + error.what()).ThrowAsJavaScriptException();
        return env.Undefined();
    }
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
    exports.Set("configureLogger", Napi::Function::New(env, ConfigureLoggerNapi));
    exports.Set("setBinding", Napi::Function::New(env, SetBinding));
    exports.Set("clearBinding", Napi::Function::New(env, ClearBinding));
    exports.Set("onKeyEvent", Napi::Function::New(env, RegisterKeyEventCallback));
    return exports;
}

}

NODE_API_MODULE(linux_ptt_addon, Init)

#include <napi.h>
#include <windows.h>
#include <processthreadsapi.h>

namespace {

constexpr ULONG kHighQosControlMask =
    PROCESS_POWER_THROTTLING_EXECUTION_SPEED | PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION;

struct TargetProcess {
    HANDLE handle = nullptr;
    bool owned = false;
    ~TargetProcess() {
        if (owned && handle) CloseHandle(handle);
    }
};

bool OpenTarget(uint32_t pid, DWORD access, TargetProcess* target) {
    if (pid == GetCurrentProcessId()) {
        target->handle = GetCurrentProcess();
        target->owned = false;
        return true;
    }
    target->handle = OpenProcess(access, FALSE, pid);
    target->owned = target->handle != nullptr;
    return target->handle != nullptr;
}

bool ReadPid(const Napi::CallbackInfo& info, uint32_t* pid) {
    if (info.Length() < 1 || !info[0].IsNumber()) {
        Napi::TypeError::New(info.Env(), "pid must be a number").ThrowAsJavaScriptException();
        return false;
    }
    const double value = info[0].As<Napi::Number>().DoubleValue();
    if (value < 1 || value > 0xffffffffu || value != static_cast<double>(static_cast<uint32_t>(value))) {
        Napi::RangeError::New(info.Env(), "pid must be a positive uint32").ThrowAsJavaScriptException();
        return false;
    }
    *pid = static_cast<uint32_t>(value);
    return true;
}

Napi::Object Failure(Napi::Env env, const char* stage, DWORD errorCode) {
    Napi::Object result = Napi::Object::New(env);
    result.Set("ok", Napi::Boolean::New(env, false));
    result.Set("stage", Napi::String::New(env, stage));
    result.Set("errorCode", Napi::Number::New(env, static_cast<double>(errorCode)));
    return result;
}

Napi::Value PinHighQos(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    uint32_t pid = 0;
    if (!ReadPid(info, &pid)) return env.Null();
    TargetProcess target;
    if (!OpenTarget(pid, PROCESS_SET_INFORMATION | PROCESS_QUERY_LIMITED_INFORMATION, &target)) {
        return Failure(env, "open", GetLastError());
    }
    PROCESS_POWER_THROTTLING_STATE state{};
    state.Version = PROCESS_POWER_THROTTLING_CURRENT_VERSION;
    state.ControlMask = kHighQosControlMask;
    state.StateMask = 0;
    if (!SetProcessInformation(target.handle, ProcessPowerThrottling, &state, sizeof(state))) {
        return Failure(env, "set", GetLastError());
    }
    Napi::Object result = Napi::Object::New(env);
    result.Set("ok", Napi::Boolean::New(env, true));
    result.Set("controlMask", Napi::Number::New(env, static_cast<double>(state.ControlMask)));
    result.Set("stateMask", Napi::Number::New(env, static_cast<double>(state.StateMask)));
    return result;
}

Napi::Value ReadPowerThrottling(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    uint32_t pid = 0;
    if (!ReadPid(info, &pid)) return env.Null();
    TargetProcess target;
    if (!OpenTarget(pid, PROCESS_QUERY_LIMITED_INFORMATION, &target)) {
        return Failure(env, "open", GetLastError());
    }
    PROCESS_POWER_THROTTLING_STATE state{};
    state.Version = PROCESS_POWER_THROTTLING_CURRENT_VERSION;
    if (!GetProcessInformation(target.handle, ProcessPowerThrottling, &state, sizeof(state))) {
        return Failure(env, "get", GetLastError());
    }
    Napi::Object result = Napi::Object::New(env);
    result.Set("ok", Napi::Boolean::New(env, true));
    result.Set("controlMask", Napi::Number::New(env, static_cast<double>(state.ControlMask)));
    result.Set("stateMask", Napi::Number::New(env, static_cast<double>(state.StateMask)));
    return result;
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
    exports.Set("pinHighQos", Napi::Function::New(env, PinHighQos));
    exports.Set("readPowerThrottling", Napi::Function::New(env, ReadPowerThrottling));
    exports.Set("highQosControlMask", Napi::Number::New(env, static_cast<double>(kHighQosControlMask)));
    return exports;
}

}  // namespace

NODE_API_MODULE(process_qos_addon, Init)

#pragma once

#include <cstdint>
#include <napi.h>
#include <string>

struct CaptureLifecycleEvent {
    std::string state;
    std::string reason;
    uint32_t width = 0;
    uint32_t height = 0;
    uint64_t occurredAtMs = 0;
    std::string code;
    std::string operationHr;
    std::string removedReason;
    std::string stage;
    uint64_t captureIdentity = 0;
};

void InitCaptureLifecycleNotifier(Napi::Env env, Napi::Function jsCallback);
void ShutdownCaptureLifecycleNotifier();
bool IsCaptureLifecycleNotifierInitialized();
void NotifyCaptureLifecycleEvent(CaptureLifecycleEvent&& event);

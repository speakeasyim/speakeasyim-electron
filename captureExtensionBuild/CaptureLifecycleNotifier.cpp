#include "../native/shared_abi/OwnedBoundary.h"
#include "CaptureLifecycleNotifier.h"
#include "debug_log.h"

#include <atomic>
static RetainedOwnerFailure callbackFailure;
#include <mutex>
#include <new>
#include <utility>

namespace {
Napi::ThreadSafeFunction g_tsfn;
std::atomic<bool> g_initialized{false};
std::mutex g_lifecycleMutex;

struct JsCaptureLifecycleEvent {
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

    explicit JsCaptureLifecycleEvent(CaptureLifecycleEvent&& event)
        : state(std::move(event.state)),
          reason(std::move(event.reason)),
          width(event.width),
          height(event.height),
          occurredAtMs(event.occurredAtMs), code(std::move(event.code)),
          operationHr(std::move(event.operationHr)), removedReason(std::move(event.removedReason)),
          stage(std::move(event.stage)), captureIdentity(event.captureIdentity) {}
};
} // namespace

void InitCaptureLifecycleNotifier(Napi::Env env, Napi::Function jsCallback) {
    std::lock_guard<std::mutex> lock(g_lifecycleMutex);
    if (g_initialized.load(std::memory_order_acquire)) {
        g_initialized.store(false, std::memory_order_release);
        g_tsfn.Release();
    }

    g_tsfn = Napi::ThreadSafeFunction::New(
        env,
        jsCallback,
        "capture_lifecycle_tsfn",
        128,
        1,
        [](Napi::Env) noexcept {
            RunOwnedBoundary(callbackFailure, "capture-lifecycle-tsfn-finalizer", [&] {
            log_debug("CaptureLifecycleNotifier finalized");

            }, [](bool) noexcept { callbackFailure.Reset(); });
        }
    );

    g_initialized.store(true, std::memory_order_release);
    log_debug("CaptureLifecycleNotifier initialized with queue size 128");
}

void ShutdownCaptureLifecycleNotifier() {
    std::lock_guard<std::mutex> lock(g_lifecycleMutex);
    if (!g_initialized.load(std::memory_order_acquire)) {
        return;
    }

    try {
        log_debug("CaptureLifecycleNotifier: Shutting down");
        g_initialized.store(false, std::memory_order_release);
        g_tsfn.Release();
        log_debug("CaptureLifecycleNotifier: Shutdown complete");
    } catch (const std::exception& e) {
        log_debug("CaptureLifecycleNotifier: Exception during shutdown: " + std::string(e.what()));
    }
}

bool IsCaptureLifecycleNotifierInitialized() {
    return g_initialized.load(std::memory_order_acquire);
}

void NotifyCaptureLifecycleEvent(CaptureLifecycleEvent&& event) {
    std::lock_guard<std::mutex> lock(g_lifecycleMutex);
    if (!g_initialized.load(std::memory_order_acquire)) {
        return;
    }

    auto* eventCopy = new (std::nothrow) JsCaptureLifecycleEvent(std::move(event));
    if (!eventCopy) {
        log_debug("NotifyCaptureLifecycleEvent: Failed to allocate event copy.");
        return;
    }

    const napi_status status = g_tsfn.NonBlockingCall(
        eventCopy,
        [](Napi::Env env, Napi::Function jsCallback, JsCaptureLifecycleEvent* cppData) noexcept {
            RunOwnedBoundary(callbackFailure, "capture-lifecycle-tsfn-delivery", [&] {
                if (callbackFailure.Code() != 0) return;
            if (!cppData) {
                return;
            }

            Napi::HandleScope scope(env);
            Napi::Object payload = Napi::Object::New(env);
            payload.Set("code", cppData->code);
            payload.Set("operationHr", cppData->operationHr);
            payload.Set("removedReason", cppData->removedReason);
            payload.Set("stage", cppData->stage);
            payload.Set("captureIdentity", Napi::Number::New(env, static_cast<double>(cppData->captureIdentity)));
            payload.Set("state", Napi::String::New(env, cppData->state));
            payload.Set("reason", Napi::String::New(env, cppData->reason));
            payload.Set("width", Napi::Number::New(env, cppData->width));
            payload.Set("height", Napi::Number::New(env, cppData->height));
            payload.Set("occurredAtMs", Napi::Number::New(env, static_cast<double>(cppData->occurredAtMs)));


                jsCallback.Call({ payload });


            }, [cppData](bool completed) noexcept { (void)completed; delete cppData; });
        }
    );

    if (status != napi_ok) {
        log_debug("NotifyCaptureLifecycleEvent: Failed to queue lifecycle event. Status: " + std::to_string(status));
        delete eventCopy;
    }
}

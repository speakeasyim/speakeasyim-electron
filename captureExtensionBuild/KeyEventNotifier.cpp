#include "../native/shared_abi/OwnedBoundary.h"
#include "KeyEventNotifier.h"
#include "KeyDetector.h" // For KeyEvent definition
#include "debug_log.h"
#include <atomic>
static RetainedOwnerFailure callbackFailure;
#include <mutex>

static Napi::ThreadSafeFunction g_keyEventTsfn;
static std::atomic<bool> g_keyEventInitialized{false};
static std::mutex g_keyEventMutex;

// Helper struct to pass key event data to the TSFN callback
struct JsKeyEventData {
    KeyType keyType;
    int keyCode;
    KeyEventType eventType;
    uint64_t timestamp;

    // Constructor to copy from KeyEvent
    JsKeyEventData(const KeyEvent& event) :
        keyType(event.keyType),
        keyCode(event.keyCode),
        eventType(event.eventType),
        timestamp(event.timestamp) {}
};

void InitKeyEventNotifier(Napi::Env env, Napi::Function jsCallback) {
    std::lock_guard<std::mutex> lock(g_keyEventMutex);
    if (g_keyEventInitialized.load(std::memory_order_acquire)) {
        log_debug("KeyEventNotifier: Already initialized, skipping");
        return;
    }

    try {
        g_keyEventTsfn = Napi::ThreadSafeFunction::New(
            env,
            jsCallback,
            "key_event_tsfn",
            4096,
            1,
            [](Napi::Env) noexcept {
            RunOwnedBoundary(callbackFailure, "key-tsfn-finalizer", [&] {
                log_debug("KeyEventNotifier: ThreadSafeFunction finalizer called");

            }, [](bool) noexcept { callbackFailure.Reset(); });
        }
        );

        g_keyEventInitialized.store(true, std::memory_order_release);
        log_debug("KeyEventNotifier: Initialized successfully");
    } catch (const std::exception& e) {
        log_debug("KeyEventNotifier: Exception during initialization: " + std::string(e.what()));
        throw;
    }
}

void NotifyKeyEvent(const KeyEvent& event) {
    // Hold the mutex only long enough to snapshot and pin the TSFN; the
    // allocation and queue call run outside the lock (see FragmentNotifier).
    Napi::ThreadSafeFunction tsfn;
    {
        std::lock_guard<std::mutex> lock(g_keyEventMutex);
        if (!g_keyEventInitialized.load(std::memory_order_acquire)) {
            return;
        }
        tsfn = g_keyEventTsfn;
        if (tsfn.Acquire() != napi_ok) {
            return;
        }
    }

    JsKeyEventData* eventDataCopy = new (std::nothrow) JsKeyEventData(event);
    if (!eventDataCopy) {
        log_debug("KeyEventNotifier: Failed to allocate memory for JsKeyEventData");
        tsfn.Release();
        return;
    }

    LOG_HOTPATH("KeyEventNotifier: Queuing key event - type=" + std::to_string(static_cast<int>(eventDataCopy->keyType)) +
             ", code=" + std::to_string(eventDataCopy->keyCode) +
             ", event=" + std::to_string(static_cast<int>(eventDataCopy->eventType)));

    napi_status status = tsfn.NonBlockingCall(eventDataCopy,
        [](Napi::Env env, Napi::Function jsCallback, JsKeyEventData* cpp_data) noexcept {
            RunOwnedBoundary(callbackFailure, "key-tsfn-delivery", [&] {
                if (callbackFailure.Code() != 0) return;
        if (!cpp_data) {
            log_debug("KeyEventNotifier: Received null cpp_data in TSFN callback");
            return;
        }


            Napi::HandleScope scope(env); // Ensure NAPI objects are cleaned up
            Napi::Object jsEvent = Napi::Object::New(env);

            // Convert key type to string
            std::string typeStr;
            switch (cpp_data->keyType) {
                case KeyType::KEYBOARD_KEY:
                    typeStr = "keyboard";
                    break;
                case KeyType::MOUSE_BUTTON:
                    typeStr = "mouse";
                    break;
                default:
                    typeStr = "unknown";
                    break;
            }
            jsEvent.Set("type", Napi::String::New(env, typeStr));

            // Set key code
            jsEvent.Set("code", Napi::Number::New(env, cpp_data->keyCode));

            // Convert event type to string
            std::string eventStr;
            switch (cpp_data->eventType) {
                case KeyEventType::KEY_DOWN:
                    eventStr = "down";
                    break;
                case KeyEventType::KEY_UP:
                    eventStr = "up";
                    break;
                default:
                    eventStr = "unknown";
                    break;
            }
            jsEvent.Set("event", Napi::String::New(env, eventStr));

            // Set timestamp
            jsEvent.Set("timestamp", Napi::Number::New(env, static_cast<double>(cpp_data->timestamp)));

            // Call the JavaScript callback
            jsCallback.Call({jsEvent});

            LOG_HOTPATH("KeyEventNotifier: Successfully notified JS callback");



        // Clean up the heap-allocated data


            }, [cpp_data](bool completed) noexcept { (void)completed; delete cpp_data; });
        });

    if (status != napi_ok) {
        log_debug("KeyEventNotifier: Failed to queue TSFN call. Status: " + std::to_string(status));
        delete eventDataCopy; // Clean up if the call failed to queue
    }
    tsfn.Release();
}

void ShutdownKeyEventNotifier() {
    std::lock_guard<std::mutex> lock(g_keyEventMutex);
    if (g_keyEventInitialized.load(std::memory_order_acquire)) {
        try {
            log_debug("KeyEventNotifier: Shutting down");
            g_keyEventInitialized.store(false, std::memory_order_release);
            g_keyEventTsfn.Release();
            log_debug("KeyEventNotifier: Shutdown complete");
        } catch (const std::exception& e) {
            log_debug("KeyEventNotifier: Exception during shutdown: " + std::string(e.what()));
        }
    }
}

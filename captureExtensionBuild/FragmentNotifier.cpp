#include "../native/shared_abi/OwnedBoundary.h"
#include "FragmentNotifier.h"
#include "debug_log.h"
#include <chrono>  // for fragment notify FPS logging
static RetainedOwnerFailure callbackFailure;
#include <vector>  // For std::vector in JsPacketData
#include <atomic>
#include <mutex>

static Napi::ThreadSafeFunction g_tsfn;
static std::atomic<bool> g_initialized{false};
static std::mutex g_fragmentMutex;

// Telemetry counters for monitoring queue health
static std::atomic<uint64_t> g_packetsQueued{0};
static std::atomic<uint64_t> g_packetsDropped{0};
static std::atomic<uint64_t> g_lastDropLogTime{0};

// Helper struct to pass data to the TSFN callback
struct JsPacketData {
    StreamPacketType type;
    std::shared_ptr<std::vector<uint8_t>> data_payload;
    uint64_t timestamp;
    uint64_t duration;
    uint64_t enqueuedAtMs;
    bool isKeyFrame;
    uint32_t width;
    uint32_t height;
    uint32_t branchIndex;

    JsPacketData(StreamPacket&& packet) :
        type(packet.type),
        data_payload(std::move(packet.data)),
        timestamp(packet.timestamp),
        duration(packet.duration),
        enqueuedAtMs(static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count())),
        isKeyFrame(packet.isKeyFrame),
        width(packet.width),
        height(packet.height),
        branchIndex(packet.branchIndex) {}
};

void InitFragmentNotifier(Napi::Env env, Napi::Function jsCallback) {
    std::lock_guard<std::mutex> lock(g_fragmentMutex);
    if (g_initialized.load(std::memory_order_acquire)) {
        // Release previous TSFN so we can bind a new JS callback.
        g_initialized.store(false, std::memory_order_release);
        g_tsfn.Release();
    }

    // Reset telemetry counters
    g_packetsQueued = 0;
    g_packetsDropped = 0;
    g_lastDropLogTime = 0;

    // Queue size set to 512 to support up to 120fps capture
    // At 120fps + audio (~163 packets/sec), this gives ~3 seconds of buffer
    g_tsfn = Napi::ThreadSafeFunction::New(
        env,
        jsCallback,
        "packet_ready_tsfn",
        512,
        1,
        [](Napi::Env) noexcept {
            RunOwnedBoundary(callbackFailure, "packet-tsfn-finalizer", [&] {
            log_debug("FragmentNotifier finalized");

            }, [](bool) noexcept { callbackFailure.Reset(); });
        }
    );

    g_initialized.store(true, std::memory_order_release);
    log_debug("FragmentNotifier initialized with queue size 512");
}

void NotifyPacketReady(StreamPacket&& packet) {
    // Hold the mutex only long enough to snapshot and pin the TSFN. Acquire()
    // keeps the TSFN alive until the matching Release() below, so allocation and
    // the queue call run without serializing unrelated packet producers.
    Napi::ThreadSafeFunction tsfn;
    {
        std::lock_guard<std::mutex> lock(g_fragmentMutex);
        if (!g_initialized.load(std::memory_order_acquire)) {
            return;
        }
        tsfn = g_tsfn;
        if (tsfn.Acquire() != napi_ok) {
            return;
        }
    }

    // Create a heap-allocated JsPacketData, moving the packet data to avoid copy.
    // The TSFN callback (lambda) will be responsible for deleting it.
    JsPacketData* packetDataCopy = new (std::nothrow) JsPacketData(std::move(packet));
    if (!packetDataCopy) {
        log_debug("NotifyPacketReady: Failed to allocate memory for JsPacketData.");
        tsfn.Release();
        return;
    }

    LOG_HOTPATH("NotifyPacketReady: Queuing packet type " + std::to_string(static_cast<int>(packetDataCopy->type)) + ", size " + std::to_string(packetDataCopy->data_payload ? packetDataCopy->data_payload->size() : 0));

    napi_status status = tsfn.NonBlockingCall(packetDataCopy,
        [](Napi::Env env, Napi::Function jsCallback, JsPacketData* cpp_data) noexcept {
            RunOwnedBoundary(callbackFailure, "packet-tsfn-delivery", [&] {
                if (callbackFailure.Code() != 0) { ++g_packetsDropped; return; }
        if (!cpp_data) return; // Should not happen if allocation succeeded

        Napi::HandleScope scope(env); // Ensure NAPI objects are cleaned up
        Napi::Object jsPacket = Napi::Object::New(env);

        std::string typeStr;
        switch (cpp_data->type) {
            case StreamPacketType::VideoNalUnit:
                typeStr = "video";
                break;
            case StreamPacketType::AudioAacPacket:
                typeStr = "audio";
                break;
            // Config types are not expected to be pushed as individual "packets" here,
            // they are retrieved via getInitializationSegment.
            case StreamPacketType::VideoConfig:
            case StreamPacketType::AudioConfig:
            default:
                // Config packets (VideoConfig, AudioConfig) are handled by getInitializationSegment
                // and are not expected to be sent as individual packets through this notification mechanism.
                // Any other type would also be unexpected here.
                typeStr = "unknown";
                break;
        }
        jsPacket.Set("type", Napi::String::New(env, typeStr));

        uint64_t timestamp_us = cpp_data->timestamp / 10;
        uint64_t duration_us = cpp_data->duration / 10;

        jsPacket.Set("timestampUs", Napi::Number::New(env, static_cast<double>(timestamp_us)));
        jsPacket.Set("durationUs", Napi::Number::New(env, static_cast<double>(duration_us)));
        jsPacket.Set("enqueuedAtMs", Napi::Number::New(env, static_cast<double>(cpp_data->enqueuedAtMs)));
        jsPacket.Set("isKeyFrame", Napi::Boolean::New(env, cpp_data->isKeyFrame));
        jsPacket.Set("width", Napi::Number::New(env, cpp_data->width));
        jsPacket.Set("height", Napi::Number::New(env, cpp_data->height));
        jsPacket.Set("branchIndex", Napi::Number::New(env, cpp_data->branchIndex));
        jsPacket.Set("temporalIndex", env.Null());

        if (cpp_data->data_payload && !cpp_data->data_payload->empty()) {
            // V8 must own its Buffer backing store in this addon path, so we still copy into JS.
            // The shared_ptr only removes the extra native clone between queueing and TSFN delivery.
            jsPacket.Set("payload", Napi::Buffer<uint8_t>::Copy(
                env,
                cpp_data->data_payload->data(),
                cpp_data->data_payload->size()
            ));
        } else {
            jsPacket.Set("payload", Napi::Buffer<uint8_t>::New(env, 0));
        }


             jsCallback.Call({jsPacket});


            }, [cpp_data](bool completed) noexcept { if (!completed) ++g_packetsDropped; delete cpp_data; });
        });

    if (status == napi_ok) {
        g_packetsQueued++;
    } else {
        // Queue full or other error - track dropped packet
        g_packetsDropped++;

        // Rate-limit drop logging to avoid log spam (log at most once per second)
        auto now = std::chrono::steady_clock::now().time_since_epoch().count();
        auto lastLog = g_lastDropLogTime.load();
        if (now - lastLog > 1000000000) { // 1 second in nanoseconds
            g_lastDropLogTime = now;
            log_debug("NotifyPacketReady: Queue full - dropped packet. Status: " + std::to_string(status) +
                      ", Total dropped: " + std::to_string(g_packetsDropped.load()) +
                      ", Total queued: " + std::to_string(g_packetsQueued.load()));
        }

        delete packetDataCopy; // Clean up if the call failed to queue
    }
    tsfn.Release();
}

void ShutdownFragmentNotifier() {
    std::lock_guard<std::mutex> lock(g_fragmentMutex);
    if (g_initialized.load(std::memory_order_acquire)) {
        try {
            log_debug("FragmentNotifier: Shutting down");
            g_initialized.store(false, std::memory_order_release);
            g_tsfn.Release();
            log_debug("FragmentNotifier: Shutdown complete");
        } catch (const std::exception& e) {
            log_debug("FragmentNotifier: Exception during shutdown: " + std::string(e.what()));
        }
    }
}

bool IsFragmentNotifierInitialized() {
    return g_initialized.load(std::memory_order_acquire);
}

// Telemetry getters for external monitoring
uint64_t GetPacketsQueued() { return g_packetsQueued.load(); }
uint64_t GetPacketsDropped() { return g_packetsDropped.load(); }

#include "../native/shared_abi/OwnedBoundary.h"
#include "AudioSamplesNotifier.h"
#include <stdexcept>
static RetainedOwnerFailure callbackFailure;
#include "NativeSinkRegistry.h"
#include "CaptureMetrics.h"
#include "debug_log.h"
#include <chrono>
#include <memory>
#include <vector>
#include <array>
#include <atomic>
#include <mutex>

static Napi::ThreadSafeFunction g_audioTsfn;
static std::atomic<bool> g_audioInitialized{false};
static std::mutex g_audioMutex;

// Telemetry counters for monitoring queue health
static std::atomic<uint64_t> g_audioSamplesQueued{0};
static std::atomic<uint64_t> g_audioSamplesDropped{0};
static std::atomic<uint64_t> g_audioLastDropLogTime{0};

// Native-sink audio feed result logging: transitions log immediately, a
// sustained non-accepted state logs once per second (mirrors the video-side
// logging in CInMemoryByteStream::LogSinkVideoFeedResult).
static std::atomic<int32_t> g_audioSinkLastResult{0};
static std::atomic<int64_t> g_audioSinkLastLogUs{0};
static std::atomic<uint32_t> g_audioSinkNonAcceptedSinceLog{0};
static std::atomic<uint64_t> g_audioSinkNonAcceptedTotal{0};

static std::string DescribeAudioSinkFeedResult(int32_t feedResult) {
    switch (feedResult) {
        case kSpeakeasyFeedAccepted: return "accepted";
        case kSpeakeasyFeedRejected: return "rejected";
        case kSpeakeasyFeedSinkGone: return "sinkGone";
        default: return "unknown(" + std::to_string(feedResult) + ")";
    }
}

static void LogSinkAudioFeedResult(int32_t feedResult) {
    const int32_t prevResult = g_audioSinkLastResult.exchange(feedResult, std::memory_order_relaxed);
    const int64_t nowUs = std::chrono::duration_cast<std::chrono::microseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count();
    if (feedResult == kSpeakeasyFeedAccepted) {
        if (prevResult != kSpeakeasyFeedAccepted) {
            log_debug("[NativeSink] Audio feed recovered: accepted (was " + DescribeAudioSinkFeedResult(prevResult) +
                      ", " + std::to_string(g_audioSinkNonAcceptedSinceLog.exchange(0, std::memory_order_relaxed)) +
                      " non-accepted since last log, total non-accepted " +
                      std::to_string(g_audioSinkNonAcceptedTotal.load(std::memory_order_relaxed)) + ")");
            g_audioSinkLastLogUs.store(nowUs, std::memory_order_relaxed);
        }
        return;
    }

    g_audioSinkNonAcceptedTotal.fetch_add(1, std::memory_order_relaxed);
    const uint32_t nonAcceptedSinceLog = g_audioSinkNonAcceptedSinceLog.fetch_add(1, std::memory_order_relaxed) + 1;
    const bool transition = prevResult != feedResult;
    if (transition) {
        g_audioSinkLastLogUs.store(nowUs, std::memory_order_relaxed);
    } else {
        int64_t lastLogUs = g_audioSinkLastLogUs.load(std::memory_order_relaxed);
        if (nowUs - lastLogUs < 1000000 ||
            !g_audioSinkLastLogUs.compare_exchange_strong(lastLogUs, nowUs, std::memory_order_relaxed)) {
            return;
        }
    }
    log_debug("[NativeSink] Audio feed " + DescribeAudioSinkFeedResult(feedResult) +
              (transition ? " (was " + DescribeAudioSinkFeedResult(prevResult) + ")" : "") +
              ": " + std::to_string(nonAcceptedSinceLog) + " non-accepted since last log, total " +
              std::to_string(g_audioSinkNonAcceptedTotal.load(std::memory_order_relaxed)));
    g_audioSinkNonAcceptedSinceLog.store(0, std::memory_order_relaxed);
}

// Capacity-retaining pool for PCM payload vectors so per-callback heap churn is
// avoided while raw audio metering is active. Intentionally leaked: payload
// releases can run during static destruction at process exit.
namespace {
class PcmBufferPool {
public:
    std::shared_ptr<std::vector<int16_t>> Acquire(const int16_t* data, size_t count) {
        std::unique_ptr<std::vector<int16_t>> buffer;
        {
            std::lock_guard<OwnedSettlementMutex> lock(m_mutex);
            if (m_count != 0) buffer = std::move(m_pool[--m_count]);
        }
        if (!buffer) {
            buffer = std::make_unique<std::vector<int16_t>>();
        }
        buffer->assign(data, data + count);
        std::vector<int16_t>* raw = buffer.release();
        return std::shared_ptr<std::vector<int16_t>>(raw, [this](std::vector<int16_t>* released) noexcept {
            RunOwnedBoundary(m_releaseFailure, "pcm-buffer-release", [&] { ReleaseBuffer(released); }, OwnedBoundaryCompletion{});
        });
    }

private:
    void ReleaseBuffer(std::vector<int16_t>* released) noexcept {
        if (!released) {
            return;
        }
        std::lock_guard<OwnedSettlementMutex> lock(m_mutex);
        if (m_count < kMaxPooledBuffers) {
            m_pool[m_count++].reset(released);
        } else {
            delete released;
        }
    }

    static constexpr size_t kMaxPooledBuffers = 16;
    OwnedSettlementMutex m_mutex;
    std::array<std::unique_ptr<std::vector<int16_t>>, kMaxPooledBuffers> m_pool{};
    size_t m_count = 0;
    RetainedOwnerFailure m_releaseFailure;
};

PcmBufferPool* const g_pcmBufferPool = new PcmBufferPool();
}

// Helper struct to pass audio data to the TSFN callback
struct JsAudioSampleData {
    std::shared_ptr<std::vector<int16_t>> samples;
    int64_t timestampUs;
    uint64_t enqueuedAtMs;
    int channels;
    int sampleRate;

    JsAudioSampleData(const int16_t* data, size_t count, int64_t ts, int ch, int rate)
        : samples(g_pcmBufferPool->Acquire(data, count))
        , timestampUs(ts)
        , enqueuedAtMs(static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count()))
        , channels(ch)
        , sampleRate(rate) {}
};

void InitAudioSamplesNotifier(Napi::Env env, Napi::Function jsCallback) {
    std::lock_guard<std::mutex> lock(g_audioMutex);
    if (g_audioInitialized.load(std::memory_order_acquire)) {
        // Release previous TSFN so we can bind a new JS callback.
        g_audioInitialized.store(false, std::memory_order_release);
        g_audioTsfn.Release();
    }

    // Reset telemetry counters
    g_audioSamplesQueued = 0;
    g_audioSamplesDropped = 0;
    g_audioLastDropLogTime = 0;

    g_audioTsfn = Napi::ThreadSafeFunction::New(
        env,
        jsCallback,
        "audio_samples_tsfn",
        256,
        1,
        [](Napi::Env) noexcept {
            RunOwnedBoundary(callbackFailure, "audio-tsfn-finalizer", [&] {
            log_debug("AudioSamplesNotifier finalized");

            }, [](bool) noexcept { callbackFailure.Reset(); });
        }
    );

    g_audioInitialized.store(true, std::memory_order_release);
    log_debug("AudioSamplesNotifier initialized with queue size 256");
}

void ShutdownAudioSamplesNotifier() {
    std::lock_guard<std::mutex> lock(g_audioMutex);
    if (g_audioInitialized.load(std::memory_order_acquire)) {
        try {
            log_debug("AudioSamplesNotifier: Shutting down");
            g_audioInitialized.store(false, std::memory_order_release);
            g_audioTsfn.Release();
            log_debug("AudioSamplesNotifier: Shutdown complete");
        } catch (const std::exception& e) {
            log_debug("AudioSamplesNotifier: Exception during shutdown: " + std::string(e.what()));
        }
    }
}

void NotifyAudioSamplesReady(
    const int16_t* samples,
    size_t sampleCount,
    int64_t timestampUs,
    int channels,
    int sampleRate
) {
    // Native sink path: feed PCM straight into the mediasoup sender addon
    // in-process. The pointer is only valid for the duration of the call;
    // the sender copies synchronously into its audio queue.
    if (auto registration = NativeSinkRegistry::CurrentRegistration()) {
        auto sink = NativeSinkRegistry::Admit(registration);
        if (!sink) return;
        if (!sink->feedAudio) throw std::logic_error("native audio sink is missing its feed callback");
        SpeakeasyNativeAudioFrame frame{};
        frame.samples = samples;
        frame.sampleCount = sampleCount;
        frame.timestampUs = timestampUs;
        frame.channels = channels;
        frame.sampleRate = sampleRate;
        const int32_t feedResult = sink->feedAudio(sink->ctx, &frame);
        CaptureMetrics::GetInstance().RecordSinkAudioFeedResult(feedResult);
        LogSinkAudioFeedResult(feedResult);
        return;
    }

    // Hold the mutex only long enough to snapshot and pin the TSFN; the sample
    // copy and queue call run outside the lock (see FragmentNotifier).
    Napi::ThreadSafeFunction tsfn;
    {
        std::lock_guard<std::mutex> lock(g_audioMutex);
        if (!g_audioInitialized.load(std::memory_order_acquire)) {
            return;
        }
        tsfn = g_audioTsfn;
        if (tsfn.Acquire() != napi_ok) {
            return;
        }
    }

    // Create a heap-allocated struct with copied sample data
    JsAudioSampleData* audioData = new (std::nothrow) JsAudioSampleData(
        samples, sampleCount, timestampUs, channels, sampleRate
    );
    if (!audioData) {
        log_debug("NotifyAudioSamplesReady: Failed to allocate memory");
        tsfn.Release();
        return;
    }

    napi_status status = tsfn.NonBlockingCall(audioData,
        [](Napi::Env env, Napi::Function jsCallback, JsAudioSampleData* data) noexcept {
            RunOwnedBoundary(callbackFailure, "audio-tsfn-delivery", [&] {
                if (callbackFailure.Code() != 0) { ++g_audioSamplesDropped; return; }
            if (!data) return;

            Napi::HandleScope scope(env);
            Napi::Object jsAudio = Napi::Object::New(env);

            const std::vector<int16_t>& samples = *data->samples;
            jsAudio.Set("type", Napi::String::New(env, "pcm"));
            jsAudio.Set("timestampUs", Napi::Number::New(env, static_cast<double>(data->timestampUs)));
            jsAudio.Set("enqueuedAtMs", Napi::Number::New(env, static_cast<double>(data->enqueuedAtMs)));
            jsAudio.Set("channels", Napi::Number::New(env, data->channels));
            jsAudio.Set("sampleRate", Napi::Number::New(env, data->sampleRate));
            jsAudio.Set("sampleCount", Napi::Number::New(env, static_cast<double>(samples.size())));

            // Create ArrayBuffer with sample data (int16 samples)
            // Note: samples.size() is count of int16_t values, multiply by 2 for bytes
            size_t byteLength = samples.size() * sizeof(int16_t);
            Napi::ArrayBuffer arrayBuffer = Napi::ArrayBuffer::New(env, byteLength);
            memcpy(arrayBuffer.Data(), samples.data(), byteLength);

            // Create Int16Array view over the ArrayBuffer
            Napi::Int16Array int16Array = Napi::Int16Array::New(env, samples.size(), arrayBuffer, 0);
            jsAudio.Set("samples", int16Array);


                jsCallback.Call({jsAudio});


            }, [data](bool completed) noexcept { if (!completed) ++g_audioSamplesDropped; delete data; });
        }
    );

    if (status == napi_ok) {
        g_audioSamplesQueued++;
    } else {
        // Queue full or other error - track dropped samples
        g_audioSamplesDropped++;

        // Rate-limit drop logging to once per second
        auto now = std::chrono::steady_clock::now().time_since_epoch().count();
        auto lastLog = g_audioLastDropLogTime.load();
        if (now - lastLog > 1000000000) { // 1 second in nanoseconds
            g_audioLastDropLogTime = now;
            log_debug("NotifyAudioSamplesReady: Queue full - dropped audio. Status: " +
                      std::to_string(status) +
                      ", Total dropped: " + std::to_string(g_audioSamplesDropped.load()) +
                      ", Total queued: " + std::to_string(g_audioSamplesQueued.load()));
        }

        delete audioData;
    }
    tsfn.Release();
}

uint64_t GetAudioSamplesQueued() { return g_audioSamplesQueued.load(); }
uint64_t GetAudioSamplesDropped() { return g_audioSamplesDropped.load(); }

#include <napi.h>

#include "speakeasy_native_sink_abi.h"
#include "LinuxCaptureConfig.h"
#include "LinuxHardwareProvider.h"
#include "NativeSinkBridge.h"

#include <gst/app/gstappsink.h>
#include <gst/gst.h>
#include <gst/video/video-event.h>

#include <algorithm>
#include <atomic>
#include <array>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdint>
#include <cstring>
#include <limits>
#include <memory>
#include <mutex>
#include <sstream>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace {

constexpr uint32_t kAudioClipThreshold = 32760;
constexpr size_t kMaxVideoBridgeBranches = 16;
constexpr size_t kVideoTsfnQueueLimit = 512;
constexpr size_t kAudioTsfnQueueLimit = 256;
constexpr uint64_t kFirstVideoFrameWatchdogTimeoutMs = 10000;
constexpr uint64_t kDefaultGstStateChangeTimeoutMs = 5000;
constexpr uint64_t kX11VideoGstStateChangeTimeoutMs = 2000;

struct VideoPacket {
    std::vector<uint8_t> payload;
    uint64_t timestampUs = 0;
    uint64_t rawPtsUs = 0;
    uint64_t rawDtsUs = 0;
    uint64_t durationUs = 0;
    uint64_t enqueuedAtMs = 0;
    int width = 0;
    int height = 0;
    int branchIndex = 0;
    int temporalIndex = 0;
    bool isKeyFrame = false;
};

struct AudioPacket {
    std::vector<int16_t> samples;
    uint64_t timestampUs = 0;
    uint64_t rawPtsUs = 0;
    uint64_t rawDtsUs = 0;
    uint64_t durationUs = 0;
    uint64_t enqueuedAtMs = 0;
    int channels = 2;
    int sampleRate = 48000;
    uint64_t nonZeroSamples = 0;
    uint64_t absoluteSampleSum = 0;
    uint32_t peakAbsoluteSample = 0;
    uint64_t clippedSamples = 0;
};


struct AudioSourceStats {
    uint32_t pipeWireTargetObject = 0;
    uint32_t pipeWireNodeId = 0;
    uint32_t pipeWireObjectSerial = 0;
    uint32_t processId = 0;
    std::string applicationName;
    std::string processBinary;
    std::string nodeName;
    std::string mediaName;
    std::string targetObject;
    uint64_t samplesCaptured = 0;
    uint64_t packetsCaptured = 0;
    uint64_t nonZeroSamplesCaptured = 0;
    uint64_t absoluteSampleSum = 0;
    uint32_t peakAbsoluteSample = 0;
    uint64_t clippedSamplesCaptured = 0;
    uint64_t silentPackets = 0;
    uint64_t consecutiveSilentPackets = 0;
    uint64_t maxConsecutiveSilentPackets = 0;
    uint64_t lastPacketAtMs = 0;
    uint64_t lastNonZeroAtMs = 0;
    uint64_t lastNonZeroSamples = 0;
    uint64_t lastAbsoluteSampleSum = 0;
    uint32_t lastPeakAbsoluteSample = 0;
    uint64_t lastClippedSamples = 0;
    std::string caps;
};

struct AudioProbeSinkContext {
    size_t sourceIndex = 0;
};

struct LifecycleEvent {
    std::string state;
    std::string reason;
    int width = 0;
    int height = 0;
};


struct VideoBranchStats {
    int branchIndex = 0;
    int width = 0;
    int height = 0;
    int targetFps = 0;
    int appliedBitrate = 0;
    int appliedMaxBitrate = 0;
    uint64_t droppedFrames = 0;
    uint64_t duplicateFrames = 0;
    uint64_t rawFrames = 0;
    uint64_t encodedFrames = 0;
    uint64_t keyframes = 0;
    uint64_t bytesEncoded = 0;
    uint64_t bridgeQueuedPackets = 0;
    uint64_t bridgeDroppedPackets = 0;
    uint64_t bridgeSuppressedDeltaPackets = 0;
    uint64_t bridgeKeyframeRecoveryRequests = 0;
    uint64_t hardwareKeyframeRequestsAccepted = 0;
    uint64_t hardwareKeyframeRequestsFailed = 0;
    uint64_t lastHardwareKeyframeRequestAtMs = 0;
    uint64_t lastHardwareKeyframeAtMs = 0;
    uint64_t maxHardwareKeyframeRecoveryLatencyMs = 0;
    uint64_t firstFrameAtMs = 0;
    uint64_t lastFrameAtMs = 0;
    std::array<uint64_t, 4> temporalFrameCounts{};
};


struct HardwareSourcePipeline {
    std::string segment;
    std::string sourceMemoryFeature;
    bool dmaBufNegotiated = false;
};

struct VideoSinkContext {
    int branchIndex = 0;
    int width = 0;
    int height = 0;
    int fps = 0;
};

std::mutex g_mutex;
std::mutex g_capsMutex;
std::atomic<bool> g_isCapturing{false};
std::atomic<bool> g_busThreadRunning{false};
std::atomic<bool> g_firstVideoFrameObserved{false};
std::thread g_busThread;
GstElement* g_videoPipeline = nullptr;
GstElement* g_audioPipeline = nullptr;
GstElement* g_audioSink = nullptr;
linuxcapture::CaptureConfig g_activeVideoConfig;
std::vector<std::unique_ptr<VideoSinkContext>> g_videoSinkContexts;
std::vector<std::unique_ptr<AudioProbeSinkContext>> g_audioProbeSinkContexts;
std::mutex g_audioSourceStatsMutex;
std::vector<AudioSourceStats> g_audioSourceStats;
std::mutex g_hardwareStatsMutex;
std::vector<VideoBranchStats> g_hardwareBranchStats;
int g_width = 0;
int g_height = 0;
uint64_t g_framesCaptured = 0;
uint64_t g_framesEncoded = 0;
uint64_t g_keyframesEncoded = 0;
uint64_t g_deltaFramesEncoded = 0;
uint64_t g_cpuMappedVideoFrames = 0;
uint64_t g_audioSamplesCaptured = 0;
uint64_t g_audioPacketsCaptured = 0;
uint64_t g_audioNonZeroSamplesCaptured = 0;
uint64_t g_audioAbsoluteSampleSum = 0;
uint32_t g_audioPeakAbsoluteSample = 0;
uint64_t g_audioClippedSamplesCaptured = 0;
uint64_t g_audioSilentPackets = 0;
uint64_t g_audioConsecutiveSilentPackets = 0;
uint64_t g_audioMaxConsecutiveSilentPackets = 0;
uint64_t g_audioLastPacketAtMs = 0;
uint64_t g_audioLastNonZeroAtMs = 0;
uint64_t g_audioLastNonZeroSamples = 0;
uint64_t g_audioLastAbsoluteSampleSum = 0;
uint32_t g_audioLastPeakAbsoluteSample = 0;
uint64_t g_audioLastClippedSamples = 0;
uint64_t g_sessionClockOriginUs = 0;
uint64_t g_firstVideoTimestampUs = 0;
uint64_t g_lastVideoTimestampUs = 0;
uint64_t g_firstAudioTimestampUs = 0;
uint64_t g_lastAudioTimestampUs = 0;
uint64_t g_videoBridgeQueuedPackets = 0;
uint64_t g_videoBridgeDroppedPackets = 0;
uint64_t g_videoBridgeSuppressedDeltaPackets = 0;
uint64_t g_audioBridgeQueuedPackets = 0;
uint64_t g_audioBridgeDroppedPackets = 0;

// Native sink: direct C-ABI handoff to the mediasoup sender addon loaded in
// this process. Attach/Detach run on the Node main thread; snapshots run on
// GStreamer streaming threads.
linuxcapture::NativeSinkBridge g_nativeSinkBridge;
uint64_t g_gstBusErrors = 0;
uint64_t g_gstBusEos = 0;
uint64_t g_openH264Errors = 0;
uint64_t g_captureWatchdogErrors = 0;
std::string g_selectedVideoEncoder;
std::string g_videoPipelineDescription;
std::string g_audioPipelineDescription;
std::string g_lastVideoCaps;
std::string g_lastAudioCaps;
std::string g_lastGstBusError;
std::string g_lastOpenH264Error;
std::string g_lastCaptureWatchdogError;
std::vector<linuxcapture::ProviderProbeReport> g_providerProbeReports;
std::string g_selectedProvider;
std::string g_encoderProvider;
std::string g_providerTier = "hardware-pending";
bool g_isHardwareEncoder = false;
bool g_isDegradedCpuFallback = false;
bool g_hardwareTransportSatisfied = false;
bool g_hardwareSimulcastFpsSatisfied = false;
bool g_dmaBufNegotiated = false;
linuxcapture::GStreamerHardwareEncoderProfile g_activeHardwareProfile;
std::string g_hardwareParityMode = "none";
std::string g_sourceMemoryFeature = "SystemMemory";
std::string g_encoderInputMemoryFeature = "SystemMemoryI420";
std::string g_temporalMetadataSource = "missing";
bool g_firstVideoFrameWatchdogEnabled = false;
bool g_firstVideoFrameWatchdogTripped = false;
uint64_t g_firstVideoFrameWatchdogStartedAtMs = 0;
uint64_t g_firstVideoFrameWatchdogTimeoutMs = kFirstVideoFrameWatchdogTimeoutMs;
Napi::ThreadSafeFunction g_fragmentCallback;
Napi::ThreadSafeFunction g_audioCallback;
Napi::ThreadSafeFunction g_lifecycleCallback;
std::array<std::atomic<bool>, kMaxVideoBridgeBranches> g_videoBridgeNeedsKeyframeRecovery{};
std::array<std::atomic<uint64_t>, kMaxVideoBridgeBranches> g_videoBridgeQueuedByBranch{};
std::array<std::atomic<uint64_t>, kMaxVideoBridgeBranches> g_videoBridgeDroppedByBranch{};
std::array<std::atomic<uint64_t>, kMaxVideoBridgeBranches> g_videoBridgeSuppressedDeltaByBranch{};
std::array<std::atomic<uint64_t>, kMaxVideoBridgeBranches> g_videoBridgeKeyframeRecoveryByBranch{};
std::array<std::atomic<uint64_t>, kMaxVideoBridgeBranches> g_hardwareSyntheticTemporalSequenceByBranch{};

uint64_t NowMs()
{
    return static_cast<uint64_t>(
        std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()
        ).count()
    );
}

void LogCaptureStage(const std::string& stage)
{
    const uint64_t nowMs = NowMs();
    std::fprintf(
        stderr,
        "[linux_capture_stage] pid=%ld t=%llu stage=%s\n",
        static_cast<long>(getpid()),
        static_cast<unsigned long long>(nowMs),
        stage.c_str()
    );
    std::fflush(stderr);

    FILE* file = std::fopen("/tmp/linux-capture-debug.log", "a");
    if (!file) {
        return;
    }
    std::fprintf(
        file,
        "[linux_capture_stage] pid=%ld t=%llu stage=%s\n",
        static_cast<long>(getpid()),
        static_cast<unsigned long long>(nowMs),
        stage.c_str()
    );
    std::fclose(file);
}

uint64_t NowUs()
{
    return static_cast<uint64_t>(g_get_monotonic_time());
}

struct BufferTiming {
    uint64_t rawPtsUs = 0;
    uint64_t rawDtsUs = 0;
    uint64_t timestampUs = 0;
    uint64_t durationUs = 0;
};

uint64_t GstElementBaseTimeUs(GstElement* element)
{
    if (!element) {
        return 0;
    }
    const GstClockTime baseTime = gst_element_get_base_time(element);
    if (baseTime == GST_CLOCK_TIME_NONE || !GST_CLOCK_TIME_IS_VALID(baseTime)) {
        return 0;
    }
    return static_cast<uint64_t>(baseTime / GST_USECOND);
}

uint64_t NormalizePipelineTimestampUs(GstElement* pipeline, uint64_t rawTimestampUs)
{
    const uint64_t pipelineBaseTimeUs = GstElementBaseTimeUs(pipeline);
    if (pipelineBaseTimeUs > 0 && g_sessionClockOriginUs > 0) {
        const uint64_t absoluteTimestampUs = pipelineBaseTimeUs + rawTimestampUs;
        if (absoluteTimestampUs >= g_sessionClockOriginUs) {
            return absoluteTimestampUs - g_sessionClockOriginUs;
        }
    }
    return rawTimestampUs;
}

uint64_t FallbackVideoDurationUs(int fps)
{
    return fps > 0
        ? static_cast<uint64_t>(std::llround(1000000.0 / static_cast<double>(fps)))
        : 0;
}

uint64_t FallbackAudioDurationUs(size_t sampleCount, int channels, int sampleRate)
{
    if (sampleCount == 0 || channels <= 0 || sampleRate <= 0) {
        return 0;
    }
    const double frames = static_cast<double>(sampleCount) / static_cast<double>(channels);
    return static_cast<uint64_t>(std::llround((frames * 1000000.0) / static_cast<double>(sampleRate)));
}

BufferTiming ReadBufferTiming(
    GstBuffer* buffer,
    GstElement* pipeline,
    uint64_t fallbackDurationUs)
{
    BufferTiming timing;
    timing.rawPtsUs = GST_BUFFER_PTS_IS_VALID(buffer)
        ? static_cast<uint64_t>(GST_BUFFER_PTS(buffer) / GST_USECOND)
        : 0;
    timing.rawDtsUs = GST_BUFFER_DTS_IS_VALID(buffer)
        ? static_cast<uint64_t>(GST_BUFFER_DTS(buffer) / GST_USECOND)
        : 0;

    const uint64_t selectedRawTimestampUs = timing.rawPtsUs > 0
        ? timing.rawPtsUs
        : (timing.rawDtsUs > 0 ? timing.rawDtsUs : NowUs());
    timing.timestampUs = NormalizePipelineTimestampUs(pipeline, selectedRawTimestampUs);
    timing.durationUs = (GST_BUFFER_DURATION_IS_VALID(buffer) && GST_BUFFER_DURATION(buffer) > 0)
        ? static_cast<uint64_t>(GST_BUFFER_DURATION(buffer) / GST_USECOND)
        : fallbackDurationUs;
    if (timing.durationUs == 0) {
        timing.durationUs = fallbackDurationUs;
    }
    return timing;
}

int64_t SignedTimestampDelta(uint64_t left, uint64_t right)
{
    if (left >= right) {
        return static_cast<int64_t>(std::min<uint64_t>(
            left - right,
            static_cast<uint64_t>(std::numeric_limits<int64_t>::max())
        ));
    }
    return -static_cast<int64_t>(std::min<uint64_t>(
        right - left,
        static_cast<uint64_t>(std::numeric_limits<int64_t>::max())
    ));
}

int64_t SignedIntegerDelta(int64_t left, int64_t right)
{
    const __int128 delta = static_cast<__int128>(left) - static_cast<__int128>(right);
    if (delta > static_cast<__int128>(std::numeric_limits<int64_t>::max())) {
        return std::numeric_limits<int64_t>::max();
    }
    if (delta < static_cast<__int128>(std::numeric_limits<int64_t>::min())) {
        return std::numeric_limits<int64_t>::min();
    }
    return static_cast<int64_t>(delta);
}

void TrackVideoTimestamp(uint64_t timestampUs)
{
    if (timestampUs == 0) {
        return;
    }
    if (g_firstVideoTimestampUs == 0) {
        g_firstVideoTimestampUs = timestampUs;
    }
    g_lastVideoTimestampUs = timestampUs;
}

void TrackAudioTimestamp(uint64_t timestampUs)
{
    if (timestampUs == 0) {
        return;
    }
    if (g_firstAudioTimestampUs == 0) {
        g_firstAudioTimestampUs = timestampUs;
    }
    g_lastAudioTimestampUs = timestampUs;
}

void ResetBridgeRecoveryState()
{
    for (size_t index = 0; index < g_videoBridgeNeedsKeyframeRecovery.size(); ++index) {
        g_videoBridgeNeedsKeyframeRecovery[index].store(false);
        g_videoBridgeQueuedByBranch[index].store(0);
        g_videoBridgeDroppedByBranch[index].store(0);
        g_videoBridgeSuppressedDeltaByBranch[index].store(0);
        g_videoBridgeKeyframeRecoveryByBranch[index].store(0);
        g_hardwareSyntheticTemporalSequenceByBranch[index].store(0);
    }
}

bool ValidBridgeBranchIndex(int branchIndex)
{
    return branchIndex >= 0 &&
        static_cast<size_t>(branchIndex) < g_videoBridgeNeedsKeyframeRecovery.size();
}

int ResolveHardwareSyntheticTemporalIndex(int branchIndex, bool isKeyFrame)
{
    static constexpr std::array<int, 4> kL1T3TemporalPattern{0, 2, 1, 2};
    if (!ValidBridgeBranchIndex(branchIndex)) {
        return 0;
    }

    auto& sequence = g_hardwareSyntheticTemporalSequenceByBranch[branchIndex];
    if (isKeyFrame) {
        sequence.store(1);
        return 0;
    }

    const uint64_t frameIndex = sequence.fetch_add(1);
    return kL1T3TemporalPattern[frameIndex % kL1T3TemporalPattern.size()];
}

void UpdateAudioSilenceStats(
    uint64_t nowMs,
    uint64_t nonZeroSamples,
    uint64_t absoluteSampleSum,
    uint32_t peakAbsoluteSample,
    uint64_t& silentPackets,
    uint64_t& consecutiveSilentPackets,
    uint64_t& maxConsecutiveSilentPackets,
    uint64_t& lastPacketAtMs,
    uint64_t& lastNonZeroAtMs,
    uint64_t& lastNonZeroSamples,
    uint64_t& lastAbsoluteSampleSum,
    uint32_t& lastPeakAbsoluteSample)
{
    lastPacketAtMs = nowMs;
    lastNonZeroSamples = nonZeroSamples;
    lastAbsoluteSampleSum = absoluteSampleSum;
    lastPeakAbsoluteSample = peakAbsoluteSample;
    if (nonZeroSamples > 0 || absoluteSampleSum > 0 || peakAbsoluteSample > 0) {
        consecutiveSilentPackets = 0;
        lastNonZeroAtMs = nowMs;
        return;
    }

    silentPackets += 1;
    consecutiveSilentPackets += 1;
    maxConsecutiveSilentPackets = std::max(maxConsecutiveSilentPackets, consecutiveSilentPackets);
}

void EmitLifecycle(const std::string& state, const std::string& reason, int width = 0, int height = 0)
{
    if (!g_lifecycleCallback) {
        return;
    }

    auto* event = new LifecycleEvent{state, reason, width, height};
    const napi_status status = g_lifecycleCallback.NonBlockingCall(event, [](Napi::Env env, Napi::Function callback, LifecycleEvent* lifecycle) {
        std::unique_ptr<LifecycleEvent> holder(lifecycle);
        Napi::Object payload = Napi::Object::New(env);
        payload.Set("state", holder->state);
        payload.Set("reason", holder->reason);
        payload.Set("width", holder->width);
        payload.Set("height", holder->height);
        callback.Call({payload});
    });
    if (status != napi_ok) {
        delete event;
    }
}

bool ContainsIdrNal(const uint8_t* data, size_t size)
{
    for (size_t index = 0; index + 5 < size; ++index) {
        size_t nalOffset = 0;
        if (data[index] == 0 && data[index + 1] == 0 && data[index + 2] == 1) {
            nalOffset = index + 3;
        } else if (index + 4 < size && data[index] == 0 && data[index + 1] == 0 && data[index + 2] == 0 && data[index + 3] == 1) {
            nalOffset = index + 4;
        } else {
            continue;
        }

        if (nalOffset < size && (data[nalOffset] & 0x1f) == 5) {
            return true;
        }
    }

    return false;
}

std::string SampleCapsString(GstSample* sample)
{
    GstCaps* caps = gst_sample_get_caps(sample);
    if (!caps || gst_caps_is_empty(caps)) {
        return "";
    }

    gchar* rawCaps = gst_caps_to_string(caps);
    if (!rawCaps) {
        return "";
    }
    std::string result(rawCaps);
    g_free(rawCaps);
    return result;
}


void InitializeHardwareSimulcastFpsProvider(
    const linuxcapture::ProviderProbeReport& provider,
    const linuxcapture::GStreamerHardwareEncoderProfile& profile,
    const HardwareSourcePipeline& sourcePipeline)
{
    {
        std::lock_guard<std::mutex> statsLock(g_hardwareStatsMutex);
        g_hardwareBranchStats.clear();
        for (const linuxcapture::VideoBranchConfig& branchConfig : g_activeVideoConfig.videoBranches) {
            VideoBranchStats stats;
            stats.branchIndex = branchConfig.branchIndex;
            stats.width = branchConfig.width;
            stats.height = branchConfig.height;
            stats.targetFps = branchConfig.fps;
            stats.appliedBitrate = branchConfig.bitrate;
            stats.appliedMaxBitrate = branchConfig.maxBitrate;
            g_hardwareBranchStats.push_back(stats);
        }
    }
    g_selectedVideoEncoder = "gstreamer-" + provider.encoder;
    g_selectedProvider = provider.provider;
    g_encoderProvider = provider.encoder;
    g_providerTier = "hardware-simulcast-fps";
    g_isHardwareEncoder = true;
    g_isDegradedCpuFallback = false;
    g_hardwareTransportSatisfied = true;
    g_hardwareSimulcastFpsSatisfied = true;
    g_dmaBufNegotiated = sourcePipeline.dmaBufNegotiated;
    g_hardwareParityMode = "simulcast-fps-presets";
    g_sourceMemoryFeature = sourcePipeline.sourceMemoryFeature;
    g_encoderInputMemoryFeature = profile.encoderInputMemoryFeature;
    g_temporalMetadataSource = "synthetic-l1t3-simulcast-dto";
    for (const linuxcapture::VideoBranchConfig& branchConfig : g_activeVideoConfig.videoBranches) {
        if (ValidBridgeBranchIndex(branchConfig.branchIndex)) {
            g_videoBridgeNeedsKeyframeRecovery[branchConfig.branchIndex].store(true);
            g_hardwareSyntheticTemporalSequenceByBranch[branchConfig.branchIndex].store(0);
        }
    }
}

void EmitVideoPacket(VideoPacket* packet)
{
    if (ValidBridgeBranchIndex(packet->branchIndex)) {
        if (g_videoBridgeNeedsKeyframeRecovery[packet->branchIndex].load()) {
            if (!packet->isKeyFrame) {
                g_videoBridgeSuppressedDeltaPackets++;
                g_videoBridgeSuppressedDeltaByBranch[packet->branchIndex].fetch_add(1);
                {
                    std::lock_guard<std::mutex> statsLock(g_hardwareStatsMutex);
                    for (VideoBranchStats& stats : g_hardwareBranchStats) {
                        if (stats.branchIndex == packet->branchIndex) {
                            stats.bridgeSuppressedDeltaPackets += 1;
                            break;
                        }
                    }
                }
                delete packet;
                return;
            }
            g_videoBridgeNeedsKeyframeRecovery[packet->branchIndex].store(false);
        }
    }

    // Native sink path: hand the packet straight to the mediasoup sender
    // addon in-process. The VideoPacket itself is the release context — the
    // sender's release() call deletes it once RTP packetization is done.
    if (auto sink = g_nativeSinkBridge.snapshot(); sink && sink->feedVideo) {
        SpeakeasyNativeVideoFrame frame{};
        frame.data = packet->payload.data();
        frame.size = packet->payload.size();
        frame.bufferCtx = packet;
        frame.release = [](void* ctx) { delete static_cast<VideoPacket*>(ctx); };
        frame.timestampUs = static_cast<int64_t>(packet->timestampUs);
        frame.durationUs = static_cast<int64_t>(packet->durationUs);
        frame.enqueuedAtMs = packet->enqueuedAtMs;
        frame.isKeyFrame = packet->isKeyFrame ? 1 : 0;
        frame.width = packet->width > 0 ? static_cast<uint32_t>(packet->width) : 0u;
        frame.height = packet->height > 0 ? static_cast<uint32_t>(packet->height) : 0u;
        frame.branchIndex = packet->branchIndex >= 0 ? static_cast<uint32_t>(packet->branchIndex) : 0u;
        frame.temporalIndex = packet->temporalIndex;
        const int32_t feedResult = sink->feedVideo(sink->ctx, &frame);
        g_nativeSinkBridge.recordVideo(feedResult);
        return;
    }

    if (!g_fragmentCallback) {
        delete packet;
        return;
    }

    const int branchIndex = packet->branchIndex;
    const napi_status status = g_fragmentCallback.NonBlockingCall(packet, [](Napi::Env env, Napi::Function callback, VideoPacket* video) {
        std::unique_ptr<VideoPacket> holder(video);
        Napi::Object packet = Napi::Object::New(env);
        packet.Set("type", "video");
        packet.Set("payload", Napi::Buffer<uint8_t>::Copy(env, holder->payload.data(), holder->payload.size()));
        packet.Set("timestamp", Napi::Number::New(env, static_cast<double>(holder->timestampUs)));
        packet.Set("timestampUs", Napi::Number::New(env, static_cast<double>(holder->timestampUs)));
        packet.Set("rawPtsUs", Napi::Number::New(env, static_cast<double>(holder->rawPtsUs)));
        packet.Set("rawDtsUs", Napi::Number::New(env, static_cast<double>(holder->rawDtsUs)));
        packet.Set("durationUs", Napi::Number::New(env, static_cast<double>(holder->durationUs)));
        packet.Set("enqueuedAtMs", Napi::Number::New(env, static_cast<double>(holder->enqueuedAtMs)));
        packet.Set("width", holder->width);
        packet.Set("height", holder->height);
        packet.Set("branchIndex", holder->branchIndex);
        packet.Set("temporalIndex", holder->temporalIndex);
        packet.Set("isKeyFrame", holder->isKeyFrame);
        callback.Call({packet});
    });
    if (status == napi_ok) {
        g_videoBridgeQueuedPackets++;
        if (ValidBridgeBranchIndex(branchIndex)) {
            g_videoBridgeQueuedByBranch[branchIndex].fetch_add(1);
        }
        std::lock_guard<std::mutex> statsLock(g_hardwareStatsMutex);
        for (VideoBranchStats& stats : g_hardwareBranchStats) {
            if (stats.branchIndex == branchIndex) {
                stats.bridgeQueuedPackets += 1;
                break;
            }
        }
        return;
    }

    g_videoBridgeDroppedPackets++;
    if (ValidBridgeBranchIndex(branchIndex)) {
        g_videoBridgeNeedsKeyframeRecovery[branchIndex].store(true);
        g_videoBridgeDroppedByBranch[branchIndex].fetch_add(1);
        g_videoBridgeKeyframeRecoveryByBranch[branchIndex].fetch_add(1);
    }
    {
        std::lock_guard<std::mutex> statsLock(g_hardwareStatsMutex);
        for (VideoBranchStats& stats : g_hardwareBranchStats) {
            if (stats.branchIndex == branchIndex) {
                stats.bridgeDroppedPackets += 1;
                stats.bridgeKeyframeRecoveryRequests += 1;
                break;
            }
        }
    }
    delete packet;
}

GstFlowReturn OnEncodedVideoSample(GstAppSink* sink, gpointer userData)
{
    const auto* context = static_cast<VideoSinkContext*>(userData);
    const int branchIndex = context ? context->branchIndex : 0;
    GstSample* sample = gst_app_sink_pull_sample(sink);
    if (!sample) {
        return GST_FLOW_ERROR;
    }

    GstBuffer* buffer = gst_sample_get_buffer(sample);
    if (!buffer) {
        gst_sample_unref(sample);
        return GST_FLOW_ERROR;
    }

    const std::string videoCaps = SampleCapsString(sample);
    if (!videoCaps.empty()) {
        std::lock_guard<std::mutex> lock(g_capsMutex);
        g_lastVideoCaps = videoCaps;
    }

    GstMapInfo map;
    if (!gst_buffer_map(buffer, &map, GST_MAP_READ)) {
        gst_sample_unref(sample);
        return GST_FLOW_ERROR;
    }

    const uint64_t nowMs = NowMs();
    const BufferTiming timing = ReadBufferTiming(
        buffer,
        g_videoPipeline,
        FallbackVideoDurationUs(context ? context->fps : g_activeVideoConfig.fps)
    );
    auto* packet = new VideoPacket();
    packet->payload.assign(map.data, map.data + map.size);
    packet->timestampUs = timing.timestampUs;
    packet->rawPtsUs = timing.rawPtsUs;
    packet->rawDtsUs = timing.rawDtsUs;
    packet->durationUs = timing.durationUs;
    packet->enqueuedAtMs = nowMs;
    packet->width = context ? context->width : g_width;
    packet->height = context ? context->height : g_height;
    packet->branchIndex = branchIndex;
    packet->isKeyFrame = !GST_BUFFER_FLAG_IS_SET(buffer, GST_BUFFER_FLAG_DELTA_UNIT) ||
        ContainsIdrNal(packet->payload.data(), packet->payload.size());
    packet->temporalIndex = ResolveHardwareSyntheticTemporalIndex(branchIndex, packet->isKeyFrame);
    gst_buffer_unmap(buffer, &map);
    gst_sample_unref(sample);

    {
        std::lock_guard<std::mutex> statsLock(g_hardwareStatsMutex);
        for (VideoBranchStats& stats : g_hardwareBranchStats) {
            if (stats.branchIndex != branchIndex) {
                continue;
            }
            stats.rawFrames += 1;
            stats.encodedFrames += 1;
            stats.bytesEncoded += packet->payload.size();
            if (packet->temporalIndex >= 0 &&
                packet->temporalIndex < static_cast<int>(stats.temporalFrameCounts.size())) {
                stats.temporalFrameCounts[packet->temporalIndex] += 1;
            }
            if (stats.firstFrameAtMs == 0) {
                stats.firstFrameAtMs = nowMs;
            }
            stats.lastFrameAtMs = nowMs;
            if (packet->isKeyFrame) {
                stats.keyframes += 1;
                if (stats.lastHardwareKeyframeRequestAtMs > stats.lastHardwareKeyframeAtMs) {
                    const uint64_t latencyMs = nowMs - stats.lastHardwareKeyframeRequestAtMs;
                    stats.maxHardwareKeyframeRecoveryLatencyMs = std::max(
                        stats.maxHardwareKeyframeRecoveryLatencyMs,
                        latencyMs
                    );
                }
                stats.lastHardwareKeyframeAtMs = nowMs;
            }
            break;
        }
    }
    g_framesCaptured++;
    g_framesEncoded++;
    g_firstVideoFrameObserved.store(true);
    if (packet->isKeyFrame) {
        g_keyframesEncoded++;
    } else {
        g_deltaFramesEncoded++;
    }
    if (branchIndex == 0) {
        g_width = packet->width;
        g_height = packet->height;
    }
    TrackVideoTimestamp(packet->timestampUs);

    EmitVideoPacket(packet);
    return GST_FLOW_OK;
}

GstFlowReturn OnAudioSample(GstAppSink* sink, gpointer)
{
    GstSample* sample = gst_app_sink_pull_sample(sink);
    if (!sample) {
        return GST_FLOW_ERROR;
    }

    GstBuffer* buffer = gst_sample_get_buffer(sample);
    GstMapInfo map;
    if (!buffer || !gst_buffer_map(buffer, &map, GST_MAP_READ)) {
        gst_sample_unref(sample);
        return GST_FLOW_ERROR;
    }

    auto* packet = new AudioPacket();
    packet->samples.resize(map.size / sizeof(int16_t));
    std::memcpy(packet->samples.data(), map.data, packet->samples.size() * sizeof(int16_t));
    const BufferTiming timing = ReadBufferTiming(
        buffer,
        g_audioPipeline,
        FallbackAudioDurationUs(packet->samples.size(), packet->channels, packet->sampleRate)
    );
    packet->timestampUs = timing.timestampUs;
    packet->rawPtsUs = timing.rawPtsUs;
    packet->rawDtsUs = timing.rawDtsUs;
    packet->durationUs = timing.durationUs;
    const uint64_t nowMs = NowMs();
    packet->enqueuedAtMs = nowMs;
    const std::string audioCaps = SampleCapsString(sample);
    uint64_t nonZeroSamples = 0;
    uint64_t absoluteSampleSum = 0;
    uint32_t peakAbsoluteSample = 0;
    uint64_t clippedSamples = 0;
    for (const int16_t sampleValue : packet->samples) {
        const int value = static_cast<int>(sampleValue);
        const uint32_t absoluteValue = value < 0
            ? static_cast<uint32_t>(value == -32768 ? 32768 : -value)
            : static_cast<uint32_t>(value);
        if (absoluteValue > 0) {
            nonZeroSamples++;
        }
        if (absoluteValue >= kAudioClipThreshold) {
            clippedSamples++;
        }
        absoluteSampleSum += absoluteValue;
        peakAbsoluteSample = std::max(peakAbsoluteSample, absoluteValue);
    }
    packet->nonZeroSamples = nonZeroSamples;
    packet->absoluteSampleSum = absoluteSampleSum;
    packet->peakAbsoluteSample = peakAbsoluteSample;
    packet->clippedSamples = clippedSamples;

    gst_buffer_unmap(buffer, &map);
    gst_sample_unref(sample);

    g_audioSamplesCaptured += packet->samples.size();
    g_audioPacketsCaptured++;
    g_audioNonZeroSamplesCaptured += nonZeroSamples;
    g_audioAbsoluteSampleSum += absoluteSampleSum;
    g_audioPeakAbsoluteSample = std::max(g_audioPeakAbsoluteSample, peakAbsoluteSample);
    g_audioClippedSamplesCaptured += clippedSamples;
    g_audioLastClippedSamples = clippedSamples;
    TrackAudioTimestamp(packet->timestampUs);
    UpdateAudioSilenceStats(
        nowMs,
        nonZeroSamples,
        absoluteSampleSum,
        peakAbsoluteSample,
        g_audioSilentPackets,
        g_audioConsecutiveSilentPackets,
        g_audioMaxConsecutiveSilentPackets,
        g_audioLastPacketAtMs,
        g_audioLastNonZeroAtMs,
        g_audioLastNonZeroSamples,
        g_audioLastAbsoluteSampleSum,
        g_audioLastPeakAbsoluteSample
    );
    if (!audioCaps.empty()) {
        std::lock_guard<std::mutex> lock(g_capsMutex);
        g_lastAudioCaps = audioCaps;
    }
    // Native sink path: feed PCM synchronously; the sender copies during the
    // call, so the AudioPacket can be deleted immediately afterwards.
    if (auto sink = g_nativeSinkBridge.snapshot(); sink && sink->feedAudio) {
        SpeakeasyNativeAudioFrame audioFrame{};
        audioFrame.samples = packet->samples.data();
        audioFrame.sampleCount = packet->samples.size();
        audioFrame.timestampUs = static_cast<int64_t>(packet->timestampUs);
        audioFrame.channels = packet->channels;
        audioFrame.sampleRate = packet->sampleRate;
        const int32_t feedResult = sink->feedAudio(sink->ctx, &audioFrame);
        g_nativeSinkBridge.recordAudio(feedResult);
        delete packet;
        return GST_FLOW_OK;
    }

    if (g_audioCallback) {
        const napi_status status = g_audioCallback.NonBlockingCall(packet, [](Napi::Env env, Napi::Function callback, AudioPacket* audio) {
            std::unique_ptr<AudioPacket> holder(audio);
            Napi::Object packet = Napi::Object::New(env);
            packet.Set("type", "pcm");
            packet.Set("timestampUs", Napi::Number::New(env, static_cast<double>(holder->timestampUs)));
            packet.Set("rawPtsUs", Napi::Number::New(env, static_cast<double>(holder->rawPtsUs)));
            packet.Set("rawDtsUs", Napi::Number::New(env, static_cast<double>(holder->rawDtsUs)));
            packet.Set("durationUs", Napi::Number::New(env, static_cast<double>(holder->durationUs)));
            packet.Set("enqueuedAtMs", Napi::Number::New(env, static_cast<double>(holder->enqueuedAtMs)));
            packet.Set("channels", holder->channels);
            packet.Set("sampleRate", holder->sampleRate);
            packet.Set("sampleCount", Napi::Number::New(env, static_cast<double>(holder->samples.size())));
            packet.Set("nonZeroSamples", Napi::Number::New(env, static_cast<double>(holder->nonZeroSamples)));
            packet.Set("absoluteSampleSum", Napi::Number::New(env, static_cast<double>(holder->absoluteSampleSum)));
            packet.Set("peakAbsoluteSample", Napi::Number::New(env, static_cast<double>(holder->peakAbsoluteSample)));
            packet.Set("clippedSamples", Napi::Number::New(env, static_cast<double>(holder->clippedSamples)));

            const size_t byteLength = holder->samples.size() * sizeof(int16_t);
            Napi::ArrayBuffer arrayBuffer = Napi::ArrayBuffer::New(env, byteLength);
            std::memcpy(arrayBuffer.Data(), holder->samples.data(), byteLength);
            packet.Set("samples", Napi::Int16Array::New(env, holder->samples.size(), arrayBuffer, 0));
            callback.Call({packet});
        });
        if (status == napi_ok) {
            g_audioBridgeQueuedPackets++;
        } else {
            g_audioBridgeDroppedPackets++;
            delete packet;
        }
    } else {
        delete packet;
    }

    return GST_FLOW_OK;
}

GstFlowReturn OnAudioProbeSample(GstAppSink* sink, gpointer userData)
{
    auto* context = static_cast<AudioProbeSinkContext*>(userData);
    if (!context) {
        return GST_FLOW_ERROR;
    }

    GstSample* sample = gst_app_sink_pull_sample(sink);
    if (!sample) {
        return GST_FLOW_ERROR;
    }

    GstBuffer* buffer = gst_sample_get_buffer(sample);
    GstMapInfo map;
    if (!buffer || !gst_buffer_map(buffer, &map, GST_MAP_READ)) {
        gst_sample_unref(sample);
        return GST_FLOW_ERROR;
    }

    const size_t sampleCount = map.size / sizeof(int16_t);
    const int16_t* samples = reinterpret_cast<const int16_t*>(map.data);
    uint64_t nonZeroSamples = 0;
    uint64_t absoluteSampleSum = 0;
    uint32_t peakAbsoluteSample = 0;
    uint64_t clippedSamples = 0;
    for (size_t index = 0; index < sampleCount; ++index) {
        const int value = static_cast<int>(samples[index]);
        const uint32_t absoluteValue = value < 0
            ? static_cast<uint32_t>(value == -32768 ? 32768 : -value)
            : static_cast<uint32_t>(value);
        if (absoluteValue > 0) {
            nonZeroSamples++;
        }
        if (absoluteValue >= kAudioClipThreshold) {
            clippedSamples++;
        }
        absoluteSampleSum += absoluteValue;
        peakAbsoluteSample = std::max(peakAbsoluteSample, absoluteValue);
    }
    const std::string audioCaps = SampleCapsString(sample);
    const uint64_t nowMs = NowMs();

    gst_buffer_unmap(buffer, &map);
    gst_sample_unref(sample);

    std::lock_guard<std::mutex> statsLock(g_audioSourceStatsMutex);
    if (context->sourceIndex < g_audioSourceStats.size()) {
        AudioSourceStats& stats = g_audioSourceStats[context->sourceIndex];
        stats.samplesCaptured += sampleCount;
        stats.packetsCaptured++;
        stats.nonZeroSamplesCaptured += nonZeroSamples;
        stats.absoluteSampleSum += absoluteSampleSum;
        stats.peakAbsoluteSample = std::max(stats.peakAbsoluteSample, peakAbsoluteSample);
        stats.clippedSamplesCaptured += clippedSamples;
        stats.lastClippedSamples = clippedSamples;
        UpdateAudioSilenceStats(
            nowMs,
            nonZeroSamples,
            absoluteSampleSum,
            peakAbsoluteSample,
            stats.silentPackets,
            stats.consecutiveSilentPackets,
            stats.maxConsecutiveSilentPackets,
            stats.lastPacketAtMs,
            stats.lastNonZeroAtMs,
            stats.lastNonZeroSamples,
            stats.lastAbsoluteSampleSum,
            stats.lastPeakAbsoluteSample
        );
        if (!audioCaps.empty()) {
            stats.caps = audioCaps;
        }
    }

    return GST_FLOW_OK;
}


std::string BuildX11SourceElementSegment(const linuxcapture::CaptureConfig& config)
{
    std::ostringstream segment;
    if (config.sourceKind == "window") {
        if (config.sourceHandle == 0) {
            throw std::runtime_error("Linux x11 window video pipeline requires a positive window XID");
        }
        const int64_t endX = static_cast<int64_t>(config.sourceX) + static_cast<int64_t>(config.sourceWidth) - 1;
        const int64_t endY = static_cast<int64_t>(config.sourceY) + static_cast<int64_t>(config.sourceHeight) - 1;
        if (
            endX > std::numeric_limits<int>::max() ||
            endY > std::numeric_limits<int>::max()
        ) {
            throw std::runtime_error("Linux x11 window video pipeline geometry overflows ximagesrc coordinates");
        }
        segment
            << "ximagesrc startx=" << config.sourceX
            << " starty=" << config.sourceY
            << " endx=" << static_cast<int>(endX)
            << " endy=" << static_cast<int>(endY)
            << " do-timestamp=true use-damage=false show-pointer=true ! ";
    } else if (config.sourceKind == "monitor") {
        const int64_t endX = static_cast<int64_t>(config.sourceX) + static_cast<int64_t>(config.sourceWidth) - 1;
        const int64_t endY = static_cast<int64_t>(config.sourceY) + static_cast<int64_t>(config.sourceHeight) - 1;
        if (
            endX > std::numeric_limits<int>::max() ||
            endY > std::numeric_limits<int>::max()
        ) {
            throw std::runtime_error("Linux x11 monitor video pipeline geometry overflows ximagesrc coordinates");
        }
        segment
            << "ximagesrc startx=" << config.sourceX
            << " starty=" << config.sourceY
            << " endx=" << static_cast<int>(endX)
            << " endy=" << static_cast<int>(endY)
            << " do-timestamp=true use-damage=false show-pointer=true ! ";
    } else {
        throw std::runtime_error("Linux x11 video pipeline requires source.kind \"window\" or \"monitor\"");
    }
    return segment.str();
}

HardwareSourcePipeline BuildHardwareSourcePipeline(const linuxcapture::CaptureConfig& config)
{
    HardwareSourcePipeline source;
    std::ostringstream segment;
    if (config.sourceBackend == "portal") {
        segment
            << "pipewiresrc fd=" << config.pipeWireFd
            << " path=" << config.pipeWireNodeId
            << " always-copy=false use-bufferpool=true do-timestamp=true on-disconnect=2 ! "
            << "video/x-raw(memory:DMABuf) ! "
            << "glupload ! glcolorconvert ! "
            << "tee name=videoTee ";
        source.sourceMemoryFeature = "DMABuf";
        source.dmaBufNegotiated = true;
    } else if (config.sourceBackend == "x11") {
        segment
            << BuildX11SourceElementSegment(config)
            << "videoconvert ! "
            << "video/x-raw,format=RGBA ! "
            << "glupload ! glcolorconvert ! "
            << "video/x-raw(memory:GLMemory),format=RGBA ! "
            << "tee name=videoTee ";
        source.sourceMemoryFeature = "SystemMemory";
        source.dmaBufNegotiated = false;
    } else {
        throw std::runtime_error("unsupported Linux video source backend: " + config.sourceBackend);
    }
    source.segment = segment.str();
    return source;
}

std::string BuildHardwareEncoderPropertySegment(
    const linuxcapture::VideoBranchConfig& branch,
    const linuxcapture::CaptureConfig& config,
    const linuxcapture::GStreamerHardwareEncoderProfile& profile)
{
    if (
        profile.bitrateProperty.empty() ||
        profile.keyframeIntervalProperty.empty() ||
        profile.bitrateDivisor <= 0
    ) {
        throw std::runtime_error("runnable GStreamer hardware profile is missing encoder property mapping");
    }

    const int bitrateUnits = std::max(1, branch.bitrate / profile.bitrateDivisor);
    const int maxBitrateUnits = std::max(bitrateUnits, branch.maxBitrate / profile.bitrateDivisor);
    const int keyframeInterval = std::max(1, config.gopSize);
    std::ostringstream properties;
    properties
        << " " << profile.bitrateProperty << "=" << bitrateUnits
        << " " << profile.keyframeIntervalProperty << "=" << keyframeInterval;
    if (!profile.maxBitrateProperty.empty()) {
        properties << " " << profile.maxBitrateProperty << "=" << maxBitrateUnits;
    }
    if (!profile.bFramesProperty.empty()) {
        properties << " " << profile.bFramesProperty << "=" << config.bFrames;
    }
    if (!profile.cabacProperty.empty()) {
        properties << " " << profile.cabacProperty << "=" << (config.enableCABAC ? "true" : "false");
    }
    if (!profile.presetProperty.empty()) {
        const std::string preset = config.lowLatencyMode ? profile.lowLatencyPreset : profile.qualityPreset;
        properties << " " << profile.presetProperty << "=" << preset;
    }
    if (!profile.zeroLatencyProperty.empty()) {
        properties << " " << profile.zeroLatencyProperty << "=" << (config.lowLatencyMode ? "true" : "false");
    }
    properties << profile.staticEncoderProperties;
    return properties.str();
}

std::string BuildHardwareSimulcastVideoPipeline(
    const linuxcapture::CaptureConfig& config,
    const linuxcapture::GStreamerHardwareEncoderProfile& profile,
    HardwareSourcePipeline& sourcePipeline)
{
    if (config.videoBranches.size() != 3) {
        throw std::runtime_error("Linux hardware simulcast FPS parity requires exactly three spatial branches");
    }
    if (!profile.runnable) {
        throw std::runtime_error("Linux hardware simulcast FPS parity requires a runnable GStreamer hardware profile");
    }

    sourcePipeline = BuildHardwareSourcePipeline(config);
    std::ostringstream pipeline;
    pipeline << sourcePipeline.segment;

    for (const linuxcapture::VideoBranchConfig& branch : config.videoBranches) {
        pipeline
            << "videoTee. ! "
            << "queue max-size-buffers=4 leaky=downstream ! "
            << "videorate name=videoRate" << branch.branchIndex
            << " drop-only=true max-rate=" << branch.fps << " ! "
            << "video/x-raw(memory:GLMemory),format=RGBA,framerate=" << branch.fps << "/1 ! "
            << "glcolorscale ! ";
        if (profile.pipelineFlavor == "gl-memory-nv12") {
            pipeline
                << "video/x-raw(memory:GLMemory),format=RGBA,width=" << branch.width
                << ",height=" << branch.height << " ! "
                << "glcolorconvert ! "
                << "video/x-raw(memory:GLMemory),format=NV12,width=" << branch.width
                << ",height=" << branch.height
                << ",framerate=" << branch.fps << "/1 ! ";
        } else if (profile.pipelineFlavor == "system-memory-nv12") {
            pipeline
                << "video/x-raw(memory:GLMemory),format=RGBA,width=" << branch.width
                << ",height=" << branch.height << " ! "
                << "gldownload ! "
                << "videoconvert ! "
                << "video/x-raw,format=NV12,width=" << branch.width
                << ",height=" << branch.height
                << ",framerate=" << branch.fps << "/1 ! ";
        } else {
            throw std::runtime_error("Unsupported Linux hardware pipeline flavor: " + profile.pipelineFlavor);
        }
        pipeline
            << profile.encoder
            << " name=videoEncoder" << branch.branchIndex
            << BuildHardwareEncoderPropertySegment(branch, config, profile)
            << " ! "
            << "video/x-h264,stream-format=byte-stream,alignment=au ! "
            << "appsink name=videoSink" << branch.branchIndex
            << " emit-signals=true sync=false max-buffers=4 drop=true ";
    }

    return pipeline.str();
}

std::string BuildAudioPipeline(const linuxcapture::CaptureConfig& config)
{
    if (config.audioMode == "system" || config.audioMode == "auto" || config.audioMode == "process") {
        std::ostringstream pipeline;
        pipeline
            << "audiomixer name=mix ! "
            << "audioconvert ! audioresample ! "
            << "audio/x-raw,format=S16LE,rate=48000,channels=2,layout=interleaved ! "
            << "appsink name=audioSink emit-signals=true sync=false max-buffers=8 drop=true ";
        for (size_t sourceIndex = 0; sourceIndex < config.audioPipeWireTargetObjects.size(); ++sourceIndex) {
            const uint32_t targetObject = config.audioPipeWireTargetObjects[sourceIndex];
            pipeline
                << "pipewiresrc target-object=" << targetObject
                << " do-timestamp=true on-disconnect=2 ! "
                << "tee name=audioSourceTee" << sourceIndex << " "
                << "audioSourceTee" << sourceIndex << ". ! "
                << "queue max-size-buffers=8 leaky=downstream ! "
                << "audioconvert ! audioresample ! "
                << "audio/x-raw,format=S16LE,rate=48000,channels=2,layout=interleaved ! "
                << "queue max-size-buffers=8 leaky=downstream ! mix. "
                << "audioSourceTee" << sourceIndex << ". ! "
                << "queue max-size-buffers=4 leaky=downstream ! "
                << "audioconvert ! audioresample ! "
                << "audio/x-raw,format=S16LE,rate=48000,channels=2,layout=interleaved ! "
                << "appsink name=audioProbeSink" << sourceIndex
                << " emit-signals=true sync=false max-buffers=2 drop=true ";
        }
        return pipeline.str();
    }

    throw std::runtime_error("BuildAudioPipeline called when Linux audio mode is none");
}

GstElement* LaunchPipeline(const std::string& description)
{
    GError* error = nullptr;
    GstElement* pipeline = gst_parse_launch(description.c_str(), &error);
    if (!pipeline) {
        std::string message = error ? error->message : "unknown GStreamer parse failure";
        if (error) {
            g_error_free(error);
        }
        throw std::runtime_error(message);
    }
    if (error) {
        std::string message = error->message;
        g_error_free(error);
        gst_object_unref(pipeline);
        throw std::runtime_error(message);
    }
    return pipeline;
}

void SetPlayingOrThrow(GstElement* pipeline, const char* label, uint64_t timeoutMs = kDefaultGstStateChangeTimeoutMs)
{
    LogCaptureStage(std::string(label) + ":set-state-playing:begin");
    const GstStateChangeReturn result = gst_element_set_state(pipeline, GST_STATE_PLAYING);
    LogCaptureStage(std::string(label) + ":set-state-playing:result=" + std::to_string(static_cast<int>(result)));
    if (result == GST_STATE_CHANGE_FAILURE) {
        throw std::runtime_error(std::string(label) + " failed to enter PLAYING state");
    }

    GstState state = GST_STATE_NULL;
    GstState pending = GST_STATE_NULL;
    LogCaptureStage(std::string(label) + ":get-state:begin");
    const GstClockTime timeout = static_cast<GstClockTime>(timeoutMs) * GST_MSECOND;
    const GstStateChangeReturn waitResult = gst_element_get_state(pipeline, &state, &pending, timeout);
    LogCaptureStage(
        std::string(label) +
        ":get-state:result=" + std::to_string(static_cast<int>(waitResult)) +
        ":state=" + gst_element_state_get_name(state) +
        ":pending=" + gst_element_state_get_name(pending)
    );
    if (waitResult == GST_STATE_CHANGE_FAILURE) {
        throw std::runtime_error(std::string(label) + " reported GStreamer state-change failure");
    }
    if (state != GST_STATE_PLAYING) {
        throw std::runtime_error(
            std::string(label) +
            " did not reach PLAYING state before timeout; result=" +
            std::to_string(static_cast<int>(waitResult)) +
            " timeoutMs=" +
            std::to_string(timeoutMs) +
            " state=" +
            gst_element_state_get_name(state) +
            " pending=" +
            gst_element_state_get_name(pending)
        );
    }
}

void StopPipeline(GstElement*& pipeline)
{
    if (!pipeline) {
        return;
    }
    gst_element_set_state(pipeline, GST_STATE_NULL);
    gst_object_unref(pipeline);
    pipeline = nullptr;
}

void CheckFirstVideoFrameWatchdogLocked()
{
    if (
        !g_firstVideoFrameWatchdogEnabled ||
        g_firstVideoFrameWatchdogTripped ||
        !g_isCapturing.load()
    ) {
        return;
    }

    if (g_firstVideoFrameObserved.load()) {
        g_firstVideoFrameWatchdogEnabled = false;
        return;
    }

    const uint64_t nowMs = NowMs();
    if (g_firstVideoFrameWatchdogStartedAtMs == 0) {
        g_firstVideoFrameWatchdogStartedAtMs = nowMs;
        return;
    }

    const uint64_t elapsedMs = nowMs - g_firstVideoFrameWatchdogStartedAtMs;
    if (elapsedMs < g_firstVideoFrameWatchdogTimeoutMs) {
        return;
    }

    std::ostringstream reason;
    reason
        << "first video frame watchdog timed out after "
        << elapsedMs
        << "ms for Linux native capture"
        << " sourceBackend=" << g_activeVideoConfig.sourceBackend
        << " sourceKind=" << g_activeVideoConfig.sourceKind
        << " selectedProvider=" << g_selectedProvider
        << " encoderProvider=" << g_encoderProvider
        << " providerTier=" << g_providerTier
        << " sourceMemoryFeature=" << g_sourceMemoryFeature
        << " encoderInputMemoryFeature=" << g_encoderInputMemoryFeature
        << " framesCaptured=" << g_framesCaptured
        << " framesEncoded=" << g_framesEncoded
        << " keyframesEncoded=" << g_keyframesEncoded
        << " audioPacketsCaptured=" << g_audioPacketsCaptured;

    g_firstVideoFrameWatchdogTripped = true;
    g_firstVideoFrameWatchdogEnabled = false;
    g_captureWatchdogErrors++;
    g_lastCaptureWatchdogError = reason.str();
    LogCaptureStage("first-video-frame-watchdog:tripped:" + g_lastCaptureWatchdogError);
    EmitLifecycle("error", g_lastCaptureWatchdogError, g_width, g_height);

    g_isCapturing.store(false);
    g_busThreadRunning.store(false);
    StopPipeline(g_audioPipeline);
    StopPipeline(g_videoPipeline);
}

void ResetAudioSourceStatsForConfig(const linuxcapture::CaptureConfig& config)
{
    std::lock_guard<std::mutex> audioStatsLock(g_audioSourceStatsMutex);
    g_audioSourceStats.clear();
    for (size_t index = 0; index < config.audioSources.size(); ++index) {
        const linuxcapture::AudioSourceMetadata& metadata = config.audioSources[index];
        AudioSourceStats stats;
        stats.pipeWireTargetObject = metadata.pipeWireTargetObject
            ? metadata.pipeWireTargetObject
            : (index < config.audioPipeWireTargetObjects.size() ? config.audioPipeWireTargetObjects[index] : 0);
        stats.pipeWireNodeId = metadata.pipeWireNodeId;
        stats.pipeWireObjectSerial = metadata.pipeWireObjectSerial;
        stats.processId = metadata.processId;
        stats.applicationName = metadata.applicationName;
        stats.processBinary = metadata.processBinary;
        stats.nodeName = metadata.nodeName;
        stats.mediaName = metadata.mediaName;
        stats.targetObject = metadata.targetObject;
        g_audioSourceStats.push_back(stats);
    }
}

void ResetAudioSilenceWindowCounters()
{
    g_audioConsecutiveSilentPackets = 0;
    g_audioMaxConsecutiveSilentPackets = 0;
    g_audioLastPacketAtMs = 0;
    g_audioLastNonZeroAtMs = 0;
    g_audioLastNonZeroSamples = 0;
    g_audioLastAbsoluteSampleSum = 0;
    g_audioLastPeakAbsoluteSample = 0;
    g_audioLastClippedSamples = 0;
}

void AttachAudioPipelineCallbacksLocked(const linuxcapture::CaptureConfig& config)
{
    g_audioSink = gst_bin_get_by_name(GST_BIN(g_audioPipeline), "audioSink");
    if (!g_audioSink) {
        throw std::runtime_error("audio appsink was not created");
    }
    g_signal_connect(g_audioSink, "new-sample", G_CALLBACK(OnAudioSample), nullptr);
    gst_object_unref(g_audioSink);
    g_audioSink = nullptr;

    for (size_t sourceIndex = 0; sourceIndex < config.audioPipeWireTargetObjects.size(); ++sourceIndex) {
        const std::string sinkName = "audioProbeSink" + std::to_string(sourceIndex);
        GstElement* probeSink = gst_bin_get_by_name(GST_BIN(g_audioPipeline), sinkName.c_str());
        if (!probeSink) {
            throw std::runtime_error("audio probe appsink was not created: " + sinkName);
        }
        auto context = std::make_unique<AudioProbeSinkContext>();
        context->sourceIndex = sourceIndex;
        g_signal_connect(
            probeSink,
            "new-sample",
            G_CALLBACK(OnAudioProbeSample),
            context.get()
        );
        g_audioProbeSinkContexts.push_back(std::move(context));
        gst_object_unref(probeSink);
    }
}

void PollBus(GstElement* pipeline, const char* label)
{
    if (!pipeline) {
        return;
    }
    GstBus* bus = gst_element_get_bus(pipeline);
    if (!bus) {
        return;
    }

    while (GstMessage* message = gst_bus_pop_filtered(
        bus,
        static_cast<GstMessageType>(GST_MESSAGE_ERROR | GST_MESSAGE_EOS))) {
        if (GST_MESSAGE_TYPE(message) == GST_MESSAGE_ERROR) {
            GError* error = nullptr;
            gchar* debug = nullptr;
            gst_message_parse_error(message, &error, &debug);
            const std::string reason = std::string(label) + ": " + (error ? error->message : "unknown GStreamer error");
            g_gstBusErrors++;
            g_lastGstBusError = reason;
            EmitLifecycle("error", reason, g_width, g_height);
            if (error) {
                g_error_free(error);
            }
            if (debug) {
                g_free(debug);
            }
        } else if (GST_MESSAGE_TYPE(message) == GST_MESSAGE_EOS) {
            g_gstBusEos++;
            EmitLifecycle("stopped", std::string(label) + " eos", g_width, g_height);
        }
        gst_message_unref(message);
    }

    gst_object_unref(bus);
}

uint64_t ReadGstUint64Property(GstElement* element, const char* propertyName)
{
    if (
        !element ||
        !G_OBJECT_GET_CLASS(element) ||
        !g_object_class_find_property(G_OBJECT_GET_CLASS(element), propertyName)
    ) {
        return 0;
    }

    guint64 value = 0;
    g_object_get(element, propertyName, &value, nullptr);
    return static_cast<uint64_t>(value);
}

void RefreshHardwareVideorateStatsLocked(std::vector<VideoBranchStats>& branchStats)
{
    if (!g_videoPipeline) {
        return;
    }

    for (VideoBranchStats& stats : branchStats) {
        const std::string rateName = "videoRate" + std::to_string(stats.branchIndex);
        GstElement* videoRate = gst_bin_get_by_name(GST_BIN(g_videoPipeline), rateName.c_str());
        if (!videoRate) {
            continue;
        }
        stats.droppedFrames = ReadGstUint64Property(videoRate, "drop");
        stats.duplicateFrames = ReadGstUint64Property(videoRate, "duplicate");
        gst_object_unref(videoRate);
    }
}

void BusThread()
{
    while (g_busThreadRunning.load()) {
        {
            std::lock_guard<std::mutex> lock(g_mutex);
            PollBus(g_videoPipeline, "video");
            PollBus(g_audioPipeline, "audio");
            CheckFirstVideoFrameWatchdogLocked();
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(100));
    }
}

void StopCaptureInternal()
{
    g_busThreadRunning.store(false);
    if (g_busThread.joinable()) {
        g_busThread.join();
    }

    std::lock_guard<std::mutex> lock(g_mutex);
    g_isCapturing.store(false);
    g_firstVideoFrameWatchdogEnabled = false;
    g_firstVideoFrameWatchdogTripped = false;
    g_firstVideoFrameWatchdogStartedAtMs = 0;
    StopPipeline(g_audioPipeline);
    StopPipeline(g_videoPipeline);
    g_videoSinkContexts.clear();
    g_audioProbeSinkContexts.clear();
    {
        std::lock_guard<std::mutex> audioStatsLock(g_audioSourceStatsMutex);
        g_audioSourceStats.clear();
    }
    {
        std::lock_guard<std::mutex> statsLock(g_hardwareStatsMutex);
        g_hardwareBranchStats.clear();
    }
    g_audioSink = nullptr;
}

void RequireFunction(const Napi::CallbackInfo& info, const char* label)
{
    if (info.Length() != 1 || !info[0].IsFunction()) {
        Napi::TypeError::New(info.Env(), std::string(label) + " requires a callback").ThrowAsJavaScriptException();
    }
}

Napi::Value CaptureSetup(const Napi::CallbackInfo& info)
{
    Napi::Env env = info.Env();
    try {
        LogCaptureStage("captureSetup:enter");
        linuxcapture::CaptureConfig config = linuxcapture::ParseCaptureConfig(info[0]);
        LogCaptureStage(
            "captureSetup:parsed backend=" + config.sourceBackend +
            " audioMode=" + config.audioMode +
            " branches=" + std::to_string(config.videoBranches.size()) +
            " encoderRequirement=" + config.encoderRequirement
        );
        StopCaptureInternal();
        LogCaptureStage("captureSetup:previous-capture-stopped");

        gst_init(nullptr, nullptr);
        LogCaptureStage("captureSetup:gst-init-complete");
        g_width = config.width;
        g_height = config.height;
        g_framesCaptured = 0;
        g_framesEncoded = 0;
        g_keyframesEncoded = 0;
        g_deltaFramesEncoded = 0;
        g_cpuMappedVideoFrames = 0;
        g_audioSamplesCaptured = 0;
        g_audioPacketsCaptured = 0;
        g_audioNonZeroSamplesCaptured = 0;
        g_audioAbsoluteSampleSum = 0;
        g_audioPeakAbsoluteSample = 0;
        g_audioClippedSamplesCaptured = 0;
        g_audioSilentPackets = 0;
        g_audioConsecutiveSilentPackets = 0;
        g_audioMaxConsecutiveSilentPackets = 0;
        g_audioLastPacketAtMs = 0;
        g_audioLastNonZeroAtMs = 0;
        g_audioLastNonZeroSamples = 0;
        g_audioLastAbsoluteSampleSum = 0;
        g_audioLastPeakAbsoluteSample = 0;
        g_audioLastClippedSamples = 0;
        g_sessionClockOriginUs = NowUs();
        g_firstVideoTimestampUs = 0;
        g_lastVideoTimestampUs = 0;
        g_firstVideoFrameObserved.store(false);
        g_firstAudioTimestampUs = 0;
        g_lastAudioTimestampUs = 0;
        g_videoBridgeQueuedPackets = 0;
        g_videoBridgeDroppedPackets = 0;
        g_videoBridgeSuppressedDeltaPackets = 0;
        g_audioBridgeQueuedPackets = 0;
        g_audioBridgeDroppedPackets = 0;
        g_nativeSinkBridge.resetCounters();
        ResetBridgeRecoveryState();
        ResetAudioSourceStatsForConfig(config);
        g_gstBusErrors = 0;
        g_gstBusEos = 0;
        g_openH264Errors = 0;
        g_captureWatchdogErrors = 0;
        g_selectedVideoEncoder.clear();
        g_videoPipelineDescription.clear();
        g_audioPipelineDescription.clear();
        {
            std::lock_guard<std::mutex> capsLock(g_capsMutex);
            g_lastVideoCaps.clear();
            g_lastAudioCaps.clear();
        }
        g_lastGstBusError.clear();
        g_lastOpenH264Error.clear();
        g_lastCaptureWatchdogError.clear();
        g_providerProbeReports = linuxcapture::ProbeHardwareProviders();
        g_selectedProvider.clear();
        g_encoderProvider.clear();
        g_providerTier = "hardware-pending";
        g_isHardwareEncoder = false;
        g_isDegradedCpuFallback = false;
        g_hardwareTransportSatisfied = false;
        g_hardwareSimulcastFpsSatisfied = false;
        g_dmaBufNegotiated = false;
        g_activeHardwareProfile = linuxcapture::GStreamerHardwareEncoderProfile();
        g_hardwareParityMode = "none";
        g_sourceMemoryFeature = "SystemMemory";
        g_encoderInputMemoryFeature = "SystemMemoryI420";
        g_temporalMetadataSource = "missing";
        g_firstVideoFrameWatchdogEnabled = false;
        g_firstVideoFrameWatchdogTripped = false;
        g_firstVideoFrameWatchdogStartedAtMs = 0;
        g_firstVideoFrameWatchdogTimeoutMs = kFirstVideoFrameWatchdogTimeoutMs;

        LogCaptureStage("captureSetup:stats-reset-complete");
        std::lock_guard<std::mutex> lock(g_mutex);
        LogCaptureStage("captureSetup:mutex-acquired");
        g_activeVideoConfig = config;
        LogCaptureStage("captureSetup:hardware-select:begin");
        if (config.temporalLayerCount != 1) {
            throw std::runtime_error(
                "Linux hardware encoder remains flat hardware H.264 simulcast; "
                "capture.temporalLayerCount must be 1"
            );
        }
        const linuxcapture::ProviderProbeReport* hardwareSimulcastFpsProvider =
            linuxcapture::SelectHardwareSimulcastFpsProvider(g_providerProbeReports);
        if (!hardwareSimulcastFpsProvider) {
            throw std::runtime_error("Linux hardware encoderRequirement could not select a runnable hardware simulcast FPS profile");
        }
        LogCaptureStage("captureSetup:hardware-select:selected");
        linuxcapture::GStreamerHardwareEncoderProfile profile =
            linuxcapture::FindGStreamerHardwareEncoderProfile(*hardwareSimulcastFpsProvider);
        g_activeHardwareProfile = profile;
        LogCaptureStage("captureSetup:hardware-profile-found encoder=" + profile.encoder);
        HardwareSourcePipeline hardwareSourcePipeline;
        g_videoPipelineDescription = BuildHardwareSimulcastVideoPipeline(config, profile, hardwareSourcePipeline);
        LogCaptureStage("captureSetup:hardware-video-pipeline-built");
        InitializeHardwareSimulcastFpsProvider(*hardwareSimulcastFpsProvider, profile, hardwareSourcePipeline);
        LogCaptureStage("captureSetup:hardware-provider-initialized");
        LogCaptureStage("captureSetup:video-pipeline-launch:begin");
        g_videoPipeline = LaunchPipeline(g_videoPipelineDescription);
        LogCaptureStage("captureSetup:video-pipeline-launch:complete");
        g_videoSinkContexts.clear();
        for (const linuxcapture::VideoBranchConfig& branch : config.videoBranches) {
            const std::string sinkName = "videoSink" + std::to_string(branch.branchIndex);
            GstElement* videoSink = gst_bin_get_by_name(GST_BIN(g_videoPipeline), sinkName.c_str());
            if (!videoSink) {
                throw std::runtime_error(sinkName + " appsink was not created");
            }

            auto context = std::make_unique<VideoSinkContext>();
            context->branchIndex = branch.branchIndex;
            context->width = branch.width;
            context->height = branch.height;
            context->fps = branch.fps;
            g_signal_connect(
                videoSink,
                "new-sample",
                G_CALLBACK(OnEncodedVideoSample),
                context.get()
            );
            g_videoSinkContexts.push_back(std::move(context));
            gst_object_unref(videoSink);
        }
        LogCaptureStage("captureSetup:video-callbacks-attached");

        SetPlayingOrThrow(
            g_videoPipeline,
            "video pipeline",
            config.sourceBackend == "x11" ? kX11VideoGstStateChangeTimeoutMs : kDefaultGstStateChangeTimeoutMs
        );

        if (config.audioMode == "system" || config.audioMode == "auto" || config.audioMode == "process") {
            LogCaptureStage("captureSetup:audio-pipeline-build:begin");
            g_audioPipelineDescription = BuildAudioPipeline(config);
            LogCaptureStage("captureSetup:audio-pipeline-launch:begin");
            g_audioPipeline = LaunchPipeline(g_audioPipelineDescription);
            LogCaptureStage("captureSetup:audio-pipeline-launch:complete");
            AttachAudioPipelineCallbacksLocked(config);
            LogCaptureStage("captureSetup:audio-callbacks-attached");
        }

        if (g_audioPipeline) {
            SetPlayingOrThrow(g_audioPipeline, "audio pipeline");
        }

        g_isCapturing.store(true);
        g_firstVideoFrameWatchdogEnabled = hardwareSimulcastFpsProvider != nullptr;
        g_firstVideoFrameWatchdogTripped = false;
        g_firstVideoFrameWatchdogStartedAtMs = NowMs();
        g_firstVideoFrameWatchdogTimeoutMs = kFirstVideoFrameWatchdogTimeoutMs;
        LogCaptureStage("captureSetup:capturing-flag-set");
        g_busThreadRunning.store(true);
        g_busThread = std::thread(BusThread);
        LogCaptureStage("captureSetup:bus-thread-started");
        EmitLifecycle(
            "ready",
            config.sourceBackend == "x11" ? "linux-x11-capture-started" : "linux-pipewire-capture-started",
            config.width,
            config.height
        );
        LogCaptureStage("captureSetup:ready-emitted");
        return env.Undefined();
    } catch (const std::exception& error) {
        LogCaptureStage(std::string("captureSetup:error:") + error.what());
        StopCaptureInternal();
        Napi::Error::New(env, error.what()).ThrowAsJavaScriptException();
        return env.Undefined();
    }
}

Napi::Value StopCapture(const Napi::CallbackInfo& info)
{
    StopCaptureInternal();
    EmitLifecycle("stopped", "stopCapture", g_width, g_height);
    auto deferred = Napi::Promise::Deferred::New(info.Env());
    auto receipt = Napi::Object::New(info.Env());
    receipt.Set("status", "retired");
    receipt.Set("pending", false);
    receipt.Set("code", info.Env().Null());
    receipt.Set("hresult", "0x00000000");
    receipt.Set("captureIdentity", 0);
    deferred.Resolve(receipt);
    return deferred.Promise();
}

Napi::Value IsCapturing(const Napi::CallbackInfo& info)
{
    return Napi::Boolean::New(info.Env(), g_isCapturing.load());
}

Napi::Value ResetStats(const Napi::CallbackInfo& info)
{
    g_framesCaptured = 0;
    g_framesEncoded = 0;
    g_keyframesEncoded = 0;
    g_deltaFramesEncoded = 0;
    g_cpuMappedVideoFrames = 0;
    g_audioSamplesCaptured = 0;
    g_audioPacketsCaptured = 0;
    g_audioNonZeroSamplesCaptured = 0;
    g_audioAbsoluteSampleSum = 0;
    g_audioPeakAbsoluteSample = 0;
    g_audioClippedSamplesCaptured = 0;
    g_audioSilentPackets = 0;
    g_audioConsecutiveSilentPackets = 0;
    g_audioMaxConsecutiveSilentPackets = 0;
    g_audioLastPacketAtMs = 0;
    g_audioLastNonZeroAtMs = 0;
    g_audioLastNonZeroSamples = 0;
    g_audioLastAbsoluteSampleSum = 0;
    g_audioLastPeakAbsoluteSample = 0;
    g_audioLastClippedSamples = 0;
    g_firstVideoTimestampUs = 0;
    g_lastVideoTimestampUs = 0;
    g_firstVideoFrameObserved.store(false);
    g_firstAudioTimestampUs = 0;
    g_lastAudioTimestampUs = 0;
    g_videoBridgeQueuedPackets = 0;
    g_videoBridgeDroppedPackets = 0;
    g_videoBridgeSuppressedDeltaPackets = 0;
    g_audioBridgeQueuedPackets = 0;
    g_audioBridgeDroppedPackets = 0;
    g_nativeSinkBridge.resetCounters();
    ResetBridgeRecoveryState();
    {
        std::lock_guard<std::mutex> audioStatsLock(g_audioSourceStatsMutex);
        for (AudioSourceStats& stats : g_audioSourceStats) {
            stats.samplesCaptured = 0;
            stats.packetsCaptured = 0;
            stats.nonZeroSamplesCaptured = 0;
            stats.absoluteSampleSum = 0;
            stats.peakAbsoluteSample = 0;
            stats.clippedSamplesCaptured = 0;
            stats.silentPackets = 0;
            stats.consecutiveSilentPackets = 0;
            stats.maxConsecutiveSilentPackets = 0;
            stats.lastPacketAtMs = 0;
            stats.lastNonZeroAtMs = 0;
            stats.lastNonZeroSamples = 0;
            stats.lastAbsoluteSampleSum = 0;
            stats.lastPeakAbsoluteSample = 0;
            stats.lastClippedSamples = 0;
            stats.caps.clear();
        }
    }
    g_openH264Errors = 0;
    g_lastOpenH264Error.clear();
    g_captureWatchdogErrors = 0;
    g_lastCaptureWatchdogError.clear();
    {
        std::lock_guard<std::mutex> statsLock(g_hardwareStatsMutex);
        for (VideoBranchStats& stats : g_hardwareBranchStats) {
            VideoBranchStats resetStats;
            resetStats.branchIndex = stats.branchIndex;
            resetStats.width = stats.width;
            resetStats.height = stats.height;
            resetStats.targetFps = stats.targetFps;
            resetStats.appliedBitrate = stats.appliedBitrate;
            resetStats.appliedMaxBitrate = stats.appliedMaxBitrate;
            stats = resetStats;
        }
    }
    return info.Env().Undefined();
}

Napi::Value GetStats(const Napi::CallbackInfo& info)
{
    Napi::Env env = info.Env();
    std::lock_guard<std::mutex> lock(g_mutex);
    const int64_t firstAudioVideoOffsetUs =
        (g_firstVideoTimestampUs > 0 && g_firstAudioTimestampUs > 0)
            ? SignedTimestampDelta(g_firstAudioTimestampUs, g_firstVideoTimestampUs)
            : 0;
    const int64_t audioElapsedUs =
        (g_firstAudioTimestampUs > 0 && g_lastAudioTimestampUs > 0)
            ? SignedTimestampDelta(g_lastAudioTimestampUs, g_firstAudioTimestampUs)
            : 0;
    const int64_t videoElapsedUs =
        (g_firstVideoTimestampUs > 0 && g_lastVideoTimestampUs > 0)
            ? SignedTimestampDelta(g_lastVideoTimestampUs, g_firstVideoTimestampUs)
            : 0;
    const int64_t audioVideoDriftUs = SignedIntegerDelta(audioElapsedUs, videoElapsedUs);

    Napi::Object stats = Napi::Object::New(env);
    stats.Set("backend", "linux");
    stats.Set("capturing", g_isCapturing.load());
    stats.Set("isCapturing", g_isCapturing.load());
    stats.Set("sourceBackend", g_activeVideoConfig.sourceBackend);
    stats.Set("sourceKind", g_activeVideoConfig.sourceKind);
    stats.Set("sourceHandle", Napi::Number::New(env, static_cast<double>(g_activeVideoConfig.sourceHandle)));
    stats.Set("framesCaptured", Napi::Number::New(env, static_cast<double>(g_framesCaptured)));
    stats.Set("framesEncoded", Napi::Number::New(env, static_cast<double>(g_framesEncoded)));
    stats.Set("keyframesEncoded", Napi::Number::New(env, static_cast<double>(g_keyframesEncoded)));
    stats.Set("deltaFramesEncoded", Napi::Number::New(env, static_cast<double>(g_deltaFramesEncoded)));
    stats.Set("audioSamplesCaptured", Napi::Number::New(env, static_cast<double>(g_audioSamplesCaptured)));
    stats.Set("audioPacketsCaptured", Napi::Number::New(env, static_cast<double>(g_audioPacketsCaptured)));
    stats.Set("audioCount", Napi::Number::New(env, static_cast<double>(g_audioSamplesCaptured)));
    stats.Set("audioNonZeroSamplesCaptured", Napi::Number::New(env, static_cast<double>(g_audioNonZeroSamplesCaptured)));
    stats.Set("audioAbsoluteSampleSum", Napi::Number::New(env, static_cast<double>(g_audioAbsoluteSampleSum)));
    stats.Set("audioPeakAbsoluteSample", Napi::Number::New(env, static_cast<double>(g_audioPeakAbsoluteSample)));
    stats.Set("audioClippedSamplesCaptured", Napi::Number::New(env, static_cast<double>(g_audioClippedSamplesCaptured)));
    stats.Set("audioSilentPackets", Napi::Number::New(env, static_cast<double>(g_audioSilentPackets)));
    stats.Set(
        "audioConsecutiveSilentPackets",
        Napi::Number::New(env, static_cast<double>(g_audioConsecutiveSilentPackets))
    );
    stats.Set(
        "audioMaxConsecutiveSilentPackets",
        Napi::Number::New(env, static_cast<double>(g_audioMaxConsecutiveSilentPackets))
    );
    stats.Set("audioLastPacketAtMs", Napi::Number::New(env, static_cast<double>(g_audioLastPacketAtMs)));
    stats.Set("audioLastNonZeroAtMs", Napi::Number::New(env, static_cast<double>(g_audioLastNonZeroAtMs)));
    stats.Set(
        "audioLastNonZeroSamples",
        Napi::Number::New(env, static_cast<double>(g_audioLastNonZeroSamples))
    );
    stats.Set(
        "audioLastAbsoluteSampleSum",
        Napi::Number::New(env, static_cast<double>(g_audioLastAbsoluteSampleSum))
    );
    stats.Set("audioLastPeakAbsoluteSample", Napi::Number::New(env, static_cast<double>(g_audioLastPeakAbsoluteSample)));
    stats.Set("audioLastClippedSamples", Napi::Number::New(env, static_cast<double>(g_audioLastClippedSamples)));
    stats.Set("sessionClockOriginUs", Napi::Number::New(env, static_cast<double>(g_sessionClockOriginUs)));
    stats.Set("firstVideoTimestampUs", Napi::Number::New(env, static_cast<double>(g_firstVideoTimestampUs)));
    stats.Set("lastVideoTimestampUs", Napi::Number::New(env, static_cast<double>(g_lastVideoTimestampUs)));
    stats.Set("firstVideoFrameObserved", g_firstVideoFrameObserved.load());
    stats.Set("firstVideoFrameWatchdogEnabled", g_firstVideoFrameWatchdogEnabled);
    stats.Set("firstVideoFrameWatchdogTripped", g_firstVideoFrameWatchdogTripped);
    stats.Set(
        "firstVideoFrameWatchdogStartedAtMs",
        Napi::Number::New(env, static_cast<double>(g_firstVideoFrameWatchdogStartedAtMs))
    );
    stats.Set(
        "firstVideoFrameWatchdogTimeoutMs",
        Napi::Number::New(env, static_cast<double>(g_firstVideoFrameWatchdogTimeoutMs))
    );
    stats.Set("firstAudioTimestampUs", Napi::Number::New(env, static_cast<double>(g_firstAudioTimestampUs)));
    stats.Set("lastAudioTimestampUs", Napi::Number::New(env, static_cast<double>(g_lastAudioTimestampUs)));
    stats.Set(
        "firstAudioVideoOffsetUs",
        Napi::Number::New(env, static_cast<double>(firstAudioVideoOffsetUs))
    );
    stats.Set(
        "audioVideoDriftUs",
        Napi::Number::New(env, static_cast<double>(audioVideoDriftUs))
    );
    stats.Set("videoBridgeQueuedPackets", Napi::Number::New(env, static_cast<double>(g_videoBridgeQueuedPackets)));
    stats.Set("videoBridgeDroppedPackets", Napi::Number::New(env, static_cast<double>(g_videoBridgeDroppedPackets)));
    stats.Set(
        "videoBridgeSuppressedDeltaPackets",
        Napi::Number::New(env, static_cast<double>(g_videoBridgeSuppressedDeltaPackets))
    );
    stats.Set("audioBridgeQueuedPackets", Napi::Number::New(env, static_cast<double>(g_audioBridgeQueuedPackets)));
    stats.Set("audioBridgeDroppedPackets", Napi::Number::New(env, static_cast<double>(g_audioBridgeDroppedPackets)));
    const linuxcapture::NativeSinkCounters sinkCounters = g_nativeSinkBridge.snapshotCounters();
    stats.Set("sinkVideoFrames", Napi::Number::New(env, static_cast<double>(sinkCounters.videoFrames)));
    stats.Set("sinkVideoAccepted", Napi::Number::New(env, static_cast<double>(sinkCounters.videoAccepted)));
    stats.Set("sinkVideoRejected", Napi::Number::New(env, static_cast<double>(sinkCounters.videoRejected)));
    stats.Set("sinkVideoSinkGone", Napi::Number::New(env, static_cast<double>(sinkCounters.videoSinkGone)));
    stats.Set("sinkAudioFrames", Napi::Number::New(env, static_cast<double>(sinkCounters.audioFrames)));
    stats.Set("sinkAudioAccepted", Napi::Number::New(env, static_cast<double>(sinkCounters.audioAccepted)));
    stats.Set("sinkAudioRejected", Napi::Number::New(env, static_cast<double>(sinkCounters.audioRejected)));
    stats.Set("sinkAudioSinkGone", Napi::Number::New(env, static_cast<double>(sinkCounters.audioSinkGone)));
    {
        std::lock_guard<std::mutex> audioStatsLock(g_audioSourceStatsMutex);
        Napi::Array audioSourceStats = Napi::Array::New(env, g_audioSourceStats.size());
        for (size_t index = 0; index < g_audioSourceStats.size(); ++index) {
            const AudioSourceStats& source = g_audioSourceStats[index];
            Napi::Object sourceObject = Napi::Object::New(env);
            sourceObject.Set("sourceIndex", Napi::Number::New(env, static_cast<double>(index)));
            sourceObject.Set("pipeWireTargetObject", Napi::Number::New(env, static_cast<double>(source.pipeWireTargetObject)));
            sourceObject.Set("pipeWireNodeId", Napi::Number::New(env, static_cast<double>(source.pipeWireNodeId)));
            sourceObject.Set("pipeWireObjectSerial", Napi::Number::New(env, static_cast<double>(source.pipeWireObjectSerial)));
            sourceObject.Set("processId", Napi::Number::New(env, static_cast<double>(source.processId)));
            sourceObject.Set("applicationName", source.applicationName);
            sourceObject.Set("processBinary", source.processBinary);
            sourceObject.Set("nodeName", source.nodeName);
            sourceObject.Set("mediaName", source.mediaName);
            sourceObject.Set("targetObject", source.targetObject);
            sourceObject.Set("samplesCaptured", Napi::Number::New(env, static_cast<double>(source.samplesCaptured)));
            sourceObject.Set("packetsCaptured", Napi::Number::New(env, static_cast<double>(source.packetsCaptured)));
            sourceObject.Set("nonZeroSamplesCaptured", Napi::Number::New(env, static_cast<double>(source.nonZeroSamplesCaptured)));
            sourceObject.Set("absoluteSampleSum", Napi::Number::New(env, static_cast<double>(source.absoluteSampleSum)));
            sourceObject.Set("peakAbsoluteSample", Napi::Number::New(env, static_cast<double>(source.peakAbsoluteSample)));
            sourceObject.Set("clippedSamplesCaptured", Napi::Number::New(env, static_cast<double>(source.clippedSamplesCaptured)));
            sourceObject.Set("silentPackets", Napi::Number::New(env, static_cast<double>(source.silentPackets)));
            sourceObject.Set(
                "consecutiveSilentPackets",
                Napi::Number::New(env, static_cast<double>(source.consecutiveSilentPackets))
            );
            sourceObject.Set(
                "maxConsecutiveSilentPackets",
                Napi::Number::New(env, static_cast<double>(source.maxConsecutiveSilentPackets))
            );
            sourceObject.Set("lastPacketAtMs", Napi::Number::New(env, static_cast<double>(source.lastPacketAtMs)));
            sourceObject.Set("lastNonZeroAtMs", Napi::Number::New(env, static_cast<double>(source.lastNonZeroAtMs)));
            sourceObject.Set(
                "lastNonZeroSamples",
                Napi::Number::New(env, static_cast<double>(source.lastNonZeroSamples))
            );
            sourceObject.Set(
                "lastAbsoluteSampleSum",
                Napi::Number::New(env, static_cast<double>(source.lastAbsoluteSampleSum))
            );
            sourceObject.Set(
                "lastPeakAbsoluteSample",
                Napi::Number::New(env, static_cast<double>(source.lastPeakAbsoluteSample))
            );
            sourceObject.Set(
                "lastClippedSamples",
                Napi::Number::New(env, static_cast<double>(source.lastClippedSamples))
            );
            sourceObject.Set("caps", source.caps);
            audioSourceStats.Set(index, sourceObject);
        }
        stats.Set("audioSourceStats", audioSourceStats);
    }
    stats.Set("width", g_width);
    stats.Set("height", g_height);
    stats.Set("selectedEncoder", g_selectedVideoEncoder);
    stats.Set("selectedProvider", g_selectedProvider);
    stats.Set("encoderProvider", g_encoderProvider);
    stats.Set("providerTier", g_providerTier);
    stats.Set("isHardwareEncoder", g_isHardwareEncoder);
    stats.Set("isDegradedCpuFallback", g_isDegradedCpuFallback);
    stats.Set("hardwareTransportSatisfied", g_hardwareTransportSatisfied);
    stats.Set("hardwareParityMode", g_hardwareParityMode);
    stats.Set("hardwareSimulcastFpsSatisfied", g_hardwareSimulcastFpsSatisfied);
    stats.Set("dmaBufNegotiated", g_dmaBufNegotiated);
    stats.Set("sourceMemoryFeature", g_sourceMemoryFeature);
    stats.Set("encoderInputMemoryFeature", g_encoderInputMemoryFeature);
    stats.Set("temporalMetadataSource", g_temporalMetadataSource);
    stats.Set("cpuMappedFrameCount", Napi::Number::New(env, static_cast<double>(g_cpuMappedVideoFrames)));
    stats.Set("cpuMappedVideoFrames", Napi::Number::New(env, static_cast<double>(g_cpuMappedVideoFrames)));
    stats.Set("temporalLayerCount", g_activeVideoConfig.temporalLayerCount);
    stats.Set("gopSize", g_activeVideoConfig.gopSize);
    stats.Set("bFrames", g_activeVideoConfig.bFrames);
    stats.Set("enableCABAC", g_activeVideoConfig.enableCABAC);
    stats.Set("lowLatencyMode", g_activeVideoConfig.lowLatencyMode);
    stats.Set("rateControlMode", "cbr");
    stats.Set("videoPipeline", g_videoPipelineDescription);
    stats.Set("audioPipeline", g_audioPipelineDescription);
    {
        std::lock_guard<std::mutex> capsLock(g_capsMutex);
        stats.Set("videoCaps", g_lastVideoCaps);
        stats.Set("audioCaps", g_lastAudioCaps);
    }
    stats.Set("gstBusErrors", Napi::Number::New(env, static_cast<double>(g_gstBusErrors)));
    stats.Set("gstBusEos", Napi::Number::New(env, static_cast<double>(g_gstBusEos)));
    stats.Set("lastGstBusError", g_lastGstBusError);
    stats.Set("openH264Errors", Napi::Number::New(env, static_cast<double>(g_openH264Errors)));
    stats.Set("lastOpenH264Error", g_lastOpenH264Error);
    stats.Set("captureWatchdogErrors", Napi::Number::New(env, static_cast<double>(g_captureWatchdogErrors)));
    stats.Set("lastCaptureWatchdogError", g_lastCaptureWatchdogError);

    Napi::Array providerProbeReport = Napi::Array::New(env, g_providerProbeReports.size());
    for (size_t index = 0; index < g_providerProbeReports.size(); ++index) {
        const linuxcapture::ProviderProbeReport& probe = g_providerProbeReports[index];
        Napi::Object probeObject = Napi::Object::New(env);
        probeObject.Set("provider", probe.provider);
        probeObject.Set("encoder", probe.encoder);
        probeObject.Set("providerTier", probe.providerTier);
        probeObject.Set("probed", probe.probed);
        probeObject.Set("available", probe.available);
        probeObject.Set("selectableForTransport", probe.selectableForTransport);
        probeObject.Set("selectableForSimulcastFps", probe.selectableForSimulcastFps);
        probeObject.Set("isHardwareEncoder", probe.isHardwareEncoder);
        probeObject.Set("temporalSvcSupported", probe.temporalSvcSupported);
        probeObject.Set("temporalLayerCapacity", probe.temporalLayerCapacity);
        probeObject.Set("gpuMemorySupported", probe.gpuMemorySupported);
        probeObject.Set("dmaBufSupported", probe.dmaBufSupported);
        probeObject.Set("memoryFeature", probe.memoryFeature);
        probeObject.Set("hardwareParityMode", probe.hardwareParityMode);
        probeObject.Set("temporalMetadataSource", probe.temporalMetadataSource);
        probeObject.Set("rejectionReason", probe.rejectionReason);
        providerProbeReport.Set(index, probeObject);
    }
    stats.Set("providerProbeReport", providerProbeReport);

    std::vector<VideoBranchStats> hardwareBranchStatsSnapshot;
    {
        std::lock_guard<std::mutex> statsLock(g_hardwareStatsMutex);
        hardwareBranchStatsSnapshot = g_hardwareBranchStats;
    }
    RefreshHardwareVideorateStatsLocked(hardwareBranchStatsSnapshot);
    const bool hardwareStatsActive = !hardwareBranchStatsSnapshot.empty();
    const size_t branchStatsSize = hardwareBranchStatsSnapshot.size();
    Napi::Array branchStats = Napi::Array::New(env, branchStatsSize);
    for (size_t index = 0; index < branchStatsSize; ++index) {
        Napi::Object branchObject = Napi::Object::New(env);
        if (hardwareStatsActive) {
            const VideoBranchStats snapshot = hardwareBranchStatsSnapshot[index];
            const uint64_t observedWindowMs = snapshot.lastFrameAtMs > snapshot.firstFrameAtMs
                ? snapshot.lastFrameAtMs - snapshot.firstFrameAtMs
                : 0;
            const double observedFps = observedWindowMs > 0
                ? (static_cast<double>(snapshot.encodedFrames) * 1000.0) / static_cast<double>(observedWindowMs)
                : 0.0;
            const double byteRate = observedWindowMs > 0
                ? (static_cast<double>(snapshot.bytesEncoded) * 1000.0) / static_cast<double>(observedWindowMs)
                : 0.0;

            branchObject.Set("branchIndex", snapshot.branchIndex);
            branchObject.Set("width", snapshot.width);
            branchObject.Set("height", snapshot.height);
            branchObject.Set("configuredFps", snapshot.targetFps);
            branchObject.Set("targetFps", snapshot.targetFps);
            const auto config = std::find_if(
                g_activeVideoConfig.videoBranches.begin(),
                g_activeVideoConfig.videoBranches.end(),
                [&snapshot](const linuxcapture::VideoBranchConfig& candidate) {
                    return candidate.branchIndex == snapshot.branchIndex;
                });
            branchObject.Set(
                "configuredBitrate",
                config == g_activeVideoConfig.videoBranches.end() ? 0 : config->bitrate);
            branchObject.Set("appliedBitrate", snapshot.appliedBitrate);
            branchObject.Set("appliedMaxBitrate", snapshot.appliedMaxBitrate);
            branchObject.Set("observedFps", observedFps);
            branchObject.Set("droppedFrames", Napi::Number::New(env, static_cast<double>(snapshot.droppedFrames)));
            branchObject.Set("duplicateFrames", Napi::Number::New(env, static_cast<double>(snapshot.duplicateFrames)));
            branchObject.Set("rawFrames", Napi::Number::New(env, static_cast<double>(snapshot.rawFrames)));
            branchObject.Set("encodedFrames", Napi::Number::New(env, static_cast<double>(snapshot.encodedFrames)));
            branchObject.Set("keyframes", Napi::Number::New(env, static_cast<double>(snapshot.keyframes)));
            branchObject.Set("bytesEncoded", Napi::Number::New(env, static_cast<double>(snapshot.bytesEncoded)));
            const bool validBridgeIndex = ValidBridgeBranchIndex(snapshot.branchIndex);
            const uint64_t bridgeQueuedPackets = validBridgeIndex
                ? g_videoBridgeQueuedByBranch[snapshot.branchIndex].load()
                : snapshot.bridgeQueuedPackets;
            const uint64_t bridgeDroppedPackets = validBridgeIndex
                ? g_videoBridgeDroppedByBranch[snapshot.branchIndex].load()
                : snapshot.bridgeDroppedPackets;
            const uint64_t bridgeSuppressedDeltaPackets = validBridgeIndex
                ? g_videoBridgeSuppressedDeltaByBranch[snapshot.branchIndex].load()
                : snapshot.bridgeSuppressedDeltaPackets;
            const uint64_t bridgeKeyframeRecoveryRequests = validBridgeIndex
                ? g_videoBridgeKeyframeRecoveryByBranch[snapshot.branchIndex].load()
                : snapshot.bridgeKeyframeRecoveryRequests;
            branchObject.Set("bridgeQueuedPackets", Napi::Number::New(env, static_cast<double>(bridgeQueuedPackets)));
            branchObject.Set("bridgeDroppedPackets", Napi::Number::New(env, static_cast<double>(bridgeDroppedPackets)));
            branchObject.Set(
                "bridgeSuppressedDeltaPackets",
                Napi::Number::New(env, static_cast<double>(bridgeSuppressedDeltaPackets))
            );
            branchObject.Set(
                "bridgeKeyframeRecoveryRequests",
                Napi::Number::New(env, static_cast<double>(bridgeKeyframeRecoveryRequests))
            );
            branchObject.Set(
                "hardwareKeyframeRequestsAccepted",
                Napi::Number::New(env, static_cast<double>(snapshot.hardwareKeyframeRequestsAccepted))
            );
            branchObject.Set(
                "hardwareKeyframeRequestsFailed",
                Napi::Number::New(env, static_cast<double>(snapshot.hardwareKeyframeRequestsFailed))
            );
            branchObject.Set(
                "lastHardwareKeyframeRequestAtMs",
                Napi::Number::New(env, static_cast<double>(snapshot.lastHardwareKeyframeRequestAtMs))
            );
            branchObject.Set(
                "lastHardwareKeyframeAtMs",
                Napi::Number::New(env, static_cast<double>(snapshot.lastHardwareKeyframeAtMs))
            );
            branchObject.Set(
                "maxHardwareKeyframeRecoveryLatencyMs",
                Napi::Number::New(env, static_cast<double>(snapshot.maxHardwareKeyframeRecoveryLatencyMs))
            );
            branchObject.Set("byteRate", byteRate);
            branchObject.Set("firstFrameAtMs", Napi::Number::New(env, static_cast<double>(snapshot.firstFrameAtMs)));
            branchObject.Set("lastFrameAtMs", Napi::Number::New(env, static_cast<double>(snapshot.lastFrameAtMs)));
            Napi::Array temporalFrameCounts = Napi::Array::New(env, snapshot.temporalFrameCounts.size());
            for (size_t temporalIndex = 0; temporalIndex < snapshot.temporalFrameCounts.size(); ++temporalIndex) {
                temporalFrameCounts.Set(
                    temporalIndex,
                    Napi::Number::New(env, static_cast<double>(snapshot.temporalFrameCounts[temporalIndex]))
                );
            }
            branchObject.Set("temporalFrameCounts", temporalFrameCounts);
            Napi::Object temporalFrameDeltas = Napi::Object::New(env);
            temporalFrameDeltas.Set("t0", Napi::Number::New(env, static_cast<double>(snapshot.temporalFrameCounts[0])));
            temporalFrameDeltas.Set("t1", Napi::Number::New(env, static_cast<double>(snapshot.temporalFrameCounts[1])));
            temporalFrameDeltas.Set("t2", Napi::Number::New(env, static_cast<double>(snapshot.temporalFrameCounts[2])));
            branchObject.Set("temporalFrameDeltas", temporalFrameDeltas);
            branchObject.Set(
                "allTemporalLayersEncoded",
                snapshot.temporalFrameCounts[0] > 0 &&
                    snapshot.temporalFrameCounts[1] > 0 &&
                    snapshot.temporalFrameCounts[2] > 0
            );
        }
        branchStats.Set(index, branchObject);
    }
    stats.Set("branchStats", branchStats);

    Napi::Object portal = Napi::Object::New(env);
    portal.Set("pipeWireFd", g_activeVideoConfig.pipeWireFd);
    portal.Set("pipeWireNodeId", Napi::Number::New(env, static_cast<double>(g_activeVideoConfig.pipeWireNodeId)));
    portal.Set("pipeWireSerial", Napi::Number::New(env, static_cast<double>(g_activeVideoConfig.pipeWireSerial)));
    portal.Set("sourceType", Napi::Number::New(env, static_cast<double>(g_activeVideoConfig.sourceType)));
    portal.Set("label", g_activeVideoConfig.label);
    portal.Set("streamId", g_activeVideoConfig.streamId);
    portal.Set("mappingId", g_activeVideoConfig.mappingId);
    portal.Set("restoreTokenUsed", g_activeVideoConfig.restoreTokenUsed);
    portal.Set("restoreTokenUpdated", g_activeVideoConfig.restoreTokenUpdated);
    Napi::Object portalStreamSize = Napi::Object::New(env);
    portalStreamSize.Set("width", g_activeVideoConfig.sourceWidth);
    portalStreamSize.Set("height", g_activeVideoConfig.sourceHeight);
    portal.Set("streamSize", portalStreamSize);
    stats.Set("portal", portal);

    Napi::Object x11 = Napi::Object::New(env);
    x11.Set("windowXid", Napi::Number::New(env, static_cast<double>(g_activeVideoConfig.sourceHandle)));
    x11.Set("kind", g_activeVideoConfig.sourceKind);
    Napi::Object geometry = Napi::Object::New(env);
    geometry.Set("x", g_activeVideoConfig.sourceX);
    geometry.Set("y", g_activeVideoConfig.sourceY);
    geometry.Set("width", g_activeVideoConfig.sourceWidth);
    geometry.Set("height", g_activeVideoConfig.sourceHeight);
    x11.Set("geometry", geometry);
    stats.Set("x11", x11);

    Napi::Object audio = Napi::Object::New(env);
    audio.Set("mode", g_activeVideoConfig.audioMode);
    Napi::Array audioTargetObjects = Napi::Array::New(env, g_activeVideoConfig.audioPipeWireTargetObjects.size());
    for (size_t index = 0; index < g_activeVideoConfig.audioPipeWireTargetObjects.size(); ++index) {
        audioTargetObjects.Set(index, Napi::Number::New(env, static_cast<double>(g_activeVideoConfig.audioPipeWireTargetObjects[index])));
    }
    audio.Set("pipeWireTargetObjects", audioTargetObjects);
    Napi::Array audioSources = Napi::Array::New(env, g_activeVideoConfig.audioSources.size());
    for (size_t index = 0; index < g_activeVideoConfig.audioSources.size(); ++index) {
        const linuxcapture::AudioSourceMetadata& source = g_activeVideoConfig.audioSources[index];
        Napi::Object sourceObject = Napi::Object::New(env);
        sourceObject.Set("sourceIndex", Napi::Number::New(env, static_cast<double>(index)));
        sourceObject.Set("pipeWireTargetObject", Napi::Number::New(env, static_cast<double>(source.pipeWireTargetObject)));
        sourceObject.Set("pipeWireNodeId", Napi::Number::New(env, static_cast<double>(source.pipeWireNodeId)));
        sourceObject.Set("pipeWireObjectSerial", Napi::Number::New(env, static_cast<double>(source.pipeWireObjectSerial)));
        sourceObject.Set("processId", Napi::Number::New(env, static_cast<double>(source.processId)));
        sourceObject.Set("applicationName", source.applicationName);
        sourceObject.Set("processBinary", source.processBinary);
        sourceObject.Set("nodeName", source.nodeName);
        sourceObject.Set("mediaName", source.mediaName);
        sourceObject.Set("targetObject", source.targetObject);
        audioSources.Set(index, sourceObject);
    }
    audio.Set("sources", audioSources);
    stats.Set("linuxAudio", audio);
    return stats;
}

Napi::Value ListWindows(const Napi::CallbackInfo& info)
{
    return Napi::Array::New(info.Env(), 0);
}

Napi::Value ListMonitors(const Napi::CallbackInfo& info)
{
    return Napi::Array::New(info.Env(), 0);
}

Napi::Value ForceKeyframe(const Napi::CallbackInfo& info)
{
    Napi::Env env = info.Env();
    std::lock_guard<std::mutex> lock(g_mutex);
    if (g_hardwareSimulcastFpsSatisfied && g_videoPipeline) {
        bool requestedAny = false;
        std::string lastError;
        for (const linuxcapture::VideoBranchConfig& branch : g_activeVideoConfig.videoBranches) {
            const std::string encoderName = "videoEncoder" + std::to_string(branch.branchIndex);
            GstElement* encoder = gst_bin_get_by_name(GST_BIN(g_videoPipeline), encoderName.c_str());
            if (!encoder) {
                lastError = "Linux hardware ForceKeyframe could not find " + encoderName;
                continue;
            }

            GstEvent* event = gst_video_event_new_upstream_force_key_unit(GST_CLOCK_TIME_NONE, TRUE, 0);
            const gboolean accepted = gst_element_send_event(encoder, event);
            gst_object_unref(encoder);

            std::lock_guard<std::mutex> statsLock(g_hardwareStatsMutex);
            for (VideoBranchStats& stats : g_hardwareBranchStats) {
                if (stats.branchIndex != branch.branchIndex) {
                    continue;
                }
                if (accepted) {
                    stats.hardwareKeyframeRequestsAccepted += 1;
                    stats.lastHardwareKeyframeRequestAtMs = NowMs();
                    if (ValidBridgeBranchIndex(branch.branchIndex)) {
                        g_videoBridgeNeedsKeyframeRecovery[branch.branchIndex].store(true);
                        g_hardwareSyntheticTemporalSequenceByBranch[branch.branchIndex].store(0);
                    }
                    requestedAny = true;
                } else {
                    stats.hardwareKeyframeRequestsFailed += 1;
                    lastError = "Linux hardware ForceKeyframe was rejected by " + encoderName;
                }
                break;
            }
        }

        if (!requestedAny) {
            g_openH264Errors++;
            g_lastOpenH264Error = lastError.empty()
                ? "Linux hardware ForceKeyframe found no active video encoders"
                : lastError;
        }
        return Napi::Boolean::New(env, requestedAny);
    }

    g_lastOpenH264Error = "Linux ForceKeyframe requires active OpenH264 or hardware video encoders";
    return Napi::Boolean::New(env, false);
}

Napi::Value UpdateAudioTargets(const Napi::CallbackInfo& info)
{
    Napi::Env env = info.Env();
    if (info.Length() < 1 || !info[0].IsObject()) {
        Napi::TypeError::New(env, "updateAudioTargets requires one linuxAudio object").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    try {
        linuxcapture::CaptureConfig updatedConfig;
        std::string activeAudioMode;
        {
            std::lock_guard<std::mutex> lock(g_mutex);
            if (!g_isCapturing.load()) {
                throw std::runtime_error("Linux updateAudioTargets requires an active capture pipeline");
            }
            if (!g_audioPipeline) {
                throw std::runtime_error("Linux updateAudioTargets requires an active audio pipeline");
            }
            if (g_activeVideoConfig.audioMode != "process") {
                throw std::runtime_error("Linux updateAudioTargets is only supported for selected-process audio");
            }
            updatedConfig = g_activeVideoConfig;
            activeAudioMode = g_activeVideoConfig.audioMode;
        }

        linuxcapture::ParseLinuxAudioConfig(info[0].As<Napi::Object>(), activeAudioMode, updatedConfig);

        {
            std::lock_guard<std::mutex> lock(g_mutex);
            if (!g_isCapturing.load() || !g_audioPipeline) {
                throw std::runtime_error("Linux updateAudioTargets lost the active audio pipeline before rebinding");
            }
            if (g_activeVideoConfig.audioMode != activeAudioMode) {
                throw std::runtime_error("Linux updateAudioTargets active audio mode changed before rebinding");
            }

            StopPipeline(g_audioPipeline);
            g_audioProbeSinkContexts.clear();
            g_audioPipelineDescription.clear();

            g_activeVideoConfig.audioPipeWireTargetObjects = updatedConfig.audioPipeWireTargetObjects;
            g_activeVideoConfig.audioSources = updatedConfig.audioSources;
            ResetAudioSilenceWindowCounters();
            ResetAudioSourceStatsForConfig(g_activeVideoConfig);

            g_audioPipelineDescription = BuildAudioPipeline(g_activeVideoConfig);
            g_audioPipeline = LaunchPipeline(g_audioPipelineDescription);
            AttachAudioPipelineCallbacksLocked(g_activeVideoConfig);
            SetPlayingOrThrow(g_audioPipeline, "audio pipeline");
        }

        Napi::Object result = Napi::Object::New(env);
        result.Set("mode", updatedConfig.audioMode);
        Napi::Array targetObjects = Napi::Array::New(env, updatedConfig.audioPipeWireTargetObjects.size());
        for (size_t index = 0; index < updatedConfig.audioPipeWireTargetObjects.size(); ++index) {
            targetObjects.Set(index, Napi::Number::New(env, static_cast<double>(updatedConfig.audioPipeWireTargetObjects[index])));
        }
        result.Set("pipeWireTargetObjects", targetObjects);
        Napi::Array sources = Napi::Array::New(env, updatedConfig.audioSources.size());
        for (size_t index = 0; index < updatedConfig.audioSources.size(); ++index) {
            const linuxcapture::AudioSourceMetadata& source = updatedConfig.audioSources[index];
            Napi::Object sourceObject = Napi::Object::New(env);
            sourceObject.Set("sourceIndex", Napi::Number::New(env, static_cast<double>(index)));
            sourceObject.Set("pipeWireTargetObject", Napi::Number::New(env, static_cast<double>(source.pipeWireTargetObject)));
            sourceObject.Set("pipeWireNodeId", Napi::Number::New(env, static_cast<double>(source.pipeWireNodeId)));
            sourceObject.Set("pipeWireObjectSerial", Napi::Number::New(env, static_cast<double>(source.pipeWireObjectSerial)));
            sourceObject.Set("processId", Napi::Number::New(env, static_cast<double>(source.processId)));
            sourceObject.Set("applicationName", source.applicationName);
            sourceObject.Set("processBinary", source.processBinary);
            sourceObject.Set("nodeName", source.nodeName);
            sourceObject.Set("mediaName", source.mediaName);
            sourceObject.Set("targetObject", source.targetObject);
            sources.Set(index, sourceObject);
        }
        result.Set("sources", sources);
        result.Set("audioPipeline", g_audioPipelineDescription);
        return result;
    } catch (const std::exception& error) {
        Napi::Error::New(env, error.what()).ThrowAsJavaScriptException();
        return env.Undefined();
    }
}

Napi::Value DuplicateFdFromPid(const Napi::CallbackInfo& info)
{
    Napi::Env env = info.Env();
    if (info.Length() != 2 || !info[0].IsNumber() || !info[1].IsNumber()) {
        Napi::TypeError::New(env, "duplicateFdFromPid requires pid and fd numbers").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    try {
        const pid_t pid = static_cast<pid_t>(info[0].As<Napi::Number>().Int32Value());
        const int targetFd = info[1].As<Napi::Number>().Int32Value();
        const int duplicatedFd = linuxcapture::DuplicateChildFd(pid, targetFd);
        return Napi::Number::New(env, duplicatedFd);
    } catch (const std::exception& error) {
        Napi::Error::New(env, error.what()).ThrowAsJavaScriptException();
        return env.Undefined();
    }
}

Napi::Value OnFragmentReady(const Napi::CallbackInfo& info)
{
    RequireFunction(info, "onFragmentReady");
    if (info.Env().IsExceptionPending()) {
        return info.Env().Undefined();
    }
    if (g_fragmentCallback) {
        g_fragmentCallback.Abort();
    }
    g_fragmentCallback = Napi::ThreadSafeFunction::New(
        info.Env(),
        info[0].As<Napi::Function>(),
        "linux-fragment-ready",
        kVideoTsfnQueueLimit,
        1
    );
    return info.Env().Undefined();
}

Napi::Value OnAudioSamples(const Napi::CallbackInfo& info)
{
    RequireFunction(info, "onAudioSamples");
    if (info.Env().IsExceptionPending()) {
        return info.Env().Undefined();
    }
    if (g_audioCallback) {
        g_audioCallback.Abort();
    }
    g_audioCallback = Napi::ThreadSafeFunction::New(
        info.Env(),
        info[0].As<Napi::Function>(),
        "linux-audio-samples",
        kAudioTsfnQueueLimit,
        1
    );
    return info.Env().Undefined();
}

Napi::Value OnCaptureLifecycle(const Napi::CallbackInfo& info)
{
    RequireFunction(info, "onCaptureLifecycle");
    if (info.Env().IsExceptionPending()) {
        return info.Env().Undefined();
    }
    if (g_lifecycleCallback) {
        g_lifecycleCallback.Abort();
    }
    g_lifecycleCallback = Napi::ThreadSafeFunction::New(
        info.Env(),
        info[0].As<Napi::Function>(),
        "linux-capture-lifecycle",
        64,
        1
    );
    return info.Env().Undefined();
}

Napi::Value AttachNativeSink(const Napi::CallbackInfo& info)
{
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

    g_nativeSinkBridge.attach(*sink);
    return Napi::Boolean::New(env, true);
}

Napi::Value DetachNativeSink(const Napi::CallbackInfo& info)
{
    g_nativeSinkBridge.detach();
    return info.Env().Undefined();
}

Napi::Object Init(Napi::Env env, Napi::Object exports)
{
    gst_init(nullptr, nullptr);
    g_providerProbeReports = linuxcapture::ProbeHardwareProviders();
    exports.Set("captureSetup", Napi::Function::New(env, CaptureSetup));
    exports.Set("stopCapture", Napi::Function::New(env, StopCapture));
    exports.Set("isCapturing", Napi::Function::New(env, IsCapturing));
    exports.Set("resetStats", Napi::Function::New(env, ResetStats));
    exports.Set("getStats", Napi::Function::New(env, GetStats));
    exports.Set("listWindows", Napi::Function::New(env, ListWindows));
    exports.Set("listMonitors", Napi::Function::New(env, ListMonitors));
    exports.Set("forceKeyframe", Napi::Function::New(env, ForceKeyframe));
    exports.Set("updateAudioTargets", Napi::Function::New(env, UpdateAudioTargets));
    exports.Set("duplicateFdFromPid", Napi::Function::New(env, DuplicateFdFromPid));
    exports.Set("onFragmentReady", Napi::Function::New(env, OnFragmentReady));
    exports.Set("onAudioSamples", Napi::Function::New(env, OnAudioSamples));
    exports.Set("onCaptureLifecycle", Napi::Function::New(env, OnCaptureLifecycle));
    exports.Set("attachNativeSink", Napi::Function::New(env, AttachNativeSink));
    exports.Set("detachNativeSink", Napi::Function::New(env, DetachNativeSink));
    return exports;
}

} // namespace

NODE_API_MODULE(linux_capture_addon, Init)

#include "CaptureMetrics.h"
#include "FragmentNotifier.h"
#include "speakeasy_native_sink_abi.h"
#include "debug_log.h"
#include <mftransform.h>
#include <algorithm>
#include <stdexcept>
#include <windows.h>

CaptureMetrics& CaptureMetrics::GetInstance() {
    static CaptureMetrics instance;
    return instance;
}

CaptureMetrics::CaptureMetrics()
    : m_captureStartTime(std::chrono::steady_clock::now())
    , m_lastKeyframeTime(std::chrono::steady_clock::now())
{
    m_stats = DetailedStats{};
    wchar_t boundaryTrace[2]{};
    const DWORD boundaryTraceLength = GetEnvironmentVariableW(L"SPEAKEASY_MEDIA_BOUNDARY_TRACE", boundaryTrace, 2);
    if (boundaryTraceLength > 1 || (boundaryTraceLength == 1 && boundaryTrace[0] != L'0' && boundaryTrace[0] != L'1')) {
        throw std::runtime_error("SPEAKEASY_MEDIA_BOUNDARY_TRACE must be 0 or 1");
    }
    m_boundaryEvidence.EnableBoundaryAnchors(boundaryTraceLength == 1 && boundaryTrace[0] == L'1');
    m_boundaryEvidence.Reset();
}

int64_t CaptureMetrics::BoundaryNowUs() {
    static const int64_t frequency = []() {
        LARGE_INTEGER value;
        if (!QueryPerformanceFrequency(&value) || value.QuadPart <= 0) throw std::runtime_error("QPC frequency unavailable");
        return value.QuadPart;
    }();
    LARGE_INTEGER value;
    if (!QueryPerformanceCounter(&value)) throw std::runtime_error("QPC unavailable");
    return (value.QuadPart / frequency) * 1000000 + (value.QuadPart % frequency) * 1000000 / frequency;
}

uint32_t CaptureMetrics::BoundaryThreadId() { return GetCurrentThreadId(); }

void CaptureMetrics::RecordBoundary(captureBoundary::Stage stage, const captureBoundary::Context& context,
    int64_t observedAtUs, int64_t elapsedUs, int32_t branchIndex, uint64_t runtimeGeneration, int32_t result) {
    captureBoundary::Event event;
    event.stage = stage;
    event.context = context;
    event.observerQpcUs = observedAtUs;
    event.elapsedUs = elapsedUs;
    event.branchIndex = branchIndex;
    event.runtimeGeneration = runtimeGeneration;
    event.result = result;
    m_boundaryEvidence.Record(event);
}

Napi::Object CaptureMetrics::BoundaryEvidenceNapi(Napi::Env env) {
    const auto snapshot = m_boundaryEvidence.Read();
    struct ProcessIdentity {
        DWORD pid = GetCurrentProcessId();
        DWORD error = 0;
        std::string created;
        int64_t frequency = 0;
        DWORD frequencyError = 0;
        ProcessIdentity() {
            FILETIME start{}, exited{}, kernel{}, user{};
            if (GetProcessTimes(GetCurrentProcess(), &start, &exited, &kernel, &user))
                created = std::to_string((static_cast<uint64_t>(start.dwHighDateTime) << 32) | start.dwLowDateTime);
            else {
                error = GetLastError();
                if (!error) error = ERROR_GEN_FAILURE;
            }
            LARGE_INTEGER value{};
            if (QueryPerformanceFrequency(&value) && value.QuadPart > 0) frequency = value.QuadPart;
            else {
                frequencyError = GetLastError();
                if (!frequencyError) frequencyError = ERROR_NOT_SUPPORTED;
            }
        }
    };
    static const ProcessIdentity identity;
    const captureBoundary::Identity authority{identity.pid, identity.error, identity.created,
        identity.frequency, identity.frequencyError};
    const auto json = captureBoundary::Serialize(snapshot, authority);
    auto result = Napi::Object::New(env);
    result.Set("captureEpoch", Napi::Number::New(env, snapshot.captureEpoch));
    result.Set("stopped", snapshot.stopped);
    result.Set("json", Napi::String::New(env, json));
    return result;
}


void CaptureMetrics::UpdateTiming(TimingAccumulator& timing, double processingMs, double& avgOut, double& lastOut, double& maxOut) {
    timing.lastMs = processingMs;
    if (processingMs > timing.maxMs) {
        timing.maxMs = processingMs;
    }
    timing.sumMs += processingMs;
    timing.count++;

    avgOut = timing.count > 0 ? timing.sumMs / static_cast<double>(timing.count) : 0.0;
    lastOut = timing.lastMs;
    maxOut = timing.maxMs;
}

void CaptureMetrics::RecordFrameReceived() {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.framesReceived++;
}

void CaptureMetrics::RecordFrameProcessed(double processingMs) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.framesProcessed++;
    m_stats.lastFrameCaptureMs = processingMs;

    if (processingMs > m_stats.maxFrameCaptureMs) {
        m_stats.maxFrameCaptureMs = processingMs;
    }

    m_frameTimeHistory.push_back(processingMs);
    m_frameTimeSum += processingMs;
    if (m_frameTimeHistory.size() > FRAME_TIME_HISTORY_SIZE) {
        m_frameTimeSum -= m_frameTimeHistory.front();
        m_frameTimeHistory.pop_front();
    }

    if (!m_frameTimeHistory.empty()) {
        m_stats.avgFrameCaptureMs = m_frameTimeSum / static_cast<double>(m_frameTimeHistory.size());
    }

    if (processingMs > 100.0) {
        m_stats.encoderStalls++;
        log_debug("CaptureMetrics: Encoder stall detected - " + std::to_string(processingMs) + "ms");
    }
}

void CaptureMetrics::RecordFrameDropped(FrameDropReason reason) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.framesDropped++;
    switch (reason) {
        case FrameDropReason::Throttle:
            m_stats.framesDroppedByThrottle++;
            break;
        case FrameDropReason::PendingReplace:
            m_stats.framesDroppedPendingReplace++;
            break;
        case FrameDropReason::NoDeferredTextureSlot:
            m_stats.framesDroppedNoDeferredTextureSlot++;
            break;
        case FrameDropReason::DeferredRequeueCollision:
            m_stats.framesDroppedDeferredRequeueCollision++;
            break;
        case FrameDropReason::AsyncOverfeedNotAccepting:
            m_stats.framesDroppedAsyncOverfeedNotAccepting++;
            break;
        case FrameDropReason::Generic:
        default:
            break;
    }
}

void CaptureMetrics::RecordGpuConvert(double processingMs) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    UpdateTiming(
        m_gpuConvertTiming,
        processingMs,
        m_stats.avgGpuConvertMs,
        m_stats.lastGpuConvertMs,
        m_stats.maxGpuConvertMs
    );
}

void CaptureMetrics::RecordGpuConvertGpu(double gpuMs) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    UpdateTiming(
        m_gpuConvertGpuTiming,
        gpuMs,
        m_stats.avgGpuConvertGpuMs,
        m_stats.lastGpuConvertGpuMs,
        m_stats.maxGpuConvertGpuMs
    );
}

void CaptureMetrics::RecordGpuSync(double processingMs) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    UpdateTiming(
        m_gpuSyncTiming,
        processingMs,
        m_stats.avgGpuSyncMs,
        m_stats.lastGpuSyncMs,
        m_stats.maxGpuSyncMs
    );
}

void CaptureMetrics::RecordVideoEncode(double processingMs) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    UpdateTiming(
        m_videoEncodeTiming,
        processingMs,
        m_stats.avgVideoEncodeMs,
        m_stats.lastVideoEncodeMs,
        m_stats.maxVideoEncodeMs
    );
}

void CaptureMetrics::RecordVideoInputCall(double processingMs, bool accepted, bool backpressured, bool hadNeedInputToken) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.videoInputCalls++;
    if (accepted) {
        m_stats.videoInputAccepted++;
    }
    if (backpressured) {
        m_stats.videoInputBackpressure++;
        if (hadNeedInputToken) {
            m_stats.videoInputBackpressureWithNeedInput++;
        }
    }
    if (!accepted && !backpressured) {
        m_stats.videoInputErrors++;
    }
    if (!hadNeedInputToken) {
        m_stats.videoInputWithoutNeedInput++;
    }

    UpdateTiming(
        m_videoSubmitTiming,
        processingMs,
        m_stats.avgVideoSubmitMs,
        m_stats.lastVideoSubmitMs,
        m_stats.maxVideoSubmitMs
    );
}

void CaptureMetrics::RecordVideoOutputSample(size_t bytes, double processingMs) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.videoOutputSamples++;
    m_stats.videoOutputBytes += static_cast<uint64_t>(bytes);

    UpdateTiming(
        m_videoDrainTiming,
        processingMs,
        m_stats.avgVideoDrainMs,
        m_stats.lastVideoDrainMs,
        m_stats.maxVideoDrainMs
    );
}

void CaptureMetrics::RecordVideoOutputError(int32_t hrCode) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.videoOutputErrors++;
    m_stats.videoOutputLastErrorHr = hrCode;
}

void CaptureMetrics::RecordVideoAsyncEvent(uint32_t eventType, int32_t pendingInputs) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    switch (eventType) {
        case static_cast<uint32_t>(METransformNeedInput):
            m_stats.videoAsyncNeedInputEvents++;
            break;
        case static_cast<uint32_t>(METransformHaveOutput):
            m_stats.videoAsyncHaveOutputEvents++;
            break;
        case static_cast<uint32_t>(METransformDrainComplete):
            m_stats.videoAsyncDrainCompleteEvents++;
            break;
        default:
            m_stats.videoAsyncOtherEvents++;
            break;
    }

    m_stats.videoPendingNeedInput = pendingInputs;
    if (pendingInputs > m_stats.videoPendingNeedInputMax) {
        m_stats.videoPendingNeedInputMax = pendingInputs;
    }
}

void CaptureMetrics::RecordKeyframe() {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.keyframesGenerated++;
    m_lastKeyframeTime = std::chrono::steady_clock::now();
    m_stats.lastKeyframeTimestamp = std::chrono::duration_cast<std::chrono::milliseconds>(
        m_lastKeyframeTime.time_since_epoch()
    ).count();
}

void CaptureMetrics::RecordEncoderStall() {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.encoderStalls++;
}

void CaptureMetrics::RecordFrameCallbackRecoveryAttempt() {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.frameCallbackRecoveryAttempts++;
}

void CaptureMetrics::RecordFrameCallbackRecoveryResult(bool succeeded) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    if (succeeded) m_stats.frameCallbackRecoverySuccesses++;
    else m_stats.frameCallbackRecoveryFailures++;
}

void CaptureMetrics::RecordFrameCallbackRecoveryCancellation() {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.frameCallbackRecoveryCancellations++;
}

void CaptureMetrics::SetEncoderSelectionSummary(
    const std::string& encoderName,
    const std::string& encoderVendor,
    const std::string& adapterDescription,
    const std::string& adapterLuid,
    bool selectedEncoderD3D11Aware,
    bool omitNv12Stride,
    uint32_t rateControlMode,
    uint32_t qualityPreset,
    bool lowLatencyMode,
    const std::string& inputTypeSummary,
    const std::string& outputTypeSummary) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.selectedEncoderName = encoderName;
    m_stats.selectedEncoderVendor = encoderVendor;
    m_stats.selectedEncoderAdapterDescription = adapterDescription;
    m_stats.selectedEncoderAdapterLuid = adapterLuid;
    m_stats.selectedEncoderD3D11Aware = selectedEncoderD3D11Aware;
    m_stats.effectiveOmitNv12Stride = omitNv12Stride;
    m_stats.effectiveRateControlMode = rateControlMode;
    m_stats.effectiveQualityPreset = qualityPreset;
    m_stats.effectiveLowLatencyMode = lowLatencyMode;
    m_stats.inputTypeSummary = inputTypeSummary;
    m_stats.outputTypeSummary = outputTypeSummary;
}

void CaptureMetrics::SetPipelineMode(const std::string& pipelineMode) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.pipelineMode = pipelineMode.empty() ? "direct" : pipelineMode;
}

void CaptureMetrics::ConfigureTopologyPrimary(uint32_t width, uint32_t height, uint32_t fps, uint32_t bitrate, uint32_t appliedBitrate) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.topologyPrimaryWidth = width;
    m_stats.topologyPrimaryHeight = height;
    m_stats.topologyPrimaryFps = fps;
    m_stats.topologyPrimaryBitrate = bitrate;
    m_stats.topologyPrimaryAppliedBitrate = appliedBitrate;
}

void CaptureMetrics::SetTopologySecondaryBranches(const std::vector<TopologyBranchStats>& branches) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    for (const auto& previous : m_stats.topologySecondaryBranches) {
        if (std::none_of(branches.begin(), branches.end(), [&](const auto& branch) { return branch.branchIndex == previous.branchIndex; }))
            m_stats.retiredTopologyBranches.push_back(previous);
    }
    m_stats.retiredTopologyBranches.erase(std::remove_if(m_stats.retiredTopologyBranches.begin(), m_stats.retiredTopologyBranches.end(),
        [&](const auto& previous) { return std::any_of(branches.begin(), branches.end(), [&](const auto& branch) { return branch.branchIndex == previous.branchIndex; }); }),
        m_stats.retiredTopologyBranches.end());
    m_stats.topologySecondaryBranches = branches;
}

void CaptureMetrics::SetTopologyPrimaryRuntime(const TopologyBranchStats& primary) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.topologyPrimaryRuntime = primary;
}

void CaptureMetrics::SetCaptureState(bool capturing) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.isCapturing = capturing;

    if (capturing) {
        m_captureStartTime = std::chrono::steady_clock::now();
        m_stats.captureStartTime = std::chrono::duration_cast<std::chrono::milliseconds>(
            m_captureStartTime.time_since_epoch()
        ).count();
    }
}

void CaptureMetrics::RecordSinkVideoFeedResult(int32_t feedResult) {
    m_sinkVideoFrames.fetch_add(1, std::memory_order_relaxed);
    switch (feedResult) {
        case kSpeakeasyFeedAccepted:
            m_sinkVideoAccepted.fetch_add(1, std::memory_order_relaxed);
            break;
        case kSpeakeasyFeedSinkGone:
            m_sinkVideoSinkGone.fetch_add(1, std::memory_order_relaxed);
            break;
        default:
            m_sinkVideoRejected.fetch_add(1, std::memory_order_relaxed);
            break;
    }
}

void CaptureMetrics::RecordSinkAudioFeedResult(int32_t feedResult) {
    m_sinkAudioFrames.fetch_add(1, std::memory_order_relaxed);
    switch (feedResult) {
        case kSpeakeasyFeedAccepted:
            m_sinkAudioAccepted.fetch_add(1, std::memory_order_relaxed);
            break;
        case kSpeakeasyFeedSinkGone:
            m_sinkAudioSinkGone.fetch_add(1, std::memory_order_relaxed);
            break;
        default:
            m_sinkAudioRejected.fetch_add(1, std::memory_order_relaxed);
            break;
    }
}

void CaptureMetrics::SetSourceHandle(const std::string& sourceHandle) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.sourceHandle = sourceHandle;
}

void CaptureMetrics::RecordEncoderInputAccepted(uint32_t branchIndex) {
    if (branchIndex >= m_branchBridgeCounters.size()) return;
    m_branchBridgeCounters[branchIndex].encoderInputSamples.fetch_add(1, std::memory_order_relaxed);
}

void CaptureMetrics::RecordEncoderInputDropped(uint32_t branchIndex) {
    if (branchIndex >= m_branchBridgeCounters.size()) return;
    m_branchBridgeCounters[branchIndex].encoderDroppedSamples.fetch_add(1, std::memory_order_relaxed);
}

void CaptureMetrics::RecordVideoBridgeOffered(
    uint32_t branchIndex,
    size_t accessUnitPayloadBytes,
    size_t encoderOutputPayloadBytes,
    size_t cachedParameterSetPrefixBytes) {
    if (branchIndex >= m_branchBridgeCounters.size()) {
        return;
    }
    auto& counters = m_branchBridgeCounters[branchIndex];
    const auto startedAt = std::chrono::steady_clock::now();
    std::lock_guard<std::mutex> lock(counters.mutex);
    counters.encoderOutputFrames.fetch_add(1, std::memory_order_relaxed);
    counters.encoderOutputBytes.fetch_add(encoderOutputPayloadBytes, std::memory_order_relaxed);
    if (cachedParameterSetPrefixBytes > 0) {
        counters.cachedPrefixFrames.fetch_add(1, std::memory_order_relaxed);
        counters.cachedPrefixBytes.fetch_add(cachedParameterSetPrefixBytes, std::memory_order_relaxed);
    }
    counters.offeredSequence += 1;
    counters.offeredFrames.fetch_add(1, std::memory_order_relaxed);
    counters.offeredBytes.fetch_add(accessUnitPayloadBytes, std::memory_order_relaxed);
    counters.pendingFrames.fetch_add(1, std::memory_order_relaxed);
    counters.pendingBytes.fetch_add(accessUnitPayloadBytes, std::memory_order_relaxed);
    const uint64_t elapsedNs = static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::nanoseconds>(
        std::chrono::steady_clock::now() - startedAt).count());
    counters.accountingCallCount += 1;
    counters.accountingTotalNs += elapsedNs;
    counters.accountingMaxNs = std::max(counters.accountingMaxNs, elapsedNs);
}

void CaptureMetrics::RecordVideoBridgeResult(
    uint32_t branchIndex,
    size_t accessUnitPayloadBytes,
    bool accepted) {
    if (branchIndex >= m_branchBridgeCounters.size()) {
        return;
    }
    auto& counters = m_branchBridgeCounters[branchIndex];
    const auto startedAt = std::chrono::steady_clock::now();
    std::lock_guard<std::mutex> lock(counters.mutex);
    counters.completedSequence += 1;
    if (accepted) {
        counters.acceptedFrames.fetch_add(1, std::memory_order_relaxed);
        counters.acceptedBytes.fetch_add(accessUnitPayloadBytes, std::memory_order_relaxed);
    } else {
        counters.rejectedFrames.fetch_add(1, std::memory_order_relaxed);
        counters.rejectedBytes.fetch_add(accessUnitPayloadBytes, std::memory_order_relaxed);
    }
    counters.pendingFrames.fetch_sub(1, std::memory_order_relaxed);
    counters.pendingBytes.fetch_sub(accessUnitPayloadBytes, std::memory_order_relaxed);
    const uint64_t elapsedNs = static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::nanoseconds>(
        std::chrono::steady_clock::now() - startedAt).count());
    counters.accountingCallCount += 1;
    counters.accountingTotalNs += elapsedNs;
    counters.accountingMaxNs = std::max(counters.accountingMaxNs, elapsedNs);
}

void CaptureMetrics::SetAudioCaptureSelection(
    const std::string& mode,
    const std::vector<uint32_t>& roots,
    bool excludesRoot) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.audioCaptureMode = mode;
    m_stats.audioActivationRoots = roots;
    m_stats.audioActivationExcludesRoot = excludesRoot;
}

void CaptureMetrics::RecordAudioCaptureCallback() {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.audioCallbackCount++;
}

void CaptureMetrics::RecordAudioCaptureBuffer(
    const int16_t* samples,
    size_t sampleCount,
    bool silent,
    int64_t timestampUs) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.audioBufferCount++;
    m_stats.audioSampleCount += sampleCount;
    if (silent) {
        m_stats.audioSilentFlagBufferCount++;
    }
    if (m_stats.firstAudioPcmTimestampUs < 0) {
        m_stats.firstAudioPcmTimestampUs = timestampUs;
    }
    m_stats.lastAudioPcmTimestampUs = timestampUs;
    if (!silent && samples) {
        for (size_t index = 0; index < sampleCount; ++index) {
            const int32_t sample = samples[index];
            const uint32_t absoluteSample = static_cast<uint32_t>(sample < 0 ? -sample : sample);
            if (absoluteSample > 0) {
                m_stats.audioNonZeroSampleCount++;
            }
            m_stats.audioPeakAbsoluteSample = std::max(m_stats.audioPeakAbsoluteSample, absoluteSample);
        }
    }
}

void CaptureMetrics::RecordAudioMixerOutcome(
    uint64_t lateBuckets,
    uint64_t duplicateBuckets,
    uint64_t missingSources,
    uint64_t clippedSamples) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.audioMixerLateBucketCount += lateBuckets;
    m_stats.audioMixerDuplicateBucketCount += duplicateBuckets;
    m_stats.audioMixerMissingSourceCount += missingSources;
    m_stats.audioMixerClippedSampleCount += clippedSamples;
}

void CaptureMetrics::RecordPacketBufferPoolAcquire(bool reusedFromPool) {
    if (reusedFromPool) {
        m_packetBufferPoolAcquireHits.fetch_add(1, std::memory_order_relaxed);
    } else {
        m_packetBufferPoolAcquireMisses.fetch_add(1, std::memory_order_relaxed);
    }
}

void CaptureMetrics::RecordPacketBufferPoolRelease(PacketBufferPoolReleaseOutcome outcome) noexcept {
    switch (outcome) {
        case PacketBufferPoolReleaseOutcome::Retained:
            m_packetBufferPoolReleaseRetained.fetch_add(1, std::memory_order_relaxed);
            break;
        case PacketBufferPoolReleaseOutcome::DiscardedPoolFull:
            m_packetBufferPoolReleaseDiscardedPoolFull.fetch_add(1, std::memory_order_relaxed);
            break;
        case PacketBufferPoolReleaseOutcome::DiscardedOversizedCapacity:
            m_packetBufferPoolReleaseDiscardedOversized.fetch_add(1, std::memory_order_relaxed);
            break;
    }
}

CaptureMetrics::DetailedStats CaptureMetrics::GetStats() {
    std::lock_guard<std::mutex> lock(m_statsMutex);

    auto stats = m_stats;
    stats.packetsQueued = GetPacketsQueued();
    stats.packetsDropped = GetPacketsDropped();
    stats.sinkVideoFrames = m_sinkVideoFrames.load(std::memory_order_relaxed);
    stats.sinkVideoAccepted = m_sinkVideoAccepted.load(std::memory_order_relaxed);
    stats.sinkVideoRejected = m_sinkVideoRejected.load(std::memory_order_relaxed);
    stats.sinkVideoSinkGone = m_sinkVideoSinkGone.load(std::memory_order_relaxed);
    stats.sinkAudioFrames = m_sinkAudioFrames.load(std::memory_order_relaxed);
    stats.sinkAudioAccepted = m_sinkAudioAccepted.load(std::memory_order_relaxed);
    stats.sinkAudioRejected = m_sinkAudioRejected.load(std::memory_order_relaxed);
    stats.sinkAudioSinkGone = m_sinkAudioSinkGone.load(std::memory_order_relaxed);
    stats.packetBufferPoolAcquireHits = m_packetBufferPoolAcquireHits.load(std::memory_order_relaxed);
    stats.packetBufferPoolAcquireMisses = m_packetBufferPoolAcquireMisses.load(std::memory_order_relaxed);
    stats.packetBufferPoolReleaseRetained = m_packetBufferPoolReleaseRetained.load(std::memory_order_relaxed);
    stats.packetBufferPoolReleaseDiscardedPoolFull = m_packetBufferPoolReleaseDiscardedPoolFull.load(std::memory_order_relaxed);
    stats.packetBufferPoolReleaseDiscardedOversized = m_packetBufferPoolReleaseDiscardedOversized.load(std::memory_order_relaxed);

    auto populateBridgeCounters = [this](TopologyBranchStats& branch) {
        if (branch.branchIndex >= m_branchBridgeCounters.size()) {
            return;
        }
        auto& counters = m_branchBridgeCounters[branch.branchIndex];
        {
            std::lock_guard<std::mutex> bridgeLock(counters.mutex);
            branch.inputSamples = counters.encoderInputSamples.load(std::memory_order_relaxed);
            branch.droppedSamples = counters.encoderDroppedSamples.load(std::memory_order_relaxed);
            branch.mfEncoderOutputFrames =
                counters.encoderOutputFrames.load(std::memory_order_relaxed);
            branch.mfEncoderOutputAccessUnitPayloadBytes =
                counters.encoderOutputBytes.load(std::memory_order_relaxed);
            branch.cachedParameterSetPrefixAddedFrames =
                counters.cachedPrefixFrames.load(std::memory_order_relaxed);
            branch.cachedParameterSetPrefixAddedBytes =
                counters.cachedPrefixBytes.load(std::memory_order_relaxed);
            branch.bridgeOfferedFrames = counters.offeredFrames.load(std::memory_order_relaxed);
            branch.bridgeOfferedAccessUnitPayloadBytes =
                counters.offeredBytes.load(std::memory_order_relaxed);
            branch.bridgeAcceptedFrames = counters.acceptedFrames.load(std::memory_order_relaxed);
            branch.bridgeAcceptedAccessUnitPayloadBytes =
                counters.acceptedBytes.load(std::memory_order_relaxed);
            branch.bridgeRejectedFrames = counters.rejectedFrames.load(std::memory_order_relaxed);
            branch.bridgeRejectedAccessUnitPayloadBytes =
                counters.rejectedBytes.load(std::memory_order_relaxed);
            branch.bridgePendingFrames = counters.pendingFrames.load(std::memory_order_relaxed);
            branch.bridgePendingAccessUnitPayloadBytes =
                counters.pendingBytes.load(std::memory_order_relaxed);
            branch.bridgeOfferedSequence = counters.offeredSequence;
            branch.bridgeCompletedSequence = counters.completedSequence;
            branch.bridgeAccountingCallCount = counters.accountingCallCount;
            branch.bridgeAccountingTotalNs = counters.accountingTotalNs;
            branch.bridgeAccountingMaxNs = counters.accountingMaxNs;
        }
    };
    populateBridgeCounters(stats.topologyPrimaryRuntime);
    for (auto& branch : stats.topologySecondaryBranches) {
        populateBridgeCounters(branch);
    }

    for (auto& branch : stats.retiredTopologyBranches) populateBridgeCounters(branch);

    if (stats.isCapturing) {
        auto now = std::chrono::steady_clock::now();
        stats.uptimeMs = std::chrono::duration_cast<std::chrono::milliseconds>(
            now - m_captureStartTime
        ).count();
    }

    if (stats.lastKeyframeTimestamp > 0) {
        auto now = std::chrono::steady_clock::now();
        auto keyframeAge = std::chrono::duration_cast<std::chrono::milliseconds>(
            now - m_lastKeyframeTime
        ).count();

        if (keyframeAge > 3000 && stats.isCapturing) {
            log_debug("CaptureMetrics: Keyframe age exceeds 3 seconds: " + std::to_string(keyframeAge) + "ms");
        }
    }

    stats.capturedAtMonoNs = static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::nanoseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count());
    return stats;
}

void CaptureMetrics::SetCaptureIdentity(uint64_t identity) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    if (!identity || m_stats.captureIdentity) throw std::logic_error("Capture metrics identity is already assigned");
    m_stats.captureIdentity = identity;
}

void CaptureMetrics::SetSourceValidity(uint32_t width, uint32_t height, const std::string& reason) {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.sourceWidth = width;
    m_stats.sourceHeight = height;
    m_stats.sourceValidityReason = reason;
    if (m_stats.encoderStartDisposition != "started" && m_stats.encoderStartDisposition != "rebuilding") {
        m_stats.encoderStartDisposition = reason == "valid" ? "not-started" : "awaiting-valid-source";
    }
}

void CaptureMetrics::BeginEncoderTopology() {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats.encoderEpoch.Begin();
    if (m_stats.encoderEpoch.rebuilding) m_stats.encoderStartDisposition = "rebuilding";
    m_stats.encoderAdmissionMonoNs = 0;
    m_stats.encoderAdmissionBranches.clear();
}

void CaptureMetrics::CaptureEncoderCounterOrigins() {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    std::vector<CaptureEncoderCounters> origins;
    for (auto& counters : m_branchBridgeCounters) {
        std::lock_guard<std::mutex> bridgeLock(counters.mutex);
        origins.push_back({ counters.encoderInputSamples.load(std::memory_order_relaxed),
            counters.encoderDroppedSamples.load(std::memory_order_relaxed),
            counters.encoderOutputFrames.load(std::memory_order_relaxed) });
    }
    m_stats.encoderEpoch.CaptureOrigins(std::move(origins));
}

void CaptureMetrics::AdmitEncoderStart() {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    if (!m_stats.captureIdentity || m_stats.sourceHandle.empty() || !m_stats.topologyPrimaryRuntime.configuredFps ||
        m_stats.sourceValidityReason != "valid") throw std::logic_error("Encoder admission requires native source and primary runtime authority");
    auto branches = m_stats.topologySecondaryBranches;
    branches.insert(branches.begin(), m_stats.topologyPrimaryRuntime);
    for (auto& branch : branches) {
        if (!branch.configuredFps || branch.configuredFps > 240 || branch.branchIndex >= m_branchBridgeCounters.size())
            throw std::logic_error("Encoder admission requires configured branches");
        auto& counters = m_branchBridgeCounters[branch.branchIndex];
        std::lock_guard<std::mutex> bridgeLock(counters.mutex);
        m_stats.encoderEpoch.CheckAdmission(branch.branchIndex,
            { branch.inputSamples, branch.droppedSamples, branch.mfEncoderOutputFrames },
            { counters.encoderInputSamples.load(std::memory_order_relaxed),
                counters.encoderDroppedSamples.load(std::memory_order_relaxed),
                counters.encoderOutputFrames.load(std::memory_order_relaxed) });
        branch.counterOrigin = m_stats.encoderEpoch.origins[branch.branchIndex];
    }
    m_stats.encoderEpoch.Admit();
    m_stats.encoderAdmissionMonoNs = static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::nanoseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count());
    m_stats.encoderAdmissionBranches = std::move(branches);
    m_stats.encoderStartDisposition = "started";
}

bool CaptureMetrics::EncoderTopologyRebuilding() {
    std::lock_guard<std::mutex> lock(m_statsMutex);
    return m_stats.encoderEpoch.rebuilding;
}

void CaptureMetrics::Reset() {
    m_boundaryEvidence.Reset();
    std::lock_guard<std::mutex> lock(m_statsMutex);
    m_stats = DetailedStats{};
    m_frameTimeHistory.clear();
    m_frameTimeSum = 0.0;
    m_gpuConvertTiming = TimingAccumulator{};
    m_gpuConvertGpuTiming = TimingAccumulator{};
    m_gpuSyncTiming = TimingAccumulator{};
    m_videoEncodeTiming = TimingAccumulator{};
    m_videoSubmitTiming = TimingAccumulator{};
    m_videoDrainTiming = TimingAccumulator{};
    m_captureStartTime = std::chrono::steady_clock::now();
    m_lastKeyframeTime = std::chrono::steady_clock::now();
    m_sinkVideoFrames.store(0, std::memory_order_relaxed);
    m_sinkVideoAccepted.store(0, std::memory_order_relaxed);
    m_sinkVideoRejected.store(0, std::memory_order_relaxed);
    m_sinkVideoSinkGone.store(0, std::memory_order_relaxed);
    m_sinkAudioFrames.store(0, std::memory_order_relaxed);
    m_sinkAudioAccepted.store(0, std::memory_order_relaxed);
    m_sinkAudioRejected.store(0, std::memory_order_relaxed);
    m_sinkAudioSinkGone.store(0, std::memory_order_relaxed);
    m_packetBufferPoolAcquireHits.store(0, std::memory_order_relaxed);
    m_packetBufferPoolAcquireMisses.store(0, std::memory_order_relaxed);
    m_packetBufferPoolReleaseRetained.store(0, std::memory_order_relaxed);
    m_packetBufferPoolReleaseDiscardedPoolFull.store(0, std::memory_order_relaxed);
    m_packetBufferPoolReleaseDiscardedOversized.store(0, std::memory_order_relaxed);
    for (auto& counters : m_branchBridgeCounters) {
        std::lock_guard<std::mutex> bridgeLock(counters.mutex);
        counters.encoderInputSamples.store(0, std::memory_order_relaxed);
        counters.encoderDroppedSamples.store(0, std::memory_order_relaxed);
        counters.encoderOutputFrames.store(0, std::memory_order_relaxed);
        counters.encoderOutputBytes.store(0, std::memory_order_relaxed);
        counters.cachedPrefixFrames.store(0, std::memory_order_relaxed);
        counters.cachedPrefixBytes.store(0, std::memory_order_relaxed);
        counters.offeredFrames.store(0, std::memory_order_relaxed);
        counters.offeredBytes.store(0, std::memory_order_relaxed);
        counters.acceptedFrames.store(0, std::memory_order_relaxed);
        counters.acceptedBytes.store(0, std::memory_order_relaxed);
        counters.rejectedFrames.store(0, std::memory_order_relaxed);
        counters.rejectedBytes.store(0, std::memory_order_relaxed);
        counters.pendingFrames.store(0, std::memory_order_relaxed);
        counters.pendingBytes.store(0, std::memory_order_relaxed);
        counters.offeredSequence = 0;
        counters.completedSequence = 0;
        counters.accountingCallCount = 0;
        counters.accountingTotalNs = 0;
        counters.accountingMaxNs = 0;
    }
}

Napi::Value CaptureMetrics::GetStatsNapi(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    try {
        DetailedStats stats = CaptureMetrics::GetInstance().GetStats();
        const auto hasEncoderInput = [](const TopologyBranchStats& branch) {
            return branch.inputSamples || branch.droppedSamples || branch.mfEncoderOutputFrames ||
                branch.mfEncoderOutputAccessUnitPayloadBytes || branch.bridgeOfferedFrames || branch.bridgeOfferedAccessUnitPayloadBytes ||
                branch.bridgeOfferedSequence || branch.bridgeCompletedSequence || branch.bridgePendingFrames || branch.bridgePendingAccessUnitPayloadBytes;
        };
        if (stats.encoderStartDisposition != "started" && stats.encoderStartDisposition != "rebuilding" &&
            (hasEncoderInput(stats.topologyPrimaryRuntime) ||
                std::any_of(stats.topologySecondaryBranches.begin(), stats.topologySecondaryBranches.end(), hasEncoderInput) ||
                stats.sinkVideoFrames || stats.videoOutputSamples)) {
            throw std::logic_error("Pending capture has encoder or bridge input");
        }

        Napi::Object result = Napi::Object::New(env);
        result.Set("captureBoundaryEvidence", CaptureMetrics::GetInstance().BoundaryEvidenceNapi(env));

        result.Set("framesReceived", Napi::Number::New(env, static_cast<double>(stats.framesReceived)));
        result.Set("framesProcessed", Napi::Number::New(env, static_cast<double>(stats.framesProcessed)));
        result.Set("framesDropped", Napi::Number::New(env, static_cast<double>(stats.framesDropped)));
        result.Set("framesDroppedByThrottle", Napi::Number::New(env, static_cast<double>(stats.framesDroppedByThrottle)));
        result.Set("framesDroppedPendingReplace", Napi::Number::New(env, static_cast<double>(stats.framesDroppedPendingReplace)));
        result.Set("framesDroppedNoDeferredTextureSlot", Napi::Number::New(env, static_cast<double>(stats.framesDroppedNoDeferredTextureSlot)));
        result.Set("framesDroppedDeferredRequeueCollision", Napi::Number::New(env, static_cast<double>(stats.framesDroppedDeferredRequeueCollision)));
        result.Set("framesDroppedAsyncOverfeedNotAccepting", Napi::Number::New(env, static_cast<double>(stats.framesDroppedAsyncOverfeedNotAccepting)));

        result.Set("avgFrameCaptureMs", Napi::Number::New(env, stats.avgFrameCaptureMs));
        result.Set("maxFrameCaptureMs", Napi::Number::New(env, stats.maxFrameCaptureMs));
        result.Set("lastFrameCaptureMs", Napi::Number::New(env, stats.lastFrameCaptureMs));
        result.Set("avgGpuConvertMs", Napi::Number::New(env, stats.avgGpuConvertMs));
        result.Set("maxGpuConvertMs", Napi::Number::New(env, stats.maxGpuConvertMs));
        result.Set("lastGpuConvertMs", Napi::Number::New(env, stats.lastGpuConvertMs));
        result.Set("avgGpuConvertGpuMs", Napi::Number::New(env, stats.avgGpuConvertGpuMs));
        result.Set("maxGpuConvertGpuMs", Napi::Number::New(env, stats.maxGpuConvertGpuMs));
        result.Set("lastGpuConvertGpuMs", Napi::Number::New(env, stats.lastGpuConvertGpuMs));
        result.Set("avgGpuSyncMs", Napi::Number::New(env, stats.avgGpuSyncMs));
        result.Set("maxGpuSyncMs", Napi::Number::New(env, stats.maxGpuSyncMs));
        result.Set("lastGpuSyncMs", Napi::Number::New(env, stats.lastGpuSyncMs));
        result.Set("avgVideoEncodeMs", Napi::Number::New(env, stats.avgVideoEncodeMs));
        result.Set("maxVideoEncodeMs", Napi::Number::New(env, stats.maxVideoEncodeMs));
        result.Set("lastVideoEncodeMs", Napi::Number::New(env, stats.lastVideoEncodeMs));
        result.Set("avgVideoSubmitMs", Napi::Number::New(env, stats.avgVideoSubmitMs));
        result.Set("maxVideoSubmitMs", Napi::Number::New(env, stats.maxVideoSubmitMs));
        result.Set("lastVideoSubmitMs", Napi::Number::New(env, stats.lastVideoSubmitMs));
        result.Set("avgVideoDrainMs", Napi::Number::New(env, stats.avgVideoDrainMs));
        result.Set("maxVideoDrainMs", Napi::Number::New(env, stats.maxVideoDrainMs));
        result.Set("lastVideoDrainMs", Napi::Number::New(env, stats.lastVideoDrainMs));

        result.Set("tsfnQueueMax", Napi::Number::New(env, stats.tsfnQueueMax));
        result.Set("packetsQueued", Napi::Number::New(env, static_cast<double>(stats.packetsQueued)));
        result.Set("packetsDropped", Napi::Number::New(env, static_cast<double>(stats.packetsDropped)));

        result.Set("sinkVideoFrames", Napi::Number::New(env, static_cast<double>(stats.sinkVideoFrames)));
        result.Set("sinkVideoAccepted", Napi::Number::New(env, static_cast<double>(stats.sinkVideoAccepted)));
        result.Set("sinkVideoRejected", Napi::Number::New(env, static_cast<double>(stats.sinkVideoRejected)));
        result.Set("sinkVideoSinkGone", Napi::Number::New(env, static_cast<double>(stats.sinkVideoSinkGone)));
        result.Set("sinkAudioFrames", Napi::Number::New(env, static_cast<double>(stats.sinkAudioFrames)));
        result.Set("sinkAudioAccepted", Napi::Number::New(env, static_cast<double>(stats.sinkAudioAccepted)));
        result.Set("sinkAudioRejected", Napi::Number::New(env, static_cast<double>(stats.sinkAudioRejected)));
        result.Set("sinkAudioSinkGone", Napi::Number::New(env, static_cast<double>(stats.sinkAudioSinkGone)));
        result.Set("audioCaptureMode", Napi::String::New(env, stats.audioCaptureMode));
        Napi::Array audioActivationRoots = Napi::Array::New(env, stats.audioActivationRoots.size());
        for (size_t index = 0; index < stats.audioActivationRoots.size(); ++index) {
            audioActivationRoots.Set(index, Napi::Number::New(env, stats.audioActivationRoots[index]));
        }
        result.Set("audioActivationRoots", audioActivationRoots);
        result.Set("audioActivationExcludesRoot", Napi::Boolean::New(env, stats.audioActivationExcludesRoot));
        result.Set("audioCallbackCount", Napi::Number::New(env, static_cast<double>(stats.audioCallbackCount)));
        result.Set("audioBufferCount", Napi::Number::New(env, static_cast<double>(stats.audioBufferCount)));
        result.Set("audioSampleCount", Napi::Number::New(env, static_cast<double>(stats.audioSampleCount)));
        result.Set("audioSilentFlagBufferCount", Napi::Number::New(env, static_cast<double>(stats.audioSilentFlagBufferCount)));
        result.Set("audioNonZeroSampleCount", Napi::Number::New(env, static_cast<double>(stats.audioNonZeroSampleCount)));
        result.Set("audioPeakAbsoluteSample", Napi::Number::New(env, stats.audioPeakAbsoluteSample));
        result.Set("firstAudioPcmTimestampUs", Napi::Number::New(env, static_cast<double>(stats.firstAudioPcmTimestampUs)));
        result.Set("lastAudioPcmTimestampUs", Napi::Number::New(env, static_cast<double>(stats.lastAudioPcmTimestampUs)));
        result.Set("audioMixerLateBucketCount", Napi::Number::New(env, static_cast<double>(stats.audioMixerLateBucketCount)));
        result.Set("audioMixerDuplicateBucketCount", Napi::Number::New(env, static_cast<double>(stats.audioMixerDuplicateBucketCount)));
        result.Set("audioMixerMissingSourceCount", Napi::Number::New(env, static_cast<double>(stats.audioMixerMissingSourceCount)));
        result.Set("audioMixerClippedSampleCount", Napi::Number::New(env, static_cast<double>(stats.audioMixerClippedSampleCount)));

        result.Set("packetBufferPoolAcquireHits", Napi::Number::New(env, static_cast<double>(stats.packetBufferPoolAcquireHits)));
        result.Set("packetBufferPoolAcquireMisses", Napi::Number::New(env, static_cast<double>(stats.packetBufferPoolAcquireMisses)));
        result.Set("packetBufferPoolReleaseRetained", Napi::Number::New(env, static_cast<double>(stats.packetBufferPoolReleaseRetained)));
        result.Set("packetBufferPoolReleaseDiscardedPoolFull", Napi::Number::New(env, static_cast<double>(stats.packetBufferPoolReleaseDiscardedPoolFull)));
        result.Set("packetBufferPoolReleaseDiscardedOversized", Napi::Number::New(env, static_cast<double>(stats.packetBufferPoolReleaseDiscardedOversized)));

        double dropRate = (stats.packetsQueued + stats.packetsDropped > 0)
            ? (static_cast<double>(stats.packetsDropped) / (stats.packetsQueued + stats.packetsDropped)) * 100.0
            : 0.0;
        result.Set("tsfnQueueDropRate", Napi::Number::New(env, dropRate));
        result.Set("tsfnQueuePercent", Napi::Number::New(env, dropRate));

        result.Set("videoInputCalls", Napi::Number::New(env, static_cast<double>(stats.videoInputCalls)));
        result.Set("videoInputAccepted", Napi::Number::New(env, static_cast<double>(stats.videoInputAccepted)));
        result.Set("videoInputBackpressure", Napi::Number::New(env, static_cast<double>(stats.videoInputBackpressure)));
        result.Set("videoInputBackpressureWithNeedInput", Napi::Number::New(env, static_cast<double>(stats.videoInputBackpressureWithNeedInput)));
        result.Set("videoInputErrors", Napi::Number::New(env, static_cast<double>(stats.videoInputErrors)));
        result.Set("videoInputWithoutNeedInput", Napi::Number::New(env, static_cast<double>(stats.videoInputWithoutNeedInput)));
        result.Set("videoOutputSamples", Napi::Number::New(env, static_cast<double>(stats.videoOutputSamples)));
        result.Set("videoOutputBytes", Napi::Number::New(env, static_cast<double>(stats.videoOutputBytes)));
        result.Set("videoOutputErrors", Napi::Number::New(env, static_cast<double>(stats.videoOutputErrors)));
        result.Set("videoOutputLastErrorHr", Napi::Number::New(env, stats.videoOutputLastErrorHr));
        result.Set("videoAsyncNeedInputEvents", Napi::Number::New(env, static_cast<double>(stats.videoAsyncNeedInputEvents)));
        result.Set("videoAsyncHaveOutputEvents", Napi::Number::New(env, static_cast<double>(stats.videoAsyncHaveOutputEvents)));
        result.Set("videoAsyncDrainCompleteEvents", Napi::Number::New(env, static_cast<double>(stats.videoAsyncDrainCompleteEvents)));
        result.Set("videoAsyncOtherEvents", Napi::Number::New(env, static_cast<double>(stats.videoAsyncOtherEvents)));
        result.Set("videoPendingNeedInput", Napi::Number::New(env, static_cast<double>(stats.videoPendingNeedInput)));
        result.Set("videoPendingNeedInputMax", Napi::Number::New(env, static_cast<double>(stats.videoPendingNeedInputMax)));

        result.Set("lastKeyframeTimestamp", Napi::Number::New(env, static_cast<double>(stats.lastKeyframeTimestamp)));
        result.Set("keyframesGenerated", Napi::Number::New(env, stats.keyframesGenerated));
        result.Set("encoderStalls", Napi::Number::New(env, stats.encoderStalls));
        result.Set("frameCallbackRecoveryAttempts", Napi::Number::New(env, stats.frameCallbackRecoveryAttempts));
        result.Set("frameCallbackRecoverySuccesses", Napi::Number::New(env, stats.frameCallbackRecoverySuccesses));
        result.Set("frameCallbackRecoveryFailures", Napi::Number::New(env, stats.frameCallbackRecoveryFailures));
        result.Set("frameCallbackRecoveryCancellations", Napi::Number::New(env, stats.frameCallbackRecoveryCancellations));
        result.Set("selectedEncoderName", stats.selectedEncoderName.empty()
            ? env.Null()
            : Napi::String::New(env, stats.selectedEncoderName));
        result.Set("selectedEncoderVendor", stats.selectedEncoderVendor.empty()
            ? env.Null()
            : Napi::String::New(env, stats.selectedEncoderVendor));
        result.Set("selectedEncoderAdapterDescription", stats.selectedEncoderAdapterDescription.empty()
            ? env.Null()
            : Napi::String::New(env, stats.selectedEncoderAdapterDescription));
        result.Set("selectedEncoderAdapterLuid", stats.selectedEncoderAdapterLuid.empty()
            ? env.Null()
            : Napi::String::New(env, stats.selectedEncoderAdapterLuid));
        result.Set("selectedEncoderD3D11Aware", Napi::Boolean::New(env, stats.selectedEncoderD3D11Aware));
        result.Set("effectiveOmitNv12Stride", Napi::Boolean::New(env, stats.effectiveOmitNv12Stride));
        result.Set("effectiveRateControlMode", Napi::Number::New(env, stats.effectiveRateControlMode));
        result.Set("effectiveQualityPreset", Napi::Number::New(env, stats.effectiveQualityPreset));
        result.Set("effectiveLowLatencyMode", Napi::Boolean::New(env, stats.effectiveLowLatencyMode));
        result.Set("inputTypeSummary", stats.inputTypeSummary.empty()
            ? env.Null()
            : Napi::String::New(env, stats.inputTypeSummary));
        result.Set("outputTypeSummary", stats.outputTypeSummary.empty()
            ? env.Null()
            : Napi::String::New(env, stats.outputTypeSummary));
        result.Set("pipelineMode", Napi::String::New(env, stats.pipelineMode.empty() ? "direct" : stats.pipelineMode));
        result.Set("sourceHandle", stats.sourceHandle.empty()
            ? env.Null()
            : Napi::String::New(env, stats.sourceHandle));
        result.Set("capturedAtMonoNs", Napi::String::New(env, std::to_string(stats.capturedAtMonoNs)));
        Napi::Object encoderStart = Napi::Object::New(env);
        encoderStart.Set("disposition", stats.encoderStartDisposition);
        encoderStart.Set("topologyEpoch", Napi::Number::New(env, static_cast<double>(stats.encoderEpoch.epoch)));
        encoderStart.Set("captureIdentity", Napi::Number::New(env, static_cast<double>(stats.captureIdentity)));
        encoderStart.Set("sourceIdentity", stats.sourceHandle);
        Napi::Object source = Napi::Object::New(env);
        source.Set("width", Napi::Number::New(env, stats.sourceWidth));
        source.Set("height", Napi::Number::New(env, stats.sourceHeight));
        source.Set("reason", stats.sourceValidityReason);
        encoderStart.Set("source", source);
        encoderStart.Set("snapshot", env.Null());
        if (stats.encoderStartDisposition == "started") {
            Napi::Object snapshot = Napi::Object::New(env);
            snapshot.Set("topologyEpoch", Napi::Number::New(env, static_cast<double>(stats.encoderEpoch.epoch)));
            snapshot.Set("capturedAtMonoNs", std::to_string(stats.encoderAdmissionMonoNs));
            Napi::Array branches = Napi::Array::New(env, stats.encoderAdmissionBranches.size());
            for (uint32_t i = 0; i < stats.encoderAdmissionBranches.size(); ++i) {
                const auto& branch = stats.encoderAdmissionBranches[i];
                Napi::Object value = Napi::Object::New(env);
                value.Set("branchIndex", Napi::Number::New(env, branch.branchIndex));
                value.Set("configuredFps", Napi::Number::New(env, branch.configuredFps));
                value.Set("inputSamples", Napi::Number::New(env, static_cast<double>(branch.inputSamples)));
                value.Set("droppedSamples", Napi::Number::New(env, static_cast<double>(branch.droppedSamples)));
                value.Set("mfEncoderOutputFrames", Napi::Number::New(env, static_cast<double>(branch.mfEncoderOutputFrames)));
                Napi::Object origin = Napi::Object::New(env);
                origin.Set("inputSamples", Napi::Number::New(env, static_cast<double>(branch.counterOrigin.inputSamples)));
                origin.Set("droppedSamples", Napi::Number::New(env, static_cast<double>(branch.counterOrigin.droppedSamples)));
                origin.Set("mfEncoderOutputFrames", Napi::Number::New(env, static_cast<double>(branch.counterOrigin.mfEncoderOutputFrames)));
                value.Set("counterOrigin", origin);
                branches.Set(i, value);
            }
            snapshot.Set("branches", branches);
            encoderStart.Set("snapshot", snapshot);
        }
        result.Set("captureEncoderStart", encoderStart);
        result.Set("topologyPrimaryWidth", Napi::Number::New(env, stats.topologyPrimaryWidth));
        result.Set("topologyPrimaryHeight", Napi::Number::New(env, stats.topologyPrimaryHeight));
        result.Set("topologyPrimaryFps", Napi::Number::New(env, stats.topologyPrimaryFps));
        result.Set("topologyPrimaryBitrate", Napi::Number::New(env, stats.topologyPrimaryBitrate));
        result.Set("topologyPrimaryAppliedBitrate", Napi::Number::New(env, stats.topologyPrimaryAppliedBitrate));

        const auto serializeBranch = [&](const TopologyBranchStats& branch) {
            Napi::Object branchObject = Napi::Object::New(env);
            branchObject.Set("branchIndex", Napi::Number::New(env, branch.branchIndex));
            branchObject.Set("primary", Napi::Boolean::New(env, branch.primary));
            branchObject.Set("active", Napi::Boolean::New(env, branch.active));
            branchObject.Set("async", Napi::Boolean::New(env, branch.async));
            branchObject.Set("configuredWidth", Napi::Number::New(env, branch.configuredWidth));
            branchObject.Set("configuredHeight", Napi::Number::New(env, branch.configuredHeight));
            branchObject.Set("configuredFps", Napi::Number::New(env, branch.configuredFps));
            branchObject.Set("configuredBitrate", Napi::Number::New(env, branch.configuredBitrate));
            branchObject.Set("appliedBitrate", Napi::Number::New(env, branch.appliedBitrate));
            branchObject.Set("inputSamples", Napi::Number::New(env, static_cast<double>(branch.inputSamples)));
            branchObject.Set("mfEncoderOutputFrames", Napi::Number::New(env, static_cast<double>(branch.mfEncoderOutputFrames)));
            branchObject.Set("mfEncoderOutputAccessUnitPayloadBytes", Napi::Number::New(env, static_cast<double>(branch.mfEncoderOutputAccessUnitPayloadBytes)));
            branchObject.Set("outputOversizedDiscarded", Napi::Number::New(env, static_cast<double>(branch.outputOversizedDiscarded)));
            branchObject.Set("maxEncodedFrameBytes", Napi::Number::New(env, branch.maxEncodedFrameBytes));
            branchObject.Set("cachedParameterSetPrefixAddedFrames", Napi::Number::New(env, static_cast<double>(branch.cachedParameterSetPrefixAddedFrames)));
            branchObject.Set("cachedParameterSetPrefixAddedBytes", Napi::Number::New(env, static_cast<double>(branch.cachedParameterSetPrefixAddedBytes)));
            branchObject.Set("bridgeOfferedFrames", Napi::Number::New(env, static_cast<double>(branch.bridgeOfferedFrames)));
            branchObject.Set("bridgeOfferedAccessUnitPayloadBytes", Napi::Number::New(env, static_cast<double>(branch.bridgeOfferedAccessUnitPayloadBytes)));
            branchObject.Set("bridgeAcceptedFrames", Napi::Number::New(env, static_cast<double>(branch.bridgeAcceptedFrames)));
            branchObject.Set("bridgeAcceptedAccessUnitPayloadBytes", Napi::Number::New(env, static_cast<double>(branch.bridgeAcceptedAccessUnitPayloadBytes)));
            branchObject.Set("bridgeRejectedFrames", Napi::Number::New(env, static_cast<double>(branch.bridgeRejectedFrames)));
            branchObject.Set("bridgeRejectedAccessUnitPayloadBytes", Napi::Number::New(env, static_cast<double>(branch.bridgeRejectedAccessUnitPayloadBytes)));
            branchObject.Set("bridgePendingFrames", Napi::Number::New(env, static_cast<double>(branch.bridgePendingFrames)));
            branchObject.Set("bridgePendingAccessUnitPayloadBytes", Napi::Number::New(env, static_cast<double>(branch.bridgePendingAccessUnitPayloadBytes)));
            branchObject.Set("bridgeOfferedSequence", Napi::Number::New(env, static_cast<double>(branch.bridgeOfferedSequence)));
            branchObject.Set("bridgeCompletedSequence", Napi::Number::New(env, static_cast<double>(branch.bridgeCompletedSequence)));
            branchObject.Set("bridgeAccountingCallCount", Napi::Number::New(env, static_cast<double>(branch.bridgeAccountingCallCount)));
            branchObject.Set("bridgeAccountingTotalNs", Napi::Number::New(env, static_cast<double>(branch.bridgeAccountingTotalNs)));
            branchObject.Set("bridgeAccountingMaxNs", Napi::Number::New(env, static_cast<double>(branch.bridgeAccountingMaxNs)));
            branchObject.Set("droppedSamples", Napi::Number::New(env, static_cast<double>(branch.droppedSamples)));
            branchObject.Set("keyframes", Napi::Number::New(env, branch.keyframes));
            branchObject.Set("firstOutputLatencyMs", Napi::Number::New(env, branch.firstOutputLatencyMs));
            branchObject.Set("lastErrorHr", Napi::Number::New(env, branch.lastErrorHr));
            branchObject.Set("encoderName", branch.encoderName.empty()
                ? env.Null()
                : Napi::String::New(env, branch.encoderName));
            branchObject.Set("fallbackReason", branch.fallbackReason.empty()
                ? env.Null()
                : Napi::String::New(env, branch.fallbackReason));
            branchObject.Set("outputTypeSummary", branch.outputTypeSummary.empty()
                ? env.Null()
                : Napi::String::New(env, branch.outputTypeSummary));
            return branchObject;
        };
        Napi::Array topologyBranches = Napi::Array::New(
            env,
            (stats.encoderStartDisposition == "started" || stats.encoderStartDisposition == "rebuilding") ? static_cast<uint32_t>(1 + stats.topologySecondaryBranches.size()) : 0
        );

        if (stats.encoderStartDisposition == "started" || stats.encoderStartDisposition == "rebuilding") {
        const auto& primaryRuntimeStats = stats.topologyPrimaryRuntime;
        Napi::Object primaryBranch = Napi::Object::New(env);
        primaryBranch.Set("branchIndex", Napi::Number::New(env, 0));
        primaryBranch.Set("primary", Napi::Boolean::New(env, true));
        primaryBranch.Set("active", Napi::Boolean::New(env, primaryRuntimeStats.active));
        primaryBranch.Set("async", Napi::Boolean::New(env, primaryRuntimeStats.async));
        primaryBranch.Set("configuredWidth", Napi::Number::New(env, primaryRuntimeStats.configuredWidth));
        primaryBranch.Set("configuredHeight", Napi::Number::New(env, primaryRuntimeStats.configuredHeight));
        primaryBranch.Set("configuredFps", Napi::Number::New(env, primaryRuntimeStats.configuredFps));
        primaryBranch.Set("configuredBitrate", Napi::Number::New(env, primaryRuntimeStats.configuredBitrate));
        primaryBranch.Set("appliedBitrate", Napi::Number::New(env, primaryRuntimeStats.appliedBitrate));
        primaryBranch.Set("inputSamples", Napi::Number::New(env, static_cast<double>(primaryRuntimeStats.inputSamples)));
        primaryBranch.Set("mfEncoderOutputFrames", Napi::Number::New(env, static_cast<double>(primaryRuntimeStats.mfEncoderOutputFrames)));
        primaryBranch.Set("mfEncoderOutputAccessUnitPayloadBytes", Napi::Number::New(env, static_cast<double>(primaryRuntimeStats.mfEncoderOutputAccessUnitPayloadBytes)));
        primaryBranch.Set("outputOversizedDiscarded", Napi::Number::New(env, static_cast<double>(primaryRuntimeStats.outputOversizedDiscarded)));
        primaryBranch.Set("maxEncodedFrameBytes", Napi::Number::New(env, primaryRuntimeStats.maxEncodedFrameBytes));
        primaryBranch.Set("cachedParameterSetPrefixAddedFrames", Napi::Number::New(env, static_cast<double>(primaryRuntimeStats.cachedParameterSetPrefixAddedFrames)));
        primaryBranch.Set("cachedParameterSetPrefixAddedBytes", Napi::Number::New(env, static_cast<double>(primaryRuntimeStats.cachedParameterSetPrefixAddedBytes)));
        primaryBranch.Set("bridgeOfferedFrames", Napi::Number::New(env, static_cast<double>(primaryRuntimeStats.bridgeOfferedFrames)));
        primaryBranch.Set("bridgeOfferedAccessUnitPayloadBytes", Napi::Number::New(env, static_cast<double>(primaryRuntimeStats.bridgeOfferedAccessUnitPayloadBytes)));
        primaryBranch.Set("bridgeAcceptedFrames", Napi::Number::New(env, static_cast<double>(primaryRuntimeStats.bridgeAcceptedFrames)));
        primaryBranch.Set("bridgeAcceptedAccessUnitPayloadBytes", Napi::Number::New(env, static_cast<double>(primaryRuntimeStats.bridgeAcceptedAccessUnitPayloadBytes)));
        primaryBranch.Set("bridgeRejectedFrames", Napi::Number::New(env, static_cast<double>(primaryRuntimeStats.bridgeRejectedFrames)));
        primaryBranch.Set("bridgeRejectedAccessUnitPayloadBytes", Napi::Number::New(env, static_cast<double>(primaryRuntimeStats.bridgeRejectedAccessUnitPayloadBytes)));
        primaryBranch.Set("bridgePendingFrames", Napi::Number::New(env, static_cast<double>(primaryRuntimeStats.bridgePendingFrames)));
        primaryBranch.Set("bridgePendingAccessUnitPayloadBytes", Napi::Number::New(env, static_cast<double>(primaryRuntimeStats.bridgePendingAccessUnitPayloadBytes)));
        primaryBranch.Set("bridgeOfferedSequence", Napi::Number::New(env, static_cast<double>(primaryRuntimeStats.bridgeOfferedSequence)));
        primaryBranch.Set("bridgeCompletedSequence", Napi::Number::New(env, static_cast<double>(primaryRuntimeStats.bridgeCompletedSequence)));
        primaryBranch.Set("bridgeAccountingCallCount", Napi::Number::New(env, static_cast<double>(primaryRuntimeStats.bridgeAccountingCallCount)));
        primaryBranch.Set("bridgeAccountingTotalNs", Napi::Number::New(env, static_cast<double>(primaryRuntimeStats.bridgeAccountingTotalNs)));
        primaryBranch.Set("bridgeAccountingMaxNs", Napi::Number::New(env, static_cast<double>(primaryRuntimeStats.bridgeAccountingMaxNs)));
        primaryBranch.Set("droppedSamples", Napi::Number::New(env, static_cast<double>(primaryRuntimeStats.droppedSamples)));
        primaryBranch.Set("keyframes", Napi::Number::New(env, primaryRuntimeStats.keyframes));
        primaryBranch.Set("firstOutputLatencyMs", Napi::Number::New(env, primaryRuntimeStats.firstOutputLatencyMs));
        primaryBranch.Set("lastErrorHr", Napi::Number::New(env, primaryRuntimeStats.lastErrorHr));
        primaryBranch.Set("encoderName", primaryRuntimeStats.encoderName.empty()
            ? env.Null()
            : Napi::String::New(env, primaryRuntimeStats.encoderName));
        primaryBranch.Set("fallbackReason", primaryRuntimeStats.fallbackReason.empty()
            ? env.Null()
            : Napi::String::New(env, primaryRuntimeStats.fallbackReason));
        primaryBranch.Set("outputTypeSummary", primaryRuntimeStats.outputTypeSummary.empty()
            ? env.Null()
            : Napi::String::New(env, primaryRuntimeStats.outputTypeSummary));
        topologyBranches.Set(uint32_t{0}, primaryBranch);

        for (uint32_t i = 0; i < stats.topologySecondaryBranches.size(); ++i) {
            topologyBranches.Set(i + 1, serializeBranch(stats.topologySecondaryBranches[i]));
        }
        }
        Napi::Array retiredBranches = Napi::Array::New(env, stats.retiredTopologyBranches.size());
        for (uint32_t i = 0; i < stats.retiredTopologyBranches.size(); ++i) {
            retiredBranches.Set(i, serializeBranch(stats.retiredTopologyBranches[i]));
        }
        result.Set("retiredTopologyBranches", retiredBranches);
        result.Set("topologyBranches", topologyBranches);

        result.Set("isCapturing", Napi::Boolean::New(env, stats.isCapturing));
        result.Set("captureStartTime", Napi::Number::New(env, static_cast<double>(stats.captureStartTime)));
        result.Set("uptimeMs", Napi::Number::New(env, static_cast<double>(stats.uptimeMs)));

        return result;

    } catch (const std::exception& e) {
        log_debug("CaptureMetrics::GetStatsNapi exception: " + std::string(e.what()));
        Napi::Error::New(env, "Failed to get capture stats: " + std::string(e.what())).ThrowAsJavaScriptException();
        return env.Undefined();
    }
}

Napi::Value CaptureMetrics::ResetStatsNapi(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    try {
        CaptureMetrics::GetInstance().Reset();
        log_debug("CaptureMetrics: Stats reset via N-API");
        return env.Undefined();
    } catch (const std::exception& e) {
        log_debug("CaptureMetrics::ResetStatsNapi exception: " + std::string(e.what()));
        Napi::Error::New(env, "Failed to reset capture stats: " + std::string(e.what())).ThrowAsJavaScriptException();
        return env.Undefined();
    }
}


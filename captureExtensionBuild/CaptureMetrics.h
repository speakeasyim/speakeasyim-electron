#pragma once
#include <napi.h>
#include "CaptureBoundaryEvidence.h"
#include <mutex>
#include <deque>
#include <chrono>
#include <atomic>
#include <array>
#include <string>
#include <vector>
#include <stdexcept>

struct CaptureEncoderCounters {
    uint64_t inputSamples = 0;
    uint64_t droppedSamples = 0;
    uint64_t mfEncoderOutputFrames = 0;
    bool operator==(const CaptureEncoderCounters& other) const {
        return inputSamples == other.inputSamples && droppedSamples == other.droppedSamples &&
            mfEncoderOutputFrames == other.mfEncoderOutputFrames;
    }
};

struct CaptureEncoderEpochState {
    uint64_t epoch = 0;
    bool admitted = false;
    bool rebuilding = false;
    bool originsReady = false;
    std::vector<CaptureEncoderCounters> origins;
    void Begin() {
        ++epoch;
        rebuilding = admitted || rebuilding;
        admitted = false;
        originsReady = false;
        origins.clear();
    }
    void CaptureOrigins(std::vector<CaptureEncoderCounters> counters) {
        if (!epoch || admitted || originsReady) throw std::logic_error("Encoder counter origins require a new epoch");
        origins = std::move(counters);
        originsReady = true;
    }
    void CheckAdmission(uint32_t index, const CaptureEncoderCounters& runtime, const CaptureEncoderCounters& cumulative) const {
        if (!originsReady || index >= origins.size() || !(runtime == CaptureEncoderCounters{}) || !(cumulative == origins[index]))
            throw std::logic_error("Encoder admission baseline must precede input");
    }
    void Admit() {
        if (!originsReady || admitted) throw std::logic_error("Encoder topology epoch cannot be admitted");
        admitted = true;
        rebuilding = false;
    }
};

/**
 * CaptureMetrics - Centralized metrics collection for capture diagnostics
 *
 * Aggregates metrics from various capture components:
 * - FragmentNotifier (TSFN queue stats)
 * - SimpleCapture (frame counts)
 * - MediaSessionManager (encoder metrics when available)
 *
 * Thread-safe singleton pattern for cross-component access.
 */
class CaptureMetrics {
public:
    enum class FrameDropReason {
        Generic,
        Throttle,
        PendingReplace,
        NoDeferredTextureSlot,
        DeferredRequeueCollision,
        AsyncOverfeedNotAccepting
    };

    enum class PacketBufferPoolReleaseOutcome {
        Retained,
        DiscardedPoolFull,
        DiscardedOversizedCapacity
    };

    struct TopologyBranchStats {
        uint32_t branchIndex = 0;
        bool primary = false;
        bool active = false;
        bool async = false;
        uint32_t configuredWidth = 0;
        uint32_t configuredHeight = 0;
        uint32_t configuredFps = 0;
        uint32_t configuredBitrate = 0;
        uint32_t appliedBitrate = 0;
        CaptureEncoderCounters counterOrigin;
        uint64_t inputSamples = 0;
        uint64_t mfEncoderOutputFrames = 0;
        uint64_t mfEncoderOutputAccessUnitPayloadBytes = 0;
        uint64_t outputOversizedDiscarded = 0;
        uint32_t maxEncodedFrameBytes = 0;
        uint64_t cachedParameterSetPrefixAddedFrames = 0;
        uint64_t cachedParameterSetPrefixAddedBytes = 0;
        uint64_t bridgeOfferedFrames = 0;
        uint64_t bridgeOfferedAccessUnitPayloadBytes = 0;
        uint64_t bridgeAcceptedFrames = 0;
        uint64_t bridgeAcceptedAccessUnitPayloadBytes = 0;
        uint64_t bridgeRejectedFrames = 0;
        uint64_t bridgeRejectedAccessUnitPayloadBytes = 0;
        uint64_t bridgePendingFrames = 0;
        uint64_t bridgePendingAccessUnitPayloadBytes = 0;
        uint64_t bridgeOfferedSequence = 0;
        uint64_t bridgeCompletedSequence = 0;
        uint64_t bridgeAccountingCallCount = 0;
        uint64_t bridgeAccountingTotalNs = 0;
        uint64_t bridgeAccountingMaxNs = 0;
        uint64_t droppedSamples = 0;
        uint32_t keyframes = 0;
        double firstOutputLatencyMs = 0.0;
        int32_t lastErrorHr = 0;
        std::string encoderName;
        std::string fallbackReason;
        std::string outputTypeSummary;
    };

    struct DetailedStats {
        // Frame processing
        uint64_t framesReceived = 0;
        uint64_t framesProcessed = 0;
        uint64_t framesDropped = 0;
        uint64_t framesDroppedByThrottle = 0;
        uint64_t framesDroppedPendingReplace = 0;
        uint64_t framesDroppedNoDeferredTextureSlot = 0;
        uint64_t framesDroppedDeferredRequeueCollision = 0;
        uint64_t framesDroppedAsyncOverfeedNotAccepting = 0;

        // Timing metrics (milliseconds)
        double avgFrameCaptureMs = 0.0;
        double maxFrameCaptureMs = 0.0;
        double lastFrameCaptureMs = 0.0;
        double avgGpuConvertMs = 0.0;
        double maxGpuConvertMs = 0.0;
        double lastGpuConvertMs = 0.0;
        // GPU-side dispatch time from timestamp-disjoint queries; only populated
        // when CAPTURE_GPU_TIMING=1 (avgGpuConvertMs measures CPU issue time).
        double avgGpuConvertGpuMs = 0.0;
        double maxGpuConvertGpuMs = 0.0;
        double lastGpuConvertGpuMs = 0.0;
        double avgGpuSyncMs = 0.0;
        double maxGpuSyncMs = 0.0;
        double lastGpuSyncMs = 0.0;
        double avgVideoEncodeMs = 0.0;
        double maxVideoEncodeMs = 0.0;
        double lastVideoEncodeMs = 0.0;
        double avgVideoSubmitMs = 0.0;
        double maxVideoSubmitMs = 0.0;
        double lastVideoSubmitMs = 0.0;
        double avgVideoDrainMs = 0.0;
        double maxVideoDrainMs = 0.0;
        double lastVideoDrainMs = 0.0;

        // TSFN Queue metrics (from FragmentNotifier)
        uint32_t tsfnQueueMax = 512;
        uint64_t packetsQueued = 0;
        uint64_t packetsDropped = 0;

        // Native sink metrics (direct C-ABI feed into the mediasoup sender)
        uint64_t sinkVideoFrames = 0;
        uint64_t sinkVideoAccepted = 0;
        uint64_t sinkVideoRejected = 0;
        uint64_t sinkVideoSinkGone = 0;
        uint64_t sinkAudioFrames = 0;
        uint64_t sinkAudioAccepted = 0;
        uint64_t sinkAudioRejected = 0;
        uint64_t sinkAudioSinkGone = 0;
        std::string audioCaptureMode;
        std::vector<uint32_t> audioActivationRoots;
        bool audioActivationExcludesRoot = false;
        uint64_t audioCallbackCount = 0;
        uint64_t audioBufferCount = 0;
        uint64_t audioSampleCount = 0;
        uint64_t audioSilentFlagBufferCount = 0;
        uint64_t audioNonZeroSampleCount = 0;
        uint32_t audioPeakAbsoluteSample = 0;
        int64_t firstAudioPcmTimestampUs = -1;
        int64_t lastAudioPcmTimestampUs = -1;
        uint64_t audioMixerLateBucketCount = 0;
        uint64_t audioMixerDuplicateBucketCount = 0;
        uint64_t audioMixerMissingSourceCount = 0;
        uint64_t audioMixerClippedSampleCount = 0;

        // PacketBufferPool metrics (encoded payload buffer reuse in InMemoryByteStream)
        uint64_t packetBufferPoolAcquireHits = 0;
        uint64_t packetBufferPoolAcquireMisses = 0;
        uint64_t packetBufferPoolReleaseRetained = 0;
        uint64_t packetBufferPoolReleaseDiscardedPoolFull = 0;
        uint64_t packetBufferPoolReleaseDiscardedOversized = 0;

        // Video encoder pipeline metrics
        uint64_t videoInputCalls = 0;
        uint64_t videoInputAccepted = 0;
        uint64_t videoInputBackpressure = 0;
        uint64_t videoInputBackpressureWithNeedInput = 0;
        uint64_t videoInputErrors = 0;
        uint64_t videoInputWithoutNeedInput = 0;
        uint64_t videoOutputSamples = 0;
        uint64_t videoOutputBytes = 0;
        uint64_t videoOutputErrors = 0;
        int32_t videoOutputLastErrorHr = 0;
        uint64_t videoAsyncNeedInputEvents = 0;
        uint64_t videoAsyncHaveOutputEvents = 0;
        uint64_t videoAsyncDrainCompleteEvents = 0;
        uint64_t videoAsyncOtherEvents = 0;
        int64_t videoPendingNeedInput = 0;
        int64_t videoPendingNeedInputMax = 0;

        // Encoder health
        uint64_t lastKeyframeTimestamp = 0;
        uint32_t keyframesGenerated = 0;
        uint32_t encoderStalls = 0;
        uint32_t frameCallbackRecoveryAttempts = 0;
        uint32_t frameCallbackRecoverySuccesses = 0;
        uint32_t frameCallbackRecoveryFailures = 0;
        uint32_t frameCallbackRecoveryCancellations = 0;
        std::string selectedEncoderName;
        std::string selectedEncoderVendor;
        std::string selectedEncoderAdapterDescription;
        std::string selectedEncoderAdapterLuid;
        bool selectedEncoderD3D11Aware = false;
        bool effectiveOmitNv12Stride = false;
        uint32_t effectiveRateControlMode = 0;
        uint32_t effectiveQualityPreset = 0;
        bool effectiveLowLatencyMode = false;
        std::string inputTypeSummary;
        std::string outputTypeSummary;
        std::string pipelineMode = "direct";
        uint32_t topologyPrimaryWidth = 0;
        uint32_t topologyPrimaryHeight = 0;
        uint32_t topologyPrimaryFps = 0;
        uint32_t topologyPrimaryBitrate = 0;
        uint32_t topologyPrimaryAppliedBitrate = 0;
        std::vector<TopologyBranchStats> topologySecondaryBranches;
        std::vector<TopologyBranchStats> retiredTopologyBranches;
        TopologyBranchStats topologyPrimaryRuntime;
        CaptureEncoderEpochState encoderEpoch;
        std::string encoderStartDisposition = "not-started";
        uint64_t captureIdentity = 0;
        uint32_t sourceWidth = 0;
        uint32_t sourceHeight = 0;
        std::string sourceValidityReason = "not-started";
        uint64_t encoderAdmissionMonoNs = 0;
        std::vector<TopologyBranchStats> encoderAdmissionBranches;

        // Capture state
        bool isCapturing = false;
        std::string sourceHandle;
        uint64_t capturedAtMonoNs = 0;
        uint64_t captureStartTime = 0;
        uint64_t uptimeMs = 0;
    };

    static CaptureMetrics& GetInstance();

    static int64_t BoundaryNowUs();
    static uint32_t BoundaryThreadId();
    captureBoundary::Recorder& BoundaryEvidence() { return m_boundaryEvidence; }
    void RecordBoundary(captureBoundary::Stage stage, const captureBoundary::Context& context,
        int64_t observedAtUs, int64_t elapsedUs = 0, int32_t branchIndex = -1,
        uint64_t runtimeGeneration = 0, int32_t result = 0);
    Napi::Object BoundaryEvidenceNapi(Napi::Env env);
    void RecordFrameReceived();
    void RecordFrameProcessed(double processingMs);
    void RecordFrameDropped(FrameDropReason reason = FrameDropReason::Generic);
    void RecordGpuConvert(double processingMs);
    void RecordGpuConvertGpu(double gpuMs);
    void RecordGpuSync(double processingMs);
    void RecordVideoEncode(double processingMs);
    void RecordVideoInputCall(double processingMs, bool accepted, bool backpressured, bool hadNeedInputToken);
    void RecordVideoOutputSample(size_t bytes, double processingMs);
    void RecordVideoOutputError(int32_t hrCode = 0);
    void RecordVideoAsyncEvent(uint32_t eventType, int32_t pendingInputs);
    void RecordKeyframe();
    void RecordEncoderStall();
    void RecordFrameCallbackRecoveryAttempt();
    void RecordFrameCallbackRecoveryResult(bool succeeded);
    void RecordFrameCallbackRecoveryCancellation();
    // feedResult is a SpeakeasyNativeFeedResult value; called on capture
    // encoder / WASAPI threads, hence lock-free atomics.
    void RecordSinkVideoFeedResult(int32_t feedResult);
    void RecordEncoderInputAccepted(uint32_t branchIndex);
    void RecordEncoderInputDropped(uint32_t branchIndex);
    void RecordVideoBridgeOffered(
        uint32_t branchIndex,
        size_t accessUnitPayloadBytes,
        size_t encoderOutputPayloadBytes,
        size_t cachedParameterSetPrefixBytes);
    void RecordVideoBridgeResult(uint32_t branchIndex, size_t accessUnitPayloadBytes, bool accepted);
    void RecordSinkAudioFeedResult(int32_t feedResult);
    void SetAudioCaptureSelection(const std::string& mode, const std::vector<uint32_t>& roots, bool excludesRoot);
    void RecordAudioCaptureCallback();
    void RecordAudioCaptureBuffer(const int16_t* samples, size_t sampleCount, bool silent, int64_t timestampUs);
    void RecordAudioMixerOutcome(uint64_t lateBuckets, uint64_t duplicateBuckets, uint64_t missingSources, uint64_t clippedSamples);
    // Called on the encoder output / WASAPI threads for every pooled payload
    // buffer acquire/release, hence lock-free atomics.
    void RecordPacketBufferPoolAcquire(bool reusedFromPool);
    void RecordPacketBufferPoolRelease(PacketBufferPoolReleaseOutcome outcome) noexcept;
    void SetEncoderSelectionSummary(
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
        const std::string& outputTypeSummary);
    void SetPipelineMode(const std::string& pipelineMode);
    void ConfigureTopologyPrimary(uint32_t width, uint32_t height, uint32_t fps, uint32_t bitrate, uint32_t appliedBitrate);
    void SetTopologySecondaryBranches(const std::vector<TopologyBranchStats>& branches);
    void SetTopologyPrimaryRuntime(const TopologyBranchStats& primary);
    void SetCaptureState(bool capturing);
    void SetSourceHandle(const std::string& sourceHandle);
    void SetCaptureIdentity(uint64_t identity);
    void SetSourceValidity(uint32_t width, uint32_t height, const std::string& reason);
    void BeginEncoderTopology();
    void CaptureEncoderCounterOrigins();
    void AdmitEncoderStart();
    bool EncoderTopologyRebuilding();

    DetailedStats GetStats();
    void Reset();

    static Napi::Value GetStatsNapi(const Napi::CallbackInfo& info);
    static Napi::Value ResetStatsNapi(const Napi::CallbackInfo& info);

private:
    struct TimingAccumulator {
        double sumMs = 0.0;
        uint64_t count = 0;
        double lastMs = 0.0;
        double maxMs = 0.0;
    };

    CaptureMetrics();
    ~CaptureMetrics() = default;

    CaptureMetrics(const CaptureMetrics&) = delete;
    CaptureMetrics& operator=(const CaptureMetrics&) = delete;

    void UpdateTiming(TimingAccumulator& timing, double processingMs, double& avgOut, double& lastOut, double& maxOut);

    captureBoundary::Recorder m_boundaryEvidence{BoundaryNowUs, BoundaryThreadId};
    DetailedStats m_stats;
    std::mutex m_statsMutex;
    std::deque<double> m_frameTimeHistory;
    double m_frameTimeSum = 0.0;
    TimingAccumulator m_gpuConvertTiming;
    TimingAccumulator m_gpuConvertGpuTiming;
    TimingAccumulator m_gpuSyncTiming;
    TimingAccumulator m_videoEncodeTiming;
    TimingAccumulator m_videoSubmitTiming;
    TimingAccumulator m_videoDrainTiming;
    std::chrono::steady_clock::time_point m_captureStartTime;
    std::chrono::steady_clock::time_point m_lastKeyframeTime;

    std::atomic<uint64_t> m_sinkVideoFrames{0};
    std::atomic<uint64_t> m_sinkVideoAccepted{0};
    std::atomic<uint64_t> m_sinkVideoRejected{0};
    std::atomic<uint64_t> m_sinkVideoSinkGone{0};
    std::atomic<uint64_t> m_sinkAudioFrames{0};
    std::atomic<uint64_t> m_sinkAudioAccepted{0};
    std::atomic<uint64_t> m_sinkAudioRejected{0};
    std::atomic<uint64_t> m_sinkAudioSinkGone{0};
    std::atomic<uint64_t> m_packetBufferPoolAcquireHits{0};
    std::atomic<uint64_t> m_packetBufferPoolAcquireMisses{0};
    std::atomic<uint64_t> m_packetBufferPoolReleaseRetained{0};
    std::atomic<uint64_t> m_packetBufferPoolReleaseDiscardedPoolFull{0};
    std::atomic<uint64_t> m_packetBufferPoolReleaseDiscardedOversized{0};

    struct BranchBridgeCounters {
        std::mutex mutex;
        std::atomic<uint64_t> encoderInputSamples{0};
        std::atomic<uint64_t> encoderDroppedSamples{0};
        std::atomic<uint64_t> encoderOutputFrames{0};
        std::atomic<uint64_t> encoderOutputBytes{0};
        std::atomic<uint64_t> cachedPrefixFrames{0};
        std::atomic<uint64_t> cachedPrefixBytes{0};
        std::atomic<uint64_t> offeredFrames{0};
        std::atomic<uint64_t> offeredBytes{0};
        std::atomic<uint64_t> acceptedFrames{0};
        std::atomic<uint64_t> acceptedBytes{0};
        std::atomic<uint64_t> rejectedFrames{0};
        std::atomic<uint64_t> rejectedBytes{0};
        std::atomic<uint64_t> pendingFrames{0};
        std::atomic<uint64_t> pendingBytes{0};
        uint64_t offeredSequence{0};
        uint64_t completedSequence{0};
        uint64_t accountingCallCount{0};
        uint64_t accountingTotalNs{0};
        uint64_t accountingMaxNs{0};
    };

    static constexpr size_t BRANCH_BRIDGE_COUNT = 3;
    std::array<BranchBridgeCounters, BRANCH_BRIDGE_COUNT> m_branchBridgeCounters{};

    static constexpr size_t FRAME_TIME_HISTORY_SIZE = 100;
};

#pragma once

#include "../CaptureBoundaryEvidence.h"
#include "../CaptureDeviceLoss.h"
#include "../NativeSinkRegistry.h"
#include "../debug_log.h"
#include "../../native/shared_abi/RetainedOwnerFailure.h"

#include <strmif.h>
#include <d3d11.h>
#include <mfidl.h>
#include <mftransform.h>
#include <winrt/base.h>

#include <array>
#include <atomic>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <exception>
#include <mutex>
#include <memory>
#include <condition_variable>
#include <string>
#include <thread>
#include <vector>

namespace mediaSession {

inline constexpr uint32_t kMaxEncodedFrameBytes = 3'000'000;

struct TopologyBranchSurfaceSlot {
    winrt::com_ptr<ID3D11Texture2D> texture;
    winrt::com_ptr<ID3D11VideoProcessorOutputView> outputView;
};

struct TopologyBranchShaderSlot {
    winrt::com_ptr<ID3D11Texture2D> texture;
    winrt::com_ptr<ID3D11UnorderedAccessView> yPlaneUav;
    winrt::com_ptr<ID3D11UnorderedAccessView> uvPlaneUav;
};

struct PendingVideoSampleEntry {
    winrt::com_ptr<IMFSample> sample;
    int textureSlotIndex = -1;
};

struct DeferredVideoTextureSlot {
    winrt::com_ptr<ID3D11Texture2D> texture;
    bool inUse = false;
};

struct EncoderOutputDelivery {
    int64_t enqueueQpc = 0;
    std::vector<uint8_t> payload;
    std::vector<uint8_t> configuration;
    uint64_t timestamp = 0;
    uint64_t duration = 0;
    uint32_t width = 0;
    uint32_t height = 0;
    uint32_t branchIndex = 0;
    size_t encoderPayloadBytes = 0;
    size_t prefixBytes = 0;
    bool keyframe = false;
};

struct StopQueueEntry {
    uint64_t seq = 0;
    int64_t qpc = 0;
    size_t depth = 0;
    const char* kind = "none";
};

struct StopQueueSummary {
    int64_t qpc = 0;
    uint64_t seq = 0;
    size_t depth = 0;
    size_t active = 0;
    size_t highWater = 0;
    int64_t oldestQpc = 0;
    int64_t fullSinceQpc = 0;
    int64_t fullDurationQpc = 0;
    int64_t lastDequeueQpc = 0;
    int64_t lastReturnQpc = 0;
    int64_t lastAcceptedQpc = 0;
    int64_t inputFenceQpc = 0;
    int64_t outputFenceQpc = 0;
    bool inputFenced = false;
    bool outputClosing = false;
    bool outputComplete = false;
    uint64_t admitted = 0;
    uint64_t published = 0;
    uint64_t discarded = 0;
    HRESULT failure = S_OK;
    NativeSinkRegistry::DiagnosticSnapshot registration;
    StopPublisherSnapshot publisher;
};

struct StopQueueSnapshot {
    StopQueueSummary summary;
    StopQueueSummary firstFull;
    std::array<StopQueueEntry, 1024> history{};
    size_t historyCount = 0;
    uint64_t overwrites = 0;
};

struct StopQueueDiagnostic {
    std::array<StopQueueEntry, 1024> history{};
    uint64_t seq = 0;
    size_t highWater = 0;
    int64_t fullSinceQpc = 0;
    int64_t fullDurationQpc = 0;
    int64_t lastDequeueQpc = 0;
    StopQueueSummary firstFull;
    StopQueueSnapshot firstOverflow;
    StopQueueSnapshot firstFence;
    StopQueueSnapshot firstRegistrationClose;
    std::weak_ptr<NativeSinkRegistry::Registration> registration;
    uint64_t registrationIdentity = 0;
};

inline constexpr size_t DEFERRED_VIDEO_TEXTURE_SLOT_COUNT = 2;

using RetirementDeadline = std::chrono::steady_clock::time_point;

enum class RetirementDisposition { Retired, DeadlineExceeded, Failed };

struct RetirementResult {
    RetirementDisposition disposition = RetirementDisposition::Retired;
    HRESULT hresult = S_OK;
};

class SettlementMutex final {
public:
    SettlementMutex() noexcept = default;
    SettlementMutex(const SettlementMutex&) = delete;
    SettlementMutex& operator=(const SettlementMutex&) = delete;
    void lock() noexcept { AcquireSRWLockExclusive(&m_lock); }
    void unlock() noexcept { ReleaseSRWLockExclusive(&m_lock); }
    bool try_lock() noexcept { return TryAcquireSRWLockExclusive(&m_lock) != FALSE; }
private:
    SRWLOCK m_lock = SRWLOCK_INIT;
};

HRESULT EncoderExceptionHresult(std::exception_ptr failure) noexcept;

struct MfCallbackLifetime {
    SettlementMutex mutex;
    std::condition_variable_any settled;
    bool rearming = true;
    size_t queued = 0;
    size_t active = 0;
    RetainedOwnerFailure failure;
};

template <typename Condition, typename Mutex, typename Predicate>
bool SettleRetirement(Condition& settled, std::unique_lock<Mutex>& lock,
    RetirementDeadline deadline, Predicate predicate) {
    if (settled.wait_until(lock, deadline, predicate)) return true;
    settled.wait(lock, predicate);
    return false;
}


struct EncoderRuntime : std::enable_shared_from_this<EncoderRuntime>, NativeSinkRegistry::Publisher, StopDiagnosticObserver {
    std::shared_ptr<CaptureDeviceLoss> deviceLoss;
    void FenceOutputPublication() noexcept override;
    void JoinOutputPublication() override;
    void RecordEventFailure(HRESULT hr, std::exception_ptr cause = {}) noexcept;
    void EnsureStopDiagnosticObserver() noexcept;
    void RecordStopQueueLocked(const char* kind, const NativeSinkRegistry::DiagnosticSnapshot* registration = nullptr) noexcept;
    StopQueueSummary CaptureStopSummaryLocked(const NativeSinkRegistry::DiagnosticSnapshot* registration = nullptr) noexcept;
    StopQueueSnapshot CaptureStopSnapshotLocked(const NativeSinkRegistry::DiagnosticSnapshot* registration = nullptr) noexcept;
    void EmitStopSnapshot(const char* event, const char* phase, const StopQueueSnapshot& snapshot,
        bool includeHistory = false, int64_t dueQpc = 0, int64_t observedQpc = 0, long outcome = 0) noexcept;
    void ObserveStopHeartbeat(int64_t dueQpc, int64_t observedQpc) noexcept override;
    void EmitStopState(const char* event, const char* phase, long outcome = 0, int64_t startQpc = 0) noexcept;
    void StopInputFence() noexcept;
    const char* EventMode() const noexcept {
        if (!async) return "synchronous";
        return useBeginGetEventLoop ? "callback" : "polling";
    }

    captureBoundary::Context boundaryContext;
    uint64_t boundaryGeneration = 0;
    uint64_t captureIdentity = 0;
    uint32_t branchIndex = 0;
    bool primary = false;
    uint32_t width = 0;
    uint32_t height = 0;
    uint32_t fps = 0;
    uint32_t configuredBitrate = 0;
    uint32_t bitrate = 0;
    uint32_t appliedBitrate = 0;
    uint32_t temporalLayerCount = 1;
    bool active = false;
    bool streaming = false;
    bool async = false;
    bool supportsConfigEvent = false;
    bool selectedMftIsD3D11Aware = false;
    bool loggedRuntimeCapacity = false;
    bool loggedBitstreamProfile = false;
    std::atomic<int32_t> pendingNeedInput{0};
    std::atomic<bool> forceKeyframePending{false};
    std::atomic<bool> eventPumpRunning{false};
    std::atomic<bool> inputFenced{false};
    StopQueueDiagnostic stopDiagnostic;
    StopPublisherProgress stopPublisher;
    std::atomic<bool> stopObserverRegistered{false};
    std::atomic<int64_t> stopInputFenceQpc{0};
    std::atomic<int64_t> stopLastObservedQpc{0};
    std::atomic<int64_t> stopLastReturnQpc{0};
    std::atomic<int64_t> stopLastAcceptedQpc{0};
    std::shared_ptr<MfCallbackLifetime> callbacks = std::make_shared<MfCallbackLifetime>();
    std::condition_variable_any retirementChanged;
    SettlementMutex retirementMutex;
    SettlementMutex retirementExecutionMutex;
    std::condition_variable_any retirementExecutionChanged;
    bool retirementStarted = false;
    bool retirementFinished = false;
    RetirementResult retirementResult;
    bool drainRequested = false;
    bool drainComplete = false;
    bool pumpComplete = true;
    RetainedOwnerFailure eventFailure;
    RetainedOwnerFailure retirementFailure;
    uint64_t outputSamples = 0;
    uint64_t outputBytes = 0;
    uint64_t cachedParameterSetPrefixAddedFrames = 0;
    uint64_t cachedParameterSetPrefixAddedBytes = 0;
    uint32_t keyframes = 0;
    double firstOutputLatencyMs = 0.0;
    bool firstInputSeen = false;
    bool firstOutputSeen = false;
    std::chrono::steady_clock::time_point firstInputAt{};
    std::atomic<std::chrono::steady_clock::time_point> lastOutputAt{};
    std::atomic<uint64_t> frameProcessCountAtLastOutput{0};
    std::chrono::steady_clock::time_point firstFrameProcessedAt{};
    LONGLONG sampleDurationHns = 0;
    LONGLONG inputCadenceHns = 0;
    LONGLONG nextInputDueTimestamp = 0;
    int32_t lastErrorHr = 0;
    bool useBeginGetEventLoop = false;
    bool useDedicatedEventPump = false;
    bool useEncodingParametersEvent = false;
    bool encodingParametersEventSent = false;
    uint64_t frameProcessCount = 0;
    std::string encoderName;
    std::string fallbackReason;
    std::string outputTypeSummary;
    std::vector<uint8_t> sequenceHeader;
    bool useD3D11SurfaceInput = false;
    bool useGpuResize = false;
    uint32_t sourceWidth = 0;
    uint32_t sourceHeight = 0;
    size_t nextSurfaceSlotIndex = 0;
    winrt::com_ptr<IMFTransform> encoderMft;
    winrt::com_ptr<ICodecAPI> codecApi;
    winrt::com_ptr<IMFMediaEventGenerator> eventGenerator;
    winrt::com_ptr<ID3D11VideoProcessorEnumerator> videoProcessorEnumerator;
    winrt::com_ptr<ID3D11VideoProcessor> videoProcessor;
    // Drain-path caches: output stream info refreshes only on stream change,
    // and the caller-provided output sample/buffer pair is reused across drain
    // iterations instead of being allocated per encoded packet.
    MFT_OUTPUT_STREAM_INFO cachedOutputStreamInfo{};
    bool cachedOutputStreamInfoValid = false;
    winrt::com_ptr<IMFSample> reusableOutputSample;
    winrt::com_ptr<IMFMediaBuffer> reusableOutputBuffer;
    DWORD reusableOutputBufferCapacity = 0;
    // Cached video processor per-frame stream state; the Set* calls are skipped
    // while the source/destination rectangles are unchanged.
    uint32_t appliedStreamSourceWidth = 0;
    uint32_t appliedStreamSourceHeight = 0;
    uint32_t appliedStreamDestWidth = 0;
    uint32_t appliedStreamDestHeight = 0;
    bool appliedStreamStateValid = false;
    // Cached video processor input views keyed by source texture identity. The
    // capture pool rotates a small fixed set of textures; the cache resets when
    // the video processor/enumerator is recreated.
    struct CachedVpInputView {
        winrt::com_ptr<ID3D11Texture2D> texture;
        winrt::com_ptr<ID3D11VideoProcessorInputView> view;
    };
    std::array<CachedVpInputView, 4> vpInputViewCache{};
    uint32_t nextVpInputViewSlot = 0;
    std::array<TopologyBranchSurfaceSlot, 4> surfaceSlots{};
    std::array<TopologyBranchShaderSlot, 4> shaderSurfaceSlots{};
    PendingVideoSampleEntry pendingSample;
    std::array<DeferredVideoTextureSlot, DEFERRED_VIDEO_TEXTURE_SLOT_COUNT> deferredTextureSlots{};
    std::thread eventPumpThread;
    std::deque<EncoderOutputDelivery> outputDeliveries;
    std::thread outputDeliveryThread;
    SettlementMutex outputMutex;
    std::mutex outputJoinMutex;
    uint64_t outputAdmitted = 0;
    uint64_t outputPublished = 0;
    uint64_t outputDiscarded = 0;
    std::atomic<uint64_t> outputOversizedDiscarded{0};
    std::atomic<uint32_t> maxEncodedFrameBytes{0};
    std::condition_variable_any outputChanged;
    bool outputClosing = false;
    bool outputResyncPending = false;
    bool outputComplete = true;
    size_t outputActive = 0;
    RetainedOwnerFailure outputFailure;
    std::mutex lifecycleMutex;
    std::mutex pendingSampleMutex;
    std::mutex encoderMutex;
};

} // namespace mediaSession

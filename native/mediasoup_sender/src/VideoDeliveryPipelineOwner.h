#pragma once

#include "FrameQueue.h"
#include "MfAdapter.h"
#include "ProducerListener.h"
#include "PassthroughEncoderFactory.h"
#include "FakeVideoTrackSource.h"
#include "HandoffTracker.h"
#include "PendingVideoTriggerTracker.h"
#include "RtcStatsCache.h"
#include "MediaFrameEncryptor.h"
#include "TemporalDependencyTracker.h"
#include "RateControlJournal.h"
#include "RateControlWriterFence.h"
#include "SenderStallDiagnostics.h"
#include "DirectPushTaskQueue.h"
#include "DirectPushPolicy.h"
#include "RidDeliveryEvidence.h"
#include "TemporalAllowanceTransitionJournal.h"
#include "../../shared_abi/RetainedOwnerFailure.h"

#include <mediasoupclient.hpp>

#include <api/video/encoded_image.h>
#include <api/peer_connection_interface.h>
#include <api/media_stream_interface.h>
#include <api/video_codecs/video_encoder_factory.h>
#include <rtc_base/thread.h>

#include <nlohmann/json.hpp>

#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <exception>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

namespace nativesender {

class MediaKeyDiagnosticOperation {
public:
    explicit MediaKeyDiagnosticOperation(const char* operation, int64_t epoch = -1, int64_t branch = -1) noexcept;
    ~MediaKeyDiagnosticOperation();
    MediaKeyDiagnosticOperation(const MediaKeyDiagnosticOperation&) = delete;
    MediaKeyDiagnosticOperation& operator=(const MediaKeyDiagnosticOperation&) = delete;
    void Acquired() noexcept;
    void Released() noexcept;
    void Complete(const char* outcome) noexcept;
private:
    uint64_t sequence_{0};
    size_t slot_{0};
    uint64_t parent_{0};
    int exceptions_{0};
};

nlohmann::json MediaKeyDiagnosticSnapshot();

template<
    typename ProduceStep,
    typename SenderStep,
    typename FrameEncryptorStep,
    typename PublishStep,
    typename FailureStep>
bool ExecuteVideoProduceTransaction(
    ProduceStep&& produceStep,
    SenderStep&& senderStep,
    FrameEncryptorStep&& frameEncryptorStep,
    PublishStep&& publishStep,
    FailureStep&& failureStep)
{
    try {
        std::forward<ProduceStep>(produceStep)();
        std::forward<SenderStep>(senderStep)();
        std::forward<FrameEncryptorStep>(frameEncryptorStep)();
        std::forward<PublishStep>(publishStep)();
        return true;
    } catch (...) {
        std::forward<FailureStep>(failureStep)(std::current_exception());
        return false;
    }
}

class NativeSenderProducerCloseError : public std::runtime_error {
public:
    explicit NativeSenderProducerCloseError(const std::string& message)
        : std::runtime_error(message)
    {
    }
};

struct RateControlTerminalState {
    uint64_t producerGeneration{0};
    uint64_t setRatesCallbackCallCount{0};
    uint64_t setRatesDiagnosticsCallCount{0};
    RateControlWriterFenceSnapshot writerFence;
    RateControlSnapshot journal;
};

using json = nlohmann::json;

struct FeedEncodedFrameResult {
    bool accepted{false};
    std::string_view reason;
    size_t queueSize{0};
    int64_t queueAgeMs{-1};
    bool requestedKeyframe{false};
};

enum class VideoActivationOutcome {
    Pending,
    Activated,
    Retired,
    Failed
};

struct VideoEncodingConfig {
    uint32_t branchIndex = 0;
    uint32_t width = 0;
    uint32_t height = 0;
    int maxBitrateBps = 0;
    int minBitrateBps = 0;
    int maxFramerate = 0;
    int startBitrateKbps = 0;
    std::string rid;
    std::string scalabilityMode;
};

struct RateControlCursorRequest {
    uint64_t producerGeneration = 0;
    uint64_t rateControlCursor = 0;
};

class VideoDeliveryPipelineOwner {
public:
    using LogCallback = std::function<void(const std::string&, const std::string&)>;
    using ErrorCallback = std::function<void(const std::string&, const std::string&)>;
    using KeyframeRequestCallback = std::function<void()>;
    using KeyframeObservedCallback = std::function<void(int64_t, uint32_t, uint32_t)>;
    using VideoChannelReadyCallback = std::function<void()>;
    using ProducerReadyCallback = std::function<void(const std::string&)>;
    using ActivationReadyCallback = std::function<bool()>;
    using ClosingCallback = std::function<bool()>;
    using InitializedCallback = std::function<bool()>;
    using PausedCallback = std::function<bool()>;
    using TransportCompletedCallback = std::function<bool()>;
    using SignalingThreadCallback = std::function<webrtc::Thread*()>;

    VideoDeliveryPipelineOwner(
        LogCallback log,
        ErrorCallback error,
        KeyframeRequestCallback keyframeRequest,
        KeyframeObservedCallback keyframeObserved,
        VideoChannelReadyCallback videoChannelReady,
        ProducerReadyCallback producerReady,
        ActivationReadyCallback activationReady,
        ClosingCallback closing,
        InitializedCallback initialized,
        PausedCallback paused,
        TransportCompletedCallback transportCompleted,
        SignalingThreadCallback signalingThread);
    ~VideoDeliveryPipelineOwner();

    VideoDeliveryPipelineOwner(const VideoDeliveryPipelineOwner&) = delete;
    VideoDeliveryPipelineOwner& operator=(const VideoDeliveryPipelineOwner&) = delete;

    std::unique_ptr<PassthroughEncoderFactory> BuildEncoderFactory();
    void BindEncoderFactory(PassthroughEncoderFactory* factory);
    bool WithEncoderFactory(const std::function<bool(PassthroughEncoderFactory&)>& operation) const;
    void CloseAndDrainFactoryDependency();
    void DetachEncoderFactory();
    void CreateTrackSource();
    bool CreateVideoTrack(webrtc::PeerConnectionFactoryInterface* factory);

    bool ProduceVideo(
        mediasoupclient::SendTransport* transport,
        const std::string& appDataJson,
        const std::string& mediaEncryptionContextJson,
        int maxBitrateBps,
        int maxFramerate,
        int startBitrateKbps,
        int minBitrateBps,
        const std::vector<VideoEncodingConfig>& videoEncodings,
        const std::string& singleStreamScalabilityMode,
        bool deferUntilAudioReady);
    VideoActivationOutcome ActivateDeferredSender();
    bool AuthorizeDeferredSender();
    bool InstallMediaEncryptionKey(const MediaEncryptionKey& key);
    FeedEncodedFrameResult FeedEncodedFrame(
        const uint8_t* data, size_t size, int64_t timestampUs, int64_t durationUs,
        int64_t bridgeQueueAgeMs, bool isKeyFrame, uint32_t width, uint32_t height,
        uint32_t branchIndex, std::optional<uint8_t> temporalIndex);
    FeedEncodedFrameResult FeedEncodedFrameOwned(
        NativeVideoBuffer buffer, int64_t timestampUs, int64_t durationUs,
        int64_t bridgeQueueAgeMs, bool isKeyFrame, uint32_t width, uint32_t height,
        uint32_t branchIndex, std::optional<uint8_t> temporalIndex);
    std::exception_ptr FrameFailureCause() const noexcept { return frameFailure_.Cause(); }
    std::exception_ptr FrameSettlementFailureCause() const noexcept { return frameSettlementFailure_.Cause(); }
    FeedEncodedFrameResult FeedEncodedFrameImpl(
        const uint8_t* data, size_t size, NativeVideoBuffer* sinkBuffer,
        int64_t timestampUs, int64_t durationUs, int64_t bridgeQueueAgeMs,
        bool isKeyFrame, uint32_t width, uint32_t height, uint32_t branchIndex,
        std::optional<uint8_t> temporalIndex) noexcept;
    void RequestKeyframe();
    bool RequestWebRtcKeyframe();
    void HandleCaptureLifecycleState(const std::string& state, const std::string& reason);

    json CanonicalizeRtpParameters(const json& rtpParameters) const;
    void SetProducerId(const std::string& producerId);
    bool IsProducing() const { return producing_.load(); }
    void AppendDiagnostics(
        json& stats,
        mediasoupclient::SendTransport* transport,
        std::optional<RateControlCursorRequest> rateControlCursorRequest,
        RtcStatsCache::CollectionMode rtcStatsCollectionMode = RtcStatsCache::CollectionMode::AllowCached) const;
    void InvalidateRtcStatsCacheForEvidence();
    void CloseDeliveryAdmission();
    void DrainDelivery();
    void SealDeliveryEvidence();
    void CompleteDeliveryLifecycleForClose();
    uint64_t SealRateControlJournal();
    RateControlWriterFenceSnapshot CloseAndDrainRateControlWriters();
    void FreezeRateControlCallbacksForEvidence();
    RateControlTerminalState RateControlTerminalSnapshot() const;
    RateControlCursorRequest RateControlCursorSnapshot() const;
    static bool ShouldRejectDeferredActivationFrame(bool activationPending, bool isKeyFrame);
    uint64_t ProducerGeneration() const { return producerGeneration_.load(std::memory_order_acquire); }
    bool HasResources() const;

    void StopDirectPushThread();
    void JoinProduceThread();
    void ResetSessionState();
    void CloseProducer();
    void ResetListener();
    void ReleaseTrack();
    void ResetStats();
    void Shutdown();

private:
    struct FactoryDependencyAdmission {
        RateControlWriterFence::Admission admission;
        PassthroughEncoderFactory* factory{nullptr};
    };
    FactoryDependencyAdmission AcquireFactoryDependency() const;
    void Log(const std::string& level, const std::string& message) const;
    void EmitError(const std::string& code, const std::string& message) const;
    VideoActivationOutcome ActivateSenderLocked();
    VideoActivationOutcome SettleActivationFailure(std::exception_ptr failure) noexcept;
    bool OpenMediaKeyOutput();
    std::atomic<int64_t> mediaKeyDiagnosticEpoch_{-1};
    VideoActivationOutcome TryActivateDeferredSenderFromQueuedKeyframes();
    void OnEncoderRateChanged(const RateControlUpdate& update);
    void OnEncoderChannelReady(uint32_t rtpTimestamp, int64_t steadyTimestampUs);
    void MaybeActivateDirectPush() noexcept;
    void DirectPushThreadFunc(DirectPushRtpClock rtpClock);
    void MaybeCompleteVideoStartupBootstrap();
    void EnterLatestFrameRecoveryMode(const char* reason);
    void LogVideoPressureSnapshot(
        const char* reason,
        const EncodedFrame* frame = nullptr,
        int64_t queueLatencyUs = -1,
        int64_t previousDequeuedTimestampUs = 0,
        int64_t snapshotFakeFrameTimestampUs = 0);
    void ArmRecoveryFrameTrace(const char* reason, uint32_t framesToTrace = 6);
    void MaybeLogRecoveryDequeue(
        const EncodedFrame& frame,
        int64_t queueLatencyUs,
        int64_t previousDequeuedTimestampUs);
    void ScheduleQueuedFrameDelivery();
    void DeliverPendingQueuedFrame(uint64_t generation);
    void HandleQueuedFrameTriggerTimeout(uint64_t generation);
    bool DequeueMfFrameAsEncodedLayers(
        std::vector<PassthroughEncoder::EncodedLayer>& outLayers,
        uint32_t rtpTimestamp,
        int64_t captureTimeMs,
        int64_t inputFrameTimestampUs);
    bool ForceMfIdr();
    void ResetVideoEncodingStateLocked();
    void BindProducerEvidenceIdentityLocked(
        const std::string& mlsGroupId,
        const std::string& mediaStreamId);
    void ResetInputDiagnostics();
    json BuildInputTimingDiagnostics() const;

    LogCallback log_;
    ErrorCallback error_;
    KeyframeRequestCallback keyframeRequestCallback_;
    KeyframeObservedCallback keyframeObservedCallback_;
    VideoChannelReadyCallback videoChannelReadyCallback_;
    ProducerReadyCallback producerReadyCallback_;
    ActivationReadyCallback activationReadyCallback_;
    mutable RateControlJournal rateControlJournal_;
    mutable std::mutex rateControlCursorMutex_;
    RateControlWriterFence rateControlWriterFence_;
    TemporalAllowanceTransitionJournal temporalAllowanceTransitionJournal_;
    ClosingCallback closing_;
    InitializedCallback initialized_;
    PausedCallback paused_;
    TransportCompletedCallback transportCompleted_;
    SignalingThreadCallback signalingThread_;
    mutable std::mutex mutex_;
    std::mutex mediaKeyFeedMutex_;
    RetainedOwnerFailure frameFailure_;
    RetainedOwnerFailure frameSettlementFailure_;
    std::optional<MediaEncryptionKey> mediaKey_;
    std::atomic<bool> awaitingMediaKey_{true};
    std::optional<DirectPushRtpClock> videoRtpClock_;
    std::atomic<bool> producing_{false};       // Video producing
    std::atomic<bool> mediaFeedEnabled_{false};
    std::atomic<bool> activationDeferred_{false};
    std::atomic<bool> activationAuthorized_{false};
    // Background produce threads (joined in Close() to prevent dangling-pointer crashes)
    std::thread videoProduceThread_;
    std::atomic<bool> videoProduceThreadRunning_{false};

    DirectPushTaskQueue directPushTaskQueue_;
    std::atomic<bool> directPushRunning_{false};
    std::atomic<bool> directPushEnabled_{false};
    std::atomic<uint64_t> directPushFramesSent_{0};
    std::atomic<uint64_t> directPushErrors_{0};
    std::atomic<int64_t> directPushLastRtpTimestamp_{0};
    std::atomic<uint64_t> directPushDeliveryIntervalSamples_{0};
    std::atomic<int64_t> directPushDeliveryIntervalTotalUs_{0};
    std::atomic<int64_t> directPushDeliveryIntervalMaxUs_{0};
    std::atomic<uint64_t> directPushDeliveryGapOver50Ms_{0};
    std::atomic<uint64_t> directPushDeliveryGapOver100Ms_{0};
    std::atomic<uint64_t> directPushDeliveryGapOver200Ms_{0};
    std::atomic<uint64_t> directPushRtpDeltaSamples_{0};
    std::atomic<uint64_t> directPushRtpDeltaTotal_{0};
    std::atomic<uint32_t> directPushRtpDeltaMax_{0};
    std::atomic<uint64_t> directPushMediaDeltaSamples_{0};
    std::atomic<int64_t> directPushMediaDeltaTotalUs_{0};
    std::atomic<int64_t> directPushMediaDeltaMaxUs_{0};
    std::atomic<uint64_t> directPushTemporalDependencyErrors_{0};
    std::atomic<uint64_t> directPushTemporalMetadataStripped_{0};
    SenderStallDiagnostics senderStallDiagnostics_;
    mutable std::mutex pressureSnapshotMutex_;
    json lastSenderPressureSnapshot_ = nullptr;
    std::array<std::atomic<uint64_t>, webrtc::kMaxTemporalStreams> primaryTemporalIdCounts_{};
    std::atomic<uint64_t> primaryTemporalMetadataMissing_{0};

    mutable RidDeliveryEvidenceLedger ridDeliveryEvidence_;

    // Frame processing (video)
    FrameQueue frameQueue_;
    MfAdapter mfAdapter_;
    struct SecondaryVideoBranchState {
        uint32_t branchIndex{0};
        size_t encodingIndex{0};
        std::unique_ptr<FrameQueue> queue;
        std::unique_ptr<MfAdapter> mfAdapter;
        std::optional<webrtc::ScalabilityMode> scalabilityMode;
        uint32_t maxFramerate{0};
        uint8_t temporalLayerCount{1};
        std::array<std::atomic<uint64_t>, webrtc::kMaxTemporalStreams> temporalIdCounts{};
        std::atomic<uint64_t> temporalMetadataMissing{0};
        std::atomic<uint8_t> tl0SyncLimit{1};
        std::atomic<bool> seenFirstKeyframe{false};
        std::atomic<uint64_t> framesReceived{0};
        std::atomic<uint64_t> keyframesReceived{0};
        std::atomic<uint64_t> droppedBeforeFirstKeyframe{0};
        std::atomic<uint64_t> droppedBeforeTransport{0};
        std::atomic<uint32_t> width{0};
        std::atomic<uint32_t> height{0};
        std::atomic<uint64_t> lastDequeuedKeyframeBytes{0};
        std::atomic<bool> directPushResyncPending{false};
#ifdef _WIN32
        std::atomic<bool> deliverySuppressed{false};
        std::atomic<uint64_t> deliverySuppressedFrames{0};
#endif
    };
    std::vector<VideoEncodingConfig> configuredVideoEncodings_;
    struct PendingVideoProduceConfiguration {
        std::vector<VideoEncodingConfig> configuredEncodings;
        std::string producerId;
        std::string nativeInputProducerId;
        std::string mlsGroupId;
        std::string mediaStreamId;
        std::string nativeInputSessionId;
    };
    std::optional<PendingVideoProduceConfiguration> pendingVideoProduceConfiguration_;
    std::vector<std::unique_ptr<SecondaryVideoBranchState>> secondaryVideoBranches_;
    std::array<TemporalDependencyTracker, webrtc::kMaxSpatialLayers> temporalDependencyTrackers_;
    std::atomic<bool> multiEncodingActive_{false};
    std::atomic<size_t> primaryEncodingIndex_{0};
    std::atomic<uint32_t> primaryMaxFramerate_{0};
    std::optional<webrtc::ScalabilityMode> primaryScalabilityMode_;
    std::atomic<uint8_t> primaryTemporalLayerCount_{1};
    std::atomic<uint8_t> primaryTl0SyncLimit_{1};
    std::atomic<bool> idrRequested_{false};
    std::atomic<bool> seenFirstKeyframe_{false};  // Drop delta frames until first keyframe
    std::atomic<uint64_t> droppedDeltaFrames_{0}; // Stats for dropped frames before first keyframe
    std::atomic<uint64_t> droppedBeforeTransport_{0}; // Frames dropped before transport DTLS completed

    PassthroughEncoderFactory* passthroughEncoderFactory_{nullptr};
    mutable RateControlWriterFence factoryDependencyFence_;
    mutable std::mutex factoryDependencyMutex_;

    // Transport/Producer management (video)
    std::unique_ptr<ProducerListener> producerListener_;
    std::string producerId_;

    // Frame dimensions (updated on feed)
    std::atomic<uint32_t> currentWidth_{0};
    std::atomic<uint32_t> currentHeight_{0};

    // Statistics (video)
    std::atomic<uint64_t> framesReceived_{0};
    std::atomic<uint64_t> framesSent_{0};
    std::atomic<uint64_t> keyframesReceived_{0};
    std::atomic<uint64_t> keyframeRequests_{0};
    std::atomic<uint64_t> periodicKeyframeRequests_{0};
    std::atomic<uint64_t> externalKeyframeRequests_{0};
    std::atomic<uint64_t> webrtcKeyframeRequests_{0};
    std::atomic<uint64_t> webrtcKeyframeRequestsSuppressed_{0};
    std::atomic<int64_t> lastWebRtcKeyframeRequestAtMs_{0};
    std::atomic<uint64_t> directPushKeyframeRequestHeartbeats_{0};

    // Timing diagnostics for frame queue analysis
    std::atomic<int64_t> lastQueuedFrameTimestampUs_{0};     // Timestamp of last frame pushed to queue
    std::atomic<int64_t> lastDequeuedFrameTimestampUs_{0};   // Timestamp of last frame popped from queue
    std::atomic<int64_t> lastWebRtcInputTimestampUs_{0};     // Timestamp WebRTC passed to Encode()
    std::atomic<int64_t> maxQueueLatencyUs_{0};              // Maximum queue wait time observed
    std::atomic<int64_t> totalTimestampDriftUs_{0};          // Cumulative timestamp drift
    std::atomic<uint64_t> timestampDriftSamples_{0};         // Sample count for drift calculation
    std::atomic<uint64_t> queueEmptyCount_{0};               // Times queue was empty on dequeue
    std::atomic<int64_t> lastStatsLogTimeMs_{0};             // Last time we logged stats
    std::atomic<bool> videoTimingResetPending_{false};       // Re-anchor fake timestamps on next trigger
    std::atomic<bool> videoChannelReady_{false};             // First successful OnEncodedImage observed
    std::atomic<bool> videoStartupBootstrapComplete_{false};
    std::atomic<bool> videoStartupBootstrapCheckScheduled_{false};
    std::atomic<uint64_t> videoRateUpdateCount_{0};          // SetRates callbacks observed from WebRTC
    std::atomic<uint64_t> videoRateUpdateCountAtChannelReady_{0}; // Baseline SetRates count at channel-ready
    std::atomic<uint64_t> latestRateControlSequence_{0};
    std::atomic<uint64_t> setRatesCallbackCallCount_{0};
    std::atomic<uint64_t> setRatesDiagnosticsCallCount_{0};
    std::atomic<uint64_t> setRatesDiagnosticsTotalNs_{0};
    std::atomic<uint64_t> setRatesDiagnosticsMaxNs_{0};
    std::atomic<bool> rateControlCallbacksFrozenForEvidence_{false};
    std::atomic<uint64_t> rateControlCallbackEntries_{0};
    std::array<std::atomic<uint64_t>, kRateControlSpatialLayerCount> webrtcSpatialTargetBitrateBps_{};
    std::atomic<uint64_t> videoTriggerTimeouts_{0};          // Count of watchdog re-arms
    std::atomic<uint64_t> videoTriggerTimeoutBeforeDeliver_{0}; // Timeouts before DeliverFrame ran
    std::atomic<uint64_t> videoTriggerTimeoutAfterDeliver_{0};  // Timeouts after DeliverFrame but before dequeue
    std::atomic<uint64_t> videoTriggerSoftRetries_{0};          // Soft retries after delivered trigger timeouts
    std::atomic<uint64_t> videoTriggerStaleDequeues_{0};        // Late Encode() calls for abandoned fake frames
    std::atomic<uint64_t> videoTriggerFallbackDequeues_{0};     // Non-exact fake timestamp matches that still mapped to a live trigger
    std::atomic<uint64_t> videoTriggerPosts_{0};             // Number of queued trigger posts
    std::atomic<uint64_t> videoTriggerDeliveries_{0};        // Number of DeliverFrame calls
    std::atomic<int64_t> videoTriggerPostedAtUs_{0};         // Last trigger post time
    std::atomic<int64_t> videoTriggerDeliveredAtUs_{0};      // Last DeliverFrame time
    std::atomic<int64_t> videoTriggerPostToDeliverMaxUs_{0}; // Max post -> DeliverFrame delay
    std::atomic<int64_t> videoTriggerPostToDeliverTotalUs_{0}; // Cumulative post -> DeliverFrame delay
    std::atomic<uint64_t> videoTriggerPostToDeliverSamples_{0}; // Samples for avg post -> deliver
    std::atomic<int64_t> videoTriggerDeliverToDequeueMaxUs_{0}; // Max DeliverFrame -> dequeue delay
    std::atomic<int64_t> videoTriggerDeliverToDequeueTotalUs_{0}; // Cumulative DeliverFrame -> dequeue delay
    std::atomic<uint64_t> videoTriggerDeliverToDequeueSamples_{0}; // Samples for avg deliver -> dequeue
    std::atomic<int64_t> videoChannelFirstReadyAtUs_{0};     // First successful OnEncodedImage wall time
    std::atomic<int64_t> videoStartupBootstrapCompletedAtUs_{0};
    std::atomic<int> videoStartupBootstrapTargetFps_{0};     // Target fps when bootstrap completed
    std::atomic<int64_t> videoStartupBootstrapTargetBitrateBps_{0}; // Target bitrate when bootstrap completed
    std::atomic<uint64_t> videoStartupFramesReplaced_{0};
    std::atomic<int64_t> videoLatestFrameRecoveryUntilUs_{0}; // Collapse queue to latest frame while recovering
    std::atomic<uint64_t> videoLatestFrameRecoveryEntries_{0};

    // Handoff correlation
    std::shared_ptr<HandoffTracker> handoffTracker_;
    PendingVideoTriggerTracker pendingVideoTriggerTracker_;
    std::atomic<int64_t> lastAbandonedFakeFrameTimestampUs_{0};
    std::atomic<uint32_t> consecutiveTimeouts_{0};
    std::atomic<uint64_t> lastDequeuedKeyframeBytes_{0};
    std::atomic<uint64_t> h264CleanPointWithoutIdr_{0};
    std::atomic<uint64_t> h264IdrWithoutCleanPoint_{0};

    struct InputTimingSample {
        uint64_t inputSequence{0};
        int64_t captureTimestampUs{0};
        int64_t captureGapUs{0};
        int64_t wallArrivalUs{0};
        int64_t wallGapUs{0};
        bool captureTimestampValid{false};
        bool captureGapValid{false};
        bool wallArrivalValid{false};
        bool wallGapValid{false};
    };
    mutable std::mutex inputTimingMutex_;
    int64_t lastInputTimestampUs_{0};
    int64_t lastInputWallTimeUs_{0};
    uint64_t feedCounter_{0};
    uint64_t inputSequence_{0};
    int64_t maxInterFrameGapUs_{0};
    int64_t maxWallTimeGapUs_{0};
    int64_t inputFrameCount_{0};
    int64_t lastInputStatsTimeMs_{0};
    uint64_t nativeInputEpoch_{1};
    uint64_t inputDiagnosticIntervalSequence_{0};
    uint64_t captureClockInvalidCount_{0};
    uint64_t captureClockResetCount_{0};
    uint64_t wallClockInvalidCount_{0};
    uint64_t wallClockResetCount_{0};
    std::string captureClockReason_{"missing-previous"};
    std::string wallClockReason_{"missing-previous"};
    std::string nativeInputSessionId_;
    std::string nativeInputProducerId_;
    InputTimingSample maxCaptureGapSample_;
    InputTimingSample maxWallGapSample_;
    InputTimingSample lifetimeMaxCaptureGapSample_;
    InputTimingSample lifetimeMaxWallGapSample_;
    uint64_t lifetimeInputFrameCount_{0};
    int64_t lifetimeMaxCaptureGapUs_{0};
    int64_t lifetimeMaxWallGapUs_{0};
    json lastInputTimingInterval_{nullptr};
    uint64_t inputQueueDroppedFramesBaseline_{0};
    uint64_t inputQueueDroppedBytesBaseline_{0};
    uint64_t droppedDeltaFramesBaseline_{0};
    uint64_t droppedBeforeTransportBaseline_{0};
    uint64_t videoTriggerSoftRetriesBaseline_{0};
    uint64_t videoTriggerStaleDequeuesBaseline_{0};
    uint64_t videoTriggerFallbackDequeuesBaseline_{0};
    std::atomic<double> webrtcTargetFramerateFps_{120.0};
    std::atomic<int64_t> webrtcTargetBitrateBps_{10000000};
    uint32_t irregularInputWarningStreak_{0};
    bool irregularInputActive_{false};
    std::atomic<bool> highQueueAgeActive_{false};
    std::atomic<bool> intervalDriftActive_{false};
    std::atomic<uint32_t> recoveryTraceFramesRemaining_{0};
    std::atomic<uint64_t> recoveryTraceSequence_{0};
    std::atomic<int64_t> lastFallbackSummaryLogTimeMs_{0};
    std::atomic<uint64_t> videoTriggerFallbackOrderedSinceLastLog_{0};
    std::atomic<uint64_t> videoTriggerFallbackSlackSinceLastLog_{0};
    std::atomic<uint64_t> videoTriggerFallbackCoalescedSinceLastLog_{0};
    std::atomic<int64_t> videoTriggerFallbackMaxDeltaUsSinceLastLog_{0};
    std::atomic<uint32_t> videoTriggerFallbackMaxOutstandingSinceLastLog_{0};

    // RTP timestamp tracking
    std::atomic<int64_t> firstTimestampUs_{-1};

    int64_t deqLastWebRtcCaptureTimeMs_{0};
    int64_t deqLastWallTimeUs_{0};
    int64_t deqDequeueCount_{0};
    int64_t deqTotalIntervalDriftUs_{0};
    int64_t deqMaxIntervalDriftUs_{0};
    uint64_t deqEmptyLogCounter_{0};
    uint32_t deqDriftWarningStreak_{0};

    // ===== libmediasoupclient objects =====

    // Video producer
    mediasoupclient::Producer* videoProducer_{nullptr};
    webrtc::scoped_refptr<MediaFrameEncryptor> videoFrameEncryptor_;

    FrameByteCounters unmappedCaptureOffered_;
    FrameByteCounters unmappedInvalidBranchRejected_;
    mutable std::mutex unmappedEvidenceMutex_;
    std::array<std::atomic<int64_t>, kRateControlSpatialLayerCount> lastRtpTimestampByEncoding_{};
    std::array<std::atomic<int64_t>, kRateControlSpatialLayerCount> lastCaptureTimestampUsByEncoding_{};
    std::atomic<uint64_t> producerGeneration_{1};
    std::string mlsGroupId_;
    std::string mediaStreamId_;

    // ===== WebRTC PeerConnectionFactory for track creation =====

    // Video track source and track - kept alive during production
    webrtc::scoped_refptr<FakeVideoTrackSource> videoTrackSource_;
    webrtc::scoped_refptr<webrtc::VideoTrackInterface> videoTrack_;

    // Cache expensive libmediasoupclient stats so duplicate polls do not
    // repeatedly walk producer/transport stats on the hot path.
    mutable RtcStatsCache rtcStatsCache_;
};

} // namespace nativesender

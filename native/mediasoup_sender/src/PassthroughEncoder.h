#pragma once

#include <cstdint>
#include <array>
#include <functional>
#include <memory>
#include <atomic>
#include <mutex>
#include <optional>
#include <vector>

// Actual WebRTC includes
#include <api/video_codecs/video_encoder.h>
#include <api/video/encoded_image.h>
#include <api/video/video_frame.h>
#include <api/video_codecs/video_codec.h>
#include <modules/video_coding/codecs/interface/common_constants.h>

#include "HandoffTracker.h"
#include "RateControlJournal.h"
#include "RidDeliveryEvidence.h"
#include "FrameQueue.h"
#include "../../shared_abi/OwnedBoundary.h"

namespace webrtc {
class ScalableVideoController;
struct FrameDependencyStructure;
}

namespace nativesender {

inline constexpr int kPassthroughUnavailableH264Qp = 52;

/**
 * PassthroughEncoder - H.264 passthrough encoder for WebRTC
 *
 * This encoder doesn't actually encode frames - it receives pre-encoded
 * H.264 NALUs from the capture addon and passes them directly to WebRTC's
 * RTP packetizer.
 *
 * Key responsibilities:
 * - Maintain encoder interface compatibility with WebRTC
 * - Pull encoded frames from external queue when Encode() is called
 * - Forward PLI (Picture Loss Indication) requests to MF encoder
 * - Handle bitrate/framerate changes from WebRTC's rate controller
 */
class PassthroughEncoder : public webrtc::VideoEncoder {
public:
    struct EncodedLayer {
        webrtc::EncodedImage image;
        int simulcastIndex = 0;
        bool isPrimary = false;
        uint8_t temporalIndex = webrtc::kNoTemporalIdx;
        bool baseLayerSync = false;
        std::optional<webrtc::ScalabilityMode> scalabilityMode;
        std::optional<DequeuedFrame> delivery;
        uint64_t parameterSetBytesAdded{0};
    };

    struct DebugStats {
        std::atomic<uint64_t> encodeCalls{0};
        std::atomic<uint64_t> encodeCallsWithFrame{0};
        std::atomic<uint64_t> encodeCallsWithoutFrame{0};
        std::atomic<uint64_t> onEncodedImageOk{0};
        std::atomic<uint64_t> onEncodedImageSendFailed{0};
        std::atomic<uint64_t> onEncodedImageOtherError{0};
        // Handoff timing instrumentation
        std::atomic<int64_t> maxDeliverToEncodeDelayUs{0};
        std::atomic<uint64_t> deliverToEncodeSlowCount{0};
        std::atomic<int64_t> maxOnEncodedImageDurationUs{0};
        std::atomic<uint64_t> onEncodedImageSlowCount{0};
        // Encode() call gap tracking — measures WebRTC scheduling stalls
        std::atomic<int64_t> maxEncodeGapUs{0};
        std::atomic<uint64_t> encodeGapLargeCount{0};  // gaps > 100ms
        std::atomic<int64_t> lastEncodeGapUs{0};
        std::atomic<uint64_t> heartbeatEncodeCalls{0};
        std::atomic<uint64_t> heartbeatKeyframeRequests{0};
    };

    struct DebugStatsSnapshot {
        uint64_t encodeCalls = 0;
        uint64_t encodeCallsWithFrame = 0;
        uint64_t encodeCallsWithoutFrame = 0;
        uint64_t onEncodedImageOk = 0;
        uint64_t onEncodedImageSendFailed = 0;
        uint64_t onEncodedImageOtherError = 0;
        // Handoff timing instrumentation
        int64_t maxDeliverToEncodeDelayUs = 0;
        uint64_t deliverToEncodeSlowCount = 0;
        int64_t maxOnEncodedImageDurationUs = 0;
        uint64_t onEncodedImageSlowCount = 0;
        int64_t maxEncodeGapUs = 0;
        uint64_t encodeGapLargeCount = 0;
        int64_t lastEncodeGapUs = 0;
        uint64_t heartbeatEncodeCalls = 0;
        uint64_t heartbeatKeyframeRequests = 0;
    };

    /**
     * Callback to request IDR frame from external encoder (MF)
     * @return true if request was successful
     */
    using RequestIdrCallback = std::function<bool()>;

    /**
     * Callback to get next encoded frame
     * @param[out] image EncodedImage to populate
     * @param rtpTimestamp RTP timestamp from input VideoFrame (90kHz units)
     * @param captureTimeMs Capture time from input VideoFrame (milliseconds)
     * @param inputFrameTimestampUs Full microsecond timestamp from frame.timestamp_us()
     *        for exact per-frame correlation with HandoffTracker
     * @return true if frame was available
     */
    using GetEncodedImageCallback = std::function<bool(
        std::vector<EncodedLayer>& layers,
        uint32_t rtpTimestamp,
        int64_t captureTimeMs,
        int64_t inputFrameTimestampUs)>;

    using BitrateChangeCallback = std::function<void(const RateControlUpdate& update)>;
    using ChannelReadyCallback = std::function<void(uint32_t, int64_t)>;

    static bool IsChannelReadyLayer(const EncodedLayer& layer) {
        return layer.isPrimary;
    }

    /**
     * Constructor
     * @param requestIdr Callback to request IDR from external encoder
     * @param getEncodedImage Callback to get encoded frames
     */
    PassthroughEncoder(
        RequestIdrCallback requestIdr,
        GetEncodedImageCallback getEncodedImage,
        RidDeliveryEvidenceLedger& ridDeliveryEvidence,
        std::shared_ptr<DebugStats> debugStats = nullptr,
        std::shared_ptr<HandoffTracker> handoffTracker = nullptr);

    ~PassthroughEncoder() override;

    // Non-copyable
    PassthroughEncoder(const PassthroughEncoder&) = delete;
    PassthroughEncoder& operator=(const PassthroughEncoder&) = delete;

    // ===== webrtc::VideoEncoder interface implementation =====

    /**
     * Initialize encoder with codec settings
     * For passthrough, we just validate settings
     */
    int32_t InitEncode(const webrtc::VideoCodec* codecSettings,
                       const webrtc::VideoEncoder::Settings& settings) override;

    /**
     * Register callback for encoded frames
     */
    int32_t RegisterEncodeCompleteCallback(webrtc::EncodedImageCallback* callback) override;

    /**
     * Release encoder resources
     */
    int32_t Release() override;

    /**
     * Encode a frame
     * For passthrough, this pulls from external queue and forwards
     */
    int32_t Encode(const webrtc::VideoFrame& frame,
                   const std::vector<webrtc::VideoFrameType>* frameTypes) override;

    /**
     * Handle rate control changes
     */
    void SetRates(const webrtc::VideoEncoder::RateControlParameters& parameters) override;

    /**
     * Get encoder info
     */
    webrtc::VideoEncoder::EncoderInfo GetEncoderInfo() const override;

    /**
     * Set callback for bitrate changes (optional)
     */
    void SetBitrateChangeCallback(BitrateChangeCallback cb) {
        bitrateChangeCallback_ = std::move(cb);
    }

    void SetChannelReadyCallback(ChannelReadyCallback cb) {
        channelReadyCallback_ = std::move(cb);
    }

    void SetDirectPushActiveFlag(std::shared_ptr<std::atomic<bool>> flag) {
        directPushActive_ = std::move(flag);
    }

    /**
     * Get current target bitrate
     */
    int64_t GetTargetBitrateBps() const { return targetBitrateBps_.load(); }

    /**
     * Get current target framerate
     */
    double GetTargetFramerateFps() const { return targetFramerateFps_.load(); }

    /**
     * Get the registered EncodedImageCallback (RTP sink).
     * Used by the direct push path to bypass VideoStreamEncoder scheduling.
     */
    webrtc::EncodedImageCallback* GetRegisteredCallback() const { return encodedCallback_; }

private:
    mutable RetainedOwnerFailure callbackFailure_;
    RetainedOwnerFailure settlementFailure_;
    RequestIdrCallback requestIdr_;
    GetEncodedImageCallback getEncodedImage_;
    std::shared_ptr<std::atomic<bool>> directPushActive_;
    BitrateChangeCallback bitrateChangeCallback_;
    ChannelReadyCallback channelReadyCallback_;
    std::shared_ptr<DebugStats> debugStats_;
    std::shared_ptr<HandoffTracker> handoffTracker_;
    RidDeliveryEvidenceLedger& ridDeliveryEvidence_;

    webrtc::EncodedImageCallback* encodedCallback_ = nullptr;

    std::atomic<bool> initialized_{false};
    std::atomic<int64_t> targetBitrateBps_{10000000};  // 10 Mbps default
    std::atomic<double> targetFramerateFps_{120.0};

    uint32_t width_ = 0;
    uint32_t height_ = 0;
    std::atomic<uint32_t> simulcastStreamCount_{1};
    std::array<uint8_t, webrtc::kMaxSpatialLayers> temporalLayerCounts_{};
    std::array<std::unique_ptr<webrtc::ScalableVideoController>, webrtc::kMaxSpatialLayers>
        dependencyControllers_{};
    std::array<std::unique_ptr<webrtc::FrameDependencyStructure>, webrtc::kMaxSpatialLayers>
        dependencyTemplateStructures_{};
    std::array<bool, webrtc::kMaxSpatialLayers> dependencyStructurePending_{};
    std::array<uint64_t, webrtc::kMaxSpatialLayers> dependencyDescriptorMismatchCounts_{};

    // Track whether the RTP channel is ready to accept frames
    // First few frames may return ERROR_SEND_FAILED until VideoChannel is ready
    std::atomic<bool> channelReady_{false};
    std::atomic<uint64_t> droppedWhileNotReady_{0};
    std::atomic<uint64_t> encodeCounter_{0};
    std::atomic<uint32_t> lastLoggedBitrate_{0};
    std::atomic<double> lastLoggedFps_{0.0};

    // RTP timestamp consistency tracking (for diagnosing jitter buffer growth)
    uint32_t prevRtpTimestamp_{0};
    int64_t prevEncodeTimeUs_{0};
    int64_t maxRtpDeltaUs_{0};
    int64_t minRtpDeltaUs_{INT64_MAX};
    uint64_t rtpDiagCount_{0};
    int64_t lastRtpDiagTimeMs_{0};
    std::atomic<uint32_t> burstyRtpWarningStreak_{0};

    // Encode() gap tracking (wall-time between consecutive Encode() calls)
    std::atomic<int64_t> prevEncodeWallUs_{0};

    mutable std::mutex mutex_;
};

} // namespace nativesender

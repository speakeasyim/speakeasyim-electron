#pragma once

#include "../../shared_abi/OwnedBoundary.h"

#include <media/base/adapted_video_track_source.h>
#include <api/scoped_refptr.h>
#include <api/make_ref_counted.h>
#include <api/video/i420_buffer.h>
#include <api/video/video_frame.h>
#include <api/video/video_rotation.h>
#include <optional>
#include <chrono>
#include <cstring>
#include <functional>
#include <mutex>

namespace nativesender {

/**
 * FakeVideoTrackSource - Video track source for passthrough encoding
 *
 * This source triggers WebRTC's encoder pipeline by delivering minimal
 * VideoFrames whenever we receive pre-encoded H.264 frames from the capture addon.
 *
 * The actual video content is NOT in these frames - our PassthroughEncoder
 * ignores the VideoFrame content and instead pulls pre-encoded H.264 frames
 * from the frame queue.
 *
 * Flow:
 * 1. Capture addon produces H.264 frame
 * 2. FeedEncodedFrame() adds to queue + schedules queued delivery
 * 3. DeliverFrame() creates minimal VideoFrame and calls OnFrame()
 * 4. WebRTC receives frame and calls PassthroughEncoder::Encode()
 * 5. Encoder pulls real pre-encoded frame from queue
 *
 * This source reports itself as a screencast source, which tells WebRTC
 * to use screen-share optimized encoding parameters.
 */
class FakeVideoTrackSource : public webrtc::AdaptedVideoTrackSource {
public:
    // Constructor must be public for webrtc::make_ref_counted to work
    FakeVideoTrackSource() = default;
    ~FakeVideoTrackSource() override = default;

    static webrtc::scoped_refptr<FakeVideoTrackSource> Create() {
        return webrtc::make_ref_counted<FakeVideoTrackSource>();
    }

    bool is_screencast() const override {
        return RunOwnedBoundary(callbackFailure_, "fake-video-track-source-is_screencast", [&]() -> bool {
            if (callbackFailure_.Code() != 0) return false;
            return false;
        }, OwnedBoundaryCompletion{}, []() noexcept -> bool { return false; });
    }

    std::optional<bool> needs_denoising() const override {
        return RunOwnedBoundary(callbackFailure_, "fake-video-track-source-needs_denoising", [&]() -> std::optional<bool> {
            if (callbackFailure_.Code() != 0) return {};
            return std::nullopt;  // No denoising for screen share
        }, OwnedBoundaryCompletion{}, []() noexcept -> std::optional<bool> { return {}; });
    }

    void ResetTiming() {
        std::lock_guard<std::mutex> lock(stateMutex_);
        lastFrameTimestampUs_ = 0;
    }

    // MediaSourceInterface implementation
    SourceState state() const override {
        return RunOwnedBoundary(callbackFailure_, "fake-video-track-source-state", [&]() -> SourceState {
            if (callbackFailure_.Code() != 0) return kEnded;
            return kLive;
        }, OwnedBoundaryCompletion{}, []() noexcept -> SourceState { return kEnded; });
    }
    bool remote() const override {
        return RunOwnedBoundary(callbackFailure_, "fake-video-track-source-remote", [&]() -> bool {
            if (callbackFailure_.Code() != 0) return false;
            return false;
        }, OwnedBoundaryCompletion{}, []() noexcept -> bool { return false; });
    }

    /**
     * Deliver a frame to trigger WebRTC's encoder pipeline.
     * The actual video content will be pulled from the frame queue
     * by PassthroughEncoder, not from this frame.
     *
     * IMPORTANT: The buffer dimensions MUST match the actual encoded frame
     * dimensions so WebRTC configures the encoder correctly. If we use 1x1,
     * WebRTC initializes the encoder with 1x1 and rejects larger encoded frames.
     *
     * @param width Frame width (for WebRTC negotiation) - MUST match encoded frame
     * @param height Frame height (for WebRTC negotiation) - MUST match encoded frame
     * @param captureTimestampUs Capture timestamp in microseconds (QPC-based)
     */
    /**
     * Returns the generated frameTimestampUs so callers can correlate
     * this delivery with the eventual Encode() call.
     */
    int64_t DeliverFrame(
        uint32_t width,
        uint32_t height,
        int64_t captureTimestampUs,
        const std::function<void(int64_t)>& beforeDispatch = nullptr) {
        (void)captureTimestampUs;
        auto now = std::chrono::steady_clock::now();
        int64_t nowUs = std::chrono::duration_cast<std::chrono::microseconds>(
            now.time_since_epoch()).count();

        webrtc::scoped_refptr<webrtc::I420Buffer> buffer;
        int64_t frameTimestampUs;
        {
            std::lock_guard<std::mutex> lock(stateMutex_);
            if (!cachedBuffer_ || cachedWidth_ != width || cachedHeight_ != height) {
                // Cache one black I420 frame for each active resolution.
                cachedBuffer_ = webrtc::I420Buffer::Create(width, height);
                memset(cachedBuffer_->MutableDataY(), 0, cachedBuffer_->StrideY() * height);
                memset(cachedBuffer_->MutableDataU(), 128, cachedBuffer_->StrideU() * ((height + 1) / 2));
                memset(cachedBuffer_->MutableDataV(), 128, cachedBuffer_->StrideV() * ((height + 1) / 2));
                cachedWidth_ = width;
                cachedHeight_ = height;
                lastFrameTimestampUs_ = 0;
            }
            buffer = cachedBuffer_;

            // Use delivery-time pacing for fake frames. The sender may enqueue
            // encoded H.264 frames faster than WebRTC is willing to consume
            // them, so preserving the original capture cadence here makes RTP
            // timestamps run faster than actual send cadence and destabilizes
            // the receiver jitter buffer.
            frameTimestampUs = (lastFrameTimestampUs_ > 0)
                ? std::max(nowUs, lastFrameTimestampUs_ + 1)
                : nowUs;
            lastFrameTimestampUs_ = frameTimestampUs;
        }

        // Build the video frame
        webrtc::VideoFrame frame = webrtc::VideoFrame::Builder()
            .set_video_frame_buffer(buffer)
            .set_timestamp_us(frameTimestampUs)
            .set_rotation(webrtc::kVideoRotation_0)
            .build();

        if (beforeDispatch) {
            beforeDispatch(frameTimestampUs);
        }

        // Deliver to WebRTC - this triggers the encoder pipeline
        OnFrame(frame);

        return frameTimestampUs;
    }

private:
    mutable RetainedOwnerFailure callbackFailure_;
    // Protected by stateMutex_ because DeliverFrame() may be called from
    // different threads (capture callback thread, WebRTC internal threads).
    mutable std::mutex stateMutex_;
    webrtc::scoped_refptr<webrtc::I420Buffer> cachedBuffer_;
    uint32_t cachedWidth_ = 0;
    uint32_t cachedHeight_ = 0;

    // Monotonic timestamp of the last fake frame delivered into WebRTC.
    int64_t lastFrameTimestampUs_ = 0;
};

} // namespace nativesender

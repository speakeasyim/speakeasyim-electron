#pragma once

#include "PassthroughEncoder.h"
#include "HandoffTracker.h"
#include <memory>
#include <functional>
#include <vector>
#include <string>
#include <map>
#include <optional>

// WebRTC includes
#include <api/video_codecs/video_encoder_factory.h>
#include <api/video_codecs/sdp_video_format.h>
#include <api/environment/environment.h>

namespace nativesender {


/**
 * PassthroughEncoderFactory - Creates PassthroughEncoder instances
 *
 * This factory is injected into libmediasoupclient's PeerConnectionFactory
 * to provide our custom H.264 passthrough encoder.
 *
 * When WebRTC needs a video encoder, it will:
 * 1. Query GetSupportedFormats() for available codecs
 * 2. Call Create() with chosen format
 *
 * We only support H.264 constrained-baseline with packetization-mode 1.
 * The advertised profile-level-id is selected from the router caps so Linux
 * Electron consumers negotiate the same profile as the native sender.
 */
class PassthroughEncoderFactory : public webrtc::VideoEncoderFactory {
public:
    /**
     * Constructor
     * @param requestIdr Callback to request IDR from MF encoder
     * @param getNextEncodedImage Callback to get encoded frames from queue
     *        Parameters: EncodedImage& (output), rtpTimestamp (90kHz), captureTimeMs
     */
    PassthroughEncoderFactory(
        std::function<bool()> requestIdr,
        std::function<bool(std::vector<PassthroughEncoder::EncodedLayer>&, uint32_t, int64_t, int64_t)> getNextEncodedImage,
        RidDeliveryEvidenceLedger& ridDeliveryEvidence,
        PassthroughEncoder::BitrateChangeCallback onRateChanged = nullptr,
        PassthroughEncoder::ChannelReadyCallback onChannelReady = nullptr,
        std::shared_ptr<HandoffTracker> handoffTracker = nullptr);

    ~PassthroughEncoderFactory() override = default;

    // Non-copyable
    PassthroughEncoderFactory(const PassthroughEncoderFactory&) = delete;
    PassthroughEncoderFactory& operator=(const PassthroughEncoderFactory&) = delete;

    // ===== webrtc::VideoEncoderFactory interface =====

    /**
     * Get supported video formats
     * Returns H.264 constrained-baseline with packetization-mode 1.
     */
    std::vector<webrtc::SdpVideoFormat> GetSupportedFormats() const override;

    /**
     * Query codec support for a format
     */
    webrtc::VideoEncoderFactory::CodecSupport QueryCodecSupport(
        const webrtc::SdpVideoFormat& format,
        std::optional<std::string> scalability_mode) const override;

    /**
     * Create encoder instance for the given format
     * @return VideoEncoder instance or nullptr if format not supported
     */
    std::unique_ptr<webrtc::VideoEncoder> Create(
        const webrtc::Environment& env,
        const webrtc::SdpVideoFormat& format) override;

    /**
     * Select the constrained-baseline H.264 profile-level-id advertised in
     * local capabilities.
     */
    void SetPreferredH264ProfileLevelId(const std::string& profileLevelId);

    PassthroughEncoder::DebugStatsSnapshot GetDebugStatsSnapshot() const;

    /**
     * Get the EncodedImageCallback from the last created encoder.
     * Returns nullptr if encoder not yet created or callback not registered.
     */
    webrtc::EncodedImageCallback* GetRegisteredCallback() const;

    void SetDirectPushActive(bool active);

private:
    mutable RetainedOwnerFailure callbackFailure_;
    std::function<bool()> requestIdr_;
    std::function<bool(std::vector<PassthroughEncoder::EncodedLayer>&, uint32_t, int64_t, int64_t)> getNextEncodedImage_;
    PassthroughEncoder::BitrateChangeCallback onRateChanged_;
    PassthroughEncoder::ChannelReadyCallback onChannelReady_;
    std::shared_ptr<PassthroughEncoder::DebugStats> debugStats_;
    std::shared_ptr<HandoffTracker> handoffTracker_;
    RidDeliveryEvidenceLedger& ridDeliveryEvidence_;
    mutable PassthroughEncoder* lastCreatedEncoder_{nullptr};
    std::shared_ptr<std::atomic<bool>> directPushActive_ = std::make_shared<std::atomic<bool>>(false);
};

} // namespace nativesender

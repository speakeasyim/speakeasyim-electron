#include "PassthroughEncoderFactory.h"
#include "H264CapabilityProfile.h"

namespace nativesender {


namespace {

bool IsSupportedScalabilityMode(std::optional<std::string> scalabilityMode)
{
    if (!scalabilityMode.has_value()) {
        return true;
    }

    const std::string mode = scalabilityMode.value();
    return mode == "L1T1" || mode == "L1T2" || mode == "L1T3";
}

} // namespace

PassthroughEncoderFactory::PassthroughEncoderFactory(
    std::function<bool()> requestIdr,
    std::function<bool(std::vector<PassthroughEncoder::EncodedLayer>&, uint32_t, int64_t, int64_t)> getNextEncodedImage,
    RidDeliveryEvidenceLedger& ridDeliveryEvidence,
    PassthroughEncoder::BitrateChangeCallback onRateChanged,
    PassthroughEncoder::ChannelReadyCallback onChannelReady,
    std::shared_ptr<HandoffTracker> handoffTracker)
    : requestIdr_(std::move(requestIdr))
    , getNextEncodedImage_(std::move(getNextEncodedImage))
    , ridDeliveryEvidence_(ridDeliveryEvidence)
    , onRateChanged_(std::move(onRateChanged))
    , onChannelReady_(std::move(onChannelReady))
    , debugStats_(std::make_shared<PassthroughEncoder::DebugStats>())
    , handoffTracker_(std::move(handoffTracker))
{
}

std::vector<webrtc::SdpVideoFormat> PassthroughEncoderFactory::GetSupportedFormats() const {
    return RunOwnedBoundary(callbackFailure_, "passthrough-encoder-factory-GetSupportedFormats", [&]() -> std::vector<webrtc::SdpVideoFormat> {
        if (callbackFailure_.Code() != 0) return {};
        return BuildAdvertisedH264Formats();
    }, OwnedBoundaryCompletion{}, []() noexcept -> std::vector<webrtc::SdpVideoFormat> { return {}; });
}

void PassthroughEncoderFactory::SetPreferredH264ProfileLevelId(const std::string& profileLevelId)
{
    SetPreferredH264CapabilityProfileLevelId(profileLevelId);
}

webrtc::VideoEncoderFactory::CodecSupport PassthroughEncoderFactory::QueryCodecSupport(
    const webrtc::SdpVideoFormat& format,
    std::optional<std::string> scalability_mode) const
{
    return RunOwnedBoundary(callbackFailure_, "passthrough-encoder-factory-QueryCodecSupport", [&]() -> webrtc::VideoEncoderFactory::CodecSupport {
        if (callbackFailure_.Code() != 0) return {};
        CodecSupport support;

        if (!IsSupportedScalabilityMode(scalability_mode)) {
            support.is_supported = false;
            return support;
        }

        // Only support H.264
        support.is_supported = (format.name == "H264");
        support.is_power_efficient = true;  // We're using hardware-accelerated encoding

        return support;
    }, OwnedBoundaryCompletion{}, []() noexcept -> webrtc::VideoEncoderFactory::CodecSupport { return {}; });
}

std::unique_ptr<webrtc::VideoEncoder> PassthroughEncoderFactory::Create(
    const webrtc::Environment& /* env */,
    const webrtc::SdpVideoFormat& format)
{
    return RunOwnedBoundary(callbackFailure_, "passthrough-encoder-factory-Create", [&]() -> std::unique_ptr<webrtc::VideoEncoder> {
        if (callbackFailure_.Code() != 0) return {};
        // Only support H.264
        if (format.name != "H264") {
            return nullptr;
        }

        auto encoder = std::make_unique<PassthroughEncoder>(
            requestIdr_,
            [this](std::vector<PassthroughEncoder::EncodedLayer>& layers, uint32_t rtpTs, int64_t capMs, int64_t inputFrameTimestampUs) {
                return getNextEncodedImage_ ? getNextEncodedImage_(layers, rtpTs, capMs, inputFrameTimestampUs) : false;
            },
            ridDeliveryEvidence_,
            debugStats_,
            handoffTracker_
        );
        if (onRateChanged_) {
            encoder->SetBitrateChangeCallback(onRateChanged_);
        }
        if (onChannelReady_) {
            encoder->SetChannelReadyCallback(onChannelReady_);
        }
        encoder->SetDirectPushActiveFlag(directPushActive_);
        lastCreatedEncoder_ = encoder.get();
        return encoder;
    }, OwnedBoundaryCompletion{}, []() noexcept -> std::unique_ptr<webrtc::VideoEncoder> { return {}; });
}

PassthroughEncoder::DebugStatsSnapshot PassthroughEncoderFactory::GetDebugStatsSnapshot() const
{
    PassthroughEncoder::DebugStatsSnapshot snapshot;
    if (!debugStats_) {
        return snapshot;
    }

    snapshot.encodeCalls = debugStats_->encodeCalls.load();
    snapshot.encodeCallsWithFrame = debugStats_->encodeCallsWithFrame.load();
    snapshot.encodeCallsWithoutFrame = debugStats_->encodeCallsWithoutFrame.load();
    snapshot.onEncodedImageOk = debugStats_->onEncodedImageOk.load();
    snapshot.onEncodedImageSendFailed = debugStats_->onEncodedImageSendFailed.load();
    snapshot.onEncodedImageOtherError = debugStats_->onEncodedImageOtherError.load();
    snapshot.maxDeliverToEncodeDelayUs = debugStats_->maxDeliverToEncodeDelayUs.load();
    snapshot.deliverToEncodeSlowCount = debugStats_->deliverToEncodeSlowCount.load();
    snapshot.maxOnEncodedImageDurationUs = debugStats_->maxOnEncodedImageDurationUs.load();
    snapshot.onEncodedImageSlowCount = debugStats_->onEncodedImageSlowCount.load();
    snapshot.maxEncodeGapUs = debugStats_->maxEncodeGapUs.load();
    snapshot.encodeGapLargeCount = debugStats_->encodeGapLargeCount.load();
    snapshot.lastEncodeGapUs = debugStats_->lastEncodeGapUs.load();
    snapshot.heartbeatEncodeCalls = debugStats_->heartbeatEncodeCalls.load();
    snapshot.heartbeatKeyframeRequests = debugStats_->heartbeatKeyframeRequests.load();
    return snapshot;
}

webrtc::EncodedImageCallback* PassthroughEncoderFactory::GetRegisteredCallback() const {
    return lastCreatedEncoder_ ? lastCreatedEncoder_->GetRegisteredCallback() : nullptr;
}

void PassthroughEncoderFactory::SetDirectPushActive(bool active) {
    directPushActive_->store(active, std::memory_order_release);
}

} // namespace nativesender

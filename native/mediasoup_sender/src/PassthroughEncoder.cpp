#include "PassthroughEncoder.h"
#include <algorithm>
#include <chrono>
#include <climits>
#ifdef _WIN32
#include <Windows.h>
#endif
#include <api/video_codecs/h264_profile_level_id.h>
#include <api/video/video_bitrate_allocation.h>
#include <modules/video_coding/include/video_codec_interface.h>
#include <modules/video_coding/include/video_error_codes.h>
#include <modules/video_coding/codecs/h264/include/h264_globals.h>
#include <modules/video_coding/codecs/interface/common_constants.h>
#include <modules/video_coding/svc/create_scalability_structure.h>

namespace {

std::optional<webrtc::ScalabilityMode> GetDependencyDescriptorMode(
    uint8_t temporalLayerCount)
{
    switch (std::max<uint8_t>(1, temporalLayerCount)) {
    case 2:
        return webrtc::ScalabilityMode::kL1T2;
    case 3:
        return webrtc::ScalabilityMode::kL1T3;
    default:
        return std::nullopt;
    }
}

webrtc::VideoBitrateAllocation BuildSingleStreamLayerAllocation(
    uint8_t temporalLayerCount)
{
    webrtc::VideoBitrateAllocation allocation;
    const uint8_t layerCount = std::max<uint8_t>(1, temporalLayerCount);
    for (uint8_t temporalLayer = 0; temporalLayer < layerCount; ++temporalLayer) {
        allocation.SetBitrate(0, temporalLayer, 1);
    }

    return allocation;
}

} // namespace

namespace nativesender {

PassthroughEncoder::PassthroughEncoder(
    RequestIdrCallback requestIdr,
    GetEncodedImageCallback getEncodedImage,
    RidDeliveryEvidenceLedger& ridDeliveryEvidence,
    std::shared_ptr<DebugStats> debugStats,
    std::shared_ptr<HandoffTracker> handoffTracker)
    : requestIdr_(std::move(requestIdr))
    , getEncodedImage_(std::move(getEncodedImage))
    , ridDeliveryEvidence_(ridDeliveryEvidence)
    , debugStats_(std::move(debugStats))
    , handoffTracker_(std::move(handoffTracker))
{
    temporalLayerCounts_.fill(1);
    dependencyStructurePending_.fill(false);
    dependencyDescriptorMismatchCounts_.fill(0);
    fprintf(stderr, "[PassthroughEncoder] Constructor called\n");
}

PassthroughEncoder::~PassthroughEncoder() {
    RunOwnedBoundary(callbackFailure_, "passthrough-encoder-PassthroughEncoder", [&] {
        Release();
    }, OwnedBoundaryCompletion{});
}

int32_t PassthroughEncoder::InitEncode(
    const webrtc::VideoCodec* codecSettings,
    const webrtc::VideoEncoder::Settings& settings)
{
    return RunOwnedBoundary(callbackFailure_, "passthrough-encoder-InitEncode", [&]() -> int32_t {
        if (callbackFailure_.Code() != 0) return WEBRTC_VIDEO_CODEC_ERROR;
        std::lock_guard<std::mutex> lock(mutex_);

        if (!codecSettings) {
            fprintf(stderr, "[PassthroughEncoder] InitEncode called with null codecSettings\n");
            return WEBRTC_VIDEO_CODEC_ERR_PARAMETER;
        }

        // Store dimensions
        width_ = codecSettings->width;
        height_ = codecSettings->height;
        simulcastStreamCount_.store(std::max<uint32_t>(1, codecSettings->numberOfSimulcastStreams));
        temporalLayerCounts_.fill(1);
        const uint32_t simulcastStreamCount = simulcastStreamCount_.load();
        for (auto& controller : dependencyControllers_) {
            controller.reset();
        }
        for (auto& structure : dependencyTemplateStructures_) {
            structure.reset();
        }
        dependencyStructurePending_.fill(false);
        dependencyDescriptorMismatchCounts_.fill(0);
        if (simulcastStreamCount > 1) {
            for (uint32_t i = 0; i < simulcastStreamCount && i < webrtc::kMaxSpatialLayers; ++i) {
                temporalLayerCounts_[i] =
                    std::max<uint8_t>(1, codecSettings->simulcastStream[i].GetNumberOfTemporalLayers());
            }
        } else {
            temporalLayerCounts_[0] =
                std::max<uint8_t>(1, codecSettings->H264().numberOfTemporalLayers);
        }

        // Log codec settings for debugging
        // CRITICAL: numberOfSimulcastStreams determines how many RTP modules are created.
        // If this is 0, no modules are active and OnEncodedImage returns ERROR_SEND_FAILED.
        fprintf(stderr, "[PassthroughEncoder] InitEncode: codec=%d (H264=%d), width=%u, height=%u, "
            "startBitrate=%u, maxBitrate=%u, minBitrate=%u, maxFramerate=%u, numberOfCores=%d, "
            "numberOfSimulcastStreams=%u, mode=%d, temporalLayers=[%u,%u,%u]\n",
            static_cast<int>(codecSettings->codecType),
            static_cast<int>(webrtc::kVideoCodecH264),
            codecSettings->width,
            codecSettings->height,
            codecSettings->startBitrate,
            codecSettings->maxBitrate,
            codecSettings->minBitrate,
            codecSettings->maxFramerate,
            settings.number_of_cores,
            codecSettings->numberOfSimulcastStreams,
            static_cast<int>(codecSettings->mode),
            temporalLayerCounts_[0],
            temporalLayerCounts_[1],
            temporalLayerCounts_[2]);

        for (uint32_t i = 0; i < simulcastStreamCount && i < webrtc::kMaxSpatialLayers; ++i) {
            const auto dependencyMode = GetDependencyDescriptorMode(temporalLayerCounts_[i]);
            if (!dependencyMode.has_value()) {
                continue;
            }

            auto controller = webrtc::CreateScalabilityStructure(dependencyMode.value());
            if (!controller) {
                fprintf(
                    stderr,
                    "[PassthroughEncoder] InitEncode: could not create dependency-descriptor controller for stream=%u temporalLayers=%u\n",
                    i,
                    temporalLayerCounts_[i]);
                continue;
            }

            controller->OnRatesUpdated(BuildSingleStreamLayerAllocation(temporalLayerCounts_[i]));
            dependencyTemplateStructures_[i] =
                std::make_unique<webrtc::FrameDependencyStructure>(controller->DependencyStructure());
            dependencyControllers_[i] = std::move(controller);
            dependencyStructurePending_[i] = true;

            fprintf(
                stderr,
                "[PassthroughEncoder] InitEncode: enabled dependency-descriptor metadata for stream=%u temporalLayers=%u\n",
                i,
                temporalLayerCounts_[i]);
        }

        initialized_ = true;
        fprintf(stderr, "[PassthroughEncoder] InitEncode: initialized successfully\n");
        return WEBRTC_VIDEO_CODEC_OK;
    }, OwnedBoundaryCompletion{}, []() noexcept -> int32_t { return WEBRTC_VIDEO_CODEC_ERROR; });
}

int32_t PassthroughEncoder::RegisterEncodeCompleteCallback(
    webrtc::EncodedImageCallback* callback)
{
    return RunOwnedBoundary(callbackFailure_, "passthrough-encoder-RegisterEncodeCompleteCallback", [&]() -> int32_t {
        if (callbackFailure_.Code() != 0) return WEBRTC_VIDEO_CODEC_ERROR;
        std::lock_guard<std::mutex> lock(mutex_);
        encodedCallback_ = callback;
        fprintf(stderr, "[PassthroughEncoder] RegisterEncodeCompleteCallback: callback=%p\n",
            static_cast<void*>(callback));
        return WEBRTC_VIDEO_CODEC_OK;
    }, OwnedBoundaryCompletion{}, []() noexcept -> int32_t { return WEBRTC_VIDEO_CODEC_ERROR; });
}

int32_t PassthroughEncoder::Release() {
    return RunOwnedBoundary(callbackFailure_, "passthrough-encoder-Release", [&]() -> int32_t {
        std::lock_guard<std::mutex> lock(mutex_);
        fprintf(stderr, "[PassthroughEncoder] Release called\n");
        initialized_ = false;
        encodedCallback_ = nullptr;
        channelReady_ = false;
        droppedWhileNotReady_ = 0;
        encodeCounter_ = 0;
        lastLoggedBitrate_ = 0;
        burstyRtpWarningStreak_ = 0;
        simulcastStreamCount_.store(1);
        temporalLayerCounts_.fill(1);
        for (auto& controller : dependencyControllers_) {
            controller.reset();
        }
        for (auto& structure : dependencyTemplateStructures_) {
            structure.reset();
        }
        dependencyStructurePending_.fill(false);
        dependencyDescriptorMismatchCounts_.fill(0);
        return WEBRTC_VIDEO_CODEC_OK;
    }, OwnedBoundaryCompletion{}, []() noexcept -> int32_t { return WEBRTC_VIDEO_CODEC_ERROR; });
}

int32_t PassthroughEncoder::Encode(
    const webrtc::VideoFrame& frame,
    const std::vector<webrtc::VideoFrameType>* frameTypes)
{
    std::vector<EncodedLayer> encodedLayers;
    int32_t result = WEBRTC_VIDEO_CODEC_ERROR;
    RunOwnedBoundary(callbackFailure_, "passthrough-encode", [&] {
        if (callbackFailure_.Code() != 0) return;
        result = [&]() -> int32_t {

            if (directPushActive_ && directPushActive_->load(std::memory_order_acquire)) {
                if (debugStats_) {
                    debugStats_->heartbeatEncodeCalls++;
                }
                if (frameTypes && !frameTypes->empty() &&
                    (*frameTypes)[0] == webrtc::VideoFrameType::kVideoFrameKey) {
                    if (debugStats_) {
                        debugStats_->heartbeatKeyframeRequests++;
                    }
                    if (requestIdr_) {
                        requestIdr_();
                    }
                }
                return initialized_ ? WEBRTC_VIDEO_CODEC_OK : WEBRTC_VIDEO_CODEC_UNINITIALIZED;
            }

            // Debug: Log first 10 frames unconditionally, then every 60th
            uint64_t encodeCounter = ++encodeCounter_;
            if (debugStats_) {
                debugStats_->encodeCalls++;
            }
            bool shouldLog = (encodeCounter <= 10) || (encodeCounter % 60 == 1);

            // Encode() call gap tracking ---
            const int64_t fakeTs = frame.timestamp_us();
            const auto nowEncode = std::chrono::steady_clock::now();
            const int64_t nowEncodeUs = std::chrono::duration_cast<std::chrono::microseconds>(
                nowEncode.time_since_epoch()).count();
            {
                const int64_t prevUs = prevEncodeWallUs_.exchange(nowEncodeUs);
                if (prevUs > 0) {
                    const int64_t gapUs = nowEncodeUs - prevUs;
                    if (debugStats_) {
                        debugStats_->lastEncodeGapUs.store(gapUs);
                        int64_t curMax = debugStats_->maxEncodeGapUs.load();
                        while (gapUs > curMax &&
                               !debugStats_->maxEncodeGapUs.compare_exchange_weak(curMax, gapUs)) {}
                        if (gapUs > 100000) {  // > 100ms
                            debugStats_->encodeGapLargeCount++;
                            fprintf(stderr,
                                "[PassthroughEncoder] ENCODE_GAP %lldms fakeTs=%lld encCalls=%llu\n",
                                (long long)(gapUs / 1000), (long long)fakeTs,
                                (unsigned long long)encodeCounter);
                        }
                    }
                }
            }

            // Deliver-to-encode handoff timing ---
            if (handoffTracker_) {
                auto snap = handoffTracker_->LookupRecord(fakeTs);
                if (snap.found) {
                    int64_t deliverToEncodeUs = nowEncodeUs - snap.deliveryWallTimeUs;
                    if (deliverToEncodeUs > 50000) {  // >50ms
                        fprintf(stderr, "[PassthroughEncoder] SLOW deliver->encode: %lldms fakeTs=%lld "
                            "queueAtDeliver=%zu queueAgeAtDeliver=%lldms deliverTid=%u"
        #ifdef _WIN32
                            " encodeTid=%u"
        #endif
                            "\n",
                            (long long)(deliverToEncodeUs / 1000), (long long)fakeTs,
                            snap.queueSizeAtDelivery, (long long)snap.queueOldestAgeMs,
                            snap.deliveryThreadId
        #ifdef _WIN32
                            , GetCurrentThreadId()
        #endif
                        );
                        if (debugStats_) debugStats_->deliverToEncodeSlowCount++;
                    }
                    // CAS update max
                    if (debugStats_) {
                        int64_t cur = debugStats_->maxDeliverToEncodeDelayUs.load();
                        while (deliverToEncodeUs > cur &&
                               !debugStats_->maxDeliverToEncodeDelayUs.compare_exchange_weak(cur, deliverToEncodeUs)) {}
                    }
                }
            }

            if (!initialized_) {
                if (shouldLog) {
                    fprintf(stderr, "[PassthroughEncoder] Encode called but not initialized\n");
                }
                return WEBRTC_VIDEO_CODEC_UNINITIALIZED;
            }

            if (!encodedCallback_) {
                if (shouldLog) {
                    fprintf(stderr, "[PassthroughEncoder] Encode called but no callback\n");
                }
                return WEBRTC_VIDEO_CODEC_ERROR;
            }

            // Log input frame info for first few calls
            if (encodeCounter <= 10) {
                fprintf(stderr, "[PassthroughEncoder] Encode #%llu: input frame %ux%u, ts=%lld\n",
                    (unsigned long long)encodeCounter,
                    frame.width(), frame.height(),
                    (long long)frame.timestamp_us());
            }

            // Check if keyframe is requested
            bool keyframeRequested = false;
            if (frameTypes && !frameTypes->empty()) {
                keyframeRequested = ((*frameTypes)[0] == webrtc::VideoFrameType::kVideoFrameKey);
                if (keyframeRequested && shouldLog) {
                    fprintf(stderr, "[PassthroughEncoder] Keyframe requested by WebRTC\n");
                }
            }

            if (keyframeRequested && requestIdr_) {
                requestIdr_();
            }

            // RTP timestamp consistency tracking — detect bursty/non-monotonic timestamps
            // that cause receiver jitter buffer to grow
            {
                uint32_t inputRtpTs = frame.rtp_timestamp();
                // Reuse nowEncodeUs from outer scope for RTP pacing diagnostics
                if (prevRtpTimestamp_ > 0 && inputRtpTs > prevRtpTimestamp_) {
                    // RTP timestamp delta in microseconds (90kHz → us: delta * 1000000 / 90000)
                    int64_t rtpDeltaUs = static_cast<int64_t>(inputRtpTs - prevRtpTimestamp_) * 1000000 / 90000;
                    int64_t wallDeltaUs = nowEncodeUs - prevEncodeTimeUs_;

                    if (rtpDeltaUs > maxRtpDeltaUs_) maxRtpDeltaUs_ = rtpDeltaUs;
                    if (rtpDeltaUs < minRtpDeltaUs_) minRtpDeltaUs_ = rtpDeltaUs;
                    rtpDiagCount_++;

                    int64_t nowMs = nowEncodeUs / 1000;
                    if (nowMs - lastRtpDiagTimeMs_ >= 1000) {
                        fprintf(stderr, "[PassthroughEncoder] RTP pacing: min=%lldms max=%lldms count=%llu, "
                            "lastRtpDelta=%lldms lastWallDelta=%lldms drift=%lldms\n",
                            (long long)(minRtpDeltaUs_ / 1000),
                            (long long)(maxRtpDeltaUs_ / 1000),
                            (unsigned long long)rtpDiagCount_,
                            (long long)(rtpDeltaUs / 1000),
                            (long long)(wallDeltaUs / 1000),
                            (long long)((rtpDeltaUs - wallDeltaUs) / 1000));

                        const double targetFps = targetFramerateFps_.load() > 1.0
                            ? targetFramerateFps_.load()
                            : 75.0;
                        const int64_t expectedGapUs = static_cast<int64_t>(1000000.0 / targetFps);
                        const int64_t burstyThresholdUs = std::max<int64_t>(expectedGapUs * 8, 125000);
                        const bool bursty = maxRtpDeltaUs_ > burstyThresholdUs;
                        if (bursty) {
                            burstyRtpWarningStreak_++;
                        } else {
                            burstyRtpWarningStreak_ = 0;
                        }

                        // Warn only on sustained burstiness or a very large one-off spike.
                        if (bursty && (burstyRtpWarningStreak_.load() >= 2 || maxRtpDeltaUs_ > 250000)) {
                            fprintf(stderr, "[PassthroughEncoder] WARNING: Bursty RTP timestamps! "
                                "max=%lldms (expected ~%lldms) — will cause jitter buffer growth\n",
                                (long long)(maxRtpDeltaUs_ / 1000),
                                (long long)(expectedGapUs / 1000));
                        }

                        maxRtpDeltaUs_ = 0;
                        minRtpDeltaUs_ = INT64_MAX;
                        rtpDiagCount_ = 0;
                        lastRtpDiagTimeMs_ = nowMs;
                    }
                }
                prevRtpTimestamp_ = inputRtpTs;
                prevEncodeTimeUs_ = nowEncodeUs;
            }

            // Pull encoded frame(s) from the external queue and deliver them to WebRTC.
            // In simulcast mode one Encode() call can fan out to multiple encoded layers.

            uint32_t inputRtpTimestamp = frame.rtp_timestamp();  // RTP timestamp (90kHz)
            int64_t inputCaptureTimeMs = frame.timestamp_us() / 1000;  // Convert microseconds to milliseconds
            auto dequeueStart = std::chrono::steady_clock::now();
            if (getEncodedImage_ && getEncodedImage_(encodedLayers, inputRtpTimestamp, inputCaptureTimeMs, fakeTs) &&
                !encodedLayers.empty()) {
                auto dequeueEnd = std::chrono::steady_clock::now();
                int64_t dequeueUs = std::chrono::duration_cast<std::chrono::microseconds>(dequeueEnd - dequeueStart).count();
                if (dequeueUs > 20000) {  // >20ms
                    fprintf(stderr, "[PassthroughEncoder] SLOW dequeue: %lldms fakeTs=%lld\n",
                        (long long)(dequeueUs / 1000), (long long)fakeTs);
                }
                if (debugStats_) {
                    debugStats_->encodeCallsWithFrame++;
                }
                for (size_t layerIdx = 0; layerIdx < encodedLayers.size(); ++layerIdx) {
                    auto& encodedLayer = encodedLayers[layerIdx];
                    auto& encodedImage = encodedLayer.image;
                    if (encodedImage.qp_ < 0) encodedImage.qp_ = kPassthroughUnavailableH264Qp;
                    const bool temporalScalabilityEnabled =
                        encodedLayer.scalabilityMode.has_value() &&
                        encodedLayer.scalabilityMode.value() != webrtc::ScalabilityMode::kL1T1 &&
                        encodedLayer.temporalIndex != webrtc::kNoTemporalIdx;
                    encodedImage.SetSimulcastIndex(encodedLayer.simulcastIndex);
                    encodedImage.SetTemporalIndex(
                        temporalScalabilityEnabled
                            ? std::optional<int>(static_cast<int>(encodedLayer.temporalIndex))
                            : std::nullopt);

                    webrtc::CodecSpecificInfo codecInfo;
                    codecInfo.codecType = webrtc::kVideoCodecH264;
                    codecInfo.codecSpecific.H264.packetization_mode =
                        webrtc::H264PacketizationMode::NonInterleaved;
                    codecInfo.codecSpecific.H264.temporal_idx = temporalScalabilityEnabled
                        ? encodedLayer.temporalIndex
                        : webrtc::kNoTemporalIdx;
                    codecInfo.codecSpecific.H264.base_layer_sync = encodedLayer.baseLayerSync;
                    codecInfo.codecSpecific.H264.idr_frame =
                        (encodedImage._frameType == webrtc::VideoFrameType::kVideoFrameKey);
                    codecInfo.scalability_mode = temporalScalabilityEnabled
                        ? encodedLayer.scalabilityMode
                        : std::nullopt;

                    const int simulcastIndex = encodedLayer.simulcastIndex;
                    if (simulcastIndex >= 0 &&
                        simulcastIndex < static_cast<int>(webrtc::kMaxSpatialLayers) &&
                        dependencyControllers_[simulcastIndex] &&
                        dependencyTemplateStructures_[simulcastIndex] &&
                        temporalScalabilityEnabled) {
                        const bool isKeyframe =
                            (encodedImage._frameType == webrtc::VideoFrameType::kVideoFrameKey);

                        if (!dependencyStructurePending_[simulcastIndex] || isKeyframe) {
                            const bool restart = dependencyStructurePending_[simulcastIndex] || isKeyframe;
                            auto frameConfigs = dependencyControllers_[simulcastIndex]->NextFrameConfig(restart);

                            if (frameConfigs.size() != 1u) {
                                fprintf(
                                    stderr,
                                    "[PassthroughEncoder] DD controller produced unexpected config count=%zu for stream=%d\n",
                                    frameConfigs.size(),
                                    simulcastIndex);
                                dependencyControllers_[simulcastIndex]->OnRatesUpdated(
                                    BuildSingleStreamLayerAllocation(temporalLayerCounts_[simulcastIndex]));
                                dependencyStructurePending_[simulcastIndex] = true;
                            } else if (
                                frameConfigs[0].TemporalId() !=
                                static_cast<int>(encodedLayer.temporalIndex)) {
                                dependencyDescriptorMismatchCounts_[simulcastIndex]++;
                                if (
                                    dependencyDescriptorMismatchCounts_[simulcastIndex] <= 5 ||
                                    dependencyDescriptorMismatchCounts_[simulcastIndex] % 60 == 0) {
                                    fprintf(
                                        stderr,
                                        "[PassthroughEncoder] DD temporal mismatch stream=%d expected=%d actual=%u key=%d mismatches=%llu\n",
                                        simulcastIndex,
                                        frameConfigs[0].TemporalId(),
                                        static_cast<unsigned>(encodedLayer.temporalIndex),
                                        isKeyframe ? 1 : 0,
                                        static_cast<unsigned long long>(
                                            dependencyDescriptorMismatchCounts_[simulcastIndex]));
                                }

                                dependencyControllers_[simulcastIndex] =
                                    webrtc::CreateScalabilityStructure(
                                        GetDependencyDescriptorMode(
                                            temporalLayerCounts_[simulcastIndex]).value());
                                if (dependencyControllers_[simulcastIndex]) {
                                    dependencyControllers_[simulcastIndex]->OnRatesUpdated(
                                        BuildSingleStreamLayerAllocation(
                                            temporalLayerCounts_[simulcastIndex]));
                                    dependencyTemplateStructures_[simulcastIndex] =
                                        std::make_unique<webrtc::FrameDependencyStructure>(
                                            dependencyControllers_[simulcastIndex]->DependencyStructure());
                                } else {
                                    dependencyTemplateStructures_[simulcastIndex].reset();
                                }
                                dependencyStructurePending_[simulcastIndex] = true;
                            } else {
                                codecInfo.generic_frame_info =
                                    dependencyControllers_[simulcastIndex]->OnEncodeDone(frameConfigs[0]);

                                if (dependencyStructurePending_[simulcastIndex] || isKeyframe) {
                                    codecInfo.template_structure =
                                        *dependencyTemplateStructures_[simulcastIndex];
                                    dependencyStructurePending_[simulcastIndex] = false;
                                }
                            }
                        }
                    }

                    if (shouldLog) {
                        fprintf(stderr, "[PassthroughEncoder] Encode #%llu: Delivering layer=%zu simulcast=%d size=%zu, type=%d, "
                            "ts=%u, idr=%d, w=%u, h=%u, codecWidth=%u, codecHeight=%u\n",
                            (unsigned long long)encodeCounter,
                            layerIdx,
                            encodedLayer.simulcastIndex,
                            encodedImage.size(),
                            static_cast<int>(encodedImage._frameType),
                            encodedImage.RtpTimestamp(),
                            codecInfo.codecSpecific.H264.idr_frame,
                            encodedImage._encodedWidth,
                            encodedImage._encodedHeight,
                            width_,
                            height_);
                    }

                    auto preOnEncoded = std::chrono::steady_clock::now();
                    auto invokeCallback = [&]() {
                        if (
                            !encodedLayer.delivery.has_value() ||
                            encodedLayer.delivery->Path() != DeliveryPath::LegacyQueued ||
                            encodedLayer.delivery->EncodingIndex() !=
                                static_cast<size_t>(encodedLayer.simulcastIndex)
                        ) {
                            if (encodedLayer.delivery.has_value()) encodedLayer.delivery->RejectOwnership();
                            throw std::logic_error("Passthrough callback delivery ownership is invalid");
                        }
                        auto token = encodedLayer.delivery->BeginCallback(
                            static_cast<uint64_t>(encodedImage.size()),
                            encodedLayer.parameterSetBytesAdded);
                        RidDeliveryCallbackScope scope(token);
                        webrtc::EncodedImageCallback::Result callbackResult(webrtc::EncodedImageCallback::Result::Error::ERROR_SEND_FAILED);
                        try {
                            callbackResult = encodedCallback_->OnEncodedImage(encodedImage, &codecInfo);
                        } catch (...) {
                            const auto cause = std::current_exception();
                            RunOwnedBoundary(settlementFailure_, "passthrough-callback-failure-settlement", [&] {
                                ridDeliveryEvidence_.EndCallback(std::move(token), false);
                            }, OwnedBoundaryCompletion{});
                            std::rethrow_exception(cause);
                        }
                        ridDeliveryEvidence_.EndCallback(
                            std::move(token),
                            callbackResult.error == webrtc::EncodedImageCallback::Result::Error::OK);
                        return callbackResult;
                    };
                    auto result = invokeCallback();
                    auto postOnEncoded = std::chrono::steady_clock::now();
                    int64_t onEncUs = std::chrono::duration_cast<std::chrono::microseconds>(postOnEncoded - preOnEncoded).count();
                    if (onEncUs > 20000) {  // >20ms
                        fprintf(stderr, "[PassthroughEncoder] SLOW post-encode callback: %lldms ts=%lld isKey=%d size=%zu layer=%zu simulcast=%d"
        #ifdef _WIN32
                            " tid=%u"
        #endif
                            "\n",
                            (long long)(onEncUs / 1000),
                            (long long)fakeTs,
                            codecInfo.codecSpecific.H264.idr_frame ? 1 : 0,
                            encodedImage.size(),
                            layerIdx,
                            encodedLayer.simulcastIndex
        #ifdef _WIN32
                            , GetCurrentThreadId()
        #endif
                        );
                        if (debugStats_) debugStats_->onEncodedImageSlowCount++;
                    }

                    if (debugStats_) {
                        int64_t cur = debugStats_->maxOnEncodedImageDurationUs.load();
                        while (onEncUs > cur &&
                               !debugStats_->maxOnEncodedImageDurationUs.compare_exchange_weak(cur, onEncUs)) {}
                    }

                    const bool primaryLayer = IsChannelReadyLayer(encodedLayer);
                    if (result.error == webrtc::EncodedImageCallback::Result::Error::OK) {
                        if (debugStats_) {
                            debugStats_->onEncodedImageOk++;
                        }
                        if (primaryLayer && !channelReady_.load()) {
                            channelReady_.store(true);
                            fprintf(stderr, "[PassthroughEncoder] Channel ready! First successful frame after dropping %llu frames\n",
                                (unsigned long long)droppedWhileNotReady_.load());
                            if (channelReadyCallback_) {
                                channelReadyCallback_(encodedImage.RtpTimestamp(), frame.timestamp_us());
                            }

                            if (encodedImage._frameType != webrtc::VideoFrameType::kVideoFrameKey) {
                                fprintf(stderr, "[PassthroughEncoder] Requesting keyframe for proper decoder initialization\n");
                                if (requestIdr_) {
                                    requestIdr_();
                                }
                            }
                        }
                        if (shouldLog) {
                            fprintf(stderr, "[PassthroughEncoder] Encode #%llu: OnEncodedImage OK layer=%zu drop_next=%d\n",
                                (unsigned long long)encodeCounter,
                                layerIdx,
                                result.drop_next_frame);
                        }
                    } else if (result.error == webrtc::EncodedImageCallback::Result::Error::ERROR_SEND_FAILED) {
                        if (debugStats_) {
                            debugStats_->onEncodedImageSendFailed++;
                        }
                        if (!channelReady_.load()) {
                            if (primaryLayer) {
                                droppedWhileNotReady_++;
                                if (droppedWhileNotReady_ % 30 == 1) {
                                    fprintf(stderr, "[PassthroughEncoder] Waiting for RTP channel ready... dropped %llu frames (normal during startup)\n",
                                        (unsigned long long)droppedWhileNotReady_.load());
                                }
                            }
                        } else {
                            fprintf(stderr, "[PassthroughEncoder] WARNING: OnEncodedImage failed after channel was ready, error=%d layer=%zu simulcast=%d\n",
                                static_cast<int>(result.error),
                                layerIdx,
                                encodedLayer.simulcastIndex);
                        }
                    } else {
                        if (debugStats_) {
                            debugStats_->onEncodedImageOtherError++;
                        }
                        fprintf(stderr, "[PassthroughEncoder] ERROR: OnEncodedImage failed with error=%d layer=%zu simulcast=%d\n",
                            static_cast<int>(result.error),
                            layerIdx,
                            encodedLayer.simulcastIndex);
                    }
                }
            } else {
                if (debugStats_) {
                    debugStats_->encodeCallsWithoutFrame++;
                }
                if (shouldLog) {
                    fprintf(stderr, "[PassthroughEncoder] Encode #%llu: No frame to deliver (queue empty?)\n",
                        (unsigned long long)encodeCounter);
                }
            }

            return WEBRTC_VIDEO_CODEC_OK;
        }();
    }, [&](bool completed) noexcept {
        if (completed) return;
        for (auto& layer : encodedLayers) {
            RunOwnedBoundary(settlementFailure_, "passthrough-preparation-settlement", [&] {
                if (layer.delivery && layer.delivery->HasPreparationOwnership()) {
                    layer.delivery->RecordLegacyQueuedDisposition(LegacyQueuedDisposition::PrepareFailed);
                }
            }, OwnedBoundaryCompletion{});
        }
    });
    return result;
}

void PassthroughEncoder::SetRates(const webrtc::VideoEncoder::RateControlParameters& parameters) {
    RunOwnedBoundary(callbackFailure_, "passthrough-rate-control", [&] {
        if (callbackFailure_.Code() != 0) return;

        // Get the total bitrate from the allocation
        uint32_t newBitrate = parameters.bitrate.get_sum_bps();
        targetBitrateBps_.store(static_cast<int64_t>(newBitrate));
        targetFramerateFps_.store(parameters.framerate_fps);

        // Log bitrate changes
        uint32_t prevBitrate = lastLoggedBitrate_.load(std::memory_order_relaxed);
        if (newBitrate != prevBitrate) {
            fprintf(stderr, "[PassthroughEncoder] SetRates: bitrate=%u bps (%.2f Mbps), fps=%.1f\n",
                newBitrate, newBitrate / 1000000.0, parameters.framerate_fps);
            lastLoggedBitrate_.store(newBitrate, std::memory_order_relaxed);
        }

        // Log fps changes separately (important for diagnosing framerate ramp-up)
        double prevFps = lastLoggedFps_.load(std::memory_order_relaxed);
        if (std::abs(parameters.framerate_fps - prevFps) > 0.5) {
            fprintf(stderr, "[PassthroughEncoder] SetRates: fps=%.1f bitrate=%.2f Mbps\n",
                parameters.framerate_fps, newBitrate / 1000000.0);
            lastLoggedFps_.store(parameters.framerate_fps, std::memory_order_relaxed);
        }

        if (bitrateChangeCallback_) {
            RateControlUpdate update;
            update.targetFps = parameters.framerate_fps;
            update.bandwidthAllocationFinite = parameters.bandwidth_allocation.IsFinite();
            update.bandwidthAllocationBps = update.bandwidthAllocationFinite
                ? parameters.bandwidth_allocation.bps()
                : 0;
            auto captureAllocation = [](
                const webrtc::VideoBitrateAllocation& source,
                RateControlAllocation& destination) {
                destination.aggregateBps = source.get_sum_bps();
                destination.isBwLimited = source.is_bw_limited();
                for (size_t spatial = 0; spatial < kRateControlSpatialLayerCount; ++spatial) {
                    destination.spatialBps[spatial] = source.GetSpatialLayerSum(spatial);
                    for (size_t temporal = 0; temporal < kRateControlTemporalLayerCount; ++temporal) {
                        const bool hasBitrate = source.HasBitrate(spatial, temporal);
                        destination.spatialTemporalHasBitrate[spatial][temporal] = hasBitrate;
                        destination.spatialTemporalBps[spatial][temporal] = hasBitrate
                            ? source.GetBitrate(spatial, temporal)
                            : 0;
                    }
                }
            };
            captureAllocation(parameters.target_bitrate, update.rawTarget);
            captureAllocation(parameters.bitrate, update.adjustedTarget);
            bitrateChangeCallback_(update);
        }
    }, OwnedBoundaryCompletion{});
}

webrtc::VideoEncoder::EncoderInfo PassthroughEncoder::GetEncoderInfo() const {
    return RunOwnedBoundary(callbackFailure_, "passthrough-encoder-GetEncoderInfo", [&]() -> webrtc::VideoEncoder::EncoderInfo {
        if (callbackFailure_.Code() != 0) return {};
        webrtc::VideoEncoder::EncoderInfo info;
        info.is_hardware_accelerated = true;
        // WebRTC controls frame dropping for the external encoder.
        info.has_trusted_rate_controller = false;
        info.supports_native_handle = false;
        info.implementation_name = "PassthroughEncoder";
        info.scaling_settings = webrtc::VideoEncoder::ScalingSettings::kOff;
        info.supports_simulcast = true;
        info.requested_resolution_alignment = 1;

        const uint32_t simulcastStreamCount = std::max<uint32_t>(1, simulcastStreamCount_.load());
        for (uint32_t i = 0; i < simulcastStreamCount && i < webrtc::kMaxSpatialLayers; ++i) {
            info.fps_allocation[i].clear();
            const uint8_t temporalLayerCount = std::max<uint8_t>(1, temporalLayerCounts_[i]);
            switch (temporalLayerCount) {
            case 3:
                info.fps_allocation[i].push_back(EncoderInfo::kMaxFramerateFraction / 4);
                info.fps_allocation[i].push_back(EncoderInfo::kMaxFramerateFraction / 2);
                info.fps_allocation[i].push_back(EncoderInfo::kMaxFramerateFraction);
                break;
            case 2:
                info.fps_allocation[i].push_back(EncoderInfo::kMaxFramerateFraction / 2);
                info.fps_allocation[i].push_back(EncoderInfo::kMaxFramerateFraction);
                break;
            default:
                info.fps_allocation[i].push_back(EncoderInfo::kMaxFramerateFraction);
                break;
            }
        }

        return info;
    }, OwnedBoundaryCompletion{}, []() noexcept -> webrtc::VideoEncoder::EncoderInfo { return {}; });
}

} // namespace nativesender

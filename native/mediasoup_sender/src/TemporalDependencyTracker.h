#pragma once

#include <algorithm>
#include <memory>
#include <optional>
#include <string>

#include <api/video/video_bitrate_allocation.h>
#include <api/video_codecs/scalability_mode.h>
#include <modules/video_coding/include/video_codec_interface.h>
#include <modules/video_coding/svc/create_scalability_structure.h>

namespace nativesender {

class TemporalDependencyTracker {
public:
    void Reset()
    {
        controller_.reset();
        templateStructure_.reset();
        restartPending_ = true;
    }

    void SetScalabilityMode(std::optional<webrtc::ScalabilityMode> scalabilityMode)
    {
        if (scalabilityMode_ == scalabilityMode) {
            return;
        }

        scalabilityMode_ = scalabilityMode;
        Reset();
    }

    void SetEnabledTemporalLayerCount(uint8_t temporalLayerCount)
    {
        const uint8_t normalized = std::clamp<uint8_t>(temporalLayerCount, 1, webrtc::kMaxTemporalStreams);
        if (enabledTemporalLayerCount_ == normalized) {
            return;
        }
        enabledTemporalLayerCount_ = normalized;
        Reset();
    }

    std::string DescribeExpectedTemporalIds() const
    {
        if (!scalabilityMode_.has_value()) {
            return "none";
        }

        const auto config = webrtc::ScalabilityStructureConfig(scalabilityMode_.value());
        const int configuredTemporalLayerCount = config.has_value()
            ? std::max(1, config->num_temporal_layers)
            : 1;
        const int temporalLayerCount = std::min<int>(
            configuredTemporalLayerCount,
            enabledTemporalLayerCount_);
        std::string ids;
        for (int tid = 0; tid < temporalLayerCount; ++tid) {
            if (!ids.empty()) {
                ids += ",";
            }
            ids += std::to_string(tid);
        }
        return ids.empty() ? "none" : ids;
    }

    bool PopulateCodecSpecificInfo(
        bool isKeyFrame,
        std::optional<uint8_t> temporalIndex,
        webrtc::CodecSpecificInfo& codecInfo,
        std::string* error = nullptr)
    {
        if (!scalabilityMode_.has_value() || scalabilityMode_.value() == webrtc::ScalabilityMode::kL1T1) {
            return false;
        }

        const int actualTemporalId = std::clamp<int>(
            temporalIndex.has_value() ? temporalIndex.value() : 0,
            0,
            static_cast<int>(webrtc::kMaxTemporalStreams) - 1);

        if (!EnsureController(error)) {
            return false;
        }

        const bool restart = isKeyFrame || restartPending_;
        auto configs = controller_->NextFrameConfig(restart);
        if (configs.empty()) {
            if (error) {
                *error = "scalability controller returned no frame configs";
            }
            restartPending_ = true;
            return false;
        }

        auto matchingConfig = std::find_if(
            configs.begin(),
            configs.end(),
            [actualTemporalId](const webrtc::ScalableVideoController::LayerFrameConfig& config) {
                return config.SpatialId() == 0 && config.TemporalId() == actualTemporalId;
            });
        if (matchingConfig == configs.end()) {
            if (error) {
                *error = "temporal id mismatch between encoded frame and scalability controller";
            }
            restartPending_ = true;
            return false;
        }

        codecInfo.generic_frame_info = controller_->OnEncodeDone(*matchingConfig);
        if (isKeyFrame && templateStructure_.has_value()) {
            codecInfo.template_structure = templateStructure_.value();
        }

        restartPending_ = false;
        return true;
    }

private:
    bool EnsureController(std::string* error)
    {
        if (controller_) {
            return true;
        }

        if (!scalabilityMode_.has_value()) {
            if (error) {
                *error = "missing scalability mode";
            }
            return false;
        }

        controller_ = webrtc::CreateScalabilityStructure(scalabilityMode_.value());
        if (!controller_) {
            if (error) {
                *error = "CreateScalabilityStructure returned null";
            }
            return false;
        }

        templateStructure_ = controller_->DependencyStructure();

        webrtc::VideoBitrateAllocation enabledLayers;
        const auto config = webrtc::ScalabilityStructureConfig(scalabilityMode_.value());
        const int configuredTemporalLayerCount = config.has_value()
            ? std::max(1, config->num_temporal_layers)
            : 1;
        const int temporalLayerCount = std::min<int>(
            configuredTemporalLayerCount,
            enabledTemporalLayerCount_);
        for (int tid = 0; tid < temporalLayerCount; ++tid) {
            enabledLayers.SetBitrate(0, static_cast<size_t>(tid), 1);
        }
        controller_->OnRatesUpdated(enabledLayers);
        restartPending_ = true;
        return true;
    }

    std::optional<webrtc::ScalabilityMode> scalabilityMode_;
    uint8_t enabledTemporalLayerCount_ = webrtc::kMaxTemporalStreams;
    std::unique_ptr<webrtc::ScalableVideoController> controller_;
    std::optional<webrtc::FrameDependencyStructure> templateStructure_;
    bool restartPending_ = true;
};

} // namespace nativesender

#include "../../shared_abi/OwnedBoundary.h"
#include "VideoDeliveryPipelineOwner.h"
#include "MediaFrameEncryptor.h"
#include "SenderJsonUtil.h"
#include "SenderTimeUtil.h"
#include "TransportListener.h"
#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdlib>
#include <iterator>
#include <numeric>
#include <sstream>
#include <chrono>
#include <limits>
#include <stdexcept>
#include <string>
#include <thread>
#include <unordered_set>
#include <api/make_ref_counted.h>

#include <api/rtp_parameters.h>
#include <api/video/video_codec_constants.h>
#include <api/units/time_delta.h>
#include <modules/video_coding/include/video_codec_interface.h>
#include <modules/video_coding/codecs/h264/include/h264_globals.h>

namespace nativesender {

namespace {
struct MediaKeyDiagnosticSlot {
    std::atomic<bool> active{false};
    std::atomic<uint64_t> sequence{0};
    std::atomic<uint64_t> parent{0};
    std::atomic<uint64_t> thread{0};
    std::atomic<int64_t> epoch{-1};
    std::atomic<int64_t> branch{-1};
    std::atomic<int64_t> startedUs{0};
    std::atomic<int64_t> acquiredUs{0};
    std::atomic<int64_t> releasedUs{0};
    std::atomic<int64_t> endedUs{0};
    std::atomic<const char*> operation{nullptr};
    std::atomic<const char*> outcome{nullptr};
};
static_assert(std::atomic<uint64_t>::is_always_lock_free && std::atomic<int64_t>::is_always_lock_free &&
    std::atomic<bool>::is_always_lock_free && std::atomic<const char*>::is_always_lock_free);
std::array<MediaKeyDiagnosticSlot, 4096> mediaKeyDiagnosticSlots;
std::atomic<uint64_t> mediaKeyDiagnosticSequence{0};
std::atomic<uint64_t> mediaKeyDiagnosticDropped{0};
thread_local uint64_t mediaKeyDiagnosticParent{0};
int64_t MediaKeyDiagnosticTimeUs() noexcept
{
    return std::chrono::duration_cast<std::chrono::microseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count();
}
}

MediaKeyDiagnosticOperation::MediaKeyDiagnosticOperation(const char* operation, int64_t epoch, int64_t branch) noexcept
    : parent_(mediaKeyDiagnosticParent), exceptions_(std::uncaught_exceptions())
{
    sequence_ = mediaKeyDiagnosticSequence.fetch_add(1) + 1;
    slot_ = sequence_ % mediaKeyDiagnosticSlots.size();
    auto& slot = mediaKeyDiagnosticSlots[slot_];
    bool inactive = false;
    if (!slot.active.compare_exchange_strong(inactive, true)) {
        mediaKeyDiagnosticDropped.fetch_add(1);
        sequence_ = 0;
        return;
    }
    slot.sequence.store(0);
    slot.endedUs.store(0);
    slot.acquiredUs.store(0);
    slot.releasedUs.store(0);
    slot.parent.store(parent_);
    slot.operation.store(operation);
    slot.outcome.store("pending");
    slot.epoch.store(epoch);
    slot.branch.store(branch);
    slot.thread.store(SenderStallDiagnostics::CurrentThreadIdValue());
    slot.startedUs.store(MediaKeyDiagnosticTimeUs());
    slot.sequence.store(sequence_);
    mediaKeyDiagnosticParent = sequence_;
}

MediaKeyDiagnosticOperation::~MediaKeyDiagnosticOperation()
{
    if (!sequence_) return;
    auto& slot = mediaKeyDiagnosticSlots[slot_];
    if (slot.acquiredUs.load() && !slot.releasedUs.load()) Released();
    if (std::uncaught_exceptions() > exceptions_) Complete("exception");
    else if (!slot.endedUs.load()) Complete(slot.acquiredUs.load() ? "released" : "returned");
    mediaKeyDiagnosticParent = parent_;
    slot.active.store(false);
}

void MediaKeyDiagnosticOperation::Acquired() noexcept
{
    if (sequence_) mediaKeyDiagnosticSlots[slot_].acquiredUs.store(MediaKeyDiagnosticTimeUs());
}

void MediaKeyDiagnosticOperation::Released() noexcept
{
    if (sequence_) mediaKeyDiagnosticSlots[slot_].releasedUs.store(MediaKeyDiagnosticTimeUs());
}

void MediaKeyDiagnosticOperation::Complete(const char* outcome) noexcept
{
    if (!sequence_) return;
    auto& slot = mediaKeyDiagnosticSlots[slot_];
    slot.outcome.store(outcome);
    slot.endedUs.store(MediaKeyDiagnosticTimeUs());
}

json MediaKeyDiagnosticSnapshot(size_t recentLimit)
{
    json records = json::array();
    const auto latest = mediaKeyDiagnosticSequence.load();
    const auto first = latest > recentLimit ? latest - recentLimit : 0;
    uint64_t pendingCount = 0;
    for (const auto& slot : mediaKeyDiagnosticSlots) {
        const auto sequence = slot.sequence.load();
        if (!sequence) continue;
        const auto endedUs = slot.endedUs.load();
        if (endedUs != 0 && sequence <= first) continue;
        const auto operation = slot.operation.load();
        const auto outcome = slot.outcome.load();
        json record = {{"operationId", sequence}, {"parentOperationId", slot.parent.load()},
            {"operation", operation}, {"epoch", slot.epoch.load()}, {"branch", slot.branch.load()},
            {"thread", slot.thread.load()}, {"startedUs", slot.startedUs.load()},
            {"acquiredUs", slot.acquiredUs.load()}, {"releasedUs", slot.releasedUs.load()},
            {"endedUs", endedUs}, {"pending", endedUs == 0}, {"outcome", endedUs == 0 ? "pending" : outcome}};
        if (sequence != slot.sequence.load()) continue;
        if (endedUs == 0) ++pendingCount;
        records.push_back(std::move(record));
    }
    std::sort(records.begin(), records.end(), [](const json& left, const json& right) {
        return left.at("operationId").get<uint64_t>() < right.at("operationId").get<uint64_t>();
    });
    return {{"capacity", mediaKeyDiagnosticSlots.size()}, {"droppedRecords", mediaKeyDiagnosticDropped.load()},
        {"latestOperationId", latest}, {"pendingCount", pendingCount}, {"records", std::move(records)}};
}

json MediaKeyDiagnosticSnapshot()
{
    return MediaKeyDiagnosticSnapshot(mediaKeyDiagnosticSlots.size());
}

namespace {
constexpr int64_t kVideoTriggerTimeoutMs = 250;
constexpr uint32_t kVideoTriggerHardRecoveryThreshold = 2;
// Fake frames are wake-up credits for WebRTC's encoder path, not a strict
// one-to-one mapping to queued H.264 frames. Allow a small outstanding window
// so a single dropped/suppressed WebRTC input frame does not stall dequeues
// for a full timeout window.
constexpr size_t kMaxOutstandingVideoTriggers = 1;
constexpr size_t kSecondaryBranchResyncQueueSize = 45;
constexpr int64_t kSecondaryBranchResyncQueueAgeMs = 750;
constexpr uint64_t kVideoTriggerFallbackSummaryPeriod = 1200;
constexpr int64_t kVideoTriggerFallbackSummaryIntervalMs = 5000;
constexpr int64_t kVideoTriggerFallbackSuspiciousLogIntervalMs = 1000;
constexpr int64_t kVideoTriggerFallbackWarnDeltaUs = 50000;
constexpr size_t kVideoTriggerMeaningfulTimeoutQueueSize = 8;
constexpr int64_t kVideoTriggerMeaningfulTimeoutQueueAgeMs = 250;
constexpr size_t kVideoTriggerHardRecoveryQueueSize = 16;
constexpr int64_t kVideoTriggerHardRecoveryQueueAgeMs = 750;
constexpr int64_t kVideoStartupBootstrapPollMs = 100;
constexpr int64_t kVideoStartupBootstrapMinDelayMs = 750;
constexpr int64_t kVideoStartupBootstrapMaxDelayMs = 2000;
constexpr double kVideoStartupBootstrapMinTargetFps = 100.0;
constexpr uint64_t kVideoStartupBootstrapMinPostReadyRateUpdates = 1;
constexpr int64_t kVideoLatestFrameRecoveryMs = 1250;
constexpr double kDirectPushEnableTargetFps = 90.0;
constexpr int64_t kWebRtcKeyframeRequestMinIntervalMs = 100;
constexpr int64_t kDirectPushKeyframeRequestHeartbeatMs = 15;
constexpr int64_t kDirectPushRateControlWarmupMs = 4000;
constexpr double kDirectPushDisableTargetFps = 60.0;
constexpr size_t kDirectPushDisableQueueSize = 8;
constexpr int64_t kDirectPushDisableQueueAgeMs = 100;
constexpr size_t kDirectPushPrimaryRecoveryQueueSize = 16;
constexpr int64_t kDirectPushPrimaryRecoveryQueueAgeMs = 250;
constexpr int64_t kDirectPushLowTargetFpsGraceMs = 2000;
constexpr int64_t kDirectPushDisableLowTargetFpsHoldMs = 3000;
// The primary queue intentionally holds up to ~8 frames / ~100ms as a delivery
// jitter buffer (see the direct-push pacing comment), so "high age" starts
// beyond that design point, aligned with kDirectPushPrimaryRecoveryQueueAgeMs.
constexpr int64_t kHighQueueAgeWarnMs = 250;
constexpr int64_t kHighQueueAgeClearMs = 125;
constexpr int64_t kVeryLargeInputGapUs = 250000;
constexpr size_t kMaxAppDataJsonBytes = 16 * 1024;

class AtomicFlagResetGuard {
public:
    explicit AtomicFlagResetGuard(std::atomic<bool>& flag)
        : flag_(flag)
    {
    }

    ~AtomicFlagResetGuard()
    {
        flag_.store(false);
    }

    AtomicFlagResetGuard(const AtomicFlagResetGuard&) = delete;
    AtomicFlagResetGuard& operator=(const AtomicFlagResetGuard&) = delete;

private:
    std::atomic<bool>& flag_;
};

uint8_t ClampTemporalLayerCount(int count)
{
    return static_cast<uint8_t>(std::clamp(count, 1, static_cast<int>(webrtc::kMaxTemporalStreams)));
}

std::optional<uint32_t> ParseJsonUint32(const json& value)
{
    if (value.is_number_unsigned()) {
        const uint64_t candidate = value.get<uint64_t>();
        if (candidate <= std::numeric_limits<uint32_t>::max()) {
            return static_cast<uint32_t>(candidate);
        }
    } else if (value.is_number_integer()) {
        const int64_t candidate = value.get<int64_t>();
        if (candidate >= 0 &&
            static_cast<uint64_t>(candidate) <= std::numeric_limits<uint32_t>::max()) {
            return static_cast<uint32_t>(candidate);
        }
    }
    return std::nullopt;
}

std::string NormalizeScalabilityModeString(const std::string& scalabilityMode)
{
    std::string normalized;
    normalized.reserve(scalabilityMode.size());
    for (const char c : scalabilityMode) {
        if (!std::isspace(static_cast<unsigned char>(c))) {
            normalized.push_back(static_cast<char>(std::toupper(static_cast<unsigned char>(c))));
        }
    }
    return normalized;
}

std::optional<webrtc::ScalabilityMode> ParseScalabilityMode(const std::string& scalabilityMode)
{
    const std::string normalized = NormalizeScalabilityModeString(scalabilityMode);
    if (normalized == "L1T1") {
        return webrtc::ScalabilityMode::kL1T1;
    }
    if (normalized == "L1T2") {
        return webrtc::ScalabilityMode::kL1T2;
    }
    if (normalized == "L1T3") {
        return webrtc::ScalabilityMode::kL1T3;
    }
    return std::nullopt;
}

std::optional<std::string> ValidateVideoEncodingConfiguration(
    const std::vector<VideoEncodingConfig>& videoEncodings)
{
    if (videoEncodings.empty()) return std::nullopt;
    if (videoEncodings.size() > static_cast<size_t>(webrtc::kMaxSimulcastStreams)) {
        return "Invalid simulcast configuration: received " +
            std::to_string(videoEncodings.size()) + " encodings but only " +
            std::to_string(webrtc::kMaxSimulcastStreams) + " are supported";
    }
    std::unordered_set<uint32_t> branchIndexes;
    std::unordered_set<std::string> rids;
    size_t primaryCount = 0;
    for (size_t index = 0; index < videoEncodings.size(); ++index) {
        const auto& encoding = videoEncodings[index];
        if (encoding.rid.empty()) {
            return "Invalid simulcast configuration: encoding " +
                std::to_string(index) + " is missing rid";
        }
        if (!branchIndexes.insert(encoding.branchIndex).second) {
            return "Invalid simulcast configuration: duplicate branchIndex " +
                std::to_string(encoding.branchIndex);
        }
        if (!rids.insert(encoding.rid).second) {
            return "Invalid simulcast configuration: duplicate rid " + encoding.rid;
        }
        if (encoding.branchIndex == 0) primaryCount += 1;
        const std::string scalabilityMode = encoding.scalabilityMode.empty()
            ? "L1T1"
            : encoding.scalabilityMode;
        if (!ParseScalabilityMode(scalabilityMode).has_value()) {
            return "Invalid simulcast configuration: unsupported scalabilityMode " +
                scalabilityMode + " for encoding " + std::to_string(index);
        }
    }
    return primaryCount == 1
        ? std::nullopt
        : std::optional<std::string>{
            "Invalid simulcast configuration: expected exactly one primary encoding with branchIndex 0"};
}

std::string DescribeVideoProduceFailure(std::exception_ptr failure)
{
    try {
        std::rethrow_exception(failure);
    } catch (const std::exception& error) {
        return error.what();
    } catch (const std::string& error) {
        return error;
    } catch (const char* error) {
        return error ? std::string{error} : std::string{"null char* exception"};
    } catch (...) {
        return "non-std exception";
    }
}

std::string DescribeDirectPushScalabilityMode(std::optional<webrtc::ScalabilityMode> scalabilityMode)
{
    if (!scalabilityMode.has_value()) {
        return "none";
    }
    switch (scalabilityMode.value()) {
        case webrtc::ScalabilityMode::kL1T1:
            return "L1T1";
        case webrtc::ScalabilityMode::kL1T2:
            return "L1T2";
        case webrtc::ScalabilityMode::kL1T3:
            return "L1T3";
        default:
            return "unsupported";
    }
}

uint8_t GetTemporalLayerCountForScalabilityMode(const std::string& scalabilityMode)
{
    const std::string normalized = NormalizeScalabilityModeString(scalabilityMode);
    const size_t tPos = normalized.find('T');
    if (tPos == std::string::npos || (tPos + 1) >= normalized.size()) {
        return 1;
    }

    try {
        return ClampTemporalLayerCount(std::stoi(normalized.substr(tPos + 1)));
    } catch (...) {
        return 1;
    }
}

std::string BuildProducerRtpScalabilityMode(const std::string& encodingScalabilityMode)
{
    const uint8_t temporalLayerCount =
        GetTemporalLayerCountForScalabilityMode(encodingScalabilityMode);
    return "S1T" + std::to_string(static_cast<int>(temporalLayerCount));
}

std::string BuildProducerRtpScalabilityModeForTemporalLayerCount(uint8_t temporalLayerCount)
{
    const uint8_t clampedTemporalLayerCount = ClampTemporalLayerCount(temporalLayerCount);
    return "S1T" + std::to_string(static_cast<int>(clampedTemporalLayerCount));
}

json CanonicalizeProducerVideoRtpParameters(
    const json& rtpParameters,
    const std::vector<VideoEncodingConfig>& configuredEncodings)
{
    if (!rtpParameters.is_object()) {
        throw std::runtime_error("Video RTP parameters must be an object");
    }
    if (configuredEncodings.empty()) {
        throw std::runtime_error("Video RTP parameters cannot be canonicalized without configured encodings");
    }
    if (!rtpParameters.contains("encodings") || !rtpParameters["encodings"].is_array()) {
        throw std::runtime_error("Video RTP parameters are missing encodings array");
    }

    json canonical = rtpParameters;
    auto& codecs = canonical["codecs"];
    if (!codecs.is_array()) {
        throw std::runtime_error("Video RTP parameters are missing codecs array");
    }
    for (auto& codec : codecs) {
        if (!codec.is_object()) {
            throw std::runtime_error("Video RTP codec entry must be an object");
        }
        const std::string mimeType = ToLowerCopy(codec.value("mimeType", ""));
        if (mimeType != "video/h264") {
            continue;
        }
        auto& parameters = codec["parameters"];
        if (!parameters.is_object()) {
            parameters = json::object();
        }

        const auto packetizationModeIt = parameters.find("packetization-mode");
        if (packetizationModeIt != parameters.end() && packetizationModeIt->is_string()) {
            const std::string packetizationMode = packetizationModeIt->get<std::string>();
            if (packetizationMode == "0" || packetizationMode == "1") {
                parameters["packetization-mode"] = std::stoi(packetizationMode);
            }
        }

        const auto levelAsymmetryIt = parameters.find("level-asymmetry-allowed");
        if (levelAsymmetryIt != parameters.end() && levelAsymmetryIt->is_string()) {
            const std::string levelAsymmetryAllowed = levelAsymmetryIt->get<std::string>();
            if (levelAsymmetryAllowed == "0" || levelAsymmetryAllowed == "1") {
                parameters["level-asymmetry-allowed"] = std::stoi(levelAsymmetryAllowed);
            }
        }
    }

    auto& encodings = canonical["encodings"];
    if (encodings.size() != configuredEncodings.size()) {
        throw std::runtime_error(
            "Video RTP encoding count mismatch: produced=" +
            std::to_string(encodings.size()) +
            " configured=" +
            std::to_string(configuredEncodings.size()));
    }

    uint8_t maxTemporalLayerCount = 1;
    for (const auto& configuredEncoding : configuredEncodings) {
        maxTemporalLayerCount = std::max(
            maxTemporalLayerCount,
            GetTemporalLayerCountForScalabilityMode(configuredEncoding.scalabilityMode));
    }

    for (size_t index = 0; index < configuredEncodings.size(); ++index) {
        const auto& configuredEncoding = configuredEncodings[index];
        auto& producedEncoding = encodings[index];
        if (!producedEncoding.is_object()) {
            throw std::runtime_error(
                "Video RTP encoding " + std::to_string(index) + " must be an object");
        }
        const auto producedRidIt = producedEncoding.find("rid");
        const bool producedRidPresent = producedRidIt != producedEncoding.end();
        if (!producedRidPresent) {
#ifdef _WIN32
            if (configuredEncodings.size() != 1 || encodings.size() != 1) {
                throw std::runtime_error(
                    "Video RTP encoding " + std::to_string(index) + " is missing rid");
            }
#else
            throw std::runtime_error(
                "Video RTP encoding " + std::to_string(index) + " is missing rid");
#endif
        } else if (!producedRidIt->is_string()) {
            throw std::runtime_error(
                "Video RTP encoding " + std::to_string(index) + " rid must be a string");
        } else {
            const std::string producedRid = producedRidIt->get<std::string>();
            if (producedRid != configuredEncoding.rid) {
                throw std::runtime_error(
                    "Video RTP encoding rid mismatch at index " +
                    std::to_string(index) +
                    ": produced=" +
                    producedRid +
                    " configured=" +
                    configuredEncoding.rid);
            }
        }

        // mediasoup SimulcastConsumer derives temporal capacity from encoding 0
        // for the whole simulcast consumer. Keep branch encoders and DirectPush
        // trackers heterogeneous, but advertise the max temporal capacity at
        // index 0 so SFU layer selection is not clamped to T0.
        producedEncoding["scalabilityMode"] = index == 0 && configuredEncodings.size() > 1
            ? BuildProducerRtpScalabilityModeForTemporalLayerCount(maxTemporalLayerCount)
            : BuildProducerRtpScalabilityMode(configuredEncoding.scalabilityMode);
    }

    return canonical;
}

json SerializeRtpHeaderExtensions(const std::vector<webrtc::RtpExtension>& extensions)
{
    json out = json::array();
    for (const auto& ext : extensions) {
        out.push_back({
            {"uri", ext.uri},
            {"id", ext.id},
            {"encrypt", ext.encrypt}
        });
    }
    return out;
}

json SummarizeSenderRtpParameters(const webrtc::RtpParameters& params)
{
    json out;
    out["mid"] = params.mid;
    out["headerExtensions"] = SerializeRtpHeaderExtensions(params.header_extensions);
    out["encodings"] = json::array();

    for (const auto& encoding : params.encodings) {
        json encodingJson = {
            {"active", encoding.active},
            {"rid", encoding.rid},
            {"bitratePriority", encoding.bitrate_priority},
            {"adaptivePtime", encoding.adaptive_ptime},
            {"requestKeyFrame", encoding.request_key_frame}
        };
        if (encoding.max_bitrate_bps.has_value()) {
            encodingJson["maxBitrateBps"] = encoding.max_bitrate_bps.value();
        }
        if (encoding.min_bitrate_bps.has_value()) {
            encodingJson["minBitrateBps"] = encoding.min_bitrate_bps.value();
        }
        if (encoding.max_framerate.has_value()) {
            encodingJson["maxFramerate"] = encoding.max_framerate.value();
        }
        if (encoding.num_temporal_layers.has_value()) {
            encodingJson["numTemporalLayers"] = encoding.num_temporal_layers.value();
        }
        if (encoding.scalability_mode.has_value()) {
            encodingJson["scalabilityMode"] = encoding.scalability_mode.value();
        }
        if (encoding.scale_resolution_down_by.has_value()) {
            encodingJson["scaleResolutionDownBy"] = encoding.scale_resolution_down_by.value();
        }
        if (encoding.scale_resolution_down_to.has_value()) {
            encodingJson["scaleResolutionDownTo"] = {
                {"width", encoding.scale_resolution_down_to->width},
                {"height", encoding.scale_resolution_down_to->height}
            };
        }
        out["encodings"].push_back(std::move(encodingJson));
    }

    return out;
}

json SummarizeProducerRtpParameters(const json& params)
{
    json out;
    if (params.contains("mid")) {
        out["mid"] = params["mid"];
    }
    if (params.contains("headerExtensions")) {
        out["headerExtensions"] = params["headerExtensions"];
    }
    if (params.contains("encodings")) {
        out["encodings"] = params["encodings"];
    }
    if (params.contains("rtcp")) {
        out["rtcp"] = params["rtcp"];
    }
    return out;
}

const json* FindRtcStatsEntryByType(
    const json& statsArray,
    const char* type)
{
    if (!statsArray.is_array()) {
        return nullptr;
    }

    for (const auto& entry : statsArray) {
        if (!entry.is_object()) {
            continue;
        }
        if (entry.value("type", "") == type) {
            return &entry;
        }
    }

    return nullptr;
}

const json* FindVideoOutboundRtpStats(const json& statsArray)
{
    if (!statsArray.is_array()) {
        return nullptr;
    }

    for (const auto& entry : statsArray) {
        if (!entry.is_object()) {
            continue;
        }
        if (entry.value("type", "") == "outbound-rtp" &&
            entry.value("kind", "") == "video") {
            return &entry;
        }
    }

    return nullptr;
}

const json* FindRemoteInboundVideoStats(
    const json& statsArray,
    const std::string& preferredId)
{
    if (!statsArray.is_array()) {
        return nullptr;
    }

    if (!preferredId.empty()) {
        for (const auto& entry : statsArray) {
            if (!entry.is_object()) {
                continue;
            }
            if (entry.value("id", "") == preferredId) {
                return &entry;
            }
        }
    }

    for (const auto& entry : statsArray) {
        if (!entry.is_object()) {
            continue;
        }
        if (entry.value("type", "") == "remote-inbound-rtp" &&
            entry.value("kind", "") == "video") {
            return &entry;
        }
    }

    return nullptr;
}

const json* FindSelectedCandidatePairStats(const json& statsArray)
{
    if (!statsArray.is_array()) {
        return nullptr;
    }

    std::string selectedCandidatePairId;
    if (const json* transportStats = FindRtcStatsEntryByType(statsArray, "transport")) {
        selectedCandidatePairId = transportStats->value("selectedCandidatePairId", "");
    }

    if (!selectedCandidatePairId.empty()) {
        for (const auto& entry : statsArray) {
            if (!entry.is_object()) {
                continue;
            }
            if (entry.value("id", "") == selectedCandidatePairId) {
                return &entry;
            }
        }
    }

    for (const auto& entry : statsArray) {
        if (!entry.is_object()) {
            continue;
        }
        if (entry.value("type", "") != "candidate-pair") {
            continue;
        }
        if (entry.value("selected", false) || entry.value("nominated", false)) {
            return &entry;
        }
    }

    return nullptr;
}

struct H264AccessUnitSummary {
    size_t nalCount{0};
    std::vector<uint8_t> nalTypes;
    bool hasSps{false};
    bool hasPps{false};
    bool hasIdr{false};
    bool hasNonIdr{false};
    bool hasPrefix{false};
    bool hasSliceExtension{false};
};

H264AccessUnitSummary AnalyzeH264AccessUnit(const uint8_t* data, size_t size)
{
    H264AccessUnitSummary summary;
    MfAdapter parser;
    const auto nalus = parser.FindNalUnits(data, size);
    summary.nalTypes.reserve(std::min<size_t>(nalus.size(), 12));
    for (const auto& nalu : nalus) {
        const uint8_t nalType = static_cast<uint8_t>(nalu.type);
        summary.nalCount++;
        if (summary.nalTypes.size() < 12) {
            summary.nalTypes.push_back(nalType);
        }
        summary.hasSps = summary.hasSps || nalType == 7;
        summary.hasPps = summary.hasPps || nalType == 8;
        summary.hasIdr = summary.hasIdr || nalType == 5;
        summary.hasNonIdr = summary.hasNonIdr || nalType == 1;
        summary.hasPrefix = summary.hasPrefix || nalType == 14;
        summary.hasSliceExtension = summary.hasSliceExtension || nalType == 20;
    }
    return summary;
}

std::string FormatH264NalTypes(const H264AccessUnitSummary& summary)
{
    std::ostringstream oss;
    for (size_t i = 0; i < summary.nalTypes.size(); ++i) {
        if (i > 0) {
            oss << ",";
        }
        oss << static_cast<int>(summary.nalTypes[i]);
    }
    return oss.str();
}

std::string DescribeH264AccessUnitSummary(const H264AccessUnitSummary& summary)
{
    std::ostringstream oss;
    oss << "nalTypes=" << FormatH264NalTypes(summary)
        << " nalCount=" << summary.nalCount
        << " hasSps=" << (summary.hasSps ? "1" : "0")
        << " hasPps=" << (summary.hasPps ? "1" : "0")
        << " hasPrefix=" << (summary.hasPrefix ? "1" : "0")
        << " hasSliceExtension=" << (summary.hasSliceExtension ? "1" : "0")
        << " hasNonIdr=" << (summary.hasNonIdr ? "1" : "0");
    return oss.str();
}

std::string FormatTemporalAllowanceTransitionLog(
    const TemporalAllowanceTransition& transition,
    const std::string& rid)
{
    return "[DirectPush] Temporal layer allowance transition: sequence=" +
        std::to_string(transition.sequence) +
        " encodingIndex=" + std::to_string(transition.encodingIndex) +
        " rid=" + rid +
        " previousAllowedTemporalLayerCount=" +
            std::to_string(transition.previousAllowedTemporalLayerCount) +
        " newAllowedTemporalLayerCount=" +
            std::to_string(transition.newAllowedTemporalLayerCount) +
        " configuredTemporalLayerCount=" +
            std::to_string(transition.configuredTemporalLayerCount) +
        " warmupActive=" + std::to_string(transition.warmupActive ? 1 : 0) +
        " latestRawAllocationSequence=" +
            std::to_string(transition.rawAllocationSequence) +
        " latestAdjustedAllocationSequence=" +
            std::to_string(transition.adjustedAllocationSequence);
}

/**
 * Zero-copy EncodedImageBufferInterface over a capture-addon-owned buffer.
 * Holds the NativeVideoBuffer until libwebrtc drops its last reference (RTP
 * packetization done), at which point the RAII destructor fires the capture
 * side's release callback.
 */
class ExternalEncodedImageBuffer : public webrtc::EncodedImageBufferInterface {
public:
    explicit ExternalEncodedImageBuffer(NativeVideoBuffer buffer)
        : buffer_(std::move(buffer)) {}

    const uint8_t* data() const override {
        return RunOwnedBoundary(callbackFailure_, "external-encoded-image-buffer-data", [&]() -> const uint8_t* {
            if (callbackFailure_.Code() != 0) return nullptr;
            return buffer_.data();
        }, OwnedBoundaryCompletion{}, []() noexcept -> const uint8_t* { return nullptr; });
    }
    uint8_t* data() override {
        return RunOwnedBoundary(callbackFailure_, "external-encoded-image-buffer-data", [&]() -> uint8_t* {
            if (callbackFailure_.Code() != 0) return nullptr;
            return const_cast<uint8_t*>(buffer_.data());
        }, OwnedBoundaryCompletion{}, []() noexcept -> uint8_t* { return nullptr; });
    }
    size_t size() const override {
        return RunOwnedBoundary(callbackFailure_, "external-encoded-image-buffer-size", [&]() -> size_t {
            if (callbackFailure_.Code() != 0) return 0;
            return buffer_.size();
        }, OwnedBoundaryCompletion{}, []() noexcept -> size_t { return 0; });
    }

private:
    mutable RetainedOwnerFailure callbackFailure_;
    NativeVideoBuffer buffer_;
};

bool PrepareEncodedImageFromFrame(
    EncodedFrame& frame,
    MfAdapter& mfAdapter,
    webrtc::EncodedImage& out,
    uint32_t rtpTimestamp,
    int64_t captureTimeMs,
    std::atomic<uint64_t>* lastKeyframeBytes = nullptr,
    uint64_t* parameterSetBytesAdded = nullptr)
{
    if (parameterSetBytesAdded) *parameterSetBytesAdded = 0;
    if (frame.Empty()) {
        return false;
    }

    const bool keyframeAlreadyCarriesParameterSets =
        frame.isKeyFrame && mfAdapter.ExtractSpsPps(frame.Data(), frame.Size()).has_value();

    const std::vector<uint8_t>* parameterSetsToPrepend = nullptr;
    std::vector<uint8_t> cachedSpsPps;
    if (frame.isKeyFrame && !keyframeAlreadyCarriesParameterSets) {
        if (!frame.spsPps.empty()) {
            parameterSetsToPrepend = &frame.spsPps;
        } else {
            cachedSpsPps = mfAdapter.GetCachedSpsPps();
            if (!cachedSpsPps.empty()) {
                parameterSetsToPrepend = &cachedSpsPps;
            }
        }
    }

    webrtc::scoped_refptr<webrtc::EncodedImageBufferInterface> buffer;
    if (parameterSetsToPrepend) {
        if (parameterSetBytesAdded) {
            *parameterSetBytesAdded = static_cast<uint64_t>(parameterSetsToPrepend->size());
        }
        std::vector<uint8_t> annexBWithParameterSets;
        annexBWithParameterSets.reserve(parameterSetsToPrepend->size() + frame.Size());
        annexBWithParameterSets.insert(
            annexBWithParameterSets.end(),
            parameterSetsToPrepend->begin(),
            parameterSetsToPrepend->end());
        annexBWithParameterSets.insert(
            annexBWithParameterSets.end(),
            frame.Data(),
            frame.Data() + frame.Size());
        if (frame.isKeyFrame && lastKeyframeBytes) {
            lastKeyframeBytes->store(static_cast<uint64_t>(annexBWithParameterSets.size()));
        }
        buffer = webrtc::EncodedImageBuffer::Create(
            annexBWithParameterSets.data(), annexBWithParameterSets.size());
    } else {
        if (frame.isKeyFrame && lastKeyframeBytes) {
            lastKeyframeBytes->store(static_cast<uint64_t>(frame.Size()));
        }
        if (frame.sinkBuffer.valid()) {
            // Zero-copy: hand the capture-owned buffer to libwebrtc; released
            // back to the capture addon when the last ref drops.
            buffer = webrtc::make_ref_counted<ExternalEncodedImageBuffer>(
                std::move(frame.sinkBuffer));
        } else {
            buffer = webrtc::EncodedImageBuffer::Create(frame.Data(), frame.Size());
        }
    }
    out.SetEncodedData(buffer);
    out._encodedWidth = frame.width;
    out._encodedHeight = frame.height;
    out._frameType = frame.isKeyFrame
        ? webrtc::VideoFrameType::kVideoFrameKey
        : webrtc::VideoFrameType::kVideoFrameDelta;
    out.SetRtpTimestamp(rtpTimestamp);
    out.SetTemporalIndex(
        frame.temporalIndex.has_value()
            ? std::optional<int>(static_cast<int>(frame.temporalIndex.value()))
            : std::nullopt);
    out.capture_time_ms_ = captureTimeMs;
    out.content_type_ = webrtc::VideoContentType::UNSPECIFIED;
    return true;
}

#ifdef _WIN32
bool IsWindowsSecondaryBranchFrameValidForPrimary(
    const EncodedFrame& primaryFrame,
    const EncodedFrame& branchFrame)
{
    return primaryFrame.width > 0 &&
        primaryFrame.height > 0 &&
        branchFrame.width > 0 &&
        branchFrame.height > 0 &&
        branchFrame.width < primaryFrame.width &&
        branchFrame.height < primaryFrame.height;
}

bool WindowsKeyframeCarriesParameterSets(const EncodedFrame& frame, MfAdapter& mfAdapter)
{
    if (!frame.isKeyFrame || frame.Empty()) {
        return false;
    }
    if (!frame.spsPps.empty()) {
        return true;
    }
    return mfAdapter.ExtractSpsPps(frame.Data(), frame.Size()).has_value();
}

void StripDirectPushTemporalMetadata(
    webrtc::EncodedImage& encodedImage,
    webrtc::CodecSpecificInfo& codecInfo)
{
    encodedImage.SetTemporalIndex(std::nullopt);
    codecInfo.codecSpecific.H264.temporal_idx = webrtc::kNoTemporalIdx;
    codecInfo.scalability_mode = std::nullopt;
    codecInfo.generic_frame_info = std::nullopt;
    codecInfo.template_structure = std::nullopt;
}
#endif

}
VideoDeliveryPipelineOwner::VideoDeliveryPipelineOwner(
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
    SignalingThreadCallback signalingThread)
    : log_(std::move(log)),
      error_(std::move(error)),
      keyframeRequestCallback_(std::move(keyframeRequest)),
      keyframeObservedCallback_(std::move(keyframeObserved)),
      videoChannelReadyCallback_(std::move(videoChannelReady)),
      producerReadyCallback_(std::move(producerReady)),
      activationReadyCallback_(std::move(activationReady)),
      closing_(std::move(closing)),
      initialized_(std::move(initialized)),
      paused_(std::move(paused)),
      transportCompleted_(std::move(transportCompleted)),
      signalingThread_(std::move(signalingThread)),
      ridDeliveryEvidence_(1),
      frameQueue_(ridDeliveryEvidence_, 0, FrameQueue::DEFAULT_MAX_SIZE)
{
    factoryDependencyFence_.CloseAndDrain();
}

VideoDeliveryPipelineOwner::~VideoDeliveryPipelineOwner()
{
    try {
        Shutdown();
    } catch (const std::exception& error) {
        EmitError("NATIVE_SENDER_PRODUCER_CLOSE_FAILED", error.what());
    }
}

std::unique_ptr<PassthroughEncoderFactory> VideoDeliveryPipelineOwner::BuildEncoderFactory()
{
    std::lock_guard<std::mutex> lock(mutex_);
    {
        std::lock_guard<std::mutex> dependencyLock(factoryDependencyMutex_);
        if (passthroughEncoderFactory_) throw std::logic_error("Factory dependency is already bound");
        if (!factoryDependencyFence_.Snapshot().fenceClosed)
            throw std::logic_error("Prior factory dependency has not retired");
        factoryDependencyFence_.Reset();
    }
    handoffTracker_ = std::make_shared<HandoffTracker>();
    auto encoderFactory = std::make_unique<PassthroughEncoderFactory>(
        [this]() noexcept {
            bool requested = false;
            RunOwnedBoundary(frameFailure_, "encoder-keyframe-entry", [&] {
                auto admission = factoryDependencyFence_.TryAdmit();
                if (!admission) {
                    return;
                }
                requested = RequestWebRtcKeyframe();
            }, OwnedBoundaryCompletion{});
            return requested;
        },
        [this](std::vector<PassthroughEncoder::EncodedLayer>& layers, uint32_t rtpTs, int64_t capMs, int64_t inputFrameTimestampUs) {
            bool dequeued = false;
            RunOwnedBoundary(frameFailure_, "encoder-dequeue-entry", [&] {
                auto admission = factoryDependencyFence_.TryAdmit();
                if (!admission) return;
                dequeued = DequeueMfFrameAsEncodedLayers(layers, rtpTs, capMs, inputFrameTimestampUs);
            }, OwnedBoundaryCompletion{});
            return dequeued;
        },
        ridDeliveryEvidence_,
        [this](const RateControlUpdate& update) {
            RunOwnedBoundary(frameFailure_, "encoder-rate-entry", [&] {
                auto admission = factoryDependencyFence_.TryAdmit();
                if (!admission) return;
                OnEncoderRateChanged(update);
            }, OwnedBoundaryCompletion{});
        },
        [this](uint32_t rtpTimestamp, int64_t steadyTimestampUs) {
            RunOwnedBoundary(frameFailure_, "encoder-ready-entry", [&] {
                auto admission = factoryDependencyFence_.TryAdmit();
                if (!admission) return;
                OnEncoderChannelReady(rtpTimestamp, steadyTimestampUs);
            }, OwnedBoundaryCompletion{});
        },
        handoffTracker_);
    return encoderFactory;
}

void VideoDeliveryPipelineOwner::BindEncoderFactory(PassthroughEncoderFactory* factory)
{
    std::lock_guard<std::mutex> lock(factoryDependencyMutex_);
    if (!factory || passthroughEncoderFactory_ || factoryDependencyFence_.Snapshot().fenceClosed)
        throw std::logic_error("Factory dependency cannot be bound");
    passthroughEncoderFactory_ = factory;
}

VideoDeliveryPipelineOwner::FactoryDependencyAdmission VideoDeliveryPipelineOwner::AcquireFactoryDependency() const
{
    auto admission = factoryDependencyFence_.TryAdmit();
    if (!admission) return {};
    std::lock_guard<std::mutex> lock(factoryDependencyMutex_);
    return {std::move(admission), passthroughEncoderFactory_};
}

bool VideoDeliveryPipelineOwner::WithEncoderFactory(
    const std::function<bool(PassthroughEncoderFactory&)>& operation) const
{
    auto dependency = AcquireFactoryDependency();
    if (!dependency.factory) return false;
    return operation(*dependency.factory);
}

void VideoDeliveryPipelineOwner::CloseAndDrainFactoryDependency()
{
    {
        std::lock_guard<std::mutex> lock(mutex_);
        mediaFeedEnabled_.store(false, std::memory_order_release);
        activationAuthorized_.store(false, std::memory_order_release);
        activationDeferred_.store(false, std::memory_order_release);
        directPushRunning_.store(false, std::memory_order_release);
        directPushEnabled_.store(false, std::memory_order_release);
    }
    frameQueue_.NotifyAll();
    factoryDependencyFence_.CloseAndDrain();
}

void VideoDeliveryPipelineOwner::DetachEncoderFactory()
{
    const auto snapshot = factoryDependencyFence_.Snapshot();
    if (!snapshot.fenceClosed || snapshot.inFlight != 0)
        throw std::logic_error("Factory dependency must drain before detach");
    std::lock_guard<std::mutex> lock(factoryDependencyMutex_);
    if (!passthroughEncoderFactory_) return;
    passthroughEncoderFactory_->SetDirectPushActive(false);
    passthroughEncoderFactory_ = nullptr;
}
bool VideoDeliveryPipelineOwner::ShouldRejectDeferredActivationFrame(
    bool activationPending,
    bool isKeyFrame)
{
    return activationPending && !isKeyFrame;
}

void VideoDeliveryPipelineOwner::CreateTrackSource()
{
    std::lock_guard<std::mutex> lock(mutex_);
    Log("debug", "Creating FakeVideoTrackSource...");
    videoTrackSource_ = FakeVideoTrackSource::Create();
}

bool VideoDeliveryPipelineOwner::CreateVideoTrack(webrtc::PeerConnectionFactoryInterface* factory)
{
    std::lock_guard<std::mutex> lock(mutex_);
    Log("debug", "Creating video track...");
    videoTrack_ = factory->CreateVideoTrack(videoTrackSource_, "native-screen-track");
    if (!videoTrack_) {
        EmitError("INIT_FAILED", "Failed to create video track");
        return false;
    }
    return true;
}

json VideoDeliveryPipelineOwner::CanonicalizeRtpParameters(const json& rtpParameters) const
{
    std::lock_guard<std::mutex> lock(mutex_);
    const auto& configuredEncodings = pendingVideoProduceConfiguration_.has_value()
        ? pendingVideoProduceConfiguration_->configuredEncodings
        : configuredVideoEncodings_;
    return CanonicalizeProducerVideoRtpParameters(rtpParameters, configuredEncodings);
}

void VideoDeliveryPipelineOwner::SetProducerId(const std::string& producerId)
{
    std::lock_guard<std::mutex> lock(mutex_);
    if (pendingVideoProduceConfiguration_.has_value()) {
        pendingVideoProduceConfiguration_->producerId = producerId;
        pendingVideoProduceConfiguration_->nativeInputProducerId = producerId;
        return;
    }
    producerId_ = producerId;
    std::lock_guard<std::mutex> inputLock(inputTimingMutex_);
    nativeInputProducerId_ = producerId;
}

void VideoDeliveryPipelineOwner::ResetVideoEncodingStateLocked()
{
    configuredVideoEncodings_.clear();
    secondaryVideoBranches_.clear();
    for (auto& tracker : temporalDependencyTrackers_) {
        tracker.Reset();
    }
    multiEncodingActive_.store(false);
    primaryEncodingIndex_.store(0);
    primaryMaxFramerate_.store(0);
    primaryScalabilityMode_.reset();
    primaryTemporalLayerCount_.store(1);
    for (auto& count : primaryTemporalIdCounts_) {
        count.store(0, std::memory_order_relaxed);
    }
    primaryTemporalMetadataMissing_.store(0, std::memory_order_relaxed);
    primaryTl0SyncLimit_.store(1);
    for (auto& target : webrtcSpatialTargetBitrateBps_) {
        target.store(0, std::memory_order_relaxed);
    }
}

void VideoDeliveryPipelineOwner::BindProducerEvidenceIdentityLocked(
    const std::string& mlsGroupId,
    const std::string& mediaStreamId)
{
    producerId_.clear();
    mlsGroupId_ = mlsGroupId;
    mediaStreamId_ = mediaStreamId;
    std::lock_guard<std::mutex> inputLock(inputTimingMutex_);
    nativeInputSessionId_ = mediaStreamId;
}

bool VideoDeliveryPipelineOwner::ProduceVideo(mediasoupclient::SendTransport* transport,
                                     const std::string& appDataJson,
                                     const std::string& mediaEncryptionContextJson,
                                     int maxBitrateBps,
                                     int maxFramerate,
                                     int startBitrateKbps,
                                     int minBitrateBps,
                                     const std::vector<VideoEncodingConfig>& videoEncodings,
                                     const std::string& singleStreamScalabilityMode,
                                     bool deferUntilAudioReady) {
    // IMPORTANT: The Produce() call is BLOCKING - it waits for OnConnect and OnProduce
    // callbacks to complete via futures. If we call it from the Node.js event loop thread,
    // we block the event loop, preventing the JS callbacks from running, which prevents
    // the futures from resolving - a deadlock!
    //
    // Solution: Run Produce() on a background thread so the Node.js event loop stays free
    // to process our ThreadSafeFunction callbacks.

    // First, validate state synchronously
    {
        std::lock_guard<std::mutex> lock(mutex_);

        if (frameFailure_.Code() != 0) return false;
        if (!transport) {
            EmitError("NO_TRANSPORT", "Send transport not created");
            return false;
        }

        if (producing_) {
            Log("warn", "Already producing");
            return true;
        }

        if (!videoTrack_) {
            EmitError("NO_VIDEO_TRACK", "Video track not created during initialization");
            return false;
        }
    }

    // Parse appData synchronously to catch errors early
    json appData;
    try {
        ValidateJsonPayloadSize(
            "video produce appData JSON",
            appDataJson,
            kMaxAppDataJsonBytes);
        appData = json::parse(appDataJson);
    } catch (const std::exception& e) {
        EmitError("PRODUCE_FAILED", std::string("Failed to parse appData: ") + e.what());
        return false;
    }

    if (!appData.is_object()) {
        EmitError("PRODUCE_FAILED", "Video produce appData must be an object");
        return false;
    }
    for (const char* field : {"mlsGroupId", "mediaStreamId"}) {
        if (appData.contains(field) && !appData[field].is_string()) {
            EmitError("PRODUCE_FAILED", std::string("Video produce appData.") + field + " must be a string");
            return false;
        }
    }
    const std::string mlsGroupId = appData.contains("mlsGroupId")
        ? appData["mlsGroupId"].get<std::string>()
        : std::string();
    const std::string mediaStreamId = appData.contains("mediaStreamId")
        ? appData["mediaStreamId"].get<std::string>()
        : std::string();

    // Add screen share markers
    appData["share"] = true;

    MediaEncryptionContext mediaEncryptionContext;
    try {
        mediaEncryptionContext = ParseMediaEncryptionContextJson(mediaEncryptionContextJson);
    } catch (const std::exception& e) {
        EmitError("PRODUCE_FAILED", std::string("Invalid media encryption context: ") + e.what());
        return false;
    }

    if (const auto configurationError = ValidateVideoEncodingConfiguration(videoEncodings)) {
        EmitError(
            "PRODUCE_FAILED",
            configurationError.value());
        return false;
    }

    const int sanitizedMaxBitrateBps = std::max(100000, maxBitrateBps);
    const int sanitizedMaxFramerate = std::max(1, maxFramerate);
    const int sanitizedMaxBitrateKbps = std::max(100, sanitizedMaxBitrateBps / 1000);
    const int sanitizedStartBitrateKbps = std::clamp(startBitrateKbps, 100, sanitizedMaxBitrateKbps);
    const int sanitizedMinBitrateKbps = (minBitrateBps > 0)
        ? std::clamp(minBitrateBps / 1000, 100, sanitizedMaxBitrateKbps)
        : 0;
    std::vector<VideoEncodingConfig> normalizedVideoEncodings;
    normalizedVideoEncodings.reserve(std::max<size_t>(size_t{1}, videoEncodings.size()));
    const std::string normalizedSingleStreamScalabilityMode =
        NormalizeScalabilityModeString(singleStreamScalabilityMode);

    if (videoEncodings.empty()) {
        VideoEncodingConfig primaryEncoding;
        primaryEncoding.branchIndex = 0;
        primaryEncoding.maxBitrateBps = sanitizedMaxBitrateBps;
        primaryEncoding.minBitrateBps = 0;
        primaryEncoding.maxFramerate = sanitizedMaxFramerate;
        primaryEncoding.startBitrateKbps = sanitizedStartBitrateKbps;
        primaryEncoding.rid = "r0";
        primaryEncoding.scalabilityMode = normalizedSingleStreamScalabilityMode.empty()
            ? "L1T1"
            : normalizedSingleStreamScalabilityMode;
        normalizedVideoEncodings.push_back(std::move(primaryEncoding));
    } else {
        if (videoEncodings.size() > static_cast<size_t>(webrtc::kMaxSimulcastStreams)) {
            EmitError(
                "PRODUCE_FAILED",
                "Invalid simulcast configuration: received " +
                    std::to_string(videoEncodings.size()) +
                    " encodings but only " +
                    std::to_string(webrtc::kMaxSimulcastStreams) +
                    " are supported");
            return false;
        }

        std::unordered_set<uint32_t> seenBranchIndexes;
        std::unordered_set<std::string> seenRids;
        size_t primaryEncodingCount = 0;
        for (size_t index = 0; index < videoEncodings.size(); ++index) {
            const auto& requestedEncoding = videoEncodings[index];
            if (requestedEncoding.rid.empty()) {
                EmitError(
                    "PRODUCE_FAILED",
                    "Invalid simulcast configuration: encoding " +
                        std::to_string(index) + " is missing rid");
                return false;
            }
            if (!seenBranchIndexes.insert(requestedEncoding.branchIndex).second) {
                EmitError(
                    "PRODUCE_FAILED",
                    "Invalid simulcast configuration: duplicate branchIndex " +
                        std::to_string(requestedEncoding.branchIndex));
                return false;
            }
            if (!seenRids.insert(requestedEncoding.rid).second) {
                EmitError(
                    "PRODUCE_FAILED",
                    "Invalid simulcast configuration: duplicate rid " +
                        requestedEncoding.rid);
                return false;
            }

            VideoEncodingConfig sanitizedEncoding;
            sanitizedEncoding.branchIndex = requestedEncoding.branchIndex;
            sanitizedEncoding.width = requestedEncoding.width;
            sanitizedEncoding.height = requestedEncoding.height;
            sanitizedEncoding.maxBitrateBps = std::max(100000, requestedEncoding.maxBitrateBps);
            sanitizedEncoding.minBitrateBps = requestedEncoding.minBitrateBps > 0
                ? std::clamp(requestedEncoding.minBitrateBps, 100000, sanitizedEncoding.maxBitrateBps)
                : 0;
            sanitizedEncoding.maxFramerate = std::max(1, requestedEncoding.maxFramerate);
            sanitizedEncoding.startBitrateKbps = requestedEncoding.startBitrateKbps > 0
                ? std::clamp(
                    requestedEncoding.startBitrateKbps,
                    100,
                    std::max(100, sanitizedEncoding.maxBitrateBps / 1000))
                : std::max(100, sanitizedEncoding.maxBitrateBps / 1000);
            sanitizedEncoding.rid = requestedEncoding.rid;
            sanitizedEncoding.scalabilityMode = requestedEncoding.scalabilityMode.empty()
                ? "L1T1"
                : requestedEncoding.scalabilityMode;
            if (sanitizedEncoding.branchIndex == 0) {
                ++primaryEncodingCount;
            }
            normalizedVideoEncodings.push_back(std::move(sanitizedEncoding));
        }

        if (primaryEncodingCount != 1) {
            EmitError(
                "PRODUCE_FAILED",
                "Invalid simulcast configuration: expected exactly one primary encoding "
                "with branchIndex 0");
            return false;
        }
    }

    for (size_t index = 0; index < normalizedVideoEncodings.size(); ++index) {
        if (!ParseScalabilityMode(normalizedVideoEncodings[index].scalabilityMode).has_value()) {
            EmitError(
                "PRODUCE_FAILED",
                "Invalid simulcast configuration: unsupported scalabilityMode " +
                    normalizedVideoEncodings[index].scalabilityMode +
                    " for encoding " + std::to_string(index));
            return false;
        }
    }

    Log("info", "Starting video production on background thread...");

    if (videoProduceThread_.joinable()) {
        if (videoProduceThreadRunning_.load()) {
            EmitError("PRODUCE_IN_PROGRESS", "Video produce attempt already in progress");
            return false;
        }
        videoProduceThread_.join();
    }

    // Spawn background thread for the blocking Produce() call
    // Stored as member and joined in Close() to prevent dangling-pointer crash
    videoProduceThreadRunning_.store(true);
    try {
        videoProduceThread_ = std::thread([this,
                                           transport,
                                           appData = std::move(appData),
                                           sanitizedMaxBitrateBps,
                                           sanitizedMaxFramerate,
                                           sanitizedStartBitrateKbps,
                                           sanitizedMinBitrateKbps,
                                           deferUntilAudioReady,
                                           mlsGroupId,
                                           mediaStreamId,
                                           mediaEncryptionContext = std::move(mediaEncryptionContext),
                                           normalizedVideoEncodings = std::move(normalizedVideoEncodings)]() noexcept {
        RunOwnedBoundary(frameSettlementFailure_, "video-produce-entry", [&] {
        RetainedOwnerFailure produceFailure;
        const bool completed = RunOwnedBoundary(produceFailure, "video-produce-work", [&] {
        webrtc::MediaStreamTrackInterface* track = nullptr;
        std::unique_ptr<ProducerListener> listener;
        std::vector<webrtc::RtpEncodingParameters> encodings;
        json codecOptions;
        json selectedCodec = nullptr;
        size_t resolvedPrimaryEncodingIndex = 0;
        std::vector<std::unique_ptr<SecondaryVideoBranchState>> stagedSecondaryBranches;
        std::array<std::optional<webrtc::ScalabilityMode>, webrtc::kMaxSpatialLayers>
            stagedScalabilityModes{};
        std::optional<webrtc::ScalabilityMode> stagedPrimaryScalabilityMode;
        uint32_t stagedPrimaryMaxFramerate = 0;
        uint8_t stagedPrimaryTemporalLayerCount = 1;
        std::ostringstream encodingSummary;

        // Prepare under lock
        {
            std::lock_guard<std::mutex> lock(mutex_);

            // Bail out if Close() is in progress
            if (closing_()) return;

            // Re-check state (could have changed)
            if (!transport || producing_ || !videoTrack_) {
                EmitError("PRODUCE_FAILED", "State changed before produce thread started");
                return;
            }

            // Create producer listener
            listener = std::make_unique<ProducerListener>();
            listener->SetOnTransportCloseCallback([this]() {
                Log("warn", "Transport closed, stopping producer");
                producing_ = false;
            });

            encodingSummary << "ProduceVideo encodings=" << normalizedVideoEncodings.size();
            for (size_t index = 0; index < normalizedVideoEncodings.size(); ++index) {
                const auto& encodingConfig = normalizedVideoEncodings[index];
                if (encodingConfig.branchIndex == 0) {
                    resolvedPrimaryEncodingIndex = index;
                }

                const uint8_t temporalLayerCount =
                    GetTemporalLayerCountForScalabilityMode(encodingConfig.scalabilityMode);
                const auto scalabilityMode = ParseScalabilityMode(encodingConfig.scalabilityMode).value();

                webrtc::RtpEncodingParameters encoding;
                encoding.active = true;
                // Topology encodings are ordered low->high after JS sorting, so
                // index 0 is not necessarily the primary capture branch. Apply
                // sender-wide bitrate floors/caps to the actual primary branch
                // instead of the first encoding in the vector.
                const bool senderWidePrimaryEncoding =
                    normalizedVideoEncodings.size() > 1 && encodingConfig.branchIndex == 0;
                encoding.max_bitrate_bps = senderWidePrimaryEncoding
                    ? sanitizedMaxBitrateBps
                    : encodingConfig.maxBitrateBps;
                if (encodingConfig.minBitrateBps > 0) {
                    encoding.min_bitrate_bps = senderWidePrimaryEncoding && sanitizedMinBitrateKbps > 0
                        ? sanitizedMinBitrateKbps * 1000
                        : encodingConfig.minBitrateBps;
                }
                encoding.max_framerate = encodingConfig.maxFramerate;
                encoding.rid = encodingConfig.rid;
                encoding.num_temporal_layers = static_cast<int>(temporalLayerCount);
                encoding.scalability_mode = encodingConfig.scalabilityMode;
                encodings.push_back(std::move(encoding));
                stagedScalabilityModes[index] = scalabilityMode;

                if (encodingConfig.branchIndex == 0) {
                    stagedPrimaryScalabilityMode = scalabilityMode;
                    stagedPrimaryMaxFramerate = encodingConfig.maxFramerate;
                    stagedPrimaryTemporalLayerCount = temporalLayerCount;
                } else {
                    auto branchState = std::make_unique<SecondaryVideoBranchState>();
                    branchState->branchIndex = encodingConfig.branchIndex;
                    branchState->encodingIndex = index;
                    branchState->queue = std::make_unique<FrameQueue>(
                        ridDeliveryEvidence_,
                        index,
                        FrameQueue::DEFAULT_MAX_SIZE);
                    branchState->mfAdapter = std::make_unique<MfAdapter>();
                    branchState->scalabilityMode = scalabilityMode;
                    branchState->maxFramerate = static_cast<uint32_t>(std::max(1, encodingConfig.maxFramerate));
                    branchState->temporalLayerCount = temporalLayerCount;
                    branchState->tl0SyncLimit.store(1);
                    branchState->width.store(encodingConfig.width);
                    branchState->height.store(encodingConfig.height);
                    stagedSecondaryBranches.push_back(std::move(branchState));
                }

                encodingSummary
                    << " [idx=" << index
                    << " branch=" << encodingConfig.branchIndex
                    << " rid=" << encodingConfig.rid
                    << " " << encodingConfig.width << "x" << encodingConfig.height
                    << "@" << encodingConfig.maxFramerate
                    << " mode=" << encodingConfig.scalabilityMode
                    << " max=" << (encodingConfig.maxBitrateBps / 1000) << "kbps]";
            }
            pendingVideoProduceConfiguration_ = PendingVideoProduceConfiguration{
                normalizedVideoEncodings,
                std::string{},
                std::string{},
                mlsGroupId,
                mediaStreamId,
                mediaStreamId};

            codecOptions = {
                {"videoGoogleStartBitrate", static_cast<uint32_t>(sanitizedStartBitrateKbps)},
                {"videoGoogleMaxBitrate", static_cast<uint32_t>(sanitizedMaxBitrateBps / 1000)}
            };

            Log("info", "ProduceVideo: maxBitrate=" + std::to_string(sanitizedMaxBitrateBps / 1000) +
                "kbps, maxFps=" + std::to_string(sanitizedMaxFramerate) +
                ", startBitrate=" + std::to_string(sanitizedStartBitrateKbps) +
                "kbps, minBitrate=" + std::to_string(sanitizedMinBitrateKbps) + "kbps");
            Log("info", encodingSummary.str());

            Log("debug", "Using video track: " + videoTrack_->id() + " (state: " +
                std::to_string(static_cast<int>(videoTrack_->state())) + ")");

            track = videoTrack_.get();
            // Let Produce select the first compatible local sending codec.
            selectedCodec = nullptr;
        }
        // Lock released - now safe to call blocking Produce()

        mediasoupclient::Producer* stagedProducer = nullptr;
        webrtc::RtpSenderInterface* stagedRtpSender = nullptr;
        webrtc::scoped_refptr<MediaFrameEncryptor> stagedFrameEncryptor;
        bool frameEncryptorAttached = false;
        bool published = false;
        auto rollback = [&](std::string failure, bool refused = false) {
            std::string cleanupFailure;
            {
                std::lock_guard<std::mutex> lock(mutex_);
                if (videoFrameEncryptor_ == stagedFrameEncryptor) {
                    videoFrameEncryptor_ = nullptr;
                    pendingVideoProduceConfiguration_.reset();
                }
            }
            if (frameEncryptorAttached && stagedRtpSender) {
                try {
                    stagedRtpSender->SetFrameEncryptor(nullptr);
                } catch (const std::exception& error) {
                    cleanupFailure = std::string{"frame-encryptor detach failed: "} + error.what();
                } catch (...) {
                    cleanupFailure = "frame-encryptor detach failed: unknown";
                }
            }
            if (stagedProducer) {
                try {
                    stagedProducer->Close();
                } catch (const std::exception& error) {
                    if (!cleanupFailure.empty()) cleanupFailure += "; ";
                    cleanupFailure += std::string{"producer rollback close failed: "} + error.what();
                } catch (...) {
                    if (!cleanupFailure.empty()) cleanupFailure += "; ";
                    cleanupFailure += "producer rollback close failed: unknown";
                }
            }
            if (!cleanupFailure.empty()) failure += "; " + cleanupFailure;
            if (!refused || !cleanupFailure.empty()) EmitError("PRODUCE_FAILED", std::move(failure));
            else Log("debug", "Produce retired: " + failure);
        };

        const bool transactionCompleted = ExecuteVideoProduceTransaction(
            [&] {
                {
                    std::lock_guard<std::mutex> lock(mutex_);
                    if (frameFailure_.Code() != 0 || closing_()) throw NativeProductionRetired(this);
                    if (!pendingVideoProduceConfiguration_ || videoProducer_) {
                        throw std::runtime_error("Video produce transaction lost staging authority");
                    }
                    stagedFrameEncryptor =
                        webrtc::make_ref_counted<MediaFrameEncryptor>(mediaEncryptionContext);
                    stagedFrameEncryptor->SetRidDeliveryEvidenceLedger(ridDeliveryEvidence_);
                    if (mediaKey_ && !stagedFrameEncryptor->InstallMediaEncryptionKey(*mediaKey_)) {
                        throw std::runtime_error("Retained media key does not match the video binding");
                    }
                    if (!ridDeliveryEvidence_.AwaitMediaKey()) {
                        throw std::runtime_error("Video media key output gate unavailable");
                    }
                    awaitingMediaKey_.store(true, std::memory_order_release);
                    videoFrameEncryptor_ = stagedFrameEncryptor;
                }
                Log("debug", "Calling sendTransport->Produce() on background thread...");
                if (!selectedCodec.is_null()) {
                    Log("debug", "Explicit codec passed to Produce(): " + selectedCodec.dump());
                }
                stagedProducer = transport->Produce(
                    listener.get(),
                    track,
                    &encodings,
                    &codecOptions,
                    selectedCodec.is_null() ? nullptr : &selectedCodec,
                    appData);
                if (!stagedProducer) throw std::runtime_error("Produce returned null");
            },
            [&] {
                stagedRtpSender = stagedProducer->GetRtpSender();
                if (!stagedRtpSender) {
                    throw std::runtime_error("Video RTP sender unavailable for media encryption");
                }
            },
            [&] {
                std::lock_guard<std::mutex> lock(mutex_);
                if (frameFailure_.Code() != 0 || closing_()) throw NativeProductionRetired(this);
                if (videoFrameEncryptor_ != stagedFrameEncryptor ||
                    !pendingVideoProduceConfiguration_ || stagedProducer->IsClosed()) {
                    throw std::runtime_error("Video produce transaction lost staging authority");
                }
                frameEncryptorAttached = true;
                stagedRtpSender->SetFrameEncryptor(stagedFrameEncryptor);
            },
            [&] {
            {
                std::scoped_lock lock(mutex_, inputTimingMutex_);
                if (frameFailure_.Code() != 0 || closing_()) throw NativeProductionRetired(this);
                if (!pendingVideoProduceConfiguration_.has_value() ||
                    videoFrameEncryptor_ != stagedFrameEncryptor || stagedProducer->IsClosed()) {
                    throw std::runtime_error("Video produce transaction lost staging authority");
                }
                frameQueue_.ConfigureAccounting(ridDeliveryEvidence_, resolvedPrimaryEncodingIndex);
                ResetVideoEncodingStateLocked();
                configuredVideoEncodings_ =
                    std::move(pendingVideoProduceConfiguration_->configuredEncodings);
                secondaryVideoBranches_ = std::move(stagedSecondaryBranches);
                primaryScalabilityMode_ = stagedPrimaryScalabilityMode;
                primaryMaxFramerate_.store(stagedPrimaryMaxFramerate);
                primaryTemporalLayerCount_.store(stagedPrimaryTemporalLayerCount);
                primaryTl0SyncLimit_.store(1);
                for (size_t index = 0; index < stagedScalabilityModes.size(); ++index) {
                    temporalDependencyTrackers_[index].SetScalabilityMode(stagedScalabilityModes[index]);
                }
                primaryEncodingIndex_.store(resolvedPrimaryEncodingIndex);
                multiEncodingActive_.store(configuredVideoEncodings_.size() > 1);
                producerId_ = std::move(pendingVideoProduceConfiguration_->producerId);
                mlsGroupId_ = std::move(pendingVideoProduceConfiguration_->mlsGroupId);
                mediaStreamId_ = std::move(pendingVideoProduceConfiguration_->mediaStreamId);
                nativeInputSessionId_ =
                    std::move(pendingVideoProduceConfiguration_->nativeInputSessionId);
                nativeInputProducerId_ =
                    std::move(pendingVideoProduceConfiguration_->nativeInputProducerId);
                producerListener_ = std::move(listener);
                videoProducer_ = stagedProducer;
                videoFrameEncryptor_ = stagedFrameEncryptor;
                producing_ = true;
                activationDeferred_ = true;
                activationAuthorized_ = !deferUntilAudioReady;
                mediaFeedEnabled_ = false;
                pendingVideoProduceConfiguration_.reset();
                stagedProducer = nullptr;
                stagedRtpSender = nullptr;
                stagedFrameEncryptor = nullptr;
                frameEncryptorAttached = false;
                published = true;
            }
            },
            [&](std::exception_ptr failure) {
                try {
                    std::rethrow_exception(failure);
                } catch (const SignalingRequestRetired& retired) {
                    rollback(retired.what(), true);
                } catch (const NativeProductionRetired& retired) {
                    rollback(retired.what(), retired.IsOwnedBy(this));
                } catch (...) {
                    rollback("Failed to produce: " + DescribeVideoProduceFailure(failure));
                }
            });
        if (!transactionCompleted) return;

        try {
            OpenMediaKeyOutput();
            {
                std::lock_guard<std::mutex> lock(mutex_);
                if (frameFailure_.Code() != 0 || closing_()) throw NativeProductionRetired(this);
                Log("info", "Native video media E2EE frame encryptor attached");

                // Log producer state for debugging
                Log("debug", std::string("Producer state - IsPaused: ") +
                    (videoProducer_->IsPaused() ? "true" : "false") +
                    ", IsClosed: " + (videoProducer_->IsClosed() ? "true" : "false") +
                    ", Kind: " + videoProducer_->GetKind());

                // Log RTP parameters for debugging
                try {
                    auto rtpParams = videoProducer_->GetRtpParameters();
                    Log(
                        "info",
                        "Producer RTP parameter summary: " +
                            DumpJsonWithLimit(
                                SummarizeProducerRtpParameters(rtpParams),
                                "producer RTP parameter summary JSON",
                                16 * 1024));
                } catch (...) {
                    Log("warn", "Could not dump RTP parameters");
                }

                try {
                    auto* rtpSender = videoProducer_->GetRtpSender();
                    if (rtpSender) {
                        const auto senderParams = rtpSender->GetParameters();
                        Log(
                            "info",
                            "Sender RTP parameter summary: " +
                                DumpJsonWithLimit(
                                    SummarizeSenderRtpParameters(senderParams),
                                    "sender RTP parameter summary JSON",
                                    16 * 1024));
                    } else {
                        Log("warn", "Producer RTP sender unavailable for parameter inspection");
                    }
                } catch (const std::exception& e) {
                    Log("warn", std::string("Could not inspect sender RTP parameters: ") + e.what());
                } catch (...) {
                    Log("warn", "Could not inspect sender RTP parameters");
                }

                Log("info", "Video sender activation deferred until the first authorized primary keyframe");

                Log("info", "Video producer created and ready - frames can now be sent");
                if (producerReadyCallback_) {
                    producerReadyCallback_(producerId_);
                }
            }

        } catch (const NativeProductionRetired& retired) {
            if (!published) rollback(retired.what(), retired.IsOwnedBy(this));
            else if (retired.IsOwnedBy(this)) Log("debug", retired.what());
            else EmitError("PRODUCE_POST_PUBLISH_FAILED", retired.what());
        } catch (const std::exception& e) {
            if (!published) rollback(std::string{"Failed to produce: "} + e.what());
            else EmitError("PRODUCE_POST_PUBLISH_FAILED", e.what());
        } catch (const std::string& e) {
            if (!published) rollback(std::string{"Failed to produce: "} + e);
            else EmitError("PRODUCE_POST_PUBLISH_FAILED", e);
        } catch (const char* e) {
            const std::string message = e ? std::string(e) : std::string("null char* exception");
            if (!published) rollback(std::string{"Failed to produce: "} + message);
            else EmitError("PRODUCE_POST_PUBLISH_FAILED", message);
        } catch (...) {
            if (!published) rollback("Failed to produce: non-std exception");
            else EmitError("PRODUCE_POST_PUBLISH_FAILED", "non-std exception");
        }
        }, OwnedBoundaryCompletion{});
        if (!completed) SettleActivationFailure(produceFailure.Cause());
        }, [this](bool completed) noexcept {
            videoProduceThreadRunning_.store(false);
            if (!completed) {
                mediaFeedEnabled_.store(false);
                activationAuthorized_.store(false);
                activationDeferred_.store(false);
                directPushRunning_.store(false);
                directPushEnabled_.store(false);
            }
        });
        });
    } catch (...) {
        videoProduceThreadRunning_.store(false);
        throw;
    }

    // Return true to indicate the produce process has started
    // Actual success/failure will be communicated via callbacks
    return true;
}

VideoActivationOutcome VideoDeliveryPipelineOwner::ActivateSenderLocked()
{
    if (frameFailure_.Code() != 0) return VideoActivationOutcome::Failed;
    if (closing_()) throw NativeProductionRetired(this);
    if (!activationDeferred_ || !activationAuthorized_) {
        return mediaFeedEnabled_.load() ? VideoActivationOutcome::Activated : VideoActivationOutcome::Pending;
    }
    if (awaitingMediaKey_.load(std::memory_order_acquire)) return VideoActivationOutcome::Pending;
    if (!videoProducer_) {
        throw std::runtime_error("Registered video producer is unavailable for activation");
    }
    if (closing_()) throw NativeProductionRetired(this);
    activationDeferred_ = false;
    mediaFeedEnabled_ = true;
    return VideoActivationOutcome::Activated;
}

VideoActivationOutcome VideoDeliveryPipelineOwner::ActivateDeferredSender()
{
    try {
        {
            std::lock_guard<std::mutex> lock(mutex_);
            if (frameFailure_.Code() != 0) return VideoActivationOutcome::Failed;
            if (closing_()) throw NativeProductionRetired(this);
            if (!activationDeferred_ || !activationAuthorized_) {
                return mediaFeedEnabled_.load() ? VideoActivationOutcome::Activated : VideoActivationOutcome::Pending;
            }
            if (awaitingMediaKey_.load(std::memory_order_acquire)) return VideoActivationOutcome::Pending;
            if (!videoProducer_) throw std::runtime_error("Registered video producer is unavailable for activation");
        }
        if (activationReadyCallback_ && !activationReadyCallback_()) {
            throw std::runtime_error("Deferred media producers could not activate together");
        }
        VideoActivationOutcome outcome;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            outcome = ActivateSenderLocked();
        }
        if (outcome == VideoActivationOutcome::Activated) {
            Log("info", "Queued primary keyframe released after producer registration");
        }
        return frameFailure_.Code() != 0 ? VideoActivationOutcome::Failed : outcome;
    } catch (...) {
        return SettleActivationFailure(std::current_exception());
    }
}

VideoActivationOutcome VideoDeliveryPipelineOwner::SettleActivationFailure(std::exception_ptr failure) noexcept
{
    bool retiredByOwner = false;
    try {
        std::rethrow_exception(failure);
    } catch (const NativeProductionRetired& retired) {
        retiredByOwner = retired.IsOwnedBy(this);
    } catch (...) {
    }
    const bool reportFailure = !retiredByOwner && frameFailure_.Retain(-1, failure);
    if (!retiredByOwner && !reportFailure) return VideoActivationOutcome::Failed;
    mediaFeedEnabled_.store(false, std::memory_order_release);
    activationAuthorized_.store(false, std::memory_order_release);
    activationDeferred_.store(false, std::memory_order_release);
    directPushRunning_.store(false, std::memory_order_release);
    directPushEnabled_.store(false, std::memory_order_release);
    RunOwnedBoundary(frameSettlementFailure_, "video-failure-settlement", [&] {
        {
            std::lock_guard<std::mutex> lock(mutex_);
            mediaFeedEnabled_.store(false, std::memory_order_release);
            activationAuthorized_.store(false, std::memory_order_release);
            activationDeferred_.store(false, std::memory_order_release);
            directPushRunning_.store(false, std::memory_order_release);
            directPushEnabled_.store(false, std::memory_order_release);
        }
        WithEncoderFactory([](PassthroughEncoderFactory& factory) {
            factory.SetDirectPushActive(false);
            return true;
        });
        pendingVideoTriggerTracker_.Clear();
        CloseDeliveryAdmission();
        frameQueue_.NotifyAll();
    }, OwnedBoundaryCompletion{});
    RunOwnedBoundary(frameSettlementFailure_, "PRODUCE_FAILED_REPORTING_FAILED", [&] {
        if (retiredByOwner) Log("debug", DescribeVideoProduceFailure(failure));
        else if (reportFailure) EmitError("PRODUCE_FAILED", DescribeVideoProduceFailure(frameFailure_.Cause()));
    }, OwnedBoundaryCompletion{});
    return retiredByOwner ? VideoActivationOutcome::Retired : VideoActivationOutcome::Failed;
}

bool VideoDeliveryPipelineOwner::AuthorizeDeferredSender()
{
    bool available;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (frameFailure_.Code() != 0) return false;
        if (closing_()) throw NativeProductionRetired(this);
        available = producing_.load();
        if (available) activationAuthorized_ = true;
    }
    if (!available) {
        SettleActivationFailure(std::make_exception_ptr(
            std::runtime_error("Video sender is unavailable for deferred activation authorization")));
        return false;
    }
    const auto outcome = TryActivateDeferredSenderFromQueuedKeyframes();
    if (outcome == VideoActivationOutcome::Retired) throw NativeProductionRetired(this);
    return outcome != VideoActivationOutcome::Failed;
}

VideoActivationOutcome VideoDeliveryPipelineOwner::TryActivateDeferredSenderFromQueuedKeyframes()
{
    try {
        if (frameFailure_.Code() != 0) return VideoActivationOutcome::Failed;
        if (mediaFeedEnabled_) {
            return VideoActivationOutcome::Activated;
        }
        if (!activationAuthorized_ || !seenFirstKeyframe_ || frameQueue_.Empty()) {
            return VideoActivationOutcome::Pending;
        }
        for (const auto& branchState : secondaryVideoBranches_) {
            if (!branchState || !branchState->queue ||
                !branchState->seenFirstKeyframe.load() || branchState->queue->Empty()) {
                return VideoActivationOutcome::Pending;
            }
        }
        const auto outcome = ActivateDeferredSender();
        if (outcome != VideoActivationOutcome::Activated) return outcome;
        MaybeActivateDirectPush();
        if (frameFailure_.Code() != 0) return VideoActivationOutcome::Failed;
        if (!directPushEnabled_) {
            ScheduleQueuedFrameDelivery();
        }
        return VideoActivationOutcome::Activated;
    } catch (...) {
        return SettleActivationFailure(std::current_exception());
    }
}

bool VideoDeliveryPipelineOwner::InstallMediaEncryptionKey(const MediaEncryptionKey& key)
{
    MediaKeyDiagnosticOperation operation("video-install", key.epoch);
    {
        MediaKeyDiagnosticOperation pipelineWait("install-pipeline-lock", key.epoch);
        std::lock_guard<std::mutex> lock(mutex_);
        pipelineWait.Acquired();
        if (frameFailure_.Code() != 0) {
            operation.Complete("feed_failed");
            return false;
        }
        if (closing_()) throw NativeProductionRetired(this);
        {
            MediaKeyDiagnosticOperation retain("retain-key", key.epoch);
            const bool retained = RetainNewerMediaEncryptionKey(mediaKey_, key);
            retain.Complete(retained ? "accepted" : "refused");
            if (!retained) {
                operation.Complete("retain-refused");
                return false;
            }
            mediaKeyDiagnosticEpoch_.store(key.epoch);
        }
        if (videoFrameEncryptor_) {
            MediaKeyDiagnosticOperation encryptor("encryptor-install", key.epoch);
            const bool installed = videoFrameEncryptor_->InstallMediaEncryptionKey(key);
            encryptor.Complete(installed ? "accepted" : "refused");
            if (!installed) {
                operation.Complete("encryptor-refused");
                return false;
            }
        }
    }
    const bool opened = OpenMediaKeyOutput();
    operation.Complete(opened ? "accepted" : "refused");
    Log("debug", "[MediaKeyDiagnostic] " + MediaKeyDiagnosticSnapshot(64).dump());
    return opened;
}

bool VideoDeliveryPipelineOwner::OpenMediaKeyOutput()
{
    MediaKeyDiagnosticOperation operation("open-output", mediaKeyDiagnosticEpoch_.load());
    {
        MediaKeyDiagnosticOperation feedWait("open-feed-lock", mediaKeyDiagnosticEpoch_.load());
        std::lock_guard<std::mutex> feedLock(mediaKeyFeedMutex_);
        feedWait.Acquired();
        MediaKeyDiagnosticOperation pipelineWait("open-pipeline-lock", mediaKeyDiagnosticEpoch_.load());
        std::lock_guard<std::mutex> lock(mutex_);
        pipelineWait.Acquired();
        if (frameFailure_.Code() != 0) {
            operation.Complete("feed_failed");
            return false;
        }
        if (closing_() || ridDeliveryEvidence_.State() != RidDeliveryEvidenceLedger::LifecycleState::Active) {
            throw NativeProductionRetired(this);
        }
        if (!awaitingMediaKey_.load(std::memory_order_acquire) || !videoProducer_ || !videoFrameEncryptor_
            || !videoFrameEncryptor_->HasMediaEncryptionKey()) {
            operation.Complete("unchanged");
            return true;
        }
        if (!ridDeliveryEvidence_.OpenMediaKeyOutput()) {
            throw std::runtime_error("Video media key output could not open");
        }
        awaitingMediaKey_.store(false, std::memory_order_release);
    }
    MediaKeyDiagnosticOperation keyframe("open-keyframe", mediaKeyDiagnosticEpoch_.load());
    const bool requested = ForceMfIdr();
    keyframe.Complete(requested ? "accepted" : "refused");
    operation.Complete("opened");
    return true;
}

FeedEncodedFrameResult VideoDeliveryPipelineOwner::FeedEncodedFrame(
    const uint8_t* data,
    size_t size,
    int64_t timestampUs,
    int64_t durationUs,
    int64_t bridgeQueueAgeMs,
    bool isKeyFrame,
    uint32_t width,
    uint32_t height,
    uint32_t branchIndex,
    std::optional<uint8_t> temporalIndex)
{
    return FeedEncodedFrameImpl(
        data, size, nullptr,
        timestampUs, durationUs, bridgeQueueAgeMs,
        isKeyFrame, width, height, branchIndex, temporalIndex);
}

FeedEncodedFrameResult VideoDeliveryPipelineOwner::FeedEncodedFrameOwned(
    NativeVideoBuffer buffer,
    int64_t timestampUs,
    int64_t durationUs,
    int64_t bridgeQueueAgeMs,
    bool isKeyFrame,
    uint32_t width,
    uint32_t height,
    uint32_t branchIndex,
    std::optional<uint8_t> temporalIndex)
{
    // buffer is held by value: any rejection path inside the impl that does
    // not consume it lets RAII fire the capture-side release callback here.
    return FeedEncodedFrameImpl(
        buffer.data(), buffer.size(), &buffer,
        timestampUs, durationUs, bridgeQueueAgeMs,
        isKeyFrame, width, height, branchIndex, temporalIndex);
}

FeedEncodedFrameResult VideoDeliveryPipelineOwner::FeedEncodedFrameImpl(
    const uint8_t* data,
    size_t size,
    NativeVideoBuffer* sinkBuffer,
    int64_t timestampUs,
    int64_t durationUs,
    int64_t bridgeQueueAgeMs,
    bool isKeyFrame,
    uint32_t width,
    uint32_t height,
    uint32_t branchIndex,
    std::optional<uint8_t> temporalIndex) noexcept
{
    MediaKeyDiagnosticOperation operation("video-feed", mediaKeyDiagnosticEpoch_.load(), branchIndex);
    FeedEncodedFrameResult result = {false, "feed_failed", 0, -1, false};
    RunOwnedBoundary(frameSettlementFailure_, "video-frame-entry", [&] {
        result = [&]() -> FeedEncodedFrameResult {
    std::optional<size_t> pendingFeedDecision;
    bool requestMfIdr = false;
    bool observeKeyframe = false;
    try {
    const auto feedFrame = [&]() -> FeedEncodedFrameResult {
    MediaKeyDiagnosticOperation feedWait("feed-lock", mediaKeyDiagnosticEpoch_.load(), branchIndex);
    std::unique_lock<std::mutex> feedLock(mediaKeyFeedMutex_);
    feedWait.Acquired();
    if (frameFailure_.Code() != 0) return FeedEncodedFrameResult{false, "feed_failed", 0, -1, false};
    const auto recordFeedRejected = [&](size_t encodingIndex, FeedRejectionDisposition disposition, uint64_t bytes) {
        ridDeliveryEvidence_.RecordFeedRejected(encodingIndex, disposition, bytes);
        pendingFeedDecision.reset();
    };
    if (awaitingMediaKey_.load(std::memory_order_acquire)) {
        MediaKeyDiagnosticOperation pipelineWait("feed-pipeline-lock", mediaKeyDiagnosticEpoch_.load(), branchIndex);
        std::lock_guard<std::mutex> lock(mutex_);
        pipelineWait.Acquired();
        const auto encoding = std::find_if(
            configuredVideoEncodings_.begin(), configuredVideoEncodings_.end(),
            [branchIndex](const auto& candidate) { return candidate.branchIndex == branchIndex; });
        if (encoding == configuredVideoEncodings_.end()) {
            std::lock_guard<std::mutex> evidenceLock(unmappedEvidenceMutex_);
            unmappedCaptureOffered_.Record(static_cast<uint64_t>(size));
            unmappedInvalidBranchRejected_.Record(static_cast<uint64_t>(size));
            return FeedEncodedFrameResult{false, "unknown_branch", 0, -1, false};
        }
        ridDeliveryEvidence_.RecordAuthorityFencedCapture(
            static_cast<size_t>(std::distance(configuredVideoEncodings_.begin(), encoding)),
            static_cast<uint64_t>(size));
        return FeedEncodedFrameResult{false, "authority_fenced", 0, -1, false};
    }
    // Track input frame timing for diagnostics (instance members, not statics)
    auto nowUs = std::chrono::duration_cast<std::chrono::microseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count();
    auto nowMs = nowUs / 1000;
    auto makeResult = [](bool accepted, std::string_view reason, const FrameQueue::Stats& queueStats, bool requestedKeyframe) {
        return FeedEncodedFrameResult{
            accepted,
            reason,
            queueStats.currentSize,
            queueStats.oldestFrameAgeMs,
            requestedKeyframe
        };
    };
    auto makePrimaryResult = [&](bool accepted, std::string_view reason, bool requestedKeyframe = false) {
        return makeResult(accepted, reason, frameQueue_.GetStats(), requestedKeyframe);
    };
    auto makeBranchResult = [&](bool accepted, std::string_view reason, SecondaryVideoBranchState* branchState, bool requestedKeyframe = false) {
        if (branchState && branchState->queue) {
            return makeResult(accepted, reason, branchState->queue->GetStats(), requestedKeyframe);
        }
        return makePrimaryResult(accepted, reason, requestedKeyframe);
    };
    const int64_t staleBridgeThresholdMs = std::max<int64_t>(
        250,
        durationUs > 0 ? (durationUs / 1000) * 8 : 0
    );
    const bool staleBridgeDelta =
        !isKeyFrame &&
        bridgeQueueAgeMs >= 0 &&
        bridgeQueueAgeMs > staleBridgeThresholdMs;

    const bool captureMarkedKeyFrame = isKeyFrame;
    const H264AccessUnitSummary h264Summary = AnalyzeH264AccessUnit(data, size);
    std::optional<uint8_t> resolvedTemporalIndex = temporalIndex;
    if (!resolvedTemporalIndex.has_value()) {
        if (const auto temporalLayerInfo = MfAdapter::ExtractTemporalLayerInfo(data, size)) {
            resolvedTemporalIndex = temporalLayerInfo->temporalId;
        }
    }
    auto recordTemporalMetadata = [](
        uint8_t expectedTemporalLayerCount,
        const std::optional<uint8_t>& observedTemporalIndex,
        std::array<std::atomic<uint64_t>, webrtc::kMaxTemporalStreams>& temporalIdCounts,
        std::atomic<uint64_t>& temporalMetadataMissing) {
        if (expectedTemporalLayerCount <= 1) {
            return;
        }
        if (!observedTemporalIndex.has_value()) {
            temporalMetadataMissing.fetch_add(1, std::memory_order_relaxed);
            return;
        }
        const uint8_t temporalId = observedTemporalIndex.value();
        if (temporalId < temporalIdCounts.size()) {
            temporalIdCounts[temporalId].fetch_add(1, std::memory_order_relaxed);
        } else {
            temporalMetadataMissing.fetch_add(1, std::memory_order_relaxed);
        }
    };
    isKeyFrame = h264Summary.hasIdr;
    if (captureMarkedKeyFrame && !isKeyFrame) {
        const uint64_t mismatchCount = h264CleanPointWithoutIdr_.fetch_add(1) + 1;
        if (mismatchCount <= 5 || mismatchCount % 300 == 0) {
            Log(
                "warn",
                "[H264Keyframe] Demoting capture clean point without IDR: count=" +
                    std::to_string(mismatchCount) +
                    " branch=" + std::to_string(branchIndex) +
                    " tsUs=" + std::to_string(timestampUs) +
                    " size=" + std::to_string(size) +
                    " " + DescribeH264AccessUnitSummary(h264Summary));
        }
        if (mismatchCount <= 3 || mismatchCount % 120 == 0) {
            requestMfIdr = true;
        }
    } else if (!captureMarkedKeyFrame && isKeyFrame) {
        const uint64_t mismatchCount = h264IdrWithoutCleanPoint_.fetch_add(1) + 1;
        if (mismatchCount <= 5 || mismatchCount % 300 == 0) {
            Log(
                "warn",
                "[H264Keyframe] Promoting IDR frame missing capture clean point: count=" +
                    std::to_string(mismatchCount) +
                    " branch=" + std::to_string(branchIndex) +
                    " tsUs=" + std::to_string(timestampUs) +
                    " size=" + std::to_string(size) +
                    " " + DescribeH264AccessUnitSummary(h264Summary));
        }
    }

    if (branchIndex != 0) {
        SecondaryVideoBranchState* branchState = nullptr;
        for (auto& candidate : secondaryVideoBranches_) {
            if (candidate && candidate->branchIndex == branchIndex) {
                branchState = candidate.get();
                break;
            }
        }
        if (!branchState || !branchState->queue || !branchState->mfAdapter) {
            {
                std::lock_guard<std::mutex> lock(unmappedEvidenceMutex_);
                unmappedCaptureOffered_.Record(static_cast<uint64_t>(size));
                unmappedInvalidBranchRejected_.Record(static_cast<uint64_t>(size));
            }
            return makePrimaryResult(false, "unknown_branch");
        }

        if (branchState->encodingIndex < RidDeliveryEvidenceLedger::Capacity) {
            ridDeliveryEvidence_.RecordCaptureOffered(
                branchState->encodingIndex,
                static_cast<uint64_t>(size));
            pendingFeedDecision = branchState->encodingIndex;
            lastCaptureTimestampUsByEncoding_[branchState->encodingIndex].store(
                timestampUs,
                std::memory_order_relaxed);
        }

        if (!producing_ || paused_()) {
            recordFeedRejected(
                branchState->encodingIndex,
                producing_ ? FeedRejectionDisposition::Paused : FeedRejectionDisposition::NotProducing,
                static_cast<uint64_t>(size));
            return makeBranchResult(false, producing_ ? "paused" : "not_producing", branchState);
        }
        const bool activationPending = !mediaFeedEnabled_.load();
        if (ShouldRejectDeferredActivationFrame(activationPending, isKeyFrame)) {
            recordFeedRejected(
                branchState->encodingIndex,
                FeedRejectionDisposition::ActivationDeferred,
                static_cast<uint64_t>(size));
            return makeBranchResult(false, "activation_deferred", branchState);
        }

        const uint32_t previousWidth = branchState->width.load();
        const uint32_t previousHeight = branchState->height.load();
        const bool formatChanged =
            previousWidth > 0 &&
            previousHeight > 0 &&
            width > 0 &&
            height > 0 &&
            (previousWidth != width || previousHeight != height);
        if (formatChanged) {
            branchState->seenFirstKeyframe.store(false);
            branchState->directPushResyncPending.store(true);
            if (branchState->queue) {
                branchState->queue->Clear(false);
            }
            if (branchState->mfAdapter) {
                branchState->mfAdapter->ClearCache();
            }
            Log(
                "info",
                std::string("[Simulcast] Branch format change: branch=") +
                    std::to_string(branchIndex) + " " +
                    std::to_string(previousWidth) + "x" + std::to_string(previousHeight) +
                    " -> " + std::to_string(width) + "x" + std::to_string(height) +
                    ". Waiting for a fresh keyframe."
            );
        }

        if (!transportCompleted_()) {
            branchState->droppedBeforeTransport++;
            recordFeedRejected(
                branchState->encodingIndex,
                FeedRejectionDisposition::TransportNotCompleted,
                static_cast<uint64_t>(size));
            return makeBranchResult(false, "transport_not_completed", branchState);
        }

        recordTemporalMetadata(
            branchState->temporalLayerCount,
            resolvedTemporalIndex,
            branchState->temporalIdCounts,
            branchState->temporalMetadataMissing);
        branchState->width.store(width);
        branchState->height.store(height);
        branchState->framesReceived++;

        if (staleBridgeDelta) {
            branchState->seenFirstKeyframe.store(false);
            branchState->directPushResyncPending.store(true);
            branchState->queue->Clear();
            recordFeedRejected(
                branchState->encodingIndex,
                FeedRejectionDisposition::StaleBridgeDelta,
                static_cast<uint64_t>(size));
            requestMfIdr = true;
            Log("warn", std::string("[TimingDiag] Dropping stale secondary delta before WebRTC: branch=") +
                std::to_string(branchIndex) +
                " bridgeAge=" + std::to_string(bridgeQueueAgeMs) +
                "ms threshold=" + std::to_string(staleBridgeThresholdMs) +
                "ms tsUs=" + std::to_string(timestampUs));
            return makeBranchResult(false, "stale_bridge_delta", branchState, true);
        }

        std::vector<uint8_t> keyframeParameterSets;
        if (isKeyFrame) {
            branchState->keyframesReceived++;
            if (auto extracted = branchState->mfAdapter->ExtractSpsPps(data, size)) {
                keyframeParameterSets = std::move(*extracted);
            } else {
                keyframeParameterSets = branchState->mfAdapter->GetCachedSpsPps();
            }
        }

        if (!branchState->seenFirstKeyframe.load()) {
            if (isKeyFrame) {
                branchState->seenFirstKeyframe.store(true);
            } else {
                branchState->droppedBeforeFirstKeyframe++;
                recordFeedRejected(
                    branchState->encodingIndex,
                    FeedRejectionDisposition::WaitingForKeyframe,
                    static_cast<uint64_t>(size));
                return makeBranchResult(false, "waiting_for_keyframe", branchState);
            }
        }

        const bool channelReady = videoChannelReady_.load();
        const size_t replacedFrames = DiscardQueuedFramesForResync(
            *branchState->queue,
            channelReady,
            channelReady && GetSteadyTimeUs() < videoLatestFrameRecoveryUntilUs_.load());
        if (replacedFrames > 0) {
            branchState->directPushResyncPending.store(true);
            if (!isKeyFrame) {
                branchState->seenFirstKeyframe.store(false);
                branchState->droppedBeforeFirstKeyframe++;
                recordFeedRejected(
                    branchState->encodingIndex,
                    FeedRejectionDisposition::WaitingForKeyframe,
                    static_cast<uint64_t>(size));
                requestMfIdr = true;
                return makeBranchResult(false, "latest_frame_resync_waiting_for_keyframe", branchState, true);
            }
        }

        EncodedFrame frame = sinkBuffer
            ? EncodedFrame(std::move(*sinkBuffer), timestampUs, isKeyFrame, width, height)
            : EncodedFrame(data, size, timestampUs, isKeyFrame, width, height);
        frame.temporalIndex = resolvedTemporalIndex;
        if (!keyframeParameterSets.empty()) {
            frame.spsPps = std::move(keyframeParameterSets);
        }

        const bool queued = branchState->queue->Push(std::move(frame));
        pendingFeedDecision.reset();
        if (!queued) {
            Log("warn", std::string("[Simulcast] Secondary branch queue overflow: branch=") +
                std::to_string(branchIndex) + " encoding=" +
                std::to_string(branchState->encodingIndex));
            const size_t drainedFrames = branchState->queue->DrainStaleFrames();
            if (drainedFrames == 0) {
                branchState->queue->Clear();
                branchState->seenFirstKeyframe.store(false);
                branchState->directPushResyncPending.store(true);
                requestMfIdr = true;
                return makeBranchResult(false, "queue_overflow_resync", branchState, true);
            }
            branchState->directPushResyncPending.store(true);
            return makeBranchResult(false, "queue_overflow_drained", branchState);
        }
        if (activationPending) {
            feedLock.unlock();
            feedWait.Released();
            const auto outcome = TryActivateDeferredSenderFromQueuedKeyframes();
            if (outcome == VideoActivationOutcome::Failed) return makeBranchResult(false, "activation_failed", branchState);
            if (outcome == VideoActivationOutcome::Retired) return makeBranchResult(false, "activation_retired", branchState);
        }
        return makeBranchResult(true, "accepted", branchState);
    }

    const size_t offeredPrimaryEncodingIndex =
        primaryEncodingIndex_.load(std::memory_order_relaxed);
    if (offeredPrimaryEncodingIndex < RidDeliveryEvidenceLedger::Capacity) {
        ridDeliveryEvidence_.RecordCaptureOffered(
            offeredPrimaryEncodingIndex,
            static_cast<uint64_t>(size));
        pendingFeedDecision = offeredPrimaryEncodingIndex;
        lastCaptureTimestampUsByEncoding_[offeredPrimaryEncodingIndex].store(
            timestampUs,
            std::memory_order_relaxed);
    }

    std::string inputStatsMessage;
    std::optional<json> inputDiagnosticPayload;
    uint64_t feedCounterValue = 0;

    {
        std::lock_guard<std::mutex> inputLock(inputTimingMutex_);
        feedCounterValue = ++feedCounter_;
        inputFrameCount_++;
        InputTimingSample inputSample;
        bool setsMaximumCaptureGap = false;
        bool setsMaximumWallGap = false;
        bool setsLifetimeMaximumCaptureGap = false;
        bool setsLifetimeMaximumWallGap = false;
        inputSample.inputSequence = ++inputSequence_;
        lifetimeInputFrameCount_++;

        if (timestampUs > 0) {
            inputSample.captureTimestampUs = timestampUs;
            inputSample.captureTimestampValid = true;
            if (lastInputTimestampUs_ > 0) {
                const int64_t captureGapUs = timestampUs - lastInputTimestampUs_;
                if (captureGapUs > 0) {
                    inputSample.captureGapUs = captureGapUs;
                    inputSample.captureGapValid = true;
                    captureClockReason_ = "valid";
                    if (captureGapUs > maxInterFrameGapUs_) {
                        maxInterFrameGapUs_ = captureGapUs;
                        setsMaximumCaptureGap = true;
                    }
                    if (captureGapUs > lifetimeMaxCaptureGapUs_) {
                        lifetimeMaxCaptureGapUs_ = captureGapUs;
                        setsLifetimeMaximumCaptureGap = true;
                    }
                } else {
                    captureClockResetCount_++;
                    captureClockReason_ = "nonpositive-gap";
                }
            } else {
                captureClockReason_ = "missing-previous";
            }
            lastInputTimestampUs_ = timestampUs;
        } else {
            captureClockInvalidCount_++;
            captureClockReason_ = "missing-current";
            lastInputTimestampUs_ = 0;
        }

        if (nowUs > 0) {
            inputSample.wallArrivalUs = nowUs;
            inputSample.wallArrivalValid = true;
            if (lastInputWallTimeUs_ > 0) {
                const int64_t wallGapUs = nowUs - lastInputWallTimeUs_;
                if (wallGapUs > 0) {
                    inputSample.wallGapUs = wallGapUs;
                    inputSample.wallGapValid = true;
                    wallClockReason_ = "valid";
                    if (wallGapUs > maxWallTimeGapUs_) {
                        maxWallTimeGapUs_ = wallGapUs;
                        setsMaximumWallGap = true;
                    }
                    if (wallGapUs > lifetimeMaxWallGapUs_) {
                        lifetimeMaxWallGapUs_ = wallGapUs;
                        setsLifetimeMaximumWallGap = true;
                    }
                } else {
                    wallClockResetCount_++;
                    wallClockReason_ = "nonpositive-gap";
                }
            } else {
                wallClockReason_ = "missing-previous";
            }
            lastInputWallTimeUs_ = nowUs;
        } else {
            wallClockInvalidCount_++;
            wallClockReason_ = "missing-current";
            lastInputWallTimeUs_ = 0;
        }

        if (setsMaximumCaptureGap) {
            maxCaptureGapSample_ = inputSample;
        }
        if (setsMaximumWallGap) {
            maxWallGapSample_ = inputSample;
        }
        if (setsLifetimeMaximumCaptureGap) {
            lifetimeMaxCaptureGapSample_ = inputSample;
        }
        if (setsLifetimeMaximumWallGap) {
            lifetimeMaxWallGapSample_ = inputSample;
        }

        if (nowMs - lastInputStatsTimeMs_ >= 1000) {
            const auto inputQueueStats = frameQueue_.GetStats();
            const int64_t frameCount = inputFrameCount_;
            const int64_t maxGap = maxInterFrameGapUs_;
            const double inputFps = frameCount * 1000.0 / (nowMs - lastInputStatsTimeMs_);
            double targetFps = webrtcTargetFramerateFps_.load();
            if (!(targetFps > 1.0)) {
                targetFps = inputFps > 1.0 ? inputFps : 75.0;
            }
            const int64_t expectedGapUs = static_cast<int64_t>(1000000.0 / targetFps);
            const int64_t irregularThresholdUs = std::max<int64_t>(expectedGapUs * 8, 125000);
            inputStatsMessage = std::string("[InputStats] Stats: ") +
                "inputFps=" + std::to_string(inputFps).substr(0, 5) +
                ", maxGap=" + std::to_string(maxGap / 1000) + "ms" +
                ", lastTsGap=" + std::to_string(inputSample.captureGapUs / 1000) + "ms" +
                ", queueSize=" + std::to_string(inputQueueStats.currentSize) +
                ", targetFps=" + std::to_string(webrtcTargetFramerateFps_.load()).substr(0, 5) +
                ", framesReceived=" + std::to_string(framesReceived_.load());

            const bool irregularInput = maxGap > irregularThresholdUs;
            if (irregularInput) {
                irregularInputWarningStreak_++;
            } else {
                irregularInputWarningStreak_ = 0;
            }

            const bool hasCadenceSample = frameCount >= std::max<int64_t>(
                10,
                static_cast<int64_t>(std::ceil(targetFps / 4.0)));
            const bool shouldWarnIrregularInput =
                irregularInput &&
                (inputQueueStats.currentSize > 0 || (hasCadenceSample && irregularInputWarningStreak_ >= 2));
            const uint64_t intervalSequence = ++inputDiagnosticIntervalSequence_;
            auto sampleJson = [](const InputTimingSample& sample) {
                return json{
                    {"inputSequence", sample.inputSequence},
                    {"captureTimestampUs", sample.captureTimestampValid ? json(sample.captureTimestampUs) : json(nullptr)},
                    {"captureGapUs", sample.captureGapValid ? json(sample.captureGapUs) : json(nullptr)},
                    {"wallArrivalUs", sample.wallArrivalValid ? json(sample.wallArrivalUs) : json(nullptr)},
                    {"wallGapUs", sample.wallGapValid ? json(sample.wallGapUs) : json(nullptr)}
                };
            };
            lastInputTimingInterval_ = {
                {"intervalSequence", intervalSequence},
                {"endedWallUs", nowUs},
                {"sampleCount", frameCount},
                {"inputFps", inputFps},
                {"targetFps", targetFps},
                {"expectedGapUs", expectedGapUs},
                {"irregularThresholdUs", irregularThresholdUs},
                {"irregular", irregularInput},
                {"maxCaptureGapUs", maxGap},
                {"maxWallGapUs", maxWallTimeGapUs_},
                {"maxCaptureGapSample", maxCaptureGapSample_.inputSequence > 0
                    ? sampleJson(maxCaptureGapSample_)
                    : json(nullptr)},
                {"maxWallGapSample", maxWallGapSample_.inputSequence > 0
                    ? sampleJson(maxWallGapSample_)
                    : json(nullptr)},
                {"queueSize", inputQueueStats.currentSize},
                {"queueOldestAgeMs", inputQueueStats.oldestFrameAgeMs}
            };
            if (shouldWarnIrregularInput) {
                const bool recoveryActive = GetSteadyTimeUs() < videoLatestFrameRecoveryUntilUs_.load();
                auto identitySegment = [](const std::string& value) {
                    if (value.empty()) {
                        return std::string("null");
                    }
                    static constexpr char hex[] = "0123456789abcdef";
                    std::string encoded = "hex-";
                    encoded.reserve(4 + value.size() * 2);
                    for (const unsigned char byte : value) {
                        encoded.push_back(hex[byte >> 4]);
                        encoded.push_back(hex[byte & 0x0f]);
                    }
                    return encoded;
                };
                const std::string diagnosticId =
                    std::string("native-input:") +
                    identitySegment(nativeInputSessionId_) + ":" +
                    identitySegment(nativeInputProducerId_) + ":" +
                    std::to_string(nativeInputEpoch_) + ":" +
                    std::to_string(intervalSequence);
                inputDiagnosticPayload = json{
                    {"schemaVersion", 1},
                    {"diagnosticId", diagnosticId},
                    {"nativeInputEpoch", nativeInputEpoch_},
                    {"nativeProducerId", nativeInputProducerId_.empty() ? json(nullptr) : json(nativeInputProducerId_)},
                    {"nativeSessionId", nativeInputSessionId_.empty() ? json(nullptr) : json(nativeInputSessionId_)},
                    {"intervalSequence", intervalSequence},
                    {"sampleCount", frameCount},
                    {"targetFps", targetFps},
                    {"expectedGapUs", expectedGapUs},
                    {"irregularThresholdUs", irregularThresholdUs},
                    {"triggerSample", sampleJson(maxCaptureGapSample_)},
                    {"maxWallSample", maxWallGapSample_.inputSequence > 0
                        ? sampleJson(maxWallGapSample_)
                        : json(nullptr)},
                    {"clockEvidence", {
                        {"captureClockReason", captureClockReason_},
                        {"captureInvalidCount", captureClockInvalidCount_},
                        {"captureResetCount", captureClockResetCount_},
                        {"wallClockReason", wallClockReason_},
                        {"wallInvalidCount", wallClockInvalidCount_},
                        {"wallResetCount", wallClockResetCount_}
                    }},
                    {"queue", {
                        {"currentSize", inputQueueStats.currentSize},
                        {"currentOldestAgeMs", inputQueueStats.oldestFrameAgeMs},
                        {"maxLatencyUs", std::max<int64_t>(0, maxQueueLatencyUs_.load())},
                        {"droppedFrames", inputQueueStats.totalDropped - inputQueueDroppedFramesBaseline_},
                        {"currentBytes", inputQueueStats.currentBytes},
                        {"droppedBytes", inputQueueStats.totalDroppedBytes - inputQueueDroppedBytesBaseline_}
                    }},
                    {"triggerTimeouts", {
                        {"beforeDelivery", videoTriggerTimeoutBeforeDeliver_.load()},
                        {"afterDelivery", videoTriggerTimeoutAfterDeliver_.load()}
                    }},
                    {"recovery", {
                        {"active", recoveryActive},
                        {"entries", videoLatestFrameRecoveryEntries_.load()}
                    }},
                    {"readiness", {
                        {"producing", producing_.load()},
                        {"streamReady", videoChannelReady_.load()},
                        {"transportReady", transportCompleted_()}
                    }},
                    {"faultCounters", {
                        {"droppedBeforeFirstKeyframe", droppedDeltaFrames_.load() - droppedDeltaFramesBaseline_},
                        {"droppedBeforeTransport", droppedBeforeTransport_.load() - droppedBeforeTransportBaseline_},
                        {"softTriggerRetries", videoTriggerSoftRetries_.load() - videoTriggerSoftRetriesBaseline_},
                        {"staleTriggerDequeues", videoTriggerStaleDequeues_.load() - videoTriggerStaleDequeuesBaseline_},
                        {"fallbackTriggerDequeues", videoTriggerFallbackDequeues_.load() - videoTriggerFallbackDequeuesBaseline_}
                    }}
                };
                if (!irregularInputActive_) {
                    irregularInputActive_ = true;
                }
            } else if (!irregularInput) {
                irregularInputActive_ = false;
            }

            inputFrameCount_ = 0;
            maxInterFrameGapUs_ = 0;
            maxWallTimeGapUs_ = 0;
            maxCaptureGapSample_ = InputTimingSample{};
            maxWallGapSample_ = InputTimingSample{};
            captureClockInvalidCount_ = 0;
            captureClockResetCount_ = 0;
            wallClockInvalidCount_ = 0;
            wallClockResetCount_ = 0;
            droppedDeltaFramesBaseline_ = droppedDeltaFrames_.load();
            droppedBeforeTransportBaseline_ = droppedBeforeTransport_.load();
            videoTriggerSoftRetriesBaseline_ = videoTriggerSoftRetries_.load();
            videoTriggerStaleDequeuesBaseline_ = videoTriggerStaleDequeues_.load();
            videoTriggerFallbackDequeuesBaseline_ = videoTriggerFallbackDequeues_.load();
            captureClockReason_ = "missing-previous";
            wallClockReason_ = "missing-previous";
            lastInputStatsTimeMs_ = nowMs;
        }
    }

    if (!inputStatsMessage.empty()) {
        Log("info", inputStatsMessage);
    }
    if (inputDiagnosticPayload.has_value()) {
        Log("warn", std::string("[InputDiag] ") + inputDiagnosticPayload->dump());
    }
    const uint32_t previousWidth = currentWidth_.load();
    const uint32_t previousHeight = currentHeight_.load();
    const bool formatChanged =
        previousWidth > 0 &&
        previousHeight > 0 &&
        width > 0 &&
        height > 0 &&
        (previousWidth != width || previousHeight != height);
    if (formatChanged) {
        seenFirstKeyframe_.store(false);
        frameQueue_.Clear(false);
        mfAdapter_.ClearCache();
        EnterLatestFrameRecoveryMode("primary format change");
        Log(
            "info",
            std::string("Primary format change: ") +
                std::to_string(previousWidth) + "x" + std::to_string(previousHeight) +
                " -> " + std::to_string(width) + "x" + std::to_string(height) +
                ". Waiting for a fresh keyframe."
        );
    }

    // Store current frame's queued timestamp for dequeue comparison
    lastQueuedFrameTimestampUs_.store(timestampUs);

    if (feedCounterValue % 300 == 1) { // Every ~4 seconds at 75fps
        Log("debug", "FeedEncodedFrame: producing=" + std::to_string(producing_.load()) +
            ", paused=" + std::to_string(paused_()) +
            ", size=" + std::to_string(size) +
            ", keyframe=" + std::to_string(isKeyFrame) +
            ", dims=" + std::to_string(width) + "x" + std::to_string(height) +
            ", durationUs=" + std::to_string(durationUs) +
            ", bridgeAgeMs=" + std::to_string(bridgeQueueAgeMs) +
            ", hasVideoSource=" + std::to_string(videoTrackSource_ != nullptr));
    }

    if (!producing_ || paused_()) {
        recordFeedRejected(
            offeredPrimaryEncodingIndex,
            producing_ ? FeedRejectionDisposition::Paused : FeedRejectionDisposition::NotProducing,
            static_cast<uint64_t>(size));
        return makePrimaryResult(false, producing_ ? "paused" : "not_producing");
    }

    // Gate frames until transport DTLS is completed (state == "completed")
    // Frames sent during "connected" but before "completed" return ERROR_SEND_FAILED
    if (!transportCompleted_()) {
        droppedBeforeTransport_++;
        if (droppedBeforeTransport_.load() % 60 == 1) {
            Log("debug", "Waiting for transport completion, dropped " +
                std::to_string(droppedBeforeTransport_.load()) + " frames so far");
        }
        recordFeedRejected(
            offeredPrimaryEncodingIndex,
            FeedRejectionDisposition::TransportNotCompleted,
            static_cast<uint64_t>(size));
        return makePrimaryResult(false, "transport_not_completed");
    }

    const bool activationPending = !mediaFeedEnabled_.load();
    if (ShouldRejectDeferredActivationFrame(activationPending, isKeyFrame)) {
        recordFeedRejected(
            offeredPrimaryEncodingIndex,
            FeedRejectionDisposition::ActivationDeferred,
            static_cast<uint64_t>(size));
        return makePrimaryResult(false, "activation_deferred");
    }

    if (staleBridgeDelta) {
        EnterLatestFrameRecoveryMode("stale bridge delta");
        frameQueue_.Clear();
        pendingVideoTriggerTracker_.Clear();
        seenFirstKeyframe_.store(false);
        videoTimingResetPending_.store(true);
        recordFeedRejected(
            offeredPrimaryEncodingIndex,
            FeedRejectionDisposition::StaleBridgeDelta,
            static_cast<uint64_t>(size));
        requestMfIdr = true;
        Log("warn", std::string("[TimingDiag] Dropping stale primary delta before WebRTC: ") +
            "bridgeAge=" + std::to_string(bridgeQueueAgeMs) +
            "ms threshold=" + std::to_string(staleBridgeThresholdMs) +
            "ms tsUs=" + std::to_string(timestampUs));
        return makePrimaryResult(false, "stale_bridge_delta", true);
    }

    // IMPORTANT: Drop delta frames until we see the first keyframe.
    // H.264 delta frames (P/B frames) cannot be decoded without the reference
    // frame from a preceding IDR (keyframe). If we start mid-GOP, sending
    // delta frames results in black video on the receiver.
    if (!seenFirstKeyframe_.load()) {
        if (isKeyFrame) {
            // First keyframe arrived! Now we can start sending frames.
            seenFirstKeyframe_.store(true);
            Log("info", "First keyframe received - starting to send frames. "
                "Dropped " + std::to_string(droppedDeltaFrames_.load()) + " delta frames while waiting.");
        } else {
            // Still waiting for first keyframe - drop this delta frame
            droppedDeltaFrames_++;
            if (droppedDeltaFrames_ % 60 == 1) {
                Log("debug", "Waiting for first keyframe, dropped " +
                    std::to_string(droppedDeltaFrames_.load()) + " delta frames so far");
            }
            recordFeedRejected(
                offeredPrimaryEncodingIndex,
                FeedRejectionDisposition::WaitingForKeyframe,
                static_cast<uint64_t>(size));
            return makePrimaryResult(false, "waiting_for_keyframe");
        }
    }

    // Update current dimensions
    currentWidth_.store(width);
    currentHeight_.store(height);

    // Update statistics
    recordTemporalMetadata(
        primaryTemporalLayerCount_.load(),
        resolvedTemporalIndex,
        primaryTemporalIdCounts_,
        primaryTemporalMetadataMissing_);
    framesReceived_++;
    std::vector<uint8_t> keyframeParameterSets;
    if (isKeyFrame) {
        keyframesReceived_++;

        // Refresh cached SPS/PPS whenever the encoder includes them on an IDR.
        // Some recovery keyframes do not carry SPS/PPS inline, so snapshot the
        // latest known parameter sets onto the queued frame as well.
        if (auto extracted = mfAdapter_.ExtractSpsPps(data, size)) {
            keyframeParameterSets = std::move(*extracted);
        } else {
            keyframeParameterSets = mfAdapter_.GetCachedSpsPps();
        }
    }

    const bool channelReady = videoChannelReady_.load();
    const size_t replacedFrames = DiscardQueuedFramesForResync(
        frameQueue_,
        channelReady,
        channelReady && GetSteadyTimeUs() < videoLatestFrameRecoveryUntilUs_.load());
    if (replacedFrames > 0) {
        videoStartupFramesReplaced_.fetch_add(replacedFrames);
        if (!isKeyFrame) {
            seenFirstKeyframe_.store(false);
            droppedDeltaFrames_++;
            recordFeedRejected(
                offeredPrimaryEncodingIndex,
                FeedRejectionDisposition::WaitingForKeyframe,
                static_cast<uint64_t>(size));
            requestMfIdr = true;
            return makePrimaryResult(false, "latest_frame_resync_waiting_for_keyframe", true);
        }
    }

    // Push to queue
    EncodedFrame frame = sinkBuffer
        ? EncodedFrame(std::move(*sinkBuffer), timestampUs, isKeyFrame, width, height)
        : EncodedFrame(data, size, timestampUs, isKeyFrame, width, height);
    frame.temporalIndex = resolvedTemporalIndex;
    if (!keyframeParameterSets.empty()) {
        frame.spsPps = std::move(keyframeParameterSets);
    }
    const bool queued = frameQueue_.Push(std::move(frame));
    pendingFeedDecision.reset();
    if (!queued) {
        auto queueStats = frameQueue_.GetStats();
        Log("warn", std::string("[TimingDiag] Queue overflow: dropped frames under backpressure; ") +
            "queueSize=" + std::to_string(queueStats.currentSize) +
            ", queueAge=" + std::to_string(queueStats.oldestFrameAgeMs) + "ms. " +
            "Clearing backlog and requesting keyframe resync.");
        LogVideoPressureSnapshot("queue_overflow");

        // Once the queue drops frames, the H.264 reference chain is no longer
        // trustworthy. Flush pending data, wait for a fresh IDR, and re-anchor
        // the fake-frame clock on the next delivery.
        EnterLatestFrameRecoveryMode("queue overflow");
        frameQueue_.Clear();
        pendingVideoTriggerTracker_.Clear();
        seenFirstKeyframe_.store(false);
        videoTimingResetPending_.store(true);
        requestMfIdr = true;
        return makePrimaryResult(false, "queue_overflow_resync", true);
    }

    if (activationPending) {
        feedLock.unlock();
        feedWait.Released();
        const auto outcome = TryActivateDeferredSenderFromQueuedKeyframes();
        if (outcome == VideoActivationOutcome::Failed) return makePrimaryResult(false, "activation_failed");
        if (outcome == VideoActivationOutcome::Retired) return makePrimaryResult(false, "activation_retired");
        if (outcome == VideoActivationOutcome::Pending) return makePrimaryResult(true, "activation_waiting_for_keyframes");
    }

    if (isKeyFrame && keyframeObservedCallback_) {
        observeKeyframe = true;
    }

    // When direct push is active, the push thread pops from the queue and
    // calls OnEncodedImage directly — skip the fake frame trigger path.
    if (directPushEnabled_.load()) {
        return makePrimaryResult(true, "accepted_direct_push");
    }

    // Drive WebRTC from the queue instead of pushing a fake frame for every
    // captured frame. This keeps one trigger aligned with one queued H.264
    // frame even if WebRTC coalesces or drops source frames under load.
    ScheduleQueuedFrameDelivery();
    return makePrimaryResult(true, "accepted");
    };
    auto result = feedFrame();
    if (requestMfIdr) ForceMfIdr();
    if (observeKeyframe) keyframeObservedCallback_(timestampUs, width, height);
    return result;
    } catch (...) {
    auto failure = std::current_exception();
    if (pendingFeedDecision) {
        try {
            ridDeliveryEvidence_.RecordFeedRejected(*pendingFeedDecision, FeedRejectionDisposition::Failed,
                static_cast<uint64_t>(size));
        } catch (...) {
            frameSettlementFailure_.Retain(-1, std::current_exception());
        }
    }
    const auto outcome = SettleActivationFailure(failure);
    return FeedEncodedFrameResult{false,
        outcome == VideoActivationOutcome::Retired ? "activation_retired" : "feed_failed", 0, -1, false};
    }

        }();
    }, OwnedBoundaryCompletion{});
    operation.Complete(result.reason.data());
    return result;
}

void VideoDeliveryPipelineOwner::RequestKeyframe() {
    Log("debug", "Manual keyframe requested");
    externalKeyframeRequests_++;
    ForceMfIdr();
}

bool VideoDeliveryPipelineOwner::RequestWebRtcKeyframe() {
    bool result = false;
    RunOwnedBoundary(frameSettlementFailure_, "webrtc-keyframe-callback-entry", [&] {
        RetainedOwnerFailure callbackFailure;
        if (!RunOwnedBoundary(callbackFailure, "webrtc-keyframe-callback", [&] {
        result = [&]() -> bool {
    const int64_t nowMs = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count();
    int64_t lastRequestAtMs = lastWebRtcKeyframeRequestAtMs_.load();
    while (true) {
        if (lastRequestAtMs > 0 && nowMs - lastRequestAtMs < kWebRtcKeyframeRequestMinIntervalMs) {
            webrtcKeyframeRequestsSuppressed_++;
            return false;
        }
        if (lastWebRtcKeyframeRequestAtMs_.compare_exchange_weak(lastRequestAtMs, nowMs)) {
            break;
        }
    }
    webrtcKeyframeRequests_++;
    Log("debug", "WebRTC keyframe request forwarded to encoder");
    return ForceMfIdr();

        }();
    }, OwnedBoundaryCompletion{})) SettleActivationFailure(callbackFailure.Cause());
    }, OwnedBoundaryCompletion{});
    return result;
}

void VideoDeliveryPipelineOwner::HandleCaptureLifecycleState(const std::string& state, const std::string& reason) {
    if (state != "resizing" && state != "ready") {
        return;
    }

    size_t primaryQueuedFrames = 0;
    uint64_t primaryQueuedBytes = 0;
    size_t secondaryQueuedFrames = 0;
    uint64_t secondaryQueuedBytes = 0;
    size_t secondaryBranchCount = 0;

    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (closing_() || !initialized_()) {
            return;
        }

        if (state == "resizing") {
            const auto primaryQueueStats = frameQueue_.GetStats();
            primaryQueuedFrames = primaryQueueStats.currentSize;
            primaryQueuedBytes = primaryQueueStats.currentBytes;

            seenFirstKeyframe_.store(false);
            videoTimingResetPending_.store(true);

            // The feed thread updates dimensions when it receives the first frame at the new size.
            for (auto& branchState : secondaryVideoBranches_) {
                if (!branchState) {
                    continue;
                }

                secondaryBranchCount++;

                if (branchState->queue) {
                    const auto branchQueueStats = branchState->queue->GetStats();
                    secondaryQueuedFrames += branchQueueStats.currentSize;
                    secondaryQueuedBytes += branchQueueStats.currentBytes;
                }

                branchState->seenFirstKeyframe.store(false);
            }

            EnterLatestFrameRecoveryMode("capture lifecycle resize");
        } else {
            videoTimingResetPending_.store(true);
        }
    }

    if (state == "resizing") {
        std::ostringstream message;
        message
            << "[CaptureLifecycle] Native sender armed resize recovery"
            << " reason=" << (reason.empty() ? "unknown" : reason)
            << " primaryQueued=" << primaryQueuedFrames
            << " primaryBytes=" << primaryQueuedBytes
            << " secondaryQueued=" << secondaryQueuedFrames
            << " secondaryBytes=" << secondaryQueuedBytes
            << " branches=" << secondaryBranchCount;
        Log("info", message.str());
    } else {
        Log(
            "info",
            std::string("[CaptureLifecycle] Native sender marked pipeline ready") +
                " reason=" + (reason.empty() ? "unknown" : reason));
    }
}

void VideoDeliveryPipelineOwner::InvalidateRtcStatsCacheForEvidence()
{
    rtcStatsCache_.Invalidate();
}

void VideoDeliveryPipelineOwner::CloseDeliveryAdmission()
{
    {
        std::lock_guard<std::mutex> feedLock(mediaKeyFeedMutex_);
        mediaFeedEnabled_.store(false, std::memory_order_release);
        if (ridDeliveryEvidence_.State() == RidDeliveryEvidenceLedger::LifecycleState::Active) {
            ridDeliveryEvidence_.CloseAdmission();
        }
    }
    frameQueue_.Clear(false);
    for (auto& branchState : secondaryVideoBranches_) {
        if (branchState && branchState->queue) branchState->queue->Clear(false);
    }
}

void VideoDeliveryPipelineOwner::DrainDelivery()
{
    ridDeliveryEvidence_.WaitForDrain();
}

void VideoDeliveryPipelineOwner::SealDeliveryEvidence()
{
    ridDeliveryEvidence_.SealTerminal();
}

void VideoDeliveryPipelineOwner::CompleteDeliveryLifecycleForClose()
{
    auto state = ridDeliveryEvidence_.State();
    if (state == RidDeliveryEvidenceLedger::LifecycleState::Active) {
        CloseDeliveryAdmission();
        state = RidDeliveryEvidenceLedger::LifecycleState::Draining;
    }
    if (state == RidDeliveryEvidenceLedger::LifecycleState::Draining) {
        auto fence = ridDeliveryEvidence_.Fence();
        if (!fence.directPushStopped) StopDirectPushThread();
        if (!fence.produceThreadJoined) JoinProduceThread();
        DrainDelivery();
        state = RidDeliveryEvidenceLedger::LifecycleState::Drained;
    }
    if (state == RidDeliveryEvidenceLedger::LifecycleState::Drained) {
        SealDeliveryEvidence();
    }
}

void VideoDeliveryPipelineOwner::AppendDiagnostics(
    json& stats,
    mediasoupclient::SendTransport* transport,
    std::optional<RateControlCursorRequest> rateControlCursorRequest,
    RtcStatsCache::CollectionMode rtcStatsCollectionMode) const
{
    auto videoQueueStats = frameQueue_.GetStats();
    const auto triggerSnapshot = pendingVideoTriggerTracker_.GetSnapshot();
    PassthroughEncoder::DebugStatsSnapshot encoderStats;
    WithEncoderFactory([&](PassthroughEncoderFactory& factory) {
        encoderStats = factory.GetDebugStatsSnapshot();
        return true;
    });
    const json inputTimingDiagnostics = BuildInputTimingDiagnostics();
    const auto directPushTaskQueue = directPushTaskQueue_.Snapshot();
    json lastSenderPressureSnapshot;
    {
        std::lock_guard<std::mutex> lock(pressureSnapshotMutex_);
        lastSenderPressureSnapshot = lastSenderPressureSnapshot_.is_null()
            ? json(nullptr)
            : lastSenderPressureSnapshot_;
    }
    const int64_t channelFirstReadyUs = videoChannelFirstReadyAtUs_.load();
    const int64_t bootstrapCompletedAtUs = videoStartupBootstrapCompletedAtUs_.load();
    const int64_t startupBootstrapWaitMs =
        (channelFirstReadyUs > 0 && bootstrapCompletedAtUs >= channelFirstReadyUs)
            ? (bootstrapCompletedAtUs - channelFirstReadyUs) / 1000
            : 0;
    const int64_t nowUs = GetSteadyTimeUs();
    const int64_t latestFrameRecoveryRemainingMs =
        videoLatestFrameRecoveryUntilUs_.load() > nowUs
            ? (videoLatestFrameRecoveryUntilUs_.load() - nowUs) / 1000
            : 0;
    const uint64_t producerGeneration = producerGeneration_.load(std::memory_order_acquire);
    auto rtcStats = rtcStatsCache_.GetSnapshot(
        videoProducer_,
        transport,
        nowUs,
        producerGeneration,
        rtcStatsCollectionMode);
    const json& videoProducerStats = rtcStats.videoProducerStats;
    const json& sendTransportStats = rtcStats.sendTransportStats;

    const json* outboundStats = FindVideoOutboundRtpStats(videoProducerStats);
    const std::string remoteInboundId = outboundStats
        ? outboundStats->value("remoteId", "")
        : std::string();
    const json* remoteInboundStats = FindRemoteInboundVideoStats(videoProducerStats, remoteInboundId);
    const json* transportStats = FindRtcStatsEntryByType(sendTransportStats, "transport");
    const json* selectedCandidatePairStats = FindSelectedCandidatePairStats(sendTransportStats);

    const bool outboundStatsAvailable = outboundStats != nullptr;
    const size_t outboundStatsCount = videoProducerStats.is_array()
        ? videoProducerStats.size()
        : 0;
    const int64_t outboundPacketsSent = outboundStats
        ? outboundStats->value("packetsSent", int64_t{0})
        : 0;
    const double outboundTotalPacketSendDelaySec = outboundStats
        ? outboundStats->value("totalPacketSendDelay", 0.0)
        : 0.0;
    const double avgPacketSendDelayMs =
        (outboundPacketsSent > 0 && outboundTotalPacketSendDelaySec > 0.0)
            ? (outboundTotalPacketSendDelaySec * 1000.0) /
                static_cast<double>(outboundPacketsSent)
            : 0.0;
    const double remoteInboundRoundTripTimeMs = remoteInboundStats
        ? remoteInboundStats->value("roundTripTime", 0.0) * 1000.0
        : 0.0;
    const double remoteInboundJitterMs = remoteInboundStats
        ? remoteInboundStats->value("jitter", 0.0) * 1000.0
        : 0.0;
    const int64_t remoteInboundPacketsLost = remoteInboundStats
        ? remoteInboundStats->value("packetsLost", int64_t{0})
        : 0;
    const double remoteInboundFractionLost = remoteInboundStats
        ? remoteInboundStats->value("fractionLost", 0.0)
        : 0.0;
    const double transportCurrentRoundTripTimeMs = selectedCandidatePairStats
        ? selectedCandidatePairStats->value("currentRoundTripTime", 0.0) * 1000.0
        : 0.0;
    const int64_t transportAvailableOutgoingBitrateBps = selectedCandidatePairStats
        ? selectedCandidatePairStats->value("availableOutgoingBitrate", int64_t{0})
        : 0;
    json configuredVideoEncodings = json::array();
    json secondaryBranchStats = json::array();
    auto temporalCountsToJson = [](const std::array<std::atomic<uint64_t>, webrtc::kMaxTemporalStreams>& counts) {
        json result = json::array();
        for (const auto& count : counts) {
            result.push_back(count.load(std::memory_order_relaxed));
        }
        return result;
    };
    {
        std::lock_guard<std::mutex> lock(mutex_);
        for (size_t index = 0; index < configuredVideoEncodings_.size(); ++index) {
            const auto& encoding = configuredVideoEncodings_[index];
            configuredVideoEncodings.push_back({
                {"index", index},
                {"branchIndex", encoding.branchIndex},
                {"width", encoding.width},
                {"height", encoding.height},
                {"maxBitrateBps", encoding.maxBitrateBps},
                {"minBitrateBps", encoding.minBitrateBps},
                {"maxFramerate", encoding.maxFramerate},
                {"startBitrateKbps", encoding.startBitrateKbps},
                {"rid", encoding.rid},
                {"scalabilityMode", encoding.scalabilityMode}
            });
        }

        for (const auto& branchState : secondaryVideoBranches_) {
            if (!branchState || !branchState->queue) {
                continue;
            }
            const auto queueStats = branchState->queue->GetStats();
            secondaryBranchStats.push_back({
                {"branchIndex", branchState->branchIndex},
                {"encodingIndex", branchState->encodingIndex},
                {"width", branchState->width.load()},
                {"height", branchState->height.load()},
                {"framesReceived", branchState->framesReceived.load()},
                {"keyframesReceived", branchState->keyframesReceived.load()},
                {"temporalLayerCount", branchState->temporalLayerCount},
                {"temporalIdCounts", temporalCountsToJson(branchState->temporalIdCounts)},
                {"temporalMetadataMissing", branchState->temporalMetadataMissing.load()},
                {"droppedBeforeTransport", branchState->droppedBeforeTransport.load()},
                {"droppedBeforeFirstKeyframe", branchState->droppedBeforeFirstKeyframe.load()},
                {"lastDequeuedKeyframeBytes", branchState->lastDequeuedKeyframeBytes.load()},
                {"queue", {
                    {"size", queueStats.currentSize},
                    {"maxSize", queueStats.maxSize},
                    {"currentBytes", queueStats.currentBytes},
                    {"peakBytes", queueStats.peakBytes},
                    {"dropped", queueStats.totalDropped},
                    {"oldestAgeMs", queueStats.oldestFrameAgeMs}
                }}
            });
        }
    }
    json outboundVideoRtpStats = json::array();
    if (videoProducerStats.is_array()) {
        for (const auto& entry : videoProducerStats) {
            if (!entry.is_object()) {
                continue;
            }
            if (entry.value("type", "") == "outbound-rtp" &&
                entry.value("kind", "") == "video") {
                outboundVideoRtpStats.push_back(entry);
            }
        }
    }
    json frameEncryptorStats;
    json mediaKeyOutputStats;
    RidDeliveryLedgerSnapshot deliveryLedgerSnapshot;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        frameEncryptorStats = videoFrameEncryptor_
            ? videoFrameEncryptor_->GetDebugStatsSnapshot()
            : json(nullptr);
        deliveryLedgerSnapshot = ridDeliveryEvidence_.Snapshot();
        uint64_t admittedCallbacks = 0;
        uint64_t admittedEncryptions = 0;
        uint64_t admittedPreparations = 0;
        for (const auto& entry : deliveryLedgerSnapshot.entries) {
            admittedCallbacks += entry.callbackInFlight.frames;
            admittedEncryptions += entry.encryptionInFlight.frames;
            admittedPreparations += entry.legacyQueuedPrepareInFlight.frames +
                entry.directPushPrepareInFlight.frames;
        }
        mediaKeyOutputStats = {
            {"awaitingKey", awaitingMediaKey_.load(std::memory_order_acquire)},
            {"producerGeneration", deliveryLedgerSnapshot.producerGeneration},
            {"admittedCallbacks", admittedCallbacks},
            {"admittedEncryptions", admittedEncryptions},
            {"admittedPreparations", admittedPreparations}
        };
    }
    json ridDeliveryEvidence = json::array();
    std::string evidenceProducerId;
    std::string evidenceMlsGroupId;
    std::string evidenceMediaStreamId;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        evidenceProducerId = producerId_;
        evidenceMlsGroupId = mlsGroupId_;
        evidenceMediaStreamId = mediaStreamId_;
        for (size_t index = 0;
             index < configuredVideoEncodings_.size() && index < deliveryLedgerSnapshot.entries.size();
            ++index) {
            const auto& encoding = configuredVideoEncodings_[index];
            const auto& evidence = deliveryLedgerSnapshot.entries[index];
            const bool singleEncoding = configuredVideoEncodings_.size() == 1;
            const json* mappedOutbound = nullptr;
            size_t exactMappingCount = 0;
            bool conflictingMapping = false;
            bool matchingRidMissingSsrc = false;
            bool matchingSsrcMissingRid = false;
            const std::optional<uint32_t> boundSsrc = evidence.ssrcBinding.has_value()
                ? std::optional<uint32_t>(evidence.ssrcBinding->ssrc)
                : std::nullopt;
            if (boundSsrc.has_value()) {
                for (const auto& outbound : outboundVideoRtpStats) {
                    const bool ridPresent = outbound.contains("rid") && outbound["rid"].is_string();
                    const bool ridMatches = ridPresent &&
                        outbound["rid"].get<std::string>() == encoding.rid;
                    const std::optional<uint32_t> outboundSsrc = outbound.contains("ssrc")
                        ? ParseJsonUint32(outbound["ssrc"])
                        : std::nullopt;
                    const bool ssrcMatches = outboundSsrc.has_value() &&
                        outboundSsrc.value() == boundSsrc.value();
                    const bool canonicalRidShape = singleEncoding ? !ridPresent : ridMatches;
                    if (!singleEncoding && ridMatches && !outboundSsrc.has_value()) {
                        matchingRidMissingSsrc = true;
                    }
                    if (!singleEncoding && ssrcMatches && !ridPresent) {
                        matchingSsrcMissingRid = true;
                    }
                    if ((!singleEncoding && ridMatches && outboundSsrc.has_value() && !ssrcMatches) ||
                        (ssrcMatches && (singleEncoding ? ridPresent : ridPresent && !ridMatches))) {
                        conflictingMapping = true;
                    }
                    if (!canonicalRidShape || !ssrcMatches) {
                        continue;
                    }
                    exactMappingCount += 1;
                    mappedOutbound = &outbound;
                }
            }
            constexpr std::array<const char*, 7> requiredOutboundCounterFields{
                "packetsSent", "bytesSent", "headerBytesSent", "framesSent",
                "retransmittedPacketsSent", "retransmittedBytesSent", "totalPacketSendDelay"};
            std::string outboundMappingInvalidReason;
            if (!boundSsrc.has_value()) {
                outboundMappingInvalidReason = "configured-ssrc-missing";
            } else if (exactMappingCount > 1) {
                outboundMappingInvalidReason = "duplicate-exact-outbound-mapping";
            } else if (conflictingMapping) {
                outboundMappingInvalidReason = "conflicting-outbound-rid-ssrc";
            } else if (matchingRidMissingSsrc) {
                outboundMappingInvalidReason = "matching-outbound-rid-missing-ssrc";
            } else if (matchingSsrcMissingRid) {
                outboundMappingInvalidReason = "matching-outbound-ssrc-missing-rid";
            } else if (exactMappingCount == 0) {
                outboundMappingInvalidReason = "exact-outbound-mapping-missing";
            } else if (std::any_of(
                requiredOutboundCounterFields.begin(),
                requiredOutboundCounterFields.end(),
                [&](const char* field) { return !mappedOutbound->contains(field); })) {
                outboundMappingInvalidReason = "outbound-counter-units-missing";
            }
            const bool outboundMappingValid = outboundMappingInvalidReason.empty();
            const uint64_t encryptionInputFrames = evidence.encryptionInput.frames;
            const uint64_t encryptionInputBytes = evidence.encryptionInput.accessUnitPayloadBytes;
            const uint64_t encryptionOutputFrames = evidence.encryptionOutputInput.frames;
            const uint64_t encryptionOutputInputBytes = evidence.encryptionOutputInput.accessUnitPayloadBytes;
            const uint64_t encryptionOutputBytes = evidence.encryptionOutputEncryptedFrameBytes;
            const uint64_t encryptionFailedFrames = evidence.encryptionFailed.frames;
            const uint64_t encryptionFailedBytes = evidence.encryptionFailed.accessUnitPayloadBytes;
            const uint64_t outboundFrames = outboundMappingValid
                ? mappedOutbound->value("framesSent", uint64_t{0})
                : 0;
            const uint64_t outboundRtpPayloadBytes = outboundMappingValid
                ? mappedOutbound->value("bytesSent", uint64_t{0})
                : 0;
            const uint64_t outboundRtpPackets = outboundMappingValid
                ? mappedOutbound->value("packetsSent", uint64_t{0})
                : 0;
            const uint64_t retransmittedBytes = outboundMappingValid
                ? mappedOutbound->value("retransmittedBytesSent", uint64_t{0})
                : 0;
            const uint64_t retransmittedPackets = outboundMappingValid
                ? mappedOutbound->value("retransmittedPacketsSent", uint64_t{0})
                : 0;
            const bool outboundArithmeticValid =
                outboundRtpPayloadBytes >= retransmittedBytes &&
                outboundRtpPackets >= retransmittedPackets;
            auto frameByteJson = [](const FrameByteCountSnapshot& value) {
                return json{
                    {"frames", value.frames},
                    {"accessUnitPayloadBytes", value.accessUnitPayloadBytes}
                };
            };
            json feedRejected = {
                {"notProducing", frameByteJson(evidence.feedRejected[static_cast<size_t>(FeedRejectionDisposition::NotProducing)])},
                {"paused", frameByteJson(evidence.feedRejected[static_cast<size_t>(FeedRejectionDisposition::Paused)])},
                {"activationDeferred", frameByteJson(evidence.feedRejected[static_cast<size_t>(FeedRejectionDisposition::ActivationDeferred)])},
                {"transportNotCompleted", frameByteJson(evidence.feedRejected[static_cast<size_t>(FeedRejectionDisposition::TransportNotCompleted)])},
                {"staleBridgeDelta", frameByteJson(evidence.feedRejected[static_cast<size_t>(FeedRejectionDisposition::StaleBridgeDelta)])},
                {"waitingForKeyframe", frameByteJson(evidence.feedRejected[static_cast<size_t>(FeedRejectionDisposition::WaitingForKeyframe)])},
                {"queueOverflow", frameByteJson(evidence.feedRejected[static_cast<size_t>(FeedRejectionDisposition::QueueOverflow)])},
                {"invalidOrUnknownBranch", frameByteJson(evidence.feedRejected[static_cast<size_t>(FeedRejectionDisposition::InvalidOrUnknownBranch)])},
                {"authorityFenced", frameByteJson(evidence.feedRejected[static_cast<size_t>(FeedRejectionDisposition::AuthorityFenced)])},
                {"failed", frameByteJson(evidence.feedRejected[static_cast<size_t>(FeedRejectionDisposition::Failed)])}
            };
            json legacyQueuedDispositions = {
                {"metadataInvalid", frameByteJson(evidence.legacyQueuedDispositions[static_cast<size_t>(LegacyQueuedDisposition::MetadataInvalid)])},
                {"waitingForAnchorKeyframe", frameByteJson(evidence.legacyQueuedDispositions[static_cast<size_t>(LegacyQueuedDisposition::WaitingForAnchorKeyframe)])},
                {"prepareFailed", frameByteJson(evidence.legacyQueuedDispositions[static_cast<size_t>(LegacyQueuedDisposition::PrepareFailed)])}
            };
            json directPushDispositions = {
                {"zeroAllowance", frameByteJson(evidence.directPushDispositions[static_cast<size_t>(DirectPushDisposition::ZeroAllowance)])},
                {"temporalFiltered", frameByteJson(evidence.directPushDispositions[static_cast<size_t>(DirectPushDisposition::TemporalFiltered)])},
                {"waitingForAnchorKeyframe", frameByteJson(evidence.directPushDispositions[static_cast<size_t>(DirectPushDisposition::WaitingForAnchorKeyframe)])},
                {"metadataInvalid", frameByteJson(evidence.directPushDispositions[static_cast<size_t>(DirectPushDisposition::MetadataInvalid)])},
                {"dependencyInvalid", frameByteJson(evidence.directPushDispositions[static_cast<size_t>(DirectPushDisposition::DependencyInvalid)])},
                {"prepareFailed", frameByteJson(evidence.directPushDispositions[static_cast<size_t>(DirectPushDisposition::PrepareFailed)])}
            };
            ridDeliveryEvidence.push_back({
                {"rid", encoding.rid},
                {"encodingIndex", index},
                {"branchIndex", encoding.branchIndex},
                {"configuredWidth", encoding.width},
                {"configuredHeight", encoding.height},
                {"configuredMaxFps", encoding.maxFramerate},
                {"configuredMaxBitrateBps", encoding.maxBitrateBps},
                {"captureOfferedFrames", evidence.captureOffered.frames},
                {"captureOfferedAccessUnitPayloadBytes", evidence.captureOffered.accessUnitPayloadBytes},
                {"feedDecisionInFlightFrames", evidence.feedDecisionInFlight.frames},
                {"feedDecisionInFlightAccessUnitPayloadBytes", evidence.feedDecisionInFlight.accessUnitPayloadBytes},
                {"feedAcceptedFrames", evidence.feedAccepted.frames},
                {"feedAcceptedAccessUnitPayloadBytes", evidence.feedAccepted.accessUnitPayloadBytes},
                {"feedRejected", std::move(feedRejected)},
                {"queueDiscardedFrames", evidence.queueDiscarded.frames},
                {"queueDiscardedAccessUnitPayloadBytes", evidence.queueDiscarded.accessUnitPayloadBytes},
                {"queuePendingFrames", evidence.queuePending.frames},
                {"queuePendingAccessUnitPayloadBytes", evidence.queuePending.accessUnitPayloadBytes},
                {"legacyQueuedDequeuedFrames", evidence.legacyQueuedDequeued.frames},
                {"legacyQueuedDequeuedAccessUnitPayloadBytes", evidence.legacyQueuedDequeued.accessUnitPayloadBytes},
                {"directPushDequeuedFrames", evidence.directPushDequeued.frames},
                {"directPushDequeuedAccessUnitPayloadBytes", evidence.directPushDequeued.accessUnitPayloadBytes},
                {"legacyQueuedPrepareInFlightFrames", evidence.legacyQueuedPrepareInFlight.frames},
                {"legacyQueuedPrepareInFlightAccessUnitPayloadBytes", evidence.legacyQueuedPrepareInFlight.accessUnitPayloadBytes},
                {"directPushPrepareInFlightFrames", evidence.directPushPrepareInFlight.frames},
                {"directPushPrepareInFlightAccessUnitPayloadBytes", evidence.directPushPrepareInFlight.accessUnitPayloadBytes},
                {"legacyQueuedDispositions", std::move(legacyQueuedDispositions)},
                {"directPushDispositions", std::move(directPushDispositions)},
                {"legacyQueuedCallbackStartedFrames", evidence.legacyQueuedCallbackStarted.frames},
                {"legacyQueuedCallbackStartedH264CallbackPayloadBytes", evidence.legacyQueuedCallbackStarted.accessUnitPayloadBytes},
                {"directPushCallbackStartedFrames", evidence.directPushCallbackStarted.frames},
                {"directPushCallbackStartedH264CallbackPayloadBytes", evidence.directPushCallbackStarted.accessUnitPayloadBytes},
                {"legacyQueuedParameterSetBytesAdded", evidence.legacyQueuedParameterSetBytesAdded},
                {"directPushParameterSetBytesAdded", evidence.directPushParameterSetBytesAdded},
                {"callbackOkFrames", evidence.callbackOk.frames},
                {"callbackOkH264CallbackPayloadBytes", evidence.callbackOk.accessUnitPayloadBytes},
                {"callbackFailedFrames", evidence.callbackFailed.frames},
                {"callbackFailedH264CallbackPayloadBytes", evidence.callbackFailed.accessUnitPayloadBytes},
                {"callbackInFlightFrames", evidence.callbackInFlight.frames},
                {"callbackInFlightH264CallbackPayloadBytes", evidence.callbackInFlight.accessUnitPayloadBytes},
                {"callbackAwaitingEncryptionFrames", evidence.callbackAwaitingEncryption.frames},
                {"callbackAwaitingEncryptionH264CallbackPayloadBytes", evidence.callbackAwaitingEncryption.accessUnitPayloadBytes},
                {"callbackWithoutEncryptionFrames", evidence.callbackWithoutEncryption.frames},
                {"callbackWithoutEncryptionH264CallbackPayloadBytes", evidence.callbackWithoutEncryption.accessUnitPayloadBytes},
                {"callbackToEncryptionBytesAdded", evidence.callbackToEncryptionBytesAdded},
                {"callbackToEncryptionBytesRemoved", evidence.callbackToEncryptionBytesRemoved},
                {"accountingInvalidCount", evidence.accountingInvalidCount},
                {"ssrcBinding", evidence.ssrcBinding.has_value() ? json{
                    {"ssrc", evidence.ssrcBinding->ssrc},
                    {"source", "callback-encryption-context"},
                    {"callbackSequence", evidence.ssrcBinding->callbackSequence},
                    {"encryptionInputSequence", evidence.ssrcBinding->encryptionInputSequence}
                } : json(nullptr)},
                {"outboundMappingValid", outboundMappingValid},
                {"outboundMappingDisposition", outboundMappingValid ? "valid" : "invalid"},
                {"outboundMappingInvalidReason", outboundMappingValid
                    ? json(nullptr)
                    : json(outboundMappingInvalidReason)},
                {"encryptionInputFrames", encryptionInputFrames},
                {"encryptionInputH264CallbackPayloadBytes", encryptionInputBytes},
                {"encryptionOutputFrames", encryptionOutputFrames},
                {"encryptionOutputInputH264CallbackPayloadBytes", encryptionOutputInputBytes},
                {"encryptionOutputEncryptedFrameBytes", encryptionOutputBytes},
                {"encryptionMinimumDeclaredCryptoOverheadBytes",
                    encryptionOutputFrames * MediaFrameEncryptor::MinimumVideoCryptoOverheadBytesPerFrame},
                {"encryptionFailedFrames", encryptionFailedFrames},
                {"encryptionFailedH264CallbackPayloadBytes", encryptionFailedBytes},
                {"encryptionInFlightFrames", evidence.encryptionInFlight.frames},
                {"encryptionInFlightH264CallbackPayloadBytes", evidence.encryptionInFlight.accessUnitPayloadBytes},
                {"outboundRtpPackets", outboundRtpPackets},
                {"outboundRtpPayloadBytes", outboundRtpPayloadBytes},
                {"outboundRtpOriginalPackets", outboundArithmeticValid
                    ? json(outboundRtpPackets - retransmittedPackets)
                    : json(nullptr)},
                {"outboundRtpOriginalPayloadBytes", outboundArithmeticValid
                    ? json(outboundRtpPayloadBytes - retransmittedBytes)
                    : json(nullptr)},
                {"outboundRtpHeaderBytes", outboundMappingValid
                    ? mappedOutbound->value("headerBytesSent", uint64_t{0})
                    : uint64_t{0}},
                {"outboundRtpFrames", outboundFrames},
                {"outboundRtpRetransmittedPackets", retransmittedPackets},
                {"outboundRtpRetransmittedBytes", retransmittedBytes},
                {"outboundRtpFecPackets", outboundMappingValid && mappedOutbound->contains("fecPacketsSent")
                    ? json(mappedOutbound->value("fecPacketsSent", uint64_t{0}))
                    : json(nullptr)},
                {"outboundRtpFecBytes", outboundMappingValid && mappedOutbound->contains("fecBytesSent")
                    ? json(mappedOutbound->value("fecBytesSent", uint64_t{0}))
                    : json(nullptr)},
                {"outboundRtpFecCountersAvailable", outboundMappingValid &&
                    mappedOutbound->contains("fecPacketsSent") && mappedOutbound->contains("fecBytesSent")},
                {"outboundRtpPacketizationCounters", {
                    {"framesEncoded", outboundMappingValid && mappedOutbound->contains("framesEncoded")
                        ? (*mappedOutbound)["framesEncoded"] : json(nullptr)},
                    {"keyFramesEncoded", outboundMappingValid && mappedOutbound->contains("keyFramesEncoded")
                        ? (*mappedOutbound)["keyFramesEncoded"] : json(nullptr)},
                    {"hugeFramesSent", outboundMappingValid && mappedOutbound->contains("hugeFramesSent")
                        ? (*mappedOutbound)["hugeFramesSent"] : json(nullptr)},
                    {"totalEncodedBytesTarget", outboundMappingValid && mappedOutbound->contains("totalEncodedBytesTarget")
                        ? (*mappedOutbound)["totalEncodedBytesTarget"] : json(nullptr)}
                }},
                {"outboundRtpArithmeticValid", outboundArithmeticValid},
                {"outboundRtpAccountingMode", "webrtc-outbound-rtp-independent-w3c"},
                {"encryptionToRtpBytesComparable", false},
                {"outboundRtpTotalPacketSendDelaySeconds", outboundMappingValid
                    ? mappedOutbound->value("totalPacketSendDelay", 0.0)
                    : 0.0},
                {"lastRtpTimestamp", lastRtpTimestampByEncoding_[index].load(std::memory_order_relaxed)},
                {"lastCaptureTimestampUs", lastCaptureTimestampUsByEncoding_[index].load(std::memory_order_relaxed)}
            });
        }
    }

    const uint64_t recheckedProducerGeneration =
        producerGeneration_.load(std::memory_order_acquire);
    if (
        producerGeneration != recheckedProducerGeneration ||
        deliveryLedgerSnapshot.producerGeneration != producerGeneration ||
        ridDeliveryEvidence_.ProducerGeneration() != producerGeneration
    ) throw std::logic_error("RID delivery diagnostics generation is incoherent");

    const bool cursorGenerationMatches = rateControlCursorRequest.has_value() &&
        rateControlCursorRequest->producerGeneration == producerGeneration;
    const auto rateControlSnapshot = rateControlJournal_.SnapshotSince(
        cursorGenerationMatches
            ? rateControlCursorRequest->rateControlCursor
            : std::numeric_limits<uint64_t>::max());
    auto allocationToJson = [](const RateControlAllocation& allocation) {
        return json{
            {"aggregateBps", allocation.aggregateBps},
            {"spatialBps", allocation.spatialBps},
            {"spatialTemporalBps", allocation.spatialTemporalBps},
            {"spatialTemporalHasBitrate", allocation.spatialTemporalHasBitrate},
            {"isBwLimited", allocation.isBwLimited}
        };
    };
    json rateControlEvents = json::array();
    for (const auto& rateEvent : rateControlSnapshot.events) {
        rateControlEvents.push_back({
            {"sequence", rateEvent.sequence},
            {"monotonicTimestampUs", rateEvent.monotonicTimestampUs},
            {"channelReady", rateEvent.channelReady},
            {"startupBootstrapComplete", rateEvent.startupBootstrapComplete},
            {"postReadyUpdateCount", rateEvent.postReadyUpdateCount},
            {"targetFps", rateEvent.targetFps},
            {"bandwidthAllocationBps", rateEvent.bandwidthAllocationFinite
                ? json(rateEvent.bandwidthAllocationBps)
                : json(nullptr)},
            {"bandwidthAllocationFinite", rateEvent.bandwidthAllocationFinite},
            {"rawTarget", allocationToJson(rateEvent.rawTarget)},
            {"adjustedTarget", allocationToJson(rateEvent.adjustedTarget)}
        });
    }
    json rateControlJournal = {
        {"events", std::move(rateControlEvents)},
        {"producerGeneration", producerGeneration},
        {"requestedProducerGeneration", rateControlCursorRequest.has_value()
            ? json(rateControlCursorRequest->producerGeneration)
            : json(nullptr)},
        {"requestedRateControlCursor", rateControlCursorRequest.has_value()
            ? json(rateControlCursorRequest->rateControlCursor)
            : json(nullptr)},
        {"cursorGenerationMatches", cursorGenerationMatches},
        {"oldestSequence", rateControlSnapshot.oldestSequence},
        {"latestSequence", rateControlSnapshot.latestSequence},
        {"overwrittenEventCount", rateControlSnapshot.overwrittenEventCount},
        {"retiredThroughSequence", rateControlSnapshot.retiredThroughSequence},
        {"sealed", rateControlSnapshot.sealed},
        {"sealedLatestSequence", rateControlSnapshot.sealedLatestSequence},
        {"postSealEventCount", rateControlSnapshot.postSealEventCount},
        {"recordDiagnostics", {
            {"callCount", rateControlSnapshot.recordCallCount},
            {"totalNs", rateControlSnapshot.recordTotalNs},
            {"maxNs", rateControlSnapshot.recordMaxNs}
        }}
    };
    const auto rateControlFence = rateControlWriterFence_.Snapshot();
    json rateControlWriterFence = {
        {"fenceClosed", rateControlFence.fenceClosed},
        {"admitted", rateControlFence.admitted},
        {"drained", rateControlFence.drained},
        {"rejected", rateControlFence.rejected},
        {"inFlight", rateControlFence.inFlight},
        {"setRatesCallbackCallCount", setRatesCallbackCallCount_.load(std::memory_order_relaxed)},
        {"setRatesDiagnosticsCallCount", setRatesDiagnosticsCallCount_.load(std::memory_order_relaxed)},
        {"setRatesDiagnosticsTotalNs", setRatesDiagnosticsTotalNs_.load(std::memory_order_relaxed)},
        {"setRatesDiagnosticsMaxNs", setRatesDiagnosticsMaxNs_.load(std::memory_order_relaxed)}
    };
    const auto transitionSnapshot = temporalAllowanceTransitionJournal_.Snapshot();
    json temporalAllowanceTransitionEvents = json::array();
    for (const auto& event : transitionSnapshot.events) {
        json rid = nullptr;
        if (event.encodingIndex < configuredVideoEncodings.size()) {
            rid = configuredVideoEncodings[event.encodingIndex].value("rid", "");
        }
        temporalAllowanceTransitionEvents.push_back({
            {"sequence", event.sequence},
            {"encodingIndex", event.encodingIndex},
            {"rid", std::move(rid)},
            {"previousAllowedTemporalLayerCount", event.previousAllowedTemporalLayerCount},
            {"newAllowedTemporalLayerCount", event.newAllowedTemporalLayerCount},
            {"configuredTemporalLayerCount", event.configuredTemporalLayerCount},
            {"warmupActive", event.warmupActive},
            {"rawAllocationSequence", event.rawAllocationSequence},
            {"adjustedAllocationSequence", event.adjustedAllocationSequence},
            {"debugLogRendering", FormatTemporalAllowanceTransitionLog(
                event,
                event.encodingIndex < configuredVideoEncodings.size()
                    ? configuredVideoEncodings[event.encodingIndex].value("rid", "")
                    : "")}
        });
    }
    FrameByteCountSnapshot unmappedOffered;
    FrameByteCountSnapshot unmappedRejected;
    {
        std::lock_guard<std::mutex> lock(unmappedEvidenceMutex_);
        unmappedOffered = unmappedCaptureOffered_.Snapshot();
        unmappedRejected = unmappedInvalidBranchRejected_.Snapshot();
    }
    json videoStats = {
        {"producingVideo", producing_.load()},
        {"video", {
            {"width", currentWidth_.load()},
            {"height", currentHeight_.load()},
            {"framesReceived", framesReceived_.load()},
            {"framesSent", framesSent_.load()},
            {"keyframesReceived", keyframesReceived_.load()},
            {"keyframeRequests", keyframeRequests_.load()},
            {"keyframeRequestSources", {
                {"periodic", periodicKeyframeRequests_.load()},
                {"external", externalKeyframeRequests_.load()},
                {"webrtc", webrtcKeyframeRequests_.load()},
                {"webrtcSuppressed", webrtcKeyframeRequestsSuppressed_.load()}
            }},
            {"seenFirstKeyframe", seenFirstKeyframe_.load()},
            {"h264CleanPointWithoutIdr", h264CleanPointWithoutIdr_.load()},
            {"h264IdrWithoutCleanPoint", h264IdrWithoutCleanPoint_.load()},
            {"droppedBeforeTransport", droppedBeforeTransport_.load()},
            {"droppedBeforeFirstKeyframe", droppedDeltaFrames_.load()},
            {"queue", {
                {"size", videoQueueStats.currentSize},
                {"maxSize", videoQueueStats.maxSize},
                {"currentBytes", videoQueueStats.currentBytes},
                {"peakBytes", videoQueueStats.peakBytes},
                {"dropped", videoQueueStats.totalDropped},
                {"droppedBytes", videoQueueStats.totalDroppedBytes},
                {"pushedBytes", videoQueueStats.totalPushedBytes},
                {"poppedBytes", videoQueueStats.totalPoppedBytes},
                {"oldestAgeMs", videoQueueStats.oldestFrameAgeMs},
                {"oldestFrameBytes", videoQueueStats.oldestFrameBytes}
            }},
            {"encoder", {
                {"encodeCalls", encoderStats.encodeCalls},
                {"encodeCallsWithFrame", encoderStats.encodeCallsWithFrame},
                {"encodeCallsWithoutFrame", encoderStats.encodeCallsWithoutFrame},
                {"heartbeatEncodeCalls", encoderStats.heartbeatEncodeCalls},
                {"heartbeatKeyframeRequests", encoderStats.heartbeatKeyframeRequests},
                {"onEncodedImageOk", encoderStats.onEncodedImageOk},
                {"onEncodedImageSendFailed", encoderStats.onEncodedImageSendFailed},
                {"onEncodedImageOtherError", encoderStats.onEncodedImageOtherError},
                {"deliverToEncodeMaxMs", encoderStats.maxDeliverToEncodeDelayUs / 1000},
                {"deliverToEncodeSlowCount", encoderStats.deliverToEncodeSlowCount},
                {"postEncodeCallbackMaxMs", encoderStats.maxOnEncodedImageDurationUs / 1000},
                {"postEncodeCallbackSlowCount", encoderStats.onEncodedImageSlowCount},
                {"encodeGapMaxMs", encoderStats.maxEncodeGapUs / 1000},
                {"encodeGapLargeCount", encoderStats.encodeGapLargeCount},
                {"lastEncodeGapMs", encoderStats.lastEncodeGapUs / 1000},
                {"lastDequeuedKeyframeBytes", lastDequeuedKeyframeBytes_.load()}
            }},
            {"simulcast", {
                {"enabled", multiEncodingActive_.load()},
                {"primaryEncodingIndex", primaryEncodingIndex_.load()},
                {"primaryTemporalLayerCount", primaryTemporalLayerCount_.load()},
                {"primaryTemporalIdCounts", temporalCountsToJson(primaryTemporalIdCounts_)},
                {"primaryTemporalMetadataMissing", primaryTemporalMetadataMissing_.load()},
                {"configuredEncodings", configuredVideoEncodings},
                {"secondaryBranches", secondaryBranchStats},
                {"outboundRtpStats", outboundVideoRtpStats}
            }},
            {"directPush", {
                {"enabled", directPushEnabled_.load()},
                {"executor", {
                    {"requestedPriority", "high"},
                    {"running", directPushTaskQueue.running},
                    {"startCount", directPushTaskQueue.startCount},
                    {"completionCount", directPushTaskQueue.completionCount},
                    {"rejectedStartCount", directPushTaskQueue.rejectedStartCount},
                    {"workerThreadId", directPushTaskQueue.workerThreadId},
                    {"workerThreadPriority", directPushTaskQueue.workerThreadPriority}
                }},
                {"framesSent", directPushFramesSent_.load()},
                {"keyframeRequestHeartbeats", directPushKeyframeRequestHeartbeats_.load()},
                {"errors", directPushErrors_.load()},
                {"lastRtpTimestamp", directPushLastRtpTimestamp_.load()},
                {"deliveryIntervalSamples", directPushDeliveryIntervalSamples_.load()},
                {"avgDeliveryIntervalMs", directPushDeliveryIntervalSamples_.load() > 0
                    ? directPushDeliveryIntervalTotalUs_.load() /
                        static_cast<int64_t>(directPushDeliveryIntervalSamples_.load()) / 1000
                    : 0},
                {"maxDeliveryIntervalMs", directPushDeliveryIntervalMaxUs_.load() / 1000},
                {"deliveryGapOver50Ms", directPushDeliveryGapOver50Ms_.load()},
                {"deliveryGapOver100Ms", directPushDeliveryGapOver100Ms_.load()},
                {"deliveryGapOver200Ms", directPushDeliveryGapOver200Ms_.load()},
                {"rtpDeltaSamples", directPushRtpDeltaSamples_.load()},
                {"avgRtpDelta", directPushRtpDeltaSamples_.load() > 0
                    ? directPushRtpDeltaTotal_.load() /
                        static_cast<uint64_t>(directPushRtpDeltaSamples_.load())
                    : 0},
                {"maxRtpDelta", directPushRtpDeltaMax_.load()},
                {"mediaDeltaSamples", directPushMediaDeltaSamples_.load()},
                {"avgMediaDeltaMs", directPushMediaDeltaSamples_.load() > 0
                    ? directPushMediaDeltaTotalUs_.load() /
                        static_cast<int64_t>(directPushMediaDeltaSamples_.load()) / 1000
                    : 0},
                {"maxMediaDeltaMs", directPushMediaDeltaMaxUs_.load() / 1000},
                {"temporalDependencyErrors", directPushTemporalDependencyErrors_.load()},
                {"temporalMetadataStripped", directPushTemporalMetadataStripped_.load()}
            }},
            {"senderStallDiagnostics", senderStallDiagnostics_.Snapshot()},
            {"frameEncryptorDiagnostics", frameEncryptorStats},
            {"mediaKeyOutput", std::move(mediaKeyOutputStats)},
            {"inputTimingDiagnostics", inputTimingDiagnostics},
            {"lastSenderPressureSnapshot", lastSenderPressureSnapshot},
            {"producerStats", videoProducerStats},
            {"producerId", evidenceProducerId},
            {"mlsGroupId", evidenceMlsGroupId},
            {"mediaStreamId", evidenceMediaStreamId},
            {"producerGeneration", producerGeneration},
            {"rtcStatsAuthority", rtcStats.authority},
            {"ridDeliverySnapshot", {
                {"producerGeneration", deliveryLedgerSnapshot.producerGeneration},
                {"snapshotSequence", deliveryLedgerSnapshot.snapshotSequence},
                {"mutationSequence", deliveryLedgerSnapshot.mutationSequence},
                {"snapshotMonotonicUs", deliveryLedgerSnapshot.snapshotMonotonicUs},
                {"state", deliveryLedgerSnapshot.state == RidDeliveryLifecycleState::Active
                    ? "active"
                    : deliveryLedgerSnapshot.state == RidDeliveryLifecycleState::Terminal
                        ? "terminal"
                        : deliveryLedgerSnapshot.state == RidDeliveryLifecycleState::Drained
                            ? "drained"
                            : "draining"},
                {"deliveryFence", {
                    {"admissionOpen", deliveryLedgerSnapshot.deliveryFence.admissionOpen},
                    {"drainStarted", deliveryLedgerSnapshot.deliveryFence.drainStarted},
                    {"drained", deliveryLedgerSnapshot.deliveryFence.drained},
                    {"directPushStopped", deliveryLedgerSnapshot.deliveryFence.directPushStopped},
                    {"produceThreadJoined", deliveryLedgerSnapshot.deliveryFence.produceThreadJoined}
                }}
            }},
            {"rateControlJournal", rateControlJournal},
            {"rateControlWriterFence", rateControlWriterFence},
            {"temporalAllowanceTransitions", {
                {"capacity", TemporalAllowanceTransitionJournal::Capacity},
                {"oldestSequence", transitionSnapshot.oldestSequence},
                {"latestSequence", transitionSnapshot.latestSequence},
                {"overwrittenEventCount", transitionSnapshot.overwrittenEventCount},
                {"internallyConsistent", transitionSnapshot.internallyConsistent},
                {"events", std::move(temporalAllowanceTransitionEvents)}
            }},
            {"ridDeliveryByteUnits", {
                {"captureAndFeed", "h264-access-unit-payload-bytes"},
                {"legacyQueuedAndDirectPushDequeued", "h264-access-unit-payload-bytes"},
                {"callbackLifecycle", "h264-callback-payload-bytes-including-inserted-parameter-sets"},
                {"callbackToEncryptionTransform", "source-owned-byte-delta"},
                {"encryptionInput", "h264-callback-payload-bytes-including-inserted-parameter-sets"},
                {"encryptionOutput", "encrypted-frame-bytes"},
                {"encryptionOverhead", "encrypted-frame-overhead-bytes"},
                {"outboundRtpPayload", "webrtc-outbound-rtp-payload-bytes"},
                {"outboundRtpHeader", "webrtc-outbound-rtp-header-bytes"},
                {"outboundRtpRetransmission", "webrtc-outbound-rtp-retransmission-bytes"},
                {"outboundRtpTotalPacketSendDelay", "seconds"}
            }},
            {"unmappedRidDeliveryEvidence", {
                {"captureOfferedFrames", unmappedOffered.frames},
                {"captureOfferedAccessUnitPayloadBytes", unmappedOffered.accessUnitPayloadBytes},
                {"invalidOrUnknownBranchRejectedFrames", unmappedRejected.frames},
                {"invalidOrUnknownBranchRejectedAccessUnitPayloadBytes", unmappedRejected.accessUnitPayloadBytes}
            }},
            {"ridDeliveryEvidence", ridDeliveryEvidence},
            {"transportStats", sendTransportStats},
            {"timing", {
                {"maxQueueLatencyMs", maxQueueLatencyUs_.load() / 1000},
                {"maxQueueLatencyUs", maxQueueLatencyUs_.load()},
                {"avgTimestampDriftMs", timestampDriftSamples_.load() > 0
                    ? totalTimestampDriftUs_.load() / timestampDriftSamples_.load() / 1000 : 0},
                {"queueEmptyCount", queueEmptyCount_.load()},
                {"driftSamples", timestampDriftSamples_.load()},
                {"channelReady", videoChannelReady_.load()},
                {"startupBootstrapComplete", videoStartupBootstrapComplete_.load()},
                {"startupBootstrapWaitMs", startupBootstrapWaitMs},
                {"startupBootstrapTargetFps", videoStartupBootstrapTargetFps_.load()},
                {"startupBootstrapTargetBitrateBps", videoStartupBootstrapTargetBitrateBps_.load()},
                {"startupRateUpdateCount", videoRateUpdateCount_.load()},
                {"startupRateUpdateCountAtChannelReady", videoRateUpdateCountAtChannelReady_.load()},
                {"startupFramesReplaced", videoStartupFramesReplaced_.load()},
                {"latestFrameRecoveryActive", latestFrameRecoveryRemainingMs > 0},
                {"latestFrameRecoveryRemainingMs", latestFrameRecoveryRemainingMs},
                {"latestFrameRecoveryEntries", videoLatestFrameRecoveryEntries_.load()},
                {"triggerInFlight", triggerSnapshot.inFlight},
                {"triggerOutstanding", triggerSnapshot.outstanding},
                {"triggerTimeouts", videoTriggerTimeouts_.load()},
                {"triggerTimeoutBeforeDeliver", videoTriggerTimeoutBeforeDeliver_.load()},
                {"triggerTimeoutAfterDeliver", videoTriggerTimeoutAfterDeliver_.load()},
                {"triggerSoftRetries", videoTriggerSoftRetries_.load()},
                {"triggerStaleDequeues", videoTriggerStaleDequeues_.load()},
                {"lastAbandonedFakeTs", lastAbandonedFakeFrameTimestampUs_.load()},
                {"triggerPosts", videoTriggerPosts_.load()},
                {"triggerDeliveries", videoTriggerDeliveries_.load()},
                {"targetBitrateBps", webrtcTargetBitrateBps_.load()},
                {"targetFramerateFps", webrtcTargetFramerateFps_.load()},
                {"outboundStatsAvailable", outboundStatsAvailable},
                {"outboundStatsCount", outboundStatsCount},
                {"outboundBytesSent", outboundStats
                    ? outboundStats->value("bytesSent", int64_t{0})
                    : 0},
                {"outboundPacketsSent", outboundPacketsSent},
                {"outboundHeaderBytesSent", outboundStats
                    ? outboundStats->value("headerBytesSent", int64_t{0})
                    : 0},
                {"outboundRetransmittedPacketsSent", outboundStats
                    ? outboundStats->value("retransmittedPacketsSent", int64_t{0})
                    : 0},
                {"outboundRetransmittedBytesSent", outboundStats
                    ? outboundStats->value("retransmittedBytesSent", int64_t{0})
                    : 0},
                {"outboundFramesEncoded", outboundStats
                    ? outboundStats->value("framesEncoded", int64_t{0})
                    : 0},
                {"outboundFramesSent", outboundStats
                    ? outboundStats->value("framesSent", int64_t{0})
                    : 0},
                {"outboundHugeFramesSent", outboundStats
                    ? outboundStats->value("hugeFramesSent", int64_t{0})
                    : 0},
                {"outboundTotalPacketSendDelaySec", outboundTotalPacketSendDelaySec},
                {"avgPacketSendDelayMs", avgPacketSendDelayMs},
                {"outboundTargetBitrateBps", outboundStats
                    ? outboundStats->value("targetBitrate", int64_t{0})
                    : 0},
                {"outboundFramesPerSecond", outboundStats
                    ? outboundStats->value("framesPerSecond", int64_t{0})
                    : 0},
                {"outboundFirCount", outboundStats
                    ? outboundStats->value("firCount", int64_t{0})
                    : 0},
                {"outboundPliCount", outboundStats
                    ? outboundStats->value("pliCount", int64_t{0})
                    : 0},
                {"outboundNackCount", outboundStats
                    ? outboundStats->value("nackCount", int64_t{0})
                    : 0},
                {"outboundQualityLimitationReason", outboundStats
                    ? outboundStats->value("qualityLimitationReason", std::string())
                    : std::string()},
                {"outboundQualityLimitationResolutionChanges", outboundStats
                    ? outboundStats->value("qualityLimitationResolutionChanges", int64_t{0})
                    : 0},
                {"outboundEncoderImplementation", outboundStats
                    ? outboundStats->value("encoderImplementation", std::string())
                    : std::string()},
                {"outboundPowerEfficientEncoder", outboundStats
                    ? outboundStats->value("powerEfficientEncoder", false)
                    : false},
                {"outboundActive", outboundStats
                    ? outboundStats->value("active", false)
                    : false},
                {"remoteRoundTripTimeMs", remoteInboundRoundTripTimeMs},
                {"remoteJitterMs", remoteInboundJitterMs},
                {"remotePacketsLost", remoteInboundPacketsLost},
                {"remoteFractionLost", remoteInboundFractionLost},
                {"transportCurrentRoundTripTimeMs", transportCurrentRoundTripTimeMs},
                {"availableOutgoingBitrateBps", transportAvailableOutgoingBitrateBps},
                {"transportBytesSent", transportStats
                    ? transportStats->value("bytesSent", int64_t{0})
                    : 0},
                {"triggerPostToDeliverSamples", videoTriggerPostToDeliverSamples_.load()},
                {"triggerPostToDeliverTotalUs", videoTriggerPostToDeliverTotalUs_.load()},
                {"triggerPostToDeliverAvgMs", videoTriggerPostToDeliverSamples_.load() > 0
                    ? videoTriggerPostToDeliverTotalUs_.load() / videoTriggerPostToDeliverSamples_.load() / 1000 : 0},
                {"triggerPostToDeliverMaxUs", videoTriggerPostToDeliverMaxUs_.load()},
                {"triggerPostToDeliverMaxMs", videoTriggerPostToDeliverMaxUs_.load() / 1000},
                {"triggerDeliverToDequeueSamples", videoTriggerDeliverToDequeueSamples_.load()},
                {"triggerDeliverToDequeueTotalUs", videoTriggerDeliverToDequeueTotalUs_.load()},
                {"triggerDeliverToDequeueAvgMs", videoTriggerDeliverToDequeueSamples_.load() > 0
                    ? videoTriggerDeliverToDequeueTotalUs_.load() / videoTriggerDeliverToDequeueSamples_.load() / 1000 : 0},
                {"triggerDeliverToDequeueMaxUs", videoTriggerDeliverToDequeueMaxUs_.load()},
                {"triggerDeliverToDequeueMaxMs", videoTriggerDeliverToDequeueMaxUs_.load() / 1000}
            }}
        }},
        // Legacy fields for backwards compatibility
        {"producing", producing_.load()},
        {"width", currentWidth_.load()},
        {"height", currentHeight_.load()},
        {"framesReceived", framesReceived_.load()},
        {"framesSent", framesSent_.load()},
        {"keyframesReceived", keyframesReceived_.load()},
        {"keyframeRequests", keyframeRequests_.load()},
        {"queue", {
            {"size", videoQueueStats.currentSize},
            {"maxSize", videoQueueStats.maxSize},
            {"dropped", videoQueueStats.totalDropped},
            {"currentBytes", videoQueueStats.currentBytes},
            {"peakBytes", videoQueueStats.peakBytes},
            {"droppedBytes", videoQueueStats.totalDroppedBytes},
            {"pushedBytes", videoQueueStats.totalPushedBytes},
            {"poppedBytes", videoQueueStats.totalPoppedBytes},
            {"oldestAgeMs", videoQueueStats.oldestFrameAgeMs},
            {"oldestFrameBytes", videoQueueStats.oldestFrameBytes}
        }}
    };

    stats.update(videoStats);
}

uint64_t VideoDeliveryPipelineOwner::SealRateControlJournal()
{
    rateControlJournal_.Seal();
    rtcStatsCache_.Invalidate();
    return producerGeneration_.load(std::memory_order_acquire);
}

RateControlWriterFenceSnapshot VideoDeliveryPipelineOwner::CloseAndDrainRateControlWriters()
{
    return rateControlWriterFence_.CloseAndDrain();
}
void VideoDeliveryPipelineOwner::FreezeRateControlCallbacksForEvidence()
{
    rateControlCallbacksFrozenForEvidence_.store(true);
    while (rateControlCallbackEntries_.load() != 0) {
        std::this_thread::yield();
    }
}


RateControlCursorRequest VideoDeliveryPipelineOwner::RateControlCursorSnapshot() const {
    std::lock_guard<std::mutex> lock(rateControlCursorMutex_);
    return {producerGeneration_.load(std::memory_order_acquire), rateControlJournal_.Cursor()};
}

RateControlTerminalState VideoDeliveryPipelineOwner::RateControlTerminalSnapshot() const
{
    return {
        producerGeneration_.load(std::memory_order_acquire),
        setRatesCallbackCallCount_.load(std::memory_order_acquire),
        setRatesDiagnosticsCallCount_.load(std::memory_order_acquire),
        rateControlWriterFence_.Snapshot(),
        rateControlJournal_.SnapshotSince(std::numeric_limits<uint64_t>::max())
    };
}

bool VideoDeliveryPipelineOwner::HasResources() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return videoProducer_ || videoFrameEncryptor_ || producerListener_ || videoTrackSource_ ||
        videoTrack_ || videoProduceThread_.joinable() || directPushTaskQueue_.IsRunning();
}

void VideoDeliveryPipelineOwner::StopDirectPushThread()
{
    directPushTaskQueue_.Stop([this] {
        directPushRunning_ = false;
        directPushEnabled_ = false;
        WithEncoderFactory([](PassthroughEncoderFactory& factory) {
            factory.SetDirectPushActive(false);
            return true;
        });
        frameQueue_.NotifyAll();
    });
    ridDeliveryEvidence_.MarkDirectPushStopped();
}

void VideoDeliveryPipelineOwner::JoinProduceThread()
{
    if (videoProduceThread_.joinable()) {
        videoProduceThread_.join();
    }
    ridDeliveryEvidence_.MarkProduceThreadJoined();
}

void VideoDeliveryPipelineOwner::ResetInputDiagnostics()
{
    const auto inputQueueStats = frameQueue_.GetStats();
    lastInputTimestampUs_ = 0;
    lastInputWallTimeUs_ = 0;
    feedCounter_ = 0;
    inputSequence_ = 0;
    maxInterFrameGapUs_ = 0;
    maxWallTimeGapUs_ = 0;
    inputFrameCount_ = 0;
    lastInputStatsTimeMs_ = 0;
    nativeInputEpoch_ = nativeInputEpoch_ == std::numeric_limits<uint64_t>::max()
        ? 1
        : nativeInputEpoch_ + 1;
    inputDiagnosticIntervalSequence_ = 0;
    captureClockInvalidCount_ = 0;
    captureClockResetCount_ = 0;
    wallClockInvalidCount_ = 0;
    wallClockResetCount_ = 0;
    captureClockReason_ = "missing-previous";
    wallClockReason_ = "missing-previous";
    nativeInputSessionId_.clear();
    nativeInputProducerId_.clear();
    maxCaptureGapSample_ = InputTimingSample{};
    maxWallGapSample_ = InputTimingSample{};
    lifetimeMaxCaptureGapSample_ = InputTimingSample{};
    lifetimeMaxWallGapSample_ = InputTimingSample{};
    lifetimeInputFrameCount_ = 0;
    lifetimeMaxCaptureGapUs_ = 0;
    lifetimeMaxWallGapUs_ = 0;
    lastInputTimingInterval_ = nullptr;
    inputQueueDroppedFramesBaseline_ = inputQueueStats.totalDropped;
    inputQueueDroppedBytesBaseline_ = inputQueueStats.totalDroppedBytes;
    droppedDeltaFramesBaseline_ = droppedDeltaFrames_.load();
    droppedBeforeTransportBaseline_ = droppedBeforeTransport_.load();
    videoTriggerSoftRetriesBaseline_ = videoTriggerSoftRetries_.load();
    videoTriggerStaleDequeuesBaseline_ = videoTriggerStaleDequeues_.load();
    videoTriggerFallbackDequeuesBaseline_ = videoTriggerFallbackDequeues_.load();
    irregularInputWarningStreak_ = 0;
    irregularInputActive_ = false;
}

json VideoDeliveryPipelineOwner::BuildInputTimingDiagnostics() const
{
    std::lock_guard<std::mutex> lock(inputTimingMutex_);
    auto sampleJson = [](const InputTimingSample& sample) -> json {
        if (sample.inputSequence == 0) {
            return nullptr;
        }
        return {
            {"inputSequence", sample.inputSequence},
            {"captureTimestampUs", sample.captureTimestampValid ? json(sample.captureTimestampUs) : json(nullptr)},
            {"captureGapUs", sample.captureGapValid ? json(sample.captureGapUs) : json(nullptr)},
            {"wallArrivalUs", sample.wallArrivalValid ? json(sample.wallArrivalUs) : json(nullptr)},
            {"wallGapUs", sample.wallGapValid ? json(sample.wallGapUs) : json(nullptr)}
        };
    };
    return {
        {"schemaVersion", 1},
        {"nativeInputEpoch", nativeInputEpoch_},
        {"inputSequence", inputSequence_},
        {"lifetimeInputFrameCount", lifetimeInputFrameCount_},
        {"lastCaptureTimestampUs", lastInputTimestampUs_ > 0 ? json(lastInputTimestampUs_) : json(nullptr)},
        {"lastWallArrivalUs", lastInputWallTimeUs_ > 0 ? json(lastInputWallTimeUs_) : json(nullptr)},
        {"currentIntervalFrameCount", inputFrameCount_},
        {"currentIntervalMaxCaptureGapUs", maxInterFrameGapUs_},
        {"currentIntervalMaxWallGapUs", maxWallTimeGapUs_},
        {"lifetimeMaxCaptureGapUs", lifetimeMaxCaptureGapUs_},
        {"lifetimeMaxWallGapUs", lifetimeMaxWallGapUs_},
        {"lifetimeMaxCaptureGapSample", sampleJson(lifetimeMaxCaptureGapSample_)},
        {"lifetimeMaxWallGapSample", sampleJson(lifetimeMaxWallGapSample_)},
        {"lastCompletedInterval", lastInputTimingInterval_.is_null()
            ? json(nullptr)
            : lastInputTimingInterval_}
    };
}

void VideoDeliveryPipelineOwner::ResetSessionState()
{
    senderStallDiagnostics_.Reset();
    std::scoped_lock lock(mutex_, inputTimingMutex_, pressureSnapshotMutex_);
    if (frameSettlementFailure_.Code() != 0)
        WriteOwnedBoundaryFailure("video-settlement-failed-retirement", frameSettlementFailure_.Code());
    frameFailure_.Reset();
    frameSettlementFailure_.Reset();
    const uint64_t currentProducerGeneration =
        producerGeneration_.load(std::memory_order_relaxed);
    producing_ = false;
    pendingVideoProduceConfiguration_.reset();
    if (!videoProducer_) videoFrameEncryptor_ = nullptr;
    mediaFeedEnabled_ = false;
    WipeMediaEncryptionKey(mediaKey_);
    awaitingMediaKey_.store(true, std::memory_order_release);
    activationDeferred_ = false;
    activationAuthorized_ = false;
    seenFirstKeyframe_ = false;
    droppedDeltaFrames_ = 0;
    droppedBeforeTransport_ = 0;
    videoTimingResetPending_ = false;
    videoChannelReady_ = false;
    videoRtpClock_.reset();
    directPushEnabled_ = false;
    directPushFramesSent_ = 0;
    directPushErrors_ = 0;
    directPushLastRtpTimestamp_ = 0;
    directPushDeliveryIntervalSamples_ = 0;
    directPushDeliveryIntervalTotalUs_ = 0;
    directPushDeliveryIntervalMaxUs_ = 0;
    directPushDeliveryGapOver50Ms_ = 0;
    directPushDeliveryGapOver100Ms_ = 0;
    directPushDeliveryGapOver200Ms_ = 0;
    directPushRtpDeltaSamples_ = 0;
    directPushRtpDeltaTotal_ = 0;
    directPushRtpDeltaMax_ = 0;
    directPushMediaDeltaSamples_ = 0;
    directPushMediaDeltaTotalUs_ = 0;
    directPushMediaDeltaMaxUs_ = 0;
    directPushTemporalDependencyErrors_ = 0;
    directPushTemporalMetadataStripped_ = 0;
    directPushTaskQueue_.ResetCounters();
    lastSenderPressureSnapshot_ = nullptr;
    videoStartupBootstrapComplete_ = false;
    videoStartupBootstrapCheckScheduled_ = false;
    videoRateUpdateCount_ = 0;
    videoRateUpdateCountAtChannelReady_ = 0;
    rateControlWriterFence_.Reset();
    temporalAllowanceTransitionJournal_.Reset();
    latestRateControlSequence_.store(0, std::memory_order_relaxed);
    setRatesDiagnosticsCallCount_.store(0, std::memory_order_relaxed);
    setRatesCallbackCallCount_.store(0, std::memory_order_relaxed);
    setRatesDiagnosticsTotalNs_.store(0, std::memory_order_relaxed);
    setRatesDiagnosticsMaxNs_.store(0, std::memory_order_relaxed);
    rateControlCallbacksFrozenForEvidence_.store(false, std::memory_order_release);
    rateControlCallbackEntries_.store(0);
    {
        std::lock_guard<std::mutex> unmappedLock(unmappedEvidenceMutex_);
        unmappedCaptureOffered_.Reset();
        unmappedInvalidBranchRejected_.Reset();
    }
    for (auto& value : lastRtpTimestampByEncoding_) value.store(0, std::memory_order_relaxed);
    for (auto& value : lastCaptureTimestampUsByEncoding_) value.store(0, std::memory_order_relaxed);
    videoChannelFirstReadyAtUs_ = 0;
    videoStartupBootstrapCompletedAtUs_ = 0;
    videoStartupBootstrapTargetFps_ = 0;
    videoStartupBootstrapTargetBitrateBps_ = 0;
    videoStartupFramesReplaced_ = 0;
    videoLatestFrameRecoveryUntilUs_ = 0;
    videoLatestFrameRecoveryEntries_ = 0;
    webrtcTargetFramerateFps_ = 120.0;
    webrtcTargetBitrateBps_ = 10000000;
    videoTriggerTimeouts_ = 0;
    videoTriggerTimeoutBeforeDeliver_ = 0;
    videoTriggerTimeoutAfterDeliver_ = 0;
    videoTriggerSoftRetries_ = 0;
    videoTriggerStaleDequeues_ = 0;
    videoTriggerFallbackDequeues_ = 0;
    maxQueueLatencyUs_ = 0;
    frameQueue_.Clear();
    frameQueue_.ResetStats();
    for (auto& branchState : secondaryVideoBranches_) {
        if (branchState && branchState->queue) {
            branchState->queue->Clear();
            branchState->queue->ResetStats();
        }
    }
    const uint64_t nextProducerGeneration = currentProducerGeneration + 1;
    ridDeliveryEvidence_.Reset(nextProducerGeneration);
    frameQueue_.ConfigureAccounting(ridDeliveryEvidence_, primaryEncodingIndex_.load());
    for (auto& branchState : secondaryVideoBranches_) {
        if (branchState && branchState->queue) {
            branchState->queue->ConfigureAccounting(ridDeliveryEvidence_, branchState->encodingIndex);
        }
    }
    pendingVideoTriggerTracker_.ResetSession();
    ResetInputDiagnostics();
    {
        std::lock_guard<std::mutex> cursorLock(rateControlCursorMutex_);
        rateControlJournal_.Reset();
        producerGeneration_.store(nextProducerGeneration, std::memory_order_release);
    }
}

void VideoDeliveryPipelineOwner::CloseProducer()
{
    std::lock_guard<std::mutex> lock(mutex_);
    if (!videoProducer_) {
        videoFrameEncryptor_ = nullptr;
        pendingVideoProduceConfiguration_.reset();
    }
    if (videoProducer_) {
        Log("debug", "Closing video producer...");
        try {
            videoProducer_->Close();
        } catch (const std::exception& e) {
            throw NativeSenderProducerCloseError(e.what());
        } catch (...) {
            throw NativeSenderProducerCloseError("unknown producer close failure");
        }
        videoProducer_ = nullptr;
        videoFrameEncryptor_ = nullptr;
        producing_ = false;
    }
}

void VideoDeliveryPipelineOwner::ResetListener()
{
    std::lock_guard<std::mutex> lock(mutex_);
    producerListener_.reset();
}

void VideoDeliveryPipelineOwner::ReleaseTrack()
{
    std::lock_guard<std::mutex> lock(mutex_);
    videoTrack_ = nullptr;
    videoTrackSource_ = nullptr;
}

void VideoDeliveryPipelineOwner::ResetStats()
{
    senderStallDiagnostics_.Reset();
    std::scoped_lock lock(mutex_, inputTimingMutex_, pressureSnapshotMutex_);
    framesReceived_ = 0;
    framesSent_ = 0;
    keyframesReceived_ = 0;
    droppedDeltaFrames_ = 0;
    droppedBeforeTransport_ = 0;
    keyframeRequests_ = 0;
    periodicKeyframeRequests_ = 0;
    externalKeyframeRequests_ = 0;
    webrtcKeyframeRequests_ = 0;
    webrtcKeyframeRequestsSuppressed_ = 0;
    lastWebRtcKeyframeRequestAtMs_ = 0;
    directPushKeyframeRequestHeartbeats_ = 0;
    firstTimestampUs_ = -1;
    deqLastWebRtcCaptureTimeMs_ = 0;
    deqLastWallTimeUs_ = 0;
    deqDequeueCount_ = 0;
    deqTotalIntervalDriftUs_ = 0;
    deqMaxIntervalDriftUs_ = 0;
    deqEmptyLogCounter_ = 0;
    videoTimingResetPending_ = false;
    videoChannelReady_ = false;
    videoRtpClock_.reset();
    videoStartupBootstrapComplete_ = false;
    videoStartupBootstrapCheckScheduled_ = false;
    videoRateUpdateCount_ = 0;
    videoRateUpdateCountAtChannelReady_ = 0;
    videoTriggerTimeouts_ = 0;
    videoTriggerTimeoutBeforeDeliver_ = 0;
    videoTriggerTimeoutAfterDeliver_ = 0;
    videoTriggerSoftRetries_ = 0;
    videoTriggerStaleDequeues_ = 0;
    videoTriggerFallbackDequeues_ = 0;
    maxQueueLatencyUs_ = 0;
    videoTriggerPosts_ = 0;
    videoTriggerDeliveries_ = 0;
    videoTriggerPostedAtUs_ = 0;
    videoTriggerDeliveredAtUs_ = 0;
    videoTriggerPostToDeliverMaxUs_ = 0;
    videoTriggerPostToDeliverTotalUs_ = 0;
    videoTriggerPostToDeliverSamples_ = 0;
    videoTriggerDeliverToDequeueMaxUs_ = 0;
    videoTriggerDeliverToDequeueTotalUs_ = 0;
    videoTriggerDeliverToDequeueSamples_ = 0;
    videoChannelFirstReadyAtUs_ = 0;
    videoStartupBootstrapCompletedAtUs_ = 0;
    videoStartupBootstrapTargetFps_ = 0;
    videoStartupBootstrapTargetBitrateBps_ = 0;
    videoStartupFramesReplaced_ = 0;
    videoLatestFrameRecoveryUntilUs_ = 0;
    videoLatestFrameRecoveryEntries_ = 0;
    lastSenderPressureSnapshot_ = nullptr;
    consecutiveTimeouts_ = 0;
    lastDequeuedKeyframeBytes_ = 0;
    h264CleanPointWithoutIdr_ = 0;
    h264IdrWithoutCleanPoint_ = 0;
    producerId_.clear();
    ResetVideoEncodingStateLocked();
    ResetInputDiagnostics();
}

void VideoDeliveryPipelineOwner::Shutdown()
{
    CloseAndDrainFactoryDependency();
    CloseAndDrainRateControlWriters();
    CompleteDeliveryLifecycleForClose();
    CloseProducer();
    ResetListener();
    ReleaseTrack();
    DetachEncoderFactory();
    ResetSessionState();
}

void VideoDeliveryPipelineOwner::Log(const std::string& level, const std::string& message) const
{
    if (log_) {
        log_(level, message);
    }
}

void VideoDeliveryPipelineOwner::EmitError(const std::string& code, const std::string& message) const
{
    if (error_) {
        error_(code, message);
    }
}

void VideoDeliveryPipelineOwner::OnEncoderRateChanged(const RateControlUpdate& update) {
    RunOwnedBoundary(frameSettlementFailure_, "video-rate-callback-entry", [&] {
        RetainedOwnerFailure callbackFailure;
        if (!RunOwnedBoundary(callbackFailure, "video-rate-callback", [&] {
    rateControlCallbackEntries_.fetch_add(1);
    struct CallbackEntry {
        std::atomic<uint64_t>& entries;
        ~CallbackEntry() { entries.fetch_sub(1); }
    } callbackEntry{rateControlCallbackEntries_};
    if (rateControlCallbacksFrozenForEvidence_.load()) return;
    setRatesCallbackCallCount_.fetch_add(1, std::memory_order_acq_rel);
    auto admission = rateControlWriterFence_.TryAdmit();
    if (!admission) return;
    const auto diagnosticsStartedAt = std::chrono::steady_clock::now();
    const int64_t bitrateBps = static_cast<int64_t>(update.adjustedTarget.aggregateBps);
    const double framerateFps = update.targetFps;
    const auto event = rateControlJournal_.Record(
        update,
        GetSteadyTimeUs(),
        videoChannelReady_.load(),
        videoStartupBootstrapComplete_.load());
    latestRateControlSequence_.store(event.sequence, std::memory_order_release);
    const uint64_t diagnosticsElapsedNs = static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::nanoseconds>(
        std::chrono::steady_clock::now() - diagnosticsStartedAt).count());
    setRatesDiagnosticsCallCount_.fetch_add(1, std::memory_order_relaxed);
    setRatesDiagnosticsTotalNs_.fetch_add(diagnosticsElapsedNs, std::memory_order_relaxed);
    auto observedMax = setRatesDiagnosticsMaxNs_.load(std::memory_order_relaxed);
    while (observedMax < diagnosticsElapsedNs && !setRatesDiagnosticsMaxNs_.compare_exchange_weak(
        observedMax, diagnosticsElapsedNs, std::memory_order_relaxed)) {}
    const uint64_t rateUpdateCount = videoRateUpdateCount_.fetch_add(1) + 1;
    webrtcTargetBitrateBps_.store(std::max<int64_t>(0, bitrateBps));
    if (framerateFps > 0.0) {
        webrtcTargetFramerateFps_.store(framerateFps);
    }
    for (size_t index = 0; index < webrtcSpatialTargetBitrateBps_.size(); ++index) {
        webrtcSpatialTargetBitrateBps_[index].store(
            update.adjustedTarget.spatialBps[index],
            std::memory_order_relaxed);
    }
    if (videoChannelReady_.load() && !videoStartupBootstrapComplete_.load()) {
        const uint64_t readyBaseline = videoRateUpdateCountAtChannelReady_.load();
        if (rateUpdateCount > readyBaseline) {
            Log("debug", std::string("[TimingDiag] Startup rate update after channel-ready: count=") +
                std::to_string(rateUpdateCount - readyBaseline) +
                ", bitrate=" + std::to_string(std::max<int64_t>(0, bitrateBps)) +
                ", fps=" + std::to_string(framerateFps));
        }
        MaybeCompleteVideoStartupBootstrap();
    }
    if (videoChannelReady_.load() &&
        !directPushEnabled_.load() &&
        framerateFps >= kDirectPushEnableTargetFps) {
        MaybeActivateDirectPush();
    }

    }, OwnedBoundaryCompletion{})) SettleActivationFailure(callbackFailure.Cause());
    }, OwnedBoundaryCompletion{});
}

void VideoDeliveryPipelineOwner::OnEncoderChannelReady(uint32_t rtpTimestamp, int64_t steadyTimestampUs) {
    RunOwnedBoundary(frameSettlementFailure_, "video-channel-ready-callback-entry", [&] {
        RetainedOwnerFailure callbackFailure;
        if (!RunOwnedBoundary(callbackFailure, "video-channel-ready-callback", [&] {
    bool wasReady;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        wasReady = videoChannelReady_.load();
        if (!wasReady) {
            videoRtpClock_.emplace(rtpTimestamp, steadyTimestampUs);
            videoChannelReady_.store(true);
        }
    }
    if (!wasReady) {
        int64_t firstReadyExpectedUs = 0;
        videoChannelFirstReadyAtUs_.compare_exchange_strong(firstReadyExpectedUs, GetSteadyTimeUs());
        videoRateUpdateCountAtChannelReady_.store(videoRateUpdateCount_.load());
        videoTimingResetPending_.store(true);
        Log("debug", "[TimingDiag] RTP channel ready - preserving queued reference frames during bandwidth bootstrap");
        if (videoChannelReadyCallback_) {
            videoChannelReadyCallback_();
        }
        MaybeCompleteVideoStartupBootstrap();
        MaybeActivateDirectPush();
    }

    }, OwnedBoundaryCompletion{})) SettleActivationFailure(callbackFailure.Cause());
    }, OwnedBoundaryCompletion{});
}

void VideoDeliveryPipelineOwner::MaybeActivateDirectPush() noexcept {
    RunOwnedBoundary(frameSettlementFailure_, "direct-push-activation-entry", [&] {
        RetainedOwnerFailure activationFailure;
        if (!RunOwnedBoundary(activationFailure, "direct-push-activation", [&] {
    if (frameFailure_.Code() != 0 || directPushEnabled_.load() || closing_() || !mediaFeedEnabled_ || !videoChannelReady_.load()) {
        return;
    }

    auto dependency = AcquireFactoryDependency();
    auto* factory = dependency.factory;
    if (!factory) return;
    std::optional<DirectPushRtpClock> rtpClock;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (frameFailure_.Code() != 0) return;
        rtpClock = videoRtpClock_;
    }
    if (!rtpClock) throw std::logic_error("Direct delivery requires the successful queued RTP clock anchor");
    directPushTaskQueue_.Stop({});
    if (frameFailure_.Code() != 0 || closing_() || directPushEnabled_.exchange(true)) {
        return;
    }

    auto* callback = factory
        ? factory->GetRegisteredCallback()
        : nullptr;
    if (!callback) {
        directPushEnabled_ = false;
        Log("debug", "[DirectPush] Activation deferred until EncodedImageCallback is available");
        return;
    }

    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (frameFailure_.Code() != 0 || closing_()) {
            directPushEnabled_.store(false);
            return;
        }
    }
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (frameFailure_.Code() != 0 || !mediaFeedEnabled_.load(std::memory_order_acquire)) {
            directPushEnabled_.store(false);
            return;
        }
        pendingVideoTriggerTracker_.Clear();
        directPushRunning_ = true;
        factory->SetDirectPushActive(true);
    }

    if (!directPushTaskQueue_.Start(
            [this, clock = *rtpClock] { DirectPushThreadFunc(clock); },
            [this](std::exception_ptr failure) noexcept {
                RunOwnedBoundary(frameSettlementFailure_, "direct-push-owner-failure", [&] {
                    SettleActivationFailure(std::move(failure));
                }, OwnedBoundaryCompletion{});
            })) {
        if (frameFailure_.Code() != 0) return;
        throw std::logic_error("Direct-push delivery task rejected its owner admission");
    }
    if (frameFailure_.Code() != 0) return;

    Log(
        "info",
        std::string("[DirectPush] Activated — bypassing VideoStreamEncoder scheduling") +
            (multiEncodingActive_.load() ? " (multi-encoder enabled)" : "")
    );

        }, OwnedBoundaryCompletion{})) SettleActivationFailure(activationFailure.Cause());
    }, OwnedBoundaryCompletion{});
}

void VideoDeliveryPipelineOwner::DirectPushThreadFunc(DirectPushRtpClock rtpClock) {
    auto dependency = AcquireFactoryDependency();
    auto* factory = dependency.factory;
    if (!factory) return;
    Log("info", "[DirectPush] Thread started");

    int64_t lastKeyframeSentAtMs = 0;
    int64_t lowTargetFpsSinceUs = 0;
    constexpr int64_t kForceKeyframeIntervalMs = 2000;  // Force IDR every 2s as PLI backstop

    // Frame-level pacing: space sends at the target frame interval to avoid
    // bursty RTP packet delivery that causes receiver reordering/jitter.
    int64_t nextDeadlineSteadyUs = 0;
    int64_t deliveryDeadlineSteadyUs = 0;
    bool firstFrame = true;
    int64_t lastPrimaryCaptureTimestampUs = 0;
    std::array<bool, webrtc::kMaxSpatialLayers> directPushEncodingAnchored{};
    std::array<int, webrtc::kMaxSpatialLayers> allowedTemporalLayerCounts{};
    allowedTemporalLayerCounts.fill(-1);
    const int64_t rateControlWarmupEndsUs =
        GetSteadyTimeUs() + kDirectPushRateControlWarmupMs * 1000;
    uint32_t lastDirectPushRtpTimestamp = 0;
    bool lastDirectPushRtpTimestampInitialized = false;
    auto nextDeliveryRtpTimestamp = [&](uint32_t maxFramerate) {
        const int64_t deliverySteadyUs = deliveryDeadlineSteadyUs > 0
            ? deliveryDeadlineSteadyUs
            : GetSteadyTimeUs();
        uint32_t rtpTimestamp = rtpClock.TimestampAt(deliverySteadyUs);
        uint32_t rtpDelta = 0;
        if (lastDirectPushRtpTimestampInitialized &&
            static_cast<int32_t>(rtpTimestamp - lastDirectPushRtpTimestamp) <= 0) {
            const uint32_t fps = std::max<uint32_t>(1, maxFramerate);
            rtpTimestamp = lastDirectPushRtpTimestamp + std::max<uint32_t>(1, 90000U / fps);
        }
        if (lastDirectPushRtpTimestampInitialized) {
            rtpDelta = rtpTimestamp - lastDirectPushRtpTimestamp;
            directPushRtpDeltaSamples_++;
            directPushRtpDeltaTotal_.fetch_add(rtpDelta);
            uint32_t maxRtpDelta = directPushRtpDeltaMax_.load();
            while (rtpDelta > maxRtpDelta &&
                   !directPushRtpDeltaMax_.compare_exchange_weak(maxRtpDelta, rtpDelta)) {
            }
        }
        lastDirectPushRtpTimestamp = rtpTimestamp;
        lastDirectPushRtpTimestampInitialized = true;
        return rtpTimestamp;
    };
    int64_t lastDeliverySteadyUs = 0;
    int64_t previousIterationEndedWallUs = SenderStallDiagnostics::WallTimeUs();
    int64_t previousIterationEndedThreadCpuUs = SenderStallDiagnostics::ThreadCpuTimeUs();
    webrtc::scoped_refptr<FakeVideoTrackSource> keyframeRequestHeartbeatSource;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        keyframeRequestHeartbeatSource = videoTrackSource_;
    }
    int64_t lastKeyframeRequestHeartbeatUs = 0;
    uint32_t keyframeRequestHeartbeatWidth = 0;
    uint32_t keyframeRequestHeartbeatHeight = 0;
    auto maybeDeliverKeyframeRequestHeartbeat = [&]() {
        if (!keyframeRequestHeartbeatSource ||
            keyframeRequestHeartbeatWidth == 0 ||
            keyframeRequestHeartbeatHeight == 0) {
            return;
        }
        const int64_t nowUs = GetSteadyTimeUs();
        if (lastKeyframeRequestHeartbeatUs > 0 &&
            nowUs - lastKeyframeRequestHeartbeatUs < kDirectPushKeyframeRequestHeartbeatMs * 1000) {
            return;
        }
        lastKeyframeRequestHeartbeatUs = nowUs;
        keyframeRequestHeartbeatSource->DeliverFrame(
            keyframeRequestHeartbeatWidth,
            keyframeRequestHeartbeatHeight,
            nowUs);
        directPushKeyframeRequestHeartbeats_++;
    };

        struct DirectPushLayer {
            size_t encodingIndex{0};
            uint32_t branchIndex{0};
            bool isPrimary{false};
            DequeuedFrame delivery;
            MfAdapter* mfAdapter{nullptr};
            std::atomic<uint64_t>* lastKeyframeBytes{nullptr};
            std::optional<webrtc::ScalabilityMode> scalabilityMode;
            std::string rid;
        };
    while (directPushRunning_.load() && frameFailure_.Code() == 0 &&
           !closing_() && mediaFeedEnabled_.load(std::memory_order_acquire)) {
        std::optional<DequeuedFrame> frameOpt;
        std::optional<DequeuedFrame> branchFrame;
        std::vector<DirectPushLayer> pendingLayers;
        try {
        pendingLayers.reserve(1 + secondaryVideoBranches_.size());
        maybeDeliverKeyframeRequestHeartbeat();
        senderStallDiagnostics_.RecordElapsed(
            SenderStallStage::BetweenIterations,
            previousIterationEndedWallUs,
            previousIterationEndedThreadCpuUs);
        const auto queueWaitToken = senderStallDiagnostics_.BeginStage(SenderStallStage::QueueWait);
        // Wait for a frame with 100ms timeout (allows periodic shutdown checks)
        {
            MediaKeyDiagnosticOperation dequeue("primary-dequeue-direct", mediaKeyDiagnosticEpoch_.load(), 0);
            frameOpt = frameQueue_.PopWait(100, DeliveryPath::DirectPush);
            dequeue.Complete(frameOpt ? "dequeued" : "empty");
        }
        senderStallDiagnostics_.EndStage(queueWaitToken);
        if (!frameOpt) {
            previousIterationEndedWallUs = SenderStallDiagnostics::WallTimeUs();
            previousIterationEndedThreadCpuUs = SenderStallDiagnostics::ThreadCpuTimeUs();
            continue;
        }
        auto& dequeuedFrame = *frameOpt;
        auto& frame = dequeuedFrame.Frame();
        const size_t dequeuedPrimaryEncodingIndex = primaryEncodingIndex_.load(std::memory_order_relaxed);
        if (
            dequeuedFrame.Path() != DeliveryPath::DirectPush ||
            dequeuedFrame.EncodingIndex() != dequeuedPrimaryEncodingIndex
        ) {
            dequeuedFrame.RejectOwnership();
            throw std::logic_error("DirectPush primary dequeue ownership is invalid");
        }
        if (!directPushRunning_.load() || closing_()) {
            dequeuedFrame.RecordDirectPushDisposition(DirectPushDisposition::PrepareFailed);
            break;
        }

        const auto queueInspectToken = senderStallDiagnostics_.BeginStage(SenderStallStage::QueueInspect);
        const auto remainingQueueStats = frameQueue_.GetStats();
        senderStallDiagnostics_.EndStage(queueInspectToken);
        const int64_t nowUs = GetSteadyTimeUs();
        const int64_t bootstrapCompletedAtUs = videoStartupBootstrapCompletedAtUs_.load();
        const bool startupGraceActive =
            !videoStartupBootstrapComplete_.load() ||
            (bootstrapCompletedAtUs > 0 &&
             nowUs < (bootstrapCompletedAtUs + (kDirectPushLowTargetFpsGraceMs * 1000)));
        const double targetFps = webrtcTargetFramerateFps_.load();
        const double primaryConfiguredFps =
            multiEncodingActive_.load() && primaryMaxFramerate_.load() > 0
                ? static_cast<double>(primaryMaxFramerate_.load())
                : 0.0;
        // WebRTC's aggregate framerate target is not a reliable pacing source
        // for multi-encoder topology runs. Lower requested layers can pull the
        // reported target down even while the primary branch should keep flowing
        // at capture cadence.
        const double effectiveTargetFps = primaryConfiguredFps > 0.0
            ? std::max(targetFps, primaryConfiguredFps)
            : targetFps;
        const bool queuePressureRequiresFallback =
            remainingQueueStats.currentSize >= kDirectPushDisableQueueSize ||
            remainingQueueStats.oldestFrameAgeMs >= kDirectPushDisableQueueAgeMs;
        const bool primaryQueueRequiresResync =
            multiEncodingActive_.load() &&
            !startupGraceActive &&
            (remainingQueueStats.currentSize >= kDirectPushPrimaryRecoveryQueueSize ||
             remainingQueueStats.oldestFrameAgeMs >= kDirectPushPrimaryRecoveryQueueAgeMs);
        const bool lowTargetFpsActive =
            !startupGraceActive &&
            effectiveTargetFps > 0.0 &&
            effectiveTargetFps < kDirectPushDisableTargetFps;
        if (lowTargetFpsActive) {
            if (lowTargetFpsSinceUs <= 0) {
                lowTargetFpsSinceUs = nowUs;
            }
        } else {
            lowTargetFpsSinceUs = 0;
        }
        const int64_t lowTargetFpsDurationMs =
            lowTargetFpsSinceUs > 0 ? (nowUs - lowTargetFpsSinceUs) / 1000 : 0;
        const bool sustainedLowTargetFpsRequiresFallback =
            lowTargetFpsActive &&
            lowTargetFpsDurationMs >= kDirectPushDisableLowTargetFpsHoldMs;
        // Keep direct delivery active while multiple encodings share the queue.
        const bool shouldFallbackToQueuedDelivery =
            !multiEncodingActive_.load() &&
            (queuePressureRequiresFallback || sustainedLowTargetFpsRequiresFallback);
        if (shouldFallbackToQueuedDelivery) {
            dequeuedFrame.RecordDirectPushDisposition(DirectPushDisposition::PrepareFailed);
            Log("warn", std::string("[DirectPush] Deactivating and returning to queued delivery: targetFps=") +
                std::to_string(targetFps) +
                ", effectiveTargetFps=" + std::to_string(effectiveTargetFps) +
                ", lowTargetFpsMs=" + std::to_string(lowTargetFpsDurationMs) +
                ", queueSize=" + std::to_string(remainingQueueStats.currentSize) +
                ", queueAge=" + std::to_string(remainingQueueStats.oldestFrameAgeMs) + "ms");
            directPushEnabled_.store(false);
            directPushRunning_.store(false);
            videoTimingResetPending_.store(true);
            ScheduleQueuedFrameDelivery();
            break;
        }

        SenderStallIterationRecord stallIteration;
        stallIteration.startedWallUs = SenderStallDiagnostics::WallTimeUs();
        const int64_t stallIterationStartedThreadCpuUs = SenderStallDiagnostics::ThreadCpuTimeUs();
        stallIteration.frameTimestampUs = frame.timestampUs;
        stallIteration.frameBytes = static_cast<uint64_t>(frame.Size()) +
            static_cast<uint64_t>(frame.spsPps.size());
        stallIteration.keyframe = frame.isKeyFrame;
        stallIteration.queueSize = remainingQueueStats.currentSize;
        stallIteration.queueBytes = remainingQueueStats.currentBytes;
        stallIteration.queueOldestAgeMs = remainingQueueStats.oldestFrameAgeMs;
        stallIteration.poppedFrameAgeMs = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - frame.enqueueTime).count();
        auto completeStallIteration = [&]() {
            stallIteration.endedWallUs = SenderStallDiagnostics::WallTimeUs();
            stallIteration.iteration = senderStallDiagnostics_.RecordElapsed(
                SenderStallStage::Iteration,
                stallIteration.startedWallUs,
                stallIterationStartedThreadCpuUs);
            senderStallDiagnostics_.CompleteIteration(std::move(stallIteration));
            previousIterationEndedWallUs = SenderStallDiagnostics::WallTimeUs();
            previousIterationEndedThreadCpuUs = SenderStallDiagnostics::ThreadCpuTimeUs();
        };
        if (primaryQueueRequiresResync) {
            dequeuedFrame.RecordDirectPushDisposition(
                DirectPushDisposition::WaitingForAnchorKeyframe);
            LogVideoPressureSnapshot(
                "direct_push_primary_queue_resync",
                &frame,
                stallIteration.poppedFrameAgeMs * 1000,
                lastDequeuedFrameTimestampUs_.load());
            Log("info", std::string("[DirectPush] Primary queue resync: queueSize=") +
                std::to_string(remainingQueueStats.currentSize) +
                ", queueAge=" + std::to_string(remainingQueueStats.oldestFrameAgeMs) +
                "ms. Clearing stale encoded frames and requesting keyframe.");
            EnterLatestFrameRecoveryMode("direct-push primary queue pressure");
            frameQueue_.Clear(false);
            for (auto& branchState : secondaryVideoBranches_) {
                if (branchState && branchState->queue) {
                    branchState->queue->Clear(false);
                    branchState->seenFirstKeyframe.store(false);
                    branchState->directPushResyncPending.store(true);
                    if (branchState->mfAdapter) {
                        branchState->mfAdapter->ClearCache();
                    }
                }
            }
            pendingVideoTriggerTracker_.Clear();
            seenFirstKeyframe_.store(false);
            videoTimingResetPending_.store(true);
            ForceMfIdr();
            firstFrame = true;
            directPushEncodingAnchored.fill(false);
            lastPrimaryCaptureTimestampUs = 0;
            completeStallIteration();
            continue;
        }

        const int64_t queueLatencyUs = std::chrono::duration_cast<std::chrono::microseconds>(
            std::chrono::steady_clock::now() - frame.enqueueTime).count();
        int64_t maxQueueLatencyUs = maxQueueLatencyUs_.load();
        while (queueLatencyUs > maxQueueLatencyUs &&
               !maxQueueLatencyUs_.compare_exchange_weak(maxQueueLatencyUs, queueLatencyUs)) {
        }
        lastDequeuedFrameTimestampUs_.store(frame.timestampUs);

        // Keep modest backlog paced instead of bursting delayed bridge callbacks
        // into WebRTC. Large/stale backlog still bypasses pacing so recovery can
        // catch up or trip the resync path above.
        if (!firstFrame && !queuePressureRequiresFallback) {
            double pacingTargetFps = effectiveTargetFps;
            if (startupGraceActive && pacingTargetFps < kDirectPushEnableTargetFps) {
                pacingTargetFps = kDirectPushEnableTargetFps;
            }
            int64_t targetIntervalUs = pacingTargetFps > 1.0
                ? static_cast<int64_t>(1000000.0 / pacingTargetFps)
                : 8333;
            if (lastPrimaryCaptureTimestampUs > 0 && frame.timestampUs > lastPrimaryCaptureTimestampUs) {
                const int64_t captureIntervalUs = frame.timestampUs - lastPrimaryCaptureTimestampUs;
                if (captureIntervalUs >= 1000 && captureIntervalUs <= 100000) {
                    targetIntervalUs = captureIntervalUs;
                }
            }
            auto now = std::chrono::steady_clock::now();
            const int64_t nowSteadyUs = GetSteadyTimeUs();
            nextDeadlineSteadyUs = AdvanceDirectPushDeadlineUs(nextDeadlineSteadyUs, nowSteadyUs, targetIntervalUs);
            deliveryDeadlineSteadyUs = nextDeadlineSteadyUs;
            if (nextDeadlineSteadyUs > nowSteadyUs) {
                stallIteration.pacingRequestedUs = nextDeadlineSteadyUs - nowSteadyUs;
                const auto pacingToken = senderStallDiagnostics_.BeginStage(
                    SenderStallStage::PacingSleep,
                    -1,
                    frame.timestampUs,
                    stallIteration.frameBytes,
                    frame.isKeyFrame);
                const int64_t pacingStartedWallUs = SenderStallDiagnostics::WallTimeUs();
                std::this_thread::sleep_until(now + std::chrono::microseconds(stallIteration.pacingRequestedUs));
                stallIteration.pacingActualUs = std::max<int64_t>(
                    0,
                    SenderStallDiagnostics::WallTimeUs() - pacingStartedWallUs);
                stallIteration.pacingOversleepUs = std::max<int64_t>(
                    0,
                    stallIteration.pacingActualUs - stallIteration.pacingRequestedUs);
                senderStallDiagnostics_.EndStage(pacingToken);
            }
        }
        const int64_t deliverySteadyUs = GetSteadyTimeUs();
        if (lastDeliverySteadyUs > 0 && deliverySteadyUs > lastDeliverySteadyUs) {
            const int64_t intervalUs = deliverySteadyUs - lastDeliverySteadyUs;
            directPushDeliveryIntervalSamples_++;
            directPushDeliveryIntervalTotalUs_.fetch_add(intervalUs);
            int64_t maxDeliveryIntervalUs = directPushDeliveryIntervalMaxUs_.load();
            while (intervalUs > maxDeliveryIntervalUs &&
                   !directPushDeliveryIntervalMaxUs_.compare_exchange_weak(maxDeliveryIntervalUs, intervalUs)) {
            }
            if (intervalUs > 50000) {
                directPushDeliveryGapOver50Ms_++;
            }
            if (intervalUs > 100000) {
                directPushDeliveryGapOver100Ms_++;
            }
            if (intervalUs > 200000) {
                directPushDeliveryGapOver200Ms_++;
            }
        }
        if (lastPrimaryCaptureTimestampUs > 0 && frame.timestampUs > lastPrimaryCaptureTimestampUs) {
            const int64_t mediaDeltaUs = frame.timestampUs - lastPrimaryCaptureTimestampUs;
            directPushMediaDeltaSamples_++;
            directPushMediaDeltaTotalUs_.fetch_add(mediaDeltaUs);
            int64_t maxMediaDeltaUs = directPushMediaDeltaMaxUs_.load();
            while (mediaDeltaUs > maxMediaDeltaUs &&
                   !directPushMediaDeltaMaxUs_.compare_exchange_weak(maxMediaDeltaUs, mediaDeltaUs)) {
            }
        }
        lastDeliverySteadyUs = deliverySteadyUs;
        firstFrame = false;
        lastPrimaryCaptureTimestampUs = frame.timestampUs;

        const int64_t frameNowMs = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now().time_since_epoch()).count();
        if (frame.isKeyFrame) {
            lastKeyframeSentAtMs = frameNowMs;
        } else if (lastKeyframeSentAtMs > 0 &&
                   (frameNowMs - lastKeyframeSentAtMs) > kForceKeyframeIntervalMs) {
            periodicKeyframeRequests_++;
            ForceMfIdr();
            lastKeyframeSentAtMs = frameNowMs;  // Reset timer; IDR will arrive shortly
        }

        // Get the callback each iteration (encoder could be recreated)
        auto* callback = factory
            ? factory->GetRegisteredCallback()
            : nullptr;
        if (!callback) {
            directPushErrors_++;
            dequeuedFrame.RecordDirectPushDisposition(DirectPushDisposition::PrepareFailed);
            completeStallIteration();
            continue;
        }

        const auto layerAssemblyToken = senderStallDiagnostics_.BeginStage(
            SenderStallStage::LayerAssembly,
            -1,
            frame.timestampUs,
            stallIteration.frameBytes,
            frame.isKeyFrame);
        auto ridForEncodingIndex = [&](size_t encodingIndex) -> std::string {
            return encodingIndex < configuredVideoEncodings_.size()
                ? configuredVideoEncodings_[encodingIndex].rid
                : "unknown";
        };
#ifdef _WIN32
        auto suppressWindowsSecondaryBranch = [&](
            SecondaryVideoBranchState& branchState,
            const EncodedFrame& primaryFrame,
            const EncodedFrame& branchFrame,
            const std::string& reason) {
            const bool wasSuppressed = branchState.deliverySuppressed.exchange(true);
            const uint64_t suppressedCount = branchState.deliverySuppressedFrames.fetch_add(1) + 1;
            branchState.seenFirstKeyframe.store(false);
            branchState.directPushResyncPending.store(true);
            if (branchState.queue) {
                branchState.queue->Clear(false);
            }
            if (branchState.mfAdapter) {
                branchState.mfAdapter->ClearCache();
            }
            if (branchState.encodingIndex < directPushEncodingAnchored.size()) {
                directPushEncodingAnchored[branchState.encodingIndex] = false;
            }
            if (branchState.encodingIndex < temporalDependencyTrackers_.size()) {
                temporalDependencyTrackers_[branchState.encodingIndex].Reset();
            }
            if (!wasSuppressed || reason == "waiting-for-valid-keyframe-after-suppression") {
                ForceMfIdr();
            }
            if (!wasSuppressed || suppressedCount <= 5 || suppressedCount % 60 == 0) {
                Log(
                    "warn",
                    "[DirectPush] Suppressing invalid Windows secondary branch: reason=" + reason +
                        " branch=" + std::to_string(branchState.branchIndex) +
                        " encoding=" + std::to_string(branchState.encodingIndex) +
                        " primary=" + std::to_string(primaryFrame.width) + "x" +
                        std::to_string(primaryFrame.height) +
                        " secondary=" + std::to_string(branchFrame.width) + "x" +
                        std::to_string(branchFrame.height) +
                        " keyframe=" + std::to_string(branchFrame.isKeyFrame ? 1 : 0) +
                        " suppressed=" + std::to_string(suppressedCount));
            }
        };
        auto reenableWindowsSecondaryBranch = [&](SecondaryVideoBranchState& branchState, const EncodedFrame& branchFrame) {
            if (!branchState.deliverySuppressed.exchange(false)) {
                return;
            }
            branchState.deliverySuppressedFrames.store(0);
            branchState.seenFirstKeyframe.store(true);
            branchState.directPushResyncPending.store(false);
            if (branchState.encodingIndex < directPushEncodingAnchored.size()) {
                directPushEncodingAnchored[branchState.encodingIndex] = false;
            }
            if (branchState.encodingIndex < temporalDependencyTrackers_.size()) {
                temporalDependencyTrackers_[branchState.encodingIndex].Reset();
            }
            Log(
                "info",
                "[DirectPush] Re-enabled Windows secondary branch after valid keyframe: branch=" +
                    std::to_string(branchState.branchIndex) +
                    " encoding=" + std::to_string(branchState.encodingIndex) +
                    " size=" + std::to_string(branchFrame.width) + "x" +
                    std::to_string(branchFrame.height));
        };
#endif
        const int64_t primaryCaptureTimeMs = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now().time_since_epoch()).count();
        const uint32_t primaryMaxFramerate = primaryMaxFramerate_.load() > 0
            ? primaryMaxFramerate_.load()
            : static_cast<uint32_t>(std::max(1.0, effectiveTargetFps));
        const uint32_t deliveryRtpTimestamp = nextDeliveryRtpTimestamp(primaryMaxFramerate);
        auto primaryRid = ridForEncodingIndex(primaryEncodingIndex_.load());
        pendingLayers.push_back(DirectPushLayer{
            primaryEncodingIndex_.load(),
            0,
            true,
            std::move(dequeuedFrame),
            &mfAdapter_,
            &lastDequeuedKeyframeBytes_,
            primaryScalabilityMode_,
            std::move(primaryRid)
        });

        if (multiEncodingActive_.load()) {
            for (auto& branchState : secondaryVideoBranches_) {
                if (!branchState || !branchState->queue || !branchState->mfAdapter) {
                    continue;
                }

                auto branchQueueStats = branchState->queue->GetStats();
                const bool branchQueueBacklogged =
                    branchQueueStats.currentSize >= kSecondaryBranchResyncQueueSize ||
                    branchQueueStats.oldestFrameAgeMs >= kSecondaryBranchResyncQueueAgeMs;
                if (branchQueueBacklogged) {
                    const size_t drainedFrames = branchState->queue->DrainStaleFrames();
                    if (drainedFrames > 0) {
                        branchState->directPushResyncPending.store(true);
                        directPushEncodingAnchored[branchState->encodingIndex] = false;
                        temporalDependencyTrackers_[branchState->encodingIndex].Reset();
                        Log("info", std::string("[DirectPush] Secondary branch resync: branch=") +
                            std::to_string(branchState->branchIndex) +
                            " encoding=" + std::to_string(branchState->encodingIndex) +
                            " drained=" + std::to_string(drainedFrames) +
                            " queueSize=" + std::to_string(branchQueueStats.currentSize) +
                            " queueAge=" + std::to_string(branchQueueStats.oldestFrameAgeMs) + "ms");
                    } else {
                        Log("info", std::string("[DirectPush] Secondary branch resync: branch=") +
                            std::to_string(branchState->branchIndex) +
                            " encoding=" + std::to_string(branchState->encodingIndex) +
                            " queueSize=" + std::to_string(branchQueueStats.currentSize) +
                            " queueAge=" + std::to_string(branchQueueStats.oldestFrameAgeMs) +
                            "ms. Clearing stale branch queue and requesting keyframe.");
                        branchState->queue->Clear(false);
                        branchState->seenFirstKeyframe.store(false);
                        branchState->directPushResyncPending.store(true);
                        directPushEncodingAnchored[branchState->encodingIndex] = false;
                        temporalDependencyTrackers_[branchState->encodingIndex].Reset();
                        branchState->mfAdapter->ClearCache();
                        ForceMfIdr();
                        continue;
                    }
                }

                // Preserve frame order within each branch. Delivery time supplies the RTP timestamp.
                {
                    MediaKeyDiagnosticOperation dequeue("secondary-dequeue-direct", mediaKeyDiagnosticEpoch_.load(), branchState->branchIndex);
                    branchFrame = branchState->queue->Pop(DeliveryPath::DirectPush);
                    dequeue.Complete(branchFrame ? "dequeued" : "empty");
                }
                if (!branchFrame) {
                    continue;
                }
                if (
                    branchFrame->Path() != DeliveryPath::DirectPush ||
                    branchFrame->EncodingIndex() != branchState->encodingIndex
                ) {
                    branchFrame->RejectOwnership();
                    throw std::logic_error("DirectPush branch dequeue ownership is invalid");
                }
                if (branchState->directPushResyncPending.exchange(false)) {
                    directPushEncodingAnchored[branchState->encodingIndex] = false;
                    temporalDependencyTrackers_[branchState->encodingIndex].Reset();
                }

#ifdef _WIN32
                const EncodedFrame& primaryFrame = pendingLayers.front().delivery.Frame();
                if (!IsWindowsSecondaryBranchFrameValidForPrimary(primaryFrame, branchFrame->Frame())) {
                    branchFrame->RecordDirectPushDisposition(DirectPushDisposition::MetadataInvalid);
                    suppressWindowsSecondaryBranch(
                        *branchState,
                        primaryFrame,
                        branchFrame->Frame(),
                        "secondary-not-smaller-than-primary");
                    continue;
                }
                if (branchState->deliverySuppressed.load()) {
                    if (!WindowsKeyframeCarriesParameterSets(branchFrame->Frame(), *branchState->mfAdapter)) {
                        branchFrame->RecordDirectPushDisposition(
                            DirectPushDisposition::WaitingForAnchorKeyframe);
                        suppressWindowsSecondaryBranch(
                            *branchState,
                            primaryFrame,
                            branchFrame->Frame(),
                            "waiting-for-valid-keyframe-after-suppression");
                        continue;
                    }
                    reenableWindowsSecondaryBranch(*branchState, branchFrame->Frame());
                }
#endif

                auto branchRid = ridForEncodingIndex(branchState->encodingIndex);
                pendingLayers.push_back(DirectPushLayer{
                    branchState->encodingIndex,
                    branchState->branchIndex,
                    false,
                    std::move(*branchFrame),
                    branchState->mfAdapter.get(),
                    &branchState->lastDequeuedKeyframeBytes,
                    branchState->scalabilityMode,
                    std::move(branchRid)
                });
            }
        }

        std::sort(
            pendingLayers.begin(),
            pendingLayers.end(),
            [](const DirectPushLayer& lhs, const DirectPushLayer& rhs) {
                if (lhs.encodingIndex != rhs.encodingIndex) {
                    return lhs.encodingIndex < rhs.encodingIndex;
                }
                return lhs.isPrimary && !rhs.isPrimary;
            });
        stallIteration.layerAssembly = senderStallDiagnostics_.EndStage(layerAssemblyToken);

        bool primaryDelivered = false;
        for (auto& pendingLayer : pendingLayers) {
            if (frameFailure_.Code() != 0 || !directPushRunning_.load() || closing_()) {
                pendingLayer.delivery.RecordDirectPushDisposition(DirectPushDisposition::PrepareFailed);
                continue;
            }
            if (
                pendingLayer.delivery.Path() != DeliveryPath::DirectPush ||
                pendingLayer.delivery.EncodingIndex() != pendingLayer.encodingIndex
            ) {
                pendingLayer.delivery.RejectOwnership();
                throw std::logic_error("DirectPush callback layer ownership is invalid");
            }
            SenderStallLayerRecord layerRecord;
            layerRecord.encodingIndex = static_cast<int32_t>(pendingLayer.encodingIndex);
            layerRecord.branchIndex = pendingLayer.branchIndex;
            layerRecord.primary = pendingLayer.isPrimary;
            layerRecord.bytes = static_cast<uint64_t>(pendingLayer.delivery.Frame().Size()) +
                static_cast<uint64_t>(pendingLayer.delivery.Frame().spsPps.size());
            layerRecord.keyframe = pendingLayer.delivery.Frame().isKeyFrame;
            const uint8_t configuredTemporalLayerCount = pendingLayer.encodingIndex < configuredVideoEncodings_.size()
                ? GetTemporalLayerCountForScalabilityMode(
                    configuredVideoEncodings_[pendingLayer.encodingIndex].scalabilityMode)
                : 1;
            const int64_t allocationNowUs = GetSteadyTimeUs();
            const bool warmupActive = allocationNowUs < rateControlWarmupEndsUs;
            const auto temporalAllowance = ResolveDirectPushTemporalAllowance(
                configuredTemporalLayerCount);
            const uint8_t allowedTemporalLayerCount = temporalAllowance.allowedTemporalLayerCount;
            if (
                pendingLayer.encodingIndex < allowedTemporalLayerCounts.size() &&
                allowedTemporalLayerCounts[pendingLayer.encodingIndex] != allowedTemporalLayerCount
            ) {
                const int previousCount = allowedTemporalLayerCounts[pendingLayer.encodingIndex];
                allowedTemporalLayerCounts[pendingLayer.encodingIndex] = allowedTemporalLayerCount;
                const uint64_t latestAllocationSequence =
                    latestRateControlSequence_.load(std::memory_order_acquire);
                const auto transition = temporalAllowanceTransitionJournal_.Record(
                    pendingLayer.encodingIndex,
                    previousCount,
                    allowedTemporalLayerCount,
                    temporalAllowance.configuredTemporalLayerCount,
                    warmupActive,
                    latestAllocationSequence,
                    latestAllocationSequence);
                Log("debug", FormatTemporalAllowanceTransitionLog(transition, pendingLayer.rid));
                if (allowedTemporalLayerCount > 0) {
                    temporalDependencyTrackers_[pendingLayer.encodingIndex].SetEnabledTemporalLayerCount(
                        allowedTemporalLayerCount);
                }
                if (previousCount >= 0) {
                    directPushEncodingAnchored[pendingLayer.encodingIndex] = false;
                    temporalDependencyTrackers_[pendingLayer.encodingIndex].Reset();
                    ForceMfIdr();
                }
            }
            if (allowedTemporalLayerCount == 0) {
                directPushEncodingAnchored[pendingLayer.encodingIndex] = false;
                pendingLayer.delivery.RecordDirectPushDisposition(
                    DirectPushDisposition::ZeroAllowance);
                continue;
            }
            if (
                pendingLayer.delivery.Frame().temporalIndex.has_value() &&
                pendingLayer.delivery.Frame().temporalIndex.value() >= allowedTemporalLayerCount
            ) {
                pendingLayer.delivery.RecordDirectPushDisposition(
                    DirectPushDisposition::TemporalFiltered);
                continue;
            }
            const bool temporalScalabilityAdvertised =
                pendingLayer.scalabilityMode.has_value() &&
                pendingLayer.scalabilityMode.value() != webrtc::ScalabilityMode::kL1T1;
            const bool temporalScalabilityEnabled =
                temporalScalabilityAdvertised &&
                pendingLayer.delivery.Frame().temporalIndex.has_value();
            if (temporalScalabilityAdvertised && !pendingLayer.delivery.Frame().temporalIndex.has_value()) {
                const uint64_t dependencyErrorCount =
                    directPushTemporalDependencyErrors_.fetch_add(1) + 1;
                const uint64_t strippedCount =
                    directPushTemporalMetadataStripped_.fetch_add(1) + 1;
                const bool temporalEncodingIndexInRange =
                    pendingLayer.encodingIndex < temporalDependencyTrackers_.size();
                if (temporalEncodingIndexInRange) {
                    temporalDependencyTrackers_[pendingLayer.encodingIndex].SetScalabilityMode(
                        pendingLayer.scalabilityMode);
                }
                const std::string expectedTemporalIds =
                    temporalEncodingIndexInRange
                        ? temporalDependencyTrackers_[pendingLayer.encodingIndex].DescribeExpectedTemporalIds()
                        : "encoding-index-out-of-range";
                const std::string message =
                    "[DirectPush] Missing temporal metadata on advertised temporal encoding: simulcast=" +
                    std::to_string(pendingLayer.encodingIndex) +
                    " branchIndex=" + std::to_string(pendingLayer.branchIndex) +
                    " rid=" + pendingLayer.rid +
                    " scalabilityMode=" + DescribeDirectPushScalabilityMode(pendingLayer.scalabilityMode) +
                    " temporalIndex=missing expectedTemporalIds=" +
                    expectedTemporalIds +
                    " keyframe=" + std::to_string(pendingLayer.delivery.Frame().isKeyFrame ? 1 : 0) +
                    " timestampUs=" + std::to_string(pendingLayer.delivery.Frame().timestampUs) +
                    " dims=" + std::to_string(pendingLayer.delivery.Frame().width) + "x" +
                    std::to_string(pendingLayer.delivery.Frame().height) +
                    " dependencyErrors=" +
                    std::to_string(dependencyErrorCount) +
                    " stripped=" +
                    std::to_string(strippedCount);
                if (dependencyErrorCount <= 5 || dependencyErrorCount % 60 == 0) {
#ifdef _WIN32
                    if (temporalEncodingIndexInRange) {
                        Log("warn", "Recoverable VIDEO_TEMPORAL_METADATA_FAILED: " + message);
                    } else {
                        EmitError(
                            "VIDEO_TEMPORAL_METADATA_FAILED",
                            message);
                    }
#else
                    EmitError(
                        "VIDEO_TEMPORAL_METADATA_FAILED",
                        message);
#endif
                }
#ifdef _WIN32
                if (temporalEncodingIndexInRange) {
                    temporalDependencyTrackers_[pendingLayer.encodingIndex].Reset();
                    if (dependencyErrorCount <= 3 || dependencyErrorCount % 60 == 0) {
                        ForceMfIdr();
                    }
                }
#endif
            }
            if (temporalScalabilityEnabled) {
                if (pendingLayer.encodingIndex >= directPushEncodingAnchored.size()) {
                    pendingLayer.delivery.RecordDirectPushDisposition(
                        DirectPushDisposition::MetadataInvalid);
                    EmitError(
                        "VIDEO_TEMPORAL_METADATA_FAILED",
                        "[DirectPush] Temporal encoding index out of range: simulcast=" +
                            std::to_string(pendingLayer.encodingIndex) +
                            " branchIndex=" + std::to_string(pendingLayer.branchIndex) +
                            " rid=" + pendingLayer.rid +
                            " scalabilityMode=" + DescribeDirectPushScalabilityMode(pendingLayer.scalabilityMode) +
                            " temporalIndex=" +
                            std::to_string(static_cast<int>(pendingLayer.delivery.Frame().temporalIndex.value())) +
                            " keyframe=" + std::to_string(pendingLayer.delivery.Frame().isKeyFrame ? 1 : 0) +
                            " timestampUs=" + std::to_string(pendingLayer.delivery.Frame().timestampUs) +
                            " dims=" + std::to_string(pendingLayer.delivery.Frame().width) + "x" +
                            std::to_string(pendingLayer.delivery.Frame().height));
                    continue;
                }
                if (!directPushEncodingAnchored[pendingLayer.encodingIndex]) {
                    if (!pendingLayer.delivery.Frame().isKeyFrame) {
                        ForceMfIdr();
                        pendingLayer.delivery.RecordDirectPushDisposition(
                            DirectPushDisposition::WaitingForAnchorKeyframe);
                        continue;
                    }
                    temporalDependencyTrackers_[pendingLayer.encodingIndex].Reset();
                    directPushEncodingAnchored[pendingLayer.encodingIndex] = true;
                }
            }

            webrtc::EncodedImage encodedImage;
            const auto prepareToken = senderStallDiagnostics_.BeginStage(
                SenderStallStage::PrepareEncodedImage,
                static_cast<int32_t>(pendingLayer.encodingIndex),
                pendingLayer.delivery.Frame().timestampUs,
                layerRecord.bytes,
                pendingLayer.delivery.Frame().isKeyFrame);
            layerRecord.prepareStartedWallUs = prepareToken.startedWallUs;
            uint64_t parameterSetBytesAdded = 0;
            if (!pendingLayer.mfAdapter || !PrepareEncodedImageFromFrame(
                    pendingLayer.delivery.Frame(),
                    *pendingLayer.mfAdapter,
                    encodedImage,
                    deliveryRtpTimestamp,
                    primaryCaptureTimeMs,
                    pendingLayer.lastKeyframeBytes,
                    &parameterSetBytesAdded)) {
                pendingLayer.delivery.RecordDirectPushDisposition(
                    DirectPushDisposition::PrepareFailed);
                layerRecord.prepare = senderStallDiagnostics_.EndStage(prepareToken);
                if (stallIteration.layerCount < stallIteration.layers.size()) {
                    stallIteration.layers[stallIteration.layerCount++] = layerRecord;
                }
                continue;
            }
            if (encodedImage.qp_ < 0) encodedImage.qp_ = kPassthroughUnavailableH264Qp;
            layerRecord.prepare = senderStallDiagnostics_.EndStage(prepareToken);
            encodedImage.ntp_time_ms_ = 0;
            encodedImage.SetSimulcastIndex(static_cast<int>(pendingLayer.encodingIndex));
            encodedImage.content_type_ = webrtc::VideoContentType::UNSPECIFIED;
            encodedImage.timing_.flags = webrtc::VideoSendTiming::kInvalid;
            encodedImage.SetTemporalIndex(
                temporalScalabilityEnabled
                    ? std::optional<int>(static_cast<int>(pendingLayer.delivery.Frame().temporalIndex.value()))
                    : std::nullopt);

            webrtc::CodecSpecificInfo codecInfo;
            codecInfo.codecType = webrtc::kVideoCodecH264;
            codecInfo.codecSpecific.H264.packetization_mode =
                webrtc::H264PacketizationMode::NonInterleaved;
            codecInfo.codecSpecific.H264.temporal_idx = temporalScalabilityEnabled
                ? pendingLayer.delivery.Frame().temporalIndex.value()
                : webrtc::kNoTemporalIdx;
            codecInfo.codecSpecific.H264.base_layer_sync = false;
            codecInfo.codecSpecific.H264.idr_frame =
                (encodedImage._frameType == webrtc::VideoFrameType::kVideoFrameKey);
            codecInfo.scalability_mode = temporalScalabilityEnabled
                ? pendingLayer.scalabilityMode
                : std::nullopt;
            if (temporalScalabilityEnabled) {
                temporalDependencyTrackers_[pendingLayer.encodingIndex].SetScalabilityMode(
                    pendingLayer.scalabilityMode);
                std::string temporalDependencyError;
                if (!temporalDependencyTrackers_[pendingLayer.encodingIndex].PopulateCodecSpecificInfo(
                        encodedImage._frameType == webrtc::VideoFrameType::kVideoFrameKey,
                        pendingLayer.delivery.Frame().temporalIndex,
                        codecInfo,
                        &temporalDependencyError) &&
                    !temporalDependencyError.empty()) {
                    const uint64_t dependencyErrorCount =
                        directPushTemporalDependencyErrors_.fetch_add(1) + 1;
                    const uint64_t strippedCount =
                        directPushTemporalMetadataStripped_.fetch_add(1) + 1;
                    codecInfo.scalability_mode = std::nullopt;
                    encodedImage.SetTemporalIndex(std::nullopt);
                    codecInfo.codecSpecific.H264.temporal_idx = webrtc::kNoTemporalIdx;
                    const std::string message =
                        "[DirectPush] Temporal dependency metadata unavailable: simulcast=" +
                        std::to_string(pendingLayer.encodingIndex) +
                        " branchIndex=" + std::to_string(pendingLayer.branchIndex) +
                        " rid=" + pendingLayer.rid +
                        " scalabilityMode=" + DescribeDirectPushScalabilityMode(pendingLayer.scalabilityMode) +
                        " temporalIndex=" +
                        std::to_string(static_cast<int>(pendingLayer.delivery.Frame().temporalIndex.value())) +
                        " expectedTemporalIds=" +
                        temporalDependencyTrackers_[pendingLayer.encodingIndex].DescribeExpectedTemporalIds() +
                        " keyframe=" + std::to_string(pendingLayer.delivery.Frame().isKeyFrame ? 1 : 0) +
                        " timestampUs=" + std::to_string(pendingLayer.delivery.Frame().timestampUs) +
                        " dims=" + std::to_string(pendingLayer.delivery.Frame().width) + "x" +
                        std::to_string(pendingLayer.delivery.Frame().height) +
                        " err=" + temporalDependencyError +
                        " dependencyErrors=" +
                        std::to_string(dependencyErrorCount) +
                        " stripped=" +
                        std::to_string(strippedCount);
#ifdef _WIN32
                    StripDirectPushTemporalMetadata(encodedImage, codecInfo);
                    temporalDependencyTrackers_[pendingLayer.encodingIndex].Reset();
                    if (dependencyErrorCount <= 3 || dependencyErrorCount % 60 == 0) {
                        ForceMfIdr();
                    }
#endif
                    if (dependencyErrorCount <= 5 || dependencyErrorCount % 60 == 0) {
#ifdef _WIN32
                        Log("warn", "Recoverable VIDEO_TEMPORAL_METADATA_FAILED: " + message);
#else
                        EmitError(
                            "VIDEO_TEMPORAL_METADATA_FAILED",
                            message);
#endif
                    }
                }
            } else {
                temporalDependencyTrackers_[pendingLayer.encodingIndex].SetScalabilityMode(std::nullopt);
            }

            const auto callbackToken = senderStallDiagnostics_.BeginStage(
                SenderStallStage::OnEncodedImage,
                static_cast<int32_t>(pendingLayer.encodingIndex),
                pendingLayer.delivery.Frame().timestampUs,
                layerRecord.bytes,
                pendingLayer.delivery.Frame().isKeyFrame);
            layerRecord.callbackStartedWallUs = callbackToken.startedWallUs;
            const uint64_t callbackBytes = static_cast<uint64_t>(encodedImage.size());
            if (pendingLayer.encodingIndex < RidDeliveryEvidenceLedger::Capacity) {
                lastRtpTimestampByEncoding_[pendingLayer.encodingIndex].store(
                    static_cast<int64_t>(encodedImage.RtpTimestamp()),
                    std::memory_order_relaxed);
            }
            auto deliveryToken = pendingLayer.delivery.BeginCallback(
                callbackBytes,
                parameterSetBytesAdded);
            RidDeliveryCallbackScope deliveryScope(deliveryToken);
            auto result = [&] {
                try {
                    return callback->OnEncodedImage(encodedImage, &codecInfo);
                } catch (...) {
                    auto failure = std::current_exception();
                    try {
                        ridDeliveryEvidence_.EndCallback(std::move(deliveryToken), false);
                    } catch (...) {
                        frameSettlementFailure_.Retain(-1, std::current_exception());
                    }
                    std::rethrow_exception(failure);
                }
            }();
            ridDeliveryEvidence_.EndCallback(
                std::move(deliveryToken),
                result.error == webrtc::EncodedImageCallback::Result::OK);
            layerRecord.callback = senderStallDiagnostics_.EndStage(callbackToken);
            layerRecord.callbackEndedWallUs = callbackToken.startedWallUs + layerRecord.callback.wallUs;
            layerRecord.callbackResult = static_cast<int32_t>(result.error);
            if (stallIteration.layerCount < stallIteration.layers.size()) {
                stallIteration.layers[stallIteration.layerCount++] = layerRecord;
            }
            if (result.error == webrtc::EncodedImageCallback::Result::OK) {
                if (pendingLayer.isPrimary) {
                    primaryDelivered = true;
                }
            } else {
                directPushErrors_++;
                if (directPushErrors_.load() % 100 == 1) {
                    Log("warn", "[DirectPush] OnEncodedImage failed, error=" +
                        std::to_string(result.error) +
                        " simulcast=" + std::to_string(pendingLayer.encodingIndex) +
                        " total_errors=" + std::to_string(directPushErrors_.load()));
                }
            }
        }

        if (primaryDelivered) {
            directPushFramesSent_++;
            framesSent_++;
            keyframeRequestHeartbeatWidth = frame.width;
            keyframeRequestHeartbeatHeight = frame.height;
        }

        directPushLastRtpTimestamp_.store(deliveryRtpTimestamp);
        completeStallIteration();
        } catch (...) {
            const auto failure = std::current_exception();
            const auto settlePreparation = [&](DequeuedFrame& delivery) noexcept {
                RunOwnedBoundary(frameSettlementFailure_, "direct-push-preparation-settlement", [&] {
                    if (delivery.HasPreparationOwnership())
                        delivery.RecordDirectPushDisposition(DirectPushDisposition::PrepareFailed);
                }, OwnedBoundaryCompletion{});
            };
            if (frameOpt) settlePreparation(*frameOpt);
            if (branchFrame) settlePreparation(*branchFrame);
            for (auto& layer : pendingLayers) settlePreparation(layer.delivery);
            std::rethrow_exception(failure);
        }
    }

    Log("info", "[DirectPush] Thread exiting, sent " +
        std::to_string(directPushFramesSent_.load()) + " frames, " +
        std::to_string(directPushErrors_.load()) + " errors");
}

void VideoDeliveryPipelineOwner::MaybeCompleteVideoStartupBootstrap() {
    if (closing_() || videoStartupBootstrapComplete_.load()) {
        return;
    }

    const int64_t firstReadyUs = videoChannelFirstReadyAtUs_.load();
    if (firstReadyUs <= 0) {
        return;
    }

    const int64_t nowUs = GetSteadyTimeUs();
    const int64_t warmupMs = (nowUs - firstReadyUs) / 1000;
    const double targetFps = webrtcTargetFramerateFps_.load();
    const int64_t targetBitrateBps = webrtcTargetBitrateBps_.load();
    const uint64_t rateUpdateCount = videoRateUpdateCount_.load();
    const uint64_t rateUpdateBaseline = videoRateUpdateCountAtChannelReady_.load();
    const uint64_t postReadyRateUpdates = rateUpdateCount > rateUpdateBaseline
        ? (rateUpdateCount - rateUpdateBaseline)
        : 0;
    const bool minDelayElapsed = warmupMs >= kVideoStartupBootstrapMinDelayMs;
    const bool targetReady = targetFps >= kVideoStartupBootstrapMinTargetFps;
    const bool postReadyRateReady =
        postReadyRateUpdates >= kVideoStartupBootstrapMinPostReadyRateUpdates;
    const bool maxDelayElapsed = warmupMs >= kVideoStartupBootstrapMaxDelayMs;

    if ((!minDelayElapsed || !targetReady || !postReadyRateReady) && !maxDelayElapsed) {
        if (signalingThread_() && !videoStartupBootstrapCheckScheduled_.exchange(true)) {
            signalingThread_()->PostDelayedTask(
                [this]() noexcept {
                    RetainedOwnerFailure bootstrapFailure;
                    RunOwnedBoundary(frameSettlementFailure_, "video-bootstrap-entry", [&] {
                        videoStartupBootstrapCheckScheduled_.store(false);
                        if (!RunOwnedBoundary(bootstrapFailure, "video-bootstrap-task", [&] {
                            if (frameFailure_.Code() == 0) MaybeCompleteVideoStartupBootstrap();
                        }, OwnedBoundaryCompletion{})) SettleActivationFailure(bootstrapFailure.Cause());
                    }, OwnedBoundaryCompletion{});
                },
                webrtc::TimeDelta::Millis(kVideoStartupBootstrapPollMs)
            );
        }
        return;
    }

    if (!videoStartupBootstrapComplete_.exchange(true)) {
        const int targetFpsRounded = targetFps > 0.0
            ? static_cast<int>(targetFps + 0.5)
            : 0;
        videoStartupBootstrapCompletedAtUs_.store(nowUs);
        videoStartupBootstrapTargetFps_.store(targetFpsRounded);
        videoStartupBootstrapTargetBitrateBps_.store(targetBitrateBps);
        videoTimingResetPending_.store(true);
        Log("info", std::string("[TimingDiag] Video startup bootstrap complete after ") +
            std::to_string(warmupMs) + "ms (targetFps=" +
            std::to_string(targetFpsRounded) +
            ", targetBitrate=" + std::to_string(targetBitrateBps) +
            ", postReadyRateUpdates=" + std::to_string(postReadyRateUpdates) +
            (maxDelayElapsed && (!minDelayElapsed || !targetReady || !postReadyRateReady)
                ? ", timeout)"
                : ", ready)"));
        ScheduleQueuedFrameDelivery();
    }
}

void VideoDeliveryPipelineOwner::EnterLatestFrameRecoveryMode(const char* reason) {
    const int64_t nowUs = GetSteadyTimeUs();
    int64_t currentUntilUs = videoLatestFrameRecoveryUntilUs_.load();
    const int64_t desiredUntilUs = nowUs + (kVideoLatestFrameRecoveryMs * 1000);
    const bool wasActive = currentUntilUs > nowUs;
    while (desiredUntilUs > currentUntilUs &&
           !videoLatestFrameRecoveryUntilUs_.compare_exchange_weak(currentUntilUs, desiredUntilUs)) {
    }

    if (desiredUntilUs > currentUntilUs && !wasActive) {
        videoLatestFrameRecoveryEntries_++;
        videoTimingResetPending_.store(true);
        Log("warn", std::string("[TimingDiag] Entering latest-frame recovery mode for ") +
            std::to_string(kVideoLatestFrameRecoveryMs) + "ms (" + reason + ")");
        ArmRecoveryFrameTrace(reason);
    }
}

void VideoDeliveryPipelineOwner::LogVideoPressureSnapshot(
    const char* reason,
    const EncodedFrame* frame,
    int64_t queueLatencyUs,
    int64_t previousDequeuedTimestampUs,
    int64_t snapshotFakeFrameTimestampUs)
{
    const auto queueStats = frameQueue_.GetStats();
    const auto triggerSnapshot = pendingVideoTriggerTracker_.GetSnapshot();
    const int64_t nowUs = GetSteadyTimeUs();
    const uint64_t triggerPostSamples = videoTriggerPostToDeliverSamples_.load();
    const uint64_t triggerDequeueSamples = videoTriggerDeliverToDequeueSamples_.load();
    const uint64_t frameBytes = frame
        ? static_cast<uint64_t>(frame->Size()) + static_cast<uint64_t>(frame->spsPps.size())
        : 0;
    const int64_t frameAgeMs = frame
        ? (queueLatencyUs >= 0
            ? (queueLatencyUs / 1000)
            : std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::steady_clock::now() - frame->enqueueTime).count())
        : -1;
    const int64_t recoveryRemainingMs =
        videoLatestFrameRecoveryUntilUs_.load() > nowUs
            ? (videoLatestFrameRecoveryUntilUs_.load() - nowUs) / 1000
            : 0;
    PassthroughEncoder::DebugStatsSnapshot encoderSnapshot;
    WithEncoderFactory([&](PassthroughEncoderFactory& factory) {
        encoderSnapshot = factory.GetDebugStatsSnapshot();
        return true;
    });
    json secondaryQueues = json::array();
    for (const auto& branchState : secondaryVideoBranches_) {
        if (!branchState || !branchState->queue) {
            continue;
        }
        const auto branchQueue = branchState->queue->GetStats();
        secondaryQueues.push_back({
            {"branchIndex", branchState->branchIndex},
            {"encodingIndex", branchState->encodingIndex},
            {"size", branchQueue.currentSize},
            {"currentBytes", branchQueue.currentBytes},
            {"oldestAgeMs", branchQueue.oldestFrameAgeMs},
            {"oldestFrameBytes", branchQueue.oldestFrameBytes},
            {"droppedFrames", branchQueue.totalDropped},
            {"droppedBytes", branchQueue.totalDroppedBytes}
        });
    }

    json snapshot = {
        {"reason", reason ? reason : "unknown"},
        {"queue", {
            {"size", queueStats.currentSize},
            {"maxSize", queueStats.maxSize},
            {"currentBytes", queueStats.currentBytes},
            {"peakBytes", queueStats.peakBytes},
            {"droppedFrames", queueStats.totalDropped},
            {"droppedBytes", queueStats.totalDroppedBytes},
            {"pushedBytes", queueStats.totalPushedBytes},
            {"poppedBytes", queueStats.totalPoppedBytes},
            {"keyframesPreserved", queueStats.keyframesPreserved},
            {"oldestAgeMs", queueStats.oldestFrameAgeMs},
            {"oldestFrameBytes", queueStats.oldestFrameBytes}
        }},
        {"secondaryQueues", std::move(secondaryQueues)},
        {"stream", {
            {"producing", producing_.load()},
            {"paused", paused_()},
            {"transportCompleted", transportCompleted_()},
            {"channelReady", videoChannelReady_.load()},
            {"timingResetPending", videoTimingResetPending_.load()},
            {"seenFirstKeyframe", seenFirstKeyframe_.load()},
            {"idrRequested", idrRequested_.load()},
            {"framesReceived", framesReceived_.load()},
            {"framesSent", framesSent_.load()},
            {"keyframesReceived", keyframesReceived_.load()},
            {"keyframeRequests", keyframeRequests_.load()},
            {"droppedDeltaFrames", droppedDeltaFrames_.load()},
            {"droppedBeforeTransport", droppedBeforeTransport_.load()},
            {"currentWidth", currentWidth_.load()},
            {"currentHeight", currentHeight_.load()}
        }},
        {"trigger", {
            {"inFlight", triggerSnapshot.inFlight},
            {"outstanding", triggerSnapshot.outstanding},
            {"generation", triggerSnapshot.generation},
            {"posts", videoTriggerPosts_.load()},
            {"deliveries", videoTriggerDeliveries_.load()},
            {"timeouts", videoTriggerTimeouts_.load()},
            {"timeoutsBeforeDeliver", videoTriggerTimeoutBeforeDeliver_.load()},
            {"timeoutsAfterDeliver", videoTriggerTimeoutAfterDeliver_.load()},
            {"softRetries", videoTriggerSoftRetries_.load()},
            {"staleDequeues", videoTriggerStaleDequeues_.load()},
            {"fallbackDequeues", videoTriggerFallbackDequeues_.load()},
            {"lastAbandonedFakeTs", lastAbandonedFakeFrameTimestampUs_.load()},
            {"postToDeliverAvgMs", triggerPostSamples > 0
                ? videoTriggerPostToDeliverTotalUs_.load() / triggerPostSamples / 1000
                : 0},
            {"postToDeliverMaxMs", videoTriggerPostToDeliverMaxUs_.load() / 1000},
            {"deliverToDequeueAvgMs", triggerDequeueSamples > 0
                ? videoTriggerDeliverToDequeueTotalUs_.load() / triggerDequeueSamples / 1000
                : 0},
            {"deliverToDequeueMaxMs", videoTriggerDeliverToDequeueMaxUs_.load() / 1000}
        }},
        {"encoder", {
            {"deliverToEncodeMaxMs", encoderSnapshot.maxDeliverToEncodeDelayUs / 1000},
            {"deliverToEncodeSlowCount", encoderSnapshot.deliverToEncodeSlowCount},
            {"postEncodeCallbackMaxMs", encoderSnapshot.maxOnEncodedImageDurationUs / 1000},
            {"postEncodeCallbackSlowCount", encoderSnapshot.onEncodedImageSlowCount},
            {"lastDequeuedKeyframeBytes", lastDequeuedKeyframeBytes_.load()}
        }},
        {"recovery", {
            {"active", recoveryRemainingMs > 0},
            {"remainingMs", recoveryRemainingMs},
            {"entries", videoLatestFrameRecoveryEntries_.load()},
            {"startupBootstrapComplete", videoStartupBootstrapComplete_.load()},
            {"startupRateUpdateCount", videoRateUpdateCount_.load()},
            {"startupRateUpdateCountAtChannelReady", videoRateUpdateCountAtChannelReady_.load()},
            {"startupFramesReplaced", videoStartupFramesReplaced_.load()}
        }},
        {"timing", {
            {"maxQueueLatencyMs", maxQueueLatencyUs_.load() / 1000},
            {"avgTimestampDriftMs", timestampDriftSamples_.load() > 0
                ? totalTimestampDriftUs_.load() / timestampDriftSamples_.load() / 1000
                : 0},
            {"queueEmptyCount", queueEmptyCount_.load()},
            {"lastQueuedFrameTimestampUs", lastQueuedFrameTimestampUs_.load()},
            {"lastDequeuedFrameTimestampUs", lastDequeuedFrameTimestampUs_.load()},
            {"lastWebRtcInputTimestampUs", lastWebRtcInputTimestampUs_.load()},
            {"targetFramerateFps", webrtcTargetFramerateFps_.load()},
            {"targetBitrateBps", webrtcTargetBitrateBps_.load()},
            {"maxIntervalDriftMs", deqMaxIntervalDriftUs_ / 1000},
            {"inFlightFakeFrameTimestampUs",
                snapshotFakeFrameTimestampUs != 0
                    ? snapshotFakeFrameTimestampUs
                    : triggerSnapshot.currentInFlightFakeFrameTimestampUs},
            {"consecutiveTimeouts", consecutiveTimeouts_.load()},
            {"lastDequeuedKeyframeBytes", lastDequeuedKeyframeBytes_.load()}
        }}
    };

    if (frame) {
        snapshot["frame"] = {
            {"timestampUs", frame->timestampUs},
            {"timestampDeltaUs", previousDequeuedTimestampUs > 0
                ? (frame->timestampUs - previousDequeuedTimestampUs)
                : 0},
            {"isKeyFrame", frame->isKeyFrame},
            {"bytes", frameBytes},
            {"queueAgeMs", frameAgeMs},
            {"width", frame->width},
            {"height", frame->height}
        };
    }

    snapshot["senderStallDiagnostics"] = senderStallDiagnostics_.Snapshot();
    snapshot["frameEncryptorDiagnostics"] = videoFrameEncryptor_
        ? videoFrameEncryptor_->GetDebugStatsSnapshot()
        : json(nullptr);
    snapshot["inputTimingDiagnostics"] = BuildInputTimingDiagnostics();
    {
        std::lock_guard<std::mutex> lock(pressureSnapshotMutex_);
        lastSenderPressureSnapshot_ = snapshot;
    }

    Log("warn", std::string("[TimingDiag] Pressure snapshot: ") + snapshot.dump());
}

void VideoDeliveryPipelineOwner::ArmRecoveryFrameTrace(const char* reason, uint32_t framesToTrace) {
    if (framesToTrace == 0) {
        return;
    }

    const uint64_t traceId = recoveryTraceSequence_.fetch_add(1) + 1;
    recoveryTraceFramesRemaining_.store(framesToTrace);
    Log("info", std::string("[TimingDiag] Recovery trace armed: id=") +
        std::to_string(traceId) +
        ", frames=" + std::to_string(framesToTrace) +
        ", reason=" + (reason ? reason : "unknown"));
}

void VideoDeliveryPipelineOwner::MaybeLogRecoveryDequeue(
    const EncodedFrame& frame,
    int64_t queueLatencyUs,
    int64_t previousDequeuedTimestampUs)
{
    uint32_t remaining = recoveryTraceFramesRemaining_.load();
    while (remaining > 0) {
        if (recoveryTraceFramesRemaining_.compare_exchange_weak(remaining, remaining - 1)) {
            const int64_t nowUs = GetSteadyTimeUs();
            const int64_t recoveryRemainingMs =
                videoLatestFrameRecoveryUntilUs_.load() > nowUs
                    ? (videoLatestFrameRecoveryUntilUs_.load() - nowUs) / 1000
                    : 0;
            const auto queueStats = frameQueue_.GetStats();
            const auto triggerSnapshot = pendingVideoTriggerTracker_.GetSnapshot();
            const uint64_t traceId = recoveryTraceSequence_.load();
            const uint64_t frameBytes = static_cast<uint64_t>(frame.Size()) +
                static_cast<uint64_t>(frame.spsPps.size());
            json snapshot = {
                {"traceId", traceId},
                {"remainingAfter", remaining - 1},
                {"frame", {
                    {"timestampUs", frame.timestampUs},
                    {"timestampDeltaUs", previousDequeuedTimestampUs > 0
                        ? (frame.timestampUs - previousDequeuedTimestampUs)
                        : 0},
                    {"isKeyFrame", frame.isKeyFrame},
                    {"bytes", frameBytes},
                    {"queueAgeMs", queueLatencyUs >= 0 ? (queueLatencyUs / 1000) : -1},
                    {"width", frame.width},
                    {"height", frame.height}
                }},
                {"queue", {
                    {"size", queueStats.currentSize},
                    {"currentBytes", queueStats.currentBytes},
                    {"oldestAgeMs", queueStats.oldestFrameAgeMs},
                    {"oldestFrameBytes", queueStats.oldestFrameBytes},
                    {"droppedFrames", queueStats.totalDropped}
                }},
                {"recovery", {
                    {"active", recoveryRemainingMs > 0},
                    {"remainingMs", recoveryRemainingMs},
                    {"entries", videoLatestFrameRecoveryEntries_.load()},
                    {"seenFirstKeyframe", seenFirstKeyframe_.load()}
                }},
                {"trigger", {
                    {"inFlight", triggerSnapshot.inFlight},
                    {"outstanding", triggerSnapshot.outstanding},
                    {"timeouts", videoTriggerTimeouts_.load()},
                    {"timeoutsAfterDeliver", videoTriggerTimeoutAfterDeliver_.load()},
                    {"deliverToDequeueMaxMs", videoTriggerDeliverToDequeueMaxUs_.load() / 1000}
                }}
            };
            Log("info", std::string("[TimingDiag] Recovery dequeue: ") + snapshot.dump());
            return;
        }
    }
}

void VideoDeliveryPipelineOwner::ScheduleQueuedFrameDelivery() {
    if (frameFailure_.Code() != 0 || closing_() || !producing_.load() || paused_() || !videoTrackSource_) {
        return;
    }

    // Direct-push owns the primary queue while active. Letting the legacy
    // fake-frame path post triggers at the same time creates competing
    // consumers, stale trigger timeouts, and artificial backlog.
    if (directPushEnabled_.load() || directPushRunning_.load()) {
        return;
    }

    if (frameQueue_.Empty()) {
        return;
    }

    while (frameFailure_.Code() == 0 && !closing_() && producing_.load() && !paused_()) {
        const size_t desiredOutstanding =
            std::min(frameQueue_.Size(), kMaxOutstandingVideoTriggers);
        if (desiredOutstanding == 0) {
            return;
        }

        uint64_t generation = 0;
        const int64_t postedAtUs = GetSteadyTimeUs();
        if (!pendingVideoTriggerTracker_.Reserve(desiredOutstanding, postedAtUs, generation)) {
            return;
        }

        videoTriggerPosts_++;
        videoTriggerPostedAtUs_.store(postedAtUs);

        // Deliver the trigger on the feed thread to avoid delaying the dequeue.
        DeliverPendingQueuedFrame(generation);

        if (signalingThread_()) {
            signalingThread_()->PostDelayedTask(
                [this, generation]() noexcept {
                    RunOwnedBoundary(frameSettlementFailure_, "video-timeout-entry", [&] {
                        RetainedOwnerFailure timeoutFailure;
                        if (!RunOwnedBoundary(timeoutFailure, "video-trigger-timeout", [&] {
                            HandleQueuedFrameTriggerTimeout(generation);
                        }, OwnedBoundaryCompletion{})) SettleActivationFailure(timeoutFailure.Cause());
                    }, OwnedBoundaryCompletion{});
                },
                webrtc::TimeDelta::Millis(kVideoTriggerTimeoutMs)
            );
        }

        if (frameQueue_.Empty()) {
            return;
        }
    }
}

void VideoDeliveryPipelineOwner::DeliverPendingQueuedFrame(uint64_t generation) {
    auto source = videoTrackSource_;
    if (frameFailure_.Code() != 0 || closing_() || !producing_.load() || paused_() || !source) {
        pendingVideoTriggerTracker_.Remove(generation);
        return;
    }

    if (directPushEnabled_.load() || directPushRunning_.load()) {
        pendingVideoTriggerTracker_.Remove(generation);
        return;
    }

    if (!pendingVideoTriggerTracker_.Has(generation)) {
        return;
    }

    auto frameMeta = frameQueue_.Peek();
    if (!frameMeta) {
        pendingVideoTriggerTracker_.Remove(generation);
        return;
    }

    if (videoTimingResetPending_.exchange(false)) {
        source->ResetTiming();
    }

    const int64_t nowUs = GetSteadyTimeUs();
    int64_t postedAtUs = 0;
    const int64_t fakeTs = source->DeliverFrame(
        frameMeta->width,
        frameMeta->height,
        frameMeta->timestampUs);

    if (!pendingVideoTriggerTracker_.MarkDelivered(
            generation,
            fakeTs,
            nowUs,
            postedAtUs)) {
        return;
    }

    if (postedAtUs > 0 && nowUs >= postedAtUs) {
        const int64_t delayUs = nowUs - postedAtUs;
        videoTriggerPostToDeliverTotalUs_.fetch_add(delayUs);
        videoTriggerPostToDeliverSamples_++;
        int64_t currentMaxUs = videoTriggerPostToDeliverMaxUs_.load();
        while (delayUs > currentMaxUs &&
               !videoTriggerPostToDeliverMaxUs_.compare_exchange_weak(currentMaxUs, delayUs)) {
        }
    }

    videoTriggerDeliveredAtUs_.store(nowUs);
    videoTriggerDeliveries_++;
    if (handoffTracker_) {
        auto queueStats = frameQueue_.GetStats();
        handoffTracker_->RecordDelivery(
            fakeTs,
            nowUs,
            queueStats.currentSize,
            queueStats.oldestFrameAgeMs);
    }
}

void VideoDeliveryPipelineOwner::HandleQueuedFrameTriggerTimeout(uint64_t generation) {
    if (frameFailure_.Code() != 0 || closing_()) {
        return;
    }

    auto triggerOpt = pendingVideoTriggerTracker_.Remove(generation);
    if (!triggerOpt) {
        return;
    }

    if (directPushEnabled_.load() || directPushRunning_.load()) {
        consecutiveTimeouts_.store(0);
        videoTimingResetPending_.store(true);
        return;
    }

    const PendingVideoTriggerTracker::Trigger trigger = *triggerOpt;
    if (frameQueue_.Empty()) {
        consecutiveTimeouts_.store(0);
        return;
    }

    const int64_t inFlightFakeTs = trigger.fakeFrameTimestampUs;
    const bool delivered = trigger.deliveredAtUs > 0;
    const auto queueStats = frameQueue_.GetStats();
    const bool backlogMeaningful =
        queueStats.currentSize >= kVideoTriggerMeaningfulTimeoutQueueSize ||
        queueStats.oldestFrameAgeMs >= kVideoTriggerMeaningfulTimeoutQueueAgeMs;

    if (delivered && !backlogMeaningful) {
        consecutiveTimeouts_.store(0);
        videoTimingResetPending_.store(true);
        ScheduleQueuedFrameDelivery();
        return;
    }

    videoTriggerTimeouts_++;
    const uint32_t consecutive = delivered
        ? (consecutiveTimeouts_.fetch_add(1) + 1)
        : consecutiveTimeouts_.load();

    if (delivered) {
        videoTriggerTimeoutAfterDeliver_++;
        LogVideoPressureSnapshot("trigger_timeout_after_deliver",
            nullptr, -1, 0, inFlightFakeTs);

        const bool backlogCritical =
            queueStats.currentSize >= kVideoTriggerHardRecoveryQueueSize ||
            queueStats.oldestFrameAgeMs >= kVideoTriggerHardRecoveryQueueAgeMs;

        if (consecutive < kVideoTriggerHardRecoveryThreshold || !backlogCritical) {
            lastAbandonedFakeFrameTimestampUs_.store(inFlightFakeTs);
            videoTriggerSoftRetries_++;
            Log("warn", std::string("[TimingDiag] Frame trigger timeout after deliver: abandoning fakeTs=") +
                std::to_string(inFlightFakeTs) + ", consecutive=" +
                std::to_string(consecutive) +
                " — retrying queued delivery without clearing the queue");
        } else {
            const size_t queuedFrames = queueStats.currentSize;
            const int64_t queueAgeMs = queueStats.oldestFrameAgeMs;

            EnterLatestFrameRecoveryMode("trigger timeout after deliver");
            if (queuedFrames > 0) {
                Log("warn", std::string("[TimingDiag] Trigger-timeout recovery: clearing ") +
                    std::to_string(queuedFrames) + " queued frame(s), queueAge=" +
                    std::to_string(queueAgeMs) + "ms, fakeTs=" +
                    std::to_string(inFlightFakeTs) + ", consecutive=" +
                    std::to_string(consecutive) + " — requesting fresh IDR");
                frameQueue_.Clear();
                pendingVideoTriggerTracker_.Clear();
                seenFirstKeyframe_.store(false);
                ForceMfIdr();
            }
        }
    } else {
        videoTriggerTimeoutBeforeDeliver_++;
        consecutiveTimeouts_.store(0);
    }

    videoTimingResetPending_.store(true);
    if (videoChannelReady_.load()) {
        Log("warn", std::string("[TimingDiag] Frame trigger timeout (consecutive=") +
            std::to_string(consecutive) + ") - rearming queued delivery");
    } else {
        Log("debug", "[TimingDiag] Startup trigger timeout - rearming queued delivery");
    }
    ScheduleQueuedFrameDelivery();
}

bool VideoDeliveryPipelineOwner::DequeueMfFrameAsEncodedLayers(
    std::vector<PassthroughEncoder::EncodedLayer>& outLayers,
    uint32_t rtpTimestamp,
    int64_t captureTimeMs,
    int64_t inputFrameTimestampUs)
{
    struct PendingSecondaryLayer {
        size_t encodingIndex{0};
        DequeuedFrame delivery;
        SecondaryVideoBranchState* branchState{nullptr};
    };
    std::optional<DequeuedFrame> frameOpt;
    std::optional<DequeuedFrame> branchFrame;
    std::vector<PendingSecondaryLayer> pendingSecondaryLayers;
    PassthroughEncoder::EncodedLayer primaryLayer;
    bool returned = false;
    RetainedOwnerFailure dequeueFailure;
    const bool completed = RunOwnedBoundary(dequeueFailure, "legacy-video-dequeue", [&] {
        returned = [&]() -> bool {
    outLayers.clear();
    outLayers.reserve(1 + secondaryVideoBranches_.size());
    pendingSecondaryLayers.reserve(secondaryVideoBranches_.size());
    if (frameFailure_.Code() != 0) return false;

    // Get current time for timing analysis
    auto now = std::chrono::steady_clock::now();
    auto nowMs = std::chrono::duration_cast<std::chrono::milliseconds>(
        now.time_since_epoch()).count();

    deqDequeueCount_++;
    consecutiveTimeouts_.store(0);

    const auto triggerMatch =
        pendingVideoTriggerTracker_.ConsumeForDequeue(inputFrameTimestampUs);
    if (directPushEnabled_.load() || directPushRunning_.load()) {
        if (triggerMatch.found) {
            videoTimingResetPending_.store(true);
        }
        return false;
    }
    if (!triggerMatch.found) {
        videoTriggerStaleDequeues_++;
    }

    {
        MediaKeyDiagnosticOperation dequeue("primary-dequeue-queued", mediaKeyDiagnosticEpoch_.load(), 0);
        frameOpt = frameQueue_.Pop(DeliveryPath::LegacyQueued);
        dequeue.Complete(frameOpt ? "dequeued" : "empty");
    }
    if (!frameOpt) {
        queueEmptyCount_++;
        if (++deqEmptyLogCounter_ % 30 == 1) {
            Log("debug", std::string("[TimingDiag] Queue empty on dequeue, count=") +
                std::to_string(queueEmptyCount_.load()) +
                ", queueSize=" + std::to_string(frameQueue_.Size()));
        }
        return false;
    }

    auto& dequeuedFrame = *frameOpt;
    auto& frame = dequeuedFrame.Frame();
    const size_t dequeuedPrimaryEncodingIndex = primaryEncodingIndex_.load();
    if (
        dequeuedFrame.Path() != DeliveryPath::LegacyQueued ||
        dequeuedFrame.EncodingIndex() != dequeuedPrimaryEncodingIndex
    ) {
        dequeuedFrame.RejectOwnership();
        throw std::logic_error("Legacy queued primary dequeue ownership is invalid");
    }
    const int64_t previousDequeuedTimestampUs = lastDequeuedFrameTimestampUs_.load();
    const int64_t nowUs = std::chrono::duration_cast<std::chrono::microseconds>(
        now.time_since_epoch()).count();
    const int64_t deliveredAtUs = triggerMatch.found ? triggerMatch.trigger.deliveredAtUs : 0;
    if (deliveredAtUs > 0 && nowUs >= deliveredAtUs) {
        const int64_t delayUs = nowUs - deliveredAtUs;
        videoTriggerDeliverToDequeueTotalUs_.fetch_add(delayUs);
        videoTriggerDeliverToDequeueSamples_++;
        int64_t currentMaxUs = videoTriggerDeliverToDequeueMaxUs_.load();
        while (delayUs > currentMaxUs &&
               !videoTriggerDeliverToDequeueMaxUs_.compare_exchange_weak(currentMaxUs, delayUs)) {
        }
    }
    const int64_t queueLatencyUs = std::chrono::duration_cast<std::chrono::microseconds>(
        now - frame.enqueueTime).count();
    int64_t maxQueueLatencyUs = maxQueueLatencyUs_.load();
    while (queueLatencyUs > maxQueueLatencyUs &&
           !maxQueueLatencyUs_.compare_exchange_weak(maxQueueLatencyUs, queueLatencyUs)) {
    }

    // Compare the interval between consecutive WebRTC input timestamps and the
    // actual dequeue wall-clock interval. This measures whether our fake-frame
    // timing is tracking real delivery cadence.
    int64_t intervalDriftUs = 0;
    if (deqLastWebRtcCaptureTimeMs_ > 0 && deqLastWallTimeUs_ > 0) {
        int64_t webrtcIntervalUs = (captureTimeMs - deqLastWebRtcCaptureTimeMs_) * 1000;
        int64_t wallIntervalUs = nowUs - deqLastWallTimeUs_;
        intervalDriftUs = webrtcIntervalUs - wallIntervalUs;

        deqTotalIntervalDriftUs_ += std::abs(intervalDriftUs);
        if (std::abs(intervalDriftUs) > std::abs(deqMaxIntervalDriftUs_)) {
            deqMaxIntervalDriftUs_ = intervalDriftUs;
        }
    }

    deqLastWebRtcCaptureTimeMs_ = captureTimeMs;
    deqLastWallTimeUs_ = nowUs;
    MaybeLogRecoveryDequeue(frame, queueLatencyUs, previousDequeuedTimestampUs);

    // Store for other diagnostics
    lastDequeuedFrameTimestampUs_.store(frame.timestampUs);
    lastWebRtcInputTimestampUs_.store(captureTimeMs * 1000);

    // Periodic timing diagnostics logging (every ~1 second)
    int64_t lastLogTime = lastStatsLogTimeMs_.load();
    if (nowMs - lastLogTime >= 1000) {
        if (lastStatsLogTimeMs_.compare_exchange_strong(lastLogTime, nowMs)) {
            auto queueStats = frameQueue_.GetStats();
            int64_t avgIntervalDriftUs = deqDequeueCount_ > 1
                ? deqTotalIntervalDriftUs_ / (deqDequeueCount_ - 1)
                : 0;

            Log("info", std::string("[TimingDiag] Stats: ") +
                "queueSize=" + std::to_string(queueStats.currentSize) +
                ", queueAge=" + std::to_string(queueStats.oldestFrameAgeMs) + "ms" +
                ", avgIntervalDrift=" + std::to_string(avgIntervalDriftUs / 1000) + "ms" +
                ", maxIntervalDrift=" + std::to_string(deqMaxIntervalDriftUs_ / 1000) + "ms" +
                ", lastDrift=" + std::to_string(intervalDriftUs / 1000) + "ms" +
                ", emptyCount=" + std::to_string(queueEmptyCount_.load()) +
                ", framesDropped=" + std::to_string(queueStats.totalDropped) +
                ", framesSent=" + std::to_string(framesSent_.load()));

            // Warn if significant issues detected
            if (queueStats.oldestFrameAgeMs > kHighQueueAgeWarnMs) {
                Log("warn", std::string("[TimingDiag] HIGH QUEUE AGE: ") +
                    std::to_string(queueStats.oldestFrameAgeMs) + "ms - frames backing up");
                bool expected = false;
                if (highQueueAgeActive_.compare_exchange_strong(expected, true)) {
                    LogVideoPressureSnapshot("high_queue_age");
                }
            } else if (queueStats.oldestFrameAgeMs >= 0 && queueStats.oldestFrameAgeMs <= kHighQueueAgeClearMs) {
                highQueueAgeActive_.store(false);
            }
            double targetFps = webrtcTargetFramerateFps_.load();
            if (!(targetFps > 1.0)) {
                targetFps = 75.0;
            }
            const int64_t expectedGapUs = static_cast<int64_t>(1000000.0 / targetFps);
            const int64_t driftWarnThresholdUs = std::max<int64_t>(expectedGapUs * 8, 100000);
            const bool driftProblem = std::abs(deqMaxIntervalDriftUs_) > driftWarnThresholdUs;
            if (driftProblem) {
                ++deqDriftWarningStreak_;
            } else {
                deqDriftWarningStreak_ = 0;
            }
            if (driftProblem &&
                (deqDriftWarningStreak_ >= 2 || queueStats.oldestFrameAgeMs > 0 || std::abs(deqMaxIntervalDriftUs_) > 250000)) {
                Log("warn", std::string("[TimingDiag] INTERVAL DRIFT: ") +
                    std::to_string(deqMaxIntervalDriftUs_ / 1000) + "ms - WebRTC/frame timing mismatch");
                bool expected = false;
                if (intervalDriftActive_.compare_exchange_strong(expected, true)) {
                    LogVideoPressureSnapshot("interval_drift", &frame, queueLatencyUs, previousDequeuedTimestampUs);
                }
            } else if (!driftProblem) {
                intervalDriftActive_.store(false);
            }
            if (queueStats.totalDropped > 0 && queueStats.totalDropped % 10 == 0) {
                Log("warn", std::string("[TimingDiag] FRAMES DROPPED: ") +
                    std::to_string(queueStats.totalDropped) + " frames dropped in queue");
            }

            // Reset per-interval stats
            deqDequeueCount_ = 0;
            deqTotalIntervalDriftUs_ = 0;
            deqMaxIntervalDriftUs_ = 0;
        }
    }

    const size_t primaryEncodingIndex = dequeuedFrame.EncodingIndex();
    primaryLayer.simulcastIndex = static_cast<int>(primaryEncodingIndex);
    primaryLayer.isPrimary = true;
    primaryLayer.temporalIndex = frame.temporalIndex.has_value()
        ? frame.temporalIndex.value()
        : webrtc::kNoTemporalIdx;
    primaryLayer.scalabilityMode = primaryScalabilityMode_;
    uint64_t primaryParameterSetBytesAdded = 0;
    if (!PrepareEncodedImageFromFrame(
            frame,
            mfAdapter_,
            primaryLayer.image,
            rtpTimestamp,
            captureTimeMs,
            &lastDequeuedKeyframeBytes_,
            &primaryParameterSetBytesAdded)) {
        dequeuedFrame.RecordLegacyQueuedDisposition(LegacyQueuedDisposition::PrepareFailed);
        return false;
    }
    primaryLayer.parameterSetBytesAdded = primaryParameterSetBytesAdded;
    primaryLayer.delivery = std::move(dequeuedFrame);
    outLayers.push_back(std::move(primaryLayer));

    if (multiEncodingActive_.load()) {

#ifdef _WIN32
        auto suppressWindowsFallbackBranch = [&](
            SecondaryVideoBranchState& branchState,
            const EncodedFrame& branchFrame,
            const std::string& reason) {
            const bool wasSuppressed = branchState.deliverySuppressed.exchange(true);
            const uint64_t suppressedCount = branchState.deliverySuppressedFrames.fetch_add(1) + 1;
            branchState.seenFirstKeyframe.store(false);
            branchState.directPushResyncPending.store(true);
            if (branchState.queue) {
                branchState.queue->Clear(false);
            }
            if (branchState.mfAdapter) {
                branchState.mfAdapter->ClearCache();
            }
            if (branchState.encodingIndex < temporalDependencyTrackers_.size()) {
                temporalDependencyTrackers_[branchState.encodingIndex].Reset();
            }
            if (!wasSuppressed || reason == "waiting-for-valid-keyframe-after-suppression") {
                ForceMfIdr();
            }
            if (!wasSuppressed || suppressedCount <= 5 || suppressedCount % 60 == 0) {
                Log(
                    "warn",
                    "[Simulcast] Suppressing invalid Windows fallback branch: reason=" + reason +
                        " branch=" + std::to_string(branchState.branchIndex) +
                        " encoding=" + std::to_string(branchState.encodingIndex) +
                        " primary=" + std::to_string(frame.width) + "x" +
                        std::to_string(frame.height) +
                        " secondary=" + std::to_string(branchFrame.width) + "x" +
                        std::to_string(branchFrame.height) +
                        " keyframe=" + std::to_string(branchFrame.isKeyFrame ? 1 : 0) +
                        " suppressed=" + std::to_string(suppressedCount));
            }
        };
        auto reenableWindowsFallbackBranch = [&](SecondaryVideoBranchState& branchState, const EncodedFrame& branchFrame) {
            if (!branchState.deliverySuppressed.exchange(false)) {
                return;
            }
            branchState.deliverySuppressedFrames.store(0);
            branchState.seenFirstKeyframe.store(true);
            branchState.directPushResyncPending.store(false);
            if (branchState.encodingIndex < temporalDependencyTrackers_.size()) {
                temporalDependencyTrackers_[branchState.encodingIndex].Reset();
            }
            Log(
                "info",
                "[Simulcast] Re-enabled Windows fallback branch after valid keyframe: branch=" +
                    std::to_string(branchState.branchIndex) +
                    " encoding=" + std::to_string(branchState.encodingIndex) +
                    " size=" + std::to_string(branchFrame.width) + "x" +
                    std::to_string(branchFrame.height));
        };
#endif

        for (auto& branchState : secondaryVideoBranches_) {
            if (!branchState || !branchState->queue || !branchState->mfAdapter) {
                continue;
            }

            // Unconditional ordered pop — same contract as the direct-push path:
            // RTP timestamps come from the delivery clock, so the branch head is
            // never gated on the primary's capture timestamp.
            {
                MediaKeyDiagnosticOperation dequeue("secondary-dequeue-queued", mediaKeyDiagnosticEpoch_.load(), branchState->branchIndex);
                branchFrame = branchState->queue->Pop(DeliveryPath::LegacyQueued);
                dequeue.Complete(branchFrame ? "dequeued" : "empty");
            }
            if (!branchFrame) {
                continue;
            }

            if (
                branchFrame->Path() != DeliveryPath::LegacyQueued ||
                branchFrame->EncodingIndex() != branchState->encodingIndex
            ) {
                branchFrame->RejectOwnership();
                throw std::logic_error("Legacy queued branch dequeue ownership is invalid");
            }

#ifdef _WIN32
            if (!IsWindowsSecondaryBranchFrameValidForPrimary(frame, branchFrame->Frame())) {
                branchFrame->RecordLegacyQueuedDisposition(
                    LegacyQueuedDisposition::MetadataInvalid);
                suppressWindowsFallbackBranch(
                    *branchState,
                    branchFrame->Frame(),
                    "secondary-not-smaller-than-primary");
                continue;
            }
            if (branchState->deliverySuppressed.load()) {
                if (!WindowsKeyframeCarriesParameterSets(branchFrame->Frame(), *branchState->mfAdapter)) {
                    branchFrame->RecordLegacyQueuedDisposition(
                        LegacyQueuedDisposition::WaitingForAnchorKeyframe);
                    suppressWindowsFallbackBranch(
                        *branchState,
                        branchFrame->Frame(),
                        "waiting-for-valid-keyframe-after-suppression");
                    continue;
                }
                reenableWindowsFallbackBranch(*branchState, branchFrame->Frame());
            }
#endif

            pendingSecondaryLayers.push_back(PendingSecondaryLayer{
                branchState->encodingIndex,
                std::move(*branchFrame),
                branchState.get()
            });
        }

        std::sort(
            pendingSecondaryLayers.begin(),
            pendingSecondaryLayers.end(),
            [](const PendingSecondaryLayer& lhs, const PendingSecondaryLayer& rhs) {
                return lhs.encodingIndex < rhs.encodingIndex;
            });

        for (auto& pendingLayer : pendingSecondaryLayers) {
            if (
                pendingLayer.delivery.Path() != DeliveryPath::LegacyQueued ||
                pendingLayer.delivery.EncodingIndex() != pendingLayer.encodingIndex
            ) {
                pendingLayer.delivery.RejectOwnership();
                throw std::logic_error("Legacy queued callback layer ownership is invalid");
            }
            PassthroughEncoder::EncodedLayer layer;
            layer.simulcastIndex = static_cast<int>(pendingLayer.encodingIndex);
            layer.isPrimary = false;
            layer.temporalIndex = pendingLayer.delivery.Frame().temporalIndex.has_value()
                ? pendingLayer.delivery.Frame().temporalIndex.value()
                : webrtc::kNoTemporalIdx;
            layer.scalabilityMode = pendingLayer.branchState->scalabilityMode;
            uint64_t parameterSetBytesAdded = 0;
            if (!PrepareEncodedImageFromFrame(
                    pendingLayer.delivery.Frame(),
                    *pendingLayer.branchState->mfAdapter,
                    layer.image,
                    rtpTimestamp,
                    captureTimeMs,
                    &pendingLayer.branchState->lastDequeuedKeyframeBytes,
                    &parameterSetBytesAdded)) {
                pendingLayer.delivery.RecordLegacyQueuedDisposition(
                    LegacyQueuedDisposition::PrepareFailed);
                continue;
            }
            layer.parameterSetBytesAdded = parameterSetBytesAdded;
            layer.delivery = std::move(pendingLayer.delivery);
            outLayers.push_back(std::move(layer));
        }
    }

    std::sort(
        outLayers.begin(),
        outLayers.end(),
        [](const PassthroughEncoder::EncodedLayer& lhs, const PassthroughEncoder::EncodedLayer& rhs) {
            return lhs.simulcastIndex < rhs.simulcastIndex;
        });

    framesSent_++;
    if (!frameQueue_.Empty()) {
        ScheduleQueuedFrameDelivery();
    }
    return !outLayers.empty();
        }();
    }, OwnedBoundaryCompletion{});
    if (!completed) {
        const auto settle = [&](DequeuedFrame& delivery) noexcept {
            RunOwnedBoundary(frameSettlementFailure_, "legacy-preparation-settlement", [&] {
                if (delivery.HasPreparationOwnership()) delivery.RecordLegacyQueuedDisposition(LegacyQueuedDisposition::PrepareFailed);
            }, OwnedBoundaryCompletion{});
        };
        if (frameOpt) settle(*frameOpt);
        if (branchFrame) settle(*branchFrame);
        if (primaryLayer.delivery) settle(*primaryLayer.delivery);
        for (auto& layer : pendingSecondaryLayers) settle(layer.delivery);
        for (auto& layer : outLayers) if (layer.delivery) settle(*layer.delivery);
        outLayers.clear();
        SettleActivationFailure(dequeueFailure.Cause());
        return false;
    }
    return returned;
}

bool VideoDeliveryPipelineOwner::ForceMfIdr() {
    if (frameFailure_.Code() != 0) return false;
    // Mark IDR as requested and notify JS layer to signal capture addon
    idrRequested_ = true;
    keyframeRequests_++;
    if (keyframeRequestCallback_) {
        keyframeRequestCallback_();
    }
    return true;
}

} // namespace nativesender

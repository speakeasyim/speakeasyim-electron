#ifdef _WIN32
#include "../../../captureExtensionBuild/debug_log.h"
#endif
#include "NativeSenderFacade.h"
#include "SenderJsonUtil.h"

#include <algorithm>
#include <chrono>
#include <limits>
#include <set>
#include <stdexcept>
#include <utility>

namespace nativesender {

namespace {
constexpr size_t kMaxRouterRtpCapabilitiesJsonBytes = 512 * 1024;
constexpr size_t kMaxTransportOptionsJsonBytes = 256 * 1024;
constexpr size_t kMaxAppDataJsonBytes = 16 * 1024;
constexpr size_t kMaxDtlsParametersJsonBytes = 64 * 1024;
constexpr size_t kMaxProduceRtpParametersJsonBytes = 256 * 1024;
constexpr size_t kMaxProduceAppDataJsonBytes = 16 * 1024;

void RequireRateControlTerminalState(const RateControlTerminalState& state)
{
    if (
        !state.writerFence.fenceClosed ||
        state.writerFence.inFlight != 0 ||
        state.writerFence.rejected != 0 ||
        state.setRatesCallbackCallCount != state.writerFence.admitted + state.writerFence.rejected ||
        state.writerFence.admitted != state.writerFence.drained ||
        state.writerFence.admitted != state.journal.recordCallCount ||
        state.setRatesDiagnosticsCallCount != state.journal.recordCallCount ||
        !state.journal.sealed ||
        state.journal.latestSequence != state.journal.sealedLatestSequence ||
        state.journal.latestSequence != state.journal.recordCallCount ||
        state.journal.postSealEventCount != 0
    ) {
        throw std::runtime_error(
            "Rate-control terminal conservation is invalid: " +
            json{
                {"fenceClosed", state.writerFence.fenceClosed},
                {"inFlight", state.writerFence.inFlight},
                {"rejected", state.writerFence.rejected},
                {"admitted", state.writerFence.admitted},
                {"drained", state.writerFence.drained},
                {"setRatesCallbackCallCount", state.setRatesCallbackCallCount},
                {"setRatesDiagnosticsCallCount", state.setRatesDiagnosticsCallCount},
                {"recordCallCount", state.journal.recordCallCount},
                {"sealed", state.journal.sealed},
                {"latestSequence", state.journal.latestSequence},
                {"sealedLatestSequence", state.journal.sealedLatestSequence},
                {"postSealEventCount", state.journal.postSealEventCount}
            }.dump()
        );
    }
}

void RequirePersistedRateControlTerminalState(
    const json& stats,
    const RateControlTerminalState& state)
{
    const auto& video = stats.at("video");
    const auto& fence = video.at("rateControlWriterFence");
    const auto& journal = video.at("rateControlJournal");
    const auto& recordDiagnostics = journal.at("recordDiagnostics");
    if (
        video.at("producerGeneration").get<uint64_t>() != state.producerGeneration ||
        journal.at("producerGeneration").get<uint64_t>() != state.producerGeneration ||
        fence.at("fenceClosed").get<bool>() != state.writerFence.fenceClosed ||
        fence.at("admitted").get<uint64_t>() != state.writerFence.admitted ||
        fence.at("drained").get<uint64_t>() != state.writerFence.drained ||
        fence.at("rejected").get<uint64_t>() != state.writerFence.rejected ||
        fence.at("inFlight").get<uint64_t>() != state.writerFence.inFlight ||
        fence.at("setRatesCallbackCallCount").get<uint64_t>() != state.setRatesCallbackCallCount ||
        fence.at("setRatesDiagnosticsCallCount").get<uint64_t>() != state.setRatesDiagnosticsCallCount ||
        journal.at("latestSequence").get<uint64_t>() != state.journal.latestSequence ||
        journal.at("sealedLatestSequence").get<uint64_t>() != state.journal.sealedLatestSequence ||
        journal.at("postSealEventCount").get<uint64_t>() != state.journal.postSealEventCount ||
        recordDiagnostics.at("callCount").get<uint64_t>() != state.journal.recordCallCount
    ) {
        throw std::runtime_error("Persisted rate-control terminal state changed");
    }
}
json BuildTerminalOutboundAuthority(const json& stats)
{
    const auto& video = stats.at("video");
    const auto& reports = video.at("producerStats");
    const auto& evidence = video.at("ridDeliveryEvidence");
    json reportShapes = json::array();
    if (reports.is_array()) {
        for (const auto& report : reports) {
            reportShapes.push_back({
                {"type", report.is_object() ? report.value("type", std::string{}) : std::string{}},
                {"kind", report.is_object() ? report.value("kind", std::string{}) : std::string{}},
                {"active", report.is_object() && report.value("active", false)},
                {"rid", report.is_object() ? report.value("rid", std::string{}) : std::string{}},
                {"ssrc", report.is_object() ? report.value("ssrc", uint32_t{0}) : uint32_t{0}},
                {"hasTimestamp", report.is_object() && report.contains("timestamp") && report.at("timestamp").is_number()},
                {"hasPacketsSent", report.is_object() && report.contains("packetsSent") && report.at("packetsSent").is_number_unsigned()},
                {"hasBytesSent", report.is_object() && report.contains("bytesSent") && report.at("bytesSent").is_number_unsigned()}
            });
        }
    }
    json authority = {
        {"valid", false},
        {"invalidPredicate", nullptr},
        {"producerStatsShape", {
            {"isArray", reports.is_array()},
            {"reportCount", reports.is_array() ? reports.size() : 0},
            {"reports", std::move(reportShapes)}
        }},
        {"rtcStatsCollectionSequence", video.value(
            json::json_pointer("/rtcStatsAuthority/producer/collectionSequence"),
            uint64_t{0})}
    };
    auto reject = [&](const char* predicate) {
        authority["invalidPredicate"] = predicate;
        return authority;
    };
    if (!reports.is_array()) return reject("producer-stats-not-array");
    json outboundReports = json::array();
    for (const auto& report : reports) {
        if (
            report.is_object() &&
            report.value("type", std::string{}) == "outbound-rtp" &&
            report.value("kind", std::string{}) == "video"
        ) outboundReports.push_back(report);
    }
    if (outboundReports.empty()) return reject("outbound-video-report-cardinality");
    if (!evidence.is_array() || evidence.empty() || evidence.size() > 3) {
        return reject("rid-delivery-cardinality");
    }
    if (outboundReports.size() != evidence.size()) return reject("outbound-video-report-cardinality");
    const bool singleEncoding = evidence.size() == 1;
    const uint64_t producerGeneration = video.value("producerGeneration", uint64_t{0});
    if (producerGeneration == 0) return reject("producer-generation");
    const auto& rtcAuthority = video.at("rtcStatsAuthority");
    if (
        rtcAuthority.value("producerGeneration", uint64_t{0}) != producerGeneration ||
        rtcAuthority.value(json::json_pointer("/producer/disposition"), std::string{}) != "fresh" ||
        rtcAuthority.value(json::json_pointer("/producer/ageUs"), int64_t{-1}) != 0 ||
        authority.value("rtcStatsCollectionSequence", uint64_t{0}) == 0
    ) return reject("rtc-stats-authority-freshness");
    const auto& deliverySnapshot = video.at("ridDeliverySnapshot");
    if (
        deliverySnapshot.value("producerGeneration", uint64_t{0}) != producerGeneration ||
        deliverySnapshot.value("state", std::string{}) != "terminal" ||
        deliverySnapshot.value(json::json_pointer("/deliveryFence/admissionOpen"), true) ||
        !deliverySnapshot.value(json::json_pointer("/deliveryFence/drainStarted"), false) ||
        !deliverySnapshot.value(json::json_pointer("/deliveryFence/drained"), false) ||
        !deliverySnapshot.value(json::json_pointer("/deliveryFence/directPushStopped"), false) ||
        !deliverySnapshot.value(json::json_pointer("/deliveryFence/produceThreadJoined"), false)
    ) return reject("delivery-fence");
    const auto& executor = video.at("directPush").at("executor");
    if (
        executor.value("running", true) ||
        executor.value("startCount", uint64_t{0}) != executor.value("completionCount", uint64_t{0})
    ) return reject("direct-push-executor");
    std::set<std::string> rids;
    std::set<uint32_t> ssrcs;
    for (const auto& report : outboundReports) {
        const bool canonicalRidShape = singleEncoding
            ? !report.contains("rid")
            : report.contains("rid") && report.at("rid").is_string() &&
                !report.at("rid").get<std::string>().empty();
        if (
            report.value("type", std::string{}) != "outbound-rtp" ||
            report.value("kind", std::string{}) != "video" ||
            report.value("active", false) != true ||
            !canonicalRidShape ||
            !report.contains("timestamp") ||
            !report.at("timestamp").is_number() ||
            !report.contains("packetsSent") ||
            !report.at("packetsSent").is_number_unsigned() ||
            !report.contains("bytesSent") ||
            !report.at("bytesSent").is_number_unsigned()
        ) {
            return reject("report-identity");
        }
        const auto rid = report.value("rid", std::string{});
        const auto ssrc = report.value("ssrc", uint32_t{0});
        if ((!singleEncoding && rid.empty()) || ssrc == 0) {
            return reject("rid-ssrc-identity");
        }
        if (!singleEncoding) rids.insert(rid);
        ssrcs.insert(ssrc);
    }
    std::set<std::string> expectedRids;
    for (size_t index = 0; index < evidence.size(); ++index) {
        expectedRids.insert(std::string{"r"} + std::to_string(index));
    }
    if ((!singleEncoding && rids != expectedRids) || ssrcs.size() != evidence.size()) {
        return reject("rid-ssrc-identity");
    }
    auto frameByteSum = [](const json& dispositions, const char* field) {
        uint64_t total = 0;
        for (const auto& value : dispositions.items()) total += value.value().value(field, uint64_t{0});
        return total;
    };
    auto isUnboundWithoutOutput = [](const json& entry, const json& report) {
        if (!entry.contains("ssrcBinding") || !entry.at("ssrcBinding").is_null() ||
            entry.value("outboundMappingValid", true) ||
            entry.value("outboundMappingDisposition", std::string{}) != "invalid" ||
            entry.value("outboundMappingInvalidReason", std::string{}) != "configured-ssrc-missing") return false;
        auto isExplicitZero = [](const json& value, const char* field) {
            const auto found = value.find(field);
            return found != value.end() && found->is_number_unsigned() && found->get<uint64_t>() == 0;
        };
        for (const auto* field : {"legacyQueuedCallbackStartedFrames", "directPushCallbackStartedFrames",
                "encryptionInputFrames", "encryptionOutputFrames"}) {
            if (!isExplicitZero(entry, field)) return false;
        }
        for (const auto* field : {"framesSent", "framesEncoded", "packetsSent", "bytesSent", "headerBytesSent",
                "retransmittedPacketsSent", "retransmittedBytesSent"}) {
            if (!isExplicitZero(report, field)) return false;
        }
        return true;
    };
    for (size_t index = 0; index < evidence.size(); ++index) {
        const auto expectedRid = std::string{"r"} + std::to_string(index);
        const auto& entry = evidence.at(index);
        const auto boundSsrc = entry.value(json::json_pointer("/ssrcBinding/ssrc"), uint32_t{0});
        if (
            entry.value("rid", std::string{}) != expectedRid ||
            entry.value("encodingIndex", std::numeric_limits<size_t>::max()) != index
        ) {
            return reject("rid-ssrc-identity");
        }
        const auto report = std::find_if(outboundReports.begin(), outboundReports.end(), [&](const json& candidate) {
            return singleEncoding
                ? !candidate.contains("rid")
                : candidate.value("rid", std::string{}) == expectedRid;
        });
        if (report == outboundReports.end()) return reject("rid-ssrc-identity");
        if (!isUnboundWithoutOutput(entry, *report) && (
            boundSsrc == 0 || report->value("ssrc", uint32_t{0}) != boundSsrc ||
            entry.value(json::json_pointer("/ssrcBinding/source"), std::string{}) != "callback-encryption-context" ||
            entry.value("outboundMappingValid", false) != true)) {
            return reject("rid-ssrc-identity");
        }
        const uint64_t feedRejectedFrames = frameByteSum(entry.at("feedRejected"), "frames");
        const uint64_t feedRejectedBytes = frameByteSum(entry.at("feedRejected"), "accessUnitPayloadBytes");
        const uint64_t legacyDispositionFrames = frameByteSum(entry.at("legacyQueuedDispositions"), "frames");
        const uint64_t legacyDispositionBytes = frameByteSum(entry.at("legacyQueuedDispositions"), "accessUnitPayloadBytes");
        const uint64_t directDispositionFrames = frameByteSum(entry.at("directPushDispositions"), "frames");
        const uint64_t directDispositionBytes = frameByteSum(entry.at("directPushDispositions"), "accessUnitPayloadBytes");
        const uint64_t callbackStartedFrames = entry.value("legacyQueuedCallbackStartedFrames", uint64_t{0}) +
            entry.value("directPushCallbackStartedFrames", uint64_t{0});
        const uint64_t callbackStartedBytes = entry.value("legacyQueuedCallbackStartedH264CallbackPayloadBytes", uint64_t{0}) +
            entry.value("directPushCallbackStartedH264CallbackPayloadBytes", uint64_t{0});
        if (
            entry.value("captureOfferedFrames", uint64_t{0}) !=
                entry.value("feedAcceptedFrames", uint64_t{0}) + feedRejectedFrames +
                    entry.value("feedDecisionInFlightFrames", uint64_t{0}) ||
            entry.value("captureOfferedAccessUnitPayloadBytes", uint64_t{0}) !=
                entry.value("feedAcceptedAccessUnitPayloadBytes", uint64_t{0}) + feedRejectedBytes +
                    entry.value("feedDecisionInFlightAccessUnitPayloadBytes", uint64_t{0}) ||
            entry.value("feedAcceptedFrames", uint64_t{0}) !=
                entry.value("legacyQueuedDequeuedFrames", uint64_t{0}) +
                    entry.value("directPushDequeuedFrames", uint64_t{0}) +
                    entry.value("queueDiscardedFrames", uint64_t{0}) +
                    entry.value("queuePendingFrames", uint64_t{0}) ||
            entry.value("feedAcceptedAccessUnitPayloadBytes", uint64_t{0}) !=
                entry.value("legacyQueuedDequeuedAccessUnitPayloadBytes", uint64_t{0}) +
                    entry.value("directPushDequeuedAccessUnitPayloadBytes", uint64_t{0}) +
                    entry.value("queueDiscardedAccessUnitPayloadBytes", uint64_t{0}) +
                    entry.value("queuePendingAccessUnitPayloadBytes", uint64_t{0}) ||
            entry.value("legacyQueuedDequeuedFrames", uint64_t{0}) !=
                entry.value("legacyQueuedCallbackStartedFrames", uint64_t{0}) + legacyDispositionFrames +
                    entry.value("legacyQueuedPrepareInFlightFrames", uint64_t{0}) ||
            entry.value("directPushDequeuedFrames", uint64_t{0}) !=
                entry.value("directPushCallbackStartedFrames", uint64_t{0}) + directDispositionFrames +
                    entry.value("directPushPrepareInFlightFrames", uint64_t{0}) ||
            entry.value("legacyQueuedDequeuedAccessUnitPayloadBytes", uint64_t{0}) +
                    entry.value("legacyQueuedParameterSetBytesAdded", uint64_t{0}) !=
                entry.value("legacyQueuedCallbackStartedH264CallbackPayloadBytes", uint64_t{0}) +
                    legacyDispositionBytes + entry.value("legacyQueuedPrepareInFlightAccessUnitPayloadBytes", uint64_t{0}) ||
            entry.value("directPushDequeuedAccessUnitPayloadBytes", uint64_t{0}) +
                    entry.value("directPushParameterSetBytesAdded", uint64_t{0}) !=
                entry.value("directPushCallbackStartedH264CallbackPayloadBytes", uint64_t{0}) +
                    directDispositionBytes + entry.value("directPushPrepareInFlightAccessUnitPayloadBytes", uint64_t{0}) ||
            callbackStartedFrames != entry.value("callbackOkFrames", uint64_t{0}) +
                    entry.value("callbackFailedFrames", uint64_t{0}) +
                    entry.value("callbackInFlightFrames", uint64_t{0}) ||
            callbackStartedBytes != entry.value("callbackOkH264CallbackPayloadBytes", uint64_t{0}) +
                    entry.value("callbackFailedH264CallbackPayloadBytes", uint64_t{0}) +
                    entry.value("callbackInFlightH264CallbackPayloadBytes", uint64_t{0}) ||
            callbackStartedFrames != entry.value("encryptionInputFrames", uint64_t{0}) +
                    entry.value("callbackAwaitingEncryptionFrames", uint64_t{0}) +
                    entry.value("callbackWithoutEncryptionFrames", uint64_t{0}) ||
            callbackStartedBytes + entry.value("callbackToEncryptionBytesAdded", uint64_t{0}) !=
                entry.value("encryptionInputH264CallbackPayloadBytes", uint64_t{0}) +
                    entry.value("callbackAwaitingEncryptionH264CallbackPayloadBytes", uint64_t{0}) +
                    entry.value("callbackWithoutEncryptionH264CallbackPayloadBytes", uint64_t{0}) +
                    entry.value("callbackToEncryptionBytesRemoved", uint64_t{0}) ||
            entry.value("encryptionInputFrames", uint64_t{0}) !=
                entry.value("encryptionOutputFrames", uint64_t{0}) +
                    entry.value("encryptionFailedFrames", uint64_t{0}) +
                    entry.value("encryptionInFlightFrames", uint64_t{0}) ||
            entry.value("encryptionInputH264CallbackPayloadBytes", uint64_t{0}) !=
                entry.value("encryptionOutputInputH264CallbackPayloadBytes", uint64_t{0}) +
                    entry.value("encryptionFailedH264CallbackPayloadBytes", uint64_t{0}) +
                    entry.value("encryptionInFlightH264CallbackPayloadBytes", uint64_t{0})
        ) return reject("active-conservation");
        if (
            entry.value("feedDecisionInFlightFrames", uint64_t{0}) != 0 ||
            entry.value("queuePendingFrames", uint64_t{0}) != 0 ||
            entry.value("legacyQueuedPrepareInFlightFrames", uint64_t{0}) != 0 ||
            entry.value("directPushPrepareInFlightFrames", uint64_t{0}) != 0 ||
            entry.value("callbackInFlightFrames", uint64_t{0}) != 0 ||
            entry.value("callbackAwaitingEncryptionFrames", uint64_t{0}) != 0 ||
            entry.value("callbackWithoutEncryptionFrames", uint64_t{0}) != 0 ||
            entry.value("callbackFailedFrames", uint64_t{0}) != 0 ||
            entry.value("encryptionFailedFrames", uint64_t{0}) != 0 ||
            entry.value("encryptionInFlightFrames", uint64_t{0}) != 0 ||
            entry.value("accountingInvalidCount", uint64_t{0}) != 0
        ) return reject("terminal-gauges");
        const uint64_t callbackOk = entry.value("callbackOkFrames", uint64_t{0});
        if (
            callbackOk != entry.value("encryptionInputFrames", uint64_t{0}) ||
            callbackOk != entry.value("encryptionOutputFrames", uint64_t{0}) ||
            callbackOk != entry.value("outboundRtpFrames", uint64_t{0})
        ) return reject("terminal-outbound-frame-equality");
    }
    authority["valid"] = true;
    return authority;
}

}

NativeSenderFacade::NativeSenderFacade()
    : runtime_(
        [this](const std::string& level, const std::string& message) { Log(level, message); },
        [this](const std::string& code, const std::string& message) { EmitError(code, message); }),
      audio_(
        [this](const std::string& level, const std::string& message) { Log(level, message); },
        [this](const std::string& code, const std::string& message) { EmitError(code, message); },
        [this](const std::string& name, int64_t timestampMs) {
            if (onAudioEvent_) {
                onAudioEvent_(name, timestampMs);
            }
        },
        [this](const std::string& producerId) {
            try {
                if (!video_.AuthorizeDeferredSender()) {
                    return false;
                }
                if (onAudioProducerReady_) {
                    onAudioProducerReady_(producerId);
                }
                return true;
            } catch (const NativeProductionRetired& retired) {
                if (!retired.IsOwnedBy(&video_)) throw;
                throw NativeProductionRetired(&audio_);
            }
        },
        [this]() { return closing_.load(); }),
      video_(
        [this](const std::string& level, const std::string& message) { Log(level, message); },
        [this](const std::string& code, const std::string& message) { EmitError(code, message); },
        [this]() { if (onKeyframeRequest_) onKeyframeRequest_(); },
        [this](int64_t timestampUs, uint32_t width, uint32_t height) {
            if (onKeyframeObserved_) onKeyframeObserved_(timestampUs, width, height);
        },
        [this]() { if (onVideoChannelReady_) onVideoChannelReady_(); },
        [this](const std::string& producerId) { if (onVideoProducerReady_) onVideoProducerReady_(producerId); },
        [this]() {
            try { return audio_.OpenReadyOutput(); }
            catch (const NativeProductionRetired& retired) {
                if (!retired.IsOwnedBy(&audio_)) throw;
                throw NativeProductionRetired(&video_);
            }
        },
        [this]() { return closing_.load(); },
        [this]() { return initialized_.load(); },
        [this]() { return paused_.load(); },
        [this]() { return transportCompleted_.load(); },
        [this]() { return runtime_.SignalingThread(); }),
      session_(
        TransportSessionLimits{
            kMaxRouterRtpCapabilitiesJsonBytes,
            kMaxTransportOptionsJsonBytes,
            kMaxDtlsParametersJsonBytes,
            kMaxProduceRtpParametersJsonBytes,
            kMaxProduceAppDataJsonBytes},
        [this](const std::string& level, const std::string& message) { Log(level, message); },
        [this](const std::string& code, const std::string& message) { EmitError(code, message); },
        [this](const std::string& dtlsParametersJson, const std::string& requestId) {
            if (onTransportConnect_) onTransportConnect_(dtlsParametersJson, requestId);
        },
        [this](const std::string& kind, const std::string& rtpParametersJson, const std::string& appDataJson, const std::string& requestId) {
            if (onProduce_) onProduce_(kind, rtpParametersJson, appDataJson, requestId);
        },
        [this](const json& rtpParameters) { return video_.CanonicalizeRtpParameters(rtpParameters); },
        [this]() { transportCompleted_.store(true); },
        [this](const std::string& kind, const std::string& producerId) {
            if (kind == "audio") audio_.SetProducerId(producerId);
            else video_.SetProducerId(producerId);
        },
        [this]() { return closing_.load(); })
{
}

SenderStatsCollection::Outcome SenderStatsCollection::GetOutcome() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return outcome_;
}

std::string SenderStatsCollection::StatsJson() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return statsJson_;
}

std::exception_ptr SenderStatsCollection::Failure() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return failure_;
}

SenderStatsCollectionOwner::Admission SenderStatsCollectionOwner::Admit(
    std::optional<RateControlCursorRequest> cursor)
{
    auto collection = std::make_shared<SenderStatsCollection>(cursor);
    std::lock_guard<std::mutex> lock(mutex_);
    if (fenced_) {
        std::lock_guard<std::mutex> collectionLock(collection->mutex_);
        collection->outcome_ = SenderStatsCollection::Outcome::Refused;
        return Admission{std::move(collection), nullptr, false};
    }
    if (active_) {
        active_->collections.push_back(collection);
        return Admission{std::move(collection), active_, false};
    }
    active_ = std::make_shared<Flight>();
    active_->sequence = ++flightSequence_;
    active_->collections.push_back(collection);
    return Admission{std::move(collection), active_, true};
}

void SenderStatsCollectionOwner::Run(const std::shared_ptr<Flight>& flight, const Builder& build) noexcept
{
    try {
        for (size_t index = 0;; ++index) {
            std::shared_ptr<SenderStatsCollection> collection;
            {
                std::lock_guard<std::mutex> lock(mutex_);
                if (fenced_ || index >= flight->collections.size()) {
                    ReleaseLocked(flight);
                    return;
                }
                collection = flight->collections[index];
            }
            std::string statsJson;
            std::exception_ptr failure;
            try {
                statsJson = build(
                    collection->Cursor(),
                    index == 0
                        ? RtcStatsCache::CollectionMode::FreshRequired
                        : RtcStatsCache::CollectionMode::AllowCached);
            } catch (...) {
                failure = std::current_exception();
            }
            std::lock_guard<std::mutex> collectionLock(collection->mutex_);
            collection->outcome_ = failure
                ? SenderStatsCollection::Outcome::Failed
                : SenderStatsCollection::Outcome::Collected;
            collection->statsJson_ = std::move(statsJson);
            collection->failure_ = failure;
        }
    } catch (...) {
        Abandon(flight, std::current_exception());
    }
}

void SenderStatsCollectionOwner::Abandon(const std::shared_ptr<Flight>& flight, std::exception_ptr failure) noexcept
{
    std::lock_guard<std::mutex> lock(mutex_);
    for (const auto& collection : flight->collections) {
        std::lock_guard<std::mutex> collectionLock(collection->mutex_);
        if (collection->outcome_ != SenderStatsCollection::Outcome::Pending) continue;
        collection->outcome_ = SenderStatsCollection::Outcome::Failed;
        collection->failure_ = failure;
    }
    if (active_ == flight) active_.reset();
    released_.notify_all();
}

void SenderStatsCollectionOwner::ReleaseLocked(const std::shared_ptr<Flight>& flight)
{
    for (const auto& collection : flight->collections) {
        std::lock_guard<std::mutex> collectionLock(collection->mutex_);
        if (collection->outcome_ == SenderStatsCollection::Outcome::Failed) continue;
        if (fenced_ || collection->outcome_ == SenderStatsCollection::Outcome::Pending) {
            collection->outcome_ = SenderStatsCollection::Outcome::Refused;
            collection->statsJson_.clear();
        }
    }
    if (active_ == flight) active_.reset();
    released_.notify_all();
}

void SenderStatsCollectionOwner::FenceAndJoin()
{
    std::unique_lock<std::mutex> lock(mutex_);
    fenced_ = true;
    released_.wait(lock, [&] { return !active_; });
}

void SenderStatsCollectionOwner::Reopen()
{
    std::lock_guard<std::mutex> lock(mutex_);
    fenced_ = false;
}

NativeSenderFacade::~NativeSenderFacade()
{
    Close();
}

bool NativeSenderFacade::Initialize() {
    std::unique_lock<std::mutex> lock(mutex_);

    if (initialized_) {
        Log("debug", "Already initialized");
        return true;
    }

    const auto initialize = [this]() -> bool {
        try {
            if (!runtime_.Initialize()) {
                return false;
            }

            if (!audio_.InitializeDeviceModule()) {
                return false;
            }
            runtime_.CompleteStage(WebRtcRuntimeOwner::InitStage::Adm);

            // Create PeerConnectionFactory with our custom encoder factory and ADM
            Log("debug", "Creating PeerConnectionFactory...");

            auto encoderFactory = video_.BuildEncoderFactory();
            auto* adoptionCandidate = encoderFactory.get();

            if (!runtime_.CreatePeerConnectionFactory(audio_.DeviceModule(), std::move(encoderFactory))) {
                return false;
            }
            video_.BindEncoderFactory(adoptionCandidate);

            // Create video track source
            video_.CreateTrackSource();
            runtime_.CompleteStage(WebRtcRuntimeOwner::InitStage::TrackSource);

            // Create video track using the factory
            if (!video_.CreateVideoTrack(runtime_.Factory())) {
                return false;
            }

            // Audio track will be created in ProduceAudio() when needed
            // The CustomAudioDeviceModule handles audio data flow via RecordedDataIsAvailable()
            runtime_.CompleteStage(WebRtcRuntimeOwner::InitStage::VideoTrack);

            initialized_ = true;
            Log("info", "Native sender initialized successfully (video track + ADM created)");
            return true;

        } catch (const std::exception& e) {
            EmitError("INIT_FAILED", std::string("Initialization failed: ") + e.what());
            return false;
        }
    };
    const bool succeeded = initialize();
    lock.unlock();
    if (!succeeded) Close();
    if (succeeded) statsCollection_.Reopen();
    return succeeded;
}

bool NativeSenderFacade::LoadDevice(const std::string& routerRtpCapabilitiesJson) {
    return video_.WithEncoderFactory([&](PassthroughEncoderFactory& factory) {
        return session_.LoadDevice(
            initialized_.load(),
            routerRtpCapabilitiesJson,
            runtime_.Factory(),
            runtime_.SignalingThread(),
            runtime_.PeerConnectionOptions(),
            &factory);
    });
}

bool NativeSenderFacade::CreateSendTransport(const std::string& transportOptionsJson) {
    return session_.CreateSendTransport(
        transportOptionsJson,
        runtime_.PeerConnectionOptions());
}

bool NativeSenderFacade::ResolveTransportConnect(const std::string& requestId) {
    return session_.ResolveTransportConnect(requestId);
}

void NativeSenderFacade::RejectTransportConnect(const std::string& error, const std::string& requestId) {
    session_.RejectTransportConnect(error, requestId);
}

void NativeSenderFacade::RefuseTransportConnect(const std::string& requestId) {
    session_.RefuseTransportConnect(requestId);
}

bool NativeSenderFacade::ResolveProduce(const std::string& kind, const std::string& producerId, const std::string& requestId) {
    return session_.ResolveProduce(kind, producerId, requestId);
}

void NativeSenderFacade::RejectProduce(const std::string& kind, const std::string& error, const std::string& requestId) {
    session_.RejectProduce(kind, error, requestId);
}

void NativeSenderFacade::RefuseProduce(const std::string& kind, const std::string& requestId) {
    session_.RefuseProduce(kind, requestId);
}


bool NativeSenderFacade::ProduceVideo(const std::string& appDataJson,
                                     const std::string& mediaEncryptionContextJson,
                                     int maxBitrateBps,
                                     int maxFramerate,
                                     int startBitrateKbps,
                                     int minBitrateBps,
                                     const std::vector<VideoEncodingConfig>& videoEncodings,
                                     const std::string& singleStreamScalabilityMode,
                                     bool deferUntilAudioReady)
{
    return video_.ProduceVideo(
        session_.Transport(), appDataJson, mediaEncryptionContextJson, maxBitrateBps,
        maxFramerate, startBitrateKbps, minBitrateBps, videoEncodings,
        singleStreamScalabilityMode, deferUntilAudioReady);
}

bool NativeSenderFacade::ProduceAudio(const std::string& appDataJson,
                                      const std::string& mediaEncryptionContextJson) {
    return audio_.ProduceAudio(
        runtime_.Factory(),
        session_.Transport(),
        appDataJson,
        mediaEncryptionContextJson);
}

bool NativeSenderFacade::InstallMediaEncryptionKey(const std::string& mediaEncryptionKeyJson)
{
    try {
        const auto key = ParseMediaEncryptionKeyJson(mediaEncryptionKeyJson);
        if (closing_.load()) return false;
        bool videoInstalled;
        {
            MediaKeyDiagnosticOperation videoInstall("facade-video-install", key.epoch);
            videoInstalled = video_.InstallMediaEncryptionKey(key);
            videoInstall.Complete(videoInstalled ? "accepted" : "refused");
        }
        if (!videoInstalled) {
            EmitError("MEDIA_E2EE_KEY_INSTALL_FAILED", "Native sender refused the room media key");
            return false;
        }
        bool audioInstalled;
        {
            MediaKeyDiagnosticOperation audioInstall("facade-audio-install", key.epoch);
            audioInstalled = audio_.InstallMediaEncryptionKey(key);
            audioInstall.Complete(audioInstalled ? "accepted" : "refused");
        }
        if (!audioInstalled) {
            EmitError("MEDIA_E2EE_KEY_INSTALL_FAILED", "Native sender refused the room media key");
        }
        return audioInstalled;
    } catch (const NativeProductionRetired& retired) {
        if (retired.IsOwnedBy(&audio_) || retired.IsOwnedBy(&video_)) Log("debug", retired.what());
        else EmitError("MEDIA_E2EE_KEY_INSTALL_FAILED", retired.what());
        return false;
    } catch (const std::exception& error) {
        EmitError("MEDIA_E2EE_KEY_INSTALL_FAILED", error.what());
        return false;
    }
}

void NativeSenderFacade::FeedAudioFrame(
    const int16_t* samples,
    size_t sampleCount,
    int64_t timestampUs,
    int channels,
    int sampleRate)
{
    audio_.FeedAudioFrame(
        samples,
        sampleCount,
        timestampUs,
        channels,
        sampleRate,
        paused_.load());
}

FeedEncodedFrameResult NativeSenderFacade::FeedEncodedFrame(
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
    return video_.FeedEncodedFrame(data, size, timestampUs, durationUs, bridgeQueueAgeMs, isKeyFrame, width, height, branchIndex, temporalIndex);
}

FeedEncodedFrameResult NativeSenderFacade::FeedEncodedFrameOwned(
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
    return video_.FeedEncodedFrameOwned(std::move(buffer), timestampUs, durationUs, bridgeQueueAgeMs, isKeyFrame, width, height, branchIndex, temporalIndex);
}

FeedEncodedFrameResult NativeSenderFacade::FeedEncodedFrameImpl(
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
    std::optional<uint8_t> temporalIndex)
{
    return video_.FeedEncodedFrameImpl(data, size, sinkBuffer, timestampUs, durationUs, bridgeQueueAgeMs, isKeyFrame, width, height, branchIndex, temporalIndex);
}

void NativeSenderFacade::RequestKeyframe() {
    video_.RequestKeyframe();
}

void NativeSenderFacade::HandleCaptureLifecycleState(const std::string& state, const std::string& reason) {
    video_.HandleCaptureLifecycleState(state, reason);
}

void NativeSenderFacade::Pause() {
    paused_ = true;
    if (!audio_.SetOutputPaused(true)) EmitError("MEDIA_E2EE_PAUSE_FAILED", "Native audio pause failed");
    Log("info", "Producer paused");
}

void NativeSenderFacade::Resume() {
    if (!audio_.SetOutputPaused(false)) {
        EmitError("MEDIA_E2EE_RESUME_FAILED", "Native audio resume failed");
        return;
    }
    paused_ = false;
    Log("info", "Producer resumed");
}

RateControlCursorRequest NativeSenderFacade::GetRateControlCursorSnapshot() const {
#ifdef _WIN32
    log_retirement_stage("journal-cursor", "enter", 0, reinterpret_cast<uint64_t>(this));
#endif
    const auto result = video_.RateControlCursorSnapshot();
#ifdef _WIN32
    log_retirement_stage("journal-cursor", "complete", 0, reinterpret_cast<uint64_t>(this));
#endif
    return result;
}

std::string NativeSenderFacade::GetStats(
    std::optional<RateControlCursorRequest> rateControlCursorRequest) const
{
    return BuildStats(rateControlCursorRequest, RtcStatsCache::CollectionMode::AllowCached);
}

std::string NativeSenderFacade::BuildStats(
    std::optional<RateControlCursorRequest> rateControlCursorRequest,
    RtcStatsCache::CollectionMode rtcStatsCollectionMode) const
{
    json stats = {
        {"timestamp", std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count()},
        {"initialized", initialized_.load()},
        {"producingVideo", video_.IsProducing()},
        {"paused", paused_.load()}
    };
    const auto appendStartedAt = std::chrono::steady_clock::now();
    video_.AppendDiagnostics(
        stats,
        session_.Transport(),
        rateControlCursorRequest,
        rtcStatsCollectionMode);
    runtime_.AppendDiagnostics(stats);
    audio_.AppendDiagnostics(stats);
    session_.AppendDiagnostics(stats);
    const double appendDiagnosticsDurationMs = std::chrono::duration<double, std::milli>(
        std::chrono::steady_clock::now() - appendStartedAt).count();
    std::optional<double> priorSerializationDurationMs;
    {
        std::lock_guard<std::mutex> lock(statsOverheadMutex_);
        priorSerializationDurationMs = priorStatsSerializationDurationMs_;
    }
    stats["nativeStatsOverhead"] = {
        {"appendDiagnosticsDurationMs", appendDiagnosticsDurationMs},
        {"priorJsonSerializationDurationMs", priorSerializationDurationMs.has_value()
            ? json(*priorSerializationDurationMs)
            : json(nullptr)},
        {"priorJsonSerializationSampleAvailable", priorSerializationDurationMs.has_value()}
    };
    const auto serializationStartedAt = std::chrono::steady_clock::now();
    std::string serialized = stats.dump();
    const double serializationDurationMs = std::chrono::duration<double, std::milli>(
        std::chrono::steady_clock::now() - serializationStartedAt).count();
    {
        std::lock_guard<std::mutex> lock(statsOverheadMutex_);
        priorStatsSerializationDurationMs_ = serializationDurationMs;
    }
    return serialized;
}

SenderStatsCollectionOwner::Admission NativeSenderFacade::AdmitStatsCollection(
    std::optional<RateControlCursorRequest> rateControlCursorRequest)
{
    return statsCollection_.Admit(rateControlCursorRequest);
}

void NativeSenderFacade::RunStatsCollectionFlight(
    const std::shared_ptr<SenderStatsCollectionOwner::Flight>& flight) noexcept
{
    statsCollection_.Run(flight, [this](
        const std::optional<RateControlCursorRequest>& rateControlCursorRequest,
        RtcStatsCache::CollectionMode mode) {
        return BuildStats(rateControlCursorRequest, mode);
    });
}

void NativeSenderFacade::AbandonStatsCollectionFlight(
    const std::shared_ptr<SenderStatsCollectionOwner::Flight>& flight,
    std::exception_ptr failure) noexcept
{
    statsCollection_.Abandon(flight, std::move(failure));
}

std::string NativeSenderFacade::FinalizeRateControlEvidence(
    std::optional<RateControlCursorRequest> rateControlCursorRequest)
{
    statsCollection_.FenceAndJoin();
    video_.FreezeRateControlCallbacksForEvidence();
    video_.CloseAndDrainRateControlWriters();
    const uint64_t producerGeneration = video_.ProducerGeneration();
    const RateControlCursorRequest request = rateControlCursorRequest.value_or(
        RateControlCursorRequest{producerGeneration, 0});
    video_.CloseDeliveryAdmission();
    video_.StopDirectPushThread();
    video_.JoinProduceThread();
    video_.DrainDelivery();
    video_.SealDeliveryEvidence();
    video_.InvalidateRtcStatsCacheForEvidence();
    json terminalStats = json::parse(BuildStats(request, RtcStatsCache::CollectionMode::FreshRequired));
    terminalStats["video"]["terminalOutboundAuthority"] = BuildTerminalOutboundAuthority(terminalStats);
    const bool terminalOutboundValid =
        terminalStats["video"]["terminalOutboundAuthority"].value("valid", false);
    video_.CloseProducer();
    video_.SealRateControlJournal();
    const json sealedStats = json::parse(GetStats(request));
    terminalStats["producingVideo"] = false;
    terminalStats["video"]["producingVideo"] = false;
    terminalStats["video"]["rateControlJournal"] = sealedStats["video"]["rateControlJournal"];
    terminalStats["video"]["rateControlWriterFence"] = sealedStats["video"]["rateControlWriterFence"];
    const auto persistedState = video_.RateControlTerminalSnapshot();
    RequireRateControlTerminalState(persistedState);
    RequirePersistedRateControlTerminalState(terminalStats, persistedState);
    const std::string serialized = terminalStats.dump();
    const json rechecked = json::parse(serialized);
    const auto liveState = video_.RateControlTerminalSnapshot();
    RequireRateControlTerminalState(liveState);
    RequirePersistedRateControlTerminalState(rechecked, liveState);
    const auto finalState = video_.RateControlTerminalSnapshot();
    RequireRateControlTerminalState(finalState);
    RequirePersistedRateControlTerminalState(rechecked, finalState);
    if (!terminalOutboundValid) {
        throw TerminalOutboundAuthorityError(serialized);
    }
    return serialized;
}

void NativeSenderFacade::Close()
{
    statsCollection_.FenceAndJoin();
    closing_ = true;
    session_.RejectPending();
    video_.CloseAndDrainFactoryDependency();
    video_.CloseAndDrainRateControlWriters();
    video_.CompleteDeliveryLifecycleForClose();
    audio_.JoinProduceThread();

    std::lock_guard<std::mutex> lock(mutex_);
    if (!runtime_.HasResources() && !audio_.HasResources() && !session_.HasResources() &&
        !video_.HasResources()) {
        video_.ResetSessionState();
        initialized_ = false;
        closing_ = false;
        return;
    }

    Log("info", "Closing native sender...");
    audio_.StopRecording();
    paused_ = false;
    transportCompleted_.store(false);
    video_.CloseProducer();
    audio_.CloseProducer();
    session_.CloseTransport();
    video_.ResetListener();
    audio_.ResetListener();
    session_.ResetListener();
    session_.ResetDevice();
    runtime_.ReleasePeerConnectionOptions();
    video_.ReleaseTrack();
    audio_.ReleaseTrack();
    video_.DetachEncoderFactory();
    runtime_.ReleaseFactory();
    audio_.TerminateDeviceModule();
    runtime_.Shutdown();
    video_.ResetSessionState();
    initialized_ = false;
    closing_ = false;
    video_.ResetStats();
    audio_.ResetSession();
    session_.ResetSession();
    Log("info", "Native sender closed successfully");
}


void NativeSenderFacade::Log(const std::string& level, const std::string& message) {
    if (onLog_) {
        onLog_(level, message);
    }
}

void NativeSenderFacade::EmitError(const std::string& code, const std::string& message) {
    Log("error", "[" + code + "] " + message);
    if (onError_) {
        onError_(code, message);
    }
}

} // namespace nativesender

#include "RtcStatsCache.h"
#include "SenderTimeUtil.h"

#include <Producer.hpp>
#include <Transport.hpp>

#include <algorithm>
#include <atomic>
#include <exception>
#include <stdexcept>

namespace nativesender {
namespace {


struct FreshCollection {
    nlohmann::json stats{nlohmann::json::array()};
    int64_t collectedAtUs{0};
};

void NotifyFreshCollectionStarted()
{
}

nlohmann::json ProducerStats(const mediasoupclient::Producer& producer)
{
    return producer.GetStats();
}

nlohmann::json TransportStats(const mediasoupclient::SendTransport& transport)
{
    return transport.GetStats();
}

template <typename Source, typename Collect>
FreshCollection CollectFresh(const Source* source, const char* stage, Collect&& collect)
{
    FreshCollection collection;
    if (!source) return collection;
    try {
        collection.stats = collect(*source);
    } catch (const std::exception& e) {
        collection.stats = {
            {"error", e.what()},
            {"stage", stage}
        };
    } catch (...) {
        collection.stats = {
            {"error", "unknown"},
            {"stage", stage}
        };
    }
    collection.collectedAtUs = GetSteadyTimeUs();
    return collection;
}

} // namespace


RtcStatsCache::Snapshot RtcStatsCache::GetSnapshot(
    const mediasoupclient::Producer* videoProducer,
    const mediasoupclient::SendTransport* sendTransport,
    int64_t nowUs,
    uint64_t producerGeneration,
    CollectionMode mode) const
{
    if (producerGeneration == 0) throw std::invalid_argument("RTC stats producer generation must be positive");
    if (mode == CollectionMode::FreshRequired) {
        NotifyFreshCollectionStarted();
        auto producerCollection = CollectFresh(videoProducer, "producer-get-stats", ProducerStats);
        auto transportCollection = CollectFresh(sendTransport, "transport-get-stats", TransportStats);
        std::lock_guard<std::mutex> lock(mutex_);
        AdoptGenerationLocked(producerGeneration);
        cachedVideoProducerStats_ = std::move(producerCollection.stats);
        cachedVideoProducerStatsAtUs_ = producerCollection.collectedAtUs;
        cachedProducerCollectionSequence_ = videoProducer ? ++producerCollectionSequence_ : 0;
        cachedSendTransportStats_ = std::move(transportCollection.stats);
        cachedSendTransportStatsAtUs_ = transportCollection.collectedAtUs;
        cachedTransportCollectionSequence_ = sendTransport ? ++transportCollectionSequence_ : 0;
        return SnapshotLocked(videoProducer != nullptr, sendTransport != nullptr, nowUs, producerGeneration, true);
    }
    std::lock_guard<std::mutex> lock(mutex_);
    AdoptGenerationLocked(producerGeneration);
    return SnapshotLocked(videoProducer != nullptr, sendTransport != nullptr, nowUs, producerGeneration, false);
}

void RtcStatsCache::AdoptGenerationLocked(uint64_t producerGeneration) const
{
    if (cachedProducerGeneration_ == producerGeneration) return;
    cachedProducerGeneration_ = producerGeneration;
    cachedVideoProducerStatsAtUs_ = 0;
    cachedVideoProducerStats_ = nlohmann::json::array();
    cachedSendTransportStatsAtUs_ = 0;
    cachedSendTransportStats_ = nlohmann::json::array();
    requestSequence_ = 0;
    producerCollectionSequence_ = 0;
    transportCollectionSequence_ = 0;
    cachedProducerCollectionSequence_ = 0;
    cachedTransportCollectionSequence_ = 0;
}

RtcStatsCache::Snapshot RtcStatsCache::SnapshotLocked(
    bool producerPresent,
    bool transportPresent,
    int64_t nowUs,
    uint64_t producerGeneration,
    bool collectedFresh) const
{
    const uint64_t requestSequence = ++requestSequence_;
    const bool producerAvailable =
        producerPresent && cachedProducerCollectionSequence_ > 0 && cachedVideoProducerStatsAtUs_ > 0;
    const bool transportAvailable =
        transportPresent && cachedTransportCollectionSequence_ > 0 && cachedSendTransportStatsAtUs_ > 0;
    auto collectionAuthority = [&](bool available, int64_t collectedAtUs, uint64_t collectionSequence) {
        return nlohmann::json{
            {"collectionSequence", available ? collectionSequence : 0},
            {"collectedAtMonotonicUs", available ? collectedAtUs : 0},
            {"disposition", !available ? "unavailable" : collectedFresh ? "fresh" : "cached"},
            {"ageUs", available ? std::max<int64_t>(0, nowUs - collectedAtUs) : 0}
        };
    };
    return Snapshot{
        producerAvailable ? cachedVideoProducerStats_ : nlohmann::json::array(),
        transportAvailable ? cachedSendTransportStats_ : nlohmann::json::array(),
        {
            {"producerGeneration", producerGeneration},
            {"requestSequence", requestSequence},
            {"requestedAtMonotonicUs", nowUs},
            {"producer", collectionAuthority(producerAvailable, cachedVideoProducerStatsAtUs_, cachedProducerCollectionSequence_)},
            {"transport", collectionAuthority(transportAvailable, cachedSendTransportStatsAtUs_, cachedTransportCollectionSequence_)}
        }};
}

void RtcStatsCache::Invalidate()
{
    std::lock_guard<std::mutex> lock(mutex_);
    cachedVideoProducerStatsAtUs_ = 0;
    cachedSendTransportStatsAtUs_ = 0;
}

} // namespace nativesender

#pragma once

#include <json.hpp>

#include <cstdint>
#include <functional>
#include <mutex>

namespace mediasoupclient {
class Producer;
class SendTransport;
}

namespace nativesender {

class RtcStatsCache {
public:
    enum class CollectionMode {
        AllowCached,
        FreshRequired
    };

    struct Snapshot {
        nlohmann::json videoProducerStats{nlohmann::json::array()};
        nlohmann::json sendTransportStats{nlohmann::json::array()};
        nlohmann::json authority{nlohmann::json::object()};
    };

    Snapshot GetSnapshot(
        const mediasoupclient::Producer* videoProducer,
        const mediasoupclient::SendTransport* sendTransport,
        int64_t nowUs,
        uint64_t producerGeneration,
        CollectionMode mode = CollectionMode::AllowCached) const;
    void Invalidate();

private:
    void AdoptGenerationLocked(uint64_t producerGeneration) const;
    Snapshot SnapshotLocked(
        bool producerPresent,
        bool transportPresent,
        int64_t nowUs,
        uint64_t producerGeneration,
        bool collectedFresh) const;

    mutable std::mutex mutex_;
    mutable uint64_t cachedProducerGeneration_{0};
    mutable int64_t cachedVideoProducerStatsAtUs_{0};
    mutable nlohmann::json cachedVideoProducerStats_{nlohmann::json::array()};
    mutable int64_t cachedSendTransportStatsAtUs_{0};
    mutable nlohmann::json cachedSendTransportStats_{nlohmann::json::array()};
    mutable uint64_t requestSequence_{0};
    mutable uint64_t producerCollectionSequence_{0};
    mutable uint64_t transportCollectionSequence_{0};
    mutable uint64_t cachedProducerCollectionSequence_{0};
    mutable uint64_t cachedTransportCollectionSequence_{0};
};

} // namespace nativesender

#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <mutex>
#include <optional>
#include <vector>

namespace nativesender {

constexpr size_t kRateControlSpatialLayerCount = 3;
constexpr size_t kRateControlTemporalLayerCount = 4;
constexpr size_t kRateControlJournalCapacity = 4096;

struct RateControlAllocation {
    uint64_t aggregateBps = 0;
    std::array<uint64_t, kRateControlSpatialLayerCount> spatialBps{};
    std::array<std::array<uint64_t, kRateControlTemporalLayerCount>, kRateControlSpatialLayerCount>
        spatialTemporalBps{};
    std::array<std::array<bool, kRateControlTemporalLayerCount>, kRateControlSpatialLayerCount>
        spatialTemporalHasBitrate{};
    bool isBwLimited = false;
};

struct RateControlUpdate {
    double targetFps = 0.0;
    int64_t bandwidthAllocationBps = 0;
    bool bandwidthAllocationFinite = false;
    RateControlAllocation rawTarget;
    RateControlAllocation adjustedTarget;
};

struct RateControlEvent {
    uint64_t sequence = 0;
    int64_t monotonicTimestampUs = 0;
    bool channelReady = false;
    bool startupBootstrapComplete = false;
    uint64_t postReadyUpdateCount = 0;
    double targetFps = 0.0;
    int64_t bandwidthAllocationBps = 0;
    bool bandwidthAllocationFinite = false;
    RateControlAllocation rawTarget;
    RateControlAllocation adjustedTarget;
};

struct RateControlSnapshot {
    std::vector<RateControlEvent> events;
    uint64_t oldestSequence = 0;
    uint64_t latestSequence = 0;
    uint64_t overwrittenEventCount = 0;
    uint64_t retiredThroughSequence = 0;
    bool sealed = false;
    uint64_t sealedLatestSequence = 0;
    uint64_t postSealEventCount = 0;
    uint64_t recordCallCount = 0;
    uint64_t recordTotalNs = 0;
    uint64_t recordMaxNs = 0;
};

class RateControlJournal {
public:
    RateControlJournal();
    RateControlEvent Record(
        const RateControlUpdate& update,
        int64_t monotonicTimestampUs,
        bool channelReady,
        bool startupBootstrapComplete);
    RateControlSnapshot SnapshotSince(uint64_t cursor);
    RateControlSnapshot Seal();
    std::optional<RateControlEvent> Latest() const;
    uint64_t Cursor() const;
    void Reset();

private:
    mutable std::mutex mutex_;
    std::vector<RateControlEvent> events_;
    size_t oldestIndex_ = 0;
    size_t eventCount_ = 0;
    uint64_t nextSequence_ = 1;
    uint64_t overwrittenEventCount_ = 0;
    uint64_t retiredThroughSequence_ = 0;
    uint64_t postReadyUpdateCount_ = 0;
    int64_t lastMonotonicTimestampUs_ = 0;
    bool sealed_ = false;
    uint64_t sealedLatestSequence_ = 0;
    uint64_t postSealEventCount_ = 0;
    uint64_t recordCallCount_ = 0;
    uint64_t recordTotalNs_ = 0;
    uint64_t recordMaxNs_ = 0;

    RateControlSnapshot SnapshotSinceLocked(uint64_t cursor) const;
    void RetireAcknowledgedLocked(uint64_t cursor);
};

}

#pragma once

#include <cstddef>
#include <cstdint>
#include <deque>
#include <mutex>
#include <optional>

namespace nativesender {

class PendingVideoTriggerTracker {
public:
    struct Trigger {
        uint64_t generation{0};
        int64_t postedAtUs{0};
        int64_t deliveredAtUs{0};
        int64_t fakeFrameTimestampUs{0};
    };

    struct Match {
        Trigger trigger{};
        bool found{false};
        bool exact{false};
        bool orderedFallback{false};
        int64_t deltaUs{0};
        uint32_t coalescedDelivered{0};
    };

    struct Snapshot {
        bool inFlight{false};
        uint32_t outstanding{0};
        uint64_t generation{0};
        int64_t currentInFlightFakeFrameTimestampUs{0};
    };

    bool Reserve(size_t desiredOutstanding, int64_t postedAtUs, uint64_t& generation);
    bool Has(uint64_t generation) const;
    bool MarkDelivered(
        uint64_t generation,
        int64_t fakeFrameTimestampUs,
        int64_t deliveredAtUs,
        int64_t& postedAtUs);
    std::optional<Trigger> Remove(uint64_t generation);
    Match ConsumeForDequeue(int64_t inputFrameTimestampUs);
    Snapshot GetSnapshot() const;
    void Clear();
    void ResetSession();

private:
    Snapshot GetSnapshotLocked() const;

    mutable std::mutex mutex_;
    std::deque<Trigger> triggers_;
    uint64_t generation_{0};
};

} // namespace nativesender

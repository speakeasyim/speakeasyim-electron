#include "RateControlJournal.h"

#include <algorithm>
#include <chrono>

namespace nativesender {

RateControlJournal::RateControlJournal()
    : events_(kRateControlJournalCapacity)
{
}

RateControlEvent RateControlJournal::Record(
    const RateControlUpdate& update,
    int64_t monotonicTimestampUs,
    bool channelReady,
    bool startupBootstrapComplete)
{
    const auto startedAt = std::chrono::steady_clock::now();
    std::lock_guard<std::mutex> lock(mutex_);
    if (sealed_) {
        postSealEventCount_ += 1;
        return {};
    }
    if (channelReady) {
        postReadyUpdateCount_ += 1;
    }
    const int64_t orderedTimestampUs = std::max(monotonicTimestampUs, lastMonotonicTimestampUs_ + 1);
    RateControlEvent event{
        nextSequence_,
        orderedTimestampUs,
        channelReady,
        startupBootstrapComplete,
        postReadyUpdateCount_,
        update.targetFps,
        update.bandwidthAllocationBps,
        update.bandwidthAllocationFinite,
        update.rawTarget,
        update.adjustedTarget};
    nextSequence_ += 1;
    lastMonotonicTimestampUs_ = orderedTimestampUs;

    size_t insertIndex = (oldestIndex_ + eventCount_) % kRateControlJournalCapacity;
    if (eventCount_ == kRateControlJournalCapacity) {
        insertIndex = oldestIndex_;
        oldestIndex_ = (oldestIndex_ + 1) % kRateControlJournalCapacity;
        overwrittenEventCount_ += 1;
    } else {
        eventCount_ += 1;
    }
    events_[insertIndex] = event;
    const uint64_t elapsedNs = static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::nanoseconds>(
        std::chrono::steady_clock::now() - startedAt).count());
    recordCallCount_ += 1;
    recordTotalNs_ += elapsedNs;
    recordMaxNs_ = std::max(recordMaxNs_, elapsedNs);
    return event;
}

uint64_t RateControlJournal::Cursor() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return nextSequence_ - 1;
}

RateControlSnapshot RateControlJournal::SnapshotSince(uint64_t cursor)
{
    std::lock_guard<std::mutex> lock(mutex_);
    RetireAcknowledgedLocked(cursor);
    return SnapshotSinceLocked(cursor);
}

void RateControlJournal::RetireAcknowledgedLocked(uint64_t cursor)
{
    const uint64_t latestSequence = nextSequence_ - 1;
    if (cursor <= retiredThroughSequence_ || cursor > latestSequence) return;
    while (eventCount_ > 0 && events_[oldestIndex_].sequence <= cursor) {
        retiredThroughSequence_ = events_[oldestIndex_].sequence;
        oldestIndex_ = (oldestIndex_ + 1) % kRateControlJournalCapacity;
        eventCount_ -= 1;
    }
}

RateControlSnapshot RateControlJournal::SnapshotSinceLocked(uint64_t cursor) const
{
    RateControlSnapshot snapshot;
    snapshot.overwrittenEventCount = overwrittenEventCount_;
    snapshot.retiredThroughSequence = retiredThroughSequence_;
    snapshot.sealed = sealed_;
    snapshot.sealedLatestSequence = sealedLatestSequence_;
    snapshot.postSealEventCount = postSealEventCount_;
    snapshot.recordCallCount = recordCallCount_;
    snapshot.recordTotalNs = recordTotalNs_;
    snapshot.recordMaxNs = recordMaxNs_;
    snapshot.latestSequence = nextSequence_ - 1;
    if (eventCount_ == 0) {
        snapshot.oldestSequence = snapshot.latestSequence == 0 ? 0 : snapshot.latestSequence + 1;
        return snapshot;
    }

    snapshot.oldestSequence = events_[oldestIndex_].sequence;
    const size_t latestIndex = (oldestIndex_ + eventCount_ - 1) % kRateControlJournalCapacity;
    snapshot.latestSequence = events_[latestIndex].sequence;
    if (cursor >= snapshot.latestSequence) {
        return snapshot;
    }

    snapshot.events.reserve(eventCount_);
    for (size_t offset = 0; offset < eventCount_; ++offset) {
        const auto& event = events_[(oldestIndex_ + offset) % kRateControlJournalCapacity];
        if (event.sequence > cursor) {
            snapshot.events.push_back(event);
        }
    }
    return snapshot;
}

RateControlSnapshot RateControlJournal::Seal()
{
    std::lock_guard<std::mutex> lock(mutex_);
    if (!sealed_) {
        sealed_ = true;
        sealedLatestSequence_ = nextSequence_ - 1;
    }
    return SnapshotSinceLocked(0);
}

std::optional<RateControlEvent> RateControlJournal::Latest() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    if (eventCount_ == 0) {
        return std::nullopt;
    }
    const size_t latestIndex = (oldestIndex_ + eventCount_ - 1) % kRateControlJournalCapacity;
    return events_[latestIndex];
}

void RateControlJournal::Reset()
{
    std::lock_guard<std::mutex> lock(mutex_);
    oldestIndex_ = 0;
    eventCount_ = 0;
    nextSequence_ = 1;
    overwrittenEventCount_ = 0;
    retiredThroughSequence_ = 0;
    postReadyUpdateCount_ = 0;
    lastMonotonicTimestampUs_ = 0;
    sealed_ = false;
    sealedLatestSequence_ = 0;
    postSealEventCount_ = 0;
    recordCallCount_ = 0;
    recordTotalNs_ = 0;
    recordMaxNs_ = 0;
}

}

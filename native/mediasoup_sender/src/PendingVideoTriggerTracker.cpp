#include "PendingVideoTriggerTracker.h"

#include <algorithm>

namespace nativesender {

bool PendingVideoTriggerTracker::Reserve(
    size_t desiredOutstanding,
    int64_t postedAtUs,
    uint64_t& generation)
{
    std::lock_guard<std::mutex> lock(mutex_);
    if (triggers_.size() >= desiredOutstanding) {
        return false;
    }

    generation = ++generation_;
    triggers_.push_back(Trigger{
        generation,
        postedAtUs,
        0,
        0
    });
    return true;
}

bool PendingVideoTriggerTracker::Has(uint64_t generation) const {
    std::lock_guard<std::mutex> lock(mutex_);
    return std::any_of(
        triggers_.begin(),
        triggers_.end(),
        [generation](const Trigger& trigger) {
            return trigger.generation == generation;
        });
}

bool PendingVideoTriggerTracker::MarkDelivered(
    uint64_t generation,
    int64_t fakeFrameTimestampUs,
    int64_t deliveredAtUs,
    int64_t& postedAtUs)
{
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = std::find_if(
        triggers_.begin(),
        triggers_.end(),
        [generation](const Trigger& trigger) {
            return trigger.generation == generation;
        });
    if (it == triggers_.end()) {
        return false;
    }

    it->fakeFrameTimestampUs = fakeFrameTimestampUs;
    it->deliveredAtUs = deliveredAtUs;
    postedAtUs = it->postedAtUs;
    return true;
}

std::optional<PendingVideoTriggerTracker::Trigger> PendingVideoTriggerTracker::Remove(
    uint64_t generation)
{
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = std::find_if(
        triggers_.begin(),
        triggers_.end(),
        [generation](const Trigger& trigger) {
            return trigger.generation == generation;
        });
    if (it == triggers_.end()) {
        return std::nullopt;
    }

    Trigger trigger = *it;
    triggers_.erase(it);
    return trigger;
}

PendingVideoTriggerTracker::Match PendingVideoTriggerTracker::ConsumeForDequeue(
    int64_t inputFrameTimestampUs)
{
    (void)inputFrameTimestampUs;
    std::lock_guard<std::mutex> lock(mutex_);

    auto selectIt = triggers_.end();
    for (auto it = triggers_.begin(); it != triggers_.end(); ++it) {
        if (it->deliveredAtUs > 0) {
            selectIt = it;
            break;
        }
    }

    if (selectIt == triggers_.end()) {
        return Match{};
    }

    Match match;
    match.trigger = *selectIt;
    match.found = true;
    match.exact = true;
    match.orderedFallback = false;
    match.deltaUs = 0;
    match.coalescedDelivered = 0;
    triggers_.erase(selectIt);
    return match;
}

PendingVideoTriggerTracker::Snapshot PendingVideoTriggerTracker::GetSnapshot() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return GetSnapshotLocked();
}

void PendingVideoTriggerTracker::Clear() {
    std::lock_guard<std::mutex> lock(mutex_);
    triggers_.clear();
}

void PendingVideoTriggerTracker::ResetSession() {
    std::lock_guard<std::mutex> lock(mutex_);
    triggers_.clear();
    generation_ = 0;
}

PendingVideoTriggerTracker::Snapshot PendingVideoTriggerTracker::GetSnapshotLocked() const {
    Snapshot snapshot;
    snapshot.inFlight = !triggers_.empty();
    snapshot.outstanding = static_cast<uint32_t>(triggers_.size());
    snapshot.generation = generation_;

    for (const auto& trigger : triggers_) {
        if (trigger.fakeFrameTimestampUs > 0) {
            snapshot.currentInFlightFakeFrameTimestampUs = trigger.fakeFrameTimestampUs;
            break;
        }
    }
    return snapshot;
}

} // namespace nativesender

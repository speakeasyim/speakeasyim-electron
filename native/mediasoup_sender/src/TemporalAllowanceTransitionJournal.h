#pragma once

#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <vector>

namespace nativesender {

struct TemporalAllowanceTransition {
    uint64_t sequence{0};
    size_t encodingIndex{0};
    int previousAllowedTemporalLayerCount{-1};
    uint8_t newAllowedTemporalLayerCount{0};
    uint8_t configuredTemporalLayerCount{0};
    bool warmupActive{false};
    uint64_t rawAllocationSequence{0};
    uint64_t adjustedAllocationSequence{0};
};

struct TemporalAllowanceTransitionSnapshot {
    uint64_t oldestSequence{0};
    uint64_t latestSequence{0};
    uint64_t overwrittenEventCount{0};
    bool internallyConsistent{true};
    std::vector<TemporalAllowanceTransition> events;
};

class TemporalAllowanceTransitionJournal {
public:
    static constexpr size_t Capacity = 64;

    TemporalAllowanceTransition Record(
        size_t encodingIndex,
        int previousAllowedTemporalLayerCount,
        uint8_t newAllowedTemporalLayerCount,
        uint8_t configuredTemporalLayerCount,
        bool warmupActive,
        uint64_t rawAllocationSequence,
        uint64_t adjustedAllocationSequence)
    {
        const uint64_t sequence = nextSequence_.fetch_add(1, std::memory_order_relaxed) + 1;
        auto& slot = slots_[(sequence - 1) % Capacity];
        slot.sequence.store(0, std::memory_order_release);
        slot.encodingIndex.store(encodingIndex, std::memory_order_relaxed);
        slot.previousAllowedTemporalLayerCount.store(
            previousAllowedTemporalLayerCount,
            std::memory_order_relaxed);
        slot.newAllowedTemporalLayerCount.store(newAllowedTemporalLayerCount, std::memory_order_relaxed);
        slot.configuredTemporalLayerCount.store(configuredTemporalLayerCount, std::memory_order_relaxed);
        slot.warmupActive.store(warmupActive, std::memory_order_relaxed);
        slot.rawAllocationSequence.store(rawAllocationSequence, std::memory_order_relaxed);
        slot.adjustedAllocationSequence.store(adjustedAllocationSequence, std::memory_order_relaxed);
        slot.sequence.store(sequence, std::memory_order_release);
        latestSequence_.store(sequence, std::memory_order_release);
        return {
            sequence,
            encodingIndex,
            previousAllowedTemporalLayerCount,
            newAllowedTemporalLayerCount,
            configuredTemporalLayerCount,
            warmupActive,
            rawAllocationSequence,
            adjustedAllocationSequence};
    }

    TemporalAllowanceTransitionSnapshot Snapshot() const
    {
        TemporalAllowanceTransitionSnapshot snapshot;
        snapshot.latestSequence = latestSequence_.load(std::memory_order_acquire);
        snapshot.oldestSequence = snapshot.latestSequence == 0
            ? 0
            : snapshot.latestSequence > Capacity
                ? snapshot.latestSequence - Capacity + 1
                : 1;
        snapshot.overwrittenEventCount = snapshot.latestSequence > Capacity
            ? snapshot.latestSequence - Capacity
            : 0;
        if (snapshot.latestSequence == 0) return snapshot;
        snapshot.events.reserve(static_cast<size_t>(snapshot.latestSequence - snapshot.oldestSequence + 1));
        for (uint64_t expected = snapshot.oldestSequence; expected <= snapshot.latestSequence; ++expected) {
            const auto& slot = slots_[(expected - 1) % Capacity];
            TemporalAllowanceTransition event;
            bool matched = false;
            for (size_t attempt = 0; attempt < 3; ++attempt) {
                const uint64_t before = slot.sequence.load(std::memory_order_acquire);
                if (before != expected) continue;
                event = {
                    before,
                    slot.encodingIndex.load(std::memory_order_relaxed),
                    slot.previousAllowedTemporalLayerCount.load(std::memory_order_relaxed),
                    slot.newAllowedTemporalLayerCount.load(std::memory_order_relaxed),
                    slot.configuredTemporalLayerCount.load(std::memory_order_relaxed),
                    slot.warmupActive.load(std::memory_order_relaxed),
                    slot.rawAllocationSequence.load(std::memory_order_relaxed),
                    slot.adjustedAllocationSequence.load(std::memory_order_relaxed)};
                const uint64_t after = slot.sequence.load(std::memory_order_acquire);
                if (after == before) {
                    matched = true;
                    break;
                }
            }
            if (!matched) {
                snapshot.internallyConsistent = false;
                continue;
            }
            snapshot.events.push_back(event);
        }
        if (snapshot.events.size() != snapshot.latestSequence - snapshot.oldestSequence + 1) {
            snapshot.internallyConsistent = false;
        }
        return snapshot;
    }

    void Reset()
    {
        latestSequence_.store(0, std::memory_order_release);
        nextSequence_.store(0, std::memory_order_relaxed);
        for (auto& slot : slots_) slot.sequence.store(0, std::memory_order_release);
    }

private:
    struct Slot {
        std::atomic<uint64_t> sequence{0};
        std::atomic<size_t> encodingIndex{0};
        std::atomic<int> previousAllowedTemporalLayerCount{-1};
        std::atomic<uint8_t> newAllowedTemporalLayerCount{0};
        std::atomic<uint8_t> configuredTemporalLayerCount{0};
        std::atomic<bool> warmupActive{false};
        std::atomic<uint64_t> rawAllocationSequence{0};
        std::atomic<uint64_t> adjustedAllocationSequence{0};
    };

    std::array<Slot, Capacity> slots_{};
    std::atomic<uint64_t> nextSequence_{0};
    std::atomic<uint64_t> latestSequence_{0};
};

}

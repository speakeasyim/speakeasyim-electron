#pragma once

#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <mutex>
#ifdef _WIN32
// Windows.h without WIN32_LEAN_AND_MEAN drags in legacy winsock.h, which
// conflicts with the winsock2.h that libwebrtc headers include later in any
// translation unit that reaches this header first (TransportSessionOwner.h).
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <Windows.h>
#endif

namespace nativesender {

 // Take the handoff counters from a single coherent snapshot.
class HandoffTracker {
public:
    static constexpr size_t kRingSize = 8;

    struct Record {
        int64_t fakeFrameTimestampUs = 0;
        int64_t deliveryWallTimeUs = 0;
        size_t queueSizeAtDelivery = 0;
        int64_t queueOldestAgeMs = 0;
        uint32_t deliveryThreadId = 0;
    };

    struct Snapshot {
        int64_t deliveryWallTimeUs = 0;
        size_t queueSizeAtDelivery = 0;
        int64_t queueOldestAgeMs = 0;
        uint32_t deliveryThreadId = 0;
        bool found = false;
    };

    // Called from signaling thread (DeliverPendingQueuedFrame)
    void RecordDelivery(int64_t fakeFrameTimestampUs, int64_t wallTimeUs,
                        size_t queueSize, int64_t queueOldestAgeMs) {
        std::lock_guard<std::mutex> lock(mutex_);
        uint32_t idx = writeIdx_++ % kRingSize;
        auto& rec = ring_[idx];
        rec.fakeFrameTimestampUs = fakeFrameTimestampUs;
        rec.deliveryWallTimeUs = wallTimeUs;
        rec.queueSizeAtDelivery = queueSize;
        rec.queueOldestAgeMs = queueOldestAgeMs;
#ifdef _WIN32
        rec.deliveryThreadId = GetCurrentThreadId();
#else
        rec.deliveryThreadId = 0;
#endif
    }

    // Called from encoder thread (PassthroughEncoder::Encode)
    Snapshot LookupRecord(int64_t fakeFrameTimestampUs) const {
        std::lock_guard<std::mutex> lock(mutex_);
        Snapshot out;
        for (size_t i = 0; i < kRingSize; ++i) {
            const auto& rec = ring_[i];
            if (rec.fakeFrameTimestampUs != fakeFrameTimestampUs) continue;
            out.deliveryWallTimeUs = rec.deliveryWallTimeUs;
            out.queueSizeAtDelivery = rec.queueSizeAtDelivery;
            out.queueOldestAgeMs = rec.queueOldestAgeMs;
            out.deliveryThreadId = rec.deliveryThreadId;
            out.found = true;
            return out;
        }
        return out;
    }

private:
    mutable std::mutex mutex_;
    std::array<Record, kRingSize> ring_{};
    uint32_t writeIdx_{0};
};

} // namespace nativesender

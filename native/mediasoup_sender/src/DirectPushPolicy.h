#pragma once

#include "FrameQueue.h"

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <stdexcept>

namespace nativesender {

class DirectPushRtpClock {
public:
    DirectPushRtpClock(uint32_t rtpTimestamp, int64_t steadyTimestampUs)
        : rtpTimestamp_(rtpTimestamp), steadyTimestampUs_(steadyTimestampUs)
    {
        if (steadyTimestampUs <= 0) throw std::invalid_argument("RTP clock requires a positive steady timestamp");
    }

    uint32_t TimestampAt(int64_t steadyTimestampUs) const
    {
        if (steadyTimestampUs < steadyTimestampUs_) throw std::invalid_argument("RTP clock cannot precede its anchor");
        const auto elapsedUs = static_cast<uint64_t>(steadyTimestampUs - steadyTimestampUs_);
        const auto ticks = (elapsedUs / 1000) * 90 + (elapsedUs % 1000) * 90 / 1000;
        return rtpTimestamp_ + static_cast<uint32_t>(ticks);
    }

private:
    uint32_t rtpTimestamp_;
    int64_t steadyTimestampUs_;
};

struct DirectPushTemporalAllowance {
    uint8_t configuredTemporalLayerCount = 1;
    uint8_t allowedTemporalLayerCount = 1;
};

inline DirectPushTemporalAllowance ResolveDirectPushTemporalAllowance(
    uint8_t configuredTemporalLayerCount)
{
    const uint8_t configuredCount = std::max<uint8_t>(1, configuredTemporalLayerCount);
    return DirectPushTemporalAllowance{configuredCount, configuredCount};
}

inline int64_t AdvanceDirectPushDeadlineUs(int64_t previousDeadlineUs, int64_t nowUs, int64_t targetIntervalUs)
{
    if (previousDeadlineUs == 0 || previousDeadlineUs + targetIntervalUs < nowUs) {
        return nowUs;
    }
    return previousDeadlineUs + targetIntervalUs;
}

inline size_t DiscardQueuedFramesForResync(FrameQueue& queue, bool channelReady, bool recoveryActive)
{
    if (channelReady && !recoveryActive) return 0;
    const size_t replacedFrames = queue.Size();
    if (replacedFrames > 0) queue.Clear(false);
    return replacedFrames;
}

struct DirectPushDeliverySnapshot {
    uint64_t admittedFrames = 0;
    uint64_t admittedBytes = 0;
    uint64_t callbackOkFrames = 0;
    uint64_t callbackOkBytes = 0;
    uint64_t callbackFailedFrames = 0;
    uint64_t callbackFailedBytes = 0;
};

class DirectPushDeliveryCounters {
public:
    void RecordAdmission(uint64_t bytes)
    {
        admittedFrames_.fetch_add(1, std::memory_order_relaxed);
        admittedBytes_.fetch_add(bytes, std::memory_order_relaxed);
    }

    void RecordCallback(bool ok, uint64_t bytes)
    {
        auto& frames = ok ? callbackOkFrames_ : callbackFailedFrames_;
        auto& byteCount = ok ? callbackOkBytes_ : callbackFailedBytes_;
        frames.fetch_add(1, std::memory_order_relaxed);
        byteCount.fetch_add(bytes, std::memory_order_relaxed);
    }

    DirectPushDeliverySnapshot Snapshot() const
    {
        return DirectPushDeliverySnapshot{
            admittedFrames_.load(std::memory_order_relaxed),
            admittedBytes_.load(std::memory_order_relaxed),
            callbackOkFrames_.load(std::memory_order_relaxed),
            callbackOkBytes_.load(std::memory_order_relaxed),
            callbackFailedFrames_.load(std::memory_order_relaxed),
            callbackFailedBytes_.load(std::memory_order_relaxed)};
    }

    void Reset()
    {
        admittedFrames_.store(0, std::memory_order_relaxed);
        admittedBytes_.store(0, std::memory_order_relaxed);
        callbackOkFrames_.store(0, std::memory_order_relaxed);
        callbackOkBytes_.store(0, std::memory_order_relaxed);
        callbackFailedFrames_.store(0, std::memory_order_relaxed);
        callbackFailedBytes_.store(0, std::memory_order_relaxed);
    }

private:
    std::atomic<uint64_t> admittedFrames_{0};
    std::atomic<uint64_t> admittedBytes_{0};
    std::atomic<uint64_t> callbackOkFrames_{0};
    std::atomic<uint64_t> callbackOkBytes_{0};
    std::atomic<uint64_t> callbackFailedFrames_{0};
    std::atomic<uint64_t> callbackFailedBytes_{0};
};

}

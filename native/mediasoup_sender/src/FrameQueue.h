#pragma once

#include <cstdint>
#include <vector>
#include <queue>
#include <mutex>
#include <condition_variable>
#include <optional>
#include <chrono>

#include "RidDeliveryEvidence.h"

namespace nativesender {

/**
 * NativeVideoBuffer - Move-only RAII view over encoded bytes owned by the
 * capture addon (delivered through the C-ABI native sink).
 *
 * The capture side keeps ownership of the memory; release(releaseCtx) must be
 * called exactly once, from any thread, when the bytes are no longer needed.
 * The destructor guarantees that.
 */
class NativeVideoBuffer {
public:
    NativeVideoBuffer() = default;
    NativeVideoBuffer(const uint8_t* data, size_t size, void* releaseCtx, void (*release)(void*)) noexcept
        : data_(data), size_(size), releaseCtx_(releaseCtx), release_(release) {}
    NativeVideoBuffer(NativeVideoBuffer&& other) noexcept { MoveFrom(other); }
    NativeVideoBuffer& operator=(NativeVideoBuffer&& other) noexcept {
        if (this != &other) {
            ReleaseIfOwned();
            MoveFrom(other);
        }
        return *this;
    }
    NativeVideoBuffer(const NativeVideoBuffer&) = delete;
    NativeVideoBuffer& operator=(const NativeVideoBuffer&) = delete;
    ~NativeVideoBuffer() { ReleaseIfOwned(); }

    const uint8_t* data() const { return data_; }
    size_t size() const { return size_; }
    bool valid() const { return data_ != nullptr; }

private:
    void MoveFrom(NativeVideoBuffer& other) {
        data_ = other.data_;
        size_ = other.size_;
        releaseCtx_ = other.releaseCtx_;
        release_ = other.release_;
        other.data_ = nullptr;
        other.size_ = 0;
        other.releaseCtx_ = nullptr;
        other.release_ = nullptr;
    }
    void ReleaseIfOwned() {
        if (release_) {
            release_(releaseCtx_);
            release_ = nullptr;
            releaseCtx_ = nullptr;
            data_ = nullptr;
            size_ = 0;
        }
    }

    const uint8_t* data_{nullptr};
    size_t size_{0};
    void* releaseCtx_{nullptr};
    void (*release_)(void*){nullptr};
};

/**
 * EncodedFrame - Represents a single encoded H.264 frame
 *
 * Contains the raw NALU data (Annex-B format from capture addon),
 * along with metadata needed for RTP packetization.
 *
 * The payload lives in exactly one of two backings with different lifetime
 * contracts: ownedData (bytes copied from a caller that cannot outlive the
 * feed call, e.g. a V8 Buffer) or sinkBuffer (capture-addon-owned bytes with
 * a release callback, zero-copy). All readers go through Data()/Size().
 */
struct EncodedFrame {
    std::vector<uint8_t> ownedData; // Owned copy of the Annex-B payload (napi path)
    NativeVideoBuffer sinkBuffer;   // Borrowed capture-owned payload (native sink path)
    int64_t timestampUs;            // Capture timestamp in microseconds (QPC-based)
    bool isKeyFrame;                // True for IDR frames
    uint32_t width;                 // Frame width
    uint32_t height;                // Frame height
    std::optional<uint8_t> temporalIndex; // Parsed H.264 temporal layer id when available
    std::vector<uint8_t> spsPps;    // Cached SPS/PPS for keyframes (optional)
    std::chrono::steady_clock::time_point enqueueTime;  // When frame was pushed to queue

    EncodedFrame() : enqueueTime(std::chrono::steady_clock::now()) {}
    EncodedFrame(const uint8_t* ptr, size_t size, int64_t ts, bool key, uint32_t w, uint32_t h)
        : ownedData(ptr, ptr + size)
        , timestampUs(ts)
        , isKeyFrame(key)
        , width(w)
        , height(h)
        , enqueueTime(std::chrono::steady_clock::now())
    {}
    EncodedFrame(NativeVideoBuffer buffer, int64_t ts, bool key, uint32_t w, uint32_t h)
        : sinkBuffer(std::move(buffer))
        , timestampUs(ts)
        , isKeyFrame(key)
        , width(w)
        , height(h)
        , enqueueTime(std::chrono::steady_clock::now())
    {}

    const uint8_t* Data() const { return sinkBuffer.valid() ? sinkBuffer.data() : ownedData.data(); }
    size_t Size() const { return sinkBuffer.valid() ? sinkBuffer.size() : ownedData.size(); }
    bool Empty() const { return Size() == 0; }
};

class DequeuedFrame {
public:
    DequeuedFrame(EncodedFrame frame, RidDeliveryPreparationToken deliveryToken)
        : frame_(std::move(frame)), deliveryToken_(std::move(deliveryToken))
    {
        if (!deliveryToken_.Active()) throw std::logic_error("Dequeued frame requires active delivery ownership");
    }

    DequeuedFrame(const DequeuedFrame&) = delete;
    DequeuedFrame& operator=(const DequeuedFrame&) = delete;
    DequeuedFrame(DequeuedFrame&&) noexcept = default;
    DequeuedFrame& operator=(DequeuedFrame&&) noexcept = default;

    EncodedFrame& Frame() { return frame_; }
    const EncodedFrame& Frame() const { return frame_; }
    size_t EncodingIndex() const { return deliveryToken_.EncodingIndex(); }
    DeliveryPath Path() const { return deliveryToken_.Path(); }
    bool HasPreparationOwnership() const noexcept { return deliveryToken_.Active(); }

    RidDeliveryCallbackToken BeginCallback(
        uint64_t callbackPayloadBytes,
        uint64_t parameterSetBytesAdded)
    {
        if (!deliveryToken_.ledger_) throw std::logic_error("Dequeued frame delivery owner is missing");
        auto token = deliveryToken_.ledger_->BeginCallback(
            std::move(deliveryToken_),
            callbackPayloadBytes,
            parameterSetBytesAdded);
        if (!token.Active()) throw std::logic_error("Dequeued frame callback ownership was rejected");
        return token;
    }

    bool RecordLegacyQueuedDisposition(LegacyQueuedDisposition disposition)
    {
        if (!deliveryToken_.ledger_) throw std::logic_error("Dequeued frame delivery owner is missing");
        return deliveryToken_.ledger_->RecordLegacyQueuedDisposition(
            std::move(deliveryToken_),
            disposition);
    }

    bool RecordDirectPushDisposition(DirectPushDisposition disposition)
    {
        if (!deliveryToken_.ledger_) throw std::logic_error("Dequeued frame delivery owner is missing");
        return deliveryToken_.ledger_->RecordDirectPushDisposition(
            std::move(deliveryToken_),
            disposition);
    }

    void RejectOwnership()
    {
        if (!deliveryToken_.ledger_) throw std::logic_error("Dequeued frame delivery owner is missing");
        deliveryToken_.ledger_->RejectPreparation(std::move(deliveryToken_));
    }

private:
    EncodedFrame frame_;
    RidDeliveryPreparationToken deliveryToken_;
};

struct EncodedFrameMetadata {
    int64_t timestampUs;
    bool isKeyFrame;
    uint32_t width;
    uint32_t height;
};

/**
 * FrameQueue - Thread-safe bounded queue for encoded frames
 *
 * Manages backpressure by dropping oldest frames when full.
 * Provides statistics for monitoring queue health.
 */
class FrameQueue {
public:
    static constexpr size_t DEFAULT_MAX_SIZE = 60;  // ~0.5s at 120fps
    static constexpr size_t MAX_QUEUE_SIZE = 240;   // Hard limit: 2s at 120fps

    FrameQueue(
        RidDeliveryEvidenceLedger& ledger,
        size_t encodingIndex,
        size_t maxSize = DEFAULT_MAX_SIZE);
    ~FrameQueue() = default;

    // Non-copyable
    FrameQueue(const FrameQueue&) = delete;
    FrameQueue& operator=(const FrameQueue&) = delete;

    /**
     * Push a frame to the queue
     * If queue is full, drops oldest frame(s) to make room
     * @return true if pushed without dropping, false if had to drop
     */
    bool Push(EncodedFrame frame);

    /**
     * Pop a frame from the queue (non-blocking)
     * @return The frame, or nullopt if queue is empty
     */
    std::optional<DequeuedFrame> Pop(DeliveryPath deliveryPath);

    /**
     * Pop a frame with timeout
     * @param timeoutMs Maximum time to wait
     * @return The frame, or nullopt if timeout
     */
    std::optional<DequeuedFrame> PopWait(uint32_t timeoutMs, DeliveryPath deliveryPath);

    void ConfigureAccounting(RidDeliveryEvidenceLedger& ledger, size_t encodingIndex);

    /**
     * Peek at the front frame metadata without popping it.
     */
    std::optional<EncodedFrameMetadata> Peek() const;

    /**
     * Clear all frames from the queue.
     * When countDropped is false, the queue is drained without incrementing
     * backpressure-drop metrics. This is useful for startup latest-frame
     * replacement where we intentionally collapse stale frames.
     */
    void Clear(bool countDropped = true);

    /**
     * Get current queue size
     */
    size_t Size() const;

    /**
     * Check if queue is empty
     */
    bool Empty() const;

    /**
     * Get queue statistics
     */
    struct Stats {
        size_t currentSize;
        size_t maxSize;
        uint64_t currentBytes;
        uint64_t peakBytes;
        uint64_t totalPushed;
        uint64_t totalPushedBytes;
        uint64_t totalPushedAccessUnitPayloadBytes;
        uint64_t totalPopped;
        uint64_t totalPoppedBytes;
        uint64_t totalPoppedAccessUnitPayloadBytes;
        uint64_t totalDropped;
        uint64_t totalDroppedBytes;
        uint64_t currentAccessUnitPayloadBytes;
        uint64_t keyframesPreserved;  // Keyframes saved from being dropped
        int64_t oldestFrameAgeMs;  // Age of oldest frame in queue (-1 if empty)
        uint64_t oldestFrameBytes;
    };
    Stats GetStats() const;
    void ResetStats();

    /**
     * Drain frames before the newest keyframe to maintain the H.264 reference
     * chain. Finds the most recent keyframe in the queue and drops everything
     * before it. The keyframe and all subsequent frames are preserved.
     * If no keyframe exists, nothing is drained.
     * @return Number of frames drained
     */
    size_t DrainStaleFrames();

    /**
     * Set maximum queue size
     */
    void SetMaxSize(size_t maxSize);

    /** Wake all threads waiting on PopWait() — used for shutdown. */
    void NotifyAll() { cv_.notify_all(); }

private:
    mutable std::mutex mutex_;
    std::condition_variable cv_;
    std::queue<EncodedFrame> queue_;
    size_t maxSize_;

    // Statistics
    uint64_t totalPushed_ = 0;
    uint64_t totalPushedBytes_ = 0;
    uint64_t totalPushedAccessUnitPayloadBytes_ = 0;
    uint64_t totalPopped_ = 0;
    uint64_t totalPoppedBytes_ = 0;
    uint64_t totalPoppedAccessUnitPayloadBytes_ = 0;
    uint64_t totalDropped_ = 0;
    uint64_t totalDroppedBytes_ = 0;
    uint64_t keyframesPreserved_ = 0;
    uint64_t currentBytes_ = 0;
    uint64_t currentAccessUnitPayloadBytes_ = 0;
    uint64_t peakBytes_ = 0;
    RidDeliveryEvidenceLedger* ledger_;
    size_t encodingIndex_;
};

} // namespace nativesender

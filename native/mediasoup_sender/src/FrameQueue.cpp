#include "FrameQueue.h"

namespace nativesender {
namespace {

uint64_t EncodedFrameBytes(const EncodedFrame& frame) {
    return static_cast<uint64_t>(frame.Size()) +
        static_cast<uint64_t>(frame.spsPps.size());
}

} // namespace

FrameQueue::FrameQueue(
    RidDeliveryEvidenceLedger& ledger,
    size_t encodingIndex,
    size_t maxSize)
    : maxSize_(std::min(maxSize, MAX_QUEUE_SIZE)),
      ledger_(&ledger),
      encodingIndex_(encodingIndex)
{
    if (encodingIndex >= RidDeliveryEvidenceLedger::Capacity) {
        throw std::invalid_argument("FrameQueue encoding index is invalid");
    }
}

void FrameQueue::ConfigureAccounting(RidDeliveryEvidenceLedger& ledger, size_t encodingIndex)
{
    std::lock_guard<std::mutex> lock(mutex_);
    if (
        &ledger != ledger_ || encodingIndex >= RidDeliveryEvidenceLedger::Capacity ||
        !queue_.empty() || totalPushed_ != 0 || totalPopped_ != 0 || totalDropped_ != 0
    ) throw std::logic_error("FrameQueue accounting reconfiguration is invalid");
    encodingIndex_ = encodingIndex;
}

bool FrameQueue::Push(EncodedFrame frame) {
    std::lock_guard<std::mutex> lock(mutex_);

    bool dropped = false;

    // Drop oldest frames if we're at capacity, but protect keyframes.
    // Hard cap at 2x maxSize_ to prevent unbounded growth when keyframes
    // accumulate at the front of the queue under sustained backpressure.
    const size_t hardCap = std::min(maxSize_ * 2, MAX_QUEUE_SIZE);
    while (queue_.size() >= maxSize_) {
        if (queue_.front().isKeyFrame && queue_.size() < hardCap) {
            // Keyframe at front and below hard cap — preserve it.
            // This prevents breaking the H.264 reference chain.
            keyframesPreserved_++;
            break;
        }
        // Either non-keyframe, or we've hit the hard cap (drop even keyframes)
        const uint64_t droppedBytes = EncodedFrameBytes(queue_.front());
        const uint64_t droppedPayloadBytes = queue_.front().Size();
        queue_.pop();
        currentBytes_ = currentBytes_ > droppedBytes ? (currentBytes_ - droppedBytes) : 0;
        currentAccessUnitPayloadBytes_ = currentAccessUnitPayloadBytes_ > droppedPayloadBytes
            ? currentAccessUnitPayloadBytes_ - droppedPayloadBytes
            : 0;
        totalDropped_++;
        totalDroppedBytes_ += droppedBytes;
        ledger_->RecordQueueDiscarded(encodingIndex_, droppedPayloadBytes);
        dropped = true;
    }

    const uint64_t frameBytes = EncodedFrameBytes(frame);
    const uint64_t framePayloadBytes = frame.Size();
    queue_.push(std::move(frame));
    totalPushed_++;
    totalPushedBytes_ += frameBytes;
    totalPushedAccessUnitPayloadBytes_ += framePayloadBytes;
    currentBytes_ += frameBytes;
    currentAccessUnitPayloadBytes_ += framePayloadBytes;
    ledger_->RecordQueuePush(encodingIndex_, framePayloadBytes);
    if (currentBytes_ > peakBytes_) {
        peakBytes_ = currentBytes_;
    }

    cv_.notify_one();

    return !dropped;
}

std::optional<DequeuedFrame> FrameQueue::Pop(DeliveryPath deliveryPath) {
    std::lock_guard<std::mutex> lock(mutex_);

    if (queue_.empty()) {
        return std::nullopt;
    }

    const uint64_t frameBytes = EncodedFrameBytes(queue_.front());
    const uint64_t framePayloadBytes = queue_.front().Size();
    EncodedFrame frame = std::move(queue_.front());
    queue_.pop();
    totalPopped_++;
    totalPoppedBytes_ += frameBytes;
    totalPoppedAccessUnitPayloadBytes_ += framePayloadBytes;
    currentBytes_ = currentBytes_ > frameBytes ? (currentBytes_ - frameBytes) : 0;
    currentAccessUnitPayloadBytes_ = currentAccessUnitPayloadBytes_ > framePayloadBytes
        ? currentAccessUnitPayloadBytes_ - framePayloadBytes
        : 0;
    auto token = ledger_->RecordQueuePopped(encodingIndex_, deliveryPath, framePayloadBytes);
    if (!token.Active()) throw std::logic_error("FrameQueue dequeue ownership is invalid");
    return DequeuedFrame(std::move(frame), std::move(token));
}

std::optional<DequeuedFrame> FrameQueue::PopWait(uint32_t timeoutMs, DeliveryPath deliveryPath) {
    std::unique_lock<std::mutex> lock(mutex_);

    if (queue_.empty()) {
        cv_.wait_for(lock, std::chrono::milliseconds(timeoutMs), [this] {
            return !queue_.empty();
        });
    }

    if (queue_.empty()) {
        return std::nullopt;
    }

    const uint64_t frameBytes = EncodedFrameBytes(queue_.front());
    const uint64_t framePayloadBytes = queue_.front().Size();
    EncodedFrame frame = std::move(queue_.front());
    queue_.pop();
    totalPopped_++;
    totalPoppedBytes_ += frameBytes;
    totalPoppedAccessUnitPayloadBytes_ += framePayloadBytes;
    currentBytes_ = currentBytes_ > frameBytes ? (currentBytes_ - frameBytes) : 0;
    currentAccessUnitPayloadBytes_ = currentAccessUnitPayloadBytes_ > framePayloadBytes
        ? currentAccessUnitPayloadBytes_ - framePayloadBytes
        : 0;
    auto token = ledger_->RecordQueuePopped(encodingIndex_, deliveryPath, framePayloadBytes);
    if (!token.Active()) throw std::logic_error("FrameQueue dequeue ownership is invalid");
    return DequeuedFrame(std::move(frame), std::move(token));
}

std::optional<EncodedFrameMetadata> FrameQueue::Peek() const {
    std::lock_guard<std::mutex> lock(mutex_);

    if (queue_.empty()) {
        return std::nullopt;
    }

    const auto& frame = queue_.front();
    return EncodedFrameMetadata{
        frame.timestampUs,
        frame.isKeyFrame,
        frame.width,
        frame.height
    };
}

void FrameQueue::Clear(bool countDropped) {
    std::lock_guard<std::mutex> lock(mutex_);

    while (!queue_.empty()) {
        const uint64_t frameBytes = EncodedFrameBytes(queue_.front());
        const uint64_t framePayloadBytes = queue_.front().Size();
        queue_.pop();
        currentBytes_ = currentBytes_ > frameBytes ? (currentBytes_ - frameBytes) : 0;
        currentAccessUnitPayloadBytes_ = currentAccessUnitPayloadBytes_ > framePayloadBytes
            ? currentAccessUnitPayloadBytes_ - framePayloadBytes
            : 0;
        if (countDropped) {
            totalDropped_++;
            totalDroppedBytes_ += frameBytes;
        }
        ledger_->RecordQueueDiscarded(encodingIndex_, framePayloadBytes);
    }
}

size_t FrameQueue::Size() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return queue_.size();
}

bool FrameQueue::Empty() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return queue_.empty();
}

FrameQueue::Stats FrameQueue::GetStats() const {
    std::lock_guard<std::mutex> lock(mutex_);

    Stats stats;
    stats.currentSize = queue_.size();
    stats.maxSize = maxSize_;
    stats.currentBytes = currentBytes_;
    stats.peakBytes = peakBytes_;
    stats.totalPushed = totalPushed_;
    stats.totalPushedBytes = totalPushedBytes_;
    stats.totalPushedAccessUnitPayloadBytes = totalPushedAccessUnitPayloadBytes_;
    stats.totalPopped = totalPopped_;
    stats.totalPoppedBytes = totalPoppedBytes_;
    stats.totalPoppedAccessUnitPayloadBytes = totalPoppedAccessUnitPayloadBytes_;
    stats.totalDropped = totalDropped_;
    stats.totalDroppedBytes = totalDroppedBytes_;
    stats.currentAccessUnitPayloadBytes = currentAccessUnitPayloadBytes_;
    stats.keyframesPreserved = keyframesPreserved_;

    // Calculate age of oldest frame using enqueueTime (same clock epoch)
    if (!queue_.empty()) {
        auto now = std::chrono::steady_clock::now();
        auto ageMs = std::chrono::duration_cast<std::chrono::milliseconds>(
            now - queue_.front().enqueueTime).count();
        stats.oldestFrameAgeMs = ageMs;
        stats.oldestFrameBytes = EncodedFrameBytes(queue_.front());
    } else {
        stats.oldestFrameAgeMs = -1;
        stats.oldestFrameBytes = 0;
    }

    return stats;
}

void FrameQueue::ResetStats() {
    std::lock_guard<std::mutex> lock(mutex_);
    if (!queue_.empty()) return;
    totalPushed_ = 0;
    totalPushedBytes_ = 0;
    totalPushedAccessUnitPayloadBytes_ = 0;
    totalPopped_ = 0;
    totalPoppedBytes_ = 0;
    totalPoppedAccessUnitPayloadBytes_ = 0;
    totalDropped_ = 0;
    totalDroppedBytes_ = 0;
    keyframesPreserved_ = 0;
    currentBytes_ = 0;
    currentAccessUnitPayloadBytes_ = 0;
    peakBytes_ = 0;
}

size_t FrameQueue::DrainStaleFrames() {
    std::lock_guard<std::mutex> lock(mutex_);

    // Strategy: find the newest keyframe, drop everything before it.
    // This preserves the H.264 reference chain: the newest keyframe is the
    // decode anchor and every P-frame after it depends on it (not on older
    // P-frames). Dropping middle P-frames while keeping newer ones would
    // break the reference chain.

    // Drain queue into a temporary vector for random access
    std::vector<EncodedFrame> frames;
    frames.reserve(queue_.size());
    while (!queue_.empty()) {
        frames.push_back(std::move(queue_.front()));
        queue_.pop();
    }

    // Find the index of the newest keyframe
    size_t newestKeyframeIdx = SIZE_MAX;
    for (size_t i = 0; i < frames.size(); ++i) {
        if (frames[i].isKeyFrame) newestKeyframeIdx = i;
    }

    // If no keyframe found, keep everything (can't safely drain)
    if (newestKeyframeIdx == SIZE_MAX) {
        for (auto& f : frames) {
            queue_.push(std::move(f));
        }
        return 0;
    }

    // Drop everything before the newest keyframe, keep keyframe + everything after
    size_t dropped = 0;
    for (size_t i = 0; i < frames.size(); ++i) {
        if (i < newestKeyframeIdx) {
            const uint64_t bytes = EncodedFrameBytes(frames[i]);
            const uint64_t payloadBytes = frames[i].Size();
            currentBytes_ = currentBytes_ > bytes ? (currentBytes_ - bytes) : 0;
            currentAccessUnitPayloadBytes_ = currentAccessUnitPayloadBytes_ > payloadBytes
                ? currentAccessUnitPayloadBytes_ - payloadBytes
                : 0;
            totalDropped_++;
            totalDroppedBytes_ += bytes;
            ledger_->RecordQueueDiscarded(encodingIndex_, payloadBytes);
            dropped++;
        } else {
            queue_.push(std::move(frames[i]));
        }
    }
    return dropped;
}

void FrameQueue::SetMaxSize(size_t maxSize) {
    std::lock_guard<std::mutex> lock(mutex_);
    maxSize_ = std::min(maxSize, MAX_QUEUE_SIZE);

    // Drop excess frames if needed, protecting keyframes unless above hard cap
    const size_t hardCap = std::min(maxSize_ * 2, MAX_QUEUE_SIZE);
    while (queue_.size() > maxSize_) {
        if (queue_.front().isKeyFrame && queue_.size() < hardCap) break;
        const uint64_t droppedBytes = EncodedFrameBytes(queue_.front());
        const uint64_t droppedPayloadBytes = queue_.front().Size();
        queue_.pop();
        currentBytes_ = currentBytes_ > droppedBytes ? (currentBytes_ - droppedBytes) : 0;
        currentAccessUnitPayloadBytes_ = currentAccessUnitPayloadBytes_ > droppedPayloadBytes
            ? currentAccessUnitPayloadBytes_ - droppedPayloadBytes
            : 0;
        totalDropped_++;
        totalDroppedBytes_ += droppedBytes;
        ledger_->RecordQueueDiscarded(encodingIndex_, droppedPayloadBytes);
    }
}

} // namespace nativesender

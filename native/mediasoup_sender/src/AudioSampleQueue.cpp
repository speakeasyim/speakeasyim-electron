#include "AudioSampleQueue.h"

namespace nativesender {

AudioSampleQueue::AudioSampleQueue(size_t maxSize)
    : maxSize_(std::min(maxSize, MAX_QUEUE_SIZE))
{
}

bool AudioSampleQueue::Push(AudioFrame frame) {
    std::lock_guard<std::mutex> lock(mutex_);

    bool dropped = false;
    const int64_t frameDurationUs = frame.GetDurationUs();

    // Track total samples received
    totalSamplesReceived_ += frame.samples.size();

    // Drop oldest frames if we're at capacity
    while (queue_.size() >= maxSize_) {
        currentQueuedDurationUs_ = std::max<int64_t>(
            0,
            currentQueuedDurationUs_ - queue_.front().GetDurationUs()
        );
        queue_.pop();
        totalDropped_++;
        dropped = true;
    }

    queue_.push(std::move(frame));
    totalPushed_++;
    currentQueuedDurationUs_ += frameDurationUs;
    maxQueuedDurationUs_ = std::max(maxQueuedDurationUs_, currentQueuedDurationUs_);

    cv_.notify_one();

    return !dropped;
}

std::optional<AudioFrame> AudioSampleQueue::Pop() {
    std::lock_guard<std::mutex> lock(mutex_);

    if (queue_.empty()) {
        return std::nullopt;
    }

    AudioFrame frame = std::move(queue_.front());
    currentQueuedDurationUs_ = std::max<int64_t>(
        0,
        currentQueuedDurationUs_ - frame.GetDurationUs()
    );
    queue_.pop();
    totalPopped_++;

    return frame;
}

std::optional<AudioFrame> AudioSampleQueue::PopWait(uint32_t timeoutMs) {
    std::unique_lock<std::mutex> lock(mutex_);

    if (queue_.empty()) {
        cv_.wait_for(lock, std::chrono::milliseconds(timeoutMs), [this] {
            return !queue_.empty();
        });
    }

    if (queue_.empty()) {
        return std::nullopt;
    }

    AudioFrame frame = std::move(queue_.front());
    currentQueuedDurationUs_ = std::max<int64_t>(
        0,
        currentQueuedDurationUs_ - frame.GetDurationUs()
    );
    queue_.pop();
    totalPopped_++;

    return frame;
}

void AudioSampleQueue::Clear() {
    std::lock_guard<std::mutex> lock(mutex_);

    while (!queue_.empty()) {
        currentQueuedDurationUs_ = std::max<int64_t>(
            0,
            currentQueuedDurationUs_ - queue_.front().GetDurationUs()
        );
        queue_.pop();
        totalDropped_++;
    }
}

size_t AudioSampleQueue::Size() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return queue_.size();
}

bool AudioSampleQueue::Empty() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return queue_.empty();
}

AudioSampleQueue::Stats AudioSampleQueue::GetStats() const {
    std::lock_guard<std::mutex> lock(mutex_);

    Stats stats;
    stats.currentSize = queue_.size();
    stats.maxSize = maxSize_;
    stats.totalPushed = totalPushed_;
    stats.totalPopped = totalPopped_;
    stats.totalDropped = totalDropped_;
    stats.totalSamplesReceived = totalSamplesReceived_;
    stats.currentQueuedDurationMs = static_cast<uint64_t>(std::max<int64_t>(0, currentQueuedDurationUs_) / 1000);
    stats.maxQueuedDurationMs = static_cast<uint64_t>(std::max<int64_t>(0, maxQueuedDurationUs_) / 1000);

    // Calculate age of oldest frame
    if (!queue_.empty()) {
        auto now = std::chrono::steady_clock::now();
        stats.oldestFrameAgeMs = std::chrono::duration_cast<std::chrono::milliseconds>(
            now - queue_.front().enqueueTime).count();
    } else {
        stats.oldestFrameAgeMs = -1;
    }

    return stats;
}

void AudioSampleQueue::SetMaxSize(size_t maxSize) {
    std::lock_guard<std::mutex> lock(mutex_);
    maxSize_ = std::min(maxSize, MAX_QUEUE_SIZE);

    // Drop excess frames if needed
    while (queue_.size() > maxSize_) {
        currentQueuedDurationUs_ = std::max<int64_t>(
            0,
            currentQueuedDurationUs_ - queue_.front().GetDurationUs()
        );
        queue_.pop();
        totalDropped_++;
    }
}

} // namespace nativesender

#include "NativeSinkBridge.h"

#include <utility>

namespace linuxcapture {

void NativeSinkBridge::attach(const SpeakeasyNativeSink& sink)
{
    auto copy = std::make_shared<const SpeakeasyNativeSink>(sink);
    std::lock_guard<std::mutex> lock(sinkMutex_);
    sink_ = std::move(copy);
}

void NativeSinkBridge::detach()
{
    std::lock_guard<std::mutex> lock(sinkMutex_);
    sink_.reset();
}

std::shared_ptr<const SpeakeasyNativeSink> NativeSinkBridge::snapshot() const
{
    std::lock_guard<std::mutex> lock(sinkMutex_);
    return sink_;
}

void NativeSinkBridge::recordResult(
    int32_t feedResult,
    std::atomic<uint64_t>& fed,
    std::atomic<uint64_t>& accepted,
    std::atomic<uint64_t>& rejected,
    std::atomic<uint64_t>& sinkGone)
{
    fed.fetch_add(1, std::memory_order_relaxed);
    switch (feedResult) {
        case kSpeakeasyFeedAccepted:
            accepted.fetch_add(1, std::memory_order_relaxed);
            break;
        case kSpeakeasyFeedSinkGone:
            sinkGone.fetch_add(1, std::memory_order_relaxed);
            break;
        default:
            rejected.fetch_add(1, std::memory_order_relaxed);
            break;
    }
}

void NativeSinkBridge::recordVideo(int32_t feedResult)
{
    recordResult(feedResult, videoFrames_, videoAccepted_, videoRejected_, videoSinkGone_);
}

void NativeSinkBridge::recordAudio(int32_t feedResult)
{
    recordResult(feedResult, audioFrames_, audioAccepted_, audioRejected_, audioSinkGone_);
}

void NativeSinkBridge::resetCounters()
{
    videoFrames_.store(0, std::memory_order_relaxed);
    videoAccepted_.store(0, std::memory_order_relaxed);
    videoRejected_.store(0, std::memory_order_relaxed);
    videoSinkGone_.store(0, std::memory_order_relaxed);
    audioFrames_.store(0, std::memory_order_relaxed);
    audioAccepted_.store(0, std::memory_order_relaxed);
    audioRejected_.store(0, std::memory_order_relaxed);
    audioSinkGone_.store(0, std::memory_order_relaxed);
}

NativeSinkCounters NativeSinkBridge::snapshotCounters() const
{
    NativeSinkCounters counters;
    counters.videoFrames = videoFrames_.load(std::memory_order_relaxed);
    counters.videoAccepted = videoAccepted_.load(std::memory_order_relaxed);
    counters.videoRejected = videoRejected_.load(std::memory_order_relaxed);
    counters.videoSinkGone = videoSinkGone_.load(std::memory_order_relaxed);
    counters.audioFrames = audioFrames_.load(std::memory_order_relaxed);
    counters.audioAccepted = audioAccepted_.load(std::memory_order_relaxed);
    counters.audioRejected = audioRejected_.load(std::memory_order_relaxed);
    counters.audioSinkGone = audioSinkGone_.load(std::memory_order_relaxed);
    return counters;
}

} // namespace linuxcapture

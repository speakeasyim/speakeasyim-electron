#pragma once

#include "speakeasy_native_sink_abi.h"

#include <atomic>
#include <cstdint>
#include <memory>
#include <mutex>

namespace linuxcapture {

struct NativeSinkCounters {
    uint64_t videoFrames = 0;
    uint64_t videoAccepted = 0;
    uint64_t videoRejected = 0;
    uint64_t videoSinkGone = 0;
    uint64_t audioFrames = 0;
    uint64_t audioAccepted = 0;
    uint64_t audioRejected = 0;
    uint64_t audioSinkGone = 0;
};

class NativeSinkBridge final {
public:
    NativeSinkBridge() = default;
    NativeSinkBridge(const NativeSinkBridge&) = delete;
    NativeSinkBridge& operator=(const NativeSinkBridge&) = delete;
    NativeSinkBridge(NativeSinkBridge&&) = delete;
    NativeSinkBridge& operator=(NativeSinkBridge&&) = delete;

    void attach(const SpeakeasyNativeSink& sink);
    void detach();
    std::shared_ptr<const SpeakeasyNativeSink> snapshot() const;

    void recordVideo(int32_t feedResult);
    void recordAudio(int32_t feedResult);
    void resetCounters();
    NativeSinkCounters snapshotCounters() const;

private:
    static void recordResult(
        int32_t feedResult,
        std::atomic<uint64_t>& fed,
        std::atomic<uint64_t>& accepted,
        std::atomic<uint64_t>& rejected,
        std::atomic<uint64_t>& sinkGone);

    mutable std::mutex sinkMutex_;
    std::shared_ptr<const SpeakeasyNativeSink> sink_;
    std::atomic<uint64_t> videoFrames_{0};
    std::atomic<uint64_t> videoAccepted_{0};
    std::atomic<uint64_t> videoRejected_{0};
    std::atomic<uint64_t> videoSinkGone_{0};
    std::atomic<uint64_t> audioFrames_{0};
    std::atomic<uint64_t> audioAccepted_{0};
    std::atomic<uint64_t> audioRejected_{0};
    std::atomic<uint64_t> audioSinkGone_{0};
};

} // namespace linuxcapture

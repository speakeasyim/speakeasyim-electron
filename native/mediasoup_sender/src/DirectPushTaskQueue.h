#pragma once

#include <api/task_queue/task_queue_base.h>
#include <api/task_queue/task_queue_factory.h>
#include "../../shared_abi/OwnedBoundary.h"

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <thread>

namespace nativesender {

struct DirectPushTaskQueueSnapshot {
    bool running{false};
    uint64_t startCount{0};
    uint64_t completionCount{0};
    uint64_t rejectedStartCount{0};
    uint64_t workerThreadId{0};
    int32_t workerThreadPriority{0};
};

class DirectPushTaskQueue {
public:
    using Task = std::function<void()>;
    using FailureCallback = std::function<void(std::exception_ptr)>;

    DirectPushTaskQueue();
    ~DirectPushTaskQueue();

    DirectPushTaskQueue(const DirectPushTaskQueue&) = delete;
    DirectPushTaskQueue& operator=(const DirectPushTaskQueue&) = delete;

    bool Start(Task task, FailureCallback failed);
    void Stop(Task wake);
    bool IsRunning() const;
    DirectPushTaskQueueSnapshot Snapshot() const;
    void ResetCounters();
    std::exception_ptr FailureCause() const noexcept { return failure_.Cause(); }
    std::exception_ptr SettlementFailureCause() const noexcept { return settlementFailure_.Cause(); }

private:
    static uint64_t CurrentThreadIdValue();
    static int32_t CurrentThreadPriorityValue();
    void RetainFailure(std::exception_ptr cause, const FailureCallback& failed) noexcept;
    void Complete() noexcept;

    std::unique_ptr<webrtc::TaskQueueFactory> factory_;
    std::unique_ptr<webrtc::TaskQueueBase, webrtc::TaskQueueDeleter> queue_;
    mutable OwnedSettlementMutex mutex_;
    std::condition_variable_any idleCondition_;
    RetainedOwnerFailure failure_;
    RetainedOwnerFailure settlementFailure_;
    bool running_{false};
    uint64_t startCount_{0};
    uint64_t completionCount_{0};
    uint64_t rejectedStartCount_{0};
    uint64_t workerThreadId_{0};
    int32_t workerThreadPriority_{0};
};

}

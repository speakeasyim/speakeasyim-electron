#include "DirectPushTaskQueue.h"

#include <api/task_queue/default_task_queue_factory.h>

#include <stdexcept>
#include <thread>
#include <utility>

#ifdef _WIN32
#include <windows.h>
#endif

namespace nativesender {

DirectPushTaskQueue::DirectPushTaskQueue()
    : factory_(webrtc::CreateDefaultTaskQueueFactory())
{
    if (!factory_) {
        throw std::runtime_error("Failed to create direct-push task queue factory");
    }
    queue_ = factory_->CreateTaskQueue(
        "NativeSenderDirectPush",
        webrtc::TaskQueueFactory::Priority::HIGH);
    if (!queue_) {
        throw std::runtime_error("Failed to create high-priority direct-push task queue");
    }
}

DirectPushTaskQueue::~DirectPushTaskQueue()
{
    Stop({});
    queue_.reset();
    factory_.reset();
}

bool DirectPushTaskQueue::Start(Task task, FailureCallback failed)
{
    if (!task || !failed) {
        throw std::invalid_argument("Direct-push task and failure owner must be callable");
    }

    {
        std::lock_guard<OwnedSettlementMutex> lock(mutex_);
        if (running_ || failure_.Code() != 0) {
            rejectedStartCount_++;
            return false;
        }
        running_ = true;
        startCount_++;
    }

    try {
        queue_->PostTask([this, task = std::move(task), failed]() mutable noexcept {
            RunOwnedBoundary(settlementFailure_, "direct-push-entry", [&] {
                const bool completed = RunOwnedBoundary(failure_, "direct-push-worker", [&] {
                    {
                        std::lock_guard<OwnedSettlementMutex> lock(mutex_);
                        workerThreadId_ = CurrentThreadIdValue();
                        workerThreadPriority_ = CurrentThreadPriorityValue();
                    }
                    task();
                }, OwnedBoundaryCompletion{});
                if (!completed) RetainFailure(failure_.Cause(), failed);
            }, [this](bool) noexcept { Complete(); });
        });
    } catch (...) {
        RetainFailure(std::current_exception(), failed);
        Complete();
        return false;
    }
    return true;
}

void DirectPushTaskQueue::RetainFailure(std::exception_ptr cause, const FailureCallback& failed) noexcept
{
    failure_.Retain(-1, cause);
    RunOwnedBoundary(settlementFailure_, "direct-push-failure-report", [&] {
        failed(cause);
    }, OwnedBoundaryCompletion{});
}

void DirectPushTaskQueue::Complete() noexcept
{
    {
        std::lock_guard<OwnedSettlementMutex> lock(mutex_);
        running_ = false;
        completionCount_++;
    }
    idleCondition_.notify_all();
}

void DirectPushTaskQueue::Stop(Task wake)
{
    if (wake) {
        wake();
    }
    std::unique_lock<OwnedSettlementMutex> lock(mutex_);
    idleCondition_.wait(lock, [this] { return !running_; });
}

bool DirectPushTaskQueue::IsRunning() const
{
    std::lock_guard<OwnedSettlementMutex> lock(mutex_);
    return running_;
}

DirectPushTaskQueueSnapshot DirectPushTaskQueue::Snapshot() const
{
    std::lock_guard<OwnedSettlementMutex> lock(mutex_);
    return {
        running_,
        startCount_,
        completionCount_,
        rejectedStartCount_,
        workerThreadId_,
        workerThreadPriority_
    };
}

void DirectPushTaskQueue::ResetCounters()
{
    std::lock_guard<OwnedSettlementMutex> lock(mutex_);
    if (running_) {
        throw std::logic_error("Cannot reset direct-push task queue while running");
    }
    startCount_ = 0;
    completionCount_ = 0;
    rejectedStartCount_ = 0;
    workerThreadId_ = 0;
    workerThreadPriority_ = 0;
    failure_.Reset();
    settlementFailure_.Reset();
}

uint64_t DirectPushTaskQueue::CurrentThreadIdValue()
{
#ifdef _WIN32
    return static_cast<uint64_t>(GetCurrentThreadId());
#else
    return static_cast<uint64_t>(std::hash<std::thread::id>{}(std::this_thread::get_id()));
#endif
}

int32_t DirectPushTaskQueue::CurrentThreadPriorityValue()
{
#ifdef _WIN32
    return static_cast<int32_t>(GetThreadPriority(GetCurrentThread()));
#else
    return 0;
#endif
}

}

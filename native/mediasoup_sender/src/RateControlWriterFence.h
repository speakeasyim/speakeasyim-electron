#pragma once

#include <condition_variable>
#include <cstdint>
#include <mutex>
#include <stdexcept>

namespace nativesender {

struct RateControlWriterFenceSnapshot {
    bool fenceClosed{false};
    uint64_t admitted{0};
    uint64_t drained{0};
    uint64_t rejected{0};
    uint64_t inFlight{0};
};

class RateControlWriterFence {
public:
    class Admission {
    public:
        Admission() = default;
        explicit Admission(RateControlWriterFence* owner) : owner_(owner) {}
        Admission(const Admission&) = delete;
        Admission& operator=(const Admission&) = delete;
        Admission(Admission&& other) noexcept : owner_(other.owner_) { other.owner_ = nullptr; }
        Admission& operator=(Admission&& other) noexcept
        {
            if (this != &other) {
                Release();
                owner_ = other.owner_;
                other.owner_ = nullptr;
            }
            return *this;
        }
        ~Admission() { Release(); }
        explicit operator bool() const { return owner_ != nullptr; }

    private:
        void Release()
        {
            if (owner_) {
                owner_->DrainOne();
                owner_ = nullptr;
            }
        }
        RateControlWriterFence* owner_{nullptr};
    };

    Admission TryAdmit()
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (closed_) {
            rejected_ += 1;
            return {};
        }
        admitted_ += 1;
        inFlight_ += 1;
        return Admission(this);
    }

    RateControlWriterFenceSnapshot CloseAndDrain()
    {
        std::unique_lock<std::mutex> lock(mutex_);
        closed_ = true;
        drainedCondition_.wait(lock, [this] { return inFlight_ == 0; });
        return SnapshotLocked();
    }

    RateControlWriterFenceSnapshot Snapshot() const
    {
        std::lock_guard<std::mutex> lock(mutex_);
        return SnapshotLocked();
    }

    void Reset()
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (inFlight_ != 0) {
            throw std::logic_error("Cannot reset rate-control writer fence with in-flight writers");
        }
        closed_ = false;
        admitted_ = 0;
        drained_ = 0;
        rejected_ = 0;
        inFlight_ = 0;
    }

private:
    void DrainOne()
    {
        std::lock_guard<std::mutex> lock(mutex_);
        inFlight_ -= 1;
        drained_ += 1;
        if (inFlight_ == 0) drainedCondition_.notify_all();
    }

    RateControlWriterFenceSnapshot SnapshotLocked() const
    {
        return {closed_, admitted_, drained_, rejected_, inFlight_};
    }

    mutable std::mutex mutex_;
    std::condition_variable drainedCondition_;
    bool closed_{false};
    uint64_t admitted_{0};
    uint64_t drained_{0};
    uint64_t rejected_{0};
    uint64_t inFlight_{0};
};

}

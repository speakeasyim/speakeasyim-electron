#pragma once

#include <atomic>
#include <cstdint>
#include <exception>
#include <thread>
#include <utility>

class RetainedOwnerFailure final {
public:
    void Reset() noexcept {
        Lock();
        m_code = 0;
        auto retiredCause = std::move(m_cause);
        m_lock.clear(std::memory_order_release);
        retiredCause = nullptr;
    }

    bool Retain(int32_t code, std::exception_ptr cause = {}) noexcept {
        Lock();
        const bool first = m_code == 0;
        if (first) m_code = code;
        if (!m_cause) m_cause = std::move(cause);
        m_lock.clear(std::memory_order_release);
        return first;
    }

    int32_t Code() const noexcept {
        Lock();
        const auto code = m_code;
        m_lock.clear(std::memory_order_release);
        return code;
    }

    std::exception_ptr Cause() const noexcept {
        Lock();
        auto cause = m_cause;
        m_lock.clear(std::memory_order_release);
        return cause;
    }

private:
    void Lock() const noexcept {
        while (m_lock.test_and_set(std::memory_order_acquire)) std::this_thread::yield();
    }

    mutable std::atomic_flag m_lock = ATOMIC_FLAG_INIT;
    int32_t m_code = 0;
    std::exception_ptr m_cause;
};

#pragma once

#include "RetainedOwnerFailure.h"
#include <cstddef>
#include <cstdint>
#include <type_traits>
#include <utility>
#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <winsock2.h>
#include <windows.h>
#else
#include <unistd.h>
#endif

class OwnedSettlementMutex final {
public:
    void lock() noexcept {
        while (locked_.test_and_set(std::memory_order_acquire)) std::this_thread::yield();
    }
    void unlock() noexcept { locked_.clear(std::memory_order_release); }
private:
    std::atomic_flag locked_ = ATOMIC_FLAG_INIT;
};

inline void WriteOwnedBoundaryFailure(const char* stage, int32_t code) noexcept {
    char buffer[256];
    size_t used = 0;
    const auto append = [&](const char* text) noexcept {
        for (size_t index = 0; text[index] && used < sizeof(buffer) - 12; ++index) buffer[used++] = text[index];
    };
    append("[NativeOwnedBoundaryFailure] stage=");
    append(stage);
    append(" code=0x");
    constexpr char digits[] = "0123456789ABCDEF";
    for (int shift = 28; shift >= 0; shift -= 4) buffer[used++] = digits[(static_cast<uint32_t>(code) >> shift) & 15];
    buffer[used++] = '\n';
#ifdef _WIN32
    DWORD written = 0;
    if (!WriteFile(GetStdHandle(STD_ERROR_HANDLE), buffer, static_cast<DWORD>(used), &written, nullptr)) {
        OutputDebugStringA("Native owned boundary failed; stderr unavailable\n");
    }
#else
    const auto written = ::write(STDERR_FILENO, buffer, used);
    (void)written;
#endif
}

struct OwnedBoundaryCompletion final {
    void operator()(bool) const noexcept {}
};

template <typename Work, typename Settlement>
bool RunOwnedBoundary(RetainedOwnerFailure& owner, const char* stage, Work&& work, Settlement&& settle) noexcept {
    static_assert(std::is_nothrow_invocable_v<Settlement&, bool>);
    try {
        std::forward<Work>(work)();
        std::forward<Settlement>(settle)(true);
        return true;
    } catch (...) {
        owner.Retain(-1, std::current_exception());
        WriteOwnedBoundaryFailure(stage, owner.Code());
        std::forward<Settlement>(settle)(false);
        return false;
    }
}

template <typename Work, typename Settlement, typename FailureResult>
auto RunOwnedBoundary(RetainedOwnerFailure& owner, const char* stage, Work&& work, Settlement&& settle,
    FailureResult&& failureResult) noexcept -> std::invoke_result_t<Work&> {
    using Result = std::invoke_result_t<Work&>;
    static_assert(std::is_nothrow_invocable_v<Settlement&, bool>);
    static_assert(std::is_nothrow_invocable_r_v<Result, FailureResult&>);
    struct Completion final {
        Settlement& settlement;
        int exceptions = std::uncaught_exceptions();
        ~Completion() noexcept {
            if (std::uncaught_exceptions() == exceptions) settlement(true);
        }
    };
    try {
        Completion completion{settle};
        return std::forward<Work>(work)();
    } catch (...) {
        owner.Retain(-1, std::current_exception());
        WriteOwnedBoundaryFailure(stage, owner.Code());
        std::forward<Settlement>(settle)(false);
        return std::forward<FailureResult>(failureResult)();
    }
}

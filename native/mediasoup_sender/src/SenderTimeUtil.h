#pragma once

#include <chrono>
#include <cstdint>

namespace nativesender {

inline int64_t GetSteadyTimeUs()
{
    return std::chrono::duration_cast<std::chrono::microseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count();
}

} // namespace nativesender

#pragma once
#include <cstdint>
#include <limits>
#include <stdexcept>

namespace util {
inline void ValidateQpcFrequency(int64_t frequency)
{
    if (frequency <= 0 || frequency > (std::numeric_limits<int64_t>::max)() / 10000000) {
        throw std::invalid_argument("QPC frequency is outside the supported integer conversion domain");
    }
}

inline int64_t QpcDeltaToHns(int64_t delta, int64_t frequency)
{
    ValidateQpcFrequency(frequency);
    if (delta < 0) throw std::invalid_argument("QPC delta must be nonnegative");
    constexpr int64_t scale = 10000000;
    constexpr int64_t maximum = (std::numeric_limits<int64_t>::max)();
    const int64_t seconds = delta / frequency;
    const int64_t remainderHns = (delta % frequency) * scale / frequency;
    if (seconds > maximum / scale) throw std::overflow_error("QPC duration is unrepresentable");
    const int64_t wholeHns = seconds * scale;
    if (remainderHns > maximum - wholeHns) throw std::overflow_error("QPC duration is unrepresentable");
    return wholeHns + remainderHns;
}
}

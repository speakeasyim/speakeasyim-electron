#pragma once

#include <cstdint>

namespace mediaSession {

inline bool AdmitEncoderInput(
    int64_t timestamp,
    int64_t cadence,
    int64_t& nextInputDueTimestamp) noexcept {
    if (cadence <= 0) {
        return true;
    }
    if (nextInputDueTimestamp > 0 && timestamp < nextInputDueTimestamp) {
        return false;
    }
    if (nextInputDueTimestamp <= 0) {
        nextInputDueTimestamp = timestamp;
    }
    do {
        nextInputDueTimestamp += cadence;
    } while (nextInputDueTimestamp <= timestamp);
    return true;
}

}

#pragma once

#include <cstdint>

namespace wgcCapture {

enum class CallbackSilenceAction {
    None,
    NotifyStalled,
    RecoverSession
};

class FrameCallbackRecoveryPolicy final {
public:
    static constexpr int64_t SilenceThresholdMs = 5000;
    static constexpr uint32_t HealthyCallbacksToArm = 30;

    bool ObserveCallback() {
        const bool recovered = stalled_;
        stalled_ = false;
        if (healthyCallbacks_ < HealthyCallbacksToArm) ++healthyCallbacks_;
        if (healthyCallbacks_ == HealthyCallbacksToArm) armed_ = true;
        return recovered;
    }

    CallbackSilenceAction ObserveSilence(int64_t silenceMs) {
        if (silenceMs < SilenceThresholdMs || stalled_) return CallbackSilenceAction::None;
        stalled_ = true;
        if (!armed_) return CallbackSilenceAction::NotifyStalled;
        armed_ = false;
        healthyCallbacks_ = 0;
        return CallbackSilenceAction::RecoverSession;
    }

private:
    uint32_t healthyCallbacks_ = 0;
    bool armed_ = false;
    bool stalled_ = false;
};

}

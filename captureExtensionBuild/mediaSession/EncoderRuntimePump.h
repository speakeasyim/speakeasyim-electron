#pragma once

#include "EncoderRuntime.h"
#include <string_view>

class MediaSessionManager;

namespace mediaSession {

class MediaFoundationOutput;

class EncoderRuntimePump final {
public:
    using Runtime = EncoderRuntime;
    enum class OutputAdmission { Synchronous, HaveOutputEvent };

    EncoderRuntimePump(
        ::MediaSessionManager& owner,
        MediaFoundationOutput& output) noexcept
        : m_owner(owner), m_output(output) {}

    static HRESULT ProcessInput(Runtime& runtime, IMFSample* sample);
    static void RecordSampleBoundary(Runtime& runtime, captureBoundary::Stage stage, IMFSample* sample,
        int64_t observedAtUs, int64_t elapsedUs = 0, int32_t result = 0);
    HRESULT PumpEvents(Runtime& runtime, std::string_view context);
    HRESULT HandleEvent(Runtime& runtime, IMFMediaEvent* event, std::string_view context);
    HRESULT DrainOutput(Runtime& runtime, std::string_view context,
        OutputAdmission admission = OutputAdmission::Synchronous);
    HRESULT ArmBeginGetEvent(Runtime& runtime);
    HRESULT QueueOutput(Runtime& runtime, EncoderOutputDelivery delivery);
    RetirementResult SettleOutput(Runtime& runtime, RetirementDeadline deadline);

    HRESULT Start(Runtime& runtime) noexcept;
    RetirementResult Settle(Runtime& runtime, RetirementDeadline deadline);

    bool TryConsumeNeedInput(Runtime& runtime) noexcept;
    void RestoreNeedInput(Runtime& runtime) noexcept;

    HRESULT QueuePendingSample(
        Runtime& runtime,
        IMFSample* sample,
        ID3D11Texture2D* surface,
        LONGLONG timestamp,
        LONGLONG duration,
        std::string_view context);
    HRESULT TrySubmitPendingSample(Runtime& runtime, std::string_view context);

private:
    void ReleaseDeferredTextureSlot(Runtime& runtime, int slotIndex) noexcept;

    ::MediaSessionManager& m_owner;
    MediaFoundationOutput& m_output;
};

} // namespace mediaSession

#pragma once

#include <mfapi.h>
#include <mftransform.h>
#include <winrt/base.h>

#include <atomic>
#include <mutex>

namespace mediaSession {

class MediaFoundationOutput;

class AudioEncoderPipeline final {
public:
    explicit AudioEncoderPipeline(MediaFoundationOutput& output) noexcept
        : m_output(output) {}
    ~AudioEncoderPipeline();

    AudioEncoderPipeline(const AudioEncoderPipeline&) = delete;
    AudioEncoderPipeline& operator=(const AudioEncoderPipeline&) = delete;

    void SetEnabled(bool enabled) noexcept { m_enabled = enabled; }
    HRESULT Configure();
    HRESULT ProcessSample(const BYTE* audioData, UINT32 bufferSize, LONGLONG timestamp);
    HRESULT Shutdown();
    void FenceRetirement() noexcept;

private:
    HRESULT ShutdownLocked();
    HRESULT DrainOutput();

    static constexpr UINT32 kSamplesPerSecond = 44100;
    static constexpr UINT32 kBitsPerSample = 16;
    static constexpr UINT32 kChannels = 2;

    MediaFoundationOutput& m_output;
    std::mutex m_lifecycleMutex;
    winrt::com_ptr<IMFTransform> m_encoderMft;
    winrt::com_ptr<IMFMediaType> m_inputType;
    bool m_enabled = true;
    std::atomic<bool> m_retired{false};
    std::atomic<bool> m_stopping{false};
};

} // namespace mediaSession

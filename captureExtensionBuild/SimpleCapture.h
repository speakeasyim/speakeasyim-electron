#pragma once

#include <napi.h>

#include <Audioclient.h>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <d3d11.h>
#include <memory>
#include <mutex>
#include <vector>
#include <windows.h>
#include <thread>
#include <winrt/base.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>

#include "BgraToNv12Converter.h"
#include "CaptureDeviceLoss.h"

#include "CaptureSetupParser.h"
#include "CaptureBoundaryEvidence.h"
#include "D3DImmediateContextGate.h"
#include "InMemoryByteStream.h"
#include "LoopbackCapture.h"
#include "MediaSessionManager.h"
#include "mediaSession/AudioEncoderPipeline.h"
#include "mediaSession/MediaFoundationOutput.h"

inline constexpr std::chrono::milliseconds kCaptureRetirementDeadline{4000};

class WgcCaptureSession;

class SimpleCapture
{
public:
    enum class GpuSyncMode
    {
        None = 0,
        Flush = 1,
        EventQuery = 2
    };

    enum class SampleTimingMode
    {
        QpcDelta = 0,
        FixedStep = 1,
        QpcTimeFixedDuration = 2
    };

    explicit SimpleCapture(
        winrt::Windows::Graphics::DirectX::Direct3D11::IDirect3DDevice const& device);
    ~SimpleCapture();

    void StartCapture(
        winrt::Windows::Graphics::Capture::GraphicsCaptureItem const& item,
        winrt::Windows::Graphics::DirectX::DirectXPixelFormat pixelFormat,
        HWND sourceHwnd,
        const std::vector<DWORD>& processIds,
        const AudioCaptureOptions& audioOptions);
    void Close();
    void FenceRetirement() noexcept;
    HRESULT Retire(mediaSession::RetirementDeadline deadline);
    uint64_t Identity() const noexcept { return m_identity; }
    std::shared_ptr<CaptureDeviceLoss> DeviceLoss() const noexcept { return m_deviceLoss; }
    KeyframeRequestOutcome RequestNativeKeyframe();

    static void* CreateRetirementEnvironment(Napi::Env env);
    static Napi::Value CaptureSetup(const Napi::CallbackInfo& info);
    static uint64_t ActiveCaptureIdentity() noexcept;
    static Napi::Value StopCapture(const Napi::CallbackInfo& info);
    static Napi::Value AwaitCaptureRetirement(const Napi::CallbackInfo& info);
    static Napi::Value IsCapturingStatic(const Napi::CallbackInfo& info);
    static Napi::Value ForceKeyframeStatic(const Napi::CallbackInfo& info);
    static Napi::Value GetNextFragment(const Napi::CallbackInfo& info);
    static Napi::Value GetInitializationSegment(const Napi::CallbackInfo& info);


    static void SetEncoderParams(const VideoEncoderParams& params);
    std::vector<uint8_t> GetInitializationSegmentData() const;

private:
    HRESULT PrepareAudio(const AudioCaptureOptions& audioOptions);
    HRESULT StartAudio(
        const AudioCaptureOptions& audioOptions,
        const std::vector<DWORD>& processIds,
        LONGLONG globalBaseTimeQpc);
    void ConfigureSampleTiming(uint32_t targetFps);
    void ResetConverterForResize();
    HRESULT ConvertAndSubmitBgraFrame(
        winrt::com_ptr<ID3D11Texture2D> const& bgraTexture,
        bool syntheticRepeat,
        UINT targetNv12Width,
        UINT targetNv12Height,
        std::chrono::high_resolution_clock::time_point start, captureBoundary::Context context);
    void ApplyGpuSyncProbe();
    void FenceFailedCaptureStart() noexcept;
    void HandleDeviceLoss(const CaptureDeviceLossOutcome& outcome);

    winrt::Windows::Graphics::DirectX::Direct3D11::IDirect3DDevice m_device{nullptr};
    winrt::com_ptr<ID3D11Device> m_d3dDevice{nullptr};
    std::shared_ptr<D3DImmediateContextGate> m_contextGate;
    std::shared_ptr<CaptureDeviceLoss> m_deviceLoss;
    std::unique_ptr<BgraToNv12Converter> m_converter;
    std::unique_ptr<WgcCaptureSession> m_wgcSession;
    std::atomic<bool> m_closed{false};
    bool m_retired = false;
    uint64_t m_identity = 0;
    winrt::com_ptr<ID3D11Texture2D> m_yTexture;
    winrt::com_ptr<ID3D11Texture2D> m_uvTexture;

    std::mutex m_conversionMutex;
    std::mutex m_submitMutex;
    std::condition_variable m_submitCv;
    uint64_t m_submitTicketCounter = 0;
    uint64_t m_submitServing = 0;
    winrt::com_ptr<ID3D11Texture2D> m_yStagingTexture{nullptr};
    winrt::com_ptr<ID3D11Texture2D> m_uvStagingTexture{nullptr};
    LONGLONG m_rtStart = 0;
    double m_durationAccumulator = 0.0;
    LONGLONG m_baseTime = 0;
    LONGLONG m_prevSubmittedSampleTime = 0;
    LONGLONG m_prevCaptureSampleTime = 0;
    LONGLONG m_nextFixedSampleTime = 0;
    LONGLONG m_targetFrameDurationHns = 166667;
    UINT32 m_sampleTimingFps = 120;
    LARGE_INTEGER m_qpcFreq{};
    LONGLONG m_globalBaseTimeQPC = 0;
    std::chrono::high_resolution_clock::time_point m_baseTimeChrono;
    int m_diagFrameLogCounter = 0;

    GpuSyncMode m_gpuSyncMode = GpuSyncMode::None;
    BgraToNv12Converter::EncoderInputMode m_encoderInputMode =
        BgraToNv12Converter::EncoderInputMode::Direct;
    SampleTimingMode m_sampleTimingMode = SampleTimingMode::QpcDelta;
    winrt::com_ptr<ID3D11Query> m_nv12ReadyQuery;
    UINT m_requestedOutputWidth = 0;
    UINT m_requestedOutputHeight = 0;
    bool m_forceOutputSize = false;

    winrt::com_ptr<IAudioClient> m_audioClient;
    wil::com_ptr_nothrow<CLoopbackCapture> m_loopbackCapture;
    mediaSession::MediaFoundationOutput m_mediaFoundationOutput;
    mediaSession::AudioEncoderPipeline m_audioPipeline{m_mediaFoundationOutput};
    winrt::com_ptr<MediaSessionManager> m_mediaSessionManager;

    int m_writeBufferIndex = 0;
    int m_displayBufferIndex = 0;
    bool m_newFrameAvailable = false;
    std::condition_variable m_frameCV;

    static VideoEncoderParams s_encoderParams;
    static std::mutex s_encoderParamsMutex;
};

struct CaptureRetirementReceipt {
    mediaSession::RetirementResult result;
    bool pending = false;
    uint64_t identity = 0;
    const char* code = nullptr;
};

class CaptureRetirementJob final {
public:
    explicit CaptureRetirementJob(std::unique_ptr<SimpleCapture> capture);
    ~CaptureRetirementJob();
    CaptureRetirementReceipt WaitForPublic();
    CaptureRetirementReceipt AwaitSettlement();
    bool CanReplace();
private:
    CaptureRetirementReceipt Receipt() const;
    std::unique_ptr<SimpleCapture> capture;
    std::shared_ptr<CaptureDeviceLoss> deviceLoss;
    mediaSession::RetirementDeadline deadline;
    RetainedOwnerFailure boundaryFailure;
    std::thread worker;
    OwnedSettlementMutex mutex;
    std::condition_variable_any changed;
    bool settled = false;
    bool publicFailed = false;
    HRESULT failure = S_OK;
    uint64_t identity = 0;
};

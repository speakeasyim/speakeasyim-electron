#pragma once
#include "../native/shared_abi/OwnedBoundary.h"

#include "CaptureSetupParser.h"
#include "CaptureBoundaryEvidence.h"
#include "WgcFrameCallbackRecoveryPolicy.h"
#include "D3DImmediateContextGate.h"
#include "CaptureDeviceLoss.h"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstddef>
#include <d3d11.h>
#include <functional>
#include <exception>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>
#include <windows.h>
#include <winrt/base.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>

class WgcStartupError final : public std::exception {
public:
    WgcStartupError(std::string stage, HRESULT hresult) noexcept;
    const char* what() const noexcept override;
    const std::string& Stage() const noexcept;
    HRESULT Hresult() const noexcept;

private:
    std::string m_stage;
    HRESULT m_hresult;
};

class WgcCaptureSession final {
public:
    struct Config {
        winrt::Windows::Graphics::DirectX::Direct3D11::IDirect3DDevice device{nullptr};
        winrt::com_ptr<ID3D11Device> d3dDevice;
        std::shared_ptr<D3DImmediateContextGate> contextGate;
        std::shared_ptr<CaptureDeviceLoss> deviceLoss;
        winrt::Windows::Graphics::Capture::GraphicsCaptureItem item{nullptr};
        winrt::Windows::Graphics::DirectX::DirectXPixelFormat pixelFormat{};
        HWND sourceHwnd = nullptr;
        UINT requestedOutputWidth = 0;
        UINT requestedOutputHeight = 0;
        bool forceOutputSize = false;
        uint32_t targetFps = 120;
    };

    struct Collaborators {
        std::function<HRESULT(const AudioCaptureOptions&)> prepareAudio;
        std::function<HRESULT(UINT, UINT)> createTopology;
        std::function<HRESULT()> configureAudio;
        std::function<HRESULT()> startMediaSession;
        std::function<HRESULT(const AudioCaptureOptions&, const std::vector<DWORD>&, LONGLONG)> startAudio;
        std::function<void(uint32_t)> configureSampleTiming;
        std::function<void()> resetConverterForResize;
        std::function<HRESULT(
            winrt::com_ptr<ID3D11Texture2D> const&,
            bool,
            UINT,
            UINT,
            std::chrono::high_resolution_clock::time_point, captureBoundary::Context)> submitFrame;
        std::function<bool()> hasPendingKeyframeRequest;
        std::function<void()> requestKeyframe;
        std::function<bool()> primaryOutputStalled;
        std::function<void()> fenceFailedStart;
    };

    WgcCaptureSession(Config config, Collaborators collaborators);
    ~WgcCaptureSession();

    WgcCaptureSession(const WgcCaptureSession&) = delete;
    WgcCaptureSession& operator=(const WgcCaptureSession&) = delete;
    WgcCaptureSession(WgcCaptureSession&&) = delete;
    WgcCaptureSession& operator=(WgcCaptureSession&&) = delete;

    void Start(const std::vector<DWORD>& processIds, const AudioCaptureOptions& audioOptions);
    bool IsCapturing() const noexcept;
    void FenceRetirement() noexcept;
    HRESULT Close() noexcept;

private:
    void RunCaptureThread(std::vector<DWORD> processIds, AudioCaptureOptions audioOptions) noexcept;
    void RunCaptureThreadBody(const std::vector<DWORD>& processIds, const AudioCaptureOptions& audioOptions);
    void MarkThreadReadyForTeardown(bool waitForOwner) noexcept;
    void RecordStartupFailure(const char* stage, HRESULT hresult) noexcept;
    WgcStartupError StartupError() const;
    void FailCapture() noexcept;
    void FenceFrameCallbacks() noexcept;
    void SettleFrameCallbacks() noexcept;
    void RevokeFrameArrived() noexcept;
    void CloseCaptureSession() noexcept;
    void CloseFramePool() noexcept;
    bool CreateFramePoolAndSession(
        const winrt::Windows::Graphics::SizeInt32& poolSize,
        const char* reason);
    void ConfigureCaptureSessionTiming();
    captureBoundary::Context PoolBoundaryContext() const;
    void StartCaptureSession();
    bool ConsumeStartupFrameSize(winrt::Windows::Graphics::SizeInt32& size);
    bool IsValidStartupCaptureSize(
        const winrt::Windows::Graphics::SizeInt32& size,
        std::string* reason = nullptr) const;
    void OnFrameArrived(
        winrt::Windows::Graphics::Capture::Direct3D11CaptureFramePool const& sender,
        winrt::Windows::Foundation::IInspectable const& args, uint64_t poolGeneration);
    void ProcessFrameArrived(
        winrt::Windows::Graphics::Capture::Direct3D11CaptureFramePool const& sender, captureBoundary::Context context, int64_t callbackAtUs);
    void NotifyResizeLifecycleState(const char* state, UINT width, UINT height, const std::string& reason);
    void BeginResizeLifecycle(UINT width, UINT height, const std::string& reason);
    void EndResizeLifecycle(UINT width, UINT height, const std::string& reason);
    void UpdateLastBgraFrameCache(winrt::com_ptr<ID3D11Texture2D> const& bgraTexture);
    bool TrySeedColdStartFrame(bool allowDuringResizeLifecycle = false);
    void MaybeSubmitStaticContentFrame(int64_t nowMs);
    bool RecoverFramePoolAndSessionAfterCallbackSilence(int64_t nowMs) noexcept;
    HRESULT SubmitFrame(
        winrt::com_ptr<ID3D11Texture2D> const& bgraTexture,
        bool syntheticRepeat,
        std::unique_lock<std::mutex>& captureLock,
        std::chrono::high_resolution_clock::time_point start, captureBoundary::Context context);

    static constexpr int kMinRuntimeDimension = 64;
    static constexpr int64_t kColdStartSeedDelayMs = 700;
    static constexpr int64_t kColdStartSeedRetryMs = 1000;
    static constexpr int kColdStartSeedMaxAttempts = 5;
    static constexpr int64_t kStaticContentRepeatSilenceMs = 1000;
    static constexpr uint32_t kEncoderWarmupMinFrames = 8;
    static constexpr int64_t kStaticContentRepeatMinIntervalMs = 500;
    static constexpr int64_t kKeyframeRepeatIntervalMs = 100;
    static constexpr int64_t kResizeLifecycleTimeoutMs = 1500;
    static constexpr uint32_t kMaxPrimaryStallRecoveries = 1;

    struct FrameCallbackLifetime;
    std::shared_ptr<FrameCallbackLifetime> m_frameCallbacks;
    Config m_config;
    Collaborators m_collaborators;
    winrt::Windows::Graphics::Capture::Direct3D11CaptureFramePool m_framePool{nullptr};
    winrt::event_token m_frameArrivedToken{};
    winrt::Windows::Graphics::Capture::GraphicsCaptureSession m_session{nullptr};
    winrt::Windows::Graphics::SizeInt32 m_lastSize{};
    RetainedOwnerFailure m_boundaryFailure;
    std::thread m_captureThread;
    std::atomic<bool> m_startAccepted{false};
    std::atomic<bool> m_captureStarted{false};
    std::atomic<bool> m_waitingForValidSize{false};
    std::atomic<bool> m_startupFrameSizeReady{false};
    std::atomic<int> m_startupFrameWidth{0};
    std::atomic<int> m_startupFrameHeight{0};
    std::atomic<bool> m_stopCapture{false};
    std::atomic<bool> m_captureFailed{false};
    std::atomic<bool> m_closeRequested{false};
    std::atomic<bool> m_closed{false};
    std::atomic<HRESULT> m_retirementError{S_OK};
    OwnedSettlementMutex m_threadStateMutex;
    std::condition_variable_any m_threadStateCv;
    bool m_threadReadyForTeardown = false;
    bool m_resourcesClosed = false;
    mutable OwnedSettlementMutex m_startupErrorMutex;
    const char* m_startupFailureStage = nullptr;
    HRESULT m_startupFailureHresult = E_FAIL;

    std::mutex m_captureMutex;
    winrt::com_ptr<ID3D11Texture2D> m_lastBgraFrameCache;
    UINT m_lastBgraCacheWidth = 0;
    UINT m_lastBgraCacheHeight = 0;
    uint64_t m_boundaryEpoch = 0;
    captureBoundary::Context m_cachedBoundaryContext;
    std::atomic<uint64_t> m_poolGeneration{0};
    captureBoundary::Context m_lastCallbackContext;
    int64_t m_lastCallbackQpcUs = 0;
    std::atomic<bool> m_everReceivedFrame{false};
    int m_coldStartSeedAttempts = 0;
    int64_t m_lastColdStartSeedAttemptMs = 0;
    int64_t m_lastSyntheticSubmitMs = 0;
    uint32_t m_keyframeRepeatBudget = 0;
    std::atomic<uint32_t> m_frameCount{0};
    int m_diagFrameCounter = 0;
    std::chrono::high_resolution_clock::time_point m_diagLastLog = std::chrono::high_resolution_clock::now();
    std::chrono::high_resolution_clock::time_point m_diagLastFrameTime = std::chrono::high_resolution_clock::now();
    int64_t m_diagMaxInterFrameGapUs = 0;
    int m_diagLargeGapCount = 0;
    uint64_t m_startupProbeInvalidFrameCount = 0;
    std::atomic<int64_t> m_lastFrameArrivedMs{0};
    wgcCapture::FrameCallbackRecoveryPolicy m_frameCallbackRecoveryPolicy;
    std::atomic<bool> m_ignoreRequestedOutputSize{false};
    bool m_resizeLifecycleActive = false;
    UINT m_resizeLifecycleWidth = 0;
    UINT m_resizeLifecycleHeight = 0;
    std::string m_resizeLifecycleReason;
    int64_t m_resizeLifecycleStartedMs = 0;
    uint32_t m_primaryStallRecoveryCount = 0;
    bool m_primaryStallUnrecoveredNotified = false;
};

#include "pch.h"
#include "WgcCaptureSession.h"

WgcStartupError::WgcStartupError(std::string stage, HRESULT hresult) noexcept
    : m_stage(std::move(stage)), m_hresult(hresult)
{
}

const char* WgcStartupError::what() const noexcept
{
    return "WGC capture start failed";
}

const std::string& WgcStartupError::Stage() const noexcept
{
    return m_stage;
}

HRESULT WgcStartupError::Hresult() const noexcept
{
    return m_hresult;
}

#include "CaptureLifecycleNotifier.h"
#include "CaptureMetrics.h"
#include "CaptureOutputSizing.h"
#include "debug_log.h"
#include "util.h"

#include <algorithm>
#include <stdexcept>
#include <optional>
#include <utility>

namespace winrt
{
    using namespace Windows::Foundation;
    using namespace Windows::Graphics;
    using namespace Windows::Graphics::Capture;
    using namespace Windows::Graphics::DirectX;
    using namespace Windows::Graphics::DirectX::Direct3D11;
}

namespace {

constexpr int kMinimumRuntimeDimension = 64;

int AlignEvenNonNegative(int value)
{
    return value > 0 ? ((value + 1) & ~1) : 0;
}

winrt::Windows::Graphics::SizeInt32 MakePositiveEvenSize(int width, int height)
{
    return {
        std::max(2, AlignEvenNonNegative(width)),
        std::max(2, AlignEvenNonNegative(height))
    };
}

winrt::Windows::Graphics::SizeInt32 ResolveStartupProbeFramePoolSize(
    HWND sourceHwnd,
    const winrt::Windows::Graphics::SizeInt32& itemSize)
{
    const int itemWidth = AlignEvenNonNegative(itemSize.Width);
    const int itemHeight = AlignEvenNonNegative(itemSize.Height);
    if (itemWidth > 0 && itemHeight > 0) {
        return MakePositiveEvenSize(itemWidth, itemHeight);
    }

    if (sourceHwnd && IsWindow(sourceHwnd)) {
        WINDOWPLACEMENT placement = {};
        placement.length = sizeof(WINDOWPLACEMENT);
        if (GetWindowPlacement(sourceHwnd, &placement)) {
            const int normalWidth = placement.rcNormalPosition.right - placement.rcNormalPosition.left;
            const int normalHeight = placement.rcNormalPosition.bottom - placement.rcNormalPosition.top;
            if (normalWidth > 0 && normalHeight > 0) {
                return MakePositiveEvenSize(normalWidth, normalHeight);
            }
        }

        RECT windowRect = {};
        if (GetWindowRect(sourceHwnd, &windowRect)) {
            const int windowWidth = windowRect.right - windowRect.left;
            const int windowHeight = windowRect.bottom - windowRect.top;
            if (windowWidth > 0 && windowHeight > 0) {
                return MakePositiveEvenSize(windowWidth, windowHeight);
            }
        }
    }

    return {kMinimumRuntimeDimension, kMinimumRuntimeDimension};
}

bool RequestedOutputSizeLooksLikePlaceholder(UINT requestedWidth, UINT requestedHeight)
{
    return (requestedWidth > 0 && requestedWidth < kMinimumRuntimeDimension) ||
           (requestedHeight > 0 && requestedHeight < kMinimumRuntimeDimension);
}

int64_t SteadyNowMs()
{
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count();
}

} // namespace

struct WgcCaptureSession::FrameCallbackLifetime {
    explicit FrameCallbackLifetime(WgcCaptureSession* owner) : owner(owner) {}
    OwnedSettlementMutex mutex;
    std::condition_variable_any settled;
    RetainedOwnerFailure failure;
    WgcCaptureSession* owner;
    bool accepting = true;
    size_t active = 0;
    struct Admission {
        explicit Admission(std::shared_ptr<FrameCallbackLifetime> lifetime) : lifetime(std::move(lifetime)) {
            std::lock_guard<OwnedSettlementMutex> lock(this->lifetime->mutex);
            if (this->lifetime->accepting) {
                owner = this->lifetime->owner;
                ++this->lifetime->active;
            }
        }
        ~Admission() {
            if (!owner) return;
            {
                std::lock_guard<OwnedSettlementMutex> lock(lifetime->mutex);
                --lifetime->active;
            }
            lifetime->settled.notify_all();
        }
        Admission(const Admission&) = delete;
        Admission& operator=(const Admission&) = delete;
        std::shared_ptr<FrameCallbackLifetime> lifetime;
        WgcCaptureSession* owner = nullptr;
    };
};


WgcCaptureSession::WgcCaptureSession(Config config, Collaborators collaborators)
    : m_frameCallbacks(std::make_shared<FrameCallbackLifetime>(this)),
      m_config(std::move(config)),
      m_collaborators(std::move(collaborators))
{
    m_boundaryEpoch = CaptureMetrics::GetInstance().BoundaryEvidence().Epoch();
    if (!m_config.deviceLoss || !m_config.device || !m_config.d3dDevice || !m_config.contextGate ||
        !m_config.contextGate->IsReady() || !m_config.item) {
        throw std::invalid_argument("WgcCaptureSession requires WGC and D3D resources.");
    }
    if (!m_collaborators.prepareAudio || !m_collaborators.createTopology ||
        !m_collaborators.configureAudio ||
        !m_collaborators.startMediaSession || !m_collaborators.startAudio ||
        !m_collaborators.configureSampleTiming || !m_collaborators.resetConverterForResize ||
        !m_collaborators.submitFrame || !m_collaborators.hasPendingKeyframeRequest ||
        !m_collaborators.requestKeyframe || !m_collaborators.primaryOutputStalled ||
        !m_collaborators.fenceFailedStart) {
        throw std::invalid_argument("WgcCaptureSession requires every collaborator callback.");
    }

    m_lastSize = m_config.item.Size();
    m_lastSize.Width = AlignEvenNonNegative(m_lastSize.Width);
    m_lastSize.Height = AlignEvenNonNegative(m_lastSize.Height);
}

WgcCaptureSession::~WgcCaptureSession()
{
    if (FAILED(Close())) std::terminate();
}

bool WgcCaptureSession::IsCapturing() const noexcept
{
    return m_captureStarted.load() || m_waitingForValidSize.load();
}

void WgcCaptureSession::Start(
    const std::vector<DWORD>& processIds,
    const AudioCaptureOptions& audioOptions)
{
    log_debug("WgcCaptureSession::Start called");
    {
        std::lock_guard<OwnedSettlementMutex> lock(m_startupErrorMutex);
        m_startupFailureStage = nullptr;
        m_startupFailureHresult = E_FAIL;
    }
    m_captureThread = std::thread(
        &WgcCaptureSession::RunCaptureThread,
        this,
        processIds,
        audioOptions);

    const auto startTime = std::chrono::steady_clock::now();
    while (!m_startAccepted.load() && !m_captureFailed.load()) {
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
        if (std::chrono::duration_cast<std::chrono::seconds>(
                std::chrono::steady_clock::now() - startTime).count() > 5) {
            log_debug("WgcCaptureSession: timeout waiting for capture thread startup");
            RecordStartupFailure("startup-timeout", HRESULT_FROM_WIN32(ERROR_TIMEOUT));
            FailCapture();
            break;
        }
    }

    if (m_captureFailed.load() || !m_startAccepted.load()) {
        throw StartupError();
    }

    if (m_waitingForValidSize.load()) {
        log_debug("WgcCaptureSession: waiting for a valid startup size");
    } else {
        log_debug("WgcCaptureSession: capture started successfully");
    }
}

void WgcCaptureSession::RunCaptureThread(
    std::vector<DWORD> processIds,
    AudioCaptureOptions audioOptions) noexcept
{
    bool apartmentInitialized = false;
    RunOwnedBoundary(m_boundaryFailure, "wgc-capture-thread", [&] {
    try {
        log_debug("WGC capture thread started");
        winrt::init_apartment();
        apartmentInitialized = true;
        RunCaptureThreadBody(processIds, audioOptions);
    } catch (const winrt::hresult_error& ex) {
        m_config.deviceLoss->Check("wgc-frame", ex.code().value);
        m_boundaryFailure.Retain(E_FAIL, std::current_exception());
        log_debug("HRESULT error in WGC capture thread: " + winrt::to_string(ex.message()));
        RecordStartupFailure("capture-thread-exception", ex.code().value);
        FailCapture();
    } catch (const std::exception& ex) {
        m_boundaryFailure.Retain(E_FAIL, std::current_exception());
        log_debug("Standard exception in WGC capture thread: " + std::string(ex.what()));
        RecordStartupFailure("capture-thread-exception", E_FAIL);
        FailCapture();
    } catch (...) {
        m_boundaryFailure.Retain(E_FAIL, std::current_exception());
        log_debug("Unknown exception in WGC capture thread");
        RecordStartupFailure("capture-thread-exception", E_FAIL);
        FailCapture();
    }

    const bool selfRollback = m_captureFailed.load() && !m_closeRequested.load();
    if (selfRollback) {
        // A start/runtime failure owns its unwind. No JavaScript stop call is
        // required to revoke callbacks or retire WGC resources.
        FenceFrameCallbacks();
        CaptureMetrics::GetInstance().SetCaptureState(false);
        try {
            m_collaborators.fenceFailedStart();
        } catch (...) {
        m_boundaryFailure.Retain(E_FAIL, std::current_exception());
            m_retirementError.store(E_FAIL);
            log_debug("WgcCaptureSession: failure fencing threw");
        }
        RevokeFrameArrived();
        SettleFrameCallbacks();
        if (SUCCEEDED(m_retirementError.load())) CloseCaptureSession();
        if (SUCCEEDED(m_retirementError.load())) CloseFramePool();
    }

    m_captureStarted = false;
    m_waitingForValidSize = false;
    if (selfRollback) {
        if (apartmentInitialized) {
            winrt::uninit_apartment();
            apartmentInitialized = false;
        }
        MarkThreadReadyForTeardown(false);
    } else {
        // Keep the apartment alive until the owner performs revoke -> session
        // close -> pool close. The owner then releases this wait and joins.
        MarkThreadReadyForTeardown(true);
        if (apartmentInitialized) {
            winrt::uninit_apartment();
            apartmentInitialized = false;
        }
    }
    log_debug("WGC capture thread exited");
    }, [&](bool completed) noexcept {
        if (!completed) {
            RecordStartupFailure("capture-thread-boundary", E_FAIL);
            FailCapture();
            m_retirementError.store(E_FAIL);
            if (apartmentInitialized) winrt::uninit_apartment();
            apartmentInitialized = false;
            {
                std::lock_guard<OwnedSettlementMutex> lock(m_threadStateMutex);
                m_threadReadyForTeardown = true;
            }
            m_threadStateCv.notify_all();
        }
    });
}

void WgcCaptureSession::RunCaptureThreadBody(
    const std::vector<DWORD>& processIds,
    const AudioCaptureOptions& audioOptions)
{
    HRESULT hr = m_collaborators.prepareAudio(audioOptions);
    if (FAILED(hr)) {
        log_debug("WgcCaptureSession: audio preparation failed. HRESULT: " + util::to_hex_string(hr));
        RecordStartupFailure("setup-acceptance", hr);
        FailCapture();
        return;
    }

    m_startupFrameSizeReady = false;
    m_startupFrameWidth = 0;
    m_startupFrameHeight = 0;
    m_startupProbeInvalidFrameCount = 0;
    m_ignoreRequestedOutputSize = false;

    std::string invalidStartupReason;
    auto startupSize = m_config.item.Size();
    uint64_t invalidPollCount = 0;
    bool startupProbeSessionActive = false;
    while (!IsValidStartupCaptureSize(startupSize, &invalidStartupReason) && !m_stopCapture.load()) {
        const UINT invalidWidth = static_cast<UINT>(std::max(AlignEvenNonNegative(startupSize.Width), 0));
        const UINT invalidHeight = static_cast<UINT>(std::max(AlignEvenNonNegative(startupSize.Height), 0));
        CaptureMetrics::GetInstance().SetSourceValidity(invalidWidth, invalidHeight, invalidStartupReason);
        if (!m_waitingForValidSize.exchange(true)) {
            log_debug("WgcCaptureSession: waiting for valid startup size. reason=" +
                      invalidStartupReason + " size=" + std::to_string(startupSize.Width) + "x" +
                      std::to_string(startupSize.Height));
            std::lock_guard<std::mutex> lock(m_captureMutex);
            BeginResizeLifecycle(invalidWidth, invalidHeight, "waiting-for-valid-size");
        } else if (++invalidPollCount % 50 == 0) {
            log_debug("WgcCaptureSession: still waiting for valid startup size. reason=" +
                      invalidStartupReason + " size=" + std::to_string(startupSize.Width) + "x" +
                      std::to_string(startupSize.Height));
        }

        if (!startupProbeSessionActive) {
            const auto probePoolSize = ResolveStartupProbeFramePoolSize(m_config.sourceHwnd, startupSize);
            if (!CreateFramePoolAndSession(probePoolSize, "startup-probe")) {
                FailCapture();
                return;
            }
            try {
                StartCaptureSession();
                startupProbeSessionActive = true;
                m_startAccepted = true;
                log_debug("WgcCaptureSession: startup probe session started");
            } catch (const winrt::hresult_error& ex) {
                m_config.deviceLoss->Check("wgc-frame", ex.code().value);
                log_debug("WgcCaptureSession: startup probe start failed: " + winrt::to_string(ex.message()));
                RecordStartupFailure("startup-probe-frame-pool-session", ex.code().value);
                FailCapture();
                return;
            }
        }

        if (ConsumeStartupFrameSize(startupSize)) {
            break;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(100));
        if (ConsumeStartupFrameSize(startupSize)) {
            break;
        }
        startupSize = m_config.item.Size();
    }

    if (m_stopCapture.load()) {
        m_waitingForValidSize = false;
        return;
    }

    CaptureMetrics::GetInstance().SetSourceValidity(
        static_cast<UINT>(std::max(AlignEvenNonNegative(startupSize.Width), 0)),
        static_cast<UINT>(std::max(AlignEvenNonNegative(startupSize.Height), 0)), "valid");
    m_lastSize.Width = AlignEvenNonNegative(startupSize.Width);
    m_lastSize.Height = AlignEvenNonNegative(startupSize.Height);
    if (startupProbeSessionActive && m_config.forceOutputSize &&
        RequestedOutputSizeLooksLikePlaceholder(
            m_config.requestedOutputWidth,
            m_config.requestedOutputHeight)) {
        m_ignoreRequestedOutputSize = true;
        log_debug("WgcCaptureSession: ignoring placeholder requested output size " +
                  std::to_string(m_config.requestedOutputWidth) + "x" +
                  std::to_string(m_config.requestedOutputHeight));
    }

    const auto [initialTopologyWidth, initialTopologyHeight] = capture_output_sizing::Resolve({
        static_cast<UINT>(m_lastSize.Width),
        static_cast<UINT>(m_lastSize.Height),
        m_config.requestedOutputWidth,
        m_config.requestedOutputHeight,
        m_config.forceOutputSize && !m_ignoreRequestedOutputSize.load()
    });

    hr = m_collaborators.createTopology(initialTopologyWidth, initialTopologyHeight);
    if (FAILED(hr)) {
        log_debug("WgcCaptureSession: topology creation failed. HRESULT: " + util::to_hex_string(hr));
        RecordStartupFailure("topology", hr);
        FailCapture();
        return;
    }

    hr = m_collaborators.configureAudio();
    if (FAILED(hr)) {
        log_debug("WgcCaptureSession: audio pipeline configuration failed. HRESULT: " + util::to_hex_string(hr));
        RecordStartupFailure("audio-config", hr);
        FailCapture();
        return;
    }

    hr = m_collaborators.startMediaSession();
    if (FAILED(hr)) {
        log_debug("WgcCaptureSession: media session start failed. HRESULT: " + util::to_hex_string(hr));
        RecordStartupFailure("media-session-start", hr);
        FailCapture();
        return;
    }

    if (startupProbeSessionActive) {
        try {
            std::lock_guard<std::mutex> lock(m_captureMutex);
            if (m_config.deviceLoss->Lost()) return;
            m_framePool.Recreate(m_config.device, m_config.pixelFormat, 2, m_lastSize);
        } catch (const winrt::hresult_error& ex) {
            m_config.deviceLoss->Check("wgc-frame", ex.code().value);
            log_debug("WgcCaptureSession: startup probe recreate failed: " + winrt::to_string(ex.message()));
            RecordStartupFailure("startup-probe-frame-pool-session", ex.code().value);
            FailCapture();
            return;
        }
        ConfigureCaptureSessionTiming();
    } else if (!CreateFramePoolAndSession(m_lastSize, "normal-startup")) {
        FailCapture();
        return;
    }

    LARGE_INTEGER qpc{};
    QueryPerformanceCounter(&qpc);
    hr = m_collaborators.startAudio(audioOptions, processIds, qpc.QuadPart);
    if (FAILED(hr)) {
        log_debug("WgcCaptureSession: audio start failed. HRESULT: " + util::to_hex_string(hr));
        RecordStartupFailure("audio-start", hr);
        FailCapture();
        return;
    }

    if (!startupProbeSessionActive) {
        try {
            StartCaptureSession();
        } catch (const winrt::hresult_error& ex) {
            m_config.deviceLoss->Check("wgc-frame", ex.code().value);
            log_debug("WgcCaptureSession: capture session start failed: " + winrt::to_string(ex.message()));
            RecordStartupFailure("capture-session-start", ex.code().value);
            FailCapture();
            return;
        }
    }

    m_captureStarted = true;
    m_startAccepted = true;
    if (m_waitingForValidSize.exchange(false)) {
        std::lock_guard<std::mutex> lock(m_captureMutex);
        EndResizeLifecycle(initialTopologyWidth, initialTopologyHeight, "waiting-for-valid-size");
    }
    CaptureMetrics::GetInstance().SetCaptureState(true);

    m_lastFrameArrivedMs.store(SteadyNowMs(), std::memory_order_relaxed);
    while (!m_stopCapture.load()) {
        std::this_thread::sleep_for(std::chrono::milliseconds(100));
        if (m_stopCapture.load()) {
            break;
        }
        const int64_t silenceAtMs = SteadyNowMs();
        const int64_t sampledLivenessMs = m_lastFrameArrivedMs.load(std::memory_order_relaxed);
        const int64_t silenceMs = silenceAtMs - sampledLivenessMs;
        wgcCapture::CallbackSilenceAction silenceAction;
        captureBoundary::Event decision;
        if (CaptureMetrics::GetInstance().BoundaryEvidence().DiagnosticsEnabled()) {
            decision.watchdogSampleQpcUs = CaptureMetrics::BoundaryNowUs();
            decision.watchdogSampleLivenessMs = sampledLivenessMs;
        }
        {
            std::lock_guard<std::mutex> lock(m_captureMutex);
            silenceAction = m_frameCallbackRecoveryPolicy.ObserveSilence(silenceMs);
            if (CaptureMetrics::GetInstance().BoundaryEvidence().DiagnosticsEnabled()) {
                decision.context = m_lastCallbackContext;
                decision.context.captureEpoch = m_boundaryEpoch;
                decision.observedCallbackQpcUs = m_lastCallbackQpcUs;
                decision.observedLivenessMs = m_lastFrameArrivedMs.load(std::memory_order_relaxed);
                decision.stage = captureBoundary::Stage::WatchdogDecision;
                decision.observerQpcUs = CaptureMetrics::BoundaryNowUs();
                decision.elapsedUs = std::max<int64_t>(0, silenceMs * 1000);
                decision.result = static_cast<int32_t>(silenceAction);
            }
        }
        if (decision.observerQpcUs) CaptureMetrics::GetInstance().BoundaryEvidence().Record(decision);
        if (silenceAction != wgcCapture::CallbackSilenceAction::None) {
            if (m_config.deviceLoss->Check("wgc-callback-silence", S_OK)) {
                FailCapture();
                break;
            }
            log_debug_sync("Capture watchdog: no FrameArrived callbacks for " +
                           std::to_string(silenceMs) + " ms");
            NotifyResizeLifecycleState(
                "stalled", 0, 0,
                "watchdog: no FrameArrived callbacks for " + std::to_string(silenceMs) + " ms");
            if (silenceAction == wgcCapture::CallbackSilenceAction::RecoverSession &&
                !RecoverFramePoolAndSessionAfterCallbackSilence(SteadyNowMs())) {
                if (!m_config.deviceLoss->Lost()) NotifyResizeLifecycleState("error", 0, 0, "frame-callback-stall-recovery-failed");
                FailCapture();
                break;
            }
        }
        MaybeSubmitStaticContentFrame(SteadyNowMs());
    }
}

bool WgcCaptureSession::RecoverFramePoolAndSessionAfterCallbackSilence(int64_t nowMs) noexcept
{
    bool result = false;
    RunOwnedBoundary(m_boundaryFailure, "wgc-silence-recovery", [&] {
        result = [&]() -> bool {
    if (m_config.deviceLoss->Lost()) return false;
    if (m_stopCapture.load() || m_closed.load()) return true;
    winrt::Windows::Graphics::SizeInt32 recoverySize{};
    {
        std::lock_guard<std::mutex> lock(m_captureMutex);
        if (m_config.deviceLoss->Lost()) return false;
        if (m_stopCapture.load() || m_closed.load()) return true;
        recoverySize = m_lastSize;
        BeginResizeLifecycle(
            static_cast<UINT>(std::max(recoverySize.Width, 0)),
            static_cast<UINT>(std::max(recoverySize.Height, 0)),
            "frame-callback-stall-recovery");
    }
    CaptureMetrics::GetInstance().RecordFrameCallbackRecoveryAttempt();
    RevokeFrameArrived();
    if (FAILED(m_retirementError.load())) {
        m_config.deviceLoss->Check("wgc-recovery", m_retirementError.load());
        return false;
    }
    CloseCaptureSession();
    if (FAILED(m_retirementError.load())) {
        m_config.deviceLoss->Check("wgc-recovery", m_retirementError.load());
        return false;
    }
    CloseFramePool();
    if (FAILED(m_retirementError.load())) {
        m_config.deviceLoss->Check("wgc-recovery", m_retirementError.load());
        return false;
    }
    if (m_stopCapture.load() || m_closed.load()) {
        CaptureMetrics::GetInstance().RecordFrameCallbackRecoveryCancellation();
        return true;
    }
    if (!CreateFramePoolAndSession(recoverySize, "watchdog-recovery")) {
        CaptureMetrics::GetInstance().RecordFrameCallbackRecoveryResult(false);
        return false;
    }
    if (m_config.deviceLoss->Lost()) return false;
    try {
        StartCaptureSession();
    } catch (const winrt::hresult_error& ex) {
        if (m_config.deviceLoss->Check("wgc-recovery", ex.code().value)) return false;
        log_debug("WgcCaptureSession: watchdog recovery start failed: " + winrt::to_string(ex.message()));
        CaptureMetrics::GetInstance().RecordFrameCallbackRecoveryResult(false);
        return false;
    } catch (...) {
        if (m_config.deviceLoss->Check("wgc-recovery", E_FAIL)) return false;
        log_debug("WgcCaptureSession: watchdog recovery start failed");
        CaptureMetrics::GetInstance().RecordFrameCallbackRecoveryResult(false);
        return false;
    }
    m_lastFrameArrivedMs.store(nowMs, std::memory_order_relaxed);
    CaptureMetrics::GetInstance().RecordFrameCallbackRecoveryResult(true);
    return true;

        }();
    }, [this](bool completed) noexcept { if (!completed) m_retirementError.store(E_FAIL); });
    return result;
}

void WgcCaptureSession::MarkThreadReadyForTeardown(bool waitForOwner) noexcept
{
    RunOwnedBoundary(m_boundaryFailure, "wgc-teardown-ready", [&] {
    std::unique_lock<OwnedSettlementMutex> lock(m_threadStateMutex);
    m_threadReadyForTeardown = true;
    m_threadStateCv.notify_all();
    if (waitForOwner) {
        m_threadStateCv.wait(lock, [this]() { return m_resourcesClosed; });
    }

    }, [this](bool completed) noexcept { if (!completed) m_retirementError.store(E_FAIL); });
}

void WgcCaptureSession::RecordStartupFailure(const char* stage, HRESULT hresult) noexcept
{
    std::lock_guard<OwnedSettlementMutex> lock(m_startupErrorMutex);
    if (m_startupFailureStage != nullptr) {
        return;
    }
    m_startupFailureStage = stage;
    m_startupFailureHresult = hresult;
}

WgcStartupError WgcCaptureSession::StartupError() const
{
    std::lock_guard<OwnedSettlementMutex> lock(m_startupErrorMutex);
    return WgcStartupError(
        m_startupFailureStage == nullptr ? "capture-thread-exception" : m_startupFailureStage,
        m_startupFailureHresult);
}

void WgcCaptureSession::FailCapture() noexcept
{
    m_captureFailed = true;
    m_stopCapture = true;
    m_waitingForValidSize = false;
}

void WgcCaptureSession::FenceFrameCallbacks() noexcept {
    std::lock_guard<OwnedSettlementMutex> lock(m_frameCallbacks->mutex);
    m_frameCallbacks->accepting = false;
}

void WgcCaptureSession::SettleFrameCallbacks() noexcept {
    RunOwnedBoundary(m_boundaryFailure, "wgc-callback-settlement", [&] {
    auto lifetime = m_frameCallbacks;
    std::unique_lock<OwnedSettlementMutex> callbackLock(lifetime->mutex);
    lifetime->settled.wait(callbackLock, [&] { return lifetime->active == 0; });
    lifetime->owner = nullptr;

    }, [this](bool completed) noexcept { if (!completed) m_retirementError.store(E_FAIL); });
}

void WgcCaptureSession::FenceRetirement() noexcept {
    FenceFrameCallbacks();
    m_closeRequested = true;
    m_stopCapture = true;
    m_waitingForValidSize = false;
    CaptureMetrics::GetInstance().SetCaptureState(false);
    m_threadStateCv.notify_all();
}

HRESULT WgcCaptureSession::Close() noexcept
{
    HRESULT result = E_FAIL;
    RunOwnedBoundary(m_boundaryFailure, "wgc-close", [&] {
        result = [&]() -> HRESULT {
    if (FAILED(m_retirementError.load())) return m_retirementError.load();
    bool expected = false;
    if (!m_closed.compare_exchange_strong(expected, true)) {
        return m_retirementError.load();
    }

    FenceRetirement();

    if (m_captureThread.joinable()) {
        std::unique_lock<OwnedSettlementMutex> stateLock(m_threadStateMutex);
        m_threadStateCv.wait(stateLock, [this]() { return m_threadReadyForTeardown; });
    }

    // The WGC mutex is intentionally not held here. Frame-pool close can wait
    // for an in-flight callback, and that callback acquires m_captureMutex.
    RevokeFrameArrived();
    if (FAILED(m_retirementError.load())) return m_retirementError.load();
    SettleFrameCallbacks();
    if (FAILED(m_retirementError.load())) return m_retirementError.load();
    CloseCaptureSession();
    if (FAILED(m_retirementError.load())) return m_retirementError.load();
    CloseFramePool();
    if (FAILED(m_retirementError.load())) return m_retirementError.load();

    {
        std::lock_guard<OwnedSettlementMutex> stateLock(m_threadStateMutex);
        m_resourcesClosed = true;
    }
    m_threadStateCv.notify_all();

    // Join is last and can never execute under m_captureMutex.
    if (m_captureThread.joinable()) {
        m_captureThread.join();
    }
    return S_OK;

        }();
    }, [this](bool completed) noexcept { if (!completed) m_retirementError.store(E_FAIL); });
    return result;
}

void WgcCaptureSession::RevokeFrameArrived() noexcept
{
    RunOwnedBoundary(m_boundaryFailure, "wgc-revoke", [&] {
    if (!m_framePool) {
        return;
    }
    captureBoundary::Observation observation(CaptureMetrics::GetInstance().BoundaryEvidence(), PoolBoundaryContext(), captureBoundary::Operation::Revoke);
    try {
        m_framePool.FrameArrived(m_frameArrivedToken);
    } catch (const winrt::hresult_error& error) {
        m_config.deviceLoss->Check("wgc-frame", error.code().value);
        observation.Fail();
        m_retirementError.store(error.code().value);
        log_debug("WgcCaptureSession: FrameArrived revoke failed: " + winrt::to_string(error.message()));
    } catch (...) {
        m_config.deviceLoss->Check("wgc-recovery", E_FAIL);
        observation.Fail();
        m_retirementError.store(E_FAIL);
        log_debug("WgcCaptureSession: failed to revoke FrameArrived delegate");
    }

    }, [this](bool completed) noexcept { if (!completed) m_retirementError.store(E_FAIL); });
}

void WgcCaptureSession::CloseCaptureSession() noexcept
{
    RunOwnedBoundary(m_boundaryFailure, "wgc-session-close", [&] {
    if (!m_session) {
        return;
    }
    captureBoundary::Observation observation(CaptureMetrics::GetInstance().BoundaryEvidence(), PoolBoundaryContext(), captureBoundary::Operation::SessionClose);
    try {
        m_session.Close();
    } catch (const winrt::hresult_error& error) {
        m_config.deviceLoss->Check("wgc-frame", error.code().value);
        observation.Fail();
        m_retirementError.store(error.code().value);
        log_debug("WgcCaptureSession: capture session close failed: " + winrt::to_string(error.message()));
        return;
    } catch (...) {
        m_config.deviceLoss->Check("wgc-recovery", E_FAIL);
        observation.Fail();
        m_retirementError.store(E_FAIL);
        log_debug("WgcCaptureSession: failed to close capture session");
        return;
    }
    m_session = nullptr;

    }, [this](bool completed) noexcept { if (!completed) m_retirementError.store(E_FAIL); });
}

void WgcCaptureSession::CloseFramePool() noexcept
{
    RunOwnedBoundary(m_boundaryFailure, "wgc-pool-close", [&] {
    if (!m_framePool) {
        return;
    }
    captureBoundary::Observation observation(CaptureMetrics::GetInstance().BoundaryEvidence(), PoolBoundaryContext(), captureBoundary::Operation::PoolClose);
    try {
        m_framePool.Close();
    } catch (const winrt::hresult_error& error) {
        m_config.deviceLoss->Check("wgc-frame", error.code().value);
        observation.Fail();
        m_retirementError.store(error.code().value);
        log_debug("WgcCaptureSession: frame pool close failed: " + winrt::to_string(error.message()));
        return;
    } catch (...) {
        m_config.deviceLoss->Check("wgc-recovery", E_FAIL);
        observation.Fail();
        m_retirementError.store(E_FAIL);
        log_debug("WgcCaptureSession: failed to close frame pool");
        return;
    }
    m_framePool = nullptr;

    }, [this](bool completed) noexcept { if (!completed) m_retirementError.store(E_FAIL); });
}

bool WgcCaptureSession::CreateFramePoolAndSession(
    const winrt::Windows::Graphics::SizeInt32& poolSize,
    const char* reason)
{
    if (m_config.deviceLoss->Lost()) return false;
    const uint64_t poolGeneration = ++m_poolGeneration;
    captureBoundary::Observation observation(CaptureMetrics::GetInstance().BoundaryEvidence(), PoolBoundaryContext(), captureBoundary::Operation::Create);
    try {
        log_debug(std::string("WgcCaptureSession: creating frame pool for ") + reason +
                  " size=" + std::to_string(poolSize.Width) + "x" +
                  std::to_string(poolSize.Height));
        m_framePool = winrt::Direct3D11CaptureFramePool::CreateFreeThreaded(
            m_config.device, m_config.pixelFormat, 2, poolSize);
        m_frameArrivedToken = m_framePool.FrameArrived(
            [lifetime = m_frameCallbacks, poolGeneration](auto const& sender, auto const& args) {
                RunOwnedBoundary(lifetime->failure, "wgc-frame-arrived-handler", [&] {
                    FrameCallbackLifetime::Admission admission(lifetime);
                    if (admission.owner) admission.owner->OnFrameArrived(sender, args, poolGeneration);
                }, OwnedBoundaryCompletion{});
            });
        m_session = m_framePool.CreateCaptureSession(m_config.item);
        ConfigureCaptureSessionTiming();
        return true;
    } catch (const winrt::hresult_error& ex) {
        m_config.deviceLoss->Check("wgc-create", ex.code().value);
        log_debug(std::string("WgcCaptureSession: failed to create frame pool/session for ") +
                  reason + ": " + winrt::to_string(ex.message()));
        RecordStartupFailure(
            std::string(reason) == "startup-probe"
                ? "startup-probe-frame-pool-session"
                : "normal-frame-pool-session",
            ex.code().value);
    } catch (const std::exception& ex) {
        m_config.deviceLoss->Check("wgc-create", E_FAIL);
        log_debug(std::string("WgcCaptureSession: failed to create frame pool/session for ") +
                  reason + ": " + ex.what());
        RecordStartupFailure(
            std::string(reason) == "startup-probe"
                ? "startup-probe-frame-pool-session"
                : "normal-frame-pool-session",
            E_FAIL);
    } catch (...) {
        m_config.deviceLoss->Check("wgc-create", E_FAIL);
        log_debug(std::string("WgcCaptureSession: failed to create frame pool/session for ") + reason);
        RecordStartupFailure(
            std::string(reason) == "startup-probe"
                ? "startup-probe-frame-pool-session"
                : "normal-frame-pool-session",
            E_FAIL);
    }
    observation.Fail();
    return false;
}

captureBoundary::Context WgcCaptureSession::PoolBoundaryContext() const
{
    captureBoundary::Context context;
    context.captureEpoch = m_boundaryEpoch;
    context.poolGeneration = m_poolGeneration.load();
    return context;
}

void WgcCaptureSession::StartCaptureSession()
{
    captureBoundary::Observation observation(CaptureMetrics::GetInstance().BoundaryEvidence(), PoolBoundaryContext(), captureBoundary::Operation::Start);
    m_session.StartCapture();
}

void WgcCaptureSession::ConfigureCaptureSessionTiming()
{
    if (!m_session) {
        return;
    }

    try {
        uint32_t minUpdateHintFps = 240;
        char hintOverride[8]{};
        const DWORD hintOverrideLength = GetEnvironmentVariableA(
            "CAPTURE_MIN_UPDATE_FPS_HINT", hintOverride, sizeof(hintOverride));
        if (hintOverrideLength > 0 && hintOverrideLength < sizeof(hintOverride)) {
            const long parsedHint = strtol(hintOverride, nullptr, 10);
            if (parsedHint >= 1 && parsedHint <= 240) {
                minUpdateHintFps = static_cast<uint32_t>(parsedHint);
            }
        }
        const int64_t intervalHns = 10000000LL / static_cast<int64_t>(minUpdateHintFps);
        m_session.MinUpdateInterval(winrt::Windows::Foundation::TimeSpan{intervalHns});
    } catch (...) {
        log_debug("WgcCaptureSession: MinUpdateInterval unavailable; using default capture rate");
    }
    m_collaborators.configureSampleTiming(m_config.targetFps);
}

bool WgcCaptureSession::ConsumeStartupFrameSize(
    winrt::Windows::Graphics::SizeInt32& size)
{
    if (!m_startupFrameSizeReady.exchange(false)) {
        return false;
    }
    const int frameWidth = m_startupFrameWidth.load();
    const int frameHeight = m_startupFrameHeight.load();
    if (frameWidth <= 0 || frameHeight <= 0) {
        return false;
    }
    size.Width = frameWidth;
    size.Height = frameHeight;
    return true;
}

bool WgcCaptureSession::IsValidStartupCaptureSize(
    const winrt::Windows::Graphics::SizeInt32& size,
    std::string* reason) const
{
    if (m_config.sourceHwnd && IsWindow(m_config.sourceHwnd) && IsIconic(m_config.sourceHwnd)) {
        if (reason) *reason = "window-minimized";
        return false;
    }
    if (size.Width <= 0 || size.Height <= 0) {
        if (reason) *reason = "empty-item-size";
        return false;
    }
    const int evenWidth = AlignEvenNonNegative(size.Width);
    const int evenHeight = AlignEvenNonNegative(size.Height);
    if (evenWidth < kMinRuntimeDimension || evenHeight < kMinRuntimeDimension) {
        if (reason) *reason = "placeholder-dimensions";
        return false;
    }
    if (reason) *reason = "valid";
    return true;
}

void WgcCaptureSession::NotifyResizeLifecycleState(
    const char* state,
    UINT width,
    UINT height,
    const std::string& reason)
{
    if (!state || !IsCaptureLifecycleNotifierInitialized()) {
        return;
    }
    const auto nowMs = static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count());
    NotifyCaptureLifecycleEvent(CaptureLifecycleEvent{state, reason, width, height, nowMs});
}

void WgcCaptureSession::BeginResizeLifecycle(
    UINT width,
    UINT height,
    const std::string& reason)
{
    if (m_resizeLifecycleActive && m_resizeLifecycleWidth == width &&
        m_resizeLifecycleHeight == height && m_resizeLifecycleReason == reason) {
        return;
    }
    m_resizeLifecycleActive = true;
    m_resizeLifecycleStartedMs = SteadyNowMs();
    m_resizeLifecycleWidth = width;
    m_resizeLifecycleHeight = height;
    m_resizeLifecycleReason = reason;
    NotifyResizeLifecycleState("resizing", width, height, reason);
}

void WgcCaptureSession::EndResizeLifecycle(
    UINT width,
    UINT height,
    const std::string& reason)
{
    if (!m_resizeLifecycleActive) {
        return;
    }
    m_resizeLifecycleActive = false;
    m_resizeLifecycleWidth = width;
    m_resizeLifecycleHeight = height;
    m_resizeLifecycleReason = reason;
    NotifyResizeLifecycleState("ready", width, height, reason);
}

void WgcCaptureSession::OnFrameArrived(
    winrt::Windows::Graphics::Capture::Direct3D11CaptureFramePool const& sender,
    winrt::Windows::Foundation::IInspectable const&, uint64_t poolGeneration)
{
    std::optional<captureBoundary::Observation> completion;
    RunOwnedBoundary(m_boundaryFailure, "wgc-frame-arrived-work", [&] {
        const int64_t callbackAtUs = CaptureMetrics::BoundaryNowUs();
        auto& recorder = CaptureMetrics::GetInstance().BoundaryEvidence();
        auto context = recorder.Callback();
        context.captureEpoch = m_boundaryEpoch;
        context.poolGeneration = poolGeneration;
        context.callbackThreadId = GetCurrentThreadId();
        completion.emplace(recorder, context);
        if (!recorder.DiagnosticsEnabled())
            CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::CallbackEntry, context, callbackAtUs);
        try {
            ProcessFrameArrived(sender, context, callbackAtUs);
        } catch (const winrt::hresult_error& error) {
            m_config.deviceLoss->Check("wgc-frame", error.code().value);
            throw;
        }
    }, [&](bool completed) noexcept {
        if (!completed) {
            if (completion) completion->Fail();
            FailCapture();
        }
    });
}

void WgcCaptureSession::ProcessFrameArrived(
    winrt::Windows::Graphics::Capture::Direct3D11CaptureFramePool const& sender, captureBoundary::Context context, int64_t callbackAtUs)
{
    std::unique_lock<std::mutex> lock(m_captureMutex);
    const int64_t acquiredAtUs = CaptureMetrics::BoundaryNowUs();
    CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::CaptureAcquired, context, acquiredAtUs, acquiredAtUs - callbackAtUs);
    const auto start = std::chrono::high_resolution_clock::now();
    if (m_closed.load() || m_stopCapture.load()) {
        return;
    }

    m_lastFrameArrivedMs.store(SteadyNowMs(), std::memory_order_relaxed);
    if (CaptureMetrics::GetInstance().BoundaryEvidence().DiagnosticsEnabled()) {
        m_lastCallbackContext = context;
        m_lastCallbackQpcUs = callbackAtUs;
    }
    if (m_frameCallbackRecoveryPolicy.ObserveCallback()) {
        NotifyResizeLifecycleState(
            "recovered", 0, 0, "watchdog: FrameArrived callbacks resumed");
    }
    static constexpr int64_t gapThresholdUs = 20000;
    m_diagFrameCounter++;
    const auto now = std::chrono::high_resolution_clock::now();
    const int64_t interFrameGapUs =
        std::chrono::duration_cast<std::chrono::microseconds>(now - m_diagLastFrameTime).count();
    m_diagLastFrameTime = now;
    m_diagMaxInterFrameGapUs = std::max(m_diagMaxInterFrameGapUs, interFrameGapUs);
    if (interFrameGapUs > gapThresholdUs) {
        m_diagLargeGapCount++;
    }
    if (std::chrono::duration_cast<std::chrono::seconds>(now - m_diagLastLog).count() >= 1) {
        const double averageIntervalMs = m_diagFrameCounter > 0 ? 1000.0 / m_diagFrameCounter : 0;
        log_debug("[CaptureDiag] Frames: " + std::to_string(m_diagFrameCounter) +
                  ", maxGap: " + std::to_string(m_diagMaxInterFrameGapUs / 1000) + "ms" +
                  ", avgInterval: " + std::to_string(averageIntervalMs).substr(0, 5) + "ms" +
                  ", largeGaps(>20ms): " + std::to_string(m_diagLargeGapCount));
        m_diagFrameCounter = 0;
        m_diagMaxInterFrameGapUs = 0;
        m_diagLargeGapCount = 0;
        m_diagLastLog = now;
    }

    auto frame = sender.TryGetNextFrame();
    const int64_t firstDequeuedAtUs = CaptureMetrics::BoundaryNowUs();
    if (!frame) {
        return;
    }
    auto recordSource = [&](auto const& source, int64_t dequeuedAtUs) {
        context.sourceFrameSequence = CaptureMetrics::GetInstance().BoundaryEvidence().NextSource();
        context.sourceTimeHns = source.SystemRelativeTime().count();
        CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::SourceDequeued, context, dequeuedAtUs);
    };
    recordSource(frame, firstDequeuedAtUs);
    while (true) {
        auto newer = sender.TryGetNextFrame();
        const int64_t dequeuedAtUs = CaptureMetrics::BoundaryNowUs();
        if (!newer) break;
        CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::SourceDrained, context, CaptureMetrics::BoundaryNowUs());
        frame.Close();
        frame = newer;
        recordSource(frame, dequeuedAtUs);
        CaptureMetrics::GetInstance().RecordFrameDropped(CaptureMetrics::FrameDropReason::Throttle);
    }

    const auto contentSize = frame.ContentSize();
    if (contentSize.Width <= 0 || contentSize.Height <= 0) {
        if (m_waitingForValidSize.load() && (++m_startupProbeInvalidFrameCount % 60 == 1)) {
            log_debug("WgcCaptureSession: startup probe returned an empty frame");
        }
        CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::SourceDiscarded, context, CaptureMetrics::BoundaryNowUs());
        frame.Close();
        return;
    }

    const int evenWidth = (contentSize.Width + 1) & ~1;
    const int evenHeight = (contentSize.Height + 1) & ~1;
    if (m_waitingForValidSize.load()) {
        winrt::Windows::Graphics::SizeInt32 evenContentSize{evenWidth, evenHeight};
        std::string invalidStartupReason;
        if (!IsValidStartupCaptureSize(evenContentSize, &invalidStartupReason)) {
            CaptureMetrics::GetInstance().SetSourceValidity(
                static_cast<UINT>(std::max(evenWidth, 0)), static_cast<UINT>(std::max(evenHeight, 0)), invalidStartupReason);
            BeginResizeLifecycle(
                static_cast<UINT>(std::max(evenWidth, 0)),
                static_cast<UINT>(std::max(evenHeight, 0)),
                "waiting-for-valid-size");
            m_startupProbeInvalidFrameCount++;
            CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::SourceDiscarded, context, CaptureMetrics::BoundaryNowUs());
            frame.Close();
            return;
        }
        m_startupProbeInvalidFrameCount = 0;
        m_startupFrameWidth = evenWidth;
        m_startupFrameHeight = evenHeight;
        m_startupFrameSizeReady = true;
        CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::SourceDiscarded, context, CaptureMetrics::BoundaryNowUs());
        frame.Close();
        return;
    }

    if (evenWidth < kMinRuntimeDimension || evenHeight < kMinRuntimeDimension) {
        BeginResizeLifecycle(
            static_cast<UINT>(std::max(evenWidth, 0)),
            static_cast<UINT>(std::max(evenHeight, 0)),
            "placeholder-dimensions");
        CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::SourceDiscarded, context, CaptureMetrics::BoundaryNowUs());
        frame.Close();
        return;
    }

    if (evenWidth != m_lastSize.Width || evenHeight != m_lastSize.Height) {
        BeginResizeLifecycle(
            static_cast<UINT>(evenWidth),
            static_cast<UINT>(evenHeight),
            "content-size-changed");
        CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::SourceDiscarded, context, CaptureMetrics::BoundaryNowUs());
        frame.Close();
        try {
            winrt::Windows::Graphics::SizeInt32 evenContentSize{evenWidth, evenHeight};
            const auto [previousTopologyWidth, previousTopologyHeight] = capture_output_sizing::Resolve({
                static_cast<UINT>(std::max(m_lastSize.Width, 0)),
                static_cast<UINT>(std::max(m_lastSize.Height, 0)),
                m_config.requestedOutputWidth,
                m_config.requestedOutputHeight,
                m_config.forceOutputSize && !m_ignoreRequestedOutputSize.load()
            });
            const auto [topologyWidth, topologyHeight] = capture_output_sizing::Resolve({
                static_cast<UINT>(evenWidth),
                static_cast<UINT>(evenHeight),
                m_config.requestedOutputWidth,
                m_config.requestedOutputHeight,
                m_config.forceOutputSize && !m_ignoreRequestedOutputSize.load()
            });
            if (m_config.deviceLoss->Lost()) return;
            m_framePool.Recreate(m_config.device, m_config.pixelFormat, 2, evenContentSize);
            m_lastSize = evenContentSize;
            m_primaryStallRecoveryCount = 0;
            m_primaryStallUnrecoveredNotified = false;

            // Submission/reconfiguration collaborators enter the shared context
            // gate only after m_captureMutex is released. The sole remaining
            // WGC-mutex -> gate edge is the cache copy below, and gate holders
            // never call back into WGC state.
            lock.unlock();
            m_collaborators.resetConverterForResize();
            if (topologyWidth != previousTopologyWidth || topologyHeight != previousTopologyHeight) {
                const HRESULT topologyHr = m_collaborators.createTopology(topologyWidth, topologyHeight);
                if (FAILED(topologyHr)) {
                    log_debug_sync("WgcCaptureSession: topology reconfigure failed. HRESULT: " +
                                   util::to_hex_string(topologyHr));
                } else if (topologyHr == S_OK && !m_closeRequested.load()) {
                    const HRESULT audioHr = m_collaborators.configureAudio();
                    if (FAILED(audioHr)) {
                        log_debug_sync("WgcCaptureSession: audio pipeline reconfigure failed. HRESULT: " +
                                       util::to_hex_string(audioHr));
                    }
                }
            }
            if (!m_closeRequested.load()) m_collaborators.requestKeyframe();
        } catch (const winrt::hresult_error& ex) {
            if (m_config.deviceLoss->Check("wgc-frame", ex.code().value)) return;
            NotifyResizeLifecycleState(
                "error",
                static_cast<UINT>(evenWidth),
                static_cast<UINT>(evenHeight),
                "frame-pool-recreate-failed: " + winrt::to_string(ex.message()));
            FailCapture();
        }
        return;
    }

    auto bgraTexture = GetDXGIInterfaceFromObject<ID3D11Texture2D>(frame.Surface());
    UpdateLastBgraFrameCache(bgraTexture);
    m_everReceivedFrame = true;
    m_cachedBoundaryContext = context;
    const HRESULT submitHr = SubmitFrame(bgraTexture, false, lock, start, context);
    if (FAILED(submitHr)) m_config.deviceLoss->Check("wgc-submit", submitHr);
    captureBoundary::Observation tail(CaptureMetrics::GetInstance().BoundaryEvidence(), context, captureBoundary::Operation::PostSubmitTail);

    if (m_config.deviceLoss->Lost()) return;
    if (m_collaborators.primaryOutputStalled()) {
        bool attemptRebuild = false;
        bool notifyUnrecovered = false;
        winrt::Windows::Graphics::SizeInt32 stallSize{};
        {
            std::lock_guard<std::mutex> stallLock(m_captureMutex);
            stallSize = m_lastSize;
            if (m_primaryStallRecoveryCount < kMaxPrimaryStallRecoveries) {
                m_primaryStallRecoveryCount++;
                attemptRebuild = true;
            } else if (!m_primaryStallUnrecoveredNotified) {
                m_primaryStallUnrecoveredNotified = true;
                notifyUnrecovered = true;
            }
        }
        if (attemptRebuild && !m_config.deviceLoss->Lost()) {
            const auto [topologyWidth, topologyHeight] = capture_output_sizing::Resolve({
                static_cast<UINT>(std::max(stallSize.Width, 0)),
                static_cast<UINT>(std::max(stallSize.Height, 0)),
                m_config.requestedOutputWidth,
                m_config.requestedOutputHeight,
                m_config.forceOutputSize && !m_ignoreRequestedOutputSize.load()
            });
            log_debug_sync(
                "WgcCaptureSession: primary encoder output stalled, rebuilding topology at " +
                std::to_string(topologyWidth) + "x" + std::to_string(topologyHeight));
            m_collaborators.resetConverterForResize();
            const HRESULT topologyHr = m_collaborators.createTopology(topologyWidth, topologyHeight);
            if (FAILED(topologyHr)) {
                log_debug_sync("WgcCaptureSession: primary stall topology rebuild failed. HRESULT: " +
                               util::to_hex_string(topologyHr));
            } else if (topologyHr == S_OK && !m_closeRequested.load()) {
                const HRESULT audioHr = m_collaborators.configureAudio();
                if (FAILED(audioHr)) {
                    log_debug_sync("WgcCaptureSession: audio pipeline reconfigure failed. HRESULT: " +
                                   util::to_hex_string(audioHr));
                }
            }
            m_collaborators.requestKeyframe();
        } else if (notifyUnrecovered) {
            NotifyResizeLifecycleState(
                "error",
                static_cast<UINT>(std::max(stallSize.Width, 0)),
                static_cast<UINT>(std::max(stallSize.Height, 0)),
                "primary-encoder-output-stall-unrecovered");
        }
    }
}

HRESULT WgcCaptureSession::SubmitFrame(
    winrt::com_ptr<ID3D11Texture2D> const& bgraTexture,
    bool syntheticRepeat,
    std::unique_lock<std::mutex>& captureLock,
    std::chrono::high_resolution_clock::time_point start, captureBoundary::Context context)
{
    D3D11_TEXTURE2D_DESC bgraDesc{};
    bgraTexture->GetDesc(&bgraDesc);
    const auto [targetWidth, targetHeight] = capture_output_sizing::Resolve({
        bgraDesc.Width,
        bgraDesc.Height,
        m_config.requestedOutputWidth,
        m_config.requestedOutputHeight,
        m_config.forceOutputSize && !m_ignoreRequestedOutputSize.load()
    });

    // Lock ordering: release WGC state before the submit collaborator takes
    // its conversion mutex and the shared D3D immediate-context gate.
    captureLock.unlock();
    const HRESULT hr = m_collaborators.submitFrame(
        bgraTexture, syntheticRepeat, targetWidth, targetHeight, start, context);
    context.syntheticRepeat = syntheticRepeat;
    captureBoundary::Observation tail(CaptureMetrics::GetInstance().BoundaryEvidence(), context, captureBoundary::Operation::PostSubmitTail);
    if (hr != S_FALSE) {
        m_frameCount.fetch_add(1, std::memory_order_relaxed);
    }
    if (SUCCEEDED(hr) && hr != S_FALSE && !syntheticRepeat) {
        std::lock_guard<std::mutex> lifecycleLock(m_captureMutex);
        EndResizeLifecycle(targetWidth, targetHeight, "first-frame-after-reconfigure");
    }
    return hr;
}

void WgcCaptureSession::UpdateLastBgraFrameCache(
    winrt::com_ptr<ID3D11Texture2D> const& bgraTexture)
{
    if (!bgraTexture) return;
    D3D11_TEXTURE2D_DESC desc{};
    bgraTexture->GetDesc(&desc);
    if (!m_lastBgraFrameCache || m_lastBgraCacheWidth != desc.Width ||
        m_lastBgraCacheHeight != desc.Height) {
        m_lastBgraFrameCache = nullptr;
        D3D11_TEXTURE2D_DESC cacheDesc = desc;
        cacheDesc.MipLevels = 1;
        cacheDesc.ArraySize = 1;
        cacheDesc.SampleDesc.Count = 1;
        cacheDesc.SampleDesc.Quality = 0;
        cacheDesc.Usage = D3D11_USAGE_DEFAULT;
        cacheDesc.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
        cacheDesc.CPUAccessFlags = 0;
        cacheDesc.MiscFlags = 0;
        const HRESULT hr = m_config.d3dDevice->CreateTexture2D(
            &cacheDesc, nullptr, m_lastBgraFrameCache.put());
        if (FAILED(hr)) {
            m_config.deviceLoss->Check("wgc-frame", hr);
            m_lastBgraCacheWidth = 0;
            m_lastBgraCacheHeight = 0;
            return;
        }
        m_lastBgraCacheWidth = desc.Width;
        m_lastBgraCacheHeight = desc.Height;
    }

    // This is the only WGC-mutex -> context-gate acquisition. Every gate user
    // is forbidden from calling back into WGC state, so no reverse edge exists.
    auto context = m_config.contextGate->Lock();
    context->CopyResource(m_lastBgraFrameCache.get(), bgraTexture.get());
}

#ifndef PW_RENDERFULLCONTENT
#define PW_RENDERFULLCONTENT 0x00000002
#endif

bool WgcCaptureSession::TrySeedColdStartFrame(bool allowDuringResizeLifecycle)
{
    try {
        std::unique_lock<std::mutex> lock(m_captureMutex);
        if (m_closed.load() || m_stopCapture.load() || m_waitingForValidSize.load() ||
            (m_resizeLifecycleActive && !allowDuringResizeLifecycle)) {
            return false;
        }

        if (m_framePool) {
            auto pooledFrame = m_framePool.TryGetNextFrame();
            const int64_t dequeuedAtUs = CaptureMetrics::BoundaryNowUs();
            if (pooledFrame) {
                captureBoundary::Context context;
                context.captureEpoch = m_boundaryEpoch;
                context.sourceFrameSequence = CaptureMetrics::GetInstance().BoundaryEvidence().NextSource();
                context.sourceTimeHns = pooledFrame.SystemRelativeTime().count();
                CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::SourceDequeued, context, dequeuedAtUs);
                const auto contentSize = pooledFrame.ContentSize();
                if (contentSize.Width > 0 && contentSize.Height > 0) {
                    auto bgraTexture = GetDXGIInterfaceFromObject<ID3D11Texture2D>(pooledFrame.Surface());
                    UpdateLastBgraFrameCache(bgraTexture);
                    m_cachedBoundaryContext = context;
                    const HRESULT submitHr = SubmitFrame(
                        bgraTexture, true, lock, std::chrono::high_resolution_clock::now(), context);
                    if (FAILED(submitHr)) m_config.deviceLoss->Check("wgc-submit", submitHr);
                    return true;
                }
                CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::SourceDiscarded, context, CaptureMetrics::BoundaryNowUs());
            }
        }

        if (!m_config.sourceHwnd || !IsWindow(m_config.sourceHwnd)) {
            return false;
        }
        const int width = m_lastSize.Width & ~1;
        const int height = m_lastSize.Height & ~1;
        if (width < kMinRuntimeDimension || height < kMinRuntimeDimension) {
            return false;
        }

        HDC screenDc = GetDC(nullptr);
        if (!screenDc) return false;
        HDC memoryDc = CreateCompatibleDC(screenDc);
        if (!memoryDc) {
            ReleaseDC(nullptr, screenDc);
            return false;
        }

        BITMAPINFO bitmapInfo{};
        bitmapInfo.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        bitmapInfo.bmiHeader.biWidth = width;
        bitmapInfo.bmiHeader.biHeight = -height;
        bitmapInfo.bmiHeader.biPlanes = 1;
        bitmapInfo.bmiHeader.biBitCount = 32;
        bitmapInfo.bmiHeader.biCompression = BI_RGB;
        void* bitmapBits = nullptr;
        HBITMAP bitmap = CreateDIBSection(
            memoryDc, &bitmapInfo, DIB_RGB_COLORS, &bitmapBits, nullptr, 0);
        if (!bitmap || !bitmapBits) {
            if (bitmap) DeleteObject(bitmap);
            DeleteDC(memoryDc);
            ReleaseDC(nullptr, screenDc);
            return false;
        }

        HGDIOBJ previousBitmap = SelectObject(memoryDc, bitmap);
        const BOOL printed = PrintWindow(m_config.sourceHwnd, memoryDc, PW_RENDERFULLCONTENT);
        GdiFlush();
        if (!printed) {
            SelectObject(memoryDc, previousBitmap);
            DeleteObject(bitmap);
            DeleteDC(memoryDc);
            ReleaseDC(nullptr, screenDc);
            return false;
        }

        D3D11_TEXTURE2D_DESC seedDesc{};
        seedDesc.Width = static_cast<UINT>(width);
        seedDesc.Height = static_cast<UINT>(height);
        seedDesc.MipLevels = 1;
        seedDesc.ArraySize = 1;
        seedDesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        seedDesc.SampleDesc.Count = 1;
        seedDesc.Usage = D3D11_USAGE_DEFAULT;
        seedDesc.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
        D3D11_SUBRESOURCE_DATA seedData{};
        seedData.pSysMem = bitmapBits;
        seedData.SysMemPitch = static_cast<UINT>(width) * 4;
        winrt::com_ptr<ID3D11Texture2D> seedTexture;
        const HRESULT createHr = m_config.d3dDevice->CreateTexture2D(
            &seedDesc, &seedData, seedTexture.put());

        SelectObject(memoryDc, previousBitmap);
        DeleteObject(bitmap);
        DeleteDC(memoryDc);
        ReleaseDC(nullptr, screenDc);
        if (FAILED(createHr)) {
            m_config.deviceLoss->Check("wgc-frame", createHr);
            return false;
        }

        m_lastBgraFrameCache = seedTexture;
        m_lastBgraCacheWidth = seedDesc.Width;
        m_lastBgraCacheHeight = seedDesc.Height;
        m_cachedBoundaryContext = {};
        m_cachedBoundaryContext.captureEpoch = m_boundaryEpoch;
        const HRESULT submitHr = SubmitFrame(seedTexture, true, lock, std::chrono::high_resolution_clock::now(), m_cachedBoundaryContext);
        if (FAILED(submitHr)) m_config.deviceLoss->Check("wgc-submit", submitHr);
        return true;
    } catch (const winrt::hresult_error& error) {
        m_config.deviceLoss->Check("wgc-frame", error.code().value);
        throw;
    }
}

void WgcCaptureSession::MaybeSubmitStaticContentFrame(int64_t nowMs)
{
    if (m_stopCapture.load() || m_closed.load()) return;
    const int64_t silenceMs =
        nowMs - m_lastFrameArrivedMs.load(std::memory_order_relaxed);
    if (!m_everReceivedFrame.load(std::memory_order_acquire) &&
        m_coldStartSeedAttempts < kColdStartSeedMaxAttempts &&
        silenceMs >= kColdStartSeedDelayMs &&
        nowMs - m_lastColdStartSeedAttemptMs >= kColdStartSeedRetryMs) {
        m_coldStartSeedAttempts++;
        m_lastColdStartSeedAttemptMs = nowMs;
        if (TrySeedColdStartFrame()) {
            m_coldStartSeedAttempts = kColdStartSeedMaxAttempts;
        }
    }
    if (silenceMs < kStaticContentRepeatSilenceMs) {
        m_keyframeRepeatBudget = 0;
        return;
    }
    bool resizeLifecycleActive = false;
    int64_t resizeLifecycleStartedMs = 0;
    UINT resizeLifecycleWidth = 0;
    UINT resizeLifecycleHeight = 0;
    {
        std::lock_guard<std::mutex> lifecycleLock(m_captureMutex);
        resizeLifecycleActive = m_resizeLifecycleActive;
        resizeLifecycleStartedMs = m_resizeLifecycleStartedMs;
        resizeLifecycleWidth = m_resizeLifecycleWidth;
        resizeLifecycleHeight = m_resizeLifecycleHeight;
    }
    if (resizeLifecycleActive &&
        resizeLifecycleWidth >= static_cast<UINT>(kMinRuntimeDimension) &&
        resizeLifecycleHeight >= static_cast<UINT>(kMinRuntimeDimension) &&
        nowMs - resizeLifecycleStartedMs >= kResizeLifecycleTimeoutMs &&
        nowMs - m_lastColdStartSeedAttemptMs >= kColdStartSeedRetryMs) {
        m_lastColdStartSeedAttemptMs = nowMs;
        if (TrySeedColdStartFrame(true)) {
            m_keyframeRepeatBudget = kEncoderWarmupMinFrames;
            m_lastSyntheticSubmitMs = nowMs;
            std::lock_guard<std::mutex> lifecycleLock(m_captureMutex);
            if (m_resizeLifecycleStartedMs == resizeLifecycleStartedMs) {
                EndResizeLifecycle(
                    resizeLifecycleWidth, resizeLifecycleHeight, "resize-lifecycle-timeout-reseed");
            }
        }
        return;
    }
    if (m_collaborators.hasPendingKeyframeRequest()) {
        m_keyframeRepeatBudget = kEncoderWarmupMinFrames;
    }
    const bool encoderWarmup =
        m_frameCount.load(std::memory_order_relaxed) < kEncoderWarmupMinFrames;
    if (!encoderWarmup && m_keyframeRepeatBudget == 0) return;
    const int64_t repeatIntervalMs = m_keyframeRepeatBudget > 0
        ? kKeyframeRepeatIntervalMs
        : kStaticContentRepeatMinIntervalMs;
    if (nowMs - m_lastSyntheticSubmitMs < repeatIntervalMs) return;

    std::unique_lock<std::mutex> lock(m_captureMutex);
    if (m_closed.load() || m_stopCapture.load() || m_resizeLifecycleActive ||
        m_waitingForValidSize.load()) {
        return;
    }
    auto cachedFrame = m_lastBgraFrameCache;
    if (!cachedFrame) return;
    if (m_keyframeRepeatBudget > 0) m_keyframeRepeatBudget--;
    m_lastSyntheticSubmitMs = nowMs;
    const HRESULT submitHr = SubmitFrame(cachedFrame, true, lock, std::chrono::high_resolution_clock::now(), m_cachedBoundaryContext);
    if (FAILED(submitHr)) m_config.deviceLoss->Check("wgc-submit", submitHr);
}

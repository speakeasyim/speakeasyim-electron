#include "../native/shared_abi/OwnedBoundary.h"
#include "MediaSessionManager.h"
#include "mediaSession/EncoderCadence.h"
#include "mediaSession/TopologyBranchGpu.h"
#include "mediaSession/EncoderRuntimePump.h"
#include "mediaSession/MediaFoundationOutput.h"
#include <mferror.h>
#include <codecapi.h>
#include <atlstr.h>
#include <propvarutil.h>
#include <propkey.h>
#include <d3dcompiler.h>
#ifdef __has_include
#  if __has_include(<mfd3d12.h>)
#    include <mfd3d12.h>
#  endif
#endif
#include <wmcodecdsp.h>   // For CLSID_CColorConvertDMO
#pragma comment(lib, "wmcodecdspuuid.lib")
// Conditionally include DevPKey and WIL result if available
#ifdef __has_include
#  if __has_include(<devpkey.h>)
#    include <devpkey.h>  // For PKEY_DeviceInterface_FriendlyName
#  endif
#  if __has_include(<functiondiscoverykeys_devpkey.h>)
#    include <functiondiscoverykeys_devpkey.h>
#  endif
#  if __has_include("wil/result.h")
#    include "wil/result.h"
#  endif
#endif
#include "CaptureMetrics.h"
#include "util.h"
#include "mediaSession/VideoEncoderSelection.h"
#include <chrono>  // for encoding FPS logging
#include <cctype>
#include <cmath>
#include <cstring>
#include <iomanip>
#include <limits>
#include <sstream>
#include <vector> // Required for std::vector
#include <mfapi.h> // Required for MFTEnumEx and other MF functions
#include "debug_log.h"
#pragma comment(lib, "d3dcompiler.lib")
#include "mediaSession/MediaFoundationDiagnostics.h"
#include "mediaSession/H264BitstreamParse.h"
using namespace mfdiag;
using namespace h264parse;

#ifndef RETURN_IF_FAILED
#define RETURN_IF_FAILED(hr) do { HRESULT _hr = (hr); if (FAILED(_hr)) return _hr; } while(0)
#endif

namespace {

// Mirrors MIN_TOPOLOGY_BRANCH_WIDTH/HEIGHT in js/capture/ScreenShareEncodingConfig.js:
// the smallest downscaled simulcast branch worth encoding.
constexpr uint32_t kMinTopologyBranchWidth = 320;
constexpr uint32_t kMinTopologyBranchHeight = 180;

HRESULT UnlockAsyncMft(IMFAttributes* attributes) {
    if (!attributes) return E_POINTER;
    RETURN_IF_FAILED(attributes->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE));
    UINT32 unlocked = FALSE;
    RETURN_IF_FAILED(attributes->GetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, &unlocked));
    return unlocked != FALSE ? S_OK : MF_E_TRANSFORM_ASYNC_LOCKED;
}

uint32_t AlignEvenAtLeastTwoU32(uint32_t value) {
    const uint32_t even = value & ~1u;
    return even < 2u ? 2u : even;
}

} // namespace

MediaSessionManager::MediaSessionManager(mediaSession::MediaFoundationOutput& output, uint64_t captureIdentity,
    std::shared_ptr<CaptureDeviceLoss> deviceLoss)
    : m_output(output),
      m_bInitialized(false),
      m_nRefCount(1),
      m_pVideoEncoderMFT(nullptr),
      m_dxgiDeviceManagerResetToken(0),
      m_selectedVideoMftIsD3D11Aware(false),
      m_useD3D11SurfaceInput(false),
      m_width(0),
      m_height(0),
      m_rtStart(0),
      // Initialize encoder settings with defaults
      m_videoFps(DEFAULT_VIDEO_FPS),
      m_mediaTypeFps(DEFAULT_VIDEO_FPS),
      m_configuredVideoBitrate(DEFAULT_VIDEO_BITRATE),
      m_videoBitrate(DEFAULT_VIDEO_BITRATE),
      m_minVideoBitrate(DEFAULT_MIN_VIDEO_BITRATE),
      m_maxVideoBitrate(DEFAULT_MAX_VIDEO_BITRATE),
      m_rateControlMode(DEFAULT_RATE_CONTROL_MODE),
      m_gopSize(DEFAULT_GOP_SIZE),
      m_bFrames(DEFAULT_B_FRAMES),
      m_qualityPreset(DEFAULT_QUALITY_PRESET),
      m_peakBitrateRatio(DEFAULT_PEAK_BITRATE_RATIO),
      m_h264Profile(eAVEncH264VProfile_High),  // 0x64 = High Profile
      m_enableCABAC(true),
      m_lowLatencyMode(true),
      m_deviceLoss(std::move(deviceLoss)), m_captureIdentity(captureIdentity)
{
    if (!m_deviceLoss) throw std::invalid_argument("Capture device-loss owner is required");
    log_debug("MediaSessionManager constructor called.");
}

MediaSessionManager::~MediaSessionManager() {
    if (m_bInitialized && FAILED(Shutdown(std::chrono::steady_clock::time_point::max()))) std::terminate();
}

void MediaSessionManager::SetEncoderParams(const VideoEncoderParams& params) {
    log_debug("Setting encoder parameters");

    if (params.pipelineMode.has_value()) {
        const std::string normalizedPipelineMode = NormalizeAsciiLower(params.pipelineMode.value());
        const bool requestedTopology = normalizedPipelineMode == "topology";
        const bool hasTopologyBranches = !params.topologyBranches.empty();
        m_pipelineMode = requestedTopology && hasTopologyBranches
            ? PipelineMode::Topology
            : PipelineMode::Direct;
        if (requestedTopology && !hasTopologyBranches) {
            log_debug("Custom pipelineMode requested topology without secondary branches. Using direct primary-only pipeline.");
        } else {
            log_debug("Custom pipelineMode: " + normalizedPipelineMode);
        }
    } else {
        m_pipelineMode = PipelineMode::Direct;
    }
    if (!params.topologyBranches.empty()) {
        for (size_t i = 0; i < params.topologyBranches.size(); ++i) {
            const auto& branch = params.topologyBranches[i];
            log_debug(
                "Custom topology branch " + std::to_string(i + 1) + ": " +
                std::to_string(branch.width) + "x" +
                std::to_string(branch.height) + "@" +
                std::to_string(branch.fps) + " bitrate=" +
                std::to_string(branch.bitrate) + " temporalLayerCount=" +
                std::to_string(branch.temporalLayerCount)
            );
        }
    }

    // Update encoder settings from provided parameters, keeping defaults for unset values
    if (params.fps.has_value()) {
        m_videoFps = params.fps.value();
        log_debug("Custom FPS: " + std::to_string(m_videoFps));
    }

        m_mediaTypeFps = m_videoFps;

    if (params.bitrate.has_value()) {
        m_videoBitrate = params.bitrate.value();
        log_debug("Custom bitrate: " + std::to_string(m_videoBitrate));
    }
    m_configuredVideoBitrate = m_videoBitrate;

    if (params.minBitrate.has_value()) {
        m_minVideoBitrate = params.minBitrate.value();
        log_debug("Custom min bitrate: " + std::to_string(m_minVideoBitrate));
    }

    if (params.maxBitrate.has_value()) {
        m_maxVideoBitrate = params.maxBitrate.value();
        log_debug("Custom max bitrate: " + std::to_string(m_maxVideoBitrate));
    }

    if (params.rateControlMode.has_value()) {
        m_rateControlMode = params.rateControlMode.value();
        log_debug("Custom rate control mode: " + std::to_string(m_rateControlMode));
    }

    if (params.gopSize.has_value()) {
        m_gopSize = params.gopSize.value();
        log_debug("Custom GOP size: " + std::to_string(m_gopSize));
    }

    if (params.bFrames.has_value()) {
        m_bFrames = DEFAULT_B_FRAMES;
        log_debug("Custom B-frames: " + std::to_string(m_bFrames));
    }

    if (params.enableCABAC.has_value()) {
        m_enableCABAC = params.enableCABAC.value();
        log_debug("Custom CABAC enable: " + std::to_string(m_enableCABAC));
    }

    if (params.lowLatencyMode.has_value()) {
        m_lowLatencyMode = params.lowLatencyMode.value();
        log_debug("Custom low latency mode: " + std::to_string(m_lowLatencyMode));
    }

    if (params.temporalLayerCount.has_value()) {
        log_debug("Custom temporalLayerCount: " + std::to_string(params.temporalLayerCount.value()));
    }

    // Store the params for potential future use
    m_encoderParams = params;
}

bool MediaSessionManager::UseCallbackEncoderEvents() const {
    return false;
}

HRESULT MediaSessionManager::Initialize() {
    log_debug("Initializing MediaSessionManager");
    if (m_bInitialized) {
        log_debug("MediaSessionManager already initialized");
        return S_OK;
    }

    // Initialize Media Foundation
    RETURN_IF_FAILED(MFStartup(MF_VERSION));
    m_bInitialized = true;
    log_debug("MediaSessionManager initialized successfully");
    return S_OK;
}

HRESULT MediaSessionManager::CreateSession() {
    if (!m_bInitialized) return MF_E_NOT_INITIALIZED;
    RETURN_IF_FAILED(MFCreateMediaSession(nullptr, m_pSession.put()));
    m_sessionCallbacks = std::make_shared<mediaSession::MfCallbackLifetime>();
    return ArmSessionEvent();
}

void MediaSessionManager::FenceInput() noexcept {
    m_bStopping.store(true, std::memory_order_release);
    if (auto runtime = GetPrimaryTopologyRuntimeSnapshot()) runtime->StopInputFence();
    for (const auto& runtime : GetTopologyBranchSnapshot()) runtime->StopInputFence();
}

HRESULT MediaSessionManager::Shutdown(mediaSession::RetirementDeadline deadline) {
    FenceInput();
    std::unique_lock<std::mutex> topologyMutationLock(m_topologyMutationMutex);
    UpdateTopologyMetricsSnapshot();
    for (const auto& runtime : GetTopologyBranchSnapshot()) {
        const auto result = RetireEncoderRuntime(*runtime, deadline);
        if (result.disposition == mediaSession::RetirementDisposition::Failed) return result.hresult;
    }
    if (auto runtime = GetPrimaryTopologyRuntimeSnapshot()) {
        const auto result = RetireEncoderRuntime(*runtime, deadline);
        if (result.disposition == mediaSession::RetirementDisposition::Failed) return result.hresult;
    }
    UpdateTopologyMetricsSnapshot();
    {
        std::lock_guard<std::mutex> lock(m_topologyBranchesMutex);
        m_topologyBranches.clear();
        m_primaryTopologyRuntime.reset();
    }
    {
        std::lock_guard lock(m_sessionCallbacks->mutex);
        m_sessionCallbacks->rearming = false;
    }
    if (m_pSession) {
        {
            std::lock_guard lock(m_sessionCallbacks->mutex);
            log_retirement_stage("session-shutdown", "enter", m_captureIdentity, 0, 0,
                S_OK, m_sessionCallbacks->queued, m_sessionCallbacks->active);
        }
        const HRESULT hr = m_pSession->Shutdown();
        {
            std::lock_guard lock(m_sessionCallbacks->mutex);
            log_retirement_stage("session-shutdown", "complete", m_captureIdentity, 0, 0,
                hr, m_sessionCallbacks->queued, m_sessionCallbacks->active);
        }
        RETURN_IF_FAILED(hr);
        std::unique_lock lock(m_sessionCallbacks->mutex);
        log_retirement_stage("session-callback-settlement", "enter", m_captureIdentity, 0, 0,
            S_OK, m_sessionCallbacks->queued, m_sessionCallbacks->active);
        mediaSession::SettleRetirement(m_sessionCallbacks->settled, lock, deadline,
            [&] { return m_sessionCallbacks->queued == 0 && m_sessionCallbacks->active == 0; });
        lock.unlock();
        log_retirement_stage("session-callback-settlement", "complete", m_captureIdentity);
        m_pSession = nullptr;
    }
    RETURN_IF_FAILED(static_cast<HRESULT>(m_sessionCallbacks->failure.Code()));
    m_output.Reset();
    m_dxgiDeviceManager = nullptr;
    if (m_bInitialized) {
        log_retirement_stage("global-mf-shutdown", "enter", m_captureIdentity);
        const HRESULT hr = MFShutdown();
        log_retirement_stage("global-mf-shutdown", "complete", m_captureIdentity, 0, 0, hr);
        RETURN_IF_FAILED(hr);
        m_bInitialized = false;
    }
    m_pTopology = nullptr;
    m_pVideoFormat = nullptr;
    m_d3dDevice = nullptr;
    m_contextGate.reset();
    m_stagingTexture = nullptr;
    m_fallbackStagingTexture = nullptr;
    return S_OK;
}

HRESULT MediaSessionManager::StartSession() {
    log_debug("Starting Media Session");

    if (!m_bInitialized) {
        log_debug("MediaSessionManager not initialized");
        return MF_E_NOT_INITIALIZED;
    }

    log_debug("Media Session ready for MFT processing");
    return S_OK;
}

HRESULT MediaSessionManager::PauseSession() {
    log_debug("Pausing Media Session");

    if (!m_bInitialized || !m_pSession) {
        log_debug("MediaSessionManager not initialized or no active session");
        return MF_E_NOT_INITIALIZED;
    }

    RETURN_IF_FAILED(m_pSession->Pause());

    log_debug("Media Session paused successfully");
    return S_OK;
}

HRESULT MediaSessionManager::StopSession() {
    log_debug("Stopping Media Session");
    FenceInput();

    // The IMFMediaSession is an event-pump lifetime anchor only. Encoders are
    // driven directly, and StartSession deliberately never calls Start().
    // Calling Stop() on that never-started session can fault inside Media
    // Foundation while the live encoder pumps are being retired. Shutdown()
    // below is the operation that cancels its outstanding BeginGetEvent.
    m_output.SignalEndOfStream();

    log_debug("Media Session output stopped successfully");
    return S_OK;
}

namespace {
class MfEventTicket final : public IUnknown {
public:
    MfEventTicket(std::shared_ptr<mediaSession::MfCallbackLifetime> lifetime,
        std::shared_ptr<mediaSession::EncoderRuntime> runtime, IMFMediaSession* session)
        : lifetime(std::move(lifetime)), runtime(std::move(runtime)) {
        this->session.copy_from(session);
        ++this->lifetime->queued;
    }
    STDMETHODIMP QueryInterface(REFIID iid, void** result) override {
        return RunOwnedBoundary(lifetime->failure, "mf-owner-QueryInterface", [&]() -> HRESULT {
            if (!result) return E_POINTER;
            *result = nullptr;
            if (iid != IID_IUnknown) return E_NOINTERFACE;
            *result = static_cast<IUnknown*>(this);
            AddRef();
            return S_OK;
        }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
    }
    STDMETHODIMP_(ULONG) AddRef() override {
        return RunOwnedBoundary(lifetime->failure, "mf-owner-AddRef", [&]() -> ULONG {
            return ++references;
        }, OwnedBoundaryCompletion{}, []() noexcept -> ULONG { return 0; });
    }
    STDMETHODIMP_(ULONG) Release() override {
        RetainedOwnerFailure releaseFailure;
        return RunOwnedBoundary(releaseFailure, "mf-owner-Release", [&]() -> ULONG {
            const ULONG count = --references;
            if (!count) delete this;
            return count;
        }, OwnedBoundaryCompletion{}, []() noexcept -> ULONG { return 0; });
    }
    std::shared_ptr<mediaSession::MfCallbackLifetime> lifetime;
    std::shared_ptr<mediaSession::EncoderRuntime> runtime;
    winrt::com_ptr<IMFMediaSession> session;
private:
    ~MfEventTicket() {
        runtime.reset();
        session = nullptr;
        {
            std::lock_guard lock(lifetime->mutex);
            --lifetime->queued;
        }
        lifetime->settled.notify_all();
    }
    std::atomic<ULONG> references{1};
};

class ActiveMfCallback final {
public:
    explicit ActiveMfCallback(std::shared_ptr<mediaSession::MfCallbackLifetime> lifetime)
        : lifetime(std::move(lifetime)) {
        std::lock_guard lock(this->lifetime->mutex);
        ++this->lifetime->active;
    }
    ~ActiveMfCallback() {
        {
            std::lock_guard lock(lifetime->mutex);
            --lifetime->active;
        }
        lifetime->settled.notify_all();
    }
private:
    std::shared_ptr<mediaSession::MfCallbackLifetime> lifetime;
};
}

HRESULT MediaSessionManager::ArmSessionEvent() {
    winrt::com_ptr<MfEventTicket> ticket;
    HRESULT hr;
    {
        std::lock_guard lock(m_sessionCallbacks->mutex);
        if (!m_sessionCallbacks->rearming) return S_OK;
        ticket.attach(new MfEventTicket(m_sessionCallbacks, nullptr, m_pSession.get()));
        hr = ticket->session->BeginGetEvent(this, ticket.get());
    }
    return hr;
}

HRESULT MediaSessionManager::ArmEncoderEvent(mediaSession::EncoderRuntime& runtime) {
    winrt::com_ptr<MfEventTicket> ticket;
    HRESULT hr;
    {
        std::lock_guard lock(runtime.callbacks->mutex);
        if (!runtime.callbacks->rearming) return S_OK;
        ticket.attach(new MfEventTicket(runtime.callbacks, runtime.shared_from_this(), nullptr));
        hr = runtime.eventGenerator->BeginGetEvent(this, ticket.get());
    }
    return hr;
}

HRESULT MediaSessionManager::Invoke(IMFAsyncResult* result) noexcept {
    MfEventTicket* ticket = nullptr;
    const auto fail = [&](HRESULT hr, std::exception_ptr cause = {}) noexcept {
        RunOwnedBoundary(m_sessionCallbacks->failure, "mf-failure-settlement", [&] {
        if (ticket) {
            ticket->lifetime->failure.Retain(hr, cause);
            {
                std::lock_guard lock(ticket->lifetime->mutex);
                ticket->lifetime->rearming = false;
            }
            ticket->lifetime->settled.notify_all();
            if (ticket->runtime) ticket->runtime->RecordEventFailure(hr, std::move(cause));
        } else {
            m_sessionCallbacks->failure.Retain(hr, std::move(cause));
        }

        }, OwnedBoundaryCompletion{});
        return hr;
    };
    HRESULT returned = E_FAIL;
    RunOwnedBoundary(m_sessionCallbacks->failure, "mf-session-encoder-invoke", [&] {
        returned = [&]() -> HRESULT {
        if (!result || !result->GetStateNoAddRef()) return fail(E_POINTER);
        ticket = static_cast<MfEventTicket*>(result->GetStateNoAddRef());
        ActiveMfCallback active(ticket->lifetime);
        winrt::com_ptr<IMFMediaEvent> event;
        if (ticket->session) {
            const HRESULT hr = ticket->session->EndGetEvent(result, event.put());
            {
                std::lock_guard lock(ticket->lifetime->mutex);
                if (!ticket->lifetime->rearming) return S_OK;
            }
            if (FAILED(hr)) return fail(hr);
            OnSessionEvent(event.get());
            const HRESULT rearmHr = ArmSessionEvent();
            return FAILED(rearmHr) ? fail(rearmHr) : rearmHr;
        }
        const auto runtime = ticket->runtime;
        if (!runtime) return fail(E_UNEXPECTED);
        mediaSession::EncoderRuntimePump pump(*this, m_output);
        HRESULT finalHr = S_OK;
        {
            std::lock_guard<std::mutex> lifecycleLock(runtime->lifecycleMutex);
            {
                std::lock_guard lock(ticket->lifetime->mutex);
                if (!ticket->lifetime->rearming) return S_OK;
            }
            finalHr = runtime->eventGenerator->EndGetEvent(result, event.put());
            if (SUCCEEDED(finalHr)) finalHr = pump.HandleEvent(*runtime, event.get(), "EncoderRuntime_Invoke");
        }
        if (FAILED(finalHr)) return fail(finalHr);
        finalHr = pump.ArmBeginGetEvent(*runtime);
        return FAILED(finalHr) ? fail(finalHr) : finalHr;
        }();
    }, [&](bool completed) noexcept {
        if (!completed) {
            const auto cause = m_sessionCallbacks->failure.Cause();
            returned = fail(mediaSession::EncoderExceptionHresult(cause), cause);
        }
    });
    return returned;
}

void MediaSessionManager::OnSessionEvent(IMFMediaEvent* pEvent) {
    HRESULT hrStatus = S_OK;
    MediaEventType eventType = MEUnknown; // Initialize to MEUnknown
    HRESULT hr = pEvent->GetStatus(&hrStatus);
    if (FAILED(hr)) { // Log if GetStatus fails
        log_debug("OnSessionEvent: Failed to get event status. HRESULT: " + util::to_hex_string(hr));
    }
    hr = pEvent->GetType(&eventType);

    log_debug("OnSessionEvent: Received Event Type = " + std::to_string(eventType) + ", Status = " + util::to_hex_string(hrStatus));

    if (FAILED(hr)) {
        log_debug("OnSessionEvent: Failed to get event type. HRESULT: " + util::to_hex_string(hr));
        return;
    }

}

STDMETHODIMP_(ULONG) MediaSessionManager::AddRef() {
    return RunOwnedBoundary(m_sessionCallbacks->failure, "mf-owner-AddRef", [&]() -> ULONG {
        return ++m_nRefCount;
    }, OwnedBoundaryCompletion{}, []() noexcept -> ULONG { return 0; });
}

STDMETHODIMP_(ULONG) MediaSessionManager::Release() {
        RetainedOwnerFailure releaseFailure;
    return RunOwnedBoundary(releaseFailure, "mf-owner-Release", [&]() -> ULONG {
        ULONG count = --m_nRefCount;
        if (count == 0) {
            delete this;
        }
        return count;
    }, OwnedBoundaryCompletion{}, []() noexcept -> ULONG { return 0; });
}

STDMETHODIMP MediaSessionManager::QueryInterface(REFIID riid, void** ppv) {
    return RunOwnedBoundary(m_sessionCallbacks->failure, "mf-owner-QueryInterface", [&]() -> HRESULT {
        if (!ppv) {
            return E_POINTER;
        }
        if (riid == IID_IUnknown || riid == IID_IMFAsyncCallback) {
            *ppv = static_cast<IMFAsyncCallback*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
}

HRESULT MediaSessionManager::CreateTopology(
    ID3D11Device* device,
    std::shared_ptr<D3DImmediateContextGate> contextGate,
    UINT width,
    UINT height) {
    std::unique_lock<std::mutex> topologyMutationLock(m_topologyMutationMutex);
    log_debug("Creating topology");
    if (m_bStopping.load(std::memory_order_acquire)) return S_FALSE;

    if (!m_bInitialized || !device || !contextGate || !contextGate->IsReady() || !m_output.HasStream()) {
        log_debug("MediaSessionManager not initialized, invalid D3D context gate, or no byte stream");
        return E_FAIL;
    }

    m_width = width;
    m_height = height;
    log_debug_sync(
        "CreateTopology: starting live rebuild teardown for " +
        std::to_string(width) + "x" + std::to_string(height)
    );
    CaptureMetrics::GetInstance().BeginEncoderTopology();
    const auto retirementDeadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(4000);
    for (const auto& runtime : GetTopologyBranchSnapshot()) {
        const auto result = RetireEncoderRuntime(*runtime, retirementDeadline);
        if (result.disposition != mediaSession::RetirementDisposition::Retired)
            return FAILED(result.hresult) ? result.hresult : HRESULT_FROM_WIN32(WAIT_TIMEOUT);
    }
    if (auto runtime = GetPrimaryTopologyRuntimeSnapshot()) {
        const auto result = RetireEncoderRuntime(*runtime, retirementDeadline);
        if (result.disposition != mediaSession::RetirementDisposition::Retired)
            return FAILED(result.hresult) ? result.hresult : HRESULT_FROM_WIN32(WAIT_TIMEOUT);
    }
    CaptureMetrics::GetInstance().CaptureEncoderCounterOrigins();
    m_primaryOutputStalled.store(false, std::memory_order_release);
    {
        std::lock_guard<std::mutex> lock(m_topologyBranchesMutex);
        m_topologyBranches.clear();
        m_primaryTopologyRuntime.reset();
    }
    if (m_bStopping.load(std::memory_order_acquire)) return S_FALSE;
    const std::string previousVideoEncoderFriendlyName = m_selectedVideoEncoderFriendlyName;
    const bool liveTopologyRebuild = !previousVideoEncoderFriendlyName.empty();

    if (m_encoderParams.pipelineMode.has_value()) {
        const std::string normalizedPipelineMode = NormalizeAsciiLower(m_encoderParams.pipelineMode.value());
        const bool requestedTopology = normalizedPipelineMode == "topology";
        m_pipelineMode = requestedTopology
            ? PipelineMode::Topology
            : PipelineMode::Direct;
        if (requestedTopology && m_encoderParams.topologyBranches.empty()) {
            log_debug("CreateTopology: requested topology without secondary branches. Running topology primary-only.");
        }
    } else {
        m_pipelineMode = PipelineMode::Direct;
    }
    CaptureMetrics::GetInstance().SetPipelineMode(
        m_pipelineMode == PipelineMode::Topology ? "topology" : "direct"
    );
    CaptureMetrics::GetInstance().ConfigureTopologyPrimary(
        m_width,
        m_height,
        m_videoFps,
        m_configuredVideoBitrate,
        m_videoBitrate
    );
    CaptureMetrics::GetInstance().SetTopologySecondaryBranches({});

    device->AddRef();
    m_d3dDevice.attach(device);
    m_contextGate = std::move(contextGate);

    // Configure NV12 input for the H.264 MFT
    RETURN_IF_FAILED(MFCreateMediaType(m_pVideoFormat.put()));
    RETURN_IF_FAILED(mediaSession::ConfigureCommonVideoType(m_pVideoFormat.get(), MFVideoFormat_NV12, m_width, m_height, m_mediaTypeFps, false));
    // MF_SA_D3D11_AWARE will be set below based on selected MFT's capability

    // Create and configure H.264 output format for eventual MFT
    winrt::com_ptr<IMFMediaType> pVideoEncoderType;
    RETURN_IF_FAILED(MFCreateMediaType(pVideoEncoderType.put()));
    RETURN_IF_FAILED(mediaSession::ConfigureVideoEncoderType(pVideoEncoderType.get(), MakeH264EncoderTypeConfig(m_width, m_height, m_mediaTypeFps, m_videoBitrate, m_maxVideoBitrate, m_qualityPreset)));

    // --- H.264 Video MFT Integration ---
    log_debug("Beginning H.264 Video MFT Integration");

    std::string selectedVideoEncoderFriendlyName = previousVideoEncoderFriendlyName;
    bool selectedEncoderLooksLikeMicrosoftDx12 = false;
    bool videoEncoderBeginStreamingSentEarly = false;
    bool videoEncoderStartMessagesSentEarly = false;
    HRESULT hr = S_OK;

    m_pVideoEncoderMFT = nullptr;
    m_selectedVideoEncoderActivate = nullptr;
    m_selectedVideoMftIsD3D11Aware = false;

    mediaSession::encoderSelection::PrimaryEncoderSelectionParams selParams;
    selParams.d3dDevice = m_d3dDevice.get();
    selParams.liveTopologyRebuild = liveTopologyRebuild;
    selParams.previousVideoEncoderFriendlyName = previousVideoEncoderFriendlyName;

    mediaSession::encoderSelection::PrimaryEncoderSelectionResult selResult;
    const HRESULT selectionHr =
        mediaSession::encoderSelection::SelectPrimaryVideoEncoder(selParams, selResult);

    m_pVideoEncoderMFT = selResult.transform;
    m_selectedVideoEncoderActivate = selResult.activate;
    m_selectedVideoMftIsD3D11Aware = selResult.isD3D11Aware;
    selectedVideoEncoderFriendlyName = selResult.friendlyName;

    if (!selResult.selectionLogTag.empty()) {
        LogVideoEncoderAdapterBinding(nullptr, selResult.selectionLogTag);
    }

    if (FAILED(selectionHr) || !selResult.found || !m_pVideoEncoderMFT) {
        log_debug("Failed to activate any suitable H.264 MFT after all selection passes.");
        return MF_E_TOPO_CODEC_NOT_FOUND;
    }

    InitializePrimaryTopologyRuntime();

    if (m_pipelineMode == PipelineMode::Topology) {

        std::shared_ptr<mediaSession::EncoderRuntime> primaryRuntime;
        {
            std::lock_guard<std::mutex> topologyLock(m_topologyBranchesMutex);
            if (!m_primaryTopologyRuntime) {
                m_primaryTopologyRuntime = std::make_shared<mediaSession::EncoderRuntime>();
            }
            primaryRuntime = m_primaryTopologyRuntime;
        }

        primaryRuntime->deviceLoss = m_deviceLoss;
        primaryRuntime->captureIdentity = m_captureIdentity;
        primaryRuntime->primary = true;
        primaryRuntime->branchIndex = 0;
        primaryRuntime->width = m_width;
        primaryRuntime->height = m_height;
        primaryRuntime->fps = m_videoFps;
        primaryRuntime->configuredBitrate = m_configuredVideoBitrate;
        primaryRuntime->bitrate = m_videoBitrate;
        primaryRuntime->appliedBitrate = m_videoBitrate;
        primaryRuntime->temporalLayerCount = m_encoderParams.temporalLayerCount.value_or(1);
        primaryRuntime->encoderMft = m_pVideoEncoderMFT;

        winrt::com_ptr<IMFMediaType> topologyPrimaryInputType;
        winrt::com_ptr<IMFMediaType> topologyPrimaryOutputType;
        hr = ConfigureTopologyEncoderRuntime(
            *primaryRuntime,
            m_selectedVideoEncoderActivate.get(),
            selectedVideoEncoderFriendlyName,
            topologyPrimaryInputType,
            topologyPrimaryOutputType);
        if (FAILED(hr)) {
            log_debug("Failed to configure topology primary encoder runtime. HR: " + util::to_hex_string(hr));
            return hr;
        }

        m_pVideoFormat = topologyPrimaryInputType;
        m_pVideoEncoderMFT = primaryRuntime->encoderMft;
        m_videoCodecApi = primaryRuntime->codecApi;
        m_selectedVideoMftIsD3D11Aware = primaryRuntime->selectedMftIsD3D11Aware;
        m_useD3D11SurfaceInput = primaryRuntime->useD3D11SurfaceInput;
        m_selectedVideoEncoderFriendlyName = selectedVideoEncoderFriendlyName;

        LUID selectedAdapterLuid = {};
        std::string selectedAdapterDescription;
        std::string selectedAdapterLuidString;
        if (TryGetD3DDeviceAdapterInfo(m_d3dDevice.get(), &selectedAdapterLuid, &selectedAdapterDescription)) {
            selectedAdapterLuidString = LuidToString(selectedAdapterLuid);
        }
        CaptureMetrics::GetInstance().SetEncoderSelectionSummary(
            selectedVideoEncoderFriendlyName,
            DetectEncoderVendor(selectedVideoEncoderFriendlyName),
            selectedAdapterDescription,
            selectedAdapterLuidString,
            m_selectedVideoMftIsD3D11Aware,
            selectedVideoEncoderFriendlyName.find("NVIDIA") != std::string::npos,
            m_rateControlMode,
            m_qualityPreset,
            m_lowLatencyMode,
            DescribeMediaTypeSummary(m_pVideoFormat.get()),
            DescribeMediaTypeSummary(topologyPrimaryOutputType.get()));

    } else if (m_pVideoEncoderMFT) {
        auto primaryRuntime = GetPrimaryTopologyRuntimeSnapshot();
        if (!primaryRuntime) {
            return E_UNEXPECTED;
        }
        // Common MFT setup after one is selected and activated
        selectedEncoderLooksLikeMicrosoftDx12 =
            selectedVideoEncoderFriendlyName.find("Microsoft AVC DX12") != std::string::npos;
        if (selectedEncoderLooksLikeMicrosoftDx12) {
            log_debug("Selected video encoder uses DX12 HMFT path. Relaxing pre-type codec configuration.");
            {
                m_selectedVideoMftIsD3D11Aware = false;
                log_debug("Forcing Microsoft AVC DX12 Encoder HMFT onto system-memory input path for negotiation.");
            }
        }
        primaryRuntime->async = false;
        primaryRuntime->supportsConfigEvent = false;
        primaryRuntime->useEncodingParametersEvent = false;
        primaryRuntime->encodingParametersEventSent = false;
        primaryRuntime->frameProcessCount = 0;
        // Apply the setting to every selected transform.
        winrt::com_ptr<IMFAttributes> pMFTAttributes;
        HRESULT hrAttrib = m_pVideoEncoderMFT->GetAttributes(pMFTAttributes.put());
        if (SUCCEEDED(hrAttrib)) {
            UINT32 d3d11Aware = FALSE;
            if (SUCCEEDED(pMFTAttributes->GetUINT32(MF_SA_D3D11_AWARE, &d3d11Aware))) {
                m_selectedVideoMftIsD3D11Aware = (d3d11Aware != FALSE);
                log_debug("Activated video encoder MF_SA_D3D11_AWARE: " + std::to_string(d3d11Aware));
            }
            UINT32 asyncMft = FALSE;
            if (SUCCEEDED(pMFTAttributes->GetUINT32(MF_TRANSFORM_ASYNC, &asyncMft)) && asyncMft) {
                primaryRuntime->async = true;
            }
            UINT32 supportsConfigEvent = FALSE;
            if (SUCCEEDED(pMFTAttributes->GetUINT32(MFT_ENCODER_SUPPORTS_CONFIG_EVENT, &supportsConfigEvent)) && supportsConfigEvent) {
                primaryRuntime->supportsConfigEvent = true;
            }

            LogVideoEncoderAdapterBinding(pMFTAttributes.get(), "activated_video_mft");
            RETURN_IF_FAILED(UnlockAsyncMft(pMFTAttributes.get()));
        } else {
            log_debug("Failed to get attributes from activated MFT. HR: " + util::to_hex_string(hrAttrib));
            return FAILED(hrAttrib) ? hrAttrib : E_UNEXPECTED;
        }
        if (selectedEncoderLooksLikeMicrosoftDx12 ) {
            m_selectedVideoMftIsD3D11Aware = false;
            log_debug("Ignoring DX12 HMFT's MF_SA_D3D11_AWARE flag and keeping system-memory path enabled.");
        }

        HRESULT hrEvents = m_pVideoEncoderMFT->QueryInterface(IID_PPV_ARGS(primaryRuntime->eventGenerator.put()));
        if (SUCCEEDED(hrEvents) && primaryRuntime->eventGenerator) {
            primaryRuntime->async = true;
        } else {
            primaryRuntime->eventGenerator = nullptr;
        }
        primaryRuntime->pendingNeedInput.store(0, std::memory_order_release);
        m_loggedVideoEncoderRuntimeCapacity = false;
        m_loggedVideoEncoderBitstreamProfile = false;
        primaryRuntime->useEncodingParametersEvent =
            false;
        primaryRuntime->useBeginGetEventLoop =
            primaryRuntime->async &&
            UseCallbackEncoderEvents();
        primaryRuntime->useDedicatedEventPump =
            false;
        log_debug("Video encoder async mode: " + std::string(primaryRuntime->async ? "enabled" : "disabled"));
        log_debug("Video encoder config-event support: " + std::string(primaryRuntime->supportsConfigEvent ? "enabled" : "disabled"));
        log_debug("Video encoder MEEncodingParameters events: " + std::string(primaryRuntime->useEncodingParametersEvent ? "enabled" : "disabled"));
        InitializePrimaryTopologyRuntime();
    }

    if (m_pipelineMode != PipelineMode::Topology) {
        const bool selectedEncoderLooksLikeNvidia =
            selectedVideoEncoderFriendlyName.find("NVIDIA") != std::string::npos;
        if (selectedEncoderLooksLikeNvidia) {
            m_qualityPreset = NVIDIA_DEFAULT_QUALITY_PRESET;
            log_debug("Using NVIDIA default CODECAPI_AVEncCommonQualityVsSpeed=" + std::to_string(m_qualityPreset) + ".");
            RETURN_IF_FAILED(mediaSession::ConfigureVideoEncoderType(pVideoEncoderType.get(), MakeH264EncoderTypeConfig(m_width, m_height, m_mediaTypeFps, m_videoBitrate, m_maxVideoBitrate, m_qualityPreset)));
            log_debug("Rebuilt H.264 output type with the NVIDIA default quality preset.");
        }
        const bool omitNv12StrideForSelectedEncoder =
            selectedEncoderLooksLikeNvidia;
        if (omitNv12StrideForSelectedEncoder) {
            const HRESULT deleteStrideHr = m_pVideoFormat->DeleteItem(MF_MT_DEFAULT_STRIDE);
            if (SUCCEEDED(deleteStrideHr) || deleteStrideHr == MF_E_ATTRIBUTENOTFOUND) {
                log_debug(
                    std::string("Using NV12 input type without MF_MT_DEFAULT_STRIDE for selected H.264 encoder") +
                    (selectedEncoderLooksLikeNvidia  ? " (default NVIDIA path)." : ".")
                );
            } else {
                log_debug("Failed to delete MF_MT_DEFAULT_STRIDE from NV12 input type. HR: " + util::to_hex_string(deleteStrideHr));
                return deleteStrideHr;
            }
        }

            const bool requireTopologyD3DInput = m_pipelineMode == PipelineMode::Topology;

        m_useD3D11SurfaceInput = m_selectedVideoMftIsD3D11Aware ;
        if (requireTopologyD3DInput && !m_useD3D11SurfaceInput) {
            log_debug(
                "Topology pipeline requires a D3D11-aware primary encoder, but the selected H.264 MFT is not D3D11-aware."
            );
            return MF_E_UNSUPPORTED_D3D_TYPE;
        }

        InitializePrimaryTopologyRuntime();

        if (m_useD3D11SurfaceInput) {
            log_debug(std::string("Selected H.264 MFT is D3D11 aware. Configuring input type for D3D11 and setting DXGI manager."));
            // Ensure the input type for the MFT is marked as D3D11_AWARE
            RETURN_IF_FAILED(m_pVideoFormat->SetUINT32(MF_SA_D3D11_AWARE, TRUE));

            m_dxgiDeviceManager = nullptr;
            RETURN_IF_FAILED(MFCreateDXGIDeviceManager(&m_dxgiDeviceManagerResetToken, m_dxgiDeviceManager.put()));
            RETURN_IF_FAILED(m_dxgiDeviceManager->ResetDevice(m_d3dDevice.get(), m_dxgiDeviceManagerResetToken));
            log_debug("Sending MFT_MESSAGE_SET_D3D_MANAGER to H.264 MFT");
            hr = m_pVideoEncoderMFT->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, reinterpret_cast<ULONG_PTR>(m_dxgiDeviceManager.get()));
            if (FAILED(hr)) {
                // D3D11 surface input requires a device manager.
                log_debug("MFT_MESSAGE_SET_D3D_MANAGER failed on the selected H.264 MFT. HR: " + util::to_hex_string(hr));
                if (requireTopologyD3DInput) {
                    log_debug("Topology pipeline requires D3D11 surface input; failing encoder setup.");
                    return hr;
                }
                log_debug("Falling back to the system-memory video input path after SET_D3D_MANAGER failure.");
                m_useD3D11SurfaceInput = false;
                m_dxgiDeviceManager = nullptr;
                RETURN_IF_FAILED(m_pVideoFormat->SetUINT32(MF_SA_D3D11_AWARE, FALSE));
                InitializePrimaryTopologyRuntime();
            }
        } else {
            log_debug("Using system-memory video input path (MF_SA_D3D11_AWARE=FALSE).");
            // Ensure the input type for the MFT is NOT marked as D3D11_AWARE (or attribute is absent)
            RETURN_IF_FAILED(m_pVideoFormat->SetUINT32(MF_SA_D3D11_AWARE, FALSE)); // Explicitly set to FALSE
            log_debug("ProcessFrameDXGI will handle CPU copy for non-D3D11-aware MFT.");
        }

        winrt::com_ptr<ICodecAPI> pCodecAPI;
        if (SUCCEEDED(m_pVideoEncoderMFT->QueryInterface(IID_PPV_ARGS(pCodecAPI.put())))) {
            log_debug("Configuring H.264 MFT with ICodecAPI settings");

            // Media Foundation documents these as static encoder properties, so they must
            // be set before media types are committed to the MFT.
            auto setStaticUInt32Property = [&](const GUID& property, uint32_t value, const char* propertyName) {
                hr = SetCodecUInt32Property(pCodecAPI.get(), property, value, propertyName, "before_media_types");
            };

#ifdef CODECAPI_AVEncVideoTemporalLayerCount
            if (m_encoderParams.temporalLayerCount.has_value()) {
                setStaticUInt32Property(
                    CODECAPI_AVEncVideoTemporalLayerCount,
                    m_encoderParams.temporalLayerCount.value(),
                    "CODECAPI_AVEncVideoTemporalLayerCount"
                );
            }
#else
            if (m_encoderParams.temporalLayerCount.has_value()) {
                log_debug("CODECAPI_AVEncVideoTemporalLayerCount is unavailable in the current Windows SDK headers.");
            }
#endif

            if (selectedEncoderLooksLikeMicrosoftDx12) {
                log_debug("Skipping pre-type CODECAPI static settings for Microsoft AVC DX12 Encoder HMFT.");
            } else {
                setStaticUInt32Property(
                    CODECAPI_AVEncCommonRateControlMode,
                    m_rateControlMode,
                    "CODECAPI_AVEncCommonRateControlMode"
                );
            }
            if (!selectedEncoderLooksLikeMicrosoftDx12) {
                if (m_encoderParams.useDefaultMaxNumRefFrame.value_or(false)) {
                    log_debug("Leaving CODECAPI_AVEncVideoMaxNumRefFrame at the encoder default.");
                } else {
                    setStaticUInt32Property(
                        CODECAPI_AVEncVideoMaxNumRefFrame,
                        m_encoderParams.maxNumRefFrame.value_or(1),
                        "CODECAPI_AVEncVideoMaxNumRefFrame"
                    );
                }
            }
        }

    bool videoInputTypeConfigured = false;
    bool videoOutputTypeConfigured = false;
    auto buildMinimalVideoInputType = [&](bool d3d11Aware) -> winrt::com_ptr<IMFMediaType> {
        winrt::com_ptr<IMFMediaType> type;
        if (FAILED(MFCreateMediaType(type.put())) || !type) {
            return nullptr;
        }
        if (FAILED(type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video)) ||
            FAILED(type->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12)) ||
            FAILED(MFSetAttributeSize(type.get(), MF_MT_FRAME_SIZE, m_width, m_height)) ||
            FAILED(MFSetAttributeRatio(type.get(), MF_MT_FRAME_RATE, m_mediaTypeFps, 1)) ||
            FAILED(type->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive)) ||
            FAILED(type->SetUINT32(MF_SA_D3D11_AWARE, d3d11Aware ? TRUE : FALSE))) {
            return nullptr;
        }
        return type;
    };
    auto configureVideoEncoderInputType = [&](const char* reason) -> HRESULT {
        log_debug(std::string("Setting input media type (NV12) on H.264 MFT: ") + reason);
        HRESULT setInputHr = m_pVideoEncoderMFT->SetInputType(0, m_pVideoFormat.get(), 0);
        if (FAILED(setInputHr)) {
            const bool currentD3D11Aware = m_useD3D11SurfaceInput;
            winrt::com_ptr<IMFMediaType> minimalInputType = buildMinimalVideoInputType(currentD3D11Aware);
            if (minimalInputType) {
                log_debug("Retrying video encoder SetInputType with stripped NV12 input type.");
                const HRESULT minimalHr = m_pVideoEncoderMFT->SetInputType(0, minimalInputType.get(), 0);
                if (SUCCEEDED(minimalHr)) {
                    log_debug("Video encoder accepted stripped NV12 input type.");
                    m_pVideoFormat = minimalInputType;
                    setInputHr = minimalHr;
                } else {
                    log_debug("Stripped NV12 input type rejected. HR: " + util::format_hresult(minimalHr));
                }
            } else {
                log_debug("Failed to construct stripped NV12 input type for fallback.");
            }
        }
        if (FAILED(setInputHr) && m_useD3D11SurfaceInput) {
            if (requireTopologyD3DInput) {
                log_debug(
                    "Video encoder rejected D3D11 input type in topology mode. System-memory fallback is disabled. HR: " +
                    util::format_hresult(setInputHr)
                );
                DumpMfAttributesImpl(m_pVideoFormat.get(), "requested_video_input_type");
                DumpAvailableMediaTypes(m_pVideoEncoderMFT.get(), 0, false, "video_input_available_type");
                return setInputHr;
            }
            log_debug("Video encoder rejected D3D11 input type. Retrying with system-memory input fallback. HR: " + util::format_hresult(setInputHr));
            winrt::com_ptr<IMFMediaType> systemMemoryInputType = buildMinimalVideoInputType(false);
            if (systemMemoryInputType) {
                m_useD3D11SurfaceInput = false;
                m_pVideoFormat = systemMemoryInputType;
                setInputHr = m_pVideoEncoderMFT->SetInputType(0, m_pVideoFormat.get(), 0);
                if (SUCCEEDED(setInputHr)) {
                    log_debug("Video encoder accepted system-memory input fallback.");
                } else {
                    log_debug("System-memory input fallback rejected. HR: " + util::format_hresult(setInputHr));
                }
            } else {
                log_debug("Failed to construct system-memory NV12 input type for fallback.");
            }
        }
        if (FAILED(setInputHr)) {
            log_debug("Video encoder SetInputType failed. HR: " + util::format_hresult(setInputHr));
            DumpMfAttributesImpl(m_pVideoFormat.get(), "requested_video_input_type");
            DumpAvailableMediaTypes(m_pVideoEncoderMFT.get(), 0, false, "video_input_available_type");
            return setInputHr;
        }
        videoInputTypeConfigured = true;

        LogVideoEncoderCapacity("after_set_input_type", pVideoEncoderType.get());
        return S_OK;
    };

    // Set Input and Output Media Types on the MFT
    // Prefer the inbox-H264 ordering first, then fall back to input-first negotiation if needed.

    auto sendEarlyVideoEncoderBeginStreamingMessage = [&](const char* context) -> HRESULT {
        log_debug(std::string("Sending early MFT_MESSAGE_NOTIFY_BEGIN_STREAMING to H.264 MFT: ") + context);
        HRESULT beginHr = m_pVideoEncoderMFT->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
        log_debug(std::string("Early BEGIN_STREAMING result: ") + util::to_hex_string(beginHr));
        if (FAILED(beginHr)) {
            return beginHr;
        }
        videoEncoderBeginStreamingSentEarly = true;
        return S_OK;
    };

    if (!videoOutputTypeConfigured) {
        log_debug("Setting output media type (H.264) on H.264 MFT.");
        hr = m_pVideoEncoderMFT->SetOutputType(0, pVideoEncoderType.get(), 0);
    }
    if (!videoOutputTypeConfigured && FAILED(hr)) {
        log_debug("Video encoder SetOutputType failed. HR: " + util::format_hresult(hr));
        DumpTargetedH264FeatureAttributes(pVideoEncoderType.get(), "requested_video_output_type");
        DumpMfAttributesImpl(pVideoEncoderType.get(), "requested_video_output_type");
        DumpAvailableMediaTypes(m_pVideoEncoderMFT.get(), 0, true, "video_output_available_type");

        if (selectedEncoderLooksLikeMicrosoftDx12) {
            const HRESULT earlyBeginHr = sendEarlyVideoEncoderBeginStreamingMessage("dx12_output_retry");
            if (SUCCEEDED(earlyBeginHr)) {
                log_debug("Retrying requested output media type after BEGIN_STREAMING.");
                hr = m_pVideoEncoderMFT->SetOutputType(0, pVideoEncoderType.get(), 0);
                if (SUCCEEDED(hr)) {
                    log_debug("Requested output media type accepted after BEGIN_STREAMING.");
                } else {
                    log_debug("Requested output media type still rejected after BEGIN_STREAMING. HR: " + util::format_hresult(hr));
                }
            } else {
                log_debug("Early BEGIN_STREAMING probe failed before output retry. HR: " + util::format_hresult(earlyBeginHr));
            }
        }

        if (FAILED(hr) && selectedEncoderLooksLikeMicrosoftDx12) {
            struct RequestedOutputCandidateSpec {
                const char* label;
                bool includeProfile;
                std::optional<uint32_t> profileOverride;
                bool includeLowLatency;
                bool includePixelAspectRatio;
                bool includeInBandParameterSet;
                bool includeNaluLengthSet;
            };
            const RequestedOutputCandidateSpec requestedOutputCandidates[] = {
                {"requested_no_low_latency", true, std::nullopt, false, false, false, false},
                {"requested_no_low_latency_par", true, std::nullopt, false, true, false, false},
                {"requested_required_only", false, std::nullopt, false, false, false, false},
                {"requested_required_only_par", false, std::nullopt, false, true, false, false},
                {"requested_main_no_low_latency", true, static_cast<uint32_t>(eAVEncH264VProfile_Main), false, false, false, false},
                {"requested_main_no_low_latency_par", true, static_cast<uint32_t>(eAVEncH264VProfile_Main), false, true, false, false},
                {"requested_baseline_no_low_latency", true, static_cast<uint32_t>(eAVEncH264VProfile_Base), false, false, false, false},
                {"requested_baseline_no_low_latency_par", true, static_cast<uint32_t>(eAVEncH264VProfile_Base), false, true, false, false},
                {"requested_no_low_latency_par_inband_nalu", true, std::nullopt, false, true, true, true},
                {"requested_required_only_par_inband_nalu", false, std::nullopt, false, true, true, true},
                {"requested_main_no_low_latency_par_inband_nalu", true, static_cast<uint32_t>(eAVEncH264VProfile_Main), false, true, true, true},
                {"requested_baseline_no_low_latency_par_inband_nalu", true, static_cast<uint32_t>(eAVEncH264VProfile_Base), false, true, true, true},
            };
            auto buildRequestedOutputCandidate = [&](const RequestedOutputCandidateSpec& spec) -> winrt::com_ptr<IMFMediaType> {
                winrt::com_ptr<IMFMediaType> candidate;
                if (FAILED(MFCreateMediaType(candidate.put())) || !candidate) {
                    return nullptr;
                }
                if (FAILED(pVideoEncoderType->CopyAllItems(candidate.get()))) {
                    return nullptr;
                }
                if (!spec.includeLowLatency) {
                    candidate->DeleteItem(MF_LOW_LATENCY);
                }
                if (!spec.includeProfile) {
                    candidate->DeleteItem(MF_MT_VIDEO_PROFILE);
                } else if (spec.profileOverride.has_value()) {
                    if (FAILED(candidate->SetUINT32(MF_MT_VIDEO_PROFILE, spec.profileOverride.value()))) {
                        return nullptr;
                    }
                }
                if (spec.includePixelAspectRatio) {
                    if (FAILED(MFSetAttributeRatio(candidate.get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1))) {
                        return nullptr;
                    }
                } else {
                    candidate->DeleteItem(MF_MT_PIXEL_ASPECT_RATIO);
                }
                if (spec.includeInBandParameterSet) {
                    if (FAILED(candidate->SetUINT32(MF_MT_IN_BAND_PARAMETER_SET, TRUE))) {
                        return nullptr;
                    }
                } else {
                    candidate->DeleteItem(MF_MT_IN_BAND_PARAMETER_SET);
                }
                if (spec.includeNaluLengthSet) {
                    if (FAILED(candidate->SetUINT32(MF_NALU_LENGTH_SET, 1))) {
                        return nullptr;
                    }
                } else {
                    candidate->DeleteItem(MF_NALU_LENGTH_SET);
                }
                return candidate;
            };

            for (const auto& spec : requestedOutputCandidates) {
                const auto candidate = buildRequestedOutputCandidate(spec);
                if (!candidate) {
                    log_debug(std::string("Failed to build requested output media type candidate: ") + spec.label);
                    continue;
                }
                log_debug(std::string("Trying requested output media type candidate: ") + spec.label);
                const HRESULT candidateHr = m_pVideoEncoderMFT->SetOutputType(0, candidate.get(), 0);
                if (SUCCEEDED(candidateHr)) {
                    log_debug(std::string("Requested output media type candidate accepted: ") + spec.label);
                    pVideoEncoderType = candidate;
                    hr = candidateHr;
                    videoOutputTypeConfigured = true;
                    break;
                }
                log_debug(std::string("Requested output media type candidate rejected: ") + spec.label + " HR: " + util::format_hresult(candidateHr));
            }
        }

        winrt::com_ptr<IMFMediaType> fallbackOutputType;
        const HRESULT fallbackTypeHr = FAILED(hr) ? m_pVideoEncoderMFT->GetOutputAvailableType(0, 0, fallbackOutputType.put()) : S_OK;
        if (SUCCEEDED(hr)) {
            // already accepted after early-stream probe
        } else if (SUCCEEDED(fallbackTypeHr) && fallbackOutputType) {
            auto copyRequestedAttribute = [&](IMFMediaType* candidate, REFGUID key) {
                PROPVARIANT value;
                PropVariantInit(&value);
                const HRESULT getItemHr = pVideoEncoderType->GetItem(key, &value);
                if (SUCCEEDED(getItemHr)) {
                    const HRESULT setItemHr = candidate->SetItem(key, value);
                    if (FAILED(setItemHr)) {
                        log_debug("Failed to copy requested output attribute " + GuidToString(key) + ". HR: " + util::format_hresult(setItemHr));
                    }
                }
                PropVariantClear(&value);
            };
            struct OutputAttrCandidate {
                const GUID* guid;
                const char* label;
            };
            const OutputAttrCandidate outputAttrCandidates[] = {
                {&MF_MT_FRAME_SIZE, "frame_size"},
                {&MF_MT_FRAME_RATE, "frame_rate"},
                {&MF_MT_AVG_BITRATE, "avg_bitrate"},
                {&MF_MT_INTERLACE_MODE, "interlace"},
                {&MF_MT_VIDEO_PROFILE, "video_profile"},
                {&MF_LOW_LATENCY, "low_latency"}
            };
            auto buildOutputCandidate = [&](uint32_t mask) -> std::pair<winrt::com_ptr<IMFMediaType>, std::string> {
                winrt::com_ptr<IMFMediaType> candidate;
                if (FAILED(MFCreateMediaType(candidate.put())) || !candidate) {
                    return {nullptr, "candidate_build_failed"};
                }
                fallbackOutputType->CopyAllItems(candidate.get());
                std::string label = "available_output_type_base";
                for (size_t i = 0; i < std::size(outputAttrCandidates); ++i) {
                    if ((mask & (1u << i)) == 0) {
                        continue;
                    }
                    copyRequestedAttribute(candidate.get(), *outputAttrCandidates[i].guid);
                    label += "+";
                    label += outputAttrCandidates[i].label;
                }
                return {candidate, label};
            };

            for (uint32_t mask = 0; mask < (1u << std::size(outputAttrCandidates)); ++mask) {
                const auto candidateEntry = buildOutputCandidate(mask);
                if (!candidateEntry.first) {
                    continue;
                }
                log_debug("Trying output media type candidate: " + candidateEntry.second);
                const HRESULT candidateHr = m_pVideoEncoderMFT->SetOutputType(0, candidateEntry.first.get(), 0);
                if (SUCCEEDED(candidateHr)) {
                    log_debug("Output media type candidate accepted: " + candidateEntry.second);
                    pVideoEncoderType = candidateEntry.first;
                    hr = candidateHr;
                    videoOutputTypeConfigured = true;
                    break;
                }
                log_debug("Output media type candidate rejected: " + candidateEntry.second + " HR: " + util::format_hresult(candidateHr));
            }

            if (FAILED(hr)) {
                const HRESULT inputFirstHr = configureVideoEncoderInputType("input-first fallback after SetOutputType failure");
                if (SUCCEEDED(inputFirstHr)) {
                    log_debug("Retrying requested output media type after input-first fallback.");
                    hr = m_pVideoEncoderMFT->SetOutputType(0, pVideoEncoderType.get(), 0);
                    if (FAILED(hr)) {
                        log_debug("Requested output media type still rejected after input-first fallback. HR: " + util::format_hresult(hr));
                        DumpAvailableMediaTypes(m_pVideoEncoderMFT.get(), 0, true, "video_output_available_type_after_input");
                    } else {
                        log_debug("Requested output media type accepted after input-first fallback.");
                        videoOutputTypeConfigured = true;
                    }
                } else {
                    log_debug("Input-first fallback failed. Preserving original output-type failure path.");
                }
            }

            if (!videoOutputTypeConfigured && FAILED(hr)) {
                log_debug("All output media type candidates were rejected.");
                return hr;
            }
        } else {
            log_debug("Unable to fetch fallback output media type. HR: " + util::to_hex_string(fallbackTypeHr));
            return hr;
        }
    }
    videoOutputTypeConfigured = true;

    LUID selectedAdapterLuid = {};
    std::string selectedAdapterDescription;
    std::string selectedAdapterLuidString;
    if (TryGetD3DDeviceAdapterInfo(m_d3dDevice.get(), &selectedAdapterLuid, &selectedAdapterDescription)) {
        selectedAdapterLuidString = LuidToString(selectedAdapterLuid);
    }
    CaptureMetrics::GetInstance().SetEncoderSelectionSummary(
        selectedVideoEncoderFriendlyName,
        DetectEncoderVendor(selectedVideoEncoderFriendlyName),
        selectedAdapterDescription,
        selectedAdapterLuidString,
        m_selectedVideoMftIsD3D11Aware,
        omitNv12StrideForSelectedEncoder,
        m_rateControlMode,
        m_qualityPreset,
        m_lowLatencyMode,
        DescribeMediaTypeSummary(m_pVideoFormat.get()),
        DescribeMediaTypeSummary(pVideoEncoderType.get())
    );
    m_selectedVideoEncoderFriendlyName = selectedVideoEncoderFriendlyName;
    LogVideoEncoderCapacity("after_set_output_type", pVideoEncoderType.get());

    // If the encoder did not require input-first negotiation, configure input type now.
    if (!videoInputTypeConfigured) {
        hr = configureVideoEncoderInputType("normal post-output negotiation path");
        if (FAILED(hr)) {
            return hr;
        }
    } else {
        log_debug("Input media type already configured during input-first fallback.");
    }

    // Store ICodecAPI for runtime use (e.g. force-keyframe requests)
    if (pCodecAPI) {
        m_videoCodecApi = pCodecAPI;
    } else {
        (void)m_pVideoEncoderMFT->QueryInterface(IID_PPV_ARGS(m_videoCodecApi.put()));
    }
    InitializePrimaryTopologyRuntime();

    // Apply encoding parameters (adapted from ConfigureVideoEncoderType)
    if (pCodecAPI) {
        VARIANT var;
        {
            InitVariantFromUInt32(m_rateControlMode, &var);
            if (SUCCEEDED(pCodecAPI->IsSupported(&CODECAPI_AVEncCommonRateControlMode)) &&
                pCodecAPI->IsSupported(&CODECAPI_AVEncCommonRateControlMode) != S_FALSE) {
                hr = pCodecAPI->SetValue(&CODECAPI_AVEncCommonRateControlMode, &var);
                log_debug("Set CODECAPI_AVEncCommonRateControlMode to " + std::to_string(m_rateControlMode) + ". HR: " + util::to_hex_string(hr));
            } else {
                log_debug("CODECAPI_AVEncCommonRateControlMode not supported at runtime.");
            }
        }

        InitVariantFromUInt32(m_videoBitrate, &var); // Assuming m_videoBitrate is set
         // Check if CODECAPI_AVEncCommonMeanBitRate is supported
        if (SUCCEEDED(pCodecAPI->IsSupported(&CODECAPI_AVEncCommonMeanBitRate)) && pCodecAPI->IsSupported(&CODECAPI_AVEncCommonMeanBitRate) != S_FALSE) {
             hr = pCodecAPI->SetValue(&CODECAPI_AVEncCommonMeanBitRate, &var);
             log_debug("Set CODECAPI_AVEncCommonMeanBitRate to " + std::to_string(m_videoBitrate) + ". HR: " + util::to_hex_string(hr));
        } else {
            log_debug("CODECAPI_AVEncCommonMeanBitRate not supported, trying MF_MT_AVG_BITRATE (already on mediatype).");
        }

        const uint64_t derivedPeakBitrate =
            m_maxVideoBitrate > 0 ? static_cast<uint64_t>(m_maxVideoBitrate)
                                  : static_cast<uint64_t>(std::llround(static_cast<double>(m_videoBitrate) * m_peakBitrateRatio));
        const uint32_t peakBitrate =
            static_cast<uint32_t>(std::min<uint64_t>(derivedPeakBitrate, std::numeric_limits<uint32_t>::max()));
        InitVariantFromUInt32(peakBitrate, &var);
        if (SUCCEEDED(pCodecAPI->IsSupported(&CODECAPI_AVEncCommonMaxBitRate)) && pCodecAPI->IsSupported(&CODECAPI_AVEncCommonMaxBitRate) != S_FALSE) {
            hr = pCodecAPI->SetValue(&CODECAPI_AVEncCommonMaxBitRate, &var);
            log_debug("Set CODECAPI_AVEncCommonMaxBitRate to " + std::to_string(peakBitrate) + ". HR: " + util::to_hex_string(hr));
        } else {
            log_debug("CODECAPI_AVEncCommonMaxBitRate not supported.");
        }

        (void)SetCodecUInt32Property(pCodecAPI.get(), CODECAPI_AVEncCommonBufferSize,
            mediaSession::kMaxEncodedFrameBytes * 8, "CODECAPI_AVEncCommonBufferSize", "direct_post_types");

            {
            var.vt = VT_UI4;
            // Higher quality-vs-speed setting (0 = fastest, 100 = best quality).
            var.ulVal = m_qualityPreset;
            if (SUCCEEDED(pCodecAPI->IsSupported(&CODECAPI_AVEncCommonQualityVsSpeed)) && pCodecAPI->IsSupported(&CODECAPI_AVEncCommonQualityVsSpeed) != S_FALSE) {
                hr = pCodecAPI->SetValue(&CODECAPI_AVEncCommonQualityVsSpeed, &var);
                log_debug("Set CODECAPI_AVEncCommonQualityVsSpeed to " + std::to_string(m_qualityPreset) + ". HR: " + util::to_hex_string(hr));
            } else {
                log_debug("CODECAPI_AVEncCommonQualityVsSpeed not supported.");
            }
        }

        var.ulVal = m_gopSize;  // GOP size
         if (SUCCEEDED(pCodecAPI->IsSupported(&CODECAPI_AVEncMPVGOPSize)) && pCodecAPI->IsSupported(&CODECAPI_AVEncMPVGOPSize) != S_FALSE) {
            hr = pCodecAPI->SetValue(&CODECAPI_AVEncMPVGOPSize, &var);
            log_debug("Set CODECAPI_AVEncMPVGOPSize to " + std::to_string(m_gopSize) + ". HR: " + util::to_hex_string(hr));
        } else {
            log_debug("CODECAPI_AVEncMPVGOPSize not supported.");
        }

        var.ulVal = m_bFrames; // Enable B-frames
         if (SUCCEEDED(pCodecAPI->IsSupported(&CODECAPI_AVEncMPVDefaultBPictureCount)) && pCodecAPI->IsSupported(&CODECAPI_AVEncMPVDefaultBPictureCount) != S_FALSE) {
            hr = pCodecAPI->SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &var);
            log_debug("Set CODECAPI_AVEncMPVDefaultBPictureCount to " + std::to_string(m_bFrames) + ". HR: " + util::to_hex_string(hr));
        } else {
            log_debug("CODECAPI_AVEncMPVDefaultBPictureCount not supported.");
        }

        var.vt = VT_BOOL;
        var.boolVal = m_lowLatencyMode ? VARIANT_TRUE : VARIANT_FALSE; // Low latency mode
        if (SUCCEEDED(pCodecAPI->IsSupported(&CODECAPI_AVLowLatencyMode)) && pCodecAPI->IsSupported(&CODECAPI_AVLowLatencyMode) != S_FALSE) {
            hr = pCodecAPI->SetValue(&CODECAPI_AVLowLatencyMode, &var);
            log_debug("Set CODECAPI_AVLowLatencyMode to " + std::string(m_lowLatencyMode ? "TRUE" : "FALSE") + ". HR: " + util::to_hex_string(hr));
        } else {
            log_debug("CODECAPI_AVLowLatencyMode not supported.");
        }

        // Additional high-FPS optimization settings

        // Set CODECAPI_AVEncCommonRealTime for real-time encoding.
        const bool realTimeMode = true;
        var.vt = VT_BOOL;
        var.boolVal = realTimeMode ? VARIANT_TRUE : VARIANT_FALSE;
        if (SUCCEEDED(pCodecAPI->IsSupported(&CODECAPI_AVEncCommonRealTime)) && pCodecAPI->IsSupported(&CODECAPI_AVEncCommonRealTime) != S_FALSE) {
            hr = pCodecAPI->SetValue(&CODECAPI_AVEncCommonRealTime, &var);
            log_debug(
                "Set CODECAPI_AVEncCommonRealTime to " +
                std::string(realTimeMode ? "TRUE" : "FALSE") +
                ". HR: " +
                util::to_hex_string(hr)
            );
        } else {
            log_debug("CODECAPI_AVEncCommonRealTime not supported.");
        }

        // Keep both low-latency surfaces aligned when applying an override.
        var.vt = VT_BOOL;
        var.boolVal = m_lowLatencyMode ? VARIANT_TRUE : VARIANT_FALSE;
        if (SUCCEEDED(pCodecAPI->IsSupported(&CODECAPI_AVEncCommonLowLatency)) && pCodecAPI->IsSupported(&CODECAPI_AVEncCommonLowLatency) != S_FALSE) {
            hr = pCodecAPI->SetValue(&CODECAPI_AVEncCommonLowLatency, &var);
            log_debug(
                "Set CODECAPI_AVEncCommonLowLatency to " +
                std::string(m_lowLatencyMode ? "TRUE" : "FALSE") +
                ". HR: " +
                util::to_hex_string(hr)
            );
        } else {
            log_debug("CODECAPI_AVEncCommonLowLatency not supported.");
        }

#ifdef CODECAPI_AVEncSliceControlMode

#endif

#ifdef CODECAPI_AVEncSliceControlSize

#endif

    } else {
        log_debug("ICodecAPI not supported by the H.264 MFT. Some encoding parameters might not be set.");
    }

    auto primaryRuntime = GetPrimaryTopologyRuntimeSnapshot();
    if (!primaryRuntime || !primaryRuntime->encoderMft) {
        return MF_E_NOT_INITIALIZED;
    }
    std::lock_guard<std::mutex> lifecycleLock(primaryRuntime->lifecycleMutex);
    mediaSession::EncoderRuntimePump pump(*this, m_output);

    // Start the MFT
    if (!videoEncoderBeginStreamingSentEarly) {
        log_debug("Sending MFT_MESSAGE_NOTIFY_BEGIN_STREAMING to H.264 MFT");
        RETURN_IF_FAILED(primaryRuntime->encoderMft->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0));
    } else {
        log_debug("Skipping duplicate H.264 MFT BEGIN_STREAMING because the early-stream probe already sent it.");
    }
    if (!videoEncoderStartMessagesSentEarly) {
        log_debug("Sending MFT_MESSAGE_NOTIFY_START_OF_STREAM to H.264 MFT");
        RETURN_IF_FAILED(primaryRuntime->encoderMft->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0));
        primaryRuntime->streaming = true;
    } else {
        primaryRuntime->streaming = true;
        log_debug("Skipping duplicate H.264 MFT START_OF_STREAM because the early-stream probe already sent it.");
    }

    // Attempt to drain any initial events or format changes immediately after start of stream
    log_debug("Attempting initial drain of H.264 MFT immediately after start of stream notification.");
    HRESULT initialDrainHr = primaryRuntime->async
        ? pump.PumpEvents(*primaryRuntime, "VideoEncoderMFT_InitialPump")
        : pump.DrainOutput(*primaryRuntime, "VideoEncoderMFT_InitialDrain");
    if (FAILED(initialDrainHr) && initialDrainHr != MF_E_TRANSFORM_NEED_MORE_INPUT) {
        log_debug("Initial drain of H.264 MFT failed. HR: " + util::to_hex_string(initialDrainHr));
    } else {
        log_debug("Initial drain of H.264 MFT completed (or needs more input). HR: " + util::to_hex_string(initialDrainHr));
    }
    LogVideoEncoderCapacity("post_start");

    log_debug("H.264 Video MFT Integration complete.");

    // Get and Enqueue Video Config (SPS/PPS)
    winrt::com_ptr<IMFMediaType> pVideoOutputMediaType;
    hr = primaryRuntime->encoderMft->GetOutputCurrentType(0, pVideoOutputMediaType.put());
    if (SUCCEEDED(hr) && pVideoOutputMediaType) {
        primaryRuntime->outputTypeSummary = DescribeMediaTypeSummary(pVideoOutputMediaType.get());

        UINT32 currentProfile = 0;
        if (SUCCEEDED(pVideoOutputMediaType->GetUINT32(MF_MT_VIDEO_PROFILE, &currentProfile))) {
            log_debug("Current H.264 output profile: " + std::to_string(currentProfile));
        }
        UINT32 currentLevel = 0;
        if (SUCCEEDED(pVideoOutputMediaType->GetUINT32(MF_MT_VIDEO_LEVEL, &currentLevel))) {
            log_debug("Current H.264 output level: " + std::to_string(currentLevel));
        }
        LogVideoEncoderCapacity("current_output_type", pVideoOutputMediaType.get());
        (void)UpdateEncoderRuntimeSequenceHeader(
            *primaryRuntime,
            pVideoOutputMediaType.get(),
            "current_output_type");
    } else {
        primaryRuntime->outputTypeSummary = DescribeMediaTypeSummary(pVideoEncoderType.get());
        log_debug("Failed to get current video output type from MFT. HR: " + util::to_hex_string(hr));
    }
    primaryRuntime->active = false;
    LogEncoderRuntimeStage(*primaryRuntime, "encoder-configured", "complete");

    }
    // --- End H.264 Video MFT Integration ---

    if (m_pipelineMode == PipelineMode::Topology) {
        const HRESULT branchHr = CreateTopologyBranchEncoders();
        if (branchHr != S_OK) {
            log_debug("Failed to configure topology secondary branches. HR: " + util::to_hex_string(branchHr));
            UpdateTopologyMetricsSnapshot();
            return branchHr;
        }
    } else {
        UpdateTopologyMetricsSnapshot();
    }

    if (m_bStopping.load(std::memory_order_acquire)) return S_FALSE;
    auto admittedRuntimes = GetTopologyBranchSnapshot();
    admittedRuntimes.insert(admittedRuntimes.begin(), GetPrimaryTopologyRuntimeSnapshot());
    std::vector<std::unique_lock<std::mutex>> admissionLocks;
    for (const auto& runtime : admittedRuntimes) {
        if (!runtime) return E_UNEXPECTED;
        admissionLocks.emplace_back(runtime->lifecycleMutex);
        if (runtime->firstInputSeen || runtime->frameProcessCount || runtime->outputSamples || runtime->nextInputDueTimestamp)
            return E_UNEXPECTED;
    }
    CaptureMetrics::GetInstance().AdmitEncoderStart();
    for (const auto& runtime : admittedRuntimes) {
        runtime->active = true;
        mediaSession::EncoderRuntimePump admittedPump(*this, m_output);
        if (runtime->useBeginGetEventLoop) RETURN_IF_FAILED(admittedPump.ArmBeginGetEvent(*runtime));
        RETURN_IF_FAILED(admittedPump.Start(*runtime));
    }
    log_debug("Media types configured.");
    return S_OK;
}

HRESULT MediaSessionManager::CreateTopologyBranchEncoders() {
    if (m_bStopping.load(std::memory_order_acquire)) return S_FALSE;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(4000);
    for (const auto& runtime : GetTopologyBranchSnapshot()) {
        const auto result = RetireEncoderRuntime(*runtime, deadline);
        if (result.disposition != mediaSession::RetirementDisposition::Retired)
            return FAILED(result.hresult) ? result.hresult : HRESULT_FROM_WIN32(WAIT_TIMEOUT);
    }
    {
        std::lock_guard<std::mutex> lock(m_topologyBranchesMutex);
        m_topologyBranches.clear();
    }
    if (m_bStopping.load(std::memory_order_acquire)) return S_FALSE;

    if (m_pipelineMode != PipelineMode::Topology || m_encoderParams.topologyBranches.empty()) {
        UpdateTopologyMetricsSnapshot();
        return S_OK;
    }

    {
        std::lock_guard<std::mutex> topologyLock(m_topologyBranchesMutex);
        m_topologyBranches.reserve(m_encoderParams.topologyBranches.size());
    }
    uint32_t previousBranchWidth = 0;
    uint32_t previousBranchHeight = 0;
    for (size_t i = 0; i < m_encoderParams.topologyBranches.size(); ++i) {
        if (m_bStopping.load(std::memory_order_acquire)) return S_FALSE;
        const auto& config = m_encoderParams.topologyBranches[i];
        const bool primaryKnown = m_width > 0 && m_height > 0;
        uint32_t branchWidth = config.width;
        uint32_t branchHeight = config.height;
        if (primaryKnown && (branchWidth >= m_width || branchHeight >= m_height)) {
            const uint32_t divisor = 1u << static_cast<uint32_t>(i + 1);
            branchWidth = AlignEvenAtLeastTwoU32(static_cast<uint32_t>(m_width) / divisor);
            branchHeight = AlignEvenAtLeastTwoU32(static_cast<uint32_t>(m_height) / divisor);
            log_debug(
                "Topology branch " + std::to_string(i + 1) + " config " +
                std::to_string(config.width) + "x" + std::to_string(config.height) +
                " is stale against live primary " + std::to_string(m_width) + "x" + std::to_string(m_height) +
                "; re-derived " + std::to_string(branchWidth) + "x" + std::to_string(branchHeight)
            );
        }
        const bool belowMinimum = branchWidth < kMinTopologyBranchWidth || branchHeight < kMinTopologyBranchHeight;
        const bool notStrictlySmaller = primaryKnown && (branchWidth >= m_width || branchHeight >= m_height);
        const bool notDecreasing = previousBranchWidth > 0 &&
            (branchWidth >= previousBranchWidth || branchHeight >= previousBranchHeight);
        if (belowMinimum || notStrictlySmaller || notDecreasing) {
            log_debug(
                "Topology branch " + std::to_string(i + 1) + " dropped: " +
                std::to_string(branchWidth) + "x" + std::to_string(branchHeight) +
                " is not a usable ladder step below primary " +
                std::to_string(m_width) + "x" + std::to_string(m_height)
            );
            continue;
        }
        previousBranchWidth = branchWidth;
        previousBranchHeight = branchHeight;

        auto branch = std::make_shared<mediaSession::EncoderRuntime>();
        branch->deviceLoss = m_deviceLoss;
        branch->captureIdentity = m_captureIdentity;
        branch->branchIndex = static_cast<uint32_t>(i + 1);
        branch->width = branchWidth;
        branch->height = branchHeight;
        branch->fps = config.fps;
        branch->configuredBitrate = config.bitrate;
        branch->bitrate = config.bitrate;
        branch->appliedBitrate = config.bitrate;
        branch->temporalLayerCount = config.temporalLayerCount;
        branch->sampleDurationHns = branch->fps > 0
            ? static_cast<LONGLONG>(10'000'000LL / branch->fps)
            : 0;
        branch->inputCadenceHns = branch->sampleDurationHns;

        const HRESULT hr = CreateTopologyBranchEncoder(*branch);
        if (hr != S_OK) {
            branch->lastErrorHr = static_cast<int32_t>(hr);
            {
                std::lock_guard<std::mutex> topologyLock(m_topologyBranchesMutex);
                m_topologyBranches.push_back(branch);
            }
            UpdateTopologyMetricsSnapshot();
            return hr;
        }

        {
            std::lock_guard<std::mutex> topologyLock(m_topologyBranchesMutex);
            m_topologyBranches.push_back(branch);
        }


    }

    UpdateTopologyMetricsSnapshot();
    return S_OK;
}

HRESULT MediaSessionManager::ConfigureTopologyEncoderRuntime(
    mediaSession::EncoderRuntime& runtime,
    IMFActivate* activate,
    const std::string& encoderFriendlyName,
    winrt::com_ptr<IMFMediaType>& negotiatedInputType,
    winrt::com_ptr<IMFMediaType>& negotiatedOutputType) {
    std::lock_guard<std::mutex> lifecycleLock(runtime.lifecycleMutex);
    auto fail = [&](HRESULT hr, const std::string& message) -> HRESULT {
        runtime.active = false;
        runtime.lastErrorHr = static_cast<int32_t>(FAILED(hr) ? hr : E_FAIL);
        if (!message.empty()) {
            log_debug(message + " HR: " + util::to_hex_string(hr));
        }
        return FAILED(hr) ? hr : E_FAIL;
    };

    negotiatedInputType = nullptr;
    negotiatedOutputType = nullptr;

    runtime.boundaryContext = {};
    runtime.boundaryContext.captureEpoch = CaptureMetrics::GetInstance().BoundaryEvidence().Epoch();
    runtime.boundaryGeneration = captureBoundary::Recorder::NextRuntime();
    runtime.encoderName = encoderFriendlyName;
    runtime.fallbackReason.clear();
    runtime.outputTypeSummary.clear();
    runtime.sequenceHeader.clear();
    runtime.active = false;
    runtime.async = false;
    runtime.supportsConfigEvent = false;
    runtime.selectedMftIsD3D11Aware = false;
    runtime.loggedRuntimeCapacity = false;
    runtime.loggedBitstreamProfile = false;
    runtime.pendingNeedInput.store(0, std::memory_order_release);
    runtime.forceKeyframePending.store(false, std::memory_order_release);
    runtime.eventPumpRunning.store(false, std::memory_order_release);
    runtime.outputSamples = 0;
    runtime.outputBytes = 0;
    runtime.cachedParameterSetPrefixAddedFrames = 0;
    runtime.cachedParameterSetPrefixAddedBytes = 0;
    runtime.keyframes = 0;
    runtime.firstOutputLatencyMs = 0.0;
    runtime.firstInputSeen = false;
    runtime.firstOutputSeen = false;
    runtime.firstInputAt = {};
    runtime.sampleDurationHns = runtime.fps > 0
        ? static_cast<LONGLONG>(10'000'000LL / runtime.fps)
        : 0;
    runtime.inputCadenceHns = runtime.sampleDurationHns;
    runtime.nextInputDueTimestamp = 0;
    runtime.useBeginGetEventLoop = false;
    runtime.useDedicatedEventPump = false;
    runtime.useEncodingParametersEvent = false;
    runtime.encodingParametersEventSent = false;
    runtime.frameProcessCount = 0;
    runtime.useD3D11SurfaceInput = false;
    runtime.useGpuResize = !runtime.primary && (runtime.width != m_width || runtime.height != m_height);
    runtime.sourceWidth = m_width;
    runtime.sourceHeight = m_height;
    runtime.nextSurfaceSlotIndex = 0;
    runtime.codecApi = nullptr;
    runtime.eventGenerator = nullptr;
    runtime.videoProcessorEnumerator = nullptr;
    runtime.videoProcessor = nullptr;
    for (auto& slot : runtime.surfaceSlots) {
        slot.texture = nullptr;
        slot.outputView = nullptr;
    }
    for (auto& slot : runtime.shaderSurfaceSlots) {
        slot.texture = nullptr;
        slot.yPlaneUav = nullptr;
        slot.uvPlaneUav = nullptr;
    }
    if (runtime.pendingSample.sample || runtime.eventPumpThread.joinable()) return E_UNEXPECTED;

    if (!runtime.encoderMft) {
        if (!activate) {
            return fail(MF_E_TOPO_CODEC_NOT_FOUND, "Topology encoder runtime activate is missing");
        }

        const HRESULT activateHr = activate->ActivateObject(IID_PPV_ARGS(runtime.encoderMft.put()));
        if (FAILED(activateHr) || !runtime.encoderMft) {
            return fail(
                FAILED(activateHr) ? activateHr : E_FAIL,
                "Failed to activate topology encoder runtime '" + encoderFriendlyName + "'");
        }

        const HRESULT detachHr = activate->DetachObject();
        if (FAILED(detachHr) && detachHr != E_NOTIMPL) {
            log_debug(
                "Topology encoder runtime '" + encoderFriendlyName +
                "' activate DetachObject failed. HR: " + util::to_hex_string(detachHr)
            );
        }
    }

    const bool encoderLooksLikeNvidia =
        encoderFriendlyName.find("NVIDIA") != std::string::npos;
    const bool encoderLooksLikeMicrosoftDx12 =
        encoderFriendlyName.find("Microsoft AVC DX12 Encoder") != std::string::npos;

    if (runtime.primary &&
        encoderLooksLikeNvidia) {
        m_qualityPreset = NVIDIA_DEFAULT_QUALITY_PRESET;
        log_debug(
            "Using NVIDIA default CODECAPI_AVEncCommonQualityVsSpeed=" +
            std::to_string(m_qualityPreset) +
            " for topology runtime."
        );
    }

    winrt::com_ptr<IMFAttributes> runtimeAttributes;
    const HRESULT attributesHr = runtime.encoderMft->GetAttributes(runtimeAttributes.put());
    if (SUCCEEDED(attributesHr) && runtimeAttributes) {
        RETURN_IF_FAILED(UnlockAsyncMft(runtimeAttributes.get()));

        UINT32 d3d11Aware = FALSE;
        if (SUCCEEDED(runtimeAttributes->GetUINT32(MF_SA_D3D11_AWARE, &d3d11Aware))) {
            runtime.selectedMftIsD3D11Aware = (d3d11Aware != FALSE);
            log_debug(
                DescribeEncoderRuntimeLabel(runtime) +
                " activated MF_SA_D3D11_AWARE=" + std::to_string(d3d11Aware)
            );
        }

        UINT32 asyncMft = FALSE;
        if (SUCCEEDED(runtimeAttributes->GetUINT32(MF_TRANSFORM_ASYNC, &asyncMft)) && asyncMft) {
            runtime.async = true;
        }

        UINT32 supportsConfigEvent = FALSE;
        if (SUCCEEDED(runtimeAttributes->GetUINT32(MFT_ENCODER_SUPPORTS_CONFIG_EVENT, &supportsConfigEvent)) && supportsConfigEvent) {
            runtime.supportsConfigEvent = true;
        }

        if (runtime.primary) {

            LogVideoEncoderAdapterBinding(runtimeAttributes.get(), "activated_video_mft");
        }
    } else {
        return fail(FAILED(attributesHr) ? attributesHr : E_UNEXPECTED,
            "Failed to get attributes from activated topology encoder runtime");
    }

    if (encoderLooksLikeNvidia && !runtime.selectedMftIsD3D11Aware) {
        runtime.selectedMftIsD3D11Aware = true;
        log_debug("Treating NVIDIA topology encoder runtime as D3D11-aware.");
    }

    if (encoderLooksLikeMicrosoftDx12 ) {
        runtime.selectedMftIsD3D11Aware = false;
        log_debug(
            "Rejecting Microsoft AVC DX12 topology encoder runtime because allowDx12D3D11Path=false."
        );
    }

    if (!runtime.selectedMftIsD3D11Aware) {
        runtime.fallbackReason = "encoder_not_d3d11_aware";
        return fail(
            MF_E_UNSUPPORTED_D3D_TYPE,
            DescribeEncoderRuntimeLabel(runtime) + " requires D3D11 input but encoder '" + encoderFriendlyName + "' is not D3D11-aware");
    }

    runtime.useD3D11SurfaceInput = true;

    if (SUCCEEDED(runtime.encoderMft->QueryInterface(IID_PPV_ARGS(runtime.eventGenerator.put()))) && runtime.eventGenerator) {
        runtime.async = true;
    } else {
        runtime.eventGenerator = nullptr;
    }

    runtime.useBeginGetEventLoop =
        runtime.async &&
        UseCallbackEncoderEvents();
    runtime.useDedicatedEventPump =
        false;
    runtime.useEncodingParametersEvent =
        false;

    (void)runtime.encoderMft->QueryInterface(IID_PPV_ARGS(runtime.codecApi.put()));
    if (runtime.codecApi) {
        const std::string codecStage =
            runtime.primary
                ? "topology_primary_before_media_types"
                : "topology_branch_before_media_types";
        auto setStaticUInt32Property = [&](const GUID& property, uint32_t value, const char* propertyName) {
            (void)SetCodecUInt32Property(
                runtime.codecApi.get(),
                property,
                value,
                propertyName,
                codecStage.c_str());
        };

#ifdef CODECAPI_AVEncVideoTemporalLayerCount
        if (runtime.temporalLayerCount > 0) {
            log_debug(
                DescribeEncoderRuntimeLabel(runtime) +
                " applying CODECAPI_AVEncVideoTemporalLayerCount=" +
                std::to_string(runtime.temporalLayerCount));
            setStaticUInt32Property(
                CODECAPI_AVEncVideoTemporalLayerCount,
                runtime.temporalLayerCount,
                "CODECAPI_AVEncVideoTemporalLayerCount");
        }
#else
        if (runtime.temporalLayerCount > 0) {
            log_debug("CODECAPI_AVEncVideoTemporalLayerCount is unavailable in the current Windows SDK headers.");
        }
#endif

        if (encoderLooksLikeMicrosoftDx12) {
            log_debug(
                "Skipping topology runtime pre-type rate-control properties for Microsoft AVC DX12 Encoder HMFT."
            );
        } else {
            setStaticUInt32Property(
                CODECAPI_AVEncCommonRateControlMode,
                m_rateControlMode,
                "CODECAPI_AVEncCommonRateControlMode");
        }

        if (!encoderLooksLikeMicrosoftDx12 && !m_encoderParams.useDefaultMaxNumRefFrame.value_or(false)) {
            setStaticUInt32Property(
                CODECAPI_AVEncVideoMaxNumRefFrame,
                m_encoderParams.maxNumRefFrame.value_or(1),
                "CODECAPI_AVEncVideoMaxNumRefFrame");
        }
    }

    const bool omitNv12Stride = encoderLooksLikeNvidia;
    const UINT32 runtimeMaxBitrate = runtime.primary
        ? std::max(
            runtime.configuredBitrate,
            m_maxVideoBitrate > 0 ? m_maxVideoBitrate : runtime.configuredBitrate)
        : std::max(
            runtime.configuredBitrate,
            runtime.appliedBitrate > 0 ? runtime.appliedBitrate : runtime.configuredBitrate);

    RETURN_IF_FAILED(MFCreateMediaType(negotiatedInputType.put()));
    RETURN_IF_FAILED(mediaSession::ConfigureCommonVideoType(
        negotiatedInputType.get(),
        MFVideoFormat_NV12,
        runtime.width,
        runtime.height,
        runtime.fps,
        omitNv12Stride));
    RETURN_IF_FAILED(negotiatedInputType->SetUINT32(MF_SA_D3D11_AWARE, TRUE));

    RETURN_IF_FAILED(EnsureDxgiDeviceManager());
    const HRESULT d3dManagerHr = runtime.encoderMft->ProcessMessage(
        MFT_MESSAGE_SET_D3D_MANAGER,
        reinterpret_cast<ULONG_PTR>(m_dxgiDeviceManager.get()));
    if (FAILED(d3dManagerHr)) {
        return fail(
            d3dManagerHr,
            DescribeEncoderRuntimeLabel(runtime) + " failed to accept MFT_MESSAGE_SET_D3D_MANAGER");
    }

    RETURN_IF_FAILED(MFCreateMediaType(negotiatedOutputType.put()));
    RETURN_IF_FAILED(mediaSession::ConfigureVideoEncoderType(
        negotiatedOutputType.get(),
        MakeH264EncoderTypeConfig(
            runtime.width,
            runtime.height,
            runtime.fps,
            runtime.bitrate,
            runtimeMaxBitrate,
            m_qualityPreset)));

    HRESULT hr = runtime.encoderMft->SetOutputType(0, negotiatedOutputType.get(), 0);
    if (FAILED(hr)) {
        hr = runtime.encoderMft->SetInputType(0, negotiatedInputType.get(), 0);
        if (FAILED(hr)) {
            return fail(
                hr,
                DescribeEncoderRuntimeLabel(runtime) + " failed to set NV12 input type");
        }
        hr = runtime.encoderMft->SetOutputType(0, negotiatedOutputType.get(), 0);
        if (FAILED(hr)) {
            return fail(
                hr,
                DescribeEncoderRuntimeLabel(runtime) + " failed to set H.264 output type");
        }
    } else {
        hr = runtime.encoderMft->SetInputType(0, negotiatedInputType.get(), 0);
        if (FAILED(hr)) {
            return fail(
                hr,
                DescribeEncoderRuntimeLabel(runtime) + " failed to set NV12 input type after output negotiation");
        }
    }

    if (runtime.codecApi) {
        const std::string runtimeStage =
            runtime.primary
                ? "topology_primary_post_types"
                : "topology_branch_post_types";
        auto setRuntimeUInt32 = [&](const GUID& property, uint32_t value, const char* propertyName) {
            (void)SetCodecUInt32Property(runtime.codecApi.get(), property, value, propertyName, runtimeStage.c_str());
        };
        auto setRuntimeBool = [&](const GUID& property, bool value, const char* propertyName) {
            const HRESULT supportedHr = runtime.codecApi->IsSupported(&property);
            if (FAILED(supportedHr) || supportedHr == S_FALSE) {
                log_debug(
                    "ICodecAPI set[" + runtimeStage + "]: " + propertyName +
                    " unsupported. isSupportedHr=" + util::to_hex_string(supportedHr)
                );
                return;
            }
            VARIANT var;
            VariantInit(&var);
            var.vt = VT_BOOL;
            var.boolVal = value ? VARIANT_TRUE : VARIANT_FALSE;
            const HRESULT setHr = runtime.codecApi->SetValue(&property, &var);
            log_debug(
                "ICodecAPI set[" + runtimeStage + "]: " + propertyName +
                "=" + std::string(value ? "TRUE" : "FALSE") +
                " setHr=" + util::to_hex_string(setHr)
            );
        };

        {
            setRuntimeUInt32(
                CODECAPI_AVEncCommonRateControlMode,
                m_rateControlMode,
                "CODECAPI_AVEncCommonRateControlMode");
        }
        setRuntimeUInt32(
            CODECAPI_AVEncCommonMeanBitRate,
            runtime.bitrate,
            "CODECAPI_AVEncCommonMeanBitRate");
        setRuntimeUInt32(
            CODECAPI_AVEncCommonMaxBitRate,
            runtimeMaxBitrate,
            "CODECAPI_AVEncCommonMaxBitRate");

        setRuntimeUInt32(
            CODECAPI_AVEncCommonBufferSize,
            mediaSession::kMaxEncodedFrameBytes * 8,
            "CODECAPI_AVEncCommonBufferSize");

        {
            setRuntimeUInt32(
                CODECAPI_AVEncCommonQualityVsSpeed,
                m_qualityPreset,
                "CODECAPI_AVEncCommonQualityVsSpeed");
        }

        setRuntimeUInt32(
            CODECAPI_AVEncMPVGOPSize,
            m_gopSize,
            "CODECAPI_AVEncMPVGOPSize");
        setRuntimeUInt32(
            CODECAPI_AVEncMPVDefaultBPictureCount,
            m_bFrames,
            "CODECAPI_AVEncMPVDefaultBPictureCount");
        setRuntimeBool(
            CODECAPI_AVLowLatencyMode,
            m_lowLatencyMode,
            "CODECAPI_AVLowLatencyMode");
        setRuntimeBool(
            CODECAPI_AVEncCommonRealTime,
            true,
            "CODECAPI_AVEncCommonRealTime");
        setRuntimeBool(
            CODECAPI_AVEncCommonLowLatency,
            m_lowLatencyMode,
            "CODECAPI_AVEncCommonLowLatency");

#ifdef CODECAPI_AVEncSliceControlMode

#endif

#ifdef CODECAPI_AVEncSliceControlSize

#endif

    }

    RETURN_IF_FAILED(runtime.encoderMft->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0));
    RETURN_IF_FAILED(runtime.encoderMft->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0));
    runtime.streaming = true;

    const std::string initialContext =
        runtime.primary ? "TopologyPrimary_InitialPump" : "TopologyBranch_InitialPump";
    mediaSession::EncoderRuntimePump pump(*this, m_output);
    const HRESULT initialHr = runtime.async
        ? pump.PumpEvents(runtime, initialContext)
        : pump.DrainOutput(runtime, runtime.primary ? "TopologyPrimary_InitialDrain" : "TopologyBranch_InitialDrain");
    if (FAILED(initialHr) && initialHr != MF_E_TRANSFORM_NEED_MORE_INPUT) {
        return fail(
            initialHr,
            DescribeEncoderRuntimeLabel(runtime) + " initial drain/pump failed");
    }

    winrt::com_ptr<IMFMediaType> currentOutputType;
    const HRESULT currentTypeHr = runtime.encoderMft->GetOutputCurrentType(0, currentOutputType.put());
    if (SUCCEEDED(currentTypeHr) && currentOutputType) {
        runtime.outputTypeSummary = DescribeMediaTypeSummary(currentOutputType.get());
        (void)UpdateEncoderRuntimeSequenceHeader(
            runtime,
            currentOutputType.get(),
            runtime.primary ? "topology_primary_current_output_type" : "topology_branch_current_output_type");
        negotiatedOutputType = currentOutputType;
    } else {
        runtime.outputTypeSummary = DescribeMediaTypeSummary(negotiatedOutputType.get());
        runtime.sequenceHeader.clear();
    }

    runtime.active = false;
    runtime.lastErrorHr = 0;
    LogEncoderRuntimeStage(runtime, "encoder-configured", "complete");

    return S_OK;
}

HRESULT MediaSessionManager::CreateTopologyBranchEncoder(mediaSession::EncoderRuntime& branch) {
    winrt::com_ptr<IMFActivate> branchActivate;
    std::string branchEncoderFriendlyName = m_selectedVideoEncoderFriendlyName;
    if (!branchEncoderFriendlyName.empty()) {
        const HRESULT namedSelectHr = mediaSession::encoderSelection::SelectNamedVideoEncoderActivate(
            m_d3dDevice.get(),
            branchEncoderFriendlyName,
            branchActivate);
        if (FAILED(namedSelectHr)) {
            log_debug(
                "Topology branch " + std::to_string(branch.branchIndex) +
                " failed to create fresh activate for '" + branchEncoderFriendlyName +
                "'. Falling back to stored activate. HR: " + util::to_hex_string(namedSelectHr)
            );
            branchActivate = m_selectedVideoEncoderActivate;
        }
    } else {
        branchActivate = m_selectedVideoEncoderActivate;
    }

    if (!branchActivate) {
        branch.lastErrorHr = static_cast<int32_t>(MF_E_TOPO_CODEC_NOT_FOUND);
        return MF_E_TOPO_CODEC_NOT_FOUND;
    }

    branch.encoderMft = nullptr;
    winrt::com_ptr<IMFMediaType> branchInputType;
    winrt::com_ptr<IMFMediaType> branchOutputType;
    return ConfigureTopologyEncoderRuntime(
        branch,
        branchActivate.get(),
        branchEncoderFriendlyName,
        branchInputType,
        branchOutputType);
}

void MediaSessionManager::LogEncoderRuntimeStage(mediaSession::EncoderRuntime& runtime,
    const char* name, const char* phase, HRESULT hresult) {
    if (std::strcmp(name, "encoder-output-settlement") == 0) {
        std::lock_guard lock(runtime.outputMutex);
        log_retirement_stage(name, phase, runtime.captureIdentity, reinterpret_cast<uint64_t>(&runtime),
            runtime.branchIndex, hresult, runtime.outputDeliveries.size(), runtime.outputActive, runtime.EventMode());
    } else {
        std::lock_guard lock(runtime.callbacks->mutex);
        log_retirement_stage(name, phase, runtime.captureIdentity, reinterpret_cast<uint64_t>(&runtime),
            runtime.branchIndex, hresult, runtime.callbacks->queued, runtime.callbacks->active, runtime.EventMode());
    }
}

mediaSession::RetirementResult MediaSessionManager::SynchronizeD3DForResourceRetirement(
    mediaSession::EncoderRuntime& runtime, mediaSession::RetirementDeadline deadline) {
    using mediaSession::RetirementDisposition;
    if (m_deviceLoss->Lost()) {
        const auto outcome = m_deviceLoss->Outcome().value();
        return {RetirementDisposition::Failed,
            outcome.removedReason != S_OK ? outcome.removedReason : outcome.operationHr};
    }
    if (!m_contextGate || !m_contextGate->IsReady() || !m_d3dDevice) return {};
    LogEncoderRuntimeStage(runtime, "gpu-wait", "enter");
    D3D11_QUERY_DESC desc{};
    desc.Query = D3D11_QUERY_EVENT;
    winrt::com_ptr<ID3D11Query> query;
    HRESULT hr = m_d3dDevice->CreateQuery(&desc, query.put());
    if (FAILED(hr)) {
        LogEncoderRuntimeStage(runtime, "gpu-wait", "complete", hr);
        return {RetirementDisposition::Failed, hr};
    }
    {
        auto context = m_contextGate->Lock();
        context->ClearState();
        context->End(query.get());
        context->Flush();
    }
    for (;;) {
        if (std::chrono::steady_clock::now() >= deadline)
            return {RetirementDisposition::DeadlineExceeded, HRESULT_FROM_WIN32(WAIT_TIMEOUT)};
        {
            auto context = m_contextGate->Lock();
                hr = context->GetData(query.get(), nullptr, 0, D3D11_ASYNC_GETDATA_DONOTFLUSH);
        }
        if (FAILED(hr)) m_deviceLoss->Check("retirement-gpu-wait", hr);
        if (hr == S_OK || FAILED(hr)) break;
        if (std::chrono::steady_clock::now() >= deadline) {
            LogEncoderRuntimeStage(runtime, "gpu-wait", "pending",
                HRESULT_FROM_WIN32(WAIT_TIMEOUT));
            return {RetirementDisposition::DeadlineExceeded, HRESULT_FROM_WIN32(WAIT_TIMEOUT)};
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
    LogEncoderRuntimeStage(runtime, "gpu-wait", "complete", hr);
    if (FAILED(hr)) return {RetirementDisposition::Failed, hr};
    return {std::chrono::steady_clock::now() > deadline
        ? RetirementDisposition::DeadlineExceeded : RetirementDisposition::Retired, S_OK};
}

mediaSession::RetirementResult MediaSessionManager::RetireEncoderRuntime(
    mediaSession::EncoderRuntime& runtime, mediaSession::RetirementDeadline deadline) noexcept {
    using mediaSession::RetirementDisposition;
    std::unique_lock executionLock(runtime.retirementExecutionMutex);
    if (runtime.retirementFinished) return runtime.retirementResult;
    if (runtime.retirementStarted) {
        runtime.retirementExecutionChanged.wait(executionLock, [&] { return runtime.retirementFinished; });
        return runtime.retirementResult;
    }
    runtime.retirementStarted = true;
    executionLock.unlock();
    const auto stopRetirementStart = stop_diagnostic_qpc();
    runtime.EmitStopState("retirement", "enter", S_OK, stopRetirementStart);
    const auto execute = [&]() -> mediaSession::RetirementResult {
        auto stage = [&](const char* name, const char* phase, HRESULT hr = S_OK) {
            LogEncoderRuntimeStage(runtime, name, phase, hr);
        };
        runtime.StopInputFence();
        runtime.FenceOutputPublication();
        stage("encoder-fence", "enter");
        runtime.pendingNeedInput.store(0, std::memory_order_release);
        {
            std::lock_guard<std::mutex> lock(runtime.lifecycleMutex);
            runtime.active = false;
            runtime.forceKeyframePending.store(false, std::memory_order_release);
        }
        mediaSession::EncoderRuntimePump pump(*this, m_output);
        {
            std::lock_guard<std::mutex> lock(runtime.pendingSampleMutex);
            if (runtime.pendingSample.sample) {
                pump.RecordSampleBoundary(runtime, captureBoundary::Stage::PendingRetired,
                    runtime.pendingSample.sample.get(), CaptureMetrics::BoundaryNowUs());
                runtime.pendingSample = {};
            }
        }
        stage("encoder-fence", "complete");
        bool withinDeadline = true;
        if (runtime.encoderMft) {
            HRESULT hr = S_OK;
            const bool drain = runtime.streaming && !runtime.async && !m_deviceLoss->Lost();
            if (drain) {
                {
                    std::lock_guard lock(runtime.retirementMutex);
                    runtime.drainRequested = true;
                }
                stage("mft-drain-request", "enter");
                hr = runtime.encoderMft->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
                if (SUCCEEDED(hr)) hr = runtime.encoderMft->ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0);
                stage("mft-drain-request", "complete", hr);
                if (FAILED(hr)) return {RetirementDisposition::Failed, hr};
                if (runtime.async) {
                    std::unique_lock lock(runtime.retirementMutex);
                    withinDeadline = mediaSession::SettleRetirement(runtime.retirementChanged, lock, deadline,
                        [&] { return runtime.drainComplete || FAILED(runtime.eventFailure.Code()); });
                    if (FAILED(runtime.eventFailure.Code())) return {RetirementDisposition::Failed, runtime.eventFailure.Code()};
                } else {
                    {
                        std::lock_guard<std::mutex> lifecycleLock(runtime.lifecycleMutex);
                        hr = pump.DrainOutput(runtime, "RetirementSynchronousDrain");
                    }
                    if (FAILED(hr) && hr != MF_E_TRANSFORM_NEED_MORE_INPUT) return {RetirementDisposition::Failed, hr};
                }
                stage("mft-drain", "complete");
            }
            {
                std::lock_guard<std::mutex> lifecycleLock(runtime.lifecycleMutex);
                std::lock_guard lock(runtime.callbacks->mutex);
                runtime.callbacks->rearming = false;
            }
            stage("encoder-callout-settlement", "enter");
            const auto quiesceResult = pump.Settle(runtime, deadline);
            withinDeadline = withinDeadline && quiesceResult.disposition == RetirementDisposition::Retired;
            {
                std::unique_lock lock(runtime.callbacks->mutex);
                const bool timely = mediaSession::SettleRetirement(runtime.callbacks->settled, lock, deadline,
                    [&] { return runtime.callbacks->active == 0; });
                withinDeadline = withinDeadline && timely;
            }
            stage("encoder-callout-settlement", "complete");
            stage("mft-shutdown", "enter");
            if (runtime.async) {
                winrt::com_ptr<IMFShutdown> shutdown;
                hr = runtime.encoderMft->QueryInterface(IID_PPV_ARGS(shutdown.put()));
                if (SUCCEEDED(hr)) hr = shutdown->Shutdown();
            } else {
                hr = runtime.encoderMft->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
            }
            stage("mft-shutdown", "complete", hr);
            if (FAILED(hr)) return {RetirementDisposition::Failed, hr};
        }
        stage("encoder-callback-settlement", "enter");
        const auto pumpResult = pump.Settle(runtime, deadline);
        withinDeadline = withinDeadline && pumpResult.disposition == RetirementDisposition::Retired;
        {
            std::unique_lock lock(runtime.callbacks->mutex);
            const bool timely = mediaSession::SettleRetirement(runtime.callbacks->settled, lock, deadline,
                [&] { return runtime.callbacks->queued == 0 && runtime.callbacks->active == 0; });
            withinDeadline = withinDeadline && timely;
        }
        stage("encoder-callback-settlement", "complete");
        {
            std::lock_guard lock(runtime.retirementMutex);
            if (FAILED(runtime.eventFailure.Code()) && !m_deviceLoss->Lost())
                return {RetirementDisposition::Failed, runtime.eventFailure.Code()};
        }
        stage("encoder-output-settlement", "enter");
        const auto outputResult = pump.SettleOutput(runtime, deadline);
        stage("encoder-output-settlement", "complete", outputResult.hresult);
        if (outputResult.disposition == RetirementDisposition::Failed) return outputResult;
        withinDeadline = withinDeadline && outputResult.disposition == RetirementDisposition::Retired;
        const auto gpuResult = SynchronizeD3DForResourceRetirement(runtime, deadline);
        if (gpuResult.disposition == RetirementDisposition::Failed && !m_deviceLoss->Lost()) return gpuResult;
        withinDeadline = withinDeadline && gpuResult.disposition == RetirementDisposition::Retired;
        stage("encoder-release", "enter");
        std::unique_lock<std::mutex> lifecycleLock(runtime.lifecycleMutex);
        if (runtime.primary) {
            m_pVideoEncoderMFT = nullptr;
            m_videoCodecApi = nullptr;
            m_primaryOutputStalled.store(false, std::memory_order_release);
            m_forceKeyframePending.store(false, std::memory_order_release);
            std::lock_guard<std::mutex> lock(m_primaryVideoSequenceHeaderMutex);
            m_primaryVideoSequenceHeader.clear();
        }
        runtime.encoderMft = nullptr;
        runtime.codecApi = nullptr;
        runtime.eventGenerator = nullptr;
        runtime.reusableOutputSample = nullptr;
        runtime.reusableOutputBuffer = nullptr;
        runtime.pendingSample = {};
        runtime.deferredTextureSlots = {};
        runtime.surfaceSlots = {};
        runtime.shaderSurfaceSlots = {};
        runtime.vpInputViewCache = {};
        runtime.videoProcessor = nullptr;
        runtime.videoProcessorEnumerator = nullptr;
        lifecycleLock.unlock();
        stage("encoder-release", "complete");
        if (gpuResult.disposition == RetirementDisposition::Failed) return gpuResult;
        return {withinDeadline && std::chrono::steady_clock::now() <= deadline
            ? RetirementDisposition::Retired : RetirementDisposition::DeadlineExceeded, S_OK};
    };
    try {
        runtime.retirementResult = execute();
    } catch (...) {
        auto cause = std::current_exception();
        const HRESULT hr = mediaSession::EncoderExceptionHresult(cause);
        runtime.retirementFailure.Retain(hr, cause);
        runtime.retirementResult = {RetirementDisposition::Failed, hr};
    }
    if (runtime.retirementResult.disposition == RetirementDisposition::Failed) {
        runtime.retirementFailure.Retain(runtime.retirementResult.hresult);
        runtime.RecordEventFailure(runtime.retirementResult.hresult, runtime.retirementFailure.Cause());
        try {
            mediaSession::EncoderRuntimePump pump(*this, m_output);
            pump.Settle(runtime, deadline);
            pump.SettleOutput(runtime, deadline);
        } catch (...) {
            auto settlementCause = std::current_exception();
            runtime.outputFailure.Retain(mediaSession::EncoderExceptionHresult(settlementCause), settlementCause);
        }
    }
    executionLock.lock();
    runtime.retirementFinished = true;
    executionLock.unlock();
    runtime.retirementExecutionChanged.notify_all();
    runtime.EmitStopState("retirement", "complete", runtime.retirementResult.hresult, stopRetirementStart);
    return runtime.retirementResult;
}

bool MediaSessionManager::TopologyBranchesNeedSystemMemorySource() const {
    std::vector<std::shared_ptr<mediaSession::EncoderRuntime>> branches;
    {
        std::lock_guard<std::mutex> topologyLock(m_topologyBranchesMutex);
        branches = m_topologyBranches;
    }

    for (const auto& branch : branches) {
        if (!branch) {
            continue;
        }

        std::lock_guard<std::mutex> branchLifecycleLock(branch->lifecycleMutex);
        if (branch->active && !branch->useD3D11SurfaceInput) {
            return true;
        }
    }
    return false;
}

HRESULT MediaSessionManager::ProcessEncoderRuntimeFrame(
    mediaSession::EncoderRuntime& runtime,
    ID3D11Texture2D* primarySurface,
    uint32_t primaryWidth,
    uint32_t primaryHeight,
    ID3D11Texture2D* captureSurface,
    uint32_t captureWidth,
    uint32_t captureHeight,
    LONGLONG timestamp,
    LONGLONG duration) {
    const auto encodeStart = std::chrono::high_resolution_clock::now();
    auto finish = [&](HRESULT hr) {
        if (runtime.primary) {
            const auto encodeEnd = std::chrono::high_resolution_clock::now();
            CaptureMetrics::GetInstance().RecordVideoEncode(
                std::chrono::duration_cast<std::chrono::microseconds>(encodeEnd - encodeStart).count() / 1000.0
            );
        }
        return hr;
    };
    mediaSession::EncoderRuntimePump pump(*this, m_output);

    if (runtime.inputFenced.load(std::memory_order_acquire)) return finish(S_FALSE);
    if (!runtime.active || !runtime.encoderMft || primaryWidth == 0 || primaryHeight == 0) {
        return finish(E_INVALIDARG);
    }

    if (!mediaSession::AdmitEncoderInput(
        timestamp,
        runtime.inputCadenceHns,
        runtime.nextInputDueTimestamp)) {
        auto context = runtime.boundaryContext;
        context.sampleTimestampHns = timestamp;
        CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::PendingRetired, context,
            CaptureMetrics::BoundaryNowUs(), 0, runtime.branchIndex, runtime.boundaryGeneration, 2);
        CaptureMetrics::GetInstance().RecordEncoderInputDropped(runtime.branchIndex);
        return finish(S_FALSE);
    }

    const LONGLONG sampleDuration = runtime.sampleDurationHns > 0 ? runtime.sampleDurationHns : duration;
    winrt::com_ptr<ID3D11Texture2D> runtimeSurface;
    mediaSession::TopologyBranchGpu gpu({
        m_d3dDevice, m_contextGate, m_d3dVideoDevice, m_d3dVideoContext,
        m_topologyBgraToNv12CS, m_topologyBgraSamplerState,
        m_stagingTexture, m_fallbackStagingTexture
    });
    if (runtime.useD3D11SurfaceInput) {
        if (!primarySurface) {
            return finish(E_INVALIDARG);
        }

        if (runtime.useGpuResize) {
            HRESULT renderHr = E_UNEXPECTED;
            if (captureSurface && captureWidth > 0 && captureHeight > 0) {
                renderHr = gpu.RenderTopologyBranchTextureFromBgra(
                    runtime,
                    captureSurface,
                    captureWidth,
                    captureHeight,
                    runtimeSurface);
                if (FAILED(renderHr)) {
                    log_debug(
                        DescribeEncoderRuntimeLabel(runtime) +
                        " BGRA shader resize failed. Falling back to the NV12 video-processor path. HR: " +
                        util::to_hex_string(renderHr)
                    );
                }
            }
            if (!runtimeSurface) {
                RETURN_IF_FAILED(gpu.RenderTopologyBranchTexture(
                    runtime,
                    primarySurface,
                    primaryWidth,
                    primaryHeight,
                    runtimeSurface));
            }
        } else {
            runtimeSurface.copy_from(primarySurface);
        }
    } else {
        runtimeSurface.copy_from(primarySurface);
    }

    ID3D11Texture2D* inputSurface = runtimeSurface ? runtimeSurface.get() : primarySurface;
    winrt::com_ptr<IMFSample> sample;
    RETURN_IF_FAILED(gpu.CreateVideoSampleFromSurface(runtime, inputSurface, timestamp, sampleDuration, sample));

    if (!runtime.firstInputSeen) {
        runtime.firstInputSeen = true;
        runtime.firstInputAt = std::chrono::steady_clock::now();
    }

    {
        const bool runtimeForceKeyframeRequested =
            runtime.forceKeyframePending.exchange(false, std::memory_order_acq_rel);
        const bool globalForceKeyframeRequested =
            runtime.primary && m_forceKeyframePending.exchange(false, std::memory_order_acq_rel);
        if (runtimeForceKeyframeRequested || globalForceKeyframeRequested) {
            std::lock_guard<std::mutex> encoderLock(runtime.encoderMutex);
            if (!runtime.inputFenced.load(std::memory_order_acquire) && runtime.encoderMft &&
                runtime.codecApi && runtime.codecApi->IsSupported(&CODECAPI_AVEncVideoForceKeyFrame) == S_OK) {
                VARIANT v;
                VariantInit(&v);
                v.vt = VT_UI4;
                v.ulVal = 1;
                const HRESULT hrKf = runtime.codecApi->SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &v);
                VariantClear(&v);
                log_debug(
                    DescribeEncoderRuntimeLabel(runtime) +
                    " ForceKeyframe applied. HR: " + util::to_hex_string(hrKf)
                );
            }
        }
    }

    HRESULT hr = S_OK;
    if (runtime.async) {
        if (!runtime.useBeginGetEventLoop) {
            hr = pump.PumpEvents(runtime, runtime.primary ? "VideoEncoderMFT_PreInput" : "TopologyBranch_PreInput");
            if (FAILED(hr)) {
                log_debug(
                    DescribeEncoderRuntimeLabel(runtime) +
                    " pre-input event pump failed. HR: " + util::to_hex_string(hr)
                );
                runtime.lastErrorHr = static_cast<int32_t>(hr);
                return finish(hr);
            }
        }

        ++runtime.frameProcessCount;
        if (runtime.frameProcessCount == 1) {
            runtime.firstFrameProcessedAt = std::chrono::steady_clock::now();
        }
        if (runtime.primary) {
            const uint64_t configEventTriggerFrames = std::max<uint32_t>(runtime.fps, 60u);
            if (runtime.useEncodingParametersEvent &&
                !runtime.encodingParametersEventSent &&
                runtime.frameProcessCount >= configEventTriggerFrames) {
                HRESULT eventHr = S_OK;
                {
                    std::lock_guard<std::mutex> encoderLock(runtime.encoderMutex);
                    eventHr = runtime.inputFenced.load(std::memory_order_acquire) ? S_FALSE
                        : SendVideoEncodingParametersEvent(runtime, "ProcessEncoderRuntimeFrame_ConfigEvent");
                }
                runtime.encodingParametersEventSent = true;
                if (FAILED(eventHr)) {
                    log_debug("ProcessEncoderRuntimeFrame: MEEncodingParameters probe failed. HR: " + util::to_hex_string(eventHr));
                } else if (!runtime.useBeginGetEventLoop) {
                    hr = pump.PumpEvents(runtime, "VideoEncoderMFT_PostConfigEvent");
                    if (FAILED(hr)) {
                        return finish(hr);
                    }
                }
            }
        }

        const bool attemptedWithNeedInputToken = pump.TryConsumeNeedInput(runtime);
        if (!attemptedWithNeedInputToken ) {
            const HRESULT queueHr = pump.QueuePendingSample(
                runtime,
                sample.get(),
                inputSurface,
                timestamp,
                sampleDuration,
                runtime.primary ? "ProcessEncoderRuntimeFrame_QueuePending" : "TopologyBranch_QueuePending");
            if (FAILED(queueHr)) {
                log_debug(
                    DescribeEncoderRuntimeLabel(runtime) +
                    " failed to queue pending sample. HR: " + util::to_hex_string(queueHr)
                );
                runtime.lastErrorHr = static_cast<int32_t>(queueHr);
                return finish(queueHr);
            }
            const HRESULT deferredSubmitHr = pump.TrySubmitPendingSample(
                runtime,
                runtime.primary ? "ProcessEncoderRuntimeFrame_QueuePending" : "TopologyBranch_QueuePending");
            if (FAILED(deferredSubmitHr) && deferredSubmitHr != S_FALSE) {
                log_debug(
                    DescribeEncoderRuntimeLabel(runtime) +
                    " deferred pending submit after queue failed. HR: " + util::to_hex_string(deferredSubmitHr)
                );
                runtime.lastErrorHr = static_cast<int32_t>(deferredSubmitHr);
                return finish(deferredSubmitHr);
            }
            return finish(S_OK);
        }

        const auto submitStart = std::chrono::high_resolution_clock::now();
        {
            std::lock_guard<std::mutex> lock(runtime.encoderMutex);
            hr = mediaSession::EncoderRuntimePump::ProcessInput(runtime, sample.get());
        }
        if (runtime.primary) {
            CaptureMetrics::GetInstance().RecordVideoInputCall(
                std::chrono::duration_cast<std::chrono::microseconds>(std::chrono::high_resolution_clock::now() - submitStart).count() / 1000.0,
                SUCCEEDED(hr),
                hr == MF_E_NOTACCEPTING,
                attemptedWithNeedInputToken
            );
        }
        if (FAILED(hr) && attemptedWithNeedInputToken) {
            pump.RestoreNeedInput(runtime);
        }
        if (hr == MF_E_NOTACCEPTING) {
            if (!runtime.useBeginGetEventLoop) {
                hr = pump.PumpEvents(runtime, runtime.primary ? "VideoEncoderMFT_NotAccepting" : "TopologyBranch_NotAccepting");
                if (FAILED(hr)) {
                    log_debug(
                        DescribeEncoderRuntimeLabel(runtime) +
                        " not-accepting event pump failed. HR: " + util::to_hex_string(hr)
                    );
                    runtime.lastErrorHr = static_cast<int32_t>(hr);
                    return finish(hr);
                }
            }

            const bool retryHadNeedInputToken = pump.TryConsumeNeedInput(runtime);
            if (retryHadNeedInputToken) {
                const auto retrySubmitStart = std::chrono::high_resolution_clock::now();
                {
                    std::lock_guard<std::mutex> lock(runtime.encoderMutex);
                    hr = mediaSession::EncoderRuntimePump::ProcessInput(runtime, sample.get());
                }
                if (runtime.primary) {
                    CaptureMetrics::GetInstance().RecordVideoInputCall(
                        std::chrono::duration_cast<std::chrono::microseconds>(std::chrono::high_resolution_clock::now() - retrySubmitStart).count() / 1000.0,
                        SUCCEEDED(hr),
                        hr == MF_E_NOTACCEPTING,
                        retryHadNeedInputToken
                    );
                }
                if (FAILED(hr)) {
                    pump.RestoreNeedInput(runtime);
                }
            } else {
                const HRESULT queueHr = pump.QueuePendingSample(
                    runtime,
                    sample.get(),
                    inputSurface,
                    timestamp,
                    sampleDuration,
                    runtime.primary ? "ProcessEncoderRuntimeFrame_RetryQueuePending" : "TopologyBranch_RetryQueuePending");
                if (FAILED(queueHr)) {
                    log_debug(
                        DescribeEncoderRuntimeLabel(runtime) +
                        " failed to queue pending sample after retry miss. HR: " + util::to_hex_string(queueHr)
                    );
                    runtime.lastErrorHr = static_cast<int32_t>(queueHr);
                    return finish(queueHr);
                }
                return finish(S_OK);
            }

            if (hr == MF_E_NOTACCEPTING) {
                mediaSession::EncoderRuntimePump::RecordSampleBoundary(runtime, captureBoundary::Stage::PendingRetired, sample.get(), CaptureMetrics::BoundaryNowUs(), 0, hr);
                CaptureMetrics::GetInstance().RecordEncoderInputDropped(runtime.branchIndex);
                if (runtime.primary) {
                    CaptureMetrics::GetInstance().RecordFrameDropped(
                        CaptureMetrics::FrameDropReason::AsyncOverfeedNotAccepting
                    );
                }
                return finish(S_OK);
            }
        }
        if (FAILED(hr)) {
            log_debug(
                DescribeEncoderRuntimeLabel(runtime) +
                " ProcessInput failed. HR: " + util::to_hex_string(hr)
            );
            runtime.lastErrorHr = static_cast<int32_t>(hr);
            return finish(hr);
        }

        if (!runtime.useBeginGetEventLoop) {
            hr = pump.PumpEvents(runtime, runtime.primary ? "VideoEncoderMFT_PostInput" : "TopologyBranch_PostInput");
            if (FAILED(hr) && hr != MF_E_TRANSFORM_NEED_MORE_INPUT) {
                log_debug(
                    DescribeEncoderRuntimeLabel(runtime) +
                    " post-input event pump failed. HR: " + util::to_hex_string(hr)
                );
                runtime.lastErrorHr = static_cast<int32_t>(hr);
                return finish(hr);
            }
        }
    } else {
        const auto submitStart = std::chrono::high_resolution_clock::now();
        {
            std::lock_guard<std::mutex> lock(runtime.encoderMutex);
            hr = mediaSession::EncoderRuntimePump::ProcessInput(runtime, sample.get());
        }
        if (runtime.primary) {
            CaptureMetrics::GetInstance().RecordVideoInputCall(
                std::chrono::duration_cast<std::chrono::microseconds>(std::chrono::high_resolution_clock::now() - submitStart).count() / 1000.0,
                SUCCEEDED(hr),
                hr == MF_E_NOTACCEPTING,
                true
            );
        }
        if (hr == MF_E_NOTACCEPTING) {
            hr = pump.DrainOutput(runtime, runtime.primary ? "VideoEncoderMFT_DrainOnFull" : "TopologyBranch_DrainOnFull");
            if (FAILED(hr) && hr != MF_E_TRANSFORM_NEED_MORE_INPUT) {
                runtime.lastErrorHr = static_cast<int32_t>(hr);
                return finish(hr);
            }
            const auto retrySubmitStart = std::chrono::high_resolution_clock::now();
            {
                std::lock_guard<std::mutex> lock(runtime.encoderMutex);
                hr = mediaSession::EncoderRuntimePump::ProcessInput(runtime, sample.get());
            }
            if (runtime.primary) {
                CaptureMetrics::GetInstance().RecordVideoInputCall(
                    std::chrono::duration_cast<std::chrono::microseconds>(std::chrono::high_resolution_clock::now() - retrySubmitStart).count() / 1000.0,
                    SUCCEEDED(hr),
                    hr == MF_E_NOTACCEPTING,
                    true
                );
            }
        }
        if (FAILED(hr)) {
            log_debug(
                DescribeEncoderRuntimeLabel(runtime) +
                " sync ProcessInput failed. HR: " + util::to_hex_string(hr)
            );
            runtime.lastErrorHr = static_cast<int32_t>(hr);
            return finish(hr);
        }

        hr = pump.DrainOutput(runtime, runtime.primary ? "VideoEncoderMFT_PostInput" : "TopologyBranch_PostInput");
        if (FAILED(hr) && hr != MF_E_TRANSFORM_NEED_MORE_INPUT) {
            log_debug(
                DescribeEncoderRuntimeLabel(runtime) +
                " sync post-input drain failed. HR: " + util::to_hex_string(hr)
            );
            runtime.lastErrorHr = static_cast<int32_t>(hr);
            return finish(hr);
        }
    }

    runtime.lastErrorHr = 0;
    return finish(S_OK);
}

std::vector<std::shared_ptr<mediaSession::EncoderRuntime>> MediaSessionManager::GetTopologyBranchSnapshot() {
    std::lock_guard<std::mutex> topologyLock(m_topologyBranchesMutex);
    return m_topologyBranches;
}

HRESULT MediaSessionManager::EnsureDxgiDeviceManager() {
    if (m_dxgiDeviceManager) {
        return S_OK;
    }

    RETURN_IF_FAILED(MFCreateDXGIDeviceManager(&m_dxgiDeviceManagerResetToken, m_dxgiDeviceManager.put()));
    RETURN_IF_FAILED(m_dxgiDeviceManager->ResetDevice(m_d3dDevice.get(), m_dxgiDeviceManagerResetToken));
    return S_OK;
}

std::string MediaSessionManager::DescribeEncoderRuntimeLabel(const mediaSession::EncoderRuntime& runtime) const {
    if (runtime.primary) {
        return "primary encoder";
    }
    return "topology branch " + std::to_string(runtime.branchIndex);
}

std::string MediaSessionManager::GetEncoderRuntimeMftName(const mediaSession::EncoderRuntime& runtime) const {
    if (runtime.primary) {
        return "VideoEncoderMFT";
    }
    return "TopologyBranch" + std::to_string(runtime.branchIndex);
}

std::shared_ptr<mediaSession::EncoderRuntime> MediaSessionManager::GetPrimaryTopologyRuntimeSnapshot() {
    std::lock_guard<std::mutex> topologyLock(m_topologyBranchesMutex);
    return m_primaryTopologyRuntime;
}

void MediaSessionManager::InitializePrimaryTopologyRuntime() {
    std::shared_ptr<mediaSession::EncoderRuntime> runtime;
    {
        std::lock_guard<std::mutex> topologyLock(m_topologyBranchesMutex);
        if (!m_primaryTopologyRuntime) {
            m_primaryTopologyRuntime = std::make_shared<mediaSession::EncoderRuntime>();
        }
        runtime = m_primaryTopologyRuntime;
    }

    if (!runtime) {
        return;
    }

    std::vector<uint8_t> sequenceHeader;
    {
        std::lock_guard<std::mutex> sequenceLock(m_primaryVideoSequenceHeaderMutex);
        sequenceHeader = m_primaryVideoSequenceHeader;
    }

    std::lock_guard<std::mutex> lifecycleLock(runtime->lifecycleMutex);
    runtime->deviceLoss = m_deviceLoss;
    runtime->captureIdentity = m_captureIdentity;
    runtime->primary = true;
    runtime->branchIndex = 0;
    runtime->width = m_width;
    runtime->height = m_height;
    runtime->fps = m_videoFps;
    runtime->configuredBitrate = m_configuredVideoBitrate;
    runtime->bitrate = m_videoBitrate;
    runtime->appliedBitrate = m_videoBitrate;
    runtime->temporalLayerCount = m_encoderParams.temporalLayerCount.value_or(1);
    runtime->active = (m_pVideoEncoderMFT != nullptr);
    runtime->selectedMftIsD3D11Aware = m_selectedVideoMftIsD3D11Aware;
    runtime->loggedRuntimeCapacity = m_loggedVideoEncoderRuntimeCapacity;
    runtime->loggedBitstreamProfile = m_loggedVideoEncoderBitstreamProfile;
    runtime->encoderName = m_selectedVideoEncoderFriendlyName;
    runtime->sequenceHeader = std::move(sequenceHeader);
    runtime->useD3D11SurfaceInput = m_useD3D11SurfaceInput;
    runtime->useGpuResize = false;
    runtime->sourceWidth = m_width;
    runtime->sourceHeight = m_height;
    runtime->encoderMft = m_pVideoEncoderMFT;
    runtime->codecApi = m_videoCodecApi;
    winrt::com_ptr<IMFAttributes> attributes;
    UINT32 async = FALSE;
    if (runtime->encoderMft && SUCCEEDED(runtime->encoderMft->GetAttributes(attributes.put())) &&
        SUCCEEDED(attributes->GetUINT32(MF_TRANSFORM_ASYNC, &async))) runtime->async = async != FALSE;
}

void MediaSessionManager::UpdateTopologyMetricsSnapshot() {
    CaptureMetrics::GetInstance().SetPipelineMode(
        m_pipelineMode == PipelineMode::Topology ? "topology" : "direct"
    );
    CaptureMetrics::GetInstance().ConfigureTopologyPrimary(
        m_width,
        m_height,
        m_videoFps,
        m_configuredVideoBitrate,
        m_videoBitrate
    );

    if (const auto primaryRuntime = GetPrimaryTopologyRuntimeSnapshot()) {
        std::lock_guard<std::mutex> primaryLifecycleLock(primaryRuntime->lifecycleMutex);
        CaptureMetrics::TopologyBranchStats primaryStats;
        primaryStats.branchIndex = 0;
        primaryStats.primary = true;
        primaryStats.active = primaryRuntime->active;
        primaryStats.async = primaryRuntime->async;
        primaryStats.configuredWidth = primaryRuntime->width;
        primaryStats.configuredHeight = primaryRuntime->height;
        primaryStats.configuredFps = primaryRuntime->fps;
        primaryStats.configuredBitrate = primaryRuntime->configuredBitrate;
        primaryStats.appliedBitrate = primaryRuntime->appliedBitrate;
        primaryStats.mfEncoderOutputFrames = primaryRuntime->outputSamples;
        primaryStats.outputOversizedDiscarded = primaryRuntime->outputOversizedDiscarded.load(std::memory_order_relaxed);
        primaryStats.maxEncodedFrameBytes = primaryRuntime->maxEncodedFrameBytes.load(std::memory_order_relaxed);
        primaryStats.mfEncoderOutputAccessUnitPayloadBytes = primaryRuntime->outputBytes;
        primaryStats.cachedParameterSetPrefixAddedFrames =
            primaryRuntime->cachedParameterSetPrefixAddedFrames;
        primaryStats.cachedParameterSetPrefixAddedBytes =
            primaryRuntime->cachedParameterSetPrefixAddedBytes;
        primaryStats.keyframes = primaryRuntime->keyframes;
        primaryStats.firstOutputLatencyMs = primaryRuntime->firstOutputLatencyMs;
        primaryStats.lastErrorHr = primaryRuntime->lastErrorHr;
        primaryStats.encoderName = primaryRuntime->encoderName;
        primaryStats.fallbackReason = primaryRuntime->fallbackReason;
        primaryStats.outputTypeSummary = primaryRuntime->outputTypeSummary;
        CaptureMetrics::GetInstance().SetTopologyPrimaryRuntime(primaryStats);
    }

    const auto branches = GetTopologyBranchSnapshot();
    std::vector<CaptureMetrics::TopologyBranchStats> branchStats;
    branchStats.reserve(branches.size());
    for (const auto& branch : branches) {
        if (!branch) {
            continue;
        }

        std::lock_guard<std::mutex> branchLifecycleLock(branch->lifecycleMutex);
        CaptureMetrics::TopologyBranchStats stats;
        stats.branchIndex = branch->branchIndex;
        stats.primary = false;
        stats.active = branch->active;
        stats.async = branch->async;
        stats.configuredWidth = branch->width;
        stats.configuredHeight = branch->height;
        stats.configuredFps = branch->fps;
        stats.configuredBitrate = branch->configuredBitrate;
        stats.appliedBitrate = branch->appliedBitrate;
        stats.mfEncoderOutputFrames = branch->outputSamples;
        stats.outputOversizedDiscarded = branch->outputOversizedDiscarded.load(std::memory_order_relaxed);
        stats.maxEncodedFrameBytes = branch->maxEncodedFrameBytes.load(std::memory_order_relaxed);
        stats.mfEncoderOutputAccessUnitPayloadBytes = branch->outputBytes;
        stats.cachedParameterSetPrefixAddedFrames = branch->cachedParameterSetPrefixAddedFrames;
        stats.cachedParameterSetPrefixAddedBytes = branch->cachedParameterSetPrefixAddedBytes;
        stats.keyframes = branch->keyframes;
        stats.firstOutputLatencyMs = branch->firstOutputLatencyMs;
        stats.lastErrorHr = branch->lastErrorHr;
        stats.encoderName = branch->encoderName;
        stats.fallbackReason = branch->fallbackReason;
        stats.outputTypeSummary = branch->outputTypeSummary;
        branchStats.push_back(std::move(stats));
    }
    CaptureMetrics::GetInstance().SetTopologySecondaryBranches(branchStats);
}

HRESULT MediaSessionManager::ProcessFrameDXGITopology(
    ID3D11Texture2D* pSurface,
    ID3D11Texture2D* pCaptureSurface,
    LONGLONG timestamp,
    LONGLONG duration) {
    const auto primaryRuntime = GetPrimaryTopologyRuntimeSnapshot();
    if (!primaryRuntime) {
        return MF_E_NOT_INITIALIZED;
    }

    D3D11_TEXTURE2D_DESC primaryDesc = {};
    pSurface->GetDesc(&primaryDesc);
    const UINT primaryWidth = primaryDesc.Width;
    const UINT primaryHeight = primaryDesc.Height;

    HRESULT primaryHr = S_OK;
    {
        std::lock_guard<std::mutex> primaryLifecycleLock(primaryRuntime->lifecycleMutex);
        primaryHr = ProcessEncoderRuntimeFrame(
            *primaryRuntime,
            pSurface,
            primaryWidth,
            primaryHeight,
            pCaptureSurface,
            0,
            0,
            timestamp,
            duration);
        if (SUCCEEDED(primaryHr)) {
            const auto now = std::chrono::steady_clock::now();
            bool primaryOutputStalled = false;
            if (primaryRuntime->firstOutputSeen) {
                primaryOutputStalled =
                    primaryRuntime->frameProcessCount -
                            primaryRuntime->frameProcessCountAtLastOutput.load(std::memory_order_acquire) >=
                        kPrimaryStallProcessedFrames &&
                    now - primaryRuntime->lastOutputAt.load(std::memory_order_acquire) >
                        std::chrono::milliseconds(kPrimaryStallMs);
            } else if (primaryRuntime->frameProcessCount >= kPrimaryStallProcessedFrames &&
                       primaryRuntime->firstFrameProcessedAt != std::chrono::steady_clock::time_point{}) {
                primaryOutputStalled =
                    now - primaryRuntime->firstFrameProcessedAt >
                        std::chrono::milliseconds(kPrimaryFirstOutputTimeoutMs);
            }
            if (primaryOutputStalled) {
                m_primaryOutputStalled.store(true, std::memory_order_release);
            }
        }
    }
    const auto branches = GetTopologyBranchSnapshot();
    if (FAILED(primaryHr) || branches.empty()) {
        UpdateTopologyMetricsSnapshot();
        return primaryHr;
    }

    UINT captureWidth = 0;
    UINT captureHeight = 0;
    if (pCaptureSurface) {
        D3D11_TEXTURE2D_DESC captureDesc = {};
        pCaptureSurface->GetDesc(&captureDesc);
        captureWidth = captureDesc.Width;
        captureHeight = captureDesc.Height;
    }

    if (TopologyBranchesNeedSystemMemorySource()) {
        log_debug("Topology branch processing requested a system-memory source. CPU fallback is disabled for topology mode.");
        for (const auto& branch : branches) {
            if (!branch) {
                continue;
            }

            std::lock_guard<std::mutex> branchLifecycleLock(branch->lifecycleMutex);
            if (branch->active && !branch->useD3D11SurfaceInput) {
                branch->lastErrorHr = static_cast<int32_t>(MF_E_UNSUPPORTED_D3D_TYPE);
                if (branch->fallbackReason.empty()) {
                    branch->fallbackReason = "system_memory_topology_disabled";
                }
            }
        }
        UpdateTopologyMetricsSnapshot();
        return MF_E_UNSUPPORTED_D3D_TYPE;
    }

    for (const auto& branch : branches) {
        if (!branch) {
            continue;
        }

        std::lock_guard<std::mutex> branchLifecycleLock(branch->lifecycleMutex);
        if (!branch->active) {
            continue;
        }

        const HRESULT branchHr = ProcessEncoderRuntimeFrame(
            *branch,
            pSurface,
            primaryWidth,
            primaryHeight,
            pCaptureSurface,
            captureWidth,
            captureHeight,
            timestamp,
            duration
        );
        if (FAILED(branchHr) && branchHr != MF_E_TRANSFORM_NEED_MORE_INPUT) {
            log_debug(
                "Topology branch " + std::to_string(branch->branchIndex) +
                " processing failed. HR: " + util::to_hex_string(branchHr)
            );
        }
    }

    UpdateTopologyMetricsSnapshot();
    return primaryHr;
}

mediaSession::H264EncoderTypeConfig MediaSessionManager::MakeH264EncoderTypeConfig(
    UINT width,
    UINT height,
    UINT32 fps,
    UINT32 bitrate,
    UINT32 maxBitrate,
    UINT32 qualityPreset) const {
    return mediaSession::H264EncoderTypeConfig{
        width, height, fps, bitrate, maxBitrate, qualityPreset,
        m_h264Profile, m_bFrames, m_enableCABAC, m_lowLatencyMode, m_peakBitrateRatio };
}

// Process frames from a GPU surface
KeyframeRequestOutcome MediaSessionManager::RequestKeyframe() {
    if (m_bStopping.load(std::memory_order_acquire)) return KeyframeRequestOutcome::Retiring;
    if (CaptureMetrics::GetInstance().EncoderTopologyRebuilding()) return KeyframeRequestOutcome::CoveredByTopologyRebuild;
    return RecordKeyframeRequest();
}

KeyframeRequestOutcome MediaSessionManager::RecordKeyframeRequest() {
    if (auto runtime = GetPrimaryTopologyRuntimeSnapshot()) {
        bool fenced = false;
        {
            std::lock_guard<std::mutex> lock(runtime->lifecycleMutex);
            fenced = runtime->inputFenced.load(std::memory_order_acquire);
            if (!fenced) {
                m_forceKeyframePending.store(true, std::memory_order_release);
                runtime->forceKeyframePending.store(true, std::memory_order_release);
            }
        }
        if (fenced) return ClassifyFencedPrimaryKeyframeRequest(runtime);
    }
    for (const auto& branch : GetTopologyBranchSnapshot()) {
        if (branch) {
            std::lock_guard<std::mutex> lock(branch->lifecycleMutex);
            if (branch->inputFenced.load(std::memory_order_acquire)) continue;
            branch->forceKeyframePending.store(true, std::memory_order_release);
        }
    }
    return KeyframeRequestOutcome::Requested;
}

KeyframeRequestOutcome MediaSessionManager::ClassifyFencedPrimaryKeyframeRequest(
    const std::shared_ptr<mediaSession::EncoderRuntime>& fencedPrimary) {
    if (m_bStopping.load(std::memory_order_acquire)) return KeyframeRequestOutcome::Retiring;
    if (CaptureMetrics::GetInstance().EncoderTopologyRebuilding()) return KeyframeRequestOutcome::CoveredByTopologyRebuild;
    if (GetPrimaryTopologyRuntimeSnapshot() != fencedPrimary) return KeyframeRequestOutcome::CoveredByTopologyRebuild;
    return KeyframeRequestOutcome::InputFenced;
}

bool MediaSessionManager::HasPendingKeyframeRequest() {
    if (m_forceKeyframePending.load(std::memory_order_acquire)) {
        return true;
    }
    if (auto runtime = GetPrimaryTopologyRuntimeSnapshot()) {
        if (runtime->forceKeyframePending.load(std::memory_order_acquire)) {
            return true;
        }
    }
    for (const auto& branch : GetTopologyBranchSnapshot()) {
        if (branch && branch->forceKeyframePending.load(std::memory_order_acquire)) {
            return true;
        }
    }
    return false;
}

bool MediaSessionManager::ConsumePrimaryOutputStall() {
    return m_primaryOutputStalled.exchange(false, std::memory_order_acq_rel);
}

HRESULT MediaSessionManager::UpdateEncoderRuntimeSequenceHeader(
    mediaSession::EncoderRuntime& runtime,
    IMFMediaType* mediaType,
    const std::string& context) {
    if (!mediaType) {
        return E_INVALIDARG;
    }

    BYTE* sequenceHeaderData = nullptr;
    UINT32 sequenceHeaderSize = 0;
    const HRESULT headerHr = mediaType->GetAllocatedBlob(
        MF_MT_MPEG_SEQUENCE_HEADER,
        &sequenceHeaderData,
        &sequenceHeaderSize
    );

    std::vector<uint8_t> normalizedSequenceHeader;
    if (SUCCEEDED(headerHr) && sequenceHeaderData && sequenceHeaderSize > 0) {
        (void)TryExtractH264ParameterSets(
            sequenceHeaderData,
            sequenceHeaderSize,
            normalizedSequenceHeader
        );
    }

    if (sequenceHeaderData) {
        CoTaskMemFree(sequenceHeaderData);
        sequenceHeaderData = nullptr;
    }

    runtime.sequenceHeader = std::move(normalizedSequenceHeader);
    if (runtime.primary) {
        std::lock_guard<std::mutex> sequenceLock(m_primaryVideoSequenceHeaderMutex);
        m_primaryVideoSequenceHeader = runtime.sequenceHeader;
    }

    if (runtime.sequenceHeader.empty()) {
        log_debug(
            DescribeEncoderRuntimeLabel(runtime) +
            " sequence header unavailable in " + context +
            ". HR: " + util::to_hex_string(headerHr)
        );
        return FAILED(headerHr) ? headerHr : MF_E_ATTRIBUTENOTFOUND;
    }

    if (runtime.primary && !runtime.loggedBitstreamProfile) {
        LogH264BitstreamProfileLevel(
            context + "_sequence_header",
            runtime.sequenceHeader.data(),
            runtime.sequenceHeader.size()
        );
        runtime.loggedBitstreamProfile = true;
        m_loggedVideoEncoderBitstreamProfile = true;
    }

    if (runtime.primary) {
        m_output.EnqueueVideoConfig(
            runtime.sequenceHeader.data(),
            static_cast<ULONG>(runtime.sequenceHeader.size()));
    }

    return S_OK;
}

void MediaSessionManager::LogVideoEncoderCapacity(const std::string& stage, IMFMediaType* outputType) {
    if (!m_pVideoEncoderMFT) {
        return;
    }

    winrt::com_ptr<IMFAttributes> mftAttributes;
    HRESULT hr = m_pVideoEncoderMFT->GetAttributes(mftAttributes.put());
    if (FAILED(hr) || !mftAttributes) {
        log_debug("Video encoder capacity[" + stage + "]: GetAttributes failed. HR: " + util::to_hex_string(hr));
        return;
    }

    UINT32 maxMacroblocksPerSecond = 0;
    hr = mftAttributes->GetUINT32(MF_VIDEO_MAX_MB_PER_SEC, &maxMacroblocksPerSecond);
    if (FAILED(hr)) {
        log_debug("Video encoder capacity[" + stage + "]: MF_VIDEO_MAX_MB_PER_SEC unavailable. HR: " + util::to_hex_string(hr));
        return;
    }

    UINT32 frameWidth = m_width;
    UINT32 frameHeight = m_height;

    winrt::com_ptr<IMFMediaType> ownedOutputType;
    IMFMediaType* typeForFrameSize = outputType;
    if (!typeForFrameSize) {
        HRESULT hrType = m_pVideoEncoderMFT->GetOutputCurrentType(0, ownedOutputType.put());
        if (SUCCEEDED(hrType) && ownedOutputType) {
            typeForFrameSize = ownedOutputType.get();
        }
    }

    if (typeForFrameSize) {
        UINT32 outputWidth = 0;
        UINT32 outputHeight = 0;
        if (SUCCEEDED(MFGetAttributeSize(typeForFrameSize, MF_MT_FRAME_SIZE, &outputWidth, &outputHeight)) &&
            outputWidth > 0 && outputHeight > 0) {
            frameWidth = outputWidth;
            frameHeight = outputHeight;
        }
    }

    const UINT64 macroblocksPerFrame =
        static_cast<UINT64>((frameWidth + 15) / 16) *
        static_cast<UINT64>((frameHeight + 15) / 16);
    const double approxMaxFps =
        macroblocksPerFrame > 0
            ? static_cast<double>(maxMacroblocksPerSecond) / static_cast<double>(macroblocksPerFrame)
            : 0.0;

    std::ostringstream oss;
    oss << "Video encoder capacity[" << stage << "]: MF_VIDEO_MAX_MB_PER_SEC="
        << maxMacroblocksPerSecond
        << ", frameSize=" << frameWidth << "x" << frameHeight
        << ", macroblocksPerFrame=" << macroblocksPerFrame
        << ", approxMaxFps=" << std::fixed << std::setprecision(1) << approxMaxFps;
    log_debug(oss.str());
}

void MediaSessionManager::LogH264BitstreamProfileLevel(const std::string& stage, const BYTE* data, size_t size) {
    const std::optional<H264ProfileLevelInfo> parsed = TryParseH264ProfileLevel(data, size);
    if (!parsed.has_value()) {
        log_debug(
            "H.264 bitstream[" + stage + "]: unable to parse SPS/profile-level from " +
            std::to_string(size) + " bytes."
        );
        return;
    }

    std::ostringstream oss;
    oss << "H.264 bitstream[" << stage << "]: format=" << parsed->format
        << ", profile_idc=" << static_cast<unsigned int>(parsed->profileIdc)
        << " (" << H264ProfileName(parsed->profileIdc) << ")"
        << ", constraint_flags=0x" << std::hex << std::setw(2) << std::setfill('0')
        << static_cast<unsigned int>(parsed->constraintFlags)
        << std::dec << std::setfill(' ')
        << ", level_idc=" << static_cast<unsigned int>(parsed->levelIdc)
        << " (" << H264LevelName(parsed->levelIdc) << ")"
        << ", spsBytes=" << parsed->spsBytes;
    log_debug(oss.str());
    m_loggedVideoEncoderBitstreamProfile = true;
}

void MediaSessionManager::DumpMfAttributes(IMFAttributes* attributes, const std::string& stage) {
    DumpMfAttributesImpl(attributes, stage);
}

void MediaSessionManager::LogVideoEncoderAdapterBinding(IMFAttributes* activatedMftAttributes, const std::string& stage) {
    LUID d3dAdapterLuid = {};
    std::string d3dAdapterDescription;
    if (TryGetD3DDeviceAdapterInfo(m_d3dDevice.get(), &d3dAdapterLuid, &d3dAdapterDescription)) {
        log_debug("Video encoder adapter[" + stage + "]: D3D device adapter = " + d3dAdapterDescription);
    } else {
        log_debug("Video encoder adapter[" + stage + "]: failed to query D3D device adapter.");
    }

    bool loggedAnyMftAdapter = false;
    auto logMftAdapter = [&](IMFAttributes* attributes, const char* label) {
        if (!attributes) {
            return;
        }

        std::string rawValue;
        LUID mftLuid = {};
        if (TryGetAttributeLuid(attributes, MFT_ENUM_ADAPTER_LUID, &mftLuid, &rawValue)) {
            loggedAnyMftAdapter = true;
            std::string relation = "unknown";
            if (!d3dAdapterDescription.empty()) {
                relation =
                    (mftLuid.HighPart == d3dAdapterLuid.HighPart && mftLuid.LowPart == d3dAdapterLuid.LowPart)
                        ? "matches_d3d_device"
                        : "differs_from_d3d_device";
            }
            log_debug(
                "Video encoder adapter[" + stage + "]: " + label +
                " MFT_ENUM_ADAPTER_LUID=" + LuidToString(mftLuid) +
                " raw=" + rawValue +
                " relation=" + relation
            );
        } else {
            log_debug("Video encoder adapter[" + stage + "]: " + label + " MFT_ENUM_ADAPTER_LUID unavailable.");
        }
    };

    logMftAdapter(m_selectedVideoEncoderActivate.get(), "selected_activate");
    logMftAdapter(activatedMftAttributes, "activated_mft");

    if (!loggedAnyMftAdapter) {
        log_debug("Video encoder adapter[" + stage + "]: no MFT adapter LUID was exposed.");
    }
}

void MediaSessionManager::DumpVideoEncoderRuntimeState(const std::string& stage) {
    if (!m_pVideoEncoderMFT) {
        return;
    }

    if (m_videoCodecApi) {
        const std::vector<CodecPropertyDescriptor> runtimeStats = {
#ifdef CODECAPI_AVEncStatVideoTotalFrames
            {&CODECAPI_AVEncStatVideoTotalFrames, "CODECAPI_AVEncStatVideoTotalFrames"},
#endif
#ifdef CODECAPI_AVEncStatVideoCodedFrames
            {&CODECAPI_AVEncStatVideoCodedFrames, "CODECAPI_AVEncStatVideoCodedFrames"},
#endif
#ifdef CODECAPI_AVEncStatVideoOutputFrameRate
            {&CODECAPI_AVEncStatVideoOutputFrameRate, "CODECAPI_AVEncStatVideoOutputFrameRate"},
#endif
        };
        for (const CodecPropertyDescriptor& property : runtimeStats) {
            LogCodecRuntimeStat(m_videoCodecApi.get(), property, stage.c_str());
        }

        const std::vector<CodecPropertyDescriptor> runtimeConfigProperties = {
#ifdef CODECAPI_AVEncVideoTemporalLayerCount
            {&CODECAPI_AVEncVideoTemporalLayerCount, "CODECAPI_AVEncVideoTemporalLayerCount"},
#endif
        };
        for (const CodecPropertyDescriptor& property : runtimeConfigProperties) {
            LogCodecRuntimeStat(m_videoCodecApi.get(), property, stage.c_str());
        }
    } else {
        log_debug("ICodecAPI runtime[" + stage + "]: unavailable because m_videoCodecApi is null.");
    }

    winrt::com_ptr<IMFAttributes> mftAttributes;
    const HRESULT hr = m_pVideoEncoderMFT->GetAttributes(mftAttributes.put());
    if (FAILED(hr) || !mftAttributes) {
        log_debug("MFT attr[" + stage + "]: GetAttributes failed. HR: " + util::to_hex_string(hr));
        return;
    }

    LogMftUInt32Attribute(mftAttributes.get(), MF_SA_D3D11_AWARE, "MF_SA_D3D11_AWARE", stage.c_str());
    LogMftUInt32Attribute(mftAttributes.get(), MF_TRANSFORM_ASYNC, "MF_TRANSFORM_ASYNC", stage.c_str());
    LogMftUInt32Attribute(mftAttributes.get(), MF_TRANSFORM_ASYNC_UNLOCK, "MF_TRANSFORM_ASYNC_UNLOCK", stage.c_str());
    LogMftUInt32Attribute(mftAttributes.get(), MF_SA_MINIMUM_OUTPUT_SAMPLE_COUNT, "MF_SA_MINIMUM_OUTPUT_SAMPLE_COUNT", stage.c_str());
    LogMftUInt32Attribute(mftAttributes.get(), MF_SA_MINIMUM_OUTPUT_SAMPLE_COUNT_PROGRESSIVE, "MF_SA_MINIMUM_OUTPUT_SAMPLE_COUNT_PROGRESSIVE", stage.c_str());
    LogMftUInt32Attribute(mftAttributes.get(), MF_SA_REQUIRED_SAMPLE_COUNT_PROGRESSIVE, "MF_SA_REQUIRED_SAMPLE_COUNT_PROGRESSIVE", stage.c_str());
    LogMftUInt32Attribute(mftAttributes.get(), MFT_ENCODER_SUPPORTS_CONFIG_EVENT, "MFT_ENCODER_SUPPORTS_CONFIG_EVENT", stage.c_str());
    DumpTargetedH264FeatureAttributes(mftAttributes.get(), stage.c_str());
    DumpTransformStreamShape(m_pVideoEncoderMFT.get(), stage + "_streams");
    LogVideoEncoderCapacity(stage);
    LogVideoEncoderAdapterBinding(mftAttributes.get(), stage);
    DumpMfAttributes(mftAttributes.get(), stage + "_all");
}

HRESULT MediaSessionManager::SendVideoEncodingParametersEvent(
    mediaSession::EncoderRuntime& runtime,
    const std::string& context) {
    if (!runtime.encoderMft) {
        return MF_E_NOT_INITIALIZED;
    }
    if (!runtime.supportsConfigEvent) {
        log_debug(context + ": Skipping MEEncodingParameters because MFT_ENCODER_SUPPORTS_CONFIG_EVENT is not set.");
        return S_FALSE;
    }

    winrt::com_ptr<IMFMediaEvent> event;
    PROPVARIANT emptyValue;
    PropVariantInit(&emptyValue);
    HRESULT hr = MFCreateMediaEvent(MEEncodingParameters, GUID_NULL, S_OK, &emptyValue, event.put());
    PropVariantClear(&emptyValue);
    if (FAILED(hr) || !event) {
        log_debug(context + ": MFCreateMediaEvent(MEEncodingParameters) failed. HR: " + util::to_hex_string(hr));
        return hr;
    }

    winrt::com_ptr<IMFAttributes> eventAttributes;
    hr = event->QueryInterface(IID_PPV_ARGS(eventAttributes.put()));
    if (FAILED(hr) || !eventAttributes) {
        log_debug(context + ": Failed to QI MEEncodingParameters event to IMFAttributes. HR: " + util::to_hex_string(hr));
        return hr;
    }

    auto setEventUInt32 = [&](const GUID& key, uint32_t value, const char* name) {
        const HRESULT setHr = eventAttributes->SetUINT32(key, value);
        log_debug(
            context + ": MEEncodingParameters set " + std::string(name) +
            "=" + std::to_string(value) + " HR: " + util::to_hex_string(setHr)
        );
        return setHr;
    };
    auto setEventUInt64 = [&](const GUID& key, uint64_t value, const char* name) {
        const HRESULT setHr = eventAttributes->SetUINT64(key, value);
        log_debug(
            context + ": MEEncodingParameters set " + std::string(name) +
            "=" + std::to_string(value) + " decoded=" + PackedRatioToString(value) +
            " HR: " + util::to_hex_string(setHr)
        );
        return setHr;
    };

    uint32_t attributesSet = 0;
    if (SUCCEEDED(setEventUInt32(MF_EVENT_MFT_INPUT_STREAM_ID, 0, "MF_EVENT_MFT_INPUT_STREAM_ID"))) {
        ++attributesSet;
    }
    if (SUCCEEDED(setEventUInt32(CODECAPI_AVEncCommonRateControlMode, m_rateControlMode, "CODECAPI_AVEncCommonRateControlMode"))) {
        ++attributesSet;
    }
    if (SUCCEEDED(setEventUInt32(CODECAPI_AVEncCommonMeanBitRate, runtime.bitrate, "CODECAPI_AVEncCommonMeanBitRate"))) {
        ++attributesSet;
    }
    const uint64_t derivedPeakBitrate =
        m_maxVideoBitrate > 0 ? static_cast<uint64_t>(m_maxVideoBitrate)
                              : static_cast<uint64_t>(std::llround(static_cast<double>(runtime.bitrate) * m_peakBitrateRatio));
    const uint32_t peakBitrate =
        static_cast<uint32_t>(std::min<uint64_t>(derivedPeakBitrate, std::numeric_limits<uint32_t>::max()));
    if (SUCCEEDED(setEventUInt32(CODECAPI_AVEncCommonMaxBitRate, peakBitrate, "CODECAPI_AVEncCommonMaxBitRate"))) {
        ++attributesSet;
    }
    if (SUCCEEDED(setEventUInt32(CODECAPI_AVEncCommonQualityVsSpeed, m_qualityPreset, "CODECAPI_AVEncCommonQualityVsSpeed"))) {
        ++attributesSet;
    }
    if (SUCCEEDED(setEventUInt32(CODECAPI_AVLowLatencyMode, m_lowLatencyMode ? 1U : 0U, "CODECAPI_AVLowLatencyMode"))) {
        ++attributesSet;
    }
    if (SUCCEEDED(setEventUInt32(CODECAPI_AVEncCommonLowLatency, m_lowLatencyMode ? 1U : 0U, "CODECAPI_AVEncCommonLowLatency"))) {
        ++attributesSet;
    }

    if (attributesSet == 0) {
        log_debug(context + ": MEEncodingParameters event has no attributes to send.");
        return S_FALSE;
    }

    DumpMfAttributes(eventAttributes.get(), context + "_event_attrs");
    hr = runtime.encoderMft->ProcessEvent(0, event.get());
    log_debug(context + ": ProcessEvent(MEEncodingParameters) returned HR: " + util::to_hex_string(hr));
    return hr;
}

HRESULT MediaSessionManager::ProcessFrameDXGI(
    ID3D11Texture2D* pSurface,
    LONGLONG timestamp,
    LONGLONG duration,
    ID3D11Texture2D* pCaptureSurface) {
    if (m_pipelineMode == PipelineMode::Topology) {
        return ProcessFrameDXGITopology(pSurface, pCaptureSurface, timestamp, duration);
    }

    return ProcessFrameDXGIDirect(pSurface, timestamp, duration);
}

HRESULT MediaSessionManager::ProcessFrameDXGIDirect(
    ID3D11Texture2D* pSurface,
    LONGLONG timestamp,
    LONGLONG duration) {
    const auto encodeStart = std::chrono::high_resolution_clock::now();
    auto finish = [&](HRESULT hr) {
        const auto encodeEnd = std::chrono::high_resolution_clock::now();
        CaptureMetrics::GetInstance().RecordVideoEncode(
            std::chrono::duration_cast<std::chrono::microseconds>(encodeEnd - encodeStart).count() / 1000.0
        );
        return hr;
    };

    static int encFrameCounter = 0;
    static auto encLastLogTime = std::chrono::high_resolution_clock::now();
    ++encFrameCounter;
    const auto encNow = std::chrono::high_resolution_clock::now();
    if (std::chrono::duration_cast<std::chrono::seconds>(encNow - encLastLogTime).count() >= 1) {
        log_debug("Encoding FPS (frames in last second): " + std::to_string(encFrameCounter));
        encFrameCounter = 0;
        encLastLogTime = encNow;
    }

    if (!pSurface || m_bStopping) {
        LOG_HOTPATH("Cannot process DXGI frame: surface=" + std::to_string(pSurface != nullptr) +
                  ", stopping=" + std::to_string(m_bStopping));
        return finish(E_ABORT);
    }

    try {
        auto primaryRuntime = GetPrimaryTopologyRuntimeSnapshot();
        if (!primaryRuntime) {
            log_debug("ProcessFrameDXGI: primary video encoder runtime is not initialized.");
            return finish(E_UNEXPECTED);
        }

        HRESULT primaryHr = S_OK;
        {
            std::lock_guard<std::mutex> primaryLifecycleLock(primaryRuntime->lifecycleMutex);
            if (!primaryRuntime->active || !primaryRuntime->encoderMft) {
                log_debug("ProcessFrameDXGI: primary video encoder runtime is not initialized.");
                return finish(E_UNEXPECTED);
            }
            primaryHr = ProcessEncoderRuntimeFrame(
                *primaryRuntime,
                pSurface,
                m_width,
                m_height,
                nullptr,
                0,
                0,
                timestamp,
                duration);
        }
        UpdateTopologyMetricsSnapshot();
        return primaryHr;
    } catch (const std::exception& e) {
        log_debug("Exception in ProcessFrameDXGI: " + std::string(e.what()) +
                  ", timestamp=" + std::to_string(timestamp) +
                  ", duration=" + std::to_string(duration));
        return finish(E_FAIL);
    }
}

#include "../native/shared_abi/OwnedNapiPromise.h"
#include "../native/shared_abi/OwnedBoundary.h"
#include "pch.h"
#include "SimpleCapture.h"
#include "WgcCaptureSession.h"
#include "CaptureLifecycleNotifier.h"
#include "CaptureOutputSizing.h"
#include "debug_log.h"
#include <thread>
#include <mutex>
#include <chrono>
#include "util.h"
#include <cstdint>
#include <windows.graphics.capture.interop.h>
#include <sstream>
#include <iomanip>
#include <cmath>
#include "InMemoryByteStream.h"
#include "MediaSessionManager.h"
#include "CaptureMetrics.h"
#include <wrl/client.h> // For Microsoft::WRL::ComPtr
#include <cctype>
#include <limits>
#include <algorithm>
#include <utility>
#include <system_error>
#include <stdexcept>

namespace winrt
{
    using namespace Windows::Foundation;
    using namespace Windows::Graphics;
    using namespace Windows::Graphics::Capture;
    using namespace Windows::Graphics::DirectX;
    using namespace Windows::Graphics::DirectX::Direct3D11;
    using namespace Microsoft::WRL; // For ComPtr
}

namespace util
{
    using namespace robmikh::common::uwp;
}

std::unique_ptr<SimpleCapture> g_capture;

namespace {
std::atomic<uint64_t> nextCaptureIdentity{1};

std::shared_ptr<CaptureRetirementJob> captureRetirement;
struct CaptureRetirementEnvironment {
    RetainedOwnerFailure cleanupFailure;
    Napi::Reference<Napi::Promise> stopPromise;
    Napi::Reference<Napi::Promise> rawPromise;
};

class CaptureRetirementWaiter final : public Napi::AsyncWorker {
public:
    CaptureRetirementWaiter(Napi::Env env, std::shared_ptr<CaptureRetirementJob> job, bool raw)
        : Napi::AsyncWorker(env), deferred(env, "NATIVE_CAPTURE_WAITER_BOUNDARY_FAILED"), job(std::move(job)), raw(raw) {}
    Napi::Promise Promise() const { return deferred.Promise(); }
    void Execute() override {
    RunOwnedBoundary(waiterFailure, "capture-waiter-execute", [&] {
        const auto receipt = raw ? job->AwaitSettlement() : job->WaitForPublic();
        pending = receipt.pending;
        failed = receipt.result.disposition != mediaSession::RetirementDisposition::Retired;
        hresult = receipt.result.hresult;
        identity = receipt.identity;
        code = receipt.code;

    }, [this](bool completed) noexcept { if (!completed) { pending = true; failed = true; hresult = E_FAIL; } });
}
    void OnOK() override {
    RunOwnedBoundary(waiterFailure, "capture-waiter-completion", [&] {
        auto result = Napi::Object::New(Env());
        result.Set("status", failed ? "failed" : "retired");
        result.Set("pending", pending);
        if (failed) result.Set("code",
            code ? code : hresult == HRESULT_FROM_WIN32(WAIT_TIMEOUT) ? "NATIVE_CAPTURE_STOP_DEADLINE" : "NATIVE_CAPTURE_RETIREMENT_FAILED");
        else result.Set("code", Env().Null());
        result.Set("hresult", FormatHresult(hresult));
        result.Set("captureIdentity", Napi::Number::New(Env(), static_cast<double>(identity)));
        log_retirement_stage(raw ? "addon-raw-return" : "addon-return", "complete", identity, 0, 0, hresult);
        deferred.Resolve(result);

    }, [this](bool completed) noexcept { deferred.SettleBoundary(completed); });
}
private:
    static std::string FormatHresult(HRESULT hr) {
        std::ostringstream stream;
        stream << "0x" << std::uppercase << std::hex << std::setw(8) << std::setfill('0') << static_cast<uint32_t>(hr);
        return stream.str();
    }
    OwnedNapiPromise deferred;
    RetainedOwnerFailure waiterFailure;
    std::shared_ptr<CaptureRetirementJob> job;
    bool raw;
    bool pending = false;
    bool failed = false;
    HRESULT hresult = S_OK;
    const char* code = nullptr;
    uint64_t identity = 0;
};
}

namespace {
std::string FormatStartupHresult(HRESULT hresult)
{
    std::ostringstream stream;
    stream << "0x" << std::uppercase << std::hex << std::setw(8) << std::setfill('0')
           << static_cast<uint32_t>(hresult);
    return stream.str();
}

void ThrowWgcStartError(Napi::Env env, const std::string& stage, HRESULT hresult)
{
    Napi::Error error = Napi::Error::New(env, "WGC capture start failed");
    error.Value().Set("code", "WGC_START_FAILED");
    error.Value().Set("stage", stage);
    error.Value().Set("hresult", FormatStartupHresult(hresult));
    error.ThrowAsJavaScriptException();
}
}

// Static member definitions for encoder parameters
VideoEncoderParams SimpleCapture::s_encoderParams;
std::mutex SimpleCapture::s_encoderParamsMutex;

// Static method to set encoder parameters for next capture session
void SimpleCapture::SetEncoderParams(const VideoEncoderParams& params) {
    std::lock_guard<std::mutex> lock(s_encoderParamsMutex);
    s_encoderParams = params;
    log_debug("Encoder parameters set for next capture session");
}


SimpleCapture::SimpleCapture(
    winrt::Windows::Graphics::DirectX::Direct3D11::IDirect3DDevice const& device)
    : m_device(device), m_identity(nextCaptureIdentity.fetch_add(1))
{
    auto constructor_start = std::chrono::high_resolution_clock::now();
    try {
        log_debug("SimpleCapture constructor called");
        m_d3dDevice = GetDXGIInterfaceFromObject<ID3D11Device>(m_device);
        m_deviceLoss = std::make_shared<CaptureDeviceLoss>(m_d3dDevice, m_identity,
            [this](const CaptureDeviceLossOutcome& outcome) {
                HandleDeviceLoss(outcome);
            });
        m_contextGate = std::make_shared<D3DImmediateContextGate>(m_d3dDevice.get());
        if (!m_contextGate->IsReady()) {
            throw std::runtime_error("Failed to acquire the D3D11 immediate context.");
        }

        {
            std::lock_guard<std::mutex> lock(s_encoderParamsMutex);
            if (s_encoderParams.width.has_value() && s_encoderParams.width.value() > 0) {
                m_requestedOutputWidth = capture_output_sizing::AlignEvenAtLeastTwo(s_encoderParams.width.value());
            }
            if (s_encoderParams.height.has_value() && s_encoderParams.height.value() > 0) {
                m_requestedOutputHeight = capture_output_sizing::AlignEvenAtLeastTwo(s_encoderParams.height.value());
            }
            m_forceOutputSize = (m_requestedOutputWidth > 0 || m_requestedOutputHeight > 0);

        }
        log_debug("SimpleCapture GPU sync mode: " + std::to_string(static_cast<uint32_t>(m_gpuSyncMode)));
        log_debug("SimpleCapture encoder input mode: " + std::to_string(static_cast<uint32_t>(m_encoderInputMode)));
        log_debug("SimpleCapture sample timing mode: " + std::to_string(static_cast<uint32_t>(m_sampleTimingMode)));
        log_debug("SimpleCapture sample timing fps: " + std::to_string(m_sampleTimingFps));
        // Production preset validation: diagnostic/compatibility modes destroy
        // GPU/CPU overlap and must never run by accident. They remain usable as
        // explicit probes; this surfaces them loudly at setup time.
        if (m_gpuSyncMode != GpuSyncMode::None) {
            log_debug_sync("CAPTURE CONFIG WARNING: gpuSyncMode=" +
                           std::to_string(static_cast<uint32_t>(m_gpuSyncMode)) +
                           " (explicit GPU sync) can stall the capture pipeline; production uses GpuSyncMode::None.");
        }
        if (m_encoderInputMode != BgraToNv12Converter::EncoderInputMode::Direct) {
            log_debug_sync("CAPTURE CONFIG WARNING: encoderInputMode=" +
                           std::to_string(static_cast<uint32_t>(m_encoderInputMode)) +
                           " adds an extra texture copy per frame; production uses EncoderInputMode::Direct.");
        }
#if CAPTURE_HOTPATH_LOGGING
        log_debug_sync("CAPTURE CONFIG WARNING: CAPTURE_HOTPATH_LOGGING=1 build; per-frame logging hurts performance.");
#endif
        if (m_forceOutputSize) {
            log_debug("SimpleCapture requested encode output size: " +
                      std::to_string(m_requestedOutputWidth) + "x" +
                      std::to_string(m_requestedOutputHeight));
        }
        if (m_gpuSyncMode == GpuSyncMode::EventQuery) {
            D3D11_QUERY_DESC queryDesc = {};
            queryDesc.Query = D3D11_QUERY_EVENT;
            HRESULT queryHr = m_d3dDevice->CreateQuery(&queryDesc, m_nv12ReadyQuery.put());
            if (FAILED(queryHr)) {
                log_debug("SimpleCapture: Failed to create D3D11 event query for GPU sync. HRESULT: " + util::to_hex_string(queryHr));
                m_gpuSyncMode = GpuSyncMode::None;
            }
        }

        m_converter = std::make_unique<BgraToNv12Converter>(
            m_d3dDevice.get(), m_contextGate, m_deviceLoss, m_encoderInputMode);

        log_debug("SimpleCapture constructor completed");
    } catch (const winrt::hresult_error& e) {
        log_debug("HRESULT error in SimpleCapture constructor: " + winrt::to_string(e.message()));
        throw;
    } catch (const std::exception& e) {
        log_debug("Standard exception in SimpleCapture constructor: " + std::string(e.what()));
        throw;
    } catch (...) {
        log_debug("Unknown exception in SimpleCapture constructor");
        throw;
    }
    auto constructor_end = std::chrono::high_resolution_clock::now();
    log_debug("SimpleCapture constructor duration: " + std::to_string(
        std::chrono::duration_cast<std::chrono::microseconds>(constructor_end - constructor_start).count()) + " µs");
}

SimpleCapture::~SimpleCapture()
{
    Close();
}

void SimpleCapture::StartCapture(
    winrt::Windows::Graphics::Capture::GraphicsCaptureItem const& item,
    winrt::Windows::Graphics::DirectX::DirectXPixelFormat pixelFormat,
    HWND sourceHwnd,
    const std::vector<DWORD>& processIds,
    const AudioCaptureOptions& audioOptions)
{
    if (m_wgcSession) {
        throw std::logic_error("WGC capture session already exists.");
    }

    try {
        CaptureMetrics::GetInstance().SetCaptureIdentity(m_identity);
        VideoEncoderParams localParams;
        uint32_t targetFps = 120;
        {
            std::lock_guard<std::mutex> lock(s_encoderParamsMutex);
            localParams = s_encoderParams;
            if (localParams.fps.has_value() && localParams.fps.value() > 0) {
                targetFps = std::min(std::max(localParams.fps.value(), 1u), 240u);
            }
        }

        m_mediaSessionManager.attach(new MediaSessionManager(m_mediaFoundationOutput, m_identity, m_deviceLoss));
        if (localParams.hasCustomSettings()) {
            m_mediaSessionManager->SetEncoderParams(localParams);
        }
        HRESULT hr = m_mediaSessionManager->Initialize();
        if (FAILED(hr)) {
            throw std::runtime_error("Failed to initialize MediaSessionManager");
        }
        hr = m_mediaFoundationOutput.CreateByteStream();
        if (FAILED(hr)) {
            throw std::runtime_error("Failed to create Media Foundation output stream");
        }
        hr = m_mediaSessionManager->CreateSession();
        if (FAILED(hr)) {
            throw std::runtime_error("Failed to create Media Foundation session");
        }
        QueryPerformanceFrequency(&m_qpcFreq);
        util::ValidateQpcFrequency(m_qpcFreq.QuadPart);

        WgcCaptureSession::Config config{
            m_device,
            m_d3dDevice,
            m_contextGate,
            m_deviceLoss,
            item,
            pixelFormat,
            sourceHwnd,
            m_requestedOutputWidth,
            m_requestedOutputHeight,
            m_forceOutputSize,
            targetFps
        };
        WgcCaptureSession::Collaborators collaborators{
            [this](const AudioCaptureOptions& options) { return PrepareAudio(options); },
            [this](UINT width, UINT height) {
                return m_mediaSessionManager
                    ? m_mediaSessionManager->CreateTopology(
                        m_d3dDevice.get(), m_contextGate, width, height)
                    : E_UNEXPECTED;
            },
            [this]() { return m_audioPipeline.Configure(); },
            [this]() {
                return m_mediaSessionManager ? m_mediaSessionManager->StartSession() : E_UNEXPECTED;
            },
            [this](const AudioCaptureOptions& options, const std::vector<DWORD>& ids, LONGLONG baseQpc) {
                return StartAudio(options, ids, baseQpc);
            },
            [this](uint32_t fps) { ConfigureSampleTiming(fps); },
            [this]() { ResetConverterForResize(); },
            [this](auto const& texture, bool synthetic, UINT width, UINT height, auto start, captureBoundary::Context context) {
                return ConvertAndSubmitBgraFrame(texture, synthetic, width, height, start, context);
            },
            [this]() {
                return m_mediaSessionManager && m_mediaSessionManager->HasPendingKeyframeRequest();
            },
            [this]() {
                if (m_mediaSessionManager) m_mediaSessionManager->RequestKeyframe();
            },
            [this]() {
                return m_mediaSessionManager && m_mediaSessionManager->ConsumePrimaryOutputStall();
            },
            [this]() { FenceFailedCaptureStart(); }
        };

        m_wgcSession = std::make_unique<WgcCaptureSession>(
            std::move(config), std::move(collaborators));
        m_wgcSession->Start(processIds, audioOptions);
    } catch (...) {
        FenceFailedCaptureStart();
        throw;
    }
}

KeyframeRequestOutcome SimpleCapture::RequestNativeKeyframe() {
    if (m_closed.load(std::memory_order_acquire)) return KeyframeRequestOutcome::Retiring;
    return m_mediaSessionManager ? m_mediaSessionManager->RequestKeyframe() : KeyframeRequestOutcome::Retiring;
}

void SimpleCapture::HandleDeviceLoss(const CaptureDeviceLossOutcome& outcome) {
    m_closed.store(true, std::memory_order_release);
    m_submitCv.notify_all();
    if (m_mediaSessionManager) m_mediaSessionManager->FenceInput();
    if (m_wgcSession) m_wgcSession->FenceRetirement();
    m_audioPipeline.FenceRetirement();
    CaptureLifecycleEvent event;
    event.state = "ended";
    event.reason = "device-lost";
    event.code = "NATIVE_CAPTURE_DEVICE_LOST";
    event.operationHr = FormatStartupHresult(outcome.operationHr);
    event.removedReason = FormatStartupHresult(outcome.removedReason);
    event.stage = outcome.stage;
    event.captureIdentity = outcome.captureIdentity;
    event.occurredAtMs = outcome.occurredAtMs;
    NotifyCaptureLifecycleEvent(std::move(event));
}

void SimpleCapture::FenceRetirement() noexcept {
    m_closed.store(true, std::memory_order_release);
    m_submitCv.notify_all();
    if (m_wgcSession) m_wgcSession->FenceRetirement();
    if (m_loopbackCapture) m_loopbackCapture->FenceRetirement();
    m_audioPipeline.FenceRetirement();
    if (m_mediaSessionManager) m_mediaSessionManager->FenceInput();
}

void SimpleCapture::Close() {
    if (m_retired) return;
    const HRESULT hr = Retire(std::chrono::steady_clock::now() + kCaptureRetirementDeadline);
    if (FAILED(hr)) std::terminate();
}

HRESULT SimpleCapture::Retire(mediaSession::RetirementDeadline deadline) {
    if (m_retired) return S_OK;
    FenceRetirement();
    log_retirement_stage("wgc-settlement", "enter", m_identity);
    if (m_wgcSession) {
        const HRESULT hr = m_wgcSession->Close();
        if (FAILED(hr)) {
            log_retirement_stage("wgc-settlement", "complete", m_identity, 0, 0, hr);
            return hr;
        }
    }
    log_retirement_stage("wgc-settlement", "complete", m_identity);
    log_retirement_stage("audio-settlement", "enter", m_identity);
    if (m_loopbackCapture) {
        const HRESULT hr = m_loopbackCapture->StopCaptureAsync();
        if (FAILED(hr)) {
            log_retirement_stage("audio-settlement", "complete", m_identity, 0, 0, hr);
            return hr;
        }
        m_loopbackCapture = nullptr;
    }
    HRESULT hr = m_audioPipeline.Shutdown();
    log_retirement_stage("audio-settlement", "complete", m_identity, 0, 0, hr);
    if (FAILED(hr)) return hr;
    if (m_mediaSessionManager) {
        hr = m_mediaSessionManager->StopSession();
        if (FAILED(hr)) return hr;
        hr = m_mediaSessionManager->Shutdown(deadline);
        if (FAILED(hr)) return hr;
        m_mediaSessionManager = nullptr;
    }
    m_wgcSession.reset();
    log_retirement_stage("capture-release", "enter", m_identity);
    m_converter.reset();
    m_device = nullptr;
    m_d3dDevice = nullptr;
    m_nv12ReadyQuery = nullptr;
    m_contextGate.reset();
    CaptureMetrics::GetInstance().BoundaryEvidence().Stop();
    m_retired = true;
    log_retirement_stage("capture-release", "complete", m_identity);
    return S_OK;
}

HRESULT SimpleCapture::ConvertAndSubmitBgraFrame(
    winrt::com_ptr<ID3D11Texture2D> const& bgraTexture,
    bool syntheticRepeat,
    UINT targetNv12Width,
    UINT targetNv12Height,
    std::chrono::high_resolution_clock::time_point start, captureBoundary::Context context) {
    if (m_closed.load(std::memory_order_acquire)) return S_FALSE;
    const int64_t conversionEntryUs = CaptureMetrics::BoundaryNowUs();
    context.submissionSequence = CaptureMetrics::GetInstance().BoundaryEvidence().NextSubmission();
    context.syntheticRepeat = syntheticRepeat;
    CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::ConversionEntry, context, conversionEntryUs);
    std::unique_lock<std::mutex> conversionLock(m_conversionMutex);
    const int64_t conversionAcquiredUs = CaptureMetrics::BoundaryNowUs();
    CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::ConversionAcquired, context, conversionAcquiredUs, conversionAcquiredUs - conversionEntryUs);
    // Record frame received for metrics
    CaptureMetrics::GetInstance().RecordFrameReceived();

    // Use QPC for unified timestamp base with audio
    LARGE_INTEGER qpc;
    QueryPerformanceCounter(&qpc);


    // Calculate video timestamp relative to global base time
    LONGLONG qpcFrameTime = util::QpcDeltaToHns(qpc.QuadPart - m_globalBaseTimeQPC, m_qpcFreq.QuadPart);
    LONGLONG qpcFrameDuration = m_targetFrameDurationHns;
    if (m_prevCaptureSampleTime > 0) {
        qpcFrameDuration = qpcFrameTime - m_prevCaptureSampleTime;
        if (qpcFrameDuration <= 0) {
            qpcFrameDuration = m_targetFrameDurationHns;
            LOG_HOTPATH("Warning: Negative or zero QPC frameDuration calculated, using target duration");
        }
    } else {
        LOG_HOTPATH("First frame, using target frameDuration");
    }
    m_prevCaptureSampleTime = qpcFrameTime;

    LONGLONG frameTime = qpcFrameTime;
    LONGLONG frameDuration = qpcFrameDuration;
    switch (m_sampleTimingMode) {
        case SampleTimingMode::FixedStep:
            frameTime = m_nextFixedSampleTime;
            frameDuration = m_targetFrameDurationHns;
            m_nextFixedSampleTime += m_targetFrameDurationHns;
            break;
        case SampleTimingMode::QpcTimeFixedDuration:
            frameTime = qpcFrameTime;
            frameDuration = m_targetFrameDurationHns;
            break;
        case SampleTimingMode::QpcDelta:
        default:
            frameTime = qpcFrameTime;
            frameDuration = qpcFrameDuration;
            break;
    }
    if (syntheticRepeat) {
        // Repeated static content: keep the QPC presentation time but a normal
        // frame duration — the multi-second real gap must not become a sample
        // duration, and the fixed-step grid advances exactly one step.
        frameDuration = m_targetFrameDurationHns;
    }
    m_prevSubmittedSampleTime = frameTime;
    context.sampleTimestampHns = frameTime;
    CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::Submission, context, CaptureMetrics::BoundaryNowUs());

    // Log video timestamps occasionally
    if (m_diagFrameLogCounter++ % 60 == 0) {
        LOG_HOTPATH("Video timing mode=" + std::to_string(static_cast<uint32_t>(m_sampleTimingMode)) +
                  ", sampleTS=" + std::to_string(frameTime) +
                  ", sampleDur=" + std::to_string(frameDuration) +
                  ", qpcTS=" + std::to_string(qpcFrameTime) +
                  ", qpcDur=" + std::to_string(qpcFrameDuration) +
                  ", QPC=" + std::to_string(qpc.QuadPart) +
                  ", Base=" + std::to_string(m_globalBaseTimeQPC));
    }

    D3D11_TEXTURE2D_DESC bgraDesc;
    bgraTexture->GetDesc(&bgraDesc);

    // --- BGRA to NV12 Conversion ---
    const auto convertStart = std::chrono::high_resolution_clock::now();
    auto conversionResult = m_converter->Convert(bgraTexture, targetNv12Width, targetNv12Height);
    if (!conversionResult) {
        CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::ConversionFinished, context, CaptureMetrics::BoundaryNowUs(), 0, -1, 0, conversionResult.hr);
        m_deviceLoss->Check("convert", conversionResult.hr);
        return conversionResult.hr;
    }
    ApplyGpuSyncProbe();
    const auto convertEnd = std::chrono::high_resolution_clock::now();
    const int64_t conversionFinishedUs = CaptureMetrics::BoundaryNowUs();
    CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::ConversionFinished, context, conversionFinishedUs, conversionFinishedUs - conversionAcquiredUs);
    CaptureMetrics::GetInstance().RecordGpuConvert(
        std::chrono::duration_cast<std::chrono::microseconds>(convertEnd - convertStart).count() / 1000.0
    );
    ID3D11Texture2D* encoderSurface = conversionResult.surface.get();
    HRESULT hr = S_OK;
    // --- End BGRA to NV12 Conversion ---

    // Snapshot everything the Media Foundation submit needs, then release the
    // conversion mutex before encoder work. WGC state was already unlocked by
    // WgcCaptureSession before entering this method.
    winrt::com_ptr<MediaSessionManager> managerLocal = m_mediaSessionManager;
    winrt::com_ptr<ID3D11Texture2D> encoderSurfaceKeepAlive = conversionResult.surface;
    const uint64_t submitTicket = m_submitTicketCounter++;
    conversionLock.unlock();

    const int64_t submitEntryUs = CaptureMetrics::BoundaryNowUs();
    {
        std::unique_lock<std::mutex> submitLock(m_submitMutex);
        m_submitCv.wait(submitLock, [&]() { return m_submitServing == submitTicket || m_closed.load(std::memory_order_acquire); });
        const int64_t submitAcquiredUs = CaptureMetrics::BoundaryNowUs();
        CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::SubmitAcquired, context, submitAcquiredUs, submitAcquiredUs - submitEntryUs);
        if (m_closed.load(std::memory_order_acquire)) {
            m_submitCv.wait(submitLock, [&]() { return m_submitServing == submitTicket; });
            hr = E_UNEXPECTED;
        } else if (managerLocal && encoderSurface) {
            LOG_HOTPATH("OnFrameArrived: Calling ProcessFrameDXGI");
            try {
                hr = managerLocal->ProcessFrameDXGI(
                    encoderSurface,
                    frameTime,
                    frameDuration,
                    bgraTexture.get());
            } catch (const winrt::hresult_error& error) {
                hr = error.code().value;
            } catch (...) {
                hr = E_FAIL;
                log_debug("OnFrameArrived: ProcessFrameDXGI threw; treating as E_FAIL.");
            }
            LOG_HOTPATH("OnFrameArrived: ProcessFrameDXGI returned HR=" + util::to_hex_string(hr));
        } else {
            hr = E_UNEXPECTED;
            log_debug("OnFrameArrived: MediaSessionManager or NV12 texture is null, skipping frame processing.");
        }
        m_submitServing++;
    }
    m_submitCv.notify_all();
    const int64_t submitFinishedUs = CaptureMetrics::BoundaryNowUs();
    CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::SubmitResult, context, submitFinishedUs, submitFinishedUs - submitEntryUs, -1, 0, hr);

    if (FAILED(hr)) {
        if (hr != E_UNEXPECTED) {
            m_deviceLoss->Check("encoder-submit", hr);
            log_debug("Failed to process frame through MediaSessionManager. HRESULT: " + util::to_hex_string(hr));
        }
        // Note: Even on failure, the MFT may have produced encoded output via internal drain.
        // We still record frame timing below since the GPU shader work was done.
    }

    auto end = std::chrono::high_resolution_clock::now();
    auto totalDuration = std::chrono::duration_cast<std::chrono::microseconds>(end - start);

    // Always record frame processing time — the GPU shader + MFT input attempt was done
    // regardless of whether the post-drain returned an error.
    CaptureMetrics::GetInstance().RecordFrameProcessed(totalDuration.count() / 1000.0);

    return hr;
}

HRESULT SimpleCapture::PrepareAudio(const AudioCaptureOptions& audioOptions)
{
    m_audioPipeline.SetEnabled(audioOptions.mode != AudioCaptureMode::None);
    if (audioOptions.mode == AudioCaptureMode::None) return S_OK;
    m_loopbackCapture = Microsoft::WRL::Make<CLoopbackCapture>();
    if (!m_loopbackCapture) return E_OUTOFMEMORY;
    return m_loopbackCapture->Initialize();
}

HRESULT SimpleCapture::StartAudio(
    const AudioCaptureOptions& audioOptions,
    const std::vector<DWORD>& processIds,
    LONGLONG globalBaseTimeQpc)
{
    m_globalBaseTimeQPC = globalBaseTimeQpc;
    if (audioOptions.mode == AudioCaptureMode::None) return S_OK;
    if (!m_loopbackCapture) return E_UNEXPECTED;
    m_loopbackCapture->SetAudioPipeline(&m_audioPipeline);
    return m_loopbackCapture->StartCaptureAsync(
        audioOptions, processIds, audioOptions.isMonitorCapture, m_globalBaseTimeQPC);
}

void SimpleCapture::ConfigureSampleTiming(uint32_t targetFps)
{
    std::lock_guard<std::mutex> lock(m_conversionMutex);
    const uint32_t timingFps = m_sampleTimingFps > 0 ? m_sampleTimingFps : targetFps;
    m_targetFrameDurationHns = timingFps > 0
        ? 10000000LL / static_cast<LONGLONG>(timingFps)
        : 166667;
    if (m_targetFrameDurationHns <= 0) m_targetFrameDurationHns = 166667;
    m_prevSubmittedSampleTime = 0;
    m_prevCaptureSampleTime = 0;
    m_nextFixedSampleTime = 0;
}

void SimpleCapture::ResetConverterForResize()
{
    std::lock_guard<std::mutex> lock(m_conversionMutex);
    if (m_converter) m_converter->ResetForResize();
}

void SimpleCapture::FenceFailedCaptureStart() noexcept
{
    m_closed.store(true, std::memory_order_release);
    if (m_loopbackCapture) m_loopbackCapture->FenceRetirement();
    m_audioPipeline.FenceRetirement();
    if (m_mediaSessionManager) m_mediaSessionManager->FenceInput();
    log_retirement_stage("capture-failure", "pending", m_identity);
}

void SimpleCapture::ApplyGpuSyncProbe() {
    if (!m_contextGate || !m_contextGate->IsReady() || m_gpuSyncMode == GpuSyncMode::None) {
        return;
    }

    const auto syncStart = std::chrono::high_resolution_clock::now();

    if (m_gpuSyncMode == GpuSyncMode::Flush) {
        auto context = m_contextGate->Lock();
        context->Flush();
    } else if (m_gpuSyncMode == GpuSyncMode::EventQuery && m_nv12ReadyQuery) {
        {
            auto context = m_contextGate->Lock();
            context->End(m_nv12ReadyQuery.get());
        }
        while (true) {
            HRESULT hr = S_FALSE;
            {
                auto context = m_contextGate->Lock();
                hr = context->GetData(m_nv12ReadyQuery.get(), nullptr, 0, 0);
            }
            if (hr == S_OK) {
                break;
            }
            if (FAILED(hr)) {
                log_debug("SimpleCapture::ApplyGpuSyncProbe: GetData failed. HRESULT: " + util::to_hex_string(hr));
                break;
            }
            std::this_thread::yield();
        }
    }

    CaptureMetrics::GetInstance().RecordGpuSync(
        std::chrono::duration_cast<std::chrono::microseconds>(std::chrono::high_resolution_clock::now() - syncStart).count() / 1000.0
    );
}

void* SimpleCapture::CreateRetirementEnvironment(Napi::Env env) {
    auto cache = std::make_unique<CaptureRetirementEnvironment>();
    const auto cleanup = env.AddCleanupHook([](CaptureRetirementEnvironment* owner) noexcept {
        RunOwnedBoundary(owner->cleanupFailure, "capture-retirement-environment-cleanup", [&] {
            owner->stopPromise.Reset();
            owner->rawPromise.Reset();
        }, [owner](bool) noexcept { delete owner; });
    }, cache.get());
    if (cleanup.IsEmpty()) throw std::runtime_error("Failed to register capture retirement environment cleanup");
    return cache.release();
}

Napi::Value SimpleCapture::CaptureSetup(const Napi::CallbackInfo& info) {
    auto captureSetupStart = std::chrono::high_resolution_clock::now();
    log_debug("CaptureSetup called");
    Napi::Env env = info.Env();
    if (g_capture) {
        Napi::Error::New(env, "Capture must be retired before replacement").ThrowAsJavaScriptException();
        return env.Null();
    }
    if (captureRetirement && !captureRetirement->CanReplace()) {
        Napi::Error::New(env, "Native capture retirement failed or remains pending").ThrowAsJavaScriptException();
        return env.Null();
    }
    captureRetirement.reset();
    auto& cache = *static_cast<CaptureRetirementEnvironment*>(info.Data());
    cache.stopPromise.Reset();
    cache.rawPromise.Reset();
    std::vector<DWORD> processIds;
    CaptureSetupRequest request;
    try{
        log_debug("Inside try statement");
        log_debug("Info length: " + std::to_string(info.Length()));

        if (!CaptureSetupParser::Parse(info, request)) {
            return env.Null();
        }

        // Commit only a completely parsed request for the next capture session.
        CaptureMetrics::GetInstance().Reset();
        SimpleCapture::SetEncoderParams(request.encoderParams);

        const std::string& captureType = request.captureType;
        const double handleDouble = request.handleDouble;
        CaptureMetrics::GetInstance().SetSourceHandle(std::to_string(static_cast<int64_t>(handleDouble)));
        AudioCaptureOptions audioOptions = std::move(request.audioOptions);

        try {
            auto interopFactory = winrt::get_activation_factory<winrt::GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
            winrt::GraphicsCaptureItem item{ nullptr };
            HWND sourceHwnd = nullptr;
            if (captureType == "window") {
                log_debug("Starting window capture");
                HWND hwnd = reinterpret_cast<HWND>(static_cast<int64_t>(handleDouble));
                sourceHwnd = hwnd;
                log_debug("Window handle: " + std::to_string(reinterpret_cast<int64_t>(hwnd)));
                winrt::check_hresult(interopFactory->CreateForWindow(
                    hwnd,
                    winrt::guid_of<winrt::GraphicsCaptureItem>(),
                    winrt::put_abi(item)));
                log_debug("Created graphics capture item.");
                DWORD processId;
                log_debug("Created DWORD processId");
                GetWindowThreadProcessId(hwnd, &processId);
                log_debug("Get window thread process id complete");
                processIds = util::GetTopmostProcessIds(util::GetProcessIdsForWindow(hwnd));
                log_debug("Resolved " + std::to_string(processIds.size()) + " topmost window process IDs for audio capture");
                audioOptions.isMonitorCapture = false;
            } else if (captureType == "monitor") {
                log_debug("Starting monitor capture");
                HMONITOR hmon = reinterpret_cast<HMONITOR>(static_cast<int64_t>(handleDouble));
                log_debug("Monitor handle: " + std::to_string(reinterpret_cast<int64_t>(hmon)));
                winrt::check_hresult(interopFactory->CreateForMonitor(
                    hmon,
                    winrt::guid_of<winrt::GraphicsCaptureItem>(),
                    winrt::put_abi(item)));
                processIds.clear();
                audioOptions.isMonitorCapture = true;
            }
            log_debug("Graphic interop item created successfully");
            auto itemSize = item.Size();
            log_debug("Capture item size: " + std::to_string(itemSize.Width) + "x" + std::to_string(itemSize.Height));
            auto d3d_device_start = std::chrono::high_resolution_clock::now();
            log_debug("Creating D3D device");
            auto d3dDevice = util::CreateD3DDevice();
            auto d3d_device_end = std::chrono::high_resolution_clock::now();
            log_debug("D3D device creation time: " + std::to_string(
                std::chrono::duration_cast<std::chrono::microseconds>(d3d_device_end - d3d_device_start).count()) + " µs");

            winrt::com_ptr<IDXGIDevice> dxgiDevice;
            auto dxgi_device_start = std::chrono::high_resolution_clock::now();
            log_debug("Querying IDXGIDevice interface");
            d3dDevice.as(dxgiDevice);
            auto dxgi_device_end = std::chrono::high_resolution_clock::now();
            log_debug("IDXGIDevice query time: " + std::to_string(
                std::chrono::duration_cast<std::chrono::microseconds>(dxgi_device_end - dxgi_device_start).count()) + " µs");

            auto direct3d_device_start = std::chrono::high_resolution_clock::now();
            winrt::Windows::Graphics::DirectX::Direct3D11::IDirect3DDevice device;
            winrt::check_hresult(CreateDirect3D11DeviceFromDXGIDevice(dxgiDevice.get(), reinterpret_cast<::IInspectable**>(winrt::put_abi(device))));
            auto direct3d_device_end = std::chrono::high_resolution_clock::now();
            log_debug("Direct3D11DeviceFromDXGIDevice creation time: " + std::to_string(
                std::chrono::duration_cast<std::chrono::microseconds>(direct3d_device_end - direct3d_device_start).count()) + " µs");

            auto start_capture_start = std::chrono::high_resolution_clock::now();
            auto pendingCapture = std::make_unique<SimpleCapture>(device);
            pendingCapture->StartCapture(
                item,
                winrt::DirectXPixelFormat::B8G8R8A8UIntNormalized,
                sourceHwnd,
                processIds,
                audioOptions);
            g_capture.swap(pendingCapture);
            auto start_capture_end = std::chrono::high_resolution_clock::now();
            log_debug("StartCapture call time: " + std::to_string(
                std::chrono::duration_cast<std::chrono::microseconds>(start_capture_end - start_capture_start).count()) + " µs");
            log_debug("StartCapture called on g_capture");
        } catch (const WgcStartupError& e) {
            log_debug("WGC startup error in StartWindowCapture setup: stage=" + e.Stage());
            ThrowWgcStartError(env, e.Stage(), e.Hresult());
            return env.Null();
        } catch (const winrt::hresult_error& e) {
            log_debug("HRESULT error in StartWindowCapture setup: " + winrt::to_string(e.message()));
            ThrowWgcStartError(env, "setup-acceptance", e.code().value);
            return env.Null();
        } catch (const std::exception& e) {
            log_debug("Standard exception in StartWindowCapture setup: " + std::string(e.what()));
            ThrowWgcStartError(env, "setup-acceptance", E_FAIL);
            return env.Null();
        } catch (...) {
            log_debug("Unknown exception in StartWindowCapture setup");
            ThrowWgcStartError(env, "setup-acceptance", E_FAIL);
            return env.Null();
        }

        auto captureSetupEnd = std::chrono::high_resolution_clock::now();
        log_debug("StartWindowCapture duration: " + std::to_string(
            std::chrono::duration_cast<std::chrono::microseconds>(captureSetupEnd - captureSetupStart).count()) + " µs");
        return env.Undefined();
    } catch (const WgcStartupError& e) {
        log_debug("WGC startup error in StartWindowCapture: stage=" + e.Stage());
        ThrowWgcStartError(env, e.Stage(), e.Hresult());
        return env.Null();
    } catch (const winrt::hresult_error& e) {
        log_debug("HRESULT error in StartWindowCapture: " + winrt::to_string(e.message()));
        ThrowWgcStartError(env, "setup-acceptance", e.code().value);
        return env.Null();
    } catch (const std::exception& e) {
        log_debug("Standard exception in StartWindowCapture: " + std::string(e.what()));
        ThrowWgcStartError(env, "setup-acceptance", E_FAIL);
        return env.Null();
    } catch (...) {
        log_debug("Unknown exception in StartWindowCapture");
        ThrowWgcStartError(env, "setup-acceptance", E_FAIL);
        return env.Null();
    }
}

uint64_t SimpleCapture::ActiveCaptureIdentity() noexcept {
    return g_capture ? g_capture->Identity() : 0;
}

Napi::Value SimpleCapture::StopCapture(const Napi::CallbackInfo& info) {
    auto& cache = *static_cast<CaptureRetirementEnvironment*>(info.Data());
    if (!cache.stopPromise.IsEmpty()) return cache.stopPromise.Value();
    auto job = std::make_shared<CaptureRetirementJob>(std::move(g_capture));
    captureRetirement = job;
    auto* waiter = new CaptureRetirementWaiter(info.Env(), job, false);
    auto promise = waiter->Promise();
    cache.stopPromise = Napi::Persistent(promise);
    waiter->Queue();
    return promise;
}

Napi::Value SimpleCapture::AwaitCaptureRetirement(const Napi::CallbackInfo& info) {
    if (!captureRetirement) return StopCapture(info);
    auto& cache = *static_cast<CaptureRetirementEnvironment*>(info.Data());
    if (!cache.rawPromise.IsEmpty()) return cache.rawPromise.Value();
    auto* waiter = new CaptureRetirementWaiter(info.Env(), captureRetirement, true);
    auto promise = waiter->Promise();
    cache.rawPromise = Napi::Persistent(promise);
    waiter->Queue();
    return promise;
}

Napi::Value SimpleCapture::IsCapturingStatic(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (g_capture && g_capture->m_wgcSession) {
        return Napi::Boolean::New(env, g_capture->m_wgcSession->IsCapturing());
    }
    return Napi::Boolean::New(env, false);
}

Napi::Value SimpleCapture::ForceKeyframeStatic(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (g_capture && g_capture->m_mediaSessionManager) {
        const KeyframeRequestOutcome outcome = g_capture->RequestNativeKeyframe();
        return Napi::Boolean::New(env, outcome == KeyframeRequestOutcome::Requested ||
            outcome == KeyframeRequestOutcome::CoveredByTopologyRebuild);
    }
    return Napi::Boolean::New(env, false);
}

// Static method for Node.js binding using copy to V8 buffer
// This function retrieves the next available encoded media packet (video NALU or audio AAC)
// from the CInMemoryByteStream and serializes it into a Napi::Buffer.
// The serialization format is as follows:
// 1. Packet Type (uint8_t):
//    - 0: VideoConfig (StreamPacketType::VideoConfig) - H.264 SPS/PPS. DEPRECATED for GetNextFragment, use GetInitializationSegment.
//    - 1: AudioConfig (StreamPacketType::AudioConfig) - AAC AudioSpecificConfig. DEPRECATED for GetNextFragment, use GetInitializationSegment.
//    - 2: VideoNalUnit (StreamPacketType::VideoNalUnit) - H.264 NALU.
//    - 3: AudioAacPacket (StreamPacketType::AudioAacPacket) - Raw AAC packet.
// 2. Timestamp (uint64_t): Presentation timestamp in 100-nanosecond units (MFTime).
// 3. Duration (uint64_t): Packet duration in 100-nanosecond units (MFTime).
// 4. Is Key Frame (uint8_t): 1 if video packet is a key frame (IDR), 0 otherwise.
// 5. Data Size (uint32_t): Size of the NALU/AAC payload in bytes.
// 6. Payload (uint8_t[]): The actual NALU or AAC data.
// Note: The preferred way to receive packets is via the 'onFragmentReady' (NotifyPacketReady) callback,
// which provides a structured JavaScript object with already converted timestamps (microseconds).
// GetNextFragment serves as a synchronous polling alternative if needed.
Napi::Value SimpleCapture::GetNextFragment(const Napi::CallbackInfo& info) {
    log_debug("SimpleCapture::GetNextFragment Called");
    Napi::Env env = info.Env();

    try {
        if (!g_capture || !g_capture->m_mediaSessionManager) { // Ensure m_mediaSessionManager is also valid
            log_debug("SimpleCapture::GetNextFragment No active capture or media session manager");
            return env.Null();
        }
        // log_debug("SimpleCapture::GetNextFragment Active capture exists, getting byte stream"); // Less verbose

        if (!g_capture->m_mediaFoundationOutput.HasStream()) {
            log_debug("SimpleCapture::GetNextFragment No byte stream available");
            return env.Null();
        }

        StreamPacket packet;
        bool gotPacket = g_capture->m_mediaFoundationOutput.GetNextPacket(packet);

        if (!gotPacket) {
            log_debug("SimpleCapture::GetNextFragment: GetNextPacket returned false (no packet or EOS).");
            return env.Null(); // No packet available or end of stream
        }

        log_debug("SimpleCapture::GetNextFragment: Got packet type " + std::to_string(static_cast<int>(packet.type)) +
                  ", size " + std::to_string(packet.Size()) +
                  ", ts " + std::to_string(packet.timestamp) +
                  ", dur " + std::to_string(packet.duration) +
                  ", key " + std::to_string(packet.isKeyFrame));

        // Serialize packet: [uint8_t type][uint64_t ts][uint64_t dur][uint8_t key_flag][uint32_t data_size][data]
        size_t headerSize = sizeof(uint8_t) + sizeof(uint64_t) + sizeof(uint64_t) + sizeof(uint8_t) + sizeof(uint32_t);
        size_t totalSize = headerSize + packet.Size();

        std::vector<uint8_t> serializedPacketData(totalSize);
        size_t offset = 0;

        uint8_t type = static_cast<uint8_t>(packet.type);
        memcpy(serializedPacketData.data() + offset, &type, sizeof(type));
        offset += sizeof(type);

        memcpy(serializedPacketData.data() + offset, &packet.timestamp, sizeof(packet.timestamp));
        offset += sizeof(packet.timestamp);

        memcpy(serializedPacketData.data() + offset, &packet.duration, sizeof(packet.duration));
        offset += sizeof(packet.duration);

        uint8_t keyFlag = packet.isKeyFrame ? 1 : 0;
        memcpy(serializedPacketData.data() + offset, &keyFlag, sizeof(keyFlag));
        offset += sizeof(keyFlag);

        uint32_t dataSize = static_cast<uint32_t>(packet.Size());
        memcpy(serializedPacketData.data() + offset, &dataSize, sizeof(dataSize));
        offset += sizeof(dataSize);

        if (!packet.Empty()) {
            memcpy(serializedPacketData.data() + offset, packet.Data(), packet.Size());
        }

        auto buffer = Napi::Buffer<uint8_t>::Copy(env, serializedPacketData.data(), serializedPacketData.size());
        log_debug("SimpleCapture::GetNextFragment Created Napi::Buffer::Copy of size: " + std::to_string(buffer.Length()));
        return buffer;

    } catch (const winrt::hresult_error& e) {
        log_debug("SimpleCapture::GetNextFragment HRESULT Exception: " + winrt::to_string(e.message()));
        Napi::Error::New(env, "Failed to get fragment (HRESULT): " + winrt::to_string(e.message())).ThrowAsJavaScriptException();
        return env.Null();
    } catch (const std::exception& e) {
        log_debug("SimpleCapture::GetNextFragment STD Exception: " + std::string(e.what()));
        Napi::Error::New(env, std::string("Failed to get fragment (std): ") + e.what()).ThrowAsJavaScriptException();
        return env.Null();
    } catch (...) {
        log_debug("SimpleCapture::GetNextFragment Unknown exception");
        Napi::Error::New(env, "Failed to get fragment: Unknown error").ThrowAsJavaScriptException();
        return env.Null();
    }
}

std::vector<uint8_t> SimpleCapture::GetInitializationSegmentData() const {
    log_debug("SimpleCapture::GetInitializationSegmentData Getting initialization segment (video/audio config)");
    if (!m_mediaSessionManager) {
        log_debug("SimpleCapture::GetInitializationSegmentData No media session manager available");
        return {};
    }

    if (!m_mediaFoundationOutput.HasStream()) {
        log_debug("SimpleCapture::GetInitializationSegmentData No byte stream available");
        return {};
    }

    std::vector<uint8_t> videoConfig;
    std::vector<uint8_t> audioConfig;

    bool hasVideo = m_mediaFoundationOutput.GetVideoConfig(videoConfig);
    bool hasAudio = m_mediaFoundationOutput.GetAudioConfig(audioConfig);

    if (!hasVideo && !hasAudio) {
        log_debug("SimpleCapture::GetInitializationSegmentData No video or audio config available yet.");
        return {};
    }

    log_debug("SimpleCapture::GetInitializationSegmentData: VideoConfig size: " + std::to_string(videoConfig.size()) + ", AudioConfig size: " + std::to_string(audioConfig.size()));

    // Serialize: [uint32_t video_len][video_data][uint32_t audio_len][audio_data]
    std::vector<uint8_t> combinedConfig;
    uint32_t videoSize = static_cast<uint32_t>(videoConfig.size());
    uint32_t audioSize = static_cast<uint32_t>(audioConfig.size());

    combinedConfig.resize(sizeof(videoSize) + videoSize + sizeof(audioSize) + audioSize);

    size_t offset = 0;
    // Copy video size
    memcpy(combinedConfig.data() + offset, &videoSize, sizeof(videoSize));
    offset += sizeof(videoSize);
    // Copy video data
    if (videoSize > 0) {
        memcpy(combinedConfig.data() + offset, videoConfig.data(), videoSize);
        offset += videoSize;
    }
    // Copy audio size
    memcpy(combinedConfig.data() + offset, &audioSize, sizeof(audioSize));
    offset += sizeof(audioSize);
    // Copy audio data
    if (audioSize > 0) {
        memcpy(combinedConfig.data() + offset, audioConfig.data(), audioSize);
    }

    log_debug("SimpleCapture::GetInitializationSegmentData Combined config size: " + std::to_string(combinedConfig.size()));
    return combinedConfig;
}

Napi::Value SimpleCapture::GetInitializationSegment(const Napi::CallbackInfo& info) {
    log_debug("SimpleCapture::GetInitializationSegment Called");
    Napi::Env env = info.Env();

    try {
        if (!g_capture) {
            log_debug("SimpleCapture::GetInitializationSegment No active capture");
            return env.Null();
        }

        auto initSegment = g_capture->GetInitializationSegmentData();
        if (initSegment.empty()) {
            log_debug("SimpleCapture::GetInitializationSegment No initialization segment available");
            return env.Null();
        }

        // Create a Node.js buffer from the initialization segment data
        auto buffer = Napi::Buffer<uint8_t>::Copy(
            env,
            initSegment.data(),
            initSegment.size()
        );
        log_debug("SimpleCapture::GetInitializationSegment Created buffer of size: " +
                 std::to_string(buffer.Length()));

        return buffer;
    }
    catch (const std::exception& e) {
        log_debug("Exception in GetInitializationSegment: " + std::string(e.what()));
        Napi::Error::New(env, "Failed to get initialization segment: " +
                             std::string(e.what())).ThrowAsJavaScriptException();
        return env.Null();
    }
    catch (...) {
        log_debug("Unknown exception in GetInitializationSegment");
        Napi::Error::New(env, "Failed to get initialization segment: Unknown error").ThrowAsJavaScriptException();
        return env.Null();
    }
}


CaptureRetirementJob::CaptureRetirementJob(std::unique_ptr<SimpleCapture> capture)
    : capture(std::move(capture)), deviceLoss(this->capture ? this->capture->DeviceLoss() : nullptr),
      deadline(std::chrono::steady_clock::now() + kCaptureRetirementDeadline) {
    identity = this->capture ? this->capture->Identity() : 0;
    log_retirement_stage("addon-entry", "enter", identity);
    if (this->capture) this->capture->FenceRetirement();
    log_retirement_stage("addon-entry", "complete", identity);
    try {
        worker = std::thread([this]() noexcept {
            HRESULT apartmentHr = E_FAIL;
            RunOwnedBoundary(boundaryFailure, "capture-retirement-thread", [&] {
            apartmentHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
            HRESULT hr = apartmentHr;
            try {
                if (SUCCEEDED(hr)) hr = this->capture ? this->capture->Retire(deadline) : S_OK;
            } catch (const winrt::hresult_error& error) {
                hr = error.code().value;
            } catch (...) {
                hr = E_FAIL;
            }
            if (SUCCEEDED(hr)) this->capture.reset();
            if (SUCCEEDED(apartmentHr)) CoUninitialize();
            {
                std::lock_guard<OwnedSettlementMutex> lock(mutex);
                if (FAILED(hr)) {
                    publicFailed = true;
                    failure = hr;
                } else {
                    settled = true;
                    if (std::chrono::steady_clock::now() > deadline) {
                        publicFailed = true;
                        if (SUCCEEDED(failure)) failure = HRESULT_FROM_WIN32(WAIT_TIMEOUT);
                    }
                }
            }
            }, [&](bool completed) noexcept {
                if (!completed) {
                    if (SUCCEEDED(apartmentHr)) CoUninitialize();
                    std::lock_guard<OwnedSettlementMutex> lock(mutex);
                    publicFailed = true;
                    failure = E_FAIL;
                }
                changed.notify_all();
            });
        });
    } catch (const std::system_error& error) {
        publicFailed = true;
        failure = HRESULT_FROM_WIN32(static_cast<DWORD>(error.code().value()));
        if (SUCCEEDED(failure)) failure = E_FAIL;
        log_retirement_stage("addon-worker", "pending", identity, 0, 0, failure);
    }
}

CaptureRetirementJob::~CaptureRetirementJob() {
    if (worker.joinable()) worker.join();
    if (!settled) std::terminate();
}

CaptureRetirementReceipt CaptureRetirementJob::Receipt() const {
    if (deviceLoss && deviceLoss->Lost()) {
        const auto outcome = deviceLoss->Outcome().value();
        log_debug_sync("capture-device-loss-retirement " + deviceLoss->Diagnostics());
        return {{mediaSession::RetirementDisposition::Failed,
            outcome.removedReason != S_OK ? outcome.removedReason : outcome.operationHr},
            !settled, identity, "NATIVE_CAPTURE_DEVICE_LOST"};
    }
    const bool failed = FAILED(failure) || publicFailed;
    return {{failed ? (failure == HRESULT_FROM_WIN32(WAIT_TIMEOUT)
        ? mediaSession::RetirementDisposition::DeadlineExceeded : mediaSession::RetirementDisposition::Failed)
        : mediaSession::RetirementDisposition::Retired, failure}, !settled, identity};
}

CaptureRetirementReceipt CaptureRetirementJob::WaitForPublic() {
    std::unique_lock<OwnedSettlementMutex> lock(mutex);
    if (!changed.wait_until(lock, deadline, [&] { return settled || FAILED(failure); })) {
        publicFailed = true;
        if (SUCCEEDED(failure)) failure = HRESULT_FROM_WIN32(WAIT_TIMEOUT);
        log_retirement_stage("native-deadline", "pending", identity, 0, 0, failure);
    }
    return Receipt();
}

CaptureRetirementReceipt CaptureRetirementJob::AwaitSettlement() {
    std::unique_lock<OwnedSettlementMutex> lock(mutex);
    changed.wait(lock, [&] { return settled; });
    return Receipt();
}

bool CaptureRetirementJob::CanReplace() {
    std::lock_guard<OwnedSettlementMutex> lock(mutex);
    return settled && !publicFailed && SUCCEEDED(failure);
}

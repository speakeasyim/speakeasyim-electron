#include <audioclientactivationparams.h>
#include <cstdlib>
#include <mferror.h>
#include <mfidl.h>
#include "debug_log.h"
#include "mediaSession/AudioEncoderPipeline.h"
#include "LoopbackCapture.h"
#include "CaptureSetupParser.h"
#include "AudioSamplesNotifier.h"
#include "CaptureLifecycleNotifier.h"
#include "CaptureMetrics.h"
#include "QpcTimeConversion.h"
#include <vector>
#include <algorithm>
#include <TlHelp32.h>
#include <unordered_map>
#include <unordered_set>
#include <map>
#include <climits>
#include <exception>
#include <chrono>

#define BITS_PER_BYTE 8

namespace {
std::vector<DWORD> NormalizeIndependentProcessRoots(const std::vector<DWORD>& processIds)
{
    std::vector<DWORD> roots = processIds;
    std::sort(roots.begin(), roots.end());
    roots.erase(std::unique(roots.begin(), roots.end()), roots.end());

    std::unordered_map<DWORD, DWORD> parents;
    wil::unique_handle snapshot(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
    if (snapshot && snapshot.get() != INVALID_HANDLE_VALUE) {
        PROCESSENTRY32 entry{};
        entry.dwSize = sizeof(entry);
        if (Process32First(snapshot.get(), &entry)) {
            do {
                parents[entry.th32ProcessID] = entry.th32ParentProcessID;
            } while (Process32Next(snapshot.get(), &entry));
        }
    }

    const std::unordered_set<DWORD> selected(roots.begin(), roots.end());
    roots.erase(std::remove_if(roots.begin(), roots.end(), [&](DWORD processId) {
        std::unordered_set<DWORD> visited;
        DWORD current = processId;
        while (parents.contains(current) && visited.insert(current).second) {
            current = parents[current];
            if (selected.contains(current)) {
                return true;
            }
            if (current == 0) {
                break;
            }
        }
        return false;
    }), roots.end());
    return roots;
}

DWORD ResolveApplicationProcessRoot()
{
    const DWORD currentProcessId = GetCurrentProcessId();
    wil::unique_handle snapshot(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
    if (!snapshot || snapshot.get() == INVALID_HANDLE_VALUE) {
        return currentProcessId;
    }
    PROCESSENTRY32 entry{};
    entry.dwSize = sizeof(entry);
    if (!Process32First(snapshot.get(), &entry)) {
        return currentProcessId;
    }
    do {
        if (entry.th32ProcessID == currentProcessId && entry.th32ParentProcessID > 0) {
            return entry.th32ParentProcessID;
        }
    } while (Process32Next(snapshot.get(), &entry));
    return currentProcessId;
}
}

class AudioLoopbackMixer {
public:
    AudioLoopbackMixer(size_t sourceCount, mediaSession::AudioEncoderPipeline* pipeline)
        : m_sourceCount(sourceCount), m_pipeline(pipeline) {}

    HRESULT Submit(size_t sourceIndex, const int16_t* samples, size_t sampleCount, int64_t timestampUs)
    {
        if (!samples || sourceIndex >= m_sourceCount || sampleCount % kChannels != 0) {
            return E_INVALIDARG;
        }
        std::vector<OutputBucket> outputs;
        uint64_t lateBuckets = 0;
        uint64_t duplicateBuckets = 0;
        uint64_t missingSources = 0;
        uint64_t clippedSamples = 0;
        {
            std::lock_guard<std::mutex> lock(m_mutex);
            size_t consumedFrames = 0;
            const size_t frameCount = sampleCount / kChannels;
            while (consumedFrames < frameCount) {
                const int64_t frameTimestampUs = timestampUs +
                    static_cast<int64_t>(consumedFrames * 1000000ULL / kSampleRate);
                const int64_t bucketIndex = frameTimestampUs / kBucketDurationUs;
                if (bucketIndex <= m_lastFlushedBucket) {
                    lateBuckets++;
                    break;
                }
                const size_t bucketFrameOffset = static_cast<size_t>(
                    (frameTimestampUs % kBucketDurationUs) * kSampleRate / 1000000);
                const size_t framesToCopy = std::min(
                    frameCount - consumedFrames,
                    kFramesPerBucket - bucketFrameOffset);
                Bucket& bucket = m_buckets.try_emplace(bucketIndex, m_sourceCount).first->second;
                if (bucket.writtenFrames[sourceIndex] > bucketFrameOffset) {
                    duplicateBuckets++;
                }
                const size_t previouslyWrittenFrames = bucket.writtenFrames[sourceIndex];
                for (size_t frame = 0; frame < framesToCopy; ++frame) {
                    if (bucketFrameOffset + frame < previouslyWrittenFrames) {
                        continue;
                    }
                    for (size_t channel = 0; channel < kChannels; ++channel) {
                        const size_t target = (bucketFrameOffset + frame) * kChannels + channel;
                        const size_t source = (consumedFrames + frame) * kChannels + channel;
                        bucket.accumulator[target] += samples[source];
                    }
                }
                bucket.writtenFrames[sourceIndex] = std::max(
                    bucket.writtenFrames[sourceIndex],
                    bucketFrameOffset + framesToCopy);
                consumedFrames += framesToCopy;
            }

            const int64_t newestBucket = m_buckets.empty() ? m_lastFlushedBucket : m_buckets.rbegin()->first;
            while (!m_buckets.empty()) {
                auto entry = m_buckets.begin();
                const bool complete = std::all_of(
                    entry->second.writtenFrames.begin(),
                    entry->second.writtenFrames.end(),
                    [](size_t frames) { return frames >= kFramesPerBucket; });
                if (!complete && newestBucket - entry->first < 2) {
                    break;
                }
                OutputBucket output;
                output.timestampUs = entry->first * kBucketDurationUs;
                output.samples.resize(kSamplesPerBucket);
                for (size_t index = 0; index < kSamplesPerBucket; ++index) {
                    const int32_t mixed = entry->second.accumulator[index];
                    const int32_t saturated = std::clamp<int32_t>(mixed, INT16_MIN, INT16_MAX);
                    if (mixed != saturated) {
                        clippedSamples++;
                    }
                    output.samples[index] = static_cast<int16_t>(saturated);
                }
                missingSources += std::count_if(
                    entry->second.writtenFrames.begin(),
                    entry->second.writtenFrames.end(),
                    [](size_t frames) { return frames < kFramesPerBucket; });
                m_lastFlushedBucket = entry->first;
                m_buckets.erase(entry);
                outputs.push_back(std::move(output));
            }
        }

        CaptureMetrics::GetInstance().RecordAudioMixerOutcome(
            lateBuckets, duplicateBuckets, missingSources, clippedSamples);
        std::lock_guard<std::mutex> deliveryLock(m_deliveryMutex);
        for (const OutputBucket& output : outputs) {
            NotifyAudioSamplesReady(
                output.samples.data(),
                output.samples.size(),
                output.timestampUs,
                kChannels,
                kSampleRate);
            RETURN_IF_FAILED(m_pipeline->ProcessSample(
                reinterpret_cast<const BYTE*>(output.samples.data()),
                static_cast<DWORD>(output.samples.size() * sizeof(int16_t)),
                output.timestampUs * 10));
        }
        return S_OK;
    }

private:
    static constexpr size_t kChannels = 2;
    static constexpr int kSampleRate = 44100;
    static constexpr int64_t kBucketDurationUs = 10000;
    static constexpr size_t kFramesPerBucket = 441;
    static constexpr size_t kSamplesPerBucket = kFramesPerBucket * kChannels;
    struct Bucket {
        explicit Bucket(size_t sourceCount)
            : accumulator(kSamplesPerBucket, 0), writtenFrames(sourceCount, 0) {}
        std::vector<int32_t> accumulator;
        std::vector<size_t> writtenFrames;
    };
    struct OutputBucket {
        int64_t timestampUs = 0;
        std::vector<int16_t> samples;
    };
    size_t m_sourceCount;
    mediaSession::AudioEncoderPipeline* m_pipeline;
    std::mutex m_mutex;
    std::mutex m_deliveryMutex;
    std::map<int64_t, Bucket> m_buckets;
    int64_t m_lastFlushedBucket = -1;
};

HRESULT CLoopbackCapture::SetDeviceStateErrorIfFailed(HRESULT hr)
{
    if (FAILED(hr))
    {
        m_DeviceState = DeviceState::Error;
    }
    return hr;
}

HRESULT CLoopbackCapture::Initialize()
{
    log_debug("Initializing CLoopbackCapture");
    std::lock_guard<std::mutex> lifecycleLock(m_lifecycleMutex);

    if (m_DeviceState != DeviceState::Uninitialized || m_mfStarted)
    {
        return E_NOT_VALID_STATE;
    }

    try {
        const HRESULT hr = InitializeLoopbackCapture();
        if (FAILED(hr))
        {
            const HRESULT cleanupHr = QuiesceAndReleaseLocked();
            if (FAILED(cleanupHr))
            {
                log_debug("Initialize cleanup failed. HRESULT: " + std::to_string(cleanupHr));
            }
        }
        return hr;
    }
    catch (const std::exception& e) {
        log_debug("Exception in Initialize: " + std::string(e.what()));
        const HRESULT cleanupHr = QuiesceAndReleaseLocked();
        if (FAILED(cleanupHr))
        {
            log_debug("Initialize exception cleanup failed. HRESULT: " + std::to_string(cleanupHr));
        }
        return E_FAIL;
    }
}

HRESULT CLoopbackCapture::InitializeLoopbackCapture()
{
    log_debug("InitializeLoopbackCapture started");
    try {
        // Create events for sample ready or user stop
        QueryPerformanceFrequency(&m_qpcFreq);
        util::ValidateQpcFrequency(m_qpcFreq.QuadPart);
        RETURN_IF_FAILED(m_SampleReadyEvent.create(wil::EventOptions::None));

        // Initialize MF
        RETURN_IF_FAILED(MFStartup(MF_VERSION, MFSTARTUP_LITE));
        m_mfStarted = true;
        // Register MMCSS work queue
        DWORD dwTaskID = 0;
        RETURN_IF_FAILED(MFLockSharedWorkQueue(L"Capture", 0, &dwTaskID, &m_dwQueueID));
        // Set the capture event work queue to use the MMCSS queue
        m_xSampleReady.SetQueueID(m_dwQueueID);

        // Create the completion event as auto-reset
        RETURN_IF_FAILED(m_hActivateCompleted.create(wil::EventOptions::None));

        m_CaptureFormat.wFormatTag = WAVE_FORMAT_PCM;
        m_CaptureFormat.nChannels = 2;
        m_CaptureFormat.nSamplesPerSec = 44100;
        m_CaptureFormat.wBitsPerSample = 16;
        m_CaptureFormat.nBlockAlign = m_CaptureFormat.nChannels * m_CaptureFormat.wBitsPerSample / 8;
        m_CaptureFormat.nAvgBytesPerSec = m_CaptureFormat.nSamplesPerSec * m_CaptureFormat.nBlockAlign;
        m_CaptureFormat.cbSize = 0;

        log_debug("InitializeLoopbackCapture completed successfully");
        return S_OK;
    }
    catch (const std::exception& e) {
        log_debug("Exception in InitializeLoopbackCapture: " + std::string(e.what()));
        return E_FAIL;
    }
}

CLoopbackCapture::~CLoopbackCapture()
{
    const HRESULT hr = QuiesceAndRelease();
    if (FAILED(hr))
    {
        log_debug("CLoopbackCapture destructor cleanup failed. HRESULT: " + std::to_string(hr));
        std::terminate();
    }
}

void CLoopbackCapture::SetAudioPipeline(mediaSession::AudioEncoderPipeline* pipeline)
{
    std::lock_guard<std::mutex> lifecycleLock(m_lifecycleMutex);
    m_audioPipeline = pipeline;
}

void CLoopbackCapture::SetMixer(std::shared_ptr<AudioLoopbackMixer> mixer, size_t sourceIndex)
{
    std::lock_guard<std::mutex> lifecycleLock(m_lifecycleMutex);
    m_mixer = std::move(mixer);
    m_sourceIndex = sourceIndex;
}

HRESULT CLoopbackCapture::QuiesceAndRelease()
{
    std::lock_guard<std::mutex> lifecycleLock(m_lifecycleMutex);
    return QuiesceAndReleaseLocked();
}

void CLoopbackCapture::FenceRetirement() noexcept
{
    RunOwnedBoundary(m_callbackFailure, "loopback-retirement-fence", [&] {
        std::lock_guard<std::mutex> lifecycleLock(m_lifecycleMutex);
        FenceRetirementLocked();
    }, OwnedBoundaryCompletion{});
}

HRESULT CLoopbackCapture::FenceRetirementLocked()
{
    const auto recordFailure = [this](HRESULT hr)
    {
        if (FAILED(hr)) m_callbackFailure.Retain(hr);
    };

    const DeviceState previousState = m_DeviceState.exchange(DeviceState::Stopping);
    {
        std::lock_guard<OwnedSettlementMutex> callbackLock(m_sampleCallbackMutex);
        m_callbacksStopping = true;
    }
    if (previousState == DeviceState::Stopping || previousState == DeviceState::Stopped)
    {
        return static_cast<HRESULT>(m_callbackFailure.Code());
    }

    for (const auto& child : m_childCaptures) {
        if (child) {
            child->FenceRetirement();
            recordFailure(static_cast<HRESULT>(child->m_callbackFailure.Code()));
        }
    }

    if (m_AudioClient &&
        (previousState == DeviceState::Capturing || previousState == DeviceState::Error))
    {
        recordFailure(m_AudioClient->Stop());
    }

    if (m_SampleReadyKey != 0)
    {
        const HRESULT cancelHr = MFCancelWorkItem(m_SampleReadyKey);
        if (FAILED(cancelHr) && cancelHr != MF_E_NOT_FOUND)
        {
            recordFailure(cancelHr);
        }
        else if (cancelHr == MF_E_NOT_FOUND)
        {
            log_debug("Sample-ready work item was already running or complete; waiting for callback quiescence.");
        }
        if (SUCCEEDED(cancelHr) || cancelHr == MF_E_NOT_FOUND) m_SampleReadyKey = 0;
    }
    return static_cast<HRESULT>(m_callbackFailure.Code());
}

HRESULT CLoopbackCapture::QuiesceAndReleaseLocked()
{
    HRESULT firstFailure = FenceRetirementLocked();
    for (const auto& child : m_childCaptures) {
        if (child) {
            const HRESULT hr = child->StopCaptureAsync();
            if (FAILED(hr) && SUCCEEDED(firstFailure)) firstFailure = hr;
        }
    }

    {
        std::unique_lock<OwnedSettlementMutex> callbackLock(m_sampleCallbackMutex);
        m_sampleCallbackCv.wait(callbackLock, [this]()
        {
            return m_activeSampleCallbacks == 0;
        });
    }

    RETURN_IF_FAILED(firstFailure);
    RETURN_IF_FAILED(static_cast<HRESULT>(m_callbackFailure.Code()));

    if (m_dwQueueID != 0)
    {
        RETURN_IF_FAILED(MFUnlockWorkQueue(m_dwQueueID));
        m_dwQueueID = 0;
    }

    if (m_mfStarted && m_dwQueueID == 0)
    {
        RETURN_IF_FAILED(MFShutdown());
        m_mfStarted = false;
    }

    m_childCaptures.clear();
    m_audioPipeline = nullptr;
    m_mixer.reset();
    m_SampleReadyAsyncResult.reset();
    m_AudioCaptureClient.reset();
    m_AudioClient.reset();
    m_SampleReadyEvent.reset();
    m_hActivateCompleted.reset();
    m_silenceBuffer.clear();
    m_globalBaseTimeQPC = 0;
    m_DeviceState = DeviceState::Stopped;
    return S_OK;
}

HRESULT CLoopbackCapture::ActivateAudioInterface(DWORD processId, bool captureSelectedTree)
{
    log_debug("ActivateAudioInterface started for processId: " + std::to_string(processId));
    return SetDeviceStateErrorIfFailed([&]() -> HRESULT
    {
        try {
            AUDIOCLIENT_ACTIVATION_PARAMS audioclientActivationParams = {};
            audioclientActivationParams.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
            audioclientActivationParams.ProcessLoopbackParams.ProcessLoopbackMode = captureSelectedTree ?
                PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE : PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE;
            audioclientActivationParams.ProcessLoopbackParams.TargetProcessId = processId;

            PROPVARIANT activateParams = {};
            activateParams.vt = VT_BLOB;
            activateParams.blob.cbSize = sizeof(audioclientActivationParams);
            activateParams.blob.pBlobData = reinterpret_cast<BYTE*>(&audioclientActivationParams);

            wil::com_ptr_nothrow<IActivateAudioInterfaceAsyncOperation> asyncOp;
            RETURN_IF_FAILED(ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, __uuidof(IAudioClient), &activateParams, this, &asyncOp));

            // Wait for activation completion
            m_hActivateCompleted.wait();

            log_debug("ActivateAudioInterface completed successfully");
            return m_activateResult;
        }
        catch (const std::exception& e) {
            log_debug("Exception in ActivateAudioInterface: " + std::string(e.what()));
            return E_FAIL;
        }
    }());
}

HRESULT CLoopbackCapture::StartProcessCapture(
    DWORD processId,
    bool captureSelectedTree,
    LONGLONG globalBaseTimeQPC)
{
    std::lock_guard<std::mutex> lifecycleLock(m_lifecycleMutex);
    if (!m_mfStarted || !m_audioPipeline) {
        return E_NOT_VALID_STATE;
    }
    m_globalBaseTimeQPC = globalBaseTimeQPC;
    return ActivateAudioInterface(processId, captureSelectedTree);
}

HRESULT CLoopbackCapture::ActivateCompleted(IActivateAudioInterfaceAsyncOperation* operation)
{
    HRESULT result = E_FAIL;
    RunOwnedBoundary(m_callbackFailure, "audio-interface-activation", [&] {
        result = [&]() -> HRESULT {
    log_debug("ActivateCompleted started");
    m_activateResult = SetDeviceStateErrorIfFailed([&]()->HRESULT
    {
        try {
            // Check for a successful activation result
            HRESULT hrActivateResult = E_UNEXPECTED;
            wil::com_ptr_nothrow<IUnknown> punkAudioInterface;
            RETURN_IF_FAILED(operation->GetActivateResult(&hrActivateResult, &punkAudioInterface));
            RETURN_IF_FAILED(hrActivateResult);

            // Get the pointer for the Audio Client
            RETURN_IF_FAILED(punkAudioInterface.copy_to(&m_AudioClient));

            RETURN_IF_FAILED(InitializeAudioClient());

            log_debug("ActivateCompleted finished successfully");
            return S_OK;
        }
        catch (const std::exception& e) {
            log_debug("Exception in ActivateCompleted: " + std::string(e.what()));
            return E_FAIL;
        }
    }());

    // Signal completion
    return S_OK;

        }();
    }, [&](bool completed) noexcept { if (!completed) m_activateResult = E_FAIL; m_hActivateCompleted.SetEvent(); });
    return result;
}

HRESULT CLoopbackCapture::InitializeAudioClient()
{
    try {
        // Configure audio format
        m_CaptureFormat.wFormatTag = WAVE_FORMAT_PCM;
        m_CaptureFormat.nChannels = 2;
        m_CaptureFormat.nSamplesPerSec = 44100;
        m_CaptureFormat.wBitsPerSample = 16;
        m_CaptureFormat.nBlockAlign = m_CaptureFormat.nChannels * m_CaptureFormat.wBitsPerSample / BITS_PER_BYTE;
        m_CaptureFormat.nAvgBytesPerSec = m_CaptureFormat.nSamplesPerSec * m_CaptureFormat.nBlockAlign;
        m_CaptureFormat.cbSize = 0;

        // Initialize the AudioClient in Shared Mode with the user specified buffer
        RETURN_IF_FAILED(m_AudioClient->Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_LOOPBACK |
            AUDCLNT_STREAMFLAGS_EVENTCALLBACK |
            AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM |
            AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
            200000,
            0,
            &m_CaptureFormat,
            nullptr));

        // Get the maximum size of the AudioClient Buffer
        RETURN_IF_FAILED(m_AudioClient->GetBufferSize(&m_BufferFrames));

        // Get the capture client
        RETURN_IF_FAILED(m_AudioClient->GetService(IID_PPV_ARGS(&m_AudioCaptureClient)));

        // Create Async callback for sample events
        RETURN_IF_FAILED(MFCreateAsyncResult(nullptr, &m_xSampleReady, nullptr, &m_SampleReadyAsyncResult));

        // Set the event handle for audio buffer ready notification
        RETURN_IF_FAILED(m_AudioClient->SetEventHandle(m_SampleReadyEvent.get()));

        // Everything is ready
        m_DeviceState = DeviceState::Initialized;

        // Start capture immediately
        RETURN_IF_FAILED(OnStartCapture(nullptr));

        return S_OK;
    }
    catch (const std::exception& e) {
        log_debug("Exception in InitializeAudioClient: " + std::string(e.what()));
        return E_FAIL;
    }
}

HRESULT CLoopbackCapture::StartCaptureAsync(const AudioCaptureOptions& audioOptions,
                                            const std::vector<DWORD>& fallbackProcessIds,
                                            bool isMonitorCapture,
                                            LONGLONG globalBaseTimeQPC)
{
    log_debug("StartCaptureAsync called");
    std::lock_guard<std::mutex> lifecycleLock(m_lifecycleMutex);

    try {
        if (!m_mfStarted || m_DeviceState == DeviceState::Stopped) {
            log_debug("Loopback capture session is not initialized or has already stopped");
            const HRESULT cleanupHr = QuiesceAndReleaseLocked();
            if (FAILED(cleanupHr)) {
                log_debug("Invalid StartCaptureAsync state cleanup failed. HRESULT: " + std::to_string(cleanupHr));
            }
            return E_NOT_VALID_STATE;
        }

        if (!m_audioPipeline) {
            log_debug("No AudioEncoderPipeline available");
            const HRESULT cleanupHr = QuiesceAndReleaseLocked();
            if (FAILED(cleanupHr)) {
                log_debug("Missing-manager StartCaptureAsync cleanup failed. HRESULT: " + std::to_string(cleanupHr));
            }
            return E_POINTER;
        }

        std::vector<DWORD> processIds;
        bool captureSelectedTree = true;

        switch (audioOptions.mode) {
            case AudioCaptureMode::System:
                processIds = { ResolveApplicationProcessRoot() };
                captureSelectedTree = false;
                log_debug("Audio capture mode resolved to all-other-process loopback.");
                break;
            case AudioCaptureMode::Process:
                processIds = !audioOptions.processIds.empty() ? audioOptions.processIds : fallbackProcessIds;
                if (processIds.empty()) {
                    log_debug("Process audio mode requested without process IDs.");
                } else {
                    log_debug("Audio capture mode resolved to process loopback.");
                }
                break;
            case AudioCaptureMode::Auto:
                if (isMonitorCapture) {
                    processIds = { ResolveApplicationProcessRoot() };
                    captureSelectedTree = false;
                    log_debug("Audio capture mode auto-resolved to all-other-process loopback for monitor capture.");
                } else {
                    processIds = fallbackProcessIds;
                    if (processIds.empty()) {
                        log_debug("Audio auto mode for window capture could not resolve target process IDs; refusing to fall back to system loopback.");
                    } else {
                        log_debug("Audio capture mode auto-resolved to process loopback for window capture.");
                    }
                }
                break;
            case AudioCaptureMode::None:
                log_debug("StartCaptureAsync rejected for audio mode none.");
                {
                    const HRESULT cleanupHr = QuiesceAndReleaseLocked();
                    if (FAILED(cleanupHr)) {
                        log_debug("Disabled-mode StartCaptureAsync cleanup failed. HRESULT: " + std::to_string(cleanupHr));
                    }
                    return E_INVALIDARG;
                }
        }

        m_globalBaseTimeQPC = globalBaseTimeQPC;
        processIds = NormalizeIndependentProcessRoots(processIds);
        if (processIds.empty()) {
            const HRESULT cleanupHr = QuiesceAndReleaseLocked();
            if (FAILED(cleanupHr)) {
                log_debug("Empty-root StartCaptureAsync rollback failed. HRESULT: " + std::to_string(cleanupHr));
            }
            return E_INVALIDARG;
        }
        CaptureMetrics::GetInstance().SetAudioCaptureSelection(
            captureSelectedTree ? "process" : "system",
            std::vector<uint32_t>(processIds.begin(), processIds.end()),
            !captureSelectedTree);

        HRESULT startHr = S_OK;
        m_mixer = std::make_shared<AudioLoopbackMixer>(processIds.size(), m_audioPipeline);
        for (size_t sourceIndex = 0; sourceIndex < processIds.size(); ++sourceIndex) {
            const DWORD processId = processIds[sourceIndex];
            auto child = Microsoft::WRL::Make<CLoopbackCapture>();
            if (!child) {
                startHr = E_OUTOFMEMORY;
                break;
            }
            startHr = child->Initialize();
            if (FAILED(startHr)) {
                break;
            }
            child->SetAudioPipeline(m_audioPipeline);
            child->SetMixer(m_mixer, sourceIndex);
            startHr = child->StartProcessCapture(processId, captureSelectedTree, globalBaseTimeQPC);
            if (FAILED(startHr)) {
                child->StopCaptureAsync();
                break;
            }
            m_childCaptures.push_back(std::move(child));
        }

        if (FAILED(startHr)) {
            const HRESULT cleanupHr = QuiesceAndReleaseLocked();
            if (FAILED(cleanupHr)) {
                log_debug("StartCaptureAsync rollback failed. HRESULT: " + std::to_string(cleanupHr));
            }
            return startHr;
        }

        log_debug("StartCaptureAsync completed successfully");
        return S_OK;
    }
    catch (const std::exception& e) {
        log_debug("Exception in StartCaptureAsync: " + std::string(e.what()));
        const HRESULT cleanupHr = QuiesceAndReleaseLocked();
        if (FAILED(cleanupHr)) {
            log_debug("StartCaptureAsync exception rollback failed. HRESULT: " + std::to_string(cleanupHr));
        }
        return E_FAIL;
    }
}

HRESULT CLoopbackCapture::OnStartCapture(IMFAsyncResult* pResult)
{
    HRESULT result = E_FAIL;
    RunOwnedBoundary(m_callbackFailure, "loopback-start-callback", [&] {
        result = [&]() -> HRESULT {
    log_debug("OnStartCapture called");
    return SetDeviceStateErrorIfFailed([&]()->HRESULT
    {
        try {
            // Start the capture
            RETURN_IF_FAILED(m_AudioClient->Start());

            m_nextPacketTimestampUs = -1;
            m_DeviceState = DeviceState::Capturing;
            RETURN_IF_FAILED(MFPutWaitingWorkItem(m_SampleReadyEvent.get(), 0, m_SampleReadyAsyncResult.get(), &m_SampleReadyKey));

            log_debug("OnStartCapture completed successfully");
            return S_OK;
        }
        catch (const std::exception& e) {
            log_debug("Exception in OnStartCapture: " + std::string(e.what()));
            return E_FAIL;
        }
    }());

        }();
    }, OwnedBoundaryCompletion{});
    return result;
}



HRESULT CLoopbackCapture::StopCaptureAsync()
{
    log_debug("StopCaptureAsync called. Current device state: " + std::to_string(static_cast<int>(m_DeviceState.load())));
    const HRESULT hr = QuiesceAndRelease();
    if (SUCCEEDED(hr))
    {
        log_debug("StopCaptureAsync completed successfully");
    }
    return hr;
}


HRESULT CLoopbackCapture::OnSampleReady(IMFAsyncResult* pResult)
{
    bool admitted = false;
    bool notifyFailure = false;
    HRESULT hr = E_FAIL;
    RunOwnedBoundary(m_callbackFailure, "loopback-sample-callback", [&] {
    CaptureMetrics::GetInstance().RecordAudioCaptureCallback();
    {
        std::lock_guard<OwnedSettlementMutex> callbackLock(m_sampleCallbackMutex);
        if (m_callbacksStopping)
        {
            hr = S_OK;
            return;
        }
        ++m_activeSampleCallbacks;
        admitted = true;
    }

    LOG_HOTPATH("OnSampleReady called");
    hr = OnAudioSampleRequested();

    {
        std::lock_guard<OwnedSettlementMutex> callbackLock(m_sampleCallbackMutex);
        if (SUCCEEDED(hr) && !m_callbacksStopping && m_DeviceState == DeviceState::Capturing) {
            hr = MFPutWaitingWorkItem(m_SampleReadyEvent.get(), 0, m_SampleReadyAsyncResult.get(), &m_SampleReadyKey);
        }
        if (FAILED(hr)) {
            notifyFailure = m_callbackFailure.Retain(hr);
            m_callbacksStopping = true;
            DeviceState expected = DeviceState::Capturing;
            m_DeviceState.compare_exchange_strong(expected, DeviceState::Error);
        }
    }

    if (notifyFailure) {
        WriteOwnedBoundaryFailure("loopback-sample-failed", m_callbackFailure.Code());
        if (IsCaptureLifecycleNotifierInitialized()) {
            const auto nowMs = static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::system_clock::now().time_since_epoch()).count());
            NotifyCaptureLifecycleEvent(CaptureLifecycleEvent{"error", "loopback-sample-failed", 0, 0, nowMs});
        }
    }
    if (SUCCEEDED(hr)) LOG_HOTPATH("OnSampleReady completed successfully");
    }, [&](bool completed) noexcept {
        std::lock_guard<OwnedSettlementMutex> callbackLock(m_sampleCallbackMutex);
        if (!completed) { m_callbacksStopping = true; hr = E_FAIL; }
        if (admitted) --m_activeSampleCallbacks;
        m_sampleCallbackCv.notify_all();
    });
    return hr;
}

HRESULT CLoopbackCapture::OnAudioSampleRequested()
{
    if (m_DeviceState != DeviceState::Capturing)
    {
        return S_OK;
    }
    try {
        if (!m_audioPipeline) {
            log_debug("No AudioEncoderPipeline available");
            return E_POINTER;
        }

        LOG_HOTPATH("OnAudioSampleRequested: Capturing at " +
            std::to_string(m_CaptureFormat.nSamplesPerSec) + " Hz, " +
            std::to_string(m_CaptureFormat.nChannels) + " ch, " +
            std::to_string(m_CaptureFormat.wBitsPerSample) + " bits");


        UINT32 framesAvailable = 0;
        BYTE* data = nullptr;
        DWORD flags = 0;
        UINT64 position = 0;

        RETURN_IF_FAILED(m_AudioCaptureClient->GetNextPacketSize(&framesAvailable));

        while (framesAvailable > 0) {
            LARGE_INTEGER qpc;
            QueryPerformanceCounter(&qpc);
            RETURN_IF_FAILED(m_AudioCaptureClient->GetBuffer(&data, &framesAvailable, &flags, &position, nullptr));
            const int64_t packetDurationUs = static_cast<int64_t>(framesAvailable) * 1000000LL /
                static_cast<int64_t>(m_CaptureFormat.nSamplesPerSec);
            const int64_t readTimeUs = util::QpcDeltaToHns(qpc.QuadPart - m_globalBaseTimeQPC, m_qpcFreq.QuadPart) / 10;
            const int64_t estimatedStartUs = readTimeUs - packetDurationUs;
            const bool discontinuity = (flags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY) != 0;
            if (m_nextPacketTimestampUs < 0 || discontinuity ||
                std::llabs(estimatedStartUs - m_nextPacketTimestampUs) > kPacketClockResyncUs) {
                m_nextPacketTimestampUs = estimatedStartUs;
            }
            const LONGLONG timestamp = static_cast<LONGLONG>(m_nextPacketTimestampUs) * 10;
            m_nextPacketTimestampUs += packetDurationUs;

            UINT32 bytesToCapture = framesAvailable * m_CaptureFormat.nBlockAlign;

            // Only log timestamps occasionally to reduce noise
            static int sampleCounter = 0;
            if (sampleCounter++ % 100 == 0) {
                LOG_HOTPATH("Audio timestamp: " + std::to_string(timestamp) +
                          " (QPC: " + std::to_string(qpc.QuadPart) +
                          ", Base: " + std::to_string(m_globalBaseTimeQPC) + ")");
            }

            LOG_HOTPATH("Processing audio sample: " + std::to_string(bytesToCapture) +
                     " bytes, timestamp: " + std::to_string(timestamp));
            LOG_HOTPATH("Loopback format: " + std::to_string(m_CaptureFormat.nSamplesPerSec) +
          " Hz, " + std::to_string(m_CaptureFormat.nChannels) + " channels");


            // Always forward audio to the encoder so that timestamps remain monotonic and the
            // encoder receives a continuous stream. When the buffer is marked as silent we
            // synthesise a zero-filled buffer of the appropriate size instead of simply
            // skipping the sample.  Skipping silent samples can confuse the AAC encoder
            // because it sees large gaps between successive sample times and will keep
            // returning MF_E_TRANSFORM_NEED_MORE_INPUT.  Feeding explicit silence keeps the
            // cadence stable.

            const bool isSilent = (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0;

            // Calculate timestamp in microseconds for native mediasoup sender
            // MFTime is in 100-nanosecond units, divide by 10 to get microseconds
            int64_t timestampUs = static_cast<int64_t>(timestamp / 10);

            // Number of int16_t samples (bytesToCapture / sizeof(int16_t))
            size_t sampleCount = bytesToCapture / sizeof(int16_t);

            if (isSilent) {
                if (m_silenceBuffer.size() < bytesToCapture) {
                    m_silenceBuffer.resize(bytesToCapture);
                    std::fill(m_silenceBuffer.begin(), m_silenceBuffer.end(), 0);
                }

                CaptureMetrics::GetInstance().RecordAudioCaptureBuffer(
                    reinterpret_cast<const int16_t*>(m_silenceBuffer.data()),
                    sampleCount,
                    true,
                    timestampUs);

                if (!m_mixer) {
                    return E_POINTER;
                }
                RETURN_IF_FAILED(m_mixer->Submit(
                    m_sourceIndex,
                    reinterpret_cast<const int16_t*>(m_silenceBuffer.data()),
                    sampleCount,
                    timestampUs));
            }
            else {
                CaptureMetrics::GetInstance().RecordAudioCaptureBuffer(
                    reinterpret_cast<const int16_t*>(data),
                    sampleCount,
                    false,
                    timestampUs);

                if (!m_mixer) {
                    return E_POINTER;
                }
                RETURN_IF_FAILED(m_mixer->Submit(
                    m_sourceIndex,
                    reinterpret_cast<const int16_t*>(data),
                    sampleCount,
                    timestampUs));
            }

            RETURN_IF_FAILED(m_AudioCaptureClient->ReleaseBuffer(framesAvailable));

            RETURN_IF_FAILED(m_AudioCaptureClient->GetNextPacketSize(&framesAvailable));
        }

        return S_OK;
    }
    catch (const std::exception& e) {
        log_debug("Exception in OnAudioSampleRequested: " + std::string(e.what()));
        return E_FAIL;
    }
}

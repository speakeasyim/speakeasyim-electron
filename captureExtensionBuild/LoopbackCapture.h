#pragma once

#include <AudioClient.h>
#include <mmdeviceapi.h>
#include <initguid.h>
#include <guiddef.h>
#include <mfapi.h>

#include <wrl/implements.h>
#include "wil/com.h"
#include "wil/result.h"

#include "Common.h"
#include <atomic>
#include <condition_variable>
#include <mutex>
#include <memory>
#include <vector>

namespace mediaSession {
class AudioEncoderPipeline;
}
struct AudioCaptureOptions;
class AudioLoopbackMixer;

using namespace Microsoft::WRL;

class CLoopbackCapture :
    public RuntimeClass< RuntimeClassFlags< ClassicCom >, FtmBase, IActivateAudioInterfaceCompletionHandler >
{
public:
    HRESULT Initialize();
    CLoopbackCapture() = default;
    ~CLoopbackCapture();

    HRESULT StartCaptureAsync(const AudioCaptureOptions& audioOptions,
                              const std::vector<DWORD>& fallbackProcessIds,
                              bool isMonitorCapture,
                              LONGLONG globalBaseTimeQPC);
    HRESULT StopCaptureAsync();
    void FenceRetirement() noexcept;

    METHODASYNCCALLBACK(CLoopbackCapture, StartCapture, OnStartCapture);
    METHODASYNCCALLBACK(CLoopbackCapture, SampleReady, OnSampleReady);

    // IActivateAudioInterfaceCompletionHandler
    STDMETHOD(ActivateCompleted)(IActivateAudioInterfaceAsyncOperation* operation);
    const WAVEFORMATEX& GetWaveFormat() const { return m_CaptureFormat; }
    void SetAudioPipeline(mediaSession::AudioEncoderPipeline* pipeline);
    void SetMixer(std::shared_ptr<AudioLoopbackMixer> mixer, size_t sourceIndex);


private:
    // NB: All states >= Initialized will allow some methods
        // to be called successfully on the Audio Client
    enum class DeviceState
    {
        Uninitialized,
        Error,
        Initialized,
        Starting,
        Capturing,
        Stopping,
        Stopped,
    };

    HRESULT OnStartCapture(IMFAsyncResult* pResult);
    HRESULT OnSampleReady(IMFAsyncResult* pResult);

    HRESULT InitializeLoopbackCapture();
    HRESULT OnAudioSampleRequested();

    HRESULT ActivateAudioInterface(DWORD processId, bool captureSelectedTree);
    HRESULT StartProcessCapture(DWORD processId, bool captureSelectedTree, LONGLONG globalBaseTimeQPC);
    HRESULT InitializeAudioClient();
    HRESULT QuiesceAndRelease();
    HRESULT FenceRetirementLocked();
    HRESULT QuiesceAndReleaseLocked();

    HRESULT SetDeviceStateErrorIfFailed(HRESULT hr);

    wil::com_ptr_nothrow<IAudioClient> m_AudioClient;
    WAVEFORMATEX m_CaptureFormat{};
    UINT32 m_BufferFrames = 0;
    wil::com_ptr_nothrow<IAudioCaptureClient> m_AudioCaptureClient;
    wil::com_ptr_nothrow<IMFAsyncResult> m_SampleReadyAsyncResult;

    wil::unique_event_nothrow m_SampleReadyEvent;
    MFWORKITEM_KEY m_SampleReadyKey = 0;
    DWORD m_dwQueueID = 0;

    // Used to communicate between the main thread and ActivateCompleted.
    HRESULT m_activateResult = E_UNEXPECTED;

    std::atomic<DeviceState> m_DeviceState{ DeviceState::Uninitialized };
    wil::unique_event_nothrow m_hActivateCompleted;
    std::vector<BYTE> m_silenceBuffer; // zero-filled scratch reused for silent WASAPI buffers
    mediaSession::AudioEncoderPipeline* m_audioPipeline = nullptr;
    LARGE_INTEGER m_qpcFreq;
    LONGLONG m_globalBaseTimeQPC = 0;
    bool m_mfStarted = false;
    std::vector<Microsoft::WRL::ComPtr<CLoopbackCapture>> m_childCaptures;
    std::shared_ptr<AudioLoopbackMixer> m_mixer;
    size_t m_sourceIndex = 0;
    int64_t m_nextPacketTimestampUs = -1;
    static constexpr int64_t kPacketClockResyncUs = 250000;

    std::mutex m_lifecycleMutex;
    OwnedSettlementMutex m_sampleCallbackMutex;
    std::condition_variable_any m_sampleCallbackCv;
    RetainedOwnerFailure m_callbackFailure;
    size_t m_activeSampleCallbacks = 0;
    bool m_callbacksStopping = false;

};

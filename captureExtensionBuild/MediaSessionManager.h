#pragma once
#include "../native/shared_abi/OwnedBoundary.h"
#include <mfidl.h>
#include <mfapi.h>
#include <mfreadwrite.h>
#include <winrt/base.h>
#include "debug_log.h"
#include <d3d11.h>
#include <codecapi.h>  // For ICodecAPI and encoder settings
#include <wmcodecdsp.h>  // For CODECAPI constants
#include <algorithm>
#include <array>
#include <chrono>
#include <atomic>
#include <memory>
#include <vector>
#include <queue>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <thread>

#include "mediaSession/VideoEncoderTypeConfig.h"
#include "mediaSession/EncoderRuntime.h"
#include "D3DImmediateContextGate.h"

#pragma comment(lib, "mfplat")
#pragma comment(lib, "mf")
#pragma comment(lib, "mfreadwrite")
#pragma comment(lib, "mfuuid")
#pragma comment(lib, "shlwapi")

// Structure to hold all video encoder configuration parameters
// All parameters are optional - if not set, defaults will be used
struct VideoEncoderParams {
    struct TopologyBranchConfig {
        uint32_t width = 0;
        uint32_t height = 0;
        uint32_t fps = 0;
        uint32_t bitrate = 0;
        uint32_t temporalLayerCount = 1;
    };

    // Requested output size for real capture. When unset, encode at source size.
    std::optional<uint32_t> width;
    std::optional<uint32_t> height;
    std::optional<std::string> pipelineMode;  // "direct" or "topology"
    std::vector<TopologyBranchConfig> topologyBranches;

    // Frame rate
    std::optional<uint32_t> fps;              // Target frames per second (default: 120)

    // Bitrate settings
    std::optional<uint32_t> bitrate;          // Average video bitrate in bits per second (default: 50000000)
    std::optional<uint32_t> minBitrate;       // Minimum video bitrate (default: 10000000)
    std::optional<uint32_t> maxBitrate;       // Maximum video bitrate (default: 100000000)
    std::optional<uint32_t> rateControlMode;  // CODECAPI_AVEncCommonRateControlMode / eAVEncCommonRateControlMode

    // Encoding quality settings
    std::optional<uint32_t> gopSize;          // Group of Pictures size (default: 120)
    std::optional<uint32_t> bFrames;
    std::optional<bool> useDefaultMaxNumRefFrame; // Use the encoder default for CODECAPI_AVEncVideoMaxNumRefFrame
    std::optional<uint32_t> maxNumRefFrame; // Explicit value for CODECAPI_AVEncVideoMaxNumRefFrame

    // H.264 specific settings
    std::optional<bool> enableCABAC;          // Enable CABAC entropy coding (default: true)
    std::optional<bool> lowLatencyMode;       // Enable low latency mode (default: true)
    std::optional<uint32_t> temporalLayerCount; // CODECAPI_AVEncVideoTemporalLayerCount

    // Default constructor - all parameters unset
    VideoEncoderParams() = default;

    // Helper method to check if any parameters are set
    bool hasCustomSettings() const {
        return width.has_value() || height.has_value() || pipelineMode.has_value() ||
               !topologyBranches.empty() || fps.has_value() || bitrate.has_value() ||
               minBitrate.has_value() || maxBitrate.has_value() || rateControlMode.has_value() ||
               gopSize.has_value() || bFrames.has_value() || useDefaultMaxNumRefFrame.has_value() ||
               maxNumRefFrame.has_value() || enableCABAC.has_value() || lowLatencyMode.has_value() ||
               temporalLayerCount.has_value();
    }
};

namespace mediaSession {
class EncoderRuntimePump;
class MediaFoundationOutput;
class TopologyBranchGpu;
}


enum class KeyframeRequestOutcome {
    Requested,
    CoveredByTopologyRebuild,
    Retiring,
    InputFenced
};

class MediaSessionManager : public IMFAsyncCallback {
public:
    MediaSessionManager(mediaSession::MediaFoundationOutput& output, uint64_t captureIdentity,
        std::shared_ptr<CaptureDeviceLoss> deviceLoss);
    ~MediaSessionManager();

    HRESULT Initialize();
    HRESULT CreateSession();
    HRESULT Shutdown(mediaSession::RetirementDeadline deadline =
        std::chrono::steady_clock::now() + std::chrono::milliseconds(4000));
    void FenceInput() noexcept;
    mediaSession::RetirementResult RetireEncoderRuntime(mediaSession::EncoderRuntime& runtime,
        mediaSession::RetirementDeadline deadline) noexcept;

    // Set custom encoder parameters (call before CreateTopology)
    void SetEncoderParams(const VideoEncoderParams& params);

    HRESULT CreateTopology(
        ID3D11Device* device,
        std::shared_ptr<D3DImmediateContextGate> contextGate,
        UINT width,
        UINT height);
    HRESULT StartSession();
    HRESULT PauseSession();
    HRESULT StopSession();
    
    // Method to handle new frames
    //HRESULT ProcessFrame(
    //    uint8_t* nv12Data, 
    //    UINT width, 
    //    UINT height, 
    //    LONGLONG timestamp, 
    //    LONGLONG duration);
    
    // Getter for the media session
    IMFMediaSession* GetSession() const { return m_pSession.get(); }
    // IMFAsyncCallback methods
    STDMETHODIMP GetParameters(DWORD* pdwFlags, DWORD* pdwQueue) override {
        return RunOwnedBoundary(m_sessionCallbacks->failure, "mf-session-parameters", [&]() -> HRESULT {
            return E_NOTIMPL;
        }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
    }
    STDMETHODIMP Invoke(IMFAsyncResult* pAsyncResult) noexcept override;

    // Reference counting
    STDMETHODIMP_(ULONG) AddRef() override;
    STDMETHODIMP_(ULONG) Release() override;
    STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override;
    // Process video frames directly from a DXGI surface
    HRESULT ProcessFrameDXGI(
        ID3D11Texture2D* pSurface,
        LONGLONG timestamp,
        LONGLONG duration,
        ID3D11Texture2D* pCaptureSurface = nullptr);
    KeyframeRequestOutcome RequestKeyframe();
    // True while any pipeline still has an unconsumed keyframe request. The
    // flags are only consumed inside ProcessFrameDXGI, so with no input frames
    // a pending request is exactly the "watcher waiting on a static share"
    // signal the capture-side first-frame guarantee keys on.
    bool HasPendingKeyframeRequest();
    bool ConsumePrimaryOutputStall();

private:
    friend class mediaSession::EncoderRuntimePump;
    enum class PipelineMode {
        Direct,
        Topology
    };


    void OnSessionEvent(IMFMediaEvent* pEvent);
    std::atomic<ULONG> m_nRefCount{1};
    mediaSession::MediaFoundationOutput& m_output;

    // Encoder parameters (set via SetEncoderParams or use defaults)
    VideoEncoderParams m_encoderParams;

    // D3D resources
    winrt::com_ptr<ID3D11Device> m_d3dDevice;
    std::shared_ptr<D3DImmediateContextGate> m_contextGate;
    winrt::com_ptr<ID3D11Texture2D> m_stagingTexture;
    // Reused staging texture for the system-memory fallback sample path.
    winrt::com_ptr<ID3D11Texture2D> m_fallbackStagingTexture;
    
    winrt::com_ptr<IMFMediaSession> m_pSession;
    winrt::com_ptr<IMFTopology> m_pTopology;
    winrt::com_ptr<IMFMediaType> m_pVideoFormat;
    winrt::com_ptr<IMFTransform> m_pVideoEncoderMFT;
    UINT m_dxgiDeviceManagerResetToken;
    bool m_bInitialized;
    
    // Video format parameters
    UINT m_width;
    UINT m_height;
    LONGLONG m_rtStart;

    // Default video encoding settings (can be overridden via SetEncoderParams)
    static constexpr UINT32 DEFAULT_VIDEO_FPS = 120;
    static constexpr UINT32 DEFAULT_VIDEO_BITRATE = 50000000;     // 50 Mbps
    static constexpr UINT32 DEFAULT_MIN_VIDEO_BITRATE = 10000000; // 10 Mbps
    static constexpr UINT32 DEFAULT_MAX_VIDEO_BITRATE = 100000000; // 100 Mbps
    static constexpr UINT32 DEFAULT_GOP_SIZE = 120;               // Keep 2-second GOP @60 fps
    static constexpr UINT32 DEFAULT_B_FRAMES = 0;                 // Disable B-frames for low latency high FPS
    static constexpr UINT32 DEFAULT_QUALITY_PRESET = 0;           // 0 = fastest baseline
    static constexpr UINT32 NVIDIA_DEFAULT_QUALITY_PRESET = 100;
    static constexpr float DEFAULT_PEAK_BITRATE_RATIO = 2.0f;     // Peak bitrate as 2x average
    static constexpr UINT32 DEFAULT_RATE_CONTROL_MODE = eAVEncCommonRateControlMode_CBR;
    static constexpr uint64_t kPrimaryStallProcessedFrames = 60;
    static constexpr int64_t kPrimaryStallMs = 750;
    static constexpr int64_t kPrimaryFirstOutputTimeoutMs = 2000;

    // Actual values to use (set from encoder params or defaults)
    UINT32 m_videoFps;
    UINT32 m_mediaTypeFps;
    UINT32 m_configuredVideoBitrate;
    UINT32 m_videoBitrate;
    UINT32 m_minVideoBitrate;
    UINT32 m_maxVideoBitrate;
    UINT32 m_rateControlMode;
    UINT32 m_gopSize;
    UINT32 m_bFrames;
    UINT32 m_qualityPreset;
    float m_peakBitrateRatio;
    UINT32 m_h264Profile;
    bool m_enableCABAC;
    bool m_lowLatencyMode;

    std::mutex m_topologyMutationMutex;
    std::atomic<bool> m_bStopping{false};
    std::shared_ptr<CaptureDeviceLoss> m_deviceLoss;
    uint64_t m_captureIdentity;
    mediaSession::H264EncoderTypeConfig MakeH264EncoderTypeConfig(
        UINT width,
        UINT height,
        UINT32 fps,
        UINT32 bitrate,
        UINT32 maxBitrate,
        UINT32 qualityPreset) const;
    HRESULT ProcessFrameDXGIDirect(ID3D11Texture2D* pSurface, LONGLONG timestamp, LONGLONG duration);
    HRESULT ProcessFrameDXGITopology(
        ID3D11Texture2D* pSurface,
        ID3D11Texture2D* pCaptureSurface,
        LONGLONG timestamp,
        LONGLONG duration);
    HRESULT CreateTopologyBranchEncoders();
    HRESULT CreateTopologyBranchEncoder(mediaSession::EncoderRuntime& branch);
    HRESULT ConfigureTopologyEncoderRuntime(
        mediaSession::EncoderRuntime& runtime,
        IMFActivate* activate,
        const std::string& encoderFriendlyName,
        winrt::com_ptr<IMFMediaType>& negotiatedInputType,
        winrt::com_ptr<IMFMediaType>& negotiatedOutputType);
    void InitializePrimaryTopologyRuntime();
    bool TopologyBranchesNeedSystemMemorySource() const;
    HRESULT ProcessEncoderRuntimeFrame(
        mediaSession::EncoderRuntime& runtime,
        ID3D11Texture2D* primarySurface,
        uint32_t primaryWidth,
        uint32_t primaryHeight,
        ID3D11Texture2D* captureSurface,
        uint32_t captureWidth,
        uint32_t captureHeight,
        LONGLONG timestamp,
        LONGLONG duration);
    std::shared_ptr<mediaSession::EncoderRuntime> GetPrimaryTopologyRuntimeSnapshot();
    std::vector<std::shared_ptr<mediaSession::EncoderRuntime>> GetTopologyBranchSnapshot();
    KeyframeRequestOutcome RecordKeyframeRequest();
    KeyframeRequestOutcome ClassifyFencedPrimaryKeyframeRequest(
        const std::shared_ptr<mediaSession::EncoderRuntime>& fencedPrimary);
    HRESULT EnsureDxgiDeviceManager();
    mediaSession::RetirementResult SynchronizeD3DForResourceRetirement(
        mediaSession::EncoderRuntime& runtime, mediaSession::RetirementDeadline deadline);
    void LogEncoderRuntimeStage(mediaSession::EncoderRuntime& runtime, const char* name, const char* phase,
        HRESULT hresult = S_OK);
    HRESULT ArmSessionEvent();
    HRESULT ArmEncoderEvent(mediaSession::EncoderRuntime& runtime);
    bool UseCallbackEncoderEvents() const;
    void UpdateTopologyMetricsSnapshot();
    void LogVideoEncoderCapacity(const std::string& stage, IMFMediaType* outputType = nullptr);
    void LogH264BitstreamProfileLevel(const std::string& stage, const BYTE* data, size_t size);
    void DumpVideoEncoderRuntimeState(const std::string& stage);
    void DumpMfAttributes(IMFAttributes* attributes, const std::string& stage);
    void LogVideoEncoderAdapterBinding(IMFAttributes* activatedMftAttributes, const std::string& stage);
    HRESULT SendVideoEncodingParametersEvent(mediaSession::EncoderRuntime& runtime, const std::string& context);
    std::string DescribeEncoderRuntimeLabel(const mediaSession::EncoderRuntime& runtime) const;
    std::string GetEncoderRuntimeMftName(const mediaSession::EncoderRuntime& runtime) const;
    HRESULT UpdateEncoderRuntimeSequenceHeader(
        mediaSession::EncoderRuntime& runtime,
        IMFMediaType* mediaType,
        const std::string& context);
    // Flag indicating whether the selected video encoder MFT supports D3D11 surfaces
    bool m_selectedVideoMftIsD3D11Aware = false;
    bool m_useD3D11SurfaceInput = false;
    bool m_loggedVideoEncoderRuntimeCapacity = false;
    bool m_loggedVideoEncoderBitstreamProfile = false;
    winrt::com_ptr<IMFActivate> m_selectedVideoEncoderActivate;
    winrt::com_ptr<IMFDXGIDeviceManager> m_dxgiDeviceManager;
    winrt::com_ptr<ID3D11VideoDevice> m_d3dVideoDevice;
    winrt::com_ptr<ID3D11VideoContext> m_d3dVideoContext;
    winrt::com_ptr<ID3D11ComputeShader> m_topologyBgraToNv12CS;
    winrt::com_ptr<ID3D11SamplerState> m_topologyBgraSamplerState;
    std::shared_ptr<mediaSession::MfCallbackLifetime> m_sessionCallbacks =
        std::make_shared<mediaSession::MfCallbackLifetime>();
    std::mutex m_primaryVideoSequenceHeaderMutex;


    // Force-keyframe support: atomic flag set from JS thread, applied on MF topology thread
    winrt::com_ptr<ICodecAPI> m_videoCodecApi;
    std::atomic<bool> m_forceKeyframePending{false};
    std::atomic<bool> m_primaryOutputStalled{false};
    PipelineMode m_pipelineMode = PipelineMode::Direct;
    std::string m_selectedVideoEncoderFriendlyName;
    std::vector<uint8_t> m_primaryVideoSequenceHeader;
    std::shared_ptr<mediaSession::EncoderRuntime> m_primaryTopologyRuntime;
    mutable std::mutex m_topologyBranchesMutex;
    std::vector<std::shared_ptr<mediaSession::EncoderRuntime>> m_topologyBranches;
};

#pragma once

#include "D3DImmediateContextGate.h"
#include "CaptureDeviceLoss.h"

#include <array>
#include <cstddef>
#include <cstdint>
#include <d3d11.h>
#include <memory>
#include <winrt/base.h>

class BgraToNv12Converter final {
public:
    enum class EncoderInputMode {
        Direct = 0,
        CopyToPlainTexture = 1
    };

    struct ConvertResult {
        winrt::com_ptr<ID3D11Texture2D> surface;
        HRESULT hr = S_OK;
        explicit operator bool() const noexcept { return surface != nullptr; }
    };

    BgraToNv12Converter(
        ID3D11Device* device,
        std::shared_ptr<D3DImmediateContextGate> contextGate,
        std::shared_ptr<CaptureDeviceLoss> deviceLoss,
        EncoderInputMode encoderInputMode);
    ~BgraToNv12Converter();

    BgraToNv12Converter(const BgraToNv12Converter&) = delete;
    BgraToNv12Converter& operator=(const BgraToNv12Converter&) = delete;
    BgraToNv12Converter(BgraToNv12Converter&&) = delete;
    BgraToNv12Converter& operator=(BgraToNv12Converter&&) = delete;

    ConvertResult Convert(
        winrt::com_ptr<ID3D11Texture2D> const& bgraTexture,
        UINT targetNv12Width,
        UINT targetNv12Height);
    void ResetForResize();

private:
    enum class ConversionMode {
        ComputeShader = 0,
        VideoProcessor = 1
    };

    struct Nv12Slot {
        winrt::com_ptr<ID3D11Texture2D> texture;
        winrt::com_ptr<ID3D11Texture2D> encoderInputTexture;
        winrt::com_ptr<ID3D11UnorderedAccessView> yPlaneUav;
        winrt::com_ptr<ID3D11UnorderedAccessView> uvPlaneUav;
        winrt::com_ptr<ID3D11VideoProcessorOutputView> videoProcessorOutputView;
    };

    struct CachedBgraView {
        winrt::com_ptr<ID3D11Texture2D> texture;
        winrt::com_ptr<ID3D11ShaderResourceView> shaderResourceView;
        winrt::com_ptr<ID3D11VideoProcessorInputView> videoProcessorInputView;
    };

    struct GpuTimingQuerySet {
        winrt::com_ptr<ID3D11Query> disjoint;
        winrt::com_ptr<ID3D11Query> begin;
        winrt::com_ptr<ID3D11Query> end;
        bool inFlight = false;
    };

    void Initialize();
    bool ProbeNv12PlaneUavSupport();
    void SelectConversionMode();
    HRESULT EnsureVideoProcessor(UINT inputWidth, UINT inputHeight, UINT outputWidth, UINT outputHeight);
    void ResetNv12Targets();
    void ResetBgraViewCache();
    void ReleaseResources();

    static constexpr size_t kNv12SlotCount = 3;
    static constexpr size_t kBgraViewCacheSize = 4;
    static constexpr size_t kGpuTimingQueryCount = 4;

    winrt::com_ptr<ID3D11Device> m_device;
    std::shared_ptr<D3DImmediateContextGate> m_contextGate;
    std::shared_ptr<CaptureDeviceLoss> m_deviceLoss;
    EncoderInputMode m_encoderInputMode = EncoderInputMode::Direct;
    ConversionMode m_conversionMode = ConversionMode::VideoProcessor;

    winrt::com_ptr<ID3D11ComputeShader> m_computeShader;
    winrt::com_ptr<ID3D11ComputeShader> m_exactSizeComputeShader;
    winrt::com_ptr<ID3D11SamplerState> m_samplerState;

    std::array<Nv12Slot, kNv12SlotCount> m_nv12Slots;
    uint32_t m_nextNv12Slot = 0;
    std::array<CachedBgraView, kBgraViewCacheSize> m_bgraViewCache;
    uint32_t m_nextBgraViewSlot = 0;
    UINT m_previousOutputWidth = 0;
    UINT m_previousOutputHeight = 0;

    std::array<GpuTimingQuerySet, kGpuTimingQueryCount> m_gpuTimingQueries;
    uint32_t m_nextGpuTimingQuery = 0;
    bool m_gpuTimingEnabled = false;

    winrt::com_ptr<ID3D11VideoDevice> m_videoDevice;
    winrt::com_ptr<ID3D11VideoContext> m_videoContext;
    winrt::com_ptr<ID3D11VideoProcessorEnumerator> m_videoProcessorEnumerator;
    winrt::com_ptr<ID3D11VideoProcessor> m_videoProcessor;
    UINT m_videoProcessorInputWidth = 0;
    UINT m_videoProcessorInputHeight = 0;
    UINT m_videoProcessorOutputWidth = 0;
    UINT m_videoProcessorOutputHeight = 0;
    uint64_t m_videoProcessorBltFailureCount = 0;
};

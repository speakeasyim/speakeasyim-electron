#pragma once

#include "EncoderRuntime.h"
#include "../D3DImmediateContextGate.h"
#include <d3d11.h>
#include <mfidl.h>
#include <winrt/base.h>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <vector>

namespace mediaSession {

struct TopologyBranchGpuContext {
    winrt::com_ptr<ID3D11Device>& device;
    std::shared_ptr<D3DImmediateContextGate>& contextGate;
    winrt::com_ptr<ID3D11VideoDevice>& videoDevice;
    winrt::com_ptr<ID3D11VideoContext>& videoContext;
    winrt::com_ptr<ID3D11ComputeShader>& bgraToNv12CS;
    winrt::com_ptr<ID3D11SamplerState>& bgraSamplerState;
    winrt::com_ptr<ID3D11Texture2D>& stagingTexture;
    winrt::com_ptr<ID3D11Texture2D>& fallbackStagingTexture;
};

class TopologyBranchGpu {
public:
    explicit TopologyBranchGpu(TopologyBranchGpuContext ctx) : m_ctx(ctx) {}

    using Runtime = EncoderRuntime;

    HRESULT EnsureD3D11VideoInterfaces();
    HRESULT EnsureTopologyBgraConverter();
    HRESULT EnsureTopologyBranchVideoProcessor(Runtime& branch, uint32_t sourceWidth, uint32_t sourceHeight);
    HRESULT EnsureTopologyBranchSurfaceSlot(Runtime& branch, size_t slotIndex);
    HRESULT EnsureTopologyBranchShaderSlot(Runtime& branch, size_t slotIndex);
    HRESULT RenderTopologyBranchTexture(Runtime& branch, ID3D11Texture2D* sourceSurface,
        uint32_t sourceWidth, uint32_t sourceHeight, winrt::com_ptr<ID3D11Texture2D>& renderedTexture);
    HRESULT RenderTopologyBranchTextureFromBgra(Runtime& branch, ID3D11Texture2D* sourceSurface,
        uint32_t sourceWidth, uint32_t sourceHeight, winrt::com_ptr<ID3D11Texture2D>& renderedTexture);
    HRESULT ExtractContiguousNv12Texture(ID3D11Texture2D* pSurface, std::vector<uint8_t>& outData,
        UINT& outWidth, UINT& outHeight);
    HRESULT CreateVideoSampleFromSurface(const Runtime& runtime, ID3D11Texture2D* pSurface,
        LONGLONG timestamp, LONGLONG duration, winrt::com_ptr<IMFSample>& sample,
        winrt::com_ptr<ID3D11Texture2D>* retainedSurface = nullptr);
    static void ScaleContiguousNv12(const uint8_t* sourceNv12, uint32_t sourceWidth, uint32_t sourceHeight,
        std::vector<uint8_t>& scaledNv12, uint32_t targetWidth, uint32_t targetHeight);

private:
    TopologyBranchGpuContext m_ctx;
};

}  // namespace mediaSession

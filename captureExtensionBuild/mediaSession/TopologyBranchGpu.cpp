#include "TopologyBranchGpu.h"
#include "../debug_log.h"
#include "../util.h"
#include <d3dcompiler.h>
#include <mfapi.h>
#include <algorithm>
#include <cstring>
#include <string>

#pragma comment(lib, "d3dcompiler.lib")

#ifndef RETURN_IF_FAILED
#define RETURN_IF_FAILED(hr) do { HRESULT _hr = (hr); if (FAILED(_hr)) return _hr; } while(0)
#endif

namespace {

static void DummyFunctionForMediaSessionManagerModuleHandle() {}

constexpr UINT kBgraToNv12ThreadGroupSizeX = 8;
constexpr UINT kBgraToNv12ThreadGroupSizeY = 8;

}  // namespace

namespace mediaSession {

HRESULT TopologyBranchGpu::ExtractContiguousNv12Texture(
    ID3D11Texture2D* pSurface,
    std::vector<uint8_t>& outData,
    UINT& outWidth,
    UINT& outHeight) {
    if (!pSurface || !m_ctx.device || !m_ctx.contextGate || !m_ctx.contextGate->IsReady()) {
        return E_INVALIDARG;
    }

    D3D11_TEXTURE2D_DESC desc = {};
    pSurface->GetDesc(&desc);
    outWidth = desc.Width;
    outHeight = desc.Height;

    const bool needsNewStagingTexture =
        !m_ctx.stagingTexture ||
        [&]() {
            D3D11_TEXTURE2D_DESC stagingDesc = {};
            m_ctx.stagingTexture->GetDesc(&stagingDesc);
            return stagingDesc.Width != desc.Width ||
                stagingDesc.Height != desc.Height ||
                stagingDesc.Format != DXGI_FORMAT_NV12;
        }();

    if (needsNewStagingTexture) {
        D3D11_TEXTURE2D_DESC stagingDesc = desc;
        stagingDesc.Usage = D3D11_USAGE_STAGING;
        stagingDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        stagingDesc.BindFlags = 0;
        stagingDesc.MiscFlags = 0;
        stagingDesc.Format = DXGI_FORMAT_NV12;
        RETURN_IF_FAILED(m_ctx.device->CreateTexture2D(&stagingDesc, nullptr, m_ctx.stagingTexture.put()));
    }

    D3D11_MAPPED_SUBRESOURCE mappedResource = {};
    HRESULT hr = S_OK;
    {
        auto immediateContext = m_ctx.contextGate->Lock();
        immediateContext->CopyResource(m_ctx.stagingTexture.get(), pSurface);
        hr = immediateContext->Map(m_ctx.stagingTexture.get(), 0, D3D11_MAP_READ, 0, &mappedResource);
    }
    if (FAILED(hr)) {
        return hr;
    }

    outData.resize(static_cast<size_t>(outWidth) * static_cast<size_t>(outHeight) * 3 / 2);
    size_t offset = 0;
    const BYTE* source = static_cast<const BYTE*>(mappedResource.pData);

    for (UINT y = 0; y < outHeight; ++y) {
        std::memcpy(outData.data() + offset, source + y * mappedResource.RowPitch, outWidth);
        offset += outWidth;
    }

    const BYTE* sourceUv = source + mappedResource.RowPitch * outHeight;
    for (UINT y = 0; y < outHeight / 2; ++y) {
        std::memcpy(outData.data() + offset, sourceUv + y * mappedResource.RowPitch, outWidth);
        offset += outWidth;
    }

    {
        auto immediateContext = m_ctx.contextGate->Lock();
        immediateContext->Unmap(m_ctx.stagingTexture.get(), 0);
    }
    return S_OK;
}

HRESULT TopologyBranchGpu::EnsureD3D11VideoInterfaces() {
    if (!m_ctx.device || !m_ctx.contextGate || !m_ctx.contextGate->IsReady()) {
        return E_UNEXPECTED;
    }
    if (!m_ctx.videoDevice) {
        RETURN_IF_FAILED(m_ctx.device->QueryInterface(IID_PPV_ARGS(m_ctx.videoDevice.put())));
    }
    if (!m_ctx.videoContext) {
        auto immediateContext = m_ctx.contextGate->Lock();
        RETURN_IF_FAILED(immediateContext->QueryInterface(IID_PPV_ARGS(m_ctx.videoContext.put())));
    }
    return S_OK;
}

HRESULT TopologyBranchGpu::EnsureTopologyBgraConverter() {
    if (m_ctx.bgraToNv12CS && m_ctx.bgraSamplerState) {
        return S_OK;
    }
    if (!m_ctx.device) {
        return E_UNEXPECTED;
    }

    HMODULE hModule = nullptr;
    if (!GetModuleHandleExW(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS |
                GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
            reinterpret_cast<LPCWSTR>(&DummyFunctionForMediaSessionManagerModuleHandle),
            &hModule)) {
        log_debug(
            "EnsureTopologyBgraConverter: GetModuleHandleExW failed. Error: " +
            std::to_string(GetLastError()));
        return HRESULT_FROM_WIN32(GetLastError());
    }

    wchar_t moduleFilePath[MAX_PATH] = {};
    if (GetModuleFileNameW(hModule, moduleFilePath, MAX_PATH) == 0) {
        const DWORD lastError = GetLastError();
        log_debug(
            "EnsureTopologyBgraConverter: GetModuleFileNameW failed. Error: " +
            std::to_string(lastError));
        return HRESULT_FROM_WIN32(lastError);
    }

    std::wstring csoPath = moduleFilePath;
    const size_t lastSlash = csoPath.find_last_of(L"\\");
    if (lastSlash != std::wstring::npos) {
        csoPath = csoPath.substr(0, lastSlash + 1);
    }
    csoPath += L"BGRAtoNV12.cso";

    winrt::com_ptr<ID3DBlob> shaderBlob;
    HRESULT hr = D3DReadFileToBlob(csoPath.c_str(), shaderBlob.put());
    if (FAILED(hr)) {
        log_debug(
            "EnsureTopologyBgraConverter: Failed to read BGRAtoNV12.cso from '" +
            winrt::to_string(csoPath) + "'. HR: " + util::to_hex_string(hr));
        hr = D3DReadFileToBlob(L"BGRAtoNV12.cso", shaderBlob.put());
        if (FAILED(hr)) {
            log_debug(
                "EnsureTopologyBgraConverter: Failed to read BGRAtoNV12.cso from the working directory. HR: " +
                util::to_hex_string(hr));
            return hr;
        }
    }

    if (!m_ctx.bgraToNv12CS) {
        RETURN_IF_FAILED(m_ctx.device->CreateComputeShader(
            shaderBlob->GetBufferPointer(),
            shaderBlob->GetBufferSize(),
            nullptr,
            m_ctx.bgraToNv12CS.put()));
    }

    if (!m_ctx.bgraSamplerState) {
        D3D11_SAMPLER_DESC samplerDesc = {};
        samplerDesc.Filter = D3D11_FILTER_MIN_MAG_MIP_LINEAR;
        samplerDesc.AddressU = D3D11_TEXTURE_ADDRESS_CLAMP;
        samplerDesc.AddressV = D3D11_TEXTURE_ADDRESS_CLAMP;
        samplerDesc.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
        samplerDesc.MaxLOD = D3D11_FLOAT32_MAX;
        RETURN_IF_FAILED(m_ctx.device->CreateSamplerState(
            &samplerDesc,
            m_ctx.bgraSamplerState.put()));
    }

    return S_OK;
}

HRESULT TopologyBranchGpu::EnsureTopologyBranchVideoProcessor(
    Runtime& branch,
    uint32_t sourceWidth,
    uint32_t sourceHeight) {
    if (sourceWidth == 0 || sourceHeight == 0 || branch.width == 0 || branch.height == 0) {
        return E_INVALIDARG;
    }
    RETURN_IF_FAILED(EnsureD3D11VideoInterfaces());

    if (branch.videoProcessor &&
        branch.videoProcessorEnumerator &&
        branch.sourceWidth == sourceWidth &&
        branch.sourceHeight == sourceHeight) {
        return S_OK;
    }

    D3D11_VIDEO_PROCESSOR_CONTENT_DESC contentDesc = {};
    contentDesc.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
    contentDesc.InputFrameRate.Numerator = std::max<uint32_t>(branch.fps, 1u);
    contentDesc.InputFrameRate.Denominator = 1;
    contentDesc.InputWidth = sourceWidth;
    contentDesc.InputHeight = sourceHeight;
    contentDesc.OutputFrameRate.Numerator = std::max<uint32_t>(branch.fps, 1u);
    contentDesc.OutputFrameRate.Denominator = 1;
    contentDesc.OutputWidth = branch.width;
    contentDesc.OutputHeight = branch.height;
    contentDesc.Usage = D3D11_VIDEO_USAGE_OPTIMAL_SPEED;

    branch.videoProcessor = nullptr;
    branch.videoProcessorEnumerator = nullptr;
    branch.appliedStreamStateValid = false;
    for (auto& cachedInputView : branch.vpInputViewCache) {
        cachedInputView.texture = nullptr;
        cachedInputView.view = nullptr;
    }
    branch.nextVpInputViewSlot = 0;
    for (auto& slot : branch.surfaceSlots) {
        slot.outputView = nullptr;
    }

    RETURN_IF_FAILED(m_ctx.videoDevice->CreateVideoProcessorEnumerator(
        &contentDesc,
        branch.videoProcessorEnumerator.put()));
    RETURN_IF_FAILED(m_ctx.videoDevice->CreateVideoProcessor(
        branch.videoProcessorEnumerator.get(),
        0,
        branch.videoProcessor.put()));

    branch.sourceWidth = sourceWidth;
    branch.sourceHeight = sourceHeight;
    branch.nextSurfaceSlotIndex = 0;
    return S_OK;
}

HRESULT TopologyBranchGpu::EnsureTopologyBranchSurfaceSlot(
    Runtime& branch,
    size_t slotIndex) {
    if (slotIndex >= branch.surfaceSlots.size()) {
        return E_INVALIDARG;
    }
    RETURN_IF_FAILED(EnsureD3D11VideoInterfaces());
    if (!branch.videoProcessorEnumerator) {
        return E_UNEXPECTED;
    }

    auto& slot = branch.surfaceSlots[slotIndex];
    const bool needsNewTexture =
        !slot.texture ||
        [&]() {
            D3D11_TEXTURE2D_DESC desc = {};
            slot.texture->GetDesc(&desc);
            return desc.Width != branch.width ||
                desc.Height != branch.height ||
                desc.Format != DXGI_FORMAT_NV12 ||
                desc.BindFlags != (D3D11_BIND_RENDER_TARGET | D3D11_BIND_VIDEO_ENCODER);
        }();

    if (needsNewTexture) {
        D3D11_TEXTURE2D_DESC desc = {};
        desc.Width = branch.width;
        desc.Height = branch.height;
        desc.MipLevels = 1;
        desc.ArraySize = 1;
        desc.Format = DXGI_FORMAT_NV12;
        desc.SampleDesc.Count = 1;
        desc.SampleDesc.Quality = 0;
        desc.Usage = D3D11_USAGE_DEFAULT;
        desc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_VIDEO_ENCODER;
        desc.CPUAccessFlags = 0;
        desc.MiscFlags = 0;
        slot.texture = nullptr;
        RETURN_IF_FAILED(m_ctx.device->CreateTexture2D(&desc, nullptr, slot.texture.put()));
        slot.outputView = nullptr;
    }

    if (!slot.outputView) {
        D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC outputViewDesc = {};
        outputViewDesc.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
        outputViewDesc.Texture2D.MipSlice = 0;
        RETURN_IF_FAILED(m_ctx.videoDevice->CreateVideoProcessorOutputView(
            slot.texture.get(),
            branch.videoProcessorEnumerator.get(),
            &outputViewDesc,
            slot.outputView.put()));
    }

    return S_OK;
}

HRESULT TopologyBranchGpu::EnsureTopologyBranchShaderSlot(
    Runtime& branch,
    size_t slotIndex) {
    if (slotIndex >= branch.shaderSurfaceSlots.size()) {
        return E_INVALIDARG;
    }
    RETURN_IF_FAILED(EnsureTopologyBgraConverter());

    auto& slot = branch.shaderSurfaceSlots[slotIndex];
    const bool needsNewTexture =
        !slot.texture ||
        [&]() {
            D3D11_TEXTURE2D_DESC desc = {};
            slot.texture->GetDesc(&desc);
            return desc.Width != branch.width ||
                desc.Height != branch.height ||
                desc.Format != DXGI_FORMAT_NV12 ||
                desc.BindFlags != (D3D11_BIND_UNORDERED_ACCESS | D3D11_BIND_SHADER_RESOURCE);
        }();

    if (needsNewTexture) {
        D3D11_TEXTURE2D_DESC desc = {};
        desc.Width = branch.width;
        desc.Height = branch.height;
        desc.MipLevels = 1;
        desc.ArraySize = 1;
        desc.Format = DXGI_FORMAT_NV12;
        desc.SampleDesc.Count = 1;
        desc.SampleDesc.Quality = 0;
        desc.Usage = D3D11_USAGE_DEFAULT;
        desc.BindFlags = D3D11_BIND_UNORDERED_ACCESS | D3D11_BIND_SHADER_RESOURCE;
        desc.CPUAccessFlags = 0;
        desc.MiscFlags = 0;
        slot.texture = nullptr;
        slot.yPlaneUav = nullptr;
        slot.uvPlaneUav = nullptr;
        RETURN_IF_FAILED(m_ctx.device->CreateTexture2D(&desc, nullptr, slot.texture.put()));
    }

    if (!slot.yPlaneUav) {
        D3D11_UNORDERED_ACCESS_VIEW_DESC yUavDesc = {};
        yUavDesc.Format = DXGI_FORMAT_R8_UNORM;
        yUavDesc.ViewDimension = D3D11_UAV_DIMENSION_TEXTURE2D;
        yUavDesc.Texture2D.MipSlice = 0;
        RETURN_IF_FAILED(m_ctx.device->CreateUnorderedAccessView(
            slot.texture.get(),
            &yUavDesc,
            slot.yPlaneUav.put()));
    }

    if (!slot.uvPlaneUav) {
        D3D11_UNORDERED_ACCESS_VIEW_DESC uvUavDesc = {};
        uvUavDesc.Format = DXGI_FORMAT_R8G8_UNORM;
        uvUavDesc.ViewDimension = D3D11_UAV_DIMENSION_TEXTURE2D;
        uvUavDesc.Texture2D.MipSlice = 0;
        RETURN_IF_FAILED(m_ctx.device->CreateUnorderedAccessView(
            slot.texture.get(),
            &uvUavDesc,
            slot.uvPlaneUav.put()));
    }

    return S_OK;
}

HRESULT TopologyBranchGpu::RenderTopologyBranchTexture(
    Runtime& branch,
    ID3D11Texture2D* sourceSurface,
    uint32_t sourceWidth,
    uint32_t sourceHeight,
    winrt::com_ptr<ID3D11Texture2D>& renderedTexture) {
    if (!sourceSurface || sourceWidth == 0 || sourceHeight == 0) {
        return E_INVALIDARG;
    }

    RETURN_IF_FAILED(EnsureTopologyBranchVideoProcessor(branch, sourceWidth, sourceHeight));
    const size_t slotIndex = branch.nextSurfaceSlotIndex % branch.surfaceSlots.size();
    branch.nextSurfaceSlotIndex = (slotIndex + 1) % branch.surfaceSlots.size();
    RETURN_IF_FAILED(EnsureTopologyBranchSurfaceSlot(branch, slotIndex));

    // The capture pool rotates a small fixed set of source textures; cache the
    // input view per texture identity instead of recreating it every frame. The
    // cache is reset whenever the video processor/enumerator is recreated.
    ID3D11VideoProcessorInputView* inputViewPtr = nullptr;
    for (auto& cachedInputView : branch.vpInputViewCache) {
        if (cachedInputView.texture.get() == sourceSurface) {
            inputViewPtr = cachedInputView.view.get();
            break;
        }
    }
    if (!inputViewPtr) {
        D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC inputViewDesc = {};
        inputViewDesc.FourCC = 0;
        inputViewDesc.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
        inputViewDesc.Texture2D.MipSlice = 0;
        inputViewDesc.Texture2D.ArraySlice = 0;

        winrt::com_ptr<ID3D11VideoProcessorInputView> inputView;
        RETURN_IF_FAILED(m_ctx.videoDevice->CreateVideoProcessorInputView(
            sourceSurface,
            branch.videoProcessorEnumerator.get(),
            &inputViewDesc,
            inputView.put()));
        auto& cachedInputView = branch.vpInputViewCache[branch.nextVpInputViewSlot];
        branch.nextVpInputViewSlot =
            (branch.nextVpInputViewSlot + 1) % static_cast<uint32_t>(branch.vpInputViewCache.size());
        cachedInputView.texture.copy_from(sourceSurface);
        cachedInputView.view = inputView;
        inputViewPtr = cachedInputView.view.get();
    }

    // The stream frame format, rectangles, and auto-processing mode are stable
    // between size changes; reapply them only when the cached state differs.
    const bool streamStateChanged =
        !branch.appliedStreamStateValid ||
        branch.appliedStreamSourceWidth != sourceWidth ||
        branch.appliedStreamSourceHeight != sourceHeight ||
        branch.appliedStreamDestWidth != branch.width ||
        branch.appliedStreamDestHeight != branch.height;
    auto immediateContext = m_ctx.contextGate->Lock();
    if (streamStateChanged) {
        RECT sourceRect = {0, 0, static_cast<LONG>(sourceWidth), static_cast<LONG>(sourceHeight)};
        RECT destRect = {0, 0, static_cast<LONG>(branch.width), static_cast<LONG>(branch.height)};
        m_ctx.videoContext->VideoProcessorSetStreamFrameFormat(
            branch.videoProcessor.get(),
            0,
            D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
        m_ctx.videoContext->VideoProcessorSetStreamSourceRect(
            branch.videoProcessor.get(),
            0,
            TRUE,
            &sourceRect);
        m_ctx.videoContext->VideoProcessorSetStreamDestRect(
            branch.videoProcessor.get(),
            0,
            TRUE,
            &destRect);
        m_ctx.videoContext->VideoProcessorSetStreamAutoProcessingMode(
            branch.videoProcessor.get(),
            0,
            FALSE);
        branch.appliedStreamSourceWidth = sourceWidth;
        branch.appliedStreamSourceHeight = sourceHeight;
        branch.appliedStreamDestWidth = branch.width;
        branch.appliedStreamDestHeight = branch.height;
        branch.appliedStreamStateValid = true;
    }

    D3D11_VIDEO_PROCESSOR_STREAM stream = {};
    stream.Enable = TRUE;
    stream.OutputIndex = 0;
    stream.InputFrameOrField = 0;
    stream.PastFrames = 0;
    stream.FutureFrames = 0;
    stream.pInputSurface = inputViewPtr;

    auto& slot = branch.surfaceSlots[slotIndex];
    RETURN_IF_FAILED(m_ctx.videoContext->VideoProcessorBlt(
        branch.videoProcessor.get(),
        slot.outputView.get(),
        0,
        1,
        &stream));

    renderedTexture = slot.texture;
    return S_OK;
}

HRESULT TopologyBranchGpu::RenderTopologyBranchTextureFromBgra(
    Runtime& branch,
    ID3D11Texture2D* sourceSurface,
    uint32_t sourceWidth,
    uint32_t sourceHeight,
    winrt::com_ptr<ID3D11Texture2D>& renderedTexture) {
    if (!sourceSurface || sourceWidth == 0 || sourceHeight == 0) {
        return E_INVALIDARG;
    }

    RETURN_IF_FAILED(EnsureTopologyBgraConverter());
    const size_t slotIndex = branch.nextSurfaceSlotIndex % branch.shaderSurfaceSlots.size();
    branch.nextSurfaceSlotIndex = (slotIndex + 1) % branch.shaderSurfaceSlots.size();
    RETURN_IF_FAILED(EnsureTopologyBranchShaderSlot(branch, slotIndex));

    D3D11_TEXTURE2D_DESC sourceDesc = {};
    sourceSurface->GetDesc(&sourceDesc);

    D3D11_SHADER_RESOURCE_VIEW_DESC srvDesc = {};
    srvDesc.Format = sourceDesc.Format;
    srvDesc.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
    srvDesc.Texture2D.MostDetailedMip = 0;
    srvDesc.Texture2D.MipLevels = 1;

    winrt::com_ptr<ID3D11ShaderResourceView> bgraSrv;
    RETURN_IF_FAILED(m_ctx.device->CreateShaderResourceView(
        sourceSurface,
        &srvDesc,
        bgraSrv.put()));

    auto& slot = branch.shaderSurfaceSlots[slotIndex];
    ID3D11ShaderResourceView* srvArray[] = {bgraSrv.get()};
    ID3D11SamplerState* samplerArray[] = {m_ctx.bgraSamplerState.get()};
    ID3D11UnorderedAccessView* uavs[] = {slot.yPlaneUav.get(), slot.uvPlaneUav.get()};

    auto immediateContext = m_ctx.contextGate->Lock();
    immediateContext->CSSetShader(m_ctx.bgraToNv12CS.get(), nullptr, 0);
    immediateContext->CSSetShaderResources(0, 1, srvArray);
    immediateContext->CSSetSamplers(0, 1, samplerArray);
    immediateContext->CSSetUnorderedAccessViews(0, 2, uavs, nullptr);

    const UINT dispatchX =
        ((branch.width / 2) + kBgraToNv12ThreadGroupSizeX - 1) / kBgraToNv12ThreadGroupSizeX;
    const UINT dispatchY =
        ((branch.height / 2) + kBgraToNv12ThreadGroupSizeY - 1) / kBgraToNv12ThreadGroupSizeY;
    immediateContext->Dispatch(dispatchX, dispatchY, 1);

    ID3D11ShaderResourceView* nullSrv[] = {nullptr};
    ID3D11SamplerState* nullSampler[] = {nullptr};
    ID3D11UnorderedAccessView* nullUavs[] = {nullptr, nullptr};
    immediateContext->CSSetShaderResources(0, 1, nullSrv);
    immediateContext->CSSetSamplers(0, 1, nullSampler);
    immediateContext->CSSetUnorderedAccessViews(0, 2, nullUavs, nullptr);
    immediateContext->CSSetShader(nullptr, nullptr, 0);

    renderedTexture = slot.texture;
    return S_OK;
}

void TopologyBranchGpu::ScaleContiguousNv12(
    const uint8_t* sourceNv12,
    uint32_t sourceWidth,
    uint32_t sourceHeight,
    std::vector<uint8_t>& scaledNv12,
    uint32_t targetWidth,
    uint32_t targetHeight) {
    scaledNv12.resize(static_cast<size_t>(targetWidth) * static_cast<size_t>(targetHeight) * 3 / 2);

    const uint8_t* sourceY = sourceNv12;
    const uint8_t* sourceUv = sourceNv12 + static_cast<size_t>(sourceWidth) * sourceHeight;
    uint8_t* targetY = scaledNv12.data();
    uint8_t* targetUv = scaledNv12.data() + static_cast<size_t>(targetWidth) * targetHeight;

    for (uint32_t y = 0; y < targetHeight; ++y) {
        const uint32_t srcY = std::min(sourceHeight - 1, (y * sourceHeight) / std::max<uint32_t>(targetHeight, 1));
        for (uint32_t x = 0; x < targetWidth; ++x) {
            const uint32_t srcX = std::min(sourceWidth - 1, (x * sourceWidth) / std::max<uint32_t>(targetWidth, 1));
            targetY[y * targetWidth + x] = sourceY[srcY * sourceWidth + srcX];
        }
    }

    const uint32_t sourceChromaWidth = sourceWidth / 2;
    const uint32_t sourceChromaHeight = sourceHeight / 2;
    const uint32_t targetChromaWidth = targetWidth / 2;
    const uint32_t targetChromaHeight = targetHeight / 2;

    for (uint32_t y = 0; y < targetChromaHeight; ++y) {
        const uint32_t srcY = std::min(sourceChromaHeight - 1, (y * sourceChromaHeight) / std::max<uint32_t>(targetChromaHeight, 1));
        for (uint32_t x = 0; x < targetChromaWidth; ++x) {
            const uint32_t srcX = std::min(sourceChromaWidth - 1, (x * sourceChromaWidth) / std::max<uint32_t>(targetChromaWidth, 1));
            const size_t srcOffset = static_cast<size_t>(srcY) * sourceWidth + static_cast<size_t>(srcX) * 2;
            const size_t dstOffset = static_cast<size_t>(y) * targetWidth + static_cast<size_t>(x) * 2;
            targetUv[dstOffset] = sourceUv[srcOffset];
            targetUv[dstOffset + 1] = sourceUv[srcOffset + 1];
        }
    }
}

HRESULT TopologyBranchGpu::CreateVideoSampleFromSurface(
    const Runtime& runtime,
    ID3D11Texture2D* pSurface,
    LONGLONG timestamp,
    LONGLONG duration,
    winrt::com_ptr<IMFSample>& sample,
    winrt::com_ptr<ID3D11Texture2D>* retainedSurface) {
    if (!pSurface) {
        return E_INVALIDARG;
    }

    sample = nullptr;
    RETURN_IF_FAILED(MFCreateSample(sample.put()));

    winrt::com_ptr<IMFMediaBuffer> buffer;
    if (runtime.useD3D11SurfaceInput) {
        if (retainedSurface) {
            retainedSurface->copy_from(pSurface);
        }
        // Create a separate input sample for each encoder submission.
        RETURN_IF_FAILED(MFCreateDXGISurfaceBuffer(
            __uuidof(ID3D11Texture2D),
            pSurface,
            0,
            FALSE,
            buffer.put()));
    } else {
        if (!m_ctx.device) {
            return E_UNEXPECTED;
        }

        D3D11_TEXTURE2D_DESC desc = {};
        pSurface->GetDesc(&desc);

        // Reuse the fallback staging texture between frames; its contents are
        // copied into the CPU media buffer synchronously below, so a single cached
        // texture per size is safe on the serialized graphics path.
        bool recreateFallbackStaging = !m_ctx.fallbackStagingTexture;
        if (!recreateFallbackStaging) {
            D3D11_TEXTURE2D_DESC cachedDesc = {};
            m_ctx.fallbackStagingTexture->GetDesc(&cachedDesc);
            recreateFallbackStaging =
                cachedDesc.Width != desc.Width ||
                cachedDesc.Height != desc.Height ||
                cachedDesc.Format != DXGI_FORMAT_NV12;
        }
        if (recreateFallbackStaging) {
            D3D11_TEXTURE2D_DESC stagingDesc = desc;
            stagingDesc.Usage = D3D11_USAGE_STAGING;
            stagingDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
            stagingDesc.BindFlags = 0;
            stagingDesc.MiscFlags = 0;
            stagingDesc.Format = DXGI_FORMAT_NV12;
            m_ctx.fallbackStagingTexture = nullptr;
            RETURN_IF_FAILED(m_ctx.device->CreateTexture2D(&stagingDesc, nullptr, m_ctx.fallbackStagingTexture.put()));
        }
        winrt::com_ptr<ID3D11Texture2D> stagingTexture = m_ctx.fallbackStagingTexture;

        if (!m_ctx.contextGate || !m_ctx.contextGate->IsReady()) {
            return E_UNEXPECTED;
        }

        D3D11_MAPPED_SUBRESOURCE mappedResource = {};
        {
            auto immediateContext = m_ctx.contextGate->Lock();
            immediateContext->CopyResource(stagingTexture.get(), pSurface);
            RETURN_IF_FAILED(immediateContext->Map(
                stagingTexture.get(), 0, D3D11_MAP_READ, 0, &mappedResource));
        }

        const UINT bufferSize = mappedResource.RowPitch * desc.Height * 3 / 2;
        RETURN_IF_FAILED(MFCreateMemoryBuffer(bufferSize, buffer.put()));

        BYTE* pDstBuffer = nullptr;
        DWORD cbMaxLength = 0;
        DWORD cbCurrentLength = 0;
        const HRESULT lockHr = buffer->Lock(&pDstBuffer, &cbMaxLength, &cbCurrentLength);
        if (FAILED(lockHr)) {
            auto immediateContext = m_ctx.contextGate->Lock();
            immediateContext->Unmap(stagingTexture.get(), 0);
            return lockHr;
        }

        BYTE* pSrc = static_cast<BYTE*>(mappedResource.pData);
        UINT actualDataSize = 0;
        for (UINT y = 0; y < desc.Height; ++y) {
            memcpy(pDstBuffer + actualDataSize, pSrc + y * mappedResource.RowPitch, desc.Width);
            actualDataSize += desc.Width;
        }

        BYTE* pSrcUV = pSrc + mappedResource.RowPitch * desc.Height;
        for (UINT y = 0; y < desc.Height / 2; ++y) {
            memcpy(pDstBuffer + actualDataSize, pSrcUV + y * mappedResource.RowPitch, desc.Width);
            actualDataSize += desc.Width;
        }

        const HRESULT unlockHr = buffer->Unlock();
        {
            auto immediateContext = m_ctx.contextGate->Lock();
            immediateContext->Unmap(stagingTexture.get(), 0);
        }
        RETURN_IF_FAILED(unlockHr);
        RETURN_IF_FAILED(buffer->SetCurrentLength(actualDataSize));
    }

    RETURN_IF_FAILED(sample->AddBuffer(buffer.get()));
    RETURN_IF_FAILED(sample->SetSampleTime(timestamp));
    RETURN_IF_FAILED(sample->SetSampleDuration(duration));
    return S_OK;
}

}  // namespace mediaSession

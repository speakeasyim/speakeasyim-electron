#include "pch.h"
#include "BgraToNv12Converter.h"

#include "CaptureMetrics.h"
#include "debug_log.h"
#include "util.h"

#include <d3dcompiler.h>
#include <libloaderapi.h>
#include <stdexcept>
#include <string>
#include <utility>

#pragma comment(lib, "d3dcompiler.lib")

namespace {

constexpr UINT kThreadGroupSizeX = 8;
constexpr UINT kThreadGroupSizeY = 8;

void ConverterModuleAddress() {}

void LogConverterFailure(const char* operation, HRESULT hr) {
    log_debug(std::string("BgraToNv12Converter: ") + operation +
              " failed. HRESULT: " + util::to_hex_string(hr));
}

} // namespace

BgraToNv12Converter::BgraToNv12Converter(
    ID3D11Device* device,
    std::shared_ptr<D3DImmediateContextGate> contextGate,
    std::shared_ptr<CaptureDeviceLoss> deviceLoss,
    EncoderInputMode encoderInputMode)
    : m_contextGate(std::move(contextGate)), m_deviceLoss(std::move(deviceLoss)),
      m_encoderInputMode(encoderInputMode) {
    if (!device || !m_deviceLoss || !m_contextGate || !m_contextGate->IsReady()) {
        throw std::runtime_error("D3D11 device and immediate-context gate are required for converter initialization.");
    }
    m_device.copy_from(device);
    Initialize();
}

BgraToNv12Converter::~BgraToNv12Converter() {
    ReleaseResources();
}

void BgraToNv12Converter::Initialize() {
    log_debug("BgraToNv12Converter::Initialize called");
    SelectConversionMode();

    // The compute-shader path is opt-in. The default video-processor path does
    // not load either packaged CSO.
    if (m_conversionMode == ConversionMode::ComputeShader) {
        HMODULE module = nullptr;
        if (!GetModuleHandleExW(
                GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS |
                    GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                reinterpret_cast<LPCWSTR>(&ConverterModuleAddress),
                &module)) {
            throw std::runtime_error("Failed to get module handle for BGRA-to-NV12 CSO path.");
        }

        wchar_t moduleFilePath[MAX_PATH] = {};
        if (GetModuleFileNameW(module, moduleFilePath, MAX_PATH) == 0) {
            throw std::runtime_error("Failed to get module file name for BGRA-to-NV12 CSO path.");
        }

        std::wstring moduleDirectory = moduleFilePath;
        const size_t lastSlash = moduleDirectory.find_last_of(L"\\");
        if (lastSlash != std::wstring::npos) {
            moduleDirectory = moduleDirectory.substr(0, lastSlash + 1);
        }

        auto loadComputeShader = [&](const wchar_t* fileName, winrt::com_ptr<ID3D11ComputeShader>& shader) {
            const std::wstring csoPath = moduleDirectory + fileName;
            log_debug("BgraToNv12Converter: loading CSO from " + winrt::to_string(csoPath));
            winrt::com_ptr<ID3DBlob> shaderBlob;
            HRESULT hr = D3DReadFileToBlob(csoPath.c_str(), shaderBlob.put());
            if (FAILED(hr)) {
                log_debug("BgraToNv12Converter: packaged CSO load failed; trying relative path. HRESULT: " +
                          util::to_hex_string(hr));
                hr = D3DReadFileToBlob(fileName, shaderBlob.put());
                if (FAILED(hr)) {
                    throw std::runtime_error(
                        "Failed to read " + winrt::to_string(fileName) +
                        ". Ensure both BGRA-to-NV12 CSOs are staged next to capture_addon.node.");
                }
            }
            hr = m_device->CreateComputeShader(
                shaderBlob->GetBufferPointer(), shaderBlob->GetBufferSize(), nullptr, shader.put());
            if (FAILED(hr)) {
                throw std::runtime_error("Failed to create BGRA-to-NV12 compute shader.");
            }
        };

        loadComputeShader(L"BGRAtoNV12.cso", m_computeShader);
        loadComputeShader(L"BGRAtoNV12_exact.cso", m_exactSizeComputeShader);

        D3D11_SAMPLER_DESC samplerDesc = {};
        samplerDesc.Filter = D3D11_FILTER_MIN_MAG_MIP_LINEAR;
        samplerDesc.AddressU = D3D11_TEXTURE_ADDRESS_CLAMP;
        samplerDesc.AddressV = D3D11_TEXTURE_ADDRESS_CLAMP;
        samplerDesc.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
        samplerDesc.MaxLOD = D3D11_FLOAT32_MAX;
        const HRESULT samplerHr = m_device->CreateSamplerState(&samplerDesc, m_samplerState.put());
        if (FAILED(samplerHr)) {
            throw std::runtime_error("Failed to create BGRA sampler state.");
        }
    }

    char gpuTiming[8] = {};
    const DWORD gpuTimingLength = GetEnvironmentVariableA("CAPTURE_GPU_TIMING", gpuTiming, sizeof(gpuTiming));
    m_gpuTimingEnabled = gpuTimingLength > 0 && gpuTiming[0] == '1';
    if (m_gpuTimingEnabled) {
        log_debug("BgraToNv12Converter: GPU timestamp timing enabled.");
    }
}

bool BgraToNv12Converter::ProbeNv12PlaneUavSupport() {
    D3D11_TEXTURE2D_DESC probeDesc = {};
    probeDesc.Width = 64;
    probeDesc.Height = 64;
    probeDesc.MipLevels = 1;
    probeDesc.ArraySize = 1;
    probeDesc.Format = DXGI_FORMAT_NV12;
    probeDesc.SampleDesc.Count = 1;
    probeDesc.Usage = D3D11_USAGE_DEFAULT;
    probeDesc.BindFlags = D3D11_BIND_UNORDERED_ACCESS | D3D11_BIND_SHADER_RESOURCE;

    winrt::com_ptr<ID3D11Texture2D> probeTexture;
    HRESULT hr = m_device->CreateTexture2D(&probeDesc, nullptr, probeTexture.put());
    if (FAILED(hr)) {
        log_debug("BgraToNv12Converter: NV12 UAV probe texture rejected. HRESULT: " + util::to_hex_string(hr));
        return false;
    }

    D3D11_UNORDERED_ACCESS_VIEW_DESC yDesc = {};
    yDesc.Format = DXGI_FORMAT_R8_UNORM;
    yDesc.ViewDimension = D3D11_UAV_DIMENSION_TEXTURE2D;
    winrt::com_ptr<ID3D11UnorderedAccessView> yView;
    hr = m_device->CreateUnorderedAccessView(probeTexture.get(), &yDesc, yView.put());
    if (FAILED(hr)) {
        log_debug("BgraToNv12Converter: NV12 Y-plane UAV rejected. HRESULT: " + util::to_hex_string(hr));
        return false;
    }

    D3D11_UNORDERED_ACCESS_VIEW_DESC uvDesc = {};
    uvDesc.Format = DXGI_FORMAT_R8G8_UNORM;
    uvDesc.ViewDimension = D3D11_UAV_DIMENSION_TEXTURE2D;
    winrt::com_ptr<ID3D11UnorderedAccessView> uvView;
    hr = m_device->CreateUnorderedAccessView(probeTexture.get(), &uvDesc, uvView.put());
    if (FAILED(hr)) {
        log_debug("BgraToNv12Converter: NV12 UV-plane UAV rejected. HRESULT: " + util::to_hex_string(hr));
        return false;
    }
    return true;
}

void BgraToNv12Converter::SelectConversionMode() {
    char conversionOverride[8] = {};
    const DWORD overrideLength = GetEnvironmentVariableA(
        "CAPTURE_NV12_CONVERSION", conversionOverride, sizeof(conversionOverride));
    const std::string overrideValue =
        overrideLength > 0 && overrideLength < sizeof(conversionOverride)
            ? std::string(conversionOverride)
            : std::string();

    if (overrideValue == "cs") {
        m_conversionMode = ConversionMode::ComputeShader;
        const bool uavSupported = ProbeNv12PlaneUavSupport();
        log_debug_sync(
            "BgraToNv12Converter: compute-shader path forced; NV12 plane UAV probe " +
            std::string(uavSupported ? "passed" : "FAILED - expect dropped frames"));
        return;
    }

    m_conversionMode = ConversionMode::VideoProcessor;
    auto context = m_contextGate->Lock();
    if (!m_device.try_as(m_videoDevice) || !context ||
        FAILED(context->QueryInterface(IID_PPV_ARGS(m_videoContext.put())))) {
        throw std::runtime_error(
            "D3D11 video processor unavailable; CAPTURE_NV12_CONVERSION=cs selects the opt-in compute path.");
    }
    log_debug("BgraToNv12Converter: using D3D11 video processor (default)");
}

HRESULT BgraToNv12Converter::EnsureVideoProcessor(
    UINT inputWidth,
    UINT inputHeight,
    UINT outputWidth,
    UINT outputHeight) {
    if (m_videoProcessor &&
        m_videoProcessorInputWidth == inputWidth && m_videoProcessorInputHeight == inputHeight &&
        m_videoProcessorOutputWidth == outputWidth && m_videoProcessorOutputHeight == outputHeight) {
        return S_OK;
    }

    m_videoProcessor = nullptr;
    m_videoProcessorEnumerator = nullptr;
    ResetBgraViewCache();

    D3D11_VIDEO_PROCESSOR_CONTENT_DESC contentDesc = {};
    contentDesc.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
    contentDesc.InputWidth = inputWidth;
    contentDesc.InputHeight = inputHeight;
    contentDesc.OutputWidth = outputWidth;
    contentDesc.OutputHeight = outputHeight;
    contentDesc.Usage = D3D11_VIDEO_USAGE_PLAYBACK_NORMAL;
    HRESULT hr = m_videoDevice->CreateVideoProcessorEnumerator(&contentDesc, m_videoProcessorEnumerator.put());
    if (FAILED(hr)) {
        LogConverterFailure("CreateVideoProcessorEnumerator", hr);
        return hr;
    }

    UINT formatSupport = 0;
    hr = m_videoProcessorEnumerator->CheckVideoProcessorFormat(DXGI_FORMAT_B8G8R8A8_UNORM, &formatSupport);
    if (FAILED(hr) || !(formatSupport & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_INPUT)) {
        LogConverterFailure("CheckVideoProcessorFormat(BGRA input)", FAILED(hr) ? hr : E_FAIL);
        return FAILED(hr) ? hr : E_FAIL;
    }
    hr = m_videoProcessorEnumerator->CheckVideoProcessorFormat(DXGI_FORMAT_NV12, &formatSupport);
    if (FAILED(hr) || !(formatSupport & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_OUTPUT)) {
        LogConverterFailure("CheckVideoProcessorFormat(NV12 output)", FAILED(hr) ? hr : E_FAIL);
        return FAILED(hr) ? hr : E_FAIL;
    }
    hr = m_videoDevice->CreateVideoProcessor(m_videoProcessorEnumerator.get(), 0, m_videoProcessor.put());
    if (FAILED(hr)) {
        LogConverterFailure("CreateVideoProcessor", hr);
        m_videoProcessorEnumerator = nullptr;
        return hr;
    }

    D3D11_VIDEO_PROCESSOR_COLOR_SPACE inputColorSpace = {};
    inputColorSpace.Usage = 0;
    inputColorSpace.RGB_Range = 0;
    inputColorSpace.YCbCr_Matrix = 1;
    inputColorSpace.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_0_255;
    D3D11_VIDEO_PROCESSOR_COLOR_SPACE outputColorSpace = inputColorSpace;
    RECT sourceRect{0, 0, static_cast<LONG>(inputWidth), static_cast<LONG>(inputHeight)};
    RECT destinationRect{0, 0, static_cast<LONG>(outputWidth), static_cast<LONG>(outputHeight)};
    {
        auto context = m_contextGate->Lock();
        m_videoContext->VideoProcessorSetStreamColorSpace(m_videoProcessor.get(), 0, &inputColorSpace);
        m_videoContext->VideoProcessorSetOutputColorSpace(m_videoProcessor.get(), &outputColorSpace);
        m_videoContext->VideoProcessorSetStreamFrameFormat(
            m_videoProcessor.get(), 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
        m_videoContext->VideoProcessorSetStreamAutoProcessingMode(m_videoProcessor.get(), 0, FALSE);
        m_videoContext->VideoProcessorSetStreamSourceRect(m_videoProcessor.get(), 0, TRUE, &sourceRect);
        m_videoContext->VideoProcessorSetStreamDestRect(m_videoProcessor.get(), 0, TRUE, &destinationRect);
        m_videoContext->VideoProcessorSetOutputTargetRect(m_videoProcessor.get(), TRUE, &destinationRect);
    }

    m_videoProcessorInputWidth = inputWidth;
    m_videoProcessorInputHeight = inputHeight;
    m_videoProcessorOutputWidth = outputWidth;
    m_videoProcessorOutputHeight = outputHeight;
    return S_OK;
}

BgraToNv12Converter::ConvertResult BgraToNv12Converter::Convert(
    winrt::com_ptr<ID3D11Texture2D> const& bgraTexture,
    UINT targetNv12Width,
    UINT targetNv12Height) {
    if (!bgraTexture || targetNv12Width == 0 || targetNv12Height == 0) {
        return {nullptr, E_FAIL};
    }

    D3D11_TEXTURE2D_DESC bgraDesc = {};
    bgraTexture->GetDesc(&bgraDesc);
    const bool useVideoProcessor = m_conversionMode == ConversionMode::VideoProcessor;
    const bool inputSizeChanged = useVideoProcessor &&
        (m_videoProcessorInputWidth != bgraDesc.Width || m_videoProcessorInputHeight != bgraDesc.Height);
    if (!m_nv12Slots[0].texture || m_previousOutputWidth != targetNv12Width ||
        m_previousOutputHeight != targetNv12Height || inputSizeChanged) {
        ResetNv12Targets();
        if (useVideoProcessor) {
            const HRESULT processorHr = EnsureVideoProcessor(
                bgraDesc.Width, bgraDesc.Height, targetNv12Width, targetNv12Height);
            if (FAILED(processorHr)) {
                log_debug("BgraToNv12Converter: video processor setup failed. HRESULT: " +
                          util::to_hex_string(processorHr));
                return {nullptr, processorHr};
            }
        }

        D3D11_TEXTURE2D_DESC nv12Desc = {};
        nv12Desc.Width = targetNv12Width;
        nv12Desc.Height = targetNv12Height;
        nv12Desc.MipLevels = 1;
        nv12Desc.ArraySize = 1;
        nv12Desc.Format = DXGI_FORMAT_NV12;
        nv12Desc.SampleDesc.Count = 1;
        nv12Desc.Usage = D3D11_USAGE_DEFAULT;
        nv12Desc.BindFlags = useVideoProcessor
            ? (D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE)
            : (D3D11_BIND_UNORDERED_ACCESS | D3D11_BIND_SHADER_RESOURCE);

        for (auto& slot : m_nv12Slots) {
            HRESULT hr = m_device->CreateTexture2D(&nv12Desc, nullptr, slot.texture.put());
            if (FAILED(hr)) {
                LogConverterFailure("CreateTexture2D(NV12 conversion slot)", hr);
                ResetNv12Targets();
                return {nullptr, hr};
            }
            if (useVideoProcessor) {
                D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC outputViewDesc = {};
                outputViewDesc.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
                hr = m_videoDevice->CreateVideoProcessorOutputView(
                    slot.texture.get(), m_videoProcessorEnumerator.get(), &outputViewDesc,
                    slot.videoProcessorOutputView.put());
            } else {
                D3D11_UNORDERED_ACCESS_VIEW_DESC yDesc = {};
                yDesc.Format = DXGI_FORMAT_R8_UNORM;
                yDesc.ViewDimension = D3D11_UAV_DIMENSION_TEXTURE2D;
                hr = m_device->CreateUnorderedAccessView(slot.texture.get(), &yDesc, slot.yPlaneUav.put());
                if (SUCCEEDED(hr)) {
                    D3D11_UNORDERED_ACCESS_VIEW_DESC uvDesc = {};
                    uvDesc.Format = DXGI_FORMAT_R8G8_UNORM;
                    uvDesc.ViewDimension = D3D11_UAV_DIMENSION_TEXTURE2D;
                    hr = m_device->CreateUnorderedAccessView(slot.texture.get(), &uvDesc, slot.uvPlaneUav.put());
                }
            }
            if (FAILED(hr)) {
                LogConverterFailure(
                    useVideoProcessor ? "CreateVideoProcessorOutputView" : "CreateUnorderedAccessView(NV12 planes)",
                    hr);
                ResetNv12Targets();
                return {nullptr, hr};
            }

            if (m_encoderInputMode == EncoderInputMode::CopyToPlainTexture) {
                D3D11_TEXTURE2D_DESC encoderInputDesc = nv12Desc;
                encoderInputDesc.BindFlags = 0;
                hr = m_device->CreateTexture2D(&encoderInputDesc, nullptr, slot.encoderInputTexture.put());
                if (FAILED(hr)) {
                    LogConverterFailure("CreateTexture2D(plain encoder input)", hr);
                    ResetNv12Targets();
                    return {nullptr, hr};
                }
            }
        }
        m_previousOutputWidth = targetNv12Width;
        m_previousOutputHeight = targetNv12Height;
    }

    Nv12Slot& nv12Slot = m_nv12Slots[m_nextNv12Slot];
    m_nextNv12Slot = (m_nextNv12Slot + 1) % static_cast<uint32_t>(kNv12SlotCount);

    CachedBgraView* cacheEntry = nullptr;
    for (auto& entry : m_bgraViewCache) {
        if (entry.texture.get() == bgraTexture.get()) {
            cacheEntry = &entry;
            break;
        }
    }
    if (!cacheEntry) {
        cacheEntry = &m_bgraViewCache[m_nextBgraViewSlot];
        m_nextBgraViewSlot = (m_nextBgraViewSlot + 1) % static_cast<uint32_t>(kBgraViewCacheSize);
        *cacheEntry = {};
        cacheEntry->texture = bgraTexture;
    }

    if (useVideoProcessor && !cacheEntry->videoProcessorInputView) {
        D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC inputViewDesc = {};
        inputViewDesc.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
        const HRESULT hr = m_videoDevice->CreateVideoProcessorInputView(
            bgraTexture.get(), m_videoProcessorEnumerator.get(), &inputViewDesc,
            cacheEntry->videoProcessorInputView.put());
        if (FAILED(hr)) {
            LogConverterFailure("CreateVideoProcessorInputView", hr);
            cacheEntry->texture = nullptr;
            return {nullptr, hr};
        }
    } else if (!useVideoProcessor && !cacheEntry->shaderResourceView) {
        D3D11_SHADER_RESOURCE_VIEW_DESC shaderViewDesc = {};
        shaderViewDesc.Format = bgraDesc.Format;
        shaderViewDesc.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
        shaderViewDesc.Texture2D.MipLevels = 1;
        const HRESULT hr = m_device->CreateShaderResourceView(
            bgraTexture.get(), &shaderViewDesc, cacheEntry->shaderResourceView.put());
        if (FAILED(hr)) {
            LogConverterFailure("CreateShaderResourceView(BGRA input)", hr);
            cacheEntry->texture = nullptr;
            return {nullptr, hr};
        }
    }

    GpuTimingQuerySet* gpuTiming = nullptr;
    if (m_gpuTimingEnabled) {
        gpuTiming = &m_gpuTimingQueries[m_nextGpuTimingQuery];
        if (gpuTiming->inFlight) {
            D3D11_QUERY_DATA_TIMESTAMP_DISJOINT disjointData = {};
            UINT64 beginTicks = 0;
            UINT64 endTicks = 0;
            bool disjointReady = false;
            {
                auto context = m_contextGate->Lock();
                disjointReady = context->GetData(
                    gpuTiming->disjoint.get(), &disjointData, sizeof(disjointData),
                    D3D11_ASYNC_GETDATA_DONOTFLUSH) == S_OK;
                if (disjointReady && !disjointData.Disjoint && disjointData.Frequency > 0 &&
                    context->GetData(
                        gpuTiming->begin.get(), &beginTicks, sizeof(beginTicks),
                        D3D11_ASYNC_GETDATA_DONOTFLUSH) == S_OK &&
                    context->GetData(
                        gpuTiming->end.get(), &endTicks, sizeof(endTicks),
                        D3D11_ASYNC_GETDATA_DONOTFLUSH) == S_OK &&
                    endTicks >= beginTicks) {
                    CaptureMetrics::GetInstance().RecordGpuConvertGpu(
                        static_cast<double>(endTicks - beginTicks) * 1000.0 /
                        static_cast<double>(disjointData.Frequency));
                }
            }
            if (disjointReady) {
                gpuTiming->inFlight = false;
            } else {
                gpuTiming = nullptr;
            }
        }
        if (gpuTiming && !gpuTiming->disjoint) {
            D3D11_QUERY_DESC disjointDesc{D3D11_QUERY_TIMESTAMP_DISJOINT, 0};
            D3D11_QUERY_DESC timestampDesc{D3D11_QUERY_TIMESTAMP, 0};
            if (FAILED(m_device->CreateQuery(&disjointDesc, gpuTiming->disjoint.put())) ||
                FAILED(m_device->CreateQuery(&timestampDesc, gpuTiming->begin.put())) ||
                FAILED(m_device->CreateQuery(&timestampDesc, gpuTiming->end.put()))) {
                log_debug("BgraToNv12Converter: GPU timing query creation failed; disabling GPU timing.");
                m_gpuTimingEnabled = false;
                gpuTiming = nullptr;
            }
        }
    }

    bool conversionSucceeded = true;
    HRESULT conversionHr = S_OK;
    {
        auto context = m_contextGate->Lock();
        if (gpuTiming) {
            m_nextGpuTimingQuery = (m_nextGpuTimingQuery + 1) % static_cast<uint32_t>(kGpuTimingQueryCount);
            context->Begin(gpuTiming->disjoint.get());
            context->End(gpuTiming->begin.get());
        }

        if (useVideoProcessor) {
            D3D11_VIDEO_PROCESSOR_STREAM stream = {};
            stream.Enable = TRUE;
            stream.pInputSurface = cacheEntry->videoProcessorInputView.get();
            const HRESULT bltHr = m_videoContext->VideoProcessorBlt(
                m_videoProcessor.get(), nv12Slot.videoProcessorOutputView.get(), 0, 1, &stream);
            if (FAILED(bltHr)) {
                conversionSucceeded = false;
                conversionHr = bltHr;
                if (++m_videoProcessorBltFailureCount <= 5 || m_videoProcessorBltFailureCount % 300 == 0) {
                    log_debug("BgraToNv12Converter: VideoProcessorBlt failed. HRESULT: " +
                              util::to_hex_string(bltHr));
                }
            }
        } else {
            const bool exactSize = bgraDesc.Width == targetNv12Width && bgraDesc.Height == targetNv12Height;
            context->CSSetShader(exactSize ? m_exactSizeComputeShader.get() : m_computeShader.get(), nullptr, 0);
            ID3D11ShaderResourceView* shaderViews[] = {cacheEntry->shaderResourceView.get()};
            ID3D11SamplerState* samplers[] = {m_samplerState.get()};
            ID3D11UnorderedAccessView* outputViews[] = {nv12Slot.yPlaneUav.get(), nv12Slot.uvPlaneUav.get()};
            context->CSSetShaderResources(0, 1, shaderViews);
            context->CSSetSamplers(0, 1, samplers);
            context->CSSetUnorderedAccessViews(0, 2, outputViews, nullptr);
            context->Dispatch(
                (targetNv12Width / 2 + kThreadGroupSizeX - 1) / kThreadGroupSizeX,
                (targetNv12Height / 2 + kThreadGroupSizeY - 1) / kThreadGroupSizeY,
                1);
            ID3D11ShaderResourceView* nullShaderViews[] = {nullptr};
            ID3D11SamplerState* nullSamplers[] = {nullptr};
            ID3D11UnorderedAccessView* nullOutputViews[] = {nullptr, nullptr};
            context->CSSetShaderResources(0, 1, nullShaderViews);
            context->CSSetSamplers(0, 1, nullSamplers);
            context->CSSetUnorderedAccessViews(0, 2, nullOutputViews, nullptr);
            context->CSSetShader(nullptr, nullptr, 0);
        }

        if (gpuTiming) {
            context->End(gpuTiming->end.get());
            context->End(gpuTiming->disjoint.get());
            gpuTiming->inFlight = true;
        }
        if (conversionSucceeded && m_encoderInputMode == EncoderInputMode::CopyToPlainTexture) {
            context->CopyResource(nv12Slot.encoderInputTexture.get(), nv12Slot.texture.get());
        }
    }

    if (!conversionSucceeded) {
        return {nullptr, conversionHr};
    }
    ConvertResult result;
    result.surface = m_encoderInputMode == EncoderInputMode::CopyToPlainTexture
        ? nv12Slot.encoderInputTexture
        : nv12Slot.texture;
    return result;
}

void BgraToNv12Converter::ResetNv12Targets() {
    for (auto& slot : m_nv12Slots) {
        slot = {};
    }
    m_nextNv12Slot = 0;
    m_previousOutputWidth = 0;
    m_previousOutputHeight = 0;
}

void BgraToNv12Converter::ResetBgraViewCache() {
    for (auto& entry : m_bgraViewCache) {
        entry = {};
    }
    m_nextBgraViewSlot = 0;
}

void BgraToNv12Converter::ResetForResize() {
    ResetNv12Targets();
    ResetBgraViewCache();
    m_videoProcessor = nullptr;
    m_videoProcessorEnumerator = nullptr;
    m_videoProcessorInputWidth = 0;
    m_videoProcessorInputHeight = 0;
    m_videoProcessorOutputWidth = 0;
    m_videoProcessorOutputHeight = 0;
}

void BgraToNv12Converter::ReleaseResources() {
    ResetForResize();
    for (auto& query : m_gpuTimingQueries) {
        query = {};
    }
    m_nextGpuTimingQuery = 0;
    m_videoContext = nullptr;
    m_videoDevice = nullptr;
    m_samplerState = nullptr;
    m_exactSizeComputeShader = nullptr;
    m_computeShader = nullptr;
    m_contextGate.reset();
    m_device = nullptr;
}

#include "MediaFoundationDiagnostics.h"
#include "../util.h"
#include "../debug_log.h"
#include <mferror.h>
#include <wmcodecdsp.h>
#include <atlstr.h>
#include <propvarutil.h>
#include <propkey.h>
#include <sstream>
#include <iomanip>
#include <cstring>
#include <cctype>
#include <algorithm>
#include <utility>
#include <initializer_list>

namespace mfdiag {

std::string PropVariantToString(const PROPVARIANT& value);

struct GuidNameDescriptor {
    const GUID* guid;
    const char* name;
};

std::string GuidToString(REFGUID guid) {
    wchar_t guidBuffer[64] = {};
    const int written = StringFromGUID2(guid, guidBuffer, 64);
    if (written <= 0) {
        return "<guid-format-error>";
    }
    return std::string(CW2A(guidBuffer));
}

std::string LuidToString(const LUID& luid) {
    std::ostringstream oss;
    oss << "0x"
        << std::hex << std::setw(8) << std::setfill('0') << static_cast<uint32_t>(luid.HighPart)
        << ":0x"
        << std::hex << std::setw(8) << std::setfill('0') << luid.LowPart;
    return oss.str();
}

bool TryGetAttributeLuid(IMFAttributes* attributes, REFGUID key, LUID* luidOut, std::string* rawValueOut) {
    if (!attributes || !luidOut) {
        return false;
    }

    PROPVARIANT value;
    PropVariantInit(&value);
    const HRESULT hr = attributes->GetItem(key, &value);
    if (FAILED(hr)) {
        PropVariantClear(&value);
        return false;
    }

    if (rawValueOut) {
        *rawValueOut = PropVariantToString(value);
    }

    bool parsed = false;
    if (value.vt == VT_UI8) {
        const ULONGLONG packed = value.uhVal.QuadPart;
        luidOut->LowPart = static_cast<DWORD>(packed & 0xffffffffULL);
        luidOut->HighPart = static_cast<LONG>((packed >> 32) & 0xffffffffULL);
        parsed = true;
    } else if (value.vt == VT_BLOB && value.blob.cbSize == sizeof(LUID) && value.blob.pBlobData) {
        std::memcpy(luidOut, value.blob.pBlobData, sizeof(LUID));
        parsed = true;
    }

    PropVariantClear(&value);
    return parsed;
}

bool TryGetD3DDeviceAdapterInfo(ID3D11Device* device, LUID* adapterLuidOut, std::string* descriptionOut) {
    if (!device || !adapterLuidOut || !descriptionOut) {
        return false;
    }

    winrt::com_ptr<IDXGIDevice> dxgiDevice;
    if (FAILED(device->QueryInterface(IID_PPV_ARGS(dxgiDevice.put()))) || !dxgiDevice) {
        return false;
    }

    winrt::com_ptr<IDXGIAdapter> adapter;
    if (FAILED(dxgiDevice->GetAdapter(adapter.put())) || !adapter) {
        return false;
    }

    DXGI_ADAPTER_DESC adapterDesc = {};
    if (FAILED(adapter->GetDesc(&adapterDesc))) {
        return false;
    }

    *adapterLuidOut = adapterDesc.AdapterLuid;
    std::ostringstream oss;
    oss << CW2A(adapterDesc.Description)
        << " vendor=0x" << std::hex << adapterDesc.VendorId
        << " device=0x" << adapterDesc.DeviceId
        << " luid=" << LuidToString(adapterDesc.AdapterLuid);
    *descriptionOut = oss.str();
    return true;
}

const char* KnownMfAttributeName(REFGUID guid) {
    static const GuidNameDescriptor kKnownAttributes[] = {
        {&MF_TRANSFORM_ASYNC, "MF_TRANSFORM_ASYNC"},
        {&MF_TRANSFORM_ASYNC_UNLOCK, "MF_TRANSFORM_ASYNC_UNLOCK"},
        {&MF_SA_D3D11_AWARE, "MF_SA_D3D11_AWARE"},
#ifdef MF_SA_D3D12_AWARE
        {&MF_SA_D3D12_AWARE, "MF_SA_D3D12_AWARE"},
#endif
        {&MF_MT_MAJOR_TYPE, "MF_MT_MAJOR_TYPE"},
        {&MF_MT_SUBTYPE, "MF_MT_SUBTYPE"},
        {&MF_MT_FRAME_SIZE, "MF_MT_FRAME_SIZE"},
        {&MF_MT_FRAME_RATE, "MF_MT_FRAME_RATE"},
        {&MF_MT_INTERLACE_MODE, "MF_MT_INTERLACE_MODE"},
        {&MF_MT_AVG_BITRATE, "MF_MT_AVG_BITRATE"},
        {&MF_MT_MPEG2_PROFILE, "MF_MT_MPEG2_PROFILE"},
        {&MF_MT_PIXEL_ASPECT_RATIO, "MF_MT_PIXEL_ASPECT_RATIO"},
        {&MF_LOW_LATENCY, "MF_LOW_LATENCY"},
        {&MF_MT_IN_BAND_PARAMETER_SET, "MF_MT_IN_BAND_PARAMETER_SET"},
        {&MF_NALU_LENGTH_SET, "MF_NALU_LENGTH_SET"},
#ifdef MF_MT_H264_SUPPORTED_RATE_CONTROL_MODES
        {&MF_MT_H264_SUPPORTED_RATE_CONTROL_MODES, "MF_MT_H264_SUPPORTED_RATE_CONTROL_MODES"},
#endif
#ifdef MF_MT_H264_SIMULCAST_SUPPORT
        {&MF_MT_H264_SIMULCAST_SUPPORT, "MF_MT_H264_SIMULCAST_SUPPORT"},
#endif
#ifdef MF_MT_H264_SVC_CAPABILITIES
        {&MF_MT_H264_SVC_CAPABILITIES, "MF_MT_H264_SVC_CAPABILITIES"},
#endif
#ifdef MF_MT_D3D_RESOURCE_VERSION
        {&MF_MT_D3D_RESOURCE_VERSION, "MF_MT_D3D_RESOURCE_VERSION"},
#endif
        {&MFT_ENCODER_SUPPORTS_CONFIG_EVENT, "MFT_ENCODER_SUPPORTS_CONFIG_EVENT"},
        {&MFT_SUPPORT_DYNAMIC_FORMAT_CHANGE, "MFT_SUPPORT_DYNAMIC_FORMAT_CHANGE"},
        {&MFT_SUPPORT_3DVIDEO, "MFT_SUPPORT_3DVIDEO"},
        {&MFT_TRANSFORM_CLSID_Attribute, "MFT_TRANSFORM_CLSID_Attribute"},
        {&MFT_INPUT_TYPES_Attributes, "MFT_INPUT_TYPES_Attributes"},
        {&MFT_OUTPUT_TYPES_Attributes, "MFT_OUTPUT_TYPES_Attributes"},
        {&MFT_ENUM_HARDWARE_URL_Attribute, "MFT_ENUM_HARDWARE_URL_Attribute"},
        {&MFT_FRIENDLY_NAME_Attribute, "MFT_FRIENDLY_NAME_Attribute"},
        {&MFT_CODEC_MERIT_Attribute, "MFT_CODEC_MERIT_Attribute"},
        {&MFT_ENUM_HARDWARE_VENDOR_ID_Attribute, "MFT_ENUM_HARDWARE_VENDOR_ID_Attribute"},
        {&MFT_ENUM_ADAPTER_LUID, "MFT_ENUM_ADAPTER_LUID"},
        {&MFT_GFX_DRIVER_VERSION_ID_Attribute, "MFT_GFX_DRIVER_VERSION_ID_Attribute"},
        {&MFT_PREFERRED_OUTPUTTYPE_Attribute, "MFT_PREFERRED_OUTPUTTYPE_Attribute"},
        {&MFT_PREFERRED_ENCODER_PROFILE, "MFT_PREFERRED_ENCODER_PROFILE"},
        {&MF_VIDEO_MAX_MB_PER_SEC, "MF_VIDEO_MAX_MB_PER_SEC"},
        {&MF_SA_MINIMUM_OUTPUT_SAMPLE_COUNT, "MF_SA_MINIMUM_OUTPUT_SAMPLE_COUNT"},
        {&MF_SA_MINIMUM_OUTPUT_SAMPLE_COUNT_PROGRESSIVE, "MF_SA_MINIMUM_OUTPUT_SAMPLE_COUNT_PROGRESSIVE"},
        {&MF_SA_REQUIRED_SAMPLE_COUNT_PROGRESSIVE, "MF_SA_REQUIRED_SAMPLE_COUNT_PROGRESSIVE"},
    };

    for (const GuidNameDescriptor& entry : kKnownAttributes) {
        if (IsEqualGUID(*entry.guid, guid)) {
            return entry.name;
        }
    }
    return nullptr;
}

const char* KnownMfGuidValueName(REFGUID guid) {
    static const GuidNameDescriptor kKnownValues[] = {
        {&MFMediaType_Video, "MFMediaType_Video"},
        {&MFMediaType_Audio, "MFMediaType_Audio"},
        {&MFVideoFormat_H264, "MFVideoFormat_H264"},
        {&MFVideoFormat_NV12, "MFVideoFormat_NV12"},
        {&MFVideoFormat_P010, "MFVideoFormat_P010"},
        {&MFVideoFormat_P016, "MFVideoFormat_P016"},
        {&MFVideoFormat_YUY2, "MFVideoFormat_YUY2"},
        {&MFVideoFormat_IYUV, "MFVideoFormat_IYUV"},
        {&MFVideoFormat_YV12, "MFVideoFormat_YV12"},
        {&MFVideoFormat_RGB32, "MFVideoFormat_RGB32"},
        {&MFVideoFormat_ARGB32, "MFVideoFormat_ARGB32"},
        {&MFVideoFormat_AYUV, "MFVideoFormat_AYUV"},
    };

    for (const GuidNameDescriptor& entry : kKnownValues) {
        if (IsEqualGUID(*entry.guid, guid)) {
            return entry.name;
        }
    }
    return nullptr;
}

std::string GuidValueToString(REFGUID guid) {
    const char* knownName = KnownMfGuidValueName(guid);
    if (knownName) {
        return knownName;
    }
    return GuidToString(guid);
}

std::string NormalizeAsciiLower(std::string value) {
    for (char& ch : value) {
        ch = static_cast<char>(std::tolower(static_cast<unsigned char>(ch)));
    }
    return value;
}

std::string DetectEncoderVendor(const std::string& encoderName) {
    const std::string lowered = NormalizeAsciiLower(encoderName);
    if (lowered.find("nvidia") != std::string::npos) {
        return "nvidia";
    }
    if (lowered.find("intel") != std::string::npos) {
        return "intel";
    }
    if (lowered.find("amd") != std::string::npos ||
        lowered.find("advanced micro devices") != std::string::npos) {
        return "amd";
    }
    if (lowered.find("microsoft") != std::string::npos) {
        return "microsoft";
    }
    return "unknown";
}

std::string DescribeMediaTypeSummary(IMFMediaType* mediaType) {
    if (!mediaType) {
        return "<null>";
    }

    std::ostringstream oss;
    GUID subtype = GUID_NULL;
    if (SUCCEEDED(mediaType->GetGUID(MF_MT_SUBTYPE, &subtype))) {
        oss << GuidValueToString(subtype);
    } else {
        oss << "?";
    }

    UINT32 width = 0;
    UINT32 height = 0;
    if (SUCCEEDED(MFGetAttributeSize(mediaType, MF_MT_FRAME_SIZE, &width, &height))) {
        oss << " " << width << "x" << height;
    }

    UINT32 fpsNum = 0;
    UINT32 fpsDen = 0;
    if (SUCCEEDED(MFGetAttributeRatio(mediaType, MF_MT_FRAME_RATE, &fpsNum, &fpsDen)) && fpsDen > 0) {
        oss << " @";
        if ((fpsNum % fpsDen) == 0) {
            oss << (fpsNum / fpsDen);
        } else {
            std::ostringstream fps;
            fps << std::fixed << std::setprecision(2)
                << (static_cast<double>(fpsNum) / static_cast<double>(fpsDen));
            oss << fps.str();
        }
    }

    UINT32 d3d11Aware = 0;
    if (SUCCEEDED(mediaType->GetUINT32(MF_SA_D3D11_AWARE, &d3d11Aware))) {
        oss << " d3d11=" << (d3d11Aware ? "1" : "0");
    }

    UINT32 stride = 0;
    const HRESULT strideHr = mediaType->GetUINT32(MF_MT_DEFAULT_STRIDE, &stride);
    if (SUCCEEDED(strideHr)) {
        oss << " stride=" << stride;
    } else if (strideHr == MF_E_ATTRIBUTENOTFOUND) {
        oss << " stride=omitted";
    }

    UINT32 lowLatency = 0;
    if (SUCCEEDED(mediaType->GetUINT32(MF_LOW_LATENCY, &lowLatency))) {
        oss << " lowLatency=" << (lowLatency ? "1" : "0");
    }

    return oss.str();
}

std::string DescribeMftTypeAttributeBlob(const BYTE* data, ULONG size) {
    if (!data || size == 0) {
        return "<empty-type-list>";
    }
    if ((size % (sizeof(GUID) * 2)) != 0) {
        return "<type-list " + std::to_string(size) + " bytes>";
    }

    const size_t pairCount = size / (sizeof(GUID) * 2);
    std::ostringstream oss;
    oss << "<type-list " << pairCount << " pairs:";
    for (size_t i = 0; i < pairCount; ++i) {
        GUID major = GUID_NULL;
        GUID subtype = GUID_NULL;
        std::memcpy(&major, data + (i * sizeof(GUID) * 2), sizeof(GUID));
        std::memcpy(&subtype, data + (i * sizeof(GUID) * 2) + sizeof(GUID), sizeof(GUID));
        oss << " [" << i
            << " major=" << GuidValueToString(major)
            << " subtype=" << GuidValueToString(subtype)
            << "]";
    }
    oss << ">";
    return oss.str();
}

std::string PropVariantToString(const PROPVARIANT& value) {
    switch (value.vt) {
        case VT_EMPTY:
            return "<empty>";
        case VT_NULL:
            return "<null>";
        case VT_BOOL:
            return value.boolVal == VARIANT_TRUE ? "TRUE" : "FALSE";
        case VT_UI1:
            return std::to_string(value.bVal);
        case VT_I2:
            return std::to_string(value.iVal);
        case VT_UI2:
            return std::to_string(value.uiVal);
        case VT_I4:
        case VT_INT:
            return std::to_string(value.lVal);
        case VT_UI4:
        case VT_UINT:
            return std::to_string(value.ulVal);
        case VT_I8:
            return std::to_string(value.hVal.QuadPart);
        case VT_UI8:
            return std::to_string(value.uhVal.QuadPart);
        case VT_LPWSTR:
            return value.pwszVal ? std::string(CW2A(value.pwszVal)) : std::string("<null-lpwstr>");
        case VT_CLSID:
            return value.puuid ? GuidToString(*value.puuid) : std::string("<null-clsid>");
        case VT_BLOB:
            return "<blob " + std::to_string(value.blob.cbSize) + " bytes>";
        case (VT_VECTOR | VT_UI1):
            return "<byte-vector " + std::to_string(value.caub.cElems) + " bytes>";
        case VT_UNKNOWN: {
            std::ostringstream oss;
            oss << "<IUnknown " << value.punkVal << ">";
            return oss.str();
        }
        default: {
            std::ostringstream oss;
            oss << "<propvt=0x" << std::hex << static_cast<unsigned int>(value.vt) << ">";
            return oss.str();
        }
    }
}

std::string VariantToString(const VARIANT& value) {
    switch (value.vt) {
        case VT_EMPTY:
            return "<empty>";
        case VT_NULL:
            return "<null>";
        case VT_BOOL:
            return value.boolVal == VARIANT_TRUE ? "TRUE" : "FALSE";
        case VT_UI1:
            return std::to_string(value.bVal);
        case VT_I2:
            return std::to_string(value.iVal);
        case VT_UI2:
            return std::to_string(value.uiVal);
        case VT_I4:
        case VT_INT:
            return std::to_string(value.lVal);
        case VT_UI4:
        case VT_UINT:
            return std::to_string(value.ulVal);
        case VT_I8:
            return std::to_string(value.llVal);
        case VT_UI8:
            return std::to_string(value.ullVal);
        case VT_R4:
            return std::to_string(value.fltVal);
        case VT_R8:
            return std::to_string(value.dblVal);
        case VT_BSTR:
            return value.bstrVal ? std::string(CW2A(value.bstrVal)) : std::string("<null-bstr>");
        default: {
            std::ostringstream oss;
            oss << "<vt=0x" << std::hex << static_cast<unsigned int>(value.vt) << ">";
            return oss.str();
        }
    }
}

std::string PackedRatioToString(ULONGLONG packedValue) {
    const UINT32 numerator = static_cast<UINT32>(packedValue >> 32);
    const UINT32 denominator = static_cast<UINT32>(packedValue & 0xffffffffULL);
    if (denominator == 0) {
        return std::to_string(numerator) + "/0";
    }

    std::ostringstream oss;
    oss << numerator << "/" << denominator;
    if (numerator > 0) {
        oss << " (~" << std::fixed << std::setprecision(1)
            << (static_cast<double>(numerator) / static_cast<double>(denominator))
            << " fps)";
    }
    return oss.str();
}

void LogCodecRuntimeStat(ICodecAPI* codecApi, const CodecPropertyDescriptor& property, const char* stage) {
    if (!codecApi) {
        return;
    }

    const HRESULT supportedHr = codecApi->IsSupported(property.guid);
    const bool isSupported = SUCCEEDED(supportedHr) && supportedHr != S_FALSE;
    log_debug(
        std::string("ICodecAPI runtime[") + stage + "]: " + property.name +
        " supported=" + (isSupported ? "yes" : "no") +
        " isSupportedHr=" + util::to_hex_string(supportedHr)
    );
    if (!isSupported) {
        return;
    }

    VARIANT currentValue;
    VariantInit(&currentValue);
    const HRESULT currentHr = codecApi->GetValue(property.guid, &currentValue);
    if (SUCCEEDED(currentHr)) {
        std::string valueText = VariantToString(currentValue);
        if (currentValue.vt == VT_UI8) {
            valueText += " decoded=" + PackedRatioToString(currentValue.ullVal);
        }
        log_debug(
            std::string("ICodecAPI runtime[") + stage + "]: " + property.name +
            " current=" + valueText
        );
    } else {
        log_debug(
            std::string("ICodecAPI runtime[") + stage + "]: " + property.name +
            " current unavailable. HR: " + util::to_hex_string(currentHr)
        );
    }
    VariantClear(&currentValue);
}

void LogMftUInt32Attribute(IMFAttributes* attributes, const GUID& attribute, const char* attributeName, const char* stage) {
    if (!attributes) {
        return;
    }

    UINT32 value = 0;
    const HRESULT hr = attributes->GetUINT32(attribute, &value);
    if (SUCCEEDED(hr)) {
        log_debug(
            std::string("MFT attr[") + stage + "]: " + attributeName +
            "=" + std::to_string(value)
        );
    } else {
        log_debug(
            std::string("MFT attr[") + stage + "]: " + attributeName +
            " unavailable. HR: " + util::to_hex_string(hr)
        );
    }
}

void LogMftAttributeValue(IMFAttributes* attributes, const GUID& attribute, const char* attributeName, const char* stage) {
    if (!attributes) {
        return;
    }

    PROPVARIANT value;
    PropVariantInit(&value);
    const HRESULT hr = attributes->GetItem(attribute, &value);
    if (SUCCEEDED(hr)) {
        log_debug(
            std::string("MFT attr[") + stage + "]: " + attributeName +
            "=" + PropVariantToString(value)
        );
    } else {
        log_debug(
            std::string("MFT attr[") + stage + "]: " + attributeName +
            " unavailable. HR: " + util::to_hex_string(hr)
        );
    }
    PropVariantClear(&value);
}

void DumpTargetedH264FeatureAttributes(IMFAttributes* attributes, const char* stage) {
    if (!attributes) {
        return;
    }

    log_debug(std::string("MFT attr[") + stage + "]: dumping targeted H264 capability attributes.");
    LogMftUInt32Attribute(attributes, MF_MT_AVG_BITRATE, "MF_MT_AVG_BITRATE", stage);
    LogMftUInt32Attribute(attributes, MF_MT_MPEG2_PROFILE, "MF_MT_MPEG2_PROFILE", stage);

#ifdef MF_MT_H264_SUPPORTED_RATE_CONTROL_MODES
    LogMftAttributeValue(attributes, MF_MT_H264_SUPPORTED_RATE_CONTROL_MODES, "MF_MT_H264_SUPPORTED_RATE_CONTROL_MODES", stage);
#endif
#ifdef MF_MT_H264_SIMULCAST_SUPPORT
    LogMftAttributeValue(attributes, MF_MT_H264_SIMULCAST_SUPPORT, "MF_MT_H264_SIMULCAST_SUPPORT", stage);
#endif
#ifdef MF_MT_H264_SVC_CAPABILITIES
    LogMftAttributeValue(attributes, MF_MT_H264_SVC_CAPABILITIES, "MF_MT_H264_SVC_CAPABILITIES", stage);
#endif
}

void DumpMfAttributesImpl(IMFAttributes* attributes, const std::string& stage) {
    if (!attributes) {
        log_debug("MFT attr dump[" + stage + "]: attributes pointer is null.");
        return;
    }

    UINT32 count = 0;
    const HRESULT countHr = attributes->GetCount(&count);
    if (FAILED(countHr)) {
        log_debug("MFT attr dump[" + stage + "]: GetCount failed. HR: " + util::to_hex_string(countHr));
        return;
    }

    log_debug("MFT attr dump[" + stage + "]: count=" + std::to_string(count));
    for (UINT32 i = 0; i < count; ++i) {
        GUID key = GUID_NULL;
        PROPVARIANT value;
        PropVariantInit(&value);
        const HRESULT itemHr = attributes->GetItemByIndex(i, &key, &value);
        if (FAILED(itemHr)) {
            log_debug(
                "MFT attr dump[" + stage + "]: index=" + std::to_string(i) +
                " GetItemByIndex failed. HR: " + util::to_hex_string(itemHr)
            );
            continue;
        }

        const char* knownName = KnownMfAttributeName(key);
        const std::string keyName = knownName ? knownName : "<unknown>";
        std::string valueString = PropVariantToString(value);
        if ((IsEqualGUID(key, MFT_INPUT_TYPES_Attributes) || IsEqualGUID(key, MFT_OUTPUT_TYPES_Attributes)) &&
            value.vt == (VT_VECTOR | VT_UI1)) {
            valueString = DescribeMftTypeAttributeBlob(value.caub.pElems, value.caub.cElems);
        }
        log_debug(
            "MFT attr dump[" + stage + "]: index=" + std::to_string(i) +
            " key=" + keyName +
            " guid=" + GuidToString(key) +
            " value=" + valueString
        );
        PropVariantClear(&value);
    }
}

void DumpAvailableMediaTypes(IMFTransform* mft, DWORD streamId, bool outputTypes, const std::string& stage, UINT32 maxTypes) {
    if (!mft) {
        log_debug("Media type dump[" + stage + "]: MFT pointer is null.");
        return;
    }

    for (UINT32 typeIndex = 0; typeIndex < maxTypes; ++typeIndex) {
        winrt::com_ptr<IMFMediaType> mediaType;
        const HRESULT hr = outputTypes
            ? mft->GetOutputAvailableType(streamId, typeIndex, mediaType.put())
            : mft->GetInputAvailableType(streamId, typeIndex, mediaType.put());
        if (hr == MF_E_NO_MORE_TYPES) {
            log_debug("Media type dump[" + stage + "]: no more " + std::string(outputTypes ? "output" : "input") + " types at index " + std::to_string(typeIndex) + ".");
            return;
        }
        if (FAILED(hr)) {
            log_debug(
                "Media type dump[" + stage + "]: failed to get " +
                std::string(outputTypes ? "output" : "input") +
                " type at index " + std::to_string(typeIndex) +
                ". HR: " + util::to_hex_string(hr)
            );
            return;
        }

        DumpMfAttributesImpl(mediaType.get(), stage + "[" + std::to_string(typeIndex) + "]");
    }
}

std::string DescribeMftFlagSet(
    DWORD flags,
    const std::initializer_list<std::pair<DWORD, const char*>>& descriptors) {
    std::ostringstream oss;
    bool first = true;
    for (const auto& descriptor : descriptors) {
        if ((flags & descriptor.first) == 0) {
            continue;
        }
        if (!first) {
            oss << "|";
        }
        oss << descriptor.second;
        first = false;
    }
    if (first) {
        oss << "0";
    }
    return oss.str();
}

std::string DescribeInputStreamFlags(DWORD flags) {
    return DescribeMftFlagSet(flags, {
        {MFT_INPUT_STREAM_WHOLE_SAMPLES, "WHOLE_SAMPLES"},
        {MFT_INPUT_STREAM_SINGLE_SAMPLE_PER_BUFFER, "SINGLE_SAMPLE_PER_BUFFER"},
        {MFT_INPUT_STREAM_FIXED_SAMPLE_SIZE, "FIXED_SAMPLE_SIZE"},
        {MFT_INPUT_STREAM_HOLDS_BUFFERS, "HOLDS_BUFFERS"},
        {MFT_INPUT_STREAM_DOES_NOT_ADDREF, "DOES_NOT_ADDREF"},
        {MFT_INPUT_STREAM_REMOVABLE, "REMOVABLE"},
        {MFT_INPUT_STREAM_OPTIONAL, "OPTIONAL"},
        {MFT_INPUT_STREAM_PROCESSES_IN_PLACE, "PROCESSES_IN_PLACE"},
    });
}

std::string DescribeOutputStreamFlags(DWORD flags) {
    return DescribeMftFlagSet(flags, {
        {MFT_OUTPUT_STREAM_WHOLE_SAMPLES, "WHOLE_SAMPLES"},
        {MFT_OUTPUT_STREAM_SINGLE_SAMPLE_PER_BUFFER, "SINGLE_SAMPLE_PER_BUFFER"},
        {MFT_OUTPUT_STREAM_FIXED_SAMPLE_SIZE, "FIXED_SAMPLE_SIZE"},
        {MFT_OUTPUT_STREAM_DISCARDABLE, "DISCARDABLE"},
        {MFT_OUTPUT_STREAM_OPTIONAL, "OPTIONAL"},
        {MFT_OUTPUT_STREAM_PROVIDES_SAMPLES, "PROVIDES_SAMPLES"},
        {MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES, "CAN_PROVIDE_SAMPLES"},
        {MFT_OUTPUT_STREAM_LAZY_READ, "LAZY_READ"},
    });
}

void DumpTransformStreamShape(IMFTransform* transform, const std::string& stage) {
    if (!transform) {
        log_debug("MFT stream shape[" + stage + "]: transform pointer is null.");
        return;
    }

    DWORD inputMinimum = 0;
    DWORD inputMaximum = 0;
    DWORD outputMinimum = 0;
    DWORD outputMaximum = 0;
    const HRESULT limitsHr = transform->GetStreamLimits(
        &inputMinimum,
        &inputMaximum,
        &outputMinimum,
        &outputMaximum
    );
    if (SUCCEEDED(limitsHr)) {
        log_debug(
            "MFT stream shape[" + stage + "]: limits inputs=" +
            std::to_string(inputMinimum) + ".." + std::to_string(inputMaximum) +
            " outputs=" + std::to_string(outputMinimum) + ".." + std::to_string(outputMaximum)
        );
    } else {
        log_debug("MFT stream shape[" + stage + "]: GetStreamLimits failed. HR: " + util::to_hex_string(limitsHr));
    }

    DWORD inputCount = 0;
    DWORD outputCount = 0;
    const HRESULT countHr = transform->GetStreamCount(&inputCount, &outputCount);
    if (FAILED(countHr)) {
        log_debug("MFT stream shape[" + stage + "]: GetStreamCount failed. HR: " + util::to_hex_string(countHr));
        return;
    }

    log_debug(
        "MFT stream shape[" + stage + "]: count inputs=" +
        std::to_string(inputCount) + " outputs=" + std::to_string(outputCount)
    );

    constexpr DWORD kMaxStreamsToLog = 4;
    const DWORD inputIdsToLog = std::min<DWORD>(inputCount, kMaxStreamsToLog);
    const DWORD outputIdsToLog = std::min<DWORD>(outputCount, kMaxStreamsToLog);
    std::vector<DWORD> inputIds(inputIdsToLog);
    std::vector<DWORD> outputIds(outputIdsToLog);
    bool haveExplicitIds = false;

    if (inputIdsToLog > 0 || outputIdsToLog > 0) {
        const HRESULT streamIdsHr = transform->GetStreamIDs(
            inputIdsToLog,
            inputIdsToLog ? inputIds.data() : nullptr,
            outputIdsToLog,
            outputIdsToLog ? outputIds.data() : nullptr
        );
        if (SUCCEEDED(streamIdsHr)) {
            haveExplicitIds = true;
            auto idsToString = [](const std::vector<DWORD>& ids) {
                std::ostringstream oss;
                oss << "[";
                for (size_t i = 0; i < ids.size(); ++i) {
                    if (i != 0) {
                        oss << ",";
                    }
                    oss << ids[i];
                }
                oss << "]";
                return oss.str();
            };
            log_debug(
                "MFT stream shape[" + stage + "]: GetStreamIDs inputs=" +
                idsToString(inputIds) + " outputs=" + idsToString(outputIds)
            );
        } else {
            log_debug(
                "MFT stream shape[" + stage + "]: GetStreamIDs unavailable. HR: " +
                util::to_hex_string(streamIdsHr) +
                ". Assuming contiguous IDs starting at 0."
            );
            for (DWORD i = 0; i < inputIdsToLog; ++i) {
                inputIds[i] = i;
            }
            for (DWORD i = 0; i < outputIdsToLog; ++i) {
                outputIds[i] = i;
            }
        }
    }

    if (inputCount > kMaxStreamsToLog || outputCount > kMaxStreamsToLog) {
        log_debug(
            "MFT stream shape[" + stage + "]: logging only the first " +
            std::to_string(kMaxStreamsToLog) + " input/output stream descriptors."
        );
    }

    for (DWORD i = 0; i < inputIdsToLog; ++i) {
        const DWORD streamId = haveExplicitIds ? inputIds[i] : i;
        MFT_INPUT_STREAM_INFO info = {};
        const HRESULT infoHr = transform->GetInputStreamInfo(streamId, &info);
        if (SUCCEEDED(infoHr)) {
            log_debug(
                "MFT stream shape[" + stage + "]: input[" + std::to_string(streamId) +
                "] size=" + std::to_string(info.cbSize) +
                " maxLookahead=" + std::to_string(info.cbMaxLookahead) +
                " alignment=" + std::to_string(info.cbAlignment) +
                " flags=" + DescribeInputStreamFlags(info.dwFlags) +
                " raw=0x" + util::to_hex_string(static_cast<HRESULT>(info.dwFlags)).substr(2)
            );
        } else {
            log_debug(
                "MFT stream shape[" + stage + "]: GetInputStreamInfo(" +
                std::to_string(streamId) + ") failed. HR: " + util::to_hex_string(infoHr)
            );
        }
    }

    for (DWORD i = 0; i < outputIdsToLog; ++i) {
        const DWORD streamId = haveExplicitIds ? outputIds[i] : i;
        MFT_OUTPUT_STREAM_INFO info = {};
        const HRESULT infoHr = transform->GetOutputStreamInfo(streamId, &info);
        if (SUCCEEDED(infoHr)) {
            log_debug(
                "MFT stream shape[" + stage + "]: output[" + std::to_string(streamId) +
                "] size=" + std::to_string(info.cbSize) +
                " alignment=" + std::to_string(info.cbAlignment) +
                " flags=" + DescribeOutputStreamFlags(info.dwFlags) +
                " raw=0x" + util::to_hex_string(static_cast<HRESULT>(info.dwFlags)).substr(2)
            );
        } else {
            log_debug(
                "MFT stream shape[" + stage + "]: GetOutputStreamInfo(" +
                std::to_string(streamId) + ") failed. HR: " + util::to_hex_string(infoHr)
            );
        }
    }
}

HRESULT SetCodecUInt32Property(ICodecAPI* codecApi, const GUID& property, uint32_t value, const char* propertyName, const char* stage) {
    if (!codecApi) {
        return E_POINTER;
    }

    const HRESULT supportedHr = codecApi->IsSupported(&property);
    if (FAILED(supportedHr) || supportedHr == S_FALSE) {
        log_debug(
            std::string("ICodecAPI set[") + stage + "]: " + propertyName +
            " unsupported. isSupportedHr=" + util::to_hex_string(supportedHr)
        );
        return supportedHr;
    }

    VARIANT variant;
    VariantInit(&variant);
    variant.vt = VT_UI4;
    variant.ulVal = value;

    const HRESULT setHr = codecApi->SetValue(&property, &variant);
    log_debug(
        std::string("ICodecAPI set[") + stage + "]: " + propertyName +
        "=" + std::to_string(value) +
        " setHr=" + util::to_hex_string(setHr)
    );

    VARIANT currentValue;
    VariantInit(&currentValue);
    const HRESULT currentHr = codecApi->GetValue(&property, &currentValue);
    if (SUCCEEDED(currentHr)) {
        log_debug(
            std::string("ICodecAPI set[") + stage + "]: " + propertyName +
            " currentAfterSet=" + VariantToString(currentValue)
        );
    } else {
        log_debug(
            std::string("ICodecAPI set[") + stage + "]: " + propertyName +
            " currentAfterSet unavailable. HR: " + util::to_hex_string(currentHr)
        );
    }
    VariantClear(&currentValue);

    return setHr;
}

}  // namespace mfdiag


#pragma once
#include <mfidl.h>     // IMFAttributes, IMFMediaType, IMFTransform
#include <mfapi.h>
#include <strmif.h>    // ICodecAPI (not declared by codecapi.h)
#include <codecapi.h>  // CODECAPI_* property GUIDs
#include <d3d11.h>     // ID3D11Device
#include <winrt/base.h>
#include <cstdint>
#include <string>
#include <vector>

namespace mfdiag {

struct CodecPropertyDescriptor {
    const GUID* guid;
    const char* name;
};

std::string GuidToString(REFGUID guid);
std::string LuidToString(const LUID& luid);
bool TryGetAttributeLuid(IMFAttributes* attributes, REFGUID key, LUID* luidOut, std::string* rawValueOut = nullptr);
bool TryGetD3DDeviceAdapterInfo(ID3D11Device* device, LUID* adapterLuidOut, std::string* descriptionOut);
std::string NormalizeAsciiLower(std::string value);
std::string DetectEncoderVendor(const std::string& encoderName);
std::string DescribeMediaTypeSummary(IMFMediaType* mediaType);
std::string PackedRatioToString(ULONGLONG packedValue);
void LogCodecRuntimeStat(ICodecAPI* codecApi, const CodecPropertyDescriptor& property, const char* stage);
void LogMftUInt32Attribute(IMFAttributes* attributes, const GUID& attribute, const char* attributeName, const char* stage);
void DumpTargetedH264FeatureAttributes(IMFAttributes* attributes, const char* stage);
void DumpMfAttributesImpl(IMFAttributes* attributes, const std::string& stage);
void DumpAvailableMediaTypes(IMFTransform* mft, DWORD streamId, bool outputTypes, const std::string& stage, UINT32 maxTypes = 8);
void DumpTransformStreamShape(IMFTransform* transform, const std::string& stage);
HRESULT SetCodecUInt32Property(ICodecAPI* codecApi, const GUID& property, uint32_t value, const char* propertyName, const char* stage);

}  // namespace mfdiag


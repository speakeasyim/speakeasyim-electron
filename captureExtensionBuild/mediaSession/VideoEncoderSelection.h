#pragma once

#include <mfidl.h>
#include <mfobjects.h>
#include <mfapi.h>
#include <d3d11.h>
#include <winrt/base.h>
#include <cstdint>
#include <optional>
#include <string>

namespace mediaSession {
namespace encoderSelection {

// Pure: reads MFT_FRIENDLY_NAME_Attribute off an activate.
std::string GetActivateFriendlyName(IMFActivate* activate);

// Pure: MFTEnumEx SW-only enumeration, picks Microsoft H.264 > generic non-D3D11 > any.
HRESULT SelectSoftwareVideoEncoderActivate(
    winrt::com_ptr<IMFActivate>& activate,
    std::string& friendlyName);

// Reads the D3D adapter LUID from d3dDevice (may be null) to bind MFTEnum2; falls back to MFTEnumEx.
HRESULT SelectNamedVideoEncoderActivate(
    ID3D11Device* d3dDevice,
    const std::string& friendlyName,
    winrt::com_ptr<IMFActivate>& activate,
    bool skipAdapterBoundHardwareEnumeration = false);

// Injected policy read out of the manager's m_* by the caller (no hidden this).
struct PrimaryEncoderSelectionParams {
    ID3D11Device* d3dDevice = nullptr;  // m_d3dDevice.get() (read-only adapter query)
    bool liveTopologyRebuild = false;  // local
    std::string previousVideoEncoderFriendlyName;
};

struct PrimaryEncoderSelectionResult {
    winrt::com_ptr<IMFTransform> transform;  // -> m_pVideoEncoderMFT
    winrt::com_ptr<IMFActivate> activate;  // -> m_selectedVideoEncoderActivate
    std::string friendlyName;  // -> local selectedVideoEncoderFriendlyName
    bool isD3D11Aware = false;
    bool found = false;
    std::string selectionLogTag;  // stage tag for LogVideoEncoderAdapterBinding, empty if none
};

// Runs the four adapter-bound-first selection passes; on live rebuilds the named activate is only a fallback.
HRESULT SelectPrimaryVideoEncoder(
    const PrimaryEncoderSelectionParams& params,
    PrimaryEncoderSelectionResult& result);

}  // namespace encoderSelection
}  // namespace mediaSession

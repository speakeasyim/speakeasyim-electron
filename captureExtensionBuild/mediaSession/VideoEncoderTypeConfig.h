#pragma once
#include <mfidl.h>     // IMFMediaType
#include <mfapi.h>     // MF attribute GUIDs / MFSetAttribute*
#include <guiddef.h>   // GUID
#include <optional>

namespace mediaSession {

// Member-derived inputs for the H.264 output media type. Callers populate every
// field from MediaSessionManager members (mapping in the .cpp callsite helper).
struct H264EncoderTypeConfig {
    UINT   width;
    UINT   height;
    UINT32 fps;
    UINT32 bitrate;
    UINT32 maxBitrate;
    UINT32 qualityPreset;
    UINT32 h264Profile;                 // m_h264Profile
    UINT32 bFrames;                     // m_bFrames
    bool   enableCABAC;                 // m_enableCABAC
    bool   lowLatencyMode;              // m_lowLatencyMode
    float  peakBitrateRatio;            // m_peakBitrateRatio
};

HRESULT ConfigureVideoSize(IMFMediaType* pType, UINT width, UINT height);
HRESULT ConfigureVideoFrameRate(IMFMediaType* pType, UINT32 fps);
HRESULT ConfigureCommonVideoType(IMFMediaType* pType, const GUID& subtype,
                                 UINT width, UINT height, UINT32 fps, bool omitNv12Stride);
HRESULT ConfigureVideoEncoderType(IMFMediaType* pType, const H264EncoderTypeConfig& cfg);
HRESULT ConfigureAudioInputType(IMFMediaType* pType);
HRESULT ConfigureAudioOutputType(IMFMediaType* pType);

}  // namespace mediaSession

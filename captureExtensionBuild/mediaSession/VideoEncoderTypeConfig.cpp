#include "VideoEncoderTypeConfig.h"
#include <mfapi.h>
#include <mfidl.h>
#include <strmif.h>
#include <codecapi.h>
#include <oaidl.h>
#include <winrt/base.h>
#include <cmath>
#include <algorithm>
#include <cstdint>
#include <limits>
#include <string>
#include "../debug_log.h"

#ifndef RETURN_IF_FAILED
#define RETURN_IF_FAILED(hr) do { HRESULT _hr = (hr); if (FAILED(_hr)) return _hr; } while(0)
#endif

namespace {

constexpr UINT32 kAudioBitsPerSample = 16;

}  // namespace

namespace mediaSession {

HRESULT ConfigureVideoSize(IMFMediaType* pType, UINT width, UINT height) {
    return MFSetAttributeSize(pType, MF_MT_FRAME_SIZE, width, height);
}

HRESULT ConfigureVideoFrameRate(IMFMediaType* pType, UINT32 fps) {
    return MFSetAttributeRatio(pType, MF_MT_FRAME_RATE, fps, 1);
}

HRESULT ConfigureCommonVideoType(
    IMFMediaType* pType,
    const GUID& subtype,
    UINT width,
    UINT height,
    UINT32 fps,
    bool omitNv12Stride) {
    RETURN_IF_FAILED(pType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video));
    RETURN_IF_FAILED(pType->SetGUID(MF_MT_SUBTYPE, subtype));
    RETURN_IF_FAILED(ConfigureVideoSize(pType, width, height));
    RETURN_IF_FAILED(ConfigureVideoFrameRate(pType, fps));
    RETURN_IF_FAILED(pType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive));

    if (subtype == MFVideoFormat_RGB32 || subtype == MFVideoFormat_ARGB32) {
        // Use a positive stride for the top-down input buffer.
        INT32 stride = ((INT32)width * 4); // 4 bytes per pixel for RGB32/ARGB32
        log_debug("Setting positive stride for RGB32/ARGB32 input: " + std::to_string(stride));
        RETURN_IF_FAILED(pType->SetUINT32(MF_MT_DEFAULT_STRIDE, (UINT32)stride));
    } else if (subtype == MFVideoFormat_NV12) {
        // For NV12, stride is typically the width of the Y plane.
        if (omitNv12Stride) {
            log_debug("Omitting MF_MT_DEFAULT_STRIDE for NV12 media type.");
        } else {
            UINT32 stride = width;
            log_debug("Setting stride for NV12 input: " + std::to_string(stride));
            RETURN_IF_FAILED(pType->SetUINT32(MF_MT_DEFAULT_STRIDE, stride));
        }
    }

    return S_OK;
}

HRESULT ConfigureVideoEncoderType(IMFMediaType* pType, const H264EncoderTypeConfig& cfg) {
    // Configure base video attributes
    RETURN_IF_FAILED(ConfigureCommonVideoType(
        pType,
        MFVideoFormat_H264,
        cfg.width,
        cfg.height,
        cfg.fps,
        false));

    // Configure H.264 specific attributes
    RETURN_IF_FAILED(pType->SetUINT32(MF_MT_AVG_BITRATE, cfg.bitrate));
    RETURN_IF_FAILED(pType->SetUINT32(MF_MT_VIDEO_PROFILE, cfg.h264Profile));

    // Set low latency mode
    RETURN_IF_FAILED(pType->SetUINT32(MF_LOW_LATENCY, cfg.lowLatencyMode ? TRUE : FALSE));

    // Configure encoder quality settings
    winrt::com_ptr<ICodecAPI> pCodecAPI;
    if (SUCCEEDED(pType->QueryInterface(IID_PPV_ARGS(pCodecAPI.put())))) {
        VARIANT var;
        {
            // Adjust quality vs speed: larger values prioritize quality over encoding speed.
            var.vt = VT_UI4;
            var.ulVal = cfg.qualityPreset;
            pCodecAPI->SetValue(&CODECAPI_AVEncCommonQualityVsSpeed, &var);
        }

        // Enable B-frames for better compression efficiency
        var.vt = VT_UI4;
        var.ulVal = cfg.bFrames;
        pCodecAPI->SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &var);

        // Enable CABAC entropy coding for higher efficiency
        var.vt = VT_BOOL;
        var.boolVal = cfg.enableCABAC ? VARIANT_TRUE : VARIANT_FALSE;
        pCodecAPI->SetValue(&CODECAPI_AVEncH264CABACEnable, &var);

        // Keep the average bitrate on the media type aligned with the requested target.
        var.vt = VT_UI4;
        var.ulVal = cfg.bitrate;
        pCodecAPI->SetValue(&CODECAPI_AVEncCommonMeanBitRate, &var);

        const uint64_t derivedPeakBitrate =
            cfg.maxBitrate > 0 ? static_cast<uint64_t>(cfg.maxBitrate)
                           : static_cast<uint64_t>(std::llround(static_cast<double>(cfg.bitrate) * cfg.peakBitrateRatio));
        const uint32_t peakBitrate =
            static_cast<uint32_t>(std::min<uint64_t>(derivedPeakBitrate, std::numeric_limits<uint32_t>::max()));
        var.vt = VT_UI4;
        var.ulVal = peakBitrate;
        pCodecAPI->SetValue(&CODECAPI_AVEncCommonMaxBitRate, &var);
    }

    return S_OK;
}

HRESULT ConfigureAudioInputType(IMFMediaType* pType) {
    // For 16-bit PCM at 48 kHz, stereo
    RETURN_IF_FAILED(pType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio));
    RETURN_IF_FAILED(pType->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_PCM));
    RETURN_IF_FAILED(pType->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, 16));
    RETURN_IF_FAILED(pType->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, 44100));
    RETURN_IF_FAILED(pType->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, 2));
    return S_OK;
}

HRESULT ConfigureAudioOutputType(IMFMediaType* pType) {
    // Configure AAC output type (AAC-LC, 44.1 kHz, stereo)
    RETURN_IF_FAILED(pType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio));
    RETURN_IF_FAILED(pType->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_AAC));
    RETURN_IF_FAILED(pType->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, kAudioBitsPerSample));
    RETURN_IF_FAILED(pType->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, 44100));
    RETURN_IF_FAILED(pType->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, 2));
    // Request ADTS-wrapped AAC frames for proper stream headers
    RETURN_IF_FAILED(pType->SetUINT32(MF_MT_AAC_PAYLOAD_TYPE, 0x01));
    // AAC-LC profile
    RETURN_IF_FAILED(pType->SetUINT32(MF_MT_AAC_AUDIO_PROFILE_LEVEL_INDICATION, 0x29));
    // Set average bytes per second (approximate)
    RETURN_IF_FAILED(pType->SetUINT32(MF_MT_AUDIO_AVG_BYTES_PER_SECOND, 16000));
    // Do not set MF_MT_AVG_BITRATE or USER_DATA blob here to ensure MFT negotiation succeeds
    UINT32 sr = 0, ch = 0, bps = 0;
    pType->GetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, &sr);
    pType->GetUINT32(MF_MT_AUDIO_NUM_CHANNELS, &ch);
    pType->GetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, &bps);
    log_debug("ConfigureAudioOutputType final: sr=" + std::to_string(sr) +
              ", ch=" + std::to_string(ch) +
              ", bps=" + std::to_string(bps));
    return S_OK;
}

}  // namespace mediaSession

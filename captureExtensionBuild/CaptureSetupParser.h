#pragma once

#include <napi.h>
#include <windows.h>

#include <string>
#include <vector>

#include "MediaSessionManager.h"

enum class AudioCaptureMode
{
    Auto,
    System,
    Process,
    None
};

struct AudioCaptureOptions
{
    AudioCaptureMode mode = AudioCaptureMode::Auto;
    std::vector<DWORD> processIds;
    bool isMonitorCapture = false;
};

struct CaptureSetupRequest
{
    std::string captureType;
    double handleDouble = 0;
    VideoEncoderParams encoderParams;
    AudioCaptureOptions audioOptions;
};

class CaptureSetupParser
{
public:
    static bool Parse(const Napi::CallbackInfo& info, CaptureSetupRequest& request);
};

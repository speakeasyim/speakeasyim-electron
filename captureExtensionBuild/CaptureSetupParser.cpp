#include "pch.h"
#include "CaptureSetupParser.h"
#include "../native/shared_abi/CaptureConfigContract.h"

#include "debug_log.h"

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <limits>
#include <utility>

namespace {
constexpr double kMaxJavaScriptSafeInteger = 9007199254740991.0;

bool ParseAudioCaptureMode(const std::string& rawMode, AudioCaptureMode& modeOut)
{
    std::string mode = rawMode;
    for (char& c : mode) {
        c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    }

    if (mode == "system") {
        modeOut = AudioCaptureMode::System;
        return true;
    }
    if (mode == "process") {
        modeOut = AudioCaptureMode::Process;
        return true;
    }
    if (mode == "none") {
        modeOut = AudioCaptureMode::None;
        return true;
    }
    if (mode == "auto") {
        modeOut = AudioCaptureMode::Auto;
        return true;
    }
    return false;
}

void ParseOptionalUint32(
    const Napi::Object& object,
    const char* property,
    std::optional<uint32_t>& target)
{
    if (!object.Has(property) || !object.Get(property).IsNumber()) {
        return;
    }

    target = object.Get(property).As<Napi::Number>().Uint32Value();
    log_debug("Custom " + std::string(property) + ": " + std::to_string(target.value()));
}

void ParseOptionalBoolean(
    const Napi::Object& object,
    const char* property,
    std::optional<bool>& target)
{
    if (!object.Has(property) || !object.Get(property).IsBoolean()) {
        return;
    }

    target = object.Get(property).As<Napi::Boolean>().Value();
    log_debug("Custom " + std::string(property) + ": " + std::to_string(target.value()));
}

void ParseTopology(const Napi::Object& captureObject, VideoEncoderParams& encoderParams)
{
    if (!captureObject.Has("topology") || !captureObject.Get("topology").IsObject()) {
        return;
    }

    const Napi::Object topologyObject = captureObject.Get("topology").As<Napi::Object>();
    if (topologyObject.Has("mode") && topologyObject.Get("mode").IsString()) {
        encoderParams.pipelineMode = topologyObject.Get("mode").As<Napi::String>().Utf8Value();
        log_debug("Custom topology mode: " + encoderParams.pipelineMode.value());
    }

    if (!topologyObject.Has("branches") || !topologyObject.Get("branches").IsArray()) {
        return;
    }

    const Napi::Array branches = topologyObject.Get("branches").As<Napi::Array>();
    encoderParams.topologyBranches.clear();
    for (uint32_t i = 0; i < branches.Length(); ++i) {
        const Napi::Value branchValue = branches.Get(i);
        if (!branchValue.IsObject()) {
            continue;
        }

        const Napi::Object branchObject = branchValue.As<Napi::Object>();
        if (!branchObject.Has("width") || !branchObject.Get("width").IsNumber() ||
            !branchObject.Has("height") || !branchObject.Get("height").IsNumber() ||
            !branchObject.Has("fps") || !branchObject.Get("fps").IsNumber() ||
            !branchObject.Has("bitrate") || !branchObject.Get("bitrate").IsNumber() ||
            !branchObject.Has("temporalLayerCount") ||
            !branchObject.Get("temporalLayerCount").IsNumber()) {
            continue;
        }

        VideoEncoderParams::TopologyBranchConfig branchConfig;
        branchConfig.width = branchObject.Get("width").As<Napi::Number>().Uint32Value();
        branchConfig.height = branchObject.Get("height").As<Napi::Number>().Uint32Value();
        branchConfig.fps = branchObject.Get("fps").As<Napi::Number>().Uint32Value();
        branchConfig.bitrate = branchObject.Get("bitrate").As<Napi::Number>().Uint32Value();
        branchConfig.temporalLayerCount = branchObject.Get("temporalLayerCount").As<Napi::Number>().Uint32Value();
        encoderParams.topologyBranches.push_back(branchConfig);

        log_debug(
            "Custom topology branch[" + std::to_string(i) + "]: " +
            std::to_string(branchConfig.width) + "x" +
            std::to_string(branchConfig.height) + "@" +
            std::to_string(branchConfig.fps) + " bitrate=" +
            std::to_string(branchConfig.bitrate) + " temporalLayerCount=" +
            std::to_string(branchConfig.temporalLayerCount)
        );
    }
}

void ParseEncoderParams(const Napi::Object& captureObject, VideoEncoderParams& encoderParams)
{
    capturecontract::CaptureFields(captureObject);
    ParseOptionalUint32(captureObject, "width", encoderParams.width);
    ParseOptionalUint32(captureObject, "height", encoderParams.height);
    ParseTopology(captureObject, encoderParams);
    ParseOptionalUint32(captureObject, "fps", encoderParams.fps);
    ParseOptionalUint32(captureObject, "bitrate", encoderParams.bitrate);
    ParseOptionalUint32(captureObject, "minBitrate", encoderParams.minBitrate);
    ParseOptionalUint32(captureObject, "maxBitrate", encoderParams.maxBitrate);
    ParseOptionalUint32(captureObject, "rateControlMode", encoderParams.rateControlMode);
    ParseOptionalUint32(captureObject, "gopSize", encoderParams.gopSize);
    ParseOptionalUint32(captureObject, "bFrames", encoderParams.bFrames);
    ParseOptionalBoolean(captureObject, "useDefaultMaxNumRefFrame", encoderParams.useDefaultMaxNumRefFrame);
    ParseOptionalUint32(captureObject, "maxNumRefFrame", encoderParams.maxNumRefFrame);
    ParseOptionalBoolean(captureObject, "enableCABAC", encoderParams.enableCABAC);
    ParseOptionalBoolean(captureObject, "lowLatencyMode", encoderParams.lowLatencyMode);
    ParseOptionalUint32(captureObject, "temporalLayerCount", encoderParams.temporalLayerCount);
}

bool ParseAudioOptions(const Napi::Object& audioObject, AudioCaptureOptions& audioOptions)
{
    const Napi::Env env = audioObject.Env();
    if (!audioObject.Has("mode") || !audioObject.Get("mode").IsString()) {
        Napi::TypeError::New(env, "audio.mode must be a string").ThrowAsJavaScriptException();
        return false;
    }
    const std::string mode = audioObject.Get("mode").As<Napi::String>().Utf8Value();
    if (!ParseAudioCaptureMode(mode, audioOptions.mode)) {
        Napi::TypeError::New(env, "audio.mode must be auto, system, process, or none").ThrowAsJavaScriptException();
        return false;
    }
    log_debug("Audio capture mode requested: " + mode);

    const Napi::Array keys = audioObject.GetPropertyNames();
    const bool processMode = audioOptions.mode == AudioCaptureMode::Process;
    for (uint32_t i = 0; i < keys.Length(); ++i) {
        const std::string key = keys.Get(i).As<Napi::String>().Utf8Value();
        if (key != "mode" && !(processMode && key == "processIds")) {
            Napi::TypeError::New(env, "audio contains unsupported field \"" + key + "\"").ThrowAsJavaScriptException();
            return false;
        }
    }

    if (!processMode) {
        return true;
    }
    if (!audioObject.Has("processIds") || !audioObject.Get("processIds").IsArray()) {
        Napi::TypeError::New(env, "audio.processIds must be a nonempty array in process mode").ThrowAsJavaScriptException();
        return false;
    }

    const Napi::Array processIdArray = audioObject.Get("processIds").As<Napi::Array>();
    if (processIdArray.Length() == 0 || processIdArray.Length() > 64) {
        Napi::TypeError::New(env, "audio.processIds must contain between 1 and 64 process ids").ThrowAsJavaScriptException();
        return false;
    }
    audioOptions.processIds.clear();
    for (uint32_t i = 0; i < processIdArray.Length(); ++i) {
        const Napi::Value pidValue = processIdArray.Get(i);
        if (!pidValue.IsNumber()) {
            Napi::TypeError::New(env, "audio.processIds entries must be positive uint32 values").ThrowAsJavaScriptException();
            return false;
        }

        const double pidDouble = pidValue.As<Napi::Number>().DoubleValue();
        if (!std::isfinite(pidDouble) || std::floor(pidDouble) != pidDouble ||
            pidDouble <= 0 || pidDouble > static_cast<double>(std::numeric_limits<DWORD>::max())) {
            Napi::TypeError::New(env, "audio.processIds entries must be positive uint32 values").ThrowAsJavaScriptException();
            return false;
        }
        const DWORD processId = static_cast<DWORD>(pidDouble);
        if (std::find(audioOptions.processIds.begin(), audioOptions.processIds.end(), processId) == audioOptions.processIds.end()) {
            audioOptions.processIds.push_back(processId);
        }
    }
    log_debug("Audio capture options include " + std::to_string(audioOptions.processIds.size()) + " explicit process IDs.");
    return true;
}
} // namespace

bool CaptureSetupParser::Parse(const Napi::CallbackInfo& info, CaptureSetupRequest& request)
{
    const Napi::Env env = info.Env();
    try {
    if (info.Length() != 1 || !info[0].IsObject()) {
        Napi::TypeError::New(env, "captureSetup requires exactly one CaptureStartRequest object").ThrowAsJavaScriptException();
        return false;
    }

    const Napi::Object requestObject = info[0].As<Napi::Object>();
    capturecontract::WindowsFields(requestObject);
    if (!requestObject.Has("source") || !requestObject.Get("source").IsObject() ||
        !requestObject.Has("capture") || !requestObject.Get("capture").IsObject() ||
        !requestObject.Has("audio") || !requestObject.Get("audio").IsObject()) {
        Napi::TypeError::New(env, "captureSetup requires source, capture, and audio objects").ThrowAsJavaScriptException();
        return false;
    }

    const Napi::Object sourceObject = requestObject.Get("source").As<Napi::Object>();
    capturecontract::ExactFields(sourceObject, {"backend", "kind", "handle"}, {}, "source");
    if (!sourceObject.Has("backend") || !sourceObject.Get("backend").IsString()) {
        Napi::TypeError::New(env, "source.backend must be a string").ThrowAsJavaScriptException();
        return false;
    }
    const std::string backend = sourceObject.Get("backend").As<Napi::String>().Utf8Value();
    if (backend != "win32") {
        Napi::TypeError::New(env, "Windows capture addon requires source.backend to be \"win32\"").ThrowAsJavaScriptException();
        return false;
    }
    if (!sourceObject.Has("kind") || !sourceObject.Get("kind").IsString()) {
        Napi::TypeError::New(env, "source.kind must be a string").ThrowAsJavaScriptException();
        return false;
    }
    if (!sourceObject.Has("handle") || !sourceObject.Get("handle").IsNumber()) {
        Napi::TypeError::New(env, "source.handle must be a number").ThrowAsJavaScriptException();
        return false;
    }

    CaptureSetupRequest parsed;
    parsed.captureType = sourceObject.Get("kind").As<Napi::String>().Utf8Value();
    parsed.handleDouble = sourceObject.Get("handle").As<Napi::Number>().DoubleValue();

    if (parsed.captureType != "window" && parsed.captureType != "monitor") {
        Napi::TypeError::New(env, "source.kind must be \"window\" or \"monitor\"").ThrowAsJavaScriptException();
        return false;
    }
    if (!std::isfinite(parsed.handleDouble) ||
        parsed.handleDouble <= 0 ||
        parsed.handleDouble > kMaxJavaScriptSafeInteger ||
        std::floor(parsed.handleDouble) != parsed.handleDouble) {
        Napi::TypeError::New(env, "source.handle must be a positive safe integer").ThrowAsJavaScriptException();
        return false;
    }

    ParseEncoderParams(requestObject.Get("capture").As<Napi::Object>(), parsed.encoderParams);
    if (!ParseAudioOptions(requestObject.Get("audio").As<Napi::Object>(), parsed.audioOptions)) {
        return false;
    }
    request = std::move(parsed);
    return true;
    } catch (const capturecontract::CaptureConfigValidationError& error) {
        auto rejected = Napi::TypeError::New(env, error.what());
        rejected.Value().Set("code", "ERR_BOUNDARY_VALIDATION");
        rejected.ThrowAsJavaScriptException();
        return false;
    }
}

#pragma once

#include <napi.h>
#include <algorithm>
#include <cmath>
#include <initializer_list>
#include <stdexcept>
#include <string>
#include <utility>

namespace capturecontract {

class CaptureConfigValidationError final : public std::invalid_argument {
public:
    explicit CaptureConfigValidationError(std::string message)
        : std::invalid_argument("capture configuration validation failed"), message_(std::move(message)) {}

    const char* what() const noexcept override { return message_.c_str(); }

private:
    std::string message_;
};

inline void ExactFields(const Napi::Object& object,
    std::initializer_list<const char*> required,
    std::initializer_list<const char*> optional,
    const std::string& label) {
    const auto keys = object.GetPropertyNames();
    for (uint32_t index = 0; index < keys.Length(); ++index) {
        const auto key = keys.Get(index).As<Napi::String>().Utf8Value();
        const auto matches = [&](const char* allowed) { return key == allowed; };
        if (std::find_if(required.begin(), required.end(), matches) == required.end() &&
            std::find_if(optional.begin(), optional.end(), matches) == optional.end()) {
            throw CaptureConfigValidationError(label + " contains unsupported field \"" + key + "\"");
        }
    }
    for (const auto key : required) {
        if (!object.HasOwnProperty(key)) throw CaptureConfigValidationError(label + " requires field \"" + key + "\"");
    }
}

inline double Integer(const Napi::Object& object, const char* key, double minimum, double maximum, bool nullable = false) {
    const auto value = object.Get(key);
    if (nullable && value.IsNull()) return 0;
    if (!value.IsNumber()) throw CaptureConfigValidationError(std::string("capture.") + key + " must be an integer");
    const auto number = value.As<Napi::Number>().DoubleValue();
    if (!std::isfinite(number) || std::floor(number) != number || number < minimum || number > maximum) {
        throw CaptureConfigValidationError(std::string("capture.") + key + " is outside its integer range");
    }
    return number;
}

inline void CaptureFields(const Napi::Object& capture) {
    ExactFields(capture, {
        "width", "height", "fps", "bitrate", "minBitrate", "maxBitrate", "temporalLayerCount",
        "useDefaultMaxNumRefFrame", "maxNumRefFrame", "gopSize", "bFrames", "enableCABAC",
        "lowLatencyMode", "rateControlMode", "encoderRequirement", "topology"
    }, {}, "capture");
    const auto width = Integer(capture, "width", 2, 7680);
    const auto height = Integer(capture, "height", 2, 4320);
    if (std::fmod(width, 2) != 0 || std::fmod(height, 2) != 0) throw CaptureConfigValidationError("capture dimensions must be even");
    Integer(capture, "fps", 1, 240);
    Integer(capture, "bitrate", 100000, 300000000);
    const auto minimum = Integer(capture, "minBitrate", 100000, 300000000);
    const auto maximum = Integer(capture, "maxBitrate", 100000, 300000000);
    if (minimum > maximum) throw CaptureConfigValidationError("capture.minBitrate cannot exceed capture.maxBitrate");
    Integer(capture, "temporalLayerCount", 1, 3);
    Integer(capture, "gopSize", 1, 600);
    if (Integer(capture, "bFrames", 0, 16) != 0) throw CaptureConfigValidationError("capture.bFrames must be 0");
    Integer(capture, "maxNumRefFrame", 0, 16, true);
    const auto rate = Integer(capture, "rateControlMode", 0, 4);
    if (rate == 3) throw CaptureConfigValidationError("capture.rateControlMode must be 0, 1, 2 or 4");
    for (const auto key : {"useDefaultMaxNumRefFrame", "enableCABAC", "lowLatencyMode"}) {
        if (!capture.Get(key).IsBoolean()) throw CaptureConfigValidationError(std::string("capture.") + key + " must be a boolean");
    }
    const auto requirement = capture.Get("encoderRequirement");
    if (!requirement.IsString() || (requirement.As<Napi::String>().Utf8Value() != "hardware" &&
        requirement.As<Napi::String>().Utf8Value() != "allow-degraded")) {
        throw CaptureConfigValidationError("capture.encoderRequirement must be hardware or allow-degraded");
    }
    const auto rawTopology = capture.Get("topology");
    if (!rawTopology.IsObject() || rawTopology.IsArray()) throw CaptureConfigValidationError("capture.topology must be an object");
    const auto topology = rawTopology.As<Napi::Object>();
    ExactFields(topology, {"mode", "branches"}, {}, "capture.topology");
    const auto mode = topology.Get("mode");
    if (!mode.IsString() || (mode.As<Napi::String>().Utf8Value() != "direct" && mode.As<Napi::String>().Utf8Value() != "topology")) {
        throw CaptureConfigValidationError("capture.topology.mode must be direct or topology");
    }
    if (!topology.Get("branches").IsArray()) throw CaptureConfigValidationError("capture.topology.branches must be an array");
    const auto branches = topology.Get("branches").As<Napi::Array>();
    if (branches.Length() > 2) throw CaptureConfigValidationError("capture.topology.branches must contain at most two branches");
    if (mode.As<Napi::String>().Utf8Value() == "direct" && branches.Length() != 0) {
        throw CaptureConfigValidationError("direct capture topology must have no branches");
    }
    for (uint32_t index = 0; index < branches.Length(); ++index) {
        const auto rawBranch = branches.Get(index);
        if (!rawBranch.IsObject() || rawBranch.IsArray()) throw CaptureConfigValidationError("capture.topology branch must be an object");
        const auto branch = rawBranch.As<Napi::Object>();
        ExactFields(branch, {"width", "height", "fps", "bitrate", "temporalLayerCount"}, {}, "capture.topology branch");
        const auto branchWidth = Integer(branch, "width", 2, width);
        const auto branchHeight = Integer(branch, "height", 2, height);
        if (std::fmod(branchWidth, 2) != 0 || std::fmod(branchHeight, 2) != 0) throw CaptureConfigValidationError("capture.topology branch dimensions must be even");
        Integer(branch, "fps", 1, 240);
        Integer(branch, "bitrate", 100000, 300000000);
        Integer(branch, "temporalLayerCount", 1, 3);
    }
}

inline Napi::Object ObjectField(const Napi::Object& object, const char* key) {
    const auto value = object.Get(key);
    if (!value.IsObject() || value.IsArray()) throw CaptureConfigValidationError(std::string(key) + " must be an object");
    return value.As<Napi::Object>();
}

inline void AudioFields(const Napi::Object& audio) {
    if (audio.Get("mode").IsString() && audio.Get("mode").As<Napi::String>().Utf8Value() == "process") {
        ExactFields(audio, {"mode", "processIds"}, {}, "audio");
    } else {
        ExactFields(audio, {"mode"}, {}, "audio");
    }
}

inline void WindowsFields(const Napi::Object& request) {
    ExactFields(request, {"source", "capture", "audio"}, {}, "capture request");
    ExactFields(ObjectField(request, "source"), {"backend", "kind", "handle"}, {}, "source");
    CaptureFields(ObjectField(request, "capture"));
    AudioFields(ObjectField(request, "audio"));
}

inline void LinuxFields(const Napi::Object& request) {
    const auto source = ObjectField(request, "source");
    const auto backend = source.Get("backend");
    const bool portal = backend.IsString() && backend.As<Napi::String>().Utf8Value() == "portal";
    const auto requestedAudio = ObjectField(request, "audio");
    const bool noAudio = requestedAudio.Get("mode").IsString() && requestedAudio.Get("mode").As<Napi::String>().Utf8Value() == "none";
    if (portal) ExactFields(request, {"source", "capture", "audio", "portal", "linuxAudio"}, {}, "capture request");
    else if (noAudio) ExactFields(request, {"source", "capture", "audio"}, {}, "capture request");
    else ExactFields(request, {"source", "capture", "audio", "linuxAudio"}, {}, "capture request");
    const auto kind = source.Get("kind");
    if (!portal && kind.IsString() && kind.As<Napi::String>().Utf8Value() == "monitor") {
        ExactFields(source, {"backend", "kind", "handle", "geometry"}, {}, "source");
        ExactFields(ObjectField(source, "geometry"), {"x", "y", "width", "height"}, {}, "source.geometry");
    } else ExactFields(source, {"backend", "kind", "handle"}, {}, "source");
    CaptureFields(ObjectField(request, "capture"));
    AudioFields(ObjectField(request, "audio"));
    if (portal) {
        const auto payload = ObjectField(request, "portal");
        ExactFields(payload, {"pipeWireFd", "pipeWireNodeId", "pipeWireSerial", "sourceType", "streamSize",
            "label", "streamId", "mappingId", "sessionHandle", "restoreTokenPath", "restoreTokenUsed",
            "restoreTokenUpdated", "registeredHostApp", "hostAppId"}, {}, "portal");
        ExactFields(ObjectField(payload, "streamSize"), {"width", "height"}, {}, "portal.streamSize");
    }
    if (!portal && noAudio) return;
    const auto audio = ObjectField(request, "linuxAudio");
    if (!audio.Get("mode").IsString()) throw CaptureConfigValidationError("linuxAudio.mode must be a string");
    const auto mode = audio.Get("mode").As<Napi::String>().Utf8Value();
    if (mode == "none") ExactFields(audio, {"mode", "pipeWireTargetObjects", "matchedProcessIds"}, {}, "linuxAudio");
    else if (mode == "system") ExactFields(audio, {"mode", "pipeWireTargetObjects", "matchedProcessIds", "defaultSinkName", "pipeWireAudioSources"}, {}, "linuxAudio");
    else if (mode == "process") ExactFields(audio, {"mode", "pipeWireTargetObjects", "matchedProcessIds", "requestedProcessIds", "expandedProcessIds", "pipeWireAudioSources"}, {}, "linuxAudio");
    else throw CaptureConfigValidationError("linuxAudio.mode must be none, system or process");
    if (mode != "none") {
        if (!audio.Get("pipeWireAudioSources").IsArray()) throw CaptureConfigValidationError("linuxAudio.pipeWireAudioSources must be an array");
        const auto sources = audio.Get("pipeWireAudioSources").As<Napi::Array>();
        for (uint32_t index = 0; index < sources.Length(); ++index) {
            if (!sources.Get(index).IsObject() || sources.Get(index).IsArray()) throw CaptureConfigValidationError("linuxAudio source must be an object");
            const auto entry = sources.Get(index).As<Napi::Object>();
            if (mode == "system") ExactFields(entry, {"pipeWireNodeId", "pipeWireObjectSerial", "pipeWireTargetObject", "nodeName", "description", "mediaClass"}, {}, "linuxAudio source");
            else {
                ExactFields(entry, {"pipeWireNodeId", "pipeWireObjectSerial", "pipeWireTargetObject", "processId", "state", "pulseCorked", "applicationName", "processBinary", "nodeName", "mediaName", "targetObject"}, {}, "linuxAudio source");
            }
        }
    }
}

}

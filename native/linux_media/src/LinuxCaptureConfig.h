#pragma once

#include <napi.h>

#include <cstdint>
#include <string>
#include <sys/types.h>
#include <vector>

namespace linuxcapture {

struct AudioSourceMetadata {
    uint32_t pipeWireTargetObject = 0;
    uint32_t pipeWireNodeId = 0;
    uint32_t pipeWireObjectSerial = 0;
    uint32_t processId = 0;
    std::string applicationName;
    std::string processBinary;
    std::string nodeName;
    std::string mediaName;
    std::string targetObject;
};

struct VideoBranchConfig {
    int branchIndex = 0;
    int width = 1920;
    int height = 1080;
    int fps = 60;
    int bitrate = 8000000;
    int minBitrate = 1000000;
    int maxBitrate = 16000000;
};

struct CaptureConfig {
    std::string sourceBackend = "portal";
    std::string sourceKind = "window";
    uint64_t sourceHandle = 0;
    int sourceX = 0;
    int sourceY = 0;
    int sourceWidth = 0;
    int sourceHeight = 0;
    int pipeWireFd = -1;
    uint32_t pipeWireNodeId = 0;
    uint32_t sourceType = 0;
    int width = 1920;
    int height = 1080;
    int fps = 60;
    int bitrate = 8000000;
    int minBitrate = 1000000;
    int maxBitrate = 16000000;
    int temporalLayerCount = 1;
    int gopSize = 120;
    int bFrames = 0;
    bool enableCABAC = true;
    bool lowLatencyMode = true;
    std::string encoderRequirement = "hardware";
    std::string audioMode = "none";
    std::vector<uint32_t> audioPipeWireTargetObjects;
    std::vector<AudioSourceMetadata> audioSources;
    std::string label;
    std::string streamId;
    std::string mappingId;
    uint64_t pipeWireSerial = 0;
    bool restoreTokenUsed = false;
    bool restoreTokenUpdated = false;
    std::vector<VideoBranchConfig> videoBranches;
};

CaptureConfig ParseCaptureConfig(Napi::Value value);
void ParseLinuxAudioConfig(
    Napi::Object linuxAudio,
    const std::string& requestedAudioMode,
    CaptureConfig& config);
int DuplicateChildFd(pid_t pid, int targetFd);

} // namespace linuxcapture

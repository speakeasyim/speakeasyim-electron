#pragma once

#include <string>
#include <vector>

namespace linuxcapture {

struct ProviderProbeReport {
    std::string provider;
    std::string encoder;
    std::string providerTier;
    std::string hardwareParityMode;
    bool probed = false;
    bool available = false;
    bool selectableForTransport = false;
    bool selectableForSimulcastFps = false;
    bool isHardwareEncoder = false;
    bool temporalSvcSupported = false;
    int temporalLayerCapacity = 0;
    bool gpuMemorySupported = false;
    bool dmaBufSupported = false;
    std::string memoryFeature;
    std::string temporalMetadataSource;
    std::string rejectionReason;
};

struct GStreamerHardwareEncoderProfile {
    std::string provider;
    std::string encoder;
    std::string memoryFeature;
    std::string encoderInputMemoryFeature = "GLMemory";
    std::string pipelineFlavor = "gl-memory-nv12";
    std::string encoderInputCaps = "video/x-raw(memory:GLMemory),format=NV12";
    std::vector<std::string> requiredElements;
    std::vector<std::string> requiredEncoderProperties;
    std::string bitrateProperty;
    std::string maxBitrateProperty;
    std::string keyframeIntervalProperty;
    std::string bFramesProperty;
    std::string cabacProperty;
    std::string presetProperty;
    std::string zeroLatencyProperty;
    std::string lowLatencyPreset;
    std::string qualityPreset;
    std::string staticEncoderProperties;
    int bitrateDivisor = 1000;
    int priority = 0;
    bool runnable = false;
};

std::vector<ProviderProbeReport> ProbeHardwareProviders();
const ProviderProbeReport* SelectHardwareSimulcastFpsProvider(
    const std::vector<ProviderProbeReport>& reports);
GStreamerHardwareEncoderProfile FindGStreamerHardwareEncoderProfile(
    const ProviderProbeReport& report);

} // namespace linuxcapture

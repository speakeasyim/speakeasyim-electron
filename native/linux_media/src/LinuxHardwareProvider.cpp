#include "LinuxHardwareProvider.h"

#include <gst/gst.h>

#include <algorithm>
#include <stdexcept>

namespace linuxcapture {
namespace {

bool GstFactoryExists(const char* factoryName)
{
    GstElementFactory* factory = gst_element_factory_find(factoryName);
    if (!factory) {
        return false;
    }
    gst_object_unref(factory);
    return true;
}

bool GstFactoryHasProperty(const char* factoryName, const std::string& propertyName)
{
    GstElementFactory* factory = gst_element_factory_find(factoryName);
    if (!factory) {
        return false;
    }

    GstElement* element = gst_element_factory_create(factory, nullptr);
    gst_object_unref(factory);
    if (!element) {
        return false;
    }

    GParamSpec* propertySpec = g_object_class_find_property(
        G_OBJECT_GET_CLASS(element),
        propertyName.c_str()
    );
    const bool writable = propertySpec && (propertySpec->flags & G_PARAM_WRITABLE);
    gst_object_unref(element);
    return writable;
}

std::string MissingRequiredGStreamerElement(const GStreamerHardwareEncoderProfile& profile)
{
    for (const std::string& elementName : profile.requiredElements) {
        if (!GstFactoryExists(elementName.c_str())) {
            return elementName;
        }
    }
    return "";
}

std::string MissingRequiredGStreamerEncoderProperty(const GStreamerHardwareEncoderProfile& profile)
{
    for (const std::string& propertyName : profile.requiredEncoderProperties) {
        if (!GstFactoryHasProperty(profile.encoder.c_str(), propertyName)) {
            return propertyName;
        }
    }
    return "";
}

bool GstFactorySinkCapsSupportCaps(const char* factoryName, const std::string& requiredCaps)
{
    GstElementFactory* factory = gst_element_factory_find(factoryName);
    if (!factory) {
        return false;
    }
    GstCaps* expectedCaps = gst_caps_from_string(requiredCaps.c_str());
    if (!expectedCaps) {
        gst_object_unref(factory);
        return false;
    }

    bool supported = false;
    const GList* templates = gst_element_factory_get_static_pad_templates(factory);
    for (const GList* item = templates; item && !supported; item = item->next) {
        const auto* padTemplate = static_cast<const GstStaticPadTemplate*>(item->data);
        if (!padTemplate || padTemplate->direction != GST_PAD_SINK) {
            continue;
        }
        GstCaps* caps = gst_static_caps_get(const_cast<GstStaticCaps*>(&padTemplate->static_caps));
        if (!caps) {
            continue;
        }
        supported = gst_caps_can_intersect(caps, expectedCaps);
        gst_caps_unref(caps);
    }

    gst_caps_unref(expectedCaps);
    gst_object_unref(factory);
    return supported;
}

ProviderProbeReport ProbeGStreamerHardwareEncoder(
    const GStreamerHardwareEncoderProfile& profile)
{
    ProviderProbeReport report;
    report.provider = profile.provider;
    report.encoder = profile.encoder;
    report.providerTier = profile.runnable ? "hardware-simulcast-fps" : "not-runnable";
    report.hardwareParityMode = profile.runnable ? "simulcast-fps-presets" : "none";
    report.probed = true;
    report.available = GstFactoryExists(profile.encoder.c_str());
    report.isHardwareEncoder = report.available;
    const std::string missingElement = report.available
        ? MissingRequiredGStreamerElement(profile)
        : "";
    const std::string missingProperty = (report.available && missingElement.empty())
        ? MissingRequiredGStreamerEncoderProperty(profile)
        : "";
    report.gpuMemorySupported = report.available &&
        missingElement.empty() &&
        missingProperty.empty() &&
        GstFactorySinkCapsSupportCaps(profile.encoder.c_str(), profile.encoderInputCaps);
    report.memoryFeature = report.gpuMemorySupported ? profile.encoderInputMemoryFeature : "";
    report.dmaBufSupported = false;
    report.temporalSvcSupported = false;
    report.temporalLayerCapacity = profile.runnable && report.gpuMemorySupported ? 1 : 0;
    report.temporalMetadataSource = profile.runnable && report.gpuMemorySupported
        ? "synthetic-l1t3-simulcast-dto"
        : "missing";
    report.selectableForTransport = profile.runnable &&
        report.available &&
        report.gpuMemorySupported;
    report.selectableForSimulcastFps = report.selectableForTransport;
    if (!report.available) {
        report.rejectionReason = profile.encoder + " GStreamer element is not installed";
    } else if (!missingElement.empty()) {
        report.rejectionReason =
            profile.encoder +
            " is installed, but required GStreamer element " +
            missingElement +
            " is not installed";
    } else if (!missingProperty.empty()) {
        report.rejectionReason =
            profile.encoder +
            " is installed, but does not expose required property " +
            missingProperty;
    } else if (!report.gpuMemorySupported) {
        report.rejectionReason =
            profile.encoder +
            " is installed, but its sink caps do not prove required input caps " +
            profile.encoderInputCaps;
    } else if (profile.runnable) {
        report.rejectionReason =
            profile.encoder +
            " is selectable for Linux hardware H.264 simulcast FPS preset parity";
    } else {
        report.rejectionReason =
            profile.encoder +
            " is intentionally not runnable for Linux hardware H.264 simulcast FPS preset parity";
    }
    return report;
}

std::vector<GStreamerHardwareEncoderProfile> GStreamerHardwareEncoderProfiles()
{
    std::vector<GStreamerHardwareEncoderProfile> profiles;

    GStreamerHardwareEncoderProfile nvenc;
    nvenc.provider = "gstreamer-nvh264enc";
    nvenc.encoder = "nvh264enc";
    nvenc.memoryFeature = "memory:GLMemory";
    nvenc.encoderInputMemoryFeature = "GLMemory";
    nvenc.pipelineFlavor = "gl-memory-nv12";
    nvenc.encoderInputCaps = "video/x-raw(memory:GLMemory),format=NV12";
    nvenc.requiredElements = {"glupload", "glcolorconvert", "glcolorscale", "videorate", "queue", "appsink", "nvh264enc"};
    nvenc.requiredEncoderProperties = {"bitrate", "max-bitrate", "gop-size", "bframes", "cabac", "preset", "zerolatency"};
    nvenc.bitrateProperty = "bitrate";
    nvenc.maxBitrateProperty = "max-bitrate";
    nvenc.keyframeIntervalProperty = "gop-size";
    nvenc.bFramesProperty = "bframes";
    nvenc.cabacProperty = "cabac";
    nvenc.presetProperty = "preset";
    nvenc.zeroLatencyProperty = "zerolatency";
    nvenc.lowLatencyPreset = "low-latency-hp";
    nvenc.qualityPreset = "hq";
    nvenc.staticEncoderProperties = " rc-mode=cbr strict-gop=true aud=true repeat-sequence-header=true";
    nvenc.bitrateDivisor = 1000;
    nvenc.priority = 0;
    nvenc.runnable = true;
    profiles.push_back(nvenc);

    GStreamerHardwareEncoderProfile nvauto = nvenc;
    nvauto.provider = "gstreamer-nvautogpuh264enc";
    nvauto.encoder = "nvautogpuh264enc";
    nvauto.requiredElements.back() = "nvautogpuh264enc";
    nvauto.priority = 1;
    profiles.push_back(nvauto);

    GStreamerHardwareEncoderProfile qsv;
    qsv.provider = "gstreamer-qsvh264enc";
    qsv.encoder = "qsvh264enc";
    qsv.encoderInputMemoryFeature = "SystemMemoryNV12";
    qsv.pipelineFlavor = "system-memory-nv12";
    qsv.encoderInputCaps = "video/x-raw,format=NV12";
    qsv.requiredElements = {"glupload", "glcolorconvert", "glcolorscale", "gldownload", "videoconvert", "videorate", "queue", "appsink", "qsvh264enc"};
    qsv.requiredEncoderProperties = {"bitrate", "max-bitrate", "gop-size", "b-frames", "rate-control", "idr-interval"};
    qsv.bitrateProperty = "bitrate";
    qsv.maxBitrateProperty = "max-bitrate";
    qsv.keyframeIntervalProperty = "gop-size";
    qsv.bFramesProperty = "b-frames";
    qsv.staticEncoderProperties = " rate-control=cbr idr-interval=0";
    qsv.bitrateDivisor = 1000;
    qsv.priority = 100;
    qsv.runnable = false;
    profiles.push_back(qsv);

    GStreamerHardwareEncoderProfile va;
    va.provider = "gstreamer-vah264enc";
    va.encoder = "vah264enc";
    va.encoderInputMemoryFeature = "SystemMemoryNV12";
    va.pipelineFlavor = "system-memory-nv12";
    va.encoderInputCaps = "video/x-raw,format=NV12";
    va.requiredElements = {"glupload", "glcolorconvert", "glcolorscale", "gldownload", "videoconvert", "videorate", "queue", "appsink", "vah264enc"};
    va.requiredEncoderProperties = {"bitrate", "key-int-max", "b-frames", "cabac", "aud", "rate-control"};
    va.bitrateProperty = "bitrate";
    va.keyframeIntervalProperty = "key-int-max";
    va.bFramesProperty = "b-frames";
    va.cabacProperty = "cabac";
    va.staticEncoderProperties = " aud=true rate-control=cbr";
    va.bitrateDivisor = 1000;
    va.priority = 110;
    va.runnable = false;
    profiles.push_back(va);

    GStreamerHardwareEncoderProfile vulkan;
    vulkan.provider = "gstreamer-vulkanh264enc";
    vulkan.encoder = "vulkanh264enc";
    vulkan.memoryFeature = "memory:VulkanImage";
    vulkan.encoderInputMemoryFeature = "VulkanImage";
    vulkan.pipelineFlavor = "vulkan-image";
    vulkan.encoderInputCaps = "video/x-raw(memory:VulkanImage),format=NV12";
    vulkan.requiredElements = {"vulkanh264enc"};
    vulkan.priority = 1000;
    vulkan.runnable = false;
    profiles.push_back(vulkan);

    std::sort(
        profiles.begin(),
        profiles.end(),
        [](const GStreamerHardwareEncoderProfile& left, const GStreamerHardwareEncoderProfile& right) {
            return left.priority < right.priority;
        }
    );
    return profiles;
}

} // namespace

std::vector<ProviderProbeReport> ProbeHardwareProviders()
{
    std::vector<ProviderProbeReport> reports;
    for (const GStreamerHardwareEncoderProfile& profile : GStreamerHardwareEncoderProfiles()) {
        reports.push_back(ProbeGStreamerHardwareEncoder(profile));
    }
    return reports;
}

const ProviderProbeReport* SelectHardwareSimulcastFpsProvider(
    const std::vector<ProviderProbeReport>& reports)
{
    for (const ProviderProbeReport& report : reports) {
        if (
            report.selectableForSimulcastFps &&
            report.providerTier == "hardware-simulcast-fps"
        ) {
            return &report;
        }
    }
    return nullptr;
}

GStreamerHardwareEncoderProfile FindGStreamerHardwareEncoderProfile(
    const ProviderProbeReport& report)
{
    for (const GStreamerHardwareEncoderProfile& profile : GStreamerHardwareEncoderProfiles()) {
        if (
            profile.provider == report.provider &&
            profile.encoder == report.encoder &&
            profile.runnable
        ) {
            return profile;
        }
    }
    throw std::runtime_error("selected provider does not have a runnable GStreamer hardware profile");
}

} // namespace linuxcapture

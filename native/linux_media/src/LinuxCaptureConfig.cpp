#include "LinuxCaptureConfig.h"
#include "../../shared_abi/CaptureConfigContract.h"

#include <X11/Xlib.h>

#include <algorithm>
#include <cerrno>
#include <cmath>
#include <cstring>
#include <limits>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <vector>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef SYS_pidfd_open
#if defined(__x86_64__)
#define SYS_pidfd_open 434
#endif
#endif

#ifndef SYS_pidfd_getfd
#if defined(__x86_64__)
#define SYS_pidfd_getfd 438
#endif
#endif

namespace linuxcapture {

namespace {

constexpr double kHardwareSimulcastBitrateScaleExponent = 0.75;
constexpr int kHardwareSimulcastMinBitrateBps = 100000;
std::mutex g_x11ErrorMutex;
int g_lastX11ErrorCode = 0;

int GetRequiredInt(Napi::Object object, const char* key)
{
    Napi::Value value = object.Get(key);
    if (!value.IsNumber()) {
        throw std::runtime_error(std::string(key) + " must be a number");
    }
    return value.As<Napi::Number>().Int32Value();
}

uint64_t GetRequiredUint64(Napi::Object object, const char* key)
{
    Napi::Value value = object.Get(key);
    if (!value.IsNumber()) {
        throw std::runtime_error(std::string(key) + " must be a number");
    }

    const double numericValue = value.As<Napi::Number>().DoubleValue();
    if (
        !std::isfinite(numericValue) ||
        numericValue < 1.0 ||
        numericValue > 9007199254740991.0 ||
        std::floor(numericValue) != numericValue
    ) {
        throw std::runtime_error(std::string(key) + " must be a positive safe integer");
    }

    return static_cast<uint64_t>(numericValue);
}

std::string GetRequiredString(Napi::Object object, const char* key)
{
    Napi::Value value = object.Get(key);
    if (!value.IsString()) {
        throw std::runtime_error(std::string(key) + " must be a string");
    }
    return value.As<Napi::String>().Utf8Value();
}

bool GetRequiredBool(Napi::Object object, const char* key)
{
    Napi::Value value = object.Get(key);
    if (!value.IsBoolean()) {
        throw std::runtime_error(std::string(key) + " must be a boolean");
    }
    return value.As<Napi::Boolean>().Value();
}

int ClampInt(int value, int minValue, int maxValue)
{
    return std::min(maxValue, std::max(minValue, value));
}

void ValidateVideoBranchConfig(const VideoBranchConfig& branch)
{
    if (branch.width <= 0 || branch.height <= 0) {
        throw std::runtime_error(
            "video branch " + std::to_string(branch.branchIndex) +
            " requires positive width and height"
        );
    }
    if ((branch.width % 2) != 0 || (branch.height % 2) != 0) {
        throw std::runtime_error(
            "video branch " + std::to_string(branch.branchIndex) +
            " requires even width and height for H.264"
        );
    }
    if (branch.fps <= 0) {
        throw std::runtime_error(
            "video branch " + std::to_string(branch.branchIndex) +
            " requires positive fps"
        );
    }
    if (branch.bitrate <= 0 || branch.maxBitrate <= 0) {
        throw std::runtime_error(
            "video branch " + std::to_string(branch.branchIndex) +
            " requires positive bitrate and maxBitrate"
        );
    }
}

int EvenAtLeastTwo(double value)
{
    if (!std::isfinite(value)) {
        return 0;
    }
    return std::max(2, static_cast<int>(std::floor(value)) & ~1);
}

int64_t BranchPixelRate(const VideoBranchConfig& branch)
{
    return std::max<int64_t>(
        1,
        static_cast<int64_t>(std::max(1, branch.width)) *
            static_cast<int64_t>(std::max(1, branch.height)) *
            static_cast<int64_t>(std::max(1, branch.fps))
    );
}

bool IsBetterPrimaryBitrateSource(
    const VideoBranchConfig& candidate,
    const VideoBranchConfig& current)
{
    const int64_t candidateArea = static_cast<int64_t>(candidate.width) * candidate.height;
    const int64_t currentArea = static_cast<int64_t>(current.width) * current.height;
    if (candidateArea != currentArea) {
        return candidateArea < currentArea;
    }
    if (candidate.fps != current.fps) {
        return candidate.fps < current.fps;
    }
    return candidate.maxBitrate < current.maxBitrate;
}

void ApplyHardwareSimulcastBitrateClamp(
    std::vector<VideoBranchConfig>& branches,
    const std::vector<VideoBranchConfig>& requestedBranches)
{
    if (branches.empty() || requestedBranches.empty()) {
        return;
    }

    const VideoBranchConfig& primary = branches.front();
    const VideoBranchConfig* primarySource = &requestedBranches.front();
    bool foundContainingSource = false;
    for (const VideoBranchConfig& requestedBranch : requestedBranches) {
        if (requestedBranch.width < primary.width || requestedBranch.height < primary.height) {
            continue;
        }
        if (!foundContainingSource || IsBetterPrimaryBitrateSource(requestedBranch, *primarySource)) {
            primarySource = &requestedBranch;
            foundContainingSource = true;
        }
    }

    const int primaryMaxBitrate = std::max(
        kHardwareSimulcastMinBitrateBps,
        primarySource->maxBitrate > 0 ? primarySource->maxBitrate : primarySource->bitrate
    );
    const int primaryTargetBitrate = std::max(
        kHardwareSimulcastMinBitrateBps,
        std::min(
            primaryMaxBitrate,
            primarySource->bitrate > 0 ? primarySource->bitrate : primaryMaxBitrate
        )
    );
    const int primaryMinBitrate = primarySource->minBitrate > 0
        ? std::min(primarySource->minBitrate, primaryMaxBitrate)
        : 0;
    const int64_t primaryPixelRate = BranchPixelRate(primary);

    for (VideoBranchConfig& branch : branches) {
        const double pixelRateRatio = std::min(
            1.0,
            static_cast<double>(BranchPixelRate(branch)) / static_cast<double>(primaryPixelRate)
        );
        const int scaledTargetBitrate = branch.branchIndex == primary.branchIndex
            ? primaryTargetBitrate
            : static_cast<int>(std::llround(
                static_cast<double>(primaryTargetBitrate) *
                std::pow(std::max(0.0, pixelRateRatio), kHardwareSimulcastBitrateScaleExponent)
            ));
        const int scaledMaxBitrate = branch.branchIndex == primary.branchIndex
            ? primaryMaxBitrate
            : static_cast<int>(std::llround(
                static_cast<double>(primaryMaxBitrate) *
                std::pow(std::max(0.0, pixelRateRatio), kHardwareSimulcastBitrateScaleExponent)
            ));
        const int targetBitrate = std::max(
            kHardwareSimulcastMinBitrateBps,
            std::min(primaryMaxBitrate, scaledTargetBitrate)
        );
        const int maxBitrate = std::max(
            targetBitrate,
            std::min(primaryMaxBitrate, scaledMaxBitrate)
        );
        branch.bitrate = targetBitrate;
        branch.maxBitrate = maxBitrate;
        branch.minBitrate = branch.branchIndex == primary.branchIndex && primaryMinBitrate > 0
            ? primaryMinBitrate
            : std::min(maxBitrate, kHardwareSimulcastMinBitrateBps);
    }
}

VideoBranchConfig ScaleBranchToFitSourceAspect(
    const VideoBranchConfig& branch,
    int sourceWidth,
    int sourceHeight,
    int fallbackDivisor)
{
    VideoBranchConfig clamped = branch;
    if (sourceWidth <= 0 || sourceHeight <= 0) {
        ValidateVideoBranchConfig(clamped);
        return clamped;
    }

    const double scale = std::min({
        1.0,
        static_cast<double>(branch.width) / static_cast<double>(sourceWidth),
        static_cast<double>(branch.height) / static_cast<double>(sourceHeight)
    });
    clamped.width = EvenAtLeastTwo(static_cast<double>(sourceWidth) * scale);
    clamped.height = EvenAtLeastTwo(static_cast<double>(sourceHeight) * scale);

    if (fallbackDivisor > 1 && (clamped.width >= sourceWidth || clamped.height >= sourceHeight)) {
        clamped.width = EvenAtLeastTwo(static_cast<double>(sourceWidth) / static_cast<double>(fallbackDivisor));
        clamped.height = EvenAtLeastTwo(static_cast<double>(sourceHeight) / static_cast<double>(fallbackDivisor));
    }

    ValidateVideoBranchConfig(clamped);
    return clamped;
}

void ApplySourceSizeClamp(CaptureConfig& config)
{
    if (config.sourceWidth <= 0 || config.sourceHeight <= 0 || config.videoBranches.empty()) {
        return;
    }

    const std::vector<VideoBranchConfig> requestedBranches = config.videoBranches;
    std::vector<VideoBranchConfig> clampedBranches;
    VideoBranchConfig primary = ScaleBranchToFitSourceAspect(
        config.videoBranches.front(),
        config.sourceWidth,
        config.sourceHeight,
        1
    );
    primary.branchIndex = 0;
    clampedBranches.push_back(primary);
    int previousWidth = primary.width;
    int previousHeight = primary.height;
    int previousFps = primary.fps;

    for (size_t index = 1; index < config.videoBranches.size(); ++index) {
        VideoBranchConfig branch = ScaleBranchToFitSourceAspect(
            config.videoBranches[index],
            primary.width,
            primary.height,
            static_cast<int>(1 << index)
        );
        branch.branchIndex = static_cast<int>(index);
        if (
            branch.width >= previousWidth ||
            branch.height >= previousHeight ||
            branch.fps >= previousFps ||
            branch.width < 2 ||
            branch.height < 2
        ) {
            continue;
        }
        const bool duplicate = std::any_of(
            clampedBranches.begin(),
            clampedBranches.end(),
            [&](const VideoBranchConfig& existing) {
                return existing.width == branch.width &&
                    existing.height == branch.height &&
                    existing.fps == branch.fps;
            }
        );
        if (duplicate) {
            continue;
        }
        clampedBranches.push_back(branch);
        previousWidth = branch.width;
        previousHeight = branch.height;
        previousFps = branch.fps;
    }

    config.width = primary.width;
    config.height = primary.height;
    if (config.encoderRequirement == "hardware") {
        ApplyHardwareSimulcastBitrateClamp(clampedBranches, requestedBranches);
        config.bitrate = clampedBranches.front().bitrate;
        config.minBitrate = clampedBranches.front().minBitrate;
        config.maxBitrate = clampedBranches.front().maxBitrate;
    }
    config.videoBranches = clampedBranches;
}

VideoBranchConfig BuildPrimaryVideoBranch(const CaptureConfig& config)
{
    VideoBranchConfig branch;
    branch.branchIndex = 0;
    branch.width = config.width;
    branch.height = config.height;
    branch.fps = config.fps;
    branch.bitrate = config.bitrate;
    branch.minBitrate = config.minBitrate;
    branch.maxBitrate = config.maxBitrate;
    ValidateVideoBranchConfig(branch);
    return branch;
}

VideoBranchConfig ParseSecondaryVideoBranch(Napi::Object rawBranch, int branchIndex, const CaptureConfig& config)
{
    VideoBranchConfig branch;
    branch.branchIndex = branchIndex;
    branch.width = GetRequiredInt(rawBranch, "width");
    branch.height = GetRequiredInt(rawBranch, "height");
    branch.fps = GetRequiredInt(rawBranch, "fps");
    branch.bitrate = GetRequiredInt(rawBranch, "bitrate");
    branch.maxBitrate = branch.bitrate;
    branch.minBitrate = std::min(std::max(config.minBitrate, 1), branch.bitrate);
    ValidateVideoBranchConfig(branch);
    return branch;
}

Napi::Object GetRequiredObject(Napi::Object object, const char* key)
{
    Napi::Value value = object.Get(key);
    if (!value.IsObject()) {
        throw std::runtime_error(std::string(key) + " must be an object");
    }
    return value.As<Napi::Object>();
}

} // namespace

int DuplicateChildFd(pid_t pid, int targetFd)
{
    if (pid <= 0) {
        throw std::runtime_error("pid must be positive");
    }
    if (targetFd < 0) {
        throw std::runtime_error("targetFd must be non-negative");
    }

    const int pidFd = static_cast<int>(syscall(SYS_pidfd_open, pid, 0));
    if (pidFd < 0) {
        const int savedErrno = errno;
        throw std::runtime_error(
            "pidfd_open failed for portal helper pid " + std::to_string(pid) +
            ": " + std::strerror(savedErrno)
        );
    }

    const int duplicatedFd = static_cast<int>(syscall(SYS_pidfd_getfd, pidFd, targetFd, 0));
    const int savedErrno = errno;
    close(pidFd);

    if (duplicatedFd < 0) {
        throw std::runtime_error(
            "pidfd_getfd failed for portal helper pid " + std::to_string(pid) +
            " fd " + std::to_string(targetFd) +
            ": " + std::strerror(savedErrno)
        );
    }

    return duplicatedFd;
}

void ParseLinuxAudioConfig(Napi::Object linuxAudio, const std::string& requestedAudioMode, CaptureConfig& config)
{
    const std::string resolvedMode = GetRequiredString(linuxAudio, "mode");
    if (requestedAudioMode == "process" && resolvedMode != "process") {
        throw std::runtime_error("linuxAudio.mode must be \"process\" for selected-process audio");
    }
    if ((requestedAudioMode == "system" || requestedAudioMode == "auto") && resolvedMode != "system") {
        throw std::runtime_error("linuxAudio.mode must be \"system\" for system audio");
    }

    config.audioPipeWireTargetObjects.clear();
    config.audioSources.clear();

    Napi::Value rawTargetObjects = linuxAudio.Get("pipeWireTargetObjects");
    if (!rawTargetObjects.IsArray()) {
        throw std::runtime_error("linuxAudio.pipeWireTargetObjects must be an array");
    }
    Napi::Array targetObjects = rawTargetObjects.As<Napi::Array>();
    for (uint32_t index = 0; index < targetObjects.Length(); ++index) {
        Napi::Value targetObjectValue = targetObjects.Get(index);
        if (!targetObjectValue.IsNumber()) {
            throw std::runtime_error("linuxAudio.pipeWireTargetObjects entries must be numbers");
        }
        const int targetObject = targetObjectValue.As<Napi::Number>().Int32Value();
        if (targetObject <= 0) {
            throw std::runtime_error("linuxAudio.pipeWireTargetObjects entries must be positive");
        }
        config.audioPipeWireTargetObjects.push_back(static_cast<uint32_t>(targetObject));
    }
    if (config.audioPipeWireTargetObjects.empty()) {
        throw std::runtime_error("requested Linux audio is unavailable: no PipeWire target objects were provided");
    }

    Napi::Value rawSources = linuxAudio.Get("pipeWireAudioSources");
    if (rawSources.IsArray()) {
        Napi::Array sources = rawSources.As<Napi::Array>();
        for (uint32_t index = 0; index < sources.Length(); ++index) {
            Napi::Value rawSource = sources.Get(index);
            if (!rawSource.IsObject()) {
                continue;
            }
            Napi::Object sourceInfo = rawSource.As<Napi::Object>();
            AudioSourceMetadata metadata;
            if (sourceInfo.Get("pipeWireTargetObject").IsNumber()) {
                metadata.pipeWireTargetObject = static_cast<uint32_t>(
                    sourceInfo.Get("pipeWireTargetObject").As<Napi::Number>().Uint32Value()
                );
            }
            if (sourceInfo.Get("pipeWireNodeId").IsNumber()) {
                metadata.pipeWireNodeId = static_cast<uint32_t>(
                    sourceInfo.Get("pipeWireNodeId").As<Napi::Number>().Uint32Value()
                );
            }
            if (sourceInfo.Get("pipeWireObjectSerial").IsNumber()) {
                metadata.pipeWireObjectSerial = static_cast<uint32_t>(
                    sourceInfo.Get("pipeWireObjectSerial").As<Napi::Number>().Uint32Value()
                );
            }
            if (sourceInfo.Get("processId").IsNumber()) {
                metadata.processId = static_cast<uint32_t>(
                    sourceInfo.Get("processId").As<Napi::Number>().Uint32Value()
                );
            }
            if (sourceInfo.Get("applicationName").IsString()) {
                metadata.applicationName = sourceInfo.Get("applicationName").As<Napi::String>().Utf8Value();
            }
            if (sourceInfo.Get("processBinary").IsString()) {
                metadata.processBinary = sourceInfo.Get("processBinary").As<Napi::String>().Utf8Value();
            }
            if (sourceInfo.Get("nodeName").IsString()) {
                metadata.nodeName = sourceInfo.Get("nodeName").As<Napi::String>().Utf8Value();
            }
            if (sourceInfo.Get("mediaName").IsString()) {
                metadata.mediaName = sourceInfo.Get("mediaName").As<Napi::String>().Utf8Value();
            }
            if (sourceInfo.Get("targetObject").IsString()) {
                metadata.targetObject = sourceInfo.Get("targetObject").As<Napi::String>().Utf8Value();
            }
            config.audioSources.push_back(metadata);
        }
    }
    if (config.audioSources.size() != config.audioPipeWireTargetObjects.size()) {
        config.audioSources.clear();
        for (const uint32_t targetObject : config.audioPipeWireTargetObjects) {
            AudioSourceMetadata metadata;
            metadata.pipeWireTargetObject = targetObject;
            config.audioSources.push_back(metadata);
        }
    }
}

namespace {

int CaptureX11Error(Display*, XErrorEvent* error)
{
    g_lastX11ErrorCode = error ? error->error_code : 0;
    return 0;
}

XWindowAttributes ReadX11WindowAttributesOrThrow(Display* display, Window window, const std::string& context)
{
    if (!display) {
        throw std::runtime_error(context + " requires an open X11 display");
    }

    XWindowAttributes attributes{};
    std::lock_guard<std::mutex> errorLock(g_x11ErrorMutex);
    g_lastX11ErrorCode = 0;
    XErrorHandler previousHandler = XSetErrorHandler(CaptureX11Error);
    const Status status = XGetWindowAttributes(display, window, &attributes);
    XSync(display, False);
    const int x11ErrorCode = g_lastX11ErrorCode;
    XSetErrorHandler(previousHandler);

    if (status == 0 || x11ErrorCode != 0) {
        throw std::runtime_error(
            context +
            " failed XGetWindowAttributes for XID " +
            std::to_string(static_cast<unsigned long long>(window)) +
            " with X11 error code " +
            std::to_string(x11ErrorCode)
        );
    }
    return attributes;
}

void ValidateX11RootRegionOrThrow(
    Display* display,
    int sourceX,
    int sourceY,
    int sourceWidth,
    int sourceHeight,
    const std::string& context)
{
    if (!display) {
        throw std::runtime_error(context + " requires an open X11 display");
    }
    if (sourceX < 0 || sourceY < 0) {
        throw std::runtime_error(
            context +
            " received negative root-coordinate geometry; "
            "root-origin normalization is not implemented"
        );
    }
    if (sourceWidth <= 0 || sourceHeight <= 0) {
        throw std::runtime_error(context + " requires positive width and height");
    }

    const int64_t endX = static_cast<int64_t>(sourceX) + static_cast<int64_t>(sourceWidth) - 1;
    const int64_t endY = static_cast<int64_t>(sourceY) + static_cast<int64_t>(sourceHeight) - 1;
    if (
        endX > std::numeric_limits<int>::max() ||
        endY > std::numeric_limits<int>::max() ||
        endX < sourceX ||
        endY < sourceY
    ) {
        throw std::runtime_error(context + " geometry overflows ximagesrc coordinates");
    }

    const int screen = DefaultScreen(display);
    const int rootWidth = DisplayWidth(display, screen);
    const int rootHeight = DisplayHeight(display, screen);
    if (rootWidth <= 0 || rootHeight <= 0) {
        throw std::runtime_error(context + " could not read positive root display geometry");
    }
    if (endX >= rootWidth || endY >= rootHeight) {
        throw std::runtime_error(
            context +
            " geometry exceeds root display bounds " +
            std::to_string(rootWidth) +
            "x" +
            std::to_string(rootHeight)
        );
    }
}

void ClampX11WindowRootRegionOrThrow(
    Display* display,
    int& sourceX,
    int& sourceY,
    int& sourceWidth,
    int& sourceHeight,
    const std::string& context)
{
    if (!display) {
        throw std::runtime_error(context + " requires an open X11 display");
    }
    if (sourceWidth <= 0 || sourceHeight <= 0) {
        throw std::runtime_error(context + " requires positive width and height");
    }

    const int screen = DefaultScreen(display);
    const int rootWidth = DisplayWidth(display, screen);
    const int rootHeight = DisplayHeight(display, screen);
    if (rootWidth <= 0 || rootHeight <= 0) {
        throw std::runtime_error(context + " could not read positive root display geometry");
    }

    const int64_t unclampedLeft = sourceX;
    const int64_t unclampedTop = sourceY;
    const int64_t unclampedRight = static_cast<int64_t>(sourceX) + static_cast<int64_t>(sourceWidth) - 1;
    const int64_t unclampedBottom = static_cast<int64_t>(sourceY) + static_cast<int64_t>(sourceHeight) - 1;
    if (
        unclampedRight > std::numeric_limits<int>::max() ||
        unclampedBottom > std::numeric_limits<int>::max() ||
        unclampedRight < unclampedLeft ||
        unclampedBottom < unclampedTop
    ) {
        throw std::runtime_error(context + " geometry overflows ximagesrc coordinates");
    }

    const int64_t clampedLeft = std::max<int64_t>(0, unclampedLeft);
    const int64_t clampedTop = std::max<int64_t>(0, unclampedTop);
    const int64_t clampedRight = std::min<int64_t>(static_cast<int64_t>(rootWidth) - 1, unclampedRight);
    const int64_t clampedBottom = std::min<int64_t>(static_cast<int64_t>(rootHeight) - 1, unclampedBottom);
    if (clampedRight < clampedLeft || clampedBottom < clampedTop) {
        throw std::runtime_error(context + " rejected X11 window outside root display bounds");
    }

    sourceX = static_cast<int>(clampedLeft);
    sourceY = static_cast<int>(clampedTop);
    sourceWidth = static_cast<int>(clampedRight - clampedLeft + 1);
    sourceHeight = static_cast<int>(clampedBottom - clampedTop + 1);
}

void ValidateX11WindowSourceOrThrow(CaptureConfig& config)
{
    if (config.sourceHandle == 0) {
        throw std::runtime_error("Linux x11 window capture requires a positive source.handle XID");
    }

    std::unique_ptr<Display, decltype(&XCloseDisplay)> display(XOpenDisplay(nullptr), XCloseDisplay);
    if (!display) {
        throw std::runtime_error("Linux x11 window capture requires DISPLAY to open an X11 display");
    }

    const Window window = static_cast<Window>(config.sourceHandle);
    const XWindowAttributes attributes = ReadX11WindowAttributesOrThrow(
        display.get(),
        window,
        "Linux x11 window capture validation"
    );
    if (attributes.map_state == IsUnmapped) {
        throw std::runtime_error("Linux x11 window capture rejected unmapped X11 window");
    }
    if (attributes.map_state == IsUnviewable) {
        throw std::runtime_error("Linux x11 window capture rejected unviewable or minimized X11 window");
    }
    if (attributes.map_state != IsViewable) {
        throw std::runtime_error(
            "Linux x11 window capture rejected X11 window with unsupported map_state " +
            std::to_string(attributes.map_state)
        );
    }
    if (attributes.width <= 0 || attributes.height <= 0) {
        throw std::runtime_error("Linux x11 window capture rejected zero-size X11 window");
    }

    Window child = None;
    int rootX = 0;
    int rootY = 0;
    std::lock_guard<std::mutex> errorLock(g_x11ErrorMutex);
    g_lastX11ErrorCode = 0;
    XErrorHandler previousHandler = XSetErrorHandler(CaptureX11Error);
    const Status translateStatus = XTranslateCoordinates(
        display.get(),
        window,
        RootWindowOfScreen(attributes.screen),
        0,
        0,
        &rootX,
        &rootY,
        &child
    );
    XSync(display.get(), False);
    const int x11ErrorCode = g_lastX11ErrorCode;
    XSetErrorHandler(previousHandler);
    if (translateStatus == 0 || x11ErrorCode != 0) {
        throw std::runtime_error(
            "Linux x11 window capture validation failed XTranslateCoordinates for XID " +
            std::to_string(static_cast<unsigned long long>(window)) +
            " with X11 error code " +
            std::to_string(x11ErrorCode)
        );
    }

    int captureX = rootX;
    int captureY = rootY;
    int captureWidth = attributes.width;
    int captureHeight = attributes.height;
    ClampX11WindowRootRegionOrThrow(
        display.get(),
        captureX,
        captureY,
        captureWidth,
        captureHeight,
        "Linux x11 window capture visible root-region validation"
    );

    config.sourceX = captureX;
    config.sourceY = captureY;
    config.sourceWidth = captureWidth;
    config.sourceHeight = captureHeight;
}

void ValidateX11MonitorGeometryOrThrow(const CaptureConfig& config)
{
    std::unique_ptr<Display, decltype(&XCloseDisplay)> display(XOpenDisplay(nullptr), XCloseDisplay);
    if (!display) {
        throw std::runtime_error("Linux x11 monitor capture requires DISPLAY to open an X11 display");
    }
    ValidateX11RootRegionOrThrow(
        display.get(),
        config.sourceX,
        config.sourceY,
        config.sourceWidth,
        config.sourceHeight,
        "Linux x11 monitor capture"
    );
}

} // namespace

CaptureConfig ParseCaptureConfig(Napi::Value value)
{
    if (!value.IsObject()) {
        throw std::runtime_error("captureSetup requires one canonical native capture DTO");
    }

    Napi::Object request = value.As<Napi::Object>();
    capturecontract::LinuxFields(request);
    Napi::Object source = GetRequiredObject(request, "source");
    Napi::Object capture = GetRequiredObject(request, "capture");
    capturecontract::CaptureFields(capture);
    Napi::Object audio = GetRequiredObject(request, "audio");

    const std::string backend = GetRequiredString(source, "backend");
    if (backend != "portal" && backend != "x11") {
        throw std::runtime_error("Linux native capture requires source.backend to be \"portal\" or \"x11\"");
    }
    const std::string sourceKind = GetRequiredString(source, "kind");
    if (sourceKind != "window" && sourceKind != "monitor") {
        throw std::runtime_error("source.kind must be \"window\" or \"monitor\"");
    }

    if (backend == "x11" && sourceKind == "monitor") {
        capturecontract::ExactFields(source, {"backend", "kind", "handle", "geometry"}, {}, "source");
    } else {
        capturecontract::ExactFields(source, {"backend", "kind", "handle"}, {}, "source");
    }
    capturecontract::ExactFields(audio, {"mode"}, {"processIds"}, "audio");
    CaptureConfig config;
    config.sourceBackend = backend;
    config.sourceKind = sourceKind;
    config.width = GetRequiredInt(capture, "width");
    config.height = GetRequiredInt(capture, "height");
    config.fps = GetRequiredInt(capture, "fps");
    config.bitrate = GetRequiredInt(capture, "bitrate");
    config.minBitrate = GetRequiredInt(capture, "minBitrate");
    config.maxBitrate = GetRequiredInt(capture, "maxBitrate");
    config.temporalLayerCount = ClampInt(GetRequiredInt(capture, "temporalLayerCount"), 1, 3);
    config.gopSize = ClampInt(GetRequiredInt(capture, "gopSize"), 1, 600);
    config.bFrames = 0;
    config.enableCABAC = GetRequiredBool(capture, "enableCABAC");
    config.lowLatencyMode = GetRequiredBool(capture, "lowLatencyMode");
    config.encoderRequirement = GetRequiredString(capture, "encoderRequirement");
    if (config.encoderRequirement != "hardware") {
        throw std::runtime_error("Linux capture.encoderRequirement must be \"hardware\"");
    }
    config.audioMode = GetRequiredString(audio, "mode");

    if (backend == "portal") {
        Napi::Object portal = GetRequiredObject(request, "portal");

        config.pipeWireFd = GetRequiredInt(portal, "pipeWireFd");
        config.pipeWireNodeId = static_cast<uint32_t>(GetRequiredInt(portal, "pipeWireNodeId"));
        config.sourceType = static_cast<uint32_t>(GetRequiredInt(portal, "sourceType"));
        Napi::Object streamSize = GetRequiredObject(portal, "streamSize");
        capturecontract::ExactFields(streamSize, {"width", "height"}, {}, "portal.streamSize");
        config.sourceWidth = GetRequiredInt(streamSize, "width");
        config.sourceHeight = GetRequiredInt(streamSize, "height");
        if (config.sourceWidth <= 0 || config.sourceHeight <= 0) {
            throw std::runtime_error("portal.streamSize width and height must be positive");
        }
        if (portal.Get("label").IsString()) {
            config.label = portal.Get("label").As<Napi::String>().Utf8Value();
        }
        if (portal.Get("streamId").IsString()) {
            config.streamId = portal.Get("streamId").As<Napi::String>().Utf8Value();
        }
        if (portal.Get("mappingId").IsString()) {
            config.mappingId = portal.Get("mappingId").As<Napi::String>().Utf8Value();
        }
        if (portal.Get("pipeWireSerial").IsNumber()) {
            config.pipeWireSerial = static_cast<uint64_t>(portal.Get("pipeWireSerial").As<Napi::Number>().Int64Value());
        }
        if (portal.Get("restoreTokenUsed").IsBoolean()) {
            config.restoreTokenUsed = portal.Get("restoreTokenUsed").As<Napi::Boolean>().Value();
        }
        if (portal.Get("restoreTokenUpdated").IsBoolean()) {
            config.restoreTokenUpdated = portal.Get("restoreTokenUpdated").As<Napi::Boolean>().Value();
        }

        if (config.pipeWireFd < 0 || config.pipeWireNodeId == 0) {
            throw std::runtime_error("portal.pipeWireFd and portal.pipeWireNodeId are required");
        }
    } else if (backend == "x11") {
        if (sourceKind == "window") {
            config.sourceHandle = GetRequiredUint64(source, "handle");
            ValidateX11WindowSourceOrThrow(config);
        } else if (sourceKind == "monitor") {
            Napi::Value handle = source.Get("handle");
            if (!handle.IsNull()) {
                throw std::runtime_error("source.handle must be null for Linux x11 monitor capture");
            }
            Napi::Object geometry = GetRequiredObject(source, "geometry");
            capturecontract::ExactFields(geometry, {"x", "y", "width", "height"}, {}, "source.geometry");
            config.sourceX = GetRequiredInt(geometry, "x");
            config.sourceY = GetRequiredInt(geometry, "y");
            config.sourceWidth = GetRequiredInt(geometry, "width");
            config.sourceHeight = GetRequiredInt(geometry, "height");
            if (config.sourceWidth <= 0 || config.sourceHeight <= 0) {
                throw std::runtime_error("source.geometry width and height must be positive for Linux x11 monitor capture");
            }
            ValidateX11MonitorGeometryOrThrow(config);
        }
    }
    if (config.audioMode != "none" && config.audioMode != "system" && config.audioMode != "auto") {
        if (config.audioMode != "process") {
            throw std::runtime_error("unsupported Linux audio mode: " + config.audioMode);
        }
    }

    if (config.audioMode == "system" || config.audioMode == "auto" || config.audioMode == "process") {
        Napi::Object linuxAudio = GetRequiredObject(request, "linuxAudio");
        ParseLinuxAudioConfig(linuxAudio, config.audioMode, config);
    }

    Napi::Object topology = GetRequiredObject(capture, "topology");
    const std::string topologyMode = GetRequiredString(topology, "mode");
    if (topologyMode != "direct" && topologyMode != "topology") {
        throw std::runtime_error("capture.topology.mode must be \"direct\" or \"topology\"");
    }
    config.videoBranches.push_back(BuildPrimaryVideoBranch(config));
    Napi::Value rawBranches = topology.Get("branches");
    if (!rawBranches.IsArray()) {
        throw std::runtime_error("capture.topology.branches must be an array");
    }
    if (topologyMode == "topology") {
        Napi::Array branches = rawBranches.As<Napi::Array>();
        if (branches.Length() > 2) {
            throw std::runtime_error("Linux Wayland parity supports one primary branch and at most two secondary branches");
        }
        for (uint32_t index = 0; index < branches.Length(); ++index) {
            Napi::Value branchValue = branches.Get(index);
            if (!branchValue.IsObject()) {
                throw std::runtime_error("capture.topology.branches entries must be objects");
            }
            config.videoBranches.push_back(
                ParseSecondaryVideoBranch(branchValue.As<Napi::Object>(), static_cast<int>(index + 1), config)
            );
        }
    }

    ApplySourceSizeClamp(config);
    return config;
}

} // namespace linuxcapture

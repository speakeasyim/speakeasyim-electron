#include "H264CapabilityProfile.h"

#include <mutex>
#include <stdexcept>
#include <string>

namespace nativesender {

namespace {

std::mutex g_profileMutex;
std::string g_preferredProfileLevelId = "42e01f";

webrtc::CodecParameterMap BuildFormatParameters(const char* profileLevelId)
{
    return {
        {"profile-level-id", profileLevelId},
        {"packetization-mode", "1"},
        {"level-asymmetry-allowed", "1"}
    };
}

const absl::InlinedVector<webrtc::ScalabilityMode, webrtc::kScalabilityModeCount>&
GetSupportedScalabilityModes()
{
    static const absl::InlinedVector<webrtc::ScalabilityMode, webrtc::kScalabilityModeCount> modes = {
        webrtc::ScalabilityMode::kL1T1,
        webrtc::ScalabilityMode::kL1T2,
        webrtc::ScalabilityMode::kL1T3
    };
    return modes;
}

webrtc::SdpVideoFormat BuildConstrainedBaselineFormat(const std::string& profileLevelId)
{
    return webrtc::SdpVideoFormat(
        "H264",
        BuildFormatParameters(profileLevelId.c_str()),
        GetSupportedScalabilityModes());
}

} // namespace

void SetPreferredH264CapabilityProfileLevelId(const std::string& profileLevelId)
{
    if (profileLevelId.size() != 6 || profileLevelId.substr(0, 4) != "42e0" ||
        profileLevelId.find_first_not_of("0123456789abcdef") != std::string::npos ||
        std::stoi(profileLevelId.substr(4), nullptr, 16) > 0x34) {
        throw std::invalid_argument("native H264 capability requires constrained baseline at level 5.2 or below");
    }
    std::lock_guard<std::mutex> lock(g_profileMutex);
    g_preferredProfileLevelId = profileLevelId;
}

std::string GetPreferredH264CapabilityProfileLevelId()
{
    std::lock_guard<std::mutex> lock(g_profileMutex);
    return g_preferredProfileLevelId;
}

std::vector<webrtc::SdpVideoFormat> BuildAdvertisedH264Formats()
{
    return {
        BuildConstrainedBaselineFormat(GetPreferredH264CapabilityProfileLevelId())
    };
}

} // namespace nativesender

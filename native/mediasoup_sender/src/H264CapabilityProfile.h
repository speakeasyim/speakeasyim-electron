#pragma once

#include <api/video_codecs/sdp_video_format.h>
#include <string>
#include <vector>

namespace nativesender {

void SetPreferredH264CapabilityProfileLevelId(const std::string& profileLevelId);
std::string GetPreferredH264CapabilityProfileLevelId();
std::vector<webrtc::SdpVideoFormat> BuildAdvertisedH264Formats();

} // namespace nativesender

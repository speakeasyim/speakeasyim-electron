#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

namespace nativesender {

inline constexpr char kMediaE2eeVersion[] = "speakeasy-media-e2ee-v4";
inline constexpr size_t kMediaFrameDigestLength = 32;
inline constexpr size_t kMediaFrameSignatureLength = 64;
inline constexpr size_t kMediaH264SignatureWireLength = 2 * kMediaFrameSignatureLength;
inline constexpr char kMediaFrameDigestFrameType[] = "frame-digest";

struct MediaFrameSignatureIdentity {
    std::string serverProfileId;
    std::string roomId;
    std::string roomIncarnationId;
    std::string mlsGroupId;
    std::string mediaSurfaceType;
    std::string mediaSurfaceId;
    std::string senderDeviceId;
    std::string mediaStreamId;
    std::string kind;
    std::string codec;
};

std::vector<uint8_t> Sha256(const uint8_t* data, size_t size);

std::array<uint8_t, kMediaH264SignatureWireLength> EncodeH264SignatureTrailer(
    const std::array<uint8_t, kMediaFrameSignatureLength>& signature);

uint32_t H264AvccWireNalLength(size_t bodyLength, bool finalSegment);

std::vector<uint8_t> EncodeMediaFrameContext(
    const MediaFrameSignatureIdentity& identity,
    std::string_view frameType,
    uint32_t epoch,
    uint64_t counter,
    uint32_t segmentIndex,
    const std::vector<uint8_t>& clearBytes);

std::vector<uint8_t> MediaFrameDigestMessage(
    const MediaFrameSignatureIdentity& identity,
    uint32_t epoch,
    uint64_t counter,
    const std::vector<uint8_t>& body);

std::vector<uint8_t> MediaFrameDigestMessageFromDigest(
    const MediaFrameSignatureIdentity& identity,
    uint32_t epoch,
    uint64_t counter,
    const std::array<uint8_t, kMediaFrameDigestLength>& digest);

}

#include "MediaFrameSignature.h"

#ifdef _WIN32
#include <windows.h>
#include <bcrypt.h>
#else
#include <openssl/sha.h>
#endif

#include <algorithm>
#include <limits>
#include <stdexcept>
#include <string_view>

namespace nativesender {
namespace {

void U32(std::vector<uint8_t>* output, uint32_t value) {
    output->push_back(static_cast<uint8_t>(value >> 24));
    output->push_back(static_cast<uint8_t>(value >> 16));
    output->push_back(static_cast<uint8_t>(value >> 8));
    output->push_back(static_cast<uint8_t>(value));
}

void U64(std::vector<uint8_t>* output, uint64_t value) {
    for (int shift = 56; shift >= 0; shift -= 8) output->push_back(static_cast<uint8_t>(value >> shift));
}

void Field(std::vector<uint8_t>* output, std::string_view value) {
    U32(output, static_cast<uint32_t>(value.size()));
    output->insert(output->end(), value.begin(), value.end());
}

void Field(std::vector<uint8_t>* output, const std::vector<uint8_t>& value) {
    U32(output, static_cast<uint32_t>(value.size()));
    output->insert(output->end(), value.begin(), value.end());
}

}  // namespace

std::vector<uint8_t> Sha256(const uint8_t* data, size_t size) {
    std::vector<uint8_t> output(kMediaFrameDigestLength);
#ifdef _WIN32
    BCRYPT_ALG_HANDLE algorithm = nullptr;
    BCRYPT_HASH_HANDLE hash = nullptr;
    DWORD objectLength = 0;
    DWORD resultLength = 0;
    if (BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0) < 0
        || BCryptGetProperty(algorithm, BCRYPT_OBJECT_LENGTH, reinterpret_cast<PUCHAR>(&objectLength), sizeof(objectLength), &resultLength, 0) < 0) {
        if (algorithm) BCryptCloseAlgorithmProvider(algorithm, 0);
        throw std::runtime_error("SHA-256 provider failed");
    }
    std::vector<uint8_t> object(objectLength);
    const bool ok = BCryptCreateHash(algorithm, &hash, object.data(), objectLength, nullptr, 0, 0) >= 0
        && BCryptHashData(hash, const_cast<PUCHAR>(data), static_cast<ULONG>(size), 0) >= 0
        && BCryptFinishHash(hash, output.data(), static_cast<ULONG>(output.size()), 0) >= 0;
    if (hash) BCryptDestroyHash(hash);
    BCryptCloseAlgorithmProvider(algorithm, 0);
    if (!ok) throw std::runtime_error("SHA-256 failed");
#else
    SHA256(data, size, output.data());
#endif
    return output;
}

std::array<uint8_t, kMediaH264SignatureWireLength> EncodeH264SignatureTrailer(
    const std::array<uint8_t, kMediaFrameSignatureLength>& signature) {
    static constexpr char digits[] = "0123456789abcdef";
    std::array<uint8_t, kMediaH264SignatureWireLength> output{};
    for (size_t index = 0; index < signature.size(); ++index) {
        output[index * 2] = static_cast<uint8_t>(digits[signature[index] >> 4]);
        output[index * 2 + 1] = static_cast<uint8_t>(digits[signature[index] & 0x0f]);
    }
    return output;
}

uint32_t H264AvccWireNalLength(size_t bodyLength, bool finalSegment) {
    const size_t trailerLength = finalSegment ? kMediaH264SignatureWireLength : 0;
    if (bodyLength > std::numeric_limits<uint32_t>::max() - trailerLength) {
        throw std::length_error("encrypted AVCC NAL length exceeds uint32");
    }
    return static_cast<uint32_t>(bodyLength + trailerLength);
}

std::vector<uint8_t> EncodeMediaFrameContext(
    const MediaFrameSignatureIdentity& identity,
    std::string_view frameType,
    uint32_t epoch,
    uint64_t counter,
    uint32_t segmentIndex,
    const std::vector<uint8_t>& clearBytes) {
    std::vector<uint8_t> output;
    const std::array<const std::string*, 10> values = {
        &identity.serverProfileId, &identity.roomId, &identity.roomIncarnationId, &identity.mlsGroupId,
        &identity.mediaSurfaceType, &identity.mediaSurfaceId, &identity.senderDeviceId,
        &identity.mediaStreamId, &identity.kind, &identity.codec
    };
    Field(&output, kMediaE2eeVersion);
    for (const std::string* value : values) {
        if (value->empty()) throw std::runtime_error("media frame context string field is required");
        Field(&output, *value);
    }
    if (frameType.empty()) throw std::runtime_error("media frame context string field frameType is required");
    Field(&output, frameType);
    U32(&output, epoch);
    U64(&output, counter);
    U32(&output, segmentIndex);
    Field(&output, clearBytes);
    return output;
}

std::vector<uint8_t> MediaFrameDigestMessage(
    const MediaFrameSignatureIdentity& identity,
    uint32_t epoch,
    uint64_t counter,
    const std::vector<uint8_t>& body) {
    const auto digestBytes = Sha256(body.data(), body.size());
    std::array<uint8_t, kMediaFrameDigestLength> digest{};
    std::copy(digestBytes.begin(), digestBytes.end(), digest.begin());
    return MediaFrameDigestMessageFromDigest(identity, epoch, counter, digest);
}

std::vector<uint8_t> MediaFrameDigestMessageFromDigest(
    const MediaFrameSignatureIdentity& identity,
    uint32_t epoch,
    uint64_t counter,
    const std::array<uint8_t, kMediaFrameDigestLength>& digest) {
    return EncodeMediaFrameContext(
        identity,
        kMediaFrameDigestFrameType,
        epoch,
        counter,
        0,
        std::vector<uint8_t>(digest.begin(), digest.end()));
}

}

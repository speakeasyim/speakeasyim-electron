#include "MediaFrameEncryptor.h"
#include "MediaFrameAnnexBCodec.h"
#include "MediaFrameSignature.h"
#include "SenderStallDiagnostics.h"

#ifdef _WIN32
#include <windows.h>
#include <bcrypt.h>
#else
#include <openssl/core_names.h>
#include <openssl/evp.h>
#include <openssl/params.h>
#endif
#include "monocypher-ed25519.h"

#include <algorithm>
#include <array>
#include <cstring>
#include <limits>
#include <optional>
#include <stdexcept>
#include <string_view>

namespace nativesender {
namespace {

constexpr const char* kVersion = kMediaE2eeVersion;
constexpr uint8_t kMagic[] = {0x53, 0x45, 0x4d, 0x33};
constexpr size_t kHeaderLength = 16;
constexpr size_t kTagLength = 16;
constexpr size_t kH264ExtensionClassifierBytes = 3;
static_assert(
    MediaFrameEncryptor::MinimumVideoCryptoOverheadBytesPerFrame ==
    kHeaderLength + kTagLength + kMediaH264SignatureWireLength);

std::string RequireString(const nlohmann::json& object, const char* name) {
    const auto& value = object.at(name);
    if (!value.is_string() || value.get_ref<const std::string&>().empty()) {
        throw std::runtime_error(std::string(name) + " is required");
    }
    return value.get<std::string>();
}

uint32_t RequireEpoch(const nlohmann::json& value) {
    if (!value.is_number_unsigned() || value.get<uint64_t>() > UINT32_MAX) {
        throw std::runtime_error("epoch must be uint32");
    }
    return static_cast<uint32_t>(value.get<uint64_t>());
}

int B64(char value) {
    if (value >= 'A' && value <= 'Z') return value - 'A';
    if (value >= 'a' && value <= 'z') return value - 'a' + 26;
    if (value >= '0' && value <= '9') return value - '0' + 52;
    if (value == '-') return 62;
    if (value == '_') return 63;
    return -1;
}

std::vector<uint8_t> DecodeBase64Url(const std::string& value, const char* name) {
    if (value.empty() || value.find('=') != std::string::npos) {
        throw std::runtime_error(std::string(name) + " must be unpadded base64url");
    }
    std::vector<uint8_t> output;
    uint32_t accumulator = 0;
    int bits = 0;
    for (char ch : value) {
        const int decoded = B64(ch);
        if (decoded < 0) throw std::runtime_error(std::string(name) + " must be base64url");
        accumulator = (accumulator << 6) | static_cast<uint32_t>(decoded);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            output.push_back(static_cast<uint8_t>((accumulator >> bits) & 0xff));
        }
    }
    if (bits == 6 || (bits != 0 && (accumulator & ((1U << bits) - 1U)) != 0)) {
        throw std::runtime_error(std::string(name) + " must be canonical base64url");
    }
    return output;
}

void U32(std::vector<uint8_t>* output, uint32_t value) {
    output->push_back(static_cast<uint8_t>(value >> 24));
    output->push_back(static_cast<uint8_t>(value >> 16));
    output->push_back(static_cast<uint8_t>(value >> 8));
    output->push_back(static_cast<uint8_t>(value));
}

void U64(std::vector<uint8_t>* output, uint64_t value) {
    for (int shift = 56; shift >= 0; shift -= 8) output->push_back(static_cast<uint8_t>(value >> shift));
}

void U64(std::array<uint8_t, 12>* output, uint64_t value) {
    for (size_t index = 0; index < 8; ++index) {
        (*output)[4 + index] = static_cast<uint8_t>(value >> (56 - index * 8));
    }
}

void Field(std::vector<uint8_t>* output, std::string_view value) {
    U32(output, static_cast<uint32_t>(value.size()));
    output->insert(output->end(), value.begin(), value.end());
}

void Field(std::vector<uint8_t>* output, const std::vector<uint8_t>& value) {
    U32(output, static_cast<uint32_t>(value.size()));
    output->insert(output->end(), value.begin(), value.end());
}

std::vector<uint8_t> ContextInfo(
    const MediaEncryptionContext& context,
    uint32_t epoch,
    std::string_view purpose,
    uint32_t segmentIndex) {
    std::vector<uint8_t> output;
    const std::array<std::string_view, 12> values = {
        kVersion, context.serverProfileId, context.roomId, context.roomIncarnationId, context.mlsGroupId,
        context.mediaSurfaceType, context.mediaSurfaceId, context.senderDeviceId,
        context.mediaStreamId, context.kind, context.codec, purpose
    };
    for (const auto& value : values) Field(&output, value);
    U32(&output, epoch);
    U32(&output, segmentIndex);
    return output;
}

struct FrameAad {
    std::vector<uint8_t> bytes;
    size_t segmentIndexOffset{0};

    const std::vector<uint8_t>& ForSegment(uint32_t segmentIndex) {
        bytes[segmentIndexOffset] = static_cast<uint8_t>(segmentIndex >> 24);
        bytes[segmentIndexOffset + 1] = static_cast<uint8_t>(segmentIndex >> 16);
        bytes[segmentIndexOffset + 2] = static_cast<uint8_t>(segmentIndex >> 8);
        bytes[segmentIndexOffset + 3] = static_cast<uint8_t>(segmentIndex);
        return bytes;
    }
};

FrameAad CreateFrameAad(
    const MediaEncryptionContext& context,
    uint32_t epoch,
    std::string_view frameType,
    uint64_t counter,
    const std::vector<uint8_t>& clearBytes) {
    FrameAad output;
    const std::array<std::string_view, 12> values = {
        kVersion, context.serverProfileId, context.roomId, context.roomIncarnationId, context.mlsGroupId,
        context.mediaSurfaceType, context.mediaSurfaceId, context.senderDeviceId,
        context.mediaStreamId, context.kind, context.codec, frameType
    };
    for (const auto& value : values) Field(&output.bytes, value);
    U32(&output.bytes, epoch);
    U64(&output.bytes, counter);
    output.segmentIndexOffset = output.bytes.size();
    U32(&output.bytes, 0);
    Field(&output.bytes, clearBytes);
    return output;
}

void AppendHeader(std::vector<uint8_t>* output, uint32_t epoch, uint64_t counter) {
    output->insert(output->end(), std::begin(kMagic), std::end(kMagic));
    U32(output, epoch);
    U64(output, counter);
}

std::array<uint8_t, 12> Nonce(
    const std::array<uint8_t, 4>& prefixBytes,
    uint64_t counter) {
    std::array<uint8_t, 12> prefix{};
    std::copy(prefixBytes.begin(), prefixBytes.end(), prefix.begin());
    U64(&prefix, counter);
    return prefix;
}

size_t StartCodeLength(webrtc::ArrayView<const uint8_t> frame, size_t offset) {
    if (offset + 3 > frame.size() || frame[offset] != 0 || frame[offset + 1] != 0) return 0;
    if (frame[offset + 2] == 1) return 3;
    if (offset + 4 <= frame.size() && frame[offset + 2] == 0 && frame[offset + 3] == 1) return 4;
    return 0;
}

std::optional<size_t> FindStartCode(webrtc::ArrayView<const uint8_t> frame, size_t offset) {
    for (size_t index = offset; index + 3 <= frame.size(); ++index) {
        if (StartCodeLength(frame, index)) return index;
    }
    return std::nullopt;
}

uint32_t ReadU32(webrtc::ArrayView<const uint8_t> frame, size_t offset) {
    return (uint32_t(frame[offset]) << 24) | (uint32_t(frame[offset + 1]) << 16)
        | (uint32_t(frame[offset + 2]) << 8) | uint32_t(frame[offset + 3]);
}

struct Segment {
    size_t clearOffset;
    size_t clearLength;
    size_t payloadOffset;
    size_t payloadLength;
    bool keyframe;
    bool clearMetadata;
};
enum class H264Format { AnnexB, Avcc, Raw };

bool IsH264VclNal(uint8_t nalHeader) {
    const uint8_t nalType = nalHeader & 0x1f;
    return (nalType >= 1 && nalType <= 5) || nalType == 20 || nalType == 21;
}

bool IsH264ClearMetadataNal(uint8_t nalHeader) {
    return !IsH264VclNal(nalHeader);
}

size_t H264ClearPayloadLength(uint8_t nalHeader, size_t payloadLength) {
    const uint8_t nalType = nalHeader & 0x1f;
    if (IsH264ClearMetadataNal(nalHeader)) return payloadLength;
    if (nalType != 20 && nalType != 21) return 0;
    if (payloadLength < kH264ExtensionClassifierBytes) {
        throw std::runtime_error("H264 extension NAL is missing classifier bytes");
    }
    return kH264ExtensionClassifierBytes;
}

bool H264ClassifierMarksKeyframe(
    uint8_t nalHeader,
    webrtc::ArrayView<const uint8_t> classifierBytes) {
    const uint8_t nalType = nalHeader & 0x1f;
    if (nalType == 5) return true;
    if ((nalType != 14 && nalType != 20) || classifierBytes.empty()) return false;
    const bool svcExtension = (classifierBytes[0] & 0x80) != 0;
    return svcExtension
        ? (classifierBytes[0] & 0x40) != 0
        : (classifierBytes[0] & 0x40) == 0;
}

std::pair<H264Format, std::vector<Segment>> ParseH264(webrtc::ArrayView<const uint8_t> frame) {
    if (StartCodeLength(frame, 0)) {
        std::vector<Segment> segments;
        size_t offset = 0;
        while (offset < frame.size()) {
            const size_t start = StartCodeLength(frame, offset);
            if (!start || offset + start + 1 > frame.size()) throw std::runtime_error("malformed Annex-B frame");
            const size_t structureEnd = offset + start + 1;
            const auto next = FindStartCode(frame, structureEnd);
            const size_t end = next.value_or(frame.size());
            const size_t classifierLength = H264ClearPayloadLength(
                frame[structureEnd - 1],
                end - structureEnd);
            const size_t clearEnd = structureEnd + classifierLength;
            RequireMediaH264SegmentCount(segments.size() + 1);
            segments.push_back({
                offset,
                clearEnd - offset,
                clearEnd,
                end - clearEnd,
                H264ClassifierMarksKeyframe(
                    frame[structureEnd - 1],
                    webrtc::ArrayView<const uint8_t>(frame.data() + structureEnd, classifierLength)),
                IsH264ClearMetadataNal(frame[structureEnd - 1])
            });
            offset = end;
        }
        return {H264Format::AnnexB, std::move(segments)};
    }
    if (frame.size() >= 5 && ReadU32(frame, 0) > 0 && ReadU32(frame, 0) <= frame.size() - 4) {
        std::vector<Segment> segments;
        size_t offset = 0;
        while (offset < frame.size()) {
            if (frame.size() - offset < 5) throw std::runtime_error("malformed AVCC frame");
            const uint32_t length = ReadU32(frame, offset);
            if (length < 1 || length > frame.size() - offset - 4) throw std::runtime_error("malformed AVCC frame");
            const size_t structureEnd = offset + 5;
            const size_t classifierLength = H264ClearPayloadLength(
                frame[structureEnd - 1],
                length - 1);
            const size_t clearEnd = structureEnd + classifierLength;
            RequireMediaH264SegmentCount(segments.size() + 1);
            segments.push_back({
                offset,
                clearEnd - offset,
                clearEnd,
                offset + 4 + length - clearEnd,
                H264ClassifierMarksKeyframe(
                    frame[structureEnd - 1],
                    webrtc::ArrayView<const uint8_t>(frame.data() + structureEnd, classifierLength)),
                IsH264ClearMetadataNal(frame[structureEnd - 1])
            });
            offset += 4 + length;
        }
        return {H264Format::Avcc, std::move(segments)};
    }
    if (frame.empty()) throw std::runtime_error("empty H264 frame");
    const size_t classifierLength = H264ClearPayloadLength(frame[0], frame.size() - 1);
    return {
        H264Format::Raw,
        {{
            0,
            1 + classifierLength,
            1 + classifierLength,
            frame.size() - 1 - classifierLength,
            H264ClassifierMarksKeyframe(
                frame[0],
                webrtc::ArrayView<const uint8_t>(frame.data() + 1, classifierLength)),
            IsH264ClearMetadataNal(frame[0])
        }}
    };
}

bool IsKeyH264(const std::vector<Segment>& segments) {
    return std::any_of(segments.begin(), segments.end(), [](const Segment& segment) {
        return segment.keyframe;
    });
}

size_t ProtectedSegmentLength(const Segment& segment, bool headerSegment) {
    return segment.payloadLength
        + (segment.clearMetadata ? 0 : kTagLength)
        + (headerSegment ? kHeaderLength : 0);
}

size_t CanonicalClearSegmentLength(
    H264Format format,
    const Segment& segment,
    webrtc::ArrayView<const uint8_t> frame) {
    return segment.clearLength
        + (format == H264Format::AnnexB ? 4 - StartCodeLength(frame, segment.clearOffset) : 0);
}

void AppendClearSegment(
    H264Format format,
    const Segment& segment,
    bool headerSegment,
    bool finalSegment,
    webrtc::ArrayView<const uint8_t> frame,
    std::vector<uint8_t>* output) {
    if (format == H264Format::Avcc) {
        const size_t bodyLength = segment.clearLength - 4 + ProtectedSegmentLength(segment, headerSegment);
        U32(output, H264AvccWireNalLength(bodyLength, finalSegment));
        output->insert(
            output->end(),
            frame.begin() + segment.clearOffset + 4,
            frame.begin() + segment.clearOffset + segment.clearLength);
        return;
    }
    const size_t delimiterLength = format == H264Format::AnnexB
        ? StartCodeLength(frame, segment.clearOffset) : 0;
    if (format == H264Format::AnnexB) output->insert(output->end(), {0, 0, 0, 1});
    output->insert(
        output->end(),
        frame.begin() + segment.clearOffset + delimiterLength,
        frame.begin() + segment.clearOffset + segment.clearLength);
}

} // namespace

struct MediaFrameEncryptor::CryptoState {
#ifdef _WIN32
    BCRYPT_ALG_HANDLE sha256Algorithm{nullptr};
    BCRYPT_ALG_HANDLE hmacSha256Algorithm{nullptr};
    BCRYPT_ALG_HANDLE aesGcmAlgorithm{nullptr};
    BCRYPT_HASH_HANDLE sha256Hash{nullptr};
    DWORD aesKeyObjectLength{0};
    std::vector<uint8_t> sha256Object;
    std::vector<uint8_t> hmacObject;
#else
    EVP_MD_CTX* sha256Context{nullptr};
    EVP_MAC* hmacSha256{nullptr};
    EVP_MAC_CTX* hmacSha256Context{nullptr};
    EVP_CIPHER_CTX* aesGcmContext{nullptr};
#endif

    CryptoState() {
#ifdef _WIN32
        DWORD shaObjectLength = 0;
        DWORD hmacObjectLength = 0;
        DWORD resultLength = 0;
        const NTSTATUS shaStatus = BCryptOpenAlgorithmProvider(
            &sha256Algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0);
        const NTSTATUS hmacStatus = BCryptOpenAlgorithmProvider(
            &hmacSha256Algorithm,
            BCRYPT_SHA256_ALGORITHM,
            nullptr,
            BCRYPT_ALG_HANDLE_HMAC_FLAG);
        const NTSTATUS aesStatus = BCryptOpenAlgorithmProvider(
            &aesGcmAlgorithm, BCRYPT_AES_ALGORITHM, nullptr, 0);
        const bool ready = shaStatus >= 0
            && hmacStatus >= 0
            && aesStatus >= 0
            && BCryptSetProperty(
                aesGcmAlgorithm,
                BCRYPT_CHAINING_MODE,
                reinterpret_cast<PUCHAR>(const_cast<wchar_t*>(BCRYPT_CHAIN_MODE_GCM)),
                static_cast<ULONG>((wcslen(BCRYPT_CHAIN_MODE_GCM) + 1) * sizeof(wchar_t)),
                0) >= 0
            && BCryptGetProperty(
                sha256Algorithm,
                BCRYPT_OBJECT_LENGTH,
                reinterpret_cast<PUCHAR>(&shaObjectLength),
                sizeof(shaObjectLength),
                &resultLength,
                0) >= 0
            && BCryptGetProperty(
                hmacSha256Algorithm,
                BCRYPT_OBJECT_LENGTH,
                reinterpret_cast<PUCHAR>(&hmacObjectLength),
                sizeof(hmacObjectLength),
                &resultLength,
                0) >= 0
            && BCryptGetProperty(
                aesGcmAlgorithm,
                BCRYPT_OBJECT_LENGTH,
                reinterpret_cast<PUCHAR>(&aesKeyObjectLength),
                sizeof(aesKeyObjectLength),
                &resultLength,
                0) >= 0;
        if (!ready) {
            Close();
            throw std::runtime_error("media frame crypto provider initialization failed");
        }
        sha256Object.resize(shaObjectLength);
        hmacObject.resize(hmacObjectLength);
        if (BCryptCreateHash(
                sha256Algorithm,
                &sha256Hash,
                sha256Object.data(),
                static_cast<ULONG>(sha256Object.size()),
                nullptr,
                0,
                BCRYPT_HASH_REUSABLE_FLAG) < 0) {
            Close();
            throw std::runtime_error("media frame SHA-256 initialization failed");
        }
#else
        sha256Context = EVP_MD_CTX_new();
        hmacSha256 = EVP_MAC_fetch(nullptr, "HMAC", nullptr);
        if (hmacSha256) hmacSha256Context = EVP_MAC_CTX_new(hmacSha256);
        aesGcmContext = EVP_CIPHER_CTX_new();
        if (!sha256Context || !hmacSha256 || !hmacSha256Context || !aesGcmContext) {
            Close();
            throw std::runtime_error("media frame crypto provider initialization failed");
        }
#endif
    }

    ~CryptoState() {
        Close();
    }

    void Close() {
#ifdef _WIN32
        if (sha256Hash) BCryptDestroyHash(sha256Hash);
        if (aesGcmAlgorithm) BCryptCloseAlgorithmProvider(aesGcmAlgorithm, 0);
        if (hmacSha256Algorithm) BCryptCloseAlgorithmProvider(hmacSha256Algorithm, 0);
        if (sha256Algorithm) BCryptCloseAlgorithmProvider(sha256Algorithm, 0);
        sha256Hash = nullptr;
        aesGcmAlgorithm = nullptr;
        hmacSha256Algorithm = nullptr;
        sha256Algorithm = nullptr;
#else
        if (aesGcmContext) EVP_CIPHER_CTX_free(aesGcmContext);
        if (hmacSha256Context) EVP_MAC_CTX_free(hmacSha256Context);
        if (hmacSha256) EVP_MAC_free(hmacSha256);
        if (sha256Context) EVP_MD_CTX_free(sha256Context);
        aesGcmContext = nullptr;
        hmacSha256Context = nullptr;
        hmacSha256 = nullptr;
        sha256Context = nullptr;
#endif
    }
};

struct MediaFrameEncryptor::EpochMaterial {
    uint32_t epoch;
    std::array<uint8_t, 32> frameKey{};
    std::array<std::optional<std::array<uint8_t, 4>>, kMediaH264MaxNalSegments> noncePrefixes{};
#ifdef _WIN32
    BCRYPT_KEY_HANDLE aesKey{nullptr};
    std::vector<uint8_t> aesKeyObject;
#endif

    explicit EpochMaterial(uint32_t epochValue)
        : epoch(epochValue) {}

    ~EpochMaterial() {
#ifdef _WIN32
        if (aesKey) BCryptDestroyKey(aesKey);
#endif
        crypto_wipe(frameKey.data(), frameKey.size());
        for (auto& prefix : noncePrefixes) {
            if (prefix) crypto_wipe(prefix->data(), prefix->size());
        }
    }
};

struct MediaFrameEncryptor::KeyOwner {
    uint32_t epoch{0};
    std::vector<uint8_t> baseKey;
    uint64_t counter{0};
    std::unique_ptr<EpochMaterial> epochMaterial;

    ~KeyOwner() {
        crypto_wipe(baseKey.data(), baseKey.size());
    }
};

std::vector<uint8_t> MediaFrameEncryptor::HmacSha256(
    const std::vector<uint8_t>& key,
    const std::vector<uint8_t>& data) {
    std::vector<uint8_t> output(32);
#ifdef _WIN32
    BCRYPT_HASH_HANDLE hash = nullptr;
    const bool ok = BCryptCreateHash(
            cryptoState_->hmacSha256Algorithm,
            &hash,
            cryptoState_->hmacObject.data(),
            static_cast<ULONG>(cryptoState_->hmacObject.size()),
            const_cast<PUCHAR>(key.data()),
            static_cast<ULONG>(key.size()),
            0) >= 0
        && BCryptHashData(
            hash,
            const_cast<PUCHAR>(data.data()),
            static_cast<ULONG>(data.size()),
            0) >= 0
        && BCryptFinishHash(hash, output.data(), static_cast<ULONG>(output.size()), 0) >= 0;
    if (hash) BCryptDestroyHash(hash);
    if (!ok) throw std::runtime_error("SHA-256 HMAC failed");
#else
    char digestName[] = "SHA256";
    OSSL_PARAM parameters[] = {
        OSSL_PARAM_construct_utf8_string(OSSL_MAC_PARAM_DIGEST, digestName, 0),
        OSSL_PARAM_construct_end()
    };
    size_t written = 0;
    const bool ok = EVP_MAC_init(
            cryptoState_->hmacSha256Context,
            key.data(),
            key.size(),
            parameters) == 1
        && EVP_MAC_update(
            cryptoState_->hmacSha256Context,
            data.data(),
            data.size()) == 1
        && EVP_MAC_final(
            cryptoState_->hmacSha256Context,
            output.data(),
            &written,
            output.size()) == 1
        && written == output.size();
    if (!ok) throw std::runtime_error("SHA-256 HMAC failed");
#endif
    return output;
}

std::vector<uint8_t> MediaFrameEncryptor::Hkdf(
    const std::vector<uint8_t>& ikm,
    const std::vector<uint8_t>& info,
    size_t length) {
    const std::vector<uint8_t> salt(32, 0);
    auto prk = HmacSha256(salt, ikm);
    std::vector<uint8_t> output;
    output.reserve(length);
    std::vector<uint8_t> previous;
    uint8_t block = 1;
    while (output.size() < length) {
        std::vector<uint8_t> input;
        input.reserve(previous.size() + info.size() + 1);
        input.insert(input.end(), previous.begin(), previous.end());
        input.insert(input.end(), info.begin(), info.end());
        input.push_back(block++);
        previous = HmacSha256(prk, input);
        output.insert(output.end(), previous.begin(), previous.end());
    }
    output.resize(length);
    crypto_wipe(prk.data(), prk.size());
    crypto_wipe(previous.data(), previous.size());
    return output;
}

std::array<uint8_t, 32> MediaFrameEncryptor::Sha256(const uint8_t* data, size_t size) {
    std::array<uint8_t, 32> output{};
#ifdef _WIN32
    const bool ok = BCryptHashData(
            cryptoState_->sha256Hash,
            const_cast<PUCHAR>(data),
            static_cast<ULONG>(size),
            0) >= 0
        && BCryptFinishHash(
            cryptoState_->sha256Hash,
            output.data(),
            static_cast<ULONG>(output.size()),
            0) >= 0;
#else
    unsigned int written = 0;
    const bool ok = EVP_DigestInit_ex(cryptoState_->sha256Context, EVP_sha256(), nullptr) == 1
        && EVP_DigestUpdate(cryptoState_->sha256Context, data, size) == 1
        && EVP_DigestFinal_ex(cryptoState_->sha256Context, output.data(), &written) == 1
        && written == output.size();
#endif
    if (!ok) throw std::runtime_error("SHA-256 failed");
    return output;
}

MediaFrameEncryptor::EpochMaterial& MediaFrameEncryptor::EpochMaterialForKey(KeyOwner& owner) {
    if (owner.epochMaterial) return *owner.epochMaterial;
    auto material = std::make_unique<EpochMaterial>(owner.epoch);
    auto key = Hkdf(
        owner.baseKey,
        ContextInfo(context_, owner.epoch, "frame-key", 0),
        material->frameKey.size());
    std::copy(key.begin(), key.end(), material->frameKey.begin());
    crypto_wipe(key.data(), key.size());
    frameKeyDerivations_++;
#ifdef _WIN32
    material->aesKeyObject.resize(cryptoState_->aesKeyObjectLength);
    if (BCryptGenerateSymmetricKey(
            cryptoState_->aesGcmAlgorithm,
            &material->aesKey,
            material->aesKeyObject.data(),
            static_cast<ULONG>(material->aesKeyObject.size()),
            material->frameKey.data(),
            static_cast<ULONG>(material->frameKey.size()),
            0) < 0) {
        throw std::runtime_error("AES-GCM key creation failed");
    }
#endif
    aesKeyCreations_++;
    owner.epochMaterial = std::move(material);
    return *owner.epochMaterial;
}

const std::array<uint8_t, 4>& MediaFrameEncryptor::NoncePrefix(
    KeyOwner& owner,
    EpochMaterial& material,
    size_t segmentIndex) {
    RequireMediaH264SegmentCount(segmentIndex + 1);
    auto& cached = material.noncePrefixes[segmentIndex];
    if (!cached) {
        const auto prefix = Hkdf(
            owner.baseKey,
            ContextInfo(
                context_,
                material.epoch,
                "nonce-prefix",
                static_cast<uint32_t>(segmentIndex)),
            4);
        cached.emplace();
        std::copy(prefix.begin(), prefix.end(), cached->begin());
        noncePrefixDerivations_++;
    }
    return *cached;
}

MediaEncryptionContext ParseMediaEncryptionContextJson(const std::string& contextJson) {
    const auto parsed = nlohmann::json::parse(contextJson);
    if (!parsed.is_object() || parsed.size() != 14) throw std::runtime_error("media encryption context shape is invalid");
    if (RequireString(parsed, "version") != kVersion) throw std::runtime_error("media encryption context version is not supported");
    MediaEncryptionContext context;
    context.serverProfileId = RequireString(parsed, "serverProfileId");
    context.roomId = RequireString(parsed, "roomId");
    context.roomIncarnationId = RequireString(parsed, "roomIncarnationId");
    context.mlsGroupId = RequireString(parsed, "mlsGroupId");
    context.mediaSurfaceType = RequireString(parsed, "mediaSurfaceType");
    context.mediaSurfaceId = RequireString(parsed, "mediaSurfaceId");
    context.senderDeviceId = RequireString(parsed, "senderDeviceId");
    context.mediaStreamId = RequireString(parsed, "mediaStreamId");
    context.kind = RequireString(parsed, "kind");
    context.codec = RequireString(parsed, "codec");
    context.frameKeyPublicKey = RequireString(parsed, "frameKeyPublicKey");
    context.frameKeyCertificate = RequireString(parsed, "frameKeyCertificate");
    context.frameSigningPrivateKeyBytes = DecodeBase64Url(
        RequireString(parsed, "frameSigningPrivateKeyBase64Url"), "frameSigningPrivateKeyBase64Url");
    return context;
}

MediaEncryptionKey ParseMediaEncryptionKeyJson(const std::string& keyJson) {
    const auto parsed = nlohmann::json::parse(keyJson);
    if (!parsed.is_object() || parsed.size() != 4) throw std::runtime_error("media encryption key shape is invalid");
    MediaEncryptionKey key;
    key.roomIncarnationId = RequireString(parsed, "roomIncarnationId");
    key.mlsGroupId = RequireString(parsed, "mlsGroupId");
    key.epoch = RequireEpoch(parsed.at("epoch"));
    key.keyBytes = DecodeBase64Url(RequireString(parsed, "keyBase64Url"), "keyBase64Url");
    if (key.keyBytes.size() != 32) {
        crypto_wipe(key.keyBytes.data(), key.keyBytes.size());
        throw std::runtime_error("keyBase64Url must decode to 32 bytes");
    }
    return key;
}

bool RetainNewerMediaEncryptionKey(std::optional<MediaEncryptionKey>& retained, const MediaEncryptionKey& key) {
    if (key.keyBytes.size() != 32) return false;
    if (retained) {
        if (retained->roomIncarnationId != key.roomIncarnationId || retained->mlsGroupId != key.mlsGroupId
            || key.epoch < retained->epoch) return false;
        if (key.epoch == retained->epoch) return retained->keyBytes == key.keyBytes;
    }
    WipeMediaEncryptionKey(retained);
    retained = key;
    return true;
}

void WipeMediaEncryptionKey(std::optional<MediaEncryptionKey>& retained) {
    if (retained) crypto_wipe(retained->keyBytes.data(), retained->keyBytes.size());
    retained.reset();
}

MediaFrameEncryptor::MediaFrameEncryptor(const MediaEncryptionContext& context)
    : context_(context), cryptoState_(std::make_unique<CryptoState>()) {
    const auto wipePrivateKey = [this]() {
        crypto_wipe(context_.frameSigningPrivateKeyBytes.data(), context_.frameSigningPrivateKeyBytes.size());
        context_.frameSigningPrivateKeyBytes.clear();
    };
    if (context_.frameSigningPrivateKeyBytes.size() < 32) {
        wipePrivateKey();
        throw std::runtime_error("media encryption context signing key is invalid");
    }
    signatureIdentity_ = std::make_unique<MediaFrameSignatureIdentity>(MediaFrameSignatureIdentity{
        context_.serverProfileId,
        context_.roomId,
        context_.roomIncarnationId,
        context_.mlsGroupId,
        context_.mediaSurfaceType,
        context_.mediaSurfaceId,
        context_.senderDeviceId,
        context_.mediaStreamId,
        context_.kind,
        context_.codec
    });
    const auto expectedPublicKey = DecodeBase64Url(context_.frameKeyPublicKey, "frameKeyPublicKey");
    std::array<uint8_t, 32> seed{};
    std::copy(
        context_.frameSigningPrivateKeyBytes.end() - seed.size(),
        context_.frameSigningPrivateKeyBytes.end(),
        seed.begin());
    wipePrivateKey();
    std::array<uint8_t, 32> publicKey{};
    crypto_ed25519_key_pair(frameSigningSecret_.data(), publicKey.data(), seed.data());
    crypto_wipe(seed.data(), seed.size());
    const bool publicKeyMatches = expectedPublicKey.size() == publicKey.size()
        && std::equal(publicKey.begin(), publicKey.end(), expectedPublicKey.begin());
    if (!publicKeyMatches) {
        crypto_wipe(frameSigningSecret_.data(), frameSigningSecret_.size());
        throw std::runtime_error("media encryption context signing public key mismatch");
    }
    signingKeyDerivations_++;
}

MediaFrameEncryptor::~MediaFrameEncryptor() {
    RunOwnedBoundary(boundaryFailure_, "media-frame-encryptor-MediaFrameEncryptor", [&] {
        activeOwner_.reset();
        crypto_wipe(frameSigningSecret_.data(), frameSigningSecret_.size());
    }, OwnedBoundaryCompletion{});
}

bool MediaFrameEncryptor::InstallMediaEncryptionKey(const MediaEncryptionKey& key) {
    std::lock_guard<std::mutex> lock(keyMutex_);
    if (key.roomIncarnationId != context_.roomIncarnationId || key.mlsGroupId != context_.mlsGroupId
        || key.keyBytes.size() != 32
        || (activeOwner_ && key.epoch < activeOwner_->epoch)) {
        keyInstallRejections_++;
        return false;
    }
    if (activeOwner_ && key.epoch == activeOwner_->epoch) {
        if (activeOwner_->baseKey == key.keyBytes) return true;
        keyInstallRejections_++;
        return false;
    }
    auto owner = std::make_shared<KeyOwner>();
    owner->epoch = key.epoch;
    owner->baseKey = key.keyBytes;
    activeOwner_ = std::move(owner);
    currentEpoch_.store(key.epoch);
    keyInstalls_++;
    return true;
}

bool MediaFrameEncryptor::HasMediaEncryptionKey() const {
    std::lock_guard<std::mutex> lock(keyMutex_);
    return activeOwner_ != nullptr;
}

void MediaFrameEncryptor::SetRidDeliveryEvidenceLedger(RidDeliveryEvidenceLedger& ledger) {
    ssrcEncryptionDiagnostics_.SetLedger(ledger);
}

int MediaFrameEncryptor::Encrypt(
    webrtc::MediaType mediaType,
    uint32_t ssrc,
    webrtc::ArrayView<const uint8_t> /*additionalData*/,
        webrtc::ArrayView<const uint8_t> frame,
        webrtc::ArrayView<uint8_t> encryptedFrame,
        size_t* bytesWritten) {
    std::optional<RidDeliveryEncryptionToken> ridEncryptionToken;
    int result = 1;
    RunOwnedBoundary(boundaryFailure_, "media-encrypt-frame", [&] {
        if (boundaryFailure_.Code() != 0) return;
        result = [&]() -> int {

            std::shared_ptr<KeyOwner> owner;
            {
                std::lock_guard<std::mutex> keyLock(keyMutex_);
                owner = activeOwner_;
            }
            const bool collectDetailedTiming = diagnosticsEnabled_.exchange(false);
            const int64_t startedWallUs = SenderStallDiagnostics::WallTimeUs();
            const int64_t startedThreadCpuUs = collectDetailedTiming
                ? SenderStallDiagnostics::ThreadCpuTimeUs()
                : 0;
            const uint64_t threadId = collectDetailedTiming
                ? SenderStallDiagnostics::CurrentThreadIdValue()
                : 0;
            const int32_t processorNumber = collectDetailedTiming
                ? SenderStallDiagnostics::CurrentProcessorNumberValue()
                : -1;
            if (collectDetailedTiming) {
                lastThreadId_.store(threadId);
                lastProcessorNumber_.store(processorNumber);
            }
            if (mediaType == webrtc::MediaType::VIDEO) {
                videoEncryptCalls_++;
            } else {
                audioEncryptCalls_++;
            }
            inputBytes_.fetch_add(frame.size());

            if (mediaType == webrtc::MediaType::VIDEO) {
                ridEncryptionToken.emplace(ssrcEncryptionDiagnostics_.RecordInput(ssrc, frame.size()));
            }
            if (!bytesWritten) {
                encryptFailures_++;
                lastResult_.store(1);
                resultCounts_[1]++;
                if (mediaType == webrtc::MediaType::VIDEO) {
                    ssrcEncryptionDiagnostics_.RecordResult(std::move(*ridEncryptionToken), false, 0);
                }
                if (collectDetailedTiming) {
                    RecordTiming(
                        totalEncryptStats_,
                        SenderStallDiagnostics::WallTimeUs() - startedWallUs,
                        SenderStallDiagnostics::ThreadCpuTimeUs() - startedThreadCpuUs);
                }
                return 1;
            }
            *bytesWritten = 0;
            std::unique_lock<std::mutex> lock(mutex_);
            const int64_t acquiredWallUs = collectDetailedTiming
                ? SenderStallDiagnostics::WallTimeUs()
                : startedWallUs;
            const int64_t acquiredThreadCpuUs = collectDetailedTiming
                ? SenderStallDiagnostics::ThreadCpuTimeUs()
                : startedThreadCpuUs;
            if (collectDetailedTiming) {
                RecordTiming(
                    lockWaitStats_,
                    acquiredWallUs - startedWallUs,
                    acquiredThreadCpuUs - startedThreadCpuUs);
            }
            const uint32_t encryptionEpoch = owner ? owner->epoch : 0;
            uint64_t encryptionCounter = 0;
            uint32_t inputThreeByteAnnexBCount = 0;
            uint32_t inputFourByteAnnexBCount = 0;
            auto finish = [&](int result) {
                if (lock.owns_lock()) {
                    lock.unlock();
                }
                const int64_t endedWallUs = SenderStallDiagnostics::WallTimeUs();
                const int64_t endedThreadCpuUs = collectDetailedTiming
                    ? SenderStallDiagnostics::ThreadCpuTimeUs()
                    : 0;
                if (collectDetailedTiming) {
                    RecordTiming(
                        encryptWorkStats_,
                        endedWallUs - acquiredWallUs,
                        endedThreadCpuUs - acquiredThreadCpuUs);
                    RecordTiming(
                        totalEncryptStats_,
                        endedWallUs - startedWallUs,
                        endedThreadCpuUs - startedThreadCpuUs);
                }
                if (result != 0) {
                    encryptFailures_++;
                }
                lastResult_.store(result);
                if (result >= 0 && static_cast<size_t>(result) < resultCounts_.size()) {
                    resultCounts_[static_cast<size_t>(result)]++;
                }
                outputBytes_.fetch_add(*bytesWritten);
                if (mediaType == webrtc::MediaType::VIDEO) {
                    ssrcEncryptionDiagnostics_.RecordResult(
                        std::move(*ridEncryptionToken),
                        result == 0,
                        *bytesWritten);
                }
                RecordEncryption({
                    encryptionSequence_.fetch_add(1) + 1,
                    startedWallUs,
                    endedWallUs,
                    frame.size(),
                    *bytesWritten,
                    result,
                    encryptionEpoch,
                    mediaType == webrtc::MediaType::VIDEO,
                    threadId,
                    processorNumber,
                    collectDetailedTiming ? std::max<int64_t>(0, acquiredWallUs - startedWallUs) : 0,
                    collectDetailedTiming ? std::max<int64_t>(0, acquiredThreadCpuUs - startedThreadCpuUs) : 0,
                    collectDetailedTiming ? std::max<int64_t>(0, endedWallUs - acquiredWallUs) : 0,
                    collectDetailedTiming ? std::max<int64_t>(0, endedThreadCpuUs - acquiredThreadCpuUs) : 0,
                    std::max<int64_t>(0, endedWallUs - startedWallUs),
                    collectDetailedTiming ? std::max<int64_t>(0, endedThreadCpuUs - startedThreadCpuUs) : 0,
                    encryptionCounter,
                    inputThreeByteAnnexBCount,
                    inputFourByteAnnexBCount,
                    inputThreeByteAnnexBCount,
                    inputThreeByteAnnexBCount + inputFourByteAnnexBCount > 0 ? uint32_t{4} : uint32_t{0},
                    inputThreeByteAnnexBCount > 0
                });
                return result;
            };
            if (!owner || owner->counter == std::numeric_limits<uint64_t>::max()) return finish(6);
            const uint64_t counter = owner->counter++;
            encryptionCounter = counter;
            std::vector<uint8_t> body;
            try {
                auto& material = EpochMaterialForKey(*owner);
                if (mediaType == webrtc::MediaType::VIDEO) {
                    auto [format, segments] = ParseH264(frame);
                    if (format == H264Format::AnnexB) {
                        for (const auto& segment : segments) {
                            const size_t width = StartCodeLength(frame, segment.clearOffset);
                            if (width == 3) ++inputThreeByteAnnexBCount;
                            if (width == 4) ++inputFourByteAnnexBCount;
                        }
                    }
                    const std::string frameType = IsKeyH264(segments) ? "key" : "delta";
                    size_t headerSegmentIndex = segments.size();
                    for (size_t index = 0; index < segments.size(); ++index) {
                        if (!segments[index].clearMetadata) {
                            headerSegmentIndex = index;
                            break;
                        }
                    }
                    if (headerSegmentIndex == segments.size()) {
                        throw std::runtime_error("H264 frame has no VCL segment for the encrypted frame header");
                    }
                    std::vector<uint8_t> allClear;
                    if (frame.size() > std::numeric_limits<size_t>::max() - inputThreeByteAnnexBCount) {
                        throw std::length_error("canonical H264 frame size overflow");
                    }
                    allClear.reserve(frame.size() + inputThreeByteAnnexBCount);
                    size_t bodyCapacity = 0;
                    for (size_t index = 0; index < segments.size(); ++index) {
                        const bool headerSegment = index == headerSegmentIndex;
                        AppendClearSegment(format, segments[index], headerSegment, index + 1 == segments.size(), frame, &allClear);
                        const size_t protectedLength = ProtectedSegmentLength(segments[index], headerSegment);
                        const size_t escapedProtectedLength = format == H264Format::AnnexB
                            ? EscapedAnnexBLengthBound(protectedLength)
                            : protectedLength;
                        const size_t clearLength = CanonicalClearSegmentLength(format, segments[index], frame);
                        if (clearLength
                                > std::numeric_limits<size_t>::max() - escapedProtectedLength
                            || bodyCapacity > std::numeric_limits<size_t>::max()
                                - clearLength - escapedProtectedLength) {
                            throw std::length_error("encrypted H264 frame size overflow");
                        }
                        bodyCapacity += clearLength + escapedProtectedLength;
                    }
                    body.reserve(bodyCapacity);
                    auto aad = CreateFrameAad(context_, owner->epoch, frameType, counter, allClear);
                    for (size_t index = 0; index < segments.size(); ++index) {
                        const bool headerSegment = index == headerSegmentIndex;
                        AppendClearSegment(format, segments[index], headerSegment, index + 1 == segments.size(), frame, &body);
                        const size_t protectedOffset = body.size();
                        if (headerSegment) AppendHeader(&body, owner->epoch, counter);
                        if (!segments[index].clearMetadata && !EncryptProtectedPayload(
                                material,
                                frame.data() + segments[index].payloadOffset,
                                segments[index].payloadLength,
                                aad.ForSegment(static_cast<uint32_t>(index)),
                                Nonce(NoncePrefix(*owner, material, index), counter),
                                &body)) {
                            return finish(4);
                        }
                        if (format == H264Format::AnnexB) {
                            AnnexBMutableTail protectedBytes{body, protectedOffset};
                            EscapeAnnexB(protectedBytes);
                        }
                    }
                } else {
                    body.reserve(kHeaderLength + frame.size() + kTagLength);
                    AppendHeader(&body, owner->epoch, counter);
                    auto aad = CreateFrameAad(context_, owner->epoch, "delta", counter, {});
                    if (!EncryptProtectedPayload(
                            material,
                            frame.data(),
                            frame.size(),
                            aad.ForSegment(0),
                            Nonce(NoncePrefix(*owner, material, 0), counter),
                            &body)) {
                        return finish(4);
                    }
                }
                std::array<uint8_t, kMediaFrameSignatureLength> signature{};
                if (!SignFrame(
                        MediaFrameDigestMessageFromDigest(
                            *signatureIdentity_,
                            owner->epoch,
                            counter,
                            Sha256(body.data(), body.size())),
                        &signature)) {
                    return finish(5);
                }
                const size_t trailerLength = mediaType == webrtc::MediaType::VIDEO
                    ? kMediaH264SignatureWireLength : signature.size();
                if (body.size() > encryptedFrame.size() || encryptedFrame.size() - body.size() < trailerLength) return finish(2);
                std::memcpy(encryptedFrame.data(), body.data(), body.size());
                if (mediaType == webrtc::MediaType::VIDEO) {
                    const auto trailer = EncodeH264SignatureTrailer(signature);
                    std::memcpy(encryptedFrame.data() + body.size(), trailer.data(), trailer.size());
                } else {
                    std::memcpy(encryptedFrame.data() + body.size(), signature.data(), signature.size());
                }
                *bytesWritten = body.size() + trailerLength;
                return finish(0);
            } catch (...) {
                return finish(6);
            }
        }();
    }, [&](bool completed) noexcept {
        if (completed) return;
        if (bytesWritten) *bytesWritten = 0;
        ++encryptFailures_;
        lastResult_.store(1);
        ++resultCounts_[1];
        RunOwnedBoundary(settlementFailure_, "media-encrypt-failure-settlement", [&] {
            if (ridEncryptionToken && ridEncryptionToken->Active())
                ssrcEncryptionDiagnostics_.RecordResult(std::move(*ridEncryptionToken), false, 0);
        }, OwnedBoundaryCompletion{});
    });
    return result;
}

void MediaFrameEncryptor::RecordTiming(TimingStats& stats, int64_t wallUs, int64_t threadCpuUs) {
    wallUs = std::max<int64_t>(0, wallUs);
    threadCpuUs = std::max<int64_t>(0, threadCpuUs);
    const int64_t offCpuUs = std::max<int64_t>(0, wallUs - threadCpuUs);
    auto updateMaximum = [](std::atomic<int64_t>& target, int64_t value) {
        int64_t current = target.load();
        while (value > current && !target.compare_exchange_weak(current, value)) {
        }
    };
    stats.count++;
    stats.totalWallUs.fetch_add(wallUs);
    stats.totalThreadCpuUs.fetch_add(threadCpuUs);
    stats.totalOffCpuUs.fetch_add(offCpuUs);
    stats.lastWallUs.store(wallUs);
    stats.lastThreadCpuUs.store(threadCpuUs);
    stats.lastOffCpuUs.store(offCpuUs);
    updateMaximum(stats.maxWallUs, wallUs);
    updateMaximum(stats.maxThreadCpuUs, threadCpuUs);
    updateMaximum(stats.maxOffCpuUs, offCpuUs);
}

nlohmann::json MediaFrameEncryptor::TimingStatsJson(const TimingStats& stats) {
    const uint64_t count = stats.count.load();
    return {
        {"count", count},
        {"lastWallUs", stats.lastWallUs.load()},
        {"lastThreadCpuUs", stats.lastThreadCpuUs.load()},
        {"lastOffCpuUs", stats.lastOffCpuUs.load()},
        {"totalWallUs", stats.totalWallUs.load()},
        {"totalThreadCpuUs", stats.totalThreadCpuUs.load()},
        {"totalOffCpuUs", stats.totalOffCpuUs.load()},
        {"avgWallUs", count > 0 ? stats.totalWallUs.load() / static_cast<int64_t>(count) : 0},
        {"avgThreadCpuUs", count > 0 ? stats.totalThreadCpuUs.load() / static_cast<int64_t>(count) : 0},
        {"avgOffCpuUs", count > 0 ? stats.totalOffCpuUs.load() / static_cast<int64_t>(count) : 0},
        {"maxWallUs", stats.maxWallUs.load()},
        {"maxThreadCpuUs", stats.maxThreadCpuUs.load()},
        {"maxOffCpuUs", stats.maxOffCpuUs.load()}
    };
}

void MediaFrameEncryptor::RecordEncryption(EncryptionRecord record) {
    std::lock_guard<std::mutex> lock(recordMutex_);
    recentEncryptionRecords_.push_back(record);
    while (recentEncryptionRecords_.size() > 64) {
        recentEncryptionRecords_.pop_front();
    }
    if (worstEncryptionRecords_.size() < 8) {
        worstEncryptionRecords_.push_back(std::move(record));
        return;
    }
    const auto minimum = std::min_element(
        worstEncryptionRecords_.begin(),
        worstEncryptionRecords_.end(),
        [](const EncryptionRecord& left, const EncryptionRecord& right) {
            return left.totalWallUs < right.totalWallUs;
        });
    if (record.totalWallUs > minimum->totalWallUs) {
        *minimum = std::move(record);
    }
}

nlohmann::json MediaFrameEncryptor::GetDebugStatsSnapshot() const {
    diagnosticsEnabled_.store(true);
    const bool keyInstalled = HasMediaEncryptionKey();
    auto recordJson = [](const EncryptionRecord& record) {
        return nlohmann::json{
            {"sequence", record.sequence},
            {"startedWallUs", record.startedWallUs},
            {"endedWallUs", record.endedWallUs},
            {"inputBytes", record.inputBytes},
            {"outputBytes", record.outputBytes},
            {"result", record.result},
            {"epoch", record.epoch},
            {"counter", record.counter},
            {"inputThreeByteAnnexBCount", record.inputThreeByteAnnexBCount},
            {"inputFourByteAnnexBCount", record.inputFourByteAnnexBCount},
            {"canonicalAnnexBGrowthBytes", record.canonicalAnnexBGrowthBytes},
            {"outputAnnexBDelimiterWidth", record.outputAnnexBDelimiterWidth},
            {"observedThreeByteAnnexB", record.observedThreeByteAnnexB},
            {"video", record.video},
            {"threadId", record.threadId},
            {"processorNumber", record.processorNumber},
            {"lockWaitWallUs", record.lockWaitWallUs},
            {"lockWaitThreadCpuUs", record.lockWaitThreadCpuUs},
            {"lockWaitOffCpuUs", std::max<int64_t>(0, record.lockWaitWallUs - record.lockWaitThreadCpuUs)},
            {"workWallUs", record.workWallUs},
            {"workThreadCpuUs", record.workThreadCpuUs},
            {"workOffCpuUs", std::max<int64_t>(0, record.workWallUs - record.workThreadCpuUs)},
            {"totalWallUs", record.totalWallUs},
            {"totalThreadCpuUs", record.totalThreadCpuUs},
            {"totalOffCpuUs", std::max<int64_t>(0, record.totalWallUs - record.totalThreadCpuUs)}
        };
    };
    nlohmann::json recent = nlohmann::json::array();
    nlohmann::json worst = nlohmann::json::array();
    nlohmann::json resultCounts = nlohmann::json::array();
    for (size_t result = 0; result < resultCounts_.size(); ++result) {
        resultCounts.push_back({
            {"result", result},
            {"count", resultCounts_[result].load()}
        });
    }
    {
        std::lock_guard<std::mutex> lock(recordMutex_);
        for (const auto& record : recentEncryptionRecords_) {
            recent.push_back(recordJson(record));
        }
        std::vector<EncryptionRecord> orderedWorst(
            worstEncryptionRecords_.begin(),
            worstEncryptionRecords_.end());
        std::sort(
            orderedWorst.begin(),
            orderedWorst.end(),
            [](const EncryptionRecord& left, const EncryptionRecord& right) {
                return left.totalWallUs > right.totalWallUs;
            });
        for (const auto& record : orderedWorst) {
            worst.push_back(recordJson(record));
        }
    }
    return {
        {"schemaVersion", 1},
        {"currentEpoch", currentEpoch_.load()},
        {"keyInstalled", keyInstalled},
        {"keyInstalls", keyInstalls_.load()},
        {"keyInstallRejections", keyInstallRejections_.load()},
        {"signingKeyDerivations", signingKeyDerivations_.load()},
        {"frameKeyDerivations", frameKeyDerivations_.load()},
        {"noncePrefixDerivations", noncePrefixDerivations_.load()},
        {"aesKeyCreations", aesKeyCreations_.load()},
        {"videoEncryptCalls", videoEncryptCalls_.load()},
        {"audioEncryptCalls", audioEncryptCalls_.load()},
        {"encryptFailures", encryptFailures_.load()},
        {"inputBytes", inputBytes_.load()},
        {"outputBytes", outputBytes_.load()},
        {"diagnosticsAccounting", {
            {"callCount", totalEncryptStats_.count.load()},
            {"totalNs", static_cast<uint64_t>(std::max<int64_t>(0, totalEncryptStats_.totalWallUs.load())) * 1000},
            {"maxNs", static_cast<uint64_t>(std::max<int64_t>(0, totalEncryptStats_.maxWallUs.load())) * 1000}
        }},
        {"lastResult", lastResult_.load()},
        {"resultCounts", std::move(resultCounts)},
        {"lastThreadId", lastThreadId_.load()},
        {"lastProcessorNumber", lastProcessorNumber_.load()},
        {"lockWait", TimingStatsJson(lockWaitStats_)},
        {"encryptWork", TimingStatsJson(encryptWorkStats_)},
        {"totalEncrypt", TimingStatsJson(totalEncryptStats_)},
        {"recentEncryptions", std::move(recent)},
        {"worstEncryptions", std::move(worst)}
    };
}

size_t MediaFrameEncryptor::GetMaxCiphertextByteSize(webrtc::MediaType mediaType, size_t frameSize) {
    size_t result = 0;
    RunOwnedBoundary(boundaryFailure_, "media-encrypt-capacity", [&] {
        result = [&]() -> size_t {

            const auto saturatingAdd = [](size_t left, size_t right) {
                return left > std::numeric_limits<size_t>::max() - right
                    ? std::numeric_limits<size_t>::max()
                    : left + right;
            };
            const auto saturatingMultiply = [](size_t left, size_t right) {
                return left != 0 && right > std::numeric_limits<size_t>::max() / left
                    ? std::numeric_limits<size_t>::max()
                    : left * right;
            };
            if (mediaType == webrtc::MediaType::VIDEO) {
                size_t capacity = saturatingMultiply(frameSize, 2);
                capacity = saturatingAdd(capacity, saturatingMultiply(kHeaderLength, 2));
                capacity = saturatingAdd(
                    capacity,
                    saturatingMultiply(saturatingMultiply(kTagLength, kMediaH264MaxNalSegments), 2));
                capacity = saturatingAdd(capacity, kMediaH264MaxNalSegments);
                return saturatingAdd(capacity, kMediaH264SignatureWireLength);
            }
            size_t capacity = saturatingAdd(frameSize, kHeaderLength);
            capacity = saturatingAdd(capacity, kTagLength);
            return saturatingAdd(capacity, kMediaFrameSignatureLength);
        }();
    }, OwnedBoundaryCompletion{});
    return result;
}

bool MediaFrameEncryptor::EncryptProtectedPayload(
    EpochMaterial& material,
    const uint8_t* plaintext,
    size_t plaintextSize,
    const std::vector<uint8_t>& aad,
    const std::array<uint8_t, 12>& nonce,
    std::vector<uint8_t>* output) {
    const size_t outputOffset = output->size();
    output->resize(outputOffset + plaintextSize + kTagLength);
#ifdef _WIN32
    BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO auth;
    BCRYPT_INIT_AUTH_MODE_INFO(auth);
    auth.pbNonce = const_cast<PUCHAR>(nonce.data());
    auth.cbNonce = static_cast<ULONG>(nonce.size());
    auth.pbAuthData = aad.empty() ? nullptr : const_cast<PUCHAR>(aad.data());
    auth.cbAuthData = static_cast<ULONG>(aad.size());
    auth.pbTag = output->data() + outputOffset + plaintextSize;
    auth.cbTag = static_cast<ULONG>(kTagLength);
    ULONG written = 0;
    const bool ok = BCryptEncrypt(
            material.aesKey,
            const_cast<PUCHAR>(plaintext),
            static_cast<ULONG>(plaintextSize),
            &auth,
            nullptr,
            0,
            output->data() + outputOffset,
            static_cast<ULONG>(plaintextSize),
            &written,
            0) >= 0
        && written == plaintextSize;
#else
    int written = 0, finalWritten = 0;
    const bool ok = EVP_CIPHER_CTX_reset(cryptoState_->aesGcmContext) == 1
        && EVP_EncryptInit_ex(
            cryptoState_->aesGcmContext,
            EVP_aes_256_gcm(),
            nullptr,
            nullptr,
            nullptr) == 1
        && EVP_CIPHER_CTX_ctrl(
            cryptoState_->aesGcmContext,
            EVP_CTRL_GCM_SET_IVLEN,
            static_cast<int>(nonce.size()),
            nullptr) == 1
        && EVP_EncryptInit_ex(
            cryptoState_->aesGcmContext,
            nullptr,
            nullptr,
            material.frameKey.data(),
            nonce.data()) == 1
        && (aad.empty() || EVP_EncryptUpdate(
            cryptoState_->aesGcmContext,
            nullptr,
            &written,
            aad.data(),
            static_cast<int>(aad.size())) == 1)
        && (plaintextSize == 0 || EVP_EncryptUpdate(
            cryptoState_->aesGcmContext,
            output->data() + outputOffset,
            &written,
            plaintext,
            static_cast<int>(plaintextSize)) == 1)
        && EVP_EncryptFinal_ex(
            cryptoState_->aesGcmContext,
            output->data() + outputOffset + written,
            &finalWritten) == 1
        && EVP_CIPHER_CTX_ctrl(
            cryptoState_->aesGcmContext,
            EVP_CTRL_GCM_GET_TAG,
            kTagLength,
            output->data() + outputOffset + plaintextSize) == 1;
#endif
    if (!ok) output->resize(outputOffset);
    return ok;
}

bool MediaFrameEncryptor::SignFrame(
    const std::vector<uint8_t>& frame,
    std::array<uint8_t, 64>* signature) const {
    crypto_ed25519_sign(
        signature->data(),
        frameSigningSecret_.data(),
        frame.data(),
        frame.size());
    return true;
}

} // namespace nativesender

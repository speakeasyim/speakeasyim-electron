#include "MfAdapter.h"
#include <algorithm>
#include <cstring>

namespace nativesender {

std::vector<uint8_t> MfAdapter::AnnexBToAvcc(
    const std::vector<uint8_t>& annexB,
    bool isKeyFrame,
    const std::vector<uint8_t>& spsPps)
{
    return AnnexBToAvcc(annexB.data(), annexB.size(), isKeyFrame, spsPps);
}

std::vector<uint8_t> MfAdapter::AnnexBToAvcc(
    const uint8_t* data,
    size_t size,
    bool isKeyFrame,
    const std::vector<uint8_t>& spsPps)
{
    std::vector<uint8_t> result;
    std::vector<uint8_t> cachedSpsPps;

    // Reserve approximate space
    result.reserve(size + 64);

    // If keyframe, prepend SPS/PPS in AVCC format
    if (isKeyFrame) {
        if (spsPps.empty()) {
            std::lock_guard<std::mutex> lock(cacheMutex_);
            cachedSpsPps = cachedSpsPps_;
        }
        const std::vector<uint8_t>& spsToUse = spsPps.empty() ? cachedSpsPps : spsPps;

        if (!spsToUse.empty()) {
            // SPS/PPS comes in Annex-B format, convert to AVCC
            auto paramNalus = FindNalUnits(spsToUse.data(), spsToUse.size());
            for (const auto& nalu : paramNalus) {
                WriteLengthPrefix(result, static_cast<uint32_t>(nalu.size));
                result.insert(result.end(), nalu.data, nalu.data + nalu.size);
            }
        }
    }

    // Find all NAL units in the input
    auto nalus = FindNalUnits(data, size);

    for (const auto& nalu : nalus) {
        // Skip parameter sets if we're on a keyframe (already prepended)
        if (isKeyFrame && IsParameterSetNalType(nalu.type)) {
            continue;
        }

        // Write 4-byte length prefix followed by NAL data
        WriteLengthPrefix(result, static_cast<uint32_t>(nalu.size));
        result.insert(result.end(), nalu.data, nalu.data + nalu.size);
    }

    return result;
}

std::optional<std::vector<uint8_t>> MfAdapter::ExtractSpsPps(
    const uint8_t* data,
    size_t size)
{
    auto nalus = FindNalUnits(data, size);

    std::vector<uint8_t> result;
    bool foundSps = false;
    bool foundPps = false;

    for (const auto& nalu : nalus) {
        if (nalu.type == NalType::Sps) {
            // Add SPS with start code
            result.insert(result.end(), {0x00, 0x00, 0x00, 0x01});
            result.insert(result.end(), nalu.data, nalu.data + nalu.size);
            foundSps = true;
        } else if (nalu.type == NalType::Pps) {
            // Add PPS with start code
            result.insert(result.end(), {0x00, 0x00, 0x00, 0x01});
            result.insert(result.end(), nalu.data, nalu.data + nalu.size);
            foundPps = true;
        }
    }

    if (foundSps && foundPps) {
        {
            std::lock_guard<std::mutex> lock(cacheMutex_);
            cachedSpsPps_ = result;
        }
        return result;
    }

    return std::nullopt;
}

std::vector<uint8_t> MfAdapter::GetCachedSpsPps() const
{
    std::lock_guard<std::mutex> lock(cacheMutex_);
    return cachedSpsPps_;
}

void MfAdapter::SetSpsPps(const std::vector<uint8_t>& spsPps)
{
    std::lock_guard<std::mutex> lock(cacheMutex_);
    cachedSpsPps_ = spsPps;
}

void MfAdapter::ClearCache()
{
    std::lock_guard<std::mutex> lock(cacheMutex_);
    cachedSpsPps_.clear();
}

std::optional<MfAdapter::TemporalLayerInfo> MfAdapter::ExtractTemporalLayerInfo(
    const std::vector<uint8_t>& data)
{
    return ExtractTemporalLayerInfo(data.data(), data.size());
}

std::optional<MfAdapter::TemporalLayerInfo> MfAdapter::ExtractTemporalLayerInfo(
    const uint8_t* data,
    size_t size)
{
    MfAdapter parser;
    const auto nalus = parser.FindNalUnits(data, size);
    for (const auto& nalu : nalus) {
        if ((nalu.type != NalType::Prefix && nalu.type != NalType::SliceExtension) || nalu.size < 4) {
            continue;
        }

        const uint8_t byte1 = nalu.data[1];
        const bool svcExtensionFlag = (byte1 & 0x80) != 0;
        if (!svcExtensionFlag) {
            continue;
        }

        const uint8_t byte3 = nalu.data[3];
        TemporalLayerInfo info;
        info.temporalId = static_cast<uint8_t>((byte3 >> 5) & 0x07);
        info.discardableFlag = (byte3 & 0x08) != 0;
        info.outputFlag = (byte3 & 0x04) != 0;
        return info;
    }

    return std::nullopt;
}

std::vector<MfAdapter::NaluInfo> MfAdapter::FindNalUnits(
    const uint8_t* data,
    size_t size)
{
    std::vector<NaluInfo> nalus;

    if (!data || size < 4) {
        return nalus;
    }

    size_t pos = 0;

    // Find first start code
    pos = FindStartCode(data, size, 0);
    if (pos >= size) {
        return nalus;
    }

    while (pos < size) {
        size_t startCodeSize = GetStartCodeSize(data, size, pos);
        size_t naluStart = pos + startCodeSize;

        if (naluStart >= size) {
            break;
        }

        // Find next start code (or end of data)
        size_t nextStart = FindStartCode(data, size, naluStart);
        size_t naluSize = nextStart - naluStart;

        if (naluSize > 0) {
            NaluInfo info;
            info.data = data + naluStart;
            info.size = naluSize;
            info.type = GetNalType(data[naluStart]);
            info.startCodeSize = startCodeSize;
            nalus.push_back(info);
        }

        pos = nextStart;
    }

    return nalus;
}

size_t MfAdapter::FindStartCode(const uint8_t* data, size_t size, size_t offset)
{
    for (size_t i = offset; i + 3 <= size; ++i) {
        // Check for 3-byte start code: 0x00 0x00 0x01
        if (data[i] == 0x00 && data[i + 1] == 0x00 && data[i + 2] == 0x01) {
            return i;
        }
        // Check for 4-byte start code: 0x00 0x00 0x00 0x01
        if (i + 4 <= size &&
            data[i] == 0x00 && data[i + 1] == 0x00 &&
            data[i + 2] == 0x00 && data[i + 3] == 0x01) {
            return i;
        }
    }
    return size;
}

size_t MfAdapter::GetStartCodeSize(const uint8_t* data, size_t size, size_t pos)
{
    if (pos + 4 <= size &&
        data[pos] == 0x00 && data[pos + 1] == 0x00 &&
        data[pos + 2] == 0x00 && data[pos + 3] == 0x01) {
        return 4;
    }
    if (pos + 3 <= size &&
        data[pos] == 0x00 && data[pos + 1] == 0x00 && data[pos + 2] == 0x01) {
        return 3;
    }
    return 0;
}

void MfAdapter::WriteLengthPrefix(std::vector<uint8_t>& out, uint32_t length)
{
    // Big-endian 4-byte length
    out.push_back(static_cast<uint8_t>((length >> 24) & 0xFF));
    out.push_back(static_cast<uint8_t>((length >> 16) & 0xFF));
    out.push_back(static_cast<uint8_t>((length >> 8) & 0xFF));
    out.push_back(static_cast<uint8_t>(length & 0xFF));
}

} // namespace nativesender

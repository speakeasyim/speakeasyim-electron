#include "H264BitstreamParse.h"
#include <sstream>
#include <iomanip>

namespace h264parse {

const char* H264ProfileName(uint8_t profileIdc) {
    switch (profileIdc) {
        case 66:
            return "Baseline";
        case 77:
            return "Main";
        case 88:
            return "Extended";
        case 100:
            return "High";
        case 110:
            return "High10";
        case 122:
            return "High422";
        case 244:
            return "High444";
        default:
            return "unknown";
    }
}

std::string H264LevelName(uint8_t levelIdc) {
    if (levelIdc == 0) {
        return "unknown";
    }

    std::ostringstream oss;
    oss << std::fixed << std::setprecision(1) << (static_cast<double>(levelIdc) / 10.0);
    return oss.str();
}

size_t FindAnnexBStartCodeLength(const BYTE* data, size_t size, size_t offset) {
    if (!data || offset + 3 > size) {
        return 0;
    }

    if (data[offset] == 0x00 && data[offset + 1] == 0x00) {
        if (data[offset + 2] == 0x01) {
            return 3;
        }
        if (offset + 4 <= size && data[offset + 2] == 0x00 && data[offset + 3] == 0x01) {
            return 4;
        }
    }

    return 0;
}

bool TryExtractAnnexBSps(const BYTE* data, size_t size, const BYTE** spsDataOut, size_t* spsSizeOut) {
    if (!data || !spsDataOut || !spsSizeOut) {
        return false;
    }

    size_t offset = 0;
    while (offset + 4 <= size) {
        const size_t startCodeLength = FindAnnexBStartCodeLength(data, size, offset);
        if (startCodeLength == 0) {
            offset += 1;
            continue;
        }

        const size_t nalStart = offset + startCodeLength;
        size_t nalEnd = nalStart;
        while (nalEnd + 3 <= size) {
            if (FindAnnexBStartCodeLength(data, size, nalEnd) > 0) {
                break;
            }
            nalEnd += 1;
        }
        if (nalEnd < size && nalEnd + 3 > size) {
            nalEnd = size;
        }

        if (nalStart < nalEnd) {
            const uint8_t nalType = data[nalStart] & 0x1f;
            if (nalType == 7) {
                *spsDataOut = data + nalStart;
                *spsSizeOut = nalEnd - nalStart;
                return true;
            }
        }

        offset = nalEnd;
    }

    return false;
}

bool TryExtractAvccSps(const BYTE* data, size_t size, const BYTE** spsDataOut, size_t* spsSizeOut) {
    if (!data || !spsDataOut || !spsSizeOut || size < 7 || data[0] != 0x01) {
        return false;
    }

    size_t offset = 5;
    const uint8_t numSps = data[offset++] & 0x1f;
    if (numSps == 0) {
        return false;
    }
    if (offset + 2 > size) {
        return false;
    }

    const size_t spsSize = (static_cast<size_t>(data[offset]) << 8) | static_cast<size_t>(data[offset + 1]);
    offset += 2;
    if (spsSize == 0 || offset + spsSize > size) {
        return false;
    }

    *spsDataOut = data + offset;
    *spsSizeOut = spsSize;
    return true;
}

std::optional<H264ProfileLevelInfo> TryParseH264ProfileLevel(const BYTE* data, size_t size) {
    if (!data || size < 4) {
        return std::nullopt;
    }

    const BYTE* spsData = nullptr;
    size_t spsSize = 0;
    std::string format = "unknown";

    if (TryExtractAvccSps(data, size, &spsData, &spsSize)) {
        format = "avcC";
    } else if (TryExtractAnnexBSps(data, size, &spsData, &spsSize)) {
        format = "AnnexB";
    } else {
        return std::nullopt;
    }

    if (!spsData || spsSize < 4) {
        return std::nullopt;
    }

    H264ProfileLevelInfo info;
    info.format = format;
    info.profileIdc = spsData[1];
    info.constraintFlags = spsData[2];
    info.levelIdc = spsData[3];
    info.spsBytes = spsSize;
    return info;
}

bool ExtractAnnexBParameterSets(
    const BYTE* data,
    size_t size,
    std::vector<uint8_t>& parameterSetsOut)
{
    parameterSetsOut.clear();
    if (!data || size < 4) {
        return false;
    }

    bool foundSps = false;
    bool foundPps = false;
    size_t offset = 0;
    while (offset + 4 <= size) {
        const size_t startCodeLength = FindAnnexBStartCodeLength(data, size, offset);
        if (startCodeLength == 0) {
            offset += 1;
            continue;
        }

        const size_t nalStart = offset + startCodeLength;
        size_t nalEnd = nalStart;
        while (nalEnd + 3 <= size) {
            if (FindAnnexBStartCodeLength(data, size, nalEnd) > 0) {
                break;
            }
            nalEnd += 1;
        }
        if (nalEnd < size && nalEnd + 3 > size) {
            nalEnd = size;
        }

        if (nalStart < nalEnd) {
            const uint8_t nalType = data[nalStart] & 0x1f;
            if (nalType == 7 || nalType == 8) {
                parameterSetsOut.insert(parameterSetsOut.end(), {0x00, 0x00, 0x00, 0x01});
                parameterSetsOut.insert(parameterSetsOut.end(), data + nalStart, data + nalEnd);
                foundSps = foundSps || nalType == 7;
                foundPps = foundPps || nalType == 8;
            }
        }

        offset = nalEnd;
    }

    if (foundSps && foundPps) {
        return true;
    }

    parameterSetsOut.clear();
    return false;
}

bool ExtractAvccParameterSets(
    const BYTE* data,
    size_t size,
    std::vector<uint8_t>& parameterSetsOut)
{
    parameterSetsOut.clear();
    if (!data || size < 8 || data[0] != 0x01) {
        return false;
    }

    size_t offset = 5;
    if (offset >= size) {
        return false;
    }

    bool foundSps = false;
    bool foundPps = false;
    const uint8_t numSps = data[offset++] & 0x1f;
    for (uint8_t i = 0; i < numSps; ++i) {
        if (offset + 2 > size) {
            parameterSetsOut.clear();
            return false;
        }
        const size_t spsSize =
            (static_cast<size_t>(data[offset]) << 8) |
            static_cast<size_t>(data[offset + 1]);
        offset += 2;
        if (spsSize == 0 || offset + spsSize > size) {
            parameterSetsOut.clear();
            return false;
        }

        parameterSetsOut.insert(parameterSetsOut.end(), {0x00, 0x00, 0x00, 0x01});
        parameterSetsOut.insert(parameterSetsOut.end(), data + offset, data + offset + spsSize);
        offset += spsSize;
        foundSps = true;
    }

    if (offset >= size) {
        parameterSetsOut.clear();
        return false;
    }

    const uint8_t numPps = data[offset++];
    for (uint8_t i = 0; i < numPps; ++i) {
        if (offset + 2 > size) {
            parameterSetsOut.clear();
            return false;
        }
        const size_t ppsSize =
            (static_cast<size_t>(data[offset]) << 8) |
            static_cast<size_t>(data[offset + 1]);
        offset += 2;
        if (ppsSize == 0 || offset + ppsSize > size) {
            parameterSetsOut.clear();
            return false;
        }

        parameterSetsOut.insert(parameterSetsOut.end(), {0x00, 0x00, 0x00, 0x01});
        parameterSetsOut.insert(parameterSetsOut.end(), data + offset, data + offset + ppsSize);
        offset += ppsSize;
        foundPps = true;
    }

    if (foundSps && foundPps) {
        return true;
    }

    parameterSetsOut.clear();
    return false;
}

bool TryExtractH264ParameterSets(
    const BYTE* data,
    size_t size,
    std::vector<uint8_t>& parameterSetsOut)
{
    return ExtractAnnexBParameterSets(data, size, parameterSetsOut) ||
        ExtractAvccParameterSets(data, size, parameterSetsOut);
}

// Helper function to create ADTS header
std::vector<BYTE> CreateAdtsHeader(int rawAacFrameLength, UINT samplesPerSecond, UINT channels) {
    std::vector<BYTE> adtsHeader(7);
    int profile = 1; // AAC LC (profile_ObjectType - 1)
    int freqIdx = 4; // Default 44.1KHz

    if (samplesPerSecond == 48000) freqIdx = 3;
    else if (samplesPerSecond == 44100) freqIdx = 4;
    else if (samplesPerSecond == 32000) freqIdx = 5;
    else if (samplesPerSecond == 24000) freqIdx = 6;
    else if (samplesPerSecond == 22050) freqIdx = 7;
    else if (samplesPerSecond == 16000) freqIdx = 8;

    int adtsFrameLength = rawAacFrameLength + 7;

    adtsHeader[0] = 0xFF; // syncword
    adtsHeader[1] = 0xF1; // syncword_part2 MPEG-4, Layer 0, no CRC
    adtsHeader[2] = (BYTE)(((profile) << 6) + ((freqIdx) << 2) + ((channels & 0x4) >> 2));
    adtsHeader[3] = (BYTE)(((channels & 0x3) << 6) + ((adtsFrameLength & 0x1800) >> 11));
    adtsHeader[4] = (BYTE)((adtsFrameLength & 0x7F8) >> 3);
    adtsHeader[5] = (BYTE)(((adtsFrameLength & 0x7) << 5) + 0x1F);
    adtsHeader[6] = 0xFC;

    return adtsHeader;
}

}  // namespace h264parse

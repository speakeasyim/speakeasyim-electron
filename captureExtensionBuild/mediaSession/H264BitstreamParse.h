#pragma once
#include <windows.h>   // BYTE, UINT
#include <cstddef>     // size_t
#include <cstdint>     // uint8_t
#include <optional>
#include <string>
#include <vector>

namespace h264parse {

struct H264ProfileLevelInfo {
    std::string format;
    uint8_t profileIdc = 0;
    uint8_t constraintFlags = 0;
    uint8_t levelIdc = 0;
    size_t spsBytes = 0;
};

const char* H264ProfileName(uint8_t profileIdc);
std::string H264LevelName(uint8_t levelIdc);
std::optional<H264ProfileLevelInfo> TryParseH264ProfileLevel(const BYTE* data, size_t size);
bool TryExtractH264ParameterSets(const BYTE* data, size_t size, std::vector<uint8_t>& parameterSetsOut);
std::vector<BYTE> CreateAdtsHeader(int rawAacFrameLength, UINT samplesPerSecond, UINT channels);

}  // namespace h264parse

#pragma once

#include <cstddef>
#include <cstdint>
#include <vector>

namespace nativesender {

inline constexpr size_t kMediaH264MaxNalSegments = 128;

struct AnnexBMutableTail {
    std::vector<uint8_t>& output;
    size_t offset;
};

size_t EscapedAnnexBLengthBound(size_t inputLength);
size_t EscapedAnnexBLength(const uint8_t* input, size_t inputLength);
size_t EscapeAnnexBInto(const uint8_t* input, size_t inputLength, uint8_t* output);
void EscapeAnnexB(AnnexBMutableTail input);
std::vector<uint8_t> EscapeAnnexB(const std::vector<uint8_t>& input);
void RequireMediaH264SegmentCount(size_t count);

}

#include "MediaFrameAnnexBCodec.h"

#include <cstring>
#include <limits>
#include <stdexcept>

namespace nativesender {

namespace {

class AnnexBWriter {
public:
    explicit AnnexBWriter(uint8_t* data) : data_(data) {}

    void append(const uint8_t* input, size_t length) {
        if (data_ && length > 0) std::memmove(data_ + used_, input, length);
        used_ += length;
    }

    void push_back(uint8_t value) {
        if (data_) data_[used_] = value;
        ++used_;
    }

    size_t size() const { return used_; }

private:
    uint8_t* data_;
    size_t used_{0};
};

size_t TransformAnnexB(const uint8_t* input, size_t inputLength, uint8_t* destination) {
    AnnexBWriter output(destination);
    size_t zeroCount = 0;
    size_t index = 0;
    while (index < inputLength) {
        if (zeroCount == 0) {
            const auto* zero = static_cast<const uint8_t*>(
                std::memchr(input + index, 0, inputLength - index));
            const size_t runEnd = zero ? static_cast<size_t>(zero - input) : inputLength;
            const size_t runLength = runEnd - index;
            output.append(input + index, runLength);
            index = runEnd;
            if (index == inputLength) break;
        }
        const uint8_t value = input[index];
        if ((zeroCount >= 2 && value <= 3) || (zeroCount == 1 && value == 3)) {
            output.push_back(3);
            zeroCount = 0;
        }
        output.push_back(value);
        zeroCount = value == 0 ? zeroCount + 1 : 0;
        ++index;
    }
    if (zeroCount > 0) output.push_back(3);
    return output.size();
}

}

size_t EscapedAnnexBLengthBound(size_t inputLength) {
    const size_t extra = inputLength / 2;
    if (inputLength > std::numeric_limits<size_t>::max() - extra - 2) {
        return std::numeric_limits<size_t>::max();
    }
    return inputLength + extra + 2;
}

size_t EscapedAnnexBLength(const uint8_t* input, size_t inputLength) {
    return TransformAnnexB(input, inputLength, nullptr);
}

size_t EscapeAnnexBInto(const uint8_t* input, size_t inputLength, uint8_t* output) {
    return TransformAnnexB(input, inputLength, output);
}

void EscapeAnnexB(AnnexBMutableTail input) {
    if (input.offset > input.output.size()) throw std::out_of_range("Annex-B escape offset is invalid");
    const size_t inputLength = input.output.size() - input.offset;
    const size_t escapedLength = EscapedAnnexBLength(input.output.data() + input.offset, inputLength);
    const size_t shift = escapedLength - inputLength;
    input.output.resize(input.output.size() + shift);
    std::memmove(
        input.output.data() + input.offset + shift,
        input.output.data() + input.offset,
        inputLength);
    const size_t written = EscapeAnnexBInto(
        input.output.data() + input.offset + shift,
        inputLength,
        input.output.data() + input.offset);
    if (written != escapedLength) throw std::runtime_error("Annex-B escape length mismatch");
}

std::vector<uint8_t> EscapeAnnexB(const std::vector<uint8_t>& input) {
    std::vector<uint8_t> output(EscapedAnnexBLengthBound(input.size()));
    output.resize(EscapeAnnexBInto(input.data(), input.size(), output.data()));
    return output;
}

void RequireMediaH264SegmentCount(size_t count) {
    if (count > kMediaH264MaxNalSegments) {
        throw std::runtime_error("H264 frame exceeds 128 NAL segments");
    }
}

}

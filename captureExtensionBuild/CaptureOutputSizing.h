#pragma once

#include <windows.h>
#include <utility>

namespace capture_output_sizing {

struct Request {
    UINT sourceWidth;
    UINT sourceHeight;
    UINT requestedWidth;
    UINT requestedHeight;
    bool useRequestedSize;
};

UINT AlignEvenAtLeastTwo(UINT value);
std::pair<UINT, UINT> Resolve(const Request& request);

}  // namespace capture_output_sizing

#include "CaptureOutputSizing.h"

#include <algorithm>
#include <cmath>

namespace capture_output_sizing {

UINT AlignEvenAtLeastTwo(UINT value)
{
    return std::max(2u, value & ~1u);
}

UINT AlignNearestEvenAtLeastTwo(double value)
{
    return std::max(2u, static_cast<UINT>(std::round(value / 2.0)) * 2u);
}

std::pair<UINT, UINT> Resolve(const Request& request)
{
    UINT targetWidth = AlignEvenAtLeastTwo(request.sourceWidth);
    UINT targetHeight = AlignEvenAtLeastTwo(request.sourceHeight);

    if (!request.useRequestedSize) {
        return { targetWidth, targetHeight };
    }

    if (request.requestedWidth > 0 && request.requestedHeight > 0) {
        // The requested size is a bounding box, not an exact output shape:
        // both the video processor and the compute shader map the full source
        // onto the full output, so emitting the box verbatim bakes a stretch
        // into the encode for any source with a different aspect
        // (non-16:9 window shares). Fit the source aspect inside the box.
        if (request.sourceWidth > 0 && request.sourceHeight > 0) {
            const double scale = std::min(
                static_cast<double>(request.requestedWidth) / static_cast<double>(request.sourceWidth),
                static_cast<double>(request.requestedHeight) / static_cast<double>(request.sourceHeight));
            targetWidth = AlignNearestEvenAtLeastTwo(std::max(2.0, request.sourceWidth * scale));
            targetHeight = AlignNearestEvenAtLeastTwo(std::max(2.0, request.sourceHeight * scale));
            return { targetWidth, targetHeight };
        }
        targetWidth = AlignEvenAtLeastTwo(request.requestedWidth);
        targetHeight = AlignEvenAtLeastTwo(request.requestedHeight);
        return { targetWidth, targetHeight };
    }

    if (request.requestedWidth > 0 && request.sourceWidth > 0) {
        targetWidth = AlignEvenAtLeastTwo(request.requestedWidth);
        const double scaledHeight = (static_cast<double>(request.sourceHeight) * static_cast<double>(targetWidth)) /
                                    static_cast<double>(request.sourceWidth);
        targetHeight = AlignNearestEvenAtLeastTwo(std::max(2.0, scaledHeight));
        return { AlignEvenAtLeastTwo(targetWidth), AlignEvenAtLeastTwo(targetHeight) };
    }

    if (request.requestedHeight > 0 && request.sourceHeight > 0) {
        targetHeight = AlignEvenAtLeastTwo(request.requestedHeight);
        const double scaledWidth = (static_cast<double>(request.sourceWidth) * static_cast<double>(targetHeight)) /
                                   static_cast<double>(request.sourceHeight);
        targetWidth = AlignNearestEvenAtLeastTwo(std::max(2.0, scaledWidth));
        return { AlignEvenAtLeastTwo(targetWidth), AlignEvenAtLeastTwo(targetHeight) };
    }

    return { targetWidth, targetHeight };
}

}  // namespace capture_output_sizing

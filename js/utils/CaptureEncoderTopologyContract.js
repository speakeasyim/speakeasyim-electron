'use strict';

function matchesCaptureEncoderDimensions(configuredEncodingCount, branch, encoding) {
    if (!Number.isSafeInteger(configuredEncodingCount) || configuredEncodingCount < 1 || configuredEncodingCount > 3) {
        throw new TypeError('configured encoding count must be an integer from 1 to 3');
    }
    const branchWidth = Number(branch?.configuredWidth);
    const branchHeight = Number(branch?.configuredHeight);
    const encodingWidth = Number(encoding?.width);
    const encodingHeight = Number(encoding?.height);
    if (
        !Number.isSafeInteger(branchWidth) || branchWidth < 1 ||
        !Number.isSafeInteger(branchHeight) || branchHeight < 1 ||
        !Number.isSafeInteger(encodingWidth) || encodingWidth < 0 ||
        !Number.isSafeInteger(encodingHeight) || encodingHeight < 0
    ) {
        throw new TypeError('capture encoder dimensions are invalid');
    }
    if (configuredEncodingCount === 1) {
        return encodingWidth === 0 && encodingHeight === 0;
    }
    return branchWidth <= encodingWidth &&
        branchHeight <= encodingHeight &&
        (branchWidth === encodingWidth || branchHeight === encodingHeight);
}

module.exports = { matchesCaptureEncoderDimensions };

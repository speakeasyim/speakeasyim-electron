export const SCREEN_WATCH_FRAME_DIMENSIONS_EXCEEDED = 'SCREEN_WATCH_FRAME_DIMENSIONS_EXCEEDED';

export const SCREEN_WATCH_FRAME_POLICY = Object.freeze({
    maxWidth: 7680,
    maxHeight: 4320,
    maxPixels: 33_177_600,
    errorCode: SCREEN_WATCH_FRAME_DIMENSIONS_EXCEEDED
});

export function validateScreenWatchFramePolicy(policy) {
    const keys = Object.keys(policy || {}).sort();
    const expectedKeys = ['errorCode', 'maxHeight', 'maxPixels', 'maxWidth'];
    if (JSON.stringify(keys) !== JSON.stringify(expectedKeys)) {
        throw new TypeError('Screen watch frame policy has an invalid shape');
    }
    if (
        !Number.isSafeInteger(policy.maxWidth)
        || !Number.isSafeInteger(policy.maxHeight)
        || !Number.isSafeInteger(policy.maxPixels)
        || policy.maxWidth <= 0
        || policy.maxHeight <= 0
        || policy.maxPixels <= 0
        || policy.maxPixels > policy.maxWidth * policy.maxHeight
        || policy.errorCode !== SCREEN_WATCH_FRAME_DIMENSIONS_EXCEEDED
    ) {
        throw new TypeError('Screen watch frame policy is unsafe');
    }
    return policy;
}

export function validateScreenWatchFrameDimensions(width, height, policy = SCREEN_WATCH_FRAME_POLICY) {
    validateScreenWatchFramePolicy(policy);
    if (
        !Number.isSafeInteger(width)
        || !Number.isSafeInteger(height)
        || width <= 0
        || height <= 0
        || width > policy.maxWidth
        || height > policy.maxHeight
        || width > Math.floor(policy.maxPixels / height)
    ) {
        const error = new RangeError(`Screen watch frame dimensions ${width}x${height} exceed the receive policy`);
        error.code = policy.errorCode;
        throw error;
    }
    return { width, height };
}

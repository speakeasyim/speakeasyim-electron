import {
    validateScreenWatchFrameDimensions,
    validateScreenWatchFramePolicy
} from '../mediasoup/ui/screenWatchFrameDimensions.js';

/**
 * ScreenShareRenderWorker.js
 *
 * Web Worker for off-main-thread video frame rendering.
 * Receives VideoFrame objects via postMessage and renders them to an OffscreenCanvas.
 * This prevents main thread JS execution from causing frame display stalls.
 *
 * @requires Chrome 94+ (MediaStreamTrackProcessor, VideoFrame)
 */

function presentationNow() {
    return performance.now();
}
let offscreenCanvas = null;
let ctx = null;
let frameCount = 0;
let renderStartedAt = 0;

// Performance tracking
let lastFrameTime = 0;
let renderGapCount = 0;
let maxRenderGapMs = 0;
let lastRenderGapMs = 0;
let stopRequested = false;
let receivedFrameCount = 0;
let expectedFrameCount = null;
let stopFinalized = false;
let framePolicy = null;
let workerGeneration = null;
let presentationSequence = 0;
let failedFrameCloseCount = 0;
const closedFrames = new WeakSet();
let drawnFrameCount = 0;
let lastReceiptAtMs = 0;
let lastReceiptGapMs = 0;
let maxReceiptGapMs = 0;
let lastDrawAtMs = 0;
let lastDrawGapMs = 0;
let maxDrawGapMs = 0;

const RECOVERY_FRAME_GAP_MS = 1000;
// every VideoFrame this worker has received stays registered here until
// closed, and the whole set is force-closed on every exit path — a received
// frame can never outlive the worker unclosed, regardless of draw errors or
// context teardown.
const ownedFrames = new Set();

function closeOwnedFrames() {
    for (const frame of Array.from(ownedFrames)) {
        safeCloseFrame(frame);
    }
    ownedFrames.clear();
}

self.onmessage = (event) => {
    const message = event.data;
    const containedFrames = collectContainedFrames(message);
    try {
        validateWorkerMessage(message, containedFrames);
        const { type, data } = message;
        switch (type) {
            case 'init':
                handleInit(data);
                break;

            case 'frame':
                handleFrame(data);
                break;

            case 'stop':
                handleStop(data);
                break;

            case 'getStats':
                sendDetailedStats();
                break;

            case 'getPresentationAggregate':
                sendPresentationAggregate(data);
                break;
        }
    } catch (error) {
        for (const frame of containedFrames) {
            safeCloseFrame(frame);
        }
        throw error;
    }
};

function hasExactObjectKeys(value, expectedKeys) {
    return Boolean(
        value
        && typeof value === 'object'
        && !Array.isArray(value)
        && JSON.stringify(Object.keys(value).sort()) === JSON.stringify(expectedKeys)
    );
}

function validateWorkerMessage(message, containedFrames) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
        throw new TypeError('Screen share render worker message has an invalid shape');
    }
    switch (message.type) {
        case 'init': {
            if (
                !hasExactObjectKeys(message, ['data', 'type'])
                || !hasExactObjectKeys(message.data, [
                    'canvas',
                    'errorCode',
                    'generation',
                    'maxHeight',
                    'maxPixels',
                    'maxWidth'
                ])
            ) {
                throw new TypeError('Screen share render worker message has an invalid shape');
            }
            if (
                containedFrames.size !== 0
                || !message.data.canvas
                || typeof message.data.canvas !== 'object'
                || Array.isArray(message.data.canvas)
                || typeof message.data.canvas.getContext !== 'function'
                || !Number.isSafeInteger(message.data.generation)
                || message.data.generation < 1
            ) {
                throw new TypeError('Screen share render worker init values are invalid');
            }
            validateScreenWatchFramePolicy({
                maxWidth: message.data.maxWidth,
                maxHeight: message.data.maxHeight,
                maxPixels: message.data.maxPixels,
                errorCode: message.data.errorCode
            });
            return;
        }
        case 'frame': {
            if (
                !hasExactObjectKeys(message, ['data', 'type'])
                || !hasExactObjectKeys(message.data, ['frame', 'transferSequence'])
            ) {
                throw new TypeError('Screen share render worker message has an invalid shape');
            }
            if (
                !(message.data.frame instanceof VideoFrame)
                || containedFrames.size !== 1
                || !containedFrames.has(message.data.frame)
                || !Number.isSafeInteger(message.data.transferSequence)
                || message.data.transferSequence !== receivedFrameCount + 1
            ) {
                throw new TypeError('Screen share render worker frame data is invalid');
            }
            return;
        }
        case 'stop': {
            if (
                !hasExactObjectKeys(message, ['data', 'type'])
                || !hasExactObjectKeys(message.data, ['expectedFrameCount'])
            ) {
                throw new TypeError('Screen share render worker message has an invalid shape');
            }
            if (
                containedFrames.size !== 0
                || !Number.isSafeInteger(message.data.expectedFrameCount)
                || message.data.expectedFrameCount < 0
            ) {
                throw new TypeError('Screen share render worker stop values are invalid');
            }
            return;
        }
        case 'getStats': {
            if (!hasExactObjectKeys(message, ['type'])) {
                throw new TypeError('Screen share render worker message has an invalid shape');
            }
            if (containedFrames.size !== 0) {
                throw new TypeError('Screen share render worker stats values are invalid');
            }
            return;
        }
        case 'getPresentationAggregate': {
            if (
                !hasExactObjectKeys(message, ['data', 'type'])
                || !hasExactObjectKeys(message.data, ['requestId'])
                || containedFrames.size !== 0
                || typeof message.data.requestId !== 'string'
                || !message.data.requestId
            ) {
                throw new TypeError('Screen share render worker aggregate values are invalid');
            }
            return;
        }
        default:
            throw new TypeError('Screen share render worker message type is invalid');
    }
}

function collectContainedFrames(value) {
    const frames = new Set();
    const pending = [];
    const visited = new Set();
    const schedule = (candidate) => {
        if (!candidate || typeof candidate !== 'object' || visited.has(candidate)) {
            return;
        }
        visited.add(candidate);
        pending.push(candidate);
    };
    schedule(value);
    while (pending.length > 0) {
        const candidate = pending.pop();
        if (typeof VideoFrame === 'function' && candidate instanceof VideoFrame) {
            frames.add(candidate);
            continue;
        }
        if (Array.isArray(candidate)) {
            for (const entry of candidate) {
                schedule(entry);
            }
            continue;
        }
        const tag = Object.prototype.toString.call(candidate);
        if (tag === '[object Map]') {
            for (const [key, entry] of candidate.entries()) {
                schedule(key);
                schedule(entry);
            }
            continue;
        }
        if (tag === '[object Set]') {
            for (const entry of candidate.values()) {
                schedule(entry);
            }
            continue;
        }
        if (tag === '[object Object]') {
            for (const key of Object.keys(candidate)) {
                schedule(candidate[key]);
            }
        }
    }
    return frames;
}

function handleInit(data) {
    const keys = Object.keys(data || {}).sort();
    const expectedKeys = [
        'canvas',
        'errorCode',
        'generation',
        'maxHeight',
        'maxPixels',
        'maxWidth'
    ];
    if (JSON.stringify(keys) !== JSON.stringify(expectedKeys)) {
        throw new TypeError('Screen share render worker init has an invalid shape');
    }
    framePolicy = validateScreenWatchFramePolicy({
        maxWidth: data.maxWidth,
        maxHeight: data.maxHeight,
        maxPixels: data.maxPixels,
        errorCode: data.errorCode
    });
    stopRequested = false;
    receivedFrameCount = 0;
    expectedFrameCount = null;
    stopFinalized = false;
    if (!Number.isSafeInteger(data.generation) || data.generation < 1) {
        throw new TypeError('Screen share render worker generation is invalid');
    }
    workerGeneration = data.generation;
    presentationSequence = 0;
    drawnFrameCount = 0;
    lastReceiptAtMs = 0;
    lastReceiptGapMs = 0;
    maxReceiptGapMs = 0;
    lastDrawAtMs = 0;
    lastDrawGapMs = 0;
    maxDrawGapMs = 0;
    offscreenCanvas = data.canvas;
    ctx = offscreenCanvas.getContext('2d', {
        alpha: false,
        desynchronized: true
    });

    const now = presentationNow();
    renderStartedAt = now;
    lastFrameTime = 0;

    self.postMessage({ type: 'ready' });
}

function handleFrame(data) {
    const videoFrame = data.frame;
    ownedFrames.add(videoFrame);
    receivedFrameCount++;
    const transferSequence = data.transferSequence;
    const receivedAtWorkerMs = presentationNow();
    if (lastReceiptAtMs > 0) {
        lastReceiptGapMs = receivedAtWorkerMs - lastReceiptAtMs;
        if (lastReceiptGapMs > maxReceiptGapMs) {
            maxReceiptGapMs = lastReceiptGapMs;
        }
    }
    lastReceiptAtMs = receivedAtWorkerMs;

    if (stopRequested || !ctx || !offscreenCanvas) {
        safeCloseFrame(videoFrame);
        if (failedFrameCloseCount === 0) self.postMessage({ type: 'frameClosed', generation: workerGeneration, transferSequence });
        finalizeStopWhenDrained();
        return;
    }

    try {
        frameCount++;
        const now = receivedAtWorkerMs;
        let frameInterval = 0;
        let shouldEmitRenderEvent = false;
        let renderEventPhase = 'steady';

        if (lastFrameTime > 0) {
            frameInterval = now - lastFrameTime;

            if (frameInterval >= RECOVERY_FRAME_GAP_MS) {
                renderGapCount++;
                lastRenderGapMs = frameInterval;
                if (frameInterval > maxRenderGapMs) maxRenderGapMs = frameInterval;
                shouldEmitRenderEvent = true;
                renderEventPhase = 'recovery';
            }
        } else {
            shouldEmitRenderEvent = true;
            renderEventPhase = 'initial';
        }

        const frameWidth = videoFrame.displayWidth || videoFrame.codedWidth;
        const frameHeight = videoFrame.displayHeight || videoFrame.codedHeight;
        validateScreenWatchFrameDimensions(frameWidth, frameHeight, framePolicy);

        if (frameWidth !== offscreenCanvas.width || frameHeight !== offscreenCanvas.height) {
            offscreenCanvas.width = frameWidth;
            offscreenCanvas.height = frameHeight;

            self.postMessage({
                type: 'resize',
                width: frameWidth,
                height: frameHeight
            });
        }

        let drewFrame = false;
        try {
            ctx.drawImage(videoFrame, 0, 0);
            drewFrame = true;
            const presentationTimeMs = receivedAtWorkerMs;
            drawnFrameCount += 1;
            presentationSequence += 1;
            if (lastDrawAtMs > 0) {
                lastDrawGapMs = presentationTimeMs - lastDrawAtMs;
                if (lastDrawGapMs > maxDrawGapMs) {
                    maxDrawGapMs = lastDrawGapMs;
                }
            }
            lastDrawAtMs = presentationTimeMs;
        } catch (e) {
            self.postMessage({ type: 'error', message: `Draw error: ${e.message}` });
        }

        if (drewFrame && shouldEmitRenderEvent) {
            self.postMessage({
                type: 'frameRendered',
                phase: renderEventPhase,
                gapMs: Number(frameInterval.toFixed(1)),
                totalFrames: frameCount,
                renderedAtMs: Number(now.toFixed(1))
            });
        }

        lastFrameTime = now;
    } catch (error) {
        self.postMessage({
            type: 'error',
            message: `Frame handling error: ${error.message}`,
            code: error.code || null
        });
    } finally {
        safeCloseFrame(videoFrame);
        if (failedFrameCloseCount === 0) self.postMessage({ type: 'frameClosed', generation: workerGeneration, transferSequence });
        finalizeStopWhenDrained();
    }
}

function handleStop(data = {}) {
    const requestedFrameCount = data.expectedFrameCount;
    if (!Number.isSafeInteger(requestedFrameCount) || requestedFrameCount < 0) {
        throw new Error('[ScreenShareRenderWorker] stop expectedFrameCount must be a non-negative safe integer');
    }

    stopRequested = true;
    expectedFrameCount = requestedFrameCount;
    finalizeStopWhenDrained();
}

function finalizeStopWhenDrained() {
    if (
        !stopRequested
        || stopFinalized
        || expectedFrameCount === null
        || receivedFrameCount < expectedFrameCount
    ) {
        return;
    }

    stopFinalized = true;
    closeOwnedFrames();
    sendDetailedStats();

    ctx = null;
    offscreenCanvas = null;
    frameCount = 0;
    renderStartedAt = 0;
    lastFrameTime = 0;
    renderGapCount = 0;
    maxRenderGapMs = 0;
    lastRenderGapMs = 0;
    workerGeneration = null;
    presentationSequence = 0;
    drawnFrameCount = 0;
    lastReceiptAtMs = 0;
    lastReceiptGapMs = 0;
    maxReceiptGapMs = 0;
    lastDrawAtMs = 0;
    lastDrawGapMs = 0;
    maxDrawGapMs = 0;

    self.postMessage({
        type: 'stopped',
        receivedFrameCount,
        expectedFrameCount,
        failedFrameCloseCount
    });
    setTimeout(() => {
        closeOwnedFrames();
        self.close();
    }, 250);
}

function sendDetailedStats() {
    self.postMessage({
        type: 'detailedStats',
        totalFrames: frameCount,
        totalDropped: 0,
        resolution: offscreenCanvas ? `${offscreenCanvas.width}x${offscreenCanvas.height}` : 'N/A',
        uptime: renderStartedAt > 0 ? ((presentationNow() - renderStartedAt) / 1000).toFixed(1) : 0,
        renderGapCount,
        maxRenderGapMs: Number(maxRenderGapMs.toFixed(1)),
        lastRenderGapMs: Number(lastRenderGapMs.toFixed(1))
    });
}

function sendPresentationAggregate(data = {}) {
    if (
        !hasExactObjectKeys(data, ['requestId'])
        || typeof data.requestId !== 'string'
        || !data.requestId
    ) {
        throw new TypeError('Screen share render worker aggregate request is invalid');
    }
    self.postMessage({
        type: 'presentationAggregate',
        requestId: data.requestId,
        generation: workerGeneration,
        sampledAtMs: presentationNow(),
        canvasWidth: offscreenCanvas?.width ?? null,
        canvasHeight: offscreenCanvas?.height ?? null,
        receivedFrameCount,
        drawnFrameCount,
        presentationSequence,
        lastReceiptGapMs,
        maxReceiptGapMs,
        lastDrawGapMs,
        maxDrawGapMs
    });
}

function safeCloseFrame(videoFrame) {
    if (!videoFrame || closedFrames.has(videoFrame)) return;
    closedFrames.add(videoFrame);
    ownedFrames.delete(videoFrame);
    try {
        videoFrame.close();
    } catch (error) {
        failedFrameCloseCount += 1;
        self.postMessage({ type: 'error', message: `Frame closure failed: ${error.message}` });
    }
}

import {
    UnauthenticatedMediaFrameError,
    PayloadAuthenticationMediaFrameError,
    commitReplayWindow,
    decryptMediaFrameV2,
    encryptMediaFrameV2,
    forgetDerivedMaterial,
    inspectEncryptedMediaFrameV2,
    h264NalTypesFromParsedFrame,
    inspectReplayWindow,
    parseEncryptedMediaFrameV2
} from './mediaEncryption/frameV2.js';
import { MEDIA_FRAME_MAGIC } from '../../shared/mediaE2eeContract.mjs';

const FRAME_MAGIC = MEDIA_FRAME_MAGIC;
const H264_AVCC_LENGTH_BYTES = 4;
const H264_NAL_HEADER_BYTES = 1;
const H264_EXTENDED_VCL_NAL_TYPES = new Set([20, 21]);
const H264_ENCRYPTED_FRAME_HEADER_MISSING_ERROR = '[MediaEncryptionTransformWorker] encrypted H264 media frame header is missing';
const AUTHENTICATION_FAILURE_CONSECUTIVE_LIMIT = 4;
const MEDIA_RECV_LAG_BUDGET_MS = 500;
const MEDIA_RECV_LAG_KEY_FRAME_REQUEST_INTERVAL_MS = 1000;
const receiveLagStates = new Map();
const MEDIA_RECV_PIPELINE_DEPTH = 4;
const roomKeyRings = new Map();
const pendingReceiverVerifications = new Map();
const detachedAttachments = new Map();
const attachmentContexts = new Map();
const attachmentInFlightCounts = new Map();
const pendingAttachmentDetaches = new Map();
const terminalAttachmentAuthorities = new Map();
const TERMINAL_ATTACHMENT_AUTHORITY_LIMIT = 64;
const TRANSFORM_TIMING_SAMPLE_LIMIT = 256;
const TRANSFORM_WORKER_HEARTBEAT_INTERVAL_MS = 100;
const TRANSFORM_WORKER_HEALTH_INTERVAL_MS = 1000;
let transformFailureSequence = 0;
let transformFrameSequence = 0;
let staleFrameDropSequence = 0;
let replayFrameDropSequence = 0;
let epochTransitionFrameDropSequence = 0;
let nonDecryptableH264FrameDropSequence = 0;
let unauthenticatedFrameDropSequence = 0;
let receiveLagFrameDropSequence = 0;
let receiveLagUnavailableSequence = 0;
let transformDetachAckSequence = 0;
let transformWorkerHealthSequence = 0;
let transformWorkerHeartbeatTimer = null;
let transformWorkerLoopLagTimer = null;
let transformWorkerLastHeartbeatAtMs = null;
let transformWorkerLastHealthAtMs = null;
let transformWorkerHeartbeatGapMaxMs = 0;
let transformTimingEnabled = false;

function roundTimingMs(value) {
    return Math.round(value * 10) / 10;
}

function timingPercentile(values, ratio) {
    if (values.length === 0) return null;
    const sorted = [...values].sort((left, right) => left - right);
    return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)];
}

function recordTimingValue(values, value) {
    if (!transformTimingEnabled) return;
    if (!Number.isFinite(value) || value < 0) return;
    values.push(value);
    if (values.length > TRANSFORM_TIMING_SAMPLE_LIMIT) values.shift();
}

function createTransformTimingAccumulator(windowStartedAtMs = performance.now()) {
    return {
        receiveAgeMs: [],
        transformMs: [],
        cryptoAwaitMs: [],
        timedFrameCount: 0,
        phaseOutliers: {
            transform: null,
            receiveAge: null
        },
        inFlightMax: 0,
        windowStartedAtMs
    };
}

function recordTransformTimingValue(context, value) {
    if (!transformTimingEnabled || !Number.isFinite(value) || value < 0) return;
    context.timing.timedFrameCount += 1;
    recordTimingValue(context.timing.transformMs, value);
}

function timingPoint(value) {
    return Number.isFinite(value) && value >= 0 ? roundTimingMs(value) : null;
}

function createTransformPhaseRecord(frame, context, admittedAtMs, metadata = null) {
    return {
        attachmentId: context.attachmentId,
        direction: context.direction,
        epoch: null,
        counter: null,
        kind: context.kind,
        frameType: normalizedFrameType(frame),
        frameByteLength: null,
        rtpTimestamp: Number.isSafeInteger(frame?.timestamp) ? frame.timestamp : null,
        ssrc: Number.isSafeInteger(metadata?.synchronizationSource) ? metadata.synchronizationSource : null,
        queueDepth: context.direction === 'send' ? 1 : null,
        admittedAtMs,
        receiveTimeMs: Number.isFinite(metadata?.receiveTime) ? metadata.receiveTime : null,
        dataReadAtMs: null,
        parsedAtMs: null,
        cryptoSettledAtMs: null,
        completionStartedAtMs: null,
        finishedAtMs: null,
        enqueueStartedAtMs: null,
        enqueueReturnedAtMs: null,
        diagnosticsStartedAtMs: null,
        diagnosticsEndedAtMs: null,
        writeSettledAtMs: null,
        writeOutcome: 'not-written',
        retained: false
    };
}

function phaseRecordSnapshot(record) {
    return Object.freeze({
        attachmentId: record.attachmentId,
        direction: record.direction,
        epoch: record.epoch,
        counter: record.counter,
        kind: record.kind,
        frameType: record.frameType,
        frameByteLength: record.frameByteLength,
        rtpTimestamp: record.rtpTimestamp,
        ssrc: record.ssrc,
        queueDepth: record.queueDepth,
        admittedAtMs: timingPoint(record.admittedAtMs),
        receiveTimeMs: timingPoint(record.receiveTimeMs),
        dataReadAtMs: timingPoint(record.dataReadAtMs),
        parsedAtMs: timingPoint(record.parsedAtMs),
        cryptoSettledAtMs: timingPoint(record.cryptoSettledAtMs),
        completionStartedAtMs: timingPoint(record.completionStartedAtMs),
        finishedAtMs: timingPoint(record.finishedAtMs),
        enqueueStartedAtMs: timingPoint(record.enqueueStartedAtMs),
        enqueueReturnedAtMs: timingPoint(record.enqueueReturnedAtMs),
        diagnosticsStartedAtMs: timingPoint(record.diagnosticsStartedAtMs),
        diagnosticsEndedAtMs: timingPoint(record.diagnosticsEndedAtMs),
        writeSettledAtMs: timingPoint(record.writeSettledAtMs),
        writeOutcome: record.writeOutcome
    });
}

function phaseDuration(record) {
    const end = record.enqueueReturnedAtMs
        ?? record.diagnosticsEndedAtMs
        ?? record.finishedAtMs
        ?? record.cryptoSettledAtMs;
    return Number.isFinite(end) ? end - record.admittedAtMs : null;
}

function retainTransformPhaseRecord(context, record) {
    if (record.retained || !transformTimingEnabled || !context.timing) return;
    if (!Number.isSafeInteger(record.epoch) || typeof record.counter !== 'string') return;
    if (!Number.isSafeInteger(record.frameByteLength) || !Number.isSafeInteger(record.queueDepth)) return;
    if (!Number.isFinite(record.diagnosticsEndedAtMs)) return;
    if (record.writeOutcome === 'pending') return;
    if (
        (record.writeOutcome === 'fulfilled' || record.writeOutcome === 'rejected')
        && !Number.isFinite(record.writeSettledAtMs)
    ) return;
    record.retained = true;
    const snapshot = phaseRecordSnapshot(record);
    const transformDuration = phaseDuration(record);
    const currentTransform = context.timing.phaseOutliers.transform;
    if (
        Number.isFinite(transformDuration)
        && (
            currentTransform === null
            || transformDuration > phaseDuration(currentTransform)
        )
    ) {
        context.timing.phaseOutliers.transform = snapshot;
    }
    const receiveAge = Number.isFinite(record.receiveTimeMs)
        ? record.admittedAtMs - record.receiveTimeMs
        : null;
    const currentReceiveAge = context.timing.phaseOutliers.receiveAge;
    if (
        Number.isFinite(receiveAge)
        && receiveAge >= 0
        && (
            currentReceiveAge === null
            || receiveAge > currentReceiveAge.admittedAtMs - currentReceiveAge.receiveTimeMs
        )
    ) {
        context.timing.phaseOutliers.receiveAge = snapshot;
    }
}

function summarizeTimingValues(values) {
    if (values.length === 0) {
        return { p50Ms: null, p95Ms: null, maxMs: null };
    }
    return {
        p50Ms: roundTimingMs(timingPercentile(values, 0.5)),
        p95Ms: roundTimingMs(timingPercentile(values, 0.95)),
        maxMs: roundTimingMs(Math.max(...values))
    };
}

function takeTransformTimingSnapshot(context) {
    const timing = context.timing;
    const windowEndedAtMs = performance.now();
    context.timingBatchSequence = (context.timingBatchSequence || 0) + 1;
    context.timingCumulativeSampleCount = (context.timingCumulativeSampleCount || 0) + timing.timedFrameCount;
    const snapshot = {
        batchSequence: context.timingBatchSequence,
        cumulativeSampleCount: context.timingCumulativeSampleCount,
        timeOriginEpochMs: context.timingTimeOriginEpochMs ?? performance.timeOrigin,
        sampleCount: timing.transformMs.length,
        receiveAge: context.direction === 'recv' ? summarizeTimingValues(timing.receiveAgeMs) : null,
        transform: summarizeTimingValues(timing.transformMs),
        cryptoAwait: context.direction === 'recv' ? summarizeTimingValues(timing.cryptoAwaitMs) : null,
        phaseOutliers: {
            transform: timing.phaseOutliers.transform,
            receiveAge: context.direction === 'recv' ? timing.phaseOutliers.receiveAge : null
        },
        inFlightMax: timing.inFlightMax,
        windowStartedAtMs: roundTimingMs(timing.windowStartedAtMs),
        windowEndedAtMs: roundTimingMs(windowEndedAtMs)
    };
    context.timing = createTransformTimingAccumulator(windowEndedAtMs);
    return snapshot;
}

function transformWorkerInFlightTotal() {
    let total = 0;
    for (const count of attachmentInFlightCounts.values()) total += count;
    return total;
}

function stopTransformWorkerHeartbeat() {
    if (transformWorkerHeartbeatTimer === null) return;
    clearInterval(transformWorkerHeartbeatTimer);
    transformWorkerHeartbeatTimer = null;
    if (transformWorkerLoopLagTimer !== null) clearTimeout(transformWorkerLoopLagTimer);
    transformWorkerLoopLagTimer = null;
    transformWorkerLastHeartbeatAtMs = null;
    transformWorkerLastHealthAtMs = null;
    transformWorkerHeartbeatGapMaxMs = 0;
}

function stopTransformWorkerHeartbeatIfIdle() {
    if (attachmentContexts.size > 0) return;
    stopTransformWorkerHeartbeat();
}

function postTransformWorkerHealth(loopLagStartedAtMs) {
    transformWorkerLoopLagTimer = null;
    if (attachmentContexts.size === 0) {
        stopTransformWorkerHeartbeatIfIdle();
        return;
    }
    const sampledAtMs = performance.now();
    self.postMessage({
        type: 'media-e2ee-transform-worker-health',
        sequence: ++transformWorkerHealthSequence,
        sampledAtMs: roundTimingMs(sampledAtMs),
        heartbeatGapMaxMs: roundTimingMs(transformWorkerHeartbeatGapMaxMs),
        loopLagMs: roundTimingMs(sampledAtMs - loopLagStartedAtMs),
        attachmentCount: attachmentContexts.size,
        inFlightTotal: transformWorkerInFlightTotal()
    });
    transformWorkerHeartbeatGapMaxMs = 0;
}

function startTransformWorkerHeartbeat() {
    if (!transformTimingEnabled || transformWorkerHeartbeatTimer !== null) return;
    const startedAtMs = performance.now();
    transformWorkerLastHeartbeatAtMs = startedAtMs;
    transformWorkerLastHealthAtMs = startedAtMs;
    transformWorkerHeartbeatTimer = setInterval(() => {
        const nowMs = performance.now();
        transformWorkerHeartbeatGapMaxMs = Math.max(
            transformWorkerHeartbeatGapMaxMs,
            nowMs - transformWorkerLastHeartbeatAtMs
        );
        transformWorkerLastHeartbeatAtMs = nowMs;
        if (
            nowMs - transformWorkerLastHealthAtMs >= TRANSFORM_WORKER_HEALTH_INTERVAL_MS
            && transformWorkerLoopLagTimer === null
        ) {
            transformWorkerLastHealthAtMs = nowMs;
            transformWorkerLoopLagTimer = setTimeout(() => postTransformWorkerHealth(nowMs), 0);
        }
    }, TRANSFORM_WORKER_HEARTBEAT_INTERVAL_MS);
}

function requireExactWorkerMessageKeys(message, expectedKeys, fieldName) {
    const actualKeys = Object.keys(message).sort();
    const sortedExpectedKeys = [...expectedKeys].sort();
    if (
        actualKeys.length !== sortedExpectedKeys.length
        || actualKeys.some((key, index) => key !== sortedExpectedKeys[index])
    ) {
        throw new Error(`[MediaEncryptionTransformWorker] ${fieldName} has an invalid shape`);
    }
}

function setTransformTimingEnabled(message) {
    requireExactWorkerMessageKeys(message, ['type', 'enabled'], 'transform timing command');
    if (typeof message.enabled !== 'boolean') {
        throw new Error('[MediaEncryptionTransformWorker] transform timing enabled must be boolean');
    }
    if (transformTimingEnabled === message.enabled) return;
    transformTimingEnabled = message.enabled;
    for (const context of attachmentContexts.values()) {
        context.timing = transformTimingEnabled ? createTransformTimingAccumulator() : null;
    }
    if (transformTimingEnabled && attachmentContexts.size > 0) {
        startTransformWorkerHeartbeat();
    } else {
        stopTransformWorkerHeartbeat();
    }
}
function createH264FrameStats() {
    return {
        frameCount: 0,
        markedKeyFrameCount: 0,
        markedDeltaFrameCount: 0,
        idrFrameCount: 0,
        nonIdrFrameCount: 0,
        spsPpsIdrFrameCount: 0,
        nonIdrMarkedKeyFrameCount: 0,
        idrMarkedDeltaFrameCount: 0,
        maxEncryptedSegmentCount: 0
    };
}

function requireString(value, fieldName) {
    if (typeof value !== 'string') {
        throw new Error(`[MediaEncryptionTransformWorker] ${fieldName} is required`);
    }
    const normalized = value;
    if (!normalized) {
        throw new Error(`[MediaEncryptionTransformWorker] ${fieldName} is required`);
    }
    return normalized;
}

function requireSafeInteger(value, fieldName) {
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error(`[MediaEncryptionTransformWorker] ${fieldName} must be a safe integer`);
    }
    return value;
}

function toUint8Array(value, fieldName) {
    if (value instanceof Uint8Array) {
        return value;
    }
    if (value instanceof ArrayBuffer) {
        return new Uint8Array(value);
    }
    throw new Error(`[MediaEncryptionTransformWorker] ${fieldName} must be binary data`);
}


function normalizeCodec(value) {
    return requireString(value, 'codec').toLowerCase();
}

function normalizedFrameType(frame) {
    return frameType(frame) === 'key' ? 'key' : 'delta';
}

function hasFrameMagicAt(data, offset) {
    return (
        offset >= 0 &&
        data.length >= offset + FRAME_MAGIC.length &&
        data[offset] === FRAME_MAGIC[0] &&
        data[offset + 1] === FRAME_MAGIC[1] &&
        data[offset + 2] === FRAME_MAGIC[2] &&
        data[offset + 3] === FRAME_MAGIC[3]
    );
}

function h264StartCodeLengthAt(data, offset) {
    if (offset < 0 || data.length < offset + 3) {
        return 0;
    }
    if (data[offset] !== 0x00 || data[offset + 1] !== 0x00) {
        return 0;
    }
    if (data[offset + 2] === 0x01) {
        return 3;
    }
    if (data.length >= offset + 4 && data[offset + 2] === 0x00 && data[offset + 3] === 0x01) {
        return 4;
    }
    return 0;
}

function h264NalType(headerByte) {
    return headerByte & 0x1f;
}

function isH264VclNalType(nalType) {
    if (nalType >= 1 && nalType <= 5) {
        return true;
    }
    return H264_EXTENDED_VCL_NAL_TYPES.has(nalType);
}

function findH264StartCode(data, offset) {
    for (let index = Math.max(0, offset); index <= data.length - 3; index += 1) {
        if (h264StartCodeLengthAt(data, index) > 0) {
            return index;
        }
    }
    return -1;
}

function h264VclClearEnd(headerEnd, _nalEnd) {
    return headerEnd;
}

function findFrameMagic(data, startOffset, endOffset) {
    const maxOffset = Math.min(endOffset, data.length - FRAME_MAGIC.length);
    for (let offset = Math.max(0, startOffset); offset <= maxOffset; offset += 1) {
        if (hasFrameMagicAt(data, offset)) {
            return offset;
        }
    }
    return -1;
}


function readUint32BigEndian(data, offset) {
    return (
        (data[offset] * 0x1000000) +
        (data[offset + 1] << 16) +
        (data[offset + 2] << 8) +
        data[offset + 3]
    );
}

function h264AvccClearPrefixLength(data, encrypted) {
    let offset = 0;
    let clearLength = null;

    while (offset + H264_AVCC_LENGTH_BYTES + H264_NAL_HEADER_BYTES <= data.length) {
        const nalLength = readUint32BigEndian(data, offset);
        if (nalLength < H264_NAL_HEADER_BYTES) {
            return null;
        }
        const nalStart = offset + H264_AVCC_LENGTH_BYTES;
        const headerEnd = nalStart + H264_NAL_HEADER_BYTES;
        const nextOffset = nalStart + nalLength;
        const nalType = h264NalType(data[nalStart]);
        if (encrypted && isH264VclNalType(nalType)) {
            const magicOffset = findFrameMagic(data, headerEnd, h264VclClearEnd(headerEnd, nextOffset));
            if (magicOffset >= 0) {
                return magicOffset;
            }
        }
        if (!encrypted && isH264VclNalType(nalType)) {
            return h264VclClearEnd(headerEnd, nextOffset);
        }
        clearLength = encrypted ? headerEnd : nextOffset;
        if (nextOffset === data.length) {
            return encrypted ? null : clearLength;
        }
        if (nextOffset > data.length) {
            return null;
        }
        offset = nextOffset;
    }

    return encrypted ? null : clearLength;
}

function h264RawClearPrefixLength(data, encrypted) {
    if (data.length < H264_NAL_HEADER_BYTES) {
        return null;
    }
    const nalType = h264NalType(data[0]);
    if (!isH264VclNalType(nalType)) {
        return null;
    }
    const clearEnd = h264VclClearEnd(H264_NAL_HEADER_BYTES, data.length);
    if (encrypted) {
        const magicOffset = findFrameMagic(data, H264_NAL_HEADER_BYTES, clearEnd);
        return magicOffset >= 0 ? magicOffset : null;
    }
    return clearEnd;
}


function h264FrameShape(data) {
    if (h264StartCodeLengthAt(data, 0) > 0) {
        return 'annex-b';
    }
    const avccPrefix = h264AvccClearPrefixLength(data, false);
    if (avccPrefix !== null) {
        return 'avcc';
    }
    if (h264RawClearPrefixLength(data, false) !== null) {
        return 'raw';
    }
    return 'unknown';
}

function h264AnnexBNalTypes(data) {
    const nalTypes = [];
    let startOffset = findH264StartCode(data, 0);
    if (startOffset !== 0) {
        return nalTypes;
    }

    while (startOffset >= 0) {
        const startCodeLength = h264StartCodeLengthAt(data, startOffset);
        const nalHeaderOffset = startOffset + startCodeLength;
        if (nalHeaderOffset >= data.length) {
            return nalTypes;
        }
        nalTypes.push(h264NalType(data[nalHeaderOffset]));
        startOffset = findH264StartCode(data, nalHeaderOffset + H264_NAL_HEADER_BYTES);
    }
    return nalTypes;
}

function h264AvccNalTypes(data) {
    const nalTypes = [];
    let offset = 0;

    while (offset + H264_AVCC_LENGTH_BYTES + H264_NAL_HEADER_BYTES <= data.length) {
        const nalLength = readUint32BigEndian(data, offset);
        if (nalLength < H264_NAL_HEADER_BYTES) {
            return nalTypes;
        }
        const nalStart = offset + H264_AVCC_LENGTH_BYTES;
        const nextOffset = nalStart + nalLength;
        if (nextOffset > data.length) {
            return nalTypes;
        }
        nalTypes.push(h264NalType(data[nalStart]));
        offset = nextOffset;
    }
    return offset === data.length ? nalTypes : [];
}

function h264RawNalTypes(data) {
    if (data.length < H264_NAL_HEADER_BYTES) {
        return [];
    }
    return [h264NalType(data[0])];
}

function h264NalSummary(data) {
    const shape = h264FrameShape(data);
    const nalTypes = shape === 'annex-b'
        ? h264AnnexBNalTypes(data)
        : shape === 'avcc'
            ? h264AvccNalTypes(data)
            : shape === 'raw'
                ? h264RawNalTypes(data)
                : [];
    return h264NalSummaryFromNalTypes(shape, nalTypes);
}

function h264NalSummaryFromNalTypes(shape, nalTypes) {
    const vclCount = nalTypes.reduce((count, nalType) => count + (isH264VclNalType(nalType) ? 1 : 0), 0);
    return {
        shape,
        nalCount: nalTypes.length,
        nalTypes,
        firstNalType: nalTypes.length > 0 ? nalTypes[0] : null,
        lastNalType: nalTypes.length > 0 ? nalTypes[nalTypes.length - 1] : null,
        vclCount,
        hasSps: nalTypes.includes(7),
        hasPps: nalTypes.includes(8),
        hasIdr: nalTypes.includes(5),
        hasNonIdr: nalTypes.includes(1)
    };
}

function collectMediaFrameMagicOffsets(data) {
    const offsets = [];
    let count = 0;
    for (let offset = 0; offset <= data.length - FRAME_MAGIC.length; offset += 1) {
        if (hasFrameMagicAt(data, offset)) {
            count += 1;
            if (offsets.length < 8) {
                offsets.push(offset);
            }
        }
    }
    return { count, offsets };
}

function collectAnnexBStartCodeOffsets(data) {
    const offsets = [];
    let count = 0;
    for (let offset = 0; offset <= data.length - 3; offset += 1) {
        if (h264StartCodeLengthAt(data, offset) > 0) {
            count += 1;
            if (offsets.length < 8) {
                offsets.push(offset);
            }
            offset += h264StartCodeLengthAt(data, offset) - 1;
        }
    }
    return { count, offsets };
}

function inspectH264EncryptedFrameForFailure(data) {
    const mediaFrameMagic = collectMediaFrameMagicOffsets(data);
    const annexBStartCodes = collectAnnexBStartCodeOffsets(data);
    const encryptedSegmentCount = mediaFrameMagic.count > 0 ? annexBStartCodes.count || 1 : 0;
    return {
        frameByteLength: data.length,
        h264FrameShape: h264FrameShape(data),
        h264InputSummary: h264NalSummary(data),
        h264EncryptedSegmentCount: encryptedSegmentCount,
        mediaFrameMagicCount: mediaFrameMagic.count,
        mediaFrameMagicOffsets: mediaFrameMagic.offsets,
        annexBStartCodeCount: annexBStartCodes.count,
        annexBStartCodeOffsets: annexBStartCodes.offsets,
        rawFirstNalType: data.length > 0 ? h264NalType(data[0]) : null
    };
}

function isH264EncryptedFrameHeaderMissingError(error) {
    return error?.message === H264_ENCRYPTED_FRAME_HEADER_MISSING_ERROR;
}

function inspectNonDecryptableH264Frame({ error, context, frame }) {
    if (
        context.direction !== 'recv' ||
        context.codec !== 'video/h264' ||
        !isH264EncryptedFrameHeaderMissingError(error) ||
        !frame
    ) {
        return null;
    }

    const payload = toUint8Array(frame.data, 'frame.data');
    const h264Inspection = inspectH264EncryptedFrameForFailure(payload);
    const inputSummary = h264Inspection.h264InputSummary;
    const rawFirstNalType = h264Inspection.rawFirstNalType;
    const rawFirstNalIsVcl = Number.isSafeInteger(rawFirstNalType) && isH264VclNalType(rawFirstNalType);
    if (
        h264Inspection.h264FrameShape !== 'unknown' ||
        h264Inspection.h264EncryptedSegmentCount !== 0 ||
        h264Inspection.mediaFrameMagicCount !== 0 ||
        h264Inspection.annexBStartCodeCount !== 0 ||
        inputSummary?.vclCount !== 0 ||
        rawFirstNalIsVcl
    ) {
        return null;
    }

    return {
        inspectionError: normalizeError(error),
        h264Inspection
    };
}

function updateH264FrameStats(context, diagnostics) {
    if (context.codec !== 'video/h264' || !diagnostics.h264OutputSummary) {
        return null;
    }

    const summary = diagnostics.h264OutputSummary;
    const stats = context.h264FrameStats;
    const markedKeyFrame = diagnostics.frameType === 'key';
    const idrFrame = summary.hasIdr === true;

    stats.frameCount += 1;
    if (markedKeyFrame) {
        stats.markedKeyFrameCount += 1;
    } else {
        stats.markedDeltaFrameCount += 1;
    }
    if (idrFrame) {
        stats.idrFrameCount += 1;
    } else {
        stats.nonIdrFrameCount += 1;
    }
    if (summary.hasSps === true && summary.hasPps === true && idrFrame) {
        stats.spsPpsIdrFrameCount += 1;
    }
    if (markedKeyFrame && !idrFrame) {
        stats.nonIdrMarkedKeyFrameCount += 1;
    }
    if (!markedKeyFrame && idrFrame) {
        stats.idrMarkedDeltaFrameCount += 1;
    }
    if (Number.isSafeInteger(diagnostics.h264EncryptedSegmentCount)) {
        stats.maxEncryptedSegmentCount = Math.max(
            stats.maxEncryptedSegmentCount,
            diagnostics.h264EncryptedSegmentCount
        );
    }

    return stats;
}

function frameType(frame) {
    if (typeof frame.type === 'string' && frame.type) {
        return frame.type;
    }
    return 'delta';
}

async function encryptFrame(frame, context, phaseRecord = null) {
    const plaintext = toUint8Array(frame.data, 'frame.data');
    if (phaseRecord) {
        phaseRecord.frameByteLength = plaintext.length;
        phaseRecord.dataReadAtMs = performance.now();
    }
    const type = normalizedFrameType(frame);
    const entry = currentRingEntryFor(context);
    if (!entry) {
        throw new KeyUnavailableFrameError({ frameType: type, frameByteLength: plaintext.length });
    }
    if (entry.epoch !== context.sendEpoch) {
        if (context.sendEpoch !== null && entry.epoch < context.sendEpoch) {
            throw new Error('[MediaEncryptionTransformWorker] sender room key epoch regressed');
        }
        context.sendEpoch = entry.epoch;
        context.frameCounter = 0n;
    }
    const counter = context.frameCounter;
    context.frameCounter += 1n;
    if (phaseRecord) {
        phaseRecord.epoch = entry.epoch;
        phaseRecord.counter = counter.toString();
    }
    const encryptedFrame = await encryptMediaFrameV2({
        exporterKey: entry.keyBytes,
        context,
        signingPrivateKeyBytes: context.signingPrivateKeyBytes,
        epoch: entry.epoch,
        counter,
        frameType: type,
        plaintext
    });
    if (phaseRecord) {
        phaseRecord.cryptoSettledAtMs = performance.now();
        phaseRecord.completionStartedAtMs = phaseRecord.cryptoSettledAtMs;
    }
    const output = encryptedFrame.ciphertext;
    const parsedNalTypes = encryptedFrame.parsedFrame
        ? h264NalTypesFromParsedFrame(encryptedFrame.parsedFrame)
        : null;
    frame.data = output.buffer;
    if (phaseRecord) phaseRecord.finishedAtMs = performance.now();
    return {
        frame,
        diagnostics: {
            stage: 'encrypt-frame',
            frameType: type,
            inputByteLength: plaintext.length,
            outputByteLength: output.length,
            clearPrefixLength: context.codec === 'video/h264' ? H264_NAL_HEADER_BYTES : 0,
            protectedPayloadLength: plaintext.length,
            ciphertextLength: output.length,
            unescapedCiphertextLength: output.length,
            encryptedEpoch: entry.epoch,
            encryptedCounter: counter.toString(),
            h264FrameShape: parsedNalTypes ? parsedNalTypes.shape : null,
            h264ClearPrefixShape: null,
            h264OutputSummary: parsedNalTypes
                ? h264NalSummaryFromNalTypes(parsedNalTypes.shape, parsedNalTypes.nalTypes)
                : null,
            h264EncryptedSegmentCount: null
        }
    };
}

function normalizeError(error) {
    return {
        name: typeof error?.name === 'string' && error.name ? error.name : 'Error',
        message: typeof error?.message === 'string' && error.message ? error.message : String(error),
        code: typeof error?.code === 'string' && error.code ? error.code : null
    };
}

class StaleEncryptedFrameError extends Error {
    constructor(details) {
        super('[MediaEncryptionTransformWorker] stale encrypted media frame epoch is no longer accepted');
        this.name = 'StaleEncryptedFrameError';
        this.details = Object.freeze({ ...details });
    }
}

class ReplayEncryptedFrameError extends Error {
    constructor(details) {
        super('[MediaEncryptionTransformWorker] encrypted media frame counter was rejected by the replay window');
        this.name = 'ReplayEncryptedFrameError';
        this.details = Object.freeze({ ...details });
    }
}

class FutureEpochEncryptedFrameError extends Error {
    constructor(details) {
        super('[MediaEncryptionTransformWorker] encrypted media frame epoch is ahead of the installed room key ring');
        this.name = 'FutureEpochEncryptedFrameError';
        this.details = Object.freeze({ ...details });
    }
}

class KeyUnavailableFrameError extends Error {
    constructor(details) {
        super('[MediaEncryptionTransformWorker] media frame has no verified room key for its binding');
        this.name = 'KeyUnavailableFrameError';
        this.details = Object.freeze({ ...details });
    }
}

function isStaleEncryptedFrameError(error) {
    return error instanceof StaleEncryptedFrameError || error?.name === 'StaleEncryptedFrameError';
}

function isReplayEncryptedFrameError(error) {
    return error instanceof ReplayEncryptedFrameError || error?.name === 'ReplayEncryptedFrameError';
}

function isFutureEpochEncryptedFrameError(error) {
    return error instanceof FutureEpochEncryptedFrameError;
}

function isKeyUnavailableFrameError(error) {
    return error instanceof KeyUnavailableFrameError;
}

function isUnauthenticatedFrameError(error) {
    return error instanceof UnauthenticatedMediaFrameError || error?.name === 'UnauthenticatedMediaFrameError';
}

function inspectEncryptedFrame(frame, context) {
    const payload = frame?.data ? new Uint8Array(frame.data) : new Uint8Array();
    const type = frame ? normalizedFrameType(frame) : 'delta';
    const { epoch, counter, clearPrefixLength } = inspectEncryptedMediaFrameV2({
        context,
        frameType: type,
        ciphertext: payload
    });
    return {
        frameType: type,
        frameByteLength: payload.length,
        clearPrefixLength,
        encryptedEpoch: epoch,
        encryptedCounter: counter.toString()
    };
}

function postTransformFailure({ stage, error, context, frame }) {
    const frameByteLength = frame?.data?.byteLength || 0;
    if (stage === 'decrypt-frame') {
        context.decryptFailedFrames += 1;
        context.decryptFailedBytes += frameByteLength;
    }
    if (stage === 'enqueue-frame') {
        context.enqueueFailedFrames += 1;
        context.enqueueFailedBytes += frameByteLength;
    }
    let frameDetails = null;
    if (frame && context.direction === 'recv' && stage !== 'enqueue-frame') {
        const payload = frame?.data ? new Uint8Array(frame.data) : new Uint8Array();
        const h264Inspection = context.codec === 'video/h264'
            ? inspectH264EncryptedFrameForFailure(payload)
            : null;
        try {
            frameDetails = { ...inspectEncryptedFrame(frame, context), h264Inspection };
        } catch (inspectionError) {
            frameDetails = { inspectionError: normalizeError(inspectionError), h264Inspection };
        }
    } else if (frame && context.direction === 'recv') {
        frameDetails = {
            frameType: normalizedFrameType(frame),
            frameByteLength
        };
    }

    self.postMessage({
        type: 'media-e2ee-transform-error',
        sequence: ++transformFailureSequence,
        stage,
        error: normalizeError(error),
        attachmentId: context.attachmentId,
        direction: context.direction,
        consumerId: context.consumerId,
        mlsGroupId: context.mlsGroupId,
        mediaStreamId: context.mediaStreamId,
        roomId: context.roomId,
        kind: context.kind,
        producerId: context.producerId,
        codec: context.codec,
        acceptedEpoch: acceptedEpochFor(context),
        hasTransitionKey: hasPreviousRoomKey(context),
        decryptedFrames: context.decryptedFrames,
        decryptedBytes: context.decryptedBytes,
        enqueuedToWebRtcFrames: context.enqueuedToWebRtcFrames,
        enqueuedToWebRtcBytes: context.enqueuedToWebRtcBytes,
        decryptFailedFrames: context.decryptFailedFrames,
        decryptFailedBytes: context.decryptFailedBytes,
        enqueueFailedFrames: context.enqueueFailedFrames,
        enqueueFailedBytes: context.enqueueFailedBytes,
        frame: frameDetails
    });
}

function postStaleFrameDrop({ stage, error, context, frame }) {
    let frameDetails = error?.details && typeof error.details === 'object'
        ? { ...error.details }
        : null;
    if (!frameDetails && frame && context.direction === 'recv') {
        try {
            frameDetails = inspectEncryptedFrame(frame, context);
        } catch (inspectionError) {
            frameDetails = {
                inspectionError: normalizeError(inspectionError)
            };
        }
    }
    self.postMessage({
        type: 'media-e2ee-stale-frame-drop',
        sequence: ++staleFrameDropSequence,
        stage,
        attachmentId: context.attachmentId,
        direction: context.direction,
        mlsGroupId: context.mlsGroupId,
        producerId: context.producerId,
        codec: context.codec,
        acceptedEpoch: acceptedEpochFor(context),
        hasTransitionKey: hasPreviousRoomKey(context),
        frame: frameDetails
    });
}

function receiveLagStateFor(attachmentId) {
    let state = receiveLagStates.get(attachmentId);
    if (!state) {
        state = {
            awaitingKeyframe: false,
            lastKeyFrameRequestAtMs: null,
            episodeDroppedFrameCount: 0,
            unreportedDroppedFrameCount: 0,
            metadataUnavailableReported: false
        };
        receiveLagStates.set(attachmentId, state);
    }
    return state;
}

function requestReceiveKeyFrame(transformer) {
    try {
        const result = transformer.sendKeyFrameRequest();
        if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {
        return;
    }
}

function postReceiveLagFrameDrop({ context, state, frameType, ageMs, keyFrameRequested }) {
    const droppedFrameDelta = state.unreportedDroppedFrameCount;
    state.unreportedDroppedFrameCount = 0;
    self.postMessage({
        type: 'media-e2ee-receive-lag-frame-drop',
        sequence: ++receiveLagFrameDropSequence,
        stage: 'receive-lag',
        attachmentId: context.attachmentId,
        direction: context.direction,
        mlsGroupId: context.mlsGroupId,
        producerId: context.producerId,
        codec: context.codec,
        acceptedEpoch: acceptedEpochFor(context),
        hasTransitionKey: hasPreviousRoomKey(context),
        frameType,
        ageMs,
        budgetMs: MEDIA_RECV_LAG_BUDGET_MS,
        awaitingKeyframe: state.awaitingKeyframe,
        keyFrameRequested,
        droppedFrameDelta,
        episodeDroppedFrameCount: state.episodeDroppedFrameCount,
        frame: null
    });
}

function postReceiveLagUnavailable({ context, receiveTime }) {
    self.postMessage({
        type: 'media-e2ee-receive-lag-unavailable',
        sequence: ++receiveLagUnavailableSequence,
        stage: 'receive-lag',
        attachmentId: context.attachmentId,
        direction: context.direction,
        mlsGroupId: context.mlsGroupId,
        producerId: context.producerId,
        codec: context.codec,
        receiveTime: receiveTime === undefined ? null : receiveTime,
        frame: null
    });
}

function admitReceiveVideoFrame(frame, context, transformer, metadata, admittedAtMs) {
    const state = receiveLagStateFor(context.attachmentId);
    const receiveTime = metadata ? metadata.receiveTime : undefined;
    if (!Number.isFinite(receiveTime)) {
        if (!state.metadataUnavailableReported) {
            state.metadataUnavailableReported = true;
            postReceiveLagUnavailable({ context, receiveTime });
        }
        return true;
    }
    const now = Number.isFinite(admittedAtMs) ? admittedAtMs : performance.now();
    const ageMs = now - receiveTime;
    if (transformTimingEnabled) recordTimingValue(context.timing.receiveAgeMs, ageMs);
    const type = normalizedFrameType(frame);
    if (state.awaitingKeyframe) {
        if (type === 'key') {
            state.awaitingKeyframe = false;
            if (state.unreportedDroppedFrameCount > 0) {
                postReceiveLagFrameDrop({ context, state, frameType: type, ageMs, keyFrameRequested: false });
            }
            state.episodeDroppedFrameCount = 0;
            return true;
        }
    } else if (type === 'key' || ageMs <= MEDIA_RECV_LAG_BUDGET_MS) {
        return true;
    } else {
        state.awaitingKeyframe = true;
        state.episodeDroppedFrameCount = 0;
        state.lastKeyFrameRequestAtMs = null;
    }
    state.episodeDroppedFrameCount += 1;
    state.unreportedDroppedFrameCount += 1;
    let keyFrameRequested = false;
    if (
        state.lastKeyFrameRequestAtMs === null
        || now - state.lastKeyFrameRequestAtMs >= MEDIA_RECV_LAG_KEY_FRAME_REQUEST_INTERVAL_MS
    ) {
        state.lastKeyFrameRequestAtMs = now;
        keyFrameRequested = true;
        requestReceiveKeyFrame(transformer);
    }
    if (keyFrameRequested) {
        postReceiveLagFrameDrop({ context, state, frameType: type, ageMs, keyFrameRequested });
    }
    return false;
}

function postUnauthenticatedFrameDrop({ stage, error, context, frame }) {
    let frameDetails = null;
    if (frame) {
        const payload = frame?.data ? new Uint8Array(frame.data) : new Uint8Array();
        const h264Inspection = context.codec === 'video/h264'
            ? inspectH264EncryptedFrameForFailure(payload)
            : null;
        try {
            frameDetails = { ...inspectEncryptedFrame(frame, context), h264Inspection };
        } catch (inspectionError) {
            frameDetails = { inspectionError: normalizeError(inspectionError), h264Inspection };
        }
    }
    self.postMessage({
        type: 'media-e2ee-unauthenticated-frame-drop',
        sequence: ++unauthenticatedFrameDropSequence,
        stage,
        attachmentId: context.attachmentId,
        direction: context.direction,
        mlsGroupId: context.mlsGroupId,
        producerId: context.producerId,
        codec: context.codec,
        acceptedEpoch: acceptedEpochFor(context),
        hasTransitionKey: hasPreviousRoomKey(context),
        consecutiveUnauthenticatedFrameCount: context.consecutiveAuthenticationFailureCount,
        error: normalizeError(error),
        frame: frameDetails
    });
}

function postReplayFrameDrop({ stage, error, context }) {
    const frameDetails = { ...error.details };
    self.postMessage({
        type: 'media-e2ee-replay-frame-drop',
        sequence: ++replayFrameDropSequence,
        stage,
        attachmentId: context.attachmentId,
        direction: context.direction,
        mlsGroupId: context.mlsGroupId,
        producerId: context.producerId,
        codec: context.codec,
        acceptedEpoch: acceptedEpochFor(context),
        hasTransitionKey: hasPreviousRoomKey(context),
        frame: frameDetails
    });
}

function postEpochTransitionFrameDrop({ stage, error, context, frame }) {
    let frameDetails = error?.details && typeof error.details === 'object'
        ? { ...error.details }
        : null;
    if (!frameDetails && frame && context.direction === 'recv') {
        try {
            frameDetails = inspectEncryptedFrame(frame, context);
        } catch (inspectionError) {
            frameDetails = {
                inspectionError: normalizeError(inspectionError)
            };
        }
    }
    self.postMessage({
        type: 'media-e2ee-epoch-transition-frame-drop',
        sequence: ++epochTransitionFrameDropSequence,
        stage,
        attachmentId: context.attachmentId,
        direction: context.direction,
        mlsGroupId: context.mlsGroupId,
        producerId: context.producerId,
        codec: context.codec,
        acceptedEpoch: acceptedEpochFor(context),
        hasTransitionKey: hasPreviousRoomKey(context),
        frame: frameDetails
    });
}

function postNonDecryptableH264FrameDrop({ stage, error, context, frame, frameDetails = null }) {
    let normalizedFrameDetails = frameDetails;
    if (!normalizedFrameDetails) {
        normalizedFrameDetails = inspectNonDecryptableH264Frame({ error, context, frame });
    }
    self.postMessage({
        type: 'media-e2ee-non-decryptable-h264-frame-drop',
        sequence: ++nonDecryptableH264FrameDropSequence,
        stage,
        attachmentId: context.attachmentId,
        direction: context.direction,
        mlsGroupId: context.mlsGroupId,
        producerId: context.producerId,
        codec: context.codec,
        acceptedEpoch: acceptedEpochFor(context),
        hasTransitionKey: hasPreviousRoomKey(context),
        error: normalizeError(error),
        frame: normalizedFrameDetails
    });
}

function postTransformFrame({ context, diagnostics, phaseRecord = null }) {
    if (phaseRecord) phaseRecord.diagnosticsStartedAtMs = performance.now();
    context.emittedFrameCount += 1;
    const h264FrameStats = updateH264FrameStats(context, diagnostics);
    const h264FrameTypeMismatch = diagnostics.h264OutputSummary
        ? (
            (diagnostics.frameType === 'key' && diagnostics.h264OutputSummary.hasIdr !== true) ||
            (diagnostics.frameType !== 'key' && diagnostics.h264OutputSummary.hasIdr === true)
        )
        : false;
    const isKeyDiagnostic = diagnostics.h264OutputSummary?.hasIdr === true;
    if (
        !isKeyDiagnostic &&
        !h264FrameTypeMismatch &&
        context.emittedFrameCount > 3 &&
        context.emittedFrameCount % 60 !== 0
    ) {
        if (phaseRecord) {
            phaseRecord.diagnosticsEndedAtMs = performance.now();
            retainTransformPhaseRecord(context, phaseRecord);
        }
        return;
    }

    const frameDiagnostics = {
        ...diagnostics,
        h264FrameStats: h264FrameStats ? { ...h264FrameStats } : null
    };
    const timing = transformTimingEnabled ? takeTransformTimingSnapshot(context) : null;
    self.postMessage({
        type: 'media-e2ee-transform-frame',
        sequence: ++transformFrameSequence,
        decryptedFrames: context.decryptedFrames,
        decryptedBytes: context.decryptedBytes,
        enqueuedToWebRtcFrames: context.enqueuedToWebRtcFrames,
        enqueuedToWebRtcBytes: context.enqueuedToWebRtcBytes,
        decryptFailedFrames: context.decryptFailedFrames,
        decryptFailedBytes: context.decryptFailedBytes,
        enqueueFailedFrames: context.enqueueFailedFrames,
        enqueueFailedBytes: context.enqueueFailedBytes,
        attachmentId: context.attachmentId,
        direction: context.direction,
        consumerId: context.consumerId,
        mlsGroupId: context.mlsGroupId,
        mediaStreamId: context.mediaStreamId,
        roomId: context.roomId,
        kind: context.kind,
        producerId: context.producerId,
        codec: context.codec,
        acceptedEpoch: acceptedEpochFor(context),
        hasTransitionKey: hasPreviousRoomKey(context),
        timing,
        frame: frameDiagnostics
    });
    if (phaseRecord) {
        phaseRecord.diagnosticsEndedAtMs = performance.now();
        retainTransformPhaseRecord(context, phaseRecord);
    }
}

function postFinalTransformTiming(context) {
    if (!transformTimingEnabled || !context.timing) return;
    const timing = context.timing;
    if (
        timing.transformMs.length === 0
        && timing.receiveAgeMs.length === 0
        && timing.cryptoAwaitMs.length === 0
        && timing.phaseOutliers.transform === null
        && timing.phaseOutliers.receiveAge === null
    ) return;
    self.postMessage({
        type: 'media-e2ee-transform-timing-final',
        attachmentId: context.attachmentId,
        timing: takeTransformTimingSnapshot(context)
    });
}

function roomKeyRingFor(context) {
    const ring = roomKeyRings.get(context.roomId);
    if (!ring || ring.roomIncarnationId !== context.roomIncarnationId || ring.mlsGroupId !== context.mlsGroupId) {
        return null;
    }
    return ring;
}

function currentRingEntryFor(context) {
    return roomKeyRingFor(context)?.current ?? null;
}

function acceptedEpochFor(context) {
    return currentRingEntryFor(context)?.epoch ?? 0;
}

function hasPreviousRoomKey(context) {
    return Boolean(roomKeyRingFor(context)?.previous);
}

function forgetRingEntry(entry) {
    if (!entry) return;
    forgetDerivedMaterial(entry.keyBytes);
    entry.keyBytes.fill(0);
    entry.replayWindows.clear();
}

function normalizeRingEntry(value, fieldName) {
    if (!value || typeof value !== 'object') {
        throw new Error(`[MediaEncryptionTransformWorker] ${fieldName} is required`);
    }
    const keyBytes = toUint8Array(value.keyBytes, `${fieldName}.keyBytes`);
    if (keyBytes.byteLength !== 32) {
        throw new Error(`[MediaEncryptionTransformWorker] ${fieldName}.keyBytes must be 32 bytes`);
    }
    return { epoch: requireSafeInteger(value.epoch, `${fieldName}.epoch`), keyBytes, replayWindows: new Map() };
}

function reuseRingEntry(ring, incoming) {
    for (const existing of [ring?.current, ring?.previous]) {
        if (existing && existing.epoch === incoming.epoch) {
            incoming.keyBytes.fill(0);
            return existing;
        }
    }
    return incoming;
}

function installRoomKeys(message) {
    requireExactWorkerMessageKeys(
        message,
        ['type', 'roomId', 'roomIncarnationId', 'mlsGroupId', 'current', 'previous'],
        'media-e2ee-room-key'
    );
    const roomId = requireString(message.roomId, 'roomId');
    const roomIncarnationId = requireString(message.roomIncarnationId, 'roomIncarnationId');
    const mlsGroupId = requireString(message.mlsGroupId, 'mlsGroupId');
    const incomingCurrent = normalizeRingEntry(message.current, 'current');
    const incomingPrevious = message.previous === null ? null : normalizeRingEntry(message.previous, 'previous');
    if (incomingPrevious && incomingPrevious.epoch >= incomingCurrent.epoch) {
        throw new Error('[MediaEncryptionTransformWorker] previous room key epoch must precede the current epoch');
    }
    const existing = roomKeyRings.get(roomId) || null;
    const sameGroup = existing
        && existing.roomIncarnationId === roomIncarnationId
        && existing.mlsGroupId === mlsGroupId;
    if (sameGroup && incomingCurrent.epoch < existing.current.epoch) {
        incomingCurrent.keyBytes.fill(0);
        incomingPrevious?.keyBytes.fill(0);
        return;
    }
    const reusable = sameGroup ? existing : null;
    const current = reuseRingEntry(reusable, incomingCurrent);
    const previous = incomingPrevious ? reuseRingEntry(reusable, incomingPrevious) : null;
    if (existing) {
        for (const entry of [existing.current, existing.previous]) {
            if (entry && entry !== current && entry !== previous) forgetRingEntry(entry);
        }
    }
    const shifted = !sameGroup || existing.current !== current;
    roomKeyRings.set(roomId, { roomIncarnationId, mlsGroupId, current, previous });
    if (!shifted) return;
    for (const context of attachmentContexts.values()) {
        if (context.direction !== 'recv' || context.roomId !== roomId) continue;
        context.switched = false;
        if (context.futureEpochReported !== null && context.futureEpochReported <= current.epoch) {
            context.futureEpochReported = null;
            if (context.kind === 'video' && context.transformer) requestReceiveKeyFrame(context.transformer);
        }
    }
}

function leaveRoomKeys(message) {
    requireExactWorkerMessageKeys(message, ['type', 'roomId'], 'media-e2ee-room-left');
    const roomId = requireString(message.roomId, 'roomId');
    const ring = roomKeyRings.get(roomId);
    if (!ring) return;
    roomKeyRings.delete(roomId);
    forgetRingEntry(ring.current);
    forgetRingEntry(ring.previous);
}

function setReceiverVerification(message) {
    requireExactWorkerMessageKeys(
        message,
        ['type', 'attachmentId', 'verified', 'signingPublicKeyBytes'],
        'media-e2ee-receiver-verification'
    );
    const attachmentId = requireString(message.attachmentId, 'attachmentId');
    const context = attachmentContexts.get(attachmentId);
    if (!context) {
        if (!detachedAttachments.has(attachmentId)) pendingReceiverVerifications.set(attachmentId, message);
        return;
    }
    if (context.direction !== 'recv') return;
    if (message.verified === true) {
        const signingPublicKeyBytes = toUint8Array(message.signingPublicKeyBytes, 'signingPublicKeyBytes');
        if (context.signingPublicKeyBytes && context.signingPublicKeyBytes !== signingPublicKeyBytes) {
            forgetDerivedMaterial(context.signingPublicKeyBytes);
        }
        context.signingPublicKeyBytes = signingPublicKeyBytes;
        context.verified = true;
        return;
    }
    if (message.verified !== false || message.signingPublicKeyBytes !== null) {
        throw new Error('[MediaEncryptionTransformWorker] receiver verification message is invalid');
    }
    context.verified = false;
}

function assertReplayAccepted(replayWindow, counter, epoch, context) {
    const inspectedReplay = inspectReplayWindow(replayWindow, counter);
    if (!inspectedReplay.accepted) {
        throw new ReplayEncryptedFrameError({
            encryptedEpoch: epoch,
            acceptedEpoch: acceptedEpochFor(context),
            counter: counter.toString(),
            replayReason: inspectedReplay.reason
        });
    }
    return inspectedReplay;
}

function reportFutureEpoch(context, epoch) {
    if (context.futureEpochReported !== null && epoch <= context.futureEpochReported) return;
    context.futureEpochReported = epoch;
    self.postMessage({
        type: 'media-e2ee-future-epoch',
        attachmentId: context.attachmentId,
        roomId: context.roomId,
        mlsGroupId: context.mlsGroupId,
        epoch
    });
}

function receiveRingEntryFor(context, epoch, details) {
    const ring = roomKeyRingFor(context);
    if (!ring || !context.verified || !context.signingPublicKeyBytes) {
        throw new KeyUnavailableFrameError({ ...details, encryptedEpoch: epoch });
    }
    if (epoch === ring.current.epoch) return ring.current;
    if (ring.previous && epoch === ring.previous.epoch && !context.switched) return ring.previous;
    if (epoch > ring.current.epoch) {
        reportFutureEpoch(context, epoch);
        throw new FutureEpochEncryptedFrameError({
            ...details,
            encryptedEpoch: epoch,
            acceptedEpoch: ring.current.epoch,
            hasTransitionKey: Boolean(ring.previous)
        });
    }
    throw new StaleEncryptedFrameError({
        ...details,
        encryptedEpoch: epoch,
        acceptedEpoch: ring.current.epoch,
        hasTransitionKey: Boolean(ring.previous)
    });
}

function stageReceiveFrame(frame, context, phaseRecord = null) {
    const encrypted = toUint8Array(frame.data, 'frame.data');
    if (phaseRecord) {
        phaseRecord.frameByteLength = encrypted.length;
        phaseRecord.dataReadAtMs = performance.now();
    }
    const type = normalizedFrameType(frame);
    const parsed = parseEncryptedMediaFrameV2({
        context,
        frameType: type,
        ciphertext: encrypted
    });
    if (phaseRecord) {
        phaseRecord.parsedAtMs = performance.now();
        phaseRecord.epoch = parsed.epoch;
        phaseRecord.counter = parsed.counter.toString();
    }
    const { epoch, counter, clearPrefixLength } = parsed;
    const entry = receiveRingEntryFor(context, epoch, {
        frameType: type,
        frameByteLength: encrypted.length,
        clearPrefixLength
    });
    let replayWindow = entry.replayWindows.get(context.mediaStreamId);
    if (!replayWindow) {
        replayWindow = { maxCounter: null, bitmap: 0n };
        entry.replayWindows.set(context.mediaStreamId, replayWindow);
    }
    assertReplayAccepted(replayWindow, counter, epoch, context);
    const cryptoStartedAtMs = transformTimingEnabled ? performance.now() : null;
    const decrypting = decryptMediaFrameV2({
        exporterKey: entry.keyBytes,
        context,
        signingPublicKeyBytes: context.signingPublicKeyBytes,
        frameType: type,
        ciphertext: encrypted,
        parsed
    });
    return {
        frame,
        encrypted,
        type,
        parsed,
        epoch,
        counter,
        clearPrefixLength,
        entry,
        replayWindow,
        decrypting,
        cryptoStartedAtMs,
        transformStartedAtMs: null
    };
}

function finishReceiveFrame(staged, decrypted, context) {
    const inspectedReplay = assertReplayAccepted(staged.replayWindow, staged.counter, staged.epoch, context);
    commitReplayWindow(staged.replayWindow, inspectedReplay);
    if (staged.entry === currentRingEntryFor(context)) {
        context.switched = true;
    }
    const output = decrypted.plaintext;
    staged.frame.data = output.buffer;
    const parsedNalTypes = context.codec === 'video/h264' ? h264NalTypesFromParsedFrame(staged.parsed) : null;
    return {
        frame: staged.frame,
        transformStartedAtMs: staged.transformStartedAtMs,
        diagnostics: {
            stage: 'decrypt-frame',
            frameType: staged.type,
            inputByteLength: staged.encrypted.length,
            outputByteLength: output.length,
            clearPrefixLength: staged.clearPrefixLength,
            protectedPayloadLength: output.length,
            ciphertextLength: staged.encrypted.length,
            unescapedCiphertextLength: staged.encrypted.length,
            encryptedEpoch: staged.epoch,
            encryptedCounter: staged.counter.toString(),
            h264FrameShape: parsedNalTypes ? parsedNalTypes.shape : null,
            h264ClearPrefixShape: null,
            h264OutputSummary: parsedNalTypes
                ? h264NalSummaryFromNalTypes(parsedNalTypes.shape, parsedNalTypes.nalTypes)
                : null,
            h264EncryptedSegmentCount: null
        }
    };
}

function normalizeContext(options, transformer) {
    const direction = requireString(options.direction, 'direction');
    if (direction !== 'send' && direction !== 'recv') {
        throw new Error('[MediaEncryptionTransformWorker] direction is not supported');
    }
    const context = {
        attachmentId: requireString(options.attachmentId, 'attachmentId'),
        direction,
        consumerId: direction === 'recv' ? requireString(options.consumerId, 'consumerId') : null,
        serverProfileId: requireString(options.serverProfileId, 'serverProfileId'),
        roomId: requireString(options.roomId, 'roomId'),
        roomIncarnationId: requireString(options.roomIncarnationId, 'roomIncarnationId'),
        mlsGroupId: requireString(options.mlsGroupId, 'mlsGroupId'),
        producerId: requireString(options.producerId, 'producerId'),
        senderDeviceId: requireString(options.senderDeviceId, 'senderDeviceId'),
        mediaStreamId: requireString(options.mediaStreamId, 'mediaStreamId'),
        kind: requireString(options.kind, 'kind'),
        codec: normalizeCodec(options.codec),
        mediaSurfaceType: requireString(options.mediaSurfaceType, 'mediaSurfaceType'),
        mediaSurfaceId: requireString(options.mediaSurfaceId, 'mediaSurfaceId'),
        signingPrivateKeyBytes: direction === 'send'
            ? toUint8Array(options.signingPrivateKeyBytes, 'signingPrivateKeyBytes')
            : null,
        signingPublicKeyBytes: null,
        verified: false,
        switched: false,
        futureEpochReported: null,
        transformer: direction === 'recv' ? transformer : null,
        sendEpoch: null,
        frameCounter: 0n,
        keyUnavailableFrames: 0
    };
    context.emittedFrameCount = 0;
    context.decryptedFrames = 0;
    context.decryptedBytes = 0;
    context.enqueuedToWebRtcFrames = 0;
    context.enqueuedToWebRtcBytes = 0;
    context.decryptFailedFrames = 0;
    context.decryptFailedBytes = 0;
    context.enqueueFailedFrames = 0;
    context.enqueueFailedBytes = 0;
    context.pipeClosed = false;
    context.consecutiveAuthenticationFailureCount = 0;
    context.authenticationTerminal = null;
    context.h264FrameStats = createH264FrameStats();
    context.timingBatchSequence = 0;
    context.timingCumulativeSampleCount = 0;
    context.timingTimeOriginEpochMs = performance.timeOrigin;
    context.timing = transformTimingEnabled ? createTransformTimingAccumulator() : null;
    return context;
}

function retainTerminalAttachmentAuthority(context) {
    const authority = Object.freeze({
        attachmentId: context.attachmentId,
        mlsGroupId: context.mlsGroupId,
        producerId: context.producerId,
        direction: context.direction,
        decryptedFrames: context.decryptedFrames,
        decryptedBytes: context.decryptedBytes,
        enqueuedToWebRtcFrames: context.enqueuedToWebRtcFrames,
        enqueuedToWebRtcBytes: context.enqueuedToWebRtcBytes,
        decryptFailedFrames: context.decryptFailedFrames,
        decryptFailedBytes: context.decryptFailedBytes,
        enqueueFailedFrames: context.enqueueFailedFrames,
        enqueueFailedBytes: context.enqueueFailedBytes
    });
    terminalAttachmentAuthorities.set(authority.attachmentId, authority);
    while (terminalAttachmentAuthorities.size > TERMINAL_ATTACHMENT_AUTHORITY_LIMIT) {
        terminalAttachmentAuthorities.delete(terminalAttachmentAuthorities.keys().next().value);
    }
    return authority;
}

function postDetachStage(attachmentId, context, stage) {
    self.postMessage({
        type: 'media-e2ee-transform-detach-stage',
        attachmentId,
        mlsGroupId: context?.mlsGroupId ?? null,
        producerId: context?.producerId ?? null,
        direction: context?.direction ?? null,
        stage,
        epochMs: Date.now()
    });
}

function postDetachAcknowledgement(message, context) {
    const attachmentId = requireString(message.attachmentId, 'attachmentId');
    postDetachStage(attachmentId, context, 'worker-drain-completed');
    attachmentContexts.delete(attachmentId);
    pendingAttachmentDetaches.delete(attachmentId);
    terminalAttachmentAuthorities.delete(attachmentId);
    stopTransformWorkerHeartbeatIfIdle();
    self.postMessage({
        type: 'media-e2ee-transform-detached-ack',
        sequence: ++transformDetachAckSequence,
        attachmentId,
        reason: requireString(message.reason, 'transform detach reason'),
        contextPresent: context !== null,
        mlsGroupId: context?.mlsGroupId ?? null,
        producerId: context?.producerId ?? null,
        direction: context?.direction ?? null,
        drained: true,
        acknowledgedAtEpochMs: Date.now(),
        finalCounters: {
            decryptedFrames: context?.decryptedFrames ?? 0,
            decryptedBytes: context?.decryptedBytes ?? 0,
            enqueuedToWebRtcFrames: context?.enqueuedToWebRtcFrames ?? 0,
            enqueuedToWebRtcBytes: context?.enqueuedToWebRtcBytes ?? 0,
            decryptFailedFrames: context?.decryptFailedFrames ?? 0,
            decryptFailedBytes: context?.decryptFailedBytes ?? 0,
            enqueueFailedFrames: context?.enqueueFailedFrames ?? 0,
            enqueueFailedBytes: context?.enqueueFailedBytes ?? 0
        },
    });
}

function completePendingDetachIfQuiescent(attachmentId) {
    const pending = pendingAttachmentDetaches.get(attachmentId);
    if (
        pending &&
        (attachmentInFlightCounts.get(attachmentId) || 0) === 0
    ) {
        postDetachAcknowledgement(pending.message, pending.context);
    }
}

function finishAttachmentWork(attachmentId) {
    const next = Math.max(0, (attachmentInFlightCounts.get(attachmentId) || 1) - 1);
    if (next === 0) {
        attachmentInFlightCounts.delete(attachmentId);
        completePendingDetachIfQuiescent(attachmentId);
        return;
    }
    attachmentInFlightCounts.set(attachmentId, next);
}

function detachAttachment(message) {
    const attachmentId = requireString(message.attachmentId, 'attachmentId');
    requireString(message.reason, 'transform detach reason');
    let context = attachmentContexts.get(attachmentId) || null;
    if (context === null) {
        context = terminalAttachmentAuthorities.get(attachmentId) || null;
    }
    postDetachStage(attachmentId, context, 'worker-received');
    postDetachStage(attachmentId, context, 'worker-drain-started');
    if (context) {
        forgetDerivedMaterial(context.signingPublicKeyBytes);
        forgetDerivedMaterial(context.signingPrivateKeyBytes);
    }
    detachedAttachments.set(attachmentId, Date.now());
    while (detachedAttachments.size > 64) {
        detachedAttachments.delete(detachedAttachments.keys().next().value);
    }
    receiveLagStates.delete(attachmentId);
    pendingReceiverVerifications.delete(attachmentId);
    const pending = { message, context };
    pendingAttachmentDetaches.set(attachmentId, pending);
    completePendingDetachIfQuiescent(attachmentId);
}





self.onmessage = (event) => {
    const message = event.data;
    if (!message || typeof message !== 'object') {
        return;
    }
    if (message.type === 'media-e2ee-room-key') {
        installRoomKeys(message);
        return;
    }
    if (message.type === 'media-e2ee-room-left') {
        leaveRoomKeys(message);
        return;
    }
    if (message.type === 'media-e2ee-receiver-verification') {
        setReceiverVerification(message);
        return;
    }
    if (message.type === 'media-e2ee-transform-timing') {
        setTransformTimingEnabled(message);
        return;
    }
    if (message.type === 'media-e2ee-transform-detached') {
        detachAttachment(message);
    }
};

function handleTransformError(error, context, frame) {
    if (context.direction === 'recv' && isReplayEncryptedFrameError(error)) {
        postReplayFrameDrop({
            stage: 'decrypt-frame',
            error,
            context
        });
        return;
    }
    if (context.direction === 'recv' && isStaleEncryptedFrameError(error)) {
        postStaleFrameDrop({
            stage: 'decrypt-frame',
            error,
            context,
            frame
        });
        return;
    }
    if (context.direction === 'recv' && isFutureEpochEncryptedFrameError(error)) {
        postEpochTransitionFrameDrop({
            stage: 'decrypt-frame',
            error,
            context,
            frame
        });
        return;
    }
    if (isKeyUnavailableFrameError(error)) {
        context.keyUnavailableFrames += 1;
        if (context.direction === 'recv') {
            context.decryptFailedFrames += 1;
            context.decryptFailedBytes += frame?.data?.byteLength || 0;
        }
        return;
    }
    const nonDecryptableH264Frame = inspectNonDecryptableH264Frame({
        error,
        context,
        frame
    });
    if (nonDecryptableH264Frame) {
        postNonDecryptableH264FrameDrop({
            stage: 'decrypt-frame-h264-non-media-drop',
            error,
            context,
            frame,
            frameDetails: nonDecryptableH264Frame
        });
        return;
    }
    if (context.direction === 'recv' && (isUnauthenticatedFrameError(error) || error instanceof PayloadAuthenticationMediaFrameError)) {
        if (context.authenticationTerminal) return;
        context.consecutiveAuthenticationFailureCount += 1;
        context.decryptFailedFrames += 1;
        context.decryptFailedBytes += frame?.data?.byteLength || 0;
        const cause = isUnauthenticatedFrameError(error) ? 'signature-invalid' : 'payload-authentication-failed';
        if (context.consecutiveAuthenticationFailureCount < AUTHENTICATION_FAILURE_CONSECUTIVE_LIMIT) {
            postUnauthenticatedFrameDrop({ stage: 'decrypt-frame-unauthenticated', error, context, frame });
            return;
        }
        context.authenticationTerminal = Object.freeze({
            type: 'media-e2ee-authentication-terminal',
            attachmentId: context.attachmentId,
            consumerId: context.consumerId,
            producerId: context.producerId,
            roomId: context.roomId,
            roomIncarnationId: context.roomIncarnationId,
            mlsGroupId: context.mlsGroupId,
            mediaStreamId: context.mediaStreamId,
            kind: context.kind,
            codec: context.codec,
            direction: context.direction,
            consecutiveAuthenticationFailureCount: context.consecutiveAuthenticationFailureCount,
            cause
        });
        receiveLagStates.delete(context.attachmentId);
        context.stopAuthenticationAdmission();
        self.postMessage(context.authenticationTerminal);
        return;
    }
    postTransformFailure({
        stage: context.direction === 'send' ? 'encrypt-frame' : 'decrypt-frame',
        error,
        context,
        frame
    });
    if (context.direction === 'send') {
        throw error;
    }
}

function deliverTransformResult(result, context, controller) {
    const attachmentId = context.attachmentId;
    if (context.authenticationTerminal || detachedAttachments.has(attachmentId)) {
        if (context.direction === 'recv') new Uint8Array(result.frame.data).fill(0);
        if (result.phaseRecord) {
            result.phaseRecord.diagnosticsStartedAtMs = performance.now();
            result.phaseRecord.diagnosticsEndedAtMs = performance.now();
            retainTransformPhaseRecord(context, result.phaseRecord);
        }
        return;
    }
    postTransformFrame({
        context,
        diagnostics: result.diagnostics,
        phaseRecord: result.phaseRecord
    });
}



self.onrtctransform = (event) => {
    const transformer = event.transformer;
    const reader = transformer.readable.getReader();
    const writer = transformer.writable.getWriter();
    const context = normalizeContext(transformer.options, transformer);
    attachmentContexts.set(context.attachmentId, context);
    const pendingVerification = pendingReceiverVerifications.get(context.attachmentId);
    if (pendingVerification) {
        pendingReceiverVerifications.delete(context.attachmentId);
        setReceiverVerification(pendingVerification);
    }
    if (transformTimingEnabled) startTransformWorkerHeartbeat();
    let authenticationShutdown = Promise.resolve();
    let authenticationShutdownFailure = null;
    context.stopAuthenticationAdmission = () => {
        authenticationShutdown = reader.cancel(context.authenticationTerminal).catch(error => {
            authenticationShutdownFailure = error;
        });
    };
    let sinkFailure = null;
    let sinkShutdown = Promise.resolve();
    let lastWrite = null;
    const failSink = (reason) => {
        if (sinkFailure) {
            return;
        }
        sinkFailure = reason;
        sinkShutdown = Promise.allSettled([
            writer.abort(reason),
            reader.cancel(reason)
        ]);
    };
    const sink = {
        enqueue(chunk, phaseRecord = null) {
            if (sinkFailure) {
                throw sinkFailure;
            }
            if (phaseRecord) phaseRecord.writeOutcome = 'pending';
            try {
                lastWrite = writer.write(chunk);
            } catch (error) {
                if (phaseRecord) {
                    phaseRecord.writeOutcome = 'rejected';
                    phaseRecord.writeSettledAtMs = performance.now();
                }
                throw error;
            }
            lastWrite.then(
                () => {
                    if (!phaseRecord) return;
                    phaseRecord.writeOutcome = 'fulfilled';
                    phaseRecord.writeSettledAtMs = performance.now();
                    retainTransformPhaseRecord(context, phaseRecord);
                },
                (error) => {
                    if (phaseRecord) {
                        phaseRecord.writeOutcome = 'rejected';
                        phaseRecord.writeSettledAtMs = performance.now();
                        retainTransformPhaseRecord(context, phaseRecord);
                    }
                    failSink(error);
                }
            );
        },
        error(reason) {
            failSink(reason);
        }
    };
    const receivePipeline = context.direction === 'recv'
        ? { queue: [], drain: Promise.resolve(), slotWaiters: [], failure: null }
        : null;
    const completeReceiveEntry = async (entry) => {
        const attachmentId = context.attachmentId;
        try {
            const settled = await entry.settled;
            if (entry.phaseRecord) entry.phaseRecord.completionStartedAtMs = performance.now();
            if (
                transformTimingEnabled
                && Number.isFinite(entry.cryptoStartedAtMs)
                && Number.isFinite(settled.settledAtMs)
            ) {
                recordTimingValue(context.timing.cryptoAwaitMs, settled.settledAtMs - entry.cryptoStartedAtMs);
            }
            if (context.authenticationTerminal || detachedAttachments.has(attachmentId)) {
                settled.value?.plaintext.fill(0);
                if (settled.error && !isUnauthenticatedFrameError(settled.error) && !(settled.error instanceof PayloadAuthenticationMediaFrameError)) {
                    handleTransformError(settled.error, context, entry.staged.frame);
                }
                return;
            }
            let result;
            try {
                if (settled.error) {
                    throw settled.error;
                }
                result = finishReceiveFrame(entry.staged, settled.value, context);
                if (entry.phaseRecord) {
                    entry.phaseRecord.finishedAtMs = performance.now();
                    result.phaseRecord = entry.phaseRecord;
                }
                context.decryptedFrames += 1;
                context.decryptedBytes += result.diagnostics.outputByteLength;
                context.consecutiveAuthenticationFailureCount = 0;
            } catch (error) {
                if (entry.phaseRecord) entry.phaseRecord.diagnosticsStartedAtMs = performance.now();
                handleTransformError(error, context, entry.staged.frame);
                if (entry.phaseRecord) {
                    entry.phaseRecord.diagnosticsEndedAtMs = performance.now();
                    retainTransformPhaseRecord(context, entry.phaseRecord);
                }
                return;
            }
            deliverTransformResult(result, context, entry.controller);
        } catch (error) {
            receivePipeline.failure = error;
            if (typeof entry.controller.error === 'function') {
                entry.controller.error(error);
            }
        } finally {
            receivePipeline.queue.shift();
            finishAttachmentWork(attachmentId);
            const waiter = receivePipeline.slotWaiters.shift();
            if (waiter) {
                waiter();
            }
        }
    };
    const transformChunk = async (frame, controller) => {
        const writeAtStart = lastWrite;
        const transformStartedAtMs = transformTimingEnabled ? performance.now() : null;
        if (context.authenticationTerminal || detachedAttachments.has(context.attachmentId)) {
            return;
        }
        const metadata = context.direction === 'recv'
            && (context.kind === 'video' || transformTimingEnabled)
            && typeof frame.getMetadata === 'function'
            ? frame.getMetadata()
            : null;
        const phaseRecord = transformTimingEnabled
            ? createTransformPhaseRecord(frame, context, transformStartedAtMs, metadata)
            : null;
        if (transformTimingEnabled && context.direction === 'recv' && context.kind === 'audio') {
            const receiveTime = metadata ? metadata.receiveTime : undefined;
            if (Number.isFinite(receiveTime)) {
                recordTimingValue(context.timing.receiveAgeMs, transformStartedAtMs - receiveTime);
            }
        }
        if (
            context.direction === 'recv'
            && context.kind === 'video'
            && !admitReceiveVideoFrame(frame, context, transformer, metadata, transformStartedAtMs)
        ) {
            return;
        }
        const attachmentId = context.attachmentId;
        attachmentInFlightCounts.set(
            attachmentId,
            (attachmentInFlightCounts.get(attachmentId) || 0) + 1
        );
        if (context.direction === 'send') {
            try {
                let result;
                try {
                    result = await encryptFrame(frame, context, phaseRecord);
                    result.transformStartedAtMs = transformStartedAtMs;
                    result.phaseRecord = phaseRecord;
                } catch (error) {
                    handleTransformError(error, context, frame);
                    return;
                }
                deliverTransformResult(result, context, controller);
                if (lastWrite !== writeAtStart) {
                    await lastWrite;
                }
            } finally {
                finishAttachmentWork(attachmentId);
            }
            return;
        }
        if (receivePipeline.failure) {
            finishAttachmentWork(attachmentId);
            throw receivePipeline.failure;
        }
        let staged;
        try {
            staged = stageReceiveFrame(frame, context, phaseRecord);
        } catch (error) {
            try {
                handleTransformError(error, context, frame);
            } finally {
                finishAttachmentWork(attachmentId);
            }
            return;
        }
        const entry = {
            staged,
            controller,
            phaseRecord,
            cryptoStartedAtMs: staged.cryptoStartedAtMs,
            settled: staged.decrypting.then(
                (value) => {
                    const settledAtMs = transformTimingEnabled ? performance.now() : null;
                    if (phaseRecord) phaseRecord.cryptoSettledAtMs = settledAtMs;
                    return { value, error: null, settledAtMs };
                },
                (error) => {
                    const settledAtMs = transformTimingEnabled ? performance.now() : null;
                    if (phaseRecord) phaseRecord.cryptoSettledAtMs = settledAtMs;
                    return { value: null, error, settledAtMs };
                }
            )
        };
        staged.transformStartedAtMs = transformStartedAtMs;
        receivePipeline.queue.push(entry);
        if (transformTimingEnabled) {
            phaseRecord.queueDepth = receivePipeline.queue.length;
            context.timing.inFlightMax = Math.max(context.timing.inFlightMax, receivePipeline.queue.length);
        }
        receivePipeline.drain = receivePipeline.drain.then(() => completeReceiveEntry(entry));
        if (receivePipeline.queue.length >= MEDIA_RECV_PIPELINE_DEPTH) {
            await new Promise((resolve) => receivePipeline.slotWaiters.push(resolve));
        }
        if (lastWrite !== writeAtStart) {
            await lastWrite;
        }
    };
    const flushTransform = async () => {
        if (receivePipeline) {
            await receivePipeline.drain;
            if (receivePipeline.failure) {
                throw receivePipeline.failure;
            }
        }
        await authenticationShutdown;
        if (authenticationShutdownFailure) throw authenticationShutdownFailure;
        if (lastWrite) {
            await lastWrite;
        }
        if (sinkFailure) {
            throw sinkFailure;
        }
    };
    const runTransform = async () => {
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) {
                    break;
                }
                await transformChunk(value, sink);
            }
            await flushTransform();
            await writer.close();
        } catch (error) {
            sink.error(error);
            await sinkShutdown;
            throw error;
        } finally {
            reader.releaseLock();
            writer.releaseLock();
        }
    };
    runTransform()
        .catch((error) => {
            postTransformFailure({
                stage: 'pipeline',
                error,
                context,
                frame: null
            });
        })
        .finally(() => {
            postFinalTransformTiming(context);
            context.pipeClosed = true;
            receiveLagStates.delete(context.attachmentId);
            if (!detachedAttachments.has(context.attachmentId) || pendingAttachmentDetaches.has(context.attachmentId)) {
                retainTerminalAttachmentAuthority(context);
            }
            completePendingDetachIfQuiescent(context.attachmentId);
            if (attachmentContexts.get(context.attachmentId) === context) {
                attachmentContexts.delete(context.attachmentId);
            }
            stopTransformWorkerHeartbeatIfIdle();
        });
};

self.postMessage({ type: 'media-e2ee-transform-worker-ready' });

export {
    attachmentInFlightCounts,
    createTransformTimingAccumulator,
    h264FrameShape,
    h264NalSummary,
    h264NalSummaryFromNalTypes,
    recordTimingValue,
    takeTransformTimingSnapshot
};

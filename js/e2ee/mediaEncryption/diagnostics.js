import {
    requireExactObjectKeys,
    requireSafeInteger,
    requireString
} from './wireValidation.js';

export function normalizeErrorForDiagnostics(error, depth = 0) {
    if (error && typeof error === 'object') {
        return {
            name: typeof error.name === 'string' && error.name ? error.name : 'Error',
            message: typeof error.message === 'string' && error.message ? error.message : String(error),
            code: typeof error.code === 'string' && error.code ? error.code : null,
            ...(error.cause && depth < 4
                ? { cause: normalizeErrorForDiagnostics(error.cause, depth + 1) }
                : {}),
            ...(Array.isArray(error.errors) && depth < 4
                ? { errors: error.errors.slice(0, 8).map((entry) => normalizeErrorForDiagnostics(entry, depth + 1)) }
                : {})
        };
    }
    return {
        name: 'Error',
        message: String(error),
        code: null
    };
}

function optionalString(value, fieldName) {
    if (value === null || typeof value === 'undefined') {
        return null;
    }
    return requireString(value, fieldName);
}

export function optionalSafeInteger(value, fieldName) {
    if (value === null || typeof value === 'undefined') {
        return null;
    }
    return requireSafeInteger(value, fieldName);
}

function normalizeSafeIntegerArray(value, fieldName) {
    if (!Array.isArray(value)) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} must be an array`);
    }
    return Object.freeze(value.map((entry, index) => requireSafeInteger(entry, `${fieldName}[${index}]`)));
}

function normalizeH264NalSummary(value, fieldName) {
    if (value === null || typeof value === 'undefined') {
        return null;
    }
    requireExactObjectKeys(value, [
        'shape',
        'nalCount',
        'nalTypes',
        'firstNalType',
        'lastNalType',
        'vclCount',
        'hasSps',
        'hasPps',
        'hasIdr',
        'hasNonIdr'
    ], fieldName);
    return Object.freeze({
        shape: requireString(value.shape, `${fieldName}.shape`),
        nalCount: requireSafeInteger(value.nalCount, `${fieldName}.nalCount`),
        nalTypes: normalizeSafeIntegerArray(value.nalTypes, `${fieldName}.nalTypes`),
        firstNalType: optionalSafeInteger(value.firstNalType, `${fieldName}.firstNalType`),
        lastNalType: optionalSafeInteger(value.lastNalType, `${fieldName}.lastNalType`),
        vclCount: requireSafeInteger(value.vclCount, `${fieldName}.vclCount`),
        hasSps: value.hasSps === true,
        hasPps: value.hasPps === true,
        hasIdr: value.hasIdr === true,
        hasNonIdr: value.hasNonIdr === true
    });
}

function normalizeH264FrameStats(value, fieldName) {
    if (value === null || typeof value === 'undefined') {
        return null;
    }
    requireExactObjectKeys(value, [
        'frameCount',
        'idrFrameCount',
        'idrMarkedDeltaFrameCount',
        'markedDeltaFrameCount',
        'markedKeyFrameCount',
        'maxEncryptedSegmentCount',
        'nonIdrFrameCount',
        'nonIdrMarkedKeyFrameCount',
        'spsPpsIdrFrameCount'
    ], fieldName);
    return Object.freeze({
        frameCount: requireSafeInteger(value.frameCount, `${fieldName}.frameCount`),
        markedKeyFrameCount: requireSafeInteger(value.markedKeyFrameCount, `${fieldName}.markedKeyFrameCount`),
        markedDeltaFrameCount: requireSafeInteger(value.markedDeltaFrameCount, `${fieldName}.markedDeltaFrameCount`),
        idrFrameCount: requireSafeInteger(value.idrFrameCount, `${fieldName}.idrFrameCount`),
        nonIdrFrameCount: requireSafeInteger(value.nonIdrFrameCount, `${fieldName}.nonIdrFrameCount`),
        spsPpsIdrFrameCount: requireSafeInteger(value.spsPpsIdrFrameCount, `${fieldName}.spsPpsIdrFrameCount`),
        nonIdrMarkedKeyFrameCount: requireSafeInteger(
            value.nonIdrMarkedKeyFrameCount,
            `${fieldName}.nonIdrMarkedKeyFrameCount`
        ),
        idrMarkedDeltaFrameCount: requireSafeInteger(
            value.idrMarkedDeltaFrameCount,
            `${fieldName}.idrMarkedDeltaFrameCount`
        ),
        maxEncryptedSegmentCount: requireSafeInteger(
            value.maxEncryptedSegmentCount,
            `${fieldName}.maxEncryptedSegmentCount`
        )
    });
}

function requireFiniteTiming(value, fieldName) {
    if (!Number.isFinite(value) || value < 0) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} must be a non-negative finite number`);
    }
    return value;
}

function normalizeTimingDistribution(value, fieldName) {
    requireExactObjectKeys(value, ['p50Ms', 'p95Ms', 'maxMs'], fieldName);
    const normalizeValue = (entry, suffix) => entry === null
        ? null
        : requireFiniteTiming(entry, `${fieldName}.${suffix}`);
    const distribution = Object.freeze({
        p50Ms: normalizeValue(value.p50Ms, 'p50Ms'),
        p95Ms: normalizeValue(value.p95Ms, 'p95Ms'),
        maxMs: normalizeValue(value.maxMs, 'maxMs')
    });
    const populated = Object.values(distribution).filter((entry) => entry !== null);
    if (populated.length !== 0 && populated.length !== 3) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} must be entirely populated or null`);
    }
    if (
        populated.length === 3
        && (distribution.p50Ms > distribution.p95Ms || distribution.p95Ms > distribution.maxMs)
    ) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} percentiles are not ordered`);
    }
    return distribution;
}

const TRANSFORM_PHASE_POINT_FIELDS = Object.freeze([
    'admittedAtMs',
    'receiveTimeMs',
    'dataReadAtMs',
    'parsedAtMs',
    'cryptoSettledAtMs',
    'completionStartedAtMs',
    'finishedAtMs',
    'enqueueStartedAtMs',
    'enqueueReturnedAtMs',
    'diagnosticsStartedAtMs',
    'diagnosticsEndedAtMs',
    'writeSettledAtMs'
]);

function optionalFiniteTiming(value, fieldName) {
    return value === null ? null : requireFiniteTiming(value, fieldName);
}

function normalizeTransformPhaseOutlier(value, direction, fieldName) {
    if (value === null) return null;
    requireExactObjectKeys(value, [
        'attachmentId',
        'direction',
        'epoch',
        'counter',
        'kind',
        'frameType',
        'frameByteLength',
        'rtpTimestamp',
        'ssrc',
        'queueDepth',
        ...TRANSFORM_PHASE_POINT_FIELDS,
        'writeOutcome'
    ], fieldName);
    const normalizedDirection = requireString(value.direction, `${fieldName}.direction`);
    if (normalizedDirection !== direction) {
        throw new Error(`[MediaEncryptionManager] ${fieldName}.direction does not match transform direction`);
    }
    const writeOutcome = requireString(value.writeOutcome, `${fieldName}.writeOutcome`);
    if (!['fulfilled', 'rejected', 'withheld', 'not-written'].includes(writeOutcome)) {
        throw new Error(`[MediaEncryptionManager] ${fieldName}.writeOutcome is not supported`);
    }
    const points = Object.fromEntries(TRANSFORM_PHASE_POINT_FIELDS.map((point) => [
        point,
        optionalFiniteTiming(value[point], `${fieldName}.${point}`)
    ]));
    if (points.admittedAtMs === null || points.dataReadAtMs === null || points.diagnosticsEndedAtMs === null) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} is missing required phase points`);
    }
    if (points.dataReadAtMs < points.admittedAtMs) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} data read precedes admission`);
    }
    if (points.parsedAtMs !== null && points.parsedAtMs < points.dataReadAtMs) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} parse precedes data read`);
    }
    if (
        points.cryptoSettledAtMs !== null
        && points.finishedAtMs !== null
        && points.finishedAtMs < points.cryptoSettledAtMs
    ) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} completion finishes before crypto settlement`);
    }
    if (
        points.completionStartedAtMs !== null
        && points.finishedAtMs !== null
        && points.finishedAtMs < points.completionStartedAtMs
    ) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} completion interval is invalid`);
    }
    if (
        direction === 'recv'
        && writeOutcome === 'fulfilled'
        && (
            points.cryptoSettledAtMs === null
            || points.completionStartedAtMs === null
            || points.finishedAtMs === null
            || points.cryptoSettledAtMs > points.completionStartedAtMs
            || points.completionStartedAtMs > points.finishedAtMs
        )
    ) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} fulfilled receive completion order is invalid`);
    }
    if (
        points.enqueueStartedAtMs !== null
        && points.enqueueReturnedAtMs !== null
        && points.enqueueReturnedAtMs < points.enqueueStartedAtMs
    ) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} enqueue interval is invalid`);
    }
    if (
        points.diagnosticsStartedAtMs !== null
        && points.diagnosticsEndedAtMs < points.diagnosticsStartedAtMs
    ) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} diagnostics interval is invalid`);
    }
    if (
        (writeOutcome === 'fulfilled' || writeOutcome === 'rejected')
        !== (points.writeSettledAtMs !== null)
    ) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} write outcome and settlement disagree`);
    }
    const counter = requireString(value.counter, `${fieldName}.counter`);
    if (!/^\d+$/.test(counter)) {
        throw new Error(`[MediaEncryptionManager] ${fieldName}.counter must be a decimal integer`);
    }
    const kind = requireString(value.kind, `${fieldName}.kind`);
    if (kind !== 'audio' && kind !== 'video') {
        throw new Error(`[MediaEncryptionManager] ${fieldName}.kind is not supported`);
    }
    const normalizedFrameType = requireString(value.frameType, `${fieldName}.frameType`);
    if (normalizedFrameType !== 'key' && normalizedFrameType !== 'delta') {
        throw new Error(`[MediaEncryptionManager] ${fieldName}.frameType is not supported`);
    }
    if (direction === 'send' && (points.receiveTimeMs !== null || points.parsedAtMs !== null || value.ssrc !== null)) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} send receive-phase points must be null`);
    }
    return Object.freeze({
        attachmentId: requireString(value.attachmentId, `${fieldName}.attachmentId`),
        direction: normalizedDirection,
        epoch: requireSafeInteger(value.epoch, `${fieldName}.epoch`),
        counter,
        kind,
        frameType: normalizedFrameType,
        frameByteLength: requireSafeInteger(value.frameByteLength, `${fieldName}.frameByteLength`),
        rtpTimestamp: optionalSafeInteger(value.rtpTimestamp, `${fieldName}.rtpTimestamp`),
        ssrc: optionalSafeInteger(value.ssrc, `${fieldName}.ssrc`),
        queueDepth: requireSafeInteger(value.queueDepth, `${fieldName}.queueDepth`, 1),
        ...points,
        writeOutcome
    });
}

export function normalizeTransformTiming(value, direction, fieldName = 'transformFrame.timing') {
    if (value === null) return null;
    if (direction !== 'send' && direction !== 'recv') {
        throw new Error('[MediaEncryptionManager] transform timing direction is not supported');
    }
    requireExactObjectKeys(value, [
        'batchSequence',
        'cumulativeSampleCount',
        'timeOriginEpochMs',
        'sampleCount',
        'receiveAge',
        'transform',
        'cryptoAwait',
        'phaseOutliers',
        'inFlightMax',
        'windowStartedAtMs',
        'windowEndedAtMs'
    ], fieldName);
    requireExactObjectKeys(value.phaseOutliers, ['transform', 'receiveAge'], `${fieldName}.phaseOutliers`);
    const sampleCount = requireSafeInteger(value.sampleCount, `${fieldName}.sampleCount`);
    const receiveAge = direction === 'recv'
        ? normalizeTimingDistribution(value.receiveAge, `${fieldName}.receiveAge`)
        : value.receiveAge;
    const cryptoAwait = direction === 'recv'
        ? normalizeTimingDistribution(value.cryptoAwait, `${fieldName}.cryptoAwait`)
        : value.cryptoAwait;
    if (direction === 'send' && (receiveAge !== null || cryptoAwait !== null)) {
        throw new Error('[MediaEncryptionManager] send transform timing receive fields must be null');
    }
    const transform = normalizeTimingDistribution(value.transform, `${fieldName}.transform`);
    const windowStartedAtMs = requireFiniteTiming(
        value.windowStartedAtMs,
        `${fieldName}.windowStartedAtMs`
    );
    const windowEndedAtMs = requireFiniteTiming(value.windowEndedAtMs, `${fieldName}.windowEndedAtMs`);
    if (windowEndedAtMs < windowStartedAtMs) {
        throw new Error('[MediaEncryptionManager] transform timing window is invalid');
    }
    if (sampleCount === 0 && Object.values(transform).some((entry) => entry !== null)) {
        throw new Error('[MediaEncryptionManager] empty transform timing window contains transform samples');
    }
    const transformOutlier = normalizeTransformPhaseOutlier(
        value.phaseOutliers.transform,
        direction,
        `${fieldName}.phaseOutliers.transform`
    );
    const receiveAgeOutlier = direction === 'recv'
        ? normalizeTransformPhaseOutlier(
            value.phaseOutliers.receiveAge,
            direction,
            `${fieldName}.phaseOutliers.receiveAge`
        )
        : value.phaseOutliers.receiveAge;
    if (receiveAgeOutlier && receiveAgeOutlier.receiveTimeMs === null) {
        throw new Error(`[MediaEncryptionManager] ${fieldName}.phaseOutliers.receiveAge lacks receive time`);
    }
    if (direction === 'send' && receiveAgeOutlier !== null) {
        throw new Error('[MediaEncryptionManager] send transform timing receive-age outlier must be null');
    }
    const batchSequence = requireSafeInteger(value.batchSequence, `${fieldName}.batchSequence`, 1);
    const cumulativeSampleCount = requireSafeInteger(
        value.cumulativeSampleCount,
        `${fieldName}.cumulativeSampleCount`
    );
    if (cumulativeSampleCount < sampleCount) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} cumulative sample count is invalid`);
    }
    return Object.freeze({
        batchSequence,
        cumulativeSampleCount,
        timeOriginEpochMs: requireFiniteTiming(value.timeOriginEpochMs, `${fieldName}.timeOriginEpochMs`),
        sampleCount,
        receiveAge,
        transform,
        cryptoAwait,
        phaseOutliers: Object.freeze({ transform: transformOutlier, receiveAge: receiveAgeOutlier }),
        inFlightMax: requireSafeInteger(value.inFlightMax, `${fieldName}.inFlightMax`),
        windowStartedAtMs,
        windowEndedAtMs
    });
}

export function normalizeTransformTimingFinalDiagnostics(message, direction) {
    requireExactObjectKeys(message, ['type', 'attachmentId', 'timing'], 'transformTimingFinal');
    if (message.type !== 'media-e2ee-transform-timing-final') {
        throw new Error('[MediaEncryptionManager] transformTimingFinal.type is invalid');
    }
    return Object.freeze({
        attachmentId: requireString(message.attachmentId, 'transformTimingFinal.attachmentId'),
        timing: normalizeTransformTiming(message.timing, direction, 'transformTimingFinal.timing')
    });
}

export function normalizeTransformFrameDiagnostics(message) {
    const frame = message.frame && typeof message.frame === 'object' ? message.frame : {};
    const direction = requireString(message.direction, 'transformFrame.direction');
    requireExactObjectKeys(message, [
        'type',
        'sequence',
        'decryptedFrames',
        'decryptedBytes',
        'enqueuedToWebRtcFrames',
        'enqueuedToWebRtcBytes',
        'decryptFailedFrames',
        'decryptFailedBytes',
        'enqueueFailedFrames',
        'enqueueFailedBytes',
        'attachmentId',
        'direction',
        'consumerId',
        'mlsGroupId',
        'mediaStreamId',
        'roomId',
        'kind',
        'producerId',
        'codec',
        'acceptedEpoch',
        'hasTransitionKey',
        'timing',
        'frame'
    ], 'transformFrame');
    requireExactObjectKeys(frame, [
        'stage',
        'frameType',
        'inputByteLength',
        'outputByteLength',
        'clearPrefixLength',
        'protectedPayloadLength',
        'ciphertextLength',
        'unescapedCiphertextLength',
        'encryptedEpoch',
        'encryptedCounter',
        'h264FrameShape',
        'h264ClearPrefixShape',
        'h264OutputSummary',
        'h264EncryptedSegmentCount',
        'h264FrameStats'
    ], 'transformFrame.frame');
    return Object.freeze({
        sequence: requireSafeInteger(message.sequence, 'transformFrame.sequence'),
        decryptedFrames: requireSafeInteger(message.decryptedFrames, 'transformFrame.decryptedFrames'),
        decryptedBytes: requireSafeInteger(message.decryptedBytes, 'transformFrame.decryptedBytes'),
        enqueuedToWebRtcFrames: requireSafeInteger(
            message.enqueuedToWebRtcFrames,
            'transformFrame.enqueuedToWebRtcFrames'
        ),
        enqueuedToWebRtcBytes: requireSafeInteger(
            message.enqueuedToWebRtcBytes,
            'transformFrame.enqueuedToWebRtcBytes'
        ),
        decryptFailedFrames: requireSafeInteger(message.decryptFailedFrames, 'transformFrame.decryptFailedFrames'),
        decryptFailedBytes: requireSafeInteger(message.decryptFailedBytes, 'transformFrame.decryptFailedBytes'),
        enqueueFailedFrames: requireSafeInteger(message.enqueueFailedFrames, 'transformFrame.enqueueFailedFrames'),
        enqueueFailedBytes: requireSafeInteger(message.enqueueFailedBytes, 'transformFrame.enqueueFailedBytes'),
        attachmentId: requireString(message.attachmentId, 'transformFrame.attachmentId'),
        direction,
        consumerId: optionalString(message.consumerId, 'transformFrame.consumerId'),
        mlsGroupId: requireString(message.mlsGroupId, 'transformFrame.mlsGroupId'),
        mediaStreamId: requireString(message.mediaStreamId, 'transformFrame.mediaStreamId'),
        roomId: requireString(message.roomId, 'transformFrame.roomId'),
        kind: requireString(message.kind, 'transformFrame.kind'),
        producerId: requireString(message.producerId, 'transformFrame.producerId'),
        codec: requireString(message.codec, 'transformFrame.codec'),
        acceptedEpoch: requireSafeInteger(message.acceptedEpoch, 'transformFrame.acceptedEpoch'),
        hasTransitionKey: message.hasTransitionKey === true,
        timing: normalizeTransformTiming(message.timing, direction),
        frame: Object.freeze({
            stage: requireString(frame.stage, 'transformFrame.frame.stage'),
            frameType: requireString(frame.frameType, 'transformFrame.frame.frameType'),
            inputByteLength: requireSafeInteger(frame.inputByteLength, 'transformFrame.frame.inputByteLength'),
            outputByteLength: requireSafeInteger(frame.outputByteLength, 'transformFrame.frame.outputByteLength'),
            clearPrefixLength: optionalSafeInteger(frame.clearPrefixLength, 'transformFrame.frame.clearPrefixLength'),
            protectedPayloadLength: requireSafeInteger(
                frame.protectedPayloadLength,
                'transformFrame.frame.protectedPayloadLength'
            ),
            ciphertextLength: typeof frame.ciphertextLength === 'undefined'
                ? null
                : requireSafeInteger(frame.ciphertextLength, 'transformFrame.frame.ciphertextLength'),
            unescapedCiphertextLength: typeof frame.unescapedCiphertextLength === 'undefined'
                ? null
                : requireSafeInteger(
                    frame.unescapedCiphertextLength,
                    'transformFrame.frame.unescapedCiphertextLength'
                ),
            encryptedEpoch: requireSafeInteger(frame.encryptedEpoch, 'transformFrame.frame.encryptedEpoch'),
            encryptedCounter: requireString(frame.encryptedCounter, 'transformFrame.frame.encryptedCounter'),
            h264FrameShape: optionalString(frame.h264FrameShape, 'transformFrame.frame.h264FrameShape'),
            h264ClearPrefixShape: optionalString(frame.h264ClearPrefixShape, 'transformFrame.frame.h264ClearPrefixShape'),
            h264OutputSummary: normalizeH264NalSummary(
                frame.h264OutputSummary,
                'transformFrame.frame.h264OutputSummary'
            ),
            h264EncryptedSegmentCount: optionalSafeInteger(
                frame.h264EncryptedSegmentCount,
                'transformFrame.frame.h264EncryptedSegmentCount'
            ),
            h264FrameStats: normalizeH264FrameStats(
                frame.h264FrameStats,
                'transformFrame.frame.h264FrameStats'
            )
        })
    });
}

export function normalizeTransformWorkerHealth(message) {
    requireExactObjectKeys(message, [
        'type',
        'sequence',
        'sampledAtMs',
        'heartbeatGapMaxMs',
        'loopLagMs',
        'attachmentCount',
        'inFlightTotal'
    ], 'transformWorkerHealth');
    return Object.freeze({
        sequence: requireSafeInteger(message.sequence, 'transformWorkerHealth.sequence', 1),
        sampledAtMs: requireFiniteTiming(message.sampledAtMs, 'transformWorkerHealth.sampledAtMs'),
        heartbeatGapMaxMs: requireFiniteTiming(
            message.heartbeatGapMaxMs,
            'transformWorkerHealth.heartbeatGapMaxMs'
        ),
        loopLagMs: requireFiniteTiming(message.loopLagMs, 'transformWorkerHealth.loopLagMs'),
        attachmentCount: requireSafeInteger(message.attachmentCount, 'transformWorkerHealth.attachmentCount'),
        inFlightTotal: requireSafeInteger(message.inFlightTotal, 'transformWorkerHealth.inFlightTotal')
    });
}

export function normalizeStaleFrameDropDiagnostics(message) {
    return {
        sequence: requireSafeInteger(message.sequence, 'staleFrameDrop.sequence'),
        stage: requireString(message.stage, 'staleFrameDrop.stage'),
        attachmentId: requireString(message.attachmentId, 'staleFrameDrop.attachmentId'),
        direction: requireString(message.direction, 'staleFrameDrop.direction'),
        mlsGroupId: requireString(message.mlsGroupId, 'staleFrameDrop.mlsGroupId'),
        producerId: requireString(message.producerId, 'staleFrameDrop.producerId'),
        codec: requireString(message.codec, 'staleFrameDrop.codec'),
        acceptedEpoch: requireSafeInteger(message.acceptedEpoch, 'staleFrameDrop.acceptedEpoch'),
        hasTransitionKey: message.hasTransitionKey === true,
        frame: message.frame && typeof message.frame === 'object' ? { ...message.frame } : null
    };
}

export function normalizeReplayFrameDropDiagnostics(message) {
    return {
        sequence: requireSafeInteger(message.sequence, 'replayFrameDrop.sequence'),
        stage: requireString(message.stage, 'replayFrameDrop.stage'),
        attachmentId: requireString(message.attachmentId, 'replayFrameDrop.attachmentId'),
        direction: requireString(message.direction, 'replayFrameDrop.direction'),
        mlsGroupId: requireString(message.mlsGroupId, 'replayFrameDrop.mlsGroupId'),
        producerId: requireString(message.producerId, 'replayFrameDrop.producerId'),
        codec: requireString(message.codec, 'replayFrameDrop.codec'),
        acceptedEpoch: requireSafeInteger(message.acceptedEpoch, 'replayFrameDrop.acceptedEpoch'),
        hasTransitionKey: message.hasTransitionKey === true,
        frame: message.frame && typeof message.frame === 'object' ? { ...message.frame } : null
    };
}

export function normalizeEpochTransitionFrameDropDiagnostics(message) {
    return {
        sequence: requireSafeInteger(message.sequence, 'epochTransitionFrameDrop.sequence'),
        stage: requireString(message.stage, 'epochTransitionFrameDrop.stage'),
        attachmentId: requireString(message.attachmentId, 'epochTransitionFrameDrop.attachmentId'),
        direction: requireString(message.direction, 'epochTransitionFrameDrop.direction'),
        mlsGroupId: requireString(message.mlsGroupId, 'epochTransitionFrameDrop.mlsGroupId'),
        producerId: requireString(message.producerId, 'epochTransitionFrameDrop.producerId'),
        codec: requireString(message.codec, 'epochTransitionFrameDrop.codec'),
        acceptedEpoch: requireSafeInteger(message.acceptedEpoch, 'epochTransitionFrameDrop.acceptedEpoch'),
        hasTransitionKey: message.hasTransitionKey === true,
        frame: message.frame && typeof message.frame === 'object' ? { ...message.frame } : null
    };
}

export function normalizeNonDecryptableH264FrameDropDiagnostics(message) {
    return {
        sequence: requireSafeInteger(message.sequence, 'nonDecryptableH264FrameDrop.sequence'),
        stage: requireString(message.stage, 'nonDecryptableH264FrameDrop.stage'),
        error: normalizeErrorForDiagnostics(message.error),
        attachmentId: requireString(message.attachmentId, 'nonDecryptableH264FrameDrop.attachmentId'),
        direction: requireString(message.direction, 'nonDecryptableH264FrameDrop.direction'),
        mlsGroupId: requireString(message.mlsGroupId, 'nonDecryptableH264FrameDrop.mlsGroupId'),
        producerId: requireString(message.producerId, 'nonDecryptableH264FrameDrop.producerId'),
        codec: requireString(message.codec, 'nonDecryptableH264FrameDrop.codec'),
        acceptedEpoch: requireSafeInteger(
            message.acceptedEpoch,
            'nonDecryptableH264FrameDrop.acceptedEpoch'
        ),
        hasTransitionKey: message.hasTransitionKey === true,
        frame: message.frame && typeof message.frame === 'object' ? { ...message.frame } : null
    };
}

export function normalizeUnauthenticatedFrameDropDiagnostics(message) {
    return {
        sequence: requireSafeInteger(message.sequence, 'unauthenticatedFrameDrop.sequence'),
        stage: requireString(message.stage, 'unauthenticatedFrameDrop.stage'),
        error: normalizeErrorForDiagnostics(message.error),
        attachmentId: requireString(message.attachmentId, 'unauthenticatedFrameDrop.attachmentId'),
        direction: requireString(message.direction, 'unauthenticatedFrameDrop.direction'),
        mlsGroupId: requireString(message.mlsGroupId, 'unauthenticatedFrameDrop.mlsGroupId'),
        producerId: requireString(message.producerId, 'unauthenticatedFrameDrop.producerId'),
        codec: requireString(message.codec, 'unauthenticatedFrameDrop.codec'),
        acceptedEpoch: requireSafeInteger(message.acceptedEpoch, 'unauthenticatedFrameDrop.acceptedEpoch'),
        hasTransitionKey: message.hasTransitionKey === true,
        consecutiveUnauthenticatedFrameCount: requireSafeInteger(
            message.consecutiveUnauthenticatedFrameCount,
            'unauthenticatedFrameDrop.consecutiveUnauthenticatedFrameCount'
        ),
        frame: message.frame && typeof message.frame === 'object' ? { ...message.frame } : null
    };
}

export function normalizeReceiveLagFrameDropDiagnostics(message) {
    return {
        sequence: requireSafeInteger(message.sequence, 'receiveLagFrameDrop.sequence'),
        stage: requireString(message.stage, 'receiveLagFrameDrop.stage'),
        attachmentId: requireString(message.attachmentId, 'receiveLagFrameDrop.attachmentId'),
        direction: requireString(message.direction, 'receiveLagFrameDrop.direction'),
        mlsGroupId: requireString(message.mlsGroupId, 'receiveLagFrameDrop.mlsGroupId'),
        producerId: requireString(message.producerId, 'receiveLagFrameDrop.producerId'),
        codec: requireString(message.codec, 'receiveLagFrameDrop.codec'),
        acceptedEpoch: requireSafeInteger(message.acceptedEpoch, 'receiveLagFrameDrop.acceptedEpoch'),
        hasTransitionKey: message.hasTransitionKey === true,
        frameType: requireString(message.frameType, 'receiveLagFrameDrop.frameType'),
        ageMs: Number(message.ageMs),
        budgetMs: requireSafeInteger(message.budgetMs, 'receiveLagFrameDrop.budgetMs'),
        awaitingKeyframe: message.awaitingKeyframe === true,
        keyFrameRequested: message.keyFrameRequested === true,
        droppedFrameDelta: requireSafeInteger(message.droppedFrameDelta, 'receiveLagFrameDrop.droppedFrameDelta'),
        episodeDroppedFrameCount: requireSafeInteger(
            message.episodeDroppedFrameCount,
            'receiveLagFrameDrop.episodeDroppedFrameCount'
        ),
        frame: message.frame && typeof message.frame === 'object' ? { ...message.frame } : null
    };
}

export function normalizeReceiveLagUnavailableDiagnostics(message) {
    return {
        sequence: requireSafeInteger(message.sequence, 'receiveLagUnavailable.sequence'),
        stage: requireString(message.stage, 'receiveLagUnavailable.stage'),
        attachmentId: requireString(message.attachmentId, 'receiveLagUnavailable.attachmentId'),
        direction: requireString(message.direction, 'receiveLagUnavailable.direction'),
        mlsGroupId: requireString(message.mlsGroupId, 'receiveLagUnavailable.mlsGroupId'),
        producerId: requireString(message.producerId, 'receiveLagUnavailable.producerId'),
        codec: requireString(message.codec, 'receiveLagUnavailable.codec'),
        receiveTime: message.receiveTime === undefined ? null : message.receiveTime,
        frame: null
    };
}

export function normalizeTransformFailureDiagnostics(message) {
    requireExactObjectKeys(message, [
        'type',
        'sequence',
        'stage',
        'error',
        'attachmentId',
        'direction',
        'consumerId',
        'mlsGroupId',
        'mediaStreamId',
        'roomId',
        'kind',
        'producerId',
        'codec',
        'acceptedEpoch',
        'hasTransitionKey',
        'decryptedFrames',
        'decryptedBytes',
        'enqueuedToWebRtcFrames',
        'enqueuedToWebRtcBytes',
        'decryptFailedFrames',
        'decryptFailedBytes',
        'enqueueFailedFrames',
        'enqueueFailedBytes',
        'frame'
    ], 'transformFailure');
    return {
        sequence: requireSafeInteger(message.sequence, 'transformFailure.sequence'),
        stage: requireString(message.stage, 'transformFailure.stage'),
        error: normalizeErrorForDiagnostics(message.error),
        attachmentId: requireString(message.attachmentId, 'transformFailure.attachmentId'),
        direction: requireString(message.direction, 'transformFailure.direction'),
        consumerId: optionalString(message.consumerId, 'transformFailure.consumerId'),
        mlsGroupId: requireString(message.mlsGroupId, 'transformFailure.mlsGroupId'),
        mediaStreamId: requireString(message.mediaStreamId, 'transformFailure.mediaStreamId'),
        roomId: requireString(message.roomId, 'transformFailure.roomId'),
        kind: requireString(message.kind, 'transformFailure.kind'),
        producerId: requireString(message.producerId, 'transformFailure.producerId'),
        codec: requireString(message.codec, 'transformFailure.codec'),
        acceptedEpoch: requireSafeInteger(message.acceptedEpoch, 'transformFailure.acceptedEpoch'),
        hasTransitionKey: message.hasTransitionKey === true,
        decryptedFrames: requireSafeInteger(message.decryptedFrames, 'transformFailure.decryptedFrames'),
        decryptedBytes: requireSafeInteger(message.decryptedBytes, 'transformFailure.decryptedBytes'),
        enqueuedToWebRtcFrames: requireSafeInteger(
            message.enqueuedToWebRtcFrames,
            'transformFailure.enqueuedToWebRtcFrames'
        ),
        enqueuedToWebRtcBytes: requireSafeInteger(
            message.enqueuedToWebRtcBytes,
            'transformFailure.enqueuedToWebRtcBytes'
        ),
        decryptFailedFrames: requireSafeInteger(
            message.decryptFailedFrames,
            'transformFailure.decryptFailedFrames'
        ),
        decryptFailedBytes: requireSafeInteger(message.decryptFailedBytes, 'transformFailure.decryptFailedBytes'),
        enqueueFailedFrames: requireSafeInteger(
            message.enqueueFailedFrames,
            'transformFailure.enqueueFailedFrames'
        ),
        enqueueFailedBytes: requireSafeInteger(message.enqueueFailedBytes, 'transformFailure.enqueueFailedBytes'),
        frame: message.frame && typeof message.frame === 'object' ? { ...message.frame } : null
    };
}

export function sumH264FrameStatsByAttachment(entries, fieldName) {
    let total = 0;
    for (const entry of Object.values(entries)) {
        const value = Number(entry?.[fieldName]);
        if (Number.isFinite(value)) {
            total += value;
        }
    }
    return total;
}

export function normalizeAuthenticationTerminalDiagnostics(message) {
    const identityFields = ['attachmentId', 'consumerId', 'producerId', 'roomId', 'roomIncarnationId', 'mlsGroupId', 'mediaStreamId', 'kind', 'codec', 'direction'];
    requireExactObjectKeys(message, ['type', ...identityFields, 'consecutiveAuthenticationFailureCount', 'cause'], 'authenticationTerminal');
    if (message.type !== 'media-e2ee-authentication-terminal' || message.direction !== 'recv') throw new Error('Invalid authentication terminal type or direction');
    if (!['signature-invalid', 'payload-authentication-failed'].includes(message.cause)) throw new Error('Invalid authentication terminal cause');
    if (message.consecutiveAuthenticationFailureCount !== 4) throw new Error('Invalid authentication terminal count');
    const identity = Object.fromEntries(identityFields.map(field => [field, requireString(message[field], `authenticationTerminal.${field}`)]));
    return Object.freeze({ type: message.type, ...identity, consecutiveAuthenticationFailureCount: 4, cause: message.cause });
}

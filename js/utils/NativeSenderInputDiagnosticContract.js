'use strict';

const { isDeepStrictEqual } = require('node:util');

const INPUT_DIAGNOSTIC_TAG = '[InputDiag] ';
const FORWARDED_INPUT_DIAGNOSTIC_PREFIX = '[MediaSoupSender] [InputDiag] ';
const INPUT_DIAGNOSTIC_SCHEMA_VERSION = 1;
const MAX_INPUT_DIAGNOSTIC_MESSAGE_BYTES = 16_384;
const MAX_NATIVE_IDENTITY_BYTES = 256;
const MAX_INPUT_DIAGNOSTIC_CORRELATION_BYTES = 2_048;
const MAX_NATIVE_VIDEO_QUEUE_SIZE = 240;
const INVALID_INPUT_DIAGNOSTIC_MESSAGE = `${INPUT_DIAGNOSTIC_TAG}null`;
const CORRELATION_PATTERN = /^[a-z0-9:_-]+$/u;
const IDENTITY_CONTROL_PATTERN = /[\u0000-\u001f\u007f\u2028\u2029]/u;
const INPUT_DIAGNOSTIC_CLASSIFICATIONS = Object.freeze([
    'timestamp-discontinuity-candidate',
    'wall-starvation',
    'fault',
    'indeterminate'
]);

const TOP_LEVEL_KEYS = Object.freeze([
    'clockEvidence',
    'diagnosticId',
    'expectedGapUs',
    'faultCounters',
    'intervalSequence',
    'irregularThresholdUs',
    'maxWallSample',
    'nativeInputEpoch',
    'nativeProducerId',
    'nativeSessionId',
    'queue',
    'readiness',
    'recovery',
    'sampleCount',
    'schemaVersion',
    'targetFps',
    'triggerSample',
    'triggerTimeouts'
]);
const SAMPLE_KEYS = Object.freeze([
    'captureGapUs',
    'captureTimestampUs',
    'inputSequence',
    'wallArrivalUs',
    'wallGapUs'
]);
const CLOCK_EVIDENCE_KEYS = Object.freeze([
    'captureClockReason',
    'captureInvalidCount',
    'captureResetCount',
    'wallClockReason',
    'wallInvalidCount',
    'wallResetCount'
]);
const QUEUE_KEYS = Object.freeze([
    'currentBytes',
    'currentOldestAgeMs',
    'currentSize',
    'droppedBytes',
    'droppedFrames',
    'maxLatencyUs'
]);
const TRIGGER_TIMEOUT_KEYS = Object.freeze(['afterDelivery', 'beforeDelivery']);
const RECOVERY_KEYS = Object.freeze(['active', 'entries']);
const READINESS_KEYS = Object.freeze(['producing', 'streamReady', 'transportReady']);
const FAULT_COUNTER_KEYS = Object.freeze([
    'droppedBeforeFirstKeyframe',
    'droppedBeforeTransport',
    'fallbackTriggerDequeues',
    'softTriggerRetries',
    'staleTriggerDequeues'
]);
const UTILITY_IDENTITY_KEYS = Object.freeze([
    'nativeProducerId',
    'nativeSessionId',
    'utilityDiagnosticSequence',
    'utilitySessionGeneration',
    'utilityTransportGeneration'
]);
const FORWARDED_LOG_KEYS = Object.freeze([
    'correlationId',
    'level',
    'message',
    'nativeInputDiagnostic',
    'structuredLevel'
]);
const EVALUATION_KEYS = Object.freeze([
    'canonicalMessage',
    'classification',
    'correlationId',
    'nativeDiagnostic',
    'reasons',
    'schemaVersion',
    'structuredLevel',
    'utilityIdentity'
]);
const EVALUATION_UTILITY_IDENTITY_KEYS = Object.freeze([
    'nativeProducerId',
    'nativeSessionId',
    'utilityDiagnosticSequence',
    'utilitySessionGeneration',
    'utilityTransportGeneration'
]);
const CLOCK_REASONS = new Set(['valid', 'missing-current', 'missing-previous', 'nonpositive-gap']);

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(value, keys) {
    return isPlainObject(value) &&
        JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());
}

function isPositiveSafeInteger(value) {
    return Number.isSafeInteger(value) && value > 0;
}

function isNonnegativeSafeInteger(value) {
    return Number.isSafeInteger(value) && value >= 0;
}

function byteLength(value) {
    return Buffer.byteLength(value, 'utf8');
}

function isNullableBoundedIdentity(value) {
    return value === null || (
        typeof value === 'string' &&
        value.length > 0 &&
        byteLength(value) <= MAX_NATIVE_IDENTITY_BYTES &&
        !IDENTITY_CONTROL_PATTERN.test(value)
    );
}

function isNullablePositiveSafeInteger(value) {
    return value === null || isPositiveSafeInteger(value);
}

function encodeIdentitySegment(value) {
    return value === null ? 'null' : `hex-${Buffer.from(value, 'utf8').toString('hex')}`;
}

function createNativeSenderInputDiagnosticId(value) {
    return [
        'native-input',
        encodeIdentitySegment(value.nativeSessionId),
        encodeIdentitySegment(value.nativeProducerId),
        value.nativeInputEpoch,
        value.intervalSequence
    ].join(':');
}

function createIndeterminateCorrelationId(identity) {
    const normalizedIdentity = isPlainObject(identity) ? identity : {};
    return [
        'native-input-indeterminate',
        isPositiveSafeInteger(normalizedIdentity.utilitySessionGeneration)
            ? normalizedIdentity.utilitySessionGeneration
            : 0,
        isPositiveSafeInteger(normalizedIdentity.utilityTransportGeneration)
            ? normalizedIdentity.utilityTransportGeneration
            : 0,
        isPositiveSafeInteger(normalizedIdentity.utilityDiagnosticSequence)
            ? normalizedIdentity.utilityDiagnosticSequence
            : 0
    ].join(':');
}

function normalizeUtilityIdentity(identity) {
    const source = hasExactKeys(identity, UTILITY_IDENTITY_KEYS) ? identity : {};
    return Object.freeze({
        nativeProducerId: isNullableBoundedIdentity(source.nativeProducerId)
            ? source.nativeProducerId
            : null,
        nativeSessionId: isNullableBoundedIdentity(source.nativeSessionId)
            ? source.nativeSessionId
            : null,
        utilityDiagnosticSequence: isPositiveSafeInteger(source.utilityDiagnosticSequence)
            ? source.utilityDiagnosticSequence
            : null,
        utilitySessionGeneration: isPositiveSafeInteger(source.utilitySessionGeneration)
            ? source.utilitySessionGeneration
            : null,
        utilityTransportGeneration: isPositiveSafeInteger(source.utilityTransportGeneration)
            ? source.utilityTransportGeneration
            : null
    });
}

function isBoundedCorrelationId(value) {
    return typeof value === 'string' &&
        value.length > 0 &&
        byteLength(value) <= MAX_INPUT_DIAGNOSTIC_CORRELATION_BYTES &&
        CORRELATION_PATTERN.test(value);
}

function validateSample(sample, label, reasons) {
    if (!hasExactKeys(sample, SAMPLE_KEYS)) {
        reasons.push(`${label}-keys`);
        return;
    }
    if (!isPositiveSafeInteger(sample.inputSequence)) reasons.push(`${label}-input-sequence`);
    for (const field of ['captureTimestampUs', 'captureGapUs', 'wallArrivalUs', 'wallGapUs']) {
        if (sample[field] !== null && !isPositiveSafeInteger(sample[field])) {
            reasons.push(`${label}-${field}`);
        }
    }
    if (
        isPositiveSafeInteger(sample.captureTimestampUs) &&
        isPositiveSafeInteger(sample.captureGapUs) &&
        sample.captureTimestampUs <= sample.captureGapUs
    ) {
        reasons.push(`${label}-capture-order`);
    }
    if (
        isPositiveSafeInteger(sample.wallArrivalUs) &&
        isPositiveSafeInteger(sample.wallGapUs) &&
        sample.wallArrivalUs <= sample.wallGapUs
    ) {
        reasons.push(`${label}-wall-order`);
    }
    if (sample.captureTimestampUs === null && sample.captureGapUs !== null) {
        reasons.push(`${label}-capture-evidence-relationship`);
    }
    if (sample.wallArrivalUs === null && sample.wallGapUs !== null) {
        reasons.push(`${label}-wall-evidence-relationship`);
    }
}

function validateDiagnosticRelationships(value, reasons) {
    const expectedDiagnosticId = createNativeSenderInputDiagnosticId(value);
    if (value.diagnosticId !== expectedDiagnosticId) reasons.push('diagnostic-id-relationship');
    const expectedGapUs = Math.trunc(1000000 / value.targetFps);
    if (value.expectedGapUs !== expectedGapUs) reasons.push('expected-gap-relationship');
    if (value.irregularThresholdUs !== Math.max(expectedGapUs * 8, 125000)) {
        reasons.push('irregular-threshold-relationship');
    }
    if (
        isPositiveSafeInteger(value.triggerSample?.captureGapUs) &&
        isPositiveSafeInteger(value.irregularThresholdUs) &&
        value.triggerSample.captureGapUs <= value.irregularThresholdUs
    ) {
        reasons.push('trigger-capture-boundary');
    }
    if (
        value.triggerSample.captureTimestampUs === null ||
        value.triggerSample.captureGapUs === null ||
        value.triggerSample.wallArrivalUs === null ||
        value.triggerSample.wallGapUs === null
    ) {
        reasons.push('trigger-evidence-incomplete');
    }
    if (value.maxWallSample === null) {
        reasons.push('max-wall-sample-missing');
        return;
    }
    validateSample(value.maxWallSample, 'max-wall-sample', reasons);
    if (
        value.maxWallSample.wallArrivalUs === null ||
        value.maxWallSample.wallGapUs === null
    ) {
        reasons.push('max-wall-evidence-incomplete');
        return;
    }
    const trigger = value.triggerSample;
    const maxWall = value.maxWallSample;
    if (value.intervalSequence > trigger.inputSequence) reasons.push('trigger-interval-sequence-order');
    if (value.intervalSequence > maxWall.inputSequence) reasons.push('max-wall-interval-sequence-order');
    if (
        isPositiveSafeInteger(trigger.wallGapUs) &&
        isPositiveSafeInteger(maxWall.wallGapUs) &&
        maxWall.wallGapUs < trigger.wallGapUs
    ) {
        reasons.push('max-wall-gap-order');
    }
    if (
        isPositiveSafeInteger(trigger.captureGapUs) &&
        isPositiveSafeInteger(maxWall.captureGapUs) &&
        trigger.captureGapUs < maxWall.captureGapUs
    ) {
        reasons.push('max-capture-gap-order');
    }
    if (trigger.inputSequence === maxWall.inputSequence && !isDeepStrictEqual(trigger, maxWall)) {
        reasons.push('sample-identity-conflict');
    }
    if (Math.abs(trigger.inputSequence - maxWall.inputSequence) >= value.sampleCount) {
        reasons.push('extrema-sample-cardinality');
    }
    const sequenceOrder = Math.sign(trigger.inputSequence - maxWall.inputSequence);
    const wallOrder = Math.sign(trigger.wallArrivalUs - maxWall.wallArrivalUs);
    if (
        sequenceOrder !== 0 &&
        value.clockEvidence.wallInvalidCount === 0 &&
        value.clockEvidence.wallResetCount === 0 &&
        sequenceOrder !== wallOrder
    ) {
        reasons.push('max-wall-sequence-order');
    }
    if (
        trigger.captureTimestampUs !== null &&
        maxWall.captureTimestampUs !== null
    ) {
        const captureOrder = Math.sign(trigger.captureTimestampUs - maxWall.captureTimestampUs);
        if (
            sequenceOrder !== 0 &&
            value.clockEvidence.captureInvalidCount === 0 &&
            value.clockEvidence.captureResetCount === 0 &&
            sequenceOrder !== captureOrder
        ) {
            reasons.push('max-capture-sequence-order');
        }
    }
    const samplesAreAdjacent = Math.abs(trigger.inputSequence - maxWall.inputSequence) === 1;
    if (samplesAreAdjacent) {
        const earlier = trigger.inputSequence < maxWall.inputSequence ? trigger : maxWall;
        const later = earlier === trigger ? maxWall : trigger;
        if (
            earlier.captureTimestampUs !== null &&
            later.captureTimestampUs !== null &&
            later.captureGapUs !== null &&
            later.captureTimestampUs - earlier.captureTimestampUs !== later.captureGapUs
        ) {
            reasons.push('consecutive-capture-gap-arithmetic');
        }
        if (
            earlier.wallArrivalUs !== null &&
            later.wallArrivalUs !== null &&
            later.wallGapUs !== null &&
            later.wallArrivalUs - earlier.wallArrivalUs !== later.wallGapUs
        ) {
            reasons.push('consecutive-wall-gap-arithmetic');
        }
    }
    if (!samplesAreAdjacent && sequenceOrder !== 0) {
        const earlier = trigger.inputSequence < maxWall.inputSequence ? trigger : maxWall;
        const later = earlier === trigger ? maxWall : trigger;
        if (
            value.clockEvidence.captureClockReason === 'valid' &&
            value.clockEvidence.captureInvalidCount === 0 &&
            value.clockEvidence.captureResetCount === 0 &&
            earlier.captureTimestampUs !== null &&
            later.captureTimestampUs !== null &&
            later.captureGapUs !== null &&
            later.captureGapUs > later.captureTimestampUs - earlier.captureTimestampUs
        ) {
            reasons.push('nonadjacent-capture-gap-feasibility');
        }
        if (
            value.clockEvidence.wallClockReason === 'valid' &&
            value.clockEvidence.wallInvalidCount === 0 &&
            value.clockEvidence.wallResetCount === 0 &&
            earlier.wallArrivalUs !== null &&
            later.wallArrivalUs !== null &&
            later.wallGapUs !== null &&
            later.wallGapUs > later.wallArrivalUs - earlier.wallArrivalUs
        ) {
            reasons.push('nonadjacent-wall-gap-feasibility');
        }
    }
    if (
        value.clockEvidence.captureInvalidCount + value.clockEvidence.captureResetCount > value.sampleCount
    ) {
        reasons.push('capture-clock-counter-sample-relationship');
    }
    if (
        value.clockEvidence.wallInvalidCount + value.clockEvidence.wallResetCount > value.sampleCount
    ) {
        reasons.push('wall-clock-counter-sample-relationship');
    }
    const queue = value.queue;
    if (queue.currentSize > MAX_NATIVE_VIDEO_QUEUE_SIZE) reasons.push('queue-current-size-boundary');
    if (queue.currentSize === 0 && (queue.currentBytes !== 0 || queue.currentOldestAgeMs !== -1)) {
        reasons.push('queue-empty-relationship');
    }
    if (queue.currentSize > 0 && (queue.currentBytes === 0 || queue.currentOldestAgeMs < 0)) {
        reasons.push('queue-nonempty-relationship');
    }
    if ((queue.droppedFrames === 0) !== (queue.droppedBytes === 0)) {
        reasons.push('queue-drop-relationship');
    }
    if (value.recovery.active && value.recovery.entries === 0) reasons.push('recovery-entry-relationship');
    if (
        queue.currentSize === 0 &&
        value.sampleCount < Math.max(10, Math.ceil(value.targetFps / 4))
    ) {
        reasons.push('cadence-sample-relationship');
    }
}

function validateCounterObject(value, keys, label, reasons) {
    if (!hasExactKeys(value, keys)) {
        reasons.push(`${label}-keys`);
        return;
    }
    for (const key of keys) {
        if (!isNonnegativeSafeInteger(value[key])) reasons.push(`${label}-${key}`);
    }
}

function validateNativeDiagnostic(value) {
    const reasons = [];
    if (!hasExactKeys(value, TOP_LEVEL_KEYS)) {
        return { valid: false, reasons: ['native-diagnostic-keys'] };
    }
    if (value.schemaVersion !== INPUT_DIAGNOSTIC_SCHEMA_VERSION) reasons.push('schema-version');
    if (!isBoundedCorrelationId(value.diagnosticId)) reasons.push('diagnostic-id');
    if (!isPositiveSafeInteger(value.nativeInputEpoch)) reasons.push('native-input-epoch');
    if (!isNullableBoundedIdentity(value.nativeProducerId)) reasons.push('native-producer-id');
    if (!isNullableBoundedIdentity(value.nativeSessionId)) reasons.push('native-session-id');
    if (!isPositiveSafeInteger(value.intervalSequence)) reasons.push('interval-sequence');
    if (!isPositiveSafeInteger(value.sampleCount)) reasons.push('sample-count');
    if (!Number.isFinite(value.targetFps) || value.targetFps <= 1) reasons.push('target-fps');
    if (!isPositiveSafeInteger(value.expectedGapUs)) reasons.push('expected-gap');
    if (!isPositiveSafeInteger(value.irregularThresholdUs)) reasons.push('irregular-threshold');
    validateSample(value.triggerSample, 'trigger-sample', reasons);
    if (!hasExactKeys(value.clockEvidence, CLOCK_EVIDENCE_KEYS)) {
        reasons.push('clock-evidence-keys');
    } else {
        if (!CLOCK_REASONS.has(value.clockEvidence.captureClockReason)) reasons.push('capture-clock-reason');
        if (!CLOCK_REASONS.has(value.clockEvidence.wallClockReason)) reasons.push('wall-clock-reason');
        for (const key of ['captureInvalidCount', 'captureResetCount', 'wallInvalidCount', 'wallResetCount']) {
            if (!isNonnegativeSafeInteger(value.clockEvidence[key])) reasons.push(`clock-evidence-${key}`);
        }
    }
    if (!hasExactKeys(value.queue, QUEUE_KEYS)) {
        reasons.push('queue-keys');
    } else {
        for (const key of ['currentBytes', 'currentSize', 'droppedBytes', 'droppedFrames', 'maxLatencyUs']) {
            if (!isNonnegativeSafeInteger(value.queue[key])) reasons.push(`queue-${key}`);
        }
        if (!Number.isSafeInteger(value.queue.currentOldestAgeMs) || value.queue.currentOldestAgeMs < -1) {
            reasons.push('queue-currentOldestAgeMs');
        }
    }
    validateCounterObject(value.triggerTimeouts, TRIGGER_TIMEOUT_KEYS, 'trigger-timeouts', reasons);
    if (!hasExactKeys(value.recovery, RECOVERY_KEYS)) {
        reasons.push('recovery-keys');
    } else {
        if (typeof value.recovery.active !== 'boolean') reasons.push('recovery-active');
        if (!isNonnegativeSafeInteger(value.recovery.entries)) reasons.push('recovery-entries');
    }
    if (!hasExactKeys(value.readiness, READINESS_KEYS)) {
        reasons.push('readiness-keys');
    } else {
        for (const key of READINESS_KEYS) {
            if (typeof value.readiness[key] !== 'boolean') reasons.push(`readiness-${key}`);
        }
    }
    validateCounterObject(value.faultCounters, FAULT_COUNTER_KEYS, 'fault-counters', reasons);
    if (reasons.length === 0) validateDiagnosticRelationships(value, reasons);
    return { valid: reasons.length === 0, reasons };
}

function parseNativeSenderInputDiagnostic(message) {
    if (typeof message !== 'string') {
        return { tagged: false, value: null, reasons: [] };
    }
    if (!message.startsWith(INPUT_DIAGNOSTIC_TAG)) {
        return { tagged: false, value: null, reasons: [] };
    }
    if (byteLength(message) > MAX_INPUT_DIAGNOSTIC_MESSAGE_BYTES) {
        return { tagged: true, value: null, reasons: ['message-too-large'] };
    }
    const encoded = message.slice(INPUT_DIAGNOSTIC_TAG.length);
    try {
        const value = JSON.parse(encoded);
        const validation = validateNativeDiagnostic(value);
        return { tagged: true, value, reasons: validation.reasons };
    } catch (_) {
        return { tagged: true, value: null, reasons: ['parse-failure'] };
    }
}

function canonicalizeNativeSenderInputDiagnosticMessage(message) {
    const parsed = parseNativeSenderInputDiagnostic(message);
    if (!parsed.tagged) return null;
    if (parsed.value === null || parsed.reasons.length > 0) return INVALID_INPUT_DIAGNOSTIC_MESSAGE;
    const canonicalMessage = `${INPUT_DIAGNOSTIC_TAG}${JSON.stringify(parsed.value)}`;
    return byteLength(canonicalMessage) <= MAX_INPUT_DIAGNOSTIC_MESSAGE_BYTES
        ? canonicalMessage
        : INVALID_INPUT_DIAGNOSTIC_MESSAGE;
}

function validateUtilityIdentity(identity) {
    if (!hasExactKeys(identity, UTILITY_IDENTITY_KEYS)) return ['utility-identity-keys'];
    const reasons = [];
    if (!isPositiveSafeInteger(identity.utilitySessionGeneration)) reasons.push('utility-session-generation');
    if (!isPositiveSafeInteger(identity.utilityTransportGeneration)) reasons.push('utility-transport-generation');
    if (!isPositiveSafeInteger(identity.utilityDiagnosticSequence)) reasons.push('utility-diagnostic-sequence');
    if (!isNullableBoundedIdentity(identity.nativeSessionId)) reasons.push('utility-native-session-id');
    if (!isNullableBoundedIdentity(identity.nativeProducerId)) reasons.push('utility-native-producer-id');
    return reasons;
}

function validateEvaluationUtilityIdentity(identity) {
    if (!hasExactKeys(identity, EVALUATION_UTILITY_IDENTITY_KEYS)) {
        return ['evaluation-utility-identity-keys'];
    }
    const reasons = [];
    if (!isNullableBoundedIdentity(identity.nativeProducerId)) reasons.push('evaluation-native-producer-id');
    if (!isNullableBoundedIdentity(identity.nativeSessionId)) reasons.push('evaluation-native-session-id');
    if (!isNullablePositiveSafeInteger(identity.utilityDiagnosticSequence)) {
        reasons.push('evaluation-utility-diagnostic-sequence');
    }
    if (!isNullablePositiveSafeInteger(identity.utilitySessionGeneration)) {
        reasons.push('evaluation-utility-session-generation');
    }
    if (!isNullablePositiveSafeInteger(identity.utilityTransportGeneration)) {
        reasons.push('evaluation-utility-transport-generation');
    }
    return reasons;
}

function isForwardedNativeSenderInputDiagnosticLogPayloadCandidate(payload) {
    return isPlainObject(payload) && (
        Object.hasOwn(payload, 'nativeInputDiagnostic') ||
        (
            typeof payload.message === 'string' &&
            payload.message.toLowerCase().startsWith('[mediasoupsender] [inputdiag')
        )
    );
}

function validateForwardedNativeSenderInputDiagnosticLogPayload(payload) {
    const reasons = [];
    if (!hasExactKeys(payload, FORWARDED_LOG_KEYS)) return { valid: false, reasons: ['forwarded-log-keys'] };
    const evaluation = payload.nativeInputDiagnostic;
    if (!hasExactKeys(evaluation, EVALUATION_KEYS)) return { valid: false, reasons: ['evaluation-keys'] };
    if (payload.level !== 'warn' || payload.structuredLevel !== 'warn' || evaluation.structuredLevel !== 'warn') {
        reasons.push('structured-level');
    }
    if (
        !isBoundedCorrelationId(payload.correlationId) ||
        evaluation.correlationId !== payload.correlationId
    ) {
        reasons.push('correlation-id');
    }
    if (
        typeof payload.message !== 'string' ||
        !payload.message.startsWith(FORWARDED_INPUT_DIAGNOSTIC_PREFIX) ||
        typeof evaluation.canonicalMessage !== 'string' ||
        byteLength(evaluation.canonicalMessage) > MAX_INPUT_DIAGNOSTIC_MESSAGE_BYTES ||
        payload.message !== `[MediaSoupSender] ${evaluation.canonicalMessage}`
    ) {
        reasons.push('message');
    }
    if (evaluation.schemaVersion !== INPUT_DIAGNOSTIC_SCHEMA_VERSION) reasons.push('evaluation-schema-version');
    if (!INPUT_DIAGNOSTIC_CLASSIFICATIONS.includes(evaluation.classification)) reasons.push('classification');
    if (!Array.isArray(evaluation.reasons) || evaluation.reasons.some((reason) => typeof reason !== 'string')) {
        reasons.push('evaluation-reasons');
    }
    reasons.push(...validateEvaluationUtilityIdentity(evaluation.utilityIdentity));
    if (evaluation.nativeDiagnostic !== null) {
        reasons.push(...validateNativeDiagnostic(evaluation.nativeDiagnostic).reasons);
    }
    if (reasons.length === 0) {
        const expectedEvaluation = evaluateNativeSenderInputDiagnostic(evaluation.canonicalMessage, {
            nativeProducerId: evaluation.utilityIdentity.nativeProducerId,
            nativeSessionId: evaluation.utilityIdentity.nativeSessionId,
            utilityDiagnosticSequence: evaluation.utilityIdentity.utilityDiagnosticSequence,
            utilitySessionGeneration: evaluation.utilityIdentity.utilitySessionGeneration,
            utilityTransportGeneration: evaluation.utilityIdentity.utilityTransportGeneration
        });
        if (!isDeepStrictEqual(evaluation, expectedEvaluation)) reasons.push('evaluation-mismatch');
    }
    return { valid: reasons.length === 0, reasons };
}

function collectFaultReasons(diagnostic) {
    const reasons = [];
    if (diagnostic.queue.droppedFrames > 0 || diagnostic.queue.droppedBytes > 0) reasons.push('queue-drop');
    if (diagnostic.triggerTimeouts.beforeDelivery > 0 || diagnostic.triggerTimeouts.afterDelivery > 0) {
        reasons.push('trigger-timeout');
    }
    if (diagnostic.recovery.active || diagnostic.recovery.entries > 0) reasons.push('recovery');
    if (!diagnostic.readiness.producing || !diagnostic.readiness.streamReady || !diagnostic.readiness.transportReady) {
        reasons.push('lifecycle');
    }
    if (Object.values(diagnostic.faultCounters).some((value) => value > 0)) reasons.push('native-fault-counter');
    return reasons;
}

function evaluateNativeSenderInputDiagnostic(message, identity) {
    const canonicalMessage = canonicalizeNativeSenderInputDiagnosticMessage(message);
    if (canonicalMessage === null) return null;
    const parsed = parseNativeSenderInputDiagnostic(canonicalMessage);
    const normalizedIdentity = normalizeUtilityIdentity(identity);
    const identityReasons = validateUtilityIdentity(normalizedIdentity);
    const diagnostic = parsed.value;
    const reasons = [...parsed.reasons, ...identityReasons];
    if (diagnostic && parsed.reasons.length === 0) {
        if (diagnostic.nativeSessionId === null || normalizedIdentity.nativeSessionId === null) {
            reasons.push('native-session-missing');
        } else if (diagnostic.nativeSessionId !== normalizedIdentity.nativeSessionId) {
            reasons.push('native-session-mismatch');
        }
        if (diagnostic.nativeProducerId === null || normalizedIdentity.nativeProducerId === null) {
            reasons.push('native-producer-missing');
        } else if (diagnostic.nativeProducerId !== normalizedIdentity.nativeProducerId) {
            reasons.push('native-producer-mismatch');
        }
    }

    const hasExactDiagnosticIdentity = diagnostic !== null && reasons.length === 0;
    let classification = 'indeterminate';
    if (hasExactDiagnosticIdentity) {
        const faultReasons = collectFaultReasons(diagnostic);
        if (faultReasons.length > 0) {
            classification = 'fault';
            reasons.push(...faultReasons);
        } else {
            const clocksValid = diagnostic.clockEvidence.captureClockReason === 'valid' &&
                diagnostic.clockEvidence.wallClockReason === 'valid' &&
                diagnostic.clockEvidence.captureInvalidCount === 0 &&
                diagnostic.clockEvidence.captureResetCount === 0 &&
                diagnostic.clockEvidence.wallInvalidCount === 0 &&
                diagnostic.clockEvidence.wallResetCount === 0 &&
                diagnostic.triggerSample.captureTimestampUs !== null &&
                diagnostic.triggerSample.captureGapUs !== null &&
                diagnostic.triggerSample.wallArrivalUs !== null &&
                diagnostic.triggerSample.wallGapUs !== null;
            if (!clocksValid) {
                reasons.push('clock-evidence-invalid');
            } else if (
                diagnostic.triggerSample.wallGapUs > diagnostic.irregularThresholdUs ||
                diagnostic.maxWallSample.wallGapUs > diagnostic.irregularThresholdUs
            ) {
                classification = 'wall-starvation';
                reasons.push('paired-wall-gap-over-threshold');
            } else if (
                diagnostic.triggerSample.captureGapUs > diagnostic.irregularThresholdUs &&
                diagnostic.triggerSample.wallGapUs < diagnostic.irregularThresholdUs
            ) {
                classification = 'timestamp-discontinuity-candidate';
                reasons.push('paired-capture-gap-with-continuous-wall');
            } else {
                reasons.push('trigger-boundary-not-classifiable');
            }
        }
    }

    const correlationId = hasExactDiagnosticIdentity
        ? `${diagnostic.diagnosticId}:utility:${normalizedIdentity.utilitySessionGeneration}:${normalizedIdentity.utilityTransportGeneration}:${normalizedIdentity.utilityDiagnosticSequence}`
        : createIndeterminateCorrelationId(normalizedIdentity);
    return Object.freeze({
        schemaVersion: INPUT_DIAGNOSTIC_SCHEMA_VERSION,
        canonicalMessage,
        correlationId,
        structuredLevel: 'warn',
        classification,
        reasons: Object.freeze(reasons),
        utilityIdentity: normalizedIdentity,
        nativeDiagnostic: diagnostic && parsed.reasons.length === 0 ? diagnostic : null
    });
}

function createForwardedNativeSenderInputDiagnosticLogPayload(level, message, identity) {
    const isExactTaggedMessage = typeof message === 'string' && message.startsWith(INPUT_DIAGNOSTIC_TAG);
    const isDiagnosticAttempt = typeof message !== 'string' || message.toLowerCase().includes('[inputdiag');
    if (!isDiagnosticAttempt) return null;
    const normalizedIdentity = normalizeUtilityIdentity(identity);
    const evaluationMessage = level === 'warn' &&
        isExactTaggedMessage &&
        validateUtilityIdentity(identity).length === 0
        ? message
        : INVALID_INPUT_DIAGNOSTIC_MESSAGE;
    const nativeInputDiagnostic = evaluateNativeSenderInputDiagnostic(evaluationMessage, normalizedIdentity);
    const payload = {
        correlationId: nativeInputDiagnostic.correlationId,
        level: nativeInputDiagnostic.structuredLevel,
        message: `[MediaSoupSender] ${nativeInputDiagnostic.canonicalMessage}`,
        nativeInputDiagnostic,
        structuredLevel: nativeInputDiagnostic.structuredLevel
    };
    const validation = validateForwardedNativeSenderInputDiagnosticLogPayload(payload);
    if (!validation.valid) {
        throw new Error(`Native input diagnostic forwarding contract failed: ${validation.reasons.join(',')}`);
    }
    return payload;
}

module.exports = Object.freeze({
    INPUT_DIAGNOSTIC_CLASSIFICATIONS,
    INPUT_DIAGNOSTIC_SCHEMA_VERSION,
    INPUT_DIAGNOSTIC_TAG,
    MAX_INPUT_DIAGNOSTIC_CORRELATION_BYTES,
    MAX_INPUT_DIAGNOSTIC_MESSAGE_BYTES,
    MAX_NATIVE_IDENTITY_BYTES,
    canonicalizeNativeSenderInputDiagnosticMessage,
    createForwardedNativeSenderInputDiagnosticLogPayload,
    createNativeSenderInputDiagnosticId,
    evaluateNativeSenderInputDiagnostic,
    isForwardedNativeSenderInputDiagnosticLogPayloadCandidate,
    parseNativeSenderInputDiagnostic,
    validateForwardedNativeSenderInputDiagnosticLogPayload,
    validateNativeDiagnostic
});

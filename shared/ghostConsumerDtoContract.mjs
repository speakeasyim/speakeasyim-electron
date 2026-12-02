import { MEDIA_OPERATION_REFUSED_EVENT, decodeMediaOperationRefusalEnvelope, isMediaOperationRefusal, assertExactMediaOperationRefusal } from './mediaOperationRefusalContract.mjs';

import { RATE_LIMIT_EXCEEDED_CODE } from './rateLimitContract.mjs';
import { BAD_REQUEST_CODE, FORBIDDEN_CODE, INTERNAL_ERROR_CODE } from './requestRefusalContract.mjs';
import { assertDeclaredIdFields, parseUuidId, parseMediaRoomId, parsePeerId, parseGhostPeerId, parseBetterAuthId, parseSocketCallbackId, nullableId } from './idFamilyContract.mjs';
export const GHOST_CONSUMER_DTO_FIELDS = Object.freeze([
    'roomId',
    'consumerId',
    'producerId',
    'targetProducerId',
    'ghostPeerId',
    'peerId',
    'userId',
    'producerPeerName',
    'kind',
    'rtpParameters',
    'type',
    'availableVideoLayers',
    'appData',
    'producerPaused',
    'consumerPaused'
]);

export function assertExactGhostConsumerDTO(value, fieldName = 'GhostConsumerDTO') {
    assertDeclaredIdFields(value, { roomId: parseMediaRoomId, consumerId: parseUuidId, producerId: parseUuidId, targetProducerId: parseUuidId, ghostPeerId: parseGhostPeerId, peerId: parsePeerId, userId: nullableId(parseBetterAuthId) }, fieldName);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${fieldName} must be an object`);
    }
    const actual = Object.keys(value).sort();
    const expected = [...GHOST_CONSUMER_DTO_FIELDS].sort();
    if (actual.length !== expected.length || actual.some((field, index) => field !== expected[index])) {
        throw new TypeError(`${fieldName} has unexpected fields`);
    }
    if (!['audio', 'video'].includes(value.kind)) {
        throw new TypeError(`${fieldName}.kind must be audio or video`);
    }
    if (typeof value.consumerPaused !== 'boolean') {
        throw new TypeError(`${fieldName}.consumerPaused must be boolean`);
    }
    if (value.consumerPaused !== true) {
        throw new TypeError(`${fieldName}.consumerPaused must remain true until client transform attachment`);
    }
    if (value.kind === 'video') assertExactScreenShareVideoLayers(value.availableVideoLayers);
    return value;
}

export const WATCH_CLEANUP_FAILED_CODE = 'WATCH_CLEANUP_FAILED';

export const SCREEN_WATCH_REJECTION_CODES = Object.freeze([
    BAD_REQUEST_CODE, FORBIDDEN_CODE, 'WATCH_TARGET_INVALID', 'WATCH_TARGET_MISMATCH',
    'WATCH_CONNECTION_RETIRED', 'WATCH_CANCELLED', RATE_LIMIT_EXCEEDED_CODE,
    INTERNAL_ERROR_CODE, WATCH_CLEANUP_FAILED_CODE
]);

const WATCH_COMMON_FIELDS = ['version', 'outcome', 'roomId', 'producerId', 'connectionId'];
const WATCH_RESULT_FIELDS = {
    admitted: [...WATCH_COMMON_FIELDS, 'ghostPeerId', 'transport', 'routerRtpCapabilities'],
    rejected: [...WATCH_COMMON_FIELDS, 'code', 'disposal']
};

export const GHOST_WATCH_OPERATIONS = Object.freeze({
    connect: Object.freeze({
        request: 'connectGhostTransport', response: 'ghostTransportConnectResult', completed: 'connected',
        identity: Object.freeze(['roomId', 'ghostPeerId', 'targetProducerId', 'transportId'])
    }),
    resume: Object.freeze({
        request: 'resumeGhostConsumer', response: 'ghostConsumerResumeResult', completed: 'resumed',
        identity: Object.freeze(['roomId', 'ghostPeerId', 'targetProducerId', 'consumerId'])
    })
});

function assertWatchObject(value, fields, name) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${name} must be an object`);
    }
    const keys = Object.keys(value);
    if (keys.length !== fields.length || keys.some((key) => !fields.includes(key))) {
        throw new TypeError(`${name} has unexpected fields`);
    }
}


function freezeWatchValue(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        for (const child of Object.values(value)) freezeWatchValue(child);
        Object.freeze(value);
    }
    return value;
}

export function assertExactScreenWatchAdmissionResult(value) {
    if (isMediaOperationRefusal(value)) return assertExactMediaOperationRefusal(value);
    const fields = Object.hasOwn(WATCH_RESULT_FIELDS, value?.outcome) ? WATCH_RESULT_FIELDS[value.outcome] : null;
    if (!fields) throw new TypeError('Screen watch admission outcome is invalid');
    assertWatchObject(value, fields, 'Screen watch admission');
    if (value.version !== 1) throw new TypeError('Screen watch admission version is invalid');
    parseMediaRoomId(value.roomId);
    parseUuidId(value.producerId);
    parsePeerId(value.connectionId);
    if (value.outcome === 'rejected') {
        if (!SCREEN_WATCH_REJECTION_CODES.includes(value.code)) {
            throw new TypeError('Screen watch rejection code is invalid');
        }
        if (!['complete', 'failed'].includes(value.disposal)) throw new TypeError('Screen watch rejection disposal is invalid');
        return value;
    }
    parseGhostPeerId(value.ghostPeerId, 'ghostPeerId');
    assertWatchObject(value.transport, ['id', 'iceParameters', 'iceCandidates', 'dtlsParameters', 'roomId'], 'Screen watch transport');
    parseUuidId(value.transport.id, 'transport.id');
    if (value.transport.roomId !== value.roomId) throw new TypeError('Screen watch transport room mismatch');
    for (const key of ['iceParameters', 'dtlsParameters']) {
        if (!value.transport[key] || typeof value.transport[key] !== 'object' || Array.isArray(value.transport[key])) {
            throw new TypeError(`Screen watch transport.${key} must be an object`);
        }
    }
    if (!Array.isArray(value.transport.iceCandidates) || value.transport.iceCandidates.some(candidate => {
        if (candidate === null) return true;
        return typeof candidate !== 'object' || Array.isArray(candidate);
    })) throw new TypeError('Screen watch transport.iceCandidates must be an object array');
    if (!value.routerRtpCapabilities || typeof value.routerRtpCapabilities !== 'object' || Array.isArray(value.routerRtpCapabilities)) {
        throw new TypeError('Screen watch routerRtpCapabilities must be an object');
    }
    return value;
}

export function decodeScreenWatchAdmissionEnvelope(envelope, expected) {
    if (!Number.isSafeInteger(expected?.connectionGeneration) || expected.connectionGeneration < 0) {
        throw new TypeError('Screen watch captured connection generation is invalid');
    }
    parseSocketCallbackId(envelope?.id, 'Screen watch request id');
    if (envelope.event === MEDIA_OPERATION_REFUSED_EVENT) {
        assertWatchObject(envelope, ['event', 'id', 'data'], 'Screen watch envelope');
        return Object.freeze({ requestId: envelope.id, connectionGeneration: expected.connectionGeneration,
            result: decodeMediaOperationRefusalEnvelope(envelope, 'watchScreenShare', expected) });
    }
    const rejected = envelope.event === 'error';
    assertWatchObject(envelope, rejected ? ['event', 'id', 'error'] : ['event', 'id', 'data'], 'Screen watch envelope');
    if (!rejected && envelope.event !== 'screenShareWatchResult') {
        throw new TypeError('Screen watch response event is invalid');
    }
    const result = assertExactScreenWatchAdmissionResult(rejected ? envelope.error?.details : envelope.data);
    if (result.roomId !== expected.roomId || result.producerId !== expected.producerId) {
        throw new TypeError('Screen watch response target mismatch');
    }
    if (rejected) {
        assertWatchObject(envelope.error, ['code', 'message', 'details'], 'Screen watch error');
        if (typeof envelope.error.message !== 'string') throw new TypeError('Screen watch error message must be a string');
        if (result.outcome !== 'rejected' || envelope.error.code !== result.code) {
            throw new TypeError('Screen watch rejection envelope mismatch');
        }
        const error = new Error(envelope.error.message);
        error.code = result.code;
        error.details = freezeWatchValue(result);
        error.envelope = envelope;
        throw error;
    }
    if (result.outcome === 'rejected') throw new TypeError('Screen watch rejection requires an error envelope');
    return Object.freeze({
        requestId: envelope.id,
        connectionGeneration: expected.connectionGeneration,
        result: freezeWatchValue(result)
    });
}

export function assertExactScreenWatchStopRequest(value) {
    assertWatchObject(value, ['roomId', 'producerId', 'watchRequestId', 'ghostPeerId'], 'Screen watch stop request');
    assertDeclaredIdFields(value, { roomId: parseMediaRoomId, producerId: parseUuidId, watchRequestId: parseSocketCallbackId, ghostPeerId: nullableId(parseGhostPeerId) }, 'Screen watch stop');
    return value;
}

export function assertExactScreenWatchStopResult(value) {
    assertWatchObject(value, ['roomId', 'producerId', 'watchRequestId', 'ghostPeerId', 'outcome'], 'Screen watch stop result');
    assertDeclaredIdFields(value, { roomId: parseMediaRoomId, producerId: parseUuidId, watchRequestId: parseSocketCallbackId, ghostPeerId: nullableId(parseGhostPeerId) }, 'Screen watch stop');
    if (!['stopped', 'already-retired', 'superseded'].includes(value.outcome)) {
        throw new TypeError('Screen watch stop outcome is invalid');
    }
    return value;
}

export function createGhostWatchOperationResult(operation, identity, outcome) {
    return assertExactGhostWatchOperationResult(operation, { ...identity, outcome });
}

export function assertExactGhostWatchOperationResult(operation, value) {
    if (!Object.hasOwn(GHOST_WATCH_OPERATIONS, operation)) throw new TypeError('Ghost watch operation is invalid');
    const { completed, identity } = GHOST_WATCH_OPERATIONS[operation];
    assertWatchObject(value, [...identity, 'outcome'], `Ghost ${operation} result`);
    assertDeclaredIdFields(value, { roomId: parseMediaRoomId, ghostPeerId: parseGhostPeerId, targetProducerId: parseUuidId, transportId: parseUuidId, consumerId: parseUuidId }, `Ghost ${operation} result`);
    if (value.outcome !== completed) throw new TypeError(`Ghost ${operation} outcome is invalid`);
    return value;
}

export function ghostWatchOperationForRequest(eventName) {
    return Object.keys(GHOST_WATCH_OPERATIONS).find((operation) => GHOST_WATCH_OPERATIONS[operation].request === eventName) ?? null;
}

export function decodeGhostWatchOperationEnvelope(operation, envelope, request) {
    if (envelope?.event === MEDIA_OPERATION_REFUSED_EVENT) return decodeMediaOperationRefusalEnvelope(envelope, GHOST_WATCH_OPERATIONS[operation].request, request);
    const result = assertExactGhostWatchOperationResult(operation, envelope?.data);
    if (envelope.event !== GHOST_WATCH_OPERATIONS[operation].response
        || GHOST_WATCH_OPERATIONS[operation].identity.some((key) => result[key] !== request[key])) {
        throw new TypeError(`Ghost ${operation} result identity is invalid`);
    }
    return result;
}

function isMonotonicPositiveLayerRate(rates, index) {
    const rate = rates[index];
    if (!Number.isFinite(rate)) return false;
    if (rate <= 0) return false;
    if (index > 0 && rate < rates[index - 1]) return false;
    return true;
}

function isValidTemporalLayerCount(count, temporalLayers) {
    if (!Number.isSafeInteger(count)) return false;
    if (count < 1) return false;
    if (count > temporalLayers) return false;
    return true;
}

export function assertExactScreenShareVideoLayers(value) {
    assertWatchObject(value, ['spatialLayers', 'temporalLayers', 'temporalLayerCounts', 'configuredMaxFpsBySpatialLayer'], 'Screen share video layers');
    const { spatialLayers, temporalLayers, temporalLayerCounts, configuredMaxFpsBySpatialLayer: rates } = value;
    if (!Number.isSafeInteger(spatialLayers) || spatialLayers < 1 || spatialLayers > 8
        || !Number.isSafeInteger(temporalLayers) || temporalLayers < 1 || temporalLayers > 3) {
        throw new TypeError('Screen share layer counts are invalid');
    }
    if (!Array.isArray(temporalLayerCounts) || temporalLayerCounts.length !== spatialLayers
        || temporalLayerCounts.some(count => !isValidTemporalLayerCount(count, temporalLayers))
        || Math.max(...temporalLayerCounts) !== temporalLayers) {
        throw new TypeError('Screen share temporal layer counts disagree');
    }
    if (!Array.isArray(rates) || rates.length !== spatialLayers || rates.some((rate, index) => !isMonotonicPositiveLayerRate(rates, index))) {
        throw new TypeError('Screen share configured rates must be positive, ordered, and match spatial layers');
    }
    return value;
}

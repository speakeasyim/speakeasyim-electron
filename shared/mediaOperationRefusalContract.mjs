import { parseMediaRoomId, parseUuidId, parseGhostPeerId, parseSocketCallbackId, parseNativeMediaRequestId, nullableId } from './idFamilyContract.mjs';

export const MEDIA_OPERATION_REFUSED_EVENT = 'mediaOperationRefused';
export const MEDIA_OPERATION_REFUSAL_FIELDS = Object.freeze(['version', 'outcome', 'operation', 'identity', 'reason', 'retryAfterMs']);

export const ROOM_MEMBER_REMOVED_REFUSAL_REASON = 'room_member_removed';
export const ROOM_MEMBER_REMOVED_MEDIA_MESSAGE = 'You were removed from this room. Ask a room admin to add you back.';
const commonReasons = ['access-denied', ROOM_MEMBER_REMOVED_REFUSAL_REASON, 'target-unavailable', 'rate-limited'];
const operation = (identity, idFields, reasons = []) => Object.freeze({ identity: Object.freeze(identity), idFields: Object.freeze(idFields), reasons: Object.freeze([...commonReasons, ...reasons]) });

export const MEDIA_REFUSAL_OPERATIONS = Object.freeze({
    watchScreenShare: operation(['roomId', 'producerId', 'watcherDeviceId'], { roomId: parseMediaRoomId, producerId: parseUuidId, watcherDeviceId: parseUuidId }, ['superseded', 'connection-retired', 'capacity-reached', 'unsupported-capability']),
    connectGhostTransport: operation(['roomId', 'ghostPeerId', 'targetProducerId', 'transportId'], { roomId: parseMediaRoomId, ghostPeerId: parseGhostPeerId, targetProducerId: parseUuidId, transportId: parseUuidId }, ['connection-retired']),
    resumeGhostConsumer: operation(['roomId', 'ghostPeerId', 'targetProducerId', 'consumerId'], { roomId: parseMediaRoomId, ghostPeerId: parseGhostPeerId, targetProducerId: parseUuidId, consumerId: parseUuidId }, ['connection-retired', 'consumer-unavailable']),
    stopWatchingScreen: operation(['roomId', 'producerId', 'watchRequestId', 'ghostPeerId'], { roomId: parseMediaRoomId, producerId: parseUuidId, watchRequestId: parseSocketCallbackId, ghostPeerId: nullableId(parseGhostPeerId) }),
    getRtpCapabilities: operation(['roomId'], { roomId: parseMediaRoomId }, ['media-not-applicable']),
    createWebRtcTransport: operation(['roomId'], { roomId: parseMediaRoomId }, ['media-not-applicable', 'capacity-reached']),
    connectWebRtcTransport: operation(['roomId', 'transportId'], { roomId: parseMediaRoomId, transportId: parseUuidId }, ['media-not-applicable']),
    produce: operation(['roomId', 'transportId', 'kind'], { roomId: parseMediaRoomId, transportId: parseUuidId }, ['media-not-applicable', 'unsupported-capability', 'unsupported-client', 'publisher-active', 'publication-authority-retired']),
    closeProducer: operation(['producerId'], { producerId: parseUuidId }),
    closeConsumer: operation(['consumerId'], { consumerId: parseUuidId }),
    closeWebRtcTransport: operation(['transportId'], { transportId: parseUuidId }),
    closePeer: operation(['roomId'], { roomId: parseMediaRoomId }),
    pauseProducer: operation(['roomId', 'producerId'], { roomId: parseMediaRoomId, producerId: parseUuidId }),
    resumeProducer: operation(['roomId', 'producerId'], { roomId: parseMediaRoomId, producerId: parseUuidId }),
    pauseConsumer: operation(['roomId', 'consumerId'], { roomId: parseMediaRoomId, consumerId: parseUuidId }),
    resumeConsumer: operation(['roomId', 'consumerId'], { roomId: parseMediaRoomId, consumerId: parseUuidId }),
    getProducerStats: operation(['producerId'], { producerId: parseUuidId }),
    getTransportStats: operation(['transportId'], { transportId: parseUuidId }),
    getConsumerStats: operation(['consumerId'], { consumerId: parseUuidId }),
    setConsumerPreferredLayers: operation(['roomId', 'consumerId'], { roomId: parseMediaRoomId, consumerId: parseUuidId }),
    requestConsumerKeyFrame: operation(['roomId', 'consumerId'], { roomId: parseMediaRoomId, consumerId: parseUuidId }),
    restartIce: operation(['transportId'], { transportId: parseUuidId }),
    updateScreenShareLifecycle: operation(['roomId', 'producerId'], { roomId: parseMediaRoomId, producerId: parseUuidId })
});

function exact(value, fields, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).length !== fields.length || Object.keys(value).some(key => !fields.includes(key))) {
        throw new TypeError(`${label} has unexpected fields`);
    }
}

export function assertExactMediaOperationRefusal(value) {
    exact(value, MEDIA_OPERATION_REFUSAL_FIELDS, 'Media operation refusal');
    const definition = Object.hasOwn(MEDIA_REFUSAL_OPERATIONS, value.operation) ? MEDIA_REFUSAL_OPERATIONS[value.operation] : null;
    if (!definition || value.version !== 1 || value.outcome !== 'refused' || !definition.reasons.includes(value.reason)) {
        throw new TypeError('Media operation refusal outcome is invalid');
    }
    exact(value.identity, definition.identity, 'Media operation refusal identity');
    for (const [field, parser] of Object.entries(definition.idFields)) {
        parser(value.identity[field], `Media operation refusal identity.${field}`);
    }
    if (value.operation === 'produce' && !['audio', 'video'].includes(value.identity.kind)) throw new TypeError('Media operation refusal kind is invalid');
    if (value.reason === 'rate-limited' ? !Number.isSafeInteger(value.retryAfterMs) || value.retryAfterMs < 0 : value.retryAfterMs !== null) {
        throw new TypeError('Media operation refusal retry delay is invalid');
    }
    Object.freeze(value.identity);
    return Object.freeze(value);
}

export function createMediaOperationRefusal(operationName, request, reason, retryAfterMs = null) {
    const definition = MEDIA_REFUSAL_OPERATIONS[operationName];
    if (!definition) throw new TypeError('Media operation refusal operation is invalid');
    const identity = Object.fromEntries(definition.identity.map(key => [key, request[key]]));
    return assertExactMediaOperationRefusal({ version: 1, outcome: 'refused', operation: operationName, identity, reason, retryAfterMs });
}

export function isMediaOperationRefusal(value) {
    return value?.outcome === 'refused' && value?.version === 1 && Object.hasOwn(MEDIA_REFUSAL_OPERATIONS, value?.operation);
}

export function decodeMediaOperationRefusalEnvelope(envelope, operationName, request) {
    if (envelope?.event !== MEDIA_OPERATION_REFUSED_EVENT) throw new TypeError('Media operation refusal event is invalid');
    const result = assertExactMediaOperationRefusal(envelope.data);
    if (result.operation !== operationName || MEDIA_REFUSAL_OPERATIONS[operationName].identity.some(key => result.identity[key] !== request[key])) {
        throw new TypeError('Media operation refusal request identity mismatch');
    }
    return result;
}

export function mediaRefusalMessage(result) {
    assertExactMediaOperationRefusal(result);
    const messages = {
        'access-denied': 'You no longer have access to this media.',
        [ROOM_MEMBER_REMOVED_REFUSAL_REASON]: ROOM_MEMBER_REMOVED_MEDIA_MESSAGE,
        'target-unavailable': 'This media is no longer available.',
        'consumer-unavailable': 'The shared audio is no longer available.',
        'superseded': 'This request was replaced.',
        'connection-retired': 'The connection has ended.',
        'rate-limited': 'Too many media requests. Try again shortly.',
        'media-not-applicable': 'This room does not support media.',
        'unsupported-capability': 'This media format is not supported.',
        'unsupported-client': 'This client cannot publish this media.',
        'capacity-reached': 'The media capacity has been reached.',
        'publisher-active': 'A publication is already active.',
        'publication-authority-retired': 'The publication authority has ended.'
    };
    return messages[result.reason];
}

export function assertNativeMediaSignalingResult(value, operationName) {
    if (!value || typeof value.ok !== 'boolean' || !['produce', 'connectWebRtcTransport'].includes(operationName)) {
        throw new TypeError('Native media signaling outcome is invalid');
    }
    const fields = ['ok', 'requestId', ...(operationName === 'produce' ? ['kind'] : []),
        ...(value.ok ? operationName === 'produce' ? ['producerId'] : [] : Object.hasOwn(value, 'refusal') ? ['refusal'] : ['error'])];
    exact(value, fields, 'Native media signaling result');
    parseNativeMediaRequestId(value.requestId, 'Native media signaling requestId');
    if (value.ok && operationName === 'produce') parseUuidId(value.producerId, 'Native media signaling producerId');
    if (operationName === 'produce' && !['audio', 'video'].includes(value.kind)) throw new TypeError('Native media signaling kind is invalid');
    if (!value.ok) {
        if (value.refusal) {
            assertExactMediaOperationRefusal(value.refusal);
            if (value.refusal.operation !== operationName || (operationName === 'produce' && value.refusal.identity.kind !== value.kind)) {
                throw new TypeError('Native media signaling refusal identity mismatch');
            }
        } else if (typeof value.error !== 'string' || !value.error || new TextEncoder().encode(value.error).byteLength > 512) {
            throw new TypeError('Native media signaling error is invalid');
        }
    }
    return value;
}

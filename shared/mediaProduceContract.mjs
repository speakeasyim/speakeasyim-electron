import { MEDIA_PRODUCER_BINDING_FIELDS } from './mediaE2eeContract.mjs';
import { MEDIA_OPERATION_REFUSED_EVENT, decodeMediaOperationRefusalEnvelope } from './mediaOperationRefusalContract.mjs';

import { parseUuidId } from './idFamilyContract.mjs';
export const PRODUCED_EVENT = 'produced';
export const PRODUCED_FIELDS = Object.freeze(['id', 'screenSharePolicy']);
export const SCREEN_SHARE_POLICY_FIELDS = Object.freeze([
    'enabled', 'configuredCapBitrateBps', 'effectiveCapBitrateBps', 'clamped',
    'clampedEncodingCount', 'clampedCodecParameterCount', 'requestedMaxBitrateBps', 'warning'
]);

function assertExactFields(value, fields, label, required = fields) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
    const keys = Object.keys(value);
    if (keys.some((key) => !fields.includes(key)) || required.some((key) => !keys.includes(key))) {
        throw new TypeError(`${label} has unexpected fields`);
    }
}

function isNullableNonNegativeNumber(value) {
    return value === null || (Number.isFinite(value) && value >= 0);
}

export function assertExactScreenSharePolicy(value, label = 'ScreenSharePolicy') {
    assertExactFields(value, SCREEN_SHARE_POLICY_FIELDS, label);
    if (typeof value.enabled !== 'boolean' || typeof value.clamped !== 'boolean' || typeof value.warning !== 'string') {
        throw new TypeError(`${label} flags are invalid`);
    }
    for (const field of ['configuredCapBitrateBps', 'clampedEncodingCount', 'clampedCodecParameterCount']) {
        if (!Number.isFinite(value[field]) || value[field] < 0) throw new TypeError(`${label}.${field} must be a non-negative number`);
    }
    for (const field of ['effectiveCapBitrateBps', 'requestedMaxBitrateBps']) {
        if (!isNullableNonNegativeNumber(value[field])) throw new TypeError(`${label}.${field} must be a non-negative number or null`);
    }
    return value;
}

export function assertExactProducedResult(value, label = 'ProducedResult') {
    assertExactFields(value, PRODUCED_FIELDS, label, ['id']);
    parseUuidId(value.id, `${label}.id`);
    if (typeof value.id !== 'string' || !value.id || value.id.trim() !== value.id) {
        throw new TypeError(`${label}.id must be a canonical non-empty string`);
    }
    if (Object.hasOwn(value, 'screenSharePolicy')) assertExactScreenSharePolicy(value.screenSharePolicy, `${label}.screenSharePolicy`);
    return value;
}

export function decodeProduceAnswerEnvelope(envelope, request) {
    if (envelope?.event === MEDIA_OPERATION_REFUSED_EVENT) return decodeMediaOperationRefusalEnvelope(envelope, 'produce', request);
    if (envelope?.event !== PRODUCED_EVENT) throw new TypeError(`Produce answer event ${envelope?.event} is invalid`);
    return assertExactProducedResult(envelope.data);
}

export const MEDIA_PUBLIC_APP_DATA_FIELDS = Object.freeze(['share', 'userId', 'displayName', 'producerType', 'videoLayerCapabilities', 'peerId', ...MEDIA_PRODUCER_BINDING_FIELDS]);

export function projectPublicProducerAppData(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Producer appData must be an object');
    const result = Object.fromEntries(MEDIA_PUBLIC_APP_DATA_FIELDS.filter(field => Object.hasOwn(value, field)).map(field => [field, value[field]]));
    return JSON.parse(JSON.stringify(result));
}

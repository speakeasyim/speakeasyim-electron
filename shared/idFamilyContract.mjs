import { RECOVERY_OPAQUE_CREDENTIAL_IDENTIFIER_BYTES } from './e2eeRecoveryBinaryContract.mjs';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const BETTER_AUTH_ID = /^[A-Za-z0-9]{32}$/u;
const NATIVE_MEDIA_REQUEST_ID = /^native-media-(0|-?[1-9][0-9]{0,18})-([1-9][0-9]{0,19})$/u;

function exactString(value, pattern, label, family) {
    if (typeof value !== 'string' || value.trim() !== value || !pattern.test(value)) {
        throw new TypeError(`${label} must be a canonical ${family}`);
    }
    return value;
}

export function isUuidId(value) {
    return typeof value === 'string' && UUID_V4.test(value);
}

export function isBetterAuthId(value) {
    return typeof value === 'string' && BETTER_AUTH_ID.test(value);
}

export function isSequenceIdText(value) {
    return typeof value === 'string' && /^[1-9][0-9]*$/u.test(value) && Number.isSafeInteger(Number(value));
}

export function parseUuidId(value, label = 'UUID ID') {
    return exactString(value, UUID_V4, label, 'UUID v4');
}

export function parseCallRoomId(value, label = 'call SFU room ID') {
    const prefix = 'conversation-call-';
    if (typeof value !== 'string' || !value.startsWith(prefix)) throw new TypeError(`${label} must be a canonical call SFU room ID`);
    parseUuidId(value.slice(prefix.length), label);
    return value;
}

export function parseMediaRoomId(value, label = 'media room ID') {
    return typeof value === 'string' && value.startsWith('conversation-call-')
        ? parseCallRoomId(value, label)
        : parseUuidId(value, label);
}

export function parseRegistrationId(value, label = 'registration ID') {
    if (value !== '1') throw new TypeError(`${label} must equal 1`);
    return value;
}

export function parseBetterAuthId(value, label = 'Better-Auth ID') {
    return exactString(value, BETTER_AUTH_ID, label, 'Better-Auth ID');
}

export function parseSocialProviderId(value, label = 'social provider ID') {
    return exactString(value, /^[a-z0-9][a-z0-9._-]{0,63}$/u, label, 'social provider slug');
}

export function parseServerProfileId(value, label = 'server profile ID') {
    return exactString(value, /^speakeasy-e2ee-server-[0-9a-f]{32}$/u, label, 'server profile ID');
}

export function parsePeerId(value, label = 'peer ID') {
    if (typeof value !== 'string' || !value.startsWith('peer_')) throw new TypeError(`${label} must be a canonical peer ID`);
    parseUuidId(value.slice(5), label);
    return value;
}

export function parseGhostPeerId(value, label = 'ghost peer ID') {
    if (typeof value !== 'string' || !value.startsWith('ghost_') || value[38] !== '_') throw new TypeError(`${label} must be a canonical ghost peer ID`);
    parseBetterAuthId(value.slice(6, 38), label);
    parseUuidId(value.slice(39), label);
    return value;
}

export function parseRuntimePeerId(value, label = 'runtime peer ID') {
    return typeof value === 'string' && value.startsWith('ghost_') ? parseGhostPeerId(value, label) : parsePeerId(value, label);
}

export function parseSocketCallbackId(value, label = 'socket callback ID') {
    if (typeof value !== 'string' || !value.startsWith('transaction-')) throw new TypeError(`${label} must be a canonical socket callback ID`);
    parseUuidId(value.slice(12), label);
    return value;
}

export function parseNativeMediaRequestId(value, label = 'native media request ID') {
    exactString(value, NATIVE_MEDIA_REQUEST_ID, label, 'native media request ID');
    const [, epoch, sequence] = value.match(NATIVE_MEDIA_REQUEST_ID);
    if (BigInt(epoch) < -(2n ** 63n) || BigInt(epoch) > 2n ** 63n - 1n || BigInt(sequence) > 2n ** 64n - 1n) {
        throw new TypeError(`${label} exceeds the native integer range`);
    }
    return value;
}

export function parseSequenceId(value, label = 'sequence ID') {
    if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`${label} must be a positive safe integer ID`);
    return value;
}

export function parseIndexId(value, label = 'index ID') {
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${label} must be a non-negative safe integer index ID`);
    return value;
}

export function parseIndexIdText(value, label = 'index ID parameter') {
    exactString(value, /^(?:0|[1-9][0-9]*)$/u, label, 'decimal index ID');
    if (!Number.isSafeInteger(Number(value))) throw new TypeError(`${label} exceeds the safe integer range`);
    return value;
}

export function parseSequenceIdText(value, label = 'sequence ID parameter') {
    exactString(value, /^[1-9][0-9]*$/u, label, 'decimal sequence ID');
    if (!Number.isSafeInteger(Number(value))) throw new TypeError(`${label} exceeds the safe integer range`);
    return value;
}

export function parseMessageAttachmentId(value, label = 'message attachment ID') {
    return typeof value === 'string' && UUID_V4.test(value)
        ? parseUuidId(value, label)
        : parseSequenceIdText(value, label);
}

export function parseChatMessageId(value, label = 'chat message ID') {
    if (typeof value === 'string' && value.startsWith('security:')) {
        const parts = value.split(':');
        if (parts.length === 2) parseUuidId(parts[1], label);
        else throw new TypeError(`${label} must be a canonical security notice message ID`);
        return value;
    }
    return parseSequenceIdText(value, label);
}

function exactBase64UrlId(value, minBytes, maxBytes, label) {
    exactString(value, /^[A-Za-z0-9_-]+$/u, label, 'base64url ID');
    const remainder = value.length % 4;
    const bytes = Math.floor(value.length * 3 / 4);
    if (bytes < minBytes || bytes > maxBytes || remainder === 1
        || (remainder === 2 && !/^[AQgw]$/u.test(value.at(-1)))
        || (remainder === 3 && !/^[AEIMQUYcgkosw048]$/u.test(value.at(-1)))) {
        throw new TypeError(`${label} must be a canonical base64url ID of ${minBytes} to ${maxBytes} bytes`);
    }
    return value;
}

export function parseBase64UrlId(value, label = 'binary ID') {
    return exactBase64UrlId(value, 32, 32, label);
}

export function parseOpaqueCredentialId(value, label = 'OPAQUE credential ID') {
    const { minBytes, maxBytes } = RECOVERY_OPAQUE_CREDENTIAL_IDENTIFIER_BYTES;
    return exactBase64UrlId(value, minBytes, maxBytes, label);
}

export function parseOpaqueId(value, label = 'opaque ID') {
    if (typeof value !== 'string' || value.length === 0 || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) throw new TypeError(`${label} must be a canonical opaque ID`);
    return value;
}

const compositeIdFields = new WeakMap();
const idParserDescriptions = new WeakMap();

export function getIdParserName(parser) {
    return idParserDescriptions.get(parser) ?? parser.name;
}

export function declareCompositeIdFields(parser, fields) {
    compositeIdFields.set(parser, Object.freeze(fields));
    return parser;
}

export function getCompositeIdFields(parser) {
    return compositeIdFields.get(parser);
}

export function nullableId(parser) {
    const nullable = (value, label) => value === null ? null : parser(value, label);
    idParserDescriptions.set(nullable, `nullableId(${getIdParserName(parser)})`);
    if (getCompositeIdFields(parser)) declareCompositeIdFields(nullable, getCompositeIdFields(parser));
    return nullable;
}

export function arrayOfIds(parser) {
    const arrayParser = (value, label) => {
        if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
        value.forEach((id, index) => parser(id, `${label}[${index}]`));
        return value;
    };
    declareCompositeIdFields(arrayParser, { '*': parser });
    idParserDescriptions.set(arrayParser, `arrayOfIds(${getIdParserName(parser)})`);
    return arrayParser;
}

export function objectKeysOfIds(parser) {
    return (value, label) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} must be an identity-keyed object`);
        Object.keys(value).forEach(key => parser(key, `${label} key`));
        return value;
    };
}

export function assertDeclaredIdFields(value, fields, label) {
    function visit(current, path, parser, location) {
        if (current === undefined || current === null) return;
        if (path.length === 0) return parser(current, location);
        const [field, ...rest] = path;
        if (field === '*') {
            if (!Array.isArray(current)) throw new TypeError(`${location} must be an array`);
            current.forEach((entry, index) => visit(entry, rest, parser, `${location}[${index}]`));
        } else {
            if (typeof current !== 'object' || Array.isArray(current)) throw new TypeError(`${location} must be an object`);
            const next = current[field];
            if (rest.length === 0 && Object.hasOwn(current, field)) parser(next, `${location}.${field}`);
            else visit(next, rest, parser, `${location}.${field}`);
        }
    }
    for (const [path, parser] of Object.entries(fields)) visit(value, path.split('.'), parser, label);
    return value;
}

import { parseUuidId, parseServerProfileId, parseBase64UrlId } from '../../../shared/idFamilyContract.mjs';
import {
    MEDIA_E2EE_VERSION,
    MEDIA_PRODUCER_BINDING_FIELDS
} from '../../../shared/mediaE2eeContract.mjs';

export { MEDIA_E2EE_VERSION };
export const SUPPORTED_MEDIA_CODECS = new Set([
    'audio/opus',
    'video/av1',
    'video/h264',
    'video/vp8',
    'video/vp9'
]);

const MEDIA_SURFACE_TYPES = new Set(['room_media', 'screen_share']);

export function isPlainObject(value) {
    return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

export function requirePlainObject(value, fieldName) {
    if (!isPlainObject(value)) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} must be an object`);
    }
    return value;
}

export function requireString(value, fieldName) {
    if (typeof value !== 'string') {
        throw new Error(`[MediaEncryptionManager] ${fieldName} is required`);
    }
    const normalized = value;
    if (!normalized) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} is required`);
    }
    return normalized;
}

export function requireSafeInteger(value, fieldName, min = 0) {
    if (!Number.isSafeInteger(value) || value < min) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} must be a safe integer`);
    }
    return value;
}

export function requireSurfaceType(value, fieldName) {
    const normalized = requireString(value, fieldName);
    if (!MEDIA_SURFACE_TYPES.has(normalized)) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} is not supported`);
    }
    return normalized;
}

export function requireExactObjectKeys(value, expectedKeys, fieldName) {
    requirePlainObject(value, fieldName);
    const actualKeys = Object.keys(value).sort();
    const sortedExpectedKeys = [...expectedKeys].sort();
    if (
        actualKeys.length !== sortedExpectedKeys.length ||
        actualKeys.some((key, index) => key !== sortedExpectedKeys[index])
    ) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} has an invalid shape`);
    }
}

export function requireExactApiInput(value, expectedKeys, fieldName) {
    requireExactObjectKeys(value, expectedKeys, fieldName);
    return value;
}

function codecMimeType(codec, kind) {
    if (typeof codec === 'string') {
        return codec.trim().toLowerCase();
    }
    if (isPlainObject(codec) && typeof codec.mimeType === 'string') {
        return codec.mimeType.trim().toLowerCase();
    }
    if (kind === 'audio') {
        return 'audio/opus';
    }
    throw new Error('[MediaEncryptionManager] video codec is required before encrypted media is produced');
}

export function requireSupportedCodec({ codec, kind }) {
    const normalized = codecMimeType(codec, kind);
    if (!SUPPORTED_MEDIA_CODECS.has(normalized)) {
        throw new Error(`[MediaEncryptionManager] unsupported encrypted media codec: ${normalized}`);
    }
    if (kind === 'audio' && normalized !== 'audio/opus') {
        throw new Error('[MediaEncryptionManager] encrypted audio requires Opus');
    }
    if (kind === 'video' && !normalized.startsWith('video/')) {
        throw new Error('[MediaEncryptionManager] encrypted video requires a video codec');
    }
    return normalized;
}

export function normalizeMediaMetadata(metadata, fieldName = 'media metadata') {
    requireExactObjectKeys(metadata, MEDIA_PRODUCER_BINDING_FIELDS, fieldName);
    const normalized = Object.freeze({
        version: requireString(metadata.version, `${fieldName}.version`),
        serverProfileId: parseServerProfileId(metadata.serverProfileId, `${fieldName}.serverProfileId`),
        roomId: parseUuidId(metadata.roomId, `${fieldName}.roomId`),
        roomIncarnationId: parseUuidId(metadata.roomIncarnationId, `${fieldName}.roomIncarnationId`),
        mlsGroupId: parseBase64UrlId(metadata.mlsGroupId, `${fieldName}.mlsGroupId`),
        mediaSurfaceType: requireSurfaceType(metadata.mediaSurfaceType, `${fieldName}.mediaSurfaceType`),
        mediaSurfaceId: parseUuidId(metadata.mediaSurfaceId, `${fieldName}.mediaSurfaceId`),
        senderDeviceId: parseUuidId(metadata.senderDeviceId, `${fieldName}.senderDeviceId`),
        mediaStreamId: parseUuidId(metadata.mediaStreamId, `${fieldName}.mediaStreamId`),
        kind: requireString(metadata.kind, `${fieldName}.kind`),
        codec: requireSupportedCodec({ codec: metadata.codec, kind: metadata.kind }),
        frameKeyPublicKey: requireString(metadata.frameKeyPublicKey, `${fieldName}.frameKeyPublicKey`),
        frameKeyCertificate: requireString(metadata.frameKeyCertificate, `${fieldName}.frameKeyCertificate`)
    });
    if (normalized.version !== MEDIA_E2EE_VERSION) {
        throw new Error('[MediaEncryptionManager] media metadata version is not supported');
    }
    return normalized;
}

export function extractMediaMetadataFromAppData(appData, fieldName = 'appData') {
    requirePlainObject(appData, fieldName);
    return normalizeMediaMetadata(Object.fromEntries(
        MEDIA_PRODUCER_BINDING_FIELDS.map((key) => [key, appData[key]])
    ), `${fieldName} media metadata`);
}

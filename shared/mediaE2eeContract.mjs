export const MEDIA_E2EE_VERSION = 'speakeasy-media-e2ee-v4';
export const MEDIA_FRAME_MAGIC = Object.freeze([0x53, 0x45, 0x4d, 0x33]);
export const MEDIA_FRAME_HEADER_LENGTH = 16;
export const MEDIA_FRAME_AUTH_TAG_LENGTH = 16;
export const MEDIA_FRAME_SIGNATURE_LENGTH = 64;
export const MEDIA_H264_SIGNATURE_WIRE_LENGTH = 2 * MEDIA_FRAME_SIGNATURE_LENGTH;
export const MEDIA_H264_MINIMUM_CRYPTO_OVERHEAD_BYTES = MEDIA_FRAME_HEADER_LENGTH + MEDIA_FRAME_AUTH_TAG_LENGTH + MEDIA_H264_SIGNATURE_WIRE_LENGTH;
export const MEDIA_FRAME_DIGEST_ALGORITHM = 'SHA-256';
export const MEDIA_FRAME_DIGEST_LENGTH = 32;
export const MEDIA_FRAME_DIGEST_FRAME_TYPE = 'frame-digest';
export const MEDIA_H264_MAX_NAL_SEGMENTS = 128;
export const MEDIA_REPLAY_WINDOW_SIZE = 128;

export const MEDIA_PRODUCER_BINDING_FIELDS = Object.freeze([
    'codec',
    'frameKeyCertificate',
    'frameKeyPublicKey',
    'kind',
    'mediaStreamId',
    'mediaSurfaceId',
    'mediaSurfaceType',
    'mlsGroupId',
    'roomId',
    'roomIncarnationId',
    'senderDeviceId',
    'serverProfileId',
    'version'
]);

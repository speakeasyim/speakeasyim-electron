const AUDIO_SIGNATURES = Object.freeze([
    { mime: 'audio/mpeg', checks: Object.freeze([
        { offset: 0, bytes: Object.freeze([0xFF, 0xFB]) },
        { offset: 0, bytes: Object.freeze([0xFF, 0xF3]) },
        { offset: 0, bytes: Object.freeze([0xFF, 0xF2]) },
        { offset: 0, bytes: Object.freeze([0x49, 0x44, 0x33]) }
    ]) },
    { mime: 'audio/wav', checks: Object.freeze([{ offset: 0, bytes: Object.freeze([0x52, 0x49, 0x46, 0x46]) }]) },
    { mime: 'audio/ogg', checks: Object.freeze([{ offset: 0, bytes: Object.freeze([0x4F, 0x67, 0x67, 0x53]) }]) },
    { mime: 'audio/webm', checks: Object.freeze([{ offset: 0, bytes: Object.freeze([0x1A, 0x45, 0xDF, 0xA3]) }]) },
    { mime: 'audio/mp4', checks: Object.freeze([{ offset: 4, bytes: Object.freeze([0x66, 0x74, 0x79, 0x70]) }]) }
]);

export const SOUNDBOARD_AUDIO_MIME_TYPES = Object.freeze(AUDIO_SIGNATURES.map(({ mime }) => mime));

export const DEFAULT_SOUNDBOARD_SETTINGS = Object.freeze({
    enabled: true,
    maxSounds: 50,
    maxFileSizeBytes: 2097152,
    maxDurationMs: 15000,
    allowedFormats: SOUNDBOARD_AUDIO_MIME_TYPES.join(','),
    cooldownMs: 1000
});

export function detectSoundboardAudioMime(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
        return null;
    }
    for (const signature of AUDIO_SIGNATURES) {
        for (const check of signature.checks) {
            if (
                check.offset + check.bytes.length > buffer.length
                || !check.bytes.every((byte, index) => buffer[check.offset + index] === byte)
            ) {
                continue;
            }
            if (signature.mime === 'audio/webm') {
                const header = buffer.subarray(0, Math.min(64, buffer.length)).toString('latin1');
                if (!header.includes('webm')) {
                    continue;
                }
            }
            if (signature.mime === 'audio/mp4') {
                const videoBrands = new Set(['avc1', 'mp4v', 'M4V ', 'M4VH', 'M4VP', 'F4V ', 'qt  ', 'hvc1', 'hev1', 'av01']);
                if (videoBrands.has(buffer.subarray(8, 12).toString('latin1'))) {
                    continue;
                }
            }
            return signature.mime;
        }
    }
    return null;
}

import { assertDeclaredIdFields, nullableId, parseSequenceId, parseUuidId } from './idFamilyContract.mjs';

export const SOUNDBOARD_SOUND_DELETED_DTO_FIELDS = Object.freeze(['soundId', 'roomId']);
export const SOUNDBOARD_UPLOAD_DISABLED = Object.freeze({
    code: 'SOUNDBOARD_DISABLED',
    error: 'Turn on the soundboard in this room before uploading a sound.'
});

export function assertExactSoundboardSoundDeletedDTO(value, fieldName = 'SoundboardSoundDeletedDTO') {
    assertDeclaredIdFields(value, { soundId: parseSequenceId, roomId: nullableId(parseUuidId) }, fieldName);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${fieldName} must be an object`);
    }
    const actual = Object.keys(value).sort();
    const expected = [...SOUNDBOARD_SOUND_DELETED_DTO_FIELDS].sort();
    if (actual.length !== expected.length || actual.some((field, index) => field !== expected[index])) {
        throw new TypeError(`${fieldName} has unexpected fields`);
    }
    return value;
}

export const SOUNDBOARD_LIMITS = Object.freeze({
    minFileSizeBytes: 1024,
    maxFileSizeBytes: 10485760,
    minDurationMs: 1000,
    maxDurationMs: 60000
});

export function assertSoundboardMaxFileSizeBytes(value) {
    if (!Number.isInteger(value) || value < SOUNDBOARD_LIMITS.minFileSizeBytes || value > SOUNDBOARD_LIMITS.maxFileSizeBytes) {
        throw new TypeError(`maxFileSizeBytes must be an integer between ${SOUNDBOARD_LIMITS.minFileSizeBytes} and ${SOUNDBOARD_LIMITS.maxFileSizeBytes}`);
    }
    return value;
}

export function assertSoundboardMaxDurationMs(value) {
    if (!Number.isInteger(value) || value < SOUNDBOARD_LIMITS.minDurationMs || value > SOUNDBOARD_LIMITS.maxDurationMs) {
        throw new TypeError(`maxDurationMs must be an integer between ${SOUNDBOARD_LIMITS.minDurationMs} and ${SOUNDBOARD_LIMITS.maxDurationMs}`);
    }
    return value;
}

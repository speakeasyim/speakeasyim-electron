export const NOTICE_SENDER_DISPLAY_NAME_MAX_LENGTH = 120;

export function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function requirePlainObject(value, fieldName) {
    if (!isPlainObject(value)) {
        throw new Error(`[MLSGroupManager] ${fieldName} must be an object`);
    }
    return value;
}

export function requireExactObject(value, fields, fieldName) {
    requirePlainObject(value, fieldName);
    const expected = [...fields].sort();
    const actual = Object.keys(value).sort();
    if (expected.length !== actual.length || actual.some((key, index) => key !== expected[index])) {
        const expectedSet = new Set(expected);
        const actualSet = new Set(actual);
        const missing = expected.filter((key) => !actualSet.has(key));
        const unexpected = actual.filter((key) => !expectedSet.has(key));
        throw new Error(
            `[MLSGroupManager] ${fieldName} shape is invalid ` +
            `missing=${missing.join(',') || '(none)'} unexpected=${unexpected.join(',') || '(none)'}`
        );
    }
    return value;
}

export function requireArray(value, fieldName) {
    if (!Array.isArray(value)) {
        throw new Error(`[MLSGroupManager] ${fieldName} must be an array`);
    }
    return value;
}

export function requireString(value, fieldName) {
    const normalized = (value ?? '');
    if (!normalized) {
        throw new Error(`[MLSGroupManager] ${fieldName} is required`);
    }
    return normalized;
}

export function requireNoticeSenderDisplayName(value, fieldName) {
    const normalized = requireString(value, fieldName);
    if (normalized.length > NOTICE_SENDER_DISPLAY_NAME_MAX_LENGTH) {
        throw new Error(`[MLSGroupManager] ${fieldName} is too long`);
    }
    return normalized;
}

export function requireNullableString(value, fieldName) {
    if (value === null) {
        return null;
    }
    return requireString(value, fieldName);
}

export function requireInteger(value, fieldName) {
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < 0) {
        throw new Error(`[MLSGroupManager] ${fieldName} must be a non-negative integer`);
    }
    return number;
}

export function requireWireInteger(value, fieldName, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
        throw new Error(`[MLSGroupManager] ${fieldName} must be a JSON safe integer`);
    }
    return value;
}

export function requireNullableWireInteger(value, fieldName, options = {}) {
    if (value === null) {
        return null;
    }
    return requireWireInteger(value, fieldName, options);
}

export function requireBoolean(value, fieldName) {
    if (typeof value !== 'boolean') {
        throw new Error(`[MLSGroupManager] ${fieldName} must be a boolean`);
    }
    return value;
}

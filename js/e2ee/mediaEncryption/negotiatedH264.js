function fail(message) {
    throw new Error(`[NegotiatedH264] ${message}`);
}

function requireObject(value, fieldName) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        fail(`${fieldName} must be an object`);
    }
    return value;
}

function parameterValue(parameters, name) {
    if (!Object.hasOwn(parameters, name)) {
        fail(`codec parameter ${name} is required`);
    }
    return parameters[name];
}

function normalizeBooleanParameter(value, fieldName) {
    if (value === true || value === 1 || value === '1') {
        return true;
    }
    if (value === false || value === 0 || value === '0') {
        return false;
    }
    fail(`${fieldName} must be 0 or 1`);
}

function normalizeIntegerParameter(value, fieldName) {
    const normalized = typeof value === 'string' && /^\d+$/.test(value)
        ? Number(value)
        : value;
    if (!Number.isSafeInteger(normalized)) {
        fail(`${fieldName} must be an integer`);
    }
    return normalized;
}

export function normalizeNegotiatedH264(primaryCodec, rtpEncodings) {
    const codec = requireObject(primaryCodec, 'primaryCodec');
    if (typeof codec.mimeType !== 'string' || codec.mimeType.toLowerCase() !== 'video/h264') {
        fail('primaryCodec must be video/H264');
    }
    const parameters = requireObject(codec.parameters, 'primaryCodec.parameters');
    const rawProfileLevelId = parameterValue(parameters, 'profile-level-id');
    if (typeof rawProfileLevelId !== 'string' || !/^[0-9a-fA-F]{6}$/.test(rawProfileLevelId)) {
        fail('profile-level-id must be six hexadecimal digits');
    }
    const profileLevelId = rawProfileLevelId.toLowerCase();
    const levelAsymmetryAllowed = normalizeBooleanParameter(
        parameterValue(parameters, 'level-asymmetry-allowed'),
        'level-asymmetry-allowed'
    );
    const packetizationMode = normalizeIntegerParameter(
        parameterValue(parameters, 'packetization-mode'),
        'packetization-mode'
    );
    if (packetizationMode !== 0 && packetizationMode !== 1) {
        fail('packetization-mode must be 0 or 1');
    }
    if (!Array.isArray(rtpEncodings)) {
        fail('rtpEncodings must be an array');
    }
    const scalabilityModes = new Set();
    for (const encoding of rtpEncodings) {
        requireObject(encoding, 'rtpEncodings entry');
        if (!Object.hasOwn(encoding, 'scalabilityMode')) {
            continue;
        }
        if (
            typeof encoding.scalabilityMode !== 'string'
            || !/^[A-Z][A-Z0-9_-]*$/.test(encoding.scalabilityMode)
        ) {
            fail('scalabilityMode must be a canonical nonempty string');
        }
        scalabilityModes.add(encoding.scalabilityMode);
    }
    if (scalabilityModes.size > 1) {
        fail('multiple scalabilityMode values are ambiguous');
    }
    return Object.freeze({
        profileLevelId,
        levelAsymmetryAllowed,
        packetizationMode,
        scalabilityMode: scalabilityModes.size === 1 ? scalabilityModes.values().next().value : null
    });
}


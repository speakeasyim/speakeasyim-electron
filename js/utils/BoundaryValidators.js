const {
    MIN_BITRATE_BPS,
    MAX_BITRATE_BPS,
    MAX_TOPOLOGY_SECONDARY_BRANCHES
} = require('../capture/ScreenShareEncodingConfig');

const CAPTURE_TYPES = new Set(['window', 'monitor']);
const NATIVE_CAPTURE_BACKENDS = new Set(['win32', 'x11', 'portal']);
const NATIVE_CAPTURE_ENCODER_REQUIREMENTS = new Set(['hardware', 'allow-degraded']);
const DESKTOP_SOURCE_TYPES = new Set(['window', 'screen']);
const AUDIO_CAPTURE_MODES = new Set(['auto', 'system', 'process', 'none']);
const DESKTOP_SOURCE_OPTION_KEYS = new Set(['types', 'thumbnailSize']);
const THUMBNAIL_SIZE_KEYS = new Set(['width', 'height']);

const INTEGER_RULES = Object.freeze({
    width: Object.freeze({ min: 2, max: 7680, nullable: true }),
    height: Object.freeze({ min: 2, max: 4320, nullable: true }),
    fps: Object.freeze({ min: 1, max: 240 }),
    bitrate: Object.freeze({ min: MIN_BITRATE_BPS, max: MAX_BITRATE_BPS }),
    gopSize: Object.freeze({ min: 1, max: 600 }),
    bFrames: Object.freeze({ min: 0, max: 0 }),
    minBitrate: Object.freeze({ min: MIN_BITRATE_BPS, max: MAX_BITRATE_BPS }),
    maxBitrate: Object.freeze({ min: MIN_BITRATE_BPS, max: MAX_BITRATE_BPS }),
    rateControlMode: Object.freeze({ allowed: new Set([0, 1, 2, 4]), nullable: true }),
    temporalLayerCount: Object.freeze({ min: 1, max: 3, nullable: true }),
    maxNumRefFrame: Object.freeze({ min: 0, max: 16, nullable: true })
});

const PIPELINE_MODES = new Set(['direct', 'topology']);
const NATIVE_CAPTURE_SOURCE_KEYS = new Set(['backend', 'kind', 'handle', 'geometry']);
const NATIVE_CAPTURE_SOURCE_GEOMETRY_KEYS = new Set(['x', 'y', 'width', 'height']);
const NATIVE_CAPTURE_CAPTURE_KEYS = new Set([
    'width',
    'height',
    'fps',
    'bitrate',
    'minBitrate',
    'maxBitrate',
    'temporalLayerCount',
    'useDefaultMaxNumRefFrame',
    'maxNumRefFrame',
    'gopSize',
    'bFrames',
    'enableCABAC',
    'lowLatencyMode',
    'rateControlMode',
    'encoderRequirement',
    'topology'
]);
const NATIVE_CAPTURE_TOPOLOGY_KEYS = new Set(['mode', 'branches']);
const NATIVE_CAPTURE_AUDIO_KEYS_BY_MODE = Object.freeze({
    auto: new Set(['mode']),
    system: new Set(['mode']),
    process: new Set(['mode', 'processIds']),
    none: new Set(['mode'])
});
const MAX_AUDIO_CAPTURE_PROCESS_IDS = 64;

function validationError(message) {
    const error = new Error(message);
    error.code = 'ERR_BOUNDARY_VALIDATION';
    return error;
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertPlainObject(value, label) {
    if (!isPlainObject(value)) {
        throw validationError(`${label} must be a plain object`);
    }
}

function assertAllowedKeys(obj, allowedKeys, label) {
    for (const key of Object.keys(obj)) {
        if (!allowedKeys.has(key)) {
            throw validationError(`${label} contains unsupported field "${key}"`);
        }
    }
}

function assertRequiredKeys(obj, requiredKeys, label) {
    for (const key of requiredKeys) {
        if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
            throw validationError(`${label} is missing required field "${key}"`);
        }
    }
}

function sanitizeRequiredPositiveSafeInteger(value, label, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
        throw validationError(`${label} must be a safe integer between ${min} and ${max}`);
    }

    return value;
}

function sanitizeRequiredSafeInteger(value, label, { min = -Number.MAX_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
        throw validationError(`${label} must be a safe integer between ${min} and ${max}`);
    }

    return value;
}

function sanitizeIntegerValue(key, value, rule) {
    if (value === undefined) {
        return undefined;
    }

    if (value === null) {
        if (rule.nullable) {
            return null;
        }
        throw validationError(`encoderParams.${key} cannot be null`);
    }

    if (!Number.isInteger(value)) {
        throw validationError(`encoderParams.${key} must be an integer`);
    }

    if (rule.allowed && !rule.allowed.has(value)) {
        throw validationError(`encoderParams.${key} must be one of ${Array.from(rule.allowed).join(', ')}`);
    }

    if (Number.isFinite(rule.min) && value < rule.min) {
        throw validationError(`encoderParams.${key} must be at least ${rule.min}`);
    }

    if (Number.isFinite(rule.max) && value > rule.max) {
        throw validationError(`encoderParams.${key} must be at most ${rule.max}`);
    }

    return value;
}

function sanitizeRequiredBoolean(key, value) {
    if (typeof value !== 'boolean') {
        throw validationError(`capture.${key} must be a boolean`);
    }
    return value;
}

function sanitizePipelineMode(value) {
    if (typeof value !== 'string') {
        throw validationError('capture.topology.mode must be a string');
    }

    const normalized = value.trim().toLowerCase();
    if (!PIPELINE_MODES.has(normalized)) {
        throw validationError(`capture.topology.mode must be one of ${Array.from(PIPELINE_MODES).join(', ')}`);
    }

    return normalized;
}

function sanitizeTopologyBranches(value) {
    if (!Array.isArray(value)) {
        throw validationError('capture.topology.branches must be an array');
    }

    if (value.length > MAX_TOPOLOGY_SECONDARY_BRANCHES) {
        throw validationError(
            `capture.topology.branches supports at most ${MAX_TOPOLOGY_SECONDARY_BRANCHES} secondary branches`
        );
    }

    return value.map((branch, index) => {
        assertPlainObject(branch, `capture.topology.branches[${index}]`);
        assertAllowedKeys(
            branch,
            new Set(['width', 'height', 'fps', 'bitrate', 'temporalLayerCount']),
            `capture.topology.branches[${index}]`
        );

        const sanitizedBranch = {
            width: sanitizeIntegerValue(
                `topologyBranches[${index}].width`,
                branch.width,
                INTEGER_RULES.width
            ),
            height: sanitizeIntegerValue(
                `topologyBranches[${index}].height`,
                branch.height,
                INTEGER_RULES.height
            ),
            fps: sanitizeIntegerValue(
                `topologyBranches[${index}].fps`,
                branch.fps,
                INTEGER_RULES.fps
            ),
            bitrate: sanitizeIntegerValue(
                `topologyBranches[${index}].bitrate`,
                branch.bitrate,
                INTEGER_RULES.bitrate
            ),
            temporalLayerCount: sanitizeIntegerValue(
                `topologyBranches[${index}].temporalLayerCount`,
                branch.temporalLayerCount,
                { ...INTEGER_RULES.temporalLayerCount, nullable: false }
            )
        };

        if (
            !Number.isInteger(sanitizedBranch.width)
            || !Number.isInteger(sanitizedBranch.height)
            || !Number.isInteger(sanitizedBranch.fps)
            || !Number.isInteger(sanitizedBranch.bitrate)
            || !Number.isInteger(sanitizedBranch.temporalLayerCount)
        ) {
            throw validationError(
                `capture.topology.branches[${index}] `
                + 'requires width, height, fps, bitrate, and temporalLayerCount'
            );
        }

        // The Linux encoder rejects odd branch dimensions
        // (LinuxCaptureConfig.cpp::ValidateVideoBranchConfig), exactly like the
        // primary branch checked in sanitizeNativeCaptureSettings.
        if ((sanitizedBranch.width & 1) !== 0 || (sanitizedBranch.height & 1) !== 0) {
            throw validationError(
                `capture.topology.branches[${index}] width and height must be even`
            );
        }

        return sanitizedBranch;
    });
}

function sanitizeCaptureType(value, label) {
    if (typeof value !== 'string') {
        throw validationError(`${label} must be a string`);
    }

    const normalized = value.trim().toLowerCase();
    if (!CAPTURE_TYPES.has(normalized)) {
        throw validationError(`${label} must be one of ${Array.from(CAPTURE_TYPES).join(', ')}`);
    }

    return normalized;
}

function sanitizeNativeCaptureBackend(value) {
    if (typeof value !== 'string') {
        throw validationError('source.backend must be a string');
    }

    const normalized = value.trim().toLowerCase();
    if (!NATIVE_CAPTURE_BACKENDS.has(normalized)) {
        throw validationError(`source.backend must be one of ${Array.from(NATIVE_CAPTURE_BACKENDS).join(', ')}`);
    }

    return normalized;
}

function sanitizeNativeCaptureSourceGeometry(rawGeometry) {
    assertPlainObject(rawGeometry, 'source.geometry');
    assertAllowedKeys(rawGeometry, NATIVE_CAPTURE_SOURCE_GEOMETRY_KEYS, 'source.geometry');

    return {
        x: sanitizeRequiredSafeInteger(rawGeometry.x, 'source.geometry.x'),
        y: sanitizeRequiredSafeInteger(rawGeometry.y, 'source.geometry.y'),
        width: sanitizeRequiredPositiveSafeInteger(rawGeometry.width, 'source.geometry.width', { min: 1, max: 32768 }),
        height: sanitizeRequiredPositiveSafeInteger(rawGeometry.height, 'source.geometry.height', { min: 1, max: 32768 })
    };
}

function sanitizeNativeCaptureSource(rawSource) {
    assertPlainObject(rawSource, 'source');
    assertAllowedKeys(rawSource, NATIVE_CAPTURE_SOURCE_KEYS, 'source');

    const backend = sanitizeNativeCaptureBackend(rawSource.backend);
    const kind = sanitizeCaptureType(rawSource.kind, 'source.kind');
    if (backend === 'portal') {
        assertRequiredKeys(rawSource, ['backend', 'kind', 'handle'], 'source');
        if (rawSource.handle !== null) {
            throw validationError('source.handle must be null when source.backend is "portal"');
        }
        if (rawSource.geometry !== undefined) {
            throw validationError('source.geometry is not valid when source.backend is "portal"');
        }
        return { backend, kind, handle: null };
    }

    if (backend === 'x11' && kind === 'monitor') {
        assertRequiredKeys(rawSource, ['backend', 'kind', 'handle', 'geometry'], 'source');
        if (rawSource.handle !== null) {
            throw validationError('source.handle must be null when source.backend is "x11" and source.kind is "monitor"');
        }
        return {
            backend,
            kind,
            handle: null,
            geometry: sanitizeNativeCaptureSourceGeometry(rawSource.geometry)
        };
    }

    if (rawSource.geometry !== undefined) {
        throw validationError('source.geometry is only valid when source.backend is "x11" and source.kind is "monitor"');
    }

    assertRequiredKeys(rawSource, ['backend', 'kind', 'handle'], 'source');

    return {
        backend,
        kind,
        handle: sanitizeRequiredPositiveSafeInteger(rawSource.handle, 'source.handle')
    };
}

function sanitizeNativeCaptureTopology(rawTopology) {
    assertPlainObject(rawTopology, 'capture.topology');
    assertAllowedKeys(rawTopology, NATIVE_CAPTURE_TOPOLOGY_KEYS, 'capture.topology');
    assertRequiredKeys(rawTopology, NATIVE_CAPTURE_TOPOLOGY_KEYS, 'capture.topology');

    const mode = sanitizePipelineMode(rawTopology.mode);
    const branches = sanitizeTopologyBranches(rawTopology.branches);

    if (mode === 'direct' && branches.length > 0) {
        throw validationError('capture.topology.branches requires capture.topology.mode to be "topology"');
    }

    return { mode, branches };
}

function sanitizeNativeCaptureEncoderRequirement(value) {
    if (typeof value !== 'string') {
        throw validationError('capture.encoderRequirement must be a string');
    }

    const normalized = value.trim().toLowerCase();
    if (!NATIVE_CAPTURE_ENCODER_REQUIREMENTS.has(normalized)) {
        throw validationError(`capture.encoderRequirement must be one of ${Array.from(NATIVE_CAPTURE_ENCODER_REQUIREMENTS).join(', ')}`);
    }

    return normalized;
}

function sanitizeNativeCaptureSettings(rawCapture) {
    assertPlainObject(rawCapture, 'capture');
    assertAllowedKeys(rawCapture, NATIVE_CAPTURE_CAPTURE_KEYS, 'capture');

    // Dimensions are sanitized before the required-key sweep so an out-of-range
    // width keeps reporting its own range error instead of a generic
    // missing-field error for a later key.
    const width = sanitizeIntegerValue('width', rawCapture.width, { ...INTEGER_RULES.width, nullable: false });
    const height = sanitizeIntegerValue('height', rawCapture.height, { ...INTEGER_RULES.height, nullable: false });
    if ((width & 1) !== 0 || (height & 1) !== 0) {
        throw validationError('capture.width and capture.height must be even');
    }

    assertRequiredKeys(rawCapture, NATIVE_CAPTURE_CAPTURE_KEYS, 'capture');

    const minBitrate = sanitizeIntegerValue('minBitrate', rawCapture.minBitrate, INTEGER_RULES.minBitrate);
    const maxBitrate = sanitizeIntegerValue('maxBitrate', rawCapture.maxBitrate, INTEGER_RULES.maxBitrate);
    if (minBitrate > maxBitrate) {
        throw validationError('capture.minBitrate cannot exceed capture.maxBitrate');
    }

    const topology = sanitizeNativeCaptureTopology(rawCapture.topology);
    for (const branch of topology.branches) {
        if (branch.width > width || branch.height > height) {
            throw validationError('capture.topology branch dimensions cannot exceed the primary');
        }
    }

    return {
        width,
        height,
        fps: sanitizeIntegerValue('fps', rawCapture.fps, INTEGER_RULES.fps),
        bitrate: sanitizeIntegerValue('bitrate', rawCapture.bitrate, INTEGER_RULES.bitrate),
        minBitrate,
        maxBitrate,
        temporalLayerCount: sanitizeIntegerValue(
            'temporalLayerCount',
            rawCapture.temporalLayerCount,
            { ...INTEGER_RULES.temporalLayerCount, nullable: false }
        ),
        useDefaultMaxNumRefFrame: sanitizeRequiredBoolean(
            'useDefaultMaxNumRefFrame',
            rawCapture.useDefaultMaxNumRefFrame
        ),
        maxNumRefFrame: sanitizeIntegerValue('maxNumRefFrame', rawCapture.maxNumRefFrame, INTEGER_RULES.maxNumRefFrame),
        gopSize: sanitizeIntegerValue('gopSize', rawCapture.gopSize, INTEGER_RULES.gopSize),
        bFrames: sanitizeIntegerValue('bFrames', rawCapture.bFrames, INTEGER_RULES.bFrames),
        enableCABAC: sanitizeRequiredBoolean('enableCABAC', rawCapture.enableCABAC),
        lowLatencyMode: sanitizeRequiredBoolean('lowLatencyMode', rawCapture.lowLatencyMode),
        rateControlMode: sanitizeIntegerValue(
            'rateControlMode',
            rawCapture.rateControlMode,
            { ...INTEGER_RULES.rateControlMode, nullable: false }
        ),
        encoderRequirement: sanitizeNativeCaptureEncoderRequirement(rawCapture.encoderRequirement),
        topology
    };
}

function sanitizeNativeCaptureAudio(rawAudio) {
    assertPlainObject(rawAudio, 'audio');
    if (typeof rawAudio.mode !== 'string') {
        throw validationError('audio.mode must be a string');
    }

    const mode = rawAudio.mode.trim().toLowerCase();
    if (!AUDIO_CAPTURE_MODES.has(mode)) {
        throw validationError(`audio.mode must be one of ${Array.from(AUDIO_CAPTURE_MODES).join(', ')}`);
    }

    const allowedKeys = NATIVE_CAPTURE_AUDIO_KEYS_BY_MODE[mode];
    assertAllowedKeys(rawAudio, allowedKeys, 'audio');
    assertRequiredKeys(rawAudio, allowedKeys, 'audio');

    if (mode !== 'process') {
        return { mode };
    }

    if (!Array.isArray(rawAudio.processIds)) {
        throw validationError('audio.processIds must be an array');
    }
    if (rawAudio.processIds.length > MAX_AUDIO_CAPTURE_PROCESS_IDS) {
        throw validationError(
            `audio.processIds supports at most ${MAX_AUDIO_CAPTURE_PROCESS_IDS} process ids`
        );
    }

    const processIds = Array.from(
        new Set(rawAudio.processIds.map((value, index) =>
            sanitizeRequiredPositiveSafeInteger(value, `audio.processIds[${index}]`, { max: 0xFFFFFFFF })
        ))
    );

    if (processIds.length === 0) {
        throw validationError('audio.processIds is required when audio.mode is "process"');
    }

    return {
        mode,
        processIds
    };
}

function validateNativeCaptureStartRequest(rawRequest) {
    assertPlainObject(rawRequest, 'native capture start request');
    assertAllowedKeys(rawRequest, new Set(['source', 'capture', 'audio']), 'native capture start request');

    return {
        source: sanitizeNativeCaptureSource(rawRequest.source),
        capture: sanitizeNativeCaptureSettings(rawRequest.capture),
        audio: sanitizeNativeCaptureAudio(rawRequest.audio)
    };
}


function validateDesktopSourceRequestOptions(rawOptions) {
    assertPlainObject(rawOptions, 'desktop source request');
    assertAllowedKeys(rawOptions, DESKTOP_SOURCE_OPTION_KEYS, 'desktop source request');

    if (
        !Array.isArray(rawOptions.types)
        || rawOptions.types.length === 0
        || rawOptions.types.length > DESKTOP_SOURCE_TYPES.size
    ) {
        throw validationError(
            `desktop source request.types must be a non-empty array of at most ${DESKTOP_SOURCE_TYPES.size} entries`
        );
    }

    const types = Array.from(new Set(rawOptions.types.map((type, index) => {
        if (typeof type !== 'string') {
            throw validationError(`desktop source request.types[${index}] must be a string`);
        }

        const normalized = type.trim().toLowerCase();
        if (!DESKTOP_SOURCE_TYPES.has(normalized)) {
            throw validationError(`desktop source request.types[${index}] must be one of ${Array.from(DESKTOP_SOURCE_TYPES).join(', ')}`);
        }

        return normalized;
    })));

    assertPlainObject(rawOptions.thumbnailSize, 'desktop source request.thumbnailSize');
    assertAllowedKeys(rawOptions.thumbnailSize, THUMBNAIL_SIZE_KEYS, 'desktop source request.thumbnailSize');

    const { width, height } = rawOptions.thumbnailSize;
    const thumbnailSize = width === 0 && height === 0
        ? { width: 0, height: 0 }
        : {
            width: sanitizeRequiredPositiveSafeInteger(width, 'desktop source request.thumbnailSize.width', { min: 32, max: 512 }),
            height: sanitizeRequiredPositiveSafeInteger(height, 'desktop source request.thumbnailSize.height', { min: 32, max: 512 })
        };

    return {
        types,
        thumbnailSize
    };
}

module.exports = {
    validateNativeCaptureStartRequest,
    validateDesktopSourceRequestOptions
};

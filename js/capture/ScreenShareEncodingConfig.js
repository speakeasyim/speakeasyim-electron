const MIN_BITRATE_BPS = 100_000;
const MAX_BITRATE_BPS = 300_000_000;
const NATIVE_SENDER_INITIAL_BITRATE_BPS = 50_000_000;
const MIN_FPS = 1;
const MAX_FPS = 240;
const MIN_TOPOLOGY_BRANCH_WIDTH = 320;
const MIN_TOPOLOGY_BRANCH_HEIGHT = 180;
const MIN_TOPOLOGY_BRANCH_FPS = 5;
const TOPOLOGY_BRANCH_BITRATE_SCALE_EXPONENT = 0.75;
const MAX_NATIVE_SENDER_SIMULCAST_LAYERS = 3;
const MAX_TOPOLOGY_ENCODERS = MAX_NATIVE_SENDER_SIMULCAST_LAYERS;
const MAX_TOPOLOGY_SECONDARY_BRANCHES = Math.max(0, MAX_TOPOLOGY_ENCODERS - 1);
const LINUX_HARDWARE_CAPTURE_TEMPORAL_LAYER_COUNT = 1;
const LINUX_HARDWARE_SENDER_SCALABILITY_MODE = 'L1T3';
const SUPPORTED_NATIVE_SENDER_SCALABILITY_MODES = Object.freeze(['L1T1', 'L1T2', 'L1T3']);
// Admin caps are receiver-visible bandwidth ceilings; reserve clear encoder
// budget for the topology ladder plus H264 E2EE/RTP wire expansion.
const ADMIN_CAP_ENCRYPTED_RTP_HEADROOM_RATIO = 2.5;

function readLinuxCaptureEncoderRequirement(captureParams = {}) {
    if (typeof captureParams?.encoderRequirement === 'string') {
        const normalized = captureParams.encoderRequirement.trim().toLowerCase();
        if (normalized === 'hardware' || normalized === 'allow-degraded') {
            return normalized;
        }
    }

    return 'allow-degraded';
}

const DEFAULT_ADVANCED_SETTINGS = Object.freeze({
    width: null,
    height: null,
    pipelineMode: 'topology',
    topologyBranches: null,
    topologyAutoDeriveLayers: true,
    fps: 120,
    bitrate: 50_000_000,
    gopSize: 120,
    bFrames: 0,
    minBitrate: 10_000_000,
    maxBitrate: 100_000_000,
    enableCABAC: true,
    lowLatencyMode: true,
    rateControlMode: null,
    useDefaultMaxNumRefFrame: null,
    maxNumRefFrame: null,
    temporalLayerCount: null
});

const NATIVE_CAPTURE_PARAM_KEYS = new Set([...Object.keys(DEFAULT_ADVANCED_SETTINGS), 'encoderRequirement']);

function assertExactNestedFields(value, keys, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${label} must be an object`);
    }
    for (const key of Object.keys(value)) {
        if (!keys.includes(key)) throw new TypeError(`${label} contains unsupported field "${key}"`);
    }
}

function assertTopologyBranchInput(branch, index) {
    assertExactNestedFields(branch, ['width', 'height', 'fps', 'bitrate', 'temporalLayerCount'], `captureParams.topologyBranches[${index}]`);
}

function assertSimulcastLayerInput(layer, index) {
    assertExactNestedFields(layer, [
        'branchIndex', 'width', 'height', 'maxBitrate', 'minBitrate', 'maxFramerate',
        'temporalLayerCount', 'startBitrateKbps', 'rid', 'scalabilityMode'
    ], `nativeSenderProduceOptions.simulcastLayers[${index}]`);
}

function assertSupportedCaptureSettings(settings) {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        throw new TypeError('captureParams must be an object');
    }
    for (const key of Object.keys(settings)) {
        if (!NATIVE_CAPTURE_PARAM_KEYS.has(key)) {
            throw new TypeError(`captureParams contains unsupported field "${key}"`);
        }
    }
    if (settings.topologyBranches !== undefined && settings.topologyBranches !== null) {
        if (!Array.isArray(settings.topologyBranches)) throw new TypeError('captureParams.topologyBranches must be an array');
        settings.topologyBranches.forEach(assertTopologyBranchInput);
    }
    if (Object.hasOwn(settings, 'bFrames') && settings.bFrames !== 0) {
        throw new TypeError('captureParams.bFrames must be 0');
    }
}

const PRESET_PROFILES = Object.freeze({
    low: Object.freeze({
        id: 'low',
        label: 'Low',
        width: 854,
        height: 480,
        fps: 15,
        targetBitrateBps: 800_000,
        minBitrateBps: 200_000,
        maxBitrateBps: 1_500_000
    }),
    medium: Object.freeze({
        id: 'medium',
        label: 'Med',
        width: 1280,
        height: 720,
        fps: 30,
        targetBitrateBps: 3_000_000,
        minBitrateBps: 1_000_000,
        maxBitrateBps: 5_000_000
    }),
    high: Object.freeze({
        id: 'high',
        label: 'High',
        width: 1920,
        height: 1080,
        fps: 120,
        targetBitrateBps: 20_000_000,
        minBitrateBps: 5_000_000,
        maxBitrateBps: 35_000_000
    }),
    max: Object.freeze({
        id: 'max',
        label: 'Max',
        width: 3840,
        height: 2160,
        fps: 120,
        targetBitrateBps: 140_000_000,
        minBitrateBps: 50_000_000,
        maxBitrateBps: 220_000_000,
        captureParamsOverrides: Object.freeze({
            gopSize: 120,
            bFrames: 0,
            enableCABAC: true,
            lowLatencyMode: true,
            rateControlMode: 4
        })
    }),
    'max-alt': Object.freeze({
        id: 'max-alt',
        label: 'Max Alt',
        width: 3840,
        height: 2160,
        fps: 120,
        targetBitrateBps: 140_000_000,
        minBitrateBps: 50_000_000,
        maxBitrateBps: 220_000_000,
        topologyDerivedBranchTemplates: Object.freeze([
            Object.freeze({ width: 1920, height: 1080, fps: 90 }),
            Object.freeze({ width: 854, height: 480, fps: 30 })
        ]),
        captureParamsOverrides: Object.freeze({
            minBitrate: 10_000_000,
            gopSize: 30,
            bFrames: 0,
            enableCABAC: true,
            lowLatencyMode: false,
            rateControlMode: 1
        })
    })
});

const DEFAULT_SCREEN_SHARE_ENCODING = Object.freeze({
    mode: 'preset',
    preset: 'high',
    featureEnabled: true
});

const H264_CONSTRAINED_BASELINE_PROFILE_PREFIX = '42e0';
const NATIVE_SENDER_MAX_H264_PROFILE_LEVEL_ID = '42e034';
const H264_LEVEL_LIMITS = Object.freeze([
    Object.freeze({ levelIdc: 30, maxFrameMacroblocks: 1620, maxMacroblocksPerSecond: 40_500 }),
    Object.freeze({ levelIdc: 31, maxFrameMacroblocks: 3600, maxMacroblocksPerSecond: 108_000 }),
    Object.freeze({ levelIdc: 40, maxFrameMacroblocks: 8192, maxMacroblocksPerSecond: 245_760 }),
    Object.freeze({ levelIdc: 42, maxFrameMacroblocks: 8704, maxMacroblocksPerSecond: 522_240 }),
    Object.freeze({ levelIdc: 50, maxFrameMacroblocks: 22_080, maxMacroblocksPerSecond: 589_824 }),
    Object.freeze({ levelIdc: 51, maxFrameMacroblocks: 36_864, maxMacroblocksPerSecond: 983_040 }),
    Object.freeze({ levelIdc: 52, maxFrameMacroblocks: 36_864, maxMacroblocksPerSecond: 2_073_600 }),
    Object.freeze({ levelIdc: 60, maxFrameMacroblocks: 139_264, maxMacroblocksPerSecond: 4_177_920 }),
    Object.freeze({ levelIdc: 61, maxFrameMacroblocks: 139_264, maxMacroblocksPerSecond: 8_355_840 }),
    Object.freeze({ levelIdc: 62, maxFrameMacroblocks: 139_264, maxMacroblocksPerSecond: 16_711_680 })
]);

function clamp(value, minValue, maxValue) {
    return Math.min(maxValue, Math.max(minValue, value));
}

function deepCloneJsonCompatible(value) {
    if (value === null || value === undefined) {
        return value;
    }
    return JSON.parse(JSON.stringify(value));
}

function parseBoolean(value, fallback) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (['true', '1', 'yes', 'on', 'enabled'].includes(normalized)) return true;
        if (['false', '0', 'no', 'off', 'disabled'].includes(normalized)) return false;
    }
    return fallback;
}

function parseInteger(value, fallback, minValue, maxValue) {
    if (value === null || value === undefined || value === '') return fallback;
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue)) return fallback;
    const flooredValue = Math.floor(numericValue);
    return clamp(flooredValue, minValue, maxValue);
}

function normalizeFeatureFlag(value, fallback = true) {
    return parseBoolean(value, fallback);
}

function normalizeMode(value, fallback = DEFAULT_SCREEN_SHARE_ENCODING.mode) {
    if (value === 'advanced') {
        return 'overrides';
    }
    return value === 'preset' || value === 'overrides' ? value : fallback;
}

function normalizePreset(value, fallback = DEFAULT_SCREEN_SHARE_ENCODING.preset) {
    return PRESET_PROFILES[value] ? value : fallback;
}

function normalizeOptionalDimension(value, fallback, maxValue) {
    if (value === null || value === undefined || value === '') return fallback;
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue)) return fallback;
    return clamp(Math.floor(numericValue), 2, maxValue);
}

function normalizeOptionalRateControlMode(value) {
    if (value === null || value === undefined || value === '') {
        return DEFAULT_ADVANCED_SETTINGS.rateControlMode;
    }
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue)) {
        return DEFAULT_ADVANCED_SETTINGS.rateControlMode;
    }
    const rounded = Math.floor(numericValue);
    return [0, 1, 2, 4].includes(rounded)
        ? rounded
        : DEFAULT_ADVANCED_SETTINGS.rateControlMode;
}

function normalizePipelineMode(value) {
    if (value === null || value === undefined || value === '') {
        return DEFAULT_ADVANCED_SETTINGS.pipelineMode;
    }
    if (typeof value !== 'string') {
        return DEFAULT_ADVANCED_SETTINGS.pipelineMode;
    }
    const normalized = value.trim().toLowerCase();
    return normalized === 'topology' || normalized === 'direct'
        ? normalized
        : DEFAULT_ADVANCED_SETTINGS.pipelineMode;
}

function alignEvenAtLeastTwo(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }

    const numericValue = Number(value);
    if (!Number.isFinite(numericValue)) {
        return null;
    }

    return Math.max(2, Math.floor(numericValue) & ~1);
}

function alignNearestEvenAtLeastTwo(value) {
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue)) {
        return null;
    }
    return Math.max(2, Math.round(numericValue / 2) * 2);
}

function scaleAspectRatioInsideBox(sourceWidth, sourceHeight, maxWidth, maxHeight) {
    const normalizedSourceWidth = alignEvenAtLeastTwo(sourceWidth);
    const normalizedSourceHeight = alignEvenAtLeastTwo(sourceHeight);
    const normalizedMaxWidth = alignEvenAtLeastTwo(maxWidth);
    const normalizedMaxHeight = alignEvenAtLeastTwo(maxHeight);
    if (
        !Number.isInteger(normalizedSourceWidth)
        || !Number.isInteger(normalizedSourceHeight)
        || !Number.isInteger(normalizedMaxWidth)
        || !Number.isInteger(normalizedMaxHeight)
    ) {
        return null;
    }

    const scale = Math.min(
        normalizedMaxWidth / normalizedSourceWidth,
        normalizedMaxHeight / normalizedSourceHeight,
        1
    );
    if (!Number.isFinite(scale) || scale <= 0) {
        return null;
    }

    return {
        width: alignNearestEvenAtLeastTwo(normalizedSourceWidth * scale),
        height: alignNearestEvenAtLeastTwo(normalizedSourceHeight * scale)
    };
}

function deriveFallbackTopologyBranchDimensions(primaryWidth, primaryHeight, divisor) {
    const normalizedPrimaryWidth = alignEvenAtLeastTwo(primaryWidth);
    const normalizedPrimaryHeight = alignEvenAtLeastTwo(primaryHeight);
    const normalizedDivisor = Number.isFinite(Number(divisor)) && Number(divisor) > 0
        ? Number(divisor)
        : 2;
    if (!Number.isInteger(normalizedPrimaryWidth) || !Number.isInteger(normalizedPrimaryHeight)) {
        return null;
    }

    return {
        width: alignEvenAtLeastTwo(normalizedPrimaryWidth / normalizedDivisor),
        height: alignEvenAtLeastTwo(normalizedPrimaryHeight / normalizedDivisor)
    };
}

function normalizeTopologyBranches(value) {
    if (value !== undefined && value !== null && !Array.isArray(value)) {
        throw new TypeError('captureParams.topologyBranches must be an array');
    }
    if (!Array.isArray(value)) {
        return DEFAULT_ADVANCED_SETTINGS.topologyBranches;
    }

    assertSupportedTopologyBranchCount(value, 'captureParams.topologyBranches');
    value.forEach(assertTopologyBranchInput);
    return value
        .map((branch) => {

            const width = alignEvenAtLeastTwo(normalizeOptionalDimension(branch.width, null, 7680));
            const height = alignEvenAtLeastTwo(normalizeOptionalDimension(branch.height, null, 4320));
            const fps = parseInteger(branch.fps, null, MIN_FPS, MAX_FPS);
            const bitrate = parseInteger(branch.bitrate, null, MIN_BITRATE_BPS, MAX_BITRATE_BPS);

            if (
                !Number.isInteger(width)
                || !Number.isInteger(height)
                || !Number.isInteger(fps)
                || !Number.isInteger(bitrate)
            ) {
                return null;
            }

            return {
                width,
                height,
                fps,
                bitrate,
                temporalLayerCount: deriveTopologyTemporalLayerCount(fps)
            };
        })
        .filter(Boolean);
}

function deriveTopologyScalabilityMode(maxFramerate) {
    const fps = Number(maxFramerate);
    if (!Number.isFinite(fps) || fps < 10) {
        return 'L1T1';
    }
    if (fps < 24) {
        return 'L1T2';
    }
    return 'L1T3';
}

function deriveTopologyTemporalLayerCount(maxFramerate) {
    return parseTemporalLayerCountFromScalabilityMode(
        deriveTopologyScalabilityMode(maxFramerate),
        1
    );
}

function isHardwareCaptureRequirement(captureParams = {}) {
    return readLinuxCaptureEncoderRequirement(captureParams) === 'hardware';
}

function parseTemporalLayerCountFromScalabilityMode(scalabilityMode, fallback = 1) {
    if (typeof scalabilityMode !== 'string') {
        return fallback;
    }

    const match = scalabilityMode.trim().match(/[LS]\d+T(\d+)/i);
    if (!match) {
        return fallback;
    }

    return clamp(Number.parseInt(match[1], 10) || fallback, 1, 3);
}

function isMonotonicPositiveLayerRate(rates, index) {
    const rate = rates[index];
    if (!Number.isFinite(rate)) return false;
    if (rate <= 0) return false;
    if (index > 0 && rate < rates[index - 1]) return false;
    return true;
}

function normalizeAvailableVideoLayers(layers) {
    if (!layers || typeof layers !== 'object') {
        return null;
    }

    const spatialLayers = Number(layers.spatialLayers);
    const temporalLayers = Number(layers.temporalLayers);
    const temporalLayerCounts = Array.isArray(layers.temporalLayerCounts)
        ? layers.temporalLayerCounts.map((value) => Number(value))
        : [];
    if (!Number.isInteger(spatialLayers) || spatialLayers < 1) {
        return null;
    }
    if (!Number.isInteger(temporalLayers) || temporalLayers < 1) {
        return null;
    }
    if (
        temporalLayerCounts.length !== spatialLayers
        || temporalLayerCounts.some((count) => !Number.isInteger(count) || count < 1 || count > temporalLayers)  
    ) {
        return null;
    }

    const configuredMaxFpsBySpatialLayer = layers.configuredMaxFpsBySpatialLayer;
    if (!Array.isArray(configuredMaxFpsBySpatialLayer) || configuredMaxFpsBySpatialLayer.length !== spatialLayers
        || configuredMaxFpsBySpatialLayer.some((rate, index) => !isMonotonicPositiveLayerRate(configuredMaxFpsBySpatialLayer, index))) {
        throw new TypeError('Screen share configured rates must be positive, ordered, and match spatial layers');
    }
    return { spatialLayers, temporalLayers, temporalLayerCounts, configuredMaxFpsBySpatialLayer: [...configuredMaxFpsBySpatialLayer] };
}

function deriveAvailableVideoLayersFromEncodings(encodings = []) {
    const normalizedEncodings = Array.isArray(encodings)
        ? encodings.filter(Boolean)
        : [];

    if (normalizedEncodings.length === 0) {
        return null;
    }

    const temporalLayerCounts = normalizedEncodings.map((encoding) => (
        parseTemporalLayerCountFromScalabilityMode(encoding?.scalabilityMode, 1)
    ));
    const temporalLayers = temporalLayerCounts.reduce((maxCount, count) => (
        Math.max(maxCount, count)
    ), 1);

    if (normalizedEncodings.length === 1) {
        const match = typeof normalizedEncodings[0]?.scalabilityMode === 'string'
            ? normalizedEncodings[0].scalabilityMode.trim().match(/[LS](\d+)T(\d+)/i)
            : null;
        const spatialLayers = match ? clamp(Number.parseInt(match[1], 10) || 1, 1, 8) : 1;
        if (spatialLayers > 1) {
            return normalizeAvailableVideoLayers({
                spatialLayers,
                temporalLayers,
                temporalLayerCounts: Array.from({ length: spatialLayers }, () => temporalLayers),
                configuredMaxFpsBySpatialLayer: Array.from({ length: spatialLayers }, () => normalizedEncodings[0].maxFramerate)
            });
        }
    }

    return normalizeAvailableVideoLayers({
        spatialLayers: normalizedEncodings.length,
        temporalLayers,
        temporalLayerCounts,
        configuredMaxFpsBySpatialLayer: normalizedEncodings.map(encoding => encoding.maxFramerate)
    });
}

function deriveVideoLayerCapabilitiesFromProduceOptions(nativeSenderProduceOptions = {}) {
    const normalizedSimulcastLayers = normalizeNativeSenderSimulcastLayers(
        nativeSenderProduceOptions?.simulcastLayers
    );

    if (Array.isArray(normalizedSimulcastLayers) && normalizedSimulcastLayers.length > 0) {
        return deriveAvailableVideoLayersFromEncodings(normalizedSimulcastLayers);
    }

    const temporalLayerCount = Number.isInteger(nativeSenderProduceOptions?.temporalLayerCount)
        ? clamp(nativeSenderProduceOptions.temporalLayerCount, 1, 3)
        : parseTemporalLayerCountFromScalabilityMode(nativeSenderProduceOptions?.scalabilityMode, 1);

    return normalizeAvailableVideoLayers({
        spatialLayers: 1,
        temporalLayers: temporalLayerCount,
        temporalLayerCounts: [temporalLayerCount],
        configuredMaxFpsBySpatialLayer: [nativeSenderProduceOptions.maxFramerate]
    });
}

function normalizeSingleStreamScalabilityMode(value, fallback = null) {
    if (typeof value !== 'string') {
        return fallback;
    }

    const normalized = value.trim().toUpperCase();
    return SUPPORTED_NATIVE_SENDER_SCALABILITY_MODES.includes(normalized) ? normalized : fallback;
}

function deriveSingleStreamScalabilityMode(nativeSenderProduceOptions = {}, captureParams = {}) {
    const explicitMode = normalizeSingleStreamScalabilityMode(nativeSenderProduceOptions?.scalabilityMode);
    if (explicitMode) {
        return explicitMode;
    }

    if (isHardwareCaptureRequirement(captureParams)) {
        return LINUX_HARDWARE_SENDER_SCALABILITY_MODE;
    }

    const explicitTemporalLayerCount = Number.isInteger(nativeSenderProduceOptions?.temporalLayerCount)
        ? clamp(nativeSenderProduceOptions.temporalLayerCount, 1, 3)
        : (Number.isInteger(captureParams?.temporalLayerCount)
            ? clamp(captureParams.temporalLayerCount, 1, 3)
            : null);
    if (Number.isInteger(explicitTemporalLayerCount) && explicitTemporalLayerCount > 1) {
        return `L1T${explicitTemporalLayerCount}`;
    }

    return deriveTopologyScalabilityMode(
        nativeSenderProduceOptions?.maxFramerate ?? captureParams?.fps
    );
}

function deriveCaptureTemporalLayerCount(nativeSenderProduceOptions = {}, captureParams = {}) {
    if (isHardwareCaptureRequirement(captureParams)) {
        return LINUX_HARDWARE_CAPTURE_TEMPORAL_LAYER_COUNT;
    }

    const simulcastLayers = Array.isArray(nativeSenderProduceOptions?.simulcastLayers)
        ? nativeSenderProduceOptions.simulcastLayers.filter(Boolean)
        : [];

    if (simulcastLayers.length > 0) {
        const primaryLayer = getPrimarySimulcastLayer(simulcastLayers);
        return parseTemporalLayerCountFromScalabilityMode(primaryLayer?.scalabilityMode, 1);
    }

    if (normalizePipelineMode(captureParams?.pipelineMode) === 'topology') {
        return parseTemporalLayerCountFromScalabilityMode(
            deriveTopologyScalabilityMode(captureParams?.fps, captureParams?.temporalLayerCount),
            1
        );
    }

    return parseTemporalLayerCountFromScalabilityMode(
        deriveSingleStreamScalabilityMode(nativeSenderProduceOptions, captureParams),
        1
    );
}

function applyDerivedTemporalLayerSettings(captureParams = {}, nativeSenderProduceOptions = {}) {
    if (!captureParams || typeof captureParams !== 'object') {
        return;
    }

    if (isHardwareCaptureRequirement(captureParams)) {
        captureParams.temporalLayerCount = LINUX_HARDWARE_CAPTURE_TEMPORAL_LAYER_COUNT;
        return;
    }

    const explicitTemporalLayerCount = Number.isInteger(captureParams.temporalLayerCount)
        ? clamp(captureParams.temporalLayerCount, 1, 3)
        : null;
    const derivedTemporalLayerCount = deriveCaptureTemporalLayerCount(
        nativeSenderProduceOptions,
        captureParams
    );
    const effectiveTemporalLayerCount = explicitTemporalLayerCount || derivedTemporalLayerCount;

    if (effectiveTemporalLayerCount > 1) {
        captureParams.temporalLayerCount = effectiveTemporalLayerCount;
        if (
            captureParams.useDefaultMaxNumRefFrame === null
            || captureParams.useDefaultMaxNumRefFrame === undefined
        ) {
            captureParams.useDefaultMaxNumRefFrame = true;
        }
    } else if (captureParams.temporalLayerCount === null || captureParams.temporalLayerCount === undefined) {
        delete captureParams.temporalLayerCount;
    }
}

function applyCaptureTemporalLayerCountToSimulcastLayers(simulcastLayers, captureParams = {}) {
    if (!Array.isArray(simulcastLayers) || simulcastLayers.length === 0) {
        return simulcastLayers;
    }
    if (normalizePipelineMode(captureParams?.pipelineMode) !== 'topology') {
        return simulcastLayers;
    }
    if (isHardwareCaptureRequirement(captureParams)) {
        for (const [index, layer] of simulcastLayers.entries()) {
            if (String(layer?.scalabilityMode || '').toUpperCase() !== LINUX_HARDWARE_SENDER_SCALABILITY_MODE) {
                throw new Error(
                    `Linux hardware nativeSenderProduceOptions.simulcastLayers[${index}] `
                    + `must use ${LINUX_HARDWARE_SENDER_SCALABILITY_MODE}`
                );
            }
        }
        return simulcastLayers;
    }

    return simulcastLayers;
}

function deriveTopologyBranchesFromPrimary({
    width,
    height,
    fps,
    bitrate,
    maxBranches = MAX_TOPOLOGY_SECONDARY_BRANCHES,
    templates = null
} = {}) {
    const primaryWidth = alignEvenAtLeastTwo(width);
    const primaryHeight = alignEvenAtLeastTwo(height);
    const primaryFps = parseInteger(fps, null, MIN_FPS, MAX_FPS);
    const primaryBitrate = parseInteger(bitrate, null, MIN_BITRATE_BPS, MAX_BITRATE_BPS);
    if (
        !Number.isInteger(primaryWidth)
        || !Number.isInteger(primaryHeight)
        || !Number.isInteger(primaryFps)
        || !Number.isInteger(primaryBitrate)
    ) {
        return [];
    }

    const cappedMaxBranches = clamp(
        parseInteger(maxBranches, MAX_TOPOLOGY_SECONDARY_BRANCHES, 0, MAX_TOPOLOGY_SECONDARY_BRANCHES),
        0,
        MAX_TOPOLOGY_SECONDARY_BRANCHES
    );
    const branches = [];
    let previousWidth = primaryWidth;
    let previousHeight = primaryHeight;
    let previousFps = primaryFps;
    const primaryPixelRate = primaryWidth * primaryHeight * primaryFps;
    if (Array.isArray(templates) && templates.length > cappedMaxBranches) {
        throw new Error(
            `topologyDerivedBranchTemplates exceeds the supported encoder count: `
            + `received ${templates.length + 1} total encoders, `
            + `but only ${MAX_TOPOLOGY_ENCODERS} are supported`
        );
    }
    const normalizedTemplates = Array.isArray(templates)
        ? templates.map((template) => ({
            width: alignEvenAtLeastTwo(template?.width),
            height: alignEvenAtLeastTwo(template?.height),
            fps: parseInteger(template?.fps, null, MIN_FPS, MAX_FPS)
        }))
        : null;

    for (let branchIndex = 0; branchIndex < cappedMaxBranches; branchIndex += 1) {
        const divisor = 2 ** (branchIndex + 1);
        const template = normalizedTemplates?.[branchIndex] || null;
        const templateDimensions = template
            ? scaleAspectRatioInsideBox(primaryWidth, primaryHeight, template.width, template.height)
            : null;
        const fallbackDimensions = deriveFallbackTopologyBranchDimensions(primaryWidth, primaryHeight, divisor);
        let derivedWidth = Number.isInteger(templateDimensions?.width)
            ? templateDimensions.width
            : null;
        if (!Number.isInteger(derivedWidth) && Number.isInteger(fallbackDimensions?.width)) {
            derivedWidth = fallbackDimensions.width;
        }
        let derivedHeight = Number.isInteger(templateDimensions?.height)
            ? templateDimensions.height
            : null;
        if (!Number.isInteger(derivedHeight) && Number.isInteger(fallbackDimensions?.height)) {
            derivedHeight = fallbackDimensions.height;
        }
        const derivedFps = template?.fps || parseInteger(
            Math.round(primaryFps / divisor),
            null,
            MIN_FPS,
            MAX_FPS
        );

        if (
            (
                derivedWidth >= previousWidth ||
                derivedHeight >= previousHeight ||
                derivedWidth > primaryWidth ||
                derivedHeight > primaryHeight
            ) &&
            fallbackDimensions
        ) {
            derivedWidth = fallbackDimensions.width;
            derivedHeight = fallbackDimensions.height;
        }

        if (
            !Number.isInteger(derivedWidth)
            || !Number.isInteger(derivedHeight)
            || !Number.isInteger(derivedFps)
        ) {
            continue;
        }

        if (
            derivedWidth >= previousWidth
            || derivedHeight >= previousHeight
            || derivedFps >= previousFps
            || derivedWidth > primaryWidth
            || derivedHeight > primaryHeight
            || derivedWidth < MIN_TOPOLOGY_BRANCH_WIDTH
            || derivedHeight < MIN_TOPOLOGY_BRANCH_HEIGHT
            || derivedFps < MIN_TOPOLOGY_BRANCH_FPS
        ) {
            continue;
        }

        const derivedPixelRate = derivedWidth * derivedHeight * derivedFps;
        const pixelRateRatio = primaryPixelRate > 0
            ? derivedPixelRate / primaryPixelRate
            : 0;
        const derivedBitrate = clamp(
            Math.round(primaryBitrate * Math.pow(Math.max(pixelRateRatio, 0), TOPOLOGY_BRANCH_BITRATE_SCALE_EXPONENT)),
            MIN_BITRATE_BPS,
            primaryBitrate
        );

        branches.push({
            width: derivedWidth,
            height: derivedHeight,
            fps: derivedFps,
            bitrate: derivedBitrate,
            temporalLayerCount: deriveTopologyTemporalLayerCount(derivedFps)
        });

        previousWidth = derivedWidth;
        previousHeight = derivedHeight;
        previousFps = derivedFps;
    }

    return branches;
}

function assertSupportedTopologyBranchCount(branches, context = 'topology branches') {
    if (!Array.isArray(branches) || branches.length <= MAX_TOPOLOGY_SECONDARY_BRANCHES) {
        return branches;
    }

    throw new Error(
        `${context} exceeds the supported encoder count: `
        + `received ${branches.length + 1} total encoders, `
        + `but only ${MAX_TOPOLOGY_ENCODERS} are supported`
    );
}

function assertSupportedSimulcastLayerCount(layers, context = 'simulcast layers') {
    if (!Array.isArray(layers) || layers.length <= MAX_NATIVE_SENDER_SIMULCAST_LAYERS) {
        return layers;
    }

    throw new Error(
        `${context} exceeds the supported encoder count: `
        + `received ${layers.length} layers, `
        + `but only ${MAX_NATIVE_SENDER_SIMULCAST_LAYERS} are supported`
    );
}

function assertSimulcastLayerIdentity(layers, context = 'simulcast layers') {
    if (!Array.isArray(layers) || layers.length === 0) {
        return layers;
    }

    const branchIndexes = new Set();
    const rids = new Set();
    let primaryCount = 0;

    for (const [index, layer] of layers.entries()) {
        if (!layer || typeof layer !== 'object') {
            throw new Error(`${context}[${index}] must be an object`);
        }
        if (!Number.isInteger(layer.branchIndex) || layer.branchIndex < 0) {
            throw new Error(`${context}[${index}] is missing a valid branchIndex`);
        }
        if (branchIndexes.has(layer.branchIndex)) {
            throw new Error(`${context} contains duplicate branchIndex ${layer.branchIndex}`);
        }
        branchIndexes.add(layer.branchIndex);
        if (layer.branchIndex === 0) {
            primaryCount += 1;
        }

        if (typeof layer.rid !== 'string' || !layer.rid.trim()) {
            throw new Error(`${context}[${index}] is missing a valid rid`);
        }
        if (rids.has(layer.rid)) {
            throw new Error(`${context} contains duplicate rid ${layer.rid}`);
        }
        rids.add(layer.rid);
    }

    if (primaryCount !== 1) {
        throw new Error(`${context} must contain exactly one primary layer with branchIndex 0`);
    }

    return layers;
}

function resolveEffectiveTopologyBranches(captureParams = {}, options = {}) {
    if (normalizePipelineMode(captureParams?.pipelineMode) !== 'topology') {
        return assertSupportedTopologyBranchCount(
            normalizeTopologyBranches(captureParams?.topologyBranches),
            'captureParams.topologyBranches'
        );
    }

    const explicitTopologyBranches = assertSupportedTopologyBranchCount(
        normalizeTopologyBranches(captureParams?.topologyBranches),
        'captureParams.topologyBranches'
    );
    if (Array.isArray(explicitTopologyBranches) && explicitTopologyBranches.length > 0) {
        return explicitTopologyBranches;
    }

    const autoDeriveLayers = parseBoolean(
        captureParams?.topologyAutoDeriveLayers,
        DEFAULT_ADVANCED_SETTINGS.topologyAutoDeriveLayers
    );
    if (!autoDeriveLayers) {
        return explicitTopologyBranches;
    }

    return assertSupportedTopologyBranchCount(deriveTopologyBranchesFromPrimary({
        width: captureParams?.width,
        height: captureParams?.height,
        fps: captureParams?.fps,
        bitrate: captureParams?.bitrate,
        templates: options?.templates
    }), 'derived topology branches');
}

function normalizeNativeSenderSimulcastLayers(value) {
    if (value !== undefined && value !== null && !Array.isArray(value)) {
        throw new TypeError('nativeSenderProduceOptions.simulcastLayers must be an array');
    }
    if (!Array.isArray(value)) {
        return null;
    }

    value.forEach(assertSimulcastLayerInput);
    return value
        .map((layer, index) => {
            if (!layer || typeof layer !== 'object') {
                throw new Error(`nativeSenderProduceOptions.simulcastLayers[${index}] must be an object`);
            }

            if (!Number.isInteger(layer.branchIndex) || layer.branchIndex < 0) {
                throw new Error(
                    `nativeSenderProduceOptions.simulcastLayers[${index}] `
                    + 'is missing a valid branchIndex'
                );
            }

            const branchIndex = parseInteger(layer.branchIndex, null, 0, 8);
            const width = normalizeOptionalDimension(layer.width, null, 7680);
            const height = normalizeOptionalDimension(layer.height, null, 4320);
            const maxBitrate = parseInteger(layer.maxBitrate, null, MIN_BITRATE_BPS, MAX_BITRATE_BPS);
            const minBitrate = parseInteger(layer.minBitrate, null, MIN_BITRATE_BPS, maxBitrate || MAX_BITRATE_BPS);
            const maxFramerate = parseInteger(layer.maxFramerate, null, MIN_FPS, MAX_FPS);
            const temporalLayerCount = parseInteger(
                layer.temporalLayerCount,
                parseTemporalLayerCountFromScalabilityMode(layer.scalabilityMode, 1),
                1,
                3
            );
            const startBitrateKbps = parseInteger(
                layer.startBitrateKbps,
                maxBitrate ? Math.max(100, Math.round(maxBitrate / 1000)) : null,
                100,
                Math.round(MAX_BITRATE_BPS / 1000)
            );
            if (typeof layer.rid !== 'string' || !layer.rid.trim()) {
                throw new Error(
                    `nativeSenderProduceOptions.simulcastLayers[${index}] is missing a valid rid`
                );
            }
            const rid = layer.rid.trim();
            if (typeof layer.scalabilityMode !== 'string' || !layer.scalabilityMode.trim()) {
                throw new Error(
                    `nativeSenderProduceOptions.simulcastLayers[${index}] is missing a valid scalabilityMode`
                );
            }
            const scalabilityMode = layer.scalabilityMode.trim().toUpperCase();
            if (!SUPPORTED_NATIVE_SENDER_SCALABILITY_MODES.includes(scalabilityMode)) {
                throw new Error(
                    `nativeSenderProduceOptions.simulcastLayers[${index}] has unsupported scalabilityMode ${scalabilityMode}`
                );
            }

            if (
                !Number.isInteger(branchIndex)
                || !Number.isInteger(width)
                || !Number.isInteger(height)
                || !Number.isInteger(maxBitrate)
                || !Number.isInteger(maxFramerate)
                || !Number.isInteger(temporalLayerCount)
            ) {
                throw new Error(
                    `nativeSenderProduceOptions.simulcastLayers[${index}] `
                    + 'has invalid width, height, maxBitrate, maxFramerate, or temporalLayerCount'
                );
            }

            return {
                branchIndex,
                width,
                height,
                maxBitrate,
                ...(Number.isInteger(minBitrate) && minBitrate > 0 ? { minBitrate } : {}),
                maxFramerate,
                temporalLayerCount,
                startBitrateKbps: clampStartBitrateKbps(startBitrateKbps, maxBitrate),
                rid,
                scalabilityMode
            };
        });
}

function clampStartBitrateKbps(startBitrateKbps, maxBitrate) {
    const ceilingKbps = Math.max(100, Math.round(Number(maxBitrate) / 1000));
    const requestedKbps = Number.isFinite(Number(startBitrateKbps)) && Number(startBitrateKbps) > 0
        ? Math.max(100, Math.round(Number(startBitrateKbps)))
        : ceilingKbps;
    return Math.min(requestedKbps, ceilingKbps);
}

function compareSimulcastLayers(a, b) {
    const areaDelta = (a.width * a.height) - (b.width * b.height);
    if (areaDelta !== 0) return areaDelta;

    const fpsDelta = (a.maxFramerate || 0) - (b.maxFramerate || 0);
    if (fpsDelta !== 0) return fpsDelta;

    return (a.maxBitrate || 0) - (b.maxBitrate || 0);
}

function getPrimarySimulcastLayer(layers = []) {
    if (!Array.isArray(layers) || layers.length === 0) {
        return null;
    }

    const primaryLayer = layers.find((layer) => Number(layer?.branchIndex) === 0);
    if (primaryLayer) {
        return primaryLayer;
    }

    return layers[layers.length - 1] ?? null;
}

function buildTopologySimulcastLayers(captureParams = {}, nativeSenderProduceOptions = {}) {
    if (normalizePipelineMode(captureParams?.pipelineMode) !== 'topology') {
        return null;
    }

    const topologyBranches = resolveEffectiveTopologyBranches(captureParams);
    if (!Array.isArray(topologyBranches) || topologyBranches.length === 0) {
        return null;
    }

    const primaryWidth = normalizeOptionalDimension(captureParams?.width, null, 7680);
    const primaryHeight = normalizeOptionalDimension(captureParams?.height, null, 4320);
    const primaryMaxFramerate = parseInteger(
        nativeSenderProduceOptions?.maxFramerate,
        parseInteger(captureParams?.fps, null, MIN_FPS, MAX_FPS),
        MIN_FPS,
        MAX_FPS
    );
    const primaryMaxBitrate = parseInteger(
        nativeSenderProduceOptions?.maxBitrate,
        parseInteger(captureParams?.maxBitrate, parseInteger(captureParams?.bitrate, null, MIN_BITRATE_BPS, MAX_BITRATE_BPS), MIN_BITRATE_BPS, MAX_BITRATE_BPS),
        MIN_BITRATE_BPS,
        MAX_BITRATE_BPS
    );
    const primaryTargetBitrate = parseInteger(
        captureParams?.bitrate,
        primaryMaxBitrate,
        MIN_BITRATE_BPS,
        primaryMaxBitrate || MAX_BITRATE_BPS
    );

    if (
        !Number.isInteger(primaryWidth)
        || !Number.isInteger(primaryHeight)
        || !Number.isInteger(primaryMaxFramerate)
        || !Number.isInteger(primaryMaxBitrate)
    ) {
        return null;
    }

    const layers = [
        {
            branchIndex: 0,
            width: primaryWidth,
            height: primaryHeight,
            maxBitrate: primaryMaxBitrate,
            startBitrateKbps: clampStartBitrateKbps(primaryTargetBitrate / 1000, primaryMaxBitrate),
            maxFramerate: primaryMaxFramerate,
            temporalLayerCount: deriveTopologyTemporalLayerCount(primaryMaxFramerate)
        }
    ];

    for (const [index, branch] of topologyBranches.entries()) {
        layers.push({
            branchIndex: index + 1,
            width: branch.width,
            height: branch.height,
            maxBitrate: branch.bitrate,
            maxFramerate: branch.fps,
            temporalLayerCount: branch.temporalLayerCount
        });
    }

    return layers
        .sort(compareSimulcastLayers)
        .map((layer, index) => {
            const scalabilityMode = isHardwareCaptureRequirement(captureParams)
                ? LINUX_HARDWARE_SENDER_SCALABILITY_MODE
                : deriveTopologyScalabilityMode(layer.maxFramerate);
            return {
                ...layer,
                startBitrateKbps: clampStartBitrateKbps(layer.startBitrateKbps, layer.maxBitrate),
                rid: `r${index}`,
                scalabilityMode,
                temporalLayerCount: parseTemporalLayerCountFromScalabilityMode(scalabilityMode, 1)
            };
        });
}

function withDerivedSimulcastLayers(nativeSenderProduceOptions = {}, captureParams = {}) {
    const options = { ...nativeSenderProduceOptions };
    let simulcastLayers = normalizeNativeSenderSimulcastLayers(options.simulcastLayers);

    if (!Array.isArray(simulcastLayers) || simulcastLayers.length === 0) {
        simulcastLayers = buildTopologySimulcastLayers(captureParams, options);
    }

    simulcastLayers = assertSupportedSimulcastLayerCount(
        simulcastLayers,
        'native sender simulcast layers'
    );
    simulcastLayers = assertSimulcastLayerIdentity(
        simulcastLayers,
        'native sender simulcast layers'
    );

    if (!Array.isArray(simulcastLayers) || simulcastLayers.length <= 1) {
        if (!Array.isArray(simulcastLayers) || simulcastLayers.length === 0) {
            delete options.simulcastLayers;
        }
        return options;
    }
    const primaryLayer = getPrimarySimulcastLayer(simulcastLayers);
    const primaryLayerMaxBitrate = parseInteger(
        primaryLayer?.maxBitrate,
        parseInteger(
            captureParams?.maxBitrate,
            parseInteger(captureParams?.bitrate, MIN_BITRATE_BPS, MIN_BITRATE_BPS, MAX_BITRATE_BPS),
            MIN_BITRATE_BPS,
            MAX_BITRATE_BPS
        ),
        MIN_BITRATE_BPS,
        MAX_BITRATE_BPS
    );
    const primaryLayerStartBitrateKbps = parseInteger(
        primaryLayer?.startBitrateKbps,
        Math.max(100, Math.round(primaryLayerMaxBitrate / 1000)),
        100,
        Math.max(100, Math.round(primaryLayerMaxBitrate / 1000))
    );

    // Keep sender-wide bitrate fields anchored to the primary stream budget.
    // The per-layer caps already live on simulcastLayers, so summing the whole
    // ladder here inflates startup and GCC targets well beyond the working
    // single-stream max-alt behavior.
    options.maxBitrate = parseInteger(
        options.maxBitrate,
        primaryLayerMaxBitrate,
        MIN_BITRATE_BPS,
        MAX_BITRATE_BPS
    );
    delete options.minBitrate;
    options.startBitrateKbps = parseInteger(
        options.startBitrateKbps,
        primaryLayerStartBitrateKbps,
        100,
        Math.max(100, Math.round(options.maxBitrate / 1000))
    );
    options.simulcastLayers = simulcastLayers;
    return options;
}

function deriveNativeSenderH264ProfileLevelId({ width, height, fps } = {}) {
    const numericWidth = Number(width);
    const numericHeight = Number(height);
    const numericFps = Number(fps);

    if (!Number.isFinite(numericWidth) || numericWidth <= 0 ||
        !Number.isFinite(numericHeight) || numericHeight <= 0 ||
        !Number.isFinite(numericFps) || numericFps <= 0) {
        return null;
    }

    const macroblocksPerFrame = Math.ceil(numericWidth / 16) * Math.ceil(numericHeight / 16);
    const macroblocksPerSecond = macroblocksPerFrame * numericFps;

    const matchingLevel = H264_LEVEL_LIMITS.find((level) =>
        macroblocksPerFrame <= level.maxFrameMacroblocks &&
        macroblocksPerSecond <= level.maxMacroblocksPerSecond
    ) || H264_LEVEL_LIMITS[H264_LEVEL_LIMITS.length - 1];

    return `${H264_CONSTRAINED_BASELINE_PROFILE_PREFIX}${matchingLevel.levelIdc.toString(16).padStart(2, '0')}`.toLowerCase();
}

function clampNativeSenderH264ProfileLevelIdToSupportedRange(profileLevelId, maximumProfileLevelId = NATIVE_SENDER_MAX_H264_PROFILE_LEVEL_ID) {
    if (typeof maximumProfileLevelId !== 'string' || !/^[0-9a-fA-F]{6}$/.test(maximumProfileLevelId)) {
        return typeof profileLevelId === 'string' && /^[0-9a-fA-F]{6}$/.test(profileLevelId)
            ? profileLevelId.toLowerCase()
            : null;
    }

    const normalizedMaximumProfileLevelId = maximumProfileLevelId.toLowerCase();
    if (typeof profileLevelId !== 'string' || !/^[0-9a-fA-F]{6}$/.test(profileLevelId)) {
        return normalizedMaximumProfileLevelId;
    }

    const normalizedProfileLevelId = profileLevelId.toLowerCase();
    if (normalizedProfileLevelId.slice(0, 4) !== H264_CONSTRAINED_BASELINE_PROFILE_PREFIX) {
        return normalizedMaximumProfileLevelId;
    }

    const requestedLevelIdc = parseInt(normalizedProfileLevelId.slice(4), 16);
    const maximumLevelIdc = parseInt(normalizedMaximumProfileLevelId.slice(4), 16);

    return requestedLevelIdc <= maximumLevelIdc
        ? normalizedProfileLevelId
        : normalizedMaximumProfileLevelId;
}

function applyH264ProfileLevelIdToRouterCapabilities(routerRtpCapabilities, profileLevelId) {
    if (!routerRtpCapabilities || typeof routerRtpCapabilities !== 'object' ||
        typeof profileLevelId !== 'string' || !/^[0-9a-fA-F]{6}$/.test(profileLevelId)) {
        return deepCloneJsonCompatible(routerRtpCapabilities);
    }

    const clonedCapabilities = deepCloneJsonCompatible(routerRtpCapabilities);
    if (!Array.isArray(clonedCapabilities?.codecs)) {
        return clonedCapabilities;
    }

    for (const codec of clonedCapabilities.codecs) {
        if (!codec || typeof codec !== 'object') continue;
        if (String(codec.mimeType || '').toLowerCase() !== 'video/h264') continue;

        codec.parameters = {
            ...(codec.parameters || {}),
            'profile-level-id': profileLevelId.toLowerCase(),
            'level-asymmetry-allowed': 1
        };
    }

    return clonedCapabilities;
}

function assertNativeSenderProduceInput(options) {
    const allowed = new Set([
        'maxBitrate', 'minBitrate', 'maxFramerate', 'startBitrateKbps',
        'h264ProfileLevelId', 'temporalLayerCount', 'scalabilityMode', 'simulcastLayers'
    ]);
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
        throw new TypeError('nativeSenderProduceOptions must be an object');
    }
    for (const key of Object.keys(options)) {
        if (!allowed.has(key)) {
            throw new TypeError(`nativeSenderProduceOptions contains unsupported field "${key}"`);
        }
    }
    for (const [key, minimum, maximum] of [
        ['maxBitrate', MIN_BITRATE_BPS, MAX_BITRATE_BPS],
        ['minBitrate', MIN_BITRATE_BPS, options.maxBitrate ?? MAX_BITRATE_BPS],
        ['maxFramerate', MIN_FPS, MAX_FPS],
        ['startBitrateKbps', 100, Math.ceil(MAX_BITRATE_BPS / 1000)],
        ['temporalLayerCount', 1, 3]
    ]) {
        if (Object.hasOwn(options, key) && (!Number.isInteger(options[key]) || options[key] < minimum || options[key] > maximum)) {
            throw new TypeError(`nativeSenderProduceOptions.${key} must be an integer in [${minimum}, ${maximum}]`);
        }
    }
    if (Object.hasOwn(options, 'h264ProfileLevelId') &&
        (typeof options.h264ProfileLevelId !== 'string' || !/^[0-9a-f]{6}$/.test(options.h264ProfileLevelId))) {
        throw new TypeError('nativeSenderProduceOptions.h264ProfileLevelId must be six lowercase hexadecimal digits');
    }
    if (Object.hasOwn(options, 'scalabilityMode') && !SUPPORTED_NATIVE_SENDER_SCALABILITY_MODES.includes(options.scalabilityMode)) {
        throw new TypeError('nativeSenderProduceOptions.scalabilityMode must be L1T1, L1T2 or L1T3');
    }
    if (options.scalabilityMode && options.temporalLayerCount && Number(options.scalabilityMode.at(-1)) !== options.temporalLayerCount) {
        throw new TypeError('nativeSenderProduceOptions temporal count must match scalabilityMode');
    }
    if (Object.hasOwn(options, 'simulcastLayers')) {
        if (!Array.isArray(options.simulcastLayers) || options.simulcastLayers.length > MAX_NATIVE_SENDER_SIMULCAST_LAYERS) {
            throw new TypeError('nativeSenderProduceOptions.simulcastLayers must be an array of at most three layers');
        }
        options.simulcastLayers.forEach(assertSimulcastLayerInput);
    }
}

function buildNativeSenderProduceOptions(nativeSenderProduceOptions = {}, fallbackCaptureParams = {}) {
    assertNativeSenderProduceInput(nativeSenderProduceOptions);
    assertSupportedCaptureSettings(fallbackCaptureParams);
    let normalizedSimulcastLayers = normalizeNativeSenderSimulcastLayers(
        nativeSenderProduceOptions?.simulcastLayers
    );
    normalizedSimulcastLayers = applyCaptureTemporalLayerCountToSimulcastLayers(
        normalizedSimulcastLayers,
        fallbackCaptureParams
    );
    const maxBitrate = parseInteger(
        nativeSenderProduceOptions?.maxBitrate,
        parseInteger(fallbackCaptureParams?.maxBitrate, 50_000_000, MIN_BITRATE_BPS, MAX_BITRATE_BPS),
        MIN_BITRATE_BPS,
        MAX_BITRATE_BPS
    );
    const maxFramerate = parseInteger(
        nativeSenderProduceOptions?.maxFramerate,
        parseInteger(fallbackCaptureParams?.fps, 120, MIN_FPS, MAX_FPS),
        MIN_FPS,
        MAX_FPS
    );
    const startBitrateKbps = Math.min(
        Math.max(
            100,
            parseInteger(
                nativeSenderProduceOptions?.startBitrateKbps,
                Math.max(100, Math.round(maxBitrate / 1000)),
                100,
                Math.round(MAX_BITRATE_BPS / 1000)
            )
        ),
        Math.max(100, Math.round(maxBitrate / 1000))
    );
    const rawProfileLevelId = typeof nativeSenderProduceOptions?.h264ProfileLevelId === 'string'
        ? nativeSenderProduceOptions.h264ProfileLevelId.trim().toLowerCase()
        : null;
    const options = {
        maxBitrate,
        maxFramerate,
        startBitrateKbps
    };

    if (Object.hasOwn(nativeSenderProduceOptions, 'minBitrate')) {
        options.minBitrate = nativeSenderProduceOptions.minBitrate;
    }
    if (/^[0-9a-f]{6}$/.test(rawProfileLevelId || '')) {
        options.h264ProfileLevelId = rawProfileLevelId;
    }
    if (Number.isInteger(fallbackCaptureParams?.temporalLayerCount) && !isHardwareCaptureRequirement(fallbackCaptureParams)) {
        options.temporalLayerCount = clamp(fallbackCaptureParams.temporalLayerCount, 1, 3);
    }
    if (Array.isArray(normalizedSimulcastLayers) && normalizedSimulcastLayers.length > 0) {
        options.simulcastLayers = normalizedSimulcastLayers;
    } else {
        const singleStreamScalabilityMode = deriveSingleStreamScalabilityMode(
            nativeSenderProduceOptions,
            fallbackCaptureParams
        );
        const temporalLayerCount = parseTemporalLayerCountFromScalabilityMode(singleStreamScalabilityMode, 1);
        if (temporalLayerCount > 1) {
            options.temporalLayerCount = temporalLayerCount;
            options.scalabilityMode = singleStreamScalabilityMode;
        }
    }

    return withDerivedSimulcastLayers(options, fallbackCaptureParams);
}

function buildNativeCaptureStartOptions(captureType, captureParams = {}, audioOptions = null) {
    assertSupportedCaptureSettings(captureParams);
    if (audioOptions !== null) {
        assertExactNestedFields(audioOptions, ['audioMode', 'audioProcessIds'], 'audioOptions');
    }
    const resolvedTopologyBranches = resolveEffectiveTopologyBranches(captureParams);
    const isTopology = normalizePipelineMode(captureParams?.pipelineMode) === 'topology';
    const alignedWidth = isTopology ? alignEvenAtLeastTwo(captureParams?.width) : captureParams?.width;
    const alignedHeight = isTopology ? alignEvenAtLeastTwo(captureParams?.height) : captureParams?.height;
    const defaultWidth = Number.isInteger(DEFAULT_ADVANCED_SETTINGS.width)
        ? DEFAULT_ADVANCED_SETTINGS.width
        : PRESET_PROFILES.high.width;
    const defaultHeight = Number.isInteger(DEFAULT_ADVANCED_SETTINGS.height)
        ? DEFAULT_ADVANCED_SETTINGS.height
        : PRESET_PROFILES.high.height;
    const width = parseInteger(alignedWidth, defaultWidth, 2, 7680);
    const height = parseInteger(alignedHeight, defaultHeight, 2, 4320);
    const fps = parseInteger(captureParams?.fps, 120, MIN_FPS, MAX_FPS);
    const bitrate = parseInteger(captureParams?.bitrate, 50_000_000, MIN_BITRATE_BPS, MAX_BITRATE_BPS);
    const minBitrate = Number.isFinite(Number(captureParams?.minBitrate))
        ? parseInteger(captureParams.minBitrate, PRESET_PROFILES.high.minBitrateBps, MIN_BITRATE_BPS, MAX_BITRATE_BPS)
        : PRESET_PROFILES.high.minBitrateBps;
    const maxBitrate = Number.isFinite(Number(captureParams?.maxBitrate))
        ? parseInteger(captureParams.maxBitrate, PRESET_PROFILES.high.maxBitrateBps, MIN_BITRATE_BPS, MAX_BITRATE_BPS)
        : PRESET_PROFILES.high.maxBitrateBps;
    const temporalLayerCount = readLinuxCaptureEncoderRequirement(captureParams) === 'hardware'
        ? LINUX_HARDWARE_CAPTURE_TEMPORAL_LAYER_COUNT
        : parseInteger(captureParams?.temporalLayerCount, 1, 1, 3);
    const useDefaultMaxNumRefFrame = parseBoolean(captureParams?.useDefaultMaxNumRefFrame, false);
    const maxNumRefFrame = parseInteger(captureParams?.maxNumRefFrame, null, 0, 16);
    const gopSize = parseInteger(captureParams?.gopSize, DEFAULT_ADVANCED_SETTINGS.gopSize, 1, 600);
    for (const branch of resolvedTopologyBranches || []) {
        if (branch.width > width || branch.height > height) {
            throw new TypeError('capture.topology branch dimensions cannot exceed the primary');
        }
    }
    const bFrames = 0;
    const enableCABAC = parseBoolean(captureParams?.enableCABAC, DEFAULT_ADVANCED_SETTINGS.enableCABAC);
    const lowLatencyMode = parseBoolean(captureParams?.lowLatencyMode, DEFAULT_ADVANCED_SETTINGS.lowLatencyMode);
    const rateControlMode = [0, 1, 2, 4].includes(captureParams?.rateControlMode)
        ? captureParams.rateControlMode
        : 0;
    const audioMode = typeof audioOptions?.audioMode === 'string' && audioOptions.audioMode.trim()
        ? audioOptions.audioMode.trim().toLowerCase()
        : (captureType === 'monitor' ? 'system' : 'auto');
    const audio = audioMode === 'process'
        ? {
            mode: audioMode,
            processIds: Array.isArray(audioOptions?.audioProcessIds) ? audioOptions.audioProcessIds : []
        }
        : { mode: audioMode };
    return {
        capture: {
            width: width + (width % 2),
            height: height + (height % 2),
            fps,
            bitrate,
            minBitrate,
            maxBitrate,
            temporalLayerCount,
            useDefaultMaxNumRefFrame,
            maxNumRefFrame,
            gopSize,
            bFrames,
            enableCABAC,
            lowLatencyMode,
            rateControlMode,
            encoderRequirement: readLinuxCaptureEncoderRequirement(captureParams),
            topology: {
                mode: isTopology ? 'topology' : 'direct',
                branches: Array.isArray(resolvedTopologyBranches) && resolvedTopologyBranches.length > 0
                    ? resolvedTopologyBranches
                    : []
            }
        },
        audio
    };
}

function normalizeAdvancedSettings(rawSettings = {}) {
    assertSupportedCaptureSettings(rawSettings);
    const normalized = {
        width: normalizeOptionalDimension(rawSettings.width, DEFAULT_ADVANCED_SETTINGS.width, 7680),
        height: normalizeOptionalDimension(rawSettings.height, DEFAULT_ADVANCED_SETTINGS.height, 4320),
        pipelineMode: normalizePipelineMode(rawSettings.pipelineMode),
        topologyBranches: normalizeTopologyBranches(rawSettings.topologyBranches),
        topologyAutoDeriveLayers: parseBoolean(
            rawSettings.topologyAutoDeriveLayers,
            DEFAULT_ADVANCED_SETTINGS.topologyAutoDeriveLayers
        ),
        fps: parseInteger(rawSettings.fps, DEFAULT_ADVANCED_SETTINGS.fps, MIN_FPS, MAX_FPS),
        bitrate: parseInteger(rawSettings.bitrate, DEFAULT_ADVANCED_SETTINGS.bitrate, MIN_BITRATE_BPS, MAX_BITRATE_BPS),
        gopSize: parseInteger(rawSettings.gopSize, DEFAULT_ADVANCED_SETTINGS.gopSize, 1, 600),
        bFrames: 0,
        minBitrate: parseInteger(rawSettings.minBitrate, DEFAULT_ADVANCED_SETTINGS.minBitrate, MIN_BITRATE_BPS, MAX_BITRATE_BPS),
        maxBitrate: parseInteger(rawSettings.maxBitrate, DEFAULT_ADVANCED_SETTINGS.maxBitrate, MIN_BITRATE_BPS, MAX_BITRATE_BPS),
        enableCABAC: parseBoolean(rawSettings.enableCABAC, DEFAULT_ADVANCED_SETTINGS.enableCABAC),
        lowLatencyMode: parseBoolean(rawSettings.lowLatencyMode, DEFAULT_ADVANCED_SETTINGS.lowLatencyMode),
        rateControlMode: normalizeOptionalRateControlMode(rawSettings.rateControlMode),
        useDefaultMaxNumRefFrame: parseBoolean(
            rawSettings.useDefaultMaxNumRefFrame,
            DEFAULT_ADVANCED_SETTINGS.useDefaultMaxNumRefFrame
        ),
        maxNumRefFrame: parseInteger(rawSettings.maxNumRefFrame, DEFAULT_ADVANCED_SETTINGS.maxNumRefFrame, 0, 16),
        temporalLayerCount: parseInteger(rawSettings.temporalLayerCount, DEFAULT_ADVANCED_SETTINGS.temporalLayerCount, 1, 3)
    };

    if ((normalized.width === null) !== (normalized.height === null)) {
        normalized.width = DEFAULT_ADVANCED_SETTINGS.width;
        normalized.height = DEFAULT_ADVANCED_SETTINGS.height;
    }

    if (normalized.minBitrate > normalized.maxBitrate) {
        normalized.minBitrate = normalized.maxBitrate;
    }

    normalized.bitrate = clamp(normalized.bitrate, normalized.minBitrate, normalized.maxBitrate);

    if (normalized.pipelineMode !== 'topology') {
        normalized.topologyBranches = DEFAULT_ADVANCED_SETTINGS.topologyBranches;
    }

    return normalized;
}

function normalizeAdminPolicy(policy) {
    if (!policy || typeof policy !== 'object') {
        return {
            enabled: false,
            effectiveCapBitrateBps: null,
            maxBitrateKbps: null,
            clamped: false,
            changed: false,
            encodingCount: 0,
            warning: ''
        };
    }

    const parsedEnabled = parseBoolean(policy?.enabled, null);
    const normalizedCap = parseInteger(
        policy?.effectiveCapBitrateBps,
        null,
        MIN_BITRATE_BPS,
        MAX_BITRATE_BPS
    );
    const enabled = parsedEnabled === null
        ? Boolean(normalizedCap)
        : parsedEnabled;
    const cap = parseInteger(
        normalizedCap,
        MAX_BITRATE_BPS,
        MIN_BITRATE_BPS,
        MAX_BITRATE_BPS
    );
    const maxBitrateKbps = parseInteger(
        policy?.maxBitrateKbps,
        Number.isFinite(Number(cap)) ? Math.round(Number(cap) / 1000) : null,
        1,
        Math.round(MAX_BITRATE_BPS / 1000)
    );
    const clamped = parseBoolean(policy?.clamped, false);
    const warning = typeof policy?.warning === 'string'
        ? policy.warning.trim()
        : '';

    const normalized = {
        enabled,
        effectiveCapBitrateBps: enabled ? cap : null,
        maxBitrateKbps: enabled ? maxBitrateKbps : null,
        clamped,
        changed: parseBoolean(policy?.changed, clamped),
        encodingCount: parseInteger(policy?.encodingCount, 0, 0, 1000),
        warning
    };

    if (!normalized.warning && normalized.clamped && normalized.maxBitrateKbps) {
        normalized.warning = `Screen share bitrate capped at ${Math.round(normalized.maxBitrateKbps)} kbps by server policy.`;
    }

    return normalized;
}

function getNormalizedVideoDimensions(videoSettings) {
    const sourceWidth = Number(videoSettings?.width);
    const sourceHeight = Number(videoSettings?.height);
    if (!Number.isFinite(sourceWidth) || !Number.isFinite(sourceHeight) || sourceWidth <= 0 || sourceHeight <= 0) {
        return null;
    }

    return {
        width: Math.max(2, Math.round(sourceWidth)),
        height: Math.max(2, Math.round(sourceHeight))
    };
}

function resolvePresetOutputDimensions(presetProfile, videoSettings) {
    const sourceDimensions = getNormalizedVideoDimensions(videoSettings);
    if (presetProfile?.id === 'max') {
        return {
            useSource: true,
            width: sourceDimensions?.width ?? null,
            height: sourceDimensions?.height ?? null
        };
    }

    if (!presetProfile) {
        return {
            useSource: true,
            width: sourceDimensions?.width ?? null,
            height: sourceDimensions?.height ?? null
        };
    }

    if (sourceDimensions &&
        sourceDimensions.width <= presetProfile.width &&
        sourceDimensions.height <= presetProfile.height) {
        return {
            useSource: true,
            width: sourceDimensions.width,
            height: sourceDimensions.height
        };
    }

    const scaledDimensions = sourceDimensions
        ? scaleAspectRatioInsideBox(
            sourceDimensions.width,
            sourceDimensions.height,
            presetProfile.width,
            presetProfile.height
        )
        : {
            width: presetProfile.width,
            height: presetProfile.height
        };

    return {
        useSource: false,
        width: scaledDimensions.width,
        height: scaledDimensions.height
    };
}

function computeScaleResolutionDownBy(videoSettings, outputDimensions) {
    if (!videoSettings || !outputDimensions || outputDimensions.useSource) return 1;

    const sourceDimensions = getNormalizedVideoDimensions(videoSettings);
    if (!sourceDimensions) return 1;

    const widthRatio = sourceDimensions.width / outputDimensions.width;
    const heightRatio = sourceDimensions.height / outputDimensions.height;
    const ratio = Math.max(widthRatio, heightRatio);

    if (!Number.isFinite(ratio) || ratio <= 1) return 1;
    return Math.round(ratio * 100) / 100;
}

function buildPresetResolvedConfig({
    presetProfile,
    advancedSettings,
    videoSettings
}) {
    const outputDimensions = resolvePresetOutputDimensions(presetProfile, videoSettings);
    const startBitrateKbps = Math.max(100, Math.round(Math.min(
        presetProfile.targetBitrateBps,
        NATIVE_SENDER_INITIAL_BITRATE_BPS
    ) / 1000));
    const scaleResolutionDownBy = computeScaleResolutionDownBy(videoSettings, outputDimensions);
    const captureParamsOverrides = presetProfile.captureParamsOverrides || {};
    const requiredH264ProfileLevelId = deriveNativeSenderH264ProfileLevelId({
        width: outputDimensions.width,
        height: outputDimensions.height,
        fps: presetProfile.fps
    });
    const h264ProfileLevelId = clampNativeSenderH264ProfileLevelIdToSupportedRange(requiredH264ProfileLevelId);
    const captureParams = {
        width: outputDimensions.useSource ? null : outputDimensions.width,
        height: outputDimensions.useSource ? null : outputDimensions.height,
        pipelineMode: advancedSettings.pipelineMode,
        topologyBranches: advancedSettings.topologyBranches,
        topologyAutoDeriveLayers: advancedSettings.topologyAutoDeriveLayers,
        fps: presetProfile.fps,
        bitrate: presetProfile.targetBitrateBps,
        minBitrate: presetProfile.minBitrateBps || Math.max(MIN_BITRATE_BPS, Math.round(presetProfile.targetBitrateBps * 0.5)),
        maxBitrate: presetProfile.maxBitrateBps,
        gopSize: advancedSettings.gopSize,
        bFrames: advancedSettings.bFrames,
        enableCABAC: advancedSettings.enableCABAC,
        lowLatencyMode: advancedSettings.lowLatencyMode,
        rateControlMode: advancedSettings.rateControlMode,
        useDefaultMaxNumRefFrame: advancedSettings.useDefaultMaxNumRefFrame,
        maxNumRefFrame: advancedSettings.maxNumRefFrame,
        temporalLayerCount: advancedSettings.temporalLayerCount,
        ...captureParamsOverrides
    };

    if (captureParams.pipelineMode === 'topology') {
        const resolvedTopologyWidth = alignEvenAtLeastTwo(captureParams.width ?? outputDimensions.width);
        const resolvedTopologyHeight = alignEvenAtLeastTwo(captureParams.height ?? outputDimensions.height);
        if (Number.isInteger(resolvedTopologyWidth) && Number.isInteger(resolvedTopologyHeight)) {
            captureParams.width = resolvedTopologyWidth;
            captureParams.height = resolvedTopologyHeight;
        }
        captureParams.topologyBranches = resolveEffectiveTopologyBranches(captureParams, {
            templates: presetProfile?.topologyDerivedBranchTemplates
        });
    }

    if (captureParams.minBitrate > captureParams.maxBitrate) {
        captureParams.minBitrate = captureParams.maxBitrate;
    }
    captureParams.bitrate = clamp(captureParams.bitrate, captureParams.minBitrate, captureParams.maxBitrate);

    const nativeSenderProduceOptions = buildNativeSenderProduceOptions({
        maxBitrate: presetProfile.maxBitrateBps,
        maxFramerate: presetProfile.fps,
        startBitrateKbps,
        h264ProfileLevelId
    }, captureParams);
    applyDerivedTemporalLayerSettings(captureParams, nativeSenderProduceOptions);

    return {
        captureParams,
        nativeSenderProduceOptions,
        transportEncoding: {
            maxBitrate: presetProfile.maxBitrateBps,
            maxFramerate: presetProfile.fps,
            startBitrateKbps,
            scaleResolutionDownBy
        },
        diagnostics: {
            targetResolution: captureParams.width && captureParams.height
                ? `${captureParams.width}x${captureParams.height}`
                : outputDimensions.width && outputDimensions.height
                    ? `${outputDimensions.width}x${outputDimensions.height}`
                : 'source',
            targetBitrateBps: presetProfile.targetBitrateBps,
            targetMaxBitrateBps: presetProfile.maxBitrateBps,
            targetFps: presetProfile.fps,
            h264ProfileLevelId,
            requiredH264ProfileLevelId
        }
    };
}

function buildAdvancedResolvedConfig(advancedSettings) {
    const startBitrateKbps = Math.max(100, Math.round(Math.min(
        advancedSettings.bitrate,
        NATIVE_SENDER_INITIAL_BITRATE_BPS
    ) / 1000));
    const requiredH264ProfileLevelId = deriveNativeSenderH264ProfileLevelId({
        width: advancedSettings.width,
        height: advancedSettings.height,
        fps: advancedSettings.fps
    });
    const h264ProfileLevelId = clampNativeSenderH264ProfileLevelIdToSupportedRange(requiredH264ProfileLevelId);
    const captureParams = { ...advancedSettings };
    if (captureParams.pipelineMode === 'topology') {
        captureParams.width = alignEvenAtLeastTwo(captureParams.width);
        captureParams.height = alignEvenAtLeastTwo(captureParams.height);
        captureParams.topologyBranches = resolveEffectiveTopologyBranches(captureParams);
    }
    const targetResolution = Number.isFinite(Number(captureParams.width)) &&
        Number.isFinite(Number(captureParams.height))
        ? `${Math.round(Number(captureParams.width))}x${Math.round(Number(captureParams.height))}`
        : 'source';
    const nativeSenderProduceOptions = buildNativeSenderProduceOptions({
        maxBitrate: advancedSettings.maxBitrate,
        maxFramerate: advancedSettings.fps,
        startBitrateKbps,
        h264ProfileLevelId
    }, captureParams);
    applyDerivedTemporalLayerSettings(captureParams, nativeSenderProduceOptions);

    return {
        captureParams,
        nativeSenderProduceOptions,
        transportEncoding: {
            maxBitrate: advancedSettings.maxBitrate,
            maxFramerate: advancedSettings.fps,
            startBitrateKbps,
            scaleResolutionDownBy: 1
        },
        diagnostics: {
            targetResolution,
            targetBitrateBps: advancedSettings.bitrate,
            targetMaxBitrateBps: advancedSettings.maxBitrate,
            targetFps: advancedSettings.fps,
            h264ProfileLevelId,
            requiredH264ProfileLevelId
        }
    };
}

function clampBitrateValueToCap(value, capBps, onClamped) {
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue) || numericValue <= 0) {
        return value;
    }
    if (numericValue > capBps) {
        onClamped();
        return capBps;
    }
    return numericValue;
}

// Preset rungs ordered from largest to smallest operating point. A capped
// preset re-resolves to the highest rung whose declared minBitrateBps fits the
// cap: each profile's minimum is its feasibility floor for those
// dimensions/fps, and feeding a 4K/120 profile a far smaller budget produces
// an encode the hardware encoder cannot hold (it overshoots the cap instead).
const PRESET_CAP_LADDER = Object.freeze(['max', 'high', 'medium', 'low']);

function selectCapFeasiblePresetProfile(presetProfile, capBps) {
    const minBitrateBps = Number(presetProfile?.minBitrateBps);
    if (!presetProfile || !Number.isFinite(minBitrateBps) || minBitrateBps <= capBps) {
        return presetProfile;
    }
    for (const presetId of PRESET_CAP_LADDER) {
        const ladderProfile = PRESET_PROFILES[presetId];
        if (Number(ladderProfile.minBitrateBps) <= capBps) {
            return ladderProfile;
        }
    }
    return PRESET_PROFILES.low;
}

// The admin cap clamps the resolution INPUTS so every derived value
// (captureParams, simulcast/topology layers, nativeSenderProduceOptions,
// transportEncoding, and the native capture start request that seeds the GCC
// adaptation ceiling) is built from already-capped bitrates. There is no
// post-hoc output clamp.
function applyCapToPresetProfile(presetProfile, capBps, onClamped) {
    if (!presetProfile) {
        return presetProfile;
    }
    const cappedMaxBitrateBps = clampBitrateValueToCap(presetProfile.maxBitrateBps, capBps, onClamped);
    const cappedTargetBitrateBps = clampBitrateValueToCap(presetProfile.targetBitrateBps, capBps, onClamped);
    const minBitrateBps = Number(presetProfile.minBitrateBps);
    return {
        ...presetProfile,
        targetBitrateBps: cappedTargetBitrateBps,
        minBitrateBps: Number.isFinite(minBitrateBps) && minBitrateBps > 0
            ? Math.min(minBitrateBps, cappedMaxBitrateBps)
            : presetProfile.minBitrateBps,
        maxBitrateBps: cappedMaxBitrateBps
    };
}

function applyCapToAdvancedSettings(advancedSettings, capBps, onClamped) {
    const cappedMaxBitrate = clampBitrateValueToCap(advancedSettings.maxBitrate, capBps, onClamped);
    const cappedBitrate = clampBitrateValueToCap(advancedSettings.bitrate, capBps, onClamped);
    const minBitrate = Number(advancedSettings.minBitrate);
    const cappedTopologyBranches = Array.isArray(advancedSettings.topologyBranches)
        ? advancedSettings.topologyBranches.map((branch) => {
            if (!branch || typeof branch !== 'object') {
                return branch;
            }
            return {
                ...branch,
                bitrate: clampBitrateValueToCap(branch.bitrate, capBps, onClamped)
            };
        })
        : advancedSettings.topologyBranches;
    return {
        ...advancedSettings,
        bitrate: cappedBitrate,
        minBitrate: Number.isFinite(minBitrate) && minBitrate > 0 && Number.isFinite(Number(cappedMaxBitrate))
            ? Math.min(minBitrate, Number(cappedMaxBitrate))
            : advancedSettings.minBitrate,
        maxBitrate: cappedMaxBitrate,
        topologyBranches: cappedTopologyBranches
    };
}

function scaleBitrateForAdminWireBudget(value, scale) {
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue) || numericValue <= 0) {
        return value;
    }
    return clamp(Math.round(numericValue * scale), MIN_BITRATE_BPS, MAX_BITRATE_BPS);
}

function scaleStartBitrateKbpsForAdminWireBudget(value, scale, maxBitrateBps) {
    const maxKbps = Math.max(100, Math.round(Number(maxBitrateBps) / 1000));
    const numericValue = Number(value);
    const scaledKbps = Number.isFinite(numericValue) && numericValue > 0
        ? Math.round(numericValue * scale)
        : maxKbps;
    return clamp(scaledKbps, 100, maxKbps);
}

function resolveAggregateClearMaxBitrateBps(nativeSenderProduceOptions) {
    const layers = nativeSenderProduceOptions?.simulcastLayers;
    if (Array.isArray(layers) && layers.length > 0) {
        return layers.reduce((total, layer, index) => {
            const maxBitrate = Number(layer?.maxBitrate);
            if (!Number.isFinite(maxBitrate) || maxBitrate <= 0) {
                throw new Error(`nativeSenderProduceOptions.simulcastLayers[${index}].maxBitrate must be a positive bitrate`);
            }
            return total + maxBitrate;
        }, 0);
    }

    const maxBitrate = Number(nativeSenderProduceOptions?.maxBitrate);
    if (!Number.isFinite(maxBitrate) || maxBitrate <= 0) {
        return null;
    }
    return maxBitrate;
}

function scaleSimulcastLayerForAdminWireBudget(layer, scale) {
    const maxBitrate = scaleBitrateForAdminWireBudget(layer.maxBitrate, scale);
    const nextLayer = {
        ...layer,
        maxBitrate
    };

    if (Number.isFinite(Number(layer.minBitrate)) && Number(layer.minBitrate) > 0) {
        nextLayer.minBitrate = Math.min(
            scaleBitrateForAdminWireBudget(layer.minBitrate, scale),
            maxBitrate
        );
    }

    nextLayer.startBitrateKbps = scaleStartBitrateKbpsForAdminWireBudget(
        layer.startBitrateKbps,
        scale,
        maxBitrate
    );

    return nextLayer;
}

function scaleTopologyBranchesForAdminWireBudget(topologyBranches, scale) {
    if (!Array.isArray(topologyBranches)) {
        return topologyBranches;
    }

    return topologyBranches.map((branch, index) => {
        if (!branch || typeof branch !== 'object') {
            throw new Error(`captureParams.topologyBranches[${index}] must be an object`);
        }
        return {
            ...branch,
            bitrate: scaleBitrateForAdminWireBudget(branch.bitrate, scale)
        };
    });
}

function scaleNativeSenderProduceOptionsForAdminWireBudget(nativeSenderProduceOptions, scale) {
    const scaledOptions = { ...nativeSenderProduceOptions };
    if (Array.isArray(nativeSenderProduceOptions.simulcastLayers)) {
        scaledOptions.simulcastLayers = nativeSenderProduceOptions.simulcastLayers
            .map((layer) => scaleSimulcastLayerForAdminWireBudget(layer, scale));
    }

    const primaryLayer = getPrimarySimulcastLayer(scaledOptions.simulcastLayers);
    const scaledMaxBitrate = scaleBitrateForAdminWireBudget(nativeSenderProduceOptions.maxBitrate, scale);
    scaledOptions.maxBitrate = Number.isFinite(Number(primaryLayer?.maxBitrate))
        ? Math.min(scaledMaxBitrate, Number(primaryLayer.maxBitrate))
        : scaledMaxBitrate;

    if (Number.isFinite(Number(nativeSenderProduceOptions.minBitrate)) && Number(nativeSenderProduceOptions.minBitrate) > 0) {
        scaledOptions.minBitrate = Math.min(
            scaleBitrateForAdminWireBudget(nativeSenderProduceOptions.minBitrate, scale),
            scaledOptions.maxBitrate
        );
    }

    scaledOptions.startBitrateKbps = scaleStartBitrateKbpsForAdminWireBudget(
        nativeSenderProduceOptions.startBitrateKbps,
        scale,
        scaledOptions.maxBitrate
    );

    return scaledOptions;
}

function scaleCaptureParamsForAdminWireBudget(captureParams, scale, primaryMaxBitrateBps) {
    const scaledCaptureParams = {
        ...captureParams,
        topologyBranches: scaleTopologyBranchesForAdminWireBudget(captureParams.topologyBranches, scale)
    };
    const scaledMaxBitrate = scaleBitrateForAdminWireBudget(captureParams.maxBitrate, scale);
    scaledCaptureParams.maxBitrate = Number.isFinite(Number(primaryMaxBitrateBps))
        ? Math.min(scaledMaxBitrate, Number(primaryMaxBitrateBps))
        : scaledMaxBitrate;

    if (Number.isFinite(Number(captureParams.minBitrate)) && Number(captureParams.minBitrate) > 0) {
        scaledCaptureParams.minBitrate = Math.min(
            scaleBitrateForAdminWireBudget(captureParams.minBitrate, scale),
            scaledCaptureParams.maxBitrate
        );
    }

    if (Number.isFinite(Number(captureParams.bitrate)) && Number(captureParams.bitrate) > 0) {
        const scaledBitrate = scaleBitrateForAdminWireBudget(captureParams.bitrate, scale);
        const minBitrate = Number.isFinite(Number(scaledCaptureParams.minBitrate))
            ? Number(scaledCaptureParams.minBitrate)
            : MIN_BITRATE_BPS;
        scaledCaptureParams.bitrate = clamp(scaledBitrate, minBitrate, scaledCaptureParams.maxBitrate);
    }

    return scaledCaptureParams;
}

function scaleTransportEncodingForAdminWireBudget(transportEncoding, scale, primaryMaxBitrateBps) {
    const scaledTransportEncoding = { ...transportEncoding };
    const scaledMaxBitrate = scaleBitrateForAdminWireBudget(transportEncoding.maxBitrate, scale);
    scaledTransportEncoding.maxBitrate = Number.isFinite(Number(primaryMaxBitrateBps))
        ? Math.min(scaledMaxBitrate, Number(primaryMaxBitrateBps))
        : scaledMaxBitrate;
    scaledTransportEncoding.startBitrateKbps = scaleStartBitrateKbpsForAdminWireBudget(
        transportEncoding.startBitrateKbps,
        scale,
        scaledTransportEncoding.maxBitrate
    );
    return scaledTransportEncoding;
}

function applyAdminCapAggregateWireBudget(resolvedConfig, capBps, onClamped) {
    const aggregateClearMaxBitrateBps = resolveAggregateClearMaxBitrateBps(
        resolvedConfig.nativeSenderProduceOptions
    );
    if (!Number.isFinite(Number(aggregateClearMaxBitrateBps)) || Number(aggregateClearMaxBitrateBps) <= 0) {
        return resolvedConfig;
    }

    const estimatedWireMaxBitrateBps = Math.round(
        aggregateClearMaxBitrateBps * ADMIN_CAP_ENCRYPTED_RTP_HEADROOM_RATIO
    );
    if (estimatedWireMaxBitrateBps <= capBps) {
        return {
            ...resolvedConfig,
            diagnostics: {
                ...resolvedConfig.diagnostics,
                aggregateClearMaxBitrateBps,
                estimatedWireMaxBitrateBps,
                adminCapWireHeadroomRatio: ADMIN_CAP_ENCRYPTED_RTP_HEADROOM_RATIO
            }
        };
    }

    const wireBudgetScale = capBps / estimatedWireMaxBitrateBps;
    onClamped();
    const nativeSenderProduceOptions = scaleNativeSenderProduceOptionsForAdminWireBudget(
        resolvedConfig.nativeSenderProduceOptions,
        wireBudgetScale
    );
    const primaryLayer = getPrimarySimulcastLayer(nativeSenderProduceOptions.simulcastLayers);
    const primaryMaxBitrateBps = Number.isFinite(Number(primaryLayer?.maxBitrate))
        ? Number(primaryLayer.maxBitrate)
        : Number(nativeSenderProduceOptions.maxBitrate);
    const captureParams = scaleCaptureParamsForAdminWireBudget(
        resolvedConfig.captureParams,
        wireBudgetScale,
        primaryMaxBitrateBps
    );
    const transportEncoding = scaleTransportEncodingForAdminWireBudget(
        resolvedConfig.transportEncoding,
        wireBudgetScale,
        primaryMaxBitrateBps
    );
    const scaledAggregateClearMaxBitrateBps = resolveAggregateClearMaxBitrateBps(nativeSenderProduceOptions);

    return {
        ...resolvedConfig,
        captureParams,
        nativeSenderProduceOptions,
        transportEncoding,
        diagnostics: {
            ...resolvedConfig.diagnostics,
            targetBitrateBps: captureParams.bitrate,
            targetMaxBitrateBps: captureParams.maxBitrate,
            aggregateClearMaxBitrateBps: scaledAggregateClearMaxBitrateBps,
            estimatedWireMaxBitrateBps: Math.round(
                scaledAggregateClearMaxBitrateBps * ADMIN_CAP_ENCRYPTED_RTP_HEADROOM_RATIO
            ),
            adminCapWireBudgetScale: wireBudgetScale,
            adminCapWireHeadroomRatio: ADMIN_CAP_ENCRYPTED_RTP_HEADROOM_RATIO
        }
    };
}

function resolveScreenShareEncodingSettings({
    featureEnabled = DEFAULT_SCREEN_SHARE_ENCODING.featureEnabled,
    mode = DEFAULT_SCREEN_SHARE_ENCODING.mode,
    preset = DEFAULT_SCREEN_SHARE_ENCODING.preset,
    advanced = {},
    adminPolicy = null,
    videoSettings = null
} = {}) {
    const presetsFeatureEnabled = normalizeFeatureFlag(featureEnabled, DEFAULT_SCREEN_SHARE_ENCODING.featureEnabled);
    const normalizedPreset = normalizePreset(preset, DEFAULT_SCREEN_SHARE_ENCODING.preset);
    const normalizedAdvanced = normalizeAdvancedSettings(advanced);
    const normalizedMode = presetsFeatureEnabled
        ? normalizeMode(mode, DEFAULT_SCREEN_SHARE_ENCODING.mode)
        : 'overrides';

    const policy = normalizeAdminPolicy(adminPolicy);
    const capBps = policy.enabled && Number.isFinite(Number(policy.effectiveCapBitrateBps)) && Number(policy.effectiveCapBitrateBps) > 0
        ? Number(policy.effectiveCapBitrateBps)
        : Infinity;
    let adminCapApplied = false;
    const markClamped = () => {
        adminCapApplied = true;
    };

    const presetProfile = PRESET_PROFILES[normalizedPreset];
    const cappedPresetProfile = capBps === Infinity
        ? presetProfile
        : applyCapToPresetProfile(selectCapFeasiblePresetProfile(presetProfile, capBps), capBps, markClamped);
    const cappedAdvanced = capBps === Infinity
        ? normalizedAdvanced
        : applyCapToAdvancedSettings(normalizedAdvanced, capBps, markClamped);

    let resolvedConfig = normalizedMode === 'overrides'
        ? buildAdvancedResolvedConfig(cappedAdvanced)
        : buildPresetResolvedConfig({
            presetProfile: cappedPresetProfile,
            advancedSettings: cappedAdvanced,
            videoSettings
        });

    if (capBps !== Infinity) {
        resolvedConfig = applyAdminCapAggregateWireBudget(resolvedConfig, capBps, markClamped);
    }

    const adminCapWarning = adminCapApplied
        ? `Screen share bitrate capped at ${Math.round(capBps / 1000)} kbps by server policy.`
        : '';

    return {
        ...resolvedConfig,
        featureEnabled: presetsFeatureEnabled,
        mode: normalizedMode,
        preset: normalizedPreset,
        presetProfile,
        advancedSettings: normalizedAdvanced,
        diagnostics: {
            ...resolvedConfig.diagnostics
        },
        adminPolicy: policy,
        adminCapApplied,
        adminCapWarning
    };
}

const ScreenShareEncodingConfig = Object.freeze({
    MIN_BITRATE_BPS,
    MAX_BITRATE_BPS,
    DEFAULT_ADVANCED_SETTINGS,
    PRESET_PROFILES,
    DEFAULT_SCREEN_SHARE_ENCODING,
    MAX_NATIVE_SENDER_SIMULCAST_LAYERS,
    MAX_TOPOLOGY_ENCODERS,
    MAX_TOPOLOGY_SECONDARY_BRANCHES,
    NATIVE_SENDER_MAX_H264_PROFILE_LEVEL_ID,
    normalizeFeatureFlag,
    normalizeMode,
    normalizePreset,
    normalizeAdvancedSettings,
    normalizeAdminPolicy,
    deriveNativeSenderH264ProfileLevelId,
    clampNativeSenderH264ProfileLevelIdToSupportedRange,
    applyH264ProfileLevelIdToRouterCapabilities,
    deriveTopologyBranchesFromPrimary,
    deriveAvailableVideoLayersFromEncodings,
    deriveVideoLayerCapabilitiesFromProduceOptions,
    buildNativeSenderProduceOptions,
    buildNativeCaptureStartOptions,
    resolveScreenShareEncodingSettings
});

export {
    MIN_BITRATE_BPS,
    MAX_BITRATE_BPS,
    DEFAULT_ADVANCED_SETTINGS,
    PRESET_PROFILES,
    DEFAULT_SCREEN_SHARE_ENCODING,
    MAX_NATIVE_SENDER_SIMULCAST_LAYERS,
    MAX_TOPOLOGY_ENCODERS,
    MAX_TOPOLOGY_SECONDARY_BRANCHES,
    NATIVE_SENDER_MAX_H264_PROFILE_LEVEL_ID,
    normalizeFeatureFlag,
    normalizeMode,
    normalizePreset,
    normalizeAdvancedSettings,
    normalizeAdminPolicy,
    deriveNativeSenderH264ProfileLevelId,
    clampNativeSenderH264ProfileLevelIdToSupportedRange,
    applyH264ProfileLevelIdToRouterCapabilities,
    deriveTopologyBranchesFromPrimary,
    deriveAvailableVideoLayersFromEncodings,
    deriveVideoLayerCapabilitiesFromProduceOptions,
    buildNativeSenderProduceOptions,
    buildNativeCaptureStartOptions,
    resolveScreenShareEncodingSettings,
    ScreenShareEncodingConfig
};

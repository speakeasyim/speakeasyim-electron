export const DEFAULT_MIC_PROCESSING_CONFIG = {
    enabled: true,
    mode: 'dtln-optimized',
    preset: 'high',
    advancedBlend: null,
    inputGain: 0,
    outputVolume: 100,
    gateThresholdDb: -50
};

export const INPUT_GAIN_MIN_DB = -12;
export const INPUT_GAIN_MAX_DB = 24;
export const OUTPUT_VOLUME_MIN = 0;
export const OUTPUT_VOLUME_MAX = 200;
export const GATE_THRESHOLD_MIN_DB = -80;
export const GATE_THRESHOLD_MAX_DB = -20;

export const PRESET_TO_BLEND = {
    low: 0.25,
    medium: 0.5,
    high: 1.0
};

export const MIC_PROCESSING_MODES = Object.freeze([
    'raw',
    'native',
    'native-dtln-light',
    'rnnoise',
    'dtln',
    'dtln-optimized'
]);

export const MIC_PROCESSING_CONFIG_FIELDS = Object.freeze([
    'enabled',
    'mode',
    'preset',
    'advancedBlend',
    'inputGain',
    'outputVolume',
    'gateThresholdDb'
]);

function parseBool(value, fallback) {
    if (typeof value === 'boolean') {
        return value;
    }
    if (typeof value === 'string') {
        if (value.toLowerCase() === 'true') return true;
        if (value.toLowerCase() === 'false') return false;
    }
    return fallback;
}

function clamp(value, min, max) {
    if (!Number.isFinite(value)) {
        return min;
    }
    return Math.min(max, Math.max(min, value));
}

function normalizeMode(mode) {
    return MIC_PROCESSING_MODES.includes(mode)
        ? mode
        : DEFAULT_MIC_PROCESSING_CONFIG.mode;
}

function normalizePreset(preset) {
    return preset === 'low' || preset === 'medium' || preset === 'high'
        ? preset
        : DEFAULT_MIC_PROCESSING_CONFIG.preset;
}

export function normalizeAdvancedBlend(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }

    const numeric = Number(value);
    return Number.isFinite(numeric)
        ? clamp(numeric, 0, 1)
        : null;
}

export function normalizeMicProcessingConfig(rawConfig = {}) {
    const mode = normalizeMode(rawConfig.mode);
    const preset = normalizePreset(rawConfig.preset);
    const advancedBlend = normalizeAdvancedBlend(rawConfig.advancedBlend);

    const inputGainRaw = rawConfig.inputGain;
    const inputGain = Number.isFinite(Number(inputGainRaw))
        ? clamp(Number(inputGainRaw), INPUT_GAIN_MIN_DB, INPUT_GAIN_MAX_DB)
        : DEFAULT_MIC_PROCESSING_CONFIG.inputGain;
    const outputVolumeRaw = rawConfig.outputVolume;
    const outputVolume = Number.isFinite(Number(outputVolumeRaw))
        ? clamp(Number(outputVolumeRaw), OUTPUT_VOLUME_MIN, OUTPUT_VOLUME_MAX)
        : DEFAULT_MIC_PROCESSING_CONFIG.outputVolume;
    const gateThresholdDbRaw = rawConfig.gateThresholdDb;
    const gateThresholdDb = Number.isFinite(Number(gateThresholdDbRaw))
        ? clamp(Number(gateThresholdDbRaw), GATE_THRESHOLD_MIN_DB, GATE_THRESHOLD_MAX_DB)
        : DEFAULT_MIC_PROCESSING_CONFIG.gateThresholdDb;

    return {
        enabled: parseBool(rawConfig.enabled, DEFAULT_MIC_PROCESSING_CONFIG.enabled),
        mode,
        preset,
        advancedBlend,
        inputGain,
        outputVolume,
        gateThresholdDb
    };
}

export function areMicProcessingConfigsEqual(left, right) {
    const normalizedLeft = normalizeMicProcessingConfig(left);
    const normalizedRight = normalizeMicProcessingConfig(right);
    return MIC_PROCESSING_CONFIG_FIELDS.every(
        (field) => normalizedLeft[field] === normalizedRight[field]
    );
}

export function getBlendForConfig(config = {}) {
    const normalized = normalizeMicProcessingConfig(config);
    if (Number.isFinite(normalized.advancedBlend)) {
        return normalized.advancedBlend;
    }
    if (normalized.mode === 'native-dtln-light') {
        return PRESET_TO_BLEND.low;
    }
    return PRESET_TO_BLEND[normalized.preset] ?? PRESET_TO_BLEND[DEFAULT_MIC_PROCESSING_CONFIG.preset];
}

export function getEffectiveMode(config = {}) {
    const normalized = normalizeMicProcessingConfig(config);
    if (!normalized.enabled) {
        return 'raw';
    }
    return normalized.mode;
}

export function getProcessingEngine(config = {}) {
    switch (getEffectiveMode(config)) {
        case 'rnnoise':
            return 'rnnoise';
        case 'dtln':
        case 'dtln-optimized':
        case 'native-dtln-light':
            return 'dtln';
        case 'raw':
        case 'native':
            return 'raw';
        default:
            return 'raw';
    }
}

export function getResamplerMode(config = {}) {
    switch (getEffectiveMode(config)) {
        case 'dtln-optimized':
            return 'optimized';
        case 'dtln':
        case 'native-dtln-light':
            return 'standard';
        case 'raw':
        case 'native':
        case 'rnnoise':
            return 'none';
        default:
            return 'none';
    }
}

export function getInputGainForConfig(config = {}) {
    const normalized = normalizeMicProcessingConfig(config);
    return normalized.inputGain;
}

export function getOutputVolumeForConfig(config = {}) {
    const normalized = normalizeMicProcessingConfig(config);
    return normalized.outputVolume;
}

export function getGateThresholdForConfig(config = {}) {
    const normalized = normalizeMicProcessingConfig(config);
    return normalized.gateThresholdDb;
}

export const MicProcessingConfig = Object.freeze({
    DEFAULT_MIC_PROCESSING_CONFIG,
    MIC_PROCESSING_MODES,
    MIC_PROCESSING_CONFIG_FIELDS,
    PRESET_TO_BLEND,
    INPUT_GAIN_MIN_DB,
    INPUT_GAIN_MAX_DB,
    OUTPUT_VOLUME_MIN,
    OUTPUT_VOLUME_MAX,
    GATE_THRESHOLD_MIN_DB,
    GATE_THRESHOLD_MAX_DB,
    normalizeMicProcessingConfig,
    areMicProcessingConfigsEqual,
    normalizeAdvancedBlend,
    getBlendForConfig,
    getEffectiveMode,
    getProcessingEngine,
    getResamplerMode,
    getInputGainForConfig,
    getOutputVolumeForConfig,
    getGateThresholdForConfig
});

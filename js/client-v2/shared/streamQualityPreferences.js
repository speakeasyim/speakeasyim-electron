export const STREAM_QUALITY_PREFERENCE_KEY = 'features.streamQuality';
export const STREAM_QUALITY_SCREEN_SHARE_PRESETS = Object.freeze(['low', 'medium', 'high', 'max-alt']);
export const STREAM_QUALITY_MODES = Object.freeze(['preset', 'overrides']);
export const STREAM_QUALITY_WEBCAM_RESOLUTIONS = Object.freeze(['qvga', 'vga', 'hd']);
export const STREAM_QUALITY_RECEIVE_QUALITIES = Object.freeze(['low', 'medium', 'high']);

const DEFAULT_ADVANCED_SCREEN_SHARE_SETTINGS = Object.freeze({});

export const DEFAULT_STREAM_QUALITY_PREFERENCES = Object.freeze({
    screenShareSend: Object.freeze({
        featureEnabled: true,
        mode: 'preset',
        preset: 'high',
        advanced: DEFAULT_ADVANCED_SCREEN_SHARE_SETTINGS
    }),
    screenWatchReceive: Object.freeze({
        quality: 'high',
        fps: 'high'
    }),
    webcam: Object.freeze({
        deviceId: '',
        resolution: 'hd'
    })
});

function clonePlainObject(value) {
    return JSON.parse(JSON.stringify(value));
}

function normalizeEnum(value, allowedValues, defaultValue, fieldName) {
    if (value === undefined || value === null) {
        return defaultValue;
    }
    if (!allowedValues.includes(value)) {
        throw new Error(`Invalid ${fieldName}: ${String(value)}`);
    }
    return value;
}

function normalizeBoolean(value, defaultValue, fieldName) {
    if (value === undefined || value === null) {
        return defaultValue;
    }
    if (typeof value !== 'boolean') {
        throw new Error(`Invalid ${fieldName}: expected boolean`);
    }
    return value;
}

function normalizeObject(value, defaultValue, fieldName) {
    if (value === undefined || value === null) {
        return clonePlainObject(defaultValue);
    }
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`Invalid ${fieldName}: expected object`);
    }
    return clonePlainObject(value);
}

function normalizeDeviceId(value) {
    if (value === undefined || value === null) {
        return '';
    }
    if (typeof value !== 'string') {
        throw new Error('Invalid streamQuality.webcam.deviceId: expected string');
    }
    return value;
}

function normalizePreferenceSection(value, fieldName) {
    if (value === undefined || value === null) {
        return {};
    }
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`Invalid ${fieldName}: expected object`);
    }
    return value;
}

function normalizePatchSection(value, fieldName) {
    if (value === undefined) {
        return {};
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`Invalid ${fieldName}: expected object`);
    }
    return value;
}

export function normalizeStreamQualityPreferences(value) {
    if (value === undefined || value === null) {
        return clonePlainObject(DEFAULT_STREAM_QUALITY_PREFERENCES);
    }
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Invalid features.streamQuality preference: expected object');
    }

    const screenShareSend = normalizePreferenceSection(value.screenShareSend, 'streamQuality.screenShareSend');
    const screenWatchReceive = normalizePreferenceSection(value.screenWatchReceive, 'streamQuality.screenWatchReceive');
    const webcam = normalizePreferenceSection(value.webcam, 'streamQuality.webcam');

    return {
        screenShareSend: {
            featureEnabled: normalizeBoolean(
                screenShareSend.featureEnabled,
                DEFAULT_STREAM_QUALITY_PREFERENCES.screenShareSend.featureEnabled,
                'streamQuality.screenShareSend.featureEnabled'
            ),
            mode: normalizeEnum(
                screenShareSend.mode,
                STREAM_QUALITY_MODES,
                DEFAULT_STREAM_QUALITY_PREFERENCES.screenShareSend.mode,
                'streamQuality.screenShareSend.mode'
            ),
            preset: normalizeEnum(
                screenShareSend.preset,
                STREAM_QUALITY_SCREEN_SHARE_PRESETS,
                DEFAULT_STREAM_QUALITY_PREFERENCES.screenShareSend.preset,
                'streamQuality.screenShareSend.preset'
            ),
            advanced: normalizeObject(
                screenShareSend.advanced,
                DEFAULT_STREAM_QUALITY_PREFERENCES.screenShareSend.advanced,
                'streamQuality.screenShareSend.advanced'
            )
        },
        screenWatchReceive: {
            quality: normalizeEnum(
                screenWatchReceive.quality,
                STREAM_QUALITY_RECEIVE_QUALITIES,
                DEFAULT_STREAM_QUALITY_PREFERENCES.screenWatchReceive.quality,
                'streamQuality.screenWatchReceive.quality'
            ),
            fps: normalizeEnum(
                screenWatchReceive.fps,
                STREAM_QUALITY_RECEIVE_QUALITIES,
                DEFAULT_STREAM_QUALITY_PREFERENCES.screenWatchReceive.fps,
                'streamQuality.screenWatchReceive.fps'
            )
        },
        webcam: {
            deviceId: normalizeDeviceId(webcam.deviceId),
            resolution: normalizeEnum(
                webcam.resolution,
                STREAM_QUALITY_WEBCAM_RESOLUTIONS,
                DEFAULT_STREAM_QUALITY_PREFERENCES.webcam.resolution,
                'streamQuality.webcam.resolution'
            )
        }
    };
}

export function mergeStreamQualityPreferences(currentValue, patch) {
    const current = normalizeStreamQualityPreferences(currentValue);
    if (patch !== undefined && patch !== null && (typeof patch !== 'object' || Array.isArray(patch))) {
        throw new Error('Invalid stream quality preference patch: expected object');
    }
    const incoming = patch || {};
    const screenShareSendPatch = normalizePatchSection(incoming.screenShareSend, 'streamQuality.screenShareSend');
    const screenWatchReceivePatch = normalizePatchSection(incoming.screenWatchReceive, 'streamQuality.screenWatchReceive');
    const webcamPatch = normalizePatchSection(incoming.webcam, 'streamQuality.webcam');
    return normalizeStreamQualityPreferences({
        screenShareSend: {
            ...current.screenShareSend,
            ...screenShareSendPatch
        },
        screenWatchReceive: {
            ...current.screenWatchReceive,
            ...screenWatchReceivePatch
        },
        webcam: {
            ...current.webcam,
            ...webcamPatch
        }
    });
}

export function getScreenWatchPreferredLayers(streamQualityPreferences) {
    const normalized = normalizeStreamQualityPreferences(streamQualityPreferences);
    const spatialLayerByQuality = {
        low: 0,
        medium: 1,
        high: 2
    };
    const temporalLayerByFps = {
        low: 0,
        medium: 1,
        high: 2
    };
    return {
        spatialLayer: spatialLayerByQuality[normalized.screenWatchReceive.quality],
        temporalLayer: temporalLayerByFps[normalized.screenWatchReceive.fps]
    };
}

'use strict';

const NATIVE_MEDIA_E2EE_VERSION = 'speakeasy-media-e2ee-v4';
const MAX_APP_DATA_JSON_BYTES = 16 * 1024;
const MAX_ID_BYTES = 128;
const MIN_BITRATE_BPS = 100_000;
const MAX_BITRATE_BPS = 300_000_000;
const MIN_FRAMERATE = 1;
const MAX_FRAMERATE = 240;
const MAX_SIMULCAST_LAYERS = 3;
const MAX_WIDTH = 7680;
const MAX_HEIGHT = 4320;
const MIN_START_BITRATE_KBPS = 100;
const MAX_START_BITRATE_KBPS = MAX_BITRATE_BPS / 1000;
const SCALABILITY_MODES = new Set(['L1T1', 'L1T2', 'L1T3']);
const H264_PROFILE_LEVEL_ID_PATTERN = /^[0-9a-f]{6}$/;
const RID_PATTERN = /^[A-Za-z0-9_-]{1,16}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

const COMMON_APP_DATA_KEYS = Object.freeze([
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
    'share',
    'version'
]);
const VIDEO_LAYER_CAPABILITY_KEYS = Object.freeze([
    'spatialLayers',
    'configuredMaxFpsBySpatialLayer',
    'temporalLayerCounts',
    'temporalLayers'
]);
const BINDING_STRING_KEYS = Object.freeze(COMMON_APP_DATA_KEYS.filter((key) => key !== 'share'));
const MEDIA_ENCRYPTION_CONTEXT_KEYS = Object.freeze([
    ...BINDING_STRING_KEYS,
    'frameSigningPrivateKeyBase64Url'
]);
const MEDIA_KEY_INSTALL_KEYS = Object.freeze(['epoch', 'keyBase64Url', 'mlsGroupId', 'roomIncarnationId']);
const VIDEO_REQUEST_KEYS = Object.freeze(['appData', 'encodingOptions', 'mediaEncryptionContext']);
const AUDIO_REQUEST_KEYS = Object.freeze(['appData', 'mediaEncryptionContext']);
const ENCODING_OPTION_KEYS = Object.freeze([
    'h264ProfileLevelId',
    'maxBitrate',
    'maxFramerate',
    'minBitrate',
    'scalabilityMode',
    'simulcastLayers',
    'startBitrateKbps',
    'temporalLayerCount'
]);
const SIMULCAST_REQUIRED_KEYS = Object.freeze([
    'branchIndex',
    'height',
    'maxBitrate',
    'maxFramerate',
    'rid',
    'scalabilityMode',
    'startBitrateKbps',
    'temporalLayerCount',
    'width'
]);
const SIMULCAST_OPTIONAL_KEYS = Object.freeze(['minBitrate']);

function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        for (const nestedValue of Object.values(value)) {
            deepFreeze(nestedValue);
        }
        Object.freeze(value);
    }
    return value;
}

function requireExactObject(value, requiredKeys, optionalKeys, label) {
    if (!isPlainObject(value)) {
        throw new TypeError(`${label} must be a plain object`);
    }
    const allowed = new Set([...requiredKeys, ...optionalKeys]);
    const keys = Object.keys(value);
    const unknown = keys.filter((key) => !allowed.has(key));
    if (unknown.length > 0) {
        throw new TypeError(`${label} has unknown fields: ${unknown.join(', ')}`);
    }
    const missing = requiredKeys.filter((key) => !Object.prototype.hasOwnProperty.call(value, key));
    if (missing.length > 0) {
        throw new TypeError(`${label} requires fields: ${missing.join(', ')}`);
    }
}

function requireCanonicalString(value, label, maxBytes = MAX_ID_BYTES) {
    if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) {
        throw new TypeError(`${label} must be a nonempty canonical string`);
    }
    if (Buffer.byteLength(value, 'utf8') > maxBytes) {
        throw new TypeError(`${label} must not exceed ${maxBytes} UTF-8 bytes`);
    }
    return value;
}

function requireInteger(value, label, minimum, maximum) {
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
        throw new TypeError(`${label} must be an integer from ${minimum} to ${maximum}`);
    }
    return value;
}

function normalizeNativeSenderStatsRequest(...args) {
    if (args.length === 0) {
        return undefined;
    }
    if (args.length !== 1) {
        throw new TypeError('native sender stats request accepts at most one argument');
    }
    const value = args[0];
    requireExactObject(
        value,
        ['producerGeneration', 'rateControlCursor'],
        [],
        'native sender stats request'
    );
    return deepFreeze({
        producerGeneration: requireInteger(
            value.producerGeneration,
            'native sender stats request.producerGeneration',
            0,
            Number.MAX_SAFE_INTEGER
        ),
        rateControlCursor: requireInteger(
            value.rateControlCursor,
            'native sender stats request.rateControlCursor',
            0,
            Number.MAX_SAFE_INTEGER
        )
    });
}

function requireJsonByteLimit(value, label, maxBytes) {
    let json;
    try {
        json = JSON.stringify(value);
    } catch (error) {
        throw new TypeError(`${label} must be JSON serializable: ${error.message}`);
    }
    if (typeof json !== 'string') {
        throw new TypeError(`${label} must be JSON serializable`);
    }
    const byteLength = Buffer.byteLength(json, 'utf8');
    if (byteLength > maxBytes) {
        throw new TypeError(`${label} must not exceed ${maxBytes} JSON bytes`);
    }
}

function isMonotonicPositiveLayerRate(rates, index) {
    const rate = rates[index];
    if (!Number.isFinite(rate)) return false;
    if (rate <= 0) return false;
    if (index > 0 && rate < rates[index - 1]) return false;
    return true;
}

function validateVideoLayerCapabilities(value) {
    requireExactObject(value, VIDEO_LAYER_CAPABILITY_KEYS, [], 'native sender videoLayerCapabilities');
    const spatialLayers = requireInteger(value.spatialLayers, 'native sender spatialLayers', 1, MAX_SIMULCAST_LAYERS);
    const temporalLayers = requireInteger(value.temporalLayers, 'native sender temporalLayers', 1, 3);
    if (!Array.isArray(value.temporalLayerCounts) || value.temporalLayerCounts.length !== spatialLayers) {
        throw new TypeError('native sender temporalLayerCounts must match spatialLayers');
    }
    const temporalLayerCounts = value.temporalLayerCounts.map((count, index) => (
        requireInteger(count, `native sender temporalLayerCounts[${index}]`, 1, temporalLayers)
    ));
    if (Math.max(...temporalLayerCounts) !== temporalLayers) {
        throw new TypeError('native sender temporalLayers must equal the largest declared temporal layer count');
    }
    const rates = value.configuredMaxFpsBySpatialLayer;
    if (!Array.isArray(rates) || rates.length !== spatialLayers || rates.some((rate, index) => !isMonotonicPositiveLayerRate(rates, index))) {
        throw new TypeError('native sender configured rates must be positive, ordered, and match spatialLayers');
    }
    return { spatialLayers, temporalLayers, temporalLayerCounts, configuredMaxFpsBySpatialLayer: [...rates] };
}

function validateAppData(value, { video }) {
    const optionalKeys = video ? ['videoLayerCapabilities'] : [];
    requireExactObject(value, COMMON_APP_DATA_KEYS, optionalKeys, 'native sender appData');
    if (value.share !== true) {
        throw new TypeError('native sender appData.share must be true');
    }
    if (value.version !== NATIVE_MEDIA_E2EE_VERSION) {
        throw new TypeError('native sender appData.version is not supported');
    }
    if (value.mediaSurfaceType !== 'screen_share') {
        throw new TypeError('native sender appData.mediaSurfaceType must be screen_share');
    }
    const appData = {};
    for (const key of BINDING_STRING_KEYS) {
        appData[key] = requireCanonicalString(value[key], `native sender appData.${key}`, 512);
    }
    appData.share = true;
    if (video && Object.prototype.hasOwnProperty.call(value, 'videoLayerCapabilities')) {
        appData.videoLayerCapabilities = validateVideoLayerCapabilities(value.videoLayerCapabilities);
    }
    requireJsonByteLimit(appData, 'native sender appData', MAX_APP_DATA_JSON_BYTES);
    return appData;
}

function requireCanonicalBase64Url(value, label, maxLength) {
    const encoded = requireCanonicalString(value, label, maxLength);
    if (!BASE64URL_PATTERN.test(encoded)) {
        throw new TypeError(`${label} must be canonical base64url`);
    }
    return encoded;
}

function validateNativeSenderMediaEncryptionContext(value) {
    requireExactObject(value, MEDIA_ENCRYPTION_CONTEXT_KEYS, [], 'native sender media encryption context');
    if (value.version !== NATIVE_MEDIA_E2EE_VERSION) {
        throw new TypeError('native sender media encryption version is not supported');
    }
    if (value.mediaSurfaceType !== 'screen_share') {
        throw new TypeError('native sender media encryption mediaSurfaceType must be screen_share');
    }
    const context = {};
    for (const key of BINDING_STRING_KEYS) {
        context[key] = requireCanonicalString(value[key], `native sender media encryption ${key}`, 512);
    }
    context.frameSigningPrivateKeyBase64Url = requireCanonicalBase64Url(
        value.frameSigningPrivateKeyBase64Url,
        'native sender frame signing private key',
        256
    );
    return context;
}

function validateNativeSenderMediaKeyInstall(value) {
    requireExactObject(value, MEDIA_KEY_INSTALL_KEYS, [], 'native sender media key install');
    const keyBase64Url = requireCanonicalBase64Url(value.keyBase64Url, 'native sender media encryption key', 128);
    const keyBytes = Buffer.from(keyBase64Url, 'base64url');
    if (keyBytes.length !== 32 || keyBytes.toString('base64url') !== keyBase64Url) {
        throw new TypeError('native sender media encryption key must decode to 32 bytes');
    }
    return deepFreeze({
        roomIncarnationId: requireCanonicalString(value.roomIncarnationId, 'native sender media key roomIncarnationId', 512),
        mlsGroupId: requireCanonicalString(value.mlsGroupId, 'native sender media key mlsGroupId', 512),
        epoch: requireInteger(value.epoch, 'native sender media key epoch', 0, Number.MAX_SAFE_INTEGER),
        keyBase64Url
    });
}

function validateScalabilityMode(value, label) {
    if (typeof value !== 'string' || !SCALABILITY_MODES.has(value)) {
        throw new TypeError(`${label} must be L1T1, L1T2, or L1T3`);
    }
    return value;
}

function temporalCountForMode(mode) {
    return Number(mode.at(-1));
}

function validateSimulcastLayer(layer, index) {
    requireExactObject(layer, SIMULCAST_REQUIRED_KEYS, SIMULCAST_OPTIONAL_KEYS, `native sender simulcastLayers[${index}]`);
    const branchIndex = requireInteger(layer.branchIndex, `native sender simulcastLayers[${index}].branchIndex`, 0, MAX_SIMULCAST_LAYERS - 1);
    const maxBitrate = requireInteger(layer.maxBitrate, `native sender simulcastLayers[${index}].maxBitrate`, MIN_BITRATE_BPS, MAX_BITRATE_BPS);
    const minBitrate = Object.prototype.hasOwnProperty.call(layer, 'minBitrate')
        ? requireInteger(layer.minBitrate, `native sender simulcastLayers[${index}].minBitrate`, MIN_BITRATE_BPS, maxBitrate)
        : null;
    const startBitrateKbps = requireInteger(
        layer.startBitrateKbps,
        `native sender simulcastLayers[${index}].startBitrateKbps`,
        MIN_START_BITRATE_KBPS,
        Math.min(MAX_START_BITRATE_KBPS, Math.ceil(maxBitrate / 1000))
    );
    const scalabilityMode = validateScalabilityMode(layer.scalabilityMode, `native sender simulcastLayers[${index}].scalabilityMode`);
    const temporalLayerCount = requireInteger(layer.temporalLayerCount, `native sender simulcastLayers[${index}].temporalLayerCount`, 1, 3);
    if (temporalLayerCount !== temporalCountForMode(scalabilityMode)) {
        throw new TypeError(`native sender simulcastLayers[${index}] temporal count must match scalabilityMode`);
    }
    if (typeof layer.rid !== 'string' || !RID_PATTERN.test(layer.rid)) {
        throw new TypeError(`native sender simulcastLayers[${index}].rid must be 1-16 canonical ASCII characters`);
    }
    return {
        branchIndex,
        width: requireInteger(layer.width, `native sender simulcastLayers[${index}].width`, 1, MAX_WIDTH),
        height: requireInteger(layer.height, `native sender simulcastLayers[${index}].height`, 1, MAX_HEIGHT),
        maxBitrate,
        ...(minBitrate === null ? {} : { minBitrate }),
        maxFramerate: requireInteger(layer.maxFramerate, `native sender simulcastLayers[${index}].maxFramerate`, MIN_FRAMERATE, MAX_FRAMERATE),
        temporalLayerCount,
        startBitrateKbps,
        rid: layer.rid,
        scalabilityMode
    };
}

function validateEncodingOptions(value) {
    requireExactObject(value, ['deferUntilAudioReady'], ENCODING_OPTION_KEYS, 'native sender encodingOptions');
    if (typeof value.deferUntilAudioReady !== 'boolean') {
        throw new TypeError('native sender deferUntilAudioReady must be a boolean');
    }
    const options = { deferUntilAudioReady: value.deferUntilAudioReady };
    if (Object.prototype.hasOwnProperty.call(value, 'maxBitrate')) {
        options.maxBitrate = requireInteger(value.maxBitrate, 'native sender maxBitrate', MIN_BITRATE_BPS, MAX_BITRATE_BPS);
    }
    if (Object.prototype.hasOwnProperty.call(value, 'minBitrate')) {
        options.minBitrate = requireInteger(value.minBitrate, 'native sender minBitrate', MIN_BITRATE_BPS, options.maxBitrate || MAX_BITRATE_BPS);
    }
    if (Object.prototype.hasOwnProperty.call(value, 'maxFramerate')) {
        options.maxFramerate = requireInteger(value.maxFramerate, 'native sender maxFramerate', MIN_FRAMERATE, MAX_FRAMERATE);
    }
    if (Object.prototype.hasOwnProperty.call(value, 'startBitrateKbps')) {
        options.startBitrateKbps = requireInteger(
            value.startBitrateKbps,
            'native sender startBitrateKbps',
            MIN_START_BITRATE_KBPS,
            Math.min(MAX_START_BITRATE_KBPS, options.maxBitrate ? Math.ceil(options.maxBitrate / 1000) : MAX_START_BITRATE_KBPS)
        );
    }
    if (Object.prototype.hasOwnProperty.call(value, 'temporalLayerCount')) {
        options.temporalLayerCount = requireInteger(value.temporalLayerCount, 'native sender temporalLayerCount', 1, 3);
    }
    if (Object.prototype.hasOwnProperty.call(value, 'scalabilityMode')) {
        options.scalabilityMode = validateScalabilityMode(value.scalabilityMode, 'native sender scalabilityMode');
        if (options.temporalLayerCount && options.temporalLayerCount !== temporalCountForMode(options.scalabilityMode)) {
            throw new TypeError('native sender temporalLayerCount must match scalabilityMode');
        }
    }
    if (Object.prototype.hasOwnProperty.call(value, 'h264ProfileLevelId')) {
        if (typeof value.h264ProfileLevelId !== 'string' || !H264_PROFILE_LEVEL_ID_PATTERN.test(value.h264ProfileLevelId)) {
            throw new TypeError('native sender h264ProfileLevelId must be six lowercase hexadecimal digits');
        }
        options.h264ProfileLevelId = value.h264ProfileLevelId;
    }
    if (Object.prototype.hasOwnProperty.call(value, 'simulcastLayers')) {
        if (!Array.isArray(value.simulcastLayers) || value.simulcastLayers.length < 1 || value.simulcastLayers.length > MAX_SIMULCAST_LAYERS) {
            throw new TypeError(`native sender simulcastLayers must contain 1-${MAX_SIMULCAST_LAYERS} layers`);
        }
        options.simulcastLayers = value.simulcastLayers.map(validateSimulcastLayer);
        const branchIndexes = new Set(options.simulcastLayers.map((layer) => layer.branchIndex));
        if (
            branchIndexes.size !== options.simulcastLayers.length
            || Array.from({ length: options.simulcastLayers.length }, (_, index) => index)
                .some((index) => !branchIndexes.has(index))
        ) {
            throw new TypeError('native sender simulcast branch indexes must be unique and contiguous from zero');
        }
        if (new Set(options.simulcastLayers.map((layer) => layer.rid)).size !== options.simulcastLayers.length) {
            throw new TypeError('native sender simulcast layer rids must be unique');
        }
    }
    return options;
}

function assertLayerDeclarationsMatch(appData, encodingOptions) {
    if (!appData.videoLayerCapabilities) {
        return;
    }
    const layers = encodingOptions?.simulcastLayers || null;
    const expectedCounts = layers
        ? layers.map((layer) => layer.temporalLayerCount)
        : [encodingOptions?.temporalLayerCount || temporalCountForMode(encodingOptions?.scalabilityMode || 'L1T1')];
    const expectedRates = layers ? layers.map(layer => layer.maxFramerate) : [encodingOptions.maxFramerate];
    if (
        appData.videoLayerCapabilities.configuredMaxFpsBySpatialLayer.some((rate, index) => rate !== expectedRates[index])
        || appData.videoLayerCapabilities.spatialLayers !== expectedCounts.length
        || appData.videoLayerCapabilities.temporalLayerCounts.some((count, index) => count !== expectedCounts[index])
    ) {
        throw new TypeError('native sender appData video layer capabilities must match encodingOptions');
    }
}

function validateNativeSenderVideoProduceRequest(value) {
    requireExactObject(value, VIDEO_REQUEST_KEYS, [], 'native sender video produce request');
    const appData = validateAppData(value.appData, { video: true });
    const encodingOptions = validateEncodingOptions(value.encodingOptions);
    assertLayerDeclarationsMatch(appData, encodingOptions);
    return deepFreeze({
        appData,
        encodingOptions,
        mediaEncryptionContext: validateNativeSenderMediaEncryptionContext(value.mediaEncryptionContext)
    });
}

function validateNativeSenderAudioProduceRequest(value) {
    requireExactObject(value, AUDIO_REQUEST_KEYS, [], 'native sender audio produce request');
    return deepFreeze({
        appData: validateAppData(value.appData, { video: false }),
        mediaEncryptionContext: validateNativeSenderMediaEncryptionContext(value.mediaEncryptionContext)
    });
}

function validateCaptureBoundaryEvidence(value) {
    const requireKeys = (object, keys) => {
        if (!object || typeof object !== 'object' || Array.isArray(object)
            || Object.keys(object).length !== keys.length
            || keys.some((key) => !Object.hasOwn(object, key))) {
            throw new Error('Capture boundary evidence shape is invalid');
        }
    };
    const integer = (value, minimum = 0) => Number.isSafeInteger(value) && value >= minimum;
    requireKeys(value, [
        'schemaVersion', 'clockDomain', 'sourceClockDomain', 'sampleClockDomain', 'captureEpoch',
        'capacity', 'episodeCapacity', 'overwrittenEvents', 'rejectedStaleEvents',
        'nativeProcessId', 'nativeProcessStartFileTime', 'nativeProcessIdentityError', 'qpcFrequency', 'qpcFrequencyError', 'outstandingCallbackCapacity', 'outstandingOperationCapacity',
        'outstandingCallbackOverflow', 'outstandingOperationOverflow', 'outstandingCallbacks', 'outstandingOperations',
        'episodeOverflowCount', 'stopped', 'retentionOnly', 'boundaryAnchorsEnabled', 'diagnosticRecordingUs', 'diagnosticRecordCount', 'retainedEventCount', 'retainedEpisodeCount', 'events', 'episodes'
    ]);
    if (value.schemaVersion !== 2 || value.clockDomain !== 'qpc-microseconds'
        || value.sourceClockDomain !== 'wgc-system-relative-100ns' || value.sampleClockDomain !== 'mf-100ns'
        || value.capacity !== 4096 || value.episodeCapacity !== 16
        || !integer(value.nativeProcessId, 1)
        || !integer(value.nativeProcessIdentityError) || !integer(value.qpcFrequencyError)
        || (value.nativeProcessStartFileTime === null ? value.nativeProcessIdentityError === 0
            : typeof value.nativeProcessStartFileTime !== 'string' || !/^[1-9][0-9]{0,19}$/u.test(value.nativeProcessStartFileTime) || value.nativeProcessIdentityError !== 0)
        || (value.qpcFrequency === null ? value.qpcFrequencyError === 0 : !integer(value.qpcFrequency, 1) || value.qpcFrequencyError !== 0)
        || value.outstandingCallbackCapacity !== 64 || value.outstandingOperationCapacity !== 64
        || !integer(value.outstandingCallbackOverflow) || !integer(value.outstandingOperationOverflow)
        || !integer(value.captureEpoch, 1) || !integer(value.overwrittenEvents)
        || !integer(value.rejectedStaleEvents) || !integer(value.episodeOverflowCount)
        || typeof value.stopped !== 'boolean' || value.retentionOnly !== !value.stopped
        || typeof value.boundaryAnchorsEnabled !== 'boolean'
        || !integer(value.diagnosticRecordingUs) || !integer(value.diagnosticRecordCount)
        || (!value.boundaryAnchorsEnabled && (value.diagnosticRecordingUs !== 0 || value.diagnosticRecordCount !== 0))
        || !integer(value.retainedEventCount) || value.retainedEventCount > 4096
        || !integer(value.retainedEpisodeCount) || value.retainedEpisodeCount > 16
        || !Array.isArray(value.episodes) || value.episodes.length > 16) {
        throw new Error('Capture boundary evidence authority is invalid');
    }
    const validateEvents = (events) => {
        if (!Array.isArray(events) || events.length > 4096) throw new Error('Capture boundary event capacity is invalid');
        let previousSequence = 0;
        for (const event of events) {
            requireKeys(event, [
                'eventSequence', 'captureEpoch', 'callbackSequence', 'sourceFrameSequence', 'submissionSequence',
                'sourceTimeHns', 'sampleTimestampHns', 'branchIndex', 'runtimeGeneration', 'syntheticRepeat',
                'poolGeneration', 'callbackThreadId', 'threadId', 'operationSequence', 'operation', 'completion',
                'observedCallbackQpcUs', 'observedLivenessMs', 'watchdogSampleQpcUs', 'watchdogSampleLivenessMs',
                'stage', 'observerQpcUs', 'elapsedUs', 'recorderWaitUs', 'result'
            ]);
            if (!integer(event.eventSequence, previousSequence + 1) || event.captureEpoch !== value.captureEpoch
                || !integer(event.stage) || event.stage >= 24 || !integer(event.observerQpcUs)
                || !integer(event.elapsedUs) || !integer(event.recorderWaitUs)
                || !integer(event.threadId, 1) || !integer(event.operation) || event.operation > 6
                || !integer(event.completion) || event.completion > 2
                || !Number.isSafeInteger(event.result) || typeof event.syntheticRepeat !== 'boolean') {
                throw new Error('Capture boundary event clocks or sequence are invalid');
            }
            for (const field of ['callbackSequence', 'sourceFrameSequence', 'submissionSequence', 'runtimeGeneration', 'poolGeneration', 'callbackThreadId', 'operationSequence', 'observedCallbackQpcUs', 'observedLivenessMs', 'watchdogSampleQpcUs', 'watchdogSampleLivenessMs']) {
                if (event[field] !== null && !integer(event[field], 1)) throw new Error('Capture boundary identity is invalid');
            }
            for (const field of ['sourceTimeHns', 'sampleTimestampHns', 'branchIndex']) {
                if (event[field] !== null && !integer(event[field])) throw new Error('Capture boundary timestamp or branch is invalid');
            }
            if (event.stage === 23 ? event.watchdogSampleQpcUs === null || event.watchdogSampleLivenessMs === null || event.observedLivenessMs === null
                : event.watchdogSampleQpcUs !== null || event.watchdogSampleLivenessMs !== null || event.observedCallbackQpcUs !== null || event.observedLivenessMs !== null)
                throw new Error('Capture boundary watchdog sample is invalid');
            if ((event.stage === 0 || event.stage === 20) && (event.callbackSequence === null || event.poolGeneration === null || event.callbackThreadId !== event.threadId)
                || ([21, 22].includes(event.stage) ? event.operationSequence === null || event.operation === 0 : event.operationSequence !== null || event.operation !== 0)
                || ([20, 22].includes(event.stage) ? event.completion === 0 : event.completion !== 0)
                || (event.stage >= 20 && !value.boundaryAnchorsEnabled)) {
                throw new Error('Capture boundary observation identity or completion is invalid');
            }
            previousSequence = event.eventSequence;
        }
    };
    validateEvents(value.events);
    for (const [key, stage] of [['outstandingCallbacks', 0], ['outstandingOperations', 21]]) {
        validateEvents(value[key]);
        if (value[key].length > 64 || value[key].some((event) => event.stage !== stage || event.completion !== 0)
            || (!value.boundaryAnchorsEnabled && value[key].length)) throw new Error('Capture boundary outstanding retention is invalid');
    }
    if (!value.boundaryAnchorsEnabled && (value.outstandingCallbackOverflow || value.outstandingOperationOverflow))
        throw new Error('Capture boundary disabled observation overflow is invalid');
    if (value.events.length !== (value.retentionOnly ? 0 : value.retainedEventCount)
        || value.episodes.length !== (value.retentionOnly ? 0 : value.retainedEpisodeCount)) {
        throw new Error('Capture boundary retention export is invalid');
    }
    for (let index = 0; index < value.episodes.length; index += 1) {
        const episode = value.episodes[index];
        requireKeys(episode, ['episodeSequence', 'triggerQpcUs', 'endQpcUs', 'preCoverageComplete', 'postCoverageComplete', 'truncatedEvents', 'events', 'truncatedBoundaryAnchors', 'boundaryAnchors']);
        if (episode.episodeSequence !== index + 1 || !integer(episode.triggerQpcUs)
            || !integer(episode.endQpcUs, episode.triggerQpcUs) || !integer(episode.truncatedEvents)
            || !integer(episode.truncatedBoundaryAnchors)
            || typeof episode.preCoverageComplete !== 'boolean' || typeof episode.postCoverageComplete !== 'boolean') {
            throw new Error('Capture boundary episode coverage is invalid');
        }
        validateEvents(episode.events);
        validateEvents(episode.boundaryAnchors);
        if (episode.boundaryAnchors.length > 120 || (!value.boundaryAnchorsEnabled && (
            episode.boundaryAnchors.length > 0 || episode.truncatedBoundaryAnchors > 0
        ))) throw new Error('Capture boundary anchor retention is invalid');
    }
    const identityOf = (event) => JSON.stringify([event.captureEpoch, event.callbackSequence, event.poolGeneration, event.callbackThreadId, event.operationSequence]);
    const outstanding = [...value.outstandingCallbacks, ...value.outstandingOperations];
    const identities = new Set(outstanding.map(identityOf));
    if (identities.size !== outstanding.length) throw new Error('Capture boundary outstanding identity is duplicated');
    for (const events of [value.events, ...value.episodes.flatMap((episode) => [episode.events, episode.boundaryAnchors])]) {
        for (const event of events) {
            if ([20, 22].includes(event.stage) && identities.has(identityOf(event)))
                throw new Error('Capture boundary completed observation remains outstanding');
        }
    }
    return value;
}

function decodeCaptureBoundaryEvidence(wrapper) {
    if (!wrapper || typeof wrapper !== 'object' || Array.isArray(wrapper)
        || Object.keys(wrapper).length !== 3
        || !['captureEpoch', 'stopped', 'json'].every(key => Object.hasOwn(wrapper, key))
        || !Number.isSafeInteger(wrapper.captureEpoch) || wrapper.captureEpoch < 1
        || typeof wrapper.stopped !== 'boolean' || typeof wrapper.json !== 'string') {
        throw new Error('Capture boundary transport shape is invalid');
    }
    const evidence = validateCaptureBoundaryEvidence(JSON.parse(wrapper.json));
    if (evidence.captureEpoch !== wrapper.captureEpoch || evidence.stopped !== wrapper.stopped)
        throw new Error('Capture boundary transport authority is invalid');
    return evidence;
}

function normalizeNativeSenderEvidenceMessage(message) {
    const payload = message.payload;
    let metrics;
    switch (message.type) {
        case 'stats':
        case 'rateControlEvidenceFinalized':
            metrics = payload?.captureEncoder?.metrics;
            break;
        case 'rateControlEvidenceFinalizationFailed':
            metrics = payload?.terminalStats?.captureEncoder?.metrics;
            break;
        case 'capture-stopped':
            metrics = payload?.captureStopSnapshot;
            break;
        case 'captureStats':
            metrics = payload?.captureEncoder?.metrics;
            if (payload && Object.hasOwn(payload, 'captureBoundaryEvidence'))
                throw new Error('Capture boundary transport must occur only in captureEncoder.metrics');
            break;
        default:
            return message;
    }
    if (metrics && metrics.captureBoundaryEvidence !== null) {
        metrics.captureBoundaryEvidence = decodeCaptureBoundaryEvidence(metrics.captureBoundaryEvidence);
    }
    if (message.type === 'captureStats' && metrics)
        payload.captureBoundaryEvidence = metrics.captureBoundaryEvidence;
    return message;
}

module.exports = Object.freeze({
    decodeCaptureBoundaryEvidence,
    normalizeNativeSenderEvidenceMessage,
    MAX_APP_DATA_JSON_BYTES,
    MAX_SIMULCAST_LAYERS,
    normalizeNativeSenderStatsRequest,
    validateNativeSenderAudioProduceRequest,
    validateNativeSenderMediaKeyInstall,
    validateNativeSenderVideoProduceRequest
});

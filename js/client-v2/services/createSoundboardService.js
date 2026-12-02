import { createSoundboardPanel } from './createSoundboardPanel.js';
import { createSoundboardPlaybackEngine } from './createSoundboardPlaybackEngine.js';
import { createOwnerScope } from '../shared/createOwnerScope.js';
import { parseSequenceId } from '../../../shared/idFamilyContract.mjs';
import { SOUNDBOARD_UPLOAD_DISABLED } from '../../../shared/soundboardContract.mjs';

export const SOURCE = 'client-v2-owned-soundboard-service-and-panel';
const PATH_CLASSIFICATION = SOURCE;
export const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    maxSounds: 50,
    maxFileSizeBytes: 2097152,
    maxDurationMs: 15000,
    allowedFormats: 'audio/mpeg,audio/wav,audio/ogg,audio/webm,audio/mp4',
    cooldownMs: 1000
});

const SOUNDBOARD_EVENTS = new Set([
    'soundboardSoundAdded',
    'soundboardSoundTriggered',
    'soundboardSoundDeleted',
    'soundboardSettingsUpdated'
]);

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

export function normalizeString(value) {
    const normalized = (value ?? '');
    return normalized || null;
}

export function firstNonEmptyString(values, defaultValue = null) {
    for (const value of values) {
        const normalized = normalizeString(value);
        if (normalized) {
            return normalized;
        }
    }

    return defaultValue;
}

export function normalizeNumber(value, defaultValue = null) {
    const number = Number(value);
    return Number.isFinite(number) ? number : defaultValue;
}

function normalizeBoolean(value, defaultValue = true) {
    if (value === null || value === undefined) return defaultValue;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    const normalized = String(value).trim().toLowerCase();
    if (['false', '0', 'off', 'disabled', 'no'].includes(normalized)) return false;
    if (['true', '1', 'on', 'enabled', 'yes'].includes(normalized)) return true;
    return defaultValue;
}

function normalizeSound(sound = {}) {
    if (!sound || typeof sound !== 'object') {
        return null;
    }

    const soundId = parseSequenceId(sound.soundId, 'soundboard sound.soundId');

    return {
        soundId,
        roomId: normalizeString(sound.roomId),
        name: firstNonEmptyString([sound.name, sound.fileName], 'Sound'),
        fileName: firstNonEmptyString([sound.fileName, sound.name], 'sound'),
        mimeType: normalizeString(sound.mimeType),
        fileSizeBytes: normalizeNumber(sound.fileSizeBytes, 0),
        durationMs: normalizeNumber(sound.durationMs, 0),
        uploadedBy: normalizeString(sound.uploadedBy),
        createdAt: sound.createdAt || null,
        source: SOURCE,
        owner: SOURCE
    };
}

export function normalizeSettings(settings = {}) {
    const incoming = settings && typeof settings === 'object' ? settings : {};
    return {
        roomId: normalizeString(incoming.roomId),
        enabled: normalizeBoolean(incoming.enabled, DEFAULT_SETTINGS.enabled),
        maxSounds: normalizeNumber(incoming.maxSounds, DEFAULT_SETTINGS.maxSounds),
        maxFileSizeBytes: normalizeNumber(incoming.maxFileSizeBytes, DEFAULT_SETTINGS.maxFileSizeBytes),
        maxDurationMs: normalizeNumber(incoming.maxDurationMs, DEFAULT_SETTINGS.maxDurationMs),
        allowedFormats: normalizeString(incoming.allowedFormats) || DEFAULT_SETTINGS.allowedFormats,
        cooldownMs: normalizeNumber(incoming.cooldownMs, DEFAULT_SETTINGS.cooldownMs),
        updatedBy: normalizeString(incoming.updatedBy),
        updatedAt: incoming.updatedAt || null,
        source: SOURCE,
        owner: SOURCE
    };
}

function normalizeSoundList(sounds) {
    return (Array.isArray(sounds) ? sounds : [])
        .map(normalizeSound)
        .filter(Boolean);
}

function soundsToState(sounds) {
    const soundsById = {};
    const soundIds = [];
    for (const sound of normalizeSoundList(sounds)) {
        soundsById[sound.soundId] = sound;
        if (!soundIds.includes(sound.soundId)) {
            soundIds.push(sound.soundId);
        }
    }
    return { soundsById, soundIds };
}


export function getSoundDisplayName(sound, defaultDisplayName = '') {
    return firstNonEmptyString([
        sound?.name,
        sound?.fileName,
        sound?.soundId
    ], defaultDisplayName);
}

export function getStateSounds(soundboard) {
    const soundIds = Array.isArray(soundboard?.soundIds) ? soundboard.soundIds : [];
    const soundsById = soundboard?.soundsById || {};
    return soundIds.map((id) => soundsById[id]).filter(Boolean);
}

function serializeSettingsPatch(patch) {
    const fields = ['enabled', 'maxSounds', 'maxFileSizeBytes', 'maxDurationMs', 'allowedFormats', 'cooldownMs'];
    if (!patch || typeof patch !== 'object' || Object.keys(patch).length === 0) {
        throw new TypeError('Soundboard settings patch must contain a setting');
    }
    const result = {};
    for (const key of Object.keys(patch)) {
        if (!fields.includes(key)) throw new TypeError(`Unknown soundboard setting: ${key}`);
        result[key] = patch[key];
    }
    return result;
}

export function formatDuration(ms) {
    const seconds = Math.round(Number(ms || 0) / 1000);
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    const remaining = seconds % 60;
    return `${minutes}:${String(remaining).padStart(2, '0')}`;
}

function normalizeError(error) {
    return {
        name: error?.name || 'Error',
        message: error?.message || String(error)
    };
}

function validateSelectedAudioOutputState(selectedAudioOutputState) {
    if (
        !selectedAudioOutputState
        || selectedAudioOutputState.source !== 'client-v2-selected-audio-output-state'
        || typeof selectedAudioOutputState.getDeviceId !== 'function'
    ) {
        throw new Error('[ClientV2] createSoundboardService requires selected audio output state');
    }
}

function validateRuntimeObject(runtimeObject) {
    if (!runtimeObject || typeof runtimeObject !== 'object') {
        throw new Error('[ClientV2] createSoundboardService requires runtimeObject');
    }
}

function validateBrowserRuntime(browserRuntime) {
    const requiredMethods = [
        'fetch',
        'createFormData',
        'addEventListener',
        'removeEventListener',
        'getRuntimeProperty',
        'setRuntimeProperty',
        'deleteRuntimeProperty',
        'createAbortController'
    ];
    if (!browserRuntime || typeof browserRuntime !== 'object') {
        throw new Error('[ClientV2] createSoundboardService requires browserRuntime');
    }
    for (const methodName of requiredMethods) {
        if (typeof browserRuntime[methodName] !== 'function') {
            throw new Error(`[ClientV2] createSoundboardService browserRuntime requires ${methodName}()`);
        }
    }
}

function validateAuthSessionState(authSessionState) {
    if (
        !authSessionState
        || authSessionState.source !== 'client-v2-auth-session-state'
        || typeof authSessionState.getAuthToken !== 'function'
        || typeof authSessionState.getCurrentUserId !== 'function'
        || typeof authSessionState.subscribe !== 'function'
    ) {
        throw new Error('[ClientV2] createSoundboardService requires Client V2 auth session state');
    }
}

export function createSoundboardService(options = {}) {
    if (!options.store || typeof options.store.getState !== 'function' || typeof options.store.dispatch !== 'function') {
        throw new Error('[ClientV2] createSoundboardService requires store');
    }
    if (
        !options.socketGateway
        || typeof options.socketGateway.request !== 'function'
        || typeof options.socketGateway.getState !== 'function'
        || typeof options.socketGateway.subscribe !== 'function'
    ) {
        throw new Error('[ClientV2] createSoundboardService requires socketGateway');
    }
    if (typeof options.getActiveVoiceSession !== 'function') {
        throw new Error('[ClientV2] createSoundboardService requires getActiveVoiceSession');
    }

    const store = options.store;
    const socketGateway = options.socketGateway;
    const runtimeObject = options.runtimeObject;
    validateRuntimeObject(runtimeObject);
    const browserRuntime = options.browserRuntime;
    validateBrowserRuntime(browserRuntime);
    const authSessionState = options.authSessionState;
    validateAuthSessionState(authSessionState);
    const getActiveVoiceSession = options.getActiveVoiceSession;
    const selectedAudioOutputState = options.selectedAudioOutputState;
    validateSelectedAudioOutputState(selectedAudioOutputState);

    let commands = null;
    let unsubscribeStore = null;
    let unsubscribeInbound = null;
    let unsubscribeGateway = null;
    let unsubscribeAuth = null;
    let observedRoomId = undefined;
    let lastTriggerTime = 0;
    let lifecycleGeneration = 0;
    let roomGeneration = 0;
    let observedEnvironment = null;
    const uploadControllers = new Set();
    const disposers = [];
    const playbackTasks = new Set();
    const retirementFailures = [];
    let serviceRetired = false;
    let retirementReceipt = null;
    const publicationRetirements = [];
    const publicationOwner = createOwnerScope({ name: SOURCE, onLateDisposal: event => {
        if (event.failure) retirementFailures.push(event.failure.error);
    } });
    let uploadOwner = publicationOwner.scope.child('uploads');
    let playbackPublication = publicationOwner.scope.child('playback-publication');

    const diagnostics = {
        ready: false,
        source: SOURCE,
        owner: SOURCE,
        pathClassification: PATH_CLASSIFICATION,
        commandSource: 'client-v2-kernel-command',
        acceptedEventCount: 0,
        ignoredEventCount: 0,
        lastEvent: null,
        lastAction: null,
        lastError: null
    };

    function getSoundboardState() {
        return store.getState().soundboard || {};
    }

    function dispatchSoundboard(patch = {}) {
        store.dispatch({
            type: 'soundboard/synced',
            payload: {
                ...patch,
                owner: SOURCE,
                source: SOURCE
            }
        });
        return getSoundboardState();
    }

    function getCurrentRoomId() {
        const state = store.getState();
        if (state.voice?.hiddenRoom === true) {
            return null;
        }

        const stateRoomId = normalizeString(state.voice?.activeRoomId);
        if (normalizeString(state.voice?.owner).startsWith('client-v2-')) {
            return stateRoomId || null;
        }

        const activeVoiceSession = getActiveVoiceSession();
        if (activeVoiceSession?.hiddenRoom === true) {
            return null;
        }
        return normalizeString(activeVoiceSession?.roomId);
    }

    function getServerUrl() {
        return normalizeString(store.getState().session?.serverUrl);
    }

    function getAuthToken() {
        return normalizeString(authSessionState.getAuthToken());
    }

    function getCommands() {
        return commands || {};
    }

    function runCommand(commandName, payload = {}) {
        const command = getCommands()[commandName];
        if (typeof command !== 'function') {
            throw new Error(`[ClientV2] Soundboard service missing command: ${commandName}`);
        }
        return command(payload);
    }

    function isConnected() {
        const state = store.getState();
        const gatewayState = socketGateway.getState?.() || null;
        return state.session?.connectionStatus === 'connected' && gatewayState?.attached === true;
    }

    function recordAction(action, details = {}, error = null) {
        diagnostics.lastAction = {
            source: SOURCE,
            action,
            at: new Date().toISOString(),
            ...details
        };
        diagnostics.lastError = error ? normalizeError(error) : null;
    }

    function getOperationEnvironment() {
        const state = store.getState();
        return Object.freeze({
            activeProfileId: normalizeString(state.serverProfiles?.activeProfileId),
            remoteResetCount: Number(state.bootstrap?.remoteResetCount || 0),
            serverUrl: getServerUrl(),
            userId: normalizeString(authSessionState.getCurrentUserId()),
            token: getAuthToken(),
            connectionGeneration: Number(socketGateway.getState()?.connectionGeneration || 0)
        });
    }

    function captureOperationScope(roomId, operation) {
        const normalizedRoomId = normalizeString(roomId);
        if (!normalizedRoomId) {
            throw new Error(`[ClientV2] ${operation} requires explicit roomId`);
        }
        return Object.freeze({
            lifecycleGeneration,
            roomGeneration,
            roomId: normalizedRoomId,
            ...getOperationEnvironment()
        });
    }

    function isOperationScopeCurrent(scope) {
        if (
            !scope
            || diagnostics.ready !== true
            || scope.lifecycleGeneration !== lifecycleGeneration
            || scope.roomGeneration !== roomGeneration
            || scope.roomId !== normalizeString(getCurrentRoomId())
        ) {
            return false;
        }
        const current = getOperationEnvironment();
        return (
            scope.activeProfileId === current.activeProfileId
            && scope.remoteResetCount === current.remoteResetCount
            && scope.serverUrl === current.serverUrl
            && scope.userId === current.userId
            && scope.token === current.token
            && scope.connectionGeneration === current.connectionGeneration
        );
    }

    function assertOperationScope(scope, operation) {
        if (isOperationScopeCurrent(scope)) return;
        const error = new Error(`[ClientV2] ${operation} rejected because the soundboard operation scope changed`);
        error.code = 'CLIENT_V2_SOUNDBOARD_OPERATION_STALE';
        throw error;
    }

    function abortUploads(reason) {
        for (const controller of uploadControllers) {
            controller.abort(reason);
        }
        uploadControllers.clear();
    }

    function retireUploads(reason) {
        publicationRetirements.push(uploadOwner.retire(reason));
        try {
            uploadOwner.scope.commit('abort-uploads', () => {});
        } catch (error) {
            if (!uploadOwner.scope.isCancellation(error)) throw error;
            abortUploads(error);
        }
        if (!serviceRetired) uploadOwner = publicationOwner.scope.child('uploads');
    }

    function invalidateOperationScope({ resetPlayback = true } = {}) {
        roomGeneration += 1;
        lastTriggerTime = 0;
        if (resetPlayback) {
            publicationRetirements.push(playbackPublication.retire('scope-invalidated'));
            playbackPublication = publicationOwner.scope.child('playback-publication');
            engine.reset();
        }
    }

    async function requestSoundboardInScope(scope, eventName, payload = {}, options = {}) {
        assertOperationScope(scope, `${eventName} start`);
        const response = await requestSoundboard(eventName, payload, options);
        assertOperationScope(scope, `${eventName} completion`);
        return response;
    }

    function operationEnvironmentChanged(previous, next) {
        if (previous.activeProfileId !== next.activeProfileId) return true;
        if (previous.remoteResetCount !== next.remoteResetCount) return true;
        if (previous.serverUrl !== next.serverUrl) return true;
        if (previous.userId !== next.userId) return true;
        if (previous.token !== next.token) return true;
        return previous.connectionGeneration !== next.connectionGeneration;
    }

    function observeOperationEnvironment() {
        const next = getOperationEnvironment();
        if (!observedEnvironment) {
            observedEnvironment = next;
            return;
        }
        if (['activeProfileId', 'remoteResetCount', 'serverUrl', 'userId'].some(key => observedEnvironment[key] !== next[key])) {
            retireUploads('account-changed');
        }
        const changed = operationEnvironmentChanged(observedEnvironment, next);
        observedEnvironment = next;
        if (changed && diagnostics.ready) {
            invalidateOperationScope();
        }
    }

    const panel = createSoundboardPanel({
        store,
        browserRuntime,
        runCommand,
        isConnected,
        getCurrentRoomId,
        recordAction
    });
    const engine = createSoundboardPlaybackEngine({
        browserRuntime,
        selectedAudioOutputState,
        getServerUrl,
        getAuthToken
    });

    async function requestSoundboard(eventName, payload = {}, options = {}) {
        if (!isConnected()) {
            throw new Error(`[ClientV2] Soundboard command requires a connected socket: ${eventName}`);
        }
        return await socketGateway.request(eventName, payload, {
            ...options,
            owner: SOURCE
        });
    }

    async function refreshSoundboard({ roomId = undefined } = {}) {
        const resolvedRoomId = roomId === undefined ? getCurrentRoomId() : normalizeString(roomId);
        if (!resolvedRoomId) {
            recordAction('refreshSoundboard', {
                roomId: null,
                soundCount: 0,
                skipped: 'no-active-voice-room'
            });
            return dispatchSoundboard({
                soundsById: {},
                soundIds: [],
                settings: null,
                currentRoomId: null,
                loaded: false,
                lastRefreshedAt: new Date().toISOString()
            });
        }
        const scope = captureOperationScope(resolvedRoomId, 'refreshSoundboard');
        assertOperationScope(scope, 'refreshSoundboard start');
        const response = await requestSoundboardInScope(scope, 'getSoundboardSounds', {
            roomId: scope.roomId
        });
        assertOperationScope(scope, 'refreshSoundboard response');
        const responseData = response?.data || {};
        const soundsState = soundsToState(responseData.sounds || []);
        const settings = normalizeSettings(responseData.settings || {
            ...DEFAULT_SETTINGS,
            roomId: scope.roomId
        });

        assertOperationScope(scope, 'refreshSoundboard diagnostics');
        recordAction('refreshSoundboard', {
            roomId: scope.roomId,
            soundCount: soundsState.soundIds.length
        });
        assertOperationScope(scope, 'refreshSoundboard dispatch');
        return dispatchSoundboard({
            ...soundsState,
            settings,
            currentRoomId: scope.roomId,
            loaded: true,
            lastRefreshedAt: new Date().toISOString()
        });
    }

    async function triggerSoundboardSound({ soundId, roomId } = {}) {
        const normalizedSoundId = parseSequenceId(soundId, 'triggerSoundboardSound soundId');
        const scope = captureOperationScope(roomId, 'triggerSoundboardSound');
        assertOperationScope(scope, 'triggerSoundboardSound start');

        const cooldownMs = normalizeNumber(getSoundboardState().settings?.cooldownMs, DEFAULT_SETTINGS.cooldownMs);
        const now = Date.now();
        if (cooldownMs > 0 && now - lastTriggerTime < cooldownMs) {
            const remainingMs = Math.max(0, cooldownMs - (now - lastTriggerTime));
            assertOperationScope(scope, 'triggerSoundboardSound cooldown diagnostics');
            recordAction('triggerSoundboardSound', {
                roomId: scope.roomId,
                soundId: normalizedSoundId,
                skipped: 'cooldown',
                remainingMs
            });
            return {
                success: false,
                skipped: 'cooldown',
                remainingMs
            };
        }
        lastTriggerTime = now;

        let response;
        try {
            response = await requestSoundboardInScope(scope, 'triggerSoundboardSound', {
                roomId: scope.roomId,
                soundId: normalizedSoundId
            });
        } catch (error) {
            if (isOperationScopeCurrent(scope) && /Cooldown active/i.test(String(error?.message || error))) {
                recordAction('triggerSoundboardSound', {
                    roomId: scope.roomId,
                    soundId: normalizedSoundId,
                    skipped: 'cooldown'
                });
                return {
                    success: false,
                    skipped: 'cooldown'
                };
            }
            throw error;
        }
        assertOperationScope(scope, 'triggerSoundboardSound diagnostics');
        recordAction('triggerSoundboardSound', { roomId: scope.roomId, soundId: normalizedSoundId });
        assertOperationScope(scope, 'triggerSoundboardSound dispatch');
        dispatchSoundboard({
            lastTriggeredSoundId: normalizedSoundId,
            lastTriggerAckAt: new Date().toISOString()
        });
        return response?.data || { success: true };
    }


    async function uploadSoundboardSound({ file, name = null, roomId } = {}) {
        if (!file) throw new Error('[ClientV2] uploadSoundboardSound requires file');
        const destination = captureOperationScope(roomId, 'uploadSoundboardSound');
        assertOperationScope(destination, 'uploadSoundboardSound start');
        if (!destination.serverUrl || !destination.token || !destination.userId) {
            throw new Error('[ClientV2] uploadSoundboardSound requires an authenticated server session');
        }
        const owner = uploadOwner;
        try {
            return await owner.scope.run('upload', async scope => {
                const settings = getSoundboardState().settings || normalizeSettings(DEFAULT_SETTINGS);
                if (!settings.enabled) throw new Error(SOUNDBOARD_UPLOAD_DISABLED.error);
                const maxSize = normalizeNumber(settings.maxFileSizeBytes, DEFAULT_SETTINGS.maxFileSizeBytes);
                if (Number(file.size || 0) > maxSize) {
                    throw new Error(`File too large (max ${Math.round(maxSize / 1024)}KB)`);
                }
                const allowedFormats = settings.allowedFormats.split(',').map(format => format.trim()).filter(Boolean);
                if (file.type && allowedFormats.length > 0 && !allowedFormats.includes(file.type)) {
                    throw new Error(`Unsupported format: ${file.type}. Allowed: ${allowedFormats.join(', ')}`);
                }
                const controller = browserRuntime.createAbortController();
                uploadControllers.add(controller);
                try {
                    const resolvedDurationMs = await scope.wait('upload-decode', () => engine.decodeDurationMs(file));
                    const current = getSoundboardState();
                    if (current.currentRoomId === destination.roomId && current.settings?.enabled === false) {
                        throw new Error(SOUNDBOARD_UPLOAD_DISABLED.error);
                    }
                    if (!resolvedDurationMs || resolvedDurationMs <= 0) throw new Error('Could not determine audio duration');
                    if (resolvedDurationMs > settings.maxDurationMs) {
                        throw new Error(`Duration exceeds limit (${settings.maxDurationMs}ms)`);
                    }
                    const formData = browserRuntime.createFormData();
                    formData.append('audio', file);
                    formData.append('name', normalizeString(name) || String(file.name || 'sound'));
                    const response = await scope.wait('upload-fetch', () => browserRuntime.fetch(`${destination.serverUrl.replace(/\/+$/, '')}/api/soundboard/upload`, {
                        method: 'POST',
                        credentials: 'omit',
                        headers: { Authorization: `Bearer ${destination.token}`, 'X-Room-Id': destination.roomId },
                        body: formData,
                        signal: controller.signal
                    }));
                    if (!response.ok) {
                        let errorBody;
                        try {
                            errorBody = await scope.wait('upload-error-json', () => response.json());
                        } catch (error) {
                            if (scope.isCancellation(error)) throw error;
                            throw new Error(`Upload failed (HTTP ${response.status}): invalid error response`, { cause: error });
                        }
                        throw new Error(errorBody.error || `Upload failed (HTTP ${response.status})`);
                    }
                    const result = await scope.wait('upload-json', () => response.json());
                    const sound = normalizeSound(result.sound);
                    if (!sound) throw new TypeError('Upload response requires sound');
                    return scope.commit('upload-result', () => {
                        if (normalizeString(getCurrentRoomId()) === destination.roomId && getSoundboardState().currentRoomId === destination.roomId) {
                            const previous = getSoundboardState();
                            dispatchSoundboard({
                                soundsById: { ...previous.soundsById, [sound.soundId]: sound },
                                soundIds: Array.from(new Set([...previous.soundIds, sound.soundId])),
                                currentRoomId: destination.roomId,
                                loaded: true,
                                lastUploadedSoundId: sound.soundId,
                                lastUploadAt: new Date().toISOString()
                            });
                        }
                        recordAction('uploadSoundboardSound', {
                            roomId: destination.roomId,
                            disposition: 'committed',
                            soundId: sound.soundId
                        });
                        return { disposition: 'committed', sound, roomId: destination.roomId };
                    });
                } finally {
                    uploadControllers.delete(controller);
                }
            });
        } catch (error) {
            if (owner.scope.isCancellation(error)) return { disposition: 'cancelled', reason: 'account-changed' };
            throw error;
        }
    }

    async function deleteSoundboardSound({ soundId, roomId } = {}) {
        const normalizedSoundId = parseSequenceId(soundId, 'deleteSoundboardSound soundId');
        const scope = captureOperationScope(roomId, 'deleteSoundboardSound');
        assertOperationScope(scope, 'deleteSoundboardSound start');

        const response = await requestSoundboardInScope(scope, 'deleteSoundboardSound', {
            soundId: normalizedSoundId,
            roomId: scope.roomId
        });
        assertOperationScope(scope, 'deleteSoundboardSound state');
        const previous = getSoundboardState();
        const soundsById = { ...(previous.soundsById || {}) };
        delete soundsById[normalizedSoundId];
        engine.invalidate(normalizedSoundId);
        assertOperationScope(scope, 'deleteSoundboardSound dispatch');
        dispatchSoundboard({
            soundsById,
            soundIds: (Array.isArray(previous.soundIds) ? previous.soundIds : []).filter((id) => id !== normalizedSoundId),
            lastDeletedSoundId: normalizedSoundId,
            lastDeleteAt: new Date().toISOString()
        });
        assertOperationScope(scope, 'deleteSoundboardSound diagnostics');
        recordAction('deleteSoundboardSound', { roomId: scope.roomId, soundId: normalizedSoundId });
        return response?.data || { success: true, soundId: normalizedSoundId };
    }

    async function updateSoundboardSettings({ settings, roomId } = {}) {
        const scope = captureOperationScope(roomId, 'updateSoundboardSettings');
        assertOperationScope(scope, 'updateSoundboardSettings start');
        const response = await requestSoundboardInScope(scope, 'updateSoundboardSettings', {
            roomId: scope.roomId,
            settings: serializeSettingsPatch(settings)
        });
        assertOperationScope(scope, 'updateSoundboardSettings response');
        if (!response?.data?.settings) throw new TypeError('Soundboard settings response requires settings');
        const updated = normalizeSettings(response.data.settings);
        assertOperationScope(scope, 'updateSoundboardSettings dispatch');
        dispatchSoundboard({
            settings: updated,
            currentRoomId: scope.roomId,
            lastSettingsUpdatedAt: new Date().toISOString()
        });
        assertOperationScope(scope, 'updateSoundboardSettings diagnostics');
        recordAction('updateSoundboardSettings', { roomId: scope.roomId });
        return updated;
    }

    function setSoundboardPanelVisible({ visible } = {}) {
        const nextVisible = visible === undefined ? getSoundboardState().panelVisible !== true : visible === true;
        const result = dispatchSoundboard({
            panelVisible: nextVisible,
            panelUpdatedAt: new Date().toISOString()
        });
        recordAction('setSoundboardPanelVisible', { visible: nextVisible });
        if (nextVisible && !result.loaded) {
            void refreshSoundboard().catch((error) => {
                if (error?.code !== 'CLIENT_V2_SOUNDBOARD_OPERATION_STALE') {
                    diagnostics.lastError = normalizeError(error);
                }
            });
        }
        return result;
    }


    function handleRoomChange(nextRoomId) {
        const normalizedRoomId = normalizeString(nextRoomId);
        if (normalizedRoomId === observedRoomId) {
            return;
        }

        invalidateOperationScope();
        observedRoomId = normalizedRoomId;
        panel.onRoomChanged(normalizedRoomId);
        if (!normalizedRoomId) {
            dispatchSoundboard({
                currentRoomId: null,
                soundsById: {},
                soundIds: [],
                settings: null,
                loaded: false,
                panelVisible: false
            });
            return;
        }

        dispatchSoundboard({
            currentRoomId: normalizedRoomId,
            soundsById: {},
            soundIds: [],
            settings: null,
            loaded: false
        });
        void refreshSoundboard({ roomId: normalizedRoomId }).catch((error) => {
            if (error?.code !== 'CLIENT_V2_SOUNDBOARD_OPERATION_STALE') {
                diagnostics.lastError = normalizeError(error);
            }
        });
    }

    function handleInboundEvent(envelope = {}) {
        const eventName = normalizeString(envelope.event);
        if (!SOUNDBOARD_EVENTS.has(eventName)) {
            diagnostics.ignoredEventCount += 1;
            return;
        }

        const data = envelope.data || {};
        const currentRoomId = normalizeString(getCurrentRoomId());
        const eventRoomId = eventName === 'soundboardSettingsUpdated' ? data.settings?.roomId : data.roomId;
        const globalDelete = eventName === 'soundboardSoundDeleted' && eventRoomId === null;
        const environment = getOperationEnvironment();
        if (!currentRoomId || (!globalDelete && eventRoomId !== currentRoomId)
            || !environment.userId || !environment.token || diagnostics.ready !== true
            || envelope.connectionGeneration !== environment.connectionGeneration) {
            diagnostics.ignoredEventCount += 1;
            return;
        }
        const scope = captureOperationScope(currentRoomId, eventName);

        assertOperationScope(scope, `${eventName} diagnostics`);
        diagnostics.acceptedEventCount += 1;
        diagnostics.lastEvent = {
            eventName,
            direction: envelope.direction || 'push',
            receivedAt: envelope.receivedAt || new Date().toISOString(),
            source: envelope.source || 'SocketIngressDispatcher',
            roomId: eventRoomId
        };

        if (eventName === 'soundboardSoundAdded') {
            const sound = normalizeSound(data.sound || {});
            if (sound) {
                const previous = getSoundboardState();
                assertOperationScope(scope, `${eventName} dispatch`);
                dispatchSoundboard({
                    soundsById: {
                        ...(previous.soundsById || {}),
                        [sound.soundId]: sound
                    },
                    soundIds: Array.from(new Set([
                        ...(Array.isArray(previous.soundIds) ? previous.soundIds : []),
                        sound.soundId
                    ])),
                    currentRoomId: eventRoomId,
                    loaded: true,
                    lastEvent: diagnostics.lastEvent
                });
            }
        } else if (eventName === 'soundboardSoundDeleted') {
            const soundId = parseSequenceId(data.soundId, 'soundboardSoundDeleted soundId');
            if (soundId) {
                const previous = getSoundboardState();
                const soundsById = { ...(previous.soundsById || {}) };
                delete soundsById[soundId];
                engine.invalidate(soundId);
                assertOperationScope(scope, `${eventName} dispatch`);
                dispatchSoundboard({
                    soundsById,
                    soundIds: (Array.isArray(previous.soundIds) ? previous.soundIds : []).filter((id) => id !== soundId),
                    lastDeletedSoundId: soundId,
                    lastEvent: diagnostics.lastEvent
                });
            }
        } else if (eventName === 'soundboardSettingsUpdated') {
            const settings = normalizeSettings(data.settings || {});
            assertOperationScope(scope, `${eventName} dispatch`);
            dispatchSoundboard({
                settings,
                currentRoomId: eventRoomId,
                lastEvent: diagnostics.lastEvent
            });
        } else if (eventName === 'soundboardSoundTriggered') {
            const soundId = parseSequenceId(data.soundId, 'soundboardSoundTriggered soundId');
            assertOperationScope(scope, `${eventName} dispatch`);
            dispatchSoundboard({
                lastTriggeredSoundId: soundId,
                lastTriggeredBy: normalizeString(data.triggeredBy),
                lastTriggeredAt: new Date().toISOString(),
                lastEvent: diagnostics.lastEvent
            });
            if (soundId) {
                assertOperationScope(scope, `${eventName} playback`);
                const publicationScope = playbackPublication.scope;
                let playback;
                playback = (async () => {
                    try {
                        await publicationScope.run('playback-publication', async ownerScope => {
                            const result = await ownerScope.run('playback-result', async scope => {
                                const outcome = await scope.run('playback-engine', () => engine.play(soundId));
                                if (outcome.disposition === 'failed') throw outcome.failure;
                                return outcome;
                            });
                            ownerScope.commit('playback-telemetry', () => dispatchSoundboard({
                                lastPlaybackSoundId: soundId,
                                lastPlaybackSucceeded: result.disposition === 'applied',
                                lastPlaybackDisposition: result.disposition,
                                lastPlaybackError: null,
                                lastPlaybackAt: new Date().toISOString()
                            }));
                        });
                    } catch (error) {
                        if (publicationScope.isCancellation(error)) return;
                        retirementFailures.push(error);
                        try {
                            publicationScope.commit('playback-failure', () => {
                                diagnostics.lastError = normalizeError(error);
                                dispatchSoundboard({
                                    lastPlaybackSoundId: soundId,
                                    lastPlaybackSucceeded: false,
                                    lastPlaybackDisposition: 'failed',
                                    lastPlaybackError: normalizeError(error),
                                    lastPlaybackAt: new Date().toISOString()
                                });
                            });
                        } catch (publicationError) {
                            if (!publicationScope.isCancellation(publicationError)) {
                                retirementFailures.push(publicationError);
                                console.error('[ClientV2] Soundboard failure publication failed:', publicationError);
                            }
                            return;
                        }
                        console.error('[ClientV2] Soundboard playback continuation failed:', error);
                    } finally { playbackTasks.delete(playback); }
                })();
                playbackTasks.add(playback);
            }
        }

        assertOperationScope(scope, `${eventName} accepted telemetry`);
        socketGateway.recordInboundEventAccepted?.({
            ...envelope,
            canonicalName: 'ClientV2SoundboardEvent'
        });
    }

    function clearSoundboardGlobals() {
        try {
            browserRuntime.deleteRuntimeProperty('SoundboardManager');
            browserRuntime.deleteRuntimeProperty('SoundboardPanel');
            browserRuntime.deleteRuntimeProperty('soundboardManager');
            browserRuntime.deleteRuntimeProperty('soundboardPanel');
        } catch (error) {
            console.error('[ClientV2] Failed to clear soundboard globals:', error);
            browserRuntime.setRuntimeProperty('SoundboardManager', undefined);
            browserRuntime.setRuntimeProperty('SoundboardPanel', undefined);
            browserRuntime.setRuntimeProperty('soundboardManager', undefined);
            browserRuntime.setRuntimeProperty('soundboardPanel', undefined);
        }
    }

    function start() {
        if (serviceRetired) throw new Error('[ClientV2] Soundboard service is retired');
        if (diagnostics.ready) return;
        lifecycleGeneration += 1;
        diagnostics.ready = true;
        clearSoundboardGlobals();
        panel.start();
        observedEnvironment = getOperationEnvironment();

        unsubscribeInbound = socketGateway.subscribeInboundEvents(handleInboundEvent, {
            owner: 'client-v2-soundboard-service'
        });
        unsubscribeGateway = socketGateway.subscribe(() => observeOperationEnvironment());
        unsubscribeAuth = authSessionState.subscribe(() => observeOperationEnvironment());
        unsubscribeStore = store.subscribe((state, previousState) => {
            observeOperationEnvironment();
            const activeVoiceSession = getActiveVoiceSession();
            const runtimeRoomId = activeVoiceSession?.hiddenRoom === true
                ? null
                : normalizeString(activeVoiceSession?.roomId);
            const nextRoomId = normalizeString(state.voice?.owner).startsWith('client-v2-')
                ? (state.voice?.hiddenRoom === true ? null : (normalizeString(state.voice?.activeRoomId) || null))
                : (runtimeRoomId || null);
            const previousRoomId = normalizeString(previousState?.voice?.activeRoomId);
            if (nextRoomId !== previousRoomId || nextRoomId !== observedRoomId) {
                handleRoomChange(nextRoomId);
            }
        });

        const activeVoiceHandler = (event) => {
            const activeVoiceSession = event?.detail?.activeVoiceSession || null;
            const state = store.getState();
            let roomId = null;
            if (normalizeString(state.voice?.owner).startsWith('client-v2-')) {
                roomId = getCurrentRoomId();
            } else if (activeVoiceSession?.hiddenRoom !== true) {
                roomId = normalizeString(activeVoiceSession?.roomId);
            }
            handleRoomChange(roomId);
        };
        browserRuntime.addEventListener('active-voice-session-changed', activeVoiceHandler);
        disposers.push(() => browserRuntime.removeEventListener('active-voice-session-changed', activeVoiceHandler));

        handleRoomChange(getCurrentRoomId());
    }

    function destroy() {
        if (serviceRetired) return;
        serviceRetired = true;
        publicationRetirements.push(publicationOwner.retire('destroy'));
        diagnostics.ready = false;
        lifecycleGeneration += 1;
        roomGeneration += 1;
        const cleanup = [
            () => retireUploads('destroy'),
            () => engine.destroy(),
            () => panel.destroy(),
            () => { const unsubscribe = unsubscribeInbound; unsubscribeInbound = null; unsubscribe?.(); },
            () => { const unsubscribe = unsubscribeGateway; unsubscribeGateway = null; unsubscribe?.(); },
            () => { const unsubscribe = unsubscribeAuth; unsubscribeAuth = null; unsubscribe?.(); },
            () => { const unsubscribe = unsubscribeStore; unsubscribeStore = null; unsubscribe?.(); },
            ...disposers.splice(0).reverse(),
            ...['SoundboardManager', 'SoundboardPanel', 'soundboardManager', 'soundboardPanel']
                .map(name => () => browserRuntime.deleteRuntimeProperty(name))
        ];
        observedEnvironment = null;
        const errors = [];
        for (const dispose of cleanup) {
            try { dispose(); } catch (error) { errors.push(error); }
        }
        retirementFailures.push(...errors);
        if (errors.length) throw new AggregateError(errors, '[ClientV2] Soundboard synchronous retirement failed');
    }

    async function join() {
        const receipt = await engine.join();
        await Promise.all(publicationRetirements);
        await Promise.all([...playbackTasks]);
        retirementReceipt = Object.freeze({
            ...receipt,
            disposition: retirementFailures.length ? 'disposal-failed' : receipt.disposition,
            disposerFailures: Object.freeze([...receipt.disposerFailures, ...retirementFailures.map(error =>
                Object.freeze({ owner: SOURCE, stage: 'service-retirement', kind: 'disposal', error }))])
        });
        return retirementReceipt;
    }

    const api = Object.freeze({
        start,
        destroy,
        join,
        attachCommands(nextCommands) {
            commands = nextCommands && typeof nextCommands === 'object' ? nextCommands : null;
        },
        refreshSoundboard,
        triggerSoundboardSound,
        uploadSoundboardSound,
        deleteSoundboardSound,
        updateSoundboardSettings,
        setSoundboardPanelVisible,
        getDiagnostics() {
            const state = getSoundboardState();
            return clone({
                ...diagnostics,
                retirementDisposition: retirementReceipt?.disposition ?? null,
                ...panel.getPanelDiagnostics(),
                ...engine.getPlaybackDiagnostics(),
                currentRoomId: state.currentRoomId || null,
                loaded: state.loaded === true,
                panelVisible: state.panelVisible === true,
                soundCount: Array.isArray(state.soundIds) ? state.soundIds.length : 0,
                settingsLoaded: Boolean(state.settings),
                managerClassAvailable: typeof browserRuntime.getRuntimeProperty('SoundboardManager') === 'function',
                panelClassAvailable: typeof browserRuntime.getRuntimeProperty('SoundboardPanel') === 'function'
            });
        }
    });

    return api;
}

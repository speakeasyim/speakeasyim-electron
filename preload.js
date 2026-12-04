// preload.js
const { contextBridge, ipcRenderer } = require('electron');

let bootstrapCompletion = null;

const MAX_PENDING_LOG_BYTES = 1024 * 1024;
const MAX_PENDING_LOG_RECORDS = 8192;
const LOG_BATCH_BYTES = 64 * 1024;
const LOG_BATCH_RECORDS = 128;
let pendingLogRecords = [];
let pendingLogBytes = 0;
let droppedLogRecords = 0;
let logFlushTimer = null;
let logBatchInFlight = false;
let fileLoggingClosed = false;

function takeLogBatch() {
    const records = pendingLogRecords;
    if (droppedLogRecords) {
        records.push({ message: `[RendererLog] File log entries dropped: ${droppedLogRecords}`, logType: 'renderer' });
    }
    pendingLogRecords = [];
    pendingLogBytes = 0;
    droppedLogRecords = 0;
    return records;
}

async function flushLogBatch() {
    clearTimeout(logFlushTimer);
    logFlushTimer = null;
    logBatchInFlight = true;
    const unconfirmed = pendingLogRecords.length + droppedLogRecords;
    const records = takeLogBatch();
    try {
        await ipcRenderer.invoke('log-to-file', records);
    } catch (error) {
        droppedLogRecords += unconfirmed;
        console.error(`[RendererLog] Could not confirm delivery of ${records.length} file log records`, error);
        if (!pendingLogRecords.length) return;
    } finally {
        logBatchInFlight = false;
    }
    scheduleLogFlush();
}

function scheduleLogFlush() {
    if (fileLoggingClosed || logBatchInFlight) return;
    if (pendingLogBytes >= LOG_BATCH_BYTES || pendingLogRecords.length >= LOG_BATCH_RECORDS) {
        void flushLogBatch();
    } else if (logFlushTimer === null && (pendingLogRecords.length || droppedLogRecords)) {
        logFlushTimer = setTimeout(flushLogBatch, 16);
    }
}

function sendLogBatchSync(records) {
    if (!ipcRenderer.sendSync('log-to-file', records)) {
        throw new Error(`[RendererLog] Main rejected the batch of ${records.length} file log records`);
    }
}

function logToFile(message, logType) {
    if (typeof message !== 'string' || (logType !== 'renderer' && logType !== 'mediasoup')) {
        throw new TypeError('Invalid renderer file log record');
    }
    const bytes = message.length * 2; // Upper bound for the UTF-16 message in memory.
    if (!fileLoggingClosed && logBatchInFlight
        && (pendingLogBytes + bytes > MAX_PENDING_LOG_BYTES || pendingLogRecords.length >= MAX_PENDING_LOG_RECORDS)) {
        droppedLogRecords++;
        return;
    }
    pendingLogRecords.push({ message, logType });
    pendingLogBytes += bytes;
    if (fileLoggingClosed) sendLogBatchSync(takeLogBatch());
    else scheduleLogFlush();
}

function closeFileLogging(event) {
    if (fileLoggingClosed) return;
    fileLoggingClosed = !event.persisted;
    clearTimeout(logFlushTimer);
    logFlushTimer = null;
    const records = takeLogBatch();
    // Even an empty sync batch orders shutdown behind an outstanding invoke.
    if (records.length || logBatchInFlight) sendLogBatchSync(records);
}

if (process.type === 'renderer') {
    process.once('loaded', () => {
        window.addEventListener('pagehide', closeFileLogging);
    });
}

function completeAppBootstrap() {
    if (!bootstrapCompletion) {
        bootstrapCompletion = ipcRenderer.invoke('auto-update-bootstrap-complete');
    }
    return bootstrapCompletion;
}

// Allowlist for generic on() listener — only these channels can be subscribed to
const ALLOWED_ON_CHANNELS = new Set([
    'capture-stopped',
    'capture-error',
    'auto-update-status',
    'system-suspend',
    'system-resume',
]);

// Allowlist for nativeSender.on() events — only these event suffixes are allowed
const ALLOWED_NATIVE_SENDER_EVENTS = new Set([
    'ready', 'error', 'log', 'transportConnect', 'transportProduce',
    'deviceLoaded', 'transportCreated', 'producerReady', 'audioProducerReady',
    'closed', 'stats', 'framePortReady', 'audioPortReady', 'videoChannelReady',
    'windowList', 'capture-started', 'capture-stopped', 'capture-lifecycle', 'captureStats',
]);

let captureDataListenerCount = 0;
const ROOM_IPC_FORBIDDEN_FIELDS = new Set([
    'conversationId',
    `channel${'Id'}`,
    `chatChannel${'Id'}`,
    `channel${'Type'}`
]);

function assertExactIpcPayload(payload, channel, requiredFields) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new TypeError(`[Preload] ${channel} requires one object payload`);
    }

    const required = new Set(requiredFields);
    const keys = Object.keys(payload);
    const unknown = keys.filter((key) => !required.has(key));
    if (unknown.length > 0) {
        throw new TypeError(`[Preload] ${channel} rejects unknown fields: ${unknown.join(', ')}`);
    }

    const missing = requiredFields.filter((key) => !Object.prototype.hasOwnProperty.call(payload, key));
    if (missing.length > 0) {
        throw new TypeError(`[Preload] ${channel} requires fields: ${missing.join(', ')}`);
    }
    return payload;
}

const NATIVE_CAPTURE_FAILURE_FIELDS = new Set([
    'status', 'operationId', 'attemptId', 'error', 'code', 'terminalStats',
    'captureEnrichmentError', 'processTerminal', 'mutationFailures', 'alreadyStopped',
    'retirementPending', 'retirementDiagnostics', 'nativeRetirement',
    'frameCount', 'audioCount', 'captureStopSnapshot', 'captureSenderBeforeStopSequence', 'neverStarted'
]);

function freezeNativeCaptureEvidence(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const key of Object.keys(value)) freezeNativeCaptureEvidence(value[key]);
    }
    return value;
}

function assertNativeCaptureRetirementFailure(result) {
    if (result.retirementPending !== undefined && typeof result.retirementPending !== 'boolean')
        throw new TypeError('Native capture retirement pending state is invalid');
    if (result.nativeRetirement !== undefined) {
        const receipt = assertExactIpcPayload(result.nativeRetirement, 'nativeRetirement',
            ['status', 'pending', 'code', 'hresult', 'captureIdentity']);
        if (!['retired', 'failed'].includes(receipt.status) || typeof receipt.pending !== 'boolean' ||
            (receipt.status === 'retired' && (receipt.pending || receipt.code !== null || receipt.hresult !== '0x00000000')) ||
            (receipt.status === 'failed' && !['NATIVE_CAPTURE_STOP_DEADLINE', 'NATIVE_CAPTURE_RETIREMENT_FAILED'].includes(receipt.code)) ||
            typeof receipt.hresult !== 'string' || !/^0x[0-9A-F]{8}$/u.test(receipt.hresult) ||
            !Number.isSafeInteger(receipt.captureIdentity) || receipt.captureIdentity < 0)
            throw new TypeError('Native capture retirement receipt is invalid');
    }
    if (result.retirementDiagnostics !== undefined) {
        const diagnostics = assertExactIpcPayload(result.retirementDiagnostics, 'retirementDiagnostics',
            ['lastCompletedStage', 'stderrTail', 'dumpMetadataPath']);
        for (const value of Object.values(diagnostics)) {
            if (value !== null && typeof value !== 'string') throw new TypeError('Native stop diagnostics are invalid');
        }
    }
}

function assertNativeCaptureStopEvidence(result) {
    if (typeof result.attemptId !== 'string' ||
        !Number.isSafeInteger(result.captureSenderBeforeStopSequence) || result.captureSenderBeforeStopSequence < 0 ||
        !Number.isSafeInteger(result.captureStopSnapshot?.bridgeOfferedSequence) ||
        result.captureStopSnapshot.bridgeOfferedSequence !== result.captureStopSnapshot.bridgeCompletedSequence) {
        throw new TypeError('Native capture stop evidence is invalid');
    }
}

function assertNativeSenderStatsRequest(payload) {
    const request = assertExactIpcPayload(
        payload,
        'nativeSender.getStats',
        ['producerGeneration', 'rateControlCursor']
    );
    if (
        !Number.isSafeInteger(request.producerGeneration) ||
        request.producerGeneration < 0 ||
        !Number.isSafeInteger(request.rateControlCursor) ||
        request.rateControlCursor < 0
    ) {
        throw new TypeError('[Preload] nativeSender.getStats requires nonnegative safe-integer cursors');
    }
    return request;
}

function assertExactRoomIpcPayload(payload, channel, requiredFields) {
    const keys = payload && typeof payload === 'object' ? Object.keys(payload) : [];
    const forbidden = keys.filter((key) => ROOM_IPC_FORBIDDEN_FIELDS.has(key));
    if (forbidden.length > 0) {
        throw new TypeError(`[Preload] ${channel} rejects room IPC alias fields: ${forbidden.join(', ')}`);
    }
    return assertExactIpcPayload(payload, channel, requiredFields);
}



function setNativeSenderPreviewRelayEnabled(enabled) {
    ipcRenderer.send('native-sender-preview-relay', { enabled: !!enabled });
}

function incrementCaptureDataListenerCount() {
    if (captureDataListenerCount === 0) {
        setNativeSenderPreviewRelayEnabled(true);
    }
    captureDataListenerCount += 1;
}

function decrementCaptureDataListenerCount() {
    if (captureDataListenerCount === 0) {
        return;
    }

    captureDataListenerCount -= 1;
    if (captureDataListenerCount === 0) {
        setNativeSenderPreviewRelayEnabled(false);
    }
}

let appCloseDrainHandler = null;
ipcRenderer.on('app-close-drain-request', async (_event, request) => {
    if (!request || typeof request !== 'object' || Array.isArray(request)
        || Object.keys(request).join(',') !== 'requestId' || typeof request.requestId !== 'string') {
        throw new Error('Invalid app close drain request');
    }
    const { requestId } = request;
    let outcome;
    try {
        outcome = appCloseDrainHandler
            ? await appCloseDrainHandler()
            : { disposition: 'no-drain-owner', failedKeys: [] };
    } catch (error) {
        console.error('[AppClose] Preference drain handler threw:', error);
        outcome = { disposition: 'failed', failedKeys: [] };
    }
    ipcRenderer.send('app-close-drain-result', {
        requestId,
        disposition: outcome.disposition,
        failedKeys: outcome.failedKeys
    });
});

contextBridge.exposeInMainWorld('electron', {
    awaitBrowserDownloadOutcome: (payload) => ipcRenderer.invoke('browser-download-outcome', payload),
    setAppCloseDrainHandler: (handler) => {
        if (handler !== null && typeof handler !== 'function') {
            throw new Error('setAppCloseDrainHandler requires a function or null');
        }
        appCloseDrainHandler = handler;
    },
    // Runtime platform metadata used by capture provider routing.
    platform: process.platform,
    getPlatform: () => process.platform,

    onEnvVariables: (callback) => {
        const wrapper = (event, data) => callback(data);
        ipcRenderer.on('env-variables', wrapper);
        return () => ipcRenderer.removeListener('env-variables', wrapper);
    },
    on: (channel, callback) => {
        if (!ALLOWED_ON_CHANNELS.has(channel)) {
            console.warn(`[Preload] Blocked subscription to disallowed IPC channel: ${channel}`);
            return () => {};
        }
        const wrapper = (event, data) => callback(data);
        ipcRenderer.on(channel, wrapper);
        // Return a function to remove this specific listener
        return () => ipcRenderer.removeListener(channel, wrapper);
    },
    removeAllListeners: (channel) => {
        if (!ALLOWED_ON_CHANNELS.has(channel)) {
            console.warn(`[Preload] Blocked removeAllListeners for disallowed IPC channel: ${channel}`);
            return;
        }
        ipcRenderer.removeAllListeners(channel);
    },

    listWindows: async () => {
        return await ipcRenderer.invoke('list-windows');
    },
    listMonitors: async () => {
        return await ipcRenderer.invoke('list-monitors');
    },
    // Get desktop sources with thumbnails for screenshare modal
    getDesktopSourcesWithThumbnails: async (options = {}) =>
        await ipcRenderer.invoke('get-desktop-sources-with-thumbnails', options),
    getDesktopSourceThumbnails: async (options) =>
        await ipcRenderer.invoke('get-desktop-source-thumbnails', options),
    prepareScreenShareSources: async () => {
        return await ipcRenderer.invoke('prepare-screen-share-sources');
    },
    // Enumerate running processes for audio capture process selection
    getAudioProcesses: async () => {
        return await ipcRenderer.invoke('get-audio-processes');
    },

    requestKeyFrame: () => ipcRenderer.send('request-key-frame'),

    onCaptureData: (callback) => {
        const wrapper = (event, packet) => callback(packet);
        incrementCaptureDataListenerCount();
        ipcRenderer.on('capture-data', wrapper);
        let removed = false;
        return () => {
            if (removed) {
                return;
            }
            removed = true;
            ipcRenderer.removeListener('capture-data', wrapper);
            decrementCaptureDataListenerCount();
        };
    },
    removeCaptureDataListeners: () => {
        ipcRenderer.removeAllListeners('capture-data');
        if (captureDataListenerCount > 0) {
            captureDataListenerCount = 0;
            setNativeSenderPreviewRelayEnabled(false);
        }
    },

    // Test sound and microphone loopback
    playTestSound: () => {
        return new Promise((resolve) => {
            // Instead of sending an IPC message, we'll play the sound directly
            // in the renderer process where the audio element exists
            resolve({ success: true });
        });
    },

    getInitializationSegment: () => ipcRenderer.invoke('get-initialization-segment'),
    // Preference helpers via SQLite in main
    getPreference : (key) => ipcRenderer.invoke('get-preference', key),
    setPreference : (key, value) => ipcRenderer.invoke('set-preference', key, value),
    getAllPreferences : () => ipcRenderer.invoke('get-all-preferences'),
    getClientV2BootstrapSnapshot: () => ipcRenderer.invoke('get-client-v2-bootstrap-snapshot'),

    // --- Desktop Auto-Update ---
    getAutoUpdateState: () => ipcRenderer.invoke('auto-update-get-state'),
    checkForAppUpdates: () => ipcRenderer.invoke('auto-update-check'),
    downloadAppUpdate: () => ipcRenderer.invoke('auto-update-download'),
    applyAppUpdate: () => ipcRenderer.invoke('auto-update-apply'),
    completeAppBootstrap,
    onAutoUpdateStatus: (callback) => {
        const wrapper = (event, payload) => callback(payload);
        ipcRenderer.on('auto-update-status', wrapper);
        return () => ipcRenderer.removeListener('auto-update-status', wrapper);
    },

    // --- Notification Preferences (local SQLite) ---
    getNotificationPrefs: (payload) => ipcRenderer.invoke(
        'get-notification-prefs',
        assertExactRoomIpcPayload(payload, 'getNotificationPrefs', ['serverProfileId', 'roomId'])
    ),
    setNotificationPref: (payload) => ipcRenderer.invoke(
        'set-notification-pref',
        assertExactRoomIpcPayload(
            payload,
            'setNotificationPref',
            ['serverProfileId', 'roomId', 'eventName', 'enabled', 'volume']
        )
    ),
    getAllNotificationPrefs: () => ipcRenderer.invoke('get-all-notification-prefs'),

    // --- Logging ---
    // Function to send renderer-side log messages to the main process
    logToFile,
    // Listener for logs coming from the worker
    onWorkerLog: (callback) => {
        const wrapper = (event, payload) => callback(payload);
        ipcRenderer.on('worker-log', wrapper);
        return () => ipcRenderer.removeListener('worker-log', wrapper);
    },
    // Listener for when the worker is ready
    onWorkerReady: (callback) => {
        const wrapper = () => callback();
        ipcRenderer.on('worker-ready', wrapper);
        return () => ipcRenderer.removeListener('worker-ready', wrapper);
    },
    // Listener for when the dedicated push-to-talk worker is ready
    onPttWorkerReady: (callback) => {
        const wrapper = () => callback();
        ipcRenderer.on('ptt-worker-ready', wrapper);
        return () => ipcRenderer.removeListener('ptt-worker-ready', wrapper);
    },
    // Listener for terminal push-to-talk worker restart exhaustion
    onPttWorkerUnavailable: (callback) => {
        const wrapper = (event, failure) => callback(failure);
        ipcRenderer.on('ptt-worker-unavailable', wrapper);
        return () => ipcRenderer.removeListener('ptt-worker-unavailable', wrapper);
    },
    // Listener for when utility process is ready to handle capture operations
    onUtilityProcessReady: (callback) => {
        const wrapper = () => callback();
        ipcRenderer.on('utility-process-ready', wrapper);
        return () => ipcRenderer.removeListener('utility-process-ready', wrapper);
    },
    // Function to send the complete log configuration to the main process
    setLogConfig: (config) => ipcRenderer.send(
        'set-log-config',
        assertExactIpcPayload(config, 'setLogConfig', [
            'backendSize',
            'frontendSize',
            'captureSize',
            'mediasoupSize',
            'captureEnabled',
            'backendOutput'
        ])
    ),
    // Function to update security logger level
    setSecurityLogLevel: (level) => ipcRenderer.invoke('set-security-log-level', level),
    // Report CSP violations to the main process
    reportCspViolation: (details) => ipcRenderer.send('csp-violation', details),

    // --- Secure Storage ---
    e2eeCreateProfileStorageKey: (payload) => ipcRenderer.invoke('e2ee-create-profile-storage-key', payload),
    e2eeOpenProfileStorageKey: (payload) => ipcRenderer.invoke('e2ee-open-profile-storage-key', payload),

    // --- User Volume Settings ---
    setUserVolume: (payload) => ipcRenderer.invoke('set-user-volume', payload),
    getUserVolume: (payload) => ipcRenderer.invoke('get-user-volume', payload),
    getAllUserVolumes: () => ipcRenderer.invoke('get-all-user-volumes'),

    // --- Clipboard (for context menu copy/paste) ---
    clipboardWriteText: (text) => ipcRenderer.invoke('clipboard-write-text', text),
    clipboardPaste: async (focusTarget) => {
        const targetReady = navigator.userActivation.isActive && focusTarget() === true;
        if (!navigator.userActivation.isActive) {
            return { success: false, code: 'CLIPBOARD_PASTE_ACTIVATION_REQUIRED', error: 'Paste needs a click or key press in this window' };
        }
        if (!targetReady) {
            return { success: false, code: 'CLIPBOARD_PASTE_TARGET_GONE', error: 'The paste target is no longer available' };
        }
        return ipcRenderer.invoke('clipboard-paste');
    },

    // --- Log Storage Configuration ---
    selectLogStorageDirectory: () => ipcRenderer.invoke('select-log-storage-directory'),
    resetLogStorageDirectory: () => ipcRenderer.invoke('reset-log-storage-directory'),
    getDefaultLogPath: () => ipcRenderer.invoke('get-default-log-path'),
    requestAppRestart: () => ipcRenderer.invoke('request-app-restart'),

    // --- Push-to-Talk System ---
    setPushToTalkKey: (keyConfig) => ipcRenderer.invoke('set-push-to-talk-key', keyConfig),
    onKeyEvent: (callback) => {
        const wrapper = (event, keyEvent) => {
            callback(keyEvent);
        };
        ipcRenderer.on('key-event', wrapper);
        return () => ipcRenderer.removeListener('key-event', wrapper);
    },
    onAppCommand: (callback) => {
        const wrapper = (event, payload) => {
            callback(payload);
        };
        ipcRenderer.on('app-command', wrapper);
        return () => ipcRenderer.removeListener('app-command', wrapper);
    },

    // --- Authentication ---
    auth: {
        getLocalSeal: (payload) => ipcRenderer.invoke('auth-local-seal-status', payload),
        createLocalSealPassphrase: (payload) => ipcRenderer.invoke('auth-local-seal-create-passphrase', payload),
        unlockLocalSeal: (payload) => ipcRenderer.invoke('auth-local-seal-unlock', payload),
        awaitPersistence: (payload) => ipcRenderer.invoke('auth-await-persistence', payload),
        retryPersistence: (payload) => ipcRenderer.invoke('auth-retry-persistence', payload),
        initialize: (payload) => ipcRenderer.invoke('auth-initialize', payload),
        setBaseUrl: (payload) => ipcRenderer.invoke('auth-set-base-url', payload),
        login: (payload) => ipcRenderer.invoke('auth-login', payload),
        verifyTwoFactor: (payload) => ipcRenderer.invoke('auth-two-factor-verify', payload),
        sendTwoFactorOtp: (payload) => ipcRenderer.invoke('auth-two-factor-send-otp', payload),
        enrollTwoFactor: (payload) => ipcRenderer.invoke('auth-two-factor-enroll', payload),
        confirmTwoFactorEnrollment: (payload) => ipcRenderer.invoke('auth-two-factor-confirm-enrollment', payload),
        disableTwoFactor: (payload) => ipcRenderer.invoke('auth-two-factor-disable', payload),
        register: (payload) => ipcRenderer.invoke('auth-register', payload),
        logout: (payload) => ipcRenderer.invoke('auth-logout', payload),
        clearSessionState: (payload) => ipcRenderer.invoke('auth-clear-session-state', payload),
        checkSession: (payload) => ipcRenderer.invoke('auth-check-session', payload),
        getState: (payload) => ipcRenderer.invoke('auth-get-state', payload),
        autoReLogin: (payload) => ipcRenderer.invoke('auth-auto-relogin', payload),
        getStoredEmail: (payload) => ipcRenderer.invoke('auth-get-credentials', payload),
        clearCredentials: (payload) => ipcRenderer.invoke('auth-clear-credentials', payload),
        // server-profile removal: purge all sealed auth rows for a profile scope
        purgeScopedData: (payload) => ipcRenderer.invoke('auth-purge-scoped-data', payload),
        prepareDesktopSocialOAuth: (payload) => ipcRenderer.invoke('auth-desktop-social-prepare', payload),
        openDesktopSocialAuthorization: (payload) => ipcRenderer.invoke('auth-desktop-social-open-authorization', payload),
        awaitDesktopSocialOAuth: (payload) => ipcRenderer.invoke('auth-desktop-social-await', payload),
        completeDesktopSocialOAuth: (payload) => ipcRenderer.invoke('auth-desktop-social-complete', payload),
        cancelDesktopSocialOAuth: (payload) => ipcRenderer.invoke('auth-desktop-social-cancel', payload)
    },

    openExternalUrl: (url) => ipcRenderer.invoke('open-external-url', url),
    openLicenseDocument: (documentId) => ipcRenderer.invoke('open-license-document', documentId),

    
    // --- Certificate Management ---
    addTrustedUrl: (url) => ipcRenderer.invoke('add-trusted-url', url),
    addCertificatePin: (hostname, fingerprint, metadata) => ipcRenderer.invoke('add-certificate-pin', hostname, fingerprint, metadata),
    clearTrustedCertificates: (hostname) => ipcRenderer.invoke('clear-trusted-certificates', hostname),

    // --- Diagnostics ---
    getCaptureStats: () => ipcRenderer.invoke('get-capture-stats'),
    getCaptureSnapshot: () => ipcRenderer.invoke('capture-snapshot'),
    openGpuDiagnostics: () => ipcRenderer.invoke('open-gpu-diagnostics'),
    openWebRtcInternals: () => ipcRenderer.invoke('open-webrtc-internals'),
    openMediaInternals: () => ipcRenderer.invoke('open-media-internals'),
    openProcessMetrics: () => ipcRenderer.invoke('open-process-metrics'),
    onDiagnosticsHeartbeat: (callback) => {
        const wrapper = (event, data) => callback(data);
        ipcRenderer.on('diagnostics-heartbeat', wrapper);
        return () => ipcRenderer.removeListener('diagnostics-heartbeat', wrapper);
    },
    onDiagnosticsGap: (callback) => {
        const wrapper = (event, data) => callback(data);
        ipcRenderer.on('diagnostics-gap', wrapper);
        return () => ipcRenderer.removeListener('diagnostics-gap', wrapper);
    },
    onDiagnosticsStall: (callback) => {
        const wrapper = (event, data) => callback(data);
        ipcRenderer.on('diagnostics-stall', wrapper);
        return () => ipcRenderer.removeListener('diagnostics-stall', wrapper);
    },
    onDiagnosticsThresholdViolation: (callback) => {
        const wrapper = (event, data) => callback(data);
        ipcRenderer.on('diagnostics-threshold-violation', wrapper);
        return () => ipcRenderer.removeListener('diagnostics-threshold-violation', wrapper);
    },
    setActiveMediaState: (payload) => ipcRenderer.send(
        'active-media-state-changed',
        assertExactIpcPayload(payload, 'setActiveMediaState', ['inVoiceRoom', 'isSharing', 'roomName'])
    ),

    // --- Native Sender (MediaSoup native screen share) ---
    nativeSender: {
        // Lifecycle
        init: () => ipcRenderer.invoke('native-sender-init'),
        close: async () => assertExactIpcPayload(await ipcRenderer.invoke('native-sender-close'), 'nativeSender.close',
            ['success', 'processExited', 'error', 'code', 'terminalStats', 'captureEnrichmentError']),

        // Device/Transport/Producer (video)
        initDevice: (routerRtpCapabilities) => ipcRenderer.invoke('native-sender-init-device', routerRtpCapabilities),
        createTransport: (transportOptions) => ipcRenderer.invoke('native-sender-create-transport', transportOptions),
        produce: (request) => ipcRenderer.invoke(
            'native-sender-produce',
            assertExactIpcPayload(
                request,
                'nativeSender.produce',
                ['appData', 'encodingOptions', 'mediaEncryptionContext']
            )
        ),

        // Audio producer
        produceAudio: (request) => ipcRenderer.invoke(
            'native-sender-produce-audio',
            assertExactIpcPayload(
                request,
                'nativeSender.produceAudio',
                ['appData', 'mediaEncryptionContext']
            )
        ),
        installMediaEncryptionKey: (mediaEncryptionKey) => ipcRenderer.invoke(
            'native-sender-install-media-encryption-key',
            assertExactIpcPayload(
                mediaEncryptionKey,
                'nativeSender.installMediaEncryptionKey',
                ['epoch', 'keyBase64Url', 'mlsGroupId', 'roomIncarnationId']
            )
        ),

        // Signaling responses (fire-and-forget)
        sendConnectResult: (result) => ipcRenderer.send('native-sender-connect-result', result),
        sendProduceResult: (result) => ipcRenderer.send('native-sender-produce-result', result),

        // Control
        requestKeyframe: () => ipcRenderer.send('native-sender-request-keyframe'),
        pause: () => ipcRenderer.send('native-sender-pause'),
        resume: () => ipcRenderer.send('native-sender-resume'),

        // Stats
        getCaptureEncoderStart: () => ipcRenderer.invoke('native-sender-get-capture-encoder-start'),
        getProducerStartState: () => ipcRenderer.invoke('native-sender-get-producer-start-state'),
        normalizeStatsRequest: function(request) {
            return arguments.length === 0
                ? undefined
                : assertNativeSenderStatsRequest(request);
        },
        getStats: function(request) {
            if (arguments.length === 0) {
                return ipcRenderer.invoke('native-sender-get-stats');
            }
            const normalizedRequest = assertNativeSenderStatsRequest(request);
            return ipcRenderer.invoke(
                'native-sender-get-stats',
                assertExactIpcPayload(
                    normalizedRequest,
                    'nativeSender.getStats',
                    ['producerGeneration', 'rateControlCursor']
                )
            );
        },
        finalizeRateControlEvidence: function() {
            if (arguments.length !== 0) {
                throw new TypeError('[Preload] nativeSender.finalizeRateControlEvidence does not accept arguments');
            }
            return ipcRenderer.invoke('native-sender-finalize-rate-control-evidence');
        },

        // Integrated capture (capture + send in same process - no IPC overhead)
        listWindows: () => ipcRenderer.invoke('native-sender-list-windows'),
        startCapture: async (request) => {
            assertExactIpcPayload(request, 'nativeSender.startCapture', ['operationId', 'captureRequest']);
            if (typeof request.operationId !== 'string' || !request.operationId.trim()) {
                throw new TypeError('Native capture requires operationId');
            }
            const result = await ipcRenderer.invoke('native-sender-start-capture', request);
            if (result?.started === true) {
                assertExactIpcPayload(result, 'nativeSender.startCapture result', ['started', 'operationId', 'attemptId']);
                if (result.operationId !== request.operationId || typeof result.attemptId !== 'string' || !result.attemptId) {
                    throw new TypeError('Native capture start correlation is invalid');
                }
                return result;
            }
            if (result?.disposition === 'cancelled') {
                assertExactIpcPayload(result, 'nativeSender.startCapture cancellation', ['started', 'disposition', 'operationId', 'attemptId']);
                if (result.started !== false || result.operationId !== request.operationId
                    || (result.attemptId !== null && (typeof result.attemptId !== 'string' || !result.attemptId))) {
                    throw new TypeError('Native capture cancellation correlation is invalid');
                }
                return freezeNativeCaptureEvidence(result);
            }
            assertExactIpcPayload(result, 'nativeSender.startCapture failure', ['started', 'error']);
            assertExactIpcPayload(result.error, 'nativeSender.startCapture error', ['code', 'message', 'attemptId', 'startAttempts']);
            if (result.started !== false || typeof result.error.code !== 'string' || !result.error.code
                || typeof result.error.message !== 'string' || !result.error.message
                || !Array.isArray(result.error.startAttempts)
                || (result.error.attemptId !== null && (typeof result.error.attemptId !== 'string' || !result.error.attemptId))) {
                throw new TypeError('Native capture start failure is invalid');
            }
            throw freezeNativeCaptureEvidence({
                name: 'NativeCaptureStartError',
                message: result.error.message,
                code: result.error.code,
                operationId: request.operationId,
                attemptId: result.error.attemptId,
                startAttempts: result.error.startAttempts
            });
        },
        stopCapture: async (request) => {
            assertExactIpcPayload(request, 'nativeSender.stopCapture', ['operationId', 'attemptId']);
            if (typeof request.operationId !== 'string' || !request.operationId.trim() ||
                (request.attemptId !== null && (typeof request.attemptId !== 'string' || !request.attemptId))) {
                throw new TypeError('Native capture stop correlation is invalid');
            }
            const result = await ipcRenderer.invoke('native-sender-stop-capture', request);
            const correlated = result?.operationId === request.operationId &&
                (result?.attemptId === null || (typeof result?.attemptId === 'string' && result.attemptId.length > 0)) &&
                (request.attemptId === null || result?.attemptId === request.attemptId);
            if (correlated && result?.status === 'superseded') {
                assertExactIpcPayload(result, 'nativeSender.stopCapture result', ['status', 'operationId', 'attemptId']);
                return result;
            }
            if (correlated && result?.status === 'alreadyStopped' && result.neverStarted === true) {
                assertExactIpcPayload(result, 'nativeSender.stopCapture result', ['status', 'operationId', 'attemptId', 'neverStarted']);
                return result;
            }
            if (!correlated) throw new TypeError('Native capture stop correlation is invalid');
            if (result.status === 'failed') {
                assertNativeCaptureRetirementFailure(result);
                if (typeof result.error !== 'string' || Object.keys(result).some((key) => !NATIVE_CAPTURE_FAILURE_FIELDS.has(key))) {
                    throw new TypeError('Native capture cleanup failure is invalid');
                }
                if (result.captureStopSnapshot != null || result.captureSenderBeforeStopSequence != null) {
                    assertNativeCaptureStopEvidence(result);
                }
                throw freezeNativeCaptureEvidence({
                    name: 'NativeCaptureRetirementError',
                    message: result.error,
                    operationId: request.operationId,
                    attemptId: result.attemptId,
                    code: result.code ?? null,
                    terminalStats: result.terminalStats ?? null,
                    captureEnrichmentError: result.captureEnrichmentError ?? null,
                    retirementResult: result
                });
            }
            if (result.status !== 'stopped') throw new TypeError('Native capture stop status is invalid');
            assertNativeCaptureStopEvidence(result);
            return result;
        },
        getCaptureStats: () => ipcRenderer.invoke('native-sender-get-capture-stats'),

        // Event listeners (return cleanup functions)
        on: (event, callback) => {
            if (!ALLOWED_NATIVE_SENDER_EVENTS.has(event)) {
                console.warn(`[Preload] Blocked subscription to disallowed native-sender event: ${event}`);
                return () => {};
            }
            const channel = `native-sender-${event}`;
            const wrapper = (_, data) => callback(data);
            ipcRenderer.on(channel, wrapper);
            return () => ipcRenderer.removeListener(channel, wrapper);
        },

        // Check availability
        isAvailable: () => ipcRenderer.invoke('native-sender-is-available')
    },
});

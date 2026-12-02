const { stopNativeCapture, awaitNativeCaptureRetirement } = require('./js/utils/NativeCaptureRetirement');
// capture-utility-process.js
// This runs in a separate utility process instead of a worker thread

const path = require('path');
const fs = require('fs');

function readNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0 ? value : '';
}

function inferResourcesPathFromDir(directoryPath) {
    if (path.basename(directoryPath).toLowerCase() === 'resources') {
        return directoryPath;
    }

    return '';
}

function resolveCaptureResourcesPath(envResourcesPath, inferredResourcesPath) {
    if (envResourcesPath) {
        return envResourcesPath;
    }

    const processResourcesPath = readNonEmptyString(process.resourcesPath);
    if (processResourcesPath) {
        return processResourcesPath;
    }

    if (inferredResourcesPath) {
        return inferredResourcesPath;
    }

    return __dirname;
}

function resolveCaptureIsPackaged(envIsPackaged, inferredResourcesPath) {
    if (envIsPackaged) {
        return true;
    }

    if (__dirname.includes('app.asar')) {
        return true;
    }

    if (inferredResourcesPath) {
        return true;
    }

    return false;
}

// Resolve capture addon path with multi-candidate fallback (mirrors mediasoup-sender-utility-process.js)
const envIsPackaged = process.env.SPEAKEASY_IS_PACKAGED === '1';
const envResourcesPath = readNonEmptyString(process.env.SPEAKEASY_RESOURCES_PATH);
const inferredResourcesFromDir = inferResourcesPathFromDir(__dirname);
const resolvedResourcesPath = resolveCaptureResourcesPath(envResourcesPath, inferredResourcesFromDir);
const isPackaged = resolveCaptureIsPackaged(envIsPackaged, inferredResourcesFromDir);

const packagedDiagnosticsBasePath = path.join(resolvedResourcesPath, 'app.asar', 'js', 'utils', 'diagnostics');
const diagnosticsBasePath = fs.existsSync(packagedDiagnosticsBasePath)
    ? packagedDiagnosticsBasePath
    : path.join(__dirname, 'js', 'utils', 'diagnostics');

const captureAddonCandidates = process.platform === 'linux'
    ? [
        isPackaged
            ? path.join(resolvedResourcesPath, 'linux_capture_addon.node')
            : path.join(__dirname, 'native', 'linux_media', 'build', 'Release', 'linux_capture_addon.node')
    ]
    : isPackaged
        ? [
            path.join(resolvedResourcesPath, 'capture_addon.node'),
            path.join(resolvedResourcesPath, 'app.asar.unpacked', 'buildVersions', 'build_Latest', 'capture_addon.node'),
            path.join(resolvedResourcesPath, 'buildVersions', 'build_Latest', 'capture_addon.node')
        ]
        : [
            path.join(__dirname, 'captureExtensionBuild', 'build', 'Release', 'capture_addon.node'),
            path.join(__dirname, 'buildVersions', 'build_Latest', 'capture_addon.node')
        ];
const captureAddonPath = captureAddonCandidates.find((c) => fs.existsSync(c));
if (!captureAddonPath) {
    const msg = `[capture-utility-process] Capture addon not found. Searched:\n  ${captureAddonCandidates.join('\n  ')}`;
    throw new Error(msg);
}
const captureAddon = require(captureAddonPath);
const { HeartbeatMonitor, RateCounter, PerformanceThresholds, STATUS } = require(path.join(diagnosticsBasePath, 'index.js'));
const tier1Config = require(path.join(diagnosticsBasePath, 'config', 'tier1.js'));

// Initialize PerformanceThresholds for health evaluation
const performanceThresholds = new PerformanceThresholds();

// Configure logging
const logLevels = { none: -1, error: 0, warn: 1, debug: 2 };
let currentLogLevel = 'debug';

const logger = {
    log: (level, ...args) => {
        if (logLevels[level] > logLevels[currentLogLevel]) {
            return;
        }
        // Send log message to the main process
        process.parentPort.postMessage({
            type: 'log',
            payload: {
                level,
                message: args,
            },
        });
    },
    debug: (...args) => logger.log('debug', ...args),
    warn: (...args) => logger.log('warn', ...args),
    error: (...args) => logger.log('error', ...args),
};

// Initialize the addon on startup
logger.debug("Initializing capture addon...");
logger.debug("Capture utility process started");

// Point the addon's file logger at the app logs directory; without this it
// writes relative to the process cwd, which is unwritable (Program Files) in
// packaged builds. Distinct filename so this process never contends with the
// native sender process over one log file.
if (process.env.SPEAKEASY_NATIVE_LOG_DIR && typeof captureAddon.configureLogger === 'function') {
    const captureLogPath = path.join(process.env.SPEAKEASY_NATIVE_LOG_DIR, 'capture_addon_debug-utility.log');
    captureAddon.configureLogger({ filePath: captureLogPath });
    logger.debug(`Capture addon log file: ${captureLogPath}`);
} else if (typeof captureAddon.configureLogger === 'function') {
    logger.error('SPEAKEASY_NATIVE_LOG_DIR is not set; capture addon logs go to a cwd-relative file that may be unwritable in packaged builds');
}

let cachedInitSegment = null;
let fragmentCounter = 0;
let lastFragmentLogTime = Date.now();
let isCaptureInProgress = false;
let currentFragmentCallback = null;
let lastStartAttemptTime = 0;

const maxThumbnailJobs = 2;
const thumbnailWaiters = [];
let activeThumbnailJobs = 0;

async function getWindowThumbnail({ handle, pid, thumbnailSize }) {
    if (activeThumbnailJobs < maxThumbnailJobs) {
        activeThumbnailJobs++;
    } else {
        // Allow one waiting pair of previews. Excess refreshes can use their existing icons.
        if (thumbnailWaiters.length >= maxThumbnailJobs) return null;
        await new Promise(resolve => thumbnailWaiters.push(resolve));
    }
    try {
        return await captureAddon.getWindowThumbnail(handle, pid, thumbnailSize.width, thumbnailSize.height);
    } finally {
        const next = thumbnailWaiters.shift();
        if (next) next();
        else activeThumbnailJobs--;
    }
}

// Native sender frame port for Direct IPC (bypasses main process)
let nativeSenderPort = null;
let useNativeSenderPath = false;

// Native sender audio port for Direct IPC audio samples
let nativeSenderAudioPort = null;
let useNativeSenderAudioPath = false;

// Diagnostics: HeartbeatMonitor for capture health tracking
const fragmentRateCounter = new RateCounter(1000);
let heartbeatMonitor = null;

const CAPTURE_STATE = Object.freeze({
    IDLE: 'idle',
    STARTING: 'starting',
    RUNNING: 'running',
    RECONFIGURING: 'reconfiguring',
    RECOVERING: 'recovering',
    DEGRADED: 'degraded',
    STOPPING: 'stopping'
});

const CAPTURE_TRANSITION_CODE = Object.freeze({
    START_REQUESTED: 'CAPTURE_START_REQUESTED',
    STARTED: 'CAPTURE_STARTED',
    STOP_REQUESTED: 'CAPTURE_STOP_REQUESTED',
    STOPPED: 'CAPTURE_STOPPED',
    GAP_DETECTED: 'CAPTURE_GAP_DETECTED',
    STALL_DETECTED: 'CAPTURE_STALL_DETECTED',
    RECOVERY_SUCCESS: 'CAPTURE_RECOVERY_SUCCESS',
    RECOVERY_DEGRADED: 'CAPTURE_RECOVERY_DEGRADED',
    ERROR: 'CAPTURE_ERROR'
});

const RECOVERY_COOLDOWN_MS = 1200;
const RECOVERY_TIMEOUT_MS = 800;

let captureStateMachineV2Enabled = true;
let captureSessionConfig = {
    captureType: null,
    handleValue: null
};
let captureState = CAPTURE_STATE.IDLE;
let stateSinceMs = Date.now();
let lastVideoFrameAtMs = 0;
let recoveryInFlight = false;
let lastRecoveryAttemptAtMs = 0;
let recoveryFrameBaselineMs = 0;
let recoveryReasonCode = null;
let recoveryTimeoutId = null;
let captureStateCounters = createCaptureStateCounters();

function createCaptureStateCounters() {
    return {
        transitions: 0,
        gapEvents: 0,
        stallEvents: 0,
        recoveryAttempts: 0,
        recoverySuccess: 0,
        recoveryFailures: 0,
        keyframeRequests: 0,
        keyframeRequestFailures: 0,
        errorEvents: 0,
        restartAttempts: 0
    };
}

function resetCaptureStateSession() {
    if (recoveryTimeoutId) {
        clearTimeout(recoveryTimeoutId);
        recoveryTimeoutId = null;
    }
    captureState = CAPTURE_STATE.IDLE;
    stateSinceMs = Date.now();
    lastVideoFrameAtMs = 0;
    recoveryInFlight = false;
    lastRecoveryAttemptAtMs = 0;
    recoveryFrameBaselineMs = 0;
    recoveryReasonCode = null;
    captureStateCounters = createCaptureStateCounters();
}

function emitCaptureTransition(nextState, code, details = {}) {
    const previousState = captureState;
    captureState = nextState;
    stateSinceMs = Date.now();
    captureStateCounters.transitions += 1;
    process.parentPort.postMessage({
        type: 'capture-state-transition',
        payload: {
            code,
            from: previousState,
            to: nextState,
            timestamp: stateSinceMs,
            details
        }
    });
}

function requestKeyframeFromAddon() {
    captureStateCounters.keyframeRequests += 1;
    try {
        if (typeof captureAddon.forceKeyframe === 'function') {
            return captureAddon.forceKeyframe() !== false;
        }
        if (typeof captureAddon.requestKeyFrame === 'function') {
            captureAddon.requestKeyFrame();
            return true;
        }
    } catch (error) {
        logger.warn('[UtilityProcess] Keyframe request failed:', error.message);
    }

    captureStateCounters.keyframeRequestFailures += 1;
    return false;
}

function observeVideoPacket(packet) {
    if (!packet || packet.type !== 'video') {
        return;
    }

    lastVideoFrameAtMs = Date.now();

    if (recoveryInFlight && lastVideoFrameAtMs > recoveryFrameBaselineMs) {
        if (recoveryTimeoutId) {
            clearTimeout(recoveryTimeoutId);
            recoveryTimeoutId = null;
        }

        recoveryInFlight = false;
        captureStateCounters.recoverySuccess += 1;
        emitCaptureTransition(CAPTURE_STATE.RUNNING, CAPTURE_TRANSITION_CODE.RECOVERY_SUCCESS, {
            reasonCode: recoveryReasonCode
        });
        recoveryFrameBaselineMs = 0;
        recoveryReasonCode = null;
        return;
    }

    if (captureState !== CAPTURE_STATE.RUNNING && captureState !== CAPTURE_STATE.RECONFIGURING) {
        emitCaptureTransition(CAPTURE_STATE.RUNNING, CAPTURE_TRANSITION_CODE.STARTED, {
            reason: 'video-frame-received'
        });
    }
}

function scheduleRecovery(reasonCode, details = {}) {
    if (!captureStateMachineV2Enabled || !isCaptureInProgress || recoveryInFlight) {
        return;
    }

    const now = Date.now();
    if (now - lastRecoveryAttemptAtMs < RECOVERY_COOLDOWN_MS) {
        return;
    }

    recoveryInFlight = true;
    lastRecoveryAttemptAtMs = now;
    recoveryFrameBaselineMs = lastVideoFrameAtMs;
    recoveryReasonCode = reasonCode;
    captureStateCounters.recoveryAttempts += 1;
    emitCaptureTransition(CAPTURE_STATE.RECOVERING, reasonCode, details);

    requestKeyframeFromAddon();

    if (recoveryTimeoutId) {
        clearTimeout(recoveryTimeoutId);
    }

    recoveryTimeoutId = setTimeout(() => {
        recoveryTimeoutId = null;

        if (!isCaptureInProgress || !recoveryInFlight) {
            recoveryInFlight = false;
            recoveryFrameBaselineMs = 0;
            recoveryReasonCode = null;
            return;
        }

        captureStateCounters.recoveryFailures += 1;
        emitCaptureTransition(CAPTURE_STATE.DEGRADED, CAPTURE_TRANSITION_CODE.RECOVERY_DEGRADED, {
            reasonCode
        });
        recoveryInFlight = false;
        recoveryFrameBaselineMs = 0;
        recoveryReasonCode = null;
    }, RECOVERY_TIMEOUT_MS);
}

function initHeartbeatMonitor() {
    heartbeatMonitor = new HeartbeatMonitor('capture-utility', {
        gapThreshold: tier1Config.gapThreshold,
        stallThreshold: tier1Config.stallThreshold,
        interval: tier1Config.interval,
        bufferSize: tier1Config.bufferSize,
        collectMetrics: () => {
            // Collect C++ addon metrics if available
            const addonStats = captureAddon.getStats ? captureAddon.getStats() : {};
            return {
                fragmentRate: fragmentRateCounter.getRate(),
                isCapturing: isCaptureInProgress,
                ...addonStats
            };
        }
    });

    // Forward heartbeat events to main process with threshold evaluation
    heartbeatMonitor.onHeartbeat = (heartbeat) => {
        // Convert heartbeat metrics to PerformanceThresholds format
        const metricsForEval = {};
        if (heartbeat.metrics) {
            if (heartbeat.metrics.tsfnQueueDepth !== undefined) {
                metricsForEval.tsfnQueue = heartbeat.metrics.tsfnQueueDepth;
            }
            if (heartbeat.metrics.cpuUsagePercent !== undefined) {
                metricsForEval.cpuUsage = heartbeat.metrics.cpuUsagePercent;
            }
            if (heartbeat.metrics.avgFrameCaptureMs !== undefined) {
                metricsForEval.frameInterval = heartbeat.metrics.avgFrameCaptureMs;
            }
            if (heartbeat.metrics.avgEncodingMs !== undefined) {
                metricsForEval.encodeLatency = heartbeat.metrics.avgEncodingMs;
            }
        }

        // Evaluate thresholds and calculate health score
        const issues = performanceThresholds.getIssues(metricsForEval);
        const healthScore = performanceThresholds.getHealthScore(metricsForEval);

        // Add health data to heartbeat
        const enrichedHeartbeat = {
            ...heartbeat,
            healthScore,
            issues,
            thresholdStatus: issues.length === 0 ? STATUS.OK :
                             issues.some(i => i.status === STATUS.CRITICAL) ? STATUS.CRITICAL : STATUS.WARNING
        };

        process.parentPort.postMessage({
            type: 'diagnostics-heartbeat',
            payload: enrichedHeartbeat
        });

        // Forward threshold violations as separate events
        if (issues.length > 0) {
            process.parentPort.postMessage({
                type: 'diagnostics-threshold-violation',
                payload: {
                    timestamp: Date.now(),
                    issues,
                    healthScore,
                    metrics: metricsForEval
                }
            });
        }
    };

    heartbeatMonitor.onGap = (gap) => {
        captureStateCounters.gapEvents += 1;
        logger.warn('[UtilityProcess] Fragment gap detected:', gap);
        process.parentPort.postMessage({
            type: 'diagnostics-gap',
            payload: gap
        });
        scheduleRecovery(CAPTURE_TRANSITION_CODE.GAP_DETECTED, {
            gapDurationMs: gap?.duration ?? gap?.lastFragmentAge ?? null
        });
    };

    heartbeatMonitor.onStall = (stall) => {
        captureStateCounters.stallEvents += 1;
        logger.error('[UtilityProcess] Fragment stall detected:', stall);
        process.parentPort.postMessage({
            type: 'diagnostics-stall',
            payload: stall
        });
        scheduleRecovery(CAPTURE_TRANSITION_CODE.STALL_DETECTED, {
            stallDurationMs: stall?.duration ?? stall?.lastFragmentAge ?? null
        });
    };

    logger.debug('[UtilityProcess] HeartbeatMonitor initialized');
}

function startHeartbeatMonitor() {
    if (!heartbeatMonitor) {
        initHeartbeatMonitor();
    }
    heartbeatMonitor.startHeartbeat();
    logger.debug('[UtilityProcess] HeartbeatMonitor started');
}

function stopHeartbeatMonitor() {
    if (heartbeatMonitor) {
        heartbeatMonitor.stopHeartbeat();
        logger.debug('[UtilityProcess] HeartbeatMonitor stopped');
    }
}

// Set up audio samples callback if available (for native sender audio path)
if (captureAddon.onAudioSamples && typeof captureAddon.onAudioSamples === 'function') {
    // Store callback in a persistent variable to prevent garbage collection
    const audioSamplesCallback = (samples, timestampUs, channels, sampleRate) => {
        // Only route if native sender audio path is active
        if (!useNativeSenderAudioPath || !nativeSenderAudioPort) {
            return;
        }

        try {
            // Create audio frame message
            const audioFrame = {
                samples: samples,  // Int16Array of interleaved PCM samples
                timestampUs: timestampUs,
                channels: channels,
                sampleRate: sampleRate
            };

            // Transfer the buffer to avoid copy
            const transferList = samples.buffer ? [samples.buffer] : [];
            nativeSenderAudioPort.postMessage(audioFrame, transferList);
        } catch (err) {
            // Log but don't spam - audio comes at high rate
            if (Math.random() < 0.001) {
                logger.warn(`[UtilityProcess] Error sending audio to native sender: ${err.message}`);
            }
        }
    };

    // Keep reference to prevent garbage collection
    global.audioSamplesCallback = audioSamplesCallback;

    captureAddon.onAudioSamples(audioSamplesCallback);
    logger.debug("Audio samples callback registered");
} else {
    logger.debug("Audio samples callback not available in addon");
}

function sendCaptureResponse(requestId, action, result) {
    if (!requestId) {
        if (result && result.success === false) {
            process.parentPort.postMessage({ type: 'error', action, error: result.error });
        }
        return;
    }
    process.parentPort.postMessage({ type: 'capture-response', requestId, action, ...result });
}

// Handle messages from main process
process.parentPort.on('message', async (message) => {
    // Handle both direct messages and messages wrapped in data property
    let actualMessage = message;
    if (message.data && typeof message.data === 'object' && message.data.type) {
        actualMessage = message.data;
    }
    
    if (!actualMessage || !actualMessage.type) {
        logger.warn("[UtilityProcess] Received invalid message:", message);
        return;
    }
    
    logger.debug("[UtilityProcess] Received message:", actualMessage.type);
    
    try {
        switch(actualMessage.type) {
            case 'configure-addon-logger':
                const config = actualMessage.config || {};
                
                // Configure JavaScript logger level based on enabled state
                if (config.enabled === false) {
                    currentLogLevel = 'none';
                } else {
                    currentLogLevel = 'debug'; // Default when enabled
                }
                
                if (captureAddon.configureLogger) {
                    logger.debug('[UtilityProcess] Configuring addon logger with:', config);
                    captureAddon.configureLogger(config);
                } else {
                    logger.warn('[UtilityProcess] Addon does not support configureLogger function.');
                }
                break;
                
            case 'startCapture':
                logger.debug("Starting capture...");
                const captureRequest = actualMessage.captureRequest;
                if (!captureRequest || typeof captureRequest !== 'object' || Array.isArray(captureRequest)) {
                    throw new TypeError('startCapture requires captureRequest');
                }
                const captureType = captureRequest.source?.kind || null;
                const handleValue = captureRequest.source?.handle || null;
                captureStateMachineV2Enabled = actualMessage.captureStateMachineV2 !== false;
                captureSessionConfig = {
                    captureType,
                    handleValue
                };
                resetCaptureStateSession();
                emitCaptureTransition(CAPTURE_STATE.STARTING, CAPTURE_TRANSITION_CODE.START_REQUESTED, {
                    captureType: captureSessionConfig.captureType,
                    stateMachineV2Enabled: captureStateMachineV2Enabled
                });

                // Prevent rapid successive attempts (within 500ms)
                const now = Date.now();
                if (now - lastStartAttemptTime < 500) {
                    logger.warn("[UtilityProcess] Rapid start attempt detected, ignoring");
                    captureStateCounters.errorEvents += 1;
                    emitCaptureTransition(CAPTURE_STATE.DEGRADED, CAPTURE_TRANSITION_CODE.ERROR, {
                        reason: 'rapid-start-attempt'
                    });
                    process.parentPort.postMessage({
                        type: 'captureStarted',
                        success: false,
                        error: 'Please wait before starting capture again'
                    });
                    break;
                }
                lastStartAttemptTime = now;

                // Check if capture is already in progress
                if (isCaptureInProgress) {
                    logger.warn("[UtilityProcess] Capture already in progress, attempting recovery");
                    captureStateCounters.restartAttempts += 1;

                    // Try to stop the existing capture first
                    try {
                        logger.debug("[UtilityProcess] Force stopping existing capture");
                        await stopNativeCapture(captureAddon);
                        // Clear callback
                        if (currentFragmentCallback !== null) {
                            if (typeof captureAddon.onFragmentReady === 'function') {
                                captureAddon.onFragmentReady(null);
                            }
                            currentFragmentCallback = null;
                        }
                        // Reset state and continue with new capture
                        isCaptureInProgress = false;
                        cachedInitSegment = null;
                        fragmentCounter = 0;
                        if (typeof captureAddon.isCapturing === 'function' && captureAddon.isCapturing()) {
                            throw new Error('Capture addon still reports active after stop');
                        }
                    } catch (error) {
                        logger.error("[UtilityProcess] Failed to stop existing capture:", error);
                        captureStateCounters.errorEvents += 1;
                        emitCaptureTransition(CAPTURE_STATE.DEGRADED, CAPTURE_TRANSITION_CODE.ERROR, {
                            reason: 'failed-stop-existing-capture',
                            error: error.message
                        });
                        process.parentPort.postMessage({
                            type: 'captureStarted',
                            success: false,
                            error: 'Failed to stop existing capture'
                        });
                        break;
                    }
                }

                cachedInitSegment = null;
                isCaptureInProgress = true;

                try {
                    logger.debug("Using canonical capture request:", captureRequest);
                    captureAddon.captureSetup(captureRequest);
                } catch (error) {
                    logger.error("[UtilityProcess] Failed to setup capture:", error);
                    isCaptureInProgress = false;
                    captureStateCounters.errorEvents += 1;
                    emitCaptureTransition(CAPTURE_STATE.DEGRADED, CAPTURE_TRANSITION_CODE.ERROR, {
                        reason: 'capture-setup-failed',
                        error: error.message
                    });
                    process.parentPort.postMessage({
                        type: 'captureStarted',
                        success: false,
                        error: error.message
                    });
                    break;
                }
                
                // Register async callback for fragment-ready notifications
                if (typeof captureAddon.onFragmentReady === 'function') {
                    // Clear any existing callback first
                    if (currentFragmentCallback !== null) {
                        logger.debug("[UtilityProcess] Clearing existing fragment callback before registering new one");
                        // Try to unregister if the addon supports it
                        if (typeof captureAddon.clearFragmentCallback === 'function') {
                            captureAddon.clearFragmentCallback();
                        }
                        // Set callback to null to pass nothing, which should stop the callback
                        captureAddon.onFragmentReady(null);
                        currentFragmentCallback = null;
                    }

                    // Create and store the new callback
                    currentFragmentCallback = (packet) => {
                        // Only process if capture is actually in progress
                        if (!isCaptureInProgress) {
                            logger.debug("[UtilityProcess] Fragment received but capture not in progress, ignoring");
                            return;
                        }

                        // Record fragment for diagnostics
                        fragmentRateCounter.increment();
                        if (heartbeatMonitor) {
                            heartbeatMonitor.recordFragment();
                        }

                        fragmentCounter++;
                        const now = Date.now();
                        if (now - lastFragmentLogTime > 5000) {
                            logger.debug(`[UtilityProcess] Fragment rate: ${fragmentCounter} fragments in last 5 seconds`);
                            fragmentCounter = 0;
                            lastFragmentLogTime = now;
                        }

                          if (packet && packet.payload) {
                            observeVideoPacket(packet);

                            // If native sender path is active, send video frames directly to sender utility
                            // This bypasses main process for lowest latency
                            // IMPORTANT: Only send VIDEO packets to the frame port, not audio
                            // Audio is handled separately via onAudioSamples callback
                            if (useNativeSenderPath && nativeSenderPort && packet.type === 'video') {
                                try {
                                    if (!Number.isInteger(packet.branchIndex) || packet.branchIndex < 0) {
                                        throw new Error('EncodedVideoFrameDTO.branchIndex must be a non-negative integer');
                                    }
                                    if (
                                        packet.temporalIndex !== null
                                        && (!Number.isInteger(packet.temporalIndex) || packet.temporalIndex < 0)
                                    ) {
                                        throw new Error('EncodedVideoFrameDTO.temporalIndex must be null or a non-negative integer');
                                    }
                                    // Extract frame data for native sender
                                    const frameData = {
                                        payload: packet.payload,
                                        timestampUs: packet.timestampUs,
                                        durationUs: packet.durationUs,
                                        enqueuedAtMs: packet.enqueuedAtMs,
                                        isKeyFrame: packet.isKeyFrame === true,
                                        width: packet.width || 0,
                                        height: packet.height || 0,
                                        branchIndex: packet.branchIndex,
                                        temporalIndex: packet.temporalIndex
                                    };
                                    // Transfer the buffer to avoid copy
                                    const transferList = packet.payload.buffer ? [packet.payload.buffer] : [];
                                    nativeSenderPort.postMessage(frameData, transferList);
                                } catch (err) {
                                    // Log but don't spam - frames come at high rate
                                    if (Math.random() < 0.01) {
                                        logger.warn(`[UtilityProcess] Error sending to native sender: ${err.message}`);
                                    }
                                }
                            }

                            // Always send to main process for WebCodecs fallback path
                            // (main process will ignore if native path is active)
                            const message = {
                                type: 'capture-data',
                                payload: packet
                            };
                            // Use ArrayBuffer transfer to avoid serialization copy
                            // The payload.buffer is the underlying ArrayBuffer of the Uint8Array/Buffer
                            const transferList = packet.payload.buffer ? [packet.payload.buffer] : [];
                            process.parentPort.postMessage(message, transferList);
                        }
                    };

                    // Register the new callback
                    captureAddon.onFragmentReady(currentFragmentCallback);
                    logger.debug("[UtilityProcess] Fragment callback registered");
                }
                
                // Start diagnostics heartbeat monitor
                startHeartbeatMonitor();
                emitCaptureTransition(CAPTURE_STATE.RUNNING, CAPTURE_TRANSITION_CODE.STARTED, {
                    captureType: captureSessionConfig.captureType
                });

                process.parentPort.postMessage({
                    type: 'captureStarted',
                    success: true
                });
                break;

            case 'stopCapture':
                logger.debug("[UtilityProcess] Stopping capture");
                emitCaptureTransition(CAPTURE_STATE.STOPPING, CAPTURE_TRANSITION_CODE.STOP_REQUESTED);
                stopHeartbeatMonitor();

                // Clear the fragment callback first
                if (currentFragmentCallback !== null) {
                    logger.debug("[UtilityProcess] Clearing fragment callback");
                    try {
                        // Try addon-specific clear function if available
                        if (typeof captureAddon.clearFragmentCallback === 'function') {
                            captureAddon.clearFragmentCallback();
                        }
                        // Also try to set null callback to stop receiving events
                        if (typeof captureAddon.onFragmentReady === 'function') {
                            captureAddon.onFragmentReady(null);
                        }
                    } catch (error) {
                        logger.error("[UtilityProcess] Error clearing fragment callback:", error);
                    }
                    currentFragmentCallback = null;
                }

                // Now stop the capture
                await stopNativeCapture(captureAddon);
                logger.debug("[UtilityProcess] Capture stopped successfully");

                // Stop diagnostics heartbeat monitor
                stopHeartbeatMonitor();

                // Reset all state
                if (recoveryTimeoutId) {
                    clearTimeout(recoveryTimeoutId);
                    recoveryTimeoutId = null;
                }
                isCaptureInProgress = false;
                cachedInitSegment = null;
                fragmentCounter = 0;
                lastFragmentLogTime = Date.now();
                recoveryInFlight = false;
                recoveryFrameBaselineMs = 0;
                recoveryReasonCode = null;
                emitCaptureTransition(CAPTURE_STATE.IDLE, CAPTURE_TRANSITION_CODE.STOPPED);

                process.parentPort.postMessage({
                    type: 'captureStopped'
                });
                break;

            case 'getStats':
                logger.debug('[UtilityProcess] Getting capture stats');
                try {
                    const addonStats = captureAddon.getStats ? captureAddon.getStats() : {};
                    const heartbeatStats = heartbeatMonitor ? heartbeatMonitor.getStats() : {};
                    sendCaptureResponse(actualMessage.requestId, 'getStats', {
                        success: true,
                        payload: {
                            addon: addonStats,
                            heartbeat: heartbeatStats,
                            fragmentRate: fragmentRateCounter.getRate(),
                            isCapturing: isCaptureInProgress,
                            stateMachine: {
                                enabled: captureStateMachineV2Enabled,
                                state: captureState,
                                stateSinceMs,
                                lastVideoFrameAtMs,
                                session: {
                                    captureType: captureSessionConfig.captureType,
                                    handleValue: captureSessionConfig.handleValue
                                },
                                counters: { ...captureStateCounters }
                            }
                        }
                    });
                } catch (error) {
                    logger.error('[UtilityProcess] Error getting stats:', error);
                    sendCaptureResponse(actualMessage.requestId, 'getStats', { success: false, error: error.message });
                }
                break;

            case 'getInitSegment':
                try {
                    if (!cachedInitSegment && captureAddon.getInitializationSegment) {
                        cachedInitSegment = captureAddon.getInitializationSegment();
                    }
                    sendCaptureResponse(actualMessage.requestId, 'getInitSegment', { success: true, payload: cachedInitSegment });
                } catch (error) {
                    logger.error('[UtilityProcess] Error getting init segment:', error);
                    sendCaptureResponse(actualMessage.requestId, 'getInitSegment', { success: false, error: error.message });
                }
                break;

            case 'listWindows':
                logger.debug("[UtilityProcess] Listing windows...");
                try {
                    const windows = captureAddon.listWindows ? captureAddon.listWindows() : [];
                    sendCaptureResponse(actualMessage.requestId, 'listWindows', { success: true, payload: windows });
                } catch (error) {
                    logger.error("[UtilityProcess] Error listing windows:", error);
                    sendCaptureResponse(actualMessage.requestId, 'listWindows', { success: false, error: error.message });
                }
                break;

            case 'getWindowThumbnail': {
                try {
                    const payload = await getWindowThumbnail(actualMessage);
                    sendCaptureResponse(actualMessage.requestId, 'getWindowThumbnail', { success: true, payload });
                } catch (error) {
                    sendCaptureResponse(actualMessage.requestId, 'getWindowThumbnail', { success: false, error: error.message });
                }
                break;
            }

            case 'listMonitors':
                logger.debug("[UtilityProcess] Listing monitors...");
                try {
                    const monitors = captureAddon.listMonitors ? captureAddon.listMonitors() : [];
                    sendCaptureResponse(actualMessage.requestId, 'listMonitors', { success: true, payload: monitors });
                } catch (error) {
                    logger.error("[UtilityProcess] Error listing monitors:", error);
                    sendCaptureResponse(actualMessage.requestId, 'listMonitors', { success: false, error: error.message });
                }
                break;
                
            case 'requestKeyFrame':
                logger.debug('[UtilityProcess] Requesting keyframe from addon');
                if (!requestKeyframeFromAddon()) {
                    logger.warn('[UtilityProcess] Capture addon keyframe request was unavailable or failed.');
                }
                break;
                
            // --- Native Sender Frame Port (Direct IPC) ---
            case 'setFramePort':
                // Receive MessagePort for direct frame delivery to sender utility
                // This bypasses main process for lowest latency
                logger.debug('[UtilityProcess] Setting up native sender frame port');
                try {
                    if (actualMessage.port) {
                        // Close existing port if any
                        if (nativeSenderPort) {
                            try {
                                nativeSenderPort.close();
                            } catch (e) {
                                // Ignore close errors
                            }
                        }

                        nativeSenderPort = actualMessage.port;
                        useNativeSenderPath = true;

                        // Handle port closure
                        nativeSenderPort.on('close', () => {
                            logger.debug('[UtilityProcess] Native sender port closed');
                            nativeSenderPort = null;
                            useNativeSenderPath = false;
                        });

                        // Start the port to receive messages (if needed for bidirectional)
                        nativeSenderPort.start();

                        logger.debug('[UtilityProcess] Native sender frame port configured');
                        process.parentPort.postMessage({
                            type: 'framePortReady',
                            success: true
                        });
                    } else {
                        logger.warn('[UtilityProcess] setFramePort called without port');
                        process.parentPort.postMessage({
                            type: 'framePortReady',
                            success: false,
                            error: 'No port provided'
                        });
                    }
                } catch (error) {
                    logger.error('[UtilityProcess] Error setting frame port:', error);
                    process.parentPort.postMessage({
                        type: 'error',
                        error: `Frame port setup failed: ${error.message}`
                    });
                }
                break;

            case 'clearFramePort':
                // Disable native sender path and close the port
                logger.debug('[UtilityProcess] Clearing native sender frame port');
                useNativeSenderPath = false;
                if (nativeSenderPort) {
                    try {
                        nativeSenderPort.close();
                    } catch (e) {
                        // Ignore close errors
                    }
                    nativeSenderPort = null;
                }
                process.parentPort.postMessage({
                    type: 'framePortCleared'
                });
                break;

            case 'enableNativeSenderPath':
                // Enable/disable routing frames to native sender
                logger.debug(`[UtilityProcess] Native sender path: ${actualMessage.enabled}`);
                useNativeSenderPath = actualMessage.enabled && nativeSenderPort !== null;
                process.parentPort.postMessage({
                    type: 'nativeSenderPathSet',
                    enabled: useNativeSenderPath
                });
                break;

            // --- Native Sender Audio Port (Direct IPC for audio samples) ---
            case 'setAudioPort':
                // Receive MessagePort for direct audio sample delivery to sender utility
                logger.debug('[UtilityProcess] Setting up native sender audio port');
                try {
                    if (actualMessage.port) {
                        // Close existing port if any
                        if (nativeSenderAudioPort) {
                            try {
                                nativeSenderAudioPort.close();
                            } catch (e) {
                                // Ignore close errors
                            }
                        }

                        nativeSenderAudioPort = actualMessage.port;
                        useNativeSenderAudioPath = true;

                        // Handle port closure
                        nativeSenderAudioPort.on('close', () => {
                            logger.debug('[UtilityProcess] Native sender audio port closed');
                            nativeSenderAudioPort = null;
                            useNativeSenderAudioPath = false;
                        });

                        // Start the port
                        nativeSenderAudioPort.start();

                        logger.debug('[UtilityProcess] Native sender audio port configured');
                        process.parentPort.postMessage({
                            type: 'audioPortReady',
                            success: true
                        });
                    } else {
                        logger.warn('[UtilityProcess] setAudioPort called without port');
                        process.parentPort.postMessage({
                            type: 'audioPortReady',
                            success: false,
                            error: 'No port provided'
                        });
                    }
                } catch (error) {
                    logger.error('[UtilityProcess] Error setting audio port:', error);
                    process.parentPort.postMessage({
                        type: 'error',
                        error: `Audio port setup failed: ${error.message}`
                    });
                }
                break;

            case 'clearAudioPort':
                // Disable native sender audio path and close the port
                logger.debug('[UtilityProcess] Clearing native sender audio port');
                useNativeSenderAudioPath = false;
                if (nativeSenderAudioPort) {
                    try {
                        nativeSenderAudioPort.close();
                    } catch (e) {
                        // Ignore close errors
                    }
                    nativeSenderAudioPort = null;
                }
                process.parentPort.postMessage({
                    type: 'audioPortCleared'
                });
                break;

            case 'enableNativeSenderAudioPath':
                // Enable/disable routing audio to native sender
                logger.debug(`[UtilityProcess] Native sender audio path: ${actualMessage.enabled}`);
                useNativeSenderAudioPath = actualMessage.enabled && nativeSenderAudioPort !== null;
                process.parentPort.postMessage({
                    type: 'nativeSenderAudioPathSet',
                    enabled: useNativeSenderAudioPath
                });
                break;

            case 'exit':
                logger.debug("[UtilityProcess] Exit requested");

                // Close native sender port if active
                if (nativeSenderPort) {
                    try {
                        nativeSenderPort.close();
                    } catch (e) {
                        // Ignore close errors
                    }
                    nativeSenderPort = null;
                    useNativeSenderPath = false;
                }

                // Close native sender audio port if active
                if (nativeSenderAudioPort) {
                    try {
                        nativeSenderAudioPort.close();
                    } catch (e) {
                        // Ignore close errors
                    }
                    nativeSenderAudioPort = null;
                    useNativeSenderAudioPath = false;
                }

                // Clear the fragment callback
                if (currentFragmentCallback !== null) {
                    try {
                        if (typeof captureAddon.clearFragmentCallback === 'function') {
                            captureAddon.clearFragmentCallback();
                        }
                        if (typeof captureAddon.onFragmentReady === 'function') {
                            captureAddon.onFragmentReady(null);
                        }
                    } catch (error) {
                        logger.error("[UtilityProcess] Error clearing fragment callback on exit:", error);
                    }
                    currentFragmentCallback = null;
                }

                // Stop capture if in progress
                let retirementError = null;
                try {
                    await stopNativeCapture(captureAddon);
                } catch (error) {
                    retirementError = error;
                    logger.error("[UtilityProcess] Capture retirement failed:", error);
                    process.parentPort.postMessage({ type: 'error', error: error.message });
                }
                await awaitNativeCaptureRetirement(captureAddon);
                isCaptureInProgress = false;
                resetCaptureStateSession();
                process.exit(retirementError ? 1 : 0);
                break;
                
            default:
                logger.warn("[UtilityProcess] Unknown message type:", actualMessage.type);
        }
    } catch (error) {
        logger.error("[UtilityProcess] Error handling message:", error);
        captureStateCounters.errorEvents += 1;
        if (isCaptureInProgress) {
            emitCaptureTransition(CAPTURE_STATE.DEGRADED, CAPTURE_TRANSITION_CODE.ERROR, {
                reason: 'message-handler-exception',
                error: error.message
            });
        }
        if (actualMessage && actualMessage.requestId) {
            sendCaptureResponse(actualMessage.requestId, actualMessage.type, { success: false, error: error.message });
        } else {
            process.parentPort.postMessage({
                type: 'error',
                error: error.message
            });
        }
    }
});

// Fatal process events leave native callbacks and lifecycle state untrustworthy.
// Reporting is best effort; the parent process exit handler owns recovery.
function terminateAfterFatalEvent(label, reason) {
    try {
        logger.error(`[UtilityProcess] ${label}:`, reason);
    } catch (_) {
        // Fatal reporting must never prevent termination.
    }
    process.exit(1);
}

process.on('uncaughtException', (error) => {
    terminateAfterFatalEvent('Uncaught exception', error);
});

process.on('unhandledRejection', (reason) => {
    terminateAfterFatalEvent('Unhandled rejection', reason);
});

process.parentPort.postMessage({ type: 'ready' });

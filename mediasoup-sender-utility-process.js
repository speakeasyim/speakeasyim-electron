const { validateNativeCaptureRetirementReceipt, stopNativeCapture } = require('./js/utils/NativeCaptureRetirement');
/**
 * mediasoup-sender-utility-process.js
 *
 * Electron utility process for native MediaSoup screen share sending.
 * Runs in isolation from the main/renderer processes for crash safety.
 *
 * Communication:
 * - Receives messages from main process via process.parentPort
 * - Sends responses/events back via process.parentPort.postMessage()
 */

'use strict';

const { assertNativeMediaSignalingResult } = require('./shared/mediaOperationRefusalContract.mjs');

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const net = require('net');

function encodeStopDiagnosticIdentity(value) {
    const identity = String(value);
    return /^[A-Za-z0-9_.:-]{1,64}$/u.test(identity) ? identity
        : `sha256u16:${crypto.createHash('sha256').update(identity, 'utf16le').digest('hex')}`;
}

function requireStopDiagnosticRecord(record) {
    if (!/^[\x20-\x7e]+$/u.test(record) || Buffer.byteLength(record, 'utf8') + 1 > 512) {
        throw new TypeError('Invalid StopDiagnostic record');
    }
    return record;
}

const { execFileSync } = require('child_process');
const { createRequire } = require('module');
const { monitorEventLoopDelay, performance } = require('perf_hooks');
const KeyframeRecoveryTracker = require('./js/utils/KeyframeRecoveryTracker');
const { validateNativeCaptureStartRequest } = require('./js/utils/BoundaryValidators');
const LinuxPortalScreenCastSession = require('./js/utils/LinuxPortalScreenCastSession');
const {
    createForwardedNativeSenderInputDiagnosticLogPayload
} = require('./js/utils/NativeSenderInputDiagnosticContract');
const {
    normalizeNativeSenderStatsRequest,
    validateNativeSenderMediaKeyInstall
} = require('./js/utils/NativeSenderProducerContract');
const {
    normalizeNativeCaptureEncoderStart,
    validateCaptureEncoderTransition,
    NativeCaptureSourceEvidenceError,
    validateCaptureEncoderRetirement
} = require('./shared/captureEncoderCadenceContract.mjs');
const {
    matchesCaptureEncoderDimensions
} = require('./js/utils/CaptureEncoderTopologyContract');

function requireExactMessage(value, keys, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${label} must be a plain object`);
    }
    const actualKeys = Object.keys(value).sort();
    const expectedKeys = [...keys].sort();
    if (actualKeys.length !== expectedKeys.length || actualKeys.some((key, index) => key !== expectedKeys[index])) {
        throw new TypeError(`${label} fields are invalid`);
    }
}

const INTEGRATED_CAPTURE_START_RETRY_DELAY_MS = 350;
const WGC_CAPTURE_START_STAGES = new Set([
    'setup-acceptance',
    'startup-probe-frame-pool-session',
    'topology',
    'audio-config',
    'media-session-start',
    'normal-frame-pool-session',
    'audio-start',
    'capture-session-start',
    'capture-thread-exception',
    'startup-timeout'
]);
const LINUX_PROCESS_AUDIO_REBIND_SILENCE_MS = 2000;
const LINUX_PROCESS_AUDIO_REBIND_MIN_PACKETS = 64;
const LINUX_PROCESS_AUDIO_REBIND_COOLDOWN_MS = 1500;
const LINUX_PROCESS_AUDIO_TARGET_POLL_MS = 1000;
const LINUX_PROCESS_AUDIO_SAME_TARGET_RESTART_COOLDOWN_MS = 5000;
const SENDER_UTILITY_STATS_POLL_INTERVAL_MS = 5000;

// Support both Electron utility process and Node.js child_process
// In Electron utility processes, parentPort is on process
// In Node.js child_process (ELECTRON_RUN_AS_NODE=1), we use process.send/on
const isElectronUtility = !!process.parentPort;
const parentPort = isElectronUtility ? process.parentPort : {
    postMessage: (msg) => process.send(msg, error => { if (error) debugLog(`Control message ${msg.type} undelivered: ${error.message}`); }),
    on: (event, handler) => {
        if (event === 'message') {
            // Node.js IPC sends messages directly, not wrapped in MessageEvent
            process.on('message', (msg) => handler({ data: msg }));
        }
    }
};

// Native addons must load through a disk-based require. The SEA executable's
// embedded require() resolves builtins only, so require(addonPath) would fail
// there; createRequire anchored at the addon path works in every host.
function requireNativeAddon(addonFilePath) {
    return createRequire(addonFilePath)(addonFilePath);
}

// Debug log file - the per-user app log directory the parent already provisions.
// A fixed name in the shared temp dir lets any local user pre-create the path as
// a symlink (the truncating open then clobbers the target) and read the capture
// metadata this log carries; the per-user directory closes both.
const SENDER_LOG_STREAM_FD = 4;
const hasIPC = isElectronUtility || (process.send !== undefined);
const nativeLogDir = readNonEmptyString(process.env.SPEAKEASY_NATIVE_LOG_DIR);
if (!nativeLogDir) {
    process.stderr.write('[MediaSoupSender] SPEAKEASY_NATIVE_LOG_DIR is required\n');
    process.exit(1);
}
fs.mkdirSync(nativeLogDir, { recursive: true });
const logFile = path.join(nativeLogDir, 'native-sender-debug.log');
const logFileHandle = fs.openSync(logFile, 'w', 0o600);
const senderLogStream = hasIPC ? new net.Socket({ fd: SENDER_LOG_STREAM_FD, readable: false, writable: true }) : null;
senderLogStream?.on('error', error => process.stderr.write(`[MediaSoupSender] Log stream failed: ${error.message}\n`));
let senderLogStreamEnd = null;

function appendDiagnosticJournal(text) {
    fs.writeSync(logFileHandle, `[${new Date().toISOString()}] ${text}\n`);
}

function debugLog(msg, level = 'debug') {
    try {
        appendDiagnosticJournal(msg);
    } catch (error) {
        if (senderLogStream === null) throw error;
        log('error', `LOG ERROR: ${error.message}`);
    }
    if (senderLogStream !== null && senderLogStreamEnd === null) log(level, msg);
}

function sleepSync(milliseconds) {
    const buffer = new SharedArrayBuffer(4);
    const view = new Int32Array(buffer);
    Atomics.wait(view, 0, 0, milliseconds);
}

function errorMessage(error) {
    if (typeof error?.message === 'string' && error.message.length > 0) {
        return error.message;
    }
    return String(error);
}

function readWgcCaptureStartFailure(error, attemptNumber) {
    if (
        error?.code !== 'WGC_START_FAILED' ||
        !WGC_CAPTURE_START_STAGES.has(error?.stage) ||
        typeof error?.hresult !== 'string' ||
        !/^0x[0-9A-F]{8}$/.test(error.hresult)
    ) {
        return null;
    }
    return Object.freeze({
        number: attemptNumber,
        stage: error.stage,
        hresult: error.hresult
    });
}

// A start that resumes after an await with a stale generation has been cancelled
// (user stop, main-side start timeout) or superseded by a newer start, and must
// not commit anything into the active capture.
class CaptureStartCancelledError extends Error {
    constructor(stage) {
        super(`capture start cancelled at ${stage}`);
        this.name = 'CaptureStartCancelledError';
    }
}

function assertCaptureStartCurrent(startGeneration, stage) {
    if (captureStartGeneration !== startGeneration) {
        throw new CaptureStartCancelledError(stage);
    }
}

// The native thread-safe-function trampoline compiles with NAPI_CPP_EXCEPTIONS
// and swallows JS throws, so a malformed control-plane payload would vanish
// silently and leave the transport permanently un-connectable. Terminate
// instead; main fails every pending signaling wait on the process close.
function parseNativeControlPlaneJson(label, text) {
    try {
        return JSON.parse(text);
    } catch (error) {
        terminateAfterFatalEvent(`Native ${label} payload was not valid JSON`, error);
        return null;
    }
}

function readNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0 ? value : '';
}

function inferResourcesPathFromDir(directoryPath) {
    if (path.basename(directoryPath).toLowerCase() === 'resources') {
        return directoryPath;
    }

    return '';
}

function resolveNativeSenderResourcesPath(envResourcesPath, inferredResourcesPath) {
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

function resolveNativeSenderIsPackaged(envIsPackaged, inferredResourcesPath) {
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

function summarizeSendTransportPayload(payload) {
    if (!payload || typeof payload !== 'object') {
        return { type: typeof payload };
    }

    return {
        id: typeof payload.id === 'string' ? payload.id : null,
        iceParameters: payload.iceParameters && typeof payload.iceParameters === 'object'
            ? {
                iceLite: payload.iceParameters.iceLite === true,
                usernameFragmentPresent: typeof payload.iceParameters.usernameFragment === 'string' &&
                    payload.iceParameters.usernameFragment.length > 0,
                credentialPresent: typeof payload.iceParameters.password === 'string' &&
                    payload.iceParameters.password.length > 0
            }
            : null,
        iceCandidateCount: Array.isArray(payload.iceCandidates) ? payload.iceCandidates.length : 0,
        dtlsFingerprintCount: Array.isArray(payload.dtlsParameters?.fingerprints)
            ? payload.dtlsParameters.fingerprints.length
            : 0
    };
}

debugLog('Starting utility process...');
debugLog(`PID: ${process.pid}`);
debugLog(`__dirname: ${__dirname}`);
debugLog(`process.resourcesPath: ${process.resourcesPath}`);

// Determine packaging mode robustly. This process runs outside Electron,
// so process.resourcesPath may be undefined even in packaged builds.
const envIsPackaged = process.env.SPEAKEASY_IS_PACKAGED === '1';
const envResourcesPath = readNonEmptyString(process.env.SPEAKEASY_RESOURCES_PATH);
// Dev-mode addon candidates resolve against the repo root. When this code runs
// inside speakeasy-native-sender.exe, __dirname is the executable's directory,
// so the launcher passes the repo root explicitly.
const resolvedAppRoot = readNonEmptyString(process.env.SPEAKEASY_APP_ROOT) || __dirname;
const inferredResourcesFromDir = inferResourcesPathFromDir(__dirname);
const resolvedResourcesPath = resolveNativeSenderResourcesPath(envResourcesPath, inferredResourcesFromDir);
const isPackaged = resolveNativeSenderIsPackaged(envIsPackaged, inferredResourcesFromDir);
debugLog(`envIsPackaged: ${envIsPackaged}`);
debugLog(`resolvedResourcesPath: ${resolvedResourcesPath}`);
debugLog(`isPackaged: ${isPackaged}`);

// Resolve sender addon path from known build/layout variants.
const senderAddonPlatformDir = process.platform === 'linux' ? 'linux-x64' : 'win32-x64';
const packagedSenderAddonCandidates = process.platform === 'linux'
    ? [
        path.join(resolvedResourcesPath, 'mediasoup_sender.node'),
        path.join(resolvedResourcesPath, 'native', 'mediasoup_sender', 'prebuilds', senderAddonPlatformDir, 'node.napi.node')
    ]
    : [
        path.join(resolvedResourcesPath, 'mediasoup_sender.node'),
        path.join(resolvedResourcesPath, 'native', 'mediasoup_sender', 'build', 'Release', 'Release', 'mediasoup_sender.node'),
        path.join(resolvedResourcesPath, 'native', 'mediasoup_sender', 'build', 'Release', 'mediasoup_sender.node'),
        path.join(resolvedResourcesPath, 'app.asar.unpacked', 'native', 'mediasoup_sender', 'build', 'Release', 'Release', 'mediasoup_sender.node'),
        path.join(resolvedResourcesPath, 'app.asar.unpacked', 'native', 'mediasoup_sender', 'build', 'Release', 'mediasoup_sender.node')
    ];
const devSenderAddonCandidates = process.platform === 'linux'
    ? [
        path.join(resolvedAppRoot, 'native', 'mediasoup_sender', 'build', 'linux', 'Release', 'mediasoup_sender.node'),
        path.join(resolvedAppRoot, 'native', 'mediasoup_sender', 'prebuilds', senderAddonPlatformDir, 'node.napi.node')
    ]
    : [
        path.join(resolvedAppRoot, 'native', 'mediasoup_sender', 'build', 'Release', 'Release', 'mediasoup_sender.node'),
        path.join(resolvedAppRoot, 'native', 'mediasoup_sender', 'build', 'Release', 'mediasoup_sender.node'),
        path.join(resolvedAppRoot, 'native', 'mediasoup_sender', 'prebuilds', senderAddonPlatformDir, 'node.napi.node')
    ];
const addonPathCandidates = isPackaged
    ? packagedSenderAddonCandidates
    : devSenderAddonCandidates;
const addonPath = addonPathCandidates.find((candidate) => fs.existsSync(candidate)) || addonPathCandidates[0];
debugLog(`Addon candidates: ${addonPathCandidates.join(' | ')}`);

debugLog(`Addon path: ${addonPath}`);

try {
    const exists = fs.existsSync(addonPath);
    debugLog(`Addon exists: ${exists}`);
    if (exists) {
        const stats = fs.statSync(addonPath);
        debugLog(`Addon size: ${stats.size} bytes`);
    } else {
        debugLog('ERROR: Addon file not found!');
        // List what's in the directory
        const dir = path.dirname(addonPath);
        if (fs.existsSync(dir)) {
            const files = fs.readdirSync(dir);
            debugLog(`Files in ${dir}: ${files.join(', ')}`);
        } else {
            debugLog(`Directory does not exist: ${dir}`);
        }
    }
} catch (e) {
    debugLog(`Error checking addon: ${e.message}`, 'error');
}

debugLog(`Process arch: ${process.arch}`);
debugLog(`Node version: ${process.version}`);
debugLog(`Electron version: ${process.versions.electron}`);
debugLog(`process.send defined: ${typeof process.send !== 'undefined'}`);
debugLog(`process.parentPort defined: ${typeof process.parentPort !== 'undefined'}`);
debugLog(`isElectronUtility: ${!!process.parentPort}`);

let senderAddon = null;
let isInitialized = false;
let utilitySessionGeneration = 0;
let utilityTransportGeneration = 0;
let activeNativeInputSessionId = null;
let activeNativeVideoProducerId = null;
let nativeInputDiagnosticSequence = 0;

// Capture addon integration - load capture directly in this process to avoid IPC overhead
let captureAddon = null;
let isCapturing = false;
// attemptId of the most recent startCapture from main; echoed in
// capture-started/capture-stopped so main can correlate which attempt won.
let activeCaptureAttemptId = null;


let committedCaptureAttemptId = null;
let activeCaptureCallbackToken = null;
// Bumped by every stop and every new start. A start whose snapshot of this
// counter no longer matches has been cancelled or superseded while awaiting
// portal selection, and must not commit into the active capture.
let captureStartGeneration = 0;
let committedCaptureGeneration = 0;
let captureStopDrainUntilMs = 0;
let captureEncoderStartReceipt = null;
let captureEncoderCadenceEvidence = null;
let captureStopSnapshot = null;
let captureSenderBeforeStopSequence = null;
let lastAuthoritativeRateControlCursorRequest = null;
let nativeFinalizationError = null;
let captureFinalizationError = null;
let capturePipelineMode = 'direct';
let captureWindowHandle = null;
let captureWindowInfo = null;
let captureWidth = 1920;
let captureHeight = 1080;
let frameCount = 0;
let audioCount = 0;
let statsIntervalId = null;
let retainedCaptureStats = null;
let senderStatsPollPending = false;
const keyframeRecovery = new KeyframeRecoveryTracker();
let deferredKeyframeRequest = null;
let keyframeRecoveryTimerToken = 0;
let lastSenderPipelineSnapshot = null;
let lastSenderPipelineSummary = null;
let lastSenderPressureSignature = '';
let lastSenderPressureDiagnostic = null;
let senderPressureDiagnosticHistory = [];
const utilityEventLoopDelay = monitorEventLoopDelay({ resolution: 10 });
utilityEventLoopDelay.enable();
let previousUtilityEventLoopUtilization = performance.eventLoopUtilization();
let previousUtilityCpuUsage = process.cpuUsage();
let previousUtilityResourceUsage = process.resourceUsage();
let previousUtilitySampleEpochMs = Date.now();
let lastUtilityRuntimeSample = null;
let lastCapturePipelineSnapshot = null;
let lastCapturePipelineSummary = null;
let integratedCaptureLifecycleState = null;
let activeLinuxPortalSession = null;
let pendingCaptureStart = null;
let captureStopPromise = null;
let videoChannelReadyGeneration = null;
let captureStopPublicOutcome = null;
let captureStopRawPromise = null;
let activeLinuxAudioCaptureRequest = null;
let activeLinuxAudioPayload = null;
let linuxAudioRebindInProgress = false;
let lastLinuxAudioRebindAttemptAtMs = 0;
let lastLinuxAudioTargetPollAtMs = 0;
let lastLinuxAudioSameTargetRestartAtMs = 0;
let lastLinuxAudioRebindDiagnostic = '';
let activeLinuxAudioLastPacketAtMs = 0;
let activeLinuxAudioLastNonZeroAtMs = 0;

function sampleUtilityRuntime() {
    const sampledEpochMs = Date.now();
    if (
        lastUtilityRuntimeSample &&
        sampledEpochMs - lastUtilityRuntimeSample.sampledEpochMs < 500
    ) {
        return lastUtilityRuntimeSample;
    }
    const eventLoopUtilization = performance.eventLoopUtilization(previousUtilityEventLoopUtilization);
    previousUtilityEventLoopUtilization = performance.eventLoopUtilization();
    const cpuUsage = process.cpuUsage(previousUtilityCpuUsage);
    previousUtilityCpuUsage = process.cpuUsage();
    const resourceUsage = process.resourceUsage();
    const intervalMs = Math.max(0, sampledEpochMs - previousUtilitySampleEpochMs);
    previousUtilitySampleEpochMs = sampledEpochMs;
    lastUtilityRuntimeSample = {
        schemaVersion: 1,
        sampledEpochMs,
        intervalMs,
        eventLoopUtilization: Number.isFinite(eventLoopUtilization.utilization)
            ? eventLoopUtilization.utilization
            : null,
        eventLoopActiveMs: Number.isFinite(eventLoopUtilization.active)
            ? eventLoopUtilization.active
            : null,
        eventLoopIdleMs: Number.isFinite(eventLoopUtilization.idle)
            ? eventLoopUtilization.idle
            : null,
        eventLoopDelayMs: {
            min: Number.isFinite(utilityEventLoopDelay.min) ? utilityEventLoopDelay.min / 1000000 : null,
            max: Number.isFinite(utilityEventLoopDelay.max) ? utilityEventLoopDelay.max / 1000000 : null,
            mean: Number.isFinite(utilityEventLoopDelay.mean) ? utilityEventLoopDelay.mean / 1000000 : null,
            p50: Number.isFinite(utilityEventLoopDelay.percentile(50))
                ? utilityEventLoopDelay.percentile(50) / 1000000
                : null,
            p99: Number.isFinite(utilityEventLoopDelay.percentile(99))
                ? utilityEventLoopDelay.percentile(99) / 1000000
                : null
        },
        cpuUserMs: cpuUsage.user / 1000,
        cpuSystemMs: cpuUsage.system / 1000,
        maxRssBytes: resourceUsage.maxRSS * 1024,
        voluntaryContextSwitches: Math.max(
            0,
            resourceUsage.voluntaryContextSwitches - previousUtilityResourceUsage.voluntaryContextSwitches
        ),
        involuntaryContextSwitches: Math.max(
            0,
            resourceUsage.involuntaryContextSwitches - previousUtilityResourceUsage.involuntaryContextSwitches
        )
    };
    previousUtilityResourceUsage = resourceUsage;
    return lastUtilityRuntimeSample;
}

function normalizeCaptureEncoderMetrics(stats) {
    let captureEncoderStart = null;
    if (process.platform === 'win32') {
        captureEncoderStart = normalizeNativeCaptureEncoderStart(stats.captureEncoderStart, committedCaptureGeneration);
        if (captureEncoderStart.sourceIdentity !== stats.sourceHandle) {
            throw new NativeCaptureSourceEvidenceError('captureEncoderStart.sourceIdentity', { captureEncoderStart });
        }
        validateCaptureEncoderTransition(captureEncoderStartReceipt, captureEncoderStart);
        if (['not-started', 'awaiting-valid-source'].includes(captureEncoderStart.disposition) &&
            (!Array.isArray(stats.topologyBranches) || stats.topologyBranches.length !== 0)) {
            throw new NativeCaptureSourceEvidenceError('captureEncoderStart.disposition', { captureEncoderStart });
        }
        captureEncoderStartReceipt = deepFreeze(structuredClone(captureEncoderStart));
    }
    const frameCallbackRecovery = {
        attempts: Number(stats?.frameCallbackRecoveryAttempts ?? 0),
        successes: Number(stats?.frameCallbackRecoverySuccesses ?? 0),
        failures: Number(stats?.frameCallbackRecoveryFailures ?? 0),
        cancellations: Number(stats?.frameCallbackRecoveryCancellations ?? 0)
    };
    const completedCallbackRecoveries = frameCallbackRecovery.successes +
        frameCallbackRecovery.failures + frameCallbackRecovery.cancellations;
    if (process.platform === 'win32' && (
        Object.values(frameCallbackRecovery).some((value) => !Number.isSafeInteger(value) || value < 0) ||
        completedCallbackRecoveries > frameCallbackRecovery.attempts ||
        frameCallbackRecovery.attempts - completedCallbackRecoveries > 1
    )) throw new Error('Capture frame-callback recovery counters are invalid');
    const windowsBranches = Array.isArray(stats?.topologyBranches)
        ? [...stats.topologyBranches, ...stats.retiredTopologyBranches].map((branch) => ({
            branchIndex: Number(branch?.branchIndex),
            configuredBitrateBps: Number(branch?.configuredBitrate),
            appliedBitrateBps: Number(branch?.appliedBitrate),
            configuredWidth: Number(branch?.configuredWidth),
            configuredHeight: Number(branch?.configuredHeight),
            configuredFps: Number(branch?.configuredFps),
            encoderName: String(branch?.encoderName ?? ''),
            outputTypeSummary: String(branch?.outputTypeSummary ?? ''),
            inputSamples: Number(branch?.inputSamples),
            droppedSamples: Number(branch?.droppedSamples),
            mfEncoderOutputFrames: Number(branch?.mfEncoderOutputFrames),
            mfEncoderOutputAccessUnitPayloadBytes: Number(branch?.mfEncoderOutputAccessUnitPayloadBytes),
            cachedParameterSetPrefixAddedFrames: Number(branch?.cachedParameterSetPrefixAddedFrames),
            cachedParameterSetPrefixAddedBytes: Number(branch?.cachedParameterSetPrefixAddedBytes),
            bridgeOfferedFrames: Number(branch?.bridgeOfferedFrames),
            bridgeOfferedAccessUnitPayloadBytes: Number(branch?.bridgeOfferedAccessUnitPayloadBytes),
            bridgeAcceptedFrames: Number(branch?.bridgeAcceptedFrames),
            bridgeAcceptedAccessUnitPayloadBytes: Number(branch?.bridgeAcceptedAccessUnitPayloadBytes),
            bridgeRejectedFrames: Number(branch?.bridgeRejectedFrames),
            bridgeRejectedAccessUnitPayloadBytes: Number(branch?.bridgeRejectedAccessUnitPayloadBytes),
            bridgePendingFrames: Number(branch?.bridgePendingFrames),
            bridgePendingAccessUnitPayloadBytes: Number(branch?.bridgePendingAccessUnitPayloadBytes),
            bridgeOfferedSequence: Number(branch?.bridgeOfferedSequence),
            bridgeCompletedSequence: Number(branch?.bridgeCompletedSequence),
            bridgeAccountingCallCount: Number(branch?.bridgeAccountingCallCount),
            bridgeAccountingTotalNs: Number(branch?.bridgeAccountingTotalNs),
            bridgeAccountingMaxNs: Number(branch?.bridgeAccountingMaxNs)
        }))
        : [];
    const linuxBranches = Array.isArray(stats?.branchStats)
        ? stats.branchStats.map((branch) => ({
            branchIndex: Number(branch?.branchIndex),
            configuredBitrateBps: Number(branch?.configuredBitrate),
            appliedBitrateBps: Number(branch?.appliedBitrate),
            configuredWidth: Number(branch?.width),
            configuredHeight: Number(branch?.height),
            configuredFps: Number(branch?.configuredFps),
            inputSamples: Number(branch?.inputSamples),
            droppedSamples: Number(branch?.droppedSamples),
            mfEncoderOutputFrames: Number(branch?.encodedFrames),
            mfEncoderOutputAccessUnitPayloadBytes: Number(branch?.bytesEncoded)
        }))
        : [];
    const bridgeBranches = process.platform === 'win32' ? windowsBranches : linuxBranches;
    const branches = process.platform === 'win32'
        ? windowsBranches.slice(0, stats.topologyBranches.length) : linuxBranches;
    return {
        pipelineMode: String(stats?.pipelineMode || capturePipelineMode),
        captureGeneration: committedCaptureGeneration,
        captureIdentity: captureEncoderStart?.captureIdentity ?? null,
        captureEncoderStart,
        topologyEpoch: captureEncoderStart?.topologyEpoch ?? null,
        sourceHandle: String(stats?.sourceHandle ?? ''),
        sourceIdentity: String(stats?.sourceHandle ?? ''),
        captureBoundaryEvidence: process.platform === 'win32'
            ? stats.captureBoundaryEvidence
            : null,
        frameCallbackRecovery,
        capturedAtMonoNs: String(stats?.capturedAtMonoNs ?? ''),
        bridgeOfferedSequence: bridgeBranches.reduce((sum, branch) => sum + branch.bridgeOfferedSequence, 0),
        bridgeCompletedSequence: bridgeBranches.reduce((sum, branch) => sum + branch.bridgeCompletedSequence, 0),
        rateControlMode: captureEncoderStart && ['not-started', 'awaiting-valid-source'].includes(captureEncoderStart.disposition) ? null : stats?.effectiveRateControlMode !== undefined
            ? String(stats.effectiveRateControlMode)
            : typeof stats?.rateControlMode === 'string' ? stats.rateControlMode : null,
        mfAuthority: captureEncoderStart && ['not-started', 'awaiting-valid-source'].includes(captureEncoderStart.disposition) ? null : {
            selectedEncoderName: String(stats?.selectedEncoderName ?? ''),
            selectedEncoderVendor: String(stats?.selectedEncoderVendor ?? ''),
            selectedEncoderAdapterDescription: String(stats?.selectedEncoderAdapterDescription ?? ''),
            selectedEncoderAdapterLuid: String(stats?.selectedEncoderAdapterLuid ?? ''),
            selectedEncoderD3D11Aware: stats?.selectedEncoderD3D11Aware === true,
            effectiveOmitNv12Stride: stats?.effectiveOmitNv12Stride === true,
            effectiveQualityPreset: Number(stats?.effectiveQualityPreset),
            effectiveLowLatencyMode: stats?.effectiveLowLatencyMode === true,
            inputTypeSummary: String(stats?.inputTypeSummary ?? ''),
            outputTypeSummary: String(stats?.outputTypeSummary ?? '')
        },
        branches,
        bridgeBranches,
        audio: {
            selectedMode: String(
                stats?.audioCaptureMode !== undefined
                    ? stats.audioCaptureMode
                    : (activeLinuxAudioPayload?.mode ?? '')
            ),
            activationRoots: Array.isArray(stats?.audioActivationRoots)
                ? stats.audioActivationRoots.map(Number)
                : Array.isArray(activeLinuxAudioPayload?.requestedProcessIds)
                    ? activeLinuxAudioPayload.requestedProcessIds.map(Number)
                    : [],
            activationExcludesRoot: stats?.audioActivationExcludesRoot === true,
            callbackCount: Number(stats?.audioCallbackCount ?? stats?.audioPacketsCaptured ?? 0),
            bufferCount: Number(stats?.audioBufferCount ?? stats?.audioPacketsCaptured ?? 0),
            sampleCount: Number(stats?.audioSampleCount ?? 0),
            silentFlagBufferCount: Number(stats?.audioSilentFlagBufferCount ?? 0),
            nonZeroSampleCount: Number(stats?.audioNonZeroSampleCount ?? stats?.audioNonZeroSamplesCaptured ?? 0),
            peakAbsoluteSample: Number(stats?.audioPeakAbsoluteSample ?? 0),
            firstPcmTimestampUs: Number(stats?.firstAudioPcmTimestampUs ?? stats?.firstAudioTimestampUs ?? -1),
            lastPcmTimestampUs: Number(stats?.lastAudioPcmTimestampUs ?? stats?.lastAudioTimestampUs ?? -1),
            mixerLateBucketCount: Number(stats?.audioMixerLateBucketCount ?? 0),
            mixerDuplicateBucketCount: Number(stats?.audioMixerDuplicateBucketCount ?? 0),
            mixerMissingSourceCount: Number(stats?.audioMixerMissingSourceCount ?? 0),
            mixerClippedSampleCount: Number(stats?.audioMixerClippedSampleCount ?? 0),
            sinkFrames: Number(stats?.sinkAudioFrames ?? stats?.audioBridgeQueuedPackets ?? 0),
            sinkAccepted: Number(stats?.sinkAudioAccepted ?? stats?.audioBridgeQueuedPackets ?? 0),
            sinkRejected: Number(stats?.sinkAudioRejected ?? stats?.audioBridgeDroppedPackets ?? 0),
            sinkGone: Number(stats?.sinkAudioSinkGone ?? 0)
        }
    };
}

const CAPTURE_BRIDGE_FIELDS = Object.freeze([
    'mfEncoderOutputFrames',
    'mfEncoderOutputAccessUnitPayloadBytes',
    'cachedParameterSetPrefixAddedFrames',
    'cachedParameterSetPrefixAddedBytes',
    'bridgeOfferedFrames',
    'bridgeOfferedAccessUnitPayloadBytes',
    'bridgeAcceptedFrames',
    'bridgeAcceptedAccessUnitPayloadBytes',
    'bridgeRejectedFrames',
    'bridgeRejectedAccessUnitPayloadBytes',
    'bridgePendingFrames',
    'bridgePendingAccessUnitPayloadBytes',
    'bridgeOfferedSequence',
    'bridgeCompletedSequence',
    'bridgeAccountingCallCount',
    'bridgeAccountingTotalNs',
    'bridgeAccountingMaxNs'
]);
const CAPTURE_RATE_CONTROL_MODES = new Set(['0', '1', '2', '4']);

function deepFreeze(value) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
    for (const child of Object.values(value)) deepFreeze(child);
    return Object.freeze(value);
}

function attachCaptureBridgeEvidence(
    stats,
    captureMetricsBefore,
    captureMetricsAfter,
    authoritative
) {
    if (process.platform !== 'win32') {
        return;
    }
    if (
        !captureMetricsBefore ||
        !captureMetricsAfter ||
        !Array.isArray(captureMetricsBefore.branches) ||
        !Array.isArray(captureMetricsAfter.branches)
    ) {
        if (authoritative) {
            throw new Error('authoritative native stats require capture bridge metrics');
        }
        return;
    }
    const captureMetrics = captureMetricsAfter;
    if (Array.isArray(stats?.video?.ridDeliveryEvidence)) {
        stats.video = { ...stats.video, ridDeliveryEvidence: stats.video.ridDeliveryEvidence.map(row => ({ ...row })) };
    }
    const evidence = stats?.video?.ridDeliveryEvidence;
    const configured = stats?.video?.simulcast?.configuredEncodings;
    const ridSnapshot = stats?.video?.ridDeliverySnapshot;
    const rtcStatsAuthority = stats?.video?.rtcStatsAuthority;
    const journalGeneration = Number(stats?.video?.rateControlJournal?.producerGeneration);
    const terminal = stats?.video?.rateControlJournal?.sealed === true;
    const mediaKeyOutput = stats?.video?.mediaKeyOutput;
    const activeAdmissionValid = ridSnapshot?.deliveryFence?.admissionOpen === true ||
        (ridSnapshot?.deliveryFence?.admissionOpen === false &&
            mediaKeyOutput?.producerGeneration === journalGeneration &&
            mediaKeyOutput.awaitingKey === true &&
            mediaKeyOutput.admittedCallbacks === 0 && mediaKeyOutput.admittedEncryptions === 0 &&
            mediaKeyOutput.admittedPreparations === 0);
    if (!Array.isArray(evidence) || !Array.isArray(configured) || evidence.length !== configured.length) {
        throw new Error('capture bridge join requires aligned native RID evidence and configuration');
    }
    if (
        !Number.isSafeInteger(captureMetrics.captureGeneration) ||
        captureMetrics.captureGeneration <= 0 ||
        !Number.isSafeInteger(journalGeneration) ||
        journalGeneration <= 0 ||
        ridSnapshot?.producerGeneration !== journalGeneration ||
        !Number.isSafeInteger(ridSnapshot?.snapshotSequence) || ridSnapshot.snapshotSequence < 1 ||
        !Number.isSafeInteger(ridSnapshot?.mutationSequence) || ridSnapshot.mutationSequence < 0 ||
        rtcStatsAuthority?.producerGeneration !== journalGeneration ||
        !Number.isSafeInteger(rtcStatsAuthority?.requestSequence) || rtcStatsAuthority.requestSequence < 1 ||
        typeof captureMetrics.sourceIdentity !== 'string' ||
        captureMetrics.sourceIdentity.length === 0 ||
        captureMetrics.sourceHandle !== captureMetrics.sourceIdentity ||
        !/^[1-9]\d*$/u.test(captureMetrics.capturedAtMonoNs) ||
        !Number.isSafeInteger(captureMetrics.bridgeOfferedSequence) ||
        !Number.isSafeInteger(captureMetrics.bridgeCompletedSequence) ||
        (terminal && captureMetrics.bridgeOfferedSequence !== captureMetrics.bridgeCompletedSequence)
    ) {
        throw new Error('capture bridge join generation/source authority is invalid');
    }
    if (
        (!terminal && (ridSnapshot.state !== 'active' || !activeAdmissionValid)) ||
        (terminal && (
            ridSnapshot.state !== 'terminal' ||
            ridSnapshot.deliveryFence?.admissionOpen !== false ||
            ridSnapshot.deliveryFence?.drainStarted !== true ||
            ridSnapshot.deliveryFence?.drained !== true ||
            ridSnapshot.deliveryFence?.directPushStopped !== true ||
            ridSnapshot.deliveryFence?.produceThreadJoined !== true ||
            rtcStatsAuthority?.producer?.disposition !== 'fresh' ||
            rtcStatsAuthority?.producer?.ageUs !== 0
        ))
    ) throw new Error('capture bridge join native snapshot authority is invalid');
    if (
        captureMetricsBefore.captureGeneration !== captureMetrics.captureGeneration ||
        captureMetricsBefore.captureIdentity !== captureMetrics.captureIdentity ||
        captureMetricsBefore.sourceHandle !== captureMetrics.sourceHandle ||
        captureMetricsBefore.sourceIdentity !== captureMetrics.sourceIdentity ||
        captureMetricsBefore.bridgeOfferedSequence > captureMetrics.bridgeOfferedSequence ||
        captureMetricsBefore.bridgeCompletedSequence > captureMetrics.bridgeCompletedSequence
    ) {
        throw new Error('capture bridge join causal bracket is invalid');
    }
    for (let index = 0; index < evidence.length; index += 1) {
        const ridEvidence = evidence[index];
        const encoding = configured[index];
        if (
            ridEvidence.encodingIndex !== index ||
            encoding.index !== index ||
            ridEvidence.branchIndex !== encoding.branchIndex ||
            ridEvidence.rid !== encoding.rid
        ) {
            throw new Error(`capture bridge join native RID/config mismatch at encoding ${index}`);
        }
    }
    if (['not-started', 'awaiting-valid-source'].includes(captureMetrics.captureEncoderStart?.disposition)) {
        const pendingCadence = validateCaptureEncoderRetirement(captureMetricsBefore.captureEncoderStart, captureMetricsAfter);
        if (pendingCadence.disposition !== 'not-started' || captureMetricsBefore.bridgeOfferedSequence !== 0 ||
            captureMetricsBefore.bridgeCompletedSequence !== 0) throw new TypeError('Pending capture bridge has input');
        if (evidence.some(row => row.captureOfferedFrames !== 0 || row.captureOfferedAccessUnitPayloadBytes !== 0)) {
            throw new TypeError('Pending capture has sender bridge input');
        }
        stats.captureEncoderStart = captureMetrics.captureEncoderStart;
        return;
    }
    if (!CAPTURE_RATE_CONTROL_MODES.has(captureMetrics.rateControlMode)) {
        throw new Error(`capture bridge join has invalid rateControlMode=${captureMetrics.rateControlMode}`);
    }
    const branchesByIndex = new Map();
    for (const branch of captureMetrics.bridgeBranches) {
        if (!Number.isSafeInteger(branch.branchIndex) || branchesByIndex.has(branch.branchIndex)) {
            throw new Error('capture bridge join has invalid or duplicate branch identity');
        }
        for (const field of CAPTURE_BRIDGE_FIELDS) {
            if (!Number.isSafeInteger(branch[field]) || branch[field] < 0) {
                throw new Error(`capture bridge join branch ${branch.branchIndex} has invalid ${field}`);
            }
        }
        if (terminal && (
            branch.bridgeOfferedSequence !== branch.bridgeCompletedSequence ||
            branch.bridgeOfferedSequence !== branch.bridgeOfferedFrames ||
            branch.bridgePendingFrames !== 0 ||
            branch.bridgePendingAccessUnitPayloadBytes !== 0
        )) {
            throw new Error(`capture bridge join branch ${branch.branchIndex} is not terminal`);
        }
        branchesByIndex.set(branch.branchIndex, branch);
    }
    const beforeBranchesByIndex = new Map(
        captureMetricsBefore.bridgeBranches.map((branch) => [branch.branchIndex, branch])
    );
    const pendingBefore = ['not-started', 'awaiting-valid-source'].includes(captureMetricsBefore.captureEncoderStart?.disposition);
    if (pendingBefore) validateCaptureEncoderRetirement(captureMetricsBefore.captureEncoderStart, captureMetricsBefore);
    for (let index = 0; index < evidence.length; index += 1) {
        const ridEvidence = evidence[index];
        const encoding = configured[index];
        const branch = branchesByIndex.get(ridEvidence.branchIndex);
        const beforeBranch = beforeBranchesByIndex.get(ridEvidence.branchIndex);
        if (!branch || (!beforeBranch && !pendingBefore)) {
            throw new Error(`capture bridge join missing branch ${ridEvidence.branchIndex}`);
        }
        const beforeCompletedFrames = pendingBefore ? 0 : beforeBranch.bridgeAcceptedFrames + beforeBranch.bridgeRejectedFrames;
        const beforeCompletedBytes = pendingBefore ? 0 : beforeBranch.bridgeAcceptedAccessUnitPayloadBytes + beforeBranch.bridgeRejectedAccessUnitPayloadBytes;
        const activeBracketValid =
            beforeCompletedFrames <= ridEvidence.captureOfferedFrames &&
            ridEvidence.captureOfferedFrames <= branch.bridgeOfferedFrames &&
            beforeCompletedBytes <= ridEvidence.captureOfferedAccessUnitPayloadBytes &&
            ridEvidence.captureOfferedAccessUnitPayloadBytes <=
                branch.bridgeOfferedAccessUnitPayloadBytes;
        const dimensionsMatch = matchesCaptureEncoderDimensions(configured.length, branch, encoding);
        if (
            !dimensionsMatch ||
            branch.configuredFps !== encoding.maxFramerate ||
            (!terminal && !activeBracketValid) ||
            (terminal && (
                branch.bridgeAcceptedFrames > ridEvidence.captureOfferedFrames ||
                ridEvidence.captureOfferedFrames > branch.bridgeOfferedFrames ||
                branch.bridgeAcceptedAccessUnitPayloadBytes >
                    ridEvidence.captureOfferedAccessUnitPayloadBytes ||
                ridEvidence.captureOfferedAccessUnitPayloadBytes >
                    branch.bridgeOfferedAccessUnitPayloadBytes ||
                branch.bridgeAcceptedFrames + branch.bridgeRejectedFrames !==
                    branch.bridgeOfferedFrames ||
                branch.bridgeAcceptedAccessUnitPayloadBytes +
                    branch.bridgeRejectedAccessUnitPayloadBytes !==
                    branch.bridgeOfferedAccessUnitPayloadBytes
            ))
        ) {
            throw new Error(
                `capture bridge join conservation/config mismatch for ${ridEvidence.rid}:` +
                JSON.stringify({
                    terminal,
                    configured: {
                        branch: [branch.configuredWidth, branch.configuredHeight, branch.configuredFps],
                        encoding: [encoding.width, encoding.height, encoding.maxFramerate]
                    },
                    frames: {
                        beforeCompleted: beforeCompletedFrames,
                        senderOffered: ridEvidence.captureOfferedFrames,
                        afterOffered: branch.bridgeOfferedFrames,
                        afterAccepted: branch.bridgeAcceptedFrames,
                        afterRejected: branch.bridgeRejectedFrames,
                        afterPending: branch.bridgePendingFrames
                    },
                    bytes: {
                        beforeCompleted: beforeCompletedBytes,
                        senderOffered: ridEvidence.captureOfferedAccessUnitPayloadBytes,
                        afterOffered: branch.bridgeOfferedAccessUnitPayloadBytes,
                        afterAccepted: branch.bridgeAcceptedAccessUnitPayloadBytes,
                        afterRejected: branch.bridgeRejectedAccessUnitPayloadBytes,
                        afterPending: branch.bridgePendingAccessUnitPayloadBytes
                    }
                })
            );
        }
        ridEvidence.captureEncoderConfiguration = {
            captureGeneration: captureMetrics.captureGeneration,
            producerGeneration: journalGeneration,
            sourceIdentity: captureMetrics.sourceIdentity,
            sourceHandle: captureMetrics.sourceHandle,
            capturedAtMonoNs: captureMetrics.capturedAtMonoNs,
            rateControlMode: captureMetrics.rateControlMode,
            branchIndex: branch.branchIndex,
            mfConfiguredBitrateBps: branch.configuredBitrateBps,
            appliedBitrateBps: branch.appliedBitrateBps,
            configuredWidth: branch.configuredWidth,
            mfAuthority: {
                ...captureMetrics.mfAuthority,
                selectedEncoderName:
                    branch.encoderName || captureMetrics.mfAuthority.selectedEncoderName,
                outputTypeSummary:
                    branch.outputTypeSummary || captureMetrics.mfAuthority.outputTypeSummary
            },
            configuredHeight: branch.configuredHeight,
            configuredFps: branch.configuredFps,
            captureJoin: {
                mode: terminal ? 'frozen-terminal-conservation' : 'active-causal-bracket',
                beforeCompletedFrames,
                beforeCompletedAccessUnitPayloadBytes: beforeCompletedBytes,
                senderOfferedFrames: ridEvidence.captureOfferedFrames,
                senderOfferedAccessUnitPayloadBytes: ridEvidence.captureOfferedAccessUnitPayloadBytes,
                afterOfferedFrames: branch.bridgeOfferedFrames,
                afterOfferedAccessUnitPayloadBytes: branch.bridgeOfferedAccessUnitPayloadBytes
            },
            ...Object.fromEntries(CAPTURE_BRIDGE_FIELDS.map((field) => [field, branch[field]]))
        };
    }
}

function readCaptureEncoderMetrics() {
    if (!captureAddon || typeof captureAddon.getStats !== 'function') {
        return null;
    }
    return normalizeCaptureEncoderMetrics(captureAddon.getStats());
}

function readProcessChildren(parentPid) {
    const taskDir = `/proc/${parentPid}/task`;
    const children = [];
    let taskIds = [];
    try {
        taskIds = fs.readdirSync(taskDir);
    } catch (_) {
        return children;
    }

    for (const taskId of taskIds) {
        const childrenPath = path.join(taskDir, taskId, 'children');
        try {
            const rawChildren = fs.readFileSync(childrenPath, 'utf8')
                .trim()
                .split(/\s+/)
                .filter(Boolean)
                .map((value) => Number.parseInt(value, 10))
                .filter((value) => Number.isSafeInteger(value) && value > 0);
            children.push(...rawChildren);
        } catch (_) {}
    }

    return children;
}

function expandLinuxProcessTree(processIds) {
    const visited = new Set();
    const queue = Array.isArray(processIds)
        ? processIds.filter((pid) => Number.isSafeInteger(pid) && pid > 0)
        : [];

    while (queue.length > 0) {
        const pid = queue.shift();
        if (visited.has(pid)) {
            continue;
        }
        visited.add(pid);
        for (const childPid of readProcessChildren(pid)) {
            if (!visited.has(childPid)) {
                queue.push(childPid);
            }
        }
    }

    return Array.from(visited);
}

function readPipeWireGraph() {
    try {
        const graph = JSON.parse(execFileSync('pw-dump', { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }));
        if (!Array.isArray(graph)) {
            throw new Error('pw-dump did not return an array');
        }
        return graph;
    } catch (error) {
        throw new Error(`failed to inspect PipeWire graph: ${errorMessage(error)}`);
    }
}

function readPipeWireAudioOutputNodes(graph) {
    return graph
        .filter((entry) => entry?.type === 'PipeWire:Interface:Node')
        .map((entry) => {
            const props = entry?.info?.props;
            if (!props || props['media.class'] !== 'Stream/Output/Audio') {
                return null;
            }
            const nodeId = Number(entry.id);
            const processId = Number(props['application.process.id']);
            const objectSerial = Number(props['object.serial']);
            const pipeWireTargetObject = Number.isSafeInteger(objectSerial) && objectSerial > 0
                ? objectSerial
                : nodeId;
            return {
                nodeId: Number.isSafeInteger(nodeId) && nodeId > 0 ? nodeId : null,
                objectSerial: Number.isSafeInteger(objectSerial) && objectSerial > 0 ? objectSerial : null,
                pipeWireTargetObject: Number.isSafeInteger(pipeWireTargetObject) && pipeWireTargetObject > 0 ? pipeWireTargetObject : null,
                processId: Number.isSafeInteger(processId) && processId > 0 ? processId : null,
                state: typeof entry?.info?.state === 'string' ? entry.info.state : '',
                pulseCorked: props['pulse.corked'] === true,
                applicationName: typeof props['application.name'] === 'string' ? props['application.name'] : '',
                processBinary: typeof props['application.process.binary'] === 'string' ? props['application.process.binary'] : '',
                nodeName: typeof props['node.name'] === 'string' ? props['node.name'] : '',
                mediaName: typeof props['media.name'] === 'string' ? props['media.name'] : '',
                targetObject: typeof props['target.object'] === 'string' ? props['target.object'] : '',
                format: Array.isArray(entry?.info?.params?.Format) ? entry.info.params.Format[0] : null
            };
        })
        .filter((node) => node && node.nodeId && node.pipeWireTargetObject && node.processId);
}

function summarizePipeWireAudioOutputNodesForLog(nodes) {
    const byState = {};
    const processIds = new Set();
    const targetObjects = new Set();
    const applicationNames = new Set();
    const processBinaries = new Set();
    let corked = 0;
    let uncorked = 0;

    for (const node of nodes) {
        const state = typeof node.state === 'string' && node.state ? node.state : 'unknown';
        byState[state] = (byState[state] || 0) + 1;
        if (node.pulseCorked === true) {
            corked += 1;
        } else {
            uncorked += 1;
        }
        if (Number.isSafeInteger(node.processId) && node.processId > 0) {
            processIds.add(node.processId);
        }
        if (Number.isSafeInteger(node.pipeWireTargetObject) && node.pipeWireTargetObject > 0) {
            targetObjects.add(node.pipeWireTargetObject);
        }
        if (typeof node.applicationName === 'string' && node.applicationName) {
            applicationNames.add(node.applicationName);
        }
        if (typeof node.processBinary === 'string' && node.processBinary) {
            processBinaries.add(node.processBinary);
        }
    }

    return {
        count: nodes.length,
        byState,
        corked,
        uncorked,
        processIds: Array.from(processIds).sort((left, right) => left - right),
        targetObjects: Array.from(targetObjects).sort((left, right) => left - right),
        applicationNames: Array.from(applicationNames).sort(),
        processBinaries: Array.from(processBinaries).sort()
    };
}

function pipeWireAudioSourcesForLog(sources) {
    if (!Array.isArray(sources)) {
        return [];
    }
    return sources.map((source) => ({
        pipeWireNodeId: source.pipeWireNodeId,
        pipeWireObjectSerial: source.pipeWireObjectSerial,
        pipeWireTargetObject: source.pipeWireTargetObject,
        processId: source.processId,
        state: source.state,
        pulseCorked: source.pulseCorked,
        applicationName: source.applicationName,
        processBinary: source.processBinary,
        nodeName: source.nodeName
    }));
}

function readPipeWireAudioSinkNodes(graph) {
    return graph
        .filter((entry) => entry?.type === 'PipeWire:Interface:Node')
        .map((entry) => {
            const props = entry?.info?.props;
            if (!props || props['media.class'] !== 'Audio/Sink') {
                return null;
            }
            const nodeId = Number(entry.id);
            const objectSerial = Number(props['object.serial']);
            const pipeWireTargetObject = Number.isSafeInteger(objectSerial) && objectSerial > 0
                ? objectSerial
                : nodeId;
            return {
                nodeId: Number.isSafeInteger(nodeId) && nodeId > 0 ? nodeId : null,
                objectSerial: Number.isSafeInteger(objectSerial) && objectSerial > 0 ? objectSerial : null,
                pipeWireTargetObject: Number.isSafeInteger(pipeWireTargetObject) && pipeWireTargetObject > 0 ? pipeWireTargetObject : null,
                name: typeof props['node.name'] === 'string' ? props['node.name'] : '',
                description: typeof props['node.description'] === 'string' ? props['node.description'] : ''
            };
        })
        .filter((node) => node && node.nodeId && node.pipeWireTargetObject && node.name);
}

function readPipeWireDefaultAudioSinkName(graph) {
    for (const entry of graph) {
        if (entry?.type !== 'PipeWire:Interface:Metadata') {
            continue;
        }
        if (entry?.props?.['metadata.name'] !== 'default') {
            continue;
        }
        const metadataEntries = Array.isArray(entry.metadata) ? entry.metadata : [];
        const defaultSink = metadataEntries.find((item) => item?.key === 'default.audio.sink') || null;
        const sinkName = defaultSink?.value?.name;
        if (typeof sinkName === 'string' && sinkName.trim()) {
            return sinkName.trim();
        }
    }
    return '';
}

function resolveLinuxAudioPayload(captureRequest) {
    const mode = captureRequest.audio.mode;
    if (mode === 'none') {
        return { mode: 'none', pipeWireTargetObjects: [], matchedProcessIds: [] };
    }
    if (mode === 'system' || mode === 'auto') {
        const graph = readPipeWireGraph();
        const defaultSinkName = readPipeWireDefaultAudioSinkName(graph);
        if (!defaultSinkName) {
            throw new Error('requested Linux system audio is unavailable: no default PipeWire audio sink is configured');
        }
        const sink = readPipeWireAudioSinkNodes(graph).find((node) => node.name === defaultSinkName) || null;
        if (!sink) {
            throw new Error(`requested Linux system audio is unavailable: default PipeWire sink "${defaultSinkName}" was not found`);
        }
        return {
            mode: 'system',
            pipeWireTargetObjects: [sink.pipeWireTargetObject],
            matchedProcessIds: [],
            defaultSinkName,
            pipeWireAudioSources: [{
                pipeWireNodeId: sink.nodeId,
                pipeWireObjectSerial: sink.objectSerial,
                pipeWireTargetObject: sink.pipeWireTargetObject,
                nodeName: sink.name,
                description: sink.description,
                mediaClass: 'Audio/Sink'
            }]
        };
    }
    if (mode !== 'process') {
        throw new Error(`unsupported Linux audio mode: ${mode}`);
    }

    const requestedProcessIds = captureRequest.audio.processIds;
    const expandedProcessIds = expandLinuxProcessTree(requestedProcessIds);
    const processIdSet = new Set(expandedProcessIds);
    const graph = readPipeWireGraph();
    const processMatches = readPipeWireAudioOutputNodes(graph)
        .filter((node) => processIdSet.has(node.processId));
    const matches = processMatches
        .filter((node) => node.state === 'running' && node.pulseCorked !== true);
    if (matches.length === 0) {
        const inactiveSummary = summarizePipeWireAudioOutputNodesForLog(processMatches);
        throw new Error(
            `requested Linux process audio is unavailable: no active uncorked PipeWire output streams matched ` +
            `process ids ${requestedProcessIds.join(',')} inactiveSummary=${JSON.stringify(inactiveSummary)}`
        );
    }

    return {
        mode: 'process',
        pipeWireTargetObjects: Array.from(new Set(matches.map((node) => node.pipeWireTargetObject))),
        matchedProcessIds: Array.from(new Set(matches.map((node) => node.processId))),
        requestedProcessIds,
        expandedProcessIds,
        pipeWireAudioSources: matches.map((node) => ({
            pipeWireNodeId: node.nodeId,
            pipeWireObjectSerial: node.objectSerial,
            pipeWireTargetObject: node.pipeWireTargetObject,
            processId: node.processId,
            state: node.state,
            pulseCorked: node.pulseCorked,
            applicationName: node.applicationName,
            processBinary: node.processBinary,
            nodeName: node.nodeName,
            mediaName: node.mediaName,
            targetObject: node.targetObject
        }))
    };
}

function linuxAudioTargetKey(linuxAudioPayload) {
    if (!linuxAudioPayload || !Array.isArray(linuxAudioPayload.pipeWireTargetObjects)) {
        return '';
    }
    return linuxAudioPayload.pipeWireTargetObjects
        .map((targetObject) => Number(targetObject))
        .filter((targetObject) => Number.isSafeInteger(targetObject) && targetObject > 0)
        .sort((left, right) => left - right)
        .join(',');
}

function resetActiveLinuxAudioRebindState() {
    activeLinuxAudioCaptureRequest = null;
    activeLinuxAudioPayload = null;
    linuxAudioRebindInProgress = false;
    lastLinuxAudioRebindAttemptAtMs = 0;
    lastLinuxAudioTargetPollAtMs = 0;
    lastLinuxAudioSameTargetRestartAtMs = 0;
    lastLinuxAudioRebindDiagnostic = '';
    activeLinuxAudioLastPacketAtMs = 0;
    activeLinuxAudioLastNonZeroAtMs = 0;
}

function activateLinuxAudioRebindState(captureRequest, linuxAudioPayload) {
    if (
        process.platform !== 'linux' ||
        captureRequest.audio.mode !== 'process' ||
        !linuxAudioPayload ||
        linuxAudioPayload.mode !== 'process'
    ) {
        resetActiveLinuxAudioRebindState();
        return;
    }

    activeLinuxAudioCaptureRequest = captureRequest;
    activeLinuxAudioPayload = linuxAudioPayload;
    linuxAudioRebindInProgress = false;
    lastLinuxAudioRebindAttemptAtMs = 0;
    lastLinuxAudioTargetPollAtMs = 0;
    lastLinuxAudioSameTargetRestartAtMs = 0;
    lastLinuxAudioRebindDiagnostic = '';
    activeLinuxAudioLastPacketAtMs = 0;
    activeLinuxAudioLastNonZeroAtMs = 0;
    debugLog(
        `[LinuxProcessAudio] dynamic rebind armed targets=${linuxAudioTargetKey(linuxAudioPayload)} ` +
        `sources=${JSON.stringify(pipeWireAudioSourcesForLog(linuxAudioPayload.pipeWireAudioSources))}`
    );
}

function refreshActiveLinuxAudioSignalState(captureStats) {
    const lastPacketAtMs = readCaptureAudioLastPacketAtMs(captureStats);
    if (lastPacketAtMs > 0) {
        activeLinuxAudioLastPacketAtMs = Math.max(activeLinuxAudioLastPacketAtMs, lastPacketAtMs);
    }

    const lastNonZeroAtMs = readCaptureAudioLastNonZeroAtMs(captureStats);
    if (lastNonZeroAtMs > 0) {
        activeLinuxAudioLastNonZeroAtMs = Math.max(activeLinuxAudioLastNonZeroAtMs, lastNonZeroAtMs);
    }
}

function shouldRebindLinuxProcessAudio(captureStats, nowMs) {
    if (
        !isCapturing ||
        process.platform !== 'linux' ||
        !activeLinuxAudioCaptureRequest ||
        !activeLinuxAudioPayload ||
        linuxAudioRebindInProgress ||
        !captureAddon ||
        typeof captureAddon.updateAudioTargets !== 'function'
    ) {
        return false;
    }

    if (nowMs - lastLinuxAudioRebindAttemptAtMs < LINUX_PROCESS_AUDIO_REBIND_COOLDOWN_MS) {
        return false;
    }

    if (!captureStats || typeof captureStats !== 'object') {
        return false;
    }

    refreshActiveLinuxAudioSignalState(captureStats);

    const packetsCaptured = Number(captureStats.audioPacketsCaptured);
    const lastPacketAtMs = Math.max(readCaptureAudioLastPacketAtMs(captureStats), activeLinuxAudioLastPacketAtMs);
    const lastNonZeroAtMs = Math.max(readCaptureAudioLastNonZeroAtMs(captureStats), activeLinuxAudioLastNonZeroAtMs);
    if (
        !Number.isFinite(packetsCaptured) ||
        packetsCaptured < LINUX_PROCESS_AUDIO_REBIND_MIN_PACKETS ||
        !Number.isFinite(lastPacketAtMs) ||
        lastPacketAtMs <= 0 ||
        !Number.isFinite(lastNonZeroAtMs) ||
        lastNonZeroAtMs <= 0
    ) {
        return false;
    }

    const silentSinceLastAudioMs = Math.max(0, lastPacketAtMs - lastNonZeroAtMs);
    return silentSinceLastAudioMs >= LINUX_PROCESS_AUDIO_REBIND_SILENCE_MS ||
        readCaptureAudioConsecutiveSilentPackets(captureStats) >= LINUX_PROCESS_AUDIO_REBIND_MIN_PACKETS;
}

function updateLinuxProcessAudioTargets(resolvedPayload, reason) {
    const result = captureAddon.updateAudioTargets(resolvedPayload);
    activeLinuxAudioPayload = resolvedPayload;
    activeLinuxAudioLastPacketAtMs = 0;
    activeLinuxAudioLastNonZeroAtMs = 0;
    lastLinuxAudioRebindDiagnostic = '';
    log(
        'info',
        `[LinuxProcessAudio] ${reason} targets=${linuxAudioTargetKey(resolvedPayload)} ` +
        `result=${JSON.stringify(result)}`
    );
    return result;
}

function maybeRebindLinuxProcessAudio(captureStats) {
    const nowMs = Date.now();
    const shouldRecoverSilentTarget = shouldRebindLinuxProcessAudio(captureStats, nowMs);
    const shouldRefreshTargetSet =
        !shouldRecoverSilentTarget &&
        isCapturing &&
        process.platform === 'linux' &&
        activeLinuxAudioCaptureRequest &&
        activeLinuxAudioPayload &&
        !linuxAudioRebindInProgress &&
        captureAddon &&
        typeof captureAddon.updateAudioTargets === 'function' &&
        nowMs - lastLinuxAudioTargetPollAtMs >= LINUX_PROCESS_AUDIO_TARGET_POLL_MS &&
        nowMs - lastLinuxAudioRebindAttemptAtMs >= LINUX_PROCESS_AUDIO_REBIND_COOLDOWN_MS;

    if (!shouldRecoverSilentTarget && !shouldRefreshTargetSet) {
        return;
    }

    lastLinuxAudioRebindAttemptAtMs = nowMs;
    lastLinuxAudioTargetPollAtMs = nowMs;
    linuxAudioRebindInProgress = true;

    const currentTargets = linuxAudioTargetKey(activeLinuxAudioPayload);
    let resolvedPayload;
    try {
        resolvedPayload = resolveLinuxAudioPayload(activeLinuxAudioCaptureRequest);
    } catch (error) {
        const message = shouldRecoverSilentTarget
            ? `[LinuxProcessAudio] active targets silent; no active uncorked replacement stream available ` +
                `currentTargets=${currentTargets}: ${errorMessage(error)}`
            : `[LinuxProcessAudio] process stream refresh found no current targets: ${errorMessage(error)}`;
        if (lastLinuxAudioRebindDiagnostic !== message) {
            lastLinuxAudioRebindDiagnostic = message;
            debugLog(message);
        }
        linuxAudioRebindInProgress = false;
        return;
    }

    const resolvedTargets = linuxAudioTargetKey(resolvedPayload);
    if (resolvedTargets === currentTargets) {
        if (!shouldRecoverSilentTarget) {
            linuxAudioRebindInProgress = false;
            return;
        }

        if (nowMs - lastLinuxAudioSameTargetRestartAtMs >= LINUX_PROCESS_AUDIO_SAME_TARGET_RESTART_COOLDOWN_MS) {
            try {
                lastLinuxAudioSameTargetRestartAtMs = nowMs;
                updateLinuxProcessAudioTargets(
                    resolvedPayload,
                    `restarted selected-process audio after silent same-target re-resolve currentTargets=${currentTargets}`
                );
            } catch (error) {
                const message =
                    `Linux process audio same-target restart failed targets=${resolvedTargets}: ${errorMessage(error)}`;
                sendError('LINUX_AUDIO_REBIND_FAILED', message);
            } finally {
                linuxAudioRebindInProgress = false;
            }
            return;
        }

        const cooldownRemainingMs = Math.max(
            0,
            LINUX_PROCESS_AUDIO_SAME_TARGET_RESTART_COOLDOWN_MS - (nowMs - lastLinuxAudioSameTargetRestartAtMs)
        );
        const message =
            `[LinuxProcessAudio] active targets silent; re-resolve found same targets=${resolvedTargets} ` +
            `restartCooldownMs=${cooldownRemainingMs} ` +
            `sources=${JSON.stringify(pipeWireAudioSourcesForLog(resolvedPayload.pipeWireAudioSources))}`;
        if (lastLinuxAudioRebindDiagnostic !== message) {
            lastLinuxAudioRebindDiagnostic = message;
            debugLog(message);
        }
        linuxAudioRebindInProgress = false;
        return;
    }

    try {
        updateLinuxProcessAudioTargets(
            resolvedPayload,
            `rebound selected-process audio oldTargets=${currentTargets} newTargets=${resolvedTargets}`
        );
    } catch (error) {
        const message =
            `Linux process audio target rebind failed oldTargets=${currentTargets} ` +
            `newTargets=${resolvedTargets}: ${errorMessage(error)}`;
        sendError('LINUX_AUDIO_REBIND_FAILED', message);
    } finally {
        linuxAudioRebindInProgress = false;
    }
}
let lastIntegratedLifecycleKeyframeRequestAtMs = 0;
let lastNativeSenderError = null;

const SENDER_PRESSURE_THRESHOLDS = {
    // The direct-push sender deliberately buffers up to ~8 frames (~100ms at
    // 120fps) to smooth delivery pacing; queue-age pressure starts beyond
    // that, aligned with the sender's 250ms primary resync threshold.
    queueAgeMs: 250,
    retransmitRatePercent: 2,
    retransmittedPackets: 100,
    roundTripTimeMs: 150,
    packetSendDelayMs: 40,
    remoteJitterMs: 20,
    remoteFractionLost: 0.02,
    nackCount: 10,
    pliCount: 3
};

const CAPTURE_TEARDOWN_DRAIN_WINDOW_MS = 1000;


// Resolve capture addon path from known packaging/dev locations.
const configuredCaptureAddonPath = typeof process.env.SPEAKEASY_CAPTURE_ADDON_PATH === 'string'
    && process.env.SPEAKEASY_CAPTURE_ADDON_PATH.trim() !== ''
    ? process.env.SPEAKEASY_CAPTURE_ADDON_PATH
    : null;
const packagedCaptureAddonPathCandidates = process.platform === 'linux'
    ? [
        configuredCaptureAddonPath,
        path.join(resolvedResourcesPath, 'linux_capture_addon.node'),
        path.join(resolvedResourcesPath, 'native', 'linux_media', 'build', 'Release', 'linux_capture_addon.node')
    ]
    : [
        configuredCaptureAddonPath,
        path.join(resolvedResourcesPath, 'capture_addon.node'),
        path.join(resolvedResourcesPath, 'buildVersions', 'build_Latest', 'capture_addon.node'),
        path.join(resolvedResourcesPath, 'app.asar.unpacked', 'buildVersions', 'build_Latest', 'capture_addon.node')
    ];
const devCaptureAddonPathCandidates = process.platform === 'linux'
    ? [
        configuredCaptureAddonPath,
        path.join(resolvedAppRoot, 'native', 'linux_media', 'build', 'Release', 'linux_capture_addon.node')
    ]
    : [
        configuredCaptureAddonPath,
        path.join(resolvedAppRoot, 'captureExtensionBuild', 'build', 'Release', 'capture_addon.node'),
        path.join(resolvedAppRoot, 'buildVersions', 'build_Latest', 'capture_addon.node')
    ];
const captureAddonPathCandidates = (isPackaged
    ? packagedCaptureAddonPathCandidates
    : devCaptureAddonPathCandidates
).filter(Boolean);
const captureAddonPath = captureAddonPathCandidates.find((candidate) => fs.existsSync(candidate)) || captureAddonPathCandidates[0];

function resetPipelineTelemetry() {
    lastSenderPressureSignature = '';
    lastSenderPressureDiagnostic = null;
    senderPressureDiagnosticHistory = [];
    resetSenderPipelineTelemetry();
    lastCapturePipelineSnapshot = null;
    lastCapturePipelineSummary = null;
}

function resetSenderPipelineTelemetry() {
    lastSenderPipelineSnapshot = null;
    lastSenderPipelineSummary = null;
}

function toFiniteNumber(value, fallback = 0) {
    const numericValue = Number(value);
    return Number.isFinite(numericValue) ? numericValue : fallback;
}

function isLinuxNativeCaptureStats(captureStats) {
    return captureStats &&
        typeof captureStats === 'object' &&
        captureStats.backend === 'linux';
}

function readLinuxBranchStats(captureStats) {
    if (!Array.isArray(captureStats?.branchStats)) {
        return [];
    }

    return captureStats.branchStats
        .filter((branch) => branch && typeof branch === 'object')
        .map((branch) => ({
            branchIndex: toFiniteNumber(branch.branchIndex),
            width: toFiniteNumber(branch.width),
            height: toFiniteNumber(branch.height),
            configuredFps: toFiniteNumber(branch.configuredFps),
            observedFps: Number(formatFixed(branch.observedFps, 2)),
            rawFrames: toFiniteNumber(branch.rawFrames),
            encodedFrames: toFiniteNumber(branch.encodedFrames),
            droppedFrames: toFiniteNumber(branch.droppedFrames),
            duplicateFrames: toFiniteNumber(branch.duplicateFrames),
            keyframes: toFiniteNumber(branch.keyframes),
            appliedBitrate: toFiniteNumber(branch.appliedBitrate),
            appliedMaxBitrate: toFiniteNumber(branch.appliedMaxBitrate),
            bridgeQueuedPackets: toFiniteNumber(branch.bridgeQueuedPackets),
            bridgeDroppedPackets: toFiniteNumber(branch.bridgeDroppedPackets),
            bridgeSuppressedDeltaPackets: toFiniteNumber(branch.bridgeSuppressedDeltaPackets),
            bridgeKeyframeRecoveryRequests: toFiniteNumber(branch.bridgeKeyframeRecoveryRequests),
            hardwareKeyframeRequestsAccepted: toFiniteNumber(branch.hardwareKeyframeRequestsAccepted),
            hardwareKeyframeRequestsFailed: toFiniteNumber(branch.hardwareKeyframeRequestsFailed),
            lastHardwareKeyframeRequestAtMs: toFiniteNumber(branch.lastHardwareKeyframeRequestAtMs),
            lastHardwareKeyframeAtMs: toFiniteNumber(branch.lastHardwareKeyframeAtMs),
            maxHardwareKeyframeRecoveryLatencyMs: toFiniteNumber(branch.maxHardwareKeyframeRecoveryLatencyMs)
        }));
}

function readLinuxAudioSourceStats(captureStats) {
    if (!Array.isArray(captureStats?.audioSourceStats)) {
        return [];
    }

    return captureStats.audioSourceStats
        .filter((source) => source && typeof source === 'object')
        .map((source) => ({
            sourceIndex: toFiniteNumber(source.sourceIndex),
            pipeWireTargetObject: toFiniteNumber(source.pipeWireTargetObject),
            pipeWireNodeId: toFiniteNumber(source.pipeWireNodeId),
            pipeWireObjectSerial: toFiniteNumber(source.pipeWireObjectSerial),
            processId: toFiniteNumber(source.processId),
            applicationName: typeof source.applicationName === 'string' ? source.applicationName : '',
            processBinary: typeof source.processBinary === 'string' ? source.processBinary : '',
            nodeName: typeof source.nodeName === 'string' ? source.nodeName : '',
            mediaName: typeof source.mediaName === 'string' ? source.mediaName : '',
            packetsCaptured: toFiniteNumber(source.packetsCaptured),
            nonZeroSamplesCaptured: toFiniteNumber(source.nonZeroSamplesCaptured),
            silentPackets: toFiniteNumber(source.silentPackets),
            consecutiveSilentPackets: toFiniteNumber(source.consecutiveSilentPackets),
            lastPacketAtMs: toFiniteNumber(source.lastPacketAtMs),
            lastNonZeroAtMs: toFiniteNumber(source.lastNonZeroAtMs),
            lastPeakAbsoluteSample: toFiniteNumber(source.lastPeakAbsoluteSample)
        }));
}

function readCaptureAudioLastPacketAtMs(captureStats) {
    const sourceLastPacketAtMs = readLinuxAudioSourceStats(captureStats)
        .reduce((latest, source) => Math.max(latest, source.lastPacketAtMs), 0);
    return Math.max(toFiniteNumber(captureStats?.audioLastPacketAtMs), sourceLastPacketAtMs);
}

function readCaptureAudioLastNonZeroAtMs(captureStats) {
    const sourceLastNonZeroAtMs = readLinuxAudioSourceStats(captureStats)
        .filter((source) => source.nonZeroSamplesCaptured > 0)
        .reduce((latest, source) => Math.max(latest, source.lastNonZeroAtMs), 0);
    return Math.max(toFiniteNumber(captureStats?.audioLastNonZeroAtMs), sourceLastNonZeroAtMs);
}

function readCaptureAudioConsecutiveSilentPackets(captureStats) {
    const sourceConsecutiveSilentPackets = readLinuxAudioSourceStats(captureStats)
        .reduce((largest, source) => Math.max(largest, source.consecutiveSilentPackets), 0);
    return Math.max(toFiniteNumber(captureStats?.audioConsecutiveSilentPackets), sourceConsecutiveSilentPackets);
}

function readCaptureFramesReceived(captureStats) {
    if (isLinuxNativeCaptureStats(captureStats)) {
        return toFiniteNumber(captureStats.framesCaptured);
    }
    return toFiniteNumber(captureStats?.framesReceived);
}

function readCaptureFramesProcessed(captureStats) {
    if (isLinuxNativeCaptureStats(captureStats)) {
        return toFiniteNumber(captureStats.framesEncoded);
    }
    return toFiniteNumber(captureStats?.framesProcessed);
}

function readCaptureFramesDropped(captureStats) {
    if (isLinuxNativeCaptureStats(captureStats)) {
        return toFiniteNumber(captureStats.framesDropped);
    }
    return toFiniteNumber(captureStats?.framesDropped);
}

function readCaptureVideoOutputSamples(captureStats) {
    if (isLinuxNativeCaptureStats(captureStats)) {
        return toFiniteNumber(captureStats.framesEncoded);
    }
    return toFiniteNumber(captureStats?.videoOutputSamples);
}

function buildCapturePipelineSnapshot(captureStats) {
    if (!captureStats || typeof captureStats !== 'object') {
        return null;
    }

    return {
        timestampMs: Date.now(),
        backend: typeof captureStats.backend === 'string' ? captureStats.backend : '',
        providerTier: typeof captureStats.providerTier === 'string' ? captureStats.providerTier : '',
        selectedProvider: typeof captureStats.selectedProvider === 'string' ? captureStats.selectedProvider : '',
        framesReceived: readCaptureFramesReceived(captureStats),
        framesProcessed: readCaptureFramesProcessed(captureStats),
        framesDropped: readCaptureFramesDropped(captureStats),
        framesCaptured: toFiniteNumber(captureStats.framesCaptured),
        framesEncoded: toFiniteNumber(captureStats.framesEncoded),
        keyframesEncoded: toFiniteNumber(captureStats.keyframesEncoded),
        deltaFramesEncoded: toFiniteNumber(captureStats.deltaFramesEncoded),
        packetsQueued: toFiniteNumber(captureStats.packetsQueued),
        packetsDropped: toFiniteNumber(captureStats.packetsDropped),
        videoOutputSamples: readCaptureVideoOutputSamples(captureStats),
        videoOutputBytes: toFiniteNumber(captureStats.videoOutputBytes),
        videoInputCalls: toFiniteNumber(captureStats.videoInputCalls),
        videoInputBackpressure: toFiniteNumber(captureStats.videoInputBackpressure),
        videoPendingNeedInput: toFiniteNumber(captureStats.videoPendingNeedInput),
        videoPendingNeedInputMax: toFiniteNumber(captureStats.videoPendingNeedInputMax),
        encoderStalls: toFiniteNumber(captureStats.encoderStalls),
        avgFrameCaptureMs: toFiniteNumber(captureStats.avgFrameCaptureMs),
        avgGpuConvertMs: toFiniteNumber(captureStats.avgGpuConvertMs),
        avgGpuSyncMs: toFiniteNumber(captureStats.avgGpuSyncMs),
        avgVideoEncodeMs: toFiniteNumber(captureStats.avgVideoEncodeMs),
        avgVideoSubmitMs: toFiniteNumber(captureStats.avgVideoSubmitMs),
        avgVideoDrainMs: toFiniteNumber(captureStats.avgVideoDrainMs),
        gstBusErrors: toFiniteNumber(captureStats.gstBusErrors),
        openH264Errors: toFiniteNumber(captureStats.openH264Errors),
        audioPacketsCaptured: toFiniteNumber(captureStats.audioPacketsCaptured),
        audioNonZeroSamplesCaptured: toFiniteNumber(captureStats.audioNonZeroSamplesCaptured),
        audioConsecutiveSilentPackets: readCaptureAudioConsecutiveSilentPackets(captureStats),
        audioLastNonZeroAtMs: readCaptureAudioLastNonZeroAtMs(captureStats),
        audioPeakAbsoluteSample: toFiniteNumber(captureStats.audioPeakAbsoluteSample),
        sessionClockOriginUs: toFiniteNumber(captureStats.sessionClockOriginUs),
        firstVideoTimestampUs: toFiniteNumber(captureStats.firstVideoTimestampUs),
        lastVideoTimestampUs: toFiniteNumber(captureStats.lastVideoTimestampUs),
        firstAudioTimestampUs: toFiniteNumber(captureStats.firstAudioTimestampUs),
        lastAudioTimestampUs: toFiniteNumber(captureStats.lastAudioTimestampUs),
        firstAudioVideoOffsetUs: toFiniteNumber(captureStats.firstAudioVideoOffsetUs),
        audioVideoDriftUs: toFiniteNumber(captureStats.audioVideoDriftUs),
        videoBridgeQueuedPackets: toFiniteNumber(captureStats.videoBridgeQueuedPackets),
        videoBridgeDroppedPackets: toFiniteNumber(captureStats.videoBridgeDroppedPackets),
        videoBridgeSuppressedDeltaPackets: toFiniteNumber(captureStats.videoBridgeSuppressedDeltaPackets),
        audioBridgeQueuedPackets: toFiniteNumber(captureStats.audioBridgeQueuedPackets),
        audioBridgeDroppedPackets: toFiniteNumber(captureStats.audioBridgeDroppedPackets),
        branchStats: readLinuxBranchStats(captureStats),
        audioSourceStats: readLinuxAudioSourceStats(captureStats)
    };
}

function buildCapturePipelineIntervalSummary(captureStats) {
    const snapshot = buildCapturePipelineSnapshot(captureStats);
    if (!snapshot) {
        lastCapturePipelineSnapshot = null;
        lastCapturePipelineSummary = null;
        return null;
    }

    const previous = lastCapturePipelineSnapshot;
    lastCapturePipelineSnapshot = snapshot;

    const delta = (field) => {
        const currentValue = toFiniteNumber(snapshot[field]);
        const previousValue = previous ? toFiniteNumber(previous[field]) : currentValue;
        return Math.max(0, currentValue - previousValue);
    };

    const intervalMs = previous ? Math.max(1, snapshot.timestampMs - previous.timestampMs) : 0;
    const intervalSec = intervalMs > 0 ? intervalMs / 1000 : 0;
    lastCapturePipelineSummary = {
        intervalMs,
        framesReceived: delta('framesReceived'),
        framesProcessed: delta('framesProcessed'),
        framesDropped: delta('framesDropped'),
        packetsQueued: delta('packetsQueued'),
        packetsDropped: delta('packetsDropped'),
        videoOutputSamples: delta('videoOutputSamples'),
        videoOutputBytes: delta('videoOutputBytes'),
        videoInputCalls: delta('videoInputCalls'),
        videoInputBackpressure: delta('videoInputBackpressure'),
        encoderStalls: delta('encoderStalls'),
        videoPendingNeedInput: snapshot.videoPendingNeedInput,
        videoPendingNeedInputMax: snapshot.videoPendingNeedInputMax,
        framesReceivedPerSec: intervalSec > 0 ? delta('framesReceived') / intervalSec : 0,
        framesProcessedPerSec: intervalSec > 0 ? delta('framesProcessed') / intervalSec : 0,
        videoOutputSamplesPerSec: intervalSec > 0 ? delta('videoOutputSamples') / intervalSec : 0,
        packetsQueuedPerSec: intervalSec > 0 ? delta('packetsQueued') / intervalSec : 0,
        avgFrameCaptureMs: snapshot.avgFrameCaptureMs,
        avgGpuConvertMs: snapshot.avgGpuConvertMs,
        avgGpuSyncMs: snapshot.avgGpuSyncMs,
        avgVideoEncodeMs: snapshot.avgVideoEncodeMs,
        avgVideoSubmitMs: snapshot.avgVideoSubmitMs,
        avgVideoDrainMs: snapshot.avgVideoDrainMs
    };

    return lastCapturePipelineSummary;
}

function normalizeRtcStatsReports(rawStats) {
    if (!rawStats) {
        return [];
    }
    if (Array.isArray(rawStats)) {
        return rawStats.filter((report) => report && typeof report === 'object');
    }
    if (rawStats && Array.isArray(rawStats.reports)) {
        return rawStats.reports.filter((report) => report && typeof report === 'object');
    }
    if (typeof rawStats === 'object') {
        if (typeof rawStats.type === 'string') {
            return [rawStats];
        }
        return Object.values(rawStats).filter(
            (report) => report && typeof report === 'object' && typeof report.type === 'string'
        );
    }
    return [];
}

function readRtcStat(report, ...keys) {
    for (const key of keys) {
        if (report && report[key] !== undefined && report[key] !== null) {
            return report[key];
        }
    }
    return undefined;
}

function findRtcReport(reports, matcher) {
    return reports.find((report) => {
        try {
            return matcher(report);
        } catch {
            return false;
        }
    }) || null;
}

function readObjectValue(value) {
    if (!value || typeof value !== 'object') {
        return null;
    }

    return value;
}

function readSenderVideoStats(senderStats) {
    const stats = readObjectValue(senderStats);
    if (!stats) {
        return null;
    }

    return readObjectValue(stats.video);
}

function readSenderVideoQueue(senderStats) {
    const videoStats = readSenderVideoStats(senderStats);
    if (!videoStats) {
        return null;
    }

    return readObjectValue(videoStats.queue);
}

function readSenderVideoTiming(senderStats) {
    const videoStats = readSenderVideoStats(senderStats);
    if (!videoStats) {
        return null;
    }

    return readObjectValue(videoStats.timing);
}

function readSenderVideoEncoder(senderStats) {
    const videoStats = readSenderVideoStats(senderStats);
    if (!videoStats) {
        return null;
    }

    return readObjectValue(videoStats.encoder);
}

function readSenderVideoProducerStats(senderStats) {
    const videoStats = readSenderVideoStats(senderStats);
    if (!videoStats) {
        return null;
    }

    return videoStats.producerStats;
}

function readSenderVideoTransportStats(senderStats) {
    const videoStats = readSenderVideoStats(senderStats);
    if (!videoStats) {
        return null;
    }

    return videoStats.transportStats;
}

function buildSenderPipelineSnapshot(senderStats) {
    if (!senderStats || typeof senderStats !== 'object') {
        return null;
    }

    const senderQueue = readSenderVideoQueue(senderStats);
    const senderTiming = readSenderVideoTiming(senderStats);
    const senderEncoder = readSenderVideoEncoder(senderStats);
    const senderStallDiagnostics = readObjectValue(readSenderVideoStats(senderStats)?.senderStallDiagnostics);
    const frameEncryptorDiagnostics = readObjectValue(readSenderVideoStats(senderStats)?.frameEncryptorDiagnostics);
    const inputTimingDiagnostics = readObjectValue(readSenderVideoStats(senderStats)?.inputTimingDiagnostics);
    const lastSenderPressureSnapshot = readObjectValue(readSenderVideoStats(senderStats)?.lastSenderPressureSnapshot);
    const producerReports = normalizeRtcStatsReports(readSenderVideoProducerStats(senderStats));
    const transportReports = normalizeRtcStatsReports(readSenderVideoTransportStats(senderStats));
    const outboundVideoReports = producerReports.filter((report) => (
        report.type === 'outbound-rtp' && (report.kind === 'video' || report.mediaType === 'video')
    ));
    const sumOutbound = (...fields) => outboundVideoReports.reduce(
        (sum, report) => sum + toFiniteNumber(readRtcStat(report, ...fields)),
        0
    );
    const uniqueOutbound = (...fields) => {
        const values = [...new Set(outboundVideoReports.map((report) => readRtcStat(report, ...fields)))];
        return values.length === 1 ? values[0] : null;
    };
    const remoteInboundVideoReport = findRtcReport(
        producerReports,
        (report) => report.type === 'remote-inbound-rtp' && (report.kind === 'video' || report.mediaType === 'video')
    );
    const selectedTransportReport = findRtcReport(
        transportReports,
        (report) => report.type === 'candidate-pair' && report.state === 'succeeded' &&
            (report.nominated === true || report.selected === true)
    ) || findRtcReport(transportReports, (report) => report.type === 'transport');

    return {
        timestampMs: toFiniteNumber(senderStats?.timestamp, Date.now()),
        senderStallDiagnostics: senderStallDiagnostics ? senderStallDiagnostics : null,
        frameEncryptorDiagnostics: frameEncryptorDiagnostics ? frameEncryptorDiagnostics : null,
        inputTimingDiagnostics: inputTimingDiagnostics ? inputTimingDiagnostics : null,
        lastSenderPressureSnapshot: lastSenderPressureSnapshot ? lastSenderPressureSnapshot : null,
        ridDeliverySnapshot: readSenderVideoStats(senderStats)?.ridDeliverySnapshot
            ? readSenderVideoStats(senderStats).ridDeliverySnapshot
            : null,
        rtcStatsAuthority: readSenderVideoStats(senderStats)?.rtcStatsAuthority
            ? readSenderVideoStats(senderStats).rtcStatsAuthority
            : null,
        terminalOutboundAuthority: readSenderVideoStats(senderStats)?.terminalOutboundAuthority
            ? readSenderVideoStats(senderStats).terminalOutboundAuthority
            : null,
        outboundRidReports: outboundVideoReports.map((report) => ({
            rid: report.rid ?? null,
            ssrc: toFiniteNumber(report.ssrc),
            packetsSent: toFiniteNumber(report.packetsSent),
            bytesSent: toFiniteNumber(report.bytesSent),
            framesSent: toFiniteNumber(report.framesSent)
        })),
        utilityRuntime: lastUtilityRuntimeSample ? lastUtilityRuntimeSample : null,
        queueSize: toFiniteNumber(senderQueue?.size),
        queueBytes: toFiniteNumber(senderQueue?.currentBytes),
        queuePeakBytes: toFiniteNumber(senderQueue?.peakBytes),
        queueDroppedFrames: toFiniteNumber(senderQueue?.dropped),
        queueDroppedBytes: toFiniteNumber(senderQueue?.droppedBytes),
        queuePushedBytes: toFiniteNumber(senderQueue?.pushedBytes),
        queuePoppedBytes: toFiniteNumber(senderQueue?.poppedBytes),
        queueOldestAgeMs: toFiniteNumber(senderQueue?.oldestAgeMs, -1),
        queueOldestFrameBytes: toFiniteNumber(senderQueue?.oldestFrameBytes),
        maxQueueLatencyUs: toFiniteNumber(senderTiming?.maxQueueLatencyUs, toFiniteNumber(senderTiming?.maxQueueLatencyMs) * 1000),
        queueEmptyCount: toFiniteNumber(senderTiming?.queueEmptyCount),
        latestFrameRecoveryEntries: toFiniteNumber(senderTiming?.latestFrameRecoveryEntries),
        latestFrameRecoveryRemainingMs: toFiniteNumber(senderTiming?.latestFrameRecoveryRemainingMs),
        latestFrameRecoveryActive: senderTiming?.latestFrameRecoveryActive === true,
        triggerInFlight: senderTiming?.triggerInFlight === true,
        triggerPosts: toFiniteNumber(senderTiming?.triggerPosts),
        triggerDeliveries: toFiniteNumber(senderTiming?.triggerDeliveries),
        triggerTimeouts: toFiniteNumber(senderTiming?.triggerTimeouts),
        triggerTimeoutBeforeDeliver: toFiniteNumber(senderTiming?.triggerTimeoutBeforeDeliver),
        triggerTimeoutAfterDeliver: toFiniteNumber(senderTiming?.triggerTimeoutAfterDeliver),
        triggerPostToDeliverSamples: toFiniteNumber(senderTiming?.triggerPostToDeliverSamples),
        triggerPostToDeliverTotalUs: toFiniteNumber(senderTiming?.triggerPostToDeliverTotalUs),
        triggerPostToDeliverMaxUs: toFiniteNumber(senderTiming?.triggerPostToDeliverMaxUs, toFiniteNumber(senderTiming?.triggerPostToDeliverMaxMs) * 1000),
        triggerDeliverToDequeueSamples: toFiniteNumber(senderTiming?.triggerDeliverToDequeueSamples),
        triggerDeliverToDequeueTotalUs: toFiniteNumber(senderTiming?.triggerDeliverToDequeueTotalUs),
        triggerDeliverToDequeueMaxUs: toFiniteNumber(senderTiming?.triggerDeliverToDequeueMaxUs, toFiniteNumber(senderTiming?.triggerDeliverToDequeueMaxMs) * 1000),
        targetBitrateBps: toFiniteNumber(senderTiming?.targetBitrateBps),
        targetFramerateFps: toFiniteNumber(senderTiming?.targetFramerateFps),
        deliverToEncodeMaxMs: toFiniteNumber(senderEncoder?.deliverToEncodeMaxMs),
        deliverToEncodeSlowCount: toFiniteNumber(senderEncoder?.deliverToEncodeSlowCount),
        postEncodeCallbackMaxMs: toFiniteNumber(senderEncoder?.postEncodeCallbackMaxMs),
        postEncodeCallbackSlowCount: toFiniteNumber(senderEncoder?.postEncodeCallbackSlowCount),
        lastDequeuedKeyframeBytes: toFiniteNumber(senderEncoder?.lastDequeuedKeyframeBytes),
        producerStatsCount: producerReports.length,
        outboundBytesSent: sumOutbound('bytesSent', 'byteCount'),
        outboundPacketsSent: sumOutbound('packetsSent', 'packetCount'),
        outboundHeaderBytesSent: sumOutbound('headerBytesSent'),
        outboundRetransmittedPacketsSent: sumOutbound('retransmittedPacketsSent'),
        outboundRetransmittedBytesSent: sumOutbound('retransmittedBytesSent'),
        outboundFramesEncoded: sumOutbound('framesEncoded'),
        outboundFramesSent: sumOutbound('framesSent'),
        outboundHugeFramesSent: sumOutbound('hugeFramesSent'),
        outboundTotalPacketSendDelay: sumOutbound('totalPacketSendDelay'),
        outboundTargetBitrateBps: sumOutbound('targetBitrate'),
        outboundFramesPerSecond: sumOutbound('framesPerSecond'),
        outboundFirCount: sumOutbound('firCount'),
        outboundPliCount: sumOutbound('pliCount'),
        outboundNackCount: sumOutbound('nackCount'),
        outboundQualityLimitationResolutionChanges: sumOutbound('qualityLimitationResolutionChanges'),
        outboundQualityLimitationReason: typeof uniqueOutbound('qualityLimitationReason') === 'string'
            ? uniqueOutbound('qualityLimitationReason')
            : 'none',
        outboundEncoderImplementation: typeof uniqueOutbound('encoderImplementation') === 'string'
            ? uniqueOutbound('encoderImplementation')
            : null,
        outboundPowerEfficientEncoder: outboundVideoReports.length > 0 &&
            outboundVideoReports.every((report) => readRtcStat(report, 'powerEfficientEncoder') === true),
        outboundActive: outboundVideoReports.length > 0 &&
            outboundVideoReports.every((report) => readRtcStat(report, 'active') === true),
        remoteInboundRoundTripTimeSec: toFiniteNumber(readRtcStat(remoteInboundVideoReport, 'roundTripTime')),
        remoteInboundPacketsLost: toFiniteNumber(readRtcStat(remoteInboundVideoReport, 'packetsLost')),
        remoteInboundJitterSec: toFiniteNumber(readRtcStat(remoteInboundVideoReport, 'jitter')),
        remoteInboundFractionLost: toFiniteNumber(readRtcStat(remoteInboundVideoReport, 'fractionLost')),
        transportSelectedCurrentRoundTripTimeSec: toFiniteNumber(readRtcStat(selectedTransportReport, 'currentRoundTripTime')),
        transportAvailableOutgoingBitrateBps: toFiniteNumber(readRtcStat(selectedTransportReport, 'availableOutgoingBitrate')),
        transportBytesSent: toFiniteNumber(readRtcStat(selectedTransportReport, 'bytesSent'))
    };
}

function buildSenderPipelineIntervalSummary(senderStats) {
    const snapshot = buildSenderPipelineSnapshot(senderStats);
    if (!snapshot) {
        lastSenderPipelineSnapshot = null;
        lastSenderPipelineSummary = null;
        return null;
    }

    const previous = lastSenderPipelineSnapshot;
    lastSenderPipelineSnapshot = snapshot;

    const delta = (field) => {
        const currentValue = toFiniteNumber(snapshot[field]);
        const previousValue = previous ? toFiniteNumber(previous[field]) : currentValue;
        return Math.max(0, currentValue - previousValue);
    };

    const triggerPostToDeliverSamples = delta('triggerPostToDeliverSamples');
    const triggerPostToDeliverTotalUs = delta('triggerPostToDeliverTotalUs');
    const triggerDeliverToDequeueSamples = delta('triggerDeliverToDequeueSamples');
    const triggerDeliverToDequeueTotalUs = delta('triggerDeliverToDequeueTotalUs');
    const deltaBytesSent = delta('outboundBytesSent');
    const deltaPacketsSent = delta('outboundPacketsSent');
    const deltaRetransmittedPacketsSent = delta('outboundRetransmittedPacketsSent');
    const deltaFramesEncoded = delta('outboundFramesEncoded');
    const deltaFramesSent = delta('outboundFramesSent');
    const deltaHugeFramesSent = delta('outboundHugeFramesSent');
    const deltaFirCount = delta('outboundFirCount');
    const deltaPliCount = delta('outboundPliCount');
    const deltaNackCount = delta('outboundNackCount');
    const deltaTotalPacketSendDelay = Math.max(
        0,
        toFiniteNumber(snapshot.outboundTotalPacketSendDelay) - (previous ? toFiniteNumber(previous.outboundTotalPacketSendDelay) : toFiniteNumber(snapshot.outboundTotalPacketSendDelay))
    );
    const intervalSeconds = previous ? Math.max(0.001, (snapshot.timestampMs - previous.timestampMs) / 1000) : 0;

    lastSenderPipelineSummary = {
        intervalMs: previous ? Math.max(1, snapshot.timestampMs - previous.timestampMs) : 0,
        triggerPosts: delta('triggerPosts'),
        triggerDeliveries: delta('triggerDeliveries'),
        triggerTimeouts: delta('triggerTimeouts'),
        triggerTimeoutBeforeDeliver: delta('triggerTimeoutBeforeDeliver'),
        triggerTimeoutAfterDeliver: delta('triggerTimeoutAfterDeliver'),
        queueEmpty: delta('queueEmptyCount'),
        recoveryEntries: delta('latestFrameRecoveryEntries'),
        pushedBytes: delta('queuePushedBytes'),
        poppedBytes: delta('queuePoppedBytes'),
        droppedFrames: delta('queueDroppedFrames'),
        droppedBytes: delta('queueDroppedBytes'),
        triggerPostToDeliverSamples,
        triggerPostToDeliverAvgMs: triggerPostToDeliverSamples > 0
            ? triggerPostToDeliverTotalUs / triggerPostToDeliverSamples / 1000
            : null,
        triggerPostToDeliverSessionMaxMs: snapshot.triggerPostToDeliverMaxUs / 1000,
        triggerDeliverToDequeueSamples,
        triggerDeliverToDequeueAvgMs: triggerDeliverToDequeueSamples > 0
            ? triggerDeliverToDequeueTotalUs / triggerDeliverToDequeueSamples / 1000
            : null,
        triggerDeliverToDequeueSessionMaxMs: snapshot.triggerDeliverToDequeueMaxUs / 1000,
        maxQueueLatencySessionMs: snapshot.maxQueueLatencyUs / 1000,
        deliverToEncodeMaxMs: snapshot.deliverToEncodeMaxMs,
        deliverToEncodeSlowCount: snapshot.deliverToEncodeSlowCount,
        postEncodeCallbackMaxMs: snapshot.postEncodeCallbackMaxMs,
        postEncodeCallbackSlowCount: snapshot.postEncodeCallbackSlowCount,
        lastDequeuedKeyframeBytes: snapshot.lastDequeuedKeyframeBytes,
        queueSize: snapshot.queueSize,
        queueBytes: snapshot.queueBytes,
        queuePeakBytes: snapshot.queuePeakBytes,
        queueOldestAgeMs: snapshot.queueOldestAgeMs,
        queueOldestFrameBytes: snapshot.queueOldestFrameBytes,
        recoveryActive: snapshot.latestFrameRecoveryActive,
        recoveryRemainingMs: snapshot.latestFrameRecoveryRemainingMs,
        triggerInFlight: snapshot.triggerInFlight,
        targetBitrateBps: snapshot.targetBitrateBps,
        targetFramerateFps: snapshot.targetFramerateFps,
        outboundStatsAvailable: snapshot.producerStatsCount > 0 && snapshot.outboundPacketsSent > 0,
        outboundStatsCount: snapshot.producerStatsCount,
        sendBitrateBps: intervalSeconds > 0 ? (deltaBytesSent * 8) / intervalSeconds : 0,
        sendPacketsPerSec: intervalSeconds > 0 ? deltaPacketsSent / intervalSeconds : 0,
        retransmittedPacketsSent: deltaRetransmittedPacketsSent,
        retransmittedRatePercent: deltaPacketsSent > 0 ? (deltaRetransmittedPacketsSent / deltaPacketsSent) * 100 : 0,
        framesEncodedPerSec: intervalSeconds > 0 ? deltaFramesEncoded / intervalSeconds : 0,
        framesSentPerSec: intervalSeconds > 0 ? deltaFramesSent / intervalSeconds : 0,
        hugeFramesSent: deltaHugeFramesSent,
        avgPacketSendDelayMs: deltaPacketsSent > 0 ? (deltaTotalPacketSendDelay / deltaPacketsSent) * 1000 : null,
        qualityLimitationReason: snapshot.outboundQualityLimitationReason || 'none',
        qualityLimitationResolutionChanges: delta('outboundQualityLimitationResolutionChanges'),
        encoderImplementation: snapshot.outboundEncoderImplementation,
        powerEfficientEncoder: snapshot.outboundPowerEfficientEncoder,
        outboundActive: snapshot.outboundActive,
        outboundTargetBitrateBps: snapshot.outboundTargetBitrateBps,
        outboundFramesPerSecond: snapshot.outboundFramesPerSecond,
        deltaFirCount,
        deltaPliCount,
        deltaNackCount,
        remoteRoundTripTimeMs: (snapshot.remoteInboundRoundTripTimeSec || snapshot.transportSelectedCurrentRoundTripTimeSec) > 0
            ? (snapshot.remoteInboundRoundTripTimeSec || snapshot.transportSelectedCurrentRoundTripTimeSec) * 1000
            : null,
        remoteJitterMs: snapshot.remoteInboundJitterSec > 0 ? snapshot.remoteInboundJitterSec * 1000 : null,
        remotePacketsLost: snapshot.remoteInboundPacketsLost,
        remoteFractionLost: snapshot.remoteInboundFractionLost,
        availableOutgoingBitrateBps: snapshot.transportAvailableOutgoingBitrateBps,
        senderStallDiagnostics: snapshot.senderStallDiagnostics,
        frameEncryptorDiagnostics: snapshot.frameEncryptorDiagnostics,
        inputTimingDiagnostics: snapshot.inputTimingDiagnostics,
        lastSenderPressureSnapshot: snapshot.lastSenderPressureSnapshot,
        utilityRuntime: snapshot.utilityRuntime
    };

    return lastSenderPipelineSummary;
}

function getSenderPipelineTelemetrySnapshot(senderStats = null) {
    const currentSnapshot = senderStats ? buildSenderPipelineSnapshot(senderStats) : lastSenderPipelineSnapshot;
    return {
        lastInterval: lastSenderPipelineSummary,
        currentSnapshot
    };
}

function collectSenderPressureReasons(summary) {
    if (!summary) {
        return [];
    }

    const reasons = [];
    const remoteJitterReason = Number.isFinite(summary.remoteJitterMs) && summary.remoteJitterMs >= SENDER_PRESSURE_THRESHOLDS.remoteJitterMs
        ? { code: 'remote_jitter', detail: `${formatFixed(summary.remoteJitterMs, 1)}ms` }
        : null;

    if (summary.queueOldestAgeMs >= SENDER_PRESSURE_THRESHOLDS.queueAgeMs) {
        reasons.push({ code: 'queue_age', detail: `${Math.round(summary.queueOldestAgeMs)}ms` });
    }
    if (summary.recoveryActive) {
        reasons.push({ code: 'recovery', detail: `${Math.max(0, Math.round(summary.recoveryRemainingMs || 0))}ms` });
    }
    if (summary.triggerTimeoutAfterDeliver > 0 || summary.triggerTimeouts > 0) {
        reasons.push({
            code: 'trigger_timeout',
            detail: `${summary.triggerTimeouts}(${summary.triggerTimeoutBeforeDeliver}/${summary.triggerTimeoutAfterDeliver})`
        });
    }
    if (summary.droppedFrames > 0) {
        reasons.push({ code: 'queue_drop', detail: `${summary.droppedFrames}` });
    }
    if (
        summary.retransmittedRatePercent >= SENDER_PRESSURE_THRESHOLDS.retransmitRatePercent ||
        summary.retransmittedPacketsSent >= SENDER_PRESSURE_THRESHOLDS.retransmittedPackets
    ) {
        reasons.push({
            code: 'rtx',
            detail: `${Math.round(summary.retransmittedPacketsSent)}@${formatFixed(summary.retransmittedRatePercent, 1)}%`
        });
    }
    if (Number.isFinite(summary.remoteRoundTripTimeMs) && summary.remoteRoundTripTimeMs >= SENDER_PRESSURE_THRESHOLDS.roundTripTimeMs) {
        reasons.push({ code: 'rtt', detail: `${Math.round(summary.remoteRoundTripTimeMs)}ms` });
    }
    if (Number.isFinite(summary.avgPacketSendDelayMs) && summary.avgPacketSendDelayMs >= SENDER_PRESSURE_THRESHOLDS.packetSendDelayMs) {
        reasons.push({ code: 'send_delay', detail: `${formatFixed(summary.avgPacketSendDelayMs, 1)}ms` });
    }
    if (
        summary.deltaNackCount >= SENDER_PRESSURE_THRESHOLDS.nackCount ||
        summary.deltaPliCount >= SENDER_PRESSURE_THRESHOLDS.pliCount
    ) {
        reasons.push({
            code: 'feedback',
            detail: `pli=${summary.deltaPliCount}/nack=${summary.deltaNackCount}/fir=${summary.deltaFirCount}`
        });
    }
    if (summary.qualityLimitationReason && summary.qualityLimitationReason !== 'none') {
        reasons.push({ code: 'quality_limit', detail: summary.qualityLimitationReason });
    }
    if (Number.isFinite(summary.remoteFractionLost) && summary.remoteFractionLost >= SENDER_PRESSURE_THRESHOLDS.remoteFractionLost) {
        reasons.push({ code: 'remote_loss', detail: `${formatFixed(summary.remoteFractionLost * 100, 1)}%` });
    }
    if (remoteJitterReason && reasons.length > 0) {
        reasons.push(remoteJitterReason);
    }

    return reasons;
}

function isExpectedBandwidthLimitedPressure(reasons, summary, captureStats, capturePipelineSummary) {
    if (!summary || !captureStats || !capturePipelineSummary || reasons.length === 0) {
        return false;
    }

    const expectedReasonCodes = new Set(['send_delay', 'remote_jitter', 'quality_limit']);
    const expectedQualityLimitationReasons = new Set(['none', 'bandwidth']);
    const qualityLimitationReason = summary.qualityLimitationReason || 'none';
    const qualityReasons = reasons.filter((entry) => entry.code === 'quality_limit');
    if (
        reasons.some((entry) => !expectedReasonCodes.has(entry.code)) ||
        qualityReasons.some((entry) => entry.detail !== 'bandwidth')
    ) {
        return false;
    }

    const hasOnlyKeyframeFeedback = summary.deltaPliCount <= 1 &&
        summary.deltaNackCount === 0 &&
        summary.deltaFirCount === 0;

    return summary.queueOldestAgeMs < SENDER_PRESSURE_THRESHOLDS.queueAgeMs &&
        summary.recoveryActive !== true &&
        summary.triggerTimeouts === 0 &&
        summary.triggerTimeoutBeforeDeliver === 0 &&
        summary.triggerTimeoutAfterDeliver === 0 &&
        summary.droppedFrames === 0 &&
        summary.droppedBytes === 0 &&
        summary.retransmittedPacketsSent === 0 &&
        summary.retransmittedRatePercent === 0 &&
        hasOnlyKeyframeFeedback &&
        expectedQualityLimitationReasons.has(qualityLimitationReason) &&
        (!Number.isFinite(summary.remoteRoundTripTimeMs) || summary.remoteRoundTripTimeMs < SENDER_PRESSURE_THRESHOLDS.roundTripTimeMs) &&
        summary.remotePacketsLost === 0 &&
        (!Number.isFinite(summary.remoteFractionLost) || summary.remoteFractionLost === 0) &&
        Number(captureStats.videoInputBackpressure) === 0 &&
        Number(capturePipelineSummary.packetsDropped) === 0;
}

function maybeLogSenderPressureSnapshot(
    summary,
    captureStats = null,
    capturePipelineSummary = null
) {
    const reasons = collectSenderPressureReasons(summary);
    const signature = reasons.map((entry) => entry.code).sort().join('|');
    if (!signature) {
        lastSenderPressureSignature = '';
        return;
    }
    if (signature === lastSenderPressureSignature) {
        return;
    }
    lastSenderPressureSignature = signature;

    const telemetry = getSenderPipelineTelemetrySnapshot();
    const snapshot = telemetry.currentSnapshot || {};
    const recovery = getRecoverySnapshot();
    const expectedBandwidthLimitedPressure = isExpectedBandwidthLimitedPressure(
        reasons,
        summary,
        captureStats,
        capturePipelineSummary
    );
    const payload = {
        observedEpochMs: Date.now(),
        classification: expectedBandwidthLimitedPressure ? 'expected_bandwidth_limited_pressure' : 'sender_pressure',
        reasons,
        queue: {
            size: summary.queueSize,
            bytes: summary.queueBytes,
            peakBytes: summary.queuePeakBytes,
            oldestAgeMs: summary.queueOldestAgeMs,
            oldestFrameBytes: summary.queueOldestFrameBytes,
            droppedFrames: summary.droppedFrames,
            droppedBytes: summary.droppedBytes,
            queueEmpty: summary.queueEmpty
        },
        trigger: {
            inFlight: snapshot.triggerInFlight === true,
            posts: summary.triggerPosts,
            deliveries: summary.triggerDeliveries,
            timeouts: summary.triggerTimeouts,
            beforeDeliver: summary.triggerTimeoutBeforeDeliver,
            afterDeliver: summary.triggerTimeoutAfterDeliver,
            postToDeliverAvgMs: summary.triggerPostToDeliverAvgMs,
            postToDeliverMaxMs: summary.triggerPostToDeliverSessionMaxMs,
            deliverToDequeueAvgMs: summary.triggerDeliverToDequeueAvgMs,
            deliverToDequeueMaxMs: summary.triggerDeliverToDequeueSessionMaxMs
        },
        transport: {
            sendBitrateMbps: summary.sendBitrateBps > 0 ? Number((summary.sendBitrateBps / 1000000).toFixed(2)) : 0,
            sendPacketsPerSec: Number(formatFixed(summary.sendPacketsPerSec, 1)),
            retransmittedPacketsSent: summary.retransmittedPacketsSent,
            retransmittedRatePercent: Number(formatFixed(summary.retransmittedRatePercent, 1)),
            avgPacketSendDelayMs: Number.isFinite(summary.avgPacketSendDelayMs)
                ? Number(formatFixed(summary.avgPacketSendDelayMs, 2))
                : null,
            remoteRoundTripTimeMs: Number.isFinite(summary.remoteRoundTripTimeMs)
                ? Number(formatFixed(summary.remoteRoundTripTimeMs, 1))
                : null,
            remoteJitterMs: Number.isFinite(summary.remoteJitterMs)
                ? Number(formatFixed(summary.remoteJitterMs, 1))
                : null,
            remotePacketsLost: summary.remotePacketsLost,
            remoteFractionLostPercent: Number.isFinite(summary.remoteFractionLost)
                ? Number(formatFixed(summary.remoteFractionLost * 100, 2))
                : null,
            availableOutgoingBitrateMbps: summary.availableOutgoingBitrateBps > 0
                ? Number((summary.availableOutgoingBitrateBps / 1000000).toFixed(2))
                : null
        },
        feedback: {
            pli: summary.deltaPliCount,
            nack: summary.deltaNackCount,
            fir: summary.deltaFirCount
        },
        encoder: {
            targetBitrateMbps: summary.targetBitrateBps > 0 ? Number((summary.targetBitrateBps / 1000000).toFixed(2)) : 0,
            targetFramerateFps: Number(formatFixed(summary.targetFramerateFps, 1)),
            outboundTargetBitrateMbps: summary.outboundTargetBitrateBps > 0
                ? Number((summary.outboundTargetBitrateBps / 1000000).toFixed(2))
                : null,
            outboundFramesPerSecond: Number.isFinite(summary.outboundFramesPerSecond)
                ? Number(formatFixed(summary.outboundFramesPerSecond, 1))
                : null,
            encoderImplementation: summary.encoderImplementation,
            powerEfficientEncoder: summary.powerEfficientEncoder,
            qualityLimitationReason: summary.qualityLimitationReason,
            deliverToEncodeMaxMs: summary.deliverToEncodeMaxMs,
            deliverToEncodeSlowCount: summary.deliverToEncodeSlowCount,
            postEncodeCallbackMaxMs: summary.postEncodeCallbackMaxMs,
            postEncodeCallbackSlowCount: summary.postEncodeCallbackSlowCount,
            lastDequeuedKeyframeBytes: summary.lastDequeuedKeyframeBytes
        },
        recovery: {
            active: summary.recoveryActive,
            remainingMs: summary.recoveryRemainingMs,
            entries: summary.recoveryEntries,
            pendingRequest: recovery.pendingRequest,
            pendingAgeMs: recovery.pendingAgeMs,
            lastForwardToKeyframeMs: recovery.lastForwardToKeyframeMs,
            lastObservedSource: recovery.lastObservedSource
        },
        senderDiagnostics: {
            directPush: summary.senderStallDiagnostics,
            frameEncryptor: summary.frameEncryptorDiagnostics,
            inputTiming: summary.inputTimingDiagnostics,
            nativePressureSnapshot: summary.lastSenderPressureSnapshot,
            utilityRuntime: summary.utilityRuntime
        },
        capture: captureStats ? {
            avgVideoEncodeMs: Number.isFinite(Number(captureStats.avgVideoEncodeMs))
                ? Number(formatFixed(captureStats.avgVideoEncodeMs, 2))
                : null,
            avgVideoSubmitMs: Number.isFinite(Number(captureStats.avgVideoSubmitMs))
                ? Number(formatFixed(captureStats.avgVideoSubmitMs, 2))
                : null,
            avgVideoDrainMs: Number.isFinite(Number(captureStats.avgVideoDrainMs))
                ? Number(formatFixed(captureStats.avgVideoDrainMs, 2))
                : null,
            videoInputBackpressure: toFiniteNumber(captureStats.videoInputBackpressure),
            videoPendingNeedInput: toFiniteNumber(captureStats.videoPendingNeedInput),
            videoPendingNeedInputMax: toFiniteNumber(captureStats.videoPendingNeedInputMax),
            framesReceivedPerSec: capturePipelineSummary
                ? Number(formatFixed(capturePipelineSummary.framesReceivedPerSec, 1))
                : null,
            videoOutputSamplesPerSec: capturePipelineSummary
                ? Number(formatFixed(capturePipelineSummary.videoOutputSamplesPerSec, 1))
                : null,
            packetsQueuedPerSec: capturePipelineSummary
                ? Number(formatFixed(capturePipelineSummary.packetsQueuedPerSec, 1))
                : null,
            packetsDropped: capturePipelineSummary ? capturePipelineSummary.packetsDropped : null
        } : null
    };

    lastSenderPressureDiagnostic = payload;
    const historySummary = Object.fromEntries(Object.entries(payload).filter(([key]) => key !== 'senderDiagnostics'));
    senderPressureDiagnosticHistory.push(historySummary);
    if (senderPressureDiagnosticHistory.length > 8) {
        senderPressureDiagnosticHistory = senderPressureDiagnosticHistory.slice(-8);
    }
    log(expectedBandwidthLimitedPressure ? 'debug' : 'warn', `[PressureDiag] ${JSON.stringify(payload)}`);
}

function formatFixed(value, digits = 1) {
    if (!Number.isFinite(Number(value))) {
        return 'n/a';
    }
    return Number(value).toFixed(digits).replace(/\.0+$/, '').replace(/(\.\d*[1-9])0+$/, '$1');
}

function formatBytesCompact(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value <= 0) {
        return '0B';
    }
    if (value >= 1024 * 1024) {
        return `${formatFixed(value / (1024 * 1024), 2)}MB`;
    }
    if (value >= 1024) {
        return `${formatFixed(value / 1024, 1)}KB`;
    }
    return `${Math.round(value)}B`;
}

function formatLinuxCaptureBranchStats(captureStats) {
    const branches = readLinuxBranchStats(captureStats);
    if (branches.length === 0) {
        return 'n/a';
    }

    return branches
        .map((branch) => {
            const fps = Number.isFinite(Number(branch.observedFps))
                ? formatFixed(branch.observedFps, 1)
                : 'n/a';
            return `${branch.branchIndex}:${branch.width}x${branch.height}@${fps}/${branch.configuredFps}` +
                ` d${branch.droppedFrames} dup${branch.duplicateFrames} e${branch.encodedFrames}`;
        })
        .join('|');
}

function buildSinkPipelineLogLine(
    senderStats,
    captureStats,
    senderPipelineSummary = null,
    capturePipelineSummary = null
) {
    const senderQueue = readSenderVideoQueue(senderStats);
    const senderTiming = readSenderVideoTiming(senderStats);
    const recovery = getRecoverySnapshot();
    const pendingRecovery = recovery.pendingRequest
        ? `pending:${recovery.pendingAgeMs}ms`
        : (Number.isFinite(Number(recovery.lastForwardToKeyframeMs))
            ? `${Math.round(Number(recovery.lastForwardToKeyframeMs))}ms`
            : 'n/a');
    const directDiagnostics = senderPipelineSummary?.senderStallDiagnostics;
    const encryptorDiagnostics = senderPipelineSummary?.frameEncryptorDiagnostics;
    const inputDiagnostics = senderPipelineSummary?.inputTimingDiagnostics;
    const recentIterations = Array.isArray(directDiagnostics?.recentIterations)
        ? directDiagnostics.recentIterations
        : [];
    const pacingOversleepUs = recentIterations.reduce(
        (maximum, iteration) => Math.max(maximum, toFiniteNumber(iteration?.pacingOversleepUs)),
        0
    );

    return [
        '[SinkPipeline]',
        `senderQ=${senderQueue?.size ?? 0}@${senderQueue?.oldestAgeMs ?? -1}ms`,
        `senderQBytes=${formatBytesCompact(senderQueue?.currentBytes ?? 0)}`,
        `senderQPeak=${formatBytesCompact(senderQueue?.peakBytes ?? 0)}`,
        `senderQDrop=${formatBytesCompact(senderQueue?.droppedBytes ?? 0)}`,
        `qMax=${senderTiming?.maxQueueLatencyMs ?? 0}ms`,
        `enc=${formatFixed(captureStats?.avgVideoEncodeMs, 2)}ms`,
        `submit=${formatFixed(captureStats?.avgVideoSubmitMs, 2)}ms`,
        `drain=${formatFixed(captureStats?.avgVideoDrainMs, 2)}ms`,
        `sink=${captureStats ? `${toFiniteNumber(captureStats.sinkVideoFrames)}/${toFiniteNumber(captureStats.sinkVideoAccepted)}` : 'n/a'}`,
        `linuxCap=${isLinuxNativeCaptureStats(captureStats) ? `${toFiniteNumber(captureStats.framesCaptured)}/${toFiniteNumber(captureStats.framesEncoded)}` : 'n/a'}`,
        `linuxBranches=${formatLinuxCaptureBranchStats(captureStats)}`,
        `aud=${captureStats ? `${toFiniteNumber(captureStats.audioPacketsCaptured)}/${toFiniteNumber(captureStats.audioConsecutiveSilentPackets)}/${toFiniteNumber(captureStats.audioPeakAbsoluteSample)}` : 'n/a'}`,
        `bp=${captureStats?.videoInputBackpressure ?? 0}`,
        `need=${captureStats?.videoPendingNeedInput ?? 0}/${captureStats?.videoPendingNeedInputMax ?? 0}`,
        `cap=${capturePipelineSummary ? `${formatFixed(capturePipelineSummary.framesReceivedPerSec, 0)}/${formatFixed(capturePipelineSummary.videoOutputSamplesPerSec, 0)}` : 'n/a'}`,
        `tsfn=${capturePipelineSummary ? `${capturePipelineSummary.packetsQueued}/${capturePipelineSummary.packetsDropped}` : 'n/a'}`,
        `trig=${senderPipelineSummary ? `${senderPipelineSummary.triggerPosts}/${senderPipelineSummary.triggerDeliveries}` : 'n/a'}`,
        `to=${senderPipelineSummary ? `${senderPipelineSummary.triggerTimeouts}(${senderPipelineSummary.triggerTimeoutBeforeDeliver}/${senderPipelineSummary.triggerTimeoutAfterDeliver})` : 'n/a'}`,
        `pd=${senderPipelineSummary ? formatFixed(senderPipelineSummary.triggerPostToDeliverAvgMs, 1) : 'n/a'}ms`,
        `dq=${senderPipelineSummary ? formatFixed(senderPipelineSummary.triggerDeliverToDequeueAvgMs, 1) : 'n/a'}ms`,
        `qIO=${senderPipelineSummary ? `${formatBytesCompact(senderPipelineSummary.pushedBytes)}/${formatBytesCompact(senderPipelineSummary.poppedBytes)}` : 'n/a'}`,
        `qEmpty=${senderPipelineSummary ? senderPipelineSummary.queueEmpty : 'n/a'}`,
        `rf=${senderPipelineSummary ? `${senderPipelineSummary.recoveryEntries}${senderPipelineSummary.recoveryActive ? `@${Math.max(0, Math.round(senderPipelineSummary.recoveryRemainingMs))}ms` : ''}` : 'n/a'}`,
        `directCb=${formatFixed(toFiniteNumber(directDiagnostics?.stages?.['on-encoded-image']?.maxWallUs) / 1000, 2)}ms`,
        `directOffCpu=${formatFixed(toFiniteNumber(directDiagnostics?.stages?.iteration?.maxOffCpuUs) / 1000, 2)}ms`,
        `paceOver=${formatFixed(pacingOversleepUs / 1000, 2)}ms`,
        `encrypt=${formatFixed(toFiniteNumber(encryptorDiagnostics?.totalEncrypt?.maxWallUs) / 1000, 2)}ms`,
        `inputGap=${formatFixed(toFiniteNumber(inputDiagnostics?.lifetimeMaxWallGapUs) / 1000, 2)}ms`,
        `nativeCpu=${formatFixed(directDiagnostics?.runtimeLoad?.processCpuPercent, 1)}%`,
        `hostCpu=${formatFixed(directDiagnostics?.runtimeLoad?.hostBusyPercent, 1)}%`,
        `wrtc=${senderPipelineSummary ? `${formatFixed(senderPipelineSummary.targetFramerateFps, 1)}fps/${formatFixed(senderPipelineSummary.targetBitrateBps / 1000000, 1)}Mbps` : 'n/a'}`,
        `rtp=${senderPipelineSummary && senderPipelineSummary.outboundStatsAvailable ? `${formatFixed(senderPipelineSummary.sendBitrateBps / 1000000, 1)}Mbps/${formatFixed(senderPipelineSummary.sendPacketsPerSec, 0)}pps` : 'n/a'}`,
        `rtx=${senderPipelineSummary && senderPipelineSummary.outboundStatsAvailable ? `${senderPipelineSummary.retransmittedPacketsSent}(${formatFixed(senderPipelineSummary.retransmittedRatePercent, 1)}%)` : 'n/a'}`,
        `sd=${senderPipelineSummary ? formatFixed(senderPipelineSummary.avgPacketSendDelayMs, 2) : 'n/a'}ms`,
        `fb=${senderPipelineSummary && senderPipelineSummary.outboundStatsAvailable ? `${senderPipelineSummary.deltaPliCount}/${senderPipelineSummary.deltaNackCount}/${senderPipelineSummary.deltaFirCount}` : 'n/a'}`,
        `ql=${senderPipelineSummary ? senderPipelineSummary.qualityLimitationReason || 'none' : 'n/a'}`,
        `rtt=${senderPipelineSummary ? formatFixed(senderPipelineSummary.remoteRoundTripTimeMs, 1) : 'n/a'}ms`,
        `req->idr=${pendingRecovery}`
    ].join(' ');
}

function hasIntegratedCaptureKeyframeControl() {
    return Boolean(
        captureAddon &&
        isCapturing &&
        typeof captureAddon.forceKeyframe === 'function'
    );
}

function cancelDeferredKeyframeRequest() {
    keyframeRecoveryTimerToken += 1;
    if (deferredKeyframeRequest !== null) {
        clearTimeout(deferredKeyframeRequest.timer);
        deferredKeyframeRequest = null;
    }
}

function resetIntegratedKeyframeRecovery() {
    cancelDeferredKeyframeRequest();
    keyframeRecovery.reset();
}

function scheduleDeferredKeyframeRequest(decision) {
    if (!hasIntegratedCaptureKeyframeControl() || captureStartGeneration !== committedCaptureGeneration) {
        return handleIntegratedKeyframeRequest(decision);
    }
    if (deferredKeyframeRequest !== null
        && deferredKeyframeRequest.burstId === decision.burstId
        && deferredKeyframeRequest.nextEligibleAtMs === decision.nextEligibleAtMs
        && deferredKeyframeRequest.captureAddon === captureAddon
        && deferredKeyframeRequest.senderAddon === senderAddon
        && deferredKeyframeRequest.captureStartGeneration === captureStartGeneration
        && deferredKeyframeRequest.committedCaptureGeneration === committedCaptureGeneration) {
        return decision;
    }
    cancelDeferredKeyframeRequest();
    const entry = {
        token: keyframeRecoveryTimerToken, burstId: decision.burstId,
        nextEligibleAtMs: decision.nextEligibleAtMs, captureAddon, senderAddon,
        captureStartGeneration, committedCaptureGeneration, timer: null
    };
    deferredKeyframeRequest = entry;
    entry.timer = setTimeout(() => {
        if (deferredKeyframeRequest !== entry || entry.token !== keyframeRecoveryTimerToken) return;
        deferredKeyframeRequest = null;
        keyframeRecoveryTimerToken += 1;
        if (!hasIntegratedCaptureKeyframeControl() || captureAddon !== entry.captureAddon
            || senderAddon !== entry.senderAddon || captureStartGeneration !== entry.captureStartGeneration
            || committedCaptureGeneration !== entry.committedCaptureGeneration
            || captureStartGeneration !== committedCaptureGeneration) {
            return handleIntegratedKeyframeRequest({
                disposition: 'retired', burstId: entry.burstId,
                nextEligibleAtMs: null, snapshot: keyframeRecovery.getSnapshot()
            });
        }
        return handleIntegratedKeyframeRequest(keyframeRecovery.flushPendingRequest(entry.burstId));
    }, Math.max(0, entry.nextEligibleAtMs - Date.now()));
    return decision;
}

function handleIntegratedKeyframeRequest(decision) {
    if (!hasIntegratedCaptureKeyframeControl() || captureStartGeneration !== committedCaptureGeneration) {
        decision = { ...decision, disposition: 'retired', nextEligibleAtMs: null };
    }
    if (decision.disposition === 'deferred') {
        const scheduled = scheduleDeferredKeyframeRequest(decision);
        if (scheduled.disposition === 'retired') return scheduled;
        log('debug', `[KeyframeRecovery] Deferred integrated request ` +
            `(burstId=${decision.burstId}, nextEligibleAtMs=${decision.nextEligibleAtMs}, pendingAgeMs=${decision.snapshot.pendingAgeMs})`);
        return scheduled;
    }
    cancelDeferredKeyframeRequest();
    if (decision.disposition !== 'forward') {
        if (decision.disposition === 'stale') {
            sendError('KEYFRAME_REQUEST_EXPIRED', `Deferred integrated keyframe request expired (burstId=${decision.burstId})`);
            return;
        }
        log('debug', `[KeyframeRecovery] Integrated request ${decision.disposition} ` +
            `(burstId=${decision.burstId}, pendingAgeMs=${decision.snapshot.pendingAgeMs})`);
        return decision;
    }
    try {
        if (captureAddon.forceKeyframe() !== true) {
            throw new Error('Integrated capture keyframe request was not acknowledged');
        }
        const snapshot = keyframeRecovery.recordForwardedRequest(decision.burstId);
        log('debug', `[KeyframeRecovery] Forwarded integrated keyframe request ` +
            `(source=native-sender, burstId=${decision.burstId}, pendingAgeMs=${snapshot.pendingAgeMs}, ` +
            `forwarded=${snapshot.forwardedRequests}, suppressed=${snapshot.suppressedRequests})`);
        sendToMain('keyframeRequest', {
            source: 'native-sender', handledInSenderProcess: true, recovery: getRecoverySnapshot()
        });
    } catch (error) {
        sendError('KEYFRAME_REQUEST_FAILED', `Integrated capture keyframe forwarding failed: ${error.message}`);
    }
}

function getRecoverySnapshot() {
    return keyframeRecovery.getSnapshot({
        handledInSenderProcess: hasIntegratedCaptureKeyframeControl(),
        isCapturing
    });
}

function beginNativeSinkDetach() {
    try {
        const settlement = captureAddon.detachNativeSink();
        return Promise.resolve(settlement).then(
            (result) => result === false ? new Error('Native sink detach rejected') : null,
            (error) => error
        );
    } catch (error) {
        return Promise.resolve(error);
    }
}

function noteIntegratedKeyframeObserved(packet) {
    cancelDeferredKeyframeRequest();
    const width = Number.isFinite(Number(packet?.width)) && Number(packet.width) > 0
        ? Math.round(Number(packet.width))
        : captureWidth;
    const height = Number.isFinite(Number(packet?.height)) && Number(packet.height) > 0
        ? Math.round(Number(packet.height))
        : captureHeight;
    const observed = keyframeRecovery.observeKeyframe({
        source: 'integrated-capture',
        timestampUs: packet?.timestampUs,
        width,
        height
    });
    if (observed.recovered) {
        log(
            'info',
            `[KeyframeRecovery] Observed integrated keyframe ` +
            `${width}x${height} ts=${Number.isFinite(Number(packet?.timestampUs)) ? Number(packet.timestampUs) : 'n/a'} ` +
            `request->idr=${observed.requestToKeyframeMs !== null && Number.isFinite(Number(observed.requestToKeyframeMs)) ? Math.round(Number(observed.requestToKeyframeMs)) : 'n/a'}ms ` +
            `forward->idr=${observed.lastForwardToKeyframeMs !== null && Number.isFinite(Number(observed.lastForwardToKeyframeMs)) ? Math.round(Number(observed.lastForwardToKeyframeMs)) : 'n/a'}ms`
        );
    }
    sendToMain('keyframeObserved', {
        source: 'integrated-capture',
        timestampUs: Number.isFinite(Number(packet?.timestampUs)) ? Number(packet.timestampUs) : null,
        width,
        height,
        requestToKeyframeMs: observed.requestToKeyframeMs,
        lastForwardToKeyframeMs: observed.lastForwardToKeyframeMs,
        recovery: observed.snapshot
    });
}

const DEVICE_LOST_RAW_SETTLEMENT_MS = 4000;

function normalizeIntegratedCaptureLifecycle(payload, sendCaptureError) {
    const state = typeof payload?.state === 'string'
        ? payload.state.trim().toLowerCase()
        : '';
    if (state === 'ended') {
        const fields = ['state', 'reason', 'width', 'height', 'occurredAtMs', 'code', 'operationHr', 'removedReason', 'stage', 'captureIdentity'];
        if (!payload || Object.keys(payload).length !== fields.length || fields.some((field) => !Object.hasOwn(payload, field)) ||
            payload.state !== 'ended' || payload.reason !== 'device-lost' || payload.code !== 'NATIVE_CAPTURE_DEVICE_LOST' ||
            typeof payload.operationHr !== 'string' || !/^0x[0-9A-F]{8}$/u.test(payload.operationHr) ||
            typeof payload.removedReason !== 'string' || !/^0x[0-9A-F]{8}$/u.test(payload.removedReason) ||
            typeof payload.stage !== 'string' || payload.stage.trim().length === 0 ||
            !Number.isSafeInteger(payload.captureIdentity) || payload.captureIdentity !== captureEncoderStartReceipt?.captureIdentity ||
            !Number.isSafeInteger(payload.width) || payload.width < 0 || !Number.isSafeInteger(payload.height) || payload.height < 0 ||
            !Number.isSafeInteger(payload.occurredAtMs) || payload.occurredAtMs < 0) {
            sendCaptureError('INVALID_PAYLOAD', 'Invalid native device-lost lifecycle outcome');
            return null;
        }
        return { ...payload };
    }
    if (state !== 'resizing' && state !== 'ready' && state !== 'error' && state !== 'stopped' &&
        state !== 'stalled' && state !== 'recovered') {
        return null;
    }

    return {
        state,
        reason: typeof payload?.reason === 'string' ? payload.reason : '',
        width: Number.isFinite(Number(payload?.width)) ? Math.max(0, Math.round(Number(payload.width))) : 0,
        height: Number.isFinite(Number(payload?.height)) ? Math.max(0, Math.round(Number(payload.height))) : 0,
        occurredAtMs: Number.isFinite(Number(payload?.occurredAtMs))
            ? Math.max(0, Math.round(Number(payload.occurredAtMs)))
            : Date.now()
    };
}

function requestIntegratedLifecycleKeyframe(reason = 'capture-lifecycle') {
    const now = Date.now();
    if ((now - lastIntegratedLifecycleKeyframeRequestAtMs) < 500) {
        return false;
    }

    if (!senderAddon || !senderAddon.isProducing || !senderAddon.isProducing()) {
        return false;
    }

    lastIntegratedLifecycleKeyframeRequestAtMs = now;
    log('info', `[CaptureLifecycle] Requesting recovery keyframe (${reason})`);
    senderAddon.requestKeyframe();
    return true;
}

function forwardIntegratedLifecycleToSender(normalizedLifecycle) {
    // Hold outgoing resize frames until the utility receives a fresh keyframe.
    void normalizedLifecycle;
    return false;
}

/**
 * Send message to main process
 */
function sendToMain(type, payload = null, id = undefined) {
    try {
        const msg = { type, payload };
        if (id !== undefined) msg.id = id;
        parentPort.postMessage(msg);
    } catch (err) {
        console.error(`[MediaSoupSender] Failed to send message: ${err.message}`);
    }
}

/**
 * Send log message to main process
 */
function writeSenderLogRecord(payload) {
    if (senderLogStream === null) throw new TypeError('Native sender log stream is not open');
    if (senderLogStreamEnd === null) senderLogStream.write(`${JSON.stringify(payload)}\n`);
    else appendDiagnosticJournal(JSON.stringify(payload));
}

function endSenderLogStream() {
    if (senderLogStreamEnd === null) {
        log('info', 'Process exiting');
        senderLogStreamEnd = new Promise(resolve => senderLogStream.end(resolve));
    }
    return senderLogStreamEnd;
}

function log(level, message) {
    writeSenderLogRecord( { level, message: `[MediaSoupSender] ${message}` });
}

function forwardNativeSenderLog(level, message) {
    const diagnosticSequence = nativeInputDiagnosticSequence + 1;
    const utilityIdentity = {
        nativeProducerId: activeNativeVideoProducerId,
        nativeSessionId: activeNativeInputSessionId,
        utilityDiagnosticSequence: diagnosticSequence,
        utilitySessionGeneration,
        utilityTransportGeneration
    };
    const payload = createForwardedNativeSenderInputDiagnosticLogPayload(level, message, utilityIdentity);
    if (payload === null) {
        log(level, message);
        return;
    }
    nativeInputDiagnosticSequence = diagnosticSequence;
    writeSenderLogRecord(payload);
}

/**
 * Send error to main process
 */
function sendError(code, message, details = {}) {
    lastNativeSenderError = { code, message, ...details };
    log('error', `[${code}] ${message}`);
    sendToMain('error', { code, message, ...details });
}

function sendPortalProgress(payload = {}) {
    sendToMain('portal-progress', {
        occurredAtMs: Date.now(),
        ...payload
    });
}

function recordNativeSenderError(code, message) {
    lastNativeSenderError = {
        code: String(code),
        message: String(message),
        timestampMs: Date.now()
    };
}

function getSenderAddonBoolean(methodName) {
    if (!senderAddon || typeof senderAddon[methodName] !== 'function') {
        return 'unavailable';
    }

    try {
        return senderAddon[methodName]() === true;
    } catch (err) {
        return `error:${err.message}`;
    }
}

function summarizeEncodingOptionsForError(encodingOpts) {
    return {
        hasMaxBitrate: Object.hasOwn(encodingOpts, 'maxBitrate'),
        hasMinBitrate: Object.hasOwn(encodingOpts, 'minBitrate'),
        hasMaxFramerate: Object.hasOwn(encodingOpts, 'maxFramerate'),
        hasStartBitrateKbps: Object.hasOwn(encodingOpts, 'startBitrateKbps'),
        hasTemporalLayerCount: Object.hasOwn(encodingOpts, 'temporalLayerCount'),
        hasH264ProfileLevelId: Object.hasOwn(encodingOpts, 'h264ProfileLevelId'),
        hasScalabilityMode: Object.hasOwn(encodingOpts, 'scalabilityMode'),
        simulcastLayerCount: Array.isArray(encodingOpts.simulcastLayers)
            ? encodingOpts.simulcastLayers.length
            : 0
    };
}

function buildNativeProduceFallbackMessage(kind, encodingOpts = {}) {
    const state = {
        initializedFlag: isInitialized,
        addonInitialized: getSenderAddonBoolean('isInitialized'),
        deviceLoaded: getSenderAddonBoolean('isDeviceLoaded'),
        producingVideo: getSenderAddonBoolean('isProducing'),
        producingAudio: getSenderAddonBoolean('isProducingAudio'),
        captureActive: isCapturing,
        capturePipelineMode,
        encoding: summarizeEncodingOptionsForError(encodingOpts)
    };
    return `Native produce${kind} returned false without native error: ${JSON.stringify(state)}`;
}

function sendProduceFallbackErrorIfNoNativeError(kind, code, previousNativeError, encodingOpts = {}) {
    setTimeout(() => {
        if (lastNativeSenderError !== previousNativeError) {
            return;
        }
        sendError(code, buildNativeProduceFallbackMessage(kind, encodingOpts));
    }, 20);
}

function validateConnectResultPayload(payload) {
    return assertNativeMediaSignalingResult(payload, 'connectWebRtcTransport');
}

function validateProduceResultPayload(payload) {
    return assertNativeMediaSignalingResult(payload, 'produce');
}

/**
 * Load native addon
 */
function loadAddon() {
    debugLog('loadAddon() called');
    if (senderAddon) {
        debugLog('Addon already loaded');
        return true;
    }

    debugLog('Attempting to load addon...');

    try {
        // Check if file exists first
        if (!fs.existsSync(addonPath)) {
            const errMsg = `Addon file not found at: ${addonPath}. Candidates: ${addonPathCandidates.join(', ')}`;
            debugLog(`ERROR: ${errMsg}`);
            console.error(`[MediaSoupSender] ${errMsg}`);
            sendError('ADDON_NOT_FOUND', errMsg);
            return false;
        }

        // Check file stats
        const stats = fs.statSync(addonPath);
        debugLog(`Addon file size: ${stats.size} bytes`);

        log('info', `Loading native addon from: ${addonPath}`);
        debugLog(`Calling require(${addonPath})...`);

        senderAddon = requireNativeAddon(addonPath);

        debugLog('require() completed successfully');
        log('info', 'Native addon loaded successfully');

        // Log available methods
        const methods = Object.keys(senderAddon || {});
        debugLog(`Addon methods: ${methods.join(', ')}`);

        return true;
    } catch (err) {
        debugLog(`require() FAILED: ${err.message}`);
        debugLog(`Error stack: ${err.stack}`);
        console.error(`[MediaSoupSender] require() FAILED:`, err.message);
        console.error(`[MediaSoupSender] Error stack:`, err.stack);
        sendError('ADDON_LOAD_FAILED', `Failed to load native addon: ${err.message}\nStack: ${err.stack}`);
        return false;
    }
}

/**
 * Load capture addon for integrated capture
 */
function loadCaptureAddon() {
    if (captureAddon) {
        debugLog('Capture addon already loaded');
        return true;
    }

    debugLog(`Loading capture addon from: ${captureAddonPath}`);

    try {
        if (!fs.existsSync(captureAddonPath)) {
            debugLog(`Capture addon not found at: ${captureAddonPath}`);
            return false;
        }

        captureAddon = requireNativeAddon(captureAddonPath);
        const methods = Object.keys(captureAddon || {});
        debugLog(`Capture addon loaded. Methods: ${methods.join(', ')}`);
        log('info', `Capture addon loaded from: ${captureAddonPath}`);

        // Point the addon's file logger at the app logs directory; without
        // this it writes relative to the process cwd, which is unwritable
        // (Program Files) in packaged builds and the log silently vanishes.
        if (typeof captureAddon.configureLogger === 'function') {
            const captureLogPath = path.join(nativeLogDir, 'capture_addon_debug.log');
            captureAddon.configureLogger({ filePath: captureLogPath });
            log('info', `Capture addon log file: ${captureLogPath}`);
        }
        return true;
    } catch (err) {
        debugLog(`Failed to load capture addon: ${err.message}`);
        log('error', `Failed to load capture addon: ${err.message}`);
        return false;
    }
}

/**
 * Start capture and feed frames directly to sender
 */
async function startIntegratedCapture(rawCaptureRequest, options = {}) {
    if (pendingCaptureStart || captureStopPromise) {
        sendError('CAPTURE_START_FAILED', 'Previous capture resources have not retired', { attemptId: activeCaptureAttemptId });
        return false;
    }
    if (isCapturing) await stopIntegratedCapture('restart');
    cancelDeferredKeyframeRequest();
    // Snapshot at entry: a newer startCapture can overwrite the module-level id
    // while this attempt awaits (portal selection etc.); this attempt must label
    // its own capture-started so main can tell which attempt won.
    const captureAttemptId = activeCaptureAttemptId;
    const sendCaptureError = (code, message, details = {}) => {
        if (activeCaptureAttemptId !== captureAttemptId) return;
        sendError(code, message, { ...details, attemptId: captureAttemptId });
    };
    // Same reason, for the capture itself: every stop and every newer start
    // bumps the generation, so this attempt can tell whether it still owns the
    // capture after the portal await resolves.
    const startGeneration = captureStartGeneration;
    const allowCaptureBeforeSender = options.allowCaptureBeforeSender === true;
    let validatedRequest;
    try {
        validatedRequest = validateNativeCaptureStartRequest(rawCaptureRequest);
    } catch (error) {
        sendCaptureError('INVALID_PAYLOAD', error.message);
        return false;
    }
    const normalizedWindowHandle = validatedRequest.source.handle;
    const captureType = validatedRequest.source.kind;
    const validatedCapture = validatedRequest.capture;

    if (!captureAddon) {
        if (!loadCaptureAddon()) {
            sendCaptureError('CAPTURE_LOAD_FAILED', 'Could not load capture addon');
            return false;
        }
    }

    if (!senderAddon || !isInitialized) {
        if (!allowCaptureBeforeSender) {
            sendCaptureError('SENDER_NOT_READY', 'Sender addon not initialized');
            return false;
        }
        debugLog('Starting integrated capture before sender initialization');
            if (!senderAddon && !loadAddon()) {
            sendCaptureError('CAPTURE_LOAD_FAILED', 'Could not load sender addon for native sink attach');
            return false;
        }
    }

    const pending = {
        attemptId: captureAttemptId,
        controller: new AbortController(),
        sinkAttached: false,
        committed: false,
        errors: [],
        done: null,
        settle: null
    };
    pending.done = new Promise((resolve) => { pending.settle = resolve; });
    pendingCaptureStart = pending;
    let portalSession = null;
    try {
    // Wire the direct C-ABI frame path: capture addon -> sender addon, no JS.
        let sinkAttached = false;
        try {
            pending.sinkAttached = true;
            sinkAttached = captureAddon.attachNativeSink(senderAddon.getNativeSink()) === true;
        } catch (error) {
            pending.errors.push(error);
            sendCaptureError('CAPTURE_LOAD_FAILED', `Native sink attach failed: ${error.message}`);
            return false;
        }
        if (!sinkAttached) {
            sendCaptureError('CAPTURE_LOAD_FAILED', 'Native sink attach was rejected by the capture addon');
            pending.errors.push(new Error('Native sink attach was rejected by the capture addon'));
            return false;
        }
        debugLog('Native sink attached: encoded video and PCM audio feed the sender addon directly');

    // ---- resolve phase ----
    // The pending owner retains the sink and abort signal until commit or cleanup.
    let addonCaptureRequest = validatedRequest;
    let linuxAudioPayload = null;

    if (process.platform === 'linux' && validatedRequest.source.backend === 'portal') {
        try {
            debugLog(
                `Portal ScreenCast selection pending: kind=${validatedRequest.source.kind} ` +
                `audioMode=${validatedRequest.audio.mode}`
            );
            sendPortalProgress({
                stage: 'selection-pending',
                kind: validatedRequest.source.kind,
                audioMode: validatedRequest.audio.mode
            });
            portalSession = await LinuxPortalScreenCastSession.create(validatedRequest, {
                signal: pending.controller.signal,
                duplicatePipeWireFd: (pid, fd) => {
                    if (typeof captureAddon.duplicateFdFromPid !== 'function') {
                        throw new Error('Linux capture addon does not export duplicateFdFromPid');
                    }
                    return captureAddon.duplicateFdFromPid(pid, fd);
                },
                onProgress: (progress) => {
                    if (pending.controller.signal.aborted || pendingCaptureStart !== pending) return;
                    sendPortalProgress({
                        ...progress,
                        kind: validatedRequest.source.kind,
                        audioMode: validatedRequest.audio.mode
                    });
                }
            });
            assertCaptureStartCurrent(startGeneration, 'portal-selection');
            linuxAudioPayload = resolveLinuxAudioPayload(validatedRequest);
            addonCaptureRequest = {
                ...validatedRequest,
                portal: portalSession.payload,
                linuxAudio: linuxAudioPayload
            };
            sendPortalProgress({
                stage: 'ready',
                kind: validatedRequest.source.kind,
                audioMode: validatedRequest.audio.mode,
                portal: portalSession.payload,
                linuxAudio: addonCaptureRequest.linuxAudio
            });
            debugLog(
                `Portal ScreenCast ready: node=${portalSession.payload.pipeWireNodeId} ` +
                `serial=${Number.isFinite(Number(portalSession.payload.pipeWireSerial)) ? Number(portalSession.payload.pipeWireSerial) : 0} ` +
                `fd=${portalSession.payload.pipeWireFd} ` +
                `sourceType=${portalSession.payload.sourceType} ` +
                `streamId=${typeof portalSession.payload.streamId === 'string' ? portalSession.payload.streamId : ''} ` +
                `mappingId=${typeof portalSession.payload.mappingId === 'string' ? portalSession.payload.mappingId : ''} ` +
                `restoreTokenUsed=${portalSession.payload.restoreTokenUsed ? '1' : '0'} ` +
                `restoreTokenUpdated=${portalSession.payload.restoreTokenUpdated ? '1' : '0'} ` +
                `size=${portalSession.payload.streamSize.width}x${portalSession.payload.streamSize.height} ` +
                `audioMode=${addonCaptureRequest.linuxAudio.mode} ` +
                `audioTargets=${addonCaptureRequest.linuxAudio.pipeWireTargetObjects.join(',')} ` +
                `audioSources=${JSON.stringify(pipeWireAudioSourcesForLog(addonCaptureRequest.linuxAudio.pipeWireAudioSources))}`
            );
        } catch (error) {
            if (!(error instanceof CaptureStartCancelledError)) pending.errors.push(error);
            if (error instanceof CaptureStartCancelledError) {
                // Expected flow: the user stopped the share or main cancelled the
                // attempt while the portal dialog was open. Debug level only.
                debugLog(`Portal capture start abandoned: ${error.message}`);
                sendPortalProgress({
                    stage: 'cancelled',
                    kind: validatedRequest.source.kind,
                    audioMode: validatedRequest.audio.mode
                });
                return false;
            }
            debugLog(`Portal ScreenCast setup failed: ${errorMessage(error)}`);
            sendPortalProgress({
                stage: 'error',
                kind: validatedRequest.source.kind,
                audioMode: validatedRequest.audio.mode,
                error: errorMessage(error)
            });
            sendCaptureError('CAPTURE_START_FAILED', errorMessage(error));
            return false;
        }
    }

    if (
        process.platform === 'linux' &&
        validatedRequest.source.backend !== 'portal' &&
        ['system', 'auto', 'process'].includes(validatedRequest.audio.mode)
    ) {
        try {
            linuxAudioPayload = resolveLinuxAudioPayload(validatedRequest);
            addonCaptureRequest = {
                ...validatedRequest,
                linuxAudio: linuxAudioPayload
            };
        } catch (error) {
            pending.errors.push(error);
            debugLog(`Linux audio setup failed: ${errorMessage(error)}`);
            sendCaptureError('CAPTURE_START_FAILED', errorMessage(error));
            return false;
        }
    }

    // ---- commit phase ----
    // Commit only while the exact pending owner is still current.
    if (captureStartGeneration !== startGeneration) {
        pending.controller.abort(new CaptureStartCancelledError('Capture cancelled before commit'));
        debugLog(`Capture start abandoned before commit (attemptId=${captureAttemptId || 'none'})`);
        return false;
    }

    pending.controller.signal.throwIfAborted();
    const callbackToken = {};
    activeCaptureCallbackToken = callbackToken;

    if (activeLinuxPortalSession) throw new Error('Previous portal session has not retired');
    activeLinuxPortalSession = portalSession;

    captureWindowHandle = normalizedWindowHandle;
    committedCaptureGeneration = captureStartGeneration;
    captureEncoderStartReceipt = null;
    captureEncoderCadenceEvidence = null;
    captureStopSnapshot = null;
    retainedCaptureStats = null;
    captureSenderBeforeStopSequence = null;
    captureWindowInfo = resolveCaptureWindowInfo(normalizedWindowHandle);
    frameCount = 0;
    audioCount = 0;
    captureWidth = Number.isFinite(Number(validatedCapture.width)) && Number(validatedCapture.width) > 0
        ? Math.round(Number(validatedCapture.width))
        : 1920;
    captureHeight = Number.isFinite(Number(validatedCapture.height)) && Number(validatedCapture.height) > 0
        ? Math.round(Number(validatedCapture.height))
        : 1080;
    capturePipelineMode = String(validatedCapture.topology.mode || 'direct').trim().toLowerCase() === 'topology'
        ? 'topology'
        : 'direct';
    resetIntegratedKeyframeRecovery();
    integratedCaptureLifecycleState = null;
    lastIntegratedLifecycleKeyframeRequestAtMs = 0;
    captureStopDrainUntilMs = 0;
    resetActiveLinuxAudioRebindState();
    if (linuxAudioPayload) {
        activateLinuxAudioRebindState(validatedRequest, linuxAudioPayload);
    }
    resetPipelineTelemetry();
    debugLog(
        `Integrated capture sender feed enabled ` +
        `(allowCaptureBeforeSender=${allowCaptureBeforeSender ? 'true' : 'false'})`
    );

    // Frame and PCM delivery happen entirely inside the native sink
    // (capture addon -> sender addon on the capture threads). JS only keeps
    // the control plane: lifecycle, keyframe recovery, stats, bitrate.

    if (typeof captureAddon.onCaptureLifecycle === 'function') {
        debugLog('Capture lifecycle callback registered');
        captureAddon.onCaptureLifecycle((payload) => {
            if (activeCaptureCallbackToken !== callbackToken &&
                !(payload?.state === 'ended' && captureStopPromise && committedCaptureAttemptId === captureAttemptId)) return;
            const normalizedLifecycle = normalizeIntegratedCaptureLifecycle(payload, sendCaptureError);
            if (!normalizedLifecycle) {
                return;
            }

            if (normalizedLifecycle.state === 'ended') {
                integratedCaptureLifecycleState = normalizedLifecycle;
                sendToMain('capture-lifecycle', { ...normalizedLifecycle, attemptId: captureAttemptId });
                captureStopPromise?.reportDeviceLoss?.(normalizedLifecycle, captureAttemptId);
                return;
            }
            integratedCaptureLifecycleState = normalizedLifecycle;
            if (normalizedLifecycle.width > 0) {
                captureWidth = normalizedLifecycle.width;
            }
            if (normalizedLifecycle.height > 0) {
                captureHeight = normalizedLifecycle.height;
            }

            forwardIntegratedLifecycleToSender(normalizedLifecycle);

            if (normalizedLifecycle.state === 'resizing') {
                lastIntegratedLifecycleKeyframeRequestAtMs = 0;
            } else if (normalizedLifecycle.state === 'ready') {
                requestIntegratedLifecycleKeyframe('capture-lifecycle-ready');
            } else if (normalizedLifecycle.state === 'error') {
                sendCaptureError('CAPTURE_PIPELINE_ERROR', normalizedLifecycle.reason || 'native capture pipeline reported an error');
            } else if (normalizedLifecycle.state === 'stopped' && isCapturing && !captureStopDrainUntilMs) {
                stopIntegratedCapture(normalizedLifecycle.reason || 'capture-pipeline-stopped');
            }

            log(
                'info',
                `[CaptureLifecycle] state=${normalizedLifecycle.state} ` +
                `reason=${normalizedLifecycle.reason || 'unknown'} ` +
                `size=${normalizedLifecycle.width || 0}x${normalizedLifecycle.height || 0}`
            );
            sendToMain('capture-lifecycle', { ...normalizedLifecycle, attemptId: captureAttemptId });
        });
    }

    const startCaptureAttempt = () => {
        pending.captureSetupAttempted = true;
        captureAddon.captureSetup(addonCaptureRequest);
    };

    const resetAfterFailedStartAttempt = async (reason) => {
        debugLog(`Capture failed-start cleanup requested: ${reason}`);
        cancelDeferredKeyframeRequest();
        try {
            if (captureAddon && typeof captureAddon.stopCapture === 'function') {
                await stopNativeCapture(captureAddon);
                pending.captureSetupAttempted = false;
            }
        } finally {
            isCapturing = false;
            resetIntegratedKeyframeRecovery();
            integratedCaptureLifecycleState = null;
            lastIntegratedLifecycleKeyframeRequestAtMs = 0;
            resetPipelineTelemetry();
        }
    };

    const finishCaptureStarted = (captureType, startAttemptNumber, recoveredStartFailure) => {
        if (process.platform === 'win32') {
            readCaptureEncoderMetrics();
        }
        isCapturing = true;
        committedCaptureAttemptId = captureAttemptId;
        pending.committed = true;
        log('info', `Capture started on ${captureType} ${normalizedWindowHandle}`);
        sendToMain('capture-started', {
            windowHandle: normalizedWindowHandle,
            captureType,
            window: captureWindowInfo,
            attemptId: captureAttemptId,
            startAttemptNumber,
            recoveredStartFailure
        });
    };

    const finishCaptureStartFailed = (startAttempts) => {
        resetActiveLinuxAudioRebindState();
        sendCaptureError('CAPTURE_START_FAILED', 'Native capture failed to start', {
            attemptId: captureAttemptId,
            startAttempts
        });
        return false;
    };

    // Start capture
    try {
        const captureOptions = validatedRequest.capture;
        debugLog(
            `Starting capture on ${captureType} ${normalizedWindowHandle}` +
            ` title="${captureWindowInfo?.title || 'unknown'}"` +
            ` class="${captureWindowInfo?.className || 'unknown'}"` +
            ` pid=${captureWindowInfo?.pid ?? 'unknown'}` +
            ` with options ${JSON.stringify(captureOptions)}`
        );
        startCaptureAttempt();
        finishCaptureStarted(captureType, 1, null);
        return true;
    } catch (err) {
        pending.errors.push(err);
        const firstFailure = readWgcCaptureStartFailure(err, 1);
        if (firstFailure) {
            const startAttempts = [firstFailure];
            debugLog(`Retryable capture start failure: stage=${firstFailure.stage} hresult=${firstFailure.hresult}`);
            log(
                'info',
                `Capture setup failed at ${firstFailure.stage}; retrying ${captureType} ` +
                `${normalizedWindowHandle} once after ${INTEGRATED_CAPTURE_START_RETRY_DELAY_MS}ms`
            );
            try {
                await resetAfterFailedStartAttempt('retryable-start-failure');
            } catch (cleanupError) {
                debugLog(`Capture failed-start cleanup failed before retry: ${errorMessage(cleanupError)}`);
                pending.errors.push(cleanupError);
                return finishCaptureStartFailed(startAttempts);
            }
            if (captureStartGeneration !== startGeneration) {
                const startupErrorIndex = pending.errors.indexOf(err);
                if (startupErrorIndex >= 0) pending.errors.splice(startupErrorIndex, 1);
                pending.controller.abort(new CaptureStartCancelledError('Capture cancelled before commit'));
                debugLog(`Capture start abandoned before commit (attemptId=${captureAttemptId || 'none'})`);
                return false;
            }
            pending.controller.signal.throwIfAborted();
            sleepSync(INTEGRATED_CAPTURE_START_RETRY_DELAY_MS);
            try {
                startCaptureAttempt();
                finishCaptureStarted(captureType, 2, firstFailure);
                return true;
            } catch (retryError) {
                const secondFailure = readWgcCaptureStartFailure(retryError, 2);
                pending.errors.push(retryError);
                if (secondFailure) {
                    startAttempts.push(secondFailure);
                }
                try {
                    await resetAfterFailedStartAttempt('retry-start-failure');
                } catch (cleanupError) {
                    debugLog(`Capture failed-start cleanup failed after retry: ${errorMessage(cleanupError)}`);
                    pending.errors.push(cleanupError);
                }
                debugLog(`Failed to start capture after retry: attempts=${JSON.stringify(startAttempts)}`);
                return finishCaptureStartFailed(startAttempts);
            }
        }
        debugLog(`Failed to start capture: ${errorMessage(err)}`);
        return finishCaptureStartFailed([]);
    }
    } catch (error) {
        pending.errors.push(error);
        sendCaptureError('CAPTURE_START_FAILED', errorMessage(error));
        return false;
    } finally {
        if (!pending.committed) {
            activeCaptureCallbackToken = null;
            if (pending.sinkAttached) {
                pending.sinkRetirement = beginNativeSinkDetach();
                pending.sinkAttached = false;
            }
            if (pending.captureSetupAttempted) {
                try {
                    await stopNativeCapture(captureAddon);
                    pending.captureSetupAttempted = false;
                } catch (error) {
                    pending.errors.push(new Error(`Capture ${captureAttemptId} native cleanup failed: ${errorMessage(error)}`, { cause: error }));
                }
            }
            if (pending.sinkRetirement) {
                const error = await pending.sinkRetirement;
                if (error) pending.errors.push(new Error(`Capture ${captureAttemptId} sink cleanup failed: ${errorMessage(error)}`, { cause: error }));
            }
            if (portalSession) {
                try {
                    await portalSession.close();
                    if (activeLinuxPortalSession === portalSession) activeLinuxPortalSession = null;
                } catch (error) {
                    pending.errors.push(error);
                }
            }
        }
        if (pending.committed) pending.errors.length = 0;
        if (pending.errors.length) {
            sendCaptureError('CAPTURE_START_FAILED', pending.errors.map(errorMessage).join('; '));
        } else if (pendingCaptureStart === pending) {
            pendingCaptureStart = null;
        }
        pending.settle();
    }
}

/**
 * Stop integrated capture
 */
function stopIntegratedCapture(reason = 'stop-request') {
    if (captureStopPromise) return captureStopPromise;
    if (statsIntervalId !== null) {
        clearInterval(statsIntervalId);
        statsIntervalId = null;
    }
    const pending = pendingCaptureStart;
    const stoppedAttemptId = isCapturing ? committedCaptureAttemptId : (pending?.attemptId || activeCaptureAttemptId);
    const stopStartedNs = process.hrtime.bigint();
    const stopDiagnostic = (phase, operation, outcome = 'pending') => {
        const now = process.hrtime.bigint();
        log('debug', requireStopDiagnosticRecord(`[StopDiagnostic] event=utility-stop pid=${process.pid} utcMs=${Date.now()} hrtimeNs=${now} attempt=${encodeStopDiagnosticIdentity(stoppedAttemptId)} capture=${encodeStopDiagnosticIdentity(captureEncoderStartReceipt?.captureIdentity ?? 'unavailable')} phase=${phase} operation=${operation} startNs=${stopStartedNs} durationNs=${now - stopStartedNs} outcome=${outcome}`));
    };
    stopDiagnostic('enter', 'stop');
    const neverStarted = committedCaptureAttemptId !== stoppedAttemptId;
    const wasCapturing = isCapturing;
    activeCaptureCallbackToken = null;
    cancelDeferredKeyframeRequest();
    captureStartGeneration += 1;
    pending?.controller.abort(new CaptureStartCancelledError('Capture stopped during start'));
    if (pending?.sinkAttached) {
        stopDiagnostic('pending', 'start-detach');
        pending.sinkRetirement = beginNativeSinkDetach();
        stopDiagnostic('complete', 'start-detach', 'dispatched');
        pending.sinkAttached = false;
    }
    let resolvePublic;
    let rejectPublic;
    let publicSettled = false;
    captureStopPromise = new Promise((resolve, reject) => { resolvePublic = resolve; rejectPublic = reject; });
    let deviceLost = integratedCaptureLifecycleState?.state === 'ended';
    let armRawDeadline = null;
    captureStopPromise.reportDeviceLoss = (outcome, attemptId) => {
        if (attemptId !== stoppedAttemptId || outcome.captureIdentity !== captureEncoderStartReceipt?.captureIdentity) return;
        deviceLost = true;
        armRawDeadline?.();
    };
    captureStopPublicOutcome = captureStopPromise.then(() => undefined, () => undefined);
    const failPublic = (error) => {
        if (publicSettled) return;
        publicSettled = true;
        stopDiagnostic('exception', 'stop', 'failed');
        sendError(error.code ?? 'CAPTURE_STOP_FAILED', error.message, {
            attemptId: stoppedAttemptId,
            ...(error.nativeRetirement ? { nativeRetirement: error.nativeRetirement } : {})
        });
        rejectPublic(error);
    };
    captureStopRawPromise = (async () => {
        const errors = [];
        if (pending) {
            stopDiagnostic('pending', 'start-join');
            await pending.done;
            stopDiagnostic('complete', 'start-join', pending.errors.length ? 'failed' : 'settled');
            errors.push(...pending.errors);
        }
        if (wasCapturing) {
            try {
                const cursor = senderAddon.getRateControlCursorSnapshot();
                if (!Number.isSafeInteger(cursor.producerGeneration) || cursor.producerGeneration < 0 ||
                    !Number.isSafeInteger(cursor.rateControlCursor) || cursor.rateControlCursor < 0 ||
                    (lastAuthoritativeRateControlCursorRequest &&
                        cursor.producerGeneration !== lastAuthoritativeRateControlCursorRequest.producerGeneration))
                    throw new Error('Native sender stop cursor is invalid');
                captureSenderBeforeStopSequence = cursor.rateControlCursor;
            } catch (error) { errors.push(error); }
            captureStopDrainUntilMs = Date.now() + CAPTURE_TEARDOWN_DRAIN_WINDOW_MS;
            stopDiagnostic('pending', 'detach');
            const sinkRetirement = beginNativeSinkDetach();
            stopDiagnostic('complete', 'detach', 'dispatched');
            try {
                stopDiagnostic('pending', 'capture-stop');
                const retirement = validateNativeCaptureRetirementReceipt(await captureAddon.stopCapture());
                stopDiagnostic('complete', 'capture-stop', retirement.status);
                if (process.platform === 'win32' && retirement.captureIdentity !== captureEncoderStartReceipt?.captureIdentity) {
                    throw new TypeError('Native capture retirement does not match its admission owner');
                }
                if (retirement.status === 'failed') {
                    const error = new Error(`Native capture retirement failed: ${retirement.code} (${retirement.hresult})`);
                    error.code = retirement.code;
                    error.nativeRetirement = retirement;
                    errors.push(error);
                    failPublic(error);
                    if (retirement.pending) {
                        stopDiagnostic('pending', 'capture-join');
                        const rawSettlement = Promise.resolve(captureAddon.awaitCaptureRetirement());
                        let rawDeadline;
                        let rawFinished = false;
                        armRawDeadline = () => {
                            if (rawFinished || rawDeadline !== undefined) return;
                            rawDeadline = setTimeout(() => {
                                sendToMain('capture-retirement-pending', {
                                    captureIdentity: retirement.captureIdentity,
                                    code: 'NATIVE_CAPTURE_DEVICE_LOST', attemptId: stoppedAttemptId
                                });
                            }, DEVICE_LOST_RAW_SETTLEMENT_MS);
                        };
                        if (deviceLost || retirement.code === 'NATIVE_CAPTURE_DEVICE_LOST') armRawDeadline();
                        let raw;
                        try {
                            raw = validateNativeCaptureRetirementReceipt(await rawSettlement);
                        } finally {
                            rawFinished = true;
                            armRawDeadline = null;
                            clearTimeout(rawDeadline);
                        }
                        stopDiagnostic('complete', 'capture-join', raw.status);
                        if (raw.pending || raw.captureIdentity !== retirement.captureIdentity)
                            throw new TypeError('Native capture raw settlement does not match its retirement owner');
                    }
                }
                stopDiagnostic('pending', 'detach-join');
                const sinkFailure = await sinkRetirement;
                stopDiagnostic('complete', 'detach-join', sinkFailure ? 'failed' : 'settled');
                if (sinkFailure) throw sinkFailure;
                retainedCaptureStats = captureAddon.getStats();
                frameCount = Number(retainedCaptureStats?.sinkVideoFrames) || 0;
                audioCount = Number(retainedCaptureStats?.sinkAudioFrames) || 0;
                isCapturing = false;
                captureStopSnapshot = normalizeCaptureEncoderMetrics(retainedCaptureStats);
                if (process.platform === 'win32') {
                    captureEncoderCadenceEvidence = validateCaptureEncoderRetirement(captureEncoderStartReceipt, captureStopSnapshot);
                    if (captureEncoderCadenceEvidence.disposition !== undefined) {
                        captureStopSnapshot = { ...captureStopSnapshot, captureEncoderCadence: captureEncoderCadenceEvidence };
                    }
                } else {
                    captureEncoderCadenceEvidence = Object.freeze({ disposition: 'not-applicable', reason: 'native-sink-cadence-unavailable' });
                    captureStopSnapshot = { ...captureStopSnapshot, captureEncoderCadence: captureEncoderCadenceEvidence };
                }
                if (process.platform === 'win32' && (
                    !captureStopSnapshot ||
                    captureStopSnapshot.bridgeOfferedSequence !== captureStopSnapshot.bridgeCompletedSequence ||
                    captureStopSnapshot.bridgeBranches.some((branch) => (
                        branch.bridgePendingFrames !== 0 || branch.bridgePendingAccessUnitPayloadBytes !== 0
                    ))
                )) throw new Error('capture stop snapshot is not terminal');
            } catch (error) {
                stopDiagnostic('exception', 'capture-stop', 'failed');
                errors.push(error);
            }
            stopDiagnostic('pending', 'detach-join');
            const sinkFailure = await sinkRetirement;
            stopDiagnostic('complete', 'detach-join', sinkFailure ? 'failed' : 'settled');
            if (sinkFailure && !errors.includes(sinkFailure)) errors.push(sinkFailure);
        }
        if (activeLinuxPortalSession) {
            try {
                await activeLinuxPortalSession.close();
                activeLinuxPortalSession = null;
            } catch (error) { errors.push(error); }
        }
        resetActiveLinuxAudioRebindState();
        resetIntegratedKeyframeRecovery();
        integratedCaptureLifecycleState = null;
        lastIntegratedLifecycleKeyframeRequestAtMs = 0;
        resetPipelineTelemetry();
        if (errors.length) {
            const error = new AggregateError(errors, errors.map(errorMessage).join('; '));
            failPublic(error);
            if (errors.some((failure) => failure.nativeRetirement?.pending !== true)) throw error;
        }
        sendToMain('capture-stopped', {
            reason,
            alreadyStopped: !wasCapturing,
            attemptId: stoppedAttemptId,
            neverStarted,
            ...(neverStarted ? {} : { captureStopSnapshot, captureSenderBeforeStopSequence }),
            frameCount,
            audioCount,
            windowHandle: captureWindowHandle,
            window: captureWindowInfo
        });
        captureWindowHandle = null;
        captureWindowInfo = null;
        if (pendingCaptureStart === pending) pendingCaptureStart = null;
    })();
    captureStopRawPromise.then(() => {
        stopDiagnostic('complete', 'raw-stop', publicSettled ? 'public-failed' : 'settled');
        if (publicSettled) return;
        publicSettled = true;
        resolvePublic();
        captureStopPromise = null;
        captureStopRawPromise = null;
        if (senderAddon && isInitialized && statsIntervalId === null)
            statsIntervalId = setInterval(pollSenderUtilityStatsForDebugLogging, SENDER_UTILITY_STATS_POLL_INTERVAL_MS);
    }, failPublic);
    return captureStopPromise;
}

/**
 * List available windows for capture
 */
function listCaptureWindows() {
    if (!captureAddon) {
        if (!loadCaptureAddon()) {
            return [];
        }
    }

    try {
        return captureAddon.listWindows() || [];
    } catch (err) {
        debugLog(`listWindows error: ${err.message}`, 'error');
        return [];
    }
}

function normalizeWindowHandle(windowHandle) {
    const numericHandle = Number(windowHandle);
    return Number.isFinite(numericHandle) ? Math.trunc(numericHandle) : null;
}

function resolveCaptureWindowInfo(windowHandle) {
    const numericHandle = normalizeWindowHandle(windowHandle);
    if (numericHandle === null) {
        return null;
    }

    const windows = listCaptureWindows();
    const selected = windows.find((window) => normalizeWindowHandle(window?.handle) === numericHandle);
    if (!selected) {
        return {
            handle: numericHandle,
            title: null,
            className: null,
            pid: null
        };
    }

    const pid = Number(selected.pid);
    return {
        handle: numericHandle,
        title: selected.title || null,
        className: selected.className || null,
        pid: Number.isFinite(pid) ? Math.trunc(pid) : null
    };
}

function captureStatsLifetimeIdentity() {
    return { utilitySessionGeneration, committedCaptureAttemptId, captureStartGeneration };
}

function isCaptureStatsLifetimeCurrent(identity) {
    return identity.utilitySessionGeneration === utilitySessionGeneration
        && identity.committedCaptureAttemptId === committedCaptureAttemptId
        && identity.captureStartGeneration === captureStartGeneration;
}

function pollSenderUtilityStatsForDebugLogging() {
    if (captureStopPromise) return;
    if (senderStatsPollPending) return;
    try {
        if (!senderAddon || !senderAddon.isInitialized()) {
            return;
        }
        const captureLifetime = captureStatsLifetimeIdentity();
        const collection = senderAddon.collectStats();
        senderStatsPollPending = true;
        collection
            .then(collected => {
                if (captureStopPromise || !isCaptureStatsLifetimeCurrent(captureLifetime)) return;
                if (collected.outcome !== 'collected') {
                    debugLog(`Sender stats poll refused: ${collected.reason}`);
                    return;
                }
                logPolledSenderStats(JSON.parse(collected.statsJson));
            })
            .catch(e => {
                if (captureStopPromise || !isCaptureStatsLifetimeCurrent(captureLifetime)) return;
                debugLog(`Stats error: ${e.message}`, 'error');
            })
            .finally(() => {
                senderStatsPollPending = false;
            });
    } catch (e) {
        debugLog(`Stats error: ${e.message}`, 'error');
    }
}

function logPolledSenderStats(stats) {
    sampleUtilityRuntime();
    let captureStats = null;
    if (captureAddon && typeof captureAddon.getStats === 'function') {
        try {
            captureStats = captureAddon.getStats();
            retainedCaptureStats = captureStats;
        } catch (err) {
            debugLog(`Periodic captureAddon.getStats() failed: ${err.message}`, 'error');
        }
    }

    debugLog(`STATS: frames=${stats.framesSent || 0} producing=${senderAddon.isProducing()} audio=${senderAddon.isProducingAudio()}`);

    if (isCapturing) {
        if (captureStats) {
            frameCount = Number(captureStats.sinkVideoFrames) || frameCount;
            audioCount = Number(captureStats.sinkAudioFrames) || audioCount;
        }
        maybeRebindLinuxProcessAudio(captureStats);
        const senderPipelineSummary = buildSenderPipelineIntervalSummary(stats);
        const capturePipelineSummary = buildCapturePipelineIntervalSummary(captureStats);
        log('debug', buildSinkPipelineLogLine(
            stats,
            captureStats,
            senderPipelineSummary,
            capturePipelineSummary
        ));
        maybeLogSenderPressureSnapshot(
            senderPipelineSummary,
            captureStats,
            capturePipelineSummary
        );
    }
}

/**
 * Initialize the native sender
 */
function handleInitialize(options = {}) {
    cancelDeferredKeyframeRequest();
    debugLog('handleInitialize() called');
    if (!loadAddon()) {
        debugLog('loadAddon() returned false');
        return false;
    }

    if (options.skipNativeInitialize === true) {
        isInitialized = false;
        resetIntegratedKeyframeRecovery();
        log('warn', 'Native sender addon loaded without initialize() for diagnostics');
        return true;
    }

    debugLog('Addon loaded, calling initialize()...');
    try {
        const result = senderAddon.initialize();
        debugLog(`initialize() returned: ${result}`);

        if (result) {
            isInitialized = true;
            nativeFinalizationError = null;
            captureFinalizationError = null;
            utilitySessionGeneration += 1;
            utilityTransportGeneration = 0;
            activeNativeInputSessionId = null;
            activeNativeVideoProducerId = null;
            resetIntegratedKeyframeRecovery();
            debugLog('Registering callback...');

            // Periodic stats logging to monitor state
            if (statsIntervalId) clearInterval(statsIntervalId);
            statsIntervalId = setInterval(
                pollSenderUtilityStatsForDebugLogging,
                SENDER_UTILITY_STATS_POLL_INTERVAL_MS
            );

            // Register callback for native events
            senderAddon.registerCallback((eventType, ...args) => {
                switch (eventType) {
                    case 'transportConnect':
                        // args[0] = dtlsParameters JSON
                        sendToMain('transportConnect', {
                            requestId: args[1],
                            dtlsParameters: parseNativeControlPlaneJson('transportConnect dtlsParameters', args[0])
                        });
                        break;

                    case 'transportProduce':
                        // args[0] = kind, args[1] = rtpParameters JSON, args[2] = appData JSON
                        sendToMain('transportProduce', {
                            requestId: args[3],
                            kind: args[0],
                            rtpParameters: parseNativeControlPlaneJson('transportProduce rtpParameters', args[1]),
                            appData: parseNativeControlPlaneJson('transportProduce appData', args[2])
                        });
                        break;

                    case 'error':
                        // args[0] = code, args[1] = message
                        recordNativeSenderError(args[0], args[1]);
                        sendError(args[0], args[1]);
                        break;

                    case 'keyframeObserved':
                            noteIntegratedKeyframeObserved({
                            timestampUs: Number(args[0]),
                            width: Number(args[1]),
                            height: Number(args[2])
                        });
                        break;

                    case 'keyframeRequest':
                    {
                        const handledInSenderProcess = hasIntegratedCaptureKeyframeControl();

                        if (handledInSenderProcess) {
                            handleIntegratedKeyframeRequest(keyframeRecovery.request({ source: 'native-sender' }));
                            break;
                        }

                        sendToMain('keyframeRequest', {
                            source: 'native-sender',
                            handledInSenderProcess,
                            recovery: getRecoverySnapshot()
                        });
                        break;
                    }

                    case 'videoChannelReady':
                        videoChannelReadyGeneration = senderAddon.getRateControlCursorSnapshot().producerGeneration;
                        sendToMain('videoChannelReady');
                        break;

                    case 'videoProducerReady':
                        sendToMain('producerReady', { producerId: args[0] });
                        break;

                    case 'audioProducerReady':
                        sendToMain('audioProducerReady', { producerId: args[0] });
                        break;

                    case 'audioEvent':
                        sendToMain('audioEvent', {
                            event: args[0],
                            nativeTimestampMs: parseInt(args[1], 10) || 0,
                            jsTimestampMs: Date.now()
                        });
                        break;

                    case 'log':
                        // args[0] = level, args[1] = message
                        forwardNativeSenderLog(args[0], args[1]);
                        break;

                    default:
                        log('warn', `Unknown native event: ${eventType}`);
                }
            });

            log('info', 'Native sender initialized');
        }

        return result;
    } catch (err) {
        sendError('INIT_FAILED', `Initialization failed: ${err.message}`);
        return false;
    }
}

function writeProbeResult(result) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
}

function runNativeSenderProbe() {
    const result = {
        ok: false,
        addonPath,
        resourcesPath: resolvedResourcesPath,
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch
    };

    try {
        if (!fs.existsSync(addonPath)) {
            const message = `addon not found: ${addonPath}. Candidates: ${addonPathCandidates.join(', ')}`;
            writeProbeResult({
                ...result,
                code: 'ADDON_NOT_FOUND',
                message
            });
            process.exit(1);
        }

        senderAddon = requireNativeAddon(addonPath);
        if (!senderAddon || typeof senderAddon.initialize !== 'function') {
            writeProbeResult({
                ...result,
                code: 'ADDON_CONTRACT_INVALID',
                message: 'native sender addon does not export initialize()'
            });
            process.exit(1);
        }

        const initialized = senderAddon.initialize();
        if (!initialized) {
            writeProbeResult({
                ...result,
                code: 'ADDON_INITIALIZE_FAILED',
                message: 'native sender addon initialize() returned false'
            });
            process.exit(1);
        }

        if (typeof senderAddon.close === 'function') {
            senderAddon.close();
        }

        writeProbeResult({
            ...result,
            ok: true
        });
        process.exit(0);
    } catch (error) {
        try {
            if (senderAddon && typeof senderAddon.close === 'function') {
                senderAddon.close();
            }
        } catch (closeError) {
            debugLog(`Probe close failed after error: ${errorMessage(closeError)}`, 'error');
        }
        writeProbeResult({
            ...result,
            code: 'ADDON_LOAD_FAILED',
            message: `addon load failed: ${errorMessage(error)}`,
            stack: error?.stack || null
        });
        process.exit(1);
    }
}

/**
 * Handle incoming messages from main process
 */
async function handleMessage(messageEvent) {
    // In Electron utility processes, messages come wrapped in MessageEvent with data property
    const message = messageEvent.data || messageEvent;
    const { type, payload, id } = message;

    debugLog(`handleMessage: type=${type}`);

    try {
        switch (type) {
            case 'initialize':
                lastNativeSenderError = null;
                if (handleInitialize(payload || {})) {
                    sendToMain('ready');
                } else {
                    sendToMain('initFailed', lastNativeSenderError || {
                        code: 'INIT_FAILED',
                        message: 'Native sender addon initialization failed'
                    });
                }
                break;

            case 'initDevice':
                if (!isInitialized) {
                    sendError('NOT_INITIALIZED', 'Native sender not initialized');
                    return;
                }
                // Validate routerRtpCapabilities
                const rtpCaps = payload?.routerRtpCapabilities;
                if (!rtpCaps) {
                    log('error', `initDevice: payload=${JSON.stringify(payload)}`);
                    sendError('INVALID_PAYLOAD', 'Router RTP capabilities not provided in payload');
                    return;
                }
                log('debug', `Loading device with RTP caps: ${Object.keys(rtpCaps).join(', ')}`);
                const deviceLoaded = senderAddon.loadDevice(JSON.stringify(rtpCaps));
                if (deviceLoaded) {
                    sendToMain('deviceLoaded', { success: true });
                } else {
                    sendError('DEVICE_LOAD_FAILED', 'Failed to load device');
                }
                break;

            case 'createSendTransport':
                if (!senderAddon) return;
                log('debug', `createSendTransport payload summary: ${JSON.stringify(summarizeSendTransportPayload(payload))}`);
                if (!payload || typeof payload !== 'object') {
                    sendError('INVALID_PAYLOAD', `Transport options is not an object: ${typeof payload}`);
                    return;
                }
                if (!payload.id || !payload.iceParameters || !payload.iceCandidates || !payload.dtlsParameters) {
                    sendError('INVALID_PAYLOAD', `Missing required transport params: id=${!!payload.id}, ice=${!!payload.iceParameters}, cands=${!!payload.iceCandidates}, dtls=${!!payload.dtlsParameters}`);
                    return;
                }
                const transportCreated = senderAddon.createSendTransport(
                    JSON.stringify(payload)
                );
                if (transportCreated) {
                    utilityTransportGeneration += 1;
                    activeNativeVideoProducerId = null;
                    sendToMain('transportCreated', { success: true });
                } else {
                    sendError('TRANSPORT_CREATE_FAILED', 'Native createSendTransport returned false');
                }
                break;

            case 'connectTransportResult':
            {
                if (!senderAddon) return;
                const result = validateConnectResultPayload(payload);
                if (result.ok) {
                    senderAddon.resolveTransportConnect(result.requestId);
                } else if (result.refusal) {
                    senderAddon.refuseTransportConnect(result.requestId);
                } else {
                    senderAddon.rejectTransportConnect(result.error, result.requestId);
                }
                break;
            }

            case 'produceVideo':
                if (!senderAddon) return;
                activeNativeInputSessionId = typeof payload?.appData?.mediaStreamId === 'string' && payload.appData.mediaStreamId.length > 0
                    ? payload.appData.mediaStreamId
                    : null;
                activeNativeVideoProducerId = null;
                // Build encoding options from payload
                const encodingOpts = {
                    deferUntilAudioReady: payload.deferUntilAudioReady
                };
                if (payload.maxBitrate) encodingOpts.maxBitrate = payload.maxBitrate;
                if (payload.minBitrate) encodingOpts.minBitrate = payload.minBitrate;
                if (payload.maxFramerate) encodingOpts.maxFramerate = payload.maxFramerate;
                if (payload.startBitrateKbps) encodingOpts.startBitrateKbps = payload.startBitrateKbps;
                if (payload.temporalLayerCount) encodingOpts.temporalLayerCount = payload.temporalLayerCount;
                if (payload.h264ProfileLevelId) encodingOpts.h264ProfileLevelId = payload.h264ProfileLevelId;
                if (payload.scalabilityMode) encodingOpts.scalabilityMode = payload.scalabilityMode;
                if (Array.isArray(payload.simulcastLayers) && payload.simulcastLayers.length > 0) {
                    encodingOpts.simulcastLayers = payload.simulcastLayers;
                }

                const previousNativeError = lastNativeSenderError;
                const producing = senderAddon.produceVideo(
                    JSON.stringify(payload.appData),
                    Object.keys(encodingOpts).length > 0 ? encodingOpts : undefined,
                    JSON.stringify(payload.mediaEncryptionContext)
                );
                if (!producing) {
                    sendProduceFallbackErrorIfNoNativeError(
                        'Video',
                        'PRODUCE_FAILED',
                        previousNativeError,
                        encodingOpts
                    );
                }
                break;

            case 'produceAudio':
                if (!senderAddon) return;
                const previousAudioNativeError = lastNativeSenderError;
                const producingAudio = senderAddon.produceAudio(
                    JSON.stringify(payload.appData),
                    JSON.stringify(payload.mediaEncryptionContext)
                );
                if (!producingAudio) {
                    sendProduceFallbackErrorIfNoNativeError(
                        'Audio',
                        'PRODUCE_AUDIO_FAILED',
                        previousAudioNativeError
                    );
                }
                break;

            case 'installMediaEncryptionKey':
            {
                const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
                try {
                    if (!requestId) throw new TypeError('Media encryption key install requestId is required');
                    if (!senderAddon) throw new Error('Native sender not ready');
                    const mediaEncryptionKey = validateNativeSenderMediaKeyInstall(payload.mediaEncryptionKey);
                        if (senderAddon.installMediaEncryptionKey(JSON.stringify(mediaEncryptionKey)) !== true) {
                            throw new Error('Native sender refused the media encryption key');
                        }
                    parentPort.postMessage({ type: 'mediaEncryptionKeyInstalled', payload: { requestId } });
                } catch (error) {
                    parentPort.postMessage({
                        type: 'mediaEncryptionKeyInstallFailed',
                        payload: { requestId, message: error.message }
                    });
                }
                break;
            }

            case 'produceResult':
            {
                if (!senderAddon) return;
                const result = validateProduceResultPayload(payload);
                debugLog(
                    result.ok
                        ? `produceResult ok: kind=${result.kind} producerId=${result.producerId}`
                        : `produceResult failed: kind=${result.kind} error=${result.error}`
                );
                if (result.ok) {
                    if (senderAddon.resolveProduce(result.kind, result.producerId, result.requestId) && result.kind === 'video') {
                        activeNativeVideoProducerId = result.producerId;
                    }
                } else if (result.refusal) {
                    senderAddon.refuseProduce(result.kind, result.requestId);
                } else {
                    senderAddon.rejectProduce(result.kind, result.error, result.requestId);
                }
                break;
            }

            case 'requestKeyframe':
                if (senderAddon) {
                    senderAddon.requestKeyframe();
                }
                break;

            case 'pause':
                if (senderAddon) {
                    senderAddon.pause();
                    sendToMain('paused');
                }
                break;

            case 'resume':
                if (senderAddon) {
                    senderAddon.resume();
                    sendToMain('resumed');
                }
                break;

            case 'setPreviewRelayEnabled':
                log('info', 'Integrated capture preview relay request ignored (preview hard-disabled)');
                break;

            case 'getProducerStartState':
            {
                requireExactMessage(message, ['id', 'type'], 'getProducerStartState message');
                if (captureStopPromise) {
                    sendToMain('producerStartStateFailed', { code: 'NATIVE_CAPTURE_RETIRING', message: 'Native capture retirement fences start-state reads' }, id);
                    break;
                }
                const { producerGeneration } = senderAddon.getRateControlCursorSnapshot();
                if (!Number.isSafeInteger(producerGeneration) || producerGeneration < 0) throw new Error('Native producer generation is invalid');
                sendToMain('producerStartState', { producerGeneration, channelReady: videoChannelReadyGeneration === producerGeneration }, id);
                break;
            }

            case 'getCaptureEncoderStart':
            {
                requireExactMessage(message, ['id', 'type'], 'getCaptureEncoderStart message');
                if (captureStopPromise) {
                    sendToMain('captureEncoderStartFailed', { code: 'NATIVE_CAPTURE_RETIRING', message: 'Native capture retirement fences capture encoder start reads' }, id);
                    break;
                }
                let captureEncoder;
                try {
                    const metrics = readCaptureEncoderMetrics();
                    captureEncoder = { metrics: metrics === null ? null : { captureEncoderStart: metrics.captureEncoderStart }, error: null };
                } catch (error) {
                    if (!(error instanceof NativeCaptureSourceEvidenceError)) throw error;
                    captureEncoder = { metrics: null, error: { code: error.code, field: error.field, receipt: error.receipt } };
                }
                sendToMain('captureEncoderStart', { attemptId: committedCaptureAttemptId, captureEncoder }, id);
                break;
            }

            case 'getStats':
            {
                const hasRequest = Object.prototype.hasOwnProperty.call(message, 'payload');
                requireExactMessage(message, hasRequest ? ['id', 'payload', 'type'] : ['id', 'type'], 'getStats message');
                const normalizedRequest = hasRequest
                    ? normalizeNativeSenderStatsRequest(payload)
                    : normalizeNativeSenderStatsRequest();
                if (captureStopPromise) {
                    sendToMain('statsReadFailed', { code: 'NATIVE_CAPTURE_RETIRING', message: 'Native capture retirement fences stats reads' }, id);
                    break;
                }
                if (normalizedRequest !== undefined) {
                    lastAuthoritativeRateControlCursorRequest = structuredClone(normalizedRequest);
                }
                if (senderAddon) {
                    let captureEncoderMetricsBefore = null;
                    let captureEncoderBeforeError = null;
                    try {
                        captureEncoderMetricsBefore = readCaptureEncoderMetrics();
                    } catch (error) {
                        captureEncoderBeforeError = error;
                    }
                    const captureLifetime = captureStatsLifetimeIdentity();
                    let collection;
                    try {
                        collection = await (normalizedRequest === undefined
                            ? senderAddon.collectStats()
                            : senderAddon.collectStats(normalizedRequest));
                    } catch (error) {
                        (() => {
                            if (captureStopPromise || !isCaptureStatsLifetimeCurrent(captureLifetime)) {
                                sendToMain('statsReadFailed', { code: 'NATIVE_CAPTURE_RETIRING', message: 'Native capture retirement fences stats reads' }, id);
                                return;
                            }
                            sendToMain('statsReadFailed', { code: 'NATIVE_SENDER_STATS_FAILED', message: error.message }, id);
                        })();
                        break;
                    }
                    (() => {
                        if (collection.outcome !== 'collected') {
                            debugLog(`getStats sender stats refused: ${collection.reason}`);
                            sendToMain('statsReadFailed', { code: 'NATIVE_CAPTURE_RETIRING', message: 'Native sender retirement refused the stats read' }, id);
                            return;
                        }
                        if (captureStopPromise || !isCaptureStatsLifetimeCurrent(captureLifetime)) {
                            sendToMain('statsReadFailed', { code: 'NATIVE_CAPTURE_RETIRING', message: 'Native capture retirement fences stats reads' }, id);
                            return;
                        }
                        const stats = JSON.parse(collection.statsJson);
                        stats.pipelineSnapshot = buildSenderPipelineSnapshot(stats);
                        stats.recovery = getRecoverySnapshot();
                        stats.utilityRuntime = sampleUtilityRuntime();
                        let captureEncoderMetrics = null;
                        let captureEncoderError = captureFinalizationError;
                        try {
                            captureEncoderMetrics = readCaptureEncoderMetrics();
                            if (captureEncoderBeforeError) {
                                throw captureEncoderBeforeError;
                            }
                            attachCaptureBridgeEvidence(
                                stats,
                                captureEncoderMetricsBefore,
                                captureEncoderMetrics,
                                normalizedRequest !== undefined
                            );
                        } catch (error) {
                            captureEncoderError = error instanceof NativeCaptureSourceEvidenceError
                                ? { code: error.code, field: error.field, receipt: error.receipt } : error.message;
                            if (normalizedRequest !== undefined && !(error instanceof NativeCaptureSourceEvidenceError)) {
                                throw error;
                            }
                        }
                        stats.captureEncoder = {
                            metrics: captureEncoderMetrics,
                            error: captureEncoderError
                        };
                        stats.nativeFinalizationError = nativeFinalizationError;
                        stats.senderPressureDiagnostic = lastSenderPressureDiagnostic
                            ? lastSenderPressureDiagnostic
                            : null;
                        stats.senderPressureDiagnosticHistory = senderPressureDiagnosticHistory;
                        sendToMain('stats', stats, id);
                    })();
                }
                break;
            }

            case 'finalizeRateControlEvidence':
                requireExactMessage(message, ['id', 'type'], 'finalizeRateControlEvidence message');
                if (captureStopPromise && !captureStopSnapshot) {
                    sendToMain('rateControlEvidenceFinalizationFailed', { code: 'NATIVE_CAPTURE_RETIRING', message: 'Native capture retirement is still pending' }, id);
                    break;
                }
                if (senderAddon) {
                    let stats;
                    let nativeError = null;
                    try {
                        stats = JSON.parse(lastAuthoritativeRateControlCursorRequest
                            ? senderAddon.finalizeRateControlEvidence(lastAuthoritativeRateControlCursorRequest)
                            : senderAddon.finalizeRateControlEvidence());
                    } catch (error) {
                        nativeError = {
                            code: typeof error?.code === 'string' && error.code
                                ? error.code
                                : 'NATIVE_SENDER_FINALIZATION_FAILED',
                            message: error?.message || String(error)
                        };
                        if (typeof error?.terminalStatsJson === 'string') {
                            try {
                                stats = JSON.parse(error.terminalStatsJson);
                            } catch (parseError) {
                                nativeError.terminalStatsParseError = parseError.message;
                            }
                        }
                    }
                    let captureEnrichmentError = null;
                    let captureEncoderMetrics = null;
                    let captureEncoderError = null;
                    try {
                        if (
                            !stats ||
                            !captureStopSnapshot ||
                            (process.platform === 'win32' && !captureEncoderCadenceEvidence)
                        ) {
                            throw new Error('rate-control finalization requires native terminal stats and a frozen capture-stop snapshot');
                        }
                        stats.pipelineSnapshot = buildSenderPipelineSnapshot(stats);
                        stats.recovery = getRecoverySnapshot();
                        stats.utilityRuntime = sampleUtilityRuntime();
                        captureEncoderMetrics = captureStopSnapshot;
                        attachCaptureBridgeEvidence(stats, captureEncoderMetrics, captureEncoderMetrics, true);
                    } catch (error) {
                        captureEncoderError = error.message;
                        captureEnrichmentError = {
                            code: 'NATIVE_SENDER_FINALIZATION_ENRICHMENT_FAILED',
                            message: error.message
                        };
                    }
                    nativeFinalizationError = nativeError;
                    captureFinalizationError = captureEncoderError;
                    if (stats) {
                        stats.captureEncoder = {
                            metrics: captureEncoderMetrics,
                            error: captureEncoderError
                        };
                        const finalizedSenderSequence = Number(stats?.video?.rateControlJournal?.sealedLatestSequence);
                        stats.captureSenderFinalization = captureStopSnapshot ? {
                            beforeSenderSequence: captureSenderBeforeStopSequence,
                            captureStopSequence: captureStopSnapshot.bridgeOfferedSequence,
                            finalizedSenderSequence,
                            captureOfferedSequence: captureStopSnapshot.bridgeOfferedSequence,
                            captureCompletedSequence: captureStopSnapshot.bridgeCompletedSequence,
                            noCaptureAdvancementAfterFreeze: captureStopSnapshot.bridgeOfferedSequence ===
                                captureStopSnapshot.bridgeCompletedSequence,
                            captureEncoderCadence: captureEncoderCadenceEvidence
                        } : null;
                        stats.nativeFinalizationError = nativeError;
                        stats.senderPressureDiagnostic = lastSenderPressureDiagnostic
                            ? lastSenderPressureDiagnostic
                            : null;
                        stats.senderPressureDiagnosticHistory = senderPressureDiagnosticHistory;
                    }
                    if (nativeError || captureEnrichmentError) {
                        const primaryError = nativeError || captureEnrichmentError;
                        sendToMain('rateControlEvidenceFinalizationFailed', {
                            code: primaryError.code,
                            message: primaryError.message,
                            terminalStats: stats || null,
                            captureEnrichmentError
                        }, id);
                        break;
                    }
                    stats.nativeFinalizationError = null;
                    sendToMain('rateControlEvidenceFinalized', stats, id);
                }
                break;

            case 'close': {
                cancelDeferredKeyframeRequest();
                debugLog('Close requested by main process');
                const closeErrors = [];
                try {
                    await stopIntegratedCapture();
                } catch (error) {
                    closeErrors.push(error);
                }
                try { await captureStopRawPromise; } catch (error) { closeErrors.push(error); }
                if (statsIntervalId) {
                    clearInterval(statsIntervalId);
                    statsIntervalId = null;
                }
                if (senderAddon) {
                    try {
                        senderAddon.close();
                        isInitialized = false;
                        resetIntegratedKeyframeRecovery();
                    } catch (error) {
                        closeErrors.push(error);
                    }
                }
                if (closeErrors.length) throw new AggregateError(closeErrors, closeErrors.map(errorMessage).join('; '));
                sendToMain('closed');
                break;
            }

            // ========== Integrated Capture Commands ==========
            case 'listWindows':
                // List available windows for capture
                const windows = listCaptureWindows();
                sendToMain('windowList', { windows });
                break;

            case 'startCapture':
                if (!payload || Object.keys(payload).some((key) => !['captureRequest', 'attemptId', 'options'].includes(key)) ||
                    !payload.captureRequest || typeof payload.attemptId !== 'string' || !payload.attemptId) {
                    sendError('INVALID_PAYLOAD', 'Exact captureRequest and attemptId required for startCapture');
                    break;
                }
                if (payload.options !== undefined && (!payload.options || typeof payload.options !== 'object' ||
                    Object.keys(payload.options).some((key) => key !== 'allowCaptureBeforeSender') ||
                    typeof payload.options.allowCaptureBeforeSender !== 'boolean')) {
                    sendError('INVALID_PAYLOAD', 'Invalid capture start options', { attemptId: payload.attemptId });
                    break;
                }
                if (pendingCaptureStart || captureStopPromise) {
                    sendError('CAPTURE_START_FAILED', 'Previous capture resources have not retired', { attemptId: payload.attemptId });
                    break;
                }
                activeCaptureAttemptId = payload.attemptId;
                captureStartGeneration += 1;
                await startIntegratedCapture(payload.captureRequest, payload.options);
                break;

            case 'stopCapture':
                if (!payload || Object.keys(payload).length !== 1 ||
                    typeof payload.attemptId !== 'string' || !payload.attemptId) {
                    sendError('INVALID_PAYLOAD', 'Exact attemptId required for stopCapture');
                    break;
                }
                if (payload.attemptId !== activeCaptureAttemptId) {
                    break;
                }
                stopIntegratedCapture();
                await captureStopPublicOutcome;
                break;

            case 'getCaptureStats':
                {
                    const captureLifetime = captureStatsLifetimeIdentity();
                    const statsAttemptId = captureLifetime.committedCaptureAttemptId;
                    let addonStats = captureStopPromise ? retainedCaptureStats : null;
                    let captureEncoderError = captureStopPromise && !captureStopSnapshot ? 'Native capture retirement is pending; stats are retained' : null;
                    if (!captureStopPromise && captureAddon && typeof captureAddon.getStats === 'function') {
                        try {
                            addonStats = captureAddon.getStats();
                            retainedCaptureStats = addonStats;
                        } catch (err) {
                            captureEncoderError = err.message;
                            debugLog(`getCaptureStats captureAddon.getStats() failed: ${err.message}`, 'error');
                        }
                    }
                    let senderCollection = null;
                    if (!captureStopPromise && senderAddon) {
                        try {
                            senderCollection = await senderAddon.collectStats();
                        } catch (error) {
                            (() => {
                                if (!isCaptureStatsLifetimeCurrent(captureLifetime)) {
                                    sendToMain('captureStatsReadFailed', { code: 'NATIVE_CAPTURE_RETIRING', message: 'Native capture retirement fences stats reads' }, id);
                                    return;
                                }
                                sendToMain('captureStatsReadFailed', { code: 'NATIVE_CAPTURE_STATS_FAILED', message: error.message }, id);
                            })();
                            break;
                        }
                    }
                    (() => {
                        if (!isCaptureStatsLifetimeCurrent(captureLifetime)) {
                            sendToMain('captureStatsReadFailed', { code: 'NATIVE_CAPTURE_RETIRING', message: 'Native capture retirement fences stats reads' }, id);
                            return;
                        }
                        let senderStats = null;
                        if (senderCollection?.outcome === 'collected' && !captureStopPromise) {
                            senderStats = JSON.parse(senderCollection.statsJson);
                        } else if (senderCollection?.outcome === 'refused') {
                            debugLog(`getCaptureStats sender stats refused: ${senderCollection.reason}`);
                        }

                        let captureEncoderMetrics = null;
                        try {
                            if (addonStats) captureEncoderMetrics = captureStopSnapshot ?? normalizeCaptureEncoderMetrics(addonStats);
                        } catch (error) {
                            if (!(error instanceof NativeCaptureSourceEvidenceError)) throw error;
                            captureEncoderError = { code: error.code, field: error.field, receipt: error.receipt };
                        }
                        sendToMain('captureStats', {
                            attemptId: statsAttemptId,
                            ...Object.fromEntries(Object.entries(addonStats ?? {}).filter(([key]) => key !== 'captureBoundaryEvidence')),
                            linuxHandoff: {
                                mode: 'integrated-native-sender',
                                activePath: capturePipelineMode === 'topology'
                                    ? 'integrated-capture-topology'
                                    : 'integrated-capture-direct',
                                capturePipelineMode,
                                integratedCaptureLifecycleState
                            },
                            senderInit: senderStats?.init || null,
                            senderVideoQueue: readSenderVideoQueue(senderStats),
                            senderPipeline: senderStats ? getSenderPipelineTelemetrySnapshot(senderStats) : null,
                            senderAudio: senderStats?.audio && typeof senderStats.audio === 'object'
                                ? senderStats.audio
                                : null,
                            senderVideoProducerStats: readSenderVideoProducerStats(senderStats),
                            senderTransportStats: readSenderVideoTransportStats(senderStats),
                            captureEncoder: {
                                metrics: captureEncoderMetrics,
                                error: captureEncoderError
                            },
                            recovery: getRecoverySnapshot(),
                            isCapturing,
                            frameCount,
                            audioCount,
                            windowHandle: captureWindowHandle,
                            window: captureWindowInfo,
                            width: captureWidth,
                            height: captureHeight
                        }, id);
                    })();
                }
                break;

            case 'getCaptureInitSegment':
                {
                    let initSegment = null;
                    if (captureAddon && typeof captureAddon.getInitializationSegment === 'function') {
                        try {
                            initSegment = captureAddon.getInitializationSegment();
                        } catch (err) {
                            debugLog(`getCaptureInitSegment failed: ${err.message}`, 'error');
                        }
                    }

                    sendToMain('captureInitSegment', {
                        initSegment: Buffer.isBuffer(initSegment) ? initSegment : null,
                        isCapturing,
                        frameCount,
                        audioCount,
                        width: captureWidth,
                        height: captureHeight
                    }, id);
                }
                break;

            case 'exit':
                cancelDeferredKeyframeRequest();
                log('info', 'Exit requested, cleaning up...');
                try { await stopIntegratedCapture(); } catch (error) { log('error', errorMessage(error)); }
                await captureStopRawPromise;
                if (senderAddon) {
                    senderAddon.close();
                }
                await endSenderLogStream();
                process.exit(0);
                break;

            default:
                log('warn', `Unknown message type: ${type}`);
        }
    } catch (err) {
        if (type === 'getProducerStartState') {
            sendToMain('producerStartStateFailed', { code: 'NATIVE_PRODUCER_START_STATE_FAILED', message: err.message }, id);
            return;
        } else if (type === 'getCaptureEncoderStart') {
            sendToMain('captureEncoderStartFailed', { code: 'NATIVE_CAPTURE_ENCODER_START_FAILED', message: err.message }, id);
            return;
        } else if (type === 'getCaptureStats') {
            sendToMain('captureStatsReadFailed', { code: 'NATIVE_CAPTURE_STATS_FAILED', message: err.message }, id);
            return;
        }
        sendError('MESSAGE_HANDLER_ERROR', `Error handling ${type}: ${err.message}`,
            ['startCapture', 'stopCapture'].includes(type) ? { attemptId: payload?.attemptId } : {});
    }
}

// Set up message handler
// Check if we're running as Electron utility process or Node.js child process
debugLog('Setting up IPC handler...');
debugLog(`hasIPC: ${hasIPC}`);

if (process.argv.includes('--probe-native-sender')) {
    runNativeSenderProbe();
}

if (hasIPC) {
    debugLog('Registering message handler...');
    parentPort.on('message', message => handleMessage(message));
    debugLog('Message handler registered');

    // Parent-death tether: this process captures the screen and transmits on
    // its own SFU connection, so it must never outlive the app. When the main
    // process dies — including an unclean kill that skips before-quit — the
    // fork IPC channel closes and 'disconnect' fires; stop capturing and exit.
    if (!isElectronUtility) {
        process.on('disconnect', async () => {
            cancelDeferredKeyframeRequest();
            debugLog('Parent IPC channel disconnected - stopping capture and exiting');
            try {
                await stopIntegratedCapture('parent-disconnect');
            } catch (err) {
                debugLog(`parent-disconnect stopCapture failed: ${err.message}`, 'error');
            }
            await captureStopRawPromise;
            if (senderAddon) {
                senderAddon.close();
            }
            await endSenderLogStream();
            process.exit(0);
        });
    }

    // Signal ready to receive messages
    debugLog('Sending processReady...');
    sendToMain('processReady');
    debugLog('processReady sent');
    log('info', `MediaSoup sender process started (mode: ${isElectronUtility ? 'Electron utility' : 'Node.js child'})`);
    debugLog(`MediaSoup sender process started (mode: ${isElectronUtility ? 'Electron utility' : 'Node.js child'})`);
} else {
    debugLog('No IPC available - exiting');
    console.error('[MediaSoupSender] Not running as IPC-enabled process (no parentPort or process.send)');
    process.exit(1);
}

// Fatal process events leave the native capture threads, the attached sink, the
// portal file descriptor and the SFU transport untrustworthy. Reporting is best
// effort; the main process exit handler owns recovery.
function reportFatalUtilityEvent(label, reason) {
    try {
        debugLog(`${label}: ${errorMessage(reason)}`);
        log('error', `${label}: ${errorMessage(reason)}`);
    } catch (_) {}
}

let utilityFatalRetirementStarted = false;
async function terminateAfterFatalEvent(label, reason) {
    if (utilityFatalRetirementStarted) return;
    utilityFatalRetirementStarted = true;
    cancelDeferredKeyframeRequest();
    reportFatalUtilityEvent(label, reason);
    await endSenderLogStream();
    process.exit(1);
}

process.on('uncaughtException', (error) => {
    terminateAfterFatalEvent('Uncaught exception', error);
});

process.on('unhandledRejection', (reason) => {
    terminateAfterFatalEvent('Unhandled rejection', reason);
});

// Cleanup on exit
process.on('exit', () => {
    cancelDeferredKeyframeRequest();
    if (senderAddon) {
        try {
            senderAddon.close();
        } catch (e) {
            // Ignore cleanup errors on exit
        }
    }
});

const { assertNativeMediaSignalingResult } = require('../../shared/mediaOperationRefusalContract.mjs');

const crypto = require('crypto');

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

const {
    resolveNativeSenderLaunch
} = require('../../js/utils/NativeSenderRuntimeResolver');
const {
    normalizeNativeSenderStatsRequest,
    normalizeNativeSenderEvidenceMessage,
    validateNativeSenderAudioProduceRequest,
    validateNativeSenderMediaKeyInstall,
    validateNativeSenderVideoProduceRequest
} = require('../../js/utils/NativeSenderProducerContract');
const {
    isForwardedNativeSenderInputDiagnosticLogPayloadCandidate,
    validateForwardedNativeSenderInputDiagnosticLogPayload
} = require('../../js/utils/NativeSenderInputDiagnosticContract');
const {
    createLinuxMediaDependencyContract
} = require('./linuxMediaDependencyContract');

const NATIVE_SENDER_INHERITED_ENV_KEYS = Object.freeze([
    'PATH',
    'SystemRoot',
    'TEMP',
    'TMP',
    'TMPDIR',
    'HOME',
    'USERPROFILE',
    'LANG',
    'LC_ALL',
    'DISPLAY',
    'XAUTHORITY',
    'WAYLAND_DISPLAY',
    'XDG_RUNTIME_DIR',
    'XDG_SESSION_TYPE',
    'DBUS_SESSION_BUS_ADDRESS',
    'SPEAKEASY_CAPTURE_ADDON_PATH',
    'SPEAKEASY_MEDIA_BOUNDARY_TRACE',
    'SPEAKEASY_PORTAL_APP_ID',
    'SPEAKEASY_PORTAL_RESTORE_TOKEN_PATH',
    'SPEAKEASY_PORTAL_SELECTOR_TIMEOUT_MS',
]);

function isBridgeBranchSettled(branch) {
    return branch.bridgeOfferedSequence === branch.bridgeCompletedSequence
        && branch.bridgePendingFrames === 0
        && branch.bridgePendingAccessUnitPayloadBytes === 0;
}

function createNativeSenderController({
    ipcMain,
    app,
    path,
    log,
    validateSender,
    safeSendToRenderer,
    boundaryValidators,
    captureSourceGrants,
    validateExactObjectPayload,
    getPreference,
    isFeaturePreferenceEnabled,
    linuxMediaDeps,
    appRootDir,
    childProcess,
    processQos,
    getIsAppQuitting,
    getIsSystemSuspending
}) {
    if (!processQos || typeof processQos.registerPid !== 'function' || typeof processQos.unregisterPid !== 'function') {
        throw new Error('[createNativeSenderController] missing dependency: processQos');
    }
    if (!ipcMain || typeof ipcMain.handle !== 'function' || typeof ipcMain.on !== 'function') {
        throw new Error('[createNativeSenderController] missing dependency: ipcMain');
    }
    if (!app || typeof app.getPath !== 'function') {
        throw new Error('[createNativeSenderController] missing dependency: app');
    }
    if (!path || typeof path.join !== 'function') {
        throw new Error('[createNativeSenderController] missing dependency: path');
    }
    if (!log || typeof log.debug !== 'function') {
        throw new Error('[createNativeSenderController] missing dependency: log');
    }
    if (typeof validateSender !== 'function') {
        throw new Error('[createNativeSenderController] missing dependency: validateSender');
    }
    if (typeof safeSendToRenderer !== 'function') {
        throw new Error('[createNativeSenderController] missing dependency: safeSendToRenderer');
    }
    if (!boundaryValidators || typeof boundaryValidators.validateNativeCaptureStartRequest !== 'function') {
        throw new Error('[createNativeSenderController] missing dependency: boundaryValidators');
    }
    if (!captureSourceGrants || typeof captureSourceGrants.assertCaptureRequestGranted !== 'function') {
        throw new Error('[createNativeSenderController] missing dependency: captureSourceGrants');
    }
    if (typeof validateExactObjectPayload !== 'function') {
        throw new Error('[createNativeSenderController] missing dependency: validateExactObjectPayload');
    }
    if (typeof getPreference !== 'function') {
        throw new Error('[createNativeSenderController] missing dependency: getPreference');
    }
    if (typeof isFeaturePreferenceEnabled !== 'function') {
        throw new Error('[createNativeSenderController] missing dependency: isFeaturePreferenceEnabled');
    }
    if (!linuxMediaDeps || typeof linuxMediaDeps !== 'object') {
        throw new Error('[createNativeSenderController] missing dependency: linuxMediaDeps');
    }
    if (typeof appRootDir !== 'string' || !appRootDir) {
        throw new Error('[createNativeSenderController] missing dependency: appRootDir');
    }
    if (
        !childProcess
        || typeof childProcess.spawn !== 'function'
        || typeof childProcess.spawnSync !== 'function'
        || typeof childProcess.execSync !== 'function'
    ) {
        throw new Error('[createNativeSenderController] missing dependency: childProcess');
    }
    if (typeof getIsAppQuitting !== 'function') {
        throw new Error('[createNativeSenderController] missing dependency: getIsAppQuitting');
    }
    if (typeof getIsSystemSuspending !== 'function') {
        throw new Error('[createNativeSenderController] missing dependency: getIsSystemSuspending');
    }

    // Native MediaSoup sender Worker thread for native screen share
    let nativeSenderProc = null;
    let isNativeSenderOnline = false;
    let nativeSenderLastCaptureStop = null;
    let nativeSenderInitAttempt = null;
    let nativeSenderRendererGeneration = 0;
    let nativeSenderInitAttemptSeq = 0;
    const nativeSenderTerminalStateByProcess = new WeakMap();
    const nativeSenderMutations = new Set();
    let nativeSenderLastInitError = null;
    let cachedNativeSenderAvailability = null;
    let nativeSenderExpectedExitReason = null;
    const NATIVE_SENDER_START_CAPTURE_TIMEOUT_MS = 15000;
    const configuredPortalSelectorTimeoutMs = Number(process.env.SPEAKEASY_PORTAL_SELECTOR_TIMEOUT_MS || 0);
    const NATIVE_SENDER_PORTAL_START_CAPTURE_TIMEOUT_MS = Math.max(
        130000,
        Number.isFinite(configuredPortalSelectorTimeoutMs) && configuredPortalSelectorTimeoutMs > 0
            ? Math.round(configuredPortalSelectorTimeoutMs) + 30000
            : 0
    );
    const NATIVE_SENDER_INIT_TIMEOUT_MS = 10000;
    const NATIVE_SENDER_RESTART_EXIT_WAIT_MS = 5000;
    const NATIVE_SENDER_CAPTURE_STOP_WAIT_MS = 5000;
    const NATIVE_SENDER_CLOSE_WAIT_MS = 10000;
    const NATIVE_SENDER_TERMINATION_WAIT_MS = 5000;
    const EXPECTED_NATIVE_SENDER_SHUTDOWN_SIGNALS = new Set(['SIGTERM', 'SIGKILL']);
    let nativeSenderRequestSeq = 0;
    let nativeSenderPreviewRelayEnabled = false; // True when renderer has an active capture-data consumer
    let nativeSenderLaunchContext = null; // { command, args, source } of the current sender process
    const nativeSenderStderrTail = []; // Rolling tail of sender stderr lines for init-failure diagnostics
    const NATIVE_SENDER_STDERR_TAIL_MAX_LINES = 40;

    // Pending native-sender signaling round trips (transportConnect/transportProduce
    // forwarded to the renderer). The native addon blocks inside its transport
    // listeners until a result arrives, so every forwarded request MUST eventually
    // get exactly one result: the renderer's (correlation-checked), a timeout
    // failure, or a renderer-loss failure. Keys: 'connect' | 'produce:video' |
    // 'produce:audio'.
    const nativeSenderPendingSignaling = new Map();
    const NATIVE_SENDER_SIGNALING_RESULT_TIMEOUT_MS = 30000;
    let nativeSenderCaptureAttemptSeq = 0;
    let nativeSenderCaptureOperation = null;

    function captureOperationCurrent(record) {
        return Boolean(record) && record === nativeSenderCaptureOperation &&
            record.proc === nativeSenderProc &&
            record.rendererGeneration === nativeSenderRendererGeneration;
    }

    function validateCaptureOperationRequest(request, fields) {
        if (!request || typeof request !== 'object' || Array.isArray(request) ||
            Object.keys(request).length !== fields.length ||
            fields.some((field) => !Object.hasOwn(request, field)) ||
            typeof request.operationId !== 'string' || !request.operationId.trim()) {
            throw new TypeError('Invalid native capture operation request');
        }
    }
    let appQuitNativeSenderTeardownDone = false;

    function nativeSenderSignalingFailurePayload(key, error, requestId) {
        if (key === 'connect') {
            return { type: 'connectTransportResult', payload: { ok: false, error, requestId } };
        }
        const kind = key.slice('produce:'.length);
        return { type: 'produceResult', payload: { ok: false, kind, error, requestId } };
    }

    function synthesizeNativeSenderSignalingFailure(key, error, requestId) {
        if (!nativeSenderProc) {
            return;
        }
        const { type, payload } = nativeSenderSignalingFailurePayload(key, error, requestId);
        try {
            sendNativeSenderMessage(nativeSenderProc, { type, payload }, `synthesized ${key} failure`, { allowClosedChannel: true });
        } catch (sendError) {
            log.debug(`[NativeSender] Could not deliver synthesized ${key} failure: ${sendError.message}`);
        }
    }

    function registerNativeSenderPendingSignaling(key, requestId) {
        const existing = nativeSenderPendingSignaling.get(key);
        if (existing) {
            clearTimeout(existing.timeout);
            nativeSenderPendingSignaling.delete(key);
            log.debug(`[NativeSender] Pending ${key} signaling superseded by a new request (stale requestId=${existing.requestId})`);
        }
        requireBoundedString(requestId, 'native signaling requestId', 256);
        const entry = {
            requestId,
            timeout: setTimeout(() => {
                if (nativeSenderPendingSignaling.get(key) !== entry) return;
                nativeSenderPendingSignaling.delete(key);
                log.warn(`[NativeSender] No renderer result for ${key} within ${NATIVE_SENDER_SIGNALING_RESULT_TIMEOUT_MS}ms (requestId=${requestId}); failing the native wait`);
                synthesizeNativeSenderSignalingFailure(key, 'renderer signaling result timed out', requestId);
            }, NATIVE_SENDER_SIGNALING_RESULT_TIMEOUT_MS)
        };
        nativeSenderPendingSignaling.set(key, entry);
        return requestId;
    }

    // Returns true when the result correlates with the pending request and should
    // be forwarded to the sender; false when it is stale/duplicate and must be
    // dropped.
    function settleNativeSenderPendingSignaling(key, requestId) {
        const entry = nativeSenderPendingSignaling.get(key);
        if (!entry || entry.requestId !== requestId) {
            log.debug(`[NativeSender] Discarding ${key} result with correlation mismatch (got requestId=${requestId}, pending=${entry ? entry.requestId : 'none'})`);
            return false;
        }
        clearTimeout(entry.timeout);
        nativeSenderPendingSignaling.delete(key);
        return true;
    }

    function failAllNativeSenderPendingSignaling(error, { notifySender = true } = {}) {
        for (const [key, entry] of Array.from(nativeSenderPendingSignaling.entries())) {
            clearTimeout(entry.timeout);
            nativeSenderPendingSignaling.delete(key);
            log.debug(`[NativeSender] Failing pending ${key} signaling (requestId=${entry.requestId}): ${error}`);
            if (notifySender) {
                synthesizeNativeSenderSignalingFailure(key, error, entry.requestId);
            }
        }
    }

    // The native sender captures the screen and transmits to the SFU on its own
    // connection; once the renderer that owns its signaling is gone (crash,
    // reload, window teardown) nothing can stop that media, so the sender process
    // must be torn down here.
    function teardownNativeSenderForRendererLoss(reason) {
        nativeSenderRendererGeneration += 1;
        cancelNativeSenderInitAttempt(`renderer lost (${reason})`);
        if (nativeSenderCaptureOperation) {
            nativeSenderCaptureOperation.stopping = true;
            nativeSenderCaptureOperation.cancelStart?.();
        }
        if (nativeSenderPendingSignaling.size === 0 && !nativeSenderProc && !nativeSenderInitAttempt) {
            return;
        }
        failAllNativeSenderPendingSignaling(`renderer lost (${reason})`, { notifySender: false });
        if (nativeSenderProc) {
            const proc = nativeSenderProc;
            log.info(`[NativeSender] Renderer lost (${reason}); shutting down native sender`);
            requestNativeSenderShutdown(`renderer-loss:${reason}`, proc);
            nativeSenderTerminalStateByProcess.get(proc).promise
                .then(() => drainNativeSenderMutations(proc))
                .then((failures) => {
                    if (failures.length) log.debug('[NativeSender] Renderer-lost sender mutation failures retired:',
                        failures.map((error) => ({ message: error.message, code: error.code ?? null })));
                }, (error) => log.error('[NativeSender] Renderer-lost sender mutation drain failed:', error.message));
        }
    }

    function isExpectedNativeSenderSendFailure(error) {
        const code = String(error?.code || '');
        if (code === 'EPIPE') {
            return true;
        }
        if (code === 'ERR_IPC_CHANNEL_CLOSED') {
            return true;
        }
        if (code === 'ERR_CHILD_PROCESS_IPC_REQUIRED') {
            return true;
        }
        return false;
    }

    function nativeSenderProcessCanReceive(proc) {
        return Boolean(proc) &&
            proc.killed !== true &&
            proc.exitCode === null &&
            proc.signalCode === null &&
            proc.connected !== false;
    }

    function sendNativeSenderMessage(proc, message, context, options = {}) {
        const allowClosedChannel = options.allowClosedChannel === true;
        if (!nativeSenderProcessCanReceive(proc)) {
            if (allowClosedChannel || nativeSenderExpectedExitReason || !isNativeSenderOnline) {
                log.debug(`[NativeSender] Skipped ${context}; sender process is not connected`);
                return false;
            }
            throw new Error(`Native sender process is not connected during ${context}`);
        }

        try {
            if (typeof proc.send === 'function') {
                proc.send(message);
                return true;
            }
            if (typeof proc.postMessage === 'function') {
                proc.postMessage(message);
                return true;
            }
            throw new Error(`Native sender process has no IPC send method during ${context}`);
        } catch (error) {
            if (
                isExpectedNativeSenderSendFailure(error) &&
                (allowClosedChannel || nativeSenderExpectedExitReason || !isNativeSenderOnline)
            ) {
                log.debug(`[NativeSender] Ignored closed IPC channel during ${context}: ${error.message}`);
                return false;
            }
            throw error;
        }
    }

    function syncNativeSenderPreviewRelayState() {
        if (!nativeSenderProc) {
            return;
        }

        try {
            sendNativeSenderMessage(nativeSenderProc, {
                type: 'setPreviewRelayEnabled',
                payload: { enabled: nativeSenderPreviewRelayEnabled }
            }, 'preview relay sync', { allowClosedChannel: true });
        } catch (error) {
            log.warn('[NativeSender] Failed to sync preview relay state:', error.message);
        }
    }

    function requestNativeSenderMutation(proc, message, timeoutMs, timeoutMessage, readResponse, onPublicFailure = null) {
        let resolvePublic;
        let rejectPublic;
        let resolveRaw;
        const operation = {
            proc,
            pending: true,
            failures: [],
            publicSettled: false,
            publicPromise: new Promise((resolve, reject) => {
                resolvePublic = resolve;
                rejectPublic = reject;
            }),
            rawPromise: new Promise((resolve) => { resolveRaw = resolve; })
        };
        operation.publicOutcome = operation.publicPromise.then(
            () => undefined,
            () => undefined
        );
        nativeSenderMutations.add(operation);
        const finishPublic = (error, value) => {
            if (operation.publicSettled) return;
            operation.publicSettled = true;
            clearTimeout(timeout);
            if (error) {
                operation.failures.push(error);
                if (onPublicFailure) {
                    try { onPublicFailure(error, operation); }
                    catch (diagnosticError) {
                        operation.failures.push(diagnosticError);
                        log.error('[NativeSender] Retirement diagnostics failed:', diagnosticError.message);
                    }
                }
                rejectPublic(error);
            } else {
                resolvePublic(value);
            }
        };
        const finishRaw = (error, value) => {
            if (!operation.pending) return;
            if (message.type === 'finalizeRateControlEvidence' && operation.publicSettled) {
                for (const failure of operation.failures) {
                    failure.terminalStats = error?.terminalStats ?? value ?? failure.terminalStats ?? null;
                    failure.captureEnrichmentError = error?.captureEnrichmentError ?? failure.captureEnrichmentError ?? null;
                    if (error?.code) failure.code = error.code;
                }
            }
            operation.pending = false;
            if (message.type === 'stopCapture') {
                for (const failure of operation.failures) failure.retirementPending = false;
            }
            proc.off('message', handler);
            proc.off('close', handleClose);
            if (error && operation.publicSettled) operation.failures.push(error);
            finishPublic(error, value);
            resolveRaw();
            if (operation.failures.length === 0) nativeSenderMutations.delete(operation);
        };
        const handler = (response) => {
            try {
                const result = readResponse(response);
                if (result?.publicError) finishPublic(result.publicError);
                else if (result) finishRaw(result.error, result.value);
            } catch (error) {
                finishRaw(error);
            }
        };
        const handleClose = () => finishRaw(new Error(`Native sender closed before ${message.type} acknowledgement`));
        const timeout = setTimeout(() => {
            const error = new Error(timeoutMessage);
            if (message.type === 'stopCapture') error.code = 'NATIVE_SENDER_CAPTURE_STOP_ACK_TIMEOUT';
            finishPublic(error);
        }, timeoutMs);
        proc.on('message', handler);
        proc.once('close', handleClose);
        try {
            if (!nativeSenderProcessCanReceive(proc)) {
                throw new Error(`Native sender IPC channel closed during ${message.type}`);
            }
            if (typeof proc.send === 'function') {
                proc.send(message, (error) => {
                    if (error) finishRaw(error);
                });
            } else if (!sendNativeSenderMessage(proc, message, message.type, { allowClosedChannel: true })) {
                throw new Error(`Native sender IPC channel closed during ${message.type}`);
            }
        } catch (error) {
            finishRaw(error);
        }
        return operation.publicPromise;
    }

    function nativeSenderStopDiagnostics(proc) {
        const state = nativeSenderTerminalStateByProcess.get(proc);
        return {
            lastCompletedStage: state?.lastCompletedStopStage ?? null,
            stderrTail: [...(state?.stderrTail ?? []), ...(state?.stderrRemainder ? [state.stderrRemainder] : [])].join('\n') || null,
        };
    }

    async function drainNativeSenderMutations(proc) {
        const operations = Array.from(nativeSenderMutations).filter((operation) => operation.proc === proc);
        await Promise.all(operations.map((operation) => operation.publicOutcome));
        const pendingProcesses = new Set(operations.filter((operation) => operation.pending).map((operation) => operation.proc));
        const shutdownFailures = [];
        await Promise.all(Array.from(pendingProcesses, async (ownerProc) => {
            requestNativeSenderShutdown('native-sender-mutation-drain', ownerProc);
            if (!await waitForNativeSenderExit(ownerProc, NATIVE_SENDER_CLOSE_WAIT_MS)) {
                const error = new Error('Native sender did not exit within 10000ms');
                error.code = 'NATIVE_SENDER_SHUTDOWN_TIMEOUT';
                shutdownFailures.push(error);
                const terminationFailure = await terminateNativeSenderProcess(ownerProc);
                if (terminationFailure) shutdownFailures.push(terminationFailure);
            } else {
                const terminal = await nativeSenderTerminalStateByProcess.get(ownerProc).promise;
                if (terminal.code !== 0 && !EXPECTED_NATIVE_SENDER_SHUTDOWN_SIGNALS.has(terminal.signal)) {
                    shutdownFailures.push(new Error(`Native sender shutdown failed (code=${terminal.code}, signal=${terminal.signal || 'none'})`));
                }
            }
        }));
        const failures = [];
        for (const operation of operations) {
            if (!nativeSenderMutations.has(operation)) continue;
            if (!operation.pending) await operation.rawPromise;
            failures.push(...operation.failures);
            operation.failures.length = 0;
            if (!operation.pending) nativeSenderMutations.delete(operation);
        }
        return [...failures, ...shutdownFailures];
    }

    function nativeSenderMutationFailureEvidence(failures) {
        const evidence = { terminalStats: null, captureEnrichmentError: null, code: null };
        for (const failure of failures) {
            if (failure.code) evidence.code = failure.code;
            if (failure.terminalStats != null) evidence.terminalStats = failure.terminalStats;
            if (failure.captureEnrichmentError != null) evidence.captureEnrichmentError = failure.captureEnrichmentError;
        }
        return evidence;
    }

    function requestNativeSenderSnapshot(command, responseType, timeoutMs, request, failureType = null) {
        if (!nativeSenderProc || !isNativeSenderOnline) {
            return Promise.reject(new Error(`Native sender is unavailable for ${command}`));
        }

        const proc = nativeSenderProc;
        const reqId = `${command}-${Date.now()}-${++nativeSenderRequestSeq}`;

        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                proc?.off?.('message', handler);
                reject(new Error(`Native sender ${command} timed out after ${timeoutMs}ms`));
            }, timeoutMs);

            const handler = (message) => {
                if (message.id !== reqId) return;
                if (failureType && message.type === failureType) {
                    clearTimeout(timeout);
                    proc?.off?.('message', handler);
                    const payload = message.payload || {};
                    const error = new Error(payload.message || `${command} failed`);
                    error.code = payload.code || 'NATIVE_SENDER_REQUEST_FAILED';
                    error.terminalStats = payload.terminalStats ?? null;
                    error.captureEnrichmentError = payload.captureEnrichmentError ?? null;
                    reject(error);
                    return;
                }
                if (message.type !== responseType) return;
                clearTimeout(timeout);
                proc?.off?.('message', handler);
                if (!message.payload || typeof message.payload !== 'object' || Array.isArray(message.payload)) {
                    reject(new Error(`Native sender ${command} response payload is invalid`));
                    return;
                }
                resolve(message.payload);
            };

            proc.on('message', handler);
            try {
                const message = { type: command, id: reqId };
                if (request !== undefined) {
                    message.payload = request;
                }
                if (!sendNativeSenderMessage(proc, message, command, { allowClosedChannel: true })) {
                    throw new Error(`Native sender IPC channel closed during ${command}`);
                }
            } catch (error) {
                clearTimeout(timeout);
                proc?.off?.('message', handler);
                reject(error);
            }
        });
    }

    function requestNativeSenderStatsSnapshot(timeoutMs = 1500, request) {
        const normalizedRequest = arguments.length > 1
            ? normalizeNativeSenderStatsRequest(request)
            : normalizeNativeSenderStatsRequest();
        return requestNativeSenderSnapshot(
            'getStats',
            'stats',
            timeoutMs,
            normalizedRequest,
            'statsReadFailed'
        );
    }

    function requestNativeSenderRateControlFinalizationSnapshot(timeoutMs) {
        if (!nativeSenderProc || !isNativeSenderOnline) {
            return Promise.reject(new Error('Native sender is unavailable for finalizeRateControlEvidence'));
        }
        const id = `finalizeRateControlEvidence-${Date.now()}-${++nativeSenderRequestSeq}`;
        return requestNativeSenderMutation(
            nativeSenderProc,
            { type: 'finalizeRateControlEvidence', id },
            timeoutMs,
            `Native sender finalizeRateControlEvidence timed out after ${timeoutMs}ms`,
            (message) => {
                if (message?.id !== id) return null;
                if (message.type === 'rateControlEvidenceFinalizationFailed') {
                    const payload = message.payload || {};
                    const error = new Error(payload.message || 'finalizeRateControlEvidence failed');
                    error.code = payload.code || 'NATIVE_SENDER_REQUEST_FAILED';
                    error.terminalStats = payload.terminalStats ?? null;
                    error.captureEnrichmentError = payload.captureEnrichmentError ?? null;
                    return { error };
                }
                if (message.type !== 'rateControlEvidenceFinalized') return null;
                if (!message.payload || typeof message.payload !== 'object' || Array.isArray(message.payload)) {
                    throw new Error('Native sender finalizeRateControlEvidence response payload is invalid');
                }
                return { value: validateNativeSenderFinalizedSnapshot(message.payload) };
            }
        );
    }

    function requireSealedRateControlJournal(snapshot, label) {
        const journal = snapshot?.video?.rateControlJournal;
        if (
            !journal ||
            journal.sealed !== true ||
            !Number.isSafeInteger(journal.producerGeneration) ||
            journal.producerGeneration < 0 ||
            !Number.isSafeInteger(journal.latestSequence) ||
            journal.latestSequence < 0 ||
            !Number.isSafeInteger(journal.oldestSequence) ||
            journal.oldestSequence < 0 ||
            !Number.isSafeInteger(journal.overwrittenEventCount) ||
            journal.overwrittenEventCount < 0 ||
            !Number.isSafeInteger(journal.sealedLatestSequence) ||
            journal.sealedLatestSequence < 0 ||
            !Number.isSafeInteger(journal.postSealEventCount) ||
            journal.postSealEventCount < 0 ||
            !Array.isArray(journal.events)
        ) {
            throw new Error(`${label} rate-control journal is invalid`);
        }
        return journal;
    }

    async function finalizeNativeSenderRateControlEvidence(timeoutMs = 5000) {
        return await requestNativeSenderRateControlFinalizationSnapshot(timeoutMs);
    }

    function validateNativeSenderFinalizedSnapshot(finalSnapshot) {
        if (
            finalSnapshot?.video?.terminalOutboundAuthority?.valid !== true ||
            finalSnapshot?.video?.terminalOutboundAuthority?.invalidPredicate !== null ||
            finalSnapshot?.nativeFinalizationError !== null ||
            finalSnapshot?.captureEncoder?.error !== null
        ) {
            const error = new Error('Finalized terminal outbound authority is invalid');
            error.code = 'NATIVE_SENDER_TERMINAL_AUTHORITY_INVALID';
            error.terminalStats = finalSnapshot;
            throw error;
        }
        const finalJournal = requireSealedRateControlJournal(finalSnapshot, 'Finalized evidence');
        const requestedCursor = finalJournal.requestedRateControlCursor;
        const firstDeltaSequence = finalJournal.events[0]?.sequence ?? null;
        const retainedPrefixTruncated =
            Number.isSafeInteger(firstDeltaSequence) &&
            firstDeltaSequence > requestedCursor + 1 &&
            finalJournal.overwrittenEventCount > 0 &&
            firstDeltaSequence === finalJournal.oldestSequence;
        const terminalDeltaContiguous =
            Number.isSafeInteger(requestedCursor) &&
            requestedCursor >= 0 &&
            requestedCursor <= finalJournal.sealedLatestSequence &&
            finalJournal.events.every((event, index) => (
                event?.sequence === firstDeltaSequence + index
            )) &&
            (finalJournal.events.length > 0
                ? (
                    (firstDeltaSequence === requestedCursor + 1 || retainedPrefixTruncated) &&
                    finalJournal.events.at(-1)?.sequence === finalJournal.sealedLatestSequence
                )
                : requestedCursor === finalJournal.sealedLatestSequence);
        if (
            finalJournal.requestedProducerGeneration !== finalJournal.producerGeneration ||
            !terminalDeltaContiguous ||
            finalJournal.cursorGenerationMatches !== true ||
            finalJournal.postSealEventCount !== 0 ||
            finalJournal.latestSequence !== finalJournal.sealedLatestSequence
        ) {
            throw new Error('Finalized rate-control evidence metadata is invalid');
        }
        return finalSnapshot;
    }

    // ============================================================
    // Native MediaSoup Sender Utility Process
    // ============================================================



    function summarizeNativeSenderProducePayload(payload = {}) {
        const rtpParameters = payload?.rtpParameters && typeof payload.rtpParameters === 'object'
            ? payload.rtpParameters
            : {};
        const codecs = Array.isArray(rtpParameters.codecs) ? rtpParameters.codecs : [];
        const encodings = Array.isArray(rtpParameters.encodings) ? rtpParameters.encodings : [];
        const firstCodec = codecs[0] || null;
        return {
            kind: typeof payload?.kind === 'string' ? payload.kind : null,
            codecMimeType: typeof firstCodec?.mimeType === 'string' ? firstCodec.mimeType : null,
            payloadType: Number.isFinite(Number(firstCodec?.payloadType)) ? Number(firstCodec.payloadType) : null,
            profileLevelId: typeof firstCodec?.parameters?.['profile-level-id'] === 'string'
                ? firstCodec.parameters['profile-level-id']
                : null,
            packetizationMode: firstCodec?.parameters?.['packetization-mode'] ?? null,
            encodingCount: encodings.length,
            encodings: encodings.map((encoding, index) => ({
                index,
                rid: typeof encoding?.rid === 'string' ? encoding.rid : null,
                scalabilityMode: typeof encoding?.scalabilityMode === 'string' ? encoding.scalabilityMode : null,
                maxBitrate: Number.isFinite(Number(encoding?.maxBitrate)) ? Number(encoding.maxBitrate) : null,
                maxFramerate: Number.isFinite(Number(encoding?.maxFramerate)) ? Number(encoding.maxFramerate) : null
            })),
            appDataKeys: payload?.appData && typeof payload.appData === 'object'
                ? Object.keys(payload.appData).sort()
                : []
        };
    }


    function markNativeSenderExpectedExit(reason) {
        nativeSenderExpectedExitReason = reason || 'shutdown';
    }

    function forwardNativeSenderLogPayload(payload = {}) {
        const hasNativeInputDiagnostic = isForwardedNativeSenderInputDiagnosticLogPayloadCandidate(payload);
        const nativeInputDiagnostic = hasNativeInputDiagnostic ? payload.nativeInputDiagnostic : null;
        if (hasNativeInputDiagnostic) {
            const validation = validateForwardedNativeSenderInputDiagnosticLogPayload(payload);
            if (!validation.valid) {
                throw new Error(`Invalid native input diagnostic log payload: ${validation.reasons.join(',')}`);
            }
        }
        const { level, message: msg } = payload;
        if (log[level]) {
            log[level](msg);
        } else {
            log.info(msg);
        }
        // Forward to renderer for debug panel
        safeSendToRenderer('native-sender-log', payload);
    }

    function createNativeSenderInitError(code, message, details = {}) {
        return {
            code,
            message,
            ...details
        };
    }

    function markNativeSenderInitFailure(code, message, details = {}) {
        nativeSenderLastInitError = createNativeSenderInitError(code, message, details);
        log.error(`[NativeSender] Failed to initialize native sender: ${message}`);
        safeSendToRenderer('native-sender-error', nativeSenderLastInitError);
        return nativeSenderLastInitError;
    }
    function createNativeSenderInitAttempt(ownerWebContentsId) {
        const attempt = {
            id: ++nativeSenderInitAttemptSeq,
            ownerWebContentsId,
            rendererGeneration: nativeSenderRendererGeneration,
            proc: null,
            settled: false,
            timeout: null,
            resolve: null,
            promise: null
        };
        attempt.promise = new Promise((resolve) => {
            attempt.resolve = resolve;
        });
        nativeSenderInitAttempt = attempt;
        return attempt;
    }
    function isCurrentNativeSenderInitAttempt(attempt) {
        return nativeSenderInitAttempt === attempt
            && !attempt.settled
            && attempt.rendererGeneration === nativeSenderRendererGeneration;
    }


    function settleNativeSenderInitAttempt(attempt, result) {
        if (!attempt || attempt.settled) {
            return false;
        }
        attempt.settled = true;
        if (attempt.timeout) {
            clearTimeout(attempt.timeout);
            attempt.timeout = null;
        }
        if (nativeSenderInitAttempt === attempt) {
            nativeSenderInitAttempt = null;
        }
        attempt.resolve(result);
        return true;
    }

    function cancelNativeSenderInitAttempt(reason, proc = null) {
        const attempt = nativeSenderInitAttempt;
        if (!attempt || (proc && attempt.proc !== proc)) {
            return false;
        }
        return settleNativeSenderInitAttempt(attempt, {
            success: false,
            code: 'INIT_CANCELLED',
            error: `Native sender initialization cancelled: ${reason}`
        });
    }

    function readInheritedNativeSenderEnvValue(key) {
        if (process.platform !== 'win32') {
            return process.env[key];
        }
        const matchingKey = Object.keys(process.env).find(
            (candidate) => candidate.toLowerCase() === key.toLowerCase()
        );
        return matchingKey ? process.env[matchingKey] : undefined;
    }

    function resolveNativeSenderLaunchForCurrentApp() {
        const fs = require('fs');
        const { execSync } = childProcess;
        return resolveNativeSenderLaunch({
            isPackaged: app.isPackaged,
            platform: process.platform,
            resourcesPath: process.resourcesPath,
            appRoot: appRootDir,
            env: process.env,
            fs,
            execSync
        });
    }

    function createNativeSenderProcessEnv() {
        const inherited = {};
        for (const key of NATIVE_SENDER_INHERITED_ENV_KEYS) {
            const value = readInheritedNativeSenderEnvValue(key);
            if (typeof value === 'string' && value.length > 0) {
                inherited[key] = value;
            }
        }
        return {
            ...inherited,
            SPEAKEASY_IS_PACKAGED: app.isPackaged ? '1' : '0',
            SPEAKEASY_RESOURCES_PATH: process.resourcesPath || '',
            SPEAKEASY_APP_ROOT: appRootDir,
            // The capture addon's file logger writes cwd-relative without this,
            // which is unwritable (Program Files) in packaged builds.
            SPEAKEASY_NATIVE_LOG_DIR: app.getPath('logs')
        };
    }

    /**
     * Initialize the native MediaSoup sender as a child process.
     * The sender runs outside Electron to avoid the Crashpad conflict between
     * libwebrtc and Electron. On Windows the launch is the dedicated
     * speakeasy-native-sender.exe; on Linux it is the bundled/system Node runtime
     * running the sender utility script.
     */
    function initializeNativeSenderProcess() {
        if (nativeSenderProc) {
            log.debug('[NativeSender] Process already exists');
            return;
        }

        log.debug('[NativeSender] Initializing native sender child process...');
        nativeSenderExpectedExitReason = null;

        const { spawn } = childProcess;

        const launch = resolveNativeSenderLaunchForCurrentApp();
        if (!launch.ok) {
            markNativeSenderInitFailure(launch.code, launch.message, {
                executablePath: launch.executablePath || null,
                nodePath: launch.nodePath || null,
                utilityScript: launch.utilityScript || null
            });
            return;
        }
        log.info(`[NativeSender] Launching ${launch.source}: ${launch.command}${launch.args.length ? ` ${launch.args.join(' ')}` : ''}`);

        // Spawn as child process with IPC. The close event is the sole terminal
        // owner because Node may emit error -> close without an exit event.
        const processEnv = createNativeSenderProcessEnv();
        const spawnedNativeSenderProc = spawn(launch.command, launch.args, {
            env: processEnv,
            stdio: ['pipe', 'pipe', 'pipe', 'ipc', 'overlapped'],
            serialization: 'json'
        });
        nativeSenderProc = spawnedNativeSenderProc;
        if (Number.isInteger(spawnedNativeSenderProc.pid)) {
            processQos.registerPid(spawnedNativeSenderProc.pid, 'native-sender');
        }
        let resolveTerminal;
        let resolveExitDispatch;
        const terminalState = {
            exitDispatch: new Promise((resolve) => { resolveExitDispatch = resolve; }),
            resolveExitDispatch: () => resolveExitDispatch(),
            closed: false,
            spawned: false,
            stderrTail: [],
            stderrRemainder: '',
            logRemainder: '',
            lastCompletedStopStage: null,
            forceKillTimeout: null,
            rendererGeneration: nativeSenderRendererGeneration,
            ownerWebContentsId: nativeSenderInitAttempt?.ownerWebContentsId,
            promise: new Promise((resolve) => {
                resolveTerminal = resolve;
            }),
            resolve: (result) => resolveTerminal(result)
        };
        nativeSenderTerminalStateByProcess.set(spawnedNativeSenderProc, terminalState);
        nativeSenderLaunchContext = {
            command: launch.command,
            args: launch.args,
            source: launch.source
        };
        nativeSenderStderrTail.length = 0;

        // Compatibility shim: wrap postMessage to use send() for child_process
        spawnedNativeSenderProc.postMessage = (msg) => sendNativeSenderMessage(
            spawnedNativeSenderProc,
            msg,
            'child-process postMessage shim'
        );

        // Handle messages from sender process
        spawnedNativeSenderProc.on('message', (message) => {
            try {
                normalizeNativeSenderEvidenceMessage(message);
            } catch (error) {
                const originalType = message.type;
                const payload = message.payload;
                message.type = originalType === 'stats' ? 'statsReadFailed'
                    : originalType === 'captureStats' ? 'captureStatsReadFailed'
                    : originalType === 'capture-stopped' ? 'error' : 'rateControlEvidenceFinalizationFailed';
                message.payload = {
                    code: 'NATIVE_CAPTURE_BOUNDARY_INVALID',
                    message: error.message,
                    attemptId: payload?.attemptId,
                    terminalStats: originalType === 'rateControlEvidenceFinalizationFailed'
                        ? payload?.terminalStats : originalType === 'rateControlEvidenceFinalized' ? payload : null,
                    captureEnrichmentError: { code: 'NATIVE_CAPTURE_BOUNDARY_INVALID', message: error.message,
                        ...(originalType === 'rateControlEvidenceFinalizationFailed' ? { primaryError: payload.captureEnrichmentError } : {}) },
                    ...(originalType === 'rateControlEvidenceFinalizationFailed' ? {
                        code: payload.code,
                        message: payload.message
                    } : {}),
                    ...(originalType === 'capture-stopped' ? { command: 'stopCapture', captureStopSnapshot: payload?.captureStopSnapshot } : {})
                };
                return;
            }
            if (
                nativeSenderProc !== spawnedNativeSenderProc
                || terminalState.closed
                || terminalState.rendererGeneration !== nativeSenderRendererGeneration
            ) {
                return;
            }
            switch (message.type) {
                case 'processReady':
                    log.debug('[NativeSender] Process ready, initializing addon...');
                    syncNativeSenderPreviewRelayState();
                    sendNativeSenderMessage(spawnedNativeSenderProc, { type: 'initialize' }, 'initialize');
                    break;

                case 'ready':
                    isNativeSenderOnline = true;
                    log.info('[NativeSender] Native sender initialized and ready');
                    syncNativeSenderPreviewRelayState();
                    safeSendToRenderer('native-sender-ready');
                    const readyAttempt = nativeSenderInitAttempt;
                    if (
                        readyAttempt
                        && readyAttempt.proc === spawnedNativeSenderProc
                        && readyAttempt.rendererGeneration === nativeSenderRendererGeneration
                    ) {
                        settleNativeSenderInitAttempt(readyAttempt, { success: true });
                    }
                    break;

                case 'initFailed':
                    isNativeSenderOnline = false;
                    nativeSenderLastInitError = createNativeSenderInitError(
                        message.payload?.code || 'INIT_FAILED',
                        message.payload?.message || 'Native sender addon initialization failed',
                        message.payload || {}
                    );
                    log.error(`[NativeSender] Addon initialization failed: ${nativeSenderLastInitError.message}`);
                    safeSendToRenderer('native-sender-error', nativeSenderLastInitError);
                    const failedAttempt = nativeSenderInitAttempt;
                    if (failedAttempt?.proc === spawnedNativeSenderProc) {
                        settleNativeSenderInitAttempt(failedAttempt, {
                            success: false,
                            error: `Failed to initialize native sender: ${nativeSenderLastInitError.message}`,
                            code: nativeSenderLastInitError.code,
                            details: nativeSenderLastInitError
                        });
                    }
                    break;


                case 'error':
                    if (message.payload?.attemptId != null) {
                        if (!captureOperationCurrent(nativeSenderCaptureOperation) ||
                            message.payload.attemptId !== nativeSenderCaptureOperation.attemptId) break;
                        message.payload = { ...message.payload, operationId: nativeSenderCaptureOperation.operationId };
                    }
                    log.error('[NativeSender] Error:', message.payload);
                    if (!isNativeSenderOnline && message.payload?.code) {
                        nativeSenderLastInitError = createNativeSenderInitError(
                            message.payload.code,
                            message.payload.message || 'Native sender initialization error',
                            message.payload
                        );
                    }
                    safeSendToRenderer('native-sender-error', message.payload);
                    break;

                // Transport connect callback - renderer needs to send DTLS to server
                case 'transportConnect': {
                    log.debug('[NativeSender] Transport connect callback');
                    const connectRequestId = registerNativeSenderPendingSignaling('connect', message.payload.requestId);
                    safeSendToRenderer('native-sender-transportConnect', {
                        ...message.payload,
                        requestId: connectRequestId
                    });
                    break;
                }

                // Transport produce callback - renderer needs to get producer ID from server
                case 'transportProduce': {
                    log.debug('[NativeSender] Transport produce callback');
                    const produceKind = message.payload?.kind === 'audio' ? 'audio' : 'video';
                    const produceRequestId = registerNativeSenderPendingSignaling(`produce:${produceKind}`, message.payload.requestId);
                    safeSendToRenderer('native-sender-transportProduce', {
                        ...message.payload,
                        requestId: produceRequestId
                    });
                    break;
                }

                case 'deviceLoaded':
                    log.debug('[NativeSender] Device loaded');
                    safeSendToRenderer('native-sender-deviceLoaded', message.payload);
                    break;

                case 'transportCreated':
                    log.debug('[NativeSender] Transport created');
                    safeSendToRenderer('native-sender-transportCreated', message.payload);
                    break;

                case 'producerReady':
                    log.info('[NativeSender] Video producer ready:', message.payload);
                    safeSendToRenderer('native-sender-producerReady', message.payload);
                    break;

                case 'audioProducerReady':
                    log.info('[NativeSender] Audio producer ready:', message.payload);
                    safeSendToRenderer('native-sender-audioProducerReady', message.payload);
                    break;

                case 'paused':
                case 'resumed':
                    safeSendToRenderer(`native-sender-${message.type}`, message.payload);
                    break;

                case 'closed':
                    isNativeSenderOnline = false;
                    failAllNativeSenderPendingSignaling('native sender closed', { notifySender: false });
                    safeSendToRenderer('native-sender-closed', message.payload);
                    break;

                case 'stats':
                    safeSendToRenderer('native-sender-stats', message.payload);
                    break;

                case 'framePortReady':
                    log.debug('[NativeSender] Frame port ready');
                    safeSendToRenderer('native-sender-framePortReady');
                    break;

                case 'audioPortReady':
                    log.debug('[NativeSender] Audio port ready');
                    safeSendToRenderer('native-sender-audioPortReady');
                    break;

                case 'videoChannelReady':
                    log.debug('[NativeSender] Video channel ready');
                    safeSendToRenderer('native-sender-videoChannelReady', message.payload);
                    break;

                // Integrated capture messages
                case 'windowList':
                    log.debug('[NativeSender] Window list received');
                    safeSendToRenderer('native-sender-windowList', message.payload);
                    break;

                case 'capture-started':
                    if (!nativeSenderCaptureOperation || !captureOperationCurrent(nativeSenderCaptureOperation) ||
                        message.payload?.attemptId !== nativeSenderCaptureOperation.attemptId) break;
                    nativeSenderCaptureOperation.committed = true;
                    message.payload = { ...message.payload, operationId: nativeSenderCaptureOperation.operationId };
                    if (nativeSenderCaptureOperation.stopping) break;
                    nativeSenderLastCaptureStop = null;
                    log.info('[NativeSender] Integrated capture started');
                    safeSendToRenderer('native-sender-capture-started', message.payload);
                    break;

                case 'capture-stopped':
                    if (!nativeSenderCaptureOperation || !captureOperationCurrent(nativeSenderCaptureOperation) ||
                        message.payload?.attemptId !== nativeSenderCaptureOperation.attemptId) break;
                    message.payload = { ...message.payload, operationId: nativeSenderCaptureOperation.operationId };
                    nativeSenderLastCaptureStop = Object.freeze({
                        isCapturing: false,
                        attemptId: message.payload?.attemptId || null,
                        frameCount: Number(message.payload?.frameCount || 0),
                        audioCount: Number(message.payload?.audioCount || 0),
                        alreadyStopped: message.payload?.alreadyStopped === true,
                        reason: typeof message.payload?.reason === 'string' ? message.payload.reason : null
                    });
                    log.info('[NativeSender] Integrated capture stopped');
                    // Quit/suspend teardown stops the sender out from under a live
                    // share before any renderer stop intent exists; the flag lets
                    // _handleUnexpectedCaptureStop classify those stops as expected.
                    safeSendToRenderer('native-sender-capture-stopped', {
                        ...(message.payload || {}),
                        shutdownInitiated: getIsAppQuitting() || getIsSystemSuspending()
                    });
                    break;

                case 'capture-lifecycle':
                    if (!nativeSenderCaptureOperation || !captureOperationCurrent(nativeSenderCaptureOperation) ||
                        message.payload?.attemptId !== nativeSenderCaptureOperation.attemptId ||
                        (nativeSenderCaptureOperation.stopping && message.payload?.state !== 'ended')) break;
                    message.payload = { ...message.payload, operationId: nativeSenderCaptureOperation.operationId };
                    safeSendToRenderer('native-sender-capture-lifecycle', message.payload);
                    break;

                case 'capture-retirement-pending':
                    if (!nativeSenderCaptureOperation || !captureOperationCurrent(nativeSenderCaptureOperation) ||
                        message.payload?.attemptId !== nativeSenderCaptureOperation.attemptId ||
                        message.payload?.code !== 'NATIVE_CAPTURE_DEVICE_LOST') break;
                    requestNativeSenderShutdown('device-lost', spawnedNativeSenderProc);
                    break;

                case 'captureStats':
                    safeSendToRenderer('native-sender-captureStats', message.payload);
                    break;

                case 'portal-progress':
                    break;

                case 'keyframeRequest':
                    break;

                case 'keyframeObserved':
                    break;

                case 'capture-data':
                    // Forward capture data to renderer (for local preview)
                    safeSendToRenderer('capture-data', message.payload);
                    break;
            }
        });

        // Restart policy: the native sender owns a live SFU connection and
        // producer state, so main never blind-restarts it. The renderer is
        // notified and its next explicit init launches the replacement.
        // Close is the canonical terminal event: Node emits it after either a
        // successful spawn/exit sequence or a spawn error without exit.
        spawnedNativeSenderProc.on('close', (code, signal) => {
            if (terminalState.logRemainder) {
                log.error('[NativeSender] Log stream ended inside a record:', terminalState.logRemainder.slice(0, 256));
                terminalState.logRemainder = '';
            }
            if (terminalState.stderrRemainder) {
                recordNativeSenderStderr(terminalState.stderrRemainder);
                terminalState.stderrRemainder = '';
            }
            if (terminalState.closed) {
                return;
            }
            terminalState.closed = true;
            terminalState.resolveExitDispatch();
            if (Number.isInteger(spawnedNativeSenderProc.pid)) {
                processQos.unregisterPid(spawnedNativeSenderProc.pid);
            }
            if (terminalState.forceKillTimeout) {
                clearTimeout(terminalState.forceKillTimeout);
                terminalState.forceKillTimeout = null;
            }

            const isCurrentProcess = nativeSenderProc === spawnedNativeSenderProc;
            const expectedExitReason = isCurrentProcess ? nativeSenderExpectedExitReason : null;
            const expectedCleanExit = Boolean(expectedExitReason) && (
                code === 0 ||
                EXPECTED_NATIVE_SENDER_SHUTDOWN_SIGNALS.has(signal)
            );
            const wasOnline = isCurrentProcess && isNativeSenderOnline;

            if (isCurrentProcess) {
                nativeSenderExpectedExitReason = null;
                if (expectedCleanExit || getIsAppQuitting()) {
                    log.debug(`[NativeSender] Process closed cleanly with code ${code}, signal=${signal || 'none'}, reason=${expectedExitReason || 'app-quit'}`);
                } else {
                    const exitEvidence = {
                        exitCode: code,
                        signal: signal || null,
                        command: nativeSenderLaunchContext?.command || null,
                        source: nativeSenderLaunchContext?.source || null,
                        stderrTail: nativeSenderStderrTail.join('\n') || null
                    };
                    log.error(`[NativeSender] Process closed unexpectedly with code ${code}, signal=${signal || 'none'}`);
                    if (!wasOnline && !nativeSenderLastInitError) {
                        markNativeSenderInitFailure(
                            'SENDER_PROCESS_CLOSED_BEFORE_READY',
                            `native sender process closed before reporting ready (code=${code}, signal=${signal || 'none'})`,
                            exitEvidence
                        );
                    } else if (wasOnline) {
                        safeSendToRenderer('native-sender-error', {
                            code: 'PROCESS_CLOSED',
                            message: 'Native sender process closed',
                            ...exitEvidence
                        });
                    }
                }

                isNativeSenderOnline = false;
                nativeSenderProc = null;
                failAllNativeSenderPendingSignaling('native sender process closed', { notifySender: false });
            }

            const closedAttempt = nativeSenderInitAttempt;
            if (closedAttempt?.proc === spawnedNativeSenderProc) {
                if (expectedCleanExit || getIsAppQuitting()) {
                    cancelNativeSenderInitAttempt(
                        expectedExitReason || 'application shutdown',
                        spawnedNativeSenderProc
                    );
                } else {
                    const initError = nativeSenderLastInitError || createNativeSenderInitError(
                        'PROCESS_CLOSED',
                        'Native sender process closed before initialization completed',
                        { exitCode: code, signal: signal || null }
                    );
                    settleNativeSenderInitAttempt(closedAttempt, {
                        success: false,
                        error: `Failed to initialize native sender: ${initError.message}`,
                        code: initError.code,
                        details: initError
                    });
                }
            }
            terminalState.resolve({ code, signal: signal || null });
        });

        spawnedNativeSenderProc.on('spawn', () => {
            terminalState.spawned = true;
            log.debug('[NativeSender] Process spawned');
        });

        spawnedNativeSenderProc.on('error', (error) => {
            if (
                terminalState.spawned
                && isExpectedNativeSenderSendFailure(error)
                && (nativeSenderExpectedExitReason || !isNativeSenderOnline)
            ) {
                log.debug('[NativeSender] Ignored expected child-process IPC error during teardown:', error.message);
                return;
            }
            log.error('[NativeSender] Child process error:', error);
            if (!terminalState.spawned) {
                const initError = markNativeSenderInitFailure(
                    'SENDER_EXECUTABLE_SPAWN_FAILED',
                    `native sender process failed to launch: ${error?.message || String(error)}`,
                    {
                        errno: error?.code || null,
                        command: nativeSenderLaunchContext?.command || null,
                        source: nativeSenderLaunchContext?.source || null
                    }
                );
                const failedAttempt = nativeSenderInitAttempt;
                if (failedAttempt?.proc === spawnedNativeSenderProc) {
                    settleNativeSenderInitAttempt(failedAttempt, {
                        success: false,
                        error: `Failed to initialize native sender: ${initError.message}`,
                        code: initError.code,
                        details: initError
                    });
                }
                return;
            }
            safeSendToRenderer('native-sender-error', {
                code: error?.code || 'PROCESS_ERROR',
                message: error?.message || 'Native sender child process error'
            });
        });

        function recordNativeSenderStderr(value) {
            if (/^\[StopDiagnostic\] event=/u.test(value)) {
                forwardNativeSenderLogPayload({ level: 'debug', message: value });
                return;
            }
            const line = value.slice(-8192);
            if (/^\[NativeStopStage\] stage=[a-z-]+ phase=(?:enter|complete|pending) /u.test(line)) {
                log.debug(`[NativeSender stderr]: ${line}`);
                if (line.includes(' phase=complete ')) terminalState.lastCompletedStopStage = line;
            } else {
                log.error(`[NativeSender stderr]: ${line}`);
            }
            for (const tail of [terminalState.stderrTail, nativeSenderStderrTail]) {
                tail.push(line);
                if (tail.length > NATIVE_SENDER_STDERR_TAIL_MAX_LINES)
                    tail.splice(0, tail.length - NATIVE_SENDER_STDERR_TAIL_MAX_LINES);
            }
        }

        // Handle stderr
        if (spawnedNativeSenderProc.stderr) {
            spawnedNativeSenderProc.stderr.on('data', (data) => {
                terminalState.stderrRemainder += String(data);
                const lines = terminalState.stderrRemainder.split(/\r?\n/u);
                terminalState.stderrRemainder = lines.pop();
                for (const line of lines.filter(Boolean)) recordNativeSenderStderr(line);
                if (terminalState.stderrRemainder.length > 8192) {
                    recordNativeSenderStderr(terminalState.stderrRemainder);
                    terminalState.stderrRemainder = '';
                }
            });
        }

        // Handle stdout
        if (spawnedNativeSenderProc.stdout) {
            spawnedNativeSenderProc.stdout.on('data', (data) => {
                log.debug(`[NativeSender stdout]: ${data}`);
            });
        }
        const senderLogStream = spawnedNativeSenderProc.stdio[4];
        senderLogStream.setEncoding('utf8');
        senderLogStream.on('data', (chunk) => {
            const lines = `${terminalState.logRemainder}${chunk}`.split('\n');
            terminalState.logRemainder = lines.pop();
            if (nativeSenderProc !== spawnedNativeSenderProc || terminalState.closed
                || terminalState.rendererGeneration !== nativeSenderRendererGeneration) return;
            for (const line of lines) forwardNativeSenderLogPayload(JSON.parse(line));
        });
        return spawnedNativeSenderProc;
    }

    /**
     * Shutdown the native sender child process
     */
    function requestNativeSenderCaptureRetirement(record) {
        if (record.retirementPromise) return record.retirementPromise;
        record.stopping = true;
        record.cancelStart?.();
        const proc = record.proc;
        const attemptId = record.attemptId;
        record.retirementPromise = (async () => {
            const state = nativeSenderTerminalStateByProcess.get(proc);
            if (state.closed) return { status: 'failed', operationId: record.operationId, attemptId,
                error: 'Native sender retired during capture cleanup', retirementPending: false };
            if (!record.dispatched) return { status: 'alreadyStopped', operationId: record.operationId, attemptId, neverStarted: true };
            state.lastCompletedStopStage = null;
            log.info('[NativeSender] Stopping integrated capture');
            try {
                const result = await requestNativeSenderMutation(proc,
                    { type: 'stopCapture', payload: { attemptId } }, NATIVE_SENDER_CAPTURE_STOP_WAIT_MS,
                    'Capture stop acknowledgement timed out after 5000ms', (message) => {
                        if (message.payload?.attemptId !== attemptId) return null;
                        if (message.type === 'error' && message.payload.command === 'stopCapture') {
                            const error = new Error(message.payload.message);
                            error.code = message.payload.code;
                            error.nativeRetirement = message.payload.nativeRetirement;
                            return message.payload.nativeRetirement?.pending ? { publicError: error } : { error };
                        }
                        if (message.type !== 'capture-stopped') return null;
                        if (message.payload.neverStarted === true && !record.committed)
                            return { value: { status: 'alreadyStopped', attemptId, neverStarted: true } };
                        const captureStopSnapshot = message.payload.captureStopSnapshot;
                        if (!captureStopSnapshot || !Number.isSafeInteger(message.payload.captureSenderBeforeStopSequence) ||
                            message.payload.captureSenderBeforeStopSequence < 0 ||
                            !Number.isSafeInteger(captureStopSnapshot.bridgeOfferedSequence) ||
                            captureStopSnapshot.bridgeOfferedSequence !== captureStopSnapshot.bridgeCompletedSequence ||
                            !Array.isArray(captureStopSnapshot.branches) || !captureStopSnapshot.branches.every(isBridgeBranchSettled))
                            return { error: new Error('Native capture stop snapshot is invalid') };
                        return { value: { status: 'stopped', attemptId,
                            alreadyStopped: message.payload.alreadyStopped === true,
                            frameCount: Number(message.payload.frameCount), audioCount: Number(message.payload.audioCount),
                            captureStopSnapshot, captureSenderBeforeStopSequence: message.payload.captureSenderBeforeStopSequence
                        } };
                    }, (error, operation) => {
                        error.retirementPending = operation.pending;
                        error.retirementDiagnostics = nativeSenderStopDiagnostics(proc);
                        if (error.code === 'NATIVE_SENDER_CAPTURE_STOP_ACK_TIMEOUT')
                        log.error('[NativeSender] Capture retirement failed:', {
                            message: error.message, ...error.retirementDiagnostics
                        });
                    });
                return { ...result, operationId: record.operationId };
            } catch (error) {
                return { status: 'failed', operationId: record.operationId, attemptId,
                    error: error.message, code: error.code ?? 'NATIVE_CAPTURE_RETIREMENT_FAILED',
                    retirementPending: error.retirementPending === true,
                    retirementDiagnostics: error.retirementDiagnostics,
                    ...(error.nativeRetirement ? { nativeRetirement: error.nativeRetirement } : {})
                };
            }
        })();
        return record.retirementPromise;
    }

    function requestNativeSenderShutdown(reason, proc = nativeSenderProc) {
        if (!proc) return;
        const state = nativeSenderTerminalStateByProcess.get(proc);
        if (!state || state.closed) return;
        if (proc === nativeSenderProc) isNativeSenderOnline = false;
        if (proc === nativeSenderProc) markNativeSenderExpectedExit(reason || 'shutdown');
        const armForceKill = () => {
            if (state.closed || (!state.deviceLost && proc.killed) || state.forceKillTimeout) return;
            state.forceKillTimeout = setTimeout(async () => {
                try {
                    state.forceKillTimeout = null;
                    if (state.closed || (!state.deviceLost && proc.killed)) return;
                    if (!state.deviceLost) {
                    }
                    if (state.closed || (!state.deviceLost && proc.killed)) return;
                    log.warn('[NativeSender] Force killing process after retirement timeout');
                    try { proc.kill('SIGKILL'); }
                    catch (error) { log.warn('[NativeSender] Force kill failed:', error.message); }
                    if (state.deviceLost && !await waitForNativeSenderProcessClose(proc, NATIVE_SENDER_TERMINATION_WAIT_MS)) {
                        const error = new Error('Native sender process termination could not be confirmed');
                        error.code = 'NATIVE_SENDER_TERMINATION_UNCONFIRMED';
                        state.shutdownFailure = error;
                        log.error('[NativeSender] Owned shutdown failed:', error.message);
                    }
                } catch (error) {
                    state.shutdownFailure = error;
                    log.error('[NativeSender] Owned force-kill failed:', error.message);
                }
            }, 2000);
        };
        if (reason === 'device-lost' && !state.deviceLost) {
            state.deviceLost = true;
            if (state.forceKillTimeout) clearTimeout(state.forceKillTimeout);
            state.forceKillTimeout = null;
            armForceKill();
            state.resolveExitDispatch();
        }
        if (state.shutdownPromise) return state.shutdownPromise;
        state.shutdownPromise = (async () => {
            try {
                if (state.captureOperation) await requestNativeSenderCaptureRetirement(state.captureOperation);
                if (state.closed) {
                    if (state.shutdownFailure) throw state.shutdownFailure;
                    return;
                }
                log.debug('[NativeSender] Requesting shutdown:', reason);
                try {
                    sendNativeSenderMessage(proc, { type: 'exit' }, 'shutdown exit', { allowClosedChannel: true });
                } catch (error) {
                    log.warn('[NativeSender] Could not send exit message:', error.message);
                }
                armForceKill();
            } finally {
                state.resolveExitDispatch();
            }
            await state.promise;
            if (state.shutdownFailure) throw state.shutdownFailure;
        })();
        state.shutdownPromise.catch((error) => {
            state.shutdownFailure = error;
            log.error('[NativeSender] Owned shutdown failed:', error.message);
        });
        return state.shutdownPromise;
    }

    function waitForNativeSenderProcessClose(proc, timeoutMs) {
        if (!proc) {
            return Promise.resolve(true);
        }
        const terminalState = nativeSenderTerminalStateByProcess.get(proc);
        if (!terminalState) {
            throw new Error('Native sender process is not owned by this controller');
        }
        if (terminalState.closed) {
            return Promise.resolve(true);
        }
        return new Promise((resolve) => {
            const timeout = setTimeout(() => resolve(false), timeoutMs);
            terminalState.promise.then(() => {
                clearTimeout(timeout);
                resolve(true);
            });
        });
    }

    async function waitForNativeSenderExit(proc, timeoutMs) {
        await nativeSenderTerminalStateByProcess.get(proc).exitDispatch;
        return waitForNativeSenderProcessClose(proc, timeoutMs);
    }

    async function terminateNativeSenderProcess(proc) {
        const state = nativeSenderTerminalStateByProcess.get(proc);
        if (!state.deviceLost) {
        }
        if (!state.closed) {
            log.warn('[NativeSender] Force killing process after shutdown deadline');
            try { proc.kill('SIGKILL'); }
            catch (error) { log.warn('[NativeSender] Force kill failed:', error.message); }
        }
        if (await waitForNativeSenderProcessClose(proc, NATIVE_SENDER_TERMINATION_WAIT_MS)) return null;
        const error = new Error(`Native sender did not exit within ${NATIVE_SENDER_TERMINATION_WAIT_MS}ms of forced termination`);
        error.code = 'NATIVE_SENDER_TERMINATION_UNCONFIRMED';
        return error;
    }

    function nativeSenderCloseResult(proc, failures) {
        const processExited = !failures.some((error) => error.code === 'NATIVE_SENDER_TERMINATION_UNCONFIRMED')
            && (!proc || nativeSenderTerminalStateByProcess.get(proc).closed);
        return { success: failures.length === 0 && processExited, processExited,
            error: failures.length ? failures.map((error) => error.message).join('; ') : null,
            ...nativeSenderMutationFailureEvidence(failures) };
    }

    async function restartOfflineNativeSenderProcess(reason) {
        const proc = nativeSenderProc;
        if (!proc) {
            return true;
        }

        log.info(`[NativeSender] Restarting offline sender process before init, reason=${reason}`);
        requestNativeSenderShutdown(reason, proc);
        const closed = await waitForNativeSenderProcessClose(proc, NATIVE_SENDER_RESTART_EXIT_WAIT_MS);
        if (!closed && nativeSenderProc === proc) {
            log.warn(`[NativeSender] Sender process did not close within ${NATIVE_SENDER_RESTART_EXIT_WAIT_MS}ms during ${reason}`);
            return false;
        }
        return nativeSenderProc !== proc;
    }

    // ============================================================
    // Native Sender IPC Handlers
    // ============================================================

    const LINUX_REQUIRED_GSTREAMER_ELEMENTS = Object.freeze([
        ...linuxMediaDeps.runtimeRequired.gstreamerElements
    ]);
    let cachedLinuxMediaPreflight = null;

    function linuxCommandExists(command) {
        const { spawnSync } = childProcess;
        const result = spawnSync(command, ['--version'], {
            stdio: 'ignore',
            shell: false
        });
        return !result.error;
    }

    const linuxMediaDependencyContract = createLinuxMediaDependencyContract({
        runtimeRequired: linuxMediaDeps.runtimeRequired,
        commandExists: linuxCommandExists
    });

    function runLinuxMediaRuntimePreflight() {
        if (process.platform !== 'linux') {
            return { ok: true };
        }
        if (cachedLinuxMediaPreflight?.ok === true) {
            return cachedLinuxMediaPreflight;
        }

        const { spawnSync } = childProcess;
        const packageManager = linuxMediaDependencyContract.detectPackageManager();
        const installCommand = linuxMediaDependencyContract.createInstallCommand(packageManager);
        const installGuidance = linuxMediaDependencyContract.createInstallGuidance(packageManager);
        if (!linuxCommandExists('gst-inspect-1.0')) {
            return {
                ok: false,
                code: 'LINUX_MEDIA_DEPENDENCIES_MISSING',
                message: `gst-inspect-1.0 is not installed. ${installGuidance}`,
                installCommand,
                missingElements: LINUX_REQUIRED_GSTREAMER_ELEMENTS
            };
        }

        const missingElements = [];
        for (const elementName of LINUX_REQUIRED_GSTREAMER_ELEMENTS) {
            const result = spawnSync('gst-inspect-1.0', [elementName], {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe'],
                shell: false
            });
            if (result.status !== 0) {
                missingElements.push(elementName);
            }
        }

        if (missingElements.length === 0) {
            cachedLinuxMediaPreflight = { ok: true, missingElements: [], installCommand };
            return cachedLinuxMediaPreflight;
        }

        return {
            ok: false,
            code: 'LINUX_MEDIA_DEPENDENCIES_MISSING',
            message:
                `Missing required host GStreamer elements: ${missingElements.join(', ')}. ` +
                installGuidance,
            installCommand,
            missingElements
        };
    }

    function getNativeSenderAddonCandidates() {
        const platformAddonDir = process.platform === 'linux' ? 'linux-x64' : 'win32-x64';
        const packagedAddonCandidates = process.platform === 'linux'
            ? [
                path.join(process.resourcesPath, 'mediasoup_sender.node'),
                path.join(process.resourcesPath, 'native', 'mediasoup_sender', 'prebuilds', platformAddonDir, 'node.napi.node')
            ]
            : [
                path.join(process.resourcesPath, 'mediasoup_sender.node'),
                path.join(process.resourcesPath, 'native', 'mediasoup_sender', 'build', 'Release', 'Release', 'mediasoup_sender.node'),
                path.join(process.resourcesPath, 'native', 'mediasoup_sender', 'build', 'Release', 'mediasoup_sender.node'),
                path.join(process.resourcesPath, 'app.asar.unpacked', 'native', 'mediasoup_sender', 'build', 'Release', 'Release', 'mediasoup_sender.node'),
                path.join(process.resourcesPath, 'app.asar.unpacked', 'native', 'mediasoup_sender', 'build', 'Release', 'mediasoup_sender.node')
            ];
        const devAddonCandidates = process.platform === 'linux'
            ? [
                path.join(appRootDir, 'native', 'mediasoup_sender', 'build', 'linux', 'Release', 'mediasoup_sender.node'),
                path.join(appRootDir, 'native', 'mediasoup_sender', 'prebuilds', platformAddonDir, 'node.napi.node')
            ]
            : [
                path.join(appRootDir, 'native', 'mediasoup_sender', 'build', 'Release', 'Release', 'mediasoup_sender.node'),
                path.join(appRootDir, 'native', 'mediasoup_sender', 'build', 'Release', 'mediasoup_sender.node'),
                path.join(appRootDir, 'native', 'mediasoup_sender', 'prebuilds', platformAddonDir, 'node.napi.node')
            ];

        return app.isPackaged ? packagedAddonCandidates : devAddonCandidates;
    }

    function findNativeSenderAddonPath() {
        const fs = require('fs');
        return getNativeSenderAddonCandidates().find((candidate) => fs.existsSync(candidate)) || null;
    }

    function runNativeSenderLaunchProbe(launch) {
        const { spawnSync } = childProcess;
        const processEnv = createNativeSenderProcessEnv();
        const result = spawnSync(launch.command, [...launch.args, '--probe-native-sender'], {
            cwd: app.isPackaged ? process.resourcesPath : appRootDir,
            env: processEnv,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 10000,
            windowsHide: true
        });
        const stdout = typeof result.stdout === 'string' ? result.stdout.trim() : '';
        const stderr = typeof result.stderr === 'string' ? result.stderr.trim() : '';
        let probe = null;
        if (stdout) {
            const lastLine = stdout.split(/\r?\n/).filter(Boolean).at(-1);
            try {
                probe = JSON.parse(lastLine);
            } catch (error) {
                return {
                    ok: false,
                    code: 'NATIVE_SENDER_PROBE_INVALID_JSON',
                    message: `native sender probe returned invalid JSON: ${error.message}`,
                    stdout,
                    stderr
                };
            }
        }

        if (result.error) {
            return {
                ok: false,
                code: result.error.code || 'NATIVE_SENDER_PROBE_SPAWN_FAILED',
                message: result.error.message,
                stdout,
                stderr
            };
        }
        if (result.status !== 0 || !probe?.ok) {
            return {
                ok: false,
                code: probe?.code || 'NATIVE_SENDER_PROBE_FAILED',
                message: probe?.message || `native sender probe exited with status ${result.status}`,
                stdout,
                stderr
            };
        }

        return { ok: true, probe };
    }

    function computeNativeSenderAvailability() {
        const addonPath = findNativeSenderAddonPath();
        if (!addonPath) {
            return {
                ok: false,
                code: 'ADDON_NOT_FOUND',
                message: `native sender addon missing. Checked: ${getNativeSenderAddonCandidates().join(', ')}`,
                addonPath: null
            };
        }

        const linuxMediaPreflight = runLinuxMediaRuntimePreflight();
        if (!linuxMediaPreflight.ok) {
            return {
                ...linuxMediaPreflight,
                addonPath,
                command: null
            };
        }

        const launch = resolveNativeSenderLaunchForCurrentApp();
        if (!launch.ok) {
            return {
                ...launch,
                addonPath
            };
        }

        // Availability must prove the sender actually launches and initializes the
        // addon, not just that files exist on disk.
        const probe = runNativeSenderLaunchProbe(launch);
        if (!probe.ok) {
            return {
                ...probe,
                addonPath,
                command: launch.command,
                source: launch.source
            };
        }

        return {
            ok: true,
            addonPath,
            command: launch.command,
            source: launch.source,
            missingElements: process.platform === 'linux' ? [] : undefined,
            installCommand: process.platform === 'linux' ? linuxMediaPreflight.installCommand : undefined,
            probe: probe.probe
        };
    }

    // Check if native sender is available
    ipcMain.handle('native-sender-is-available', (event) => {
        if (!validateSender(event.senderFrame, 'native-sender-is-available')) {
            return {
                ok: false,
                code: 'UNAUTHORIZED',
                message: 'Unauthorized native sender availability request'
            };
        }
        if (!cachedNativeSenderAvailability) {
            cachedNativeSenderAvailability = computeNativeSenderAvailability();
            if (!cachedNativeSenderAvailability.ok) {
                log.error(`[NativeSender] Availability check failed: ${cachedNativeSenderAvailability.message}`);
                const failedAvailability = cachedNativeSenderAvailability;
                cachedNativeSenderAvailability = null;
                return failedAvailability;
            }
        }
        return cachedNativeSenderAvailability;
    });

    // Initialize native sender
    ipcMain.handle('native-sender-init', async (event) => {
        if (!validateSender(event.senderFrame, 'native-sender-init')) {
            return { success: false, error: 'Unauthorized', code: 'UNAUTHORIZED' };
        }

        const ownerWebContentsId = event.sender?.id;
        if (!Number.isInteger(ownerWebContentsId)) {
            return {
                success: false,
                error: 'Native sender initialization requires an owning webContents',
                code: 'INIT_OWNER_REQUIRED'
            };
        }
        if (nativeSenderProc && isNativeSenderOnline) {
            return { success: true };
        }
        if (nativeSenderInitAttempt) {
            if (
                nativeSenderInitAttempt.ownerWebContentsId === ownerWebContentsId
                && nativeSenderInitAttempt.rendererGeneration === nativeSenderRendererGeneration
            ) {
                return nativeSenderInitAttempt.promise;
            }
            return {
                success: false,
                error: 'Native sender initialization is owned by another renderer',
                code: 'INIT_ALREADY_OWNED'
            };
        }

        const attempt = createNativeSenderInitAttempt(ownerWebContentsId);
        void (async () => {
            try {
                nativeSenderLastInitError = null;
                if (nativeSenderProc && !isNativeSenderOnline) {
                    const restarted = await restartOfflineNativeSenderProcess('native-sender-restart-before-init');
                    if (!isCurrentNativeSenderInitAttempt(attempt)) {
                        return;
                    }
                    if (!restarted) {
                        settleNativeSenderInitAttempt(attempt, {
                            success: false,
                            error: 'Native sender restart timeout',
                            code: 'RESTART_TIMEOUT'
                        });
                        return;
                    }
                }

                nativeSenderExpectedExitReason = null;
                const proc = nativeSenderProc || initializeNativeSenderProcess();
                if (!isCurrentNativeSenderInitAttempt(attempt)) {
                    if (proc && nativeSenderProc === proc) {
                        requestNativeSenderShutdown('stale-native-sender-init-attempt');
                    }
                    return;
                }
                if (!proc) {
                    const initError = nativeSenderLastInitError || createNativeSenderInitError(
                        'SENDER_PROCESS_UNAVAILABLE',
                        'native sender process could not be created'
                    );
                    settleNativeSenderInitAttempt(attempt, {
                        success: false,
                        error: `Failed to initialize native sender: ${initError.message}`,
                        code: initError.code,
                        details: initError
                    });
                    return;
                }

                attempt.proc = proc;
                attempt.timeout = setTimeout(() => {
                    if (!isCurrentNativeSenderInitAttempt(attempt)) {
                        return;
                    }
                    const initError = createNativeSenderInitError(
                        'INIT_TIMEOUT',
                        'Native sender initialization timeout',
                        {
                            command: nativeSenderLaunchContext?.command || null,
                            source: nativeSenderLaunchContext?.source || null,
                            stderrTail: nativeSenderStderrTail.join('\n') || null
                        }
                    );
                    log.error('[NativeSender] Timeout waiting for process to be ready');
                    settleNativeSenderInitAttempt(attempt, {
                        success: false,
                        error: initError.message,
                        code: initError.code,
                        details: initError
                    });
                    requestNativeSenderShutdown('native-sender-init-timeout');
                }, NATIVE_SENDER_INIT_TIMEOUT_MS);
            } catch (error) {
                log.error('[NativeSender] Init error:', error);
                settleNativeSenderInitAttempt(attempt, {
                    success: false,
                    error: error.message,
                    code: error.code || 'INIT_FAILED'
                });
            }
        })();

        return attempt.promise;
    });

    // Close native sender
    ipcMain.handle('native-sender-close', async (event) => {
        if (!validateSender(event.senderFrame, 'native-sender-close')) return { success: false, processExited: false, error: 'Unauthorized', code: 'UNAUTHORIZED', terminalStats: null, captureEnrichmentError: null };
        cancelNativeSenderInitAttempt('native sender close requested', nativeSenderProc);
        const proc = nativeSenderProc;
        const captureRecord = nativeSenderTerminalStateByProcess.get(proc)?.captureOperation;
        if (captureRecord) await requestNativeSenderCaptureRetirement(captureRecord);
        const failures = await drainNativeSenderMutations(proc);
        const drainShutdownTimedOut = failures.some((error) => error.code === 'NATIVE_SENDER_SHUTDOWN_TIMEOUT');
        if (drainShutdownTimedOut) return nativeSenderCloseResult(proc, failures);
        if (proc && !nativeSenderTerminalStateByProcess.get(proc)?.closed) {
            if (proc === nativeSenderProc) markNativeSenderExpectedExit('native-sender-close');
            let finishCloseWrite;
            const closeWrite = new Promise((resolve) => {
                let settled = false;
                const handleClose = () => finishCloseWrite(new Error('Native sender closed before close write completion'));
                finishCloseWrite = (error) => {
                    if (settled) return;
                    settled = true;
                    proc.off('close', handleClose);
                    resolve(error);
                };
                proc.once('close', handleClose);
                try {
                    if (!nativeSenderProcessCanReceive(proc)) {
                        throw new Error('Native sender IPC channel closed during close');
                    }
                    if (typeof proc.send === 'function') {
                        proc.send({ type: 'close' }, (error) => finishCloseWrite(error || null));
                    } else if (sendNativeSenderMessage(proc, { type: 'close' }, 'renderer close', { allowClosedChannel: true })) {
                        finishCloseWrite(null);
                    } else {
                        finishCloseWrite(new Error('Native sender IPC channel closed during close'));
                    }
                } catch (error) {
                    finishCloseWrite(error);
                }
            });
            requestNativeSenderShutdown('native-sender-close', proc);
            if (!await waitForNativeSenderExit(proc, NATIVE_SENDER_CLOSE_WAIT_MS)) {
                failures.push(new Error('Native sender did not exit within 10000ms'));
                finishCloseWrite(new Error('Native sender close write did not settle before shutdown deadline'));
                const terminationFailure = await terminateNativeSenderProcess(proc);
                if (terminationFailure) failures.push(terminationFailure);
            } else {
                const terminal = await nativeSenderTerminalStateByProcess.get(proc).promise;
                if (terminal.code !== 0 && !EXPECTED_NATIVE_SENDER_SHUTDOWN_SIGNALS.has(terminal.signal)) {
                    failures.push(new Error(`Native sender shutdown failed (code=${terminal.code}, signal=${terminal.signal || 'none'})`));
                }
            }
            const closeWriteError = await closeWrite;
            if (closeWriteError) failures.push(closeWriteError);
        }
        return nativeSenderCloseResult(proc, failures);
    });

    // These caps mirror NativeSenderFacade.cpp's native JSON boundary limits.
    const MAX_NATIVE_SENDER_ROUTER_RTP_CAPABILITIES_JSON_BYTES = 512 * 1024;
    const MAX_NATIVE_SENDER_TRANSPORT_OPTIONS_JSON_BYTES = 256 * 1024;
    const MAX_NATIVE_SENDER_DTLS_PARAMETERS_JSON_BYTES = 64 * 1024;

    function isPlainObject(value) {
        return value !== null && typeof value === 'object' && !Array.isArray(value);
    }

    function requireBoundedString(value, label, maxLength) {
        if (typeof value !== 'string') {
            throw new Error(`${label} must be a string`);
        }

        if (value.length === 0 || value.length > maxLength) {
            throw new Error(`${label} must be between 1 and ${maxLength} characters`);
        }

        return value;
    }

    function validateNativeSenderConnectResult(payload) {
        return assertNativeMediaSignalingResult(payload, 'connectWebRtcTransport');
    }

    function validateNativeSenderProduceResult(payload) {
        return assertNativeMediaSignalingResult(payload, 'produce');
    }


    function validateNativeSenderRouterRtpCapabilities(payload) {
        if (!isPlainObject(payload)) {
            throw new Error('native sender router RTP capabilities must be a plain object');
        }

        const jsonBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
        if (jsonBytes > MAX_NATIVE_SENDER_ROUTER_RTP_CAPABILITIES_JSON_BYTES) {
            throw new Error(`native sender router RTP capabilities must not exceed ${MAX_NATIVE_SENDER_ROUTER_RTP_CAPABILITIES_JSON_BYTES} JSON bytes`);
        }

        if (!Array.isArray(payload.codecs)) {
            throw new Error('native sender router RTP capabilities must include a codecs array');
        }

        return payload;
    }

    function validateNativeSenderTransportOptions(payload) {
        if (!isPlainObject(payload)) {
            throw new Error('native sender transport options must be a plain object');
        }

        const jsonBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
        if (jsonBytes > MAX_NATIVE_SENDER_TRANSPORT_OPTIONS_JSON_BYTES) {
            throw new Error(`native sender transport options must not exceed ${MAX_NATIVE_SENDER_TRANSPORT_OPTIONS_JSON_BYTES} JSON bytes`);
        }

        requireBoundedString(payload.id, 'native sender transport id', 128);

        if (!isPlainObject(payload.iceParameters)) {
            throw new Error('native sender transport iceParameters must be a plain object');
        }

        if (!Array.isArray(payload.iceCandidates)) {
            throw new Error('native sender transport iceCandidates must be an array');
        }

        if (!isPlainObject(payload.dtlsParameters)) {
            throw new Error('native sender transport dtlsParameters must be a plain object');
        }

        const dtlsJsonBytes = Buffer.byteLength(JSON.stringify(payload.dtlsParameters), 'utf8');
        if (dtlsJsonBytes > MAX_NATIVE_SENDER_DTLS_PARAMETERS_JSON_BYTES) {
            throw new Error(`native sender transport dtlsParameters must not exceed ${MAX_NATIVE_SENDER_DTLS_PARAMETERS_JSON_BYTES} JSON bytes`);
        }

        return payload;
    }

    // Initialize device with router RTP capabilities
    ipcMain.handle('native-sender-init-device', async (event, routerRtpCapabilities) => {
        if (!validateSender(event.senderFrame, 'native-sender-init-device')) return { success: false, error: 'Unauthorized' };
        log.debug(`[NativeSender] initDevice called, routerRtpCapabilities: ${routerRtpCapabilities ? 'present' : 'missing'}`);

        const proc = nativeSenderProc;
        if (!proc || !isNativeSenderOnline) {
            return { success: false, error: 'Native sender not ready' };
        }

        let validatedRouterRtpCapabilities;
        try {
            validatedRouterRtpCapabilities = validateNativeSenderRouterRtpCapabilities(routerRtpCapabilities);
        } catch (error) {
            log.error('[NativeSender] initDevice: invalid routerRtpCapabilities:', error);
            return { success: false, error: error.message };
        }

        log.debug(`[NativeSender] initDevice: Sending to subprocess, keys: ${Object.keys(validatedRouterRtpCapabilities).join(', ')}`);

        return new Promise((resolve) => {
            let settled = false;
            const timeout = setTimeout(() => {
                finish({ success: false, error: 'Device init timeout' });
            }, 10000);

            const finish = (result) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timeout);
                proc.off('message', handler);
                proc.off('exit', handleExit);
                resolve(result);
            };
            const handler = (message) => {
                if (message.type === 'deviceLoaded') {
                    finish({ success: message.payload?.success ?? true });
                } else if (message.type === 'error') {
                    finish({ success: false, error: message.payload?.message });
                }
            };

            const handleExit = () => {
                finish({ success: false, error: 'Native sender exited during device init' });
            };

            proc.on('message', handler);
            proc.once('exit', handleExit);
            try {
                sendNativeSenderMessage(proc, {
                    type: 'initDevice',
                    payload: { routerRtpCapabilities: validatedRouterRtpCapabilities }
                }, 'device init');
            } catch (error) {
                finish({ success: false, error: `Native sender rejected device init: ${error.message}` });
            }
        });
    });

    // Create send transport
    ipcMain.handle('native-sender-create-transport', async (event, transportOptions) => {
        if (!validateSender(event.senderFrame, 'native-sender-create-transport')) return { success: false, error: 'Unauthorized' };
        const proc = nativeSenderProc;
        if (!proc || !isNativeSenderOnline) {
            return { success: false, error: 'Native sender not ready' };
        }

        let validatedTransportOptions;
        try {
            validatedTransportOptions = validateNativeSenderTransportOptions(transportOptions);
        } catch (error) {
            log.error('[NativeSender] createSendTransport: invalid transportOptions:', error);
            return { success: false, error: error.message };
        }

        return new Promise((resolve) => {
            let settled = false;
            const timeout = setTimeout(() => {
                finish({ success: false, error: 'Transport creation timeout' });
            }, 10000);

            const finish = (result) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timeout);
                proc.off('message', handler);
                proc.off('exit', handleExit);
                resolve(result);
            };
            const handler = (message) => {
                if (message.type === 'transportCreated') {
                    finish({ success: message.payload?.success ?? true });
                } else if (message.type === 'error') {
                    finish({ success: false, error: message.payload?.message });
                }
            };

            const handleExit = () => {
                finish({ success: false, error: 'Native sender exited during transport creation' });
            };

            proc.on('message', handler);
            proc.once('exit', handleExit);
            try {
                sendNativeSenderMessage(proc, {
                    type: 'createSendTransport',
                    payload: validatedTransportOptions
                }, 'transport creation');
            } catch (error) {
                finish({ success: false, error: `Native sender rejected transport creation: ${error.message}` });
            }
        });
    });

    // Start producing video
    ipcMain.handle('native-sender-produce', async (event, request) => {
        if (!validateSender(event.senderFrame, 'native-sender-produce')) {
            return { success: false, error: 'Unauthorized' };
        }
        if (!nativeSenderProc || !isNativeSenderOnline) {
            return { success: false, error: 'Native sender not ready' };
        }

        const validatedRequest = validateNativeSenderVideoProduceRequest(request);
        try {
            sendNativeSenderMessage(nativeSenderProc, {
                type: 'produceVideo',
                payload: {
                    appData: validatedRequest.appData,
                    mediaEncryptionContext: validatedRequest.mediaEncryptionContext,
                    ...validatedRequest.encodingOptions
                }
            }, 'video produce');
        } catch (error) {
            return { success: false, error: `Native sender rejected video produce: ${error.message}` };
        }

        return { success: true };
    });

    // Response from renderer after connect signaling completes
    ipcMain.on('native-sender-connect-result', (event, rawResult) => {
        if (!validateSender(event.senderFrame, 'native-sender-connect-result')) return;
        if (nativeSenderProc) {
            try {
                const result = validateNativeSenderConnectResult(rawResult);
                const { requestId } = result;
                if (!settleNativeSenderPendingSignaling('connect', requestId)) {
                    return;
                }
                sendNativeSenderMessage(nativeSenderProc, {
                    type: 'connectTransportResult',
                    payload: result
                }, 'transport connect result');
            } catch (error) {
                log.warn('[NativeSender] Rejected connect result payload:', error.message);
            }
        }
    });

    // Response from renderer after produce signaling completes
    ipcMain.on('native-sender-produce-result', (event, rawResult) => {
        if (!validateSender(event.senderFrame, 'native-sender-produce-result')) return;
        if (nativeSenderProc) {
            try {
                const result = validateNativeSenderProduceResult(rawResult);
                const { requestId } = result;
                if (!settleNativeSenderPendingSignaling(`produce:${result.kind}`, requestId)) {
                    return;
                }
                sendNativeSenderMessage(nativeSenderProc, {
                    type: 'produceResult',
                    payload: result
                }, 'produce result');
            } catch (error) {
                log.warn('[NativeSender] Rejected produce result payload:', error.message);
            }
        }
    });

    // Start producing audio
    ipcMain.handle('native-sender-produce-audio', async (event, request) => {
        if (!validateSender(event.senderFrame, 'native-sender-produce-audio')) {
            return { success: false, error: 'Unauthorized' };
        }
        if (!nativeSenderProc || !isNativeSenderOnline) {
            return { success: false, error: 'Native sender not ready' };
        }

        const validatedRequest = validateNativeSenderAudioProduceRequest(request);
        try {
            sendNativeSenderMessage(nativeSenderProc, {
                type: 'produceAudio',
                payload: validatedRequest
            }, 'audio produce');
        } catch (error) {
            return { success: false, error: `Native sender rejected audio produce: ${error.message}` };
        }

        return { success: true };
    });

    ipcMain.handle('native-sender-install-media-encryption-key', async (event, rawMediaEncryptionKey) => {
        if (!validateSender(event.senderFrame, 'native-sender-install-media-encryption-key')) {
            return { success: false, error: 'Unauthorized' };
        }
        if (!nativeSenderProc || !isNativeSenderOnline) {
            return { success: false, error: 'Native sender not ready' };
        }
        try {
            const mediaEncryptionKey = validateNativeSenderMediaKeyInstall(rawMediaEncryptionKey);
            const requestId = crypto.randomUUID();
            return await requestNativeSenderMutation(
                nativeSenderProc,
                { type: 'installMediaEncryptionKey', payload: { requestId, mediaEncryptionKey } },
                5000,
                'Media encryption key install timeout',
                (message) => {
                    if (message?.payload?.requestId !== requestId) return null;
                    if (message.type === 'mediaEncryptionKeyInstalled') return { value: { success: true } };
                    if (message.type === 'mediaEncryptionKeyInstallFailed') {
                        return { error: new Error(message.payload?.message || 'Media encryption key install failed') };
                    }
                    return null;
                }
            );
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    // Request keyframe
    ipcMain.on('native-sender-request-keyframe', (event) => {
        if (!validateSender(event.senderFrame, 'native-sender-request-keyframe')) return;
        if (nativeSenderProc) {
            try {
                sendNativeSenderMessage(nativeSenderProc, { type: 'requestKeyframe' }, 'keyframe request');
            } catch (error) {
                log.warn('[NativeSender] Keyframe request failed:', error.message);
            }
        }
    });

    // Pause producer
    ipcMain.on('native-sender-pause', (event) => {
        if (!validateSender(event.senderFrame, 'native-sender-pause')) return;
        if (nativeSenderProc) {
            try {
                sendNativeSenderMessage(nativeSenderProc, { type: 'pause' }, 'pause');
            } catch (error) {
                log.warn('[NativeSender] Pause request failed:', error.message);
            }
        }
    });

    // Resume producer
    ipcMain.on('native-sender-resume', (event) => {
        if (!validateSender(event.senderFrame, 'native-sender-resume')) return;
        if (nativeSenderProc) {
            try {
                sendNativeSenderMessage(nativeSenderProc, { type: 'resume' }, 'resume');
            } catch (error) {
                log.warn('[NativeSender] Resume request failed:', error.message);
            }
        }
    });

    ipcMain.handle('native-sender-get-capture-encoder-start', async function(event) {
        if (!validateSender(event.senderFrame, 'native-sender-get-capture-encoder-start')) throw new Error('Invalid native sender caller');
        if (arguments.length !== 1) throw new TypeError('Capture encoder start does not accept a payload');
        const state = await requestNativeSenderSnapshot('getCaptureEncoderStart', 'captureEncoderStart', 2000, undefined, 'captureEncoderStartFailed');
        if (Object.keys(state).sort().join(',') !== 'attemptId,captureEncoder' ||
            (state.attemptId !== null && typeof state.attemptId !== 'string') ||
            !state.captureEncoder || Object.keys(state.captureEncoder).sort().join(',') !== 'error,metrics' ||
            (state.captureEncoder.metrics !== null && (typeof state.captureEncoder.metrics !== 'object' || Object.keys(state.captureEncoder.metrics).sort().join(',') !== 'captureEncoderStart')) ||
            (state.captureEncoder.error !== null && (typeof state.captureEncoder.error !== 'object' || Object.keys(state.captureEncoder.error).sort().join(',') !== 'code,field,receipt' || typeof state.captureEncoder.error.field !== 'string')) ||
            (state.captureEncoder.error !== null && state.captureEncoder.metrics !== null)) throw new TypeError('Native capture encoder start is invalid');
        return state;
    });

    ipcMain.handle('native-sender-get-producer-start-state', async function(event) {
        if (!validateSender(event.senderFrame, 'native-sender-get-producer-start-state')) throw new Error('Invalid native sender caller');
        if (arguments.length !== 1) throw new TypeError('Producer start state does not accept a payload');
        const state = await requestNativeSenderSnapshot('getProducerStartState', 'producerStartState', 2000, undefined, 'producerStartStateFailed');
        if (Object.keys(state).sort().join(',') !== 'channelReady,producerGeneration' ||
            !Number.isSafeInteger(state.producerGeneration) || state.producerGeneration < 0 || typeof state.channelReady !== 'boolean') {
            throw new TypeError('Native producer start state is invalid');
        }
        return state;
    });

    // Get stats
    ipcMain.handle('native-sender-get-stats', async function(event, request) {
        if (!validateSender(event.senderFrame, 'native-sender-get-stats')) return '{}';
        const normalizedRequest = arguments.length > 1
            ? normalizeNativeSenderStatsRequest(request)
            : normalizeNativeSenderStatsRequest();
        const stats = normalizedRequest === undefined
            ? await requestNativeSenderStatsSnapshot(2000)
            : await requestNativeSenderStatsSnapshot(2000, normalizedRequest);
        return JSON.stringify(stats);
    });

    ipcMain.handle('native-sender-finalize-rate-control-evidence', async function(event) {
        if (!validateSender(event.senderFrame, 'native-sender-finalize-rate-control-evidence')) return '{}';
        if (arguments.length !== 1) {
            throw new TypeError('native-sender-finalize-rate-control-evidence does not accept a payload');
        }
        if (!nativeSenderProc || !isNativeSenderOnline) {
            return '{}';
        }
        try {
            const stats = await finalizeNativeSenderRateControlEvidence();
            return JSON.stringify(stats || {});
        } catch (error) {
            return JSON.stringify({
                nativeFinalizationFailure: {
                    code: error?.code || 'NATIVE_SENDER_FINALIZATION_FAILED',
                    message: error?.message || String(error),
                    terminalStats: error?.terminalStats ?? null,
                    captureEnrichmentError: error?.captureEnrichmentError ?? null
                }
            });
        }
    });

    // ============================================================
    // Integrated Capture IPC Handlers (capture + sender in same process)
    // ============================================================

    // List windows for capture via integrated sender
    ipcMain.handle('native-sender-list-windows', async (event) => {
        if (!validateSender(event.senderFrame, 'native-sender-list-windows')) return [];
        const proc = nativeSenderProc;
        if (!proc || !isNativeSenderOnline) {
            log.warn('[NativeSender] Cannot list windows - sender not ready');
            return [];
        }

        return new Promise((resolve) => {
            let settled = false;
            const timeout = setTimeout(() => {
                finish([]);
            }, 3000);

            const finish = (result) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timeout);
                proc.off('message', handler);
                proc.off('exit', handleExit);
                resolve(result);
            };

            const handler = (message) => {
                if (message.type === 'windowList') {
                    finish(message.payload?.windows || []);
                }
            };

            const handleExit = () => {
                finish([]);
            };

            proc.on('message', handler);
            proc.once('exit', handleExit);
            try {
                sendNativeSenderMessage(proc, { type: 'listWindows' }, 'window list', { allowClosedChannel: true });
            } catch (error) {
                log.debug('[NativeSender] Window list request failed because sender process rejected the request:', error.message);
                finish([]);
            }
        });
    });

    // Start integrated capture (capture + send in same process - no IPC for frames)
    ipcMain.handle('native-sender-start-capture', async (event, request) => {
        if (!validateSender(event.senderFrame, 'native-sender-start-capture')) throw new Error('Unauthorized');
        validateCaptureOperationRequest(request, ['operationId', 'captureRequest']);
        const proc = nativeSenderProc;
        if (!proc ||
            nativeSenderTerminalStateByProcess.get(proc)?.ownerWebContentsId !== event.sender?.id) {
            throw new Error('Native sender is not owned by this renderer');
        }
        if (!isNativeSenderOnline) {
            return { started: false, disposition: 'cancelled', operationId: request.operationId, attemptId: null };
        }
        if (nativeSenderCaptureOperation && captureOperationCurrent(nativeSenderCaptureOperation) &&
            !nativeSenderCaptureOperation.stopResult) {
            throw new Error('Native capture operation is not retired');
        }
        const record = {
            operationId: request.operationId, ownerWebContentsId: event.sender.id,
            rendererGeneration: nativeSenderRendererGeneration, proc, attemptId: null,
            committed: false, dispatched: false, stopping: false, stopPromise: null, stopResult: null,
            cancelStart: null
        };
        nativeSenderCaptureOperation = record;
        nativeSenderTerminalStateByProcess.get(proc).captureOperation = record;
        const captureRequest = boundaryValidators.validateNativeCaptureStartRequest(request.captureRequest);

        // The payload being well-shaped only proves the renderer can spell a
        // handle. Capture may only target an authority main itself enumerated
        // for this renderer (electron-main/captureSourceGrants.js).
        try {
            captureSourceGrants.assertCaptureRequestGranted(captureRequest);
        } catch (error) {
            log.warn('[NativeSender] Rejected capture start for an un-enumerated capture authority:', error.message);
            throw error;
        }

        const linuxMediaPreflight = runLinuxMediaRuntimePreflight();
        if (!linuxMediaPreflight.ok) {
            log.warn(`[NativeSender] Linux native capture dependency preflight failed: ${linuxMediaPreflight.message}`);
            safeSendToRenderer('native-sender-error', {
                operationId: record.operationId,
                code: linuxMediaPreflight.code,
                message: linuxMediaPreflight.message,
                missingElements: linuxMediaPreflight.missingElements,
                installCommand: linuxMediaPreflight.installCommand
            });
            return { started: false, error: { code: linuxMediaPreflight.code, message: linuxMediaPreflight.message, attemptId: null, startAttempts: [] } };
        }

        const displayAudioCapturePref = getPreference('features.displayAudioCaptureV2');
        const displayAudioCaptureV2 = isFeaturePreferenceEnabled(displayAudioCapturePref, true);
        if (!displayAudioCaptureV2 && captureRequest.audio.mode !== 'none') {
            log.warn('[NativeSender] Rejected capture start because display audio capture is disabled by preference');
            throw new Error('Display audio capture is disabled by preference');
        }
        if (!captureOperationCurrent(record) || record.stopping) {
            return { started: false, disposition: 'cancelled', operationId: record.operationId, attemptId: record.attemptId };
        }
        const attemptId = `capture-${++nativeSenderCaptureAttemptSeq}-${crypto.randomUUID()}`;
        record.attemptId = attemptId;
        nativeSenderLastCaptureStop = null;
        log.info(
            `[NativeSender] Starting integrated capture: backend=${captureRequest.source.backend}, ` +
            `type=${captureRequest.source.kind}, handle=${captureRequest.source.handle}, attemptId=${attemptId}`
        );
        return new Promise((resolve) => {
            const startTimeoutMs = captureRequest.source.backend === 'portal'
                ? NATIVE_SENDER_PORTAL_START_CAPTURE_TIMEOUT_MS
                : NATIVE_SENDER_START_CAPTURE_TIMEOUT_MS;
            let settled = false;
            let timeout = null;
            const finish = (result) => {
                if (settled) {
                    return;
                }
                settled = true;
                if (timeout) {
                    clearTimeout(timeout);
                }
                proc.off('message', handler);
                proc.off('exit', handleExit);
                resolve(result);
            };
            const finishFailed = (payload = {}) => {
                finish({
                    started: false,
                    error: {
                        code: payload.code || 'CAPTURE_START_FAILED',
                        message: typeof payload.message === 'string' && payload.message.trim()
                            ? payload.message : 'Native capture failed to start',
                        attemptId,
                        startAttempts: Array.isArray(payload.startAttempts) ? payload.startAttempts : []
                    }
                });
            };
            record.cancelStart = () => finish({ started: false, disposition: 'cancelled', operationId: record.operationId, attemptId });

            const handler = (message) => {
                if (!captureOperationCurrent(record)) return;
                if (message.type === 'capture-started') {
                    if (message.payload?.attemptId !== attemptId) {
                        log.warn(`[NativeSender] Ignoring capture-started for a different attempt (got=${message.payload?.attemptId || 'none'}, waiting=${attemptId})`);
                        return;
                    }
                    record.committed = true;
                    if (record.stopping) return;
                    finish({ started: true, operationId: record.operationId, attemptId });
                } else if (message.type === 'error' && message.payload?.attemptId === attemptId) {
                    finishFailed(message.payload);
                }
            };

            const handleExit = () => {
                finishFailed({ code: 'CAPTURE_START_PROCESS_EXITED', message: 'Native sender exited before capture startup completed' });
            };

            timeout = setTimeout(() => {
                log.warn(
                    `[NativeSender] Integrated capture start timed out after ${startTimeoutMs}ms ` +
                    `(backend=${captureRequest.source.backend}, attemptId=${attemptId}); cancelling the attempt`
                );
                record.stopping = true;
                finishFailed({ code: 'CAPTURE_START_TIMEOUT', message: `Native ${captureRequest.source.backend} capture start timed out after ${startTimeoutMs}ms` });
                requestNativeSenderCaptureRetirement(record);
            }, startTimeoutMs);

            proc.on('message', handler);
            proc.once('exit', handleExit);
            try {
                if (!captureOperationCurrent(record) || record.stopping) {
                    record.cancelStart();
                    return;
                }
                record.dispatched = true;
                sendNativeSenderMessage(proc, {
                    type: 'startCapture',
                    payload: { captureRequest, attemptId }
                }, 'integrated capture start');
            } catch (error) {
                log.debug('[NativeSender] Capture start skipped because sender process rejected the request:', error.message);
                finishFailed({ code: error.code, message: error.message });
            }
        });
    });

    // Stop integrated capture
    ipcMain.handle('native-sender-stop-capture', async (event, request) => {
        if (!validateSender(event.senderFrame, 'native-sender-stop-capture')) throw new Error('Unauthorized');
        validateCaptureOperationRequest(request, ['operationId', 'attemptId']);
        if (request.attemptId !== null && (typeof request.attemptId !== 'string' || !request.attemptId)) {
            throw new TypeError('Invalid native capture attempt');
        }
        const record = nativeSenderCaptureOperation;
        if (!record || record.rendererGeneration !== nativeSenderRendererGeneration || record.ownerWebContentsId !== event.sender?.id ||
            record.operationId !== request.operationId ||
            (request.attemptId !== null && request.attemptId !== record.attemptId)) {
            return { status: 'superseded', operationId: request.operationId, attemptId: request.attemptId };
        }
        if (record.stopPromise) return record.stopPromise;
        record.stopping = true;
        record.cancelStart?.();
        const proc = record.proc;
        const attemptId = record.attemptId;
        forwardNativeSenderLogPayload({ level: 'debug', message: requireStopDiagnosticRecord(`[StopDiagnostic] event=stop-request pid=${process.pid} nativePid=${proc?.pid ?? 'unavailable'} utcMs=${Date.now()} hrtimeNs=${process.hrtime.bigint()} operation=${encodeStopDiagnosticIdentity(record.operationId)} attempt=${encodeStopDiagnosticIdentity(attemptId)} phase=enter`) });
        record.stopPromise = (async () => {
            await drainNativeSenderMutations(proc);
            if (nativeSenderCaptureOperation !== record || record.rendererGeneration !== nativeSenderRendererGeneration) {
                return { status: 'superseded', operationId: record.operationId, attemptId };
            }
            const terminalState = nativeSenderTerminalStateByProcess.get(proc);
            if (terminalState?.closed || proc !== nativeSenderProc || !isNativeSenderOnline) {
                const terminal = terminalState?.closed ? await terminalState.promise : null;
                return {
                    status: 'failed', operationId: record.operationId, attemptId,
                    error: 'Native sender retired during capture cleanup',
                    processTerminal: terminal
                        ? { closed: true, exitCode: terminal.code, signal: terminal.signal }
                        : { closed: false, exitCode: null, signal: null }
                };
            }
            if (!record.dispatched) {
                return { status: 'alreadyStopped', operationId: record.operationId, attemptId, neverStarted: true };
            }
            return await requestNativeSenderCaptureRetirement(record);
        })();
        const result = await record.stopPromise;
        if (result.status === 'stopped' || result.status === 'alreadyStopped') record.stopResult = result;
        return result;
    });

    // Get capture stats
    ipcMain.handle('native-sender-get-capture-stats', async (event) => {
        if (!validateSender(event.senderFrame, 'native-sender-get-capture-stats')) return null;
        const proc = nativeSenderProc;
        if (!proc || !isNativeSenderOnline) {
            return nativeSenderLastCaptureStop;
        }

        const reqId = `getCaptureStats-${Date.now()}-${++nativeSenderRequestSeq}`;
        return new Promise((resolve, reject) => {
            let settled = false;
            const timeout = setTimeout(() => {
                finish(null);
            }, 2000);

            const finish = (result, error) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timeout);
                proc.off('message', handler);
                proc.off('exit', handleExit);
                if (error) reject(error);
                else resolve(result);
            };

            const handler = (message) => {
                if (message.id !== reqId) return;
                if (message.type === 'captureStatsReadFailed') {
                    const error = new Error(message.payload.message);
                    error.code = message.payload.code;
                    finish(null, error);
                } else if (message.type === 'captureStats') {
                    finish(message.payload);
                }
            };

            const handleExit = () => {
                finish(nativeSenderLastCaptureStop);
            };

            proc.on('message', handler);
            proc.once('exit', handleExit);
            try {
                sendNativeSenderMessage(proc, { type: 'getCaptureStats', id: reqId }, 'capture stats', { allowClosedChannel: true });
            } catch (error) {
                log.debug('[NativeSender] Capture stats request failed because sender process rejected the request:', error.message);
                finish(null, error);
            }
        });
    });

    ipcMain.on('native-sender-preview-relay', (event, payload) => {
        if (!validateSender(event.senderFrame, 'native-sender-preview-relay')) {
            return;
        }

        nativeSenderPreviewRelayEnabled = !!payload?.enabled;
        syncNativeSenderPreviewRelayState();
    });
    return Object.freeze({
        teardownForRendererLoss: teardownNativeSenderForRendererLoss,
        requestShutdown: requestNativeSenderShutdown,
        waitForProcessClose: waitForNativeSenderProcessClose,
        requestStatsSnapshot: requestNativeSenderStatsSnapshot,
        finalizeRateControlEvidenceSnapshot: finalizeNativeSenderRateControlEvidence,
        getProc: () => nativeSenderProc,
        isAppQuitTeardownDone: () => appQuitNativeSenderTeardownDone,
        markAppQuitTeardownDone: () => { appQuitNativeSenderTeardownDone = true; }
    });
}

module.exports = {
    createNativeSenderController,
};


const PTT_UTILITY_RESTART_BASE_DELAY_MS = 1000;
const PTT_UTILITY_RESTART_MAX_DELAY_MS = 8000;
const PTT_UTILITY_RESTART_MAX_CONSECUTIVE_FAILURES = 5;
const PTT_UTILITY_RESTART_STABLE_READY_MS = 30000;

function createUtilityProcessControllers({
    utilityProcess,
    app,
    path,
    appRootDir,
    log,
    captureLogger,
    safeSendToRenderer,
    getIsAppQuitting
}) {
    if (!utilityProcess || typeof utilityProcess.fork !== 'function') {
        throw new Error('[createUtilityProcessControllers] missing dependency: utilityProcess');
    }
    if (!app || typeof app.getPath !== 'function') {
        throw new Error('[createUtilityProcessControllers] missing dependency: app');
    }
    if (!path || typeof path.join !== 'function') {
        throw new Error('[createUtilityProcessControllers] missing dependency: path');
    }
    if (typeof appRootDir !== 'string' || !appRootDir) {
        throw new Error('[createUtilityProcessControllers] missing dependency: appRootDir');
    }
    if (!log || typeof log.debug !== 'function') {
        throw new Error('[createUtilityProcessControllers] missing dependency: log');
    }
    if (!captureLogger || typeof captureLogger.info !== 'function') {
        throw new Error('[createUtilityProcessControllers] missing dependency: captureLogger');
    }
    if (typeof safeSendToRenderer !== 'function') {
        throw new Error('[createUtilityProcessControllers] missing dependency: safeSendToRenderer');
    }
    if (typeof getIsAppQuitting !== 'function') {
        throw new Error('[createUtilityProcessControllers] missing dependency: getIsAppQuitting');
    }

    let captureUtilityProc;
    let captureOwner = null;
    let isUtilityProcOnline = false;
    let currentAddonLoggerConfig = null;
    let captureUtilityRequestSeq = 0;
    const pendingCaptureUtilityRequests = new Map();
    let pttUtilityProc = null;
    let isPttUtilityOnline = false;
    let pttUtilityRestartTimer = null;
    let pttUtilityStableTimer = null;
    let pttUtilityConsecutiveFailures = 0;
    let pttUtilityRestartCircuitOpen = false;
    let pttUtilityExpectedExitReason = null;
    let pttUtilityRequestSeq = 0;
    const pendingPttUtilityRequests = new Map();

    function waitForChildProcessReady(proc, isReady, timeoutMs, label) {
        return new Promise((resolve, reject) => {
            if (!proc) {
                reject(new Error(`${label} is not initialized`));
                return;
            }

            if (isReady()) {
                resolve(proc);
                return;
            }

            const interval = setInterval(() => {
                if (!isReady()) {
                    return;
                }
                cleanup();
                resolve(proc);
            }, 50);

            const timeout = setTimeout(() => {
                cleanup();
                reject(new Error(`${label} did not become ready in time`));
            }, timeoutMs);

            const handleSpawn = () => {
                if (!isReady()) {
                    return;
                }
                cleanup();
                resolve(proc);
            };

            const handleExit = (code) => {
                cleanup();
                reject(new Error(`${label} exited before becoming ready (code ${code})`));
            };

            const cleanup = () => {
                clearTimeout(timeout);
                clearInterval(interval);
                proc.removeListener('spawn', handleSpawn);
                proc.removeListener('exit', handleExit);
            };

            proc.on('spawn', handleSpawn);
            proc.on('exit', handleExit);
        });
    }

    function captureFailure(code, message, owner = null) {
        const error = new Error(message);
        error.code = code;
        if (owner) error.owner = owner;
        return error;
    }

    function captureFailureResult(error) {
        return { success: false, code: error.code, error: error.message };
    }

    function settleCaptureReadiness(owner, error = null) {
        if (owner.readinessSettled) return;
        owner.readinessSettled = true;
        clearTimeout(owner.readyTimer);
        if (error) {
            owner.startupFailure = error;
            owner.rejectReady(error);
        } else {
            owner.resolveReady(owner.proc);
        }
    }

    function ensureCaptureUtilityProcess(timeoutMs = 15000) {
        if (!captureOwner) {
            try {
                initializeCaptureUtilityProcess(timeoutMs);
            } catch (error) {
                return Promise.reject(error);
            }
        }
        const owner = captureOwner;
        if (owner.retiring) {
            return Promise.reject(owner.startupFailure || captureFailure(
                'capture-utility-unavailable', 'Capture utility process is retiring', owner
            ));
        }
        return owner.readyPromise;
    }

    async function ensurePttUtilityProcess(timeoutMs = 15000) {
        if (!pttUtilityProc && pttUtilityRestartCircuitOpen) {
            log.debug('[PushToTalk] Explicit request reopening the exhausted PTT restart circuit');
            pttUtilityRestartCircuitOpen = false;
            pttUtilityConsecutiveFailures = 0;
        }
        if (!pttUtilityProc && pttUtilityRestartTimer) {
            const error = new Error('Push-to-talk utility restart backoff is active');
            error.code = 'PTT_RESTART_BACKOFF';
            throw error;
        }
        if (!pttUtilityProc) {
            initializePttUtilityProcess();
        }

        const proc = pttUtilityProc;
        return await waitForChildProcessReady(
            proc,
            () => pttUtilityProc === proc && isPttUtilityOnline,
            timeoutMs,
            'PTT utility process'
        );
    }

    function createPttIpcFailure(error, fallbackCode = 'PTT_NATIVE_OPERATION_FAILED') {
        const code = typeof error?.code === 'string' && error.code.startsWith('PTT_')
            ? error.code
            : fallbackCode;
        return {
            success: false,
            code,
            error: error?.message || String(error || 'Push-to-talk native operation failed')
        };
    }

    function settlePttUtilityRequest(requestId, result) {
        const pending = pendingPttUtilityRequests.get(requestId);
        if (!pending) {
            return;
        }

        clearTimeout(pending.timeout);
        pendingPttUtilityRequests.delete(requestId);
        pending.resolve(result);
    }

    function rejectPendingPttUtilityRequests(error) {
        for (const [requestId, pending] of pendingPttUtilityRequests.entries()) {
            clearTimeout(pending.timeout);
            pending.resolve(createPttIpcFailure(error, error?.code || 'PTT_NATIVE_OPERATION_FAILED'));
            pendingPttUtilityRequests.delete(requestId);
        }
    }

    function settleCaptureUtilityRequest(requestId, result) {
        const pending = pendingCaptureUtilityRequests.get(requestId);
        if (!pending) {
            return;
        }

        clearTimeout(pending.timeout);
        pendingCaptureUtilityRequests.delete(requestId);
        pending.resolve(result);
    }

    function rejectPendingCaptureUtilityRequests(owner, error) {
        for (const [requestId, pending] of pendingCaptureUtilityRequests.entries()) {
            if (pending.owner === owner) {
                settleCaptureUtilityRequest(requestId, captureFailureResult(error));
            }
        }
    }

    function dispatchCaptureUtilityRequest(requestId, pending) {
        const owner = pending.owner;
        if (captureOwner !== owner || owner.retiring || !owner.ready) return;
        pending.timeout = setTimeout(() => {
            log.debug(`[Capture] Utility request ${pending.type} (requestId=${requestId}) timed out after ${pending.timeoutMs}ms`);
            settleCaptureUtilityRequest(requestId, captureFailureResult(captureFailure(
                'capture-utility-request-timeout',
                `Capture utility did not respond to ${pending.type} (requestId=${requestId}) within ${pending.timeoutMs}ms`
            )));
        }, pending.timeoutMs);
        try {
            owner.proc.postMessage({ ...pending.payload, type: pending.type, requestId });
        } catch (error) {
            settleCaptureUtilityRequest(requestId, captureFailureResult(captureFailure(
                'capture-utility-unavailable', error.message
            )));
        }
    }

    // Correlated request to the capture utility process. Resolves the utility's
    // 'capture-response' envelope for this exact requestId; the timeout is a
    // last-resort backstop whose failure names the requestId. Callers map the
    // resolved { success, payload, error } to their IPC return shape.
    function sendCaptureUtilityRequest(proc, type, payload = {}, timeoutMs = 15000) {
        const owner = captureOwner;
        if (!owner || owner.proc !== proc || owner.retiring) {
            return Promise.resolve(captureFailureResult(captureFailure(
                'capture-utility-unavailable', 'Capture utility process is not available'
            )));
        }
        const requestId = `capture-${++captureUtilityRequestSeq}`;
        return new Promise((resolve) => {
            const pending = { owner, resolve, timeout: null, type, payload, timeoutMs };
            pendingCaptureUtilityRequests.set(requestId, pending);
            if (owner.ready) dispatchCaptureUtilityRequest(requestId, pending);
        });
    }

    function sendPttUtilityRequest(proc, type, payload = {}, timeoutMs = 5000) {
        if (!proc) {
            return Promise.resolve({
                success: false,
                code: 'PTT_SERVICE_UNAVAILABLE',
                error: 'Push-to-talk utility process is not available'
            });
        }

        const requestId = `ptt-${++pttUtilityRequestSeq}`;
        return new Promise((resolve) => {
            const timeout = setTimeout(() => {
                pendingPttUtilityRequests.delete(requestId);
                resolve({
                    success: false,
                    code: 'PTT_REQUEST_TIMEOUT',
                    error: `Push-to-talk utility did not respond to ${type} within ${timeoutMs}ms`
                });
            }, timeoutMs);

            pendingPttUtilityRequests.set(requestId, { resolve, timeout });

            try {
                proc.postMessage({
                    type,
                    requestId,
                    ...payload
                });
            } catch (error) {
                clearTimeout(timeout);
                pendingPttUtilityRequests.delete(requestId);
                resolve(createPttIpcFailure(error, 'PTT_SERVICE_UNAVAILABLE'));
            }
        });
    }

    function clearPttUtilityRestartTimer() {
        if (!pttUtilityRestartTimer) {
            return;
        }
        clearTimeout(pttUtilityRestartTimer);
        pttUtilityRestartTimer = null;
    }

    function clearPttUtilityStableTimer() {
        if (!pttUtilityStableTimer) {
            return;
        }
        clearTimeout(pttUtilityStableTimer);
        pttUtilityStableTimer = null;
    }

    function armPttUtilityStableTimer(proc) {
        clearPttUtilityStableTimer();
        pttUtilityStableTimer = setTimeout(() => {
            pttUtilityStableTimer = null;
            if (pttUtilityProc !== proc || !isPttUtilityOnline) {
                return;
            }
            pttUtilityConsecutiveFailures = 0;
            log.debug('[PushToTalk] PTT utility remained ready; restart failure count reset');
        }, PTT_UTILITY_RESTART_STABLE_READY_MS);
    }

    function configurePttAddonLogger(proc) {
        if (!currentAddonLoggerConfig) {
            return;
        }
        sendPttUtilityRequest(proc, 'configure-addon-logger', {
            config: currentAddonLoggerConfig
        }).then((result) => {
            if (!result.success) {
                log.warn('[PushToTalk] Failed to configure PTT addon logger:', result.error);
            }
        });
    }

    function notifyPttWorkerUnavailable(code, reason, lastExitCode = null) {
        safeSendToRenderer('ptt-worker-unavailable', Object.freeze({
            code,
            reason,
            attempts: pttUtilityConsecutiveFailures,
            lastExitCode
        }));
    }

    function schedulePttUtilityRestart(lastExitCode) {
        if (pttUtilityConsecutiveFailures >= PTT_UTILITY_RESTART_MAX_CONSECUTIVE_FAILURES) {
            pttUtilityRestartCircuitOpen = true;
            log.error(
                `[PushToTalk] PTT utility restart limit reached after ${pttUtilityConsecutiveFailures} consecutive failures`
            );
            notifyPttWorkerUnavailable('PTT_SERVICE_UNAVAILABLE', 'restart-exhausted', lastExitCode);
            return;
        }

        const delayMs = Math.min(
            PTT_UTILITY_RESTART_BASE_DELAY_MS * (2 ** (pttUtilityConsecutiveFailures - 1)),
            PTT_UTILITY_RESTART_MAX_DELAY_MS
        );
        log.debug(
            `[PushToTalk] Scheduling PTT utility restart after failure ${pttUtilityConsecutiveFailures}`
            + `/${PTT_UTILITY_RESTART_MAX_CONSECUTIVE_FAILURES} in ${delayMs}ms`
        );
        clearPttUtilityRestartTimer();
        pttUtilityRestartTimer = setTimeout(() => {
            pttUtilityRestartTimer = null;
            initializePttUtilityProcess();
        }, delayMs);
    }

    function retireCaptureOwner(owner, reason, error) {
        if (owner.retiring) return;
        owner.retiring = true;
        const wasReady = owner.ready;
        owner.ready = false;
        isUtilityProcOnline = false;
        clearTimeout(owner.readyTimer);
        settleCaptureReadiness(owner, error);
        rejectPendingCaptureUtilityRequests(owner, error);
        try {
            if (wasReady) owner.proc.postMessage({ type: 'stopCapture', reason });
            owner.proc.postMessage({ type: 'exit', reason });
        } catch (sendError) {
            owner.retirementFailure = sendError;
            console.error('[Main] Failed to request capture utility shutdown:', sendError);
        }
        owner.killTimer = setTimeout(() => {
            if (captureOwner !== owner) return;
            try {
                if (owner.proc.kill() === false) {
                    throw new Error('Capture utility kill was refused');
                }
            } catch (killError) {
                owner.retirementFailure = killError;
                console.error('[Main] Failed to kill capture utility process:', killError);
            }
        }, 3000);
    }

    function requestCaptureUtilityShutdown(reason = 'app-quit') {
        if (!captureOwner) return;
        const owner = captureOwner;
        retireCaptureOwner(owner, reason, captureFailure(
            'capture-utility-unavailable', `Capture utility shutdown (${reason})`, owner
        ));
    }

    function requestPttUtilityShutdown(reason = 'app-quit') {
        clearPttUtilityRestartTimer();
        clearPttUtilityStableTimer();

        if (!pttUtilityProc) {
            return;
        }

        pttUtilityExpectedExitReason = reason;

        console.log(`[Main] Requesting PTT utility shutdown (${reason})`);

        try {
            pttUtilityProc.postMessage({ type: 'exit', reason });
        } catch (error) {
            console.error('[Main] Failed to request PTT utility shutdown:', error);
        }

        const procRef = pttUtilityProc;
        if (procRef && typeof procRef.kill === 'function') {
            const forceKillTimer = setTimeout(() => {
                if (pttUtilityProc === procRef) {
                    console.warn('[Main] Forcing PTT utility process to exit after timeout');
                    try {
                        procRef.kill();
                    } catch (killError) {
                        console.error('[Main] Failed to kill PTT utility process:', killError);
                    }
                }
            }, 3000);

            procRef.once('exit', () => {
                clearTimeout(forceKillTimer);
            });
        }
    }

    function initializeCaptureUtilityProcess(timeoutMs) {
        log.debug("Initializing capture utility process...");


        // Reuse the capture process when recreating the audio manager.
        // Resolve the utility process script path based on packaging state
        let utilityScript;
        if (!app.isPackaged) {
            // In dev mode, load from project directory
            utilityScript = path.join(appRootDir, 'capture-utility-process.js');
        } else {
            // In production, it's placed in the Resources folder
            utilityScript = path.join(process.resourcesPath, 'capture-utility-process.js');
        }

        // Spawn the utility process
        const newUtilityProc = utilityProcess.fork(utilityScript, [], {
            serviceName: 'CaptureAddon',
            stdio: 'pipe',
            env: {
                ...process.env,
                SPEAKEASY_NATIVE_LOG_DIR: app.getPath('logs')
            }
        });

        let resolveReady;
        let rejectReady;
        const readyPromise = new Promise((resolve, reject) => {
            resolveReady = resolve;
            rejectReady = reject;
        });
        readyPromise.catch(() => {});
        const owner = {
            proc: newUtilityProc, readyPromise, resolveReady, rejectReady,
            ready: false, retiring: false, readinessSettled: false,
            startupFailure: null, retirementFailure: null, killTimer: null,
            startedAt: performance.now(), readyTimer: null
        };
        owner.readyTimer = setTimeout(() => {
            retireCaptureOwner(owner, 'ready-timeout', captureFailure(
                'capture-utility-ready-timeout',
                `Capture utility process did not become ready within ${timeoutMs}ms`
            ));
        }, timeoutMs);

        // Handle messages from utility process
        const handleCaptureMessage = (message) => {
            if (captureOwner !== owner || owner.retiring) return;
            switch(message.type) {
                case 'ready':
                    if (owner.ready) break;
                    owner.ready = true;
                    isUtilityProcOnline = true;
                    settleCaptureReadiness(owner);
                    log.debug(`[Capture] Utility ready after ${Math.round(performance.now() - owner.startedAt)}ms`);
                    if (currentAddonLoggerConfig) {
                        newUtilityProc.postMessage({ type: 'configure-addon-logger', config: currentAddonLoggerConfig });
                    }
                    safeSendToRenderer('worker-ready');
                    safeSendToRenderer('utility-process-ready');
                    for (const [requestId, pending] of pendingCaptureUtilityRequests.entries()) {
                        if (pending.owner === owner && pending.timeout === null) {
                            dispatchCaptureUtilityRequest(requestId, pending);
                        }
                    }
                    break;
                case 'log': {
                    // Forward utility process logs to the renderer for display and also log to capture.log
                    const { level, message: msgArray } = message.payload;
                    const logMessage = msgArray.map(arg => {
                        if (arg instanceof Error) return arg.stack || arg.toString();
                        return (typeof arg === 'object' && arg !== null) ? JSON.stringify(arg, null, 2) : arg;
                    }).join(' ');

                    if (captureLogger[level]) {
                        captureLogger[level](logMessage);
                    } else {
                        captureLogger.info(logMessage);
                    }

                    safeSendToRenderer('worker-log', message.payload);
                    break;
                }
                case 'capture-response':
                    if (pendingCaptureUtilityRequests.get(message.requestId)?.owner !== owner) break;
                    settleCaptureUtilityRequest(message.requestId, message);
                    break;
                case 'capture-data':
                    // Consolidated message type for video/audio packets (WebCodecs
                    // preview path). Frame delivery to the native sender happens
                    // in-process via the native sink, never through main.
                    safeSendToRenderer('capture-data', message.payload);
                    break;
                case 'error':
                    console.error('[Main] Capture error:', message.error);
                    safeSendToRenderer('capture-error', message.error);
                    break;
                case 'captureStarted':
                    // Pass along success/failure information
                    if (message.success === false) {
                        console.error('[Main] Capture start failed:', message.error);
                        safeSendToRenderer('capture-error', message.error || 'Failed to start capture');
                    } else {
                        safeSendToRenderer('capture-started');
                    }
                    break;
                case 'captureStopped':
                    safeSendToRenderer('capture-stopped');
                    break;
                // Diagnostics messages from utility process
                case 'diagnostics-heartbeat':
                    safeSendToRenderer('diagnostics-heartbeat', message.payload);
                    break;
                case 'diagnostics-gap':
                    console.warn('[Main] Fragment gap detected:', message.payload);
                    safeSendToRenderer('diagnostics-gap', message.payload);
                    break;
                case 'diagnostics-stall':
                    console.error('[Main] Fragment stall detected:', message.payload);
                    safeSendToRenderer('diagnostics-stall', message.payload);
                    break;
                case 'diagnostics-threshold-violation':
                    console.warn('[Main] Threshold violation:', message.payload.issues?.map(i => `${i.metric}: ${i.value} (${i.status})`).join(', '));
                    safeSendToRenderer('diagnostics-threshold-violation', message.payload);
                    break;
                case 'capture-state-transition':
                    log.info('[CaptureStateMachineV2]', JSON.stringify(message.payload));
                    safeSendToRenderer('capture-state-transition', message.payload);
                    break;
            }
        };

        // Handle utility process exit
        // Restart policy: the capture utility owns live in-flight capture state a
        // blind restart cannot resume, so main notifies the renderer and lets it
        // drive recovery (stateless PTT auto-restarts; stateful capture/sender
        // processes are notify-only).
        const handleCaptureExit = (code) => {
            if (captureOwner !== owner) return;
            const expectedExit = owner.retiring || getIsAppQuitting();
            const error = owner.startupFailure || captureFailure(
                owner.ready ? 'capture-utility-unavailable' : 'capture-utility-exited-before-ready',
                `Capture utility process exited with code ${code}`
            );
            owner.retiring = true;
            owner.ready = false;
            isUtilityProcOnline = false;
            clearTimeout(owner.readyTimer);
            clearTimeout(owner.killTimer);
            settleCaptureReadiness(owner, error);
            rejectPendingCaptureUtilityRequests(owner, error);
            newUtilityProc.removeListener('message', handleCaptureMessage);
            newUtilityProc.removeListener('spawn', handleCaptureSpawn);
            newUtilityProc.removeListener('exit', handleCaptureExit);
            captureUtilityProc = null;
            captureOwner = null;
            if (!expectedExit) {
                safeSendToRenderer('capture-error', 'Capture process exited unexpectedly');
            }
        };
        const handleCaptureSpawn = () => {
            if (captureOwner === owner && !owner.retiring) {
                log.debug('[Capture] Utility process spawned');
            }
        };
        newUtilityProc.on('message', handleCaptureMessage);
        newUtilityProc.on('exit', handleCaptureExit);
        newUtilityProc.on('spawn', handleCaptureSpawn);

        captureOwner = owner;
              isUtilityProcOnline = false;
        captureUtilityProc = newUtilityProc;


        // Handle stderr/stdout for debugging
        if (newUtilityProc.stdout) {
            newUtilityProc.stdout.on('data', (data) => {
                console.log(`[UtilityProcess stdout]: ${data}`);
            });
        }

        if (newUtilityProc.stderr) {
            newUtilityProc.stderr.on('data', (data) => {
                console.error(`[UtilityProcess stderr]: ${data}`);
            });
        }
    }

    function initializePttUtilityProcess() {
        if (pttUtilityProc) {
            return;
        }
        if (pttUtilityRestartCircuitOpen) {
            return;
        }


        log.debug('[PushToTalk] Initializing dedicated PTT utility process...');

        let utilityScript;
        if (!app.isPackaged) {
            utilityScript = path.join(appRootDir, 'ptt-utility-process.js');
        } else {
            utilityScript = path.join(process.resourcesPath, 'ptt-utility-process.js');
        }

        const fs = require('fs');
        if (!fs.existsSync(utilityScript)) {
            log.warn('[PushToTalk] PTT utility process script not found at:', utilityScript);
            return;
        }

        const newPttProc = utilityProcess.fork(utilityScript, [], {
            serviceName: 'PushToTalk',
            stdio: 'pipe'
        });

        newPttProc.on('message', (message) => {
            switch (message.type) {
                case 'ptt-ready':
                    if (pttUtilityProc !== newPttProc) return;
                    isPttUtilityOnline = message.success === true;
                    if (message.success) {
                        safeSendToRenderer('ptt-worker-ready');
                        log.debug('[PushToTalk] PTT utility process ready:', message.addonPath || '');
                        armPttUtilityStableTimer(newPttProc);
                        configurePttAddonLogger(newPttProc);
                    } else {
                        clearPttUtilityStableTimer();
                        notifyPttWorkerUnavailable(message.code, 'native-load-failed');
                        log.warn('[PushToTalk] PTT utility ready with native addon failure:', message.code, message.error);
                    }
                    break;
                case 'ptt-response':
                    settlePttUtilityRequest(message.requestId, message);
                    break;
                case 'log': {
                    const { level, message: msgArray } = message.payload || {};
                    const logMessage = Array.isArray(msgArray)
                        ? msgArray.map((arg) => {
                            if (arg instanceof Error) return arg.stack || arg.toString();
                            return (typeof arg === 'object' && arg !== null) ? JSON.stringify(arg, null, 2) : arg;
                        }).join(' ')
                        : String(msgArray || '');
                    if (captureLogger[level]) {
                        captureLogger[level](`[PTTUtility] ${logMessage}`);
                    } else {
                        captureLogger.info(`[PTTUtility] ${logMessage}`);
                    }
                    break;
                }
                case 'keyEvent':
                    safeSendToRenderer('key-event', {
                        ...(message.payload || {}),
                        source: 'ptt-utility'
                    });
                    break;
                case 'error':
                    log.warn('[PushToTalk] PTT utility reported error:', message.code, message.error);
                    break;
                case 'ptt-status':
                case 'ptt-exiting':
                    break;
                default:
                    log.debug(`[PushToTalk] Unhandled PTT utility message type: ${message.type}`);
                    break;
            }
        });

        // Restart policy: stateless PTT uses capped exponential backoff and
        // resets its failure count only after a stable ready window. Stateful
        // capture/sender processes remain notify-only.
        newPttProc.on('exit', (code) => {
            console.log(`[PushToTalk] PTT utility process exited with code ${code}`);
            if (pttUtilityProc !== newPttProc) {
                return;
            }

            const expectedExitReason = pttUtilityExpectedExitReason;
            pttUtilityExpectedExitReason = null;
            clearPttUtilityStableTimer();
            isPttUtilityOnline = false;
            pttUtilityProc = null;
            rejectPendingPttUtilityRequests({
                code: 'PTT_SERVICE_UNAVAILABLE',
                message: `Push-to-talk utility process exited with code ${code}`
            });

            if (expectedExitReason || getIsAppQuitting()) {
                log.debug(
                    `[PushToTalk] PTT utility exited without restart`
                    + `${expectedExitReason ? ` (${expectedExitReason})` : ' (app quitting)'}`
                );
                return;
            }

            pttUtilityConsecutiveFailures += 1;
            notifyPttWorkerUnavailable('PTT_SERVICE_UNAVAILABLE', 'unexpected-exit', code);
            schedulePttUtilityRestart(code);
        });

        isPttUtilityOnline = false;
        pttUtilityProc = newPttProc;

        newPttProc.on('spawn', () => {
            if (pttUtilityProc !== newPttProc) return;
            log.debug('[PushToTalk] PTT utility process spawned');
        });

        if (newPttProc.stdout) {
            newPttProc.stdout.on('data', (data) => {
                console.log(`[PTTUtility stdout]: ${data}`);
            });
        }

        if (newPttProc.stderr) {
            newPttProc.stderr.on('data', (data) => {
                console.error(`[PTTUtility stderr]: ${data}`);
            });
        }
    }

    // One controller-lifetime desired addon logger config is fanned out to
    // both utility processes and replayed to every replacement.
    function configureAddonLogger(addonConfig) {
        currentAddonLoggerConfig = Object.freeze({ ...addonConfig });
        if (isUtilityProcOnline && captureUtilityProc) {
            captureUtilityProc.postMessage({
                type: 'configure-addon-logger',
                config: currentAddonLoggerConfig
            });
        }
        if (isPttUtilityOnline && pttUtilityProc) {
            configurePttAddonLogger(pttUtilityProc);
        }
    }

    return Object.freeze({
        ensureCaptureUtilityProcess,
        ensurePttUtilityProcess,
        sendCaptureUtilityRequest,
        sendPttUtilityRequest,
        requestCaptureUtilityShutdown,
        requestPttUtilityShutdown,
        createPttIpcFailure,
        configureAddonLogger,
        getCaptureUtilityProc: () => captureUtilityProc,
        getIsUtilityProcOnline: () => isUtilityProcOnline,
        getPttUtilityProc: () => pttUtilityProc,
        getIsPttUtilityOnline: () => isPttUtilityOnline
    });
}

module.exports = { createUtilityProcessControllers };

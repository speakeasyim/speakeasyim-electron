      const os = require('os');
const fs = require('fs');
const { pipeline } = require('stream/promises');
const electron = require('electron');

function createUtilityIpc({
    ipcMain,
    validateSender,
    createIpcSenderRejectedResult,
    log,
    getPreference,
    setPreference,
    persistRendererPreference,
    normalizeRendererPreferenceWrite,
    getClientV2CanonicalPreferencesForRenderer,
    getClientV2BootstrapSnapshot,
    createClientV2BootstrapError,
    collectStartupRuntimeDiagnostics,
    getDesktopAutoUpdateService,
    syncWindowsTrayLifecycleState,
    WINDOWS_TRAY_LIFECYCLE_FEATURE_KEY,
    getMainWindow,
    app,
    path,
    dialog,
    clipboard,
    exec,
    openExternalUrl,
    ensureCaptureUtilityProcess,
    sendCaptureUtilityRequest,
    ensurePttUtilityProcess,
    sendPttUtilityRequest,
    getPttUtilityProc,
    getIsPttUtilityOnline,
    createPttIpcFailure,
    mainWindowNavigationPolicy,
    captureSourceGrants
}) {
    if (!ipcMain || typeof ipcMain.handle !== 'function') {
        throw new Error('[createUtilityIpc] missing dependency: ipcMain');
    }
    if (!log || typeof log.warn !== 'function') {
        throw new Error('[createUtilityIpc] missing dependency: log');
    }
    for (const [name, value] of Object.entries({
        validateSender,
        createIpcSenderRejectedResult,
        getPreference,
        setPreference,
        persistRendererPreference,
        normalizeRendererPreferenceWrite,
        getClientV2CanonicalPreferencesForRenderer,
        getClientV2BootstrapSnapshot,
        createClientV2BootstrapError,
        collectStartupRuntimeDiagnostics,
        getDesktopAutoUpdateService,
        syncWindowsTrayLifecycleState,
        getMainWindow,
        exec,
        openExternalUrl,
        ensureCaptureUtilityProcess,
        sendCaptureUtilityRequest,
        ensurePttUtilityProcess,
        sendPttUtilityRequest,
        getPttUtilityProc,
        getIsPttUtilityOnline,
        createPttIpcFailure
    })) {
        if (typeof value !== 'function') {
            throw new Error(`[createUtilityIpc] missing dependency: ${name}`);
        }
    }
    if (typeof WINDOWS_TRAY_LIFECYCLE_FEATURE_KEY !== 'string' || WINDOWS_TRAY_LIFECYCLE_FEATURE_KEY.length === 0) {
        throw new Error('[createUtilityIpc] missing dependency: WINDOWS_TRAY_LIFECYCLE_FEATURE_KEY');
    }
    if (!app || typeof app.getPath !== 'function') {
        throw new Error('[createUtilityIpc] missing dependency: app');
    }
    if (!path || typeof path.join !== 'function') {
        throw new Error('[createUtilityIpc] missing dependency: path');
    }
    if (!dialog || typeof dialog.showOpenDialog !== 'function') {
        throw new Error('[createUtilityIpc] missing dependency: dialog');
    }
    if (!clipboard || typeof clipboard.writeText !== 'function') {
        throw new Error('[createUtilityIpc] missing dependency: clipboard');
    }
    if (!mainWindowNavigationPolicy || typeof mainWindowNavigationPolicy.normalizeExternalHttpUrl !== 'function') {
        throw new Error('[createUtilityIpc] missing dependency: mainWindowNavigationPolicy');
    }
    if (!captureSourceGrants || typeof captureSourceGrants.grantAudioProcessIds !== 'function') {
        throw new Error('[createUtilityIpc] missing dependency: captureSourceGrants');
    }

    // Audio-process enumeration is the only way a renderer learns which process
    // ids it may capture audio from, so every id offered here is granted for the
    // native capture start boundary (electron-main/captureSourceGrants.js).
    function grantEnumeratedAudioProcesses(enumeratedProcesses) {
        const processIds = [];
        for (const processInfo of enumeratedProcesses) {
            processIds.push(processInfo.pid);
            for (const processId of processInfo.processIds) {
                processIds.push(processId);
            }
        }
        captureSourceGrants.grantAudioProcessIds(processIds);
    }

    // IPC handlers for preferences
    ipcMain.handle('get-preference', (event, key) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'get-preference')) {
            return null;
        }

        // Input validation
        if (typeof key !== 'string' || key.length === 0 || key.length > 256) {
            return null;
        }
        // Key should only contain safe characters
        if (!/^[a-zA-Z0-9_.\-]+$/.test(key)) {
            return null;
        }

        return getPreference(key);
    });

    ipcMain.handle('set-preference', async (event, key, value) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'set-preference')) {
            return false;
        }

        const normalizedValue = normalizeRendererPreferenceWrite(key, value);
        const result = await persistRendererPreference(key, normalizedValue);
        if (result !== true) {
            throw new Error(`[Prefs] Failed to persist renderer preference: ${key}`);
        }
        const desktopAutoUpdateService = getDesktopAutoUpdateService();
        if (result && desktopAutoUpdateService && (key === 'features.autoUpdateV2' || key.startsWith('features.autoUpdateV2.'))) {
            desktopAutoUpdateService.refreshConfiguration(`preference-change:${key}`).catch((error) => {
                log.warn('[AutoUpdate] Failed to refresh configuration after preference change:', error?.message || error);
            });
        }
        if (result && (key === WINDOWS_TRAY_LIFECYCLE_FEATURE_KEY || key.startsWith('features.windowsTrayLifecycle.'))) {
            syncWindowsTrayLifecycleState(`preference-change:${key}`);
        }
        log.debug('[Prefs] Renderer preference persisted', { key });
        return result;
    });

    ipcMain.handle('get-all-preferences', (event) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'get-all-preferences')) {
            return {};
        }

        const prefs = getClientV2CanonicalPreferencesForRenderer();
        log.debug('[Prefs] Returned canonical renderer preferences', {
            preferenceCount: Object.keys(prefs).length
        });
        return prefs;
    });

    ipcMain.handle('get-client-v2-bootstrap-snapshot', (event) => {
        if (!validateSender(event.senderFrame, 'get-client-v2-bootstrap-snapshot')) {
            throw createClientV2BootstrapError(
                'ERR_CLIENT_V2_BOOTSTRAP_SENDER_REJECTED',
                'Client V2 bootstrap snapshot request was rejected by sender validation'
            );
        }

        return getClientV2BootstrapSnapshot();
    });

    function requireLocalAbsoluteLogPath(value) {
        const selectedPath = typeof value === 'string' ? value.trim() : '';
        if (
            !selectedPath
            || selectedPath.includes('\0')
            || !path.isAbsolute(selectedPath)
            || /^\\\\/.test(selectedPath)
            || /^\\\\[?.]\\/.test(selectedPath)
            || /^[a-z][a-z0-9+.-]*:\/\//i.test(selectedPath)
        ) {
            throw new Error('Log storage directory must be a local absolute filesystem path');
        }
        return path.normalize(selectedPath);
    }

    function persistLogStoragePath(value) {
        if (setPreference('logStoragePath', value) !== true) {
            throw new Error('Failed to persist log storage directory');
        }
        return value;
    }

    ipcMain.handle('select-log-storage-directory', async (event) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'select-log-storage-directory')) {
            return createIpcSenderRejectedResult('select-log-storage-directory');
        }

        const result = await dialog.showOpenDialog(getMainWindow(), {
            properties: ['openDirectory', 'createDirectory'],
            title: 'Select Log Storage Directory',
            buttonLabel: 'Select'
        });

        if (result.canceled) {
            return { selected: false, path: null };
        }
        if (!Array.isArray(result.filePaths) || result.filePaths.length !== 1) {
            throw new Error('Log storage directory picker must return exactly one path');
        }

        const selectedPath = requireLocalAbsoluteLogPath(result.filePaths[0]);
        persistLogStoragePath(selectedPath);
        return { selected: true, path: selectedPath };
    });

    ipcMain.handle('reset-log-storage-directory', (event) => {
        if (!validateSender(event.senderFrame, 'reset-log-storage-directory')) {
            return createIpcSenderRejectedResult('reset-log-storage-directory');
        }
        persistLogStoragePath('');
        return true;
    });

    // Get default log storage path (for display in settings)
    ipcMain.handle('get-default-log-path', (event) => {
        if (!validateSender(event.senderFrame, 'get-default-log-path')) {
            return null;
        }
        return path.join(app.getPath('userData'), 'logs');
    });

    // Enumerate running processes for audio capture process selection.
    ipcMain.handle('get-audio-processes', async (event) => {
        if (!validateSender(event.senderFrame, 'get-audio-processes')) {
            return [];
        }

        if (process.platform === 'linux') {
            try {
                const graph = await new Promise((resolve, reject) => {
                    exec('pw-dump', { maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
                        if (error) {
                            const stderrText = typeof stderr === 'string' ? stderr.trim() : '';
                            reject(new Error(stderrText ? stderrText : error.message));
                            return;
                        }
                        resolve(JSON.parse(stdout));
                    });
                });
                if (!Array.isArray(graph)) {
                    throw new Error('pw-dump did not return an array');
                }

                const processTable = await new Promise((resolve) => {
                    exec('ps -eo pid=,ppid=,args=', { maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
                        if (error) {
                            resolve(new Map());
                            return;
                        }

                        const table = new Map();
                        for (const line of String(stdout || '').split('\n')) {
                            const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
                            if (!match) continue;
                            table.set(Number(match[1]), {
                                ppid: Number(match[2]),
                                args: match[3]
                            });
                        }
                        resolve(table);
                    });
                });
                const normalizeProcessToken = (value) => String(value || '')
                    .trim()
                    .toLowerCase()
                    .replace(/[^a-z0-9]+/g, '');
                const matchingAncestorProcessIds = (pid, props, title) => {
                    const tokens = [
                        title,
                        props['application.name'],
                        props['application.process.binary'],
                        props['node.name']
                    ]
                        .map(normalizeProcessToken)
                        .filter((token) => token.length >= 4 && !['playback', 'audiostream', 'playbackstream'].includes(token));
                    const processIds = new Set([pid]);
                    let currentPid = pid;
                    while (processTable.has(currentPid)) {
                        const current = processTable.get(currentPid);
                        const parentPid = Number(current.ppid);
                        const parent = processTable.get(parentPid);
                        if (!parent) break;
                        const parentArgs = normalizeProcessToken(parent.args);
                        if (!tokens.some((token) => parentArgs.includes(token))) {
                            break;
                        }
                        processIds.add(parentPid);
                        currentPid = parentPid;
                    }
                    return processIds;
                };

                const byPid = new Map();
                for (const entry of graph) {
                    const props = entry?.info?.props;
                    if (!props || props['media.class'] !== 'Stream/Output/Audio') {
                        continue;
                    }
                    const pid = Number(props['application.process.id']);
                    if (!Number.isInteger(pid) || pid <= 0) {
                        continue;
                    }
                    let title = '';
                    for (const key of ['application.name', 'media.name', 'node.name']) {
                        if (typeof props[key] === 'string' && props[key].trim()) {
                            title = props[key].trim();
                            break;
                        }
                    }
                    if (!title) {
                        title = `Process ${pid}`;
                    }
                    if (!byPid.has(pid)) {
                        byPid.set(pid, {
                            pid,
                            title,
                            processIds: matchingAncestorProcessIds(pid, props, title),
                            pipeWireAudioSources: []
                        });
                    }

                    const existing = byPid.get(pid);
                    for (const processId of matchingAncestorProcessIds(pid, props, title)) {
                        existing.processIds.add(processId);
                    }
                    const nodeId = Number(entry.id);
                    const objectSerial = Number(props['object.serial']);
                    const pipeWireTargetObject = Number.isInteger(objectSerial) && objectSerial > 0
                        ? objectSerial
                        : nodeId;
                    existing.pipeWireAudioSources.push({
                        pipeWireNodeId: Number.isInteger(nodeId) && nodeId > 0 ? nodeId : null,
                        pipeWireObjectSerial: Number.isInteger(objectSerial) && objectSerial > 0 ? objectSerial : null,
                        pipeWireTargetObject: Number.isInteger(pipeWireTargetObject) && pipeWireTargetObject > 0 ? pipeWireTargetObject : null,
                        processId: pid,
                        applicationName: typeof props['application.name'] === 'string' ? props['application.name'] : '',
                        processBinary: typeof props['application.process.binary'] === 'string' ? props['application.process.binary'] : '',
                        nodeName: typeof props['node.name'] === 'string' ? props['node.name'] : '',
                        mediaName: typeof props['media.name'] === 'string' ? props['media.name'] : '',
                        targetObject: typeof props['target.object'] === 'string' ? props['target.object'] : ''
                    });
                }

                const enumeratedProcesses = Array.from(byPid.values())
                    .map((processInfo) => ({
                        pid: processInfo.pid,
                        title: processInfo.title,
                        processIds: Array.from(processInfo.processIds).sort((a, b) => a - b),
                        pipeWireAudioSources: processInfo.pipeWireAudioSources
                    }))
                    .sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
                grantEnumeratedAudioProcesses(enumeratedProcesses);
                return enumeratedProcesses;
            } catch (err) {
                console.warn('[AudioProcesses] PipeWire process enumeration failed:', err.message);
                return [];
            }
        }

        if (process.platform !== 'win32') return [];

        try {
            const proc = await ensureCaptureUtilityProcess(5000);
            const res = await sendCaptureUtilityRequest(proc, 'listWindows', {}, 5000);
            const windows = res.success ? (res.payload || []) : [];

            // Group by PID, keep the first window title, and merge all window-derived
            // process IDs so monitor process audio matches window-share targeting.
            const byPid = new Map();
            for (const w of windows) {
                if (!w.pid || w.pid <= 4) continue;
                const normalizedProcessIds = Array.isArray(w.processIds)
                    ? w.processIds
                        .map((value) => Number(value))
                        .filter((value) => Number.isInteger(value) && value > 0)
                    : [];

                if (!byPid.has(w.pid)) {
                    byPid.set(w.pid, {
                        pid: w.pid,
                        title: w.title,
                        processIds: new Set(normalizedProcessIds)
                    });
                    continue;
                }

                const existing = byPid.get(w.pid);
                for (const processId of normalizedProcessIds) {
                    existing.processIds.add(processId);
                }
            }

            const enumeratedProcesses = Array.from(byPid.values())
                .map(w => ({
                    pid: w.pid,
                    title: w.title,
                    processIds: Array.from(w.processIds).sort((a, b) => a - b)
                }))
                .sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
            grantEnumeratedAudioProcesses(enumeratedProcesses);
            return enumeratedProcesses;
        } catch (err) {
            console.warn('[AudioProcesses] Window enumeration failed:', err.message);
            return [];
        }
    });

    function normalizePushToTalkBinding(keyConfig) {
        if (keyConfig === null) {
            return null;
        }
        if (!keyConfig || typeof keyConfig !== 'object' || Array.isArray(keyConfig)) {
            throw new Error('Invalid push-to-talk binding shape');
        }
        const fields = Object.keys(keyConfig).sort();
        if (fields.join(',') !== 'keyCode,keyName,keyType') {
            throw new Error('Invalid push-to-talk binding fields');
        }
        if (!['keyboard', 'mouse'].includes(keyConfig.keyType)) {
            throw new Error('Invalid push-to-talk key type');
        }
        if (!Number.isInteger(keyConfig.keyCode) || keyConfig.keyCode < 0 || keyConfig.keyCode > 65535) {
            throw new Error('Invalid push-to-talk key code');
        }
        const keyName = typeof keyConfig.keyName === 'string' ? keyConfig.keyName.trim() : '';
        if (!keyName || keyName.length > 128) {
            throw new Error('Invalid push-to-talk key name');
        }
        return Object.freeze({
            keyType: keyConfig.keyType,
            keyCode: keyConfig.keyCode,
            keyName
        });
    }

    function readPersistedPushToTalkBinding() {
        const stored = getPreference('pushToTalkKey');
        if (stored === null || stored === undefined) {
            return null;
        }
        if (typeof stored !== 'string') {
            return normalizePushToTalkBinding(stored);
        }
        let parsed;
        try {
            parsed = JSON.parse(stored);
        } catch (error) {
            throw new Error('Persisted push-to-talk binding is malformed', { cause: error });
        }
        return normalizePushToTalkBinding(parsed);
    }

    async function applyNativePushToTalkBinding(binding) {
        const keyUtilityProc = await ensurePttUtilityProcess();
        if (binding === null) {
            const result = await sendPttUtilityRequest(keyUtilityProc, 'clearBinding');
            if (result?.success !== true) {
                throw Object.assign(new Error(result?.error || 'Native push-to-talk binding clear failed'), {
                    code: result?.code || 'PTT_NATIVE_OPERATION_FAILED'
                });
            }
            return;
        }

        const result = await sendPttUtilityRequest(keyUtilityProc, 'setBinding', {
            binding: {
                keyType: binding.keyType,
                keyCode: binding.keyCode,
                keyName: binding.keyName
            }
        });
        if (result?.success !== true) {
            throw Object.assign(new Error(result?.error || 'Native push-to-talk binding update failed'), {
                code: result?.code || 'PTT_NATIVE_OPERATION_FAILED'
            });
        }
    }

    let pushToTalkBindingTransition = Promise.resolve();
    function serializePushToTalkBindingTransition(operation) {
        const transition = pushToTalkBindingTransition.then(operation, operation);
        pushToTalkBindingTransition = transition.then(() => undefined, () => undefined);
        return transition;
    }

    function pushToTalkBindingFailure(error, bindingState, binding) {
        const failure = createPttIpcFailure(error);
        return {
            success: false,
            bindingState,
            binding,
            code: failure.code || 'PTT_NATIVE_OPERATION_FAILED',
            error: failure.error
        };
    }

    ipcMain.handle('set-push-to-talk-key', async (event, keyConfig) => {
        if (!validateSender(event.senderFrame, 'set-push-to-talk-key')) {
            return pushToTalkBindingFailure(Object.assign(new Error('Push-to-talk sender was rejected'), {
                code: 'PTT_ACCESS_DENIED'
            }), 'unknown', null);
        }

        return serializePushToTalkBindingTransition(async () => {
            let previousBinding = null;
            let previousBindingKnown = false;
            let persistenceAttempted = false;
            let nextBinding = null;
            let nextBindingKnown = false;
            try {
                previousBinding = readPersistedPushToTalkBinding();
                previousBindingKnown = true;
                nextBinding = normalizePushToTalkBinding(keyConfig);
                nextBindingKnown = true;
                await applyNativePushToTalkBinding(nextBinding);
                persistenceAttempted = true;
                if (setPreference('pushToTalkKey', nextBinding) !== true) {
                    throw new Error('Push-to-talk preference persistence failed');
                }
                return { success: true, bindingState: 'applied', binding: nextBinding, code: null, error: null };
            } catch (error) {
                if (error.code === 'PTT_RESTART_BACKOFF' && nextBindingKnown && !persistenceAttempted) {
                    return pushToTalkBindingFailure(error, 'pending', nextBinding);
                }
                if (previousBindingKnown) {
                    try {
                        await applyNativePushToTalkBinding(previousBinding);
                        if (persistenceAttempted
                            && JSON.stringify(readPersistedPushToTalkBinding()) !== JSON.stringify(previousBinding)
                            && setPreference('pushToTalkKey', previousBinding) !== true) {
                            throw new Error('Push-to-talk preference rollback persistence failed');
                        }
                    } catch (rollbackError) {
                        return pushToTalkBindingFailure(Object.assign(new AggregateError(
                            [error, rollbackError],
                            `${error.message}; rollback failed (${rollbackError.code || 'PTT_NATIVE_OPERATION_FAILED'}): ${rollbackError.message}`
                        ), { code: error.code }), 'unknown', null);
                    }
                    return pushToTalkBindingFailure(error, 'restored', previousBinding);
                }
                return pushToTalkBindingFailure(error, 'unknown', null);
            }
        });
    });

    // Request app restart (for applying log path changes)
    ipcMain.handle('request-app-restart', (event) => {
        if (!validateSender(event.senderFrame, 'request-app-restart')) {
            return false;
        }
        app.relaunch();
        app.quit();
        return true;
    });

    // --- Clipboard handlers (for context menu copy/paste) ---
    ipcMain.handle('clipboard-write-text', (event, text) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'clipboard-write-text')) {
            console.warn('[Clipboard] clipboard-write-text blocked by validateSender');
            return false;
        }

        // Input validation - limit text size
        if (typeof text !== 'string') {
            console.warn('[Clipboard] clipboard-write-text rejected: not a string');
            return false;
        }
        if (text.length > 1048576) { // 1MB limit
            console.warn('[Clipboard] clipboard-write-text rejected: text too large', { size: text.length });
            return false;
        }

        try {
            clipboard.writeText(text);
            console.log('[Clipboard] Text written to clipboard, length:', text.length);
            return true;
        } catch (error) {
            console.error('[Clipboard] Failed to write to clipboard:', error);
            return false;
        }
    });

    ipcMain.handle('clipboard-paste', (event) => {
        if (!validateSender(event.senderFrame, 'clipboard-paste')) {
            return createIpcSenderRejectedResult('clipboard-paste');
        }
        const focusedFrame = event.sender.focusedFrame;
        if (!focusedFrame || focusedFrame.frameToken !== event.senderFrame.frameToken) {
            log.debug('[Clipboard] clipboard-paste refused: the requesting frame is not focused');
            return { success: false, code: 'CLIPBOARD_PASTE_FRAME_NOT_FOCUSED', error: 'Paste goes only into the focused field of this window' };
        }
        event.sender.paste();
        return { success: true, code: null, error: null };
    });

    ipcMain.handle('open-external-url', async (event, rawUrl) => {
        if (!validateSender(event.senderFrame, 'open-external-url')) {
            return createIpcSenderRejectedResult('open-external-url');
        }

        const normalizedUrl = mainWindowNavigationPolicy.normalizeExternalHttpUrl(rawUrl);
        if (!normalizedUrl) {
            return { success: false, error: 'Invalid external URL' };
        }

        return openExternalUrl(normalizedUrl);
    });
}

module.exports = { createUtilityIpc };

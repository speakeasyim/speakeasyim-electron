// Deferred startup-diagnostics writer + startup runtime-diagnostics collector.
// Diagnostics queued before app-ready are buffered in memory and flushed to
// userData/startup-diag.txt once the deferred flush is scheduled.
function createStartupDiagnostics({
    app,
    path,
    log,
    appName,
    appId
}) {
    if (!app || typeof app.getPath !== 'function') {
        throw new Error('[createStartupDiagnostics] missing dependency: app');
    }
    if (!path || typeof path.join !== 'function') {
        throw new Error('[createStartupDiagnostics] missing dependency: path');
    }
    if (!log || typeof log.warn !== 'function') {
        throw new Error('[createStartupDiagnostics] missing dependency: log');
    }
    if (typeof appName !== 'string' || appName.length === 0) {
        throw new Error('[createStartupDiagnostics] missing dependency: appName');
    }
    if (typeof appId !== 'string' || appId.length === 0) {
        throw new Error('[createStartupDiagnostics] missing dependency: appId');
    }

    // Node builtin, required internally: this factory runs before main.js's own
    // child_process require; the builtin module cache makes this equivalent.
    const { exec } = require('child_process');

    let startupDiagnosticsScheduled = false;
    let startupDiagnosticsInitialized = false;
    const pendingStartupDiagnostics = [];
    let startupDiagnosticsWriteChain = Promise.resolve();

    function getStartupDiagnosticPath() {
        return path.join(app.getPath('userData'), 'startup-diag.txt');
    }

    function appendStartupDiagnosticLine(normalizedLine) {
        startupDiagnosticsWriteChain = startupDiagnosticsWriteChain
            .then(() => require('fs').promises.appendFile(getStartupDiagnosticPath(), normalizedLine))
            .catch((error) => {
                log.warn('[App] Failed to append startup diagnostic:', error?.message || error);
            });
    }

    function queueStartupDiagnostic(line) {
        if (typeof line !== 'string' || line.length === 0) {
            return;
        }

        const normalizedLine = line.endsWith('\n') ? line : `${line}\n`;
        if (!startupDiagnosticsInitialized) {
            pendingStartupDiagnostics.push(normalizedLine);
            return;
        }

        appendStartupDiagnosticLine(normalizedLine);
    }

    function initializeStartupDiagnostics() {
        if (startupDiagnosticsInitialized) {
            return;
        }
        require('fs').writeFileSync(getStartupDiagnosticPath(), pendingStartupDiagnostics.join(''));
        pendingStartupDiagnostics.length = 0;
        startupDiagnosticsInitialized = true;
    }

    function recordFatalDiagnosticSync(line) {
        if (typeof line !== 'string' || line.length === 0) {
            return;
        }
        const normalizedLine = line.endsWith('\n') ? line : `${line}\n`;
        initializeStartupDiagnostics();
        require('fs').appendFileSync(getStartupDiagnosticPath(), normalizedLine);
    }

    async function flushStartupDiagnostics() {
        initializeStartupDiagnostics();
        await startupDiagnosticsWriteChain;
    }

    function scheduleDeferredStartupDiagnostics() {
        if (startupDiagnosticsScheduled) {
            return;
        }

        startupDiagnosticsScheduled = true;
        setImmediate(async () => {
            try {
                await flushStartupDiagnostics();
            } catch (error) {
                log.warn('[App] Failed to initialize startup diagnostics:', error.message);
                return;
            }

            try {
                const { systemPreferences } = require('electron');
                const micPermission = systemPreferences.getMediaAccessStatus('microphone');
                console.log('Microphone permission:', micPermission);
                queueStartupDiagnostic(`Microphone permission: ${micPermission}`);
            } catch (error) {
                log.warn('[App] Failed to read microphone permission during deferred startup diagnostics:', error?.message || error);
            }

            if (process.platform === 'win32') {
                exec('powershell "Get-WmiObject Win32_SoundDevice | Where-Object {$_.Status -eq \'OK\'}"', (error, stdout) => {
                    if (error) {
                        console.error(`Error checking audio devices: ${error}`);
                        queueStartupDiagnostic(`Audio device probe failed: ${error.message}`);
                        return;
                    }
                    console.log('Available audio devices:');
                    console.log(stdout);
                    queueStartupDiagnostic(`Available audio devices:\n${stdout}`);
                });
            }
        });
    }

    function collectStartupRuntimeDiagnostics() {
        const collectChromiumSwitch = (switchName) => {
            const present = app.commandLine.hasSwitch(switchName);
            return {
                present,
                value: present ? app.commandLine.getSwitchValue(switchName) : null
            };
        };
        const diagnostics = {
            appVersion: typeof app.getVersion === 'function' ? app.getVersion() : null,
            appName: typeof app.getName === 'function' ? app.getName() : appName,
            appId: appId,
            isPackaged: app.isPackaged === true,
            electronIsDev: process.env.ELECTRON_IS_DEV || null,
            executablePath: typeof app.getPath === 'function' ? app.getPath('exe') : null,
            appDataPath: typeof app.getPath === 'function' ? app.getPath('appData') : null,
            userDataPath: typeof app.getPath === 'function' ? app.getPath('userData') : null,
            chromiumSwitches: {
                webrtcEventLogging: collectChromiumSwitch('webrtc-event-logging'),
                forceFieldTrials: collectChromiumSwitch('force-fieldtrials')
            },
            safeStorage: {
                encryptionAvailable: null,
                backend: null,
                error: null
            }
        };

        try {
            const { safeStorage } = require('electron');
            diagnostics.safeStorage.encryptionAvailable = Boolean(safeStorage?.isEncryptionAvailable?.());
            diagnostics.safeStorage.backend = typeof safeStorage?.getSelectedStorageBackend === 'function'
                ? safeStorage.getSelectedStorageBackend()
                : null;
        } catch (error) {
            diagnostics.safeStorage.error = error?.message || String(error);
        }

        return diagnostics;
    }

    return Object.freeze({
        queueStartupDiagnostic,
        recordFatalDiagnosticSync,
        flushStartupDiagnostics,
        scheduleDeferredStartupDiagnostics,
        collectStartupRuntimeDiagnostics,
        getStartupDiagnosticPath
    });
}

module.exports = { createStartupDiagnostics };

// ptt-utility-process.js
// Dedicated utility process for background push-to-talk key detection.

const fs = require('fs');
const path = require('path');

const PTT_ERROR_CODES = Object.freeze({
    NATIVE_LOAD_FAILED: 'PTT_NATIVE_LOAD_FAILED',
    INPUT_PERMISSION_DENIED: 'PTT_INPUT_PERMISSION_DENIED',
    INPUT_UNAVAILABLE: 'PTT_INPUT_UNAVAILABLE',
    SESSION_UNAVAILABLE: 'PTT_SESSION_UNAVAILABLE',
    UNSUPPORTED_KEY: 'PTT_UNSUPPORTED_KEY',
    INVALID_BINDING: 'PTT_INVALID_BINDING',
    NATIVE_OPERATION_FAILED: 'PTT_NATIVE_OPERATION_FAILED'
});

function readNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0 ? value : '';
}

function inferResourcesPathFromDir(directoryPath) {
    if (path.basename(directoryPath).toLowerCase() === 'resources') {
        return directoryPath;
    }

    return '';
}

function resolvePttResourcesPath(envResourcesPath, inferredResourcesPath) {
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

function resolvePttIsPackaged(envIsPackaged, inferredResourcesPath) {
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

function resolveAddonPath() {
    const envIsPackaged = process.env.SPEAKEASY_IS_PACKAGED === '1';
    const envResourcesPath = readNonEmptyString(process.env.SPEAKEASY_RESOURCES_PATH);
    const inferredResourcesFromDir = inferResourcesPathFromDir(__dirname);
    const resolvedResourcesPath = resolvePttResourcesPath(envResourcesPath, inferredResourcesFromDir);
    const isPackaged = resolvePttIsPackaged(envIsPackaged, inferredResourcesFromDir);
    let addonPath;

    if (process.platform === 'win32') {
        addonPath = isPackaged
            ? path.join(resolvedResourcesPath, 'buildVersions', 'build_Latest', 'ptt_addon.node')
            : path.join(__dirname, 'buildVersions', 'build_Latest', 'ptt_addon.node');
    } else if (process.platform === 'linux') {
        addonPath = isPackaged
            ? path.join(resolvedResourcesPath, 'linux_ptt_addon.node')
            : path.join(__dirname, 'native', 'linux_ptt', 'build', 'Release', 'linux_ptt_addon.node');
    } else {
        throw new Error(`Dedicated push-to-talk addon is not available on ${process.platform}`);
    }

    if (!fs.existsSync(addonPath)) {
        throw new Error(`Dedicated push-to-talk addon not found at ${addonPath}`);
    }

    return addonPath;
}

const logLevels = { none: -1, error: 0, warn: 1, debug: 2 };
let currentLogLevel = 'debug';
let keyCallbackRegistered = false;
let currentBinding = null;
let loadedAddonPath = '';
let pttAddon = null;
let nativeLoadFailure = null;

function safePostMessage(message) {
    try {
        if (process.parentPort) {
            process.parentPort.postMessage(message);
        }
    } catch (_) {
        // Best-effort during shutdown.
    }
}

const logger = {
    log: (level, ...args) => {
        if (logLevels[level] > logLevels[currentLogLevel]) {
            return;
        }

        safePostMessage({
            type: 'log',
            payload: {
                level,
                message: args
            }
        });
    },
    debug: (...args) => logger.log('debug', ...args),
    warn: (...args) => logger.log('warn', ...args),
    error: (...args) => logger.log('error', ...args)
};

function classifyPttError(error, fallbackCode = PTT_ERROR_CODES.NATIVE_OPERATION_FAILED) {
    const explicitCode = typeof error?.code === 'string' && error.code.startsWith('PTT_')
        ? error.code
        : '';
    if (explicitCode) {
        return explicitCode;
    }

    const message = String(error?.message ?? error ?? '');
    if (message.includes(PTT_ERROR_CODES.INPUT_PERMISSION_DENIED)) {
        return PTT_ERROR_CODES.INPUT_PERMISSION_DENIED;
    }
    if (message.includes(PTT_ERROR_CODES.INPUT_UNAVAILABLE)) {
        return PTT_ERROR_CODES.INPUT_UNAVAILABLE;
    }
    if (message.includes(PTT_ERROR_CODES.UNSUPPORTED_KEY) || message.includes('Unsupported keyboard keyCode') || message.includes('Unsupported mouse keyCode')) {
        return PTT_ERROR_CODES.UNSUPPORTED_KEY;
    }
    if (message.includes('not found') || message.includes('Cannot find module') || message.includes('not available on')) {
        return PTT_ERROR_CODES.NATIVE_LOAD_FAILED;
    }
    if (message.includes('Binding') || message.includes('Invalid keyType') || message.includes('Invalid keyCode') || message.includes('Expected arguments')) {
        return PTT_ERROR_CODES.INVALID_BINDING;
    }

    return fallbackCode;
}

function cleanErrorMessage(error) {
    const code = classifyPttError(error);
    const rawMessage = String(error?.message ?? error ?? 'Push-to-talk native operation failed');
    const prefix = `${code}: `;
    return rawMessage.startsWith(prefix) ? rawMessage.slice(prefix.length) : rawMessage;
}

function pttFailure(error, fallbackCode = PTT_ERROR_CODES.NATIVE_OPERATION_FAILED) {
    return {
        success: false,
        code: classifyPttError(error, fallbackCode),
        error: cleanErrorMessage(error)
    };
}

function loadNativeAddon() {
    try {
        loadedAddonPath = resolveAddonPath();
        pttAddon = require(loadedAddonPath);
        nativeLoadFailure = null;
    } catch (error) {
        loadedAddonPath = '';
        pttAddon = null;
        nativeLoadFailure = error;
    }
}

loadNativeAddon();

logger.debug('[PTTUtility] Process starting');
if (pttAddon) {
    logger.debug('[PTTUtility] Loaded native addon:', loadedAddonPath);
} else {
    logger.error('[PTTUtility] Failed to load native addon:', nativeLoadFailure?.message || nativeLoadFailure);
}

function assertNativeAddonLoaded() {
    if (!pttAddon) {
        throw nativeLoadFailure || new Error('Dedicated push-to-talk addon is not loaded');
    }
}

function registerKeyCallback() {
    if (keyCallbackRegistered) {
        return;
    }

    assertNativeAddonLoaded();
    if (typeof pttAddon.onKeyEvent !== 'function') {
        throw new Error('Dedicated push-to-talk addon does not expose onKeyEvent');
    }

    const callback = (keyEvent) => {
        safePostMessage({ type: 'keyEvent', payload: keyEvent });
    };

    global.keyEventCallback = callback;
    pttAddon.onKeyEvent(callback);
    keyCallbackRegistered = true;
    logger.debug('[PTTUtility] Key event callback registered');
}

function normalizeBinding(binding) {
    if (!binding || typeof binding !== 'object') {
        throw new Error('Binding must be an object');
    }

    const keyType = typeof binding.keyType === 'string' ? binding.keyType.trim().toLowerCase() : '';
    if (keyType !== 'keyboard' && keyType !== 'mouse') {
        throw new Error('Binding keyType must be "keyboard" or "mouse"');
    }

    const keyCode = Number(binding.keyCode);
    if (!Number.isInteger(keyCode) || keyCode < 0 || keyCode > 65535) {
        throw new Error('Binding keyCode must be an integer between 0 and 65535');
    }

    const keyName = typeof binding.keyName === 'string' ? binding.keyName.trim() : '';
    if (!keyName || keyName.length > 128) {
        throw new Error('Binding keyName must be a string of 1 to 128 characters');
    }
    return { keyType, keyCode, keyName };
}

function configureAddonLogger(config) {
    if (!config || typeof config !== 'object') {
        return;
    }

    currentLogLevel = config.enabled === false ? 'none' : 'debug';
    assertNativeAddonLoaded();
    if (typeof pttAddon.configureLogger === 'function') {
        pttAddon.configureLogger(config);
    }
}

function setBinding(binding) {
    const normalizedBinding = normalizeBinding(binding);
    assertNativeAddonLoaded();
    registerKeyCallback();

    if (typeof pttAddon.setBinding !== 'function') {
        throw new Error('Dedicated push-to-talk addon does not expose setBinding');
    }

    pttAddon.setBinding(normalizedBinding.keyType, normalizedBinding.keyCode, normalizedBinding.keyName);
    currentBinding = normalizedBinding;
    logger.debug('[PTTUtility] Bound key:', normalizedBinding);
}

function clearBinding() {
    assertNativeAddonLoaded();
    if (typeof pttAddon.clearBinding === 'function') {
        pttAddon.clearBinding();
    }
    currentBinding = null;
    logger.debug('[PTTUtility] Binding cleared');
}

function sendResponse(requestId, action, result) {
    if (!requestId) {
        if (result?.success === false) {
            safePostMessage({
                type: 'error',
                error: result.error,
                code: result.code,
                action
            });
        }
        return;
    }

    safePostMessage({
        type: 'ptt-response',
        requestId,
        action,
        ...result
    });
}

process.parentPort.on('message', (message) => {
    const actualMessage = message && message.data && typeof message.data === 'object'
        ? message.data
        : message;

    if (!actualMessage || typeof actualMessage.type !== 'string') {
        logger.warn('[PTTUtility] Invalid message:', message);
        return;
    }

    let result = null;
    try {
        switch (actualMessage.type) {
            case 'configure-addon-logger':
                configureAddonLogger(actualMessage.config || {});
                result = { success: true };
                break;

            case 'setBinding':
                setBinding(actualMessage.binding);
                result = { success: true };
                break;

            case 'clearBinding':
                clearBinding();
                result = { success: true };
                break;

            case 'getStatus':
                result = {
                    success: true,
                    payload: {
                        online: true,
                        nativeLoaded: Boolean(pttAddon),
                        hasBinding: Boolean(currentBinding),
                        binding: currentBinding
                    }
                };
                safePostMessage({ type: 'ptt-status', payload: result.payload });
                break;

            case 'exit':
                if (pttAddon) {
                    clearBinding();
                }
                safePostMessage({ type: 'ptt-exiting' });
                result = { success: true };
                setTimeout(() => process.exit(0), 10);
                break;

            default:
                logger.warn(`[PTTUtility] Unknown message type: ${actualMessage.type}`);
                break;
        }
        if (result) {
            sendResponse(actualMessage.requestId, actualMessage.type, result);
        }
    } catch (error) {
        logger.error('[PTTUtility] Error handling message:', error.message);
        sendResponse(actualMessage.requestId, actualMessage.type, pttFailure(error));
    }
});

function terminateAfterFatalEvent(label, reason) {
    try {
        logger.error(`[PTTUtility] ${label}:`, reason);
    } catch (loggingError) {
        process._rawDebug('[PTTUtility] Fatal event logging failed:', loggingError);
    }
    process.exit(1);
}

process.on('uncaughtException', (error) => {
    terminateAfterFatalEvent('Uncaught exception', error);
});

process.on('unhandledRejection', (reason) => {
    terminateAfterFatalEvent('Unhandled rejection', reason);
});

safePostMessage({
    type: 'ptt-ready',
    success: Boolean(pttAddon),
    addonPath: loadedAddonPath || null,
    ...(pttAddon ? {} : pttFailure(nativeLoadFailure, PTT_ERROR_CODES.NATIVE_LOAD_FAILED))
});

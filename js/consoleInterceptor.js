// js/consoleInterceptor.js
// Intercepts console output to redirect MediaSoup and other console logs to the app logger.

const DEFAULT_OUTPUT_CONFIG = Object.freeze({
    client: 'both',
    mediasoup: 'both',
    capture: 'both'
});

const interceptorState = {
    installed: false,
    installing: false,
    restore: null,
    result: null
};

function resolveGlobalScope(options) {
    return options.globalScope || globalThis;
}

const REQUIRED_LOG_SOURCES = Object.freeze(['client', 'mediasoup']);
const REQUIRED_LOG_LEVELS = Object.freeze(['debug', 'warn', 'error']);

function hasStructuredAppLogger(appLogger) {
    return REQUIRED_LOG_SOURCES.every((source) =>
        REQUIRED_LOG_LEVELS.every((level) => typeof appLogger?.[source]?.[level] === 'function')
    );
}

export function installConsoleInterceptor(options = {}) {
    const globalScope = resolveGlobalScope(options);
    if (interceptorState.installed || interceptorState.installing) {
        return interceptorState.result;
    }

    interceptorState.installing = true;

    const consoleObject = options.consoleObject || console;
    const getOutputConfig = typeof options.getOutputConfig === 'function'
        ? options.getOutputConfig
        : () => globalScope.logOutputConfig || DEFAULT_OUTPUT_CONFIG;
    const getAppLogger = typeof options.getAppLogger === 'function'
        ? options.getAppLogger
        : () => globalScope.appLogger || null;
    const setRestoreOriginalConsole = typeof options.setRestoreOriginalConsole === 'function'
        ? options.setRestoreOriginalConsole
        : (restoreFn) => { globalScope.restoreOriginalConsole = restoreFn; };
    const setOutputConfig = typeof options.setOutputConfig === 'function'
        ? options.setOutputConfig
        : (config) => { globalScope.logOutputConfig = config; };

    try {
        const appLogger = getAppLogger();
        if (!hasStructuredAppLogger(appLogger)) {
            throw new Error('installConsoleInterceptor requires client and mediasoup structured app loggers');
        }
        const initialConfig = getOutputConfig();
        if (!initialConfig || typeof initialConfig !== 'object') {
            setOutputConfig({ ...DEFAULT_OUTPUT_CONFIG });
        }

        const originalConsole = {
            log: consoleObject.log,
            debug: consoleObject.debug,
            warn: consoleObject.warn,
            error: consoleObject.error,
            info: consoleObject.info
        };

        const mediasoupPattern = /mediasoup-client:/;
        let forwardingToLogger = false;

        function createInterceptor(level) {
            return function interceptedConsoleMethod(...args) {
                if (forwardingToLogger) {
                    return;
                }

                const isMediasoup = args.some((arg) =>
                    typeof arg === 'string' && mediasoupPattern.test(arg)
                );
                const currentAppLogger = getAppLogger();
                const sourceLogger = isMediasoup ? currentAppLogger?.mediasoup : currentAppLogger?.client;
                const logMethod = sourceLogger?.[level];
                if (typeof logMethod !== 'function') {
                    return;
                }

                forwardingToLogger = true;
                try {
                    logMethod(...args);
                } finally {
                    forwardingToLogger = false;
                }
            };
        }

        consoleObject.log = createInterceptor('debug');
        consoleObject.debug = createInterceptor('debug');
        consoleObject.warn = createInterceptor('warn');
        consoleObject.error = createInterceptor('error');
        consoleObject.info = createInterceptor('debug');

        const restoreOriginalConsole = function restoreOriginalConsole() {
            consoleObject.log = originalConsole.log;
            consoleObject.debug = originalConsole.debug;
            consoleObject.warn = originalConsole.warn;
            consoleObject.error = originalConsole.error;
            consoleObject.info = originalConsole.info;
            interceptorState.installed = false;
            interceptorState.restore = null;
            interceptorState.result = null;
        };
        Object.defineProperty(restoreOriginalConsole, 'directConsoleMethods', {
            value: Object.freeze({ ...originalConsole })
        });

        interceptorState.installed = true;
        interceptorState.restore = restoreOriginalConsole;
        interceptorState.result = {
            restore: restoreOriginalConsole
        };

        setRestoreOriginalConsole(restoreOriginalConsole);

        return interceptorState.result;
    } finally {
        interceptorState.installing = false;
    }
}

export function ensureConsoleInterceptorInstalled(options = {}) {
    const globalScope = resolveGlobalScope(options);
    if (interceptorState.installed) {
        return interceptorState.result;
    }

    const getAppLogger = typeof options.getAppLogger === 'function'
        ? options.getAppLogger
        : () => globalScope.appLogger || null;

    if (!hasStructuredAppLogger(getAppLogger())) {
        return null;
    }

    return installConsoleInterceptor({
        ...options,
        globalScope,
        getAppLogger
    });
}

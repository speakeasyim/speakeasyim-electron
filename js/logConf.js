// js/logConf.js

export const DEFAULT_OUTPUT_CONFIG = Object.freeze({ client: 'both', mediasoup: 'both', capture: 'both' });
const APP_LOG_SENSITIVE_FIELDS = new Set([
    'password',
    'passwd',
    'pwd',
    'secret',
    'token',
    'access_token',
    'refresh_token',
    'session',
    'session_token',
    'authorization',
    'cookie',
    'set-cookie',
    'auth',
    'auth_token',
    'bearer',
    'api_key',
    'apikey',
    'private_key',
    'privatekey',
    'sessionid',
    'session_id',
    'roomid',
    'room_id',
    'peerid',
    'peer_id',
    'producerid',
    'producer_id',
    'consumerid',
    'consumer_id',
    'transportid',
    'transport_id',
    'targetproducerid',
    'target_producer_id',
    'ghostpeerid',
    'ghost_peer_id',
    'userid',
    'user_id',
    'messageid',
    'message_id',
    'clienteventid',
    'client_event_id',
    'clientid',
    'client_id',
    'usernamefragment',
    'username_fragment',
    'iceufrag',
    'ice_ufrag',
    'icepwd',
    'ice_pwd',
]);
const APP_LOG_SENSITIVE_PATTERNS = [
    {
        pattern: /(\\"[^\\"]*(?:password|secret|token|session|cookie|auth|credential|private|room_?id|peer_?id|producer_?id|consumer_?id|transport_?id|user_?id|message_?id|client(?:event)?_?id|username_?fragment|ice_?(?:ufrag|pwd))[^\\"]*\\"\s*:\s*\\")(?!\[REDACTED\])(?:\\\\.|[^\\"])*\\"/gi,
        replacement: '$1[REDACTED]\\"'
    },
    {
        pattern: /("[^"]*(?:password|secret|token|session|cookie|auth|credential|private|room_?id|peer_?id|producer_?id|consumer_?id|transport_?id|user_?id|message_?id|client(?:event)?_?id|username_?fragment|ice_?(?:ufrag|pwd))[^"]*"\s*:\s*)"(?!\[REDACTED\])(?:\\.|[^"\\])*"/gi,
        replacement: '$1"[REDACTED]"'
    },
    {
        pattern: /(a=ice-(?:pwd|ufrag):)(?!\[REDACTED\])[^\s\\",'}]+/gi,
        replacement: '$1[REDACTED]'
    },
    {
        pattern: /Bearer\s+[A-Za-z0-9._\-+/=]+/gi,
        replacement: 'Bearer [REDACTED]'
    },
    {
        pattern: /([?&](?:password|token|access_token|refresh_token|session|session_token|secret|code|key|authorization|cookie)=)[^&#\s]+/gi,
        replacement: '$1[REDACTED]'
    },
    {
        pattern: /(password|token|secret|authorization|cookie)\s*[:=]\s*(?!Bearer\b)[^\s,]+/gi,
        replacement: '$1=[REDACTED]'
    },
    {
        pattern: /(\b(?:sessionId|roomId|peerId|producerId|consumerId|transportId|targetProducerId|ghostPeerId|userId|messageId|clientEventId|clientId|usernameFragment|iceUfrag|icePwd)\s*[:=]\s*)[^\s,]+/gi,
        replacement: '$1[REDACTED]'
    }
];

export function createAppLogger(dependencies = {}) {
    if (!dependencies || typeof dependencies !== 'object') {
        throw new Error('createAppLogger requires a dependencies object');
    }

    const requiredFunctions = [
        'getOutputConfig',
        'getRestoreOriginalConsole',
        'getElectronBridge'
    ];

    for (const fnName of requiredFunctions) {
        if (typeof dependencies[fnName] !== 'function') {
            throw new Error(`createAppLogger requires function dependency: ${fnName}`);
        }
    }

    const consoleObject = dependencies.consoleObject || console;

    // This is our runtime logger configuration.
    const logConfig = {
        client: 'debug',
        mediasoup: 'debug',
        capture: 'debug'
    };

    // Map friendly level names to severity numbers for comparison.
    const levels = {
        none: -1,
        error: 0,
        warn: 1,
        debug: 2
    };

    let directConsoleMethods = null;

    const sanitizeString = (value) => {
        if (typeof value !== 'string') {
            return value;
        }

        let sanitized = value;
        for (const entry of APP_LOG_SENSITIVE_PATTERNS) {
            sanitized = sanitized.replace(entry.pattern, entry.replacement);
        }
        return sanitized.replace(/[\r\n\u2028\u2029]/g, (character) => {
            if (character === '\r') return '\\r';
            if (character === '\n') return '\\n';
            if (character === '\u2028') return '\\u2028';
            return '\\u2029';
        });
    };

    const isSensitiveKey = (key) => {
        if (typeof key !== 'string') {
            return false;
        }

        const normalized = key.trim().toLowerCase();
        return APP_LOG_SENSITIVE_FIELDS.has(normalized)
            || /password|secret|token|cookie|auth|credential|private/i.test(normalized);
    };

    const sanitizeObject = (value, depth = 0, visited = new WeakSet()) => {
        if (depth > 8) {
            return '[MAX_DEPTH_REACHED]';
        }

        if (value === null || value === undefined) {
            return value;
        }

        if (typeof value === 'bigint') {
            return value.toString();
        }

        if (typeof value !== 'object') {
            return typeof value === 'string' ? sanitizeString(value) : value;
        }

        if (visited.has(value)) {
            return '[CIRCULAR_REF]';
        }

        visited.add(value);

        if (Array.isArray(value)) {
            return value.map((entry) => sanitizeObject(entry, depth + 1, visited));
        }

        if (value instanceof Error) {
            const sanitizedError = {
                name: sanitizeString(value.name),
                message: sanitizeString(value.message),
                stack: sanitizeString(value.stack || value.toString())
            };
            if (Object.prototype.hasOwnProperty.call(value, 'cause')) {
                sanitizedError.cause = sanitizeObject(value.cause, depth + 1, visited);
            }
            if (value instanceof AggregateError) {
                sanitizedError.errors = sanitizeObject(value.errors, depth + 1, visited);
            }
            for (const [key, entryValue] of Object.entries(value)) {
                if (key === 'name' || key === 'message' || key === 'stack' || key === 'cause' || key === 'errors') {
                    continue;
                }
                sanitizedError[key] = isSensitiveKey(key)
                    ? '[REDACTED]'
                    : sanitizeObject(entryValue, depth + 1, visited);
            }
            return sanitizedError;
        }

        const sanitized = {};
        for (const [key, entryValue] of Object.entries(value)) {
            sanitized[key] = isSensitiveKey(key)
                ? '[REDACTED]'
                : sanitizeObject(entryValue, depth + 1, visited);
        }
        return sanitized;
    };

    const serializeArg = (arg) => {
        try {
            const sanitized = (typeof arg === 'string')
                ? sanitizeString(arg)
                : ((typeof arg === 'object' && arg !== null) ? sanitizeObject(arg) : arg);
            return (typeof sanitized === 'object' && sanitized !== null) ? JSON.stringify(sanitized) : sanitized;
        } catch (_) {
            return 'Unserializable Object';
        }
    };

    function getDirectConsoleMethods() {
        if (directConsoleMethods) {
            return directConsoleMethods;
        }

        const restoreOriginalConsole = dependencies.getRestoreOriginalConsole();
        const capturedMethods = restoreOriginalConsole?.directConsoleMethods;
        directConsoleMethods = capturedMethods || {
            debug: consoleObject.debug,
            warn: consoleObject.warn,
            error: consoleObject.error,
            log: consoleObject.log,
            info: consoleObject.info
        };
        return directConsoleMethods;
    }

    function log(source, level, ...args) {
        if (levels[level] > levels[logConfig[source]]) {
            return;
        }

        const outputConfig = dependencies.getOutputConfig() || DEFAULT_OUTPUT_CONFIG;
        const outputDest = outputConfig[source] || 'both';
        const shouldWriteTerminal = outputDest === 'terminal' || outputDest === 'both';
        const electronBridge = (outputDest === 'file' || outputDest === 'both')
            ? dependencies.getElectronBridge()
            : null;
        const shouldWriteFile = (outputDest === 'file' || outputDest === 'both')
            && electronBridge
            && typeof electronBridge.logToFile === 'function';

        if (!shouldWriteTerminal && !shouldWriteFile) {
            return;
        }

        const message = args.map(serializeArg).join(' ');
        const timestamp = new Date().toISOString();
        const formattedMessage = `[${timestamp}] [${level.toUpperCase()}] [${source.toUpperCase()}] ${message}`;

        if (shouldWriteTerminal) {
            const terminalConsole = getDirectConsoleMethods();
            const consoleMethod = terminalConsole[level] || terminalConsole.log;
            consoleMethod.call(consoleObject, formattedMessage);
        }

        if (shouldWriteFile) {
            if (source === 'mediasoup') {
                electronBridge.logToFile(formattedMessage, 'mediasoup');
            } else {
                electronBridge.logToFile(formattedMessage);
            }
        }
    }

    // Announcements bypass both the level gate and the output-
    // destination gate: when a preference quiets frontend.log, the
    // file's last line must say so instead of mimicking a dead transport.
    function writeAnnouncement(text) {
        const announcement = `[${new Date().toISOString()}] [CONFIG] [CLIENT] ${text}`;
        consoleObject.log(announcement);
        const electronBridge = dependencies.getElectronBridge();
        if (electronBridge && typeof electronBridge.logToFile === 'function') {
            electronBridge.logToFile(announcement);
        }
    }

    function describeDisabledFileSources() {
        const outputConfig = dependencies.getOutputConfig() || DEFAULT_OUTPUT_CONFIG;
        const disabled = Object.keys(logConfig)
            .filter((source) => (outputConfig[source] || 'both') === 'terminal');
        return disabled.length > 0
            ? ` (file output disabled by output preference for: ${disabled.join(', ')})`
            : '';
    }

    return {
        client: {
            debug: (...args) => log('client', 'debug', ...args),
            info: (...args) => log('client', 'debug', ...args),
            warn: (...args) => log('client', 'warn', ...args),
            error: (...args) => log('client', 'error', ...args)
        },
        mediasoup: {
            debug: (...args) => log('mediasoup', 'debug', ...args),
            info: (...args) => log('mediasoup', 'debug', ...args),
            warn: (...args) => log('mediasoup', 'warn', ...args),
            error: (...args) => log('mediasoup', 'error', ...args)
        },
        capture: {
            debug: (...args) => log('capture', 'debug', ...args),
            info: (...args) => log('capture', 'debug', ...args),
            warn: (...args) => log('capture', 'warn', ...args),
            error: (...args) => log('capture', 'error', ...args)
        },
        configure: (newConfig) => {
            Object.assign(logConfig, newConfig);
            writeAnnouncement(`Logger configuration updated: ${JSON.stringify(logConfig)}${describeDisabledFileSources()}`);
        },
        announceOutputConfig: (outputConfig) => {
            writeAnnouncement(`Log output routing updated: ${JSON.stringify(outputConfig)}${describeDisabledFileSources()}`);
        }
    };
}

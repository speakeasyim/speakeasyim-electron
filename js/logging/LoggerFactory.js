const LOGGER_FACTORY_SENSITIVE_FIELDS = new Set([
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
    'user_id'
]);

const LOGGER_FACTORY_SENSITIVE_PATTERNS = [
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
        pattern: /(\b(?:sessionId|roomId|peerId|producerId|consumerId|transportId|targetProducerId|ghostPeerId|userId)\s*[:=]\s*)[^\s,]+/gi,
        replacement: '$1[REDACTED]'
    }
];

export function redactLoggerString(value) {
    let redacted = value;
    for (const entry of LOGGER_FACTORY_SENSITIVE_PATTERNS) redacted = redacted.replace(entry.pattern, entry.replacement);
    return redacted;
}

export class LoggerFactory {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('LoggerFactory requires a dependencies object');
        }

        const requiredFunctions = [
            'getOutputConfig',
            'getRestoreOriginalConsole',
            'getElectronBridge'
        ];

        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`LoggerFactory requires function dependency: ${fnName}`);
            }
        }

        this.getOutputConfig = dependencies.getOutputConfig;
        this.getRestoreOriginalConsole = dependencies.getRestoreOriginalConsole;
        this.getElectronBridge = dependencies.getElectronBridge;
        this.consoleObject = dependencies.consoleObject || console;

        this.logConfig = {
            client: 'none',
            capture: 'none'
        };

        this.levels = {
            none: -1,
            error: 0,
            warn: 1,
            debug: 2
        };
        this.directConsoleMethods = null;
    }

    createLogger() {
        return {
            client: {
                debug: (...args) => this.log('client', 'debug', ...args),
                info: (...args) => this.log('client', 'debug', ...args),
                warn: (...args) => this.log('client', 'warn', ...args),
                error: (...args) => this.log('client', 'error', ...args)
            },
            capture: {
                debug: (...args) => this.log('capture', 'debug', ...args),
                info: (...args) => this.log('capture', 'debug', ...args),
                warn: (...args) => this.log('capture', 'warn', ...args),
                error: (...args) => this.log('capture', 'error', ...args)
            },
            configure: (newConfig) => {
                Object.assign(this.logConfig, newConfig);
                this.consoleObject.log('Logger configuration updated:', this.logConfig);
            }
        };
    }

    log(source, level, ...args) {
        if (this.levels[level] > this.levels[this.logConfig[source]]) {
            return;
        }

        const outputConfig = this.getOutputConfig() || { client: 'both', capture: 'both' };
        const outputDest = outputConfig[source] || 'both';
        const shouldWriteTerminal = outputDest === 'terminal' || outputDest === 'both';
        const electronBridge = (outputDest === 'file' || outputDest === 'both')
            ? this.getElectronBridge()
            : null;
        const shouldWriteFile = (outputDest === 'file' || outputDest === 'both')
            && electronBridge
            && typeof electronBridge.logToFile === 'function';

        if (!shouldWriteTerminal && !shouldWriteFile) {
            return;
        }

        const message = args.map((arg) => this.serializeArg(arg)).join(' ');
        const timestamp = new Date().toISOString();
        const formattedMessage = `[${timestamp}] [${level.toUpperCase()}] [${source.toUpperCase()}] ${message}`;

        if (shouldWriteTerminal) {
            this.logToConsole(level, formattedMessage);
        }

        if (shouldWriteFile) {
            this.logToFile(formattedMessage, source, electronBridge);
        }
    }

    serializeArg(arg) {
        const sanitizedArg = this.sanitizeArg(arg);
        try {
            return (typeof sanitizedArg === 'object' && sanitizedArg !== null) ? JSON.stringify(sanitizedArg) : sanitizedArg;
        } catch (_) {
            return 'Unserializable Object';
        }
    }

    sanitizeArg(arg) {
        if (arg instanceof Error) {
            return this.sanitizeString(arg.stack || arg.toString());
        }

        if (typeof arg === 'string') {
            return this.sanitizeString(arg);
        }

        if (typeof arg !== 'object' || arg === null) {
            return arg;
        }

        return this.sanitizeObject(arg, 0, new WeakSet());
    }

    sanitizeObject(value, depth, visited) {
        if (depth > 8) {
            return '[MAX_DEPTH_REACHED]';
        }

        if (value === null || value === undefined) {
            return value;
        }

        if (typeof value !== 'object') {
            return typeof value === 'string' ? this.sanitizeString(value) : value;
        }

        if (visited.has(value)) {
            return '[CIRCULAR_REF]';
        }

        visited.add(value);

        if (Array.isArray(value)) {
            return value.map((entry) => this.sanitizeObject(entry, depth + 1, visited));
        }

        const sanitized = {};
        for (const [key, entryValue] of Object.entries(value)) {
            if (this.isSensitiveKey(key)) {
                sanitized[key] = '[REDACTED]';
                continue;
            }

            sanitized[key] = this.sanitizeObject(entryValue, depth + 1, visited);
        }

        return sanitized;
    }

    isSensitiveKey(key) {
        if (typeof key !== 'string') {
            return false;
        }

        const normalized = key.trim().toLowerCase();
        return LOGGER_FACTORY_SENSITIVE_FIELDS.has(normalized)
            || /password|secret|token|cookie|auth|credential|private/i.test(normalized);
    }

    sanitizeString(value) {
        if (typeof value !== 'string') {
            return value;
        }

        return redactLoggerString(value)
            .replace(/\r/gu, '\\r')
            .replace(/\n/gu, '\\n')
            .replace(/\u2028/gu, '\\u2028')
            .replace(/\u2029/gu, '\\u2029');
    }

    getDirectConsoleMethods() {
        if (this.directConsoleMethods) {
            return this.directConsoleMethods;
        }

        const restoreOriginalConsole = this.getRestoreOriginalConsole();
        if (typeof restoreOriginalConsole === 'function') {
            const interceptedConsole = {
                debug: this.consoleObject.debug,
                warn: this.consoleObject.warn,
                error: this.consoleObject.error,
                log: this.consoleObject.log,
                info: this.consoleObject.info
            };
            restoreOriginalConsole();
            this.directConsoleMethods = {
                debug: this.consoleObject.debug,
                warn: this.consoleObject.warn,
                error: this.consoleObject.error,
                log: this.consoleObject.log,
                info: this.consoleObject.info
            };
            Object.assign(this.consoleObject, interceptedConsole);
            return this.directConsoleMethods;
        }

        this.directConsoleMethods = {
            debug: this.consoleObject.debug,
            warn: this.consoleObject.warn,
            error: this.consoleObject.error,
            log: this.consoleObject.log,
            info: this.consoleObject.info
        };
        return this.directConsoleMethods;
    }

    logToConsole(level, message) {
        const terminalConsole = this.getDirectConsoleMethods();
        const consoleMethod = terminalConsole[level] || terminalConsole.log;
        consoleMethod.call(this.consoleObject, message);
    }

    logToFile(message, source, electronBridge = null) {
        const sinkBridge = electronBridge || this.getElectronBridge();
        if (sinkBridge && typeof sinkBridge.logToFile === 'function') {
            sinkBridge.logToFile(message, source === 'mediasoup' ? 'mediasoup' : 'renderer');
        }
    }
}

export default LoggerFactory;

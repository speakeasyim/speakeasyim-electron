export function generateUniqueId() {
    return 'transaction-' + crypto.randomUUID().replace(/-/g, '').slice(0, 9);
}

export function createRandomString(length) {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let result = "";
    const randomValues = crypto.getRandomValues(new Uint32Array(length));
    for (let i = 0; i < length; i++) {
        result += chars.charAt(randomValues[i] % chars.length);
    }
    return result;
}

export function stripTrailingSlash(value) {
    const trimmed = String(value || '').trim();
    return trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
}

export function normalizePortValue(value) {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (!/^\d+$/.test(trimmed)) {
        return null;
    }

    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        return null;
    }

    return String(parsed);
}

function isLikelyBareIpv6Literal(value) {
    const raw = String(value || '').trim();
    if (!raw || raw.includes('[') || raw.includes(']') || raw.includes('/') || raw.includes('?') || raw.includes('#') || raw.includes('@')) {
        return false;
    }

    let colonCount = 0;
    for (const char of raw) {
        if (char === ':') {
            colonCount += 1;
        }
    }

    return colonCount > 1;
}

export function parseServerOriginInput(value) {
    const raw = String(value || '').trim();
    if (!raw) {
        return null;
    }

    const candidates = raw.includes('://')
        ? [raw]
        : [
            `https://${raw}`,
            ...(isLikelyBareIpv6Literal(raw) ? [`https://[${raw}]`] : [])
        ];

    for (const candidate of candidates) {
        let parsed;
        try {
            parsed = new URL(candidate);
        } catch (_) {
            continue;
        }

        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            continue;
        }
        if (!parsed.hostname || parsed.username || parsed.password) {
            continue;
        }
        if ((parsed.pathname || '/') !== '/' || parsed.search || parsed.hash) {
            continue;
        }

        return parsed;
    }

    return null;
}

function resolveServerPort(parsedPort, explicitPort, defaultPort) {
    if (parsedPort) {
        return parsedPort;
    }
    if (explicitPort) {
        return explicitPort;
    }
    return defaultPort;
}

export const HTTPS_DEFAULT_PORT = '443';

export function getServerAddressParts(hostInput, port, defaultPort = HTTPS_DEFAULT_PORT) {
    const parsed = parseServerOriginInput(hostInput);
    if (!parsed) {
        return null;
    }

    const hasExplicitPort = port !== undefined
        && port !== null
        && !(typeof port === 'string' && port.trim() === '');
    const hasDefaultPort = typeof defaultPort === 'string' && defaultPort.trim() !== '';
    const normalizedExplicitPort = normalizePortValue(port);
    const normalizedDefaultPort = normalizePortValue(defaultPort);
    if ((hasExplicitPort && normalizedExplicitPort === null) || !hasDefaultPort || normalizedDefaultPort === null) {
        return null;
    }
    const resolvedPort = resolveServerPort(parsed.port, normalizedExplicitPort, normalizedDefaultPort);

    parsed.protocol = 'https:';
    parsed.pathname = '/';
    parsed.search = '';
    parsed.hash = '';
    parsed.port = resolvedPort === normalizedDefaultPort ? '' : resolvedPort;

    const socketUrl = new URL(parsed.origin);
    socketUrl.protocol = 'wss:';
    socketUrl.pathname = '/ws';
    socketUrl.search = '';
    socketUrl.hash = '';

    return {
        serverUrl: parsed.origin,
        socketUrl: socketUrl.toString(),
        host: parsed.hostname,
        port: parsed.port || normalizedDefaultPort
    };
}

export function buildServerBaseUrl(hostInput, port, defaultPort = HTTPS_DEFAULT_PORT) {
    return getServerAddressParts(hostInput, port, defaultPort)?.serverUrl || null;
}

export const ServerOriginUtils = Object.freeze({
    stripTrailingSlash,
    normalizePortValue,
    parseServerOriginInput,
    getServerAddressParts,
    buildServerBaseUrl
});

export function syncAudioDeviceOptions(selectElement, devices, labelPrefix) {
    if (!selectElement) return;

    const previousValue = selectElement.value;
    const fragment = document.createDocumentFragment();

    devices.forEach((device, index) => {
        const option = document.createElement('option');
        option.value = device.deviceId;
        option.text = device.label || `${labelPrefix} ${index + 1}`;
        fragment.appendChild(option);
    });

    selectElement.replaceChildren(fragment);

    if (previousValue && Array.from(selectElement.options).some((option) => option.value === previousValue)) {
        selectElement.value = previousValue;
    }
}

export function getAudioDevices() {
    return navigator.mediaDevices.enumerateDevices().then(devices => {
        const audioInputSelect = document.getElementById('audioInput');
        const audioOutputSelect = document.getElementById('audioOutput');
        if (!audioInputSelect || !audioOutputSelect) {
            return;
        }

        syncAudioDeviceOptions(
            audioInputSelect,
            devices.filter(device => device.kind === 'audioinput'),
            'Microphone'
        );
        syncAudioDeviceOptions(
            audioOutputSelect,
            devices.filter(device => device.kind === 'audiooutput'),
            'Speaker'
        );
    }).catch(error => {
        console.error('Error enumerating devices: ', error);
    });
}

/**
 * Comprehensive filename validation to prevent path traversal attacks
 * @param {string} filename - The filename to validate
 * @param {Object} options - Validation options
 * @param {number} options.maxLength - Maximum filename length (default: 255)
 * @param {Array<string>} options.allowedExtensions - Allowed file extensions (default: common file types)
 * @param {boolean} options.strictMode - Enable strict validation (default: true)
 * @returns {Object} - { isValid: boolean, sanitized: string, errors: Array<string> }
 */
export function validateFilename(filename, options = {}) {
    const opts = {
        maxLength: options.maxLength || 255,
        allowedExtensions: options.allowedExtensions || [
            '.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg',
            '.pdf', '.doc', '.docx', '.txt', '.rtf', '.odt',
            '.xls', '.xlsx', '.ppt', '.pptx', '.csv',
            '.zip', '.rar', '.7z', '.tar', '.gz',
            '.mp3', '.wav', '.ogg', '.mp4', '.avi', '.mov', '.webm',
            '.json', '.xml', '.html', '.css', '.js'
        ],
        strictMode: options.strictMode !== false
    };

    const errors = [];
    let isValid = true;

    // Check if filename is provided and is a string
    if (!filename || typeof filename !== 'string') {
        errors.push('Filename must be a non-empty string');
        return { isValid: false, sanitized: '', errors };
    }

    // Normalize Unicode characters to prevent normalization attacks
    let sanitized = filename.normalize('NFC');

    // 1. Check for path traversal attempts
    const pathTraversalPatterns = [
        /\.\./,                    // Basic path traversal
        /%2e%2e/i,                // URL encoded ..
        /%252e%252e/i,            // Double URL encoded ..
        /\x2e\x2e/,               // Hex encoded ..
        /\.%2f/i,                 // Mixed encoding
        /\.%252f/i,               // Double encoded slash
        /%c0%af/i,                // UTF-8 overlong encoding
        /%c1%9c/i,                // UTF-8 overlong encoding
        /\0/                      // Null byte injection
    ];

    for (const pattern of pathTraversalPatterns) {
        if (pattern.test(sanitized)) {
            errors.push(`Path traversal attempt detected: ${pattern.source}`);
            isValid = false;
        }
    }

    // 2. Check for directory separators
    if (sanitized.includes('/') || sanitized.includes('\\')) {
        errors.push('Filename cannot contain directory separators');
        isValid = false;
    }

    // 3. Check for dangerous characters and remove them from sanitized version
    const dangerousChars = /[<>:"|?*\x00-\x1f\x7f]/g;
    if (dangerousChars.test(sanitized)) {
        errors.push('Filename contains dangerous characters');
        sanitized = sanitized.replace(dangerousChars, '_');
        if (opts.strictMode) {
            isValid = false;
        }
    }

    // 4. Check filename length
    if (sanitized.length > opts.maxLength) {
        errors.push(`Filename exceeds maximum length of ${opts.maxLength} characters`);
        sanitized = sanitized.substring(0, opts.maxLength);
        if (opts.strictMode) {
            isValid = false;
        }
    }

    // 5. Check for reserved Windows filenames
    const reservedNames = [
        'CON', 'PRN', 'AUX', 'NUL',
        'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
        'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9'
    ];
    
    const nameWithoutExt = sanitized.split('.')[0].toUpperCase();
    if (reservedNames.includes(nameWithoutExt)) {
        errors.push(`Filename uses reserved name: ${nameWithoutExt}`);
        sanitized = `file_${sanitized}`;
        if (opts.strictMode) {
            isValid = false;
        }
    }

    // 6. Check file extension
    const lowerName = sanitized.toLowerCase();
    const extensionDotIndex = lowerName.lastIndexOf('.');
    const extension = extensionDotIndex === -1 ? null : lowerName.slice(extensionDotIndex);
    if (extension && !opts.allowedExtensions.includes(extension)) {
        errors.push(`File extension not allowed: ${extension}`);
        if (opts.strictMode) {
            isValid = false;
        }
    }

    // 7. Ensure filename doesn't start or end with spaces or dots
    const trimmed = sanitized.trim().replace(/^\.+|\.+$/g, '');
    if (trimmed !== sanitized) {
        errors.push('Filename cannot start/end with spaces or dots');
        sanitized = trimmed || 'unnamed_file';
        if (opts.strictMode) {
            isValid = false;
        }
    }

    // 8. Final safety check - ensure we have a valid filename
    if (!sanitized || sanitized.length === 0) {
        sanitized = 'unnamed_file.txt';
        errors.push('Filename resolved to empty string, using default');
        if (opts.strictMode) {
            isValid = false;
        }
    }

    return {
        isValid,
        sanitized,
        errors,
        original: filename
    };
}

/**
 * Security logger for filename validation failures
 * @param {string} originalFilename - The original filename that failed validation
 * @param {Array<string>} errors - Array of validation errors
 * @param {string} source - Source of the validation request
 */
export function logSecurityViolation(originalFilename, errors, source = 'unknown') {
    const violation = {
        timestamp: new Date().toISOString(),
        source: source,
        originalFilename: originalFilename,
        errors: errors,
        severity: 'HIGH',
        type: 'PATH_TRAVERSAL_ATTEMPT'
    };
    
    console.error('🚨 SECURITY VIOLATION DETECTED:', violation);
    
}

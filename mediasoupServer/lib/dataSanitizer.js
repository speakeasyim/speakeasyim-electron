/**
 * Data sanitization utilities for audit logging and general logging
 * Removes sensitive information like passwords, tokens, keys, etc.
 */

// List of sensitive field names to redact (case-insensitive)
const SENSITIVE_FIELDS = new Set([
    'password',
    'passwd',
    'pwd',
    'secret',
    'token',
    'key',
    'apikey',
    'api_key',
    'auth_token',
    'access_token',
    'refresh_token',
    'session_token',
    'bearer_token',
    'jwt',
    'authorization',
    'cookie',
    'session',
    'sessionid',
    'session_id',
    'csrf_token',
    'x-csrf-token',
    'private_key',
    'privatekey',
    'passphrase',
    'salt',
    'hash',
    'signature',
    'credit_card',
    'creditcard',
    'cc_number',
    'card_number',
    'cvv',
    'cvc',
    'ssn',
    'social_security',
    'pin',
    'security_answer',
    'security_question',
    'invitecode'
]);

// Patterns for sensitive data in strings
const SENSITIVE_PATTERNS = [
    /Bearer\s+[A-Za-z0-9\-_]+/gi,           // Bearer tokens
    /password\s*[=:]\s*[^\s]+/gi,           // password=value
    /token\s*[=:]\s*[^\s]+/gi,              // token=value
    /key\s*[=:]\s*[^\s]+/gi,                // key=value
    /\b[A-Fa-f0-9]{32,}\b/g,                // Long hex strings (likely hashes/tokens)
    /\b[A-Za-z0-9+/]{20,}={0,2}\b/g,        // Base64-like strings
    /(?:4[0-9]{12}(?:[0-9]{3})?|5[1-5][0-9]{14}|3[47][0-9]{13}|3[0-9]{13}|6(?:011|5[0-9]{2})[0-9]{12})/g // Credit card patterns
];

/**
 * Sanitizes an object by removing or redacting sensitive fields
 * @param {any} data - Data to sanitize
 * @param {Object} options - Sanitization options
 * @param {string} options.redactWith - String to replace sensitive data with
 * @param {number} options.maxDepth - Maximum recursion depth
 * @returns {any} Sanitized data
 */
export function sanitizeData(data, options = {}) {
    const { redactWith = '[REDACTED]', maxDepth = 10 } = options;
    
    return sanitizeRecursive(data, redactWith, 0, maxDepth, new WeakSet());
}

/**
 * Recursively sanitizes data structures
 * @private
 */
function sanitizeRecursive(data, redactWith, depth, maxDepth, visited) {
    // Prevent infinite recursion
    if (depth > maxDepth) {
        return '[MAX_DEPTH_REACHED]';
    }
    
    // Handle null/undefined
    if (data === null || data === undefined) {
        return data;
    }
    
    // Handle circular references
    if (typeof data === 'object' && visited.has(data)) {
        return '[CIRCULAR_REF]';
    }
    
    // Handle primitives
    if (typeof data !== 'object') {
        return sanitizeString(String(data), redactWith);
    }
    
    // Mark object as visited
    if (typeof data === 'object') {
        visited.add(data);
    }
    
    // Handle arrays
    if (Array.isArray(data)) {
        return data.map(item => sanitizeRecursive(item, redactWith, depth + 1, maxDepth, visited));
    }
    
    // Handle objects
    const sanitized = {};
    for (const [key, value] of Object.entries(data)) {
        const lowerKey = key.toLowerCase();
        
        if (SENSITIVE_FIELDS.has(lowerKey)) {
            // Redact sensitive fields completely
            sanitized[key] = redactWith;
        } else if (isSensitiveKey(key)) {
            // Additional check for sensitive key patterns
            sanitized[key] = redactWith;
        } else {
            // Recursively sanitize the value
            sanitized[key] = sanitizeRecursive(value, redactWith, depth + 1, maxDepth, visited);
        }
    }
    
    return sanitized;
}

/**
 * Sanitizes strings by removing sensitive patterns
 * @private
 */
function sanitizeString(str, redactWith) {
    if (typeof str !== 'string') {
        return str;
    }
    
    let sanitized = str;
    
    // Apply pattern-based redaction
    for (const pattern of SENSITIVE_PATTERNS) {
        sanitized = sanitized.replace(pattern, redactWith);
    }
    
    return sanitized;
}

/**
 * Checks if a key name suggests sensitive data
 * @private
 */
function isSensitiveKey(key) {
    const lowerKey = key.toLowerCase();
    
    // Check for patterns in key names
    const sensitiveKeyPatterns = [
        /password/i,
        /secret/i,
        /token/i,
        /key$/i,
        /auth/i,
        /credential/i,
        /private/i
    ];
    
    return sensitiveKeyPatterns.some(pattern => pattern.test(lowerKey));
}

/**
 * Sanitizes authentication-related data specifically
 * @param {Object} authData - Authentication data to sanitize
 * @returns {Object} Sanitized authentication data
 */
export function sanitizeAuthData(authData) {
    if (!authData || typeof authData !== 'object') {
        return authData;
    }
    
    return {
        ...authData,
        // Always redact these auth-specific fields
        password: '[REDACTED]',
        token: '[REDACTED]',
        refreshToken: '[REDACTED]',
        accessToken: '[REDACTED]',
        sessionToken: '[REDACTED]',
        secret: '[REDACTED]',
        hash: '[REDACTED]',
        salt: '[REDACTED]',
        // Keep non-sensitive fields
        email: authData.email,
        username: authData.username,
        userId: authData.userId,
        ip: authData.ip,
        userAgent: authData.userAgent ? sanitizeUserAgent(authData.userAgent) : undefined
    };
}

/**
 * Sanitizes user agent strings (keep basic info, remove potential tracking data)
 * @param {string} userAgent - User agent string
 * @returns {string} Sanitized user agent
 */
function sanitizeUserAgent(userAgent) {
    if (!userAgent || typeof userAgent !== 'string') {
        return '[INVALID_USER_AGENT]';
    }
    
    // Keep basic browser/OS info but remove detailed version numbers and tracking info
    const sanitized = userAgent
        .replace(/\([^)]*\)/g, '(...)') // Remove detailed system info in parentheses
        .replace(/\/[\d.]+/g, '/X.X')   // Replace version numbers
        .substring(0, 100);             // Limit length
    
    return sanitized || '[REDACTED_USER_AGENT]';
}

/**
 * Sanitizes HTTP headers by removing sensitive ones
 * @param {Object} headers - HTTP headers object
 * @returns {Object} Sanitized headers
 */
export function sanitizeHeaders(headers) {
    if (!headers || typeof headers !== 'object') {
        return {};
    }
    
    const sanitized = {};
    const sensitiveHeaders = new Set([
        'authorization',
        'cookie',
        'set-cookie',
        'x-auth-token',
        'x-api-key',
        'x-access-token',
        'x-csrf-token',
        'x-xsrf-token'
    ]);
    
    for (const [key, value] of Object.entries(headers)) {
        const lowerKey = key.toLowerCase();
        
        if (sensitiveHeaders.has(lowerKey) || isSensitiveKey(key)) {
            sanitized[key] = '[REDACTED]';
        } else if (lowerKey === 'user-agent') {
            sanitized[key] = sanitizeUserAgent(value);
        } else {
            sanitized[key] = value;
        }
    }
    
    return sanitized;
}

/**
 * Creates a safe version of request/response data for logging
 * @param {Object} data - Request/response data
 * @returns {Object} Sanitized data safe for logging
 */
export function sanitizeRequestData(data) {
    if (!data || typeof data !== 'object') {
        return data;
    }
    
    return {
        method: data.method,
        url: sanitizeUrl(data.url),
        headers: sanitizeHeaders(data.headers),
        query: sanitizeData(data.query),
        body: sanitizeData(data.body),
        // Remove raw body content that might contain sensitive data
        rawBody: data.rawBody ? '[REDACTED_RAW_BODY]' : undefined,
        timestamp: data.timestamp,
        ip: data.ip,
        userAgent: sanitizeUserAgent(data.userAgent)
    };
}

/**
 * Sanitizes URLs by removing sensitive query parameters
 * @param {string} url - URL to sanitize
 * @returns {string} Sanitized URL
 */
function sanitizeUrl(url) {
    if (!url || typeof url !== 'string') {
        return url;
    }
    
    try {
        const urlObj = new URL(url, 'http://localhost'); // Provide base for relative URLs
        const params = new URLSearchParams(urlObj.search);
        
        // Remove sensitive query parameters
        for (const [key] of params) {
            if (SENSITIVE_FIELDS.has(key.toLowerCase()) || isSensitiveKey(key)) {
                params.set(key, '[REDACTED]');
            }
        }
        
        urlObj.search = params.toString();
        return urlObj.pathname + urlObj.search + urlObj.hash;
    } catch {
        // If URL parsing fails, do basic string sanitization
        return sanitizeString(url, '[REDACTED]');
    }
}

/**
 * Validates that data is safe for audit logging
 * @param {any} data - Data to validate
 * @returns {boolean} True if data appears to be sanitized
 */
export function isDataSanitized(data) {
    const serialized = JSON.stringify(data);
    
    // Check for common sensitive patterns that shouldn't appear in sanitized data
    const unsafePatterns = [
        /password.*[^[].*[^\]]/i,  // password fields with actual values
        /Bearer\s+[A-Za-z0-9]/i,  // Bearer tokens
        /\b[A-Fa-f0-9]{32,}\b/    // Long hex strings
    ];
    
    return !unsafePatterns.some(pattern => pattern.test(serialized));
}

export function redactLoggedRequestUrl(url) {
    const normalized = String(url ?? '');
    const queryIndex = normalized.indexOf('?');
    return queryIndex === -1 ? normalized : normalized.slice(0, queryIndex);
}

export default {
    sanitizeData,
    sanitizeAuthData,
    sanitizeHeaders,
    sanitizeRequestData,
    isDataSanitized,
    redactLoggedRequestUrl
};

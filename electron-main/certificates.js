// electron-main/certificates.js
// Owns the certificate-trust policy: fingerprint/trust helpers, the four cert
// IPC handlers (add-trusted-url, csp-violation, add-certificate-pin,
// clear-trusted-certificates), and the policy bodies for
// app.on('certificate-error') and ses.setCertificateVerifyProc. main.js keeps
// Electron event registration and ownership of the shared trust state
// (allowedUrls / trustedCertFingerprints / productionCertificates), which is
// injected here by reference.

function createCertificatePolicy({
    ipcMain,
    dialog,
    validateSender,
    createIpcSenderRejectedResult,
    securityLogger,
    isDevelopment,
    certificateValidationMode,
    CERT_VALIDATION,
    allowedUrls,
    trustedCertFingerprints,
    productionCertificates,
    safeParseUrl,
    normalizeOriginForComparison
}) {
    if (!ipcMain || typeof ipcMain.handle !== 'function' || typeof ipcMain.on !== 'function') {
        throw new Error('[createCertificatePolicy] missing dependency: ipcMain');
    }
    if (!dialog || typeof dialog.showMessageBox !== 'function') {
        throw new Error('[createCertificatePolicy] missing dependency: dialog');
    }
    if (typeof validateSender !== 'function') {
        throw new Error('[createCertificatePolicy] missing dependency: validateSender');
    }
    if (typeof createIpcSenderRejectedResult !== 'function') {
        throw new Error('[createCertificatePolicy] missing dependency: createIpcSenderRejectedResult');
    }
    if (
        !securityLogger ||
        typeof securityLogger.debug !== 'function' ||
        typeof securityLogger.info !== 'function' ||
        typeof securityLogger.warn !== 'function' ||
        typeof securityLogger.error !== 'function'
    ) {
        throw new Error('[createCertificatePolicy] missing dependency: securityLogger');
    }
    if (typeof isDevelopment !== 'boolean') {
        throw new Error('[createCertificatePolicy] missing dependency: isDevelopment');
    }
    if (typeof certificateValidationMode !== 'string') {
        throw new Error('[createCertificatePolicy] missing dependency: certificateValidationMode');
    }
    if (!CERT_VALIDATION || typeof CERT_VALIDATION !== 'object') {
        throw new Error('[createCertificatePolicy] missing dependency: CERT_VALIDATION');
    }
    if (!(allowedUrls instanceof Set)) {
        throw new Error('[createCertificatePolicy] missing dependency: allowedUrls');
    }
    if (!(trustedCertFingerprints instanceof Map)) {
        throw new Error('[createCertificatePolicy] missing dependency: trustedCertFingerprints');
    }
    if (!(productionCertificates instanceof Map)) {
        throw new Error('[createCertificatePolicy] missing dependency: productionCertificates');
    }
    if (typeof safeParseUrl !== 'function') {
        throw new Error('[createCertificatePolicy] missing dependency: safeParseUrl');
    }
    if (typeof normalizeOriginForComparison !== 'function') {
        throw new Error('[createCertificatePolicy] missing dependency: normalizeOriginForComparison');
    }

/**
 * Calculate SHA-256 fingerprint of a certificate
 * @param {Electron.Certificate} certificate - The certificate object
 * @returns {string} SHA-256 fingerprint
 */
function calculateCertificateFingerprint(certificate) {
    const crypto = require('crypto');
    // Create hash from certificate data (DER format)
    const hash = crypto.createHash('sha256');
    hash.update(Buffer.from(certificate.data));
    return hash.digest('hex').toUpperCase();
}

/**
 * Validate certificate properties for development mode
 * @param {Electron.Certificate} certificate - Certificate to validate
 * @param {string} url - URL being accessed
 * @returns {Object} Validation result
 */
function validateDevelopmentCertificate(certificate, url) {
    const now = new Date();
    const validFrom = new Date(certificate.validStart * 1000);
    const validTo = new Date(certificate.validExpiry * 1000);

    // In development mode, we're more lenient with certificate validation
    // Log certificate dates for debugging but don't reject based on expiry
    console.log('🔒 Certificate dates:', {
        now: now.toISOString(),
        validFrom: validFrom.toISOString(),
        validTo: validTo.toISOString(),
        isExpired: now > validTo,
        notYetValid: now < validFrom
    });

    // For development with trusted URLs, allow expired/self-signed certificates.
    // Trust is anchored by the callers, not here: this function only runs after the
    // request's hostname has already been approved into allowedUrls (explicit user
    // consent dialog) and checked against the per-hostname isCertificateTrusted()
    // fingerprint cache. Comparing certificate.subjectName against url's hostname
    // would add no security value on top of that per-hostname binding, and would
    // break the case this mode exists for: self-signed local dev certs whose subject
    // never matches an arbitrary dev hostname/IP. Dev-only: certificateValidationMode
    // is STRICT (hostname-keyed productionCertificates pinning) whenever !isDevelopment.
    const subjectName = certificate.subjectName || '';
    const issuerName = certificate.issuerName || '';

    return {
        isValid: true,
        reason: 'Trusted development certificate (validation bypassed)',
        fingerprint: calculateCertificateFingerprint(certificate),
        subject: subjectName,
        issuer: issuerName,
        validFrom: validFrom.toISOString(),
        validTo: validTo.toISOString()
    };
}

/**
 * Check if a certificate fingerprint is trusted
 * @param {string} fingerprint - Certificate SHA-256 fingerprint
 * @param {string} url - URL being accessed
 * @returns {boolean} Whether the certificate is trusted
 */
function isCertificateTrusted(fingerprint, url) {
    const hostname = new URL(url).hostname;
    const trustedFingerprints = trustedCertFingerprints.get(hostname);

    if (!trustedFingerprints) {
        return false;
    }

    // Check if fingerprint exists and hasn't expired
    const certInfo = trustedFingerprints.get(fingerprint);
    if (!certInfo) {
        return false;
    }

    // Check if trust has expired (development certificates expire after 30 days)
    const trustExpiry = new Date(certInfo.trustedAt.getTime() + (30 * 24 * 60 * 60 * 1000));
    return new Date() < trustExpiry;
}

/**
 * Store a trusted certificate fingerprint
 * @param {string} fingerprint - Certificate SHA-256 fingerprint
 * @param {string} url - URL the certificate is for
 * @param {Object} certDetails - Certificate details
 */
function storeTrustedCertificate(fingerprint, url, certDetails) {
    const hostname = new URL(url).hostname;

    if (!trustedCertFingerprints.has(hostname)) {
        trustedCertFingerprints.set(hostname, new Map());
    }

    trustedCertFingerprints.get(hostname).set(fingerprint, {
        trustedAt: new Date(),
        details: certDetails,
        url: url
    });

    securityLogger.info('Certificate fingerprint stored for development', {
        hostname,
        fingerprint: fingerprint.substring(0, 16) + '...', // Log partial fingerprint for privacy
        subject: certDetails.subject,
        validTo: certDetails.validTo
    });
}

function registerDevelopmentTrustOrigin(urlString) {
    const parsedUrl = safeParseUrl(urlString);
    if (!parsedUrl) {
        return null;
    }

    const secureProtocol = parsedUrl.protocol === 'wss:' ? 'https:' : parsedUrl.protocol;
    if (secureProtocol !== 'https:') {
        return null;
    }

    const httpsUrl = `https://${parsedUrl.host}`;
    const wssUrl = `wss://${parsedUrl.host}`;
    allowedUrls.add(httpsUrl);
    allowedUrls.add(wssUrl);
    allowedUrls.add(`${wssUrl}/ws`);
    return { httpsUrl, wssUrl };
}


/**
 * Log certificate validation decision with full security context
 * @param {string} decision - 'ACCEPTED' or 'REJECTED'
 * @param {string} url - URL being accessed
 * @param {string} error - Certificate error
 * @param {Object} certificate - Certificate object
 * @param {string} reason - Reason for decision
 * @param {Object} additionalInfo - Additional security information
 */
function logCertificateDecision(decision, url, error, certificate, reason, additionalInfo = {}) {
    const logEntry = {
        timestamp: new Date().toISOString(),
        decision,
        url,
        hostname: new URL(url).hostname,
        certificateError: error,
        validationMode: certificateValidationMode,
        reason,
        certificate: {
            subject: certificate.subjectName || 'Unknown',
            issuer: certificate.issuerName || 'Unknown',
            fingerprint: calculateCertificateFingerprint(certificate).substring(0, 16) + '...', // Partial for privacy
            validFrom: certificate.validStart ? new Date(certificate.validStart * 1000).toISOString() : 'Unknown',
            validTo: certificate.validExpiry ? new Date(certificate.validExpiry * 1000).toISOString() : 'Unknown'
        },
        ...additionalInfo
    };

    securityLogger.warn(`Certificate ${decision}: ${reason}`, logEntry);

    // Also log to console for immediate visibility during development
    if (isDevelopment) {
        console.warn(`🔒 Certificate ${decision}: ${url} - ${reason}`);
    }
}

function addDevelopmentCertificateAllowedUrls(urlString, source = 'runtime') {
    if (!isDevelopment || !urlString || typeof urlString !== 'string') {
        return [];
    }

    let parsed = safeParseUrl(urlString);
    if (!parsed) {
        parsed = safeParseUrl(`https://${urlString}`);
    }
    if (!parsed?.host) {
        return [];
    }

    const addedUrls = [];
    const addAllowedUrl = (candidate) => {
        if (!candidate || allowedUrls.has(candidate)) {
            return;
        }
        allowedUrls.add(candidate);
        addedUrls.push(candidate);
    };

    if (parsed.protocol === 'http:') {
        addAllowedUrl(`http://${parsed.host}`);
        addAllowedUrl(`ws://${parsed.host}`);
        addAllowedUrl(`ws://${parsed.host}/ws`);
    } else {
        addAllowedUrl(`https://${parsed.host}`);
        addAllowedUrl(`wss://${parsed.host}`);
        addAllowedUrl(`wss://${parsed.host}/ws`);
    }

    if (addedUrls.length > 0) {
        securityLogger.info('Development certificate URLs allowed', {
            source,
            addedUrls,
            totalAllowedUrls: allowedUrls.size
        });
    }

    return addedUrls;
}

/**
 * Enhanced IPC handler for adding trusted URLs with security validation
 * Only allows trusted URLs in development mode with comprehensive validation
 */
ipcMain.handle('add-trusted-url', async (event, url) => {
    // Security: Validate sender origin
    if (!validateSender(event.senderFrame, 'add-trusted-url')) {
        securityLogger.warn('Unauthorized add-trusted-url attempt', {
            sender: event.senderFrame?.url || 'unknown',
            attemptedUrl: url
        });
        return createIpcSenderRejectedResult('add-trusted-url');
    }

    // Trust-list additions are a development-only convenience; production
    // certificate validation is handled by the certificate-error flow, so a
    // production call is an expected no-op, not a failure.
    if (!isDevelopment) {
        securityLogger.info('add-trusted-url skipped in production mode', {
            url,
            environment: certificateValidationMode,
            sender: event.senderFrame?.url
        });
        return { skipped: true, reason: 'URL trust modification not allowed in production' };
    }

    // Security: Type and basic validation
    if (!url || typeof url !== 'string') {
        return { success: false, error: 'No URL provided' };
    }

    // Security: Limit URL length to prevent DoS
    if (url.length > 2048) {
        return { success: false, error: 'URL too long' };
    }

    // Security: Remove any control characters
    const sanitizedUrl = url.replace(/[\x00-\x1F\x7F]/g, '');
    if (sanitizedUrl !== url) {
        securityLogger.warn('Control characters stripped from URL', {
            originalLength: url.length,
            sanitizedLength: sanitizedUrl.length
        });
    }

    try {
        // For IP addresses, we need to ensure the URL is properly formatted
        let urlToParse = sanitizedUrl;

        // If it doesn't have a protocol, add one
        if (!sanitizedUrl.startsWith('http://') && !sanitizedUrl.startsWith('https://') && !sanitizedUrl.startsWith('ws://') && !sanitizedUrl.startsWith('wss://')) {
            urlToParse = `https://${sanitizedUrl}`;
        }

        const urlObj = new URL(urlToParse);

        // Security: Validate protocol is allowed
        const allowedProtocols = ['http:', 'https:', 'ws:', 'wss:'];
        if (!allowedProtocols.includes(urlObj.protocol)) {
            securityLogger.warn('Invalid protocol in add-trusted-url', {
                url: sanitizedUrl,
                protocol: urlObj.protocol
            });
            return { success: false, error: 'Invalid protocol' };
        }

        const baseUrl = `${urlObj.protocol}//${urlObj.host}`;
        const hostname = urlObj.hostname;

        // Security: Enhanced hostname validation for development
        if (!hostname ||
            hostname.includes('..') ||
            hostname.startsWith('.') ||
            hostname.endsWith('.') ||
            hostname.length > 253) {
            securityLogger.warn('Invalid hostname format in add-trusted-url', {
                url: sanitizedUrl,
                hostname
            });
            return { success: false, error: 'Invalid hostname format' };
        }

        // Security: Validate hostname characters (allow alphanumeric, dots, hyphens, brackets for IPv6)
        const hostnameRegex = /^[a-zA-Z0-9.\-:\[\]]+$/;
        if (!hostnameRegex.test(hostname)) {
            securityLogger.warn('Invalid hostname characters in add-trusted-url', {
                url: sanitizedUrl,
                hostname
            });
            return { success: false, error: 'Invalid hostname characters' };
        }

        // Security: In development mode, allow any well-formed URL for certificate bypass
        // Production mode is already blocked above - no need for IP/port guessing
        securityLogger.info('Adding development trusted URL', {
            url,
            hostname,
            port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
            protocol: urlObj.protocol
        });

        // Add both HTTPS and WSS variants
        const httpsUrl = baseUrl.startsWith('wss://') ? baseUrl.replace('wss://', 'https://') : baseUrl;
        const wssUrl = httpsUrl.replace('https://', 'wss://');

        allowedUrls.add(httpsUrl);
        allowedUrls.add(wssUrl);
        allowedUrls.add(`${wssUrl}/ws`); // WebSocket endpoint

        securityLogger.info('Development trusted URLs added', {
            originalUrl: url,
            addedUrls: [httpsUrl, wssUrl, `${wssUrl}/ws`],
            hostname,
            port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
            totalTrustedUrls: allowedUrls.size
        });

        console.log('✅ Added development trusted URLs:', httpsUrl, wssUrl, `${wssUrl}/ws`);
        console.log('📝 Current allowed URLs:', Array.from(allowedUrls));

        return { success: true, urls: [httpsUrl, wssUrl, `${wssUrl}/ws`] };

    } catch (error) {
        securityLogger.error('Error parsing URL in add-trusted-url', {
            url,
            error: error.message,
            stack: error.stack
        });
        return { success: false, error: 'Invalid URL format' };
    }
});

ipcMain.on('csp-violation', (event, violationDetails) => {
    // Security: Validate sender origin
    if (!validateSender(event.senderFrame, 'csp-violation')) {
        return;
    }

    try {
        securityLogger.warn('CSP violation reported', {
            blockedURI: violationDetails?.blockedURI || 'unknown',
            violatedDirective: violationDetails?.violatedDirective || 'unknown',
            documentURI: violationDetails?.documentURI || 'unknown',
            originalPolicy: violationDetails?.originalPolicy || 'unknown',
            sourceFile: violationDetails?.sourceFile || 'unknown',
            lineNumber: violationDetails?.lineNumber ?? null,
            columnNumber: violationDetails?.columnNumber ?? null
        });
    } catch (error) {
        securityLogger.error('Failed to log CSP violation', {
            error: error.message
        });
    }
});

/**
 * IPC handler to manage certificate pins for production (admin only)
 */
ipcMain.handle('add-certificate-pin', async (event, hostname, fingerprint, metadata) => {
    // Security: Validate sender origin
    if (!validateSender(event.senderFrame, 'add-certificate-pin')) {
        securityLogger.error('Unauthorized add-certificate-pin attempt', {
            sender: event.senderFrame?.url || 'unknown',
            hostname
        });
        return createIpcSenderRejectedResult('add-certificate-pin');
    }

    // Security: Only allow in development for testing certificate pins
    if (!isDevelopment) {
        securityLogger.error('add-certificate-pin called in production mode', {
            hostname,
            environment: certificateValidationMode
        });
        return { success: false, error: 'Certificate pin modification not allowed in production runtime' };
    }

    if (!hostname || !fingerprint) {
        return { success: false, error: 'Hostname and fingerprint required' };
    }

    try {
        // Validate fingerprint format (SHA-256 hex)
        if (!/^[0-9A-Fa-f]{64}$/.test(fingerprint)) {
            return { success: false, error: 'Invalid fingerprint format - must be 64 character hex string' };
        }

        productionCertificates.set(hostname, {
            fingerprint: fingerprint.toUpperCase(),
            pinnedAt: new Date().toISOString(),
            metadata: metadata || {}
        });

        securityLogger.info('Certificate pin configured for testing', {
            hostname,
            fingerprint: fingerprint.substring(0, 16) + '...', // Partial for logs
            pinnedAt: new Date().toISOString()
        });

        return { success: true };

    } catch (error) {
        securityLogger.error('Error adding certificate pin', {
            hostname,
            error: error.message
        });
        return { success: false, error: 'Failed to add certificate pin' };
    }
});

/**
 * IPC handler to clear trusted certificates (development only)
 */
ipcMain.handle('clear-trusted-certificates', async (event, hostname) => {
    // Security: Validate sender origin
    if (!validateSender(event.senderFrame, 'clear-trusted-certificates')) {
        return createIpcSenderRejectedResult('clear-trusted-certificates');
    }

    if (!isDevelopment) {
        return { success: false, error: 'Not allowed in production' };
    }

    try {
        if (hostname) {
            // Clear specific hostname
            trustedCertFingerprints.delete(hostname);
            securityLogger.info('Cleared trusted certificates for hostname', { hostname });
        } else {
            // Clear all trusted certificates
            trustedCertFingerprints.clear();
            securityLogger.info('Cleared all trusted development certificates');
        }

        return { success: true };
    } catch (error) {
        securityLogger.error('Error clearing trusted certificates', {
            hostname,
            error: error.message
        });
        return { success: false, error: 'Failed to clear certificates' };
    }
});

/**
 * Secure certificate validation handler with environment-aware security
 *
 * SECURITY ARCHITECTURE:
 * - PRODUCTION: Strict validation with certificate pinning
 * - DEVELOPMENT: Secure self-signed certificate handling with user confirmation
 * - NEVER: Blind certificate acceptance
 */
const handleCertificateError = async (event, webContents, url, error, certificate, callback) => {
    // Prevent default behavior - we'll make the decision explicitly
    event.preventDefault();

    console.log('🔒 Certificate error event triggered for:', url, 'error:', error);

    const hostname = new URL(url).hostname;
    const fingerprint = calculateCertificateFingerprint(certificate);

    console.log('🔒 Certificate details:', {
        hostname,
        fingerprint: fingerprint.substring(0, 16) + '...',
        validationMode: certificateValidationMode
    });

    try {
        // PRODUCTION MODE: Strict certificate validation
        if (certificateValidationMode === CERT_VALIDATION.STRICT) {
            // Check certificate pinning for production servers
            const pinnedCert = productionCertificates.get(hostname);

            if (pinnedCert && pinnedCert.fingerprint === fingerprint) {
                logCertificateDecision('ACCEPTED', url, error, certificate, 'Valid pinned production certificate', {
                    pinnedAt: pinnedCert.pinnedAt,
                    validationMode: 'certificate-pinning'
                });
                callback(true);
                return;
            }

            // In production, reject all certificates that aren't pinned
            logCertificateDecision('REJECTED', url, error, certificate, 'Certificate not pinned for production server', {
                expectedFingerprint: pinnedCert?.fingerprint || 'No pin configured',
                actualFingerprint: fingerprint,
                securityLevel: 'STRICT'
            });
            callback(false);
            return;
        }

        // DEVELOPMENT MODE: Secure self-signed certificate handling
        if (certificateValidationMode === CERT_VALIDATION.DEVELOPMENT) {

            // Check if URL is in allowed list (compare normalized origins, not prefixes)
            const urlOrigin = normalizeOriginForComparison(url);
            let isAllowedUrl = false;
            for (const allowedUrl of allowedUrls) {
                const allowedOrigin = normalizeOriginForComparison(allowedUrl);
                if (urlOrigin && allowedOrigin && urlOrigin === allowedOrigin) {
                    isAllowedUrl = true;
                    break;
                }
            }

            if (!isAllowedUrl) {
                // In development mode, prompt user to add URL to allowlist
                const urlObj = new URL(url);
                const baseUrl = `${urlObj.protocol}//${urlObj.host}`;

                const response = await dialog.showMessageBox(null, {
                    type: 'question',
                    buttons: ['Trust This Server', 'Reject'],
                    defaultId: 1,
                    title: 'New Development Server',
                    message: `Trust development server at ${baseUrl}?`,
                    detail: `URL: ${url}\n\nThis server is not in your trusted list.\nAdd it to allow certificate prompts for this server.`,
                    cancelId: 1
                });

                if (response.response === 0) {
                    // Add to allowed URLs
                    const httpsUrl = baseUrl.startsWith('wss://') ? baseUrl.replace('wss://', 'https://') : baseUrl;
                    const wssUrl = httpsUrl.replace('https://', 'wss://');
                    allowedUrls.add(httpsUrl);
                    allowedUrls.add(wssUrl);
                    allowedUrls.add(`${wssUrl}/ws`);
                    console.log('✅ User added trusted server:', baseUrl);
                    // Continue to certificate validation below
                } else {
                    logCertificateDecision('REJECTED', url, error, certificate, 'User declined to trust server', {
                        allowedUrls: Array.from(allowedUrls)
                    });
                    callback(false);
                    return;
                }
            }

            // Check if certificate is already trusted
            if (isCertificateTrusted(fingerprint, url)) {
                logCertificateDecision('ACCEPTED', url, error, certificate, 'Previously trusted development certificate', {
                    fingerprint: fingerprint.substring(0, 16) + '...',
                    trustStatus: 'cached'
                });
                callback(true);
                return;
            }

            // Validate certificate properties
            const validation = validateDevelopmentCertificate(certificate, url);

            if (!validation.isValid) {
                logCertificateDecision('REJECTED', url, error, certificate, validation.reason, {
                    validationDetails: validation.details,
                    securityCheck: 'development-certificate-validation'
                });
                callback(false);
                return;
            }

            // Show user confirmation dialog for new certificates
            const response = await dialog.showMessageBox(null, {
                type: 'warning',
                buttons: ['Accept Once', 'Trust Permanently', 'Reject'],
                defaultId: 2, // Default to Reject for security
                title: 'Development Certificate Confirmation',
                message: `Accept certificate for development server?`,
                detail: `URL: ${url}\n` +
                       `Hostname: ${hostname}\n` +
                       `Subject: ${certificate.subjectName || 'Unknown'}\n` +
                       `Issuer: ${certificate.issuerName || 'Unknown'}\n` +
                       `Valid: ${validation.validFrom} to ${validation.validTo}\n` +
                       `Fingerprint: ${fingerprint.substring(0, 32)}...\n\n` +
                       `This certificate failed standard validation (${error}).\n` +
                       `Only accept if you trust this development server.`,
                cancelId: 2
            });

            if (response.response === 0) {
                // Accept once - don't store fingerprint
                logCertificateDecision('ACCEPTED', url, error, certificate, 'User accepted certificate for single session', {
                    userDecision: 'accept-once',
                    sessionOnly: true
                });
                callback(true);
                return;
            } else if (response.response === 1) {
                // Trust permanently - store fingerprint
                storeTrustedCertificate(fingerprint, url, validation);
                logCertificateDecision('ACCEPTED', url, error, certificate, 'User trusted certificate permanently', {
                    userDecision: 'trust-permanently',
                    stored: true
                });
                callback(true);
                return;
            } else {
                // User rejected or closed dialog
                logCertificateDecision('REJECTED', url, error, certificate, 'User rejected certificate', {
                    userDecision: 'rejected'
                });
                callback(false);
                return;
            }
        }

        // Fallback: Reject unknown validation modes
        logCertificateDecision('REJECTED', url, error, certificate, 'Unknown validation mode or invalid configuration', {
            validationMode: certificateValidationMode,
            configError: true
        });
        callback(false);

    } catch (validationError) {
        // Security: Always reject on validation errors
        securityLogger.error('Certificate validation error', {
            url,
            error: validationError.message,
            stack: validationError.stack
        });

        logCertificateDecision('REJECTED', url, error, certificate, 'Certificate validation system error', {
            systemError: validationError.message
        });
        callback(false);
    }
};

// Policy body for ses.setCertificateVerifyProc; registration stays in
// main.js createWindow.
const certificateVerifyProc = async (request, callback) => {
        const { hostname, certificate, verificationResult, errorCode } = request;

        // If certificate is valid, accept it
        if (verificationResult === 'net::OK' || errorCode === 0) {
            callback(0); // Accept
            return;
        }

        console.log('🔒 [Session] Certificate verification for:', hostname, 'result:', verificationResult);

        // DEVELOPMENT MODE: Allow trusted self-signed certificates
        if (certificateValidationMode === CERT_VALIDATION.DEVELOPMENT) {
            const baseUrl = `https://${hostname}`;

            const fingerprint = calculateCertificateFingerprint(certificate);

            // Check if already trusted
            if (isCertificateTrusted(fingerprint, baseUrl)) {
                console.log('✅ [Session] Certificate already trusted for:', hostname);
                callback(0); // Accept
                return;
            }

            // Check if URL is in allowed list
            let isAllowedHost = false;
            for (const allowedUrl of allowedUrls) {
                try {
                    const allowedHostname = new URL(allowedUrl).hostname;
                    if (hostname === allowedHostname) {
                        isAllowedHost = true;
                        break;
                    }
                } catch (e) {
                    // Skip invalid URLs
                }
            }

            // If not in allowed list, first ask to add it
            if (!isAllowedHost) {
                const trustResponse = await dialog.showMessageBox(null, {
                    type: 'question',
                    buttons: ['Trust This Server', 'Reject'],
                    defaultId: 1,
                    title: 'New Development Server',
                    message: `Trust development server at ${hostname}?`,
                    detail: `This server is not in your trusted list.\n\n` +
                           `Hostname: ${hostname}\n\n` +
                           `Add it to allow connections to this server.`,
                    cancelId: 1
                });

                if (trustResponse.response === 0) {
                    // Add to allowed URLs
                    const httpsUrl = baseUrl;
                    const wssUrl = `wss://${hostname}`;
                    allowedUrls.add(httpsUrl);
                    allowedUrls.add(wssUrl);
                    allowedUrls.add(`${wssUrl}/ws`);
                    console.log('✅ [Session] User added trusted server:', hostname);
                    isAllowedHost = true;
                } else {
                    console.log('❌ [Session] User declined to trust server:', hostname);
                    callback(-2); // Reject
                    return;
                }
            }

            // Now handle the certificate
            const response = await dialog.showMessageBox(null, {
                type: 'warning',
                buttons: ['Accept Once', 'Trust Permanently', 'Reject'],
                defaultId: 2,
                title: 'Certificate Verification',
                message: `Accept certificate for ${hostname}?`,
                detail: `The certificate for this server could not be verified.\n\n` +
                       `Hostname: ${hostname}\n` +
                       `Subject: ${certificate.subjectName || 'Unknown'}\n` +
                       `Issuer: ${certificate.issuerName || 'Unknown'}\n` +
                       `Fingerprint: ${fingerprint.substring(0, 32)}...\n\n` +
                       `Error: ${verificationResult}\n\n` +
                       `Only accept if you trust this development server.`,
                cancelId: 2
            });

            if (response.response === 0) {
                console.log('✅ [Session] User accepted certificate once for:', hostname);
                callback(0); // Accept
                return;
            } else if (response.response === 1) {
                // Trust permanently
                storeTrustedCertificate(fingerprint, baseUrl, {
                    validFrom: certificate.validStart,
                    validTo: certificate.validExpiry
                });
                console.log('✅ [Session] User trusted certificate permanently for:', hostname);
                callback(0); // Accept
                return;
            }

            // User rejected
            console.log('❌ [Session] User rejected certificate for:', hostname);
            callback(-2); // Reject
            return;
        }

        // PRODUCTION MODE: reject invalid certificates
        console.log('❌ [Session] Certificate rejected for:', hostname);
        callback(-2); // Reject with certificate error
};

    return Object.freeze({
        addDevelopmentCertificateAllowedUrls,
        handleCertificateError,
        certificateVerifyProc
    });
}

module.exports = {
    createCertificatePolicy
};

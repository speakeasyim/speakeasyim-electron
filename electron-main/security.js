// Security/session/protocol policy owner: app:// privileged-scheme
// registration + protocol handler, Content-Security-Policy enforcement, IPC
// sender validation, embed-provider request-header policy, session permission
// handlers, and the security-logger level IPC. Certificate policy lives
// separately in electron-main/certificates.js.
const CONTENT_SECURITY_POLICY = [
    "default-src 'self' data: blob:",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "connect-src 'self' https: wss: http://localhost:* ws://localhost:* http://127.0.0.1:* ws://127.0.0.1:*",
    "img-src 'self' data: blob: https:",
    "media-src 'self' data: blob: https:",
    "frame-src 'self' blob: https://www.youtube.com https://youtube.com https://www.youtube-nocookie.com https://youtube-nocookie.com https://player.vimeo.com https://vimeo.com https://w.soundcloud.com https://soundcloud.com https://open.spotify.com https://twitframe.com https://www.instagram.com https://instagram.com https://www.tiktok.com https://tiktok.com https://embed.tiktok.com",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'"
].join('; ');

const EMBED_ALLOWED_HOSTS = [
    'www.youtube.com',
    'youtube.com',
    'www.youtube-nocookie.com',
    'youtube-nocookie.com',
    'player.vimeo.com',
    'vimeo.com',
    'w.soundcloud.com',
    'soundcloud.com',
    'open.spotify.com',
    'twitframe.com',
    'www.instagram.com',
    'instagram.com',
    'www.tiktok.com',
    'tiktok.com',
    'embed.tiktok.com'
];

function createSecurityPolicy({
    securityLogger,
    protocol,
    path,
    app,
    ipcMain,
    log
}) {
    if (!securityLogger
        || typeof securityLogger.warn !== 'function'
        || typeof securityLogger.info !== 'function'
        || typeof securityLogger.debug !== 'function'
        || typeof securityLogger.error !== 'function') {
        throw new Error('[createSecurityPolicy] missing dependency: securityLogger');
    }
    if (!protocol
        || typeof protocol.registerSchemesAsPrivileged !== 'function'
        || typeof protocol.handle !== 'function') {
        throw new Error('[createSecurityPolicy] missing dependency: protocol');
    }
    if (!path || typeof path.join !== 'function') {
        throw new Error('[createSecurityPolicy] missing dependency: path');
    }
    if (!app || typeof app.getAppPath !== 'function' || typeof app.getPath !== 'function') {
        throw new Error('[createSecurityPolicy] missing dependency: app');
    }
    if (!ipcMain || typeof ipcMain.handle !== 'function') {
        throw new Error('[createSecurityPolicy] missing dependency: ipcMain');
    }
    if (!log || typeof log.debug !== 'function') {
        throw new Error('[createSecurityPolicy] missing dependency: log');
    }

    // Security: trusted origin for IPC sender validation.
    const trustedOrigins = new Set(['app://']);
    let embedProviderRequestOrigin = null;

    // Register our custom app:// scheme as a secure, standard protocol.
    // Timing contract: main.js calls this at module load, before app ready.
    function registerPrivilegedSchemes() {
        protocol.registerSchemesAsPrivileged([
          {
            scheme: 'app',
            privileges: {
              standard: true,
              secure: true,
              supportFetchAPI: true,
              corsEnabled: true,
              stream: true
            }
          }
        ]);
    }

    function setupAppProtocol() {
      const fs = require('fs');
      const mimeByExt = (ext) => {
        switch (ext) {
          case '.html': return 'text/html; charset=utf-8';
          case '.js': return 'text/javascript; charset=utf-8';
          case '.mjs': return 'text/javascript; charset=utf-8';
          case '.css': return 'text/css; charset=utf-8';
          case '.json': return 'application/json; charset=utf-8';
          case '.svg': return 'image/svg+xml';
          case '.png': return 'image/png';
          case '.jpg':
          case '.jpeg': return 'image/jpeg';
          case '.gif': return 'image/gif';
          case '.webp': return 'image/webp';
          case '.ico': return 'image/x-icon';
          case '.woff': return 'font/woff';
          case '.woff2': return 'font/woff2';
          case '.ttf': return 'font/ttf';
          case '.eot': return 'application/vnd.ms-fontobject';
          case '.mp3': return 'audio/mpeg';
          case '.wav': return 'audio/wav';
          case '.ogg': return 'audio/ogg';
          case '.mp4': return 'video/mp4';
          case '.webm': return 'video/webm';
          case '.wasm': return 'application/wasm';
          default: return 'application/octet-stream';
        }
      };

      protocol.handle('app', async (request) => {
        try {
          const u = new URL(request.url);
          let relPath = decodeURIComponent(u.pathname || '/');
          relPath = relPath.replace(/^\/+/, '');
          if (!relPath || relPath === '/') relPath = 'index.html';

          const root = path.resolve(app.getAppPath());
          const fullPath = path.resolve(root, path.normalize(relPath));
          const relativePath = path.relative(root, fullPath);
          if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
            return new Response('Not found', { status: 404 });
          }

          const data = await fs.promises.readFile(fullPath);
          const type = mimeByExt(path.extname(fullPath).toLowerCase());
          return new Response(data, { headers: { 'content-type': type } });
        } catch (e) {
          console.error('[Protocol] app:// handler error:', e);
          return new Response('Not found', { status: 404 });
        }
      });
    }

    function enforceContentSecurityPolicy(ses) {
      if (!ses || typeof ses.webRequest === 'undefined') {
        securityLogger.warn('CSP enforcement skipped - session unavailable');
        return;
      }

      try {
        ses.webRequest.onHeadersReceived((details, callback) => {
          try {
            const headers = { ...details.responseHeaders };

            if (details.resourceType === 'mainFrame') {
              headers['Content-Security-Policy'] = [CONTENT_SECURITY_POLICY];
              headers['Referrer-Policy'] = ['strict-origin-when-cross-origin'];
              callback({ responseHeaders: headers });
              return;
            }

            callback({ responseHeaders: headers });
          } catch (handlerError) {
            securityLogger.error('CSP header handler error', {
              error: handlerError.message,
              url: details.url
            });
            callback({ responseHeaders: details.responseHeaders });
          }
        });
      } catch (error) {
        securityLogger.error('Failed to configure CSP enforcement', {
          error: error.message
        });
      }
    }

    function validateSender(senderFrame, operation) {
        try {
            if (!senderFrame || !senderFrame.url) {
                securityLogger.warn(`IPC Security: Missing sender frame for operation: ${operation}`);
                return false;
            }

            const senderUrl = senderFrame.url;
            const senderOrigin = normalizeOriginForComparison(senderUrl);

            const isTrusted = senderOrigin && trustedOrigins.has(senderOrigin);

            if (!isTrusted) {
                // Security violation - log the attempt but don't expose validation logic
                securityLogger.error(`IPC Security Violation: Untrusted origin attempted '${operation}'. Origin: ${senderUrl}`, {
                    trustedOrigins: Array.from(trustedOrigins)
                });
                return false;
            }

            // Log successful validation at debug level
            securityLogger.debug(`IPC Security: Validated sender for operation '${operation}'. Origin: ${senderUrl}`);
            return true;

        } catch (error) {
            securityLogger.error(`IPC Security: Error validating sender for operation '${operation}': ${error.message}`);
            return false;
        }
    }

    function createIpcSenderRejectedMessage(channel) {
        return `IPC sender validation rejected request for ${channel}`;
    }

    function createIpcSenderRejectedError(channel) {
        const error = new Error(createIpcSenderRejectedMessage(channel));
        error.code = 'IPC_SENDER_REJECTED';
        error.ipcChannel = channel;
        return error;
    }

    function createIpcSenderRejectedResult(channel, code = 'IPC_SENDER_REJECTED') {
        return {
            success: false,
            code,
            error: createIpcSenderRejectedMessage(channel)
        };
    }

    function safeParseUrl(urlString) {
        try {
            return new URL(urlString);
        } catch (_) {
            return null;
        }
    }

    function normalizeOriginForComparison(urlString) {
        const parsed = safeParseUrl(urlString);
        if (!parsed) return '';

        if (parsed.protocol === 'app:') return 'app://';
        return `${parsed.protocol}//${parsed.host}`;
    }

    function isTrustedFirstPartyOrigin(origin) {
        return Boolean(origin && trustedOrigins.has(origin));
    }

    function isAllowedEmbedHost(hostname) {
        if (!hostname) return false;
        return EMBED_ALLOWED_HOSTS.includes(hostname.toLowerCase());
    }

    function setupEmbedProviderRequestHeaders(ses) {
        if (!ses || typeof ses.webRequest?.onBeforeSendHeaders !== 'function') {
            securityLogger.warn('Embed provider request header policy skipped - session unavailable');
            return;
        }

        const embedProviderUrlPatterns = EMBED_ALLOWED_HOSTS.map((host) => `https://${host}/*`);

        ses.webRequest.onBeforeSendHeaders({ urls: embedProviderUrlPatterns }, (details, callback) => {
            try {
                if (details.resourceType !== 'subFrame') {
                    callback({ requestHeaders: details.requestHeaders });
                    return;
                }

                const requestUrl = safeParseUrl(details.url);
                const hostname = requestUrl?.hostname || '';
                if (!isAllowedEmbedHost(hostname)) {
                    callback({ requestHeaders: details.requestHeaders });
                    return;
                }

                if (!embedProviderRequestOrigin) {
                    securityLogger.warn('Embed provider request sent without referrer origin', {
                        hostname,
                        resourceType: details.resourceType
                    });
                    callback({ requestHeaders: details.requestHeaders });
                    return;
                }

                callback({
                    requestHeaders: {
                        ...details.requestHeaders,
                        Referer: `${embedProviderRequestOrigin}/`
                    }
                });
            } catch (error) {
                securityLogger.error('Embed provider request header policy failed', {
                    url: details.url,
                    resourceType: details.resourceType,
                    error: error?.message || String(error)
                });
                callback({ requestHeaders: details.requestHeaders });
            }
        });
    }

    function resolvePermissionRequestingUrl(details, webContents) {
        if (typeof details?.requestingUrl === 'string') {
            return details.requestingUrl;
        }

        if (webContents && typeof webContents.getURL === 'function') {
            const webContentsUrl = webContents.getURL();
            if (typeof webContentsUrl === 'string') {
                return webContentsUrl;
            }
        }

        return '';
    }

    function isDevelopmentRuntime() {
        if (process.env.NODE_ENV === 'development') {
            return true;
        }

        if (process.env.ELECTRON_IS_DEV) {
            return true;
        }

        if (!app.isPackaged) {
            return true;
        }

        return false;
    }

    function setupPermissionHandlers(ses) {
        if (!ses || typeof ses.setPermissionRequestHandler !== 'function') {
            securityLogger.warn('Permission handler skipped - session unavailable');
            return;
        }

        const firstPartyPermissions = new Set([
            'media',
            'display-capture',
            'fullscreen',
            'pointerLock',
            'mediaKeySystem',
            'protectedMediaIdentifier',
            'speaker-selection'
        ]);

        const embedPermissions = new Set([
            'fullscreen',
            'pointerLock',
            'mediaKeySystem',
            'protectedMediaIdentifier',
            'speaker-selection'
        ]);

        ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
            const requestingUrl = resolvePermissionRequestingUrl(details, webContents);
            const origin = normalizeOriginForComparison(requestingUrl);
            const hostname = safeParseUrl(requestingUrl)?.hostname || '';

            const isFirstParty = isTrustedFirstPartyOrigin(origin);
            const isEmbedHost = isAllowedEmbedHost(hostname);

            if (isFirstParty && firstPartyPermissions.has(permission)) {
                securityLogger.debug('Permission request allowed', {
                    permission,
                    origin,
                    hostname,
                    requestingUrl,
                    source: 'first-party'
                });
                callback(true);
                return;
            }

            if (isEmbedHost && embedPermissions.has(permission)) {
                securityLogger.debug('Permission request allowed for embed host', {
                    permission,
                    origin,
                    hostname,
                    requestingUrl
                });
                callback(true);
                return;
            }

            log.debug('[Security] Permission refused', { permission, origin, webContentsId: webContents?.id ?? null, handler: 'request' });
            securityLogger.warn('Permission request blocked', {
                permission,
                origin,
                hostname,
                requestingUrl,
                isEmbedHost,
                isFirstParty
            });
            callback(false);
        });

        // Add synchronous permission check handler for completeness
        // This handles permission checks that don't go through the async request handler
        ses.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
            if (permission === 'hid' || permission === 'serial' || permission === 'usb') {
                log.debug('[Security] Permission refused', { permission, origin: normalizeOriginForComparison(requestingOrigin), webContentsId: webContents?.id ?? null, handler: 'check' });
                return false;
            }
            const origin = normalizeOriginForComparison(requestingOrigin);
            const hostname = safeParseUrl(requestingOrigin)?.hostname || '';

            const isFirstParty = isTrustedFirstPartyOrigin(origin);
            const isEmbedHost = isAllowedEmbedHost(hostname);

            // Allow first-party permissions
            if (isFirstParty && firstPartyPermissions.has(permission)) {
                return true;
            }

            // Allow embed host permissions
            if (isEmbedHost && embedPermissions.has(permission)) {
                return true;
            }

            log.debug('[Security] Permission refused', { permission, origin, webContentsId: webContents?.id ?? null, handler: 'check' });
            return false;
        });
    }

    // IPC handler for updating security logger level
    ipcMain.handle('set-security-log-level', (event, level) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'set-security-log-level')) {
            return false;
        }

        try {
            if (level === 'none') {
                securityLogger.transports.console.level = false;
            } else {
                securityLogger.transports.console.level = level;
            }
            log.debug(`[Security] Updated security logger console level to: ${level}`);
            return true;
        } catch (error) {
            console.error('[Security] Failed to update security logger level:', error);
            return false;
        }
    });

    return Object.freeze({
        validateSender,
        createIpcSenderRejectedMessage,
        createIpcSenderRejectedError,
        createIpcSenderRejectedResult,
        safeParseUrl,
        normalizeOriginForComparison,
        setupAppProtocol,
        enforceContentSecurityPolicy,
        setupPermissionHandlers,
        setupEmbedProviderRequestHeaders,
        isDevelopmentRuntime,
        registerPrivilegedSchemes,
        setEmbedProviderRequestOrigin: (origin) => { embedProviderRequestOrigin = origin; },
        getTrustedOriginCount: () => trustedOrigins.size
    });
}

module.exports = { createSecurityPolicy };

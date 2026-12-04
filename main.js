// main.js
// Environment variables for development configuration only
require('dotenv').config();

const path = require('path');
const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, session, net, utilityProcess, protocol, clipboard, dialog, screen, powerMonitor, shell, crashReporter, webContents: electronWebContents } = require('electron');
const fs = require('fs');
const { resolveLinuxPasswordStore } = require('./electron-main/linuxPasswordStore');
const { createExternalLinkOpener } = require('./electron-main/externalLinks');
const { createRendererRecoveryPrompt } = require('./electron-main/rendererRecoveryPrompt');
const { createAppQuitNotice } = require('./electron-main/appQuitNotice');
const { parseLogSizeMegabytes } = require('./shared/logSizeContract.mjs');
const { resolveClientInstallIdentity } = require('./shared/clientInstallIdentity');

function readLinuxMediaDepsManifest() {
    const candidates = [
        process.resourcesPath ? path.join(process.resourcesPath, 'linux-media-deps.json') : null,
        path.join(__dirname, 'scripts', 'linux-media-deps.json')
    ].filter(Boolean);
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
            return JSON.parse(fs.readFileSync(candidate, 'utf8'));
        }
    }
    throw new Error(`Linux media dependency manifest missing. Checked: ${candidates.join(', ')}`);
}

const linuxMediaDeps = process.platform === 'linux'
    ? readLinuxMediaDepsManifest()
    : {
        runtimeRequired: {
            gstreamerElements: [],
            apt: [],
            rpm: []
        }
    };

const CLIENT_INSTALL_IDENTITY = resolveClientInstallIdentity(require('./package.json').speakeasyInstallIdentity);
const shouldMaximizeMainWindow = process.env.SPEAKEASY_MAIN_WINDOW_MAXIMIZED === '1';
app.commandLine.appendSwitch('force-fieldtrials', 'WebRTC-PacketBufferMaxSize/4096/');
const MAIN_WINDOW_PLACEMENT_PREFERENCE_KEY = 'window.mainWindowPlacement';
const APP_NAME = CLIENT_INSTALL_IDENTITY.appName;
const APP_ID = CLIENT_INSTALL_IDENTITY.appId;
const APP_DESKTOP_FILE_NAME = `${APP_ID}.desktop`;
const configuredLinuxDesktopFileName = readTrimmedEnv('SPEAKEASY_LINUX_DESKTOP_FILE');
const linuxDesktopFileName = configuredLinuxDesktopFileName
    ? configuredLinuxDesktopFileName
    : APP_DESKTOP_FILE_NAME;
const iconDirectory = app.isPackaged ? path.join(process.resourcesPath, 'icons') : path.join(__dirname, 'build', 'icons');
const APP_ICON_PATHS = {
    win32: path.join(iconDirectory, 'icon.ico'),
    linux: path.join(iconDirectory, 'icon.png'),
    darwin: path.join(iconDirectory, 'icon.png')
};

if (typeof app.setName === 'function') {
    app.setName(APP_NAME);
}

function readTrimmedEnv(name) {
    const value = process.env[name];
    return typeof value === 'string' ? value.trim() : '';
}

function resolveLinuxOzonePlatform() {
    const forcedPlatform = readTrimmedEnv('SPEAKEASY_LINUX_OZONE_PLATFORM').toLowerCase();
    if (forcedPlatform === 'wayland' || forcedPlatform === 'x11') {
        return forcedPlatform;
    }
    if (forcedPlatform) {
        throw new Error(`SPEAKEASY_LINUX_OZONE_PLATFORM must be "wayland" or "x11"; got "${forcedPlatform}"`);
    }

    const sessionType = readTrimmedEnv('XDG_SESSION_TYPE').toLowerCase();
    const waylandDisplay = readTrimmedEnv('WAYLAND_DISPLAY');
    if (sessionType === 'wayland' && waylandDisplay) {
        return 'wayland';
    }

    return 'x11';
}

if (process.platform === 'linux' && linuxDesktopFileName && typeof app.setDesktopName === 'function') {
    app.setDesktopName(linuxDesktopFileName);
}

const linuxPasswordStoreSelection = process.platform === 'linux'
    ? resolveLinuxPasswordStore({
        env: process.env,
        hasPasswordStoreSwitch: app.commandLine.hasSwitch('password-store'),
        execFileSync: require('child_process').execFileSync
    })
    : null;

if (process.platform === 'linux') {
    if (linuxPasswordStoreSelection.action === 'select') {
        app.commandLine.appendSwitch('password-store', linuxPasswordStoreSelection.passwordStore);
    }
    const linuxOzonePlatform = resolveLinuxOzonePlatform();
    const configuredPortalAppId = readTrimmedEnv('SPEAKEASY_PORTAL_APP_ID');
    app.commandLine.appendSwitch('enable-features', 'UseOzonePlatform');
    app.commandLine.appendSwitch('ozone-platform', linuxOzonePlatform);
    process.env.SPEAKEASY_PORTAL_APP_ID = configuredPortalAppId ? configuredPortalAppId : APP_ID;
    console.log('[Linux] Ozone platform selected:', linuxOzonePlatform);
}

if (process.platform === 'win32') {
    app.setAppUserModelId(APP_ID);
}

app.commandLine.appendSwitch(
    'disable-features',
    [
        'WebRtcAllowInputVolumeAdjustment',
        'UseEcoQoSForBackgroundProcess',
        'CalculateNativeWinOcclusion'
    ].join(',')
);


// Handle Squirrel startup events (must be after app import)
if (require('electron-squirrel-startup')) app.quit();

      if (!app.requestSingleInstanceLock()) {
    app.quit();
    process.exit(0);
}
app.on('second-instance', () => {
    windowsKernel.restoreMainWindowFromTray('second-instance');
});
const Database = require('better-sqlite3');
const log = require('electron-log');
const { createMainLogSink, createLoggingRelays } = require('./electron-main/logging');
const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads');
const mainLogSink = createMainLogSink({ app, Worker, MessageChannel, receiveMessageOnPort, path, os: require('os'), stderr: process.stderr });
mainLogSink.route(log);
const boundaryValidators = require('./js/utils/BoundaryValidators');
const mainWindowNavigationPolicy = require('./js/utils/MainWindowNavigationPolicy');
const { createDesktopAutoUpdateService, createSavedServerCompatibilityReader } = require('./js/updater/DesktopAutoUpdateService');
const { CLIENT_WIRE_COMPATIBILITY_EPOCH, readServerWireCompatibility } = require('./js/server/serverWireCompatibility.js');
const { ServerOriginUtils } = require('./js/utils.js');
const { createPreferencesRepository } = require('./electron-main/ipc/preferences');
const { createNotificationsRepository } = require('./electron-main/ipc/notifications');
const { createSecureStorageIpc } = require('./electron-main/ipc/secureStorage');
const { safeStorageKeyDurability } = require('./electron-main/safeStorageKeyDurability');
const { createAuthIpc } = require('./electron-main/ipc/auth');
const { createBrowserDownloadOutcomes } = require('./electron-main/ipc/browserDownloadOutcomes');
const { createDesktopSocialOAuthLoopback } = require('./electron-main/ipc/desktopSocialOAuthLoopback');
const { createCertificatePolicy } = require('./electron-main/certificates');
const { createCaptureIpcHandlers } = require('./electron-main/ipc/captureIpcHandlers');
const { createNativeSenderController } = require('./electron-main/childProcesses/nativeSender');
const { createStartupDiagnostics } = require('./electron-main/startupDiagnostics');
const { createUtilityIpc } = require('./electron-main/ipc/utilityIpc');
const { createLicenseDocumentsIpc } = require('./electron-main/ipc/licenseDocumentsIpc');
const { createRendererCloseDrain } = require('./electron-main/rendererCloseDrain');
const { createUtilityProcessControllers } = require('./electron-main/childProcesses/utilityProcesses');
const { createWindowsKernel } = require('./electron-main/windows');
const { createUpdateOfferPrompt } = require('./electron-main/updateOfferPrompt');
const { createProcessQosPinner } = require('./electron-main/processQos');
const { createCaptureSourceIdentity } = require('./electron-main/captureSourceIdentity');
const { createCaptureSourceGrants } = require('./electron-main/captureSourceGrants');
const { validateExactObjectPayload } = require('./electron-main/ipc/validateExactObjectPayload');
const { createSecurityPolicy } = require('./electron-main/security');

// Verify better-sqlite3 loaded correctly
console.log('[Main] better-sqlite3 loaded:', typeof Database === 'function' ? 'OK' : 'FAILED');
console.log('[Main] electron-log loaded:', typeof log === 'object' ? 'OK' : 'FAILED');

// The native sender runs in its own process.

// Security: Create a separate logger instance for security events
const securityLogger = log.create('security');
// electron-log: resolvePath is deprecated; use resolvePathFn
securityLogger.transports.file.resolvePathFn = () => path.join(app.getPath('userData'), 'logs', 'security.log');
securityLogger.transports.file.maxSize = 50 * 1024 * 1024; // 50 MB
// Disable console output for security logger to reduce terminal noise
securityLogger.transports.console.level = 'error';
mainLogSink.route(securityLogger);


const rendererCloseDrain = createRendererCloseDrain({
    ipcMain,
    log,
    randomUUID: require('crypto').randomUUID
});

// A fatal main-process event leaves Electron, the prefs DB, the tray and every
// child-process handle untrustworthy — the app must not keep running on it.
// Reporting is best effort; child cleanup is owned by the exit itself (the
// native sender's parent-death tether and Electron's utility-process teardown).
const startupDiagnostics = createStartupDiagnostics({ app, path, log, appName: APP_NAME, appId: APP_ID });

function terminateAfterFatalMainEvent(label, kind, reason) {
    const message = reason?.message || String(reason);
    const stack = reason?.stack || null;
    const reportingFailures = [];
    let diagnosticPath = null;
    const attemptReporting = (stage, report) => {
        try {
            report();
        } catch (error) {
            reportingFailures.push(`${stage}: ${error?.message || String(error)}`);
        }
    };
    try {
        attemptReporting('Main log', () => log.error(`[Main] ${label}:`, message, stack));
        attemptReporting('Security log', () => securityLogger.error(`[Main] ${label}:`, { message, stack }));
        attemptReporting('Diagnostic saving failed', () => {
            startupDiagnostics.recordFatalDiagnosticSync(`Fatal ${kind}: ${message}`);
            diagnosticPath = startupDiagnostics.getStartupDiagnosticPath();
        });
        {
            const diagnosticNotice = diagnosticPath === null
                ? 'Diagnostic saving failed.'
                : `Details were saved to ${diagnosticPath}.`;
            attemptReporting('Error dialog', () => dialog.showErrorBox(`${APP_NAME} must close`, `${APP_NAME} hit an unexpected problem and has to close.\n\n${message}\n\n${diagnosticNotice}`));
        }
        if (reportingFailures.length > 0) {
            process.stderr.write(`[Main] Fatal reporting failures: ${reportingFailures.join('; ')}\n`);
        }
    } finally {
        mainLogSink.exitApp(1);
    }
}

process.on('uncaughtException', (error) => {
    terminateAfterFatalMainEvent('Uncaught Exception', 'uncaughtException', error);
});

process.on('unhandledRejection', (reason) => {
    terminateAfterFatalMainEvent('Unhandled Promise Rejection', 'unhandledRejection', reason);
});

// Security/session/protocol policy (app:// scheme + handler, CSP, IPC sender
// validation, embed headers, permission handlers): electron-main/security.js
const securityPolicy = createSecurityPolicy({ securityLogger, protocol, path, app, ipcMain, log });
securityPolicy.registerPrivilegedSchemes();
const {
    validateSender,
    createIpcSenderRejectedError,
    createIpcSenderRejectedResult,
    safeParseUrl,
    normalizeOriginForComparison,
    setupAppProtocol,
    enforceContentSecurityPolicy,
    setupPermissionHandlers,
    setupEmbedProviderRequestHeaders,
    isDevelopmentRuntime,
    setEmbedProviderRequestOrigin,
    getTrustedOriginCount
} = securityPolicy;

// SQLite preferences database — single reference used by main.js and auth/authService.js
global.db = null;

// Load auth service after db is available
let authService = null;

// Electron-log relay setup (main/renderer/capture/mediasoup loggers, console
// wrappers, 'log-to-file' relay): electron-main/logging.js
const loggingRelays = createLoggingRelays({ app, path, log, ipcMain, validateSender, mainLogSink });

const LOG_CONSOLE_OUTPUT_MODES = new Set(['file', 'terminal', 'both']);

// IPC handler for setting log file sizes from renderer
ipcMain.on('set-log-config', (event, config) => {
    // Security: Validate sender origin
    if (!validateSender(event.senderFrame, 'set-log-config')) {
        return;
    }

    let backendSizeMb;
    let frontendSizeMb;
    let captureSizeMb;
    let mediasoupSizeMb;
    try {
        validateExactObjectPayload(
            config,
            ['backendSize', 'frontendSize', 'captureSize', 'mediasoupSize', 'captureEnabled', 'backendOutput'],
            'set-log-config'
        );
        backendSizeMb = parseLogSizeMegabytes(config.backendSize, 'backendSize');
        frontendSizeMb = parseLogSizeMegabytes(config.frontendSize, 'frontendSize');
        captureSizeMb = parseLogSizeMegabytes(config.captureSize, 'captureSize');
        mediasoupSizeMb = parseLogSizeMegabytes(config.mediasoupSize, 'mediasoupSize');
        if (typeof config.captureEnabled !== 'boolean') {
            throw new Error('captureEnabled must be a boolean');
        }
        if (!LOG_CONSOLE_OUTPUT_MODES.has(config.backendOutput)) {
            throw new Error('backendOutput must be file, terminal, or both');
        }
    } catch (error) {
        log.error('[Logging] Rejected malformed log config from renderer:', error.message);
        return;
    }

    log.debug('Received log config from renderer:', config);
    log.transports.file.maxSize = backendSizeMb * 1024 * 1024;
    loggingRelays.rendererLogger.transports.file.maxSize = frontendSizeMb * 1024 * 1024;
    loggingRelays.captureLogger.transports.file.maxSize = captureSizeMb * 1024 * 1024;
    loggingRelays.mediasoupLogger.transports.file.maxSize = mediasoupSizeMb * 1024 * 1024;

    // Configure backend console output.
    // When enabled, electron-log's console transport handles stdout/stderr for all
    // loggers. The console.log/error wrappers detect this and skip the original-console call
    // to avoid double terminal output (see electron-main/logging.js).
    const enableConsole = config.backendOutput === 'terminal' || config.backendOutput === 'both';
    log.transports.console.level = enableConsole ? 'debug' : false;
    loggingRelays.rendererLogger.transports.console.level = enableConsole ? 'debug' : false;
    loggingRelays.captureLogger.transports.console.level = enableConsole ? 'debug' : false;
    loggingRelays.mediasoupLogger.transports.console.level = enableConsole ? 'debug' : false;

    utilityControllers.configureAddonLogger({
        enabled: config.captureEnabled,
        maxSizeMb: captureSizeMb
    });
});

// Certificate validation configuration
const allowedUrls = new Set();
const trustedCertFingerprints = new Map(); // SHA-256 fingerprints of trusted development certificates
const productionCertificates = new Map(); // Certificate pins for production servers
// Environment detection for certificate security
const isDevelopment = isDevelopmentRuntime();

// Certificate validation levels
const CERT_VALIDATION = {
    STRICT: 'strict',        // Production: Only accept valid, pinned certificates
    DEVELOPMENT: 'development', // Dev: Accept self-signed with additional validation
    BYPASS: 'bypass'          
};

// Current validation mode based on environment
const certificateValidationMode = isDevelopment ? CERT_VALIDATION.DEVELOPMENT : CERT_VALIDATION.STRICT;
const childProcess = require('child_process');
const { exec } = childProcess;
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const env = process.env.NODE_ENV || 'development';

// Optional safe mode for GPU issues on some Windows drivers / Electron upgrades
if (process.env.ELECTRON_DISABLE_GPU === '1' || process.env.SAFE_MODE === '1') {
    try {
        app.disableHardwareAcceleration();
        log.warn('Hardware acceleration disabled via env flag (ELECTRON_DISABLE_GPU/SAFE_MODE)');
    } catch (_) {}
}

// Log certificate security mode on startup
securityLogger.info('Certificate validation initialized', {
    environment: env,
    isDevelopment,
    validationMode: certificateValidationMode,
    isPackaged: app.isPackaged,
    electronIsDev: process.env.ELECTRON_IS_DEV
});

// Also log to console for immediate visibility
console.log('🔒 Certificate validation mode:', {
    environment: env,
    isDevelopment,
    validationMode: certificateValidationMode,
    isPackaged: app.isPackaged,
    electronIsDev: process.env.ELECTRON_IS_DEV
});

if (env === 'development') {
    try {
        require('electron-reloader')(module, {
            debug: true,
            watchRenderer: true,
            ignore: [
                '**/node_modules/*',
                '**/public/*',
                '**/user-data**',
                '**/mediasoupServer/data/**',
                '**/logs/**',
                '**/*.log',
                '**/*.sqlite',
                '**/*.sqlite-*',
                '**/*.db',
                '**/*.db-*',
                '**/*.ndjson'
            ]
        });
    } catch (_) { console.log('Error'); }
}


// We'll keep a reference to the main BrowserWindow
let mainWindow = null;
let isAppQuitting = false;
let appQuitJoin = null;
let appQuitParts = null;
// True between powerMonitor 'suspend' and 'resume': suspend tears down the
// native sender exactly like a quit, so capture stops in that window must
// classify as expected on the renderer side (same contract as isAppQuitting).
let isSystemSuspending = false;
// Renderer-reported call/share state so the tray can surface live media while
// the window is hidden. Main has no other visibility into voice/share state.
let lastKnownMediaState = { inVoiceRoom: false, isSharing: false, roomName: null };
let lastKnownMediaStateOwner = null;
let mediaStateNavigationGeneration = 0;
let desktopAutoUpdateService = null;
let isMainWindowHiddenToTray = false;

function getCurrentMediaStateOwner() {
    const webContentsId = Number(mainWindow?.webContents?.id);
    if (!Number.isSafeInteger(webContentsId) || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) {
        return null;
    }
    return Object.freeze({
        webContentsId,
        generation: mediaStateNavigationGeneration
    });
}

function commitLastKnownMediaState(owner, value) {
    const currentOwner = getCurrentMediaStateOwner();
    if (
        !currentOwner
        || owner?.webContentsId !== currentOwner.webContentsId
        || owner?.generation !== currentOwner.generation
    ) {
        throw new Error('[Tray] Active media state owner is stale');
    }
    lastKnownMediaStateOwner = currentOwner;
    lastKnownMediaState = value;
}

function resetLastKnownMediaState(reason) {
    mediaStateNavigationGeneration += 1;
    lastKnownMediaStateOwner = null;
    lastKnownMediaState = { inVoiceRoom: false, isSharing: false, roomName: null };
    windowsKernel.updateWindowsTrayMenu();
    log.debug(`[Tray] Cleared renderer media state (${reason})`);
}
// Screen-share source identity helpers: electron-main/captureSourceIdentity.js
const {
    collectAppScreenShareSourceIdentity,
    normalizeCaptureWindowTitle,
    isAppScreenShareWindowSource,
    isUnsupportedScreenShareWindowSource,
    nativeImageToDataUrl,
    roundPositiveFiniteDimension,
    parseDesktopSourceWindowHandle
} = createCaptureSourceIdentity({ BrowserWindow });

// Capture authority grants: the enumeration IPC handlers mint every window
// handle, monitor handle and audio process id the renderer is allowed to name,
// and native capture start refuses anything else.
// electron-main/captureSourceGrants.js
const captureSourceGrants = createCaptureSourceGrants({ now: () => Date.now() });

const WINDOWS_TRAY_LIFECYCLE_FEATURE_KEY = 'features.windowsTrayLifecycle';
const WINDOWS_TRAY_CLOSE_TO_TRAY_KEY = 'features.windowsTrayLifecycle.closeToTray';
const WINDOWS_TRAY_MINIMIZE_TO_TRAY_KEY = 'features.windowsTrayLifecycle.minimizeToTray';

// SQLite database is stored as global.db (single reference point for main + authService)

const preferencesRepository = createPreferencesRepository({
    app,
    path,
    Database,
    log,
    queueStartupDiagnostic: startupDiagnostics.queueStartupDiagnostic,

});
const {
    initPreferencesDb,
    getPreference,
    setPreference,
    setAsidePreferenceAndReplace,
    createClientV2BootstrapError,
    getClientV2BootstrapSnapshot,
    getClientV2CanonicalPreferencesForRenderer,
    resolveCanonicalServerProfileAuthScope,
    normalizeRendererPreferenceWrite
} = preferencesRepository;

const processQosPinner = createProcessQosPinner({
    app,
    log,
    path,
    fs,
    platform: process.platform,
    processPid: process.pid,
    appRootDir: __dirname,
    requireAddon: (addonPath) => require(addonPath),
    queueStartupDiagnostic: startupDiagnostics.queueStartupDiagnostic,
    setIntervalFn: setInterval,
    clearIntervalFn: clearInterval
});

const rendererRecoveryPrompt = createRendererRecoveryPrompt({ dialog, app, log, productName: CLIENT_INSTALL_IDENTITY.displayName });
const appQuitNotice = createAppQuitNotice({ dialog, app, log, productName: CLIENT_INSTALL_IDENTITY.displayName, getMainWindow: () => mainWindow });
const externalLinkOpener = createExternalLinkOpener({ shell, dialog, clipboard, getMainWindow: () => mainWindow, log, productName: CLIENT_INSTALL_IDENTITY.displayName });

function reportRecoveryPromptFailure(error) {
    log.error('[RendererRecovery] Recovery prompt failed:', error);
}

const windowsKernel = createWindowsKernel({
    readProcessQosSnapshot: () => processQosPinner.snapshot(),
    app,
    BrowserWindow,
    Tray,
    Menu,
    nativeImage,
    screen,
    webContents: electronWebContents,
    log,
    APP_ICON_PATHS,
    MAIN_WINDOW_PLACEMENT_PREFERENCE_KEY,
    reloadCrashedMainWindow: (window, reason) => rendererRecoveryPrompt.reloadCrashedWindow(window, reason),
    WINDOWS_TRAY_LIFECYCLE_FEATURE_KEY,
    WINDOWS_TRAY_CLOSE_TO_TRAY_KEY,
    WINDOWS_TRAY_MINIMIZE_TO_TRAY_KEY,
    shouldShowMainWindow: true,
    shouldMaximizeMainWindow,
    getPreference,
    setPreference,
    isFeaturePreferenceEnabled,
    getMainWindow: () => mainWindow,
    getIsMainWindowHiddenToTray: () => isMainWindowHiddenToTray,
    setIsMainWindowHiddenToTray: (value) => { isMainWindowHiddenToTray = value; },
    getLastKnownMediaState: () => {
        const currentOwner = getCurrentMediaStateOwner();
        if (
            !currentOwner
            || lastKnownMediaStateOwner?.webContentsId !== currentOwner.webContentsId
            || lastKnownMediaStateOwner?.generation !== currentOwner.generation
        ) {
            return { inVoiceRoom: false, isSharing: false, roomName: null };
        }
        return lastKnownMediaState;
    },
    setIsAppQuitting: (value) => { isAppQuitting = value; },
    createWindow,
    checkForAppUpdatesFromTray: () => desktopAutoUpdateService.checkForUpdatesFromTray()
});

   createUtilityIpc({
    openExternalUrl: externalLinkOpener.openExternalUrl,
    ipcMain,
    validateSender,
    createIpcSenderRejectedResult,
    log,
    getPreference,
    setPreference,
    persistRendererPreference: setPreference,
    normalizeRendererPreferenceWrite,
    getClientV2CanonicalPreferencesForRenderer,
    getClientV2BootstrapSnapshot,
    createClientV2BootstrapError,
    collectStartupRuntimeDiagnostics: startupDiagnostics.collectStartupRuntimeDiagnostics,
    getDesktopAutoUpdateService: () => desktopAutoUpdateService,
    syncWindowsTrayLifecycleState: windowsKernel.syncWindowsTrayLifecycleState,
    WINDOWS_TRAY_LIFECYCLE_FEATURE_KEY,
    getMainWindow: () => mainWindow,
    app,
    path,
    dialog,
    clipboard,
    exec,
    ensureCaptureUtilityProcess: (...args) => utilityControllers.ensureCaptureUtilityProcess(...args),
    sendCaptureUtilityRequest: (...args) => utilityControllers.sendCaptureUtilityRequest(...args),
    ensurePttUtilityProcess: (...args) => utilityControllers.ensurePttUtilityProcess(...args),
    sendPttUtilityRequest: (...args) => utilityControllers.sendPttUtilityRequest(...args),
    getPttUtilityProc: () => utilityControllers.getPttUtilityProc(),
    getIsPttUtilityOnline: () => utilityControllers.getIsPttUtilityOnline(),
    createPttIpcFailure: (error) => utilityControllers.createPttIpcFailure(error),
    mainWindowNavigationPolicy,
    captureSourceGrants
});

createLicenseDocumentsIpc({
    ipcMain,
    validateSender,
    createIpcSenderRejectedResult,
    shell,
    path,
    resourcesRoot: app.isPackaged ? process.resourcesPath : __dirname
});

// --- Notification preferences + user-volume IPC: electron-main/ipc/notifications.js ---
createNotificationsRepository({
    ipcMain,
    validateSender,
    log,
    CLIENT_V2_BOOTSTRAP_NOTIFICATION_TAXONOMY: preferencesRepository.CLIENT_V2_BOOTSTRAP_NOTIFICATION_TAXONOMY
});


createSecureStorageIpc({
    ipcMain,
    validateSender,
    createIpcSenderRejectedError,
    validateExactObjectPayload,
    getAuthService: () => {
        if (!authService) {
            authService = require('./auth/authService');
        }
        return authService;
    },
    safeStorageKeyDurability
});

const certificatePolicy = createCertificatePolicy({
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
});

const browserDownloadOutcomes = createBrowserDownloadOutcomes({
    ipcMain, validateSender, log, setTimeoutFn: setTimeout, clearTimeoutFn: clearTimeout
});
const desktopSocialOAuthLoopback = createDesktopSocialOAuthLoopback({
    exchangeDesktopSocialOAuth: (payload, authScope) => {
        if (!authService) authService = require('./auth/authService');
        return authService.exchangeDesktopSocialOAuth(payload, authScope);
    },
    persistDesktopSocialOAuthSession: (verifiedSession, authScope) => {
        if (!authService) authService = require('./auth/authService');
        return authService.persistDesktopSocialOAuthSession(verifiedSession, authScope);
    }
});

createAuthIpc({
    ipcMain,
    validateSender,
    createIpcSenderRejectedResult,
    createIpcSenderRejectedError,
    getAuthService: () => {
        if (!authService) {
            authService = require('./auth/authService');
        }
        return authService;
    },
    resolveCanonicalServerProfileAuthScope,
    addDevelopmentCertificateAllowedUrls: certificatePolicy.addDevelopmentCertificateAllowedUrls,
    securityLogger,
    setEmbedProviderRequestOrigin,
    validateExactObjectPayload,
    desktopSocialOAuthLoopback,
    shell
});

app.on('ready', () => {
    // Use process.stdout.write to ensure output appears
    process.stdout.write('\n========================================\n');
    process.stdout.write('[App] ready handler starting...\n');
    process.stdout.write('========================================\n');
    startupDiagnostics.queueStartupDiagnostic(`App started at ${new Date().toISOString()}`);
    const startupRuntimeDiagnostics = startupDiagnostics.collectStartupRuntimeDiagnostics();
    const startupRuntimeDiagnosticsForLog = {
        ...startupRuntimeDiagnostics,
        chromiumSwitches: {
            webrtcEventLogging: {
                present: startupRuntimeDiagnostics.chromiumSwitches.webrtcEventLogging.present
            },
            forceFieldTrials: {
                present: startupRuntimeDiagnostics.chromiumSwitches.forceFieldTrials.present
            }
        }
    };
    startupDiagnostics.queueStartupDiagnostic(`Runtime diagnostics: ${JSON.stringify(startupRuntimeDiagnosticsForLog)}`);

    if (process.platform === 'linux') {
        startupDiagnostics.queueStartupDiagnostic(`Linux password store: ${JSON.stringify(linuxPasswordStoreSelection)}`);
    }


    processQosPinner.start();

    // Init DB in the ready handler so prefs exist before first window loads
    log.info('[App] About to call initPreferencesDb...');
    try {
        initPreferencesDb();
        loggingRelays.setLogStorageDirectory(getPreference('logStoragePath'));
    } catch (error) {
        log.error('[App] Preferences database initialization is fatal:', error);
        mainLogSink.exitApp(1);
        return;
    }
    log.info('[App] initPreferencesDb completed, global.db is:', global.db ? 'SET' : 'NULL');

    // Serve the renderer from its canonical app:// origin.
    try { setupAppProtocol(); } catch (e) { console.error('Failed to setup app:// protocol', e); }

    // Security: Log certificate security status on app ready
    securityLogger.info('Application ready - Certificate security active', {
        validationMode: certificateValidationMode,
        trustedCertCount: trustedCertFingerprints.size,
        productionCertPins: productionCertificates.size,
        allowedUrlCount: allowedUrls.size,
        trustedOriginCount: getTrustedOriginCount()
    });

    createWindow();
    createCaptureIpcHandlers({
        ipcMain,
        validateSender,
        createIpcSenderRejectedResult,
        ensureCaptureUtilityProcess: utilityControllers.ensureCaptureUtilityProcess,
        sendCaptureUtilityRequest: utilityControllers.sendCaptureUtilityRequest,
        boundaryValidators,
        collectAppScreenShareSourceIdentity,
        normalizeCaptureWindowTitle,
        isAppScreenShareWindowSource,
        isUnsupportedScreenShareWindowSource,
        nativeImageToDataUrl,
        roundPositiveFiniteDimension,
        parseDesktopSourceWindowHandle,
        app,
        openGpuDiagnosticsWindow: windowsKernel.openGpuDiagnosticsWindow,
        openWebRtcInternalsWindow: windowsKernel.openWebRtcInternalsWindow,
        openMediaInternalsWindow: windowsKernel.openMediaInternalsWindow,
        openProcessMetricsWindow: windowsKernel.openProcessMetricsWindow,
        updateWindowsTrayMenu: windowsKernel.updateWindowsTrayMenu,
        log,
        getCaptureUtilityProc: utilityControllers.getCaptureUtilityProc,
        getIsUtilityProcOnline: utilityControllers.getIsUtilityProcOnline,
        getCurrentMediaStateOwner,
        commitLastKnownMediaState,
        validateExactObjectPayload,
        captureSourceGrants
    });
    windowsKernel.syncWindowsTrayLifecycleState('app-ready');

    // A suspended machine's WebRTC/ICE state goes stale silently and the
    // native sender would keep capturing into a dead connection, so suspend
    // proactively tears the sender down (same path renderer loss uses) and
    // tells the renderer to leave voice cleanly. Resume deliberately does NOT
    // auto-rejoin — the renderer just surfaces the disconnect.
    powerMonitor.on('suspend', () => {
        isSystemSuspending = true;
        log.info('[PowerMonitor] System suspending');
        windowsKernel.safeSendToRenderer('system-suspend');
        nativeSenderController.teardownForRendererLoss('system-suspend');
        if (mainWindow?.webContents && !mainWindow.webContents.isDestroyed()) {
            desktopSocialOAuthLoopback.cancelForOwner(mainWindow.webContents.id);
        }
    });
    powerMonitor.on('resume', () => {
        isSystemSuspending = false;
        log.info('[PowerMonitor] System resumed');
        windowsKernel.safeSendToRenderer('system-resume');
    });

    desktopAutoUpdateService = createDesktopAutoUpdateService({
        updateAppId: CLIENT_INSTALL_IDENTITY.appName,
        clientWireCompatibilityEpoch: CLIENT_WIRE_COMPATIBILITY_EPOCH,
        readSavedServerCompatibility: createSavedServerCompatibilityReader({
            listServerProfiles: () => getClientV2BootstrapSnapshot().serverProfiles.profiles,
            readServerWireCompatibility,
            fetchFn: (url, init) => net.fetch(url, init),
            buildServerUrl: (profile) => ServerOriginUtils.buildServerBaseUrl(profile.host, profile.port),
            timeoutMs: 10000,
            log
        }),
        verifiedUpdateRecordPath: path.join(app.getPath('userData'), 'verified-update.json'),
        app,
        ipcMain,
        log,
        getPreference,
        setPreference,
        setAsidePreferenceAndReplace,
        validateSender,
        safeSendToRenderer: windowsKernel.safeSendToRenderer,
        updateOfferPrompt: createUpdateOfferPrompt({
            dialog,
            getMainWindow: () => mainWindow,
            productName: CLIENT_INSTALL_IDENTITY.displayName
        })
    });
    desktopAutoUpdateService.start().catch((error) => {
        log.warn('[AutoUpdate] Failed to start auto-update service:', error?.message || error);
    });
});

app.on('certificate-error', certificatePolicy.handleCertificateError);

function createWindow() {
       if (mainWindow && !mainWindow.isDestroyed()) {
        log.warn('[Main] createWindow called with an existing window; reusing it');
        return mainWindow;
    }
    resetLastKnownMediaState('main-window-create');
    // Configure session for cookie persistence
    const ses = session.defaultSession;
    enforceContentSecurityPolicy(ses);
    setupPermissionHandlers(ses);
    setupEmbedProviderRequestHeaders(ses);

    // Set up certificate verification for net.request calls (used by authService)
    // This handles self-signed certificates in development mode
    ses.setCertificateVerifyProc(certificatePolicy.certificateVerifyProc);

    if (!app.isPackaged && process.env.SPEAKEASY_DEBUG_SESSION_COOKIES === 'true') {
        ses.cookies.on('changed', (event, cookie, cause) => {
            if (cookie.name.includes('better-auth') || cookie.name.includes('session')) {
                console.log('[Session] Cookie changed:', {
                    name: cookie.name,
                    value: cookie.value ? 'present' : 'empty',
                    cause,
                    expires: cookie.expirationDate,
                    domain: cookie.domain,
                    path: cookie.path,
                    secure: cookie.secure,
                    httpOnly: cookie.httpOnly
                });
            }
        });
    }

    // Debug preload path
    const preloadPath = path.join(__dirname, 'preload.js');
    log.info('Preload script path:', preloadPath);
    log.info('Preload script exists:', require('fs').existsSync(preloadPath));
    const mainWindowPlacement = windowsKernel.resolveMainWindowPlacement();
    log.info('Main window display placement:', {
        source: mainWindowPlacement.source,
        displayId: mainWindowPlacement.displayId,
        displayLabel: mainWindowPlacement.displayLabel,
        usedPrimaryDisplay: mainWindowPlacement.usedPrimaryDisplay,
        preference: mainWindowPlacement.preference,
        bounds: {
            x: mainWindowPlacement.x,
            y: mainWindowPlacement.y,
            width: mainWindowPlacement.width,
            height: mainWindowPlacement.height
        }
    });

    mainWindow = new BrowserWindow({
        x: mainWindowPlacement.x,
        y: mainWindowPlacement.y,
        width: mainWindowPlacement.width,
        height: mainWindowPlacement.height,
        icon: windowsKernel.resolveAppIconPath(),
        show: false, // Don't show until ready-to-show event
        webPreferences: {
            preload: preloadPath,
            contextIsolation: true,
            nodeIntegration: false,
            backgroundThrottling: false,
            hardwareAcceleration: true,
            devTools: true,

            // Use the default session which persists cookies
            session: ses
        }
    });
    const createdWindow = mainWindow;
    const mainWebContentsId = mainWindow.webContents.id;

    // Extra diagnostics for silent/blank loads
    mainWindow.on('unresponsive', () => {
        log.error('Window became unresponsive');
        rendererRecoveryPrompt.offerReloadWhileUnresponsive(createdWindow).catch(reportRecoveryPromptFailure);
    });
    mainWindow.on('minimize', () => {
        if (isAppQuitting) {
            return;
        }

        const prefs = windowsKernel.getWindowsTrayLifecyclePreferences();
        if (!prefs.featureEnabled || !prefs.minimizeToTray) {
            return;
        }

        // Electron does not support canceling minimize; hide on next tick to avoid flicker.
        setImmediate(() => {
            if (!mainWindow || mainWindow.isDestroyed() || isAppQuitting) {
                return;
            }
            if (!mainWindow.isMinimized()) {
                return;
            }
            windowsKernel.hideMainWindowToTray('window-minimize');
        });
    });
    mainWindow.on('close', (event) => {
        windowsKernel.rememberMainWindowPlacement();
        if (isAppQuitting) {
            return;
        }

        const prefs = windowsKernel.getWindowsTrayLifecyclePreferences();
        const redirectToTray = prefs.featureEnabled && prefs.closeToTray && windowsKernel.ensureWindowsTray();
        if (redirectToTray) {
            event.preventDefault();
            windowsKernel.hideMainWindowToTray('window-close');
            return;
        }
        if (!rendererCloseDrain.admitClose(event, mainWindow, () => mainWindow.close())) return;
    });
    mainWindow.on('show', () => {
        isMainWindowHiddenToTray = false;
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.setSkipTaskbar(false);
        }
        windowsKernel.updateWindowsTrayMenu();
    });
    mainWindow.on('restore', () => {
        isMainWindowHiddenToTray = false;
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.setSkipTaskbar(false);
        }
        windowsKernel.updateWindowsTrayMenu();
    });
    mainWindow.on('hide', () => {
        windowsKernel.updateWindowsTrayMenu();
    });
    mainWindow.on('responsive', () => {
        rendererRecoveryPrompt.dismissUnresponsivePrompt(createdWindow);
        log.info('Window is responsive again');
    });
    mainWindow.webContents.on('render-process-gone', (event, details) => {
        processQosPinner.sweep('render-process-gone');
        resetLastKnownMediaState('render-process-gone');
        log.error('Render process gone:', details);
        nativeSenderController.teardownForRendererLoss(`render-process-gone:${details?.reason || 'unknown'}`);
        desktopSocialOAuthLoopback.cancelForOwner(mainWebContentsId);
        browserDownloadOutcomes.retireOwner(mainWebContentsId);
        rendererRecoveryPrompt.offerReloadAfterRendererGone(createdWindow, details.reason).catch(reportRecoveryPromptFailure);
        // Try to surface devtools to see context (development only)
        if (isDevelopment && true) {
            try { mainWindow.webContents.openDevTools({ mode: 'detach' }); } catch (_) {}
        }
    });
    // A main-frame navigation (reload included) destroys the JS context that
    // owns native-sender signaling; pending native waits and any live capture
    // must not outlive it.
    mainWindow.webContents.on('did-start-navigation', (details) => {
        if (details?.isMainFrame !== true || details?.isSameDocument === true) {
            return;
        }
        resetLastKnownMediaState('main-frame-navigation');
        nativeSenderController.teardownForRendererLoss('main-frame-navigation');
        desktopSocialOAuthLoopback.cancelForOwner(mainWebContentsId);
        browserDownloadOutcomes.retireOwner(mainWebContentsId);
    });
    mainWindow.webContents.once('destroyed', () => {
        resetLastKnownMediaState('webcontents-destroyed');
        nativeSenderController.teardownForRendererLoss('webcontents-destroyed');
        desktopSocialOAuthLoopback.cancelForOwner(mainWebContentsId);
        browserDownloadOutcomes.retireOwner(mainWebContentsId);
    });
    mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        log.error('did-fail-load:', { errorCode, errorDescription, validatedURL, isMainFrame });
        try {
            windowsKernel.showMainWindowForCurrentMode();
            if (isDevelopment && true) {
                mainWindow.webContents.openDevTools({ mode: 'detach' });
            }
        } catch (_) {}
    });
    mainWindow.webContents.on('did-fail-provisional-load', (event, errorCode, errorDescription, validatedURL, isMainFrame, frameProcessId, frameRoutingId) => {
        log.error('did-fail-provisional-load:', { errorCode, errorDescription, validatedURL, isMainFrame });
        try {
            windowsKernel.showMainWindowForCurrentMode();
            if (isDevelopment && true) {
                mainWindow.webContents.openDevTools({ mode: 'detach' });
            }
        } catch (_) {}
    });
    mainWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
        const details = {level: event.level || 'info', message: event.message ?? message, sourceId: event.sourceId ?? sourceId, line: event.lineNumber ?? line};
        const logMethod = typeof log[details.level] === 'function' ? details.level : 'log';
        log[logMethod](`Renderer console: ${details.message} (${details.sourceId}:${details.line || ''})`);
    });
    // Use ready-to-show event for graceful window display
    mainWindow.once('ready-to-show', () => {
        log.info('Window is ready to show');
        windowsKernel.showMainWindowForCurrentMode();
        startupDiagnostics.scheduleDeferredStartupDiagnostics();
        // Open developer tools after window is shown (development only)
        if (isDevelopment && !isMainWindowHiddenToTray && true) {
            mainWindow.webContents.openDevTools();
        }
    });

    // Allow opening DevTools in any build via F12 or Ctrl+Shift+I
    mainWindow.webContents.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown') return;
        const isF12 = input.key === 'F12';
        const isCtrlShiftI = (input.control || input.meta) && input.shift && input.key.toLowerCase() === 'i';
        if (isF12 || isCtrlShiftI) {
            event.preventDefault();
            if (mainWindow.webContents.isDevToolsOpened()) {
                mainWindow.webContents.closeDevTools();
            } else {
                mainWindow.webContents.openDevTools({ mode: 'detach' });
            }
        }
    });

    mainWindow.on('app-command', (event, command) => {
        const normalizedCommand = String(command || '').trim().toLowerCase();
        if (normalizedCommand !== 'browser-backward' && normalizedCommand !== 'browser-forward') {
            return;
        }

        if (typeof event?.preventDefault === 'function') {
            event.preventDefault();
        }

        windowsKernel.safeSendToRenderer('app-command', {
            command: normalizedCommand
        });
    });

    // Fallback: force-show + devtools if 'ready-to-show' never fires
    setTimeout(() => {
        try {
            if (mainWindow && !mainWindow.isVisible() && !isMainWindowHiddenToTray) {
                log.warn('ready-to-show timeout; force-showing window');
                windowsKernel.showMainWindowForCurrentMode();
                startupDiagnostics.scheduleDeferredStartupDiagnostics();
                if (isDevelopment && true) {
                    mainWindow.webContents.openDevTools({ mode: 'detach' });
                }
            }
        } catch (_) {}
    }, 5000);

    // Load the main HTML file via the secure custom app protocol.
    const startUrl = 'app://-/index.html';
    log.info('Attempting to load:', startUrl);
    mainWindow.loadURL(startUrl).then(() => {
        log.info('Successfully loaded app:// index.html');
    }).catch((error) => {
        log.error('Failed to load app:// index.html:', error);
    });

    // Additional logging for debugging
    mainWindow.webContents.once('dom-ready', () => {
        log.info('DOM is ready');
    });

    mainWindow.webContents.on('did-finish-load', () => {
        browserDownloadOutcomes.attachWindow(createdWindow.webContents);
    });
    mainWindow.webContents.once('did-finish-load', () => {
        log.info('Renderer process finished loading');
    });

    mainWindowNavigationPolicy.guardMainWindowNavigation(mainWindow.webContents, log);
    browserDownloadOutcomes.attachWindow(mainWindow.webContents);

    const openPopOutWindows = new Set();
    const POPUP_LIMIT = 5;
    mainWindow.webContents.on('did-create-window', (childWindow) => {
        openPopOutWindows.add(childWindow);
        childWindow.once('closed', () => { openPopOutWindows.delete(childWindow); });
    });

    // Security: Control new window creation (window.open, target="_blank", etc.)
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        const windowOpenDecision = mainWindowNavigationPolicy.getWindowOpenDecision(url, {
            popupCount: openPopOutWindows.size,
            popupLimit: POPUP_LIMIT
        });

        if (windowOpenDecision.action === 'allow') {
            log.debug('[Security] Allowing pop-out window for stream');
            return {
                action: 'allow',
                overrideBrowserWindowOptions: {
                    width: 900,
                    height: 600,
                    autoHideMenuBar: true,
                    webPreferences: {
                        contextIsolation: true,
                        nodeIntegration: false,
                        sandbox: true
                    }
                }
            };
        }

        if (windowOpenDecision.externalUrl) {
            externalLinkOpener.openExternalUrlForWindowOpen(windowOpenDecision.externalUrl).catch((error) => {
                log.error('[ExternalLinks] Link failure notice failed:', error);
            });
        } else if (windowOpenDecision.reason === 'popup-rate-limit') {
            log.debug('[Security] Pop-out window refused: open pop-out limit reached');
        } else {
            log.warn(`[Security] Blocked window.open attempt for: ${url}`);
        }
        return { action: 'deny' };
    });

    mainWindow.on('closed', () => {
        rendererRecoveryPrompt.retireWindow(createdWindow);
        resetLastKnownMediaState('main-window-closed');
        windowsKernel.destroyDiagnosticsWindows();
        isMainWindowHiddenToTray = false;
        mainWindow = null;
        windowsKernel.updateWindowsTrayMenu();
    });

}

function isFeaturePreferenceEnabled(rawValue, defaultEnabled = true) {
    if (rawValue === null || rawValue === undefined) {
        return defaultEnabled;
    }
    if (typeof rawValue === 'boolean') {
        return rawValue;
    }

    const normalized = String(rawValue).trim().toLowerCase();
    if (normalized === 'false' || normalized === '0' || normalized === 'off' || normalized === 'disabled') {
        return false;
    }
    if (normalized === 'true' || normalized === '1' || normalized === 'on' || normalized === 'enabled') {
        return true;
    }

    return defaultEnabled;
}


const utilityControllers = createUtilityProcessControllers({
    utilityProcess,
    app,
    path,
    appRootDir: __dirname,
    log,
    captureLogger: loggingRelays.captureLogger,
    safeSendToRenderer: windowsKernel.safeSendToRenderer,
    getIsAppQuitting: () => isAppQuitting
});


const nativeSenderController = createNativeSenderController({
    ipcMain,
    app,
    path,
    log,
    validateSender,
    safeSendToRenderer: windowsKernel.safeSendToRenderer,
    boundaryValidators,
    captureSourceGrants,
    validateExactObjectPayload,
    getPreference,
    isFeaturePreferenceEnabled,
    linuxMediaDeps,
    appRootDir: __dirname,
    childProcess,
    processQos: processQosPinner,
    getIsAppQuitting: () => isAppQuitting,
    getIsSystemSuspending: () => isSystemSuspending
});

app.on('before-quit', (event) => {
    if (!rendererCloseDrain.admitClose(event, mainWindow, () => app.quit())) return;
    isAppQuitting = true;
    if (appQuitJoin !== null) {
        if (appQuitNotice.admitsExit()) return;
        event.preventDefault();
        appQuitNotice.show(appQuitParts);
        return;
    }
    // The native sender captures and transmits on its own SFU connection, so it
    // must be proven dead before the app exits — a fire-and-forget shutdown
    // leaves an orphan capturing indefinitely. Hold the quit until the sender
    // process closes (graceful, then SIGKILL), then re-enter quit exactly once.
    const senderProc = nativeSenderController.getProc();
    const mustAwaitSenderClose = !nativeSenderController.isAppQuitTeardownDone() && Boolean(senderProc);
    const mustAwaitUpdateApply = Boolean(desktopAutoUpdateService?.hasPendingApply());
    const mustAwaitAuthPersistence = Boolean(authService?.hasPendingAuthRowsCommit());
    const mustHoldQuit = [mustAwaitSenderClose, mustAwaitUpdateApply, mustAwaitAuthPersistence].some(Boolean);
    if (mustHoldQuit) {
        event.preventDefault();
    }
    const updateApplySettlement = mustAwaitUpdateApply ? desktopAutoUpdateService.awaitPendingApply() : null;
    utilityControllers.requestPttUtilityShutdown('before-quit');
    utilityControllers.requestCaptureUtilityShutdown('before-quit');
    const senderShutdown = nativeSenderController.requestShutdown('before-quit', senderProc);
    if (!mustHoldQuit) {
        return;
    }
    const quitParts = new Map();
    const settleQuitPart = (part, settlement) => {
        quitParts.set(part, 'stopping');
        return Promise.resolve(settlement).then(() => {
            quitParts.set(part, 'stopped');
        }, (error) => {
            quitParts.set(part, 'unconfirmed');
            throw error;
        });
    };
    appQuitParts = quitParts;
    appQuitJoin = (async () => {
        await Promise.all([
            settleQuitPart('native-sender', (async () => {
                try {
                    await senderShutdown;
                } catch (error) {
                    if (nativeSenderController.getProc() !== null) throw error;
                    log.warn('[NativeSender] Continuing quit after sender closed with a shutdown error:', error.message);
                    return;
                }
                if (mustAwaitSenderClose) {
                    log.debug('[NativeSender] Quit teardown complete (closed=true)');
                    nativeSenderController.markAppQuitTeardownDone();
                }
            })()),
            settleQuitPart('update-install', updateApplySettlement),
            settleQuitPart('sign-in-save', mustAwaitAuthPersistence ? authService.awaitPendingAuthRowsCommit() : null)
        ]);
        appQuitJoin = null;
        appQuitParts = null;
        app.quit();
    })().catch((error) => {
        log.error('[AppQuit] Child retirement remains pending:', error.message);
        appQuitNotice.show(quitParts);
    });
});

app.on('quit', () => {
    appQuitNotice.retire();
    windowsKernel.destroyWindowsTray();
    desktopAutoUpdateService?.dispose().catch((error) => {
        log.error('[AppQuit] Update apply retirement remains pending at exit:', error.message);
    });
    desktopSocialOAuthLoopback.destroy();
    browserDownloadOutcomes.destroy();
});

app.on('window-all-closed', function () {
    desktopSocialOAuthLoopback.cancelActive();
    if (process.platform === 'darwin') {
        return;
    }

    utilityControllers.requestPttUtilityShutdown('window-all-closed');
    utilityControllers.requestCaptureUtilityShutdown('window-all-closed');
    isAppQuitting = true;
    app.quit();
});

app.on('activate', function () {
    if (mainWindow && !mainWindow.isDestroyed()) {
        windowsKernel.restoreMainWindowFromTray('app-activate');
        return;
    }

    createWindow();
});

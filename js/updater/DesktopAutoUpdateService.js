'use strict';

const path = require('path');
const fs = require('fs');
const { EventEmitter } = require('events');
const { compare: compareVersions } = require('semver');
const { updateFailureNotice } = require('./updateFailureNotice.mjs');
const { verifyWindowsCodeSignature } = require('./WindowsCodeSignature');
const { createUpdateArtifactAuthenticator, verifyArtifactFile, hashFileSha512Sync, RELEASE_KEY_PIN_PREFERENCE_KEY, FEED_HOST_PIN_PREFERENCE_KEY, UPDATE_AUTHENTICITY_SCHEMA_VERSION } = require('./UpdateArtifactAuthenticity');

const DEFAULT_AUTO_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_AUTO_CHECK_INITIAL_DELAY_MS = 20 * 1000;
const STABLE_UPDATE_CHANNEL = 'latest';
const DOWNLOAD_FAILURE_SOURCE_EVENTS = new Set(['download-requested', 'download-progress']);
const AUTOMATIC_CHECK_TRIGGERS = new Set(['scheduled-initial', 'scheduled-interval']);
const TRAY_CHECK_TRIGGER = 'tray';
const NO_AFFECTED_SERVERS = Object.freeze([]);

function normalizeBoolean(value, fallback = false) {
    if (value === null || value === undefined) {
        return fallback;
    }
    if (typeof value === 'boolean') {
        return value;
    }

    const normalized = String(value).trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on' || normalized === 'enabled') {
        return true;
    }
    if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off' || normalized === 'disabled') {
        return false;
    }

    return fallback;
}

function normalizeInteger(value, fallback, options = {}) {
    const { min = 0, max = Number.MAX_SAFE_INTEGER } = options;
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
        return fallback;
    }
    return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function coalesceSettingValue(rawValue) {
    if (typeof rawValue === 'string' && rawValue.trim() === '') {
        return null;
    }
    return rawValue;
}

function normalizeBakedFeedUrl(rawValue) {
    if (typeof rawValue !== 'string') {
        return null;
    }

    const trimmed = rawValue.trim();
    if (!trimmed) {
        return null;
    }

    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'https:') {
            return null;
        }
        if (parsed.search || parsed.hash) {
            return null;
        }
        return parsed.toString().replace(/\/$/, '');
    } catch (_error) {
        return null;
    }
}

function resolvePackagedFeedUrl(packageJson) {
    return normalizeBakedFeedUrl(packageJson?.speakeasyUpdateFeedUrl);
}

function loadPackagedFeedUrl() {
    // electron-builder merges extraMetadata into the packaged package.json.
    // In development this field is intentionally absent, leaving the updater unconfigured.
    return resolvePackagedFeedUrl(require('../../package.json'));
}

function resolvePackagedAuthenticityTrust(packageJson) {
    const schemaVersion = packageJson?.speakeasyUpdateAuthenticitySchemaVersion;
    const releaseKey = packageJson?.speakeasyUpdateReleaseKey;
    const recoveryKey = packageJson?.speakeasyUpdateRecoveryKey;
    if (schemaVersion === undefined && releaseKey === undefined && recoveryKey === undefined) return null;
    if (schemaVersion !== UPDATE_AUTHENTICITY_SCHEMA_VERSION) throw new Error('Embedded update authenticity schema version is unsupported');
    return Object.freeze({ releaseKey, recoveryKey });
}

function loadPackagedAuthenticityTrust() {
    return resolvePackagedAuthenticityTrust(require('../../package.json'));
}

function refusedFeedOrigin(origin) {
    return Object.assign(new Error(`Update host ${origin} is not in the signed feed host set`), { code: 'update-feed-origin-refused' });
}

function feedRequestOrigin(options) {
    if (Object.hasOwn(options, 'host') || Object.keys(options.headers ?? {}).some((key) => key.toLowerCase() === 'host')) {
        throw Object.assign(new Error('Update request host overrides are refused'), { code: 'update-feed-origin-refused' });
    }
    return new URL(`${options.protocol}//${options.hostname}${options.port ? `:${options.port}` : ''}`).origin;
}

class FeedOriginBoundRequest extends EventEmitter {
    constructor(options, callback, isAllowedFeedOrigin, open) {
        super();
        this._request = null;
        this._refusal = null;
        this._refusalEmitted = false;
        this._ended = false;
        const follows = options.redirect === undefined || options.redirect === 'follow';
        let origin;
        try {
            origin = feedRequestOrigin(options);
        } catch (error) {
            this._refusal = error;
            return;
        }
        if (!isAllowedFeedOrigin(origin)) {
            this._refusal = refusedFeedOrigin(origin);
            return;
        }
        this._request = open((response) => { if (!this._refusal) callback(response); });
        for (const event of ['error', 'abort', 'aborted', 'close', 'finish', 'socket']) {
            this._request.on(event, (...args) => {
                if (this._refusal && (event === 'error' || event === 'aborted')) return;
                this.emit(event, ...args);
            });
        }
        this._request.on('redirect', (statusCode, method, target, headers) => {
            if (this._refusal) return;
            let targetOrigin;
            try {
                targetOrigin = new URL(target).origin;
            } catch (error) {
                this._refuse(error);
                return;
            }
            if (!isAllowedFeedOrigin(targetOrigin)) {
                this._refuse(refusedFeedOrigin(targetOrigin));
            } else if (follows) {
                this._request.followRedirect();
            } else {
                this.emit('redirect', statusCode, method, target, headers);
            }
        });
    }

    _refuse(error) {
        this._refusal = error;
        this._request?.abort();
        if (this._refusalEmitted) return;
        this._refusalEmitted = true;
        this.emit('error', error);
    }

    end(...args) {
        if (this._refusal) {
            if (!this._ended) process.nextTick(() => this._refuse(this._refusal));
        } else {
            this._request.end(...args);
        }
        this._ended = true;
        return this;
    }

    write(...args) {
        return this._refusal ? false : this._request.write(...args);
    }

    abort() {
        this._request?.abort();
    }

    followRedirect() {
        if (!this._refusal) this._request.followRedirect();
    }
}

function createFeedOriginBoundHttpExecutorClass(ElectronHttpExecutor) {
    return class FeedOriginBoundHttpExecutor extends ElectronHttpExecutor {
        constructor(proxyLoginCallback, isAllowedFeedOrigin) {
            super(proxyLoginCallback);
            if (typeof isAllowedFeedOrigin !== 'function') throw new Error('missing dependency: isAllowedFeedOrigin');
            this.isAllowedFeedOrigin = isAllowedFeedOrigin;
        }

        createRequest(options, callback) {
            const follows = options.redirect === undefined || options.redirect === 'follow';
            return new FeedOriginBoundRequest(options, callback, this.isAllowedFeedOrigin,
                (onResponse) => super.createRequest({ ...options, redirect: follows ? 'manual' : options.redirect }, onResponse));
        }
    };
}

function createSpeakeasyNsisUpdaterClass(NsisUpdater, resolveElectronShell, resolveWindowsSignaturePolicy, createHttpExecutor) {
    if (typeof resolveElectronShell !== 'function') {
        throw new Error('[createSpeakeasyNsisUpdaterClass] missing dependency: resolveElectronShell');
    }
    if (typeof resolveWindowsSignaturePolicy !== 'function') {
        throw new Error('[createSpeakeasyNsisUpdaterClass] missing dependency: resolveWindowsSignaturePolicy');
    }
    if (typeof createHttpExecutor !== 'function') throw new Error('missing dependency: createHttpExecutor');
    return class SpeakeasyNsisUpdater extends NsisUpdater {
        constructor(updaterOptions) {
            super(null);
            this.verifyUpdateCodeSignature = verifyWindowsCodeSignature;
            this.httpExecutor = createHttpExecutor(this);
            this.setFeedURL(updaterOptions);
        }
        dispatchUpdateDownloaded(info) {
            return super.dispatchUpdateDownloaded({ ...info, isAdminRightsRequired: this.downloadedUpdateHelper.downloadedFileInfo.isAdminRightsRequired });
        }
        async verifySignature(tempUpdateFile) {
            const policy = resolveWindowsSignaturePolicy();
            if (!policy) return 'Update authenticity manifest was not verified before download';
            if (policy.policy === 'none') {
                return null;
            }
            if (policy.policy !== 'required') {
                return 'Installation blocked. The update has an unsupported Windows signature policy. Contact the release publisher for a corrected update.';
            }
            return this.verifyUpdateCodeSignature(policy.publisherNames, tempUpdateFile);
        }
        async installVerifiedUpdate({ artifact, isAdminRightsRequired, isCurrent }) {
            const filePath = artifact.filePath;
            if (!filePath) {
                return createApplyOutcome('refused', 'update-installer-unavailable');
            }
            const args = ['--updated', '/S', '--force-run'];
            if (this.installDirectory) {
                args.push(`/D=${this.installDirectory}`);
            }
            const elevate = async () => {
                if (!isCurrent()) {
                    return createApplyOutcome('refused', 'update-authority-changed');
                }
                try {
                    await this.spawnLog(path.join(process.resourcesPath, 'elevate.exe'), [filePath].concat(args));
                    return createApplyOutcome('unconfirmed', 'elevation-unconfirmed');
                } catch (error) {
                    return createApplyOutcome('failed', error?.message || String(error));
                }
            };
            if (!isCurrent()) {
                return createApplyOutcome('refused', 'update-authority-changed');
            }
            if (isAdminRightsRequired) {
                return elevate();
            }
            try {
                await this.spawnLog(filePath, args);
                return createApplyOutcome('launched');
            } catch (error) {
                if (error.code === 'UNKNOWN' || error.code === 'EACCES') {
                    return elevate();
                }
                if (error.code !== 'ENOENT') {
                    return createApplyOutcome('failed', error?.message || String(error));
                }
                if (!isCurrent()) {
                    return createApplyOutcome('refused', 'update-authority-changed');
                }
                try {
                    const failure = await resolveElectronShell().openPath(filePath);
                    return failure
                        ? createApplyOutcome('failed', `Cannot open installer ${filePath}: ${failure}`)
                        : createApplyOutcome('launched');
                } catch (openError) {
                    return createApplyOutcome('failed', openError?.message || String(openError));
                }
            }
        }
    };
}

function createApplyOutcome(outcome, error = null) {
    return { success: outcome === 'launched' || outcome === 'relaunch-scheduled', outcome, error };
}

function appImageReplacementPaths(launcherPath) {
    return Object.freeze({ staged: `${launcherPath}.next`, previous: `${launcherPath}.previous` });
}

function syncFileSystemEntry(entryPath) {
    const handle = fs.openSync(entryPath, 'r');
    try {
        fs.fsyncSync(handle);
    } finally {
        fs.closeSync(handle);
    }
}

function discardAppImageStaging({ staged, previous }, message) {
    let outcome = message;
    for (const entry of [staged, previous]) {
        try {
            fs.rmSync(entry, { force: true });
        } catch (error) {
            outcome += `; removing ${entry} failed: ${error.message}`;
        }
    }
    return outcome;
}

function createSpeakeasyAppImageUpdaterClass(AppImageUpdater, app, launcherPath, createHttpExecutor) {
    if (typeof createHttpExecutor !== 'function') throw new Error('missing dependency: createHttpExecutor');
    if (typeof launcherPath !== 'string' || !path.isAbsolute(launcherPath) || launcherPath.includes('\0')) {
        throw new Error('[createSpeakeasyAppImageUpdaterClass] missing dependency: absolute APPIMAGE path');
    }
    const paths = appImageReplacementPaths(launcherPath);
    return class SpeakeasyAppImageUpdater extends AppImageUpdater {
        constructor(updaterOptions) {
            super(null);
            this.httpExecutor = createHttpExecutor(this);
            this.setFeedURL(updaterOptions);
        }
        async installVerifiedUpdate({ artifact, isCurrent, onReplaced }) {
            if (!isCurrent()) {
                return createApplyOutcome('refused', 'update-authority-changed');
            }
            if (fs.existsSync(paths.previous)) {
                return createApplyOutcome('refused', 'update-awaiting-restart');
            }
            let replaced = false;
            try {
                fs.copyFileSync(artifact.filePath, paths.staged);
                fs.chmodSync(paths.staged, 0o755);
                syncFileSystemEntry(paths.staged);
                if (fs.statSync(paths.staged).size !== artifact.size || hashFileSha512Sync(paths.staged) !== artifact.sha512) {
                    throw new Error('The staged update differs from its verified download');
                }
                fs.linkSync(launcherPath, paths.previous);
                if (!isCurrent()) {
                    return createApplyOutcome('refused', discardAppImageStaging(paths, 'update-authority-changed'));
                }
                fs.renameSync(paths.staged, launcherPath);
                replaced = true;
                onReplaced();
                syncFileSystemEntry(path.dirname(launcherPath));
                app.relaunch({ execPath: launcherPath, args: process.argv.slice(1) });
                return createApplyOutcome('relaunch-scheduled');
            } catch (error) {
                const message = error?.message || String(error);
                return createApplyOutcome('failed', replaced ? message : discardAppImageStaging(paths, message));
            }
        }
    };
}

function requireUpdateInfoVersion(info, eventName) {
    if (!info || typeof info !== 'object') {
        throw new Error(`${eventName} update info must be an object`);
    }
    if (typeof info.version !== 'string' || info.version.length === 0) {
        throw new Error(`${eventName} update info must include version`);
    }
    return info.version;
}

function createDefaultUpdaterFactory(options = {}) {
    const resolveWindowsSignaturePolicy = options.resolveWindowsSignaturePolicy;
    if (typeof resolveWindowsSignaturePolicy !== 'function') {
        throw new Error('[createDefaultUpdaterFactory] missing dependency: resolveWindowsSignaturePolicy');
    }
    if (typeof options.isAllowedFeedOrigin !== 'function') throw new Error('missing dependency: isAllowedFeedOrigin');
    const platform = options.platform || process.platform;
    const env = options.env || process.env;
    const updaterModule = options.updaterModule || require('electron-updater');
    const { ElectronHttpExecutor } = require('electron-updater/out/electronHttpExecutor');
    const FeedOriginBoundHttpExecutor = createFeedOriginBoundHttpExecutorClass(ElectronHttpExecutor);
    const createHttpExecutor = (updater) => new FeedOriginBoundHttpExecutor((authInfo, callback) => updater.emit('login', authInfo, callback), options.isAllowedFeedOrigin);
    const resolveElectronShell = options.resolveElectronShell || (() => require('electron').shell);

    if (platform === 'win32') {
        if (typeof updaterModule.NsisUpdater === 'function') {
            const SpeakeasyNsisUpdater = createSpeakeasyNsisUpdaterClass(
                updaterModule.NsisUpdater,
                resolveElectronShell,
                resolveWindowsSignaturePolicy,
                createHttpExecutor
            );
            return (updaterOptions) => new SpeakeasyNsisUpdater(updaterOptions);
        }
        throw new Error('NsisUpdater is not available from electron-updater');
    }

    if (platform === 'linux') {
        if (!env.APPIMAGE) {
            throw new Error('Linux deb/rpm installs are manual-only; auto-update is available only for AppImage builds');
        }
        if (typeof updaterModule.AppImageUpdater === 'function') {
            if (typeof options.app?.relaunch !== 'function') {
                throw new Error('[createDefaultUpdaterFactory] missing dependency: app.relaunch');
            }
            const SpeakeasyAppImageUpdater = createSpeakeasyAppImageUpdaterClass(updaterModule.AppImageUpdater, options.app, env.APPIMAGE, createHttpExecutor);
            return (updaterOptions) => new SpeakeasyAppImageUpdater(updaterOptions);
        }
        throw new Error('AppImageUpdater is not available from electron-updater');
    }

    throw new Error(`Speakeasy client updates are not supported on ${platform}`);
}

function createSavedServerCompatibilityReader({ listServerProfiles, readServerWireCompatibility, fetchFn, buildServerUrl, timeoutMs, log }) {
    for (const [name, dependency] of Object.entries({ listServerProfiles, readServerWireCompatibility, fetchFn, buildServerUrl })) {
        if (typeof dependency !== 'function') throw new Error(`[createSavedServerCompatibilityReader] missing dependency: ${name}`);
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error('[createSavedServerCompatibilityReader] missing dependency: timeoutMs');
    if (typeof log?.debug !== 'function') throw new Error('[createSavedServerCompatibilityReader] missing dependency: log');
    return async () => Promise.all(listServerProfiles().map(async (profile) => {
        const serverUrl = buildServerUrl(profile);
        if (!serverUrl) return Object.freeze({ name: profile.name, outcome: 'unavailable' });
        try {
            const result = await readServerWireCompatibility({ fetch: fetchFn, serverUrl, signal: AbortSignal.timeout(timeoutMs) });
            return Object.freeze({ name: profile.name, outcome: result.outcome });
        } catch (error) {
            log.debug('[AutoUpdate] Saved server health unavailable: %s', error?.message || String(error));
            return Object.freeze({ name: profile.name, outcome: 'unavailable' });
        }
    }));
}

class DesktopAutoUpdateService {
    constructor(options = {}) {
        if (typeof options.updateAppId !== 'string' || options.updateAppId.trim() === '') {
            throw new Error('[DesktopAutoUpdateService] missing dependency: updateAppId');
        }
        this.updateAppId = options.updateAppId;
        const updateOfferPrompt = options.updateOfferPrompt;
        if (!updateOfferPrompt ||
            typeof updateOfferPrompt.confirmUpdateOffer !== 'function' ||
            typeof updateOfferPrompt.confirmUpdateDespiteServers !== 'function' ||
            typeof updateOfferPrompt.showUpToDate !== 'function' ||
            typeof updateOfferPrompt.showUpdateFailure !== 'function' ||
            typeof updateOfferPrompt.showInstallerStarting !== 'function' ||
            typeof updateOfferPrompt.confirmReleaseKeyPinReset !== 'function') {
            throw new Error('[DesktopAutoUpdateService] missing dependency: updateOfferPrompt');
        }
        this.updateOfferPrompt = updateOfferPrompt;
        if (!Number.isSafeInteger(options.clientWireCompatibilityEpoch) || options.clientWireCompatibilityEpoch < 1) {
            throw new Error('[DesktopAutoUpdateService] missing dependency: clientWireCompatibilityEpoch');
        }
        if (typeof options.readSavedServerCompatibility !== 'function') {
            throw new Error('[DesktopAutoUpdateService] missing dependency: readSavedServerCompatibility');
        }
        if (typeof options.verifiedUpdateRecordPath !== 'string' || !path.isAbsolute(options.verifiedUpdateRecordPath)) {
            throw new Error('[DesktopAutoUpdateService] missing dependency: verifiedUpdateRecordPath');
        }
        this.clientWireCompatibilityEpoch = options.clientWireCompatibilityEpoch;
        this.readSavedServerCompatibility = options.readSavedServerCompatibility;
        this.verifiedUpdateRecordPath = options.verifiedUpdateRecordPath;
        this.app = options.app;
        this.ipcMain = options.ipcMain;
        this.log = options.log || console;
        for (const name of ['getPreference', 'setPreference', 'setAsidePreferenceAndReplace']) {
            if (typeof options[name] !== 'function') throw new Error(`[DesktopAutoUpdateService] missing dependency: ${name}`);
        }
        this.getPreference = options.getPreference;
        this.setPreference = options.setPreference;
        this.setAsidePreferenceAndReplace = options.setAsidePreferenceAndReplace;
        this.validateSender = options.validateSender || (() => true);
        this.safeSendToRenderer = options.safeSendToRenderer || (() => false);
        this.env = options.env || process.env;
        this.feedUrl = Object.prototype.hasOwnProperty.call(options, 'feedUrl')
            ? normalizeBakedFeedUrl(options.feedUrl)
            : loadPackagedFeedUrl();
        this.updaterFactory = options.updaterFactory || null;
        this.platform = options.platform || process.platform;
        this.arch = options.arch || process.arch;
        this.platformKey = `${this.platform}-${this.arch}`;
        this.authenticityTrust = Object.prototype.hasOwnProperty.call(options, 'authenticityTrust')
            ? options.authenticityTrust
            : loadPackagedAuthenticityTrust();
        this.authenticatorFactory = options.authenticatorFactory || createUpdateArtifactAuthenticator;
        this.fetchFn = options.fetchFn;
        this.setTimeoutFn = options.setTimeoutFn || setTimeout;
        this.clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
        this.setIntervalFn = options.setIntervalFn || setInterval;
        this.clearIntervalFn = options.clearIntervalFn || clearInterval;

        this._updater = null;
        this._updaterListeners = [];
        this._ipcRegistered = false;
        this._appImageStartupRetirementPending = true;
        this._initialAutoCheckTimer = null;
        this._autoCheckIntervalTimer = null;
        this._scheduledInitialDelayMs = null;
        this._scheduledIntervalMs = null;
        this._updaterFactoryLoadError = null;
        this._activeCheckPromise = null;
        this._activeDownloadPromise = null;
        this._activeApplyPromise = null;
        this._applyPending = false;
        this._disposePromise = null;
        this._refreshPromise = null;
        this._disposed = false;
        this._activeCheckTrigger = null;
        this._artifactAuthenticator = null;
        this._verifiedUpdate = null;
        this._restoringUpdate = null;
        this._downloadOperation = null;
        this._pendingDownloadedVersion = null;
        this._pendingDownloadedAdminRights = false;
        this._configuredFeedUrl = null;
        this._updateOfferPromise = null;
        this._deferredOfferVersions = new Set();
        this._releaseKeyPinPromptedThisLaunch = false;
        this._releaseKeyPinResetPrompt = null;

        this.state = {
            enabled: true,
            configured: false,
            feedUrl: this.feedUrl,
            channel: 'stable',
            electronChannel: STABLE_UPDATE_CHANNEL,
            autoDownload: false,
            autoInstallOnAppQuit: false,
            autoCheck: true,
            checkInProgress: false,
            downloadInProgress: false,
            updateAvailable: false,
            updateDownloaded: false,
            downloadFailed: false,
            latestVersion: null,
            downloadedVersion: null,
            applyRefusal: null,
            lastCheckAt: null,
            lastError: null,
            lastEvent: 'init',
            releaseKeyPin: null,
            currentVersion: this._getCurrentVersion()
        };
    }

    async start() {
        this._disposed = false;
        this._registerIpcHandlers();
        const result = await this.refreshConfiguration('startup');
        if (result.configured) await this._restoreVerifiedUpdate();
        return result;
    }

    async checkForUpdatesFromSettings() {
        if (this.state.releaseKeyPin?.status === 'damaged' && !await this._offerReleaseKeyPinReset('manual')) {
            return { success: false, error: 'release-key-pin-reset-failed' };
        }
        return this.checkForUpdates('manual');
    }

    checkForUpdatesFromTray() {
        return this._runUpdateOffer(TRAY_CHECK_TRIGGER);
    }

    _runUpdateOffer(trigger) {
        if (this._updateOfferPromise) {
            return this._updateOfferPromise;
        }
        const operation = this._offerUpdate(trigger).catch(async (error) => {
            const message = error?.message ?? String(error);
            this._setState({ lastEvent: 'offer-failed', lastError: message });
            this._emitTelemetry('offer-failed', { trigger, message });
            this._log('error', 'Update offer failed: %s', message);
            if (!this._disposed && !AUTOMATIC_CHECK_TRIGGERS.has(trigger)) {
                try {
                    await this.updateOfferPrompt.showUpdateFailure(updateFailureNotice('offer-failed').guidance);
                } catch (dialogError) {
                    this._log('error', 'Could not display the update failure dialog: %o', dialogError);
                }
            }
        }).finally(() => {
            if (this._updateOfferPromise === operation) {
                this._updateOfferPromise = null;
            }
        });
        this._updateOfferPromise = operation;
        return operation;
    }

    async _offerReleaseKeyPinReset(trigger) {
        if (this._releaseKeyPinResetPrompt) return this._releaseKeyPinResetPrompt;
        const operation = (async () => {
            if (this._disposed) return false;
            const reset = await this.updateOfferPrompt.confirmReleaseKeyPinReset(this._getCurrentVersion());
            if (this._disposed) return false;
            if (reset) {
                try {
                    this.resetReleaseKeyPin(trigger);
                } catch (error) {
                    const message = error?.message || String(error);
                    this._log('error', 'Resetting update trust failed: %s', message);
                    this._setState({ lastEvent: 'release-key-pin-reset-failed', lastError: message });
                    this._emitTelemetry('release-key-pin-reset-failed', { trigger, message });
                    await this.updateOfferPrompt.showUpdateFailure(updateFailureNotice('release-key-pin-reset-failed').guidance);
                    return false;
                }
            }
            return true;
        })().finally(() => {
            if (this._releaseKeyPinResetPrompt === operation) this._releaseKeyPinResetPrompt = null;
        });
        this._releaseKeyPinResetPrompt = operation;
        return operation;
    }

    async _offerUpdate(trigger) {
        const automatic = AUTOMATIC_CHECK_TRIGGERS.has(trigger);
        if (this.state.releaseKeyPin?.status === 'damaged' &&
            (!automatic || !this._releaseKeyPinPromptedThisLaunch)) {
            this._releaseKeyPinPromptedThisLaunch = true;
            if (!await this._offerReleaseKeyPinReset(trigger)) return;
        }
        const check = await this.checkForUpdates(trigger);
        if (this._disposed) {
            return;
        }
        if (!check.success) {
            if (!automatic) {
                this._log('error', 'Update check failed: %s', check.error);
                await this.updateOfferPrompt.showUpdateFailure(updateFailureNotice(check.error === 'updater-not-configured' ? 'updater-unavailable' : 'check-failed').guidance);
            }
            return;
        }
        if (!this.state.updateAvailable) {
            if (!automatic) {
                await this.updateOfferPrompt.showUpToDate(this._getCurrentVersion());
            }
            return;
        }
        const version = this.state.latestVersion;
        if (automatic && this._deferredOfferVersions.has(version)) {
            return;
        }
        let authentication;
        let affectedServers;
        try {
            authentication = await this._authenticateOfferedManifest(trigger);
            affectedServers = await this._readServerReadiness(authentication.manifest);
        } catch (error) {
            const message = error?.message || String(error);
            const event = error?.code === 'release-key-pin-damaged' ? error.code : 'offer-authenticity-failed';
            this._setState({ lastEvent: event, lastError: message });
            this._emitTelemetry(event, { trigger, message });
            if (!automatic) {
                this._log('error', 'Update offer failed: %s', message);
                await this.updateOfferPrompt.showUpdateFailure(updateFailureNotice(event, message).guidance);
            }
            return;
        }
        if (this._disposed) return;
        if (affectedServers.length > 0 && automatic) {
            this._log('debug', 'Update %s waits for %d saved servers', version, affectedServers.length);
            this._emitTelemetry('update-offer-held', { trigger, version, affectedServers: affectedServers.length });
            return;
        }
        const accepted = affectedServers.length > 0
            ? await this.updateOfferPrompt.confirmUpdateDespiteServers(version, affectedServers)
            : await this.updateOfferPrompt.confirmUpdateOffer(version);
        if (this._disposed) {
            return;
        }
        if (!accepted) {
            this._deferredOfferVersions.add(version);
            this._log('debug', 'Update offer for %s deferred until next launch', version);
            return;
        }
        if (!(this.state.updateDownloaded && this._verifiedUpdate?.manifest.version === version)) {
            const download = await this._coalesceDownload(trigger, (canReplaceApply) => this._downloadVerified(trigger, authentication, canReplaceApply));
            if (this._disposed) return;
            if (!download.success) {
                this._log('error', 'Update download failed: %s', download.error);
                await this.updateOfferPrompt.showUpdateFailure(updateFailureNotice(download.error === 'update-authority-changed' ? 'download-changed' : this.state.lastEvent, download.error).guidance);
                return;
            }
        }
        const apply = await this.applyUpdate(trigger);
        if (apply.outcome === 'unconfirmed') {
            await this.updateOfferPrompt.showInstallerStarting(version);
            return;
        }
        if (!apply.success) {
            this._log('error', 'Update install did not start (%s): %s', apply.outcome, apply.error);
            let event = 'install-failed';
            if (apply.outcome === 'refused') event = 'apply-refused';
            if (apply.outcome === 'failed' && this.state.lastEvent.startsWith('apply-')) event = this.state.lastEvent;
            await this.updateOfferPrompt.showUpdateFailure(`Version ${version} was not installed. ${updateFailureNotice(event, apply.error).guidance}`);
        }
    }

    resetReleaseKeyPin(trigger) {
        const outcome = this._artifactAuthenticator.resetDamagedReleaseKeyPin();
        this._setState({ releaseKeyPin: this._artifactAuthenticator.releaseKeyPinState() });
        this._emitTelemetry('release-key-pin-reset', { trigger, outcome });
        return outcome;
    }

    hasPendingApply() {
        return this._applyPending;
    }

    awaitPendingApply() {
        return Promise.all(this._activeApplyPromise ? [this._activeApplyPromise] : []);
    }

    dispose() {
        if (this._disposePromise) {
            return this._disposePromise;
        }
        this._disposed = true;
        if (this._updater && this._updater.autoInstallOnAppQuit !== false) {
            this._updater.autoInstallOnAppQuit = false;
        }
        this._clearAutoCheckTimers();
        this._detachUpdaterListeners();
        this._activeCheckPromise = null;
        this._activeDownloadPromise = null;
        this._refreshPromise = null;
        this._verifiedUpdate = null;
        this._restoringUpdate = null;
        this._downloadOperation = null;
        this._pendingDownloadedVersion = null;
        this._pendingDownloadedAdminRights = false;
        this._configuredFeedUrl = null;

        if (this._ipcRegistered && this.ipcMain && typeof this.ipcMain.removeHandler === 'function') {
            this.ipcMain.removeHandler('auto-update-get-state');
            this.ipcMain.removeHandler('auto-update-check');
            this.ipcMain.removeHandler('auto-update-download');
            this.ipcMain.removeHandler('auto-update-apply');
            this.ipcMain.removeHandler('auto-update-bootstrap-complete');
            this._ipcRegistered = false;
        }
        this._disposePromise = this.awaitPendingApply();
        return this._disposePromise;
    }

    getState() {
        return {
            ...this.state,
            currentVersion: this._getCurrentVersion()
        };
    }

    async refreshConfiguration(trigger = 'manual') {
        if (this._disposed) return { enabled: true, configured: false, reason: 'service-disposed' };
        if (this._refreshPromise) {
            return this._refreshPromise;
        }

        this._refreshPromise = (async () => {
            const feedUrl = normalizeBakedFeedUrl(this.feedUrl);
            const autoCheck = normalizeBoolean(this.getPreference('features.autoUpdateV2.autoCheck'), true);
            const autoCheckInitialDelayMs = normalizeInteger(
                coalesceSettingValue(this.getPreference('features.autoUpdateV2.autoCheckInitialDelayMs')),
                DEFAULT_AUTO_CHECK_INITIAL_DELAY_MS,
                { min: 0, max: 600000 }
            );
            const autoCheckIntervalMs = normalizeInteger(
                coalesceSettingValue(this.getPreference('features.autoUpdateV2.autoCheckIntervalMs')),
                DEFAULT_AUTO_CHECK_INTERVAL_MS,
                { min: 60000, max: 7 * 24 * 60 * 60 * 1000 }
            );

            if (!feedUrl) {
                this._resetVerifiedUpdate();
                this._clearAutoCheckTimers();
                this._setState({
                    configured: false,
                    feedUrl: null,
                    autoCheck,
                    downloadFailed: false,
                    lastEvent: 'feed-url-missing',
                    lastError: 'The packaged update feed URL is missing or invalid'
                });
                this._emitTelemetry('feed-url-missing', { trigger });
                return { enabled: true, configured: false, reason: 'feed-url-missing' };
            }

            if (this._configuredFeedUrl && this._configuredFeedUrl !== feedUrl) {
                this._resetVerifiedUpdate();
            }
            try {
                this._artifactAuthenticator = this.authenticatorFactory({
                    ...this.authenticityTrust,
                    feedUrl,
                    readFeedHostPin: () => this.getPreference(FEED_HOST_PIN_PREFERENCE_KEY),
                    writeFeedHostPin: (value) => this.setPreference(FEED_HOST_PIN_PREFERENCE_KEY, value),
                    replaceDamagedFeedHostPin: ({ row, reason, replacement }) => this.setAsidePreferenceAndReplace(
                        FEED_HOST_PIN_PREFERENCE_KEY, row, `feed_host_pin_${reason}`, replacement),
                    readReleaseKeyPin: () => this.getPreference(RELEASE_KEY_PIN_PREFERENCE_KEY),
                    writeReleaseKeyPin: (value) => this.setPreference(RELEASE_KEY_PIN_PREFERENCE_KEY, value),
                    replaceDamagedReleaseKeyPin: ({ row, reason, replacement }) => this.setAsidePreferenceAndReplace(
                        RELEASE_KEY_PIN_PREFERENCE_KEY, row, `release_key_pin_${reason}`, replacement),
                    fetchFn: this.fetchFn
                });
            } catch (error) {
                    this._clearAutoCheckTimers();
                    this._resetVerifiedUpdate();
                    const reason = `Update authenticity trust is unavailable: ${error.message}`;
                    this._setState({
                        configured: false,
                        feedUrl,
                        autoCheck,
                        lastEvent: 'authenticity-unavailable',
                        lastError: reason
                    });
                    this._emitTelemetry('authenticity-unavailable', { trigger, reason });
                    return { enabled: true, configured: false, reason: 'authenticity-unavailable' };
            }

            const updater = this._getOrCreateUpdater(feedUrl);
            if (!updater) {
                const reason = this._updaterFactoryLoadError
                    ? `Failed to initialize updater: ${this._updaterFactoryLoadError.message}`
                    : 'Failed to initialize updater';

                this._clearAutoCheckTimers();
                this._setState({
                    configured: false,
                    feedUrl,
                    autoCheck,
                    downloadFailed: false,
                    lastEvent: 'updater-unavailable',
                    lastError: reason
                });
                this._emitTelemetry('updater-unavailable', { trigger, reason });
                return { enabled: true, configured: false, reason: 'updater-unavailable' };
            }

            const configureResult = this._configureUpdater(updater, feedUrl);
            if (!configureResult.success) {
                this._clearAutoCheckTimers();
                this._setState({
                    configured: false,
                    feedUrl,
                    autoCheck,
                    downloadFailed: false,
                    lastEvent: 'updater-configure-failed',
                    lastError: configureResult.error
                });
                this._emitTelemetry('updater-configure-failed', { trigger, reason: configureResult.error });
                return { enabled: true, configured: false, reason: 'updater-configure-failed' };
            }

            this._configuredFeedUrl = feedUrl;
            const releaseKeyPin = this._artifactAuthenticator.releaseKeyPinState();
            this._setState({
                configured: true,
                releaseKeyPin,
                feedUrl,
                channel: 'stable',
                electronChannel: STABLE_UPDATE_CHANNEL,
                autoDownload: false,
                autoInstallOnAppQuit: false,
                autoCheck,
                downloadFailed: false,
                ...(!this.state.updateDownloaded ? { applyRefusal: null } : {}),
                lastEvent: 'configured',
                lastError: null
            });

            if (releaseKeyPin.status === 'damaged') {
                this._log('warn', 'Release key pin is damaged (%s); updates are paused until trust is reset or a recovery-signed release arrives', releaseKeyPin.reason);
                this._emitTelemetry('release-key-pin-damaged', { trigger, reason: releaseKeyPin.reason });
            }

            if (autoCheck) {
                this._scheduleAutomaticChecks(autoCheckInitialDelayMs, autoCheckIntervalMs);
            } else {
                this._clearAutoCheckTimers();
            }

            this._emitTelemetry('configured', {
                trigger,
                channel: 'stable',
                electronChannel: STABLE_UPDATE_CHANNEL,
                autoDownload: false,
                autoCheck
            });

            return {
                enabled: true,
                configured: true,
                channel: 'stable',
                electronChannel: STABLE_UPDATE_CHANNEL
            };
        })();

        try {
            return await this._refreshPromise;
        } finally {
            this._refreshPromise = null;
        }
    }

    async checkForUpdates(trigger = 'manual') {
        if (!this._updater || !this.state.configured) {
            return { success: false, error: 'updater-not-configured' };
        }
        if (this._disposed) {
            return { success: false, error: 'service-disposed' };
        }
        if (this._activeCheckPromise) {
            return this._activeCheckPromise;
        }

        this._activeCheckPromise = (async () => {
            this._activeCheckTrigger = trigger;
            this._setState({ checkInProgress: true, lastEvent: 'check-requested', lastError: null });
            this._emitTelemetry('check-requested', { trigger });

            try {
                const result = await this._updater.checkForUpdates();
                const updateInfo = result?.updateInfo || null;
                this._setState({
                    checkInProgress: false,
                    lastCheckAt: new Date().toISOString(),
                    lastError: null,
                    latestVersion: updateInfo?.version || this.state.latestVersion
                });
                return { success: true, updateInfo };
            } catch (error) {
                this._setState({
                    checkInProgress: false,
                    lastCheckAt: new Date().toISOString(),
                    lastError: error?.message || String(error),
                    lastEvent: 'check-failed'
                });
                this._emitTelemetry('check-failed', { trigger, message: error?.message || String(error) });
                return { success: false, error: error?.message || String(error) };
            } finally {
                this._activeCheckPromise = null;
                this._activeCheckTrigger = null;
            }
        })();

        return this._activeCheckPromise;
    }

    isAllowedFeedOrigin(origin) {
        return this._artifactAuthenticator.isAllowedFeedOrigin(origin);
    }

    async _authenticateOfferedManifest(trigger) {
        const pinWasDamaged = this.state.releaseKeyPin?.status === 'damaged';
        try {
            const feedUrl = this._configuredFeedUrl;
            const authentication = await this._artifactAuthenticator.authenticateManifest({
                appId: this.updateAppId,
                channel: STABLE_UPDATE_CHANNEL,
                platformKey: this.platformKey,
                version: this.state.latestVersion
            });
            return Object.freeze({ ...authentication, feedUrl });
        } finally {
            if (pinWasDamaged) this._refreshDamagedReleaseKeyPinState(trigger);
        }
    }

    async _readServerReadiness(manifest) {
        if (manifest.wireCompatibilityEpoch === this.clientWireCompatibilityEpoch) return NO_AFFECTED_SERVERS;
        const servers = await this.readSavedServerCompatibility();
        return Object.freeze(servers
            .filter((server) => server.outcome === 'compatible' || server.outcome === 'unavailable')
            .map((server) => Object.freeze({ name: server.name, reason: server.outcome === 'compatible' ? 'not-ready' : 'unchecked' })));
    }

    _coalesceDownload(trigger, operation) {
        if (this._activeDownloadPromise) return this._activeDownloadPromise;
        const canReplaceApply = !this.hasPendingApply();
        const pending = Promise.resolve().then(async () => {
            if (this._restoringUpdate !== null) await this._restoringUpdate.promise;
            if (this._disposed) return { success: false, error: 'service-disposed' };
            return operation(canReplaceApply);
        }).finally(() => {
            if (this._activeDownloadPromise === pending) this._activeDownloadPromise = null;
        });
        this._activeDownloadPromise = pending;
        return pending;
    }

    async downloadUpdate(trigger = 'manual') {
        if (!this._updater || !this.state.configured) {
            return { success: false, error: 'updater-not-configured' };
        }
        if (this._disposed) {
            return { success: false, error: 'service-disposed' };
        }
        return this._coalesceDownload(trigger, async (canReplaceApply) => {
            let authentication;
            let affectedServers;
            try {
                authentication = await this._authenticateOfferedManifest(trigger);
                affectedServers = await this._readServerReadiness(authentication.manifest);
            } catch (error) {
                return this._failDownload(trigger, error, 'download-authenticity-failed');
            }
            if (this._disposed) return { success: false, error: 'service-disposed' };
            if (affectedServers.length > 0 &&
                !(await this.updateOfferPrompt.confirmUpdateDespiteServers(authentication.manifest.version, affectedServers))) {
                return { success: false, outcome: 'deferred-for-servers', error: null };
            }
            if (this._disposed) return { success: false, error: 'service-disposed' };
            return this._downloadVerified(trigger, authentication, canReplaceApply);
        });
    }

    async _downloadVerified(trigger, authentication, canReplaceApply) {
        const { manifest } = authentication;
        if (authentication.feedUrl !== this._configuredFeedUrl) return { success: false, error: 'update-authority-changed' };
        if (this._verifiedUpdate && compareVersions(manifest.version, this._verifiedUpdate.manifest.version) < 0) {
            const message = 'The offered update is older than the saved verified download';
            this._setState({ lastEvent: 'older-download-refused', lastError: message });
            this._emitTelemetry('older-download-refused', { trigger, message });
            return { success: false, error: message };
        }
        this._clearPendingDownload();
        const operation = Object.freeze({ authentication, feedUrl: this._configuredFeedUrl, updater: this._updater });
        this._downloadOperation = operation;
        this._setState({
            downloadInProgress: true,
            downloadFailed: false,
            applyRefusal: null,
            lastEvent: 'download-requested',
            lastError: null
        });
        this._emitTelemetry('download-requested', { trigger });
        let failureEvent = 'download-failed';
        try {
            if (this._disposed) return { success: false, error: 'service-disposed' };
            if (this._verifiedUpdate) {
                const retained = await this._retainVerifiedUpdateForReplacement(this._verifiedUpdate);
                if (retained === null) return { success: false, error: 'update-authority-changed' };
            }
            const previous = this._verifiedUpdate;
            const result = await operation.updater.downloadUpdate();
            failureEvent = 'download-authenticity-failed';
            if (this._disposed) return { success: false, error: 'service-disposed' };
            if (this._downloadOperation !== operation || this._configuredFeedUrl !== operation.feedUrl) {
                return { success: false, error: 'update-authority-changed' };
            }
            const version = this._pendingDownloadedVersion;
            if (version !== manifest.version) throw new Error('Downloaded update version differs from authenticated manifest');
            const verified = await this._artifactAuthenticator.verifyDownloadedArtifact(operation.authentication, this._collectDownloadedArtifactPaths(result));
            if (this._disposed) return { success: false, error: 'service-disposed' };
            if (this._downloadOperation !== operation || this._configuredFeedUrl !== operation.feedUrl) {
                return { success: false, error: 'update-authority-changed' };
            }
            if (!verified?.proof || typeof verified.proof.manifest !== 'string' || typeof verified.proof.signature !== 'string') throw Object.assign(new Error('Authenticated update proof is missing'), { code: 'update-proof-missing' });
            this._artifactAuthenticator.validateProof(verified);
            const record = Object.freeze({ ...verified, isAdminRightsRequired: this._pendingDownloadedAdminRights });
            this._verifiedUpdate = record;
            if (this._writeVerifiedUpdateRecord(record) && previous?.artifact.filePath !== record.artifact.filePath) {
                this._removeRetainedUpdateArtifact(previous);
            }
            if (canReplaceApply && !this.hasPendingApply()) this._activeApplyPromise = null;
            this._pendingDownloadedVersion = null;
            this._pendingDownloadedAdminRights = false;
            const ready = this.state.latestVersion === version;
            this._setState({
                downloadInProgress: false,
                downloadFailed: false,
                updateDownloaded: ready,
                downloadedVersion: ready ? version : null,
                lastEvent: 'update-downloaded-authenticated',
                lastError: null
            });
            this._emitTelemetry('update-downloaded-authenticated', { version });
            return { success: true, files: result };
        } catch (error) {
            if (this._disposed) return { success: false, error: 'service-disposed' };
            if (this._configuredFeedUrl !== operation.feedUrl) return { success: false, error: 'update-authority-changed' };
            return this._failDownload(trigger, error, failureEvent);
        } finally {
            if (this._downloadOperation === operation) this._downloadOperation = null;
        }
    }

    _failDownload(trigger, error, event) {
        const message = error?.message || String(error);
        if (error?.code === 'release-key-pin-damaged') event = error.code;
        if (error?.code === 'ERR_UPDATER_INVALID_SIGNATURE') event = 'windows-signature-failed';
        const clearRefusal = !this.state.updateDownloaded;
        this._clearPendingDownload();
        this._setState({
            downloadInProgress: false,
            downloadFailed: true,
            ...(clearRefusal ? { applyRefusal: null } : {}),
            lastError: message,
            lastEvent: event
        });
        this._emitTelemetry(event, { trigger, message });
        return { success: false, reason: error?.code ?? 'update-verification-failed', error: message };
    }

    applyUpdate(trigger = 'manual') {
        if (this._disposed) {
            return Promise.resolve(createApplyOutcome('refused', 'service-disposed'));
        }
        if (this._activeApplyPromise) {
            return this._activeApplyPromise;
        }
        const operation = Promise.resolve().then(() => this._applyUpdate(trigger));
        this._activeApplyPromise = operation;
        this._applyPending = true;
        operation.then((result) => {
            this._applyPending = false;
            if (!result.success && this._activeApplyPromise === operation) {
                this._activeApplyPromise = null;
            }
        }, (error) => {
            this._log('error', 'Update apply retirement remains pending: %s', error?.message || String(error));
        });
        return operation;
    }

    _getApplyRefusal(record, version, updater) {
        if (this._disposed) {
            return 'service-disposed';
        }
        if (!this.state.configured || this._updater !== updater ||
            !this.state.updateDownloaded || this._verifiedUpdate !== record ||
            this.state.latestVersion !== version || this.state.downloadedVersion !== version) {
            return 'update-authority-changed';
        }
        try { this._artifactAuthenticator.validateProof(record); }
        catch (error) { return error?.message || 'update-proof-unverified'; }
        return null;
    }

    async _applyUpdate(trigger) {
        const record = this._verifiedUpdate;
        const version = record?.manifest.version ?? null;
        const downloadedVersion = this.state.downloadedVersion;
        const refuse = (reason) => {
            this._log('warn', 'Update install refused: %s', reason);
            if (this._verifiedUpdate === record && this.state.downloadedVersion === downloadedVersion) {
                this._setState({ applyRefusal: reason, lastEvent: 'apply-refused', lastError: null });
                this._emitTelemetry('apply-refused', { trigger, version });
            }
            return createApplyOutcome('refused', reason);
        };
        if (this._disposed) return refuse('service-disposed');
        if (!this._updater || !this.state.configured) return refuse('updater-not-configured');
        if (!this.state.updateDownloaded || !record) return refuse('update-not-downloaded');
        if (typeof this._updater.installVerifiedUpdate !== 'function') return refuse('updater-missing-install-verified-update');
        const updater = this._updater;
        this._setState({ applyRefusal: null, lastEvent: 'apply-requested', lastError: null });
        this._emitTelemetry('apply-requested', { trigger });
        try {
            const admissionRefusal = this._getApplyRefusal(record, version, updater);
            if (admissionRefusal) {
                return refuse(admissionRefusal);
            }
            await this._artifactAuthenticator.revalidate(record, {
                appId: this.updateAppId,
                channel: STABLE_UPDATE_CHANNEL,
                platformKey: this.platformKey,
                version
            });
            const refusal = this._getApplyRefusal(record, version, updater);
            if (refusal) {
                return refuse(refusal);
            }
            const policy = record.manifest.windowsSignature;
            if (policy?.policy === 'required') {
                let failure;
                try {
                    failure = await updater.verifyUpdateCodeSignature(policy.publisherNames, record.artifact.filePath);
                } catch (error) {
                    failure = error?.message || String(error);
                }
                const signatureCheckRefusal = this._getApplyRefusal(record, version, updater);
                if (signatureCheckRefusal) return refuse(signatureCheckRefusal);
                if (failure !== null) {
                    this._setState({ lastEvent: 'apply-windows-signature-failed', lastError: failure });
                    this._emitTelemetry('apply-windows-signature-failed', { trigger, message: failure });
                    return createApplyOutcome('failed', failure);
                }
            }
            let result;
            try {
                result = await updater.installVerifiedUpdate({
                    artifact: record.artifact,
                    isAdminRightsRequired: record.isAdminRightsRequired,
                    isCurrent: () => this._getApplyRefusal(record, version, updater) === null,
                    onReplaced: () => { this._appImageStartupRetirementPending = false; }
                });
            } catch (error) {
                const refusal = this._getApplyRefusal(record, version, updater);
                if (refusal) return refuse(refusal);
                result = createApplyOutcome('failed', error?.message ?? String(error));
            }
            if (result?.outcome === 'refused') {
                const reason = this._getApplyRefusal(record, version, updater) ?? result.error;
                return refuse(reason || 'install-refused');
            }
            if (result?.outcome === 'unconfirmed') {
                this._setState({ lastEvent: 'apply-elevation-requested', lastError: null });
                this._emitTelemetry('apply-elevation-requested', { trigger });
                return result;
            }
            if (!result?.success || !['launched', 'relaunch-scheduled'].includes(result.outcome)) {
                const message = result?.error || 'Installer returned an unexpected outcome';
                this._setState({ lastEvent: 'apply-handoff-failed', lastError: message });
                this._log('error', 'Update installer handoff failed: %s (%o)', message, result);
                this._emitTelemetry('apply-handoff-failed', { trigger, message });
                return createApplyOutcome('failed', message);
            }
            this.setTimeoutFn(() => {
                if (!this._disposed) {
                    this.app.quit();
                }
            }, 0);
            return result;
        } catch (error) {
            const refusal = this._getApplyRefusal(record, version, updater);
            if (refusal) {
                return refuse(refusal);
            }
            const message = error?.message || String(error);
            this._resetVerifiedUpdate({ keepArtifact: true });
            this._setState({ lastEvent: 'apply-authenticity-failed', lastError: message });
            this._log('error', 'Update apply failed: %s', message);
            this._emitTelemetry('apply-authenticity-failed', { trigger, message });
            return createApplyOutcome('failed', message);
        }
    }

    _refreshDamagedReleaseKeyPinState(trigger) {
        const releaseKeyPin = this._artifactAuthenticator.releaseKeyPinState();
        this._setState({ releaseKeyPin });
        if (releaseKeyPin.status !== 'damaged') {
            this._emitTelemetry('release-key-pin-recovered', { trigger });
        }
    }

    _resolveWindowsSignaturePolicy() {
        return this._downloadOperation?.authentication.manifest.platformKey === 'win32-x64' ? this._downloadOperation.authentication.manifest.windowsSignature : null;
    }

    _collectDownloadedArtifactPaths(result) {
        const candidates = Array.isArray(result) ? [...result] : [];
        if (typeof result === 'string') {
            candidates.push(result);
        }
        for (const candidate of [
            this._updater?.installerPath,
            this._updater?.downloadedUpdateHelper?.file
        ]) {
            if (typeof candidate === 'string') {
                candidates.push(candidate);
            }
        }
        return [...new Set(candidates.filter((candidate) => typeof candidate === 'string' && candidate.trim()))];
    }

    _retireReplacedAppImage() {
        if (this.platform !== 'linux' || !this.env.APPIMAGE) return true;
        let retired = true;
        const { staged, previous } = appImageReplacementPaths(this.env.APPIMAGE);
        for (const entry of [previous, staged]) {
            try {
                if (!fs.existsSync(entry)) continue;
                fs.rmSync(entry, { force: true });
                this._log('debug', 'Removed %s after the application started', entry);
            } catch (error) {
                retired = false;
                this._log('warn', 'Keeping %s: %s', entry, error.message);
            }
        }
        return retired;
    }

    async _retainVerifiedUpdateForReplacement(record) {
        const filePath = path.join(`${this.verifiedUpdateRecordPath}.artifacts`, record.artifact.fileName);
        if (record.artifact.filePath === filePath) return record;
        await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
        await fs.promises.copyFile(record.artifact.filePath, filePath);
        const artifact = await verifyArtifactFile(filePath, record.artifact);
        const handle = await fs.promises.open(filePath, 'r');
        try { await handle.sync(); }
        finally { await handle.close(); }
        if (this._disposed || this._verifiedUpdate !== record) {
            await fs.promises.rm(filePath, { force: true });
            return null;
        }
        const retained = Object.freeze({ ...record, artifact });
        if (!this._writeVerifiedUpdateRecord(retained)) throw new Error('The saved update could not be retained; the replacement download was not started');
        this._verifiedUpdate = retained;
        return retained;
    }

    _removeRetainedUpdateArtifact(record) {
        if (record && path.dirname(record.artifact.filePath) === `${this.verifiedUpdateRecordPath}.artifacts`) {
            fs.rmSync(record.artifact.filePath, { force: true });
        }
    }

    _writeVerifiedUpdateRecord(record) {
        const temporaryPath = `${this.verifiedUpdateRecordPath}.${process.pid}.tmp`;
        let handle;
        try {
            const bytes = Buffer.from(JSON.stringify({
                downloadedByVersion: this._getCurrentVersion(),
                filePath: record.artifact.filePath,
                isAdminRightsRequired: record.isAdminRightsRequired,
                manifest: record.proof.manifest,
                signature: record.proof.signature
            }));
            fs.mkdirSync(path.dirname(this.verifiedUpdateRecordPath), { recursive: true });
            handle = fs.openSync(temporaryPath, 'w', 0o600);
            fs.writeFileSync(handle, bytes);
            fs.fsyncSync(handle);
            fs.closeSync(handle);
            handle = undefined;
            fs.renameSync(temporaryPath, this.verifiedUpdateRecordPath);
            return true;
        } catch (error) {
            let message = error?.message || String(error);
            if (handle !== undefined) {
                try { fs.closeSync(handle); }
                catch (closeError) { message += `; closing the saved record failed: ${closeError.message}`; }
            }
            try { fs.rmSync(temporaryPath, { force: true }); }
            catch (removeError) {
                if (removeError.code !== 'ENOTDIR') message += `; removing the partial record failed: ${removeError.message}`;
            }
            this._log('error', 'Keeping the verified update for this session only: %s', message);
            this._emitTelemetry('verified-update-persist-failed', { message });
            return false;
        }
    }

    _restoreVerifiedUpdate() {
        if (this._disposed || this._verifiedUpdate !== null) return Promise.resolve();
        if (this._restoringUpdate !== null) return this._restoringUpdate.promise;
        const restoration = { promise: null };
        this._restoringUpdate = restoration;
        restoration.promise = this._restoreVerifiedUpdateRecord(restoration).finally(() => {
            if (this._restoringUpdate === restoration) this._restoringUpdate = null;
        });
        return restoration.promise;
    }

    async _restoreVerifiedUpdateRecord(restoration) {
        let source;
        try {
            source = fs.readFileSync(this.verifiedUpdateRecordPath, 'utf8');
        } catch (error) {
            if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
            throw error;
        }
        let stored;
        try {
            stored = JSON.parse(source);
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            this._discardVerifiedUpdateRecord('its saved record is unreadable', null);
            return;
        }
        const fields = ['downloadedByVersion', 'filePath', 'isAdminRightsRequired', 'manifest', 'signature'];
        if (!stored || typeof stored !== 'object' || Array.isArray(stored) ||
            JSON.stringify(Object.keys(stored)) !== JSON.stringify(fields) ||
            !['downloadedByVersion', 'filePath', 'manifest', 'signature'].every((field) => typeof stored[field] === 'string' && stored[field].trim().length > 0) ||
            typeof stored.isAdminRightsRequired !== 'boolean' || !path.isAbsolute(stored.filePath)) {
            this._discardVerifiedUpdateRecord('its saved record is unreadable', null);
            return;
        }
        if (stored.downloadedByVersion !== this._getCurrentVersion()) {
            fs.rmSync(this.verifiedUpdateRecordPath, { force: true });
            this._log('debug', 'Retired a saved update from another application version');
            return;
        }
        const outcome = await this._artifactAuthenticator.restoreVerifiedArtifact({ filePath: stored.filePath, manifest: stored.manifest, signature: stored.signature }, {
            appId: this.updateAppId, channel: STABLE_UPDATE_CHANNEL, platformKey: this.platformKey
        });
        if (this._disposed || this._restoringUpdate !== restoration) return;
        if (outcome.status === 'refused') {
            this._discardVerifiedUpdateRecord(outcome.message, outcome.damagedArtifactPath);
            return;
        }
        try { this._artifactAuthenticator.validateProof(outcome.record); }
        catch (error) {
            this._discardVerifiedUpdateRecord(error.message, null);
            return;
        }
        const record = Object.freeze({ ...outcome.record, isAdminRightsRequired: stored.isAdminRightsRequired });
        this._verifiedUpdate = record;
        if (this.state.downloadInProgress || (this.state.updateAvailable && this.state.latestVersion !== record.manifest.version)) return;
        this._setState({ updateAvailable: true, updateDownloaded: true, latestVersion: record.manifest.version,
            downloadedVersion: record.manifest.version, lastEvent: 'update-restored-authenticated', lastError: null });
        this._emitTelemetry('update-restored-authenticated', { version: record.manifest.version });
    }

    _discardVerifiedUpdateRecord(message, damagedArtifactPath) {
        fs.rmSync(this.verifiedUpdateRecordPath, { force: true });
        if (damagedArtifactPath !== null) fs.rmSync(damagedArtifactPath, { force: true });
        this._log('warn', 'Discarded the saved update download: %s', message);
        this._setState({ lastEvent: 'verified-update-discarded', lastError: `The saved update download was discarded: ${message}` });
        this._emitTelemetry('verified-update-discarded', { message });
    }

    _resetVerifiedUpdate({ keepArtifact = false } = {}) {
        try {
            fs.rmSync(this.verifiedUpdateRecordPath, { force: true });
        } catch (error) {
            if (error.code !== 'ENOTDIR') throw error;
        }
        if (!keepArtifact) this._removeRetainedUpdateArtifact(this._verifiedUpdate);
        this._verifiedUpdate = null;
        this._restoringUpdate = null;
        this._clearPendingDownload();
        this._setState({ downloadInProgress: false });
    }

    _clearPendingDownload() {
        this._downloadOperation = null;
        this._pendingDownloadedVersion = null;
        this._pendingDownloadedAdminRights = false;
        this._setState({
            updateDownloaded: false,
            downloadedVersion: null
        });
    }

    _registerIpcHandlers() {
        if (this._ipcRegistered || !this.ipcMain) {
            return;
        }

        const handle = (channel, handler) => {
            if (typeof this.ipcMain.removeHandler === 'function') {
                this.ipcMain.removeHandler(channel);
            }
            this.ipcMain.handle(channel, handler);
        };

        handle('auto-update-get-state', async (event) => {
            if (!this._isSenderAllowed(event, 'auto-update-get-state')) {
                return { success: false, error: 'access-denied' };
            }
            return this.getState();
        });

        handle('auto-update-bootstrap-complete', async (event) => {
            if (!this._isSenderAllowed(event, 'auto-update-bootstrap-complete')) {
                return { success: false, error: 'access-denied' };
            }
            if (this._disposed) return { success: false, error: 'service-disposed' };
            if (this._appImageStartupRetirementPending) {
                this._appImageStartupRetirementPending = !this._retireReplacedAppImage();
            }
            return { success: true };
        });

        handle('auto-update-check', async (event) => {
            if (!this._isSenderAllowed(event, 'auto-update-check')) {
                return { success: false, error: 'access-denied' };
            }
            return this.checkForUpdatesFromSettings();
        });

        handle('auto-update-download', async (event) => {
            if (!this._isSenderAllowed(event, 'auto-update-download')) {
                return { success: false, error: 'access-denied' };
            }
            return this.downloadUpdate('manual');
        });

        handle('auto-update-apply', async (event) => {
            if (!this._isSenderAllowed(event, 'auto-update-apply')) {
                return { success: false, error: 'access-denied' };
            }
            return this.applyUpdate('manual');
        });

        this._ipcRegistered = true;
    }

    _getOrCreateUpdater(feedUrl) {
        if (this._updater) {
            return this._updater;
        }

        let updaterFactory = this.updaterFactory;
        if (!updaterFactory) {
            try {
                updaterFactory = createDefaultUpdaterFactory({
                    app: this.app,
                    platform: this.platform,
                    env: this.env,
                    isAllowedFeedOrigin: (origin) => this.isAllowedFeedOrigin(origin),
                    resolveWindowsSignaturePolicy: () => this._resolveWindowsSignaturePolicy()
                });
            } catch (error) {
                this._updaterFactoryLoadError = error;
                return null;
            }
        }

        try {
            this._updater = updaterFactory({
                provider: 'generic',
                url: feedUrl,
                channel: STABLE_UPDATE_CHANNEL,
                useMultipleRangeRequest: true
            });
            this._attachUpdaterListeners(this._updater);
            return this._updater;
        } catch (error) {
            this._updaterFactoryLoadError = error;
            return null;
        }
    }

    _configureUpdater(updater, feedUrl) {
        if (!updater) {
            return { success: false, error: 'updater-instance-missing' };
        }

        if (typeof updater.setFeedURL === 'function') {
            try {
                updater.setFeedURL({
                    provider: 'generic',
                    url: feedUrl,
                    channel: STABLE_UPDATE_CHANNEL,
                    useMultipleRangeRequest: true
                });
            } catch (error) {
                this._log('warn', 'Failed to set updater feed URL: %s', error.message);
                return { success: false, error: `Failed to set updater feed URL: ${error.message}` };
            }
        }

        updater.channel = STABLE_UPDATE_CHANNEL;
        updater.autoDownload = false;
        updater.autoInstallOnAppQuit = false;
        updater.allowDowngrade = false;
        try {
            updater.allowPrerelease = false;
        } catch (error) {
            this._log('warn', 'Failed to set allowPrerelease: %s', error.message);
            return { success: false, error: `Failed to set allowPrerelease: ${error.message}` };
        }
        if (updater.logger !== undefined) {
            updater.logger = this.log;
        }
        const installDirectory = this._resolveWindowsInstallDirectory();
        if (installDirectory) {
            updater.installDirectory = installDirectory;
        }

        return { success: true };
    }

    _resolveWindowsInstallDirectory() {
        if (this.platform !== 'win32') {
            return null;
        }
        const exePath = this.app && typeof this.app.getPath === 'function'
            ? this.app.getPath('exe')
            : process.execPath;
        const normalizedExePath = typeof exePath === 'string' ? exePath.trim() : '';
        return normalizedExePath ? path.dirname(normalizedExePath) : null;
    }

    _attachUpdaterListeners(updater) {
        this._detachUpdaterListeners();

        if (!updater || typeof updater.on !== 'function') {
            return;
        }

        const bind = (event, handler) => {
            updater.on(event, handler);
            this._updaterListeners.push({ event, handler });
        };

        bind('checking-for-update', () => {
            this._setState({
                checkInProgress: true,
                lastEvent: 'checking-for-update'
            });
            this._emitTelemetry('checking-for-update', { trigger: this._activeCheckTrigger });
        });

        bind('update-available', (info) => {
            const trigger = this._activeCheckTrigger;
            const availableVersion = requireUpdateInfoVersion(info, 'update-available');
            const heldVersion = this._verifiedUpdate
                ? this._verifiedUpdate.manifest.version
                : this._pendingDownloadedVersion;
            if (heldVersion !== availableVersion && this._restoringUpdate === null && this._verifiedUpdate === null && this._downloadOperation === null) {
                this._resetVerifiedUpdate();
            }
            this._setState({
                checkInProgress: false,
                updateAvailable: true,
                downloadFailed: false,
                latestVersion: availableVersion,
                ...(heldVersion !== availableVersion ? { updateDownloaded: false, downloadedVersion: null, applyRefusal: null } :
                    this._verifiedUpdate && this._downloadOperation === null ? { updateDownloaded: true, downloadedVersion: heldVersion } : {}),
                lastEvent: 'update-available',
                lastError: null
            });
            this._emitTelemetry('update-available', { version: availableVersion, trigger });
        });

        bind('update-not-available', (info) => {
            this._resetVerifiedUpdate();
            this._setState({
                checkInProgress: false,
                updateAvailable: false,
                downloadInProgress: false,
                downloadFailed: false,
                applyRefusal: null,
                latestVersion: info?.version || this.state.latestVersion,
                lastEvent: 'update-not-available',
                lastError: null
            });
            this._emitTelemetry('update-not-available', { trigger: this._activeCheckTrigger });
        });

        bind('download-progress', (progress) => {
            if (this._downloadOperation === null) return;
            this._setState({
                downloadInProgress: true,
                downloadFailed: false,
                lastEvent: 'download-progress',
                lastError: null
            });
            this._emitTelemetry('download-progress', {
                percent: Number(progress?.percent || 0),
                bytesPerSecond: Number(progress?.bytesPerSecond || 0),
                transferred: Number(progress?.transferred || 0),
                total: Number(progress?.total || 0)
            });
        });

        bind('update-downloaded', (info) => {
            if (this._downloadOperation === null) return;
            const downloadedVersion = requireUpdateInfoVersion(info, 'update-downloaded');
            if (this._updater && this._updater.autoInstallOnAppQuit !== false) {
                this._updater.autoInstallOnAppQuit = false;
            }
            this._pendingDownloadedVersion = downloadedVersion;
            this._pendingDownloadedAdminRights = info.isAdminRightsRequired === true;
            this._setState({
                downloadInProgress: true,
                updateDownloaded: false,
                downloadFailed: false,
                downloadedVersion: null,
                lastEvent: 'update-downloaded-pending-authenticity',
                lastError: null
            });
            this._emitTelemetry('update-downloaded-pending-authenticity', { version: downloadedVersion });
        });

        bind('error', (error) => {
            const message = error?.message || String(error);
            const shouldMarkDownloadFailure = this._shouldMarkUpdaterErrorAsDownloadFailure();
            if (shouldMarkDownloadFailure) {
                this._clearPendingDownload();
            }
            this._setState({
                ...(shouldMarkDownloadFailure ? { checkInProgress: false, downloadInProgress: false, downloadFailed: true } : {}),
                lastEvent: shouldMarkDownloadFailure ? 'download-failed' : 'updater-error',
                lastError: message
            });
            this._emitTelemetry('updater-error', {
                message
            });
        });
    }

    _shouldMarkUpdaterErrorAsDownloadFailure() {
        if (this._activeCheckTrigger !== null) return false;
        if (this.state.downloadInProgress) {
            return true;
        }
        return DOWNLOAD_FAILURE_SOURCE_EVENTS.has(this.state.lastEvent);
    }

    _detachUpdaterListeners() {
        if (!this._updater || !this._updaterListeners.length || typeof this._updater.removeListener !== 'function') {
            this._updaterListeners = [];
            return;
        }

        for (const listener of this._updaterListeners) {
            this._updater.removeListener(listener.event, listener.handler);
        }
        this._updaterListeners = [];
    }

    _scheduleAutomaticChecks(initialDelayMs, intervalMs) {
        if (
            (this._initialAutoCheckTimer || this._autoCheckIntervalTimer) &&
            this._scheduledInitialDelayMs === initialDelayMs &&
            this._scheduledIntervalMs === intervalMs
        ) {
            return;
        }

        this._clearAutoCheckTimers();
        this._scheduledInitialDelayMs = initialDelayMs;
        this._scheduledIntervalMs = intervalMs;

        const runScheduledCheck = (reason) => {
            this._runUpdateOffer(reason);
        };

        this._initialAutoCheckTimer = this.setTimeoutFn(() => {
            this._initialAutoCheckTimer = null;
            runScheduledCheck('scheduled-initial');
            this._autoCheckIntervalTimer = this.setIntervalFn(() => runScheduledCheck('scheduled-interval'), intervalMs);
        }, initialDelayMs);
    }

    _clearAutoCheckTimers() {
        if (this._initialAutoCheckTimer) {
            this.clearTimeoutFn(this._initialAutoCheckTimer);
            this._initialAutoCheckTimer = null;
        }
        if (this._autoCheckIntervalTimer) {
            this.clearIntervalFn(this._autoCheckIntervalTimer);
            this._autoCheckIntervalTimer = null;
        }
        this._scheduledInitialDelayMs = null;
        this._scheduledIntervalMs = null;
    }

    _setState(partialState) {
        if (this._disposed) {
            return;
        }
        const clearRefusal = Object.hasOwn(partialState, 'downloadedVersion')
            && partialState.downloadedVersion !== this.state.downloadedVersion;
        this.state = {
            ...this.state,
            ...partialState,
            ...(clearRefusal ? { applyRefusal: null } : {}),
            currentVersion: this._getCurrentVersion()
        };
    }

    _getCurrentVersion() {
        if (!this.app || typeof this.app.getVersion !== 'function') {
            return null;
        }
        return this.app.getVersion();
    }

    _emitTelemetry(event, payload = {}) {
        if (this._disposed) {
            return;
        }
        this._log('info', 'Telemetry event: %s %o', event, payload);

        this.safeSendToRenderer('auto-update-status', {
            event,
            payload,
            state: this.getState(),
            timestamp: new Date().toISOString()
        });
    }

    _isSenderAllowed(event, channel) {
        return this.validateSender(event?.senderFrame, channel);
    }

    _log(level, message, ...args) {
        const fn = typeof this.log?.[level] === 'function'
            ? this.log[level].bind(this.log)
            : console.log.bind(console);
        fn(`[AutoUpdate] ${message}`, ...args);
    }
}

function createDesktopAutoUpdateService(options = {}) {
    return new DesktopAutoUpdateService(options);
}

module.exports = {
    DEFAULT_AUTO_CHECK_INTERVAL_MS,
    DEFAULT_AUTO_CHECK_INITIAL_DELAY_MS,
    STABLE_UPDATE_CHANNEL,
    normalizeBakedFeedUrl,
    resolvePackagedFeedUrl,
    resolvePackagedAuthenticityTrust,
    createFeedOriginBoundHttpExecutorClass,
    createSpeakeasyNsisUpdaterClass,
    createDefaultUpdaterFactory,
    appImageReplacementPaths,
    createDesktopAutoUpdateService,
    createSavedServerCompatibilityReader,
    DesktopAutoUpdateService
};

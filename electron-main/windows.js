
function createWindowsKernel({
    readProcessQosSnapshot,
    // electron primitives (matches the main.js destructure of require('electron'))
    app,
    BrowserWindow,
    Tray,
    Menu,
    nativeImage,
    screen,
    webContents,
    log,
    // constants kept in main.js
    APP_ICON_PATHS,
    MAIN_WINDOW_PLACEMENT_PREFERENCE_KEY,
    WINDOWS_TRAY_LIFECYCLE_FEATURE_KEY,
    WINDOWS_TRAY_CLOSE_TO_TRAY_KEY,
    WINDOWS_TRAY_MINIMIZE_TO_TRAY_KEY,
    // startup flags (module-level booleans in main.js)
    shouldShowMainWindow,
    shouldMaximizeMainWindow,
    // Preference accessors
    getPreference,
    setPreference,
    isFeaturePreferenceEnabled,
    // main-owned window state accessors
    getMainWindow,
    getIsMainWindowHiddenToTray,
    setIsMainWindowHiddenToTray,
    getLastKnownMediaState,
    setIsAppQuitting,
    // Tray actions
    createWindow,
    checkForAppUpdatesFromTray,
    reloadCrashedMainWindow
}) {
    if (typeof reloadCrashedMainWindow !== 'function') {
        throw new Error('[createWindowsKernel] missing dependency: reloadCrashedMainWindow');
    }
    if (typeof readProcessQosSnapshot !== 'function') {
        throw new Error('[createWindowsKernel] missing dependency: readProcessQosSnapshot');
    }
    if (!app || typeof app.quit !== 'function') {
        throw new Error('[createWindowsKernel] missing dependency: app');
    }
    if (!BrowserWindow || typeof BrowserWindow.getFocusedWindow !== 'function') {
        throw new Error('[createWindowsKernel] missing dependency: BrowserWindow');
    }
    if (typeof Tray !== 'function') {
        throw new Error('[createWindowsKernel] missing dependency: Tray');
    }
    if (!Menu || typeof Menu.buildFromTemplate !== 'function') {
        throw new Error('[createWindowsKernel] missing dependency: Menu');
    }
    if (!nativeImage || typeof nativeImage.createFromPath !== 'function') {
        throw new Error('[createWindowsKernel] missing dependency: nativeImage');
    }
    // screen (and defensively webContents) must not be property-accessed before
    // app 'ready' — Electron throws on pre-ready use of the screen module, and
    // this factory is constructed at module evaluation time. Presence-only checks
    // here; the modules are first used inside handlers that run post-ready.
    if (!screen) {
        throw new Error('[createWindowsKernel] missing dependency: screen');
    }
    if (!webContents) {
        throw new Error('[createWindowsKernel] missing dependency: webContents');
    }
    if (!log || typeof log.warn !== 'function') {
        throw new Error('[createWindowsKernel] missing dependency: log');
    }
    if (!APP_ICON_PATHS || typeof APP_ICON_PATHS !== 'object') {
        throw new Error('[createWindowsKernel] missing dependency: APP_ICON_PATHS');
    }
    if (typeof WINDOWS_TRAY_LIFECYCLE_FEATURE_KEY !== 'string' || !WINDOWS_TRAY_LIFECYCLE_FEATURE_KEY) {
        throw new Error('[createWindowsKernel] missing dependency: WINDOWS_TRAY_LIFECYCLE_FEATURE_KEY');
    }
    if (typeof WINDOWS_TRAY_CLOSE_TO_TRAY_KEY !== 'string' || !WINDOWS_TRAY_CLOSE_TO_TRAY_KEY) {
        throw new Error('[createWindowsKernel] missing dependency: WINDOWS_TRAY_CLOSE_TO_TRAY_KEY');
    }
    if (typeof WINDOWS_TRAY_MINIMIZE_TO_TRAY_KEY !== 'string' || !WINDOWS_TRAY_MINIMIZE_TO_TRAY_KEY) {
        throw new Error('[createWindowsKernel] missing dependency: WINDOWS_TRAY_MINIMIZE_TO_TRAY_KEY');
    }
    if (typeof MAIN_WINDOW_PLACEMENT_PREFERENCE_KEY !== 'string' || !MAIN_WINDOW_PLACEMENT_PREFERENCE_KEY) {
        throw new Error('[createWindowsKernel] missing dependency: MAIN_WINDOW_PLACEMENT_PREFERENCE_KEY');
    }
    if (typeof shouldShowMainWindow !== 'boolean') {
        throw new Error('[createWindowsKernel] missing dependency: shouldShowMainWindow');
    }
    if (typeof shouldMaximizeMainWindow !== 'boolean') {
        throw new Error('[createWindowsKernel] missing dependency: shouldMaximizeMainWindow');
    }
    if (typeof getPreference !== 'function') {
        throw new Error('[createWindowsKernel] missing dependency: getPreference');
    }
    if (typeof setPreference !== 'function') {
        throw new Error('[createWindowsKernel] missing dependency: setPreference');
    }
    if (typeof isFeaturePreferenceEnabled !== 'function') {
        throw new Error('[createWindowsKernel] missing dependency: isFeaturePreferenceEnabled');
    }
    if (typeof getMainWindow !== 'function') {
        throw new Error('[createWindowsKernel] missing dependency: getMainWindow');
    }
    if (typeof getIsMainWindowHiddenToTray !== 'function') {
        throw new Error('[createWindowsKernel] missing dependency: getIsMainWindowHiddenToTray');
    }
    if (typeof setIsMainWindowHiddenToTray !== 'function') {
        throw new Error('[createWindowsKernel] missing dependency: setIsMainWindowHiddenToTray');
    }
    if (typeof getLastKnownMediaState !== 'function') {
        throw new Error('[createWindowsKernel] missing dependency: getLastKnownMediaState');
    }
    if (typeof setIsAppQuitting !== 'function') {
        throw new Error('[createWindowsKernel] missing dependency: setIsAppQuitting');
    }
    if (typeof createWindow !== 'function') {
        throw new Error('[createWindowsKernel] missing dependency: createWindow');
    }
    if (typeof checkForAppUpdatesFromTray !== 'function') {
        throw new Error('[createWindowsKernel] missing dependency: checkForAppUpdatesFromTray');
    }

    // Module-owned state: the tray handle and the diagnostics window handles.
    let appTray = null;
    let maximizeOnFirstShow = false;
    let diagnosticsRetiring = false;
    const gpuDiagnostics = { owner: null };
    const webrtcDiagnostics = { owner: null };
    const mediaDiagnostics = { owner: null };
    const processDiagnostics = { owner: null };

    function diagnosticResult(code = null, error = null) {
        return { success: code === null, code, error };
    }

    function settleDiagnosticFlight(owner, operation, result) {
        if (owner.flight === operation) {
            owner.flight = null;
        }
        operation.resolve(result);
    }

    function retireDiagnosticOwner(slot, owner) {
        owner.retired = true;
        const operation = owner.flight;
        owner.navigation = null;
        if (operation) {
            settleDiagnosticFlight(owner, operation, diagnosticResult('owner-retired'));
        }
        if (owner.candidate.isDestroyed() && slot.owner === owner) {
            slot.owner = null;
        }
    }

    function destroyWindowCandidate(candidate) {
        if (!candidate || candidate.isDestroyed()) {
            return;
        }
        candidate.destroy();
    }

    function disposeDiagnosticOwner(slot, owner) {
        retireDiagnosticOwner(slot, owner);
        if (owner.retirementError && !owner.candidate.isDestroyed()) {
            throw owner.retirementError;
        }
        if (!owner.closeRequested) {
            owner.closeRequested = true;
            try {
                destroyWindowCandidate(owner.candidate);
            } catch (error) {
                owner.retirementError = error;
                throw error;
            }
        }
        if (owner.candidate.isDestroyed() && slot.owner === owner) {
            slot.owner = null;
        }
    }

    function createDiagnosticOwner(slot, browserWindowOptions) {
        const candidate = new BrowserWindow({
            ...browserWindowOptions,
            icon: resolveAppIconPath()
        });
        const owner = {
            candidate,
            flight: null,
            navigation: null,
            retired: false,
            closeRequested: false,
            retirementError: null
        };
        slot.owner = owner;
        candidate.on('closed', () => {
            retireDiagnosticOwner(slot, owner);
            if (slot.owner === owner) {
                slot.owner = null;
            }
        });
        candidate.webContents.on('destroyed', () => retireDiagnosticOwner(slot, owner));
        candidate.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
            if (owner.retired || isInPlace || !isMainFrame) {
                return;
            }
            const previous = owner.navigation;
            if (previous?.awaitingStart) {
                previous.awaitingStart = false;
                return;
            }
            owner.navigation = { foreign: true };
            if (owner.flight) {
                settleDiagnosticFlight(owner, owner.flight, diagnosticResult('navigation-superseded'));
            }
        });
        candidate.webContents.on('did-stop-loading', () => {
            if (owner.navigation?.foreign) {
                owner.navigation = null;
            }
        });
        return owner;
    }

    function openDiagnosticWindow({ slot, browserWindowOptions, prepare, errorLabel }) {
        if (diagnosticsRetiring) {
            return Promise.resolve(diagnosticResult('owner-retired'));
        }
        let owner = slot.owner;
        if (owner?.candidate.isDestroyed()) {
            retireDiagnosticOwner(slot, owner);
            owner = slot.owner;
        }
        if (owner?.retired) {
            return Promise.resolve(diagnosticResult('owner-retired'));
        }
        if (owner?.flight) {
            return owner.flight.promise;
        }
        if (owner?.navigation) {
            return Promise.resolve(diagnosticResult('navigation-in-progress'));
        }
        const refresh = owner !== null;
        const { targetUrl, data } = prepare();
        if (!owner) {
            owner = createDiagnosticOwner(slot, browserWindowOptions);
        }
        const operation = { awaitingStart: true, promise: null, resolve: null };
        operation.promise = new Promise((resolve) => { operation.resolve = resolve; });
        owner.flight = operation;
        owner.navigation = operation;
        const fail = (error) => {
            if (owner.retired || owner.navigation !== operation) {
                return;
            }
            let reportedError = error;
            owner.navigation = null;
            settleDiagnosticFlight(owner, operation, diagnosticResult('load-failed', error.message));
            try {
                disposeDiagnosticOwner(slot, owner);
            } catch (disposalError) {
                reportedError = new AggregateError([error, disposalError], `Failed opening and retiring ${errorLabel}`);
            }
            console.error(`Error opening ${errorLabel}:`, reportedError);
        };
        try {
            const load = owner.candidate.loadURL(targetUrl);
            Promise.resolve(load).then(() => {
                if (owner.retired || owner.navigation !== operation) {
                    return;
                }
                try {
                    if (refresh) {
                        owner.candidate.focus();
                    }
                    owner.navigation = null;
                    const result = diagnosticResult();
                    settleDiagnosticFlight(owner, operation, data === undefined ? result : { ...result, data });
                } catch (error) {
                    fail(error);
                }
            }, fail);
        } catch (error) {
            fail(error);
        }
        return operation.promise;
    }

    function destroyDiagnosticsWindows() {
        if (diagnosticsRetiring) {
            return;
        }
        diagnosticsRetiring = true;
        const failures = [];
        try {
            const entries = [gpuDiagnostics, webrtcDiagnostics, mediaDiagnostics, processDiagnostics]
                .filter((slot) => slot.owner)
                .map((slot) => ({ slot, owner: slot.owner }));
            for (const { slot, owner } of entries) {
                retireDiagnosticOwner(slot, owner);
            }
            for (const { slot, owner } of entries) {
                try {
                    disposeDiagnosticOwner(slot, owner);
                } catch (error) {
                    failures.push(error);
                }
            }
        } finally {
            diagnosticsRetiring = false;
        }
        if (failures.length > 0) {
            throw new AggregateError(failures, 'Failed retiring diagnostics windows');
        }
    }

    function resolveAppIconPath() {
        return APP_ICON_PATHS[process.platform] || APP_ICON_PATHS.linux;
    }

    function createAppIconImage() {
        const iconPath = resolveAppIconPath();
        const image = nativeImage.createFromPath(iconPath);

        if (!image.isEmpty()) {
            return image;
        }

        log.warn('[Icon] Unable to load app icon from path:', iconPath);
        return null;
    }

    function resolveMainWindowDisplayPreferenceRaw() {
        if (process.env.SPEAKEASY_MAIN_WINDOW_DISPLAY) {
            return process.env.SPEAKEASY_MAIN_WINDOW_DISPLAY;
        }
        if (process.env.SPEAKEASY_MAIN_WINDOW_DISPLAY_PREFERENCE) {
            return process.env.SPEAKEASY_MAIN_WINDOW_DISPLAY_PREFERENCE;
        }
        return '';
    }

    function parseMainWindowDisplayPreference() {
        const rawPreference = String(resolveMainWindowDisplayPreferenceRaw()).trim();

        if (!rawPreference) {
            return [];
        }

        return rawPreference
            .split(',')
            .map((entry) => Number.parseInt(entry.trim(), 10))
            .filter((entry) => Number.isInteger(entry) && entry > 0);
    }

    function intersection(bounds, workArea) {
        const width = Math.min(bounds.x + bounds.width, workArea.x + workArea.width) - Math.max(bounds.x, workArea.x);
        const height = Math.min(bounds.y + bounds.height, workArea.y + workArea.height) - Math.max(bounds.y, workArea.y);
        return width >= 100 && height >= 50 ? width * height : 0;
    }

    function centeredPlacement(display, preference, source) {
        const workArea = display.workArea;
        const width = Math.min(1920, Math.max(800, workArea.width));
        const height = Math.min(1080, Math.max(600, workArea.height));
        return {
            x: workArea.x + Math.max(0, Math.floor((workArea.width - width) / 2)),
            y: workArea.y + Math.max(0, Math.floor((workArea.height - height) / 2)),
            width,
            height,
            displayId: display.id,
            displayLabel: display.label || '',
            usedPrimaryDisplay: display.id === screen.getPrimaryDisplay().id,
            preference,
            source,
            maximized: false
        };
    }

    function readSavedPlacement() {
        const raw = getPreference(MAIN_WINDOW_PLACEMENT_PREFERENCE_KEY);
        if (raw === null || raw === undefined) return null;
        try {
            const saved = JSON.parse(raw);
            const keys = ['x', 'y', 'width', 'height', 'maximized'];
            if (!saved || typeof saved !== 'object' || Array.isArray(saved)
                || Object.keys(saved).length !== keys.length || keys.some((key) => !Object.hasOwn(saved, key))
                || !Number.isInteger(saved.x) || !Number.isInteger(saved.y)
                || !Number.isInteger(saved.width) || saved.width < 1
                || !Number.isInteger(saved.height) || saved.height < 1 || typeof saved.maximized !== 'boolean') {
                throw new Error('invalid placement');
            }
            return saved;
        } catch (error) {
            log.warn(`[WindowPlacement] Invalid ${MAIN_WINDOW_PLACEMENT_PREFERENCE_KEY}:`, error.message);
            return null;
        }
    }

    function resolveMainWindowPlacement() {
        const displays = screen.getAllDisplays();
        const primaryDisplay = screen.getPrimaryDisplay();
        const displayPreference = parseMainWindowDisplayPreference();
        maximizeOnFirstShow = false;
        if (displayPreference.length > 0) {
            const preferredDisplay = displayPreference
                .map((number) => {
                    const displayById = displays.find((display) => display.id === number);
                    return displayById ?? displays[number - 1];
                })
                .find((display) => display && display.id !== primaryDisplay.id);
            let targetDisplay = preferredDisplay;
            if (!targetDisplay) targetDisplay = displays.find((display) => display.id !== primaryDisplay.id);
            if (!targetDisplay) targetDisplay = primaryDisplay;
            return centeredPlacement(targetDisplay, displayPreference, 'environment');
        }
        const saved = readSavedPlacement();
        if (saved) {
            const matching = displays.map((display) => ({ display, area: intersection(saved, display.workArea) }))
                .filter(({ area }) => area > 0).sort((a, b) => b.area - a.area)[0];
            if (matching) {
                const { display } = matching;
                const workArea = display.workArea;
                const width = Math.min(saved.width, workArea.width);
                const height = Math.min(saved.height, workArea.height);
                maximizeOnFirstShow = saved.maximized;
                return {
                    ...centeredPlacement(display, displayPreference, 'saved'),
                    x: Math.max(workArea.x, Math.min(saved.x, workArea.x + workArea.width - width)),
                    y: Math.max(workArea.y, Math.min(saved.y, workArea.y + workArea.height - height)),
                    width,
                    height,
                    maximized: saved.maximized
                };
            }
        }
        return centeredPlacement(primaryDisplay, displayPreference, 'primary');
    }

    function rememberMainWindowPlacement() {
        const window = getMainWindow();
        if (!window || window.isDestroyed()) return;
        const { x, y, width, height } = window.getNormalBounds();
        setPreference(MAIN_WINDOW_PLACEMENT_PREFERENCE_KEY, { x, y, width, height, maximized: window.isMaximized() });
    }

    function showMainWindowForCurrentMode() {
        if (!getMainWindow() || getMainWindow().isDestroyed() || !shouldShowMainWindow || getIsMainWindowHiddenToTray()) {
            return;
        }

        if (shouldMaximizeMainWindow || maximizeOnFirstShow) {
            getMainWindow().maximize();
        }
        maximizeOnFirstShow = false;
        getMainWindow().show();
    }

    function isWindowsTrayLifecyclePlatform() {
        return process.platform === 'win32';
    }

    function getWindowsTrayLifecyclePreferences() {
        const featureEnabled = isWindowsTrayLifecyclePlatform()
            ? isFeaturePreferenceEnabled(getPreference(WINDOWS_TRAY_LIFECYCLE_FEATURE_KEY), false)
            : false;

        return {
            featureEnabled,
            closeToTray: featureEnabled && isFeaturePreferenceEnabled(getPreference(WINDOWS_TRAY_CLOSE_TO_TRAY_KEY), false),
            minimizeToTray: featureEnabled && isFeaturePreferenceEnabled(getPreference(WINDOWS_TRAY_MINIMIZE_TO_TRAY_KEY), false)
        };
    }

    function shouldEnableWindowsTraySupport(prefs) {
        return !!(prefs && prefs.featureEnabled && (prefs.closeToTray || prefs.minimizeToTray));
    }

    function createDefaultTrayIcon() {
        const appIcon = createAppIconImage();
        if (appIcon && !appIcon.isEmpty()) {
            return appIcon;
        }
        const imageFromExecPath = nativeImage.createFromPath(process.execPath);
        if (!imageFromExecPath.isEmpty()) {
            return imageFromExecPath;
        }
        log.warn('[Tray] Unable to load tray icon from app icon or process executable, using fallback.');

        // Generate a simple 16x16 "S" icon as fallback (e.g. dev mode where exe has no icon)
        const size = 16;
        const canvas = Buffer.alloc(size * size * 4);  
         for (let i = 0; i < size * size; i++) {
            canvas[i * 4]     = 0x00; // R
            canvas[i * 4 + 1] = 0x7b; // G
            canvas[i * 4 + 2] = 0xff; // B
            canvas[i * 4 + 3] = 0xff; // A
        }
        const fallback = nativeImage.createFromBuffer(canvas, { width: size, height: size });
        if (!fallback.isEmpty()) {
            return fallback;
        }
        log.error('[Tray] Fallback tray icon creation also failed.');
        return null;
    }

    function updateWindowsTrayMenu() {
        if (!appTray) {
            return;
        }

        const prefs = getWindowsTrayLifecyclePreferences();
        const windowVisible = !!(getMainWindow() && !getMainWindow().isDestroyed() && getMainWindow().isVisible());
        const liveMediaLabel = getLastKnownMediaState().isSharing
            ? 'Sharing screen'
            : (getLastKnownMediaState().inVoiceRoom ? 'In call' : null);

        appTray.setToolTip(liveMediaLabel ? `Speakeasy.im — ${liveMediaLabel}` : 'Speakeasy.im');

        const contextMenu = Menu.buildFromTemplate([
            ...(liveMediaLabel ? [
                {
                    label: getLastKnownMediaState().roomName
                        ? `${liveMediaLabel}: ${getLastKnownMediaState().roomName}`
                        : liveMediaLabel,
                    enabled: false
                },
                { type: 'separator' }
            ] : []),
            {
                label: windowVisible ? 'Hide Speakeasy.im' : 'Restore Speakeasy.im',
                click: () => {
                    const hasWindow = !!(getMainWindow() && !getMainWindow().isDestroyed());
                    const isVisible = !!(getMainWindow() && !getMainWindow().isDestroyed() && getMainWindow().isVisible());

                    if (!hasWindow) {
                        createWindow();
                        return;
                    }
                    if (isVisible) {
                        hideMainWindowToTray('tray-menu-hide');
                    } else {
                        restoreMainWindowFromTray('tray-menu-restore');
                    }
                }
            },
            { type: 'separator' },
            {
                label: 'Close Button Minimizes To Tray',
                type: 'checkbox',
                checked: prefs.closeToTray,
                enabled: prefs.featureEnabled,
                click: (menuItem) => {
                    setPreference(WINDOWS_TRAY_CLOSE_TO_TRAY_KEY, !!menuItem.checked);
                    updateWindowsTrayMenu();
                }
            },
            {
                label: 'Minimize Button Minimizes To Tray',
                type: 'checkbox',
                checked: prefs.minimizeToTray,
                enabled: prefs.featureEnabled,
                click: (menuItem) => {
                    setPreference(WINDOWS_TRAY_MINIMIZE_TO_TRAY_KEY, !!menuItem.checked);
                    updateWindowsTrayMenu();
                }
            },
            { type: 'separator' },
            {
                label: 'Check for Updates',
                click: () => {
                    checkForAppUpdatesFromTray();
                }
            },
            { type: 'separator' },
            {
                label: 'Quit Speakeasy.im',
                click: () => {
                    setIsAppQuitting(true);
                    app.quit();
                }
            }
        ]);

        appTray.setContextMenu(contextMenu);
    }

    function getDiagnosticsTargetWindow(preferredWindow = null) {
        if (preferredWindow && !preferredWindow.isDestroyed()) {
            return preferredWindow;
        }

        const focusedWindow = BrowserWindow.getFocusedWindow();
        if (focusedWindow && !focusedWindow.isDestroyed()) {
            return focusedWindow;
        }

        if (getMainWindow() && !getMainWindow().isDestroyed()) {
            return getMainWindow();
        }

        return null;
    }

    async function toggleDiagnosticsOverlay(targetWindow = null) {
        const windowToUse = getDiagnosticsTargetWindow(targetWindow);
        if (!windowToUse) {
            return { success: false, error: 'No active window available' };
        }

        try {
            const result = await windowToUse.webContents.executeJavaScript(
                `(() => {
                    try {
                        const panel = globalThis.ensureDiagnosticsPanel?.() || globalThis.diagnosticsPanel || null;
                        if (!panel) {
                            return { success: false, error: 'Diagnostics panel unavailable' };
                        }
                        if (typeof panel.toggle === 'function') {
                            panel.toggle();
                            return { success: true, action: 'toggle' };
                        }
                        if (typeof panel.show === 'function') {
                            panel.show();
                            return { success: true, action: 'show' };
                        }
                        return { success: false, error: 'Diagnostics panel has no toggle/show method' };
                    } catch (error) {
                        return { success: false, error: error?.message || String(error) };
                    }
                })();`,
                true
            );

            return result && typeof result === 'object'
                ? result
                : { success: true };
        } catch (error) {
            console.error('Error toggling diagnostics overlay:', error);
            return { success: false, error: error.message };
        }
    }

    async function openGpuDiagnosticsWindow() {
        return await openDiagnosticWindow({
            slot: gpuDiagnostics,
            browserWindowOptions: { width: 1024, height: 768 },
            prepare: () => ({ targetUrl: 'chrome://gpu' }),
            errorLabel: 'GPU diagnostics'
        });
    }

    async function openWebRtcInternalsWindow() {
        return await openDiagnosticWindow({
            slot: webrtcDiagnostics,
            browserWindowOptions: { width: 1024, height: 768 },
            prepare: () => ({ targetUrl: 'chrome://webrtc-internals' }),
            errorLabel: 'WebRTC internals'
        });
    }

    async function openMediaInternalsWindow() {
        return await openDiagnosticWindow({
            slot: mediaDiagnostics,
            browserWindowOptions: { width: 1280, height: 900 },
            prepare: () => ({ targetUrl: 'chrome://media-internals' }),
            errorLabel: 'media internals'
        });
    }

    function escapeHtml(value) {
        return String(value ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function collectProcessMetricsSnapshot() {
        const metrics = typeof app.getAppMetrics === 'function'
            ? app.getAppMetrics()
            : [];

        const contents = typeof webContents?.getAllWebContents === 'function'
            ? webContents.getAllWebContents()
            : [];

        const webContentsEntries = contents.map((content) => {
            let url = '';
            let title = '';
            let type = '';
            let pid = 0;

            try {
                url = typeof content.getURL === 'function' ? content.getURL() : '';
            } catch (_) {}

            try {
                title = typeof content.getTitle === 'function' ? content.getTitle() : '';
            } catch (_) {}

            try {
                type = typeof content.getType === 'function' ? content.getType() : '';
            } catch (_) {}

            try {
                pid = typeof content.getOSProcessId === 'function' ? content.getOSProcessId() : 0;
            } catch (_) {}

            return {
                id: content.id,
                pid,
                type,
                url,
                title
            };
        });

        return {
            generatedAt: new Date().toISOString(),
            metrics,
            powerThrottling: readProcessQosSnapshot(),
            webContents: webContentsEntries
        };
    }

    function formatProcessMetricsHtml(snapshot) {
        const contentsByPid = new Map();

        for (const entry of snapshot.webContents || []) {
            if (!contentsByPid.has(entry.pid)) {
                contentsByPid.set(entry.pid, []);
            }
            contentsByPid.get(entry.pid).push(entry);
        }

        const rows = (snapshot.metrics || []).map((metric) => {
            const pid = metric.pid || 0;
            const contents = contentsByPid.get(pid) || [];
            const contentSummary = contents.length > 0
                ? contents.map((entry) =>
                    `${escapeHtml(entry.type || 'unknown')}#${escapeHtml(entry.id)} ${escapeHtml(entry.url || '(no url)')}`
                ).join('<br>')
                : '<span class="muted">No attached webContents</span>';
            const cpuPercent = Number.isFinite(metric.cpu?.percentCPUUsage)
                ? metric.cpu.percentCPUUsage.toFixed(1)
                : 'n/a';
            const kibibytesToMebibytes = (value) => value / 1024;
            const workingSetMb = Number.isFinite(metric.memory?.workingSetSize)
                ? kibibytesToMebibytes(metric.memory.workingSetSize).toFixed(1)
                : 'n/a';
            const privateMb = Number.isFinite(metric.memory?.privateBytes)
                ? kibibytesToMebibytes(metric.memory.privateBytes).toFixed(1)
                : 'n/a';

            return `
                <tr>
                    <td>${escapeHtml(pid)}</td>
                    <td>${escapeHtml(metric.type || '')}</td>
                    <td>${escapeHtml(metric.serviceName || '')}</td>
                    <td>${escapeHtml(cpuPercent)}</td>
                    <td>${escapeHtml(workingSetMb)}</td>
                    <td>${escapeHtml(privateMb)}</td>
                    <td>${contentSummary}</td>
                </tr>
            `;
        }).join('');

        const rawJson = escapeHtml(JSON.stringify(snapshot, null, 2));

        return `<!DOCTYPE html>
    <html lang="en">
    <head>
        <meta charset="utf-8">
        <title>Electron Process Metrics</title>
        <style>
            body {
                margin: 0;
                padding: 20px;
                font-family: "Segoe UI", sans-serif;
                background: #0f1720;
                color: #e5edf7;
            }
            h1, h2, p {
                margin: 0 0 12px;
            }
            .muted {
                color: #8da2b8;
            }
            .note {
                margin-bottom: 16px;
                color: #b6c5d6;
            }
            table {
                width: 100%;
                border-collapse: collapse;
                margin-bottom: 20px;
                font-size: 13px;
            }
            th, td {
                border: 1px solid #223244;
                padding: 8px 10px;
                vertical-align: top;
                text-align: left;
            }
            th {
                background: #142334;
            }
            td {
                background: #101a26;
            }
            pre {
                white-space: pre-wrap;
                word-break: break-word;
                background: #0b1118;
                border: 1px solid #223244;
                padding: 12px;
                border-radius: 6px;
                font-size: 12px;
            }
            code {
                font-family: "Cascadia Code", "Consolas", monospace;
            }
        </style>
    </head>
    <body>
        <h1>Electron Process Metrics</h1>
        <p class="note">Generated at <code>${escapeHtml(snapshot.generatedAt)}</code>. Match the PID below to Windows Task Manager Details view or PerfMon GPU Engine counters.</p>
        <p class="note">Relevant Windows columns: <code>GPU</code>, <code>GPU engine</code>, <code>Dedicated GPU memory</code>, <code>Shared GPU memory</code>.</p>
        <table>
            <thead>
                <tr>
                    <th>PID</th>
                    <th>Type</th>
                    <th>Service</th>
                    <th>CPU %</th>
                    <th>Working Set MB</th>
                    <th>Private MB</th>
                    <th>Attached webContents</th>
                </tr>
            </thead>
            <tbody>${rows}</tbody>
        </table>
        <h2>Raw Snapshot</h2>
        <pre>${rawJson}</pre>
    </body>
    </html>`;
    }

    async function openProcessMetricsWindow() {
        return await openDiagnosticWindow({
            slot: processDiagnostics,
            browserWindowOptions: { width: 1400, height: 900 },
            prepare: () => {
                const snapshot = collectProcessMetricsSnapshot();
                const html = formatProcessMetricsHtml(snapshot);
                return {
                    targetUrl: `data:text/html;charset=UTF-8,${encodeURIComponent(html)}`,
                    data: snapshot
                };
            },
            errorLabel: 'process metrics window'
        });
    }

    function installApplicationMenu() {
        const diagnosticsMenuItems = [
            {
                label: 'Stream Diagnostics Overlay',
                accelerator: 'CommandOrControl+Shift+D',
                click: () => {
                    void toggleDiagnosticsOverlay();
                }
            },
            {
                label: 'WebRTC Internals',
                click: () => {
                    void openWebRtcInternalsWindow();
                }
            },
            {
                label: 'Media Internals',
                click: () => {
                    void openMediaInternalsWindow();
                }
            },
            {
                label: 'GPU Diagnostics',
                click: () => {
                    void openGpuDiagnosticsWindow();
                }
            },
            {
                label: 'Process Metrics',
                click: () => {
                    void openProcessMetricsWindow();
                }
            }
        ];

        const template = [];

        if (process.platform === 'darwin') {
            template.push({ role: 'appMenu' });
        }

        template.push({ role: 'fileMenu' });
        template.push({ role: 'editMenu' });
        template.push({
            label: 'View',
            submenu: [
                { role: 'reload' },
                { role: 'forceReload' },
                { role: 'toggleDevTools' },
                { type: 'separator' },
                ...diagnosticsMenuItems,
                { type: 'separator' },
                { role: 'resetZoom' },
                { role: 'zoomIn' },
                { role: 'zoomOut' },
                { type: 'separator' },
                { role: 'togglefullscreen' }
            ]
        });
        template.push({ role: 'windowMenu' });
        template.push({ role: 'helpMenu' });

        Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    }

    function ensureWindowsTray() {
        if (!isWindowsTrayLifecyclePlatform()) {
            return false;
        }

        const prefs = getWindowsTrayLifecyclePreferences();
        if (!shouldEnableWindowsTraySupport(prefs)) {
            return false;
        }

        if (!appTray) {
            try {
                const trayIcon = createDefaultTrayIcon();
                if (!trayIcon || trayIcon.isEmpty()) {
                    log.error('[Tray] Tray lifecycle is enabled but no valid tray icon is available.');
                    return false;
                }

                appTray = new Tray(trayIcon);
                appTray.setToolTip('Speakeasy.im');
                appTray.on('click', () => restoreMainWindowFromTray('tray-click'));
                appTray.on('double-click', () => restoreMainWindowFromTray('tray-double-click'));
            } catch (error) {
                appTray = null;
                log.error('[Tray] Failed to initialize tray icon:', error?.message || error);
                return false;
            }
        }

        updateWindowsTrayMenu();
        return true;
    }

    function destroyWindowsTray() {
        if (!appTray) {
            return;
        }
        appTray.destroy();
        appTray = null;
    }

    function hideMainWindowToTray(reason = 'unspecified') {
        if (!getMainWindow() || getMainWindow().isDestroyed()) {
            return false;
        }

        if (!ensureWindowsTray()) {
            return false;
        }

        try {
            setIsMainWindowHiddenToTray(true);
            if (getMainWindow().isVisible()) {
                getMainWindow().hide();
            }
            getMainWindow().setSkipTaskbar(true);
            updateWindowsTrayMenu();
            log.info(`[Tray] Main window hidden to tray (${reason})`);
            return true;
        } catch (error) {
            log.warn(`[Tray] Failed to hide window to tray (${reason}):`, error?.message || error);
            return false;
        }
    }

    function restoreMainWindowFromTray(reason = 'unspecified') {
        if (!getMainWindow() || getMainWindow().isDestroyed()) {
            setIsMainWindowHiddenToTray(false);
            createWindow();
            return true;
        }

        try {
            setIsMainWindowHiddenToTray(false);
            if (getMainWindow().isMinimized()) {
                getMainWindow().restore();
            }
            getMainWindow().setSkipTaskbar(false);
            getMainWindow().show();
            if (!screen.getAllDisplays().some((display) => intersection(getMainWindow().getBounds(), display.workArea) > 0)) {
                const { x, y, width, height } = centeredPlacement(screen.getPrimaryDisplay(), [], 'primary');
                getMainWindow().setBounds({ x, y, width, height });
            }
            getMainWindow().focus();
            reloadCrashedMainWindow(getMainWindow(), reason);
            updateWindowsTrayMenu();
            log.info(`[Tray] Main window restored from tray (${reason})`);
            return true;
        } catch (error) {
            log.warn(`[Tray] Failed to restore window from tray (${reason}):`, error?.message || error);
            return false;
        }
    }

    function syncWindowsTrayLifecycleState(reason = 'unspecified') {
        const prefs = getWindowsTrayLifecyclePreferences();
        if (!prefs.featureEnabled) {
            destroyWindowsTray();
            setIsMainWindowHiddenToTray(false);
            if (getMainWindow() && !getMainWindow().isDestroyed()) {
                getMainWindow().setSkipTaskbar(false);
                if (!getMainWindow().isVisible()) {
                    getMainWindow().show();
                    getMainWindow().focus();
                }
            }
            log.info(`[Tray] Windows tray lifecycle disabled (${reason})`);
            return;
        }

        if (!shouldEnableWindowsTraySupport(prefs)) {
            destroyWindowsTray();
            setIsMainWindowHiddenToTray(false);
            if (getMainWindow() && !getMainWindow().isDestroyed()) {
                getMainWindow().setSkipTaskbar(false);
                if (!getMainWindow().isVisible()) {
                    getMainWindow().show();
                    getMainWindow().focus();
                }
            }
            log.info(`[Tray] Windows tray lifecycle configured with tray modes disabled (${reason})`);
            return;
        }

        ensureWindowsTray();
        log.info(`[Tray] Windows tray lifecycle enabled (${reason})`);
    }

    function safeSendToRenderer(channel, payload) {
        if (!getMainWindow() || getMainWindow().isDestroyed()) {
            return false;
        }

        const { webContents } = getMainWindow();
        if (!webContents || webContents.isDestroyed()) {
            return false;
        }

        try {
            webContents.send(channel, payload);
            return true;
        } catch (error) {
            log.error(`[Main] Failed to forward ${channel} to renderer:`, error);
            return false;
        }
    }

    return Object.freeze({
        getMainWindow,
        safeSendToRenderer,
        restoreMainWindowFromTray,
        updateWindowsTrayMenu,
        syncWindowsTrayLifecycleState,
        hideMainWindowToTray,
        ensureWindowsTray,
        destroyWindowsTray,
        destroyDiagnosticsWindows,
        getWindowsTrayLifecyclePreferences,
        installApplicationMenu,
        showMainWindowForCurrentMode,
        resolveMainWindowPlacement,
        rememberMainWindowPlacement,
        resolveAppIconPath,
        openGpuDiagnosticsWindow,
        openWebRtcInternalsWindow,
        openMediaInternalsWindow,
        openProcessMetricsWindow
    });
}

module.exports = { createWindowsKernel };

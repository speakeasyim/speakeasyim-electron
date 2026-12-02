
function requireNativeEnumerationObject(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${label} must be an object`);
    }
    for (const field of ['handle', 'electronDisplayId']) {
        if (!Object.prototype.hasOwnProperty.call(value, field)) {
            throw new Error(`${label}.${field} is required`);
        }
    }
    return value;
}

function requirePositiveSafeInteger(value, label) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
        throw new Error(`${label} must be a positive safe integer number`);
    }
    return value;
}

function requireCanonicalUint32String(value, label) {
    if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value) || BigInt(value) > 4294967295n) {
        throw new Error(`${label} must be a canonical uint32 decimal string`);
    }
    return value;
}

function normalizeDesktopSourceDisplayId(source) {
    if (source.display_id === '') {
        return null;
    }
    return requireCanonicalUint32String(source.display_id, `Desktop source ${source.id} display_id`);
}

function normalizeWin32AddonWindow(windowInfo) {
    const value = requireNativeEnumerationObject(windowInfo, 'Native window');
    if (!Object.prototype.hasOwnProperty.call(value, 'monitorHandle')) {
        throw new Error('Native window.monitorHandle is required');
    }
    const handle = requirePositiveSafeInteger(value.handle, 'Native window.handle');
    const monitorHandle = value.monitorHandle === null
        ? null
        : requirePositiveSafeInteger(value.monitorHandle, `Native window ${handle}.monitorHandle`);
    const electronDisplayId = value.electronDisplayId === null
        ? null
        : requireCanonicalUint32String(value.electronDisplayId, `Native window ${handle}.electronDisplayId`);
    if ((monitorHandle === null) !== (electronDisplayId === null)) {
        throw new Error(`Native window ${handle} returned contradictory display identity`);
    }
    return { ...value, handle, monitorHandle, electronDisplayId };
}

function normalizeWin32AddonMonitor(monitorInfo) {
    const value = requireNativeEnumerationObject(monitorInfo, 'Native monitor');
    if (value.handle === 0 && value.electronDisplayId === null) {
        if (value.name !== 'All Displays') {
            throw new Error('Native synthetic monitor must be named All Displays');
        }
        return null;
    }
    const handle = requirePositiveSafeInteger(value.handle, 'Native monitor.handle');
    const electronDisplayId = requireCanonicalUint32String(
        value.electronDisplayId,
        `Native monitor ${handle}.electronDisplayId`
    );
    return { ...value, handle, electronDisplayId };
}

function createCaptureIpcHandlers({
    ipcMain, validateSender, createIpcSenderRejectedResult,
    ensureCaptureUtilityProcess, sendCaptureUtilityRequest, boundaryValidators,
    collectAppScreenShareSourceIdentity,
    normalizeCaptureWindowTitle, isAppScreenShareWindowSource, isUnsupportedScreenShareWindowSource,
    nativeImageToDataUrl, roundPositiveFiniteDimension, parseDesktopSourceWindowHandle,
    app, openGpuDiagnosticsWindow, openWebRtcInternalsWindow, openMediaInternalsWindow, openProcessMetricsWindow,
    updateWindowsTrayMenu, log,
    getCaptureUtilityProc, getIsUtilityProcOnline,
    getCurrentMediaStateOwner, commitLastKnownMediaState,
    validateExactObjectPayload, captureSourceGrants
}) {
    if (!ipcMain || typeof ipcMain.handle !== 'function' || typeof ipcMain.on !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: ipcMain');
    }
    if (typeof validateSender !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: validateSender');
    }
    if (typeof createIpcSenderRejectedResult !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: createIpcSenderRejectedResult');
    }
    if (typeof ensureCaptureUtilityProcess !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: ensureCaptureUtilityProcess');
    }
    if (typeof sendCaptureUtilityRequest !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: sendCaptureUtilityRequest');
    }
    if (typeof collectAppScreenShareSourceIdentity !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: collectAppScreenShareSourceIdentity');
    }
    if (typeof normalizeCaptureWindowTitle !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: normalizeCaptureWindowTitle');
    }
    if (typeof isAppScreenShareWindowSource !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: isAppScreenShareWindowSource');
    }
    if (typeof isUnsupportedScreenShareWindowSource !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: isUnsupportedScreenShareWindowSource');
    }
    if (typeof nativeImageToDataUrl !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: nativeImageToDataUrl');
    }
    if (typeof roundPositiveFiniteDimension !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: roundPositiveFiniteDimension');
    }
    if (typeof parseDesktopSourceWindowHandle !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: parseDesktopSourceWindowHandle');
    }
    if (typeof openGpuDiagnosticsWindow !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: openGpuDiagnosticsWindow');
    }
    if (typeof openWebRtcInternalsWindow !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: openWebRtcInternalsWindow');
    }
    if (typeof openMediaInternalsWindow !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: openMediaInternalsWindow');
    }
    if (typeof openProcessMetricsWindow !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: openProcessMetricsWindow');
    }
    if (typeof updateWindowsTrayMenu !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: updateWindowsTrayMenu');
    }
    if (typeof getCaptureUtilityProc !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: getCaptureUtilityProc');
    }
    if (typeof getIsUtilityProcOnline !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: getIsUtilityProcOnline');
    }
    if (typeof getCurrentMediaStateOwner !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: getCurrentMediaStateOwner');
    }
    if (typeof commitLastKnownMediaState !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: commitLastKnownMediaState');
    }
    if (typeof validateExactObjectPayload !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: validateExactObjectPayload');
    }
    if (!boundaryValidators || typeof boundaryValidators.validateDesktopSourceRequestOptions !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: boundaryValidators');
    }
    if (!captureSourceGrants || typeof captureSourceGrants.grantSources !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: captureSourceGrants');
    }
    if (!app || typeof app.getGPUInfo !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: app');
    }
    if (!log || typeof log.debug !== 'function' || typeof log.warn !== 'function') {
        throw new Error('[createCaptureIpcHandlers] missing dependency: log');
    }

    async function captureWindowPreviews(sources, addonWindowsByHandle, thumbnailSize, proc) {
        const identity = collectAppScreenShareSourceIdentity();
        const pending = sources.values();
        async function captureNextWindows() {
            for (const source of pending) {
                const windowInfo = addonWindowsByHandle.get(parseDesktopSourceWindowHandle(source.id));
                if (!windowInfo || windowInfo.isMinimized
                    || !Number.isSafeInteger(windowInfo.pid) || windowInfo.pid <= 0
                    || isAppScreenShareWindowSource(windowInfo, source.name, identity)
                    || isUnsupportedScreenShareWindowSource(windowInfo, source.name)) {
                    continue;
                }

                const result = await sendCaptureUtilityRequest(proc, 'getWindowThumbnail', {
                    handle: windowInfo.handle, pid: windowInfo.pid, thumbnailSize
                }, 3000);
                if (!result.success) {
                    log.warn('[Capture] Window preview unavailable:', result.error);
                } else if ((result.payload instanceof Uint8Array || Buffer.isBuffer(result.payload)) && result.payload.byteLength > 0) {
                    source.thumbnail = `data:image/png;base64,${Buffer.from(result.payload).toString('base64')}`;
                }
            }
        }
        const workerCount = Math.min(2, sources.length);
        await Promise.all(Array.from({ length: workerCount }, captureNextWindows));
    }

    async function readDesktopSources({ types, thumbnailSize }, proc) {
        const { desktopCapturer } = require('electron');
        const win32Windows = process.platform === 'win32' && types.includes('window');
        const enumerate = async (sourceTypes, size) => {
            const sources = await desktopCapturer.getSources({
                types: sourceTypes,
                thumbnailSize: size,
                fetchWindowIcons: win32Windows && sourceTypes.includes('window')
            }).catch((reason) => {
                throw Object.assign(new Error(`Desktop source enumeration failed: ${reason}`), { code: 'DESKTOP_SOURCES_UNAVAILABLE' });
            });
            return sources.map(source => ({
                ...source, thumbnail: nativeImageToDataUrl(source.thumbnail), appIcon: nativeImageToDataUrl(source.appIcon)
            }));
        };

        const addonWindowsByHandle = new Map();
        if (!win32Windows) {
            return { sources: await enumerate(types, thumbnailSize), addonWindowsByHandle };
        }

        // Electron's shared thumbnail deadline can expire while one protected window waits for a frame.
        const [windows, screens, listed] = await Promise.all([
            enumerate(['window'], { width: 0, height: 0 }),
            types.includes('screen') ? enumerate(['screen'], thumbnailSize) : [],
            sendCaptureUtilityRequest(proc, 'listWindows')
        ]);
        if (!listed.success) throw new Error(listed.error);
        if (!Array.isArray(listed.payload)) throw new Error('Native window enumeration payload must be an array');
        for (const entry of listed.payload) {
            const windowInfo = normalizeWin32AddonWindow(entry);
            if (addonWindowsByHandle.has(windowInfo.handle)) {
                throw new Error(`Native window enumeration returned duplicate handle ${windowInfo.handle}`);
            }
            addonWindowsByHandle.set(windowInfo.handle, windowInfo);
        }
        if (thumbnailSize.width > 0) {
            await captureWindowPreviews(windows, addonWindowsByHandle, thumbnailSize, proc);
        }
        return { sources: [...windows, ...screens], addonWindowsByHandle };
    }

    ipcMain.handle('list-windows', async (event) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'list-windows')) {
            return createIpcSenderRejectedResult('list-windows');
        }

        try {
            const proc = await ensureCaptureUtilityProcess();
            const res = await sendCaptureUtilityRequest(proc, 'listWindows');
            if (res.success) {
                return { success: true, windows: res.payload };
            }
            return { success: false, error: res.error };
        } catch (err) {
            console.error('Error listing windows:', err);
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('list-monitors', async (event) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'list-monitors')) {
            return createIpcSenderRejectedResult('list-monitors');
        }

        try {
            const proc = await ensureCaptureUtilityProcess();
            const res = await sendCaptureUtilityRequest(proc, 'listMonitors');
            if (res.success) {
                return { success: true, monitors: res.payload };
            }
            return { success: false, error: res.error };
        } catch (err) {
            console.error('Error listing monitors:', err);
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('get-desktop-sources-with-thumbnails', async (event, options = {}) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'get-desktop-sources-with-thumbnails')) {
            return createIpcSenderRejectedResult('get-desktop-sources-with-thumbnails');
        }

        let requestedTypes = [];
        let nativeCaptureBackend = '';
        const resolveNativeCaptureBackend = () => {
            if (process.platform === 'win32') {
                return 'win32';
            }
            if (process.platform === 'linux') {
                const sessionType = typeof process.env.XDG_SESSION_TYPE === 'string'
                    ? process.env.XDG_SESSION_TYPE.trim().toLowerCase()
                    : '';
                if (sessionType === 'x11') {
                    return 'x11';
                }
                return 'portal';
            }
            return process.platform;
        };
        const createPortalSource = (sourceType) => ({
            id: `${sourceType === 'screen' ? 'screen' : 'window'}:portal`,
            name: sourceType === 'screen'
                ? 'Wayland monitor via system portal'
                : 'Wayland window via system portal',
            type: sourceType,
            electronDisplayId: null,
            electronScreenIndex: null,
            electronDisplay: null,
            addonMonitor: null,
            addonWindow: null,
            thumbnail: null,
            appIcon: null,
            nativeHandle: null,
            nativeCaptureBackend: 'portal',
            isMinimized: false,
            width: null,
            height: null
        });
        const createPortalFallbackSources = () => {
            if (nativeCaptureBackend !== 'portal') {
                return [];
            }

            const fallbackSources = [];
            if (requestedTypes.includes('window')) {
                fallbackSources.push(createPortalSource('window'));
            }
            if (requestedTypes.includes('screen')) {
                fallbackSources.push(createPortalSource('screen'));
            }
            return fallbackSources;
        };

        try {
            const validatedOptions = boundaryValidators.validateDesktopSourceRequestOptions(options);
            requestedTypes = validatedOptions.types;
            const wantsWindows = requestedTypes.includes('window');
            const wantsScreens = requestedTypes.includes('screen');
            nativeCaptureBackend = resolveNativeCaptureBackend();
            if (nativeCaptureBackend === 'portal') {
                return {
                    success: true,
                    sources: createPortalFallbackSources(),
                    electronDisplays: [],
                    addonMonitors: []
                };
            }

            const { screen } = require('electron');
            const isWin32WindowSourceRequest = nativeCaptureBackend === 'win32' && wantsWindows;
            const normalizeElectronDisplayId = (value, fieldName) => {
                if (typeof value === 'number') {
                    if (!Number.isSafeInteger(value) || value < 0 || value > 4294967295) {
                        throw new Error(`${fieldName} must be a uint32 display ID`);
                    }
                    return String(value);
                }
                if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) {
                    if (BigInt(value) > 4294967295n) {
                        throw new Error(`${fieldName} must be a uint32 display ID`);
                    }
                    return value;
                }
                throw new Error(`${fieldName} must be a nonempty decimal display ID`);
            };

            const proc = nativeCaptureBackend === 'win32' ? await ensureCaptureUtilityProcess() : null;
            const { sources, addonWindowsByHandle } = await readDesktopSources(validatedOptions, proc);
            const electronDisplays = (wantsScreens || isWin32WindowSourceRequest)
                ? screen.getAllDisplays().map((display) => ({
                    id: display.id,
                    label: display.label,
                    bounds: display.bounds,
                    nativeOrigin: display.nativeOrigin,
                    scaleFactor: display.scaleFactor,
                    rotation: display.rotation,
                    internal: display.internal,
                    workArea: display.workArea,
                    size: display.size,
                    displayFrequency: display.displayFrequency,
                    colorDepth: display.colorDepth,
                    colorSpace: display.colorSpace,
                    monochrome: display.monochrome
                }))
                : [];
            const electronDisplaysById = new Map();
            for (const display of electronDisplays) {
                const displayId = nativeCaptureBackend === 'win32'
                    ? normalizeElectronDisplayId(display.id, 'Electron display.id')
                    : String(display.id);
                if (electronDisplaysById.has(displayId)) {
                    throw new Error(`Electron returned duplicate display ID ${displayId}`);
                }
                electronDisplaysById.set(displayId, display);
            }
            let addonMonitors = [];
            if (proc) {
                const result = await sendCaptureUtilityRequest(proc, 'listMonitors', {}, 2000);
                if (!result.success) throw new Error(result.error);
                if (!Array.isArray(result.payload)) throw new Error('Native monitor enumeration payload must be an array');
                addonMonitors = result.payload;
            }
            const addonMonitorsByHandle = new Map();
            const addonMonitorsByElectronDisplayId = new Map();
            for (const monitorInfo of addonMonitors) {
                const normalizedMonitorInfo = normalizeWin32AddonMonitor(monitorInfo);
                if (normalizedMonitorInfo === null) {
                    continue;
                }
                const { handle, electronDisplayId } = normalizedMonitorInfo;
                if (addonMonitorsByHandle.has(handle)) {
                    throw new Error(`Native monitor enumeration returned duplicate handle ${handle}`);
                }
                if (addonMonitorsByElectronDisplayId.has(electronDisplayId)) {
                    throw new Error(`Native monitor enumeration returned duplicate Electron display ID ${electronDisplayId}`);
                }
                addonMonitorsByHandle.set(handle, normalizedMonitorInfo);
                addonMonitorsByElectronDisplayId.set(electronDisplayId, normalizedMonitorInfo);
            }
            const appScreenShareSourceIdentity = wantsWindows
                ? collectAppScreenShareSourceIdentity()
                : null;

            const electronWindowSourcesByHandle = new Map();
            if (isWin32WindowSourceRequest) {
                for (const source of sources) {
                    if (typeof source?.id !== 'string' || !source.id.startsWith('window:')) {
                        continue;
                    }

                    const handle = parseDesktopSourceWindowHandle(source.id);
                    if (!handle || electronWindowSourcesByHandle.has(handle)) {
                        continue;
                    }

                    electronWindowSourcesByHandle.set(handle, source);
                }
            }

            const createWin32WindowSource = (windowInfo) => {
                const handle = windowInfo.handle;
                let addonMonitor = null;
                let electronDisplay = null;
                if (windowInfo.monitorHandle !== null) {
                    addonMonitor = addonMonitorsByHandle.get(windowInfo.monitorHandle) || null;
                    if (!addonMonitor) {
                        throw new Error(`Native window ${handle} references unknown monitor ${windowInfo.monitorHandle}`);
                    }
                    if (addonMonitor.electronDisplayId !== windowInfo.electronDisplayId) {
                        throw new Error(`Native window ${handle} display ID disagrees with monitor ${windowInfo.monitorHandle}`);
                    }
                    electronDisplay = electronDisplaysById.get(windowInfo.electronDisplayId) || null;
                    if (!electronDisplay) {
                        throw new Error(`Native window ${handle} references unknown Electron display ${windowInfo.electronDisplayId}`);
                    }
                }
                const addonName = normalizeCaptureWindowTitle(windowInfo.title) || `Window ${handle}`;
                const electronSource = electronWindowSourcesByHandle.get(handle) || null;
                const electronName = normalizeCaptureWindowTitle(electronSource?.name);
                const name = electronName || addonName;
                const sourceName = electronSource ? electronSource.name : name;

                if (isAppScreenShareWindowSource(windowInfo, sourceName, appScreenShareSourceIdentity)) {
                    return null;
                }
                if (isUnsupportedScreenShareWindowSource(windowInfo, sourceName)) {
                    return null;
                }

                const isMinimized = windowInfo.isMinimized === true;
                const appIcon = electronSource?.appIcon ?? null;
                const thumbnail = electronSource?.thumbnail ?? appIcon;

                return {
                    id: `window:${handle}:native-addon`,
                    name,
                    type: 'window',
                    electronDisplayId: windowInfo.electronDisplayId,
                    electronScreenIndex: null,
                    electronDisplay,
                    addonMonitor,
                    addonWindow: windowInfo,
                    thumbnail,
                    appIcon,
                    nativeHandle: { type: 'window', value: handle, name },
                    nativeCaptureBackend: 'win32',
                    isMinimized,
                    width: roundPositiveFiniteDimension(windowInfo.width),
                    height: roundPositiveFiniteDimension(windowInfo.height)
                };
            };

            const win32WindowSources = isWin32WindowSourceRequest
                ? Array.from(addonWindowsByHandle.values(), createWin32WindowSource)
                    .filter((source) => source !== null)
                : [];

            // Map Electron sources with native capture handles. On Windows, native capture owns the
            // selectable window set, so Electron-only window handles are not offered.
            const electronMappedSources = sources.map((src, index) => {
                let nativeHandle = null;
                let matchedAddonWindow = null;
                let matchedAddonMonitor = null;
                let sourceWidth = null;
                let sourceHeight = null;
                const screenIdx = src.id.startsWith('screen:')
                    ? parseInt(src.id.substring(7), 10)
                    : null;
                const isScreenSource = src.id.startsWith('screen:');
                const electronDisplayId = isScreenSource && nativeCaptureBackend === 'win32'
                    ? normalizeDesktopSourceDisplayId(src)
                    : (isScreenSource && src.display_id ? String(src.display_id) : null);
                const electronDisplay = electronDisplayId
                    ? electronDisplaysById.get(electronDisplayId) || null
                    : null;

                if (src.id.startsWith('window:')) {
                    if (isWin32WindowSourceRequest) {
                        return null;
                    }

                    if (nativeCaptureBackend === 'portal') {
                        nativeHandle = null;
                    } else if (nativeCaptureBackend === 'x11') {
                        const xid = parseDesktopSourceWindowHandle(src.id);
                        if (!Number.isSafeInteger(xid) || xid <= 0) {
                            return null;
                        }

                        matchedAddonWindow = {
                            handle: xid,
                            title: src.name,
                            isMinimized: false
                        };
                        if (isAppScreenShareWindowSource(matchedAddonWindow, src.name, appScreenShareSourceIdentity)) {
                            return null;
                        }
                        if (isUnsupportedScreenShareWindowSource(matchedAddonWindow, src.name)) {
                            return null;
                        }

                        nativeHandle = { type: 'window', value: xid, name: src.name };
                    } else {
                        const hwnd = parseDesktopSourceWindowHandle(src.id);
                        if (!Number.isFinite(hwnd)) {
                            return null;
                        }

                        matchedAddonWindow = addonWindowsByHandle.get(hwnd) || null;
                        if (!matchedAddonWindow) {
                            return null;
                        }
                        if (isAppScreenShareWindowSource(matchedAddonWindow, src.name, appScreenShareSourceIdentity)) {
                            return null;
                        }
                        if (isUnsupportedScreenShareWindowSource(matchedAddonWindow, src.name)) {
                            return null;
                        }

                        nativeHandle = { type: 'window', value: matchedAddonWindow.handle, name: src.name };
                        sourceWidth = Number.isFinite(Number(matchedAddonWindow.width))
                            ? Math.round(Number(matchedAddonWindow.width))
                            : null;
                        sourceHeight = Number.isFinite(Number(matchedAddonWindow.height))
                            ? Math.round(Number(matchedAddonWindow.height))
                            : null;
                    }
                } else if (src.id.startsWith('screen:')) {
                    if (nativeCaptureBackend === 'x11') {
                        let displayForSource = electronDisplay;
                        if (!displayForSource && electronDisplays.length === 1) {
                            displayForSource = electronDisplays[0];
                        }
                        const displayBounds = displayForSource?.bounds;
                        const geometry = displayBounds &&
                            Number.isSafeInteger(Math.trunc(Number(displayBounds.x))) &&
                            Number.isSafeInteger(Math.trunc(Number(displayBounds.y))) &&
                            Number.isSafeInteger(Math.trunc(Number(displayBounds.width))) &&
                            Number.isSafeInteger(Math.trunc(Number(displayBounds.height))) &&
                            Number(displayBounds.width) > 0 &&
                            Number(displayBounds.height) > 0
                            ? {
                                x: Math.trunc(Number(displayBounds.x)),
                                y: Math.trunc(Number(displayBounds.y)),
                                width: Math.trunc(Number(displayBounds.width)),
                                height: Math.trunc(Number(displayBounds.height))
                            }
                            : null;

                        if (!geometry) {
                            return null;
                        }

                        nativeHandle = {
                            type: 'monitor',
                            value: null,
                            name: src.name,
                            geometry
                        };
                        sourceWidth = geometry.width;
                        sourceHeight = geometry.height;
                    } else if (nativeCaptureBackend === 'win32') {
                        if (electronDisplayId === null) {
                            log.debug('[Capture] Screen source without an Electron display ID is not offered:', src.id);
                            return null;
                        }
                        if (!electronDisplay) {
                            return null;
                        }
                        matchedAddonMonitor = addonMonitorsByElectronDisplayId.get(electronDisplayId) || null;
                        if (!matchedAddonMonitor) {
                            return null;
                        }
                        nativeHandle = { type: 'monitor', value: matchedAddonMonitor.handle, name: matchedAddonMonitor.name };
                        sourceWidth = Number.isFinite(Number(matchedAddonMonitor.width)) ? Math.round(Number(matchedAddonMonitor.width)) : null;
                        sourceHeight = Number.isFinite(Number(matchedAddonMonitor.height)) ? Math.round(Number(matchedAddonMonitor.height)) : null;
                    }
                }

                // Determine if window is minimized from addon data
                const isMinimized = matchedAddonWindow?.isMinimized === true;

                // For minimized windows with blank thumbnails, use app icon as fallback
                const appIcon = src.appIcon;
                const thumbnail = src.thumbnail ?? appIcon;

                return {
                    id: src.id,
                    name: src.name,
                    type: src.id.startsWith('screen:') ? 'screen' : 'window',
                    electronDisplayId,
                    electronScreenIndex: Number.isInteger(screenIdx) ? screenIdx : null,
                    electronDisplay,
                    addonMonitor: matchedAddonMonitor,
                    addonWindow: matchedAddonWindow,
                    thumbnail,
                    appIcon,
                    nativeHandle,
                    nativeCaptureBackend,
                    isMinimized,
                    width: sourceWidth,
                    height: sourceHeight
                };
            }).filter((source) => source !== null);

            const mappedSources = [
                ...win32WindowSources,
                ...electronMappedSources
            ];

            if (nativeCaptureBackend === 'portal') {
                const hasPortalWindowSource = mappedSources.some((source) => (
                    source.type === 'window' &&
                    source.nativeCaptureBackend === 'portal'
                ));
                const hasPortalScreenSource = mappedSources.some((source) => (
                    source.type === 'screen' &&
                    source.nativeCaptureBackend === 'portal'
                ));

                if (wantsWindows && !hasPortalWindowSource) {
                    mappedSources.unshift(createPortalSource('window'));
                }

                if (wantsScreens && !hasPortalScreenSource) {
                    mappedSources.unshift(createPortalSource('screen'));
                }
            }

            // This enumeration is the only place a renderer can learn a capture
            // authority, so it is also the only place one is granted. Portal
            // sources carry no handle (the portal dialog is the consent) and are
            // therefore not granted here.
            captureSourceGrants.grantSources(
                mappedSources
                    .filter((source) => source.nativeHandle !== null)
                    .map((source) => ({
                        backend: source.nativeCaptureBackend,
                        kind: source.nativeHandle.type,
                        handle: source.nativeHandle.value,
                        geometry: source.nativeHandle.geometry ?? null
                    }))
            );

            return {
                success: true,
                sources: mappedSources,
                electronDisplays,
                addonMonitors
            };
        } catch (err) {
            if (err.code === 'DESKTOP_SOURCES_UNAVAILABLE') {
                log.debug('[Capture] Desktop source enumeration unavailable:', err.message);
            } else {
                console.error('Error getting desktop sources with thumbnails:', err);
            }
            const portalFallbackSources = createPortalFallbackSources();
            if (portalFallbackSources.length > 0) {
                return {
                    success: true,
                    sources: portalFallbackSources,
                    electronDisplays: [],
                    addonMonitors: [],
                    warning: err.message
                };
            }
            return { success: false, code: err.code ?? null, error: err.message };
        }
    });

    ipcMain.handle('get-desktop-source-thumbnails', async (event, options = {}) => {
        if (!validateSender(event.senderFrame, 'get-desktop-source-thumbnails')) {
            return createIpcSenderRejectedResult('get-desktop-source-thumbnails');
        }
        try {
            const { types, thumbnailSize } = boundaryValidators.validateDesktopSourceRequestOptions(options);
            if (thumbnailSize.width === 0) {
                throw new Error('desktop source thumbnail request needs a non-empty thumbnailSize');
            }
            const isWin32 = process.platform === 'win32';
            const startedAt = Date.now();
            const proc = isWin32 && types.includes('window') ? await ensureCaptureUtilityProcess() : null;
            const { sources } = await readDesktopSources({ types, thumbnailSize }, proc);
            const thumbnails = [];
            let emptyWindowThumbnails = 0;
            for (const src of sources) {
                const isWindow = src.id.startsWith('window:');
                const handle = isWindow ? parseDesktopSourceWindowHandle(src.id) : null;
                const id = isWin32 && isWindow ? (handle ? `window:${handle}:native-addon` : null) : src.id;
                if (id === null) {
                    continue;
                }
                const thumbnail = src.thumbnail;
                if (isWindow && !thumbnail) {
                    emptyWindowThumbnails += 1;
                }
                const preview = thumbnail ?? src.appIcon;
                if (preview) {
                    thumbnails.push({ id, thumbnail: preview });
                }
            }
            log.debug('[Capture] Desktop source thumbnails', {
                sources: sources.length,
                emptyWindowThumbnails,
                elapsedMs: Date.now() - startedAt
            });
            return { success: true, thumbnails };
        } catch (err) {
            return { success: false, code: err.code ?? null, error: err.message };
        }
    });

    ipcMain.handle('prepare-screen-share-sources', async (event) => {
        if (!validateSender(event.senderFrame, 'prepare-screen-share-sources')) {
            return createIpcSenderRejectedResult('prepare-screen-share-sources');
        }

        try {
            if (process.platform === 'win32') {
                await ensureCaptureUtilityProcess(5000);
            }
            return { success: true };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.on('request-key-frame', (event) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'request-key-frame')) {
            return;
        }

        if (getCaptureUtilityProc()) {
            console.log('[Main] Relaying request-key-frame to utility process.');
            getCaptureUtilityProc().postMessage({ type: 'requestKeyFrame' });
        } else {
            console.error('[Main] Cannot request keyframe, utility process is not available.');
        }
    });

    ipcMain.handle('get-initialization-segment', async (event) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'get-initialization-segment')) {
            return createIpcSenderRejectedResult('get-initialization-segment');
        }

        try {
            const proc = await ensureCaptureUtilityProcess();
            const res = await sendCaptureUtilityRequest(proc, 'getInitSegment');
            if (res.success) {
                return { success: true, data: res.payload };
            }
            return { success: false, error: res.error };
        } catch (err) {
            console.error('Error getting initialization segment:', err);
            return { success: false, error: err.message };
        }
    });

    // Diagnostics: Get capture statistics
    ipcMain.handle('get-capture-stats', async (event) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'get-capture-stats')) {
            return createIpcSenderRejectedResult('get-capture-stats');
        }

        try {
            const proc = await ensureCaptureUtilityProcess(5000);
            const res = await sendCaptureUtilityRequest(proc, 'getStats', {}, 5000);
            if (res.success) {
                return { success: true, data: res.payload };
            }
            return { success: false, error: res.error };
        } catch (err) {
            console.error('Error getting capture stats:', err);
            return { success: false, error: err.message };
        }
    });

    // Diagnostics: Get comprehensive system snapshot
    ipcMain.handle('capture-snapshot', async (event) => {
        // Security: Validate sender origin
        if (!validateSender(event.senderFrame, 'capture-snapshot')) {
            return createIpcSenderRejectedResult('capture-snapshot');
        }

        const snapshot = {
            timestamp: Date.now(),
            platform: process.platform,
            arch: process.arch,
            electronVersion: process.versions.electron,
            nodeVersion: process.versions.node,
            chromeVersion: process.versions.chrome,
            memoryUsage: process.memoryUsage(),
            cpuUsage: process.cpuUsage(),
            uptime: process.uptime(),
            captureStats: null,
            utilityProcessOnline: getIsUtilityProcOnline()
        };

        // Get capture stats if utility process is available
        try {
            const proc = await ensureCaptureUtilityProcess(3000);
            try {
                const res = await sendCaptureUtilityRequest(proc, 'getStats', {}, 3000);
                snapshot.captureStats = res.success ? res.payload : null;
            } catch (err) {
                console.error('Error getting capture stats for snapshot:', err);
            }
        } catch (_) {
            // Leave capture stats unset if the utility process has not been requested yet.
        }

        // Get GPU info if available
        try {
            const gpuInfo = await app.getGPUInfo('basic');
            if (gpuInfo) {
                snapshot.gpuInfo = gpuInfo;
            }
        } catch (err) {
            // GPU info not available
        }

        return { success: true, data: snapshot };
    });

    ipcMain.handle('open-gpu-diagnostics', async (event) => {
        if (!validateSender(event.senderFrame, 'open-gpu-diagnostics')) {
            return createIpcSenderRejectedResult('open-gpu-diagnostics');
        }
        return await openGpuDiagnosticsWindow();
    });

    // Diagnostics: Open chrome://webrtc-internals in a new window
    ipcMain.handle('open-webrtc-internals', async (event) => {
        if (!validateSender(event.senderFrame, 'open-webrtc-internals')) {
            return createIpcSenderRejectedResult('open-webrtc-internals');
        }
        return await openWebRtcInternalsWindow();
    });

    ipcMain.handle('open-media-internals', async (event) => {
        if (!validateSender(event.senderFrame, 'open-media-internals')) {
            return createIpcSenderRejectedResult('open-media-internals');
        }
        return await openMediaInternalsWindow();
    });

    ipcMain.handle('open-process-metrics', async (event) => {
        if (!validateSender(event.senderFrame, 'open-process-metrics')) {
            return createIpcSenderRejectedResult('open-process-metrics');
        }
        return await openProcessMetricsWindow();
    });

    // Renderer-owned call/share state, mirrored so the tray can surface live
    // media while the window is hidden (main has no other voice/share view).
    ipcMain.on('active-media-state-changed', (event, payload) => {
        if (!validateSender(event.senderFrame, 'active-media-state-changed')) {
            return;
        }
        const currentOwner = getCurrentMediaStateOwner();
        if (!currentOwner || Number(event.sender?.id) !== currentOwner.webContentsId) {
            log.error('[Tray] Rejected media state from a non-current renderer owner');
            return;
        }
        try {
            validateExactObjectPayload(
                payload,
                ['inVoiceRoom', 'isSharing', 'roomName'],
                'active-media-state-changed'
            );
        } catch (error) {
            log.error('[Tray] Rejected malformed active media state:', error);
            return;
        }
        if (typeof payload.inVoiceRoom !== 'boolean' || typeof payload.isSharing !== 'boolean') {
            log.error('[Tray] Rejected active media state with non-boolean flags');
            return;
        }
        if (payload.roomName !== null && (typeof payload.roomName !== 'string' || payload.roomName.length > 160)) {
            log.error('[Tray] Rejected active media state with invalid roomName');
            return;
        }
        commitLastKnownMediaState(currentOwner, {
            inVoiceRoom: payload.inVoiceRoom,
            isSharing: payload.isSharing,
            roomName: typeof payload.roomName === 'string' && payload.roomName.trim()
                ? payload.roomName.trim()
                : null
        });
        updateWindowsTrayMenu();
    });


    return Object.freeze({});
}

module.exports = {
    createCaptureIpcHandlers,
    normalizeWin32AddonMonitor,
    normalizeWin32AddonWindow
};

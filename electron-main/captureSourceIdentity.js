      const APP_SCREEN_SHARE_WINDOW_TITLE = 'Speakeasy.im';
const UNSUPPORTED_SCREEN_SHARE_WINDOW_TITLES = new Set([
    'DWM Notification Window',
    'Windows Default Lock Screen'
]);

const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function createCaptureSourceIdentity({
    BrowserWindow
}) {
    if (!BrowserWindow || typeof BrowserWindow.getAllWindows !== 'function') {
        throw new Error('[createCaptureSourceIdentity] missing dependency: BrowserWindow');
    }

    function normalizeCaptureWindowTitle(value) {
        if (typeof value !== 'string') {
            return '';
        }

        return value.replace(/\0/g, '').trim();
    }

    function bigintToPositiveSafeInteger(value) {
        if (value <= 0n || value > MAX_SAFE_INTEGER_BIGINT) {
            return null;
        }

        return Number(value);
    }

    function parsePositiveSafeIntegerLiteral(value) {
        if (typeof value !== 'string' || value.length === 0) {
            return null;
        }

        if (/^0x[0-9a-f]+$/i.test(value)) {
            return bigintToPositiveSafeInteger(BigInt(value));
        }

        if (/^[0-9]+$/.test(value)) {
            return bigintToPositiveSafeInteger(BigInt(value));
        }

        if (/^(?=.*[a-f])[0-9a-f]+$/i.test(value)) {
            return bigintToPositiveSafeInteger(BigInt(`0x${value}`));
        }

        return null;
    }

    function parseDesktopSourceWindowHandle(sourceId) {
        if (typeof sourceId !== 'string' || !sourceId.startsWith('window:')) {
            return null;
        }

        const handleTail = sourceId.substring(7);
        const [handleSegment] = handleTail.split(':', 1);

        return parsePositiveSafeIntegerLiteral(handleSegment);
    }

    function nativeImageToDataUrl(image) {
        if (!image) {
            return null;
        }

        if (image.isEmpty()) {
            return null;
        }

        return image.toDataURL();
    }

    function roundPositiveFiniteDimension(value) {
        const numericValue = Number(value);
        if (!Number.isFinite(numericValue)) {
            return null;
        }

        const roundedValue = Math.round(numericValue);
        return Number.isSafeInteger(roundedValue) && roundedValue > 0 ? roundedValue : null;
    }

    function addPositiveIntegerToSet(targetSet, value) {
        const normalizedValue = Number(value);
        if (Number.isInteger(normalizedValue) && normalizedValue > 0) {
            targetSet.add(normalizedValue);
        }
    }

    function readBrowserWindowNativeHandle(browserWindow) {
        if (!browserWindow || browserWindow.isDestroyed()) {
            return null;
        }
        if (typeof browserWindow.getNativeWindowHandle !== 'function') {
            return null;
        }

        const nativeHandle = browserWindow.getNativeWindowHandle();
        if (!Buffer.isBuffer(nativeHandle) || nativeHandle.length < 4) {
            return null;
        }

        if (nativeHandle.length >= 8 && typeof nativeHandle.readBigUInt64LE === 'function') {
            const value = nativeHandle.readBigUInt64LE(0);
            if (value === 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
                return null;
            }
            return Number(value);
        }

        const value = nativeHandle.readUInt32LE(0);
        return value > 0 ? value : null;
    }

    function collectAppScreenShareSourceIdentity() {
        const identity = {
            handles: new Set(),
            processIds: new Set(),
            titles: new Set([APP_SCREEN_SHARE_WINDOW_TITLE])
        };

        addPositiveIntegerToSet(identity.processIds, process.pid);

        for (const browserWindow of BrowserWindow.getAllWindows()) {
            if (!browserWindow || browserWindow.isDestroyed()) {
                continue;
            }

            addPositiveIntegerToSet(identity.handles, readBrowserWindowNativeHandle(browserWindow));

            const title = normalizeCaptureWindowTitle(browserWindow.getTitle());
            if (title) {
                identity.titles.add(title);
            }

            if (browserWindow.webContents && typeof browserWindow.webContents.getOSProcessId === 'function') {
                addPositiveIntegerToSet(identity.processIds, browserWindow.webContents.getOSProcessId());
            }
        }

        return identity;
    }

    function isAppScreenShareWindowSource(windowInfo, sourceName, appIdentity) {
        if (!windowInfo || !appIdentity) {
            return false;
        }

        const handle = Number(windowInfo.handle);
        if (Number.isInteger(handle) && appIdentity.handles.has(handle)) {
            return true;
        }

        const pid = Number(windowInfo.pid);
        if (Number.isInteger(pid) && appIdentity.processIds.has(pid)) {
            return true;
        }

        if (Array.isArray(windowInfo.processIds)) {
            for (const processId of windowInfo.processIds) {
                const normalizedProcessId = Number(processId);
                if (Number.isInteger(normalizedProcessId) && appIdentity.processIds.has(normalizedProcessId)) {
                    return true;
                }
            }
        }

        const windowTitle = normalizeCaptureWindowTitle(windowInfo.title);
        if (windowTitle && appIdentity.titles.has(windowTitle)) {
            return true;
        }

        const desktopSourceTitle = normalizeCaptureWindowTitle(sourceName);
        return Boolean(desktopSourceTitle && appIdentity.titles.has(desktopSourceTitle));
    }

    function isUnsupportedScreenShareWindowSource(windowInfo, sourceName) {
        const windowTitle = normalizeCaptureWindowTitle(windowInfo?.title);
        if (windowTitle && UNSUPPORTED_SCREEN_SHARE_WINDOW_TITLES.has(windowTitle)) {
            return true;
        }

        const desktopSourceTitle = normalizeCaptureWindowTitle(sourceName);
        return Boolean(desktopSourceTitle && UNSUPPORTED_SCREEN_SHARE_WINDOW_TITLES.has(desktopSourceTitle));
    }

    return Object.freeze({
        normalizeCaptureWindowTitle,
        bigintToPositiveSafeInteger,
        parsePositiveSafeIntegerLiteral,
        parseDesktopSourceWindowHandle,
        nativeImageToDataUrl,
        roundPositiveFiniteDimension,
        addPositiveIntegerToSet,
        readBrowserWindowNativeHandle,
        collectAppScreenShareSourceIdentity,
        isAppScreenShareWindowSource,
        isUnsupportedScreenShareWindowSource
    });
}

module.exports = { createCaptureSourceIdentity };

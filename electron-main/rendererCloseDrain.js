const REQUEST_CHANNEL = 'app-close-drain-request';
const RESULT_CHANNEL = 'app-close-drain-result';
const RENDERER_DISPOSITIONS = new Set(['drained', 'failed', 'no-drain-owner']);

function parseDrainResult(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
        || Object.keys(payload).sort().join(',') !== 'disposition,failedKeys,requestId') {
        return null;
    }
    const { requestId, disposition, failedKeys } = payload;
    if (typeof requestId !== 'string' || !requestId
        || !RENDERER_DISPOSITIONS.has(disposition)
        || !Array.isArray(failedKeys) || failedKeys.some((key) => typeof key !== 'string')) {
        return null;
    }
    return { requestId, disposition, failedKeys };
}

function createRendererCloseDrain({ ipcMain, log,  randomUUID }) {
    for (const [name, dependency] of Object.entries({ ipcMain, log,  randomUUID })) {
        if (!dependency) throw new Error(`[createRendererCloseDrain] missing dependency: ${name}`);
    }
    const drains = new WeakMap();
    const draining = new Map();

    function settle(drain, disposition, failedKeys, { invokeResume }) {
        if (drain.settled) return;
        drain.settled = true;
        draining.delete(drain.requestId);
        drain.detach();
        const level = disposition === 'failed' ? 'error'
            : disposition === 'renderer-gone' || disposition === 'renderer-unresponsive' ? 'warn'
                : 'debug';
        if (disposition === 'failed') {
            log.error(`[AppClose] Preference saves failed before close: ${failedKeys.join(', ')}`);
        } else {
            log[level](`[AppClose] Renderer close drain settled: ${disposition}`);
        }
        if (invokeResume) drain.resume();
    }

    ipcMain.on(RESULT_CHANNEL, (event, payload) => {
        const result = parseDrainResult(payload);
        if (!result) return;
        const drain = draining.get(result.requestId);
        if (!drain || event.sender !== drain.window.webContents) return;
        settle(drain, result.disposition, result.failedKeys, { invokeResume: true });
    });

    function start(event, window, resume) {
        const requestId = randomUUID();
        const drain = { window, requestId, resume, settled: false, detach: () => {} };
        const onGone = () => settle(drain, 'renderer-gone', [], { invokeResume: true });
        const onUnresponsive = () => settle(drain, 'renderer-unresponsive', [], { invokeResume: true });
        window.webContents.once('render-process-gone', onGone);
        window.once('unresponsive', onUnresponsive);
        drain.detach = () => {
            window.webContents.removeListener('render-process-gone', onGone);
            window.removeListener('unresponsive', onUnresponsive);
        };
        drains.set(window, drain);
        draining.set(requestId, drain);
        window.webContents.send(REQUEST_CHANNEL, { requestId });
    }

    function admitClose(event, window, resume) {
        if (!window || window.isDestroyed()) return true;
        const drain = drains.get(window);
        if (window.webContents.isDestroyed() || window.webContents.isCrashed()) {
            if (drain) settle(drain, 'renderer-gone', [], { invokeResume: false });
            return true;
        }
        if (drain?.settled) return true;
        event.preventDefault();
        if (drain) {
            drain.resume = resume;
            return false;
        }
        start(event, window, resume);
        return false;
    }

    return Object.freeze({ admitClose });
}

module.exports = { createRendererCloseDrain };

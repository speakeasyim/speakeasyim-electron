const { validateExactObjectPayload } = require('./validateExactObjectPayload');

const BROWSER_DOWNLOAD_START_TIMEOUT_MS = 10000;
const BROWSER_DOWNLOAD_OUTCOME_CHANNEL = 'browser-download-outcome';

function createBrowserDownloadOutcomes({ ipcMain, validateSender, log, setTimeoutFn, clearTimeoutFn }) {
    if (!ipcMain || typeof ipcMain.handle !== 'function' || typeof ipcMain.removeHandler !== 'function') {
        throw new Error('Browser download outcomes requires ipcMain');
    }
    if (typeof validateSender !== 'function' || typeof setTimeoutFn !== 'function' || typeof clearTimeoutFn !== 'function') {
        throw new Error('Browser download outcomes requires sender validation and timers');
    }
    if (!log || typeof log.debug !== 'function') {
        throw new Error('Browser download outcomes requires log');
    }
    const owners = new Map();
    const sources = new WeakMap();
    const sessions = new WeakSet();
    let destroyed = false;

    function removeRecord(owner, url, record) {
        clearTimeoutFn(record.timer);
        if (record.item) record.item.removeListener('done', record.onDone);
        owner.records.delete(url);
        owner.source.endedUrls.add(url);
    }

    function settle(owner, url, record, state) {
        if (owner.records.get(url) !== record) return;
        removeRecord(owner, url, record);
        record.resolve({ state });
    }

    ipcMain.handle(BROWSER_DOWNLOAD_OUTCOME_CHANNEL, async (event, payload) => {
        if (!validateSender(event.senderFrame, BROWSER_DOWNLOAD_OUTCOME_CHANNEL)) {
            return { state: 'refused' };
        }
        const owner = owners.get(event.sender.id);
        if (!owner || owner.webContents !== event.sender || event.senderFrame !== event.sender.mainFrame
            || !event.sender.getURL().startsWith('app://-/')) return { state: 'refused' };
        try {
            validateExactObjectPayload(payload, ['url', 'filename'], BROWSER_DOWNLOAD_OUTCOME_CHANNEL);
        } catch {
            return { state: 'refused' };
        }
        const { url, filename } = payload;
        if (typeof url !== 'string' || !/^blob:app:\/\/-\/[^?#\s]+$/u.test(url)
            || typeof filename !== 'string' || !filename || filename.includes('\0') || owner.records.has(url) || owner.source.endedUrls.has(url)) {
            return { state: 'refused' };
        }
        return new Promise(resolve => {
            const record = { item: null, resolve, filename: filename.replace(/[/\\]/gu, '_'), timer: null };
            owner.records.set(url, record);
            log.debug('[Downloads] Starting browser download', { webContentsId: event.sender.id });
            record.timer = setTimeoutFn(() => {
                log.debug('[Downloads] Browser download did not start', { webContentsId: event.sender.id, state: 'not-started', timeoutMs: BROWSER_DOWNLOAD_START_TIMEOUT_MS });
                settle(owner, url, record, 'not-started');
            }, BROWSER_DOWNLOAD_START_TIMEOUT_MS);
            try {
                event.sender.downloadURL(url);
            } catch (error) {
                log.debug('[Downloads] Browser download start failed', { webContentsId: event.sender.id, message: error.message });
                settle(owner, url, record, 'interrupted');
            }
        });
    });

    function observeDownload(_event, item, webContents) {
        const source = sources.get(webContents);
        if (!source) return;
        const url = item.getURL();
        const owner = source.owner;
        const record = owner?.records.get(url);
        if (!owner || source.endedUrls.has(url) || record?.item) {
            log.debug('[Downloads] Browser download start cancelled after request ended', { webContentsId: webContents.id });
            item.cancel();
            return;
        }
        if (!record) return;
        clearTimeoutFn(record.timer);
        record.timer = null;
        record.item = item;
        log.debug('[Downloads] Browser download started', { webContentsId: webContents.id });
        record.onDone = (_doneEvent, state) => {
            log.debug('[Downloads] Browser download finished', { webContentsId: webContents.id, state });
            settle(owner, url, record, state);
        };
        item.once('done', record.onDone);
        item.setSaveDialogOptions({ defaultPath: record.filename });
    }

    function attachWindow(webContents) {
        if (destroyed) throw new Error('Browser download outcomes is destroyed');
        if (owners.has(webContents.id)) return;
        let source = sources.get(webContents);
        if (!source) {
            source = { owner: null, endedUrls: new Set() };
            sources.set(webContents, source);
        }
        const owner = { records: new Map(), webContents, source };
        source.owner = owner;
        owners.set(webContents.id, owner);
        if (!sessions.has(webContents.session)) {
            sessions.add(webContents.session);
            webContents.session.on('will-download', observeDownload);
        }
    }

    function retireOwner(id) {
        const owner = owners.get(id);
        if (!owner) return;
        owners.delete(id);
        owner.source.owner = null;
        for (const [url, record] of owner.records) {
            log.debug('[Downloads] Browser download owner retired', { webContentsId: id, state: 'retired', started: record.item !== null });
            settle(owner, url, record, 'retired');
            if (record.item) record.item.cancel();
        }
    }

    function destroy() {
        destroyed = true;
        for (const id of owners.keys()) retireOwner(id);
        ipcMain.removeHandler(BROWSER_DOWNLOAD_OUTCOME_CHANNEL);
    }

    return Object.freeze({ attachWindow, retireOwner, destroy });
}

module.exports = { createBrowserDownloadOutcomes, BROWSER_DOWNLOAD_START_TIMEOUT_MS, BROWSER_DOWNLOAD_OUTCOME_CHANNEL };

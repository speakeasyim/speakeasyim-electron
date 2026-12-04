const { isMainThread, workerData } = require('worker_threads');
if (!isMainThread && workerData?.mainLogSink === true) installMainLogSinkExitSignal();
const { transform } = require('electron-log/src/core/transforms/transform.js');

function installMainLogSinkExitSignal() {
    const { workerData } = require('worker_threads');
    const completed = new BigInt64Array(workerData.completed);
    let reason = 'log writer exited';
    process.on('uncaughtExceptionMonitor', error => { reason = error.message; });
    process.on('exit', code => {
        try {
            workerData.port.postMessage({ stopped: `${reason} (code ${code})` });
        } finally {
            Atomics.store(completed, 0, -1n);
            Atomics.notify(completed, 0);
        }
    });
}

function runMainLogSinkWorker() {
    const { parentPort, workerData } = require('worker_threads');
    const fs = require('fs');
    const path = require('path');
    const completed = new BigInt64Array(workerData.completed);
    const bytes = new Map();
    const failures = new Map();
    const rotationFailures = new Map();
    function reportLosses(directory, reports) {
        const failure = failures.get(directory);
        if (failure.count > 0) {
            reports.push(`[MainLogSink] ${failure.filePath} dropped ${failure.count} log lines while the file sink was unavailable`);
            failure.count = 0;
        }
    }
    parentPort.on('message', ({ seq, entries, drain }) => {
        const reports = [];
        try {
            for (let index = 0; index < entries.length;) {
                const first = entries[index];
                const run = [];
                while (index < entries.length && entries[index].filePath === first.filePath && entries[index].maxSize === first.maxSize) {
                    run.push(entries[index++].text);
                }
                const filePath = first.filePath;
                const directory = path.dirname(filePath);
                let written = 0;
                try {
                    if (!bytes.has(filePath)) {
                        fs.mkdirSync(directory, { recursive: true });
                        try {
                            bytes.set(filePath, fs.statSync(filePath).size);
                        } catch (error) {
                            if (error.code !== 'ENOENT') throw error;
                            bytes.set(filePath, 0);
                        }
                    }
                    while (written < run.length) {
                        if (first.maxSize > 0 && bytes.get(filePath) > first.maxSize) {
                            const parsed = path.parse(filePath);
                            try {
                                fs.renameSync(filePath, path.join(parsed.dir, `${parsed.name}.old${parsed.ext}`));
                            } catch (error) {
                                if (error.code !== 'ENOENT') {
                                    if (!rotationFailures.has(directory)) rotationFailures.set(directory, new Set());
                                    const seen = rotationFailures.get(directory);
                                    if (!seen.has(error.code)) {
                                        seen.add(error.code);
                                        reports.push(`[MainLogSink] ${filePath} rotate ${error.code}: ${error.message}; appending to the unrotated file`);
                                    }
                                }
                            }
                            bytes.set(filePath, 0);
                        }
                        let end = written;
                        let size = bytes.get(filePath);
                        do {
                            size += Buffer.byteLength(run[end++]);
                        } while (end < run.length && !(first.maxSize > 0 && size > first.maxSize));
                        const buffer = Buffer.from(run.slice(written, end).join(''));
                        const fd = fs.openSync(filePath, 'a');
                        try {
                            let offset = 0;
                            let recordEnd = Buffer.byteLength(run[written]);
                            while (offset < buffer.length) {
                                offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
                                while (written < end && offset >= recordEnd) {
                                    written++;
                                    if (written < end) recordEnd += Buffer.byteLength(run[written]);
                                }
                            }
                        } finally {
                            fs.closeSync(fd);
                        }
                        bytes.set(filePath, size);
                        if (failures.has(directory)) {
                            reportLosses(directory, reports);
                            failures.delete(directory);
                        }
                    }
                } catch (error) {
                    if (!failures.has(directory)) failures.set(directory, { filePath, count: 0, codes: new Set() });
                    const failure = failures.get(directory);
                    failure.count += run.length - written;
                    if (!failure.codes.has(error.code)) {
                        failure.codes.add(error.code);
                        reports.push(`[MainLogSink] ${filePath} ${error.code}: ${error.message}`);
                    }
                    bytes.delete(filePath);
                }
            }
            if (drain) {
                for (const directory of failures.keys()) reportLosses(directory, reports);
            }
        } finally {
            workerData.port.postMessage({ seq, reports });
            Atomics.store(completed, 0, seq);
            Atomics.notify(completed, 0);
        }
    });
}

function createMainLogSink({ app, Worker, MessageChannel, receiveMessageOnPort, path, os, stderr }) {
    for (const [name, valid] of Object.entries({
        app: app && typeof app.on === 'function' && typeof app.exit === 'function',
        Worker: typeof Worker === 'function',
        MessageChannel: typeof MessageChannel === 'function',
        receiveMessageOnPort: typeof receiveMessageOnPort === 'function',
        path: path && typeof path.resolve === 'function',
        os: os && typeof os.EOL === 'string',
        stderr: stderr && typeof stderr.write === 'function'
    })) {
        if (!valid) throw new Error(`[createMainLogSink] missing dependency: ${name}`);
    }
    const shared = new SharedArrayBuffer(8);
    const completed = new BigInt64Array(shared);
    const { port1, port2 } = new MessageChannel();
    const worker = new Worker(`(${runMainLogSinkWorker.toString()})()`, {
        eval: true,
        execArgv: ['--require', __filename],
        workerData: { mainLogSink: true, completed: shared, port: port2 }, transferList: [port2]
    });
    let pending = [];
    let posted = 0n;
    let acknowledged = 0n;
    let inFlight = false;
    let direct = false;
    let needsDrain = false;
    let writerStopped = null;
    let stoppedLines = 0;
    let stopReported = false;
    const unacknowledged = new Map();

    function reportStopped() {
        if (stopReported && stoppedLines === 0) return;
        stderr.write(`[MainLogSink] log writer stopped (${writerStopped.message}); ${stoppedLines} log lines unwritten${os.EOL}`);
        stoppedLines = 0;
        stopReported = true;
    }
    function stop(error) {
        if (writerStopped) return;
        writerStopped = error;
        for (let received = receiveMessageOnPort(port1); received; received = receiveMessageOnPort(port1)) {
            accept(received.message);
        }
        stoppedLines += pending.length + [...unacknowledged.values()].reduce((sum, count) => sum + count, 0);
        pending = [];
        unacknowledged.clear();
        reportStopped();
    }
    worker.on('error', stop);
    worker.on('exit', code => stop(new Error(`log writer exited with code ${code}`)));

    function post(drain = false) {
        const entries = pending;
        pending = [];
        inFlight = true;
        unacknowledged.set(++posted, entries.length);
        worker.postMessage({ seq: posted, entries, drain });
    }
    function accept({ seq, reports, stopped }) {
        if (stopped !== undefined) {
            stop(new Error(stopped));
            return;
        }
        for (const report of reports) stderr.write(report + os.EOL);
        unacknowledged.delete(seq);
        acknowledged = seq;
        inFlight = acknowledged < posted;
    }
    port1.on('message', message => {
        accept(message);
        if (!writerStopped && !direct && pending.length > 0) post();
    });

    function flushAndJoin(drain = false) {
        if (writerStopped) {
            reportStopped();
            return;
        }
        if (pending.length > 0 || (drain && needsDrain)) post(drain);
        while (acknowledged < posted && !writerStopped) {
            const observed = Atomics.load(completed, 0);
            for (let received = receiveMessageOnPort(port1); received; received = receiveMessageOnPort(port1)) {
                accept(received.message);
            }
            if (acknowledged >= posted || writerStopped) break;
            if (observed === -1n) {
                stop(new Error('log writer exited before completion'));
                break;
            }
            Atomics.wait(completed, 0, observed);
        }
        inFlight = false;
        if (drain) needsDrain = false;
    }
    function drainSync() {
        direct = true;
        flushAndJoin(true);
    }
    function exitApp(code) {
        drainSync();
        app.exit(code);
    }
    function route(logger) {
        const file = logger.transports.file;
        const variables = Object.create(Object.prototype, {
            ...Object.getOwnPropertyDescriptors(logger.dependencies.externalApi.getPathVariables()),
            fileName: { get: () => file.fileName, enumerable: true }
        });
        logger.transports.mainLogSink = Object.assign(message => {
            if (writerStopped) {
                stoppedLines++;
                return;
            }
            const filePath = path.resolve(file.resolvePathFn(variables, message));
            const text = transform({ logger, message, transport: file }) + os.EOL;
            pending.push({ filePath, maxSize: file.maxSize, text });
            needsDrain = true;
            if (direct) flushAndJoin(true);
            else if (!inFlight) post();
        }, { level: 'silly' });
        file.level = false;
        Reflect.deleteProperty(logger.transports, 'ipc');
    }
    process.on('exit', drainSync);
    app.on('quit', drainSync);
    worker.unref();
    port1.unref();
    return Object.freeze({ route, drainSync, exitApp });
}

function createLoggingRelays({
    app,
    path,
    log,
    ipcMain,
    validateSender,
    mainLogSink
}) {
    if (!app || typeof app.getPath !== 'function') {
        throw new Error('[createLoggingRelays] missing dependency: app');
    }
    if (!path || typeof path.join !== 'function') {
        throw new Error('[createLoggingRelays] missing dependency: path');
    }
    if (!log || !log.transports || typeof log.create !== 'function') {
        throw new Error('[createLoggingRelays] missing dependency: log');
    }
    if (!ipcMain || typeof ipcMain.on !== 'function' || typeof ipcMain.handle !== 'function') {
        throw new Error('[createLoggingRelays] missing dependency: ipcMain');
    }
    if (typeof validateSender !== 'function') {
        throw new Error('[createLoggingRelays] missing dependency: validateSender');
    }

    if (!mainLogSink || typeof mainLogSink.route !== 'function') {
        throw new Error('[createLoggingRelays] missing dependency: mainLogSink');
    }
    const defaultDirectory = path.join(app.getPath('userData'), 'logs');
    let logStorageDirectory = defaultDirectory;
    function setLogStorageDirectory(value) {
        logStorageDirectory = typeof value === 'string' && value.length > 0 ? value : defaultDirectory;
    }

    log.transports.file.resolvePathFn = () => path.join(logStorageDirectory, 'main.log');
    log.transports.file.maxSize = 100 * 1024 * 1024;
    log.transports.console.level = false;
    const _origLog = console.log.bind(console);
    const _origError = console.error.bind(console);
    console.log = (...args) => { if (!log.transports.console.level) _origLog(...args); log.log(...args); };
    console.error = (...args) => { if (!log.transports.console.level) _origError(...args); log.error(...args); };

    const rendererLogger = log.create('renderer');
    rendererLogger.transports.file.resolvePathFn = () => path.join(logStorageDirectory, 'frontend.log');
    rendererLogger.transports.file.maxSize = 100 * 1024 * 1024;
    mainLogSink.route(rendererLogger);
    rendererLogger.transports.console.level = false;

    const captureLogger = log.create('capture');
    captureLogger.transports.file.resolvePathFn = () => path.join(logStorageDirectory, 'capture.log');
    captureLogger.transports.file.maxSize = 100 * 1024 * 1024;
    mainLogSink.route(captureLogger);
    captureLogger.transports.console.level = false;

    const mediasoupLogger = log.create('mediasoup');
    mediasoupLogger.transports.file.resolvePathFn = () => path.join(logStorageDirectory, 'mediasoup.log');
    mediasoupLogger.transports.file.maxSize = 100 * 1024 * 1024;
    mainLogSink.route(mediasoupLogger);
    mediasoupLogger.transports.console.level = false;

    function writeLogBatch(event, records, ...extra) {
        if (!validateSender(event.senderFrame, 'log-to-file')) {
            throw new Error('Untrusted renderer file log batch');
        }
        if (extra.length || !Array.isArray(records) || Object.keys(records).length !== records.length) {
            throw new TypeError('Expected one renderer file log batch');
        }
        for (const record of records) {
            if (!record || Array.isArray(record) || Object.keys(record).length !== 2
                || !Object.hasOwn(record, 'message') || typeof record.message !== 'string'
                || !Object.hasOwn(record, 'logType') || (record.logType !== 'renderer' && record.logType !== 'mediasoup')) {
                throw new TypeError('Invalid renderer file log batch record');
            }
        }
        for (const { message, logType } of records) {
            const logger = logType === 'mediasoup' ? mediasoupLogger : rendererLogger;
            logger.info(message);
        }
        return true;
    }

    function receiveLogBatch(event, ...args) {
        try {
            return writeLogBatch(event, ...args);
        } catch (error) {
            log.error('[RendererLog] Batch failed:', error);
            throw error;
        }
    }

    ipcMain.handle('log-to-file', receiveLogBatch);
    ipcMain.on('log-to-file', (event, ...args) => {
        try {
            event.returnValue = receiveLogBatch(event, ...args);
        } catch {
            event.returnValue = false;
        }
    });

    return Object.freeze({
        setLogStorageDirectory,
        rendererLogger,
        captureLogger,
        mediasoupLogger
    });
}

module.exports = { createMainLogSink, createLoggingRelays };

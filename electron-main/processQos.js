const PROCESS_POWER_THROTTLING_EXECUTION_SPEED = 0x1;
const PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION = 0x4;
const HIGH_QOS_CONTROL_MASK = PROCESS_POWER_THROTTLING_EXECUTION_SPEED | PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION;
const HIGH_QOS_STATE_MASK = 0;
const PROCESS_QOS_SWEEP_INTERVAL_MS = 10_000;
const PROCESS_QOS_ADDON_FILENAME = 'process_qos_addon.node';

function resolveProcessQosAddonCandidates({ path, isPackaged, resourcesPath, appRootDir }) {
    if (isPackaged) {
        return [
            path.join(resourcesPath, PROCESS_QOS_ADDON_FILENAME),
            path.join(resourcesPath, 'app.asar.unpacked', 'buildVersions', 'build_Latest', PROCESS_QOS_ADDON_FILENAME),
            path.join(resourcesPath, 'buildVersions', 'build_Latest', PROCESS_QOS_ADDON_FILENAME)
        ];
    }
    return [
        path.join(appRootDir, 'captureExtensionBuild', 'build', 'Release', PROCESS_QOS_ADDON_FILENAME),
        path.join(appRootDir, 'buildVersions', 'build_Latest', PROCESS_QOS_ADDON_FILENAME)
    ];
}

function isPinned(state) {
    return state.ok === true
        && state.controlMask === HIGH_QOS_CONTROL_MASK
        && state.stateMask === HIGH_QOS_STATE_MASK;
}

function createUnavailableProcessQosPinner(unavailableReason) {
    return Object.freeze({
        enabled: false,
        unavailableReason,
        start() {},
        stop() {},
        sweep() { return []; },
        registerPid() {},
        unregisterPid() {},
        snapshot() { return []; }
    });
}

function createProcessQosPinner({
    app,
    log,
    path,
    fs,
    platform,
    processPid,
    appRootDir,
    requireAddon,
    queueStartupDiagnostic,
    setIntervalFn,
    clearIntervalFn
}) {
    if (!app || typeof app.getAppMetrics !== 'function' || typeof app.on !== 'function') {
        throw new Error('[createProcessQosPinner] missing dependency: app');
    }
    if (!log || typeof log.debug !== 'function' || typeof log.info !== 'function') {
        throw new Error('[createProcessQosPinner] missing dependency: log');
    }
    if (!path || typeof path.join !== 'function') {
        throw new Error('[createProcessQosPinner] missing dependency: path');
    }
    if (!fs || typeof fs.existsSync !== 'function') {
        throw new Error('[createProcessQosPinner] missing dependency: fs');
    }
    if (typeof platform !== 'string') {
        throw new Error('[createProcessQosPinner] missing dependency: platform');
    }
    if (!Number.isInteger(processPid) || processPid <= 0) {
        throw new Error('[createProcessQosPinner] missing dependency: processPid');
    }
    if (typeof appRootDir !== 'string' || appRootDir.length === 0) {
        throw new Error('[createProcessQosPinner] missing dependency: appRootDir');
    }
    if (typeof requireAddon !== 'function') {
        throw new Error('[createProcessQosPinner] missing dependency: requireAddon');
    }
    if (typeof setIntervalFn !== 'function' || typeof clearIntervalFn !== 'function') {
        throw new Error('[createProcessQosPinner] missing dependency: setIntervalFn/clearIntervalFn');
    }
    if (typeof queueStartupDiagnostic !== 'function') {
        throw new Error('[createProcessQosPinner] missing dependency: queueStartupDiagnostic');
    }
    if (platform !== 'win32') {
        return createUnavailableProcessQosPinner('platform-not-windows');
    }

    function unavailable(reason) {
        log.warn(`[ProcessQos] HighQoS pin unavailable: ${reason}`);
        queueStartupDiagnostic(`Process QoS pin unavailable: ${reason}`);
        return createUnavailableProcessQosPinner(reason);
    }

    const candidates = resolveProcessQosAddonCandidates({
        path,
        isPackaged: app.isPackaged === true,
        resourcesPath: process.resourcesPath,
        appRootDir
    });
    const addonPath = candidates.find((candidate) => fs.existsSync(candidate));
    if (!addonPath) {
        return unavailable(`addon-not-found: ${candidates.join(', ')}`);
    }
    let addon;
    try {
        addon = requireAddon(addonPath);
    } catch (error) {
        return unavailable(`addon-load-failed: ${error.message}`);
    }
    if (!addon || typeof addon.pinHighQos !== 'function' || typeof addon.readPowerThrottling !== 'function') {
        return unavailable(`addon-exports-invalid: ${addonPath}`);
    }
    if (addon.highQosControlMask !== HIGH_QOS_CONTROL_MASK) {
        return unavailable(`addon-mask-mismatch: ${addon.highQosControlMask}`);
    }

    const registeredPids = new Map();
    const lastOutcomeByPid = new Map();
    let sweepTimer = null;
    let started = false;

    function describeProcess(pid) {
        if (pid === processPid) return 'main';
        const registered = registeredPids.get(pid);
        if (registered) return registered;
        const metric = app.getAppMetrics().find((entry) => entry.pid === pid);
        if (!metric) return 'unknown';
        return metric.name ? `${metric.type}:${metric.name}` : metric.type;
    }

    function targetPids() {
        const pids = new Set([processPid]);
        for (const metric of app.getAppMetrics()) {
            if (Number.isInteger(metric.pid) && metric.pid > 0) pids.add(metric.pid);
        }
        for (const pid of registeredPids.keys()) pids.add(pid);
        return pids;
    }

    function recordOutcome(pid, outcome, reason) {
        const previous = lastOutcomeByPid.get(pid);
        lastOutcomeByPid.set(pid, outcome);
        if (previous === outcome) return;
        log.debug(`[ProcessQos] ${outcome} pid=${pid} role=${describeProcess(pid)} reason=${reason}`);
    }

    function pinOne(pid, reason) {
        const current = addon.readPowerThrottling(pid);
        if (isPinned(current)) {
            recordOutcome(pid, 'pinned', reason);
            return { pid, action: 'already-pinned', ...current };
        }
        const result = addon.pinHighQos(pid);
        if (result.ok) {
            recordOutcome(pid, 'pinned', reason);
            return { pid, action: 'pinned', ...result };
        }
        recordOutcome(pid, `pin-failed:${result.stage}:${result.errorCode}`, reason);
        return { pid, action: 'pin-failed', ...result };
    }

    function sweep(reason = 'interval') {
        const pids = targetPids();
        for (const pid of lastOutcomeByPid.keys()) {
            if (!pids.has(pid)) lastOutcomeByPid.delete(pid);
        }
        const results = [];
        for (const pid of pids) {
            results.push(pinOne(pid, reason));
        }
        return results;
    }

    function snapshot() {
        return [...targetPids()].map((pid) => {
            const state = addon.readPowerThrottling(pid);
            return { pid, role: describeProcess(pid), pinned: isPinned(state), ...state };
        });
    }

    function registerPid(pid, role) {
        if (!Number.isInteger(pid) || pid <= 0) {
            throw new Error(`[ProcessQos] registerPid requires a positive integer pid, got ${pid}`);
        }
        if (typeof role !== 'string' || role.length === 0) {
            throw new Error('[ProcessQos] registerPid requires a role');
        }
        registeredPids.set(pid, role);
        if (started) pinOne(pid, `register:${role}`);
    }

    function unregisterPid(pid) {
        registeredPids.delete(pid);
        lastOutcomeByPid.delete(pid);
    }

    function start() {
        if (started) return;
        started = true;
        app.on('web-contents-created', (_event, contents) => {
            sweep('web-contents-created');
            contents.once('dom-ready', () => { sweep('dom-ready'); });
        });
        app.on('child-process-gone', () => { sweep('child-process-gone'); });
        sweepTimer = setIntervalFn(() => { sweep('interval'); }, PROCESS_QOS_SWEEP_INTERVAL_MS);
        if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
        const results = sweep('start');
        const pinned = results.filter((entry) => entry.action !== 'pin-failed').length;
        log.info(`[ProcessQos] HighQoS pin active: ${pinned}/${results.length} processes pinned (${addonPath})`);
    }

    function stop() {
        if (sweepTimer) {
            clearIntervalFn(sweepTimer);
            sweepTimer = null;
        }
        started = false;
    }

    return Object.freeze({
        enabled: true,
        unavailableReason: null,
        start,
        stop,
        sweep,
        registerPid,
        unregisterPid,
        snapshot
    });
}

module.exports = {
    createProcessQosPinner,
    resolveProcessQosAddonCandidates,
    HIGH_QOS_CONTROL_MASK,
    HIGH_QOS_STATE_MASK,
    PROCESS_QOS_SWEEP_INTERVAL_MS
};

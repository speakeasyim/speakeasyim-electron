import { Tier2Diagnostics } from '../../diagnostics/Tier2Diagnostics.js';

function normalizeError(error) {
    if (!error) {
        return null;
    }
    return {
        name: error.name || 'Error',
        message: error.message || String(error),
        code: error.code || null
    };
}

const GAP_WINDOW_MS = 30000;

export function createDiagnosticsOwner(options = {}) {
    if (!options || typeof options !== 'object') {
        throw new Error('[ClientV2] createDiagnosticsOwner requires an options object');
    }
    if (typeof options.getElectronBridge !== 'function') {
        throw new Error('[ClientV2] createDiagnosticsOwner requires getElectronBridge');
    }
    if (typeof options.getTelemetryCollector !== 'function') {
        throw new Error('[ClientV2] createDiagnosticsOwner requires getTelemetryCollector');
    }

    const subscribers = new Set();
    const cleanupFunctions = [];
    const logger = options.logger || console;
    let started = false;
    let lastError = null;
    let tier2Collection = null;
    let healthScore = null;
    let activeIssues = Object.freeze([]);
    let consecutiveGaps = 0;
    let latestMetrics = null;
    let latestEvent = null;
    let eventSequence = 0;
    let gapTimestamps = [];
    let tier2Diagnostics = null;

    function pruneGapTimestamps(now = Date.now()) {
        const cutoff = now - GAP_WINDOW_MS;
        gapTimestamps = gapTimestamps.filter((timestamp) => timestamp >= cutoff);
        consecutiveGaps = gapTimestamps.length;
    }

    function getState() {
        pruneGapTimestamps();
        return Object.freeze({
            source: 'client-v2-diagnostics-owner',
            pathClassification: 'client-v2-owned-diagnostics',
            started,
            tier2Active: tier2Diagnostics?.isActive === true,
            healthScore,
            activeIssues,
            consecutiveGaps,
            latestMetrics,
            latestEvent,
            lastError,
            tier2Collection
        });
    }

    function emit() {
        const snapshot = getState();
        for (const subscriber of subscribers) {
            try {
                subscriber(snapshot);
            } catch (error) {
                logger.warn?.('[ClientV2] Diagnostics owner subscriber failed', error);
            }
        }
        return snapshot;
    }

    function recordError(error) {
        lastError = normalizeError(error);
        return emit();
    }

    function cleanupDiagnosticsListeners() {
        const cleanupErrors = [];
        for (const cleanup of cleanupFunctions.splice(0)) {
            try {
                cleanup();
            } catch (error) {
                cleanupErrors.push(error);
                logger.error?.(
                    '[ClientV2] Diagnostics owner listener cleanup failed',
                    { source: 'diagnostics-bridge' },
                    error
                );
            }
        }
        return cleanupErrors;
    }

    function requireDiagnosticsBridge() {
        const bridge = options.getElectronBridge();
        if (!bridge || typeof bridge !== 'object') {
            throw new Error('[ClientV2] Diagnostics owner requires an active Electron diagnostics bridge');
        }
        for (const methodName of [
            'onDiagnosticsHeartbeat',
            'onDiagnosticsGap',
            'onDiagnosticsStall',
            'onDiagnosticsThresholdViolation'
        ]) {
            if (typeof bridge[methodName] !== 'function') {
                throw new Error(`[ClientV2] Electron diagnostics bridge requires ${methodName}()`);
            }
        }
        return bridge;
    }

    function registerDiagnosticsListener(bridge, methodName, listener) {
        const cleanup = bridge[methodName](listener);
        if (typeof cleanup !== 'function') {
            throw new Error(`[ClientV2] Electron diagnostics bridge ${methodName}() must return a disposer`);
        }
        cleanupFunctions.push(cleanup);
    }

    function resetLiveState() {
        tier2Collection = null;
        healthScore = null;
        activeIssues = Object.freeze([]);
        consecutiveGaps = 0;
        latestMetrics = null;
        latestEvent = null;
        gapTimestamps = [];
    }

    const owner = {
        source: 'client-v2-diagnostics-owner',
        pathClassification: 'client-v2-owned-diagnostics',
        logger,

        get tier2Diagnostics() {
            if (!tier2Diagnostics) {
                tier2Diagnostics = new Tier2Diagnostics(owner, {
                    getElectronBridge: options.getElectronBridge
                });
            }
            return tier2Diagnostics;
        },

        start() {
            if (started) {
                return getState();
            }

            cleanupDiagnosticsListeners();
            lastError = null;
            try {
                const bridge = requireDiagnosticsBridge();
                registerDiagnosticsListener(bridge, 'onDiagnosticsHeartbeat', (heartbeat) => {
                    latestMetrics = heartbeat;
                    healthScore = Number.isFinite(heartbeat?.healthScore) ? heartbeat.healthScore : null;
                    activeIssues = Object.freeze(Array.isArray(heartbeat?.issues) ? [...heartbeat.issues] : []);
                    pruneGapTimestamps();
                    emit();
                });
                registerDiagnosticsListener(bridge, 'onDiagnosticsGap', (gap) => {
                    gapTimestamps.push(Date.now());
                    pruneGapTimestamps();
                    latestEvent = Object.freeze({ sequence: ++eventSequence, type: 'gap', data: gap });
                    emit();
                });
                registerDiagnosticsListener(bridge, 'onDiagnosticsStall', (stall) => {
                    latestEvent = Object.freeze({ sequence: ++eventSequence, type: 'stall', data: stall });
                    emit();
                });
                registerDiagnosticsListener(bridge, 'onDiagnosticsThresholdViolation', (violation) => {
                    if (Number.isFinite(violation?.healthScore)) {
                        healthScore = violation.healthScore;
                    }
                    if (Array.isArray(violation?.issues)) {
                        activeIssues = Object.freeze([...violation.issues]);
                    }
                    latestEvent = Object.freeze({
                        sequence: ++eventSequence,
                        type: 'threshold-violation',
                        data: violation
                    });
                    emit();
                });
            } catch (error) {
                cleanupDiagnosticsListeners();
                recordError(error);
                throw error;
            }

            started = true;
            return emit();
        },

        stop() {
            if (!started && cleanupFunctions.length === 0 && tier2Diagnostics?.isActive !== true) {
                return getState();
            }

            if (tier2Diagnostics?.isActive === true) {
                tier2Diagnostics.deactivate('owner-stop');
            }
            const cleanupErrors = cleanupDiagnosticsListeners();
            started = false;
            resetLiveState();
            if (cleanupErrors.length > 0) {
                return recordError(new AggregateError(
                    cleanupErrors,
                    '[ClientV2] Diagnostics owner listener cleanup failed'
                ));
            }
            return emit();
        },

        getState,

        getSnapshot() {
            return getState();
        },

        getTelemetryCollector() {
            const collector = options.getTelemetryCollector();
            if (collector == null) {
                return null;
            }
            if (typeof collector !== 'object'
                || typeof collector.isActive !== 'boolean'
                || typeof collector.recordEvent !== 'function') {
                throw new Error('[ClientV2] diagnostics telemetry provider returned an invalid collector');
            }
            return collector;
        },


        subscribe(subscriber) {
            if (typeof subscriber !== 'function') {
                throw new Error('[ClientV2] Diagnostics owner subscribe requires a function');
            }
            subscribers.add(subscriber);
            subscriber(getState());
            return () => {
                subscribers.delete(subscriber);
            };
        },

        recordError,

        recordTier2Collection(outcome) {
            if (tier2Diagnostics?.isActive !== true) return getState();
            tier2Collection = Object.freeze({ status: outcome.status, error: outcome.error ?? null, at: Date.now() });
            return emit();
        },

        async retryTier2Collection() {
            if (tier2Diagnostics?.isActive !== true) return false;
            return tier2Diagnostics.collectNow();
        },

        notifyTier2StateChanged() {
            if (tier2Diagnostics?.isActive !== true) tier2Collection = null;
            return emit();
        },

        activateTier2(trigger = 'manual') {
            return owner.tier2Diagnostics.activate(trigger);
        },

        deactivateTier2(reason = 'manual') {
            if (!tier2Diagnostics) {
                return false;
            }
            const wasActive = tier2Diagnostics.isActive;
            tier2Diagnostics.deactivate(reason);
            return wasActive;
        }
    };

    return Object.freeze(owner);
}

export default createDiagnosticsOwner;

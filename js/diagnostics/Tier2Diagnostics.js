/**
 * Tier2Diagnostics - Triggered Deep Diagnostics
 *
 * Activates automatically or manually when issues are detected.
 * Provides enhanced metrics collection for detailed analysis.
 *
 * Target overhead: 2-5% CPU when active
 * Auto-deactivates after maxDuration (60s default)
 */

function createCaptureEnvelopeError(envelope) {
    const rawError = envelope?.error;
    if (rawError instanceof Error) {
        if (envelope?.code != null && rawError.code == null) {
            rawError.code = envelope.code;
        }
        return rawError;
    }

    const error = new Error(
        typeof rawError === 'string'
            ? rawError
            : (rawError?.message || 'Capture stats request failed')
    );
    error.name = rawError?.name || 'CaptureStatsError';
    error.code = envelope?.code ?? rawError?.code ?? null;
    return error;
}

function requireStatsObject(value, source) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`[Tier2Diagnostics] ${source} returned an invalid stats object`);
    }
    return value;
}

function unwrapCaptureStatsEnvelope(envelope) {
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
        throw new Error('[Tier2Diagnostics] Capture stats returned an invalid IPC envelope');
    }
    if (envelope.success === true) {
        if (!Object.prototype.hasOwnProperty.call(envelope, 'data')) {
            throw new Error('[Tier2Diagnostics] Capture stats success envelope requires data');
        }
        return requireStatsObject(envelope.data, 'Capture stats success envelope');
    }
    if (envelope.success === false) {
        if (!Object.prototype.hasOwnProperty.call(envelope, 'error')) {
            throw new Error('[Tier2Diagnostics] Capture stats failure envelope requires error');
        }
        throw createCaptureEnvelopeError(envelope);
    }
    throw new Error('[Tier2Diagnostics] Capture stats envelope requires boolean success');
}

export class Tier2Diagnostics {
    constructor(diagnosticsOwner, dependencies = {}) {
        if (!diagnosticsOwner || typeof diagnosticsOwner !== 'object') {
            throw new Error('Tier2Diagnostics requires a diagnostics owner');
        }
        for (const methodName of [
            'getState',
            'recordError',
            'recordTier2Collection',
            'getTelemetryCollector',
            'notifyTier2StateChanged'
        ]) {
            if (typeof diagnosticsOwner[methodName] !== 'function') {
                throw new Error(`Tier2Diagnostics diagnostics owner requires ${methodName}()`);
            }
        }
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('Tier2Diagnostics requires a dependencies object');
        }
        if (typeof dependencies.getElectronBridge !== 'function') {
            throw new Error('Tier2Diagnostics requires function dependency: getElectronBridge');
        }

        this.diagnosticsOwner = diagnosticsOwner;
        this.getElectronBridge = dependencies.getElectronBridge;
        this.isActive = false;
        this.activationTime = null;
        this.activationTrigger = null;
        this.deactivationTimeout = null;

        // Load configuration
        this.config = this._loadConfig();

        // Enhanced snapshot storage
        this.snapshots = [];
        this.maxSnapshots = this.config.snapshotDepth || 12;

        // Enhanced interval timers
        this.snapshotInterval = null;

        // Logger
        this.logger = diagnosticsOwner?.logger || console;
    }

    /**
     * Load tier 2 configuration
     */
    _loadConfig() {
        // Default configuration (matches tier2.js)
        return {
            enabled: true,
            autoTrigger: true,
            maxDuration: 60000,
            cooldownMs: 60000,
            triggers: {
                fragmentGap: 250,
                tsfnQueue: 448,
                bufferedAmount: 2097152,
                cpuPercent: 85,
                decoderQueue: 15,
                consecutiveGaps: 3,
                healthScore: 50
            },
            snapshotInterval: 5000,
            snapshotDepth: 12,
            persistToServer: true,
            retentionMs: 600000
        };
    }

    /**
     * Activate Tier 2 diagnostics
     * @param {string} trigger - What triggered the activation
     * @returns {boolean} Whether activation was successful
     */
    activate(trigger = 'manual') {
        if (!this.config.enabled) {
            this.logger.debug('[Tier2Diagnostics] Tier 2 is disabled in config');
            return false;
        }

        if (this.isActive) {
            this.logger.debug('[Tier2Diagnostics] Already active, ignoring activation');
            return false;
        }

        this.isActive = true;
        this.activationTime = Date.now();
        this.activationTrigger = trigger;
        this.snapshots = [];

        this.logger.debug('[Tier2Diagnostics] Activated by:', trigger);

        // Start enhanced snapshot collection
        this._startEnhancedCollection();

        // Schedule auto-deactivation
        this.deactivationTimeout = setTimeout(() => {
            this.deactivate('timeout');
        }, this.config.maxDuration);

        // Record activation event
        this._recordActivationEvent(trigger);
        this.diagnosticsOwner.notifyTier2StateChanged();

        return true;
    }

    /**
     * Deactivate Tier 2 diagnostics
     * @param {string} reason - Reason for deactivation
     */
    deactivate(reason = 'manual') {
        if (!this.isActive) {
            return;
        }

        this.isActive = false;

        // Clear auto-deactivation timeout
        if (this.deactivationTimeout) {
            clearTimeout(this.deactivationTimeout);
            this.deactivationTimeout = null;
        }

        // Stop enhanced collection
        this._stopEnhancedCollection();

        const duration = Date.now() - this.activationTime;
        this.logger.debug('[Tier2Diagnostics] Deactivated:', {
            reason,
            trigger: this.activationTrigger,
            duration,
            snapshotsCollected: this.snapshots.length
        });

        // Record deactivation event
        this._recordDeactivationEvent(reason, duration);
        this.diagnosticsOwner.notifyTier2StateChanged();

        this.activationTime = null;
        this.activationTrigger = null;
    }

    /**
     * Start enhanced metrics collection
     */
    _startEnhancedCollection() {
        // Stop any existing interval
        clearInterval(this.snapshotInterval);

        // Start snapshot collection at configured interval
        this.snapshotInterval = setInterval(() => {
            this._collectSnapshotWithFailureVisibility();
        }, this.config.snapshotInterval);

        // Collect initial snapshot immediately
        this._collectSnapshotWithFailureVisibility();
    }

    /**
     * Stop enhanced metrics collection
     */
    _stopEnhancedCollection() {
        if (this.snapshotInterval) {
            clearInterval(this.snapshotInterval);
            this.snapshotInterval = null;
        }
    }

    async collectNow() {
        if (!this.isActive) return false;
        await this._collectSnapshotWithFailureVisibility();
        return true;
    }

    _collectSnapshotWithFailureVisibility() {
        return this._collectEnhancedSnapshot().catch((error) => {
            const normalized = this.diagnosticsOwner.recordError(error).lastError;
            this.diagnosticsOwner.recordTier2Collection({ status: 'failed', error: normalized });
            this.logger.error?.(
                '[Tier2Diagnostics] Enhanced snapshot collection failed',
                { source: 'tier2-snapshot' },
                error
            );
        });
    }


    /**
     * Collect an enhanced snapshot with detailed metrics
     */
    async _collectEnhancedSnapshot() {
        const snapshot = {
            timestamp: Date.now(),
            activeDuration: this.activationTime === null ? 0 : Date.now() - this.activationTime,
            trigger: this.activationTrigger,
            metrics: {},
            collection: {
                capture: { status: 'unavailable', error: null }
            }
        };

        // Get current state from the canonical Client V2 diagnostics owner.
        const state = this.diagnosticsOwner.getState();
        snapshot.healthScore = state.healthScore;
        snapshot.activeIssues = state.activeIssues;
        snapshot.consecutiveGaps = state.consecutiveGaps;

        const latestMetrics = state.latestMetrics;
        if (latestMetrics?.metrics) {
            snapshot.metrics.tsfnQueueDepth = latestMetrics.metrics.tsfnQueueDepth;
            snapshot.metrics.cpuUsage = latestMetrics.metrics.cpuUsagePercent;
            snapshot.metrics.fragmentRate = latestMetrics.metrics.fragmentRate;
            snapshot.metrics.avgEncodingMs = latestMetrics.metrics.avgEncodingMs;
            snapshot.metrics.avgFrameCaptureMs = latestMetrics.metrics.avgFrameCaptureMs;
        }
        snapshot.metrics.lastFragmentAge = latestMetrics?.lastFragmentAge;

        // Request capture stats from the utility process and unwrap its IPC envelope.
        try {
            const electronBridge = this.getElectronBridge();
            if (electronBridge?.getCaptureStats) {
                snapshot.captureStats = unwrapCaptureStatsEnvelope(
                    await electronBridge.getCaptureStats()
                );
                snapshot.collection.capture = { status: 'ok', error: null };
            }
        } catch (error) {
            snapshot.collection.capture = {
                status: 'failed',
                error: this._recordCaptureCollectionFailure(error)
            };
        }

        this.diagnosticsOwner.recordTier2Collection(snapshot.collection.capture);

        // Store snapshot (ring buffer)
        this.snapshots.push(snapshot);
        if (this.snapshots.length > this.maxSnapshots) {
            this.snapshots.shift();
        }

        // Persist to server if configured
        if (this.config.persistToServer) {
            this._persistSnapshot(snapshot);
        }

        return snapshot;
    }

    _recordCaptureCollectionFailure(error) {
        const normalizedError = this.diagnosticsOwner.recordError(error).lastError;
        this.logger.error?.(
            '[Tier2Diagnostics] Capture stats collection failed',
            { source: 'capture' },
            error
        );
        return normalizedError;
    }

    /**
     * Persist snapshot to server via telemetry
     */
    _persistSnapshot(snapshot) {
        this._recordTelemetryEvent({
            eventType: 'tier2_snapshot',
            severity: 'info',
            component: 'tier2-diagnostics',
            metadata: {
                trigger: this.activationTrigger,
                snapshot: {
                    timestamp: snapshot.timestamp,
                    healthScore: snapshot.healthScore,
                    metrics: snapshot.metrics,
                    activeIssues: snapshot.activeIssues?.length || 0,
                    collection: snapshot.collection
                }
            }
        });
    }

    /**
     * Record activation event
     */
    _recordActivationEvent(trigger) {
        this._recordTelemetryEvent({
            eventType: 'tier2_activation',
            severity: 'warning',
            component: 'tier2-diagnostics',
            metadata: {
                trigger,
                timestamp: this.activationTime,
                config: {
                    maxDuration: this.config.maxDuration,
                    snapshotInterval: this.config.snapshotInterval
                }
            }
        });
    }

    /**
     * Record deactivation event
     */
    _recordDeactivationEvent(reason, duration) {
        this._recordTelemetryEvent({
            eventType: 'tier2_deactivation',
            severity: 'info',
            component: 'tier2-diagnostics',
            durationMs: duration,
            metadata: {
                reason,
                trigger: this.activationTrigger,
                snapshotsCollected: this.snapshots.length
            }
        });
    }

    _recordTelemetryEvent(event) {
        try {
            const telemetryCollector = this.diagnosticsOwner.getTelemetryCollector();
            if (!telemetryCollector?.isActive) {
                return;
            }
            telemetryCollector.recordEvent(event);
        } catch (error) {
            this.diagnosticsOwner.recordError(error);
            this.logger.error?.(
                '[Tier2Diagnostics] Telemetry event recording failed',
                { source: 'telemetry', eventType: event.eventType },
                error
            );
        }
    }

    /**
     * Get current state
     */
    getState() {
        return {
            isActive: this.isActive,
            activationTime: this.activationTime,
            trigger: this.activationTrigger,
            snapshotsCollected: this.snapshots.length,
            activeDuration: this.isActive ? Date.now() - this.activationTime : 0
        };
    }

    /**
     * Get configuration
     */
    getConfig() {
        return this.config;
    }

    /**
     * Update configuration
     */
    updateConfig(newConfig) {
        this.config = { ...this.config, ...newConfig };
    }

    /**
     * Cleanup resources
     */
    destroy() {
        this.deactivate('destroy');
        this.snapshots = [];
    }
}

export default Tier2Diagnostics;

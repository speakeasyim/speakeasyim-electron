import {
  normalizeTelemetryEventDTO,
  normalizeTelemetrySessionEndDTO,
  normalizeTelemetrySessionStartDTO,
  normalizeTelemetrySnapshotDTO
} from '../../shared/telemetryDtoContract.mjs';

function isTelemetryDebugEnabled(debugEnabled) {
  return debugEnabled === true;
}

const TELEMETRY_ALLOWED_ENCODER_TYPES = new Set([
  'hardware',
  'software',
  'native-hardware',
  'native-software',
  'unknown'
]);

function normalizeCaptureResolution(value) {
  if (typeof value !== 'string') {
    return null;
  }

  const normalized = value.trim().toLowerCase();
  return /^\d{2,5}x\d{2,5}$/.test(normalized) ? normalized : null;
}

function normalizeCaptureFps(value) {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue) || numericValue < 1 || numericValue > 240) {
    return null;
  }
  return Math.round(numericValue);
}

function normalizeEncoderType(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return TELEMETRY_ALLOWED_ENCODER_TYPES.has(normalized) ? normalized : 'unknown';
}

function normalizeClientVersion(value) {
  if (typeof value !== 'string') {
    return null;
  }

  const normalized = value.trim();
  return normalized ? normalized.slice(0, 64) : null;
}

function resolveNavigatorPlatform(runtimeNavigator) {
  if (runtimeNavigator?.userAgentData?.platform) {
    return runtimeNavigator.userAgentData.platform;
  }
  if (runtimeNavigator?.platform) {
    return runtimeNavigator.platform;
  }
  return '';
}

function detectPlatformFamily() {
  const runtimeNavigator = typeof navigator !== 'undefined' ? navigator : null;
  const platform = String(resolveNavigatorPlatform(runtimeNavigator)).toLowerCase();

  if (platform.includes('win')) return 'windows';
  if (platform.includes('mac')) return 'macos';
  if (platform.includes('linux')) return 'linux';
  return 'unknown';
}

/**
 * TelemetryCollector - Simple telemetry emitter for screen share diagnostics
 *
 * Just emits data over the WebSocket as it happens. No batching, no complex callbacks.
 */

export class TelemetryCollector {
  constructor(options) {
    if (!options || typeof options !== 'object') {
      throw new Error('TelemetryCollector requires an options object');
    }
    if (!options.socket || typeof options.socket.send !== 'function') {
      throw new Error('TelemetryCollector requires options.socket');
    }
    const webSocketOpenState = Number(options.webSocketOpenState);
    if (!Number.isFinite(webSocketOpenState)) {
      throw new Error('TelemetryCollector requires options.webSocketOpenState');
    }

    this.socket = options.socket;
    this.webSocketOpenState = webSocketOpenState;
    this.debugEnabled = options.debugEnabled === true;
    this.clientVersion = normalizeClientVersion(options.clientVersion);
    this.electronBridge = options.electronBridge ?? null;
    this.sessionId = null;
    this.isActive = false;
    this.sequenceNumber = 0;
    this._emitEnvelope = { event: '', data: null };
    this._diagnosticsCleanupFunctions = [];
  }

  /**
   * Send a message over the socket (fire and forget)
   */
  _emit(event, data) {
    if (!this.socket || this.socket.readyState !== this.webSocketOpenState) {
      if (isTelemetryDebugEnabled(this.debugEnabled)) {
        console.warn('[TelemetryCollector] Socket not ready, dropping:', event, 'readyState:', this.socket?.readyState, '(expected:', this.webSocketOpenState, ')');
      }
      return false;
    }

    const envelope = this._emitEnvelope;
    envelope.event = event;
    envelope.data = data;

    try {
      this.socket.send(JSON.stringify(envelope));
      return true;
    } catch (err) {
      if (isTelemetryDebugEnabled(this.debugEnabled)) {
        console.error('[TelemetryCollector] Failed to send:', event, err);
      }
      return false;
    } finally {
      envelope.event = '';
      envelope.data = null;
    }
  }

  /**
   * Start a telemetry session when screen sharing begins
   */
  startSession({ captureResolution, captureFps, encoderType }) {
    if (this.isActive) {
      if (isTelemetryDebugEnabled(this.debugEnabled)) {
        console.warn('[TelemetryCollector] Session already active');
      }
      return;
    }

    // Generate a proper UUID for the session ID (required by database schema)
    this.sessionId = crypto.randomUUID();
    this.isActive = true;
    this.sequenceNumber = 0;

    const clientInfo = this._collectSessionMetadata();

    this._emit('telemetrySessionStart', normalizeTelemetrySessionStartDTO({
      sessionId: this.sessionId,
      captureResolution: normalizeCaptureResolution(captureResolution),
      captureFps: normalizeCaptureFps(captureFps),
      encoderType: normalizeEncoderType(encoderType),
      ...clientInfo
    }));

    this._setupDiagnosticsListeners();

    return this.sessionId;
  }

  /**
   * Setup IPC listeners to forward diagnostic events to telemetry
   */
  _setupDiagnosticsListeners() {
    // Clean up any existing listeners first
    this._cleanupDiagnosticsListeners();

    if (!this.electronBridge) return;

    // Listen for heartbeats and record as snapshots
    if (this.electronBridge.onDiagnosticsHeartbeat) {
      const heartbeatCleanup = this.electronBridge.onDiagnosticsHeartbeat((heartbeat) => {
        if (this.isActive) {
          // Convert heartbeat to snapshot format
          const snapshot = {
            component: heartbeat.component,
            frameIntervalAvgMs: heartbeat.metrics?.avgFrameCaptureMs,
            tsfnQueueDepth: heartbeat.metrics?.tsfnQueueDepth,
            fragmentRate: heartbeat.metrics?.fragmentRate,
            cpuPercent: heartbeat.metrics?.cpuUsagePercent,
            healthScore: this._calculateHealthScore(heartbeat)
          };
          this.recordSnapshot(snapshot);
        }
      });
      this._diagnosticsCleanupFunctions.push(heartbeatCleanup);
    }

    // Listen for gap events and record as telemetry events
    if (this.electronBridge.onDiagnosticsGap) {
      const gapCleanup = this.electronBridge.onDiagnosticsGap((gap) => {
        if (this.isActive) {
          this.recordEvent({
            eventType: 'fragment_gap',
            severity: 'warning',
            component: gap.component,
            durationMs: gap.duration || gap.lastFragmentAge,
            metadata: gap
          });
        }
      });
      this._diagnosticsCleanupFunctions.push(gapCleanup);
    }

    // Listen for stall events and record as telemetry events
    if (this.electronBridge.onDiagnosticsStall) {
      const stallCleanup = this.electronBridge.onDiagnosticsStall((stall) => {
        if (this.isActive) {
          this.recordEvent({
            eventType: 'hitch',
            severity: 'critical',
            component: stall.component,
            durationMs: stall.duration || stall.lastFragmentAge,
            metadata: stall
          });
        }
      });
      this._diagnosticsCleanupFunctions.push(stallCleanup);
    }
  }

  /**
   * Clean up telemetry IPC listeners
   */
  _cleanupDiagnosticsListeners() {
    this._diagnosticsCleanupFunctions.forEach(cleanup => {
      if (typeof cleanup === 'function') {
        cleanup();
      }
    });
    this._diagnosticsCleanupFunctions = [];
  }

  /**
   * Calculate a simple health score from heartbeat metrics
   * @param {Object} heartbeat
   * @returns {number} Health score 0-100
   */
  _calculateHealthScore(heartbeat) {
    let score = 100;

    // Penalize based on status
    if (heartbeat.status === 'stall') {
      score -= 40;
    } else if (heartbeat.status === 'gap') {
      score -= 20;
    }

    // Penalize high TSFN queue depth (max 512)
    const tsfnDepth = heartbeat.metrics?.tsfnQueueDepth || 0;
    if (tsfnDepth > 480) {
      score -= 30;  // Critical
    } else if (tsfnDepth > 384) {
      score -= 15;  // Warning
    }

    // Penalize stale fragments
    const fragmentAge = heartbeat.lastFragmentAge || 0;
    if (fragmentAge > 500) {
      score -= 20;
    } else if (fragmentAge > 250) {
      score -= 10;
    }

    return Math.max(0, score);
  }

  /**
   * Record a snapshot of current metrics
   */
  recordSnapshot(metrics) {
    if (!this.isActive) return;
    if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) {
      throw new Error('TelemetryCollector.recordSnapshot requires metrics');
    }
    for (const reservedField of ['sessionId', 'sequence']) {
      if (Object.prototype.hasOwnProperty.call(metrics, reservedField)) {
        throw new Error(`TelemetryCollector.recordSnapshot metrics cannot set ${reservedField}`);
      }
    }

    this._emit('telemetrySnapshot', normalizeTelemetrySnapshotDTO({
      ...metrics,
      sessionId: this.sessionId,
      sequence: this.sequenceNumber++
    }));
  }

  /**
   * Record a specific event (hitch, error, etc.)
   */
  recordEvent(eventData) {
    if (!this.isActive) return;

    this._emit('telemetryEvent', normalizeTelemetryEventDTO({
      ...eventData,
      sessionId: this.sessionId,
      component: eventData.component || 'producer'
    }));
  }

  /**
   * End the telemetry session
   */
  endSession(status = 'ended') {
    if (!this.isActive) return;

    this._cleanupDiagnosticsListeners();

    this._emit('telemetrySessionEnd', normalizeTelemetrySessionEndDTO({
      sessionId: this.sessionId,
      status
    }));

    this.isActive = false;
    this.sessionId = null;
  }

  expireSession() {
    if (!this.isActive) return false;
    this._cleanupDiagnosticsListeners();
    this.isActive = false;
    this.sessionId = null;
    return true;
  }

  /**
   * Collect client environment information
   */
  _collectSessionMetadata() {
    return {
      clientVersion: this.clientVersion,
      osPlatform: detectPlatformFamily()
    };
  }
}

export default TelemetryCollector;

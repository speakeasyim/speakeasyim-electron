/**
 * HeartbeatMonitor - Health pulse generation with gap/stall detection
 *
 * Generates periodic health pulses with customizable metrics collection.
 * Detects gaps (no data received) and stalls (extended gaps).
 * Stores history in a ring buffer for analysis.
 */

const { RingBuffer } = require('./RingBuffer');

class HeartbeatMonitor {
  /**
   * @param {string} name - Component identifier
   * @param {Object} options - Configuration options
   * @param {number} options.gapThreshold - Gap warning threshold (ms), default 500
   * @param {number} options.stallThreshold - Stall critical threshold (ms), default 750
   * @param {number} options.interval - Heartbeat interval (ms), default 1000
   * @param {number} options.bufferSize - Ring buffer size, default 300 (~5 min at 1/sec)
   * @param {Function} options.collectMetrics - Custom metrics collector function
   */
  constructor(name, options = {}) {
    this.name = name;
    this.seq = 0;
    this.lastFragmentTime = Date.now();
    this.startTime = Date.now();

    // Configuration
    this.gapThreshold = options.gapThreshold ?? 500;
    this.stallThreshold = options.stallThreshold ?? 750;
    this.heartbeatInterval = options.interval ?? 1000;

    this.ringBuffer = new RingBuffer(options.bufferSize ?? 300);

    // Custom metrics collector
    this.collectMetrics = options.collectMetrics ?? (() => ({}));

    // Callbacks - set by consumer
    this.onHeartbeat = null;  // Called on each pulse
    this.onGap = null;        // Called when gap detected (< stallThreshold)
    this.onStall = null;      // Called when stall detected (>= stallThreshold)

    // Internal state
    this.heartbeatTimer = null;
    this.isRunning = false;
    this.gapCount = 0;
    this.stallCount = 0;
  }

  /**
   * Generate a heartbeat pulse
   * @returns {Object} Health data
   */
  pulse() {
    const now = Date.now();
    const lastFragmentAge = now - this.lastFragmentTime;

    // Collect component-specific metrics
    const metrics = this.collectMetrics() || {};

    // Build health object
    const health = {
      component: this.name,
      seq: this.seq++,
      timestamp: now,
      uptime: now - this.startTime,
      lastFragmentAge,
      metrics,
      // Include memory usage if available (Node.js environments)
      memoryUsage: typeof process !== 'undefined' && process.memoryUsage
        ? process.memoryUsage()
        : null
    };

    // Store in history
    this.ringBuffer.push(health);

    // Detect issues
    if (lastFragmentAge >= this.stallThreshold) {
      this.stallCount++;
      health.status = 'stall';
      this.onStall?.(health);
    } else if (lastFragmentAge >= this.gapThreshold) {
      this.gapCount++;
      health.status = 'gap';
      this.onGap?.(health);
    } else {
      health.status = 'ok';
    }

    return health;
  }

  /**
   * Record a fragment/data receipt
   * Call this when data is received to track freshness
   */
  recordFragment() {
    this.lastFragmentTime = Date.now();
  }

  /**
   * Start automatic heartbeat generation
   */
  startHeartbeat() {
    if (this.heartbeatTimer) return;

    this.isRunning = true;
    this.heartbeatTimer = setInterval(() => {
      const health = this.pulse();
      this.onHeartbeat?.(health);
    }, this.heartbeatInterval);
  }

  /**
   * Stop automatic heartbeat generation
   */
  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.isRunning = false;
  }

  getHistory(durationMs = 5000) {
    return this.ringBuffer.filterByTime(durationMs);
  }

  /**
   * Get the most recent n health entries
   * @param {number} n
   * @returns {Array}
   */
  getRecent(n = 10) {
    return this.ringBuffer.getLatest(n);
  }

  /**
   * Get the latest health pulse
   * @returns {Object|null}
   */
  getLatest() {
    return this.ringBuffer.peek();
  }

  /**
   * Get aggregate statistics
   * @returns {Object}
   */
  getStats() {
    const history = this.ringBuffer.toArray();
    if (history.length === 0) {
      return {
        pulseCount: 0,
        gapCount: this.gapCount,
        stallCount: this.stallCount,
        avgFragmentAge: 0,
        maxFragmentAge: 0,
        uptime: Date.now() - this.startTime
      };
    }

    const fragmentAges = history.map(h => h.lastFragmentAge);
    const avgAge = fragmentAges.reduce((a, b) => a + b, 0) / fragmentAges.length;
    const maxAge = Math.max(...fragmentAges);

    return {
      pulseCount: this.seq,
      gapCount: this.gapCount,
      stallCount: this.stallCount,
      avgFragmentAge: Math.round(avgAge),
      maxFragmentAge: maxAge,
      uptime: Date.now() - this.startTime,
      historySize: history.length
    };
  }

  /**
   * Reset counters and history
   */
  reset() {
    this.seq = 0;
    this.gapCount = 0;
    this.stallCount = 0;
    this.lastFragmentTime = Date.now();
    this.startTime = Date.now();
    this.ringBuffer.clear();
  }

  /**
   * Update configuration
   * @param {Object} options
   */
  configure(options) {
    if (options.gapThreshold !== undefined) {
      this.gapThreshold = options.gapThreshold;
    }
    if (options.stallThreshold !== undefined) {
      this.stallThreshold = options.stallThreshold;
    }
    if (options.interval !== undefined) {
      this.heartbeatInterval = options.interval;
      // Restart timer if running
      if (this.isRunning) {
        this.stopHeartbeat();
        this.startHeartbeat();
      }
    }
    if (options.collectMetrics !== undefined) {
      this.collectMetrics = options.collectMetrics;
    }
  }

  /**
   * Cleanup resources
   */
  destroy() {
    this.stopHeartbeat();
    this.onHeartbeat = null;
    this.onGap = null;
    this.onStall = null;
    this.ringBuffer.clear();
  }
}

module.exports = { HeartbeatMonitor };

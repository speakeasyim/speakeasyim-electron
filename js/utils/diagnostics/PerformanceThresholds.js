/**
 * PerformanceThresholds - Centralized threshold management for diagnostics
 *
 * Provides configurable thresholds for monitoring metrics, with methods
 * to evaluate status levels and calculate health scores.
 *
 * IMPORTANT: TSFN queue sized for 120fps support (512 items)
 * At 120fps + audio (~163 packets/sec), 512 gives ~3 seconds buffer
 */

/**
 * Default performance thresholds
 * Each metric has target, warning, and critical levels
 */
const DEFAULT_THRESHOLDS = {
  // Timing (milliseconds)
  frameInterval: { target: 8, warning: 12, critical: 20 },        // 120fps baseline (8.33ms)
  encodeLatency: { target: 5, warning: 8, critical: 15 },         // Tighter for 120fps
  fragmentDelivery: { target: 30, warning: 60, critical: 100 },
  ipcBridgeLatency: { target: 5, warning: 10, critical: 25 },
  endToEndLatency: { target: 200, warning: 400, critical: 800 },
  keyframeInterval: { target: 2000, warning: 3000, critical: 5000 },

  tsfnQueue: { target: 128, warning: 384, critical: 480 },        // Max: 512
  bufferedAmount: { target: 524288, warning: 1048576, critical: 2097152 }, // Bytes
  decoderQueue: { target: 3, warning: 10, critical: 20 },
  fragmentQueue: { target: 50, warning: 100, critical: 200 },

  // Resource Usage (%)
  cpuUsage: { target: 50, warning: 70, critical: 85 },
  memoryUsage: { target: 60, warning: 75, critical: 90 },
  gpuUsage: { target: 60, warning: 80, critical: 95 },
  workerCpu: { target: 60, warning: 80, critical: 90 },

  // Network Quality
  packetLoss: { target: 0, warning: 0.5, critical: 2 },            // %
  rtt: { target: 50, warning: 150, critical: 300 },                // ms
  jitter: { target: 10, warning: 30, critical: 50 },               // ms
  bandwidth: { target: 10, warning: 5, critical: 2 }               // Mbps available (lower is worse)
};

/**
 * Status levels returned by evaluate()
 */
const STATUS = {
  OK: 'ok',
  WARNING: 'warning',
  CRITICAL: 'critical',
  UNKNOWN: 'unknown'
};

class PerformanceThresholds {
  /**
   * @param {Object} customThresholds - Override default thresholds
   */
  constructor(customThresholds = {}) {
    this.thresholds = { ...DEFAULT_THRESHOLDS };

    // Deep merge custom thresholds
    for (const [metric, config] of Object.entries(customThresholds)) {
      if (this.thresholds[metric]) {
        this.thresholds[metric] = { ...this.thresholds[metric], ...config };
      } else {
        this.thresholds[metric] = config;
      }
    }
  }

  /**
   * Evaluate a metric value against its thresholds
   * @param {string} metric - Metric name
   * @param {number} value - Current value
   * @returns {string} - 'ok', 'warning', 'critical', or 'unknown'
   */
  evaluate(metric, value) {
    const threshold = this.thresholds[metric];
    if (!threshold) return STATUS.UNKNOWN;

    // Handle inverted metrics (where lower is worse, like bandwidth)
    const isInverted = metric === 'bandwidth';

    if (isInverted) {
      if (value <= threshold.critical) return STATUS.CRITICAL;
      if (value <= threshold.warning) return STATUS.WARNING;
      return STATUS.OK;
    }

    if (value >= threshold.critical) return STATUS.CRITICAL;
    if (value >= threshold.warning) return STATUS.WARNING;
    return STATUS.OK;
  }

  /**
   * Get threshold configuration for a metric
   * @param {string} metric
   * @returns {Object|null}
   */
  getThreshold(metric) {
    return this.thresholds[metric] || null;
  }

  /**
   * Update threshold for a specific metric
   * @param {string} metric
   * @param {Object} config - { target, warning, critical }
   */
  setThreshold(metric, config) {
    this.thresholds[metric] = { ...this.thresholds[metric], ...config };
  }

  /**
   * Check if all metrics are healthy (no critical issues)
   * @param {Object} metrics - Map of metric names to values
   * @returns {boolean}
   */
  isHealthy(metrics) {
    for (const [metric, value] of Object.entries(metrics)) {
      if (this.evaluate(metric, value) === STATUS.CRITICAL) {
        return false;
      }
    }
    return true;
  }

  /**
   * Calculate a composite health score (0-100)
   * Deliberately NOT normalized by metric count: the sole caller
   * (capture-utility-process.js) always evaluates the same small, fixed
   * metric set, and downstream consumers (tier2.js/Tier2Diagnostics
   * `triggers.healthScore: 50`) compare the raw score against an absolute
   * band. Normalizing would soften an all-critical reading to ~70 and
   * silently suppress that escalation trigger.
   * @param {Object} metrics - Map of metric names to values
   * @returns {number}
   */
  getHealthScore(metrics) {
    let score = 100;

    for (const [metric, value] of Object.entries(metrics)) {
      const threshold = this.thresholds[metric];
      if (!threshold) continue;

      const status = this.evaluate(metric, value);

      if (status === STATUS.CRITICAL) {
        score -= 30;
      } else if (status === STATUS.WARNING) {
        score -= 10;
      }
    }

    return Math.max(0, Math.round(score));
  }

  /**
   * Get all metrics in warning or critical state
   * @param {Object} metrics - Map of metric names to values
   * @returns {Array} - Array of { metric, value, status, threshold }
   */
  getIssues(metrics) {
    const issues = [];

    for (const [metric, value] of Object.entries(metrics)) {
      const status = this.evaluate(metric, value);
      if (status === STATUS.WARNING || status === STATUS.CRITICAL) {
        issues.push({
          metric,
          value,
          status,
          threshold: this.thresholds[metric]
        });
      }
    }

    return issues.sort((a, b) => {
      // Sort critical issues first
      if (a.status === STATUS.CRITICAL && b.status !== STATUS.CRITICAL) return -1;
      if (a.status !== STATUS.CRITICAL && b.status === STATUS.CRITICAL) return 1;
      return 0;
    });
  }

  /**
   * Calculate percentage of threshold used
   * @param {string} metric
   * @param {number} value
   * @returns {number} - Percentage (0-100+)
   */
  getUsagePercent(metric, value) {
    const threshold = this.thresholds[metric];
    if (!threshold || !threshold.critical) return 0;

    const isInverted = metric === 'bandwidth';
    if (isInverted) {
      // For inverted metrics, lower value = higher usage
      return Math.round((threshold.critical / Math.max(value, 0.1)) * 100);
    }

    return Math.round((value / threshold.critical) * 100);
  }
}

module.exports = {
  PerformanceThresholds,
  DEFAULT_THRESHOLDS,
  STATUS
};

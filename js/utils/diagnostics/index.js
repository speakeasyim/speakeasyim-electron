/**
 * Diagnostics Utilities
 *
 * Core components for stream health monitoring and hitch detection.
 */

const { RingBuffer } = require('./RingBuffer');
const { RateCounter } = require('./RateCounter');
const { PerformanceThresholds, DEFAULT_THRESHOLDS, STATUS } = require('./PerformanceThresholds');
const { HeartbeatMonitor } = require('./HeartbeatMonitor');
const { FragmentSequencer } = require('./FragmentSequencer');

module.exports = {
  // Core data structures
  RingBuffer,
  RateCounter,

  // Monitoring
  HeartbeatMonitor,
  FragmentSequencer,

  // Configuration
  PerformanceThresholds,
  DEFAULT_THRESHOLDS,
  STATUS
};

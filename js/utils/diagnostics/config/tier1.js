/**
 * Tier 1 Configuration - Always-On Lightweight Monitoring
 *
 * Target overhead: < 1% CPU, ~500KB memory per component
 * Purpose: Continuous baseline monitoring and early issue detection
 */

module.exports = {
  enabled: true,

  // Heartbeat configuration
  interval: 1000,        // 1 second between heartbeats
  bufferSize: 300,       // ~5 minutes of history at 1/sec

  // Gap/stall detection thresholds (milliseconds) - tighter for 120fps
  gapThreshold: 100,     // Warning: no data for 100ms (~12 frames at 120fps)
  stallThreshold: 250,   // Critical: no data for 250ms (~30 frames at 120fps)

  // Metrics to collect on each heartbeat
  metrics: [
    'heartbeat.seq',
    'heartbeat.lastFragmentAge',
    'queue.tsfnDepth',
    'queue.bufferedAmount',
    'transport.rtt',
    'system.cpu'
  ],

  // Threshold triggers for Tier 2 activation
  thresholds: {
    fragmentAge: 100,       // ms - tighter for 120fps
    tsfnQueue: 384,         // 75% of 512
    bufferedAmount: 1048576, // 1MB
    rtt: 100,               // ms - tighter for low-latency
    cpu: 70                 // %
  },

  // Storage configuration
  storage: 'ringbuffer',   // 'ringbuffer' | 'file' | 'remote'
  retentionMs: 300000      // 5 minutes
};

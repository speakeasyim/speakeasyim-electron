/**
 * Tier 2 Configuration - Triggered Deep Diagnostics
 *
 * Target overhead: 2-5% CPU when active
 * Purpose: Detailed pipeline analysis when issues are detected
 * Activation: Automatic (via triggers) or manual (admin command)
 */

module.exports = {
  enabled: true,

  // Auto-activation settings
  autoTrigger: true,       // Enable automatic Tier 2 activation
  maxDuration: 60000,      // Maximum active time: 60 seconds
  cooldownMs: 60000,       // Minimum time between activations

  // Conditions that trigger Tier 2 activation (tuned for 120fps)
  triggers: {
    fragmentGap: 250,        // No fragment for 250ms (~30 frames at 120fps)
    tsfnQueue: 448,          // 87.5% of 512 (near overflow)
    bufferedAmount: 2097152, // DataChannel buffer > 2MB
    cpuPercent: 85,          // System CPU > 85%
    decoderQueue: 15,        // Decoder queue backing up
    consecutiveGaps: 3,      // 3 gaps within 30 seconds
    healthScore: 50          // Health score drops below 50
  },

  // Enhanced metrics to collect when active
  metrics: [
    // Timing breakdown
    'encode.latency',
    'decode.latency',
    'bridge.latency',
    'delivery.latency',

    // Queue depths
    'queue.tsfnDepth',
    'queue.decoderQueue',
    'queue.fragmentQueue',
    'queue.bufferedAmount',

    // Network quality
    'transport.rtt',
    'transport.packetLoss',
    'transport.jitter',

    // System resources
    'system.cpu',
    'system.memory',
    'system.gpu',

    // Sequence tracking
    'sequence.gaps',
    'sequence.dropped'
  ],

  // Snapshot configuration
  snapshotInterval: 5000,  // Collect snapshot every 5 seconds
  snapshotDepth: 12,       // Keep last 12 snapshots (1 minute)

  // Storage configuration
  storage: 'ringbuffer',
  persistToServer: true,   // Send snapshots to server telemetry DB
  retentionMs: 600000      // 10 minutes
};

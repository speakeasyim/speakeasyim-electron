/**
 * FragmentSequencer - Sequence tracking and gap detection
 *
 * Wraps fragments with a 4-byte sequence header for tracking.
 * Detects gaps (missing fragments) and provides statistics.
 */

class FragmentSequencer {
  constructor() {
    this.nextSequencePerProducer = new Map();
    this.gapHistory = [];
    this.lastSequencePerProducer = new Map();

    // Callback for gap detection
    this.onGapDetected = null;

    // Stats
    this.totalWrapped = 0;
    this.totalUnwrapped = 0;
  }

  /**
   * Wrap a fragment with a 4-byte sequence header (little-endian)
   * @param {ArrayBuffer|Uint8Array} fragment - Fragment data
   * @param {string} producerId - Producer identifier
   * @returns {Object} - { data: Uint8Array, seq: number, producerId, timestamp }
   */
  wrapFragment(fragment, producerId = 'default') {
    // Create 4-byte header with sequence number
    const header = new ArrayBuffer(4);
    const view = new DataView(header);
    const sequenceNumber = this.nextSequencePerProducer.get(producerId) ?? 0;
    view.setUint32(0, sequenceNumber, true); // little-endian

    // Combine header + fragment
    const fragmentData = fragment instanceof Uint8Array
      ? fragment
      : new Uint8Array(fragment);

    const wrapped = new Uint8Array(4 + fragmentData.byteLength);
    wrapped.set(new Uint8Array(header), 0);
    wrapped.set(fragmentData, 4);

    const result = {
      data: wrapped,
      seq: sequenceNumber,
      producerId,
      timestamp: Date.now()
    };

    this.nextSequencePerProducer.set(producerId, (sequenceNumber + 1) >>> 0);
    this.totalWrapped++;

    return result;
  }

  /**
   * Unwrap a fragment and check for sequence gaps
   * @param {Uint8Array} data - Wrapped fragment data
   * @param {string} producerId - Producer identifier
   * @returns {Object} - { seq, fragment, hasGap, gap? }
   */
  unwrapFragment(data, producerId = 'default') {
    if (data.byteLength < 4) {
      throw new Error('Fragment too small to contain sequence header');
    }

    // Extract sequence number from header
    const view = new DataView(data.buffer, data.byteOffset, 4);
    const seq = view.getUint32(0, true); // little-endian

    // Extract fragment data (after 4-byte header)
    const fragment = data.slice(4);

    // Check for sequence gaps
    const lastSeq = this.lastSequencePerProducer.get(producerId);
    let hasGap = false;
    let gap = null;

    const expectedSequence = lastSeq === undefined ? null : (lastSeq + 1) >>> 0;
    if (expectedSequence !== null && seq !== expectedSequence) {
      // Gap detected
      hasGap = true;
      gap = {
        producerId,
        expected: expectedSequence,
        received: seq,
        dropped: seq - lastSeq - 1,
        timestamp: Date.now()
      };

      this.gapHistory.push(gap);

      // Trigger callback
      try {
        this.onGapDetected?.(gap);
      } catch (err) {
        // Don't let callback errors break unwrapping
      }
    }

    // Update last seen sequence
    this.lastSequencePerProducer.set(producerId, seq);
    this.totalUnwrapped++;

    return { seq, fragment, hasGap, gap };
  }

  /**
   * Get gap statistics for a time window
   * @param {number} windowMs - Time window (default 5 minutes)
   * @returns {Object}
   */
  getGapStats(windowMs = 300000) {
    const cutoff = Date.now() - windowMs;
    const recentGaps = [];
    const gapsPerProducer = {};
    let totalGaps = 0;
    let totalDropped = 0;

    for (let i = this.gapHistory.length - 1; i >= 0; i--) {
      const gap = this.gapHistory[i];
      if (gap.timestamp <= cutoff) {
        break;
      }

      const dropped = gap.dropped;
      totalGaps++;
      totalDropped += dropped;
      gapsPerProducer[gap.producerId] = (gapsPerProducer[gap.producerId] || 0) + dropped;

      if (recentGaps.length < 10) {
        recentGaps.push(gap);
      }
    }

    recentGaps.reverse();

    return {
      totalGaps,
      totalDropped,
      gapsPerProducer,
      recentGaps
    };
  }

  /**
   * Get overall statistics
   * @returns {Object}
   */
  getStats() {
    return {
      nextSequenceByProducer: Object.fromEntries(
        [...this.nextSequencePerProducer.entries()].sort(([left], [right]) => left.localeCompare(right))
      ),
      totalWrapped: this.totalWrapped,
      totalUnwrapped: this.totalUnwrapped,
      producerCount: this.lastSequencePerProducer.size,
      ...this.getGapStats()
    };
  }

  /**
   * Reset tracking for a specific producer
   * Call when a producer restarts to avoid false gap detection
   * @param {string} producerId
   */
  resetProducer(producerId) {
    this.nextSequencePerProducer.delete(producerId);
    this.lastSequencePerProducer.delete(producerId);
  }

  /**
   * Reset all state
   */
  reset() {
    this.nextSequencePerProducer.clear();
    this.gapHistory = [];
    this.lastSequencePerProducer.clear();
    this.totalWrapped = 0;
    this.totalUnwrapped = 0;
  }

   pruneHistory(maxAgeMs = 3600000) {
    const cutoff = Date.now() - maxAgeMs;
    this.gapHistory = this.gapHistory.filter(g => g.timestamp > cutoff);
  }

  /**
   * Check if sequence tracking is healthy (no recent gaps)
   * @param {number} windowMs - Time window to check
   * @returns {boolean}
   */
  isHealthy(windowMs = 60000) {
    const stats = this.getGapStats(windowMs);
    return stats.totalGaps === 0;
  }

  /**
   * Get the expected next sequence number for a producer
   * @param {string} producerId
   * @returns {number|null}
   */
  getExpectedSequence(producerId = 'default') {
    const lastSeq = this.lastSequencePerProducer.get(producerId);
    return lastSeq !== undefined ? (lastSeq + 1) >>> 0 : null;
  }
}

module.exports = { FragmentSequencer };

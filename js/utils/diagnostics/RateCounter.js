/**
 * RateCounter - Calculates event rate using a sliding time window
 *
 * Tracks event timestamps within a configurable window and provides
 * the rate of events per second.
 */
class RateCounter {
  /**
   * @param {number} windowMs - Time window in milliseconds (default 1 second)
   */
  constructor(windowMs = 1000) {
    this.windowMs = windowMs;
    this.events = [];
    this.startIndex = 0;
  }

  /**
   * Record an event occurrence
   */
  increment() {
    this.events.push(Date.now());
    this._prune();
  }

  /**
   * Get the current rate of events per second
   * @returns {number}
   */
  getRate() {
    this._prune();
    // Convert to events per second
    return ((this.events.length - this.startIndex) / this.windowMs) * 1000;
  }

  /**
   * Get the count of events in the current window
   * @returns {number}
   */
  getCount() {
    this._prune();
    return this.events.length - this.startIndex;
  }

  /**
   * Reset the counter
   */
  reset() {
    this.events = [];
    this.startIndex = 0;
  }

  /**
   * Remove events older than the window
   * @private
   */
  _prune() {
    const cutoff = Date.now() - this.windowMs;
    while (this.startIndex < this.events.length && this.events[this.startIndex] < cutoff) {
      this.startIndex++;
    }

    if (this.startIndex === 0) {
      return;
    }

    if (this.startIndex === this.events.length) {
      this.events = [];
      this.startIndex = 0;
      return;
    }

    if (this.startIndex >= 128 && this.startIndex * 2 >= this.events.length) {
      this.events = this.events.slice(this.startIndex);
      this.startIndex = 0;
    }
  }

  /**
   * Change the window size
   * @param {number} windowMs
   */
  setWindow(windowMs) {
    this.windowMs = windowMs;
    this._prune();
  }
}

module.exports = { RateCounter };

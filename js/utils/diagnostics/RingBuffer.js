/**
 * RingBuffer - Fixed-size circular buffer for metrics storage
 *
 * Provides O(1) insertion and automatic eviction of oldest entries
 * when capacity is reached. Used for storing recent metrics history
 * without unbounded memory growth.
 */
class RingBuffer {
  /**
   * @param {number} maxSize - Maximum number of entries to store
   */
  constructor(maxSize = 1000) {
    this.buffer = new Array(maxSize);
    this.maxSize = maxSize;
    this.head = 0;  // Index of oldest entry
    this.tail = 0;  // Index where next entry will be written
    this.size = 0;  // Current number of entries
  }

  /**
   * Add an item to the buffer
   * @param {*} item - Item to add
   */
  push(item) {
    this.buffer[this.tail] = item;
    this.tail = (this.tail + 1) % this.maxSize;

    if (this.size < this.maxSize) {
      this.size++;
    } else {
      // Buffer is full, advance head to drop oldest
      this.head = (this.head + 1) % this.maxSize;
    }
  }

  /**
   * Get all items as an array (oldest to newest)
   * @returns {Array}
   */
  toArray() {
    const result = [];
    let idx = this.head;
    for (let i = 0; i < this.size; i++) {
      result.push(this.buffer[idx]);
      idx = (idx + 1) % this.maxSize;
    }
    return result;
  }

  /**
   * Get the most recent n items
   * @param {number} n - Number of items to return
   * @returns {Array}
   */
  getLatest(n = 10) {
    const all = this.toArray();
    return all.slice(-Math.min(n, all.length));
  }

  /**
   * Get items newer than a timestamp
   * Assumes items have a 'timestamp' property
   * @param {number} cutoffMs - Milliseconds ago from now
   * @returns {Array}
   */
  filterByTime(cutoffMs) {
    const cutoff = Date.now() - cutoffMs;
    return this.toArray().filter(item =>
      item && typeof item.timestamp === 'number' && item.timestamp > cutoff
    );
  }

  /**
   * Get the most recent item
   * @returns {*|null}
   */
  peek() {
    if (this.size === 0) return null;
    const idx = (this.tail - 1 + this.maxSize) % this.maxSize;
    return this.buffer[idx];
  }

  /**
   * Clear all entries
   */
  clear() {
    this.head = 0;
    this.tail = 0;
    this.size = 0;
    // Don't reallocate buffer, just reset pointers
  }

  /**
   * Current number of entries
   * @returns {number}
   */
  get length() {
    return this.size;
  }

  /**
   * Maximum capacity
   * @returns {number}
   */
  get capacity() {
    return this.maxSize;
  }

  /**
   * Whether buffer is at capacity
   * @returns {boolean}
   */
  get isFull() {
    return this.size === this.maxSize;
  }
}

module.exports = { RingBuffer };

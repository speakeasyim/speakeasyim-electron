import { isExpectedPreconditionError } from '../../shared/preconditionErrorCodes.js';

/**
 * AttachmentBlobCache - Caches blob URLs for authenticated attachment previews.
 * Prevents duplicate downloads/decrypts when scrolling chat and provides proper cleanup.
 * Supports LRU room-aware eviction to bound memory across room switches.
 */
export class AttachmentBlobCache {
  constructor({
    logger,
    maxRooms = 5,
    maxEntries = 128,
    maxBytes = 128 * 1024 * 1024,
    maxEntryBytes = 32 * 1024 * 1024
  } = {}) {
    this.logger = logger || console;
    // Map: attachment cache key -> blob URL
    this.urlToBlobUrl = new Map();
    // Map: attachment cache key -> 'room' | 'global'
    this._urlScopes = new Map();
    // Map: attachment cache key -> Promise<blobUrl> (for in-flight deduplication)
    this.pendingRequests = new Map();
    this._entryBytes = new Map();
    this._blobs = new Map();
    this._totalBytes = 0;
    // LRU room tracking
    this._roomUrls = new Map();    // roomId -> Set<downloadUrl>
    this._roomOrder = [];          // LRU order (oldest first)
    this._maxRooms = maxRooms;
    this._maxEntries = maxEntries;
    this._maxBytes = maxBytes;
    this._maxEntryBytes = maxEntryBytes;
    for (const [name, value] of Object.entries({
      maxRooms,
      maxEntries,
      maxBytes,
      maxEntryBytes
    })) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error(`AttachmentBlobCache ${name} must be a positive safe integer`);
      }
    }
    this._activeRoomId = null;
    this._generation = 0; // Invalidation epoch for revokeAll
  }

  _summarizeDownloadUrl(downloadUrl) {
    return {
      hasDownloadUrl: typeof downloadUrl === 'string' && downloadUrl.length > 0,
      urlLength: typeof downloadUrl === 'string' ? downloadUrl.length : 0
    };
  }

  /**
   * Track a room as active. Moves it to the end of the LRU list.
   * Evicts the oldest room's blob URLs if over the limit.
   * @param {string} roomId
   */
  trackRoom(roomId) {
    if (!roomId) return;
    const id = String(roomId);
    this._activeRoomId = id;

    // Move to end of LRU order
    const idx = this._roomOrder.indexOf(id);
    if (idx >= 0) this._roomOrder.splice(idx, 1);
    this._roomOrder.push(id);

    // Ensure room has a URL set
    if (!this._roomUrls.has(id)) {
      this._roomUrls.set(id, new Set());
    }

    // Evict oldest rooms if over limit
    while (this._roomOrder.length > this._maxRooms) {
      const evictId = this._roomOrder.shift();
      this._evictRoom(evictId);
    }
  }

  _evictRoom(roomId) {
    const urls = this._roomUrls.get(roomId);
    if (!urls) return;
    let count = 0;
    for (const downloadUrl of urls) {
      const blobUrl = this.urlToBlobUrl.get(downloadUrl);
      if (blobUrl) {
        if (this._urlScopes.get(downloadUrl) === 'global') {
          continue;
        }
        try { URL.revokeObjectURL(blobUrl); } catch (_) {}
        this.urlToBlobUrl.delete(downloadUrl);
        this._urlScopes.delete(downloadUrl);
        this._removeEntryBytes(downloadUrl);
        count++;
      }
    }
    this._roomUrls.delete(roomId);
    if (count > 0) {
      this.logger.debug?.('[AttachmentBlobCache] Evicted room URLs', {
        hasRoomId: Boolean(roomId),
        urlCount: count
      });
    }
  }

  /**
   * Get cached blob URL or fetch and cache it.
   * Deduplicates concurrent requests for the same URL.
   * @param {string} downloadUrl - The authenticated download URL
   * @param {function} fetchFn - Async function that fetches and returns a Blob
   * @returns {Promise<string|null>} - Blob URL or null on failure
   */
  async getBlobUrl(downloadUrl, fetchFn, options = {}) {
    if (!downloadUrl) return null;
    const scopeKey = typeof options.scopeKey === 'string' ? options.scopeKey.trim() : '';
    if (!scopeKey) {
      throw new Error('AttachmentBlobCache getBlobUrl requires options.scopeKey');
    }
    if (typeof fetchFn !== 'function') {
      throw new Error('AttachmentBlobCache getBlobUrl requires fetchFn');
    }
    const cacheKey = `${scopeKey}\u0000${downloadUrl}`;
    const rethrowErrors = options?.rethrowErrors === true;
    const roomScoped = options?.roomScoped !== false;

    // Return cached blob URL if available
    if (this.urlToBlobUrl.has(cacheKey)) {
      this._touch(cacheKey);
      if (!roomScoped) {
        this._promoteToGlobalScope(cacheKey);
        return this.urlToBlobUrl.get(cacheKey);
      }

      // Re-associate room-scoped URL with current active room (may have been cached by another room)
      if (this._activeRoomId && this._urlScopes.get(cacheKey) !== 'global') {
        const set = this._roomUrls.get(this._activeRoomId);
        if (set) set.add(cacheKey);
      }
      return this.urlToBlobUrl.get(cacheKey);
    }

    // Check for in-flight request (deduplication)
    if (this.pendingRequests.has(cacheKey)) {
      this.logger.debug?.('[AttachmentBlobCache] Waiting for pending request', this._summarizeDownloadUrl(downloadUrl));
      return this.pendingRequests.get(cacheKey);
    }

    // Snapshot room and generation at request time (not completion time)
    const roomAtRequest = roomScoped ? this._activeRoomId : null;
    const generationAtRequest = this._generation;

    // Create new fetch promise
    const fetchPromise = this._fetchAndCache(cacheKey, downloadUrl, fetchFn, roomAtRequest, generationAtRequest, {
      rethrowErrors,
      roomScoped
    });
    this.pendingRequests.set(cacheKey, fetchPromise);

    try {
      const blobUrl = await fetchPromise;
      return blobUrl;
    } finally {
      this.pendingRequests.delete(cacheKey);
    }
  }

  /**
   * Internal: Fetch blob and cache the resulting blob URL
   * @param {string} downloadUrl
   * @param {function} fetchFn
   * @param {string|null} roomAtRequest - Room ID captured at request time
   * @param {number} generationAtRequest - Generation captured at request time
   */
  async _fetchAndCache(cacheKey, downloadUrl, fetchFn, roomAtRequest, generationAtRequest, options = {}) {
    try {
      const blob = await fetchFn(downloadUrl);
      if (!blob) {
        const error = new Error('Attachment blob fetch returned no blob');
        this.logger.warn?.('[AttachmentBlobCache] Fetch returned no blob', this._summarizeDownloadUrl(downloadUrl));
        if (options.rethrowErrors === true) {
          throw error;
        }
        return null;
      }
      const entryBytes = Number(blob.size);
      if (!Number.isSafeInteger(entryBytes) || entryBytes < 0) {
        throw new Error('Attachment blob has an invalid byte size');
      }
      if (entryBytes > this._maxEntryBytes) {
        const error = new Error(`Attachment blob exceeds the ${this._maxEntryBytes}-byte cache entry limit`);
        error.code = 'ATTACHMENT_BLOB_CACHE_ENTRY_TOO_LARGE';
        throw error;
      }
      const blobUrl = URL.createObjectURL(blob);
      // If revokeAll was called since this fetch started, discard the result
      if (generationAtRequest !== this._generation) {
        try { URL.revokeObjectURL(blobUrl); } catch (_) {}
        return null;
      }
      this.urlToBlobUrl.set(cacheKey, blobUrl);
      this._blobs.set(cacheKey, blob);
      this._urlScopes.set(cacheKey, options.roomScoped === false ? 'global' : 'room');
      this._entryBytes.set(cacheKey, entryBytes);
      this._totalBytes += entryBytes;
      // Track URL under the room that initiated the request (not current active)
      if (options.roomScoped !== false && roomAtRequest) {
        const set = this._roomUrls.get(roomAtRequest);
        if (set) {
          set.add(cacheKey);
        } else {
          // Room was evicted during fetch — revoke to prevent orphan cache entries
          try { URL.revokeObjectURL(blobUrl); } catch (_) {}
          this.urlToBlobUrl.delete(cacheKey);
          this._urlScopes.delete(cacheKey);
          this._removeEntryBytes(cacheKey);
          if (options.rethrowErrors === true) {
            throw new Error('Attachment blob cache room was evicted while fetching');
          }
          return null;
        }
      }
      this.logger.debug?.('[AttachmentBlobCache] Cached blob URL', {
        ...this._summarizeDownloadUrl(downloadUrl),
        hasBlobUrl: Boolean(blobUrl)
      });
      this._enforceBudget();
      if (!this.urlToBlobUrl.has(cacheKey)) {
        if (options.rethrowErrors === true) {
          throw new Error('Attachment blob cache entry was evicted by the cache budget');
        }
        return null;
      }
      return blobUrl;
    } catch (error) {
      const level = isExpectedPreconditionError(error) ? 'debug' : 'error';
      this.logger[level]?.('[AttachmentBlobCache] Fetch failed', this._summarizeDownloadUrl(downloadUrl), error);
      if (options.rethrowErrors === true) {
        throw error;
      }
      return null;
    }
  }

  /**
   * Check if URL is already cached (synchronous)
   * @param {string} downloadUrl
   * @returns {boolean}
   */
  has(downloadUrl, scopeKey) {
    return this.urlToBlobUrl.has(`${String(scopeKey || '').trim()}\u0000${downloadUrl}`);
  }

  /**
   * Get cached blob URL without fetching (synchronous)
   * @param {string} downloadUrl
   * @returns {string|null}
   */
  get(downloadUrl, scopeKey) {
    return this.urlToBlobUrl.get(`${String(scopeKey || '').trim()}\u0000${downloadUrl}`) || null;
  }

  getBlob(downloadUrl, scopeKey) {
    const cacheKey = `${String(scopeKey || '').trim()}\u0000${downloadUrl}`;
    const blob = this._blobs.get(cacheKey) ?? null;
    if (blob !== null) this._touch(cacheKey);
    return blob;
  }

  /**
   * Revoke and remove a single cached URL
   * @param {string} downloadUrl
   */
  revoke(downloadUrl, scopeKey) {
    const cacheKey = `${String(scopeKey || '').trim()}\u0000${downloadUrl}`;
    const blobUrl = this.urlToBlobUrl.get(cacheKey);
    if (blobUrl) {
      try {
        URL.revokeObjectURL(blobUrl);
        this.logger.debug?.('[AttachmentBlobCache] Revoked cached blob URL', this._summarizeDownloadUrl(downloadUrl));
      } catch (e) {
        this.logger.warn?.('[AttachmentBlobCache] Revoke failed:', e);
      }
      this.urlToBlobUrl.delete(cacheKey);
      this._urlScopes.delete(cacheKey);
      this._removeEntryBytes(cacheKey);
      this._removeFromRoomTracking(cacheKey);
    }
  }

  /**
   * Revoke all cached blob URLs (e.g., on disconnect)
   */
  revokeAll() {
    const count = this.urlToBlobUrl.size;
    for (const [downloadUrl, blobUrl] of this.urlToBlobUrl) {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch (e) {
        this.logger.warn?.('[AttachmentBlobCache] Revoke failed for cached blob URL', this._summarizeDownloadUrl(downloadUrl), e);
      }
    }
    this.urlToBlobUrl.clear();
    this._urlScopes.clear();
    this._entryBytes.clear();
    this._blobs.clear();
    this._totalBytes = 0;
    this.pendingRequests.clear();
    this._roomUrls.clear();
    this._roomOrder = [];
    this._activeRoomId = null;
    this._generation++; // Invalidate any in-flight fetches
    if (count > 0) {
      this.logger.debug?.('[AttachmentBlobCache] Revoked all URLs, count:', count);
    }
  }

  /**
   * Get cache statistics for debugging
   * @returns {{cachedCount: number, pendingCount: number, trackedRooms: number}}
   */
  getStats() {
    return {
      cachedCount: this.urlToBlobUrl.size,
      pendingCount: this.pendingRequests.size,
      trackedRooms: this._roomOrder.length,
      totalBytes: this._totalBytes,
      maxBytes: this._maxBytes,
      maxEntries: this._maxEntries
    };
  }

  _removeFromRoomTracking(downloadUrl) {
    for (const urls of this._roomUrls.values()) {
      urls.delete(downloadUrl);
    }
  }

  _promoteToGlobalScope(downloadUrl) {
    if (!this.urlToBlobUrl.has(downloadUrl)) {
      return;
    }
    this._urlScopes.set(downloadUrl, 'global');
    this._removeFromRoomTracking(downloadUrl);
  }

  _touch(cacheKey) {
    const blobUrl = this.urlToBlobUrl.get(cacheKey);
    if (!blobUrl) {
      return;
    }
    this.urlToBlobUrl.delete(cacheKey);
    this.urlToBlobUrl.set(cacheKey, blobUrl);
  }

  _removeEntryBytes(cacheKey) {
    this._blobs.delete(cacheKey);
    const bytes = Number(this._entryBytes.get(cacheKey) || 0);
    this._entryBytes.delete(cacheKey);
    this._totalBytes = Math.max(0, this._totalBytes - bytes);
  }

  _enforceBudget() {
    while (this.urlToBlobUrl.size > this._maxEntries || this._totalBytes > this._maxBytes) {
      const oldestKey = this.urlToBlobUrl.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const blobUrl = this.urlToBlobUrl.get(oldestKey);
      try { URL.revokeObjectURL(blobUrl); } catch (_) {}
      this.urlToBlobUrl.delete(oldestKey);
      this._urlScopes.delete(oldestKey);
      this._removeEntryBytes(oldestKey);
      this._removeFromRoomTracking(oldestKey);
    }
  }
}

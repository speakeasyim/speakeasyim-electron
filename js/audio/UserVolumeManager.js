export class UserVolumeManager {
    constructor(dependencies) {
        this.electron = dependencies.electron;
        this.logger = dependencies.logger;
        
        // In-memory cache for user volume settings
        this.volumeCache = new Map(); // `${serverProfileId}:${userId}` -> { serverProfileId, userId, volumeLevel, isMuted }
        this._volumeCacheLoaded = false;
        this._volumeCacheLoadPromise = null;
        
        this.logger.client.debug('[UserVolumeManager] Initialized');
    }
    
    async loadVolumeCache() {
        if (this._volumeCacheLoaded) {
            return this.volumeCache;
        }

        if (this._volumeCacheLoadPromise) {
            return this._volumeCacheLoadPromise;
        }

        this._volumeCacheLoadPromise = (async () => {
        try {
            const allVolumes = await this.electron.getAllUserVolumes();
            this.volumeCache.clear();
            
            Object.entries(allVolumes).forEach(([scopedUserId, settings]) => {
                const normalized = this._normalizeVolumeRecord({ scopedUserId, ...settings });
                if (normalized) {
                    this.volumeCache.set(normalized.scopedUserId, normalized);
                }
            });
            
            this._volumeCacheLoaded = true;
            this.logger.client.debug(`[UserVolumeManager] Loaded ${this.volumeCache.size} user volume settings into cache`);
        } finally {
            this._volumeCacheLoadPromise = null;
        }

        return this.volumeCache;
        })();

        return this._volumeCacheLoadPromise;
    }

    _setMuteButtonIcon(buttonElement, isMuted) {
        if (!buttonElement) {
            return;
        }

        const nextSvg = isMuted
            ? buttonElement.dataset.mutedSvg
            : buttonElement.dataset.unmutedSvg;

        if (typeof nextSvg === 'string' && nextSvg.length > 0) {
            buttonElement.innerHTML = nextSvg;
        }

        buttonElement.dataset.isMuted = isMuted ? 'true' : 'false';
    }

    _normalizeVolumeRecord(record) {
        if (!record || typeof record !== 'object') return null;
        const serverProfileId = (record.serverProfileId || '');
        const userId = (record.userId || '');
        if (!serverProfileId || !userId) return null;
        return {
            serverProfileId,
            userId,
            scopedUserId: JSON.stringify([serverProfileId, userId]),
            volumeLevel: Number.isFinite(Number(record.volumeLevel))
                ? Math.max(0, Math.min(2, Number(record.volumeLevel)))
                : 1.0,
            isMuted: record.isMuted === true
        };
    }

    _resolveScopedUser(userIdOrPayload) {
        if (!userIdOrPayload || typeof userIdOrPayload !== 'object' || Array.isArray(userIdOrPayload)) {
            return null;
        }
        const payload = userIdOrPayload;
        const userId = (payload.userId || '');
        if (!userId) return null;
        const serverProfileId = (payload.serverProfileId || '');
        if (!serverProfileId) return null;
        return {
            serverProfileId,
            userId,
            scopedUserId: JSON.stringify([serverProfileId, userId])
        };
    }
    
    // Get volume settings for a user (from cache)
    getUserVolume(userIdOrPayload) {
        if (!this._volumeCacheLoaded && !this._volumeCacheLoadPromise) {
            void this.loadVolumeCache();
        }
        const scoped = this._resolveScopedUser(userIdOrPayload);
        if (!scoped) return { volumeLevel: 1.0, isMuted: false };
        return this.volumeCache.get(scoped.scopedUserId) || { volumeLevel: 1.0, isMuted: false };
    }
    
    // Set volume for a user (update cache + database)
    async setUserVolume(payload) {
        const scoped = this._resolveScopedUser(payload);
        if (!scoped) {
            throw new Error('[UserVolumeManager] setUserVolume requires serverProfileId and userId');
        }
        const normalizedVolume = Number.isFinite(Number(payload.volumeLevel))
            ? Math.max(0, Math.min(2, Number(payload.volumeLevel)))
            : 1.0;
        const normalizedMuted = payload.isMuted === true;
        const record = {
            ...scoped,
            volumeLevel: normalizedVolume,
            isMuted: normalizedMuted
        };

        this.volumeCache.set(scoped.scopedUserId, record);
        try {
            const persisted = await this.electron.setUserVolume({
                serverProfileId: scoped.serverProfileId,
                userId: scoped.userId,
                volumeLevel: normalizedVolume,
                isMuted: normalizedMuted
            });
            if (persisted !== true) {
                throw new Error('[UserVolumeManager] Main process did not confirm user-volume persistence');
            }
        } catch (cause) {
            const error = new Error('[UserVolumeManager] Failed to persist user volume', { cause });
            error.code = 'USER_VOLUME_PERSIST_FAILED';
            throw error;
        }

        this.logger.client.debug(`[UserVolumeManager] Updated volume for scoped user ${scoped.scopedUserId}: ${normalizedVolume}, muted: ${normalizedMuted}`);
        return true;
    }
    
    // Get all cached volume settings
    getAllVolumeSettings() {
        if (!this._volumeCacheLoaded && !this._volumeCacheLoadPromise) {
            void this.loadVolumeCache();
        }
        return Object.fromEntries(this.volumeCache);
    }
    
    // Clear specific user from cache (if user deleted, etc.)
    removeUser(userIdOrPayload) {
        const scoped = this._resolveScopedUser(userIdOrPayload);
        if (!scoped) return;
        this.volumeCache.delete(scoped.scopedUserId);
        this.logger.client.debug(`[UserVolumeManager] Removed scoped user ${scoped.scopedUserId} from volume cache`);
    }
}

export default UserVolumeManager;

import { EventEmitter } from './core/EventEmitter.js';

class ScreenShareWatcherRosterOwner extends EventEmitter {
    constructor({
        logger,
        messageHandler,
        requestScreenShareKeyframe,
        getRoomId,
        rosterEnabled,
        notificationsEnabled
    }) {
        super();
        if (!messageHandler || typeof messageHandler.on !== 'function' || typeof messageHandler.off !== 'function') {
            throw new Error('ScreenShareWatcherRosterOwner requires a messageHandler with on/off');
        }
        if (typeof requestScreenShareKeyframe !== 'function') {
            throw new Error('ScreenShareWatcherRosterOwner requires requestScreenShareKeyframe function');
        }
        if (typeof getRoomId !== 'function') {
            throw new Error('ScreenShareWatcherRosterOwner requires getRoomId function');
        }

        this.logger = logger;
        this.messageHandler = messageHandler;
        this.requestScreenShareKeyframe = requestScreenShareKeyframe;
        this.getRoomId = getRoomId;
        this.rosterEnabled = rosterEnabled !== false;
        this.notificationsEnabled = notificationsEnabled !== false;
        this.screenShareWatcherRoster = new Map();
        this._screenShareWatcherLifecycleSeen = new Map();
        this._screenShareWatcherLifecycleDedupeTtlMs = 10 * 60 * 1000;
        this._screenShareWatcherLifecycleDedupeMaxEntries = 2000;
        this._cleanedUp = false;

        this._onRoster = (data) => this._handleScreenShareWatcherRoster(data);
        this._onDelta = (data) => this._handleScreenShareWatcherDelta(data);
        this._onLifecycle = (data) => this._handleScreenShareWatcherLifecycle(data);
        this._onProducerClosed = ({ producerId }) => this._handleProducerClosed(producerId);

        this.messageHandler.on('screenShareWatcherRoster', this._onRoster);
        this.messageHandler.on('screenShareWatcherDelta', this._onDelta);
        this.messageHandler.on('screenShareWatcherLifecycle', this._onLifecycle);
        this.messageHandler.on('producerClosed', this._onProducerClosed);
    }

    _handleProducerClosed(producerId) {
        if (!producerId) {
            return;
        }
        const previousSnapshot = this.screenShareWatcherRoster.get(producerId);
        this.emit('screenShareWatcherRoster', {
            roomId: this.getRoomId(),
            producerId,
            sequence: (Number(previousSnapshot?.sequence) || 0) + 1,
            reason: 'producer-closed',
            watchers: [],
            totalWatchers: 0,
            timestamp: new Date().toISOString()
        });
        this.screenShareWatcherRoster.delete(producerId);
    }

    _handleScreenShareWatcherRoster(data) {
        if (!this.rosterEnabled || !data?.producerId) {
            return;
        }
        if (!data.roomId) {
            throw new Error('screenShareWatcherRoster missing roomId');
        }

        const normalized = {
            roomId: data.roomId,
            producerId: data.producerId,
            sequence: Number(data.sequence) || 0,
            reason: data.reason || 'snapshot',
            watchers: Array.isArray(data.watchers) ? data.watchers : [],
            totalWatchers: Number(data.totalWatchers) || 0,
            timestamp: data.timestamp || new Date().toISOString()
        };

        const currentSnapshot = this.screenShareWatcherRoster.get(normalized.producerId);
        if (currentSnapshot && Number(currentSnapshot.sequence) >= normalized.sequence) {
            return;
        }

        this.screenShareWatcherRoster.set(normalized.producerId, normalized);
        this.emit('screenShareWatcherRoster', normalized);
    }

    _handleScreenShareWatcherDelta(data) {
        if (!this.rosterEnabled || !data?.producerId || !data?.watcher) {
            return;
        }
        if (!data.roomId) {
            throw new Error('screenShareWatcherDelta missing roomId');
        }

        const producerId = data.producerId;
        if (!data.watcher.userId) {
            return;
        }

        const currentSnapshot = this.screenShareWatcherRoster.get(producerId);
        if (!currentSnapshot) {
            this.logger?.client?.warn?.(
                `Dropping screenShareWatcherDelta for unknown producer ${producerId}; waiting for snapshot`
            );
            return;
        }
        const incomingSequence = Number(data.sequence);
        if (Number.isFinite(incomingSequence) && incomingSequence <= (Number(currentSnapshot.sequence) || 0)) {
            this.logger?.client?.debug?.(
                `Ignoring stale screenShareWatcherDelta for producer ${producerId} sequence ${incomingSequence}`
            );
            return;
        }

        const nextWatchers = Array.isArray(currentSnapshot.watchers)
            ? [...currentSnapshot.watchers]
            : [];
        const watcherIndex = nextWatchers.findIndex((watcher) => watcher.userId === data.watcher.userId);
        if (data.change === 'left') {
            if (watcherIndex >= 0) {
                nextWatchers.splice(watcherIndex, 1);
            }
        } else {
            const nextWatcher = {
                userId: data.watcher.userId,
                displayName: data.watcher.displayName || data.watcher.userId,
                peerId: data.watcher.peerId || null,
                joinedAt: data.watcher.joinedAt || new Date().toISOString()
            };
            if (watcherIndex >= 0) {
                nextWatchers[watcherIndex] = nextWatcher;
            } else {
                nextWatchers.push(nextWatcher);
            }
        }

        const normalizedSnapshot = {
            roomId: data.roomId,
            producerId,
            sequence: Number.isFinite(incomingSequence) ? incomingSequence : currentSnapshot.sequence || 0,
            reason: data.reason || 'delta',
            watchers: nextWatchers,
            totalWatchers: Number.isFinite(Number(data.totalWatchers))
                ? Number(data.totalWatchers)
                : nextWatchers.length,
            timestamp: data.timestamp || new Date().toISOString()
        };

        this.screenShareWatcherRoster.set(producerId, normalizedSnapshot);
        this.emit('screenShareWatcherDelta', {
            roomId: normalizedSnapshot.roomId,
            producerId,
            sequence: normalizedSnapshot.sequence,
            change: data.change,
            reason: data.reason || 'delta',
            watcher: data.watcher,
            totalWatchers: normalizedSnapshot.totalWatchers,
            timestamp: normalizedSnapshot.timestamp
        });
    }

    _handleScreenShareWatcherLifecycle(data) {
        if (!this.notificationsEnabled || !data?.producerId || !data?.watcherUserId) {
            return;
        }
        if (!data.roomId) {
            throw new Error('screenShareWatcherLifecycle missing roomId');
        }
        if (data.eventType !== 'watcher-joined' && data.eventType !== 'watcher-left') {
            return;
        }

        const normalizedData = {
            roomId: data.roomId,
            producerId: data.producerId,
            sharerPeerId: data.sharerPeerId || null,
            sharerUserId: data.sharerUserId || null,
            sequence: Number.isInteger(data.sequence) ? data.sequence : null,
            reason: data.reason || 'watcher-roster-update',
            eventType: data.eventType,
            watcherUserId: data.watcherUserId,
            watcherPeerId: data.watcherPeerId || null,
            watcherDisplayName: data.watcherDisplayName || null,
            watcherJoinedAt: data.watcherJoinedAt || null,
            occurredAt: data.occurredAt || new Date().toISOString(),
            idempotencyKey: data.idempotencyKey || null
        };
        const dedupeKey = normalizedData.idempotencyKey || [
            normalizedData.producerId,
            normalizedData.watcherUserId,
            normalizedData.eventType,
            Number.isInteger(normalizedData.sequence) ? normalizedData.sequence : normalizedData.occurredAt
        ].join(':');
        const nowMs = Date.now();
        this._pruneScreenShareWatcherLifecycleSeen(nowMs);
        if (this._screenShareWatcherLifecycleSeen.has(dedupeKey)) {
            return;
        }

        this._screenShareWatcherLifecycleSeen.set(dedupeKey, nowMs);
        this.emit('screenShareWatcherLifecycle', normalizedData);
        this._requestScreenShareKeyframeForWatcherLifecycle(normalizedData);
    }

    _requestScreenShareKeyframeForWatcherLifecycle(data) {
        if (data?.eventType !== 'watcher-joined') {
            return;
        }
        const producerId = (data.producerId || '');
        if (!producerId) {
            return;
        }

        this.logger?.client?.debug?.('[VoiceSession] Requesting screen-share keyframe for watcher join', {
            producerId,
            watcherPeerId: data.watcherPeerId || null
        });
        this.requestScreenShareKeyframe({ producerId });
    }

    _pruneScreenShareWatcherLifecycleSeen(nowMs = Date.now()) {
        for (const [key, seenAtMs] of this._screenShareWatcherLifecycleSeen.entries()) {
            if ((nowMs - seenAtMs) <= this._screenShareWatcherLifecycleDedupeTtlMs) {
                continue;
            }
            this._screenShareWatcherLifecycleSeen.delete(key);
        }
        while (this._screenShareWatcherLifecycleSeen.size > this._screenShareWatcherLifecycleDedupeMaxEntries) {
            const oldestKey = this._screenShareWatcherLifecycleSeen.keys().next().value;
            if (!oldestKey) {
                break;
            }
            this._screenShareWatcherLifecycleSeen.delete(oldestKey);
        }
    }

    getRoster(producerId = null) {
        if (producerId) {
            return this.screenShareWatcherRoster.get(producerId) || null;
        }
        return Array.from(this.screenShareWatcherRoster.values());
    }

    getDebugInfo() {
        return {
            enabled: this.rosterEnabled,
            producerCount: this.screenShareWatcherRoster.size,
            notificationsEnabled: this.notificationsEnabled
        };
    }

    cleanup() {
        if (this._cleanedUp) {
            return;
        }
        this._cleanedUp = true;
        this.messageHandler.off('screenShareWatcherRoster', this._onRoster);
        this.messageHandler.off('screenShareWatcherDelta', this._onDelta);
        this.messageHandler.off('screenShareWatcherLifecycle', this._onLifecycle);
        this.messageHandler.off('producerClosed', this._onProducerClosed);
        this.screenShareWatcherRoster.clear();
        this._screenShareWatcherLifecycleSeen.clear();
    }
}

export function createScreenShareWatcherRosterOwner(dependencies) {
    return new ScreenShareWatcherRosterOwner(dependencies);
}

// ScreenShareWatcherRoster.js - Authoritative watcher state for screen-share producers
//
// Sessions are keyed by ghostPeerId (connection identity) so the same user
// watching from multiple sockets/devices keeps one record per session.
// The wire contract (snapshots/deltas consumed by the sharer UI) stays
// per-user: a user "joins" on their first session and "leaves" only when
// their last session is removed; totalWatchers counts unique users.

function toSnapshotWatcher(session) {
    return {
        userId: session.userId,
        displayName: session.displayName,
        peerId: session.peerId || null,
        joinedAt: session.joinedAt
    };
}

function compareSnapshotWatchers(a, b) {
    return a.joinedAt.localeCompare(b.joinedAt) || a.userId.localeCompare(b.userId);
}

export class ScreenShareWatcherRoster {
    constructor() {
        this._sessionsByProducer = new Map(); // Map<producerId, Map<ghostPeerId, sessionRecord>>
        this._producerByGhostPeer = new Map(); // Map<ghostPeerId, producerId>
        this._sequenceByProducer = new Map(); // Map<producerId, number>
    }

    ensureProducer(producerId) {
        if (!this._sessionsByProducer.has(producerId)) {
            this._sessionsByProducer.set(producerId, new Map());
        }
        if (!this._sequenceByProducer.has(producerId)) {
            this._sequenceByProducer.set(producerId, 0);
        }
    }

    hasProducer(producerId) {
        return this._sessionsByProducer.has(producerId);
    }

    getSnapshot(producerId, reason = 'snapshot') {
        const sequence = this._sequenceByProducer.get(producerId) || 0;
        return this._buildSnapshotPayload({
            producerId,
            sequence,
            reason,
            watchers: this._buildSnapshotWatchers(producerId)
        });
    }

    addOrUpdateWatcher({
        producerId,
        ghostPeerId,
        watcherUserId,
        watcherDisplayName,
        watcherPeerId = null,
        timestamp = new Date().toISOString()
    }) {
        if (!producerId || !ghostPeerId || !watcherUserId) {
            throw new Error('producerId, ghostPeerId, and watcherUserId are required');
        }

        this.ensureProducer(producerId);
        const sessions = this._sessionsByProducer.get(producerId);

        if (sessions.has(ghostPeerId)) {
            return {
                changed: false,
                reason: 'duplicate',
                snapshot: this.getSnapshot(producerId, 'duplicate')
            };
        }

        const userHadSession = this._userHasSession(sessions, watcherUserId);
        const sessionRecord = {
            userId: watcherUserId,
            displayName: watcherDisplayName || watcherUserId,
            peerId: watcherPeerId,
            ghostPeerId,
            joinedAt: timestamp
        };

        sessions.set(ghostPeerId, sessionRecord);
        this._producerByGhostPeer.set(ghostPeerId, producerId);

        const sequence = this._nextSequence(producerId);
        const deltaChange = userHadSession ? 'updated' : 'joined';
        const deltaReason = 'watch-started';
        const watchers = this._buildSnapshotWatchers(producerId);

        return {
            changed: true,
            reason: deltaReason,
            delta: this._buildDeltaPayload({
                producerId,
                sequence,
                change: deltaChange,
                reason: deltaReason,
                watcher: this._findSnapshotWatcher(watchers, watcherUserId) || toSnapshotWatcher(sessionRecord),
                totalWatchers: watchers.length
            }),
            snapshot: this._buildSnapshotPayload({
                producerId,
                sequence,
                reason: deltaReason,
                watchers
            })
        };
    }

    removeWatcherByGhostPeer(ghostPeerId, reason = 'watch-stopped') {
        if (!ghostPeerId) {
            return { changed: false, reason: 'missing-ghost-peer' };
        }

        const producerId = this._producerByGhostPeer.get(ghostPeerId);
        if (!producerId) {
            return { changed: false, reason: 'not-found' };
        }

        const sessions = this._sessionsByProducer.get(producerId);
        if (!sessions) {
            this._producerByGhostPeer.delete(ghostPeerId);
            return { changed: false, reason: 'producer-missing', producerId };
        }

        const sessionRecord = sessions.get(ghostPeerId);
        if (!sessionRecord) {
            this._producerByGhostPeer.delete(ghostPeerId);
            return { changed: false, reason: 'watcher-missing', producerId };
        }

        sessions.delete(ghostPeerId);
        this._producerByGhostPeer.delete(ghostPeerId);

        const userStillPresent = this._userHasSession(sessions, sessionRecord.userId);
        const sequence = this._nextSequence(producerId);
        const watchers = this._buildSnapshotWatchers(producerId);

        return {
            changed: true,
            reason,
            producerId,
            delta: this._buildDeltaPayload({
                producerId,
                sequence,
                change: userStillPresent ? 'updated' : 'left',
                reason,
                watcher: userStillPresent
                    ? this._findSnapshotWatcher(watchers, sessionRecord.userId)
                    : toSnapshotWatcher(sessionRecord),
                totalWatchers: watchers.length
            }),
            snapshot: this._buildSnapshotPayload({
                producerId,
                sequence,
                reason,
                watchers
            })
        };
    }

    clearProducer(producerId) {
        const sessions = this._sessionsByProducer.get(producerId);
        if (!sessions) {
            return { changed: false };
        }

        for (const session of sessions.values()) {
            this._producerByGhostPeer.delete(session.ghostPeerId);
        }

        this._sessionsByProducer.delete(producerId);
        this._sequenceByProducer.delete(producerId);
        return { changed: true };
    }

    clear() {
        this._sessionsByProducer.clear();
        this._sequenceByProducer.clear();
        this._producerByGhostPeer.clear();
    }

    _userHasSession(sessions, userId) {
        for (const session of sessions.values()) {
            if (session.userId === userId) {
                return true;
            }
        }
        return false;
    }

    // One snapshot entry per unique user; joinedAt is the user's earliest
    // still-live session so an added second device does not reset it.
    _buildSnapshotWatchers(producerId) {
        const sessions = this._sessionsByProducer.get(producerId);
        if (!sessions || sessions.size === 0) {
            return [];
        }

        const earliestByUser = new Map();
        for (const session of sessions.values()) {
            const existing = earliestByUser.get(session.userId);
            if (!existing || session.joinedAt.localeCompare(existing.joinedAt) < 0) {
                earliestByUser.set(session.userId, session);
            }
        }

        return Array.from(earliestByUser.values(), toSnapshotWatcher).sort(compareSnapshotWatchers);
    }

    _findSnapshotWatcher(watchers, userId) {
        return watchers.find((watcher) => watcher.userId === userId) || null;
    }

    _nextSequence(producerId) {
        const current = this._sequenceByProducer.get(producerId) || 0;
        const next = current + 1;
        this._sequenceByProducer.set(producerId, next);
        return next;
    }

    _buildSnapshotPayload({ producerId, sequence, reason, watchers }) {
        return {
            producerId,
            sequence,
            reason,
            watchers: watchers.map((watcher) => ({ ...watcher })),
            totalWatchers: watchers.length,
            timestamp: new Date().toISOString()
        };
    }

    _buildDeltaPayload({ producerId, sequence, change, reason, watcher, totalWatchers }) {
        return {
            producerId,
            sequence,
            change,
            reason,
            watcher: {
                userId: watcher.userId,
                displayName: watcher.displayName,
                peerId: watcher.peerId || null,
                joinedAt: watcher.joinedAt
            },
            totalWatchers,
            timestamp: new Date().toISOString()
        };
    }
}

export default ScreenShareWatcherRoster;

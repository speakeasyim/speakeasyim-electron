function getSnapshotWatchers(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.watchers)) {
        return [];
    }

    return snapshot.watchers.filter((watcher) => watcher && watcher.userId);
}

function compareWatcherUserIds(a, b) {
    return String(a.watcherUserId).localeCompare(String(b.watcherUserId));
}

function toEventType({ existsBefore, existsAfter }) {
    if (!existsBefore && existsAfter) {
        return 'watcher-joined';
    }
    if (existsBefore && !existsAfter) {
        return 'watcher-left';
    }
    return null;
}

function requireSnapshotTimestamp(snapshot) {
    const timestamp = String(snapshot?.timestamp ?? '').trim();
    if (!timestamp) {
        throw new Error('Screen share watcher lifecycle snapshot timestamp is required');
    }

    return timestamp;
}

function requireLifecycleReason(reason) {
    const normalizedReason = String(reason ?? '').trim();
    if (!normalizedReason) {
        throw new Error('Screen share watcher lifecycle reason is required');
    }

    return normalizedReason;
}

function buildLifecycleEvent({
    eventType,
    watcher,
    watcherUserId,
    snapshot,
    reason
}) {
    const sequence = Number.isInteger(snapshot?.sequence) ? snapshot.sequence : null;
    const occurredAt = requireSnapshotTimestamp(snapshot);
    const lifecycleReason = requireLifecycleReason(reason);
    const dedupeSuffix = sequence === null ? occurredAt : String(sequence);

    return {
        sequence,
        reason: lifecycleReason,
        eventType,
        watcherUserId,
        watcherPeerId: watcher?.peerId || null,
        watcherDisplayName: watcher?.displayName || null,
        watcherJoinedAt: watcher?.joinedAt || null,
        occurredAt,
        idempotencyKey: `${snapshot?.producerId || 'unknown'}:${watcherUserId}:${eventType}:${dedupeSuffix}`
    };
}

export function deriveScreenShareWatcherLifecycleEvents({
    beforeSnapshot = null,
    afterSnapshot = null,
    reason = null
} = {}) {
    if (!afterSnapshot?.producerId) {
        return [];
    }

    const lifecycleReason = requireLifecycleReason(reason);
    const watcherMembership = new Map();

    for (const watcher of getSnapshotWatchers(beforeSnapshot)) {
        watcherMembership.set(watcher.userId, {
            before: watcher,
            after: null
        });
    }

    for (const watcher of getSnapshotWatchers(afterSnapshot)) {
        const existingEntry = watcherMembership.get(watcher.userId);
        if (existingEntry) {
            existingEntry.after = watcher;
            continue;
        }

        watcherMembership.set(watcher.userId, {
            before: null,
            after: watcher
        });
    }

    const joinedWatchers = [];
    const leftWatchers = [];

    for (const [watcherUserId, membership] of watcherMembership.entries()) {
        const eventType = toEventType({
            existsBefore: Boolean(membership.before),
            existsAfter: Boolean(membership.after)
        });

        if (!eventType) {
            continue;
        }

        if (eventType === 'watcher-joined') {
            joinedWatchers.push({
                watcherUserId,
                watcher: membership.after
            });
            continue;
        }

        leftWatchers.push({
            watcherUserId,
            watcher: membership.before
        });
    }

    if (joinedWatchers.length > 1) {
        joinedWatchers.sort(compareWatcherUserIds);
    }

    if (leftWatchers.length > 1) {
        leftWatchers.sort(compareWatcherUserIds);
    }

    return [
        ...joinedWatchers.map(({ watcherUserId, watcher }) => buildLifecycleEvent({
            eventType: 'watcher-joined',
            watcher,
            watcherUserId,
            snapshot: afterSnapshot,
            reason: lifecycleReason
        })),
        ...leftWatchers.map(({ watcherUserId, watcher }) => buildLifecycleEvent({
            eventType: 'watcher-left',
            watcher,
            watcherUserId,
            snapshot: afterSnapshot,
            reason: lifecycleReason
        }))
    ];
}

export default deriveScreenShareWatcherLifecycleEvents;

const RECENT_CLOSED_PRODUCER_TTL_MS = 30000;
const MAX_RECENT_CLOSED_PRODUCERS = 5000;

const recentClosedProducers = new Map();

function normalizeString(value) {
    return typeof value === 'string' ? value : '';
}

function pruneRecentClosedProducers(now = Date.now()) {
    for (const [producerId, entry] of recentClosedProducers.entries()) {
        if (now - entry.closedAtMs > RECENT_CLOSED_PRODUCER_TTL_MS) {
            recentClosedProducers.delete(producerId);
        }
    }

    while (recentClosedProducers.size > MAX_RECENT_CLOSED_PRODUCERS) {
        const oldestProducerId = recentClosedProducers.keys().next().value;
        if (!oldestProducerId) {
            return;
        }
        recentClosedProducers.delete(oldestProducerId);
    }
}

export function recordClosedProducer({ producerId, roomId, peerId, userId = '', kind = '' }) {
    const normalizedProducerId = normalizeString(producerId);
    const normalizedRoomId = normalizeString(roomId);
    const normalizedPeerId = normalizeString(peerId);

    if (!normalizedProducerId || !normalizedRoomId || !normalizedPeerId) {
        return;
    }

    const now = Date.now();
    recentClosedProducers.set(normalizedProducerId, {
        producerId: normalizedProducerId,
        roomId: normalizedRoomId,
        peerId: normalizedPeerId,
        userId: normalizeString(userId),
        kind: normalizeString(kind),
        closedAtMs: now
    });
    pruneRecentClosedProducers(now);
}

export function getRecentClosedProducer(producerId) {
    pruneRecentClosedProducers();

    const normalizedProducerId = normalizeString(producerId);
    if (!normalizedProducerId) {
        return null;
    }

    return recentClosedProducers.get(normalizedProducerId) || null;
}

export function isSameClosedProducerOwner(entry, { peerId, userId }) {
    if (!entry) {
        return false;
    }

    const normalizedPeerId = normalizeString(peerId);
    const normalizedUserId = normalizeString(userId);
    if (!normalizedPeerId || normalizedPeerId !== entry.peerId) {
        return false;
    }

    return !entry.userId || (normalizedUserId !== '' && normalizedUserId === entry.userId);
}

const peerConnections = new Map(); // Map<peerId, {socket, roomId, user}>
const mediaPeerOwnerSockets = new WeakMap();
const pendingSocketStartupsByUserId = new Map();

// A user can have multiple live sockets across devices.
const userIdToPeerIds = new Map(); // Map<userId, Set<peerId>>

function normalizeUserId(userId) {
    return (userId || '');
}

function removePeerFromUserIndex(peerId, userId) {
    const normalizedUserId = normalizeUserId(userId);
    if (!normalizedUserId) {
        return;
    }
    const peerIds = userIdToPeerIds.get(normalizedUserId);
    if (!peerIds) {
        return;
    }
    peerIds.delete(peerId);
    if (peerIds.size === 0) {
        userIdToPeerIds.delete(normalizedUserId);
    }
}

function addPeerToUserIndex(peerId, userId) {
    const normalizedUserId = normalizeUserId(userId);
    if (!normalizedUserId) {
        return;
    }
    const peerIds = userIdToPeerIds.get(normalizedUserId) || new Set();
    peerIds.delete(peerId);
    peerIds.add(peerId);
    userIdToPeerIds.set(normalizedUserId, peerIds);
}

function isSocketOpen(socket) {
    return socket?.readyState === 1;
}

function getPeerEntriesByUserId(userId) {
    const peerIds = userIdToPeerIds.get(normalizeUserId(userId));
    if (!peerIds) {
        return [];
    }
    return Array.from(peerIds)
        .map((peerId) => ({ peerId, peer: peerConnections.get(peerId) || null }))
        .filter((entry) => entry.peer);
}

function addPeer(peerId, socket, user) {
    const existing = peerConnections.get(peerId);
    if (existing?.user?.id) {
        removePeerFromUserIndex(peerId, existing.user.id);
    }

    peerConnections.set(peerId, {
        socket,
        roomId: null,
        mediaPeers: new Map(),
        user            // store authenticated user object
    });

    addPeerToUserIndex(peerId, user?.id);
}

/**
 * Remove a peer and clean up all associated resources
 * IMPORTANT: Call this on socket disconnect to prevent memory leaks
 */
function removePeer(peerId) {
    const peerInfo = peerConnections.get(peerId);
    if (!peerInfo) return false;

    removePeerFromUserIndex(peerId, peerInfo.user?.id);

    // Remove from main map
    peerConnections.delete(peerId);
    return true;
}

function getPeersByUserId(userId) {
    return getPeerEntriesByUserId(userId).map((entry) => entry.peer);
}

function registerPendingSocketStartup(userId, socket, fence) {
    const normalizedUserId = normalizeUserId(userId);
    if (!normalizedUserId || !socket || typeof fence !== 'function') {
        throw new Error('Pending socket startup requires a user, socket and publication fence');
    }
    const startups = pendingSocketStartupsByUserId.get(normalizedUserId) || new Map();
    if (startups.has(socket)) throw new Error('Socket startup is already registered');
    startups.set(socket, fence);
    pendingSocketStartupsByUserId.set(normalizedUserId, startups);
}

function releasePendingSocketStartup(userId, socket) {
    const normalizedUserId = normalizeUserId(userId);
    const startups = pendingSocketStartupsByUserId.get(normalizedUserId);
    if (!startups) return;
    startups.delete(socket);
    if (!startups.size) pendingSocketStartupsByUserId.delete(normalizedUserId);
}

function closeUserSockets(userId, { code, reason }) {
    const pendingStartups = [...(pendingSocketStartupsByUserId.get(normalizeUserId(userId)) || new Map())];
    const sockets = new Set([
        ...pendingStartups.map(([socket]) => socket),
        ...getPeerEntriesByUserId(userId).map(({ peer }) => peer.socket)
    ]);
    for (const [, fence] of pendingStartups) fence();
    let closedCount = 0;
    for (const socket of sockets) {
        if (!socket || typeof socket.close !== 'function') {
            continue;
        }
        if (socket.readyState === 2 || socket.readyState === 3) {
            continue;
        }
        socket.close(code, reason);
        closedCount += 1;
    }
    return closedCount;
}

function updatePeerRoom(peerId, roomId) {
    const peerInfo = peerConnections.get(peerId);
    if (peerInfo) {
        peerInfo.roomId = roomId;
        peerConnections.set(peerId, peerInfo);
    }
}

 function clearPeerRoom(peerId, roomId) {
    const peerInfo = peerConnections.get(peerId);
    if (!peerInfo || !roomId || peerInfo.roomId !== roomId) {
        return false;
    }
    peerInfo.roomId = null;
    if (peerInfo.socket && peerInfo.socket.roomId === roomId) {
        peerInfo.socket.roomId = null;
    }
    return true;
}

function getPeerSocket(peerId) {
    const peerInfo = peerConnections.get(peerId);
    return peerInfo ? peerInfo.socket : null;
}

function registerConnectionMediaPeer(socket, roomId, peer) {
    const connection = peerConnections.get(socket?.peerId);
    if (!connection || connection.socket !== socket) return;
    mediaPeerOwnerSockets.set(peer, socket);
    connection.mediaPeers.set(peer, roomId);
}

function isConnectionMediaPeerOwner(peer, socket) {
    return mediaPeerOwnerSockets.get(peer) === socket;
}

function unregisterConnectionMediaPeer(peer) {
    const socket = mediaPeerOwnerSockets.get(peer);
    if (!socket) return;
    const connection = peerConnections.get(socket.peerId);
    if (connection?.socket === socket) connection.mediaPeers.delete(peer);
}

function closePeerSocket(peerId, { code, reason }) {
    const peerInfo = peerConnections.get(peerId);
    const socket = peerInfo?.socket;
    if (!socket || typeof socket.close !== 'function') {
        return false;
    }
    if (socket.readyState === 2 || socket.readyState === 3) {
        return false;
    }
    socket.close(code, reason);
    return true;
}

function getPeerUser(peerId) {
    const peerInfo = peerConnections.get(peerId);
    return peerInfo ? peerInfo.user : null;
}

export {
    peerConnections,
    userIdToPeerIds,
    addPeer,
    removePeer,
    getPeerEntriesByUserId,
    getPeersByUserId,
    registerPendingSocketStartup,
    releasePendingSocketStartup,
    closeUserSockets,
    closePeerSocket,
    isSocketOpen,
    updatePeerRoom,
    clearPeerRoom,
    getPeerSocket,
    registerConnectionMediaPeer,
    isConnectionMediaPeerOwner,
    unregisterConnectionMediaPeer,
    getPeerUser
};

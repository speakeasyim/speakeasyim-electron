import { peerConnections, isConnectionMediaPeerOwner } from '../../mediasoup/peerManager.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { requireMediaRoomAccess } from './mediaRoomAccess.js';

export const RATE_LIMIT_CLEANUP_EVENTS = Object.freeze(['closeProducer', 'closeConsumer', 'closeWebRtcTransport', 'closePeer', 'stopWatchingScreen']);
const retirements = new WeakMap();

function currentPeer(socket, room, peer) {
    return room && !room._isTextOnly && !room._closed && !peer.retiring && room._peers.get(peer.id) === peer
        && isConnectionMediaPeerOwner(peer, socket);
}

export function findOwnedMediaCleanup(socket, message) {
    const connection = peerConnections.get(socket?.peerId);
    if (socket?.readyState !== 1 || connection?.socket !== socket || !RATE_LIMIT_CLEANUP_EVENTS.includes(message.event)) return null;
    const { event, data } = message;
    if (event === 'stopWatchingScreen') {
        const room = allRooms.get(data.roomId);
        if (!room || room._isTextOnly || room._closed) return null;
        const manager = room.screenShareWatch;
        const ghost = manager._ghostPeers.get(socket)?.get(data.producerId);
        if (data.ghostPeerId !== null && ghost?.id !== data.ghostPeerId) return null;
        if (!ghost || ghost.targetProducerId !== data.producerId || ghost.watchRequestId !== data.watchRequestId
            || ghost.closing || ghost.cleanupPromise || ghost.accessContext.fence || ghost.accessContext.cleanupFailure) return null;
        return { room, resource: ghost, peerId: ghost.id, event, data };
    }
    for (const [peer, roomId] of connection.mediaPeers) {
        if (data.roomId !== undefined && data.roomId !== roomId) continue;
        const room = allRooms.get(roomId);
        if (!currentPeer(socket, room, peer)) continue;
        let resource;
        if (event === 'closePeer' && peer.id === socket.peerId) resource = peer;
        if (event === 'closeProducer' && peer.id === socket.peerId) resource = peer.data.producers.get(data.producerId);
        if (event === 'closeWebRtcTransport' && peer.id === socket.peerId) {
            resource = peer.data.transports.get(data.transportId);
            const retained = room._transportManager._retainedTransports.get(data.transportId);
            if (!retained || retained.peer !== peer || retained.transport !== resource
                || retained.pending || retained.evidence || retained.error || retained.retirement) continue;
        }
        if (event === 'closeConsumer') {
            resource = peer.data.consumers.get(data.consumerId);
            if (peer.data.isGhost === true) {
                const ghost = room.screenShareWatch.getGhostPeerByConsumerId(socket, data.consumerId);
                if (!ghost || ghost.id !== peer.id || ghost.closing || ghost.cleanupPromise || ghost.accessContext.fence
                    || ghost.accessContext.cleanupFailure || ghost.socket !== socket) continue;
            } else if (peer.id !== socket.peerId) continue;
        }
        if (resource && resource.closed !== true) return { room, resource, peerId: peer.id, event, data };
    }
    return null;
}

export function beginMediaCleanup(candidate) {
    const existing = retirements.get(candidate.resource);
    if (existing) return { ...candidate, first: false, retirement: existing };
    let complete;
    let fail;
    const retirement = new Promise((resolve, reject) => { complete = resolve; fail = reject; });
    retirements.set(candidate.resource, retirement);
    const { room, peerId, data, event } = candidate;
    try {
        const operation = event === 'closeProducer' ? room.closeProducer(peerId, data.producerId)
            : event === 'closeConsumer' ? room.closeConsumer(peerId, data.consumerId, { notifyPeer: candidate.notifyPeer === true })
                : event === 'closeWebRtcTransport' ? room.closeWebRtcTransport(peerId, data.transportId)
                    : event === 'closePeer' ? room.closePeer(peerId, { expectedPeer: candidate.resource })
                        : room.screenShareWatch.stopGhostWatchSession(candidate.resource.socket, data);
        Promise.resolve(operation).then(complete, fail);
    } catch (error) { fail(error); }
    return { ...candidate, first: true, retirement };
}

export async function admitOwnedMediaCleanup(context, accessChecker = requireMediaRoomAccess) {
    const { socket, message } = context;
    if (!context.user || context.user.id !== socket.user?.id) return false;
    const candidate = findOwnedMediaCleanup(socket, message);
    if (!candidate || retirements.has(candidate.resource)) return false;
    await accessChecker({ room: candidate.room, roomId: candidate.room._roomId, userId: context.user.id, action: 'view', surface: 'media_cleanup' });
    const current = findOwnedMediaCleanup(socket, message);
    if (!current || current.resource !== candidate.resource || retirements.has(current.resource)) return false;
    context.mediaCleanup = beginMediaCleanup(current);
    return true;
}

export async function tryRateLimitedMediaCleanup(context) {
    if (!RATE_LIMIT_CLEANUP_EVENTS.includes(context.message.event)) return false;
    await context.handler.beforeHandle(context.socket, context.message, context);
    try {
        return await admitOwnedMediaCleanup(context);
    } catch (error) {
        if (error?.code !== 'CONVERSATION_ACCESS_DENIED') throw error;
        return false;
    }
}

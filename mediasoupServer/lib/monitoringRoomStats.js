import { allRooms } from './mediasoup/roomManager.js';

export function collectMonitoringRooms() {
    return Array.from(allRooms, ([roomId, room]) => ({
        roomId,
        roomName: room._roomName,
        peerCount: room._peers?.size ?? 0,
        producerCount: room._producers?.size ?? 0,
        consumerCount: room._consumers?.size ?? 0,
        workerPid: room._core?.mediasoupRouter?.closed === false ? room._core.mediasoupWorkerPid : null
    }));
}

export function isActiveMonitoringRoom({ peerCount, producerCount, consumerCount }) {
    return peerCount + producerCount + consumerCount > 0;
}

export function countRoomMedia(rooms) {
    return {
        totalPeers: rooms.reduce((sum, room) => sum + room.peerCount, 0),
        totalProducers: rooms.reduce((sum, room) => sum + room.producerCount, 0),
        totalConsumers: rooms.reduce((sum, room) => sum + room.consumerCount, 0)
    };
}

export function scopeWorkerRouterCounts(workers, rooms) {
    const counts = new Map();
    for (const { workerPid } of rooms) {
        if (workerPid !== null) counts.set(workerPid, (counts.get(workerPid) ?? 0) + 1);
    }
    return workers.map(worker => ({ ...worker, routerCount: counts.get(worker.pid) ?? 0 }));
}

import { logEvent } from './auditDb.js';
// Ordering invariant: commit the durable mutation first, then reconcile the live registry, then close live resources.
import roomsDb, { ROOM_NAME_EXISTS_CODE } from './roomsDb.js';
import { allRooms } from './mediasoup/roomManager.js';
import { peerConnections } from './mediasoup/peerManager.js';
import Room from './mediasoup/room.js';
import runtime from '../serverRuntime.js';

export class RoomLifecycleError extends Error {
    constructor(code, message, cause = null) {
        super(message);
        this.name = 'RoomLifecycleError';
        this.code = code;
        if (cause) {
            this.cause = cause;
        }
    }
}

function createTextOnlyLiveRoom(roomRecord) {
    return {
        _roomId: roomRecord.id,
        _roomName: roomRecord.name,
        _roomType: roomRecord.room_type,
        _maxParticipants: Number(roomRecord.max_participants),
        _maxFileSize: roomRecord.max_file_size,
        _isTextOnly: true,
        _peers: new Map(),
        notifyPeer: () => Promise.resolve(),
        _getJoinedPeers: () => new Map(),
        close: () => {},
        on: () => {}
    };
}

export async function createRoomWithLiveRuntime(name, roomType, roomOptions, writeAudit) {
    if (typeof writeAudit !== 'function') throw new TypeError('createRoomWithLiveRuntime requires writeAudit');
    const normalizedName = String(name ?? '').trim();
    if (!normalizedName) {
        throw new RoomLifecycleError('ROOM_CREATE_NAME_REQUIRED', 'createRoomWithLiveRuntime requires a non-empty name');
    }
    const normalizedRoomType = String(roomType ?? '').trim();
    if (!['voice', 'text', 'forum'].includes(normalizedRoomType)) {
        throw new RoomLifecycleError('ROOM_CREATE_TYPE_INVALID', 'createRoomWithLiveRuntime requires roomType voice, text, or forum');
    }

    let liveRoom = null;
    let newRoom = null;
    try {
        newRoom = await roomsDb.addRoom(normalizedName, normalizedRoomType, roomOptions, writeAudit);
        if (normalizedRoomType === 'voice') {
            const workers = runtime.mediasoupWorkers || [];
            if (workers.length === 0) {
                throw new RoomLifecycleError('ROOM_CREATE_NO_MEDIA_WORKER', 'no mediasoup worker is available to host the voice room');
            }
            const worker = workers[allRooms.size % workers.length];
            liveRoom = await Room.createRoom({
                mediasoupWorker: worker,
                roomId: newRoom.id,
                roomName: newRoom.name,
                roomType: normalizedRoomType,
                isCallRoom: false,
                maxParticipants: Number(newRoom.max_participants),
                maxFileSize: newRoom.max_file_size
            });
        } else {
            liveRoom = createTextOnlyLiveRoom(newRoom);
        }
        allRooms.set(newRoom.id, liveRoom);
        return newRoom;
    } catch (error) {
        const cleanupErrors = [];
        if (typeof liveRoom?.close === 'function') {
            try {
                await liveRoom.close();
            } catch (closeError) {
                cleanupErrors.push(closeError);
            }
        }
        if (newRoom) {
            try {
                await roomsDb.deleteRoom(newRoom.id, (trx) => logEvent({
                    actorId: null, action: 'ROOM_CREATE_RUNTIME_ROLLBACK', targetType: 'room',
                    targetId: newRoom.id, data: { roomName: newRoom.name }, queryDb: trx
                }));
            } catch (disableError) {
                cleanupErrors.push(disableError);
            }
        }
        const creationError = error instanceof RoomLifecycleError || error?.code === ROOM_NAME_EXISTS_CODE
            ? error
            : new RoomLifecycleError('ROOM_CREATE_RUNTIME_FAILED', `Failed to create live room runtime: ${error.message}`, error);
        if (cleanupErrors.length > 0) {
            creationError.cause = new AggregateError([error, ...cleanupErrors], 'Room creation and runtime cleanup failed');
        }
        throw creationError;
    }
}

export async function renameRoomWithLiveSync(roomId, name, authorize, writeAudit) {
    if (typeof authorize !== 'function') throw new TypeError('renameRoomWithLiveSync requires authorize');
    if (typeof writeAudit !== 'function') throw new TypeError('renameRoomWithLiveSync requires writeAudit');
    const normalizedRoomId = (roomId ?? '');
    if (!normalizedRoomId) {
        throw new RoomLifecycleError('ROOM_RENAME_ROOM_ID_REQUIRED', 'renameRoomWithLiveSync requires roomId');
    }
    const normalizedName = String(name ?? '').trim();
    if (!normalizedName) {
        throw new RoomLifecycleError('ROOM_RENAME_NAME_REQUIRED', 'renameRoomWithLiveSync requires a non-empty name');
    }

    const updated = await roomsDb.updateRoom(normalizedRoomId, normalizedName, authorize, writeAudit);
    if (!updated) {
        throw new RoomLifecycleError('ROOM_RENAME_NOT_FOUND', 'room was not found for rename');
    }

    const liveRoom = allRooms.get(normalizedRoomId);
    if (liveRoom) {
        liveRoom._roomName = updated.room.name;
    }

    return updated;
}

export async function disableRoomWithLiveTeardown(roomId, writeAudit) {
    if (typeof writeAudit !== 'function') throw new TypeError('disableRoomWithLiveTeardown requires writeAudit');
    const normalizedRoomId = (roomId ?? '');
    if (!normalizedRoomId) {
        throw new RoomLifecycleError('ROOM_DELETE_ROOM_ID_REQUIRED', 'disableRoomWithLiveTeardown requires roomId');
    }

    const deleted = await roomsDb.deleteRoom(normalizedRoomId, writeAudit);
    if (!deleted) {
        throw new RoomLifecycleError('ROOM_DELETE_NOT_FOUND', 'room was not found for delete');
    }

    const liveRoom = allRooms.get(normalizedRoomId);
    if (liveRoom) {
        allRooms.delete(normalizedRoomId);
        try {
            await liveRoom.close();
        } catch (error) {
            // Restore the handle so a retry can reach the still-live resources.
            allRooms.set(normalizedRoomId, liveRoom);
            throw new RoomLifecycleError(
                'ROOM_DELETE_CLOSE_FAILED',
                `Failed to close room during delete: ${error.message}`,
                error
            );
        }
    }

    return deleted;
}

export function detachPurgedRoomRuntime(roomId) {
    const normalizedRoomId = (roomId ?? '');
    if (!normalizedRoomId) {
        throw new RoomLifecycleError('ROOM_PURGE_ROOM_ID_REQUIRED', 'detachPurgedRoomRuntime requires roomId');
    }
    const liveRoom = allRooms.get(normalizedRoomId) || null;
    allRooms.delete(normalizedRoomId);
    for (const peer of peerConnections.values()) {
        if (peer?.socket?.roomId === normalizedRoomId) {
            peer.socket.roomId = null;
        }
        if (peer?.roomId === normalizedRoomId) {
            peer.roomId = null;
        }
    }
    return { roomId: normalizedRoomId, liveRoom };
}

export async function closePurgedRoomRuntime(detached) {
    if (!detached || typeof detached !== 'object') {
        throw new TypeError('closePurgedRoomRuntime requires detached room state');
    }
    if (typeof detached.liveRoom?.close === 'function') {
        await detached.liveRoom.close();
    }
}

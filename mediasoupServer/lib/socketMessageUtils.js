import { encodeBase64Url } from './e2eeDelivery/contracts.js';
import { removedRoomHistoryEndEventId } from './conversationAccessService.js';
import Logger from './Logger.js';
import { isExpectedSocketHandlerError } from './socketHandlers/base/expectedErrors.js';
import { peerConnections } from './mediasoup/peerManager.js';
import { allRooms } from './mediasoup/roomManager.js';
import { createPermissionChecker } from './rbac.js';
import roomsDb from './roomsDb.js';
import { db, isPostgres } from './kyselyDb.js';
import { isoTimestamp } from './serverDateTime.js';
import { evaluateRoomAccess, listAccessibleRoomsForUsers } from './conversationAccessService.js';
import {
    assertExactRemovedRoomDTOList,
    assertExactClientRoomDTO,
    assertExactClientRoomDTOList,
    assertExactAdminRoomDTO,
    assertExactAdminRoomDTOList
} from '../../shared/roomDtoContract.mjs';
import {
    SOCKET_OUTBOUND_HIGH_WATER_BYTES,
    SOCKET_OUTBOUND_MESSAGE_MAX_BYTES
} from '../../shared/socketEnvelopeContract.mjs';

const logger = new Logger();
const ROOMS_CHANGED_METADATA_FIELDS = Object.freeze(['reason', 'roomId', 'producerId']);
const ROOMS_CHANGED_DTO_FIELDS = Object.freeze([...ROOMS_CHANGED_METADATA_FIELDS, 'rooms', 'directoryRevision', 'removedRooms']);

let roomDirectoryRevision = 0;
let roomDirectoryCaptureTail = Promise.resolve();

function assertExactFields(value, allowedFields, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${label} must be an object`);
    }
    const allowed = new Set(allowedFields);
    const unexpected = Object.keys(value).filter((fieldName) => !allowed.has(fieldName));
    if (unexpected.length > 0) {
        throw new Error(`${label} contains unsupported field(s): ${unexpected.join(', ')}`);
    }
    return value;
}

function createSocketMessageError(code, message, cause, details = {}) {
    const error = new Error(message, cause ? { cause } : undefined);
    error.code = code;
    Object.assign(error, details);
    return error;
}

const pendingOutboundBytesBySocket = new WeakMap();
const authenticatedSocketMessageQueues = new WeakMap();

function encodeSocketMessage(message) {
    const payload = typeof message === 'string' ? message : JSON.stringify(message);
    const payloadBytes = Buffer.byteLength(payload, 'utf8');
    let error = null;
    if (payloadBytes > SOCKET_OUTBOUND_MESSAGE_MAX_BYTES) {
        error = createSocketMessageError(
            'SOCKET_MESSAGE_TOO_LARGE',
            `Socket message exceeds ${SOCKET_OUTBOUND_MESSAGE_MAX_BYTES} bytes`,
            null,
            { payloadBytes }
        );
    }
    return { payload, payloadBytes, error };
}

function isSocketOutcomeDeliveryAllowed(socket) {
    return socket?.readyState === 1 && authenticatedSocketMessageQueues.get(socket)?.closed !== true;
}

async function sendSocketOutcome(socket, message) {
    const { payload, error } = encodeSocketMessage(message);
    if (error) throw error;
    if (isSocketOutcomeDeliveryAllowed(socket)) await sendSocketMessage(socket, payload);
    return message;
}

function sendSocketMessage(socket, message) {
    const { payload, payloadBytes, error } = encodeSocketMessage(message);
    if (error) return Promise.reject(error);
    if (!socket || socket.readyState !== 1) {
        return Promise.reject(createSocketMessageError(
            'SOCKET_NOT_OPEN',
            'Socket is not open',
            null,
            { socketId: socket?.id }
        ));
    }
    const pendingBytes = pendingOutboundBytesBySocket.get(socket) || 0;
    const bufferedBytes = Number.isFinite(Number(socket.bufferedAmount))
        ? Math.max(0, Number(socket.bufferedAmount))
        : 0;
    const admittedBytes = Math.max(pendingBytes, bufferedBytes) + payloadBytes;
    if (admittedBytes > SOCKET_OUTBOUND_HIGH_WATER_BYTES) {
        socket.terminate?.();
        return Promise.reject(createSocketMessageError(
            'SOCKET_BACKPRESSURE_LIMIT',
            'Socket outbound high-water limit exceeded',
            null,
            { socketId: socket?.id, payloadBytes, admittedBytes }
        ));
    }
    pendingOutboundBytesBySocket.set(socket, pendingBytes + payloadBytes);

    return new Promise((resolve, reject) => {
        const rejectSend = (cause) => {
            reject(createSocketMessageError(
                'SOCKET_SEND_FAILED',
                'Failed to send socket message',
                cause,
                { socketId: socket?.id }
            ));
        };
        const releaseAdmission = () => {
            const remaining = Math.max((pendingOutboundBytesBySocket.get(socket) || 0) - payloadBytes, 0);
            if (remaining === 0) {
                pendingOutboundBytesBySocket.delete(socket);
            } else {
                pendingOutboundBytesBySocket.set(socket, remaining);
            }
        };
        try {
            socket.send(payload, (error) => {
                releaseAdmission();
                if (error) {
                    rejectSend(error);
                    return;
                }
                resolve({ success: true });
            });
        } catch (err) {
            releaseAdmission();
            rejectSend(err);
        }
    });
}

function sanitizeErrorMessage(message) {
    if (!message || typeof message !== 'string') {
        return 'An error occurred';
    }

    // Remove sensitive information patterns
    const sanitized = message
        .replace(/\b(?:password|token|secret|key|hash)\b[=:\s]*[^\s]+/gi, '[REDACTED]')
        .replace(/\b(?:file|path|directory)[=:\s]+[^\s]+/gi, '[PATH_REDACTED]')
        .replace(/\berror[=:\s]*[^\s]+/gi, 'error')
        .replace(/\b(?:database|db|sql)\s+error[^.]*\./gi, 'Database error.')
        .trim();

    // Keep error reasons intact after sensitive-value redaction; collapsing
    // messages into generic strings hides the failing root cause.
    if (sanitized.startsWith('Conversation access denied:')) {
        return sanitized;
    }
    if (sanitized.toLowerCase().includes('required permission missing')) {
        return `Authorization denied for requested permission: ${sanitized}`;
    }
    if (sanitized.toLowerCase().includes('permission') || sanitized.toLowerCase().includes('access denied')) {
        return `Authorization denied: ${sanitized}`;
    }

    return sanitized.length > 0 ? sanitized : 'An error occurred';
}

function sendError(socket, { code, message, id = null, details = null }) {
    const sanitizedMessage = sanitizeErrorMessage(message);
    if (isExpectedSocketHandlerError({ code, message })) {
        if (logger.debug.enabled) {
            logger.debug(`Socket error: ${code} - ${message}`, { socketId: socket?.id, details });
        }
    } else if (logger.warn.enabled) {
        logger.warn(`Socket error: ${code} - ${message}`, { socketId: socket?.id, details });
    }
    const error = { code, message: sanitizedMessage };
    if (details !== null && details !== undefined) {
        error.details = details;
    }
    const response = {
        event: 'error',
        error
    };
    if (id !== null && id !== undefined) {
        response.id = id;
    }
    return sendSocketMessage(socket, response);
}

function readCanonicalRoomString(room, propertyName) {
    if (!room || typeof room !== 'object') {
        throw new Error('[socketMessageUtils] Listed room must be an object');
    }

    const value = room[propertyName];
    if (typeof value !== 'string' || value.trim() === '') {
        throw new Error(`[socketMessageUtils] Listed room is missing canonical ${propertyName}`);
    }

    return value.trim();
}

function readCanonicalPositiveInteger(room, propertyName) {
    if (!room || typeof room !== 'object') {
        throw new Error('[socketMessageUtils] Listed room must be an object');
    }

    const value = room[propertyName];
    if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error(`[socketMessageUtils] Listed room is missing canonical positive ${propertyName}`);
    }

    return value;
}

function readCanonicalTimestamp(room, propertyName) {
    if (!room || typeof room !== 'object') {
        throw new Error('[socketMessageUtils] Listed room must be an object');
    }

    return isoTimestamp(room[propertyName], `[socketMessageUtils] Listed room ${propertyName}`);
}

function readRoomRecordCanonicalFields(room) {
    return {
        roomId: readCanonicalRoomString(room, 'id'),
        name: readCanonicalRoomString(room, 'name'),
        roomType: readCanonicalRoomString(room, 'room_type').toLowerCase(),
        encryptionMode: readCanonicalRoomString(room, 'encryption_mode'),
        maxFileSize: readCanonicalPositiveInteger(room, 'max_file_size')
    };
}

function readRoomRecordViewerFields(room, members) {
    const { roomId, name, roomType, encryptionMode, maxFileSize } = readRoomRecordCanonicalFields(room);
    const isPrivate = room?.is_private === true || room?.is_private === 1;
    const privateRoomKind = isPrivate ? readCanonicalRoomString(room, 'private_room_kind') : null;
    return {
        roomId,
        name,
        roomType,
        encryptionMode,
        maxFileSize,
        isPrivate,
        privateRoomKind,
        members: isPrivate ? members : [],
        peerCount: 0,
        peers: []
    };
}

async function serializeRoomRecordForViewer(room, members, viewerUserId) {
    const fields = readRoomRecordViewerFields(room, members);
    const joinAccess = await evaluateRoomAccess({ userId: viewerUserId, roomId: fields.roomId, action: 'join', surface: 'room_directory' });
    return assertExactClientRoomDTO({ ...fields, canJoin: joinAccess.allowed }, 'Serialized client room DTO');
}

function serializeRoomRecordForAdmin(room, memberCount, occupancy) {
    const { roomId, name, roomType, maxFileSize } = readRoomRecordCanonicalFields(room);
    // max_participants and created_at are only selected on the admin listing
    // path (getAllRooms); insert/update RETURNING records omit both, so
    // neither is a canonical field.
    const maxParticipants = readCanonicalPositiveInteger(room, 'max_participants');
    const createdAt = readCanonicalTimestamp(room, 'created_at');

    return assertExactAdminRoomDTO({
        roomId,
        name,
        roomType,
        maxFileSize,
        isPrivate: room.is_private === true || room.is_private === 1,
        privateRoomKind: room.is_private === true || room.is_private === 1 ? readCanonicalRoomString(room, 'private_room_kind') : null,
        maxParticipants,
        memberCount,
        occupancy,
        createdAt
    }, 'Serialized admin room DTO');
}

function computeLiveRoomOccupancy(roomId) {
    const liveRoom = allRooms.get(roomId);
    if (!liveRoom || liveRoom._isTextOnly) {
        return 0;
    }
    return Array.from(liveRoom._getJoinedPeers()).length;
}

// Serializes one listed room's viewer-independent fields including live voice-room peer
// state. The result is identical for every viewer who can see the room
// (private-room members are room-scoped, not viewer-scoped), which is what
// lets buildListedRoomsSnapshotsForViewers serialize each room exactly once
// and share the DTO across all snapshots in a broadcast.
function serializeListedRoomWithLiveState(room, membersByRoomId, livePeersByRoomId) {
    const roomIsPrivate = room?.is_private === true || room?.is_private === 1;
    const members = roomIsPrivate ? (membersByRoomId.get((room?.id ?? '')) || []) : [];
    const serializedRoom = readRoomRecordViewerFields(room, members);
    const livePeers = livePeersByRoomId.get(serializedRoom.roomId);

    if (!livePeers) {
        return serializedRoom;
    }

    serializedRoom.peers = livePeers.map((peer) => {
        const peerUserId = typeof peer.user?.id === 'string' ? peer.user.id : '';
        if (!peerUserId) {
            throw new Error(`[socketMessageUtils] Cannot serialize room peer ${peer.id} without authenticated userId in room ${serializedRoom.roomId}`);
        }
        return {
            id: peer.id,
            userId: peerUserId,
            displayName: peer.displayName,
            avatarUrl: peer.user.avatarUrl,
            avatarVersion: peer.user.avatarVersion,
            avatarHash: peer.user.avatarHash,
            producers: peer.producers
        };
    });
    serializedRoom.peerCount = serializedRoom.peers.length;

    return serializedRoom;
}

function captureLiveRoomPeers() {
    const livePeersByRoomId = new Map();
    for (const [roomId, liveRoom] of allRooms) {
        if (liveRoom._isTextOnly) {
            continue;
        }
        livePeersByRoomId.set(roomId, Array.from(liveRoom._getJoinedPeers()).map((peer) => ({
            id: peer.id,
            user: peerConnections.get(peer.id)?.user,
            displayName: peer.data.displayName,
            producers: Array.from(peer.data.producers.values()).map((producer) => ({
                id: producer.id,
                kind: producer.kind,
                appData: peer.data.producerAppDataMap?.get(producer.id) || producer.appData
            }))
        })));
    }
    return livePeersByRoomId;
}

function captureListedRoomsDirectory(userIds) {
    const capture = roomDirectoryCaptureTail.then(async () => {
        roomDirectoryRevision += 1;
        const directoryRevision = roomDirectoryRevision;
        const { snapshotsByUserId, removedRoomsByUserId } = await buildListedRoomsSnapshotsForViewers(userIds, captureLiveRoomPeers());
        return { directoryRevision, snapshotsByUserId, removedRoomsByUserId };
    });
    roomDirectoryCaptureTail = capture.then(() => undefined, () => undefined);
    return capture;
}

async function readListedRoomsDirectory(normalizedUserIds) {
    const transaction = db().transaction();
    const snapshotTransaction = isPostgres() ? transaction.setIsolationLevel('repeatable read') : transaction;
    return await snapshotTransaction.execute(async (trx) => {
        const accessibleRoomsByUserId = await listAccessibleRoomsForUsers({ userIds: normalizedUserIds, action: 'view', trx });
        const joinableRoomsByUserId = await listAccessibleRoomsForUsers({ userIds: normalizedUserIds, action: 'join', trx });
        const unionRoomsById = new Map();
        for (const accessibleRooms of accessibleRoomsByUserId.values()) {
            for (const room of accessibleRooms) {
                const roomId = (room?.id ?? '');
                if (!unionRoomsById.has(roomId)) {
                    unionRoomsById.set(roomId, room);
                }
            }
        }

        // Fetch the memberships of visible private rooms in a single batch.
        const privateRoomIds = Array.from(unionRoomsById.values())
            .filter((room) => room?.is_private === true || room?.is_private === 1)
            .map((room) => (room?.id ?? ''))
            .filter(Boolean);
        const membersByRoomId = privateRoomIds.length > 0
            ? await roomsDb.getPrivateRoomMembersForRoomIds(privateRoomIds, trx)
            : new Map();
        const removals = await trx.selectFrom('room_member_removals as removal')
            .innerJoin('rooms as room', 'room.id', 'removal.room_id')
            .leftJoin('e2ee_group_events as boundary', 'boundary.event_id', 'removal.history_end_event_id')
            .select(['removal.user_id', 'removal.room_id', 'room.name', 'room.room_type', 'removal.history_boundary_state', 'removal.history_end_event_id', 'boundary.mls_group_id as boundary_mls_group_id', 'boundary.epoch as boundary_epoch'])
            .where('removal.user_id', 'in', normalizedUserIds).where('room.status', '=', 'ENABLED')
            .orderBy('removal.room_id', 'asc').execute();
        const removedRoomsByUserId = new Map(normalizedUserIds.map(userId => [userId, []]));
        for (const row of removals) {
            const end = removedRoomHistoryEndEventId({ historyBoundaryState: row.history_boundary_state, historyEndEventId: row.history_end_event_id, roomType: row.room_type });
            removedRoomsByUserId.get(row.user_id).push({ roomId: row.room_id, name: row.name, roomType: row.room_type,
                historyTransfer: end === null ? 'not-available' : 'offered',
                retainedMailbox: end === null || row.boundary_mls_group_id === null ? null
                    : { mlsGroupId: encodeBase64Url(row.boundary_mls_group_id), throughEpoch: Number(row.boundary_epoch), historyEndEventId: String(end) } });
        }

        return { accessibleRoomsByUserId, joinableRoomsByUserId, unionRoomsById, membersByRoomId, removedRoomsByUserId };
    });
}

// Serialize each distinct room once for this batch of viewers.
async function buildListedRoomsSnapshotsForViewers(userIds, livePeersByRoomId) {
    const normalizedUserIds = Array.from(new Set((Array.isArray(userIds) ? userIds : [])
        .map((userId) => (userId ?? ''))
        .filter(Boolean)));
    const snapshotsByUserId = new Map();
    if (normalizedUserIds.length === 0) {
        return { snapshotsByUserId, removedRoomsByUserId: new Map() };
    }

    const {
        accessibleRoomsByUserId,
        joinableRoomsByUserId,
        unionRoomsById,
        membersByRoomId,
        removedRoomsByUserId
    } = await readListedRoomsDirectory(normalizedUserIds);

    const dtoByRoomId = new Map();
    for (const [roomId, room] of unionRoomsById) {
        dtoByRoomId.set(roomId, serializeListedRoomWithLiveState(room, membersByRoomId, livePeersByRoomId));
    }

    for (const userId of normalizedUserIds) {
        const joinableRoomIds = new Set((joinableRoomsByUserId.get(userId) || []).map((room) => (room?.id ?? '')));
        const snapshot = (accessibleRoomsByUserId.get(userId) || []).map((room) => {
            const roomId = (room?.id ?? '');
            return { ...dtoByRoomId.get(roomId), canJoin: joinableRoomIds.has(roomId) };
        });
        assertExactClientRoomDTOList(snapshot, 'Listed rooms snapshot');
        snapshotsByUserId.set(userId, snapshot);
    }

    return { snapshotsByUserId, removedRoomsByUserId };
}

async function buildListedRoomsSnapshotForViewer(userId) {
    const normalizedUserId = (userId ?? '');
    if (!normalizedUserId) {
        throw new Error('[socketMessageUtils] buildListedRoomsSnapshotForViewer requires a userId');
    }
    const { directoryRevision, snapshotsByUserId, removedRoomsByUserId } = await captureListedRoomsDirectory([normalizedUserId]);
    return { directoryRevision, rooms: snapshotsByUserId.get(normalizedUserId) || [], removedRooms: removedRoomsByUserId.get(normalizedUserId) ?? [] };
}

async function buildAdminRoomsList() {
    const rooms = await roomsDb.getAllRooms();
    const memberCounts = await roomsDb.getRoomMemberCounts(rooms.map((room) => room.id));
    const snapshot = rooms.map((room) => {
        const roomId = (room?.id ?? '');
        const memberCount = memberCounts.get(roomId) ?? 0;
        return serializeRoomRecordForAdmin(room, memberCount, computeLiveRoomOccupancy(roomId));
    });
    assertExactAdminRoomDTOList(snapshot, 'Admin rooms snapshot');
    return snapshot;
}

// Serializes the per-user roomsChanged payload strings for one directory
// revision. Shared by the broadcast and targeted paths so the DTO/assert/
// stringify contract cannot drift between them.
function buildRoomsChangedPayloadsByUserId({ data, directoryRevision, snapshotsByUserId, removedRoomsByUserId }) {
    const payloadByUserId = new Map();
    for (const [userId, rooms] of snapshotsByUserId) {
        const removedRooms = removedRoomsByUserId.get(userId) ?? [];
        const dto = assertExactFields({
            ...data,
            rooms,
            removedRooms,
            directoryRevision
        }, ROOMS_CHANGED_DTO_FIELDS, 'roomsChanged DTO');
        assertExactClientRoomDTOList(dto.rooms, 'roomsChanged DTO rooms');
        assertExactRemovedRoomDTOList(dto.removedRooms, 'roomsChanged DTO removedRooms');
        payloadByUserId.set(userId, JSON.stringify({
            event: 'roomsChanged',
            data: dto
        }));
    }
    return payloadByUserId;
}

async function broadcastRoomsChanged(data = {}) {
    assertExactFields(data, ROOMS_CHANGED_METADATA_FIELDS, 'roomsChanged metadata');
    const startedAtMs = Date.now();

    // Count each excluded connection when preparing the broadcast.
    const targets = [];
    const skips = { noSocket: 0, socketNotOpen: 0, noUserId: 0 };
    for (const peer of peerConnections.values()) {
        const socket = peer?.socket || null;
        const userId = (peer?.user?.id || '');
        if (!socket) {
            skips.noSocket += 1;
            continue;
        }
        if (socket.readyState !== 1) {
            skips.socketNotOpen += 1;
            continue;
        }
        if (!userId) {
            skips.noUserId += 1;
            continue;
        }
        targets.push({ socket, userId });
    }

    const { directoryRevision, snapshotsByUserId, removedRoomsByUserId } = await captureListedRoomsDirectory(targets.map((target) => target.userId));
    const buildMs = Date.now() - startedAtMs;
    const payloadByUserId = buildRoomsChangedPayloadsByUserId({ data, directoryRevision, snapshotsByUserId, removedRoomsByUserId });

    const sendStartedAtMs = Date.now();
    const sendResults = await Promise.allSettled(targets.map(async ({ socket, userId }) => {
        const payload = payloadByUserId.get(userId);
        if (payload === undefined) {
            // Every collected target userId was passed to the snapshot builder;
            // a missing payload is an invariant violation, not a skippable peer.
            throw createSocketMessageError(
                'ROOMS_CHANGED_SNAPSHOT_MISSING',
                'roomsChanged broadcast built no snapshot for a collected target user',
                null,
                { userId }
            );
        }
        await sendSocketMessage(socket, payload);
    }));
    const failures = sendResults.filter(({ status }) => status === 'rejected').map(({ reason }) => reason);

    if (failures.length > 0) {
        const error = new AggregateError(failures, `Failed to broadcast roomsChanged to ${failures.length} peer(s)`);
        error.code = 'ROOMS_CHANGED_BROADCAST_FAILED';
        throw error;
    }

    if (logger.debug.enabled) {
        const sendMs = Date.now() - sendStartedAtMs;
        logger.debug('Broadcasted roomsChanged snapshot', {
            directoryRevision,
            reason: data.reason ?? null,
            roomId: data.roomId ?? null,
            connectionCount: targets.length,
            userCount: snapshotsByUserId.size,
            roomCount: Math.max(0, ...Array.from(snapshotsByUserId.values(), (rooms) => rooms.length)),
            buildMs,
            sendMs,
            totalMs: Date.now() - startedAtMs,
            skippedNoSocket: skips.noSocket,
            skippedSocketNotOpen: skips.socketNotOpen,
            skippedNoUserId: skips.noUserId
        });
    }
}

// Targeted roomsChanged for private-room paths. Unlike broadcastRoomsChanged (which spreads the
// metadata — including `roomId` — to EVERY connected peer and would leak a private roomId to
// non-members), this delivers only to the given users' connections. One userId may hold multiple
// peer connections (peerManager keys by peerId), so every connection of a target user is notified,
// and each viewer's room snapshot is built once and reused across their connections.
async function sendRoomsChangedToUsers(userIds, data = {}) {
    assertExactFields(data, ROOMS_CHANGED_METADATA_FIELDS, 'roomsChanged metadata');
    const startedAtMs = Date.now();
    const targetUserIds = new Set((Array.isArray(userIds) ? userIds : [])
        .map((id) => (id ?? ''))
        .filter(Boolean));
    if (targetUserIds.size === 0) {
        return;
    }

    const targets = [];
    for (const peer of peerConnections.values()) {
        const socket = peer?.socket || null;
        const userId = (peer?.user?.id || '');
        if (!socket || socket.readyState !== 1 || !userId || !targetUserIds.has(userId)) {
            continue;
        }
        targets.push({ socket, userId });
    }

    const { directoryRevision, snapshotsByUserId, removedRoomsByUserId } = await captureListedRoomsDirectory(targets.map((target) => target.userId));
    const buildMs = Date.now() - startedAtMs;
    const payloadByUserId = buildRoomsChangedPayloadsByUserId({ data, directoryRevision, snapshotsByUserId, removedRoomsByUserId });

    const sendResults = await Promise.allSettled(targets.map(async ({ socket, userId }) => {
        const payload = payloadByUserId.get(userId);
        if (payload === undefined) {
            throw createSocketMessageError(
                'ROOMS_CHANGED_SNAPSHOT_MISSING',
                'targeted roomsChanged built no snapshot for a collected target user',
                null,
                { userId }
            );
        }
        await sendSocketMessage(socket, payload);
    }));
    const failures = sendResults.filter(({ status }) => status === 'rejected').map(({ reason }) => reason);

    if (failures.length > 0) {
        const error = new AggregateError(failures, `Failed to send roomsChanged to ${failures.length} connection(s)`);
        error.code = 'ROOMS_CHANGED_SEND_FAILED';
        throw error;
    }

    if (logger.debug.enabled) {
        logger.debug('Sent targeted roomsChanged snapshot', {
            directoryRevision,
            reason: data.reason ?? null,
            roomId: data.roomId ?? null,
            userCount: snapshotsByUserId.size,
            connectionCount: targets.length,
            buildMs,
            totalMs: Date.now() - startedAtMs
        });
    }
}

const sanitizeInput = {
    messageContent: (content) => {
        if (!content || typeof content !== 'string') return null;
        if (content.length > 10000) return null;
        const sanitized = content
            .replace(/\0/g, '')
            .replace(/[\x01-\x08\x0B-\x0C\x0E-\x1F\x7F]/g, '')
            .trim();
        return sanitized.length > 0 ? sanitized : null;
    },
    name: (name) => {
        if (!name || typeof name !== 'string') return null;
        if (name.length > 200) return null;
        const sanitized = name
            .replace(/[<>\"'&\0]/g, '')
            .replace(/[\x00-\x1F\x7F]/g, '')
            .trim();
        return sanitized.length > 0 ? sanitized : null;
    },
    validateUser: (user) => {
        if (!user || typeof user !== 'object' || !user.id || typeof user.id !== 'string') {
            return false;
        }
        const userId = user.id;
        if (userId.length === 0 || userId.length > 100) {
            return false;
        }
        if (/<|>|"|'|&|<script|javascript:|data:|vbscript:/.test(userId)) {
            return false;
        }
        return /^[a-zA-Z0-9\-_.@]+$/.test(userId);
    }
};

// RBAC permission checker singleton for socket layer
const { can } = createPermissionChecker({ cacheMode: 'shared' });

export {
    sendSocketMessage,
    sendSocketOutcome,
    isSocketOutcomeDeliveryAllowed,
    authenticatedSocketMessageQueues,
    sendError,
    sanitizeErrorMessage,
    serializeRoomRecordForViewer,
    buildListedRoomsSnapshotForViewer,
    buildAdminRoomsList,
    broadcastRoomsChanged,
    sendRoomsChangedToUsers,
    sanitizeInput,
    can
};

import {
    assertNoForbiddenRoomDTOFields
} from '../../../shared/roomDtoForbiddenFields.mjs';
import {
    assertExactClientRoomDTO
} from '../../../shared/roomDtoContract.mjs';

const SOURCE = 'client-v2-room-directory-event-owner';

const ROOM_DIRECTORY_EVENTS = new Set([
    'roomsChanged',
    'roomDeleted',
    'roomRenamed',
    'peerClosed'
]);
function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function normalizeString(value) {
    return (value ?? '');
}

function requireFunction(value, label) {
    if (typeof value !== 'function') {
        throw new Error(`[ClientV2] createRoomDirectoryEventOwner requires ${label}`);
    }
    return value;
}

function requireRoomDirectoryManager(roomDirectoryManager) {
    if (
        !roomDirectoryManager
        || typeof roomDirectoryManager.applyListedRoomsSnapshot !== 'function'
        || typeof roomDirectoryManager.getAdmittedDirectoryRevision !== 'function'
    ) {
        throw new Error('[ClientV2] Room directory event owner requires RoomDirectoryManager listed-room snapshot APIs');
    }
    return roomDirectoryManager;
}

function validateRoomDirectoryRoomDTO(room, index) {
    assertNoForbiddenRoomDTOFields(room, `[ClientV2] RoomDirectoryRoomDTO rooms[${index}]`, {
        recursive: false
    });
    assertExactClientRoomDTO(room, `[ClientV2] RoomDirectoryRoomDTO rooms[${index}]`);
    const roomId = normalizeString(room.roomId);
    if (!roomId) {
        throw new Error(`[ClientV2] RoomDirectoryRoomDTO rooms[${index}] requires roomId`);
    }
}

export function createRoomDirectoryEventOwner(options = {}) {
    const { socketGateway, roomEngines } = options;
    if (
        !socketGateway ||
        typeof socketGateway.subscribeInboundEvents !== 'function' ||
        typeof socketGateway.subscribe !== 'function' ||
        typeof socketGateway.getState !== 'function'
    ) {
        throw new Error('[ClientV2] createRoomDirectoryEventOwner requires socketGateway ingress and state subscriptions');
    }
    if (!roomEngines || typeof roomEngines !== 'object' || Array.isArray(roomEngines)) {
        throw new Error('[ClientV2] createRoomDirectoryEventOwner requires roomEngines');
    }

    const getRoomDirectoryManager = requireFunction(roomEngines.getRoomDirectoryManager, 'roomEngines.getRoomDirectoryManager');
    const getClientId = requireFunction(roomEngines.getClientId, 'roomEngines.getClientId');
    const getConnectionSocket = requireFunction(roomEngines.getConnectionSocket, 'roomEngines.getConnectionSocket');
    const refreshRooms = requireFunction(roomEngines.refreshRooms, 'roomEngines.refreshRooms');
    const getActiveVoiceSession = requireFunction(roomEngines.getActiveVoiceSession, 'roomEngines.getActiveVoiceSession');
    const presentVoiceSessionEnded = requireFunction(roomEngines.presentVoiceSessionEnded, 'roomEngines.presentVoiceSessionEnded');
    const retireVoiceRoomForAccessLoss = requireFunction(
        roomEngines.retireVoiceRoomForAccessLoss,
        'roomEngines.retireVoiceRoomForAccessLoss'
    );

    let activeOwnerRun = null;
    let unsubscribeInbound = null;
    let unsubscribeGatewayState = null;
    let connectionGeneration = 0;
    const diagnostics = {
        ready: false,
        source: SOURCE,
        owner: SOURCE,
        connectionGeneration: 0,
        connectionGenerationResetCount: 0,
        acceptedEventCount: 0,
        appliedSnapshotCount: 0,
        staleSnapshotSkipCount: 0,
        lastAppliedDirectoryRevision: 0,
        refreshCount: 0,
        leaveDeletedRoomCount: 0,
        leaveAccessRevokedRoomCount: 0,
        retireClosedPeerRoomCount: 0,
        closedPeerWithoutVoiceSessionCount: 0,
        lastEvent: null
    };

    function observeGatewayState(gatewayState = {}) {
        const nextGeneration = Number(gatewayState.connectionGeneration);
        if (!Number.isSafeInteger(nextGeneration) || nextGeneration < 1 || nextGeneration === connectionGeneration) {
            return;
        }
        connectionGeneration = nextGeneration;
        diagnostics.connectionGeneration = nextGeneration;
        diagnostics.connectionGenerationResetCount += 1;
        diagnostics.lastAppliedDirectoryRevision = 0;
    }

    function markAccepted(envelope) {
        diagnostics.acceptedEventCount += 1;
        diagnostics.lastEvent = {
            eventName: envelope.event,
            direction: envelope.direction,
            connectionGeneration: envelope.connectionGeneration,
            receivedAt: envelope.receivedAt,
            source: envelope.source,
            sourceDomain: envelope.sourceDomain
        };
        socketGateway.recordInboundEventAccepted?.({
            ...envelope,
            canonicalName: envelope.canonicalName || 'ClientV2RoomDirectoryEvent'
        });
    }

    async function applyRoomsChangedSnapshot(envelope) {
        const ownerRun = activeOwnerRun;
        const rooms = envelope.data?.rooms;
        if (!Array.isArray(rooms)) {
            throw new Error('[ClientV2] roomsChanged requires canonical rooms array');
        }
        const removedRooms = envelope.data?.removedRooms;
        if (!Array.isArray(removedRooms)) throw new TypeError('[ClientV2] roomsChanged requires removedRooms');
        const directoryRevision = Number(envelope.data?.directoryRevision);
        if (!Number.isSafeInteger(directoryRevision) || directoryRevision < 1) {
            throw new Error('[ClientV2] roomsChanged requires a positive integer directoryRevision');
        }
        const roomDirectoryManager = requireRoomDirectoryManager(getRoomDirectoryManager());
        socketGateway.assertConnectionGeneration?.(
            envelope.connectionGeneration,
            'RoomDirectoryEventOwner.applyRoomsChangedSnapshot start'
        );
        if (directoryRevision <= roomDirectoryManager.getAdmittedDirectoryRevision(envelope.connectionGeneration)) {
            diagnostics.staleSnapshotSkipCount += 1;
            return;
        }
        rooms.forEach(validateRoomDirectoryRoomDTO);

        const activeVoiceSession = getActiveVoiceSession();
        const activeVoiceRoomId = normalizeString(activeVoiceSession?.roomId);
        const activeVoiceRoomStillListed = activeVoiceRoomId
            ? rooms.some((room) => normalizeString(room.roomId) === activeVoiceRoomId)
            : true;
        if (
            activeVoiceSession
            && activeVoiceSession.hiddenRoom !== true
            && activeVoiceRoomId
            && !activeVoiceRoomStillListed
            && isActiveVoiceRoom(activeVoiceRoomId)
        ) {
            const result = await retireVoiceRoomForAccessLoss({ reason: 'room-access-revoked', roomId: activeVoiceRoomId });
            socketGateway.assertConnectionGeneration?.(
                envelope.connectionGeneration,
                'RoomDirectoryEventOwner.applyRoomsChangedSnapshot access loss'
            );
            if (result.disposition !== 'already-retired') presentVoiceSessionEnded({ reason: 'room-access-revoked' });
            diagnostics.leaveAccessRevokedRoomCount += 1;
        }

        // Membership-loss detection and MLS retirement live inside the shared
        // snapshot apply — every apply path gets them, not just this one.
        const appliedRooms = await roomDirectoryManager.applyListedRoomsSnapshot(rooms, getClientId(), {
            source: SOURCE,
            connectionGeneration: envelope.connectionGeneration,
            directoryRevision,
            removedRooms,
            isPublisherCurrent: () => activeOwnerRun === ownerRun,
            assertBeforeApply: () => socketGateway.assertConnectionGeneration?.(
                envelope.connectionGeneration,
                'RoomDirectoryEventOwner.applyRoomsChangedSnapshot commit'
            )
        });
        socketGateway.assertConnectionGeneration?.(
            envelope.connectionGeneration,
            'RoomDirectoryEventOwner.applyRoomsChangedSnapshot'
        );
        if (appliedRooms === null) {
            diagnostics.staleSnapshotSkipCount += 1;
            return;
        }
        diagnostics.appliedSnapshotCount += 1;
        diagnostics.lastAppliedDirectoryRevision = directoryRevision;
    }

    function isActiveVoiceRoom(roomId) {
        const activeVoiceSession = getActiveVoiceSession();
        if (!activeVoiceSession) {
            return false;
        }
        if (typeof activeVoiceSession.isInVoiceRoom !== 'function') {
            throw new Error('[ClientV2] Active VoiceSession is missing isInVoiceRoom for room deletion handling');
        }
        return activeVoiceSession.isInVoiceRoom(roomId) === true;
    }

    async function refreshRoomsFor(reason) {
        const socket = getConnectionSocket();
        if (!socket) {
            throw new Error(`[ClientV2] Cannot refresh room directory for ${reason}: connection socket is unavailable`);
        }

        // In-flight coalescing lives in the shared RoomDirectoryManager.refreshRooms
        // coordinator; callers just invoke it.
        diagnostics.refreshCount += 1;
        return await refreshRooms(socket, getClientId());
    }

    async function processDeletedRoom(envelope) {
        const roomId = normalizeString(envelope.data?.roomId);
        if (!roomId) {
            throw new Error('[ClientV2] roomDeleted requires roomId');
        }

        if (isActiveVoiceRoom(roomId)) {
            const result = await retireVoiceRoomForAccessLoss({ reason: 'room-deleted', roomId });
            socketGateway.assertConnectionGeneration?.(
                envelope.connectionGeneration,
                'RoomDirectoryEventOwner.processDeletedRoom'
            );
            if (result.disposition !== 'already-retired') presentVoiceSessionEnded({ reason: 'room-deleted' });
            diagnostics.leaveDeletedRoomCount += 1;
        }
        await refreshRoomsFor('room-deleted');
        socketGateway.assertConnectionGeneration?.(
            envelope.connectionGeneration,
            'RoomDirectoryEventOwner.processDeletedRoom refresh'
        );
    }

    async function processClosedPeer(envelope) {
        if (envelope.direction !== 'push') {
            throw new Error('[ClientV2] peerClosed is owned by the room directory only as a server push');
        }
        const { roomId, peerId, reason } = envelope.data;
        if (!isActiveVoiceRoom(roomId)) {
            diagnostics.closedPeerWithoutVoiceSessionCount += 1;
            return;
        }
        const activeVoiceSession = getActiveVoiceSession();
        if (activeVoiceSession.peerId !== peerId) {
            throw new Error(`[ClientV2] peerClosed names peer ${peerId}, not the active voice peer ${activeVoiceSession.peerId}`);
        }
        const result = await retireVoiceRoomForAccessLoss({ reason, roomId });
        socketGateway.assertConnectionGeneration?.(
            envelope.connectionGeneration,
            'RoomDirectoryEventOwner.processClosedPeer'
        );
        if (result.disposition !== 'already-retired') presentVoiceSessionEnded({ reason: reason });
        diagnostics.retireClosedPeerRoomCount += 1;
    }

    async function processRenamedRoom(envelope) {
        const roomId = normalizeString(envelope.data?.roomId);
        const newName = normalizeString(envelope.data?.newName);
        if (!roomId || !newName) {
            throw new Error('[ClientV2] roomRenamed requires roomId and newName');
        }
        await refreshRoomsFor('room-renamed');
        socketGateway.assertConnectionGeneration?.(
            envelope.connectionGeneration,
            'RoomDirectoryEventOwner.processRenamedRoom'
        );
    }

    async function handleInboundEvent(envelope = {}) {
        const eventName = normalizeString(envelope.event);
        if (!ROOM_DIRECTORY_EVENTS.has(eventName)) {
            return;
        }

        markAccepted(envelope);
        if (eventName === 'roomsChanged') {
            await applyRoomsChangedSnapshot(envelope);
            return;
        }
        if (eventName === 'roomDeleted') {
            await processDeletedRoom(envelope);
            return;
        }
        if (eventName === 'peerClosed') {
            await processClosedPeer(envelope);
            return;
        }
        await processRenamedRoom(envelope);
    }

    function start() {
        if (activeOwnerRun) {
            return;
        }

        observeGatewayState(socketGateway.getState());
        unsubscribeGatewayState = socketGateway.subscribe(observeGatewayState);
        unsubscribeInbound = socketGateway.subscribeInboundEvents(handleInboundEvent, {
            owner: SOURCE
        });
        activeOwnerRun = Object.freeze({ source: SOURCE });
        diagnostics.ready = true;
    }

    function stop() {
        activeOwnerRun = null;
        unsubscribeInbound?.();
        unsubscribeGatewayState?.();
        unsubscribeInbound = null;
        unsubscribeGatewayState = null;
        diagnostics.ready = false;
    }

    const api = Object.freeze({
        start,
        stop,
        getDiagnostics() {
            return clone(diagnostics);
        }
    });

    start();
    return api;
}

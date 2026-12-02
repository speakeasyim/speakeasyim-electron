import { assertExactClientRoomDTO } from '../../../../shared/roomDtoContract.mjs';
import { createUserByIdRecord, hasOwn, normalizeId } from '../appStore/internal.js';
import { normalizeRuntimeString, requireCanonicalRuntimeRoomId } from './runtimeStatePrimitives.js';

function normalizeRuntimeUser(user) {
    if (!user || typeof user !== 'object') {
        return null;
    }

    const id = normalizeRuntimeString(user.id);
    if (!id) {
        return null;
    }

    return {
        id,
        email: typeof user.email === 'string' ? user.email : null,
        name: typeof user.name === 'string' ? user.name : null,
        displayName: typeof user.displayName === 'string' ? user.displayName : null,
        avatarUrl: typeof user.avatarUrl === 'string' ? user.avatarUrl : null
    };
}

function normalizeRuntimePeer(peer) {
    if (!peer || typeof peer !== 'object') {
        return null;
    }

    const peerId = normalizeRuntimeString(peer.id);
    if (!peerId) {
        return null;
    }
    const displayName = normalizeRuntimeString(peer.displayName);
    if (!displayName) {
        throw new Error(`[ClientV2] Runtime sync room peer ${peerId} is missing canonical displayName`);
    }

    return {
        id: peerId,
        userId: normalizeRuntimeString(peer.userId) || null,
        name: displayName
    };
}

function resolveRuntimeRoomEncryptionMode(roomType) {
    const normalizedRoomType = normalizeRuntimeString(roomType).toLowerCase();
    if (normalizedRoomType === 'text') {
        return 'mls_v2';
    }
    if (normalizedRoomType === 'forum') {
        return 'plaintext_forum';
    }
    if (normalizedRoomType === 'voice') {
        return 'media_mls_v1';
    }
    throw new Error(`[ClientV2] Runtime room type ${normalizedRoomType || '(missing)'} has no encryption mode`);
}

function normalizeRuntimeRoom(room) {
    assertExactClientRoomDTO(room, '[ClientV2] Runtime sync room DTO');

    const roomId = requireCanonicalRuntimeRoomId(room.roomId, 'Runtime sync room DTO');
    const peers = room.peers.map(normalizeRuntimePeer);

    return {
        roomId,
        name: normalizeRuntimeString(room.name),
        roomType: room.roomType,
        encryptionMode: room.encryptionMode,
        maxFileSize: room.maxFileSize,
        isPrivate: room.isPrivate,
        privateRoomKind: room.privateRoomKind,
        members: room.members,
        canJoin: room.canJoin,
        peerCount: room.peerCount,
        peers
    };
}

const RUNTIME_VOICE_STATE_BY_SESSION_LIFECYCLE = Object.freeze({
    joining: 'joining',
    active: 'joined',
    retiring: 'retiring'
});

function normalizeRuntimeVoiceState(activeVoiceSession, realtimeSession) {
    const retirements = realtimeSession?.getRetirements({ includeSuperseded: false }) ?? [];
    const retirementFaults = retirements.filter(retirement => retirement.local.state === 'failed' || retirement.peerReceipt.state === 'failed');
    const stateManager = activeVoiceSession?.stateManager || null;
    const activeRoomId = normalizeRuntimeString(stateManager?.roomId) || null;
    if (!activeRoomId) {
        return {
            activeRoomId: null,
            roomName: null,
            peerId: null,
            hiddenRoom: false,
            state: retirementFaults.length ? 'needs-rejoin' : 'idle',
            fault: retirementFaults[0] ?? null,
            retirements
        };
    }
    const sessionLifecycle = normalizeRuntimeString(activeVoiceSession?.sessionLifecycleState);
    const lifecycleState = RUNTIME_VOICE_STATE_BY_SESSION_LIFECYCLE[sessionLifecycle];
    const fault = lifecycleState
        ? activeVoiceSession.mediaFault
        : Object.freeze({
            source: 'runtime-projection',
            message: `[ClientV2] Published voice session for room ${activeRoomId} has non-transitional lifecycle state: ${sessionLifecycle || 'missing'}`
        });
    return {
        activeRoomId,
        roomName: normalizeRuntimeString(activeVoiceSession?.roomName) || null,
        peerId: normalizeRuntimeString(stateManager?.peerId) || null,
        hiddenRoom: activeVoiceSession?.hiddenRoom === true,
        state: fault && lifecycleState !== 'retiring' ? 'needs-rejoin' : lifecycleState,
        fault,
        retirements
    };
}


function normalizeRuntimeLocalScreenShare(captureProviderLifecycleOwner) {
    const lifecycle = captureProviderLifecycleOwner?.getLifecycleSnapshot?.() || null;
    if (!lifecycle) {
        return null;
    }
    const provider = normalizeRuntimeString(lifecycle.provider) || null;
    const producerId = normalizeRuntimeString(lifecycle.producerId) || null;
    const audioProducerId = normalizeRuntimeString(lifecycle.audioProducerId) || null;
    const isSharing = [
        lifecycle.isCurrentlySharing,
        provider,
        producerId,
        audioProducerId,
        lifecycle.hasActiveNativeProducer,
        lifecycle.isCapturing
    ].some(Boolean);

    if (!isSharing && !producerId && !audioProducerId) {
        return null;
    }

    return {
        producerId,
        audioProducerId,
        provider,
        isSharing,
        isCapturing: lifecycle.isCapturing === true
    };
}

function normalizeRuntimeScreenWatchSession(session) {
    if (!session || typeof session !== 'object') {
        return null;
    }

    return {
        producerId: normalizeRuntimeString(session.producerId) || null,
        roomId: normalizeRuntimeString(session.roomId) || null,
        roomName: normalizeRuntimeString(session.roomName) || null,
        peerDisplayName: normalizeRuntimeString(session.peerDisplayName) || null,
        state: normalizeRuntimeString(session.state) || null,
        attached: session.attached === true,
        hasVideoTrack: Boolean(session.latestTracks?.videoTrack),
        hasAudioTrack: Boolean(session.latestTracks?.audioTrack),
        requestedVideoLayers: session.requestedVideoLayers ?? null,
        preferredVideoLayers: null,
        currentVideoLayers: null,
        videoConsumerId: null,
        audioConsumerId: null
    };
}

function normalizeRuntimeScreenSharesState(captureProviderLifecycleOwner, screenWatchManager) {
    const watchedByProducerId = {};
    if (screenWatchManager?.activeSessions instanceof Map) {
        for (const session of screenWatchManager.activeSessions.values()) {
            const normalized = normalizeRuntimeScreenWatchSession(session);
            if (normalized?.producerId) {
                watchedByProducerId[normalized.producerId] = normalized;
            }
        }
    }

    return {
        localShare: normalizeRuntimeLocalScreenShare(captureProviderLifecycleOwner),
        watchedByProducerId
    };
}

function buildRuntimeUsersState({ rooms, currentUser }) {
    const byId = createUserByIdRecord();
    const collator = new Intl.Collator(undefined, {
        sensitivity: 'base',
        numeric: true
    });

    function ensureUser(userId) {
        const normalizedUserId = normalizeId(userId);
        if (!normalizedUserId) {
            return null;
        }

        if (!hasOwn(byId, normalizedUserId)) {
            byId[normalizedUserId] = {
                id: normalizedUserId,
                name: normalizedUserId,
                displayName: normalizedUserId,
                email: null,
                avatarUrl: null,
                online: false,
                isSelf: false,
                peerIds: [],
                roomIds: [],
                directMessageRoomIds: [],
                sources: []
            };
        }

        return byId[normalizedUserId];
    }

    function pushUnique(target, values) {
        for (const value of Array.isArray(values) ? values : []) {
            const normalized = normalizeRuntimeString(value);
            if (!normalized || target.includes(normalized)) {
                continue;
            }

            target.push(normalized);
        }
    }

    function upsertUser(userId, patch = {}) {
        const record = ensureUser(userId);
        if (!record) {
            return;
        }

        const normalizedName = normalizeRuntimeString(patch.name);
        const normalizedDisplayName = normalizeRuntimeString(patch.displayName);
        const normalizedEmail = typeof patch.email === 'string' ? patch.email : null;
        const normalizedAvatarUrl = typeof patch.avatarUrl === 'string' ? patch.avatarUrl : null;

        if (normalizedName) {
            record.name = normalizedName;
        }
        if (normalizedDisplayName) {
            record.displayName = normalizedDisplayName;
        }
        if (normalizedEmail) {
            record.email = normalizedEmail;
        }
        if (normalizedAvatarUrl) {
            record.avatarUrl = normalizedAvatarUrl;
        }
        if (patch.online === true) {
            record.online = true;
        }
        if (patch.isSelf === true) {
            record.isSelf = true;
        }

        pushUnique(record.peerIds, patch.peerIds);
        pushUnique(record.roomIds, patch.roomIds);
        pushUnique(record.directMessageRoomIds, patch.directMessageRoomIds);
        pushUnique(record.sources, patch.sources);
    }

    const normalizedCurrentUser = normalizeRuntimeUser(currentUser);
    if (normalizedCurrentUser) {
        upsertUser(normalizedCurrentUser.id, {
            ...normalizedCurrentUser,
            online: true,
            isSelf: true,
            sources: ['current-user']
        });
    }

    for (const room of Array.isArray(rooms) ? rooms : []) {
        for (const peer of Array.isArray(room?.peers) ? room.peers : []) {
            const userId = normalizeRuntimeString(peer?.userId);
            if (!userId) {
                continue;
            }
            const peerName = normalizeRuntimeString(peer.name) || userId;

            upsertUser(userId, {
                name: peerName,
                displayName: peerName,
                online: true,
                peerIds: [peer.id],
                roomIds: [room.roomId],
                sources: ['room-peer']
            });
        }
    }

    const allIds = Object.keys(byId).sort((leftId, rightId) => {
        const left = byId[leftId];
        const right = byId[rightId];
        if (left.online !== right.online) {
            return left.online ? -1 : 1;
        }

        const leftName = normalizeRuntimeString(left.displayName);
        const rightName = normalizeRuntimeString(right.displayName);
        return collator.compare(leftName, rightName);
    });

    return {
        byId,
        allIds,
        loaded: true,
        source: 'runtime-sync:directory'
    };
}

function buildRuntimeConversationState(rooms, activeRoomId) {
    const byId = {};
    const order = [];

    for (const room of rooms) {
        if (!room || !room.roomId) {
            continue;
        }

        const isConversation = room.roomType === 'text';
        if (!isConversation) {
            continue;
        }

        const roomId = String(room.roomId);
        const declaredRoomType = normalizeRuntimeString(room.roomType) || 'unknown';
        const conversationRoomType = declaredRoomType === 'forum' ? 'forum' : 'text';
        byId[roomId] = {
            id: roomId,
            roomId: room.roomId,
            title: normalizeRuntimeString(room.name) || roomId,
            roomTitle: room.name,
            kind: conversationRoomType,
            roomType: conversationRoomType,
            encryptionMode: room.encryptionMode,
            maxFileSize: Number(room.maxFileSize),
            roomDescription: null,
            linkedRoomId: null,
            isStandaloneRoom: false,
            unreadCount: 0,
            hasMention: false
        };
        order.push(roomId);
    }

    const normalizedActiveRoomId = normalizeRuntimeString(activeRoomId) || null;

    return {
        byId,
        order,
        activeRoomId: normalizedActiveRoomId && byId[normalizedActiveRoomId]
            ? normalizedActiveRoomId
            : null
    };
}

export {
    normalizeRuntimeUser,
    resolveRuntimeRoomEncryptionMode,
    normalizeRuntimeRoom,
    normalizeRuntimeVoiceState,
    normalizeRuntimeScreenSharesState,
    buildRuntimeUsersState,
    buildRuntimeConversationState
};

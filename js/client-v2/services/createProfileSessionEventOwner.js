const SOURCE = 'client-v2-profile-session-event-owner';

const PROFILE_SESSION_EVENTS = new Set([
    'serverMetadataUpdated',
    'userAvatarUpdated',
    'userDisplayNameUpdated'
]);

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function normalizeString(value) {
    return (value ?? '');
}

function requireFunction(value, label) {
    if (typeof value !== 'function') {
        throw new Error(`[ClientV2] createProfileSessionEventOwner requires ${label}`);
    }
    return value;
}

function requireObject(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`[ClientV2] ${label} must be an object`);
    }
    return value;
}

export function createProfileSessionEventOwner(options = {}) {
    const { socketGateway, profileEngines } = options;
    if (!socketGateway || typeof socketGateway.subscribeInboundEvents !== 'function') {
        throw new Error('[ClientV2] createProfileSessionEventOwner requires socketGateway');
    }
    if (!profileEngines || typeof profileEngines !== 'object' || Array.isArray(profileEngines)) {
        throw new Error('[ClientV2] createProfileSessionEventOwner requires profileEngines');
    }

    const applyServerMetadata = requireFunction(profileEngines.applyServerMetadata, 'profileEngines.applyServerMetadata');
    const getAuthProfileOwner = requireFunction(profileEngines.getAuthProfileOwner, 'profileEngines.getAuthProfileOwner');
    const applyUserAvatarUpdateToConversationStore = requireFunction(
        profileEngines.applyUserAvatarUpdateToConversationStore,
        'profileEngines.applyUserAvatarUpdateToConversationStore'
    );
    const applyUserDisplayNameUpdateToConversationStore = requireFunction(
        profileEngines.applyUserDisplayNameUpdateToConversationStore,
        'profileEngines.applyUserDisplayNameUpdateToConversationStore'
    );
    const getCurrentUserId = requireFunction(profileEngines.getCurrentUserId, 'profileEngines.getCurrentUserId');
    const getActiveVoiceSession = requireFunction(profileEngines.getActiveVoiceSession, 'profileEngines.getActiveVoiceSession');
    const getConnectionSocket = requireFunction(profileEngines.getConnectionSocket, 'profileEngines.getConnectionSocket');
    const refreshRooms = requireFunction(profileEngines.refreshRooms, 'profileEngines.refreshRooms');
    const dispatchProfileEvent = requireFunction(profileEngines.dispatchProfileEvent, 'profileEngines.dispatchProfileEvent');
    const webSocketOpenState = profileEngines.webSocketOpenState;
    if (typeof webSocketOpenState !== 'number') {
        throw new Error('[ClientV2] createProfileSessionEventOwner requires numeric profileEngines.webSocketOpenState');
    }

    let started = false;
    let unsubscribe = null;
    const diagnostics = {
        ready: false,
        source: SOURCE,
        owner: SOURCE,
        acceptedEventCount: 0,
        serverMetadataUpdateCount: 0,
        userAvatarUpdateCount: 0,
        userDisplayNameUpdateCount: 0,
        voiceAvatarUpdateCount: 0,
        voiceDisplayNameUpdateCount: 0,
        refreshCount: 0,
        lastEvent: null
    };

    function requireAuthProfileOwner() {
        const owner = getAuthProfileOwner();
        if (!owner || typeof owner !== 'object' || Array.isArray(owner)) {
            throw new Error('[ClientV2] AuthProfileOwner is unavailable for profile session event');
        }
        requireFunction(owner.applyUserAvatarUpdate, 'AuthProfileOwner.applyUserAvatarUpdate');
        requireFunction(owner.applyUserDisplayNameUpdate, 'AuthProfileOwner.applyUserDisplayNameUpdate');
        return owner;
    }

    function markAccepted(envelope) {
        const canonicalName = normalizeString(envelope.canonicalName);
        if (!canonicalName) {
            throw new Error(`[ClientV2] Profile session event ${normalizeString(envelope.event)} requires canonicalName`);
        }
        diagnostics.acceptedEventCount += 1;
        diagnostics.lastEvent = {
            eventName: envelope.event,
            direction: envelope.direction,
            receivedAt: envelope.receivedAt,
            source: envelope.source,
            sourceDomain: envelope.sourceDomain
        };
        socketGateway.recordInboundEventAccepted?.({
            ...envelope,
            canonicalName
        });
    }

    async function refreshRoomsFor(reason) {
        const socket = getConnectionSocket();
        if (!socket || socket.readyState !== webSocketOpenState) {
            throw new Error(`[ClientV2] Cannot refresh profile session rooms for ${reason}: connection socket is unavailable`);
        }

        // In-flight coalescing lives in the shared RoomDirectoryManager.refreshRooms
        // coordinator; callers just invoke it.
        diagnostics.refreshCount += 1;
        return await refreshRooms(socket);
    }

    function applyUserDisplayNameToActiveVoiceSession(payload) {
        const userId = normalizeString(payload.userId);
        const displayName = normalizeString(payload.displayName);
        if (!userId || !displayName) {
            throw new Error('[ClientV2] userDisplayNameUpdated requires userId and displayName');
        }

        const activeVoiceSession = getActiveVoiceSession();
        if (!activeVoiceSession) {
            return false;
        }

        const stateManager = activeVoiceSession.stateManager;
        if (!stateManager) {
            throw new Error('[ClientV2] Active VoiceSession is missing stateManager for display-name update');
        }

        let changed = false;
        const currentUserId = normalizeString(getCurrentUserId());
        if (
            currentUserId
            && currentUserId === userId
            && stateManager.peerId
            && typeof stateManager.setPeerInfo === 'function'
        ) {
            stateManager.setPeerInfo(stateManager.peerId, displayName);
            changed = true;
        }

        if (stateManager.peers instanceof Map && typeof stateManager.updatePeer === 'function') {
            for (const [peerId, peer] of stateManager.peers.entries()) {
                if (normalizeString(peer?.userId) !== userId) {
                    continue;
                }
                if (peer?.displayName === displayName) {
                    continue;
                }

                stateManager.updatePeer(peerId, { displayName });
                changed = true;
            }
        }

        if (changed) {
            if (typeof activeVoiceSession.updateRoom !== 'function' || typeof activeVoiceSession._getRoomData !== 'function') {
                throw new Error('[ClientV2] Active VoiceSession is missing rendered-room update methods');
            }
            activeVoiceSession.updateRoom(activeVoiceSession._getRoomData(), stateManager.peers);
            diagnostics.voiceDisplayNameUpdateCount += 1;
        }

        return changed;
    }

    function applyUserAvatarToActiveVoiceSession(payload) {
        const userId = normalizeString(payload.userId);
        if (!userId || !Object.prototype.hasOwnProperty.call(payload, 'avatarUrl')) {
            throw new Error('[ClientV2] userAvatarUpdated requires userId and avatarUrl');
        }

        const activeVoiceSession = getActiveVoiceSession();
        if (!activeVoiceSession) {
            return false;
        }

        const stateManager = activeVoiceSession.stateManager;
        if (!stateManager) {
            throw new Error('[ClientV2] Active VoiceSession is missing stateManager for avatar update');
        }

        const avatarPatch = {
            avatarUrl: payload.avatarUrl || null,
            avatarVersion: payload.avatarVersion ?? null,
            avatarHash: payload.avatarHash ?? null,
            avatarMimeType: payload.avatarMimeType ?? null,
            avatarFileSize: payload.avatarFileSize ?? null,
            avatarUpdatedAt: payload.avatarUpdatedAt ?? null
        };
        let changed = false;
        const currentUserId = normalizeString(getCurrentUserId());

        if (
            currentUserId &&
            currentUserId === userId &&
            stateManager.peerId &&
            stateManager.peers instanceof Map &&
            typeof stateManager.updatePeer === 'function'
        ) {
            stateManager.updatePeer(stateManager.peerId, avatarPatch);
            changed = true;
        }

        if (stateManager.peers instanceof Map && typeof stateManager.updatePeer === 'function') {
            for (const [peerId, peer] of stateManager.peers.entries()) {
                if (normalizeString(peer?.userId) !== userId) {
                    continue;
                }
                const needsPatch = Object.entries(avatarPatch)
                    .some(([field, value]) => peer?.[field] !== value);
                if (!needsPatch) {
                    continue;
                }

                stateManager.updatePeer(peerId, avatarPatch);
                changed = true;
            }
        }

        if (changed) {
            if (typeof activeVoiceSession.updateRoom !== 'function' || typeof activeVoiceSession._getRoomData !== 'function') {
                throw new Error('[ClientV2] Active VoiceSession is missing rendered-room update methods');
            }
            activeVoiceSession.updateRoom(activeVoiceSession._getRoomData(), stateManager.peers);
            diagnostics.voiceAvatarUpdateCount += 1;
        }

        return changed;
    }

    async function processServerMetadataEvent(envelope) {
        const serverMetadata = requireObject(envelope.data?.server, 'serverMetadataUpdated.server');
        await applyServerMetadata(serverMetadata, {
            connectionGeneration: envelope.connectionGeneration
        });
        dispatchProfileEvent('server-metadata-updated', serverMetadata);
        diagnostics.serverMetadataUpdateCount += 1;
    }

    async function processUserAvatarEvent(envelope) {
        const payload = requireObject(envelope.data, 'userAvatarUpdated.data');
        requireAuthProfileOwner().applyUserAvatarUpdate(payload);
        applyUserAvatarUpdateToConversationStore(payload);
        applyUserAvatarToActiveVoiceSession(payload);
        await refreshRoomsFor('user-avatar-updated');
        diagnostics.userAvatarUpdateCount += 1;
    }

    async function processUserDisplayNameEvent(envelope) {
        const payload = requireObject(envelope.data, 'userDisplayNameUpdated.data');
        requireAuthProfileOwner().applyUserDisplayNameUpdate(payload);
        applyUserDisplayNameUpdateToConversationStore(payload);
        applyUserDisplayNameToActiveVoiceSession(payload);
        await refreshRoomsFor('user-display-name-updated');
        dispatchProfileEvent('user-display-name-updated', payload);
        diagnostics.userDisplayNameUpdateCount += 1;
    }

    async function handleInboundEvent(envelope = {}) {
        const eventName = normalizeString(envelope.event);
        if (!PROFILE_SESSION_EVENTS.has(eventName)) {
            return;
        }

        markAccepted(envelope);
        if (eventName === 'serverMetadataUpdated') {
            await processServerMetadataEvent(envelope);
            return;
        }
        if (eventName === 'userAvatarUpdated') {
            await processUserAvatarEvent(envelope);
            return;
        }
        await processUserDisplayNameEvent(envelope);
    }

    function start() {
        if (started) {
            return;
        }

        unsubscribe = socketGateway.subscribeInboundEvents(handleInboundEvent, {
            owner: 'client-v2-profile-session-event-owner'
        });
        started = true;
        diagnostics.ready = true;
    }

    function stop() {
        unsubscribe?.();
        unsubscribe = null;
        started = false;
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

const SOURCE = 'client-v2-ghost-consumer-event-owner';

const GHOST_CONSUMER_EVENTS = new Set([
    'ghostConsumer',
    'ghostConsumerClosed',
    'ghostConsumerPaused',
    'ghostConsumerResumed',
    'consumerLayersChanged',
    'producerClosed'
]);

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function normalizeString(value) {
    return (value ?? '');
}

function requireFunction(value, label) {
    if (typeof value !== 'function') {
        throw new Error(`[ClientV2] createGhostConsumerEventOwner requires ${label}`);
    }
    return value;
}

function requireObject(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`[ClientV2] ${label} must be an object`);
    }
    return value;
}

function requireString(value, label) {
    const normalized = normalizeString(value);
    if (!normalized) {
        throw new Error(`[ClientV2] ${label} must be a non-empty string`);
    }
    return normalized;
}

function nullableString(value) {
    if (value === null) {
        return null;
    }
    return requireString(value, 'nullable string');
}

function requireBoolean(value, label) {
    if (typeof value !== 'boolean') {
        throw new Error(`[ClientV2] ${label} must be a boolean`);
    }
    return value;
}

function requireMultiRoomManager(multiRoomManager) {
    if (
        !multiRoomManager
        || typeof multiRoomManager.handleGhostConsumer !== 'function'
        || typeof multiRoomManager.handleGhostConsumerClosed !== 'function'
        || typeof multiRoomManager.handleGhostConsumerPaused !== 'function'
        || typeof multiRoomManager.handleGhostConsumerResumed !== 'function'
        || typeof multiRoomManager.handleGhostConsumerLayersChanged !== 'function'
        || typeof multiRoomManager.getWatchedProducerState !== 'function'
        || typeof multiRoomManager.handleVideoClose !== 'function'
    ) {
        throw new Error('[ClientV2] Ghost consumer event owner requires MultiRoomManager ghost consumer methods');
    }
    return multiRoomManager;
}

export function createGhostConsumerEventOwner(options = {}) {
    const { socketGateway, ghostEngines } = options;
    if (!socketGateway || typeof socketGateway.subscribeInboundEvents !== 'function') {
        throw new Error('[ClientV2] createGhostConsumerEventOwner requires socketGateway');
    }
    if (!ghostEngines || typeof ghostEngines !== 'object' || Array.isArray(ghostEngines)) {
        throw new Error('[ClientV2] createGhostConsumerEventOwner requires ghostEngines');
    }

    const getActiveVoiceSession = requireFunction(ghostEngines.getActiveVoiceSession, 'ghostEngines.getActiveVoiceSession');
    const getMultiRoomManager = requireFunction(ghostEngines.getMultiRoomManager, 'ghostEngines.getMultiRoomManager');
    const getConnectionSocket = requireFunction(ghostEngines.getConnectionSocket, 'ghostEngines.getConnectionSocket');
    const refreshRooms = requireFunction(ghostEngines.refreshRooms, 'ghostEngines.refreshRooms');
    const dispatchProducerClosedEvent = requireFunction(ghostEngines.dispatchProducerClosedEvent, 'ghostEngines.dispatchProducerClosedEvent');
    const webSocketOpenState = ghostEngines.webSocketOpenState;
    if (typeof webSocketOpenState !== 'number') {
        throw new Error('[ClientV2] createGhostConsumerEventOwner requires numeric ghostEngines.webSocketOpenState');
    }

    let started = false;
    let unsubscribe = null;
    const diagnostics = {
        ready: false,
        source: SOURCE,
        owner: SOURCE,
        acceptedEventCount: 0,
        handledGhostConsumerCount: 0,
        handledGhostConsumerClosedCount: 0,
        handledLayerEventCount: 0,
        droppedLayerEventCount: 0,
        lastLayerEvent: null,
        handledProducerClosedCount: 0,
        roomRefreshCount: 0,
        lastEvent: null
    };

    function getActiveMultiRoomManager() {
        const activeVoiceSession = getActiveVoiceSession();
        if (activeVoiceSession?.multiRoomManager) {
            return requireMultiRoomManager(activeVoiceSession.multiRoomManager);
        }
        return requireMultiRoomManager(getMultiRoomManager());
    }

    function getOptionalMultiRoomManager() {
        const activeVoiceSession = getActiveVoiceSession();
        if (activeVoiceSession?.multiRoomManager) {
            return requireMultiRoomManager(activeVoiceSession.multiRoomManager);
        }
        const multiRoomManager = getMultiRoomManager();
        if (!multiRoomManager) {
            return null;
        }
        return requireMultiRoomManager(multiRoomManager);
    }

    function markAccepted(envelope) {
        if (envelope.event === 'producerClosed' || envelope.event === 'consumerLayersChanged') {
            return;
        }

        const canonicalName = requireString(envelope.canonicalName, 'ghost consumer event canonicalName');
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
            throw new Error(`[ClientV2] Cannot refresh ghost consumer rooms for ${reason}: connection socket is unavailable`);
        }

        // In-flight coalescing lives in the shared RoomDirectoryManager.refreshRooms
        // coordinator; callers just invoke it.
        diagnostics.roomRefreshCount += 1;
        return await refreshRooms(socket);
    }

    async function processGhostConsumer(envelope) {
        const data = requireObject(envelope.data, 'ghostConsumer.data');
        const multiRoomManager = getActiveMultiRoomManager();
        const handledConsumer = await multiRoomManager.handleGhostConsumer(requireString(data.roomId, 'ghostConsumer.roomId'), {
            id: requireString(data.consumerId, 'ghostConsumer.consumerId'),
            producerId: requireString(data.producerId, 'ghostConsumer.producerId'),
            targetProducerId: requireString(data.targetProducerId, 'ghostConsumer.targetProducerId'),
            ghostPeerId: requireString(data.ghostPeerId, 'ghostConsumer.ghostPeerId'),
            kind: requireString(data.kind, 'ghostConsumer.kind'),
            rtpParameters: requireObject(data.rtpParameters, 'ghostConsumer.rtpParameters'),
            type: requireString(data.type, 'ghostConsumer.type'),
            availableVideoLayers: data.availableVideoLayers,
            appData: requireObject(data.appData, 'ghostConsumer.appData'),
            producerPaused: requireBoolean(data.producerPaused, 'ghostConsumer.producerPaused'),
            consumerPaused: requireBoolean(data.consumerPaused, 'ghostConsumer.consumerPaused'),
            producerPeerName: requireString(data.producerPeerName, 'ghostConsumer.producerPeerName'),
            peerId: nullableString(data.peerId),
            userId: nullableString(data.userId)
        });
        if (handledConsumer) {
            diagnostics.handledGhostConsumerCount += 1;
        }
    }

    async function processGhostConsumerClosed(envelope) {
        const data = requireObject(envelope.data, 'ghostConsumerClosed.data');
        const producerId = requireString(data.producerId, 'ghostConsumerClosed.producerId');
        const targetProducerId = requireString(data.targetProducerId, 'ghostConsumerClosed.targetProducerId');
        const roomId = requireString(data.roomId, 'ghostConsumerClosed.roomId');
        const multiRoomManager = getActiveMultiRoomManager();
        const handled = await multiRoomManager.handleGhostConsumerClosed(
            roomId,
            requireString(data.consumerId, 'ghostConsumerClosed.consumerId'),
            requireString(data.reason, 'ghostConsumerClosed.reason'),
            targetProducerId,
            requireString(data.ghostPeerId, 'ghostConsumerClosed.ghostPeerId'),
            producerId
        );
        if (handled) {
            diagnostics.handledGhostConsumerClosedCount += 1;
            await refreshRoomsFor('ghost-consumer-closed');
            if (!multiRoomManager.getWatchedProducerState(targetProducerId)) {
                dispatchProducerClosedEvent({ producerId, roomId });
            }
        }
    }

    async function processGhostConsumerPaused(envelope) {
        const data = requireObject(envelope.data, 'ghostConsumerPaused.data');
        getActiveMultiRoomManager().handleGhostConsumerPaused({
            consumerId: requireString(data.consumerId, 'ghostConsumerPaused.consumerId'),
            producerId: requireString(data.producerId, 'ghostConsumerPaused.producerId'),
            targetProducerId: requireString(data.targetProducerId, 'ghostConsumerPaused.targetProducerId'),
            ghostPeerId: requireString(data.ghostPeerId, 'ghostConsumerPaused.ghostPeerId'),
            roomId: requireString(data.roomId, 'ghostConsumerPaused.roomId')
        });
    }

    async function processGhostConsumerResumed(envelope) {
        const data = requireObject(envelope.data, 'ghostConsumerResumed.data');
        getActiveMultiRoomManager().handleGhostConsumerResumed({
            consumerId: requireString(data.consumerId, 'ghostConsumerResumed.consumerId'),
            producerId: requireString(data.producerId, 'ghostConsumerResumed.producerId'),
            targetProducerId: requireString(data.targetProducerId, 'ghostConsumerResumed.targetProducerId'),
            ghostPeerId: requireString(data.ghostPeerId, 'ghostConsumerResumed.ghostPeerId'),
            roomId: requireString(data.roomId, 'ghostConsumerResumed.roomId')
        });
    }

    async function processConsumerLayersChanged(envelope) {
        const data = requireObject(envelope.data, 'consumerLayersChanged.data');
        const consumerId = requireString(data.consumerId, 'consumerLayersChanged.consumerId');
        const multiRoomManager = getOptionalMultiRoomManager();
        const handled = multiRoomManager ? await multiRoomManager.handleGhostConsumerLayersChanged({
            consumerId,
            spatialLayer: data.spatialLayer,
            temporalLayer: data.temporalLayer
        }) : false;
        if (handled) {
            diagnostics.handledLayerEventCount += 1;
            diagnostics.lastLayerEvent = { consumerId, disposition: 'handled', reason: null };
        } else {
            diagnostics.droppedLayerEventCount += 1;
            diagnostics.lastLayerEvent = { consumerId, disposition: 'dropped', reason: 'unknown-ghost-consumer' };
        }
    }

    async function processProducerClosed(envelope) {
        const data = requireObject(envelope.data, 'producerClosed.data');
        const producerId = requireString(data.producerId, 'producerClosed.producerId');
        const multiRoomManager = getOptionalMultiRoomManager();
        const watchedState = multiRoomManager ? multiRoomManager.getWatchedProducerState(producerId) : null;
        if (watchedState) {
            multiRoomManager.handleVideoClose(producerId);
            diagnostics.handledProducerClosedCount += 1;
            await refreshRoomsFor('ghost-producer-closed');
        }
        dispatchProducerClosedEvent({ producerId });
    }

    async function handleInboundEvent(envelope = {}) {
        const eventName = normalizeString(envelope.event);
        if (!GHOST_CONSUMER_EVENTS.has(eventName)) {
            return;
        }

        markAccepted(envelope);
        if (eventName === 'ghostConsumer') {
            await processGhostConsumer(envelope);
            return;
        }
        if (eventName === 'ghostConsumerClosed') {
            await processGhostConsumerClosed(envelope);
            return;
        }
        if (eventName === 'ghostConsumerPaused') {
            await processGhostConsumerPaused(envelope);
            return;
        }
        if (eventName === 'ghostConsumerResumed') {
            await processGhostConsumerResumed(envelope);
            return;
        }
        if (eventName === 'consumerLayersChanged') {
            await processConsumerLayersChanged(envelope);
            return;
        }
        await processProducerClosed(envelope);
    }

    function start() {
        if (started) {
            return;
        }

        unsubscribe = socketGateway.subscribeInboundEvents(handleInboundEvent, {
            owner: 'client-v2-ghost-consumer-event-owner'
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

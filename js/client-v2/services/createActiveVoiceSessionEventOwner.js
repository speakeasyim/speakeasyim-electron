const SOURCE = 'client-v2-active-voice-session-event-owner';

const ACTIVE_VOICE_SESSION_EVENTS = new Set([
    'newConsumer',
    'producerScore',
    'newProducer',
    'consumerRelationState',
    'roomPeerRoster',
    'consumerClosed',
    'consumerPaused',
    'consumerResumed',
    'consumerLayersChanged',
    'consumerScore',
    'producerKeyframeRequested',
    'serverMediaStats',
    'serverDiagnostics',
    'screenShareWatcherRoster',
    'screenShareWatcherDelta',
    'screenShareWatcherLifecycle',
    'transportClosed',
    'createdPeer',
    'producerClosed',
    'voiceSpeakingState'
]);

const RECORDED_EVENTS = new Set([
    'newConsumer',
    'producerScore',
    'newProducer',
    'consumerRelationState',
    'roomPeerRoster',
    'consumerClosed',
    'consumerPaused',
    'consumerResumed',
    'consumerLayersChanged',
    'consumerScore',
    'producerKeyframeRequested',
    'serverMediaStats',
    'serverDiagnostics',
    'transportClosed',
    'createdPeer'
]);

const ROOM_SCOPED_EVENTS = new Set([
    'newConsumer',
    'producerScore',
    'newProducer',
    'consumerRelationState',
    'roomPeerRoster',
    'consumerClosed',
    'consumerPaused',
    'consumerResumed',
    'consumerLayersChanged',
    'consumerScore',
    'producerKeyframeRequested',
    'screenShareWatcherRoster',
    'screenShareWatcherDelta',
    'screenShareWatcherLifecycle',
    'transportClosed',
    'createdPeer',
    'producerClosed',
    'voiceSpeakingState'
]);

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function normalizeString(value) {
    return (value ?? '');
}

function requireFunction(value, label) {
    if (typeof value !== 'function') {
        throw new Error(`[ClientV2] createActiveVoiceSessionEventOwner requires ${label}`);
    }
    return value;
}

export function createActiveVoiceSessionEventOwner(options = {}) {
    const { socketGateway, mediaEngines } = options;
    if (!socketGateway || typeof socketGateway.subscribeInboundEvents !== 'function') {
        throw new Error('[ClientV2] createActiveVoiceSessionEventOwner requires socketGateway');
    }
    if (!mediaEngines || typeof mediaEngines !== 'object' || Array.isArray(mediaEngines)) {
        throw new Error('[ClientV2] createActiveVoiceSessionEventOwner requires mediaEngines');
    }

    const getActiveVoiceSession = requireFunction(
        mediaEngines.getActiveVoiceSession,
        'mediaEngines.getActiveVoiceSession'
    );

    let started = false;
    let unsubscribe = null;
    const diagnostics = {
        ready: false,
        source: SOURCE,
        owner: SOURCE,
        acceptedEventCount: 0,
        forwardedEventCount: 0,
        droppedNoActiveSessionCount: 0,
        droppedInactiveRoomCount: 0,
        failedEventCount: 0,
        lastEvent: null,
        lastDroppedEvent: null,
        lastFailedEvent: null
    };

    function markAccepted(envelope) {
        if (!RECORDED_EVENTS.has(envelope.event)) {
            return;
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
            canonicalName: envelope.canonicalName || 'ActiveVoiceSessionMediaEvent'
        });
    }

    function recordFailure(envelope, error) {
        diagnostics.failedEventCount += 1;
        diagnostics.lastFailedEvent = {
            eventName: envelope.event,
            direction: envelope.direction,
            receivedAt: envelope.receivedAt,
            error: error?.message || String(error)
        };
        socketGateway.recordInboundEventRejected?.({
            ...envelope,
            canonicalName: envelope.canonicalName || 'ActiveVoiceSessionMediaEvent',
            reason: 'active-voice-session-event-owner-error',
            errors: [error?.message || String(error)]
        });
    }

    function getActiveSessionFor(envelope) {
        const eventName = normalizeString(envelope.event);
        const data = envelope.data || {};
        const messageRoomId = normalizeString(data.roomId);
        const requiresRoomId = ROOM_SCOPED_EVENTS.has(eventName);

        if (requiresRoomId && !messageRoomId) {
            throw new Error(`[ClientV2] Active voice session event missing roomId: ${eventName}`);
        }

        const activeVoiceSession = getActiveVoiceSession();
        if (!activeVoiceSession) {
            diagnostics.droppedNoActiveSessionCount += 1;
            diagnostics.lastDroppedEvent = {
                eventName,
                reason: 'no-active-voice-session',
                roomId: messageRoomId || null
            };
            return null;
        }

        const activeRoomId = normalizeString(activeVoiceSession.roomId);
        if (requiresRoomId && activeRoomId && messageRoomId !== activeRoomId) {
            diagnostics.droppedInactiveRoomCount += 1;
            diagnostics.lastDroppedEvent = {
                eventName,
                reason: 'inactive-room',
                roomId: messageRoomId,
                activeRoomId
            };
            return null;
        }

        if (typeof activeVoiceSession.handleMediaEvent !== 'function') {
            throw new Error(`[ClientV2] Active voice session is missing handleMediaEvent for ${eventName}`);
        }

        return activeVoiceSession;
    }

    async function processMediaEvent(envelope) {
        markAccepted(envelope);
        const activeVoiceSession = getActiveSessionFor(envelope);
        if (!activeVoiceSession) {
            return;
        }

        const result = await activeVoiceSession.handleMediaEvent(envelope.event, envelope.data || {});
        if (result.disposition === 'failed') throw result.failure;
        diagnostics.forwardedEventCount += 1;
    }

    async function handleInboundEvent(envelope = {}) {
        const eventName = normalizeString(envelope.event);
        if (!ACTIVE_VOICE_SESSION_EVENTS.has(eventName)) {
            return;
        }

        try {
            await processMediaEvent(envelope);
        } catch (error) {
            recordFailure(envelope, error);
            throw error;
        }
    }

    function start() {
        if (started) {
            return;
        }

        unsubscribe = socketGateway.subscribeInboundEvents(handleInboundEvent, {
            owner: 'client-v2-active-voice-session-event-owner'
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

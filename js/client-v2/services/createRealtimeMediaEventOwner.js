const SOURCE = 'client-v2-realtime-media-event-owner';

const CALL_EVENTS = new Set([
    'conversationCallIncoming',
    'conversationCallStarted',
    'conversationCallJoined',
    'conversationCallDeclined',
    'conversationCallLeft',
    'conversationCallEnded'
]);
const ACTIVE_CONVERSATION_CALL_STATUSES = new Set(['ringing-in', 'ringing-out', 'active']);

const SCREEN_SHARE_EVENTS = new Set([
    'screenShareWatcherRoster',
    'screenShareWatcherDelta',
    'screenShareWatcherLifecycle',
    'screenShareLifecycle',
    'producerClosed'
]);

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function normalizeScreenShareLifecycle(data = {}) {
    const state = typeof data.state === 'string' ? data.state.trim().toLowerCase() : '';
    if (!data.producerId || (state !== 'resizing' && state !== 'ready')) {
        throw new Error('[ClientV2] ScreenShareLifecycleDTO requires producerId and a supported state');
    }
    return {
        roomId: data.roomId || null,
        producerId: data.producerId,
        state,
        reason: typeof data.reason === 'string' ? data.reason : '',
        width: Number.isFinite(Number(data.width)) ? Math.max(0, Math.round(Number(data.width))) : 0,
        height: Number.isFinite(Number(data.height)) ? Math.max(0, Math.round(Number(data.height))) : 0,
        occurredAtMs: Number.isFinite(Number(data.occurredAtMs))
            ? Math.max(0, Math.round(Number(data.occurredAtMs)))
            : Date.now(),
        sequence: Number(data.sequence),
        ownerPeerId: data.ownerPeerId || null
    };
}

function normalizeString(value) {
    return (value || '');
}

function requireString(value, fieldName) {
    const normalized = normalizeString(value);
    if (!normalized) {
        throw new Error(`[ClientV2] ConversationCallDTO requires ${fieldName}`);
    }
    return normalized;
}

function normalizeStringArray(value, fieldName) {
    if (value === undefined) {
        return [];
    }
    if (!Array.isArray(value)) {
        throw new Error(`[ClientV2] ConversationCallDTO ${fieldName} must be an array`);
    }
    return value.map(String);
}

function normalizeConversationCall(_eventName, data = {}) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('[ClientV2] ConversationCallDTO must be an object');
    }
    const startedAt = normalizeString(data.startedAt) || null;
    return {
        callId: requireString(data.callId, 'callId'),
        roomId: requireString(data.roomId, 'roomId'),
        roomType: requireString(data.roomType, 'roomType'),
        sfuRoomId: requireString(data.sfuRoomId, 'sfuRoomId'),
        title: requireString(data.title, 'title'),
        peerName: requireString(data.title, 'title'),
        status: requireString(data.status, 'status'),
        startedAt,
        startedByUserId: normalizeString(data.startedByUserId) || null,
        startTime: startedAt ? Date.parse(startedAt) : Date.now(),
        participantUserIds: normalizeStringArray(data.participantUserIds, 'participantUserIds'),
        ringingUserIds: normalizeStringArray(data.ringingUserIds, 'ringingUserIds'),
        declinedUserIds: normalizeStringArray(data.declinedUserIds, 'declinedUserIds'),
        unansweredUserIds: normalizeStringArray(data.unansweredUserIds, 'unansweredUserIds'),
        revision: requireCallRevision(data.revision)
    };
}

function requireCallRevision(value) {
    const revision = Number(value);
    if (!Number.isSafeInteger(revision) || revision < 0) {
        throw new Error('[ClientV2] ConversationCallDTO revision must be a non-negative safe integer');
    }
    return revision;
}

function shouldClearActiveCall(eventName, call, currentUserId) {
    if (eventName === 'conversationCallEnded' || call.status === 'ended' || call.status === 'unanswered') {
        return true;
    }
    if (eventName !== 'conversationCallDeclined') {
        return false;
    }
    if (call.roomType === 'direct') {
        return true;
    }
    const normalizedCurrentUserId = normalizeString(currentUserId);
    return normalizedCurrentUserId && call.declinedUserIds.includes(normalizedCurrentUserId);
}

function isActiveConversationCallState(call) {
    return ACTIVE_CONVERSATION_CALL_STATUSES.has(call?.status);
}

function renderCallEvent(callRenderer, eventName, data) {
    const methodByEvent = {
        conversationCallIncoming: 'handleConversationCallIncoming',
        conversationCallStarted: 'handleConversationCallStarted',
        conversationCallJoined: 'handleConversationCallJoined',
        conversationCallDeclined: 'handleConversationCallDeclined',
        conversationCallLeft: 'handleConversationCallLeft',
        conversationCallEnded: 'handleConversationCallEnded'
    };
    const methodName = methodByEvent[eventName];
    const method = methodName ? callRenderer?.[methodName] : null;
    if (typeof method !== 'function') {
        return Promise.resolve({
            rendered: false,
            transition: null
        });
    }

    return Promise.resolve(method.call(callRenderer, data)).then((transition) => ({
        rendered: true,
        transition: transition || null
    }));
}

export function createRealtimeMediaEventOwner(options = {}) {
    const { store, socketGateway, mediaEngines } = options;
    if (!store || typeof store.dispatch !== 'function' || typeof store.getState !== 'function') {
        throw new Error('[ClientV2] createRealtimeMediaEventOwner requires store');
    }
    if (!socketGateway || typeof socketGateway.subscribeInboundEvents !== 'function') {
        throw new Error('[ClientV2] createRealtimeMediaEventOwner requires socketGateway');
    }
    if (!mediaEngines || typeof mediaEngines !== 'object') {
        throw new Error('[ClientV2] createRealtimeMediaEventOwner requires mediaEngines');
    }

    let started = false;
    let unsubscribe = null;
    const diagnostics = {
        ready: false,
        source: SOURCE,
        owner: SOURCE,
        acceptedEventCount: 0,
        renderedCallEventCount: 0,
        lastEvent: null,
        staleLifecycleUpdateCount: 0
    };

    // lifecycle broadcasts are not order-preserving end to end, and
    // occurredAtMs is stamped by the single producing client — a non-increasing
    // update is stale and must not regress a ready share back to resizing.
    const lifecycleHighWaterByProducerId = new Map();

    function markAccepted(envelope) {
        diagnostics.acceptedEventCount += 1;
        diagnostics.lastEvent = {
            eventName: envelope.event || null,
            direction: envelope.direction || null,
            receivedAt: envelope.receivedAt || new Date().toISOString(),
            source: envelope.source || 'SocketIngressDispatcher'
        };
    }

    function createTransitionEvent(source, eventName, direction) {
        return {
            eventName,
            direction,
            receivedAt: new Date().toISOString(),
            source
        };
    }

    function dispatchConversationCalls(source, patch, lastEvent) {
        store.dispatch({
            type: 'conversationCalls/synced',
            payload: {
                ...patch,
                owner: SOURCE,
                source,
                lastEvent
            }
        });
        return store.getState().conversationCalls;
    }

    function commitCallEvent(source, eventName, data, options = {}) {
        if (!CALL_EVENTS.has(eventName)) {
            throw new Error(`[ClientV2] Unsupported conversation-call transition event: ${eventName || 'missing'}`);
        }
        const state = store.getState();
        const previous = state.conversationCalls || {};
        const currentUserId = state.session?.currentUser?.id || null;
        const call = normalizeConversationCall(eventName, data);
        const knownCall = previous.activeCallsById?.[call.callId];
        if (knownCall && knownCall.revision > call.revision) {
            return previous;
        }
        const sameActiveCall = previous.activeCall?.callId === call.callId;
        const clearsActiveCall = sameActiveCall && (
            options.clearActive === true
            || shouldClearActiveCall(eventName, call, currentUserId)
        );
        const activeCallsById = {
            ...(previous.activeCallsById || {})
        };
        if (
            eventName === 'conversationCallEnded'
            || call.status === 'ended'
            || (eventName === 'conversationCallDeclined' && call.roomType === 'direct')
        ) {
            delete activeCallsById[call.callId];
        } else {
            activeCallsById[call.callId] = call;
        }

        let activeCall;
        if (previous.activeCall?.callId && !sameActiveCall) {
            activeCall = previous.activeCall;
        } else if (clearsActiveCall) {
            activeCall = null;
        } else if (isActiveConversationCallState(call) && (sameActiveCall || options.adoptActive === true)) {
            activeCall = call;
        } else {
            activeCall = previous.activeCall || null;
        }
        if (
            options.preserveJoining === true
            && previous.activeCall?.callId === call.callId
            && previous.activeCall?.status === 'joining'
            && activeCall
        ) {
            activeCall = {
                ...call,
                status: 'joining'
            };
        }
        const incomingCall = activeCall?.status === 'ringing-in' ? activeCall : null;
        return dispatchConversationCalls(source, {
            activeCall,
            incomingCall,
            activeCallsById,
            activeCallIds: Object.keys(activeCallsById)
        }, options.lastEvent || createTransitionEvent(source, eventName, 'command-response'));
    }

    function replaceCallList(source, calls, options = {}) {
        if (!Array.isArray(calls)) {
            throw new Error('[ClientV2] Conversation-call replace-list transition requires calls array');
        }
        const activeCallsById = {};
        for (const data of calls) {
            const call = normalizeConversationCall('activeConversationCalls', data);
            activeCallsById[call.callId] = call;
        }

        const activeCall = options.activeCallId === null ? null : activeCallsById[options.activeCallId];
        if (options.activeCallId !== null && !activeCall) throw new Error('[ClientV2] Active call id is not listed');
        return dispatchConversationCalls(source, {
            activeCall,
            incomingCall: activeCall?.status === 'ringing-in' ? activeCall : null,
            activeCallsById,
            activeCallIds: Object.keys(activeCallsById)
        }, createTransitionEvent(source, 'activeConversationCalls', 'command-response'));
    }

    function clearActiveCall(source, callId) {
        const normalizedCallId = normalizeString(callId);
        const previous = store.getState().conversationCalls || {};
        if (!normalizedCallId || previous.activeCall?.callId !== normalizedCallId) {
            return previous;
        }
        const activeCallsById = {
            ...(previous.activeCallsById || {})
        };
        delete activeCallsById[normalizedCallId];
        return dispatchConversationCalls(source, {
            activeCall: null,
            incomingCall: null,
            activeCallsById,
            activeCallIds: Object.keys(activeCallsById)
        }, createTransitionEvent(source, 'clearActiveConversationCall', 'local-transition'));
    }

    function assertCurrentConnection(context, operation) {
        if (context?.connectionGeneration == null) {
            return;
        }
        if (typeof socketGateway.assertConnectionGeneration !== 'function') {
            throw new Error('[ClientV2] Conversation-call generation fencing requires SocketGateway.assertConnectionGeneration');
        }
        socketGateway.assertConnectionGeneration(context.connectionGeneration, operation);
    }

    function applyConversationCallTransition(sourceValue, transition, context = {}) {
        const source = requireString(sourceValue, 'transition source');
        if (!transition || typeof transition !== 'object' || Array.isArray(transition)) {
            throw new Error('[ClientV2] Conversation-call transition must be an object');
        }
        assertCurrentConnection(context, 'RealtimeMediaEventOwner.applyConversationCallTransition');
        const kind = normalizeString(transition.kind);
        if (kind === 'event') {
            if (transition.clearActive != null && typeof transition.clearActive !== 'boolean') {
                throw new Error('[ClientV2] Conversation-call event transition clearActive must be boolean');
            }
            return commitCallEvent(source, normalizeString(transition.eventName), transition.call, {
                clearActive: transition.clearActive === true,
                adoptActive: transition.clearActive !== true && (transition.clearActive !== false || transition.call.status === 'ringing-in')
            });
        }
        if (kind === 'replace-list') {
            if (transition.activeCallId !== null && (typeof transition.activeCallId !== 'string' || !transition.activeCallId)) {
                throw new Error('[ClientV2] Conversation-call replace-list transition requires activeCallId string or null');
            }
            return replaceCallList(source, transition.calls, { activeCallId: transition.activeCallId });
        }
        if (kind === 'clear-active') {
            if (
                transition.callId !== null
                && transition.callId !== undefined
                && typeof transition.callId !== 'string'
            ) {
                throw new Error('[ClientV2] Conversation-call clear-active transition callId must be a string or null');
            }
            return clearActiveCall(source, transition.callId);
        }
        throw new Error(`[ClientV2] Unsupported conversation-call transition kind: ${kind || 'missing'}`);
    }

    function applyConversationCallPhase(sourceValue, phase, callId = null) {
        const source = requireString(sourceValue, 'phase source');
        if (normalizeString(phase) !== 'joining') {
            throw new Error(`[ClientV2] Unsupported conversation-call phase: ${phase || 'missing'}`);
        }
        const previous = store.getState().conversationCalls || {};
        const normalizedCallId = normalizeString(callId) || normalizeString(previous.activeCall?.callId);
        const call = previous.activeCall?.callId === normalizedCallId
            ? previous.activeCall
            : previous.activeCallsById?.[normalizedCallId];
        if (!call) {
            throw new Error(`[ClientV2] Cannot enter joining phase for unknown conversation call ${normalizedCallId || 'missing'}`);
        }
        return dispatchConversationCalls(source, {
            activeCall: {
                ...call,
                status: 'joining'
            },
            incomingCall: null,
            activeCallsById: {
                ...(previous.activeCallsById || {})
            },
            activeCallIds: Array.isArray(previous.activeCallIds)
                ? [...previous.activeCallIds]
                : Object.keys(previous.activeCallsById || {})
        }, createTransitionEvent(source, 'joining', 'local-transition'));
    }

    async function handleCallEvent(envelope) {
        const eventName = normalizeString(envelope.event);
        const data = envelope.data || {};
        const connectionGeneration = envelope.connectionGeneration;
        commitCallEvent(SOURCE, eventName, data, {
            preserveJoining: true,
            adoptActive: eventName === 'conversationCallIncoming',
            lastEvent: diagnostics.lastEvent
        });
        const renderResult = await renderCallEvent(mediaEngines.getCallManager?.(), eventName, data);
        if (renderResult.rendered) {
            diagnostics.renderedCallEventCount += 1;
        }
        if (renderResult.transition) {
            applyConversationCallTransition(
                `${SOURCE}:call-renderer-command`,
                renderResult.transition,
                { connectionGeneration }
            );
        }
    }

    function handleScreenShareEvent(envelope) {
        const eventName = normalizeString(envelope.event);
        const data = envelope.data || {};
        const previous = store.getState().screenShares || {};
        const watchedByProducerId = {
            ...(previous.watchedByProducerId || {})
        };
        const producerId = normalizeString(data.producerId);

        if (eventName === 'producerClosed' && producerId) {
            delete watchedByProducerId[producerId];
            lifecycleHighWaterByProducerId.delete(producerId);
        }

        if (eventName === 'screenShareLifecycle') {
            const lifecycle = normalizeScreenShareLifecycle(data);
            const highWater = lifecycleHighWaterByProducerId.get(lifecycle.producerId);
            if (!Number.isSafeInteger(lifecycle.sequence) || lifecycle.sequence < 1) {
                throw new Error('[ClientV2] ScreenShareLifecycleDTO requires a positive safe sequence');
            }
            if (highWater !== undefined && lifecycle.sequence <= highWater) {
                diagnostics.staleLifecycleUpdateCount += 1;
                return;
            }
            lifecycleHighWaterByProducerId.set(lifecycle.producerId, lifecycle.sequence);
            mediaEngines.getMultiRoomManager?.()?.handleScreenShareLifecycle?.(lifecycle);
        }

        store.dispatch({
            type: 'screenShares/synced',
            payload: {
                localShare: previous.localShare || null,
                watchedByProducerId,
                owner: SOURCE,
                source: SOURCE,
                lastEvent: {
                    ...diagnostics.lastEvent,
                    producerId: producerId || null
                }
            }
        });
    }

    async function handleInboundEvent(envelope = {}) {
        const eventName = normalizeString(envelope.event);
        if (!CALL_EVENTS.has(eventName) && !SCREEN_SHARE_EVENTS.has(eventName)) {
            return;
        }

        markAccepted(envelope);
        if (CALL_EVENTS.has(eventName)) {
            await handleCallEvent(envelope);
        } else {
            handleScreenShareEvent(envelope);
        }
        socketGateway.recordInboundEventAccepted?.({
            ...envelope,
            canonicalName: CALL_EVENTS.has(eventName)
                ? 'ClientV2ConversationCallEvent'
                : 'ClientV2RealtimeMediaEvent'
        });
    }

    function start() {
        if (started) {
            return;
        }

        unsubscribe = socketGateway.subscribeInboundEvents(handleInboundEvent, {
            owner: 'client-v2-realtime-media-event-owner'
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
        applyConversationCallTransition,
        applyConversationCallPhase,
        replaceConversationCallList(source, calls, options = {}) {
            assertCurrentConnection(options, 'RealtimeMediaEventOwner.replaceConversationCallList');
            return replaceCallList(requireString(source, 'list source'), calls, {
                activeCallId: options.activeCallId
            });
        },
        getDiagnostics() {
            return clone(diagnostics);
        }
    });

    start();
    return api;
}

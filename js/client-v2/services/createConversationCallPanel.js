import { isExpectedPreconditionError } from '../shared/preconditionErrorCodes.js';

const SOURCE = 'client-v2-conversation-call-panel';

function normalizeId(value) {
    return (value ?? '');
}

function requireFunction(value, label) {
    if (typeof value !== 'function') {
        throw new Error(`[ClientV2] createConversationCallPanel requires ${label}`);
    }
    return value;
}

function formatCallDuration(startTime) {
    const elapsedMs = Math.max(0, Date.now() - Number(startTime));
    const elapsedSeconds = Math.floor(elapsedMs / 1000);
    const mins = String(Math.floor(elapsedSeconds / 60)).padStart(2, '0');
    const secs = String(elapsedSeconds % 60).padStart(2, '0');
    return `${mins}:${secs}`;
}

function isShareProducer(producer) {
    return producer?.appData?.share === true && producer?.kind === 'video';
}

/**
 * per-conversation call surface. Renders the active call for the
 * selected private conversation (roster, ringing state, screen shares, call
 * controls) into #conversationCallPanel, and owns the visibility of the
 * #startConversationCallBtn header control. State comes from the AppStore
 * (conversationCalls + directory room membership); live screen-share state
 * comes from the active hidden-room voice session's producer/peer events —
 * the same events RenderedRoomOwner consumes for directory voice rooms, which
 * hidden call rooms bypass by design.
 */
export function createConversationCallPanel(options = {}) {
    const { store, browserRuntime, mediaEngines, scheduleTimeout, clearScheduledTimeout, logger } = options;
    if (!store || typeof store.subscribe !== 'function' || typeof store.getState !== 'function') {
        throw new Error('[ClientV2] createConversationCallPanel requires store');
    }
    if (!browserRuntime || typeof browserRuntime.getElementById !== 'function') {
        throw new Error('[ClientV2] createConversationCallPanel requires browserRuntime');
    }
    if (!mediaEngines || typeof mediaEngines !== 'object' || Array.isArray(mediaEngines)) {
        throw new Error('[ClientV2] createConversationCallPanel requires mediaEngines');
    }
    requireFunction(scheduleTimeout, 'scheduleTimeout');
    requireFunction(clearScheduledTimeout, 'clearScheduledTimeout');
    const getStartConversationCallCommand = requireFunction(
        options.getStartConversationCallCommand,
        'getStartConversationCallCommand'
    );
    const getJoinConversationCallCommand = requireFunction(
        options.getJoinConversationCallCommand,
        'getJoinConversationCallCommand'
    );
    const getLeaveConversationCallCommand = requireFunction(
        options.getLeaveConversationCallCommand,
        'getLeaveConversationCallCommand'
    );
    const getWatchScreenShareCommand = requireFunction(
        options.getWatchScreenShareCommand,
        'getWatchScreenShareCommand'
    );
    const getActiveVoiceSession = requireFunction(
        mediaEngines.getActiveVoiceSession,
        'mediaEngines.getActiveVoiceSession'
    );

    let unsubscribe = null;
    let timerHandle = null;
    let timerToken = null;
    let started = false;
    let lifecycleGeneration = 0;
    let delegatedPanel = null;
    let delegatedStartBtn = null;
    let activeCommandToken = null;
    let commandError = null;

    // Live share/peer roster for the call's hidden SFU room, keyed off the
    // active voice session. Seeded from stateManager on attach, then kept
    // current by the session's newProducer/producerClosed/newPeer/peerClosed
    // events (the hidden-room path never reaches RenderedRoomOwner).
    const sessionShareState = {
        session: null,
        listeners: [],
        shareProducersById: new Map(),
        peersById: new Map(),
        deliveryFailuresByProducerId: new Map()
    };

    const diagnostics = {
        ready: false,
        source: SOURCE,
        owner: SOURCE,
        renderCount: 0,
        lastRenderedCallId: null,
        commandErrorCount: 0
    };

    function getRefs() {
        return {
            panel: browserRuntime.getElementById('conversationCallPanel') || null,
            startBtn: browserRuntime.getElementById('startConversationCallBtn') || null
        };
    }

    function detachSession() {
        for (const { eventName, handler } of sessionShareState.listeners) {
            sessionShareState.session.off(eventName, handler);
        }
        sessionShareState.listeners = [];
        sessionShareState.session = null;
        sessionShareState.shareProducersById.clear();
        sessionShareState.peersById.clear();
        sessionShareState.deliveryFailuresByProducerId.clear();
    }

    function seedSessionState(session) {
        const peers = session.stateManager?.peers;
        if (!(peers instanceof Map)) {
            return;
        }
        for (const [peerId, peer] of peers.entries()) {
            sessionShareState.peersById.set(String(peerId), {
                userId: normalizeId(peer?.userId) || null,
                displayName: normalizeId(peer?.displayName) || null
            });
            for (const failure of peer.mediaDeliveryFailures || []) {
                sessionShareState.deliveryFailuresByProducerId.set(failure.producerId, failure);
            }
            const producers = Array.isArray(peer?.producers) ? peer.producers : [];
            for (const producer of producers) {
                if (isShareProducer(producer)) {
                    sessionShareState.shareProducersById.set(String(producer.id), {
                        ownerPeerId: String(peerId)
                    });
                }
            }
        }
    }

    function attachSession(session, generation = lifecycleGeneration) {
        if (!isCurrentGeneration(generation) || sessionShareState.session === session) {
            return;
        }
        detachSession();
        if (!session) {
            return;
        }
        requireFunction(session.on, 'voiceSession.on');
        requireFunction(session.off, 'voiceSession.off');
        sessionShareState.session = session;
        seedSessionState(session);
        const subscribe = (eventName, handler) => {
            const guardedHandler = (data) => {
                if (!isCurrentGeneration(generation) || sessionShareState.session !== session) {
                    return;
                }
                handler(data);
            };
            session.on(eventName, guardedHandler);
            sessionShareState.listeners.push({ eventName, handler: guardedHandler });
        };
        subscribe('consumerRelationState', (data) => {
            if (data.state === 'ready') sessionShareState.deliveryFailuresByProducerId.delete(data.producerId);
            else sessionShareState.deliveryFailuresByProducerId.set(data.producerId, data);
            renderSafely();
        });
        subscribe('newProducer', (data) => {
            if (isShareProducer(data)) {
                sessionShareState.shareProducersById.set(String(data.id), {
                    ownerPeerId: normalizeId(data.peerId)
                });
                renderSafely();
            }
        });
        subscribe('producerClosed', (data) => {
            const producerId = normalizeId(data?.producerId ?? data?.id);
            const removedFailure = sessionShareState.deliveryFailuresByProducerId.delete(producerId);
            const removedShare = sessionShareState.shareProducersById.delete(producerId);
            if (removedFailure || removedShare) {
                renderSafely();
            }
        });
        subscribe('newPeer', (data) => {
            const peerId = normalizeId(data?.id);
            if (!peerId) {
                return;
            }
            sessionShareState.peersById.set(peerId, {
                userId: normalizeId(data?.userId) || null,
                displayName: normalizeId(data?.displayName) || null
            });
            renderSafely();
        });
        subscribe('peerClosed', (data) => {
            const peerId = normalizeId(data?.peerId ?? data?.id);
            if (!peerId) {
                return;
            }
            for (const [producerId, failure] of sessionShareState.deliveryFailuresByProducerId) {
                if (failure.peerId === peerId) sessionShareState.deliveryFailuresByProducerId.delete(producerId);
            }
            const removedPeer = sessionShareState.peersById.delete(peerId);
            let removedShare = false;
            for (const [producerId, share] of sessionShareState.shareProducersById.entries()) {
                if (share.ownerPeerId === peerId) {
                    sessionShareState.shareProducersById.delete(producerId);
                    removedShare = true;
                }
            }
            if (removedPeer || removedShare) {
                renderSafely();
            }
        });
    }

    function stopTimerTick() {
        timerToken = null;
        if (timerHandle !== null) {
            clearScheduledTimeout(timerHandle);
            timerHandle = null;
        }
    }

    function scheduleTimerTick(generation) {
        stopTimerTick();
        const token = {};
        timerToken = token;
        timerHandle = scheduleTimeout(() => {
            if (timerToken !== token || !isCurrentGeneration(generation)) {
                return;
            }
            timerToken = null;
            timerHandle = null;
            renderSafely(store.getState(), generation);
        }, 1000);
    }

    function findCallForRoom(state, roomId) {
        const conversationCalls = state.conversationCalls || {};
        const activeCall = conversationCalls.activeCall;
        if (activeCall && normalizeId(activeCall.roomId) === roomId) {
            return activeCall;
        }
        const activeCallsById = conversationCalls.activeCallsById || {};
        for (const callId of conversationCalls.activeCallIds || []) {
            const call = activeCallsById[callId];
            if (call && normalizeId(call.roomId) === roomId) {
                return call;
            }
        }
        return null;
    }

    function findDirectoryRoom(state, roomId) {
        const rooms = Array.isArray(state.directory?.rooms) ? state.directory.rooms : [];
        return rooms.find((room) => normalizeId(room?.roomId) === roomId) || null;
    }

    function buildMemberNamesByUserId(room) {
        const namesByUserId = new Map();
        for (const member of Array.isArray(room?.members) ? room.members : []) {
            const userId = normalizeId(member?.userId);
            if (userId) {
                namesByUserId.set(userId, normalizeId(member?.displayName) || userId);
            }
        }
        return namesByUserId;
    }

    function createParticipantChip(doc, userId, displayName, { ringing }) {
        const chip = doc.createElement('span');
        chip.className = ringing
            ? 'conversation-call-participant conversation-call-participant-ringing'
            : 'conversation-call-participant';
        chip.dataset.callParticipantId = userId;
        if (ringing) {
            chip.dataset.callRinging = 'true';
        }
        chip.textContent = ringing ? `${displayName}…` : displayName;
        chip.title = ringing ? `${displayName} is being called` : displayName;
        const missingMedia = !ringing && Array.from(sessionShareState.deliveryFailuresByProducerId.values()).some(failure => sessionShareState.peersById.get(failure.peerId)?.userId === userId);
        if (missingMedia) {
            chip.dataset.callMediaRetrying = 'true';
            chip.textContent = `${displayName} · Media temporarily unavailable. Retrying automatically…`;
            chip.title = chip.textContent;
        }
        return chip;
    }

    function renderShares(doc, call, localUserId, state, namesByUserId) {
        const sharesContainer = doc.createElement('div');
        sharesContainer.className = 'conversation-call-shares';

        const localShare = state.screenShares?.localShare || null;
        const localParticipant = call.participantUserIds.map(normalizeId).includes(localUserId);
        if (localShare && localParticipant) {
            const row = doc.createElement('div');
            row.className = 'conversation-call-share-row';
            row.dataset.callSharing = 'self';
            row.textContent = 'You are sharing your screen';
            sharesContainer.appendChild(row);
        }

        for (const [producerId, share] of sessionShareState.shareProducersById.entries()) {
            const peer = sessionShareState.peersById.get(share.ownerPeerId) || null;
            const sharerName = (peer?.userId && namesByUserId.get(peer.userId)) ||
                peer?.displayName ||
                'Unknown participant';  
            const row = doc.createElement('div');
            row.className = 'conversation-call-share-row';
            row.dataset.callSharing = 'true';
            row.dataset.shareProducerId = producerId;

            const label = doc.createElement('span');
            label.className = 'conversation-call-share-label';
            label.textContent = `${sharerName} is sharing their screen`;
            row.appendChild(label);

            const watchBtn = doc.createElement('button');
            watchBtn.className = 'conversation-call-btn conversation-call-watch-btn';
            watchBtn.dataset.callAction = 'watch';
            watchBtn.dataset.producerId = producerId;
            watchBtn.dataset.peerDisplayName = sharerName;
            watchBtn.textContent = 'Watch';
            row.appendChild(watchBtn);

            sharesContainer.appendChild(row);
        }

        return sharesContainer.childElementCount > 0 ? sharesContainer : null;
    }

    function renderCallPanel(refs, state, roomId, call, generation) {
        const doc = refs.panel.ownerDocument;
        const localUserId = normalizeId(state.session?.currentUser?.id);
        const room = findDirectoryRoom(state, roomId);
        const namesByUserId = buildMemberNamesByUserId(room);
        const participantIds = call.participantUserIds.map(normalizeId).filter(Boolean);
        const ringingIds = call.ringingUserIds.map(normalizeId).filter(Boolean);
        const localParticipant = participantIds.includes(localUserId);

        refs.panel.replaceChildren();
        refs.panel.dataset.callId = call.callId;
        refs.panel.dataset.callStatus = call.status;
        refs.panel.dataset.roomId = roomId;
        refs.panel.dataset.callParticipantCount = String(participantIds.length);

        const header = doc.createElement('div');
        header.className = 'conversation-call-header';

        const title = doc.createElement('span');
        title.className = 'conversation-call-title';
        title.textContent = call.status === 'ringing-out'
            ? 'Calling…'
            : `Voice call · ${participantIds.length} in call`;
        header.appendChild(title);

        if (call.status === 'active' && Number.isFinite(Number(call.startTime))) {
            const timer = doc.createElement('span');
            timer.className = 'conversation-call-timer';
            timer.id = 'conversationCallTimer';
            timer.textContent = formatCallDuration(call.startTime);
            header.appendChild(timer);
        }

        const localDevice = state.conversationCalls?.activeCall?.callId === call.callId;
        if (localParticipant && !localDevice) {
            const status = doc.createElement('div');
            status.textContent = "You're in this call on another device";
            header.appendChild(status);
        }
        const controls = doc.createElement('div');
        controls.className = 'conversation-call-controls';
        if (localParticipant || call.status === 'ringing-out') {
            const leaveBtn = doc.createElement('button');
            leaveBtn.id = 'leaveConversationCallBtn';
            leaveBtn.className = 'conversation-call-btn conversation-call-leave-btn';
            leaveBtn.dataset.callAction = 'leave';
            leaveBtn.dataset.callId = call.callId;
            leaveBtn.disabled = activeCommandToken !== null;
            leaveBtn.textContent = call.status === 'ringing-out' ? 'Cancel' : 'Leave';
            controls.appendChild(leaveBtn);
        } else if (call.status !== 'ringing-in') {
            // A ringing-in call is answered through the incoming-call overlay,
            // not the panel; every other non-participant state offers Join.
            const joinBtn = doc.createElement('button');
            joinBtn.id = 'joinConversationCallBtn';
            joinBtn.className = 'conversation-call-btn conversation-call-join-btn';
            joinBtn.dataset.callAction = 'join';
            joinBtn.dataset.callId = call.callId;
            joinBtn.disabled = activeCommandToken !== null;
            joinBtn.textContent = 'Join';
            controls.appendChild(joinBtn);
        }
        header.appendChild(controls);
        refs.panel.appendChild(header);

        const roster = doc.createElement('div');
        roster.className = 'conversation-call-roster';
        for (const userId of participantIds) {
            const displayName = userId === localUserId
                ? 'You'
                : (namesByUserId.get(userId) || userId);
            roster.appendChild(createParticipantChip(doc, userId, displayName, { ringing: false }));
        }
        for (const userId of ringingIds) {
            const displayName = namesByUserId.get(userId) || userId;
            roster.appendChild(createParticipantChip(doc, userId, displayName, { ringing: true }));
        }
        refs.panel.appendChild(roster);

        const shares = renderShares(doc, call, localUserId, state, namesByUserId);
        if (shares) {
            refs.panel.appendChild(shares);
        }

        refs.panel.style.display = 'flex';
        if (call.status === 'active') {
            scheduleTimerTick(generation);
        } else {
            stopTimerTick();
        }
    }
    function renderCommandError(refs) {
        if (!commandError) {
            return false;
        }
        const errorElement = refs.panel.ownerDocument.createElement('div');
        errorElement.className = 'conversation-call-command-error';
        errorElement.setAttribute('role', 'alert');
        errorElement.textContent = commandError.message;
        refs.panel.appendChild(errorElement);
        return true;
    }


    function render(state = store.getState(), generation = lifecycleGeneration) {
        if (!isCurrentGeneration(generation)) {
            return;
        }
        bindDelegation();
        const refs = getRefs();
        if (!refs.panel) {
            diagnostics.ready = false;
            return;
        }
        diagnostics.ready = true;
        diagnostics.renderCount += 1;

        const roomId = normalizeId(state.conversations?.activeRoomId);
        if (commandError && commandError.roomId !== roomId) {
            commandError = null;
        }
        const room = roomId ? findDirectoryRoom(state, roomId) : null;
        const isPrivateConversation = room?.isPrivate === true;
        const call = roomId ? findCallForRoom(state, roomId) : null;

        if (refs.startBtn) {
            const showStart = Boolean(isPrivateConversation && !call);
            refs.startBtn.style.display = showStart ? '' : 'none';
            refs.startBtn.disabled = activeCommandToken !== null || Boolean(state.conversationCalls?.activeCall);
            refs.startBtn.dataset.roomId = roomId;
        }

        if (!call) {
            stopTimerTick();
            refs.panel.replaceChildren();
            delete refs.panel.dataset.callId;
            delete refs.panel.dataset.callStatus;
            delete refs.panel.dataset.roomId;
            delete refs.panel.dataset.callParticipantCount;
            diagnostics.lastRenderedCallId = null;
            attachSession(null, generation);
            refs.panel.style.display = renderCommandError(refs) ? 'flex' : 'none';
            return;
        }

        // Track the call's hidden SFU room session while the local user is
        // joined so producer/peer events keep the share rows current.
        const session = getActiveVoiceSession();
        if (session && normalizeId(session.roomId) === normalizeId(call.sfuRoomId)) {
            attachSession(session, generation);
        } else {
            attachSession(null, generation);
        }

        diagnostics.lastRenderedCallId = call.callId;
        renderCallPanel(refs, state, roomId, call, generation);
        renderCommandError(refs);
    }

    function isCurrentGeneration(generation) {
        return started && lifecycleGeneration === generation;
    }

    function renderSafely(state = store.getState(), generation = lifecycleGeneration) {
        if (!isCurrentGeneration(generation)) {
            return;
        }
        try {
            render(state, generation);
        } catch (error) {
            diagnostics.ready = false;
            logger?.client?.error?.('[ConversationCallPanel] render failed', error);
            throw error;
        }
    }

    function buildCommandErrorMessage(action, error) {
        const actionLabels = {
            join: 'join the call',
            leave: 'leave the call',
            start: 'start the call',
            watch: 'watch the screen share'
        };
        const detail = normalizeId(error?.message);
        return `Could not ${actionLabels[action] || 'complete the call action'}. ${detail ? `${detail} ` : ''}Please try again.`;
    }

    function logCommandFailure(action, error) {
        try {
            if (isExpectedPreconditionError(error)) {
                logger?.client?.debug?.(
                    `[ConversationCallPanel] ${action} blocked by an expected precondition`,
                    error
                );
            } else {
                logger?.client?.error?.(`[ConversationCallPanel] ${action} command failed`, error);
            }
        } catch {
            // Logging must never recreate the unhandled DOM command failure.
        }
    }

    async function runPanelCommand(action, invoke) {
        if (!started || activeCommandToken !== null) {
            return;
        }
        const generation = lifecycleGeneration;
        const token = {};
        const roomId = normalizeId(store.getState().conversations?.activeRoomId);
        activeCommandToken = token;
        commandError = null;
        try {
            renderSafely(store.getState(), generation);
            try {
                await invoke();
            } catch (error) {
                if (isCurrentGeneration(generation) && activeCommandToken === token) {
                    diagnostics.commandErrorCount += 1;
                    commandError = {
                        roomId,
                        message: buildCommandErrorMessage(action, error)
                    };
                    logCommandFailure(action, error);
                }
            }
        } finally {
            if (isCurrentGeneration(generation) && activeCommandToken === token) {
                activeCommandToken = null;
                renderSafely(store.getState(), generation);
            }
        }
    }

    function observePanelCommand(action, invoke) {
        runPanelCommand(action, invoke).catch((error) => {
            try {
                logger?.client?.error?.(`[ConversationCallPanel] ${action} handler failed`, error);
            } catch {
                // This is the terminal DOM promise boundary; it must not reject.
            }
        });
    }

    function handlePanelClick(event) {
        const actionTarget = event.target?.closest?.('[data-call-action]') || null;
        if (!actionTarget) {
            return;
        }
        const action = actionTarget.dataset.callAction;
        if (action === 'join') {
            const callId = normalizeId(actionTarget.dataset.callId);
            observePanelCommand('join', () => getJoinConversationCallCommand()({ callId }));
            return;
        }
        if (action === 'leave') {
            const callId = normalizeId(actionTarget.dataset.callId);
            observePanelCommand('leave', () => getLeaveConversationCallCommand()({ callId }));
            return;
        }
        if (action === 'watch') {
            observePanelCommand('watch', () => {
                const state = store.getState();
                const roomId = normalizeId(state.conversations?.activeRoomId);
                const call = roomId ? findCallForRoom(state, roomId) : null;
                if (!call) {
                    throw new Error('[ConversationCallPanel] watch clicked with no active call for the conversation');
                }
                return getWatchScreenShareCommand()({
                    roomId: call.sfuRoomId,
                    mediaRoomId: roomId,
                    roomName: call.title,
                    producerId: normalizeId(actionTarget.dataset.producerId),
                    peerDisplayName: normalizeId(actionTarget.dataset.peerDisplayName)
                });
            });
        }
    }

    function handleStartClick() {
        observePanelCommand('start', () => {
            const state = store.getState();
            const roomId = normalizeId(state.conversations?.activeRoomId);
            if (!roomId) {
                throw new Error('[ConversationCallPanel] start call clicked with no active conversation');
            }
            return getStartConversationCallCommand()({ roomId });
        });
    }

    function unbindDelegation() {
        delegatedPanel?.removeEventListener('click', handlePanelClick);
        delegatedStartBtn?.removeEventListener('click', handleStartClick);
        delegatedPanel = null;
        delegatedStartBtn = null;
    }

    function bindDelegation() {
        const refs = getRefs();
        if (delegatedPanel === refs.panel && delegatedStartBtn === refs.startBtn) {
            return;
        }
        unbindDelegation();
        if (!started || !refs.panel) {
            return;
        }
        refs.panel.addEventListener('click', handlePanelClick);
        refs.startBtn?.addEventListener('click', handleStartClick);
        delegatedPanel = refs.panel;
        delegatedStartBtn = refs.startBtn;
    }

    function start() {
        if (started) {
            return;
        }
        started = true;
        lifecycleGeneration += 1;
        const generation = lifecycleGeneration;
        bindDelegation();
        unsubscribe = store.subscribe(() => {
            renderSafely(store.getState(), generation);
        });
        renderSafely(store.getState(), generation);
    }

    function stop() {
        if (!started) {
            return;
        }
        started = false;
        lifecycleGeneration += 1;
        activeCommandToken = null;
        commandError = null;
        unsubscribe?.();
        unsubscribe = null;
        unbindDelegation();
        stopTimerTick();
        detachSession();
        diagnostics.ready = false;
    }

    const api = Object.freeze({
        start,
        stop,
        render: renderSafely,
        getDiagnostics() {
            return {
                ...diagnostics,
                trackedShareProducerCount: sessionShareState.shareProducersById.size,
                trackedPeerCount: sessionShareState.peersById.size
            };
        }
    });

    start();
    return api;
}

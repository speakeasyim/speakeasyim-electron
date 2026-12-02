import { createOwnerScope } from '../client-v2/shared/createOwnerScope.js';
import { reportOwnerFailure } from '../mediasoup/voiceOwnerResults.js';
import { routeMediaElementSink } from '../audio/MediaSinkRouter.js';
import { createNonChatSocketContractRegistry } from '../client-v2/socket/createNonChatSocketContractRegistry.js';

const CALL_CONTRACT_REGISTRY = createNonChatSocketContractRegistry();
const REQUIRED_CONVERSATION_CALL_DTO_FIELDS = Object.freeze([
    'callId',
    'roomId',
    'roomType',
    'sfuRoomId',
    'title',
    'status'
]);
// server rejections that are ordinary call-flow outcomes for a user
// action (callee busy/offline, caller already in a call elsewhere, the call
// or its conversation/SFU room already gone). These surface as a visible
// toast through the canonical rejection handlers below; every other code is
// a real error and propagates.
const EXPECTED_CALL_FLOW_REJECTION_CODES = Object.freeze(new Set([
    'USER_OFFLINE',
    'USER_BUSY',
    'ALREADY_IN_CALL',
    'CALL_ALREADY_ACTIVE',
    'CALL_NOT_FOUND',
    'CALL_NOT_PARTICIPANT',
    'CONVERSATION_ACCESS_DENIED',
    'NOT_FOUND'
]));

function requireCallObject(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`[CallManager] ${label} must be an object`);
    }
    return value;
}

function requireCallString(value, fieldName) {
    const normalized = (value || '');
    if (!normalized) {
        throw new Error(`[CallManager] ConversationCallDTO requires ${fieldName}`);
    }
    return normalized;
}

function requireCallRevision(value) {
    const revision = Number(value);
    if (!Number.isSafeInteger(revision) || revision < 0) {
        throw new Error('[CallManager] ConversationCallDTO revision must be a non-negative safe integer');
    }
    return revision;
}

function normalizeCallStringArray(value, fieldName) {
    if (value === undefined) {
        return [];
    }
    if (!Array.isArray(value)) {
        throw new Error(`[CallManager] ConversationCallDTO ${fieldName} must be an array`);
    }
    return value.map((entry) => String(entry));
}

function describeCallJoinFailure(reason) {
    if (reason === 'connection-unavailable') return "You're offline. Answer again when you're connected.";
    if (reason === 'local-media-retirement-unsafe') return 'Your screen share is still stopping. Answer again in a moment.';
    return "Couldn't connect to the call. Answer to try again.";
}

export class CallManager {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('CallManager requires a dependencies object');
        }
        for (const dependencyName of [
            'getAuthenticatedAssetPath',
            'getChatUI',
            'getCurrentUserId',
            'getRealtimeSession',
            'sendSocketRequest',
            'acceptConversationCallCommand',
            'declineConversationCallCommand',
            'leaveConversationCallCommand'
        ]) {
            if (typeof dependencies[dependencyName] !== 'function') {
                throw new Error(`CallManager requires dependency: ${dependencyName}`);
            }
        }
        const webSocketOpenState = Number(dependencies.webSocketOpenState);
        if (!Number.isFinite(webSocketOpenState)) {
            throw new Error('CallManager requires numeric dependency: webSocketOpenState');
        }

        this.getCurrentUserId = dependencies.getCurrentUserId;
        this.getSocket = dependencies.getSocket;
        this.getRealtimeSession = dependencies.getRealtimeSession;
        this.webSocketOpenState = webSocketOpenState;
        this.getSoundManager = dependencies.getSoundManager;
        this.getBrowserNotificationManager = dependencies.getBrowserNotificationManager;
        this.getChatUI = dependencies.getChatUI;
        this.getAuthenticatedAssetPath = dependencies.getAuthenticatedAssetPath;
        this.getClientId = dependencies.getClientId;
        this.joinVoiceRoom = dependencies.joinVoiceRoom;
        this.acceptConversationCallCommand = dependencies.acceptConversationCallCommand;
        this.declineConversationCallCommand = dependencies.declineConversationCallCommand;
        this.leaveConversationCallCommand = dependencies.leaveConversationCallCommand;
        this.sendSocketRequest = dependencies.sendSocketRequest;
        this.logger = dependencies.logger;

        this.activeCall = null;
        this._joinedCallSessions = new Map();
        this._ringAudioNode = null;
        this._ringOwner = null;
        this._ringOwners = new Set();
        this._ringRetirements = new Set();
        this._ringLateFailures = [];
        this._ringTimeout = null;
        this._callToastNode = null;
        this._callToastAnimation = null;
        this._pendingResponse = null;
        this._pendingLeaves = new Map();
        this._pendingMediaCleanups = new Map();
        this._callRecovery = null;
        this._callResync = null;
        this._destroyed = false;
        this._destroyPromise = null;
        this._elements = this._cacheUiElements();
        this._handleAcceptClick = () => this._respondFromOverlay(this.acceptConversationCallCommand,
            "Couldn't answer the call. You can call back from the conversation.");
        this._handleDeclineClick = () => this._respondFromOverlay(this.declineConversationCallCommand,
            "Couldn't decline the call. If it rings again, you can decline it then.");

        this._bindUI();
    }

    _cacheUiElements() {
        return {
            acceptBtn: document.getElementById('acceptCallBtn'),
            declineBtn: document.getElementById('declineCallBtn'),
            incomingCallOverlay: document.getElementById('incomingCallOverlay'),
            incomingCallName: document.getElementById('incomingCallName'),
            incomingCallStatus: document.getElementById('incomingCallStatus'),
            incomingCallAvatar: document.getElementById('incomingCallAvatar')
        };
    }

    _bindUI() {
        const { acceptBtn, declineBtn } = this._elements;
        if (acceptBtn) acceptBtn.addEventListener('click', this._handleAcceptClick);
        if (declineBtn) declineBtn.addEventListener('click', this._handleDeclineClick);
    }

    async _respondFromOverlay(command, failureNotice) {
        const call = this.activeCall;
        if (this._destroyed || this._pendingResponse || call?.status !== 'ringing-in') return;
        this._setPendingResponse(call);
        try {
            await command();
        } catch (error) {
            this.logger?.client?.error?.('[CallManager] Incoming call response failed', error);
            if (!this._destroyed) this._showCallToast(failureNotice);
        } finally {
            if (this._pendingResponse === call) this._setPendingResponse(null);
        }
    }

    _setPendingResponse(call) {
        this._pendingResponse = call;
        const { acceptBtn, declineBtn } = this._elements;
        if (acceptBtn) acceptBtn.disabled = call !== null;
        if (declineBtn) declineBtn.disabled = call !== null;
    }

    _sendCallRequest(socket, event, data = {}) {
        return this.sendSocketRequest(socket, {
            event,
            data
        }, { owner: 'conversation-call' });
    }

    _validateSocketResponse(response, expectedEvents) {
        const expected = Array.isArray(expectedEvents) ? expectedEvents : [expectedEvents];
        const eventName = String(response?.event || '').trim();
        if (!expected.includes(eventName)) {
            throw new Error(`[CallManager] expected ${expected.join(' or ')} response`);
        }
        const validation = CALL_CONTRACT_REGISTRY.validateEnvelope({
            ...response,
            event: eventName,
            direction: 'response'
        });
        if (!validation.known || !validation.accepted) {
            const errors = Array.isArray(validation.errors) ? validation.errors.join('; ') : 'unknown contract error';
            throw new Error(`[CallManager] Invalid ${eventName} response: ${errors}`);
        }
        return validation.dto;
    }

    _requireOpenSocket() {
        const socket = this.getSocket();
        if (!socket || socket.readyState !== this.webSocketOpenState) {
            throw new Error('[CallManager] An open socket is required for conversation calls');
        }
        return socket;
    }

    _normalizeCallDTO(call, statusOverride = null) {
        const source = requireCallObject(call, 'ConversationCallDTO');
        for (const fieldName of REQUIRED_CONVERSATION_CALL_DTO_FIELDS) {
            requireCallString(source[fieldName], fieldName);
        }
        const title = requireCallString(source.title, 'title');
        const status = statusOverride === null
            ? requireCallString(source.status, 'status')
            : requireCallString(statusOverride, 'statusOverride');
        return {
            callId: requireCallString(source.callId, 'callId'),
            roomId: requireCallString(source.roomId, 'roomId'),
            roomType: requireCallString(source.roomType, 'roomType'),
            sfuRoomId: requireCallString(source.sfuRoomId, 'sfuRoomId'),
            title,
            peerName: title,
            peerAvatar: source.peerAvatar || null,
            status,
            startedByUserId: (source.startedByUserId) || null,
            startedAt: source.startedAt || null,
            participantUserIds: normalizeCallStringArray(source.participantUserIds, 'participantUserIds'),
            ringingUserIds: normalizeCallStringArray(source.ringingUserIds, 'ringingUserIds'),
            declinedUserIds: normalizeCallStringArray(source.declinedUserIds, 'declinedUserIds'),
            unansweredUserIds: normalizeCallStringArray(source.unansweredUserIds, 'unansweredUserIds'),
            revision: requireCallRevision(source.revision),
            startTime: Number.isFinite(Number(source.startTime))
                ? Number(source.startTime)
                : (source.startedAt ? Date.parse(source.startedAt) : Date.now())
        };
    }

    async getActiveConversationCalls() {
        const socket = this._requireOpenSocket();
        const response = await this._sendCallRequest(socket, 'getActiveConversationCalls', {});
        const data = this._validateSocketResponse(response, 'activeConversationCalls');
        if (!Array.isArray(data.calls)) {
            throw new Error('[CallManager] activeConversationCalls response requires calls array');
        }
        return data.calls.map((call) => this._normalizeCallDTO(call));
    }

    async startCall(roomId, title) {
        if (this.activeCall) {
            this._showCallToast('Call already active');
            return { kind: 'clear-active', callId: null };
        }

        this._callResync = null;
        const socket = this._requireOpenSocket();
        let response;
        try {
            response = await this._sendCallRequest(socket, 'startConversationCall', { roomId });
        } catch (error) {
            await this._handleCallFlowRejection(error, 'conversation call start rejected', null);
            return { kind: 'clear-active', callId: null };
        }
        const call = this._normalizeCallDTO(
            this._validateSocketResponse(response, 'conversationCallStarted')
        );
        const status = call.status;
        this.activeCall = this._normalizeCallDTO({
            ...call,
            title: title || call.title
        });

        if (status === 'ringing-out') {
            try {
                await this._startRinging();
            } catch (error) {
                try {
                    await this._abandonCallAfterJoinFailure(error, 'conversation call ring audio failed', call);
                } catch (abandonError) {
                    if (abandonError === error) {
                        throw error;
                    }
                    throw new AggregateError(
                        [error, abandonError],
                        '[CallManager] Conversation call ring audio and abandonment failed'
                    );
                }
                throw error;
            }
        }

        if (this.activeCall?.callId !== call.callId) {
            return { kind: 'clear-active', callId: call.callId };
        }
        if (call.sfuRoomId) {
            try {
                const joinedCallRoom = await this._joinCallRoom(call.sfuRoomId, title || call.title, false);
                if (joinedCallRoom?.kind === 'event') return joinedCallRoom;
                if (!joinedCallRoom || this.activeCall?.callId !== call.callId) {
                    return { kind: 'clear-active', callId: call.callId };
                }
            } catch (error) {
                await this._abandonCallAfterJoinFailure(error, 'conversation call start join failed', call);
                return { kind: 'clear-active', callId: call.callId };
            }
        }
        return {
            kind: 'event',
            eventName: 'conversationCallStarted',
            call
        };
    }

    async joinCall(callId) {
        if (this.activeCall) {
            this._showCallToast('Call already active');
            return { kind: 'clear-active', callId: null };
        }
        this._callResync = null;
        const socket = this._requireOpenSocket();
        let response;
        try {
            response = await this._sendCallRequest(socket, 'joinConversationCall', { callId });
        } catch (error) {
            await this._handleCallFlowRejection(error, 'conversation call join rejected', null);
            return { kind: 'clear-active', callId };
        }
        const call = this._normalizeCallDTO(
            this._validateSocketResponse(response, 'conversationCallJoined')
        );
        this.activeCall = this._normalizeCallDTO(call, 'joining');
        try {
            const joinedCallRoom = await this._joinCallRoom(this.activeCall.sfuRoomId, this.activeCall.title, true);
            if (joinedCallRoom?.kind === 'event') return joinedCallRoom;
            if (!joinedCallRoom || this.activeCall?.callId !== call.callId) {
                return { kind: 'clear-active', callId: call.callId };
            }
        } catch (error) {
            await this._abandonCallAfterJoinFailure(error, 'conversation call join failed', call);
            return { kind: 'clear-active', callId: call.callId };
        }
        if (this.activeCall?.callId === call.callId) {
            this.activeCall = this._normalizeCallDTO({
                ...this.activeCall,
                ...call
            }, 'active');
        }
        return {
            kind: 'event',
            eventName: 'conversationCallJoined',
            call: this._normalizeCallDTO(call, 'active')
        };
    }

    _isExpectedCallFlowRejection(error) {
        return EXPECTED_CALL_FLOW_REJECTION_CODES.has(String(error?.code || '').trim());
    }

    async _handleCallFlowRejection(error, reason, targetCallId) {
        if (targetCallId && this.activeCall?.callId === targetCallId) {
            this._stopRinging();
            this._hideIncomingCallOverlay();
            await this._cleanup(this.activeCall, { reason });
        }
        if (!this._isExpectedCallFlowRejection(error)) throw error;
        this._showCallToast(String(error.message || 'Call unavailable'));
    }

    /**
     * the call was started/joined on the server but joining its SFU
     * room failed (typically the call raced to an end and the hidden room is
     * gone). Tear the local call state down, tell the server we left so no
     * ghost participation remains, then toast for expected outcomes or
     * propagate real errors.
     */
    async _abandonCallAfterJoinFailure(error, reason, abandonedCall) {
        if (this.activeCall?.callId === abandonedCall.callId) {
            try {
                await this.endCall(reason);
            } catch (leaveError) {
                if (!this._isExpectedCallFlowRejection(leaveError)) {
                    throw error ? new AggregateError([error, leaveError],
                        '[CallManager] Conversation call admission and abandonment failed') : leaveError;
                }
            }
        }
        if (error && !this._isExpectedCallFlowRejection(error)) {
            throw error;
        }
        if (error) this._showCallToast(String(error.message || 'Call unavailable'));
    }

    async handleConversationCallIncoming(call) {
        if (this.activeCall) {
            try {
                const socket = this._requireOpenSocket();
                const response = await this._sendCallRequest(socket, 'respondConversationCall', {
                    callId: call.callId,
                    accept: false
                });
                const declined = this._normalizeCallDTO(
                    this._validateSocketResponse(response, 'conversationCallDeclined')
                );
                return {
                    kind: 'event',
                    eventName: 'conversationCallDeclined',
                    call: declined
                };
            } catch (error) {
                throw new Error('[CallManager] Failed to auto-decline incoming conversation call while busy', { cause: error });
            }
        }

        this._callResync = null;
        const incoming = this._normalizeCallDTO(call, 'ringing-in');
        this.activeCall = incoming;
        await this._presentIncoming(incoming);
    }

    async _presentIncoming(incoming, reason = 'Incoming voice call...') {
        this._showIncomingCallOverlay(incoming.title, incoming.peerAvatar);
        if (this._elements.incomingCallStatus) this._elements.incomingCallStatus.textContent = reason;
        await this._startRinging();
        if (this.activeCall?.callId !== incoming.callId) return;

        const bnm = this.getBrowserNotificationManager();
        if (bnm?.notify) {
            bnm.notify('voice_join', {
                roomId: `conversation-call:${incoming.callId}`,
                roomType: 'voice',
                title: 'Incoming Call',
                body: `${incoming.title} is calling`,
                requireInteraction: true,
                tag: `conversation-call-${incoming.callId}`,
                data: {
                    callId: incoming.callId,
                    roomId: incoming.roomId
                }
            });
        }
    }

    async acceptCall() {
        if (!this.activeCall || this.activeCall.status !== 'ringing-in') {
            return { kind: 'clear-active', callId: null };
        }

        this._callResync = null;
        const acceptingCallId = this.activeCall.callId;
        this.activeCall = this._normalizeCallDTO(this.activeCall, 'joining');
        this._stopRinging();
        this._hideIncomingCallOverlay();
        let call;
        try {
            const response = await this._sendCallRequest(this._requireOpenSocket(), 'respondConversationCall', {
                callId: acceptingCallId,
                accept: true
            });
            call = this._normalizeCallDTO(this._validateSocketResponse(response, 'conversationCallJoined'));
        } catch (error) {
            await this._handleCallFlowRejection(error, 'conversation call accept rejected', acceptingCallId);
            return { kind: 'clear-active', callId: acceptingCallId };
        }
        if (this.activeCall?.callId !== acceptingCallId) {
            return { kind: 'clear-active', callId: acceptingCallId };
        }
        this.activeCall = this._normalizeCallDTO(call, 'joining');
        try {
            const joinedCallRoom = await this._joinCallRoom(this.activeCall.sfuRoomId, this.activeCall.title, true);
            if (joinedCallRoom?.kind === 'event') return joinedCallRoom;
            if (!joinedCallRoom || this.activeCall?.callId !== call.callId) {
                return { kind: 'clear-active', callId: call.callId };
            }
        } catch (error) {
            await this._abandonCallAfterJoinFailure(error, 'conversation call accept join failed', call);
            return { kind: 'clear-active', callId: acceptingCallId };
        }
        if (this.activeCall?.callId === call.callId) {
            this.activeCall = this._normalizeCallDTO({
                ...this.activeCall,
                ...call
            }, 'active');
        }
        return {
            kind: 'event',
            eventName: 'conversationCallJoined',
            call: this._normalizeCallDTO(call, 'active')
        };
    }

    async declineCall() {
        this._callResync = null;
        if (!this.activeCall || this.activeCall.status !== 'ringing-in') {
            return { kind: 'clear-active', callId: null };
        }

        this._callRecovery = null;
        const decliningCall = this.activeCall;
        const decliningCallId = decliningCall.callId;
        this._stopRinging();
        this._hideIncomingCallOverlay();
        try {
            const response = await this._sendCallRequest(this._requireOpenSocket(), 'respondConversationCall', {
                callId: decliningCallId,
                accept: false
            });
            return {
                kind: 'event',
                eventName: 'conversationCallDeclined',
                call: this._normalizeCallDTO(this._validateSocketResponse(response, 'conversationCallDeclined'))
            };
        } finally {
            if (this.activeCall?.callId === decliningCallId) await this._cleanup(decliningCall);
        }
    }

    async endCall(reason = 'conversation call leave') {
        this._callResync = null;
        if (!this.activeCall) {
            return { kind: 'clear-active', callId: null };
        }

        this._callRecovery = null;
        const endingCall = this.activeCall;
        const callId = endingCall.callId;
        if (this._pendingLeaves.has(callId)) return this._pendingLeaves.get(callId);
        this._stopRinging();
        this._hideIncomingCallOverlay();

        const endCallPromise = (async () => {
            let cleanupError = null;
            let leaveError = null;
            let leaveSettlement = null;
            let transition = {
                kind: 'clear-active',
                callId
            };
            try {
                const socket = this.getSocket();
                if (socket?.readyState === this.webSocketOpenState) {
                    leaveSettlement = this._sendCallRequest(socket, 'leaveConversationCall', { callId })
                        .then(response => ({ response }), error => ({ error }));
                }
            } catch (error) {
                leaveError = error;
            }
            try {
                await this._cleanup(endingCall, { reason });
            } catch (error) {
                cleanupError = error;
            }

            try {
                if (leaveSettlement) {
                    const { response, error } = await leaveSettlement;
                    if (error) throw error;
                    const eventName = String(response?.event || '').trim();
                    const call = this._normalizeCallDTO(
                        this._validateSocketResponse(response, [
                            'conversationCallLeft',
                            'conversationCallEnded'
                        ])
                    );
                    transition = {
                        kind: 'event',
                        eventName,
                        call,
                        clearActive: true
                    };
                }
            } catch (error) {
                leaveError = error;
            }

            if (cleanupError && leaveError) {
                throw new AggregateError(
                    [cleanupError, leaveError],
                    '[CallManager] Conversation call leave and media cleanup failed'
                );
            }
            if (cleanupError) {
                throw cleanupError;
            }
            if (leaveError) {
                throw leaveError;
            }
            return transition;
        })();
        this._pendingLeaves.set(callId, endCallPromise);

        try {
            return await endCallPromise;
        } finally {
            this._pendingLeaves.delete(callId);
        }
    }

    handleConversationCallStarted(call) {
        this._normalizeCallDTO(call);
    }

    async handleConversationCallJoined(call) {
        const joined = this._normalizeCallDTO(call);
        this._retainCallResyncUpdate(joined);
        if (!this.activeCall) {
            return { kind: 'event', eventName: 'conversationCallJoined', call: joined, clearActive: true };
        }
        if (this.activeCall.callId !== joined.callId) {
            return;
        }
        if (this.activeCall.status === 'ringing-in' && joined.status === 'active') {
            this._stopRinging();
            this._hideIncomingCallOverlay();
            this.activeCall = null;
            return { kind: 'event', eventName: 'conversationCallJoined', call: joined, clearActive: true };
        }
        if (this.activeCall.status === 'ringing-out') {
            this._stopRinging();
            this.activeCall = this._normalizeCallDTO(joined, 'active');
        } else {
            this.activeCall = {
                ...this.activeCall,
                ...joined,
                status: this.activeCall.status
            };
        }
    }

    async handleConversationCallDeclined(call) {
        const declined = this._normalizeCallDTO(call);
        this._retainCallResyncUpdate(declined);
        if (!this.activeCall || this.activeCall.callId !== declined.callId) {
            return;
        }
        if (this.activeCall.status === 'ringing-in' && declined.status === 'declined') {
            this._stopRinging();
            this._hideIncomingCallOverlay();
            this.activeCall = null;
            return { kind: 'event', eventName: 'conversationCallDeclined', call: declined, clearActive: true };
        }
        if (this.activeCall.status === 'ringing-out' && this.activeCall.roomType === 'direct') {
            this._stopRinging();
            this._showCallToast(`${this.activeCall.title} declined the call`);
            await this._cleanup(this.activeCall, {
                reason: 'direct conversation call declined'
            });
            return;
        }

        if (this.activeCall.status === 'ringing-out' && declined.ringingUserIds.length === 0) {
            this._stopRinging();
            this.activeCall = this._normalizeCallDTO(declined, 'active');
            return;
        }

        this.activeCall = this._normalizeCallDTO({
            ...this.activeCall,
            ...declined
        }, this.activeCall.status);
    }

    async handleConversationCallLeft(call) {
        const left = this._normalizeCallDTO(call);
        this._retainCallResyncUpdate(left);
        if (!this.activeCall || this.activeCall.callId !== left.callId) return;
        if (left.status === 'unanswered' && this.activeCall.status === 'ringing-in') {
            this._stopRinging();
            this._hideIncomingCallOverlay();
            this._showCallToast(`Missed call from ${this.activeCall.title}`);
            this.activeCall = null;
            return { kind: 'event', eventName: 'conversationCallLeft', call: left, clearActive: true };
        }
        if (this.activeCall.status === 'active' && !left.participantUserIds.includes(this.getCurrentUserId())
            && left.revision > this.activeCall.revision) {
            this._showCallToast('You left the call on another device');
            await this._cleanup(this.activeCall, { reason: 'conversation call left on another device' });
            return { kind: 'event', eventName: 'conversationCallLeft', call: left, clearActive: true };
        }
        if (this.activeCall.status === 'ringing-out' && left.ringingUserIds.length === 0) {
            this._stopRinging();
            this.activeCall = this._normalizeCallDTO(left, 'active');
            return;
        }
        this.activeCall = this._normalizeCallDTO({ ...this.activeCall, ...left }, this.activeCall.status);
    }

    async leaveCallOnOtherDevice(callId) {
        const response = await this._sendCallRequest(this._requireOpenSocket(), 'leaveConversationCall', { callId });
        const call = this._normalizeCallDTO(this._validateSocketResponse(response, ['conversationCallLeft', 'conversationCallEnded']));
        return { kind: 'event', eventName: response.event, call, clearActive: false };
    }

    async handleConversationCallEnded(call) {
        if (this._callResync) this._retainCallResyncUpdate(this._normalizeCallDTO(call));
        if (!this.activeCall || this.activeCall.callId !== call?.callId) {
            return;
        }
        this._stopRinging();
        this._hideIncomingCallOverlay();
        const endedCall = this.activeCall;
        this.activeCall = null;
        this._showCallToast(endedCall.status === 'ringing-out' && call.unansweredUserIds.length > 0
            ? `${endedCall.title} didn't answer`
            : endedCall.status === 'ringing-in' ? `Missed call from ${endedCall.title}` : 'Call ended');
        await this._cleanup(endedCall, {
            reason: 'conversation call ended'
        });
    }

    _retainCallResyncUpdate(call) {
        const resync = this._callResync;
        if (!resync) return;
        const previous = resync.updates.get(call.callId);
        if (previous && previous.revision >= call.revision) return;
        resync.updates.set(call.callId, call);
        if (resync.callId === call.callId && call.status !== 'ringing-in') this._callResync = null;
    }

    _mergeCallResyncUpdates(calls, resync) {
        const merged = new Map(calls.map(call => [call.callId, call]));
        for (const call of resync.updates.values()) {
            const previous = merged.get(call.callId);
            if (!previous || call.revision > previous.revision) merged.set(call.callId, call);
        }
        return [...merged.values()].filter(call => !['ended', 'unanswered', 'declined'].includes(call.status));
    }

    async handleSocketReconnected() {
        const resync = { callId: null, updates: new Map() };
        this._callResync = resync;
        const current = () => !this._destroyed && this._callResync === resync;
        const retired = () => ({ kind: 'clear-active', callId: this.activeCall?.callId === resync.callId ? null : resync.callId });
        try {
            if (this.activeCall) {
                this._stopRinging();
                this._hideIncomingCallOverlay();
                this._showCallToast('Call connection lost');
                await this._cleanup(this.activeCall, {
                    reason: 'socket reconnected during conversation call',
                    preserveResync: true
                });
                if (!current()) return retired();
            }
            let calls = await this.getActiveConversationCalls();
            if (!current()) return retired();
            calls = this._mergeCallResyncUpdates(calls, resync);
            const incoming = calls.find(call => call.status === 'ringing-in');
            if (incoming) {
                resync.callId = incoming.callId;
                this.activeCall = incoming;
                await this._presentIncoming(incoming);
                if (!current()) return retired();
                calls = this._mergeCallResyncUpdates(calls, resync);
                this.activeCall = calls.find(call => call.callId === incoming.callId);
            }
            return { kind: 'replace-list', calls, activeCallId: incoming?.callId || null };
        } finally {
            if (this._callResync === resync) this._callResync = null;
        }
    }

    async _returnToRingingAfterJoinFailure(joiningCall, result) {
        const recovery = { callId: joiningCall.callId };
        this._callRecovery = recovery;
        const current = () => this._callRecovery === recovery && this.activeCall?.callId === recovery.callId;
        const retired = () => ({ kind: 'clear-active', callId: recovery.callId });
        try {
            await this._cleanup(joiningCall, { reason: 'conversation call media join refused', preserveCall: true });
            if (!current()) return retired();
            const response = await this._sendCallRequest(this._requireOpenSocket(), 'settleConversationCallJoin', { callId: joiningCall.callId, disposition: 'refused', joinRevision: joiningCall.revision });
            const call = this._normalizeCallDTO(this._validateSocketResponse(response, ['conversationCallLeft', 'conversationCallEnded']));
            if (!current()) return retired();
            if (call.status === 'ringing-in') {
                this.activeCall = call;
                await this._presentIncoming(call, describeCallJoinFailure(result.reason));
                if (!current()) return retired();
            } else {
                this.activeCall = null;
                this._showCallToast(call.status === 'ended' ? 'Call ended' : "Couldn't connect to the call. Use Join to try again.");
            }
            return { kind: 'event', eventName: response.event, call, clearActive: call.status !== 'ringing-in' };
        } finally {
            if (this._callRecovery === recovery) this._callRecovery = null;
        }
    }

    async _joinCallRoom(sfuRoomId, title, settleAdmission) {
        const socket = this._requireOpenSocket();
        const clientId = this.getClientId();
        if (!clientId) {
            throw new Error('No client ID available');
        }
        if (!this.activeCall || this.activeCall.sfuRoomId !== sfuRoomId) {
            return false;
        }
        const joiningCall = this.activeCall;
        const joiningCallId = joiningCall.callId;

        const result = await this.joinVoiceRoom(socket, clientId, sfuRoomId, title || 'Conversation Call', {
            hiddenRoom: true,
            mediaRoomId: this.activeCall.roomId,
            roomType: 'voice'
        });
        if (result.disposition !== 'applied') {
            if (this.activeCall?.callId !== joiningCallId) return false;
            if (joiningCall.startedByUserId !== this.getCurrentUserId()) {
                return this._returnToRingingAfterJoinFailure(joiningCall, result);
            }
            await this._abandonCallAfterJoinFailure(null, 'conversation call join not applied', joiningCall);
            this._showCallToast(describeCallJoinFailure(result.reason));
            return false;
        }
        const realtimeSession = this.getRealtimeSession();
        const activeSession = realtimeSession.getActiveVoiceSession();
        const joinedSession = activeSession?.requestOwner === result.session.requestOwner ? activeSession : null;

        // The call may have ended (hangup/decline/cleanup) while the SFU join
        // was in flight; the join completed anyway, so leave immediately
        // instead of registering an orphaned live voice session.
        if (this.activeCall?.callId !== joiningCallId) {
            this.logger?.client?.debug?.(
                `[CallManager] Call ${joiningCallId} ended during SFU join; leaving room ${sfuRoomId}`
            );
            if (!realtimeSession || typeof realtimeSession.clearActiveVoiceSession !== 'function') {
                throw new Error(`[CallManager] RealtimeSession unavailable to leave mid-join call room ${sfuRoomId}`);
            }
            if (joinedSession) await realtimeSession.clearActiveVoiceSession({
                expectedSession: joinedSession,
                reason: 'conversation call ended during join'
            });
            return false;
        }

        if (joinedSession) this._joinedCallSessions.set(sfuRoomId, joinedSession);
        if (settleAdmission) {
            const response = await this._sendCallRequest(socket, 'settleConversationCallJoin', { callId: joiningCallId, disposition: 'applied', joinRevision: joiningCall.revision });
            this._validateSocketResponse(response, 'conversationCallJoined');
        }
        return this.activeCall?.callId === joiningCallId;
    }

    _resolveCallerAvatarUrl(callerAvatar) {
        const helper = this.getAuthenticatedAssetPath();
        return helper.normalizeUserAvatarAssetPath(callerAvatar) || null;
    }

    _renderIncomingCallAvatar(callerName, callerAvatar) {
        const { incomingCallAvatar: avatarEl } = this._elements;
        if (!avatarEl) return;

        const initials = (callerName || 'U').charAt(0).toUpperCase() || 'U';
        const avatarUrl = this._resolveCallerAvatarUrl(callerAvatar);

        avatarEl.classList.add('inline-user-avatar');
        avatarEl.replaceChildren();
        avatarEl.style.backgroundImage = '';

        const fallbackEl = document.createElement('span');
        fallbackEl.className = 'inline-user-avatar-fallback';
        fallbackEl.textContent = initials;
        avatarEl.appendChild(fallbackEl);

        if (!avatarUrl) return;

        const imageEl = document.createElement('img');
        imageEl.className = 'inline-user-avatar-image';
        imageEl.alt = '';
        imageEl.dataset.authSrc = avatarUrl;
        avatarEl.appendChild(imageEl);

        const chatUI = this.getChatUI();
        if (chatUI?.loadAuthenticatedImagesWithin) {
            void Promise.resolve(chatUI.loadAuthenticatedImagesWithin(avatarEl))
                .then(() => {
                    if (imageEl.getAttribute('src')) {
                        fallbackEl.style.display = 'none';
                    }
                })
                .catch((error) => {
                    this.logger?.client?.warn?.('[CallManager] Failed to load caller avatar', error);
                });
        }
    }

    _showIncomingCallOverlay(callerName, callerAvatar) {
        const { incomingCallOverlay: overlay, incomingCallName: nameEl } = this._elements;
        this._setPendingResponse(null);
        if (nameEl) nameEl.textContent = callerName || 'Unknown';
        this._renderIncomingCallAvatar(callerName, callerAvatar);
        if (overlay) overlay.style.display = 'flex';
    }

    _hideIncomingCallOverlay() {
        const { incomingCallOverlay: overlay } = this._elements;
        if (overlay) overlay.style.display = 'none';
    }

    async _startRinging() {
        this._stopRinging();
        if (this._destroyed) return;
        const owner = createOwnerScope({ name: 'call-ring', onLateDisposal: event => {
            if (event.failure) {
                this._ringLateFailures.push(event.failure);
                reportOwnerFailure(this.logger, event.failure);
            }
        } });
        const timerOwner = owner.scope.child('timer', { stop: () => {
            if (this._ringTimeout) clearTimeout(this._ringTimeout);
            this._ringTimeout = null;
        } });
        this._ringOwner = owner;
        this._ringOwners.add(owner);
        const sm = this.getSoundManager();
        try {
            await owner.scope.run('ring-start', async scope => {
                if (await this._playLoopedRingAudio(sm, owner)) return;
                scope.commit('ring-fallback-admission', () => this._scheduleRingFallback(sm, timerOwner.scope));
            });
        } catch (error) {
            if (!owner.scope.isCancellation(error)) throw error;
        }
    }

    async _playLoopedRingAudio(sm, ringOwner) {
        const loopTemplate = sm?._audio?.get?.('voice_join');
        if (!loopTemplate || typeof loopTemplate.cloneNode !== 'function') return false;
        if (typeof sm?._shouldPlay === 'function' && !sm._shouldPlay(null, 'voice', 'voice_join')) return true;
        const ringNode = loopTemplate.cloneNode();
        const owner = ringOwner.scope.child('node', { stop: () => {
            const failures = [];
            for (const stop of [() => ringNode.pause(), () => { ringNode.currentTime = 0; }, () => ringNode.removeAttribute('src'), () => ringNode.load()]) {
                try { stop(); } catch (error) { failures.push(error); }
            }
            if (failures.length) throw new AggregateError(failures, 'Call ring stop failed');
        } });
        this._ringOwners.add(owner);
        owner.scope.bindMedia({ resource: ringNode, logger: this.logger, report: failure => reportOwnerFailure(this.logger, failure) });
        ringNode.loop = true;
        if (typeof sm?._effectiveVolume === 'function') ringNode.volume = sm._effectiveVolume(null, 'voice', 'voice_join');
        this._ringAudioNode = ringNode;
        if (sm?.sinkId) await owner.scope.run('ring-sink-routing', scope => routeMediaElementSink(ringNode, sm.sinkId, { scope, label: 'conversation call ring audio' }));
        try {
            return await owner.scope.run('ring-node-start', async scope => {
                await scope.waitMedia({ site: 'playback-element-play', operation: 'play', resource: ringNode, start: () => ringNode.play() });
                return scope.commit('ring-playing', () => true);
            });
        } catch (error) {
            if (owner.scope.isCancellation(error)) return true;
            reportOwnerFailure(this.logger, { owner: 'call-ring', stage: 'ring-play', error });
            const retiring = owner.retire('ring-play-failed');
            ringOwner.scope.commit('ring-node-retirement-retained', () => this._ringRetirements.add(retiring));
            const receipt = await ringOwner.scope.run('ring-node-retirement', () => retiring);
            for (const failure of [...receipt.disposerFailures, ...receipt.bodyFailures]) reportOwnerFailure(this.logger, failure);
            ringOwner.scope.commit('ring-node-failed', () => { this._ringAudioNode = null; });
            return false;
        }
    }

    _scheduleRingFallback(sm, scope) {
        const work = scope.run('ring-fallback', async activeScope => {
            if (!this.activeCall || !['ringing-in', 'ringing-out'].includes(this.activeCall.status) || !sm?.play) return;
            try {
                await activeScope.run('ring-fallback-play', () => sm.play('voice_join', { roomType: 'voice', isSelf: false, appFocused: document.hasFocus(), scope: activeScope }));
            } catch (error) {
                if (activeScope.isCancellation(error)) throw error;
                reportOwnerFailure(this.logger, { owner: 'call-ring', stage: 'ring-fallback-play', error });
                throw error;
            } finally {
                if (!activeScope.retired && this.activeCall && ['ringing-in', 'ringing-out'].includes(this.activeCall.status)) {
                    activeScope.commit('ring-timer', () => {
                        this._ringTimeout = setTimeout(() => {
                            if (activeScope.retired) return;
                            activeScope.commit('ring-timer-fired', () => {
                                this._ringTimeout = null;
                                this._scheduleRingFallback(sm, activeScope);
                            });
                        }, 3000);
                    });
                }
            }
        });
        work.catch(error => {
            if (!scope.isCancellation(error)) reportOwnerFailure(this.logger, { owner: 'call-ring', stage: 'ring-fallback', error });
        });
    }

    _stopRinging() {
        if (this._ringOwner) {
            const retiring = this._ringOwner.retire('ring-stopped').then(receipt => {
                for (const failure of [...receipt.disposerFailures, ...receipt.bodyFailures]) reportOwnerFailure(this.logger, failure);
                return receipt;
            });
            this._ringRetirements.add(retiring);
            this._ringOwner = null;
        }
        this._ringAudioNode = null;
    }

    _getCallToastNode() {
        if (this._callToastNode?.isConnected) {
            return this._callToastNode;
        }
        const toast = document.createElement('div');
        toast.className = 'call-toast';
        document.body.appendChild(toast);
        this._callToastNode = toast;
        return toast;
    }

    _showCallToast(message) {
        const toast = this._getCallToastNode();
        toast.textContent = message;
        if (this._callToastAnimation) {
            this._callToastAnimation.cancel();
            this._callToastAnimation = null;
        }
        toast.style.opacity = '1';
        toast.style.transform = 'translateX(-50%)';
        const animation = toast.animate(
            [
                { opacity: 1, transform: 'translateX(-50%)' },
                { opacity: 1, transform: 'translateX(-50%)', offset: 0.85 },
                { opacity: 0, transform: 'translateX(-50%) translateY(8px)' }
            ],
            {
                duration: 3500,
                easing: 'ease',
                fill: 'forwards'
            }
        );
        this._callToastAnimation = animation;
        animation.onfinish = () => {
            if (this._callToastAnimation !== animation) return;
            this._callToastAnimation = null;
            if (toast.isConnected) {
                toast.remove();
            }
            if (this._callToastNode === toast) {
                this._callToastNode = null;
            }
        };
    }

    async _cleanup(call, { reason = 'conversation call cleanup', preserveResync = false, preserveCall = false } = {}) {
        if (!preserveResync) this._callResync = null;
        if (!preserveCall) this._callRecovery = null;
        this._stopRinging();
        const { callId, sfuRoomId } = call;
        try {
            if (this._pendingMediaCleanups.has(callId)) {
                await this._pendingMediaCleanups.get(callId);
                return;
            }
            const session = this._joinedCallSessions.get(sfuRoomId);
            if (!session) return;
            try {
                const realtimeSession = this.getRealtimeSession();
                if (typeof realtimeSession?.clearActiveVoiceSession !== 'function') {
                    throw new Error(`[CallManager] RealtimeSession unavailable during cleanup for room ${sfuRoomId}`);
                }
                const cleanup = realtimeSession.clearActiveVoiceSession({ expectedSession: session, reason });
                this._pendingMediaCleanups.set(callId, cleanup);
                await cleanup;
            } finally {
                this._pendingMediaCleanups.delete(callId);
                if (this._joinedCallSessions.get(sfuRoomId) === session) this._joinedCallSessions.delete(sfuRoomId);
            }
        } finally {
            if (!preserveCall && this.activeCall?.callId === callId) this.activeCall = null;
        }
    }

    async destroy() {
        this._callResync = null;
        if (this._destroyPromise) {
            return this._destroyPromise;
        }

        this._destroyed = true;
        this._setPendingResponse(null);
        this._stopRinging();
        const { acceptBtn, declineBtn } = this._elements;
        if (acceptBtn) acceptBtn.removeEventListener('click', this._handleAcceptClick);
        if (declineBtn) declineBtn.removeEventListener('click', this._handleDeclineClick);

        this._destroyPromise = (async () => {
            try {
                const pending = new Map([...this._pendingMediaCleanups, ...this._pendingLeaves]);
                if (this.activeCall) pending.set(this.activeCall.callId, this.endCall());
                const results = await Promise.allSettled(pending.values());
                const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
                if (errors.length === 1) throw errors[0];
                if (errors.length) throw new AggregateError(errors, 'Conversation call teardown failed');
            } finally {
                this._stopRinging();
                await Promise.all(this._ringRetirements);
                const ringReceipts = await Promise.all(Array.from(this._ringOwners, owner => owner.retire('call-manager-destroyed')));
                const ringSnapshots = Array.from(this._ringOwners, owner => owner.scope.snapshot());
                this._hideIncomingCallOverlay();
                if (this._callToastAnimation) {
                    this._callToastAnimation.onfinish = null;
                    this._callToastAnimation.cancel();
                    this._callToastAnimation = null;
                }
                if (this._callToastNode?.isConnected) {
                    this._callToastNode.remove();
                }
                this._callToastNode = null;
                this._elements = {
                    acceptBtn: null,
                    declineBtn: null,
                    incomingCallOverlay: null,
                    incomingCallName: null,
                    incomingCallStatus: null,
                    incomingCallAvatar: null
                };
                this._handleAcceptClick = null;
                this._handleDeclineClick = null;
                const failures = ringReceipts.flatMap(receipt => [...receipt.disposerFailures, ...receipt.bodyFailures].map(failure => failure.error));
                failures.push(...this._ringLateFailures.map(failure => failure.error));
                if (ringSnapshots.some(snapshot => snapshot.pendingAcquisitions.length || snapshot.mediaDispositions.some(entry => entry.pendingOperationIds.length))) failures.push(new Error('Call ring retirement has pending operations'));
                if (failures.length) throw new AggregateError([...new Set(failures)], 'Call ring retirement failed');
            }
        })();

        return this._destroyPromise;
    }
}

export default CallManager;

import crypto from 'crypto';

export const CONVERSATION_CALL_RING_TIMEOUT_MS = 60_000;

function normalizeUserIds(userIds) {
    return Array.from(new Set(
        (Array.isArray(userIds) ? userIds : [])
            .map((userId) => (userId || ''))
            .filter(Boolean)
    ));
}

function requireId(value, label) {
    const id = (value || '');
    if (!id) {
        throw new Error(`${label} is required`);
    }
    return id;
}

function createCallManagerError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

class ConversationCallManager {
    constructor() {
        this.activeCalls = new Map();
        this._activeCallIdsByUserId = new Map();
        // Committed call ownership: one live call per conversation room.
        this._callIdsByRoomId = new Map();
        // In-flight reservations taken before the SFU room exists. They make the
        // "one call per user / one call per conversation" invariant atomic across
        // the awaits in StartConversationCallHandler.
        this._reservedCallIdsByUserId = new Map();
        this._reservedCallIdsByRoomId = new Map();
        this._pendingConversationCallAdmissions = new Set();
        this._conversationCallRetirements = new Set();
    }

    getConversationCallRetirement(call, userId) {
        return Array.from(this._conversationCallRetirements).findLast((record) => (
            record.call === call && record.userId === userId
        )) || null;
    }

    retainConversationCallRetirement({ call, userId = null, room, peers, terminalCall }) {
        const record = {
            callId: call.callId,
            call,
            userId,
            participation: call.participantLifetimes.get(userId) || null,
            room,
            peers,
            terminalCall,
            terminalSettlements: new Map(),
            promise: null,
            status: 'pending',
            stages: [],
            failures: []
        };
        if (userId !== null) {
            let settlements = call.terminalSettlements.get(userId);
            if (!settlements) {
                settlements = record.participation ? record.participation.terminalSettlements : new Map();
                call.terminalSettlements.set(userId, settlements);
            }
            record.terminalSettlements.set(userId, settlements);
        }
        this._conversationCallRetirements.add(record);
        return record;
    }

    settleConversationCallRetirement(record) {
        record.status = record.failures.length > 0 ? 'failed-retained' : 'settled';
        if (record.status === 'settled') this._conversationCallRetirements.delete(record);
    }

    listConversationCallRetirements() {
        return Array.from(this._conversationCallRetirements, (record) => ({
            ...record,
            stages: record.stages.map((stage) => ({ ...stage })),
            failures: record.failures.slice()
        }));
    }

    recordConversationCallNotification(call, userId, socket) {
        let sockets = call.notificationRecipients.get(userId);
        if (!sockets) {
            sockets = new Set();
            call.notificationRecipients.set(userId, sockets);
        }
        sockets.add(socket);
    }

    beginConversationCallAdmission(roomId) {
        const admission = { roomId: requireId(roomId, 'roomId'), invalidatedUserIds: new Set() };
        this._pendingConversationCallAdmissions.add(admission);
        return admission;
    }

    releaseConversationCallAdmission(admission) {
        this._pendingConversationCallAdmissions.delete(admission);
    }

    invalidateConversationCallAdmissions({ roomId, userId }) {
        for (const call of this.activeCalls.values()) {
            if (roomId === null || call.roomId === roomId) call.pendingMediaJoins.delete(userId);
        }
        for (const admission of this._pendingConversationCallAdmissions) {
            if (roomId === null || admission.roomId === roomId) {
                admission.invalidatedUserIds.add(userId);
            }
        }
    }

    _setUserCallIndex(userId, callId) {
        const normalizedUserId = (userId || '');
        if (normalizedUserId) {
            this._activeCallIdsByUserId.set(normalizedUserId, callId);
        }
    }

    _restoreUserCallIndex(userId, excludedCallId) {
        const normalizedUserId = (userId || '');
        if (!normalizedUserId) {
            return;
        }

        for (const candidateCall of this.activeCalls.values()) {
            if (candidateCall.callId === excludedCallId) {
                continue;
            }
            if (
                candidateCall.participantUserIds.has(normalizedUserId) ||
                candidateCall.ringingUserIds.has(normalizedUserId) || candidateCall.pendingMediaJoins.has(normalizedUserId)
            ) {
                this._activeCallIdsByUserId.set(normalizedUserId, candidateCall.callId);
                return;
            }
        }

        this._activeCallIdsByUserId.delete(normalizedUserId);
    }

    _syncUserIndexes(call) {
        for (const userId of call.participantUserIds) {
            this._setUserCallIndex(userId, call.callId);
        }
        for (const userId of call.ringingUserIds) {
            this._setUserCallIndex(userId, call.callId);
        }
    }

    _removeCallFromUserIndexes(call) {
        const userIds = new Set([
            ...call.participantUserIds,
            ...call.ringingUserIds,
            ...call.declinedUserIds,
            ...call.unansweredUserIds,
            ...call.pendingMediaJoins.keys()
        ]);
        for (const userId of userIds) {
            if (this._activeCallIdsByUserId.get(userId) === call.callId) {
                this._restoreUserCallIndex(userId, call.callId);
            }
        }
    }

    // "One call per user" spans committed calls AND in-flight reservations: a user
    // whose own start is still allocating its SFU room must not be rung into, or
    // allowed to accept, a second call.
    isUserAvailableForConversationCall(userId) {
        const normalizedUserId = (userId || '');
        if (!normalizedUserId) {
            return false;
        }
        return !this.getCallByUserId(normalizedUserId)
            && !this._reservedCallIdsByUserId.has(normalizedUserId);
    }

    // Synchronous critical section: nothing may await between the invariant
    // checks and the reservation writes, so two concurrent startConversationCall
    // messages can never both allocate a call for the same user or conversation.
    reserveConversationCall({ roomId, startedByUserId }) {
        const normalizedRoomId = requireId(roomId, 'roomId');
        const normalizedUserId = requireId(startedByUserId, 'startedByUserId');

        if (!this.isUserAvailableForConversationCall(normalizedUserId)) {
            throw createCallManagerError('ALREADY_IN_CALL', 'You are already in a call');
        }
        if (this._callIdsByRoomId.has(normalizedRoomId) || this._reservedCallIdsByRoomId.has(normalizedRoomId)) {
            throw createCallManagerError('CALL_ALREADY_ACTIVE', 'This private conversation already has an active call');
        }

        const callId = crypto.randomUUID();
        this._reservedCallIdsByUserId.set(normalizedUserId, callId);
        this._reservedCallIdsByRoomId.set(normalizedRoomId, callId);
        return { callId, roomId: normalizedRoomId, startedByUserId: normalizedUserId };
    }

    releaseConversationCallReservation({ callId, roomId, startedByUserId }) {
        const normalizedCallId = requireId(callId, 'callId');
        const normalizedRoomId = requireId(roomId, 'roomId');
        const normalizedUserId = requireId(startedByUserId, 'startedByUserId');

        if (this._reservedCallIdsByUserId.get(normalizedUserId) === normalizedCallId) {
            this._reservedCallIdsByUserId.delete(normalizedUserId);
        }
        if (this._reservedCallIdsByRoomId.get(normalizedRoomId) === normalizedCallId) {
            this._reservedCallIdsByRoomId.delete(normalizedRoomId);
        }
    }

    createConversationCall({
        callId,
        roomId,
        roomType,
        sfuRoomId,
        title,
        startedByUserId,
        startedByPeerId,
        ringingUserIds,
        titleByUserId = null
    }) {
        const normalizedCallId = requireId(callId, 'callId');
        const normalizedRoomId = requireId(roomId, 'roomId');
        const normalizedStartedByUserId = requireId(startedByUserId, 'startedByUserId');
        const normalizedStartedByPeerId = requireId(startedByPeerId, 'startedByPeerId');

        if (
            this._reservedCallIdsByRoomId.get(normalizedRoomId) !== normalizedCallId ||
            this._reservedCallIdsByUserId.get(normalizedStartedByUserId) !== normalizedCallId
        ) {
            throw createCallManagerError(
                'CALL_RESERVATION_REQUIRED',
                `Conversation call ${normalizedCallId} was not reserved for room ${normalizedRoomId}`
            );
        }

        const participants = new Set([normalizedStartedByUserId]);
        const ringing = new Set(normalizeUserIds(ringingUserIds));
        const call = {
            callId: normalizedCallId,
            roomId: normalizedRoomId,
            roomType: String(roomType),
            sfuRoomId: String(sfuRoomId),
            title: String(title || 'Conversation Call'),
            status: 'active',
            startedByUserId: normalizedStartedByUserId,
            startedAt: new Date().toISOString(),
            createdAt: Date.now(),
            participantUserIds: participants,
            participantLifetimes: new Map([[normalizedStartedByUserId, { userId: normalizedStartedByUserId, peerId: normalizedStartedByPeerId, terminalSettlements: new Map() }]]),
            pendingMediaJoins: new Map(),
            ringingUserIds: ringing,
            declinedUserIds: new Set(),
            unansweredUserIds: new Set(),
            ringDeadlines: new Map(),
            notificationRecipients: new Map(),
            terminalSettlements: new Map(),
            titleByUserId: titleByUserId instanceof Map ? titleByUserId : new Map(),
            revision: 0
        };

        this._reservedCallIdsByUserId.delete(normalizedStartedByUserId);
        this._reservedCallIdsByRoomId.delete(normalizedRoomId);
        this.activeCalls.set(normalizedCallId, call);
        this._callIdsByRoomId.set(normalizedRoomId, normalizedCallId);
        this._syncUserIndexes(call);
        return call;
    }

    getCall(callId) {
        return this.activeCalls.get((callId || '')) || null;
    }

    getCallByUserId(userId) {
        const normalizedUserId = (userId || '');
        const callId = this._activeCallIdsByUserId.get(normalizedUserId);
        if (!callId) {
            return null;
        }
        const call = this.activeCalls.get(callId);
        if (!call) {
            this._activeCallIdsByUserId.delete(normalizedUserId);
            return null;
        }
        if (!call.participantUserIds.has(normalizedUserId) && !call.ringingUserIds.has(normalizedUserId) && !call.pendingMediaJoins.has(normalizedUserId)) {
            this._restoreUserCallIndex(normalizedUserId, callId);
            return null;
        }
        return call;
    }

    getCallByRoomId(roomId) {
        const normalizedRoomId = (roomId || '');
        const callId = this._callIdsByRoomId.get(normalizedRoomId);
        if (!callId) {
            return null;
        }
        const call = this.activeCalls.get(callId);
        if (!call) {
            this._callIdsByRoomId.delete(normalizedRoomId);
            return null;
        }
        return call;
    }

    listActiveCalls() {
        return Array.from(this.activeCalls.values());
    }

    listCallsOlderThan(maxAgeMs) {
        const cutoff = Date.now() - Number(maxAgeMs);
        return Array.from(this.activeCalls.values()).filter((call) => call.createdAt < cutoff);
    }

    addParticipant(callId, userId, peerId, answeredFromRing = false) {
        const call = this.getCall(callId);
        if (!call) {
            return null;
        }
        const normalizedUserId = (userId || '');
        const normalizedPeerId = requireId(peerId, 'peerId');
        if (!call.participantUserIds.has(normalizedUserId)) {
            for (const delivery of call.terminalSettlements.get(normalizedUserId)?.values() || []) {
                if (delivery.status === 'pending') delivery.status = 'superseded';
            }
            call.terminalSettlements.delete(normalizedUserId);
        }
        this.clearRingDeadline(call, normalizedUserId);
        call.ringingUserIds.delete(normalizedUserId);
        call.declinedUserIds.delete(normalizedUserId);
        call.unansweredUserIds.delete(normalizedUserId);
        call.participantUserIds.add(normalizedUserId);
        if (!call.participantLifetimes.has(normalizedUserId)) {
            const participation = { userId: normalizedUserId, peerId: normalizedPeerId, answeredFromRing, joinRevision: call.revision + 1, terminalSettlements: new Map() };
            call.participantLifetimes.set(normalizedUserId, participation);
            call.pendingMediaJoins.set(normalizedUserId, participation);
        }
        call.revision += 1;
        this._setUserCallIndex(normalizedUserId, call.callId);
        return call;
    }

    clearRingDeadline(call, userId) {
        clearTimeout(call.ringDeadlines.get(userId));
        call.ringDeadlines.delete(userId);
    }

    markUnanswered(callId, userId) {
        const call = this.getCall(callId);
        if (!call?.ringingUserIds.has(userId)) return null;
        this.clearRingDeadline(call, userId);
        call.ringingUserIds.delete(userId);
        call.unansweredUserIds.add(userId);
        call.revision += 1;
        this._restoreUserCallIndex(userId, callId);
        return call;
    }

    returnToRinging(callId, userId) {
        const call = this.removeParticipant(callId, userId);
        if (!call) return null;
        call.ringingUserIds.add(userId);
        call.unansweredUserIds.delete(userId);
        call.declinedUserIds.delete(userId);
        this._setUserCallIndex(userId, callId);
        return call;
    }

    decline(callId, userId) {
        const call = this.getCall(callId);
        if (!call) {
            return null;
        }
        const normalizedUserId = (userId || '');
        call.pendingMediaJoins.delete(normalizedUserId);
        this.clearRingDeadline(call, normalizedUserId);
        call.ringingUserIds.delete(normalizedUserId);
        if (!call.participantUserIds.has(normalizedUserId)) {
            call.declinedUserIds.add(normalizedUserId);
        }
        call.revision += 1;
        if (this._activeCallIdsByUserId.get(normalizedUserId) === call.callId && !call.participantUserIds.has(normalizedUserId)) {
            this._restoreUserCallIndex(normalizedUserId, call.callId);
        }
        return call;
    }

    requireUserInCall(callId, userId) {
        const call = this.getCall(callId);
        if (!call) {
            const error = new Error('Call not found or already ended');
            error.code = 'CALL_NOT_FOUND';
            throw error;
        }
        const normalizedUserId = (userId || '');
        if (!call.participantUserIds.has(normalizedUserId) && !call.ringingUserIds.has(normalizedUserId) && !call.pendingMediaJoins.has(normalizedUserId)) {
            const error = new Error('Not a participant of this call');
            error.code = 'CALL_NOT_PARTICIPANT';
            throw error;
        }
        return call;
    }

    removeParticipant(callId, userId, { preserveMediaJoin = false } = {}) {
        const call = this.getCall(callId);
        if (!call) {
            return null;
        }
        const normalizedUserId = (userId || '');
        if (!preserveMediaJoin) call.pendingMediaJoins.delete(normalizedUserId);
        call.participantUserIds.delete(normalizedUserId);
        call.participantLifetimes.delete(normalizedUserId);
        this.clearRingDeadline(call, normalizedUserId);
        call.ringingUserIds.delete(normalizedUserId);
        call.revision += 1;
        if (this._activeCallIdsByUserId.get(normalizedUserId) === call.callId) {
            this._restoreUserCallIndex(normalizedUserId, call.callId);
        }
        if (preserveMediaJoin) this._setUserCallIndex(normalizedUserId, callId);
        return call;
    }

    removeCall(callId) {
        const normalizedCallId = (callId || '');
        const call = this.activeCalls.get(normalizedCallId);
        if (!call) {
            return null;
        }
        for (const userId of call.ringDeadlines.keys()) this.clearRingDeadline(call, userId);
        this.activeCalls.delete(normalizedCallId);
        if (this._callIdsByRoomId.get(call.roomId) === normalizedCallId) {
            this._callIdsByRoomId.delete(call.roomId);
        }
        this._removeCallFromUserIndexes(call);
        call.pendingMediaJoins.clear();
        call.status = 'ended';
        call.revision += 1;
        return call;
    }

    // Roster authority is the live conversation membership held by roomsDb, never
    // a snapshot taken when the call started. This only reports how the
    // given viewer relates to the call's own ringing/participant/decline sets.
    _resolveViewerStatus(call, userId) {
        const normalizedUserId = (userId || '');
        if (call.status === 'ended') {
            return 'ended';
        }
        if (call.declinedUserIds.has(normalizedUserId)) {
            return 'declined';
        }
        if (call.unansweredUserIds.has(normalizedUserId)) {
            return 'unanswered';
        }
        if (call.ringingUserIds.has(normalizedUserId)) {
            return 'ringing-in';
        }
        if (call.participantUserIds.has(normalizedUserId)) {
            return call.startedByUserId === normalizedUserId
                && call.ringingUserIds.size > 0
                && call.participantUserIds.size === 1
                ? 'ringing-out'
                : 'active';
        }
        return call.status;
    }

    toDTO(call, userId = null) {
        if (!call) {
            return null;
        }
        const normalizedUserId = (userId || '');
        const title = normalizedUserId && call.titleByUserId.has(normalizedUserId)
            ? call.titleByUserId.get(normalizedUserId)
            : call.title;
        return {
            callId: call.callId,
            roomId: call.roomId,
            roomType: call.roomType,
            sfuRoomId: call.sfuRoomId,
            title,
            status: this._resolveViewerStatus(call, normalizedUserId),
            startedByUserId: call.startedByUserId,
            startedAt: call.startedAt,
            participantUserIds: Array.from(call.participantUserIds),
            ringingUserIds: Array.from(call.ringingUserIds),
            declinedUserIds: Array.from(call.declinedUserIds),
            unansweredUserIds: Array.from(call.unansweredUserIds),
            revision: call.revision
        };
    }
}

const callManager = new ConversationCallManager();
export default callManager;

import runtime from '../../../serverRuntime.js';
import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import callManager, { CONVERSATION_CALL_RING_TIMEOUT_MS } from '../../callManager.js';
import roomsDb from '../../roomsDb.js';
import {
    evaluateRoomAccess,
    listAuthorizedUserIdsForRoom,
    requireRoomAccess
} from '../../conversationAccessService.js';
import { allRooms, CONVERSATION_CALL_ROOM_PREFIX } from '../../mediasoup/roomManager.js';
import Room from '../../mediasoup/room.js';
import { getPeerEntriesByUserId, getPeersByUserId, getPeerUser, isSocketOpen } from '../../mediasoup/peerManager.js';
import { sendSocketMessage, sendError } from '../../socketMessageUtils.js';
import Logger from '../../Logger.js';

const logger = new Logger('ConversationCallHandlers');

function armRingDeadline(call, userId) {
    callManager.clearRingDeadline(call, userId);
    call.ringDeadlines.set(userId, setTimeout(() => {
        settleRingDeadline(call, userId).catch((error) => {
            logger.error(`[ConversationCall] ring deadline failed for call ${call.callId}:`, error);
        });
    }, CONVERSATION_CALL_RING_TIMEOUT_MS));
}

async function settleRingDeadline(call, userId) {
    if (callManager.getCall(call.callId) !== call || !call.ringingUserIds.has(userId)) return;
    callManager.markUnanswered(call.callId, userId);
    if (call.roomType === 'direct') {
        await endConversationCall(call);
    } else if (!(await endCallIfRoomEmpty(call, call.sfuRoomId))) {
        await broadcastCallEvent(call, 'conversationCallLeft');
    }
}

// A conversation call older than this is only kept alive by peers actually joined
// to its SFU room; otherwise the server sweep ends it.
const STALE_CONVERSATION_CALL_MAX_AGE_MS = 3_600_000;

function createConversationCallError(code, message, cause = null, details = {}) {
    const error = new Error(message, cause ? { cause } : undefined);
    error.code = code;
    Object.assign(error, details);
    return error;
}

function normalizeId(value, label) {
    const id = (value || '');
    if (!id) {
        throw new Error(`${label} is required`);
    }
    return id;
}

function requirePrivateRoom(room) {
    if (!room) {
        const error = new Error('Private conversation not found');
        error.code = 'NOT_FOUND';
        throw error;
    }
    const roomKind = String(room.private_room_kind || '').trim();
    if (room.is_private !== true || (roomKind !== 'direct' && roomKind !== 'private_group')) {
        const error = new Error('Conversation calls require a private conversation room');
        error.code = 'BAD_REQUEST';
        throw error;
    }
}

async function requireCallAccess(roomId, userId) {
    return requireRoomAccess({
        userId,
        roomId,
        action: 'call',
        surface: 'conversation_call'
    });
}

async function listCallAuthorizedUserIds(roomId) {
    return listAuthorizedUserIdsForRoom({ roomId, action: 'call' });
}

async function loadConversationContext(roomId, userId) {
    const room = await roomsDb.getRoomById(roomId);
    requirePrivateRoom(room);
    await requireRoomAccess({
        userId,
        roomId,
        action: 'call',
        surface: 'conversation_call'
    });
    const members = await roomsDb.getPrivateRoomMembersForRoom(roomId);
    const memberUserIds = members
        .map((member) => (member?.userId || ''))
        .filter(Boolean);
    const authorizedUserIds = await listCallAuthorizedUserIds(roomId);
    return { room, members, memberUserIds, authorizedUserIds };
}

function normalizeCallTitle(value) {
    return String(value ?? '').trim();
}

function resolveRoomTitle(room, fallbackTitle = 'Conversation Call') {
    const title = normalizeCallTitle(room?.name);
    if (title) {
        return title;
    }

    const fallback = normalizeCallTitle(fallbackTitle);
    if (fallback) {
        return fallback;
    }

    return 'Conversation Call';
}

function buildTitleByUserId(room, members, memberUserIds, fallbackTitle) {
    const titleByUserId = new Map();
    const roomKind = (room?.private_room_kind || '');
    if (roomKind === 'direct') {
        const displayNamesByUserId = new Map(members.map((member) => [
            String(member.userId),
            normalizeCallTitle(member.displayName) || String(member.userId)
        ]));
        for (const userId of memberUserIds) {
            const peerUserId = memberUserIds.find((memberUserId) => memberUserId !== userId) || null;
            titleByUserId.set(userId, displayNamesByUserId.get(peerUserId) || fallbackTitle);
        }
        return titleByUserId;
    }

    for (const userId of memberUserIds) {
        titleByUserId.set(userId, resolveRoomTitle(room, fallbackTitle));
    }
    return titleByUserId;
}

function isUserFreeForRing(userId) {
    return callManager.isUserAvailableForConversationCall(userId);
}

// Joining an existing call is allowed only when the user is not committed to, and
// holds no in-flight reservation for, any other conversation call.
function requireUserAvailableForCall(userId, callId) {
    const existingCall = callManager.getCallByUserId(userId);
    if (existingCall && existingCall.callId === callId) {
        return;
    }
    if (!callManager.isUserAvailableForConversationCall(userId)) {
        const error = new Error('You are already in a call');
        error.code = 'ALREADY_IN_CALL';
        throw error;
    }
}

function getOnlineFreeRingUserIds(memberUserIds, authorizedUserIds, callerId, roomType) {
    const authorized = new Set(authorizedUserIds);
    const candidates = memberUserIds.filter((userId) => userId !== callerId);
    const ringUserIds = [];

    for (const userId of candidates) {
        if (!authorized.has(userId)) {
            if (roomType === 'direct') {
                const error = new Error('User is not online');
                error.code = 'USER_OFFLINE';
                throw error;
            }
            continue;
        }
        const isOnline = getPeersByUserId(userId).some((peer) => isSocketOpen(peer?.socket));
        if (!isOnline) {
            if (roomType === 'direct') {
                const error = new Error('User is not online');
                error.code = 'USER_OFFLINE';
                throw error;
            }
            continue;
        }
        if (!isUserFreeForRing(userId)) {
            if (roomType === 'direct') {
                const error = new Error('User is already in a call');
                error.code = 'USER_BUSY';
                throw error;
            }
            continue;
        }
        ringUserIds.push(userId);
    }

    return ringUserIds;
}

async function createHiddenCallRoom({ callId, roomId, title, maxParticipants, maxFileSize }) {
    const { mediasoupWorkers } = runtime;
    if (!mediasoupWorkers || mediasoupWorkers.length === 0) {
        const error = new Error('No mediasoup workers available');
        error.code = 'SERVER_ERROR';
        throw error;
    }

    const sfuRoomId = `${CONVERSATION_CALL_ROOM_PREFIX}${callId}`;
    const worker = mediasoupWorkers[allRooms.size % mediasoupWorkers.length];
    const room = await Room.createRoom({
        mediasoupWorker: worker,
        roomId: sfuRoomId,
        roomName: title,
        roomType: 'voice',
        isCallRoom: true,
        maxParticipants,
        maxFileSize
    });

    room._conversationCallId = callId;
    room._conversationRoomId = String(roomId);
    room._sfuRoomId = sfuRoomId;

    room.on('close', () => {
        allRooms.delete(sfuRoomId);
    });
    room.on('peerClosed', ({ peerId, participation }) => {
        handleCallRoomPeerClosed(callId, peerId, participation).catch((error) => {
            logger.error(`[ConversationCall] peer-loss reconcile failed for call ${callId}:`, error);
        });
    });

    allRooms.set(sfuRoomId, room);
    return sfuRoomId;
}

async function discardAllocatedCallRoom(sfuRoomId) {
    const room = allRooms.get(sfuRoomId);
    if (room && !room._closed) {
        await room.close();
    }
    allRooms.delete(sfuRoomId);
}

async function compensateReservedConversationCall(reservation, allocatedSfuRoomId, primaryError) {
    callManager.releaseConversationCallReservation(reservation);
    if (allocatedSfuRoomId === null) return;
    try {
        await discardAllocatedCallRoom(allocatedSfuRoomId);
    } catch (cleanupError) {
        const aggregate = new AggregateError(
            [primaryError, cleanupError],
            `Failed starting conversation call ${reservation.callId} and failed discarding its allocated SFU room`
        );
        aggregate.code = 'CONVERSATION_CALL_START_CLEANUP_FAILED';
        aggregate.callId = reservation.callId;
        aggregate.sfuRoomId = allocatedSfuRoomId;
        throw aggregate;
    }
}

async function startReservedConversationCall({ admission, reservation, room, members, memberUserIds, authorizedUserIds, startedByUserId, startedByPeerId }) {
    const roomKind = String(room.private_room_kind);
    const title = resolveRoomTitle(room);
    let allocatedSfuRoomId = null;
    let refusal;
    try {
        allocatedSfuRoomId = await createHiddenCallRoom({
            callId: reservation.callId,
            roomId: reservation.roomId,
            title,
            maxParticipants: Number(room.max_participants),
            maxFileSize: room.max_file_size
        });
        if (admission.invalidatedUserIds.has(startedByUserId)) {
            refusal = { status: 'refused', code: 'FORBIDDEN', message: 'Call access revoked' };
        } else if (roomKind === 'direct' && memberUserIds.some((userId) => userId !== startedByUserId
            && admission.invalidatedUserIds.has(userId))) {
            refusal = { status: 'refused', code: 'USER_OFFLINE', message: 'User is not online' };
        } else {
            const admittedUserIds = authorizedUserIds.filter((userId) => !admission.invalidatedUserIds.has(userId));
            const ringUserIds = getOnlineFreeRingUserIds(memberUserIds, admittedUserIds, startedByUserId, roomKind);
            const call = callManager.createConversationCall({
                callId: reservation.callId,
                roomId: reservation.roomId,
                roomType: roomKind,
                sfuRoomId: allocatedSfuRoomId,
                title,
                startedByUserId,
                startedByPeerId,
                ringingUserIds: ringUserIds,
                titleByUserId: buildTitleByUserId(room, members, memberUserIds, title)
            });
            for (const userId of call.ringingUserIds) armRingDeadline(call, userId);
            return { status: 'started', call };
        }
    } catch (error) {
        await compensateReservedConversationCall(reservation, allocatedSfuRoomId, error);
        throw error;
    }
    await compensateReservedConversationCall(
        reservation, allocatedSfuRoomId, createConversationCallError(refusal.code, refusal.message)
    );
    return refusal;
}

function canPublishCallEvent(call, publication, recipientUserId = null) {
    if (callManager.getCall(call.callId) !== call) return false;
    if (publication && (publication.admission.invalidatedUserIds.has(publication.userId)
        || call.terminalSettlements.has(publication.userId))) return false;
    return recipientUserId === null || (!call.terminalSettlements.has(recipientUserId)
        && !publication?.admission.invalidatedUserIds.has(recipientUserId));
}

async function sendCallEventToUser(userId, event, call, publication) {
    const peers = getPeersByUserId(userId).filter((peer) => isSocketOpen(peer?.socket));
    const results = await Promise.allSettled(peers.map((peer) => {
        if (!canPublishCallEvent(call, publication, userId)) return false;
        callManager.recordConversationCallNotification(call, userId, peer.socket);
        return sendSocketMessage(peer.socket, { event, data: callManager.toDTO(call, userId) });
    }));
    const failures = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
    if (failures.length > 0) throw new AggregateError(failures, `Failed sending ${event} to conversation call sockets`);
    return peers.length > 0;
}

async function resolveCallEventRecipients(call, userIds) {
    const authorizedUserIds = new Set(await listCallAuthorizedUserIds(call.roomId));
    if (!userIds) {
        return Array.from(authorizedUserIds);
    }
    return Array.from(new Set(userIds.map(String)))
        .filter((userId) => authorizedUserIds.has(userId));
}

async function broadcastCallEvent(call, event, userIds = null, publication = null) {
    if (!canPublishCallEvent(call, publication)) return;
    const recipients = await resolveCallEventRecipients(call, userIds);
    if (!canPublishCallEvent(call, publication)) return;
    const failures = [];
    await Promise.all(recipients.map(async (userId) => {
        try {
            await sendCallEventToUser(userId, event, call, publication);
        } catch (error) {
            failures.push(createConversationCallError(
                'CONVERSATION_CALL_EVENT_SEND_FAILED',
                `Failed to send ${event} to conversation call member`,
                error,
                { userId, callId: call.callId, event }
            ));
        }
    }));
    if (failures.length > 0) {
        const error = new AggregateError(failures, `Failed to broadcast ${event} to ${failures.length} conversation call member(s)`);
        error.code = 'CONVERSATION_CALL_BROADCAST_FAILED';
        error.callId = call.callId;
        error.event = event;
        throw error;
    }
}

function countJoinedPeers(room) {
    const joinedPeers = room?._peerManager?.getJoinedPeers?.() || [];
    return Array.isArray(joinedPeers) ? joinedPeers.length : Number(joinedPeers.size || 0);
}

function snapshotEndedCall(call) {
    return {
        ...call,
        status: 'ended',
        participantUserIds: new Set(),
        participantLifetimes: new Map(),
        ringingUserIds: new Set(),
        declinedUserIds: new Set(),
        unansweredUserIds: new Set(call.unansweredUserIds),
        titleByUserId: new Map(call.titleByUserId)
    };
}

function captureCallTerminalPeers(call) {
    const userIds = new Set([
        ...call.notificationRecipients.keys(), ...call.participantUserIds, ...call.ringingUserIds, ...call.declinedUserIds
    ]);
    return Array.from(userIds).flatMap((userId) => Array.from(new Set([
        ...(call.notificationRecipients.get(userId) || []), ...getPeersByUserId(userId).map((peer) => peer.socket)
    ]), (socket) => ({ socket, userId })));
}

async function settleCallRetirementStage(record, stage, effect) {
    const disposition = { stage, status: 'pending' };
    record.stages.push(disposition);
    try {
        const value = await effect();
        disposition.status = value?.status === 'target-gone' ? 'target-gone' : 'settled';
        return value;
    } catch (error) {
        disposition.status = 'failed-retained';
        record.failures.push({ stage, error });
        return undefined;
    }
}

function captureRetirementTerminal(record, peers) {
    return peers.map(({ socket, userId }) => {
        let settlements = record.terminalSettlements.get(userId);
        if (!settlements) {
            settlements = record.call.terminalSettlements.get(userId) || new Map();
            record.call.terminalSettlements.set(userId, settlements);
            record.terminalSettlements.set(userId, settlements);
        }
        let delivery = settlements.get(socket);
        if (!delivery) {
            const data = callManager.toDTO(record.terminalCall, userId);
            for (const field of ['participantUserIds', 'ringingUserIds', 'declinedUserIds']) Object.freeze(data[field]);
            delivery = { socket, userId, data: Object.freeze(data), promise: null, status: 'pending', error: null };
            settlements.set(socket, delivery);
        }
        return delivery;
    });
}

async function deliverRetirementTerminal(delivery) {
    try {
        if (delivery.status === 'superseded') return { status: 'superseded' };
        if (!isSocketOpen(delivery.socket)) {
            delivery.status = 'target-gone';
            return { status: 'target-gone' };
        }
        await sendSocketMessage(delivery.socket, { event: 'conversationCallEnded', data: delivery.data });
        delivery.status = 'applied';
        return { status: 'applied' };
    } catch (error) {
        delivery.status = 'failed-retained';
        delivery.error = error;
        throw error;
    }
}

async function sendRetirementTerminal(record, peers, stage) {
    const results = await Promise.all(captureRetirementTerminal(record, peers).map((delivery) => {
        if (!delivery.promise) delivery.promise = deliverRetirementTerminal(delivery);
        return settleCallRetirementStage(record, stage, () => delivery.promise);
    }));
    return results.some((result) => result?.status === 'applied');
}

async function settleCallEnd(record, closeErrorCode) {
    const { call, room } = record;
    const close = settleCallRetirementStage(record, 'room_close', async () => {
        if (room && !room._closed) {
            try {
                await room.close();
            } catch (error) {
                throw createConversationCallError(closeErrorCode, 'Failed closing conversation call room', error, {
                    roomId: call.roomId, sfuRoomId: call.sfuRoomId, callId: call.callId
                });
            }
        }
        if (allRooms.get(call.sfuRoomId) === room) allRooms.delete(call.sfuRoomId);
    });
    const terminal = settleCallRetirementStage(record, 'call_terminal', async () => {
        const owed = sendRetirementTerminal(record, record.peers, 'call_terminal');
        const recipients = await settleCallRetirementStage(record, 'terminal_recipients', () => resolveCallEventRecipients(record.terminalCall, null));
        const peers = [];
        for (const userId of recipients || []) {
            for (const peer of getPeersByUserId(userId)) {
                if (!record.peers.some(({ socket }) => socket === peer.socket)) peers.push({ socket: peer.socket, userId });
            }
        }
        record.peers.push(...peers);
        await Promise.all([owed, sendRetirementTerminal(record, peers, 'call_terminal')]);
    });
    await Promise.all([close, terminal]);
    callManager.settleConversationCallRetirement(record);
    if (record.failures.length > 0) {
        const error = record.failures.length === 1 ? record.failures[0].error : new AggregateError(
            record.failures.map((failure) => failure.error), 'Failed settling conversation call end'
        );
        error.retirementFailures = record.failures;
        throw error;
    }
    return call;
}

function retireConversationCall(call, room, closeErrorCode) {
    const existing = callManager.getConversationCallRetirement(call, null);
    if (existing) return existing.promise;
    if (callManager.getCall(call.callId) !== call) return Promise.resolve(null);
    const record = callManager.retainConversationCallRetirement({
        call, room, peers: captureCallTerminalPeers(call), terminalCall: snapshotEndedCall(call)
    });
    callManager.removeCall(call.callId);
    record.terminalCall = snapshotEndedCall(call);
    captureRetirementTerminal(record, record.peers);
    record.promise = settleCallEnd(record, closeErrorCode);
    return record.promise;
}

async function endCallIfRoomEmpty(call, roomId) {
    const room = allRooms.get(roomId);
    if (room && countJoinedPeers(room) > 0) return false;
    await retireConversationCall(call, room, 'CONVERSATION_CALL_EMPTY_ROOM_CLOSE_FAILED');
    return true;
}

async function endConversationCall(call) {
    if (!call) return null;
    return retireConversationCall(call, allRooms.get(call.sfuRoomId), 'CONVERSATION_CALL_ROOM_CLOSE_FAILED');
}

async function handleCallRoomPeerClosed(callId, peerId, participation) {
    await reconcileConversationCallPeerLoss({ callId, peerId, participation });
}

export async function reconcileConversationCallPeerLoss({ callId = null, peerId, userId = null, participation = undefined }) {
    const user = participation ? { id: participation.userId } : userId ? { id: userId } : getPeerUser(peerId);
    const normalizedUserId = (user?.id || '');
    if (!normalizedUserId) {
        return;
    }
    const call = callId ? callManager.getCall(callId) : callManager.getCallByUserId(normalizedUserId);
    if (!call) {
        return;
    }
    const currentParticipation = call.participantLifetimes.get(normalizedUserId);
    const capturedParticipation = participation === undefined
        ? currentParticipation?.peerId === peerId ? currentParticipation : null
        : participation;
    const ownsParticipation = capturedParticipation !== null && currentParticipation === capturedParticipation;
    if (participation === undefined && call.pendingMediaJoins.get(normalizedUserId)?.peerId === peerId) {
        call.pendingMediaJoins.delete(normalizedUserId);
    }
    if (!ownsParticipation) return;
    const preserveMediaJoin = participation !== undefined && call.pendingMediaJoins.get(normalizedUserId) === capturedParticipation;
    callManager.removeParticipant(call.callId, normalizedUserId, { preserveMediaJoin });
    const current = callManager.getCall(call.callId);
    if (!current) {
        return;
    }
    if (await endCallIfRoomEmpty(current, call.sfuRoomId)) {
        return;
    }
    await broadcastCallEvent(current, 'conversationCallLeft');
}

async function settleConversationCallEjection(record, peerIds, runtimeTargets) {
    const { call, userId, room } = record;
    let closedCallPeerCount = 0;
    let closedCallConsumerCount = 0;
    await settleCallRetirementStage(record, 'forwarding_cutoff', async () => {
        if (record.failures.some((failure) => failure.stage === 'media_capture')) return;
        if (!room || room._closed === true) return;
        const cutoff = await room.enforceRevocationMediaCutoffForUser(userId, peerIds, 'call-access-revoked', runtimeTargets);
        closedCallPeerCount = peerIds.length;
        closedCallConsumerCount = cutoff.closedConsumerCount;
    });
    const sent = record.ejected && await sendRetirementTerminal(record, record.peers, 'removed_user_terminal');
    const current = callManager.getCall(call.callId);
    if (record.ejected && current === call) {
        try {
            if (!(await endCallIfRoomEmpty(current, current.sfuRoomId))) {
                await settleCallRetirementStage(record, 'survivor_reconciliation', () => broadcastCallEvent(current, 'conversationCallLeft'));
            }
        } catch (error) {
            if (error.retirementFailures) {
                for (const failure of error.retirementFailures) {
                    if (!record.failures.some((retained) => retained.error === failure.error)) record.failures.push(failure);
                }
            }
            else record.failures.push({ stage: 'survivor_reconciliation', error });
        }
    }
    callManager.settleConversationCallRetirement(record);
    return {
        status: record.failures.length > 0 ? 'failed-retained' : sent ? 'applied' : 'target-gone',
        ejected: record.ejected,
        closedCallPeerCount,
        closedCallConsumerCount,
        failures: record.failures
    };
}

export async function ejectUserFromConversationCall({ conversationRoomId, userId, expectedCall = undefined, expectedPeers = null, runtimeTargets = undefined }) {
    const normalizedRoomId = normalizeId(conversationRoomId, 'conversationRoomId');
    const normalizedUserId = normalizeId(userId, 'userId');
    callManager.invalidateConversationCallAdmissions({ roomId: normalizedRoomId, userId: normalizedUserId });
    const call = expectedCall === undefined ? callManager.getCallByRoomId(normalizedRoomId) : expectedCall;
    const existing = call && !call.participantUserIds.has(normalizedUserId) && !call.ringingUserIds.has(normalizedUserId)
        ? callManager.getConversationCallRetirement(call, normalizedUserId)
        : null;
    if (existing) return existing.promise;
    if (!call || callManager.getCallByRoomId(normalizedRoomId) !== call) {
        return { status: 'target-gone', ejected: false, closedCallPeerCount: 0, closedCallConsumerCount: 0, failures: [] };
    }
    const room = allRooms.get(call.sfuRoomId);
    const peers = captureCallTerminalPeers(call).filter((peer) => peer.userId === normalizedUserId);
    const record = callManager.retainConversationCallRetirement({
        call, userId: normalizedUserId, room, peers, terminalCall: snapshotEndedCall(call)
    });
    record.ejected = call.participantUserIds.has(normalizedUserId) || call.ringingUserIds.has(normalizedUserId);
    callManager.removeParticipant(call.callId, normalizedUserId);
    record.terminalCall = snapshotEndedCall(call);
    captureRetirementTerminal(record, record.peers);
    record.promise = (async () => {
        let peerIds = [];
        let captured = runtimeTargets;
        await settleCallRetirementStage(record, 'media_capture', () => {
            if (!room || room._closed === true) return;
            const currentPeerEntries = getPeerEntriesByUserId(normalizedUserId);
            const currentConnections = new Map(currentPeerEntries.map(({ peerId, peer }) => [peerId, peer]));
            peerIds = expectedPeers === null
                ? currentPeerEntries.filter((entry) => room._peers.has(entry.peerId)).map((entry) => entry.peerId)
                : expectedPeers.filter(({ peerId, peer }) => currentConnections.get(peerId) === peer && room._peers.has(peerId)).map(({ peerId }) => peerId);
            captured = runtimeTargets ?? room.captureRevocationRuntimeTargets(normalizedUserId, peerIds);
            record.runtimeTargets = captured;
        });
        return settleConversationCallEjection(record, peerIds, captured);
    })();
    return record.promise;
}

    export async function sweepStaleConversationCalls() {
    const agedCalls = callManager.listCallsOlderThan(STALE_CONVERSATION_CALL_MAX_AGE_MS);
    let endedCount = 0;
    for (const call of agedCalls) {
        if (await endCallIfRoomEmpty(call, call.sfuRoomId)) {
            endedCount += 1;
        }
    }
    return { inspectedCount: agedCalls.length, endedCount };
}

function sendHandlerError(handler, socket, message, error) {
    return sendError(socket, {
        code: error.code || 'HANDLER_ERROR',
        message: error.message,
        id: message?.id
    });
}

export class StartConversationCallHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'StartConversationCallHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_CALL_CONTROL;
        this.requiredPermissions = [];
        this.auditLog = false;
    }

    getMetadata() {
        return {
            event: 'startConversationCall',
            category: 'call',
            description: 'Start a call bound to a private conversation',
            requiresAuth: true
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        normalizeId(message.data?.roomId, 'roomId');
    }

    async execute(socket, message, context) {
        const userId = context.user.id;
        const roomId = normalizeId(message.data.roomId, 'roomId');
        const admission = callManager.beginConversationCallAdmission(roomId);
        try {
            const { room, members, memberUserIds, authorizedUserIds } = await loadConversationContext(roomId, userId);
            if (admission.invalidatedUserIds.has(userId)) {
                return sendError(socket, { code: 'FORBIDDEN', message: 'Call access revoked', id: message.id });
            }
            const reservation = callManager.reserveConversationCall({ roomId, startedByUserId: userId });
            const outcome = await startReservedConversationCall({
                admission,
                reservation,
                room,
                members,
                memberUserIds,
                authorizedUserIds,
                startedByUserId: userId,
                startedByPeerId: socket.peerId
            });
            if (outcome.status === 'refused') {
                return sendError(socket, { code: outcome.code, message: outcome.message, id: message.id });
            }
            if (admission.invalidatedUserIds.has(userId)) {
                return sendError(socket, { code: 'FORBIDDEN', message: 'Call access revoked', id: message.id });
            }
            const { call } = outcome;
            if (callManager.getCall(call.callId) !== call) {
                return sendError(socket, { code: 'CALL_NOT_FOUND', message: 'Call not found or already ended', id: message.id });
            }
            callManager.recordConversationCallNotification(call, userId, socket);
            await this.sendSuccess(socket, {
                event: 'conversationCallStarted',
                data: callManager.toDTO(call, userId),
                id: message.id
            });
            await broadcastCallEvent(call, 'conversationCallIncoming', Array.from(call.ringingUserIds), { admission, userId });
            return { callId: call.callId, roomId: call.roomId, sfuRoomId: call.sfuRoomId };
        } finally {
            callManager.releaseConversationCallAdmission(admission);
        }
    }

    async handleError(socket, message, context, error) {
        logger.error('StartConversationCallHandler error:', {
            error: error.message,
            stack: error.stack,
            userId: context.user?.id
        });
        await sendHandlerError(this, socket, message, error);
    }
}

export class RespondConversationCallHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'RespondConversationCallHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_CALL_CONTROL;
        this.requiredPermissions = [];
        this.auditLog = false;
    }

    getMetadata() {
        return {
            event: 'respondConversationCall',
            category: 'call',
            description: 'Accept or decline an incoming conversation call',
            requiresAuth: true
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        normalizeId(message.data?.callId, 'callId');
        if (typeof message.data?.accept !== 'boolean') {
            throw new Error('accept is required');
        }
    }

    async execute(socket, message, context) {
        const userId = context.user.id;
        const callId = normalizeId(message.data.callId, 'callId');
        const call = callManager.getCall(callId);
        if (!call) {
            return sendError(socket, { code: 'CALL_NOT_FOUND', message: 'Call not found or already ended', id: message.id });
        }
        const admission = callManager.beginConversationCallAdmission(call.roomId);
        try {
            await requireCallAccess(call.roomId, userId);
            if (admission.invalidatedUserIds.has(userId)) {
                return sendError(socket, { code: 'FORBIDDEN', message: 'Call access revoked', id: message.id });
            }
            if (callManager.getCall(callId) !== call) {
                return sendError(socket, { code: 'CALL_NOT_FOUND', message: 'Call not found or already ended', id: message.id });
            }

            if (message.data.accept) {
                const participantPeerId = call.participantLifetimes.get(userId)?.peerId;
                if (participantPeerId && participantPeerId !== socket.peerId) {
                    return sendError(socket, { code: 'ALREADY_IN_CALL', message: 'Call already accepted on another device', id: message.id });
                }
                requireUserAvailableForCall(userId, callId);
                const joined = callManager.addParticipant(callId, userId, socket.peerId, true);
                callManager.recordConversationCallNotification(joined, userId, socket);
                await this.sendSuccess(socket, {
                    event: 'conversationCallJoined',
                    data: callManager.toDTO(joined, userId),
                    id: message.id
                });
                await broadcastCallEvent(joined, 'conversationCallJoined', null, { admission, userId });
                return { callId, accepted: true };
            }

            if (!call.ringingUserIds.has(userId)) {
                return sendError(socket, { code: 'CALL_NOT_PARTICIPANT', message: 'User is not ringing in this call', id: message.id });
            }
            const declined = callManager.decline(callId, userId);
            callManager.recordConversationCallNotification(declined, userId, socket);
            await this.sendSuccess(socket, {
                event: 'conversationCallDeclined',
                data: callManager.toDTO(declined, userId),
                id: message.id
            });
            await broadcastCallEvent(declined, 'conversationCallDeclined', null, { admission, userId });
            if (declined.roomType === 'direct') {
                await endConversationCall(declined);
            }
            return { callId, accepted: false };
        } finally {
            callManager.releaseConversationCallAdmission(admission);
        }
    }

    async handleError(socket, message, context, error) {
        logger.error('RespondConversationCallHandler error:', {
            error: error.message,
            userId: context.user?.id
        });
        await sendHandlerError(this, socket, message, error);
    }
}

export class JoinConversationCallHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'JoinConversationCallHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_CALL_CONTROL;
        this.requiredPermissions = [];
        this.auditLog = false;
    }

    getMetadata() {
        return {
            event: 'joinConversationCall',
            category: 'call',
            description: 'Late join an active conversation call',
            requiresAuth: true
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        normalizeId(message.data?.callId, 'callId');
    }

    async execute(socket, message, context) {
        const userId = context.user.id;
        const callId = normalizeId(message.data.callId, 'callId');
        const call = callManager.getCall(callId);
        if (!call) {
            return sendError(socket, { code: 'CALL_NOT_FOUND', message: 'Call not found or already ended', id: message.id });
        }
        const admission = callManager.beginConversationCallAdmission(call.roomId);
        try {
            await requireCallAccess(call.roomId, userId);
            if (admission.invalidatedUserIds.has(userId)) {
                return sendError(socket, { code: 'FORBIDDEN', message: 'Call access revoked', id: message.id });
            }
            if (callManager.getCall(callId) !== call) {
                return sendError(socket, { code: 'CALL_NOT_FOUND', message: 'Call not found or already ended', id: message.id });
            }
            const participantPeerId = call.participantLifetimes.get(userId)?.peerId;
            if (participantPeerId && participantPeerId !== socket.peerId) {
                return sendError(socket, { code: 'ALREADY_IN_CALL', message: 'Call already accepted on another device', id: message.id });
            }
            requireUserAvailableForCall(userId, callId);
            const joined = callManager.addParticipant(callId, userId, socket.peerId);
            callManager.recordConversationCallNotification(joined, userId, socket);
            await this.sendSuccess(socket, {
                event: 'conversationCallJoined',
                data: callManager.toDTO(joined, userId),
                id: message.id
            });
            await broadcastCallEvent(joined, 'conversationCallJoined', null, { admission, userId });
            return { callId };
        } finally {
            callManager.releaseConversationCallAdmission(admission);
        }
    }

    async handleError(socket, message, context, error) {
        logger.error('JoinConversationCallHandler error:', {
            error: error.message,
            userId: context.user?.id
        });
        await sendHandlerError(this, socket, message, error);
    }
}

export class LeaveConversationCallHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'LeaveConversationCallHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_CALL_CONTROL;
        this.requiredPermissions = [];
        this.auditLog = false;
    }

    getMetadata() {
        return {
            event: 'leaveConversationCall',
            category: 'call',
            description: 'Leave an active conversation call',
            requiresAuth: true
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        normalizeId(message.data?.callId, 'callId');
    }

    async execute(socket, message, context) {
        const userId = context.user.id;
        const callId = normalizeId(message.data.callId, 'callId');
        const call = callManager.getCall(callId);
        if (!call) {
            const error = new Error('Call not found or already ended');
            error.code = 'CALL_NOT_FOUND';
            throw error;
        }
        callManager.requireUserInCall(callId, userId);
        const participation = call.participantLifetimes.get(userId);
        callManager.removeParticipant(callId, userId);
        const room = allRooms.get(call.sfuRoomId);
        if (room && participation?.peerId && room._peers?.has(participation.peerId)) {
            await room.closePeer(participation.peerId);
        }

        if (call.roomType === 'direct') {
            const currentDirectConversationCall = callManager.getCall(callId);
            const ended = currentDirectConversationCall
                ? await endConversationCall(currentDirectConversationCall)
                : { ...call, status: 'ended' };
            await this.sendSuccess(socket, {
                event: 'conversationCallEnded',
                data: callManager.toDTO(ended, userId),
                id: message.id
            });
            return { callId };
        }

        const current = callManager.getCall(callId);
        const dtoCall = current || { ...call, status: 'ended' };
        await this.sendSuccess(socket, {
            event: current ? 'conversationCallLeft' : 'conversationCallEnded',
            data: callManager.toDTO(dtoCall, userId),
            id: message.id
        });
        if (current) {
            if (!(await endCallIfRoomEmpty(current, current.sfuRoomId))) {
                await broadcastCallEvent(current, 'conversationCallLeft');
            }
        }
        return { callId };
    }

    async handleError(socket, message, context, error) {
        logger.error('LeaveConversationCallHandler error:', {
            error: error.message,
            userId: context.user?.id
        });
        await sendHandlerError(this, socket, message, error);
    }
}

export class GetActiveConversationCallsHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'GetActiveConversationCallsHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_CALL_CONTROL;
        this.requiredPermissions = [];
        this.auditLog = false;
    }

    getMetadata() {
        return {
            event: 'getActiveConversationCalls',
            category: 'call',
            description: 'List active calls for current private conversations',
            requiresAuth: true
        };
    }

    async execute(socket, message, context) {
        const userId = context.user.id;
        const currentCalls = callManager.listActiveCalls();
        const eligibleCalls = [];
        for (const call of currentCalls) {
            // Live membership is the sole roster authority: a call whose conversation
            // membership was revoked mid-call (or that the user was never in) is
            // omitted from the resync list, not a request-level failure.
            if ((await evaluateRoomAccess({
                userId,
                roomId: call.roomId,
                action: 'call',
                surface: 'conversation_call_list'
            })).allowed) {
                eligibleCalls.push(callManager.toDTO(call, userId));
            }
        }
        await this.sendSuccess(socket, {
            event: 'activeConversationCalls',
            data: { calls: eligibleCalls },
            id: message.id
        });
        return { count: eligibleCalls.length };
    }

    async handleError(socket, message, context, error) {
        logger.error('GetActiveConversationCallsHandler error:', {
            error: error.message,
            userId: context.user?.id
        });
        await sendHandlerError(this, socket, message, error);
    }
}

export class SettleConversationCallJoinHandler extends LeaveConversationCallHandler {
    constructor() {
        super();
        this.handlerName = 'SettleConversationCallJoinHandler';
    }

    getMetadata() {
        return {
            event: 'settleConversationCallJoin',
            category: 'call',
            description: 'Settle the device call media admission',
            requiresAuth: true
        };
    }

    async execute(socket, message, context) {
        const userId = context.user.id;
        const callId = normalizeId(message.data.callId, 'callId');
        const call = callManager.getCall(callId);
        if (!Number.isSafeInteger(message.data.joinRevision) || message.data.joinRevision < 0) throw new TypeError('Call join revision is required');
        if (!['applied', 'refused'].includes(message.data.disposition)) throw new TypeError('Call join disposition must be applied or refused');
        if (!call) return sendError(socket, { code: 'CALL_NOT_FOUND', message: 'Call has ended', id: message.id });
        const admission = callManager.beginConversationCallAdmission(call.roomId);
        try {
            await requireCallAccess(call.roomId, userId);
            const participation = call.pendingMediaJoins.get(userId);
            const current = call.participantLifetimes.get(userId);
            if (callManager.getCall(callId) !== call || admission.invalidatedUserIds.has(userId)
                || !participation || participation.peerId !== socket.peerId || participation.joinRevision !== message.data.joinRevision
                || (current && current !== participation) || !isSocketOpen(socket)) {
                return sendError(socket, { code: 'CALL_NOT_PARTICIPANT', message: 'This device is no longer joining this call', id: message.id });
            }
            if (message.data.disposition === 'applied') {
                if (current !== participation) return sendError(socket, { code: 'CALL_NOT_PARTICIPANT', message: 'Call media has retired', id: message.id });
                call.pendingMediaJoins.delete(userId);
                await this.sendSuccess(socket, { event: 'conversationCallJoined', data: callManager.toDTO(call, userId), id: message.id });
                return { callId };
            }
            if (userId === call.startedByUserId || (call.roomType !== 'direct' && !participation.answeredFromRing)) {
                return super.execute(socket, message, context);
            }
            requireUserAvailableForCall(userId, callId);
            const ringing = callManager.returnToRinging(callId, userId);
            armRingDeadline(ringing, userId);
            const room = allRooms.get(call.sfuRoomId);
            if (room?._peers?.has(participation.peerId)) await room.closePeer(participation.peerId);
            await this.sendSuccess(socket, {
                event: 'conversationCallLeft',
                data: callManager.toDTO(ringing, userId),
                id: message.id
            });
            await broadcastCallEvent(ringing, 'conversationCallLeft');
            return { callId };
        } finally {
            callManager.releaseConversationCallAdmission(admission);
        }
    }
}

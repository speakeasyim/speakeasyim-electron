import { createChatSocketContractRegistry, WIRE_CONVERSATION_EVENTS, WIRE_FORUM_EVENTS, WIRE_INGRESS_SOURCE, listWireForumEventRoomIds } from '../socket/createChatSocketContractRegistry.js';
import { getCurrentUserId, isEncryptedConversationRoom, roomRefusesWireForumContent } from '../core/appStore/conversationsReducer.js';

import { CONVERSATION_REPLY_REFUSED_CODE, ROOM_CLASSIFICATION_REFUSED_CODE } from '../shared/preconditionErrorCodes.js';
import { describeConversationReplyRefusal } from '../shared/commandResultCopy.js';
import { ROOM_CLASSIFICATION_UNAVAILABLE_CODE, forumResponseAuthority } from '../shared/plaintextForumWriteAdmission.js';

const WIRE_CONVERSATION_EVENT_NAMES = new Set(WIRE_CONVERSATION_EVENTS);
const WIRE_FORUM_EVENT_NAMES = new Set(WIRE_FORUM_EVENTS);

export async function publishForumConversationEvent({ dto, getState, getRoomClassificationPins, publish, refuse, authority }) {
    const pinOf = await getRoomClassificationPins(authority);
    const roomIds = listWireForumEventRoomIds(dto);
    for (const roomId of roomIds) {
        const decision = pinOf(roomId);
        if (decision?.outcome === 'refused' && decision.code !== ROOM_CLASSIFICATION_UNAVAILABLE_CODE) return decision;
    }
    const encrypted = roomIds.filter(roomId => roomRefusesWireForumContent(getState(), roomId, id => {
        const decision = pinOf(id);
        return decision?.code === ROOM_CLASSIFICATION_UNAVAILABLE_CODE ? null : decision;
    }));
    if (encrypted.length > 0) return refuse(encrypted);
    return publish();
}

function findWireProvenanceRefusal(validation) {
    const refusal = (reason, errors) => ({
        accepted: false, eventName: validation.eventName, canonicalName: validation.canonicalName,
        direction: validation.direction, reason, errors
    });
    if (!WIRE_CONVERSATION_EVENT_NAMES.has(validation.eventName)) {
        return refusal('local-only-conversation-event-on-wire', [`${validation.eventName} is produced only by local decryption`]);
    }
    if (!WIRE_FORUM_EVENT_NAMES.has(validation.eventName)) return null;
    const roomIds = listWireForumEventRoomIds(validation.dto);
    if (roomIds.length === 0) return refusal('wire-forum-event-without-room', [`${validation.eventName} names no room`]);
    return null;
}

function findForumRoomForBoard(state, boardId) {
    return Object.entries(state.forums.byRoomId).find(([, room]) => room.boardsById?.[boardId])?.[0] ?? null;
}

function findForumRoomForThread(state, threadId) {
    return Object.entries(state.forums.byRoomId).find(([, room]) => Object.values(room.threadsByBoardId ?? {}).some((threads) => threads[threadId]))?.[0] ?? null;
}

const replyRefusal = (reason) => ({ reason, errors: [reason] });
const targetMismatch = () => replyRefusal('reply-target-mismatch');
const changeMismatch = () => replyRefusal('reply-change-mismatch');
const matchesRoom = (knownRoom, roomId) => knownRoom === null || knownRoom === roomId;
const bindRoom = (request, dto) => dto.roomId === request.roomId ? null : targetMismatch();
const bindMessage = (request, dto) => bindRoom(request, dto) ?? (dto.messageId === request.messageId ? null : targetMismatch());
const bindBoard = (request, dto, state) => dto.boardId === request.boardId && matchesRoom(findForumRoomForBoard(state, request.boardId), dto.roomId) ? null : targetMismatch();
const bindThread = (request, dto, state) => dto.threadId === request.threadId && matchesRoom(findForumRoomForThread(state, request.threadId), dto.roomId) ? null : targetMismatch();
const bindReply = (request, dto, state) => bindThread(request, dto.thread, state)
    ?? (dto.message.threadId === request.threadId && dto.message.roomId === dto.thread.roomId ? null : targetMismatch())
    ?? (dto.message.authorId === getCurrentUserId(state) ? null : changeMismatch());
const bindReaction = (request, dto, state) => bindMessage(request, dto)
    ?? (dto.reaction === request.reaction && dto.userId === getCurrentUserId(state) ? null : changeMismatch());
const replyBinding = (replyEvent, canonicalName, bind, action = 'chat/inboundEventAccepted') => Object.freeze({
    replyEvent, canonicalName, forumFamily: WIRE_FORUM_EVENT_NAMES.has(replyEvent), bind, action
});
const REPLY_BINDINGS = Object.freeze({
    getForumSnapshot: replyBinding('getForumSnapshot', 'ForumSnapshotDTO', (request, dto) => bindRoom(request, dto)
        ?? ([...dto.boards, ...Object.values(dto.threadsByBoardId).flat()].every((item) => item.roomId === request.roomId) ? null : targetMismatch())),
    createForumBoard: replyBinding('forumBoardCreated', 'ForumBoardDTO', (request, dto, state) => bindRoom(request, dto)
        ?? (matchesRoom(findForumRoomForBoard(state, dto.boardId), dto.roomId) ? null : targetMismatch())),
    updateForumBoard: replyBinding('forumBoardUpdated', 'ForumBoardDTO', bindBoard),
    deleteForumBoard: replyBinding('forumBoardDeleted', 'ForumBoardDeletedDTO', (request, dto, state) => bindBoard(request, dto, state) ?? (dto.deleted === true ? null : changeMismatch())),
    createForumThread: replyBinding('forumThreadCreated', 'ForumThreadCreatedDTO', (request, dto, state) => bindBoard(request, dto.thread, state)
        ?? (dto.rootMessage.roomId === dto.thread.roomId && dto.rootMessage.threadId === dto.thread.threadId ? null : targetMismatch())),
    updateForumThread: replyBinding('forumThreadUpdated', 'ForumThreadDTO', bindThread),
    deleteForumThread: replyBinding('forumThreadDeleted', 'ForumThreadDeletedDTO', (request, dto, state) => bindThread(request, dto, state) ?? (dto.deleted === true ? null : changeMismatch())),
    deleteForumReply: replyBinding('chatMessageDeleted', 'ChatMessageDeletedDTO', (request, dto, state) => bindMessage(request, dto) ?? (dto.deletedBy === getCurrentUserId(state) ? null : changeMismatch())),
    getForumThreadSnapshot: replyBinding('getForumThreadSnapshot', 'ForumThreadSnapshotDTO', (request, dto, state) => bindThread(request, dto.thread, state)
        ?? (dto.messages.every((message) => message.roomId === dto.thread.roomId && message.threadId === request.threadId) ? null : targetMismatch())),
    getForumThreadHistoryPage: replyBinding('getForumThreadHistoryPage', 'ForumThreadHistoryPageDTO', (request, dto, state) => bindThread(request, dto, state)
        ?? (dto.messages.every((message) => message.roomId === dto.roomId && message.threadId === request.threadId) ? null : targetMismatch())),
    createForumReply: replyBinding('forumReplyCreated', 'ForumReplyCreatedDTO', bindReply),
    createForumPollReply: replyBinding('forumReplyCreated', 'ForumReplyCreatedDTO', (request, dto, state) => bindReply(request, dto, state) ?? (dto.message.type === 'poll' ? null : changeMismatch())),
    markForumThreadRead: replyBinding('forumThreadRead', 'ForumThreadReadDTO', (request, dto, state) => bindThread(request, dto, state) ?? (dto.lastReadMessageId === request.lastReadMessageId ? null : changeMismatch())),
    getForumUnreadCounts: replyBinding('getForumUnreadCounts', 'ForumUnreadDTO', bindRoom),
    addForumReaction: replyBinding('reactionAdded', 'ChatReactionAddedDTO', bindReaction),
    removeForumReaction: replyBinding('reactionRemoved', 'ChatReactionRemovedDTO', bindReaction),
    votePoll: replyBinding('pollVoteResult', 'PollEventDTO', (request, dto, state) => bindMessage(request, dto)
        ?? (dto.voterId === getCurrentUserId(state) && dto.optionIndex === request.optionIndex ? null : changeMismatch())),
    getPollResults: replyBinding('pollResults', 'PollEventDTO', (request, dto) => bindMessage(request, dto)
        ?? (dto.action === 'results' && dto.optionIndex === null ? null : changeMismatch())),
    deleteMessageForMe: replyBinding('chatMessageDeletedForMe', 'ChatMessageDeletedForMeDTO', bindMessage),
    adminCreateRoom: replyBinding('adminRoomCreated', 'ForumRoomDTO', (request, dto, state) => {
        if (state.conversations.byId[dto.roomId] || state.forums.byRoomId[dto.roomId] || isEncryptedConversationRoom(state, dto.roomId)) return replyRefusal('reply-names-known-room');
        return dto.roomType === 'forum' && dto.name === request.nameValue ? null : changeMismatch();
    }),
    getChatPermissions: replyBinding('chatPermissionsResolved', 'ChatPermissionsResolvedDTO', bindRoom, 'conversations/chatPermissionsResolved'),
    e2eeGetEncryptedRoomUnreadCounts: replyBinding('e2eeEncryptedRoomUnreadCounts', 'EncryptedRoomUnreadCountsDTO', (request, dto) => Object.keys(dto).every((roomId) => request.roomIds.includes(roomId)) ? null : targetMismatch(), 'conversations/unreadCountsRefreshed'),
    uploadForumFileAttachment: replyBinding('fileUploaded', 'FileUploadCompletedDTO', (request, dto) => {
        const fields = ['uploadId', 'messageId', 'roomId', 'success', 'file'];
        if (!dto || typeof dto !== 'object' || Array.isArray(dto) || Object.keys(dto).length !== fields.length || fields.some((field) => !Object.hasOwn(dto, field))) return changeMismatch();
        return bindMessage(request, dto) ?? (dto.success === true && typeof dto.uploadId === 'string' && dto.uploadId.trim() && dto.file?.id ? null : changeMismatch());
    })
});

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function resolveRejectedEventName(validation, envelope) {
    if (validation.eventName) {
        return validation.eventName;
    }
    if (envelope.event) {
        return envelope.event;
    }
    return null;
}

function resolveRejectedDirection(validation, envelope) {
    if (validation.direction) {
        return validation.direction;
    }
    if (envelope.direction) {
        return envelope.direction;
    }
    return null;
}

function normalizeError(error) {
    if (!error) {
        return null;
    }
    return {
        name: error.name || 'Error',
        message: error.message || String(error)
    };
}

export function createConversationEventOwner(options = {}) {
    if (!options.store) {
        throw new Error('[ClientV2] createConversationEventOwner requires store');
    }
    if (!options.socketGateway) {
        throw new Error('[ClientV2] createConversationEventOwner requires socketGateway');
    }

    if (typeof options.getRoomClassificationPins !== 'function') {
        throw new Error('[ClientV2] createConversationEventOwner requires getRoomClassificationPins');
    }
    const store = options.store;
    const socketGateway = options.socketGateway;
    const registry = options.registry || createChatSocketContractRegistry();
    const diagnostics = {
        source: 'client-v2-conversation-event-owner',
        ready: false,
        acceptedCount: 0,
        rejectedCount: 0,
        ignoredCount: 0,
        lastAccepted: null,
        lastRejected: null,
        lastError: null
    };
    let unsubscribe = null;

    function markAccepted(validation, envelope) {
        if (validation.droppedFields?.length) socketGateway.recordInboundTolerance({ kind: 'unknown-fields', eventName: validation.eventName, fields: validation.droppedFields, connectionGeneration: envelope.connectionGeneration });
        const accepted = admitAccepted(validation, envelope);
        socketGateway.recordInboundEventAccepted?.(accepted);
    }

    function admitAccepted(validation, envelope, lease = {}) {
        const accepted = {
            source: 'client-v2-conversation-event-owner',
            eventName: validation.eventName,
            canonicalName: validation.canonicalName,
            direction: validation.direction,
            receivedAt: envelope.receivedAt || new Date().toISOString(),
            connectionGeneration: envelope.connectionGeneration,
            remoteGeneration: lease.remoteGeneration ?? Number(store.getState()?.bootstrap?.remoteResetCount || 0),
            ...(lease.baseForumsRevision === undefined ? {} : { baseForumsRevision: lease.baseForumsRevision }),
            dto: validation.dto
        };

        diagnostics.acceptedCount += 1;
        diagnostics.lastAccepted = {
            eventName: accepted.eventName,
            canonicalName: accepted.canonicalName,
            direction: accepted.direction,
            receivedAt: accepted.receivedAt
        };
        diagnostics.lastError = null;

        store.dispatch({
            type: 'chat/inboundEventAccepted',
            payload: accepted
        });
        return accepted;
    }

    function markRejected(validation, envelope) {
        const rejected = {
            source: 'client-v2-conversation-event-owner',
            eventName: resolveRejectedEventName(validation, envelope),
            canonicalName: validation.canonicalName || null,
            direction: resolveRejectedDirection(validation, envelope),
            receivedAt: envelope.receivedAt || new Date().toISOString(),
            connectionGeneration: envelope.connectionGeneration,
            reason: validation.reason || 'unknown',
            errors: Array.isArray(validation.errors) ? [...validation.errors] : []
        };

        recordRejection(rejected, envelope);
        const error = new Error(`[ClientV2] Conversation event rejected: ${rejected.errors.join('; ') || rejected.reason}`);
        error.code = 'CLIENT_V2_CONVERSATION_EVENT_REJECTED';
        error.context = rejected;
        throw error;
    }

    function recordRejection(rejected, envelope) {
        const error = Object.assign(new Error(`[ClientV2] Conversation event rejected: ${rejected.errors.join('; ') || rejected.reason}`), { code: rejected.operation === 'admit-conversation-reply' ? CONVERSATION_REPLY_REFUSED_CODE : 'CLIENT_V2_CONVERSATION_EVENT_REJECTED', context: rejected });
        markConversationIngressFatal(error, envelope, rejected.reason);
        recordRejectedEvent(rejected, envelope);
    }

    function recordRejectedEvent(rejected, envelope) {
        diagnostics.rejectedCount += 1;
        diagnostics.lastRejected = clone(rejected);
        store.dispatch({ type: 'chat/inboundEventRejected', payload: rejected });
        if (socketGateway.isConnectionGenerationCurrent?.(envelope.connectionGeneration) !== false) socketGateway.recordInboundEventRejected?.(rejected);
    }

    function markConversationIngressFatal(error, envelope, reason) {
        if (socketGateway.isConnectionGenerationCurrent?.(envelope?.connectionGeneration) === false) return;
        socketGateway.markIngressFatal(error, {
            source: 'client-v2-conversation-event-owner',
            operation: envelope?.operation ?? 'validate-conversation-envelope',
            eventName: envelope?.event || null,
            direction: envelope?.direction || null,
            id: envelope?.id ?? null,
            connectionGeneration: envelope?.connectionGeneration,
            reason
        });
    }

    function captureReplyLease(fields = {}) {
        return Object.freeze({ connectionGeneration: socketGateway.getState().connectionGeneration, ...fields });
    }

    function publishAdmittedReply(binding, validation, request, reply, lease) {
        if (binding.action === 'chat/inboundEventAccepted') {
            if (binding.canonicalName === 'ForumRoomDTO') validation.eventName = 'forumRoomCreated';
            admitAccepted(validation, { connectionGeneration: lease.connectionGeneration }, lease);
        } else if (binding.action === 'conversations/chatPermissionsResolved') {
            store.dispatch({ type: binding.action, payload: { roomId: request.roomId, permissions: reply.dto } });
        } else {
            store.dispatch({ type: binding.action, payload: { counts: reply.dto, source: 'client-v2-conversation-event-owner', owner: 'client-v2-conversation-event-owner' } });
        }
        return reply.dto;
    }

    function admitReply(request, reply, lease) {
        const binding = REPLY_BINDINGS[request.name];
        if (!binding) throw new Error(`[ClientV2] Missing conversation reply binding: ${request.name}`);
        const validation = { eventName: binding.replyEvent, canonicalName: binding.canonicalName, direction: 'response', dto: reply?.dto };
        let refusal = reply?.event === binding.replyEvent ? null : replyRefusal('reply-event-mismatch');
        if (!refusal && binding.forumFamily) {
            const provenance = findWireProvenanceRefusal(validation);
            if (provenance) refusal = { reason: provenance.reason, errors: provenance.errors };
        }
        if (!refusal) refusal = binding.bind(request, reply.dto, store.getState());
        if (refusal) {
            const rejected = {
                source: 'client-v2-conversation-event-owner', operation: 'admit-conversation-reply',
                eventName: reply?.event ?? null, canonicalName: binding.canonicalName, direction: 'response',
                receivedAt: new Date().toISOString(), connectionGeneration: lease.connectionGeneration, ...refusal
            };
            recordRejection(rejected, { event: reply?.event ?? null, direction: 'response', connectionGeneration: lease.connectionGeneration, operation: rejected.operation });
            throw Object.assign(new Error(describeConversationReplyRefusal().text), { code: CONVERSATION_REPLY_REFUSED_CODE, reason: refusal.reason, context: rejected });
        }
        if (!binding.forumFamily && request.forumPublication !== true) return publishAdmittedReply(binding, validation, request, reply, lease);
        const authority = forumResponseAuthority(reply);
        const admissionLease = lease.remoteGeneration === undefined && authority?.remoteGeneration !== undefined
            ? Object.freeze({ ...lease, remoteGeneration: authority.remoteGeneration })
            : lease;
        return publishForumConversationEvent({ dto: reply.dto, getState: () => store.getState(), getRoomClassificationPins: options.getRoomClassificationPins, authority,
            publish: () => publishAdmittedReply(binding, validation, request, reply, admissionLease),
            refuse: roomIds => Object.freeze({ outcome: 'refused', code: ROOM_CLASSIFICATION_REFUSED_CODE, roomId: roomIds[0] })
        });
    }

    function handleInboundEvent(envelope) {
        const subscription = unsubscribe;
        const sourceDomain = String(envelope?.sourceDomain || 'conversation');
        if (sourceDomain !== 'conversation') {
            diagnostics.ignoredCount += 1;
            return;
        }

        let validation;
        try {
            validation = registry.validateEnvelope(envelope);
            if (envelope.source === WIRE_INGRESS_SOURCE
                && validation.eventName === 'chatMessageDeletedForMe'
                && validation.direction === 'push'
                && validation.reason === 'invalid-direction'
                && isEncryptedConversationRoom(store.getState(), envelope.data.roomId)
                && registry.validateEnvelope({ ...envelope, direction: 'response' }).accepted) {
                const refusal = {
                    source: 'client-v2-conversation-event-owner',
                    outcome: 'refused',
                    eventName: validation.eventName,
                    canonicalName: validation.canonicalName,
                    direction: validation.direction,
                    receivedAt: envelope.receivedAt || new Date().toISOString(),
                    connectionGeneration: envelope.connectionGeneration,
                    reason: 'unsolicited-delete-for-me',
                    errors: []
                };
                recordRejectedEvent(refusal, envelope);
                return refusal;
            }
        } catch (error) {
            markConversationIngressFatal(error, envelope, 'conversation-event-validation-exception');
            diagnostics.lastError = normalizeError(error);
            socketGateway.recordInboundEventRejected?.({
                source: 'client-v2-conversation-event-owner',
                eventName: envelope?.event || null,
                canonicalName: null,
                direction: envelope?.direction || null,
                receivedAt: envelope?.receivedAt || new Date().toISOString(),
                connectionGeneration: envelope?.connectionGeneration,
                reason: 'conversation-event-validation-exception',
                errors: [error?.message || String(error)]
            });
            throw error;
        }

        if (!validation.accepted) markRejected(validation, envelope);
        const wireForum = envelope.source === WIRE_INGRESS_SOURCE && WIRE_FORUM_EVENT_NAMES.has(validation.eventName);
        const publish = () => {
            if (unsubscribe !== subscription) return Object.freeze({ outcome: 'refused', code: 'CLIENT_V2_SOCKET_CONNECTION_STALE' });
            if (wireForum) socketGateway.assertConnectionGeneration(envelope.connectionGeneration, 'forum classification publication');
            const refusal = envelope.source === WIRE_INGRESS_SOURCE
                ? findWireProvenanceRefusal(validation)
                : null;
            if (refusal) markRejected(refusal, envelope);
            markAccepted(validation, envelope);
        };
        if (wireForum) return publishForumConversationEvent({
            dto: validation.dto, getState: () => store.getState(), getRoomClassificationPins: options.getRoomClassificationPins,
            publish,
            refuse: encrypted => {
                if (unsubscribe !== subscription) return Object.freeze({ outcome: 'refused', code: 'CLIENT_V2_SOCKET_CONNECTION_STALE' });
                socketGateway.assertConnectionGeneration(envelope.connectionGeneration, 'forum classification refusal');
                markRejected({ ...validation, accepted: false, reason: 'wire-forum-event-targets-encrypted-conversation',
                    errors: encrypted.map(roomId => `${validation.eventName} targets encrypted conversation ${roomId}`) }, envelope);
            }
        });
        publish();
    }

    function start() {
        if (unsubscribe) {
            return;
        }
        if (typeof socketGateway.subscribeInboundEvents !== 'function') {
            throw new Error('[ClientV2] SocketGateway does not expose subscribeInboundEvents');
        }
        if (typeof socketGateway.markIngressFatal !== 'function') {
            throw new Error('[ClientV2] SocketGateway does not expose markIngressFatal');
        }
        unsubscribe = socketGateway.subscribeInboundEvents(handleInboundEvent, {
            owner: 'client-v2-conversation-event-owner'
        });
        diagnostics.ready = true;
    }

    function stop() {
        if (!unsubscribe) {
            return;
        }
        unsubscribe();
        unsubscribe = null;
        diagnostics.ready = false;
    }

    start();

    return Object.freeze({
        stop,
        admitReply,
        captureReplyLease,
        validateEnvelope(envelope = {}) {
            return clone(registry.validateEnvelope(envelope));
        },
        getDiagnostics() {
            return clone({
                ...diagnostics,
                registry: registry.getDiagnostics(),
                socketGateway: typeof socketGateway.getInboundDiagnostics === 'function'
                    ? socketGateway.getInboundDiagnostics()
                    : null
            });
        }
    });
}

import { EMPTY_MESSAGE_LIST, findMessage, findMessageReference, messageListLength } from '../core/appStore/messagesReducer.js';
import { publishForumConversationEvent } from './createConversationEventOwner.js';
import { WIRE_FORUM_EVENTS } from '../socket/createChatSocketContractRegistry.js';
import { runPlaintextForumOperation, forumResponseAuthority } from '../shared/plaintextForumWriteAdmission.js';
import { assertEndPendingPrivateRoomInviteRequest, assertPrivateRoomPendingInvitePageRequest } from '../../../shared/chatDtoContract.mjs';
import { conversationRemoteRefusal } from '../core/appStore/conversationsReducer.js';
import {
    assertCanonicalClientSideMediaLinkPreviews,
    createClientSideMediaLinkPreviews
} from '../../shared/chat/ClientSideMediaPreview.js';
import { createForbiddenRoomDTOFieldSet } from '../../../shared/roomDtoForbiddenFields.mjs';
import { assertPendingPrivateRoomInvitePageRequest, CHAT_MESSAGE_MAX_LENGTH, ROOM_CHAT_REFUSAL_CODES } from '../../../shared/chatDtoContract.mjs';
import { FORUM_TARGET_UNAVAILABLE_CODE, ROOM_CLASSIFICATION_REFUSED_CODE, isExpectedPreconditionError, workerLossLogLevel } from '../shared/preconditionErrorCodes.js';
import { resolveForumWriteRoomId } from '../core/appStore/forumReducer.js';
import { normalizeId } from '../core/appStore/internal.js';

const FORUM_PUBLICATION_EVENTS = new Set([...WIRE_FORUM_EVENTS, 'forumRoomCreated']);

const SENDER_COMMAND_TRACE_KEY = '__speakeasyDeliverySenderCommandTrace';

function requireDependency(value, dependencyName) {
    if (!value) {
        throw new Error(`[ClientV2] createConversationService requires ${dependencyName}`);
    }
}

function normalizeConversationId(value) {
    const normalized = (value || '');
    return normalized || null;
}

const FORBIDDEN_ROOM_COMMAND_FIELDS = createForbiddenRoomDTOFieldSet();

function assertNoRoomCommandAliases(options, operationName) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
        throw new Error(`[ClientV2] ${operationName} requires one object payload`);
    }

    const forbidden = Object.keys(options).filter((key) => FORBIDDEN_ROOM_COMMAND_FIELDS.has(key));
    if (forbidden.length > 0) {
        throw new Error(`[ClientV2] ${operationName} rejects room command alias fields: ${forbidden.join(', ')}`);
    }
}

function normalizeText(value) {
    const normalized = String(value || '').trim();
    return normalized || null;
}

function normalizeKind(value) {
    const normalized = String(value || '').trim().toLowerCase();
    return normalized || null;
}

function normalizeReaction(value) {
    const normalized = String(value || '').trim();
    return normalized || null;
}

function deliveryTraceFromOptions(options) {
    const trace = options && typeof options === 'object' && !Array.isArray(options)
        ? options[SENDER_COMMAND_TRACE_KEY]
        : null;
    return trace && typeof trace === 'object' && !Array.isArray(trace) ? trace : null;
}

function markDeliveryTrace(trace, fieldName) {
    if (!trace || typeof trace !== 'object') {
        return;
    }
    trace[fieldName] = Date.now();
}

function resolveReactionEntryToken(entry) {
    const emoji = normalizeReaction(entry?.emoji);
    if (emoji) {
        return emoji;
    }

    const reaction = normalizeReaction(entry?.reaction);
    if (reaction) {
        return reaction;
    }

    return normalizeReaction(entry?.token);
}

function resolveConversationRoomName(roomName, resolvedConversationRecord) {
    const normalizedRoomName = normalizeText(roomName);
    if (normalizedRoomName) {
        return normalizedRoomName;
    }

    const recordTitle = normalizeText(resolvedConversationRecord?.title);
    if (recordTitle) {
        return recordTitle;
    }

    return 'Conversation';
}

function resolveSentMessageId(sendResult) {
    const id = normalizeConversationId(sendResult?.id);
    if (id) {
        return id;
    }

    const messageObjectId = normalizeConversationId(sendResult?.message?.id);
    if (messageObjectId) {
        return messageObjectId;
    }

    return normalizeConversationId(sendResult?.messageId);
}

function normalizeUserSearchResult(user) {
    if (!user || typeof user !== 'object') {
        return null;
    }

    const id = (user.id || '');
    if (!id) {
        return null;
    }

    const name = typeof user.name === 'string'
        ? user.name.trim()
        : null;
    if (!name) {
        throw new Error(`[ClientV2] User search result ${id} is missing required name`);
    }

    const displayName = typeof user.displayName === 'string'
        ? user.displayName.trim() || null
        : null;

    return {
        id,
        name,
        displayName,
        status: typeof user.status === 'string' ? user.status : null,
        avatarUrl: typeof user.avatarUrl === 'string' ? user.avatarUrl : null,
        avatarVersion: user.avatarVersion ?? null,
        avatarHash: user.avatarHash ?? null,
        avatarMimeType: user.avatarMimeType ?? null,
        avatarFileSize: user.avatarFileSize ?? null,
        avatarUpdatedAt: user.avatarUpdatedAt ?? null,
        online: user.online === true
    };
}

function getMessageText(message) {
    if (!message || typeof message !== 'object') {
        return null;
    }

    return typeof message.message === 'string' ? message.message : null;
}

function getMessageEditMarker(message) {
    const rawMarker = message?.editedAt || null;
    return rawMarker == null ? null : String(rawMarker);
}

export function createConversationService(options = {}) {
    requireDependency(options.syncRuntimeState, 'syncRuntimeState');
    requireDependency(options.conversationAdapters, 'conversationAdapters');
    requireDependency(options.conversationTransport, 'conversationTransport');
    requireDependency(options.conversationEventOwner, 'conversationEventOwner');
    const conversationEventOwner = options.conversationEventOwner;
    for (const method of ['admitReply', 'captureReplyLease']) {
        if (typeof conversationEventOwner[method] !== 'function') throw new Error(`[ClientV2] createConversationService requires conversationEventOwner.${method}`);
    }
    requireDependency(options.getState, 'getState');
    requireDependency(options.waitForState, 'waitForState');
    requireDependency(options.dispatch, 'dispatch');

    const syncRuntimeState = options.syncRuntimeState;
    const conversationAdapters = options.conversationAdapters;
    if (typeof syncRuntimeState !== 'function') {
        throw new Error('[ClientV2] createConversationService requires syncRuntimeState');
    }
    if (typeof conversationAdapters.applyListedRoomsSnapshot !== 'function') {
        throw new Error('[ClientV2] createConversationService requires conversationAdapters.applyListedRoomsSnapshot');
    }
    if (typeof conversationAdapters.getRoomClassificationPins !== 'function') {
        throw new Error('[ClientV2] createConversationService requires conversationAdapters.getRoomClassificationPins');
    }
    const conversationTransport = options.conversationTransport;
    const getState = options.getState;
    const waitForState = options.waitForState;
    const dispatch = options.dispatch;
    const logger = options.logger || null;

    function logClientDebug(message, detail = {}) {
        if (logger?.client?.debug) {
            logger.client.debug(message, detail);
            return;
        }
        console.debug?.(message, detail);
    }

    async function runForumOperation(operation, target, emit, authority = {}) {
        const state = getState();
        authority.remoteGeneration = Number(state?.bootstrap?.remoteResetCount || 0);
        const result = await runPlaintextForumOperation({ authority, state, target, operation,
            getRoomClassificationPins: conversationAdapters.getRoomClassificationPins,
            emit: owner => {
                if (target !== null && resolveForumWriteRoomId(getState().forums, target) !== owner.roomId) {
                    return Object.freeze({ outcome: 'refused', code: FORUM_TARGET_UNAVAILABLE_CODE, roomId: owner.roomId });
                }
                return emit(owner);
            },
            posting: !['getForumSnapshot', 'getForumThreadSnapshot', 'loadForumThreadHistory', 'getForumUnreadCounts', 'getPollResults'].includes(operation) });
        if (result?.outcome === 'refused') logClientDebug('[ClientV2] Refused a plaintext forum operation', { operation, roomId: result.roomId });
        return result;
    }

    function logClientError(message, detail = {}) {
        if (logger?.client?.error) {
            logger.client.error(message, detail);
            return;
        }
        console.error?.(message, detail);
    }

    function getConversationRows(state, roomId) {
        return state?.messages?.byRoomId?.[String(roomId)] ?? EMPTY_MESSAGE_LIST;
    }

    function getChatMessageRecord(state, messageId, roomId) {
        const normalizedMessageId = normalizeConversationId(messageId);
        const normalizedRoomId = normalizeConversationId(roomId);
        if (!normalizedMessageId || !normalizedRoomId) {
            return null;
        }

        const rows = getConversationRows(state, normalizedRoomId);
        const message = findMessage(rows, normalizedMessageId);
        return message
            ? {
                roomId: normalizedRoomId,
                message
            }
            : null;
    }

    function getForumMessageRecord(state, messageId, roomId) {
        const normalizedMessageId = normalizeConversationId(messageId);
        const normalizedRoomId = normalizeConversationId(roomId);
        if (!normalizedMessageId || !normalizedRoomId) {
            return null;
        }

        const messagesByThreadId = state?.forums?.byRoomId?.[normalizedRoomId]?.messagesByThreadId || {};
        for (const [threadId, rows] of Object.entries(messagesByThreadId)) {
            if (!Array.isArray(rows)) {
                continue;
            }
            const message = rows.find((row) => normalizeConversationId(row?.messageId) === normalizedMessageId) || null;
            if (message) {
                return {
                    roomId: normalizedRoomId,
                    threadId: normalizeConversationId(threadId),
                    message
                };
            }
        }
        return null;
    }

    function getMessageRecord(state, messageId, roomId) {
        return getChatMessageRecord(state, messageId, roomId);
    }

    function getMessagesRevision(state) {
        const revision = Number(state?.messages?.revision || 0);
        return Number.isFinite(revision) ? revision : 0;
    }

    function getForumsRevision(state) {
        const revision = Number(state?.forums?.revision || 0);
        return Number.isFinite(revision) ? revision : 0;
    }

    function dispatchCanonicalConversationResponse(eventName, canonicalName, dto, lease = {}) {
        const forumPublication = FORUM_PUBLICATION_EVENTS.has(eventName) && lease.forumPublication !== false;
        const authority = forumResponseAuthority(dto);
        let remoteGeneration = lease.remoteGeneration;
        if (remoteGeneration === undefined) {
            remoteGeneration = forumPublication ? authority.remoteGeneration : Number(getState()?.bootstrap?.remoteResetCount || 0);
        }
        const publish = () => dispatch({
            type: 'chat/inboundEventAccepted',
            payload: {
                source: 'client-v2-conversation-transport',
                eventName,
                canonicalName,
                direction: 'response',
                receivedAt: new Date().toISOString(),
                remoteGeneration,
                ...(lease.baseForumsRevision === undefined
                    ? {}
                    : { baseForumsRevision: lease.baseForumsRevision }),
                dto
            }
        });
        if (!forumPublication) return publish();
        return publishForumConversationEvent({ dto, getState, authority,
            getRoomClassificationPins: conversationAdapters.getRoomClassificationPins,
            publish,
            refuse: roomIds => Object.freeze({ outcome: 'refused', code: ROOM_CLASSIFICATION_REFUSED_CODE, roomId: roomIds[0] })
        });
    }

    function publishGatedReply(reply, dto, publish) {
        return publishForumConversationEvent({ dto, getState, authority: forumResponseAuthority(reply),
            getRoomClassificationPins: conversationAdapters.getRoomClassificationPins, publish,
            refuse: roomIds => Object.freeze({ outcome: 'refused', code: ROOM_CLASSIFICATION_REFUSED_CODE, roomId: roomIds[0] })
        });
    }

    function requireCommittedReactionUserId(result, operation) {
        const userId = normalizeId(result?.userId);
        if (!userId) {
            throw new Error(`[ClientV2] ${operation} requires the committed reaction userId`);
        }
        return userId;
    }

    function messageReactionHasUser(message, reaction, expectedUserId) {
        const normalizedReaction = normalizeReaction(reaction);
        if (!normalizedReaction || !Array.isArray(message?.reactions)) {
            return false;
        }
        const reactionEntry = message.reactions.find((entry) => {
            const token = resolveReactionEntryToken(entry);
            return token === normalizedReaction;
        }) || null;
        const userIds = Array.isArray(reactionEntry?.userIds) ? reactionEntry.userIds : [];
        return userIds.some((userId) => normalizeId(userId) === expectedUserId);
    }

    async function loadForumThreadForReactionIfMissing(messageId, roomId, forumThreadId, options = {}) {
        const normalizedThreadId = normalizeConversationId(forumThreadId);
        if (!normalizedThreadId || getForumMessageRecord(getState(), messageId, roomId)) {
            return;
        }
        await getForumThreadSnapshot({
            roomId,
            threadId: normalizedThreadId,
            limit: Number(options.limit || 50)
        });
    }

    function resolveConversationContext(options = {}) {
        assertNoRoomCommandAliases(options, 'Conversation command');
        const { roomId, roomName, kind } = options;
        const normalizedRoomId = normalizeConversationId(roomId);
        if (!normalizedRoomId) {
            throw new Error('[ClientV2] Conversation command requires canonical roomId');
        }

        const state = getState() || {};
        const resolvedConversationRecord = state.conversations?.byId?.[normalizedRoomId] || null;
        return {
            roomId: normalizedRoomId,
            roomName: resolveConversationRoomName(roomName, resolvedConversationRecord),
            kind: normalizeKind(kind) || normalizeKind(resolvedConversationRecord?.kind)
        };
    }

    function resolveOptionalConversationContext(options = {}) {
        return resolveConversationContext(options);
    }

    function requireLoadedForumPollMessage(state, messageId, context, operation) {
        const record = getForumMessageRecord(state, messageId, context.roomId);
        const message = record?.message || null;
        if (!message) {
            throw new Error(`[ClientV2] ${operation} requires a loaded forum poll message`);
        }
        if (
            normalizeKind(context.kind) !== 'forum' ||
            message.type !== 'poll' ||
            !normalizeConversationId(message.threadId) ||
            normalizeConversationId(message.roomId) !== context.roomId
        ) {
            throw new Error(`[ClientV2] ${operation} is only available for loaded forum poll messages`);
        }
        return record;
    }

    async function waitForMessagesRevision(previousRevision, predicate, options = {}) {
        await waitForState((state) => {
            const revision = getMessagesRevision(state);
            if (revision <= previousRevision) {
                return null;
            }

            if (typeof predicate !== 'function') {
                return state.messages;
            }

            return predicate(state);
        }, {
            timeoutMs: Number(options.timeoutMs || 10000),
            description: options.description || 'message state update'
        });

        return getState().messages;
    }

    async function waitForForumsRevision(previousRevision, predicate, options = {}) {
        await waitForState((state) => {
            const revision = getForumsRevision(state);
            if (revision <= previousRevision) {
                return null;
            }

            if (typeof predicate !== 'function') {
                return state.forums;
            }

            return predicate(state);
        }, {
            timeoutMs: Number(options.timeoutMs || 10000),
            description: options.description || 'forum state update'
        });

        return getState().forums;
    }

    async function listRoomMembers(options = {}) {
        const accessRefusal = conversationRemoteRefusal(getState()?.conversations?.byId?.[options.roomId ?? getState()?.conversations?.activeRoomId]);
        if (accessRefusal) return accessRefusal;
        const roomId = normalizeConversationId(options.roomId);
        if (!roomId) {
            throw new Error('[ClientV2] listRoomMembers requires roomId');
        }
        return await conversationTransport.listRoomMembers(roomId);
    }

    async function renamePrivateRoom({ roomId, name } = {}) {
        if (!roomId || typeof name !== 'string' || name.trim().length < 1 || name.trim().length > 100) {
            throw new TypeError('Group name must be between 1 and 100 characters');
        }
        return await conversationTransport.renamePrivateRoom({ roomId, name: name.trim() });
    }

    async function grantRoomPolicyMember(options = {}) {
        const accessRefusal = conversationRemoteRefusal(getState()?.conversations?.byId?.[options.roomId ?? getState()?.conversations?.activeRoomId]);
        if (accessRefusal) return accessRefusal;
        const roomId = normalizeConversationId(options.roomId);
        const userId = normalizeConversationId(options.userId);
        const role = normalizeText(options.role);
        if (!roomId || !userId || !role) {
            throw new Error('[ClientV2] grantRoomPolicyMember requires roomId, userId, and role');
        }
        return await conversationTransport.grantRoomPolicyMember({ roomId, userId, role });
    }

    async function removeRoomPolicyMember(options = {}) {
        const accessRefusal = conversationRemoteRefusal(getState()?.conversations?.byId?.[options.roomId ?? getState()?.conversations?.activeRoomId]);
        if (accessRefusal) return accessRefusal;
        const roomId = normalizeConversationId(options.roomId);
        const userId = normalizeConversationId(options.userId);
        if (!roomId || !userId) {
            throw new Error('[ClientV2] removeRoomPolicyMember requires roomId and userId');
        }
        return await conversationTransport.removeRoomPolicyMember({ roomId, userId });
    }

    async function setConversationTyping(options = {}) {
        const accessRefusal = conversationRemoteRefusal(getState()?.conversations?.byId?.[options.roomId ?? getState()?.conversations?.activeRoomId]);
        if (accessRefusal) return accessRefusal;
        const context = resolveOptionalConversationContext(options);
        if (!context.roomId) {
            throw new Error('[ClientV2] setConversationTyping requires roomId');
        }

        await conversationTransport.setTyping({
            roomId: context.roomId,
            isTyping: options.isTyping === true
        });

        return getState().conversations;
    }

    function buildPendingMessageRow({ roomId, text, metadata, clientEventId }) {
        const currentUser = getState()?.session?.currentUser || {};
        // /api/me resolves the display label server-side (profile display name
        // with required account-name fallback), so currentUser.displayName is
        // the single canonical label source for the optimistic pending row.
        const pendingUserDisplayName = normalizeText(currentUser.displayName);
        if (!pendingUserDisplayName) {
            throw new Error('[ClientV2] buildPendingMessageRow requires session currentUser.displayName');
        }
        const linkPreviews = createClientSideMediaLinkPreviews(text);
        assertCanonicalClientSideMediaLinkPreviews(
            text,
            linkPreviews,
            'createConversationService.buildPendingMessageRow'
        );
        return {
            id: `pending:${clientEventId}`,
            clientEventId,
            roomId,
            forumThreadId: null,
            userId: normalizeConversationId(currentUser.id) || null,
            userDisplayName: pendingUserDisplayName,
            avatarUrl: currentUser.avatarUrl ?? null,
            message: text,
            type: String(metadata?.type || 'text'),
            createdAt: new Date().toISOString(),
            editedAt: null,
            editedBy: null,
            replyToId: metadata?.replyToId ?? null,
            replyTo: metadata?.replyTo ?? null,
            metadata,
            mentions: Array.isArray(metadata?.mentions) ? metadata.mentions : [],
            reactions: [],
            attachments: [],
            linkPreviews,
            isOwn: true,
            sendStatus: 'sending',
            sendError: null,
            source: 'client-v2-conversation-service',
            owner: 'client-v2-conversation-service'
        };
    }

    async function sendPendingMessage({ roomId, text, metadata, clientEventId, deliveryTrace = null }) {
        const accessRefusal = conversationRemoteRefusal(getState()?.conversations?.byId?.[roomId]);
        if (accessRefusal) return accessRefusal;
        try {
            const sendResult = await conversationTransport.sendMessage({
                roomId,
                message: text,
                metadata,
                clientEventId,
                deliveryTrace
            });
            if (sendResult.status === 'indeterminate') {
                dispatch({ type: 'messages/pendingIndeterminate', payload: { roomId, clientEventId } });
            }
            return sendResult;
        } catch (error) {
            logClientDebug('[ClientV2] pending message send failed', {
                roomId, clientEventId, error: error?.message || String(error), code: error?.code ?? null
            });
            if (error?.sendOutcome?.status === 'indeterminate'
                && error.sendOutcome.roomId === roomId
                && error.sendOutcome.clientEventId === clientEventId) {
                dispatch({ type: 'messages/pendingIndeterminate', payload: { roomId, clientEventId } });
            }
            dispatch({
                type: 'messages/pendingFailed',
                payload: {
                    roomId,
                    clientEventId,
                    error
                }
            });
            throw error;
        }
    }

    async function sendMessage(options = {}) {
        const accessRefusal = conversationRemoteRefusal(getState()?.conversations?.byId?.[options.roomId ?? getState()?.conversations?.activeRoomId]);
        if (accessRefusal) return accessRefusal;
        const commandStartedAtMs = Date.now();
        const deliveryTrace = deliveryTraceFromOptions(options);
        markDeliveryTrace(deliveryTrace, 'conversationServiceStartedAtMs');
        const context = resolveConversationContext(options);
        if (deliveryTrace) {
            deliveryTrace.roomId = context.roomId;
        }
        const text = normalizeText(options.text);
        if (!text) {
            throw new Error('[ClientV2] sendMessage requires text');
        }

        const metadata = options.metadata && typeof options.metadata === 'object'
            ? options.metadata
            : {};
        const clientEventId = crypto.randomUUID();
        if (deliveryTrace) deliveryTrace.clientEventId = clientEventId;
        logClientDebug('[ClientV2] message send command started', {
            roomId: context.roomId,
            clientEventId,
            messageLength: text.length,
            activeRoomMatched: normalizeConversationId(getState()?.conversations?.activeRoomId) === context.roomId
        });
        const admitted = await sendPendingMessage({ roomId: context.roomId, text, metadata, clientEventId, deliveryTrace });
        if (admitted.outcome === 'refused') return admitted;
        if (admitted.status === 'queued') {
            markDeliveryTrace(deliveryTrace, 'pendingRowAddStartedAtMs');
            const pending = getState()?.messages?.pendingByRoomId?.[context.roomId] ?? [];
            if (!pending.some(row => row.clientEventId === clientEventId)) {
                dispatch({ type: 'messages/pendingAdded', payload: { ...buildPendingMessageRow({ roomId: context.roomId, text, metadata, clientEventId }),
                    outboxOperation: true, outboxDiscardable: true, outboxFailure: null } });
                try {
                    const rows = await conversationTransport.readUnresolvedMessages({ roomId: context.roomId });
                    dispatch({ type: 'messages/outboxProjected', payload: { roomId: context.roomId, rows } });
                } catch (error) {
                    (workerLossLogLevel(error) === 'debug' ? logClientDebug : logClientError)('[ClientV2] Saved outbox projection failed', { roomId: context.roomId, clientEventId, error: error.message });
                }
            }
            markDeliveryTrace(deliveryTrace, 'pendingRowAddFinishedAtMs');
            markDeliveryTrace(deliveryTrace, 'conversationServiceFinishedAtMs');
            return admitted;
        }
        const previousState = getState();
        const previousRevision = getMessagesRevision(previousState);
        const remoteGeneration = Number(previousState?.bootstrap?.remoteResetCount || 0);
        let expectedMessageId = null;
        try {
            const sendOutcome = admitted;
            if (sendOutcome.outcome === 'refused') {
                dispatch({ type: 'messages/pendingFailed', payload: {
                    roomId: context.roomId, clientEventId,
                    error: sendOutcome
                } });
                return sendOutcome;
            }
            if (sendOutcome.status === 'indeterminate' || sendOutcome.status === 'queued') return sendOutcome;
            const sendResult = sendOutcome.value;
            expectedMessageId = resolveSentMessageId(sendResult);
            markDeliveryTrace(deliveryTrace, 'localCommittedRowStartedAtMs');
            dispatch({
                type: 'messages/committed',
                payload: {
                    dto: sendResult,
                    clientEventId,
                    receivedAt: new Date().toISOString(),
                    source: 'client-v2-conversation-service',
                    remoteGeneration
                }
            });
            markDeliveryTrace(deliveryTrace, 'localCommittedRowFinishedAtMs');

            markDeliveryTrace(deliveryTrace, 'stateRevisionWaitStartedAtMs');
            await waitForMessagesRevision(previousRevision, (state) => {
                const rows = getConversationRows(state, context.roomId);
                if (expectedMessageId) {
                    return findMessageReference(rows, expectedMessageId) >= 0
                        ? state.messages
                        : null;
                }

                return state.messages;
            }, {
                timeoutMs: Number(options.timeoutMs || 10000),
                description: `message send for ${context.roomId}`
            });
            logClientDebug('[ClientV2] message send command completed', {
                roomId: context.roomId,
                clientEventId,
                eventId: expectedMessageId,
                messageLength: text.length,
                totalMs: Date.now() - commandStartedAtMs
            });
            return expectedMessageId
                ? getMessageRecord(getState(), expectedMessageId, context.roomId)?.message || sendResult
                : sendResult;
        } catch (error) {
            // Expected-precondition failures (send readiness, revoked access)
            // are UI-surfaced outcomes, not system failures worth an
            // error-level log; the shared code list is the single authority.
            const logSendFailure = isExpectedPreconditionError(error)
                ? logClientDebug
                : logClientError;
            logSendFailure('[ClientV2] message send command failed', {
                roomId: context.roomId,
                clientEventId,
                eventId: expectedMessageId,
                messageLength: text.length,
                totalMs: Date.now() - commandStartedAtMs,
                code: error?.code || null
            });
            throw error;
        } finally {
            markDeliveryTrace(deliveryTrace, 'stateRevisionWaitFinishedAtMs');
            markDeliveryTrace(deliveryTrace, 'conversationServiceFinishedAtMs');
        }
    }

    async function retryPendingMessage({ roomId, clientEventId } = {}) {
        return await conversationTransport.retryOperation({ roomId, clientEventId });
    }

    async function discardPendingMessage({ roomId, clientEventId } = {}) {
        const result = await conversationTransport.discardOperation({ roomId, clientEventId });
        if (result.outcome === 'refused') return result;
        dispatch({ type: 'messages/pendingDiscarded', payload: { roomId, clientEventId } });
        return result;
    }

    async function editMessage(options = {}) {
        const accessRefusal = conversationRemoteRefusal(getState()?.conversations?.byId?.[options.roomId ?? getState()?.conversations?.activeRoomId]);
        if (accessRefusal) return accessRefusal;
        const messageId = normalizeConversationId(options.messageId);
        if (!messageId) {
            throw new Error('[ClientV2] editMessage requires messageId');
        }

        const text = normalizeText(options.text);
        if (!text) {
            throw new Error('[ClientV2] editMessage requires text');
        }

        const context = resolveConversationContext({
            ...options,
            messageId
        });
        const previousState = getState();
        const previousRevision = getMessagesRevision(previousState);
        const previousMessage = getMessageRecord(previousState, messageId, context.roomId)?.message || null;
        const policy = previousState.conversations?.byId?.[context.roomId]?.chatPolicy ?? null;
        if (policy?.allowEdits === false) {
            return Object.freeze({ outcome: 'refused', code: ROOM_CHAT_REFUSAL_CODES.editsDisabled, message: 'Editing is turned off in this room.', source: 'client-v2-conversation-service' });
        }
        const createdAt = Date.parse(previousMessage?.createdAt);
        if (policy?.editTimeLimitMinutes > 0 && Number.isFinite(createdAt) && Date.now() - createdAt > policy.editTimeLimitMinutes * 60000) {
            return Object.freeze({ outcome: 'refused', code: ROOM_CHAT_REFUSAL_CODES.editWindowClosed, message: `This message can no longer be edited. Messages in this room can be edited for ${policy.editTimeLimitMinutes} minutes after sending.`, source: 'client-v2-conversation-service' });
        }
        const maxLength = policy === null ? CHAT_MESSAGE_MAX_LENGTH : policy.maxMessageLength;
        if (text.length > maxLength) {
            return Object.freeze({
                outcome: 'refused',
                code: policy === null ? 'CHAT_MESSAGE_TOO_LONG' : ROOM_CHAT_REFUSAL_CODES.messageTooLong,
                message: `This message is ${text.length.toLocaleString('en-US')} characters. Messages can be up to ${maxLength.toLocaleString('en-US')} characters. Shorten it or attach it as a file.`,
                source: 'client-v2-conversation-service'
            });
        }
        const previousText = normalizeText(getMessageText(previousMessage));
        const previousEditMarker = getMessageEditMarker(previousMessage);
        const editOutcome = await conversationTransport.editMessage({
            messageId,
            message: text,
            metadata: {
                ...(options.metadata && typeof options.metadata === 'object'
                    ? options.metadata
                    : {}),
                roomId: context.roomId,
                kind: context.kind
            }
        });
        if (editOutcome.outcome === 'refused') return editOutcome;
        if (editOutcome.status === 'indeterminate' || editOutcome.status === 'queued') return editOutcome;
        const editResult = editOutcome.value;
        const expectedText = normalizeText(getMessageText(editResult?.message) || text);

        return await waitForMessagesRevision(previousRevision, (state) => {
            const nextMessage = getMessageRecord(state, messageId, context.roomId)?.message || null;
            if (!nextMessage) {
                return null;
            }

            const nextText = normalizeText(getMessageText(nextMessage));
            const nextEditMarker = getMessageEditMarker(nextMessage);
            if (expectedText && nextText !== expectedText) {
                return null;
            }

            return nextText !== previousText || nextEditMarker !== previousEditMarker
                ? state.messages
                : null;
        }, {
            timeoutMs: Number(options.timeoutMs || 10000),
            description: `message edit for ${messageId}`
        });
    }

    async function deleteMessage(options = {}) {
        const accessRefusal = conversationRemoteRefusal(getState()?.conversations?.byId?.[options.roomId ?? getState()?.conversations?.activeRoomId]);
        if (accessRefusal) return accessRefusal;
        const messageId = normalizeConversationId(options.messageId);
        if (!messageId) {
            throw new Error('[ClientV2] deleteMessage requires messageId');
        }

        const context = resolveConversationContext({
            ...options,
            messageId
        });
        const previousState = getState();
        const previousRevision = getMessagesRevision(previousState);
        const deleteOutcome = await conversationTransport.deleteMessage({
            messageId,
            metadata: {
                roomId: context.roomId,
                kind: context.kind
            }
        });
        if (deleteOutcome.outcome === 'refused' || deleteOutcome.status === 'indeterminate' || deleteOutcome.status === 'queued') return deleteOutcome;

        return await waitForMessagesRevision(previousRevision, (state) => {
            const nextMessage = getMessageRecord(state, messageId, context.roomId)?.message || null;
            return nextMessage && !nextMessage.deletedAt ? null : state.messages;
        }, {
            timeoutMs: Number(options.timeoutMs || 10000),
            description: `message delete for ${messageId}`
        });
    }

    async function deleteMessageForMe(options = {}) {
        const accessRefusal = conversationRemoteRefusal(getState()?.conversations?.byId?.[options.roomId ?? getState()?.conversations?.activeRoomId]);
        if (accessRefusal) return accessRefusal;
        const messageId = normalizeConversationId(options.messageId);
        if (!messageId) {
            throw new Error('[ClientV2] deleteMessageForMe requires messageId');
        }

        const context = resolveConversationContext({
            ...options,
            messageId
        });
        const previousState = getState();
        // Forum messages live in the forums store; delete-for-me removal bumps
        // the forums revision, never the encrypted-conversation messages revision.
        if (normalizeKind(context.kind) === 'forum') {
            const previousForumsRevision = getForumsRevision(previousState);
            const stateLease = conversationEventOwner.captureReplyLease();
            const reply = await runForumOperation('deleteMessageForMe', { roomId: context.roomId }, authority => conversationTransport.deleteMessageForMe({
                roomId: context.roomId,
                messageId
            }, authority));
            if (reply?.outcome === 'refused') return reply;
            const result = await conversationEventOwner.admitReply({ name: 'deleteMessageForMe', roomId: context.roomId, messageId, forumPublication: true }, reply, stateLease);
            if (result?.outcome === 'refused') return result;

            return await waitForForumsRevision(previousForumsRevision, (state) => (
                getForumMessageRecord(state, messageId, context.roomId) ? null : state.forums
            ), {
                timeoutMs: Number(options.timeoutMs || 10000),
                description: `forum message delete-for-me for ${messageId}`
            });
        }
        const previousRevision = getMessagesRevision(previousState);
        const stateLease = conversationEventOwner.captureReplyLease();
        const reply = await conversationTransport.deleteMessageForMe({
            roomId: context.roomId,
            messageId
        });
        conversationEventOwner.admitReply({ name: 'deleteMessageForMe', roomId: context.roomId, messageId }, reply, stateLease);
        const sync = await conversationTransport.hideMessageForMe({ roomId: context.roomId, messageId });
        if (sync.outcome === 'refused') return sync;

        return await waitForMessagesRevision(previousRevision, (state) => {
            const nextMessage = getMessageRecord(state, messageId, context.roomId)?.message || null;
            return nextMessage ? null : state.messages;
        }, {
            timeoutMs: Number(options.timeoutMs || 10000),
            description: `message delete-for-me for ${messageId}`
        });
    }

    async function getChatPermissions(options = {}) {
        const accessRefusal = conversationRemoteRefusal(getState()?.conversations?.byId?.[options.roomId ?? getState()?.conversations?.activeRoomId]);
        if (accessRefusal) return accessRefusal;
        const roomId = normalizeConversationId(options.roomId);
        if (!roomId) {
            throw new Error('[ClientV2] getChatPermissions requires roomId');
        }
        const lease = conversationEventOwner.captureReplyLease();
        const reply = await conversationTransport.getChatPermissions({ roomId });
        return conversationEventOwner.admitReply({ name: 'getChatPermissions', roomId }, reply, lease);
    }

    async function addReaction(options = {}) {
        const accessRefusal = conversationRemoteRefusal(getState()?.conversations?.byId?.[options.roomId ?? getState()?.conversations?.activeRoomId]);
        if (accessRefusal) return accessRefusal;
        const deliveryTrace = deliveryTraceFromOptions(options);
        markDeliveryTrace(deliveryTrace, 'conversationServiceStartedAtMs');
        const messageId = normalizeConversationId(options.messageId);
        if (!messageId) {
            throw new Error('[ClientV2] addReaction requires messageId');
        }

        const reaction = normalizeReaction(options.reaction);
        if (!reaction) {
            throw new Error('[ClientV2] addReaction requires reaction');
        }

        const context = resolveConversationContext({
            ...options,
            messageId
        });
        if (deliveryTrace) {
            deliveryTrace.roomId = context.roomId;
            deliveryTrace.targetEventId = messageId;
        }
        const previousState = getState();
        const previousRevision = getMessagesRevision(previousState);
        const previousMessageRecord = getMessageRecord(previousState, messageId, context.roomId);
        const addOutcome = await conversationTransport.addReaction({
            messageId,
            reaction,
            metadata: {
                roomId: context.roomId,
                kind: context.kind
            },
            deliveryTrace
        });
        if (addOutcome.outcome === 'refused') return addOutcome;
        if (addOutcome.status === 'indeterminate' || addOutcome.status === 'queued') {
            markDeliveryTrace(deliveryTrace, 'conversationServiceFinishedAtMs');
            return addOutcome;
        }
        const addResult = addOutcome.value;
        const expectedReaction = normalizeReaction(addResult?.reaction || reaction);
        const expectedUserId = requireCommittedReactionUserId(addResult, 'addReaction');
        if (!previousMessageRecord) {
            await loadForumThreadForReactionIfMissing(messageId, context.roomId, addResult?.forumThreadId, options);
        }
        markDeliveryTrace(deliveryTrace, 'localCommittedRowStartedAtMs');
        const publication = await dispatchCanonicalConversationResponse('reactionAdded', 'ChatReactionAddedDTO', addResult, { forumPublication: context.kind === 'forum' });
        if (publication?.outcome === 'refused') return publication;
        markDeliveryTrace(deliveryTrace, 'localCommittedRowFinishedAtMs');

        markDeliveryTrace(deliveryTrace, 'stateRevisionWaitStartedAtMs');
        try {
            return await waitForMessagesRevision(previousRevision, (state) => {
            const nextMessage = getMessageRecord(state, messageId, context.roomId)?.message || null;
            return messageReactionHasUser(nextMessage, expectedReaction, expectedUserId) ? state.messages : null;
        }, {
            timeoutMs: Number(options.timeoutMs || 10000),
            description: `reaction add for ${messageId}`
            });
        } finally {
            markDeliveryTrace(deliveryTrace, 'stateRevisionWaitFinishedAtMs');
            markDeliveryTrace(deliveryTrace, 'conversationServiceFinishedAtMs');
        }
    }

    async function removeReaction(options = {}) {
        const accessRefusal = conversationRemoteRefusal(getState()?.conversations?.byId?.[options.roomId ?? getState()?.conversations?.activeRoomId]);
        if (accessRefusal) return accessRefusal;
        const messageId = normalizeConversationId(options.messageId);
        if (!messageId) {
            throw new Error('[ClientV2] removeReaction requires messageId');
        }

        const reaction = normalizeReaction(options.reaction);
        if (!reaction) {
            throw new Error('[ClientV2] removeReaction requires reaction');
        }

        const context = resolveConversationContext({
            ...options,
            messageId
        });
        const previousState = getState();
        const previousRevision = getMessagesRevision(previousState);
        const previousMessageRecord = getMessageRecord(previousState, messageId, context.roomId);
        const removeOutcome = await conversationTransport.removeReaction({
            messageId,
            reaction,
            metadata: {
                roomId: context.roomId,
                kind: context.kind
            }
        });
        if (removeOutcome.outcome === 'refused') return removeOutcome;
        if (removeOutcome.status === 'indeterminate' || removeOutcome.status === 'queued') return removeOutcome;
        const removeResult = removeOutcome.value;
        const expectedReaction = normalizeReaction(removeResult?.reaction || reaction);
        const expectedUserId = requireCommittedReactionUserId(removeResult, 'removeReaction');
        if (!previousMessageRecord) {
            await loadForumThreadForReactionIfMissing(messageId, context.roomId, removeResult?.forumThreadId, options);
        }
        const publication = await dispatchCanonicalConversationResponse('reactionRemoved', 'ChatReactionRemovedDTO', removeResult, { forumPublication: context.kind === 'forum' });
        if (publication?.outcome === 'refused') return publication;

        return await waitForMessagesRevision(previousRevision, (state) => {
            const nextMessage = getMessageRecord(state, messageId, context.roomId)?.message || null;
            return messageReactionHasUser(nextMessage, expectedReaction, expectedUserId) ? null : state.messages;
        }, {
            timeoutMs: Number(options.timeoutMs || 10000),
            description: `reaction removal for ${messageId}`
        });
    }

    async function markConversationRead(options = {}) {
        const accessRefusal = conversationRemoteRefusal(getState()?.conversations?.byId?.[options.roomId ?? getState()?.conversations?.activeRoomId]);
        if (accessRefusal) return accessRefusal;
        const context = resolveConversationContext(options);
        const lastReadMessageId = normalizeConversationId(options.lastReadMessageId);
        if (!lastReadMessageId) {
            throw new Error('[ClientV2] markConversationRead requires lastReadMessageId');
        }
        const readResult = await conversationTransport.markAsRead({
            roomId: context.roomId,
            lastReadMessageId
        });
        if (readResult.outcome === 'refused') return readResult;
        const publication = await dispatchCanonicalConversationResponse('markConversationRead', 'ConversationReadDTO', readResult);
        if (publication?.outcome === 'refused') return publication;
        // AppStore owns monotonic read reconciliation: a newer live row or
        // concurrent higher read target must survive this older response.
        // Waiting for exact unread=0/ID equality makes that correct state
        // impossible to satisfy and strands the room open.
        syncRuntimeState();
        return getState().messages;
    }

    async function refreshConversationUnreadCounts(options = {}) {
        for (const roomId of options.roomIds ?? []) {
            const accessRefusal = conversationRemoteRefusal(getState()?.conversations?.byId?.[roomId]);
            if (accessRefusal) return accessRefusal;
        }
        assertNoRoomCommandAliases(options, 'refreshConversationUnreadCounts');
        const signal = options.signal || null;
        if (signal?.aborted === true) {
            const error = new Error('[ClientV2] refreshConversationUnreadCounts was cancelled');
            error.code = 'CLIENT_V2_OPERATION_CANCELLED';
            throw error;
        }
        const roomIds = (Array.isArray(options.roomIds) ? options.roomIds : [])
            .map(normalizeConversationId)
            .filter(Boolean);
        if (roomIds.length === 0) {
            throw new Error('[ClientV2] refreshConversationUnreadCounts requires roomIds');
        }

        const lease = conversationEventOwner.captureReplyLease();
        const reply = await conversationTransport.getUnreadCounts({
            roomIds: Array.from(new Set(roomIds)),
            signal
        });
        if (signal?.aborted === true) {
            const error = new Error('[ClientV2] refreshConversationUnreadCounts was cancelled');
            error.code = 'CLIENT_V2_OPERATION_CANCELLED';
            throw error;
        }
        const counts = conversationEventOwner.admitReply({ name: 'e2eeGetEncryptedRoomUnreadCounts', roomIds }, reply, lease);

        return counts;
    }

    async function createPoll(options = {}) {
        const accessRefusal = conversationRemoteRefusal(getState()?.conversations?.byId?.[options.roomId ?? getState()?.conversations?.activeRoomId]);
        if (accessRefusal) return accessRefusal;
        const context = resolveConversationContext(options);
        const question = normalizeText(options.question);
        if (!question) {
            throw new Error('[ClientV2] createPoll requires question');
        }
        const pollOptions = Array.isArray(options.options)
            ? options.options.map((option) => String(option || '').trim()).filter(Boolean)
            : [];
        if (pollOptions.length < 2) {
            throw new Error('[ClientV2] createPoll requires at least two options');
        }

        const previousState = getState();
        const previousRevision = getMessagesRevision(previousState);
        const previousCount = messageListLength(getConversationRows(previousState, context.roomId));
        const createOutcome = await conversationTransport.createPoll({
            roomId: context.roomId,
            question,
            options: pollOptions,
            multiChoice: options.multiChoice === true,
            anonymous: options.anonymous === true,
            hiddenResults: options.hiddenResults === true,
            timeLimitHours: Number(options.timeLimitHours || 24)
        });
        if (createOutcome.outcome === 'refused') return createOutcome;
        if (createOutcome.status === 'indeterminate' || createOutcome.status === 'queued') return createOutcome;
        const created = createOutcome.value;
        const expectedMessageId = normalizeConversationId(created?.id);

        await waitForMessagesRevision(previousRevision, (state) => {
            const rows = getConversationRows(state, context.roomId);
            if (expectedMessageId) {
                return findMessageReference(rows, expectedMessageId) >= 0
                    ? state.messages
                    : null;
            }
            return messageListLength(rows) > previousCount ? state.messages : null;
        }, {
            timeoutMs: Number(options.timeoutMs || 10000),
            description: `poll creation for ${context.roomId}`
        });

        return expectedMessageId
            ? getMessageRecord(getState(), expectedMessageId, context.roomId)?.message || created
            : created;
    }

    async function votePoll(options = {}) {
        const accessRefusal = conversationRemoteRefusal(getState()?.conversations?.byId?.[options.roomId ?? getState()?.conversations?.activeRoomId]);
        if (accessRefusal) return accessRefusal;
        const messageId = normalizeConversationId(options.messageId);
        if (!messageId) {
            throw new Error('[ClientV2] votePoll requires messageId');
        }
        const optionIndex = Number(options.optionIndex);
        if (!Number.isInteger(optionIndex)) {
            throw new Error('[ClientV2] votePoll requires integer optionIndex');
        }

        const context = resolveConversationContext({
            ...options,
            messageId
        });
        const previousState = getState();
        if (normalizeKind(context.kind) === 'forum') {
            requireLoadedForumPollMessage(previousState, messageId, context, 'votePoll');
            const previousRevision = getForumsRevision(previousState);
            const lease = conversationEventOwner.captureReplyLease();
            const reply = await runForumOperation('votePoll', { roomId: context.roomId }, authority => conversationTransport.votePoll({
                roomId: context.roomId,
                messageId,
                optionIndex,
                kind: 'forum'
            }, authority));
            if (reply?.outcome === 'refused') return reply;
            const result = await conversationEventOwner.admitReply({ name: 'votePoll', roomId: context.roomId, messageId, optionIndex }, reply, lease);
            if (result?.outcome === 'refused') return result;
            await waitForForumsRevision(previousRevision, (state) => {
                const message = getForumMessageRecord(state, messageId, context.roomId)?.message || null;
                return message?.pollResults ? state.forums : null;
            }, {
                timeoutMs: Number(options.timeoutMs || 10000),
                description: `poll vote for ${messageId}`
            });
            return result;
        }
        const previousRevision = getMessagesRevision(previousState);
        const result = await conversationTransport.votePoll({
            roomId: context.roomId,
            messageId,
            optionIndex
        });
        if (result.outcome === 'refused') return result;
        if (result.status === 'indeterminate' || result.status === 'queued') return result;
        await waitForMessagesRevision(previousRevision, (state) => {
            const message = getMessageRecord(state, messageId, context.roomId)?.message || null;
            return message?.pollResults ? state.messages : null;
        }, {
            timeoutMs: Number(options.timeoutMs || 10000),
            description: `poll vote for ${messageId}`
        });
        return result.value;
    }

    async function getPollResults(options = {}) {
        const accessRefusal = conversationRemoteRefusal(getState()?.conversations?.byId?.[options.roomId ?? getState()?.conversations?.activeRoomId]);
        if (accessRefusal) return accessRefusal;
        const messageId = normalizeConversationId(options.messageId);
        if (!messageId) {
            throw new Error('[ClientV2] getPollResults requires messageId');
        }

        const context = resolveConversationContext({
            ...options,
            messageId
        });
        const previousState = getState();
        requireLoadedForumPollMessage(previousState, messageId, context, 'getPollResults');
        const previousRevision = getForumsRevision(previousState);
        const lease = conversationEventOwner.captureReplyLease();
        const reply = await runForumOperation('getPollResults', { roomId: context.roomId }, authority => conversationTransport.getPollResults({
            roomId: context.roomId,
            messageId,
            kind: 'forum'
        }, authority));
        if (reply?.outcome === 'refused') return reply;
        const result = await conversationEventOwner.admitReply({ name: 'getPollResults', roomId: context.roomId, messageId }, reply, lease);
        if (result?.outcome === 'refused') return result;
        await waitForForumsRevision(previousRevision, (state) => {
            const message = getForumMessageRecord(state, messageId, context.roomId)?.message || null;
            return message?.pollResults ? state.forums : null;
        }, {
            timeoutMs: Number(options.timeoutMs || 10000),
            description: `poll results for ${messageId}`
        });
        return result;
    }

    async function searchUsers(options = {}) {
        const query = normalizeText(options.query);
        if (!query) {
            throw new Error('[ClientV2] searchUsers requires query');
        }

        const limit = Math.max(1, Math.min(50, Number(options.limit || 10) || 10));
        const users = await conversationTransport.searchUsers(query, limit);
        return Array.isArray(users)
            ? users.map(normalizeUserSearchResult).filter(Boolean)
            : [];
    }

    async function searchPrivateRoomAddCandidates(options = {}) {
        const roomId = normalizeConversationId(options.roomId);
        const query = normalizeText(options.query);
        if (!roomId || !query) {
            throw new Error('[ClientV2] searchPrivateRoomAddCandidates requires roomId and query');
        }

        const limit = Math.max(1, Math.min(50, Number(options.limit || 10) || 10));
        const candidates = await conversationTransport.searchPrivateRoomAddCandidates({ roomId, query, limit });
        return Array.isArray(candidates)
            ? candidates.map(normalizeUserSearchResult).filter(Boolean)
            : [];
    }

    async function endPendingPrivateRoomInvite(payload) {
        const request = assertEndPendingPrivateRoomInviteRequest(payload);
        try {
            return await conversationTransport.endPendingPrivateRoomInvite(request);
        } catch (error) {
            if (!isExpectedPreconditionError(error)) throw error;
            return { outcome: 'refused', code: error.code, message: error.message };
        }
    }
    async function listPrivateRoomPendingInvites(payload) {
        const request = assertPrivateRoomPendingInvitePageRequest(payload);
        try {
            return await conversationTransport.listPrivateRoomPendingInvites(request);
        } catch (error) {
            if (!isExpectedPreconditionError(error)) throw error;
            return { outcome: 'refused', code: error.code, message: error.message };
        }
    }

    async function listPendingPrivateRoomInvites(pageRequest) {
        const request = assertPendingPrivateRoomInvitePageRequest(
            pageRequest,
            '[ClientV2] conversation service pending invite page request'
        );
        const page = await conversationTransport.listPendingPrivateRoomInvites(request);
        return {
            invites: page.invites.map((invite) => ({ ...invite })),
            hasMore: page.hasMore
        };
    }

    async function confirmPrivateRoomPurge(options = {}) {
        const roomId = normalizeConversationId(options.roomId);
        const purgeOperationId = normalizeConversationId(options.purgeOperationId);
        if (!roomId || !purgeOperationId) {
            throw new Error('[ClientV2] confirmPrivateRoomPurge requires roomId and purgeOperationId');
        }
        return await conversationTransport.confirmPrivateRoomPurge({
            roomId,
            purgeOperationId,
            proof: options.proof
        });
    }

    async function preparePrivateRoomPurge(options = {}) {
        const roomId = normalizeConversationId(options.roomId);
        if (!roomId) {
            throw new Error('[ClientV2] preparePrivateRoomPurge requires roomId');
        }
        return await conversationTransport.preparePrivateRoomPurge({
            roomId
        });
    }

    async function getOnlineUsers(options = {}) {
        const onlineOnly = options.onlineOnly === true;
        const limit = Math.max(1, Math.min(200, Number(options.limit || 50) || 50));
        const offset = Math.max(0, Number(options.offset || 0) || 0);
        const users = await conversationTransport.getOnlineUsers({ onlineOnly, limit, offset });
        return Array.isArray(users)
            ? users.map(normalizeUserSearchResult).filter(Boolean)
            : [];
    }

    async function getForumSnapshot(options = {}) {
        const roomId = normalizeConversationId(options.roomId);
        if (!roomId) {
            throw new Error('[ClientV2] getForumSnapshot requires roomId');
        }
        const stateLease = conversationEventOwner.captureReplyLease({
            remoteGeneration: Number(getState()?.bootstrap?.remoteResetCount || 0),
            baseForumsRevision: getForumsRevision(getState())
        });
        const reply = await runForumOperation('getForumSnapshot', { roomId }, authority => conversationTransport.getForumSnapshot({ roomId }, authority), { retryRoomPrivacy: options.retryRoomPrivacy === true });
        if (reply?.outcome === 'refused') return reply;
        return await conversationEventOwner.admitReply({ name: 'getForumSnapshot', roomId }, reply, stateLease);
    }

    async function createForumBoard(options = {}) {
        const roomId = normalizeConversationId(options.roomId);
        const name = normalizeText(options.name);
        if (!roomId || !name) {
            throw new Error('[ClientV2] createForumBoard requires roomId and name');
        }
        const stateLease = conversationEventOwner.captureReplyLease();
        const reply = await runForumOperation('createForumBoard', { roomId }, authority => conversationTransport.createForumBoard({
            roomId,
            name,
            description: options.description === undefined ? null : String(options.description || '').trim(),
            sortOrder: options.sortOrder
        }, authority));
        if (reply?.outcome === 'refused') return reply;
        return await conversationEventOwner.admitReply({ name: 'createForumBoard', roomId }, reply, stateLease);
    }

    async function updateForumBoard(options = {}) {
        const roomId = normalizeConversationId(options.roomId);
        const boardId = normalizeConversationId(options.boardId);
        if (!boardId) {
            throw new Error('[ClientV2] updateForumBoard requires boardId');
        }
        const stateLease = conversationEventOwner.captureReplyLease();
        const reply = await runForumOperation('updateForumBoard', { roomId, boardId }, authority => conversationTransport.updateForumBoard({
            boardId,
            name: options.name === undefined ? undefined : normalizeText(options.name),
            description: options.description,
            sortOrder: options.sortOrder
        }, authority));
        if (reply?.outcome === 'refused') return reply;
        return await conversationEventOwner.admitReply({ name: 'updateForumBoard', boardId }, reply, stateLease);
    }

    async function deleteForumBoard(options = {}) {
        const roomId = normalizeConversationId(options.roomId);
        const boardId = normalizeConversationId(options.boardId);
        if (!boardId) {
            throw new Error('[ClientV2] deleteForumBoard requires boardId');
        }
        const stateLease = conversationEventOwner.captureReplyLease();
        const reply = await runForumOperation('deleteForumBoard', { roomId, boardId }, authority => conversationTransport.deleteForumBoard({ boardId }, authority));
        if (reply?.outcome === 'refused') return reply;
        return await conversationEventOwner.admitReply({ name: 'deleteForumBoard', boardId }, reply, stateLease);
    }

    async function createForumThread(options = {}) {
        const roomId = normalizeConversationId(options.roomId);
        const boardId = normalizeConversationId(options.boardId);
        const title = normalizeText(options.title);
        const message = normalizeText(options.message);
        if (!boardId || !title || !message) {
            throw new Error('[ClientV2] createForumThread requires boardId, title, and message');
        }
        const stateLease = conversationEventOwner.captureReplyLease();
        const reply = await runForumOperation('createForumThread', { roomId, boardId }, authority => conversationTransport.createForumThread({
            boardId,
            title,
            message,
            metadata: options.metadata && typeof options.metadata === 'object' ? options.metadata : {}
        }, authority));
        if (reply?.outcome === 'refused') return reply;
        await conversationEventOwner.admitReply({ name: 'createForumThread', boardId }, reply, stateLease);
        return reply.dto;
    }

    async function updateForumThread(options = {}) {
        const roomId = normalizeConversationId(options.roomId);
        const threadId = normalizeConversationId(options.threadId);
        if (!threadId) {
            throw new Error('[ClientV2] updateForumThread requires threadId');
        }
        const stateLease = conversationEventOwner.captureReplyLease();
        const reply = await runForumOperation('updateForumThread', { roomId, threadId }, authority => conversationTransport.updateForumThread({
            threadId,
            title: options.title === undefined ? undefined : normalizeText(options.title),
            pinned: options.pinned,
            locked: options.locked
        }, authority));
        if (reply?.outcome === 'refused') return reply;
        return await conversationEventOwner.admitReply({ name: 'updateForumThread', threadId }, reply, stateLease);
    }

    async function deleteForumThread(options = {}) {
        const roomId = normalizeConversationId(options.roomId);
        const threadId = normalizeConversationId(options.threadId);
        if (!threadId) {
            throw new Error('[ClientV2] deleteForumThread requires threadId');
        }
        const stateLease = conversationEventOwner.captureReplyLease();
        const reply = await runForumOperation('deleteForumThread', { roomId, threadId }, authority => conversationTransport.deleteForumThread({ threadId }, authority));
        if (reply?.outcome === 'refused') return reply;
        return await conversationEventOwner.admitReply({ name: 'deleteForumThread', threadId }, reply, stateLease);
    }

    async function deleteForumMessage(options = {}) {
        const roomId = normalizeConversationId(options.roomId);
        const messageId = normalizeConversationId(options.messageId);
        if (!roomId || !messageId) {
            throw new Error('[ClientV2] deleteForumMessage requires roomId and messageId');
        }
        const stateLease = conversationEventOwner.captureReplyLease();
        const reply = await runForumOperation('deleteForumMessage', { roomId }, authority => conversationTransport.deleteForumMessage({ roomId, messageId }, authority));
        if (reply?.outcome === 'refused') return reply;
        return await conversationEventOwner.admitReply({ name: 'deleteForumReply', roomId, messageId }, reply, stateLease);
    }

    async function getForumThreadSnapshot(options = {}) {
        const roomId = normalizeConversationId(options.roomId);
        const threadId = normalizeConversationId(options.threadId);
        if (!threadId) {
            throw new Error('[ClientV2] getForumThreadSnapshot requires threadId');
        }
        const stateLease = conversationEventOwner.captureReplyLease({
            remoteGeneration: Number(getState()?.bootstrap?.remoteResetCount || 0),
            baseForumsRevision: getForumsRevision(getState())
        });
        const reply = await runForumOperation('getForumThreadSnapshot', { roomId, threadId }, authority => conversationTransport.getForumThreadSnapshot({
            threadId,
            limit: Number(options.limit || 50)
        }, authority));
        if (reply?.outcome === 'refused') return reply;
        return await conversationEventOwner.admitReply({ name: 'getForumThreadSnapshot', threadId }, reply, stateLease);
    }

    async function loadForumThreadHistory(options = {}) {
        const roomId = normalizeConversationId(options.roomId);
        const threadId = normalizeConversationId(options.threadId);
        const requestPage = options.page;
        if (!requestPage || typeof requestPage !== 'object' || Array.isArray(requestPage)) {
            throw new Error('[ClientV2] loadForumThreadHistory requires page');
        }
        const anchorMessageId = normalizeConversationId(requestPage.anchorMessageId);
        if (!threadId || requestPage.direction !== 'before' || !anchorMessageId) {
            throw new Error('[ClientV2] loadForumThreadHistory requires threadId and page.anchorMessageId');
        }
        const stateLease = conversationEventOwner.captureReplyLease({
            remoteGeneration: Number(getState()?.bootstrap?.remoteResetCount || 0),
            baseForumsRevision: getForumsRevision(getState())
        });
        const reply = await runForumOperation('loadForumThreadHistory', { roomId, threadId }, authority => conversationTransport.loadForumThreadHistory({
            threadId,
            page: {
                direction: 'before',
                anchorMessageId
            },
            limit: Number(options.limit ?? 50)
        }, authority));
        if (reply?.outcome === 'refused') return reply;
        return await conversationEventOwner.admitReply({ name: 'getForumThreadHistoryPage', threadId }, reply, stateLease);
    }

    async function createForumReply(options = {}) {
        const roomId = normalizeConversationId(options.roomId);
        const threadId = normalizeConversationId(options.threadId);
        const message = normalizeText(options.message);
        if (!threadId || !message) {
            throw new Error('[ClientV2] createForumReply requires threadId and message');
        }
        const stateLease = conversationEventOwner.captureReplyLease();
        const reply = await runForumOperation('createForumReply', { roomId, threadId }, authority => conversationTransport.createForumReply({
            threadId,
            message,
            replyToId: normalizeConversationId(options.replyToId),
            metadata: options.metadata && typeof options.metadata === 'object' ? options.metadata : {}
        }, authority));
        if (reply?.outcome === 'refused') return reply;
        await conversationEventOwner.admitReply({ name: 'createForumReply', threadId }, reply, stateLease);
        return reply.dto;
    }

    async function createForumPollReply(options = {}) {
        const roomId = normalizeConversationId(options.roomId);
        const threadId = normalizeConversationId(options.threadId);
        const question = normalizeText(options.question);
        const pollOptions = Array.isArray(options.options)
            ? options.options.map((option) => String(option || '').trim()).filter(Boolean)
            : [];
        if (!threadId || !question || pollOptions.length < 2) {
            throw new Error('[ClientV2] createForumPollReply requires threadId, question, and at least two options');
        }
        const stateLease = conversationEventOwner.captureReplyLease();
        const reply = await runForumOperation('createForumPollReply', { roomId, threadId }, authority => conversationTransport.createForumPollReply({
            threadId,
            question,
            options: pollOptions,
            multiChoice: options.multiChoice === true,
            anonymous: options.anonymous === true,
            hiddenResults: options.hiddenResults === true,
            timeLimitHours: Number(options.timeLimitHours || 24)
        }, authority));
        if (reply?.outcome === 'refused') return reply;
        return await conversationEventOwner.admitReply({ name: 'createForumPollReply', threadId }, reply, stateLease);
    }

    async function markForumThreadRead(options = {}) {
        const roomId = normalizeConversationId(options.roomId);
        const threadId = normalizeConversationId(options.threadId);
        const lastReadMessageId = normalizeConversationId(options.lastReadMessageId);
        if (!threadId || !lastReadMessageId) {
            throw new Error('[ClientV2] markForumThreadRead requires threadId and lastReadMessageId');
        }
        const stateLease = conversationEventOwner.captureReplyLease();
        const reply = await runForumOperation('markForumThreadRead', { roomId, threadId }, authority => conversationTransport.markForumThreadRead({ threadId, lastReadMessageId }, authority));
        if (reply?.outcome === 'refused') return reply;
        return await conversationEventOwner.admitReply({ name: 'markForumThreadRead', threadId, lastReadMessageId }, reply, stateLease);
    }

    async function getForumUnreadCounts(options = {}) {
        const roomId = normalizeConversationId(options.roomId);
        if (!roomId) {
            throw new Error('[ClientV2] getForumUnreadCounts requires roomId');
        }
        const stateLease = conversationEventOwner.captureReplyLease();
        const reply = await runForumOperation('getForumUnreadCounts', { roomId }, authority => conversationTransport.getForumUnreadCounts({ roomId }, authority));
        if (reply?.outcome === 'refused') return reply;
        return await conversationEventOwner.admitReply({ name: 'getForumUnreadCounts', roomId }, reply, stateLease);
    }

    async function addForumReaction(options = {}) {
        const roomId = normalizeConversationId(options.roomId);
        const messageId = normalizeConversationId(options.messageId);
        const reaction = normalizeReaction(options.reaction);
        if (!roomId || !messageId || !reaction) {
            throw new Error('[ClientV2] addForumReaction requires roomId, messageId, and reaction');
        }
        const previousState = getState();
        const previousRevision = getForumsRevision(previousState);
        const previousMessageRecord = getForumMessageRecord(previousState, messageId, roomId);
        if (!previousMessageRecord) {
            throw new Error('[ClientV2] addForumReaction requires a loaded forum message');
        }
        const stateLease = conversationEventOwner.captureReplyLease();
        const reply = await runForumOperation('addForumReaction', { roomId }, authority => conversationTransport.addForumReaction({ roomId, messageId, reaction }, authority));
        if (reply?.outcome === 'refused') return reply;
        const expectedUserId = requireCommittedReactionUserId(reply.dto, 'addForumReaction');
        const result = await conversationEventOwner.admitReply({ name: 'addForumReaction', roomId, messageId, reaction }, reply, stateLease);
        if (result?.outcome === 'refused') return result;
        await waitForForumsRevision(previousRevision, (state) => {
            const nextMessage = getForumMessageRecord(state, messageId, roomId)?.message || null;
            return messageReactionHasUser(nextMessage, reaction, expectedUserId) ? state.forums : null;
        }, {
            timeoutMs: Number(options.timeoutMs || 10000),
            description: `forum reaction add for ${messageId}`
        });
        return result;
    }

    async function removeForumReaction(options = {}) {
        const roomId = normalizeConversationId(options.roomId);
        const messageId = normalizeConversationId(options.messageId);
        const reaction = normalizeReaction(options.reaction);
        if (!roomId || !messageId || !reaction) {
            throw new Error('[ClientV2] removeForumReaction requires roomId, messageId, and reaction');
        }
        const previousState = getState();
        const previousRevision = getForumsRevision(previousState);
        const previousMessageRecord = getForumMessageRecord(previousState, messageId, roomId);
        if (!previousMessageRecord) {
            throw new Error('[ClientV2] removeForumReaction requires a loaded forum message');
        }
        const stateLease = conversationEventOwner.captureReplyLease();
        const reply = await runForumOperation('removeForumReaction', { roomId }, authority => conversationTransport.removeForumReaction({ roomId, messageId, reaction }, authority));
        if (reply?.outcome === 'refused') return reply;
        const expectedUserId = requireCommittedReactionUserId(reply.dto, 'removeForumReaction');
        const result = await conversationEventOwner.admitReply({ name: 'removeForumReaction', roomId, messageId, reaction }, reply, stateLease);
        if (result?.outcome === 'refused') return result;
        await waitForForumsRevision(previousRevision, (state) => {
            const nextMessage = getForumMessageRecord(state, messageId, roomId)?.message || null;
            return messageReactionHasUser(nextMessage, reaction, expectedUserId) ? null : state.forums;
        }, {
            timeoutMs: Number(options.timeoutMs || 10000),
            description: `forum reaction removal for ${messageId}`
        });
        return result;
    }

    async function createForumRoom(options = {}) {
        const name = normalizeText(options.name);
        if (!name) {
            throw new Error('[ClientV2] createForumRoom requires name');
        }
        const stateLease = conversationEventOwner.captureReplyLease();
        const reply = await runForumOperation('createForumRoom', null, authority => conversationTransport.createForumRoom({
            name,
            maxFileSize: options.maxFileSize
        }, authority));
        if (reply?.outcome === 'refused') return reply;
        const room = await conversationEventOwner.admitReply({ name: 'adminCreateRoom', nameValue: name, forumPublication: true }, reply, stateLease);
        if (room?.outcome === 'refused') return room;
        const applied = await publishGatedReply(reply, room, () => conversationAdapters.applyListedRoomsSnapshot(room, forumResponseAuthority(reply)));
        if (applied?.outcome === 'refused') return applied;
        syncRuntimeState();
        return room;
    }

    async function createPrivateRoomAdmissionAuthorizationChallenges(options = {}) {
        const challengeSet = await conversationTransport.createPrivateRoomAdmissionAuthorizationChallenges({
            roomId: options.roomId,
            expectedMlsGroupId: options.expectedMlsGroupId,
            ownerDeviceId: options.ownerDeviceId,
            targetUserIds: options.targetUserIds
        });
        syncRuntimeState();
        return challengeSet;
    }

    async function addPrivateRoomMember(options = {}) {
        const result = await conversationTransport.addPrivateRoomMember({
            roomId: options.roomId,
            ownerDeviceId: options.ownerDeviceId,
            signedRoomAdmissionAuthorizations: options.signedRoomAdmissionAuthorizations
        });
        syncRuntimeState();
        return result;
    }

    async function transferPrivateRoomOwnership(options = {}) {
        const result = await conversationTransport.transferPrivateRoomOwnership({
            roomId: options.roomId,
            successorUserId: options.successorUserId
        });
        if (result.outcome === 'refused') return result;
        syncRuntimeState();
        return result;
    }

    async function assertConversationAccess(options = {}) {
        const accessRefusal = conversationRemoteRefusal(getState()?.conversations?.byId?.[options.roomId ?? getState()?.conversations?.activeRoomId]);
        if (accessRefusal) return accessRefusal;
        assertNoRoomCommandAliases(options, 'assertConversationAccess');
        return await conversationTransport.assertConversationAccess(options);
    }

    return Object.freeze({
        assertConversationAccess,
        listRoomMembers,
        renamePrivateRoom,
        grantRoomPolicyMember,
        removeRoomPolicyMember,
        setConversationTyping,
        sendMessage,
        retryPendingMessage,
        discardPendingMessage,
        editMessage,
        deleteMessage,
        deleteMessageForMe,
        getChatPermissions,
        addReaction,
        removeReaction,
        markConversationRead,
        refreshConversationUnreadCounts,
        createPoll,
        votePoll,
        getPollResults,
        searchUsers,
        searchPrivateRoomAddCandidates,
        listPendingPrivateRoomInvites,
        endPendingPrivateRoomInvite,
        listPrivateRoomPendingInvites,
        preparePrivateRoomPurge,
        confirmPrivateRoomPurge,
        getOnlineUsers,
        getForumSnapshot,
        createForumBoard,
        updateForumBoard,
        deleteForumBoard,
        createForumThread,
        updateForumThread,
        deleteForumThread,
        deleteForumMessage,
        getForumThreadSnapshot,
        loadForumThreadHistory,
        createForumReply,
        createForumPollReply,
        markForumThreadRead,
        getForumUnreadCounts,
        addForumReaction,
        removeForumReaction,
        createForumRoom,
        createPrivateRoomAdmissionAuthorizationChallenges,
        addPrivateRoomMember,
        transferPrivateRoomOwnership
    });
}

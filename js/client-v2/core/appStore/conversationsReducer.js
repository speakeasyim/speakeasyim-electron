import { pickRoomChatPolicy } from '../../../../shared/chatDtoContract.mjs';
import { CONVERSATION_ACCESS_DENIED_CODE, ROOM_MEMBER_REMOVED_CODE } from '../../../../shared/e2eeDeliveryContract.mjs';
import { ROOM_CLASSIFICATION_REFUSED_CODE } from '../../shared/preconditionErrorCodes.js';
import {
    normalizeId,
    isGreaterMessageId,
    sortConversationRows,
    withoutRoomKeys
} from './internal.js';
import { messageExists, iterateMessageList, messageListRows } from './messagesReducer.js';
import { withoutForumRooms } from './forumReducer.js';

const BLOCKED_MLS_READINESS_STATUSES = new Set([
    'sync_pending',
    'access_lost',
    'local_state_lost',
    'reset_required'
]);

function resolveConversationTitle(previous, patch) {
    if (previous.title) {
        return previous.title;
    }
    if (patch.title) {
        return patch.title;
    }
    if (patch.name) {
        return patch.name;
    }
    return 'Conversation';
}

function resolveConversationKind(previous, patch) {
    if (previous.kind) {
        return previous.kind;
    }
    if (patch.kind) {
        return patch.kind;
    }
    return 'chat';
}

function resolveConversationEventSource(patch) {
    if (patch.source) {
        return patch.source;
    }
    return 'client-v2-conversation-event-owner';
}

function resolveConversationEventOwner(patch) {
    if (patch.owner) {
        return patch.owner;
    }
    return 'client-v2-conversation-event-owner';
}

function resolveLastConversationEvent(patch, previous) {
    if (patch.lastEvent) {
        return patch.lastEvent;
    }
    if (previous.lastEvent) {
        return previous.lastEvent;
    }
    return null;
}

export function resolveConversationUpsertRoomId(payload) {
    const roomId = normalizeId(payload.roomId);
    if (roomId) {
        return roomId;
    }

    throw new Error('[ClientV2] conversations/upserted requires roomId');
}

export function resolveConversationTransportSource(payload) {
    if (payload?.source) {
        return payload.source;
    }
    return 'client-v2-conversation-transport';
}

export function resolveConversationTransportOwner(payload) {
    if (payload?.owner) {
        return payload.owner;
    }
    return 'client-v2-conversation-transport';
}

export function ensureConversation(conversations, roomId, patch = {}) {
    const normalizedRoomId = normalizeId(roomId);
    if (!normalizedRoomId) {
        return conversations;
    }

    const byId = {
        ...(conversations.byId || {})
    };
    const previous = byId[normalizedRoomId] || {};
    byId[normalizedRoomId] = {
        id: normalizedRoomId,
        roomId: normalizedRoomId,
        title: resolveConversationTitle(previous, patch),
        kind: resolveConversationKind(previous, patch),
        unreadCount: Number.isFinite(Number(previous.unreadCount)) ? Number(previous.unreadCount) : 0,
        ...previous,
        ...patch,
        source: resolveConversationEventSource(patch),
        owner: resolveConversationEventOwner(patch),
        lastEvent: resolveLastConversationEvent(patch, previous)
    };

    const order = Array.isArray(conversations.order) ? [...conversations.order] : [];
    if (!order.includes(normalizedRoomId)) {
        order.push(normalizedRoomId);
    }

    return {
        ...conversations,
        byId,
        order,
        source: resolveConversationEventSource(patch)
    };
}

function isClientV2ConversationRecord(conversation) {
    const owner = String(conversation?.owner || '');
    if (owner.startsWith('client-v2-')) {
        return true;
    }

    const source = String(conversation?.source || '');
    if (source.startsWith('client-v2-')) {
        return true;
    }

    if (conversation?.historyLoaded === true) {
        return true;
    }

    return conversation?.snapshotLoaded === true;
}

export function adoptRoomChatPolicy(conversations, roomId, dto) {
    const incoming = pickRoomChatPolicy(dto);
    const conversation = conversations.byId?.[roomId];
    if (!conversation) return conversations;
    const existing = conversation.chatPolicy;
    if (existing && existing.confirmed !== false && incoming.chatPolicyRevision < existing.chatPolicyRevision) return conversations;
    return ensureConversation(conversations, roomId, { chatPolicy: { ...incoming, confirmed: true } });
}

export function markRoomChatPoliciesUnconfirmed(conversations) {
    let result = conversations;
    for (const conversation of Object.values(conversations.byId ?? {})) {
        if (conversation.chatPolicy) result = ensureConversation(result, conversation.roomId, { chatPolicy: { ...conversation.chatPolicy, confirmed: false } });
    }
    return result;
}

export function preserveClientV2ConversationState(payloadConversation, previousConversation) {
    if (!isClientV2ConversationRecord(previousConversation)) {
        return payloadConversation;
    }

    const preserved = {};
    for (const field of [
        'chatPermissions',
        'chatPolicy',
        'lastReadMessageId',
        'unreadCount',
        'unreadCountAsOfMessageId',
        'firstUnreadMessageId',
        'hasMention',
        'mentionMessageId',
        'lastUnreadBadgeAt',
        'lastReadAt',
        'encryptionMode',
        'localHistoryOnly',
        'mlsReadiness',
        'mlsReadinessReason',
        'mlsReadinessError',
        'mlsReadinessUpdatedAt',
        'page',
        'historyLoaded',
        'historyFromServer',
        'undecryptableHistoryEventCount',
        'retainedHistoryDrain',
        'historyPageLoadedAt',
        'snapshotLoaded',
        'snapshotLoadedAt',
        'snapshotLoadStatus',
        'snapshotLoadStage',
        'snapshotLoadError',
        'snapshotLoadRefusal',
        'lastEvent',
        'source',
        'owner'
    ]) {
        if (previousConversation?.[field] !== undefined) {
            preserved[field] = previousConversation[field];
        }
    }

    return {
        ...payloadConversation,
        ...preserved
    };
}

export function conversationAccessDenial(conversation) {
    const refusal = conversation?.snapshotLoadRefusal;
    return refusal?.outcome === 'refused' && refusal.code === CONVERSATION_ACCESS_DENIED_CODE
        ? refusal : null;
}

export function isLocalHistoryConversation(conversation) {
    return conversation?.localHistoryOnly === true || conversationAccessDenial(conversation) !== null;
}

export function conversationRemoteRefusal(conversation) {
    const denial = conversationAccessDenial(conversation);
    if (denial) return denial;
    return conversation?.localHistoryOnly === true
        ? Object.freeze({ outcome: 'unavailable', reason: 'conversation-access-unknown' }) : null;
}

export function conversationRemovedByAdmin(conversation) {
    return conversation?.mlsReadinessError?.code === ROOM_MEMBER_REMOVED_CODE;
}

export function conversationClassificationRefused(conversation) {
    return conversation?.mlsReadinessError?.code === ROOM_CLASSIFICATION_REFUSED_CODE;
}

export function isEncryptedConversationRoom(state, roomId) {
    return state.conversations?.byId?.[roomId]?.encryptionMode === 'mls_v2'
        || state.messages?.byRoomId?.[roomId] !== undefined;
}

export function roomRefusesWireForumContent(state, roomId, pinOf) {
    if (pinOf(roomId) !== null) return true;
    if (isEncryptedConversationRoom(state, roomId)) return true;
    if (state.directory.rooms.some(room => room.roomId === roomId && room.roomType !== 'forum')) return true;
    return state.directory.classificationRefusedRooms.some(room => room.roomId === roomId);
}

export function denyConversationAccess(state, roomId, visibleCode = null) {
    const conversation = state.conversations?.byId?.[roomId];
    if (!conversation) return state;
    const refusal = Object.freeze({ outcome: 'refused', code: CONVERSATION_ACCESS_DENIED_CODE });
    const shownCode = visibleCode ?? (conversationRemovedByAdmin(conversation) ? ROOM_MEMBER_REMOVED_CODE : refusal.code);
    const chatShell = state.ui?.chatShell;
    if (conversation.localHistoryOnly === true && conversation.mlsReadiness === 'access_lost'
        && conversation.historyFromServer !== true
        && conversation.mlsReadinessReason === shownCode && conversation.mlsReadinessError?.code === shownCode
        && conversation.snapshotLoadStage === 'refused' && conversation.snapshotLoadStatus === 'idle'
        && conversation.snapshotLoadError === null && conversation.snapshotLoadRefusal?.code === refusal.code
        && conversation.unreadCount === 0 && conversation.firstUnreadMessageId === null
        && conversation.hasMention === false && conversation.mentionMessageId === null
        && !Object.hasOwn(state.conversations.typingByRoomId ?? {}, roomId)
        && normalizeId(chatShell?.replyQuote?.roomId) !== roomId
        && ['unreadByRoom', 'mentionByRoom', 'badgesByRoom', 'searchByRoomId'].every(key => !Object.hasOwn(chatShell?.[key] ?? {}, roomId))) return state;
    const conversations = ensureConversation(state.conversations, roomId, {
        localHistoryOnly: true,
        historyFromServer: false,
        mlsReadiness: 'access_lost',
        mlsReadinessReason: shownCode,
        mlsReadinessError: { code: shownCode, message: shownCode },
        snapshotLoadStatus: 'idle',
        snapshotLoadStage: 'refused',
        snapshotLoadError: null,
        snapshotLoadRefusal: refusal,
        unreadCount: 0,
        firstUnreadMessageId: null,
        hasMention: false,
        mentionMessageId: null
    });
    return {
        ...state,
        conversations: {
            ...conversations,
            typingByRoomId: withoutRoomKeys(conversations.typingByRoomId, [roomId])
        },
        ui: {
            ...state.ui,
            chatShell: {
                ...state.ui?.chatShell,
                replyQuote: normalizeId(state.ui?.chatShell?.replyQuote?.roomId) === roomId
                    ? null : state.ui?.chatShell?.replyQuote,
                searchByRoomId: withoutRoomKeys(state.ui?.chatShell?.searchByRoomId, [roomId]),
                unreadByRoom: withoutRoomKeys(state.ui?.chatShell?.unreadByRoom, [roomId]),
                mentionByRoom: withoutRoomKeys(state.ui?.chatShell?.mentionByRoom, [roomId]),
                badgesByRoom: withoutRoomKeys(state.ui?.chatShell?.badgesByRoom, [roomId])
            }
        }
    };
}

export function clearConversationRoomLocalState(state, roomIds) {
    const normalizedRoomIds = roomIds.map(normalizeId).filter(Boolean);
    if (normalizedRoomIds.length === 0) {
        return {
            conversations: state.conversations,
            forums: state.forums,
            messages: state.messages,
            ui: state.ui
        };
    }

    const messages = state.messages || {};
    const conversations = state.conversations || {};
    const ui = state.ui || {};
    const chatShell = ui.chatShell || {};
    const mutationRevisionByRoomId = { ...(messages.mutationRevisionByRoomId || {}) };
    for (const roomId of normalizedRoomIds) {
        mutationRevisionByRoomId[roomId] = Number(mutationRevisionByRoomId[roomId] || 0) + 1;
    }
    return {
        conversations: {
            ...conversations,
            typingByRoomId: withoutRoomKeys(conversations.typingByRoomId, normalizedRoomIds)
        },
        forums: withoutForumRooms(state.forums || {}, normalizedRoomIds),
        messages: {
            ...messages,
            byRoomId: withoutRoomKeys(messages.byRoomId, normalizedRoomIds),
            pendingByRoomId: withoutRoomKeys(messages.pendingByRoomId, normalizedRoomIds),
            mutationIndexByRoomId: withoutRoomKeys(messages.mutationIndexByRoomId, normalizedRoomIds),
            mutationRevisionByRoomId,
            revision: Number(messages.revision || 0) + 1
        },
        ui: {
            ...ui,
            chatShell: {
                ...chatShell,
                replyQuote: normalizedRoomIds.includes(normalizeId(chatShell.replyQuote?.roomId))
                    ? null
                    : chatShell.replyQuote,
                searchByRoomId: withoutRoomKeys(chatShell.searchByRoomId, normalizedRoomIds),
                unreadByRoom: withoutRoomKeys(chatShell.unreadByRoom, normalizedRoomIds),
                mentionByRoom: withoutRoomKeys(chatShell.mentionByRoom, normalizedRoomIds),
                badgesByRoom: withoutRoomKeys(chatShell.badgesByRoom, normalizedRoomIds)
            }
        }
    };
}

export function upsertConversationState(conversations, roomId, patch = {}) {
    const normalizedRoomId = normalizeId(roomId);
    if (!normalizedRoomId) {
        return conversations;
    }
    return ensureConversation(conversations || {}, normalizedRoomId, {
        ...patch,
        id: normalizedRoomId,
        roomId: normalizedRoomId,
        source: patch.source || 'client-v2-conversation-transport',
        owner: patch.owner || 'client-v2-conversation-transport'
    });
}

export function updateTypingState(conversations, dto, currentUserId = null) {
    const roomId = normalizeId(dto?.roomId);
    const userId = normalizeId(dto?.userId);
    if (!roomId || !userId || (currentUserId && currentUserId === userId)) {
        return conversations;
    }

    const typingByRoomId = {
        ...(conversations?.typingByRoomId || {})
    };
    const previousRows = Array.isArray(typingByRoomId[roomId])
        ? typingByRoomId[roomId]
        : [];
    const nextRows = previousRows.filter((entry) => normalizeId(entry?.userId) !== userId);

    if (dto.isTyping === true) {
        nextRows.push({
            roomId,
            userId,
            userDisplayName: dto.userDisplayName?.trim() || userId,
            isTyping: true,
            updatedAt: new Date().toISOString(),
            source: 'client-v2-conversation-event-owner',
            owner: 'client-v2-conversation-event-owner'
        });
    }

    if (nextRows.length > 0) {
        typingByRoomId[roomId] = nextRows;
    } else {
        delete typingByRoomId[roomId];
    }

    return ensureConversation({
        ...(conversations || {}),
        typingByRoomId
    }, roomId, {
        lastTypingEventAt: new Date().toISOString(),
        source: 'client-v2-conversation-event-owner',
        owner: 'client-v2-conversation-event-owner'
    });
}

export function getCurrentUserId(state) {
    const currentUserId = normalizeId(state?.session?.currentUserId);
    if (currentUserId) {
        return currentUserId;
    }

    const currentUserObjectId = normalizeId(state?.session?.currentUser?.id);
    if (currentUserObjectId) {
        return currentUserObjectId;
    }

    const currentUserObjectUserId = normalizeId(state?.session?.currentUser?.userId);
    if (currentUserObjectUserId) {
        return currentUserObjectUserId;
    }

    return normalizeId(state?.session?.clientId);
}

export function getUnreadCountFromState(state, roomId) {
    const normalizedRoomId = normalizeId(roomId);
    if (!normalizedRoomId) {
        return 0;
    }

    const shellCount = Number(state?.ui?.chatShell?.unreadByRoom?.[normalizedRoomId]);
    if (Number.isFinite(shellCount)) {
        return Math.max(0, shellCount);
    }

    const conversationCount = Number(state?.conversations?.byId?.[normalizedRoomId]?.unreadCount);
    return Number.isFinite(conversationCount) ? Math.max(0, conversationCount) : 0;
}

export function isConversationMlsReadinessBlocked(conversations, roomId) {
    const normalizedRoomId = normalizeId(roomId);
    if (!normalizedRoomId) {
        return false;
    }
    const conversation = conversations?.byId?.[normalizedRoomId] || null;
    return conversation?.encryptionMode === 'mls_v2' &&
        BLOCKED_MLS_READINESS_STATUSES.has(String(conversation?.mlsReadiness || ''));
}

// Security/protocol notices are ambient inline information, not unread-able
// messages: their synthetic ids (`security:<uuid>`) sort above every numeric
// message id and no mark-read covers them, so counting them creates immortal
// unread badges.
function isSystemNoticeRow(message) {
    return String(message?.type || '') === 'system';
}

export function countUnreadMessagesAfter(rows, messageId, currentUserId) {
    const normalizedMessageId = normalizeId(messageId);
    if (!normalizedMessageId) {
        return 0;
    }
    let count = 0;
    for (const message of iterateMessageList(rows)) {
        const rowId = normalizeId(message?.id);
        const rowUserId = normalizeId(message?.userId);
        if (rowId &&
            !isSystemNoticeRow(message) &&
            isGreaterMessageId(rowId, normalizedMessageId) &&
            !(currentUserId && rowUserId && rowUserId === currentUserId)) count++;
    }
    return count;
}

export function findFirstUnreadMessageId(rows, lastReadMessageId, currentUserId) {
    for (const message of sortConversationRows(messageListRows(rows))) {
        const messageId = normalizeId(message?.id);
        const userId = normalizeId(message?.userId);
        if (!messageId || isSystemNoticeRow(message)) {
            continue;
        }
        if (lastReadMessageId && !isGreaterMessageId(messageId, lastReadMessageId)) {
            continue;
        }
        if (currentUserId && userId && userId === currentUserId) {
            continue;
        }
        return messageId;
    }
    return null;
}

export function shouldKeepExistingReadState(previousConversation, readState) {
    const incomingAsOf = normalizeId(readState?.unreadCountAsOfMessageId);
    const existingAsOf = normalizeId(previousConversation?.unreadCountAsOfMessageId);
    const existingLastRead = normalizeId(previousConversation?.lastReadMessageId);
    return Boolean(
        (incomingAsOf && existingLastRead && isGreaterMessageId(existingLastRead, incomingAsOf)) ||
        (incomingAsOf && existingAsOf && isGreaterMessageId(existingAsOf, incomingAsOf))
    );
}

export function getMentionMessageIdForCurrentUser(state, dto) {
    const currentUserId = getCurrentUserId(state);
    const messageId = normalizeId(dto?.id);
    if (!currentUserId || !messageId || !Array.isArray(dto?.mentions)) {
        return null;
    }

    return dto.mentions.map(String).includes(String(currentUserId)) ? messageId : null;
}

export function shouldIncrementUnreadForChatMessage(state, payload, dto, previousByRoomId) {
    if (String(payload?.eventName || '') !== 'newChatMessage') {
        return false;
    }

    // Only live pushes increment: response-direction newChatMessage events are
    // requested backfill (history replay) the server already counts as unread.
    if (String(payload?.direction || '') !== 'push') {
        return false;
    }

    if (isSystemNoticeRow(dto)) {
        return false;
    }

    const roomId = normalizeId(dto?.roomId);
    const messageId = normalizeId(dto?.id);
    if (!roomId || !messageId || messageExists(previousByRoomId, roomId, messageId)) {
        return false;
    }

    const activeRoomId = normalizeId(state?.conversations?.activeRoomId);
    if (activeRoomId && activeRoomId === roomId) {
        return false;
    }

    const currentUserId = getCurrentUserId(state);
    const messageUserId = normalizeId(dto?.userId);
    return !(currentUserId && messageUserId && currentUserId === messageUserId);
}

export function isLocalReadStateEvent(state, payload, dto) {
    const eventName = String(payload?.eventName || '');
    if (eventName === 'messagesRead') {
        return String(payload?.direction || '') === 'response';
    }

    if (eventName !== 'messageReadUpdate') {
        return false;
    }

    const currentUserId = getCurrentUserId(state);
    const readByUserId = normalizeId(dto?.readByUserId);
    return Boolean(currentUserId && readByUserId && currentUserId === readByUserId);
}

export function applyChatShellUnreadState(ui = {}, roomId, count, options = {}) {
    const normalizedRoomId = normalizeId(roomId);
    if (!normalizedRoomId) {
        return ui;
    }

    const resolvedCount = Math.max(0, Number(count) || 0);
    const updatedAt = options.updatedAt || new Date().toISOString();
    const owner = options.owner || 'client-v2-conversation-event-owner';
    const source = options.source || 'client-v2-conversation-event-owner';
    const chatShell = ui.chatShell || {};
    const mentionByRoom = {
        ...(chatShell.mentionByRoom || {})
    };
    const mentionMessageId = normalizeId(options.mentionMessageId);

    if (options.clearMention === true) {
        delete mentionByRoom[normalizedRoomId];
    } else if (mentionMessageId) {
        mentionByRoom[normalizedRoomId] = {
            roomId: normalizedRoomId,
            messageId: mentionMessageId,
            owner,
            updatedAt
        };
    }

    const activeMentionMessageId = normalizeId(mentionByRoom[normalizedRoomId]?.messageId);
    const hasMention = Boolean(activeMentionMessageId);

    return {
        ...ui,
        chatShell: {
            ...chatShell,
            unreadByRoom: {
                ...(chatShell.unreadByRoom || {}),
                [normalizedRoomId]: resolvedCount
            },
            mentionByRoom,
            badgesByRoom: {
                ...(chatShell.badgesByRoom || {}),
                [normalizedRoomId]: {
                    roomId: normalizedRoomId,
                    count: resolvedCount,
                    hasMention,
                    mentionMessageId: activeMentionMessageId,
                    visible: resolvedCount > 0,
                    owner,
                    source,
                    updatedAt
                }
            }
        }
    };
}

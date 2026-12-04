import { conversationAccessDenial, isEncryptedConversationRoom } from './conversationsReducer.js';
import { clone, normalizeId, isGreaterMessageId, normalizeUnreadCount } from './internal.js';
import { MESSAGE_MUTATION_EVENTS, admitMessageMutation } from './orphanEventBuffer.js';
import {
    forumRoomExistsInState,
    ensureForumRoomShell,
    upsertForumRoom,
    upsertForumBoard,
    removeForumBoard,
    upsertForumThread,
    upsertForumMessages,
    upsertForumMessage,
    updateForumMessage,
    withForumRevision,
    removeForumThread,
    applyForumSnapshot,
    applyForumThreadRead,
    applyForumUnreadCounts
} from './forumReducer.js';
import {
    EMPTY_MESSAGE_LIST,
    upsertMessage,
    removePendingMessage,
    updateMessage,
    mergeConversationRows,
    materializeStoreMessage
} from './messagesReducer.js';
import {
    ensureConversation,
    adoptRoomChatPolicy,
    updateTypingState,
    getCurrentUserId,
    getUnreadCountFromState,
    isConversationMlsReadinessBlocked,
    countUnreadMessagesAfter,
    findFirstUnreadMessageId,
    shouldKeepExistingReadState,
    getMentionMessageIdForCurrentUser,
    shouldIncrementUnreadForChatMessage,
    isLocalReadStateEvent,
    applyChatShellUnreadState
} from './conversationsReducer.js';

export function getEventSummary(payload = {}) {
    return {
        source: 'client-v2-conversation-event-owner',
        eventName: payload.eventName || null,
        canonicalName: payload.canonicalName || null,
        direction: payload.direction || null,
        receivedAt: payload.receivedAt || new Date().toISOString()
    };
}

function buildMessagesMetadata(messages, payload = {}) {
    const mutationRevisionByRoomId = { ...(messages.mutationRevisionByRoomId || {}) };
    const mutationRoomId = normalizeId(payload.dto?.roomId);
    if (mutationRoomId && MESSAGE_MUTATION_EVENTS.has(String(payload.eventName || ''))) {
        mutationRevisionByRoomId[mutationRoomId] =
            Number(mutationRevisionByRoomId[mutationRoomId] || 0) + 1;
    }
    return {
        source: 'client-v2-conversation-event-owner',
        owner: 'client-v2-conversation-event-owner',
        revision: Number(messages.revision || 0) + 1,
        mutationRevisionByRoomId,
        acceptedEventCount: Number(messages.acceptedEventCount || 0) + 1,
        invalidEventCount: Number(messages.invalidEventCount || 0),
        lastEvent: getEventSummary(payload)
    };
}

function isKnownForumRoom(forums, conversations, roomId, dto) {
    if (forumRoomExistsInState(forums, roomId)) {
        return true;
    }
    if (conversations.byId?.[roomId]?.kind === 'forum') {
        return true;
    }
    return Boolean(normalizeId(dto.forumThreadId));
}

function isKnownChatRoom(updated, previousByRoomId, conversations, roomId) {
    if (updated.updated) {
        return true;
    }
    if (previousByRoomId[roomId]) {
        return true;
    }
    if (conversations.byId?.[roomId]?.kind === 'chat') {
        return true;
    }
    return conversations.byId?.[roomId]?.roomType === 'text';
}

export function applyAcceptedChatEvent(state, payload = {}) {
    const eventName = String(payload.eventName || '');
    const dto = payload.dto || {};
    const previousMessages = state.messages || {};
    const admissionRevision = Number(previousMessages.revision || 0) + 1;
    const previousByRoomId = previousMessages.byRoomId || {};
    let byRoomId = previousByRoomId;
    let pendingByRoomId = previousMessages.pendingByRoomId || {};
    let mutationIndexByRoomId = previousMessages.mutationIndexByRoomId;
    let conversations = state.conversations || {};
    let forums = state.forums || {};
    let ui = state.ui || {};
    let shouldBumpMessages = true;
    const eventSummary = getEventSummary(payload);
    const currentUserId = getCurrentUserId(state);

    if (MESSAGE_MUTATION_EVENTS.has(eventName)) {
        const roomId = normalizeId(dto.roomId);
        const mutationDomain = isEncryptedConversationRoom(state, roomId) ? 'chat' : 'forum';
        mutationIndexByRoomId = admitMessageMutation(
            mutationIndexByRoomId, roomId, dto.messageId, eventName, dto,
            admissionRevision, mutationDomain
        );
        const updated = updateMessage(byRoomId, roomId, dto.messageId, (message) => {
            const materialized = materializeStoreMessage(mutationIndexByRoomId, message, 'chat', currentUserId, null);
            mutationIndexByRoomId = materialized.mutationIndexByRoomId;
            return materialized.message;
        });
        byRoomId = updated.byRoomId;
        const forumUpdated = updateForumMessage(forums, roomId, dto.messageId, (message) => {
            const materialized = materializeStoreMessage(mutationIndexByRoomId, message, 'forum', currentUserId, null);
            mutationIndexByRoomId = materialized.mutationIndexByRoomId;
            return materialized.message;
        }, eventSummary);
        forums = forumUpdated.forums;
        const knownForum = isKnownForumRoom(forums, conversations, roomId, dto);
        const knownChat = isKnownChatRoom(updated, previousByRoomId, conversations, roomId);
        const unknownTerminal = !knownForum && !knownChat &&
            ['chatMessageDeleted', 'chatMessageDeletedForMe', 'chatMessageHidden'].includes(eventName);
        if (!forumUpdated.updated && (knownForum || unknownTerminal)) {
            forums = withForumRevision(forums, eventSummary);
        }
    }

    switch (eventName) {
        case 'conversations/mlsReadinessChanged': {
            const roomId = normalizeId(dto.roomId);
            if (!roomId) {
                throw new Error('[ClientV2] mlsReadinessChanged requires roomId');
            }
            conversations = ensureConversation(conversations, roomId, {
                mlsReadiness: String(dto.status || ''),
                mlsReadinessReason: dto.reason || null,
                mlsReadinessError: dto.error || null,
                mlsReadinessUpdatedAt: dto.updatedAt || eventSummary.receivedAt,
                source: dto.source || 'client-v2-conversation-navigation-owner',
                owner: dto.owner || 'client-v2-conversation-navigation-owner',
                lastEvent: eventSummary
            });
            shouldBumpMessages = false;
            break;
        }

        case 'getForumSnapshot': {
            const inserted = applyForumSnapshot(forums, dto, eventSummary, mutationIndexByRoomId, admissionRevision);
            forums = inserted.forums;
            mutationIndexByRoomId = inserted.mutationIndexByRoomId;
            break;
        }

        case 'forumRoomCreated': {
            const roomId = normalizeId(dto.roomId);
            if (!roomId || dto.roomType !== 'forum') {
                throw new Error('[ClientV2] ForumRoomDTO requires roomId and roomType=forum');
            }
            forums = upsertForumRoom(forums, roomId, {
                name: dto.name || null,
                maxFileSize: Number(dto.maxFileSize),
                peerCount: Number.isFinite(Number(dto.peerCount)) ? Number(dto.peerCount) : 0,
                peers: Array.isArray(dto.peers) ? clone(dto.peers) : []
            }, eventSummary, { allowCreate: true });
            conversations = ensureConversation(conversations, roomId, {
                title: dto.name || 'Forum',
                kind: 'forum',
                roomType: 'forum',
                lastEvent: eventSummary
            });
            shouldBumpMessages = false;
            break;
        }

        case 'forumBoardCreated':
        case 'forumBoardUpdated': {
            forums = ensureForumRoomShell(forums, dto.roomId, eventSummary);
            forums = upsertForumBoard(forums, dto, eventSummary);
            shouldBumpMessages = false;
            break;
        }

        case 'forumBoardDeleted': {
            // Idempotent for a room this client has not registered yet: there
            // is nothing to remove, and the eventual snapshot has no board.
            if (forumRoomExistsInState(forums, dto.roomId)) {
                forums = removeForumBoard(forums, dto, eventSummary);
            }
            shouldBumpMessages = false;
            break;
        }

        case 'forumThreadCreated': {
            forums = ensureForumRoomShell(forums, dto.thread?.roomId, eventSummary);
            const threadInserted = upsertForumThread(forums, dto.thread, eventSummary, mutationIndexByRoomId, admissionRevision);
            forums = threadInserted.forums;
            mutationIndexByRoomId = threadInserted.mutationIndexByRoomId;
            const inserted = upsertForumMessage(
                forums, dto.rootMessage, eventSummary, 'client-v2-forum-thread-created',
                mutationIndexByRoomId, currentUserId, admissionRevision
            );
            forums = inserted.forums;
            mutationIndexByRoomId = inserted.mutationIndexByRoomId;
            conversations = ensureConversation(conversations, dto.rootMessage?.roomId, {
                lastMessageId: normalizeId(dto.rootMessage?.messageId),
                lastMessageAt: dto.rootMessage?.createdAt || null,
                kind: 'forum',
                lastEvent: eventSummary
            });
            break;
        }

        case 'forumThreadUpdated': {
            forums = ensureForumRoomShell(forums, dto.roomId, eventSummary);
            const inserted = upsertForumThread(forums, dto, eventSummary, mutationIndexByRoomId, admissionRevision, 'mutation');
            forums = inserted.forums;
            mutationIndexByRoomId = inserted.mutationIndexByRoomId;
            break;
        }

        case 'forumThreadDeleted': {
            const removed = removeForumThread(forums, dto, eventSummary, mutationIndexByRoomId, admissionRevision);
            forums = removed.forums;
            mutationIndexByRoomId = removed.mutationIndexByRoomId;
            break;
        }

        case 'getForumThreadSnapshot': {
            const threadInserted = upsertForumThread(forums, dto.thread, eventSummary, mutationIndexByRoomId, admissionRevision, 'history');
            forums = threadInserted.forums;
            mutationIndexByRoomId = threadInserted.mutationIndexByRoomId;
            if (mutationIndexByRoomId[dto.thread.roomId]?.[dto.thread.threadId]?.forumThread?.protectedFields.disposition === 'hidden') {
                break;
            }
            forums = applyForumThreadRead(forums, {
                ...(dto.readState || {}),
                threadId: dto.thread?.threadId,
                roomId: dto.thread?.roomId
            }, eventSummary);
            const roomId = normalizeId(dto.thread?.roomId);
            if (roomId) {
                const inserted = upsertForumMessages(
                    forums,
                    roomId,
                    dto.thread?.threadId,
                    dto.messages,
                    eventSummary,
                    'client-v2-forum-thread-snapshot',
                    mutationIndexByRoomId,
                    currentUserId,
                    admissionRevision
                );
                forums = inserted.forums;
                mutationIndexByRoomId = inserted.mutationIndexByRoomId;
            } else {
                throw new Error('[ClientV2] ForumThreadSnapshotDTO requires thread.roomId');
            }
            break;
        }

        case 'getForumThreadHistoryPage': {
            const roomId = normalizeId(dto.roomId);
            const threadId = normalizeId(dto.threadId);
            if (roomId) {
                const inserted = upsertForumMessages(
                    forums,
                    roomId,
                    threadId,
                    dto.messages,
                    eventSummary,
                    'client-v2-forum-thread-history-page',
                    mutationIndexByRoomId,
                    currentUserId,
                    admissionRevision
                );
                forums = inserted.forums;
                mutationIndexByRoomId = inserted.mutationIndexByRoomId;
            } else {
                throw new Error('[ClientV2] ForumThreadHistoryPageDTO requires roomId');
            }
            break;
        }

        case 'forumReplyCreated': {
            forums = ensureForumRoomShell(forums, dto.thread?.roomId, eventSummary);
            const threadInserted = upsertForumThread(forums, dto.thread, eventSummary, mutationIndexByRoomId, admissionRevision);
            forums = threadInserted.forums;
            mutationIndexByRoomId = threadInserted.mutationIndexByRoomId;
            const inserted = upsertForumMessage(
                forums, dto.message, eventSummary, 'client-v2-forum-reply-created',
                mutationIndexByRoomId, currentUserId, admissionRevision
            );
            forums = inserted.forums;
            mutationIndexByRoomId = inserted.mutationIndexByRoomId;
            conversations = ensureConversation(conversations, dto.message?.roomId, {
                lastMessageId: normalizeId(dto.message?.messageId),
                lastMessageAt: dto.message?.createdAt || null,
                kind: 'forum',
                lastEvent: eventSummary
            });
            break;
        }

        case 'forumThreadRead': {
            // Read-state for a room this client has not registered yet has
            // nothing to anchor to; the forum snapshot carries read state.
            if (forumRoomExistsInState(forums, dto.roomId)) {
                forums = applyForumThreadRead(forums, dto, eventSummary);
            }
            shouldBumpMessages = false;
            break;
        }

        case 'getForumUnreadCounts': {
            forums = applyForumUnreadCounts(forums, dto, eventSummary);
            shouldBumpMessages = false;
            break;
        }

        case 'chatMessageSent':
        case 'newChatMessage': {
            const inserted = upsertMessage(byRoomId, dto, mutationIndexByRoomId, currentUserId, admissionRevision);
            byRoomId = inserted.byRoomId;
            mutationIndexByRoomId = inserted.mutationIndexByRoomId;
            pendingByRoomId = removePendingMessage(pendingByRoomId, dto.roomId, dto.clientEventId);
            conversations = ensureConversation(conversations, dto.roomId, {
                lastMessageId: normalizeId(dto.id),
                lastMessageAt: dto.createdAt || null,
                lastEvent: eventSummary
            });
            const message = inserted.message;
            if (message && !message.deletedAt && shouldIncrementUnreadForChatMessage(state, payload, dto, previousByRoomId)) {
                const roomId = normalizeId(dto.roomId);
                const messageId = normalizeId(dto.id);
                const nextUnreadCount = getUnreadCountFromState(state, roomId) + 1;
                const mentionMessageId = getMentionMessageIdForCurrentUser(state, message);
                const updatedAt = eventSummary.receivedAt || new Date().toISOString();
                const previousFirstUnreadMessageId = normalizeId(conversations?.byId?.[roomId]?.firstUnreadMessageId);
                const unreadPatch = {
                    unreadCount: nextUnreadCount,
                    firstUnreadMessageId: previousFirstUnreadMessageId || messageId,
                    unreadCountAsOfMessageId: messageId,
                    lastUnreadBadgeAt: updatedAt,
                    lastEvent: eventSummary,
                    source: 'client-v2-conversation-event-owner',
                    owner: 'client-v2-conversation-event-owner'
                };
                if (mentionMessageId) {
                    unreadPatch.hasMention = true;
                    unreadPatch.mentionMessageId = mentionMessageId;
                }
                conversations = ensureConversation(conversations, roomId, unreadPatch);
                ui = applyChatShellUnreadState(ui, roomId, nextUnreadCount, {
                    mentionMessageId,
                    updatedAt,
                    source: 'client-v2-conversation-event-owner',
                    owner: 'client-v2-conversation-event-owner'
                });
            }
            break;
        }

        case 'encryptedRoomConversationSnapshot': {
            const roomId = normalizeId(dto.roomId);
            if (roomId) {
                const owner = 'client-v2-conversation-snapshot';
                const next = { ...byRoomId };
                const merged = mergeConversationRows(next[roomId], dto.messages, roomId, owner, mutationIndexByRoomId, currentUserId, admissionRevision);
                next[roomId] = merged.rows;
                mutationIndexByRoomId = merged.mutationIndexByRoomId;
                byRoomId = next;
                const previousConversation = conversations?.byId?.[roomId] || {};
                // readState null = no read authority (cached snapshot): keep the
                // store's existing read state untouched.
                const hasReadStateAuthority = dto.readState !== null && dto.readState !== undefined;
                const readState = hasReadStateAuthority ? dto.readState : {};
                const incomingAsOf = normalizeId(readState.unreadCountAsOfMessageId);
                const keepExistingReadState = !hasReadStateAuthority ||
                    shouldKeepExistingReadState(previousConversation, readState);
                const resolvedLastReadMessageId = keepExistingReadState
                    ? normalizeId(previousConversation.lastReadMessageId)
                    : (
                        isGreaterMessageId(previousConversation.lastReadMessageId, readState.lastReadMessageId)
                            ? normalizeId(previousConversation.lastReadMessageId)
                            : normalizeId(readState.lastReadMessageId)
                    );
                const serverUnreadCount = normalizeUnreadCount(readState.unreadCount);
                const computedUnreadCount = keepExistingReadState
                    ? normalizeUnreadCount(previousConversation.unreadCount)
                    : serverUnreadCount + countUnreadMessagesAfter(next[roomId] ?? EMPTY_MESSAGE_LIST, incomingAsOf, currentUserId);
                // Snapshots never raise unread for the conversation the user is
                // viewing â€” same convention as live pushes
                // (shouldIncrementUnreadForChatMessage). A background preload or
                // history page can carry server read state computed before the
                // viewer's in-flight mark-read landed.
                const resolvedUnreadCount = normalizeId(state?.conversations?.activeRoomId) === roomId
                    ? Math.min(computedUnreadCount, normalizeUnreadCount(previousConversation.unreadCount))
                    : computedUnreadCount;
                const firstUnreadMessageId = resolvedUnreadCount > 0
                    ? findFirstUnreadMessageId(next[roomId] ?? EMPTY_MESSAGE_LIST, resolvedLastReadMessageId, currentUserId)
                    : null;
                conversations = ensureConversation(conversations, roomId, {
                    undecryptableHistoryEventCount: Number(dto.undecryptableHistoryEventCount || 0),
                    // Server-authoritative absolute room total â€” latest
                    // value wins, never accumulated across pages.
                    lastReadMessageId: resolvedLastReadMessageId,
                    unreadCount: resolvedUnreadCount,
                    unreadCountAsOfMessageId: keepExistingReadState
                        ? normalizeId(previousConversation.unreadCountAsOfMessageId)
                        : incomingAsOf,
                    firstUnreadMessageId,
                    page: dto.page || null,
                    historyLoaded: true,
                    snapshotLoaded: true,
                    historyFromServer: payload.historyFromServer === true,
                    snapshotLoadedAt: eventSummary.receivedAt,
                    snapshotLoadStatus: 'idle',
                    snapshotLoadStage: conversationAccessDenial(previousConversation) ? 'refused' : null,
                    snapshotLoadError: null,
                    snapshotLoadRefusal: conversationAccessDenial(previousConversation),
                    lastEvent: eventSummary
                });
                ui = applyChatShellUnreadState(ui, roomId, resolvedUnreadCount, {
                    clearMention: resolvedUnreadCount <= 0,
                    updatedAt: eventSummary.receivedAt,
                    source: owner,
                    owner
                });
            }
            break;
        }

        case 'encryptedRoomConversationHistoryPage': {
            const roomId = normalizeId(dto.roomId);
            if (roomId) {
                const owner = 'client-v2-conversation-history-page';
                const next = { ...byRoomId };
                const merged = mergeConversationRows(next[roomId], dto.messages, roomId, owner, mutationIndexByRoomId, currentUserId, admissionRevision);
                next[roomId] = merged.rows;
                mutationIndexByRoomId = merged.mutationIndexByRoomId;
                byRoomId = next;
                conversations = ensureConversation(conversations, roomId, {
                    page: dto.page || null,
                    historyLoaded: true,
                    historyFromServer: payload.historyFromServer === true && conversations.byId[roomId]?.historyFromServer === true,
                    historyPageLoadedAt: eventSummary.receivedAt,
                    undecryptableHistoryEventCount: Number(dto.undecryptableHistoryEventCount || 0),
                    lastEvent: eventSummary
                });
            }
            break;
        }

        case 'messageReadUpdate': {
            const roomId = normalizeId(dto.roomId);
            if (isConversationMlsReadinessBlocked(conversations, roomId)) {
                shouldBumpMessages = false;
                break;
            }
            const readByUserId = normalizeId(dto.readByUserId);
            const readPatch = {
                lastReadMessageId: normalizeId(dto.lastReadMessageId),
                lastReadAt: dto.readAt || null,
                lastEvent: eventSummary
            };
            if (readByUserId) {
                readPatch.lastReadByUserId = readByUserId;
                readPatch.lastReadByUserName = dto.readByUserName || null;
            }
            if (isLocalReadStateEvent(state, payload, dto)) {
                readPatch.unreadCount = normalizeUnreadCount(dto.unreadCount);
                conversations = ensureConversation(conversations, roomId, readPatch);
                ui = applyChatShellUnreadState(ui, roomId, readPatch.unreadCount, {
                    clearMention: true,
                    updatedAt: dto.readAt || eventSummary.receivedAt,
                    source: 'client-v2-conversation-event-owner',
                    owner: 'client-v2-conversation-event-owner'
                });
            } else {
                conversations = ensureConversation(conversations, roomId, readPatch);
            }
            shouldBumpMessages = false;
            break;
        }

        case 'messagesRead': {
            const roomId = normalizeId(dto.roomId);
            if (!isLocalReadStateEvent(state, payload, dto) &&
                isConversationMlsReadinessBlocked(conversations, roomId)) {
                shouldBumpMessages = false;
                break;
            }
            const previousConversation = conversations?.byId?.[roomId] || {};
            const responseLastReadId = normalizeId(dto.lastReadMessageId);
            if (isGreaterMessageId(previousConversation.lastReadMessageId, responseLastReadId)) {
                shouldBumpMessages = false;
                break;
            }
            const unreadCount = normalizeUnreadCount(dto.unreadCount);
            conversations = ensureConversation(conversations, roomId, {
                lastReadMessageId: responseLastReadId,
                lastReadAt: dto.readAt || null,
                unreadCount,
                lastEvent: eventSummary
            });
            ui = applyChatShellUnreadState(ui, roomId, unreadCount, {
                clearMention: true,
                updatedAt: dto.readAt || eventSummary.receivedAt,
                source: 'client-v2-conversation-event-owner',
                owner: 'client-v2-conversation-event-owner'
            });
            break;
        }

        case 'markConversationRead': {
            const roomId = normalizeId(dto.roomId);
            const previousConversation = conversations?.byId?.[roomId] || {};
            const currentUserId = getCurrentUserId(state);
            // The response's read state was computed server-side as of REQUEST
            // time; it must never clobber what happened since. lastRead is
            // monotonic, and the unread count is at least the number of rows
            // newer than the resolved lastRead already in the store â€” a live
            // push arriving between request and response stays unread.
            const responseLastReadId = normalizeId(dto.lastReadMessageId);
            const lastReadMessageId = isGreaterMessageId(previousConversation.lastReadMessageId, responseLastReadId)
                ? normalizeId(previousConversation.lastReadMessageId)
                : responseLastReadId;
            const unreadCount = Math.max(
                normalizeUnreadCount(dto.unreadCount),
                countUnreadMessagesAfter(byRoomId[roomId] ?? EMPTY_MESSAGE_LIST, lastReadMessageId, currentUserId)
            );
            conversations = ensureConversation(conversations, roomId, {
                lastReadMessageId,
                lastReadAt: dto.readAt || null,
                unreadCount,
                firstUnreadMessageId: unreadCount > 0
                    ? findFirstUnreadMessageId(byRoomId[roomId] ?? EMPTY_MESSAGE_LIST, lastReadMessageId, currentUserId)
                    : null,
                lastEvent: eventSummary
            });
            ui = applyChatShellUnreadState(ui, roomId, unreadCount, {
                clearMention: unreadCount <= 0,
                updatedAt: dto.readAt || eventSummary.receivedAt,
                source: 'client-v2-conversation-read',
                owner: 'client-v2-conversation-read'
            });
            break;
        }

        case 'userStartedTyping':
        case 'typingStarted':
        case 'userStoppedTyping':
        case 'typingStopped': {
            conversations = updateTypingState(conversations, dto, getCurrentUserId(state));
            shouldBumpMessages = false;
            break;
        }

        case 'roomChatPolicyChanged': {
            conversations = adoptRoomChatPolicy(conversations, normalizeId(dto.roomId), dto);
            shouldBumpMessages = false;
            break;
        }

        default:
            break;
    }

    if (!shouldBumpMessages) {
        return {
            ...state,
            conversations,
            forums,
            ui,
            ...(mutationIndexByRoomId !== previousMessages.mutationIndexByRoomId
                ? { messages: { ...previousMessages, mutationIndexByRoomId } }
                : {})
        };
    }
    return {
        ...state,
        conversations,
        forums,
        ui,
        messages: {
            ...previousMessages,
            ...buildMessagesMetadata(previousMessages, payload),
            byRoomId,
            pendingByRoomId,
            mutationIndexByRoomId,
        }
    };
}

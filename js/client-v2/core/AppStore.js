import { createInitialAppState, createRemoteState } from './createInitialAppState.js';
import { ROOM_MEMBER_REMOVED_CODE, CONVERSATION_ACCESS_DENIED_CODE } from '../../../shared/e2eeDeliveryContract.mjs';
import { ROOM_CLASSIFICATION_REFUSED_CODE } from '../shared/preconditionErrorCodes.js';
import { describeSendFailure } from '../shared/commandResultCopy.js';
import {
    normalizeError,
    assertActionShape,
    normalizeId
} from './appStore/internal.js';
import { mergeOwnedSlice, isRuntimeSyncPayload } from './appStore/runtimeMediaReducer.js';
import { projectForumDirectoryRooms, withoutForumRooms } from './appStore/forumReducer.js';
import {
    normalizeReplyQuote,
    upsertMessage,
    EMPTY_MESSAGE_LIST,
    isMessageList,
    messageListRows,
    removePendingMessage,
} from './appStore/messagesReducer.js';
import {
    resolveConversationUpsertRoomId,
    resolveConversationTransportSource,
    resolveConversationTransportOwner,
    ensureConversation,
    adoptRoomChatPolicy,
    markRoomChatPoliciesUnconfirmed,
    getCurrentUserId,
    preserveClientV2ConversationState,
    clearConversationRoomLocalState,
    denyConversationAccess,
    conversationAccessDenial,
    upsertConversationState,
    applyChatShellUnreadState
} from './appStore/conversationsReducer.js';
import { applyAcceptedChatEvent, getEventSummary } from './appStore/chatEventApplicator.js';
import { applyUserProfileUpdateToMessages } from './appStore/userProfileProjection.js';

function resolveSoundboardOwner(payload, previous) {
    if (payload.owner) {
        return payload.owner;
    }
    if (previous.owner) {
        return previous.owner;
    }
    return 'client-v2-owned-soundboard-service-and-panel';
}

function resolveSoundboardSource(payload, previous) {
    if (payload.source) {
        return payload.source;
    }
    if (previous.source) {
        return previous.source;
    }
    return 'client-v2-owned-soundboard-service-and-panel';
}


function reduceState(state, action) {
    switch (action.type) {
        case 'bootstrap/started': {
            return {
                ...state,
                bootstrap: {
                    ...state.bootstrap,
                    status: 'bootstrapping',
                    ready: false,
                    startedAt: action.payload?.startedAt || Date.now(),
                    completedAt: null,
                    error: null
                }
            };
        }

        case 'bootstrap/completed': {
            const payload = action.payload || {};
            const bootstrap = payload.bootstrap || {};

            return {
                ...state,
                ...payload,
                bootstrap: {
                    ...state.bootstrap,
                    ...bootstrap,
                    status: 'ready',
                    ready: true,
                    completedAt: bootstrap.completedAt || Date.now(),
                    error: null
                }
            };
        }

        case 'bootstrap/failed': {
            const error = normalizeError(action.payload?.error);
            return {
                ...state,
                bootstrap: {
                    ...state.bootstrap,
                    status: 'failed',
                    ready: false,
                    completedAt: Date.now(),
                    error
                },
                diagnostics: {
                    ...state.diagnostics,
                    fatalError: error
                }
            };
        }

        case 'chatShell/searchUpdated': {
            const payload = action.payload || {};
            const roomId = normalizeId(payload.roomId);
            if (!roomId) throw new TypeError('chatShell/searchUpdated requires roomId');
            const chatShell = state.ui.chatShell;
            const searchByRoomId = { ...chatShell.searchByRoomId };
            const query = String(payload.query || '');
            const regex = payload.regex === true;
            if (!query && !regex) delete searchByRoomId[roomId];
            else searchByRoomId[roomId] = {
                query, regex,
                error: payload.error || null,
                source: payload.source || 'client-v2-conversation-shell-owner',
                owner: payload.owner || 'client-v2-conversation-shell-owner',
                updatedAt: payload.updatedAt || new Date().toISOString()
            };
            return {
                ...state,
                ui: { ...state.ui, chatShell: { ...chatShell, searchByRoomId } }
            };
        }

        case 'chatShell/renderingUpdated': {
            const payload = action.payload || {};
            const chatShell = state.ui?.chatShell || {};
            return {
                ...state,
                ui: {
                    ...state.ui,
                    chatShell: {
                        ...chatShell,
                        rendering: {
                            roomId: normalizeId(payload.roomId),
                            filteredMessageCount: Number(payload.filteredMessageCount || 0),
                            totalMessageCount: Number(payload.totalMessageCount || 0),
                            emptyFallbackVisible: payload.emptyFallbackVisible === true,
                            source: payload.source || 'client-v2-conversation-renderer',
                            owner: payload.owner || 'client-v2-conversation-renderer',
                            updatedAt: payload.updatedAt || new Date().toISOString()
                        }
                    }
                }
            };
        }

        case 'chatShell/replyQuoteChanged': {
            const payload = action.payload || {};
            const chatShell = state.ui?.chatShell || {};
            const replyQuote = payload.clear === true ? null : normalizeReplyQuote(payload.replyQuote ?? null);
            return {
                ...state,
                ui: {
                    ...state.ui,
                    chatShell: {
                        ...chatShell,
                        replyQuote
                    }
                }
            };
        }

        case 'chatShell/unreadBadgeUpdated': {
            const payload = action.payload || {};
            const roomId = normalizeId(payload.roomId);
            if (!roomId) {
                return state;
            }
            const chatShell = state.ui?.chatShell || {};
            const count = Number.isFinite(Number(payload.count)) ? Number(payload.count) : 0;
            const mentionByRoom = {
                ...(chatShell.mentionByRoom || {})
            };
            const mentionMessageId = count > 0 ? normalizeId(payload.mentionMessageId) : null;
            if (mentionMessageId) {
                mentionByRoom[roomId] = {
                    roomId,
                    messageId: mentionMessageId,
                    owner: payload.owner || 'client-v2-conversation-navigation-owner',
                    updatedAt: payload.updatedAt || new Date().toISOString()
                };
            } else {
                delete mentionByRoom[roomId];
            }
            return {
                ...state,
                conversations: ensureConversation(state.conversations || {}, roomId, {
                    unreadCount: count,
                    source: payload.source || 'client-v2-conversation-navigation-owner',
                    owner: payload.owner || 'client-v2-conversation-navigation-owner',
                    lastUnreadBadgeAt: payload.updatedAt || new Date().toISOString()
                }),
                ui: {
                    ...state.ui,
                    chatShell: {
                        ...chatShell,
                        unreadByRoom: {
                            ...(chatShell.unreadByRoom || {}),
                            [roomId]: count
                        },
                        mentionByRoom,
                        badgesByRoom: {
                            ...(chatShell.badgesByRoom || {}),
                            [roomId]: {
                                roomId,
                                count,
                                hasMention: count > 0 && payload.hasMention === true,
                                mentionMessageId,
                                visible: count > 0,
                                owner: payload.owner || 'client-v2-conversation-navigation-owner',
                                updatedAt: payload.updatedAt || new Date().toISOString()
                            }
                        }
                    }
                }
            };
        }

        case 'chatShell/mentionUpdated': {
            const payload = action.payload || {};
            const roomId = normalizeId(payload.roomId);
            if (!roomId) {
                return state;
            }
            const chatShell = state.ui?.chatShell || {};
            const mentionByRoom = {
                ...(chatShell.mentionByRoom || {})
            };
            const messageId = normalizeId(payload.messageId);
            if (payload.clear === true || !messageId) {
                delete mentionByRoom[roomId];
            } else {
                mentionByRoom[roomId] = {
                    roomId,
                    messageId,
                    owner: payload.owner || 'client-v2-conversation-navigation-owner',
                    updatedAt: payload.updatedAt || new Date().toISOString()
                };
            }
            return {
                ...state,
                conversations: ensureConversation(state.conversations || {}, roomId, {
                    hasMention: payload.clear === true ? false : Boolean(messageId),
                    mentionMessageId: payload.clear === true ? null : messageId,
                    source: payload.source || 'client-v2-conversation-navigation-owner',
                    owner: payload.owner || 'client-v2-conversation-navigation-owner'
                }),
                ui: {
                    ...state.ui,
                    chatShell: {
                        ...chatShell,
                        mentionByRoom
                    }
                }
            };
        }

        case 'chatShell/diagnosticsUpdated': {
            const payload = action.payload || {};
            const chatShell = state.ui?.chatShell || {};
            return {
                ...state,
                ui: {
                    ...state.ui,
                    chatShell: {
                        ...chatShell,
                        diagnostics: {
                            ...(chatShell.diagnostics || {}),
                            ...payload,
                            source: payload.source || 'client-v2-conversation-shell-owner',
                            owner: payload.owner || 'client-v2-conversation-shell-owner',
                            updatedAt: payload.updatedAt || new Date().toISOString()
                        }
                    }
                }
            };
        }

        case 'chatShell/navigationDiagnosticsUpdated': {
            const payload = action.payload || {};
            const chatShell = state.ui?.chatShell || {};
            return {
                ...state,
                ui: {
                    ...state.ui,
                    chatShell: {
                        ...chatShell,
                        navigationDiagnostics: {
                            ...(chatShell.navigationDiagnostics || {}),
                            ...payload,
                            source: payload.source || 'client-v2-conversation-navigation-owner',
                            owner: payload.owner || 'client-v2-conversation-navigation-owner',
                            updatedAt: payload.updatedAt || new Date().toISOString()
                        }
                    }
                }
            };
        }

        case 'messages/userProfileUpdated': {
            return applyUserProfileUpdateToMessages(state, action.payload || {});
        }

        case 'messages/outboxProjected': {
            const { roomId, rows } = action.payload;
            if (!normalizeId(roomId) || !Array.isArray(rows) || rows.some(row => row.roomId !== roomId || row.outboxOperation !== true)) throw new TypeError('Invalid outbox projection');
            const previous = state.messages.pendingByRoomId[roomId] ?? [];
            const previousOutbox = previous.filter(row => row.outboxOperation === true);
            if (previousOutbox.length === rows.length && previousOutbox.every((row, index) => JSON.stringify(row) === JSON.stringify(rows[index]))) return state;
            const pendingByRoomId = { ...state.messages.pendingByRoomId, [roomId]: [...previous.filter(row => row.outboxOperation !== true), ...rows] };
            return { ...state, messages: { ...state.messages, pendingByRoomId, revision: state.messages.revision + 1 } };
        }

        case 'messages/pendingRestored': {
            const { roomId, rows } = action.payload;
            if (!normalizeId(roomId) || !Array.isArray(rows)) {
                throw new Error('[ClientV2] messages/pendingRestored requires roomId and rows');
            }
            const pendingByRoomId = { ...state.messages.pendingByRoomId };
            const pending = pendingByRoomId[roomId] ?? [];
            const accepted = state.messages.byRoomId[roomId] ?? EMPTY_MESSAGE_LIST;
            const known = new Set(messageListRows(accepted).map(row => row.clientEventId));
            const restored = rows.filter(row => {
                if (row.roomId !== roomId || !normalizeId(row.clientEventId) || !['sending', 'failed', 'indeterminate'].includes(row.sendStatus)) {
                    throw new Error('[ClientV2] messages/pendingRestored requires unresolved custody rows');
                }
                if (known.has(row.clientEventId)) return false;
                known.add(row.clientEventId);
                return true;
            });
            if (restored.length === 0) return state;
            pendingByRoomId[roomId] = [...pending.filter(row => !restored.some(value => value.clientEventId === row.clientEventId)), ...restored];
            return { ...state, messages: { ...state.messages, pendingByRoomId, revision: state.messages.revision + 1 } };
        }

        case 'messages/pendingAdded': {
            const pending = action.payload || {};
            const roomId = normalizeId(pending.roomId);
            const clientEventId = normalizeId(pending.clientEventId);
            if (!roomId || !clientEventId) {
                throw new Error('[ClientV2] messages/pendingAdded requires roomId and clientEventId');
            }
            const previousMessages = state.messages || {};
            const pendingByRoomId = { ...(previousMessages.pendingByRoomId || {}) };
            const rows = Array.isArray(pendingByRoomId[roomId]) ? pendingByRoomId[roomId] : [];
            if (rows.some((row) => normalizeId(row?.clientEventId) === clientEventId)) {
                throw new Error(`[ClientV2] messages/pendingAdded duplicate clientEventId ${clientEventId}`);
            }
            pendingByRoomId[roomId] = [...rows, pending];
            return {
                ...state,
                messages: {
                    ...previousMessages,
                    pendingByRoomId,
                    revision: Number(previousMessages.revision || 0) + 1
                }
            };
        }

        case 'messages/pendingIndeterminate':
        case 'messages/pendingFailed': {
            const payload = action.payload || {};
            const roomId = normalizeId(payload.roomId);
            const clientEventId = normalizeId(payload.clientEventId);
            if (!roomId || !clientEventId) {
                throw new Error('[ClientV2] messages/pendingFailed requires roomId and clientEventId');
            }
            const previousMessages = state.messages || {};
            const rows = previousMessages.pendingByRoomId?.[roomId];
            if (!Array.isArray(rows) || !rows.some((row) => normalizeId(row?.clientEventId) === clientEventId)) {
                return state;
            }
            const pendingByRoomId = { ...(previousMessages.pendingByRoomId || {}) };
            pendingByRoomId[roomId] = rows.map((row) => (
                normalizeId(row?.clientEventId) === clientEventId
                    ? {
                        ...row,
                        sendUnconfirmed: action.type === 'messages/pendingIndeterminate' || row.sendUnconfirmed === true,
                        sendStatus: action.type === 'messages/pendingIndeterminate' || row.sendUnconfirmed === true ? 'indeterminate' : 'failed',
                        sendError: action.type === 'messages/pendingIndeterminate' ? null : {
                            ...describeSendFailure(payload.error),
                            code: payload.error?.code ?? null
                        }
                    }
                    : row
            ));
            return {
                ...state,
                messages: {
                    ...previousMessages,
                    pendingByRoomId,
                    revision: Number(previousMessages.revision || 0) + 1
                }
            };
        }

        case 'messages/pendingRetryStarted': {
            const payload = action.payload || {};
            const roomId = normalizeId(payload.roomId);
            const clientEventId = normalizeId(payload.clientEventId);
            if (!roomId || !clientEventId) {
                throw new Error('[ClientV2] messages/pendingRetryStarted requires roomId and clientEventId');
            }
            const previousMessages = state.messages || {};
            const rows = previousMessages.pendingByRoomId?.[roomId];
            if (!Array.isArray(rows) || !rows.some((row) => normalizeId(row?.clientEventId) === clientEventId)) {
                return state;
            }
            const pendingByRoomId = { ...(previousMessages.pendingByRoomId || {}) };
            pendingByRoomId[roomId] = rows.map((row) => (
                normalizeId(row?.clientEventId) === clientEventId
                    ? {
                        ...row,
                        sendStatus: 'sending',
                        sendError: null
                    }
                    : row
            ));
            return {
                ...state,
                messages: {
                    ...previousMessages,
                    pendingByRoomId,
                    revision: Number(previousMessages.revision || 0) + 1
                }
            };
        }

        case 'messages/pendingDiscarded': {
            const payload = action.payload || {};
            const roomId = normalizeId(payload.roomId);
            const clientEventId = normalizeId(payload.clientEventId);
            if (!roomId || !clientEventId) {
                throw new Error('[ClientV2] messages/pendingDiscarded requires roomId and clientEventId');
            }
            const previousMessages = state.messages || {};
            const rows = previousMessages.pendingByRoomId?.[roomId];
            if (!Array.isArray(rows) || !rows.some((row) => normalizeId(row?.clientEventId) === clientEventId)) {
                return state;
            }
            const pending = rows.find(row => normalizeId(row?.clientEventId) === clientEventId);
            if (pending.outboxDiscardable !== true) {
                throw new Error('[ClientV2] messages/pendingDiscarded cannot discard delivery-unconfirmed custody');
            }
            const pendingByRoomId = { ...(previousMessages.pendingByRoomId || {}) };
            const remaining = rows.filter((row) => normalizeId(row?.clientEventId) !== clientEventId);
            if (remaining.length > 0) {
                pendingByRoomId[roomId] = remaining;
            } else {
                delete pendingByRoomId[roomId];
            }
            return {
                ...state,
                messages: {
                    ...previousMessages,
                    pendingByRoomId,
                    revision: Number(previousMessages.revision || 0) + 1
                }
            };
        }

        case 'serverProfiles/synced': {
            return {
                ...state,
                serverProfiles: {
                    ...state.serverProfiles,
                    ...(action.payload || {})
                }
            };
        }

        case 'preferences/synced': {
            const payload = action.payload || {};
            return {
                ...state,
                preferences: {
                    ...state.preferences,
                    ...payload
                },
                mediaDevices: {
                    ...state.mediaDevices,
                    selectedAudioInputId: payload.audioInputId ?? state.mediaDevices.selectedAudioInputId,
                    selectedAudioOutputId: payload.audioOutputId ?? state.mediaDevices.selectedAudioOutputId
                }
            };
        }

        case 'notifications/synced': {
            return {
                ...state,
                notifications: {
                    ...state.notifications,
                    ...(action.payload || {})
                }
            };
        }

        case 'userVolumes/synced': {
            return {
                ...state,
                userVolumes: {
                    ...state.userVolumes,
                    ...(action.payload || {})
                }
            };
        }

        case 'messages/synced': {
            const payload = action.payload || {};
            if (payload.byRoomId && Object.values(payload.byRoomId).some(rows => !isMessageList(rows))) {
                throw new TypeError('[ClientV2] messages/synced requires message lists');
            }
            return {
                ...state,
                messages: {
                    ...state.messages,
                    ...payload
                }
            };
        }

        case 'conversations/roomStateRetiredForRuntimeReset': {
            const roomId = normalizeId(action.payload?.roomId);
            if (!roomId) {
                throw new Error('[ClientV2] conversations/roomStateRetiredForRuntimeReset requires roomId');
            }
            const cleared = clearConversationRoomLocalState(state, [roomId]);
            const previous = cleared.conversations.byId?.[roomId];
            return {
                ...state,
                ...cleared,
                forums: {
                    ...cleared.forums,
                    activeRoomId: state.forums.activeRoomId
                },
                messages: {
                    ...cleared.messages,
                    pendingByRoomId: state.messages.pendingByRoomId
                },
                conversations: previous ? {
                    ...cleared.conversations,
                    byId: {
                        ...cleared.conversations.byId,
                        [roomId]: {
                            ...previous,
                            page: null,
                            historyLoaded: false,
                            historyFromServer: false,
                            historyPageLoadedAt: null,
                            snapshotLoaded: false,
                            snapshotLoadedAt: null,
                            snapshotLoadStatus: 'idle',
                            snapshotLoadStage: null,
                            snapshotLoadError: null,
                            snapshotLoadRefusal: null,
                            undecryptableHistoryEventCount: 0,
                            lastReadMessageId: null,
                            lastReadAt: null,
                            lastReadByUserId: null,
                            lastReadByUserName: null,
                            unreadCount: 0,
                            unreadCountAsOfMessageId: null,
                            firstUnreadMessageId: null,
                            hasMention: false,
                            mentionMessageId: null,
                            lastUnreadBadgeAt: null,
                            lastEvent: null
                        }
                    }
                } : cleared.conversations
            };
        }

        case 'chat/inboundEventAccepted': {
            const remoteGeneration = action.payload?.remoteGeneration;
            if (
                remoteGeneration !== undefined
                && remoteGeneration !== state.bootstrap.remoteResetCount
            ) {
                return state;
            }
            const baseMessageMutationRevision = action.payload?.baseMessageMutationRevision;
            const mutationRoomId = normalizeId(action.payload?.dto?.roomId);
            if (
                baseMessageMutationRevision !== undefined
                && mutationRoomId
                && baseMessageMutationRevision !== Number(
                    state.messages?.mutationRevisionByRoomId?.[mutationRoomId] || 0
                )
            ) {
                return state;
            }
            const baseForumsRevision = action.payload?.baseForumsRevision;
            if (
                baseForumsRevision !== undefined
                && baseForumsRevision !== Number(state.forums?.revision || 0)
            ) {
                return state;
            }
            return applyAcceptedChatEvent(state, action.payload || {});
        }

        case 'messages/committed': {
            const payload = action.payload || {};
            if (
                payload.remoteGeneration !== undefined
                && payload.remoteGeneration !== state.bootstrap.remoteResetCount
            ) {
                return state;
            }
            const dto = payload.dto || null;
            const roomId = normalizeId(dto?.roomId);
            const clientEventId = normalizeId(dto?.clientEventId || payload.clientEventId);
            if (!roomId || !clientEventId || !dto) {
                throw new Error('[ClientV2] messages/committed requires dto.roomId and clientEventId');
            }
            const previousMessages = state.messages || {};
            const previousByRoomId = previousMessages.byRoomId || {};
            const inserted = upsertMessage(
                previousByRoomId, dto, previousMessages.mutationIndexByRoomId,
                getCurrentUserId(state), Number(previousMessages.revision || 0) + 1
            );
            const byRoomId = inserted.byRoomId;
            const pendingByRoomId = removePendingMessage(previousMessages.pendingByRoomId || {}, roomId, clientEventId);
            return {
                ...state,
                conversations: ensureConversation(state.conversations || {}, roomId, {
                    lastMessageId: normalizeId(dto.id),
                    lastMessageAt: dto.createdAt || null,
                    lastEvent: {
                        source: 'client-v2-conversation-event-owner',
                        eventName: 'messages/committed',
                        canonicalName: null,
                        direction: null,
                        receivedAt: payload.receivedAt || new Date().toISOString()
                    }
                }),
                messages: {
                    ...previousMessages,
                    byRoomId,
                    pendingByRoomId,
                    mutationIndexByRoomId: inserted.mutationIndexByRoomId,
                    revision: Number(previousMessages.revision || 0) + 1
                }
            };
        }

        case 'chat/inboundEventRejected': {
            const payload = action.payload || {};
            const previousMessages = state.messages || {};
            return {
                ...state,
                messages: {
                    ...previousMessages,
                    source: 'client-v2-conversation-event-owner',
                    owner: 'client-v2-conversation-event-owner',
                    invalidEventCount: Number(previousMessages.invalidEventCount || 0) + 1,
                    lastEvent: {
                        ...getEventSummary(payload),
                        rejected: true,
                        reason: payload.reason || 'unknown',
                        errors: Array.isArray(payload.errors) ? [...payload.errors] : []
                    }
                }
            };
        }

        case 'users/synced': {
            const payload = action.payload || {};
            const previous = state.users || {};
            const preserveClientV2PresenceSource = String(previous.owner || '').startsWith('client-v2-') &&
                isRuntimeSyncPayload(payload) &&
                previous.lastPresenceRefresh;
            return {
                ...state,
                users: {
                    ...previous,
                    ...payload,
                    ...(preserveClientV2PresenceSource
                        ? {
                            source: previous.source,
                            owner: previous.owner,
                            lastPresenceRefresh: previous.lastPresenceRefresh
                        }
                        : {})
                }
            };
        }

        case 'forum/privacyObserved': {
            const privacy = action.payload.status;
            if (JSON.stringify(state.forums.privacy) === JSON.stringify(privacy)) return state;
            return { ...state, forums: { ...state.forums, privacy } };
        }

        case 'forum/admissionDecided': {
            const { roomId, refusal } = action.payload;
            if (!roomId) return state;
            const previous = state.forums.admissionByRoomId?.[roomId];
            if (previous?.code === refusal?.code && Boolean(previous) === Boolean(refusal)) return state;
            const forums = { ...state.forums, admissionByRoomId: { ...state.forums.admissionByRoomId, [roomId]: refusal } };
            return { ...state, forums: refusal?.code === ROOM_CLASSIFICATION_REFUSED_CODE ? withoutForumRooms(forums, [roomId]) : forums };
        }

        case 'directory/synced': {
            const payload = action.payload || {};
            const directory = { ...state.directory, ...payload };
            const nonForumRoomIds = [
                ...directory.rooms.filter((room) => room.roomType !== 'forum').map((room) => room.roomId),
                ...directory.classificationRefusedRooms.map((room) => room.roomId)
            ].filter((roomId) => Object.hasOwn(state.forums.byRoomId ?? {}, roomId));
            const admissionByRoomId = { ...state.forums.admissionByRoomId };
            for (const roomId of [
                ...directory.rooms.filter(room => room.roomType !== 'forum').map(room => room.roomId),
                ...directory.classificationRefusedRooms.map(room => room.roomId)
            ]) admissionByRoomId[roomId] = Object.freeze({ outcome: 'refused', code: ROOM_CLASSIFICATION_REFUSED_CODE, roomId });
            const projected = projectForumDirectoryRooms({ ...state.forums, admissionByRoomId }, payload.rooms);
            return {
                ...state,
                directory,
                forums: nonForumRoomIds.length === 0 ? projected : withoutForumRooms(projected, nonForumRoomIds)
            };
        }

        case 'conversations/synced': {
            const payload = action.payload || {};
            const previous = state.conversations || {};
            const isCompleteDirectorySnapshot = payload.directoryComplete === true;
            const payloadById = payload.byId && typeof payload.byId === 'object'
                ? payload.byId
                : {};
            const previousById = previous.byId && typeof previous.byId === 'object'
                ? previous.byId
                : {};
            const directoryRoomIds = new Set(
                (Array.isArray(state.directory?.rooms) ? state.directory.rooms : [])
                    .map((room) => normalizeId(room?.roomId))
                    .filter(Boolean)
            );
            const byId = {};
            const removedClientV2RoomIds = new Set();
            const removedRoomsById = new Map((state.directory.removedRooms ?? []).map(room => [room.roomId, room]));
            const classificationRefusedById = new Map(state.directory.classificationRefusedRooms
                .filter((room) => room.pinned.roomType === 'text')
                .map((room) => [room.roomId, room]));

            for (const [roomId, conversation] of Object.entries(payloadById)) {
                const previousConversation = previousById[roomId] || null;
                byId[roomId] = preserveClientV2ConversationState(conversation, previousConversation);
                if (isCompleteDirectorySnapshot && directoryRoomIds.has(roomId)) {
                    byId[roomId].encryptionMode = conversation.encryptionMode;
                }
                if (isCompleteDirectorySnapshot && !directoryRoomIds.has(roomId)
                    && (String(previousConversation?.owner ?? '').startsWith('client-v2-')
                        || String(previousConversation?.source ?? '').startsWith('client-v2-'))) {
                    removedClientV2RoomIds.add(roomId);
                }
            }

            for (const [roomId, conversation] of Object.entries(previousById)) {
                if (byId[roomId]) {
                    continue;
                }
                if (!isCompleteDirectorySnapshot) {
                    byId[roomId] = conversation;
                    continue;
                }
                const owner = String(conversation?.owner || '');
                const source = String(conversation?.source || '');
                if (owner.startsWith('client-v2-') || source.startsWith('client-v2-') || removedRoomsById.has(roomId)
                    || classificationRefusedById.has(roomId)) {
                    if (!directoryRoomIds.has(roomId)) removedClientV2RoomIds.add(roomId);
                    byId[roomId] = conversation;
                }
            }

            if (isCompleteDirectorySnapshot) {
                for (const [roomId, conversation] of Object.entries(byId)) {
                    if (!directoryRoomIds.has(roomId)) continue;
                    byId[roomId] = { ...conversation, localHistoryOnly: false };
                    if (conversationAccessDenial(conversation)) {
                        Object.assign(byId[roomId], {
                            mlsReadiness: 'sync_pending',
                            mlsReadinessReason: null,
                            mlsReadinessError: null,
                            snapshotLoadRefusal: null,
                            snapshotLoadStage: null
                        });
                    }
                }
                for (const [roomId, removedRoom] of removedRoomsById) {
                    if (!byId[roomId]) {
                        byId[roomId] = {
                            id: roomId, roomId, title: removedRoom.name, kind: 'chat', encryptionMode: null,
                            source: 'client-v2-local-history', owner: 'client-v2-conversation-history-owner'
                        };
                    }
                    removedClientV2RoomIds.add(roomId);
                }
                for (const [roomId, refused] of classificationRefusedById) {
                    const kept = byId[roomId] ?? {
                        id: roomId, roomId, title: refused.name, kind: 'chat',
                        source: 'client-v2-room-classification-pin', owner: 'client-v2-room-classification-pin'
                    };
                    byId[roomId] = {
                        ...kept,
                        kind: kept.kind === 'forum' ? 'chat' : kept.kind,
                        roomType: refused.pinned.roomType,
                        encryptionMode: refused.pinned.encryptionMode
                    };
                    removedClientV2RoomIds.add(roomId);
                }
            }

            const order = [];
            for (const roomId of [
                ...(Array.isArray(payload.order) ? payload.order : []),
                ...(Array.isArray(previous.order) ? previous.order : []),
                ...removedClientV2RoomIds
            ]) {
                const normalizedRoomId = normalizeId(roomId);
                if (normalizedRoomId && byId[normalizedRoomId] && !order.includes(normalizedRoomId)) {
                    order.push(normalizedRoomId);
                }
            }

            const payloadActiveRoomId = normalizeId(payload.activeRoomId);
            const previousActiveRoomId = normalizeId(previous.activeRoomId);
            const activeRoomId = previousActiveRoomId && byId[previousActiveRoomId]
                ? previousActiveRoomId
                : (payloadActiveRoomId && byId[payloadActiveRoomId]
                    ? payloadActiveRoomId
                    : null);
            let retained = { ...state, conversations: { ...previous, ...payload, byId, order, activeRoomId } };
            for (const roomId of removedClientV2RoomIds) {
                const removedRoom = removedRoomsById.get(roomId);
                if (removedRoom && retained.conversations.byId[roomId].title !== removedRoom.name) {
                    retained.conversations.byId[roomId] = { ...retained.conversations.byId[roomId], title: removedRoom.name };
                }
                const deniedCode = removedRoom ? ROOM_MEMBER_REMOVED_CODE : CONVERSATION_ACCESS_DENIED_CODE;
                retained = denyConversationAccess(retained, roomId,
                    classificationRefusedById.has(roomId) ? ROOM_CLASSIFICATION_REFUSED_CODE : deniedCode);
            }

            const nextConversations = retained.conversations;
            if (retained.ui === state.ui
                && Object.keys(nextConversations.byId).length === Object.keys(previousById).length
                && Object.entries(nextConversations.byId).every(([roomId, conversation]) => conversation === previousById[roomId])
                && nextConversations.order.length === (previous.order?.length ?? 0)
                && nextConversations.order.every((roomId, index) => roomId === previous.order[index])
                && Object.keys(nextConversations).length === Object.keys(previous).length
                && Object.keys(nextConversations).every(key => ['byId', 'order'].includes(key) || nextConversations[key] === previous[key])) return state;
            return retained;
        }

        case 'conversations/chatPermissionsResolved': {
            const roomId = normalizeId(action.payload?.roomId);
            if (!roomId) throw new Error('[ClientV2] chat permissions require roomId');
            const { permissions } = action.payload;
            if (typeof permissions?.canDeleteOwn !== 'boolean' || typeof permissions?.canDeleteAny !== 'boolean') throw new TypeError('[ClientV2] chat permissions require delete booleans');
            const conversations = ensureConversation(state.conversations || {}, roomId, { chatPermissions: { canDeleteOwn: permissions.canDeleteOwn, canDeleteAny: permissions.canDeleteAny } });
            return { ...state, conversations: adoptRoomChatPolicy(conversations, roomId, permissions) };
        }

        case 'conversations/chatPolicyUnconfirmed': {
            return { ...state, conversations: markRoomChatPoliciesUnconfirmed(state.conversations) };
        }

        case 'conversations/accessDenied': {
            return denyConversationAccess(state, normalizeId(action.payload?.roomId));
        }

        case 'conversations/upserted': {
            const payload = action.payload || {};
            const roomId = resolveConversationUpsertRoomId(payload);
            return {
                ...state,
                conversations: upsertConversationState(state.conversations, roomId, payload)
            };
        }

        case 'conversations/mlsReadinessChanged': {
            if (conversationAccessDenial(state.conversations?.byId?.[action.payload?.roomId])) return state;
            const payload = action.payload || {};
            const roomId = normalizeId(payload.roomId);
            if (!roomId) {
                return state;
            }
            return {
                ...state,
                conversations: ensureConversation(state.conversations, roomId, {
                    mlsReadiness: String(payload.status || ''),
                    mlsReadinessReason: payload.reason || null,
                    mlsReadinessError: payload.error || null,
                    mlsReadinessUpdatedAt: payload.updatedAt || new Date().toISOString(),
                    source: payload.source || 'client-v2-conversation-navigation-owner',
                    owner: payload.owner || 'client-v2-conversation-navigation-owner'
                })
            };
        }

        case 'conversations/activeChanged': {
            const payload = action.payload || {};
            const roomId = normalizeId(payload.roomId);
            if (!roomId) {
                return {
                    ...state,
                    conversations: {
                        ...state.conversations,
                        activeRoomId: null
                    }
                };
            }
            const conversations = upsertConversationState(state.conversations, roomId, payload.conversation || payload);
            return {
                ...state,
                conversations: {
                    ...conversations,
                    activeRoomId: roomId,
                    source: 'client-v2-conversation-transport'
                },
                ui: state.ui
            };
        }

        case 'conversations/retainedHistoryDrainChanged': {
            const { roomId, status, code } = action.payload;
            if (typeof roomId !== 'string' || !roomId || !['draining', 'pending', 'complete'].includes(status)
                || (code !== null && typeof code !== 'string')) throw new TypeError('Invalid retained history drain state');
            return {
                ...state,
                conversations: ensureConversation(state.conversations, roomId, { retainedHistoryDrain: { status, code } })
            };
        }

        case 'conversations/snapshotLoadStateChanged': {
            if (conversationAccessDenial({ snapshotLoadRefusal: action.payload?.refusal })) {
                return denyConversationAccess(state, normalizeId(action.payload.roomId));
            }
            if (conversationAccessDenial(state.conversations?.byId?.[action.payload?.roomId])) return state;
            const payload = action.payload || {};
            const roomId = normalizeId(payload.roomId);
            const status = String(payload.status || '');
            if (!roomId || !['loading', 'failed', 'idle'].includes(status)) {
                throw new Error('[ClientV2] conversations/snapshotLoadStateChanged requires roomId and a valid status');
            }
            return {
                ...state,
                conversations: ensureConversation(state.conversations || {}, roomId, {
                    snapshotLoadStatus: status,
                    snapshotLoadStage: payload.stage || null,
                    snapshotLoadError: payload.error || null,
                    snapshotLoadRefusal: payload.refusal || null
                })
            };
        }

        case 'conversations/unreadCountsRefreshed': {
            const counts = action.payload?.counts && typeof action.payload.counts === 'object'
                ? action.payload.counts
                : {};
            let conversations = state.conversations || {};
            let ui = state.ui || {};
            for (const [roomId, count] of Object.entries(counts)) {
                const normalizedRoomId = normalizeId(roomId);
                if (!normalizedRoomId) {
                    continue;
                }
                // No mlsReadiness gate here: unlike live read-state pushes,
                // this refresh IS the server-authoritative count. A boot-time
                // refresh often lands while background preloads hold rooms in
                // sync_pending; dropping those entries loses the only unread
                // signal a warm relaunch gets.
                const serverCount = Number.isFinite(Number(count)) ? Number(count) : 0;
                const resolvedCount = serverCount;
                conversations = ensureConversation(conversations, normalizedRoomId, {
                    unreadCount: resolvedCount,
                    source: resolveConversationTransportSource(action.payload),
                    owner: resolveConversationTransportOwner(action.payload),
                    lastUnreadRefreshAt: new Date().toISOString()
                });
                // The server count is authoritative: the badge UI must follow it
                // unconditionally so the two unread representations stay coherent.
                ui = applyChatShellUnreadState(ui, normalizedRoomId, resolvedCount, {
                    clearMention: resolvedCount <= 0,
                    source: resolveConversationTransportSource(action.payload),
                    owner: resolveConversationTransportOwner(action.payload)
                });
            }
            return {
                ...state,
                conversations: {
                    ...conversations,
                    source: resolveConversationTransportSource(action.payload),
                    owner: resolveConversationTransportOwner(action.payload)
                },
                ui
            };
        }

        case 'voice/synced': {
            return {
                ...state,
                voice: mergeOwnedSlice(state.voice, action.payload, 'runtime-sync:voice-engine-telemetry')
            };
        }

        case 'conversationCalls/synced': {
            const payload = action.payload || {};
            if (payload.owner !== 'client-v2-realtime-media-event-owner') {
                throw new Error('[ClientV2] conversationCalls/synced requires the realtime media event owner');
            }
            return {
                ...state,
                conversationCalls: {
                    ...(state.conversationCalls || {}),
                    ...payload
                }
            };
        }

        case 'screenShares/synced': {
            return {
                ...state,
                screenShares: mergeOwnedSlice(state.screenShares, action.payload, 'runtime-sync:screen-share-engine-telemetry')
            };
        }

        case 'soundboard/synced': {
            const payload = action.payload || {};
            const previous = state.soundboard || {};
            return {
                ...state,
                soundboard: {
                    ...previous,
                    ...payload,
                    soundsById: payload.soundsById && typeof payload.soundsById === 'object'
                        ? payload.soundsById
                        : (previous.soundsById || {}),
                    soundIds: Array.isArray(payload.soundIds)
                        ? [...payload.soundIds]
                        : (Array.isArray(previous.soundIds) ? previous.soundIds : []),
                    owner: resolveSoundboardOwner(payload, previous),
                    source: resolveSoundboardSource(payload, previous)
                }
            };
        }

        case 'session/updated': {
            return {
                ...state,
                session: mergeOwnedSlice(state.session, action.payload, 'runtime-sync:session-engine-telemetry')
            };
        }

        case 'remote/reset': {
            const remoteState = createRemoteState();
            const reason = String(action.payload?.reason || 'remote/reset');
            return {
                ...state,
                ...remoteState,
                ui: {
                    ...state.ui,
                    chatShell: {
                        ...state.ui.chatShell,
                        // Unread/badge state is derived from the remote session;
                        // it must not survive logout or a profile switch.
                        searchByRoomId: {},
                        unreadByRoom: {},
                        mentionByRoom: {},
                        badgesByRoom: {}
                    }
                },
                session: {
                    ...state.session,
                    connectionStatus: 'disconnected',
                    lastError: null,
                    owner: 'client-v2-session-service',
                    source: 'client-v2-session-service'
                },
                bootstrap: {
                    ...state.bootstrap,
                    remoteResetCount: state.bootstrap.remoteResetCount + 1
                },
                diagnostics: {
                    ...state.diagnostics,
                    warnings: [...state.diagnostics.warnings, reason]
                }
            };
        }

        default:
            return state;
    }
}

export class AppStore {
    constructor(options = {}) {
        this.state = options.initialState || createInitialAppState();
        this.listeners = new Set();
        this.selectorListeners = new Set();
    }

    getState() {
        return this.state;
    }

    dispatch(action) {
        assertActionShape(action);

        const previousState = this.state;
        const nextState = reduceState(previousState, action);
        if (nextState === previousState) {
            return action;
        }

        this.state = nextState;
        this.#emit(previousState, action);
        return action;
    }

    subscribe(listener) {
        if (typeof listener !== 'function') {
            throw new Error('[ClientV2] AppStore.subscribe requires a function listener');
        }

        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    subscribeSelector(selector, listener, equalityFn = Object.is) {
        if (typeof selector !== 'function') {
            throw new Error('[ClientV2] AppStore.subscribeSelector requires a selector function');
        }

        if (typeof listener !== 'function') {
            throw new Error('[ClientV2] AppStore.subscribeSelector requires a listener function');
        }

        const subscription = {
            selector,
            listener,
            equalityFn: typeof equalityFn === 'function' ? equalityFn : Object.is,
            lastValue: selector(this.state)
        };

        this.selectorListeners.add(subscription);
        return () => {
            this.selectorListeners.delete(subscription);
        };
    }

    #emit(previousState, action) {
        for (const listener of this.listeners) {
            listener(this.state, previousState, action);
        }

        for (const subscription of this.selectorListeners) {
            const nextValue = subscription.selector(this.state);
            if (subscription.equalityFn(subscription.lastValue, nextValue)) {
                continue;
            }

            const previousValue = subscription.lastValue;
            subscription.lastValue = nextValue;
            subscription.listener(nextValue, previousValue, action);
        }
    }
}

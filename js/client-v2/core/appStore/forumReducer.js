import { materializeStoreMessage } from './messagesReducer.js';
import { admitForumThreadMutation, materializeMessageMutations } from './orphanEventBuffer.js';
import {
    normalizeId,
    clone,
    hasOwn,
    compareMessageIds,
    normalizeUnreadCount,
    withoutRoomKeys
} from './internal.js';

function createEmptyForumRoom(roomId) {
    return {
        roomId,
        boardsById: {},
        boardIds: [],
        threadsByBoardId: {},
        threadIdsByBoardId: {},
        messagesByThreadId: {},
        readStateByThreadId: {},
        unreadThreads: 0,
        unreadMessages: 0,
        source: 'client-v2-forum-event-owner',
        owner: 'client-v2-forum-event-owner',
        lastEvent: null
    };
}

function compareForumBoards(left, right) {
    const leftSort = Number(left?.sortOrder);
    const rightSort = Number(right?.sortOrder);
    const resolvedLeftSort = Number.isFinite(leftSort) ? leftSort : 0;
    const resolvedRightSort = Number.isFinite(rightSort) ? rightSort : 0;
    if (resolvedLeftSort !== resolvedRightSort) {
        return resolvedLeftSort - resolvedRightSort;
    }
    return String(left?.name || '').localeCompare(String(right?.name || ''), undefined, {
        numeric: true,
        sensitivity: 'base'
    });
}

function getForumThreadSortTime(thread) {
    const sortTime = new Date(thread?.updatedAt).getTime();
    return Number.isFinite(sortTime) ? sortTime : 0;
}

function compareForumThreads(left, right) {
    if (left?.pinned === true && right?.pinned !== true) {
        return -1;
    }
    if (right?.pinned === true && left?.pinned !== true) {
        return 1;
    }
    const leftTime = getForumThreadSortTime(left);
    const rightTime = getForumThreadSortTime(right);
    if (leftTime !== rightTime) {
        return rightTime - leftTime;
    }
    return compareMessageIds(right?.threadId, left?.threadId);
}

function resolveForumRoomLastEvent(eventSummary, previous) {
    if (eventSummary !== null && eventSummary !== undefined) {
        return eventSummary;
    }
    if (previous?.lastEvent !== undefined) {
        return previous.lastEvent;
    }
    return null;
}

export function withForumRevision(forums, eventSummary, patch = {}) {
    return {
        ...(forums || {}),
        ...patch,
        revision: Number(forums?.revision || 0) + 1,
        source: 'client-v2-forum-event-owner',
        owner: 'client-v2-forum-event-owner',
        lastEvent: eventSummary
    };
}

function getExistingForumRoom(forums, roomId, operation) {
    const normalizedRoomId = normalizeId(roomId);
    const room = normalizedRoomId ? forums?.byRoomId?.[normalizedRoomId] || null : null;
    if (!room) {
        throw new Error(`[ClientV2] ${operation} requires existing forum room state for roomId ${normalizedRoomId || '(missing)'}`);
    }
    return room;
}

export function forumRoomExistsInState(forums, roomId) {
    const normalizedRoomId = normalizeId(roomId);
    return Boolean(normalizedRoomId && forums?.byRoomId?.[normalizedRoomId]);
}

// Cross-client forum pushes can arrive before this client's directory refresh
// registers the new forum room (the board/thread fan-out is immediate; room
// discovery rides the slower room-list refresh). The server only routes forum
// events for rooms that exist, so additive pushes register the shell instead
// of throwing; the refresh and forum snapshot fill in the rest.
export function ensureForumRoomShell(forums, roomId, eventSummary) {
    const normalizedRoomId = normalizeId(roomId);
    if (!normalizedRoomId || forums?.byRoomId?.[normalizedRoomId]) {
        return forums;
    }
    return upsertForumRoom(forums, normalizedRoomId, {}, eventSummary, { allowCreate: true });
}

export function upsertForumRoom(forums, roomId, patch = {}, eventSummary = null, options = {}) {
    const normalizedRoomId = normalizeId(roomId);
    if (!normalizedRoomId) {
        throw new Error('[ClientV2] Forum room state update requires roomId');
    }
    const byRoomId = {
        ...(forums?.byRoomId || {})
    };
    let previous = byRoomId[normalizedRoomId] || null;
    if (!previous && options.allowCreate === true) {
        previous = createEmptyForumRoom(normalizedRoomId);
    }
    if (!previous) {
        throw new Error(`[ClientV2] Forum room state does not exist for roomId ${normalizedRoomId}`);
    }
    byRoomId[normalizedRoomId] = {
        ...previous,
        ...patch,
        roomId: normalizedRoomId,
        source: 'client-v2-forum-event-owner',
        owner: 'client-v2-forum-event-owner',
        lastEvent: resolveForumRoomLastEvent(eventSummary, previous)
    };
    return withForumRevision(forums, eventSummary, {
        byRoomId,
        activeRoomId: forums?.activeRoomId || normalizedRoomId
    });
}

function normalizeForumDirectoryRoom(room) {
    if (!room || typeof room !== 'object') {
        return null;
    }
    if (room.roomType !== 'forum') {
        return null;
    }
    const roomId = normalizeId(room.roomId);
    const name = String(room.name || '').trim();
    if (!roomId || !name) {
        throw new Error('[ClientV2] Directory forum room requires roomId and name');
    }
    return {
        roomId,
        name,
        maxFileSize: Number.isSafeInteger(Number(room.maxFileSize)) && Number(room.maxFileSize) > 0
            ? Number(room.maxFileSize)
            : null,
        peerCount: Number.isFinite(Number(room.peerCount)) ? Number(room.peerCount) : 0,
        peers: Array.isArray(room.peers) ? clone(room.peers) : []
    };
}

function forumDirectoryPatchChanged(previous, patch) {
    if (!previous) {
        return true;
    }
    if (previous.name !== patch.name) {
        return true;
    }
    if (previous.maxFileSize !== patch.maxFileSize) {
        return true;
    }
    if (Number(previous.peerCount ?? 0) !== patch.peerCount) {
        return true;
    }
    return JSON.stringify(previous.peers ?? []) !== JSON.stringify(patch.peers ?? []);
}

export function withoutForumRooms(forums, roomIds) {
    return {
        ...forums,
        byRoomId: withoutRoomKeys(forums.byRoomId, roomIds),
        activeRoomId: roomIds.includes(normalizeId(forums.activeRoomId))
            ? null
            : forums.activeRoomId,
        activeBoardIdByRoomId: withoutRoomKeys(forums.activeBoardIdByRoomId, roomIds),
        activeThreadIdByRoomId: withoutRoomKeys(forums.activeThreadIdByRoomId, roomIds),
        unreadByRoomId: withoutRoomKeys(forums.unreadByRoomId, roomIds),
        revision: Number(forums.revision || 0) + 1
    };
}

export function projectForumDirectoryRooms(forums, rooms) {
    if (!Array.isArray(rooms)) {
        return forums;
    }
    let nextForums = forums;
    for (const room of rooms) {
        const forumRoom = normalizeForumDirectoryRoom(room);
        if (!forumRoom) {
            continue;
        }
        const previous = nextForums?.byRoomId?.[forumRoom.roomId] || null;
        if (!forumDirectoryPatchChanged(previous, forumRoom)) {
            continue;
        }
        nextForums = upsertForumRoom(nextForums, forumRoom.roomId, {
            name: forumRoom.name,
            maxFileSize: forumRoom.maxFileSize,
            peerCount: forumRoom.peerCount,
            peers: forumRoom.peers
        }, null, { allowCreate: true });
    }
    return nextForums;
}

export function upsertForumBoard(forums, board, eventSummary = null) {
    const roomId = normalizeId(board?.roomId);
    const boardId = normalizeId(board?.boardId);
    if (!roomId || !boardId) {
        throw new Error('[ClientV2] ForumBoardDTO requires boardId and roomId');
    }
    const room = getExistingForumRoom(forums, roomId, 'upsertForumBoard');
    const boardsById = {
        ...(room.boardsById || {}),
        [boardId]: {
            ...(room.boardsById?.[boardId] || {}),
            ...clone(board),
            boardId,
            roomId
        }
    };
    const boardIds = Object.values(boardsById)
        .sort(compareForumBoards)
        .map((entry) => normalizeId(entry.boardId))
        .filter(Boolean);
    return upsertForumRoom(forums, roomId, {
        boardsById,
        boardIds
    }, eventSummary);
}

export function removeForumBoard(forums, dto, eventSummary = null) {
    const roomId = normalizeId(dto?.roomId);
    const boardId = normalizeId(dto?.boardId);
    if (!roomId || !boardId) {
        throw new Error('[ClientV2] ForumBoardDeletedDTO requires boardId and roomId');
    }
    const room = getExistingForumRoom(forums, roomId, 'removeForumBoard');
    const removedThreadIds = Object.keys(room.threadsByBoardId?.[boardId] || {});
    const boardsById = { ...(room.boardsById || {}) };
    delete boardsById[boardId];
    const threadsByBoardId = { ...(room.threadsByBoardId || {}) };
    const threadIdsByBoardId = { ...(room.threadIdsByBoardId || {}) };
    delete threadsByBoardId[boardId];
    delete threadIdsByBoardId[boardId];
    return upsertForumRoom(forums, roomId, {
        boardsById,
        boardIds: (Array.isArray(room.boardIds) ? room.boardIds : []).filter((id) => id !== boardId),
        threadsByBoardId,
        threadIdsByBoardId,
        ...pruneForumThreadState(room, removedThreadIds)
    }, eventSummary);
}

function materializeForumThread(index, thread, admissionRevision, mode) {
    const fields = mode === 'base'
        ? ['updatedAt', 'lastMessageId', 'replyCount']
        : ['title', 'pinned', 'locked', 'updatedAt', 'lastMessageId', 'replyCount'];
    const patch = Object.fromEntries(fields
        .filter((field) => hasOwn(thread, field)).map((field) => [field, clone(thread[field])]));
    const admitted = mode === 'mutation' || mode === 'delete'
        ? admitForumThreadMutation(index, thread.roomId, thread.threadId,
            mode === 'delete' ? 'forumThreadDeleted' : 'forumThreadUpdated', patch, admissionRevision)
        : index;
    const protection = (mode === 'history' || mode === 'base') && thread.updatedAt ? {
        order: { classRank: 1, admissionRevision },
        protectedFields: { patch, disposition: null }
    } : null;
    return materializeMessageMutations(
        admitted, thread.roomId, thread.threadId, thread, protection,
        (row, eventName, dto) => eventName === 'forumThreadDeleted'
            ? { message: null, patch: {}, disposition: 'hidden' }
            : { message: { ...row, ...clone(dto) }, patch: dto, disposition: null },
        false, 'forumThread'
    );
}

export function upsertForumThread(forums, thread, eventSummary, mutationIndexByRoomId, admissionRevision, mode = 'base') {
    const roomId = normalizeId(thread?.roomId);
    const boardId = normalizeId(thread?.boardId);
    const threadId = normalizeId(thread?.threadId);
    if (!roomId || !boardId || !threadId) {
        throw new Error('[ClientV2] ForumThreadDTO requires threadId, boardId, and roomId');
    }
    const room = getExistingForumRoom(forums, roomId, 'upsertForumThread');
    const previousBoardThreads = room.threadsByBoardId?.[boardId] || {};
    const materialized = materializeForumThread(mutationIndexByRoomId, thread, admissionRevision, mode);
    if (!materialized.message) {
        return { forums: withForumRevision(forums, eventSummary), mutationIndexByRoomId: materialized.mutationIndexByRoomId };
    }
    const threadsByBoardId = {
        ...(room.threadsByBoardId || {}),
        [boardId]: {
            ...previousBoardThreads,
            [threadId]: {
                ...(previousBoardThreads[threadId] || {}),
                ...clone(materialized.message),
                threadId,
                boardId,
                roomId
            }
        }
    };
    const threadIdsByBoardId = {
        ...(room.threadIdsByBoardId || {}),
        [boardId]: Object.values(threadsByBoardId[boardId])
            .sort(compareForumThreads)
            .map((entry) => normalizeId(entry.threadId))
            .filter(Boolean)
    };
    return {
        forums: upsertForumRoom(forums, roomId, { threadsByBoardId, threadIdsByBoardId }, eventSummary),
        mutationIndexByRoomId: materialized.mutationIndexByRoomId
    };
}

function normalizeForumMessageForState(message, owner) {
    const forbiddenFields = ['id', 'forumThreadId', 'message', 'userId', 'userDisplayName', 'replyToId'];
    const forbidden = forbiddenFields.filter((field) => hasOwn(message, field));
    if (forbidden.length > 0) {
        throw new Error(`[ClientV2] ForumMessageDTO contains forbidden chat alias fields: ${forbidden.join(', ')}`);
    }

    const messageId = normalizeId(message?.messageId);
    const roomId = normalizeId(message?.roomId);
    const threadId = normalizeId(message?.threadId);
    if (!messageId || !roomId || !threadId || typeof message?.content !== 'string') {
        throw new Error('[ClientV2] ForumMessageDTO requires messageId, roomId, threadId, and content');
    }

    return {
        ...clone(message),
        messageId,
        roomId,
        threadId,
        source: owner,
        owner
    };
}

function sortForumMessages(rows) {
    return [...(Array.isArray(rows) ? rows : [])].sort((left, right) => {
        const leftTime = new Date(left?.createdAt).getTime();
        const rightTime = new Date(right?.createdAt).getTime();
        if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
            return leftTime - rightTime;
        }
        return compareMessageIds(left?.messageId, right?.messageId);
    });
}

function mergeForumMessageRows(previousRows, incomingRows, roomId, threadId, owner, mutationIndexByRoomId, currentUserId, admissionRevision, reconcileCollections) {
    let index = mutationIndexByRoomId;
    const normalizedRoomId = normalizeId(roomId);
    const normalizedThreadId = normalizeId(threadId);
    if (!normalizedRoomId || !normalizedThreadId) {
        throw new Error('[ClientV2] Forum message merge requires roomId and threadId');
    }

    const byId = new Map();
    for (const row of Array.isArray(previousRows) ? previousRows : []) {
        const normalizedRow = normalizeForumMessageForState(row, owner);
        const messageId = normalizeId(normalizedRow.messageId);
        if (normalizeId(normalizedRow.roomId) !== normalizedRoomId || normalizeId(normalizedRow.threadId) !== normalizedThreadId) {
            throw new Error('[ClientV2] Stored ForumMessageDTO roomId/threadId does not match its forum state key');
        }
        byId.set(messageId, normalizedRow);
    }

    for (const row of Array.isArray(incomingRows) ? incomingRows : []) {
        const normalizedRow = normalizeForumMessageForState(row, owner);
        const messageId = normalizeId(normalizedRow.messageId);
        if (normalizeId(normalizedRow.roomId) !== normalizedRoomId || normalizeId(normalizedRow.threadId) !== normalizedThreadId) {
            throw new Error('[ClientV2] Incoming ForumMessageDTO roomId/threadId does not match selected forum thread');
        }
        const materialized = materializeStoreMessage(index, {
            ...(byId.get(messageId) || {}),
            ...normalizedRow,
            source: owner,
            owner
        }, 'forum', currentUserId, admissionRevision, reconcileCollections);
        index = materialized.mutationIndexByRoomId;
        if (materialized.message) {
            byId.set(messageId, normalizeForumMessageForState(materialized.message, owner));
        } else {
            byId.delete(messageId);
        }
    }

    return { rows: sortForumMessages(Array.from(byId.values())), mutationIndexByRoomId: index };
}

export function upsertForumMessages(forums, roomId, threadId, messages, eventSummary, owner, mutationIndexByRoomId, currentUserId, admissionRevision, reconcileCollections = true) {
    const normalizedRoomId = normalizeId(roomId);
    const normalizedThreadId = normalizeId(threadId);
    if (!normalizedRoomId || !normalizedThreadId) {
        throw new Error('[ClientV2] Forum message state requires roomId and threadId');
    }
    if (mutationIndexByRoomId[normalizedRoomId]?.[normalizedThreadId]?.forumThread?.protectedFields.disposition === 'hidden') {
        return { forums: withForumRevision(forums, eventSummary), mutationIndexByRoomId };
    }
    const room = getExistingForumRoom(forums, normalizedRoomId, 'upsertForumMessages');
    const merged = mergeForumMessageRows(
        room.messagesByThreadId?.[normalizedThreadId], messages, normalizedRoomId,
        normalizedThreadId, owner, mutationIndexByRoomId, currentUserId, admissionRevision, reconcileCollections
    );
    const messagesByThreadId = {
        ...(room.messagesByThreadId || {}),
        [normalizedThreadId]: merged.rows
    };
    return {
        forums: upsertForumRoom(forums, normalizedRoomId, { messagesByThreadId }, eventSummary),
        mutationIndexByRoomId: merged.mutationIndexByRoomId
    };
}

export function upsertForumMessage(forums, message, eventSummary, owner, mutationIndexByRoomId, currentUserId, admissionRevision) {
    const normalizedMessage = normalizeForumMessageForState(message, owner);
    return upsertForumMessages(
        forums,
        normalizedMessage.roomId,
        normalizedMessage.threadId,
        [normalizedMessage],
        eventSummary,
        owner,
        mutationIndexByRoomId,
        currentUserId,
        admissionRevision,
        false
    );
}

export function updateForumMessage(forums, roomId, messageId, updater, eventSummary) {
    const normalizedRoomId = normalizeId(roomId);
    const normalizedMessageId = normalizeId(messageId);
    if (!normalizedRoomId || !normalizedMessageId) {
        throw new Error('[ClientV2] updateForumMessage requires roomId and messageId');
    }

    const room = forums?.byRoomId?.[normalizedRoomId] || null;
    if (!room) {
        return { forums, updated: false };
    }

    const messagesByThreadId = { ...(room.messagesByThreadId || {}) };
    for (const [threadId, rows] of Object.entries(messagesByThreadId)) {
        const nextRows = Array.isArray(rows) ? [...rows] : [];
        const index = nextRows.findIndex((row) => normalizeId(row?.messageId) === normalizedMessageId);
        if (index < 0) {
            continue;
        }

        const nextMessage = updater(nextRows[index]);
        if (!nextMessage) {
            nextRows.splice(index, 1);
        } else {
            nextRows[index] = normalizeForumMessageForState({
                ...nextMessage,
                messageId: normalizedMessageId,
                roomId: normalizedRoomId,
                threadId
            }, 'client-v2-conversation-event-owner');
        }
        messagesByThreadId[threadId] = sortForumMessages(nextRows);
        return {
            forums: upsertForumRoom(forums, normalizedRoomId, { messagesByThreadId }, eventSummary),
            updated: true
        };
    }

    return { forums, updated: false };
}

function pruneForumThreadState(room, removedThreadIds) {
    const removed = new Set((Array.isArray(removedThreadIds) ? removedThreadIds : []).map(normalizeId).filter(Boolean));
    const messagesByThreadId = { ...(room.messagesByThreadId || {}) };
    const readStateByThreadId = { ...(room.readStateByThreadId || {}) };
    for (const threadId of removed) {
        delete messagesByThreadId[threadId];
        delete readStateByThreadId[threadId];
    }
    const unreadThreadRows = (Array.isArray(room.unreadThreadRows) ? room.unreadThreadRows : [])
        .filter((row) => !removed.has(normalizeId(row?.threadId)));
    return {
        messagesByThreadId,
        readStateByThreadId,
        unreadThreadRows,
        unreadThreads: unreadThreadRows.filter((row) => normalizeUnreadCount(row?.unreadCount) > 0).length,
        unreadMessages: unreadThreadRows.reduce(
            (total, row) => total + normalizeUnreadCount(row?.unreadCount),
            0
        )
    };
}

export function removeForumThread(forums, dto, eventSummary, mutationIndexByRoomId, admissionRevision) {
    const roomId = normalizeId(dto?.roomId);
    const boardId = normalizeId(dto?.boardId);
    const threadId = normalizeId(dto?.threadId);
    if (!roomId || !boardId || !threadId) {
        throw new Error('[ClientV2] ForumThreadDeletedDTO requires threadId, boardId, and roomId');
    }
    const materialized = materializeForumThread(mutationIndexByRoomId, dto, admissionRevision, 'delete');
    const room = forums.byRoomId[roomId];
    if (!room) {
        return { forums: withForumRevision(forums, eventSummary), mutationIndexByRoomId: materialized.mutationIndexByRoomId };
    }
    const boardThreads = { ...(room.threadsByBoardId?.[boardId] || {}) };
    delete boardThreads[threadId];
    const threadsByBoardId = {
        ...(room.threadsByBoardId || {}),
        [boardId]: boardThreads
    };
    const threadIdsByBoardId = {
        ...(room.threadIdsByBoardId || {}),
        [boardId]: (Array.isArray(room.threadIdsByBoardId?.[boardId]) ? room.threadIdsByBoardId[boardId] : [])
            .filter((id) => id !== threadId)
    };
    return {
        forums: upsertForumRoom(forums, roomId, {
            threadsByBoardId,
            threadIdsByBoardId,
            ...pruneForumThreadState(room, [threadId])
        }, eventSummary),
        mutationIndexByRoomId: materialized.mutationIndexByRoomId
    };
}

export function applyForumSnapshot(forums, dto, eventSummary, mutationIndexByRoomId, admissionRevision) {
    let index = mutationIndexByRoomId;
    const roomId = normalizeId(dto?.roomId);
    if (!roomId) {
        throw new Error('[ClientV2] ForumSnapshotDTO requires roomId');
    }
    let nextForums = upsertForumRoom(forums, roomId, {}, eventSummary, { allowCreate: true });
    const boards = Array.isArray(dto.boards) ? dto.boards : [];
    const boardsById = {};
    for (const board of boards) {
        const boardId = normalizeId(board?.boardId);
        if (!boardId || normalizeId(board?.roomId) !== roomId) {
            throw new Error('[ClientV2] ForumSnapshotDTO board rows require boardId and matching roomId');
        }
        boardsById[boardId] = {
            ...clone(board),
            boardId,
            roomId
        };
    }
    const threadsByBoardId = {};
    const threadIdsByBoardId = {};
    const rawThreadsByBoardId = dto.threadsByBoardId && typeof dto.threadsByBoardId === 'object'
        ? dto.threadsByBoardId
        : {};
    for (const [boardId, rows] of Object.entries(rawThreadsByBoardId)) {
        const normalizedBoardId = normalizeId(boardId);
        if (!normalizedBoardId) {
            continue;
        }
        threadsByBoardId[normalizedBoardId] = {};
        for (const thread of Array.isArray(rows) ? rows : []) {
            const threadId = normalizeId(thread?.threadId);
            if (
                !threadId ||
                normalizeId(thread?.boardId) !== normalizedBoardId ||
                normalizeId(thread?.roomId) !== roomId
            ) {
                throw new Error('[ClientV2] ForumSnapshotDTO thread rows require threadId and matching boardId/roomId');
            }
            const materialized = materializeForumThread(index, thread, admissionRevision, 'history');
            index = materialized.mutationIndexByRoomId;
            if (!materialized.message) {
                continue;
            }
            threadsByBoardId[normalizedBoardId][threadId] = {
                ...clone(materialized.message),
                threadId,
                boardId: normalizedBoardId,
                roomId
            };
        }
        threadIdsByBoardId[normalizedBoardId] = Object.values(threadsByBoardId[normalizedBoardId])
            .sort(compareForumThreads)
            .map((entry) => normalizeId(entry.threadId))
            .filter(Boolean);
    }
    const room = getExistingForumRoom(nextForums, roomId, 'applyForumSnapshot');
    const retainedThreadIds = new Set(
        Object.values(threadIdsByBoardId).flat().map(normalizeId).filter(Boolean)
    );
    const removedThreadIds = [
        ...Object.keys(room.messagesByThreadId || {}),
        ...Object.keys(room.readStateByThreadId || {})
    ].map(normalizeId).filter((threadId) => threadId && !retainedThreadIds.has(threadId));
    nextForums = upsertForumRoom(nextForums, roomId, {
        ...room,
        ...pruneForumThreadState(room, removedThreadIds),
        boardsById,
        boardIds: Object.values(boardsById).sort(compareForumBoards).map((board) => board.boardId),
        threadsByBoardId,
        threadIdsByBoardId
    }, eventSummary);
    return { forums: nextForums, mutationIndexByRoomId: index };
}

export function applyForumThreadRead(forums, dto, eventSummary = null) {
    const roomId = normalizeId(dto?.roomId);
    const threadId = normalizeId(dto?.threadId);
    if (!roomId || !threadId) {
        throw new Error('[ClientV2] ForumThreadReadDTO requires threadId and roomId');
    }
    const room = getExistingForumRoom(forums, roomId, 'applyForumThreadRead');
    return upsertForumRoom(forums, roomId, {
        readStateByThreadId: {
            ...(room.readStateByThreadId || {}),
            [threadId]: {
                ...clone(dto),
                threadId
            }
        }
    }, eventSummary);
}

export function applyForumUnreadCounts(forums, dto, eventSummary = null) {
    const roomId = normalizeId(dto?.roomId);
    if (!roomId) {
        throw new Error('[ClientV2] ForumUnreadDTO requires roomId');
    }
    getExistingForumRoom(forums, roomId, 'applyForumUnreadCounts');
    return upsertForumRoom(forums, roomId, {
        unreadThreads: normalizeUnreadCount(dto.unreadThreads),
        unreadMessages: normalizeUnreadCount(dto.unreadMessages),
        unreadThreadRows: Array.isArray(dto.threads) ? dto.threads.map(clone) : []
    }, eventSummary);
}

export function resolveForumWriteRoomId(forums, target) {
    const keys = target && typeof target === 'object' && !Array.isArray(target) ? Object.keys(target) : [];
    if (keys.length < 1 || keys.length > 2 || keys.some(key => !['roomId', 'boardId', 'threadId'].includes(key))) {
        throw new TypeError('[ClientV2] Forum write requires roomId and at most one boardId or threadId');
    }
    if (typeof target.roomId !== 'string' || !target.roomId.trim()) return null;
    const ids = keys.filter(key => key !== 'roomId');
    if (ids.length === 0) return target.roomId;
    const key = ids[0];
    if (typeof target[key] !== 'string' || !target[key].trim()) return null;
    const owners = Object.entries(forums.byRoomId).filter(([, room]) => key === 'boardId'
        ? Object.hasOwn(room.boardsById, target.boardId)
        : Object.values(room.threadsByBoardId).some(threads => Object.hasOwn(threads, target.threadId)));
    return owners.length === 1 && owners[0][0] === target.roomId ? target.roomId : null;
}

import { SocketClientError } from './SocketClientError.js';
import { BAD_REQUEST_CODE, FORBIDDEN_CODE } from '../../shared/requestRefusalContract.mjs';
import { isoTimestamp } from './serverDateTime.js';
import { insertMessageReferences } from './linkPreview/linkPreviewReferenceStore.js';
import { db, isSqlite } from './kyselyDb.js';
import { sql } from 'kysely';
import { applyAvatarMetadata, avatarMetadataFromRow, joinUserAvatarColumns } from './userAvatarService.js';
import {
    normalizeForumBoardDescription,
    normalizeForumBoardName,
    normalizeForumMessage,
    normalizeForumMetadata,
    normalizeForumPollOptions,
    normalizeForumPollQuestion,
    normalizeForumThreadTitle
} from '../../shared/forumWriteContract.mjs';

function withAvatarMetadata(row, userId = row?.user_id) {
    return applyAvatarMetadata({
        ...(row || {}),
        avatarUrl: null
    }, avatarMetadataFromRow(row, userId));
}

function normalizeString(value, label) {
    const normalized = (value ?? '');
    if (!normalized) {
        throw new SocketClientError(BAD_REQUEST_CODE, `${label} is required`);
    }
    return normalized;
}

function normalizeOptionalString(value) {
    if (value === null || value === undefined) {
        return null;
    }
    const normalized = (value);
    return normalized.length > 0 ? normalized : null;
}

function normalizeInteger(value, label) {
    const numericValue = Number(value);
    if (!Number.isInteger(numericValue) || numericValue <= 0) {
        throw new SocketClientError(BAD_REQUEST_CODE, `${label} must be a positive integer`);
    }
    return numericValue;
}

function normalizeNonNegativeInteger(value, label) {
    const numericValue = Number(value);
    if (!Number.isInteger(numericValue) || numericValue < 0) {
        throw new SocketClientError(BAD_REQUEST_CODE, `${label} must be a non-negative integer`);
    }
    return numericValue;
}

function normalizeBooleanPatchValue(value, label) {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'boolean') {
        throw new SocketClientError(BAD_REQUEST_CODE, `${label} must be a boolean`);
    }
    return value;
}

function normalizeMetadataForStorage(metadata) {
    if (metadata === null || metadata === undefined) {
        return isSqlite() ? '{}' : {};
    }
    const normalized = normalizeForumMetadata(metadata);
    return isSqlite() ? JSON.stringify(normalized) : normalized;
}

function normalizeMetadataForRead(metadata) {
    if (metadata === null || metadata === undefined) {
        return null;
    }
    if (typeof metadata !== 'string') {
        return metadata;
    }
    try {
        return JSON.parse(metadata);
    } catch (_error) {
        return null;
    }
}

function normalizeForumRoomRow(row) {
    if (!row) {
        return null;
    }
    if (String(row.room_type) !== 'forum') {
        throw new Error('Forum room must use room_type forum');
    }
    return {
        roomId: String(row.id),
        roomName: String(row.name),
        roomType: String(row.room_type),
        encryptionMode: 'plaintext_forum',
        requiredRoleId: row.required_role_id === null || row.required_role_id === undefined
            ? null
            : String(row.required_role_id),
        historyTransferEnabled: row.history_transfer_enabled === true || row.history_transfer_enabled === 1
    };
}

function normalizeBoardRow(row) {
    if (!row) {
        return null;
    }
    return {
        boardId: String(row.id),
        roomId: String(row.room_id),
        name: String(row.name),
        description: typeof row.description === 'string' && row.description.trim() ? row.description.trim() : null,
        sortOrder: Number(row.sort_order),
        createdBy: row.created_by === null || row.created_by === undefined ? null : String(row.created_by),
        createdAt: isoTimestamp(row.created_at, 'forumBoard.createdAt'),
        updatedAt: isoTimestamp(row.updated_at, 'forumBoard.updatedAt')
    };
}

function normalizeThreadRow(row) {
    if (!row) {
        return null;
    }
    return {
        threadId: String(row.id),
        boardId: String(row.board_id),
        roomId: String(row.room_id),
        title: String(row.title),
        createdBy: row.created_by === null || row.created_by === undefined ? null : String(row.created_by),
        rootMessageId: row.root_message_id === null || row.root_message_id === undefined ? null : String(row.root_message_id),
        lastMessageId: row.last_message_id === null || row.last_message_id === undefined ? null : String(row.last_message_id),
        replyCount: Number(row.reply_count),
        pinned: row.pinned === true || row.pinned === 1,
        locked: row.locked === true || row.locked === 1,
        createdAt: isoTimestamp(row.created_at, 'forumThread.createdAt'),
        updatedAt: isoTimestamp(row.updated_at, 'forumThread.updatedAt')
    };
}

function normalizeReadState(row, threadId) {
    return {
        threadId: String(threadId),
        lastReadMessageId: row?.last_read_message_id === null || row?.last_read_message_id === undefined
            ? null
            : String(row.last_read_message_id),
        readAt: row ? isoTimestamp(row.read_at, 'forumThreadRead.readAt') : null
    };
}

async function getForumRoomById(roomId, queryDb = db()) {
    const normalizedRoomId = normalizeString(roomId, 'roomId');
    const row = await queryDb
        .selectFrom('rooms')
        .select([
            'id',
            'name',
            'room_type',
            'required_role_id',
            'history_transfer_enabled'
        ])
        .where('id', '=', normalizedRoomId)
        .where('room_type', '=', 'forum')
        .executeTakeFirst();

    if (!row) {
        throw new SocketClientError('NOT_FOUND', 'Forum room not found');
    }
    return normalizeForumRoomRow(row);
}

async function getBoardById(boardId, queryDb = db()) {
    const normalizedBoardId = normalizeInteger(boardId, 'boardId');
    const row = await queryDb
        .selectFrom('forum_boards as b')
        .innerJoin('rooms as r', 'b.room_id', 'r.id')
        .select([
            'b.id',
            'b.room_id',
            'b.name',
            'b.description',
            'b.sort_order',
            'b.created_by',
            'b.created_at',
            'b.updated_at',
            'r.name as room_name'
        ])
        .where('b.id', '=', normalizedBoardId)
        .where('r.room_type', '=', 'forum')
        .executeTakeFirst();

    if (!row) {
        throw new SocketClientError('NOT_FOUND', 'Forum board not found');
    }
    return normalizeBoardRow(row);
}

function buildForumThreadQuery(threadId, queryDb = db()) {
    const normalizedThreadId = normalizeInteger(threadId, 'threadId');
    return queryDb
        .selectFrom('forum_threads as t')
        .innerJoin('forum_boards as b', 't.board_id', 'b.id')
        .select([
            't.id',
            't.board_id',
            'b.room_id',
            't.title',
            't.created_by',
            't.root_message_id',
            't.last_message_id',
            't.reply_count',
            't.pinned',
            't.locked',
            't.created_at',
            't.updated_at'
        ])
        .where('t.id', '=', normalizedThreadId);
}

async function executeForumThreadQuery(query) {
    const row = await query.executeTakeFirst();

    if (!row) {
        throw new SocketClientError('NOT_FOUND', 'Forum thread not found');
    }
    return normalizeThreadRow(row);
}

async function getThreadById(threadId, queryDb = db()) {
    return await executeForumThreadQuery(buildForumThreadQuery(threadId, queryDb));
}

async function loadForumThreadForMutation(threadId, queryDb) {
    let query = buildForumThreadQuery(threadId, queryDb);
    if (!isSqlite()) {
        query = query.forUpdate('t');
    }
    return await executeForumThreadQuery(query);
}

async function getBoardsForRoom(roomId, queryDb = db()) {
    const room = await getForumRoomById(roomId, queryDb);
    const rows = await queryDb
        .selectFrom('forum_boards')
        .selectAll()
        .where('room_id', '=', room.roomId)
        .orderBy('sort_order', 'asc')
        .orderBy('id', 'asc')
        .execute();

    return rows.map(normalizeBoardRow);
}

async function getThreadsForBoards(boardIds, queryDb = db()) {
    const normalizedBoardIds = (Array.isArray(boardIds) ? boardIds : [])
        .map((boardId) => normalizeInteger(boardId, 'boardId'));
    if (normalizedBoardIds.length === 0) {
        return [];
    }

    const rows = await queryDb
        .selectFrom('forum_threads as t')
        .innerJoin('forum_boards as b', 't.board_id', 'b.id')
        .select([
            't.id',
            't.board_id',
            'b.room_id',
            't.title',
            't.created_by',
            't.root_message_id',
            't.last_message_id',
            't.reply_count',
            't.pinned',
            't.locked',
            't.created_at',
            't.updated_at'
        ])
        .where('t.board_id', 'in', normalizedBoardIds)
        .orderBy('t.pinned', 'desc')
        .orderBy('t.updated_at', 'desc')
        .orderBy('t.id', 'desc')
        .execute();

    return rows.map(normalizeThreadRow);
}

async function getForumSnapshot(roomId) {
    const room = await getForumRoomById(roomId);
    const boards = await getBoardsForRoom(room.roomId);
    const threads = await getThreadsForBoards(boards.map((board) => board.boardId));
    const threadsByBoardId = {};
    for (const board of boards) {
        threadsByBoardId[board.boardId] = [];
    }
    for (const thread of threads) {
        if (!threadsByBoardId[thread.boardId]) {
            threadsByBoardId[thread.boardId] = [];
        }
        threadsByBoardId[thread.boardId].push(thread);
    }

    return {
        roomId: room.roomId,
        boards,
        threadsByBoardId
    };
}

async function createForumBoard({ roomId, name, description = null, sortOrder = 0, createdBy }) {
    const room = await getForumRoomById(roomId);
    const boardName = normalizeForumBoardName(name);
    const creatorId = normalizeString(createdBy, 'createdBy');
    const normalizedSortOrder = sortOrder === undefined || sortOrder === null
        ? 0
        : normalizeNonNegativeInteger(sortOrder, 'sortOrder');
    const row = await db()
        .insertInto('forum_boards')
        .values({
            room_id: room.roomId,
            name: boardName,
            description: normalizeForumBoardDescription(description),
            sort_order: normalizedSortOrder,
            created_by: creatorId
        })
        .returningAll()
        .executeTakeFirst();

    return normalizeBoardRow(row);
}

async function updateForumBoard(boardId, updates = {}) {
    const normalizedBoardId = normalizeInteger(boardId, 'boardId');
    const updateValues = {};
    if (updates.name !== undefined) {
        updateValues.name = normalizeForumBoardName(updates.name);
    }
    if (updates.description !== undefined) {
        updateValues.description = normalizeForumBoardDescription(updates.description);
    }
    if (updates.sortOrder !== undefined) {
        updateValues.sort_order = normalizeNonNegativeInteger(updates.sortOrder, 'sortOrder');
    }
    if (Object.keys(updateValues).length === 0) {
        throw new SocketClientError(BAD_REQUEST_CODE, 'No forum board fields to update');
    }
    updateValues.updated_at = new Date();

    const row = await db()
        .updateTable('forum_boards')
        .set(updateValues)
        .where('id', '=', normalizedBoardId)
        .returningAll()
        .executeTakeFirst();

    if (!row) {
        throw new SocketClientError('NOT_FOUND', 'Forum board not found');
    }
    return normalizeBoardRow(row);
}

async function deleteForumBoard(boardId) {
    const board = await getBoardById(boardId);
    const result = await db()
        .deleteFrom('forum_boards')
        .where('id', '=', normalizeInteger(boardId, 'boardId'))
        .executeTakeFirst();

    return {
        boardId: board.boardId,
        roomId: board.roomId,
        deleted: Number(result.numDeletedRows) > 0
    };
}

async function getMessageUserInfo(userId, queryDb = db()) {
    let query = queryDb
        .selectFrom('user as u')
        .leftJoin('user_profiles as up', 'u.id', 'up.user_id');
    query = joinUserAvatarColumns(query, { userIdColumn: 'u.id' });
    return await query
        .select([
            'u.name as user_name',
            'u.email as user_email',
            'up.display_name'
        ])
        .select((eb) => eb.fn.coalesce('up.display_name', 'u.name', 'u.email', 'u.id').as('user_display_name'))
        .where('u.id', '=', userId)
        .executeTakeFirst()
        .then((row) => withAvatarMetadata(row, userId));
}

async function insertForumMessage(queryDb, {
    roomId,
    forumThreadId,
    userId,
    message,
    messageType = 'text',
    replyToId = null,
    metadata = null,
    linkPreviewReferences = []
}) {
    const row = await queryDb
        .insertInto('chat_messages')
        .values({
            room_id: roomId,
            forum_thread_id: forumThreadId,
            user_id: userId,
            message,
            message_type: messageType,
            reply_to_id: replyToId,
            metadata: normalizeMetadataForStorage(metadata)
        })
        .returningAll()
        .executeTakeFirst();
    await insertMessageReferences(queryDb, row.id, linkPreviewReferences);
    const userInfo = await getMessageUserInfo(userId, queryDb);
    return {
        ...row,
        ...userInfo,
        metadata: normalizeMetadataForRead(row?.metadata)
    };
}

async function validateForumReplyTarget(queryDb, {
    replyToId,
    roomId,
    forumThreadId
}) {
    const normalizedReplyToId = normalizeOptionalString(replyToId);
    if (!normalizedReplyToId) {
        return null;
    }

    const replyMessageId = normalizeInteger(normalizedReplyToId, 'replyToId');
    const row = await queryDb
        .selectFrom('chat_messages')
        .select(['id'])
        .where('id', '=', replyMessageId)
        .where('room_id', '=', roomId)
        .where('forum_thread_id', '=', forumThreadId)
        .where('hidden', '=', false)
        .executeTakeFirst();
    if (!row) {
        throw new SocketClientError(BAD_REQUEST_CODE, 'Forum reply target must be a non-hidden message in the same thread');
    }

    return String(replyMessageId);
}

async function createForumThread({ boardId, title, message, createdBy, metadata = null, linkPreviewReferences = [] }) {
    const normalizedBoardId = normalizeInteger(boardId, 'boardId');
    const threadTitle = normalizeForumThreadTitle(title);
    const messageText = normalizeForumMessage(message);
    normalizeForumMetadata(metadata);
    const creatorId = normalizeString(createdBy, 'createdBy');

    return await db().transaction().execute(async (trx) => {
        const board = await getBoardById(normalizedBoardId, trx);
        const threadRow = await trx
            .insertInto('forum_threads')
            .values({
                board_id: normalizedBoardId,
                title: threadTitle,
                created_by: creatorId
            })
            .returningAll()
            .executeTakeFirst();

        const rootMessage = await insertForumMessage(trx, {
            roomId: board.roomId,
            forumThreadId: threadRow.id,
            userId: creatorId,
            message: messageText,
            metadata,
            linkPreviewReferences
        });

        const updatedThreadRow = await trx
            .updateTable('forum_threads')
            .set({
                root_message_id: rootMessage.id,
                last_message_id: rootMessage.id,
                updated_at: new Date()
            })
            .where('id', '=', threadRow.id)
            .returningAll()
            .executeTakeFirst();

        return {
            thread: normalizeThreadRow({
                ...updatedThreadRow,
                room_id: board.roomId
            }),
            rootMessage
        };
    });
}

async function updateForumThread(threadId, updates = {}) {
    const normalizedThreadId = normalizeInteger(threadId, 'threadId');
    const updateValues = {};
    if (updates.title !== undefined) {
        updateValues.title = normalizeForumThreadTitle(updates.title);
    }
    const pinned = normalizeBooleanPatchValue(updates.pinned, 'pinned');
    if (pinned !== undefined) {
        updateValues.pinned = pinned;
    }
    const locked = normalizeBooleanPatchValue(updates.locked, 'locked');
    if (locked !== undefined) {
        updateValues.locked = locked;
    }
    if (Object.keys(updateValues).length === 0) {
        throw new SocketClientError(BAD_REQUEST_CODE, 'No forum thread fields to update');
    }
    updateValues.updated_at = new Date();

    const row = await db()
        .updateTable('forum_threads')
        .set(updateValues)
        .where('id', '=', normalizedThreadId)
        .returningAll()
        .executeTakeFirst();

    if (!row) {
        throw new SocketClientError('NOT_FOUND', 'Forum thread not found');
    }
    const board = await getBoardById(row.board_id);
    return normalizeThreadRow({
        ...row,
        room_id: board.roomId
    });
}

async function deleteForumThread(threadId) {
    const thread = await getThreadById(threadId);
    const result = await db()
        .deleteFrom('forum_threads')
        .where('id', '=', normalizeInteger(threadId, 'threadId'))
        .executeTakeFirst();

    return {
        threadId: thread.threadId,
        boardId: thread.boardId,
        roomId: thread.roomId,
        deleted: Number(result.numDeletedRows) > 0
    };
}

async function getForumThreadMessages(threadId, options = {}) {
    const normalizedThreadId = normalizeInteger(threadId, 'threadId');
    const normalizedUserId = normalizeString(options.userId, 'userId');
    const requestedLimit = Number(options.limit);
    const limit = Math.min(Math.max(Number.isInteger(requestedLimit) ? requestedLimit : 50, 1), 200);
    const requestPage = options.page;
    let anchorMessageId = null;
    if (requestPage !== undefined) {
        if (!requestPage || typeof requestPage !== 'object' || Array.isArray(requestPage)) {
            throw new SocketClientError(BAD_REQUEST_CODE, 'page must be an object');
        }
        if (requestPage.direction !== 'before') {
            throw new SocketClientError(BAD_REQUEST_CODE, 'page.direction must be before');
        }
        anchorMessageId = normalizeString(requestPage.anchorMessageId, 'page.anchorMessageId');
    }
    let query = db()
        .selectFrom('chat_messages as m')
        .innerJoin('user as u', 'm.user_id', 'u.id')
        .leftJoin('user_profiles as up', 'u.id', 'up.user_id');
    query = joinUserAvatarColumns(query, { userIdColumn: 'm.user_id' });
    query = query
        .leftJoin('chat_messages as reply', 'm.reply_to_id', 'reply.id')
        .leftJoin('chat_message_user_deletions as suppression', (join) => join
            .on(sql`suppression.message_id = CAST(m.id AS TEXT)`)
            .onRef('suppression.room_id', '=', 'm.room_id')
            .on('suppression.user_id', '=', normalizedUserId))
        .leftJoin('user as reply_user', 'reply.user_id', 'reply_user.id')
        .leftJoin('user_profiles as reply_up', 'reply_user.id', 'reply_up.user_id')
        .selectAll('m')
        .select([
            'u.name as user_name',
            'u.email as user_email',
            'up.display_name',
            'reply.message as reply_content',
            'reply_user.name as reply_user_name'
        ])
        .select((eb) => [
            eb.fn.coalesce('up.display_name', 'u.name', 'u.email', 'u.id').as('user_display_name'),
            eb.fn.coalesce('reply_up.display_name', 'reply_user.name', 'reply_user.email', 'reply_user.id').as('reply_user_display_name')
        ])
        .where('m.forum_thread_id', '=', normalizedThreadId)
        .where('m.hidden', '=', false)
        .where('suppression.message_id', 'is', null);

    if (anchorMessageId) {
        query = query.where('m.id', '<', anchorMessageId);
    }

    const rows = await query
        .orderBy('m.created_at', 'desc')
        .orderBy('m.id', 'desc')
        .limit(limit + 1)
        .execute();
    const hasMoreBefore = rows.length > limit;
    const messages = (hasMoreBefore ? rows.slice(0, limit) : rows).reverse();

    return {
        messages,
        page: {
            direction: anchorMessageId ? 'before' : 'latest',
            hasMoreBefore,
            hasMoreAfter: Boolean(anchorMessageId),
            oldestMessageId: messages.length > 0 ? String(messages[0].id) : null,
            newestMessageId: messages.length > 0 ? String(messages[messages.length - 1].id) : null
        }
    };
}

async function getForumThreadReadState(threadId, userId) {
    const normalizedThreadId = normalizeInteger(threadId, 'threadId');
    const normalizedUserId = normalizeString(userId, 'userId');
    const row = await db()
        .selectFrom('forum_thread_read_state')
        .selectAll()
        .where('thread_id', '=', normalizedThreadId)
        .where('user_id', '=', normalizedUserId)
        .executeTakeFirst();
    const unreadCount = await getThreadUnreadCount(normalizedThreadId, normalizedUserId);
    return {
        ...normalizeReadState(row, normalizedThreadId),
        unreadCount
    };
}

async function getForumThreadSnapshot({ threadId, userId, limit = 50 }) {
    const thread = await getThreadById(threadId);
    const [{ messages, page }, readState] = await Promise.all([
        getForumThreadMessages(thread.threadId, { limit, userId }),
        getForumThreadReadState(thread.threadId, userId)
    ]);
    return {
        thread,
        messages,
        readState,
        page
    };
}

async function getForumThreadHistoryPage({ threadId, userId, page, limit = 50 }) {
    const thread = await getThreadById(threadId);
    const { messages, page: resultPage } = await getForumThreadMessages(thread.threadId, {
        page,
        limit,
        userId
    });
    return {
        threadId: thread.threadId,
        roomId: thread.roomId,
        messages,
        page: resultPage
    };
}

async function createForumReply({ threadId, message, createdBy, metadata = null, replyToId = null, messageType = 'text', linkPreviewReferences = [] }) {
    const normalizedThreadId = normalizeInteger(threadId, 'threadId');
    const messageText = normalizeForumMessage(message);
    normalizeForumMetadata(metadata);
    const creatorId = normalizeString(createdBy, 'createdBy');

    return await db().transaction().execute(async (trx) => {
        const thread = await loadForumThreadForMutation(normalizedThreadId, trx);
        if (thread.locked) {
            throw new SocketClientError(FORBIDDEN_CODE, 'Forum thread is locked');
        }
        const validatedReplyToId = await validateForumReplyTarget(trx, {
            replyToId,
            roomId: thread.roomId,
            forumThreadId: thread.threadId
        });
        const replyMessage = await insertForumMessage(trx, {
            roomId: thread.roomId,
            forumThreadId: thread.threadId,
            userId: creatorId,
            message: messageText,
            messageType,
            replyToId: validatedReplyToId,
            metadata,
            linkPreviewReferences
        });
        const updatedThreadRow = await trx
            .updateTable('forum_threads')
            .set((eb) => ({
                last_message_id: replyMessage.id,
                reply_count: eb('reply_count', '+', 1),
                updated_at: new Date()
            }))
            .where('id', '=', normalizedThreadId)
            .returningAll()
            .executeTakeFirst();

        return {
            thread: normalizeThreadRow({
                ...updatedThreadRow,
                room_id: thread.roomId
            }),
            message: replyMessage
        };
    });
}

async function createForumPollReply({
    threadId,
    question,
    options,
    createdBy,
    multiChoice = false,
    anonymous = false,
    hiddenResults = false,
    expiresAt = null,
    linkPreviewReferences = []
}) {
    const questionText = normalizeForumPollQuestion(question);
    const normalizedOptions = normalizeForumPollOptions(options);

    return await createForumReply({
        threadId,
        message: questionText,
        createdBy,
        messageType: 'poll',
        linkPreviewReferences,
        metadata: {
            question: questionText,
            options: normalizedOptions,
            multiChoice: multiChoice === true,
            anonymous: anonymous === true,
            hiddenResults: hiddenResults === true,
            expiresAt: normalizeOptionalString(expiresAt),
            closed: false
        }
    });
}

async function markForumThreadRead({ threadId, userId, lastReadMessageId }) {
    const normalizedThreadId = normalizeInteger(threadId, 'threadId');
    const normalizedUserId = normalizeString(userId, 'userId');
    const normalizedMessageId = normalizeInteger(lastReadMessageId, 'lastReadMessageId');
    const message = await db()
        .selectFrom('chat_messages')
        .select(['id', 'forum_thread_id'])
        .where('id', '=', normalizedMessageId)
        .where('forum_thread_id', '=', normalizedThreadId)
        .where('hidden', '=', false)
        .executeTakeFirst();
    if (!message) {
        throw new SocketClientError('NOT_FOUND', 'Forum read target message not found in thread');
    }

    const readAt = new Date();
    const row = await db()
        .insertInto('forum_thread_read_state')
        .values({
            thread_id: normalizedThreadId,
            user_id: normalizedUserId,
            last_read_message_id: normalizedMessageId,
            read_at: readAt
        })
        .onConflict((oc) => oc
            .columns(['thread_id', 'user_id'])
            .doUpdateSet({
                last_read_message_id: normalizedMessageId,
                read_at: readAt
            }))
        .returningAll()
        .executeTakeFirst();

    return {
        ...normalizeReadState(row, normalizedThreadId),
        unreadCount: await getThreadUnreadCount(normalizedThreadId, normalizedUserId)
    };
}

async function getThreadUnreadCount(threadId, userId) {
    const normalizedThreadId = normalizeInteger(threadId, 'threadId');
    const normalizedUserId = normalizeString(userId, 'userId');
    const readState = await db()
        .selectFrom('forum_thread_read_state')
        .select('last_read_message_id')
        .where('thread_id', '=', normalizedThreadId)
        .where('user_id', '=', normalizedUserId)
        .executeTakeFirst();

    let query = db()
        .selectFrom('chat_messages as m')
        .leftJoin('chat_message_user_deletions as suppression', (join) => join
            .on(sql`suppression.message_id = CAST(m.id AS TEXT)`)
            .onRef('suppression.room_id', '=', 'm.room_id')
            .on('suppression.user_id', '=', normalizedUserId))
        .select(db().fn.count('m.id').as('count'))
        .where('m.forum_thread_id', '=', normalizedThreadId)
        .where('m.hidden', '=', false)
        .where('m.user_id', '!=', normalizedUserId)
        .where('suppression.message_id', 'is', null);

    if (readState?.last_read_message_id !== null && readState?.last_read_message_id !== undefined) {
        query = query.where('m.id', '>', readState.last_read_message_id);
    }
    const result = await query.executeTakeFirst();
    return Number(result?.count ?? 0);
}

async function getForumUnreadCounts({ roomId, userId }) {
    const room = await getForumRoomById(roomId);
    const boards = await getBoardsForRoom(room.roomId);
    const threads = await getThreadsForBoards(boards.map((board) => board.boardId));
    const threadCounts = [];
    let unreadMessages = 0;
    let unreadThreads = 0;
    for (const thread of threads) {
        const unreadCount = await getThreadUnreadCount(thread.threadId, userId);
        if (unreadCount > 0) {
            unreadThreads += 1;
            unreadMessages += unreadCount;
        }
        threadCounts.push({
            threadId: thread.threadId,
            boardId: thread.boardId,
            unreadCount,
            lastMessageId: thread.lastMessageId
        });
    }

    return {
        roomId: room.roomId,
        unreadThreads,
        unreadMessages,
        threads: threadCounts
    };
}

export default {
    getForumRoomById,
    getBoardById,
    getThreadById,
    getForumSnapshot,
    createForumBoard,
    updateForumBoard,
    deleteForumBoard,
    createForumThread,
    updateForumThread,
    deleteForumThread,
    getForumThreadSnapshot,
    getForumThreadHistoryPage,
    createForumReply,
    createForumPollReply,
    markForumThreadRead,
    getForumUnreadCounts
};

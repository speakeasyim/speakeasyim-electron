import { CONVERSATION_ACCESS_DENIED_CODE } from '../../../../shared/e2eeDeliveryContract.mjs';
import { UPLOAD_CHUNK_REFUSAL_CODES } from '../../../../shared/roomUploadChunkContract.mjs';
import { evaluateRoomUploadPolicy, getRoomAttachmentMaxPlaintextBytes } from '../../roomAttachmentPolicy.js';
import { runAuthorityWriteTransaction } from '../../e2eeDelivery/transactionInfra.js';
import { ROOM_UPLOAD_CHUNK_BYTES } from '../../../../shared/roomDtoContract.mjs';
import { createStagingBlob, appendChunk, deleteBlob } from '../../fileBlobStore.js';
import { UPLOAD_DESTINATIONS, uploadStorageAdmission } from '../../uploads/uploadStorageAdmission.js';
import { loadRoomChatPolicy, assertForumWriteAllowedByChatSettings } from '../../roomChatSettingsPolicy.js';
import linkPreviewService, { LINK_PREVIEW_MAINTENANCE_SWEEP } from '../../linkPreviewService.js';
import { wakePeriodicSweep } from '../../periodicSweep.js';
import crypto from 'crypto';
import { parseSequenceId, parseSequenceIdText, parseUuidId } from '../../../../shared/idFamilyContract.mjs';
import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import Logger from '../../Logger.js';
import chatDb from '../../chatDb.js';
import fileHandler from '../../fileHandler.js';
import forumDb from '../../forumDb.js';
import messageEnricher from '../../messageEnricher.js';
import { buildFileDownloadPath } from '../../authenticatedAssetPaths.js';
import { db, isPostgres } from '../../kyselyDb.js';
import { isoTimestamp } from '../../serverDateTime.js';
import { getPeersByUserId, isSocketOpen } from '../../mediasoup/peerManager.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import {
    listAuthorizedUserIdsForRoom,
    requireRoomAccess
} from '../../conversationAccessService.js';
import { createPermissionChecker } from '../../rbac.js';
import { sendError, sendSocketMessage } from '../../socketMessageUtils.js';
import { logAudit } from '../../auditLogger.js';
import { logSocketHandlerError } from '../base/expectedErrors.js';
import {
    normalizeLinkPreviewResponseDTO,
    normalizeForumBoardDTO,
    normalizeForumThreadDTO,
    normalizeForumMessageDTO,
    normalizeForumSnapshotDTO,
    normalizeForumThreadSnapshotDTO,
    normalizeForumThreadHistoryPageDTO,
    normalizeForumUnreadDTO,
    normalizeFileUploadCompletedDTO,
    normalizeFileUploadDiscardedDTO,
    normalizeFileUploadSessionDTO,
    normalizeChatReactionDTO,
    normalizeChatMessageDeletedDTO,
    normalizePollEventDTO
} from '../../../../shared/chatDtoContract.mjs';
import {
    refreshForumFileUploadSession,
    bindForumFileUploadSession,
    claimForumFileUploadBinary,
    retireForumFileUploadSession,
    requireActiveForumUploadSession
} from './forumFileUploadSession.js';

const logger = new Logger('ForumHandlers');
const FORUM_REQUEST_FIELDS = Object.freeze({
    getForumSnapshot: Object.freeze(['roomId']),
    createForumBoard: Object.freeze(['roomId', 'name', 'description', 'sortOrder']),
    updateForumBoard: Object.freeze(['boardId', 'name', 'description', 'sortOrder']),
    deleteForumBoard: Object.freeze(['boardId']),
    createForumThread: Object.freeze(['boardId', 'title', 'message', 'metadata']),
    updateForumThread: Object.freeze(['threadId', 'title', 'pinned', 'locked']),
    deleteForumThread: Object.freeze(['threadId']),
    deleteForumReply: Object.freeze(['roomId', 'messageId']),
    getForumThreadSnapshot: Object.freeze(['threadId', 'limit']),
    getForumThreadHistoryPage: Object.freeze(['threadId', 'page', 'limit']),
    createForumReply: Object.freeze(['threadId', 'message', 'metadata', 'replyToId']),
    createForumPollReply: Object.freeze([
        'threadId',
        'question',
        'options',
        'multiChoice',
        'anonymous',
        'hiddenResults',
        'timeLimitHours'
    ]),
    uploadForumFileAttachment: Object.freeze(['roomId', 'messageId', 'filename', 'mimeType', 'size']),
    finalizeForumFileAttachmentUpload: Object.freeze(['uploadId']),
    discardForumFileAttachmentUpload: Object.freeze(['uploadId']),
    addForumReaction: Object.freeze(['roomId', 'messageId', 'reaction']),
    removeForumReaction: Object.freeze(['roomId', 'messageId', 'reaction']),
    votePoll: Object.freeze(['roomId', 'messageId', 'optionIndex']),
    getPollResults: Object.freeze(['roomId', 'messageId']),
    markForumThreadRead: Object.freeze(['threadId', 'lastReadMessageId']),
    getForumUnreadCounts: Object.freeze(['roomId'])
});
const FORUM_REQUIRED_FIELDS = Object.freeze({
    getForumSnapshot: Object.freeze(['roomId']),
    createForumBoard: Object.freeze(['roomId', 'name']),
    updateForumBoard: Object.freeze(['boardId']),
    deleteForumBoard: Object.freeze(['boardId']),
    createForumThread: Object.freeze(['boardId', 'title', 'message']),
    updateForumThread: Object.freeze(['threadId']),
    deleteForumThread: Object.freeze(['threadId']),
    deleteForumReply: Object.freeze(['roomId', 'messageId']),
    getForumThreadSnapshot: Object.freeze(['threadId']),
    getForumThreadHistoryPage: Object.freeze(['threadId', 'page']),
    createForumReply: Object.freeze(['threadId', 'message']),
    createForumPollReply: Object.freeze(['threadId', 'question', 'options']),
    uploadForumFileAttachment: Object.freeze(['roomId', 'messageId', 'filename', 'mimeType', 'size']),
    finalizeForumFileAttachmentUpload: Object.freeze(['uploadId']),
    discardForumFileAttachmentUpload: Object.freeze(['uploadId']),
    addForumReaction: Object.freeze(['roomId', 'messageId', 'reaction']),
    removeForumReaction: Object.freeze(['roomId', 'messageId', 'reaction']),
    votePoll: Object.freeze(['roomId', 'messageId', 'optionIndex']),
    getPollResults: Object.freeze(['roomId', 'messageId']),
    markForumThreadRead: Object.freeze(['threadId', 'lastReadMessageId']),
    getForumUnreadCounts: Object.freeze(['roomId'])
});
const FORUM_HISTORY_PAGE_FIELDS = Object.freeze(['direction', 'anchorMessageId']);
const FORUM_BOARD_DELETED_DTO_FIELDS = Object.freeze(['boardId', 'roomId', 'deleted']);
const FORUM_THREAD_DELETED_DTO_FIELDS = Object.freeze(['threadId', 'boardId', 'roomId', 'deleted']);
const FORUM_THREAD_CREATED_DTO_FIELDS = Object.freeze(['thread', 'rootMessage']);
const FORUM_REPLY_CREATED_DTO_FIELDS = Object.freeze(['thread', 'message']);
const FORUM_THREAD_READ_DTO_FIELDS = Object.freeze(['threadId', 'lastReadMessageId', 'readAt', 'unreadCount', 'roomId']);

function requireForumData(message, eventName) {
    const allowedFields = FORUM_REQUEST_FIELDS[eventName];
    if (!allowedFields) {
        throw new Error(`Forum request validator is missing fields for ${eventName}`);
    }
    return assertExactSocketData(message, eventName, allowedFields, {
        requiredFields: FORUM_REQUIRED_FIELDS[eventName]
    });
}

function assertExactObject(value, label, allowedFields) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${label} must be an object`);
    }
    const allowed = new Set(allowedFields);
    const unexpected = Object.keys(value).filter((fieldName) => !allowed.has(fieldName));
    if (unexpected.length > 0) {
        throw new Error(`${label} contains unsupported field(s): ${unexpected.join(', ')}`);
    }
    return value;
}

function requireBoolean(value, label) {
    if (typeof value !== 'boolean') {
        throw new Error(`${label} must be a boolean`);
    }
}

function requireNumber(value, label) {
    if (!Number.isFinite(value)) {
        throw new Error(`${label} must be a finite number`);
    }
}

function requireNullableString(value, label) {
    if (value !== null && typeof value !== 'string') {
        throw new Error(`${label} must be a string or null`);
    }
}

function requireCanonicalDTO(value, normalizer, label) {
    const normalized = normalizer(value);
    if (!normalized) {
        throw new Error(`${label} must be a canonical exact DTO`);
    }
    return normalized;
}

function assertForumBoardDTO(board, label = 'ForumBoardDTO') {
    return requireCanonicalDTO(board, normalizeForumBoardDTO, label);
}

function assertForumThreadDTO(thread, label = 'ForumThreadDTO') {
    return requireCanonicalDTO(thread, normalizeForumThreadDTO, label);
}

function assertForumMessageDTO(message, label = 'ForumMessageDTO') {
    return requireCanonicalDTO(message, normalizeForumMessageDTO, label);
}

function assertForumSnapshotDTO(snapshot, label = 'ForumSnapshotDTO') {
    return requireCanonicalDTO(snapshot, normalizeForumSnapshotDTO, label);
}

function assertForumThreadSnapshotDTO(snapshot, label = 'ForumThreadSnapshotDTO') {
    return requireCanonicalDTO(snapshot, normalizeForumThreadSnapshotDTO, label);
}

function assertForumThreadHistoryPageDTO(page, label = 'ForumThreadHistoryPageDTO') {
    return requireCanonicalDTO(page, normalizeForumThreadHistoryPageDTO, label);
}

function assertForumUnreadDTO(unread, label = 'ForumUnreadDTO') {
    return requireCanonicalDTO(unread, normalizeForumUnreadDTO, label);
}

function assertForumBoardDeletedDTO(data, label = 'ForumBoardDeletedDTO') {
    assertExactObject(data, label, FORUM_BOARD_DELETED_DTO_FIELDS);
    normalizeString(data.boardId, `${label}.boardId`);
    normalizeString(data.roomId, `${label}.roomId`);
    requireBoolean(data.deleted, `${label}.deleted`);
    return data;
}

function assertForumThreadDeletedDTO(data, label = 'ForumThreadDeletedDTO') {
    assertExactObject(data, label, FORUM_THREAD_DELETED_DTO_FIELDS);
    normalizeString(data.threadId, `${label}.threadId`);
    normalizeString(data.boardId, `${label}.boardId`);
    normalizeString(data.roomId, `${label}.roomId`);
    requireBoolean(data.deleted, `${label}.deleted`);
    return data;
}

function assertForumThreadCreatedDTO(data, label = 'ForumThreadCreatedDTO') {
    assertExactObject(data, label, FORUM_THREAD_CREATED_DTO_FIELDS);
    return {
        thread: assertForumThreadDTO(data.thread, `${label}.thread`),
        rootMessage: assertForumMessageDTO(data.rootMessage, `${label}.rootMessage`)
    };
}

function assertForumReplyCreatedDTO(data, label = 'ForumReplyCreatedDTO') {
    assertExactObject(data, label, FORUM_REPLY_CREATED_DTO_FIELDS);
    return {
        thread: assertForumThreadDTO(data.thread, `${label}.thread`),
        message: assertForumMessageDTO(data.message, `${label}.message`)
    };
}

function assertForumThreadReadDTO(data, label = 'ForumThreadReadDTO') {
    assertExactObject(data, label, FORUM_THREAD_READ_DTO_FIELDS);
    normalizeString(data.threadId, `${label}.threadId`);
    requireNullableString(data.lastReadMessageId, `${label}.lastReadMessageId`);
    requireNullableString(data.readAt, `${label}.readAt`);
    requireNumber(data.unreadCount, `${label}.unreadCount`);
    normalizeString(data.roomId, `${label}.roomId`);
    return data;
}

function validateForumResponseData(event, data) {
    switch (event) {
        case 'linkPreview':
            return requireCanonicalDTO(data, normalizeLinkPreviewResponseDTO, 'LinkPreviewResponseDTO');
        case 'getForumSnapshot':
            return assertForumSnapshotDTO(data);
        case 'forumBoardCreated':
        case 'forumBoardUpdated':
            return assertForumBoardDTO(data);
        case 'forumBoardDeleted':
            return assertForumBoardDeletedDTO(data);
        case 'forumThreadCreated':
            return assertForumThreadCreatedDTO(data);
        case 'forumThreadUpdated':
            return assertForumThreadDTO(data);
        case 'forumThreadDeleted':
            return assertForumThreadDeletedDTO(data);
        case 'chatMessageDeleted':
            return requireCanonicalDTO(data, normalizeChatMessageDeletedDTO, 'ChatMessageDeletedDTO');
        case 'getForumThreadSnapshot':
            return assertForumThreadSnapshotDTO(data);
        case 'getForumThreadHistoryPage':
            return assertForumThreadHistoryPageDTO(data);
        case 'forumReplyCreated':
            return assertForumReplyCreatedDTO(data);
        case 'fileUploadSessionCreated':
            return requireCanonicalDTO(data, normalizeFileUploadSessionDTO, 'FileUploadSessionDTO');
        case 'fileUploaded':
            return requireCanonicalDTO(data, normalizeFileUploadCompletedDTO, 'FileUploadCompletedDTO');
        case 'fileUploadDiscarded':
            return requireCanonicalDTO(data, normalizeFileUploadDiscardedDTO, 'FileUploadDiscardedDTO');
        case 'reactionAdded':
        case 'reactionRemoved':
            return requireCanonicalDTO(data, normalizeChatReactionDTO, 'ChatReactionDTO');
        case 'forumThreadRead':
            return assertForumThreadReadDTO(data);
        case 'pollVoteUpdate':
        case 'pollVoteResult':
        case 'pollResults':
            return requireCanonicalDTO(data, normalizePollEventDTO, 'PollEventDTO');
        case 'getForumUnreadCounts':
            return assertForumUnreadDTO(data);
        default:
            throw new Error(`Forum response validator is missing for ${event}`);
    }
}

function normalizeString(value, label) {
    const normalized = (value ?? '');
    if (!normalized) {
        throw new Error(`${label} is required`);
    }
    return normalized;
}

function serializeStoredSequenceId(value) {
    if (value === null || value === undefined) {
        return null;
    }
    return typeof value === 'number' ? String(parseSequenceId(value)) : parseSequenceIdText(value);
}

function normalizePositiveInteger(value, label) {
    const numericValue = Number(value);
    if (!Number.isInteger(numericValue) || numericValue <= 0) {
        throw new Error(`${label} must be a positive integer`);
    }
    return numericValue;
}

function normalizeNonNegativeInteger(value, label) {
    const numericValue = Number(value);
    if (!Number.isInteger(numericValue) || numericValue < 0) {
        throw new Error(`${label} must be a non-negative integer`);
    }
    return numericValue;
}

function normalizeLimit(value) {
    const numericValue = Number(value);
    if (!Number.isInteger(numericValue) || numericValue <= 0) {
        return 50;
    }
    return Math.min(numericValue, 200);
}

async function assertCanReadForumRoom(userId, roomId, action = 'read') {
    const room = await forumDb.getForumRoomById(roomId);
    await requireRoomAccess({ userId, roomId: room.roomId, action, surface: 'forum' });
    return room;
}

async function assertCanManageForumRoom(userId, roomId) {
    await requireRoomAccess({ userId, roomId, action: 'manage', surface: 'forum' });
}

async function assertCanSendForumMessage(userId, roomId) {
    await requireRoomAccess({ userId, roomId, action: 'send', surface: 'forum' });
}

function requireForumPollMetadata(message) {
    if (String(message?.message_type || '') !== 'poll') {
        throw new Error('Forum poll operation requires a poll message');
    }
    const metadata = message.metadata;
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
        throw new Error('Forum poll message metadata is required');
    }
    if (!Array.isArray(metadata.options) || metadata.options.length < 2) {
        throw new Error('Forum poll metadata options are required');
    }
    return metadata;
}

async function loadRoomKeyedForumPollMessage({ roomId, messageId, userId, action }) {
    const normalizedRoomId = normalizeString(roomId, `${action}.roomId`);
    const normalizedMessageId = normalizePositiveInteger(messageId, `${action}.messageId`);
    const message = await chatDb.getMessageById(normalizedMessageId);
    if (!message) {
        throw new Error('Forum poll message not found');
    }
    if (String(message.room_id) !== normalizedRoomId) {
        throw new Error('Forum poll message roomId does not match request roomId');
    }
    if (!message.forum_thread_id) {
        throw new Error('Forum poll operation requires a room-backed forum message');
    }
    await assertCanReadForumRoom(userId, normalizedRoomId, 'read');
    return message;
}

async function buildForumPollEventPayload({ message, userId, action, optionIndex = null, results = null }) {
    const pollResults = results || await chatDb.getPollResults(message.id, userId);
    return {
        messageId: String(message.id),
        roomId: String(message.room_id),
        forumThreadId: String(message.forum_thread_id),
        success: true,
        action,
        voterId: String(userId),
        optionIndex,
        results: pollResults,
        closedAt: pollResults?.closedAt ?? null
    };
}


function createForumAttachmentError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

export function assertForumAttachmentTarget(target, { roomId, userId }) {
    if (!target) {
        throw createForumAttachmentError('NOT_FOUND', 'Forum attachment target message not found');
    }
    if (String(target.room_id) !== roomId) {
        throw createForumAttachmentError('FORBIDDEN', 'Forum attachment target roomId does not match request roomId');
    }
    if (!target.forum_thread_id) {
        throw createForumAttachmentError('BAD_REQUEST', 'Forum attachment upload requires a room-backed forum message');
    }
    if (String(target.user_id) !== String(userId)) {
        throw createForumAttachmentError('FORBIDDEN', 'Forum attachments may only be uploaded by the message author');
    }
    if (target.thread_locked === true || target.thread_locked === 1) {
        throw new Error('Forum thread is locked');
    }
}

export async function loadForumAttachmentTarget({ roomId, messageId, userId, byteSize, serverMaxPlaintextBytes, queryDb = db(), lock = false }) {
    const normalizedRoomId = normalizeString(roomId, 'uploadForumFileAttachment.roomId');
    const normalizedMessageId = normalizePositiveInteger(messageId, 'uploadForumFileAttachment.messageId');
    let query = queryDb
        .selectFrom('chat_messages as message')
        .innerJoin('rooms as room', 'room.id', 'message.room_id')
        .innerJoin('forum_threads as thread', 'thread.id', 'message.forum_thread_id')
        .select([
            'message.id as message_id',
            'message.room_id as room_id',
            'message.forum_thread_id as forum_thread_id',
            'message.user_id as user_id',
            'thread.locked as thread_locked',
            'room.allow_file_upload as allow_file_upload',
            'room.max_file_size as max_file_size'
        ])
        .where('message.id', '=', normalizedMessageId);
    if (lock && isPostgres()) {
        query = query.forUpdate(['message', 'thread', 'room']);
    }
    const target = await query.executeTakeFirst();
    await requireRoomAccess({
        userId,
        roomId: normalizedRoomId,
        action: 'send',
        surface: 'forum_attachment',
        queryDb
    });
    await requireRoomAccess({
        userId,
        roomId: normalizedRoomId,
        action: 'upload',
        surface: 'forum_attachment',
        queryDb
    });
    assertForumAttachmentTarget(target, { roomId: normalizedRoomId, userId });
    const uploadPolicy = evaluateRoomUploadPolicy(target, { byteSize, kind: 'forum', serverMaxPlaintextBytes });
    if (uploadPolicy === 'disabled') throw createForumAttachmentError('FORBIDDEN', 'Forum attachment uploads are disabled for this room');
    if (uploadPolicy === 'too_large') throw createForumAttachmentError('PAYLOAD_TOO_LARGE', 'Forum attachment exceeds the current file-size limit');
    const maxFileSize = target.max_file_size;
    if (!Number.isSafeInteger(maxFileSize) || maxFileSize <= 0) {
        throw new Error('Forum attachment target room is missing max_file_size');
    }
    return {
        roomId: normalizedRoomId,
        messageId: String(normalizedMessageId),
        forumThreadId: String(target.forum_thread_id),
        maxFileSize
    };
}

async function loadForumReactionTarget({ roomId, messageId, userId, action }) {
    const normalizedRoomId = normalizeString(roomId, `${action}.roomId`);
    const normalizedMessageId = normalizePositiveInteger(messageId, `${action}.messageId`);
    const message = await chatDb.getMessageById(normalizedMessageId);
    if (!message) {
        throw new Error('Forum reaction target message not found');
    }
    if (String(message.room_id) !== normalizedRoomId) {
        throw new Error('Forum reaction target roomId does not match request roomId');
    }
    if (!message.forum_thread_id) {
        throw new Error('Forum reaction requires a room-backed forum message');
    }
    await assertCanSendForumMessage(userId, normalizedRoomId);
    return {
        roomId: normalizedRoomId,
        messageId: String(normalizedMessageId),
        forumThreadId: String(message.forum_thread_id),
        message
    };
}

function resolveContextUserDisplayName(user) {
    return String(user.displayName);
}

async function buildForumReactionPayload({ target, reaction, userId, userDisplayName }) {
    const reactionRows = await chatDb.getMessageReactions(target.messageId);
    const reactionEntry = reactionRows.find((entry) => String(entry?.emoji || '') === reaction) || null;
    return {
        messageId: target.messageId,
        roomId: target.roomId,
        forumThreadId: target.forumThreadId,
        reaction,
        userId: String(userId),
        userDisplayName: String(userDisplayName || userId),
        count: Number(reactionEntry?.count || 0),
        success: true
    };
}

export async function storeForumFileAttachment({ session, userId }) {
    const serverMaxPlaintextBytes = await getRoomAttachmentMaxPlaintextBytes();
    const { target, stored } = await runAuthorityWriteTransaction(async (trx) => {
        const target = await loadForumAttachmentTarget({
            roomId: session.roomId,
            messageId: session.messageId,
            userId,
            byteSize: session.size,
            serverMaxPlaintextBytes,
            queryDb: trx,
            lock: true
        });
        if (
            !session.validation ||
            !session.stored
        ) {
            throw createForumAttachmentError(
                'PAYLOAD_TOO_LARGE',
                'Forum attachment binary no longer satisfies the room file-size limit'
            );
        }
        const stored = await fileHandler.storeFile({
            fileName: session.validation.sanitizedFilename || session.filename,
            mimeType: session.mimeType,
            fileSize: session.size,
            blobId: session.blobId,
            userId
        }, target.messageId, trx);
        const updated = await trx
            .updateTable('chat_messages')
            .set({ has_attachments: true })
            .where('id', '=', target.messageId)
            .where('user_id', '=', userId)
            .returning('id')
            .executeTakeFirst();
        if (!updated) {
            throw new Error('Forum attachment target changed during finalization');
        }
        return { target, stored };
    });

    return {
        uploadId: session.uploadId,
        messageId: target.messageId,
        roomId: target.roomId,
        success: true,
        file: {
            ...stored.file,
            id: String(stored.file.id),
            roomId: target.roomId
        }
    };
}



export async function handleForumFileUploadBinary(socket, binaryData, user, chunkIndex) {
    const bytes = Buffer.isBuffer(binaryData) ? binaryData : Buffer.from(binaryData);
    const session = claimForumFileUploadBinary(socket, bytes, user.id, chunkIndex);
    const work = session.work.then(async () => {
        refreshForumFileUploadSession(socket, session);
        if (chunkIndex === 0) {
            const validation = fileHandler.validateFileUploadHead(bytes, session.mimeType);
            if (!validation.valid) throw Object.assign(new Error(validation.error), { code: UPLOAD_CHUNK_REFUSAL_CODES.invalidChunk });
        }
        await session.reservation.assertWithin(session.writtenBytes + bytes.length);
        await appendChunk({ blobId: session.blobId, chunkIndex, bytes });
        requireActiveForumUploadSession(socket, session.uploadId, user.id);
        session.writtenBytes += bytes.length;
        session.nextChunkIndex++;
        session.stored = session.writtenBytes === session.size;
        if (session.stored) delete socket.pendingForumUploadId;
        refreshForumFileUploadSession(socket, session);
    });
    session.binaryPromise = work;
    session.work = work.then(() => undefined, () => undefined);
    try { await work; }
    catch (error) { await retireForumFileUploadSession(socket, session.uploadId); throw error; }
    return { uploadId: session.uploadId, chunkIndex, complete: session.stored };
}

function createStaticForumEventData(data) {
    return async (userIds) => new Map(userIds.map((userId) => [userId, data]));
}

async function broadcastForumEvent(roomId, event, buildDataByUser, excludeSocket) {
    if (typeof buildDataByUser !== 'function') {
        throw new Error('broadcastForumEvent requires buildDataByUser');
    }
    const userIds = Array.from(new Set(
        (await listAuthorizedUserIdsForRoom({ roomId, action: 'read' }))
            .map((userId) => (userId ?? ''))
            .filter(Boolean)
    ));
    const dataByUser = await buildDataByUser(userIds);
    if (!(dataByUser instanceof Map)) {
        throw new Error('broadcastForumEvent buildDataByUser must return a Map');
    }
    await Promise.all(userIds.map(async (userId) => {
        const openPeers = getPeersByUserId(userId).filter((peer) =>
            peer?.socket !== excludeSocket && isSocketOpen(peer?.socket)
        );
        if (openPeers.length === 0) {
            return;
        }
        const eventData = validateForumResponseData(
            event,
            dataByUser.get(userId)
        );
        await Promise.all(openPeers.map((peer) => sendSocketMessage(peer.socket, { event, data: eventData })));
    }));
}

function toCanonicalForumAttachmentSize(value) {
    const size = Number(value);
    if (!Number.isSafeInteger(size) || size < 0) {
        throw new Error('Invalid forum attachment size');
    }
    return size;
}

function normalizeForumMessageId(message) {
    const messageId = Number(message?.id ?? message?.messageId);
    return Number.isSafeInteger(messageId) && messageId > 0 ? messageId : null;
}

async function loadForumAttachmentsByMessageId(messages) {
    const messageIds = (Array.isArray(messages) ? messages : [])
        .map(normalizeForumMessageId)
        .filter((messageId) => messageId !== null);
    if (messageIds.length === 0) {
        return new Map();
    }

    const rows = await db()
        .selectFrom('chat_file_attachments')
        .select((eb) => [
            'id',
            'message_id',
            'file_name',
            'file_type',
            'file_size',
            'uploaded_at',
            'uploaded_by',
            eb('thumbnail_data', 'is not', null).as('has_thumbnail')
        ])
        .where('message_id', 'in', messageIds)
        .orderBy('uploaded_at', 'asc')
        .execute();

    const byMessageId = new Map();
    for (const row of rows) {
        const messageId = String(row.message_id);
        const attachment = {
            id: String(row.id),
            filename: String(row.file_name || ''),
            size: toCanonicalForumAttachmentSize(row.file_size),
            mimeType: String(row.file_type || ''),
            uploadedAt: isoTimestamp(row.uploaded_at, 'forumAttachment.uploadedAt'),
            uploadedBy: row.uploaded_by === null || row.uploaded_by === undefined ? null : String(row.uploaded_by),
            hasThumbnail: Boolean(row.has_thumbnail),
            downloadUrl: buildFileDownloadPath(row.id, row.file_name)
        };
        const list = byMessageId.get(messageId) || [];
        list.push(attachment);
        byMessageId.set(messageId, list);
    }
    return byMessageId;
}

async function attachForumAttachments(messages) {
    const source = Array.isArray(messages) ? messages : [];
    const attachmentsByMessageId = await loadForumAttachmentsByMessageId(source);
    return source.map((message) => {
        const messageId = String(message?.id ?? '');
        const attachments = attachmentsByMessageId.get(messageId) || [];
        return {
            ...message,
            attachments
        };
    });
}

async function attachForumLinkPreviews(messages) {
    const previews = await linkPreviewService.loadMessageLinkPreviews(messages.map(message => String(message.id)));
    return messages.map(message => ({ ...message, linkPreviews: previews.get(String(message.id)) }));
}

export function publishForumLinkPreview(dto) {
    return broadcastForumEvent(dto.roomId, 'linkPreview', createStaticForumEventData(dto), null);
}

async function enrichForumMessages(messages, userId, socket) {
    const enriched = await messageEnricher.enrichMessages(messages, userId, socket, {
        includeAttachments: false
    });
    const withAttachments = await attachForumAttachments(enriched);
    const withPreviews = await attachForumLinkPreviews(withAttachments);
    return withPreviews.map(requireEnrichedForumMessage);
}

async function enrichForumMessage(message, userId, socket) {
    const enriched = await messageEnricher.enrichMessage(message, userId, socket, {
        includeAttachments: false
    });
    const [withAttachments] = await attachForumAttachments([enriched]);
    const [withPreviews] = await attachForumLinkPreviews([withAttachments]);
    return requireEnrichedForumMessage(withPreviews);
}

function normalizeEnrichedForumReplyContext(replyTo) {
    if (replyTo === null || replyTo === undefined) {
        return null;
    }
    const messageId = serializeStoredSequenceId(replyTo.id);
    if (!messageId) {
        throw new Error('Forum reply context requires id');
    }
    return {
        messageId,
        authorId: replyTo.userId === null || replyTo.userId === undefined ? null : String(replyTo.userId),
        authorDisplayName: String(replyTo.userDisplayName || 'Unknown'),
        content: String(replyTo.text ?? '')
    };
}

function requireEnrichedForumMessage(message) {
    const threadId = serializeStoredSequenceId(message?.forumThreadId);
    const roomId = parseUuidId(message?.roomId);
    const messageId = serializeStoredSequenceId(message?.id);
    if (!messageId || !roomId || !threadId) {
        throw new Error('Forum message DTO requires messageId, roomId, and threadId');
    }
    return {
        messageId,
        roomId,
        threadId,
        authorId: message.userId === null || message.userId === undefined ? null : String(message.userId),
        authorDisplayName: String(message.userDisplayName || 'Unknown'),
        avatarUrl: message.avatarUrl ?? null,
        avatarVersion: message.avatarVersion ?? null,
        avatarHash: message.avatarHash ?? null,
        avatarMimeType: message.avatarMimeType ?? null,
        avatarFileSize: message.avatarFileSize ?? null,
        avatarUpdatedAt: message.avatarUpdatedAt ?? null,
        content: String(message.message ?? ''),
        type: String(message.type || 'text'),
        createdAt: message.createdAt ?? null,
        editedAt: message.editedAt ?? null,
        editedBy: message.editedBy ?? null,
        deletedAt: message.deletedAt ?? null,
        deletedBy: message.deletedBy ?? null,
        replyToMessageId: serializeStoredSequenceId(message.replyToId),
        replyTo: normalizeEnrichedForumReplyContext(message.replyTo),
        metadata: message.metadata ?? null,
        mentions: Array.isArray(message.mentions) ? message.mentions : [],
        reactions: Array.isArray(message.reactions) ? message.reactions : [],
        attachments: Array.isArray(message.attachments) ? message.attachments : [],
        linkPreviews: Array.isArray(message.linkPreviews) ? message.linkPreviews : [],
        ...(message.pollMetadata ? { pollMetadata: message.pollMetadata } : {}),
        ...(message.pollResults ? { pollResults: message.pollResults } : {}),
        isOwn: message.isOwn === true
    };
}

class ForumBaseHandler extends BaseHandler {
    constructor(handlerName) {
        super();
        this.handlerName = handlerName;
        this.requiredPermissions = [];
        this.auditLog = true;
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        requireForumData(message, message?.event);
    }

    async handleError(socket, message, context, error) {
        if (error.code === CONVERSATION_ACCESS_DENIED_CODE) return await super.handleError(socket, message, context, error);
        let code = 'INTERNAL_ERROR';
        if (error.message.includes('required') || error.message.includes('must be') || error.message.includes('No forum')) {
            code = 'BAD_REQUEST';
        } else if (error.message.includes('not found')) {
            code = 'NOT_FOUND';
        } else if (error.message.includes('Required permission missing') || error.message.includes('locked')) {
            code = 'FORBIDDEN';
        }
        if (typeof error.code !== 'string' || !error.code) {
            error.code = code;
        }

        logSocketHandlerError(logger, `${this.handlerName} error:`, {
            error: error.message,
            stack: error.stack,
            userId: context.user?.id,
            messageType: message?.event
        }, error);

        await sendError(socket, {
            code: error.code,
            message: error.message,
            id: message?.id
        });
    }

    async logForumAction(context, action, targetType, targetId, data = {}) {
        await logAudit({
            actorId: context.user.id,
            action,
            targetType,
            targetId,
            data: {
                handlerName: this.handlerName,
                ...data
            }
        });
    }

    async sendForumSuccess(socket, event, data, id) {
        return this.sendSuccess(socket, {
            event,
            data: validateForumResponseData(event, data),
            id
        });
    }
}

export class GetForumSnapshotHandler extends ForumBaseHandler {
    constructor() {
        super('GetForumSnapshotHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FORUM_READ;
        this.auditLog = false;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'getForumSnapshot');
        const roomId = normalizeString(data.roomId, 'roomId');
        await assertCanReadForumRoom(context.user.id, roomId, 'read');
        const snapshot = await forumDb.getForumSnapshot(roomId);
        await this.sendForumSuccess(socket, 'getForumSnapshot', snapshot, message.id);
        return snapshot;
    }
}

export class CreateForumBoardHandler extends ForumBaseHandler {
    constructor() {
        super('CreateForumBoardHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FORUM_WRITE;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'createForumBoard');
        const room = await forumDb.getForumRoomById(data.roomId);
        await assertCanManageForumRoom(context.user.id, room.roomId);
        const board = await forumDb.createForumBoard({
            roomId: room.roomId,
            name: data.name,
            description: data.description,
            sortOrder: data.sortOrder,
            createdBy: context.user.id
        });
        await this.sendForumSuccess(socket, 'forumBoardCreated', board, message.id);
        await broadcastForumEvent(room.roomId, 'forumBoardCreated', createStaticForumEventData(board), socket);
        return board;
    }

    async logAction(socket, message, context, result) {
        await this.logForumAction(context, 'ws.forum_board_create', 'forum_board', result.boardId, result);
    }
}

export class UpdateForumBoardHandler extends ForumBaseHandler {
    constructor() {
        super('UpdateForumBoardHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FORUM_WRITE;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'updateForumBoard');
        const board = await forumDb.getBoardById(data.boardId);
        await assertCanManageForumRoom(context.user.id, board.roomId);
        const updated = await forumDb.updateForumBoard(board.boardId, {
            name: data.name,
            description: data.description,
            sortOrder: data.sortOrder
        });
        await this.sendForumSuccess(socket, 'forumBoardUpdated', updated, message.id);
        await broadcastForumEvent(board.roomId, 'forumBoardUpdated', createStaticForumEventData(updated), socket);
        return updated;
    }

    async logAction(socket, message, context, result) {
        await this.logForumAction(context, 'ws.forum_board_update', 'forum_board', result.boardId, result);
    }
}

export class DeleteForumBoardHandler extends ForumBaseHandler {
    constructor() {
        super('DeleteForumBoardHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FORUM_WRITE;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'deleteForumBoard');
        const board = await forumDb.getBoardById(data.boardId);
        await assertCanManageForumRoom(context.user.id, board.roomId);
        const result = await forumDb.deleteForumBoard(board.boardId);
        await this.sendForumSuccess(socket, 'forumBoardDeleted', result, message.id);
        await broadcastForumEvent(board.roomId, 'forumBoardDeleted', createStaticForumEventData(result), socket);
        wakePeriodicSweep(LINK_PREVIEW_MAINTENANCE_SWEEP);
        return result;
    }

    async logAction(socket, message, context, result) {
        await this.logForumAction(context, 'ws.forum_board_delete', 'forum_board', result.boardId, result);
    }
}

export class CreateForumThreadHandler extends ForumBaseHandler {
    constructor() {
        super('CreateForumThreadHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FORUM_WRITE;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'createForumThread');
        const board = await forumDb.getBoardById(data.boardId);
        await assertCanSendForumMessage(context.user.id, board.roomId);
        const policy = await loadRoomChatPolicy(db(), board.roomId);
        assertForumWriteAllowedByChatSettings({ policy, operation: 'thread', message: data.message, replyToId: null });
        const result = await forumDb.createForumThread({
            boardId: board.boardId,
            title: data.title,
            message: data.message,
            linkPreviewReferences: linkPreviewService.extractMessageReferences(data.message),
            metadata: data.metadata,
            createdBy: context.user.id
        });
        const rootMessage = await enrichForumMessage(result.rootMessage, context.user.id, socket);
        const payload = {
            thread: result.thread,
            rootMessage
        };
        await this.sendForumSuccess(socket, 'forumThreadCreated', payload, message.id);
        await broadcastForumEvent(board.roomId, 'forumThreadCreated', async (userIds) => new Map(
            await Promise.all(userIds.map(async (viewerUserId) => [viewerUserId, {
                thread: result.thread,
                rootMessage: await enrichForumMessage(result.rootMessage, viewerUserId, null)
            }]))
        ), socket);
        wakePeriodicSweep(LINK_PREVIEW_MAINTENANCE_SWEEP);
        return payload;
    }

    async logAction(socket, message, context, result) {
        await this.logForumAction(context, 'ws.forum_thread_create', 'forum_thread', result.thread.threadId, {
            boardId: result.thread.boardId
        });
    }
}

export class UpdateForumThreadHandler extends ForumBaseHandler {
    constructor() {
        super('UpdateForumThreadHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FORUM_WRITE;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'updateForumThread');
        const thread = await forumDb.getThreadById(data.threadId);
        await assertCanManageForumRoom(context.user.id, thread.roomId);
        const updated = await forumDb.updateForumThread(thread.threadId, {
            title: data.title,
            pinned: data.pinned,
            locked: data.locked
        });
        await this.sendForumSuccess(socket, 'forumThreadUpdated', updated, message.id);
        await broadcastForumEvent(thread.roomId, 'forumThreadUpdated', createStaticForumEventData(updated), socket);
        return updated;
    }

    async logAction(socket, message, context, result) {
        await this.logForumAction(context, 'ws.forum_thread_update', 'forum_thread', result.threadId, result);
    }
}

export class DeleteForumThreadHandler extends ForumBaseHandler {
    constructor() {
        super('DeleteForumThreadHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FORUM_WRITE;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'deleteForumThread');
        const thread = await forumDb.getThreadById(data.threadId);
        await assertCanManageForumRoom(context.user.id, thread.roomId);
        const result = await forumDb.deleteForumThread(thread.threadId);
        await this.sendForumSuccess(socket, 'forumThreadDeleted', result, message.id);
        await broadcastForumEvent(thread.roomId, 'forumThreadDeleted', createStaticForumEventData(result), socket);
        wakePeriodicSweep(LINK_PREVIEW_MAINTENANCE_SWEEP);
        return result;
    }

    async logAction(socket, message, context, result) {
        await this.logForumAction(context, 'ws.forum_thread_delete', 'forum_thread', result.threadId, result);
    }
}

export class DeleteForumReplyHandler extends ForumBaseHandler {
    constructor() {
        super('DeleteForumReplyHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FORUM_WRITE;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'deleteForumReply');
        const roomId = normalizeString(data.roomId, 'deleteForumReply.roomId');
        const messageId = normalizePositiveInteger(data.messageId, 'deleteForumReply.messageId');
        const target = await chatDb.getMessageById(messageId);
        if (!target || String(target.room_id) !== roomId || !target.forum_thread_id) {
            throw new Error('Forum reply not found');
        }
        const thread = await forumDb.getThreadById(target.forum_thread_id);
        if (String(thread.rootMessageId) === String(messageId)) {
            throw new Error('Cannot delete a forum thread root message; use deleteForumThread');
        }
        await assertCanReadForumRoom(context.user.id, roomId, 'read');

        const requiredPermission = String(target.user_id) === String(context.user.id)
            ? 'chat.message.delete_own'
            : 'chat.message.delete_any';
        const checker = createPermissionChecker({ cacheMode: 'shared' });
        if (!await checker.can(context.user.id, requiredPermission, roomId)) {
            const error = new Error(`Required permission missing: ${requiredPermission} for deleteForumReply`);
            error.code = 'FORBIDDEN';
            throw error;
        }

        const deleted = await chatDb.deleteMessage(messageId, context.user.id);
        const payload = {
            messageId: String(messageId),
            roomId,
            deletedBy: String(context.user.id),
            deletedAt: isoTimestamp(deleted.deleted_at, 'chatMessage.deletedAt')
        };
        await this.sendForumSuccess(socket, 'chatMessageDeleted', payload, message.id);
        await broadcastForumEvent(roomId, 'chatMessageDeleted', createStaticForumEventData(payload), socket);
        wakePeriodicSweep(LINK_PREVIEW_MAINTENANCE_SWEEP);
        return payload;
    }

    async logAction(socket, message, context, result) {
        await this.logForumAction(context, 'ws.forum_reply_delete', 'chat_message', result.messageId, {
            roomId: result.roomId
        });
    }
}

export class GetForumThreadSnapshotHandler extends ForumBaseHandler {
    constructor() {
        super('GetForumThreadSnapshotHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FORUM_READ;
        this.auditLog = false;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'getForumThreadSnapshot');
        const thread = await forumDb.getThreadById(data.threadId);
        await assertCanReadForumRoom(context.user.id, thread.roomId, 'read');
        const snapshot = await forumDb.getForumThreadSnapshot({
            threadId: thread.threadId,
            userId: context.user.id,
            limit: normalizeLimit(data.limit)
        });
        const messages = await enrichForumMessages(snapshot.messages, context.user.id, socket);
        const payload = {
            thread: snapshot.thread,
            messages,
            readState: snapshot.readState,
            page: snapshot.page
        };
        await this.sendForumSuccess(socket, 'getForumThreadSnapshot', payload, message.id);
        return payload;
    }
}

export class GetForumThreadHistoryPageHandler extends ForumBaseHandler {
    constructor() {
        super('GetForumThreadHistoryPageHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FORUM_READ;
        this.auditLog = false;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'getForumThreadHistoryPage');
        const requestPage = assertExactObject(data.page, 'getForumThreadHistoryPage data.page', FORUM_HISTORY_PAGE_FIELDS);
        const thread = await forumDb.getThreadById(data.threadId);
        await assertCanReadForumRoom(context.user.id, thread.roomId, 'history');
        if (requestPage.direction !== 'before') {
            throw new Error('page.direction must be before');
        }
        const page = await forumDb.getForumThreadHistoryPage({
            threadId: thread.threadId,
            userId: context.user.id,
            page: {
                direction: 'before',
                anchorMessageId: normalizePositiveInteger(requestPage.anchorMessageId, 'page.anchorMessageId')
            },
            limit: normalizeLimit(data.limit)
        });
        const messages = await enrichForumMessages(page.messages, context.user.id, socket);
        const payload = {
            threadId: page.threadId,
            roomId: page.roomId,
            messages,
            page: page.page
        };
        await this.sendForumSuccess(socket, 'getForumThreadHistoryPage', payload, message.id);
        return payload;
    }
}

export class CreateForumReplyHandler extends ForumBaseHandler {
    constructor() {
        super('CreateForumReplyHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FORUM_WRITE;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'createForumReply');
        const thread = await forumDb.getThreadById(data.threadId);
        await assertCanSendForumMessage(context.user.id, thread.roomId);
        const policy = await loadRoomChatPolicy(db(), thread.roomId);
        assertForumWriteAllowedByChatSettings({ policy, operation: 'reply', message: data.message, replyToId: data.replyToId });
        const result = await forumDb.createForumReply({
            threadId: thread.threadId,
            message: data.message,
            linkPreviewReferences: linkPreviewService.extractMessageReferences(data.message),
            metadata: data.metadata,
            replyToId: data.replyToId,
            createdBy: context.user.id
        });
        const enrichedMessage = await enrichForumMessage(result.message, context.user.id, socket);
        const payload = {
            thread: result.thread,
            message: enrichedMessage
        };
        await this.sendForumSuccess(socket, 'forumReplyCreated', payload, message.id);
        await broadcastForumEvent(thread.roomId, 'forumReplyCreated', async (userIds) => new Map(
            await Promise.all(userIds.map(async (viewerUserId) => [viewerUserId, {
                thread: result.thread,
                message: await enrichForumMessage(result.message, viewerUserId, null)
            }]))
        ), socket);
        wakePeriodicSweep(LINK_PREVIEW_MAINTENANCE_SWEEP);
        return payload;
    }

    async logAction(socket, message, context, result) {
        await this.logForumAction(context, 'ws.forum_reply_create', 'chat_message', result.message.id, {
            threadId: result.thread.threadId
        });
    }
}

export class CreateForumPollReplyHandler extends ForumBaseHandler {
    constructor() {
        super('CreateForumPollReplyHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FORUM_WRITE;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'createForumPollReply');
        const thread = await forumDb.getThreadById(data.threadId);
        await assertCanSendForumMessage(context.user.id, thread.roomId);
        const requestedHours = Number(data.timeLimitHours);
        const hours = Math.min(Math.max(1, Number.isFinite(requestedHours) ? requestedHours : 24), 720);
        const expiresAt = new Date(Date.now() + hours * 3600_000).toISOString();
        const result = await forumDb.createForumPollReply({
            threadId: thread.threadId,
            question: data.question,
            linkPreviewReferences: linkPreviewService.extractMessageReferences(data.question),
            options: data.options,
            multiChoice: data.multiChoice === true,
            anonymous: data.anonymous === true,
            hiddenResults: data.hiddenResults === true,
            expiresAt,
            createdBy: context.user.id
        });
        const enrichedMessage = await enrichForumMessage(result.message, context.user.id, socket);
        const payload = {
            thread: result.thread,
            message: enrichedMessage
        };
        await this.sendForumSuccess(socket, 'forumReplyCreated', payload, message.id);
        await broadcastForumEvent(thread.roomId, 'forumReplyCreated', async (userIds) => new Map(
            await Promise.all(userIds.map(async (viewerUserId) => [viewerUserId, {
                thread: result.thread,
                message: await enrichForumMessage(result.message, viewerUserId, null)
            }]))
        ), socket);
        wakePeriodicSweep(LINK_PREVIEW_MAINTENANCE_SWEEP);
        return payload;
    }

    async logAction(socket, message, context, result) {
        await this.logForumAction(context, 'ws.forum_poll_reply_create', 'chat_message', result.message.id, {
            threadId: result.thread.threadId
        });
    }
}

export class UploadForumFileAttachmentHandler extends ForumBaseHandler {
    constructor() {
        super('UploadForumFileAttachmentHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FILE_UPLOAD;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'uploadForumFileAttachment');
        if (
            socket.pendingEncryptedUploadId ||
            socket.activeEncryptedUploadSessionId ||
            socket.pendingForumUploadId ||
            socket.activeForumUploadSession
        ) {
            throw Object.assign(new Error('Another upload is in progress'), { code: UPLOAD_CHUNK_REFUSAL_CODES.socketBusy });
        }
        const filename = normalizeString(data.filename, 'uploadForumFileAttachment.filename');
        const mimeType = normalizeString(data.mimeType, 'uploadForumFileAttachment.mimeType');
        const size = normalizePositiveInteger(data.size, 'uploadForumFileAttachment.size');
        const serverMaxPlaintextBytes = await getRoomAttachmentMaxPlaintextBytes();
        const target = await loadForumAttachmentTarget({
            roomId: data.roomId,
            messageId: data.messageId,
            userId: context.user.id,
            byteSize: size,
            serverMaxPlaintextBytes
        });
        if (!isSocketOpen(socket)) {
            throw new Error('Forum attachment upload socket closed during initialization');
        }

        const validation = await fileHandler.validateFileUpload({ filename, mimeType, size, userId: String(context.user.id) }, { maxFileSize: target.maxFileSize });
        if (!validation.valid) throw Object.assign(new Error(validation.error), { code: UPLOAD_CHUNK_REFUSAL_CODES.invalidFile });
        const reservation = await uploadStorageAdmission.reserve({ declaredBytes: size, destination: UPLOAD_DESTINATIONS.databaseChunks });
        let blobId;
        try {
            blobId = await createStagingBlob({ byteSize: size, chunkCount: Math.ceil(size / ROOM_UPLOAD_CHUNK_BYTES) });
        } catch (error) {
            reservation.release();
            throw error;
        }
        if (!isSocketOpen(socket)) {
            try { await deleteBlob(blobId); } finally { reservation.release(); }
            return null;
        }
        const uploadId = crypto.randomUUID();
        const session = {
            uploadId,
            userId: String(context.user.id),
            roomId: target.roomId,
            messageId: target.messageId,
            filename,
            mimeType,
            size,
            maxFileSize: target.maxFileSize,
            expiresAtMs: 0,
            expiryTimer: null,
            binaryPromise: null,
            validation,
            nextChunkIndex: 0,
            writtenBytes: 0,
            blobId,
            reservation,
            stored: false,
            adopted: false,
            work: Promise.resolve()
        };
        bindForumFileUploadSession(socket, session);
        const payload = {
            uploadId,
            expiresAt: new Date(session.expiresAtMs).toISOString(),
            filename,
            size,
            mimeType
        };
        try {
            await this.sendForumSuccess(socket, 'fileUploadSessionCreated', payload, message.id);
        } catch (error) {
            await retireForumFileUploadSession(socket, uploadId);
            throw error;
        }
        return payload;
    }
}

export class FinalizeForumFileAttachmentUploadHandler extends ForumBaseHandler {
    constructor() {
        super('FinalizeForumFileAttachmentUploadHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FORUM_WRITE;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'finalizeForumFileAttachmentUpload');
        const session = requireActiveForumUploadSession(socket, data.uploadId, context.user.id);
        try {
            if (!session.binaryPromise) {
                throw new Error('Forum attachment upload binary has not been received');
            }
            await session.binaryPromise;
            const commit = storeForumFileAttachment({
                session,
                userId: context.user.id
            });
            session.work = commit.then(() => { session.adopted = true; }, () => undefined);
            const payload = await commit;
            await this.sendForumSuccess(socket, 'fileUploaded', payload, message.id);
            await broadcastForumEvent(payload.roomId, 'fileUploaded', createStaticForumEventData(payload), socket);
            return payload;
        } finally {
            await retireForumFileUploadSession(socket, session.uploadId);
        }
    }

    async logAction(socket, message, context, result) {
        await this.logForumAction(context, 'ws.forum_file_upload', 'chat_message', result.messageId, {
            roomId: result.roomId,
            uploadId: result.uploadId,
            fileId: result.file?.id || null
        });
    }
}

export class DiscardForumFileAttachmentUploadHandler extends ForumBaseHandler {
    constructor() {
        super('DiscardForumFileAttachmentUploadHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FORUM_WRITE;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'discardForumFileAttachmentUpload');
        const uploadId = parseUuidId(data.uploadId, 'forum uploadId');
        const activeSession = socket.activeForumUploadSession;
        const receipt = socket.terminalForumUploadSession;
        const target = activeSession?.uploadId === uploadId ? activeSession : receipt?.uploadId === uploadId ? receipt : null;
        if (target && target.userId !== String(context.user.id)) {
            throw new Error('Forum attachment upload session belongs to another user');
        }
        let discarded = false;
        if (activeSession?.uploadId === uploadId) {
            discarded = Date.now() < activeSession.expiresAtMs;
            await retireForumFileUploadSession(socket, uploadId);
        }
        const session = target ?? { uploadId };
        const payload = {
            uploadId: session.uploadId,
            discarded: discarded === true
        };
        await this.sendForumSuccess(socket, 'fileUploadDiscarded', payload, message.id);
        return payload;
    }
}

export class AddForumReactionHandler extends ForumBaseHandler {
    constructor() {
        super('AddForumReactionHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FORUM_WRITE;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'addForumReaction');
        const target = await loadForumReactionTarget({
            roomId: data.roomId,
            messageId: data.messageId,
            userId: context.user.id,
            action: 'addForumReaction'
        });
        const policy = await loadRoomChatPolicy(db(), target.roomId);
        assertForumWriteAllowedByChatSettings({ policy, operation: 'reaction.add' });
        const reaction = normalizeString(data.reaction, 'addForumReaction.reaction');
        await chatDb.addReaction(target.messageId, context.user.id, reaction);
        const payload = await buildForumReactionPayload({
            target,
            reaction,
            userId: context.user.id,
            userDisplayName: resolveContextUserDisplayName(context.user)
        });
        await this.sendForumSuccess(socket, 'reactionAdded', payload, message.id);
        await broadcastForumEvent(target.roomId, 'reactionAdded', createStaticForumEventData(payload), socket);
        return payload;
    }

    async logAction(socket, message, context, result) {
        await this.logForumAction(context, 'ws.forum_reaction_add', 'chat_message', result.messageId, {
            roomId: result.roomId,
            forumThreadId: result.forumThreadId,
            reaction: result.reaction
        });
    }
}

export class RemoveForumReactionHandler extends ForumBaseHandler {
    constructor() {
        super('RemoveForumReactionHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FORUM_WRITE;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'removeForumReaction');
        const target = await loadForumReactionTarget({
            roomId: data.roomId,
            messageId: data.messageId,
            userId: context.user.id,
            action: 'removeForumReaction'
        });
        const reaction = normalizeString(data.reaction, 'removeForumReaction.reaction');
        await chatDb.removeReaction(target.messageId, context.user.id, reaction);
        const payload = await buildForumReactionPayload({
            target,
            reaction,
            userId: context.user.id,
            userDisplayName: resolveContextUserDisplayName(context.user)
        });
        await this.sendForumSuccess(socket, 'reactionRemoved', payload, message.id);
        await broadcastForumEvent(target.roomId, 'reactionRemoved', createStaticForumEventData(payload), socket);
        return payload;
    }

    async logAction(socket, message, context, result) {
        await this.logForumAction(context, 'ws.forum_reaction_remove', 'chat_message', result.messageId, {
            roomId: result.roomId,
            forumThreadId: result.forumThreadId,
            reaction: result.reaction
        });
    }
}

export class VoteForumPollHandler extends ForumBaseHandler {
    constructor() {
        super('VoteForumPollHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FORUM_WRITE;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'votePoll');
        const pollMessage = await loadRoomKeyedForumPollMessage({
            roomId: data.roomId,
            messageId: data.messageId,
            userId: context.user.id,
            action: 'votePoll'
        });
        await assertCanSendForumMessage(context.user.id, String(pollMessage.room_id));
        const metadata = requireForumPollMetadata(pollMessage);
        const optionIndex = normalizeNonNegativeInteger(data.optionIndex, 'votePoll.optionIndex');
        if (optionIndex >= metadata.options.length) {
            throw new Error('Forum poll optionIndex is outside the poll option range');
        }

        const vote = await chatDb.votePoll(
            pollMessage.id,
            context.user.id,
            optionIndex
        );
        const payload = await buildForumPollEventPayload({
            message: pollMessage,
            userId: context.user.id,
            action: vote.action,
            optionIndex: vote.optionIndex
        });
        await this.sendForumSuccess(socket, 'pollVoteResult', payload, message.id);
        await broadcastForumEvent(String(pollMessage.room_id), 'pollVoteUpdate', async (userIds) => {
            const resultsByUser = await chatDb.getPollResultsForUsers(pollMessage.id, userIds);
            const redactActor = metadata.anonymous === true
                || (metadata.hiddenResults === true && metadata.closed !== true);
            return new Map(userIds.map((viewerUserId) => [viewerUserId, {
                ...payload,
                action: redactActor ? 'updated' : payload.action,
                voterId: redactActor ? null : payload.voterId,
                optionIndex: redactActor ? null : payload.optionIndex,
                results: resultsByUser.get(viewerUserId)
            }]));
        }, socket);
        return payload;
    }

    async logAction(socket, message, context, result) {
        await this.logForumAction(context, 'ws.forum_poll_vote', 'chat_message', result.messageId, {
            roomId: result.roomId,
            forumThreadId: result.forumThreadId,
            optionIndex: result.optionIndex,
            action: result.action
        });
    }
}

export class GetForumPollResultsHandler extends ForumBaseHandler {
    constructor() {
        super('GetForumPollResultsHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FORUM_READ;
        this.auditLog = false;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'getPollResults');
        const pollMessage = await loadRoomKeyedForumPollMessage({
            roomId: data.roomId,
            messageId: data.messageId,
            userId: context.user.id,
            action: 'getPollResults'
        });
        requireForumPollMetadata(pollMessage);
        const payload = await buildForumPollEventPayload({
            message: pollMessage,
            userId: context.user.id,
            action: 'results',
            optionIndex: null
        });
        await this.sendForumSuccess(socket, 'pollResults', payload, message.id);
        return payload;
    }
}

export class MarkForumThreadReadHandler extends ForumBaseHandler {
    constructor() {
        super('MarkForumThreadReadHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FORUM_WRITE;
        this.auditLog = false;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'markForumThreadRead');
        const thread = await forumDb.getThreadById(data.threadId);
        await assertCanReadForumRoom(context.user.id, thread.roomId, 'mark_read');
        const readState = await forumDb.markForumThreadRead({
            threadId: thread.threadId,
            userId: context.user.id,
            lastReadMessageId: data.lastReadMessageId
        });
        const payload = {
            ...readState,
            roomId: thread.roomId
        };
        await this.sendForumSuccess(socket, 'forumThreadRead', payload, message.id);
        return payload;
    }
}

export class GetForumUnreadCountsHandler extends ForumBaseHandler {
    constructor() {
        super('GetForumUnreadCountsHandler');
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FORUM_READ;
        this.auditLog = false;
    }

    async execute(socket, message, context) {
        const data = requireForumData(message, 'getForumUnreadCounts');
        const roomId = normalizeString(data.roomId, 'roomId');
        await assertCanReadForumRoom(context.user.id, roomId, 'unread');
        const counts = await forumDb.getForumUnreadCounts({
            roomId,
            userId: context.user.id
        });
        await this.sendForumSuccess(socket, 'getForumUnreadCounts', counts, message.id);
        return counts;
    }
}

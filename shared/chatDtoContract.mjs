export const SYSTEM_NOTICE_METADATA_KEYS = Object.freeze(['e2eeProtocolControl', 'e2eeRoomSecurityNotice']);

export function withoutSystemNoticeMetadata(metadata) {
    return Object.fromEntries(Object.entries(metadata).filter(([key]) => !SYSTEM_NOTICE_METADATA_KEYS.includes(key)));
}

import { arrayOfIds, assertDeclaredIdFields, nullableId, parseBetterAuthId, parseChatMessageId, parseMessageAttachmentId, parseCallRoomId, parseSequenceIdText, parseUuidId } from './idFamilyContract.mjs';
import {
    getForbiddenRoomDTOFields
} from './roomDtoForbiddenFields.mjs';

export const ROOM_CHAT_REFUSAL_CODES = Object.freeze({
    reactionsDisabled: 'ROOM_CHAT_REACTIONS_DISABLED',
    repliesDisabled: 'ROOM_CHAT_REPLIES_DISABLED',
    editsDisabled: 'ROOM_CHAT_EDITS_DISABLED',
    editWindowClosed: 'ROOM_CHAT_EDIT_WINDOW_CLOSED',
    messageTooLong: 'ROOM_CHAT_MESSAGE_TOO_LONG'
});
export const ROOM_CHAT_SETTING_LIMITS = Object.freeze({ retentionDaysMax: 3650, editTimeLimitMinutesMax: 1440 });

export const CHAT_MESSAGE_MAX_LENGTH = 16000;
export const CHAT_DTO_STRUCTURE_MAX_DEPTH = 128;
export const CHAT_DTO_STRUCTURE_MAX_NODES = 50000;

export const SEARCH_RESULT_USER_DTO_FIELDS = Object.freeze([
    'id',
    'name',
    'displayName',
    'status',
    'avatarUrl',
    'avatarVersion',
    'avatarHash',
    'avatarMimeType',
    'avatarFileSize',
    'avatarUpdatedAt'
]);
export const SEARCH_RESULTS_DTO_FIELDS = Object.freeze(['users']);
export const PRIVATE_ROOM_ADD_CANDIDATES_DTO_FIELDS = Object.freeze(['roomId', 'candidates']);
export const PENDING_PRIVATE_ROOM_INVITE_DTO_FIELDS = Object.freeze([
    'authorizationId',
    'roomId',
    'targetUserId',
    'targetMembershipGeneration',
    'authorizingOwnerUserId',
    'authorizingOwnerDeviceId',
    'authorizedAt',
    'status'
]);
export const PENDING_PRIVATE_ROOM_INVITE_PAGE_REQUEST_FIELDS = Object.freeze([
    'afterAuthorizedAt',
    'afterAuthorizationId',
    'limit'
]);
export const PENDING_PRIVATE_ROOM_INVITE_PAGE_DTO_FIELDS = Object.freeze(['invites', 'hasMore']);
export const PENDING_PRIVATE_ROOM_INVITE_PAGE_MAX = 100;
export const ROOM_POLICY_MEMBER_REMOVED_DTO_FIELDS = Object.freeze([
    'roomId',
    'userId',
    'role',
    'userDisplayName',
    'roomAccessRetained'
]);
const CHAT_MESSAGE_DTO_FIELDS = Object.freeze([
    'id',
    'clientEventId',
    'roomId',
    'forumThreadId',
    'userId',
    'userDisplayName',
    'avatarUrl',
    'avatarVersion',
    'avatarHash',
    'avatarMimeType',
    'avatarFileSize',
    'avatarUpdatedAt',
    'message',
    'type',
    'createdAt',
    'editedAt',
    'editedBy',
    'deletedAt',
    'deletedBy',
    'replyToId',
    'replyTo',
    'metadata',
    'mentions',
    'reactions',
    'attachments',
    'linkPreviews',
    'pollMetadata',
    'pollResults',
    'isOwn',
    'e2ee',
    'source',
    'owner'
]);

const CHAT_MESSAGE_EDITED_DTO_FIELDS = Object.freeze([
    'messageId',
    'roomId',
    'message',
    'editedAt',
    'editedBy',
    'normalizedMessage'
]);

const CHAT_MESSAGE_DELETED_DTO_FIELDS = Object.freeze([
    'messageId',
    'roomId',
    'deletedBy',
    'deletedAt'
]);

const CHAT_MESSAGE_DELETED_FOR_ME_DTO_FIELDS = Object.freeze([
    'messageId',
    'roomId'
]);

export const ROOM_CHAT_POLICY_FIELDS = Object.freeze([
    'chatPolicyRevision', 'allowReactions', 'allowReplies', 'allowEdits', 'editTimeLimitMinutes', 'maxMessageLength'
]);
const ROOM_CHAT_POLICY_VALIDATORS = Object.freeze({
    chatPolicyRevision: (value) => Number.isSafeInteger(value) && value >= 0,
    allowReactions: (value) => typeof value === 'boolean',
    allowReplies: (value) => typeof value === 'boolean',
    allowEdits: (value) => typeof value === 'boolean',
    editTimeLimitMinutes: (value) => Number.isSafeInteger(value) && value >= 0,
    maxMessageLength: (value) => Number.isSafeInteger(value) && value > 0
});
const CHAT_PERMISSIONS_RESOLVED_DTO_FIELDS = Object.freeze(['roomId', 'canDeleteOwn', 'canDeleteAny', ...ROOM_CHAT_POLICY_FIELDS]);
const ROOM_CHAT_POLICY_CHANGED_DTO_FIELDS = Object.freeze(['roomId', ...ROOM_CHAT_POLICY_FIELDS]);

const CHAT_REACTION_DTO_FIELDS = Object.freeze([
    'messageId',
    'roomId',
    'forumThreadId',
    'reaction',
    'userId',
    'userDisplayName',
    'count',
    'success'
]);

const MESSAGE_REACTION_DTO_FIELDS = Object.freeze([
    'emoji',
    'count',
    'users',
    'userIds',
    'userReacted'
]);

const MESSAGE_READ_UPDATE_DTO_FIELDS = Object.freeze([
    'roomId',
    'lastReadMessageId',
    'readByUserId',
    'readByUserName',
    'readAt',
    'unreadCount'
]);

const MESSAGES_READ_DTO_FIELDS = Object.freeze([
    'roomId',
    'lastReadMessageId',
    'readAt',
    'unreadCount'
]);

const CONVERSATION_READ_STATE_DTO_FIELDS = Object.freeze([
    'lastReadMessageId',
    'unreadCount',
    'unreadCountAsOfMessageId'
]);

const CONVERSATION_PAGE_DTO_FIELDS = Object.freeze([
    'direction',
    'hasMoreBefore',
    'hasMoreAfter',
    'oldestMessageId',
    'newestMessageId',
    // Raw paging cursor from the full server page. Absent on forum pages,
    // which share this normalizer and do not paginate by group sequence.
    'oldestGroupSequence',
    'newestGroupSequence'
]);

const CONVERSATION_SNAPSHOT_DTO_FIELDS = Object.freeze([
    'roomId',
    'messages',
    'readState',
    'page',
    'undecryptableHistoryEventCount',
]);

const CONVERSATION_HISTORY_PAGE_DTO_FIELDS = Object.freeze([
    'roomId',
    'messages',
    'page',
    'undecryptableHistoryEventCount',
]);

const CONVERSATION_READ_DTO_FIELDS = Object.freeze([
    'roomId',
    'lastReadMessageId',
    'unreadCount',
    'readAt'
]);

const CONVERSATION_CALL_DTO_FIELDS = Object.freeze([
    'callId',
    'roomId',
    'roomType',
    'sfuRoomId',
    'title',
    'status',
    'startedByUserId',
    'startedAt',
    'participantUserIds',
    'ringingUserIds',
    'declinedUserIds',
    'unansweredUserIds'
]);

const MESSAGE_DELIVERY_DTO_FIELDS = Object.freeze([
    'roomId',
    'messageId',
    'deliveredToUserId',
    'deliveredAt'
]);

const FILE_UPLOAD_SESSION_DTO_FIELDS = Object.freeze([
    'uploadId',
    'expiresAt',
    'filename',
    'size',
    'mimeType'
]);

const FILE_UPLOAD_COMPLETED_DTO_FIELDS = Object.freeze([
    'uploadId',
    'messageId',
    'roomId',
    'success',
    'file'
]);

const FILE_UPLOAD_DISCARDED_DTO_FIELDS = Object.freeze([
    'uploadId',
    'discarded'
]);

const MESSAGE_ATTACHMENT_DTO_FIELDS = Object.freeze([
    'id',
    'roomId',
    'filename',
    'size',
    'mimeType',
    'uploadedAt',
    'uploadedBy',
    'hasThumbnail',
    'downloadUrl',
    'e2ee'
]);

const MESSAGE_ATTACHMENT_LIST_DTO_FIELDS = Object.freeze([
    'messageId',
    'roomId',
    'attachments',
    'totalCount',
    'totalSize'
]);

const MESSAGE_FILE_ATTACHED_DTO_FIELDS = Object.freeze([
    'messageId',
    'roomId',
    'file',
    'uploadedBy',
    'uploadedAt'
]);

const MESSAGE_ATTACHMENT_DELETED_DTO_FIELDS = Object.freeze([
    'fileId',
    'filename',
    'messageId',
    'roomId',
    'deletedBy',
    'deletedByName',
    'deletedAt'
]);

const LINK_PREVIEW_DTO_FIELDS = Object.freeze([
    'url',
    'title',
    'description',
    'image',
    'domain',
    'favicon',
    'type',
    'siteName',
    'embed'
]);

const LINK_PREVIEW_EMBED_DTO_FIELDS = Object.freeze([
    'provider',
    'type',
    'url',
    'embedUrl',
    'originalUrl',
    'title',
    'thumbnail',
    'width',
    'height',
    'aspectRatio',
    'html',
    'oembedType',
    'authorName',
    'authorUrl'
]);

const LINK_PREVIEW_RESPONSE_DTO_FIELDS = Object.freeze([
    'messageId',
    'roomId',
    'url',
    'preview',
    'requestedAt'
]);

const POLL_METADATA_DTO_FIELDS = Object.freeze([
    'question',
    'options',
    'multiChoice',
    'anonymous',
    'hiddenResults',
    'expiresAt',
    'closed',
    'closedAt'
]);

const POLL_EVENT_DTO_FIELDS = Object.freeze([
    'messageId',
    'roomId',
    'forumThreadId',
    'success',
    'action',
    'voterId',
    'optionIndex',
    'results',
    'closedAt'
]);

const FORUM_BOARD_DTO_FIELDS = Object.freeze([
    'boardId',
    'roomId',
    'name',
    'description',
    'sortOrder',
    'createdBy',
    'createdAt',
    'updatedAt'
]);

const FORUM_THREAD_DTO_FIELDS = Object.freeze([
    'threadId',
    'boardId',
    'roomId',
    'title',
    'createdBy',
    'rootMessageId',
    'lastMessageId',
    'replyCount',
    'pinned',
    'locked',
    'createdAt',
    'updatedAt'
]);

const FORUM_SNAPSHOT_DTO_FIELDS = Object.freeze([
    'roomId',
    'boards',
    'threadsByBoardId'
]);

const FORUM_MESSAGE_DTO_FIELDS = Object.freeze([
    'messageId',
    'roomId',
    'threadId',
    'authorId',
    'authorDisplayName',
    'avatarUrl',
    'avatarVersion',
    'avatarHash',
    'avatarMimeType',
    'avatarFileSize',
    'avatarUpdatedAt',
    'content',
    'type',
    'createdAt',
    'editedAt',
    'editedBy',
    'deletedAt',
    'deletedBy',
    'replyToMessageId',
    'replyTo',
    'metadata',
    'mentions',
    'reactions',
    'attachments',
    'linkPreviews',
    'pollMetadata',
    'pollResults',
    'isOwn',
    'source',
    'owner'
]);

const FORUM_REPLY_CONTEXT_DTO_FIELDS = Object.freeze([
    'messageId',
    'authorId',
    'authorDisplayName',
    'content'
]);

const FORUM_READ_STATE_DTO_FIELDS = Object.freeze([
    'threadId',
    'lastReadMessageId',
    'readAt',
    'unreadCount'
]);

const FORUM_THREAD_SNAPSHOT_DTO_FIELDS = Object.freeze([
    'thread',
    'messages',
    'readState',
    'page'
]);

const FORUM_THREAD_HISTORY_PAGE_DTO_FIELDS = Object.freeze([
    'threadId',
    'roomId',
    'messages',
    'page'
]);

const FORUM_UNREAD_THREAD_DTO_FIELDS = Object.freeze([
    'threadId',
    'boardId',
    'unreadCount',
    'lastMessageId'
]);

const FORUM_UNREAD_DTO_FIELDS = Object.freeze([
    'roomId',
    'unreadThreads',
    'unreadMessages',
    'threads'
]);

const FORBIDDEN_ROOM_CHAT_DTO_ALIASES = Object.freeze(
    getForbiddenRoomDTOFields().filter((fieldName) => fieldName !== 'id')
);

const FORBIDDEN_LEGACY_CHAT_CHANNEL_ALIASES = Object.freeze(Array.from(new Set([
    ...FORBIDDEN_ROOM_CHAT_DTO_ALIASES,
    'channel_id',
    'channel_type',
    'room_id',
    'required_role_id',
    'created_by',
    'created_at',
    'updated_at',
    'message_retention_days',
    'max_message_length',
    'allow_file_upload',
    'allow_reactions',
    'allow_replies',
    'allow_edits',
    'edit_time_limit_minutes',
    'max_file_size',
    'member_count',
    'user_role',
    'user_muted',
    'last_read_message_id',
    'direct_user_id',
    'direct_display_name',
    'direct_avatar_url',
    'forum_thread_id',
    'user_id',
    'joined_at',
    'display_name',
    'user_name',
    'user_email',
    'avatar_url'
])));

const FORBIDDEN_LEGACY_CHAT_DTO_ALIASES = Object.freeze([
    ...FORBIDDEN_LEGACY_CHAT_CHANNEL_ALIASES,
    'fileName',
    'fileSize',
    'fileType',
    'thumbnailAvailable',
    'imageUrl',
    'faviconUrl',
    'site_name',
    'upload_id',
    'mime_type',
    'edited_at',
    'deleted_at',
    'read_at',
    'last_read_message_id',
    'read_by_user_id',
    'read_by_user_name',
    'delivered_to_user_id'
]);

function stringOrNull(value) {
    const text = (value ?? '');
    return text || null;
}

function hasOwn(value, key) {
    return Object.prototype.hasOwnProperty.call(value || {}, key);
}

function isPlainObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumberOrNull(value) {
    return value === null || Number.isFinite(value);
}

function isNullableStringOrNumber(value) {
    if (value === null) {
        return true;
    }
    if (typeof value === 'string') {
        return true;
    }
    return typeof value === 'number';
}

function isOptionalPlainObject(value) {
    if (value === undefined) {
        return true;
    }
    if (value === null) {
        return true;
    }
    return isPlainObject(value);
}

function isCanonicalObject(value, allowedFields) {
    if (!isPlainObject(value)) {
        return false;
    }
    if (!inspectChatDtoStructure(value).accepted) {
        return false;
    }
    const allowed = new Set(allowedFields);
    return Object.keys(value).every((key) => allowed.has(key));
}

// A positive group sequence, or null for an empty page.
function isNullableGroupSequence(value) {
    return value === null || (Number.isSafeInteger(value) && value > 0);
}

function copyCanonicalFields(source, allowedFields, validators = {}) {
    if (!isCanonicalObject(source, allowedFields)) {
        return null;
    }

    const dto = {};
    for (const field of allowedFields) {
        if (!hasOwn(source, field)) {
            continue;
        }
        const value = source[field];
        const validator = validators[field];
        if (typeof validator === 'function' && !validator(value)) {
            return null;
        }
        dto[field] = value;
    }
    return dto;
}

function copyArrayField(source, target, field, normalizer) {
    if (!hasOwn(source, field)) {
        return true;
    }
    if (!Array.isArray(source[field])) {
        return false;
    }
    const normalized = source[field].map(normalizer);
    if (normalized.some((entry) => !entry)) {
        return false;
    }
    target[field] = normalized;
    return true;
}

export function normalizeMessageAttachmentDTO(attachment) {
    assertDeclaredIdFields(attachment, { roomId: parseUuidId, uploadedBy: nullableId(parseBetterAuthId) }, 'MessageAttachmentDTO');
    if (attachment?.id !== undefined) {
        if (attachment.e2ee === null || attachment.e2ee === undefined) parseSequenceIdText(attachment.id, 'MessageAttachmentDTO.id');
        else parseUuidId(attachment.id, 'MessageAttachmentDTO.id');
    }
    return copyCanonicalFields(attachment, MESSAGE_ATTACHMENT_DTO_FIELDS, {
        roomId: (value) => typeof value === 'string' && value.trim().length > 0,
        filename: (value) => typeof value === 'string',
        size: Number.isFinite,
        mimeType: (value) => typeof value === 'string',
        hasThumbnail: (value) => typeof value === 'boolean',
        e2ee: isOptionalPlainObject
    });
}

export function normalizeLinkPreviewDTO(preview) {
    const normalized = copyCanonicalFields(preview, LINK_PREVIEW_DTO_FIELDS);
    if (!normalized) {
        return null;
    }
    const url = stringOrNull(normalized.url);
    if (!url) {
        return null;
    }
    if (hasOwn(normalized, 'embed') && normalized.embed != null) {
        const embed = copyCanonicalFields(normalized.embed, LINK_PREVIEW_EMBED_DTO_FIELDS, {
            width: isFiniteNumberOrNull,
            height: isFiniteNumberOrNull,
            aspectRatio: isFiniteNumberOrNull
        });
        const embedUrl = stringOrNull(embed?.embedUrl);
        const originalUrl = stringOrNull(embed?.originalUrl);
        const provider = stringOrNull(embed?.provider);
        const type = stringOrNull(embed?.type);
        if (!embed || !embedUrl || !originalUrl || !provider || !type) {
            return null;
        }
        normalized.embed = {
            ...embed,
            embedUrl,
            url: stringOrNull(embed.url) || embedUrl,
            originalUrl,
            provider,
            type
        };
    }
    return normalized;
}

export function normalizePollMetadataDTO(metadata) {
    const poll = copyCanonicalFields(metadata, POLL_METADATA_DTO_FIELDS);
    if (!poll || !Array.isArray(poll.options)) {
        return null;
    }
    return {
        ...poll,
        options: poll.options.map((option, index) => {
            const objectOption = option && typeof option === 'object' ? option : null;
            return {
                id: objectOption?.id ?? index,
                text: typeof option === 'string' ? option : String(objectOption?.text || ''),
                count: Number.isFinite(objectOption?.count) ? objectOption.count : 0
            };
        })
    };
}

export function normalizeMessageReactionDTO(reaction) {
    assertDeclaredIdFields(reaction, { 'userIds': arrayOfIds(parseBetterAuthId) }, 'normalizeMessageReactionDTO');
    const normalized = copyCanonicalFields(reaction, MESSAGE_REACTION_DTO_FIELDS, {
        emoji: (value) => typeof value === 'string' && value.trim().length > 0,
        count: (value) => Number.isSafeInteger(value) && value >= 0,
        users: Array.isArray,
        userIds: Array.isArray,
        userReacted: (value) => typeof value === 'boolean'
    });
    if (!normalized) {
        return null;
    }
    normalized.emoji = normalized.emoji.trim();
    normalized.users = normalized.users
        .map((value) => String(value).trim())
        .filter((value) => value.length > 0);
    normalized.userIds = [...normalized.userIds];
    if (new Set(normalized.userIds).size !== normalized.userIds.length) {
        return null;
    }
    if (normalized.count !== normalized.userIds.length) {
        return null;
    }
    return normalized;
}

export function normalizeChatMessageDTO(message) {
    assertDeclaredIdFields(message, { 'id': parseChatMessageId, 'clientEventId': nullableId(parseUuidId), 'roomId': parseUuidId, 'forumThreadId': nullableId(parseSequenceIdText), 'userId': nullableId(parseBetterAuthId), 'editedBy': nullableId(parseBetterAuthId), 'deletedBy': nullableId(parseBetterAuthId), 'replyToId': nullableId(parseSequenceIdText) }, 'normalizeChatMessageDTO');
    if (!hasOwn(message, 'roomId') || !hasOwn(message, 'forumThreadId')) {
        return null;
    }
    const normalized = copyCanonicalFields(message, CHAT_MESSAGE_DTO_FIELDS, {
        roomId: (value) => typeof value === 'string' && value.trim().length > 0,
        forumThreadId: isNullableStringOrNumber,
        message: (value) => typeof value === 'string',
        mentions: Array.isArray,
        reactions: Array.isArray,
        attachments: Array.isArray,
        linkPreviews: Array.isArray,
        isOwn: (value) => typeof value === 'boolean',
        e2ee: isOptionalPlainObject
    });
    if (!normalized) {
        return null;
    }
    const roomId = stringOrNull(normalized.roomId);
    const forumThreadId = normalized.forumThreadId === null ? null : stringOrNull(normalized.forumThreadId);
    if (!roomId || (normalized.forumThreadId !== null && !forumThreadId)) {
        return null;
    }
    normalized.roomId = roomId;
    normalized.forumThreadId = forumThreadId;

    if (!copyArrayField(message, normalized, 'attachments', normalizeMessageAttachmentDTO)) {
        return null;
    }
    if (!copyArrayField(message, normalized, 'linkPreviews', normalizeLinkPreviewDTO)) {
        return null;
    }
    if (!copyArrayField(message, normalized, 'reactions', normalizeMessageReactionDTO)) {
        return null;
    }
    if (hasOwn(message, 'pollMetadata')) {
        const pollMetadata = normalizePollMetadataDTO(message.pollMetadata);
        if (!pollMetadata) {
            return null;
        }
        normalized.pollMetadata = pollMetadata;
    }

    return normalized;
}

export function normalizeForumBoardDTO(board) {
    assertDeclaredIdFields(board, { 'boardId': parseSequenceIdText, 'roomId': parseUuidId, 'createdBy': nullableId(parseBetterAuthId) }, 'normalizeForumBoardDTO');
    return copyCanonicalFields(board, FORUM_BOARD_DTO_FIELDS, {
        sortOrder: Number.isFinite
    });
}

export function normalizeForumThreadDTO(thread) {
    assertDeclaredIdFields(thread, { 'threadId': parseSequenceIdText, 'boardId': parseSequenceIdText, 'roomId': parseUuidId, 'createdBy': nullableId(parseBetterAuthId), 'rootMessageId': nullableId(parseSequenceIdText), 'lastMessageId': nullableId(parseSequenceIdText) }, 'normalizeForumThreadDTO');
    return copyCanonicalFields(thread, FORUM_THREAD_DTO_FIELDS, {
        replyCount: Number.isFinite,
        pinned: (value) => typeof value === 'boolean',
        locked: (value) => typeof value === 'boolean'
    });
}

export function normalizeForumReplyContextDTO(replyTo) {
    assertDeclaredIdFields(replyTo, { 'messageId': parseSequenceIdText, 'authorId': nullableId(parseBetterAuthId) }, 'normalizeForumReplyContextDTO');
    if (replyTo === null) {
        return null;
    }
    if (
        !replyTo
        || !hasOwn(replyTo, 'messageId')
        || !hasOwn(replyTo, 'authorId')
        || !hasOwn(replyTo, 'authorDisplayName')
        || !hasOwn(replyTo, 'content')
    ) {
        return null;
    }
    const normalized = copyCanonicalFields(replyTo, FORUM_REPLY_CONTEXT_DTO_FIELDS, {
        messageId: isNullableStringOrNumber,
        authorId: isNullableStringOrNumber,
        authorDisplayName: (value) => typeof value === 'string',
        content: (value) => typeof value === 'string'
    });
    if (!normalized) {
        return null;
    }
    const messageId = stringOrNull(normalized.messageId);
    if (!messageId) {
        return null;
    }
    return {
        ...normalized,
        messageId,
        authorId: stringOrNull(normalized.authorId)
    };
}

export function normalizeForumMessageDTO(message) {
    assertDeclaredIdFields(message, { 'messageId': parseSequenceIdText, 'roomId': parseUuidId, 'threadId': parseSequenceIdText, 'authorId': nullableId(parseBetterAuthId), 'editedBy': nullableId(parseBetterAuthId), 'deletedBy': nullableId(parseBetterAuthId), 'replyToMessageId': nullableId(parseSequenceIdText) }, 'normalizeForumMessageDTO');
    if (!hasOwn(message, 'isOwn')) {
        return null;
    }
    const normalized = copyCanonicalFields(message, FORUM_MESSAGE_DTO_FIELDS, {
        threadId: isNullableStringOrNumber,
        content: (value) => typeof value === 'string',
        mentions: Array.isArray,
        reactions: Array.isArray,
        attachments: Array.isArray,
        linkPreviews: Array.isArray,
        isOwn: (value) => typeof value === 'boolean'
    });
    if (!normalized) {
        return null;
    }
    if (normalized.metadata !== null && typeof normalized.metadata === 'object' && !Array.isArray(normalized.metadata)) {
        normalized.metadata = withoutSystemNoticeMetadata(normalized.metadata);
    }
    const messageId = stringOrNull(normalized.messageId);
    const roomId = stringOrNull(normalized.roomId);
    const threadId = stringOrNull(normalized.threadId);
    if (!messageId || !roomId || !threadId) {
        return null;
    }
    normalized.messageId = messageId;
    normalized.roomId = roomId;
    normalized.threadId = threadId;

    if (!copyArrayField(message, normalized, 'attachments', normalizeMessageAttachmentDTO)) {
        return null;
    }
    if (!copyArrayField(message, normalized, 'linkPreviews', normalizeLinkPreviewDTO)) {
        return null;
    }
    if (!copyArrayField(message, normalized, 'reactions', normalizeMessageReactionDTO)) {
        return null;
    }
    if (hasOwn(message, 'pollMetadata')) {
        const pollMetadata = normalizePollMetadataDTO(message.pollMetadata);
        if (!pollMetadata) {
            return null;
        }
        normalized.pollMetadata = pollMetadata;
    }
    if (hasOwn(message, 'replyTo') && message.replyTo !== null) {
        const replyTo = normalizeForumReplyContextDTO(message.replyTo);
        if (!replyTo) {
            return null;
        }
        normalized.replyTo = replyTo;
    }
    return normalized;
}

export function normalizeForumReadStateDTO(readState) {
    assertDeclaredIdFields(readState, { 'threadId': parseSequenceIdText, 'lastReadMessageId': nullableId(parseSequenceIdText) }, 'normalizeForumReadStateDTO');
    return copyCanonicalFields(readState, FORUM_READ_STATE_DTO_FIELDS, {
        unreadCount: Number.isFinite
    });
}

export function normalizeForumSnapshotDTO(data) {
    assertDeclaredIdFields(data, { 'roomId': parseUuidId }, 'normalizeForumSnapshotDTO');
    const snapshot = copyCanonicalFields(data, FORUM_SNAPSHOT_DTO_FIELDS, {
        boards: Array.isArray,
        threadsByBoardId: isPlainObject
    });
    if (!snapshot) {
        return null;
    }
    const boards = data.boards.map(normalizeForumBoardDTO);
    if (boards.some((board) => !board)) {
        return null;
    }
    const threadsByBoardId = {};
    for (const [boardId, threads] of Object.entries(data.threadsByBoardId)) {
        if (!Array.isArray(threads)) {
            return null;
        }
        const normalizedThreads = threads.map(normalizeForumThreadDTO);
        if (normalizedThreads.some((thread) => !thread)) {
            return null;
        }
        threadsByBoardId[boardId] = normalizedThreads;
    }
    return {
        ...snapshot,
        boards,
        threadsByBoardId
    };
}

export function normalizeForumThreadSnapshotDTO(data) {
    const snapshot = copyCanonicalFields(data, FORUM_THREAD_SNAPSHOT_DTO_FIELDS, {
        messages: Array.isArray
    });
    if (!snapshot) {
        return null;
    }
    const thread = normalizeForumThreadDTO(data.thread);
    const readState = normalizeForumReadStateDTO(data.readState);
    const page = normalizeConversationPageDTO(data.page);
    if (!thread || !readState || !page) {
        return null;
    }
    const messages = data.messages.map(normalizeForumMessageDTO);
    if (messages.some((message) => !message)) {
        return null;
    }
    return {
        ...snapshot,
        thread,
        messages,
        readState,
        page
    };
}

export function normalizeForumThreadHistoryPageDTO(data) {
    assertDeclaredIdFields(data, { 'roomId': parseUuidId }, 'normalizeForumThreadHistoryPageDTO');
    const historyPage = copyCanonicalFields(data, FORUM_THREAD_HISTORY_PAGE_DTO_FIELDS, {
        messages: Array.isArray
    });
    if (!historyPage) {
        return null;
    }
    const page = normalizeConversationPageDTO(data.page);
    if (!page) {
        return null;
    }
    const messages = data.messages.map(normalizeForumMessageDTO);
    if (messages.some((message) => !message)) {
        return null;
    }
    return {
        ...historyPage,
        messages,
        page
    };
}

export function normalizeForumUnreadDTO(data) {
    assertDeclaredIdFields(data, { 'roomId': parseUuidId, 'threads.*.threadId': parseSequenceIdText, 'threads.*.boardId': parseSequenceIdText, 'threads.*.lastMessageId': nullableId(parseSequenceIdText) }, 'normalizeForumUnreadDTO');
    const unread = copyCanonicalFields(data, FORUM_UNREAD_DTO_FIELDS, {
        unreadThreads: Number.isFinite,
        unreadMessages: Number.isFinite,
        threads: Array.isArray
    });
    if (!unread) {
        return null;
    }
    const threads = data.threads.map((thread) => copyCanonicalFields(thread, FORUM_UNREAD_THREAD_DTO_FIELDS, {
        unreadCount: Number.isFinite
    }));
    if (threads.some((thread) => !thread)) {
        return null;
    }
    return {
        ...unread,
        threads
    };
}

export function normalizeChatMessageEditedDTO(data) {
    assertDeclaredIdFields(data, { 'messageId': parseSequenceIdText, 'roomId': parseUuidId, 'editedBy': nullableId(parseBetterAuthId) }, 'normalizeChatMessageEditedDTO');
    const normalized = copyCanonicalFields(data, CHAT_MESSAGE_EDITED_DTO_FIELDS, {
        message: (value) => typeof value === 'string'
    });
    if (!normalized) {
        return null;
    }
    if (hasOwn(data, 'normalizedMessage')) {
        const normalizedMessage = normalizeChatMessageDTO(data.normalizedMessage);
        if (!normalizedMessage) {
            return null;
        }
        normalized.normalizedMessage = normalizedMessage;
    }
    return normalized;
}

export function normalizeChatMessageDeletedDTO(data) {
    assertDeclaredIdFields(data, { 'messageId': parseSequenceIdText, 'roomId': parseUuidId, 'deletedBy': nullableId(parseBetterAuthId) }, 'normalizeChatMessageDeletedDTO');
    return copyCanonicalFields(data, CHAT_MESSAGE_DELETED_DTO_FIELDS);
}

export function normalizeChatMessageDeletedForMeDTO(data) {
    assertDeclaredIdFields(data, { 'messageId': parseSequenceIdText, 'roomId': parseUuidId }, 'normalizeChatMessageDeletedForMeDTO');
    return copyCanonicalFields(data, CHAT_MESSAGE_DELETED_FOR_ME_DTO_FIELDS);
}

export function normalizeChatPermissionsResolvedDTO(data) {
    assertDeclaredIdFields(data, { 'roomId': parseUuidId }, 'normalizeChatPermissionsResolvedDTO');
    return copyCanonicalFields(data, CHAT_PERMISSIONS_RESOLVED_DTO_FIELDS, {
        canDeleteOwn: (value) => typeof value === 'boolean',
        canDeleteAny: (value) => typeof value === 'boolean',
        ...ROOM_CHAT_POLICY_VALIDATORS
    });
}

export function normalizeRoomChatPolicyChangedDTO(data) {
    assertDeclaredIdFields(data, { roomId: parseUuidId }, 'normalizeRoomChatPolicyChangedDTO');
    return copyCanonicalFields(data, ROOM_CHAT_POLICY_CHANGED_DTO_FIELDS, ROOM_CHAT_POLICY_VALIDATORS);
}

export function pickRoomChatPolicy(dto) {
    const policy = {};
    for (const field of ROOM_CHAT_POLICY_FIELDS) {
        if (!Object.hasOwn(dto ?? {}, field) || !ROOM_CHAT_POLICY_VALIDATORS[field](dto[field])) throw new TypeError(`Invalid room chat policy field: ${field}`);
        policy[field] = dto[field];
    }
    return policy;
}

export function normalizeChatReactionDTO(data) {
    assertDeclaredIdFields(data, { 'messageId': parseSequenceIdText, 'roomId': parseUuidId, 'forumThreadId': nullableId(parseSequenceIdText), 'userId': parseBetterAuthId }, 'normalizeChatReactionDTO');
    const normalized = copyCanonicalFields(data, CHAT_REACTION_DTO_FIELDS, {
        forumThreadId: isNullableStringOrNumber,
        count: Number.isFinite,
        success: (value) => typeof value === 'boolean'
    });
    if (!normalized) {
        return null;
    }
    if (hasOwn(normalized, 'forumThreadId') && normalized.forumThreadId !== null) {
        const forumThreadId = stringOrNull(normalized.forumThreadId);
        if (!forumThreadId) {
            return null;
        }
        normalized.forumThreadId = forumThreadId;
    }
    return normalized;
}

export function normalizeMessageReadUpdateDTO(data) {
    assertDeclaredIdFields(data, { 'roomId': parseUuidId, 'lastReadMessageId': nullableId(parseSequenceIdText), 'readByUserId': parseBetterAuthId }, 'normalizeMessageReadUpdateDTO');
    return copyCanonicalFields(data, MESSAGE_READ_UPDATE_DTO_FIELDS, {
        unreadCount: Number.isFinite
    });
}

export function normalizeMessagesReadDTO(data) {
    assertDeclaredIdFields(data, { 'roomId': parseUuidId, 'lastReadMessageId': nullableId(parseSequenceIdText) }, 'normalizeMessagesReadDTO');
    return copyCanonicalFields(data, MESSAGES_READ_DTO_FIELDS, {
        unreadCount: Number.isFinite
    });
}

export function normalizeConversationReadStateDTO(data) {
    assertDeclaredIdFields(data, { 'lastReadMessageId': nullableId(parseSequenceIdText), 'unreadCountAsOfMessageId': nullableId(parseSequenceIdText) }, 'normalizeConversationReadStateDTO');
    return copyCanonicalFields(data, CONVERSATION_READ_STATE_DTO_FIELDS, {
        unreadCount: Number.isFinite
    });
}

export function normalizeConversationPageDTO(data) {
    assertDeclaredIdFields(data, { 'oldestMessageId': nullableId(parseSequenceIdText), 'newestMessageId': nullableId(parseSequenceIdText) }, 'normalizeConversationPageDTO');
    const normalized = copyCanonicalFields(data, CONVERSATION_PAGE_DTO_FIELDS, {
        hasMoreBefore: (value) => typeof value === 'boolean',
        hasMoreAfter: (value) => typeof value === 'boolean',
        oldestGroupSequence: isNullableGroupSequence,
        newestGroupSequence: isNullableGroupSequence
    });
    if (!normalized) return null;
    const direction = String(data.direction || '').trim();
    if (!['latest', 'before'].includes(direction)) {
        return null;
    }
    return normalized;
}

export function normalizeConversationSnapshotDTO(data) {
    assertDeclaredIdFields(data, { 'roomId': parseUuidId }, 'normalizeConversationSnapshotDTO');
    const source = copyCanonicalFields(data, CONVERSATION_SNAPSHOT_DTO_FIELDS, {
        messages: Array.isArray,
        undecryptableHistoryEventCount: (value) => Number.isSafeInteger(value) && value >= 0,
    });
    if (!source) {
        return null;
    }
    // readState null means "no read authority — preserve the store's existing
    // read state" (used by cached snapshots); otherwise it must normalize.
    const readState = data.readState === null ? null : normalizeConversationReadStateDTO(data.readState);
    const page = normalizeConversationPageDTO(data.page);
    if ((data.readState !== null && !readState) || !page || !Array.isArray(data.messages)) {
        return null;
    }
    const messages = data.messages.map(normalizeChatMessageDTO);
    if (messages.some((message) => !message)) {
        return null;
    }
    return {
        ...source,
        messages,
        readState,
        page
    };
}

export function normalizeConversationHistoryPageDTO(data) {
    assertDeclaredIdFields(data, { 'roomId': parseUuidId }, 'normalizeConversationHistoryPageDTO');
    const source = copyCanonicalFields(data, CONVERSATION_HISTORY_PAGE_DTO_FIELDS, {
        messages: Array.isArray,
        undecryptableHistoryEventCount: (value) => Number.isSafeInteger(value) && value >= 0,
    });
    if (!source) {
        return null;
    }
    const page = normalizeConversationPageDTO(data.page);
    if (!page || page.direction !== 'before' || !Array.isArray(data.messages)) {
        return null;
    }
    const messages = data.messages.map(normalizeChatMessageDTO);
    if (messages.some((message) => !message)) {
        return null;
    }
    return {
        ...source,
        messages,
        page
    };
}

export function normalizeConversationReadDTO(data) {
    assertDeclaredIdFields(data, { 'roomId': parseUuidId, 'lastReadMessageId': nullableId(parseSequenceIdText) }, 'normalizeConversationReadDTO');
    return copyCanonicalFields(data, CONVERSATION_READ_DTO_FIELDS, {
        unreadCount: Number.isFinite
    });
}

export function normalizeConversationCallDTO(data) {
    assertDeclaredIdFields(data, { 'callId': parseUuidId, 'roomId': parseUuidId, 'sfuRoomId': parseCallRoomId, 'startedByUserId': parseBetterAuthId, 'participantUserIds': arrayOfIds(parseBetterAuthId), 'ringingUserIds': arrayOfIds(parseBetterAuthId), 'declinedUserIds': arrayOfIds(parseBetterAuthId), 'unansweredUserIds': arrayOfIds(parseBetterAuthId) }, 'normalizeConversationCallDTO');
    const normalized = copyCanonicalFields(data, CONVERSATION_CALL_DTO_FIELDS, {
        participantUserIds: (value) => Array.isArray(value) && value.every((entry) => typeof entry === 'string'),
        ringingUserIds: (value) => Array.isArray(value) && value.every((entry) => typeof entry === 'string'),
        declinedUserIds: (value) => Array.isArray(value) && value.every((entry) => typeof entry === 'string'),
        unansweredUserIds: (value) => Array.isArray(value) && value.every((entry) => typeof entry === 'string')
    });
    if (!normalized) return null;
    if (
        !stringOrNull(normalized.callId) ||
        !stringOrNull(normalized.roomId) ||
        !stringOrNull(normalized.roomType) ||
        !stringOrNull(normalized.sfuRoomId)
    ) {
        return null;
    }
    return normalized;
}

export function normalizeMessageDeliveryDTO(data) {
    assertDeclaredIdFields(data, { 'roomId': parseUuidId, 'messageId': parseSequenceIdText, 'deliveredToUserId': parseBetterAuthId }, 'normalizeMessageDeliveryDTO');
    return copyCanonicalFields(data, MESSAGE_DELIVERY_DTO_FIELDS);
}

export function normalizeFileUploadSessionDTO(data) {
    assertDeclaredIdFields(data, { 'uploadId': parseUuidId }, 'normalizeFileUploadSessionDTO');
    return copyCanonicalFields(data, FILE_UPLOAD_SESSION_DTO_FIELDS, {
        filename: (value) => typeof value === 'string',
        size: Number.isFinite,
        mimeType: (value) => typeof value === 'string'
    });
}

export function normalizeFileUploadCompletedDTO(data) {
    assertDeclaredIdFields(data, { 'uploadId': parseUuidId, 'messageId': parseSequenceIdText, 'roomId': parseUuidId }, 'normalizeFileUploadCompletedDTO');
    const normalized = copyCanonicalFields(data, FILE_UPLOAD_COMPLETED_DTO_FIELDS, {
        success: (value) => typeof value === 'boolean'
    });
    if (!normalized) {
        return null;
    }
    if (hasOwn(data, 'file')) {
        const file = normalizeMessageAttachmentDTO(data.file);
        if (!file) return null;
        normalized.file = file;
    }
    return normalized;
}

export function normalizeFileUploadDiscardedDTO(data) {
    assertDeclaredIdFields(data, { 'uploadId': parseUuidId }, 'normalizeFileUploadDiscardedDTO');
    return copyCanonicalFields(data, FILE_UPLOAD_DISCARDED_DTO_FIELDS, {
        discarded: (value) => typeof value === 'boolean'
    });
}

export function normalizeMessageAttachmentListDTO(data) {
    assertDeclaredIdFields(data, { 'messageId': parseSequenceIdText, 'roomId': parseUuidId }, 'normalizeMessageAttachmentListDTO');
    const normalized = copyCanonicalFields(data, MESSAGE_ATTACHMENT_LIST_DTO_FIELDS, {
        attachments: Array.isArray,
        totalCount: Number.isFinite,
        totalSize: Number.isFinite
    });
    if (!normalized) return null;
    if (hasOwn(data, 'attachments') && !copyArrayField(data, normalized, 'attachments', normalizeMessageAttachmentDTO)) {
        return null;
    }
    return normalized;
}

export function normalizeMessageFileAttachedDTO(data) {
    assertDeclaredIdFields(data, { 'messageId': parseSequenceIdText, 'roomId': parseUuidId, 'uploadedBy': parseBetterAuthId }, 'normalizeMessageFileAttachedDTO');
    const normalized = copyCanonicalFields(data, MESSAGE_FILE_ATTACHED_DTO_FIELDS);
    if (!normalized) {
        return null;
    }
    if (hasOwn(data, 'file')) {
        const file = normalizeMessageAttachmentDTO(data.file);
        if (!file) return null;
        normalized.file = file;
    }
    return normalized;
}

export function normalizeMessageAttachmentDeletedDTO(data) {
    assertDeclaredIdFields(data, { 'fileId': parseMessageAttachmentId, 'messageId': parseSequenceIdText, 'roomId': parseUuidId, 'deletedBy': parseBetterAuthId }, 'normalizeMessageAttachmentDeletedDTO');
    return copyCanonicalFields(data, MESSAGE_ATTACHMENT_DELETED_DTO_FIELDS);
}

export function normalizeLinkPreviewResponseDTO(data) {
    assertDeclaredIdFields(data, { 'messageId': parseSequenceIdText, 'roomId': parseUuidId }, 'normalizeLinkPreviewResponseDTO');
    const normalized = copyCanonicalFields(data, LINK_PREVIEW_RESPONSE_DTO_FIELDS);
    if (!normalized) return null;
    if (hasOwn(data, 'preview')) {
        const preview = normalizeLinkPreviewDTO(data.preview);
        if (!preview) return null;
        normalized.preview = preview;
    }
    return normalized;
}

export function normalizePollEventDTO(data) {
    assertDeclaredIdFields(data, { 'messageId': parseSequenceIdText, 'roomId': parseUuidId, 'forumThreadId': nullableId(parseSequenceIdText), 'voterId': nullableId(parseBetterAuthId) }, 'normalizePollEventDTO');
    if (!hasOwn(data, 'action') || !hasOwn(data, 'voterId') || !hasOwn(data, 'optionIndex')) {
        return null;
    }
    const actions = new Set(['added', 'removed', 'replaced', 'updated', 'results', 'closed', 'vote']);
    return copyCanonicalFields(data, POLL_EVENT_DTO_FIELDS, {
        roomId: (value) => typeof value === 'string' && value.trim().length > 0,
        forumThreadId: isNullableStringOrNumber,
        success: (value) => typeof value === 'boolean',
        action: (value) => typeof value === 'string' && actions.has(value),
        voterId: (value) => value === null || (typeof value === 'string' && value.trim().length > 0),
        optionIndex: (value) => value === null || Number.isInteger(value),
        results: (value) => value === null || isPlainObject(value)
    });
}

export function getChatMessageDTOFields() {
    return [...CHAT_MESSAGE_DTO_FIELDS];
}

export function getChatMessageEditedDTOFields() {
    return [...CHAT_MESSAGE_EDITED_DTO_FIELDS];
}

export function getChatMessageDeletedForMeDTOFields() {
    return [...CHAT_MESSAGE_DELETED_FOR_ME_DTO_FIELDS];
}

export function getRoomChatPolicyChangedDTOFields() {
    return [...ROOM_CHAT_POLICY_CHANGED_DTO_FIELDS];
}

export function getChatPermissionsResolvedDTOFields() {
    return [...CHAT_PERMISSIONS_RESOLVED_DTO_FIELDS];
}

export function getChatMessageDeletedDTOFields() {
    return [...CHAT_MESSAGE_DELETED_DTO_FIELDS];
}

export function getChatReactionDTOFields() {
    return [...CHAT_REACTION_DTO_FIELDS];
}

export function getMessageReadUpdateDTOFields() {
    return [...MESSAGE_READ_UPDATE_DTO_FIELDS];
}

export function getMessagesReadDTOFields() {
    return [...MESSAGES_READ_DTO_FIELDS];
}

export function getConversationReadStateDTOFields() {
    return [...CONVERSATION_READ_STATE_DTO_FIELDS];
}

export function getConversationPageDTOFields() {
    return [...CONVERSATION_PAGE_DTO_FIELDS];
}

export function getConversationSnapshotDTOFields() {
    return [...CONVERSATION_SNAPSHOT_DTO_FIELDS];
}

export function getConversationHistoryPageDTOFields() {
    return [...CONVERSATION_HISTORY_PAGE_DTO_FIELDS];
}

export function getConversationReadDTOFields() {
    return [...CONVERSATION_READ_DTO_FIELDS];
}

export function getConversationCallDTOFields() {
    return [...CONVERSATION_CALL_DTO_FIELDS];
}

export function getMessageDeliveryDTOFields() {
    return [...MESSAGE_DELIVERY_DTO_FIELDS];
}

export function getFileUploadSessionDTOFields() {
    return [...FILE_UPLOAD_SESSION_DTO_FIELDS];
}

export function getFileUploadCompletedDTOFields() {
    return [...FILE_UPLOAD_COMPLETED_DTO_FIELDS];
}

export function getFileUploadDiscardedDTOFields() {
    return [...FILE_UPLOAD_DISCARDED_DTO_FIELDS];
}

export function getMessageAttachmentDTOFields() {
    return [...MESSAGE_ATTACHMENT_DTO_FIELDS];
}

export function getMessageAttachmentListDTOFields() {
    return [...MESSAGE_ATTACHMENT_LIST_DTO_FIELDS];
}

export function getMessageFileAttachedDTOFields() {
    return [...MESSAGE_FILE_ATTACHED_DTO_FIELDS];
}

export function getMessageAttachmentDeletedDTOFields() {
    return [...MESSAGE_ATTACHMENT_DELETED_DTO_FIELDS];
}

export function getLinkPreviewDTOFields() {
    return [...LINK_PREVIEW_DTO_FIELDS];
}

export function getLinkPreviewResponseDTOFields() {
    return [...LINK_PREVIEW_RESPONSE_DTO_FIELDS];
}

export function getPollMetadataDTOFields() {
    return [...POLL_METADATA_DTO_FIELDS];
}

export function getPollEventDTOFields() {
    return [...POLL_EVENT_DTO_FIELDS];
}

export function getForumBoardDTOFields() {
    return [...FORUM_BOARD_DTO_FIELDS];
}

export function getForumThreadDTOFields() {
    return [...FORUM_THREAD_DTO_FIELDS];
}

export function getForumMessageDTOFields() {
    return [...FORUM_MESSAGE_DTO_FIELDS];
}

export function getForumReplyContextDTOFields() {
    return [...FORUM_REPLY_CONTEXT_DTO_FIELDS];
}

export function getForumSnapshotDTOFields() {
    return [...FORUM_SNAPSHOT_DTO_FIELDS];
}

export function getForumReadStateDTOFields() {
    return [...FORUM_READ_STATE_DTO_FIELDS];
}

export function getForumThreadSnapshotDTOFields() {
    return [...FORUM_THREAD_SNAPSHOT_DTO_FIELDS];
}

export function getForumThreadHistoryPageDTOFields() {
    return [...FORUM_THREAD_HISTORY_PAGE_DTO_FIELDS];
}

export function getForumUnreadDTOFields() {
    return [...FORUM_UNREAD_DTO_FIELDS];
}

export function getForbiddenLegacyChatDTOAliases() {
    return [...FORBIDDEN_LEGACY_CHAT_DTO_ALIASES];
}

export function inspectChatDtoStructure(value, options = {}) {
    const aliases = new Set(options.forbiddenAliases || FORBIDDEN_LEGACY_CHAT_DTO_ALIASES);
    const maxDepth = Number.isSafeInteger(options.maxDepth) && options.maxDepth >= 0
        ? options.maxDepth
        : CHAT_DTO_STRUCTURE_MAX_DEPTH;
    const maxNodes = Number.isSafeInteger(options.maxNodes) && options.maxNodes >= 1
        ? options.maxNodes
        : CHAT_DTO_STRUCTURE_MAX_NODES;
    const initialPath = typeof options.path === 'string' ? options.path : '';
    const forbiddenAliases = [];
    const activeAncestors = new WeakSet();
    const stack = [{ value, path: initialPath, depth: 0, exit: false }];
    let inspectedNodes = 0;

    while (stack.length > 0) {
        const current = stack.pop();
        if (current.exit) {
            activeAncestors.delete(current.value);
            continue;
        }
        if (inspectedNodes >= maxNodes) {
            return Object.freeze({
                accepted: false,
                reason: 'node-limit',
                forbiddenAliases: Object.freeze(forbiddenAliases),
                inspectedNodes,
                violation: Object.freeze({
                    type: 'node-limit',
                    path: current.path,
                    limit: maxNodes
                })
            });
        }
        inspectedNodes += 1;
        if (current.depth > maxDepth) {
            return Object.freeze({
                accepted: false,
                reason: 'depth-limit',
                forbiddenAliases: Object.freeze(forbiddenAliases),
                inspectedNodes,
                violation: Object.freeze({
                    type: 'depth-limit',
                    path: current.path,
                    depth: current.depth,
                    limit: maxDepth
                })
            });
        }
        if (!current.value || typeof current.value !== 'object') {
            continue;
        }
        if (activeAncestors.has(current.value)) {
            return Object.freeze({
                accepted: false,
                reason: 'cyclic-reference',
                forbiddenAliases: Object.freeze(forbiddenAliases),
                inspectedNodes,
                violation: Object.freeze({
                    type: 'cyclic-reference',
                    path: current.path
                })
            });
        }
        activeAncestors.add(current.value);
        stack.push({ ...current, exit: true });

        if (Array.isArray(current.value)) {
            for (let index = current.value.length - 1; index >= 0; index -= 1) {
                stack.push({
                    value: current.value[index],
                    path: `${current.path}[${index}]`,
                    depth: current.depth + 1
                });
            }
            continue;
        }

        const keys = Object.keys(current.value);
        for (const key of keys) {
            if (aliases.has(key)) {
                forbiddenAliases.push(current.path ? `${current.path}.${key}` : key);
            }
        }
        for (let index = keys.length - 1; index >= 0; index -= 1) {
            const key = keys[index];
            stack.push({
                value: current.value[key],
                path: current.path ? `${current.path}.${key}` : key,
                depth: current.depth + 1
            });
        }
    }

    return Object.freeze({
        accepted: forbiddenAliases.length === 0,
        reason: forbiddenAliases.length > 0 ? 'forbidden-alias' : null,
        forbiddenAliases: Object.freeze(forbiddenAliases),
        inspectedNodes,
        violation: null
    });
}

export function findForbiddenLegacyChatAliases(value, path = '') {
    return inspectChatDtoStructure(value, { path }).forbiddenAliases;
}

export function assertCanonicalChatDTO(value, allowedFields, label = 'Chat DTO') {
    const source = value && typeof value === 'object' ? value : null;
    if (!source || Array.isArray(source)) {
        throw new Error(`${label} must be an object`);
    }

    const allowed = new Set(allowedFields);
    const unexpected = Object.keys(source).filter((key) => !allowed.has(key));
    const inspection = inspectChatDtoStructure(source);
    if (unexpected.length > 0 || !inspection.accepted) {
        throw new Error(`${label} is not canonical: ${JSON.stringify({
            unexpected,
            legacyAliases: inspection.forbiddenAliases,
            structuralViolation: inspection.violation
        })}`);
    }
    return source;
}

function assertExactSearchObject(value, fields, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${label} must be an object`);
    }
    const allowed = new Set(fields);
    const unexpected = Object.keys(value).filter((field) => !allowed.has(field));
    if (unexpected.length > 0) {
        throw new Error(`${label} contains unsupported field(s): ${unexpected.join(', ')}`);
    }
    const missing = fields.filter((field) => !Object.prototype.hasOwnProperty.call(value, field));
    if (missing.length > 0) {
        throw new Error(`${label} is missing required field(s): ${missing.join(', ')}`);
    }
    return value;
}

function assertNullableSearchString(value, label) {
    if (value !== null && typeof value !== 'string') {
        throw new Error(`${label} must be a string or null`);
    }
}

function assertNullableSearchNumber(value, label) {
    if (value !== null && !Number.isFinite(value)) {
        throw new Error(`${label} must be a finite number or null`);
    }
}

function assertRequiredContractString(value, label) {
    if (typeof value !== 'string' || value.trim() === '') {
        throw new Error(`${label} must be a non-empty string`);
    }
}

export function assertRoomPolicyMemberRemovedDTO(value, label = 'RoomPolicyMemberRemovedDTO') {
    assertDeclaredIdFields(value, { 'roomId': parseUuidId, 'userId': parseBetterAuthId }, 'assertRoomPolicyMemberRemovedDTO');
    assertExactSearchObject(value, ROOM_POLICY_MEMBER_REMOVED_DTO_FIELDS, label);
    if (value.role !== null) assertRequiredContractString(value.role, `${label}.role`);
    for (const field of ['roomId', 'userId', 'userDisplayName']) {
        assertRequiredContractString(value[field], `${label}.${field}`);
    }
    if (typeof value.roomAccessRetained !== 'boolean') {
        throw new Error(`${label}.roomAccessRetained must be a boolean`);
    }
    return value;
}

export function assertSearchResultUserDTO(value, label = 'SearchResultUserDTO') {
    assertDeclaredIdFields(value, { 'id': parseBetterAuthId }, 'assertSearchResultUserDTO');
    assertExactSearchObject(value, SEARCH_RESULT_USER_DTO_FIELDS, label);
    for (const field of ['id', 'name']) {
        if (typeof value[field] !== 'string' || value[field].trim() === '') {
            throw new Error(`${label}.${field} must be a non-empty string`);
        }
    }
    for (const field of ['displayName', 'status', 'avatarUrl', 'avatarHash', 'avatarMimeType']) {
        assertNullableSearchString(value[field], `${label}.${field}`);
    }
    for (const field of ['avatarVersion', 'avatarFileSize']) {
        assertNullableSearchNumber(value[field], `${label}.${field}`);
    }
    if (
        value.avatarUpdatedAt !== null
        && typeof value.avatarUpdatedAt !== 'string'
        && !(value.avatarUpdatedAt instanceof Date)
    ) {
        throw new Error(`${label}.avatarUpdatedAt must be a string, Date, or null`);
    }
    return value;
}

export function assertSearchResultsDTO(value, label = 'SearchResultsDTO') {
    assertExactSearchObject(value, SEARCH_RESULTS_DTO_FIELDS, label);
    if (!Array.isArray(value.users)) {
        throw new Error(`${label}.users must be an array`);
    }
    value.users.forEach((user, index) => assertSearchResultUserDTO(user, `${label}.users[${index}]`));
    return value;
}

export function assertPrivateRoomAddCandidatesDTO(value, label = 'PrivateRoomAddCandidatesDTO') {
    assertDeclaredIdFields(value, { 'roomId': parseUuidId }, 'assertPrivateRoomAddCandidatesDTO');
    assertExactSearchObject(value, PRIVATE_ROOM_ADD_CANDIDATES_DTO_FIELDS, label);
    if (typeof value.roomId !== 'string' || value.roomId.trim() === '') {
        throw new Error(`${label}.roomId must be a non-empty string`);
    }
    if (!Array.isArray(value.candidates)) {
        throw new Error(`${label}.candidates must be an array`);
    }
    value.candidates.forEach((user, index) => assertSearchResultUserDTO(user, `${label}.candidates[${index}]`));
    return value;
}

export function assertPendingPrivateRoomInvitePageRequest(
    value,
    label = 'PendingPrivateRoomInvitePageRequest'
) {
    assertExactSearchObject(value, PENDING_PRIVATE_ROOM_INVITE_PAGE_REQUEST_FIELDS, label);
    const afterAuthorizedAt = value.afterAuthorizedAt;
    const afterAuthorizationId = value.afterAuthorizationId;
    if (afterAuthorizationId !== null) parseUuidId(afterAuthorizationId, `${label}.afterAuthorizationId`);
    if ((afterAuthorizedAt === null) !== (afterAuthorizationId === null)) {
        throw new Error(`${label} cursor fields must both be null or both be non-null`);
    }
    if (afterAuthorizedAt !== null) {
        if (
            typeof afterAuthorizedAt !== 'string'
            || afterAuthorizedAt.length === 0
            || afterAuthorizedAt.trim() !== afterAuthorizedAt
            || !Number.isFinite(Date.parse(afterAuthorizedAt))
            || new Date(afterAuthorizedAt).toISOString() !== afterAuthorizedAt
        ) {
            throw new Error(`${label}.afterAuthorizedAt must be a canonical timestamp or null`);
        }
        if (
            typeof afterAuthorizationId !== 'string'
            || afterAuthorizationId.length === 0
            || afterAuthorizationId.trim() !== afterAuthorizationId
        ) {
            throw new Error(`${label}.afterAuthorizationId must be a canonical non-empty string or null`);
        }
    }
    if (
        !Number.isSafeInteger(value.limit)
        || value.limit < 1
        || value.limit > PENDING_PRIVATE_ROOM_INVITE_PAGE_MAX
    ) {
        throw new Error(`${label}.limit must be a safe integer from 1 to ${PENDING_PRIVATE_ROOM_INVITE_PAGE_MAX}`);
    }
    return value;
}

export function normalizePendingPrivateRoomInviteDTO(value, label = 'PendingPrivateRoomInviteDTO') {
    assertDeclaredIdFields(value, { 'authorizationId': parseUuidId, 'roomId': parseUuidId, 'targetUserId': parseBetterAuthId, 'authorizingOwnerUserId': parseBetterAuthId, 'authorizingOwnerDeviceId': parseUuidId }, 'normalizePendingPrivateRoomInviteDTO');
    assertExactSearchObject(value, PENDING_PRIVATE_ROOM_INVITE_DTO_FIELDS, label);
    const normalized = {};
    for (const field of PENDING_PRIVATE_ROOM_INVITE_DTO_FIELDS) {
        if (field === 'targetMembershipGeneration') {
            if (!Number.isSafeInteger(value[field]) || value[field] < 1) {
                throw new Error(`${label}.${field} must be a positive safe integer`);
            }
            normalized[field] = value[field];
            continue;
        }
        if (typeof value[field] !== 'string' || value[field].length === 0 || value[field].trim() !== value[field]) {
            throw new Error(`${label}.${field} must be a canonical non-empty string`);
        }
        normalized[field] = value[field];
    }
    if (normalized.status !== 'pending') {
        throw new Error(`${label}.status must be pending`);
    }
    return normalized;
}

export function normalizePendingPrivateRoomInvitePageDTO(
    value,
    label = 'PendingPrivateRoomInvitePageDTO'
) {
    assertExactSearchObject(value, PENDING_PRIVATE_ROOM_INVITE_PAGE_DTO_FIELDS, label);
    if (!Array.isArray(value.invites) || value.invites.length > PENDING_PRIVATE_ROOM_INVITE_PAGE_MAX) {
        throw new Error(`${label}.invites must be an array with at most ${PENDING_PRIVATE_ROOM_INVITE_PAGE_MAX} entries`);
    }
    if (typeof value.hasMore !== 'boolean') {
        throw new Error(`${label}.hasMore must be a boolean`);
    }
    return {
        invites: value.invites.map((invite, index) => normalizePendingPrivateRoomInviteDTO(
            invite,
            `${label}.invites[${index}]`
        )),
        hasMore: value.hasMore
    };
}

export const END_PENDING_PRIVATE_ROOM_INVITE_REQUEST_FIELDS = Object.freeze(['roomId', 'targetUserId']);
export const PENDING_PRIVATE_ROOM_INVITE_ENDED_DTO_FIELDS = Object.freeze(['roomId', 'authorizationId', 'targetUserId', 'disposition']);
export const PRIVATE_ROOM_PENDING_INVITE_PAGE_REQUEST_FIELDS = Object.freeze(['roomId', ...PENDING_PRIVATE_ROOM_INVITE_PAGE_REQUEST_FIELDS]);

export function assertEndPendingPrivateRoomInviteRequest(value, label = 'EndPendingPrivateRoomInviteRequest') {
    assertExactSearchObject(value, END_PENDING_PRIVATE_ROOM_INVITE_REQUEST_FIELDS, label);
    assertDeclaredIdFields(value, { roomId: parseUuidId, targetUserId: parseBetterAuthId }, label);
    return value;
}

export function normalizePendingPrivateRoomInviteEndedDTO(value, label = 'PendingPrivateRoomInviteEndedDTO') {
    assertExactSearchObject(value, PENDING_PRIVATE_ROOM_INVITE_ENDED_DTO_FIELDS, label);
    assertDeclaredIdFields(value, { roomId: parseUuidId, authorizationId: parseUuidId, targetUserId: parseBetterAuthId }, label);
    if (!['declined', 'canceled'].includes(value.disposition)) throw new Error(`${label}.disposition is invalid`);
    return Object.fromEntries(PENDING_PRIVATE_ROOM_INVITE_ENDED_DTO_FIELDS.map(field => [field, value[field]]));
}

export function assertPrivateRoomPendingInvitePageRequest(value, label = 'PrivateRoomPendingInvitePageRequest') {
    assertExactSearchObject(value, PRIVATE_ROOM_PENDING_INVITE_PAGE_REQUEST_FIELDS, label);
    parseUuidId(value.roomId, `${label}.roomId`);
    assertPendingPrivateRoomInvitePageRequest({ afterAuthorizedAt: value.afterAuthorizedAt, afterAuthorizationId: value.afterAuthorizationId, limit: value.limit }, label);
    return value;
}

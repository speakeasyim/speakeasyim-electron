import { PENDING_PRIVATE_ROOM_INVITE_ENDED_DTO_FIELDS, PENDING_PRIVATE_ROOM_INVITE_PAGE_DTO_FIELDS, normalizePendingPrivateRoomInviteEndedDTO, normalizePendingPrivateRoomInvitePageDTO } from '../../../shared/chatDtoContract.mjs';
import { UPLOAD_CHUNK_STORED_FIELDS, UPLOAD_CHUNK_REFUSED_FIELDS, normalizeUploadChunkStoredDTO, normalizeUploadChunkRefusedDTO } from '../../../shared/roomUploadChunkContract.mjs';
import { assertSocketClientIds } from '../../../shared/socketClientIdContract.mjs';
import {
    getForbiddenLegacyChatDTOAliases,
    inspectChatDtoStructure,
    getChatMessageDTOFields,
    getChatMessageEditedDTOFields,
    getChatMessageDeletedDTOFields,
    getChatMessageDeletedForMeDTOFields,
    getChatPermissionsResolvedDTOFields,
    getRoomChatPolicyChangedDTOFields,
    getChatReactionDTOFields,
    getMessageReadUpdateDTOFields,
    getMessagesReadDTOFields,
    getConversationSnapshotDTOFields,
    getConversationHistoryPageDTOFields,
    getConversationReadDTOFields,
    getMessageDeliveryDTOFields,
    getFileUploadSessionDTOFields,
    getFileUploadCompletedDTOFields,
    getFileUploadDiscardedDTOFields,
    getMessageAttachmentListDTOFields,
    getMessageFileAttachedDTOFields,
    getMessageAttachmentDeletedDTOFields,
    getLinkPreviewResponseDTOFields,
    getPollEventDTOFields,
    getForumBoardDTOFields,
    getForumThreadDTOFields,
    getForumSnapshotDTOFields,
    getForumThreadSnapshotDTOFields,
    getForumThreadHistoryPageDTOFields,
    getForumUnreadDTOFields,
    normalizeChatMessageDTO,
    normalizeChatMessageEditedDTO,
    normalizeChatMessageDeletedDTO,
    normalizeChatMessageDeletedForMeDTO,
    normalizeChatPermissionsResolvedDTO,
    normalizeRoomChatPolicyChangedDTO,
    normalizeChatReactionDTO,
    normalizeConversationHistoryPageDTO,
    normalizeConversationReadDTO,
    normalizeConversationSnapshotDTO,
    normalizeFileUploadCompletedDTO,
    normalizeFileUploadSessionDTO,
    normalizeFileUploadDiscardedDTO,
    normalizeLinkPreviewResponseDTO,
    normalizeMessageAttachmentDeletedDTO,
    normalizeMessageAttachmentListDTO,
    normalizeMessageDeliveryDTO,
    normalizeMessageFileAttachedDTO,
    normalizeMessageReadUpdateDTO,
    normalizeMessagesReadDTO,
    normalizePollEventDTO,
    normalizeForumBoardDTO,
    normalizeForumThreadDTO,
    normalizeForumMessageDTO,
    normalizeForumSnapshotDTO,
    normalizeForumThreadSnapshotDTO,
    normalizeForumThreadHistoryPageDTO,
    normalizeForumUnreadDTO,
    normalizePendingPrivateRoomInviteDTO,
    assertRoomPolicyMemberRemovedDTO,
    ROOM_POLICY_MEMBER_REMOVED_DTO_FIELDS
} from '../../../shared/chatDtoContract.mjs';

const FORBIDDEN_LEGACY_ALIASES = Object.freeze(getForbiddenLegacyChatDTOAliases());
const FORBIDDEN_LEGACY_HISTORY_ALIASES = Object.freeze([
    ...FORBIDDEN_LEGACY_ALIASES,
    'pagination',
    'before',
    'beforeId',
    'afterId'
]);
const CHAT_MESSAGE_DTO_FIELDS = Object.freeze(getChatMessageDTOFields());
const CHAT_MESSAGE_EDITED_DTO_FIELDS = Object.freeze(getChatMessageEditedDTOFields());
const CHAT_MESSAGE_DELETED_DTO_FIELDS = Object.freeze(getChatMessageDeletedDTOFields());
const CHAT_MESSAGE_DELETED_FOR_ME_DTO_FIELDS = Object.freeze(getChatMessageDeletedForMeDTOFields());
const ROOM_CHAT_POLICY_CHANGED_DTO_FIELDS = Object.freeze(getRoomChatPolicyChangedDTOFields());
const CHAT_PERMISSIONS_RESOLVED_DTO_FIELDS = Object.freeze(getChatPermissionsResolvedDTOFields());
const CHAT_REACTION_DTO_FIELDS = Object.freeze(getChatReactionDTOFields());
const MESSAGE_READ_UPDATE_DTO_FIELDS = Object.freeze(getMessageReadUpdateDTOFields());
const MESSAGES_READ_DTO_FIELDS = Object.freeze(getMessagesReadDTOFields());
const CONVERSATION_SNAPSHOT_DTO_FIELDS = Object.freeze(getConversationSnapshotDTOFields());
const CONVERSATION_HISTORY_PAGE_DTO_FIELDS = Object.freeze(getConversationHistoryPageDTOFields());
const CONVERSATION_READ_DTO_FIELDS = Object.freeze(getConversationReadDTOFields());
const MESSAGE_DELIVERY_DTO_FIELDS = Object.freeze(getMessageDeliveryDTOFields());
const FILE_UPLOAD_SESSION_DTO_FIELDS = Object.freeze(getFileUploadSessionDTOFields());
const FILE_UPLOAD_COMPLETED_DTO_FIELDS = Object.freeze(getFileUploadCompletedDTOFields());
const FILE_UPLOAD_DISCARDED_DTO_FIELDS = Object.freeze(getFileUploadDiscardedDTOFields());
const MESSAGE_ATTACHMENT_LIST_DTO_FIELDS = Object.freeze(getMessageAttachmentListDTOFields());
const MESSAGE_FILE_ATTACHED_DTO_FIELDS = Object.freeze(getMessageFileAttachedDTOFields());
const MESSAGE_ATTACHMENT_DELETED_DTO_FIELDS = Object.freeze(getMessageAttachmentDeletedDTOFields());
const LINK_PREVIEW_RESPONSE_DTO_FIELDS = Object.freeze(getLinkPreviewResponseDTOFields());
const POLL_EVENT_DTO_FIELDS = Object.freeze(getPollEventDTOFields());
const FORUM_BOARD_DTO_FIELDS = Object.freeze(getForumBoardDTOFields());
const FORUM_THREAD_DTO_FIELDS = Object.freeze(getForumThreadDTOFields());
const FORUM_SNAPSHOT_DTO_FIELDS = Object.freeze(getForumSnapshotDTOFields());
const FORUM_THREAD_SNAPSHOT_DTO_FIELDS = Object.freeze(getForumThreadSnapshotDTOFields());
const FORUM_THREAD_HISTORY_PAGE_DTO_FIELDS = Object.freeze(getForumThreadHistoryPageDTOFields());
const FORUM_UNREAD_DTO_FIELDS = Object.freeze(getForumUnreadDTOFields());
const FORUM_THREAD_CREATED_DTO_FIELDS = Object.freeze(['thread', 'rootMessage']);
const FORUM_REPLY_CREATED_DTO_FIELDS = Object.freeze(['thread', 'message']);
const FORUM_BOARD_DELETED_DTO_FIELDS = Object.freeze(['boardId', 'roomId', 'deleted']);
const FORUM_THREAD_DELETED_DTO_FIELDS = Object.freeze(['threadId', 'boardId', 'roomId', 'deleted']);
const FORUM_THREAD_READ_DTO_FIELDS = Object.freeze(['threadId', 'lastReadMessageId', 'readAt', 'unreadCount', 'roomId']);
const ROOM_MEMBER_DTO_FIELDS = Object.freeze(['roomId', 'userId', 'role', 'userDisplayName']);
const ROOM_MEMBER_LIST_DTO_FIELDS = Object.freeze(['roomId', 'members']);
const PENDING_PRIVATE_ROOM_INVITE_CREATED_DTO_FIELDS = Object.freeze(['invite']);
const CHAT_MESSAGE_HIDDEN_DTO_FIELDS = Object.freeze(['messageId', 'roomId', 'hiddenBy', 'hiddenByName', 'reason', 'hiddenAt']);
const CHAT_TYPING_DTO_FIELDS = Object.freeze(['roomId', 'userId', 'userDisplayName', 'isTyping']);
const LINK_PREVIEW_ERROR_DTO_FIELDS = Object.freeze(['messageId', 'roomId', 'url', 'error']);

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function hasOwn(value, key) {
    return Object.prototype.hasOwnProperty.call(value || {}, key);
}

function normalizeContractString(value) {
    const normalized = (value ?? '');
    return normalized || null;
}

function findUnexpectedFields(value, allowedFields, path = '') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return [];
    }
    const allowed = new Set(allowedFields);
    return Object.keys(value)
        .filter((key) => !allowed.has(key))
        .map((key) => (path ? `${path}.${key}` : key));
}

function normalizeDirection(envelope) {
    const direction = String(envelope?.direction || '').trim().toLowerCase();
    if (direction === 'response' || direction === 'push') {
        return direction;
    }
    return envelope?.id !== undefined && envelope?.id !== null ? 'response' : 'push';
}


function requireFields(dto, fields) {
    return fields.filter((field) => !hasOwn(dto, field));
}

function normalizeChatMessagePayload(data) {
    return normalizeChatMessageDTO(data);
}

function normalizeTypingPayload(data) {
    const source = asObject(data);
    if (!source) {
        return null;
    }
    return Object.fromEntries(CHAT_TYPING_DTO_FIELDS
        .filter((field) => hasOwn(source, field))
        .map((field) => [field, source[field]]));
}

function normalizeDeliveryPayload(data) {
    return normalizeMessageDeliveryDTO(data);
}

function normalizeMessageHiddenPayload(data) {
    const source = asObject(data);
    if (!source) {
        return null;
    }
    return Object.fromEntries(CHAT_MESSAGE_HIDDEN_DTO_FIELDS
        .filter((field) => hasOwn(source, field))
        .map((field) => [field, source[field]]));
}

function normalizeLinkPreviewErrorPayload(data) {
    const source = asObject(data);
    if (!source) {
        return null;
    }
    return Object.fromEntries(LINK_PREVIEW_ERROR_DTO_FIELDS
        .filter((field) => hasOwn(source, field))
        .map((field) => [field, source[field]]));
}

function normalizeForumThreadCreatedPayload(data) {
    const source = asObject(data);
    if (!source) {
        return null;
    }
    const thread = normalizeForumThreadDTO(source.thread);
    const rootMessage = normalizeForumMessageDTO(source.rootMessage);
    if (!thread || !rootMessage?.threadId) {
        return null;
    }
    return { thread, rootMessage };
}

function normalizeForumReplyCreatedPayload(data) {
    const source = asObject(data);
    if (!source) {
        return null;
    }
    const thread = normalizeForumThreadDTO(source.thread);
    const message = normalizeForumMessageDTO(source.message);
    if (!thread || !message?.threadId) {
        return null;
    }
    return { thread, message };
}

function normalizeForumBoardDeletedPayload(data) {
    const source = asObject(data);
    if (!source) {
        return null;
    }
    return Object.fromEntries(FORUM_BOARD_DELETED_DTO_FIELDS
        .filter((field) => hasOwn(source, field))
        .map((field) => [field, source[field]]));
}

function normalizeForumThreadDeletedPayload(data) {
    const source = asObject(data);
    if (!source) {
        return null;
    }
    return Object.fromEntries(FORUM_THREAD_DELETED_DTO_FIELDS
        .filter((field) => hasOwn(source, field))
        .map((field) => [field, source[field]]));
}

function normalizeForumThreadReadPayload(data) {
    const source = asObject(data);
    if (!source) {
        return null;
    }
    return Object.fromEntries(FORUM_THREAD_READ_DTO_FIELDS
        .filter((field) => hasOwn(source, field))
        .map((field) => [field, source[field]]));
}

function normalizeUploadSessionPayload(data) {
    return normalizeFileUploadSessionDTO(data);
}

function normalizeAttachmentListPayload(data) {
    return normalizeMessageAttachmentListDTO(data);
}

function normalizeAttachmentDeletedPayload(data) {
    return normalizeMessageAttachmentDeletedDTO(data);
}

function createDescriptor(eventName, descriptor) {
    return Object.freeze({
        eventName,
        canonicalName: descriptor.canonicalName,
        directions: Object.freeze(descriptor.directions),
        allowedFields: Object.freeze(descriptor.allowedFields),
        normalize: descriptor.normalize,
        requiredFields: Object.freeze(descriptor.requiredFields),
        forbiddenLegacyAliases: Object.freeze(descriptor.forbiddenLegacyAliases)
    });
}

function normalizeRoomMemberDTO(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return null;
    }
    if (findUnexpectedFields(data, ROOM_MEMBER_DTO_FIELDS).length > 0) {
        return null;
    }
    const roomId = normalizeContractString(data.roomId);
    const userId = normalizeContractString(data.userId);
    const role = normalizeContractString(data.role);
    const userDisplayName = normalizeContractString(data.userDisplayName);
    if (!roomId || !userId || !role || !userDisplayName) {
        return null;
    }
    return {
        roomId,
        userId,
        role,
        userDisplayName
    };
}

function normalizeRoomMemberListDTO(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return null;
    }
    if (findUnexpectedFields(data, ROOM_MEMBER_LIST_DTO_FIELDS).length > 0) {
        return null;
    }
    const roomId = normalizeContractString(data.roomId);
    if (!roomId || !Array.isArray(data.members)) {
        return null;
    }
    const members = data.members.map(normalizeRoomMemberDTO);
    if (members.some((member) => !member || member.roomId !== roomId)) {
        return null;
    }
    return {
        roomId,
        members
    };
}

function normalizePendingPrivateRoomInviteCreatedDTO(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return null;
    }
    if (findUnexpectedFields(data, PENDING_PRIVATE_ROOM_INVITE_CREATED_DTO_FIELDS).length > 0) {
        return null;
    }
    try {
        return { invite: normalizePendingPrivateRoomInviteDTO(data.invite) };
    } catch {
        return null;
    }
}

function normalizeRoomPolicyMemberRemovedDTO(data) {
    try {
        return assertRoomPolicyMemberRemovedDTO(data);
    } catch {
        return null;
    }
}

const DESCRIPTORS = Object.freeze({
    privateRoomRenamed: createDescriptor('privateRoomRenamed', {
        canonicalName: 'PrivateRoomRenamedDTO',
        directions: ['response'],
        allowedFields: ['roomId', 'name'],
        requiredFields: ['roomId', 'name'],
        normalize: (data) => typeof data?.name === 'string' && data.name.trim().length > 0 && data.name.length <= 100 ? data : null,
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    roomMembersListed: createDescriptor('roomMembersListed', {
        canonicalName: 'RoomMemberListDTO',
        directions: ['response'],
        allowedFields: ROOM_MEMBER_LIST_DTO_FIELDS,
        normalize: normalizeRoomMemberListDTO,
        requiredFields: ['roomId', 'members'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    roomPolicyMemberGranted: createDescriptor('roomPolicyMemberGranted', {
        canonicalName: 'RoomMemberDTO',
        directions: ['response'],
        allowedFields: ROOM_MEMBER_DTO_FIELDS,
        normalize: normalizeRoomMemberDTO,
        requiredFields: ['roomId', 'userId', 'role', 'userDisplayName'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    roomPolicyMemberRemoved: createDescriptor('roomPolicyMemberRemoved', {
        canonicalName: 'RoomPolicyMemberRemovedDTO',
        directions: ['response'],
        allowedFields: ROOM_POLICY_MEMBER_REMOVED_DTO_FIELDS,
        normalize: normalizeRoomPolicyMemberRemovedDTO,
        requiredFields: ROOM_POLICY_MEMBER_REMOVED_DTO_FIELDS,
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    roomChatPolicyChanged: createDescriptor('roomChatPolicyChanged', {
        canonicalName: 'RoomChatPolicyChangedDTO',
        directions: ['push'],
        allowedFields: ROOM_CHAT_POLICY_CHANGED_DTO_FIELDS,
        normalize: normalizeRoomChatPolicyChangedDTO,
        requiredFields: ROOM_CHAT_POLICY_CHANGED_DTO_FIELDS,
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    pendingPrivateRoomInviteEnded: createDescriptor('pendingPrivateRoomInviteEnded', {
        canonicalName: 'PendingPrivateRoomInviteEndedDTO', directions: ['push', 'response'],
        allowedFields: PENDING_PRIVATE_ROOM_INVITE_ENDED_DTO_FIELDS,
        normalize: normalizePendingPrivateRoomInviteEndedDTO,
        requiredFields: PENDING_PRIVATE_ROOM_INVITE_ENDED_DTO_FIELDS,
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    privateRoomPendingInvitesListed: createDescriptor('privateRoomPendingInvitesListed', {
        canonicalName: 'PrivateRoomPendingInvitesListedDTO', directions: ['response'],
        allowedFields: PENDING_PRIVATE_ROOM_INVITE_PAGE_DTO_FIELDS,
        normalize: normalizePendingPrivateRoomInvitePageDTO,
        requiredFields: PENDING_PRIVATE_ROOM_INVITE_PAGE_DTO_FIELDS,
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    pendingPrivateRoomInviteCreated: createDescriptor('pendingPrivateRoomInviteCreated', {
        canonicalName: 'PendingPrivateRoomInviteCreatedDTO',
        directions: ['push'],
        allowedFields: PENDING_PRIVATE_ROOM_INVITE_CREATED_DTO_FIELDS,
        normalize: normalizePendingPrivateRoomInviteCreatedDTO,
        requiredFields: ['invite'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    getForumSnapshot: createDescriptor('getForumSnapshot', {
        canonicalName: 'ForumSnapshotDTO',
        directions: ['response'],
        allowedFields: FORUM_SNAPSHOT_DTO_FIELDS,
        normalize: (data) => normalizeForumSnapshotDTO(data),
        requiredFields: ['roomId', 'boards', 'threadsByBoardId'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    forumBoardCreated: createDescriptor('forumBoardCreated', {
        canonicalName: 'ForumBoardDTO',
        directions: ['response', 'push'],
        allowedFields: FORUM_BOARD_DTO_FIELDS,
        normalize: (data) => normalizeForumBoardDTO(data),
        requiredFields: ['boardId', 'roomId', 'name'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    forumBoardUpdated: createDescriptor('forumBoardUpdated', {
        canonicalName: 'ForumBoardDTO',
        directions: ['response', 'push'],
        allowedFields: FORUM_BOARD_DTO_FIELDS,
        normalize: (data) => normalizeForumBoardDTO(data),
        requiredFields: ['boardId', 'roomId', 'name'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    forumBoardDeleted: createDescriptor('forumBoardDeleted', {
        canonicalName: 'ForumBoardDeletedDTO',
        directions: ['response', 'push'],
        allowedFields: FORUM_BOARD_DELETED_DTO_FIELDS,
        normalize: normalizeForumBoardDeletedPayload,
        requiredFields: ['boardId', 'roomId', 'deleted'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    forumThreadCreated: createDescriptor('forumThreadCreated', {
        canonicalName: 'ForumThreadCreatedDTO',
        directions: ['response', 'push'],
        allowedFields: FORUM_THREAD_CREATED_DTO_FIELDS,
        normalize: normalizeForumThreadCreatedPayload,
        requiredFields: ['thread', 'rootMessage'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    forumThreadUpdated: createDescriptor('forumThreadUpdated', {
        canonicalName: 'ForumThreadDTO',
        directions: ['response', 'push'],
        allowedFields: FORUM_THREAD_DTO_FIELDS,
        normalize: (data) => normalizeForumThreadDTO(data),
        requiredFields: ['threadId', 'boardId', 'roomId', 'title'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    forumThreadDeleted: createDescriptor('forumThreadDeleted', {
        canonicalName: 'ForumThreadDeletedDTO',
        directions: ['response', 'push'],
        allowedFields: FORUM_THREAD_DELETED_DTO_FIELDS,
        normalize: normalizeForumThreadDeletedPayload,
        requiredFields: ['threadId', 'boardId', 'roomId', 'deleted'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    getForumThreadSnapshot: createDescriptor('getForumThreadSnapshot', {
        canonicalName: 'ForumThreadSnapshotDTO',
        directions: ['response'],
        allowedFields: FORUM_THREAD_SNAPSHOT_DTO_FIELDS,
        normalize: (data) => normalizeForumThreadSnapshotDTO(data),
        requiredFields: ['thread', 'messages', 'readState', 'page'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    getForumThreadHistoryPage: createDescriptor('getForumThreadHistoryPage', {
        canonicalName: 'ForumThreadHistoryPageDTO',
        directions: ['response'],
        allowedFields: FORUM_THREAD_HISTORY_PAGE_DTO_FIELDS,
        normalize: (data) => normalizeForumThreadHistoryPageDTO(data),
        requiredFields: ['threadId', 'roomId', 'messages', 'page'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    forumReplyCreated: createDescriptor('forumReplyCreated', {
        canonicalName: 'ForumReplyCreatedDTO',
        directions: ['response', 'push'],
        allowedFields: FORUM_REPLY_CREATED_DTO_FIELDS,
        normalize: normalizeForumReplyCreatedPayload,
        requiredFields: ['thread', 'message'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    forumThreadRead: createDescriptor('forumThreadRead', {
        canonicalName: 'ForumThreadReadDTO',
        directions: ['response', 'push'],
        allowedFields: FORUM_THREAD_READ_DTO_FIELDS,
        normalize: normalizeForumThreadReadPayload,
        requiredFields: ['threadId', 'lastReadMessageId', 'readAt', 'unreadCount', 'roomId'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    getForumUnreadCounts: createDescriptor('getForumUnreadCounts', {
        canonicalName: 'ForumUnreadDTO',
        directions: ['response'],
        allowedFields: FORUM_UNREAD_DTO_FIELDS,
        normalize: (data) => normalizeForumUnreadDTO(data),
        requiredFields: ['roomId', 'unreadThreads', 'unreadMessages', 'threads'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    chatMessageSent: createDescriptor('chatMessageSent', {
        canonicalName: 'ChatMessageDTO',
        directions: ['response', 'push'],
        allowedFields: CHAT_MESSAGE_DTO_FIELDS,
        normalize: normalizeChatMessagePayload,
        requiredFields: ['id', 'roomId', 'forumThreadId', 'message', 'reactions', 'attachments', 'linkPreviews'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    newChatMessage: createDescriptor('newChatMessage', {
        canonicalName: 'ChatMessageDTO',
        // response = requested backfill (delivered-event replay); push = live.
        directions: ['response', 'push'],
        allowedFields: CHAT_MESSAGE_DTO_FIELDS,
        normalize: normalizeChatMessagePayload,
        requiredFields: ['id', 'roomId', 'forumThreadId', 'message', 'reactions', 'attachments', 'linkPreviews'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    encryptedRoomConversationSnapshot: createDescriptor('encryptedRoomConversationSnapshot', {
        canonicalName: 'EncryptedRoomConversationSnapshotDTO',
        directions: ['response'],
        allowedFields: CONVERSATION_SNAPSHOT_DTO_FIELDS,
        normalize: (data) => normalizeConversationSnapshotDTO(data),
        requiredFields: ['roomId', 'messages', 'readState', 'page', 'undecryptableHistoryEventCount'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_HISTORY_ALIASES
    }),
    encryptedRoomConversationHistoryPage: createDescriptor('encryptedRoomConversationHistoryPage', {
        canonicalName: 'EncryptedRoomConversationHistoryPageDTO',
        directions: ['response'],
        allowedFields: CONVERSATION_HISTORY_PAGE_DTO_FIELDS,
        normalize: (data) => normalizeConversationHistoryPageDTO(data),
        requiredFields: ['roomId', 'messages', 'page', 'undecryptableHistoryEventCount'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_HISTORY_ALIASES
    }),
    chatMessageEdited: createDescriptor('chatMessageEdited', {
        canonicalName: 'ChatMessageEditedDTO',
        directions: ['response', 'push'],
        allowedFields: CHAT_MESSAGE_EDITED_DTO_FIELDS,
        normalize: (data) => normalizeChatMessageEditedDTO(data),
        requiredFields: ['messageId', 'roomId', 'message', 'editedAt', 'editedBy'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    chatMessageDeleted: createDescriptor('chatMessageDeleted', {
        canonicalName: 'ChatMessageDeletedDTO',
        directions: ['response', 'push'],
        allowedFields: CHAT_MESSAGE_DELETED_DTO_FIELDS,
        normalize: (data) => normalizeChatMessageDeletedDTO(data),
        requiredFields: ['messageId', 'roomId', 'deletedBy', 'deletedAt'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    chatMessageDeletedForMe: createDescriptor('chatMessageDeletedForMe', {
        canonicalName: 'ChatMessageDeletedForMeDTO',
        directions: ['response'],
        allowedFields: CHAT_MESSAGE_DELETED_FOR_ME_DTO_FIELDS,
        normalize: (data) => normalizeChatMessageDeletedForMeDTO(data),
        requiredFields: ['messageId', 'roomId'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    chatPermissionsResolved: createDescriptor('chatPermissionsResolved', {
        canonicalName: 'ChatPermissionsResolvedDTO',
        directions: ['response'],
        allowedFields: CHAT_PERMISSIONS_RESOLVED_DTO_FIELDS,
        normalize: (data) => normalizeChatPermissionsResolvedDTO(data),
        requiredFields: ['roomId', 'canDeleteOwn', 'canDeleteAny', 'chatPolicyRevision', 'allowReactions', 'allowReplies', 'allowEdits', 'editTimeLimitMinutes', 'maxMessageLength'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    chatMessageHidden: createDescriptor('chatMessageHidden', {
        canonicalName: 'ChatMessageHiddenDTO',
        directions: ['response', 'push'],
        allowedFields: CHAT_MESSAGE_HIDDEN_DTO_FIELDS,
        normalize: normalizeMessageHiddenPayload,
        requiredFields: ['messageId', 'roomId', 'hiddenBy', 'reason'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    reactionAdded: createDescriptor('reactionAdded', {
        canonicalName: 'ChatReactionAddedDTO',
        directions: ['response', 'push'],
        allowedFields: CHAT_REACTION_DTO_FIELDS,
        normalize: (data) => normalizeChatReactionDTO(data),
        requiredFields: ['messageId', 'roomId', 'reaction', 'userId', 'userDisplayName', 'success'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    reactionRemoved: createDescriptor('reactionRemoved', {
        canonicalName: 'ChatReactionRemovedDTO',
        directions: ['response', 'push'],
        allowedFields: CHAT_REACTION_DTO_FIELDS,
        normalize: (data) => normalizeChatReactionDTO(data),
        requiredFields: ['messageId', 'roomId', 'reaction', 'userId', 'userDisplayName', 'success'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    messageReadUpdate: createDescriptor('messageReadUpdate', {
        canonicalName: 'MessageReadUpdateDTO',
        directions: ['push'],
        allowedFields: MESSAGE_READ_UPDATE_DTO_FIELDS,
        normalize: (data) => normalizeMessageReadUpdateDTO(data),
        requiredFields: ['roomId', 'lastReadMessageId', 'readByUserId', 'readByUserName', 'readAt', 'unreadCount'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    messagesRead: createDescriptor('messagesRead', {
        canonicalName: 'MessagesReadDTO',
        directions: ['response', 'push'],
        allowedFields: MESSAGES_READ_DTO_FIELDS,
        normalize: (data) => normalizeMessagesReadDTO(data),
        requiredFields: ['roomId', 'lastReadMessageId', 'readAt', 'unreadCount'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    markConversationRead: createDescriptor('markConversationRead', {
        canonicalName: 'ConversationReadDTO',
        directions: ['response'],
        allowedFields: CONVERSATION_READ_DTO_FIELDS,
        normalize: (data) => normalizeConversationReadDTO(data),
        requiredFields: ['roomId', 'lastReadMessageId', 'unreadCount', 'readAt'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_HISTORY_ALIASES
    }),
    messageDeliveryUpdate: createDescriptor('messageDeliveryUpdate', {
        canonicalName: 'MessageDeliveryUpdateDTO',
        directions: ['push'],
        allowedFields: MESSAGE_DELIVERY_DTO_FIELDS,
        normalize: normalizeDeliveryPayload,
        requiredFields: ['roomId', 'messageId', 'deliveredAt'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    messagesDelivered: createDescriptor('messagesDelivered', {
        canonicalName: 'MessagesDeliveredDTO',
        directions: ['response', 'push'],
        allowedFields: MESSAGE_DELIVERY_DTO_FIELDS,
        normalize: normalizeDeliveryPayload,
        requiredFields: ['roomId', 'messageId', 'deliveredAt'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    fileUploadChunkStored: createDescriptor('fileUploadChunkStored', {
        canonicalName: 'FileUploadChunkStoredDTO', directions: ['push'], allowedFields: UPLOAD_CHUNK_STORED_FIELDS,
        requiredFields: UPLOAD_CHUNK_STORED_FIELDS, normalize: normalizeUploadChunkStoredDTO, forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    fileUploadChunkRefused: createDescriptor('fileUploadChunkRefused', {
        canonicalName: 'FileUploadChunkRefusedDTO', directions: ['push'], allowedFields: UPLOAD_CHUNK_REFUSED_FIELDS,
        requiredFields: UPLOAD_CHUNK_REFUSED_FIELDS, normalize: normalizeUploadChunkRefusedDTO, forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    fileUploadSessionCreated: createDescriptor('fileUploadSessionCreated', {
        canonicalName: 'FileUploadSessionDTO',
        directions: ['response'],
        allowedFields: FILE_UPLOAD_SESSION_DTO_FIELDS,
        normalize: normalizeUploadSessionPayload,
        requiredFields: ['uploadId', 'expiresAt', 'filename', 'size', 'mimeType'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    fileUploaded: createDescriptor('fileUploaded', {
        canonicalName: 'FileUploadCompletedDTO',
        directions: ['response', 'push'],
        allowedFields: FILE_UPLOAD_COMPLETED_DTO_FIELDS,
        normalize: (data) => normalizeFileUploadCompletedDTO(data),
        requiredFields: ['uploadId', 'messageId', 'roomId', 'success', 'file'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    fileUploadDiscarded: createDescriptor('fileUploadDiscarded', {
        canonicalName: 'FileUploadDiscardedDTO',
        directions: ['response'],
        allowedFields: FILE_UPLOAD_DISCARDED_DTO_FIELDS,
        normalize: (data) => normalizeFileUploadDiscardedDTO(data),
        requiredFields: ['uploadId', 'discarded'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    messageFileAttached: createDescriptor('messageFileAttached', {
        canonicalName: 'MessageFileAttachedDTO',
        directions: ['response', 'push'],
        allowedFields: MESSAGE_FILE_ATTACHED_DTO_FIELDS,
        normalize: (data) => normalizeMessageFileAttachedDTO(data),
        requiredFields: ['messageId', 'roomId', 'file', 'uploadedBy', 'uploadedAt'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    messageAttachments: createDescriptor('messageAttachments', {
        canonicalName: 'MessageAttachmentListDTO',
        directions: ['response'],
        allowedFields: MESSAGE_ATTACHMENT_LIST_DTO_FIELDS,
        normalize: normalizeAttachmentListPayload,
        requiredFields: ['messageId', 'roomId', 'attachments', 'totalCount', 'totalSize'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    fileAttachmentDeleted: createDescriptor('fileAttachmentDeleted', {
        canonicalName: 'MessageAttachmentDeletedDTO',
        directions: ['response', 'push'],
        allowedFields: MESSAGE_ATTACHMENT_DELETED_DTO_FIELDS,
        normalize: normalizeAttachmentDeletedPayload,
        requiredFields: ['fileId', 'filename', 'messageId', 'roomId', 'deletedBy', 'deletedByName', 'deletedAt'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    linkPreview: createDescriptor('linkPreview', {
        canonicalName: 'LinkPreviewResponseDTO',
        directions: ['push'],
        allowedFields: LINK_PREVIEW_RESPONSE_DTO_FIELDS,
        normalize: (data) => normalizeLinkPreviewResponseDTO(data),
        requiredFields: ['messageId', 'roomId', 'url', 'preview', 'requestedAt'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    linkPreviewResponse: createDescriptor('linkPreviewResponse', {
        canonicalName: 'LinkPreviewResponseDTO',
        directions: ['response', 'push'],
        allowedFields: LINK_PREVIEW_RESPONSE_DTO_FIELDS,
        normalize: (data) => normalizeLinkPreviewResponseDTO(data),
        requiredFields: ['messageId', 'roomId', 'url', 'preview', 'requestedAt'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    linkPreviewError: createDescriptor('linkPreviewError', {
        canonicalName: 'LinkPreviewErrorDTO',
        directions: ['response', 'push'],
        allowedFields: LINK_PREVIEW_ERROR_DTO_FIELDS,
        normalize: normalizeLinkPreviewErrorPayload,
        requiredFields: ['messageId', 'url', 'error'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    pollVoteUpdate: createDescriptor('pollVoteUpdate', {
        canonicalName: 'PollEventDTO',
        // 'response' matches reactionAdded: the E2EE sender locally echoes
        // its own poll.vote envelope with direction 'response'.
        directions: ['response', 'push'],
        allowedFields: POLL_EVENT_DTO_FIELDS,
        normalize: (data) => normalizePollEventDTO(data),
        requiredFields: ['messageId', 'roomId', 'forumThreadId', 'success', 'action', 'voterId', 'optionIndex', 'results', 'closedAt'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    pollVoteResult: createDescriptor('pollVoteResult', {
        canonicalName: 'PollEventDTO',
        directions: ['response', 'push'],
        allowedFields: POLL_EVENT_DTO_FIELDS,
        normalize: (data) => normalizePollEventDTO(data),
        requiredFields: ['messageId', 'roomId', 'forumThreadId', 'success', 'action', 'voterId', 'optionIndex', 'results', 'closedAt'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    pollResults: createDescriptor('pollResults', {
        canonicalName: 'PollEventDTO',
        directions: ['response', 'push'],
        allowedFields: POLL_EVENT_DTO_FIELDS,
        normalize: (data) => normalizePollEventDTO(data),
        requiredFields: ['messageId', 'roomId', 'forumThreadId', 'success', 'action', 'voterId', 'optionIndex', 'results', 'closedAt'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    pollClosed: createDescriptor('pollClosed', {
        canonicalName: 'PollEventDTO',
        directions: ['push'],
        allowedFields: POLL_EVENT_DTO_FIELDS,
        normalize: (data) => normalizePollEventDTO(data),
        requiredFields: ['messageId', 'roomId', 'forumThreadId', 'success', 'action', 'voterId', 'optionIndex', 'results', 'closedAt'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    userStartedTyping: createDescriptor('userStartedTyping', {
        canonicalName: 'ChatTypingDTO',
        directions: ['push'],
        allowedFields: CHAT_TYPING_DTO_FIELDS,
        normalize: (data) => ({ ...normalizeTypingPayload(data), isTyping: true }),
        requiredFields: ['roomId', 'userId', 'isTyping'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    userStoppedTyping: createDescriptor('userStoppedTyping', {
        canonicalName: 'ChatTypingDTO',
        directions: ['push'],
        allowedFields: CHAT_TYPING_DTO_FIELDS,
        normalize: (data) => ({ ...normalizeTypingPayload(data), isTyping: false }),
        requiredFields: ['roomId', 'userId', 'isTyping'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    typingStarted: createDescriptor('typingStarted', {
        canonicalName: 'ChatTypingDTO',
        directions: ['response', 'push'],
        allowedFields: CHAT_TYPING_DTO_FIELDS,
        normalize: (data) => ({ ...normalizeTypingPayload(data), isTyping: true }),
        requiredFields: ['roomId', 'isTyping'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    }),
    typingStopped: createDescriptor('typingStopped', {
        canonicalName: 'ChatTypingDTO',
        directions: ['response', 'push'],
        allowedFields: CHAT_TYPING_DTO_FIELDS,
        normalize: (data) => ({ ...normalizeTypingPayload(data), isTyping: false }),
        requiredFields: ['roomId', 'isTyping'],
        forbiddenLegacyAliases: FORBIDDEN_LEGACY_ALIASES
    })
});

export const WIRE_INGRESS_SOURCE = 'SocketIngressDispatcher';

export const WIRE_FORUM_EVENTS = Object.freeze([
    'getForumSnapshot', 'forumBoardCreated', 'forumBoardUpdated', 'forumBoardDeleted',
    'forumThreadCreated', 'forumThreadUpdated', 'forumThreadDeleted', 'getForumThreadSnapshot',
    'getForumThreadHistoryPage', 'forumReplyCreated', 'forumThreadRead', 'getForumUnreadCounts',
    'chatMessageDeleted', 'reactionAdded', 'reactionRemoved', 'fileUploaded', 'linkPreview',
    'pollVoteUpdate', 'pollVoteResult', 'pollResults'
]);

export const WIRE_CONVERSATION_EVENTS = Object.freeze([
    ...WIRE_FORUM_EVENTS,
    'chatMessageDeletedForMe', 'fileUploadSessionCreated', 'fileUploadChunkStored',
    'fileUploadChunkRefused', 'roomChatPolicyChanged', 'pendingPrivateRoomInviteCreated', 'pendingPrivateRoomInviteEnded'
]);

export function listWireForumEventRoomIds(dto) {
    const scopes = [dto, dto.thread, dto.rootMessage, ...(Array.isArray(dto.messages) ? dto.messages : [])];
    if (dto.message !== null && typeof dto.message === 'object') scopes.push(dto.message);
    return [...new Set(scopes
        .filter((scope) => scope !== null && typeof scope === 'object' && typeof scope.roomId === 'string')
        .map((scope) => scope.roomId))];
}

export function createChatSocketContractRegistry() {
    function getDescriptor(eventName) {
        return DESCRIPTORS[String(eventName || '').trim()] || null;
    }

    function validateEnvelope(envelope) {
        const eventName = String(envelope?.event || '').trim();
        const descriptor = getDescriptor(eventName);
        const direction = normalizeDirection(envelope);

        if (!descriptor) {
            return {
                accepted: false,
                eventName,
                direction,
                reason: 'unknown-chat-event',
                errors: [`No Client V2 chat socket contract registered for ${eventName || 'unknown event'}`]
            };
        }

        const rawData = envelope?.data;
        if (!asObject(rawData)) {
            return {
                accepted: false,
                eventName,
                canonicalName: descriptor.canonicalName,
                direction,
                reason: 'invalid-data-shape',
                errors: [`${descriptor.canonicalName} data must be an object`]
            };
        }

        const rawInspection = inspectChatDtoStructure(rawData, {
            forbiddenAliases: descriptor.forbiddenLegacyAliases
        });
        if (rawInspection.violation) {
            return {
                accepted: false,
                eventName,
                canonicalName: descriptor.canonicalName,
                direction,
                reason: 'structural-limits-exceeded',
                errors: [
                    `${descriptor.canonicalName} ${rawInspection.violation.type} at ${rawInspection.violation.path || '<root>'}`
                ]
            };
        }
        if (rawInspection.forbiddenAliases.length > 0) {
            return {
                accepted: false,
                eventName,
                canonicalName: descriptor.canonicalName,
                direction,
                reason: 'legacy-alias-present',
                errors: rawInspection.forbiddenAliases.map((alias) => `Forbidden legacy alias present at ${alias}`)
            };
        }

        if (!descriptor.directions.includes(direction)) {
            return {
                accepted: false,
                eventName,
                canonicalName: descriptor.canonicalName,
                direction,
                reason: 'invalid-direction',
                errors: [`${descriptor.canonicalName} does not allow ${direction} direction`]
            };
        }

        const droppedFields = findUnexpectedFields(rawData, descriptor.allowedFields).sort();
        const data = Object.fromEntries(Object.entries(rawData).filter(([field]) => descriptor.allowedFields.includes(field)));
        assertSocketClientIds(eventName, data);
        const dto = descriptor.normalize(data);
        if (!dto || typeof dto !== 'object') {
            return {
                accepted: false,
                eventName,
                canonicalName: descriptor.canonicalName,
                direction,
                reason: 'normalizer-returned-empty',
                errors: [`${descriptor.canonicalName} normalizer returned empty DTO`]
            };
        }

        const missingFields = requireFields(dto, descriptor.requiredFields);
        const dtoInspection = inspectChatDtoStructure(dto, {
            forbiddenAliases: descriptor.forbiddenLegacyAliases
        });
        if (dtoInspection.violation) {
            return {
                accepted: false,
                eventName,
                canonicalName: descriptor.canonicalName,
                direction,
                reason: 'structural-limits-exceeded',
                errors: [
                    `${descriptor.canonicalName} normalized DTO ${dtoInspection.violation.type} at ${dtoInspection.violation.path || '<root>'}`
                ]
            };
        }
        if (missingFields.length > 0 || dtoInspection.forbiddenAliases.length > 0) {
            return {
                accepted: false,
                eventName,
                canonicalName: descriptor.canonicalName,
                direction,
                reason: missingFields.length > 0 ? 'missing-required-fields' : 'legacy-alias-present',
                errors: [
                    ...missingFields.map((field) => `${descriptor.canonicalName} missing required field ${field}`),
                    ...dtoInspection.forbiddenAliases.map((alias) => `Forbidden legacy alias present at normalized DTO ${alias}`)
                ],
                dto: clone(dto)
            };
        }

        return {
            accepted: true,
            droppedFields,
            eventName,
            canonicalName: descriptor.canonicalName,
            direction,
            dto: clone(dto),
            requiredFields: [...descriptor.requiredFields],
            forbiddenLegacyAliases: [...descriptor.forbiddenLegacyAliases]
        };
    }

    return Object.freeze({
        getDescriptor,
        validateEnvelope,
        getDiagnostics() {
            return {
                source: 'client-v2-chat-socket-contract-registry',
                canonicalDtoNames: Array.from(new Set(
                    Object.values(DESCRIPTORS).map((descriptor) => descriptor.canonicalName)
                )).sort(),
                events: Object.fromEntries(Object.entries(DESCRIPTORS).map(([eventName, descriptor]) => [
                    eventName,
                    {
                        canonicalName: descriptor.canonicalName,
                        directions: [...descriptor.directions],
                        allowedFields: [...descriptor.allowedFields],
                        requiredFields: [...descriptor.requiredFields],
                        forbiddenLegacyAliases: [...descriptor.forbiddenLegacyAliases]
                    }
                ]))
            };
        }
    });
}

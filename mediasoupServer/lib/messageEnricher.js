import { isoTimestamp } from './serverDateTime.js';
import chatDb from './chatDb.js';
import fileHandler from './fileHandler.js';
import { applyAvatarMetadata, avatarMetadataFromRow } from './userAvatarService.js';
import { sanitizeMentionIds } from './chatMentions.js';

async function enrichMessage(message, requestingUserId, socket = null, options = {}) {
    const {
        includeReactions = true,
        includeAttachments = true,
        includeReplyContext = true
    } = options;

    // Normalize the base message structure
    const enriched = normalizeMessage(message, requestingUserId);

    // Parallel enrichment for performance
    const [reactions, attachments, replyContext] = await Promise.all([
        includeReactions ? getReactionsForMessage(message.id, requestingUserId) : [],
        includeAttachments ? getAttachmentsForMessage(message.id, requestingUserId, socket) : [],
        includeReplyContext && message.reply_to_id
            ? getReplyContext(message.reply_to_id, {
                roomId: enriched.roomId,
                forumThreadId: enriched.forumThreadId,
                requestingUserId
            })
            : null
    ]);

    enriched.reactions = reactions;
    enriched.attachments = attachments;
    enriched.replyTo = replyContext;

    // Poll enrichment: attach vote results when message is a poll
    if (enriched.type === 'poll') {
        const pollResults = await chatDb.getPollResults(message.id, requestingUserId);
        if (pollResults) {
            enriched.pollResults = pollResults;
        }
    }

    return enriched;
}

function normalizeMessage(msg, requestingUserId) {
    const parsedMetadata = parseMetadata(msg.metadata);
    const normalizedMentions = sanitizeMentionIds(parsedMetadata?.mentions ?? []);
    let normalizedMetadata = parsedMetadata;
    if (parsedMetadata && typeof parsedMetadata === 'object') {
        const metadataCopy = { ...parsedMetadata };
        if (normalizedMentions.length > 0) {
            metadataCopy.mentions = normalizedMentions;
        } else {
            delete metadataCopy.mentions;
        }
        normalizedMetadata = Object.keys(metadataCopy).length > 0 ? metadataCopy : null;
    } else if (normalizedMentions.length > 0) {
        normalizedMetadata = { mentions: normalizedMentions };
    }

    const messageType = msg.message_type ?? 'text';
    const pollMetadata = messageType === 'poll' && normalizedMetadata && typeof normalizedMetadata === 'object'
        ? normalizedMetadata
        : undefined;

    const baseMessage = {
        id: msg.id,
        roomId: msg.room_id === null || msg.room_id === undefined ? null : String(msg.room_id),
        forumThreadId: msg.forum_thread_id === null || msg.forum_thread_id === undefined ? null : String(msg.forum_thread_id),
        userId: msg.user_id,
        userDisplayName: msg.user_display_name ?? 'Unknown',
        avatarUrl: msg.avatarUrl ?? null,
        message: msg.message ?? '',
        type: messageType,
        createdAt: isoTimestamp(msg.created_at, 'chatMessage.createdAt'),
        editedAt: null,
        editedBy: null,
        deletedAt: msg.deleted_at === null ? null : isoTimestamp(msg.deleted_at, 'chatMessage.deletedAt'),
        deletedBy: msg.deleted_by ?? null,
        replyToId: msg.reply_to_id ?? null,
        replyTo: null, // Populated by enrichment
        metadata: normalizedMetadata,
        ...(pollMetadata ? { pollMetadata } : {}),
        mentions: normalizedMentions,
        reactions: [],
        attachments: [],
        linkPreviews: []
    };
    baseMessage.isOwn = String(baseMessage.userId) === String(requestingUserId);

    return applyAvatarMetadata(baseMessage, avatarMetadataFromRow(msg, baseMessage.userId));
}

function parseMetadata(metadata) {
    if (!metadata) return null;
    if (typeof metadata === 'string') {
        return JSON.parse(metadata);
    }
    return metadata;
}

async function getReactionsForMessage(messageId, requestingUserId) {
    const reactions = await chatDb.getMessageReactions(messageId);
    return reactions.map(r => {
        const users = Array.isArray(r.users) ? r.users : (r.users ? JSON.parse(r.users) : []);
        const userIds = Array.isArray(r.user_ids) ? r.user_ids : (r.user_ids ? JSON.parse(r.user_ids) : []);
        const reacted = userIds.length > 0
            ? userIds.some(id => String(id) === String(requestingUserId))
            : false;
        return {
            emoji: r.emoji,
            count: userIds.length,
            users,
            userIds,
            userReacted: reacted
        };
    });
}

async function getAttachmentsForMessage(messageId, requestingUserId, socket) {
    const attachments = await fileHandler.getMessageAttachments(messageId, requestingUserId, socket);
    return attachments.map(a => ({
        id: a.id,
        filename: a.filename,
        size: a.size,
        mimeType: a.mimeType,
        uploadedAt: a.uploadedAt,
        downloadUrl: a.downloadUrl
    }));
}

async function getReplyContext(replyToId, { roomId, forumThreadId, requestingUserId }) {
    const original = await chatDb.getVisibleForumReplyContext({
        messageId: replyToId,
        roomId,
        forumThreadId,
        requestingUserId
    });
    if (!original) return null;

    return {
        id: original.id,
        userId: original.user_id,
        text: original.message,
        userDisplayName: original.user_display_name ?? 'Unknown'
    };
}

async function enrichMessages(messages, requestingUserId, socket = null, options = {}) {
    return Promise.all(messages.map((message) =>
        enrichMessage(message, requestingUserId, socket, options)
    ));
}

function createBroadcastMessage(newMessage, options = {}) {
    const {
        roomId,
        forumThreadId,
        userId,
        userDisplayName,
        message,
        type = 'text',
        replyToId = null,
        replyTo = null,
        metadata = null,
        isOwn = false
    } = options;

    const normalizedMentions = sanitizeMentionIds(options.mentions ?? []);
    let normalizedMetadata = metadata;
    if (metadata && typeof metadata === 'object') {
        const metadataCopy = { ...metadata };
        if (normalizedMentions.length > 0) {
            metadataCopy.mentions = normalizedMentions;
        } else {
            delete metadataCopy.mentions;
        }
        normalizedMetadata = Object.keys(metadataCopy).length > 0 ? metadataCopy : null;
    } else if (normalizedMentions.length > 0) {
        normalizedMetadata = { mentions: normalizedMentions };
    }

    const pollMetadata = type === 'poll' && normalizedMetadata && typeof normalizedMetadata === 'object'
        ? normalizedMetadata
        : undefined;

    const baseMessage = {
        id: newMessage.id,
        roomId: roomId ?? (newMessage.room_id === null || newMessage.room_id === undefined ? null : String(newMessage.room_id)),
        forumThreadId: forumThreadId ?? (newMessage.forum_thread_id === null || newMessage.forum_thread_id === undefined ? null : String(newMessage.forum_thread_id)),
        userId,
        userDisplayName: userDisplayName ?? newMessage.user_display_name,
        avatarUrl: newMessage.avatarUrl ?? null,
        message: message ?? newMessage.message,
        type: type,
        createdAt: isoTimestamp(newMessage.created_at, 'chatMessage.createdAt'),
        editedAt: null,
        editedBy: null,
        replyToId: replyToId,
        replyTo: replyTo,
        metadata: normalizedMetadata,
        ...(pollMetadata ? { pollMetadata } : {}),
        mentions: normalizedMentions,
        isOwn: isOwn,
        // Empty arrays for new messages - populated via incremental events
        reactions: [],
        attachments: [],
        linkPreviews: []
    };

    return applyAvatarMetadata(baseMessage, avatarMetadataFromRow(newMessage, baseMessage.userId));
}

export default {
    enrichMessage,
    enrichMessages,
    normalizeMessage,
    createBroadcastMessage,
    getReactionsForMessage,
    getAttachmentsForMessage,
    getReplyContext
};

export {
    enrichMessage,
    enrichMessages,
    normalizeMessage,
    createBroadcastMessage,
    getReactionsForMessage,
    getAttachmentsForMessage,
    getReplyContext
};

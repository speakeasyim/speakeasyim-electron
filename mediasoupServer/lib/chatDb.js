import { deleteMessageReferences } from './linkPreview/linkPreviewReferenceStore.js';
import { db, isSqlite } from './kyselyDb.js';
import { sql } from 'kysely';
import { applyAvatarMetadata, avatarMetadataFromRow, joinUserAvatarColumns } from './userAvatarService.js';
import { v4 as uuidv4 } from 'uuid';

const MESSAGE_SELECT_COLUMNS = [
    'm.id',
    'm.room_id',
    'm.forum_thread_id',
    'm.user_id',
    'm.message',
    'm.message_type',
    'm.reply_to_id',
    'm.metadata',
    'm.hidden',
    'm.hidden_by',
    'm.hidden_at',
    'm.deleted_at',
    'm.deleted_by',
    'm.created_at'
];

function normalizeRequiredString(value, label) {
    const normalized = (value ?? '');
    if (!normalized) {
        throw new Error(`${label} is required`);
    }
    return normalized;
}

function normalizeMessageMetadataForStorage(metadata) {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
        return null;
    }
    return isSqlite() ? JSON.stringify(metadata) : metadata;
}

function normalizeMessageMetadataForRead(metadata) {
    if (!metadata) {
        return null;
    }
    if (typeof metadata === 'string') {
        return JSON.parse(metadata);
    }
    return metadata;
}

function withAvatarMetadata(row, userId = row?.user_id) {
    return applyAvatarMetadata({
        ...(row || {}),
        avatarUrl: null
    }, avatarMetadataFromRow(row, userId));
}

function assertForumMessageRecord(message, surface) {
    if (!message) {
        throw new Error('Message not found');
    }
    if (!message.room_id || !message.forum_thread_id) {
        throw new Error(`${surface} requires a room-backed forum message`);
    }
    return message;
}

function createUserInfoQuery(userId, queryDb = db()) {
    let query = queryDb
        .selectFrom('user as u')
        .leftJoin('user_profiles as up', 'u.id', 'up.user_id');
    query = joinUserAvatarColumns(query, { userIdColumn: 'u.id' });
    return query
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

function baseMessageQuery(queryDb = db()) {
    let query = queryDb
        .selectFrom('chat_messages as m')
        .innerJoin('user as u', 'm.user_id', 'u.id')
        .leftJoin('user_profiles as up', 'u.id', 'up.user_id');
    query = joinUserAvatarColumns(query, { userIdColumn: 'm.user_id' });
    return query
        .select(MESSAGE_SELECT_COLUMNS)
        .select([
            'u.name as user_name',
            'u.email as user_email',
            'up.display_name'
        ])
        .select((eb) => eb.fn.coalesce('up.display_name', 'u.name', 'u.email', 'u.id').as('user_display_name'));
}

async function getMessageById(messageId) {
    const normalizedMessageId = normalizeRequiredString(messageId, 'messageId');
    const message = await baseMessageQuery()
        .where('m.id', '=', normalizedMessageId)
        .executeTakeFirst();

    return message
        ? {
            ...message,
            metadata: normalizeMessageMetadataForRead(message.metadata)
        }
        : null;
}

async function getVisibleForumReplyContext({
    messageId,
    roomId,
    forumThreadId,
    requestingUserId
}) {
    const normalizedMessageId = normalizeRequiredString(messageId, 'messageId');
    const normalizedRoomId = normalizeRequiredString(roomId, 'roomId');
    const normalizedForumThreadId = normalizeRequiredString(forumThreadId, 'forumThreadId');
    const normalizedRequestingUserId = normalizeRequiredString(requestingUserId, 'requestingUserId');
    const message = await baseMessageQuery()
        .leftJoin('chat_message_user_deletions as suppression', (join) => join
            .on(sql`suppression.message_id = CAST(m.id AS TEXT)`)
            .onRef('suppression.room_id', '=', 'm.room_id')
            .on('suppression.user_id', '=', normalizedRequestingUserId))
        .where('m.id', '=', normalizedMessageId)
        .where('m.room_id', '=', normalizedRoomId)
        .where('m.forum_thread_id', '=', normalizedForumThreadId)
        .where('m.hidden', '=', false)
        .where('suppression.message_id', 'is', null)
        .executeTakeFirst();

    return message
        ? {
            ...message,
            metadata: normalizeMessageMetadataForRead(message.metadata)
        }
        : null;
}

async function getMessage(messageId) {
    return getMessageById(messageId);
}

async function editMessage(messageId, newContent, editedBy) {
    const normalizedMessageId = normalizeRequiredString(messageId, 'messageId');
    const normalizedContent = normalizeRequiredString(newContent, 'message');
    const normalizedEditedBy = normalizeRequiredString(editedBy, 'editedBy');
    if (normalizedContent.length > 10000) {
        throw new Error('Message content too long');
    }

    await db().transaction().execute(async (trx) => {
        const original = assertForumMessageRecord(await trx
            .selectFrom('chat_messages as m')
            .select(MESSAGE_SELECT_COLUMNS)
            .where('m.id', '=', normalizedMessageId)
            .executeTakeFirst(), 'editMessage');

        await trx
            .insertInto('chat_message_edits')
            .values({
                id: uuidv4(),
                message_id: normalizedMessageId,
                previous_content: original.message,
                edited_by: normalizedEditedBy
            })
            .execute();

        await trx
            .updateTable('chat_messages')
            .set({
                message: normalizedContent
            })
            .where('id', '=', normalizedMessageId)
            .executeTakeFirst();
    });
    return getMessageById(normalizedMessageId);
}

async function hideMessage(messageId, hide = true, hiddenBy = null) {
    const normalizedMessageId = normalizeRequiredString(messageId, 'messageId');
    const original = assertForumMessageRecord(await db()
        .selectFrom('chat_messages as m')
        .select(MESSAGE_SELECT_COLUMNS)
        .where('m.id', '=', normalizedMessageId)
        .executeTakeFirst(), 'hideMessage');

    await db()
        .updateTable('chat_messages')
        .set({
            hidden: hide === true,
            hidden_by: hide === true ? hiddenBy : null,
            hidden_at: hide === true ? new Date() : null
        })
        .where('id', '=', original.id)
        .executeTakeFirst();

    return getMessageById(normalizedMessageId);
}

async function deleteMessage(messageId, deletedBy) {
    const normalizedMessageId = normalizeRequiredString(messageId, 'messageId');
    const normalizedDeletedBy = normalizeRequiredString(deletedBy, 'deletedBy');
    const original = assertForumMessageRecord(await db()
        .selectFrom('chat_messages as m')
        .select(MESSAGE_SELECT_COLUMNS)
        .where('m.id', '=', normalizedMessageId)
        .executeTakeFirst(), 'deleteMessage');

    await db().transaction().execute(async (trx) => {
        await trx
            .updateTable('chat_messages')
            .set({
                message: '',
                deleted_at: new Date(),
                deleted_by: normalizedDeletedBy
            })
            .where('id', '=', original.id)
            .executeTakeFirst();
        await deleteMessageReferences(trx, original.id);
    });

    return getMessageById(normalizedMessageId);
}

async function addReaction(messageId, userId, emoji) {
    const normalizedMessageId = normalizeRequiredString(messageId, 'messageId');
    assertForumMessageRecord(await getMessageById(normalizedMessageId), 'addReaction');
    const reaction = await db()
        .insertInto('chat_message_reactions')
        .values({
            id: uuidv4(),
            message_id: normalizedMessageId,
            user_id: normalizeRequiredString(userId, 'userId'),
            reaction: normalizeRequiredString(emoji, 'reaction')
        })
        .onConflict((oc) => oc
            .columns(['message_id', 'user_id', 'reaction'])
            .doNothing()
        )
        .returningAll()
        .executeTakeFirst();

    return reaction;
}

async function removeReaction(messageId, userId, emoji) {
    const normalizedMessageId = normalizeRequiredString(messageId, 'messageId');
    assertForumMessageRecord(await getMessageById(normalizedMessageId), 'removeReaction');
    const result = await db()
        .deleteFrom('chat_message_reactions')
        .where('message_id', '=', normalizedMessageId)
        .where('user_id', '=', normalizeRequiredString(userId, 'userId'))
        .where('reaction', '=', normalizeRequiredString(emoji, 'reaction'))
        .executeTakeFirst();

    return Number(result.numDeletedRows) > 0;
}

async function getMessageReactions(messageId) {
    const normalizedMessageId = normalizeRequiredString(messageId, 'messageId');
    const reactions = await db()
        .selectFrom('chat_message_reactions as r')
        .leftJoin('user as u', 'r.user_id', 'u.id')
        .leftJoin('user_profiles as up', 'u.id', 'up.user_id')
        .select([
            'r.reaction as emoji',
            'r.user_id',
            'up.display_name',
            'u.name as user_name'
        ])
        .select((eb) => eb.fn.coalesce('up.display_name', 'u.name', 'u.email', 'u.id').as('reaction_user_display_name'))
        .where('r.message_id', '=', normalizedMessageId)
        .orderBy('r.reaction', 'asc')
        .orderBy('r.user_id', 'asc')
        .execute();

    const reactionMap = new Map();
    for (const reaction of reactions) {
        const emoji = reaction.emoji;
        if (!reactionMap.has(emoji)) {
            reactionMap.set(emoji, {
                emoji,
                count: 0,
                users: [],
                user_ids: []
            });
        }

        const entry = reactionMap.get(emoji);
        entry.count += 1;
        entry.user_ids.push(reaction.user_id);
        entry.users.push(reaction.reaction_user_display_name ?? 'Unknown User');
    }

    return Array.from(reactionMap.values());
}

function buildPollResultsForViewer({ message, metadata, allVotes, requestingUserId }) {
    const isHidden = metadata.hiddenResults && !metadata.closed;
    const isAnonymous = metadata.anonymous;
    const optionCount = Array.isArray(metadata.options) ? metadata.options.length : 0;
    const includeVoterDetails = !isAnonymous && !isHidden;
    const voteCounts = new Map();
    const userVotes = [];
    const voters = {};

    for (const vote of allVotes) {
        const optionIndex = Number(vote.option_index);
        voteCounts.set(optionIndex, (voteCounts.get(optionIndex) || 0) + 1);
        if (String(vote.user_id) === requestingUserId) {
            userVotes.push(optionIndex);
        }
        if (includeVoterDetails) {
            if (!voters[optionIndex]) {
                voters[optionIndex] = [];
            }
            voters[optionIndex].push({
                userId: vote.user_id,
                displayName: vote.display_name
            });
        }
    }

    const options = [];
    for (let index = 0; index < optionCount; index += 1) {
        options.push({
            index,
            text: metadata.options[index],
            votes: isHidden ? 0 : (voteCounts.get(index) || 0)
        });
    }

    return {
        messageId: String(message.id),
        roomId: String(message.room_id),
        forumThreadId: String(message.forum_thread_id),
        question: metadata.question,
        options,
        totalVotes: isHidden ? userVotes.length : allVotes.length,
        userVotes,
        voters: isAnonymous ? {} : voters,
        multiChoice: metadata.multiChoice,
        anonymous: isAnonymous,
        hiddenResults: metadata.hiddenResults,
        closed: metadata.closed || false,
        closedAt: metadata.closedAt || null,
        expiresAt: metadata.expiresAt || null
    };
}

async function getPollResultsForUsers(messageId, requestingUserIds) {
    const message = await getMessageById(messageId);
    if (!message || message.message_type !== 'poll') {
        return new Map();
    }

    const metadata = normalizeMessageMetadataForRead(message.metadata);
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) || !Array.isArray(metadata.options)) {
        throw new Error('getPollResultsForUsers requires canonical poll metadata');
    }
    const userIds = Array.from(new Set((Array.isArray(requestingUserIds) ? requestingUserIds : [])
        .map((userId) => normalizeRequiredString(userId, 'requestingUserId'))));
    if (userIds.length === 0) {
        return new Map();
    }

    const isHidden = metadata.hiddenResults && !metadata.closed;
    const isAnonymous = metadata.anonymous;
    const includeVoterDetails = !isAnonymous && !isHidden;

    let voteQuery = db()
        .selectFrom('poll_votes as pv')
        .select([
            'pv.option_index',
            'pv.user_id'
        ]);

    if (includeVoterDetails) {
        voteQuery = voteQuery
            .innerJoin('user as u', 'pv.user_id', 'u.id')
            .leftJoin('user_profiles as up', 'u.id', 'up.user_id')
            .select((eb) => eb.fn.coalesce('up.display_name', 'u.name').as('display_name'));
    }

    const allVotes = await voteQuery
        .where('pv.message_id', '=', message.id)
        .execute();

    return new Map(userIds.map((requestingUserId) => [
        requestingUserId,
        buildPollResultsForViewer({ message, metadata, allVotes, requestingUserId })
    ]));
}

async function getPollResults(messageId, requestingUserId) {
    const normalizedUserId = normalizeRequiredString(requestingUserId, 'requestingUserId');
    const results = await getPollResultsForUsers(messageId, [normalizedUserId]);
    return results.get(normalizedUserId) || null;
}

async function loadPollForMutation(queryDb, messageId, surface) {
    let query = queryDb
        .selectFrom('chat_messages')
        .select(['id', 'room_id', 'forum_thread_id', 'message_type', 'metadata'])
        .where('id', '=', messageId);
    if (!isSqlite()) {
        query = query.forUpdate();
    }
    const message = assertForumMessageRecord(await query.executeTakeFirst(), surface);
    if (String(message.message_type) !== 'poll') {
        throw new Error(`${surface} requires a poll message`);
    }
    const metadata = normalizeMessageMetadataForRead(message.metadata);
    if (!metadata || typeof metadata !== 'object' || !Array.isArray(metadata.options)) {
        throw new Error(`${surface} requires canonical poll metadata`);
    }
    if (metadata.closed === true) {
        throw new Error('Forum poll is closed');
    }
    if (metadata.expiresAt !== null && metadata.expiresAt !== undefined) {
        const expiresAtMs = Date.parse(String(metadata.expiresAt));
        if (!Number.isFinite(expiresAtMs)) {
            throw new Error('Forum poll expiresAt is invalid');
        }
        if (expiresAtMs <= Date.now()) {
            throw new Error('Forum poll is expired');
        }
    }
    return { message, metadata };
}

async function votePoll(messageId, userId, optionIndex) {
    const normalizedMessageId = normalizeRequiredString(messageId, 'messageId');
    const normalizedUserId = normalizeRequiredString(userId, 'userId');
    const normalizedOptionIndex = Number(optionIndex);
    if (!Number.isSafeInteger(normalizedOptionIndex) || normalizedOptionIndex < 0) {
        throw new Error('votePoll optionIndex must be a non-negative safe integer');
    }

    return await db().transaction().execute(async (trx) => {
        const { metadata } = await loadPollForMutation(trx, normalizedMessageId, 'votePoll');
        if (normalizedOptionIndex >= metadata.options.length) {
            throw new Error('Forum poll optionIndex is outside the poll option range');
        }
        if (metadata.multiChoice === true) {
            const existing = await trx
                .selectFrom('poll_votes')
                .selectAll()
                .where('message_id', '=', normalizedMessageId)
                .where('user_id', '=', normalizedUserId)
                .where('option_index', '=', normalizedOptionIndex)
                .executeTakeFirst();

            if (existing) {
                await trx
                    .deleteFrom('poll_votes')
                    .where('id', '=', existing.id)
                    .execute();
                return { action: 'removed', optionIndex: normalizedOptionIndex };
            }

            await trx
                .insertInto('poll_votes')
                .values({
                    message_id: normalizedMessageId,
                    user_id: normalizedUserId,
                    option_index: normalizedOptionIndex
                })
                .execute();
            return { action: 'added', optionIndex: normalizedOptionIndex };
        }

        await trx
            .deleteFrom('poll_votes')
            .where('message_id', '=', normalizedMessageId)
            .where('user_id', '=', normalizedUserId)
            .execute();

        await trx
            .insertInto('poll_votes')
            .values({
                message_id: normalizedMessageId,
                user_id: normalizedUserId,
                option_index: normalizedOptionIndex
            })
            .execute();
        return { action: 'replaced', optionIndex: normalizedOptionIndex };
    });
}

async function closePoll(messageId) {
    const normalizedMessageId = normalizeRequiredString(messageId, 'messageId');
    return db().transaction().execute(async (trx) => {
        const { metadata } = await loadPollForMutation(trx, normalizedMessageId, 'closePoll');
        const nextMetadata = {
            ...metadata,
            closed: true,
            closedAt: new Date().toISOString()
        };
        await trx
            .updateTable('chat_messages')
            .set({ metadata: normalizeMessageMetadataForStorage(nextMetadata) })
            .where('id', '=', normalizedMessageId)
            .executeTakeFirst();
        const updated = await trx
            .selectFrom('chat_messages')
            .selectAll()
            .where('id', '=', normalizedMessageId)
            .executeTakeFirst();
        return {
            ...updated,
            metadata: normalizeMessageMetadataForRead(updated.metadata)
        };
    });
}

async function getMessageEditHistory(messageId) {
    return await db()
        .selectFrom('chat_message_edits as e')
        .innerJoin('user as u', 'e.edited_by', 'u.id')
        .leftJoin('user_profiles as up', 'u.id', 'up.user_id')
        .select([
            'e.id',
            'e.previous_content',
            'e.edited_at',
            'u.name as editor_name',
            'up.display_name as editor_display_name'
        ])
        .where('e.message_id', '=', normalizeRequiredString(messageId, 'messageId'))
        .orderBy('e.edited_at', 'desc')
        .execute();
}

const chatDb = {
    getMessageById,
    getVisibleForumReplyContext,
    editMessage,
    hideMessage,
    deleteMessage,
    addReaction,
    removeReaction,
    getMessage,
    getMessageReactions,
    getPollResults,
    getPollResultsForUsers,
    votePoll,
    closePoll,
    getMessageEditHistory,
    createUserInfoQuery
};

export default chatDb;

import { CHAT_MESSAGE_MAX_LENGTH, ROOM_CHAT_REFUSAL_CODES } from '../../shared/chatDtoContract.mjs';
import { FORUM_WRITE_LIMITS } from '../../shared/forumWriteContract.mjs';
import { createCodedError } from './e2eeDelivery/transactionInfra.js';
import { normalizeDate } from './serverDateTime.js';

export const ROOM_CHAT_SETTINGS_COLUMNS = Object.freeze([
  'message_retention_days', 'max_message_length', 'allow_reactions',
  'allow_replies', 'allow_edits', 'edit_time_limit_minutes'
]);

export const ROOM_CHAT_POLICY_COLUMNS = Object.freeze([
  'max_message_length', 'allow_reactions', 'allow_replies', 'allow_edits', 'edit_time_limit_minutes'
]);

export const ROOM_CHAT_SETTINGS_NEW_ROOM_VALUES = Object.freeze({
  message_retention_days: 0,
  max_message_length: 0,
  allow_reactions: true,
  allow_replies: true,
  allow_edits: true,
  edit_time_limit_minutes: 0
});

export function resolveRoomChatPolicy(row) {
  if (!row || typeof row.room_type !== 'string' || !row.room_type) {
    throw new TypeError('room_type is required');
  }
  for (const column of ['message_retention_days', 'max_message_length', 'edit_time_limit_minutes']) {
    if (!Number.isSafeInteger(row[column]) || row[column] < 0) {
      throw new TypeError(`${column} must be a non-negative integer`);
    }
  }
  for (const column of ['allow_reactions', 'allow_replies', 'allow_edits']) {
    if (![true, false, 0, 1].includes(row[column])) {
      throw new TypeError(`${column} must be a boolean`);
    }
  }
  const cap = row.room_type === 'forum' ? FORUM_WRITE_LIMITS.messageCharacters : CHAT_MESSAGE_MAX_LENGTH;
  return {
    allowReactions: row.allow_reactions === true || row.allow_reactions === 1,
    allowReplies: row.allow_replies === true || row.allow_replies === 1,
    allowEdits: row.allow_edits === true || row.allow_edits === 1,
    editTimeLimitMinutes: row.edit_time_limit_minutes,
    maxMessageLength: row.max_message_length > 0 ? Math.min(row.max_message_length, cap) : cap,
    retentionDays: row.message_retention_days
  };
}

export function assertRoomEventAllowedByChatSettings({ policy, visibleEventType, targetCommittedAt, now }) {
  if (visibleEventType === 'reaction.add' && !policy.allowReactions) {
    throw createCodedError(ROOM_CHAT_REFUSAL_CODES.reactionsDisabled, 'Reactions are turned off in this room.');
  }
  if (visibleEventType === 'message.edit') {
    if (!policy.allowEdits) {
      throw createCodedError(ROOM_CHAT_REFUSAL_CODES.editsDisabled, 'Editing is turned off in this room.');
    }
    if (policy.editTimeLimitMinutes > 0 && (targetCommittedAt === null || now - normalizeDate(targetCommittedAt, 'targetCommittedAt') > policy.editTimeLimitMinutes * 60000)) {
      throw createCodedError(ROOM_CHAT_REFUSAL_CODES.editWindowClosed, `This message can no longer be edited. Messages in this room can be edited for ${policy.editTimeLimitMinutes} minutes after sending.`);
    }
  }
}

export function assertForumWriteAllowedByChatSettings({ policy, operation, message, replyToId }) {
  if (operation === 'reaction.add') {
    if (!policy.allowReactions) {
      throw createCodedError(ROOM_CHAT_REFUSAL_CODES.reactionsDisabled, 'Reactions are turned off in this room.');
    }
    return;
  }
  if (!['thread', 'reply'].includes(operation)) throw new TypeError('Unsupported forum operation');
  if (operation === 'reply' && replyToId != null && !policy.allowReplies) {
    throw createCodedError(ROOM_CHAT_REFUSAL_CODES.repliesDisabled, 'Replies are turned off in this room.');
  }
  if (message.length > policy.maxMessageLength) {
    throw createCodedError(ROOM_CHAT_REFUSAL_CODES.messageTooLong, `This message is ${message.length} characters. Messages in this room can be up to ${policy.maxMessageLength} characters.`);
  }
}

export async function loadRoomChatPolicy(queryDb, roomId) {
  const row = await queryDb.selectFrom('rooms').select(['room_type', ...ROOM_CHAT_SETTINGS_COLUMNS, 'chat_policy_revision']).where('id', '=', roomId).executeTakeFirstOrThrow();
  if (!Number.isSafeInteger(row.chat_policy_revision) || row.chat_policy_revision < 0) {
    throw new TypeError('chat_policy_revision must be a non-negative safe integer');
  }
  return { ...resolveRoomChatPolicy(row), revision: row.chat_policy_revision };
}

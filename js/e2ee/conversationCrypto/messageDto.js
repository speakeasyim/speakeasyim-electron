import { ValidationRefusal } from '../clientRecordContract.js';
import { isNonAuthorConversationMutation } from '../../../shared/e2eeDeliveryContract.mjs';
import { withoutSystemNoticeMetadata } from '../../../shared/chatDtoContract.mjs';
import {
    SOURCE,
    APPLICATION_EVENT_KIND,
    ROOM_MLS_KEY_CHANGE_NOTICE_EVENT_KIND,
    ROOM_MLS_DEVICE_NOTICE_REASONS,
    ROOM_MLS_PROTOCOL_CONTROL_EVENT_VERSION,
    EMPTY_AVATAR_METADATA,
    MAX_ATTACHMENT_COUNT,
    MAX_MENTION_COUNT,
    MAX_POLL_OPTION_COUNT,
    MAX_POLL_OPTION_LENGTH,
    isPlainObject,
    requirePlainObject,
    requireString
} from './contracts.js';
import {
    assertCanonicalClientSideMediaLinkPreviews,
    createClientSideMediaLinkPreviews
} from '../../shared/chat/ClientSideMediaPreview.js';
import { isSequenceIdText, isBetterAuthId } from '../../../shared/idFamilyContract.mjs';
import { requireRoomSecurityNotice, roomSecurityNoticeDisplayText } from '../mlsGroup/normalizers/notices.js';

const LIFTED_REPLY_METADATA_KEYS = Object.freeze(['replyToId', 'replyTo']);

export function senderMessageMetadata(metadata) {
    return isPlainObject(metadata)
        ? withoutSystemNoticeMetadata(Object.fromEntries(Object.entries(metadata).filter(([key]) => !LIFTED_REPLY_METADATA_KEYS.includes(key))))
        : {};
}

export function resolveMessageAvatarMetadata({ event, currentUser }) {
    const senderIsCurrentUser = currentUser !== null && currentUser.id === event.senderUserId;
    return senderIsCurrentUser ? currentUser : EMPTY_AVATAR_METADATA;
}

export function requirePollOptionTexts(options, label) {
    if (!Array.isArray(options)) {
        throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${label} must be an array`);
    }
    if (options.length > MAX_POLL_OPTION_COUNT) {
        throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${label} exceeds the maximum option count`);
    }
    const optionTexts = options.map((option) => String(option ?? '').trim());
    if (optionTexts.length < 2 || optionTexts.some((text) => !text)) {
        throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${label} requires at least two non-empty option strings`);
    }
    if (optionTexts.some((text) => text.length > MAX_POLL_OPTION_LENGTH)) {
        throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${label} exceeds the maximum option length`);
    }
    return optionTexts;
}

// the only types an application DTO may present. 'system' is deliberately
// absent — it is reserved for the first-party notice builders below.
const APPLICATION_DTO_TYPES = Object.freeze(new Set(['text', 'poll']));

// message.create always carries `mentions` and never `attachments` (those
// arrive as attachment.add), so an absent attachments field is the shape.
function requireBoundedDtoArray(value, maximum, label) {
    if (value === undefined) {
        return [];
    }
    if (!Array.isArray(value)) {
        throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${label} must be an array`);
    }
    if (value.length > maximum) {
        throw new ValidationRefusal('record_invalid', `[ConversationCryptoManager] ${label} exceeds the maximum count`);
    }
    return value;
}

export function buildProtocolControlMessageDto(protocolControl) {
    const { event, reason, visibleNotice, payload } = protocolControl;
    if (event.eventKind !== ROOM_MLS_KEY_CHANGE_NOTICE_EVENT_KIND || !ROOM_MLS_DEVICE_NOTICE_REASONS.has(reason)) {
        throw new Error('[ConversationCryptoManager] unsupported protocol-control notice event');
    }
    return {
        id: String(event.eventId),
        roomId: event.roomId,
        forumThreadId: null,
        userId: event.senderUserId,
        userDisplayName: 'Security',
        avatarUrl: null,
        message: visibleNotice,
        type: 'system',
        createdAt: event.createdAt,
        editedAt: null,
        editedBy: null,
        replyToId: null,
        replyTo: null,
        metadata: {
            e2eeProtocolControl: {
                version: ROOM_MLS_PROTOCOL_CONTROL_EVENT_VERSION,
                eventKind: event.eventKind,
                visibleEventType: null,
                reason,
                senderDeviceId: event.senderDeviceId,
                userIdentityGeneration: payload.userIdentityGeneration
            }
        },
        mentions: [],
        reactions: [],
        attachments: [],
        linkPreviews: [],
        isOwn: false,
        e2ee: {
            eventId: String(event.eventId),
            mlsGroupId: event.mlsGroupId,
            groupSequence: event.groupSequence,
            epoch: event.epoch,
            eventKind: event.eventKind,
            visibleEventType: null,
            reason
        },
        source: SOURCE,
        owner: SOURCE
    };
}

export function buildRoomSecurityNoticeMessageDto(row) {
    return {
        id: `security:${requireString(row.noticeId, 'roomSecurityNoticeRow.noticeId')}`,
        roomId: requireString(row.roomId, 'roomSecurityNoticeRow.roomId'),
        forumThreadId: null,
        userId: requireString(row.userId, 'roomSecurityNoticeRow.userId'),
        userDisplayName: 'Security',
        avatarUrl: null,
        message: requireString(row.message, 'roomSecurityNoticeRow.message'),
        type: 'system',
        createdAt: requireString(row.createdAt, 'roomSecurityNoticeRow.createdAt'),
        editedAt: null,
        editedBy: null,
        replyToId: null,
        replyTo: null,
        metadata: {
            e2eeRoomSecurityNotice: {
                version: row.version,
                noticeId: row.noticeId,
                noticeKind: row.noticeKind,
                replacementId: row.replacementId,
                actorDeviceId: row.actorDeviceId,
                affectedUserId: row.affectedUserId,
                affectedDeviceId: row.affectedDeviceId,
                userIdentityGeneration: row.userIdentityGeneration
            }
        },
        mentions: [],
        reactions: [],
        attachments: [],
        linkPreviews: [],
        isOwn: false,
        e2ee: {
            noticeId: row.noticeId,
            mlsGroupId: requireString(row.mlsGroupId, 'roomSecurityNoticeRow.mlsGroupId'),
            eventKind: 'room_security_notice',
            noticeKind: row.noticeKind,
            replacementId: row.replacementId
        },
        source: SOURCE,
        owner: SOURCE
    };
}

export function serverRoomSecurityNoticeRow(notice) {
    const normalized = requireRoomSecurityNotice(notice, 'roomSecurityNotice');
    return {
        noticeId: normalized.noticeId,
        roomId: normalized.roomId,
        mlsGroupId: normalized.mlsGroupId,
        userId: normalized.actorUserId,
        message: roomSecurityNoticeDisplayText(normalized),
        createdAt: normalized.createdAt,
        version: normalized.canonicalPayload.version,
        noticeKind: normalized.noticeKind,
        replacementId: normalized.replacementId,
        actorDeviceId: normalized.actorDeviceId,
        affectedUserId: normalized.affectedUserId,
        affectedDeviceId: normalized.affectedDeviceId,
        userIdentityGeneration: normalized.userIdentityGeneration
    };
}

export const LOCAL_ROOT_CHANGE_NOTICE_VERSION = 'speakeasy-local-root-change-notice-v1';
export const LOCAL_ROOT_CHANGE_NOTICE_KIND = 'unverified_user_root_change';

export async function localRootChangeNoticeId({ serverProfileId, roomId, userId, rootGeneration, rootPublicKey }) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(
        JSON.stringify([LOCAL_ROOT_CHANGE_NOTICE_VERSION, serverProfileId, roomId, userId, rootGeneration, rootPublicKey])
    )));
    const hex = Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function localRootChangeNoticeRow({ noticeId, roomId, mlsGroupId, userId, rootGeneration, createdAt }) {
    return {
        noticeId,
        roomId,
        mlsGroupId,
        userId,
        message: 'Security notice: this member\'s encrypted chat identity changed and has not been verified on this device.',
        createdAt,
        version: LOCAL_ROOT_CHANGE_NOTICE_VERSION,
        noticeKind: LOCAL_ROOT_CHANGE_NOTICE_KIND,
        replacementId: null,
        actorDeviceId: null,
        affectedUserId: userId,
        affectedDeviceId: null,
        userIdentityGeneration: rootGeneration
    };
}

function canonicalReplyReference(payload, roomId) {
    const replyToId = payload.replyToId ?? null;
    if (!isSequenceIdText(replyToId)) return { replyToId: null, replyTo: null };
    const quote = isPlainObject(payload.replyTo) ? payload.replyTo : null;
    if (!quote || quote.id !== replyToId || quote.roomId !== roomId || !isBetterAuthId(quote.userId)) {
        return { replyToId, replyTo: null };
    }
    return {
        replyToId,
        replyTo: {
            id: replyToId,
            roomId,
            userId: quote.userId,
            userDisplayName: typeof quote.userDisplayName === 'string' ? quote.userDisplayName : 'User',
            text: typeof quote.text === 'string' ? quote.text : ''
        }
    };
}

export function buildSenderRowIdentity({ event, payload, currentUser = null }) {
    const senderIsCurrentUser = currentUser !== null && currentUser.id === event.senderUserId;
    const avatarMetadata = resolveMessageAvatarMetadata({ event, currentUser });
    return {
        id: String(event.eventId),
        clientEventId: event.clientEventId,
        roomId: event.roomId,
        userId: event.senderUserId,
        userDisplayName: payload.userDisplayName,
        avatarUrl: avatarMetadata.avatarUrl,
        avatarVersion: avatarMetadata.avatarVersion,
        avatarHash: avatarMetadata.avatarHash,
        avatarMimeType: avatarMetadata.avatarMimeType,
        avatarFileSize: avatarMetadata.avatarFileSize,
        avatarUpdatedAt: avatarMetadata.avatarUpdatedAt,
        message: payload.message,
        createdAt: event.createdAt,
        isOwn: senderIsCurrentUser,
        e2ee: {
            eventId: String(event.eventId),
            mlsGroupId: event.mlsGroupId,
            groupSequence: event.groupSequence,
            epoch: event.epoch,
            eventKind: APPLICATION_EVENT_KIND,
            visibleEventType: 'message.create'
        },
        source: SOURCE,
        owner: SOURCE
    };
}

export function buildMessageDto({ event, payload, currentUser = null }) {
    const message = String(payload.message ?? '');
    const mentions = requireBoundedDtoArray(payload.mentions, MAX_MENTION_COUNT, 'message payload mentions');
    const attachments = requireBoundedDtoArray(payload.attachments, MAX_ATTACHMENT_COUNT, 'message payload attachments');
    const linkPreviews = createClientSideMediaLinkPreviews(message);
    assertCanonicalClientSideMediaLinkPreviews(
        message,
        linkPreviews,
        'ConversationCryptoManager.buildMessageDto'
    );
    return {
        ...buildSenderRowIdentity({ event, payload, currentUser }),
        forumThreadId: null,
        userDisplayName: requireString(payload.userDisplayName, 'message payload userDisplayName'),
        message,
        type: APPLICATION_DTO_TYPES.has(payload.type) ? payload.type : 'text',
        editedAt: null,
        editedBy: null,
        deletedAt: null,
        deletedBy: null,
        ...canonicalReplyReference(payload, event.roomId),
        metadata: senderMessageMetadata(payload.metadata),
        mentions,
        reactions: [],
        attachments,
        linkPreviews
    };
}

export function buildRetractedMessageTombstoneDto({ event, currentUser = null }) {
    if (event.eventKind !== APPLICATION_EVENT_KIND || event.visibleEventType !== 'message.create') {
        throw new Error('[ConversationCryptoManager] only retracted message.create events render as tombstones');
    }
    return {
        id: String(event.eventId),
        clientEventId: event.clientEventId,
        roomId: event.roomId,
        forumThreadId: null,
        userId: event.senderUserId,
        userDisplayName: 'Deleted message',
        avatarUrl: null,
        avatarVersion: null,
        avatarHash: null,
        avatarMimeType: null,
        avatarFileSize: null,
        avatarUpdatedAt: null,
        message: '',
        type: 'text',
        createdAt: event.createdAt,
        editedAt: null,
        editedBy: null,
        deletedAt: requireString(event.retractedAt, 'retracted event retractedAt'),
        deletedBy: requireString(event.retractedBy, 'retracted event retractedBy'),
        replyToId: null,
        replyTo: null,
        metadata: {},
        mentions: [],
        reactions: [],
        attachments: [],
        linkPreviews: [],
        isOwn: currentUser?.id === event.senderUserId,
        e2ee: {
            eventId: String(event.eventId),
            mlsGroupId: event.mlsGroupId,
            groupSequence: event.groupSequence,
            epoch: event.epoch,
            eventKind: APPLICATION_EVENT_KIND,
            visibleEventType: 'message.create'
        },
        source: SOURCE,
        owner: SOURCE
    };
}

export const SENDER_REMOVED_DECRYPTION_STATE = 'sender-removed';
export const SENDER_MISMATCH_DECRYPTION_STATE = 'sender-mismatch';
export const SENDER_REMOVED_ROW_EVENT_TYPES = Object.freeze(new Set(['message.create', 'poll.create']));
export const UNVERIFIED_SENDER_USER_ID = 'unverifiedsender0000000000000000';

export function buildSenderRemovedMessageDto({ event, decryptionState }) {
    if (event.eventKind !== APPLICATION_EVENT_KIND || !SENDER_REMOVED_ROW_EVENT_TYPES.has(event.visibleEventType)) {
        throw new Error('[ConversationCryptoManager] only message.create and poll.create events render as unavailable rows');
    }
    if (decryptionState !== SENDER_REMOVED_DECRYPTION_STATE && decryptionState !== SENDER_MISMATCH_DECRYPTION_STATE) {
        throw new Error('[ConversationCryptoManager] unavailable rows are sender-removed or sender-mismatch');
    }
    return {
        id: String(event.eventId),
        clientEventId: event.clientEventId,
        roomId: event.roomId,
        forumThreadId: null,
        userId: UNVERIFIED_SENDER_USER_ID,
        userDisplayName: 'Unavailable message',
        avatarUrl: null,
        avatarVersion: null,
        avatarHash: null,
        avatarMimeType: null,
        avatarFileSize: null,
        avatarUpdatedAt: null,
        message: '',
        type: 'text',
        createdAt: event.createdAt,
        editedAt: null,
        editedBy: null,
        deletedAt: null,
        deletedBy: null,
        replyToId: null,
        replyTo: null,
        metadata: {},
        mentions: [],
        reactions: [],
        attachments: [],
        linkPreviews: [],
        isOwn: false,
        e2ee: {
            eventId: String(event.eventId),
            mlsGroupId: event.mlsGroupId,
            groupSequence: event.groupSequence,
            epoch: event.epoch,
            eventKind: APPLICATION_EVENT_KIND,
            visibleEventType: event.visibleEventType,
            decryptionState
        },
        source: SOURCE,
        owner: SOURCE
    };
}

export const MUTATION_TARGET_EVENT_TYPES = Object.freeze({
    'message.edit': 'targetEventId',
    'reaction.add': 'targetEventId',
    'reaction.remove': 'targetEventId',
    'poll.vote': 'targetEventId',
    'attachment.add': 'messageId',
    'attachment.delete': 'messageId'
});

export function mutationIndexKey(roomId, targetEventId) {
    return `${roomId}|${targetEventId}`;
}

export function mutationTargetEventId(application) {
    if (!MUTATION_TARGET_EVENT_TYPES[application.visibleEventType]) return null;
    const target = application.event.visibleTargetEventId;
    return Number.isSafeInteger(target) && target > 0 ? String(target) : null;
}

export function applyReactionDtoToMessage(message, dto, delta, currentUserId) {
    const reaction = requireString(dto.reaction, 'history reaction dto.reaction');
    const reactions = Array.isArray(message.reactions) ? [...message.reactions] : [];
    const index = reactions.findIndex((entry) => String(entry?.emoji ?? '') === reaction);
    const dtoUserId = String(dto.userId ?? '');
    const isCurrentUserReaction = Boolean(dtoUserId && currentUserId && dtoUserId === String(currentUserId));
    if (index >= 0) {
        const previous = reactions[index];
        let userIds = Array.isArray(previous.userIds)
            ? previous.userIds.map(String)
            : [];
        const userIndex = userIds.indexOf(dtoUserId);
        if (delta > 0 && dtoUserId && userIndex < 0) {
            userIds = [...userIds, dtoUserId];
        } else if (delta < 0 && userIndex >= 0) {
            userIds = userIds.filter((userId) => userId !== dtoUserId);
        }
        const nextCount = userIds.length;
        if (nextCount <= 0) {
            reactions.splice(index, 1);
        } else {
            reactions[index] = {
                ...previous,
                emoji: previous.emoji || reaction,
                count: nextCount,
                users: Array.isArray(previous.users) ? previous.users : [],
                userIds,
                userReacted: isCurrentUserReaction ? delta > 0 : previous.userReacted === true
            };
        }
    } else if (delta > 0) {
        reactions.push({
            emoji: reaction,
            count: 1,
            users: [],
            userIds: dtoUserId ? [dtoUserId] : [],
            userReacted: isCurrentUserReaction
        });
    }
    return {
        ...message,
        reactions
    };
}

export function applyMutationEnvelopeToMessage(message, envelope, currentUserId) {
    if (isNonAuthorConversationMutation(message, envelope.eventName, envelope.data)) return message;
    const dto = envelope.data;
    if (envelope.eventName === 'chatMessageEdited') {
        return {
            ...message,
            message: requireString(dto.message, 'history edit dto.message'),
            editedAt: requireString(dto.editedAt, 'history edit dto.editedAt'),
            editedBy: requireString(dto.editedBy, 'history edit dto.editedBy')
        };
    }
    if (envelope.eventName === 'reactionAdded') {
        return applyReactionDtoToMessage(message, dto, 1, currentUserId);
    }
    if (envelope.eventName === 'reactionRemoved') {
        return applyReactionDtoToMessage(message, dto, -1, currentUserId);
    }
    if (envelope.eventName === 'pollVoteUpdate') {
        // dto.results is the full recomputed tally from the mutation index
        // (one canonical aggregator, _computePollResultsForTarget) — mirror
        // AppStore's resolvePollResults fallback semantics for null results.
        return {
            ...message,
            pollResults: dto.results && typeof dto.results === 'object'
                ? dto.results
                : (message.pollResults ?? null)
        };
    }
    if (envelope.eventName === 'messageFileAttached') {
        const file = requirePlainObject(dto.file, 'history attachment dto.file');
        const attachments = (Array.isArray(message.attachments) ? message.attachments : [])
            .filter((attachment) => String(attachment?.id ?? '') !== String(file.id));
        attachments.push(file);
        return {
            ...message,
            attachments
        };
    }
    if (envelope.eventName === 'fileAttachmentDeleted') {
        return {
            ...message,
            attachments: (Array.isArray(message.attachments) ? message.attachments : [])
                .filter((attachment) => String(attachment?.id ?? '') !== String(dto.fileId))
        };
    }
    throw new Error(`[ConversationCryptoManager] unsupported history mutation envelope: ${envelope.eventName}`);
}

// the message ids come from RENDERED rows, so a mutation-only page reports
// hasMoreBefore with both null and stalls the history cursor. The raw group
// sequence is carried alongside so paging advances on the full server page.
export function pageFromEvents(roomId, events, {
    direction,
    hasMore,
    oldestGroupSequence,
    newestGroupSequence
}) {
    const first = events[0] || null;
    const last = events[events.length - 1] || null;
    return {
        roomId,
        page: {
            direction,
            hasMoreBefore: direction === 'before' || direction === 'latest' ? hasMore === true : false,
            hasMoreAfter: direction === 'after' ? hasMore === true : false,
            oldestMessageId: first ? String(first.event.eventId) : null,
            newestMessageId: last ? String(last.event.eventId) : null,
            oldestGroupSequence,
            newestGroupSequence
        }
    };
}

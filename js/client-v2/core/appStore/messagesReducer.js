import { isNonAuthorConversationMutation } from '../../../../shared/e2eeDeliveryContract.mjs';
import {
    assertCanonicalClientSideMediaLinkPreviews,
    createClientSideMediaLinkPreviews
} from '../../../shared/chat/ClientSideMediaPreview.js';
import {
    clone,
    normalizeId,
    requireRoomBucketId,
    hasOwn,
    compareMessageIds,
    getMessageSortTime,
    sortConversationRows
} from './internal.js';
import { materializeMessageMutations } from './orphanEventBuffer.js';

function normalizeReactionToken(value) {
    const normalized = String(value || '').trim();
    return normalized || null;
}

function resolveReactionEntryToken(entry) {
    const emoji = normalizeReactionToken(entry?.emoji);
    if (emoji) {
        return emoji;
    }

    const reaction = normalizeReactionToken(entry?.reaction);
    if (reaction) {
        return reaction;
    }

    return normalizeReactionToken(entry?.token);
}

export function isEncryptedMessage(message) {
    return message?.e2ee && typeof message.e2ee === 'object' && !Array.isArray(message.e2ee);
}

function resolveMessageLinkPreviews(message) {
    const existingLinkPreviews = Array.isArray(message?.linkPreviews) ? message.linkPreviews : [];
    if (isEncryptedMessage(message)) {
        const linkPreviews = createClientSideMediaLinkPreviews(String(message?.message || ''));
        assertCanonicalClientSideMediaLinkPreviews(
            String(message?.message || ''),
            linkPreviews,
            'AppStore.normalizeMessageForStore'
        );
        return linkPreviews;
    }
    return existingLinkPreviews;
}

export function normalizeMessageForStore(message, owner = 'client-v2-conversation-event-owner') {
    if (['messageId', 'threadId', 'content'].some((field) => hasOwn(message, field))) {
        throw new Error('[ClientV2] ForumMessageDTO must be stored in forums.byRoomId messagesByThreadId');
    }

    const roomId = normalizeId(message?.roomId);
    const messageId = normalizeId(message?.id);
    if (!roomId || !messageId) {
        throw new Error('[ClientV2] ChatMessageDTO requires id and roomId');
    }
    const normalizedMessage = clone(message);
    return {
        ...normalizedMessage,
        id: messageId,
        roomId,
        linkPreviews: resolveMessageLinkPreviews(normalizedMessage),
        source: owner,
        owner
    };
}

export function normalizeReplyQuote(value) {
    if (value === null || value === undefined) {
        return null;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('[ClientV2] replyQuote must be an object or null');
    }

    const id = normalizeId(value.id);
    const roomId = normalizeId(value.roomId);
    const userId = normalizeId(value.userId);
    const userDisplayName = String(value.userDisplayName ?? '').trim();
    if (!id || !roomId || !userId || !userDisplayName) {
        throw new Error('[ClientV2] replyQuote requires id, roomId, userId, and userDisplayName');
    }

    return {
        id,
        roomId,
        userId,
        text: String(value.text ?? ''),
        userDisplayName
    };
}

export const EMPTY_MESSAGE_LIST = Object.freeze({ kind: 'message-list', length: 0, rows: null, ids: null });

export function isMessageList(value) { return value?.kind === 'message-list'; }

function referenceHeight(node) { return node?.height ?? 0; }
function referenceNode(key, value, left = null, right = null) {
    return { key, value, left, right, height: 1 + Math.max(referenceHeight(left), referenceHeight(right)) };
}
function rotateReferencesLeft(node) {
    const right = node.right;
    return referenceNode(right.key, right.value, referenceNode(node.key, node.value, node.left, right.left), right.right);
}
function rotateReferencesRight(node) {
    const left = node.left;
    return referenceNode(left.key, left.value, left.left, referenceNode(node.key, node.value, left.right, node.right));
}
function setReferenceNode(node, key, value) {
    if (!node) return referenceNode(key, value);
    if (key === node.key) return referenceNode(key, value, node.left, node.right);
    let next = key < node.key
        ? referenceNode(node.key, node.value, setReferenceNode(node.left, key, value), node.right)
        : referenceNode(node.key, node.value, node.left, setReferenceNode(node.right, key, value));
    const balance = referenceHeight(next.left) - referenceHeight(next.right);
    if (balance > 1) {
        if (key > next.left.key) next = referenceNode(next.key, next.value, rotateReferencesLeft(next.left), next.right);
        return rotateReferencesRight(next);
    }
    if (balance < -1) {
        if (key < next.right.key) next = referenceNode(next.key, next.value, next.left, rotateReferencesRight(next.right));
        return rotateReferencesLeft(next);
    }
    return next;
}
function getReferenceNode(node, key) {
    while (node) {
        if (key === node.key) return node.value;
        node = key < node.key ? node.left : node.right;
    }
    return undefined;
}
function* iterateReferenceRange(node, start, end) {
    if (!node) return;
    if (node.key > start) yield* iterateReferenceRange(node.left, start, end);
    if (node.key >= start && node.key < end) yield node.value;
    if (node.key + 1 < end) yield* iterateReferenceRange(node.right, start, end);
}
export function messageListLength(list) { return list.length; }
export function messageAt(list, index) { return getReferenceNode(list.rows, index); }
export function* iterateMessageList(list, start = 0, end = list.length) {
    yield* iterateReferenceRange(list.rows, start, end);
}
export function messageListRows(list, start = 0, end = list.length) {
    return Array.from(iterateMessageList(list, start, end));
}
export function findMessage(list, id) {
    const index = findMessageReference(list, id);
    return index < 0 ? null : messageAt(list, index);
}
export function indexMessageReferences(rows) {
    if (!Array.isArray(rows)) throw new TypeError('[ClientV2] indexMessageReferences requires an array of rows');
    let values = null;
    let ids = null;
    for (let index = 0; index < rows.length; index++) {
        values = setReferenceNode(values, index, rows[index]);
        ids = setReferenceNode(ids, normalizeId(rows[index].id), index);
    }
    return { kind: 'message-list', rows: values, ids, length: rows.length };
}
export function setMessageReference(rows, index, row) {
    if (!isMessageList(rows)) throw new TypeError('[ClientV2] setMessageReference requires a message list');
    const previous = rows;
    if (!Number.isSafeInteger(index) || index < 0 || index > previous.length) throw new Error('[ClientV2] Invalid message reference position');
    const metadata = {
        kind: 'message-list',
        rows: setReferenceNode(previous.rows, index, row),
        ids: setReferenceNode(previous.ids, normalizeId(row.id), index),
        length: Math.max(previous.length, index + 1)
    };
    return metadata;
}
export function messageReferenceChange(rows, previousRows) {
    const current = rows;
    const previous = previousRows;
    const left = current.rows ? [{ node: current.rows, valueOnly: false }] : [];
    const right = previous.rows ? [{ node: previous.rows, valueOnly: false }] : [];
    const expand = stack => {
        const { node } = stack.pop();
        if (node.right) stack.push({ node: node.right, valueOnly: false });
        stack.push({ node, valueOnly: true });
        if (node.left) stack.push({ node: node.left, valueOnly: false });
    };
    while (left.length && right.length) {
        const a = left.at(-1);
        const b = right.at(-1);
        if (a.node === b.node && a.valueOnly === b.valueOnly) {
            left.pop();
            right.pop();
        } else if (a.valueOnly && b.valueOnly) {
            if (a.node.key !== b.node.key || a.node.value !== b.node.value) return Math.min(a.node.key, b.node.key);
            left.pop();
            right.pop();
        } else {
            if (!a.valueOnly) expand(left);
            if (!b.valueOnly) expand(right);
        }
    }
    return Math.min(current.length, previous.length);
}
export function findMessageReference(rows, id) {
    return getReferenceNode(rows.ids, normalizeId(id)) ?? -1;
}

export function upsertMessage(byRoomId, message, mutationIndexByRoomId, currentUserId, admissionRevision) {
    const normalizedMessage = normalizeMessageForStore(message);
    const roomId = requireRoomBucketId(normalizedMessage.roomId, 'upsertMessage');
    const messageId = normalizeId(normalizedMessage.id);
    let rows = byRoomId[roomId] ?? EMPTY_MESSAGE_LIST;
    const rowIndex = findMessageReference(rows, messageId);
    const materialized = materializeStoreMessage(mutationIndexByRoomId, {
        ...(rowIndex >= 0 ? messageAt(rows, rowIndex) : {}), ...normalizedMessage
    }, 'chat', currentUserId, admissionRevision);
    if (!materialized.message) {
        if (rowIndex >= 0) {
            const remaining = messageListRows(rows);
            remaining.splice(rowIndex, 1);
            rows = indexMessageReferences(remaining);
        }
    } else if (rowIndex >= 0) {
        rows = setMessageReference(rows, rowIndex, materialized.message);
    } else {
        let insertIndex = rows.length;
        while (insertIndex > 0) {
            const previousRow = messageAt(rows, insertIndex - 1);
            const timeDelta = getMessageSortTime(materialized.message) - getMessageSortTime(previousRow);
            if (timeDelta > 0 || (timeDelta === 0 && compareMessageIds(messageId, normalizeId(previousRow?.id)) >= 0)) {
                break;
            }
            insertIndex -= 1;
        }
        if (insertIndex === rows.length) rows = setMessageReference(rows, insertIndex, materialized.message);
        else {
            const reordered = messageListRows(rows);
            reordered.splice(insertIndex, 0, materialized.message);
            rows = indexMessageReferences(reordered);
        }
    }
    return {
        byRoomId: { ...byRoomId, [roomId]: rows },
        message: materialized.message,
        mutationIndexByRoomId: materialized.mutationIndexByRoomId
    };
}

export function removePendingMessage(pendingByRoomId, roomId, clientEventId) {
    const normalizedRoomId = normalizeId(roomId);
    const normalizedClientEventId = normalizeId(clientEventId);
    if (!normalizedRoomId || !normalizedClientEventId) {
        return pendingByRoomId;
    }
    const rows = pendingByRoomId?.[normalizedRoomId];
    if (!Array.isArray(rows) || !rows.some((row) => normalizeId(row?.clientEventId) === normalizedClientEventId)) {
        return pendingByRoomId;
    }
    const next = { ...pendingByRoomId };
    const remaining = rows.filter((row) => normalizeId(row?.clientEventId) !== normalizedClientEventId);
    if (remaining.length > 0) {
        next[normalizedRoomId] = remaining;
    } else {
        delete next[normalizedRoomId];
    }
    return next;
}

export function updateMessage(byRoomId, roomId, messageId, updater) {
    const normalizedMessageId = normalizeId(messageId);
    const normalizedRoomId = roomId == null
        ? null
        : requireRoomBucketId(roomId, 'updateMessage');
    if (!normalizedRoomId || !normalizedMessageId) {
        throw new Error('[ClientV2] updateMessage requires roomId and messageId');
    }
    const candidateRoomIds = [normalizedRoomId];
    const next = {
        ...byRoomId
    };
    let updated = false;

    for (const candidateRoomId of candidateRoomIds) {
        const rows = next[candidateRoomId] ?? EMPTY_MESSAGE_LIST;
        const index = findMessageReference(rows, normalizedMessageId);
        if (index < 0) {
            continue;
        }

        const nextMessage = updater(messageAt(rows, index));
        if (nextMessage) {
            next[candidateRoomId] = setMessageReference(rows, index, {
                ...nextMessage,
                source: 'client-v2-conversation-event-owner',
                owner: 'client-v2-conversation-event-owner'
            });
        } else {
            const remaining = messageListRows(rows);
            remaining.splice(index, 1);
            next[candidateRoomId] = indexMessageReferences(remaining);
        }
        updated = true;
        break;
    }

    return {
        byRoomId: next,
        updated
    };
}

export function messageExists(byRoomId, roomId, messageId) {
    const normalizedRoomId = roomId == null
        ? null
        : requireRoomBucketId(roomId, 'messageExists');
    const normalizedMessageId = normalizeId(messageId);
    if (!normalizedRoomId || !normalizedMessageId) {
        return false;
    }

    return findMessageReference(byRoomId?.[normalizedRoomId] ?? EMPTY_MESSAGE_LIST, normalizedMessageId) >= 0;
}

export function mergeConversationRows(previousRows, incomingRows, roomId, owner, mutationIndexByRoomId, currentUserId, admissionRevision) {
    const normalizedRoomId = requireRoomBucketId(roomId, 'mergeConversationRows');
    let index = mutationIndexByRoomId;
    const byId = new Map();
    for (const row of iterateMessageList(previousRows ?? EMPTY_MESSAGE_LIST)) {
        const messageId = normalizeId(row?.id);
        if (messageId) {
            byId.set(messageId, row);
        }
    }
    for (const row of Array.isArray(incomingRows) ? incomingRows : []) {
        const normalizedRow = normalizeMessageForStore(row, owner);
        const messageId = normalizeId(normalizedRow?.id);
        if (!messageId) {
            throw new Error('[ClientV2] Conversation row is missing canonical message id');
        }
        if (normalizeId(normalizedRow.roomId) !== normalizedRoomId) {
            throw new Error('[ClientV2] Conversation row roomId does not match selected conversation');
        }
        const previousRow = byId.get(messageId) || {};
        const materialized = materializeStoreMessage(index, {
            ...previousRow,
            ...normalizedRow,
            source: owner,
            owner
        }, 'chat', currentUserId, admissionRevision, true);
        index = materialized.mutationIndexByRoomId;
        if (materialized.message) {
            byId.set(messageId, materialized.message);
        } else {
            byId.delete(messageId);
        }
    }
    return { rows: indexMessageReferences(sortConversationRows(Array.from(byId.values()))), mutationIndexByRoomId: index };
}

export function materializeStoreMessage(index, message, domain, currentUserId, admissionRevision, reconcileCollections = false) {
    let incomingProtection = null;
    if (admissionRevision !== null && (message.deletedAt || message.editedAt)) {
        const deleted = Boolean(message.deletedAt);
        const effect = applyMessageMutation(message, deleted ? 'chatMessageDeleted' : 'chatMessageEdited', {
            message: domain === 'forum' ? message.content : message.message,
            editedAt: message.editedAt,
            editedBy: message.editedBy,
            deletedAt: message.deletedAt,
            deletedBy: message.deletedBy,
            linkPreviews: message.linkPreviews,
            normalizedMessage: { mentions: message.mentions }
        }, domain, currentUserId);
        incomingProtection = {
            order: { classRank: deleted ? 2 : 1, admissionRevision },
            protectedFields: { patch: clone(effect.patch), disposition: effect.disposition, collectionMutations: [] }
        };
    }
    const materialized = materializeMessageMutations(
        index, message.roomId, domain === 'forum' ? message.messageId : message.id, message, incomingProtection,
        (row, eventName, dto) => applyMessageMutation(row, eventName, dto, domain, currentUserId), reconcileCollections,
        domain === 'forum' ? 'forumMessage' : 'message'
    );
    if (materialized.message?.deletedAt) {
        const { pollResults: _pollResults, pollMetadata: _pollMetadata, ...tombstone } = materialized.message;
        materialized.message = tombstone;
    }
    if (materialized.message && domain === 'chat') {
        materialized.message = {
            ...materialized.message,
            linkPreviews: resolveMessageLinkPreviews(materialized.message)
        };
    }
    return materialized;
}

function applyMessageMutation(message, eventName, dto, domain, currentUserId) {
    const textField = domain === 'forum' ? 'content' : 'message';
    let patch = {};
    let disposition = null;
    if (message.deletedAt && !['chatMessageDeleted', 'chatMessageDeletedForMe', 'chatMessageHidden'].includes(eventName)) {
        return { message, patch, disposition: 'deleted' };
    }
    if (domain === 'chat' && isNonAuthorConversationMutation(message, eventName, dto)) return { message, patch: {}, disposition: null };
    switch (eventName) {
        case 'chatMessageEdited': {
            const text = typeof dto.message === 'string' ? dto.message : message[textField];
            patch = {
                [textField]: text,
                editedAt: dto.editedAt ? dto.editedAt : (message.editedAt || null),
                editedBy: dto.editedBy ? dto.editedBy : (message.editedBy || null),
                linkPreviews: resolveEditedMessageLinkPreviews(message, dto, text),
                ...(Array.isArray(dto.normalizedMessage?.mentions) ? { mentions: clone(dto.normalizedMessage.mentions) } : {})
            };
            break;
        }
        case 'chatMessageDeleted':
            disposition = 'deleted';
            patch = {
                [textField]: '',
                deletedAt: normalizeId(dto.deletedAt),
                deletedBy: normalizeId(dto.deletedBy),
                editedAt: null, editedBy: null,
                pollResults: null, pollMetadata: null,
                mentions: [], reactions: [], attachments: [], linkPreviews: [],
                [domain === 'forum' ? 'replyToMessageId' : 'replyToId']: null,
                replyTo: null
            };
            break;
        case 'chatMessageDeletedForMe':
        case 'chatMessageHidden':
            return { message: null, patch, disposition: 'hidden' };
        case 'reactionAdded':
        case 'reactionRemoved':
            patch = { reactions: updateReaction(message, dto, eventName === 'reactionAdded' ? 1 : -1, currentUserId).reactions };
            break;
        case 'fileUploaded':
        case 'messageFileAttached':
            patch = { attachments: upsertAttachment(message, dto.file).attachments || [] };
            break;
        case 'messageAttachments':
            patch = { attachments: Array.isArray(dto.attachments) ? clone(dto.attachments) : [] };
            break;
        case 'fileAttachmentDeleted':
            patch = { attachments: removeAttachment(message, dto.fileId).attachments };
            break;
        case 'linkPreview':
        case 'linkPreviewResponse':
            patch = { linkPreviews: upsertLinkPreview(message, dto.preview).linkPreviews || [] };
            break;
        case 'pollVoteUpdate':
        case 'pollVoteResult':
        case 'pollResults':
        case 'pollClosed':
            patch = {
                pollResults: dto.results ? dto.results : (message.pollResults || null)
            };
            if (eventName === 'pollClosed') {
                patch.pollMetadata = {
                    ...(message.pollMetadata || {}),
                    closed: true,
                    closedAt: dto.closedAt ? dto.closedAt : (message.pollMetadata?.closedAt || null)
                };
            }
            break;
        default:
            throw new Error(`[ClientV2] Unsupported admitted message mutation ${eventName}`);
    }
    return { message: { ...message, ...patch }, patch, disposition };
}

export function updateReaction(message, dto, delta, currentUserId = null) {
    const reaction = normalizeReactionToken(dto?.reaction);
    if (!reaction) {
        return message;
    }

    const reactions = Array.isArray(message.reactions) ? [...message.reactions] : [];
    const index = reactions.findIndex((entry) => resolveReactionEntryToken(entry) === reaction);
    if (index >= 0) {
        const previous = reactions[index];
        const dtoUserId = normalizeId(dto?.userId);
        const users = Array.isArray(previous.users)
            ? previous.users.map((displayName) => String(displayName)).filter(Boolean)
            : [];
        let userIds = Array.isArray(previous.userIds)
            ? previous.userIds.map((userId) => String(userId)).filter(Boolean)
            : [];
        let nextCount = userIds.length;
        if (dtoUserId) {
            const userIndex = userIds.indexOf(dtoUserId);
            if (delta > 0 && userIndex < 0) {
                userIds = [...userIds, dtoUserId];
            } else if (delta < 0 && userIndex >= 0) {
                userIds = userIds.filter((userId) => userId !== dtoUserId);
            }
            nextCount = userIds.length;
        }
        if (nextCount <= 0) {
            reactions.splice(index, 1);
        } else {
            const isCurrentUserReaction = !!(dtoUserId && currentUserId && dtoUserId === currentUserId);
            reactions[index] = {
                ...previous,
                emoji: previous.emoji || reaction,
                count: nextCount,
                users,
                userIds,
                userReacted: isCurrentUserReaction ? delta > 0 : previous.userReacted === true
            };
        }
    } else if (delta > 0) {
        const dtoUserId = normalizeId(dto?.userId);
        reactions.push({
            emoji: reaction,
            count: 1,
            users: [],
            userIds: dto?.userId == null ? [] : [String(dto.userId)],
            userReacted: !!(dtoUserId && currentUserId && dtoUserId === currentUserId)
        });
    }

    return {
        ...message,
        reactions
    };
}

export function upsertAttachment(message, attachment) {
    if (!attachment?.id) {
        return message;
    }

    const attachments = Array.isArray(message.attachments) ? [...message.attachments] : [];
    const index = attachments.findIndex((entry) => String(entry?.id ?? '') === String(attachment.id));
    if (index >= 0) {
        attachments[index] = {
            ...attachments[index],
            ...attachment
        };
    } else {
        attachments.push(attachment);
    }
    return {
        ...message,
        attachments
    };
}

export function removeAttachment(message, fileId) {
    const normalizedFileId = normalizeId(fileId);
    if (!normalizedFileId) {
        return message;
    }

    return {
        ...message,
        attachments: (Array.isArray(message.attachments) ? message.attachments : [])
            .filter((attachment) => String(attachment?.id ?? '') !== normalizedFileId)
    };
}

export function upsertLinkPreview(message, preview) {
    if (!preview?.url) {
        return message;
    }

    const linkPreviews = Array.isArray(message.linkPreviews) ? [...message.linkPreviews] : [];
    const index = linkPreviews.findIndex((entry) => String(entry?.url || '') === String(preview.url));
    if (index >= 0) {
        const existing = linkPreviews[index];
        if (isEncryptedMessage(message) && existing?.embed && !preview.embed) {
            return message;
        }
        linkPreviews[index] = {
            ...existing,
            ...preview,
            embed: preview.embed || existing?.embed || null  
        };
    } else {
        if (isEncryptedMessage(message) && !preview.embed) {
            return message;
        }
        linkPreviews.push(preview);
    }
    return {
        ...message,
        linkPreviews
    };
}

export function resolveEditedMessageLinkPreviews(message, dto, nextMessageText) {
    if (Array.isArray(dto?.normalizedMessage?.linkPreviews)) {
        return dto.normalizedMessage.linkPreviews;
    }
    if (isEncryptedMessage(message)) {
        const linkPreviews = createClientSideMediaLinkPreviews(nextMessageText);
        assertCanonicalClientSideMediaLinkPreviews(
            nextMessageText,
            linkPreviews,
            'AppStore.resolveEditedMessageLinkPreviews'
        );
        return linkPreviews;
    }
    return Array.isArray(message?.linkPreviews) ? message.linkPreviews : [];
}

import { indexMessageReferences, messageListRows } from './messagesReducer.js';
import {
    createUserByIdRecord,
    hasOwn,
    normalizeId,
    requireRoomBucketId
} from './internal.js';

export function applyUserProfileUpdateToMessages(state, payload = {}) {
    const userId = normalizeId(payload.userId);
    if (!userId) {
        return state;
    }

    const canonicalProfileName = typeof payload.displayName === 'string' && payload.displayName.trim()
        ? payload.displayName.trim()
        : null;
    const avatarFields = {};
    for (const field of ['avatarUrl', 'avatarVersion', 'avatarHash', 'avatarMimeType', 'avatarFileSize', 'avatarUpdatedAt']) {
        if (Object.prototype.hasOwnProperty.call(payload, field)) {
            avatarFields[field] = payload[field] ?? null;
        }
    }
    const hasAvatarFields = Object.keys(avatarFields).length > 0;
    if (!canonicalProfileName && !hasAvatarFields) {
        return state;
    }

    const previousMessages = state.messages || {};
    const previousByRoomId = previousMessages.byRoomId || {};
    let changed = false;
    const byRoomId = {};

    for (const [bucketRoomId, rows] of Object.entries(previousByRoomId)) {
        const roomId = requireRoomBucketId(bucketRoomId, 'applyUserProfileUpdatedToMessages');
        byRoomId[roomId] = indexMessageReferences(messageListRows(rows).map((message) => {
            if (!message || typeof message !== 'object') {
                return message;
            }

            let nextMessage = message;
            let messageChanged = false;
            const messageUserId = normalizeId(message.userId);
            const replyUserId = normalizeId(message.replyTo?.userId);

            if (messageUserId === userId) {
                nextMessage = {
                    ...nextMessage,
                    ...(canonicalProfileName ? { userDisplayName: canonicalProfileName } : {}),
                    ...(hasAvatarFields ? avatarFields : {})
                };
                if (message.sender && typeof message.sender === 'object') {
                    nextMessage.sender = {
                        ...message.sender,
                        ...(canonicalProfileName ? { name: canonicalProfileName, displayName: canonicalProfileName } : {}),
                        ...(hasAvatarFields ? avatarFields : {})
                    };
                }
                messageChanged = true;
            }

            if (replyUserId === userId && message.replyTo && typeof message.replyTo === 'object') {
                nextMessage = {
                    ...nextMessage,
                    replyTo: {
                        ...message.replyTo,
                        ...(canonicalProfileName ? { userDisplayName: canonicalProfileName } : {}),
                        ...(hasAvatarFields ? avatarFields : {})
                    }
                };
                messageChanged = true;
            }

            if (messageChanged) {
                changed = true;
                return {
                    ...nextMessage,
                    source: 'client-v2-conversation-shell-owner',
                    owner: 'client-v2-conversation-shell-owner',
                    profileUpdatedAt: payload.updatedAt || new Date().toISOString()
                };
            }
            return message;
        }));
    }

    const previousUsers = state.users || {};
    const usersById = createUserByIdRecord(previousUsers.byId);
    const previousUser = hasOwn(usersById, userId) ? usersById[userId] : null;
    if (previousUser || canonicalProfileName || hasAvatarFields) {
        usersById[userId] = {
            ...(previousUser || { id: userId }),
            ...(canonicalProfileName ? { name: canonicalProfileName, displayName: canonicalProfileName } : {}),
            ...(hasAvatarFields ? avatarFields : {}),
            source: 'client-v2-conversation-shell-owner',
            owner: 'client-v2-conversation-shell-owner'
        };
    }

    const updatedAt = payload.updatedAt || new Date().toISOString();
    const updatedFields = [
        ...(canonicalProfileName ? ['displayName'] : []),
        ...Object.keys(avatarFields)
    ];

    return {
        ...state,
        users: {
            ...previousUsers,
            byId: usersById,
            allIds: Array.from(new Set([
                ...(Array.isArray(previousUsers.allIds) ? previousUsers.allIds : []),
                userId
            ])),
            source: 'client-v2-conversation-shell-owner',
            owner: 'client-v2-conversation-shell-owner'
        },
        messages: changed
            ? {
                ...previousMessages,
                source: 'client-v2-conversation-shell-owner',
                owner: 'client-v2-conversation-shell-owner',
                revision: Number(previousMessages.revision || 0) + 1,
                byRoomId,
                lastEvent: {
                    source: 'client-v2-conversation-shell-owner',
                    eventName: 'userProfileUpdated',
                    canonicalName: 'ClientV2ShellUserProfileUpdate',
                    direction: 'local-shell-event',
                    receivedAt: updatedAt
                }
            }
            : previousMessages,
        ui: {
            ...state.ui,
            chatShell: {
                ...(state.ui?.chatShell || {}),
                profileUpdates: {
                    count: Number(state.ui?.chatShell?.profileUpdates?.count || 0) + 1,
                    lastUserId: userId,
                    lastFields: updatedFields,
                    updatedAt
                }
            }
        }
    };
}

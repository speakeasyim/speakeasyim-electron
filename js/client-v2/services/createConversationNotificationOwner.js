import { isExpectedPreconditionError } from '../shared/preconditionErrorCodes.js';

const SOURCE = 'client-v2-conversation-notification-owner';
const MESSAGE_EVENTS = new Set([
    'chatMessageSent',
    'newChatMessage'
]);
const INVITE_EVENTS = new Set([
    'pendingPrivateRoomInviteCreated',
    'pendingPrivateRoomInviteEnded'
]);
export const PENDING_INVITES_CHANGED_EVENT = 'client-v2-pending-private-room-invites-changed';
const BLOCKED_MLS_READINESS_STATUSES = new Set([
    'sync_pending',
    'access_lost',
    'local_state_lost',
    'reset_required'
]);

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function normalizeId(value) {
    const text = (value ?? '');
    return text || null;
}

function normalizeText(value) {
    const text = String(value ?? '').trim();
    return text || null;
}

function getCurrentUserId(state) {
    return normalizeId(state?.session?.currentUser?.id);
}

function isMessageFromCurrentUser(state, dto) {
    const currentUserId = getCurrentUserId(state);
    const messageUserId = normalizeId(dto?.userId);
    return Boolean(currentUserId && messageUserId && currentUserId === messageUserId);
}

function isMentionForCurrentUser(state, dto) {
    const currentUserId = getCurrentUserId(state);
    if (!currentUserId || !Array.isArray(dto?.mentions)) {
        return false;
    }
    return dto.mentions.map(String).includes(currentUserId);
}

function getConversation(state, roomId) {
    const normalizedRoomId = normalizeId(roomId);
    return normalizedRoomId
        ? state?.conversations?.byId?.[normalizedRoomId] || null
        : null;
}

function isDirectRoom(room) {
    return room?.isPrivate === true && room?.privateRoomKind === 'direct';
}

function isBlockedEncryptedConversation(conversation) {
    return conversation?.encryptionMode === 'mls_v2' &&
        BLOCKED_MLS_READINESS_STATUSES.has(String(conversation?.mlsReadiness || ''));
}

function resolveRoomLabel(room, roomId) {
    const name = normalizeText(room?.name);
    if (name) {
        return name;
    }

    const normalizedRoomId = normalizeId(roomId);
    if (normalizedRoomId) {
        return normalizedRoomId;
    }

    return 'conversation';
}

function resolveBodyPreview(message) {
    const text = String(message || '');
    return text.length > 140 ? `${text.slice(0, 137)}...` : text;
}

function createNotificationTitle({ room, roomId, isMention, isDirectMessage }) {
    const roomLabel = resolveRoomLabel(room, roomId);
    if (isMention) {
        return `Mention in #${roomLabel}`;
    }
    if (isDirectMessage) {
        return 'New direct message';
    }
    return `New message in #${roomLabel}`;
}

function createNotificationBody(dto) {
    const senderName = normalizeText(dto?.userDisplayName) || 'Someone';
    const preview = resolveBodyPreview(dto?.message);
    return preview ? `${senderName}: ${preview}` : `${senderName} sent a message`;
}

function normalizeError(error) {
    return {
        name: error?.name || 'Error',
        message: error?.message || String(error)
    };
}

export function createConversationNotificationOwner(options = {}) {
    if (!options.store || typeof options.store.subscribe !== 'function') {
        throw new Error('[ClientV2] Conversation notification owner requires store.subscribe');
    }
    if (typeof options.getState !== 'function') {
        throw new Error('[ClientV2] Conversation notification owner requires getState');
    }
    if (!options.notificationDeliveryService || typeof options.notificationDeliveryService.play !== 'function' || typeof options.notificationDeliveryService.notify !== 'function') {
        throw new Error('[ClientV2] Conversation notification owner requires notification delivery service');
    }
    if (typeof options.getListedRooms !== 'function') {
        throw new Error('[ClientV2] Conversation notification owner requires getListedRooms for directory membership checks');
    }
    if (!options.browserRuntime || typeof options.browserRuntime.isDocumentFocused !== 'function') {
        throw new Error('[ClientV2] Conversation notification owner requires browserRuntime focus APIs');
    }
    if (typeof options.browserRuntime.getDocumentVisibilityState !== 'function') {
        throw new Error('[ClientV2] Conversation notification owner browserRuntime requires getDocumentVisibilityState()');
    }
    if (typeof options.openConversation !== 'function') {
        throw new Error('[ClientV2] Conversation notification owner requires openConversation');
    }

    const store = options.store;
    const getState = options.getState;
    const notificationDeliveryService = options.notificationDeliveryService;
    const browserRuntime = options.browserRuntime;
    const getListedRooms = options.getListedRooms;
    const openConversation = options.openConversation;

    function findListedRoom(roomId) {
        const listedRooms = getListedRooms();
        if (!Array.isArray(listedRooms)) {
            throw new Error('[ClientV2] Conversation notification owner getListedRooms must return an array');
        }
        return listedRooms.find((room) => normalizeId(room?.roomId) === roomId) || null;
    }
    const diagnostics = {
        source: SOURCE,
        ready: false,
        acceptedCount: 0,
        suppressedCount: 0,
        lastAccepted: null,
        lastSuppressed: null,
        lastSoundResult: null,
        lastNotificationResult: null,
        notificationClickCount: 0,
        notificationClickSuppressedCount: 0,
        notificationClickFailureCount: 0,
        lastNotificationClick: null,
        lastError: null
    };
    let unsubscribe = null;

    function recordSuppressed(reason, payload = {}) {
        diagnostics.suppressedCount += 1;
        diagnostics.lastSuppressed = {
            reason,
            eventName: payload.eventName || null,
            direction: payload.direction || null,
            roomId: normalizeId(payload.dto?.roomId),
            at: new Date().toISOString()
        };
    }

    function getNotificationClickLeaseMismatch(data, state) {
        const currentClientProfileId = normalizeId(state?.serverProfiles?.activeProfileId);
        const currentRemoteGeneration = Number(state?.bootstrap?.remoteResetCount || 0);
        if (currentClientProfileId !== normalizeId(data?.clientProfileId)) {
            return {
                reason: 'stale-client-profile',
                currentClientProfileId,
                currentRemoteGeneration
            };
        }
        if (currentRemoteGeneration !== Number(data?.remoteGeneration)) {
            return {
                reason: 'stale-remote-generation',
                currentClientProfileId,
                currentRemoteGeneration
            };
        }
        return null;
    }

    function recordNotificationClick(status, data, details = {}) {
        diagnostics.notificationClickCount += 1;
        if (status === 'suppressed') {
            diagnostics.notificationClickSuppressedCount += 1;
        } else if (status === 'failed') {
            diagnostics.notificationClickFailureCount += 1;
        }
        diagnostics.lastNotificationClick = {
            status,
            reason: details.reason || null,
            stage: details.stage || null,
            roomId: normalizeId(data?.roomId),
            messageId: normalizeId(data?.messageId),
            clientProfileId: normalizeId(data?.clientProfileId),
            remoteGeneration: Number(data?.remoteGeneration),
            currentClientProfileId: details.currentClientProfileId ?? null,
            currentRemoteGeneration: details.currentRemoteGeneration ?? null,
            error: details.error || null,
            at: new Date().toISOString()
        };
    }

    async function handleNotificationClick(data) {
        try {
            const leaseMismatch = getNotificationClickLeaseMismatch(data, getState());
            if (leaseMismatch) {
                recordNotificationClick('suppressed', data, {
                    ...leaseMismatch,
                    stage: 'before-navigation'
                });
                return;
            }

            const opened = await openConversation({
                roomId: data.roomId,
                roomName: data.roomName,
                openAnchorMessageId: data.messageId,
                method: 'browserNotificationClick'
            });

            if (opened.outcome === 'refused') {
                recordNotificationClick('refused', data, { code: opened.code, stage: 'navigation' });
                return;
            }

            const completedLeaseMismatch = getNotificationClickLeaseMismatch(data, getState());
            if (completedLeaseMismatch) {
                recordNotificationClick('suppressed', data, {
                    ...completedLeaseMismatch,
                    stage: 'after-navigation'
                });
                return;
            }
            recordNotificationClick('succeeded', data, {
                stage: 'after-navigation'
            });
        } catch (error) {
            const normalizedError = normalizeError(error);
            diagnostics.lastError = normalizedError;
            recordNotificationClick('failed', data, {
                reason: 'navigation-failed',
                stage: 'navigation',
                error: normalizedError
            });
            if (isExpectedPreconditionError(error)) {
                console.debug('[ClientV2] Conversation notification navigation refused by an expected precondition', {
                    source: SOURCE,
                    roomId: normalizeId(data?.roomId),
                    messageId: normalizeId(data?.messageId),
                    error: normalizedError
                });
                return;
            }
            console.error('[ClientV2] Conversation notification navigation failed', {
                source: SOURCE,
                roomId: normalizeId(data?.roomId),
                messageId: normalizeId(data?.messageId),
                error: normalizedError
            }, error);
        }
    }

    function startNotificationClick(data) {
        void handleNotificationClick(data);
    }

    function notifyPendingInvite(invite) {
        const appFocused = browserRuntime.isDocumentFocused() && browserRuntime.getDocumentVisibilityState() === 'visible';
        Promise.resolve(notificationDeliveryService.play('new_message', {
            roomId: invite.roomId,
            roomType: 'text',
            isSelf: false,
            isMention: false,
            appFocused
        })).catch((error) => {
            console.error('[ClientV2] Invitation sound failed', { source: SOURCE, roomId: invite.roomId }, error);
        });
        notificationDeliveryService.notify('new_message', {
            roomId: invite.roomId,
            roomType: 'text',
            title: 'New conversation invitation',
            body: 'Open Private to accept or decline.',
            tag: `invite:${invite.roomId}`,
            data: { roomId: invite.roomId, authorizationId: invite.authorizationId },
            allowWhenFocused: true,
            onClick: () => browserRuntime.dispatchEvent(browserRuntime.createCustomEvent(PENDING_INVITES_CHANGED_EVENT, {
                detail: { open: true }
            }))
        });
    }

    function handleAcceptedChatEvent(state, action) {
        if (action?.type !== 'chat/inboundEventAccepted') {
            return;
        }
        const payload = action.payload || {};
        if (INVITE_EVENTS.has(payload.eventName) && payload.direction === 'push') {
            browserRuntime.dispatchEvent(browserRuntime.createCustomEvent(PENDING_INVITES_CHANGED_EVENT, {
                detail: { eventName: payload.eventName }
            }));
            if (payload.eventName === 'pendingPrivateRoomInviteCreated') {
                notifyPendingInvite(payload.dto.invite);
            }
            return;
        }
        if (!MESSAGE_EVENTS.has(payload.eventName)) {
            return;
        }
        if (payload.direction !== 'push') {
            recordSuppressed('not-push-direction', payload);
            return;
        }

        const dto = payload.dto || {};
        const roomId = normalizeId(dto.roomId);
        const messageId = normalizeId(dto.id);
        if (!roomId || !messageId) {
            throw new Error('[ClientV2] Conversation notification owner requires message id and roomId');
        }

        const isSelf = isMessageFromCurrentUser(state, dto);
        if (isSelf) {
            recordSuppressed('current-user-message', payload);
            return;
        }

        const listedRoom = findListedRoom(roomId);
        if (!listedRoom) {
            recordSuppressed('room-not-in-directory', payload);
            return;
        }

        const conversation = getConversation(state, roomId);
        if (isBlockedEncryptedConversation(conversation)) {
            recordSuppressed(String(conversation.mlsReadiness), payload);
            return;
        }
        const isMention = isMentionForCurrentUser(state, dto);
        const eventType = isMention ? 'mention' : 'new_message';
        const activeRoomId = normalizeId(state?.conversations?.activeRoomId);
        const allowWhenFocused = Boolean(activeRoomId && activeRoomId !== roomId);
        const appFocused = browserRuntime.isDocumentFocused() && browserRuntime.getDocumentVisibilityState() === 'visible';
        const isDirectMessage = isDirectRoom(listedRoom);
        const clientProfileId = normalizeId(state?.serverProfiles?.activeProfileId);
        const remoteGeneration = Number(payload.remoteGeneration);
        const notificationData = {
            roomId,
            roomName: normalizeText(listedRoom.name),
            messageId,
            isMention,
            isDirectMessage,
            clientProfileId,
            remoteGeneration
        };

        diagnostics.acceptedCount += 1;
        diagnostics.lastAccepted = {
            eventName: payload.eventName,
            roomId,
            messageId,
            isMention,
            isDirectMessage,
            at: new Date().toISOString()
        };
        diagnostics.lastError = null;

        Promise.resolve(notificationDeliveryService.play('new_message', {
            roomId: roomId,
            roomType: 'text',
            isSelf: false,
            isMention,
            appFocused
        })).then((played) => {
            diagnostics.lastSoundResult = {
                roomId,
                messageId,
                played: played === true,
                at: new Date().toISOString()
            };
        }).catch((error) => {
            diagnostics.lastError = normalizeError(error);
            console.error('[ClientV2] Conversation notification sound failed', {
                source: SOURCE,
                roomId,
                messageId,
                error: normalizeError(error)
            }, error);
        });

        const notificationResult = notificationDeliveryService.notify(eventType, {
            roomId: roomId,
            roomType: 'text',
            title: createNotificationTitle({ room: listedRoom, roomId, isMention, isDirectMessage }),
            body: createNotificationBody(dto),
            tag: `${isDirectMessage ? 'dm' : 'chat'}:${roomId}:${eventType}`,
            data: notificationData,
            allowWhenFocused,
            onClick: startNotificationClick
        });
        diagnostics.lastNotificationResult = {
            roomId,
            messageId,
            result: notificationResult,
            at: new Date().toISOString()
        };
    }

    function start() {
        if (unsubscribe) {
            return;
        }
        unsubscribe = store.subscribe((state, _previousState, action) => {
            handleAcceptedChatEvent(state, action);
        });
        diagnostics.ready = true;
    }

    function stop() {
        if (!unsubscribe) {
            return;
        }
        unsubscribe();
        unsubscribe = null;
        diagnostics.ready = false;
    }

    start();

    return Object.freeze({
        source: SOURCE,
        stop,
        getDiagnostics() {
            return clone(diagnostics);
        }
    });
}

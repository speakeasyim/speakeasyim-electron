import { markExpectedPrecondition } from '../../shared/preconditionErrorCodes.js';
import { createUserByIdRecord, hasOwn, normalizeId } from '../appStore/internal.js';
import { validateWebSocketClass } from './runtimeStatePrimitives.js';

function createRuntimeSocketTransport({ sessionSocketOwner, socketMessages, webSocketClass }) {
    if (!socketMessages || typeof socketMessages.sendSocketMessage !== 'function') {
        throw new Error('[ClientV2] createRuntimeSocketTransport requires socketMessages');
    }
    if (!sessionSocketOwner || typeof sessionSocketOwner.getSocket !== 'function') {
        throw new Error('[ClientV2] createRuntimeSocketTransport requires sessionSocketOwner');
    }
    validateWebSocketClass(webSocketClass, 'createRuntimeSocketTransport');

    function getOpenSocket() {
        const socket = sessionSocketOwner.getSocket();
        if (!socket || socket.readyState !== webSocketClass.OPEN) {
            const error = new Error('[ClientV2] Runtime socket transport requires an open socket');
            error.code = 'SOCKET_SEND_UNAVAILABLE';
            throw markExpectedPrecondition(error);
        }

        return socket;
    }

    return Object.freeze({
        getConnectionSocket: getOpenSocket,
        isServerResponseError(error, context) {
            return socketMessages.isOwnedServerResponseError(error, context);
        },
        request(eventName, payload = {}, options = {}) {
            const eventLabel = String(eventName || '').trim();
            if (!eventLabel) {
                throw new Error('[ClientV2] Runtime socket transport request requires an event name');
            }
            const owner = typeof options?.owner === 'string' ? options.owner.trim() : '';
            if (!owner) {
                throw new Error('[ClientV2] Runtime socket transport request requires options.owner');
            }

            const socket = getOpenSocket();
            if (Object.hasOwn(options, 'expectedConnectionSocket') && socket !== options.expectedConnectionSocket) {
                throw new Error('[ClientV2] Runtime socket transport connection socket changed');
            }
            return socketMessages.sendSocketMessage(socket, {
                event: eventLabel,
                data: payload
            }, {
                ...options,
                owner
            });
        },

        sendBinary(binaryData, options = {}) {
            const owner = typeof options?.owner === 'string' ? options.owner.trim() : '';
            const uploadId = typeof options?.uploadId === 'string' ? options.uploadId : '';
            const byteLength = Number(options?.byteLength);
            if (!owner) {
                throw new Error('[ClientV2] Runtime socket binary transport requires options.owner');
            }
            if (!uploadId) {
                throw new Error('[ClientV2] Runtime socket binary transport requires options.uploadId');
            }
            if (!Number.isSafeInteger(byteLength) || byteLength <= 0) {
                throw new Error('[ClientV2] Runtime socket binary transport requires positive integer options.byteLength');
            }
            const payloadByteLength = Number(
                binaryData?.size ??
                binaryData?.byteLength
            );
            if (!Number.isSafeInteger(payloadByteLength) || payloadByteLength !== byteLength) {
                throw new Error('[ClientV2] Runtime socket binary transport byteLength does not match payload');
            }
            const socket = getOpenSocket();
            socket.send(binaryData);
            return {
                sent: true,
                owner,
                uploadId,
                byteLength
            };
        }
    });
}

function normalizeUserId(value) {
    return normalizeId(value);
}

function getCurrentUserIdFromState(state) {
    const currentUserObjectId = normalizeUserId(state?.session?.currentUser?.id);
    if (currentUserObjectId) {
        return currentUserObjectId;
    }

    const currentUserObjectUserId = normalizeUserId(state?.session?.currentUser?.userId);
    if (currentUserObjectUserId) {
        return currentUserObjectUserId;
    }

    return normalizeUserId(state?.session?.clientId);
}

function mergeUsersForPresence(previousUsers, rows, options = {}, state = {}) {
    const previousById = previousUsers?.byId && typeof previousUsers.byId === 'object'
        ? previousUsers.byId
        : null;
    const byId = createUserByIdRecord(previousById);
    const allIds = Array.isArray(previousUsers?.allIds)
        ? [...previousUsers.allIds]
        : [];
    const returnedIds = new Set();
    const currentUserId = getCurrentUserIdFromState(state);
    const source = 'client-v2-command-getOnlineUsers';

    for (const user of Array.isArray(rows) ? rows : []) {
        const userId = normalizeUserId(user?.id);
        if (!userId) {
            continue;
        }

        returnedIds.add(userId);
        const previous = hasOwn(byId, userId) ? byId[userId] : {};
        byId[userId] = {
            ...previous,
            ...user,
            id: userId,
            online: user.online === true,
            isSelf: previous.isSelf === true || (currentUserId && currentUserId === userId),
            sources: Array.from(new Set([
                ...(Array.isArray(previous.sources) ? previous.sources : []),
                source
            ]))
        };
        if (!allIds.includes(userId)) {
            allIds.push(userId);
        }
    }

    if (options.onlineOnly === true) {
        for (const [userId, previous] of Object.entries(previousById)) {
            if (!userId || returnedIds.has(userId) || (currentUserId && currentUserId === userId)) {
                continue;
            }
            byId[userId] = {
                ...previous,
                online: false,
                sources: Array.from(new Set([
                    ...(Array.isArray(previous.sources) ? previous.sources : []),
                    source
                ]))
            };
        }
    }

    return {
        byId,
        allIds: Array.from(new Set(allIds)),
        loaded: true,
        source,
        owner: 'client-v2-users-presence-transport',
        lastPresenceRefresh: {
            onlineOnly: options.onlineOnly === true,
            limit: Number.isFinite(Number(options.limit)) ? Number(options.limit) : null,
            offset: Number.isFinite(Number(options.offset)) ? Number(options.offset) : null,
            resultCount: Array.isArray(rows) ? rows.length : 0,
            refreshedAt: new Date().toISOString()
        }
    };
}

export {
    createRuntimeSocketTransport,
    normalizeUserId,
    getCurrentUserIdFromState,
    mergeUsersForPresence
};

import { UNSUPPORTED_REQUEST_CODE } from '../../shared/requestRefusalContract.mjs';
import { assertSocketIngressIds } from '../../shared/socketIngressIdContract.mjs';
import { MEDIA_OPERATION_REFUSED_EVENT, decodeMediaOperationRefusalEnvelope } from '../../shared/mediaOperationRefusalContract.mjs';
import {
    assertExactScreenWatchAdmissionResult, assertExactScreenWatchStopRequest, assertExactScreenWatchStopResult,
    decodeGhostWatchOperationEnvelope, decodeScreenWatchAdmissionEnvelope, ghostWatchOperationForRequest
} from '../../shared/ghostConsumerDtoContract.mjs';
import { decodeProduceAnswerEnvelope } from '../../shared/mediaProduceContract.mjs';
import { assertExactCreatedPeerDTO } from '../../shared/roomDtoContract.mjs';
import { createNonChatSocketContractRegistry } from '../client-v2/socket/createNonChatSocketContractRegistry.js';

const callbackResponseContracts = createNonChatSocketContractRegistry();

const CONNECTION_RESOURCE_EVENTS = new Set([
    'createPeer', 'createWebRtcTransport', 'watchWebcam', 'watchScreenShare', 'produce',
    'closePeer', 'closeWebRtcTransport', 'closeConsumer', 'closeProducer', 'stopWatchingScreen'
]);

function requestLifetime(eventName) {
    return CONNECTION_RESOURCE_EVENTS.has(eventName) ? 'connection-resource' : 'owner-operation';
}

const wsCallbacks = new Map();
const serverResponseErrors = new WeakMap();
const connectionCancellations = new WeakMap();
const callbackCancellations = new WeakMap();
const callbackTimeouts = new WeakMap();
const retiredSockets = new WeakMap();

function createConnectionCancellation(socket, reason) {
    const error = Object.assign(new Error(reason), { code: 'SOCKET_SEND_UNAVAILABLE' });
    connectionCancellations.set(error, socket);
    return error;
}

export function isConnectionCancellation(error, socket) {
    return connectionCancellations.has(error) && connectionCancellations.get(error) === socket;
}

export function isSocketCallbackCancellation(error, { socket, owner }) {
    const cancellation = callbackCancellations.get(error);
    return Boolean(cancellation && cancellation.socket === socket && cancellation.owner === owner);
}

export function isSocketCallbackTimeout(error, { socket, owner }) {
    const timeout = callbackTimeouts.get(error);
    return Boolean(timeout && timeout.socket === socket && timeout.owner === owner);
}

export function isOwnedServerResponseError(error, { socket, eventName, requestId }) {
    const response = serverResponseErrors.get(error);
    return !!response && response.socket === socket &&
        response.eventName === eventName && response.requestId === requestId;
}
const recentlyClearedCallbackIds = new Map();
const CLEARED_CALLBACK_ID_TTL_MS = 60_000;

// Minimal unique ID generator (browser-safe)
function __genId() {
    return 'transaction-' + crypto.randomUUID();
}

function _normalizeCallbackOwner(owner) {
    const normalizedOwner = typeof owner === 'string' ? owner.trim() : '';
    if (!normalizedOwner) {
        throw new Error('[sendSocketMessage] options.owner is required for socket callback ownership');
    }
    return normalizedOwner;
}

function _assertCanonicalCallbackOwnerShape(message) {
    if (!message || typeof message !== 'object') {
        return;
    }
    if (Object.prototype.hasOwnProperty.call(message, 'callbackOwner')) {
        throw new Error('[sendSocketMessage] callback owner must be supplied as options.owner');
    }
    if (Object.prototype.hasOwnProperty.call(message, '__callbackOwner')) {
        throw new Error('[sendSocketMessage] __callbackOwner is not a supported callback owner contract');
    }
}

function _resolveCallbackOwner(options) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
        throw new Error('[sendSocketMessage] options.owner is required for socket callback ownership');
    }
    if (Object.prototype.hasOwnProperty.call(options, 'owner')) {
        return options.owner;
    }
    throw new Error('[sendSocketMessage] options.owner is required for socket callback ownership');
}

function _pruneRecentlyClearedCallbackIds(nowMs = Date.now()) {
    for (const [callbackId, expiresAtMs] of recentlyClearedCallbackIds.entries()) {
        if (expiresAtMs <= nowMs) {
            recentlyClearedCallbackIds.delete(callbackId);
        }
    }
}

function _rememberClearedCallbackId(callbackId) {
    if (!callbackId) {
        return;
    }

    const nowMs = Date.now();
    _pruneRecentlyClearedCallbackIds(nowMs);
    recentlyClearedCallbackIds.set(String(callbackId), nowMs + CLEARED_CALLBACK_ID_TTL_MS);

    while (recentlyClearedCallbackIds.size > 2000) {
        const oldestKey = recentlyClearedCallbackIds.keys().next().value;
        if (!oldestKey) {
            break;
        }
        recentlyClearedCallbackIds.delete(oldestKey);
    }
}

export function isClearedSocketCallbackId(callbackId) {
    if (!callbackId) {
        return false;
    }

    _pruneRecentlyClearedCallbackIds();
    return recentlyClearedCallbackIds.has(String(callbackId));
}

function _clearMatchingCallbacks(predicate, createTeardownError) {
    const callbackIds = Array.from(wsCallbacks.keys());
    let clearedCount = 0;
    const failures = [];

    for (const id of callbackIds) {
        const callback = wsCallbacks.get(id);
        if (!callback || !predicate(callback, id)) {
            continue;
        }

        try {
            const teardownError = createTeardownError(callback);
            callback.reject?.(teardownError);
        } catch (error) {
            failures.push(error);
        }

        wsCallbacks.delete(id);
        _rememberClearedCallbackId(id);
        clearedCount += 1;
    }

    if (failures.length) throw new AggregateError(failures, 'Socket callback retirement failed');
    return clearedCount;
}

export function retireSocketRequests({ socket, reason }) {
    if (!socket) return 0;
    if (!retiredSockets.has(socket)) retiredSockets.set(socket, reason);
    return _clearMatchingCallbacks(
        (callback) => callback.socket === socket,
        () => createConnectionCancellation(socket, retiredSockets.get(socket))
    );
}

export function clearSocketCallbacksByOwner(owner, reason = 'socket scope cleared') {
    const normalizedOwner = _normalizeCallbackOwner(owner);
    const clearedCount = _clearMatchingCallbacks(
        (callback) => callback.owner === normalizedOwner && callback.lifetime === 'owner-operation',
        callback => {
            const error = Object.assign(new Error(reason), { code: 'SOCKET_SEND_UNAVAILABLE' });
            callbackCancellations.set(error, { socket: callback.socket, owner: normalizedOwner });
            return error;
        }
    );

    if (clearedCount > 0) {
        console.log('[clearSocketCallbacksByOwner] Cleared', clearedCount, 'pending callbacks for owner:', normalizedOwner);
    }

    return clearedCount;
}

export function getSocketCallbackDebugKeys() {
    return Array.from(wsCallbacks.keys());
}

export function getSocketCallbackDebugSnapshot() {
    const nowMs = Date.now();
    return Array.from(wsCallbacks.entries()).map(([id, callback]) => {
        const createdAtMs = Number(callback?.createdAtMs || 0);
            return {
                id,
                owner: String(callback.owner),
                eventName: String(callback?.eventName || ''),
                createdAtMs,
                ageMs: createdAtMs > 0 ? Math.max(0, nowMs - createdAtMs) : null
        };
    });
}

const WS_CALLBACK_TIMEOUT_MS = 30000;
export const SOCKET_REQUEST_BOUNDED_BY_CONNECTION = 'bounded-by-connection';
let webSocketOpenState = null;

export function configureSocketMessages(options = {}) {
    const configuredOpenState = Number(options.webSocketOpenState);
    if (!Number.isFinite(configuredOpenState)) {
        throw new Error('[sendSocketMessage] configureSocketMessages requires numeric webSocketOpenState');
    }
    webSocketOpenState = configuredOpenState;
}

function requireWebSocketOpenState() {
    if (!Number.isFinite(webSocketOpenState)) {
        throw new Error('[sendSocketMessage] WebSocket open state has not been configured');
    }
    return webSocketOpenState;
}

export function sendSocketMessage(socket, message, options = {}) {
    return new Promise((resolve, reject) => {
        try {
            _assertCanonicalCallbackOwnerShape(message);
            if (options.onRegistered !== undefined && typeof options.onRegistered !== 'function') {
                throw new TypeError('Socket onRegistered must be a function');
            }
            if (message.event === 'stopWatchingScreen') assertExactScreenWatchStopRequest(message.data);
        } catch (error) {
            reject(error);
            return;
        }

        const openState = requireWebSocketOpenState();
        if (!socket || retiredSockets.has(socket) || socket.readyState !== openState) {
            console.debug('[sendSocketMessage] Socket not open, state:', socket?.readyState);
            reject(createConnectionCancellation(socket, retiredSockets.get(socket) ?? 'WebSocket is not open'));
            return;
        }

        const id = __genId();
        const owner = _normalizeCallbackOwner(_resolveCallbackOwner(options));
        const eventName = String(message?.event || '').trim();
        const lifetime = requestLifetime(eventName);
        const ghostWatchOperation = ghostWatchOperationForRequest(eventName);

        let timeoutMs = WS_CALLBACK_TIMEOUT_MS;
        if (lifetime === 'connection-resource' || options.timeoutMs === SOCKET_REQUEST_BOUNDED_BY_CONNECTION) {
            timeoutMs = null;
        } else if (options.timeoutMs !== undefined) {
            const requestedTimeoutMs = Number(options.timeoutMs);
            if (!Number.isFinite(requestedTimeoutMs) || requestedTimeoutMs <= 0) {
                reject(new Error(`[sendSocketMessage] options.timeoutMs must be a positive number (got: ${options.timeoutMs})`));
                return;
            }
            timeoutMs = requestedTimeoutMs;
        }

        const timeoutId = timeoutMs === null ? null : setTimeout(() => {
            if (wsCallbacks.has(id)) {
                wsCallbacks.delete(id);
                _rememberClearedCallbackId(id);
                const timeout = new Error(`WebSocket callback timed out after ${timeoutMs}ms (id: ${id}, event: ${message.event})`);
                callbackTimeouts.set(timeout, { socket, owner });
                reject(timeout);
            }
        }, timeoutMs);

        wsCallbacks.set(id, {
            owner,
            socket,
            eventName,
            lifetime,
            watchScope: eventName === 'watchScreenShare' || eventName === 'stopWatchingScreen'
                ? {
                    roomId: message.data.roomId,
                    producerId: message.data.producerId,
                    watchRequestId: message.data.watchRequestId,
                    ghostPeerId: message.data.ghostPeerId,
                    connectionGeneration: options.expectedConnectionGeneration
                }
                : null,
            ghostWatchScope: ghostWatchOperation ? { operation: ghostWatchOperation, request: message.data } : null,
            produceScope: eventName === 'produce' ? message.data : null,
            requestData: message.data,
            createdAtMs: Date.now(),
            resolve: (value) => {
                clearTimeout(timeoutId);
                resolve(value);
            },
            reject: (reason) => {
                clearTimeout(timeoutId);
                reject(reason);
            }
        });
        message.id = id; // Append the unique ID to the message
        try {
            assertSocketIngressIds(message);
            options.onRegistered?.(id);
            if (retiredSockets.has(socket)) throw createConnectionCancellation(socket, retiredSockets.get(socket));
            socket.send(JSON.stringify(message));
        } catch (error) {
            clearTimeout(timeoutId);
            wsCallbacks.delete(id); // Clean up if sending fails
            reject(error);
        }
    });
}

export function sendSocketRegistration(socket, message, options = {}) {
    _assertCanonicalCallbackOwnerShape(message);
    const owner = _normalizeCallbackOwner(_resolveCallbackOwner(options));
    const openState = requireWebSocketOpenState();
    if (!socket || retiredSockets.has(socket) || socket.readyState !== openState) {
        throw createConnectionCancellation(socket, `[sendSocketRegistration] WebSocket is not open for owner ${owner}`);
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
        throw new Error('[sendSocketRegistration] registration message must be an object');
    }
    socket.send(JSON.stringify(message));
}

// Response resolver to be called on incoming WS messages
export function resolveSocketCallback(msg) {
    if (msg && msg.id && wsCallbacks.has(msg.id)) {
        const callback = wsCallbacks.get(msg.id);
        try {
            if (msg.event === MEDIA_OPERATION_REFUSED_EVENT) {
                decodeMediaOperationRefusalEnvelope(msg, callback.eventName, callback.requestData);
                callback.resolve(msg);
            } else if (msg.event === 'error') {
                if (callback.eventName === 'watchScreenShare' && msg.error?.details &&
                    (Object.hasOwn(msg.error.details, 'version') || Object.hasOwn(msg.error.details, 'outcome'))) {
                    const result = assertExactScreenWatchAdmissionResult(msg.error.details);
                    if (result.outcome !== 'rejected' || result.code !== msg.error.code ||
                        result.roomId !== callback.watchScope.roomId || result.producerId !== callback.watchScope.producerId) {
                        throw new TypeError('Screen watch rejected response code mismatch');
                    }
                }
                if (msg.error?.code === UNSUPPORTED_REQUEST_CODE && msg.error.details?.request !== callback.eventName) throw new TypeError('Unsupported request reply names another request');
                const errObj = new Error(msg.error?.code === UNSUPPORTED_REQUEST_CODE
                    ? `This server doesn't support ${callback.eventName.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()} yet. Ask its admin to update the server.`
                    : msg.error?.message || 'Server error');
                errObj.code = msg.error?.code;
                errObj.envelope = msg;
                if (msg.error?.details !== undefined && msg.error?.details !== null) {
                    errObj.details = msg.error.details;
                }
                serverResponseErrors.set(errObj, { socket: callback.socket, eventName: callback.eventName, requestId: msg.id });
                callback.reject(errObj);
            } else {
                if (callback.eventName === 'createPeer') {
                    if (msg.event !== 'createdPeer') throw new TypeError('createPeer response event mismatch');
                    assertExactCreatedPeerDTO(msg.data);
                    if (msg.data.roomId !== callback.requestData.roomId) {
                        throw new TypeError('createPeer response room identity mismatch');
                    }
                }
                if (callback.eventName === 'watchScreenShare') {
                    decodeScreenWatchAdmissionEnvelope(msg, callback.watchScope);
                }
                if (callback.eventName === 'getAllRooms') {
                    const listing = callbackResponseContracts.validateEnvelope({ ...msg, direction: 'response' });
                    if (msg.event !== 'listedRooms' || !listing.accepted) {
                        throw new TypeError(`getAllRooms response is not a ListedRoomsDTO: ${msg.event} ${listing.errors}`);
                    }
                    msg = { ...msg, data: listing.dto };
                }
                if (callback.eventName === 'stopWatchingScreen') {
                    assertExactScreenWatchStopResult(msg.data);
                    if (msg.event !== 'stopWatchingScreenAck' ||
                        ['roomId', 'producerId', 'watchRequestId', 'ghostPeerId'].some(
                            (key) => msg.data[key] !== callback.watchScope[key]
                        )) throw new TypeError('Screen watch stop response identity mismatch');
                }
                if (callback.ghostWatchScope) {
                    decodeGhostWatchOperationEnvelope(callback.ghostWatchScope.operation, msg, callback.ghostWatchScope.request);
                }
                if (callback.produceScope) {
                    decodeProduceAnswerEnvelope(msg, callback.produceScope);
                }
                callback.resolve(msg);
            }
        } catch (error) {
            callback.reject(error);
            throw error;
        } finally {
            wsCallbacks.delete(msg.id);
        }
        return true;
    }

    if (msg && msg.id && isClearedSocketCallbackId(msg.id)) {
        return true;
    }

    return false;
}

export const socketMessages = Object.freeze({
    retireSocketRequests,
    clearSocketCallbacksByOwner,
    configureSocketMessages,
    getSocketCallbackDebugKeys,
    getSocketCallbackDebugSnapshot,
    isClearedSocketCallbackId,
    isConnectionCancellation,
    isOwnedServerResponseError,
    isSocketCallbackCancellation,
    isSocketCallbackTimeout,
    resolveSocketCallback,
    sendSocketMessage
});

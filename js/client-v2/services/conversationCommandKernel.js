import { conversationAccessDenial } from '../core/appStore/conversationsReducer.js';
import { describeConversationRefusal } from '../shared/commandResultCopy.js';
export const ROOM_MLS_SYNC_PENDING_CODE = 'E2EE_CONVERSATION_SYNC_PENDING';
export const ROOM_MLS_LOCAL_STATE_LOST_CODE = 'E2EE_CONVERSATION_LOCAL_STATE_LOST';
export const ROOM_MLS_RESET_REQUIRED_CODE = 'E2EE_CONVERSATION_RESET_REQUIRED';
export const ROOM_MLS_IDENTITY_NOT_READY_CODE = 'E2EE_DEVICE_IDENTITY_NOT_READY';

export function createEncryptedRoomSyncPendingError(roomId, cause = null) {
    const error = new Error('[ClientV2] encrypted room read is blocked until MLS identity sync is ready');
    error.code = ROOM_MLS_SYNC_PENDING_CODE;
    error.roomId = (roomId ?? '') || null;
    if (cause) {
        error.cause = cause;
    }
    return error;
}

function normalizeId(value) {
    const normalized = (value ?? '');
    return normalized || null;
}

function resolveErrorCode(error) {
    let current = error;
    while (current) {
        const code = normalizeId(current.code);
        if (code) {
            return code;
        }
        current = current.cause;
    }
    return null;
}

function normalizeError(error) {
    return {
        name: error?.name || 'Error',
        message: error?.outcome === 'refused' ? describeConversationRefusal(error).text : error?.message || String(error),
        code: resolveErrorCode(error)
    };
}

export function isTerminalRoomMlsReadinessError(error) {
    let current = error;
    while (current) {
        if (normalizeId(current.code) === ROOM_MLS_LOCAL_STATE_LOST_CODE) {
            return true;
        }
        current = current.cause;
    }
    return false;
}

export function classifyRoomMlsReadinessError(error) {
    if (isTerminalRoomMlsReadinessError(error)) {
        return 'local_state_lost';
    }
    const code = resolveErrorCode(error);
    if (code === ROOM_MLS_RESET_REQUIRED_CODE) {
        return 'reset_required';
    }
    if (code === ROOM_MLS_SYNC_PENDING_CODE) {
        return 'sync_pending';
    }
    return 'failed';
}

export function createRoomMlsReadinessChangedAction({ roomId, status, reason, error = null, source }) {
    return {
        type: 'conversations/mlsReadinessChanged',
        payload: {
            roomId,
            status,
            reason: normalizeId(reason),
            error: error ? normalizeError(error) : null,
            updatedAt: new Date().toISOString(),
            source,
            owner: source
        }
    };
}

export function refuseActiveConversationForPendingLink(store, refusal, source) {
    if (!refusal) return false;
    const { conversations } = store.getState();
    const roomId = conversations?.activeRoomId;
    const conversation = conversations?.byId?.[roomId];
    if (conversation?.encryptionMode !== 'mls_v2' || conversationAccessDenial(conversation)) return false;
    const readinessStale = conversation.mlsReadiness !== 'access_lost' || conversation.mlsReadinessError?.code !== refusal.code;
    const loadStale = conversation.snapshotLoaded !== true && conversation.snapshotLoadRefusal?.code !== refusal.code;
    if (readinessStale) store.dispatch(createRoomMlsReadinessChangedAction({ roomId, status: 'access_lost', reason: 'device-pending-link', error: refusal, source }));
    if (loadStale) store.dispatch({ type: 'conversations/snapshotLoadStateChanged', payload: { roomId, status: 'idle', stage: 'refused', error: null, refusal } });
    return readinessStale || loadStale;
}

export function createConversationRoomMlsReadinessPolicy(options = {}) {
    const store = options.store;
    if (!store || typeof store.dispatch !== 'function') {
        throw new Error('[ClientV2] createConversationRoomMlsReadinessPolicy requires store.dispatch');
    }
    const getConversation = typeof options.getConversation === 'function' ? options.getConversation : null;
    if (!getConversation) {
        throw new Error('[ClientV2] createConversationRoomMlsReadinessPolicy requires getConversation');
    }
    const ensureReady = typeof options.ensureTextRoomMlsReadyForForeground === 'function'
        ? options.ensureTextRoomMlsReadyForForeground
        : null;
    if (!ensureReady) {
        throw new Error('[ClientV2] createConversationRoomMlsReadinessPolicy requires ensureTextRoomMlsReadyForForeground');
    }
    const source = normalizeId(options.source);
    if (!source) {
        throw new Error('[ClientV2] createConversationRoomMlsReadinessPolicy requires source');
    }
    const getGeneration = typeof options.getGeneration === 'function' ? options.getGeneration : null;
    if (!getGeneration) {
        throw new Error('[ClientV2] createConversationRoomMlsReadinessPolicy requires getGeneration');
    }
    const isCurrent = typeof options.isCurrent === 'function' ? options.isCurrent : null;
    if (!isCurrent) {
        throw new Error('[ClientV2] createConversationRoomMlsReadinessPolicy requires isCurrent');
    }

    function setRoomMlsReadiness(roomId, status, reason, error = null, generation = getGeneration()) {
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId || !isCurrent(generation)) {
            return false;
        }
        store.dispatch(createRoomMlsReadinessChangedAction({ roomId: normalizedRoomId, status, reason, error, source }));
        return true;
    }

    async function ensureRoomMlsReady(roomId, reason, ensureOptions = {}) {
        const generation = Object.prototype.hasOwnProperty.call(ensureOptions, 'generation')
            ? ensureOptions.generation
            : getGeneration();
        const normalizedRoomId = normalizeId(roomId);
        const conversation = getConversation(normalizedRoomId);
        if (conversation?.encryptionMode !== 'mls_v2') {
            return null;
        }
        if (ensureOptions.skipIfReady === true && conversation.mlsReadiness === 'ready') {
            return null;
        }
        setRoomMlsReadiness(normalizedRoomId, 'sync_pending', reason, null, generation);
        if (!isCurrent(generation)) {
            return null;
        }
        try {
            const result = await ensureReady(normalizedRoomId, reason);
            if (!isCurrent(generation)) {
                return null;
            }
            if (result.outcome === 'refused') {
                setRoomMlsReadiness(normalizedRoomId, 'access_lost', reason, result, generation);
                return result;
            }
            setRoomMlsReadiness(normalizedRoomId, 'ready', reason, null, generation);
            return result;
        } catch (error) {
            const readinessError = resolveErrorCode(error) === ROOM_MLS_IDENTITY_NOT_READY_CODE
                ? createEncryptedRoomSyncPendingError(normalizedRoomId, error)
                : error;
            setRoomMlsReadiness(
                normalizedRoomId,
                classifyRoomMlsReadinessError(readinessError),
                reason,
                readinessError,
                generation
            );
            throw readinessError;
        }
    }

    return Object.freeze({
        classifyError: classifyRoomMlsReadinessError,
        ensureRoomMlsReady,
        setRoomMlsReadiness
    });
}

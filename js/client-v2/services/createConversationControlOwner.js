import { EMPTY_MESSAGE_LIST, isMessageList, findMessage, messageListRows } from '../core/appStore/messagesReducer.js';
import { assertEndPendingPrivateRoomInviteRequest, assertPrivateRoomPendingInvitePageRequest } from '../../../shared/chatDtoContract.mjs';
import { conversationRemoteRefusal, isLocalHistoryConversation } from '../core/appStore/conversationsReducer.js';
import { isSequenceIdText } from '../../../shared/idFamilyContract.mjs';
import { createForbiddenRoomDTOFieldSet } from '../../../shared/roomDtoForbiddenFields.mjs';
import { assertPendingPrivateRoomInvitePageRequest } from '../../../shared/chatDtoContract.mjs';
import { normalizePrivateRoomReservationRequest } from '../../../shared/roomDtoContract.mjs';
import {
    createConversationRoomMlsReadinessPolicy,
    ROOM_MLS_LOCAL_STATE_LOST_CODE
} from './conversationCommandKernel.js';

const SOURCE = 'client-v2-conversation-control-owner';
const ATTACHMENT_UPLOAD_TIMEOUT_MS = 180000;
const UNSUPPORTED_ENCRYPTED_ROOM_AFFORDANCE_CODE = 'ENCRYPTED_ROOM_REQUIRES_MLS_ROOM_TRANSPORT';
const CONVERSATION_CONTROL_OPERATION_STALE_CODE = 'CONVERSATION_CONTROL_OPERATION_STALE';

const OWNED_METHODS = Object.freeze([
    'addReaction',
    'removeReaction',
    'searchUsers',
    'searchPrivateRoomAddCandidates',
    'listPendingPrivateRoomInvites',
    'endPendingPrivateRoomInvite',
    'listPrivateRoomPendingInvites',
    'joinPendingPrivateRoomInvite',
    'invitePrivateRoomMembers',

    'preparePrivateRoomPurge',
    'confirmPrivateRoomPurge',
    'getOnlineUsers',
    'uploadFileAttachment',
    'uploadFile',
    'sendTyping',
    'sendTypingIndicator',
    'requestHistory',
    'getMessageHistory',
    'editMessage',
    'deleteMessage',
    'deleteMessageForMe',
    'getChatPermissions',
    'votePoll',
    'getPollResults',
    'listMessageAttachments',
    'deleteFileAttachment',
    'requestLinkPreview'
]);

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function normalizeId(value) {
    const normalized = (value ?? '');
    return normalized || null;
}

function normalizePositiveIntegerId(value) {
    const normalized = normalizeId(value);
    if (!normalized || !/^\d+$/.test(normalized)) {
        return null;
    }
    const numeric = Number(normalized);
    return Number.isSafeInteger(numeric) && numeric >= 1 ? normalized : null;
}

const FORBIDDEN_ROOM_COMMAND_FIELDS = createForbiddenRoomDTOFieldSet();

function assertNoRoomCommandAliases(payload, operationName) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error(`[ClientV2] ${operationName} requires one object payload`);
    }
    const forbidden = Object.keys(payload).filter((key) => FORBIDDEN_ROOM_COMMAND_FIELDS.has(key));
    if (forbidden.length > 0) {
        throw new Error(`[ClientV2] ${operationName} rejects room command alias fields: ${forbidden.join(', ')}`);
    }
}

function normalizeText(value) {
    return String(value ?? '').trim();
}

function createUnsupportedEncryptedRoomAffordanceError(operation, roomId = null) {
    const normalizedRoomId = normalizeId(roomId);
    const error = new Error(`${UNSUPPORTED_ENCRYPTED_ROOM_AFFORDANCE_CODE}: ${operation} requires room conversation MLS transport`);
    error.code = UNSUPPORTED_ENCRYPTED_ROOM_AFFORDANCE_CODE;
    error.roomId = normalizedRoomId;
    return error;
}

function resolveOlderHistoryAnchorSequence(v2Rows, conversationPage) {
    let anchor = normalizePositiveIntegerId(conversationPage?.oldestGroupSequence);
    for (const row of Array.isArray(v2Rows) ? v2Rows : []) {
        const sequence = normalizePositiveIntegerId(row?.e2ee?.groupSequence);
        if (sequence !== null && (anchor === null || Number(sequence) < Number(anchor))) anchor = sequence;
    }
    return anchor;
}

function resolveUploadFileName(uploadData) {
    if (uploadData.filename) {
        return uploadData.filename;
    }
    if (uploadData.file?.name) {
        return uploadData.file.name;
    }
    return null;
}

function resolveUploadMimeType(uploadData) {
    if (uploadData.mimeType) {
        return uploadData.mimeType;
    }
    if (uploadData.file?.type) {
        return uploadData.file.type;
    }
    return null;
}

function resolveUploadSize(uploadData) {
    if (uploadData.size) {
        return uploadData.size;
    }
    if (uploadData.file?.size) {
        return uploadData.file.size;
    }
    return 0;
}

function resolveUploadMetadata(uploadData) {
    return {
        filename: resolveUploadFileName(uploadData),
        mimeType: resolveUploadMimeType(uploadData),
        size: resolveUploadSize(uploadData)
    };
}

function isFileLike(value) {
    return value &&
        typeof value === 'object' &&
        typeof value.name === 'string' &&
        typeof value.size === 'number' &&
        typeof value.type === 'string' &&
        typeof value.arrayBuffer === 'function';
}

function isBlobLike(value) {
    return value &&
        typeof value === 'object' &&
        typeof value.size === 'number' &&
        typeof value.type === 'string' &&
        typeof value.arrayBuffer === 'function';
}

function summarizeValue(value) {
    if (isMessageList(value)) return { type: 'message-list', length: value.length };
    if (value === null || value === undefined) {
        return value;
    }
    if (typeof value === 'string') {
        return value.length > 120 ? `${value.slice(0, 117)}...` : value;
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
        return value;
    }
    if (isFileLike(value)) {
        return {
            type: 'File',
            size: value.size || 0
        };
    }
    if (isBlobLike(value)) {
        return {
            type: 'Blob',
            size: value.size || 0
        };
    }
    if (Array.isArray(value)) {
        return {
            type: 'array',
            length: value.length,
            sample: value.slice(0, 4).map(summarizeValue)
        };
    }
    if (typeof value === 'object') {
        const properties = {};
        for (const key of Object.keys(value).slice(0, 10)) {
            properties[key] = summarizeValue(value[key]);
        }
        return {
            type: 'object',
            keys: Object.keys(value).slice(0, 20),
            properties
        };
    }
    if (typeof value === 'function') {
        return '[function]';
    }
    return String(value);
}

function normalizeError(error) {
    return {
        name: error?.name || 'Error',
        message: error?.message || String(error),
        code: normalizeId(error?.code)
    };
}

function createRoomMlsLocalStateLostReadError(roomId, cause) {
    const error = new Error(`[ClientV2] encrypted history read requires local room MLS state for roomId=${roomId}`);
    error.code = ROOM_MLS_LOCAL_STATE_LOST_CODE;
    error.roomId = roomId;
    error.cause = cause;
    return error;
}

function createConversationControlOperationStaleError(operation, cause) {
    const error = new Error(`[ClientV2] Conversation control operation became stale during ${operation}`, { cause });
    error.code = CONVERSATION_CONTROL_OPERATION_STALE_CODE;
    error.operation = operation;
    return error;
}

function hasTerminalRoomMlsLocalReadCause(error) {
    let current = error;
    while (current) {
        const code = normalizeId(current?.code);
        const message = String(current?.message || '');
        if (code === ROOM_MLS_LOCAL_STATE_LOST_CODE) {
            return true;
        }
        if (/\blocal room MLS state is lost\b/i.test(message)) {
            return true;
        }
        if (/\bMLS operation failed:\s*key not available,\s*invalid generation\b/i.test(message)) {
            return true;
        }
        current = current.cause;
    }
    return false;
}

function isRoomMlsConversation(conversation) {
    return conversation?.encryptionMode === 'mls_v2';
}

export function createConversationControlOwner(options = {}) {
    if (!options.store || typeof options.store.getState !== 'function') {
        throw new Error('[ClientV2] createConversationControlOwner requires store');
    }
    if (typeof options.store.dispatch !== 'function') {
        throw new Error('[ClientV2] createConversationControlOwner requires store.dispatch');
    }
    if (!options.commands || typeof options.commands !== 'object') {
        throw new Error('[ClientV2] createConversationControlOwner requires commands');
    }
    if (!options.socketGateway || typeof options.socketGateway.getState !== 'function') {
        throw new Error('[ClientV2] createConversationControlOwner requires socketGateway');
    }
    const store = options.store;
    const commands = options.commands;
    const socketGateway = options.socketGateway;
    let started = false;
    let lifecycleGeneration = 0;
    const ensureTextRoomMlsReadyForForeground = typeof options.ensureTextRoomMlsReadyForForeground === 'function'
        ? options.ensureTextRoomMlsReadyForForeground
        : null;
    if (!ensureTextRoomMlsReadyForForeground) {
        throw new Error('[ClientV2] createConversationControlOwner requires ensureTextRoomMlsReadyForForeground');
    }
    const diagnostics = {
        source: SOURCE,
        ready: false,
        installed: false,
        fileUploadClientReady: false,
        usersPresenceReady: false,
        typingReady: false,
        unsupportedEncryptedRoomAffordanceCode: UNSUPPORTED_ENCRYPTED_ROOM_AFFORDANCE_CODE,
        historyScrollReady: false,
        globalDropReady: false,
        installCount: 0,
        ownedMethods: [...OWNED_METHODS],
        installedTargets: [],
        commandSource: 'client-v2-kernel-command',
        lastAction: null,
        lastError: null,
        callCounts: Object.fromEntries(OWNED_METHODS.map((method) => [method, 0]))
    };
    function getState() {
        return store.getState();
    }

    function getRemoteGeneration() {
        return Number(getState()?.bootstrap?.remoteResetCount || 0);
    }

    function createOperationLease() {
        return Object.freeze({
            lifecycleGeneration,
            remoteGeneration: getRemoteGeneration()
        });
    }

    function isCurrentOperation(lease) {
        return Boolean(
            started
            && lease
            && lease.lifecycleGeneration === lifecycleGeneration
            && lease.remoteGeneration === getRemoteGeneration()
        );
    }

    function assertCurrentOperation(lease, operation, cause) {
        if (!isCurrentOperation(lease)) {
            throw createConversationControlOperationStaleError(operation, cause);
        }
    }

    function getRows(roomId) {
        return getState()?.messages?.byRoomId?.[String(roomId)] ?? EMPTY_MESSAGE_LIST;
    }

    function getConversation(roomId) {
        const normalizedRoomId = normalizeId(roomId);
        return normalizedRoomId
            ? getState()?.conversations?.byId?.[normalizedRoomId] || null
            : null;
    }

    const roomMlsReadiness = createConversationRoomMlsReadinessPolicy({
        store,
        getConversation,
        ensureTextRoomMlsReadyForForeground,
        source: SOURCE,
        getGeneration: createOperationLease,
        isCurrent: isCurrentOperation
    });

    function isVisibleCommandConnected() {
        const gatewayState = socketGateway.getState();
        return getState()?.session?.connectionStatus === 'connected' && gatewayState?.attached === true;
    }

    function recordAction(method, command, argsSummary, resultSummary = null, error = null) {
        diagnostics.callCounts[method] = Number(diagnostics.callCounts[method] || 0) + 1;
        diagnostics.lastAction = {
            source: SOURCE,
            method,
            command,
            commandSource: diagnostics.commandSource,
            at: new Date().toISOString(),
            args: argsSummary,
            result: resultSummary,
            error: error ? normalizeError(error) : null
        };
        diagnostics.lastError = error ? normalizeError(error) : null;
    }

    async function runOwned(
        method,
        command,
        payload,
        argsSummary,
        resultMapper = null,
        operationLease = createOperationLease()
    ) {
        assertCurrentOperation(operationLease, command);
        const commandFn = commands[command];
        if (typeof commandFn !== 'function') {
            throw new Error(`[ClientV2] Conversation control owner missing command: ${command}`);
        }
        try {
            const result = await commandFn(payload);
            assertCurrentOperation(operationLease, command);
            const mapped = typeof resultMapper === 'function' ? resultMapper(result) : result;
            recordAction(method, command, argsSummary, summarizeValue(mapped), null);
            return mapped;
        } catch (error) {
            assertCurrentOperation(operationLease, command, error);
            recordAction(method, command, argsSummary, null, error);
            throw error;
        }
    }

    async function setConversationTyping(payload = {}) {
        const accessRefusal = conversationRemoteRefusal(getConversation(payload.roomId ?? getState()?.conversations?.activeRoomId));
        if (accessRefusal) return accessRefusal;
        assertNoRoomCommandAliases(payload, 'Conversation control owner setConversationTyping');
        const roomId = normalizeId(payload.roomId);
        if (!roomId) {
            throw new Error('[ClientV2] Conversation control owner setConversationTyping requires roomId');
        }
        if (!isVisibleCommandConnected()) {
            const gatewayState = socketGateway.getState();
            console.debug('[ClientV2] setConversationTyping skipped: visible command disconnected', {
                connectionStatus: getState()?.session?.connectionStatus ?? null,
                gatewayAttached: gatewayState?.attached === true
            });
            return false;
        }
        const conversation = getConversation(roomId);
        if (isRoomMlsConversation(conversation) && conversation.mlsReadiness !== 'ready') {
            console.debug('[ClientV2] setConversationTyping skipped: room MLS not ready', {
                source: SOURCE,
                roomId,
                mlsReadiness: conversation.mlsReadiness || null,
                reason: conversation.mlsReadinessReason || null,
                isTyping: payload.isTyping === true
            });
            return false;
        }
        await runOwned('setConversationTyping', 'setConversationTyping', {
            roomId,
            isTyping: payload.isTyping === true
        });
        return true;
    }

    async function loadHistory(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner loadHistory');
        const requestedRoomId = normalizeId(payload.roomId);
        if (!requestedRoomId) {
            throw new Error('[ClientV2] Conversation control owner loadHistory requires roomId');
        }
        const operationLease = createOperationLease();
        assertCurrentOperation(operationLease, 'loadHistory');

        const normalizedAnchorMessageId = normalizeId(payload.anchorMessageId);
        const existingRows = getRows(requestedRoomId);
        const requestedAnchorSequence = normalizePositiveIntegerId(payload.anchorSequence);
        const anchorRow = normalizedAnchorMessageId
            ? findMessage(existingRows, normalizedAnchorMessageId)
            : null;
        const normalizedAnchorSequence = requestedAnchorSequence || normalizePositiveIntegerId(anchorRow?.e2ee?.groupSequence);
        const limit = Number(payload.limit || 50);
        const returnShape = payload.returnShape === 'array' ? 'array' : 'wrapped';
        const existingIds = new Set(messageListRows(existingRows).map((message) => normalizeId(message?.id)).filter(Boolean));

        try {
            const localHistory = isLocalHistoryConversation(getConversation(requestedRoomId));
            if (localHistory && payload.remote === true) return conversationRemoteRefusal(getConversation(requestedRoomId));
            const readiness = localHistory ? null : await roomMlsReadiness.ensureRoomMlsReady(requestedRoomId, 'request-history', {
                generation: operationLease
            });
            if (readiness?.outcome === 'refused') return readiness;
            assertCurrentOperation(operationLease, 'loadHistory readiness');
            const request = { roomId: requestedRoomId, limit, anchorSequence: normalizedAnchorSequence };
            const history = localHistory
                ? await options.loadLocalConversationHistory(request)
                : await runOwned('requestHistory', 'loadConversationHistory', {
                roomId: requestedRoomId,
                limit,
                anchorSequence: normalizedAnchorSequence
            }, summarizeValue({
                roomId: requestedRoomId,
                limit,
                anchorSequence: normalizedAnchorSequence
            }), null, operationLease);
            if (history?.outcome === 'refused' || history?.outcome === 'unavailable') return history;
            assertCurrentOperation(operationLease, 'loadHistory command');
        } catch (error) {
            assertCurrentOperation(operationLease, 'loadHistory', error);
            if (isRoomMlsConversation(getConversation(requestedRoomId)) && hasTerminalRoomMlsLocalReadCause(error)) {
                const wrapped = createRoomMlsLocalStateLostReadError(requestedRoomId, error);
                roomMlsReadiness.setRoomMlsReadiness(
                    requestedRoomId,
                    'local_state_lost',
                    'request-history',
                    wrapped,
                    operationLease
                );
                throw wrapped;
            }
            throw error;
        }

        assertCurrentOperation(operationLease, 'loadHistory result');
        const rows = messageListRows(getRows(requestedRoomId));
        const loadedRows = rows.filter((message) => {
            const messageId = normalizeId(message?.id);
            return messageId && !existingIds.has(messageId);
        });
        const messages = normalizedAnchorSequence
            ? loadedRows
            : (loadedRows.length > 0 ? loadedRows : rows);
        return returnShape === 'array'
            ? messages
            : {
                messages,
                source: SOURCE,
                roomId: requestedRoomId
            };
    }

    function fetchOlderWithV2(payload = {}) {
        const requestedRoom = normalizeId(payload.roomId);
        const limit = Number(payload.limit || 50);
        const v2Rows = requestedRoom ? messageListRows(getRows(requestedRoom)) : [];
        const conversationPage = getState()?.conversations?.byId?.[requestedRoom]?.page || null;
        const anchorSequence = resolveOlderHistoryAnchorSequence(v2Rows, conversationPage);
        if (!requestedRoom || !anchorSequence) {
            return null;
        }
        if (conversationPage?.hasMoreBefore === false) {
            return null;
        }
        return loadOlderAcrossMutationOnlyPages({ roomId: requestedRoom, limit, anchorSequence });
    }

    async function loadOlderAcrossMutationOnlyPages({ roomId, limit, anchorSequence }) {
        let anchor = anchorSequence;
        while (true) {
            const result = await loadHistory({ roomId, limit, anchorSequence: anchor, returnShape: 'wrapped' });
            if (result?.outcome === 'refused' || !Array.isArray(result?.messages) || result.messages.length > 0) return result;
            const page = getState()?.conversations?.byId?.[roomId]?.page || null;
            const next = normalizePositiveIntegerId(page?.oldestGroupSequence);
            if (page?.hasMoreBefore !== true || next === null || Number(next) >= Number(anchor)) return result;
            anchor = next;
        }
    }

    async function addReaction(payload = {}) {
        const accessRefusal = conversationRemoteRefusal(getConversation(payload.roomId ?? getState()?.conversations?.activeRoomId));
        if (accessRefusal) return accessRefusal;
        assertNoRoomCommandAliases(payload, 'Conversation control owner addReaction');
        const roomId = normalizeId(payload.roomId);
        const messageId = normalizeId(payload.messageId);
        const reaction = payload.reaction;
        if (!roomId || !messageId) {
            throw new Error('[ClientV2] Conversation control owner addReaction requires roomId and messageId');
        }
        if (!isSequenceIdText(messageId)) {
            return Object.freeze({ outcome: 'refused', code: 'CHAT_REACTION_TARGET_NOT_REACTABLE', message: "This message can't be reacted to.", source: SOURCE });
        }
        return await runOwned('addReaction', 'addReaction', {
            roomId,
            messageId,
            reaction
        }, summarizeValue({ roomId, messageId, reaction }));
    }

    async function removeReaction(payload = {}) {
        const accessRefusal = conversationRemoteRefusal(getConversation(payload.roomId ?? getState()?.conversations?.activeRoomId));
        if (accessRefusal) return accessRefusal;
        assertNoRoomCommandAliases(payload, 'Conversation control owner removeReaction');
        const roomId = normalizeId(payload.roomId);
        const messageId = normalizeId(payload.messageId);
        const reaction = payload.reaction;
        if (!roomId || !messageId) {
            throw new Error('[ClientV2] Conversation control owner removeReaction requires roomId and messageId');
        }
        if (!isSequenceIdText(messageId)) {
            return Object.freeze({ outcome: 'refused', code: 'CHAT_REACTION_TARGET_NOT_REACTABLE', message: "This message can't be reacted to.", source: SOURCE });
        }
        return await runOwned('removeReaction', 'removeReaction', {
            roomId,
            messageId,
            reaction
        }, summarizeValue({ roomId, messageId, reaction }));
    }

    async function searchUsers(query, limit = 10) {
        return await runOwned('searchUsers', 'searchUsers', {
            query: normalizeText(query),
            limit: Number(limit || 10)
        }, summarizeValue({ query, limit }));
    }

    async function searchPrivateRoomAddCandidates(payload = {}) {
        const roomId = normalizeId(payload.roomId);
        const query = normalizeText(payload.query);
        if (!roomId || !query) {
            throw new Error('[ClientV2] Conversation control owner searchPrivateRoomAddCandidates requires roomId and query');
        }
        return await runOwned('searchPrivateRoomAddCandidates', 'searchPrivateRoomAddCandidates', {
            roomId,
            query,
            limit: Number(payload.limit || 10)
        }, summarizeValue({ roomId, query, limit: payload.limit }));
    }

    async function endPendingPrivateRoomInvite(payload) {
        const request = assertEndPendingPrivateRoomInviteRequest(payload);
        return await runOwned('endPendingPrivateRoomInvite', 'endPendingPrivateRoomInvite', request, summarizeValue(request));
    }
    async function listPrivateRoomPendingInvites(payload) {
        const request = assertPrivateRoomPendingInvitePageRequest(payload);
        return await runOwned('listPrivateRoomPendingInvites', 'listPrivateRoomPendingInvites', request, summarizeValue(request));
    }

    async function listPendingPrivateRoomInvites(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner listPendingPrivateRoomInvites');
        const pageRequest = assertPendingPrivateRoomInvitePageRequest(
            payload,
            '[ClientV2] conversation control owner pending invite page request'
        );
        return await runOwned(
            'listPendingPrivateRoomInvites',
            'listPendingPrivateRoomInvites',
            pageRequest,
            summarizeValue(pageRequest)
        );
    }

    async function joinPendingPrivateRoomInvite(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner joinPendingPrivateRoomInvite');
        const roomId = normalizeId(payload.roomId);
        const authorizationId = normalizeId(payload.authorizationId);
        if (!roomId || !authorizationId) {
            throw new Error('[ClientV2] Conversation control owner joinPendingPrivateRoomInvite requires roomId and authorizationId');
        }
        return await runOwned('joinPendingPrivateRoomInvite', 'joinPendingPrivateRoomInvite', {
            roomId,
            authorizationId
        }, summarizeValue({ roomId, authorizationId }));
    }

    async function getOnlineUsers(options = {}) {
        const payload = options && typeof options === 'object'
            ? options
            : {};
        return await runOwned('getOnlineUsers', 'getOnlineUsers', {
            onlineOnly: payload.onlineOnly === true,
            limit: Number(payload.limit || 50),
            offset: Number(payload.offset || 0)
        }, summarizeValue(payload), (users) => Array.isArray(users) ? users : []);
    }

    async function editMessage(payload = {}) {
        const accessRefusal = conversationRemoteRefusal(getConversation(payload.roomId ?? getState()?.conversations?.activeRoomId));
        if (accessRefusal) return accessRefusal;
        assertNoRoomCommandAliases(payload, 'Conversation control owner editMessage');
        const roomId = normalizeId(payload.roomId);
        const normalizedMessageId = normalizeId(payload.messageId);
        if (!roomId || !normalizedMessageId) {
            throw new Error('[ClientV2] Conversation control owner editMessage requires roomId and messageId');
        }
        const text = normalizeText(payload.text);
        return await runOwned('editMessage', 'editMessage', {
            roomId,
            messageId: normalizedMessageId,
            text,
            metadata: payload.metadata && typeof payload.metadata === 'object' ? payload.metadata : {}
        }, summarizeValue({ roomId, messageId: normalizedMessageId, text: payload.text }));
    }

    async function deleteMessage(payload = {}) {
        const accessRefusal = conversationRemoteRefusal(getConversation(payload.roomId ?? getState()?.conversations?.activeRoomId));
        if (accessRefusal) return accessRefusal;
        assertNoRoomCommandAliases(payload, 'Conversation control owner deleteMessage');
        const roomId = normalizeId(payload.roomId);
        const normalizedMessageId = normalizeId(payload.messageId);
        if (!roomId || !normalizedMessageId) {
            throw new Error('[ClientV2] Conversation control owner deleteMessage requires roomId and messageId');
        }
        return await runOwned('deleteMessage', 'deleteMessage', {
            roomId,
            messageId: normalizedMessageId
        }, summarizeValue({ roomId, messageId: normalizedMessageId }));
    }

    async function deleteMessageForMe(payload = {}) {
        const accessRefusal = conversationRemoteRefusal(getConversation(payload.roomId ?? getState()?.conversations?.activeRoomId));
        if (accessRefusal) return accessRefusal;
        assertNoRoomCommandAliases(payload, 'Conversation control owner deleteMessageForMe');
        const roomId = normalizeId(payload.roomId);
        const normalizedMessageId = normalizeId(payload.messageId);
        if (!roomId || !normalizedMessageId) {
            throw new Error('[ClientV2] Conversation control owner deleteMessageForMe requires roomId and messageId');
        }
        return await runOwned('deleteMessageForMe', 'deleteMessageForMe', {
            roomId,
            messageId: normalizedMessageId
        }, summarizeValue({ roomId, messageId: normalizedMessageId }));
    }

    async function getChatPermissions(payload = {}) {
        const accessRefusal = conversationRemoteRefusal(getConversation(payload.roomId ?? getState()?.conversations?.activeRoomId));
        if (accessRefusal) return accessRefusal;
        assertNoRoomCommandAliases(payload, 'Conversation control owner getChatPermissions');
        const roomId = normalizeId(payload.roomId);
        if (!roomId) {
            throw new Error('[ClientV2] Conversation control owner getChatPermissions requires roomId');
        }
        return await runOwned('getChatPermissions', 'getChatPermissions', {
            roomId
        }, summarizeValue({ roomId }));
    }

    async function listMessageAttachments(payload = {}) {
        const accessRefusal = conversationRemoteRefusal(getConversation(payload.roomId ?? getState()?.conversations?.activeRoomId));
        if (accessRefusal) return accessRefusal;
        assertNoRoomCommandAliases(payload, 'Conversation control owner listMessageAttachments');
        const roomId = normalizeId(payload.roomId);
        throw createUnsupportedEncryptedRoomAffordanceError('listMessageAttachments', roomId);
    }

    async function deleteFileAttachment(payload = {}) {
        const accessRefusal = conversationRemoteRefusal(getConversation(payload.roomId ?? getState()?.conversations?.activeRoomId));
        if (accessRefusal) return accessRefusal;
        assertNoRoomCommandAliases(payload, 'Conversation control owner deleteFileAttachment');
        return await runOwned('deleteFileAttachment', 'deleteFileAttachment', {
            roomId: normalizeId(payload.roomId),
            messageId: normalizeId(payload.messageId),
            fileId: normalizeId(payload.fileId)
        }, summarizeValue(payload));
    }

    async function requestLinkPreview(payload = {}) {
        const accessRefusal = conversationRemoteRefusal(getConversation(payload.roomId ?? getState()?.conversations?.activeRoomId));
        if (accessRefusal) return accessRefusal;
        assertNoRoomCommandAliases(payload, 'Conversation control owner requestLinkPreview');
        const roomId = normalizeId(payload.roomId);
        throw createUnsupportedEncryptedRoomAffordanceError('requestLinkPreview', roomId);
    }

    async function votePoll(options = {}) {
        const accessRefusal = conversationRemoteRefusal(getConversation(options.roomId ?? getState()?.conversations?.activeRoomId));
        if (accessRefusal) return accessRefusal;
        assertNoRoomCommandAliases(options, 'Conversation control owner votePoll');
        const roomId = normalizeId(options.roomId);
        const messageId = normalizeId(options.messageId);
        const optionIndex = Number(options.optionIndex);
        if (!roomId || !messageId || !Number.isInteger(optionIndex)) {
            throw new Error('[ClientV2] Conversation control owner votePoll requires roomId, messageId, and integer optionIndex');
        }
        const operationLease = createOperationLease();
        assertCurrentOperation(operationLease, 'votePoll');
        const commandPayload = { roomId, messageId, optionIndex };
        const conversation = getConversation(roomId);
        const roomUsesMls = isRoomMlsConversation(conversation);
        try {
            const result = await runOwned(
                'votePoll',
                'votePoll',
                commandPayload,
                summarizeValue(commandPayload),
                null,
                operationLease
            );
            if (result?.outcome === 'refused' || result?.status === 'queued' || result?.status === 'indeterminate') return result;
            assertCurrentOperation(operationLease, 'votePoll command');
            if (roomUsesMls) {
                roomMlsReadiness.setRoomMlsReadiness(
                    roomId,
                    'ready',
                    'vote-poll',
                    null,
                    operationLease
                );
            }
            return {
                success: true,
                source: SOURCE,
                roomId,
                data: result
            };
        } catch (error) {
            throw error;
        }
    }

    async function getPollResults(options = {}) {
        const accessRefusal = conversationRemoteRefusal(getConversation(options.roomId ?? getState()?.conversations?.activeRoomId));
        if (accessRefusal) return accessRefusal;
        assertNoRoomCommandAliases(options, 'Conversation control owner getPollResults');
        const requestedRoomId = normalizeId(options.roomId);
        throw createUnsupportedEncryptedRoomAffordanceError('getPollResults', requestedRoomId);
    }

    async function uploadFile(uploadData = {}) {
        const accessRefusal = conversationRemoteRefusal(getConversation(uploadData.roomId ?? getState()?.conversations?.activeRoomId));
        if (accessRefusal) return accessRefusal;
        assertNoRoomCommandAliases(uploadData, 'Conversation control owner uploadFile');
        const roomId = normalizeId(uploadData.roomId);
        const messageId = normalizeId(uploadData.messageId);
        if (!roomId) {
            throw new Error('[ClientV2] Conversation control owner uploadFile requires roomId');
        }
        const uploadMetadata = resolveUploadMetadata(uploadData);

        const result = await runOwned('uploadFile', 'uploadFileAttachment', {
            roomId,
            messageId,
            operationId: uploadData.operationId,
            kind: normalizeText(uploadData.kind),
            file: uploadData.file,
            filename: uploadMetadata.filename,
            mimeType: uploadMetadata.mimeType,
            size: uploadMetadata.size,
            signal: uploadData.signal,
            onCommitStart: uploadData.onCommitStart,
            timeoutMs: Number(uploadData.timeoutMs || ATTACHMENT_UPLOAD_TIMEOUT_MS)
        }, summarizeValue({
            roomId,
            messageId,
            size: uploadMetadata.size
        }));
        if (result?.outcome === 'refused' || result?.status === 'queued' || result?.status === 'indeterminate') return result;

        return {
            success: true,
            source: SOURCE,
            ...result
        };
    }

    async function createForumRoom(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner createForumRoom');
        return await runOwned('createForumRoom', 'createForumRoom', {
            name: normalizeText(payload.name),
            maxFileSize: payload.maxFileSize
        }, summarizeValue(payload));
    }

    async function reservePrivateConversation(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner reservePrivateConversation');
        const request = normalizePrivateRoomReservationRequest(
            payload,
            '[ClientV2] conversation control owner reservePrivateConversation request'
        );
        return await runOwned(
            'reservePrivateConversation',
            'reservePrivateConversation',
            request,
            summarizeValue(request)
        );
    }

    async function createReservedRoomAdmissionAuthorizationChallenges(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner createReservedRoomAdmissionAuthorizationChallenges');
        return await runOwned(
            'createReservedRoomAdmissionAuthorizationChallenges',
            'createReservedRoomAdmissionAuthorizationChallenges',
            {
                roomId: normalizeId(payload.roomId),
                ownerUserId: normalizeId(payload.ownerUserId),
                reserveOperationId: normalizeId(payload.reserveOperationId),
                expectedMlsGroupId: normalizeId(payload.expectedMlsGroupId),
                ownerDeviceId: normalizeId(payload.ownerDeviceId),
                expectedReservations: Array.isArray(payload.expectedReservations)
                    ? payload.expectedReservations.map((entry) => ({ ...entry }))
                    : payload.expectedReservations
            },
            summarizeValue(payload)
        );
    }

    async function storeReservedRoomAdmissionAuthorizations(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner storeReservedRoomAdmissionAuthorizations');
        return await runOwned(
            'storeReservedRoomAdmissionAuthorizations',
            'storeReservedRoomAdmissionAuthorizations',
            {
                roomId: normalizeId(payload.roomId),
                reserveOperationId: normalizeId(payload.reserveOperationId),
                authorizationOperationId: normalizeId(payload.authorizationOperationId),
                ownerDeviceId: normalizeId(payload.ownerDeviceId),
                signedRoomAdmissionAuthorizations: Array.isArray(payload.signedRoomAdmissionAuthorizations)
                    ? payload.signedRoomAdmissionAuthorizations.map((entry) => ({ ...entry }))
                    : payload.signedRoomAdmissionAuthorizations
            },
            summarizeValue(payload)
        );
    }

    async function createPrivateRoomAdmissionAuthorizationChallenges(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner createPrivateRoomAdmissionAuthorizationChallenges');
        return await runOwned(
            'createPrivateRoomAdmissionAuthorizationChallenges',
            'createPrivateRoomAdmissionAuthorizationChallenges',
            {
                roomId: normalizeId(payload.roomId),
                ownerDeviceId: normalizeId(payload.ownerDeviceId),
                expectedMlsGroupId: normalizeId(payload.expectedMlsGroupId),
                targetUserIds: Array.isArray(payload.targetUserIds) ? [...payload.targetUserIds] : payload.targetUserIds
            },
            summarizeValue(payload)
        );
    }

    async function addPrivateRoomMember(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner addPrivateRoomMember');
        return await runOwned('addPrivateRoomMember', 'addPrivateRoomMember', {
            roomId: normalizeId(payload.roomId),
            ownerDeviceId: normalizeId(payload.ownerDeviceId),
            signedRoomAdmissionAuthorizations: Array.isArray(payload.signedRoomAdmissionAuthorizations)
                ? payload.signedRoomAdmissionAuthorizations.map((entry) => ({ ...entry }))
                : payload.signedRoomAdmissionAuthorizations
        }, summarizeValue(payload));
    }

    async function invitePrivateRoomMembers(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner invitePrivateRoomMembers');
        const roomId = normalizeId(payload.roomId);
        const targetUserIds = Array.isArray(payload.targetUserIds)
            ? payload.targetUserIds.map((userId) => normalizeId(userId)).filter(Boolean)
            : [];
        if (!roomId || targetUserIds.length === 0) {
            throw new Error('[ClientV2] Conversation control owner invitePrivateRoomMembers requires roomId and targetUserIds');
        }
        return await runOwned('invitePrivateRoomMembers', 'invitePrivateRoomMembers', {
            roomId,
            targetUserIds
        }, summarizeValue({ roomId, targetUserIds }));
    }

    async function removePrivateRoomMember(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner removePrivateRoomMember');
        return await runOwned('removePrivateRoomMember', 'removePrivateRoomMember', {
            roomId: normalizeId(payload.roomId),
            targetUserId: normalizeId(payload.targetUserId)
        }, summarizeValue(payload));
    }

    async function leavePrivateRoom(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner leavePrivateRoom');
        return await runOwned('leavePrivateRoom', 'leavePrivateRoom', {
            roomId: normalizeId(payload.roomId)
        }, summarizeValue(payload));
    }

    async function confirmPrivateRoomPurge(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner confirmPrivateRoomPurge');
        return await runOwned('confirmPrivateRoomPurge', 'confirmPrivateRoomPurge', {
            roomId: normalizeId(payload.roomId),
            purgeOperationId: normalizeId(payload.purgeOperationId),
            proof: payload.proof
        }, summarizeValue(payload));
    }

    async function preparePrivateRoomPurge(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner preparePrivateRoomPurge');
        return await runOwned('preparePrivateRoomPurge', 'preparePrivateRoomPurge', {
            roomId: normalizeId(payload.roomId)
        }, summarizeValue(payload));
    }

    async function getForumSnapshot(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner getForumSnapshot');
        return await runOwned('getForumSnapshot', 'getForumSnapshot', {
            roomId: normalizeId(payload.roomId)
        }, summarizeValue(payload));
    }

    async function createForumBoard(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner createForumBoard');
        return await runOwned('createForumBoard', 'createForumBoard', {
            roomId: normalizeId(payload.roomId),
            name: normalizeText(payload.name),
            description: payload.description ?? null,
            sortOrder: payload.sortOrder
        }, summarizeValue(payload));
    }

    async function updateForumBoard(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner updateForumBoard');
        return await runOwned('updateForumBoard', 'updateForumBoard', {
            roomId: normalizeId(payload.roomId),
            boardId: normalizeId(payload.boardId),
            name: payload.name === undefined ? undefined : normalizeText(payload.name),
            description: payload.description,
            sortOrder: payload.sortOrder
        }, summarizeValue(payload));
    }

    async function deleteForumBoard(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner deleteForumBoard');
        return await runOwned('deleteForumBoard', 'deleteForumBoard', {
            roomId: normalizeId(payload.roomId),
            boardId: normalizeId(payload.boardId)
        }, summarizeValue(payload));
    }

    async function createForumThread(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner createForumThread');
        return await runOwned('createForumThread', 'createForumThread', {
            roomId: normalizeId(payload.roomId),
            boardId: normalizeId(payload.boardId),
            title: normalizeText(payload.title),
            message: normalizeText(payload.message),
            metadata: payload.metadata && typeof payload.metadata === 'object' ? payload.metadata : {}
        }, summarizeValue(payload));
    }

    async function updateForumThread(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner updateForumThread');
        return await runOwned('updateForumThread', 'updateForumThread', {
            roomId: normalizeId(payload.roomId),
            threadId: normalizeId(payload.threadId),
            title: payload.title === undefined ? undefined : normalizeText(payload.title),
            pinned: payload.pinned,
            locked: payload.locked
        }, summarizeValue(payload));
    }

    async function deleteForumThread(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner deleteForumThread');
        return await runOwned('deleteForumThread', 'deleteForumThread', {
            roomId: normalizeId(payload.roomId),
            threadId: normalizeId(payload.threadId)
        }, summarizeValue(payload));
    }

    async function deleteForumMessage(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner deleteForumMessage');
        return await runOwned('deleteForumMessage', 'deleteForumMessage', {
            roomId: normalizeId(payload.roomId),
            messageId: normalizeId(payload.messageId)
        }, summarizeValue(payload));
    }

    async function getForumThreadSnapshot(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner getForumThreadSnapshot');
        return await runOwned('getForumThreadSnapshot', 'getForumThreadSnapshot', {
            roomId: normalizeId(payload.roomId),
            threadId: normalizeId(payload.threadId),
            limit: payload.limit
        }, summarizeValue(payload));
    }

    async function loadForumThreadHistory(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner loadForumThreadHistory');
        const requestPage = payload.page;
        return await runOwned('loadForumThreadHistory', 'loadForumThreadHistory', {
            roomId: normalizeId(payload.roomId),
            threadId: normalizeId(payload.threadId),
            page: requestPage && typeof requestPage === 'object' && !Array.isArray(requestPage)
                ? {
                    direction: requestPage.direction,
                    anchorMessageId: normalizeId(requestPage.anchorMessageId)
                }
                : null,
            limit: payload.limit
        }, summarizeValue(payload));
    }

    async function createForumReply(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner createForumReply');
        return await runOwned('createForumReply', 'createForumReply', {
            roomId: normalizeId(payload.roomId),
            threadId: normalizeId(payload.threadId),
            message: normalizeText(payload.message),
            replyToId: normalizeId(payload.replyToId),
            metadata: payload.metadata && typeof payload.metadata === 'object' ? payload.metadata : {}
        }, summarizeValue(payload));
    }

    async function createForumPollReply(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner createForumPollReply');
        return await runOwned('createForumPollReply', 'createForumPollReply', {
            roomId: normalizeId(payload.roomId),
            threadId: normalizeId(payload.threadId),
            question: normalizeText(payload.question),
            options: Array.isArray(payload.options) ? payload.options : [],
            multiChoice: payload.multiChoice === true,
            anonymous: payload.anonymous === true,
            hiddenResults: payload.hiddenResults === true,
            timeLimitHours: payload.timeLimitHours
        }, summarizeValue(payload));
    }

    async function markForumThreadRead(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner markForumThreadRead');
        return await runOwned('markForumThreadRead', 'markForumThreadRead', {
            roomId: normalizeId(payload.roomId),
            threadId: normalizeId(payload.threadId),
            lastReadMessageId: normalizeId(payload.lastReadMessageId)
        }, summarizeValue(payload));
    }

    async function getForumUnreadCounts(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation control owner getForumUnreadCounts');
        return await runOwned('getForumUnreadCounts', 'getForumUnreadCounts', {
            roomId: normalizeId(payload.roomId)
        }, summarizeValue(payload));
    }

    function refreshInstalledTargets() {
        const labels = OWNED_METHODS.map((methodName) => `api.${methodName}`);
        diagnostics.installedTargets = Array.from(new Set(labels));
        diagnostics.installed = true;
        diagnostics.fileUploadClientReady = true;
        diagnostics.typingReady = true;
        diagnostics.unsupportedEncryptedRoomAffordanceCode = UNSUPPORTED_ENCRYPTED_ROOM_AFFORDANCE_CODE;
        diagnostics.historyScrollReady = true;
        diagnostics.globalDropReady = diagnostics.fileUploadClientReady === true;
        diagnostics.usersPresenceReady = true;
        diagnostics.ready = true;
    }

    function install() {
        if (diagnostics.installed !== true) {
            diagnostics.installCount += 1;
        }
        refreshInstalledTargets();
        return diagnostics.ready;
    }

    function start() {
        if (started) {
            return;
        }
        lifecycleGeneration += 1;
        started = true;
        install();
    }

    function stop() {
        if (!started) {
            return;
        }
        started = false;
        lifecycleGeneration += 1;
        diagnostics.installed = false;
        diagnostics.ready = false;
    }

    const api = Object.freeze({
        start,
        stop,
        install,
        setConversationTyping,
        sendTypingIndicator(payload = {}) {
            return setConversationTyping(payload);
        },
        loadHistory,
        getMessageHistory(payload = {}) {
            return loadHistory({
                ...payload,
                returnShape: 'array'
            });
        },
        requestHistory(payload = {}) {
            return loadHistory({
                ...payload,
                returnShape: 'wrapped'
            });
        },
        fetchOlderWithV2,
        addReaction,
        removeReaction,
        searchUsers,
        searchPrivateRoomAddCandidates,
        listPendingPrivateRoomInvites,
        endPendingPrivateRoomInvite,
        listPrivateRoomPendingInvites,
        joinPendingPrivateRoomInvite,

        getOnlineUsers,
        editMessage,
        deleteMessage,
        deleteMessageForMe,
        getChatPermissions,
        votePoll,
        getPollResults,
        uploadFile,
        uploadFileAttachment(uploadData = {}) {
            return uploadFile(uploadData);
        },
        listMessageAttachments,
        deleteFileAttachment,
        requestLinkPreview,
        createForumRoom,
        reservePrivateConversation,
        createReservedRoomAdmissionAuthorizationChallenges,
        storeReservedRoomAdmissionAuthorizations,
        createPrivateRoomAdmissionAuthorizationChallenges,
        addPrivateRoomMember,
        invitePrivateRoomMembers,
        removePrivateRoomMember,
        leavePrivateRoom,

        preparePrivateRoomPurge,
        confirmPrivateRoomPurge,

        getForumSnapshot,
        createForumBoard,
        updateForumBoard,
        deleteForumBoard,
        createForumThread,
        updateForumThread,
        deleteForumThread,
        deleteForumMessage,
        getForumThreadSnapshot,
        loadForumThreadHistory,
        createForumReply,
        createForumPollReply,
        markForumThreadRead,
        getForumUnreadCounts,
        getDiagnostics() {
            if (diagnostics.installed) {
                refreshInstalledTargets();
            }
            return clone(diagnostics);
        }
    });

    start();
    return api;
}

import { EMPTY_MESSAGE_LIST, isMessageList, messageListRows, messageListLength } from '../core/appStore/messagesReducer.js';
import { workerLossLogLevel, isExpectedPreconditionError } from '../shared/preconditionErrorCodes.js';
import { conversationRemoteRefusal, isLocalHistoryConversation, conversationRemovedByAdmin, conversationClassificationRefused } from '../core/appStore/conversationsReducer.js';
import { createForbiddenRoomDTOFieldSet } from '../../../shared/roomDtoForbiddenFields.mjs';
import {
    ROOM_MLS_SYNC_PENDING_CODE,
    createConversationRoomMlsReadinessPolicy,
    isTerminalRoomMlsReadinessError
} from './conversationCommandKernel.js';

import { CONVERSATION_ACCESS_DENIED_CODE, roomMlsStateAvailable } from '../../../shared/e2eeDeliveryContract.mjs';

const SOURCE = 'client-v2-conversation-navigation-owner';
const CONVERSATION_SNAPSHOT_TIMEOUT_MS = 60000;
const ROOMS_LIST_RENDERED_EVENT = 'speakeasy:rooms-list-rendered';
const TEXT_ROOM_MLS_READY_EVENT = 'client-v2-text-room-mls-ready';
const TEXT_ROOM_MLS_REBUILDING_EVENT = 'client-v2-text-room-mls-rebuilding';
const REOPENED_READINESS_STATUSES = new Set(['local_state_lost', 'reset_required']);
const READ_TARGET_STALE_CODE = 'E2EE_READ_TARGET_STALE';

const OWNED_METHODS = Object.freeze([
    'joinTextRoom',
    'updateActiveRoom',
    'markAsRead',
    'getUnreadCounts',
    'joinRoomConversationSilently',
    'incUnread',
    'setUnread',
    'updateUnreadBadge',
    'setMentionFlag',
    'clearMentionFlag',
    'getMentionMessageId'
]);

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function normalizeId(value) {
    const normalized = (value ?? '');
    return normalized || null;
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
    const normalized = String(value ?? '').trim();
    return normalized || null;
}

function resolveShellConversationTitle(options) {
    const roomName = normalizeText(options.roomName);
    if (roomName) {
        return roomName;
    }

    const title = normalizeText(options.title);
    if (title) {
        return title;
    }

    return 'Conversation';
}

function resolveShellGateway(chatUI) {
    if (chatUI.gateway) {
        return chatUI.gateway;
    }
    return null;
}

function getRuntimeChatServices(runtimeObject) {
    return runtimeObject.chatServices || null;
}

function resolveShouldWaitForUnreadAnchor(firstUnreadBeforeOpen, unreadBeforeOpen, options) {
    if (Boolean(firstUnreadBeforeOpen)) {
        return true;
    }
    if (unreadBeforeOpen > 0) {
        return true;
    }
    return options.openedFromUnreadBadge === true;
}

function isRoomMlsConversation(conversation) {
    return conversation?.encryptionMode === 'mls_v2';
}

function compareMessageIds(left, right) {
    const normalizedLeft = normalizeId(left);
    const normalizedRight = normalizeId(right);
    if (!normalizedLeft && !normalizedRight) {
        return 0;
    }
    if (!normalizedLeft) {
        return -1;
    }
    if (!normalizedRight) {
        return 1;
    }
    try {
        const leftBigInt = BigInt(normalizedLeft);
        const rightBigInt = BigInt(normalizedRight);
        return leftBigInt === rightBigInt ? 0 : (leftBigInt > rightBigInt ? 1 : -1);
    } catch (_error) {
        return normalizedLeft.localeCompare(normalizedRight, undefined, {
            numeric: true,
            sensitivity: 'base'
        });
    }
}

function normalizeError(error) {
    return {
        name: error?.name || 'Error',
        message: error?.message || String(error),
        code: resolveErrorCode(error)
    };
}

function createOwnerFlowAggregateError(message, errors) {
    const filteredErrors = errors.filter(Boolean);
    if (filteredErrors.length === 1) {
        return filteredErrors[0];
    }
    return new AggregateError(filteredErrors, message);
}

function resolveErrorCode(error) {
    let current = error;
    while (current) {
        const code = normalizeText(current?.code);
        if (code) {
            return code;
        }
        current = current.cause;
    }
    return '';
}

function validateBrowserRuntime(browserRuntime) {
    const requiredMethods = [
        'getElementById',
        'querySelector',
        'querySelectorAll',
        'waitForNextFrame',
        'scheduleTimeout',
        'clearScheduledTimeout',
        'getComputedStyle',
        'escapeCssIdentifier',
        'addEventListener',
        'removeEventListener'
    ];
    if (!browserRuntime || typeof browserRuntime !== 'object') {
        throw new Error('[ClientV2] createConversationNavigationOwner requires browserRuntime');
    }
    for (const methodName of requiredMethods) {
        if (typeof browserRuntime[methodName] !== 'function') {
            throw new Error(`[ClientV2] createConversationNavigationOwner browserRuntime requires ${methodName}()`);
        }
    }
}


function summarize(value) {
    if (isMessageList(value)) return { type: 'message-list', length: value.length };
    if (value === null || value === undefined) {
        return value;
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return value;
    }
    if (Array.isArray(value)) {
        return {
            type: 'array',
            length: value.length,
            sample: value.slice(0, 5).map(summarize)
        };
    }
    if (typeof value === 'object') {
        const keys = Object.keys(value);
        const properties = {};
        for (const key of keys.slice(0, 8)) {
            properties[key] = summarize(value[key]);
        }
        return {
            type: 'object',
            keys: keys.slice(0, 20),
            properties
        };
    }
    return String(value);
}

export function createConversationNavigationOwner(options = {}) {
    if (!options.store || typeof options.store.getState !== 'function') {
        throw new Error('[ClientV2] createConversationNavigationOwner requires store');
    }
    if (!options.commands || typeof options.commands !== 'object') {
        throw new Error('[ClientV2] createConversationNavigationOwner requires commands');
    }

    const runtimeObject = options.runtimeObject;
    if (!runtimeObject || typeof runtimeObject !== 'object') {
        throw new Error('[ClientV2] createConversationNavigationOwner requires runtimeObject');
    }
    const browserRuntime = options.browserRuntime;
    validateBrowserRuntime(browserRuntime);
    const store = options.store;
    const commands = options.commands;
    const activateChatTab = options.activateChatTab;
    if (typeof activateChatTab !== 'function') {
        throw new Error('[ClientV2] createConversationNavigationOwner requires activateChatTab');
    }
    const assertConversationAccess = options.assertConversationAccess;
    if (typeof assertConversationAccess !== 'function') {
        throw new Error('[ClientV2] createConversationNavigationOwner requires assertConversationAccess');
    }
    const prepareConversationOpen = options.prepareConversationOpen;
    if (typeof prepareConversationOpen !== 'function') {
        throw new Error('[ClientV2] createConversationNavigationOwner requires prepareConversationOpen');
    }
    const prepareLocalConversationOpen = options.prepareLocalConversationOpen;
    if (typeof prepareLocalConversationOpen !== 'function') {
        throw new Error('[ClientV2] createConversationNavigationOwner requires prepareLocalConversationOpen');
    }
    const loadConversationSnapshot = options.loadConversationSnapshot;
    if (typeof loadConversationSnapshot !== 'function') {
        throw new Error('[ClientV2] createConversationNavigationOwner requires loadConversationSnapshot');
    }
    const ensureTextRoomMlsReadyForForeground = typeof options.ensureTextRoomMlsReadyForForeground === 'function'
        ? options.ensureTextRoomMlsReadyForForeground
        : null;
    if (!ensureTextRoomMlsReadyForForeground) {
        throw new Error('[ClientV2] createConversationNavigationOwner requires ensureTextRoomMlsReadyForForeground');
    }
    const pendingOpenAnchorState = options.pendingOpenAnchorState;
    if (
        !pendingOpenAnchorState
        || pendingOpenAnchorState.source !== 'client-v2-pending-room-open-anchor-state'
        || typeof pendingOpenAnchorState.setAnchor !== 'function'
        || typeof pendingOpenAnchorState.getSnapshot !== 'function'
        || typeof pendingOpenAnchorState.getAnchor !== 'function'
        || typeof pendingOpenAnchorState.clearAnchor !== 'function'
    ) {
        throw new Error('[ClientV2] createConversationNavigationOwner requires pendingOpenAnchorState');
    }
    const logger = options.logger || null;
    const diagnostics = {
        source: SOURCE,
        ready: false,
        installed: false,
        installCount: 0,
        ownedMethods: [...OWNED_METHODS],
        installedTargets: [],
        commandSource: 'client-v2-kernel-command',
        unreadBadgeReady: false,
        mentionBadgeReady: false,
        lastAction: null,
        lastError: null,
        callCounts: Object.fromEntries(OWNED_METHODS.map((method) => [method, 0]))
    };
    let installTimer = null;
    let lifecycleGeneration = 0;
    let started = false;
    let savedRoomsUnsubscribe = null;
    let savedRoomsElement = null;
    let unreadProjectionUnsubscribe = null;
    let remoteResetUnsubscribe = null;
    let roomsListRenderedListenerActive = false;
    let textRoomMlsReadyListenerActive = false;
    let textRoomMlsRebuildingListenerActive = false;
    let latestOpenSequence = 0;
    // A room open gets exactly one visible-read-target window; when it
    // closes without a qualifying row in the viewport (rows still rendering,
    // or the open anchored into a run of system/security rows), the room
    // stays armed here and the sweeper re-attempts the mark-read on later
    // renders and scrolls while the room remains active.
    let pendingViewportReadRoomId = null;
    let viewportReadSweepTimer = null;
    let viewportReadSweepInFlight = false;
    let viewportReadSweeperUnsubscribe = null;
    let viewportScrollListenerTarget = null;
    let viewportReadShownUnread = Object.freeze({ roomId: null, count: 0 });
    function getState() {
        return store.getState();
    }

    const roomMlsReadiness = createConversationRoomMlsReadinessPolicy({
        store,
        getConversation,
        ensureTextRoomMlsReadyForForeground,
        source: SOURCE,
        getGeneration: () => lifecycleGeneration,
        isCurrent: (generation) => started && generation === lifecycleGeneration
    });

    async function repairRoomMlsOnOpen(roomId, reason) {
        try {
            return await roomMlsReadiness.ensureRoomMlsReady(roomId, reason);
        } catch (error) {
            recordAction('roomMlsRepairOnOpen', 'catchUpRoomConversationMls', { roomId, reason }, null, error);
            throw error;
        }
    }

    function getRows(roomId) {
        return getState()?.messages?.byRoomId?.[String(roomId)] ?? EMPTY_MESSAGE_LIST;
    }

    function logReadPipeline(message, detail = {}) {
        if (logger?.client?.debug) {
            logger.client.debug(message, detail);
            return;
        }
        console.debug?.(message, detail);
    }

    // Read-target resolution has three silent failure modes (room not active,
    // rows not viewport-visible, rows missing canonical e2ee metadata). This
    // snapshot carries enough scalar evidence to tell them apart from one
    // debug line when a mark-read skip happens in the field.
    function collectReadTargetDiagnostics(roomId) {
        const normalizedRoomId = normalizeId(roomId);
        const list = browserRuntime.getElementById('messagesList') || null;
        const container = browserRuntime.getElementById('messagesContainer') || null;
        const domMessageCount = list
            ? list.querySelectorAll('.message-item[data-message-id], [data-message-id]').length
            : 0;
        const visibleIds = getVisibleMessageIds(normalizedRoomId);
        const rows = messageListRows(getRows(normalizedRoomId));
        const canonicalRowIds = new Set(
            rows
                .filter((row) => isCanonicalEncryptedMessageCreateRow(row, normalizedRoomId))
                .map((row) => normalizeReadEventId(row.id))
                .filter(Boolean)
        );
        const storeRowIds = new Set(rows.map((row) => normalizeId(row?.id)).filter(Boolean));
        const visibleInStoreCount = visibleIds.filter((messageId) => storeRowIds.has(messageId)).length;
        const visibleCanonicalCount = visibleIds.filter((messageId) => canonicalRowIds.has(messageId)).length;
        const conversation = getConversation(normalizedRoomId);
        // One bucket per (type, e2ee-present, eventKind, visibleEventType)
        // shape: tells apart "store holds only system/security rows" from
        // "message rows exist but lost their e2ee metadata".
        const storeRowBreakdown = {};
        for (const row of rows) {
            const e2ee = row?.e2ee && typeof row.e2ee === 'object' && !Array.isArray(row.e2ee) ? row.e2ee : null;
            const key = `${row?.type || 'unknown'}|e2ee:${e2ee ? `${e2ee.eventKind ?? 'null'}/${e2ee.visibleEventType ?? 'null'}` : 'absent'}`;
            storeRowBreakdown[key] = Number(storeRowBreakdown[key] || 0) + 1;
        }
        return {
            roomId: normalizedRoomId,
            activeRoomId: getActiveRoomId(),
            chatUiCurrentRoomId: normalizeId(getRuntimeChatServices(runtimeObject)?.currentRoomId),
            listRoomId: normalizeId(list?.dataset?.roomId),
            listFirstUnreadMessageId: normalizeId(list?.dataset?.firstUnreadMessageId),
            hasMessagesContainer: Boolean(container),
            domMessageCount,
            visibleDomCount: visibleIds.length,
            visibleInStoreCount,
            visibleCanonicalCount,
            storeRowCount: rows.length,
            canonicalRowCount: canonicalRowIds.size,
            storeRowBreakdown,
            conversationUnreadCount: Number(conversation?.unreadCount ?? null),
            shellUnreadCount: getUnreadCount(normalizedRoomId),
            firstUnreadMessageId: getConversationFirstUnreadMessageId(normalizedRoomId),
            snapshotLoadStatus: conversation?.snapshotLoadStatus || null,
            snapshotLoaded: conversation?.snapshotLoaded === true,
            mlsReadiness: conversation?.mlsReadiness || null
        };
    }

    function getConversation(roomId) {
        const normalizedRoomId = normalizeId(roomId);
        return normalizedRoomId
            ? getState()?.conversations?.byId?.[normalizedRoomId] || null
            : null;
    }

    function shouldShowForegroundDecryptLoader(roomId, conversation) {
        return isRoomMlsConversation(conversation) &&
            conversation?.snapshotLoaded !== true &&
            messageListLength(getRows(roomId)) === 0;
    }

    function dispatch(action) {
        if (typeof store.dispatch === 'function') {
            store.dispatch(action);
        }
    }

    function setConversationSnapshotLoadState(roomId, status, stage, error = null) {
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId) {
            return;
        }
        dispatch({
            type: 'conversations/snapshotLoadStateChanged',
            payload: {
                roomId: normalizedRoomId,
                status,
                stage: normalizeText(stage) || null,
                error: error ? normalizeError(error) : null
            }
        });
    }

    function publishOpenRefusal(openSequence, roomId, refusal) {
        if (isCurrentOpenSequence(openSequence) && getState()?.conversations?.byId?.[roomId]?.snapshotLoadRefusal?.code !== refusal.code) {
            dispatch({
                type: 'conversations/snapshotLoadStateChanged',
                payload: { roomId, status: 'idle', stage: 'refused', error: null, refusal }
            });
        }
        return refusal;
    }

    function clearOpenRefusal(roomId) {
        if (getState()?.conversations?.byId?.[roomId]?.snapshotLoadRefusal) {
            dispatch({ type: 'conversations/snapshotLoadStateChanged', payload: { roomId, status: 'idle', stage: null, error: null } });
        }
    }

    function getActiveRoomId() {
        return normalizeId(getState()?.conversations?.activeRoomId);
    }

    function recordAction(method, command, args, result = null, error = null) {
        diagnostics.callCounts[method] = Number(diagnostics.callCounts[method] || 0) + 1;
        diagnostics.lastAction = {
            source: SOURCE,
            method,
            command,
            commandSource: diagnostics.commandSource,
            at: new Date().toISOString(),
            args: summarize(args),
            result: summarize(result),
            error: error ? normalizeError(error) : null
        };
        diagnostics.lastError = error ? normalizeError(error) : null;
    }

    function updateNavigationDiagnostics(lastAction = null) {
        if (lastAction) {
            diagnostics.lastAction = lastAction;
            diagnostics.lastError = lastAction.error ? normalizeError(lastAction.error) : null;
        }
        dispatch({
            type: 'chatShell/navigationDiagnosticsUpdated',
            payload: {
                source: SOURCE,
                owner: SOURCE,
                installedTargets: [...diagnostics.installedTargets],
                lastAction: lastAction || diagnostics.lastAction,
                unreadBadgeReady: diagnostics.unreadBadgeReady === true,
                mentionBadgeReady: diagnostics.mentionBadgeReady === true
            }
        });
    }

    function beginOpenSequence(roomId, method) {
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId) {
            throw new Error('[ClientV2] Conversation shell open sequence requires roomId');
        }
        latestOpenSequence += 1;
        return {
            roomId: normalizedRoomId,
            method: normalizeText(method) || 'openConversation',
            sequence: latestOpenSequence,
            generation: lifecycleGeneration,
            remoteResetCount: Number(getState()?.bootstrap?.remoteResetCount || 0)
        };
    }

    function isCurrentOpenSequence(openSequence) {
        return Boolean(
            openSequence &&
            normalizeId(openSequence.roomId) &&
            openSequence.sequence === latestOpenSequence &&
            openSequence.generation === lifecycleGeneration &&
            openSequence.remoteResetCount === Number(getState()?.bootstrap?.remoteResetCount || 0) &&
            started
        );
    }

    function recordStaleOpen(openSequence, stage, error = null) {
        const roomId = normalizeId(openSequence?.roomId);
        logReadPipeline('[ClientV2] conversation open superseded before read', {
            roomId,
            stage,
            sequence: openSequence?.sequence ?? null,
            latestOpenSequence
        });
        recordAction(openSequence?.method || 'openConversation', 'client-v2-navigation-state', {
            roomId,
            stage
        }, {
            skipped: true,
            reason: 'stale-open-sequence',
            latestOpenSequence
        }, error);
        return roomMlsStateAvailable(getState().conversations);
    }

    function isCurrentGeneration(generation) {
        return started && generation === lifecycleGeneration;
    }

    function assertCurrentGeneration(generation, operation) {
        if (isCurrentGeneration(generation)) {
            return;
        }
        const error = new Error(`[ClientV2] Conversation navigation owner stopped during ${operation}`);
        error.code = 'CONVERSATION_NAVIGATION_OWNER_STOPPED';
        throw error;
    }

    async function runCommand(method, command, payload = {}) {
        const generation = lifecycleGeneration;
        assertCurrentGeneration(generation, command);
        const commandFn = commands[command];
        if (typeof commandFn !== 'function') {
            throw new Error(`[ClientV2] Conversation navigation owner missing command: ${command}`);
        }
        try {
            const result = await commandFn(payload);
            assertCurrentGeneration(generation, command);
            recordAction(method, command, payload, result, null);
            return result;
        } catch (error) {
            if (isCurrentGeneration(generation)) {
                recordAction(method, command, payload, null, error);
            }
            throw error;
        }
    }

    function applyUploadContextFromConversation(chatUI, conversation) {
        if (!chatUI) {
            return;
        }
        if (isLocalHistoryConversation(conversation)) return;
        requireUploadConversationMetadata(conversation);
        if (!chatUI.fileUploadHandler || typeof chatUI.fileUploadHandler.setConversation !== 'function') {
            throw new Error('[ClientV2] Conversation navigation owner requires fileUploadHandler.setConversation');
        }
        chatUI.fileUploadHandler.setConversation(conversation);
    }

    function requireUploadConversationMetadata(conversation) {
        if (!conversation || typeof conversation !== 'object' || Array.isArray(conversation)) {
            throw new Error('[ClientV2] Conversation navigation owner requires canonical conversation metadata before enabling uploads');
        }
        const maxFileSize = Number(conversation.maxFileSize);
        if (!Number.isSafeInteger(maxFileSize) || maxFileSize <= 0) {
            throw new Error('[ClientV2] Conversation shell metadata is missing positive integer maxFileSize');
        }
        return conversation;
    }

    async function refreshConversationMetadata(roomId) {
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId) {
            throw new Error('[ClientV2] Conversation navigation owner requires roomId to refresh metadata');
        }
        const conversation = getConversation(normalizedRoomId);
        if (!conversation) {
            throw new Error(`[ClientV2] Conversation shell could not refresh metadata for room ${normalizedRoomId}`);
        }
        return requireUploadConversationMetadata(conversation);
    }

    function updateShellPresentation(chatUI, roomId, options = {}) {
        if (!chatUI) {
            throw new Error('[ClientV2] Conversation navigation owner requires chatUI to update room presentation');
        }
        if (!roomId) {
            throw new Error('[ClientV2] Conversation navigation owner requires roomId to update room presentation');
        }
        const conversation = options.conversation || getConversation(roomId);
        applyUploadContextFromConversation(chatUI, conversation);
        const previousRoomId = normalizeId(chatUI.currentRoomId);
        if (previousRoomId && previousRoomId !== roomId) {
            chatUI.scrollController?.savePosition?.(previousRoomId);
            chatUI.cleanupMediaAttachments?.();
        }
        // chatUI.currentRoomId must be assigned before the store dispatch:
        // AppStore invokes subscribers synchronously, so any subscriber reading
        // chatUI during dispatch must already see the new active room.
        chatUI.currentRoomId = roomId;
        dispatch({
            type: 'conversations/activeChanged',
            payload: {
                roomId,
                title: resolveShellConversationTitle(options),
                kind: options.kind || 'chat',
                source: SOURCE,
                owner: SOURCE
            }
        });
        chatUI.attachmentBlobCache?.trackRoom?.(roomId);
        chatUI._updateRoomSoundsButton?.();
        chatUI._refreshSoundSettingsPanel?.();
        chatUI.hideTypingIndicator?.();
        chatUI.inputController?.clearReply?.();
        const gateway = resolveShellGateway(chatUI);
        if (!gateway || typeof gateway.setActiveRoom !== 'function') {
            throw new Error('[ClientV2] Conversation navigation owner requires ChatGateway.setActiveRoom');
        }
        gateway.setActiveRoom(roomId);
        chatUI.scrollController?.detach?.();
        chatUI.scrollController?.attach?.(roomId);
        chatUI.scrollController?.onJumpToLatest?.();
    }

    async function openShellConversation(chatUI, roomId, options = {}, synchronization = null) {
        assertNoRoomCommandAliases(options, 'Conversation navigation owner openConversation');
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId) {
            throw new Error('[ClientV2] openConversation requires roomId');
        }

        const requestedOpenAnchorMessageId = normalizeId(options.openAnchorMessageId);
        const firstUnreadBeforeOpen = requestedOpenAnchorMessageId ||
            getConversationFirstUnreadMessageId(normalizedRoomId);
        const unreadBeforeOpen = getUnreadCount(normalizedRoomId);
        const shouldWaitForUnreadAnchor = resolveShouldWaitForUnreadAnchor(
            firstUnreadBeforeOpen,
            unreadBeforeOpen,
            options
        );
        const method = options.method || 'updateActiveRoom';
        const openSequence = synchronization?.openSequence || beginOpenSequence(normalizedRoomId, method);
        const isOpenCurrent = () => isCurrentOpenSequence(openSequence)
            && (!synchronization || (!synchronization.signal?.aborted && getActiveRoomId() === normalizedRoomId));
        if (!isOpenCurrent()) return recordStaleOpen(openSequence, 'before-access');
        const previousAnchor = pendingOpenAnchorState.getSnapshot();
        if (previousAnchor && !synchronization) {
            pendingOpenAnchorState.clearAnchor(previousAnchor);
        }
        const operationAnchor = firstUnreadBeforeOpen && !synchronization
            ? setPendingOpenAnchor(
                normalizedRoomId,
                firstUnreadBeforeOpen,
                openSequence.sequence,
                openSequence.generation,
                'openShellConversation'
            )
            : null;
        let retainOperationAnchor = false;
        let wroteForegroundLoading = false;
        let outstandingOpenResult = null;
        let outstandingReadResult = null;
        let foregroundExitError = null;
        const finalizeForegroundLoading = (error) => {
            const conversation = getConversation(normalizedRoomId);
            if (!wroteForegroundLoading || !isOpenCurrent() ||
                conversation?.snapshotLoadStatus !== 'loading' ||
                conversation?.snapshotLoadStage !== 'room-mls-foreground') {
                return;
            }
            setConversationSnapshotLoadState(normalizedRoomId, 'failed', 'room-mls-foreground',
                error || new Error('[ClientV2] Conversation open ended before foreground history disposition'));
        };
        try {
        const completeSavedOpen = async () => {
            if (synchronization) return conversationRemoteRefusal(getConversation(normalizedRoomId));
            await activateChatTab();
            if (!isOpenCurrent()) return recordStaleOpen(openSequence, 'saved-chat-tab-activated');
            const conversation = getConversation(normalizedRoomId);
            updateShellPresentation(chatUI, normalizedRoomId, { ...options, conversation, roomName: conversation.title });
            disarmViewportReadSweeper(normalizedRoomId);
            const result = await prepareLocalConversationOpen({ roomId: normalizedRoomId, limit: Number(options.limit || 50) });
            if (!isOpenCurrent()) return recordStaleOpen(openSequence, 'saved-history-prepared');
            if (result?.outcome === 'unavailable') return result;
            retainOperationAnchor = true;
            return roomMlsStateAvailable(getState().conversations);
        };
        const completeRefusedOpen = async (refusal) => {
            const knownConversation = getConversation(normalizedRoomId);
            publishOpenRefusal(openSequence, normalizedRoomId, refusal);
            if (knownConversation && refusal.code === CONVERSATION_ACCESS_DENIED_CODE) return await completeSavedOpen();
            return refusal;
        };
        if (isLocalHistoryConversation(getConversation(normalizedRoomId))) return await completeSavedOpen();
        const access = await assertConversationAccess({ roomId: normalizedRoomId });
        if (!isOpenCurrent()) {
            return recordStaleOpen(openSequence, 'access-asserted');
        }
        if (access.outcome === 'refused') {
            return await completeRefusedOpen(access);
        }
        if (synchronization && access.outcome === 'unavailable') return access;
        const conversation = await refreshConversationMetadata(normalizedRoomId);
        if (!isOpenCurrent()) {
            return recordStaleOpen(openSequence, 'metadata-refreshed');
        }
        const roomUsesMls = isRoomMlsConversation(conversation);
        if (access.outcome === 'available' && !synchronization && shouldShowForegroundDecryptLoader(normalizedRoomId, conversation)) {
            wroteForegroundLoading = true;
            setConversationSnapshotLoadState(normalizedRoomId, 'loading', 'room-mls-foreground');
        }
        if (!synchronization) await activateChatTab();
        if (!isOpenCurrent()) {
            return recordStaleOpen(openSequence, 'chat-tab-activated');
        }
        if (!synchronization) updateShellPresentation(chatUI, normalizedRoomId, {
            ...options,
            conversation
        });
        const completeLocalOpen = async () => {
            const result = await prepareLocalConversationOpen({ roomId: normalizedRoomId, limit: Number(options.limit || 50) });
            if (!isOpenCurrent()) return recordStaleOpen(openSequence, 'local-history-prepared');
            retainOperationAnchor = true;
            if (result?.outcome === 'refused') return result;
            return roomMlsStateAvailable(getState().conversations);
        };
        if (access.outcome === 'unavailable') return await completeLocalOpen();
        if (roomUsesMls) {
            try {
                const readiness = await repairRoomMlsOnOpen(normalizedRoomId, 'open-shell-conversation');
                if (!isOpenCurrent()) return recordStaleOpen(openSequence, 'mls-readiness');
                if (readiness?.outcome === 'refused') return await completeRefusedOpen(readiness);
            } catch (error) {
                if (!isOpenCurrent()) {
                    return recordStaleOpen(openSequence, 'mls-repair-rejected', error);
                }
                logReadPipeline('[ClientV2] conversation open blocked before read: room_mls_not_ready', {
                    roomId: normalizedRoomId,
                    method,
                    errorMessage: error?.message || String(error),
                    errorCode: resolveErrorCode(error)
                });
                finalizeForegroundLoading(error);
                updateNavigationDiagnostics({
                    source: SOURCE,
                    method,
                    command: 'openShellConversation',
                    commandSource: diagnostics.commandSource,
                    at: new Date().toISOString(),
                    args: summarize({
                        roomId: normalizedRoomId,
                        kind: options.kind || null
                    }),
                    result: summarize({
                        roomId: normalizedRoomId,
                        completed: false,
                        blocked: 'room_mls_not_ready'
                    }),
                    error: normalizeError(error)
                });
                if (resolveErrorCode(error) === ROOM_MLS_SYNC_PENDING_CODE) {
                    throw error;
                }
                throw error;
            }
        }
        if (!isOpenCurrent()) {
            return recordStaleOpen(openSequence, 'mls-repaired');
        }
        const gateway = resolveShellGateway(chatUI);
        if (!gateway || typeof gateway.isRequestReady !== 'function') {
            throw new Error('[ClientV2] Conversation navigation owner requires ChatGateway.isRequestReady');
        }
        if (!gateway.isRequestReady()) {
            if (synchronization) return Object.freeze({ outcome: 'unavailable', reason: 'connection-unavailable' });
            return await completeLocalOpen();
        }
        if (synchronization) {
            const result = await loadConversationSnapshot({ roomId: normalizedRoomId, limit: Number(options.limit || 50), signal: synchronization.signal });
            if (!isOpenCurrent()) return recordStaleOpen(openSequence, 'active-history-refreshed');
            if (result?.outcome === 'refused') return await completeRefusedOpen(result);
            return roomMlsStateAvailable(getState().conversations);
        }
        const readOptions = {
            method,
            roomId: options.roomId || null,
            kind: options.kind || null,
            timeoutMs: Number(options.timeoutMs || 10000),
            source: shouldWaitForUnreadAnchor
                ? 'open-visible-conversation-after-unread-anchor'
                : 'open-visible-conversation'
        };
        const openResult = prepareConversationOpen({
            roomId: normalizedRoomId,
            roomName: resolveShellConversationTitle(options),
            kind: options.kind || null,
            limit: Number(options.limit || 50),
            timeoutMs: Number(options.timeoutMs || CONVERSATION_SNAPSHOT_TIMEOUT_MS)
        }).then(
            (value) => ({ status: 'fulfilled', value }),
            (error) => ({ status: 'rejected', error })
        );
        outstandingOpenResult = openResult;
        await waitForNextFrame();
        if (!isOpenCurrent()) {
            const staleOpenCommandResult = await openResult;
            outstandingOpenResult = null;
            return recordStaleOpen(
                openSequence,
                'before-read',
                staleOpenCommandResult.status === 'rejected' ? staleOpenCommandResult.error : null
            );
        }
        let readResult = null;
        if (!shouldWaitForUnreadAnchor) {
            readResult = markVisibleAsRead(chatUI, normalizedRoomId, readOptions).then(
                (value) => ({ status: 'fulfilled', value }),
                (error) => ({ status: 'rejected', error })
            );
            outstandingReadResult = readResult;
        }
        const openCommandResult = await openResult;
        outstandingOpenResult = null;
        if (openCommandResult.status === 'fulfilled' && openCommandResult.value?.outcome === 'refused') {
            const readCommandResult = readResult ? await readResult : null;
            outstandingReadResult = null;
            if (readCommandResult?.status === 'rejected') throw readCommandResult.error;
            return await completeRefusedOpen(openCommandResult.value);
        }
        if (openCommandResult.status === 'rejected') {
            const readCommandResult = readResult ? await readResult : null;
            outstandingReadResult = null;
            if (!isOpenCurrent()) {
                return recordStaleOpen(
                    openSequence,
                    'open-rejected',
                    openCommandResult.error || readCommandResult?.error || null  
                );
            }
            const ownerFlowError = createOwnerFlowAggregateError(
                '[ClientV2] Conversation shell open/read owner flow failed',
                [openCommandResult.error, readCommandResult?.status === 'rejected' ? readCommandResult.error : null]
            );
            if (readResult) {
                diagnostics.lastError = normalizeError(ownerFlowError);
            }
            if (isTerminalRoomMlsReadinessError(openCommandResult.error)) {
                roomMlsReadiness.setRoomMlsReadiness(normalizedRoomId, 'local_state_lost', 'open-shell-conversation', openCommandResult.error);
                updateNavigationDiagnostics({
                    source: SOURCE,
                    method,
                    command: 'openShellConversation',
                    commandSource: diagnostics.commandSource,
                    at: new Date().toISOString(),
                    args: summarize({
                        roomId: normalizedRoomId,
                        kind: options.kind || null
                    }),
                    result: summarize({
                        roomId: normalizedRoomId,
                        completed: false,
                        blocked: 'local_state_lost'
                    }),
                    error: normalizeError(ownerFlowError)
                });
                throw ownerFlowError;
            }
            throw ownerFlowError;
        }

        if (shouldWaitForUnreadAnchor) {
            await waitForNextFrame();
            await waitForFirstUnreadAnchor(
                normalizedRoomId,
                firstUnreadBeforeOpen,
                2000,
                openSequence.generation
            );
            if (!isOpenCurrent()) {
                return recordStaleOpen(openSequence, 'before-anchored-read');
            }
            readResult = markVisibleAsRead(chatUI, normalizedRoomId, readOptions).then(
                (value) => ({ status: 'fulfilled', value }),
                (error) => ({ status: 'rejected', error })
            );
            outstandingReadResult = readResult;
        }

        const readCommandResult = readResult ? await readResult : null;
        outstandingReadResult = null;
        if (readCommandResult?.status === 'fulfilled' && readCommandResult.value?.outcome === 'refused') return readCommandResult.value;
        if (readCommandResult?.status === 'rejected') {
            if (!isOpenCurrent()) {
                return recordStaleOpen(openSequence, 'read-rejected', readCommandResult.error);
            }
            if (isTerminalRoomMlsReadinessError(readCommandResult.error)) {
                roomMlsReadiness.setRoomMlsReadiness(normalizedRoomId, 'local_state_lost', 'open-shell-conversation-read', readCommandResult.error);
                throw readCommandResult.error;
            }
            throw readCommandResult.error;
        }
        if (!isOpenCurrent()) {
            return recordStaleOpen(openSequence, 'before-final-presentation');
        }
        chatUI.requestCustomEmojiCatalogRefresh();
        // The top loader ("Load older messages" / hidden) is owned exclusively by
        // the conversation renderer's updateTopLoader, driven by page.hasMoreBefore.
        clearOpenRefusal(normalizedRoomId);
        updateNavigationDiagnostics({
            source: SOURCE,
            method,
            command: 'openShellConversation',
            commandSource: diagnostics.commandSource,
            at: new Date().toISOString(),
            args: summarize({
                roomId: normalizedRoomId,
                kind: options.kind || null
            }),
            result: summarize({
                roomId: normalizedRoomId,
                completed: true
            }),
            error: null
        });
            retainOperationAnchor = true;
            return roomMlsStateAvailable(getState().conversations);
        } catch (error) {
            const childResults = await Promise.all([outstandingOpenResult, outstandingReadResult]);
            const errors = new Set([error]);
            for (const result of childResults) {
                if (result?.status === 'rejected') {
                    errors.add(result.error);
                }
            }
            foregroundExitError = createOwnerFlowAggregateError(
                '[ClientV2] Conversation shell open/read owner flow failed', [...errors]
            );
            throw foregroundExitError;
        } finally {
            finalizeForegroundLoading(foregroundExitError);
            if (operationAnchor && !retainOperationAnchor) {
                pendingOpenAnchorState.clearAnchor(operationAnchor);
            }
        }
    }

    async function joinTextRoom(roomId, roomName, options = {}) {
        assertNoRoomCommandAliases(options, 'Conversation navigation owner joinTextRoom');
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId) {
            throw new Error('[ClientV2] joinTextRoom requires roomId');
        }
        return await openShellConversation(getRuntimeChatServices(runtimeObject), normalizedRoomId, {
            method: 'joinTextRoom',
            roomId: normalizedRoomId,
            roomName: normalizeText(roomName) || 'Conversation',
            kind: 'chat',
            openAnchorMessageId: normalizeId(options.openAnchorMessageId),
            openedFromUnreadBadge: options.openedFromUnreadBadge === true
        });
    }

    async function updateActiveRoom(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation navigation owner updateActiveRoom');
        const normalizedRoomId = normalizeId(payload.roomId);
        if (!normalizedRoomId) {
            throw new Error('[ClientV2] updateActiveRoom requires roomId');
        }
        return await openShellConversation(getRuntimeChatServices(runtimeObject), normalizedRoomId, {
            method: 'updateActiveRoom',
            roomName: normalizeText(payload.roomName),
            kind: normalizeText(payload.kind)
        });
    }

    async function joinRoomConversationSilently(payload = {}) {
        const accessRefusal = conversationRemoteRefusal(getConversation(payload.roomId));
        if (accessRefusal) return accessRefusal;
        assertNoRoomCommandAliases(payload, 'Conversation navigation owner joinRoomConversationSilently');
        const normalizedRoomId = normalizeId(payload.roomId);
        if (!normalizedRoomId) {
            throw new Error('[ClientV2] joinRoomConversationSilently requires roomId');
        }
        const generation = lifecycleGeneration;
        assertCurrentGeneration(generation, 'joinRoomConversationSilently');
        const access = await assertConversationAccess({ roomId: normalizedRoomId });
        if (access.outcome === 'refused') return access;
        assertCurrentGeneration(generation, 'joinRoomConversationSilently access');
        let conversation = getConversation(normalizedRoomId);
        if (!Number.isSafeInteger(Number(conversation?.maxFileSize)) || Number(conversation?.maxFileSize) <= 0) {
            conversation = await refreshConversationMetadata(normalizedRoomId);
            assertCurrentGeneration(generation, 'joinRoomConversationSilently metadata');
        }
        if (access.outcome === 'unavailable') {
            conversation = await refreshConversationMetadata(normalizedRoomId);
            assertCurrentGeneration(generation, 'joinRoomConversationSilently local metadata');
            const local = await prepareLocalConversationOpen({ roomId: normalizedRoomId });
            assertCurrentGeneration(generation, 'joinRoomConversationSilently local history');
            if (local?.outcome === 'refused') return local;
            conversation = getConversation(normalizedRoomId);
        } else if (conversation?.encryptionMode === 'mls_v2') {
            const readiness = await repairRoomMlsOnOpen(normalizedRoomId, 'join-room-conversation-silently');
                if (readiness?.outcome === 'refused') return readiness;
            assertCurrentGeneration(generation, 'joinRoomConversationSilently MLS readiness');
        }

        const response = {
            data: {
                conversation
            },
            source: SOURCE
        };
        const chatUI = getRuntimeChatServices(runtimeObject);
        if (!chatUI) {
            throw new Error('[ClientV2] Conversation navigation owner requires chatUI to join room silently');
        }
        recordAction('joinRoomConversationSilently', 'client-v2-navigation-state', { roomId: normalizedRoomId }, response, null);
        return response;
    }

    async function markAsRead(payload = {}) {
        const accessRefusal = conversationRemoteRefusal(getConversation(payload.roomId));
        if (accessRefusal) return accessRefusal;
        assertNoRoomCommandAliases(payload, 'Conversation navigation owner markAsRead');
        const normalizedRoomId = normalizeId(payload.roomId);
        if (!normalizedRoomId) {
            throw new Error('[ClientV2] markAsRead requires roomId');
        }
        const generation = lifecycleGeneration;
        assertCurrentGeneration(generation, 'markAsRead');
        try {
            const readiness = await roomMlsReadiness.ensureRoomMlsReady(normalizedRoomId, 'mark-as-read', {
                skipIfReady: true
            });
            if (readiness?.outcome === 'refused') return readiness;
        } catch (error) {
            recordAction('markAsReadMlsReadiness', 'catchUpRoomConversationMls', { roomId: normalizedRoomId }, null, error);
            throw error;
        }
        assertCurrentGeneration(generation, 'markAsRead MLS readiness');
        const lastReadMessageId = await resolveReadTarget(normalizedRoomId, 2000, generation);
        assertCurrentGeneration(generation, 'markAsRead target resolution');
        if (!lastReadMessageId) {
            logReadPipeline('[ClientV2] markAsRead skipped: no-visible-read-target', {
                source: 'mark-as-read-command',
                timeoutMs: 2000,
                ...collectReadTargetDiagnostics(normalizedRoomId)
            });
            return {
                roomId: normalizedRoomId,
                source: SOURCE,
                skipped: true,
                reason: 'no-visible-read-target'
            };
        }
        const activeRoomId = getActiveRoomId();
        if (activeRoomId !== normalizedRoomId) {
            const reason = activeRoomId ? 'stale-active-room' : 'no-active-room';
            recordAction('markAsRead', 'markConversationRead', {
                roomId: normalizedRoomId,
                source: 'active-room-read-target-recheck'
            }, {
                skipped: true,
                reason,
                activeRoomId
            }, null);
            logReadPipeline(`[ClientV2] markAsRead skipped: ${reason}`, {
                roomId: normalizedRoomId,
                source: 'mark-as-read-command',
                activeRoomId,
                chatUiCurrentRoomId: normalizeId(getRuntimeChatServices(runtimeObject)?.currentRoomId)
            });
            return {
                roomId: normalizedRoomId,
                source: SOURCE,
                skipped: true,
                reason
            };
        }
        await runCommand('markAsRead', 'markConversationRead', {
            roomId: normalizedRoomId,
            lastReadMessageId
        });
        return {
            roomId: normalizedRoomId,
            lastReadMessageId,
            source: SOURCE
        };
    }

    async function getUnreadCounts(payload = {}) {
        assertNoRoomCommandAliases(payload, 'Conversation navigation owner getUnreadCounts');
        const requestedRoomIds = (Array.isArray(payload.roomIds) ? payload.roomIds : [])
            .map(normalizeId)
            .filter(Boolean);
        const counts = await runCommand('getUnreadCounts', 'refreshConversationUnreadCounts', {
            roomIds: requestedRoomIds
        });
        return counts && typeof counts === 'object' ? counts : {};
    }

    function getMentionMessageId(roomId) {
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId) {
            return null;
        }
        return normalizeId(getState()?.ui?.chatShell?.mentionByRoom?.[normalizedRoomId]?.messageId);
    }

    function getUnreadCount(roomId) {
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId) {
            return 0;
        }
        const stateCount = Number(getState()?.ui?.chatShell?.unreadByRoom?.[normalizedRoomId]);
        if (Number.isFinite(stateCount)) {
            return stateCount;
        }
        const conversationCount = Number(getState()?.conversations?.byId?.[normalizedRoomId]?.unreadCount);
        return Number.isFinite(conversationCount) ? Math.max(0, conversationCount) : 0;
    }

    function getConversationFirstUnreadMessageId(roomId) {
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId) {
            return null;
        }
        return normalizeId(getState()?.conversations?.byId?.[normalizedRoomId]?.firstUnreadMessageId);
    }

    function setPendingOpenAnchor(roomId, messageId, openSequence, lifecycleGeneration, source) {
        const normalizedRoomId = normalizeId(roomId);
        const normalizedMessageId = normalizeId(messageId);
        if (!normalizedRoomId || !normalizedMessageId) {
            return null;
        }
        const anchor = {
            roomId: normalizedRoomId,
            messageId: normalizedMessageId,
            openSequence,
            lifecycleGeneration,
            source: source || SOURCE
        };
        pendingOpenAnchorState.setAnchor(anchor);
        return pendingOpenAnchorState.getAnchor(normalizedRoomId);
    }

    async function waitForNextFrame() {
        await browserRuntime.waitForNextFrame();
    }

    function getVisibleMessageIds(roomId) {
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId) {
            return [];
        }
        const container = browserRuntime.getElementById('messagesContainer') || null;
        const list = browserRuntime.getElementById('messagesList') || null;
        if (!container || !list) {
            return [];
        }
        const containerRect = container.getBoundingClientRect();
        return Array.from(list.querySelectorAll('.message-item[data-message-id], [data-message-id]'))
            .filter((element) => {
                if (normalizeId(element.dataset?.roomId) !== normalizedRoomId) {
                    return false;
                }
                const rect = element.getBoundingClientRect();
                const style = browserRuntime.getComputedStyle(element);
                return rect.width > 0 &&
                    rect.height > 0 &&
                    style.display !== 'none' &&
                    style.visibility !== 'hidden' &&
                    Number(style.opacity || 1) !== 0 &&
                    rect.bottom > containerRect.top &&
                    rect.top < containerRect.bottom;
            })
            .sort((left, right) => left.offsetTop - right.offsetTop)
            .map((element) => normalizeId(element.dataset?.messageId))
            .filter(Boolean);
    }

    function normalizeReadEventId(value) {
        const normalized = normalizeId(value);
        if (!normalized) {
            return null;
        }
        const number = Number(normalized);
        if (!Number.isSafeInteger(number) || number < 1 || String(number) !== normalized) {
            return null;
        }
        return normalized;
    }

    function isCanonicalEncryptedMessageCreateRow(row, roomId) {
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId || normalizeId(row?.roomId) !== normalizedRoomId) {
            return false;
        }
        if (!normalizeReadEventId(row?.id)) {
            return false;
        }
        if (row?.type === 'system') {
            return false;
        }
        const e2ee = row?.e2ee;
        return e2ee &&
            typeof e2ee === 'object' &&
            !Array.isArray(e2ee) &&
            e2ee.eventKind === 'application' &&
            e2ee.visibleEventType === 'message.create';
    }

    function getVisibleReadTargetIds(roomId) {
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId) {
            return [];
        }
        const visibleIds = new Set(
            getVisibleMessageIds(normalizedRoomId)
                .map(normalizeReadEventId)
                .filter(Boolean)
        );
        if (visibleIds.size === 0) {
            return [];
        }
        return messageListRows(getRows(normalizedRoomId))
            .filter((row) => isCanonicalEncryptedMessageCreateRow(row, normalizedRoomId))
            .map((row) => normalizeReadEventId(row.id))
            .filter((messageId) => messageId && visibleIds.has(messageId))
            .sort(compareMessageIds);
    }

    function getNewestVisibleReadTargetId(roomId) {
        const targets = getVisibleReadTargetIds(roomId);
        return targets.length > 0 ? targets[targets.length - 1] : null;
    }

    async function resolveReadTarget(roomId, timeoutMs = 2000, generation = lifecycleGeneration) {
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId) {
            return null;
        }
        const immediateTarget = getNewestVisibleReadTargetId(normalizedRoomId);
        if (immediateTarget) {
            return immediateTarget;
        }
        return await waitForNewestVisibleReadTargetId(normalizedRoomId, timeoutMs, generation);
    }

    async function waitForNewestVisibleReadTargetId(roomId, timeoutMs = 2000, generation = lifecycleGeneration) {
        const deadline = Date.now() + Math.max(0, Number(timeoutMs || 0));
        let messageId = getNewestVisibleReadTargetId(roomId);
        while (isCurrentGeneration(generation) && !messageId && Date.now() < deadline) {
            await waitForNextFrame();
            messageId = getNewestVisibleReadTargetId(roomId);
        }
        return messageId;
    }

    function getAnchoredFirstUnreadMessageId(roomId) {
        const normalizedRoomId = normalizeId(roomId);
        const list = browserRuntime.getElementById('messagesList') || null;
        if (!normalizedRoomId || normalizeId(list?.dataset?.roomId) !== normalizedRoomId) {
            return null;
        }
        return normalizeId(list?.dataset?.firstUnreadMessageId);
    }

    async function waitForFirstUnreadAnchor(
        roomId,
        expectedMessageId = null,
        timeoutMs = 2000,
        generation = lifecycleGeneration
    ) {
        const normalizedRoomId = normalizeId(roomId);
        const normalizedExpectedMessageId = normalizeId(expectedMessageId);
        const deadline = Date.now() + Math.max(0, Number(timeoutMs || 0));
        let anchoredMessageId = getAnchoredFirstUnreadMessageId(normalizedRoomId);
        while (
            isCurrentGeneration(generation) &&
            (!anchoredMessageId || (normalizedExpectedMessageId && anchoredMessageId !== normalizedExpectedMessageId)) &&
            Date.now() < deadline
        ) {
            await waitForNextFrame();
            anchoredMessageId = getAnchoredFirstUnreadMessageId(normalizedRoomId);
        }
        if (!anchoredMessageId || (normalizedExpectedMessageId && anchoredMessageId !== normalizedExpectedMessageId)) {
            logReadPipeline('[ClientV2] waitForFirstUnreadAnchor timed out', {
                roomId: normalizedRoomId,
                expectedMessageId: normalizedExpectedMessageId,
                anchoredMessageId,
                timeoutMs: Number(timeoutMs || 0),
                listRoomId: normalizeId(browserRuntime.getElementById('messagesList')?.dataset?.roomId)
            });
        }
        return anchoredMessageId;
    }

    async function markVisibleAsRead(chatUI, roomId, options = {}) {
        const accessRefusal = conversationRemoteRefusal(getConversation(roomId));
        if (accessRefusal) return accessRefusal;
        assertNoRoomCommandAliases(options, 'Conversation navigation owner markVisibleAsRead');
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId) {
            throw new Error('[ClientV2] markVisibleAsRead requires roomId');
        }
        const generation = lifecycleGeneration;
        assertCurrentGeneration(generation, 'markVisibleAsRead');
        if (!resolveShellGateway(chatUI)?.isRequestReady()) {
            pendingViewportReadRoomId = normalizedRoomId;
            return { roomId: normalizedRoomId, skipped: true, reason: 'connection-unavailable' };
        }
        const conversation = getConversation(normalizedRoomId);
        const unreadCount = Number(conversation?.unreadCount || 0);
        if (Number.isFinite(unreadCount) && unreadCount <= 0) {
            recordAction(options.method || 'markAsRead', 'markConversationRead', {
                roomId: normalizedRoomId,
                source: options.source || 'visible-read-target'
            }, {
                skipped: true,
                reason: 'no-unread-messages'
            }, null);
            if (options.source !== 'viewport-read-sweeper') {
                logReadPipeline('[ClientV2] markVisibleAsRead skipped: no-unread-messages', {
                    roomId: normalizedRoomId,
                    source: options.source || 'visible-read-target',
                    conversationUnreadCount: unreadCount,
                    shellUnreadCount: getUnreadCount(normalizedRoomId)
                });
            }
            disarmViewportReadSweeper(normalizedRoomId);
            return {
                roomId: normalizedRoomId,
                source: SOURCE,
                skipped: true,
                reason: 'no-unread-messages'
            };
        }
        const lastReadMessageId = await resolveReadTarget(
            normalizedRoomId,
            Number(options.visibleTargetTimeoutMs ?? 2000),
            generation
        );
        assertCurrentGeneration(generation, 'markVisibleAsRead target resolution');
        if (!lastReadMessageId) {
            recordAction(options.method || 'markAsRead', 'markConversationRead', {
                roomId: normalizedRoomId,
                source: options.source || 'visible-read-target'
            }, {
                skipped: true,
                reason: 'no-visible-read-target'
            }, null);
            if (options.source !== 'viewport-read-sweeper') {
                logReadPipeline('[ClientV2] markVisibleAsRead skipped: no-visible-read-target', {
                    source: options.source || 'visible-read-target',
                    timeoutMs: Number(options.visibleTargetTimeoutMs ?? 2000),
                    ...collectReadTargetDiagnostics(normalizedRoomId)
                });
            }
            armViewportReadSweeper(normalizedRoomId);
            return null;
        }

        const activeRoomId = getActiveRoomId();
        if (activeRoomId !== normalizedRoomId) {
            const reason = activeRoomId ? 'stale-active-room' : 'no-active-room';
            recordAction(options.method || 'markAsRead', 'markConversationRead', {
                roomId: normalizedRoomId,
                source: options.source || 'visible-read-target'
            }, {
                skipped: true,
                reason,
                activeRoomId
            }, null);
            logReadPipeline(`[ClientV2] markVisibleAsRead skipped: ${reason}`, {
                roomId: normalizedRoomId,
                source: options.source || 'visible-read-target',
                activeRoomId,
                chatUiCurrentRoomId: normalizeId(getRuntimeChatServices(runtimeObject)?.currentRoomId)
            });
            return {
                roomId: normalizedRoomId,
                source: SOURCE,
                skipped: true,
                reason
            };
        }

        try {
            await runCommand(options.method || 'markAsRead', 'markConversationRead', {
                roomId: normalizedRoomId,
                kind: options.kind || null,
                lastReadMessageId,
                timeoutMs: Number(options.timeoutMs || 10000)
            });
        } catch (error) {
            if (resolveErrorCode(error) !== READ_TARGET_STALE_CODE) {
                throw error;
            }
            logReadPipeline('[ClientV2] markVisibleAsRead reconciled stale read target', {
                roomId: normalizedRoomId,
                lastReadMessageId,
                source: options.source || 'visible-read-target',
                errorCode: READ_TARGET_STALE_CODE
            });
            armViewportReadSweeper(normalizedRoomId);
            return {
                roomId: normalizedRoomId,
                source: SOURCE,
                skipped: true,
                reason: 'stale-read-target'
            };
        }
        logReadPipeline('[ClientV2] markVisibleAsRead marked conversation read', {
            roomId: normalizedRoomId,
            lastReadMessageId,
            source: options.source || 'visible-read-target'
        });
        disarmViewportReadSweeper(normalizedRoomId);
        return {
            roomId: normalizedRoomId,
            lastReadMessageId,
            source: SOURCE
        };
    }

    function armViewportReadSweeper(roomId) {
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId || isLocalHistoryConversation(getConversation(normalizedRoomId)) || getActiveRoomId() !== normalizedRoomId) {
            return;
        }
        pendingViewportReadRoomId = normalizedRoomId;
    }

    function disarmViewportReadSweeper(roomId) {
        if (pendingViewportReadRoomId !== null && pendingViewportReadRoomId === normalizeId(roomId)) {
            pendingViewportReadRoomId = null;
        }
    }

    function scheduleViewportReadSweep() {
        if (pendingViewportReadRoomId === null || viewportReadSweepTimer !== null) {
            return;
        }
        viewportReadSweepTimer = browserRuntime.scheduleTimeout(() => {
            viewportReadSweepTimer = null;
            runViewportReadSweep();
        }, 300);
    }

    async function runViewportReadSweep() {
        if (viewportReadSweepInFlight) {
            return;
        }
        const roomId = pendingViewportReadRoomId;
        if (roomId === null) {
            return;
        }
        if (isLocalHistoryConversation(getConversation(roomId)) || getActiveRoomId() !== roomId) {
            pendingViewportReadRoomId = null;
            return;
        }
        const generation = lifecycleGeneration;
        viewportReadSweepInFlight = true;
        try {
            // Immediate viewport check only — the sweeper re-fires on the
            // next render or scroll, so it never needs the 2s rAF window.
            await markVisibleAsRead(getRuntimeChatServices(runtimeObject), roomId, {
                method: 'markAsRead',
                source: 'viewport-read-sweeper',
                visibleTargetTimeoutMs: 0
            });
        } catch (error) {
            if (isCurrentGeneration(generation)) {
                diagnostics.lastError = normalizeError(error);
            }
        } finally {
            if (isCurrentGeneration(generation)) {
                viewportReadSweepInFlight = false;
            }
        }
    }

    function readActiveRoomShownUnread(state = getState()) {
        const roomId = normalizeId(state?.conversations?.activeRoomId);
        if (!roomId) {
            return Object.freeze({ roomId: null, count: 0 });
        }
        const count = Number(
            state?.ui?.chatShell?.unreadByRoom?.[roomId] ??
            state?.conversations?.byId?.[roomId]?.unreadCount ?? 0
        );
        return Object.freeze({ roomId, count });
    }

    function getViewportReadSweepSignature(state = getState()) {
        const shown = readActiveRoomShownUnread(state);
        if (!shown.roomId) {
            return 'idle';
        }
        const rows = state?.messages?.byRoomId?.[shown.roomId];
        return `${shown.roomId}:${messageListLength(rows ?? EMPTY_MESSAGE_LIST)}:${shown.count}`;
    }

    function handleViewportReadSignatureChanged() {
        const previous = viewportReadShownUnread;
        const shown = readActiveRoomShownUnread();
        viewportReadShownUnread = shown;
        if (shown.roomId !== null && shown.roomId === previous.roomId && shown.count > previous.count) {
            armViewportReadSweeper(shown.roomId);
        }
        scheduleViewportReadSweep();
    }

    function handleViewportScrollForRead() {
        scheduleViewportReadSweep();
    }

    function startViewportReadSweeper() {
        if (viewportReadSweeperUnsubscribe) {
            return;
        }
        viewportReadShownUnread = readActiveRoomShownUnread();
        viewportReadSweeperUnsubscribe = store.subscribeSelector(
            getViewportReadSweepSignature,
            handleViewportReadSignatureChanged
        );
        bindViewportScrollListener();
    }

    function bindViewportScrollListener() {
        if (viewportScrollListenerTarget) {
            return;
        }
        const container = browserRuntime.getElementById('messagesContainer');
        if (!container || typeof container.addEventListener !== 'function') {
            return;
        }
        container.addEventListener('scroll', handleViewportScrollForRead, { passive: true });
        viewportScrollListenerTarget = container;
    }

    function stopViewportReadSweeper() {
        if (viewportReadSweeperUnsubscribe) {
            viewportReadSweeperUnsubscribe();
            viewportReadSweeperUnsubscribe = null;
        }
        if (viewportScrollListenerTarget) {
            viewportScrollListenerTarget.removeEventListener('scroll', handleViewportScrollForRead);
            viewportScrollListenerTarget = null;
        }
        clearViewportReadContext();
    }

    function clearViewportReadContext() {
        if (viewportReadSweepTimer !== null) {
            browserRuntime.clearScheduledTimeout(viewportReadSweepTimer);
            viewportReadSweepTimer = null;
        }
        pendingViewportReadRoomId = null;
        viewportReadSweepInFlight = false;
    }

    function findUnreadBadges(roomId) {
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId) {
            return [];
        }
        const escaped = browserRuntime.escapeCssIdentifier(normalizedRoomId);
        return Array.from(browserRuntime.querySelectorAll(`.unread-badge[data-unread-for="${escaped}"], .dm-unread-badge[data-unread-for="${escaped}"]`));
    }

    function writeUnreadBadgeDom(roomId, count = 0, mentionMessageId = null) {
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId) {
            return null;
        }
        const resolvedCount = Math.max(0, Number(count) || 0);
        const hasVisibleUnread = resolvedCount > 0;
        const normalizedMentionMessageId = hasVisibleUnread ? normalizeId(mentionMessageId) : null;
        const normalizedFirstUnreadMessageId = hasVisibleUnread
            ? (getConversationFirstUnreadMessageId(normalizedRoomId) || normalizedMentionMessageId)
            : null;
        const hasMention = hasVisibleUnread && Boolean(normalizedMentionMessageId);
        const badges = findUnreadBadges(normalizedRoomId);
        for (const badge of badges) {
            badge.dataset.clientV2Owner = SOURCE;
            badge.dataset.renderOwner = SOURCE;
            badge.dataset.unreadFor = normalizedRoomId;
            if (!resolvedCount || resolvedCount <= 0) {
                badge.style.display = 'none';
                badge.textContent = '';
                badge.removeAttribute('title');
                badge.removeAttribute('data-has-mention');
                delete badge.dataset.firstUnreadMessageId;
                delete badge.dataset.mentionMessageId;
            } else {
                badge.style.display = 'inline-block';
                const base = resolvedCount > 99 ? '99+' : String(resolvedCount);
                badge.textContent = hasMention ? `${base} @` : base;
                if (normalizedFirstUnreadMessageId) {
                    badge.dataset.firstUnreadMessageId = normalizedFirstUnreadMessageId;
                } else {
                    delete badge.dataset.firstUnreadMessageId;
                }
                if (normalizedMentionMessageId) {
                    badge.dataset.mentionMessageId = normalizedMentionMessageId;
                } else {
                    delete badge.dataset.mentionMessageId;
                }
                if (hasMention) {
                    badge.setAttribute('data-has-mention', '1');
                    badge.setAttribute('title', 'You were mentioned');
                } else {
                    badge.removeAttribute('data-has-mention');
                    badge.removeAttribute('title');
                }
                badge.style.cursor = 'pointer';
            }
        }
        return {
            roomId: normalizedRoomId,
            count: resolvedCount,
            hasMention,
            mentionMessageId: normalizedMentionMessageId,
            source: SOURCE
        };
    }

    function getUnreadProjection(state = getState()) {
        const chatShell = state?.ui?.chatShell || {};
        const unreadByRoom = chatShell.unreadByRoom || {};
        const mentionByRoom = chatShell.mentionByRoom || {};
        const roomIds = Array.from(new Set([
            ...Object.keys(unreadByRoom),
            ...Object.keys(mentionByRoom)
        ].map(normalizeId).filter(Boolean))).sort();
        return roomIds.map((roomId) => ({
            roomId,
            count: Math.max(0, Number(unreadByRoom[roomId]) || 0),
            mentionMessageId: normalizeId(mentionByRoom[roomId]?.messageId)
        }));
    }

    function getUnreadProjectionSignature(state = getState()) {
        return JSON.stringify(getUnreadProjection(state));
    }

    function projectUnreadStateToDom(state = getState()) {
        const projection = getUnreadProjection(state);
        const projectedRoomIds = new Set(projection.map((entry) => entry.roomId));
        for (const entry of projection) {
            writeUnreadBadgeDom(entry.roomId, entry.count, entry.mentionMessageId);
        }
        browserRuntime.querySelectorAll('.unread-badge[data-unread-for], .dm-unread-badge[data-unread-for]').forEach((badge) => {
            const roomId = normalizeId(badge.dataset?.unreadFor);
            if (roomId && !projectedRoomIds.has(roomId)) {
                writeUnreadBadgeDom(roomId, 0, null);
            }
        });
        return projection;
    }

    function startUnreadProjection() {
        if (unreadProjectionUnsubscribe) {
            return;
        }
        if (typeof store.subscribeSelector !== 'function') {
            throw new Error('[ClientV2] Conversation navigation owner requires store.subscribeSelector');
        }
        unreadProjectionUnsubscribe = store.subscribeSelector(
            getUnreadProjectionSignature,
            () => {
                try {
                    projectUnreadStateToDom();
                } catch (error) {
                    diagnostics.lastError = normalizeError(error);
                    throw error;
                }
            }
        );
        // Every rooms-list render rebuilds the badge elements blank while the
        // store state is unchanged, so the selector subscription alone never
        // repaints them. Re-project onto the fresh DOM after each
        // render.
        browserRuntime.addEventListener(ROOMS_LIST_RENDERED_EVENT, handleRoomsListRendered);
        roomsListRenderedListenerActive = true;
        projectUnreadStateToDom();
    }

    function projectSavedRooms() {
        const host = browserRuntime.getElementById('conversationArchiveList');
        if (!host) return;
        savedRoomsElement?.remove();
        savedRoomsElement = null;
        const state = getState();
        const listed = new Set((state.directory?.rooms ?? []).map((room) => room.roomId));
        const saved = Object.values(state.conversations?.byId ?? {}).filter((conversation) =>
            isLocalHistoryConversation(conversation) && !listed.has(conversation.roomId));
        const section = host.ownerDocument.createElement('div');
        section.dataset.clientV2Owner = SOURCE;
        section.dataset.savedConversations = '1';
        section.className = 'conversation-archive-entries';
        if (saved.length === 0) {
            const empty = host.ownerDocument.createElement('small');
            empty.className = 'settings-help-text';
            empty.textContent = 'No archived conversations.';
            section.appendChild(empty);
        }
        for (const conversation of saved) {
            const button = host.ownerDocument.createElement('button');
            button.type = 'button';
            button.dataset.savedRoomId = conversation.roomId;
            if (conversationClassificationRefused(conversation)) button.textContent = `${conversation.title} · Room type changed by the server`;
            else button.textContent = conversationRemovedByAdmin(conversation) ? `${conversation.title} · Removed` : `${conversation.title} · Saved, read only`;
            button.className = 'secondary small conversation-archive-entry';
            button.addEventListener('click', () => {
                browserRuntime.getElementById('settingsPanel')?.classList.remove('open');
                updateActiveRoom({ roomId: conversation.roomId, roomName: conversation.title }).catch((error) => {
                    diagnostics.lastError = normalizeError(error);
                    const level = workerLossLogLevel(error);
                    if (logger?.client?.[level]) logger.client[level]('[ClientV2] Saved conversation open failed', normalizeError(error));
                    else console[level]('[ClientV2] Saved conversation open failed', error);
                });
            });
            section.appendChild(button);
        }
        host.appendChild(section);
        savedRoomsElement = section;
    }

    function handleRoomsListRendered() {
        projectSavedRooms();
        try {
            projectUnreadStateToDom();
        } catch (error) {
            diagnostics.lastError = normalizeError(error);
            throw error;
        }
    }

    function renderUnreadBadge(roomId, count = null) {
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId) {
            return null;
        }
        const resolvedCount = count == null ? getUnreadCount(normalizedRoomId) : Number(count) || 0;
        const mentionMessageId = getMentionMessageId(normalizedRoomId);
        const projection = writeUnreadBadgeDom(normalizedRoomId, resolvedCount, mentionMessageId);
        dispatch({
            type: 'chatShell/unreadBadgeUpdated',
            payload: {
                roomId: normalizedRoomId,
                count: resolvedCount,
                hasMention: projection?.hasMention === true,
                mentionMessageId,
                source: SOURCE,
                owner: SOURCE
            }
        });
        recordAction('updateUnreadBadge', 'client-v2-navigation-state', { roomId: normalizedRoomId, count: resolvedCount }, projection, null);
        return projection;
    }

    function setUnread(roomId, count) {
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId) {
            return null;
        }
        const resolvedCount = Math.max(0, Number(count) || 0);
        return renderUnreadBadge(normalizedRoomId, resolvedCount);
    }

    function incUnread(roomId) {
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId) {
            return null;
        }
        return setUnread(normalizedRoomId, getUnreadCount(normalizedRoomId) + 1);
    }

    function setMentionFlag(roomId, messageId) {
        const normalizedRoomId = normalizeId(roomId);
        const normalizedMessageId = normalizeId(messageId);
        if (!normalizedRoomId || !normalizedMessageId) {
            return null;
        }
        dispatch({
            type: 'chatShell/mentionUpdated',
            payload: {
                roomId: normalizedRoomId,
                messageId: normalizedMessageId,
                source: SOURCE,
                owner: SOURCE
            }
        });
        recordAction('setMentionFlag', 'client-v2-navigation-state', { roomId: normalizedRoomId, messageId: normalizedMessageId }, { set: true }, null);
        return renderUnreadBadge(normalizedRoomId);
    }

    function clearMentionFlag(roomId) {
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId) {
            return null;
        }
        dispatch({
            type: 'chatShell/mentionUpdated',
            payload: {
                roomId: normalizedRoomId,
                clear: true,
                source: SOURCE,
                owner: SOURCE
            }
        });
        recordAction('clearMentionFlag', 'client-v2-navigation-state', { roomId: normalizedRoomId }, { cleared: true }, null);
        return renderUnreadBadge(normalizedRoomId);
    }


    function handleTextRoomMlsRebuilding(event) {
        const roomId = normalizeId(event?.detail?.roomId);
        if (!started || !roomId || roomId !== getActiveRoomId()) return;
        roomMlsReadiness.setRoomMlsReadiness(roomId, 'reset_required', 'room-mls-runtime-reset');
    }

    function handleTextRoomMlsReady(event) {
        const roomId = normalizeId(event?.detail?.roomId);
        if (!started || !roomId || roomId !== getActiveRoomId()) return;
        if (!REOPENED_READINESS_STATUSES.has(String(getConversation(roomId)?.mlsReadiness || ''))) return;
        api.synchronizeActiveConversation().catch(error => {
            const level = isExpectedPreconditionError(error) || isTerminalRoomMlsReadinessError(error) ? 'debug' : 'error';
            logger?.client?.[level]?.('[ClientV2] Rebuilt conversation reopen failed', { roomId, code: error?.code ?? null, message: error?.message ?? String(error) });
        });
    }

    function refreshInstalledTargets() {
        const labels = OWNED_METHODS.map((methodName) => `api.${methodName}`);
        if (unreadProjectionUnsubscribe) labels.push('store.unreadProjection');
        if (remoteResetUnsubscribe) labels.push('store.remoteResetCount');
        if (viewportReadSweeperUnsubscribe) labels.push('store.viewportReadSweeper');
        if (roomsListRenderedListenerActive) labels.push(`global.${ROOMS_LIST_RENDERED_EVENT}`);
        if (textRoomMlsReadyListenerActive) labels.push(`global.${TEXT_ROOM_MLS_READY_EVENT}`);
        if (textRoomMlsRebuildingListenerActive) labels.push(`global.${TEXT_ROOM_MLS_REBUILDING_EVENT}`);
        if (viewportScrollListenerTarget) labels.push('dom.messagesContainerScroll');
        diagnostics.installedTargets = Array.from(new Set(labels));
        diagnostics.installed = labels.length > 0;
        diagnostics.unreadBadgeReady = true;
        diagnostics.mentionBadgeReady = true;
        diagnostics.ready = Boolean(
            unreadProjectionUnsubscribe &&
            viewportReadSweeperUnsubscribe &&
            remoteResetUnsubscribe &&
            roomsListRenderedListenerActive
        );
        updateNavigationDiagnostics();
    }

    function install() {
        const hadScrollListener = Boolean(viewportScrollListenerTarget);
        bindViewportScrollListener();
        projectUnreadStateToDom();
        if (!diagnostics.installed || (!hadScrollListener && viewportScrollListenerTarget)) {
            diagnostics.installCount += 1;
        }
        refreshInstalledTargets();
        return diagnostics.ready;
    }

    function clearActiveConversationContext() {
        clearViewportReadContext();
        const pendingAnchor = pendingOpenAnchorState.getSnapshot();
        if (pendingAnchor) {
            pendingOpenAnchorState.clearAnchor(pendingAnchor);
        }
        const chatUI = getRuntimeChatServices(runtimeObject);
        if (!chatUI) {
            return;
        }
        if (chatUI.fileUploadHandler) {
            if (typeof chatUI.fileUploadHandler.clearConversation !== 'function') {
                throw new Error('[ClientV2] Conversation navigation owner requires fileUploadHandler.clearConversation');
            }
            chatUI.fileUploadHandler.clearConversation();
        }
        chatUI.scrollController?.detach?.();
        chatUI.cleanupMediaAttachments?.();
        chatUI.hideTypingIndicator?.();
        chatUI.inputController?.clearReply?.();
        chatUI.resetChatState?.();
        chatUI.currentRoomId = null;
        const gateway = resolveShellGateway(chatUI);
        if (gateway) {
            if (typeof gateway.resetState !== 'function') {
                throw new Error('[ClientV2] Conversation navigation owner requires ChatGateway.resetState');
            }
            gateway.resetState();
        }
    }

    function handleRemoteResetCountChanged() {
        if (!started) {
            return;
        }
        lifecycleGeneration += 1;
        latestOpenSequence += 1;
        clearActiveConversationContext();
    }

    function startRemoteResetObserver() {
        if (remoteResetUnsubscribe) {
            return;
        }
        remoteResetUnsubscribe = store.subscribeSelector(
            (state) => Number(state?.bootstrap?.remoteResetCount || 0),
            handleRemoteResetCountChanged
        );
    }

    function start() {
        if (started) {
            return;
        }
        lifecycleGeneration += 1;
        started = true;
        startRemoteResetObserver();
        startUnreadProjection();
        savedRoomsUnsubscribe = store.subscribeSelector((state) => state.conversations.byId, projectSavedRooms);
        projectSavedRooms();
        startViewportReadSweeper();
        browserRuntime.addEventListener(TEXT_ROOM_MLS_READY_EVENT, handleTextRoomMlsReady);
        textRoomMlsReadyListenerActive = true;
        browserRuntime.addEventListener(TEXT_ROOM_MLS_REBUILDING_EVENT, handleTextRoomMlsRebuilding);
        textRoomMlsRebuildingListenerActive = true;
        install();
        if (installTimer === null && !viewportScrollListenerTarget) {
            const retryInstall = () => {
                installTimer = null;
                bindViewportScrollListener();
                refreshInstalledTargets();
                if (started && !viewportScrollListenerTarget) {
                    installTimer = browserRuntime.scheduleTimeout(retryInstall, 250);
                }
            };
            installTimer = browserRuntime.scheduleTimeout(retryInstall, 250);
        }
    }

    function stop() {
        if (!started) {
            return;
        }
        started = false;
        savedRoomsUnsubscribe?.();
        savedRoomsUnsubscribe = null;
        savedRoomsElement?.remove();
        savedRoomsElement = null;
        lifecycleGeneration += 1;
        latestOpenSequence += 1;
        clearActiveConversationContext();
        if (remoteResetUnsubscribe) {
            remoteResetUnsubscribe();
            remoteResetUnsubscribe = null;
        }
        if (unreadProjectionUnsubscribe) {
            unreadProjectionUnsubscribe();
            unreadProjectionUnsubscribe = null;
        }
        if (roomsListRenderedListenerActive) {
            browserRuntime.removeEventListener(ROOMS_LIST_RENDERED_EVENT, handleRoomsListRendered);
            roomsListRenderedListenerActive = false;
        }
        if (textRoomMlsReadyListenerActive) {
            browserRuntime.removeEventListener(TEXT_ROOM_MLS_READY_EVENT, handleTextRoomMlsReady);
            textRoomMlsReadyListenerActive = false;
        }
        if (textRoomMlsRebuildingListenerActive) {
            browserRuntime.removeEventListener(TEXT_ROOM_MLS_REBUILDING_EVENT, handleTextRoomMlsRebuilding);
            textRoomMlsRebuildingListenerActive = false;
        }
        stopViewportReadSweeper();
        if (installTimer !== null) {
            browserRuntime.clearScheduledTimeout(installTimer);
            installTimer = null;
        }
        refreshInstalledTargets();
    }

    const api = Object.freeze({
        start,
        stop,
        install,
        synchronizeActiveConversation({ signal = null } = {}) {
            const roomId = getActiveRoomId();
            if (!roomId || !getConversation(roomId) || signal?.aborted) return Promise.resolve(null);
            const openSequence = {
                roomId, method: 'synchronizeActiveConversation', sequence: latestOpenSequence,
                generation: lifecycleGeneration, remoteResetCount: Number(getState()?.bootstrap?.remoteResetCount || 0)
            };
            return openShellConversation(getRuntimeChatServices(runtimeObject), roomId, {
                roomId, roomName: getConversation(roomId).title, method: 'synchronizeActiveConversation'
            }, { signal, openSequence });
        },
        openConversation(payload = {}) {
            assertNoRoomCommandAliases(payload, 'Conversation navigation owner openConversation');
            return openShellConversation(getRuntimeChatServices(runtimeObject), payload.roomId, payload);
        },
        joinTextRoom(payload = {}) {
            assertNoRoomCommandAliases(payload, 'Conversation navigation owner joinTextRoom');
            return joinTextRoom(payload.roomId, payload.roomName, payload);
        },
        updateActiveRoom,
        getActiveRoomId,
        joinRoomConversationSilently,
        markAsRead,
        getUnreadCounts,
        setUnread,
        incUnread,
        renderUnreadBadge,
        setMentionFlag,
        clearMentionFlag,
        getMentionMessageId,
        getDiagnostics() {
            refreshInstalledTargets();
            return clone(diagnostics);
        }
    });

    start();
    return api;
}

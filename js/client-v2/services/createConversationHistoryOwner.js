import { EMPTY_MESSAGE_LIST, messageListRows, messageListLength } from '../core/appStore/messagesReducer.js';
import { CONVERSATION_ACCESS_DENIED_CODE } from '../../../shared/e2eeDeliveryContract.mjs';
import { conversationAccessDenial, isLocalHistoryConversation } from '../core/appStore/conversationsReducer.js';
import { createForbiddenRoomDTOFieldSet } from '../../../shared/roomDtoForbiddenFields.mjs';
import { isExpectedPreconditionError, workerLossLogLevel } from '../shared/preconditionErrorCodes.js';

const CONVERSATION_SNAPSHOT_TIMEOUT_MS = 60000;
const BACKGROUND_TEXT_HISTORY_WINDOW_DAYS = 30;
const BACKGROUND_TEXT_HISTORY_PAGE_LIMIT = 100;
const BACKGROUND_TEXT_HISTORY_TIMEOUT_MS = 60000;
const TEXT_ROOM_MLS_READY_EVENT = 'client-v2-text-room-mls-ready';
const DEVICE_IDENTITY_REPLACEMENT_BEGUN_EVENT = 'e2ee-device-identity-replacement-begun';
const ROOM_HISTORY_IMPORTED_EVENT = 'client-v2-room-history-imported';

function requireDependency(value, dependencyName) {
    if (!value) {
        throw new Error(`[ClientV2] createConversationHistoryOwner requires ${dependencyName}`);
    }
}

function normalizeConversationId(value) {
    const normalized = (value || '');
    return normalized || null;
}

function normalizePositiveInteger(value) {
    const numberValue = Number(value);
    return Number.isSafeInteger(numberValue) && numberValue > 0 ? numberValue : null;
}

function normalizeTimestampMs(value) {
    const timestamp = new Date(value || 0).getTime();
    return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null;
}

function normalizeText(value) {
    const normalized = String(value || '').trim();
    return normalized || null;
}

function normalizeKind(value) {
    const normalized = String(value || '').trim().toLowerCase();
    return normalized || null;
}

function resolveOldestLoadedMessageCursor(rows) {
    const messages = Array.isArray(rows) ? rows : [];
    let anchorSequence = null;
    let oldestCreatedAtMs = null;
    for (const message of messages) {
        const sequence = normalizePositiveInteger(message?.e2ee?.groupSequence);
        if (sequence !== null && (anchorSequence === null || sequence < anchorSequence)) {
            anchorSequence = sequence;
        }
        const createdAtMs = normalizeTimestampMs(message?.createdAt);
        if (createdAtMs !== null && (oldestCreatedAtMs === null || createdAtMs < oldestCreatedAtMs)) {
            oldestCreatedAtMs = createdAtMs;
        }
    }
    return Object.freeze({
        anchorSequence,
        oldestCreatedAtMs,
        messageCount: messages.length
    });
}

const FORBIDDEN_ROOM_COMMAND_FIELDS = createForbiddenRoomDTOFieldSet();

function assertNoRoomCommandAliases(options, operationName) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
        throw new Error(`[ClientV2] ${operationName} requires one object payload`);
    }

    const forbidden = Object.keys(options).filter((key) => FORBIDDEN_ROOM_COMMAND_FIELDS.has(key));
    if (forbidden.length > 0) {
        throw new Error(`[ClientV2] ${operationName} rejects room command alias fields: ${forbidden.join(', ')}`);
    }
}

function resolveConversationRoomName(roomName, resolvedConversationRecord) {
    const normalizedRoomName = normalizeText(roomName);
    if (normalizedRoomName) {
        return normalizedRoomName;
    }

    const recordTitle = normalizeText(resolvedConversationRecord?.title);
    if (recordTitle) {
        return recordTitle;
    }

    return 'Conversation';
}

export function createConversationHistoryOwner(options = {}) {
    requireDependency(options.conversationTransport, 'conversationTransport');
    requireDependency(options.assertConversationOpenReady, 'assertConversationOpenReady');
    requireDependency(options.getState, 'getState');
    requireDependency(options.subscribe, 'subscribe');
    requireDependency(options.waitForState, 'waitForState');
    requireDependency(options.dispatch, 'dispatch');
    requireDependency(options.scheduleTimeout, 'scheduleTimeout');
    requireDependency(options.clearScheduledTimeout, 'clearScheduledTimeout');
    requireDependency(options.browserRuntime, 'browserRuntime');
    requireDependency(options.getTextRoomMlsEnrollmentDiagnostics, 'getTextRoomMlsEnrollmentDiagnostics');
    requireDependency(options.pinEncryptedConversationRooms, 'pinEncryptedConversationRooms');

    const conversationTransport = options.conversationTransport;
    const assertConversationOpenReady = options.assertConversationOpenReady;
    const getState = options.getState;
    const waitForState = options.waitForState;
    const dispatch = options.dispatch;
    const scheduleTimeout = options.scheduleTimeout;
    const clearScheduledTimeout = options.clearScheduledTimeout;
    const browserRuntime = options.browserRuntime;
    const getTextRoomMlsEnrollmentDiagnostics = options.getTextRoomMlsEnrollmentDiagnostics;
    const pinEncryptedConversationRooms = options.pinEncryptedConversationRooms;
    const logger = options.logger || null;

    if (typeof assertConversationOpenReady !== 'function') {
        throw new Error('[ClientV2] createConversationHistoryOwner requires assertConversationOpenReady');
    }
    if (typeof getState !== 'function') {
        throw new Error('[ClientV2] createConversationHistoryOwner requires getState');
    }
    if (typeof options.subscribe !== 'function') {
        throw new Error('[ClientV2] createConversationHistoryOwner requires subscribe');
    }
    if (typeof waitForState !== 'function') {
        throw new Error('[ClientV2] createConversationHistoryOwner requires waitForState');
    }
    if (typeof dispatch !== 'function') {
        throw new Error('[ClientV2] createConversationHistoryOwner requires dispatch');
    }
    if (typeof scheduleTimeout !== 'function') {
        throw new Error('[ClientV2] createConversationHistoryOwner requires scheduleTimeout');
    }
    if (typeof clearScheduledTimeout !== 'function') {
        throw new Error('[ClientV2] createConversationHistoryOwner requires clearScheduledTimeout');
    }
    if (typeof getTextRoomMlsEnrollmentDiagnostics !== 'function') {
        throw new Error('[ClientV2] createConversationHistoryOwner requires getTextRoomMlsEnrollmentDiagnostics');
    }
    for (const methodName of ['addEventListener', 'removeEventListener']) {
        if (typeof browserRuntime[methodName] !== 'function') {
            throw new Error(`[ClientV2] createConversationHistoryOwner browserRuntime requires ${methodName}()`);
        }
    }

    const snapshotLoadsByRoom = new Map();
    const remoteHistoryPagesByRoom = new Map();
    const backgroundHistoryPreloadsByRoom = new Map();
    const backgroundHistoryPreloadTokensByRoom = new Map();
    const roomGenerations = new Map();
    const trackedTimeoutIds = new Set();
    let unsubscribeStore = null;
    const localDiscoveries = new Set();
    let generation = 0;
    let started = false;
    let stopped = false;
    let listenerActive = false;
    let resolveStopped;
    const stoppedPromise = new Promise((resolve) => {
        resolveStopped = resolve;
    });

    function isCurrent(operationGeneration) {
        return stopped !== true && generation === operationGeneration;
    }

    function assertUsable() {
        if (stopped) {
            throw new Error('[ClientV2] createConversationHistoryOwner is stopped');
        }
    }

    function raceWithStop(promise) {
        return Promise.race([promise, stoppedPromise]);
    }

    function logClientDebug(message, detail = {}, operationGeneration = generation) {
        if (!isCurrent(operationGeneration)) {
            return;
        }
        if (logger?.client?.debug) {
            logger.client.debug(message, detail);
            return;
        }
        console.debug?.(message, detail);
    }

    function logClientError(message, detail = {}, operationGeneration = generation) {
        if (!isCurrent(operationGeneration)) {
            return;
        }
        if (logger?.client?.error) {
            logger.client.error(message, detail);
            return;
        }
        console.error?.(message, detail);
    }

    function scheduleTrackedTimeout(callback, delayMs) {
        let timeoutId = null;
        timeoutId = scheduleTimeout(() => {
            trackedTimeoutIds.delete(timeoutId);
            callback();
        }, delayMs);
        trackedTimeoutIds.add(timeoutId);
        return timeoutId;
    }

    function clearTrackedTimeout(timeoutId) {
        if (timeoutId === null || timeoutId === undefined) {
            return;
        }
        trackedTimeoutIds.delete(timeoutId);
        clearScheduledTimeout(timeoutId);
    }

    function getRemoteGeneration() {
        return Number(getState()?.bootstrap?.remoteResetCount || 0);
    }

    function isRoomOperationCurrent(operationGeneration, roomId, roomGeneration, remoteGeneration) {
        return isCurrent(operationGeneration) &&
            (roomGenerations.get(roomId) || 0) === roomGeneration &&
            getRemoteGeneration() === remoteGeneration;
    }

    function deliverHistoryResult(result, isPreload) {
        if (result.outcome === 'refused' || result.outcome === 'unavailable') return result;
        switch (result.status) {
            case 'projected':
                return isPreload ? result : result.messages;
            case 'superseded':
            case 'timed-out':
                return result;
            default:
                throw new Error(`[ClientV2] Unknown conversation history outcome: ${result.status}`);
        }
    }

    function consumePreloadResult(result) {
        switch (result.status) {
            case 'projected':
                return result.dto;
            case 'superseded':
            case 'timed-out':
                return null;
            default:
                throw new Error(`[ClientV2] Unknown conversation preload outcome: ${result.status}`);
        }
    }

    function getConversationRecord(state, roomId) {
        return state?.conversations?.byId?.[String(roomId)] || null;
    }

    function getConversationRows(state, roomId) {
        return state?.messages?.byRoomId?.[String(roomId)] ?? EMPTY_MESSAGE_LIST;
    }

    function isMessageHiddenByMutation(state, roomId, messageId) {
        return state?.messages?.mutationIndexByRoomId?.[String(roomId)]?.[messageId]?.protectedFields?.disposition === 'hidden';
    }

    function getMessagesRevision(state) {
        const revision = Number(state?.messages?.revision || 0);
        return Number.isFinite(revision) ? revision : 0;
    }

    function getMessageMutationRevision(state, roomId) {
        return Number(state?.messages?.mutationRevisionByRoomId?.[String(roomId)] || 0);
    }

    function hasLoadedConversationSnapshot(roomId) {
        const conversation = getConversationRecord(getState(), roomId);
        return conversation?.snapshotLoaded === true &&
            conversation?.historyLoaded === true &&
            conversation?.page?.direction === 'latest';
    }

    function hasLoadedRecentHistoryWindow(roomId, cutoffMs) {
        const conversation = getConversationRecord(getState(), roomId);
        if (conversation?.historyFromServer !== true || conversation.snapshotLoadStatus === 'failed') {
            return false;
        }
        if (conversation?.page?.hasMoreBefore === false) {
            return true;
        }
        const cursor = resolveOldestLoadedMessageCursor(messageListRows(getConversationRows(getState(), roomId)));
        return cursor.oldestCreatedAtMs !== null && cursor.oldestCreatedAtMs <= cutoffMs;
    }

    function shouldStartVisibleConversationSnapshotLoad(roomId) {
        const conversation = getConversationRecord(getState(), roomId);
        if (snapshotLoadsByRoom.has(roomId)) {
            return true;
        }
        if (conversation?.snapshotLoadStatus === 'failed' || conversation?.snapshotLoadRefusal) {
            return true;
        }
        if (conversation?.historyLoaded === true && conversation.historyFromServer !== true) {
            return true;
        }
        if (hasLoadedConversationSnapshot(roomId)) {
            return false;
        }
        return messageListLength(getConversationRows(getState(), roomId)) === 0;
    }

    function dispatchCanonicalConversationResponse(
        eventName,
        canonicalName,
        dto,
        operationGeneration,
        baseMessageMutationRevision,
        roomId,
        remoteGeneration,
        historyFromServer
    ) {
        if (!isCurrent(operationGeneration)) {
            return { status: 'superseded', reason: 'owner-retired' };
        }
        if (getRemoteGeneration() !== remoteGeneration) {
            return { status: 'superseded', reason: 'remote-reset' };
        }
        if (
            getMessageMutationRevision(getState(), roomId) !== baseMessageMutationRevision
        ) {
            return { status: 'mutation-rejected' };
        }
        dispatch({
            type: 'chat/inboundEventAccepted',
            payload: {
                source: 'client-v2-conversation-transport',
                eventName,
                canonicalName,
                direction: 'response',
                receivedAt: new Date().toISOString(),
                remoteGeneration,
                baseMessageMutationRevision,
                historyFromServer,
                dto
            }
        });
        return { status: 'accepted' };
    }

    function isBackgroundPreloadTokenActive(roomId, token) {
        return token &&
            isRoomOperationCurrent(token.generation, roomId, token.roomGeneration, token.remoteGeneration) &&
            token.cancelled !== true &&
            backgroundHistoryPreloadTokensByRoom.get(roomId) === token;
    }

    function cancelBackgroundPreload(roomId) {
        const token = backgroundHistoryPreloadTokensByRoom.get(roomId);
        if (token) {
            token.cancelled = true;
            backgroundHistoryPreloadTokensByRoom.delete(roomId);
        }
    }

    function retireRoomStateForRuntimeReset(commandOptions = {}) {
        assertUsable();
        assertNoRoomCommandAliases(commandOptions, 'retireRoomStateForRuntimeReset');
        const roomId = normalizeConversationId(commandOptions.roomId);
        if (!roomId) {
            throw new Error('[ClientV2] retireRoomStateForRuntimeReset requires roomId');
        }
        roomGenerations.set(roomId, (roomGenerations.get(roomId) || 0) + 1);
        cancelBackgroundPreload(roomId);
        dispatch({
            type: 'conversations/roomStateRetiredForRuntimeReset',
            payload: { roomId }
        });
        return snapshotLoadsByRoom.get(roomId)?.settled;
    }

    function resolveConversationContext(commandOptions = {}) {
        assertNoRoomCommandAliases(commandOptions, 'Conversation command');
        const { roomId, roomName, kind } = commandOptions;
        const normalizedRoomId = normalizeConversationId(roomId);
        if (!normalizedRoomId) {
            throw new Error('[ClientV2] Conversation command requires canonical roomId');
        }

        const state = getState() || {};
        const resolvedConversationRecord = state.conversations?.byId?.[normalizedRoomId] || null;
        return {
            roomId: normalizedRoomId,
            roomName: resolveConversationRoomName(roomName, resolvedConversationRecord),
            kind: normalizeKind(kind) || normalizeKind(resolvedConversationRecord?.kind)
        };
    }

    async function waitForMessagesRevision(previousRevision, predicate, waitOptions = {}) {
        await waitForState((state) => {
            const revision = getMessagesRevision(state);
            if (revision <= previousRevision) {
                return null;
            }

            if (typeof predicate !== 'function') {
                return state.messages;
            }

            return predicate(state);
        }, {
            timeoutMs: Number(waitOptions.timeoutMs || 10000),
            description: waitOptions.description || 'message state update'
        });

        return getState().messages;
    }

    async function prepareConversationOpen(commandOptions = {}) {
        assertUsable();
        const operationGeneration = generation;
        const operation = (async () => {
            const context = resolveConversationContext(commandOptions);
            if (isLocalHistoryConversation(getConversationRecord(getState(), context.roomId))) {
                return await prepareLocalConversationOpen(commandOptions);
            }
            const roomGeneration = roomGenerations.get(context.roomId) || 0;
            const remoteGeneration = getRemoteGeneration();
            const isOperationCurrent = () => isRoomOperationCurrent(
                operationGeneration, context.roomId, roomGeneration, remoteGeneration
            );
            if (typeof conversationTransport.assertConversationAccess !== 'function') {
                throw new Error('[ClientV2] conversation transport requires assertConversationAccess');
            }
            const access = await conversationTransport.assertConversationAccess({
                roomId: context.roomId
            });
            if (!isOperationCurrent()) {
                return null;
            }
            if (access.outcome === 'refused') {
                if (access.code === CONVERSATION_ACCESS_DENIED_CODE) {
                    dispatch({ type: 'conversations/accessDenied', payload: { roomId: context.roomId } });
                    if (getConversationRecord(getState(), context.roomId)) return await prepareLocalConversationOpen(commandOptions);
                }
                return access;
            }
            if (access.outcome === 'unavailable') return await prepareLocalConversationOpen(commandOptions);
            const openReadiness = await assertConversationOpenReady({
                roomId: context.roomId,
                roomName: context.roomName,
                kind: context.kind,
                roomType: access.value.roomType,
                encryptionMode: access.value.encryptionMode
            });
            if (openReadiness.outcome === 'refused') return openReadiness;
            if (!isOperationCurrent()) {
                return null;
            }

            if (commandOptions.preload === true) {
                if (getConversationRecord(getState(), context.roomId)?.historyFromServer !== true || !hasLoadedConversationSnapshot(context.roomId)) {
                    const snapshot = await loadConversationSnapshot({
                        ...context,
                        limit: Number(commandOptions.limit || 50),
                        timeoutMs: Number(commandOptions.timeoutMs || CONVERSATION_SNAPSHOT_TIMEOUT_MS),
                        preload: true
                    });
                    if (snapshot?.outcome === 'refused') return snapshot;
                }
            } else if (shouldStartVisibleConversationSnapshotLoad(context.roomId)) {
                const snapshotLoad = loadConversationSnapshot({
                    ...context,
                    limit: Number(commandOptions.limit || 50),
                    timeoutMs: Number(commandOptions.timeoutMs || CONVERSATION_SNAPSHOT_TIMEOUT_MS),
                    preload: false
                });
                if (openReadiness?.encryptedMls === true) {
                    const snapshot = await snapshotLoad;
                    if (snapshot?.outcome === 'refused') return snapshot;
                } else {
                    snapshotLoad.catch((error) => {
                        (workerLossLogLevel(error) === 'debug' ? logClientDebug : logClientError)('[ClientV2] visible conversation snapshot load failed', {
                            roomId: context.roomId,
                            error: error?.message || String(error),
                            code: error?.code || null
                        }, operationGeneration);
                    });
                }
            }

            if (!isOperationCurrent()) {
                return null;
            }
            const conversation = getConversationRecord(getState(), context.roomId);
            if (!conversation) {
                throw new Error(`[ClientV2] Opened conversation ${context.roomId} is missing from state`);
            }

            return conversation;
        })();
        return await raceWithStop(operation);
    }

    async function prepareLocalConversationOpen(commandOptions = {}) {
        assertUsable();
        const { roomId } = resolveConversationContext(commandOptions);
        if (commandOptions.preload !== true && getConversationRecord(getState(), roomId)?.retainedHistoryDrain?.status === 'pending') {
            await conversationTransport.retryRetainedRoomMailbox({ roomId });
        }
        return await loadConversationSnapshot(commandOptions, true);
    }

    async function loadConversationSnapshot(commandOptions = {}, localOnly = false) {
        assertUsable();
        const operationGeneration = generation;
        const operation = (async () => {
            const context = resolveConversationContext(commandOptions);
            const remoteRefusal = conversationAccessDenial(getConversationRecord(getState(), context.roomId));
            if (!localOnly && remoteRefusal) return remoteRefusal;
            if (!localOnly && isLocalHistoryConversation(getConversationRecord(getState(), context.roomId))) {
                return { outcome: 'unavailable', reason: 'conversation-access-unknown' };
            }
            const roomGeneration = roomGenerations.get(context.roomId) || 0;
            const remoteGeneration = getRemoteGeneration();
            let loadRecord = null;
            const isOperationCurrent = () => !commandOptions.signal?.aborted && (localOnly
                ? isRoomOperationCurrent(operationGeneration, context.roomId, loadRecord?.roomGeneration ?? roomGeneration, remoteGeneration)
                : !conversationAccessDenial(getConversationRecord(getState(), context.roomId)) && isRoomOperationCurrent(
                    operationGeneration, context.roomId, roomGeneration, remoteGeneration
                ));
            const superseded = () => ({ status: 'superseded', reason: 'history-authority-changed' });
            const limit = Number(commandOptions.limit || 50);
            const isPreload = commandOptions.preload === true;
            if (!isPreload) {
                cancelBackgroundPreload(context.roomId);
            }
            const timeoutMs = Number(commandOptions.timeoutMs || CONVERSATION_SNAPSHOT_TIMEOUT_MS);
            let loadStage = 'created';

            const setSnapshotLoadState = (status, stage, error = null, refusal = null) => {
                if (!isOperationCurrent()) {
                    return;
                }
                if (localOnly && getConversationRecord(getState(), context.roomId)?.snapshotLoadRefusal) {
                    return;
                }
                dispatch({
                    type: 'conversations/snapshotLoadStateChanged',
                    payload: {
                        roomId: context.roomId,
                        status,
                        stage,
                        refusal,
                        error: error
                            ? { message: error?.message || String(error), code: error?.code || null }
                            : null
                    }
                });
            };
            if (localOnly && conversationAccessDenial(getConversationRecord(getState(), context.roomId))) {
                await Promise.all(remoteHistoryPagesByRoom.get(context.roomId) ?? []);
                if (!isOperationCurrent()) return superseded();
            }
            const existingLoad = snapshotLoadsByRoom.get(context.roomId);
            if (existingLoad) {
                if (existingLoad.localOnly !== localOnly || existingLoad.anchorSequence !== (commandOptions.anchorSequence ?? null) || existingLoad.roomGeneration !== roomGeneration || existingLoad.remoteGeneration !== remoteGeneration || existingLoad.signal?.aborted || (!localOnly && existingLoad.localOnly)) {
                    await existingLoad.settled;
                    return isOperationCurrent() ? await loadConversationSnapshot(commandOptions, localOnly) : superseded();
                }
                if (existingLoad.outcome?.status === 'timed-out') {
                    if (!isPreload) {
                        setSnapshotLoadState('failed', 'snapshot-timeout');
                    }
                    return existingLoad.outcome;
                }
                if (!isPreload) {
                    existingLoad.promote();
                }
                return deliverHistoryResult(await existingLoad.promise, isPreload);
            }
            loadRecord = {
                promise: null,
                localOnly,
                anchorSequence: commandOptions.anchorSequence ?? null,
                signal: commandOptions.signal,
                roomGeneration,
                remoteGeneration,
                settled: null,
                outcome: null,
                preload: isPreload,
                visible: !isPreload,
                denied: false,
                promote() {
                    if (this.visible || !isOperationCurrent() || this.outcome !== null) {
                        return;
                    }
                    this.preload = false;
                    this.visible = true;
                    setSnapshotLoadState('loading', loadStage);
                }
            };
            const canPublish = () => !loadRecord.denied && isOperationCurrent() && loadRecord.outcome?.status !== 'timed-out';
            const unavailable = () => loadRecord.outcome?.status === 'timed-out'
                ? loadRecord.outcome
                : superseded();
            const settleLocalUnavailable = (result) => {
                if (!canPublish()) return unavailable();
                const refusal = getConversationRecord(getState(), context.roomId)?.snapshotLoadRefusal;
                if (refusal && !conversationAccessDenial(getConversationRecord(getState(), context.roomId))) return refusal;
                setSnapshotLoadState('idle', 'local-history');
                return result;
            };
            snapshotLoadsByRoom.set(context.roomId, loadRecord);

            const rawLoadPromise = (async () => {
                for (let attempt = 1; attempt <= 2; attempt += 1) {
                    if (!canPublish()) {
                        return unavailable();
                    }
                    const previousRevision = getMessagesRevision(getState());
                    const baseMessageMutationRevision = getMessageMutationRevision(getState(), context.roomId);
                    let snapshot;
                    let localUnresolved = null;
                    try {
                        loadStage = localOnly ? 'local-history' : 'transport-loadSnapshot';
                        if (loadRecord.visible && !localOnly) {
                            setSnapshotLoadState('loading', loadStage);
                        }
                        if (localOnly) {
                            const conversation = getConversationRecord(getState(), context.roomId);
                            snapshot = conversation?.encryptionMode === 'mls_v2' || conversation?.retainedHistoryDrain !== undefined
                                ? commandOptions.anchorSequence === undefined
                                    ? await conversationTransport.loadLocalSnapshot({ roomId: context.roomId, limit })
                                    : await conversationTransport.loadLocalHistoryPage({ roomId: context.roomId, limit, anchorSequence: commandOptions.anchorSequence })
                                : null;
                        } else {
                            snapshot = await conversationTransport.loadSnapshot({
                                roomId: context.roomId,
                                limit,
                                preferCachedRoomContext: isPreload
                            });
                        }
                    } catch (error) {
                        if (!isCurrent(operationGeneration) || loadRecord.outcome?.status === 'timed-out') {
                            return unavailable();
                        }
                        const wrapped = new Error(
                            `[ClientV2] loadConversationSnapshot failed for roomId=${context.roomId}: ${error?.message || String(error)}`,
                            { cause: error }
                        );
                        wrapped.code = error?.code;
                        wrapped.details = error?.details;
                        throw wrapped;
                    }
                    if (!canPublish()) {
                        return unavailable();
                    }
                    if (localOnly) {
                        if (snapshot?.outcome === 'unavailable') {
                            return settleLocalUnavailable(snapshot);
                        }
                        const unresolved = await conversationTransport.readLocalUnresolvedMessages({ roomId: context.roomId });
                        if (unresolved?.outcome === 'refused') return unresolved;
                        if (unresolved?.outcome === 'unavailable') {
                            return settleLocalUnavailable(unresolved);
                        }
                        if (!canPublish()) return unavailable();
                        localUnresolved = unresolved;
                        if (!snapshot) {
                            dispatch({ type: 'messages/pendingRestored', payload: { roomId: context.roomId, rows: localUnresolved } });
                            setSnapshotLoadState('idle', 'local-history');
                            return { status: 'projected', messages: getState().messages };
                        }
                        snapshot = {
                            ...snapshot,
                            page: commandOptions.anchorSequence === undefined && !isLocalHistoryConversation(getConversationRecord(getState(), context.roomId))
                                ? { ...snapshot.page, hasMoreBefore: snapshot.page.hasMoreBefore || getConversationRecord(getState(), context.roomId)?.page?.hasMoreBefore !== false }
                                : snapshot.page
                        };
                    }
                    if (snapshot.outcome === 'refused') {
                        if (snapshot.code === CONVERSATION_ACCESS_DENIED_CODE) {
                            dispatch({ type: 'conversations/accessDenied', payload: { roomId: context.roomId } });
                        } else if (loadRecord.visible) {
                            setSnapshotLoadState('idle', 'refused', null, snapshot);
                        }
                        return snapshot;
                    }
                    loadStage = 'dispatch-snapshot';
                    const projectionMutationRevision = attempt === 1
                        ? baseMessageMutationRevision
                        : getMessageMutationRevision(getState(), context.roomId);
                    const acceptance = dispatchCanonicalConversationResponse(
                        localOnly && commandOptions.anchorSequence !== undefined ? 'encryptedRoomConversationHistoryPage' : 'encryptedRoomConversationSnapshot',
                        localOnly && commandOptions.anchorSequence !== undefined ? 'EncryptedRoomConversationHistoryPageDTO' : 'EncryptedRoomConversationSnapshotDTO',
                        snapshot,
                        operationGeneration,
                        projectionMutationRevision,
                        context.roomId,
                        remoteGeneration,
                        !localOnly
                    );
                    if (acceptance.status === 'superseded') {
                        return acceptance;
                    }
                    if (acceptance.status === 'mutation-rejected') {
                        continue;
                    }
                    const expectedMessageIds = snapshot.messages
                        .map((message) => normalizeConversationId(message.id))
                        .filter(Boolean);
                    loadStage = 'wait-for-message-revision';
                    const settledMessages = await waitForMessagesRevision(previousRevision, (state) => {
                        if (!canPublish()) {
                            return state.messages;
                        }
                        const rows = getConversationRows(state, context.roomId);
                        const conversation = getConversationRecord(state, context.roomId);
                        if (conversation?.snapshotLoaded !== true) {
                            return null;
                        }
                        const rowIds = new Set(messageListRows(rows).map((message) => normalizeConversationId(message?.id)).filter(Boolean));
                        return expectedMessageIds.every((messageId) => rowIds.has(messageId) || isMessageHiddenByMutation(state, context.roomId, messageId))
                            ? state.messages
                            : null;
                    }, {
                        timeoutMs,
                        description: `conversation snapshot for ${context.roomId}`
                    });
                    if (!canPublish()) {
                        return unavailable();
                    }
                    if (localOnly) {
                        dispatch({ type: 'messages/pendingRestored', payload: { roomId: context.roomId, rows: localUnresolved } });
                        const refusal = getConversationRecord(getState(), context.roomId)?.snapshotLoadRefusal;
                        if (refusal && !conversationAccessDenial(getConversationRecord(getState(), context.roomId))) return refusal;
                        setSnapshotLoadState('idle', 'local-history');
                        return { status: 'projected', dto: snapshot, messages: settledMessages };
                    }
                    loadStage = 'read-unresolved-messages';
                    const unresolved = await conversationTransport.readUnresolvedMessages({ roomId: context.roomId });
                    if (unresolved?.outcome === 'refused') return unresolved;
                    if (!canPublish()) {
                        return unavailable();
                    }
                    dispatch({ type: 'messages/pendingRestored', payload: { roomId: context.roomId, rows: unresolved } });
                    return { status: 'projected', dto: snapshot, messages: settledMessages };
                }
                throw new Error('[ClientV2] Snapshot attempts exhausted without a disposition');
            })();
            loadRecord.settled = rawLoadPromise.then(() => {}, () => {}).then(() => {
                if (snapshotLoadsByRoom.get(context.roomId) === loadRecord) {
                    snapshotLoadsByRoom.delete(context.roomId);
                }
            });
            let timeoutId;
            const timeoutPromise = localOnly ? null : new Promise((resolve) => {
                timeoutId = scheduleTrackedTimeout(() => {
                    loadRecord.outcome = { status: 'timed-out' };
                    setSnapshotLoadState('failed', 'snapshot-timeout');
                    resolve(loadRecord.outcome);
                }, timeoutMs);
            });
            loadRecord.promise = (localOnly ? rawLoadPromise : Promise.race([rawLoadPromise, timeoutPromise])).then((result) => {
                loadRecord.outcome = result;
                return result;
            }).catch((error) => {
                if (isOperationCurrent()) {
                    setSnapshotLoadState('failed', loadStage, error);
                }
                throw error;
            }).finally(() => {
                clearTrackedTimeout(timeoutId);
            });
            return deliverHistoryResult(await loadRecord.promise, isPreload);
        })();
        return await raceWithStop(operation);
    }

    async function loadConversationHistory(commandOptions = {}) {
        assertUsable();
        const operationGeneration = generation;
        const operation = (async () => {
            const context = resolveConversationContext(commandOptions);
            const refusal = conversationAccessDenial(getConversationRecord(getState(), context.roomId));
            if (refusal) return refusal;
            if (isLocalHistoryConversation(getConversationRecord(getState(), context.roomId))) return { outcome: 'unavailable', reason: 'conversation-access-unknown' };
            const roomGeneration = roomGenerations.get(context.roomId) || 0;
            const remoteGeneration = getRemoteGeneration();
            const isOperationCurrent = () => !conversationAccessDenial(getConversationRecord(getState(), context.roomId)) && isRoomOperationCurrent(
                operationGeneration, context.roomId, roomGeneration, remoteGeneration
            );
            const superseded = () => ({ status: 'superseded', reason: 'history-authority-changed' });
            const limit = Number(commandOptions.limit || 50);
            const isPreload = commandOptions.preload === true;
            const anchorSequence = normalizePositiveInteger(commandOptions.anchorSequence ?? commandOptions.anchorMessageId);
            if (!anchorSequence) {
                return await loadConversationSnapshot(commandOptions);
            }
            const previousRevision = getMessagesRevision(getState());
            const rawPage = conversationTransport.loadHistoryPage({
                roomId: context.roomId,
                limit,
                anchorSequence,
                preferCachedRoomContext: isPreload
            });
            const pages = remoteHistoryPagesByRoom.get(context.roomId) ?? new Set();
            remoteHistoryPagesByRoom.set(context.roomId, pages);
            const settled = rawPage.then(() => {}, () => {}).then(() => {
                pages.delete(settled);
                if (pages.size === 0 && remoteHistoryPagesByRoom.get(context.roomId) === pages) remoteHistoryPagesByRoom.delete(context.roomId);
            });
            pages.add(settled);
            const historyResult = await rawPage;
            if (!isOperationCurrent()) {
                return superseded();
            }
            if (historyResult.outcome === 'refused') {
                if (historyResult.code === CONVERSATION_ACCESS_DENIED_CODE) dispatch({ type: 'conversations/accessDenied', payload: { roomId: context.roomId } });
                return historyResult;
            }
            const acceptance = dispatchCanonicalConversationResponse(
                'encryptedRoomConversationHistoryPage',
                'EncryptedRoomConversationHistoryPageDTO',
                historyResult,
                operationGeneration,
                getMessageMutationRevision(getState(), context.roomId),
                context.roomId,
                remoteGeneration,
                true
            );
            if (acceptance.status === 'superseded') {
                return acceptance;
            }
            const expectedMessageIds = historyResult.messages
                .map((message) => normalizeConversationId(message.id))
                .filter(Boolean);
            const settledMessages = await waitForMessagesRevision(previousRevision, (state) => {
                if (!isOperationCurrent()) {
                    return state.messages;
                }
                const rows = getConversationRows(state, context.roomId);
                const rowIds = new Set(messageListRows(rows).map((message) => normalizeConversationId(message?.id)).filter(Boolean));
                return expectedMessageIds.every((messageId) => rowIds.has(messageId) || isMessageHiddenByMutation(state, context.roomId, messageId)) &&
                    getConversationRecord(state, context.roomId)?.historyLoaded === true
                    ? state.messages
                    : null;
            }, {
                timeoutMs: Number(commandOptions.timeoutMs || 10000),
                description: `conversation history page for ${context.roomId}`
            });
            if (!isOperationCurrent()) {
                return superseded();
            }
            return deliverHistoryResult({ status: 'projected', dto: historyResult, messages: settledMessages }, isPreload);
        })();
        return await raceWithStop(operation);
    }

    async function preloadRecentConversationHistory(commandOptions = {}) {
        assertUsable();
        const operationGeneration = generation;
        const operation = (async () => {
            assertNoRoomCommandAliases(commandOptions, 'preloadRecentConversationHistory');
            const roomId = normalizeConversationId(commandOptions.roomId);
            if (!roomId) {
                throw new Error('[ClientV2] preloadRecentConversationHistory requires roomId');
            }
            const refusal = conversationAccessDenial(getConversationRecord(getState(), roomId));
            if (refusal) return refusal;
            if (isLocalHistoryConversation(getConversationRecord(getState(), roomId))) return { outcome: 'unavailable', reason: 'conversation-access-unknown' };
            const roomGeneration = roomGenerations.get(roomId) || 0;
            const remoteGeneration = getRemoteGeneration();
            const existingPreload = backgroundHistoryPreloadsByRoom.get(roomId);
            if (existingPreload) {
                const existingToken = backgroundHistoryPreloadTokensByRoom.get(roomId);
                if (existingToken?.roomGeneration !== roomGeneration || existingToken?.remoteGeneration !== remoteGeneration) {
                    await existingPreload;
                    return isRoomOperationCurrent(operationGeneration, roomId, roomGeneration, remoteGeneration)
                        ? await preloadRecentConversationHistory(commandOptions)
                        : null;
                }
                return await existingPreload;
            }
            const preloadToken = {
                roomId,
                generation: operationGeneration,
                roomGeneration,
                remoteGeneration,
                cancelled: false,
                createdAt: Date.now()
            };
            backgroundHistoryPreloadTokensByRoom.set(roomId, preloadToken);

            const preloadPromise = (async () => {
                const startedAtMs = Date.now();
                const windowDays = BACKGROUND_TEXT_HISTORY_WINDOW_DAYS;
                const cutoffMs = Date.now() - windowDays * 24 * 60 * 60 * 1000;
                if (!isBackgroundPreloadTokenActive(roomId, preloadToken)) {
                    return {
                        roomId,
                        skipped: true,
                        reason: 'background-preload-cancelled',
                        windowDays,
                        source: 'client-v2-background-text-history-preload'
                    };
                }
                if (hasLoadedRecentHistoryWindow(roomId, cutoffMs)) {
                    return {
                        roomId,
                        skipped: true,
                        reason: 'recent-history-window-already-loaded',
                        windowDays,
                        source: 'client-v2-background-text-history-preload'
                    };
                }

                const existingConversation = getConversationRecord(getState(), roomId);
                const roomName = resolveConversationRoomName(commandOptions.roomName, existingConversation);
                const snapshotStartedAtMs = Date.now();
                let loadedPageCount = 0;
                let lastAnchorSequence = null;
                let hasMoreBefore = false;
                const loadedMessages = [];

                const snapshotResult = await loadConversationSnapshot({
                    roomId,
                    roomName,
                    kind: 'chat',
                    limit: BACKGROUND_TEXT_HISTORY_PAGE_LIMIT,
                    timeoutMs: BACKGROUND_TEXT_HISTORY_TIMEOUT_MS,
                    preload: true,
                });
                if (snapshotResult?.outcome === 'refused') return snapshotResult;
                if (!isBackgroundPreloadTokenActive(roomId, preloadToken)) {
                    return {
                        roomId,
                        skipped: true,
                        reason: 'background-preload-cancelled',
                        windowDays,
                        source: 'client-v2-background-text-history-preload'
                    };
                }
                const notProjected = () => ({
                    roomId,
                    skipped: true,
                    reason: 'history-not-projected',
                    windowDays,
                    source: 'client-v2-background-text-history-preload'
                });
                const snapshot = consumePreloadResult(snapshotResult);
                if (snapshot === null) {
                    return notProjected();
                }
                loadedMessages.push(...snapshot.messages);
                hasMoreBefore = snapshot.page.hasMoreBefore === true;
                let pageAnchorSequence = normalizePositiveInteger(snapshot.page.oldestGroupSequence);
                loadedPageCount += 1;
                const snapshotLoadMs = Date.now() - snapshotStartedAtMs;
                let historyPaginationMs = 0;

                while (true) {
                    if (!isBackgroundPreloadTokenActive(roomId, preloadToken)) {
                        break;
                    }
                    if (hasMoreBefore !== true) {
                        break;
                    }

                    const cursor = resolveOldestLoadedMessageCursor(loadedMessages);
                    if (cursor.oldestCreatedAtMs !== null && cursor.oldestCreatedAtMs <= cutoffMs) {
                        break;
                    }
                    const anchorSequence = pageAnchorSequence === null
                        ? cursor.anchorSequence
                        : pageAnchorSequence;
                    if (anchorSequence === null || anchorSequence === lastAnchorSequence) {
                        break;
                    }

                    lastAnchorSequence = anchorSequence;
                    const historyPageStartedAtMs = Date.now();
                    const historyPageResult = await loadConversationHistory({
                        roomId,
                        roomName,
                        kind: 'chat',
                        limit: BACKGROUND_TEXT_HISTORY_PAGE_LIMIT,
                        anchorSequence,
                        timeoutMs: BACKGROUND_TEXT_HISTORY_TIMEOUT_MS,
                        preload: true,
                    });
                    if (historyPageResult?.outcome === 'refused') return historyPageResult;
                    if (!isBackgroundPreloadTokenActive(roomId, preloadToken)) {
                        return {
                            roomId,
                            skipped: true,
                            reason: 'background-preload-cancelled',
                            windowDays,
                            source: 'client-v2-background-text-history-preload'
                        };
                    }
                    const historyPage = consumePreloadResult(historyPageResult);
                    if (historyPage === null) {
                        return notProjected();
                    }
                    loadedMessages.push(...historyPage.messages);
                    hasMoreBefore = historyPage.page.hasMoreBefore === true;
                    pageAnchorSequence = normalizePositiveInteger(historyPage.page.oldestGroupSequence);
                    historyPaginationMs += Date.now() - historyPageStartedAtMs;
                    loadedPageCount += 1;
                }

                const finalCursor = resolveOldestLoadedMessageCursor(loadedMessages);
                logClientDebug('[ClientV2] background text conversation history preload finished', {
                    roomId,
                    roomName,
                    windowDays,
                    loadedPageCount,
                    messageCount: finalCursor.messageCount,
                    oldestLoadedAt: finalCursor.oldestCreatedAtMs !== null
                        ? new Date(finalCursor.oldestCreatedAtMs).toISOString()
                        : null,
                    snapshotLoadMs,
                    historyPaginationMs,
                    elapsedMs: Date.now() - startedAtMs
                }, operationGeneration);
                return {
                    roomId,
                    skipped: false,
                    windowDays,
                    loadedPageCount,
                    messageCount: finalCursor.messageCount,
                    source: 'client-v2-background-text-history-preload'
                };
            })().finally(() => {
                if (!isCurrent(operationGeneration)) {
                    return;
                }
                if (backgroundHistoryPreloadsByRoom.get(roomId) === preloadPromise) {
                    backgroundHistoryPreloadsByRoom.delete(roomId);
                }
                if (backgroundHistoryPreloadTokensByRoom.get(roomId) === preloadToken) {
                    backgroundHistoryPreloadTokensByRoom.delete(roomId);
                }
            });

            if (isCurrent(operationGeneration)) {
                backgroundHistoryPreloadsByRoom.set(roomId, preloadPromise);
            }
            return await preloadPromise;
        })();
        return await raceWithStop(operation);
    }

    function scheduleBackgroundTextHistoryPreload(detail = {}, fallbackSource = 'text-room-mls-ready') {
        const operationGeneration = generation;
        const roomId = (detail?.roomId || '');
        if (!roomId || !isCurrent(operationGeneration)) {
            return;
        }
        preloadRecentConversationHistory({
            roomId,
            roomName: typeof detail.roomName === 'string' ? detail.roomName : null,
            source: typeof detail.source === 'string' ? detail.source : fallbackSource
        }).catch((error) => {
            const expected = error?.code === 'E2EE_MAILBOX_TARGETS_EMPTY' || isExpectedPreconditionError(error);
            const logFailure = expected ? logClientDebug : logClientError;
            logFailure('[ClientV2] background text history preload failed after MLS ready', {
                roomId,
                source: typeof detail.source === 'string' ? detail.source : fallbackSource,
                error: error?.message || String(error),
                code: error?.code || null
            }, operationGeneration);
        });
    }

    function handleTextRoomMlsReady(event) {
        scheduleBackgroundTextHistoryPreload(event?.detail, TEXT_ROOM_MLS_READY_EVENT);
    }

    async function loadLocalConversationHistory(request) {
        if (!request || Object.keys(request).sort().join(',') !== 'anchorSequence,limit,roomId'
            || !Number.isSafeInteger(request.anchorSequence) || request.anchorSequence < 1
            || !Number.isSafeInteger(request.limit) || request.limit < 1) {
            throw new Error('[ClientV2] Local history page requires roomId, limit and anchorSequence');
        }
        return await loadConversationSnapshot(request, true);
    }

    function discoverLocalRooms() {
        if (stopped) return;
        const operationGeneration = generation;
        const remoteGeneration = getRemoteGeneration();
        const operation = (async () => {
            const rooms = await conversationTransport.listLocalHistoryRooms();
            if (!isCurrent(operationGeneration) || remoteGeneration !== getRemoteGeneration() || rooms?.outcome === 'unavailable') return;
            await pinEncryptedConversationRooms(rooms);
            if (!isCurrent(operationGeneration) || remoteGeneration !== getRemoteGeneration()) return;
            for (const roomId of rooms) {
                const conversation = getConversationRecord(getState(), roomId);
                if (conversation && conversation.encryptionMode !== null) continue;
                dispatch({ type: 'conversations/upserted', payload: {
                    roomId, title: `Saved conversation (${roomId})`, kind: 'chat', localHistoryOnly: true,
                    mlsReadiness: 'sync_pending', ...conversation, encryptionMode: 'mls_v2', source: 'client-v2-local-history', owner: 'client-v2-conversation-history-owner'
                } });
                const state = getState();
                if (state.conversations.directoryComplete === true && !state.directory.rooms.some((room) => room.roomId === roomId)) {
                    dispatch({ type: 'conversations/accessDenied', payload: { roomId } });
                }
            }
        })();
        localDiscoveries.add(operation);
        operation.catch((error) => {
            if (!isCurrent(operationGeneration) || remoteGeneration !== getRemoteGeneration()) return;
            (workerLossLogLevel(error) === 'debug' ? logClientDebug : logClientError)('[ClientV2] Local conversation discovery failed', {
                error: error?.message || String(error), code: error?.code || null
            }, operationGeneration);
        }).finally(() => localDiscoveries.delete(operation));
    }

    function handleAccessChanged(state, previousState) {
        for (const [roomId, conversation] of Object.entries(state.conversations?.byId ?? {})) {
            if (conversationAccessDenial(conversation) && !conversationAccessDenial(getConversationRecord(previousState, roomId))) {
                roomGenerations.set(roomId, (roomGenerations.get(roomId) || 0) + 1);
                const localLoad = snapshotLoadsByRoom.get(roomId);
                if (localLoad?.localOnly) localLoad.roomGeneration = roomGenerations.get(roomId);
                cancelBackgroundPreload(roomId);
            }
        }
        for (const [roomId, load] of snapshotLoadsByRoom) {
            if (!load.localOnly && conversationAccessDenial(getConversationRecord(state, roomId))) {
                load.denied = true;
                cancelBackgroundPreload(roomId);
            }
        }
        for (const roomId of backgroundHistoryPreloadTokensByRoom.keys()) {
            if (conversationAccessDenial(getConversationRecord(state, roomId))) cancelBackgroundPreload(roomId);
        }
    }

    function handleRoomHistoryImported(event) {
        discoverLocalRooms();
        const roomId = normalizeConversationId(event?.detail?.roomId);
        if (roomId && !stopped && event?.detail?.retainedDrain) dispatch({
            type: 'conversations/retainedHistoryDrainChanged',
            payload: { roomId, ...event.detail.retainedDrain }
        });
        if (!roomId || stopped) {
            return;
        }
        if (!hasLoadedConversationSnapshot(roomId) && !snapshotLoadsByRoom.has(roomId)) {
            return;
        }
        roomGenerations.set(roomId, (roomGenerations.get(roomId) || 0) + 1);
        cancelBackgroundPreload(roomId);
        loadConversationSnapshot({ roomId, preload: true }, event?.detail?.retainedDrain?.status !== undefined && event.detail.retainedDrain.status !== 'complete' || isLocalHistoryConversation(getConversationRecord(getState(), roomId))).catch((error) => {
            const logFailure = isExpectedPreconditionError(error) ? logClientDebug : logClientError;
            logFailure('[ClientV2] conversation snapshot reload after history import failed', {
                roomId,
                error: error?.message || String(error),
                code: error?.code || null
            });
        });
    }

    function retireIdentityScopedLoads() {
        generation += 1;
        for (const roomId of backgroundHistoryPreloadTokensByRoom.keys()) {
            cancelBackgroundPreload(roomId);
        }
        for (const [roomId, load] of snapshotLoadsByRoom) {
            if (!load.localOnly) snapshotLoadsByRoom.delete(roomId);
        }
        backgroundHistoryPreloadsByRoom.clear();
        backgroundHistoryPreloadTokensByRoom.clear();
    }

    function handleDeviceIdentityReplacementBegun() {
        if (stopped) {
            return;
        }
        retireIdentityScopedLoads();
    }

    function start() {
        if (stopped) {
            throw new Error('[ClientV2] createConversationHistoryOwner cannot restart after stop');
        }
        if (started) {
            return;
        }
        started = true;
        browserRuntime.addEventListener(TEXT_ROOM_MLS_READY_EVENT, handleTextRoomMlsReady);
        browserRuntime.addEventListener(ROOM_HISTORY_IMPORTED_EVENT, handleRoomHistoryImported);
        browserRuntime.addEventListener(DEVICE_IDENTITY_REPLACEMENT_BEGUN_EVENT, handleDeviceIdentityReplacementBegun);
        browserRuntime.addEventListener('e2ee-device-identity-ready', discoverLocalRooms);
        browserRuntime.addEventListener('e2ee-local-profile-ready', discoverLocalRooms);
        unsubscribeStore = options.subscribe(handleAccessChanged);
        discoverLocalRooms();
        listenerActive = true;

        const textRoomMlsDiagnostics = getTextRoomMlsEnrollmentDiagnostics();
        if (Array.isArray(textRoomMlsDiagnostics?.rooms)) {
            for (const room of textRoomMlsDiagnostics.rooms) {
                if (room?.status === 'ready') {
                    scheduleBackgroundTextHistoryPreload({
                        roomId: room.roomId,
                        roomName: room.roomName,
                        source: 'existing-text-room-mls-ready-diagnostic'
                    });
                }
            }
        }
    }

    function stop() {
        if (stopped) {
            return;
        }
        stopped = true;
        unsubscribeStore?.();
        unsubscribeStore = null;
        browserRuntime.removeEventListener('e2ee-device-identity-ready', discoverLocalRooms);
        browserRuntime.removeEventListener('e2ee-local-profile-ready', discoverLocalRooms);
        if (listenerActive) {
            browserRuntime.removeEventListener(TEXT_ROOM_MLS_READY_EVENT, handleTextRoomMlsReady);
            browserRuntime.removeEventListener(ROOM_HISTORY_IMPORTED_EVENT, handleRoomHistoryImported);
            browserRuntime.removeEventListener(DEVICE_IDENTITY_REPLACEMENT_BEGUN_EVENT, handleDeviceIdentityReplacementBegun);
            listenerActive = false;
        }
        for (const timeoutId of trackedTimeoutIds) {
            clearScheduledTimeout(timeoutId);
        }
        trackedTimeoutIds.clear();
        const pending = [...localDiscoveries, ...[...snapshotLoadsByRoom.values()].filter((load) => load.localOnly).map((load) => load.settled)];
        retireIdentityScopedLoads();
        resolveStopped(null);
        if (pending.length > 0) return Promise.all(pending);
    }

    function getDiagnostics() {
        return Object.freeze({
            started,
            stopped,
            generation,
            listenerActive,
            snapshotLoadRoomIds: Object.freeze([...snapshotLoadsByRoom.keys()].sort()),
            backgroundPreloadRoomIds: Object.freeze([...backgroundHistoryPreloadsByRoom.keys()].sort()),
            backgroundPreloadTokenRoomIds: Object.freeze([...backgroundHistoryPreloadTokensByRoom.keys()].sort()),
            trackedTimerCount: trackedTimeoutIds.size
        });
    }

    return Object.freeze({
        start,
        stop,
        retireRoomStateForRuntimeReset,
        prepareConversationOpen,
        prepareLocalConversationOpen,
        loadConversationSnapshot,
        loadConversationHistory,
        loadLocalConversationHistory,
        preloadRecentConversationHistory,
        getDiagnostics
    });
}

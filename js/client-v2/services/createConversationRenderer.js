import { openMessageEditor } from '../ui/openMessageEditor.js';
import { EMPTY_MESSAGE_LIST, messageListLength, messageAt, messageListRows, iterateMessageList, findMessage, findMessageReference, setMessageReference, messageReferenceChange, indexMessageReferences } from '../core/appStore/messagesReducer.js';
import { SENDER_COMMAND_LIMIT } from '../core/kernel/commandTraceMetadata.js';
import { sortConversationRows, getMessageSortTime, compareMessageIds } from '../core/appStore/internal.js';
import { conversationAccessDenial, conversationRemovedByAdmin, isLocalHistoryConversation } from '../core/appStore/conversationsReducer.js';
import { describeBlockedConversation, describeConversationRefusal, describeHistoryLoadFailure, describeIdentityRootAcceptanceFailure } from '../shared/commandResultCopy.js';
import { isExpectedPreconditionError, RETAINED_ROOM_HISTORY_PENDING_CODE, workerLossLogLevel } from '../shared/preconditionErrorCodes.js';
import { isConversationMlsReadinessBlocked } from '../core/appStore/conversationsReducer.js';

function setDatasetValue(element, key, value) {
    if (element.dataset[key] !== value) element.dataset[key] = value;
}

function setControlDisabled(control, value) {
    if (control.disabled !== value) control.disabled = value;
    if (control.getAttribute('aria-disabled') !== String(value)) control.setAttribute('aria-disabled', String(value));
}

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function normalizeId(value) {
    const normalized = (value ?? '');
    return normalized || null;
}

function firstNonEmptyString(values, defaultValue) {
    for (const value of values) {
        const normalized = String(value ?? '').trim();
        if (normalized) {
            return normalized;
        }
    }
    return defaultValue;
}

function getConversationTitle(conversation, roomId) {
    return firstNonEmptyString([
        conversation?.title,
        conversation?.roomTitle,
        conversation?.name,
        conversation?.roomName
    ], roomId || 'Conversation');
}

function getPollVoteRoomId(optionElement, messageElement, messagesList) {
    const optionRoomId = normalizeId(optionElement.dataset?.roomId);
    if (optionRoomId) {
        return optionRoomId;
    }

    const messageRoomId = normalizeId(messageElement?.dataset?.roomId);
    if (messageRoomId) {
        return messageRoomId;
    }

    return normalizeId(messagesList.dataset?.roomId);
}

function groupingUserId(message) {
    return ['sender-mismatch', 'sender-removed'].includes(message?.e2ee?.decryptionState) ? null : normalizeId(message?.userId);
}

function getTypingDisplayName(entry) {
    return firstNonEmptyString([
        entry.userDisplayName
    ], entry.userId || 'Someone');
}

function getTypingSingleLabel(names) {
    if (names[0]) {
        return names[0];
    }
    return 'Someone';
}

function resolveDatasetOwner(element) {
    if (element?.dataset?.clientV2Owner) {
        return element.dataset.clientV2Owner;
    }
    if (element?.dataset?.renderOwner) {
        return element.dataset.renderOwner;
    }
    return null;
}

function getFirstUnreadTargetId(conversation, messagesList, recentOpenFirstUnreadTargetId) {
    const conversationFirstUnreadMessageId = normalizeId(conversation?.firstUnreadMessageId);
    if (conversationFirstUnreadMessageId) {
        return conversationFirstUnreadMessageId;
    }

    const listFirstUnreadMessageId = normalizeId(messagesList?.dataset?.firstUnreadMessageId);
    if (listFirstUnreadMessageId) {
        return listFirstUnreadMessageId;
    }

    return recentOpenFirstUnreadTargetId;
}

function mergeMessageRows(committed, pending) {
    let result = committed;
    let committedPrefixLength = messageListLength(committed);
    for (const row of sortConversationRows(pending)) {
        const time = getMessageSortTime(row);
        const compare = other => time - getMessageSortTime(other) || compareMessageIds(row.id, other.id);
        if (messageListLength(result) === 0 || compare(messageAt(result, messageListLength(result) - 1)) >= 0) {
            result = setMessageReference(result, messageListLength(result), row);
            continue;
        }
        let low = 0;
        let high = messageListLength(result);
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (compare(messageAt(result, middle)) >= 0) low = middle + 1;
            else high = middle;
        }
        const reordered = messageListRows(result);
        reordered.splice(low, 0, row);
        result = indexMessageReferences(reordered);
        committedPrefixLength = Math.min(committedPrefixLength, low);
    }
    return { messages: result, committedPrefixLength };
}

const MESSAGE_LIST_TRANSIENT_SELECTOR = [
    '[data-blocked-room-notice="1"]',
    '[data-empty-fallback="1"]',
    '[data-history-loading="1"]',
    '[data-undecryptable-history-notice="1"]'
].join(', ');

function parseSearchRegex(query) {
    let pattern = String(query || '');
    let flags = 'i';
    if (pattern.startsWith('/') && pattern.lastIndexOf('/') > 0) {
        const lastSlash = pattern.lastIndexOf('/');
        const body = pattern.slice(1, lastSlash);
        const userFlags = pattern.slice(lastSlash + 1).replace(/[^gimsuy]/g, '');
        pattern = body;
        flags = userFlags || 'i';
    }
    return new RegExp(pattern, flags);
}

function getMessageSearchText(message) {
    return [
        message?.message,
        message?.userDisplayName,
        message?.sender?.displayName,
        message?.sender?.name
    ].map((value) => String(value || '')).join('\n');
}

function filterMessagesForSearch(messages, search) {
    const query = String(search?.query || '').trim();
    const regex = search?.regex === true;
    if (!query) {
        return {
            messages,
            query: '',
            regex,
            error: null
        };
    }

    if (regex) {
        try {
            const matcher = parseSearchRegex(query);
            return {
                messages: indexMessageReferences(messageListRows(messages).filter((message) => {
                    matcher.lastIndex = 0;
                    return matcher.test(getMessageSearchText(message));
                })),
                query,
                regex,
                error: null
            };
        } catch (error) {
            return {
                messages,
                query,
                regex,
                error: {
                    name: error?.name || 'SyntaxError',
                    message: error?.message || String(error)
                }
            };
        }
    }

    const needle = query.toLowerCase();
    return {
        messages: indexMessageReferences(messageListRows(messages).filter((message) => getMessageSearchText(message).toLowerCase().includes(needle))),
        query,
        regex,
        error: null
    };
}

export function describeSenderMismatchMessage({ createdAt }) {
    const sentAt = Number.isFinite(Date.parse(createdAt)) ? new Date(createdAt).toLocaleString() : null;
    return {
        title: 'Why is this message unavailable?',
        message: [
            'The sender this message claims to be from did not match the device that actually sent it, so it is not shown.',
            'It may have been forged by another member of this conversation.',
            sentAt ? `Sent ${sentAt}.` : null,
            'The time shown here comes from the server.'
        ].filter(Boolean).join(' ')
    };
}

export function describeSenderRemovedMessage({ createdAt }) {
    const sentAt = Number.isFinite(Date.parse(createdAt)) ? new Date(createdAt).toLocaleString() : null;
    return {
        title: 'Why is this message unavailable?',
        message: [
            'This message was sent from a device this device can no longer verify, because it has been removed or replaced, so its sender and content cannot be shown here.',
            sentAt ? `Sent ${sentAt}.` : null,
            'If you know who sent it, ask them to send it again.',
            'The time shown here comes from the server.'
        ].filter(Boolean).join(' ')
    };
}

function validateBrowserRuntime(browserRuntime) {
    const requiredMethods = [
        'getElementById',
        'querySelector',
        'querySelectorAll',
        'createElement',
        'addDocumentEventListener',
        'removeDocumentEventListener',
        'getComputedStyle',
        'requestAnimationFrame',
        'cancelAnimationFrame',
        'showModalAlert'
    ];
    if (!browserRuntime || typeof browserRuntime !== 'object') {
        throw new Error('[ClientV2] createConversationRenderer requires browserRuntime');
    }
    for (const methodName of requiredMethods) {
        if (typeof browserRuntime[methodName] !== 'function') {
            throw new Error(`[ClientV2] createConversationRenderer browserRuntime requires ${methodName}()`);
        }
    }
}

const EMPTY_SEARCH = Object.freeze({ query: '', regex: false });

const TYPING_ROW_STALE_MS = 6000;

export function createConversationRenderer(options = {}) {
    if (!options.store) {
        throw new Error('[ClientV2] createConversationRenderer requires store');
    }

    const runtimeObject = options.runtimeObject;
    if (!runtimeObject || typeof runtimeObject !== 'object') {
        throw new Error('[ClientV2] createConversationRenderer requires runtimeObject');
    }
    const resizeObserverClass = runtimeObject.ResizeObserver;
    if (typeof resizeObserverClass !== 'function') {
        throw new Error('[ClientV2] createConversationRenderer requires runtimeObject.ResizeObserver');
    }
    const browserRuntime = options.browserRuntime;
    validateBrowserRuntime(browserRuntime);
    const store = options.store;
    const messageRenderer = options.messageRenderer || null;
    const logger = options.logger || null;
    const pendingOpenAnchorState = options.pendingOpenAnchorState;
    if (
        !pendingOpenAnchorState
        || pendingOpenAnchorState.source !== 'client-v2-pending-room-open-anchor-state'
        || typeof pendingOpenAnchorState.getAnchor !== 'function'
        || typeof pendingOpenAnchorState.clearAnchor !== 'function'
    ) {
        throw new Error('[ClientV2] createConversationRenderer requires pendingOpenAnchorState');
    }
    const getVotePollCommand = options.getVotePollCommand;
    if (typeof getVotePollCommand !== 'function') {
        throw new Error('[ClientV2] createConversationRenderer requires getVotePollCommand');
    }
    const scheduleTimeout = options.scheduleTimeout;
    const clearScheduledTimeout = options.clearScheduledTimeout;
    if (typeof scheduleTimeout !== 'function') {
        throw new Error('[ClientV2] createConversationRenderer requires scheduleTimeout');
    }
    if (typeof clearScheduledTimeout !== 'function') {
        throw new Error('[ClientV2] createConversationRenderer requires clearScheduledTimeout');
    }
    const getOpenConversationCommand = options.getOpenConversationCommand;
    if (typeof getOpenConversationCommand !== 'function') {
        throw new Error('[ClientV2] createConversationRenderer requires getOpenConversationCommand');
    }
    const getRetryPendingMessageCommand = options.getRetryPendingMessageCommand;
    if (typeof getRetryPendingMessageCommand !== 'function') {
        throw new Error('[ClientV2] createConversationRenderer requires getRetryPendingMessageCommand');
    }
    const getDiscardPendingMessageCommand = options.getDiscardPendingMessageCommand;
    if (typeof getDiscardPendingMessageCommand !== 'function') {
        throw new Error('[ClientV2] createConversationRenderer requires getDiscardPendingMessageCommand');
    }
    const editMessage = options.editMessage;
    if (typeof editMessage !== 'function') throw new TypeError('Conversation renderer requires editMessage');
    const getDeleteMessageCommand = options.getDeleteMessageCommand;
    if (typeof getDeleteMessageCommand !== 'function') {
        throw new Error('[ClientV2] createConversationRenderer requires getDeleteMessageCommand');
    }
    const getAcceptUnverifiedUserRootCommand = options.getAcceptUnverifiedUserRootCommand;
    if (typeof getAcceptUnverifiedUserRootCommand !== 'function') {
        throw new Error('[ClientV2] createConversationRenderer requires getAcceptUnverifiedUserRootCommand');
    }
    const getDeleteMessageForMeCommand = options.getDeleteMessageForMeCommand;
    if (typeof getDeleteMessageForMeCommand !== 'function') {
        throw new Error('[ClientV2] createConversationRenderer requires getDeleteMessageForMeCommand');
    }
    const getChatPermissionsCommand = options.getChatPermissionsCommand;
    if (typeof getChatPermissionsCommand !== 'function') {
        throw new Error('[ClientV2] createConversationRenderer requires getChatPermissionsCommand');
    }
    const getEnsureTextRoomMlsReadyCommand = options.getEnsureTextRoomMlsReadyCommand;
    const writeClipboardText = options.writeClipboardText;
    if (typeof getEnsureTextRoomMlsReadyCommand !== 'function' || typeof writeClipboardText !== 'function') throw new TypeError('Conversation renderer requires readiness and clipboard commands');
    const historyRecovery = options.historyRecovery;
    for (const method of ['snapshot', 'request', 'subscribe']) {
        if (typeof historyRecovery?.[method] !== 'function') throw new TypeError(`Conversation renderer requires historyRecovery.${method}()`);
    }
    let unsubscribeHistoryRecovery = null;
    const diagnostics = {
        source: 'client-v2-conversation-renderer',
        ready: false,
        renderCount: 0,
        lastRenderedAt: null,
        lastRoomId: null,
        lastMessageCount: 0,
        lastOpenAnchor: null,
        lastError: null
    };
    let unsubscribe = null;
    let renderFrameHandle = null;
    let lastSignature = null;
    let lastRenderInputs = null;
    let lastRendered = null;
    const senderRenderTimelines = new Map();
    let lastRowControlKey = null;
    const existingById = new Map();
    let renderedRows = new WeakMap();
    const embedRows = new Map();
    const pendingLinkRefusalNotices = new Set();
    const messageSignatures = new WeakMap();
    const messageReactionSignatures = new WeakMap();
    let pollVoteDelegationTarget = null;
    let pollVoteDelegationHandler = null;
    let pendingMessageDelegationTarget = null;
    let pendingMessageDelegationHandler = null;
    let identityRootDelegationTarget = null;
    let identityRootDelegationHandler = null;
    let unavailableMessageDelegationTarget = null;
    let unavailableMessageDelegationHandler = null;
    let messageContextMenuDelegationTarget = null;
    let messageContextMenuDelegationHandler = null;
    let messageContextMenuDismissHandler = null;
    let rendererRunning = false;
    let messageContextMenuRequestGeneration = 0;
    let messageContextMenuScopeInitialized = false;
    let messageContextMenuActiveRoomId = null;
    let messageContextMenuActiveProfileId = null;
    let messageContextMenuReadOnly = false;
    let typingExpiryTimer = null;
    let visibleEmbedActivationTimer = null;
    // Pinned scroll anchor. Kept re-applied by a ResizeObserver on the message
    // list so async content growth (attachment/link-preview image hydration,
    // embed activation) cannot strand the viewport away from its anchor.
    let scrollPinTarget = null;
    let scrollPinObserver = null;
    let scrollPinObservedList = null;
    let scrollPinScrollTarget = null;
    let scrollPinScrollHandler = null;
    let lastProgrammaticScrollTop = null;
    let renderedTimingRoomId = null;
    let renderedTimingStatusByMessageId = new Map();

    function logClientDebug(message, detail = {}) {
        if (logger?.client?.debug) {
            logger.client.debug(message, detail);
            return;
        }
        console.debug?.(message, detail);
    }

    function shouldLogMessageRenderTiming(message) {
        if (!message) {
            return false;
        }
        if (message.sendStatus) {
            return true;
        }
        const createdAtMs = new Date(message.createdAt || 0).getTime();
        return Number.isFinite(createdAtMs) && Math.abs(Date.now() - createdAtMs) <= 120000;
    }

    function getRefs() {
        const typingIndicator = browserRuntime.getElementById('typingIndicator') || null;
        return {
            messagesList: browserRuntime.getElementById('messagesList') || null,
            messagesContainer: browserRuntime.getElementById('messagesContainer') || null,
            messagesTopLoader: browserRuntime.getElementById('messagesTopLoader') || null,
            newMessagesIndicator: browserRuntime.getElementById('newMessagesIndicator') || null,
            chatHeader: browserRuntime.getElementById('chatHeader') || null,
            noChannelSelected: browserRuntime.getElementById('noChannelSelected') || null,
            messageInputContainer: browserRuntime.getElementById('messageInputContainer') || null,
            channelName: browserRuntime.getElementById('channelName') || null,
            typingIndicator,
            typingText: typingIndicator?.querySelector('.typing-text') ?? null,
            searchInput: browserRuntime.getElementById('messageSearch') || null,
            searchClearButton: browserRuntime.getElementById('btn_clearSearch') || null
        };
    }

    function applyConversationChrome(refs, roomId, conversation = null) {
        const normalizedRoomId = normalizeId(roomId);
        if (!normalizedRoomId) {
            if (refs.channelName) refs.channelName.textContent = '';
            if (refs.chatHeader) refs.chatHeader.style.display = 'none';
            if (refs.noChannelSelected) refs.noChannelSelected.style.display = 'flex';
            if (refs.messagesContainer) refs.messagesContainer.style.display = 'none';
            if (refs.messagesList) refs.messagesList.style.display = 'none';
            if (refs.messageInputContainer) refs.messageInputContainer.style.display = 'none';
            return;
        }

        if (refs.channelName) refs.channelName.textContent = getConversationTitle(conversation, normalizedRoomId);
        if (refs.chatHeader) refs.chatHeader.style.display = 'flex';
        if (refs.noChannelSelected) refs.noChannelSelected.style.display = 'none';
        if (refs.messagesContainer) refs.messagesContainer.style.display = 'block';
        if (refs.messagesList) refs.messagesList.style.display = 'block';
        if (refs.messageInputContainer) refs.messageInputContainer.style.display = isLocalHistoryConversation(conversation) ? 'none' : 'flex';
    }

    function tagMessageElement(element, message, roomId) {
        if (!element) {
            return element;
        }
        setDatasetValue(element, 'clientV2Owner', 'client-v2-conversation-renderer');
        setDatasetValue(element, 'renderOwner', 'client-v2-conversation-renderer');
        setDatasetValue(element, 'roomId', String(roomId || ''));
        if (message?.id) {
            setDatasetValue(element, 'messageId', String(message.id));
        }
        if (message?.clientEventId) {
            setDatasetValue(element, 'clientEventId', String(message.clientEventId));
        } else {
            delete element.dataset.clientEventId;
        }
        if (message?.sendStatus) {
            setDatasetValue(element, 'sendStatus', String(message.sendStatus));
        } else {
            delete element.dataset.sendStatus;
        }
        return element;
    }

    function createMessageElement(message, roomId) {
        if (!messageRenderer || typeof messageRenderer.createMessageElement !== 'function') {
            throw new Error('[ClientV2] Conversation renderer requires MessageRenderer.createMessageElement');
        }
        const { id: messageId, message: originalText } = message;
        const element = messageRenderer.createMessageElement(message, button => {
            openMessageEditor(button, originalText, text => {
                if (existingById.get(messageId) !== element || store.getState().conversations.activeRoomId !== roomId) {
                    return { outcome: 'unavailable' };
                }
                return editMessage({ roomId, messageId, text });
            });
        });
        return tagMessageElement(element, message, roomId);
    }

    function createEmptyFallback(filterResult, totalCount, roomId, retainedHistory) {
        const element = browserRuntime.createElement('div');
        element.className = 'chat-v2-empty-search-fallback';
        element.dataset.clientV2Owner = 'client-v2-conversation-renderer';
        element.dataset.renderOwner = 'client-v2-conversation-renderer';
        element.dataset.roomId = String(roomId || '');
        element.dataset.emptyFallback = '1';
        element.textContent = filterResult.error
            ? 'Invalid search pattern'
            : (totalCount > 0 ? 'No messages match this search' : retainedHistory ? 'No messages saved on this device yet.' : 'No messages yet');
        return element;
    }

    function createRetainedHistoryNotice(roomId, missingBoundary) {
        const element = browserRuntime.createElement('div');
        element.className = 'history-undecryptable-notice';
        element.dataset.clientV2Owner = 'client-v2-conversation-renderer';
        element.dataset.renderOwner = 'client-v2-conversation-renderer';
        element.dataset.roomId = roomId;
        element.dataset.retainedHistoryNotice = '1';
        const copy = missingBoundary
            ? 'Some earlier messages are no longer on this server.'
            : 'This server keeps history for a limited time. Earlier messages may no longer be on it.';
        element.textContent = `${copy} To get messages saved on your other devices, open Settings > Message History and choose Get my history on this device. On another signed-in device, choose Send history.`;
        return element;
    }

    function createUndecryptableHistoryNotice(roomId, count, recovery) {
        const element = browserRuntime.createElement('div');
        element.className = 'history-undecryptable-notice';
        element.dataset.clientV2Owner = 'client-v2-conversation-renderer';
        element.dataset.renderOwner = 'client-v2-conversation-renderer';
        element.dataset.roomId = String(roomId);
        element.dataset.undecryptableHistoryNotice = '1';
        const text = browserRuntime.createElement('span');
        const missing = count === 1 ? '1 earlier message is not on this device yet.' : `${count} earlier messages are not on this device yet.`;
        let help = 'Copy them from another of your devices that still has them. If none of your other devices has them, they are not available to copy here yet.';
        if (!recovery.ready) help = 'This device must finish signing in before it can request history.';
        else if (recovery.otherDeviceCount === 0) help = 'There is no other trusted device to copy them from. If an older device still has these messages, sign in on it.';
        else if (['waiting', 'waiting-sender', 'importing'].includes(recovery.state) || recovery.requesting) help = 'Waiting for your other device. On it, open Settings > Message History and choose Send history.';
        else if (['error', 'retry-required'].includes(recovery.state)) help = 'History could not be requested. Try again when your other device is available.';
        else if (recovery.state === 'not-available') help = 'History transfer is not available for this room. Messages already on your other devices stay there.';
        else if (recovery.state === 'imported') help = 'History arrived, but these messages are still missing here. If none of your other devices has them, they are not available to copy here yet.';
        text.textContent = `${missing} ${help}`;
        element.appendChild(text);
        const request = browserRuntime.createElement('button');
        request.type = 'button';
        request.className = 'secondary small';
        request.dataset.historyRecoveryRequest = '1';
        request.dataset.roomId = String(roomId);
        request.textContent = 'Get history from another device';
        request.disabled = !(recovery.ready && recovery.otherDeviceCount > 0 && !recovery.requesting && !['waiting', 'waiting-sender', 'importing'].includes(recovery.state));
        element.appendChild(request);
        return element;
    }

    function createBlockedRoomNotice(roomId, conversation, roomType) {
        const element = browserRuntime.createElement('div');
        element.className = 'blocked-room-notice';
        element.dataset.clientV2Owner = 'client-v2-conversation-renderer';
        element.dataset.renderOwner = 'client-v2-conversation-renderer';
        element.dataset.roomId = String(roomId || '');
        element.dataset.blockedRoomNotice = '1';
        element.dataset.mlsReadiness = String(conversation?.mlsReadiness || '');
        const copy = describeBlockedConversation({ status: conversation.mlsReadiness, code: conversation.mlsReadinessError?.code ?? null, roomType });
        const text = browserRuntime.createElement('span');
        text.textContent = copy.text;
        element.appendChild(text);
        if (copy.action === 'retry') {
            const retry = browserRuntime.createElement('button');
            retry.className = 'secondary small';
            retry.dataset.blockedRoomRetry = '1';
            retry.textContent = 'Try again';
            element.appendChild(retry);
        }
        return element;
    }

    function createHistoryLoadingIndicator(roomId, loadError, refusal) {
        const element = browserRuntime.createElement('div');
        element.className = 'history-loading-indicator';
        element.dataset.clientV2Owner = 'client-v2-conversation-renderer';
        element.dataset.renderOwner = 'client-v2-conversation-renderer';
        element.dataset.roomId = String(roomId || '');
        element.dataset.historyLoading = '1';
        if (loadError || refusal) {
            const copy = refusal ? describeConversationRefusal(refusal) : describeHistoryLoadFailure(loadError);
            element.classList.add('history-loading-error');
            element.dataset.historyLoadErrorCode = String((refusal || loadError).code ?? '');
            const text = browserRuntime.createElement('span');
            text.textContent = copy.text;
            element.appendChild(text);
            if (refusal && !copy.temporary) return element;
            const retry = browserRuntime.createElement('button');
            retry.type = 'button';
            retry.className = 'secondary small';
            retry.dataset.historyLoadRetry = '1';
            retry.dataset.roomId = roomId;
            retry.textContent = 'Try again';
            element.appendChild(retry);
            return element;
        }
        const spinner = browserRuntime.createElement('div');
        spinner.className = 'history-loading-spinner';
        element.appendChild(spinner);
        const label = browserRuntime.createElement('span');
        label.textContent = 'Decrypting history…';
        element.appendChild(label);
        return element;
    }

    function markPollOptionVoted(optionElement, multiChoice = false) {
        if (!optionElement) {
            return;
        }
        if (!multiChoice) {
            const optionsContainer = optionElement.closest?.('.poll-options') || null;
            optionsContainer?.querySelectorAll?.('.poll-option.voted')?.forEach((peerOption) => {
                if (peerOption === optionElement) {
                    return;
                }
                peerOption.classList.remove('voted');
                const peerIndicator = peerOption.querySelector('.poll-option-indicator');
                if (peerIndicator) {
                    peerIndicator.textContent = '\u25CB';
                }
            });
        }

        optionElement.classList.add('voted');
        const indicator = optionElement.querySelector('.poll-option-indicator');
        if (indicator) {
            indicator.textContent = multiChoice ? '\u2611' : '\u25C9';
        }
    }

    function ensurePollVoteDelegation(refs) {
        const list = refs.messagesList;
        if (!list) {
            return;
        }
        const delegationTarget = browserRuntime;
        if (pollVoteDelegationTarget === delegationTarget) {
            return;
        }
        if (pollVoteDelegationTarget && pollVoteDelegationHandler) {
            pollVoteDelegationTarget.removeDocumentEventListener('click', pollVoteDelegationHandler, true);
        }

        pollVoteDelegationHandler = async (event) => {
            const optionElement = typeof event.target?.closest === 'function'
                ? event.target.closest('.poll-option')
                : null;
            const messagesList = optionElement?.closest?.('#messagesList') || null;
            if (!optionElement || !messagesList || !messagesList.contains(optionElement)) {
                return;
            }
            if (
                optionElement.disabled ||
                optionElement.getAttribute('aria-disabled') === 'true' ||
                optionElement.dataset.pollVotePending === '1'
            ) {
                return;
            }

            const messageElement = optionElement.closest('.message-item[data-message-id], [data-message-id]');
            const messageId = normalizeId(optionElement.dataset?.messageId) || normalizeId(messageElement?.dataset?.messageId);
            const roomId = getPollVoteRoomId(optionElement, messageElement, messagesList);
            const optionIndex = Number(optionElement.dataset?.optionIndex);
            if (!messageId || !roomId || !Number.isInteger(optionIndex)) {
                console.error('[ClientV2] Poll vote requires canonical messageId, roomId, and optionIndex', {
                    hasMessageId: Boolean(messageId),
                    hasRoomId: Boolean(roomId),
                    optionIndex
                });
                return;
            }

            const voteCommand = getVotePollCommand();
            if (typeof voteCommand !== 'function') {
                throw new Error('[ClientV2] Poll vote command is unavailable');
            }

            event.preventDefault();
            event.stopPropagation();
            optionElement.disabled = true;
            optionElement.setAttribute('aria-disabled', 'true');
            optionElement.dataset.pollVotePending = '1';
            optionElement.classList.add('poll-option-pending');

            try {
                const result = await voteCommand({
                    roomId,
                    messageId,
                    optionIndex
                });
                if (result?.success === false) {
                    throw new Error('Poll vote command rejected');
                }
                const widget = optionElement.closest('.poll-widget');
                markPollOptionVoted(optionElement, widget?.dataset?.multiChoice === 'true');
            } catch (error) {
                optionElement.disabled = false;
                optionElement.setAttribute('aria-disabled', 'false');
                // An async event listener's rejection is unhandled by design —
                // log here instead of rethrowing into the void.
                if (isExpectedPreconditionError(error)) {
                    console.debug('[ClientV2] Poll vote blocked by an expected precondition', {
                        roomId,
                        messageId,
                        optionIndex,
                        error: error?.message || String(error),
                        code: error?.code || null
                    });
                } else {
                    console.error('[ClientV2] Poll vote failed', {
                        roomId,
                        messageId,
                        optionIndex,
                        error: error?.message || String(error),
                        code: error?.code || null
                    }, error);
                }
            } finally {
                delete optionElement.dataset.pollVotePending;
                optionElement.classList.remove('poll-option-pending');
            }
        };

        delegationTarget.addDocumentEventListener('click', pollVoteDelegationHandler, true);
        pollVoteDelegationTarget = delegationTarget;
    }

    function ensurePendingMessageDelegation() {
        const delegationTarget = browserRuntime;
        if (pendingMessageDelegationTarget === delegationTarget) {
            return;
        }
        if (pendingMessageDelegationTarget && pendingMessageDelegationHandler) {
            pendingMessageDelegationTarget.removeDocumentEventListener('click', pendingMessageDelegationHandler, true);
        }

        pendingMessageDelegationHandler = async (event) => {
            const historyRequest = event.target?.closest?.('[data-history-recovery-request="1"]');
            if (historyRequest?.closest('#messagesList')) {
                if (historyRequest.disabled) return;
                event.preventDefault();
                event.stopPropagation();
                historyRequest.disabled = true;
                const roomId = historyRequest.dataset.roomId;
                try {
                    const result = await historyRecovery.request(roomId);
                    if (result?.outcome === 'refused' && rendererRunning && historyRequest.isConnected) {
                        historyRequest.parentElement.querySelector('span').textContent = 'History cannot be requested for this room. Messages already on your other devices stay there.';
                        historyRequest.disabled = true;
                    }
                } catch (error) {
                    const level = isExpectedPreconditionError(error) ? 'debug' : 'error';
                    console[level]('[ClientV2] Room history request failed', error);
                    if (rendererRunning && historyRequest.isConnected) {
                        historyRequest.parentElement.querySelector('span').textContent = 'These earlier messages are still missing. History could not be requested. Try again.';
                        historyRequest.disabled = false;
                    }
                }
                return;
            }
            const historyRetry = event.target?.closest?.('[data-history-load-retry="1"]');
            if (historyRetry?.closest('#messagesList')) {
                const roomId = historyRetry.dataset.roomId;
                event.preventDefault();
                event.stopPropagation();
                historyRetry.disabled = true;
                try {
                    await getOpenConversationCommand()({ roomId });
                } catch (error) {
                    const level = isExpectedPreconditionError(error) ? 'debug' : 'error';
                    console[level]('[ClientV2] History retry failed', error);
                } finally {
                    historyRetry.disabled = false;
                }
                return;
            }
            const retry = event.target?.closest?.('[data-blocked-room-retry]');
            if (retry) {
                const notice = retry.closest('[data-blocked-room-notice]');
                const roomId = notice.dataset.roomId;
                event.preventDefault();
                event.stopPropagation();
                retry.disabled = true;
                try {
                    const command = getEnsureTextRoomMlsReadyCommand();
                    const result = await command({ roomId, reason: 'blocked-room-retry' });
                    if (result?.outcome === 'refused') {
                        const copy = describeConversationRefusal(result);
                        notice.querySelector('span').textContent = copy.text;
                        if (!copy.temporary) retry.remove();
                    }
                } catch (error) {
                    const level = isExpectedPreconditionError(error) ? 'debug' : 'error';
                    console[level]('[ClientV2] Conversation retry failed', error);
                    notice.querySelector('span').textContent = 'Could not reconnect this conversation. Try again.';
                } finally {
                    retry.disabled = false;
                }
                return;
            }
            const actionButton = typeof event.target?.closest === 'function'
                ? event.target.closest('[data-pending-message-action]')
                : null;
            const messagesList = actionButton?.closest?.('#messagesList') || null;
            if (!actionButton || !messagesList) {
                return;
            }
            const action = String(actionButton.dataset?.pendingMessageAction || '');
            const clientEventId = normalizeId(actionButton.dataset?.clientEventId);
            const roomId = normalizeId(actionButton.dataset?.roomId) ||
                normalizeId(actionButton.closest?.('[data-room-id]')?.dataset?.roomId);
            if (!clientEventId || !roomId || !['retry', 'discard'].includes(action)) {
                console.error('[ClientV2] Pending message action requires action, roomId, and clientEventId', {
                    action,
                    hasRoomId: Boolean(roomId),
                    hasClientEventId: Boolean(clientEventId)
                });
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            actionButton.disabled = true;
            const command = action === 'retry'
                ? getRetryPendingMessageCommand()
                : getDiscardPendingMessageCommand();
            try {
                const result = await command({ roomId, clientEventId });
                if (result?.outcome === 'refused') {
                    const row = actionButton.closest('.message-send-failure, .message-send-waiting');
                    const notice = browserRuntime.createElement('p');
                    notice.className = 'pending-action-error';
                    notice.dataset.refusalCode = result.code;
                    notice.setAttribute('role', 'status');
                    notice.textContent = describeConversationRefusal(result).text;
                    const previousNotice = row.querySelector('.pending-action-error');
                    pendingLinkRefusalNotices.delete(previousNotice);
                    previousNotice?.remove();
                    row.appendChild(notice);
                    if (result.code === 'E2EE_DEVICE_PENDING_LINK') pendingLinkRefusalNotices.add(notice);
                    actionButton.disabled = false;
                }
            } catch (error) {
                actionButton.disabled = false;
                if (action !== 'retry') {
                    console[workerLossLogLevel(error)](`[ClientV2] Pending message ${action} failed`, {
                        roomId,
                        clientEventId,
                        error: error?.message || String(error)
                    });
                }
            }
        };

        delegationTarget.addDocumentEventListener('click', pendingMessageDelegationHandler, true);
        pendingMessageDelegationTarget = delegationTarget;
    }

    function ensureUnavailableMessageDelegation() {
        const delegationTarget = browserRuntime;
        if (unavailableMessageDelegationTarget === delegationTarget) {
            return;
        }
        if (unavailableMessageDelegationTarget && unavailableMessageDelegationHandler) {
            unavailableMessageDelegationTarget.removeDocumentEventListener('click', unavailableMessageDelegationHandler, true);
        }
        unavailableMessageDelegationHandler = (event) => {
            const infoButton = typeof event.target?.closest === 'function'
                ? event.target.closest('[data-unavailable-message-info]')
                : null;
            const messagesList = infoButton?.closest?.('#messagesList') || null;
            if (!infoButton || !messagesList) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            const row = infoButton.closest?.('.message-item') || null;
            const roomId = normalizeId(row?.dataset?.roomId) || normalizeId(messagesList.dataset?.roomId);
            const messageId = normalizeId(row?.dataset?.messageId) || normalizeId(infoButton.dataset?.messageId);
            const message = roomId && messageId
                ? findMessage(store.getState()?.messages?.byRoomId?.[roomId] ?? EMPTY_MESSAGE_LIST, messageId)
                : null;
            if (!message) {
                console.debug('[ClientV2] Unavailable message details opened after the row left the conversation', { roomId, messageId });
                return;
            }
            const copy = infoButton.dataset?.unavailableMessageInfo === 'sender-mismatch'
                ? describeSenderMismatchMessage({ createdAt: message.createdAt })
                : describeSenderRemovedMessage({ createdAt: message.createdAt });
            browserRuntime.showModalAlert(copy.message, {
                title: copy.title,
                kind: 'unavailable-message-info',
                onClose: () => infoButton.focus?.()
            });
        };
        delegationTarget.addDocumentEventListener('click', unavailableMessageDelegationHandler, true);
        unavailableMessageDelegationTarget = delegationTarget;
    }

    function ensureIdentityRootDelegation() {
        const delegationTarget = browserRuntime;
        if (identityRootDelegationTarget === delegationTarget) {
            return;
        }
        if (identityRootDelegationTarget && identityRootDelegationHandler) {
            identityRootDelegationTarget.removeDocumentEventListener('click', identityRootDelegationHandler, true);
        }

        identityRootDelegationHandler = async (event) => {
            const actionButton = typeof event.target?.closest === 'function'
                ? event.target.closest('[data-identity-root-action]')
                : null;
            const messagesList = actionButton?.closest?.('#messagesList') || null;
            if (!actionButton || !messagesList) {
                return;
            }
            const action = String(actionButton.dataset?.identityRootAction || '');
            const affectedUserId = normalizeId(actionButton.dataset?.affectedUserId);
            if (!affectedUserId || !['accept', 'decline'].includes(action)) {
                console.error('[ClientV2] Identity root action requires action and affectedUserId', {
                    action,
                    hasAffectedUserId: Boolean(affectedUserId)
                });
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            const verificationRow = actionButton.closest('.message-identity-root-verification');
            if (action === 'decline') {
                verificationRow?.remove();
                return;
            }
            const serverProfileId = normalizeId(actionButton.dataset?.serverProfileId);
            const rootPublicKey = String(actionButton.dataset?.rootPublicKey || '');
            const rootGeneration = Number.parseInt(String(actionButton.dataset?.rootGeneration || ''), 10);
            if (!serverProfileId || !rootPublicKey || !Number.isSafeInteger(rootGeneration)) {
                console.error('[ClientV2] Identity root acceptance requires serverProfileId, rootPublicKey, and rootGeneration', {
                    hasServerProfileId: Boolean(serverProfileId),
                    hasRootPublicKey: Boolean(rootPublicKey),
                    rootGeneration: actionButton.dataset?.rootGeneration ?? null
                });
                return;
            }
            actionButton.disabled = true;
            verificationRow.querySelector('.message-identity-root-error')?.remove();
            try {
                await getAcceptUnverifiedUserRootCommand()({
                    serverProfileId,
                    userId: affectedUserId,
                    rootPublicKey,
                    rootGeneration
                });
                verificationRow?.remove();
            } catch (error) {
                actionButton.disabled = false;
                const errorNotice = browserRuntime.createElement('p');
                errorNotice.className = 'message-identity-root-error';
                errorNotice.setAttribute('role', 'status');
                errorNotice.textContent = describeIdentityRootAcceptanceFailure(error).text;
                verificationRow.appendChild(errorNotice);
                if (isExpectedPreconditionError(error)) {
                    console.debug('[ClientV2] Identity root acceptance blocked by an expected precondition', {
                        affectedUserId,
                        error: error?.message || String(error),
                        code: error?.code || null
                    });
                } else {
                    console.error('[ClientV2] Identity root acceptance failed', {
                        affectedUserId,
                        error: error?.message || String(error),
                        code: error?.code || null
                    }, error);
                }
            }
        };

        delegationTarget.addDocumentEventListener('click', identityRootDelegationHandler, true);
        identityRootDelegationTarget = delegationTarget;
    }

    function dismissMessageContextMenu() {
        const existing = browserRuntime.getElementById('messageContextMenu');
        if (existing) {
            existing.remove();
        }
        if (messageContextMenuDismissHandler) {
            browserRuntime.removeDocumentEventListener('click', messageContextMenuDismissHandler, true);
            messageContextMenuDismissHandler = null;
        }
    }

    function invalidateMessageContextMenu() {
        messageContextMenuRequestGeneration += 1;
        dismissMessageContextMenu();
        return messageContextMenuRequestGeneration;
    }

    function syncMessageContextMenuScope(state) {
        const activeRoomId = normalizeId(state?.conversations?.activeRoomId);
        const activeProfileId = normalizeId(state?.serverProfiles?.activeProfileId);
        const readOnly = isLocalHistoryConversation(state?.conversations?.byId?.[activeRoomId]);
        if (!messageContextMenuScopeInitialized) {
            messageContextMenuScopeInitialized = true;
            messageContextMenuActiveRoomId = activeRoomId;
            messageContextMenuActiveProfileId = activeProfileId;
            messageContextMenuReadOnly = readOnly;
            return;
        }
        if (
            messageContextMenuActiveRoomId === activeRoomId
            && messageContextMenuActiveProfileId === activeProfileId
            && messageContextMenuReadOnly === readOnly
        ) {
            return;
        }
        messageContextMenuActiveRoomId = activeRoomId;
        messageContextMenuReadOnly = readOnly;
        messageContextMenuActiveProfileId = activeProfileId;
        invalidateMessageContextMenu();
    }

    async function openMessageContextMenu(event, messageElement) {
        const requestGeneration = invalidateMessageContextMenu();
        const messageId = normalizeId(messageElement.dataset?.messageId);
        const roomId = normalizeId(messageElement.dataset?.roomId);
        if (!messageId || !roomId) {
            throw new Error('[ClientV2] Message context menu requires canonical messageId and roomId datasets');
        }
        const requestState = store.getState();
        const activeRoomId = normalizeId(requestState?.conversations?.activeRoomId);
        const activeProfileId = normalizeId(requestState?.serverProfiles?.activeProfileId);
        if (roomId !== activeRoomId) {
            return;
        }

        try {
            const permissions = requestState?.conversations?.byId?.[roomId]?.chatPermissions;
            const currentState = store.getState();
            const currentActiveRoomId = normalizeId(currentState?.conversations?.activeRoomId);
            const currentActiveProfileId = normalizeId(currentState?.serverProfiles?.activeProfileId);
            const messagesList = browserRuntime.getElementById('messagesList');
            if (
                !rendererRunning
                || requestGeneration !== messageContextMenuRequestGeneration
                || currentActiveRoomId !== activeRoomId
                || currentActiveProfileId !== activeProfileId
                || messageElement.isConnected !== true
                || normalizeId(messageElement.dataset?.messageId) !== messageId
                || normalizeId(messageElement.dataset?.roomId) !== roomId
                || !messagesList
                || messagesList.dataset?.clientV2Owner !== 'client-v2-conversation-renderer'
                || !messagesList.contains(messageElement)
            ) {
                return;
            }

            const readOnly = isLocalHistoryConversation(currentState?.conversations?.byId?.[roomId]);
            const isOwn = messageElement.classList.contains('own-message');
            const canDeleteForEveryone = permissions?.canDeleteAny === true ||
                (isOwn && permissions?.canDeleteOwn === true);
            const menu = browserRuntime.createElement('div');
            menu.id = 'messageContextMenu';
            menu.className = 'context-menu visible';
            menu.dataset.clientV2Owner = 'client-v2-conversation-renderer';
            menu.dataset.renderOwner = 'client-v2-conversation-renderer';
            menu.dataset.messageId = messageId;
            menu.dataset.roomId = roomId;
            menu.style.position = 'fixed';
            menu.style.left = `${Math.round(event.clientX)}px`;
            menu.style.top = `${Math.round(event.clientY)}px`;

            const addItem = (action, label) => {
                const item = browserRuntime.createElement('button');
                item.type = 'button';
                item.className = 'context-menu-item';
                item.dataset.action = action;
                item.textContent = label;
                menu.appendChild(item);
                return item;
            };
            const message = findMessage(requestState.messages?.byRoomId?.[roomId] ?? EMPTY_MESSAGE_LIST, messageId);
            if (message?.message) addItem('copyText', 'Copy text');
            const deleteForMe = addItem('deleteMessageForMe', 'Delete for me');
            if (readOnly || requestState.session?.connectionStatus !== 'connected') {
                deleteForMe.disabled = true;
                deleteForMe.title = readOnly ? 'Saved conversation is read only' : 'Needs a connection';
            }
            if (!readOnly && canDeleteForEveryone) {
                addItem('deleteMessage', 'Delete for everyone');
            }

            const body = browserRuntime.querySelector('body');
            if (!body) {
                throw new Error('[ClientV2] Message context menu requires a document body');
            }
            body.appendChild(menu);

            messageContextMenuDismissHandler = async (dismissEvent) => {
                const actionItem = typeof dismissEvent.target?.closest === 'function'
                    ? dismissEvent.target.closest('#messageContextMenu [data-action]')
                    : null;
                if (!actionItem) {
                    dismissMessageContextMenu();
                    return;
                }
                dismissEvent.preventDefault();
                dismissEvent.stopPropagation();
                if (actionItem.disabled) return;
                const action = String(actionItem.dataset?.action || '');
                dismissMessageContextMenu();
                try {
                    if (action === 'copyText') {
                        await writeClipboardText(message.message);
                        return;
                    }
                    const command = action === 'deleteMessage'
                        ? getDeleteMessageCommand()
                        : getDeleteMessageForMeCommand();
                    const result = await command({ roomId, messageId });
                    if (result?.outcome === 'refused') browserRuntime.showAlert(describeConversationRefusal(result).text);
                    else if (result?.status === 'indeterminate') browserRuntime.showAlert("Not confirmed yet. It will finish when you're back online.");
                } catch (error) {
                    console[workerLossLogLevel(error)]('[ClientV2] Message context menu action failed', error);
                    browserRuntime.showAlert(action === 'copyText' ? "Couldn't copy the message. Try again." : "Couldn't delete the message. Try again.");
                }
            };
            browserRuntime.addDocumentEventListener('click', messageContextMenuDismissHandler, true);
            if (readOnly) return;
            const permissionsCommand = getChatPermissionsCommand();
            try {
                const updated = await permissionsCommand({ roomId });
                if (requestGeneration !== messageContextMenuRequestGeneration || !rendererRunning) return;
                const canDelete = updated.canDeleteAny === true || (isOwn && updated.canDeleteOwn === true);
                const existing = menu.querySelector('[data-action="deleteMessage"]');
                if (canDelete && !existing) addItem('deleteMessage', 'Delete for everyone');
                else if (!canDelete) existing?.remove();
            } catch (error) {
                const level = isExpectedPreconditionError(error) ? 'debug' : 'error';
                console[level]('[ClientV2] Chat permission refresh failed', error);
            }
        } catch (error) {
            if (requestGeneration === messageContextMenuRequestGeneration) {
                dismissMessageContextMenu();
            }
            throw error;
        }
    }

    function ensureMessageContextMenuDelegation() {
        const delegationTarget = browserRuntime;
        if (messageContextMenuDelegationTarget === delegationTarget) {
            return;
        }
        if (messageContextMenuDelegationTarget && messageContextMenuDelegationHandler) {
            messageContextMenuDelegationTarget.removeDocumentEventListener('contextmenu', messageContextMenuDelegationHandler, true);
        }

        messageContextMenuDelegationHandler = async (event) => {
            const messageElement = typeof event.target?.closest === 'function'
                ? event.target.closest('.message-item[data-message-id]')
                : null;
            const messagesList = messageElement?.closest?.('#messagesList') || null;
            if (!messageElement || !messagesList) {
                // Invalidate row handlers before transferring ownership of the row.
                invalidateMessageContextMenu();
                return;
            }
            if (messageElement.dataset?.deletedMessage === '1' || messageElement.dataset?.unavailableMessage) {
                return;
            }
            const messageId = normalizeId(messageElement.dataset?.messageId);
            const roomId = normalizeId(messageElement.dataset?.roomId);
            event.preventDefault();
            event.stopPropagation();
            try {
                await openMessageContextMenu(event, messageElement);
            } catch (error) {
                if (isExpectedPreconditionError(error)) {
                    console.debug('[ClientV2] Message context menu blocked by an expected precondition', {
                        roomId,
                        messageId,
                        error: error?.message || String(error),
                        code: error?.code || null
                    });
                } else {
                    console.error('[ClientV2] Message context menu failed', {
                        roomId,
                        messageId,
                        error: error?.message || String(error),
                        code: error?.code || null
                    }, error);
                }
            }
        };

        delegationTarget.addDocumentEventListener('contextmenu', messageContextMenuDelegationHandler, true);
        messageContextMenuDelegationTarget = delegationTarget;
    }

    function updateSearchPresentation(refs, filterResult) {
        if (refs.searchInput) {
            refs.searchInput.dataset.clientV2Owner = 'client-v2-conversation-shell-owner';
            refs.searchInput.dataset.renderOwner = 'client-v2-conversation-shell-owner';
            if (filterResult.error) {
                refs.searchInput.style.borderColor = '#d33';
                refs.searchInput.title = `Invalid regex: ${filterResult.error.message}`;
            } else {
                refs.searchInput.style.borderColor = '';
                refs.searchInput.removeAttribute('title');
            }
        }
        if (refs.searchClearButton) {
            refs.searchClearButton.dataset.clientV2Owner = 'client-v2-conversation-shell-owner';
            refs.searchClearButton.dataset.renderOwner = 'client-v2-conversation-shell-owner';
            refs.searchClearButton.style.display = filterResult.query ? 'block' : 'none';
        }
    }

    function dispatchRenderingState(roomId, filterResult, totalCount, emptyFallbackVisible) {
        if (typeof store.dispatch !== 'function') {
            return;
        }
        const state = store.getState();
        const previous = state?.ui?.chatShell?.rendering || {};
        const next = {
            roomId,
            filteredMessageCount: messageListLength(filterResult.messages),
            totalMessageCount: totalCount,
            emptyFallbackVisible,
            source: 'client-v2-conversation-renderer',
            owner: 'client-v2-conversation-renderer'
        };
        if (
            previous.roomId === next.roomId &&
            Number(previous.filteredMessageCount || 0) === next.filteredMessageCount &&
            Number(previous.totalMessageCount || 0) === next.totalMessageCount &&
            previous.emptyFallbackVisible === next.emptyFallbackVisible
        ) {
            return;
        }
        store.dispatch({
            type: 'chatShell/renderingUpdated',
            payload: next
        });
    }

    function getTypingRows(state, roomId) {
        const rows = state?.conversations?.typingByRoomId?.[roomId];
        if (!Array.isArray(rows)) {
            return [];
        }
        const staleBefore = Date.now() - TYPING_ROW_STALE_MS;
        const freshRows = rows.filter((entry) =>
            entry?.isTyping === true &&
            normalizeId(entry.userId) &&
            new Date(entry.updatedAt || 0).getTime() > staleBefore);
        if (freshRows.length > 0 && !typingExpiryTimer) {
            // A crashed or disconnected peer never sends a stop event; re-render
            // once the freshest row can have gone stale.
            typingExpiryTimer = scheduleTimeout(() => {
                typingExpiryTimer = null;
                lastSignature = null;
                lastRenderInputs = null;
                render(store.getState());
            }, TYPING_ROW_STALE_MS);
        }
        return freshRows;
    }

    function renderTypingIndicator(refs, rows, roomId) {
        if (!refs.typingIndicator || !refs.typingText) {
            return;
        }

        refs.typingIndicator.dataset.clientV2Owner = 'client-v2-conversation-renderer';
        refs.typingIndicator.dataset.renderOwner = 'client-v2-conversation-renderer';
        refs.typingIndicator.dataset.roomId = String(roomId || '');

        if (!roomId || rows.length === 0) {
            refs.typingIndicator.classList.remove('is-visible');
            refs.typingText.textContent = '';
            return;
        }

        const names = rows
            .map((entry) => getTypingDisplayName(entry))
            .filter(Boolean);
        const label = names.length > 1
            ? `${names.slice(0, 2).join(', ')}${names.length > 2 ? ` and ${names.length - 2} more` : ''} are typing...`
            : `${getTypingSingleLabel(names)} is typing...`;
        refs.typingText.textContent = label;
        refs.typingIndicator.classList.add('is-visible');
    }

    function cleanupEmbeds(root) {
        try {
            const chatServices = runtimeObject.chatServices || null;
            const embedController = chatServices?.embedController || null;
            root?.querySelectorAll?.('.link-preview-embed')?.forEach((element) => {
                try {
                    embedController?.cleanupEmbed?.(element);
                } catch (_error) {}
            });
        } catch (_error) {}
    }

    function hydrateImages(root) {
        try {
            const chatServices = runtimeObject.chatServices || null;
            chatServices?.loadAuthenticatedImagesWithin?.(root);
        } catch (_error) {}
    }

    function scheduleVisibleEmbedActivation() {
        const chatServices = runtimeObject.chatServices || null;
        const embedController = chatServices?.embedController || null;
        if (typeof embedController?.activateVisibleEmbeds !== 'function') {
            return;
        }

        if (visibleEmbedActivationTimer) {
            clearScheduledTimeout(visibleEmbedActivationTimer);
            visibleEmbedActivationTimer = null;
        }
        visibleEmbedActivationTimer = scheduleTimeout(() => {
            visibleEmbedActivationTimer = null;
            embedController.activateVisibleEmbeds();
        }, 100);
    }

    function compareMessageIds(left, right) {
        const normalizedLeft = normalizeId(left);
        const normalizedRight = normalizeId(right);
        if (!normalizedLeft && !normalizedRight) return 0;
        if (!normalizedLeft) return -1;
        if (!normalizedRight) return 1;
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

    function isMessageAfter(messageId, anchorMessageId) {
        if (!normalizeId(anchorMessageId)) {
            return true;
        }
        return compareMessageIds(messageId, anchorMessageId) > 0;
    }

    function getCurrentUserId(state) {
        const currentUserObjectId = normalizeId(state?.session?.currentUser?.id);
        if (currentUserObjectId) {
            return currentUserObjectId;
        }

        const currentUserObjectUserId = normalizeId(state?.session?.currentUser?.userId);
        if (currentUserObjectUserId) {
            return currentUserObjectUserId;
        }

        return normalizeId(state?.session?.clientId);
    }

    function getFirstUnreadMessageId(state, roomId, messages, conversation, containsMessage) {
        const explicit = normalizeId(conversation?.firstUnreadMessageId);
        if (explicit && containsMessage(explicit)) {
            return explicit;
        }
        const unreadCount = Number(conversation?.unreadCount || 0);
        if (!Number.isFinite(unreadCount) || unreadCount <= 0) {
            return null;
        }
        const lastReadMessageId = normalizeId(conversation?.lastReadMessageId);
        const currentUserId = getCurrentUserId(state);
        for (const message of iterateMessageList(messages)) {
            const messageId = normalizeId(message?.id);
            const userId = normalizeId(message?.userId);
            if (messageId && isMessageAfter(messageId, lastReadMessageId) &&
                !(currentUserId && userId && userId === currentUserId)) return messageId;
        }
        return null;
    }

    function getPendingOpenAnchor(roomId, containsMessage) {
        const pending = pendingOpenAnchorState.getAnchor(roomId);
        if (!pending) {
            return null;
        }
        const messageId = normalizeId(pending?.messageId);
        if (!messageId || !containsMessage(messageId)) {
            return null;
        }
        return pending;
    }

    function clearPendingOpenAnchor(anchor) {
        pendingOpenAnchorState.clearAnchor(anchor);
    }

    function getDistanceFromBottom(container) {
        if (!container) {
            return 0;
        }
        return Math.max(0, Number(container.scrollHeight || 0) - Number(container.scrollTop || 0) - Number(container.clientHeight || 0));
    }

    function applyScrollPin(refs) {
        const container = refs.messagesContainer;
        if (!container || !scrollPinTarget) {
            return;
        }
        if (scrollPinTarget.mode === 'bottom') {
            lastProgrammaticScrollTop = Math.max(0, Number(container.scrollHeight || 0) - Number(container.clientHeight || 0));
            container.scrollTop = container.scrollHeight;
            return;
        }
        const element = refs.messagesList?.querySelector(
            `[data-message-id="${String(scrollPinTarget.messageId).replace(/"/g, '\\"')}"]`
        );
        if (!element) {
            return;
        }
        const target = Math.max(0, Number(element.offsetTop || 0) - Number(scrollPinTarget.offset || 0));
        lastProgrammaticScrollTop = Math.min(
            target,
            Math.max(0, Number(container.scrollHeight || 0) - Number(container.clientHeight || 0))
        );
        container.scrollTop = target;
    }

    function ensureScrollPinTracking(refs) {
        const container = refs.messagesContainer;
        const list = refs.messagesList;
        if (!container || !list) {
            return;
        }
        if (scrollPinScrollTarget !== container) {
            if (scrollPinScrollTarget && scrollPinScrollHandler) {
                scrollPinScrollTarget.removeEventListener('scroll', scrollPinScrollHandler);
            }
            scrollPinScrollHandler = () => {
                const current = Number(container.scrollTop || 0);
                if (lastProgrammaticScrollTop !== null && Math.abs(current - lastProgrammaticScrollTop) <= 1) {
                    // Echo of a pin re-apply, not a user gesture: keep the pin.
                    return;
                }
                lastProgrammaticScrollTop = null;
                scrollPinTarget = getDistanceFromBottom(container) <= 40 ? { mode: 'bottom' } : null;
            };
            container.addEventListener('scroll', scrollPinScrollHandler, { passive: true });
            scrollPinScrollTarget = container;
        }
        if (scrollPinObservedList !== list) {
            if (scrollPinObserver) {
                scrollPinObserver.disconnect();
            }
            scrollPinObserver = new resizeObserverClass(() => {
                applyScrollPin(getRefs());
                options.onViewportChanged?.();
            });
            scrollPinObserver.observe(list);
            scrollPinObserver.observe(container);
            scrollPinObservedList = list;
        }
    }

    function getVisibleMessageElements(refs, roomId = null) {
        const container = refs.messagesContainer;
        const list = refs.messagesList;
        if (!container || !list) {
            return [];
        }
        const normalizedRoomId = normalizeId(roomId);
        const containerRect = container.getBoundingClientRect();
        return Array.from(list.querySelectorAll('.message-item[data-message-id], [data-message-id]'))
            .filter((element) => {
                if (normalizedRoomId && normalizeId(element.dataset?.roomId) !== normalizedRoomId) {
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
            .sort((left, right) => left.offsetTop - right.offsetTop);
    }

    function captureScrollAnchor(refs, elements) {
        const container = refs.messagesContainer;
        if (!container || elements.length === 0) return null;
        const containerRect = container.getBoundingClientRect();
        let low = 0;
        let high = elements.length;
        while (low < high) {
            const middle = Math.floor((low + high) / 2);
            if (elements[middle].getBoundingClientRect().bottom > containerRect.top) high = middle;
            else low = middle + 1;
        }
        const anchor = elements[low];
        if (!anchor || anchor.getBoundingClientRect().top >= containerRect.bottom) return null;
        return {
            messageId: normalizeId(anchor.dataset.messageId),
            offset: Number(anchor.offsetTop || 0) - Number(container.scrollTop || 0)
        };
    }

    function getMessageSignature(message) {
        const cached = messageSignatures.get(message);
        if (cached !== undefined) return cached;
        const signature = JSON.stringify([
            normalizeId(message?.id),
            message?.sendStatus || null,
            message?.sendError || null,
            message?.outboxFailure || null,
            message?.outboxDiscardable === true,
            message?.message || '',
            message?.type,
            message?.isOwn,
            message?.userId,
            message?.deletedAt,
            message?.e2ee?.decryptionState,
            message?.userDisplayName || '',
            message?.avatarUrl || '',
            message?.editedAt || '',
            message?.editedBy || '',
            message?.replyToId || '',
            message?.replyTo || null,
            message?.metadata || null,
            Array.isArray(message?.attachments) ? message.attachments : [],
            Array.isArray(message?.linkPreviews) ? message.linkPreviews : [],
            message?.pollMetadata || null,
            message?.pollResults || null
        ]);
        messageSignatures.set(message, signature);
        return signature;
    }

    function getMessageReactionSignature(message) {
        const cached = messageReactionSignatures.get(message);
        if (cached !== undefined) return cached;
        const signature = JSON.stringify(Array.isArray(message?.reactions) ? message.reactions : []);
        messageReactionSignatures.set(message, signature);
        return signature;
    }

    function updateMessageReactions(element, message, reactionSignature) {
        if (!element || element.dataset?.messageReactionSignature === reactionSignature) {
            return;
        }
        if (typeof messageRenderer?.updateMessageReactions !== 'function') {
            throw new Error('[ClientV2] Conversation renderer requires MessageRenderer.updateMessageReactions');
        }
        messageRenderer.updateMessageReactions(element, message);
        element.dataset.messageReactionSignature = reactionSignature;
    }

    function hasMediaEmbedPreview(message) {
        return Array.isArray(message?.linkPreviews) &&
            message.linkPreviews.some((preview) => preview?.embed);
    }

    function hasBrokenMediaEmbedDom(element, message) {
        if (!element || !hasMediaEmbedPreview(message)) {
            return false;
        }
        const embedContainers = Array.from(element.querySelectorAll?.('.link-preview-embed') || []);
        if (embedContainers.length === 0) {
            return true;
        }
        return embedContainers.some((container) => !container.querySelector(
            '.media-embed-frame, .chat-embed-placeholder, .chat-embed-error'
        ));
    }

    function cleanupMessageElement(element) {
        cleanupEmbeds(element);
    }

    function removeTransientMessageListElements(list) {
        while (list.firstElementChild?.matches(MESSAGE_LIST_TRANSIENT_SELECTOR)) list.firstElementChild.remove();
        while (list.lastElementChild?.matches(MESSAGE_LIST_TRANSIENT_SELECTOR)) list.lastElementChild.remove();
    }

    function placeMessageElement(list, element, previousElement) {
        if (!previousElement) {
            if (list.firstChild !== element) {
                list.insertBefore(element, list.firstChild);
            }
            return;
        }

        if (previousElement.nextSibling !== element) {
            list.insertBefore(element, previousElement.nextSibling);
        }
    }

    function setNewMessageIndicator(refs, visible, count = 0) {
        const indicator = refs.newMessagesIndicator;
        if (!indicator) {
            return;
        }
        indicator.dataset.clientV2Owner = 'client-v2-conversation-renderer';
        indicator.dataset.renderOwner = 'client-v2-conversation-renderer';
        if (!visible) {
            indicator.style.display = 'none';
            indicator.textContent = '';
            return;
        }
        indicator.style.display = 'inline-block';
        indicator.textContent = count > 0 ? `${count} new messages - click to jump` : 'New messages - click to jump';
    }

    function updateTopLoader(refs, conversation) {
        const loader = refs.messagesTopLoader;
        if (!loader) {
            return;
        }
        loader.dataset.clientV2Owner = 'client-v2-conversation-renderer';
        loader.dataset.renderOwner = 'client-v2-conversation-renderer';
        const hasMoreBefore = conversation?.page?.hasMoreBefore === true;
        loader.style.display = hasMoreBefore ? 'block' : 'none';
        if (hasMoreBefore) {
            loader.textContent = 'Load older messages... (click)';
            loader.style.cursor = 'pointer';
        }
    }

    function applyRowControls(root, readOnly, chatPolicy) {
        for (const control of root.querySelectorAll('.reply-btn, .reaction, .reaction-btn, .add-reaction-btn, .poll-option, [data-pending-message-action="retry"], [data-action="edit"], [data-action="delete"]')) {
            setControlDisabled(control, readOnly);
        }
        for (const button of root.querySelectorAll('.reply-btn')) {
            const hidden = chatPolicy?.allowReplies === false;
            if (button.hidden !== hidden) button.hidden = hidden;
        }
        for (const button of root.querySelectorAll('.add-reaction-btn')) {
            const hidden = chatPolicy?.allowReactions === false;
            if (button.hidden !== hidden) button.hidden = hidden;
        }
        for (const button of root.querySelectorAll('[data-action="edit"]')) {
            const hidden = chatPolicy?.allowEdits === false;
            if (button.hidden !== hidden) button.hidden = hidden;
        }
        for (const reaction of root.querySelectorAll('.reaction:not(.user-reacted)')) {
            setControlDisabled(reaction, readOnly || chatPolicy?.allowReactions === false);
        }
    }

    function getRetainedServerHistory(state, roomId, conversation) {
        if (!conversationRemovedByAdmin(conversation)) return null;
        const room = state.directory.removedRooms.find(row => row.roomId === roomId);
        if (room?.roomType !== 'text' || room.historyTransfer !== 'offered') return null;
        return room.retainedMailbox === null ? 'missing' : 'limited';
    }

    function getRemovedRoomType(state, roomId, conversation) {
        if (!conversationRemovedByAdmin(conversation)) return null;
        return state.directory?.removedRooms?.find(room => room.roomId === roomId)?.roomType ?? null;
    }

    function getRenderInputs(state) {
        const roomId = normalizeId(state?.conversations?.activeRoomId);
        const conversation = state?.conversations?.byId?.[roomId];
        return [roomId, state?.messages?.byRoomId?.[roomId], state?.messages?.pendingByRoomId?.[roomId],
            conversation, state?.ui?.chatShell?.searchByRoomId?.[roomId] ?? EMPTY_SEARCH, state?.conversations?.typingByRoomId?.[roomId],
            state?.session, state?.serverProfiles?.activeProfileId, getRetainedServerHistory(state, roomId, conversation), getRemovedRoomType(state, roomId, conversation)];
    }

    function sameRenderInputs(inputs) {
        return lastRenderInputs !== null && inputs.every((value, index) => value === lastRenderInputs[index]);
    }

    function render(state = store.getState()) {
        syncMessageContextMenuScope(state);
        const inputs = getRenderInputs(state);
        if (sameRenderInputs(inputs) && embedRows.size === 0) return;
        const refs = getRefs();
        const roomId = normalizeId(state?.conversations?.activeRoomId);
        if (!refs.messagesList || !refs.messagesContainer) {
            diagnostics.ready = false;
            return;
        }
        ensurePollVoteDelegation(refs);
        ensurePendingMessageDelegation();
        ensureUnavailableMessageDelegation();
        ensureIdentityRootDelegation();
        ensureMessageContextMenuDelegation();
        ensureScrollPinTracking(refs);

        if (!roomId) {
            updateSearchPresentation(refs, { query: '', error: null });
            cleanupEmbeds(refs.messagesList);
            refs.messagesList.replaceChildren();
            refs.messagesList.dataset.clientV2Owner = 'client-v2-conversation-renderer';
              delete refs.messagesList.dataset.roomId;
            delete refs.messagesList.dataset.filteredMessageCount;
            delete refs.messagesList.dataset.totalMessageCount;
            delete refs.messagesList.dataset.searchError;
            delete refs.messagesList.dataset.firstUnreadMessageId;
            delete refs.messagesList.dataset.snapshotLoaded;
            renderTypingIndicator(refs, [], null);
            applyConversationChrome(refs, null, null);
            if (refs.messagesContainer) {
                delete refs.messagesContainer.dataset.roomId;
                delete refs.messagesContainer.dataset.distanceFromBottom;
            }
            dispatchRenderingState(null, { messages: EMPTY_MESSAGE_LIST }, 0, false);
            senderRenderTimelines.clear();
            renderedTimingRoomId = null;
            renderedTimingStatusByMessageId = new Map();
            lastSignature = null;
            lastRenderInputs = null;
            lastRendered = null;
            existingById.clear(); renderedRows = new WeakMap();
            embedRows.clear();
            return;
        }

        const conversation = state?.conversations?.byId?.[roomId] || null;
        const retainedServerHistory = getRetainedServerHistory(state, roomId, conversation);
        const removedRoomType = getRemovedRoomType(state, roomId, conversation);
        const retainedHistory = retainedServerHistory !== null;
        const missingRetainedBoundary = retainedServerHistory === 'missing';
        applyConversationChrome(refs, roomId, conversation);
        const pendingRows = Array.isArray(state?.messages?.pendingByRoomId?.[roomId])
            ? state.messages.pendingByRoomId[roomId]
            : [];
        const committedRows = state?.messages?.byRoomId?.[roomId] ?? EMPTY_MESSAGE_LIST;
        const merged = mergeMessageRows(committedRows, pendingRows);
        const messages = merged.messages;
        const prior = lastRendered?.list === refs.messagesList && lastRendered.roomId === roomId ? lastRendered : null;
        if (!prior) { existingById.clear(); renderedRows = new WeakMap(); embedRows.clear(); }
        const filterResult = filterMessagesForSearch(messages, state?.ui?.chatShell?.searchByRoomId?.[roomId] ?? EMPTY_SEARCH);
        updateSearchPresentation(refs, filterResult);
        const typingRows = getTypingRows(state, roomId);
        let windowStart = 0;
        let oldWindowEnd = prior?.messages.length ?? 0;
        let windowEnd = messageListLength(filterResult.messages);
        if (prior && !filterResult.query) {
            const committedChange = committedRows === prior.committedRows ? messageListLength(committedRows) : messageReferenceChange(committedRows, prior.committedRows);
            if (!prior.query) windowStart = Math.min(committedChange, prior.committedPrefixLength, merged.committedPrefixLength);
            while (windowStart < oldWindowEnd && windowStart < windowEnd && prior.messages[windowStart] === messageAt(filterResult.messages, windowStart)) windowStart++;
            while (oldWindowEnd > windowStart && windowEnd > windowStart && prior.messages[oldWindowEnd - 1] === messageAt(filterResult.messages, windowEnd - 1)) {
                oldWindowEnd--;
                windowEnd--;
            }
            if (windowEnd < messageListLength(filterResult.messages)) { oldWindowEnd++; windowEnd++; }
        }
        const changedMessages = messageListRows(filterResult.messages, windowStart, windowEnd);
        const expectedIds = new Set(changedMessages.map(message => renderedRows.get(message)?.id ?? normalizeId(message.id)));
        const removedIds = new Set((prior?.messages.slice(windowStart, oldWindowEnd) ?? []).map(message => renderedRows.get(message)?.id ?? normalizeId(message.id)).filter(id => !expectedIds.has(id)));
        const containsMessage = id => expectedIds.has(id) || (existingById.has(id) && !removedIds.has(id));
        const pendingOpenAnchor = getPendingOpenAnchor(roomId, containsMessage);
        const pendingOpenAnchorMessageId = normalizeId(pendingOpenAnchor?.messageId);
        const firstUnreadMessageId = getFirstUnreadMessageId(state, roomId, messages, conversation, containsMessage) || pendingOpenAnchorMessageId;
        const previousRoomId = normalizeId(refs.messagesList.dataset?.roomId);
        const roomChanged = previousRoomId !== roomId;
        const previousSnapshotLoaded = refs.messagesList.dataset?.snapshotLoaded === '1';
        const snapshotJustLoaded = !roomChanged &&
            previousRoomId === roomId &&
            previousSnapshotLoaded === false &&
            conversation?.snapshotLoaded === true;
        const shouldApplyOpenAnchor = roomChanged || snapshotJustLoaded;
        const signature = JSON.stringify({
            roomId,
            snapshotLoadStatus: conversation?.snapshotLoadStatus || null,
            snapshotLoadStage: conversation?.snapshotLoadStage || null,
            snapshotLoadError: conversation?.snapshotLoadError || null,
            snapshotLoadRefusal: conversation?.snapshotLoadRefusal || null,
            snapshotLoaded: conversation?.snapshotLoaded === true,
            mlsReadiness: conversation?.mlsReadiness || null,
            mlsReadinessErrorCode: conversation?.mlsReadinessError?.code ?? null,
            localHistoryOnly: conversation?.localHistoryOnly === true,
            retainedServerHistory,
            removedRoomType,
            chatPolicyControls: [conversation?.chatPolicy?.allowReplies ?? null, conversation?.chatPolicy?.allowReactions ?? null, conversation?.chatPolicy?.allowEdits ?? null],
            undecryptableHistoryEventCount: Number(conversation?.undecryptableHistoryEventCount || 0),
            retainedHistoryDrain: conversation?.retainedHistoryDrain ?? null,
            historyRecovery: Number(conversation?.undecryptableHistoryEventCount || 0) > 0 ? historyRecovery.snapshot(roomId) : null,
            // Search text alone does not change the message-list DOM; the matched
            // message ids/signatures and regex error below do.
            searchError: filterResult.error?.message || null,
            firstUnreadMessageId,
            page: conversation?.page || null,
            unreadCount: Number(conversation?.unreadCount || 0),
            typing: typingRows.map((entry) => [
                entry.userId,
                entry.userDisplayName,
                entry.updatedAt
            ])
        });
        const brokenEmbedIds = new Set();
        for (const [id, entry] of embedRows) {
            if (hasBrokenMediaEmbedDom(entry.element, entry.message)) brokenEmbedIds.add(id);
        }
        if (signature === lastSignature && prior && windowStart === prior.messages.length && windowEnd === windowStart && brokenEmbedIds.size === 0) {
            lastRenderInputs = inputs;
            prior.committedRows = committedRows;
            prior.committedPrefixLength = merged.committedPrefixLength;
            prior.query = filterResult.query;
            return;
        }
        if (brokenEmbedIds.size > 0) {
            const suffixOffset = oldWindowEnd - windowEnd;
            for (const id of brokenEmbedIds) {
                const index = findMessageReference(filterResult.messages, id);
                if (index < 0 || messageAt(filterResult.messages, index) !== embedRows.get(id).message) continue;
                windowStart = Math.min(windowStart, index);
                windowEnd = Math.max(windowEnd, index + 1);
            }
            oldWindowEnd = Math.min(prior?.messages.length ?? 0, windowEnd + suffixOffset);
        }
        const nearBottom = getDistanceFromBottom(refs.messagesContainer) <= 40;
        lastRendered = null;
        if (!prior) {
            cleanupEmbeds(refs.messagesList);
            refs.messagesList.replaceChildren();
            renderedTimingStatusByMessageId = new Map();
            existingById.clear(); renderedRows = new WeakMap();
            embedRows.clear();
        }
        removeTransientMessageListElements(refs.messagesList);
        const previousLastMessageId = prior?.lastMessageId ?? null;
        const scrollAnchor = shouldApplyOpenAnchor || nearBottom ? null : captureScrollAnchor(refs, prior?.elements ?? []);

        const renderedElements = [];
        const renderedMessages = [];
        const changedElements = [];
        const messageRenderTimingLogs = [];
        const timingRoomChanged = renderedTimingRoomId !== roomId;
        if (timingRoomChanged) senderRenderTimelines.clear();
        let newMessageCount = 0;
        for (let index = windowStart; index < windowEnd; index += 1) {
            const message = messageAt(filterResult.messages, index);
            const cached = renderedRows.get(message);
            const messageId = cached?.id ?? normalizeId(message?.id);
            if (!messageId) {
                continue;
            }
            const previousElement = renderedElements.at(-1) ?? prior?.elements[windowStart - 1] ?? null;
            if (cached && existingById.get(messageId) === cached.element && cached.previousElement === previousElement
                && messageId !== firstUnreadMessageId && messageId !== prior?.firstUnreadMessageId
                && !brokenEmbedIds.has(messageId)) {
                renderedElements.push(cached.element);
                renderedMessages.push(message);
                continue;
            }
            if (!existingById.has(messageId) && (!previousLastMessageId || isMessageAfter(messageId, previousLastMessageId))) newMessageCount++;
            const signatureValue = getMessageSignature(message);
            const reactionSignatureValue = getMessageReactionSignature(message);
            let element = existingById.get(messageId) || null;
            if (!element || element.dataset?.messageSignature !== signatureValue || hasBrokenMediaEmbedDom(element, message)) {
                if (element) {
                    cleanupMessageElement(element);
                    element.remove();
                }
                element = createMessageElement(message, roomId);
                element.dataset.messageSignature = signatureValue;
                element.dataset.messageReactionSignature = reactionSignatureValue;
            } else {
                tagMessageElement(element, message, roomId);
                updateMessageReactions(element, message, reactionSignatureValue);
            }
            existingById.set(messageId, element);
            renderedRows.set(message, { id: messageId, element, previousElement });
            if (hasMediaEmbedPreview(message)) embedRows.set(messageId, { message, element });
            else embedRows.delete(messageId);
            const previous = renderedElements.at(-1) ?? prior?.elements[windowStart - 1] ?? null;
            const previousUserId = groupingUserId(renderedMessages.at(-1) ?? prior?.messages[windowStart - 1]);
            const userId = groupingUserId(message);
            element.classList.toggle('continued-from-previous', Boolean(previousUserId && userId && previousUserId === userId));
            if (messageId === firstUnreadMessageId) {
                setDatasetValue(element, 'firstUnread', '1');
            } else {
                delete element.dataset.firstUnread;
            }
            placeMessageElement(refs.messagesList, element, previous);
            renderedElements.push(element);
            renderedMessages.push(message);
            changedElements.push(element);
            const renderStatus = message?.sendStatus ? String(message.sendStatus) : 'persisted';
            if (
                shouldLogMessageRenderTiming(message) &&
                (timingRoomChanged || renderedTimingStatusByMessageId.get(messageId) !== renderStatus)
            ) {
                messageRenderTimingLogs.push({
                    message,
                    messageId,
                    element,
                    renderStatus
                });
            }
            renderedTimingStatusByMessageId.set(messageId, renderStatus);
        }

        if (prior) {
            prior.elements.splice(windowStart, oldWindowEnd - windowStart, ...renderedElements);
            prior.messages.splice(windowStart, oldWindowEnd - windowStart, ...renderedMessages);
        }
        const completeElements = prior?.elements ?? renderedElements;
        const completeMessages = prior?.messages ?? renderedMessages;
        renderedTimingRoomId = roomId;
        for (const messageId of removedIds) {
            const element = existingById.get(messageId);
            renderedTimingStatusByMessageId.delete(messageId);
            embedRows.delete(messageId);
            existingById.delete(messageId);
            if (element) { cleanupMessageElement(element); element.remove(); }
        }
        if (prior?.firstUnreadMessageId !== firstUnreadMessageId) {
            const oldUnread = existingById.get(prior?.firstUnreadMessageId);
            if (oldUnread) delete oldUnread.dataset.firstUnread;
            const newUnread = existingById.get(firstUnreadMessageId);
            if (newUnread) setDatasetValue(newUnread, 'firstUnread', '1');
        }

        const snapshotLoading = conversation?.snapshotLoadStatus === 'loading' && conversation?.snapshotLoaded !== true;
        const retainedDrainPending = conversation?.retainedHistoryDrain?.status === 'pending';
        const snapshotFailed = (conversation?.snapshotLoadStatus === 'failed' || conversation?.snapshotLoadRefusal) && conversation?.snapshotLoaded !== true;
        if (snapshotLoading || snapshotFailed) {
            refs.messagesList.appendChild(createHistoryLoadingIndicator(
                roomId,
                snapshotFailed && !conversation?.snapshotLoadRefusal ? (conversation?.snapshotLoadError || { message: 'unknown error' }) : null,
                conversation?.snapshotLoadRefusal
            ));
        }
        if (retainedDrainPending) refs.messagesList.appendChild(createHistoryLoadingIndicator(
            roomId, { code: RETAINED_ROOM_HISTORY_PENDING_CODE }, null
        ));
        const readOnly = isLocalHistoryConversation(conversation) || isConversationMlsReadinessBlocked(state?.conversations, roomId);
        const chatPolicy = conversation?.chatPolicy;
        const rowControlKey = `${readOnly}|${chatPolicy?.allowReplies === false}|${chatPolicy?.allowReactions === false}|${chatPolicy?.allowEdits === false}`;
        for (const root of !prior || rowControlKey !== lastRowControlKey ? [refs.messagesList] : changedElements) {
            applyRowControls(root, readOnly, chatPolicy);
        }
        for (const notice of pendingLinkRefusalNotices) {
            if (!notice.isConnected) pendingLinkRefusalNotices.delete(notice);
            else if (conversation?.mlsReadiness === 'ready' && refs.messagesList.contains(notice)) {
                notice.remove();
                pendingLinkRefusalNotices.delete(notice);
            }
        }
        lastRowControlKey = rowControlKey;
        const roomAccessBlocked = conversationAccessDenial(conversation) !== null || isConversationMlsReadinessBlocked(state?.conversations, roomId);
        const loadRefusal = conversation?.snapshotLoadRefusal;
        const indicatorStatesRefusal = snapshotFailed && Boolean(loadRefusal) && loadRefusal.code === conversation?.mlsReadinessError?.code;
        if (roomAccessBlocked && !indicatorStatesRefusal) {
            refs.messagesList.prepend(createBlockedRoomNotice(roomId, conversation, removedRoomType));
        }
        if (retainedHistory) refs.messagesList.prepend(createRetainedHistoryNotice(roomId, missingRetainedBoundary));
        const undecryptableHistoryEventCount = Number(conversation?.undecryptableHistoryEventCount || 0);
        if (undecryptableHistoryEventCount > 0 && !snapshotLoading && (!snapshotFailed || retainedDrainPending)) {
            refs.messagesList.prepend(createUndecryptableHistoryNotice(roomId, undecryptableHistoryEventCount, historyRecovery.snapshot(roomId)));
        }
        const moreHistoryAvailable = messageListLength(messages) === 0 && conversation?.page?.hasMoreBefore === true;
        const emptyFallbackVisible = messageListLength(filterResult.messages) === 0 &&
            undecryptableHistoryEventCount === 0 &&
            !moreHistoryAvailable &&
            !snapshotLoading && !snapshotFailed;
        if (emptyFallbackVisible) {
            refs.messagesList.appendChild(createEmptyFallback(filterResult, messageListLength(messages), roomId, retainedHistory));
        }

        refs.messagesList.dataset.clientV2Owner = 'client-v2-conversation-renderer';
        refs.messagesList.dataset.renderOwner = 'client-v2-conversation-renderer';
        refs.messagesList.dataset.roomId = roomId;
        refs.messagesList.dataset.filteredMessageCount = String(messageListLength(filterResult.messages));
        refs.messagesList.dataset.totalMessageCount = String(messageListLength(messages));
        refs.messagesList.dataset.searchError = filterResult.error?.message || '';
        refs.messagesList.dataset.firstUnreadMessageId = firstUnreadMessageId || '';
        refs.messagesList.dataset.snapshotLoaded = conversation?.snapshotLoaded === true ? '1' : '0';
        renderTypingIndicator(refs, typingRows, roomId);
        updateTopLoader(refs, conversation);
        for (const root of prior ? changedElements : [refs.messagesList]) hydrateImages(root);
        if (embedRows.size > 0) scheduleVisibleEmbedActivation();

        if (shouldApplyOpenAnchor) {
            const unreadElement = firstUnreadMessageId
                ? refs.messagesList.querySelector(`[data-message-id="${String(firstUnreadMessageId).replace(/"/g, '\\"')}"]`)
                : null;
            let anchorMode = 'bottom';
            if (unreadElement && refs.messagesContainer) {
                scrollPinTarget = { mode: 'message', messageId: firstUnreadMessageId, offset: 16 };
                anchorMode = 'first-unread';
            } else if (refs.messagesContainer) {
                scrollPinTarget = { mode: 'bottom' };
            }
            applyScrollPin(refs);
            const visibleAfterOpen = getVisibleMessageElements(refs, roomId);
            diagnostics.lastOpenAnchor = {
                roomId: roomId,
                mode: anchorMode,
                reason: roomChanged ? 'room-changed' : 'snapshot-loaded',
                firstUnreadMessageId: firstUnreadMessageId || null,
                firstUnreadVisible: Boolean(unreadElement && visibleAfterOpen.includes(unreadElement)),
                scrollTop: Number(refs.messagesContainer?.scrollTop || 0),
                distanceFromBottom: getDistanceFromBottom(refs.messagesContainer),
                openedAt: new Date().toISOString()
            };
            if (pendingOpenAnchor) {
                clearPendingOpenAnchor(pendingOpenAnchor);
            }
            setNewMessageIndicator(refs, false);
        } else if (nearBottom && refs.messagesContainer) {
            scrollPinTarget = { mode: 'bottom' };
            applyScrollPin(refs);
            setNewMessageIndicator(refs, false);
        } else if (scrollAnchor?.messageId && refs.messagesContainer) {
            const anchorElement = existingById.get(scrollAnchor.messageId);
            if (anchorElement) {
                refs.messagesContainer.scrollTop = Math.max(0, Number(anchorElement.offsetTop || 0) - Number(scrollAnchor.offset || 0));
            }
            const nextLastMessageId = normalizeId(messageAt(filterResult.messages, messageListLength(filterResult.messages) - 1)?.id);
            if (nextLastMessageId && previousLastMessageId && nextLastMessageId !== previousLastMessageId && newMessageCount > 0) {
                setNewMessageIndicator(refs, true, newMessageCount);
            }
        }

        if (refs.messagesContainer) {
            refs.messagesContainer.dataset.clientV2Owner = 'client-v2-conversation-renderer';
            refs.messagesContainer.dataset.renderOwner = 'client-v2-conversation-renderer';
            refs.messagesContainer.dataset.roomId = roomId;
            refs.messagesContainer.dataset.distanceFromBottom = String(getDistanceFromBottom(refs.messagesContainer));
        }
        if (messageRenderTimingLogs.length > 0) {
            const containerRect = refs.messagesContainer?.getBoundingClientRect?.() || null;
            for (const entry of messageRenderTimingLogs) {
                const rect = entry.element.getBoundingClientRect();
                const visibleInViewport = Boolean(containerRect) &&
                    rect.width > 0 &&
                    rect.height > 0 &&
                    rect.bottom > containerRect.top &&
                    rect.top < containerRect.bottom;
                const clientEventId = entry.message?.clientEventId;
                if (entry.message?.isOwn === true && typeof clientEventId === 'string' && clientEventId) {
                    const timeline = senderRenderTimelines.get(clientEventId) ?? { pendingRenderedAtMs: null, committedRenderedAtMs: null };
                    const mark = entry.renderStatus === 'persisted' ? 'committedRenderedAtMs' : 'pendingRenderedAtMs';
                    if (timeline[mark] === null) timeline[mark] = Date.now();
                    senderRenderTimelines.set(clientEventId, timeline);
                    while (senderRenderTimelines.size > SENDER_COMMAND_LIMIT) senderRenderTimelines.delete(senderRenderTimelines.keys().next().value);
                }
                logClientDebug('[ClientV2] message DOM rendered', {
                    roomId,
                    messageId: entry.messageId,
                    clientEventId: entry.message?.clientEventId || null,
                    sendStatus: entry.renderStatus,
                    isOwn: entry.message?.isOwn === true,
                    messageLength: String(entry.message?.message ?? '').length,
                    createdAt: entry.message?.createdAt || null,
                    visibleInViewport,
                    distanceFromBottom: getDistanceFromBottom(refs.messagesContainer)
                });
            }
        }

        diagnostics.ready = true;
        diagnostics.renderCount += 1;
        diagnostics.lastRenderedAt = new Date().toISOString();
        diagnostics.lastRoomId = roomId;
        diagnostics.lastMessageCount = messageListLength(filterResult.messages);
        diagnostics.lastError = filterResult.error;
        lastSignature = signature;
        lastRenderInputs = inputs;
        lastRendered = { list: refs.messagesList, roomId, messages: completeMessages, elements: completeElements, committedRows, committedPrefixLength: merged.committedPrefixLength, query: filterResult.query, firstUnreadMessageId, lastMessageId: normalizeId(completeMessages.at(-1)?.id) };
        dispatchRenderingState(roomId, filterResult, messageListLength(messages), emptyFallbackVisible);
        options.onViewportChanged?.();
    }

    function renderSafely(state) {
        try {
            render(state);
        } catch (error) {
            diagnostics.lastError = {
                name: error?.name || 'Error',
                message: error?.message || String(error)
            };
            console.error('[ClientV2] Conversation renderer failed', error);
        }
    }

    function start() {
        if (unsubscribe) {
            return;
        }
        rendererRunning = true;
        const flushScheduledRender = () => {
            if (renderFrameHandle !== null) {
                browserRuntime.cancelAnimationFrame(renderFrameHandle);
                renderFrameHandle = null;
            }
            renderSafely(store.getState());
        };
        unsubscribeHistoryRecovery = historyRecovery.subscribe(() => {
            lastRenderInputs = null;
            flushScheduledRender();
        });
        unsubscribe = store.subscribe((nextState, previousState) => {
            if (sameRenderInputs(getRenderInputs(nextState)) && embedRows.size === 0) return;
            const nextRoomId = normalizeId(nextState?.conversations?.activeRoomId);
            const previousRoomId = normalizeId(previousState?.conversations?.activeRoomId);
            if (nextRoomId !== previousRoomId) {
                flushScheduledRender();
                return;
            }
            if (renderFrameHandle !== null) {
                return;
            }
            renderFrameHandle = browserRuntime.requestAnimationFrame(flushScheduledRender);
        });
        render(store.getState());
    }

    function stop() {
        senderRenderTimelines.clear();
        existingById.clear(); renderedRows = new WeakMap();
        embedRows.clear();
        lastRenderInputs = null;
        lastRendered = null;
        unsubscribeHistoryRecovery?.();
        unsubscribeHistoryRecovery = null;
        pendingLinkRefusalNotices.clear();
        rendererRunning = false;
        invalidateMessageContextMenu();
        if (unsubscribe) {
            unsubscribe();
            unsubscribe = null;
        }
        if (renderFrameHandle !== null) {
            browserRuntime.cancelAnimationFrame(renderFrameHandle);
            renderFrameHandle = null;
        }
        if (pollVoteDelegationTarget && pollVoteDelegationHandler) {
            pollVoteDelegationTarget.removeDocumentEventListener('click', pollVoteDelegationHandler, true);
            pollVoteDelegationTarget = null;
            pollVoteDelegationHandler = null;
        }
        if (pendingMessageDelegationTarget && pendingMessageDelegationHandler) {
            pendingMessageDelegationTarget.removeDocumentEventListener('click', pendingMessageDelegationHandler, true);
            pendingMessageDelegationTarget = null;
            pendingMessageDelegationHandler = null;
        }
        if (identityRootDelegationTarget && identityRootDelegationHandler) {
            identityRootDelegationTarget.removeDocumentEventListener('click', identityRootDelegationHandler, true);
            identityRootDelegationTarget = null;
            identityRootDelegationHandler = null;
        }
        if (unavailableMessageDelegationTarget && unavailableMessageDelegationHandler) {
            unavailableMessageDelegationTarget.removeDocumentEventListener('click', unavailableMessageDelegationHandler, true);
            unavailableMessageDelegationTarget = null;
            unavailableMessageDelegationHandler = null;
        }
        if (messageContextMenuDelegationTarget && messageContextMenuDelegationHandler) {
            messageContextMenuDelegationTarget.removeDocumentEventListener('contextmenu', messageContextMenuDelegationHandler, true);
            messageContextMenuDelegationTarget = null;
            messageContextMenuDelegationHandler = null;
        }
        dismissMessageContextMenu();
        if (typingExpiryTimer) {
            clearScheduledTimeout(typingExpiryTimer);
            typingExpiryTimer = null;
        }
        if (visibleEmbedActivationTimer) {
            clearScheduledTimeout(visibleEmbedActivationTimer);
            visibleEmbedActivationTimer = null;
        }
        if (scrollPinObserver) {
            scrollPinObserver.disconnect();
            scrollPinObserver = null;
            scrollPinObservedList = null;
        }
        if (scrollPinScrollTarget && scrollPinScrollHandler) {
            scrollPinScrollTarget.removeEventListener('scroll', scrollPinScrollHandler);
        }
        scrollPinScrollTarget = null;
        scrollPinScrollHandler = null;
        scrollPinTarget = null;
        lastProgrammaticScrollTop = null;
    }

    start();

    return Object.freeze({
        render,
        stop,
        getSenderRenderTimeline({ roomId, clientEventId }) {
            if (roomId !== renderedTimingRoomId) return null;
            const timeline = senderRenderTimelines.get(clientEventId);
            return timeline ? { ...timeline } : null;
        },
        getSnapshot({ roomId = null, messageId = null } = {}) {
            const refs = getRefs();
            const normalizedRoomId = normalizeId(roomId) || normalizeId(refs.messagesList?.dataset?.roomId);
            const state = store.getState();
            const conversation = normalizedRoomId ? state?.conversations?.byId?.[normalizedRoomId] || null : null;
            const visibleElements = getVisibleMessageElements(refs, normalizedRoomId);
            const recentOpenFirstUnreadTargetId = (
                diagnostics.lastOpenAnchor?.mode === 'first-unread' &&
                normalizeId(diagnostics.lastOpenAnchor?.roomId) === normalizedRoomId
            )
                ? normalizeId(diagnostics.lastOpenAnchor?.firstUnreadMessageId)
                : null;
            const firstUnreadTargetId = getFirstUnreadTargetId(
                conversation,
                refs.messagesList,
                recentOpenFirstUnreadTargetId
            );
            const firstUnreadElement = firstUnreadTargetId
                ? refs.messagesList?.querySelector?.(`[data-message-id="${String(firstUnreadTargetId).replace(/"/g, '\\"')}"]`) || null
                : null;
            const firstUnreadVisible = Boolean(firstUnreadElement && visibleElements.includes(firstUnreadElement));
            const badgeState = normalizedRoomId
                ? state?.ui?.chatShell?.badgesByRoom?.[normalizedRoomId] || null
                : null;
            const renderedBadge = normalizedRoomId
                ? browserRuntime.querySelector(`.unread-badge[data-unread-for="${String(normalizedRoomId).replace(/"/g, '\\"')}"]`) || null
                : null;
            const selector = messageId
                ? `.message-item[data-message-id="${String(messageId).replace(/"/g, '\\"')}"]`
                : '.message-item[data-message-id]';
            const messageElements = Array.from(refs.messagesList?.querySelectorAll?.(selector) || []);
            return clone({
                ...diagnostics,
                roomId: normalizedRoomId,
                activeRoomId: normalizeId(state?.conversations?.activeRoomId),
                requestedMessageId: normalizeId(messageId),
                listTagged: refs.messagesList?.dataset?.clientV2Owner === 'client-v2-conversation-renderer',
                renderedMessageCount: messageElements.length,
                filteredMessageCount: Number(refs.messagesList?.dataset?.filteredMessageCount || messageElements.length),
                totalMessageCount: Number(refs.messagesList?.dataset?.totalMessageCount || messageElements.length),
                searchError: refs.messagesList?.dataset?.searchError || null,
                emptyFallbackVisible: Boolean(refs.messagesList?.querySelector?.('[data-empty-fallback="1"]')),
                viewport: {
                    scrollTop: Number(refs.messagesContainer?.scrollTop || 0),
                    scrollHeight: Number(refs.messagesContainer?.scrollHeight || 0),
                    clientHeight: Number(refs.messagesContainer?.clientHeight || 0),
                    distanceFromBottom: getDistanceFromBottom(refs.messagesContainer),
                    firstVisibleMessageId: normalizeId(visibleElements[0]?.dataset?.messageId),
                    lastVisibleMessageId: normalizeId(visibleElements[visibleElements.length - 1]?.dataset?.messageId),
                    firstUnreadTargetId,
                    firstUnreadVisible,
                    newMessageIndicatorVisible: Boolean(refs.newMessagesIndicator && refs.newMessagesIndicator.style?.display !== 'none'),
                    newMessageIndicatorText: String(refs.newMessagesIndicator?.textContent || '').trim()
                },
                unreadBadge: {
                    state: badgeState,
                    dom: renderedBadge
                        ? {
                            text: String(renderedBadge.textContent || '').trim(),
                            visible: renderedBadge.style?.display !== 'none',
                            owner: resolveDatasetOwner(renderedBadge),
                            hasMention: renderedBadge.getAttribute?.('data-has-mention') === '1'
                        }
                        : null,
                    capturedAt: new Date().toISOString()
                },
                searchControls: {
                    inputOwner: resolveDatasetOwner(refs.searchInput),
                    clearOwner: resolveDatasetOwner(refs.searchClearButton),
                    query: String(refs.searchInput?.value || ''),
                    clearVisible: refs.searchClearButton?.style?.display !== 'none',
                    inputTitle: String(refs.searchInput?.getAttribute?.('title') || '')
                },
                renderedMessages: messageElements.map((element) => ({
                    messageId: normalizeId(element.dataset?.messageId),
                    clientEventId: normalizeId(element.dataset?.clientEventId),
                    sendStatus: normalizeId(element.dataset?.sendStatus),
                    roomId: normalizeId(element.dataset?.roomId),
                    owner: resolveDatasetOwner(element),
                    messageSending: element.classList?.contains?.('message-sending') === true,
                    messageFailed: element.classList?.contains?.('message-failed') === true,
                    text: String(element.querySelector?.('.message-text')?.textContent || '').trim()
                })),
                typingIndicator: {
                    present: Boolean(refs.typingIndicator),
                    visible: refs.typingIndicator?.classList?.contains?.('is-visible') === true,
                    owner: resolveDatasetOwner(refs.typingIndicator),
                    roomId: normalizeId(refs.typingIndicator?.dataset?.roomId),
                    text: String(refs.typingText?.textContent || '').trim()
                },
                nonClientV2DuplicateCount: messageId
                    ? Array.from(browserRuntime.querySelectorAll(`.message-item[data-message-id="${String(messageId).replace(/"/g, '\\"')}"]`) || [])
                        .filter((element) => element.dataset?.clientV2Owner !== 'client-v2-conversation-renderer').length
                    : 0
            });
        }
    });
}

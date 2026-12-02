import { EMPTY_MESSAGE_LIST, isMessageList, findMessage, findMessageReference } from '../core/appStore/messagesReducer.js';
import { conversationRemoteRefusal } from '../core/appStore/conversationsReducer.js';
import { describeConversationRefusal, describeQuoteUnavailable } from '../shared/commandResultCopy.js';
import { normalizeChatMessageDTO, CHAT_MESSAGE_MAX_LENGTH, ROOM_CHAT_REFUSAL_CODES } from '../../../shared/chatDtoContract.mjs';
import { isSequenceIdText } from '../../../shared/idFamilyContract.mjs';
import { createForbiddenRoomDTOFieldSet } from '../../../shared/roomDtoForbiddenFields.mjs';
import { createConversationPollComposerEventOwner } from './createConversationPollComposerEventOwner.js';
import { createConversationRoomMlsReadinessPolicy } from './conversationCommandKernel.js';

const SOURCE = 'client-v2-conversation-send-reply-owner';
const REPLY_QUOTE_HIGHLIGHT_CLASS = 'highlight-flash';
const OWNED_METHODS = Object.freeze(['sendMessage', 'createPoll']);
const FORBIDDEN_ROOM_COMMAND_FIELDS = createForbiddenRoomDTOFieldSet();

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function normalizeId(value) {
    const normalized = (value ?? '');
    return normalized || null;
}

function isReplyableMessage(message) {
    return isSequenceIdText(normalizeId(message?.id)) && message?.type !== 'system' && !message?.deletedAt;
}

function refuseOutgoingText({ text, replyQuote, policy }) {
    if (replyQuote && policy?.allowReplies === false) {
        return Object.freeze({ outcome: 'refused', code: ROOM_CHAT_REFUSAL_CODES.repliesDisabled, message: 'Replies are turned off in this room.', source: SOURCE });
    }
    const maxLength = policy === null ? CHAT_MESSAGE_MAX_LENGTH : policy.maxMessageLength;
    if (replyQuote && !isSequenceIdText(replyQuote.id)) {
        return Object.freeze({ outcome: 'refused', code: 'CHAT_REPLY_TARGET_NOT_REPLYABLE', message: "This message can't be replied to.", source: SOURCE });
    }
    if (text.length > maxLength) {
        return Object.freeze({
            outcome: 'refused',
            code: policy === null ? 'CHAT_MESSAGE_TOO_LONG' : ROOM_CHAT_REFUSAL_CODES.messageTooLong,
            message: `This message is ${text.length.toLocaleString('en-US')} characters. Messages can be up to ${maxLength.toLocaleString('en-US')} characters. Shorten it or attach it as a file.`,
            source: SOURCE
        });
    }
    return null;
}

function normalizeText(value) {
    return String(value ?? '').trim();
}

function normalizeQuoteText(value) {
    return String(value ?? '');
}

function getMessageText(message) {
    return normalizeQuoteText(message?.message ?? message?.text);
}



function requireCommittedChatMessageDTO(value, roomId) {
    const normalized = normalizeChatMessageDTO(value);
    if (
        !normalized ||
        !normalizeId(normalized.id) ||
        !normalizeId(normalized.clientEventId) ||
        normalizeId(normalized.roomId) !== roomId
    ) {
        throw new Error('[ClientV2] Conversation send/reply owner sendMessage returned an invalid canonical ChatMessageDTO');
    }
    return value;
}

function parseSlashPollCommand(text) {
    if (!/^\/poll(\s|$)/i.test(text)) {
        return null;
    }
    const segments = text
        .replace(/^\/poll/i, '')
        .split('|')
        .map((segment) => segment.trim())
        .filter(Boolean);
    if (segments.length < 3) {
        return { error: 'Poll syntax: /poll Question | Option 1 | Option 2' };
    }
    return { question: segments[0], options: segments.slice(1) };
}

function assertNoRoomCommandAliases(payload, operationName) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error(`[ClientV2] ${operationName} requires one object payload`);
    }
    const forbidden = Object.keys(payload).filter((key) => FORBIDDEN_ROOM_COMMAND_FIELDS.has(key));
    if (forbidden.length > 0) {
        throw new Error(`[ClientV2] ${operationName} rejects room command alias fields: ${forbidden.join(', ')}`);
    }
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

function isRoomMlsConversation(conversation) {
    return conversation?.encryptionMode === 'mls_v2';
}

function validateBrowserRuntime(browserRuntime) {
    const requiredMethods = [
        'querySelector',
        'getElementById',
        'addDocumentEventListener',
        'removeDocumentEventListener',
        'scheduleTimeout',
        'clearScheduledTimeout',
        'createEvent'
    ];
    if (!browserRuntime || typeof browserRuntime !== 'object') {
        throw new Error('[ClientV2] createConversationSendReplyOwner requires browserRuntime');
    }
    for (const methodName of requiredMethods) {
        if (typeof browserRuntime[methodName] !== 'function') {
            throw new Error(`[ClientV2] createConversationSendReplyOwner browserRuntime requires ${methodName}()`);
        }
    }
}

export function createConversationSendReplyOwner(options = {}) {
    if (!options.store || typeof options.store.getState !== 'function') {
        throw new Error('[ClientV2] createConversationSendReplyOwner requires store');
    }
    if (typeof options.store.dispatch !== 'function') {
        throw new Error('[ClientV2] createConversationSendReplyOwner requires store.dispatch');
    }
    if (typeof options.store.subscribe !== 'function') {
        throw new Error('[ClientV2] createConversationSendReplyOwner requires store.subscribe');
    }
    if (!options.commands || typeof options.commands !== 'object') {
        throw new Error('[ClientV2] createConversationSendReplyOwner requires commands');
    }
    const prepareConversationOpen = typeof options.prepareConversationOpen === 'function'
        ? options.prepareConversationOpen
        : null;
    if (!prepareConversationOpen) {
        throw new Error('[ClientV2] createConversationSendReplyOwner requires prepareConversationOpen');
    }
    const ensureTextRoomMlsReadyForForeground = typeof options.ensureTextRoomMlsReadyForForeground === 'function'
        ? options.ensureTextRoomMlsReadyForForeground
        : null;
    if (!ensureTextRoomMlsReadyForForeground) {
        throw new Error('[ClientV2] createConversationSendReplyOwner requires ensureTextRoomMlsReadyForForeground');
    }
    const browserRuntime = options.browserRuntime;
    validateBrowserRuntime(browserRuntime);
    if (typeof options.logger?.client?.debug !== 'function') {
        throw new Error('[ClientV2] createConversationSendReplyOwner requires logger.client.debug');
    }
    const store = options.store;
    const commands = options.commands;
    const logger = options.logger;
    const diagnostics = {
        source: SOURCE,
        ready: false,
        installed: false,
        visibleSendControlReady: false,
        visibleSendAttemptCount: 0,
        directVisibleSendButtonBound: false,
        installCount: 0,
        ownedMethods: [...OWNED_METHODS],
        installedTargets: [],
        commandSource: 'client-v2-kernel-command',
        lastAction: null,
        lastVisibleSendEvent: null,
        lastError: null,
        callCounts: Object.fromEntries(OWNED_METHODS.map((method) => [method, 0]))
    };
    let installTimer = null;
    let installGeneration = 0;
    let sendControlEventsBound = false;
    let replyQuoteEventsBound = false;
    let unsubscribeStore = null;
    let pendingLinkRefusalVisible = false;
    let pollComposerEventOwner = null;
    let lastActiveRoomId = null;
    let visibleSendInFlight = null;
    let directVisibleSendButton = null;
    const trackedTimeoutIds = new Set();
    const sendControlEventDisposers = [];
    const directSendButtonEventDisposers = [];
    const replyQuoteEventDisposers = [];
    const composerDrafts = new Map();

    function getState() {
        return store.getState();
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

    function getActiveRoomId() {
        return normalizeId(getState()?.conversations?.activeRoomId);
    }

    function isCurrentGeneration(generation) {
        return generation === installGeneration;
    }

    function assertCurrentGeneration(generation, operation) {
        if (!isCurrentGeneration(generation)) {
            throw new Error(`[ClientV2] Conversation send/reply owner stopped during ${operation}`);
        }
    }

    function scheduleTrackedTimeout(callback, delayMs) {
        let timeoutId = null;
        timeoutId = browserRuntime.scheduleTimeout(() => {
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
        browserRuntime.clearScheduledTimeout(timeoutId);
    }

    const roomMlsReadiness = createConversationRoomMlsReadinessPolicy({
        store,
        getConversation,
        ensureTextRoomMlsReadyForForeground,
        source: SOURCE,
        getGeneration: () => installGeneration,
        isCurrent: isCurrentGeneration
    });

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

    async function runOwned(method, command, payload, argsSummary, resultMapper = null) {
        const commandFn = commands[command];
        if (typeof commandFn !== 'function') {
            throw new Error(`[ClientV2] Conversation send/reply owner missing command: ${command}`);
        }
        try {
            const result = await commandFn(payload);
            const mapped = typeof resultMapper === 'function' ? resultMapper(result) : result;
            recordAction(method, command, argsSummary, summarizeValue(mapped), null);
            return mapped;
        } catch (error) {
            recordAction(method, command, argsSummary, null, error);
            throw error;
        }
    }

    function getActiveReplyQuote(roomId = getActiveRoomId()) {
        const quote = getState()?.ui?.chatShell?.replyQuote || null;
        const normalizedRoomId = normalizeId(roomId);
        if (!quote || !normalizedRoomId || normalizeId(quote.roomId) !== normalizedRoomId) {
            return null;
        }
        return {
            id: normalizeId(quote.id),
            roomId: normalizedRoomId,
            userId: normalizeId(quote.userId),
            text: normalizeQuoteText(quote.text),
            userDisplayName: normalizeText(quote.userDisplayName) || 'User'
        };
    }

    function setReplyQuote(replyQuote) {
        const accessRefusal = conversationRemoteRefusal(getConversation(replyQuote?.roomId ?? getActiveRoomId()));
        if (accessRefusal) return accessRefusal;
        store.dispatch({
            type: 'chatShell/replyQuoteChanged',
            payload: {
                replyQuote,
                source: SOURCE,
                owner: SOURCE
            }
        });
        renderReplyQuotePreview();
    }

    function clearReplyQuote() {
        if (!getState()?.ui?.chatShell?.replyQuote) {
            renderReplyQuotePreview();
            return;
        }
        store.dispatch({
            type: 'chatShell/replyQuoteChanged',
            payload: {
                replyQuote: null,
                clear: true,
                source: SOURCE,
                owner: SOURCE
            }
        });
        renderReplyQuotePreview();
    }

    function clearReplyQuoteIfCurrent(replyQuote) {
        const current = getActiveReplyQuote(replyQuote?.roomId);
        if (
            current &&
            normalizeId(current.id) === normalizeId(replyQuote?.id) &&
            normalizeId(current.roomId) === normalizeId(replyQuote?.roomId)
        ) {
            clearReplyQuote();
        }
    }

    function getComposerElement() {
        return browserRuntime.querySelector('#messageEditor .overtype-input') || null;
    }

    function focusComposer() {
        const composer = getComposerElement();
        if (composer && typeof composer.focus === 'function') {
            composer.focus();
        }
    }

    function createReplyQuoteFromMessage(message, roomId) {
        const id = normalizeId(message?.id);
        const normalizedRoomId = normalizeId(roomId) || normalizeId(message?.roomId);
        const userId = normalizeId(message?.userId);
        const userDisplayName = normalizeText(message?.userDisplayName);
        if (!id || !normalizedRoomId || !userId || !userDisplayName) {
            throw new Error('[ClientV2] Reply target is missing canonical id, roomId, userId, or userDisplayName');
        }
        return {
            id,
            roomId: normalizedRoomId,
            userId,
            text: getMessageText(message),
            userDisplayName
        };
    }

    function insertQuotePreviewBar(editor, bar) {
        const wrapper = editor?.closest?.('.message-input-wrapper') || editor;
        if (!wrapper?.parentNode) {
            return false;
        }
        wrapper.parentNode.insertBefore(bar, wrapper);
        return true;
    }

    function renderReplyQuotePreview() {
        const quote = getActiveReplyQuote();
        let bar = browserRuntime.getElementById('quotePreviewBar') || null;
        if (!quote) {
            if (bar) {
                bar.style.display = 'none';
                bar.replaceChildren?.();
            }
            return;
        }

        const editor = browserRuntime.getElementById('messageEditor') || null;
        if (!editor) {
            return;
        }
        if (!bar) {
            const documentObject = editor.ownerDocument;
            bar = documentObject.createElement('div');
            bar.id = 'quotePreviewBar';
            bar.className = 'quote-preview-bar';
            bar.dataset.clientV2Owner = SOURCE;
            bar.dataset.renderOwner = SOURCE;
            if (!insertQuotePreviewBar(editor, bar)) {
                return;
            }
        }

        const documentObject = bar.ownerDocument;
        const truncated = quote.text.length > 100 ? `${quote.text.slice(0, 97)}...` : quote.text;
        bar.replaceChildren();
        bar.dataset.clientV2Owner = SOURCE;
        bar.dataset.renderOwner = SOURCE;
        bar.dataset.quoteMessageId = quote.id;
        bar.dataset.quoteRoomId = quote.roomId;

        const label = documentObject.createElement('span');
        label.className = 'quote-preview-label';
        label.textContent = `Replying to ${quote.userDisplayName}`;
        bar.appendChild(label);

        const preview = documentObject.createElement('span');
        preview.className = 'quote-preview-text';
        preview.textContent = truncated || '(no content)';
        bar.appendChild(preview);

        const closeButton = documentObject.createElement('button');
        closeButton.className = 'quote-preview-close';
        closeButton.type = 'button';
        closeButton.title = 'Cancel reply';
        closeButton.setAttribute('aria-label', 'Cancel reply');
        closeButton.textContent = 'x';
        closeButton.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            clearReplyQuote();
            focusComposer();
        });
        bar.appendChild(closeButton);
        bar.style.display = 'flex';
    }

    function escapeAttributeValue(value) {
        return String(value ?? '').replace(/["\\]/g, '\\$&');
    }

    function scrollToQuotedMessage(quoteId) {
        const normalizedQuoteId = normalizeId(quoteId);
        if (!normalizedQuoteId) {
            return false;
        }
        const list = browserRuntime.getElementById('messagesList') || null;
        const element = list?.querySelector?.(`[data-message-id="${escapeAttributeValue(normalizedQuoteId)}"]`) || null;
        if (!element) {
            return false;
        }
        element.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
        element.classList.add(REPLY_QUOTE_HIGHLIGHT_CLASS);
        scheduleTrackedTimeout(() => {
            element.classList.remove(REPLY_QUOTE_HIGHLIGHT_CLASS);
        }, 1500);
        return true;
    }

    function handleReplyQuoteClick(event) {
        if (event.type !== 'click') {
            return;
        }
        const target = event?.target && typeof event.target.closest === 'function'
            ? event.target
            : null;
        if (!target) {
            return;
        }
        const list = browserRuntime.getElementById('messagesList') || null;
        if (!list) {
            return;
        }

        const replyButton = target.closest('.reply-btn');
        if (replyButton && list.contains(replyButton)) {
            const messageElement = replyButton.closest('.message-item[data-message-id]');
            const messageId = normalizeId(replyButton.dataset?.messageId);
            const roomId = getActiveRoomId();
            if (getConversation(roomId)?.chatPolicy?.allowReplies === false) {
                event.preventDefault();
                event.stopPropagation();
                return;
            }
            const message = findMessage(getRows(roomId), messageId);
            if (!message) {
                const renderedRoomId = normalizeId(messageElement?.dataset?.roomId);
                if (renderedRoomId && renderedRoomId !== roomId) {
                    event.preventDefault();
                    event.stopPropagation();
                    event.stopImmediatePropagation?.();
                    logger.client.debug('[ClientV2] Reply target is rendered from a non-active conversation', {
                        roomId,
                        renderedRoomId,
                        messageId
                    });
                    return;
                }
                throw new Error('[ClientV2] Reply target is not in the active conversation rows');
            }
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation?.();
            if (!isReplyableMessage(message)) {
                logger.client.debug('[ClientV2] Reply target is not replyable', { roomId, messageId });
                return;
            }
            const refusal = setReplyQuote(createReplyQuoteFromMessage(message, roomId));
            if (refusal) return refusal;
            focusComposer();
            return;
        }

        const quoteBlock = target.closest('.quote-reply-block');
        if (quoteBlock && list.contains(quoteBlock)) {
            const quoteId = normalizeId(quoteBlock.dataset?.quoteMessageId);
            if (quoteId) {
                event.preventDefault();
                event.stopPropagation();
                if (!scrollToQuotedMessage(quoteId)) {
                    const kind = findMessageReference(getRows(getActiveRoomId()), quoteId) >= 0 ? 'filtered' : 'not-loaded';
                    let notice = quoteBlock.querySelector('.quote-reply-unavailable');
                    if (!notice) {
                        notice = quoteBlock.ownerDocument.createElement('span');
                        notice.className = 'quote-reply-unavailable';
                        notice.setAttribute('role', 'status');
                        quoteBlock.appendChild(notice);
                    }
                    notice.textContent = describeQuoteUnavailable(kind).text;
                }
            }
        }
    }

    function handleStoreChanged() {
        pollComposerEventOwner.discardIfContextChanged();
        if (pendingLinkRefusalVisible && getConversation(getActiveRoomId())?.mlsReadiness === 'ready') clearVisibleSendError();
        const quote = getState()?.ui?.chatShell?.replyQuote;
        if (quote && (conversationRemoteRefusal(getConversation(quote.roomId)) || getConversation(quote.roomId)?.chatPolicy?.allowReplies === false)) clearReplyQuote();
        const activeRoomId = getActiveRoomId();
        if (lastActiveRoomId !== activeRoomId) {
            const previousRoomId = lastActiveRoomId;
            lastActiveRoomId = activeRoomId;
            moveComposerDraft(previousRoomId, activeRoomId);
            if (getState()?.ui?.chatShell?.replyQuote) {
                clearReplyQuote();
                return;
            }
        }
        renderReplyQuotePreview();
    }

    function bindReplyQuoteControls() {
        renderReplyQuotePreview();
        if (!replyQuoteEventsBound) {
            browserRuntime.addDocumentEventListener('click', handleReplyQuoteClick, true);
            replyQuoteEventDisposers.push(
                () => browserRuntime.removeDocumentEventListener('click', handleReplyQuoteClick, true)
            );
            replyQuoteEventsBound = true;
        }
        if (!unsubscribeStore) {
            lastActiveRoomId = getActiveRoomId();
            unsubscribeStore = store.subscribe(handleStoreChanged);
        }
    }

    async function sendMessage(payload = {}) {
        const accessRefusal = conversationRemoteRefusal(getConversation(payload.roomId));
        if (accessRefusal) return accessRefusal;
        assertNoRoomCommandAliases(payload, 'Conversation send/reply owner sendMessage');
        const operationGeneration = installGeneration;
        const roomId = normalizeId(payload.roomId);
        const normalizedText = normalizeText(payload.text);
        if (!roomId) {
            throw new Error('[ClientV2] Conversation send/reply owner sendMessage requires roomId');
        }
        if (!normalizedText) {
            return { success: false, message: null, source: SOURCE };
        }

        const activeReplyQuote = getActiveReplyQuote(roomId);
        const refusal = refuseOutgoingText({ text: normalizedText, replyQuote: activeReplyQuote, policy: getConversation(roomId)?.chatPolicy ?? null });
        if (refusal) {
            if (refusal.code === 'CHAT_REPLY_TARGET_NOT_REPLYABLE') clearReplyQuote();
            return refusal;
        }
        const metadataObject = payload.metadata && typeof payload.metadata === 'object' ? payload.metadata : {};
        const sendMetadata = activeReplyQuote
            ? {
                ...metadataObject,
                replyToId: activeReplyQuote.id,
                replyTo: activeReplyQuote
            }
            : metadataObject;

        const conversation = getConversation(roomId);
        const roomUsesMls = isRoomMlsConversation(conversation);
        let message = null;
        try {
            const sent = await runOwned('sendMessage', 'sendMessage', {
                    roomId,
                    text: normalizedText,
                    metadata: sendMetadata
                }, summarizeValue({ roomId, text: normalizedText, metadata: sendMetadata }));
            if (sent?.outcome === 'refused') return sent;
            if (sent?.status === 'queued') {
                if (activeReplyQuote) clearReplyQuoteIfCurrent(activeReplyQuote);
                return sent;
            }
            if (sent?.status === 'indeterminate') return sent;
            message = requireCommittedChatMessageDTO(sent, roomId);
            assertCurrentGeneration(operationGeneration, 'sendMessage');
            if (roomUsesMls) {
                roomMlsReadiness.setRoomMlsReadiness(roomId, 'ready', 'send-message');
            }
        } catch (error) {
            throw error;
        }

        if (activeReplyQuote) {
            clearReplyQuoteIfCurrent(activeReplyQuote);
        }

        return {
            success: true,
            source: SOURCE,
            roomId,
            message,
            data: { message }
        };
    }

    async function createPoll(payload = {}) {
        const accessRefusal = conversationRemoteRefusal(getConversation(payload.roomId));
        if (accessRefusal) return accessRefusal;
        assertNoRoomCommandAliases(payload, 'Conversation send/reply owner createPoll');
        const operationGeneration = installGeneration;
        const roomId = normalizeId(payload.roomId);
        if (!roomId) {
            throw new Error('[ClientV2] Conversation send/reply owner createPoll requires roomId');
        }
        const commandPayload = {
            roomId,
            question: normalizeText(payload.question),
            options: Array.isArray(payload.options) ? payload.options : [],
            multiChoice: payload.multiChoice === true
        };
        const refusal = refuseOutgoingText({ text: commandPayload.question, replyQuote: null, policy: getConversation(roomId)?.chatPolicy ?? null });
        if (refusal) return refusal;
        const conversation = getConversation(roomId);
        const roomUsesMls = isRoomMlsConversation(conversation);
        try {
            const message = await runOwned('createPoll', 'createPoll', commandPayload, summarizeValue(commandPayload));
            if (message?.outcome === 'refused') return message;
            if (message?.status === 'indeterminate' || message?.status === 'queued') return message;
            assertCurrentGeneration(operationGeneration, 'createPoll');
            if (roomUsesMls) {
                roomMlsReadiness.setRoomMlsReadiness(roomId, 'ready', 'create-poll');
            }
            return {
                success: true,
                source: SOURCE,
                roomId,
                message,
                data: { message }
            };
        } catch (error) {
            throw error;
        }
    }

    function readComposerText(composer = getComposerElement()) {
        if (!composer) {
            throw new Error('[ClientV2] Visible send requires #messageEditor .overtype-input');
        }
        if (String(composer.tagName || '').toUpperCase() === 'TEXTAREA') {
            return String(composer.value ?? '');
        }
        throw new Error('[ClientV2] Visible send composer must be an OverType textarea');
    }

    function ensureComposerStatusElement() {
        let status = browserRuntime.getElementById('messageComposerStatus') || null;
        if (status) {
            return status;
        }
        const editor = browserRuntime.getElementById('messageEditor') || null;
        if (editor?.parentNode?.ownerDocument) {
            status = editor.parentNode.ownerDocument.createElement('div');
            status.id = 'messageComposerStatus';
            status.className = 'message-composer-status';
            status.textContent = '';
            status.dataset.state = '';
            editor.parentNode.insertBefore(status, editor.nextSibling);
        }
        return status;
    }

    function writeComposerText(composer, text) {
        if (String(composer.tagName || '').toUpperCase() !== 'TEXTAREA') {
            throw new Error('[ClientV2] Visible send composer must be an OverType textarea');
        }
        composer.value = text;
        composer.dispatchEvent?.(browserRuntime.createEvent('input', { bubbles: true }));
    }

    function clearComposerText() {
        const composer = getComposerElement();
        if (!composer) {
            throw new Error('[ClientV2] Visible send requires #messageEditor .overtype-input');
        }
        writeComposerText(composer, '');
    }

    function moveComposerDraft(previousRoomId, activeRoomId) {
        const composer = getComposerElement();
        if (!composer) return;
        const text = readComposerText(composer);
        if (previousRoomId && text) composerDrafts.set(previousRoomId, text);
        const restored = activeRoomId ? composerDrafts.get(activeRoomId) ?? '' : '';
        composerDrafts.delete(activeRoomId);
        writeComposerText(composer, restored);
    }

    function clearComposerTextIfCurrent({ composer, roomId, text }) {
        if (getActiveRoomId() !== roomId) {
            if (composerDrafts.get(roomId) === text) composerDrafts.delete(roomId);
            return;
        }
        if (getComposerElement() !== composer || String(composer?.value ?? '') !== text) return;
        clearComposerText();
    }

    function setVisibleSendError(message) {
        const normalizedMessage = normalizeText(message);
        const composer = getComposerElement();
        if (composer?.dataset) {
            composer.dataset.clientV2LastSendError = normalizedMessage;
        }
        const status = ensureComposerStatusElement();
        if (status) {
            status.textContent = normalizedMessage;
            status.dataset.state = 'error';
        }
    }

    function clearVisibleSendError() {
        pendingLinkRefusalVisible = false;
        const composer = getComposerElement();
        if (composer?.dataset) {
            delete composer.dataset.clientV2LastSendError;
        }
        const status = browserRuntime.getElementById('messageComposerStatus') || null;
        if (status) {
            status.textContent = '';
            status.dataset.state = '';
        }
    }

    function discardAccountComposerDraft() {
        composerDrafts.clear();
        if (getComposerElement()) clearComposerText();
        clearVisibleSendError();
        clearReplyQuote();
        pollComposerEventOwner.discardDraft();
    }

    function getSendButtonElement() {
        return browserRuntime.getElementById('btn_sendMessage') || null;
    }

    function disposeDirectVisibleSendButton() {
        while (directSendButtonEventDisposers.length > 0) {
            const dispose = directSendButtonEventDisposers.pop();
            dispose();
        }
        directVisibleSendButton = null;
        diagnostics.directVisibleSendButtonBound = false;
    }

    function bindDirectVisibleSendButton(button) {
        if (!button || typeof button.addEventListener !== 'function') {
            disposeDirectVisibleSendButton();
            return;
        }
        if (directVisibleSendButton === button && diagnostics.directVisibleSendButtonBound === true) {
            return;
        }

        disposeDirectVisibleSendButton();
        directVisibleSendButton = button;
        const listenerOptions = true;
        button.addEventListener('click', handleVisibleSendControlEvent, listenerOptions);
        directSendButtonEventDisposers.push(
            () => button.removeEventListener('click', handleVisibleSendControlEvent, listenerOptions)
        );
        diagnostics.directVisibleSendButtonBound = true;
    }

    function markVisibleSendControls() {
        const button = getSendButtonElement();
        if (button?.dataset) {
            button.dataset.clientV2Owner = SOURCE;
            button.dataset.renderOwner = SOURCE;
            button.dataset.clientV2SendEventOwner = SOURCE;
        }
        const composer = getComposerElement();
        if (composer?.dataset) {
            composer.dataset.clientV2Owner = SOURCE;
            composer.dataset.renderOwner = SOURCE;
        }
        ensureComposerStatusElement();
        diagnostics.visibleSendControlReady = Boolean(button && composer);
        bindDirectVisibleSendButton(button);
        return diagnostics.visibleSendControlReady;
    }

    async function sendVisibleComposerMessage() {
        if (visibleSendInFlight) {
            return await visibleSendInFlight;
        }

        const operationGeneration = installGeneration;
        const sendOperation = (async () => {
            const composer = getComposerElement();
            const composerText = readComposerText(composer);
            const text = normalizeText(composerText);
            diagnostics.lastVisibleSendEvent = diagnostics.lastVisibleSendEvent
                ? {
                    ...diagnostics.lastVisibleSendEvent,
                    textLength: text.length
                }
                : null;
            if (!text) {
                return null;
            }
            const roomId = getActiveRoomId();
            const accessRefusal = conversationRemoteRefusal(getConversation(roomId));
            if (accessRefusal) {
                if (accessRefusal.outcome === 'refused') setVisibleSendError(describeConversationRefusal(accessRefusal).text);
                return accessRefusal;
            }
            if (!roomId) {
                throw new Error('[ClientV2] Visible send requires active roomId before command dispatch');
            }
            const slashPoll = parseSlashPollCommand(text);
            if (slashPoll) {
                if (slashPoll.error) {
                    setVisibleSendError(slashPoll.error);
                    return null;
                }
                clearVisibleSendError();
                const result = await createPoll({
                    roomId,
                    question: slashPoll.question,
                    options: slashPoll.options
                });
                assertCurrentGeneration(operationGeneration, 'visible poll send');
                if (result?.outcome === 'refused') {
                    setVisibleSendError(describeConversationRefusal(result).text);
                    pendingLinkRefusalVisible = result.code === 'E2EE_DEVICE_PENDING_LINK';
                }
                else if (result?.status === 'indeterminate') setVisibleSendError('Not confirmed yet. Check the conversation before sending this poll again.');
                else if (result.status === 'queued' || result.success === true) clearComposerTextIfCurrent({ composer, roomId, text: composerText });
                else throw new TypeError('Invalid poll command result');
                return result;
            }
            const refusal = refuseOutgoingText({ text, replyQuote: getActiveReplyQuote(roomId), policy: getConversation(roomId)?.chatPolicy ?? null });
            if (refusal) {
                if (refusal.code === 'CHAT_REPLY_TARGET_NOT_REPLYABLE') clearReplyQuote();
                setVisibleSendError(refusal.message);
                return refusal;
            }
            clearVisibleSendError();
            const result = await sendMessage({
                roomId,
                text,
                metadata: {
                    timestamp: Date.now(),
                    mentions: []
                }
            });
            if (result?.outcome === 'refused') {
                setVisibleSendError(result.message);
                pendingLinkRefusalVisible = result.code === 'E2EE_DEVICE_PENDING_LINK';
                return result;
            }
            assertCurrentGeneration(operationGeneration, 'visible message send');
            if (result?.status === 'queued' || result?.success === true) clearComposerTextIfCurrent({ composer, roomId, text: composerText });
            return result;
        })();

        visibleSendInFlight = sendOperation;
        try {
            return await sendOperation;
        } finally {
            if (visibleSendInFlight === sendOperation) {
                visibleSendInFlight = null;
            }
        }
    }

    function isPointInsideElement(event, element) {
        if (!element || typeof element.getBoundingClientRect !== 'function') {
            return false;
        }
        const clientX = Number(event?.clientX);
        const clientY = Number(event?.clientY);
        if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) {
            return false;
        }
        const rect = element.getBoundingClientRect();
        return clientX >= rect.left &&
            clientX <= rect.right &&
            clientY >= rect.top &&
            clientY <= rect.bottom;
    }

    function resolveSendButtonFromEvent(event) {
        const target = event?.target || null;
        const element = target && typeof target.closest === 'function'
            ? target.closest('#btn_sendMessage')
            : null;
        if (element) {
            return element;
        }
        const button = getSendButtonElement();
        return isPointInsideElement(event, button) ? button : null;
    }

    function handleVisibleSendControlEvent(event) {
        const sendButton = resolveSendButtonFromEvent(event);
        if (!sendButton) {
            return;
        }
        markVisibleSendControls();
        diagnostics.visibleSendAttemptCount += 1;
        diagnostics.lastVisibleSendEvent = {
            type: String(event.type || ''),
            targetId: String(event.target?.id || ''),
            targetTagName: String(event.target?.tagName || '').toLowerCase(),
            resolvedButtonId: String(sendButton.id || ''),
            clientX: Number.isFinite(Number(event.clientX)) ? Number(event.clientX) : null,
            clientY: Number.isFinite(Number(event.clientY)) ? Number(event.clientY) : null,
            at: new Date().toISOString()
        };
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        const eventGeneration = installGeneration;
        sendVisibleComposerMessage().catch((error) => {
            if (!isCurrentGeneration(eventGeneration)) {
                return;
            }
            const normalizedError = normalizeError(error);
            diagnostics.lastError = normalizedError;
            diagnostics.lastVisibleSendEvent = diagnostics.lastVisibleSendEvent
                ? {
                    ...diagnostics.lastVisibleSendEvent,
                    result: 'rejected',
                    error: normalizedError
                }
                : {
                    result: 'rejected',
                    error: normalizedError,
                    at: new Date().toISOString()
                };
            const composer = getComposerElement();
            if (composer?.dataset) {
                composer.dataset.clientV2LastSendError = normalizedError.message;
            }
            setVisibleSendError(normalizedError.message);
        });
    }

    function bindVisibleSendControls() {
        markVisibleSendControls();
        if (sendControlEventsBound) {
            return;
        }
        browserRuntime.addDocumentEventListener('click', handleVisibleSendControlEvent, true);
        sendControlEventDisposers.push(
            () => browserRuntime.removeDocumentEventListener('click', handleVisibleSendControlEvent, true)
        );
        sendControlEventsBound = true;
        diagnostics.visibleSendControlReady = true;
    }

    function refreshInstalledTargets() {
        diagnostics.installedTargets = OWNED_METHODS.map((methodName) => `api.${methodName}`);
        diagnostics.installed = true;
        markVisibleSendControls();
        diagnostics.ready = diagnostics.visibleSendControlReady === true;
    }

    function install() {
        if (diagnostics.installed !== true) {
            diagnostics.installCount += 1;
        }
        bindVisibleSendControls();
        if (!pollComposerEventOwner) {
            pollComposerEventOwner = createConversationPollComposerEventOwner({
                browserRuntime,
                getState,
                createPoll
            });
        } else {
            pollComposerEventOwner.start();
        }
        bindReplyQuoteControls();
        refreshInstalledTargets();
        return diagnostics.ready;
    }

    function start() {
        install();
        if (!installTimer) {
            const retryInstall = () => {
                installTimer = null;
                try {
                    install();
                    if (!diagnostics.ready) {
                        installTimer = scheduleTrackedTimeout(retryInstall, 250);
                    }
                } catch (error) {
                    diagnostics.lastError = normalizeError(error);
                    installTimer = scheduleTrackedTimeout(retryInstall, 250);
                }
            };
            installTimer = scheduleTrackedTimeout(retryInstall, 250);
        }
    }

    function stop() {
        installGeneration += 1;
        visibleSendInFlight = null;
        if (installTimer !== null) {
            clearTrackedTimeout(installTimer);
            installTimer = null;
        }
        for (const timeoutId of [...trackedTimeoutIds]) {
            clearTrackedTimeout(timeoutId);
        }
        pollComposerEventOwner?.stop();
        while (sendControlEventDisposers.length > 0) {
            const dispose = sendControlEventDisposers.pop();
            dispose();
        }
        disposeDirectVisibleSendButton();
        while (replyQuoteEventDisposers.length > 0) {
            const dispose = replyQuoteEventDisposers.pop();
            dispose();
        }
        if (typeof unsubscribeStore === 'function') {
            unsubscribeStore();
            unsubscribeStore = null;
        }
        sendControlEventsBound = false;
        replyQuoteEventsBound = false;
        lastActiveRoomId = null;
        composerDrafts.clear();
        clearReplyQuote();
        const quotePreviewBar = browserRuntime.getElementById('quotePreviewBar') || null;
        quotePreviewBar?.remove?.();
        diagnostics.installed = false;
        diagnostics.ready = false;
        diagnostics.visibleSendControlReady = false;
    }

    const api = Object.freeze({
        start,
        stop,
        install,
        sendMessage,
        createPoll,
        getActiveReplyQuote,
        setReplyQuote,
        clearReplyQuote,
        discardAccountComposerDraft,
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

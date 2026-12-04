import { ATTACHMENT_MLS_METADATA_VERSION_V2, assertAttachmentStreamMetadata, decryptAttachmentStream } from '../../e2ee/conversationCrypto/attachmentStreamCrypto.js';
import { createOwnerScope } from '../shared/createOwnerScope.js';
import { reportOwnerFailure } from '../../mediasoup/voiceOwnerResults.js';
import { BROWSER_DOWNLOAD_TRANSPORT_FAILED } from '../adapters/createElectronBridge.js';
import { CUSTOM_EMOJI_CATALOG_UNREACHABLE_CODE, isExpectedPreconditionError, workerLossLogLevel } from '../shared/preconditionErrorCodes.js';
const ENCRYPTED_ATTACHMENT_METADATA_VERSION = 'speakeasy-room-attachment-v1';
const ATTACHMENT_DOWNLOAD_CACHE_ENTRY_BYTES = 32 * 1024 * 1024;
const ENCRYPTED_ATTACHMENT_METADATA_FIELDS = Object.freeze([
    'version',
    'attachmentId',
    'messageId',
    'filename',
    'mimeType',
    'plaintextSize',
    'attachmentKey',
    'fileNonce',
    'ciphertextSize',
    'ciphertextSha256'
]);

async function requireSuccessfulAttachmentResponse(response) {
    if (response.ok) return;
    const error = Object.assign(new Error('Attachment download failed'), { code: 'ATTACHMENT_HTTP_STATUS', status: response.status });
    if (response.status === 403 && /^application\/json\s*(?:;|$)/i.test(response.headers.get('content-type'))) {
        const payload = await response.json().catch(() => null);
        if (typeof payload?.code === 'string') {
            error.serverCode = payload.code;
            if (typeof payload.reason === 'string') error.details = { reason: payload.reason };
        }
    }
    throw error;
}

function requireString(value, fieldName) {
    const normalized = (value ?? '');
    if (!normalized) {
        throw new Error(`${fieldName} is required`);
    }
    return normalized;
}

function requireSafeInteger(value, fieldName, { min = 0 } = {}) {
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < min) {
        throw new Error(`${fieldName} must be a safe integer`);
    }
    return number;
}

function base64UrlToBytes(value, fieldName) {
    const normalized = requireString(value, fieldName);
    const padded = normalized.replace(/-/g, '+').replace(/_/g, '/').padEnd(
        Math.ceil(normalized.length / 4) * 4,
        '='
    );
    const binary = atob(padded);
    const output = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        output[index] = binary.charCodeAt(index);
    }
    return output;
}

function bytesToBase64Url(bytes) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let binary = '';
    for (let index = 0; index < view.length; index += 1) {
        binary += String.fromCharCode(view[index]);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function sha256Base64Url(bytes) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return bytesToBase64Url(digest);
}

async function importAesGcmAttachmentKey(base64UrlKey) {
    const keyBytes = base64UrlToBytes(base64UrlKey, 'attachmentKey');
    if (keyBytes.length !== 32) {
        throw new Error('attachmentKey must be 32 bytes');
    }
    return await crypto.subtle.importKey(
        'raw',
        keyBytes,
        { name: 'AES-GCM' },
        false,
        ['decrypt']
    );
}

function requireExactEncryptedAttachmentMetadata(value) {
    if (value?.version === ATTACHMENT_MLS_METADATA_VERSION_V2) {
        assertAttachmentStreamMetadata(value);
        requireString(value.messageId, 'Encrypted attachment messageId');
        return value;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Encrypted attachment metadata is required');
    }
    const allowed = new Set(ENCRYPTED_ATTACHMENT_METADATA_FIELDS);
    for (const field of Object.keys(value)) {
        if (!allowed.has(field)) {
            throw new Error(`Encrypted attachment metadata field is not allowed: ${field}`);
        }
    }
    for (const field of ENCRYPTED_ATTACHMENT_METADATA_FIELDS) {
        if (!Object.prototype.hasOwnProperty.call(value, field)) {
            throw new Error(`Encrypted attachment metadata is missing ${field}`);
        }
    }
    if (requireString(value.version, 'Encrypted attachment metadata version') !== ENCRYPTED_ATTACHMENT_METADATA_VERSION) {
        throw new Error('Encrypted attachment metadata version is unsupported');
    }
    const normalized = {
        version: value.version,
        attachmentId: requireString(value.attachmentId, 'Encrypted attachment attachmentId'),
        messageId: requireString(value.messageId, 'Encrypted attachment messageId'),
        filename: requireString(value.filename, 'Encrypted attachment filename'),
        mimeType: requireString(value.mimeType, 'Encrypted attachment mimeType'),
        plaintextSize: requireSafeInteger(value.plaintextSize, 'Encrypted attachment plaintextSize'),
        attachmentKey: requireString(value.attachmentKey, 'Encrypted attachment attachmentKey'),
        fileNonce: requireString(value.fileNonce, 'Encrypted attachment fileNonce'),
        ciphertextSize: requireSafeInteger(value.ciphertextSize, 'Encrypted attachment ciphertextSize', { min: 1 }),
        ciphertextSha256: requireString(value.ciphertextSha256, 'Encrypted attachment ciphertextSha256')
    };
    base64UrlToBytes(normalized.attachmentKey, 'attachmentKey');
    base64UrlToBytes(normalized.fileNonce, 'fileNonce');
    base64UrlToBytes(normalized.ciphertextSha256, 'ciphertextSha256');
    return normalized;
}

function getElementById(documentObject, id) {
    return documentObject.getElementById?.(id) || null;
}

function createSupportView(documentObject) {
    const refs = {
        get messagesContainer() {
            return getElementById(documentObject, 'messagesContainer');
        },
        get messagesList() {
            return getElementById(documentObject, 'messagesList');
        },
        get messagesTopLoader() {
            return getElementById(documentObject, 'messagesTopLoader');
        },
        get newMessagesIndicator() {
            return getElementById(documentObject, 'newMessagesIndicator');
        }
    };

    return Object.freeze({
        refs,
        showTopLoader(visible, text = '') {
            const loader = refs.messagesTopLoader;
            if (!loader) {
                return;
            }
            loader.dataset.clientV2Owner = 'client-v2-chat-services';
            loader.dataset.renderOwner = 'client-v2-chat-services';
            loader.style.display = visible ? 'block' : 'none';
            if (text) {
                loader.textContent = text;
            }
            loader.style.cursor = visible ? 'pointer' : '';
        },
        hideNewMessagesIndicator() {
            const indicator = refs.newMessagesIndicator;
            if (!indicator) {
                return;
            }
            indicator.style.display = 'none';
            indicator.textContent = '';
        },
        scrollToBottom() {
            const container = refs.messagesContainer;
            if (container) {
                container.scrollTop = container.scrollHeight;
            }
        }
    });
}

function createSupportScrollController({
    documentObject,
    view,
    getClientV2ConversationControlOwner,
    scheduleAnimationFrame,
    cancelScheduledAnimationFrame,
    onDetach
}) {
    const controller = {
        roomId: null,
        loading: false,
        limit: 50,
        windowSize: 200,
        pendingNewCount: 0,
        view,
        _boundClick: null,
        _boundScroll: null,
        _scrollFrameHandle: null,
        _historyFrameHandle: null,
        _historyFrameResolve: null,
        _dismissTopLoaderOnScroll: false,
        _savedPositions: new Map(),
        _attachmentGeneration: 0,
        _requestGeneration: 0,
        _activeHistoryRequest: null,
        _isCurrentHistoryRequest(token) {
            return Boolean(
                token
                && controller._activeHistoryRequest === token
                && controller.roomId === token.roomId
                && controller._attachmentGeneration === token.attachmentGeneration
                && controller._requestGeneration === token.requestGeneration
            );
        },
        _waitForNextFrame(token) {
            return new Promise((resolve) => {
                if (!controller._isCurrentHistoryRequest(token)) {
                    resolve();
                    return;
                }
                controller._historyFrameResolve = resolve;
                let frameHandle = null;
                frameHandle = scheduleAnimationFrame(() => {
                    if (controller._historyFrameHandle === frameHandle) {
                        controller._historyFrameHandle = null;
                        controller._historyFrameResolve = null;
                    }
                    resolve();
                });
                controller._historyFrameHandle = frameHandle;
            });
        },
        savePosition(roomId) {
            const container = view.refs.messagesContainer;
            if (!container || !roomId) {
                return;
            }
            controller._savedPositions.set(String(roomId), {
                scrollTop: container.scrollTop,
                scrollHeight: container.scrollHeight,
                wasAtBottom: (container.scrollHeight - container.scrollTop - container.clientHeight) <= 40
            });
        },
        restorePosition(roomId) {
            return controller._savedPositions.get(String(roomId)) || null;
        },
        attach(roomId) {
            controller.detach();
            controller._attachmentGeneration += 1;
            controller.roomId = (roomId) || null;
            if (!controller.roomId) {
                return;
            }
            const container = view.refs.messagesContainer;
            if (container) {
                controller._boundScroll = () => {
                    if (controller._scrollFrameHandle !== null) {
                        return;
                    }
                    controller._scrollFrameHandle = scheduleAnimationFrame(() => {
                        controller._scrollFrameHandle = null;
                        controller._processScroll().catch((error) => {
                            console[workerLossLogLevel(error)]('[ClientV2] Chat support scroll failed', error);
                        });
                    });
                };
                container.addEventListener('scroll', controller._boundScroll, { passive: true });
            }
            const topLoader = view.refs.messagesTopLoader;
            if (topLoader) {
                controller._boundClick = () => {
                    controller.fetchOlder().catch((error) => {
                        console[workerLossLogLevel(error)]('[ClientV2] Chat support history fetch failed', error);
                    });
                };
                topLoader.addEventListener('click', controller._boundClick);
            }
        },
        detach() {
            controller._attachmentGeneration += 1;
            controller._activeHistoryRequest = null;
            const container = view.refs.messagesContainer;
            if (container && controller._boundScroll) {
                container.removeEventListener('scroll', controller._boundScroll);
            }
            const topLoader = view.refs.messagesTopLoader;
            if (topLoader && controller._boundClick) {
                topLoader.removeEventListener('click', controller._boundClick);
            }
            if (controller._scrollFrameHandle !== null) {
                cancelScheduledAnimationFrame(controller._scrollFrameHandle);
                controller._scrollFrameHandle = null;
            }
            if (controller._historyFrameHandle !== null) {
                cancelScheduledAnimationFrame(controller._historyFrameHandle);
                controller._historyFrameHandle = null;
            }
            if (controller._historyFrameResolve) {
                const resolve = controller._historyFrameResolve;
                controller._historyFrameResolve = null;
                resolve();
            }
            controller._boundScroll = null;
            controller._boundClick = null;
            controller.roomId = null;
            controller.loading = false;
            controller._dismissTopLoaderOnScroll = false;
            view.showTopLoader(false);
            if (typeof onDetach === 'function') {
                onDetach();
            }
        },
        async _processScroll() {
            const container = view.refs.messagesContainer;
            if (!container || !controller.roomId) {
                return;
            }
            if (controller._dismissTopLoaderOnScroll && container.scrollTop > 40) {
                view.showTopLoader(false);
                controller._dismissTopLoaderOnScroll = false;
            }
            if (!controller.loading && !controller._dismissTopLoaderOnScroll && container.scrollTop <= 40) {
                await controller.fetchOlder();
            }
        },
        async fetchOlder() {
            if (!controller.roomId || controller.loading) {
                return null;
            }
            const owner = getClientV2ConversationControlOwner();
            if (!owner || typeof owner.fetchOlderWithV2 !== 'function') {
                throw new Error('[ClientV2] Chat support scroll requires conversationControlOwner.fetchOlderWithV2');
            }
            const roomId = controller.roomId;
            const attachmentGeneration = controller._attachmentGeneration;
            const container = view.refs.messagesContainer;
            const previousScrollHeight = Number(container?.scrollHeight || 0);
            const previousScrollTop = Number(container?.scrollTop || 0);
            const historyPromise = owner.fetchOlderWithV2({
                roomId,
                limit: controller.limit
            });
            if (!historyPromise || typeof historyPromise.then !== 'function') {
                return null;
            }
            const token = Object.freeze({
                roomId,
                attachmentGeneration,
                requestGeneration: controller._requestGeneration + 1
            });
            controller._requestGeneration = token.requestGeneration;
            controller._activeHistoryRequest = token;
            if (!controller._isCurrentHistoryRequest(token)) {
                return null;
            }
            controller.loading = true;
            controller._dismissTopLoaderOnScroll = false;
            view.showTopLoader(true, 'Loading older messages...');
            try {
                const result = await historyPromise;
                if (!controller._isCurrentHistoryRequest(token)) {
                    return null;
                }
                if (Array.isArray(result?.messages) && result.messages.length > 0) {
                    await controller._waitForNextFrame(token);
                    if (!controller._isCurrentHistoryRequest(token)) {
                        return null;
                    }
                    if (container) {
                        const delta = Number(container.scrollHeight || 0) - previousScrollHeight;
                        container.scrollTop = previousScrollTop + delta;
                        container.dataset.clientV2HistoryScrollOwner = 'client-v2-chat-services';
                    }
                } else {
                    if (!controller._isCurrentHistoryRequest(token)) {
                        return null;
                    }
                    view.showTopLoader(true, 'No older messages');
                    controller._dismissTopLoaderOnScroll = true;
                }
                return result;
            } catch (error) {
                if (!controller._isCurrentHistoryRequest(token)) {
                    return null;
                }
                view.showTopLoader(true, 'Failed to load older');
                controller._dismissTopLoaderOnScroll = true;
                throw error;
            } finally {
                if (controller._isCurrentHistoryRequest(token)) {
                    controller.loading = false;
                    controller._activeHistoryRequest = null;
                }
            }
        },
        onJumpToLatest() {
            controller.pendingNewCount = 0;
            view.hideNewMessagesIndicator();
        }
    };
    return controller;
}

function createToolbarButton(documentObject, { id, title, svg }) {
    const button = documentObject.createElement('button');
    button.id = id;
    button.className = 'overtype-toolbar-button';
    button.type = 'button';
    button.title = title;
    button.setAttribute('aria-label', title);
    button.innerHTML = svg;
    return button;
}

function insertTextAtSelection(documentObject, textarea, text) {
    if (!textarea || !text) {
        return;
    }
    const start = textarea.selectionStart || 0;
    const end = textarea.selectionEnd || start;
    textarea.focus();
    textarea.setSelectionRange(start, end);
    const commandDocument = textarea.ownerDocument || documentObject;
    commandDocument.execCommand('insertText', false, text);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

export const ATTACHMENT_DOWNLOAD_IDLE_TIMEOUT_MS = 30000;
const DOWNLOAD_SAVED = Object.freeze({ downloaded: true });
const DOWNLOAD_NOT_SAVED = Object.freeze({ downloaded: false, reason: 'not-saved' });
const DOWNLOAD_SAVE_UNCONFIRMED = Object.freeze({ downloaded: false, reason: 'save-unconfirmed' });
const BROWSER_SAVE_RESULTS = Object.freeze({
    [BROWSER_DOWNLOAD_TRANSPORT_FAILED]: DOWNLOAD_SAVE_UNCONFIRMED,
    completed: DOWNLOAD_SAVED,
    'browser-owned': Object.freeze({ downloaded: false, reason: 'browser-owned' }),
    cancelled: DOWNLOAD_NOT_SAVED,
    interrupted: DOWNLOAD_NOT_SAVED,
    refused: DOWNLOAD_NOT_SAVED,
    retired: DOWNLOAD_SAVE_UNCONFIRMED,
    'not-started': DOWNLOAD_NOT_SAVED
});
const DOWNLOAD_RETIREMENT_OUTCOMES = Object.freeze({
    'account-changed': Object.freeze({ downloaded: false, reason: 'cancelled' }),
    stalled: Object.freeze({ downloaded: false, reason: 'stalled' })
});
const PREVIEW_TRANSFER = Object.freeze({ signal: undefined, blob: response => response.blob(), stream: response => response.body });

async function* meterBody(body, progress) {
    progress();
    for await (const bytes of body) {
        progress();
        yield bytes;
    }
}

function createDownloadTransfer(signal, progress) {
    return Object.freeze({
        signal,
        async blob(response) {
            if (!response.body) throw new Error('Attachment download response has no stream');
            const parts = [];
            for await (const bytes of meterBody(response.body, progress)) parts.push(bytes);
            return new Blob(parts, { type: response.headers.get('content-type') ?? '' });
        },
        stream: response => meterBody(response.body, progress)
    });
}

export function createChatSupportServices(options) {
    const {
        runtimeObject,
        awaitBrowserDownloadOutcome,
        documentObject,
        createGateway,
        authenticatedAssetPath,
        chatPresentationDependencies,
        chatTransportDependencies,
        authSessionState,
        getActiveVoiceSession,
        getNotificationDeliveryService,
        getClientV2ConversationCryptoManager,
        getClientV2ConversationSendReplyOwner,
        getClientV2ConversationControlOwner,
        getActiveConversationRoomId,
        getActiveServerOrigin,
        resolveServerAuthUrl,
        renderMarkdownToHtml,
        sanitizeUrl,
        openExternalUrl,
        scheduleTask,
        cancelScheduledTask,
        scheduleAnimationFrame,
        cancelScheduledAnimationFrame,
        addRuntimeEventListener
    } = options;
    if (typeof awaitBrowserDownloadOutcome !== 'function') {
        throw new Error('[ClientV2] Chat support services require awaitBrowserDownloadOutcome');
    }
    if (typeof getActiveServerOrigin !== 'function') {
        throw new Error('[ClientV2] Chat support services require getActiveServerOrigin');
    }
    if (typeof getActiveConversationRoomId !== 'function') {
        throw new Error('[ClientV2] Chat support services require getActiveConversationRoomId');
    }

    const messageRenderer = chatPresentationDependencies.messageRenderer;
    const gateway = createGateway();
    const AttachmentBlobCacheClass = chatPresentationDependencies.AttachmentBlobCacheClass;
    const EmbedControllerClass = chatPresentationDependencies.EmbedControllerClass;
    const FileAttachmentControllerClass = chatPresentationDependencies.FileAttachmentControllerClass;
    const EmojiPickerControllerClass = chatPresentationDependencies.EmojiPickerControllerClass;
    const InputControllerClass = chatPresentationDependencies.InputControllerClass;
    const ReactionsControllerClass = chatPresentationDependencies.ReactionsControllerClass;
    let typingStopTimer = null;
    let typingTimerGeneration = 0;
    let advertisedTypingRoomId = null;
    let composerChangeRoomId = '';
    let composerChangeText = '';
    let emojiPickerController = null;
    const pixelEmoji = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M18 22H6V20H18V22ZM6 20H4V18H6V20ZM20 20H18V18H20V20ZM4 18H2V6H4V18ZM22 18H20V6H22V18ZM15 17H9V15H15V17ZM9 15H7V13H9V15ZM17 15H15V13H17V15ZM10 10H8V8H10V10ZM16 10H14V8H16V10ZM6 6H4V4H6V6ZM20 6H18V4H20V6ZM18 4H6V2H18V4Z" fill="currentColor"/></svg>';
    const pixelAttach = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M7 3V17H5V3H7ZM19 3V19H17V3H19ZM11 9V19H9V9H11ZM15 9V17H13V9H15ZM17 3V5H7V3H17ZM15 7V9H9V7H15ZM19 19V21H9V19H19Z" fill="currentColor"/></svg>';
    const pixelPoll = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M3 3H5V19H21V21H3V3ZM8 11H11V17H8V11ZM13 6H16V17H13V6ZM18 13H21V17H18V13Z" fill="currentColor"/></svg>';
    const pixelSend = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M4 19H8V21H2V13H4V19ZM12 19H8V17H12V19ZM16 17H12V15H16V17ZM20 15H16V13H20V15ZM10 13H4V11H10V13ZM22 13H20V11H22V13ZM8 5H4V11H2V3H8V5ZM20 11H16V9H20V11ZM16 9H12V7H16V9ZM12 7H8V5H12V7Z" fill="currentColor"/></svg>';
    const attachmentBlobCache = new AttachmentBlobCacheClass({
        logger: runtimeObject.appLogger?.client || console,
        maxEntryBytes: ATTACHMENT_DOWNLOAD_CACHE_ENTRY_BYTES
    });
    const embedController = new EmbedControllerClass({
        logger: runtimeObject.appLogger?.client || console,
        getAuthenticatedAssetPath: () => authenticatedAssetPath
    });
    const view = createSupportView(documentObject);
    const scrollController = createSupportScrollController({
        documentObject,
        view,
        getClientV2ConversationControlOwner,
        scheduleAnimationFrame,
        cancelScheduledAnimationFrame,
        onDetach: () => handleActiveRoomChanged(null)
    });
    const fileUploadHandler = new FileAttachmentControllerClass(gateway, {
        getMediaPlaybackControllerClass: () => chatPresentationDependencies.MediaPlaybackControllerClass,
        getFileUploadHandlerClass: () => chatTransportDependencies.FileUploadHandlerClass,
        getLogger: () => runtimeObject.appLogger?.client || console
    });
    const mediaPlaybackController = fileUploadHandler.getMediaController?.() || null;

    const downloadRoot = createOwnerScope({ name: 'chat-attachment-download', onLateDisposal: event => {
        if (event.failure) reportOwnerFailure({ client: runtimeObject.appLogger?.client || console }, event.failure);
    } });
    let downloadAccount = null;

    function getDownloadAccountKey() {
        const serverOrigin = String(getActiveServerOrigin() || '').trim();
        const userId = authSessionState.getCurrentUserId();
        if (!serverOrigin || !userId) return null;
        return JSON.stringify([new URL(serverOrigin).origin, userId]);
    }

    function retainDownloadRetirement(owner, reason) {
        void owner.retire(reason).then(receipt => {
            for (const failure of [...receipt.disposerFailures, ...receipt.bodyFailures]) {
                reportOwnerFailure({ client: runtimeObject.appLogger?.client || console }, failure);
            }
        });
    }

    function retireDownloadsOutsideAccount() {
        if (downloadAccount === null || downloadAccount.key === getDownloadAccountKey()) return;
        retainDownloadRetirement(downloadAccount.owner, 'account-changed');
        downloadAccount = null;
    }

    function claimDownloadAccount() {
        retireDownloadsOutsideAccount();
        const key = getDownloadAccountKey();
        if (key === null) return null;
        downloadAccount ??= { key, owner: downloadRoot.scope.child('account') };
        return downloadAccount;
    }

    const service = {
        source: 'client-v2-chat-services',
        currentRoomId: null,
        customEmojiCatalog: [],
        customEmojiCatalogStatus: Object.freeze({ state: 'idle', error: null }),
        _customEmojiCatalogListeners: new Set(),
        customEmojiEnabled: false,
        _lastCustomEmojiCatalogRefreshAt: 0,
        _customEmojiCatalogRefreshTtlMs: 60000,
        _customEmojiCatalogRefreshPromise: null,
        _pendingAuthenticatedImageRoots: new Set(),
        _failedAuthenticatedImages: new Set(),
        _authenticatedImageHydrationPromise: null,
        _supportGeneration: 0,
        _modalBound: false,
        _modalTarget: null,
        gateway,
        view,
        scrollController,
        fileUploadHandler,
        mediaPlaybackController,
        attachmentBlobCache,
        embedController,
        reactionsController: null,
        inputController: {
            clearReply() {
                const owner = getClientV2ConversationSendReplyOwner();
                if (!owner || typeof owner.clearReplyQuote !== 'function') {
                    throw new Error('[ClientV2] Chat support requires conversationSendReplyOwner.clearReplyQuote');
                }
                owner.clearReplyQuote();
            },
            setCustomEmojiCatalog(emojis) {
                service.customEmojiCatalog = Array.isArray(emojis) ? emojis : [];
            }
        },
        getAuthenticatedAssetPath() {
            return authenticatedAssetPath;
        },
        getAppLogger() {
            return runtimeObject.appLogger || null;
        },
        getCurrentAuthToken() {
            return authSessionState.getAuthToken();
        },
        getAttachmentOutcomeScope() {
            return JSON.stringify([service._supportGeneration, getDownloadAccountKey()]);
        },
        _getAttachmentCacheScope() {
            const serverOrigin = String(getActiveServerOrigin() || '').trim();
            const userId = (authSessionState.getCurrentUserId() || '');
            if (!serverOrigin || !userId) {
                throw new Error('[ClientV2] Attachment blob cache requires active server origin and user');
            }
            const canonicalOrigin = new URL(serverOrigin).origin;
            return JSON.stringify([service._supportGeneration, canonicalOrigin, userId]);
        },
        _isSupportScopeCurrent(generation, scopeKey) {
            return generation === service._supportGeneration
                && scopeKey === service._getAttachmentCacheScope();
        },
        getCachedAuthenticatedBlobUrl(url) {
            const normalizedUrl = String(url || '').trim();
            if (!normalizedUrl) {
                return null;
            }
            return attachmentBlobCache.get(normalizedUrl, service._getAttachmentCacheScope());
        },
        retireRoomStateForRuntimeReset({ roomId }) {
            if (String(service.currentRoomId || '') !== roomId) {
                return;
            }
            service.reactionsController?.resetContext();
            service.inputController.clearReply();
        },
        resetChatState() {
            retireDownloadsOutsideAccount();
            service._supportGeneration += 1;
            service.reactionsController?.resetContext();
            cancelTypingDebounce({ sendStop: false });
            scrollController.detach();
            mediaPlaybackController?.revokeAllUrls?.();
            attachmentBlobCache.revokeAll();
            embedController.cleanupAll();
            service.currentRoomId = null;
            service._updateRoomSoundsButton();
            emojiPickerController?.destroy();
            emojiPickerController = null;
            service._customEmojiCatalogListeners.clear();
            service.customEmojiCatalogStatus = Object.freeze({ state: 'idle', error: null });
            service.customEmojiCatalog = [];
            service.customEmojiEnabled = false;
            service._lastCustomEmojiCatalogRefreshAt = 0;
            service._customEmojiCatalogRefreshPromise = null;
            service._pendingAuthenticatedImageRoots.clear();
            service._failedAuthenticatedImages.clear();
            service._authenticatedImageHydrationPromise = null;
            service.reactionsController?.setCustomEmojiCatalog?.([]);
            service.inputController.setCustomEmojiCatalog([]);
               messageRenderer.clearCustomEmojiCatalog();
            messageRenderer.clearAttachmentNotices({ hydratePreviews: gateway.isConnected() });
        },
        setMediaEmbedsClickToLoadEnabled(enabled) {
            if (typeof embedController.setClickToLoadEnabled !== 'function') {
                throw new Error('[ClientV2] EmbedController.setClickToLoadEnabled is required');
            }
            embedController.setClickToLoadEnabled(enabled === true);
        },
        handlePasteEvent(event) {
            if (!service.currentRoomId) {
                return false;
            }
            fileUploadHandler.handlePasteEvent(event);
            return true;
        },
        scrollToBottom() {
            view.scrollToBottom();
        },
        hideTypingIndicator() {
            handleActiveRoomChanged(getActiveRoomId());
        },
        handleActiveRoomChanged(roomId) {
            handleActiveRoomChanged(roomId);
        },
        _getNotificationPrefsStore() {
            return runtimeObject.notificationPrefsStore || null;
        },
        _activeVoiceRoomInfo() {
            try {
                return getActiveVoiceSession()?.multiRoomManager?.getActiveVoiceRoom?.() || null;
            } catch (_error) {
                return null;
            }
        },
        _currentIdsFor(roomType) {
            if (roomType === 'text' || roomType === 'forum') {
                const id = service.currentRoomId ? String(service.currentRoomId) : null;
                return { id, name: id || '' };
            }
            const voiceRoom = service._activeVoiceRoomInfo();
            return {
                id: voiceRoom?.roomId ? String(voiceRoom.roomId) : null,
                name: voiceRoom?.roomName || ''
            };
        },
        _bindRoomSoundsButton(button) {
            if (service._roomSoundsBound) {
                return;
            }
            button.addEventListener('click', () => {
                service._toggleRoomSounds().catch((error) => {
                    runtimeObject.appLogger?.client?.error?.('[ClientV2] Failed to toggle room sounds', error);
                });
            });
            service._roomSoundsBound = true;
        },
        async _toggleRoomSounds() {
            const prefsStore = service._getNotificationPrefsStore();
            const roomId = service.currentRoomId ? String(service.currentRoomId) : '';
            if (!roomId || !prefsStore) {
                return;
            }
            const prefs = prefsStore.getRoomPrefs(roomId, 'text');
            const muted = !prefs.new_message.enabled && !prefs.mention.enabled;
            await prefsStore.setRoomMuted(roomId, 'text', !muted);
            service._updateRoomSoundsButton();
        },
        _updateRoomSoundsButton() {
            const button = documentObject.getElementById('btn_toggleRoomSounds');
            if (!button) {
                return;
            }
            service._bindRoomSoundsButton(button);
            const prefsStore = service._getNotificationPrefsStore();
            const roomId = service.currentRoomId ? String(service.currentRoomId) : '';
            button.disabled = !roomId || !prefsStore;
            const prefs = button.disabled ? null : prefsStore.getRoomPrefs(roomId, 'text');
            const muted = prefs !== null && !prefs.new_message.enabled && !prefs.mention.enabled;
            button.setAttribute('aria-pressed', String(muted));
            button.title = muted ? 'Unmute room notifications' : 'Mute room notifications';
            button.setAttribute('aria-label', button.title);
        },
        _toggleSoundModal(show) {
            const modal = documentObject.getElementById('soundSettingsModal');
            if (modal) {
                modal.style.display = show ? 'flex' : 'none';
            }
        },
        _bindSoundSettingsModal() {
            if (service._modalBound) {
                return;
            }
            const modal = documentObject.getElementById('soundSettingsModal');
            const closeButton = documentObject.getElementById('btn_closeSoundModal');
            if (!modal) {
                return;
            }
            closeButton?.addEventListener('click', () => service._toggleSoundModal(false));
            modal.addEventListener('click', (event) => {
                if (event.target === modal) {
                    service._toggleSoundModal(false);
                }
            });
            const controls = [
                ['modal_text_evt_new_message', 'modal_text_vol_new_message', 'new_message', 'text', 'modal_text_test_new_message'],
                ['modal_text_evt_mention', 'modal_text_vol_mention', 'mention', 'text', 'modal_text_test_mention'],
                ['modal_voice_evt_join', 'modal_voice_vol_join', 'voice_join', 'voice', 'modal_voice_test_join'],
                ['modal_voice_evt_leave', 'modal_voice_vol_leave', 'voice_leave', 'voice', 'modal_voice_test_leave'],
                ['modal_voice_evt_screenshare', 'modal_voice_vol_screenshare', 'screen_share_start', 'voice', 'modal_voice_test_screenshare']
            ];
            for (const [checkId, volumeId, eventName, roomType, testId] of controls) {
                documentObject.getElementById(checkId)?.addEventListener('change', () => {
                    service._saveModalSoundPref(roomType, eventName).catch((error) => {
                        runtimeObject.appLogger?.client?.error?.('[ClientV2] Failed to save modal sound pref', error);
                    });
                });
                documentObject.getElementById(volumeId)?.addEventListener('input', () => {
                    service._saveModalSoundPref(roomType, eventName).catch((error) => {
                        runtimeObject.appLogger?.client?.error?.('[ClientV2] Failed to save modal sound volume', error);
                    });
                });
                documentObject.getElementById(testId)?.addEventListener('click', () => service._testModalSound(roomType, eventName));
            }
            service._modalBound = true;
        },
        openSoundSettingsModal({ roomType, roomId = null } = {}) {
            service._bindSoundSettingsModal();
            const context = documentObject.getElementById('soundModalContext');
            const textSection = documentObject.getElementById('modal_textSection');
            const voiceSection = documentObject.getElementById('modal_voiceSection');
            if (!context || !textSection || !voiceSection) {
                return;
            }
            if (roomType === 'text' || roomType === 'forum') {
                const targetId = String(roomId || '');
                service._modalTarget = { roomType, id: targetId };
                textSection.style.display = 'block';
                voiceSection.style.display = 'none';
                context.textContent = `${roomType === 'forum' ? 'Forum' : 'Text room'}: ${targetId}`;
            } else {
                const targetId = String(roomId || '');
                service._modalTarget = { roomType: 'voice', id: targetId };
                textSection.style.display = 'none';
                voiceSection.style.display = 'block';
                context.textContent = `Voice room: ${targetId || '(none)'}`;
            }
            service._refreshModalPrefs();
            service._toggleSoundModal(true);
        },
        _refreshModalPrefs() {
            const prefsStore = service._getNotificationPrefsStore();
            if (!service._modalTarget || !prefsStore) {
                return;
            }
            const { roomType, id } = service._modalTarget;
            const setPair = (checkId, volumeId, eventName) => {
                const check = documentObject.getElementById(checkId);
                const volume = documentObject.getElementById(volumeId);
                if (!check || !volume) {
                    return;
                }
                const pref = id ? prefsStore.get(id, roomType, eventName) : { enabled: false, volume: 1 };
                check.checked = pref.enabled === true;
                check.disabled = !id;
                volume.value = String(pref.volume ?? 1);
                volume.disabled = !id;
            };
            if (roomType === 'text' || roomType === 'forum') {
                setPair('modal_text_evt_new_message', 'modal_text_vol_new_message', 'new_message');
                setPair('modal_text_evt_mention', 'modal_text_vol_mention', 'mention');
                return;
            }
            setPair('modal_voice_evt_join', 'modal_voice_vol_join', 'voice_join');
            setPair('modal_voice_evt_leave', 'modal_voice_vol_leave', 'voice_leave');
            setPair('modal_voice_evt_screenshare', 'modal_voice_vol_screenshare', 'screen_share_start');
        },
        async _saveModalSoundPref(roomType, eventName) {
            const prefsStore = service._getNotificationPrefsStore();
            if (!service._modalTarget || !prefsStore || service._modalTarget.roomType !== roomType) {
                return;
            }
            const id = service._modalTarget.id;
            if (!id) {
                return;
            }
            const checkIds = {
                'text:new_message': 'modal_text_evt_new_message',
                'text:mention': 'modal_text_evt_mention',
                'forum:new_message': 'modal_text_evt_new_message',
                'forum:mention': 'modal_text_evt_mention',
                'voice:voice_join': 'modal_voice_evt_join',
                'voice:voice_leave': 'modal_voice_evt_leave',
                'voice:screen_share_start': 'modal_voice_evt_screenshare'
            };
            const volumeIds = {
                'text:new_message': 'modal_text_vol_new_message',
                'text:mention': 'modal_text_vol_mention',
                'forum:new_message': 'modal_text_vol_new_message',
                'forum:mention': 'modal_text_vol_mention',
                'voice:voice_join': 'modal_voice_vol_join',
                'voice:voice_leave': 'modal_voice_vol_leave',
                'voice:screen_share_start': 'modal_voice_vol_screenshare'
            };
            const key = `${roomType}:${eventName}`;
            const check = documentObject.getElementById(checkIds[key]);
            const volume = documentObject.getElementById(volumeIds[key]);
            await prefsStore.set(id, roomType, eventName, check ? check.checked : true, volume ? Number(volume.value) : 1);
            service._updateRoomSoundsButton();
        },
        _testModalSound(roomType, eventName) {
            const soundManager = getNotificationDeliveryService();
            if (!service._modalTarget || !soundManager || service._modalTarget.roomType !== roomType) {
                return;
            }
            const roomId = service._modalTarget.id;
            if (!roomId) {
                return;
            }
            soundManager.play?.(eventName, {
                roomId,
                roomType,
                isSelf: false,
                isMention: eventName === 'mention',
                appFocused: false
            });
        },
        _refreshSoundSettingsPanel() {
            service._refreshModalPrefs();
        },
        cleanupMediaAttachments() {
            return mediaPlaybackController?.revokeAllUrls?.();
        },
        _buildAuthHeaders(accept = '*/*') {
            const headers = {};
            const token = authSessionState.getAuthToken();
            if (token) {
                headers.Authorization = `Bearer ${token}`;
            }
            if (accept) {
                headers.Accept = accept;
            }
            return headers;
        },
        _resolveAssetFetchUrl(url) {
            const normalized = String(url || '').trim();
            if (!normalized) {
                throw new Error('[ClientV2] Authenticated asset fetch requires url');
            }
            if (normalized.startsWith('/')) {
                return resolveServerAuthUrl(normalized);
            }
            return normalized;
        },
        async _fetchStream(url, extraHeaders, transfer) {
            const response = await fetch(service._resolveAssetFetchUrl(url), {
                method: 'GET', credentials: 'omit', cache: 'no-store', signal: transfer.signal,
                headers: { ...service._buildAuthHeaders('application/octet-stream'), ...extraHeaders }
            });
            await requireSuccessfulAttachmentResponse(response);
            if (!response.body) throw new Error('Attachment download response has no stream');
            return transfer.stream(response);
        },
        async _fetchBlob(url, accept, extraHeaders, transfer) {
            const response = await fetch(service._resolveAssetFetchUrl(url), {
                method: 'GET',
                credentials: 'omit',
                cache: 'no-store',
                signal: transfer.signal,
                headers: {
                    ...service._buildAuthHeaders(accept),
                    ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {})
                }
            });
            await requireSuccessfulAttachmentResponse(response);
            return await transfer.blob(response);
        },
        async _createEncryptedAttachmentDownloadAuthorization(attachmentId, metadata) {
            const manager = getClientV2ConversationCryptoManager();
            if (!manager || typeof manager.createEncryptedAttachmentDownloadAuthorization !== 'function') {
                throw new Error('Encrypted attachment download authorization is unavailable');
            }
            const authorization = await manager.createEncryptedAttachmentDownloadAuthorization(attachmentId, {
                roomId: requireString(metadata?.roomId, 'Encrypted attachment download roomId')
            });
            if (!authorization || typeof authorization !== 'object' || Array.isArray(authorization)) {
                throw new Error('Encrypted attachment download authorization must be an object');
            }
            const headers = authorization.headers;
            if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
                throw new Error('Encrypted attachment download authorization headers are required');
            }
            for (const headerName of [
                'X-E2EE-Download-Ticket',
                'X-E2EE-Requester-Device-Id',
                'X-E2EE-Download-Proof'
            ]) {
                if (typeof headers[headerName] !== 'string' || !headers[headerName].trim()) {
                    throw new Error(`Encrypted attachment download authorization is missing ${headerName}`);
                }
            }
            return authorization;
        },
        async _downloadEncryptedAttachment(downloadUrl, attachment, transfer = PREVIEW_TRANSFER) {
            const e2ee = requireExactEncryptedAttachmentMetadata(attachment?.e2ee);
            const roomId = requireString(attachment?.roomId, 'Encrypted attachment roomId');
            const authorization = await service._createEncryptedAttachmentDownloadAuthorization(e2ee.attachmentId, { roomId });
            if (e2ee.version === ATTACHMENT_MLS_METADATA_VERSION_V2) {
                const parts = [];
                const stream = await service._fetchStream(downloadUrl, authorization.headers, transfer);
                for await (const bytes of decryptAttachmentStream(stream, e2ee)) parts.push(bytes);
                return new Blob(parts, { type: e2ee.mimeType });
            }
            const ciphertextBlob = await service._fetchBlob(downloadUrl, 'application/octet-stream', authorization.headers, transfer);
            const ciphertextBytes = new Uint8Array(await ciphertextBlob.arrayBuffer());
            if (ciphertextBytes.byteLength !== e2ee.ciphertextSize) {
                throw new Error('Encrypted attachment ciphertext size mismatch');
            }
            const actualSha256 = await sha256Base64Url(ciphertextBytes);
            if (actualSha256 !== e2ee.ciphertextSha256) {
                throw new Error('Encrypted attachment SHA-256 mismatch');
            }
            const fileNonce = base64UrlToBytes(e2ee.fileNonce, 'fileNonce');
            if (fileNonce.length !== 12) {
                throw new Error('fileNonce must be 12 bytes');
            }
            const key = await importAesGcmAttachmentKey(e2ee.attachmentKey);
            const plaintext = await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: fileNonce },
                key,
                ciphertextBytes
            );
            return new Blob([plaintext], {
                type: e2ee.mimeType
            });
        },
        _getAttachmentBlobCacheKey(downloadUrl, attachment) {
            const normalizedUrl = String(downloadUrl || '').trim();
            if (!attachment?.e2ee) {
                return `plain:${normalizedUrl}`;
            }
            const attachmentId = (attachment.e2ee.attachmentId ?? '');
            if (!attachmentId) {
                throw new Error('Encrypted attachment blob cache key requires attachmentId');
            }
            return `e2ee:${attachmentId}:${normalizedUrl}`;
        },
        async _fetchAttachmentBlobUrl(downloadUrl, attachment, accept = '*/*') {
            if (!downloadUrl) {
                return null;
            }
            const generation = service._supportGeneration;
            const scopeKey = service._getAttachmentCacheScope();
            const cacheKey = service._getAttachmentBlobCacheKey(downloadUrl, attachment);
            const blobUrl = await attachmentBlobCache.getBlobUrl(
                cacheKey,
                () => service._fetchAttachmentBlob(downloadUrl, attachment, accept),
                {
                    scopeKey,
                    rethrowErrors: Boolean(attachment?.e2ee)
                }
            );
            return service._isSupportScopeCurrent(generation, scopeKey) ? blobUrl : null;
        },
        async _fetchAttachmentBlob(downloadUrl, attachment, accept = '*/*', transfer = PREVIEW_TRANSFER) {
            if (!downloadUrl) {
                throw new Error('Attachment blob fetch requires downloadUrl');
            }
            if (attachment?.e2ee) {
                return await service._downloadEncryptedAttachment(downloadUrl, attachment, transfer);
            }
            return await service._fetchBlob(downloadUrl, accept || attachment?.mimeType || '*/*', {}, transfer);  
        },
        async loadAttachmentImage(img, attachment, options = {}) {
            if (!img || typeof img !== 'object') {
                throw new Error('loadAttachmentImage requires an image element');
            }
            const generation = service._supportGeneration;
            const scopeKey = service._getAttachmentCacheScope();
            const downloadUrl = options.downloadUrl ?? attachment?.downloadUrl ?? null;
            const imageRef = new WeakRef(img);
            img = null;
            const blobUrl = await service._fetchAttachmentBlobUrl(downloadUrl, attachment, options.accept || 'image/*');
            if (!service._isSupportScopeCurrent(generation, scopeKey)) {
                return { loaded: false, reason: 'stale-support-scope' };
            }
            if (!blobUrl) {
                return { loaded: false, reason: 'disconnected' };
            }
            const currentImage = imageRef.deref();
            if (!currentImage?.isConnected) {
                return { loaded: false, reason: 'disconnected' };
            }
            currentImage.src = blobUrl;
            currentImage.dataset.loaded = 'true';
            return { loaded: true, blobUrl };
        },
        _collectAuthenticatedImages(rootEl, images) {
            if (!rootEl) {
                return;
            }
            if (typeof rootEl.matches === 'function' && rootEl.matches('img[data-auth-src]')) {
                images.add(rootEl);
            }
            if (typeof rootEl.querySelectorAll !== 'function') {
                return;
            }
            rootEl.querySelectorAll('img[data-auth-src]').forEach((img) => images.add(img));
        },
        async _flushAuthenticatedImagesWithin(generation, scopeKey) {
            if (!service._isSupportScopeCurrent(generation, scopeKey)) {
                return;
            }
            const roots = Array.from(service._pendingAuthenticatedImageRoots);
            service._pendingAuthenticatedImageRoots.clear();
            const images = new Set(service._failedAuthenticatedImages);
            service._failedAuthenticatedImages.clear();
            roots.forEach((rootEl) => service._collectAuthenticatedImages(rootEl, images));
            await Promise.allSettled(Array.from(images).map(async (img) => {
                if (!service._isSupportScopeCurrent(generation, scopeKey) || !img.isConnected || img.dataset.loaded === 'true') {
                    return;
                }
                const url = img.dataset.authSrc;
                if (!url) {
                    return;
                }
                const blobUrl = await attachmentBlobCache.getBlobUrl(
                    url,
                    () => service._fetchBlob(url, 'image/*', {}, PREVIEW_TRANSFER),
                    {
                        roomScoped: false,
                        scopeKey
                    }
                );
                if (
                    blobUrl
                    && service._isSupportScopeCurrent(generation, scopeKey)
                    && img.isConnected
                ) {
                    img.src = blobUrl;
                    img.dataset.loaded = 'true';
                } else if (
                    !blobUrl
                    && service._isSupportScopeCurrent(generation, scopeKey)
                    && img.isConnected
                ) {
                    service._failedAuthenticatedImages.add(img);
                }
            }));
        },
        async loadAuthenticatedImagesWithin(rootEl) {
            if (!rootEl) {
                return;
            }
            const generation = service._supportGeneration;
            const scopeKey = service._getAttachmentCacheScope();
            service._pendingAuthenticatedImageRoots.add(rootEl);
            if (!service._authenticatedImageHydrationPromise) {
                let hydrationPromise = null;
                hydrationPromise = Promise.resolve()
                    .then(() => service._flushAuthenticatedImagesWithin(generation, scopeKey))
                    .finally(() => {
                        if (service._authenticatedImageHydrationPromise !== hydrationPromise) {
                            return;
                        }
                        service._authenticatedImageHydrationPromise = null;
                        if (
                            service._isSupportScopeCurrent(generation, scopeKey)
                            && service._pendingAuthenticatedImageRoots.size > 0
                        ) {
                            void service.loadAuthenticatedImagesWithin(service._pendingAuthenticatedImageRoots.values().next().value);
                        }
                    });
                service._authenticatedImageHydrationPromise = hydrationPromise;
            }
            await service._authenticatedImageHydrationPromise;
        },
        isMediaAttachment(attachment) {
            const mimeType = String(attachment?.mimeType || '');
            return Boolean(mediaPlaybackController?.isSupportedMimeType?.(mimeType));
        },
        _formatFileSize(bytes) {
            const size = Number(bytes);
            if (!Number.isFinite(size) || size <= 0) {
                return '';
            }
            const units = ['Bytes', 'KB', 'MB', 'GB'];
            const index = Math.min(units.length - 1, Math.floor(Math.log(size) / Math.log(1024)));
            const value = size / Math.pow(1024, index);
            return `${value.toFixed(index === 0 ? 0 : 2)} ${units[index]}`;
        },
        _renderMediaFallback(container, attachment, error = null) {
            if (!container) {
                return;
            }
            const filename = attachment?.filename || 'media';
            container.classList.add('media-attachment');
            container.classList.remove('media-attachment-loading');
            container.replaceChildren();
            const label = documentObject.createElement('div');
            label.className = 'media-attachment-fallback';
            label.textContent = error ? `Preview unavailable: ${filename}` : filename;
            container.appendChild(label);
        },
        async renderMediaAttachment(container, attachment) {
            if (!container || !attachment) {
                return;
            }
            const generation = service._supportGeneration;
            const scopeKey = service._getAttachmentCacheScope();
            const downloadUrl = attachment.downloadUrl || null;
            const mimeType = attachment.mimeType || '';
            const category = mediaPlaybackController?.getSupportedCategory?.(mimeType);
            if (!downloadUrl || !category) {
                service._renderMediaFallback(container, attachment);
                return;
            }
            try {
                const blobUrl = await service._fetchAttachmentBlobUrl(downloadUrl, attachment, mimeType);
                if (!service._isSupportScopeCurrent(generation, scopeKey)) {
                    return;
                }
                if (!blobUrl) {
                    throw new Error('Media blob URL was not created');
                }
                const mediaElement = mediaPlaybackController.createMediaElement(blobUrl, category, {
                    preload: 'metadata',
                    controls: true
                });
                mediaElement.dataset.attachmentId = String(attachment.id ?? '');
                mediaElement.style.width = '100%';
                if (category === 'video') {
                    mediaElement.style.maxHeight = '320px';
                    mediaElement.style.background = '#000';
                }
                const wrapper = documentObject.createElement('div');
                wrapper.className = 'media-attachment-player';
                wrapper.appendChild(mediaElement);
                const info = documentObject.createElement('div');
                info.className = 'media-attachment-info';
                const size = service._formatFileSize(attachment.size);
                info.textContent = size ? `${attachment.filename || 'media'} - ${size}` : (attachment.filename || 'media');
                if (!service._isSupportScopeCurrent(generation, scopeKey)) {
                    return;
                }
                container.classList.add('media-attachment');
                container.classList.remove('media-attachment-loading');
                container.replaceChildren(wrapper, info);
            } catch (error) {
                if (!service._isSupportScopeCurrent(generation, scopeKey)) {
                    return;
                }
                runtimeObject.appLogger?.client?.[workerLossLogLevel(error)]?.('[ClientV2] Failed to render media attachment', error);
                service._renderMediaFallback(container, attachment, error);
            }
        },
        async downloadAttachment(downloadUrl, filename, attachment = null) {
            const account = claimDownloadAccount();
            if (account === null) return DOWNLOAD_RETIREMENT_OUTCOMES['account-changed'];
            const download = account.owner.scope.child('download');
            const controller = new AbortController();
            let idleTimer = null;
            let settled = false;
            const progress = () => {
                if (settled) return;
                cancelScheduledTask(idleTimer);
                idleTimer = scheduleTask(() => retainDownloadRetirement(download, 'stalled'), ATTACHMENT_DOWNLOAD_IDLE_TIMEOUT_MS);
            };
            progress();
            try {
                const cache = service._captureAttachmentDownloadCache(downloadUrl, attachment);
                const transfer = createDownloadTransfer(controller.signal, progress);
                const blob = await download.scope.wait('download-fetch', () => {
                    if (cache.blob !== null) return cache.blob;
                    return service._fetchAttachmentBlob(downloadUrl, attachment, '*/*', transfer);
                });
                settled = true;
                cancelScheduledTask(idleTimer);
                retireDownloadsOutsideAccount();
                const objectUrl = download.scope.commit('download-save', () => URL.createObjectURL(blob));
                try {
                    const outcome = await awaitBrowserDownloadOutcome(objectUrl, filename || 'attachment');
                    if (outcome.state === BROWSER_DOWNLOAD_TRANSPORT_FAILED) {
                        runtimeObject.appLogger?.client?.error?.('[ClientV2] Attachment download bridge failed', outcome.error);
                    }
                    if (outcome.state === 'completed') await service._retainCompletedAttachmentDownload(cache, blob);
                    return BROWSER_SAVE_RESULTS[outcome.state];
                } finally {
                    URL.revokeObjectURL(objectUrl);
                }
            } catch (error) {
                if (!download.scope.isCancellation(error)) throw error;
                if (!Object.hasOwn(DOWNLOAD_RETIREMENT_OUTCOMES, error.reason)) throw error;
                return DOWNLOAD_RETIREMENT_OUTCOMES[error.reason];
            } finally {
                settled = true;
                cancelScheduledTask(idleTimer);
                try {
                    download.scope.commit('transfer-abort', () => {});
                } catch (error) {
                    if (!download.scope.isCancellation(error)) throw error;
                    controller.abort(error);
                }
            }
        },
        _captureAttachmentDownloadCache(downloadUrl, attachment) {
            const scopeKey = service._getAttachmentCacheScope();
            const cacheKey = `download:${service._getAttachmentBlobCacheKey(downloadUrl, attachment)}`;
            return {
                generation: service._supportGeneration, accountKey: getDownloadAccountKey(), scopeKey, cacheKey,
                blob: attachmentBlobCache.getBlob(cacheKey, scopeKey)
            };
        },
        async _retainCompletedAttachmentDownload(cache, blob) {
            if (cache.generation !== service._supportGeneration || cache.accountKey !== getDownloadAccountKey()
                || blob.size > ATTACHMENT_DOWNLOAD_CACHE_ENTRY_BYTES) return;
            await attachmentBlobCache.getBlobUrl(cache.cacheKey, async () => blob, { scopeKey: cache.scopeKey, roomScoped: false });
        },
        subscribeCustomEmojiCatalog(listener) {
            service._customEmojiCatalogListeners.add(listener);
            return () => service._customEmojiCatalogListeners.delete(listener);
        },
        _setCustomEmojiCatalogStatus(state, error = null) {
            service.customEmojiCatalogStatus = Object.freeze({ state, error });
            for (const listener of service._customEmojiCatalogListeners) {
                try {
                    listener();
                } catch (error) {
                    runtimeObject.appLogger?.client?.error?.('[ClientV2] Custom emoji catalog listener failed', error);
                }
            }
        },
        async _fetchCustomEmojiCatalog() {
            const url = resolveServerAuthUrl('/api/custom-emojis');
            const options = {
                method: 'GET',
                credentials: 'omit',
                cache: 'no-store',
                headers: service._buildAuthHeaders('application/json')
            };
            let response;
            try {
                response = await fetch(url, options);
            } catch (cause) {
                const error = new Error('Custom emoji catalog server unreachable', { cause });
                error.code = CUSTOM_EMOJI_CATALOG_UNREACHABLE_CODE;
                throw error;
            }
            if (!response.ok) {
                const error = new Error(`HTTP ${response.status}`);
                error.code = 'CUSTOM_EMOJI_CATALOG_UNAVAILABLE';
                error.httpStatus = response.status;
                throw error;
            }
            return response.json();
        },
        _recordCustomEmojiCatalogDisposition(disposition) {
            runtimeObject.appLogger?.client?.debug?.('[ClientV2] Custom emoji catalog refresh', { disposition });
            return { disposition };
        },
        async requestCustomEmojiCatalogRefresh({ force = false } = {}) {
            if (service._customEmojiCatalogRefreshPromise) {
                const generation = service._supportGeneration;
                const outcome = await service._customEmojiCatalogRefreshPromise;
                if (force !== true) return outcome;
                if (generation !== service._supportGeneration) return service._recordCustomEmojiCatalogDisposition('stale');
                return service.requestCustomEmojiCatalogRefresh({ force: true });
            }
            if (force !== true && service._lastCustomEmojiCatalogRefreshAt > 0
                && Date.now() - service._lastCustomEmojiCatalogRefreshAt < service._customEmojiCatalogRefreshTtlMs) {
                return service._recordCustomEmojiCatalogDisposition('cached');
            }
            const generation = service._supportGeneration;
            let scopeKey;
            let refreshPromise;
            refreshPromise = (async () => {
                try {
                    scopeKey = service._getAttachmentCacheScope();
                    service._lastCustomEmojiCatalogRefreshAt = Date.now();
                    service._setCustomEmojiCatalogStatus('loading');
                    const payload = await service._fetchCustomEmojiCatalog();
                    if (!service._isSupportScopeCurrent(generation, scopeKey)) {
                        runtimeObject.appLogger?.client?.debug?.('[ClientV2] Custom emoji catalog refresh stale');
                        return service._recordCustomEmojiCatalogDisposition('stale');
                    }
                    const enabled = payload.enabled === true;
                    const catalog = enabled ? payload.emojis : [];
                    if (!Array.isArray(catalog)) throw new TypeError('Custom emoji catalog must be an array');
                    service.customEmojiEnabled = enabled;
                    service.customEmojiCatalog = catalog;
                    messageRenderer.setCustomEmojiCatalog(catalog);
                    service.inputController.setCustomEmojiCatalog(catalog);
                    service.reactionsController?.setCustomEmojiCatalog?.(catalog);
                    if (view.refs.messagesContainer) {
                        messageRenderer.hydrateCustomEmojiTokens(view.refs.messagesContainer);
                        await service.loadAuthenticatedImagesWithin(view.refs.messagesContainer);
                    }
                    if (!service._isSupportScopeCurrent(generation, scopeKey)) return service._recordCustomEmojiCatalogDisposition('stale');
                    service._setCustomEmojiCatalogStatus('ready');
                    return service._recordCustomEmojiCatalogDisposition('applied');
                } catch (error) {
                    if (generation !== service._supportGeneration || (scopeKey && !service._isSupportScopeCurrent(generation, scopeKey))) {
                        runtimeObject.appLogger?.client?.debug?.('[ClientV2] Custom emoji catalog refresh stale');
                        return service._recordCustomEmojiCatalogDisposition('stale');
                    }
                    const unavailable = error.code === 'CUSTOM_EMOJI_CATALOG_UNAVAILABLE';
                    const detail = Object.freeze({
                        code: unavailable || error.code === CUSTOM_EMOJI_CATALOG_UNREACHABLE_CODE ? error.code : 'CUSTOM_EMOJI_CATALOG_REFRESH_FAILED',
                        httpStatus: error.httpStatus ?? null,
                        message: error.message
                    });
                    service._setCustomEmojiCatalogStatus('failed', detail);
                    if (isExpectedPreconditionError(error)) runtimeObject.appLogger?.client?.debug?.('[ClientV2] Custom emoji catalog server unreachable', error);
                    else if (unavailable) runtimeObject.appLogger?.client?.warn?.('[ClientV2] Custom emoji catalog unavailable', error);
                    else runtimeObject.appLogger?.client?.error?.('[ClientV2] Custom emoji catalog refresh failed', error);
                    return service._recordCustomEmojiCatalogDisposition('failed');
                }
            })().finally(() => {
                if (service._customEmojiCatalogRefreshPromise === refreshPromise) service._customEmojiCatalogRefreshPromise = null;
            });
            service._customEmojiCatalogRefreshPromise = refreshPromise;
            return refreshPromise;
        }
    };

    function getActiveRoomId() {
        return (getActiveConversationRoomId() || '');
    }

    function getComposerTextarea() {
        return documentObject.querySelector?.('#messageEditor .overtype-input') || null;
    }

    function sendTypingState(roomId, isTyping) {
        const normalizedRoomId = (roomId || '');
        if (!normalizedRoomId) {
            return;
        }
        const owner = getClientV2ConversationControlOwner();
        if (!owner || typeof owner.setConversationTyping !== 'function') {
            throw new Error('[ClientV2] Chat support requires conversationControlOwner.setConversationTyping');
        }
        owner.setConversationTyping({ roomId: normalizedRoomId, isTyping }).catch((error) => {
            runtimeObject.appLogger?.client?.debug?.('[ClientV2] Typing update failed', {
                roomId: normalizedRoomId,
                isTyping,
                error: error?.message || String(error)
            });
        });
    }

    function cancelTypingDebounce({ sendStop = false } = {}) {
        typingTimerGeneration += 1;
        if (typingStopTimer !== null) {
            cancelScheduledTask(typingStopTimer);
            typingStopTimer = null;
        }
        const roomId = advertisedTypingRoomId;
        advertisedTypingRoomId = null;
        if (sendStop && roomId) {
            sendTypingState(roomId, false);
        }
    }

    function handleActiveRoomChanged(nextRoomId) {
        const normalizedNextRoomId = (nextRoomId || '');
        if (advertisedTypingRoomId && advertisedTypingRoomId !== normalizedNextRoomId) {
            cancelTypingDebounce({ sendStop: true });
        }
    }

    function handleComposerChange(text) {
        const roomId = getActiveRoomId();
        const composerRoomChanged = roomId !== composerChangeRoomId;
        const composerTextChanged = text !== composerChangeText;
        composerChangeRoomId = roomId;
        composerChangeText = text;
        if (composerRoomChanged) {
            handleActiveRoomChanged(roomId);
            return;
        }
        if (!roomId) {
            cancelTypingDebounce({ sendStop: false });
            return;
        }
        if (!composerTextChanged) {
            return;
        }
        if (typingStopTimer !== null) {
            cancelScheduledTask(typingStopTimer);
            typingStopTimer = null;
        }
        typingTimerGeneration += 1;
        if (advertisedTypingRoomId && advertisedTypingRoomId !== roomId) {
            sendTypingState(advertisedTypingRoomId, false);
        }
        advertisedTypingRoomId = roomId;
        sendTypingState(roomId, true);
        const timerGeneration = typingTimerGeneration;
        const supportGeneration = service._supportGeneration;
        typingStopTimer = scheduleTask(() => {
            if (
                timerGeneration !== typingTimerGeneration
                || supportGeneration !== service._supportGeneration
                || advertisedTypingRoomId !== roomId
            ) {
                return;
            }
            typingStopTimer = null;
            advertisedTypingRoomId = null;
            sendTypingState(roomId, false);
        }, 2000);
    }

    function handleComposerKeydown(event) {
        if (event?.isComposing === true || event?.keyCode === 229) {
            return;
        }
        if (event?.key !== 'Enter' || event.shiftKey) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        documentObject.getElementById('btn_sendMessage')?.click();
    }

    function getEmojiPickerController(button) {
        if (emojiPickerController) {
            return emojiPickerController;
        }
        emojiPickerController = new EmojiPickerControllerClass({
            documentObject,
            getViewportSize: () => ({
                width: Number(runtimeObject.innerWidth || documentObject.documentElement.clientWidth || 0),  
                height: Number(runtimeObject.innerHeight || documentObject.documentElement.clientHeight || 0)  
            }),
            getCustomEmojiCatalog: () => {
                const helper = service.getAuthenticatedAssetPath();
                return service.customEmojiCatalog
                    .filter(emoji => emoji.retired === false)
                    .map((emoji) => {
                        const shortcode = String(emoji?.shortcode || '').trim().toLowerCase();
                        const contentUrl = helper.normalizeCustomEmojiAssetPath(emoji?.contentUrl);
                        return shortcode && contentUrl ? { shortcode, contentUrl, retired: false } : null;
                    })
                    .filter(Boolean);
            },
            getCustomEmojiCatalogStatus: () => service.customEmojiCatalogStatus,
            retryCustomEmojiCatalog: () => service.requestCustomEmojiCatalogRefresh({ force: true }),
            subscribeCustomEmojiCatalog: listener => service.subscribeCustomEmojiCatalog(listener),
            hydrateAuthenticatedImagesWithin: (rootElement) => {
                void service.loadAuthenticatedImagesWithin(rootElement);
            },
            onInsert: (value) => {
                insertTextAtSelection(documentObject, getComposerTextarea(), value);
                getComposerTextarea()?.focus();
            }
        });
        button.dataset.clientV2EmojiPickerOwner = 'client-v2-chat-services';
        return emojiPickerController;
    }

    function installToolbarButtons() {
        const toolbar = documentObject.querySelector?.('#messageEditor .overtype-toolbar') || null;
        if (!toolbar) {
            return;
        }
        if (!documentObject.getElementById('btn_emojiPicker')) {
            const emojiButton = createToolbarButton(documentObject, {
                id: 'btn_emojiPicker',
                title: 'Add emoji',
                svg: pixelEmoji
            });
            emojiButton.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                getEmojiPickerController(emojiButton).toggle(emojiButton);
                void service.requestCustomEmojiCatalogRefresh();
            });
            toolbar.appendChild(emojiButton);
        }
        if (!toolbar.querySelector('[data-client-v2-toolbar-spacer="1"]')) {
            const spacer = documentObject.createElement('div');
            spacer.dataset.clientV2ToolbarSpacer = '1';
            spacer.style.flex = '1';
            toolbar.appendChild(spacer);
        }
        if (!documentObject.getElementById('btn_attachFile')) {
            const attachButton = createToolbarButton(documentObject, {
                id: 'btn_attachFile',
                title: 'Attach file',
                svg: pixelAttach
            });
            attachButton.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                service.fileUploadHandler.triggerUpload();
            });
            toolbar.appendChild(attachButton);
        }
        const pollButton = documentObject.getElementById('btn_createPoll');
        if (pollButton && pollButton.parentNode !== toolbar) {
            pollButton.innerHTML = pixelPoll;
            toolbar.appendChild(pollButton);
        }
        const sendButton = documentObject.getElementById('btn_sendMessage');
        if (sendButton && sendButton.parentNode !== toolbar) {
            sendButton.innerHTML = pixelSend;
            sendButton.className = 'overtype-toolbar-button';
            sendButton.style.cssText = '';
            toolbar.appendChild(sendButton);
        }
    }

    messageRenderer.configure({
        getCurrentUserId: () => authSessionState.getCurrentUserId(),
        renderMarkdownToHtml,
        sanitizeUrl,
        getChatUI: () => service,
        getEmbedController: () => embedController,
        openExternalUrl,
        scheduleTask,
        getAuthenticatedAssetPath: () => authenticatedAssetPath,
        getUnverifiedUserRootClaim: (notice) => {
            const affectedUserId = String(notice?.affectedUserId || '');
            if (!affectedUserId) {
                return null;
            }
            const manager = getClientV2ConversationCryptoManager();
            if (!manager || typeof manager.getVerificationRequiredUserRoots !== 'function') {
                return null;
            }
            return manager.getVerificationRequiredUserRoots()
                .find((entry) => entry.userId === affectedUserId) || null;
        }
    });

    service.reactionsController = new ReactionsControllerClass(gateway, view, {
        getChatUI: () => service,
        getCurrentRoomId: getActiveRoomId,
        getAuthenticatedAssetPath: () => authenticatedAssetPath,
        getMessageListElement: () => view.refs.messagesList,
        getAppLogger: () => runtimeObject.appLogger || null,
        documentObject
    });

    if (typeof InputControllerClass.createSpeakeasyOverTypeEditor === 'function' && getElementById(documentObject, 'messageEditor')) {
        const existingTextarea = documentObject.querySelector?.('#messageEditor .overtype-input') || null;
        if (!existingTextarea) {
            InputControllerClass.createSpeakeasyOverTypeEditor({
                selector: '#messageEditor',
                placeholder: 'Type a message...',
                getOverType: chatPresentationDependencies.getOverType,
                getToolbarButtons: chatPresentationDependencies.getToolbarButtons,
                getSyntaxHighlighter: chatPresentationDependencies.getSyntaxHighlighter,
                documentObject,
                onChange: handleComposerChange,
                onKeydown: handleComposerKeydown
            });
        }
        installToolbarButtons();
    }

    addRuntimeEventListener('custom-emoji-catalog-updated', () => {
        void service.requestCustomEmojiCatalogRefresh({ force: true });
    });
    addRuntimeEventListener('custom-emoji-token-missed', () => {
        void service.requestCustomEmojiCatalogRefresh();
    });
    return service;
}

import { ROOM_CLASSIFICATION_UNAVAILABLE_CODE } from '../client-v2/shared/plaintextForumWriteAdmission.js';
import { describeConversationRefusal } from '../client-v2/shared/commandResultCopy.js';
import { InputController } from '../shared/chat/InputController.js';
import { EmojiPickerController } from '../shared/chat/EmojiPickerController.js';
import { ForumMessageInteractionController } from './ForumMessageInteractionController.js';
import { assertFileWithinUploadLimit } from '../client-v2/shared/fileUploadBounds.js';
import { isExpectedPreconditionError, ROOM_CLASSIFICATION_REFUSED_CODE } from '../client-v2/shared/preconditionErrorCodes.js';
import { ATTACHMENT_UPLOAD_REFUSAL_CODES } from '../../shared/e2eeDeliveryContract.mjs';
import { FORUM_WRITE_LIMITS } from '../../shared/forumWriteContract.mjs';
import { FORBIDDEN_CODE } from '../../shared/requestRefusalContract.mjs';

const FORUM_ATTACHMENT_REFUSAL_CODES = new Set([FORBIDDEN_CODE, 'PAYLOAD_TOO_LARGE', ATTACHMENT_UPLOAD_REFUSAL_CODES.storageFull]);

function normalizeId(value) {
    const normalized = (value ?? '');
    return normalized || null;
}

function normalizeText(value) {
    const normalized = String(value ?? '').trim();
    return normalized || null;
}

function clearElement(element) {
    if (!element) return;
    while (element.firstChild) {
        element.removeChild(element.firstChild);
    }
}

function createElement(tagName, className = '', text = null) {
    const element = document.createElement(tagName);
    if (className) {
        element.className = className;
    }
    if (text !== null && text !== undefined) {
        element.textContent = String(text);
    }
    return element;
}

function sortMessages(rows) {
    return (Array.isArray(rows) ? rows : []).slice().sort((left, right) => {
        const leftTime = new Date(left?.createdAt || 0).getTime();
        const rightTime = new Date(right?.createdAt || 0).getTime();
        if (leftTime !== rightTime) {
            return leftTime - rightTime;
        }
        return String(left?.messageId || '').localeCompare(String(right?.messageId || ''), undefined, {
            numeric: true,
            sensitivity: 'base'
        });
    });
}

function getForumMessageBodySignature(message) {
    return JSON.stringify([
        normalizeId(message?.messageId),
        normalizeId(message?.roomId),
        normalizeId(message?.threadId),
        message?.type || '',
        message?.content || '',
        message?.authorDisplayName || '',
        message?.authorAvatarUrl || '',
        message?.createdAt || '',
        message?.updatedAt || '',
        message?.editedAt || '',
        message?.deletedAt || '',
        message?.deletedBy || '',
        message?.replyToId || '',
        message?.replyTo || null,
        message?.metadata || null,
        Array.isArray(message?.attachments) ? message.attachments : [],
        message?.pollMetadata || null,
        message?.pollResults || null
    ]);
}

function getForumMessageRowSignatures(message) {
    return {
        body: getForumMessageBodySignature(message),
        reactions: JSON.stringify(Array.isArray(message?.reactions) ? message.reactions : []),
        linkPreviews: JSON.stringify(Array.isArray(message?.linkPreviews) ? message.linkPreviews : [])
    };
}

function placeAfter(list, element, previousElement) {
    const nextSibling = previousElement ? previousElement.nextSibling : list.firstChild;
    if (nextSibling !== element) {
        list.insertBefore(element, nextSibling);
    }
}

function adaptForumReplyContextForRenderer(replyTo) {
    if (replyTo === null || replyTo === undefined) {
        return null;
    }
    if (typeof replyTo !== 'object' || Array.isArray(replyTo)) {
        throw new Error('[ForumView] forum reply context must be an object');
    }
    const id = normalizeId(replyTo.messageId);
    if (!id) {
        throw new Error('[ForumView] forum reply context requires messageId');
    }
    if (typeof replyTo.authorDisplayName !== 'string') {
        throw new Error('[ForumView] forum reply context requires authorDisplayName');
    }
    if (typeof replyTo.content !== 'string') {
        throw new Error('[ForumView] forum reply context requires content');
    }
    return {
        id,
        userDisplayName: replyTo.authorDisplayName,
        text: replyTo.content
    };
}

function adaptForumMessageForRenderer(message) {
    return {
        ...message,
        id: message.messageId,
        userId: message.authorId,
        userDisplayName: message.authorDisplayName,
        message: message.content,
        replyTo: adaptForumReplyContextForRenderer(message?.replyTo ?? null)
    };
}

function getFileList(input) {
    return input?.files ? Array.from(input.files) : [];
}

export class ForumView {
    constructor(options = {}) {
        if (!options.commands || typeof options.commands !== 'object') {
            throw new Error('[ForumView] commands are required');
        }
        if (!options.store || typeof options.store.getState !== 'function') {
            throw new Error('[ForumView] store is required');
        }
        if (
            !options.messageRenderer ||
            typeof options.messageRenderer.createMessageElement !== 'function' ||
            typeof options.messageRenderer.hydrateCustomEmojiTokens !== 'function' ||
            typeof options.messageRenderer.updateMessageReactions !== 'function' ||
            typeof options.messageRenderer.updateMessageLinkPreviews !== 'function'
        ) {
            throw new Error('[ForumView] MessageRenderer is required');
        }
        for (const dependencyName of ['getSyntaxHighlighter', 'getToolbarButtons', 'getOverType', 'getChatUI', 'getViewportSize']) {
            if (typeof options[dependencyName] !== 'function') {
                throw new Error(`[ForumView] ${dependencyName} dependency is required`);
            }
        }
        if (typeof options.ReactionsControllerClass !== 'function') {
            throw new Error('[ForumView] ReactionsControllerClass dependency is required');
        }

        this.commands = options.commands;
        this.store = options.store;
        this.messageRenderer = options.messageRenderer;
        this.ReactionsControllerClass = options.ReactionsControllerClass;
        this.getSyntaxHighlighter = options.getSyntaxHighlighter;
        this.getToolbarButtons = options.getToolbarButtons;
        this.getOverType = options.getOverType;
        this.getChatUI = options.getChatUI;
        this.getViewportSize = options.getViewportSize;
        this.runtimeObject = options.runtimeObject || window;
        this.documentObject = options.documentObject || document;
        this.currentRoomId = null;
        this.currentRoomName = null;
        this.currentBoardId = null;
        this.currentThreadId = null;
        this.selectionOwner = Object.freeze({});
        this.pendingComposerScope = null;
        this.replyQuote = null;
        this.unsubscribeStore = null;
        this.refs = {};
        this.reactionsController = null;
        this.threadEditor = null;
        this.replyEditor = null;
        this.selectedThreadFiles = [];
        this.selectedReplyFiles = [];
        this.emojiPickerController = null;
        this.activeEmojiEditor = null;
        this.renderedThreadDetail = null;
        this.listenerDisposers = [];
        this.ownedNodes = [];
        this.boundQuotePreviewCancel = (event) => this.handleQuotePreviewCancel(event);
        this.boundQuotePreviewKeydown = (event) => this.handleQuotePreviewKeydown(event);
        this.messageInteractionController = new ForumMessageInteractionController({
            commands: this.commands,
            documentObject: this.documentObject,
            getMessageListElement: () => this.refs.messageList,
            getThreadMessages: () => this.getThreadMessages(),
            getCurrentThread: () => this.getCurrentThread(),
            getCurrentRoomId: () => this.currentRoomId,
            getCurrentThreadId: () => this.currentThreadId,
            setStatus: (message, state) => this.setStatus(message, state)
        });
    }

    start() {
        this.refs = {
            root: this.documentObject.getElementById('forumRoot'),
            roomTitle: this.documentObject.getElementById('forumRoomTitle'),
            unreadBadge: this.documentObject.getElementById('forumUnreadBadge'),
            boardList: this.documentObject.getElementById('forumBoardList'),
            boardForm: this.documentObject.getElementById('forumBoardForm'),
            boardName: this.documentObject.getElementById('forumBoardName'),
            boardTitle: this.documentObject.getElementById('forumBoardTitle'),
            threadList: this.documentObject.getElementById('forumThreadList'),
            threadForm: this.documentObject.getElementById('forumThreadForm'),
            threadTitle: this.documentObject.getElementById('forumThreadTitle'),
            threadMessage: this.documentObject.getElementById('forumThreadMessage'),
            threadFiles: this.documentObject.getElementById('forumThreadFiles'),
            threadFilePreview: this.documentObject.getElementById('forumThreadFilePreview'),
            threadTitleLabel: this.documentObject.getElementById('forumThreadTitleLabel'),
            threadMeta: this.documentObject.getElementById('forumThreadMeta'),
            pinThread: this.documentObject.getElementById('forumPinThread'),
            lockThread: this.documentObject.getElementById('forumLockThread'),
            loadOlder: this.documentObject.getElementById('forumLoadOlder'),
            messageList: this.documentObject.getElementById('forumMessageList'),
            replyForm: this.documentObject.getElementById('forumReplyForm'),
            replyMessage: this.documentObject.getElementById('forumReplyMessage'),
            replyFiles: this.documentObject.getElementById('forumReplyFiles'),
            replyFilePreview: this.documentObject.getElementById('forumReplyFilePreview'),
            pollForm: this.documentObject.getElementById('forumPollForm'),
            pollQuestion: this.documentObject.getElementById('forumPollQuestion'),
            pollOptions: this.documentObject.getElementById('forumPollOptions'),
            status: this.documentObject.getElementById('forumStatus')
        };

        if (!this.refs.root) {
            throw new Error('[ForumView] #forumRoot is required');
        }
        this.refs.boardName.maxLength = FORUM_WRITE_LIMITS.boardNameCharacters;
        this.refs.threadTitle.maxLength = FORUM_WRITE_LIMITS.threadTitleCharacters;
        this.refs.pollQuestion.maxLength = FORUM_WRITE_LIMITS.pollQuestionCharacters;
        this.refs.pollOptions.maxLength = FORUM_WRITE_LIMITS.pollOptionsCharacters;

        this.bindListener(this.runtimeObject, 'e2ee-session-signed-out', () => this.discardAccountComposerDrafts());
        this.bindListener(this.runtimeObject, 'forum-room-open-requested', (event) => {
            this.openForumRoom(event.detail || {}).catch((error) => {
                if (isExpectedPreconditionError(error)
                    || /request is not attached|WebSocket is not open|socket closed/i.test(String(error?.message || error || ''))) {  
                    console.debug('[ForumView] Forum room open deferred while the socket is offline', {
                        reason: error?.message || String(error)
                    });
                    this.setStatus('Connection lost — forum will load after reconnecting.', 'error');
                    return;
                }
                console.error('[ForumView] Failed to open forum room', error);
            });
        });
        this.initializeEditors();
        this.initializeForumToolbar();
        this.initializeForumFileInputs();
        this.initializeReactionsController();
        this.bindAsyncCommand(this.refs.boardForm, 'submit', (event) => this.handleBoardSubmit(event));
        this.bindAsyncCommand(this.refs.threadForm, 'submit', (event) => this.handleThreadSubmit(event));
        this.bindAsyncCommand(this.refs.replyForm, 'submit', (event) => this.handleReplySubmit(event));
        this.bindAsyncCommand(this.refs.pollForm, 'submit', (event) => this.handlePollSubmit(event));
        this.bindAsyncCommand(this.refs.pinThread, 'click', () => this.toggleThreadFlag('pinned'));
        this.bindAsyncCommand(this.refs.lockThread, 'click', () => this.toggleThreadFlag('locked'));
        this.bindAsyncCommand(this.refs.loadOlder, 'click', () => this.loadOlderMessages());
        this.bindListener(this.refs.messageList, 'click', (event) => this.handleMessageListClick(event));
        this.bindListener(this.documentObject, 'pointerdown', this.boundQuotePreviewCancel, true);
        this.bindListener(this.documentObject, 'mousedown', this.boundQuotePreviewCancel, true);
        this.bindListener(this.documentObject, 'click', this.boundQuotePreviewCancel, true);
        this.messageInteractionController.start(this.refs.messageList);

        this.unsubscribeStore = this.store.subscribe(() => this.render());
        this.render();
    }

    stop() {
        this.privacyRetryButton?.remove();
        this.privacyRetryButton = null;
        this.selectionOwner = Object.freeze({});
        const failures = [];
        const run = (dispose, onSuccess = null) => {
            try {
                dispose?.();
                onSuccess?.();
                return true;
            } catch (error) {
                failures.push(error);
                return false;
            }
        };
        if (this.unsubscribeStore) {
            run(this.unsubscribeStore, () => {
                this.unsubscribeStore = null;
            });
        }
        if (this.reactionsController) {
            run(() => this.reactionsController.destroy?.(), () => {
                this.reactionsController = null;
            });
        }
        if (this.emojiPickerController) {
            run(() => this.emojiPickerController.destroy?.(), () => {
                this.emojiPickerController = null;
            });
        }
        this.activeEmojiEditor = null;
        const failedListenerDisposers = [];
        while (this.listenerDisposers.length > 0) {
            const dispose = this.listenerDisposers.pop();
            if (!run(dispose)) {
                failedListenerDisposers.unshift(dispose);
            }
        }
        this.listenerDisposers.push(...failedListenerDisposers);
        const failedOwnedNodes = [];
        for (const node of this.ownedNodes.splice(0)) {
            if (!run(() => node.parentNode?.removeChild?.(node))) {
                failedOwnedNodes.push(node);
            }
        }
        this.ownedNodes.push(...failedOwnedNodes);
        const quoteBar = this.documentObject.getElementById('forumQuotePreviewBar');
        run(() => quoteBar?.parentNode?.removeChild?.(quoteBar));
        run(() => this.messageInteractionController.stop());
        if (failures.length > 0) {
            throw new AggregateError(failures, '[ForumView] Listener teardown failed');
        }
    }

    hydrateAuthenticatedImagesWithin(rootElement) {
        if (!rootElement) {
            return;
        }
        const chatUI = this.getChatUI();
        if (chatUI && typeof chatUI.loadAuthenticatedImagesWithin === 'function') {
            void chatUI.loadAuthenticatedImagesWithin(rootElement);
        }
    }

    cleanupEmbedsWithin(rootElement) {
        if (!rootElement) {
            return;
        }
        const embedController = this.getChatUI()?.embedController;
        if (!embedController || typeof embedController.cleanupEmbed !== 'function') {
            return;
        }
        rootElement.querySelectorAll('.link-preview-embed').forEach((element) => {
            embedController.cleanupEmbed(element);
        });
    }

    initializeEditors() {
        this.threadEditor = this.createForumEditor({
            selector: '#forumThreadMessage',
            placeholder: 'First post',
            submitForm: this.refs.threadForm
        });
        this.replyEditor = this.createForumEditor({
            selector: '#forumReplyMessage',
            placeholder: 'Reply',
            submitForm: this.refs.replyForm
        });
    }

    initializeReactionsController() {
        const gateway = {
            addReaction: async ({ roomId, messageId, reaction } = {}) => {
                await this.commands.addForumReaction({ roomId, messageId, reaction });
            },
            removeReaction: async ({ roomId, messageId, reaction } = {}) => {
                await this.commands.removeForumReaction({ roomId, messageId, reaction });
            }
        };

        const chatUI = this.getChatUI();
        this.reactionsController = new this.ReactionsControllerClass(gateway, null, {
            getChatUI: this.getChatUI,
            getCurrentRoomId: () => this.currentRoomId,
            getAuthenticatedAssetPath: () => chatUI.getAuthenticatedAssetPath(),
            getMessageListElement: () => this.refs.messageList,
            getAppLogger: () => chatUI.getAppLogger(),
            documentObject: this.documentObject,
            handleAggregatedReactionChips: false
        });
        if (Array.isArray(chatUI.customEmojiCatalog)) {
            this.reactionsController.setCustomEmojiCatalog(chatUI.customEmojiCatalog);
        }
    }

    createForumEditor({ selector, placeholder, submitForm }) {
        const container = this.documentObject.querySelector(selector);
        if (!container) {
            throw new Error(`[ForumView] ${selector} is required`);
        }
        const [editor] = InputController.createSpeakeasyOverTypeEditor({
            selector,
            placeholder,
            minHeight: '96px',
            maxHeight: '260px',
            documentObject: this.documentObject,
            getOverType: this.getOverType,
            getToolbarButtons: this.getToolbarButtons,
            getSyntaxHighlighter: this.getSyntaxHighlighter,
            onChange: () => {},
            onKeydown: (event) => {
                if (event?.isComposing === true || event?.keyCode === 229) {
                    return false;
                }
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault();
                    submitForm?.requestSubmit();
                    return true;
                }
                return false;
            }
        });
        if (!editor || !editor.textarea) {
            throw new Error(`[ForumView] ${selector} did not initialize an editable textarea`);
        }
        return editor;
    }

    initializeForumToolbar() {
        this.injectForumEditorToolbar({
            editor: this.threadEditor,
            editorContainer: this.refs.threadMessage,
            fileInput: this.refs.threadFiles,
            name: 'thread'
        });
        this.injectForumEditorToolbar({
            editor: this.replyEditor,
            editorContainer: this.refs.replyMessage,
            fileInput: this.refs.replyFiles,
            name: 'reply'
        });
    }

    injectForumEditorToolbar({ editor, editorContainer, fileInput, name }) {
        if (!editor?.textarea) {
            throw new Error(`[ForumView] ${name} forum toolbar requires an editor textarea`);
        }
        if (!editorContainer || typeof editorContainer.querySelector !== 'function') {
            throw new Error(`[ForumView] ${name} forum toolbar requires an editor container`);
        }
        if (!fileInput || typeof fileInput.showPicker !== 'function') {
            throw new Error(`[ForumView] ${name} forum toolbar requires a file input`);
        }

        const toolbar = editorContainer.querySelector('.overtype-toolbar');
        if (!toolbar) {
            throw new Error(`[ForumView] ${name} forum editor toolbar is required`);
        }

        const icons = InputController._getPixelToolbarIcons();
        const emojiButton = this.createForumToolbarButton({
            id: `forum${name === 'thread' ? 'Thread' : 'Reply'}Emoji`,
            title: 'Add emoji',
            icon: icons.emoji
        });
        this.bindListener(emojiButton, 'click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            this.activeEmojiEditor = editor;
            this.toggleForumEmojiPicker(emojiButton).catch((error) => {
                console.error('[ForumView] Failed to open forum emoji picker', error);
                this.setStatus(error?.message || 'Failed to open emoji picker.', 'error');
            });
        });

        const spacer = this.documentObject.createElement('div');
        spacer.className = 'forum-toolbar-spacer';
        spacer.style.flex = '1';

        const attachmentButton = this.createForumToolbarButton({
            id: `forum${name === 'thread' ? 'Thread' : 'Reply'}Attach`,
            title: 'Attach file',
            icon: icons.attachment
        });
        this.bindListener(attachmentButton, 'click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            try {
                this.openForumFilePicker(fileInput, name);
            } catch (error) {
                console.error(`[ForumView] Failed to open ${name} forum file picker`, error);
                this.setStatus(error?.message || 'Failed to open file picker.', 'error');
            }
        });
        this.ownedNodes.push(emojiButton, spacer, attachmentButton);

        toolbar.appendChild(emojiButton);
        toolbar.appendChild(spacer);
        toolbar.appendChild(attachmentButton);
    }

    async toggleForumEmojiPicker(emojiButton) {
        this.getForumEmojiPickerController().toggle(emojiButton);
        await this.refreshCustomEmojiCatalog();
    }

    async refreshCustomEmojiCatalogForRendering() {
        await this.refreshCustomEmojiCatalog();
    }

    async refreshCustomEmojiCatalog({ force = false } = {}) {
        const chatUI = this.getChatUI();
        if (!chatUI || typeof chatUI !== 'object') {
            throw new Error('[ForumView] ChatUI dependency is required for custom emoji refresh');
        }
        if (typeof chatUI.requestCustomEmojiCatalogRefresh !== 'function') {
            throw new Error('[ForumView] ChatUI requestCustomEmojiCatalogRefresh is required');
        }
        await chatUI.requestCustomEmojiCatalogRefresh({ force });
        if (Array.isArray(chatUI.customEmojiCatalog)) {
            this.reactionsController?.setCustomEmojiCatalog?.(chatUI.customEmojiCatalog);
        }
        this.hydrateRenderedCustomEmojiTokens();
    }

    hydrateRenderedCustomEmojiTokens() {
        if (!this.refs.messageList) {
            return;
        }
        this.messageRenderer.hydrateCustomEmojiTokens(this.refs.messageList);
        this.hydrateAuthenticatedImagesWithin(this.refs.messageList);
    }

    createForumToolbarButton({ id, title, icon }) {
        const button = this.documentObject.createElement('button');
        button.id = id;
        button.type = 'button';
        button.className = 'overtype-toolbar-button forum-toolbar-button';
        button.title = title;
        button.setAttribute('aria-label', title);
        button.innerHTML = icon;
        return button;
    }

    initializeForumFileInputs() {
        if (!this.refs.threadFiles || !this.refs.replyFiles) {
            throw new Error('[ForumView] forum thread and reply file inputs are required');
        }
        this.prepareForumFileInput(this.refs.threadFiles, 'thread');
        this.prepareForumFileInput(this.refs.replyFiles, 'reply');
        this.bindListener(this.refs.threadFiles, 'change', () => {
            try {
                this.setSelectedForumFiles('thread', getFileList(this.refs.threadFiles));
            } catch (error) {
                this.setStatus(error.message, 'error');
            }
        });
        this.bindListener(this.refs.replyFiles, 'change', () => {
            try {
                this.setSelectedForumFiles('reply', getFileList(this.refs.replyFiles));
            } catch (error) {
                this.setStatus(error.message, 'error');
            }
        });
        this.bindForumFileDrop(this.refs.threadForm, 'thread');
        this.bindForumFileDrop(this.refs.replyForm, 'reply');
        this.renderSelectedFiles('thread');
        this.renderSelectedFiles('reply');
    }

    bindForumFileDrop(form, name) {
        this.bindListener(form, 'dragover', (event) => {
            if (!event.dataTransfer?.types?.includes('Files')) {
                return;
            }
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
        });
        this.bindListener(form, 'drop', (event) => {
            if (!event.dataTransfer?.types?.includes('Files')) {
                return;
            }
            event.preventDefault();
            this.addForumFiles(name, event.dataTransfer.files);
        });
    }

    addForumFiles(name, files) {
        try {
            this.setSelectedForumFiles(name, [...this.getSelectedFiles(name), ...Array.from(files)]);
        } catch (error) {
            this.setStatus(error.message, 'error');
        }
    }

    prepareForumFileInput(input, name) {
        if (!input || input.type !== 'file') {
            throw new Error(`[ForumView] ${name} forum file picker requires an input[type=file]`);
        }
        if (typeof input.showPicker !== 'function') {
            throw new Error(`[ForumView] ${name} forum file picker requires HTMLInputElement.showPicker`);
        }
        input.classList.add('forum-file-input');
        input.tabIndex = -1;
        input.setAttribute('aria-hidden', 'true');
        if (input.parentNode !== this.documentObject.body) {
            this.documentObject.body.appendChild(input);
        }
    }

    openForumFilePicker(input, name) {
        if (!input?.isConnected || input.type !== 'file') {
            throw new Error(`[ForumView] ${name} forum file picker input is not connected`);
        }
        if (typeof input.showPicker !== 'function') {
            throw new Error(`[ForumView] ${name} forum file picker requires HTMLInputElement.showPicker`);
        }
        input.showPicker();
    }

    getForumEmojiPickerController() {
        if (this.emojiPickerController) {
            return this.emojiPickerController;
        }
        this.emojiPickerController = new EmojiPickerController({
            documentObject: this.documentObject,
            getViewportSize: this.getViewportSize,
            getCustomEmojiCatalog: () => this.getCustomEmojiCatalogForPicker(),
            getCustomEmojiCatalogStatus: () => this.getChatUI().customEmojiCatalogStatus,
            retryCustomEmojiCatalog: () => this.getChatUI().requestCustomEmojiCatalogRefresh({ force: true }),
            subscribeCustomEmojiCatalog: listener => this.getChatUI().subscribeCustomEmojiCatalog(listener),
            hydrateAuthenticatedImagesWithin: (rootElement) => this.hydrateAuthenticatedImagesWithin(rootElement),
            onInsert: (value) => this.insertTextIntoActiveEmojiEditor(value)
        });
        return this.emojiPickerController;
    }

    getCustomEmojiCatalogForPicker() {
        const chatUI = this.getChatUI();
        if (!chatUI || typeof chatUI !== 'object') {
            throw new Error('[ForumView] ChatUI dependency is required for custom emoji catalog');
        }
        if (!Array.isArray(chatUI.customEmojiCatalog)) {
            throw new Error('[ForumView] ChatUI customEmojiCatalog must be an array');
        }
        if (typeof chatUI.getAuthenticatedAssetPath !== 'function') {
            throw new Error('[ForumView] ChatUI getAuthenticatedAssetPath is required for custom emoji catalog');
        }
        const helper = chatUI.getAuthenticatedAssetPath();
        if (!helper || typeof helper.normalizeCustomEmojiAssetPath !== 'function') {
            throw new Error('[ForumView] AuthenticatedAssetPath.normalizeCustomEmojiAssetPath is required');
        }

        return chatUI.customEmojiCatalog
            .filter(emoji => emoji.retired === false)
            .map((emoji) => {
                const shortcode = String(emoji?.shortcode || '').trim().toLowerCase();
                const contentUrl = helper.normalizeCustomEmojiAssetPath(emoji?.contentUrl);
                if (!contentUrl) {
                    return null;
                }
                return { shortcode, contentUrl, retired: false };
            })
            .filter(Boolean);
    }

    insertTextIntoActiveEmojiEditor(value) {
        if (!this.activeEmojiEditor?.textarea?.isConnected) {
            throw new Error('[ForumView] Forum emoji insertion requires an active editor textarea');
        }
        this.insertTextIntoEditor(this.activeEmojiEditor, value);
    }

    insertTextIntoEditor(editor, value) {
        const textarea = editor?.textarea;
        if (!textarea?.isConnected) {
            throw new Error('[ForumView] Cannot insert text into a detached forum editor');
        }
        const text = String(value || '');
        if (!text) {
            throw new Error('[ForumView] Forum editor insertion requires text');
        }
        const start = textarea.selectionStart || 0;
        const end = textarea.selectionEnd || start;
        const commandDocument = textarea.ownerDocument || this.documentObject;
        textarea.focus();
        textarea.setSelectionRange(start, end);
        commandDocument.execCommand('insertText', false, text);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        textarea.focus();
    }

    getSelectedFiles(name) {
        return name === 'thread' ? this.selectedThreadFiles : this.selectedReplyFiles;
    }

    getFilePreviewContainer(name) {
        return name === 'thread' ? this.refs.threadFilePreview : this.refs.replyFilePreview;
    }

    getFileInput(name) {
        return name === 'thread' ? this.refs.threadFiles : this.refs.replyFiles;
    }

    assertForumFilesWithinCurrentLimit(files) {
        const maxFileSize = this.getRoomState()?.maxFileSize;
        const validated = [];
        for (const file of Array.from(files || [])) {
            assertFileWithinUploadLimit({
                file,
                maxFileSize,
                label: file?.name || 'Forum attachment'
            });
            validated.push(file);
        }
        return validated;
    }

    assertForumMessageWithinCurrentLimit(roomId, message) {
        const limit = this.getState()?.conversations?.byId?.[roomId]?.chatPolicy?.maxMessageLength ?? FORUM_WRITE_LIMITS.messageCharacters;
        if (message.length > limit) {
            throw new Error(`This message is ${message.length.toLocaleString('en-US')} characters. Messages can be up to ${limit.toLocaleString('en-US')} characters. Shorten it or attach it as a file.`);
        }
    }

    setSelectedForumFiles(name, files) {
        const validatedFiles = this.assertForumFilesWithinCurrentLimit(files);
        if (name === 'thread') {
            this.selectedThreadFiles = validatedFiles;
        } else {
            this.selectedReplyFiles = validatedFiles;
        }
        const input = this.getFileInput(name);
        if (input) {
            input.value = '';
        }
        this.renderSelectedFiles(name);
    }

    removeSelectedForumFile(name, index) {
        const files = this.getSelectedFiles(name);
        if (!Number.isInteger(index) || index < 0 || index >= files.length) {
            throw new Error(`[ForumView] Cannot remove missing ${name} attachment preview`);
        }
        this.setSelectedForumFiles(name, files.filter((_, fileIndex) => fileIndex !== index));
    }

    renderSelectedFiles(name) {
        const previewContainer = this.getFilePreviewContainer(name);
        if (!previewContainer) {
            return;
        }
        clearElement(previewContainer);
        const files = this.getSelectedFiles(name);
        previewContainer.hidden = files.length === 0;
        if (files.length === 0) {
            return;
        }

        const fragment = this.documentObject.createDocumentFragment();
        files.forEach((file, index) => {
            const item = this.documentObject.createElement('div');
            item.className = 'forum-file-preview-item';
            const fileName = this.documentObject.createElement('span');
            fileName.className = 'forum-file-preview-name';
            fileName.textContent = file.name || 'Attachment';
            item.appendChild(fileName);
            const meta = this.documentObject.createElement('span');
            meta.className = 'forum-file-preview-meta';
            meta.textContent = this.formatFileSize(file.size);
            item.appendChild(meta);
            const removeButton = this.documentObject.createElement('button');
            removeButton.type = 'button';
            removeButton.className = 'forum-file-preview-remove';
            removeButton.textContent = 'Remove';
            removeButton.setAttribute('aria-label', `Remove ${file.name || 'attachment'}`);
            removeButton.addEventListener('click', () => this.removeSelectedForumFile(name, index));
            item.appendChild(removeButton);
            fragment.appendChild(item);
        });
        previewContainer.appendChild(fragment);
    }

    formatFileSize(size) {
        const bytes = Number(size);
        if (!Number.isFinite(bytes) || bytes <= 0) {
            return '0 B';
        }
        if (bytes < 1024) {
            return `${bytes} B`;
        }
        if (bytes < 1024 * 1024) {
            return `${(bytes / 1024).toFixed(1)} KB`;
        }
        return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    }

    clearForumFileSelection(input, previewContainer) {
        if (!input) {
            return;
        }
        input.value = '';
        if (input === this.refs.threadFiles || previewContainer === this.refs.threadFilePreview) {
            this.setSelectedForumFiles('thread', []);
        } else if (input === this.refs.replyFiles || previewContainer === this.refs.replyFilePreview) {
            this.setSelectedForumFiles('reply', []);
        }
    }

    getEditorText(editor) {
        if (editor?.textarea?.isConnected) {
            return normalizeText(editor.textarea.value);
        }
        if (editor && typeof editor.getValue === 'function') {
            return normalizeText(editor.getValue());
        }
        return null;
    }

    clearEditor(editor) {
        if (editor && typeof editor.setValue === 'function') {
            editor.setValue('');
            return;
        }
        if (editor?.textarea) {
            editor.textarea.value = '';
            editor.textarea.dispatchEvent(new Event('input', { bubbles: true }));
        }
    }

    discardAccountComposerDrafts() {
        this.clearEditor(this.threadEditor);
        this.clearEditor(this.replyEditor);
        this.clearForumFileSelection(this.refs.threadFiles, this.refs.threadFilePreview);
        this.clearForumFileSelection(this.refs.replyFiles, this.refs.replyFilePreview);
        for (const field of [this.refs.boardName, this.refs.threadTitle, this.refs.pollQuestion, this.refs.pollOptions]) field.value = '';
        this.clearReplyQuote();
        this.setStatus('');
    }

    createReplyQuote(message) {
        const id = normalizeId(message?.messageId);
        const roomId = normalizeId(message?.roomId);
        const userId = normalizeId(message?.authorId);
        const userDisplayName = normalizeText(message?.authorDisplayName);
        if (!id || !roomId || !userId || !userDisplayName) {
            throw new Error('[ForumView] Reply target is missing canonical messageId, roomId, authorId, or authorDisplayName');
        }
        return {
            id,
            roomId,
            userId,
            text: String(message?.content ?? ''),
            userDisplayName
        };
    }

    clearReplyQuote() {
        this.replyQuote = null;
        this.renderQuotePreview();
    }

    focusReplyEditor() {
        const textarea = this.replyEditor?.textarea;
        if (!textarea) {
            return;
        }
        try {
            textarea.focus({ preventScroll: true });
        } catch (_) {
            textarea.focus();
        }
    }

    canReplyToCurrentThread(thread = this.getCurrentThread()) {
        return Boolean(thread && thread.locked !== true && this.getState()?.conversations?.byId?.[this.currentRoomId]?.chatPolicy?.allowReplies !== false);
    }

    setForumMessageReplyControlsEnabled(element, enabled) {
        if (!element) {
            return;
        }
        const replyButtons = element.querySelectorAll('.reply-btn');
        replyButtons.forEach((button) => {
            button.disabled = !enabled;
            button.hidden = !enabled;
            button.setAttribute('aria-hidden', enabled ? 'false' : 'true');
            if (enabled) {
                button.title = 'Reply';
                button.setAttribute('aria-label', 'Reply');
                button.removeAttribute('tabindex');
            } else {
                button.title = 'Replies are unavailable in this room or thread';
                button.setAttribute('aria-label', 'Replies are unavailable in this room or thread');
                button.tabIndex = -1;
            }
        });
    }

    renderForumMessageRow(message, previousRow) {
        const signatures = getForumMessageRowSignatures(message);
        const rendererMessage = adaptForumMessageForRenderer(message);
        if (previousRow && previousRow.signatures.body === signatures.body) {
            const reactionsChanged = previousRow.signatures.reactions !== signatures.reactions;
            if (reactionsChanged) {
                this.messageRenderer.updateMessageReactions(previousRow.element, rendererMessage);
            }
            const linkPreviewsChanged = previousRow.signatures.linkPreviews !== signatures.linkPreviews;
            if (linkPreviewsChanged) {
                this.messageRenderer.updateMessageLinkPreviews(previousRow.element, rendererMessage);
            }
            return { element: previousRow.element, signatures, hydrateImages: reactionsChanged || linkPreviewsChanged };
        }
        if (previousRow) {
            this.cleanupEmbedsWithin(previousRow.element);
            previousRow.element.remove();
        }
        const element = this.messageRenderer.createMessageElement(rendererMessage);
        element.dataset.roomId = normalizeId(message?.roomId) || '';
        element.dataset.forumThreadId = normalizeId(message?.threadId) || '';
        element.dataset.renderOwner = 'client-v2-forum-view';
        return { element, signatures, hydrateImages: true };
    }

    applyForumMessageControls(element, { canReply, allowReactions }) {
        this.setForumMessageReplyControlsEnabled(element, canReply);
        for (const button of element.querySelectorAll('.add-reaction-btn')) {
            button.hidden = !allowReactions;
        }
        for (const reaction of element.querySelectorAll('.reaction')) {
            const disabled = !allowReactions && !reaction.classList.contains('user-reacted');
            reaction.disabled = disabled;
            if (disabled) {
                reaction.setAttribute('aria-disabled', 'true');
            } else {
                reaction.removeAttribute('aria-disabled');
            }
        }
    }

    getActiveReplyQuote() {
        if (!this.replyQuote) {
            return null;
        }
        if (normalizeId(this.replyQuote.roomId) !== normalizeId(this.currentRoomId)) {
            return null;
        }
        const message = this.getThreadMessages().find((row) => normalizeId(row?.messageId) === normalizeId(this.replyQuote.id)) || null;
        if (!message) {
            return null;
        }
        return this.replyQuote;
    }

    renderQuotePreview() {
        let bar = this.documentObject.getElementById('forumQuotePreviewBar');
        const quote = this.replyQuote;
        if (!quote) {
            if (bar) {
                bar.style.display = 'none';
                clearElement(bar);
            }
            return;
        }

        const editorContainer = this.refs.replyMessage || this.documentObject.getElementById('forumReplyMessage');
        if (!editorContainer?.parentNode) {
            return;
        }
        if (!bar) {
            bar = this.documentObject.createElement('div');
            bar.id = 'forumQuotePreviewBar';
            bar.className = 'quote-preview-bar';
            bar.tabIndex = 0;
            bar.setAttribute('role', 'button');
            bar.setAttribute('aria-label', 'Cancel reply');
            this.bindListener(bar, 'pointerdown', this.boundQuotePreviewCancel, true);
            this.bindListener(bar, 'mousedown', this.boundQuotePreviewCancel, true);
            this.bindListener(bar, 'click', this.boundQuotePreviewCancel, true);
            this.bindListener(bar, 'keydown', this.boundQuotePreviewKeydown);
            editorContainer.parentNode.insertBefore(bar, editorContainer);
        }

        const truncated = quote.text.length > 100 ? `${quote.text.slice(0, 97)}...` : quote.text;
        clearElement(bar);
        bar.dataset.quoteMessageId = quote.id;
        bar.dataset.quoteRoomId = quote.roomId;
        const label = this.documentObject.createElement('span');
        label.className = 'quote-preview-label';
        label.textContent = `Replying to ${quote.userDisplayName}`;
        bar.appendChild(label);
        const preview = this.documentObject.createElement('span');
        preview.className = 'quote-preview-text';
        preview.textContent = truncated || '(no content)';
        bar.appendChild(preview);
        const closeButton = this.documentObject.createElement('button');
        closeButton.className = 'quote-preview-close';
        closeButton.type = 'button';
        closeButton.title = 'Cancel reply';
        closeButton.setAttribute('aria-label', 'Cancel reply');
        closeButton.textContent = 'x';
        closeButton.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            this.clearReplyQuote();
            this.focusReplyEditor();
        });
        bar.appendChild(closeButton);
        bar.style.display = 'flex';
    }

    startReplyToMessage(messageId) {
        const normalizedMessageId = normalizeId(messageId);
        if (!normalizedMessageId) {
            throw new Error('[ForumView] reply quote requires messageId');
        }
        const thread = this.getCurrentThread();
        if (!this.canReplyToCurrentThread(thread)) {
            this.clearReplyQuote();
            throw new Error('[ForumView] reply quote requires an unlocked selected forum thread');
        }
        const message = this.getThreadMessages().find((row) => normalizeId(row?.messageId) === normalizedMessageId) || null;
        if (!message) {
            this.clearReplyQuote();
            throw new Error('[ForumView] Reply target is not in the selected forum thread');
        }
        this.replyQuote = this.createReplyQuote(message);
        this.renderQuotePreview();
        this.focusReplyEditor();
        return this.replyQuote;
    }

    getState() {
        return this.store.getState();
    }

    getRoomState() {
        return this.currentRoomId
            ? this.getState()?.forums?.byRoomId?.[this.currentRoomId] || null
            : null;
    }

    getCurrentBoard(roomState = this.getRoomState()) {
        return roomState?.boardsById?.[this.currentBoardId] || null;
    }

    getCurrentThread(roomState = this.getRoomState()) {
        if (!roomState || !this.currentBoardId || !this.currentThreadId) {
            return null;
        }
        return roomState.threadsByBoardId?.[this.currentBoardId]?.[this.currentThreadId] || null;
    }

    bindListener(element, eventName, handler, options = undefined) {
        if (!element || typeof element.addEventListener !== 'function') {
            return;
        }
        element.addEventListener(eventName, handler, options);
        this.listenerDisposers.push(() => element.removeEventListener(eventName, handler, options));
    }

    bindAsyncCommand(element, eventName, handler) {
        this.bindListener(element, eventName, (event) => {
            Promise.resolve(handler(event)).catch((error) => {
                this.setStatus(error?.message || 'Forum action failed.', 'error');
            });
        });
    }

    handleQuotePreviewCancel(event) {
        const target = event.target && typeof event.target.closest === 'function' ? event.target : null;
        if (!target) return;
        const bar = this.documentObject.getElementById('forumQuotePreviewBar');
        const cancelTarget = target.closest('#forumQuotePreviewBar');
        if (!bar || cancelTarget !== bar) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        this.clearReplyQuote();
        this.focusReplyEditor();
    }

    handleQuotePreviewKeydown(event) {
        if (!['Escape', 'Enter', ' '].includes(event.key)) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        this.clearReplyQuote();
        this.focusReplyEditor();
    }

    setStatus(message = '', state = 'info') {
        this.statusMessage = String(message || '').trim();
        this.statusState = state;
        this.renderStatus();
    }

    renderStatus() {
        if (!this.refs.status) return;
        const scopeCurrent = !this.pendingComposerScope || this.isOperationScopeCurrent(this.pendingComposerScope);
        const refusal = scopeCurrent ? this.getState().forums.admissionByRoomId?.[this.currentRoomId] : null;
        let message = this.statusMessage ?? '';
        let state = this.statusState ?? 'info';
        if (this.pendingComposerScope && scopeCurrent) message = 'Opening forum…';
        else if (scopeCurrent && this.classificationRefusedForCurrentRoom()) {
            const privacyMessage = describeConversationRefusal(refusal ?? { outcome: 'refused',
                code: this.getRoomState() ? ROOM_CLASSIFICATION_REFUSED_CODE : ROOM_CLASSIFICATION_UNAVAILABLE_CODE }).text;
            message = [...new Set([message, privacyMessage].filter(Boolean))].join(' ');
            state = 'error';
        }
        message = [message, scopeCurrent ? this.roomPrivacyNotice() : ''].filter(Boolean).join(' ');
        this.privacyRetryButton?.remove();
        this.privacyRetryButton = null;
        this.refs.status.textContent = message;
        this.refs.status.dataset.state = message ? state : '';
        const repairFailed = Boolean(this.getState().forums.privacy?.cause);
        if (this.pendingComposerScope || (refusal?.code !== ROOM_CLASSIFICATION_UNAVAILABLE_CODE && !repairFailed)) return;
        const button = this.documentObject.createElement('button');
        button.type = 'button';
        button.textContent = 'Retry';
        button.addEventListener('click', () => {
            button.disabled = true;
            const scope = this.captureOperationScope('retryRoomPrivacy');
            return this.openForumRoom({ roomId: scope.roomId, roomName: this.currentRoomName, retryRoomPrivacy: true }).catch(error => {
                if (this.isOperationScopeCurrent(scope)) this.setStatus(error.message, 'error');
            });
        });
        this.refs.status.append(button);
        this.privacyRetryButton = button;
    }

    getThreadMessages() {
        if (!this.currentRoomId || !this.currentThreadId) {
            return [];
        }
        const rows = this.getRoomState()?.messagesByThreadId?.[this.currentThreadId] || [];
        return sortMessages(rows);
    }

    activateForumSubtab() {
        const forumButton = this.documentObject.querySelector('.subtab-button[data-subtab="forum"]');
        const forumSubtab = this.documentObject.getElementById('forumSubtab');
        if (!forumButton || !forumSubtab) {
            throw new Error('[ForumView] forum subtab controls are required');
        }
        this.documentObject.querySelectorAll('.subtab-button').forEach((button) => {
            button.classList.toggle('active', button === forumButton);
        });
        this.documentObject.querySelectorAll('.subtab-content').forEach((content) => {
            content.classList.toggle('active', content === forumSubtab);
        });
        const chatMainHeader = this.documentObject.getElementById('chatMainHeader');
        if (chatMainHeader) {
            chatMainHeader.dataset.activeSubtab = 'forum';
        }
    }

    // the sole writer of the selection triple, so every selection change
    // bumps the generation that in-flight async operations are checked against.
    setSelection({ roomId = this.currentRoomId, boardId = this.currentBoardId, threadId = this.currentThreadId } = {}) {
        const nextRoomId = normalizeId(roomId);
        const nextBoardId = normalizeId(boardId);
        const nextThreadId = normalizeId(threadId);
        if (nextRoomId !== this.currentRoomId || nextThreadId !== this.currentThreadId) {
            this.selectionOwner = Object.freeze({});
        }
        this.currentRoomId = nextRoomId;
        this.currentBoardId = nextBoardId;
        this.currentThreadId = nextThreadId;
    }

    captureOperationScope(operation) {
        const state = this.getState();
        return Object.freeze({
            operation,
            owner: this.selectionOwner,
            remoteGeneration: state.bootstrap?.remoteResetCount,
            profileId: state.serverProfiles?.activeProfileId,
            userId: state.session?.currentUser?.id,
            roomId: this.currentRoomId,
            boardId: this.currentBoardId,
            threadId: this.currentThreadId
        });
    }

    ownsComposerSubmission(scope) {
        const state = this.getState();
        return scope.owner === this.selectionOwner
            && scope.profileId === state.serverProfiles?.activeProfileId && scope.userId === state.session?.currentUser?.id;
    }

    isOperationScopeCurrent(scope) {
        if (this.ownsComposerSubmission(scope) && scope.remoteGeneration === this.getState().bootstrap?.remoteResetCount) {
            return true;
        }
        console.debug('[ForumView] Abandoned a forum operation whose selection changed while it was in flight', {
            operation: scope.operation,
            roomId: scope.roomId,
            boardId: scope.boardId,
            threadId: scope.threadId
        });
        return false;
    }

    async openForumRoom(detail) {
        const roomId = normalizeId(detail.roomId);
        if (!roomId) {
            throw new Error('[ForumView] forum room open requires roomId');
        }

        this.activateForumSubtab();
        this.currentRoomName = normalizeText(detail.roomName) || 'Forum';
        this.setSelection({ roomId, threadId: null });
        const scope = this.captureOperationScope('openForumRoom');
        this.pendingComposerScope = scope;
        this.renderComposerAvailability();
        this.clearReplyQuote();
        try {
            await this.refreshCustomEmojiCatalogForRendering();
            if (!this.isOperationScopeCurrent(scope)) return;
            this.render();
            const snapshot = await this.commands.getForumSnapshot({ roomId: scope.roomId, retryRoomPrivacy: detail.retryRoomPrivacy === true });
            if (!this.isOperationScopeCurrent(scope)) return;
            if (snapshot?.outcome === 'refused') return snapshot;
            const unread = await this.commands.getForumUnreadCounts({ roomId: scope.roomId });
            if (!this.isOperationScopeCurrent(scope)) return;
            if (unread?.outcome === 'refused') return unread;
            Promise.resolve().then(() => {
                if (this.isOperationScopeCurrent(scope)) return this.commands.getChatPermissions({ roomId: scope.roomId });
            }).catch((error) => {
                if (!this.isOperationScopeCurrent(scope)) return;
                const level = isExpectedPreconditionError(error) ? 'debug' : 'error';
                console[level]('[ForumView] Chat permission refresh failed', error);
            });
            const roomState = this.getRoomState();
            if (!this.currentBoardId || !roomState?.boardsById?.[this.currentBoardId]) {
                this.setSelection({ boardId: Array.isArray(roomState?.boardIds) ? roomState.boardIds[0] || null : null });
            }
        } finally {
            if (this.pendingComposerScope === scope) {
                this.pendingComposerScope = null;
                if (this.isOperationScopeCurrent(scope)) this.render();
            }
        }
    }

    async openThread(threadId) {
        const normalizedThreadId = normalizeId(threadId);
        if (!normalizedThreadId) {
            return;
        }
        this.setSelection({ threadId: normalizedThreadId });
        const scope = this.captureOperationScope('openThread');
        this.pendingComposerScope = scope;
        this.renderComposerAvailability();
        this.clearReplyQuote();
        try {
            await this.refreshCustomEmojiCatalogForRendering();
            if (!this.isOperationScopeCurrent(scope)) return;
            this.render();
            const snapshot = await this.commands.getForumThreadSnapshot({ roomId: scope.roomId, threadId: scope.threadId, limit: 50 });
            if (!this.isOperationScopeCurrent(scope)) return;
            if (snapshot?.outcome === 'refused') return snapshot;
            const newestMessageId = normalizeId(snapshot?.page?.newestMessageId);
            if (newestMessageId) {
                const read = await this.commands.markForumThreadRead({ roomId: scope.roomId, threadId: scope.threadId, lastReadMessageId: newestMessageId });
                if (!this.isOperationScopeCurrent(scope)) return;
                if (read?.outcome === 'refused') return read;
                if (scope.roomId) await this.commands.getForumUnreadCounts({ roomId: scope.roomId });
            }
        } finally {
            if (this.pendingComposerScope === scope) {
                this.pendingComposerScope = null;
                if (this.isOperationScopeCurrent(scope)) this.render();
            }
        }
    }

    ensureSelection(roomState) {
        if (!roomState) {
            return;
        }
        const boardId = !this.currentBoardId || !roomState.boardsById?.[this.currentBoardId]
            ? (Array.isArray(roomState.boardIds) ? roomState.boardIds[0] || null : null)
            : this.currentBoardId;
        const currentThreads = boardId ? roomState.threadsByBoardId?.[boardId] || {} : {};
        const threadId = this.currentThreadId && !currentThreads[this.currentThreadId]
            ? null
            : this.currentThreadId;
        this.setSelection({ boardId, threadId });
    }

    classificationRefusedForCurrentRoom() {
        if (!this.currentRoomId) return false;
        const directory = this.getState().directory;
        if (this.getState().forums.admissionByRoomId?.[this.currentRoomId]) return true;
        if (!this.getRoomState()) return true;
        return directory.classificationRefusedRooms.some(room => room.roomId === this.currentRoomId)
            || directory.rooms.some(room => room.roomId === this.currentRoomId && room.roomType !== 'forum');
    }

    roomPrivacyNotice() {
        const privacy = this.getState().forums.privacy;
        if (!privacy) return '';
        const rebuilt = privacy.rebuilt ? 'The saved room privacy record was rebuilt from encryption data on this device.' : '';
        const damaged = privacy.setAsideCount > 0 ? `${privacy.setAsideCount} unreadable room privacy or encryption record(s) were set aside. The originals are kept on this device.` : '';
        const recovery = privacy.state === 'incomplete-damaged'
            ? 'To resume posting, restore this device’s saved room privacy record or encryption data from a backup, then Retry. You can still read rooms or use another device.' : '';
        const repair = privacy.state === 'complete' && privacy.cause
            ? 'Some room privacy data could not be checked or saved yet. Posting uses readable data on this device. Retry to check and save again.' : '';
        return [rebuilt, damaged, recovery, repair].filter(Boolean).join(' ');
    }

    renderComposerAvailability() {
        if (this.pendingComposerScope && this.isOperationScopeCurrent(this.pendingComposerScope)) {
            if (!this.composersRetiredByClassification) this.pollDisplayBeforeClassification = this.refs.pollForm?.style.display;
            for (const name of ['boardForm', 'threadForm', 'replyForm', 'pollForm']) {
                if (this.refs[name]) this.refs[name].style.display = 'none';
            }
            this.composersRetiredByClassification = true;
            this.renderStatus();
            return;
        }
        if (this.classificationRefusedForCurrentRoom()) {
            if (!this.composersRetiredByClassification) this.pollDisplayBeforeClassification = this.refs.pollForm?.style.display;
            for (const name of ['boardForm', 'threadForm', 'replyForm', 'pollForm']) {
                if (this.refs[name]) this.refs[name].style.display = 'none';
            }
            this.renderStatus();
            this.composersRetiredByClassification = true;
            return;
        }
        for (const name of ['boardForm', 'threadForm']) {
            if (this.refs[name]) this.refs[name].style.display = '';
        }
        if (this.composersRetiredByClassification) {
            if (this.refs.pollForm) this.refs.pollForm.style.display = this.pollDisplayBeforeClassification;
            this.setStatus('');
            this.composersRetiredByClassification = false;
        }
        this.renderStatus();
    }

    render() {
        const permissions = this.getState()?.conversations?.byId?.[this.currentRoomId]?.chatPolicy;
        if (permissions?.allowReplies === false && this.replyQuote) this.clearReplyQuote();
        const roomState = this.getRoomState();
        this.ensureSelection(roomState);
        this.renderHeader(roomState);
        this.renderBoards(roomState);
        this.renderThreads(roomState);
        this.renderThreadDetail(roomState);
        this.renderComposerAvailability();
    }

    renderHeader(roomState) {
        if (this.refs.roomTitle) {
            this.refs.roomTitle.textContent = this.currentRoomName || 'Forum';
        }
        const unreadMessages = Number(roomState?.unreadMessages || 0);
        if (this.refs.unreadBadge) {
            this.refs.unreadBadge.textContent = String(unreadMessages);
            this.refs.unreadBadge.style.display = unreadMessages > 0 ? '' : 'none';
        }
    }

    renderBoards(roomState) {
        clearElement(this.refs.boardList);
        if (!this.refs.boardList) return;
        const boardIds = Array.isArray(roomState?.boardIds) ? roomState.boardIds : [];
        if (boardIds.length === 0) {
            this.refs.boardList.appendChild(createElement('div', 'no-channel-selected', 'No boards'));
            return;
        }
        for (const boardId of boardIds) {
            const board = roomState.boardsById?.[boardId];
            if (!board) continue;
            const row = createElement('button', `forum-board-row${boardId === this.currentBoardId ? ' active' : ''}`);
            row.type = 'button';
            row.dataset.boardId = boardId;
            row.appendChild(createElement('span', 'forum-board-name', board.name || 'Board'));
            row.addEventListener('click', () => {
                this.setSelection({ boardId, threadId: null });
                this.clearReplyQuote();
                this.render();
            });
            this.refs.boardList.appendChild(row);
        }
    }

    renderThreads(roomState) {
        clearElement(this.refs.threadList);
        if (!this.refs.threadList) return;
        const board = this.getCurrentBoard(roomState);
        if (this.refs.boardTitle) {
            this.refs.boardTitle.textContent = board?.name || 'Boards';
        }
        const threadIds = this.currentBoardId && Array.isArray(roomState?.threadIdsByBoardId?.[this.currentBoardId])
            ? roomState.threadIdsByBoardId[this.currentBoardId]
            : [];
        if (threadIds.length === 0) {
            this.refs.threadList.appendChild(createElement('div', 'no-channel-selected', 'No threads'));
            return;
        }
        for (const threadId of threadIds) {
            const thread = roomState.threadsByBoardId?.[this.currentBoardId]?.[threadId];
            if (!thread) continue;
            const row = createElement('button', `forum-thread-row${threadId === this.currentThreadId ? ' active' : ''}`);
            row.type = 'button';
            row.dataset.threadId = threadId;
            row.appendChild(createElement('span', 'forum-thread-title', thread.title || 'Thread'));
            const meta = createElement('span', 'forum-thread-meta');
            meta.textContent = `${Number(thread.replyCount || 0)} replies`;
            const badges = createElement('span', 'forum-thread-badges');
            if (thread.pinned === true) badges.appendChild(createElement('span', 'forum-thread-badge', 'Pinned'));
            if (thread.locked === true) badges.appendChild(createElement('span', 'forum-thread-badge', 'Locked'));
            meta.appendChild(badges);
            row.appendChild(meta);
            row.addEventListener('click', () => {
                this.openThread(threadId).catch((error) => {
                    const logFailure = isExpectedPreconditionError(error) ? console.debug : console.error;
                    logFailure('[ForumView] Failed to open thread', error);
                });
            });
            this.refs.threadList.appendChild(row);
        }
    }

    renderThreadDetail(roomState) {
        const thread = this.getCurrentThread(roomState);
        if (this.refs.threadTitleLabel) {
            this.refs.threadTitleLabel.textContent = thread?.title || 'Select a thread';
        }
        if (this.refs.threadMeta) {
            this.refs.threadMeta.textContent = thread
                ? `${Number(thread.replyCount || 0)} replies${thread.locked ? ' | locked' : ''}${thread.pinned ? ' | pinned' : ''}`
                : '';
        }
        if (this.refs.pinThread) {
            this.refs.pinThread.style.display = thread ? '' : 'none';
            this.refs.pinThread.textContent = thread?.pinned ? 'Unpin' : 'Pin';
        }
        if (this.refs.lockThread) {
            this.refs.lockThread.style.display = thread ? '' : 'none';
            this.refs.lockThread.textContent = thread?.locked ? 'Unlock' : 'Lock';
        }
        if (this.refs.replyForm) {
            this.refs.replyForm.style.display = thread && !thread.locked ? '' : 'none';
        }
        if (!thread || thread.locked) {
            this.clearReplyQuote();
        } else if (!this.getActiveReplyQuote()) {
            this.replyQuote = null;
            this.renderQuotePreview();
        } else {
            this.renderQuotePreview();
        }
        const list = this.refs.messageList;
        if (!list) {
            this.renderedThreadDetail = null;
            return;
        }
        const detailKey = JSON.stringify({
            roomId: normalizeId(this.currentRoomId),
            boardId: normalizeId(this.currentBoardId),
            threadId: normalizeId(this.currentThreadId),
            state: thread ? 'thread' : 'no-thread'
        });
        const previousRows = this.renderedThreadDetail?.key === detailKey ? this.renderedThreadDetail.rowsById : null;
        if (!thread) {
            if (!previousRows) {
                this.cleanupEmbedsWithin(list);
                clearElement(list);
                list.appendChild(createElement('div', 'no-channel-selected', 'Select a thread'));
                delete list.dataset.forumThreadId;
                this.renderedThreadDetail = { key: detailKey, rowsById: new Map() };
            }
            return;
        }
        const messages = this.getThreadMessages();
        if (this.refs.loadOlder) {
            const oldestId = normalizeId(messages[0]?.messageId);
            this.refs.loadOlder.style.display = oldestId ? '' : 'none';
        }
        if (!previousRows) {
            this.cleanupEmbedsWithin(list);
            clearElement(list);
        }
        const chatPolicy = this.getState()?.conversations?.byId?.[this.currentRoomId]?.chatPolicy;
        const controls = { canReply: this.canReplyToCurrentThread(thread), allowReactions: chatPolicy?.allowReactions !== false };
        const rowsById = new Map();
        let previousElement = null;
        for (const message of messages) {
            const messageId = normalizeId(message?.messageId);
            const row = this.renderForumMessageRow(message, previousRows?.get(messageId) || null);
            this.applyForumMessageControls(row.element, controls);
            placeAfter(list, row.element, previousElement);
            if (row.hydrateImages) {
                this.hydrateAuthenticatedImagesWithin(row.element);
            }
            rowsById.set(messageId, { element: row.element, signatures: row.signatures });
            previousElement = row.element;
        }
        for (const [messageId, row] of previousRows || []) {
            if (!rowsById.has(messageId)) {
                this.cleanupEmbedsWithin(row.element);
                row.element.remove();
            }
        }
        list.dataset.forumThreadId = normalizeId(this.currentThreadId) || '';
        this.renderedThreadDetail = { key: detailKey, rowsById };
    }

    async handleBoardSubmit(event) {
        event.preventDefault();
        if (this.classificationRefusedForCurrentRoom()) {
            this.renderComposerAvailability();
            return;
        }
        const name = normalizeText(this.refs.boardName?.value);
        const scope = this.captureOperationScope('handleBoardSubmit');
        if (!scope.roomId || !name) return;
        const result = await this.commands.createForumBoard({ roomId: scope.roomId, name });
        if (result?.outcome === 'refused') {
            if (!this.isOperationScopeCurrent(scope)) return;
            this.setStatus(describeConversationRefusal(result).text, 'error');
            return;
        }
        if (!this.isOperationScopeCurrent(scope)) {
            return;
        }
        this.refs.boardName.value = '';
        this.setStatus('');
    }

    async handleThreadSubmit(event) {
        event.preventDefault();
        if (this.classificationRefusedForCurrentRoom()) {
            this.renderComposerAvailability();
            return;
        }
        const title = normalizeText(this.refs.threadTitle?.value);
        const message = this.getEditorText(this.threadEditor);
        const scope = this.captureOperationScope('handleThreadSubmit');
        const files = [...this.selectedThreadFiles];
        this.assertForumFilesWithinCurrentLimit(files);
        if (!scope.boardId) {
            throw new Error('[ForumView] Thread creation requires a selected forum board');
        }
        if (!title) {
            throw new Error('[ForumView] Thread creation requires a title');
        }
        if (!message) {
            throw new Error('[ForumView] Thread creation requires message text');
        }
        this.assertForumMessageWithinCurrentLimit(scope.roomId, message);
        const result = await this.commands.createForumThread({
            roomId: scope.roomId,
            boardId: scope.boardId,
            title,
            message,
            metadata: {}
        });
        if (result?.outcome === 'refused') {
            if (!this.isOperationScopeCurrent(scope)) return;
            this.setStatus(describeConversationRefusal(result).text, 'error');
            return;
        }
        const threadId = normalizeId(result?.thread?.threadId);
        if (!threadId) {
            throw new Error('[ForumView] Thread creation response is missing thread.threadId');
        }
        const messageId = normalizeId(result?.rootMessage?.messageId);
        if (files.length > 0 && !messageId) {
            throw new Error('[ForumView] Thread creation response is missing rootMessage.messageId for attachments');
        }
        const upload = files.length > 0
            ? await this.uploadFilesForMessage(scope, messageId, files)
            : { unattachedFiles: [], error: null, refusal: null };
        if (upload.refusal) {
            this.clearPublishedSubmission(scope, 'thread', { title, message, files }, upload);
            if (!this.isOperationScopeCurrent(scope)) return;
            const names = upload.unattachedFiles.map(file => String(file?.name || 'Attachment')).join(', ');
            this.setStatus(`Your post was published, but these files were not attached: ${names}. The files and any new edits are kept.`, 'error');
            return;
        }
        const scopeCurrent = this.isOperationScopeCurrent(scope);
        if (this.composerHoldsSubmission(scope, 'thread', { title, message, files })) {
            this.refs.threadTitle.value = '';
            this.clearEditor(this.threadEditor);
            this.clearForumFileSelection(this.refs.threadFiles, this.refs.threadFilePreview);
        }
        if (scopeCurrent) {
            this.setStatus('');
            this.setSelection({ threadId });
            this.render();
        }
        this.assertForumAttachmentsComplete(upload);
    }

    async handleReplySubmit(event) {
        event.preventDefault();
        if (this.classificationRefusedForCurrentRoom()) {
            this.renderComposerAvailability();
            return;
        }
        const message = this.getEditorText(this.replyEditor);
        const scope = this.captureOperationScope('handleReplySubmit');
        const files = [...this.selectedReplyFiles];
        this.assertForumFilesWithinCurrentLimit(files);
        if (!scope.threadId) {
            throw new Error('[ForumView] Reply creation requires a selected forum thread');
        }
        if (!message) {
            throw new Error('[ForumView] Reply creation requires message text');
        }
        this.assertForumMessageWithinCurrentLimit(scope.roomId, message);
        const result = await this.commands.createForumReply({
            roomId: scope.roomId,
            threadId: scope.threadId,
            message,
            metadata: {},
            replyToId: this.getActiveReplyQuote()?.id || null
        });
        if (result?.outcome === 'refused') {
            if (!this.isOperationScopeCurrent(scope)) return;
            this.setStatus(describeConversationRefusal(result).text, 'error');
            return;
        }
        const messageId = normalizeId(result?.message?.messageId);
        if (files.length > 0 && !messageId) {
            throw new Error('[ForumView] Reply creation response is missing message.messageId for attachments');
        }
        const upload = files.length > 0
            ? await this.uploadFilesForMessage(scope, messageId, files)
            : { unattachedFiles: [], error: null, refusal: null };
        if (upload.refusal) {
            this.clearPublishedSubmission(scope, 'reply', { title: null, message, files }, upload);
            if (!this.isOperationScopeCurrent(scope)) return;
            const names = upload.unattachedFiles.map(file => String(file?.name || 'Attachment')).join(', ');
            this.setStatus(`Your post was published, but these files were not attached: ${names}. The files and any new edits are kept.`, 'error');
            return;
        }
        const scopeCurrent = this.isOperationScopeCurrent(scope);
        if (this.composerHoldsSubmission(scope, 'reply', { title: null, message, files })) {
            this.clearEditor(this.replyEditor);
            this.clearForumFileSelection(this.refs.replyFiles, this.refs.replyFilePreview);
            if (scopeCurrent) {
                this.clearReplyQuote();
            }
        }
        if (scopeCurrent) {
            this.setStatus('');
        }
        this.assertForumAttachmentsComplete(upload);
    }

    async handlePollSubmit(event) {
        event.preventDefault();
        if (this.classificationRefusedForCurrentRoom()) {
            this.renderComposerAvailability();
            return;
        }
        const question = normalizeText(this.refs.pollQuestion?.value);
        const options = String(this.refs.pollOptions?.value || '')
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
        const scope = this.captureOperationScope('handlePollSubmit');
        if (!scope.threadId || !question || options.length < 2) return;
        const result = await this.commands.createForumPollReply({
            roomId: scope.roomId,
            threadId: scope.threadId,
            question,
            options
        });
        if (result?.outcome === 'refused') {
            if (!this.isOperationScopeCurrent(scope)) return;
            this.setStatus(describeConversationRefusal(result).text, 'error');
            return;
        }
        if (!this.isOperationScopeCurrent(scope)) {
            return;
        }
        this.refs.pollQuestion.value = '';
        this.refs.pollOptions.value = '';
        this.setStatus('');
    }

    // the roomId comes from the captured scope, never from this.currentRoomId,
    // which may already point at a newer room by the time the upload runs.
    async uploadFilesForMessage(scope, messageId, files) {
        const normalizedRoomId = normalizeId(scope?.roomId);
        const normalizedMessageId = normalizeId(messageId);
        if (!normalizedRoomId || !normalizedMessageId) {
            throw new Error('[ForumView] Forum attachment upload requires roomId and messageId');
        }
        if (typeof this.commands.uploadFileAttachment !== 'function') {
            throw new Error('[ForumView] uploadFileAttachment command is required for forum attachments');
        }
        for (let index = 0; index < files.length; index += 1) {
            const file = files[index];
            try {
                const result = await this.commands.uploadFileAttachment({
                    roomId: normalizedRoomId,
                    messageId: normalizedMessageId,
                    kind: 'forum',
                    file,
                    filename: String(file?.name || '').trim(),
                    mimeType: String(file?.type || '').trim() || 'application/octet-stream',
                    size: Number(file?.size || 0)
                });
                if (result?.outcome === 'refused') return { unattachedFiles: files.slice(index), error: null, refusal: result };
            } catch (error) {
                return { unattachedFiles: files.slice(index), error, refusal: null };
            }
        }
        return { unattachedFiles: [], error: null, refusal: null };
    }

    clearPublishedSubmission(scope, name, submitted, upload) {
        if (!this.ownsComposerSubmission(scope)) return;
        const editor = name === 'thread' ? this.threadEditor : this.replyEditor;
        if (this.getEditorText(editor) === submitted.message) this.clearEditor(editor);
        if (name === 'thread' && normalizeText(this.refs.threadTitle?.value) === submitted.title) this.refs.threadTitle.value = '';
        const attached = submitted.files.slice(0, submitted.files.length - upload.unattachedFiles.length);
        const remaining = this.getSelectedFiles(name).filter(file => {
            const index = attached.indexOf(file);
            if (index < 0) return true;
            attached.splice(index, 1);
            return false;
        });
        if (name === 'thread') this.selectedThreadFiles = remaining;
        else this.selectedReplyFiles = remaining;
        this.renderSelectedFiles(name);
    }

    composerHoldsSubmission(scope, name, submitted) {
        if (!this.ownsComposerSubmission(scope)) return false;
        const editor = name === 'thread' ? this.threadEditor : this.replyEditor;
        const selectedFiles = this.getSelectedFiles(name);
        return this.getEditorText(editor) === submitted.message
            && (name !== 'thread' || normalizeText(this.refs.threadTitle?.value) === submitted.title)
            && selectedFiles.length === submitted.files.length
            && selectedFiles.every((file, index) => file === submitted.files[index]);
    }

    assertForumAttachmentsComplete(upload) {
        if (upload.error === null) {
            return;
        }
        const names = upload.unattachedFiles.map((file) => String(file?.name || 'Attachment')).join(', ');
        if (FORUM_ATTACHMENT_REFUSAL_CODES.has(upload.error.code)) {
            throw new Error(`Your post was published, but these files were not attached: ${names}. ${upload.error.message}`, { cause: upload.error });
        }
        throw new Error(`Your post was published, but these files could not be confirmed attached: ${names}.`, { cause: upload.error });
    }

    async toggleThreadFlag(flagName) {
        const roomState = this.getRoomState();
        const thread = this.getCurrentThread(roomState);
        if (!thread) return;
        const scope = this.captureOperationScope('toggleThreadFlag');
        const result = await this.commands.updateForumThread({
            roomId: scope.roomId,
            threadId: thread.threadId,
            [flagName]: thread[flagName] !== true
        });
        if (result?.outcome === 'refused') {
            if (!this.isOperationScopeCurrent(scope)) return;
            this.setStatus(describeConversationRefusal(result).text, 'error');
            return;
        }
        if (this.isOperationScopeCurrent(scope)) this.setStatus('');
    }

    async loadOlderMessages() {
        const messages = this.getThreadMessages();
        const anchorMessageId = normalizeId(messages[0]?.messageId);
        if (!this.currentThreadId || !anchorMessageId) return;
        await this.commands.loadForumThreadHistory({
            roomId: this.currentRoomId,
            threadId: this.currentThreadId,
            page: {
                direction: 'before',
                anchorMessageId
            },
            limit: 50
        });
        this.setStatus('');
    }

    handleMessageListClick(event) {
        const target = event.target instanceof Element ? event.target : null;
        if (!target) return;
        const replyButton = target.closest('.reply-btn');
        if (replyButton) {
            event.preventDefault();
            event.stopPropagation();
            const thread = this.getCurrentThread();
            if (replyButton.disabled || !this.canReplyToCurrentThread(thread)) {
                this.clearReplyQuote();
                this.setStatus(thread?.locked ? 'Thread is locked.' : '', thread?.locked ? 'info' : '');
                return;
            }
            const messageId = normalizeId(replyButton.dataset.messageId) || normalizeId(replyButton.closest('[data-message-id]')?.dataset.messageId);
            const message = this.getThreadMessages().find((row) => normalizeId(row?.messageId) === messageId) || null;
            if (!message) {
                this.clearReplyQuote();
                this.setStatus('', '');
                return;
            }
            this.startReplyToMessage(messageId);
            return;
        }
    }
}

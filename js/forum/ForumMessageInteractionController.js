function normalizeId(value) {
    const normalized = (value ?? '');
    return normalized || null;
}

function normalizeText(value) {
    const normalized = String(value ?? '').trim();
    return normalized || null;
}

// Forum and conversation menus use distinct element IDs.
const FORUM_MESSAGE_CONTEXT_MENU_ID = 'forumMessageContextMenu';

export class ForumMessageInteractionController {
    constructor(options = {}) {
        for (const commandName of ['addForumReaction', 'removeForumReaction', 'votePoll', 'deleteForumMessage', 'deleteMessageForMe', 'getChatPermissions']) {
            if (!options.commands || typeof options.commands[commandName] !== 'function') {
                throw new Error(`[ForumMessageInteractionController] commands.${commandName} is required`);
            }
        }
        this.commands = options.commands;
        if (!options.documentObject) {
            throw new Error('[ForumMessageInteractionController] documentObject is required');
        }
        this.documentObject = options.documentObject;
        for (const dependencyName of ['getMessageListElement', 'getThreadMessages', 'getCurrentThread', 'getCurrentRoomId', 'getCurrentThreadId', 'setStatus']) {
            if (typeof options[dependencyName] !== 'function') {
                throw new Error(`[ForumMessageInteractionController] ${dependencyName} dependency is required`);
            }
        }
        this.getMessageListElement = options.getMessageListElement;
        this.getThreadMessages = options.getThreadMessages;
        this.getCurrentThread = options.getCurrentThread;
        this.getCurrentRoomId = options.getCurrentRoomId;
        this.getCurrentThreadId = options.getCurrentThreadId;
        this.setStatus = options.setStatus;

        this.boundForumReactionPointer = (event) => this.handleForumReactionPointerEvent(event);
        this.boundMessageContextMenu = (event) => this.handleMessageContextMenu(event);
        this.messageContextMenuDismissHandler = null;
        this.pendingForumReactionToggleKey = null;
        this.pendingForumReactionToggleExpiresAt = 0;

        this.boundMessageListClick = (event) => this.handleMessageListClick(event);
        this._messageListElement = null;
    }

    start(messageListElement) {
        this._messageListElement = messageListElement || null;
        this._messageListElement?.addEventListener('click', this.boundMessageListClick);
        this._messageListElement?.addEventListener('contextmenu', this.boundMessageContextMenu, true);
        this.documentObject.addEventListener('pointerdown', this.boundForumReactionPointer, true);
        this.documentObject.addEventListener('mousedown', this.boundForumReactionPointer, true);
        this.documentObject.addEventListener('click', this.boundForumReactionPointer, true);
    }

    stop() {
        this._messageListElement?.removeEventListener('click', this.boundMessageListClick);
        this._messageListElement?.removeEventListener('contextmenu', this.boundMessageContextMenu, true);
        this.documentObject.removeEventListener('pointerdown', this.boundForumReactionPointer, true);
        this.documentObject.removeEventListener('mousedown', this.boundForumReactionPointer, true);
        this.documentObject.removeEventListener('click', this.boundForumReactionPointer, true);
        this.dismissMessageContextMenu();
        this._messageListElement = null;
    }

    handleMessageListClick(event) {
        const messageListElement = this.getMessageListElement();
        const target = event.target instanceof Element ? event.target : null;
        if (!target) return;
        const reactionChip = target.closest('.reaction.aggregated');
        if (reactionChip && messageListElement?.contains(reactionChip)) {
            event.preventDefault();
            event.stopPropagation();
            this.handleForumReactionChipClick(reactionChip).catch((error) => {
                this.setStatus(error?.message || 'Forum reaction failed.', 'error');
            });
            return;
        }
        const pollOption = target.closest('.poll-option');
        if (pollOption && messageListElement?.contains(pollOption)) {
            event.preventDefault();
            event.stopPropagation();
            this.handleForumPollOptionClick(pollOption).catch((error) => {
                this.setStatus(error?.message || 'Forum poll vote failed.', 'error');
            });
            return;
        }
    }

    dismissMessageContextMenu() {
        const existing = this.documentObject.getElementById(FORUM_MESSAGE_CONTEXT_MENU_ID);
        if (existing) {
            existing.remove();
        }
        if (this.messageContextMenuDismissHandler) {
            this.documentObject.removeEventListener('click', this.messageContextMenuDismissHandler, true);
            this.messageContextMenuDismissHandler = null;
        }
    }

    async handleMessageContextMenu(event) {
        try {
            const target = event.target instanceof Element ? event.target : null;
            const messageElement = target?.closest?.('.message-item[data-message-id]') || null;
            if (!messageElement || !this.getMessageListElement()?.contains(messageElement)) {
                return;
            }
            if (messageElement.dataset?.deletedMessage === '1') {
                return;
            }

            const roomId = normalizeId(messageElement.dataset?.roomId) || normalizeId(this.getCurrentRoomId());
            const messageId = normalizeId(messageElement.dataset?.messageId);
            const thread = this.getCurrentThread();
            if (!roomId || !messageId || !thread) {
                return;
            }
            if (roomId !== normalizeId(this.getCurrentRoomId())) {
                throw new Error('[ForumView] Message context menu target is outside the selected room');
            }
            if (normalizeId(thread.rootMessageId) === messageId) {
                return;
            }

            event.preventDefault();
            event.stopPropagation();
            await this.openMessageContextMenu(event, messageElement, { roomId, messageId });
        } catch (error) {
            console.error('[ForumView] Failed to open forum message context menu', error);
            this.setStatus(error?.message || 'Forum message menu failed.', 'error');
        }
    }

    async openMessageContextMenu(event, messageElement, { roomId, messageId }) {
        if (typeof this.commands.getChatPermissions !== 'function') {
            throw new Error('[ForumView] getChatPermissions command is required for forum message deletion');
        }
        const permissions = await this.commands.getChatPermissions({ roomId });
        const isOwn = messageElement.classList.contains('own-message');
        const canDeleteForEveryone = permissions?.canDeleteAny === true ||
            (isOwn && permissions?.canDeleteOwn === true);

        this.dismissMessageContextMenu();
        const menu = this.documentObject.createElement('div');
        menu.id = FORUM_MESSAGE_CONTEXT_MENU_ID;
        menu.className = 'context-menu visible';
        menu.dataset.renderOwner = 'client-v2-forum-view';
        menu.dataset.clientV2Owner = 'client-v2-forum-view';
        menu.dataset.messageId = messageId;
        menu.dataset.roomId = roomId;
        menu.style.position = 'fixed';
        menu.style.left = `${Math.round(event.clientX)}px`;
        menu.style.top = `${Math.round(event.clientY)}px`;

        const addItem = (action, label) => {
            const item = this.documentObject.createElement('button');
            item.type = 'button';
            item.className = 'context-menu-item';
            item.dataset.action = action;
            item.textContent = label;
            menu.appendChild(item);
        };
        addItem('deleteMessageForMe', 'Delete for me');
        if (canDeleteForEveryone) {
            addItem('deleteMessage', 'Delete for everyone');
        }

        const body = this.documentObject.querySelector('body');
        if (!body) {
            throw new Error('[ForumView] Message context menu requires a document body');
        }
        body.appendChild(menu);

        this.messageContextMenuDismissHandler = (dismissEvent) => {
            const actionItem = typeof dismissEvent.target?.closest === 'function'
                ? dismissEvent.target.closest(`#${FORUM_MESSAGE_CONTEXT_MENU_ID} [data-action]`)
                : null;
            if (!actionItem) {
                this.dismissMessageContextMenu();
                return;
            }
            dismissEvent.preventDefault();
            dismissEvent.stopPropagation();
            const action = String(actionItem.dataset?.action || '');
            this.dismissMessageContextMenu();
            const command = action === 'deleteMessage'
                ? this.commands.deleteForumMessage
                : this.commands.deleteMessageForMe;
            if (typeof command !== 'function') {
                const error = new Error(`[ForumView] ${action} command is required for forum message deletion`);
                console.error('[ForumView] Message context menu action failed', error);
                this.setStatus(error.message, 'error');
                return;
            }
            command({ roomId, messageId }).then(() => {
                this.setStatus('');
            }).catch((error) => {
                console.error('[ForumView] Message context menu action failed', {
                    action,
                    roomId,
                    messageId,
                    error: error?.message || String(error)
                });
                this.setStatus(error?.message || 'Forum message deletion failed.', 'error');
            });
        };
        this.documentObject.addEventListener('click', this.messageContextMenuDismissHandler, true);
    }

    findForumReactionChipForEvent(event) {
        if (!this.getMessageListElement() || !this.getCurrentRoomId() || !this.getCurrentThreadId()) {
            return null;
        }

        const target = event.target instanceof Element ? event.target : null;
        const targetChip = target?.closest?.('.reaction.aggregated') || null;
        if (targetChip && this.getMessageListElement().contains(targetChip)) {
            return targetChip;
        }

        const x = Number(event.clientX);
        const y = Number(event.clientY);
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
            return null;
        }

        return Array.from(this.getMessageListElement().querySelectorAll('.reaction.aggregated')).find((chip) => {
            const rect = chip.getBoundingClientRect();
            return (
                rect.width > 0 &&
                rect.height > 0 &&
                x >= rect.left &&
                x <= rect.right &&
                y >= rect.top &&
                y <= rect.bottom
            );
        }) || null;
    }

    buildForumReactionToggleKey(reactionChip) {
        return [
            normalizeId(reactionChip?.closest?.('[data-room-id]')?.dataset.roomId),
            normalizeId(reactionChip?.dataset.messageId),
            normalizeText(reactionChip?.dataset.reaction)
        ].join('|');
    }

    handleForumReactionPointerEvent(event) {
        const reactionChip = this.findForumReactionChipForEvent(event);
        if (!reactionChip) {
            return;
        }

        const toggleKey = this.buildForumReactionToggleKey(reactionChip);
        const now = Date.now();
        if (toggleKey && toggleKey === this.pendingForumReactionToggleKey && now < this.pendingForumReactionToggleExpiresAt) {
            event.preventDefault();
            event.stopPropagation();
            return;
        }

        event.preventDefault();
        event.stopPropagation();
        this.pendingForumReactionToggleKey = toggleKey;
        this.pendingForumReactionToggleExpiresAt = now + 750;
        this.handleForumReactionChipClick(reactionChip).catch((error) => {
            this.pendingForumReactionToggleKey = null;
            this.pendingForumReactionToggleExpiresAt = 0;
            this.setStatus(error?.message || 'Forum reaction failed.', 'error');
        });
    }

    async handleForumReactionChipClick(reactionChip) {
        if (reactionChip.disabled && !reactionChip.classList.contains('user-reacted')) return;
        const roomId = normalizeId(reactionChip.closest('[data-room-id]')?.dataset.roomId);
        const messageId = normalizeId(reactionChip.dataset.messageId);
        const reaction = normalizeText(reactionChip.dataset.reaction);
        if (!roomId || !messageId || !reaction) {
            throw new Error('[ForumView] Forum reaction toggle requires roomId, messageId, and reaction');
        }
        if (roomId !== normalizeId(this.getCurrentRoomId())) {
            throw new Error('[ForumView] Forum reaction target is outside the selected room');
        }
        const message = this.getThreadMessages().find((row) => normalizeId(row?.messageId) === messageId) || null;
        if (!message || normalizeId(message.roomId) !== roomId) {
            throw new Error('[ForumView] Forum reaction target is not in the selected thread');
        }
        if (reactionChip.classList.contains('user-reacted')) {
            await this.commands.removeForumReaction({ roomId, messageId, reaction });
        } else {
            await this.commands.addForumReaction({ roomId, messageId, reaction });
        }
        this.setStatus('');
    }

    async handleForumPollOptionClick(optionElement) {
        if (
            !optionElement ||
            optionElement.disabled ||
            optionElement.getAttribute('aria-disabled') === 'true' ||
            optionElement.dataset.pollVotePending === '1'
        ) {
            return;
        }

        const messageElement = optionElement.closest('[data-message-id]');
        const messageId = normalizeId(optionElement.dataset.messageId) || normalizeId(messageElement?.dataset.messageId);
        const optionIndex = Number(optionElement.dataset.optionIndex);
        if (!messageId || !Number.isInteger(optionIndex)) {
            throw new Error('[ForumView] Poll vote requires messageId and integer optionIndex');
        }
        if (!this.getCurrentRoomId() || !this.getCurrentThreadId()) {
            throw new Error('[ForumView] Poll vote requires a selected forum thread');
        }

        const message = this.getThreadMessages().find((row) => normalizeId(row?.messageId) === messageId) || null;
        if (
            !message ||
            message.type !== 'poll' ||
            normalizeId(message.threadId) !== this.getCurrentThreadId() ||
            normalizeId(message.roomId) !== this.getCurrentRoomId()
        ) {
            throw new Error('[ForumView] Poll vote target is not in the selected forum thread');
        }

        optionElement.disabled = true;
        optionElement.setAttribute('aria-disabled', 'true');
        optionElement.dataset.pollVotePending = '1';
        optionElement.classList.add('poll-option-pending');
        try {
            const result = await this.commands.votePoll({
                roomId: this.getCurrentRoomId(),
                messageId,
                optionIndex
            });
            if (result?.success !== true) {
                throw new Error('[ForumView] Poll vote command returned an unsuccessful result');
            }
            this.setStatus('');
        } finally {
            optionElement.disabled = false;
            optionElement.setAttribute('aria-disabled', 'false');
            delete optionElement.dataset.pollVotePending;
            optionElement.classList.remove('poll-option-pending');
        }
    }
}

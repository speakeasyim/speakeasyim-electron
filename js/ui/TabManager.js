import { isExpectedPreconditionError } from '../client-v2/shared/preconditionErrorCodes.js';

function resolveActiveSubtabButton(clickedButton, subtabButtonsById, targetSubtabId) {
    if (clickedButton) {
        return clickedButton;
    }
    const registeredButton = subtabButtonsById.get(targetSubtabId);
    if (registeredButton) {
        return registeredButton;
    }
    return null;
}

export class TabManager {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('TabManager requires a dependencies object');
        }
        const requiredFunctions = ['getChatUI', 'getRemoteStreamManager'];
        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`TabManager requires function dependency: ${fnName}`);
            }
        }

        this.logger = dependencies.logger;
        this.getChatUI = dependencies.getChatUI;
        this.getRemoteStreamManager = dependencies.getRemoteStreamManager;

        // Get subtab elements (for consolidated chat interface)
        this.subtabButtons = Array.from(document.querySelectorAll('.subtab-button'));
        this.subtabContents = Array.from(document.querySelectorAll('.subtab-content'));
        this.subtabButtonsById = new Map(
            this.subtabButtons.map((button) => [button.dataset.subtab, button])
        );
        this.subtabContentsById = new Map(
            this.subtabContents.map((content) => [content.id.replace(/Subtab$/, ''), content])
        );
        this.textChatButton = this.subtabButtonsById.get('textChat') || null;
        this.messagesList = document.getElementById('messagesList');
        this.chatMainHeader = document.getElementById('chatMainHeader');
        this._activeSubtabId = this.subtabButtons.find((button) => button.classList.contains('active'))?.dataset.subtab || null;
        this._pendingTextChatScrollFrame = null;
        this._subtabClickHandlers = new Map();
        this._pendingRemoteLayoutFrames = new Set();
        this._requestAnimationFrame = typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame.bind(globalThis)
            : (callback) => setTimeout(callback, 0);
        this._cancelAnimationFrame = typeof cancelAnimationFrame === 'function'
            ? cancelAnimationFrame.bind(globalThis)
            : clearTimeout;


        this.setupSubtabListeners();
        this._syncHeaderForActiveSubtab(this._activeSubtabId);
    }

    setupSubtabListeners() {
        this.subtabButtons.forEach((button) => {
            const handler = () => {
                this.switchToSubtab(button.dataset.subtab, button);
            };
            this._subtabClickHandlers.set(button, handler);
            button.addEventListener('click', handler);
        });
    }

    switchToSubtab(targetSubtabId, clickedButton) {
        if (this.logger) {
            this.logger.client.debug('Switching to subtab:', targetSubtabId);
        }

        const activeButton = resolveActiveSubtabButton(clickedButton, this.subtabButtonsById, targetSubtabId);
        const activeContent = this.subtabContentsById.get(targetSubtabId) || null;

        for (const [subtabId, button] of this.subtabButtonsById.entries()) {
            if (subtabId !== targetSubtabId) {
                button.classList.remove('active');
            }
        }
        for (const [subtabId, content] of this.subtabContentsById.entries()) {
            if (subtabId !== targetSubtabId) {
                content.classList.remove('active');
            }
        }

        activeButton?.classList.add('active');
        activeContent?.classList.add('active');
        this._activeSubtabId = targetSubtabId;

        this._syncHeaderForActiveSubtab(targetSubtabId);

        // Handle specific subtab logic
        if (targetSubtabId === 'textChat') {
            this.handleTextChatSubtab();
        } else if (targetSubtabId === 'remoteStreams') {
            this.handleRemoteStreamsSubtab();
        } else if (targetSubtabId === 'forum') {
            this.handleForumSubtab();
        }
    }

    handleTextChatSubtab() {
        const chatUI = this.getChatUI();
        if (chatUI) {
            if (this._pendingTextChatScrollFrame != null) {
                this._cancelAnimationFrame(this._pendingTextChatScrollFrame);
            }
            this._pendingTextChatScrollFrame = this._requestAnimationFrame(() => {
                this._pendingTextChatScrollFrame = null;
                chatUI.scrollToBottom();
            });
        }
    }

    handleRemoteStreamsSubtab() {
        this._refreshRemoteStreamsLayout('remote-streams-subtab-activated');
        const firstFrame = this._requestAnimationFrame(() => {
            this._pendingRemoteLayoutFrames.delete(firstFrame);
            this._refreshRemoteStreamsLayout('remote-streams-subtab-activated-frame-1');
            const secondFrame = this._requestAnimationFrame(() => {
                this._pendingRemoteLayoutFrames.delete(secondFrame);
                this._refreshRemoteStreamsLayout('remote-streams-subtab-activated-frame-2');
            });
            this._pendingRemoteLayoutFrames.add(secondFrame);
        });
        this._pendingRemoteLayoutFrames.add(firstFrame);
    }

    _refreshRemoteStreamsLayout(reason) {
        const remoteStreamManager = this.getRemoteStreamManager();
        if (!remoteStreamManager || typeof remoteStreamManager.refreshEmbeddedLayout !== 'function') {
            throw new Error('TabManager requires RemoteStreamManager.refreshEmbeddedLayout for remote streams subtab activation');
        }
        remoteStreamManager.refreshEmbeddedLayout(reason);
    }

    handleForumSubtab() {
    }

    _syncHeaderForActiveSubtab(activeSubtabId) {
        if (this.chatMainHeader) {
            this.chatMainHeader.dataset.activeSubtab = activeSubtabId || '';
        }
    }

    async showChatView() {
        const chatUI = this.getChatUI();
        if (chatUI) {
            if (!chatUI.currentRoomId && chatUI.joinedRooms && chatUI.joinedRooms.size > 0) {
                const firstRoomId = Array.from(chatUI.joinedRooms)[0];
                if (this.logger) {
                    this.logger.client.debug(`[TabManager] Activating first room: ${firstRoomId}`);
                }

                chatUI.currentRoomId = firstRoomId;
                if (chatUI.updateActiveRoom) {
                    try {
                        await chatUI.updateActiveRoom({ roomId: firstRoomId });
                    } catch (error) {
                        if (!isExpectedPreconditionError(error)) {
                            throw error;
                        }
                        this.logger?.client?.debug?.('[TabManager] First-room activation refused by an expected precondition', {
                            roomId: firstRoomId,
                            error: error?.message || String(error)
                        });
                    }
                }
                if (chatUI.gateway) {
                    chatUI.gateway.setActiveRoom(firstRoomId);
                }

                if (this.messagesList && this.messagesList.children.length === 0) {
                    chatUI.displayMessagesFromCache({ roomId: firstRoomId });
                }

            }
        }

        // Auto-switch to text chat subtab
        if (this.textChatButton && !this.textChatButton.classList.contains('active')) {
            this.switchToSubtab('textChat', this.textChatButton);
        } else {
            this.handleTextChatSubtab();
        }
    }


    destroy() {
        for (const [button, handler] of this._subtabClickHandlers.entries()) {
            button.removeEventListener('click', handler);
        }
        this._subtabClickHandlers.clear();
        this._cancelAnimationFrame(this._pendingTextChatScrollFrame);
        this._pendingTextChatScrollFrame = null;
        for (const frame of this._pendingRemoteLayoutFrames) {
            this._cancelAnimationFrame(frame);
        }
        this._pendingRemoteLayoutFrames.clear();
    }

}

export default TabManager;

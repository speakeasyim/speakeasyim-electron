/**
 * ContextMenuManager - Handles application-wide context menus
 *
 * Features:
 * - Peer volume control (right-click on user in room list)
 * - Screen share volume control (right-click on screen share element)
 * - Global Cut/Copy/Paste/Select All (right-click anywhere)
 */
import { isExpectedPreconditionError } from '../client-v2/shared/preconditionErrorCodes.js';

import {
    applyScreenShareLayerChange,
    applyScreenShareVolume,
    buildScreenShareLayerControls,
    getScreenShareWatchState
} from './screenShareLayerControls.js';

function resolveLoggedUserId(resolvedUserId, userId) {
    if (resolvedUserId) {
        return resolvedUserId;
    }
    if (userId) {
        return userId;
    }
    return null;
}

export const CUT_NOT_COPIED_NOTICE = 'Cut did not copy the text, so it was not removed. Try again or use Ctrl+X.';

function captureCutSelection(targetElement, selectedText) {
    if (typeof targetElement.selectionStart === 'number') {
        const { value, selectionStart, selectionEnd } = targetElement;
        return () => targetElement.isConnected
            && targetElement.value === value
            && targetElement.selectionStart === selectionStart
            && targetElement.selectionEnd === selectionEnd
            && value.slice(selectionStart, selectionEnd) === selectedText;
    }
    const selection = targetElement.ownerDocument.getSelection();
    if (!selection || selection.rangeCount !== 1) {
        return () => false;
    }
    const range = selection.getRangeAt(0);
    const { startContainer, startOffset, endContainer, endOffset } = range;
    const content = targetElement.textContent;
    return () => {
        const current = targetElement.ownerDocument.getSelection();
        if (!targetElement.isConnected || targetElement.textContent !== content || current?.rangeCount !== 1) {
            return false;
        }
        const currentRange = current.getRangeAt(0);
        return targetElement.contains(currentRange.commonAncestorContainer)
            && currentRange.startContainer === startContainer
            && currentRange.startOffset === startOffset
            && currentRange.endContainer === endContainer
            && currentRange.endOffset === endOffset
            && current.toString() === selectedText;
    };
}

export class ContextMenuManager {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('ContextMenuManager requires a dependencies object');
        }
        const requiredFunctions = [
            'showAlert',
            'getClientId',
            'getActiveVoiceSession',
            'getUserVolumeManager',
            'getChatUI',
            'getSelection',
            'getViewportSize',
            'getMultiRoomManager',
            'getScreenWatchRenderer',
            'getScreenShareReceiveQuality',
            'getScreenShareReceiveFps',
            'setScreenShareReceivePreference',
            'setPeerVolume'
        ];
        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`ContextMenuManager requires function dependency: ${fnName}`);
            }
        }

        this.logger = dependencies.logger;
        this.showAlert = dependencies.showAlert;
        this.getClientId = dependencies.getClientId;
        this.getActiveVoiceSession = dependencies.getActiveVoiceSession;
        this.getActiveServerProfileId = dependencies.getActiveServerProfileId || (() => null);
        this.getUserVolumeManager = dependencies.getUserVolumeManager;
        this.getChatUI = dependencies.getChatUI;
        this.getSelection = dependencies.getSelection;
        this.getViewportSize = dependencies.getViewportSize;
        this.setPeerVolume = dependencies.setPeerVolume;
        this.getMultiRoomManager = dependencies.getMultiRoomManager;
        this.getScreenWatchRenderer = dependencies.getScreenWatchRenderer;
        this.getScreenShareReceiveQuality = dependencies.getScreenShareReceiveQuality;
        this.getScreenShareReceiveFps = dependencies.getScreenShareReceiveFps;
        this.setScreenShareReceivePreference = dependencies.setScreenShareReceivePreference;
        this.electronBridge = dependencies.electronBridge || null;
        this.menuElement = null;
        this._activeContext = null;
        this._boundCloseHandler = null;
        this._menuHeader = null;
        this._volumeContainer = null;
        this._volumeSlider = null;
        this._volumePercent = null;
        this._separatorElement = null;
        this._menuItems = new Map();
        this._screenShareControlsContainer = null;
        this._suppressOutsideCloseForMenuControls = false;
        this._menuControlReleaseTimer = null;
        this._menuFrameId = null;
        this._editGeneration = 0;
        this._destroyed = false;
        this._document = document;

        this._init();
    }

    _init() {
        this._createMenuElement();

        this._longPressTimer = null;
        this._longPressFired = false;
        this._longPressTarget = null;
        this._longPressSuppressClickUntil = 0;
        this._boundDocumentContextMenu = (event) => this._handleContextMenu(event);
        this._boundDocumentKeyDown = (event) => {
            if (event.key === 'Escape') {
                this._closeMenu();
            }
        };
        this._boundDocumentTouchStart = (event) => {
            this._longPressFired = false;
            this._longPressSuppressClickUntil = 0;
            const touch = event.touches[0];
            this._longPressStartX = touch.clientX;
            this._longPressStartY = touch.clientY;
            this._longPressTarget = event.target;

            this._longPressTimer = setTimeout(() => {
                this._longPressFired = true;
                this._longPressSuppressClickUntil = Date.now() + 1000;
                this._handleContextMenu({
                    target: this._longPressTarget,
                    clientX: this._longPressStartX,
                    clientY: this._longPressStartY,
                    preventDefault: () => {}
                });
            }, 500);
        };
        this._boundDocumentTouchEnd = () => {
            clearTimeout(this._longPressTimer);
            this._longPressTimer = null;
            if (!this._longPressFired) {
                this._longPressTarget = null;
                this._longPressSuppressClickUntil = 0;
            }
        };
        this._boundDocumentTouchMove = (event) => {
            if (this._longPressTimer && event.touches[0]) {
                const dx = event.touches[0].clientX - this._longPressStartX;
                const dy = event.touches[0].clientY - this._longPressStartY;
                if (dx * dx + dy * dy > 100) {
                    clearTimeout(this._longPressTimer);
                    this._longPressTimer = null;
                    this._longPressTarget = null;
                    this._longPressFired = false;
                    this._longPressSuppressClickUntil = 0;
                }
            }
        };
        this._boundDocumentClick = (event) => {
            if (this._shouldSuppressLongPressFollowUpClick(event)) {
                this._clearLongPressSuppression();
                event.stopPropagation();
                event.preventDefault();
                return;
            }
            this._clearExpiredLongPressSuppression();
        };
        this._document.addEventListener('contextmenu', this._boundDocumentContextMenu);
        this._document.addEventListener('keydown', this._boundDocumentKeyDown);
        this._document.addEventListener('touchstart', this._boundDocumentTouchStart, { passive: true });
        this._document.addEventListener('touchend', this._boundDocumentTouchEnd);
        this._document.addEventListener('touchmove', this._boundDocumentTouchMove, { passive: true });
        this._document.addEventListener('click', this._boundDocumentClick, { capture: true });

        this.logger?.client.debug('[ContextMenuManager] Initialized');
    }

    _clearLongPressSuppression() {
        this._longPressFired = false;
        this._longPressTarget = null;
        this._longPressSuppressClickUntil = 0;
    }

    _clearExpiredLongPressSuppression() {
        if (!this._longPressFired) {
            return;
        }
        if (Date.now() <= this._longPressSuppressClickUntil) {
            return;
        }
        this._clearLongPressSuppression();
    }

    _shouldSuppressLongPressFollowUpClick(event) {
        if (!this._longPressFired || !this._longPressTarget) {
            return false;
        }
        if (Date.now() > this._longPressSuppressClickUntil) {
            return false;
        }
        const target = event?.target || null;
        if (!target) {
            return false;
        }
        if (target === this._longPressTarget) {
            return event?.sourceCapabilities?.firesTouchEvents === true;
        }
        const longPressTargetContains = typeof this._longPressTarget.contains === 'function' &&
            this._longPressTarget.contains(target);
        if (longPressTargetContains) {
            return event?.sourceCapabilities?.firesTouchEvents === true;
        }
        const targetContainsLongPress = typeof target.contains === 'function' &&
            target.contains(this._longPressTarget);
        if (!targetContainsLongPress) {
            return false;
        }
        return event?.sourceCapabilities?.firesTouchEvents === true;
    }

    _createMenuElement() {
        // Remove existing menu if present
        const existing = document.getElementById('contextMenu');
        if (existing) {
            this.menuElement = existing;
        } else {
            this.menuElement = document.createElement('div');
            this.menuElement.id = 'contextMenu';
            this.menuElement.className = 'context-menu';
            document.body.appendChild(this.menuElement);
        }

        this.menuElement.addEventListener('click', (event) => this._handleMenuElementClick(event));
        this.menuElement.addEventListener('input', (event) => this._handleMenuElementInput(event));
        this.menuElement.addEventListener('change', (event) => this._handleMenuElementChange(event));
        this.menuElement.addEventListener('pointerdown', (event) => this._handleMenuElementPointerDown(event), true);
        this.menuElement.addEventListener('focusin', (event) => this._handleMenuElementFocusIn(event));
        this.menuElement.addEventListener('focusout', (event) => this._handleMenuElementFocusOut(event));

        this._menuHeader = document.createElement('div');
        this._menuHeader.className = 'context-menu-header';

        this._volumeContainer = document.createElement('div');
        this._volumeContainer.className = 'context-menu-volume';

        this._volumeSlider = document.createElement('input');
        this._volumeSlider.type = 'range';
        this._volumeSlider.min = '0';
        this._volumeSlider.max = '200';
        this._volumeSlider.className = 'context-volume-slider';

        this._volumePercent = document.createElement('span');
        this._volumePercent.className = 'volume-percent';

        this._volumeContainer.appendChild(this._volumeSlider);
        this._volumeContainer.appendChild(this._volumePercent);

        this._separatorElement = document.createElement('div');
        this._separatorElement.className = 'context-menu-separator';

        this._screenShareControlsContainer = document.createElement('div');
        this._screenShareControlsContainer.className = 'context-menu-controls';
    }

    _getMenuItemElement(action, icon, label, shortcut = '') {
        let item = this._menuItems.get(action);
        if (item) {
            return item;
        }

        item = document.createElement('div');
        item.className = 'context-menu-item';
        item.dataset.action = action;

        const iconSpan = document.createElement('span');
        iconSpan.className = 'context-menu-icon';
        iconSpan.textContent = icon;

        const labelSpan = document.createElement('span');
        labelSpan.className = 'context-menu-label';
        labelSpan.textContent = label;

        const shortcutSpan = document.createElement('span');
        shortcutSpan.className = 'context-menu-shortcut';
        shortcutSpan.textContent = shortcut;

        item.appendChild(iconSpan);
        item.appendChild(labelSpan);
        item.appendChild(shortcutSpan);

        this._menuItems.set(action, item);
        return item;
    }

    _setMenuItemDisabled(item, disabled) {
        item.classList.toggle('disabled', disabled);
    }

    _renderMenu(children) {
        if (!this.menuElement) {
            return;
        }

        const currentChildren = Array.from(this.menuElement.children);
        if (
            currentChildren.length === children.length &&
            currentChildren.every((child, index) => child === children[index])
        ) {
            return;
        }

        this.menuElement.replaceChildren(...children);
    }

    _showVolumeMenu(title, volumePercent) {
        this._menuHeader.textContent = title;
        this._volumeSlider.max = '200';
        this._volumeSlider.value = String(volumePercent);
        this._volumePercent.textContent = `${volumePercent}%`;
        this._renderMenu([this._menuHeader, this._volumeContainer]);
    }

    _showScreenShareMenu(producerId, volumePercent) {
        this._menuHeader.textContent = 'Screen Share';
        this._volumeSlider.max = '100';
        this._volumeSlider.value = String(volumePercent);
        this._volumePercent.textContent = `${volumePercent}%`;
        const helperDeps = {
            getMultiRoomManager: this.getMultiRoomManager,
            getScreenShareReceiveQuality: this.getScreenShareReceiveQuality,
            getScreenShareReceiveFps: this.getScreenShareReceiveFps,
            setScreenShareReceivePreference: this.setScreenShareReceivePreference,
            getScreenWatchRenderer: this.getScreenWatchRenderer,
            logger: this.logger
        };
        this._screenShareControlsContainer = buildScreenShareLayerControls(helperDeps, producerId);
        const menuItems = [
            this._menuHeader,
            this._volumeContainer
        ];
        if (this._screenShareControlsContainer) {
            menuItems.push(this._separatorElement, this._screenShareControlsContainer);
        }
        this._renderMenu(menuItems);
    }

    _setPeerMuteButtonIcon(buttonElement, isMuted) {
        if (!buttonElement) {
            return;
        }

        const nextSvg = isMuted
            ? buttonElement.dataset.mutedSvg
            : buttonElement.dataset.unmutedSvg;

        if (typeof nextSvg === 'string' && nextSvg.length > 0) {
            buttonElement.innerHTML = nextSvg;
        }

        buttonElement.dataset.isMuted = isMuted ? 'true' : 'false';
    }

    _setMenuControlInteractionState(active) {
        if (this._menuControlReleaseTimer) {
            clearTimeout(this._menuControlReleaseTimer);
            this._menuControlReleaseTimer = null;
        }

        if (active) {
            this._suppressOutsideCloseForMenuControls = true;
            return;
        }

        this._menuControlReleaseTimer = setTimeout(() => {
            this._suppressOutsideCloseForMenuControls = false;
            this._menuControlReleaseTimer = null;
        }, 0);
    }

    _handleMenuElementClick(event) {
        const item = event.target.closest('.context-menu-item');
        if (!item || !this.menuElement?.contains(item) || item.classList.contains('disabled')) {
            return;
        }

        const action = item.dataset.action;
        if (action === 'soundSettings') {
            const { roomId, roomType } = this._activeContext || {};
            this._handleRoomAction(roomId, roomType);
            this._closeMenu();
            return;
        }

        const editContext = this._activeContext
            ? {
                selectedText: this._activeContext.selectedText || '',
                targetElement: this._activeContext.targetElement || null,
                isEditable: this._activeContext.isEditable === true
            }
            : { selectedText: '', targetElement: null, isEditable: false };
        this._handleEditAction(action, editContext, this._editGeneration);
        this._closeMenu();
    }

    _handleMenuElementInput(event) {
        if (!event.target.classList.contains('context-volume-slider')) {
            return;
        }

        const value = parseInt(event.target.value, 10);
        if (!Number.isFinite(value)) {
            return;
        }

        this._volumePercent.textContent = `${value}%`;

        if (this._activeContext?.type === 'peer') {
            this._handleVolumeChange(this._activeContext.peerId, this._activeContext.userId, value / 100)
                .catch((error) => {
                    this.logger?.client.error('[ContextMenuManager] Peer volume update failed', error);
                });
        } else if (this._activeContext?.type === 'screenShare') {
            applyScreenShareVolume({
                getScreenWatchRenderer: this.getScreenWatchRenderer,
                logger: this.logger
            }, this._activeContext.producerId, null, value / 100);
        }
    }

    _handleMenuElementChange(event) {
        if (!event.target.classList.contains('context-menu-control-select')) {
            return;
        }

        if (this._activeContext?.type === 'screenShare') {
            this._handleScreenShareLayerChange().catch((error) => {
                this.logger?.client?.error?.('[ContextMenuManager] Screen-share layer preference update failed', error);
            });
        }
    }

    _handleMenuElementPointerDown(event) {
        if (!event.target.closest('.context-menu-control-select')) {
            return;
        }

        this._setMenuControlInteractionState(true);
    }

    _handleMenuElementFocusIn(event) {
        if (!event.target.closest('.context-menu-control-select')) {
            return;
        }

        this._setMenuControlInteractionState(true);
    }

    _handleMenuElementFocusOut(event) {
        if (!event.target.closest('.context-menu-control-select')) {
            return;
        }

        this._setMenuControlInteractionState(false);
    }

    async _handleScreenShareLayerChange() {
        const producerId = this._activeContext?.producerId || null;
        if (!producerId) {
            return;
        }

        const controlsRoot = this.menuElement?.querySelector('.context-menu-controls');
        const qualitySelect = controlsRoot?.querySelector('select[data-layer-control="quality"]') || null;
        const fpsSelect = controlsRoot?.querySelector('select[data-layer-control="fps"]') || null;
        const helperDeps = {
            getMultiRoomManager: this.getMultiRoomManager,
            getScreenShareReceiveQuality: this.getScreenShareReceiveQuality,
            getScreenShareReceiveFps: this.getScreenShareReceiveFps,
            setScreenShareReceivePreference: this.setScreenShareReceivePreference,
            getScreenWatchRenderer: this.getScreenWatchRenderer,
            logger: this.logger,
            setMenuControlInteractionState: (active) => this._setMenuControlInteractionState(active)
        };

        await applyScreenShareLayerChange(
            helperDeps,
            producerId,
            qualitySelect,
            fpsSelect,
            async () => {
                // The apply spans a server round trip; the menu can close or the
                // watch session can end (producer stopped, watching stopped)
                // before it resolves. A dead menu context has nothing to refresh.
                if (this._activeContext?.producerId !== producerId ||
                    this.menuElement?.classList.contains('visible') !== true) {
                    return;
                }
                if (!getScreenShareWatchState(helperDeps, producerId)) {
                    return;
                }
                const refreshedControls = buildScreenShareLayerControls(helperDeps, producerId);
                this._screenShareControlsContainer?.replaceWith?.(refreshedControls);
                this._screenShareControlsContainer = refreshedControls;
            }
        );
    }

    _handleContextMenu(event) {
        // Close any existing menu first
        this._closeMenu();

        // Determine context type based on click target
        const peerElement = event.target.closest('[data-peer-id]');
        const screenShareElement = event.target.closest('.remote-item[data-producer-id]');
        const roomElement = event.target.closest('[data-room-id]');
        const isEditable = this._isEditable(event.target);

        // Check if clicking on self peer (should show general menu, not peer menu)
        if (peerElement && !this._isSelfPeer(peerElement)) {
            event.preventDefault();
            this._showPeerContextMenu(event, peerElement);
        } else if (screenShareElement) {
            event.preventDefault();
            this._showScreenShareContextMenu(event, screenShareElement);
        } else if (roomElement && !peerElement) {
            event.preventDefault();
            this._showRoomContextMenu(event, roomElement);
        } else {
            event.preventDefault();
            this._showGeneralContextMenu(event, isEditable);
        }
    }

    _isEditable(element) {
        if (!element) return false;

        const tagName = element.tagName?.toLowerCase();

        // Check for input/textarea
        if (tagName === 'input' && element.type !== 'checkbox' && element.type !== 'radio') {
            return !element.readOnly && !element.disabled;
        }
        if (tagName === 'textarea') {
            return !element.readOnly && !element.disabled;
        }

        // Check for contenteditable
        if (element.isContentEditable) {
            return true;
        }

        // Check parents for contenteditable
        const editableParent = element.closest('[contenteditable="true"]');
        return !!editableParent;
    }

    _isSelfPeer(peerElement) {
        const peerId = peerElement.dataset.peerId;
        const clientId = this.getClientId();
        const selfPeerId = this.getActiveVoiceSession()?.stateManager?.peerId;

        // Check various ways to identify self
        return peerId === clientId || peerId === selfPeerId;
    }

    _normalizeUserId(value) {
        const normalized = typeof value === 'string' ? value : '';
        if (!normalized) {
            return '';
        }
        if (normalized === 'undefined' || normalized === 'null') {
            return '';
        }
        return normalized;
    }

    _resolveUserIdForPeer(peerId, candidateUserId = '') {
        const normalizedCandidate = this._normalizeUserId(candidateUserId);
        if (normalizedCandidate) {
            return normalizedCandidate;
        }

        const roomClient = this.getActiveVoiceSession();
        const statePeer = roomClient?.stateManager?.getPeer?.(peerId);
        const stateUserId = this._normalizeUserId(statePeer?.userId);
        if (stateUserId) {
            return stateUserId;
        }

        const consumerMaps = [
            roomClient?.audioConsumer?._consumers,
            roomClient?.videoConsumer?._consumers
        ];

        for (const consumers of consumerMaps) {
            if (!(consumers instanceof Map)) {
                continue;
            }
            for (const consumer of consumers.values()) {
                const appData = consumer?.appData || {};
                if (appData.peerId !== peerId) {
                    continue;
                }
                const consumerUserId = this._normalizeUserId(appData.userId);
                if (consumerUserId) {
                    return consumerUserId;
                }
            }
        }

        return '';
    }

    _showPeerContextMenu(event, peerElement) {
        const peerId = peerElement.dataset.peerId;
        const userId = this._resolveUserIdForPeer(peerId, peerElement.dataset.userId || '');
        if (userId) {
            peerElement.dataset.userId = userId;
        }

        this.logger?.client.debug('[ContextMenuManager] Opening peer context menu', { peerId, userId });

        // userId is required for volume settings persistence
        if (!userId) {
            this.logger?.client.error('[ContextMenuManager] Peer context is missing the required userId', { peerId });
        }

        // Get current volume settings (only if we have a valid userId)
        const userVolumeManager = this.getUserVolumeManager();
        const activeServerProfileId = (this.getActiveServerProfileId() || '');
        const settings = (userVolumeManager && userId && activeServerProfileId) ?
            userVolumeManager.getUserVolume({ serverProfileId: activeServerProfileId, userId }) :
            { volumeLevel: 1.0, isMuted: false };

        const volumePercent = Math.round(settings.volumeLevel * 100);

        this._activeContext = { type: 'peer', peerId, userId };
        this._showVolumeMenu('Volume', volumePercent);
        this._showMenu(event.clientX, event.clientY);
    }

    _showScreenShareContextMenu(event, screenShareElement) {
        const producerId = screenShareElement.dataset.producerId;
        const streamKey = screenShareElement.dataset.streamKey;

        const audioEl = this.getScreenWatchRenderer()?.getAudioElement?.(producerId) || null;
        const currentVolume = audioEl ? audioEl.volume : 1.0;
        const isMuted = audioEl ? audioEl.muted : false;
        const volumePercent = isMuted ? 0 : Math.round(currentVolume * 100);

        this._activeContext = { type: 'screenShare', producerId, streamKey };
        this._showScreenShareMenu(producerId, volumePercent);
        this._showMenu(event.clientX, event.clientY);
    }

    _showRoomContextMenu(event, roomElement) {
        const roomId = roomElement.dataset.roomId;
        const roomType = roomElement.dataset.roomType;
        const roomName = roomElement.querySelector('.room-name')?.textContent || 'Room';

        this._activeContext = { type: 'room', roomId, roomType };
        this._menuHeader.textContent = roomName;
        this._renderMenu([
            this._menuHeader,
            this._getMenuItemElement('soundSettings', '🔊', 'Sound Settings')
        ]);

        this._showMenu(event.clientX, event.clientY);
    }

    _handleRoomAction(roomId, roomType) {
        try {
            const chatUI = this.getChatUI();
            if (chatUI && typeof chatUI.openSoundSettingsModal === 'function') {
                if (roomType === 'text' || roomType === 'forum') {
                    chatUI.openSoundSettingsModal({ roomType, roomId });
                } else {
                    chatUI.openSoundSettingsModal({ roomType: 'voice', roomId });
                }
            }
        } catch (err) {
            this.logger?.client.warn('[ContextMenuManager] Failed to open sound settings:', err);
        }
    }

    _showGeneralContextMenu(event, isEditable) {
        // Capture selection text NOW before it might be lost
        const selection = this.getSelection();
        const selectedText = selection?.toString() || '';
        const hasSelection = selectedText.length > 0;

        // Store the selected text and target element for later use
        this._activeContext = {
            type: 'general',
            isEditable,
            selectedText,
            targetElement: event.target
        };
        const cutItem = this._getMenuItemElement('cut', '✂️', 'Cut', 'Ctrl+X');
        const copyItem = this._getMenuItemElement('copy', '📋', 'Copy', 'Ctrl+C');
        const pasteItem = this._getMenuItemElement('paste', '📄', 'Paste', 'Ctrl+V');
        const selectAllItem = this._getMenuItemElement('selectAll', '☑️', 'Select All', 'Ctrl+A');

        this._setMenuItemDisabled(cutItem, !isEditable);
        this._setMenuItemDisabled(copyItem, !hasSelection);
        this._setMenuItemDisabled(pasteItem, !isEditable);
        this._setMenuItemDisabled(selectAllItem, false);

        this._renderMenu([
            cutItem,
            copyItem,
            pasteItem,
            this._separatorElement,
            selectAllItem
        ]);

        this._showMenu(event.clientX, event.clientY);
    }

    _showMenu(x, y) {
        // Position the menu at cursor
        this.menuElement.style.left = `${x}px`;
        this.menuElement.style.top = `${y}px`;
        this.menuElement.classList.add('visible');

        // Adjust position if menu goes off screen
        this._menuFrameId = requestAnimationFrame(() => {
            this._menuFrameId = null;
            if (!this.menuElement) {
                return;
            }
            const rect = this.menuElement.getBoundingClientRect();
            const viewport = this.getViewportSize() || {};
            const viewportWidth = Number.isFinite(viewport.width) ? viewport.width : rect.right;
            const viewportHeight = Number.isFinite(viewport.height) ? viewport.height : rect.bottom;

            if (rect.right > viewportWidth) {
                this.menuElement.style.left = `${viewportWidth - rect.width - 10}px`;
            }
            if (rect.bottom > viewportHeight) {
                this.menuElement.style.top = `${viewportHeight - rect.height - 10}px`;
            }
            if (rect.left < 0) {
                this.menuElement.style.left = '10px';
            }
            if (rect.top < 0) {
                this.menuElement.style.top = '10px';
            }
        });

        // Set up click-outside handler
        this._boundCloseHandler = (e) => {
            if (this._suppressOutsideCloseForMenuControls) {
                return;
            }
            if (!this.menuElement.contains(e.target)) {
                this._closeMenu();
            }
        };

        document.addEventListener('pointerdown', this._boundCloseHandler, true);
        document.addEventListener('contextmenu', this._boundCloseHandler, true);
    }

    _closeMenu() {
        if (this.menuElement) {
            this.menuElement.classList.remove('visible');
        }

        if (this._boundCloseHandler) {
            document.removeEventListener('pointerdown', this._boundCloseHandler, true);
            document.removeEventListener('contextmenu', this._boundCloseHandler, true);
            this._boundCloseHandler = null;
        }

        if (this._menuControlReleaseTimer) {
            clearTimeout(this._menuControlReleaseTimer);
            this._menuControlReleaseTimer = null;
        }
        if (this._menuFrameId !== null) {
            cancelAnimationFrame(this._menuFrameId);
            this._menuFrameId = null;
        }
        this._suppressOutsideCloseForMenuControls = false;

        this._activeContext = null;
    }

    async _handleVolumeChange(peerId, userId, volume) {
        const resolvedUserId = this._resolveUserIdForPeer(peerId, userId || '');
        this.logger?.client.debug('[ContextMenuManager] Volume change:', {
            peerId,
            userId: resolveLoggedUserId(resolvedUserId, userId),
            volume
        });

        // Apply volume change immediately to audio element
        await this.setPeerVolume(peerId, volume);

        // Save volume setting to cache and database - requires valid userId
        if (!resolvedUserId) {
            this.logger?.client.error('[ContextMenuManager] Cannot persist peer volume without a userId', { peerId });
            return;
        }

        try {
            const userVolumeManager = this.getUserVolumeManager();
            if (userVolumeManager) {
                const serverProfileId = (this.getActiveServerProfileId() || '');
                if (!serverProfileId) {
                    throw new Error('ContextMenuManager requires an active server profile before saving peer volume');
                }
                // Get current mute state to preserve it
                const currentSettings = userVolumeManager.getUserVolume({ serverProfileId, userId: resolvedUserId });
                const isMuted = currentSettings?.isMuted || false;
                await userVolumeManager.setUserVolume({
                    serverProfileId,
                    userId: resolvedUserId,
                    volumeLevel: volume,
                    isMuted
                });
                this.logger?.client.debug('[ContextMenuManager] Saved peer volume', {
                    userId: resolvedUserId,
                    volume
                });
            }
        } catch (error) {
            this.logger?.client.error('[ContextMenuManager] Failed to save user volume:', error);
        }

        // Keep the peer list icon in sync with mute state without replacing the SVG renderer.
        const muteButton = document.querySelector(`.mute-button[data-peer-id="${peerId}"]`);
        if (muteButton) {
            const serverProfileId = (this.getActiveServerProfileId() || '');
            const settings = resolvedUserId && serverProfileId
                ? this.getUserVolumeManager()?.getUserVolume({ serverProfileId, userId: resolvedUserId })
                : null;
            this._setPeerMuteButtonIcon(muteButton, settings?.isMuted === true);
        }
    }

    async _handleEditAction(action, editContext, editGeneration) {
        this.logger?.client.debug('[ContextMenuManager] Edit action:', action);

        const selectedText = editContext.selectedText;
        const targetElement = editContext.targetElement;
        const targetDocument = targetElement?.ownerDocument || this._document;
        const editStillOwned = () => !this._destroyed && this._editGeneration === editGeneration;

        try {
            switch (action) {
                case 'cut':
                    if (targetElement && editContext.isEditable && selectedText) {
                        const selectionStillOwned = captureCutSelection(targetElement, selectedText);
                        const copied = await this.electronBridge.clipboardWriteText(selectedText).catch((error) => {
                            this.logger?.client.warn('[ContextMenuManager] Cut clipboard write rejected', error);
                            return false;
                        });
                        if (!editStillOwned()) {
                            return;
                        }
                        if (copied !== true) {
                            this.logger?.client.warn('[ContextMenuManager] Cut kept the selection because the clipboard write failed');
                            this.showAlert(CUT_NOT_COPIED_NOTICE);
                            return;
                        }
                        if (!selectionStillOwned()) {
                            return;
                        }
                        targetElement.focus();
                        if (!selectionStillOwned()) {
                            return;
                        }
                        targetDocument.execCommand('delete');
                        this.logger?.client.debug('[ContextMenuManager] Cut selection to clipboard');
                    }
                    break;

                case 'copy':
                    // Use the stored selection text (captured when menu opened)
                    if (selectedText) {
                        // Use Electron's clipboard API (through preload.js)
                        if (this.electronBridge?.clipboardWriteText) {
                            const success = await this.electronBridge.clipboardWriteText(selectedText);
                            if (success) {
                                this.logger?.client.debug('[ContextMenuManager] Copied selection to clipboard via Electron');
                            } else {
                                this.logger?.client.warn('[ContextMenuManager] Electron clipboard write failed');
                            }
                        } else {
                            // Fallback to navigator.clipboard (may fail in Electron)
                            this.logger?.client.warn('[ContextMenuManager] Electron clipboard not available, trying navigator.clipboard');
                            await navigator.clipboard.writeText(selectedText);
                        }
                    }
                    break;

                case 'paste':
                    if (targetElement && editContext.isEditable && editStillOwned()) {
                        targetElement.focus();
                        const pasteResult = await this.electronBridge.clipboardPaste(() => {
                            if (!editStillOwned() || !targetElement.isConnected) return false;
                            targetElement.focus();
                            return targetDocument.activeElement === targetElement;
                        });
                        if (!pasteResult.success && editStillOwned()) {
                            const logLevel = isExpectedPreconditionError(pasteResult) ? 'debug' : 'error';
                            this.logger?.client[logLevel]('[ContextMenuManager] Paste refused:', pasteResult.code);
                            targetDocument.defaultView.alert(`Could not paste: ${pasteResult.error}. Click the text field and press Ctrl+V (Command+V on Mac) to paste.`);
                        }
                    }
                    break;

                case 'selectAll':
                    if (targetElement) {
                        targetElement.focus();
                        targetDocument.execCommand('selectAll');
                    }
                    break;
            }
        } catch (error) {
            this.logger?.client.error('[ContextMenuManager] Edit action failed:', error);
        }
    }

    // Cleanup method
    destroy() {
        if (this._destroyed) {
            return;
        }
        this._destroyed = true;
        this._editGeneration += 1;
        this._closeMenu();

        clearTimeout(this._longPressTimer);
        this._longPressTimer = null;
        this._clearLongPressSuppression();
        this._document.removeEventListener('contextmenu', this._boundDocumentContextMenu);
        this._document.removeEventListener('keydown', this._boundDocumentKeyDown);
        this._document.removeEventListener('touchstart', this._boundDocumentTouchStart, { passive: true });
        this._document.removeEventListener('touchend', this._boundDocumentTouchEnd);
        this._document.removeEventListener('touchmove', this._boundDocumentTouchMove, { passive: true });
        this._document.removeEventListener('click', this._boundDocumentClick, { capture: true });

        if (this.menuElement && this.menuElement.parentNode) {
            this.menuElement.parentNode.removeChild(this.menuElement);
        }
        this.menuElement = null;

        this.logger?.client.debug('[ContextMenuManager] Destroyed');
    }
}

export default ContextMenuManager;

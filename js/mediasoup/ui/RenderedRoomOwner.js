import { describeVoiceCommandResult } from '../../client-v2/shared/commandResultCopy.js';
function _createRoomButtonDomId(roomId) {
    return `room-button-${encodeURIComponent(String(roomId ?? ''))}`;
}

import { EventEmitter } from '../core/EventEmitter.js';
import { createRoomListRow, presentRoomRowMediaNeedsRejoin } from './createRoomListRow.js';
import { isExpectedPreconditionError } from '../../client-v2/shared/preconditionErrorCodes.js';
import { isExpectedRoomJoinFailure } from '../../client-v2/shared/roomJoinFailureClassification.js';

function normalizeString(value) {
    return (value ?? '');
}

function resolveAuthenticatedImageCurrentSrc(img) {
    const currentSrc = normalizeString(img.currentSrc);
    if (currentSrc) {
        return currentSrc;
    }
    const attributeSrc = normalizeString(img.getAttribute?.('src'));
    if (attributeSrc) {
        return attributeSrc;
    }
    return normalizeString(img.src);
}

function isObjectUrl(value) {
    return normalizeString(value).startsWith('blob:');
}

function resolveRoomClientRoomId(roomClient) {
    const stateRoomId = normalizeString(roomClient?.stateManager?.roomId);
    if (stateRoomId) {
        return stateRoomId;
    }
    const roomId = normalizeString(roomClient?.roomId);
    if (roomId) {
        return roomId;
    }
    return null;
}

function resolveLocalPeerId({ explicitPeerId, getClientId, activeVoiceSession, room }) {
    const roomId = normalizeString(room?.roomId);
    const activeSessionRoomId = normalizeString(resolveRoomClientRoomId(activeVoiceSession));
    if (roomId && activeSessionRoomId && roomId === activeSessionRoomId) {
        const sessionPeerId = normalizeString(activeVoiceSession?._peerId);
        if (sessionPeerId) {
            return sessionPeerId;
        }

        const statePeerId = normalizeString(activeVoiceSession?.stateManager?.peerId);
        if (statePeerId) {
            return statePeerId;
        }
    }

    const explicit = normalizeString(explicitPeerId);
    if (explicit) {
        return explicit;
    }

    const roomPeerId = normalizeString(room?._peerId ?? room?.peerId);
    if (roomPeerId) {
        return roomPeerId;
    }

    const sessionPeerId = normalizeString(activeVoiceSession?._peerId);
    if (sessionPeerId) {
        return sessionPeerId;
    }

    const statePeerId = normalizeString(activeVoiceSession?.stateManager?.peerId);
    if (statePeerId) {
        return statePeerId;
    }

    return normalizeString(getClientId?.());
}


function findRoomById(roomsData, roomId) {
    const normalizedRoomId = normalizeString(roomId);
    return (roomsData ?? []).find((entry) => normalizeString(entry?.roomId) === normalizedRoomId) ?? null;
}


function resolveRoomButtonName(roomButton, roomId) {
    const roomNameText = normalizeString(roomButton.querySelector('.room-name')?.textContent);
    if (roomNameText) {
        return roomNameText;
    }
    const buttonText = normalizeString(roomButton.textContent);
    if (buttonText) {
        return buttonText;
    }
    return normalizeString(roomId);
}

function resolveUnreadAnchorMessageId(clickedUnreadBadge) {
    const firstUnreadMessageId = normalizeString(clickedUnreadBadge.dataset?.firstUnreadMessageId);
    if (firstUnreadMessageId) {
        return firstUnreadMessageId;
    }
    return normalizeString(clickedUnreadBadge.dataset?.mentionMessageId);
}

export class RenderedRoomOwner extends EventEmitter {
    constructor(dependencies) {
        super();
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('RenderedRoomOwner requires a dependencies object');
        }

        const requiredFunctions = [
            'getPeerUIManager',
            'getClientId',
            'getActiveVoiceSession',
            'getVoiceLifecycleSnapshot',
            'getRoomDirectorySnapshot',
            'getConnectionGeneration',
            'getTabManager',
            'getChatUI',
            'getClientV2VoiceState',
            'joinVoiceRoomCommand',
            'leaveVoiceRoomCommand',
            'joinTextRoom',
            'getCurrentUserId'
        ];
        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`RenderedRoomOwner requires function dependency: ${fnName}`);
            }
        }

        this.logger = dependencies.logger;
        this.getPeerUIManager = dependencies.getPeerUIManager;
        this.getClientId = dependencies.getClientId;
        this.getActiveVoiceSession = dependencies.getActiveVoiceSession;
        this.getVoiceLifecycleSnapshot = dependencies.getVoiceLifecycleSnapshot;
        this.getRoomDirectorySnapshot = dependencies.getRoomDirectorySnapshot;
        this.getConnectionGeneration = dependencies.getConnectionGeneration;
        this.getTabManager = dependencies.getTabManager;
        this.getChatUI = dependencies.getChatUI;
        this.getClientV2VoiceState = dependencies.getClientV2VoiceState;
        this.joinVoiceRoomCommand = dependencies.joinVoiceRoomCommand;
        this.leaveVoiceRoomCommand = dependencies.leaveVoiceRoomCommand;
        this.joinTextRoom = dependencies.joinTextRoom;
        this.getCurrentUserId = dependencies.getCurrentUserId;
        this._roomListElements = new Map();
        this._roomListRenderCache = new Map();
        this._voiceJoinNotice = null;
        this._roomRenderCache = new Map();
        this._roomListDelegates = new Map();
        this._renderedShareProducerIdsByRoom = new Map();
        this._destroyed = false;
        this._renderOperationGeneration = 0;
        this._deferredRenderDepth = 0;
        this._deferredRoomsListRender = null;
        this._lastRenderedDirectoryRevision = 0;
        this._lastRenderedConnectionGeneration = 0;
        this._peerActionClickListenerAttached = false;
        this._peerActionClickDiagnostics = {
            source: 'RenderedRoomOwner.peerActionClick',
            attached: false,
            attachCount: 0,
            documentClickCount: 0,
            matchedClickCount: 0,
            dispatchAttemptCount: 0,
            dispatchSuccessCount: 0,
            dispatchErrorCount: 0,
            lastAttachedAt: null,
            lastClick: null,
            lastDispatch: null,
            lastError: null
        };
        this._boundPeerActionClickHandler = (event) => {
            this._peerActionClickDiagnostics.documentClickCount += 1;

            let peerActionButton = null;
            try {
                peerActionButton = typeof event?.target?.closest === 'function'
                    ? event.target.closest('.watch-share-button, .watch-webcam-button, .mute-button')
                    : null;
            } catch (error) {
                this._recordPeerActionClickError('resolve-target', error);
                throw error;
            }

            if (!peerActionButton) {
                return;
            }

            this._peerActionClickDiagnostics.matchedClickCount += 1;
            this._peerActionClickDiagnostics.lastClick = this._describePeerActionClick(event, peerActionButton);
            event.stopPropagation();
            event.preventDefault();
            this._handlePeerActionButtonClick(peerActionButton);
        };
        this._attachPeerActionClickListener();
    }

    _attachPeerActionClickListener() {
        if (this._peerActionClickListenerAttached) {
            return;
        }
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
            return;
        }

        document.addEventListener('click', this._boundPeerActionClickHandler);
        this._peerActionClickListenerAttached = true;
        this._peerActionClickDiagnostics.attached = true;
        this._peerActionClickDiagnostics.attachCount += 1;
        this._peerActionClickDiagnostics.lastAttachedAt = new Date().toISOString();
        this.logger.client.debug('[RenderedRoomOwner] Peer action document click listener attached');
    }

    _describePeerActionButton(buttonElement) {
        return {
            className: String(buttonElement?.className || ''),
            producerId: String(buttonElement?.dataset?.producerId || ''),
            peerId: String(buttonElement?.dataset?.peerId || ''),
            watchRoomId: String(buttonElement?.dataset?.watchRoomId || ''),
            peerDisplayNamePresent: Boolean(String(buttonElement?.dataset?.peerDisplayName || '').trim()),
            peerActionClickOwner: String(buttonElement?.dataset?.peerActionClickOwner || '')
        };
    }

    _describePeerActionClick(event, buttonElement) {
        return {
            capturedAt: new Date().toISOString(),
            eventType: String(event?.type || ''),
            eventPhase: event?.eventPhase ?? null,
            defaultPreventedBeforeHandler: event?.defaultPrevented === true,
            targetTagName: String(event?.target?.tagName || ''),
            targetClassName: String(event?.target?.className || ''),
            button: this._describePeerActionButton(buttonElement)
        };
    }

    _recordPeerActionClickError(stage, error) {
        this._peerActionClickDiagnostics.dispatchErrorCount += 1;
        this._peerActionClickDiagnostics.lastError = {
            capturedAt: new Date().toISOString(),
            stage,
            name: error?.name || 'Error',
            message: error?.message || String(error)
        };
        this.logger.client.error(`[RenderedRoomOwner] Peer action click ${stage} failed:`, error);
    }

    _handlePeerActionButtonClick(peerActionButton) {
        const capturedAt = new Date().toISOString();
        const peerUIManager = this.getActiveVoiceSession()?.peerUIManager || this.getPeerUIManager();
        const dispatch = {
            capturedAt,
            button: this._describePeerActionButton(peerActionButton),
            hasPeerUIManager: Boolean(peerUIManager),
            peerUIManagerClassName: String(peerUIManager?.constructor?.name || ''),
            hasHandlePeerActionButton: typeof peerUIManager?.handlePeerActionButton === 'function'
        };

        if (!peerUIManager || typeof peerUIManager.handlePeerActionButton !== 'function') {
            const error = new Error('RenderedRoomOwner requires PeerUIManager.handlePeerActionButton for peer action clicks');
            this._recordPeerActionClickError('dispatch-contract', error);
            throw error;
        }

        this._peerActionClickDiagnostics.dispatchAttemptCount += 1;
        try {
            peerUIManager.handlePeerActionButton(peerActionButton);
            this._peerActionClickDiagnostics.dispatchSuccessCount += 1;
        } catch (error) {
            this._recordPeerActionClickError('dispatch-call', error);
            throw error;
        } finally {
            this._peerActionClickDiagnostics.lastDispatch = dispatch;
        }
    }

    _getRoomListElement(cacheKey, elementId) {
        const cachedElement = this._roomListElements.get(cacheKey);
        if (cachedElement && cachedElement.isConnected !== false) {
            return cachedElement;
        }

        const element = document.getElementById(elementId);
        if (element) {
            this._roomListElements.set(cacheKey, element);
        } else {
            this._roomListElements.delete(cacheKey);
        }
        return element || null;
    }

    _setRoomListContent(cacheKey, element, contentElement) {
        if (!element) {
            return false;
        }

        const signature = contentElement?.outerHTML || '';
        const liveSignature = element.firstElementChild?.outerHTML || '';
        if (this._roomListRenderCache.get(cacheKey) === signature && liveSignature === signature) {
            return false;
        }

        this._replaceElementChildrenPreservingAuthenticatedImages(element, contentElement);
        this._roomListRenderCache.set(cacheKey, signature);
        this._roomRenderCache.clear();
        return true;
    }

    _captureAuthenticatedImageState(rootElement) {
        if (!rootElement || typeof rootElement.querySelectorAll !== 'function') {
            return new Map();
        }

        const preservedImages = new Map();
        const images = rootElement.querySelectorAll('img[data-auth-src]');
        for (const img of images) {
            const authSrc = normalizeString(img.dataset?.authSrc);
            const currentSrc = resolveAuthenticatedImageCurrentSrc(img);
            if (!authSrc || !currentSrc) {
                continue;
            }
            if (isObjectUrl(currentSrc)) {
                const cachedBlobUrl = this._getCachedAuthenticatedImageSrc(authSrc);
                if (cachedBlobUrl !== currentSrc) {
                    continue;
                }
            }

            preservedImages.set(authSrc, currentSrc);
        }

        return preservedImages;
    }

    _getCachedAuthenticatedImageSrc(authSrc) {
        const normalizedAuthSrc = String(authSrc || '').trim();
        if (!normalizedAuthSrc) {
            return '';
        }

        const chatUI = this.getChatUI();
        if (!chatUI || typeof chatUI.getCachedAuthenticatedBlobUrl !== 'function') {
            throw new Error('[RenderedRoomOwner] Chat UI requires getCachedAuthenticatedBlobUrl()');
        }
        const cachedBlobUrl = chatUI.getCachedAuthenticatedBlobUrl(normalizedAuthSrc);
        return String(cachedBlobUrl || '').trim();
    }

    _buildPreservedAuthenticatedImageState(rootElement) {
        const preservedImages = this._captureAuthenticatedImageState(
            typeof document !== 'undefined' ? document : null
        );

        const localImages = this._captureAuthenticatedImageState(rootElement);
        for (const [authSrc, currentSrc] of localImages.entries()) {
            preservedImages.set(authSrc, currentSrc);
        }

        return preservedImages;
    }

    _restoreAuthenticatedImageState(rootElement, preservedImages) {
        if (
            !rootElement
            || !(preservedImages instanceof Map)
            || typeof rootElement.querySelectorAll !== 'function'
        ) {
            return;
        }

        const images = rootElement.querySelectorAll('img[data-auth-src]');
        for (const img of images) {
            const authSrc = String(img.dataset?.authSrc || '').trim();
            if (!authSrc) {
                continue;
            }

            const restoredSrc = preservedImages.get(authSrc) || this._getCachedAuthenticatedImageSrc(authSrc);
            if (!restoredSrc) {
                continue;
            }

            img.setAttribute('src', restoredSrc);
            img.dataset.loaded = 'true';
        }
    }

    _replaceElementChildrenPreservingAuthenticatedImages(element, ...children) {
        const preservedImages = this._buildPreservedAuthenticatedImageState(element);
        element.replaceChildren(...children);
        this._restoreAuthenticatedImageState(element, preservedImages);
    }

    _replaceElementPreservingAuthenticatedImages(currentElement, nextElement) {
        const preservedImages = this._buildPreservedAuthenticatedImageState(currentElement);
        currentElement.parentNode?.replaceChild(nextElement, currentElement);
        this._restoreAuthenticatedImageState(nextElement, preservedImages);
    }

    _beginDeferredRenderTransaction() {
        this._deferredRenderDepth += 1;
    }

    _endDeferredRenderTransaction(generation = this._renderOperationGeneration) {
        if (this._deferredRenderDepth > 0) {
            this._deferredRenderDepth -= 1;
        }

        if (this._deferredRenderDepth > 0) {
            return;
        }

        this._flushDeferredRenders(generation);
    }

    _cancelDeferredRenderTransaction(generation = this._renderOperationGeneration) {
        if (this._deferredRenderDepth > 0) {
            this._deferredRenderDepth -= 1;
        }

        if (this._deferredRenderDepth === 0) {
            // A snapshot deferred during a failed join is still the newest
            // sidebar state; dropping it would freeze the list until the
            // next broadcast.
            this._flushDeferredRenders(generation);
        }
    }

    async _waitForJoinRenderSettle() {
        await Promise.resolve();

        if (typeof requestAnimationFrame !== 'function') {
            return;
        }

        // Bound the wait for the room view to settle.
        await new Promise((resolve) => {
            const timeoutId = setTimeout(resolve, 250);
            requestAnimationFrame(() => {
                clearTimeout(timeoutId);
                resolve();
            });
        });
    }

    _flushDeferredRenderState() {
        this._deferredRoomsListRender = null;
    }

    _flushDeferredRenders(generation = this._renderOperationGeneration) {
        const deferredRoomsListRender = this._deferredRoomsListRender;
        this._flushDeferredRenderState();
        if (
            deferredRoomsListRender
            && !this._destroyed
            && generation === this._renderOperationGeneration
        ) {
            this._renderRoomsListNow(deferredRoomsListRender);
            this._syncActiveVoiceRoomRows();
        }
    }

    _sortPeersForRender(peers, localPeerId = '') {
        const normalizedLocalPeerId = (localPeerId || '');
        const collator = new Intl.Collator(undefined, {
            sensitivity: 'base',
            numeric: true
        });

        return [...(Array.isArray(peers) ? peers : [])]
            .filter((peer) => {
                const peerId = (peer?.id || '');
                return peerId && !peerId.startsWith('ghost_');
            })
            .sort((left, right) => {
                const leftPeerId = (left?.id || '');
                const rightPeerId = (right?.id || '');
                const leftIsSelf = normalizedLocalPeerId && leftPeerId === normalizedLocalPeerId;
                const rightIsSelf = normalizedLocalPeerId && rightPeerId === normalizedLocalPeerId;

                if (leftIsSelf !== rightIsSelf) {
                    return leftIsSelf ? -1 : 1;
                }

                const leftName = String(left?.displayName || '').trim();
                const rightName = String(right?.displayName || '').trim();
                const byDisplayName = collator.compare(leftName, rightName);
                if (byDisplayName !== 0) {
                    return byDisplayName;
                }

                const leftUserId = (left?.userId || '');
                const rightUserId = (right?.userId || '');
                const byUserId = collator.compare(leftUserId, rightUserId);
                if (byUserId !== 0) {
                    return byUserId;
                }

                return collator.compare(leftPeerId, rightPeerId);
            });
    }

    _hydrateAuthenticatedImages(rootElement) {
        if (!rootElement) {
            return;
        }

        const chatUI = this.getChatUI();
        if (typeof chatUI?.loadAuthenticatedImagesWithin !== 'function') {
            return;
        }

        Promise.resolve(chatUI.loadAuthenticatedImagesWithin(rootElement)).catch((error) => {
            this.logger?.client?.warn?.('[RenderedRoomOwner] Failed to hydrate room-list avatars', error);
        });
    }

    _getDeclaredRoomId(room) {
        const roomId = room?.roomId;
        const normalizedRoomId = (roomId || '');
        if (!normalizedRoomId) {
            throw new Error('[RenderedRoomOwner] Room payload is missing canonical roomId');
        }
        return normalizedRoomId;
    }

    _getDeclaredRoomType(room) {
        const roomType = String(room?.roomType || '').trim().toLowerCase();
        if (!roomType) {
            throw new Error(`[RenderedRoomOwner] Room ${this._getDeclaredRoomId(room)} is missing canonical roomType`);
        }
        if (!['voice', 'text', 'forum'].includes(roomType)) {
            throw new Error(`[RenderedRoomOwner] Room ${this._getDeclaredRoomId(room)} has invalid roomType "${roomType}"`);
        }
        return roomType;
    }

    _isTextRoom(room) {
        const roomType = this._getDeclaredRoomType(room);
        return roomType === 'text';
    }

    _isForumRoom(room) {
        return this._getDeclaredRoomType(room) === 'forum';
    }

    _getRoomDisplayName(room) {
        const privateTitle = this._derivePrivateConversationTitle(room);
        if (privateTitle) {
            return privateTitle;
        }
        return room?.name || 'Channel';
    }

    // operation: direct private conversations show the other member's
    // display name. Private groups keep their stored name regardless of count.
    _derivePrivateConversationTitle(room) {
        if (!room || room.isPrivate !== true || room.privateRoomKind !== 'direct' || !Array.isArray(room.members)) {
            return null;
        }
        const currentUserId = (this.getCurrentUserId() ?? '');
        if (!currentUserId) {
            return null;
        }
        const otherMember = room.members.find((member) => (member?.userId ?? '') !== currentUserId);
        const otherName = String(otherMember?.displayName ?? '').trim();
        return otherName || null;
    }

    // True when the current user is the OWNER of this private room.
    _isPrivateRoomOwner(room) {
        if (!room || room.isPrivate !== true || !Array.isArray(room.members)) {
            return false;
        }
        const currentUserId = (this.getCurrentUserId() ?? '');
        if (!currentUserId) {
            return false;
        }
        const self = room.members.find((member) => (member?.userId ?? '') === currentUserId);
        return self?.role === 'owner';
    }

    _getClientV2VoiceState() {
        const voiceState = this.getClientV2VoiceState();
        if (!voiceState || typeof voiceState !== 'object') {
            throw new Error('[RenderedRoomOwner] Client V2 voice state selector returned invalid state');
        }
        return voiceState;
    }

    _getCurrentRoomId() {
        const clientV2Voice = this._getClientV2VoiceState();
        const activeRoomIdValue = clientV2Voice.activeRoomId == null ? '' : clientV2Voice.activeRoomId;
        const clientV2RoomId = (activeRoomIdValue);
        const voiceOwner = (clientV2Voice.owner ?? '');
        if (voiceOwner.startsWith('client-v2-')) {
            return clientV2RoomId ? clientV2RoomId : null;
        }

        const roomClient = this.getActiveVoiceSession();
        return resolveRoomClientRoomId(roomClient);
    }

    _isActiveVoiceRoom(roomId, roomType) {
        if (!roomId || roomType !== 'voice') {
            return false;
        }
        return String(this._getCurrentRoomId() || '') === String(roomId);
    }

    _isMediaNeedsRejoinRoom(roomId, roomType) {
        if (roomType !== 'voice') return false;
        const voice = this._getClientV2VoiceState();
        if (this._isActiveVoiceRoom(roomId, roomType)) return voice.state === 'needs-rejoin';
        return voice.retirements.some(retirement => retirement.session.roomId === roomId
            && (retirement.local.state === 'failed' || retirement.peerReceipt.state === 'failed'));
    }

    renderVoiceMediaState() {
        const activeRoomId = normalizeString(this._getCurrentRoomId());

        document.querySelectorAll('.room-row').forEach((rowElement) => {
            const roomId = normalizeString(rowElement.querySelector('button[data-room-id]')?.dataset?.roomId);
            presentRoomRowMediaNeedsRejoin(document, rowElement, this._isMediaNeedsRejoinRoom(roomId, 'voice'));
            this._roomRenderCache.delete(activeRoomId);
            this._roomListRenderCache.delete('voice');
        });
    }

    _syncActiveVoiceRoomRows() {
        const activeRoomId = (this._getCurrentRoomId() || '');
        let changed = false;
        const rows = document.querySelectorAll('.room-row.active-voice-room');
        rows.forEach((rowElement) => {
            const roomButton = rowElement.querySelector('button[data-room-id]');
            const roomId = (roomButton?.dataset?.roomId || '');
            if (roomId && activeRoomId && roomId === activeRoomId) {
                return;
            }

            rowElement.classList.remove('active-voice-room');
            presentRoomRowMediaNeedsRejoin(document, rowElement, this._isMediaNeedsRejoinRoom(roomId, 'voice'));
            roomButton?.classList?.remove('active-room-button');
            rowElement.querySelectorAll('.room-leave-button').forEach((element) => element.remove());
            if (roomId) {
                this._roomRenderCache.delete(roomId);
            }
            changed = true;
        });
        if (changed) {
            this._roomListRenderCache.delete('voice');
            this._roomListRenderCache.delete('text');
            this._roomListRenderCache.delete('forum');
        }
    }

    _createEmptyRoomListMessage(message) {
        const wrapper = document.createElement('div');
        wrapper.className = 'no-rooms-message';

        const paragraph = document.createElement('p');
        paragraph.textContent = message;
        wrapper.appendChild(paragraph);

        return wrapper;
    }



    _validateRenderInput(renderInput) {
        const directory = renderInput?.directory;
        if (
            !renderInput
            || renderInput.source !== 'client-v2-room-render-input-v1'
            || !Object.isFrozen(renderInput)
            || !directory
            || directory.source !== 'client-v2-room-directory-state'
            || directory.version !== 1
            || !Object.isFrozen(directory)
            || !Number.isSafeInteger(directory.revision)
            || directory.revision < 1
            || !Number.isSafeInteger(directory.connectionGeneration)
            || directory.connectionGeneration < 0
            || !Array.isArray(directory.rooms)
            || !Object.isFrozen(directory.rooms)
            || !Array.isArray(directory.classificationRefusedRooms)
            || !Object.isFrozen(directory.classificationRefusedRooms)
        ) {
            throw new Error('[RenderedRoomOwner] render requires an immutable revisioned directory input');
        }
        return renderInput;
    }

    _isRenderInputCurrent(renderInput) {
        const directory = renderInput.directory;
        const currentConnectionGeneration = Number(this.getConnectionGeneration());
        return directory.connectionGeneration === currentConnectionGeneration
            && directory.revision >= this._lastRenderedDirectoryRevision;
    }

    renderRoomsList(renderInput) {
        const validatedInput = this._validateRenderInput(renderInput);
        if (!this._isRenderInputCurrent(validatedInput)) {
            this.logger.client.debug('[RenderedRoomOwner] Ignored stale room render input', {
                revision: validatedInput.directory.revision,
                connectionGeneration: validatedInput.directory.connectionGeneration,
                currentConnectionGeneration: Number(this.getConnectionGeneration())
            });
            return false;
        }
        if (this._deferredRenderDepth > 0) {
            this._deferredRoomsListRender = validatedInput;
            return false;
        }
        this._renderRoomsListNow(validatedInput);
        return true;
    }

    _renderRoomsListNow(renderInput) {
        const validatedInput = this._validateRenderInput(renderInput);
        if (!this._isRenderInputCurrent(validatedInput)) {
            return false;
        }
        const { directory, clientId } = validatedInput;
        const allRooms = directory.rooms;
        this._lastRenderedDirectoryRevision = directory.revision;
        this._lastRenderedConnectionGeneration = directory.connectionGeneration;
        this.logger.client.debug('Rendering consolidated rooms list:', {
            roomCount: allRooms.length,
            clientId,
            directoryRevision: directory.revision,
            connectionGeneration: directory.connectionGeneration
        });

        const voiceRooms = [];
        const textRooms = [];
        const privateRooms = [];
        const forumRooms = [];

        allRooms.forEach(room => {
            const roomType = this._getDeclaredRoomType(room);
            this.logger.client.debug('Room type detection:', {
                roomName: this._getRoomDisplayName(room),
                roomType
            });

            if (this._isTextRoom(room)) {
                if (room.isPrivate === true) {
                    this.logger.client.debug('Adding to private conversations:', this._getRoomDisplayName(room));
                    privateRooms.push(room);
                } else {
                    this.logger.client.debug('Adding to text rooms:', this._getRoomDisplayName(room));
                    textRooms.push(room);
                }
            } else if (this._isForumRoom(room)) {
                this.logger.client.debug('Adding to forum rooms:', this._getRoomDisplayName(room));
                forumRooms.push(room);
            } else {
                this.logger.client.debug('Adding to voice rooms:', this._getRoomDisplayName(room));
                voiceRooms.push(room);
            }
        });

        this.logger.client.debug('Room separation results:', {
            voiceRoomsCount: voiceRooms.length,
            textRoomsCount: textRooms.length,
            forumRoomsCount: forumRooms.length,
            voiceRooms: voiceRooms.map((room) => this._getRoomDisplayName(room)),
            textRooms: textRooms.map((room) => this._getRoomDisplayName(room)),
            forumRooms: forumRooms.map((room) => this._getRoomDisplayName(room))
        });

        const refusedVoiceRooms = directory.classificationRefusedRooms
            .filter((refusal) => refusal.pinned.roomType === 'voice');
        const voiceListElement = this._getRoomListElement('voice', 'listRooms');
        if (voiceListElement) {
            const voiceContent = voiceRooms.length === 0 && refusedVoiceRooms.length === 0
                ? this._createEmptyRoomListMessage('No voice rooms available.')
                : (() => {
                    const listElement = document.createElement('ul');
                    voiceRooms.forEach((room) => {
                        listElement.appendChild(this._renderRoom(room, clientId, 'voice'));
                    });
                    refusedVoiceRooms.forEach((refusal) => {
                        listElement.appendChild(this._renderClassificationRefusedVoiceRoom(refusal));
                    });
                    return listElement;
                })();

            this._setRoomListContent('voice', voiceListElement, voiceContent);
            if (voiceRooms.length === 0) {
                this._setupRoomEventListeners(voiceListElement, [], clientId);
            } else {
                this._setupRoomEventListeners(voiceListElement, voiceRooms, clientId);
            }
            this._hydrateAuthenticatedImages(voiceListElement);
        }

        const textListElement = this._getRoomListElement('text', 'textRoomsList');
        if (textListElement) {
            const textContent = textRooms.length === 0
                ? this._createEmptyRoomListMessage('No text rooms available.')
                : (() => {
                    const listElement = document.createElement('ul');
                    textRooms.forEach((room) => {
                        listElement.appendChild(this._renderRoom(room, clientId));
                    });
                    return listElement;
                })();

            this._setRoomListContent('text', textListElement, textContent);
            if (textRooms.length === 0) {
                this._setupRoomEventListeners(textListElement, [], clientId);
            } else {
                this._setupRoomEventListeners(textListElement, textRooms, clientId);
            }
            this._hydrateAuthenticatedImages(textListElement);
        }

        const privateListElement = this._getRoomListElement('private', 'privateConversationsList');
        if (privateListElement) {
            const privateContent = privateRooms.length === 0
                ? this._createEmptyRoomListMessage('No private conversations yet.')
                : (() => {
                    const listElement = document.createElement('ul');
                    privateRooms.forEach((room) => {
                        listElement.appendChild(this._renderRoom(room, clientId));
                    });
                    return listElement;
                })();

            this._setRoomListContent('private', privateListElement, privateContent);
            if (privateRooms.length === 0) {
                this._setupRoomEventListeners(privateListElement, [], clientId);
            } else {
                this._setupRoomEventListeners(privateListElement, privateRooms, clientId);
            }
            this._hydrateAuthenticatedImages(privateListElement);
        }

        const forumListElement = this._getRoomListElement('forum', 'forumRoomsList');
        if (forumListElement) {
            const forumContent = forumRooms.length === 0
                ? this._createEmptyRoomListMessage('No forums available.')
                : (() => {
                    const listElement = document.createElement('ul');
                    forumRooms.forEach((room) => {
                        listElement.appendChild(this._renderRoom(room, clientId));
                    });
                    return listElement;
                })();

            this._setRoomListContent('forum', forumListElement, forumContent);
            if (forumRooms.length === 0) {
                this._setupRoomEventListeners(forumListElement, [], clientId);
            } else {
                this._setupRoomEventListeners(forumListElement, forumRooms, clientId);
            }
            this._hydrateAuthenticatedImages(forumListElement);
        }

        this._syncRenderedScreenShareProducersForRooms(allRooms);
        this._syncActiveVoiceRoomRows();
        this.emit('roomsListRendered', { rooms: allRooms, clientId });
        // Each render rebuilds the unread badge elements blank; the badge
        // owner (conversation shell) re-projects store unread state onto the
        // fresh DOM when this fires.
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
            window.dispatchEvent(new CustomEvent('speakeasy:rooms-list-rendered', {
                detail: { roomCount: allRooms.length, clientId: String(clientId ?? '') }
            }));
        }
    }

    _getScreenShareProducerIdsFromPeers(peers = []) {
        const producerIds = new Set();

        for (const peer of Array.isArray(peers) ? peers : []) {
            const producers = Array.isArray(peer?.producers) ? peer.producers : [];
            for (const producer of producers) {
                const producerId = (producer?.id || '');
                if (!producerId) {
                    continue;
                }

                const isScreenShare = producer?.kind === 'video'
                    && producer?.appData?.share === true;
                if (isScreenShare) {
                    producerIds.add(producerId);
                }
            }
        }

        return producerIds;
    }

    _syncRenderedScreenShareProducersForRooms(rooms = []) {
        const nextRoomIds = new Set();

        for (const room of Array.isArray(rooms) ? rooms : []) {
            const roomId = this._getDeclaredRoomId(room);
            nextRoomIds.add(roomId);
            this._renderedShareProducerIdsByRoom.set(roomId, this._getScreenShareProducerIdsFromPeers(room?.peers || []));
        }

        for (const roomId of Array.from(this._renderedShareProducerIdsByRoom.keys())) {
            if (!nextRoomIds.has(roomId)) {
                this._renderedShareProducerIdsByRoom.delete(roomId);
            }
        }
    }

    _emitScreenShareActionAvailability(room, peersList, roomRoot) {
        const roomId = this._getDeclaredRoomId(room);
        const activeRoomId = (this._getCurrentRoomId() || '');
        if (!roomId || roomId !== activeRoomId) {
            this._renderedShareProducerIdsByRoom.set(roomId, this._getScreenShareProducerIdsFromPeers(peersList));
            return;
        }

        const previousProducerIds = this._renderedShareProducerIdsByRoom.get(roomId) || new Set();
        const nextProducerIds = this._getScreenShareProducerIdsFromPeers(peersList);
        this._renderedShareProducerIdsByRoom.set(roomId, nextProducerIds);

        for (const producerId of nextProducerIds) {
            if (previousProducerIds.has(producerId)) {
                continue;
            }

            const watchButton = roomRoot?.querySelector?.(`.watch-share-button[data-producer-id="${producerId}"]`) || null;
            if (!watchButton) {
                continue;
            }

            this.emit('screenShareActionAvailable', {
                roomId,
                roomName: room?.name || '',
                producerId
            });
        }
    }

    _renderRoom(room, clientId, explicitRoomType = null) {
        const roomId = this._getDeclaredRoomId(room);
        const roomName = this._getRoomDisplayName(room);
        const roomType = explicitRoomType || this._getDeclaredRoomType(room);
        const canManagePrivateMembers = room?.isPrivate === true && this._isTextRoom(room);
        const peerUIManager = this.getActiveVoiceSession()?.peerUIManager || this.getPeerUIManager();
        if (!peerUIManager || typeof peerUIManager.renderPeer !== 'function') {
            throw new Error('[RenderedRoomOwner] PeerUIManager.renderPeer is required');
        }
        const peers = this._sortPeersForRender(
            room.peers || [],
            resolveLocalPeerId({
                explicitPeerId: clientId,
                getClientId: this.getClientId,
                activeVoiceSession: this.getActiveVoiceSession?.()
            })
        );
        const peerElements = peers.map((peer) => {
            const roomClient = this.getActiveVoiceSession();
            const localPeerId = resolveLocalPeerId({
                explicitPeerId: clientId,
                getClientId: this.getClientId,
                activeVoiceSession: roomClient
            });
            return peerUIManager.renderPeer(peer, peer.id === localPeerId, roomId, roomName);
        });

        return createRoomListRow({
            documentObject: document,
            roomId,
            roomButtonDomId: _createRoomButtonDomId(roomId),
            roomName,
            roomType,
            roomTypeIcon: this.getRoomTypeIcon(roomType),
            canJoin: room.canJoin,
            joinNotice: this._voiceJoinNotice?.roomId === roomId ? this._voiceJoinNotice : null,
            isActiveVoiceRoom: this._isActiveVoiceRoom(roomId, roomType),
            peerElements,
            canManagePrivateMembers,
            mediaNeedsRejoin: this._isMediaNeedsRejoinRoom(roomId, roomType),
            onLeaveRoom: (button) => this._handleLeaveRoomClick(button)
        });
    }

    _renderClassificationRefusedVoiceRoom(refusal) {
        const classificationRefusal = Object.freeze({
            roomId: refusal.roomId,
            text: describeVoiceCommandResult({ disposition: 'refused', reason: 'room-classification-refused' }, 'join').text
        });
        return createRoomListRow({
            documentObject: document,
            roomId: refusal.roomId,
            roomButtonDomId: _createRoomButtonDomId(refusal.roomId),
            roomName: refusal.name,
            roomType: 'voice',
            roomTypeIcon: this.getRoomTypeIcon('voice'),
            canJoin: false,
            joinNotice: classificationRefusal,
            classificationRefusal,
            isActiveVoiceRoom: this._isActiveVoiceRoom(refusal.roomId, 'voice'),
            mediaNeedsRejoin: this._isMediaNeedsRejoinRoom(refusal.roomId, 'voice'),
            onLeaveRoom: (button) => this._handleLeaveRoomClick(button)
        });
    }

    _setupRoomEventListeners(listElement, rooms, clientId) {
        this._attachPeerActionClickListener();

        const existingDelegate = this._roomListDelegates.get(listElement);
        if (existingDelegate) {
            if (existingDelegate.context) {
                existingDelegate.context.rooms = rooms;
                existingDelegate.context.clientId = clientId;
            }
            existingDelegate.rooms = rooms;
            existingDelegate.clientId = clientId;
            return listElement;
        }

        const delegateContext = {
            rooms,
            clientId
        };

        const inputHandler = (event) => {
            const peerUIManager = this.getActiveVoiceSession()?.peerUIManager || this.getPeerUIManager();
            if (!peerUIManager || typeof peerUIManager.handlePeerInteraction !== 'function') {
                throw new Error('[RenderedRoomOwner] PeerUIManager.handlePeerInteraction is required');
            }
            peerUIManager.handlePeerInteraction(event);
        };

        const clickHandler = async (e) => {
            try {
                const leaveRoomButton = e.target.closest('.room-leave-button');
                if (leaveRoomButton) {
                    e.stopPropagation();
                    e.preventDefault();
                    await this._handleLeaveRoomClick(leaveRoomButton);
                    return;
                }

                const manageButton = e.target.closest('.private-room-manage-button');
                if (manageButton) {
                    e.stopPropagation();
                    e.preventDefault();
                    this._handlePrivateRoomManageClick(manageButton, delegateContext.rooms);
                    return;
                }

                const badge = e.target.closest('.unread-badge');
                if (badge) {
                    e.stopPropagation();
                    e.preventDefault();
                    await this._handleRoomClick(e, delegateContext.rooms, delegateContext.clientId);
                    return;
                }

                // Handle room button clicks
                await this._handleRoomClick(e, delegateContext.rooms, delegateContext.clientId);
            } catch (error) {
                if (isExpectedRoomJoinFailure(error)) {
                    this.logger.client.debug('[RenderedRoomOwner] Room list click handler failed:', error);
                } else {
                    this.logger.client.error('[RenderedRoomOwner] Room list click handler failed:', error);
                }

            }
        };

        // Set up event delegation for all interactions
        listElement.addEventListener('input', inputHandler);
        listElement.addEventListener('click', clickHandler);

        this._roomListDelegates.set(listElement, {
            context: delegateContext,
            ...delegateContext,
            inputHandler,
            clickHandler
        });

        this.logger.client.debug('Room event listeners setup complete');
        return listElement;
    }


    _presentVoiceJoinNotice(roomId, text) {
        this._voiceJoinNotice = { roomId, text };
        this._roomRenderCache.delete(roomId);
        this._roomListRenderCache.delete('voice');
        const button = document.getElementById(_createRoomButtonDomId(roomId));
        const info = button?.querySelector('.room-info');
        if (info) {
            let notice = info.querySelector('.room-join-notice');
            if (!notice) {
                notice = document.createElement('p');
                notice.className = 'room-join-notice';
                notice.setAttribute('role', 'status');
                info.appendChild(notice);
            }
            notice.textContent = text;
        }
    }

    async _handleLeaveRoomClick(leaveRoomButton) {
        const roomId = (leaveRoomButton?.dataset?.leaveRoomId || '');
        const currentRoomId = (this._getCurrentRoomId() || '');

        if (!roomId || roomId !== currentRoomId) {
            this._syncActiveVoiceRoomRows();
            return;
        }

        this.emit('roomLeaveRequested', { roomId });
        leaveRoomButton.disabled = true;
        try {
            const result = await this.leaveVoiceRoomCommand({ roomId });
            const copy = describeVoiceCommandResult(result, 'leave');
            if (copy) this._presentVoiceJoinNotice(roomId, copy.text);
            else this._renderRoomAfterVoiceLeave(roomId);
        } catch (error) {
            leaveRoomButton.disabled = false;
            throw error;
        }
    }

    // The per-row "manage" affordance surfaces the room's member roster to the renderer-level
    // membership modal via a DOM CustomEvent. Carries the members so the modal needs no fetch.
    _handlePrivateRoomManageClick(manageButton, rooms) {
        const roomId = (manageButton?.dataset?.managePrivateRoomId || '');
        if (!roomId) {
            return;
        }
        const room = (Array.isArray(rooms) ? rooms : [])
            .find((entry) => (entry?.roomId ?? '') === roomId);
        const members = Array.isArray(room?.members) ? room.members : [];
        const currentUserId = (this.getCurrentUserId() ?? '');
        document.dispatchEvent(new CustomEvent('speakeasy:manage-private-conversation', {
            detail: { roomId, members, currentUserId, privateRoomKind: room.privateRoomKind, name: room.name }
        }));
    }

    _renderRoomAfterVoiceLeave(roomId) {
        const normalizedRoomId = normalizeString(roomId);
        if (!normalizedRoomId) {
            return;
        }
        const renderInput = this._currentDirectoryRenderInput();
        if (
            findRoomById(renderInput.directory.rooms, normalizedRoomId)
            || findRoomById(renderInput.directory.classificationRefusedRooms, normalizedRoomId)
        ) {
            this.renderRoomsList(renderInput);
        }
    }

    _renderActiveVoiceRoomFromSession(roomId) {
        const normalizedRoomId = normalizeString(roomId);
        const activeVoiceSession = this.getActiveVoiceSession();
        const activeSessionRoomId = normalizeString(resolveRoomClientRoomId(activeVoiceSession));
        if (!normalizedRoomId || activeSessionRoomId !== normalizedRoomId) {
            return;
        }
        const renderInput = this._currentDirectoryRenderInput();
        const listedRoom = findRoomById(renderInput.directory.rooms, normalizedRoomId);
        if (!listedRoom) {
            this.logger.client.debug('[RenderedRoomOwner] Active voice room is not authorized for directory presentation', {
                roomId: normalizedRoomId,
                directoryRevision: renderInput.directory.revision
            });
            return;
        }
        if (typeof activeVoiceSession.getPeerRenderSnapshot !== 'function') {
            throw new Error('[RenderedRoomOwner] Active VoiceSession is missing peer render authority');
        }
        const peers = activeVoiceSession.getPeerRenderSnapshot();
        this.updateRoom(listedRoom, peers, Object.freeze({
            source: 'voice-session-render-authority-v2',
            requestOwner: activeVoiceSession.requestOwner,
            roomId: activeVoiceSession.roomId,
            connectionGeneration: renderInput.directory.connectionGeneration
        }));
        this._syncActiveVoiceRoomRows();
    }

    async _handleRoomClick(event, rooms, clientId) {
        // Ensure we have a valid clientId
        const effectiveClientId = clientId || this.getClientId();

        if (!effectiveClientId) {
            this.logger.client.error('[RenderedRoomOwner] No valid clientId available for room switching');
            return;
        }

        this.logger.client.debug('[RenderedRoomOwner] Click event detected:', {
            target: event.target.tagName,
            classList: Array.from(event.target.classList || []),
            hasDataRoomId: !!event.target.dataset?.roomId,
            closestRoomButton: !!event.target.closest('[data-room-id]'),
            clientId: effectiveClientId
        });

        // Handle room button clicks (but exclude Watch Share buttons)
        if (event.target.closest('[data-room-id]') &&
            !event.target.classList.contains('watch-share-button') &&
            !event.target.closest('.watch-share-button')) {
            const roomButton = event.target.closest('[data-room-id]');
            const clickedUnreadBadge = event.target.closest('.unread-badge');
            const roomId = roomButton.dataset.roomId;

            const currentRoomId = this._getCurrentRoomId();
            const alreadyInRoom = String(currentRoomId) === String(roomId);
            this.logger.client.debug('[RenderedRoomOwner] Room button clicked:', {
                roomId,
                currentRoomId,
                alreadyInRoom,
                clientId: effectiveClientId
            });

            const room = rooms.find(r => r.roomId == roomId);

            if (alreadyInRoom && this._getClientV2VoiceState().state !== 'needs-rejoin') {
                const roomForRender = room ?? findRoomById(this.getRoomDirectorySnapshot()?.rooms, roomId);
                const roomName = roomForRender
                    ? this._getRoomDisplayName(roomForRender)
                    : resolveRoomButtonName(roomButton, roomId);
                const visibleRoomType = String(roomButton.dataset.roomType || '').trim().toLowerCase();
                const roomType = visibleRoomType ||
                    (roomForRender ? this._getDeclaredRoomType(roomForRender) : 'voice');
                if (roomType === 'voice') {
                    const tabManager = this.getTabManager();
                    if (!tabManager || typeof tabManager.switchToSubtab !== 'function') {
                        throw new Error('[RenderedRoomOwner] TabManager.switchToSubtab is required for active voice room focus');
                    }
                    tabManager.switchToSubtab('remoteStreams');
                }
                this._renderActiveVoiceRoomFromSession(roomId, roomName, roomType === 'text' ? 'voice' : roomType);
                this.logger.client.debug('Already in this room, not re-joining');
                return;
            }

            if (room) {
                const rId = room.roomId;
                const rName = this._getRoomDisplayName(room);
                const roomType = this._getDeclaredRoomType(room);

                this.logger.client.debug('[RenderedRoomOwner] Joining room:', {
                    rId,
                    rName,
                    roomType,
                    clientId: effectiveClientId
                });

                // Switch to appropriate subtab based on room type
                const tabManager = this.getTabManager();
                const chatUI = this.getChatUI();
                if (roomType === 'forum') {
                    this.logger.client.debug('[RenderedRoomOwner] Forum room clicked - switching to Forum subtab');
                    if (tabManager?.switchToSubtab) {
                        tabManager.switchToSubtab('forum');
                    }
                    const detail = {
                        roomId: rId,
                        roomName: rName,
                        openedFromUnreadBadge: Boolean(clickedUnreadBadge)
                    };
                    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
                        window.dispatchEvent(new CustomEvent('forum-room-open-requested', { detail }));
                    }
                    this.emit('forumRoomOpenRequested', detail);
                    return;
                }

                if (roomType === 'text') {
                    this.logger.client.debug('[RenderedRoomOwner] Text room clicked - switching to Text Chat subtab');
                    if (tabManager?.switchToSubtab) {
                        tabManager.switchToSubtab('textChat');
                    }

                    if (!chatUI?.gateway) {
                        throw new Error('[RenderedRoomOwner] Chat gateway is unavailable for text room switch');
                    }
                    try {
                        await this.joinTextRoom({
                            roomId: rId,
                            roomName: rName,
                            openedFromUnreadBadge: Boolean(clickedUnreadBadge),
                            openAnchorMessageId: clickedUnreadBadge
                                ? resolveUnreadAnchorMessageId(clickedUnreadBadge)
                                : null
                        });
                        this.logger.client.debug('[RenderedRoomOwner] Switched to text room conversation successfully');
                    } catch (error) {
                        if (isExpectedPreconditionError(error)) {
                            this.logger.client.debug('[RenderedRoomOwner] Failed to switch to text room conversation:', error);
                        } else {
                            this.logger.client.error('[RenderedRoomOwner] Failed to switch to text room conversation:', error);
                        }
                        throw error;
                    }
                    return; // Don't call room join for text-only rooms.
                }

                if (this._voiceJoinNotice) {
                    const previousNoticeRoomId = this._voiceJoinNotice.roomId;
                    document.getElementById(_createRoomButtonDomId(previousNoticeRoomId))?.querySelector('.room-join-notice')?.remove();
                    this._roomRenderCache.delete(previousNoticeRoomId);
                    this._roomListRenderCache.delete('voice');
                }
                this._voiceJoinNotice = null;
                if (typeof room.canJoin !== 'boolean') {
                    throw new Error(`[RenderedRoomOwner] Listed voice room ${rId} is missing canJoin`);
                }
                if (!room.canJoin) {
                    this._presentVoiceJoinNotice(rId, describeVoiceCommandResult({ disposition: 'refused', reason: 'server-refused' }, 'join').text);
                    this.logger.client.debug('[RenderedRoomOwner] Voice room join skipped: the directory records no join access', { roomId: rId });
                    return;
                }

                this.logger.client.debug('[RenderedRoomOwner] Voice room clicked - switching to Remote Streams subtab');
                if (tabManager?.switchToSubtab) {
                    tabManager.switchToSubtab('remoteStreams');
                }

                this.emit('roomJoinRequested', { roomId: rId, roomName: rName, roomType });
                const previousSession = this.getActiveVoiceSession();
                const previousRoom = { id: this._getCurrentRoomId(), name: previousSession?.roomName ?? '' };
                const renderOperationGeneration = this._renderOperationGeneration;
                this._beginDeferredRenderTransaction();
                let joinCompleted = false;
                let pendingNotice = null;
                try {
                    const result = await this.joinVoiceRoomCommand({
                        roomId: rId,
                        roomName: rName,
                        roomType,
                        onIdentityPending: () => {
                            if (this._destroyed || renderOperationGeneration !== this._renderOperationGeneration) return;
                            this._presentVoiceJoinNotice(rId, 'Setting up encryption…');
                            pendingNotice = this._voiceJoinNotice;
                        }
                    });
                    if (this._destroyed || renderOperationGeneration !== this._renderOperationGeneration) {
                        return;
                    }
                    if (result.disposition !== 'applied') {
                        const copy = describeVoiceCommandResult(result, 'join');
                        if (copy) this._presentVoiceJoinNotice(rId, copy.text + (previousSession && previousRoom.id && previousRoom.id !== rId && this.getActiveVoiceSession() !== previousSession ? ` You left ${previousRoom.name}.` : ''));
                        return;
                    }
                    await this._waitForJoinRenderSettle();
                    if (this._destroyed || renderOperationGeneration !== this._renderOperationGeneration) {
                        return;
                    }
                    joinCompleted = true;
                    this.logger.client.debug('[RenderedRoomOwner] Room join completed successfully');
                } catch (error) {
                    const level = isExpectedRoomJoinFailure(error) ? 'debug' : 'error';
                    this.logger.client[level]('[RenderedRoomOwner] Room join failed:', error);
                    throw error;
                } finally {
                    if (this._destroyed || renderOperationGeneration !== this._renderOperationGeneration) {
                        return;
                    }
                    if (pendingNotice && this._voiceJoinNotice === pendingNotice) {
                        this._voiceJoinNotice = null;
                        this._roomRenderCache.delete(rId);
                        this._roomListRenderCache.delete('voice');
                        document.getElementById(_createRoomButtonDomId(rId))?.querySelector('.room-join-notice')?.remove();
                    }
                    if (joinCompleted) {
                        this._endDeferredRenderTransaction(renderOperationGeneration);
                        this._renderActiveVoiceRoomFromSession(rId, rName, roomType);
                    } else {
                        this._cancelDeferredRenderTransaction(renderOperationGeneration);
                    }
                }
            } else if (findRoomById(this.getRoomDirectorySnapshot().classificationRefusedRooms, roomId)) {
                this.logger.client.debug('[RenderedRoomOwner] Voice room join skipped: the server listing contradicts the room classification', { roomId });
            } else {
                const error = new Error(`[RenderedRoomOwner] Room list click referenced missing room: ${roomId}`);
                error.code = 'CLIENT_V2_RENDER_AUTHORITY_STALE';
                error.roomId = roomId;
                this.logger.client.error('[RenderedRoomOwner] Room list click denied because directory authority no longer contains the room', {
                    roomId,
                    directoryRevision: this.getRoomDirectorySnapshot()?.revision ?? null,
                    connectionGeneration: Number(this.getConnectionGeneration())
                });
                throw error;
            }
        } else {
            this.logger.client.debug('[RenderedRoomOwner] Click was not on a room button');
        }
    }

    _currentDirectoryRenderInput() {
        return this._validateRenderInput(Object.freeze({
            source: 'client-v2-room-render-input-v1',
            directory: this.getRoomDirectorySnapshot(),
            clientId: normalizeString(this.getClientId())
        }));
    }

    _isRoomUpdateAuthorityCurrent(authority, roomId) {
        if (
            !authority
            || !Object.isFrozen(authority)
            || authority.source !== 'voice-session-render-authority-v2'
            || !Number.isSafeInteger(authority.connectionGeneration)
            || normalizeString(authority.roomId) !== roomId
            || !normalizeString(authority.requestOwner)
        ) {
            throw new Error('[RenderedRoomOwner] room update requires exact VoiceSession authority');
        }
        const lifecycle = this.getVoiceLifecycleSnapshot();
        return Number(this.getConnectionGeneration()) === authority.connectionGeneration
            && lifecycle?.connectionGeneration === authority.connectionGeneration
            && lifecycle?.session?.requestOwner === authority.requestOwner
            && normalizeString(lifecycle?.session?.roomId) === roomId;
    }

    updateRoom(room, peers, authority) {
        const roomId = this._getDeclaredRoomId(room);
        if (!this._isRoomUpdateAuthorityCurrent(authority, roomId)) {
            this.logger.client.debug('[RenderedRoomOwner] Ignored stale voice-room update', {
                roomId,
                requestOwner: normalizeString(authority?.requestOwner) || null,
                connectionGeneration: Number.isSafeInteger(authority?.connectionGeneration)
                    ? authority.connectionGeneration
                    : null
            });
            return false;
        }
        return this._updateRoomNow(room, peers);
    }

    _updateRoomNow(room, peers) {
        const immutablePeers = Array.isArray(peers) && Object.isFrozen(peers);
        const hasMutablePeer = immutablePeers && peers.some((peer) => {
            if (!peer || typeof peer !== 'object') {
                return true;
            }
            return !Object.isFrozen(peer);
        });
        if (!immutablePeers || hasMutablePeer) {
            throw new Error('[RenderedRoomOwner] room update requires an immutable peer snapshot');
        }
        const roomId = this._getDeclaredRoomId(room);
        const renderInput = this._currentDirectoryRenderInput();
        if (!this._isRenderInputCurrent(renderInput)) {
            return false;
        }
        const listedRoom = findRoomById(renderInput.directory.rooms, roomId);
        if (!listedRoom) {
            if (this.getActiveVoiceSession()?.hiddenRoom === true) {
                this.logger.client.debug('[RenderedRoomOwner] Skipped hidden voice-room presentation', { roomId });
                return false;
            }
            if (findRoomById(renderInput.directory.classificationRefusedRooms, roomId)) {
                this.logger.client.debug('[RenderedRoomOwner] Skipped peer presentation for a voice room whose listing was refused', { roomId });
                return false;
            }
            this.logger.client.error('[RenderedRoomOwner] Refused to render an unlisted voice room', {
                roomId,
                directoryRevision: renderInput.directory.revision,
                connectionGeneration: renderInput.directory.connectionGeneration
            });
            return false;
        }
        const peersList = this._sortPeersForRender(
            peers,
            resolveLocalPeerId({
                room: listedRoom,
                getClientId: this.getClientId,
                activeVoiceSession: this.getActiveVoiceSession?.()
            })
        );
        const roomForRender = {
            ...listedRoom,
            peerCount: peersList.length,
            peers: peersList
        };
        this._removeSelfFromOtherRooms(roomForRender);
        const roomButtonDomId = _createRoomButtonDomId(roomId);
        let roomButton = document.getElementById(roomButtonDomId);
        if (!roomButton) {
            this._renderRoomsListNow(renderInput);
            roomButton = document.getElementById(roomButtonDomId);
        }
        const roomLi = roomButton?.closest('li');
        if (!roomLi) {
            throw new Error(`[RenderedRoomOwner] Authorized room row construction failed: ${roomButtonDomId}`);
        }
        this._logPeerProducers(peersList);
        const roomElement = this._generateUpdatedRoomElement(roomForRender, peersList);
        const roomSignature = roomElement.outerHTML;
        if (this._roomRenderCache.get(roomId) !== roomSignature) {
            this._replaceElementPreservingAuthenticatedImages(roomLi, roomElement);
            this._roomRenderCache.set(roomId, roomSignature);
            this._hydrateAuthenticatedImages(roomElement);
            if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
                window.dispatchEvent(new CustomEvent('speakeasy:rooms-list-rendered', {
                    detail: { roomCount: 1, clientId: String(this.getClientId?.() ?? '') }
                }));
            }
        }
        const updatedRoomRoot = document.getElementById(roomButtonDomId)?.closest('li') || roomElement;
        this._emitScreenShareActionAvailability(roomForRender, peersList, updatedRoomRoot);
        this._syncActiveVoiceRoomRows();
        this.emit('roomUpdated', {
            room: roomForRender,
            peers: peersList,
            directoryRevision: renderInput.directory.revision,
            connectionGeneration: renderInput.directory.connectionGeneration
        });
        return true;
    }


    _removeSelfFromOtherRooms(currentRoom) {
        const currentRoomId = this._getDeclaredRoomId(currentRoom);
        document.querySelectorAll('button[data-room-id]').forEach(button => {
            const buttonRoomId = button.dataset.roomId;

            if (buttonRoomId !== String(currentRoomId)) {
                const roomLi = button.closest('li');
                if (roomLi) {
                    roomLi.querySelectorAll('ul > li').forEach(li => {
                        if (li.dataset.isSelf === 'true') {
                            li.remove();
                        }
                    });
                }
            }
        });
    }

    _logPeerProducers(peersList) {
        peersList.forEach(peer => {
            this.logger.client.debug(`[updateRoom] Peer ${peer.displayName || peer.id} producers:`,
                JSON.parse(JSON.stringify(peer.producers || [])));
        });
    }

    _generateUpdatedRoomElement(room, peersList) {
        const roomId = this._getDeclaredRoomId(room);
        const roomName = this._getRoomDisplayName(room);
        const roomType = this._getDeclaredRoomType(room);
        const peerUIManager = this.getActiveVoiceSession()?.peerUIManager || this.getPeerUIManager();
        if (!peerUIManager || typeof peerUIManager.renderPeer !== 'function') {
            throw new Error('[RenderedRoomOwner] PeerUIManager.renderPeer is required');
        }
        const peerElements = peersList.map((peer) => {
            const roomClient = this.getActiveVoiceSession();
            const localPeerId = resolveLocalPeerId({
                room,
                getClientId: this.getClientId,
                activeVoiceSession: roomClient
            });
            return peerUIManager.renderPeer(peer, peer.id === localPeerId, roomId, roomName || null);
        });
        return createRoomListRow({
            documentObject: document,
            roomId,
            roomButtonDomId: _createRoomButtonDomId(roomId),
            roomName,
            roomType,
            roomTypeIcon: this.getRoomTypeIcon(roomType),
            canJoin: room.canJoin,
            joinNotice: this._voiceJoinNotice?.roomId === roomId ? this._voiceJoinNotice : null,
            isActiveVoiceRoom: this._isActiveVoiceRoom(roomId, roomType),
            peerElements,
            mediaNeedsRejoin: this._isMediaNeedsRejoinRoom(roomId, roomType),
            onLeaveRoom: (button) => this._handleLeaveRoomClick(button)
        });
    }


    // Utility methods
    getRoomTypeIcon(roomType) {
        switch (roomType) {
            case 'text': return '💬';
            case 'forum': return '#';
            case 'voice':
            default: return 'V';
        }
    }

    getAllRoomElements() {
        return document.querySelectorAll('[data-room-id]');
    }


    resetPresentationState() {
        this._renderOperationGeneration += 1;
        for (const [listElement, delegate] of this._roomListDelegates.entries()) {
            listElement.removeEventListener('input', delegate.inputHandler);
            listElement.removeEventListener('click', delegate.clickHandler);
        }
        this._roomListDelegates.clear();
        for (const elementId of ['listRooms', 'textRoomsList', 'privateConversationsList', 'forumRoomsList']) {
            document.getElementById(elementId)?.replaceChildren();
        }
        this._roomListElements.clear();
        this._roomListRenderCache.clear();
        this._roomRenderCache.clear();
        this._renderedShareProducerIdsByRoom.clear();
        this._flushDeferredRenderState();
        this._deferredRenderDepth = 0;
        this._lastRenderedDirectoryRevision = 0;
        this._lastRenderedConnectionGeneration = 0;
    }

    destroy() {
        if (this._destroyed) {
            return;
        }
        this._destroyed = true;
        this.logger.client.debug('RenderedRoomOwner.destroy()');
        this.resetPresentationState();
        if (this._peerActionClickListenerAttached && typeof document !== 'undefined') {
            document.removeEventListener('click', this._boundPeerActionClickHandler);
            this._peerActionClickListenerAttached = false;
            this._peerActionClickDiagnostics.attached = false;
        }

        this.emit('destroy');
        this.removeAllListeners();
    }

    // Debug helpers
    getDebugInfo() {
        const directorySnapshot = this.getRoomDirectorySnapshot();
        return {
            roomElementsCount: this.getAllRoomElements().length,
            directoryRevision: directorySnapshot?.revision ?? null,
            directoryConnectionGeneration: directorySnapshot?.connectionGeneration ?? null,
            lastRenderedDirectoryRevision: this._lastRenderedDirectoryRevision,
            lastRenderedConnectionGeneration: this._lastRenderedConnectionGeneration,
            deferredRender: {
                depth: this._deferredRenderDepth,
                hasPendingRoomsListRender: Boolean(this._deferredRoomsListRender),
                pendingRoomsCount: this._deferredRoomsListRender?.directory?.rooms?.length ?? null,
                pendingRoomIds: Array.isArray(this._deferredRoomsListRender?.directory?.rooms)
                    ? this._deferredRoomsListRender.directory.rooms
                        .map((room) => String(room?.roomId ?? ''))
                        .filter(Boolean)
                    : null
            },
            roomListRenderCacheSize: this._roomListRenderCache.size,
            roomRenderCacheSize: this._roomRenderCache.size,
            peerActionClickDiagnostics: {
                ...this._peerActionClickDiagnostics,
                lastClick: this._peerActionClickDiagnostics.lastClick
                    ? { ...this._peerActionClickDiagnostics.lastClick }
                    : null,
                lastDispatch: this._peerActionClickDiagnostics.lastDispatch
                    ? { ...this._peerActionClickDiagnostics.lastDispatch }
                    : null,
                lastError: this._peerActionClickDiagnostics.lastError
                    ? { ...this._peerActionClickDiagnostics.lastError }
                    : null
            }
        };
    }
}

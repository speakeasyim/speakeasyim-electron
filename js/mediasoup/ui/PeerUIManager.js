import { describeVoiceCommandResult } from '../../client-v2/shared/commandResultCopy.js';
import { isMediaOperationRefusal, mediaRefusalMessage } from '../../../shared/mediaOperationRefusalContract.mjs';
import { EventEmitter } from '../core/EventEmitter.js';
import { isExpectedPreconditionError } from '../../client-v2/shared/preconditionErrorCodes.js';
import { WATCH_CLEANUP_FAILED_CODE } from '../../../shared/ghostConsumerDtoContract.mjs';

const WATCH_CLEANUP_FAILED_MESSAGE = "This screen didn't close cleanly the last time you watched it. That clears when you reconnect: disconnect from the server, reconnect, then watch again.";

const RENDERED_ROOM_OWNER = 'client-v2-rendered-room-owner';
const PEER_ACTION_BUTTON_CLASSES = Object.freeze([
    'watch-share-button',
    'watch-webcam-button',
    'mute-button'
]);

function resolveAvatarInitialsSource(displayName, defaultSource) {
    const normalizedDisplayName = String(displayName ?? '').trim();
    if (normalizedDisplayName) {
        return normalizedDisplayName;
    }

    const normalizedDefaultSource = String(defaultSource ?? '').trim();
    if (normalizedDefaultSource) {
        return normalizedDefaultSource;
    }

    return 'U';
}


export function buildPeerIdentityPresentation(peer, isSelf) {
    const peerId = peer.id;
    const displayName = peer.displayName || peerId;
    return Object.freeze({
        displayName,
        identityTitle: `${isSelf ? 'Current user' : 'Remote user'}: ${displayName}`
    });
}

export class PeerUIManager extends EventEmitter {
    constructor(dependencies) {
        super();
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('PeerUIManager requires a dependencies object');
        }
        this._destroyed = false;
        const requiredFunctions = [
            'getStateManager',
            'getCurrentRoomId',
            'getUserVolume',
            'setUserVolume',
            'setPeerVolume',
            'togglePeerMute',
            'getAuthenticatedAssetPath'
        ];
        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`PeerUIManager requires function dependency: ${fnName}`);
            }
        }

        if (typeof dependencies.consumeAndDisplayWebcamStream !== 'function') {
            throw new Error('PeerUIManager requires function dependency: consumeAndDisplayWebcamStream');
        }

        if (typeof dependencies.watchScreenShare !== 'function') {
            throw new Error('PeerUIManager requires function dependency: watchScreenShare');
        }

        this.logger = dependencies.logger;
        this.getStateManager = dependencies.getStateManager;
        this.getCurrentRoomId = dependencies.getCurrentRoomId;
        this.getUserVolume = dependencies.getUserVolume;
        this.setUserVolume = dependencies.setUserVolume;
        this.setPeerVolume = dependencies.setPeerVolume;
        this.togglePeerMute = dependencies.togglePeerMute;
        this.getAuthenticatedAssetPath = dependencies.getAuthenticatedAssetPath;
        this.consumeAndDisplayWebcamStream = dependencies.consumeAndDisplayWebcamStream;
        this.watchScreenShare = dependencies.watchScreenShare;
        this._delegationContainer = null;
        // speaking indicator: the current speaking set is applied both at
        // render time (rebuilds keep the state) and live between renders. The
        // TTL clear guarantees no username stays lit if a silence broadcast is
        // lost or the session drops mid-speech.
        this._speakingPeerIds = new Set();
        this._speakingClearTimer = null;
        // optimistic local self-speaking overlay, OR'd with the server
        // set so the sender's own highlight doesn't wait for the
        // AudioLevelObserver round trip. Has its own TTL guard.
        this._localSelfPeerId = null;
        this._localSelfSpeaking = false;
        this._localSelfSpeakingClearTimer = null;
        this._peerActionDiagnostics = {
            source: 'PeerUIManager.peerAction',
            eventCount: 0,
            watchShareStartCount: 0,
            watchShareSuccessCount: 0,
            watchShareErrorCount: 0,
            staleWatchShareCount: 0,
            watchWebcamStartCount: 0,
            watchWebcamSuccessCount: 0,
            watchWebcamErrorCount: 0,
            lastEvent: null,
            recentEvents: []
        };
        this._boundDelegatedInputHandler = (event) => {
            this.handlePeerInteraction(event);
        };
    }

    _recordPeerActionDiagnostic(stage, details = {}) {
        const event = {
            sequence: this._peerActionDiagnostics.eventCount + 1,
            capturedAt: new Date().toISOString(),
            stage,
            ...details
        };
        const recentEvents = this._peerActionDiagnostics.recentEvents.concat(event).slice(-40);
        this._peerActionDiagnostics = {
            ...this._peerActionDiagnostics,
            eventCount: event.sequence,
            lastEvent: event,
            recentEvents
        };
        this.logger?.client?.debug?.('[PeerUIManager] peer action diagnostic', event);
    }

    _recordPeerActionError(stage, error, details = {}) {
        this._recordPeerActionDiagnostic(stage, {
            ...details,
            error: {
                name: error?.name || 'Error',
                message: error?.message || String(error),
                code: error?.code || null
            }
        });
    }

    _isPeerActionButton(element) {
        if (!element?.classList) {
            return false;
        }
        return PEER_ACTION_BUTTON_CLASSES.some((className) => element.classList.contains(className));
    }

    _resolveAvatarUrl(peer) {
        const helper = this.getAuthenticatedAssetPath();
        return helper.normalizeUserAvatarAssetPath(peer?.avatarUrl) || null;
    }

    _getAvatarInitials(displayName, defaultSource = 'U') {
        const normalized = resolveAvatarInitialsSource(displayName, defaultSource);
        if (!normalized) {
            return 'U';
        }

        const words = normalized.split(/\s+/).filter(Boolean);
        if (words.length === 1) {
            return words[0].slice(0, 2).toUpperCase();
        }

        return `${words[0][0] || ''}${words[1][0] || ''}`.toUpperCase() || 'U';
    }

    _renderPeerAvatar(peer, displayName) {
        const avatarUrl = this._resolveAvatarUrl(peer);
        const initials = this._getAvatarInitials(displayName, peer?.id);
        const avatarElement = document.createElement('span');
        avatarElement.className = 'inline-user-avatar room-peer-avatar';
        avatarElement.setAttribute('aria-hidden', 'true');

        const fallbackElement = document.createElement('span');
        fallbackElement.className = 'inline-user-avatar-fallback';
        fallbackElement.textContent = initials;
        avatarElement.appendChild(fallbackElement);

        if (avatarUrl) {
            const imageElement = document.createElement('img');
            imageElement.className = 'inline-user-avatar-image';
            imageElement.alt = '';
            imageElement.dataset.authSrc = avatarUrl;
            avatarElement.appendChild(imageElement);
        }

        return avatarElement;
    }

    _createPeerActionButton({ className, dataset = {}, title, svgIcon }) {
        const button = document.createElement('button');
        button.className = className;
        button.type = 'button';
        button.title = title;
        button.innerHTML = svgIcon;
        button.dataset.clientV2Owner = RENDERED_ROOM_OWNER;
        button.dataset.peerActionClickOwner = 'room-ui-manager-document-bubble';

        for (const [key, rawValue] of Object.entries(dataset)) {
            button.dataset[key] = String(rawValue ?? '');
        }

        return button;
    }

    _getMuteButtonSvg(isMuted) {
        return isMuted
            ? '<svg class="pixel-icon" width="10" height="10" viewBox="0 0 12 12" fill="none"><path d="M6.5 11H5.5V10H4.5V9H5.5V3H4.5V2H5.5V1H6.5V11ZM4.5 9H3.5V8H4.5V9ZM3.5 5H2.5V7H3.5V8H1.5V4H3.5V5ZM4.5 4H3.5V3H4.5V4ZM8 3H9V4H8ZM9 4H10V5H9ZM10 5H11V7H10ZM9 7H10V8H9ZM8 8H9V9H8Z" fill="currentColor"/></svg>'
            : '<svg class="pixel-icon" width="10" height="10" viewBox="0 0 12 12" fill="none"><path d="M6.5 11H5.5V10H4.5V9H5.5V3H4.5V2H5.5V1H6.5V11ZM4.5 9H3.5V8H4.5V9ZM9.5 9H7.5V8H9.5V9ZM3.5 5H2.5V7H3.5V8H1.5V4H3.5V5ZM10.5 8H9.5V4H10.5V8ZM8.5 7H7.5V5H8.5V7ZM4.5 4H3.5V3H4.5V4ZM9.5 4H7.5V3H9.5V4Z" fill="currentColor"/></svg>';
    }

    _setMuteButtonIcon(buttonElement, isMuted) {
        if (!buttonElement) {
            return;
        }

        const nextSvg = isMuted
            ? (buttonElement.dataset.mutedSvg || this._getMuteButtonSvg(true))
            : (buttonElement.dataset.unmutedSvg || this._getMuteButtonSvg(false));

        if (buttonElement.innerHTML !== nextSvg) {
            buttonElement.innerHTML = nextSvg;
        }

        buttonElement.dataset.isMuted = isMuted ? 'true' : 'false';
    }

    _resolvePeerUserId(peerId, sourceElement = null) {
        const stateManager = this.getStateManager();
        const peer = stateManager?.getPeer(peerId);
        const stateUserId = typeof peer?.userId === 'string' ? peer.userId : '';
        if (stateUserId) {
            return stateUserId;
        }

        const sourceUserId = typeof sourceElement?.dataset?.userId === 'string'
            ? sourceElement.dataset.userId
            : '';
        if (sourceUserId) {
            return sourceUserId;
        }

        const peerElement = typeof sourceElement?.closest === 'function'
            ? sourceElement.closest('.room-peer-item')
            : null;
        const elementUserId = typeof peerElement?.dataset?.userId === 'string'
            ? peerElement.dataset.userId
            : '';
        if (elementUserId) {
            return elementUserId;
        }

        return '';
    }

    renderPeer(peer, isSelf, roomId, roomName = null) {
        const peerId = peer.id;
        const userId = peer.userId;
        const identityPresentation = buildPeerIdentityPresentation(peer, isSelf);
        const displayName = identityPresentation.displayName;
        const producers = peer.producers || [];

        // For non-self peers, userId is required for volume settings persistence
        if (!isSelf && !userId) {
            this.logger.client.error(`[PeerUIManager] ERROR: Missing userId for peer ${peerId}. Volume settings will not work correctly. Server must provide userId.`);
        }

        this.logger.client.debug('Rendering peer:', { peerId, userId, displayName, isSelf, producers });

        const peerElement = document.createElement('li');
        peerElement.className = 'room-peer-item';
        peerElement.dataset.clientV2Owner = RENDERED_ROOM_OWNER;
        peerElement.dataset.peerId = String(peerId ?? '');
        peerElement.dataset.userId = String(userId ?? '');
        peerElement.dataset.isSelf = isSelf ? 'true' : 'false';
        if (this._isPeerSpeaking(String(peerId ?? ''))) {
            peerElement.classList.add('speaking');
        }

        const identityElement = document.createElement('span');
        identityElement.className = 'room-peer-identity';
        identityElement.dataset.clientV2Owner = RENDERED_ROOM_OWNER;
        // Narrow-rail tiers collapse the row to the avatar alone; the title
        // keeps the display name reachable on hover there.
        identityElement.title = identityPresentation.identityTitle;
        identityElement.appendChild(this._renderPeerAvatar(peer, displayName));

        const nameElement = document.createElement('span');
        nameElement.className = 'peer-name room-peer-name';
        nameElement.dataset.clientV2Owner = RENDERED_ROOM_OWNER;
        nameElement.textContent = displayName;
        identityElement.appendChild(nameElement);

        peerElement.appendChild(identityElement);
        if (peer.mediaDeliveryFailures?.length) {
            const feedback = document.createElement('span');
            feedback.setAttribute('role', 'status');
            feedback.textContent = 'Some media is temporarily unavailable. Reconnecting automatically. You can also leave and rejoin.';
            peerElement.appendChild(feedback);
        }

        if (!isSelf) {
            const controlsElement = this._renderPeerControls(peer, roomId, roomName);
            if (controlsElement.childElementCount > 0) {
                peerElement.appendChild(controlsElement);
            }
        }

        return peerElement;
    }

    // apply the authoritative speaking set from the server's
    // voiceSpeakingState broadcast. Toggles the .speaking class on rendered
    // peer rows immediately and stores the set so full room re-renders keep
    // it. The TTL clear is the stuck-state guard: mute/disconnect/room-switch
    // all stop the broadcasts, so the highlight always dies within the TTL
    // even if the closing silence message never arrives.
    setSpeakingPeers(peerIds) {
        const nextSpeakingPeerIds = new Set(
            (Array.isArray(peerIds) ? peerIds : [])
                .map((peerId) => (peerId ?? ''))
                .filter(Boolean)
        );
        this._speakingPeerIds = nextSpeakingPeerIds;
        this._applySpeakingClasses();
        if (this._speakingClearTimer !== null) {
            clearTimeout(this._speakingClearTimer);
            this._speakingClearTimer = null;
        }
        if (nextSpeakingPeerIds.size > 0) {
            this._speakingClearTimer = setTimeout(() => {
                this._speakingClearTimer = null;
                this.setSpeakingPeers([]);
            }, 1500);
        }
    }

    // local optimistic self-speaking hint from the transmitting client's
    // own mic level signal — applied immediately so the sender doesn't wait
    // for the AudioLevelObserver round trip. The voiceSpeakingState broadcast
    // (setSpeakingPeers) remains authoritative and reconciles this within one
    // broadcast cycle; the local TTL guards against a stalled level stream
    // sticking the highlight.
    setLocalSelfSpeaking(peerId, isSpeaking) {
        this._localSelfPeerId = (peerId ?? '') || null;
        this._localSelfSpeaking = isSpeaking === true && this._localSelfPeerId !== null;
        if (this._localSelfSpeakingClearTimer !== null) {
            clearTimeout(this._localSelfSpeakingClearTimer);
            this._localSelfSpeakingClearTimer = null;
        }
        if (this._localSelfSpeaking) {
            this._localSelfSpeakingClearTimer = setTimeout(() => {
                this._localSelfSpeakingClearTimer = null;
                this._localSelfSpeaking = false;
                this._applySpeakingClasses();
            }, 1500);
        }
        this._applySpeakingClasses();
    }

    _isPeerSpeaking(peerId) {
        return this._speakingPeerIds.has(peerId)
            || (this._localSelfSpeaking && this._localSelfPeerId === peerId);
    }

    _applySpeakingClasses() {
        for (const element of document.querySelectorAll('.room-peer-item[data-peer-id]')) {
            element.classList.toggle('speaking', this._isPeerSpeaking(element.dataset.peerId));
        }
    }

    _renderPeerControls(peer, roomId, roomName = null) {
        const peerId = peer.id;
        const userId = peer.userId;
        const normalizedUserId = (typeof userId === 'string' && userId.trim() !== '') ? userId : '';
        const displayName = peer.displayName || peerId;

        // Use current room ID if roomId is not provided (for same-room peers)
        const effectiveRoomId = roomId || this.getCurrentRoomId();

        // userId is required for volume settings - error already logged in renderPeer()
        const savedSettings = userId
            ? (this.getUserVolume(userId) || { volumeLevel: 1.0, isMuted: false })
            : { volumeLevel: 1.0, isMuted: false };
        const mutedSvg = this._getMuteButtonSvg(true);
        const unmutedSvg = this._getMuteButtonSvg(false);

        this.logger.client.debug(`[PeerUIManager] Using cached volume for user ${userId}: ${savedSettings.volumeLevel}, muted: ${savedSettings.isMuted}`);

        const controls = document.createElement('span');
        controls.className = 'room-peer-actions';
        controls.dataset.clientV2Owner = RENDERED_ROOM_OWNER;

        this.getPeerProducers(peer, { kind: 'video', share: true }).forEach((producer) => {
            controls.appendChild(this._createPeerActionButton({
                className: 'watch-share-button',
                dataset: {
                    producerId: producer.id,
                    peerId,
                    peerDisplayName: displayName,
                    watchRoomId: effectiveRoomId,
                    roomName: roomName || ''
                },
                title: 'Watch Screen Share',
                svgIcon: '<svg class="pixel-icon" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path fill-rule="evenodd" clip-rule="evenodd" d="M2 1H10V2H11V10H10V11H2V10H1V2H2V1ZM2 3V9H10V3H2Z" fill="currentColor"/><path d="M5 4H7V5H5V4ZM4 5H5V6H4V5ZM7 5H8V6H7V5ZM3 6H4V7H3V6ZM8 6H9V7H8V6ZM5 6H7V8H5V6ZM4 7H5V8H4V7ZM7 7H8V8H7V7Z" fill="currentColor"/></svg>'
            }));
        });

        this.getPeerProducers(peer, { kind: 'video', share: false }).forEach((producer) => {
            controls.appendChild(this._createPeerActionButton({
                className: 'watch-webcam-button',
                dataset: {
                    producerId: producer.id,
                    peerId,
                    peerDisplayName: displayName
                },
                title: 'Watch Webcam',
                svgIcon: '<svg class="pixel-icon" width="12" height="12" viewBox="0 0 24 24" fill="none"><path d="M16 9H18V7H20V5H22V19H20V17H18V15H16V19H2V5H16V9ZM4 17H14V7H4V17Z" fill="currentColor"/></svg>'
            }));
        });

        controls.appendChild(this._createPeerActionButton({
            className: 'mute-button',
            dataset: {
                peerId,
                userId: normalizedUserId,
                mutedSvg,
                unmutedSvg,
                isMuted: savedSettings.isMuted ? 'true' : 'false'
            },
            title: 'Click to mute/unmute, right-click for volume',
            svgIcon: savedSettings.isMuted
                ? mutedSvg
                : unmutedSvg
        }));

        return controls;
    }

    handlePeerInteraction(event) {
        this.logger.client.debug('PeerUIManager.handlePeerInteraction():', event.type, event.target);
        const target = event?.target;

        if (event.type === 'input' && target?.classList?.contains('volume-slider')) {
            const peerId = target.dataset.peerId;
            const volume = parseFloat(target.value);
            this._handleVolumeChange(peerId, volume, target).catch((error) => {
                this.logger.client.error('[PeerUIManager] Failed to handle peer volume change:', error);
            });
        }
    }

    _dispatchPeerActionButton(buttonElement) {
        if (!buttonElement?.classList) {
            throw new Error('Peer action dispatch requires a button element');
        }

        const classList = buttonElement.classList;
        if (classList.contains('mute-button')) {
            const peerId = buttonElement.dataset.peerId;
            this.logger.client.debug('[PeerUIManager] Dispatching peer mute action', {
                hasPeerId: Boolean(peerId),
                peerActionClickOwner: buttonElement.dataset.peerActionClickOwner || ''
            });
            this._handleMuteToggle(peerId, buttonElement).catch((error) => {
                this.logger.client.error('[PeerUIManager] Failed to handle peer mute toggle:', error);
            });
            return;
        }

        if (classList.contains('watch-share-button')) {
            const producerId = buttonElement.dataset.producerId;
            const peerDisplayName = buttonElement.dataset.peerDisplayName;
            const roomId = buttonElement.dataset.watchRoomId;
            const roomName = buttonElement.dataset.roomName || '';
            this._recordPeerActionDiagnostic('watch-share-dispatch', {
                producerId,
                roomId,
                hasPeerDisplayName: Boolean(peerDisplayName),
                disabled: buttonElement.disabled === true
            });
            this.logger.client.debug('[PeerUIManager] Dispatching watch share action', {
                producerId,
                roomId,
                hasPeerDisplayName: Boolean(peerDisplayName),
                peerActionClickOwner: buttonElement.dataset.peerActionClickOwner || '',
                watchScreenShareAvailable: typeof this.watchScreenShare === 'function'
            });
            this._handleWatchShare(producerId, peerDisplayName, roomId, roomName, buttonElement).then((receipt) => {
                buttonElement.dispatchEvent(new CustomEvent('screen-share-action-settled', { detail: receipt }));
            }).catch((error) => {
                const message = error?.code === 'RATE_LIMIT_EXCEEDED'
                    ? 'Screen watching is temporarily rate limited. Wait a moment, then try again.'
                    : error?.code === WATCH_CLEANUP_FAILED_CODE ? WATCH_CLEANUP_FAILED_MESSAGE
                        : 'Unable to watch this screen. Check your connection and room access, then try again.';
                this._showPeerActionError(buttonElement, message);
                if (isExpectedPreconditionError(error)) {
                    this.logger.client.debug('[PeerUIManager] Watch share click refused on an expected connection precondition:', error);
                    return;
                }
                this.logger.client.error('[PeerUIManager] Failed to handle watch share click:', error);
            });
            return;
        }

        if (classList.contains('watch-webcam-button')) {
            const producerId = buttonElement.dataset.producerId;
            const peerDisplayName = buttonElement.dataset.peerDisplayName;
            this._recordPeerActionDiagnostic('watch-webcam-dispatch', {
                producerId,
                hasPeerDisplayName: Boolean(peerDisplayName),
                disabled: buttonElement.disabled === true
            });
            this.logger.client.debug('[PeerUIManager] Dispatching watch webcam action', {
                producerId,
                hasPeerDisplayName: Boolean(peerDisplayName),
                peerActionClickOwner: buttonElement.dataset.peerActionClickOwner || ''
            });
            this._handleWatchWebcam(producerId, peerDisplayName, buttonElement).catch((error) => {
                this._showPeerActionError(buttonElement, describeVoiceCommandResult({ disposition: 'failed' }, 'watch-webcam').text);
                if (isExpectedPreconditionError(error)) {
                    this.logger.client.debug('[PeerUIManager] Watch webcam click failed on an expected connection precondition:', error);
                    return;
                }
                this.logger.client.error('[PeerUIManager] Failed to handle watch webcam click:', error);
            });
            return;
        }

        throw new Error('Peer action button has no supported action class');
    }

    handlePeerActionButton(buttonElement) {
        if (!this._isPeerActionButton(buttonElement)) {
            throw new Error('PeerUIManager.handlePeerActionButton requires a supported peer action button');
        }

        this._dispatchPeerActionButton(buttonElement);
    }

    async _handleVolumeChange(peerId, volume, sourceElement = null) {
        this.logger.client.debug('Volume change for peer:', { peerId, volume });
        if (!peerId || !Number.isFinite(volume)) {
            this.logger.client.debug('[PeerUIManager] Ignoring volume change with invalid input', { peerId, volume });
            return;
        }

        const userId = this._resolvePeerUserId(peerId, sourceElement);
        if (!userId) {
            this.setPeerVolume(peerId, volume);
            this.emit('peerVolumeChanged', { peerId, volume });
            return;
        }

        this._applyToActivePersonPeers(userId, (activePeerId) => this.setPeerVolume(activePeerId, volume));
        const settings = this.getUserVolume(userId);
        await this._persistUserVolume(userId, volume, settings.isMuted, sourceElement, 'volume setting');
        this.emit('peerVolumeChanged', { peerId, volume });
    }

    async _handleMuteToggle(peerId, buttonElement) {
        this.logger.client.debug('Mute toggle for peer:', peerId);
        if (!peerId) {
            this.logger.client.debug('[PeerUIManager] Ignoring mute toggle with missing peerId');
            return;
        }

        const userId = this._resolvePeerUserId(peerId, buttonElement);
        if (!userId) {
            const requestedMuted = buttonElement?.dataset?.isMuted !== 'true';
            const appliedMuted = this.togglePeerMute(peerId, requestedMuted);
            const isMuted = typeof appliedMuted === 'boolean' ? appliedMuted : requestedMuted;
            this._setMuteButtonIcon(buttonElement, isMuted);
            this.emit('peerMuteToggled', { peerId, isMuted });
            return;
        }

        const settings = this.getUserVolume(userId);
        const isMuted = !settings.isMuted;
        this._applyToActivePersonPeers(userId, (activePeerId) => this.togglePeerMute(activePeerId, isMuted));
        for (const button of document.querySelectorAll('.mute-button[data-user-id]')) {
            if (button.dataset.userId === userId) this._setMuteButtonIcon(button, isMuted);
        }
        await this._persistUserVolume(userId, settings.volumeLevel, isMuted, buttonElement);
        this.emit('peerMuteToggled', { peerId, isMuted });
    }

    _applyToActivePersonPeers(userId, applyToPeer) {
        const stateManager = this.getStateManager();
        if (stateManager === null) {
            return;
        }
        for (const peer of stateManager.peers.values()) {
            if (peer.userId === userId) applyToPeer(peer.id);
        }
    }

    async _persistUserVolume(userId, volumeLevel, isMuted, buttonElement, settingName = 'mute') {
        try {
            await this.setUserVolume(userId, volumeLevel, isMuted);
            buttonElement?.parentElement?.querySelector('.screen-watch-action-error')?.remove();
        } catch (error) {
            if (error.code !== 'USER_VOLUME_PERSIST_FAILED') {
                this.logger.client.error('[PeerUIManager] Failed to update user volume:', error);
                return;
            }
            this._showPeerActionError(buttonElement, `Couldn't save this ${settingName}. It applies until you restart the app.`);
            const feedback = buttonElement?.parentElement?.querySelector('.screen-watch-action-error');
            if (!feedback) return;
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.textContent = 'Retry';
            retry.addEventListener('click', () => {
                const current = this.getUserVolume(userId);
                this._persistUserVolume(userId, current.volumeLevel, current.isMuted, buttonElement, settingName).catch((retryError) => {
                    this.logger.client.error('[PeerUIManager] Failed to retry user volume persistence:', retryError);
                });
            });
            feedback.appendChild(retry);
        }
    }

    _showPeerActionError(button, message) {
        const container = button?.parentElement;
        if (!container) return;
        let feedback = container.querySelector('.screen-watch-action-error');
        if (!feedback) {
            feedback = document.createElement('p');
            feedback.className = 'screen-watch-action-error';
            feedback.setAttribute('role', 'alert');
            container.appendChild(feedback);
        }
        feedback.textContent = message;
    }

    async _handleWatchShare(producerId, peerDisplayName, roomId, roomName = '', buttonElement = null) {
        this.logger.client.debug('[PeerUIManager] Watch share clicked', { producerId, peerDisplayName, roomId, roomName });
        this._peerActionDiagnostics = {
            ...this._peerActionDiagnostics,
            watchShareStartCount: this._peerActionDiagnostics.watchShareStartCount + 1
        };
        this._recordPeerActionDiagnostic('watch-share-start', {
            producerId,
            roomId,
            hasPeerDisplayName: Boolean(peerDisplayName),
            disabled: buttonElement?.disabled === true
        });

        if (!producerId || !peerDisplayName) {
            throw new Error('watch-share-button is missing producerId or peerDisplayName');
        }

        const effectiveRoomId = (roomId ?? '');
        if (!effectiveRoomId) {
            throw new Error('watch-share-button is missing watchRoomId');
        }

        if (buttonElement) {
            if (buttonElement.disabled === true) {
                this.logger.client.debug('[PeerUIManager] Ignoring duplicate watch share click while request is pending', {
                    producerId,
                    roomId: effectiveRoomId
                });
                this._recordPeerActionDiagnostic('watch-share-duplicate-ignored', {
                    producerId,
                    roomId: effectiveRoomId
                });
                return;
            }
            buttonElement.disabled = true;
        }

        try {
            buttonElement?.parentElement?.querySelector('.screen-watch-action-error')?.remove();
            const receipt = await this.watchScreenShare({
                roomId: effectiveRoomId,
                roomName: String(roomName ?? '').trim(),
                producerId,
                peerDisplayName
            });
            this._peerActionDiagnostics = {
                ...this._peerActionDiagnostics,
                watchShareSuccessCount: this._peerActionDiagnostics.watchShareSuccessCount + (receipt.status === 'admitted' ? 1 : 0),
                staleWatchShareCount: this._peerActionDiagnostics.staleWatchShareCount + (receipt.status === 'retired-target' ? 1 : 0)
            };
            this._recordPeerActionDiagnostic('watch-share-complete', {
                producerId,
                roomId: effectiveRoomId,
                status: receipt.status,
                requestId: receipt.requestId,
                connectionGeneration: receipt.connectionGeneration
            });
            if (isMediaOperationRefusal(receipt.result)) {
                this.logger.client.debug('[PeerUIManager] Watch request refused', receipt.result);
                this._showPeerActionError(buttonElement, mediaRefusalMessage(receipt.result));
            }
            if (receipt.status === 'retired-target') this._removeStaleScreenShareButtons(producerId);
            this.emit('watchShareClicked', { producerId, peerDisplayName, roomId: effectiveRoomId, roomName, status: receipt.status });
            return receipt;
        } catch (error) {
            this._peerActionDiagnostics = {
                ...this._peerActionDiagnostics,
                watchShareErrorCount: this._peerActionDiagnostics.watchShareErrorCount + 1
            };
            this._recordPeerActionError('watch-share-error', error, {
                producerId,
                roomId: effectiveRoomId
            });
            throw error;
        } finally {
            if (buttonElement?.isConnected) {
                buttonElement.disabled = false;
            }
        }

    }

    async _handleWatchWebcam(producerId, peerDisplayName, buttonElement = null) {
        this.logger.client.debug('Watch webcam clicked:', { producerId, peerDisplayName });
        this._peerActionDiagnostics = {
            ...this._peerActionDiagnostics,
            watchWebcamStartCount: this._peerActionDiagnostics.watchWebcamStartCount + 1
        };
        this._recordPeerActionDiagnostic('watch-webcam-start', {
            producerId,
            hasPeerDisplayName: Boolean(peerDisplayName)
        });

        if (!producerId || !peerDisplayName) {
            throw new Error('watch-webcam-button is missing producerId or peerDisplayName');
        }

        if (!this._hasCurrentWebcamProducer(producerId)) {
            this._removeStaleWebcamButtons(producerId);
            this.logger.client.debug('[PeerUIManager] Removed stale webcam watch button before request', {
                producerId
            });
            return;
        }

        if (document.querySelector(`.remote-item[data-producer-id="${producerId}"]`)) {
            this.logger.client.debug('[PeerUIManager] Webcam is already being watched', { producerId });
            return;
        }

        if (buttonElement?.isConnected) {
            buttonElement.disabled = true;
        }

        try {
            const result = await this.consumeAndDisplayWebcamStream(producerId, peerDisplayName);
            if (result.disposition !== 'applied') {
                this._peerActionDiagnostics.watchWebcamErrorCount += 1;
                this._recordPeerActionDiagnostic('watch-webcam-unapplied', { producerId, disposition: result.disposition, reason: result.reason });
                const copy = describeVoiceCommandResult(result, 'watch-webcam');
                if (copy) this._showPeerActionError(buttonElement, copy.text);
                return result;
            }
            this._peerActionDiagnostics = {
                ...this._peerActionDiagnostics,
                watchWebcamSuccessCount: this._peerActionDiagnostics.watchWebcamSuccessCount + 1
            };
            this._recordPeerActionDiagnostic('watch-webcam-complete', {
                producerId
            });
            this.emit('watchWebcamClicked', { producerId, peerDisplayName });
            return result;
        } catch (error) {
            this._peerActionDiagnostics = {
                ...this._peerActionDiagnostics,
                watchWebcamErrorCount: this._peerActionDiagnostics.watchWebcamErrorCount + 1
            };
            this._recordPeerActionError('watch-webcam-error', error, {
                producerId
            });
            throw error;
        } finally {
            if (buttonElement?.isConnected) {
                buttonElement.disabled = false;
            }
        }

    }

    _removeStaleScreenShareButtons(producerId) {
        const normalizedProducerId = (producerId ?? '');
        if (!normalizedProducerId) {
            return;
        }

        const buttons = document.querySelectorAll('.watch-share-button');
        buttons.forEach((button) => {
            if (button?.dataset?.producerId === normalizedProducerId) {
                button.remove();
            }
        });
    }

    _hasCurrentWebcamProducer(producerId) {
        const normalizedProducerId = (producerId ?? '');
        if (!normalizedProducerId) {
            return false;
        }

        const stateManager = this.getStateManager();
        const peers = stateManager?.peers;
        if (!(peers instanceof Map)) {
            return false;
        }

        for (const peer of peers.values()) {
            const producers = Array.isArray(peer?.producers) ? peer.producers : [];
            if (producers.some((producer) => (
                producer?.id === normalizedProducerId &&
                producer?.kind === 'video' &&
                producer?.appData?.producerType === 'webcam' &&
                producer?.appData?.share !== true
            ))) {
                return true;
            }
        }

        return false;
    }

    _removeStaleWebcamButtons(producerId) {
        const normalizedProducerId = (producerId ?? '');
        if (!normalizedProducerId) {
            return;
        }

        const buttons = document.querySelectorAll('.watch-webcam-button');
        buttons.forEach((button) => {
            if (button?.dataset?.producerId === normalizedProducerId) {
                button.remove();
            }
        });
    }

    // Utility methods for peer management

    getPeerProducers(peer, filterOptions = {}) {
        const { kind, share } = filterOptions;
        let producers = peer.producers || [];

        if (kind) {
            producers = producers.filter(p => p.kind === kind);
        }

        if (share !== undefined) {
            if (share) {
                producers = producers.filter(p => p.appData && p.appData.share === true);
            } else {
                producers = producers.filter(p => p.appData?.producerType === 'webcam');
            }
        }

        return producers;
    }

    // Cleanup
    cleanup() {
        this.logger.client.debug('PeerUIManager.cleanup()');

        if (this._delegationContainer) {
            this._delegationContainer.removeEventListener('input', this._boundDelegatedInputHandler);
            this._delegationContainer = null;
        }

        // Clear internal state
        this._activeStreams?.clear();
        this._videoElements?.clear();

        if (this._speakingClearTimer !== null) {
            clearTimeout(this._speakingClearTimer);
            this._speakingClearTimer = null;
        }
        if (this._localSelfSpeakingClearTimer !== null) {
            clearTimeout(this._localSelfSpeakingClearTimer);
            this._localSelfSpeakingClearTimer = null;
        }
        this._localSelfSpeaking = false;

        this.emit('cleanup');
    }

    /**
     * Final teardown: runs the reusable per-session cleanup once and releases
     * emitter subscribers. VoiceSession keeps calling cleanup() between
     * sessions; only application teardown calls destroy().
     */
    destroy() {
        if (this._destroyed) {
            return;
        }
        this._destroyed = true;
        this.cleanup();
        this.removeAllListeners();
    }

    // Debug helpers
    getDebugInfo() {
        const stateManager = this.getStateManager();
        return {
            managedPeers: stateManager?.peers?.size || 0,
            activeStreams: this._activeStreams?.size || 0,
            videoElements: this._videoElements?.size || 0,
            peerActionDiagnostics: {
                ...this._peerActionDiagnostics,
                recentEvents: this._peerActionDiagnostics.recentEvents.map((event) => ({ ...event })),
                lastEvent: this._peerActionDiagnostics.lastEvent
                    ? { ...this._peerActionDiagnostics.lastEvent }
                    : null
            }
        };
    }
}

export class MuteManager {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('MuteManager requires a dependencies object');
        }
        const requiredFunctions = [
            'getActiveVoiceSession',
            'addGlobalEventListener',
            'removeGlobalEventListener',
            'isExpectedPreconditionError'
        ];
        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`MuteManager requires function dependency: ${fnName}`);
            }
        }

        this.logger = dependencies.logger;
        this.elements = dependencies.elements;
        this.getActiveVoiceSession = dependencies.getActiveVoiceSession;
        this.addGlobalEventListener = dependencies.addGlobalEventListener;
        this.removeGlobalEventListener = dependencies.removeGlobalEventListener;
        this.isExpectedPreconditionError = dependencies.isExpectedPreconditionError;
        this._voiceSessionLifecycleEvents = ['joined', 'transportDisconnected', 'transportFailed', 'socketClosed', 'closed'];
        this._audioProducerLifecycleEvents = ['micEnabled', 'micDisabled', 'micMuted', 'micUnmuted', 'micTransmissionHeld', 'micUnavailable', 'audioCleanup'];
        this._manualMuteIntent = false;
        this._pushToTalkEnabled = false;
        this._pushToTalkMuteIntent = false;
        this._muteTransitionTail = Promise.resolve();
        this._destroyed = false;
        this._boundVoiceSession = null;
        this._boundAudioProducer = null;
        this._boundVoiceSessionLifecycleHandler = null;
        this._boundAudioProducerLifecycleHandler = null;
        
        this.setupEventListeners();
        this.setupGlobalEventListeners();
        this.refreshUI();
    }

    setupEventListeners() {
        // Store handler references for cleanup
        this._roomMuteClickHandler = () => {
            this.handleMuteClick().catch((error) => {
                const level = this.isExpectedPreconditionError(error) ? 'debug' : 'error';
                this.logger.client[level]('[MuteClick] Mute intent reconciliation failed:', error);
            });
        };

        // Room tab mute button
        if (this.elements.muteIconRoom) {
            this.elements.muteIconRoom.addEventListener('click', this._roomMuteClickHandler);
        }
    }

    setupGlobalEventListeners() {
        // Store handler references for cleanup
        this._micPausedHandler = () => {
            this.logger.client.debug('[MuteEvent] mic-paused event received, updating UI.');
            this.updateMuteButtonUI();
        };
        this._micResumedHandler = () => {
            this.logger.client.debug('[MuteEvent] mic-resumed event received, updating UI.');
            this.updateMuteButtonUI();
        };
        this._activeVoiceSessionChangedHandler = () => {
            this.logger.client.debug('[MuteEvent] active-voice-session-changed event received, updating UI.');
            this.updateMuteButtonUI();
        };

        // Listen for mute events from VoiceSession
        this.addGlobalEventListener('mic-paused', this._micPausedHandler);
        this.addGlobalEventListener('mic-resumed', this._micResumedHandler);
        this.addGlobalEventListener('active-voice-session-changed', this._activeVoiceSessionChangedHandler);
        this.refreshBindings();
    }

    refreshBindings(voiceSession = this.getActiveVoiceSession()) {
        const nextVoiceSession = voiceSession || null;
        if (this._boundVoiceSession !== nextVoiceSession) {
            this.detachVoiceSessionBindings();
            this._boundVoiceSession = nextVoiceSession;
            this.attachVoiceSessionBindings(nextVoiceSession);
        }

        const nextAudioProducer = nextVoiceSession?.audioProducer || null;
        if (this._boundAudioProducer !== nextAudioProducer) {
            this.detachAudioProducerBindings();
            this._boundAudioProducer = nextAudioProducer;
            this.attachAudioProducerBindings(nextAudioProducer);
        }
    }

    attachVoiceSessionBindings(voiceSession) {
        if (!voiceSession || typeof voiceSession.on !== 'function') {
            return;
        }

        if (!this._boundVoiceSessionLifecycleHandler) {
            this._boundVoiceSessionLifecycleHandler = () => {
                this.refreshBindings();
                this.updateMuteButtonUI();
                this.reconcileMuteIntent().catch((error) => {
                    this.logger.client.error('[MuteManager] Voice-session mute reconciliation failed:', error);
                });
            };
        }

        for (const eventName of this._voiceSessionLifecycleEvents) {
            voiceSession.on(eventName, this._boundVoiceSessionLifecycleHandler);
        }
    }

    detachVoiceSessionBindings() {
        if (!this._boundVoiceSession || typeof this._boundVoiceSession.off !== 'function' || !this._boundVoiceSessionLifecycleHandler) {
            this._boundVoiceSession = null;
            return;
        }

        for (const eventName of this._voiceSessionLifecycleEvents) {
            this._boundVoiceSession.off(eventName, this._boundVoiceSessionLifecycleHandler);
        }

        this._boundVoiceSession = null;
    }

    attachAudioProducerBindings(audioProducer) {
        if (!audioProducer || typeof audioProducer.on !== 'function') {
            return;
        }

        if (!this._boundAudioProducerLifecycleHandler) {
            this._boundAudioProducerLifecycleHandler = () => {
                this.updateMuteButtonUI();
                this.reconcileMuteIntent().catch((error) => {
                    this.logger.client.error('[MuteManager] Audio-producer mute reconciliation failed:', error);
                });
            };
        }

        for (const eventName of this._audioProducerLifecycleEvents) {
            audioProducer.on(eventName, this._boundAudioProducerLifecycleHandler);
        }
    }

    detachAudioProducerBindings() {
        if (!this._boundAudioProducer || typeof this._boundAudioProducer.off !== 'function' || !this._boundAudioProducerLifecycleHandler) {
            this._boundAudioProducer = null;
            return;
        }

        for (const eventName of this._audioProducerLifecycleEvents) {
            this._boundAudioProducer.off(eventName, this._boundAudioProducerLifecycleHandler);
        }

        this._boundAudioProducer = null;
    }

    _isLocalVoiceSession(voiceSession = this.getActiveVoiceSession()) {
        return Boolean(voiceSession?.roomId);
    }

    /**
     * Cleanup event listeners to prevent memory leaks
     */
    destroy() {
        this._destroyed = true;
        // Remove element click handlers
        if (this.elements.muteIconRoom && this._roomMuteClickHandler) {
            this.elements.muteIconRoom.removeEventListener('click', this._roomMuteClickHandler);
        }

        // Remove window event listeners
        if (this._micPausedHandler) {
            this.removeGlobalEventListener('mic-paused', this._micPausedHandler);
        }
        if (this._micResumedHandler) {
            this.removeGlobalEventListener('mic-resumed', this._micResumedHandler);
        }
        if (this._activeVoiceSessionChangedHandler) {
            this.removeGlobalEventListener('active-voice-session-changed', this._activeVoiceSessionChangedHandler);
        }
        this.detachAudioProducerBindings();
        this.detachVoiceSessionBindings();

        // Clear handler references
        this._roomMuteClickHandler = null;
        this._micPausedHandler = null;
        this._micResumedHandler = null;
        this._activeVoiceSessionChangedHandler = null;
        this._boundVoiceSessionLifecycleHandler = null;
        this._boundAudioProducerLifecycleHandler = null;

        this.logger.client.debug('[MuteManager] Cleanup complete');
    }

    updateMuteButtonUI() {
        this.logger.client.debug('[MuteUI] updateMuteButtonUI called.');
        this.refreshBindings();
        const roomClient = this.getActiveVoiceSession();
        const audioProducer = roomClient?.audioProducer || null;

        if (this._isLocalVoiceSession(roomClient) && audioProducer?.getTransmissionState() === 'unavailable') {
            this.setButtonState(false, false, 'fas fa-microphone-slash', 'Microphone unavailable. Click to try again');
            if (this.elements.roomMicStatus) this.elements.roomMicStatus.textContent = 'Unavailable';
            return;
        }

        if (this._isLocalVoiceSession(roomClient) && audioProducer && typeof audioProducer.isEnabled === 'function' && audioProducer.isEnabled()) {
            const isMuted = audioProducer.isMuted();
            const pushToTalkOwnsMute = this._pushToTalkEnabled;
            this.logger.client.debug(`[MuteUI] Audio producer state is: ${isMuted ? 'muted' : 'unmuted'}`);

            if (isMuted) {
                this.setButtonState(
                    false,
                    pushToTalkOwnsMute,
                    'fas fa-microphone-slash',
                    pushToTalkOwnsMute ? 'Push-to-talk controls the microphone' : 'Unmute microphone'
                );
                if (this.elements.roomMicStatus) this.elements.roomMicStatus.textContent = 'Muted';
            } else {
                this.setButtonState(
                    false,
                    pushToTalkOwnsMute,
                    'fas fa-microphone',
                    pushToTalkOwnsMute ? 'Push-to-talk controls the microphone' : 'Mute microphone'
                );
                if (this.elements.roomMicStatus) this.elements.roomMicStatus.textContent = 'On';
            }
            return;
        }

        this.logger.client.debug('[MuteUI] Active VoiceSession has no enabled AudioProducer. Disabling button.');
        this.setButtonState(false, true, 'fas fa-microphone', 'Join a voice room or call to mute');
        if (this.elements.roomMicStatus) this.elements.roomMicStatus.textContent = '';
    }

    _setButtonIcon(button, iconClass) {
        if (!button) {
            return;
        }

        const svgEl = button.querySelector('svg');
        if (svgEl) {
            const micUnmuted = 'M10 2H14V4H16V10H8V4H10ZM6 6H8V14H6ZM8 14H10V16H8ZM10 16H14V18H10ZM14 14H16V16H14ZM16 6H18V14H16ZM11 18H13V20H11ZM8 20H16V22H8Z';
            const micMuted = 'M10 2H14V4H16V10H8V4H10ZM6 6H8V14H6ZM8 14H10V16H8ZM10 16H14V18H10ZM14 14H16V16H14ZM16 6H18V14H16ZM11 18H13V20H11ZM8 20H16V22H8ZM2 20H4V22H2ZM4 18H6V20H4ZM6 16H8V18H6ZM10 12H12V14H10ZM12 10H14V12H12ZM14 8H16V10H14ZM18 4H20V6H18ZM20 2H22V4H20Z';
            const pathEl = svgEl.querySelector('path');
            if (pathEl) {
                pathEl.setAttribute('d', iconClass.includes('slash') ? micMuted : micUnmuted);
            }
        }
    }

    setButtonState(disabled, forceDisabled, iconClass, title) {
        if (this.elements.muteIconRoom) {
            this._setButtonIcon(this.elements.muteIconRoom, iconClass);
            this.elements.muteIconRoom.title = title;
            this.elements.muteIconRoom.disabled = forceDisabled || disabled;
        }
    }

    async handleMuteClick(source = 'Room') {
        this.logger.client.debug(`[MuteClick] ${source} tab mute button clicked.`);
        const roomClient = this.getActiveVoiceSession();
        const audioProducer = roomClient?.audioProducer || null;

        if (this._isLocalVoiceSession(roomClient) && audioProducer?.getTransmissionState() === 'unavailable') {
            await roomClient.retryMicrophone();
            this.updateMuteButtonUI();
            return true;
        }

        if (!this._isLocalVoiceSession(roomClient) || !audioProducer || typeof audioProducer.isEnabled !== 'function' || !audioProducer.isEnabled()) {
            this.logger.client.debug('[MuteClick] Cannot mute/unmute mic, AudioProducer is not ready.');
            return false;
        }

        if (this._pushToTalkEnabled) {
            this.logger.client.debug('[MuteClick] Push-to-talk owns the current mute intent.');
            return false;
        }

        this._manualMuteIntent = !this._manualMuteIntent;
        await this.reconcileMuteIntent();
        return true;
    }

    isManualMuteIntended() {
        return this._manualMuteIntent === true;
    }

    isEffectiveMuteIntended() {
        return this._manualMuteIntent === true
            || (this._pushToTalkEnabled && this._pushToTalkMuteIntent);
    }

    setPushToTalkMuteIntent({ enabled, muted }) {
        if (typeof enabled !== 'boolean' || typeof muted !== 'boolean') {
            return Promise.reject(new Error('[MuteManager] Push-to-talk mute intent requires booleans'));
        }
        this._pushToTalkEnabled = enabled;
        this._pushToTalkMuteIntent = enabled && muted;
        this.updateMuteButtonUI();
        return this.reconcileMuteIntent();
    }

    setManualMuteIntent(muted) {
        if (typeof muted !== 'boolean') {
            return Promise.reject(new Error('[MuteManager] Manual mute intent requires a boolean'));
        }
        this._manualMuteIntent = muted;
        return this.reconcileMuteIntent();
    }

    reconcileMuteIntent() {
        const transition = this._muteTransitionTail.then(async () => {
            if (this._destroyed) {
                return;
            }
            this.refreshBindings();
            const roomClient = this.getActiveVoiceSession();
            const audioProducer = roomClient?.audioProducer || null;
            if (!audioProducer?.isEnabled?.()) {
                return;
            }

            if (audioProducer.getTransmissionState() === 'unavailable') {
                this.updateMuteButtonUI();
                return;
            }

            const targetMuted = this.isEffectiveMuteIntended() || audioProducer.getTransmissionState() === 'held';
            if (audioProducer.isMuted() === targetMuted) {
                this.updateMuteButtonUI();
                return;
            }

            if (!targetMuted) {
                await roomClient.unmuteMic();
                this.updateMuteButtonUI();
                return;
            }

            try {
                await roomClient.muteMic();
                this.updateMuteButtonUI();
            } catch (muteError) {
                try {
                    await roomClient.disableMic();
                } catch (disableError) {
                    throw new AggregateError(
                        [muteError, disableError],
                        'Microphone mute failed and fail-closed disable also failed'
                    );
                }
                throw muteError;
            }
        });
        this._muteTransitionTail = transition.then(() => undefined, () => undefined);
        return transition;
    }

    // Public method for external components to trigger UI updates
    refreshUI() {
        this.updateMuteButtonUI();
    }
}

export default MuteManager;

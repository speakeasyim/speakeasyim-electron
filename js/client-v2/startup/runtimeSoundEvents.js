const REQUIRED_RUNTIME_SOUND_EVENTS_DEPS = Object.freeze([
    'getBrowserRuntime',
    'assertStartupOwnership',
    'getNotificationDeliveryService',
    'getManager',
    'getScreenWatchManager',
    'isDocumentFocused',
    'addGlobalEventListener',
    'removeGlobalEventListener',
    'getActiveVoiceSession',
    'resolveActiveVoiceSessionFromChangeEvent',
    'resolveActiveVoiceSessionRoomId',
]);

function validateRuntimeSoundEventsDeps(deps) {
    if (!deps || typeof deps !== 'object') {
        throw new Error('[RuntimeSoundEvents] dependency object is required');
    }
    for (const name of REQUIRED_RUNTIME_SOUND_EVENTS_DEPS) {
        if (typeof deps[name] !== 'function') {
            throw new Error(`[RuntimeSoundEvents] required dependency ${name} must be a function`);
        }
    }
    return deps;
}

export class RuntimeSoundEvents {
    constructor(deps) {
        this._deps = validateRuntimeSoundEventsDeps(deps);
        this._deferredPreferenceServicesInitPromise = null;
        this._deferredPreferenceServicesCancel = null;
        this._soundListenersWired = false;
        this._roomClientChangedHandler = null;
        this._voiceSessionBinding = null;
        this._renderedRoomBinding = null;
    }
    scheduleDeferredPreferenceServices(initFn) {
        if (this._deferredPreferenceServicesInitPromise) {
            return this._deferredPreferenceServicesInitPromise;
        }

        this._deferredPreferenceServicesInitPromise = new Promise((resolve) => {
            const run = async () => {
                this._deferredPreferenceServicesCancel = null;
                try {
                    await initFn();
                } finally {
                    resolve();
                }
            };

            const browserRuntime = this._deps.getBrowserRuntime();
            const handle = browserRuntime.requestIdleCallback(() => {
                run().catch((error) => {
                    console.error('[ClientV2RuntimeManagers] Deferred preference services init failed', error);
                });
            });
            this._deferredPreferenceServicesCancel = () => {
                browserRuntime.cancelIdleCallback(handle);
            };
        });

        return this._deferredPreferenceServicesInitPromise;
    }

    async initializeDeferredPreferenceServices() {
        this._deps.assertStartupOwnership('notification preferences, delivery, and sounds');

        console.log('[ClientV2RuntimeManagers] Client V2 owns notification preferences, delivery, and sounds');
        this.wireSoundEventListeners();
    }

    wireSoundEventListeners() {
        if (this._soundListenersWired) return;
        this._soundListenersWired = true;

        const playClientV2NotificationSound = (eventName, payload) => {
            const deliveryService = this._deps.getNotificationDeliveryService();
            if (!deliveryService || typeof deliveryService.play !== 'function') {
                console.error('[ClientV2RuntimeManagers] Client V2 notification delivery service unavailable for media event', {
                    eventName,
                    payload
                });
                return;
            }

            Promise.resolve(deliveryService.play(eventName, payload)).catch((error) => {
                console.error('[ClientV2RuntimeManagers] Client V2 notification delivery failed for media event', {
                    eventName,
                    payload,
                    error
                });
            });
        };

        const attachToVoiceSession = (voiceSession) => {
            if (this._voiceSessionBinding?.voiceSession === voiceSession) {
                return;
            }
            this._detachVoiceSessionBinding();
            if (!voiceSession) {
                return;
            }

            const binding = {
                voiceSession,
                audioProducer: voiceSession.audioProducer || null,
                voiceSpeakingStateHandler: null,
                selfSpeakingChangedHandler: null,
                newPeerHandler: null,
                peerClosedHandler: null
            };
            this._voiceSessionBinding = binding;
            try {
                binding.voiceSpeakingStateHandler = (data) => {
                    if (voiceSession.hiddenRoom === true) return;
                    if (voiceSession._speakingStateObserved !== true) {
                        voiceSession._speakingStateObserved = true;
                        console.debug('[ClientV2RuntimeManagers] voiceSpeakingState broadcasts active', {
                            roomId: String(voiceSession.roomId || ''),
                            speakingPeerCount: Array.isArray(data?.speakingPeerIds) ? data.speakingPeerIds.length : 0
                        });
                    }
                    const peerUIManager = this._deps.getManager('peerUIManager');
                    peerUIManager?.setSpeakingPeers?.(data?.speakingPeerIds || []);
                };
                voiceSession.on('voiceSpeakingState', binding.voiceSpeakingStateHandler);

                if (binding.audioProducer && typeof binding.audioProducer.on === 'function') {
                    binding.selfSpeakingChangedHandler = (data) => {
                        if (voiceSession.hiddenRoom === true) return;
                        const peerUIManager = this._deps.getManager('peerUIManager');
                        peerUIManager?.setLocalSelfSpeaking?.(data?.peerId, data?.speaking === true);
                    };
                    binding.audioProducer.on('selfSpeakingChanged', binding.selfSpeakingChangedHandler);
                }

                binding.newPeerHandler = (data) => {
                    if (voiceSession.hiddenRoom === true) return;
                    const selfPeerId = voiceSession.stateManager?.peerId || voiceSession.peerId;
                    if (data?.id && String(data.id) === String(selfPeerId)) return;
                    playClientV2NotificationSound('voice_join', {
                        roomId: String(voiceSession.roomId),
                        roomType: 'voice',
                        isSelf: false,
                        appFocused: this._deps.isDocumentFocused()
                    });
                };
                voiceSession.on('newPeer', binding.newPeerHandler);

                binding.peerClosedHandler = () => {
                    if (voiceSession.hiddenRoom === true) return;
                    playClientV2NotificationSound('voice_leave', {
                        roomId: String(voiceSession.roomId),
                        roomType: 'voice',
                        isSelf: false,
                        appFocused: this._deps.isDocumentFocused()
                    });
                };
                voiceSession.on('peerClosed', binding.peerClosedHandler);
                console.log('[ClientV2RuntimeManagers] Sound event listeners attached to VoiceSession');
            } catch (error) {
                this._detachVoiceSessionBinding();
                console.warn('[ClientV2RuntimeManagers] Failed to attach sound listeners to VoiceSession', error);
            }
        };

        attachToVoiceSession(this._deps.getActiveVoiceSession());
        this._roomClientChangedHandler = (event) => {
            attachToVoiceSession(this._deps.resolveActiveVoiceSessionFromChangeEvent(event));
        };
        this._deps.addGlobalEventListener('active-voice-session-changed', this._roomClientChangedHandler);

        const renderedRoomOwner = this._deps.getManager('renderedRoomOwner');
        if (renderedRoomOwner) {
            const screenShareActionAvailableHandler = ({ roomId, producerId }) => {
                const activeVoiceSession = this._deps.getActiveVoiceSession();
                if (!activeVoiceSession || activeVoiceSession.hiddenRoom === true) {
                    return;
                }
                const activeRoomId = this._deps.resolveActiveVoiceSessionRoomId(activeVoiceSession);
                if (!activeRoomId || activeRoomId !== (roomId || '')) {
                    return;
                }
                if (this._deps.getScreenWatchManager().isWatching(producerId)) {
                    return;
                }
                playClientV2NotificationSound('screen_share_start', {
                    roomId: String(roomId),
                    roomType: 'voice',
                    isSelf: false,
                    appFocused: this._deps.isDocumentFocused()
                });
            };
            renderedRoomOwner.on('screenShareActionAvailable', screenShareActionAvailableHandler);
            this._renderedRoomBinding = { renderedRoomOwner, screenShareActionAvailableHandler };
        }
    }

    _detachVoiceSessionBinding() {
        const binding = this._voiceSessionBinding;
        this._voiceSessionBinding = null;
        if (!binding) {
            return;
        }
        if (binding.voiceSpeakingStateHandler) {
            binding.voiceSession.off('voiceSpeakingState', binding.voiceSpeakingStateHandler);
        }
        if (binding.newPeerHandler) {
            binding.voiceSession.off('newPeer', binding.newPeerHandler);
        }
        if (binding.peerClosedHandler) {
            binding.voiceSession.off('peerClosed', binding.peerClosedHandler);
        }
        if (binding.audioProducer && binding.selfSpeakingChangedHandler) {
            binding.audioProducer.off('selfSpeakingChanged', binding.selfSpeakingChangedHandler);
        }
    }

    _detachRenderedRoomBinding() {
        const binding = this._renderedRoomBinding;
        this._renderedRoomBinding = null;
        if (binding) {
            binding.renderedRoomOwner.off(
                'screenShareActionAvailable',
                binding.screenShareActionAvailableHandler
            );
        }
    }

    destroy() {
        if (this._roomClientChangedHandler) {
            this._deps.removeGlobalEventListener('active-voice-session-changed', this._roomClientChangedHandler);
            this._roomClientChangedHandler = null;
        }
        this._detachRenderedRoomBinding();
        this._detachVoiceSessionBinding();
        if (this._deferredPreferenceServicesCancel) {
            this._deferredPreferenceServicesCancel();
            this._deferredPreferenceServicesCancel = null;
        }
        this._deferredPreferenceServicesInitPromise = null;
        this._soundListenersWired = false;
    }
}

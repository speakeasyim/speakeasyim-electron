export function createPushToTalkConfigurationFailure(error, code = 'PTT_NATIVE_OPERATION_FAILED') {
    return {
        success: false,
        bindingState: 'unknown',
        binding: null,
        code,
        error: error?.message || String(error)
    };
}

export function normalizePushToTalkConfigurationResult(result) {
    if (!result || typeof result !== 'object' || Array.isArray(result)
        || Object.keys(result).sort().join(',') !== 'binding,bindingState,code,error,success') {
        throw new Error('Invalid push-to-talk configuration result fields');
    }
    if (!['applied', 'restored', 'unknown', 'pending'].includes(result.bindingState)
        || result.success !== (result.bindingState === 'applied')
        || (result.success ? result.code !== null || result.error !== null
            : typeof result.code !== 'string' || !result.code || typeof result.error !== 'string' || !result.error)
        || (result.bindingState === 'unknown' && result.binding !== null)
        || (result.bindingState === 'pending' && result.code !== 'PTT_RESTART_BACKOFF')) {
        throw new Error('Invalid push-to-talk configuration authority');
    }
    const binding = result.binding;
    if (binding !== null && (!binding || typeof binding !== 'object' || Array.isArray(binding)
        || Object.keys(binding).sort().join(',') !== 'keyCode,keyName,keyType'
        || !['keyboard', 'mouse'].includes(binding.keyType)
        || !Number.isInteger(binding.keyCode) || binding.keyCode < 0 || binding.keyCode > 65535
        || typeof binding.keyName !== 'string' || !binding.keyName.trim() || binding.keyName.length > 128
        || binding.keyName !== binding.keyName.trim())) {
        throw new Error('Invalid authoritative push-to-talk binding');
    }
    return {
        success: result.success,
        bindingState: result.bindingState,
        binding: binding === null ? null : { ...binding },
        code: result.code,
        error: result.error
    };
}

export class PushToTalkManager {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('PushToTalkManager requires a dependencies object');
        }
        if (typeof dependencies.getActiveVoiceSession !== 'function') {
            throw new Error('PushToTalkManager requires function dependency: getActiveVoiceSession');
        }
        if (typeof dependencies.getMuteManager !== 'function') {
            throw new Error('PushToTalkManager requires function dependency: getMuteManager');
        }
        if (typeof dependencies.isExpectedPreconditionError !== 'function') {
            throw new Error('PushToTalkManager requires function dependency: isExpectedPreconditionError');
        }

        this.logger = dependencies.logger;
        this.electron = dependencies.electron;
        this.getActiveVoiceSession = dependencies.getActiveVoiceSession;
        this.getMuteManager = dependencies.getMuteManager;
        this.isExpectedPreconditionError = dependencies.isExpectedPreconditionError;

        this.isEnabled = false;
        this.configuredKey = null;
        this._pendingConfiguration = null;
        this.isKeyHeldDown = false;
        this.desiredMicMuted = true;
        this._stateSyncQueued = false;
        this._lastRoomUnavailableWarningAt = 0;
        this._workerReadyDebounceTimer = null;
        this._runtimeEventTarget = this.getRuntimeEventTarget();
        this._roomClientLifecycleEvents = ['joined', 'transportDisconnected', 'transportFailed', 'socketClosed', 'closed'];
        this._audioProducerLifecycleEvents = ['micEnabled', 'micDisabled', 'audioCleanup'];
        this._boundRoomClient = null;
        this._boundAudioProducer = null;
        this._boundRoomLifecycleHandler = null;
        this._boundAudioProducerLifecycleHandler = null;
        this._runtimeRoomClientChangedHandler = null;
        this._listenerCleanups = [];
        this._teardownMuteIntent = null;
        this._destroyed = false;
        this._initialized = false;
        this._lifecycleGeneration = 0;

        this.logger?.client.debug('[PushToTalk] PushToTalkManager initialized');
    }

    async initialize() {
        if (this._destroyed) {
            throw new Error('[PushToTalk] Cannot initialize a destroyed manager');
        }
        if (this._initialized) {
            return;
        }
        const generation = ++this._lifecycleGeneration;
        this.setupKeyEventListener(generation);
        this.setupWorkerReadyListener(generation);
        this.setupStateSyncBindings();
        await this.loadConfiguration(generation);
        if (!this._isLifecycleCurrent(generation)) {
            throw new Error('[PushToTalk] Initialization was cancelled by manager teardown');
        }
        this._initialized = true;
    }

    _isLifecycleCurrent(generation) {
        return !this._destroyed && this._lifecycleGeneration === generation;
    }

    _retainListenerCleanup(cleanup, label) {
        if (typeof cleanup !== 'function') {
            throw new Error(`[PushToTalk] ${label} listener must return a cleanup function`);
        }
        this._listenerCleanups.push(cleanup);
    }

    setupWorkerReadyListener(generation = this._lifecycleGeneration) {
        const workerReadyHandler = (source) => {
            if (!this._isLifecycleCurrent(generation)) {
                return;
            }
            void this._handleWorkerReady(source, generation).catch((error) => {
                this.logger?.client.error('[PushToTalk] Failed to restore a safe worker-ready state:', error);
            });
        };

        if (typeof this.electron.onPttWorkerReady !== 'function') {
            throw new Error('[PushToTalk] PTT worker-ready listener is unavailable');
        }
        this._retainListenerCleanup(
            this.electron.onPttWorkerReady(() => workerReadyHandler('PTT')),
            'PTT worker-ready'
        );
        if (typeof this.electron.onPttWorkerUnavailable !== 'function') {
            throw new Error('[PushToTalk] PTT worker-unavailable listener is unavailable');
        }
        this._retainListenerCleanup(
            this.electron.onPttWorkerUnavailable((failure) => {
                if (this._isLifecycleCurrent(generation)) {
                    this.handlePttWorkerUnavailable(failure);
                }
            }),
            'PTT worker-unavailable'
        );

        this.logger?.client.debug('[PushToTalk] Worker ready listeners registered');
    }

    async _handleWorkerReady(source, generation) {
        if (!this._isLifecycleCurrent(generation)) {
            return;
        }
        this.logger?.client.debug(`[PushToTalk] ${source} worker ready event received`);
        await this.resetHeldCustody();
        if (!this._isLifecycleCurrent(generation)) {
            return;
        }
        this.queueWorkerReadyReapply(generation);
    }

    handlePttWorkerUnavailable(failure = {}) {
        if (this._destroyed) {
            return;
        }
        if (this._workerReadyDebounceTimer) {
            clearTimeout(this._workerReadyDebounceTimer);
            this._workerReadyDebounceTimer = null;
        }

        this._pendingConfiguration = this._pendingConfiguration ?? (this.configuredKey ? Object.freeze({ binding: this.configuredKey }) : null);
        const code = typeof failure.code === 'string' ? failure.code : 'PTT_SERVICE_UNAVAILABLE';
        const reason = typeof failure.reason === 'string' ? failure.reason : 'unknown';
        this.logger?.client.error(`[PushToTalk] PTT worker unavailable (${code}, ${reason})`);
        if ((reason === 'unexpected-exit' || reason === 'native-load-failed') && this.isEnabled && this.configuredKey) {
            void this.resetHeldCustody();
            return;
        }
        this.isKeyHeldDown = false;
        this.desiredMicMuted = true;
        this.isEnabled = false;
        const muteManager = this.getMuteManager();
        muteManager.setManualMuteIntent(true).catch((error) => {
            this.logger?.client.error('[PushToTalk] Failed to enforce fail-closed mute intent:', error);
        });
        this.setMicrophoneMuted(false, { suppressWarnings: true });

    }

    _shouldIgnoreKeyEventSource(source) {
        return typeof source === 'string' && source.trim().toLowerCase() !== 'ptt-utility';
    }

    queueWorkerReadyReapply(generation = this._lifecycleGeneration) {
        if (!this._isLifecycleCurrent(generation)) {
            return;
        }
        if (this._workerReadyDebounceTimer) {
            return;
        }

        this._workerReadyDebounceTimer = setTimeout(() => {
            this._workerReadyDebounceTimer = null;
            if (!this._isLifecycleCurrent(generation)) {
                return;
            }

            if (this._pendingConfiguration) {
                this.logger?.client.debug('[PushToTalk] Retrying pending configuration:', this._pendingConfiguration);
                void this.startKeyMonitoring(this._pendingConfiguration.binding, generation);
            } else if (this.configuredKey) {
                this.logger?.client.debug('[PushToTalk] Re-applying configuration after worker ready:', this.configuredKey);
                void this.startKeyMonitoring(this.configuredKey, generation);
            }

            this.queueStateSyncReconcile();
        }, 50);
    }

    getRuntimeEventTarget() {
        if (globalThis && typeof globalThis.addEventListener === 'function' && typeof globalThis.removeEventListener === 'function') {
            return globalThis;
        }

        return null;
    }

    setupStateSyncBindings() {
        if (this._runtimeEventTarget) {
            this._runtimeRoomClientChangedHandler = (event) => {
                const roomClient = event?.detail?.activeVoiceSession || this.getActiveVoiceSession();
                this.refreshStateSyncBindings(roomClient);
                this.queueStateSyncReconcile();
            };
            this._runtimeEventTarget.addEventListener('active-voice-session-changed', this._runtimeRoomClientChangedHandler);
        }

        this.refreshStateSyncBindings();
    }

    refreshStateSyncBindings(roomClient = this.getActiveVoiceSession()) {
        const nextRoomClient = roomClient || null;
        if (this._boundRoomClient !== nextRoomClient) {
            this.detachRoomClientStateSync();
            this._boundRoomClient = nextRoomClient;
            this.attachRoomClientStateSync(nextRoomClient);
        }

        const nextAudioProducer = nextRoomClient?.audioProducer || null;
        if (this._boundAudioProducer !== nextAudioProducer) {
            this.detachAudioProducerStateSync();
            this._boundAudioProducer = nextAudioProducer;
            this.attachAudioProducerStateSync(nextAudioProducer);
        }
    }

    attachRoomClientStateSync(roomClient) {
        if (!roomClient || typeof roomClient.on !== 'function') {
            return;
        }

        if (!this._boundRoomLifecycleHandler) {
            this._boundRoomLifecycleHandler = () => {
                this.queueStateSyncReconcile();
            };
        }

        for (const eventName of this._roomClientLifecycleEvents) {
            roomClient.on(eventName, this._boundRoomLifecycleHandler);
        }
    }

    detachRoomClientStateSync() {
        if (!this._boundRoomClient || typeof this._boundRoomClient.off !== 'function' || !this._boundRoomLifecycleHandler) {
            this._boundRoomClient = null;
            return;
        }

        for (const eventName of this._roomClientLifecycleEvents) {
            this._boundRoomClient.off(eventName, this._boundRoomLifecycleHandler);
        }

        this._boundRoomClient = null;
    }

    attachAudioProducerStateSync(audioProducer) {
        if (!audioProducer || typeof audioProducer.on !== 'function') {
            return;
        }

        if (!this._boundAudioProducerLifecycleHandler) {
            this._boundAudioProducerLifecycleHandler = () => {
                this.queueStateSyncReconcile();
            };
        }

        for (const eventName of this._audioProducerLifecycleEvents) {
            audioProducer.on(eventName, this._boundAudioProducerLifecycleHandler);
        }
    }

    detachAudioProducerStateSync() {
        if (!this._boundAudioProducer || typeof this._boundAudioProducer.off !== 'function' || !this._boundAudioProducerLifecycleHandler) {
            this._boundAudioProducer = null;
            return;
        }

        for (const eventName of this._audioProducerLifecycleEvents) {
            this._boundAudioProducer.off(eventName, this._boundAudioProducerLifecycleHandler);
        }

        this._boundAudioProducer = null;
    }

    queueStateSyncReconcile() {
        if (this._stateSyncQueued) {
            return;
        }

        this._stateSyncQueued = true;
        Promise.resolve().then(() => {
            this._stateSyncQueued = false;
            this.refreshStateSyncBindings();
            this.reconcileDesiredMicState({ suppressWarnings: true });
        });
    }

    setupKeyEventListener(generation = this._lifecycleGeneration) {
        if (typeof this.electron.onKeyEvent !== 'function') {
            throw new Error('[PushToTalk] Key event listener is unavailable');
        }

        this._retainListenerCleanup(
            this.electron.onKeyEvent((keyEvent) => {
                if (!this._isLifecycleCurrent(generation)) {
                    return;
                }
                this.logger?.client.debug('[PushToTalk] IPC Key event received - type:', keyEvent.type, 'code:', keyEvent.code, 'event:', keyEvent.event);
                this.handleKeyEvent(keyEvent);
            }),
            'key-event'
        );
        
        this.logger?.client.debug('[PushToTalk] Key event listener registered');
    }

    async loadConfiguration(generation = this._lifecycleGeneration) {
        try {
            this.logger?.client.debug('[PushToTalk] Loading configuration...');
            const preferences = await this.electron.getAllPreferences();
            if (!this._isLifecycleCurrent(generation)) {
                throw new Error('[PushToTalk] Configuration load was cancelled by manager teardown');
            }
            this.logger?.client.debug('[PushToTalk] All preferences loaded:', Object.keys(preferences));
            this.configuredKey = preferences.pushToTalkKey;
            
            this.logger?.client.debug('[PushToTalk] Raw loaded configuration:', this.configuredKey);
            this.logger?.client.debug('[PushToTalk] Configuration keyType:', this.configuredKey?.keyType, 'keyCode:', this.configuredKey?.keyCode);
            
            if (this.configuredKey && this.configuredKey.keyType && this.configuredKey.keyCode !== null && this.configuredKey.keyCode !== undefined) {
                this.isEnabled = true;
                this.desiredMicMuted = !this.isKeyHeldDown;
                this.logger?.client.debug('[PushToTalk] Push-to-talk enabled with key - type:', this.configuredKey.keyType, 'code:', this.configuredKey.keyCode);
                
                // Start key monitoring for the loaded configuration
                const result = await this.startKeyMonitoring(this.configuredKey, generation);
                if (!result.success) this.logger?.client.warn('[PushToTalk] Configuration restore failed:', result);
                if (!this._isLifecycleCurrent(generation)) {
                    throw new Error('[PushToTalk] Configuration restore was cancelled by manager teardown');
                }
                this.startStateSyncLoop();
                await this.reconcileDesiredMicState({ suppressWarnings: true });
            } else {
                this.isEnabled = false;
                this.isKeyHeldDown = false;
                this.desiredMicMuted = true;
                this.logger?.client.debug('[PushToTalk] Push-to-talk disabled - invalid or missing configuration');
            }
        } catch (error) {
            if (this._isLifecycleCurrent(generation)) {
                await this.applyConfigurationResult(createPushToTalkConfigurationFailure(error), generation);
            }
            this.logger?.client.error('[PushToTalk] Error loading configuration:', error);
            throw error;
        }
    }

    handleKeyEvent(keyEvent) {
        this.logger?.client.debug('[PushToTalk] Processing key event - enabled:', this.isEnabled, 'configuredKey:', this.configuredKey);

        if (this._shouldIgnoreKeyEventSource(keyEvent?.source)) {
            this.logger?.client.debug('[PushToTalk] Ignoring key event from inactive source:', keyEvent?.source);
            return;
        }
        
        if (!this.isEnabled || !this.configuredKey) {
            this.logger?.client.debug('[PushToTalk] Ignoring key event - not enabled or no configured key');
            return;
        }

        // Check if this is our configured key
        const isOurKey = (
            keyEvent.type === this.configuredKey.keyType && 
            keyEvent.code === this.configuredKey.keyCode
        );

        this.logger?.client.debug('[PushToTalk] Key match check:');
        this.logger?.client.debug('  Received - type:', keyEvent.type, 'code:', keyEvent.code);
        this.logger?.client.debug('  Configured - type:', this.configuredKey?.keyType, 'code:', this.configuredKey?.keyCode);
        this.logger?.client.debug('  Match result:', isOurKey);

        if (!isOurKey) {
            this.logger?.client.debug('[PushToTalk] Key event does not match configured key');
            return;
        }

        if (keyEvent.event === 'down') {
            this.isKeyHeldDown = true;
            this.desiredMicMuted = false;
            // Key pressed - unmute microphone
            this.setMicrophoneMuted(false);
            this.logger?.client.debug('[PushToTalk] Key pressed - unmuting microphone');
            
        } else if (keyEvent.event === 'up') {
            this.isKeyHeldDown = false;
            this.desiredMicMuted = true;
            // Key released - mute microphone
            this.setMicrophoneMuted(true);
            this.logger?.client.debug('[PushToTalk] Key released - muting microphone');
        }
    }

    setMicrophoneMuted(muted, options = {}) {
        const suppressWarnings = options.suppressWarnings === true;
        this.refreshStateSyncBindings();
        const muteManager = this.getMuteManager();
        if (!muteManager || typeof muteManager.setPushToTalkMuteIntent !== 'function') {
            throw new Error('[PushToTalk] MuteManager coordinator is unavailable');
        }
        return muteManager.setPushToTalkMuteIntent({
            enabled: this.isEnabled,
            muted
        }).catch((error) => {
            if (!suppressWarnings) {
                this.logger?.client.error('[PushToTalk] Coordinated microphone update failed:', error);
            } else {
                this.logger?.client.debug('[PushToTalk] Coordinated microphone update failed:', error?.message || error);
            }
            return false;
        });
    }

    resetHeldCustody() {
        this.isKeyHeldDown = false;
        this.desiredMicMuted = true;
        return this.setMicrophoneMuted(true, { suppressWarnings: true });
    }

    async startKeyMonitoring(keyConfig, generation = this._lifecycleGeneration) {
        if (!this._isLifecycleCurrent(generation)) {
            return createPushToTalkConfigurationFailure('Push-to-talk manager lifecycle is no longer current', 'PTT_MANAGER_DESTROYED');
        }
        await this.resetHeldCustody();
        if (!this._isLifecycleCurrent(generation)) {
            return createPushToTalkConfigurationFailure('Push-to-talk monitoring admission completed after manager teardown', 'PTT_MANAGER_DESTROYED');
        }
        let result;
        try {
            this.logger?.client.debug('[PushToTalk] Starting key monitoring for:', keyConfig);
            result = await this.electron.setPushToTalkKey(keyConfig);
        } catch (error) {
            this.logger?.client.error('[PushToTalk] Failed to start key monitoring:', error);
            result = createPushToTalkConfigurationFailure(error);
        }
        return await this.applyConfigurationResult(result, generation);
    }

    async applyConfigurationResult(result, generation = this._lifecycleGeneration) {
        if (!this._isLifecycleCurrent(generation)) {
            return createPushToTalkConfigurationFailure('Push-to-talk monitoring completed after manager teardown', 'PTT_MANAGER_DESTROYED');
        }
        try {
            result = normalizePushToTalkConfigurationResult(result);
        } catch (error) {
            this.logger?.client.error('[PushToTalk] Invalid native configuration outcome:', error);
            result = createPushToTalkConfigurationFailure(error, 'PTT_INVALID_BINDING_RESULT');
        }
        await this.resetHeldCustody();
        if (!this._isLifecycleCurrent(generation)) {
            return createPushToTalkConfigurationFailure('Push-to-talk custody reset completed after manager teardown', 'PTT_MANAGER_DESTROYED');
        }
        if (!result.success && result.binding === null && result.bindingState !== 'pending') {
            await this.getMuteManager().setManualMuteIntent(true);
            if (!this._isLifecycleCurrent(generation)) {
                return createPushToTalkConfigurationFailure('Push-to-talk safety mute completed after manager teardown', 'PTT_MANAGER_DESTROYED');
            }
        }
        if (result.bindingState === 'pending') {
            this._pendingConfiguration = Object.freeze({ binding: result.binding });
            if (result.binding !== null) {
                this.configuredKey = result.binding;
                this.isEnabled = true;
            }
        } else {
            this.configuredKey = result.binding;
            this.isEnabled = result.binding !== null;
            this._pendingConfiguration = result.success || result.binding === null ? null : Object.freeze({ binding: result.binding });
        }
        if (this.isEnabled) this.startStateSyncLoop();
        await this.resetHeldCustody();
        if (!result.success) this.logger?.client[this.isExpectedPreconditionError(result) ? 'debug' : 'warn']('[PushToTalk] Key monitoring failed:', result.code, result.error);
        return result;
    }

    async updateConfiguration(newKey, options = {}) {
        if (this._destroyed) {
            throw new Error('[PushToTalk] Cannot update a destroyed manager');
        }
        this.logger?.client.debug('[PushToTalk] updateConfiguration called with:', newKey);
        this._pendingConfiguration = null;
        if (this._workerReadyDebounceTimer) {
            clearTimeout(this._workerReadyDebounceTimer);
            this._workerReadyDebounceTimer = null;
        }

        return options.nativeAlreadyConfigured
            ? await this.applyConfigurationResult(options.nativeResult)
            : await this.startKeyMonitoring(newKey, this._lifecycleGeneration);
    }

    async disable() {
        return await this.updateConfiguration(null);
    }

    startStateSyncLoop() {
        this.refreshStateSyncBindings();
        this.queueStateSyncReconcile();
    }

    reconcileDesiredMicState(options = {}) {
        if (!this.isEnabled || !this.configuredKey) {
            return;
        }
        this.setMicrophoneMuted(this.desiredMicMuted, options);
    }

    getStatus() {
        return {
            enabled: this.isEnabled,
            configuredKey: this.configuredKey,
            keyHeldDown: this.isKeyHeldDown,
            desiredMicMuted: this.desiredMicMuted
        };
    }

    async destroy() {
        if (!this._destroyed) {
            this._teardownMuteIntent = { enabled: Boolean(this.configuredKey), muted: true };
            this._destroyed = true;
            this._initialized = false;
            this._lifecycleGeneration += 1;
            this.isKeyHeldDown = false;
            this.desiredMicMuted = true;
            this.isEnabled = false;
            this._pendingConfiguration = null;
            this._stateSyncQueued = false;
            if (this._workerReadyDebounceTimer) {
                clearTimeout(this._workerReadyDebounceTimer);
                this._workerReadyDebounceTimer = null;
            }
        }
        const errors = [];
        const failedListenerCleanups = [];
        for (const cleanup of this._listenerCleanups) {
            try {
                cleanup();
            } catch (error) {
                failedListenerCleanups.push(cleanup);
                errors.push(error);
            }
        }
        this._listenerCleanups = failedListenerCleanups;
        try {
            this.detachAudioProducerStateSync();
        } catch (error) {
            errors.push(error);
        }
        try {
            this.detachRoomClientStateSync();
        } catch (error) {
            errors.push(error);
        }
        if (this._runtimeEventTarget && this._runtimeRoomClientChangedHandler) {
            try {
                this._runtimeEventTarget.removeEventListener('active-voice-session-changed', this._runtimeRoomClientChangedHandler);
                this._runtimeRoomClientChangedHandler = null;
            } catch (error) {
                errors.push(error);
            }
        }
        if (this._teardownMuteIntent) {
            try {
                const muteManager = this.getMuteManager();
                if (!muteManager || typeof muteManager.setPushToTalkMuteIntent !== 'function') {
                    throw new Error('[PushToTalk] MuteManager coordinator is unavailable during teardown');
                }
                await muteManager.setPushToTalkMuteIntent(this._teardownMuteIntent);
                this._teardownMuteIntent = null;
            } catch (error) {
                errors.push(error);
            }
        }
        if (errors.length > 0) {
            throw new AggregateError(errors, '[PushToTalk] Teardown cleanup failed');
        }
    }
}

export default PushToTalkManager;

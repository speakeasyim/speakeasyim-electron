import { createOwnerScope } from '../client-v2/shared/createOwnerScope.js';
import { mediaResult, reportOwnerFailure } from '../mediasoup/voiceOwnerResults.js';
import { routeMediaElementSink, registerMediaSinkTarget } from './MediaSinkRouter.js';
import { RemoteAudioPlaybackPipeline } from './RemoteAudioPlaybackPipeline.js';

function summarizeMicProcessingConfig(config = {}) {
    if (!config || typeof config !== 'object') {
        return null;
    }

    return {
        enabled: config.enabled !== false,
        mode: typeof config.mode === 'string' ? config.mode : '',
        preset: typeof config.preset === 'string' ? config.preset : '',
        advancedBlend: Number.isFinite(Number(config.advancedBlend)) ? Number(config.advancedBlend) : null,
        inputGain: Number.isFinite(Number(config.inputGain)) ? Number(config.inputGain) : null,
        outputVolume: Number.isFinite(Number(config.outputVolume)) ? Number(config.outputVolume) : null
    };
}

function summarizeAppliedCaptureSettings(settings = {}) {
    if (!settings || typeof settings !== 'object') {
        return {};
    }

    return {
        echoCancellation: settings.echoCancellation,
        noiseSuppression: settings.noiseSuppression,
        autoGainControl: settings.autoGainControl,
        sampleRate: Number.isFinite(Number(settings.sampleRate)) ? Number(settings.sampleRate) : null,
        channelCount: Number.isFinite(Number(settings.channelCount || settings.channels))
            ? Number(settings.channelCount || settings.channels)
            : null
    };
}

class LoopbackOperationCancelledError extends Error {
    constructor() {
        super('Mic test startup was cancelled');
        this.name = 'LoopbackOperationCancelledError';
    }
}

export class LoopbackManager {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('LoopbackManager requires a dependencies object');
        }

        const requiredFunctions = [
            'addGlobalEventListener',
            'removeGlobalEventListener',
            'getAudioDeviceManager',
            'getCurrentLocation',
            'getMicProcessingConfig',
            'getSharedMicManager'
        ];

        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`LoopbackManager requires function dependency: ${fnName}`);
            }
        }

        this.logger = dependencies.logger;
        this.elements = dependencies.elements;
        this.addGlobalEventListener = dependencies.addGlobalEventListener;
        this.removeGlobalEventListener = dependencies.removeGlobalEventListener;
        this.getAudioDeviceManager = dependencies.getAudioDeviceManager;
        this.getCurrentLocation = dependencies.getCurrentLocation;
        this.getMicProcessingConfig = dependencies.getMicProcessingConfig;
        this.getActiveVoiceSession = dependencies.getActiveVoiceSession || null;
        this.getSharedMicManager = dependencies.getSharedMicManager;

        this.isLoopbackActive = false;
        this.isTestSoundActive = false;
        this._destroyed = false;
        this._speakerTestOperation = null;
        this._loopbackOperation = null;
        this._loopbackProcessingOwner = null;
        this._loopbackStartPromise = null;
        this._loopbackStarting = false;
        this._loopbackStopping = false;
        this._warningTimer = null;
        this._loopbackPlaybackTrack = null;
        this._loopbackPlaybackPipeline = null;
        this._playbackOwners = new WeakMap();
        this._loopbackRtcSession = null;
        this._speakerMonitorStream = null;
        this._sharedTrackUnsubscribe = null;
        this._levelUnsubscribe = null;
        this._lastProcessingConfirmationKey = '';
        this._loopbackSyncPromise = null;
        this._loopbackGeneration = 0;

        this._testSoundHandler = null;
        this._micLoopbackHandler = null;
        this._micProcessingStatusHandler = null;
        this._selectedAudioOutputChangedHandler = null;

        this.setupEventListeners();

        const sharedMicManager = this._getSharedMicManager();
        this._levelUnsubscribe = sharedMicManager.subscribeLevel((level) => {
            this._updateMeter(level);
        });
    }

    setupEventListeners() {
        this._testSoundHandler = async () => {
            console.debug('[LoopbackManager] Test Speakers clicked');
            try {
                if (this.isTestSoundActive) {
                    await this.stopTestSound();
                    return;
                }
                await this.playTestSound();
            } catch (error) {
                this._reportOwnerFailure({ owner: 'speaker-test', stage: 'click', error });
                this._setWarning(`Unable to test speakers: ${error?.message || 'unknown error'}`);
            }
        };

        this._micLoopbackHandler = async () => {
            console.debug('[LoopbackManager] Mic Test clicked');
            try {
                if (this._loopbackStopping) {
                    this._setWarning('Still waiting for the previous microphone request. Answer or dismiss the permission prompt.');
                    return;
                }
                if (this.isLoopbackActive || this._loopbackStarting) {
                    await this.stopLoopback();
                    return;
                }
                await this.startLoopback();
            } catch (error) {
                this._reportOwnerFailure({ owner: 'loopback-preview', stage: 'click', error });
                this._setWarning(`Unable to run mic test: ${error?.message || 'unknown error'}`);
            }
        };

        if (this.elements.testSoundButton) {
            this.elements.testSoundButton.addEventListener('click', this._testSoundHandler);
        }

        if (this.elements.micLoopbackButton) {
            this.elements.micLoopbackButton.addEventListener('click', this._micLoopbackHandler);
        }

        this._micProcessingStatusHandler = (event) => {
            this._handleMicProcessingStatus(event?.detail || {});
        };
        this.addGlobalEventListener('mic-processing-status', this._micProcessingStatusHandler);

        this._selectedAudioOutputChangedHandler = () => {
            if (!this.isLoopbackActive && !this._loopbackStarting) {
                return;
            }

            this._routeActiveLoopbackAudioElement('selected-output-changed').catch((error) => {
                this._reportOwnerFailure({ owner: 'loopback-preview', stage: 'output-routing', error });
                this._setWarning(`Unable to route mic test output: ${error?.message || 'unknown error'}`);
            });
        };
        this.addGlobalEventListener('selectedAudioOutputChanged', this._selectedAudioOutputChangedHandler);

        this._updateSpeakerTestButtonLabel();
        this._updateMicTestButtonLabel();
    }

    _getSharedMicManager() {
        const sharedMicManager = this.getSharedMicManager();
        if (!sharedMicManager) {
            throw new Error('SharedMicManager is unavailable');
        }
        return sharedMicManager;
    }

    _updateSpeakerTestButtonLabel() {
        const button = this.elements.testSoundButton;
        if (!button) return;
        button.textContent = this.isTestSoundActive ? 'Stop Speaker Test' : 'Test Speakers';
    }

    _updateMicTestButtonLabel() {
        const button = this.elements.micLoopbackButton;
        if (!button) return;
        button.disabled = this._loopbackStopping;
        button.textContent = this._loopbackStopping ? 'Stopping…'
            : this._loopbackStarting ? 'Waiting for microphone…'
                : this.isLoopbackActive ? 'Stop Test' : 'Mic Test';
    }

    async playTestSound() {
        if (this._destroyed) throw new Error('LoopbackManager is destroyed');
        this.logger.client.debug('Test sound button clicked');
        while (this._speakerTestOperation) await this.stopTestSound();
        if (this._destroyed) throw new Error('LoopbackManager is destroyed');
        const operation = { audioElement: document.createElement('audio'), monitorStream: null,
            monitor: null, monitorCleanup: null, restoreMonitoring: false, owner: null, child: null };
        operation.owner = createOwnerScope({ name: 'speaker-test', onLateDisposal: event => {
            if (event.failure) this._reportOwnerFailure(event.failure);
        } });
        operation.child = operation.owner.scope.child('speaker-media', { stop: () => this._stopSpeakerTestMedia(operation) });
        const scope = operation.child.scope;
        const testAudio = operation.audioElement;
        scope.bindMedia({ resource: testAudio, logger: this.logger, report: failure => this._reportOwnerFailure(failure) });
        scope.adopt('speaker-monitor-cleanup', operation, async resource => {
            const errors = [];
            if (resource.monitorCleanup) {
                try { errors.push(...this._retirementErrors(await resource.monitorCleanup)); } catch (error) { errors.push(error); }
            }
            if (resource.restoreMonitoring && !this._speakerTestOperation && !this._destroyed) {
                try { await this._refreshMonitoringSource(); } catch (error) { errors.push(error); }
            }
            if (errors.length) throw new AggregateError(errors, 'Speaker monitor cleanup failed');
        });
        try {
            scope.commit('speaker-test-admission', () => {
                this._speakerTestOperation = operation;
                this.isTestSoundActive = true;
                this._updateSpeakerTestButtonLabel();
                testAudio.id = 'testAudio';
                testAudio.dataset.loopbackSpeakerTest = 'true';
                testAudio.style.display = 'none';
                document.body.appendChild(testAudio);
                const stopCapturedOperation = () => {
                    this._stopSpeakerTestOperation(operation).catch(error => this._reportOwnerFailure({ owner: 'speaker-test', stage: 'stop', error }));
                };
                operation.stopHandler = stopCapturedOperation;
                testAudio.addEventListener('ended', stopCapturedOperation, { once: true });
                testAudio.addEventListener('error', stopCapturedOperation, { once: true });
            });
            return await scope.run('speaker-test-start', async current => {
                await this._setAudioSinkId(testAudio, { scope: current });
                current.commit('speaker-source', () => {
                    testAudio.muted = false;
                    testAudio.volume = 1.0;
                    const location = this.getCurrentLocation() || {};
                    const pathname = typeof location.pathname === 'string' ? location.pathname : '';
                    testAudio.src = pathname.startsWith('/webclient') ? '/assets/test-sound-short.wav' : 'assets/test-sound-short.wav';
                });
                await current.waitMedia({ site: 'playback-element-play', operation: 'play', resource: testAudio,
                    start: () => testAudio.play() });
                current.commit('speaker-monitor-stream', () => {
                    operation.monitorStream = typeof testAudio.captureStream === 'function' ? testAudio.captureStream() : null;
                    this._speakerMonitorStream = operation.monitorStream;
                });
                const monitoring = await this._refreshMonitoringSource({ speakerOperation: operation });
                return current.commit('speaker-playing', () => monitoring ?? mediaResult('applied'));
            });
        } catch (error) {
            const cancelled = scope.isCancellation(error);
            const outcome = await operation.owner.retire('speaker-start-ended');
            const errors = this._retirementErrors(outcome).filter(failure => failure !== error);
            if (errors.length) throw new AggregateError(cancelled ? errors : [error, ...errors], 'Speaker test failed and cleanup also failed');
            if (cancelled) return mediaResult('cancelled', 'owner-retired');
            this._reportOwnerFailure({ owner: 'speaker-test', stage: 'play', error });
            throw error;
        }
    }

    async startLoopback(options = {}) {
        if (this._destroyed) {
            throw new Error('LoopbackManager is destroyed');
        }
        while (this._loopbackOperation) {
            const previousOperation = this._loopbackOperation;
            if (!previousOperation.cancelled) {
                return await (this._loopbackStartPromise || Promise.resolve());
            }
            const settlement = previousOperation.unwindPromise || this._loopbackStartPromise;
            if (settlement) {
                await settlement;
            }
            if (this._loopbackOperation === previousOperation && previousOperation.state === 'idle') {
                this._loopbackOperation = null;
            }
            if (this._loopbackOperation === previousOperation) {
                throw new Error('Previous mic test operation has not finished stopping');
            }
            if (this._destroyed) {
                throw new Error('LoopbackManager is destroyed');
            }
        }

        const operation = {
            id: ++this._loopbackGeneration,
            state: 'starting',
            cancelled: false,
            autoMuteVoiceChat: options.autoMuteVoiceChat !== false,
            micOwnerAcquired: false,
            guardedProducers: new Set(),
            playbackTrack: null,
            playbackPipeline: null,
            rtcSession: null,
            preview: null,
            pendingPreview: null,
            unwindPromise: null
        };
        this._loopbackOperation = operation;
        this._loopbackStarting = true;
        this._updateMicTestButtonLabel();
        this.logger.client.debug('Mic test button clicked');

        const startPromise = this._startLoopbackOperation(operation);
        this._loopbackStartPromise = startPromise;
        try {
            return await startPromise;
        } finally {
            if (this._loopbackStartPromise === startPromise) {
                this._loopbackStartPromise = null;
            }
            this._updateMicTestButtonLabel();
        }
    }

    async _startLoopbackOperation(operation) {
        try {
            const activeVoiceSession = await this._awaitActiveVoiceSessionMicStartup();
            this._assertLoopbackOperationCurrent(operation);

            const sharedMicManager = this._getSharedMicManager();
            if (this._loopbackProcessingOwner) {
                throw new Error('Previous mic test processing override has not been released');
            }
            this._loopbackProcessingOwner = { operation, service: sharedMicManager };
            sharedMicManager.setLoopbackProcessingActive(true);

            if (operation.autoMuteVoiceChat) {
                await this._autoMuteVoiceChat(operation, activeVoiceSession);
                this._assertLoopbackOperationCurrent(operation);
            }

            const acquireOptions = this._buildLoopbackAcquireOptions(sharedMicManager, activeVoiceSession);
            const roomMicReused = this._shouldReuseActiveRoomMic(sharedMicManager, activeVoiceSession);
            const acquireResult = await sharedMicManager.acquireUsage('loopback', acquireOptions);
            if (acquireResult.disposition !== 'applied') {
                const errors = await this._unwindLoopbackOperation(operation);
                if (errors.length) throw new AggregateError(errors, 'Mic test startup retirement failed');
                if (acquireResult.disposition === 'failed') throw acquireResult.failure;
                return acquireResult;
            }
            operation.micOwnerAcquired = true;
            this._assertLoopbackOperationCurrent(operation);

            this._attachSharedTrackListener();
            const previewResult = await this._resyncLoopbackAudioElement(operation);
            if (previewResult.disposition !== 'applied') {
                const errors = await this._unwindLoopbackOperation(operation);
                if (errors.length) throw new AggregateError(errors, 'Mic test startup retirement failed');
                if (previewResult.disposition === 'failed') throw previewResult.failure;
                return previewResult;
            }
            this._assertLoopbackOperationCurrent(operation);
            await this._refreshMonitoringSource({ loopbackOperation: operation });
            this._assertLoopbackOperationCurrent(operation);

            this._updateAppliedSettings(sharedMicManager.getAppliedTrackSettings());
            this._handleMicProcessingStatus(sharedMicManager.getStatus?.() || {});
            operation.state = 'active';
            this._loopbackStarting = false;
            this.isLoopbackActive = true;
            this._logLoopbackProcessingConfirmation('loopback-started', sharedMicManager, {
                requestedConfig: acquireOptions.processingConfig || null,
                roomMicReused
            });
            this._updateMicTestButtonLabel();
            this._setWarning('');
            this.logger.client.debug('Mic test started successfully');
            return mediaResult('applied');
        } catch (error) {
            const cancelled = error instanceof LoopbackOperationCancelledError;
            const cleanupErrors = await this._unwindLoopbackOperation(operation);
            if (!cancelled) {
                this._reportOwnerFailure({ owner: 'loopback-preview', stage: 'startup', error });
                this._setWarning(`Unable to start mic test: ${error?.message || 'unknown error'}`);
            }
            const failures = [...new Set([error, ...cleanupErrors])];
            if (failures.length > 1) {
                throw new AggregateError(
                    failures,
                    cancelled
                        ? 'Mic test cancellation cleanup failed'
                        : 'Mic test startup failed and cleanup also failed'
                );
            }
            if (!cancelled) {
                throw error;
            }
            return mediaResult('cancelled', 'mic-test-stopped');
        } finally {
            if (this._loopbackOperation === operation && operation.state !== 'active') {
                this._loopbackOperation = null;
            }
            if (this._loopbackOperation === operation || !this._loopbackOperation) {
                this._loopbackStarting = false;
            }
        }
    }

    async stopLoopback(options = {}) {
        const clearWarning = options.clearWarning !== false;
        const reason = options.reason || 'user-stop';
        this.logger.client.debug('Stop test clicked', { reason });

        const operation = this._loopbackOperation;
        if (!operation) {
            this.isLoopbackActive = false;
            this._loopbackStarting = false;
            this._updateMicTestButtonLabel();
            if (clearWarning) {
                this._setWarning('');
            }
            return;
        }

        operation.cancelled = true;
        this._loopbackStopping = true;
        try {
            operation.pendingPreview?.owner.retire('mic-test-stop');
            this._loopbackGeneration += 1;
            this.isLoopbackActive = false;
            this._loopbackStarting = false;
            this._updateMicTestButtonLabel();

            let startError = null;
            if (this._loopbackStartPromise) {
                try {
                    await this._loopbackStartPromise;
                } catch (error) {
                    startError = error;
                }
            }
            const cleanupErrors = await this._unwindLoopbackOperation(operation);

            if (this._loopbackOperation === operation) {
                this._loopbackOperation = null;
            }
            this._updateAppliedSettings({});
            this._lastProcessingConfirmationKey = '';
            if (clearWarning) {
                this._setWarning('');
            }
            this._updateMicTestButtonLabel();

            const errors = [...new Set([
                ...(startError ? [startError] : []),
                ...cleanupErrors
            ])];
            for (const error of errors) this._reportOwnerFailure({ owner: 'audio-test', stage: 'stop', error });
            if (errors.length === 1) {
                throw errors[0];
            }
            if (errors.length > 1) {
                throw new AggregateError(errors, 'Mic test stop cleanup failed');
            }
        } finally {
            this._loopbackStopping = false;
            this._updateMicTestButtonLabel();
        }
    }

    _assertLoopbackOperationCurrent(operation) {
        if (
            this._destroyed
            || operation.cancelled
            || this._loopbackOperation !== operation
            || operation.id !== this._loopbackGeneration
        ) {
            throw new LoopbackOperationCancelledError();
        }
    }

    _assertSpeakerTestOperationCurrent(operation) {
        operation.child.scope.commit('speaker-current', () => {});
    }

    async _resyncLoopbackAudioElement(operation = this._loopbackOperation) {
        if (!operation) {
            return mediaResult('already-retired', 'mic-test-absent');
        }
        const previous = this._loopbackSyncPromise || Promise.resolve();
        const next = previous
            .catch(() => {})
            .then(async () => {
                this._assertLoopbackOperationCurrent(operation);
                return await this._syncLoopbackAudioElement(operation);
            });

        this._loopbackSyncPromise = next;
        try {
            const result = await next;
            if (result.disposition !== 'applied' && operation.state === 'active' && this._loopbackOperation === operation) {
                if (result.disposition === 'failed') await this._stopLoopbackAfterPreviewFailure(result.failure);
                else await this.stopLoopback({ clearWarning: false, reason: result.reason });
            }
            return result;
        } catch (error) {
            if (
                !(error instanceof LoopbackOperationCancelledError)
                && operation.state === 'active'
                && this._loopbackOperation === operation
            ) {
                await this._stopLoopbackAfterPreviewFailure(error);
            }
            throw error;
        } finally {
            if (this._loopbackSyncPromise === next) {
                this._loopbackSyncPromise = null;
            }
        }
    }

    async _syncLoopbackAudioElement(operation) {
        this._assertLoopbackOperationCurrent(operation);
        const sharedMicManager = this._getSharedMicManager();
        const currentElement = document.getElementById('remoteAudio');
        if (!currentElement) throw new Error('Remote audio element is unavailable');
        const previous = operation.preview;
        let audioElement = currentElement;
        if (previous) {
            const outcome = await previous.owner.retire('preview-replaced');
            const failures = this._retirementErrors(outcome);
            if (failures.length) throw new AggregateError(failures, 'Previous mic test preview cleanup failed');
            this._assertLoopbackOperationCurrent(operation);
            if (outcome.mediaDispositions.some(record => record.pendingOperationIds.length)) audioElement = currentElement.cloneNode(false);
        }
        const preview = { owner: null, track: null, rtcSession: null, playbackPipeline: null, playbackTrack: null };
        preview.owner = createOwnerScope({ name: 'loopback-preview',
            onLateDisposal: event => { if (event.failure) this._reportOwnerFailure(event.failure); } });
        const mediaOwner = preview.owner.scope.child('media', { stop: () => { preview.track?.stop(); } });
        operation.pendingPreview = preview;
        try {
            const result = await mediaOwner.scope.run('loopback-preview-start', async scope => {
                scope.commit('loopback-preview-track', () => {
                    preview.track = sharedMicManager.createTransmitPreviewTrack();
                    if (!preview.track || preview.track.kind !== 'audio') throw new Error('Transmit preview mic track is unavailable');
                });
                const rtcSession = await scope.run('loopback-rtc-start', () => this._createLocalWebRtcLoopback(preview.track, scope));
                scope.commit('loopback-rtc-publication', () => {
                    preview.rtcSession = rtcSession;
                    preview.playbackPipeline = this._createLoopbackPlaybackPipeline(rtcSession.decodedTrack, audioElement, scope);
                });
                const started = await scope.run('loopback-playback-start', () => preview.playbackPipeline.start(this._playbackOwners.get(preview.playbackPipeline).scope,
                    failure => this._reportOwnerFailure(failure)));
                if (started.disposition !== 'applied') return started;
                return scope.commit('loopback-preview-ready', () => preview.playbackPipeline.scope.commit('loopback-playback-ready', () => {
                    registerMediaSinkTarget(audioElement, preview.playbackPipeline.scope);
                    preview.playbackTrack = preview.playbackPipeline.getOutputTrack();
                    if (!preview.playbackTrack || preview.playbackTrack.kind !== 'audio') throw new Error('Mic test remote playback pipeline did not produce an audio output track');
                    return started;
                }));
            });
            const published = result.disposition === 'applied' ? preview.playbackPipeline.scope.commit('loopback-preview-publication', () => {
                this._assertLoopbackOperationCurrent(operation);
                if (audioElement !== currentElement) currentElement.replaceWith(audioElement);
                operation.preview = preview;
                operation.pendingPreview = null;
                operation.rtcSession = preview.rtcSession;
                operation.playbackPipeline = preview.playbackPipeline;
                operation.playbackTrack = preview.playbackTrack;
                this._loopbackRtcSession = preview.rtcSession;
                this._loopbackPlaybackPipeline = preview.playbackPipeline;
                this._loopbackPlaybackTrack = preview.playbackTrack;
                return result;
            }) : result;
            if (published.disposition !== 'applied') {
                const outcome = await preview.owner.retire('preview-start-ended');
                this._retirementErrors(outcome);
                const failures = [...outcome.disposerFailures, ...outcome.bodyFailures.filter(failure => failure.error !== published.failure)];
                if (failures.length) throw new AggregateError(failures.map(failure => failure.error), 'Mic test preview retirement failed');
            }
            return published;
        } catch (error) {
            const cancelled = preview.owner.scope.isCancellation(error);
            const outcome = await preview.owner.retire('preview-start-ended');
            const failures = this._retirementErrors(outcome).filter(failure => failure !== error);
            if (failures.length) throw new AggregateError([error, ...failures], 'Mic test preview failed and cleanup also failed');
            if (cancelled) return mediaResult('cancelled', 'owner-retired');
            throw error;
        } finally {
            if (operation.pendingPreview === preview) operation.pendingPreview = null;
        }
    }

    _refreshMonitoringSource({ speakerOperation = null, loopbackOperation = null } = {}) {
        if (speakerOperation) this._assertSpeakerTestOperationCurrent(speakerOperation);
        if (loopbackOperation) this._assertLoopbackOperationCurrent(loopbackOperation);
        const currentSpeakerOperation = this._speakerTestOperation;
        if (!currentSpeakerOperation || currentSpeakerOperation.child.scope.retired || !currentSpeakerOperation.monitorStream) {
            return this._refreshLoopbackMonitoringSource(speakerOperation, loopbackOperation);
        }
        const sharedMicManager = this._getSharedMicManager();
        const scope = currentSpeakerOperation.child.scope;
        return scope.run('speaker-monitor-refresh', async scope => {
            const previousMonitor = currentSpeakerOperation.monitor;
            currentSpeakerOperation.monitor = null;
            if (previousMonitor) {
                const outcome = await scope.run('speaker-monitor-detach', () => previousMonitor.detach());
                const errors = this._retirementErrors(outcome);
                if (errors.length === 1) throw errors[0];
                if (errors.length) throw new AggregateError(errors, 'Audio test monitor retirement failed');
            }
            scope.commit('speaker-monitor-admission', () => {
                currentSpeakerOperation.monitor = sharedMicManager.beginMonitoring({ source: currentSpeakerOperation.monitorStream });
            });
            const ready = await scope.run('speaker-monitor-ready', () => currentSpeakerOperation.monitor.ready);
            return scope.commit('speaker-monitor-ready', () => {
                if (ready.disposition === 'failed') throw ready.failure;
                return ready;
            });
        });
    }

    async _refreshLoopbackMonitoringSource(speakerTest, loopbackTest) {
        const sharedMicManager = this._getSharedMicManager();
        const currentLoopbackOperation = this._loopbackOperation;
        if (
            currentLoopbackOperation
            && !currentLoopbackOperation.cancelled
            && currentLoopbackOperation.playbackTrack
        ) {
            await this._retireMonitoringSource(currentLoopbackOperation.monitor);
            this._assertLoopbackOperationCurrent(currentLoopbackOperation);
            const retiredMonitorTrack = currentLoopbackOperation.monitorTrack;
            currentLoopbackOperation.monitorTrack = null;
            retiredMonitorTrack?.stop();
            currentLoopbackOperation.monitorTrack = currentLoopbackOperation.playbackTrack.clone();
            const monitorTrack = currentLoopbackOperation.monitorTrack;
            if (monitorTrack) {
                currentLoopbackOperation.monitor = sharedMicManager.beginMonitoring({ source: new MediaStream([monitorTrack]) });
                const ready = await currentLoopbackOperation.monitor.ready;
                if (ready.disposition === 'failed') throw ready.failure;
                if (ready.disposition !== 'applied') throw new LoopbackOperationCancelledError();
                if (loopbackTest) {
                    this._assertLoopbackOperationCurrent(loopbackTest);
                }
                return;
            }
        }

        await this._retireMonitoringSource(speakerTest?.monitor);
        await this._retireMonitoringSource(loopbackTest?.monitor);
    }

    async _retireMonitoringSource(monitor) {
        if (!monitor) return;
        const outcome = await monitor.detach();
        const errors = this._retirementErrors(outcome);
        if (errors.length === 1) throw errors[0];
        if (errors.length) throw new AggregateError(errors, 'Audio test monitor retirement failed');
    }

    _createLoopbackPlaybackPipeline(decodedTrack, audioElement, parentScope) {
        let pipeline = null;
        let retirementReason = null;
        const owner = parentScope.child('loopback-playback', { stop: reason => {
            retirementReason = reason;
            pipeline?.stopMedia();
        } });
        pipeline = owner.scope.adopt('playback-pipeline', new RemoteAudioPlaybackPipeline({
            logger: this.logger,
            peerId: 'mic-loopback-preview',
            displayName: 'Mic Test',
            consumerId: 'local-loopback',
            audioTrack: decodedTrack,
            audioElement,
            getSelectedAudioOutput: () => this.getAudioDeviceManager().getSelectedOutputDevice(),
            volume: 1,
            removeAudioElementOnCleanup: false
        }), resource => {
            if (retirementReason !== 'preview-replaced') return resource.cleanup();
            resource.audioElement = null;
            let releaseError;
            try {
                if (resource.eventHandlers.error) audioElement.removeEventListener('error', resource.eventHandlers.error);
            } catch (error) { releaseError = error; }
            const cleanup = resource.cleanup();
            if (!releaseError) return cleanup;
            return cleanup.then(() => { throw releaseError; }, error => {
                throw new AggregateError([releaseError, error], 'Loopback playback cleanup failed');
            });
        });
        this._playbackOwners.set(pipeline, owner);
        return pipeline;
    }


    _retirementErrors(outcome) {
        const failures = [...outcome.bodyFailures, ...outcome.disposerFailures];
        for (const failure of failures) this._reportOwnerFailure(failure);
        return failures.map(failure => failure.error);
    }

    _reportOwnerFailure(failure) { reportOwnerFailure(this.logger, failure); }

    async _stopLoopbackAfterPreviewFailure(error) {
        this._reportOwnerFailure({ owner: 'loopback-preview', stage: 'preview-path', error });
        this._setWarning(`Mic test failed: ${error?.message || 'unknown error'}`);
        try {
            await this.stopLoopback({
                clearWarning: false,
                reason: 'preview-path-failed'
            });
        } catch (cleanupError) {
            throw new AggregateError(
                [error, cleanupError],
                'Mic test playback path failed and cleanup also failed'
            );
        }
    }

    async _routeActiveLoopbackAudioElement(reason = 'loopback-route') {
        if (!this._loopbackPlaybackPipeline) {
            if (this.isLoopbackActive || this._loopbackStarting) {
                throw new Error('Mic test playback pipeline is unavailable for output routing');
            }
            return null;
        }

        const result = await this._loopbackPlaybackPipeline.routeOutput();
        this.logger.client.debug('[LoopbackManager] Audio output routing result:', {
            reason,
            result
        });
        return result;
    }

    async _setAudioSinkId(audioElement, { scope, requireAudioTrack = false }) {
        const selectedOutputId = this.getAudioDeviceManager()?.getSelectedOutputDevice?.();
        if (!audioElement) {
            return;
        }

        if (requireAudioTrack === true) {
            const trackCount = typeof audioElement.srcObject?.getAudioTracks === 'function'
                ? audioElement.srcObject.getAudioTracks().length
                : 0;
            if (trackCount < 1) {
                throw new Error('Cannot route mic test output before remoteAudio.srcObject contains a decoded audio track');
            }
        }

        registerMediaSinkTarget(audioElement, scope);
        const result = await scope.run('speaker-sink-routing', () => routeMediaElementSink(audioElement, selectedOutputId, {
            scope, label: audioElement.id || 'loopback audio'
        }));
        if (requireAudioTrack === true && result?.skipped && result.reason === 'no-audio-track') {
            throw new Error('Cannot route mic test output because the decoded audio track is missing');
        }
        return scope.commit('speaker-sink-result', () => {
            this.logger.client.debug('[LoopbackManager] Audio output routing result:', result);
            return result;
        });
    }

    _attachSharedTrackListener(operation = this._loopbackOperation) {
        if (this._sharedTrackUnsubscribe) {
            return;
        }

        this._sharedTrackUnsubscribe = this._getSharedMicManager().subscribeTrackChanges(() => {
            if (!operation || operation !== this._loopbackOperation || operation.state !== 'active') {
                return;
            }

            this._resyncLoopbackAudioElement(operation)
                .then(async result => {
                    if (result.disposition !== 'applied') return result;
                    await this._refreshMonitoringSource({ loopbackOperation: operation });
                    this._assertLoopbackOperationCurrent(operation);
                    const sharedMicManager = this._getSharedMicManager();
                    this._updateAppliedSettings(sharedMicManager.getAppliedTrackSettings());
                    this._logLoopbackProcessingConfirmation('loopback-track-updated', sharedMicManager, {
                        roomMicReused: this._shouldReuseActiveRoomMic(sharedMicManager)
                    });
                    return result;
                })
                .catch((error) => {
                    if (!(error instanceof LoopbackOperationCancelledError)) {
                        this._reportOwnerFailure({ owner: 'loopback-preview', stage: 'shared-track', error });
                    }
                });
        });
    }

    _detachSharedTrackListener() {
        const unsubscribe = this._sharedTrackUnsubscribe;
        this._sharedTrackUnsubscribe = null;
        unsubscribe?.();
    }

    _updateMeter(level01) {
        const bar = this.elements.audioLevelBar;
        const val = this.elements.audioLevelValue;
        const pct = Math.min(100, Math.round((Number(level01) || 0) * 255));
        const width = pct + '%';
        const text = pct.toString();
        if (bar && bar.style.width !== width) bar.style.width = width;
        if (val && val.textContent !== text) val.textContent = text;
    }

    _updateAppliedSettings(settings) {
        const set = (el, v) => {
            if (el) {
                el.textContent = (v === undefined || v === null || v === '') ? '-' : String(v);
            }
        };

        set(this.elements.appliedEC, settings.echoCancellation);
        set(this.elements.appliedNS, settings.noiseSuppression);
        set(this.elements.appliedAGC, settings.autoGainControl);
        set(this.elements.appliedSR, settings.sampleRate);
        set(this.elements.appliedCh, settings.channelCount || settings.channels);
    }

    getDiagnosticsSnapshot() {
        const rtcSession = this._loopbackRtcSession;
        return {
            source: 'loopback-manager-audio-diagnostics',
            active: this.isLoopbackActive === true,
            transmittedLoopback: {
                source: 'transmit-preview-local-rtc-remote-playback-output',
                active: Boolean(rtcSession),
                senderConnectionState: rtcSession?.senderPc?.connectionState || null,
                receiverConnectionState: rtcSession?.receiverPc?.connectionState || null,
                senderIceConnectionState: rtcSession?.senderPc?.iceConnectionState || null,
                receiverIceConnectionState: rtcSession?.receiverPc?.iceConnectionState || null,
                playbackTrack: this._describeTrack(this._loopbackPlaybackTrack),
                playbackPipeline: this._loopbackPlaybackPipeline?.describe?.() || null,
                previewStages: [
                    'processed-send-track',
                    'transmit-preview-clone',
                    'local-webrtc-decoded',
                    'remote-playback-processor-output'
                ]
            }
        };
    }

    async collectLoopbackStats() {
        const rtcSession = this._loopbackRtcSession;
        if (!rtcSession) {
            return {
                source: 'loopback-manager-local-rtc-stats',
                active: false,
                sender: [],
                receiver: []
            };
        }

        const [senderStats, receiverStats] = await Promise.all([
            rtcSession.senderPc.getStats(),
            rtcSession.receiverPc.getStats()
        ]);

        return {
            source: 'loopback-manager-local-rtc-stats',
            active: true,
            sender: this._summarizeStatsReport(senderStats),
            receiver: this._summarizeStatsReport(receiverStats)
        };
    }

    _handleMicProcessingStatus(status) {
        if (this.elements.micProcessingWarning) {
            this.elements.micProcessingWarning.textContent = status.warning || '';
        }
    }

    _buildLoopbackProcessingConfirmation(reason, sharedMicManager, context = {}) {
        const status = sharedMicManager?.getStatus?.() || {};
        const activeConfig = summarizeMicProcessingConfig(status.config);
        const requestedConfig = summarizeMicProcessingConfig(context.requestedConfig);
        const appliedSettings = summarizeAppliedCaptureSettings(sharedMicManager?.getAppliedTrackSettings?.() || {});

        return {
            source: 'loopback-mic-processing-confirmation',
            reason: String(reason || 'loopback-processing-confirmed'),
            selectedMode: activeConfig?.mode ?? '',
            effectiveMode: status.effectiveMode ?? 'raw',
            processingEngine: status.processingEngine || 'raw',
            resamplerMode: status.resamplerMode || 'none',
            healthy: status.healthy === true,
            severity: status.severity || 'none',
            warning: status.warning || '',
            activeConfig,
            requestedConfig,
            appliedCapture: appliedSettings,
            roomMicReused: context.roomMicReused === true
        };
    }

    _logLoopbackProcessingConfirmation(reason, sharedMicManager, context = {}) {
        if (!this.isLoopbackActive && !this._loopbackStarting) {
            return;
        }

        const confirmation = this._buildLoopbackProcessingConfirmation(reason, sharedMicManager, context);
        const confirmationKey = JSON.stringify({
            reason: confirmation.reason,
            selectedMode: confirmation.selectedMode,
            effectiveMode: confirmation.effectiveMode,
            processingEngine: confirmation.processingEngine,
            resamplerMode: confirmation.resamplerMode,
            activeConfig: confirmation.activeConfig,
            appliedCapture: confirmation.appliedCapture,
            roomMicReused: confirmation.roomMicReused
        });
        if (confirmationKey === this._lastProcessingConfirmationKey) {
            return;
        }
        this._lastProcessingConfirmationKey = confirmationKey;

        const logger = this.logger?.client?.info || this.logger?.client?.debug;
        logger?.call(this.logger?.client, '[LoopbackManager] Mic test processing confirmed', confirmation);
    }

    get isActive() {
        return this.isLoopbackActive;
    }

    _buildLoopbackAcquireOptions(sharedMicManager, roomClient = null) {
        if (this._shouldReuseActiveRoomMic(sharedMicManager, roomClient)) {
            this.logger?.client?.debug?.('[LoopbackManager] Reusing active room mic path for mic test');
            return {};
        }

        return {
            inputDeviceId: this.getAudioDeviceManager()?.getSelectedInputDevice?.(),
            processingConfig: this._getCurrentMicProcessingConfig()
        };
    }

    _shouldReuseActiveRoomMic(sharedMicManager, roomClient = null) {
        const resolvedRoomClient = roomClient || (typeof this.getActiveVoiceSession === 'function' ? this.getActiveVoiceSession() : null);
        const audioProducer = resolvedRoomClient?.audioProducer;
        return !!(audioProducer?.isEnabled?.() && sharedMicManager?.hasOwner?.('room'));
    }

    async _awaitActiveVoiceSessionMicStartup() {
        const roomClient = typeof this.getActiveVoiceSession === 'function' ? this.getActiveVoiceSession() : null;
        const pendingStartup = roomClient?._initialMediaStartupPromise;
        if (!pendingStartup || typeof pendingStartup.then !== 'function') {
            return roomClient;
        }

        try {
            await pendingStartup;
        } catch (error) {
            this.logger.client.warn('[LoopbackManager] Waiting for active room mic startup failed:', error);
        }

        return typeof this.getActiveVoiceSession === 'function' ? this.getActiveVoiceSession() : null;
    }

    _setWarning(message) {
        const el = this.elements.audioWarning;
        if (!el) return;

        if (this._warningTimer) {
            clearTimeout(this._warningTimer);
            this._warningTimer = null;
        }

        el.textContent = message || '';
        if (message) {
            this._warningTimer = setTimeout(() => {
                el.textContent = '';
                this._warningTimer = null;
            }, 4000);
        }
    }

    isVoiceChatMuteRequested() {
        const operation = this._loopbackOperation;
        return Boolean(
            operation
            && !operation.cancelled
            && operation.autoMuteVoiceChat
            && (operation.state === 'starting' || operation.state === 'active')
        );
    }

    async _autoMuteVoiceChat(operation, roomClient = null) {
        const resolvedRoomClient = roomClient || (typeof this.getActiveVoiceSession === 'function' ? this.getActiveVoiceSession() : null);
        const audioProducer = resolvedRoomClient?.audioProducer;

        if (!audioProducer?.isEnabled?.()) {
            return;
        }
        if (typeof audioProducer._pauseForLoopback !== 'function') {
            throw new Error('[LoopbackManager] Active audio producer cannot be protected for mic test loopback');
        }

        operation.guardedProducers.add(audioProducer);
        const result = await audioProducer._pauseForLoopback();
        if (result.disposition === 'failed') throw result.failure;
        if (result.disposition !== 'applied') return;
        this.logger.client.debug('[LoopbackManager] Auto-muted voice chat for mic test');
    }

    async _resumeProducerFromLoopback(audioProducer) {
        if (!audioProducer?.isEnabled?.()) {
            return;
        }
        if (typeof audioProducer._resumeFromLoopback !== 'function') {
            throw new Error('[LoopbackManager] Active audio producer cannot restore mic test loopback mute state');
        }
        const result = await audioProducer._resumeFromLoopback();
        if (result.disposition === 'failed') throw result.failure;
        this.logger.client.debug('[LoopbackManager] Restored voice chat mute state after mic test');
    }

    async _unwindLoopbackOperation(operation) {
        if (operation.unwindPromise) {
            return await operation.unwindPromise;
        }
        operation.unwindPromise = this._performLoopbackOperationUnwind(operation);
        return await operation.unwindPromise;
    }

    async _performLoopbackOperationUnwind(operation) {
        const errors = [];
        let monitorCleanup;
        try { monitorCleanup = operation.monitor?.detach(); } catch (error) { errors.push(error); }
        const monitorTrack = operation.monitorTrack;
        operation.monitor = null;
        operation.monitorTrack = null;
        try { monitorTrack?.stop(); } catch (error) { errors.push(error); }
        operation.cancelled = true;
        operation.state = 'stopping';
        if (this._loopbackOperation === operation) {
            this.isLoopbackActive = false;
            this._loopbackStarting = false;
        }

        try {
            if (this._loopbackOperation === operation) {
                this._detachSharedTrackListener();
            }
        } catch (error) {
            errors.push(error);
        }

        const previews = [operation.pendingPreview, operation.preview].filter(Boolean);
        const retirements = previews.map(async preview => {
            try {
                const outcome = await preview.owner.retire('mic-test-stop');
                errors.push(...this._retirementErrors(outcome));
            } catch (error) { errors.push(error); }
        });
        const syncing = this._loopbackSyncPromise;
        operation.pendingPreview = null;
        operation.preview = null;
        operation.playbackPipeline = null;
        operation.rtcSession = null;
        operation.playbackTrack = null;
        if (this._loopbackOperation === operation) {
            this._loopbackPlaybackPipeline = null;
            this._loopbackRtcSession = null;
            this._loopbackPlaybackTrack = null;
        }
        if (syncing) {
            try { await syncing; } catch (error) {
                if (!(error instanceof LoopbackOperationCancelledError)) errors.push(error);
            }
        }
        await Promise.all(retirements);

        if (operation.micOwnerAcquired) {
            operation.micOwnerAcquired = false;
            try {
                await this._getSharedMicManager().release('loopback');
            } catch (error) {
                errors.push(error);
            }
        }

        try {
            await this._refreshMonitoringSource();
        } catch (error) {
            errors.push(error);
        }

        const activeProducer = typeof this.getActiveVoiceSession === 'function'
            ? this.getActiveVoiceSession()?.audioProducer
            : null;
        if (operation.autoMuteVoiceChat && activeProducer?.isEnabled()) {
            operation.guardedProducers.add(activeProducer);
        }
        for (const producer of operation.guardedProducers) {
            try {
                await this._resumeProducerFromLoopback(producer);
            } catch (error) {
                errors.push(error);
            }
        }
        operation.guardedProducers.clear();

        const processingOwner = this._loopbackProcessingOwner;
        if (processingOwner?.operation === operation) {
            try {
                processingOwner.service.setLoopbackProcessingActive(false);
                this._loopbackProcessingOwner = null;
            } catch (error) {
                errors.push(error);
            }
        }
        if (monitorCleanup) {
            try {
                const outcome = await monitorCleanup;
                errors.push(...this._retirementErrors(outcome));
            } catch (error) { errors.push(error); }
        }
        operation.state = errors.length ? 'failed' : 'idle';
        return errors;
    }

    _getCurrentMicProcessingConfig() {
        try {
            const config = this.getMicProcessingConfig();
            return config && typeof config === 'object' ? config : {};
        } catch (_) {
            return {};
        }
    }

    async updateLoopbackProcessingConfig(config) {
        const operation = this._loopbackOperation;
        if (!this.isLoopbackActive || !operation) {
            return;
        }

        try {
            const sharedMicManager = this._getSharedMicManager();
            const configurationResult = await sharedMicManager.updateProcessingConfig(config);
            if (configurationResult.disposition !== 'applied') return configurationResult;
            this._assertLoopbackOperationCurrent(operation);
            const result = await this._resyncLoopbackAudioElement(operation);
            if (result.disposition !== 'applied') return result;
            this._assertLoopbackOperationCurrent(operation);
            await this._refreshMonitoringSource({ loopbackOperation: operation });
            this._assertLoopbackOperationCurrent(operation);
            this._updateAppliedSettings(sharedMicManager.getAppliedTrackSettings());
            this._handleMicProcessingStatus(sharedMicManager.getStatus?.() || {});
            this._logLoopbackProcessingConfirmation('loopback-processing-updated', sharedMicManager, {
                requestedConfig: config,
                roomMicReused: this._shouldReuseActiveRoomMic(sharedMicManager)
            });
            this.logger.client.debug('[LoopbackManager] Updated mic test processing config:', config);
            return result;
        } catch (error) {
            if (!(error instanceof LoopbackOperationCancelledError)) {
                this._reportOwnerFailure({ owner: 'loopback-preview', stage: 'processing-config', error });
                this._setWarning(`Unable to update mic test: ${error?.message || 'unknown error'}`);
            }
            throw error;
        }
    }

    async _createLocalWebRtcLoopback(inputTrack, parentScope) {
        const state = { senderPc: null, receiverPc: null, decodedTrack: null, timeout: null, finish: null };
        const owner = parentScope.child('loopback-rtc', { stop: () => {
            clearTimeout(state.timeout);
            state.timeout = null;
            if (state.senderPc) state.senderPc.onicecandidate = null;
            if (state.receiverPc) { state.receiverPc.onicecandidate = null; state.receiverPc.ontrack = null; }
            const failures = [];
            for (const stop of [() => state.decodedTrack?.stop(), () => state.senderPc?.close(), () => state.receiverPc?.close(), () => state.finish?.(null)]) {
                try { stop(); } catch (error) { failures.push(error); }
            }
            if (failures.length) throw new AggregateError(failures, 'Local WebRTC loopback stop failed');
        } });
        try {
            return await owner.scope.run('loopback-rtc-create', async scope => {
                let resolveDecoded;
                let rejectDecoded;
                const decoded = new Promise((resolve, reject) => { resolveDecoded = resolve; rejectDecoded = reject; });
                scope.commit('loopback-peer-construction', () => {
                    state.senderPc = new RTCPeerConnection({ iceServers: [] });
                    state.receiverPc = new RTCPeerConnection({ iceServers: [] });
                    state.finish = value => { clearTimeout(state.timeout); state.timeout = null; resolveDecoded(value); };
                    state.timeout = setTimeout(() => { state.timeout = null; rejectDecoded(new Error('Timed out waiting for local WebRTC decoded loopback track')); }, 5000);
                    state.receiverPc.ontrack = event => {
                        const track = event.track;
                        if (!track) { rejectDecoded(new Error('Local WebRTC loopback did not provide a decoded audio track')); return; }
                        if (scope.retired) {
                            try { scope.adopt('late-loopback-decoded', track, resource => resource.stop()); }
                            catch (error) { if (!scope.isCancellation(error)) throw error; }
                            return;
                        }
                        scope.commit('loopback-decoded-track', () => { state.decodedTrack = track; state.finish(track); });
                    };
                    for (const [source, target] of [[state.senderPc, state.receiverPc], [state.receiverPc, state.senderPc]]) {
                        source.onicecandidate = event => {
                            if (!event.candidate || scope.retired) return;
                            scope.run('loopback-ice-candidate', async current => {
                                await current.wait('loopback-add-ice-candidate', () => target.addIceCandidate(event.candidate));
                            }).catch(error => { if (!scope.isCancellation(error)) this._reportOwnerFailure({ owner: 'loopback-preview', stage: 'ice-candidate', error }); });
                        };
                    }
                    state.senderPc.addTrack(inputTrack, new MediaStream([inputTrack]));
                });
                const received = scope.wait('loopback-decoded-acquisition', () => decoded, track => {
                    if (track && track !== state.decodedTrack) track.stop();
                });
                received.catch(() => {});
                const offer = await scope.wait('loopback-create-offer', () => state.senderPc.createOffer({ offerToReceiveAudio: false, offerToReceiveVideo: false }));
                await scope.wait('loopback-sender-description', () => state.senderPc.setLocalDescription(offer));
                await scope.wait('loopback-receiver-offer', () => state.receiverPc.setRemoteDescription(offer));
                const answer = await scope.wait('loopback-create-answer', () => state.receiverPc.createAnswer());
                await scope.wait('loopback-receiver-description', () => state.receiverPc.setLocalDescription(answer));
                await scope.wait('loopback-sender-answer', () => state.senderPc.setRemoteDescription(answer));
                const decodedTrack = await scope.run('loopback-decoded-observation', () => received);
                if (!decodedTrack || decodedTrack.kind !== 'audio') throw new Error('Local WebRTC mic preview did not produce a decoded audio track');
                return { senderPc: state.senderPc, receiverPc: state.receiverPc, inputTrack, decodedTrack };
            });
        } catch (error) {
            const outcome = await owner.retire('loopback-rtc-start-ended');
            const failures = this._retirementErrors(outcome).filter(failure => failure !== error);
            if (failures.length) throw new AggregateError([error, ...failures], 'Local WebRTC startup and cleanup failed');
            throw error;
        }
    }


    _describeTrack(track) {
        if (!track) {
            return null;
        }
        return {
            id: track.id,
            kind: track.kind,
            label: track.label || '',
            enabled: track.enabled !== false,
            muted: track.muted === true,
            readyState: track.readyState,
            settings: typeof track.getSettings === 'function' ? track.getSettings() : {}
        };
    }

    _summarizeStatsReport(statsReport) {
        const entries = [];
        if (!statsReport || typeof statsReport.forEach !== 'function') {
            return entries;
        }
        statsReport.forEach((report) => {
            if (!report || typeof report !== 'object') {
                return;
            }
            const kind = report.kind ?? null;
            const type = String(report.type || '');
            if (!['outbound-rtp', 'remote-inbound-rtp', 'inbound-rtp', 'codec', 'candidate-pair', 'transport', 'media-source'].includes(type)) {
                return;
            }
            entries.push({
                id: String(report.id || ''),
                type,
                kind,
                mimeType: report.mimeType || null,
                clockRate: Number.isFinite(Number(report.clockRate)) ? Number(report.clockRate) : null,
                sdpFmtpLine: report.sdpFmtpLine || null,
                bytesSent: Number.isFinite(Number(report.bytesSent)) ? Number(report.bytesSent) : null,
                packetsSent: Number.isFinite(Number(report.packetsSent)) ? Number(report.packetsSent) : null,
                bytesReceived: Number.isFinite(Number(report.bytesReceived)) ? Number(report.bytesReceived) : null,
                packetsReceived: Number.isFinite(Number(report.packetsReceived)) ? Number(report.packetsReceived) : null,
                packetsLost: Number.isFinite(Number(report.packetsLost)) ? Number(report.packetsLost) : null,
                jitter: Number.isFinite(Number(report.jitter)) ? Number(report.jitter) : null,
                roundTripTime: Number.isFinite(Number(report.roundTripTime)) ? Number(report.roundTripTime) : null,
                audioLevel: Number.isFinite(Number(report.audioLevel)) ? Number(report.audioLevel) : null,
                totalAudioEnergy: Number.isFinite(Number(report.totalAudioEnergy)) ? Number(report.totalAudioEnergy) : null,
                totalSamplesDuration: Number.isFinite(Number(report.totalSamplesDuration)) ? Number(report.totalSamplesDuration) : null,
                concealedSamples: Number.isFinite(Number(report.concealedSamples)) ? Number(report.concealedSamples) : null,
                silentConcealedSamples: Number.isFinite(Number(report.silentConcealedSamples)) ? Number(report.silentConcealedSamples) : null,
                concealmentEvents: Number.isFinite(Number(report.concealmentEvents)) ? Number(report.concealmentEvents) : null,
                availableOutgoingBitrate: Number.isFinite(Number(report.availableOutgoingBitrate)) ? Number(report.availableOutgoingBitrate) : null,
                currentRoundTripTime: Number.isFinite(Number(report.currentRoundTripTime)) ? Number(report.currentRoundTripTime) : null,
                state: report.state || null,
                selectedCandidatePairId: report.selectedCandidatePairId || null
            });
        });
        return entries;
    }

    _stopSpeakerTestMedia(operation) {
        const errors = [];
        const stop = action => { try { action(); } catch (error) { errors.push(error); } };
        if (this._speakerTestOperation === operation) {
            this._speakerTestOperation = null;
            this.isTestSoundActive = false;
            this._speakerMonitorStream = null;
            operation.restoreMonitoring = true;
            stop(() => this._updateSpeakerTestButtonLabel());
        }
        stop(() => { operation.monitorCleanup = operation.monitor?.detach(); });
        operation.monitor = null;
        stop(() => operation.audioElement.pause());
        stop(() => { operation.audioElement.srcObject = null; });
        stop(() => operation.audioElement.removeAttribute('src'));
        stop(() => operation.audioElement.load());
        stop(() => operation.audioElement.removeEventListener('ended', operation.stopHandler));
        stop(() => operation.audioElement.removeEventListener('error', operation.stopHandler));
        stop(() => operation.audioElement.remove());
        for (const track of operation.monitorStream?.getTracks() ?? []) {
            try { if (track.readyState !== 'ended') track.stop(); } catch (error) { errors.push(error); }
        }
        operation.monitorStream = null;
        if (errors.length) throw new AggregateError(errors, 'Speaker synchronous stop failed');
    }

    async _stopSpeakerTestOperation(operation) {
        if (!operation) return;
        const outcome = await operation.owner.retire('speaker-stopped');
        const errors = this._retirementErrors(outcome);
        if (errors.length === 1) throw errors[0];
        if (errors.length) throw new AggregateError(errors, 'Speaker test cleanup failed');
        return outcome;
    }

    async stopTestSound() {
        await this._stopSpeakerTestOperation(this._speakerTestOperation);
    }

    async stopAllAudioTesting() {
        this.logger.client.debug('[LoopbackManager] stopAllAudioTesting()');
        const results = await Promise.allSettled([
            this.stopTestSound(),
            this.stopLoopback()
        ]);
        const errors = results
            .filter((result) => result.status === 'rejected')
            .map((result) => result.reason);
        for (const error of errors) this._reportOwnerFailure({ owner: 'audio-test', stage: 'stop', error });
        if (errors.length === 1) {
            throw errors[0];
        }
        if (errors.length > 1) {
            throw new AggregateError(errors, 'Stopping audio tests failed');
        }
    }

    async destroy() {
        if (this._destroyed) {
            return;
        }
        this._destroyed = true;
        const errors = [];
        const results = await Promise.allSettled([
            this.stopTestSound(),
            this.stopLoopback({ reason: 'destroy' })
        ]);
        for (const result of results) {
            if (result.status === 'rejected') {
                errors.push(result.reason);
            }
        }

        clearTimeout(this._warningTimer);
        this._warningTimer = null;

        const finalizers = [
            () => this.elements.testSoundButton && this._testSoundHandler
                ? this.elements.testSoundButton.removeEventListener('click', this._testSoundHandler)
                : undefined,
            () => this.elements.micLoopbackButton && this._micLoopbackHandler
                ? this.elements.micLoopbackButton.removeEventListener('click', this._micLoopbackHandler)
                : undefined,
            () => this._micProcessingStatusHandler
                ? this.removeGlobalEventListener('mic-processing-status', this._micProcessingStatusHandler)
                : undefined,
            () => this._selectedAudioOutputChangedHandler
                ? this.removeGlobalEventListener('selectedAudioOutputChanged', this._selectedAudioOutputChangedHandler)
                : undefined,
            () => this._detachSharedTrackListener(),
            () => this._levelUnsubscribe?.()
        ];
        for (const finalize of finalizers) {
            try {
                finalize();
            } catch (error) {
                errors.push(error);
            }
        }
        this._levelUnsubscribe = null;
        this._testSoundHandler = null;
        this._micLoopbackHandler = null;
        this._micProcessingStatusHandler = null;
        this._selectedAudioOutputChangedHandler = null;

        this.logger.client.debug('[LoopbackManager] Cleanup complete');
        for (const error of errors) this._reportOwnerFailure({ owner: 'audio-test', stage: 'stop', error });
        if (errors.length === 1) {
            throw errors[0];
        }
        if (errors.length > 1) {
            throw new AggregateError(errors, 'LoopbackManager destroy cleanup failed');
        }
    }

}

export default LoopbackManager;

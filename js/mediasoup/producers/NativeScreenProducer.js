import { mediaResult, runMediaCommand, validateVoiceRetirementResponse, normalizeVoiceResponse } from '../voiceOwnerResults.js';
import { EventEmitter } from '../core/EventEmitter.js';
import { assertTemporalLayerRtpContract } from '../../../shared/temporalLayerRtpContract.mjs';
import { NativeCaptureSourceEvidenceError, validateCaptureEncoderStart, validateCaptureEncoderTransition, validateCaptureEncoderRetirement } from '../../../shared/captureEncoderCadenceContract.mjs';

function bytesToBase64Url(bytes) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let binary = '';
    for (const value of view) binary += String.fromCharCode(value);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

function isNativeSinkCadenceDisposition(value) {
    return value !== null && typeof value === 'object' &&
        Reflect.ownKeys(value).length === 2 &&
        Object.hasOwn(value, 'disposition') && Object.hasOwn(value, 'reason') &&
        value.disposition === 'not-applicable' && value.reason === 'native-sink-cadence-unavailable';
}

function isPendingCaptureCadence(value, snapshot) {
    return value !== null && typeof value === 'object' && Reflect.ownKeys(value).length === 4 &&
        ['disposition', 'captureGeneration', 'captureIdentity', 'sourceIdentity'].every(field => Object.hasOwn(value, field)) &&
        value.disposition === 'not-started' && Number.isSafeInteger(value.captureGeneration) && value.captureGeneration > 0 &&
        Number.isSafeInteger(value.captureIdentity) && value.captureIdentity > 0 &&
        typeof value.sourceIdentity === 'string' && value.sourceIdentity.length > 0 &&
        value.captureGeneration === snapshot?.captureGeneration && value.captureIdentity === snapshot.captureIdentity &&
        value.sourceIdentity === snapshot.sourceIdentity && ['not-started', 'awaiting-valid-source'].includes(snapshot.captureEncoderStart?.disposition) &&
        snapshot.captureEncoderStart?.snapshot === null && snapshot.captureEncoderStart.captureGeneration === value.captureGeneration &&
        snapshot.captureEncoderStart.captureIdentity === value.captureIdentity && snapshot.captureEncoderStart.sourceIdentity === value.sourceIdentity &&
        snapshot.bridgeOfferedSequence === 0 && snapshot.bridgeCompletedSequence === 0 &&
        Array.isArray(snapshot.branches) && snapshot.branches.length === 0;
}

function isInterruptedCaptureCadence(value, snapshot) {
    if (snapshot?.captureEncoderStart?.disposition !== 'rebuilding') return false;
    const expected = validateCaptureEncoderRetirement(snapshot.captureEncoderStart, snapshot);
    return value && Reflect.ownKeys(value).length === 6 &&
        Object.keys(expected).every(field => value[field] === expected[field]) &&
        snapshot.captureEncoderCadence && Reflect.ownKeys(snapshot.captureEncoderCadence).length === 6 &&
        Object.keys(expected).every(field => snapshot.captureEncoderCadence[field] === expected[field]);
}

function isCaptureSenderFinalizationCadenceValid(cadence, snapshot, pendingCapture) {
    if (isInterruptedCaptureCadence(cadence, snapshot)) return true;
    if (pendingCapture && isPendingCaptureCadence(cadence, snapshot)) return true;
    if (isNativeSinkCadenceDisposition(cadence) &&
        isNativeSinkCadenceDisposition(snapshot.captureEncoderCadence)) return true;
    return snapshot.captureEncoderCadence === undefined &&
        cadence?.disposition === undefined &&
        cadence?.schemaVersion === 1 &&
        cadence.captureGeneration === snapshot.captureGeneration &&
        cadence.captureIdentity === snapshot.captureIdentity && cadence.topologyEpoch === snapshot.topologyEpoch &&
        cadence.sourceIdentity === snapshot.sourceIdentity &&
        typeof cadence.elapsedNs === 'string' &&
        /^[1-9]\d*$/u.test(cadence.elapsedNs) &&
        Array.isArray(cadence.branches) &&
        cadence.branches.length === snapshot.branches.length &&
        cadence.branches.every((branch) => (
            Number.isSafeInteger(branch?.branchIndex) &&
            Number.isSafeInteger(branch?.configuredFps) &&
            Number.isSafeInteger(branch?.inputSampleDelta) &&
            Number.isSafeInteger(branch?.droppedSampleDelta) &&
            Number.isSafeInteger(branch?.outputFrameDelta) &&
            Number.isSafeInteger(branch?.maximumOutputFrames) &&
            Number.isFinite(branch?.observedFps) &&
            branch.inputSampleDelta >= 0 &&
            branch.inputSampleDelta <= branch.maximumOutputFrames &&
            branch.droppedSampleDelta >= 0 &&
            branch.outputFrameDelta >= 0 &&
            branch.outputFrameDelta <= branch.inputSampleDelta + 1
        ));
}

function sameTemporalLayerCounts(left, right) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
        return false;
    }
    return left.every((value, index) => Number(value) === Number(right[index]));
}

function matchesMediasoupSimulcastTemporalCapacityContract(declaredLayers, producedLayers) {
    if (!declaredLayers || !producedLayers) {
        return false;
    }
    if (
        Number(declaredLayers.spatialLayers) !== Number(producedLayers.spatialLayers) ||
        Number(declaredLayers.temporalLayers) !== Number(producedLayers.temporalLayers)
    ) {
        return false;
    }
    if (sameTemporalLayerCounts(declaredLayers.temporalLayerCounts, producedLayers.temporalLayerCounts)) {
        return true;
    }
    if (
        !Array.isArray(declaredLayers.temporalLayerCounts) ||
        !Array.isArray(producedLayers.temporalLayerCounts) ||
        declaredLayers.temporalLayerCounts.length !== producedLayers.temporalLayerCounts.length ||
        declaredLayers.temporalLayerCounts.length < 2
    ) {
        return false;
    }
    return Number(producedLayers.temporalLayerCounts[0]) === Number(declaredLayers.temporalLayers) &&
        declaredLayers.temporalLayerCounts.every((count, index) => (
            index === 0 || Number(count) === Number(producedLayers.temporalLayerCounts[index])
        ));
}



export class NativeScreenProducer extends EventEmitter {
    constructor(options) {
        super();
        for (const name of ['sendRequest', 'registerRemoteResource', 'retireInstance', 'retirePublication', 'getCaptureStopReceipt', 'reportOwnerFailure',
            'isDetailedScreenShareDiagnosticsEnabled', 'isAudioProduceSuppressed', 'normalizeScreenSharePolicy', 'applyScreenSharePolicy']) {
            if (typeof options[name] !== 'function') throw new TypeError(`NativeScreenProducer requires ${name}`);
        }
        if (typeof options.ownerScope?.child !== 'function') throw new TypeError('NativeScreenProducer requires ownerScope');
        this.scope = options.ownerScope;
        this._socket = options.socket;
        this._requestOwner = options.requestOwner;
        this._sendRequest = options.sendRequest;
        this._logger = options.logger;
        this._electronBridge = options.electronBridge;
        this._captureOperationId = options.captureOperationId;
        this._mediaEncryptionManager = options.mediaEncryptionManager;
        this._mediaTransformController = options.mediaTransformController;
        this._captureAudioMode = options.captureAudioMode;
        this._screenShareEncodingConfigApi = options.screenShareEncodingConfigApi;
        this._normalizeScreenSharePolicy = options.normalizeScreenSharePolicy;
        this._applyScreenSharePolicy = options.applyScreenSharePolicy;
        this._isDetailedScreenShareDiagnosticsEnabled = options.isDetailedScreenShareDiagnosticsEnabled;
        this._isAudioProduceSuppressed = options.isAudioProduceSuppressed;
        this.registerRemoteResource = options.registerRemoteResource;
        this.retireInstance = options.retireInstance;
        this.retirePublication = options.retirePublication;
        this.getCaptureStopReceipt = options.getCaptureStopReceipt;
        this.reportOwnerFailure = options.reportOwnerFailure;
        this._transportId = null;
        this._producerId = null;
        this._videoProductionAdmitted = false;
        this._audioProducerId = null;
        this._initialized = false;
        this._deviceLoaded = false;
        this._transportCreated = false;
        this._producing = false;
        this._producingAudio = false;
        this._nativeBindingsByKind = new Map();
        this._pendingProduceWaiters = new Map();
        this._nativeSenderClosePromise = null;
        this._localClosed = false;
        this._terminalStats = null;
        this._videoEncodingOptions = null;
        this._mediaMetadata = null;
        this._mediaSurfaceId = null;
        this.scope.adopt('native-finalization', this, resource => resource._finalize());
        this._setupEventListeners();
    }


    static isAvailable(bridge) { return Boolean(bridge.nativeSender); }
    get isScreenSharing() { return this._producing && !this.scope.retired; }
    get producerId() { return this._producerId; }
    get audioProducerId() { return this._audioProducerId; }

    prepare({ roomId, mediaRoomId, peerId, routerRtpCapabilities, videoEncodingOptions }) {
        return runMediaCommand(this.scope, 'native-prepare', async scope => {
            if (!NativeScreenProducer.isAvailable(this._electronBridge)) return mediaResult('refused', 'native-unavailable');
            if (!roomId || !mediaRoomId || !peerId || !routerRtpCapabilities) throw new TypeError('Native preparation requires room authority');
            scope.commit('native-room-authority', () => {
                this._roomId = roomId;
                this._mediaRoomId = mediaRoomId;
                this._peerId = peerId;
                this._videoEncodingOptions = this._normalizeVideoEncodingOptions(videoEncodingOptions);
            });
            await this._prepareMediaEncryptionSession();
            await this._invokeNativeLocal(() => this._getNativeSender().init());
            scope.commit('native-initialized', () => { this._initialized = true; });
            await this._loadDevice(routerRtpCapabilities);
            const transport = await this._createSendTransport();
            if (transport.disposition !== 'applied') return transport;
            return mediaResult('applied', null, this);
        }, this.reportOwnerFailure);
    }

    async enable(options) {
        const prepared = await this.prepare(options);
        return prepared.disposition === 'applied' ? await this.startProducing() : prepared;
    }
    registerVideoProducer() {
        return runMediaCommand(this.scope, 'native-video-registration', async () => {
            if (!this._transportCreated) return mediaResult('target-gone', 'native-transport-unavailable');
            if (!this._producing) { const result = await this._produce('video'); if (result.disposition !== 'applied') return result; }
            return mediaResult('applied', null, this._producerId);
        }, this.reportOwnerFailure);
    }
    startProducing() {
        return runMediaCommand(this.scope, 'native-producing', async scope => {
            const result = await this.registerVideoProducer();
            if (result.disposition !== 'applied') return result;
            if (this._shouldProduceAudio() && !this._producingAudio) { const result = await this._produce('audio'); if (result.disposition !== 'applied') return result; }
            this.requestKeyframe();
            const ready = await this._waitForVideoChannelReady();
            if (ready.disposition !== 'applied') return ready;
            return scope.commit('native-enabled', () => { this.emit('enabled'); return mediaResult('applied', null, this); });
        }, this.reportOwnerFailure);
    }
    updateVideoEncodingOptions(value) { this._videoEncodingOptions = this._normalizeVideoEncodingOptions(value); }

    bindCaptureStart({ operationId, attemptId, sourceIdentity }) {
        if (operationId !== this._captureOperationId || typeof attemptId !== 'string' || !attemptId ||
            typeof sourceIdentity !== 'string' || !sourceIdentity) throw new TypeError('Native capture start binding is invalid');
        this._captureAttemptId = attemptId;
        this._captureSourceIdentity = sourceIdentity;
    }

    async _readCaptureEncoderStart(scope) {
        const stats = await scope.wait('native-capture-source-start', () => this._getNativeSender().getCaptureEncoderStart());
        const receipt = { attemptId: stats?.attemptId, captureEncoderError: stats?.captureEncoder?.error,
            captureEncoderStart: stats?.captureEncoder?.metrics?.captureEncoderStart };
        const fail = field => { throw new NativeCaptureSourceEvidenceError(field, receipt); };
        const utilityError = receipt.captureEncoderError;
        if (utilityError?.code === 'NATIVE_CAPTURE_SOURCE_EVIDENCE_INVALID' && typeof utilityError.field === 'string') {
            throw new NativeCaptureSourceEvidenceError(utilityError.field, utilityError.receipt);
        }
        if (stats?.captureEncoder?.error !== null) fail('captureEncoder.error');
        if (stats?.attemptId !== this._captureAttemptId) fail('attemptId');
        const start = validateCaptureEncoderStart(receipt.captureEncoderStart, receipt);
        if (start.sourceIdentity !== this._captureSourceIdentity) fail('captureEncoderStart.sourceIdentity');
        if (this._captureEncoderStart) {
            for (const field of ['captureGeneration', 'captureIdentity']) {
                if (this._captureEncoderStart[field] !== start[field]) fail(`captureEncoderStart.${field}`);
            }
        }
        validateCaptureEncoderTransition(this._captureEncoderStart, start);
        return scope.commit('native-capture-source-evidence', () => { this._captureEncoderStart = structuredClone(start); return start; });
    }

    async _createSendTransport() {
        const owner = this.scope.child('native-transport');
        const resource = this.registerRemoteResource({ kind: 'native-transport', eventName: 'createWebRtcTransport', requestData: { roomId: this._roomId },
            start: () => this._sendRequest('createWebRtcTransport', { roomId: this._roomId, producing: true, consuming: false }),
            idFromAnswer: answer => answer.data.id,
            close: transportId => this._sendRequest('closeWebRtcTransport', { transportId }),
            validateClose: (answer, id) => validateVoiceRetirementResponse(answer, 'webRtcTransportClosed', 'transportId', id, this._roomId) });
        owner.scope.adopt('native-remote-transport', resource, remote => remote.dispose());
        return await owner.scope.run('native-transport-create', async scope => {
            const answer = await scope.wait('native-server-transport', () => resource.answer);
            if (answer.disposition) return answer;
            const info = answer.data;
            scope.commit('native-transport-identity', () => { this._transportId = info.id; });
            await this._invokeNativeLocal(() => this._getNativeSender().createTransport(info), 'Native transport creation failed', scope);
            return scope.commit('native-transport-publication', () => { this._transportCreated = true; return mediaResult('applied'); });
        });
    }

    _prepareMediaEncryptionSession() {
        return this.scope.run('native-prepareMediaEncryptionSession', async scope => {
            await scope.wait('native-room-keys', () => this._mediaEncryptionManager.whenRoomKeysReady(this._mediaRoomId));
            const surfaceId = crypto.randomUUID();
            const bindings = new Map();
            for (const [kind, codec] of [['video', 'video/h264'], ['audio', 'audio/opus']]) {
                const owner = scope.child(`native-${kind}-binding`);
                const binding = await owner.scope.wait('native-media-binding', () => this._mediaEncryptionManager.createMediaProducerBinding({
                    roomId: this._mediaRoomId, mediaSurfaceType: 'screen_share', mediaSurfaceId: surfaceId, kind, codec
                }), value => this._mediaEncryptionManager.discardProducerBinding(value));
                const consumed = this._mediaEncryptionManager.consumeProducerBinding(binding);
                const context = { ...consumed.metadata, frameSigningPrivateKeyBase64Url: bytesToBase64Url(consumed.signingPrivateKeyBytes) };
                consumed.signingPrivateKeyBytes.fill(0);
                owner.scope.adopt('native-binding-context', context, value => { value.frameSigningPrivateKeyBase64Url = ''; });
                scope.commit('native-binding-candidate', () => bindings.set(kind, { metadata: consumed.metadata, context, contextTaken: false, owner }));
            }
            scope.commit('native-binding-publication', () => {
                this._mediaSurfaceId = surfaceId;
                this._mediaMetadata = bindings.get('video').metadata;
                this._nativeBindingsByKind = bindings;
                this.emit('encryptionContextUpdated');
            });
        });
    }

    _registerNativeKeyEndpoint(scope) {
        const metadata = this._mediaMetadata;
        const unregister = this._mediaEncryptionManager.registerRoomEndpoint({ roomId: metadata.roomId,
            roomIncarnationId: metadata.roomIncarnationId, mlsGroupId: metadata.mlsGroupId,
            installKey: install => scope.run('native-key-install', async scope => {
                await this._invokeNativeLocal(() => this._getNativeSender().installMediaEncryptionKey(install), 'Native key installation failed', scope);
                return true;
            }), close: () => this.retirePublication('room-keys-ended') });
        scope.adopt('native-key-endpoint', unregister, dispose => dispose());
    }

    _invokeNativeLocal(start, message = 'Native local acquisition failed', scope = this.scope) {
        return scope.run('native-local-acquisition', async operation => {
            const result = await operation.wait('native-local-acquisition', () => start(), () => this._disposeNativeAcquisition());
            if (result?.success !== true) throw new Error(result?.error ?? message);
            return result;
        });
    }

    async _produce(kind) {
        const binding = this._nativeBindingsByKind.get(kind);
        const waiter = { promise: null, resolve: null, result: null };
        waiter.promise = new Promise(resolve => { waiter.resolve = result => {
            if (waiter.result !== null) return;
            waiter.result = result;
            resolve(result);
        }; });
        this._pendingProduceWaiters.set(kind, waiter);
        this.scope.adopt('native-produce-waiter', waiter, value => {
            if (this._pendingProduceWaiters.get(kind) === value) this._pendingProduceWaiters.delete(kind);
            value.resolve(mediaResult('cancelled', 'native-retired'));
        });
        const appData = this._buildScreenShareAppData(kind, kind === 'video' ? { videoLayerCapabilities: this._deriveVideoLayerCapabilities() } : {});
        const native = this._getNativeSender();
        const raw = kind === 'video' ? () => {
            this._videoProductionAdmitted = true;
            return native.produce({ appData, encodingOptions: { ...this._videoEncodingOptions, deferUntilAudioReady: this._shouldProduceAudio() },
                mediaEncryptionContext: this._takeNativeMediaEncryptionContext(kind) });
        } : () => native.produceAudio({ appData,
            mediaEncryptionContext: this._takeNativeMediaEncryptionContext(kind) });
        const publication = this.scope.wait(`native-${kind}-produce-callback`, () => waiter.promise);
        publication.catch(() => {});
        try {
            await this._invokeNativeLocal(raw, 'Native produce failed', binding.owner.scope);
            this.scope.commit('native-key-endpoint', () => this._registerNativeKeyEndpoint(this.scope));
            return await this.scope.run('native-produce-publication', () => publication);
        } catch (error) {
            if (this.scope.isCancellation(error) && waiter.result?.disposition === 'refused') return waiter.result;
            throw error;
        }
    }

    _setupEventListeners() {
        for (const [event, listener] of [
            ['transportConnect', data => this._handleTransportConnect(data)],
            ['transportProduce', data => this._handleTransportProduce(data)],
            ['error', data => this._handleError(data)],
            ['log', data => this._handleLog(data)]
        ]) {
            const cleanup = this._getNativeSender().on(event, listener);
            this.scope.adopt(`native-${event}-listener`, cleanup, dispose => dispose());
        }
    }

    _handleError(data) {
        if (this.scope.retired) return mediaResult('already-retired', 'native-retired');
        if (typeof data.operationId === 'string' && data.operationId !== this._captureOperationId) return mediaResult('target-gone', 'native-operation-absent');
        const error = new Error(`[${data.code}] ${data.message}`);
        error.code = data.code;
        error.exitCode = Number.isInteger(data.exitCode) ? data.exitCode : null;
        error.signal = typeof data.signal === 'string' ? data.signal : null;
        error.command = typeof data.command === 'string' ? data.command : null;
        error.source = typeof data.source === 'string' ? data.source : null;
        error.stderrTail = typeof data.stderrTail === 'string' ? data.stderrTail : null;
        this.reportOwnerFailure({ owner: 'native', stage: 'bridge-error', error });
        this.retirePublication('native-error');
        return mediaResult('failed', 'native-error', null, error);
    }

    async _handleTransportConnect(data) {
        const result = await runMediaCommand(this.scope, 'native-connect', async scope => {
            const answer = await scope.wait('native-connect-answer', () => normalizeVoiceResponse(scope, this._sendRequest('connectWebRtcTransport', {
                roomId: this._roomId, transportId: this._transportId, dtlsParameters: data.dtlsParameters
            }), this._socket, 'connectWebRtcTransport', this._requestOwner, { roomId: this._roomId, transportId: this._transportId }));
            if (answer.disposition) return answer;
            return scope.commit('native-connect-result', () => mediaResult('applied'));
        }, this.reportOwnerFailure);
        const reply = this._settleNativeReply(data, result);
        if (result.disposition === 'refused') {
            for (const waiter of this._pendingProduceWaiters.values()) waiter.resolve(result);
            this.retirePublication('native-connect-refused');
        }
        return reply;
    }

    async _handleTransportProduce(data) {
        if (this.scope.retired) return Promise.resolve(this._settleNativeReply(data, mediaResult('already-retired', 'native-retired')));
        const kind = data.kind;
        const binding = this._nativeBindingsByKind.get(kind);
        const owner = this.scope.child(`native-${kind}-producer`);
        const outcome = await runMediaCommand(owner.scope, 'native-producer-publication', async scope => {
            if (!binding || data.appData.mediaStreamId !== binding.metadata.mediaStreamId || data.appData.mlsGroupId !== binding.metadata.mlsGroupId) throw new TypeError('Native produce binding mismatch');
            if (kind === 'video') {
                const expectedRates = this._deriveVideoLayerCapabilities().configuredMaxFpsBySpatialLayer;
                const declaredRates = data.appData.videoLayerCapabilities?.configuredMaxFpsBySpatialLayer;
                if (!Array.isArray(declaredRates) || declaredRates.length !== expectedRates.length
                    || declaredRates.some((rate, index) => rate !== expectedRates[index])) {
                    throw new TypeError('Native configured rate advertisement mismatch');
                }
                assertTemporalLayerRtpContract(data.rtpParameters, 'Native producer RTP parameters');
                const produced = this._deriveVideoLayerCapabilitiesFromRtpParameters(data.rtpParameters);
                if (!matchesMediasoupSimulcastTemporalCapacityContract(data.appData.videoLayerCapabilities, produced)) throw new TypeError('Native temporal layer advertisement mismatch');
            }
            const remote = this.registerRemoteResource({ kind: `native-${kind}-producer`, eventName: 'produce', requestData: { roomId: this._roomId, transportId: this._transportId, kind },
                start: () => this._sendRequest('produce', { transportId: this._transportId, kind, rtpParameters: data.rtpParameters, appData: data.appData, roomId: this._roomId }),
                idFromAnswer: answer => answer.data.id,
                close: producerId => this._sendRequest('closeProducer', { producerId }),
                validateClose: (answer, id) => validateVoiceRetirementResponse(answer, 'producerClosed', 'producerId', id, this._roomId) });
            scope.adopt('native-remote-producer', remote, value => value.dispose());
            const answer = await scope.wait('native-produce-answer', () => remote.answer);
            if (answer.disposition) return answer;
            return scope.commit('native-producer-result', () => {
                if (kind === 'audio') { this._audioProducerId = answer.data.id; this._producingAudio = true; }
                else { this._producerId = answer.data.id; this._producing = true; this._handleScreenSharePolicy(answer.data.screenSharePolicy); }
                this._pendingProduceWaiters.get(kind)?.resolve(mediaResult('applied', null, answer.data));
                this.emit(kind === 'audio' ? 'audioProducerCreated' : 'producerCreated', { producerId: answer.data.id });
                return mediaResult('applied', null, answer.data.id);
            });
        }, this.reportOwnerFailure);
            const result = this._settleNativeReply(data, outcome);
            if (outcome.disposition !== 'applied') {
                this._pendingProduceWaiters.get(kind)?.resolve(outcome);
                await owner.retire('native-publication-ended');
            }
        return result;
    }

    _settleNativeReply(data, result) {
        try {
            if (data.kind) {
                if (result.disposition === 'applied') this._sendProduceResult({ ok: true, kind: data.kind, requestId: data.requestId, producerId: result.value });
                else if (result.disposition === 'refused') this._sendProduceResult({ ok: false, kind: data.kind, requestId: data.requestId, refusal: result.value });
                else this._sendProduceResult({ ok: false, kind: data.kind, requestId: data.requestId, error: result.failure?.message ?? result.reason });
            } else if (result.disposition === 'applied') this._sendConnectResult({ ok: true, requestId: data.requestId });
            else if (result.disposition === 'refused') this._sendConnectResult({ ok: false, requestId: data.requestId, refusal: result.value });
            else {
                const error = { message: result.failure?.message ?? result.reason };
                this._sendConnectResult({ ok: false, requestId: data.requestId, error: error.message });
            }
            return result;
        } catch (error) {
            this.reportOwnerFailure({ owner: 'native', stage: 'terminal-reply', error });
            this.retirePublication('native-terminal-reply-failed');
            return mediaResult('failed', 'native-terminal-reply-failed', null, error);
        }
    }

    _waitForVideoChannelReady(timeoutMs = 3000) {
        return this.scope.run('native-channel-ready', async scope => {
            let finish;
            let settled = false;
            let cleanup = null;
            const stopListening = () => {
                if (cleanup === null) return;
                const dispose = cleanup;
                cleanup = null;
                dispose();
            };
            const raw = new Promise(resolve => { finish = value => {
                if (settled) return;
                settled = true;
                stopListening();
                resolve(value);
            }; });
            cleanup = this._getNativeSender().on('videoChannelReady', () => finish(true));
            if (settled) stopListening();
            scope.adopt('native-channel-listener', stopListening, dispose => { dispose(); finish(false); });
            scope.adopt('native-channel-timer', setTimeout(() => finish(false), timeoutMs), timer => clearTimeout(timer));
            if (this._electronBridge.platform === 'win32') await this._readCaptureEncoderStart(scope);
            const state = await scope.wait('native-channel-start-state', () => this._getNativeSender().getProducerStartState());
            if (state.channelReady === true) scope.commit('native-channel-response', () => finish(true));
            const ready = await scope.wait('native-channel-ready-event', () => raw);
            if (!ready) {
                if (this._electronBridge.platform === 'win32') {
                    const start = await this._readCaptureEncoderStart(scope);
                    if (start.disposition === 'awaiting-valid-source' &&
                        ['window-minimized', 'empty-item-size', 'placeholder-dimensions'].includes(start.source.reason)) {
                        return mediaResult('refused', 'source-invalid', {
                            operationId: this._captureOperationId, attemptId: this._captureAttemptId,
                            captureGeneration: start.captureGeneration, captureIdentity: start.captureIdentity,
                            sourceIdentity: start.sourceIdentity, ...start.source
                        });
                    }
                }
                throw new Error('Native video channel ready timed out');
            }
            return mediaResult('applied');
        });
    }

    stopMedia() { this._getNativeSender().pause(); }
    disable() {
        if (this.scope.retired) return Promise.resolve(mediaResult('already-retired', 'native-retired'));
        return Promise.resolve(mediaResult('applied', 'publication-retirement-started', this.retirePublication('native-disabled')));
    }
    close() { return this.retireInstance('native-closed'); }
    pause() { return runMediaCommand(this.scope, 'native-pause', async scope => {
        scope.commit('native-pause-command', () => this._getNativeSender().pause()); return mediaResult('applied');
    }, this.reportOwnerFailure); }
    resume() { return runMediaCommand(this.scope, 'native-resume', async scope => {
        scope.commit('native-resume-command', () => this._getNativeSender().resume()); return mediaResult('applied');
    }, this.reportOwnerFailure); }
    requestKeyframe() { return this.scope.retired ? mediaResult('already-retired', 'native-retired') : mediaResult('applied', null, this._getNativeSender().requestKeyframe()); }
    retireProducerFromServer(id) {
        if (id !== this._producerId && id !== this._audioProducerId) return Promise.resolve(mediaResult('target-gone', 'native-producer-absent'));
        this.retirePublication('server-retired');
        return Promise.resolve(mediaResult('applied', 'server-retired'));
    }
    getPublicationRetirement() {
        const snapshot = this.scope.snapshot();
        return { local: snapshot.retired && snapshot.pendingAcquisitions.length === 0 ? 'complete' : 'pending', pending: snapshot.pendingAcquisitions };
    }
    getTransportRetirements() { return this.scope.snapshot().pendingAcquisitions; }

    _closeNativeSender() {
        if (!this._nativeSenderClosePromise) this._nativeSenderClosePromise = Promise.resolve(this._getNativeSender().close())
            .then(result => this._adoptNativeSenderCloseResult(result));
        return this._nativeSenderClosePromise;
    }

    _disposeNativeAcquisition() {
        if (!this._finalizationSealed) return this._finalize();
        if (this._localClosed && this.getCaptureStopReceipt()?.result?.status === 'superseded') return Promise.resolve();
        return Promise.resolve(this._getNativeSender().close()).then(result => this._adoptNativeSenderCloseResult(result));
    }

    _adoptNativeSenderCloseResult(result) {
        if (result.success === true && result.processExited !== true) throw new TypeError('Native sender close result is invalid');
        if (result.processExited === true) this._localClosed = true;
        if (result.success !== true) throw new Error(result.error);
    }

    _finalize() {
        if (!this._finalization) this._finalization = this._performFinalization().finally(() => { this._finalizationSealed = true; });
        return this._finalization;
    }

    async _performFinalization() {
        const receipt = this.getCaptureStopReceipt();
        let sealedStats = null;
        let stoppedBeforeVideo = null;
        const errors = [];
        try {
            const captureStopResult = receipt ? await receipt.completion : null;
            if (captureStopResult?.status === 'superseded') {
                if (captureStopResult.operationId !== this._captureOperationId ||
                    (this._captureAttemptId !== undefined && captureStopResult.attemptId !== this._captureAttemptId)) {
                    throw new TypeError('Native superseded retirement correlation is invalid');
                }
                this._localClosed = true;
                this.emit('disabled');
                return mediaResult('target-gone', 'native-capture-superseded', captureStopResult);
            }
            const neverStarted = captureStopResult?.status === 'alreadyStopped' && captureStopResult.neverStarted === true;
            if (neverStarted && captureStopResult.operationId !== this._captureOperationId) {
                throw new TypeError('Native never-started retirement correlation is invalid');
            }
            const options = captureStopResult && !neverStarted ? { captureStopResult } : {};
            const interruptedCapture = isInterruptedCaptureCadence(captureStopResult?.captureStopSnapshot?.captureEncoderCadence, captureStopResult?.captureStopSnapshot);
            if (captureStopResult?.captureStopSnapshot?.captureEncoderStart) {
                validateCaptureEncoderRetirement(this._captureEncoderStart, captureStopResult.captureStopSnapshot);
            }
            const pendingCapture = isPendingCaptureCadence(captureStopResult?.captureStopSnapshot?.captureEncoderCadence, captureStopResult?.captureStopSnapshot);
            if ((pendingCapture || interruptedCapture) && (captureStopResult.operationId !== this._captureOperationId ||
                (this._captureAttemptId !== undefined && captureStopResult.attemptId !== this._captureAttemptId) ||
                (this._captureEncoderStart && (captureStopResult.captureStopSnapshot.captureIdentity !== this._captureEncoderStart.captureIdentity ||
                    captureStopResult.captureStopSnapshot.captureGeneration !== this._captureEncoderStart.captureGeneration)))) {
                throw new TypeError('Native pending retirement correlation is invalid');
            }
            if (!neverStarted && !this._videoProductionAdmitted && (pendingCapture || interruptedCapture || isNativeSinkCadenceDisposition(captureStopResult?.captureStopSnapshot?.captureEncoderCadence))) {
                const snapshot = captureStopResult.captureStopSnapshot;
                if (captureStopResult.status !== 'stopped' || captureStopResult.operationId !== this._captureOperationId ||
                    typeof captureStopResult.attemptId !== 'string' || !captureStopResult.attemptId ||
                    !Number.isSafeInteger(captureStopResult.captureSenderBeforeStopSequence) || captureStopResult.captureSenderBeforeStopSequence < 0 ||
                    !Number.isSafeInteger(snapshot.bridgeOfferedSequence) || snapshot.bridgeOfferedSequence < 0 ||
                    snapshot.bridgeCompletedSequence !== snapshot.bridgeOfferedSequence || !Array.isArray(snapshot.branches) ||
                    !snapshot.branches.every(branch => Number.isSafeInteger(branch?.bridgeOfferedSequence) && branch.bridgeOfferedSequence >= 0 &&
                        branch.bridgeOfferedSequence === branch.bridgeCompletedSequence && branch.bridgePendingFrames === 0 && branch.bridgePendingAccessUnitPayloadBytes === 0)) {
                    throw new TypeError('Native stopped-before-video retirement authority is invalid');
                }
                stoppedBeforeVideo = mediaResult('applied', 'capture-stopped-before-video', captureStopResult);
            }
                if (options.captureStopResult !== undefined && !stoppedBeforeVideo) {
                    const nativeSender = this._getNativeSender();
                    if (
                        !['stopped', 'failed'].includes(options.captureStopResult?.status) ||
                        !Number.isSafeInteger(options.captureStopResult?.captureStopSnapshot?.bridgeOfferedSequence) ||
                        options.captureStopResult.captureStopSnapshot.bridgeOfferedSequence !==
                            options.captureStopResult.captureStopSnapshot.bridgeCompletedSequence ||
                        typeof nativeSender?.finalizeRateControlEvidence !== 'function'
                    ) {
                        throw new Error('Native sender rate-control seal requires frozen capture bridge authority');
                    }
                    const sealedStatsJson = await nativeSender.finalizeRateControlEvidence();
                    if (typeof sealedStatsJson !== 'string' || !sealedStatsJson) {
                        throw new Error('Native sender rate-control seal response is invalid');
                    }
                    sealedStats = JSON.parse(sealedStatsJson);
                    if (sealedStats?.nativeFinalizationFailure) {
                        const failure = sealedStats.nativeFinalizationFailure;
                        const error = new Error(failure.message || 'Native sender finalization failed');
                        error.code = failure.code || 'NATIVE_SENDER_FINALIZATION_FAILED';
                        error.terminalStats = failure.terminalStats ?? null;
                        error.captureEnrichmentError = failure.captureEnrichmentError ?? null;
                        throw error;
                    }
                    if (
                        sealedStats?.video?.terminalOutboundAuthority?.valid !== true ||
                        sealedStats?.video?.terminalOutboundAuthority?.invalidPredicate !== null ||
                        sealedStats?.nativeFinalizationError !== null ||
                        sealedStats?.captureEncoder?.error !== null
                    ) {
                        const error = new Error('Native sender terminal outbound authority is invalid');
                        error.code = 'NATIVE_SENDER_TERMINAL_AUTHORITY_INVALID';
                        error.terminalStats = sealedStats;
                        throw error;
                    }
                    const journal = sealedStats?.video?.rateControlJournal;
                    if (
                        journal?.sealed !== true ||
                        journal.postSealEventCount !== 0 ||
                        journal.sealedLatestSequence !== journal.latestSequence ||
                        !Number.isSafeInteger(journal.requestedRateControlCursor) ||
                        journal.requestedRateControlCursor < 0 ||
                        journal.requestedRateControlCursor > journal.sealedLatestSequence ||
                        journal.requestedProducerGeneration !== journal.producerGeneration ||
                        journal.cursorGenerationMatches !== true
                    ) {
                        throw new Error('Native sender rate-control seal snapshot is invalid');
                    }
                    const bracket = sealedStats.captureSenderFinalization;
                    const cadence = bracket?.captureEncoderCadence;
                    const cadenceValid = isCaptureSenderFinalizationCadenceValid(
                        cadence, options.captureStopResult.captureStopSnapshot, pendingCapture
                    );
                    if (
                        bracket?.beforeSenderSequence !== options.captureStopResult.captureSenderBeforeStopSequence ||
                        bracket?.captureStopSequence !==
                            options.captureStopResult.captureStopSnapshot.bridgeOfferedSequence ||
                        bracket?.captureOfferedSequence !== bracket?.captureCompletedSequence ||
                        bracket?.noCaptureAdvancementAfterFreeze !== true ||
                        bracket?.beforeSenderSequence > bracket?.finalizedSenderSequence ||
                        bracket?.finalizedSenderSequence !== journal.sealedLatestSequence ||
                        !cadenceValid
                    ) {
                        throw new Error('Native capture/sender finalization bracket is invalid');
                    }
                }
        } catch (error) { errors.push(error); }
        try { await this._closeNativeSender(); } catch (error) { errors.push(error); }
        this._terminalStats = sealedStats;
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) throw new AggregateError(errors, 'Native finalization and cleanup failed', { cause: errors[0] });
        this.emit('disabled');
        return stoppedBeforeVideo ?? sealedStats;
    }

    _getNativeSender() {
        return this._electronBridge?.nativeSender || null;
    }

    _sendConnectResult(result) {
        const nativeSender = this._getNativeSender();
        if (!nativeSender || typeof nativeSender.sendConnectResult !== 'function') {
            throw new Error('Native sender connect result bridge is unavailable');
        }

        nativeSender.sendConnectResult(result);
    }

    _sendProduceResult(result) {
        const nativeSender = this._getNativeSender();
        if (!nativeSender || typeof nativeSender.sendProduceResult !== 'function') {
            throw new Error('Native sender produce result bridge is unavailable');
        }

        nativeSender.sendProduceResult(result);
    }

    _loadDevice(routerRtpCapabilities) {
        return this.scope.run('native-loadDevice', async scope => {
            this._log('info', 'Loading device with router capabilities');

            const nativeSender = this._getNativeSender();
            let effectiveRouterRtpCapabilities = routerRtpCapabilities;
            const desiredProfileLevelId = this._videoEncodingOptions?.h264ProfileLevelId;

            if (typeof desiredProfileLevelId === 'string' && /^[0-9a-fA-F]{6}$/.test(desiredProfileLevelId)) {
                const configApi = this._screenShareEncodingConfigApi;
                if (typeof configApi?.applyH264ProfileLevelIdToRouterCapabilities === 'function') {
                    effectiveRouterRtpCapabilities = configApi.applyH264ProfileLevelIdToRouterCapabilities(
                        routerRtpCapabilities,
                        desiredProfileLevelId
                    );
                } else {
                    effectiveRouterRtpCapabilities = JSON.parse(JSON.stringify(routerRtpCapabilities));
                    if (Array.isArray(effectiveRouterRtpCapabilities?.codecs)) {
                        for (const codec of effectiveRouterRtpCapabilities.codecs) {
                            if (String(codec?.mimeType || '').toLowerCase() !== 'video/h264') continue;
                            codec.parameters = {
                                ...(codec.parameters || {}),
                                'profile-level-id': desiredProfileLevelId.toLowerCase(),
                                'level-asymmetry-allowed': 1
                            };
                        }
                    }
                }

                this._log('debug', `Patched native sender router H264 profile-level-id to ${desiredProfileLevelId.toLowerCase()}`);
            }

            const result = await this._invokeNativeLocal(() => nativeSender.initDevice(effectiveRouterRtpCapabilities));

            if (!result?.success) {
                throw new Error('Failed to load device');
            }

            scope.commit('native-device-loaded', () => {
                this._deviceLoaded = true;
                this._log('info', 'Device loaded');
            });
        });
    }

    _takeNativeMediaEncryptionContext(kind) {
        const binding = this._nativeBindingsByKind.get(kind);
        if (!binding) {
            throw new Error(`Native screen share ${kind} media encryption context has not been prepared`);
        }
        if (binding.contextTaken) {
            throw new Error(`Native screen share ${kind} media binding is single-use`);
        }
        binding.contextTaken = true;
        return binding.context;
    }

    _buildScreenShareAppData(kind, extraAppData) {
        const binding = this._nativeBindingsByKind.get(kind);
        if (!binding || !this._mediaSurfaceId) {
            throw new Error(`Native screen share ${kind} media E2EE binding has not been prepared`);
        }
        if (!extraAppData || typeof extraAppData !== 'object' || Array.isArray(extraAppData)) {
            throw new Error('Native screen share appData extension must be an object');
        }
        return {
            share: true,
            ...extraAppData,
            ...binding.metadata
        };
    }

    _shouldProduceAudio() {
        if (this._isAudioProduceSuppressed() === true) return false;
        return this._captureAudioMode !== 'none';
    }

    async getProducerStartState() {
        return this.scope.run('native-producer-start-state', scope =>
            scope.wait('native-start-state-read', () => this._getNativeSender().getProducerStartState()));
    }

    async getStats(request) {
        const hasRequest = arguments.length > 0;
        try {
            return await this.scope.run('native-diagnostic-stats', async scope => {
                const nativeSender = this._getNativeSender();
                if (!nativeSender) {
                    return null;
                }
                const normalizedRequest = hasRequest
                    ? nativeSender.normalizeStatsRequest(request)
                    : nativeSender.normalizeStatsRequest();
                const statsJson = await scope.wait('native-sender-stats', () => normalizedRequest === undefined
                    ? nativeSender.getStats()
                    : nativeSender.getStats(normalizedRequest));
                if (typeof statsJson !== 'string' || !statsJson) {
                    throw new Error('Native screen producer stats response is invalid');
                }
                return scope.commit('native-stats-publication', () => JSON.parse(statsJson));
            });
        } catch (error) {
            if (this.scope.isCancellation(error)) return mediaResult('cancelled', 'owner-retired');
            this._log('error', `Error getting stats: ${error.message}`);
            throw error;
        }
    }

    _normalizeVideoEncodingOptions(options) {
        if (!options || typeof options !== 'object') {
            return null;
        }

        const configApi = this._screenShareEncodingConfigApi;
        if (typeof configApi?.buildNativeSenderProduceOptions !== 'function') {
            throw new Error('buildNativeSenderProduceOptions is required');
        }
        return configApi.buildNativeSenderProduceOptions(options, {});
    }

    _deriveVideoLayerCapabilities() {
        const configApi = this._screenShareEncodingConfigApi;
        if (typeof configApi?.deriveVideoLayerCapabilitiesFromProduceOptions !== 'function') {
            return null;
        }

        return configApi.deriveVideoLayerCapabilitiesFromProduceOptions(this._videoEncodingOptions);
    }

    _deriveVideoLayerCapabilitiesFromRtpParameters(rtpParameters) {
        const configApi = this._screenShareEncodingConfigApi;
        if (typeof configApi?.deriveAvailableVideoLayersFromEncodings !== 'function') {
            return null;
        }

        const encodings = rtpParameters?.encodings;
        if (!Array.isArray(encodings) || encodings.length === 0) throw new TypeError('Native RTP encodings are missing');
        const temporalLayerCounts = encodings.map(encoding => {
            const match = encoding.scalabilityMode?.match(/^[LS](\d+)T(\d+)/);
            if (!match) throw new TypeError('Native RTP temporal declaration is missing');
            return Number(match[2]);
        });
        return { spatialLayers: encodings.length, temporalLayers: Math.max(...temporalLayerCounts), temporalLayerCounts };
    }

    _handleScreenSharePolicy(screenSharePolicy) {
        if (!screenSharePolicy || typeof screenSharePolicy !== 'object') {
            return;
        }

        const normalizeFromConfig = this._normalizeScreenSharePolicy;
        let normalizedPolicy = null;
        if (typeof normalizeFromConfig === 'function') {
            normalizedPolicy = {
                ...screenSharePolicy,
                ...normalizeFromConfig(screenSharePolicy)
            };
        } else {
            const effectiveCapBitrateBps = Number(screenSharePolicy.effectiveCapBitrateBps);
            const hasCap = Number.isFinite(effectiveCapBitrateBps) && effectiveCapBitrateBps > 0;
            const maxBitrateKbps = hasCap ? Math.round(effectiveCapBitrateBps / 1000) : null;
            const clamped = Boolean(screenSharePolicy.clamped);

            normalizedPolicy = {
                ...screenSharePolicy,
                enabled: screenSharePolicy.enabled !== false && hasCap,
                effectiveCapBitrateBps: hasCap ? Math.round(effectiveCapBitrateBps) : null,
                maxBitrateKbps,
                clamped,
                changed: Boolean(screenSharePolicy.changed) || clamped,
                encodingCount: Number.isFinite(Number(screenSharePolicy.encodingCount))
                    ? Math.round(Number(screenSharePolicy.encodingCount))
                    : Number.isFinite(Number(screenSharePolicy.clampedEncodingCount))
                        ? Math.round(Number(screenSharePolicy.clampedEncodingCount))
                        : 0,
                warning: typeof screenSharePolicy.warning === 'string' && screenSharePolicy.warning.trim()
                    ? screenSharePolicy.warning.trim()
                    : (clamped && maxBitrateKbps
                        ? `Screen share bitrate capped at ${maxBitrateKbps} kbps by server policy.`
                        : '')
            };
        }

        const clamped = Boolean(normalizedPolicy.clamped);
        const effectiveCapBitrateBps = Number(normalizedPolicy.effectiveCapBitrateBps);
        const hasEffectiveCap = Number.isFinite(effectiveCapBitrateBps) && effectiveCapBitrateBps > 0;

        if (this._applyScreenSharePolicy) {
            this._applyScreenSharePolicy(normalizedPolicy);
        }

        this.emit('screenShareBitratePolicy', normalizedPolicy);
        this.emit('screenShareBitratePolicyApplied', normalizedPolicy);

        if (clamped) {
            this._log('warn', normalizedPolicy.warning || 'Screen share bitrate was clamped by server policy.');
        } else if (hasEffectiveCap) {
            this._log('info', `Server screen share bitrate cap active: ${Math.round(effectiveCapBitrateBps)} bps`);
        }
    }

    _log(level, message) {
        const prefix = '[NativeScreenProducer]';
        if (this._logger?.client) {
            this._logger.client[level]?.(`${prefix} ${message}`);
        } else {
            console[level]?.(`${prefix} ${message}`);
        }
    }

    _handleLog(data) {
        const message = typeof data?.message === 'string' ? data.message : '';
        if (data?.nativeInputDiagnostic) {
            this.emit('nativeInputDiagnostic', data);
        }
        const level = this._normalizeNativeSenderLogLevel(data?.level, message);
        this._log(level, message);
    }

    _normalizeNativeSenderLogLevel(rawLevel, message) {
        const level = typeof rawLevel === 'string' && rawLevel.trim() !== ''
            ? rawLevel.trim().toLowerCase()
            : 'info';
        const normalizedMessage = typeof message === 'string' ? message : '';

        if (
            normalizedMessage.includes('[EncoderBurst]') ||
            normalizedMessage.includes('[DirectPush] Temporal dependency metadata unavailable') ||
            normalizedMessage.includes('[DirectPush] Suppressing invalid Windows secondary branch') ||
            normalizedMessage.includes('[Simulcast] Suppressing invalid Windows fallback branch') ||
            normalizedMessage.includes('[TimingDiag] Pressure snapshot') ||
            (
                normalizedMessage.includes('[PressureDiag]') &&
                normalizedMessage.includes('"code":"feedback"') &&
                normalizedMessage.includes('pli=1/nack=0/fir=0')
            )
        ) {
            return 'debug';
        }

        if (
            this._isDetailedScreenShareDiagnosticsEnabled() &&
            normalizedMessage.startsWith('[TimingDiag]') &&
            (level === 'info' || level === 'debug')
        ) {
            return 'warn';
        }

        return level;
    }

 }

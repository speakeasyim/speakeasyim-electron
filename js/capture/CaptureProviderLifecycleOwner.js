import { mediaResult, reportOwnerFailure, createRoomMediaCommandReporter } from '../mediasoup/voiceOwnerResults.js';
import { claimOwnerFailureReport } from '../client-v2/shared/createOwnerScope.js';
import { NativeScreenProducer } from '../mediasoup/producers/NativeScreenProducer.js';
import { isExpectedPreconditionError, markExpectedPrecondition } from '../client-v2/shared/preconditionErrorCodes.js';
import { buildLinuxHardwareSimulcastFpsProduceOptions } from './linuxHardwareSimulcastOptions.js';

const LINUX_HARDWARE_SIMULCAST_CAPTURE_STATS_TIMEOUT_MS = 10_000;
const LINUX_HARDWARE_CAPTURE_TEMPORAL_LAYER_COUNT = 1;
const LINUX_HARDWARE_SENDER_SCALABILITY_MODE = 'L1T3';
const PUBLICATION_STRING_FIELDS = Object.freeze([
    'operationId', 'requestOwner', 'provider', 'roomId', 'mediaRoomId', 'peerId',
    'producerId', 'audioProducerId', 'mediaSurfaceId', 'nativeCaptureAttemptId'
]);
const PUBLICATION_NUMBER_FIELDS = Object.freeze([
    'connectionGeneration', 'shareStartGeneration', 'nativeProducerGeneration'
]);
const PUBLICATION_FIELDS = Object.freeze([...PUBLICATION_STRING_FIELDS, ...PUBLICATION_NUMBER_FIELDS]);

class CaptureProviderDestroyedError extends Error {
    constructor(command) {
        super(`Capture provider lifecycle owner is destroyed; ${command} is unavailable`);
        this.name = 'CaptureProviderDestroyedError';
        this.code = 'CAPTURE_PROVIDER_DESTROYED';
    }
}

function resolveTelemetryFps(values, defaultFps = 120) {
    for (const value of values) {
        if (value) {
            return value;
        }
    }
    return defaultFps;
}

function resolveEncodingPreset(inputSettings, resolver) {
    if (inputSettings?.preset) {
        return inputSettings.preset;
    }
    if (resolver?.DEFAULT_SCREEN_SHARE_ENCODING?.preset) {
        return resolver.DEFAULT_SCREEN_SHARE_ENCODING.preset;
    }
    return 'high';
}

function resolveAdvancedEncodingSettings(inputSettings) {
    if (inputSettings?.advancedSettings) {
        return inputSettings.advancedSettings;
    }
    if (inputSettings?.captureParams) {
        return inputSettings.captureParams;
    }
    return {};
}

function resolveCaptureSource(inputSettings) {
    if (inputSettings?.captureParams) {
        return inputSettings.captureParams;
    }
    if (inputSettings) {
        return inputSettings;
    }
    return {};
}

function delay(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

function readLinuxCaptureEncoderRequirement(captureParams = {}) {
    if (typeof captureParams?.encoderRequirement === 'string') {
        const normalized = captureParams.encoderRequirement.trim().toLowerCase();
        if (normalized === 'hardware') {
            return 'hardware';
        }
        if (normalized) {
            throw new Error(`Unsupported Linux capture encoderRequirement: ${normalized}`);
        }
    }

    return 'hardware';
}

function isResolvedEncodingEnvelopeMode(mode) {
    if (mode === 'preset') return true;
    if (mode === 'overrides') return true;
    return mode === 'advanced';
}

function hasResolvedEncodingEnvelope(value) {
    return Boolean(
        value &&
        typeof value === 'object' &&
        value.captureParams &&
        value.transportEncoding &&
        value.nativeSenderProduceOptions
    );
}

function freezeJsonValue(value) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) {
        return value;
    }
    for (const nestedValue of Object.values(value)) {
        freezeJsonValue(nestedValue);
    }
    return Object.freeze(value);
}

function equalLifecycleValue(left, right) {
    if (left === right) return true;
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object'
        || Array.isArray(left) !== Array.isArray(right)) return false;
    let leftCount = 0;
    let rightCount = 0;
    for (const key in left) {
        if (!Object.hasOwn(left, key)) continue;
        leftCount += 1;
        if (!Object.hasOwn(right, key) || !equalLifecycleValue(left[key], right[key])) return false;
    }
    for (const key in right) if (Object.hasOwn(right, key)) rightCount += 1;
    return leftCount === rightCount;
}

export class CaptureProviderLifecycleOwner {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('CaptureProviderLifecycleOwner requires a dependencies object');
        }
        const requiredFunctions = [
            'getActiveVoiceSession',
            'getRealtimeSession',
            'getSocket',
            'refreshRooms',
            'getCaptureSource',
            'createTelemetryCollector',
            'getScreenShareEncodingConfig',
            'getFeatureFlags',
            'getScreenSharePolicy',
            'setScreenSharePolicy',
            'refreshScreenSharePolicy',
            'isHiddenVideoDiagnosticsEnabled',
            'addGlobalEventListener',
            'removeGlobalEventListener',
            'dispatchGlobalEvent'
        ];
        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`CaptureProviderLifecycleOwner requires function dependency: ${fnName}`);
            }
        }
        const mediaStreamStore = dependencies.mediaStreamStore;
        const requiredStoreFunctions = [
            'getStream',
            'setStream',
            'clearStream',
            'getPreviewPaused',
            'setPreviewPaused'
        ];
        if (!mediaStreamStore || typeof mediaStreamStore !== 'object') {
            throw new Error('CaptureProviderLifecycleOwner requires object dependency: mediaStreamStore');
        }
        for (const fnName of requiredStoreFunctions) {
            if (typeof mediaStreamStore[fnName] !== 'function') {
                throw new Error(`CaptureProviderLifecycleOwner requires mediaStreamStore.${fnName}()`);
            }
        }
        if (!dependencies.electronBridge || typeof dependencies.electronBridge !== 'object') {
            throw new Error('CaptureProviderLifecycleOwner requires object dependency: electronBridge');
        }
        const webSocketOpenState = Number(dependencies.webSocketOpenState);
        if (!Number.isFinite(webSocketOpenState)) {
            throw new Error('CaptureProviderLifecycleOwner requires numeric dependency: webSocketOpenState');
        }

        this.logger = dependencies.logger;
        this.elements = dependencies.elements;
        this.webSocketOpenState = webSocketOpenState;
        this.mseManager = dependencies.mseManager;
        this.electronBridge = dependencies.electronBridge;
        this.getActiveVoiceSession = dependencies.getActiveVoiceSession;
        this.getRealtimeSession = dependencies.getRealtimeSession;
        this.getSocket = dependencies.getSocket;
        this.refreshRooms = dependencies.refreshRooms;
        this.getCaptureSource = dependencies.getCaptureSource;
        this.createTelemetryCollector = dependencies.createTelemetryCollector;
        this.mediaStreamStore = dependencies.mediaStreamStore;
        this.getScreenShareEncodingConfig = dependencies.getScreenShareEncodingConfig;
        this.getFeatureFlags = dependencies.getFeatureFlags;
        this.getScreenSharePolicy = dependencies.getScreenSharePolicy;
        this.setScreenSharePolicy = dependencies.setScreenSharePolicy;
        this.refreshScreenSharePolicy = dependencies.refreshScreenSharePolicy;
        this.isHiddenVideoDiagnosticsEnabled = dependencies.isHiddenVideoDiagnosticsEnabled;
        this.addGlobalEventListener = dependencies.addGlobalEventListener;
        this.removeGlobalEventListener = dependencies.removeGlobalEventListener;
        this.dispatchGlobalEvent = dependencies.dispatchGlobalEvent;
        this.isStartingShare = false;  // Flag to prevent double-clicks
        this.isCurrentlySharing = false;  // Flag to track active sharing state
        // Telemetry collector for diagnostic data
        this.telemetryCollector = null;

        // Native sender feature flag (can be controlled via settings)
        this.useNativeSender = false;
        this.nativeSenderAvailability = null;
        this.nativeScreenProducer = null;  // NativeScreenProducer instance when active
        this._activeNativeProducerGeneration = null;
        this._lastSealedNativeProducerStats = null;
        this.currentCaptureProvider = null;
        this.currentScreenShareEncoding = null;
        this._lastPolicyWarningMessage = null;
        this._handleScreenSharePolicyEvent = this._handleScreenSharePolicyEvent.bind(this);
        this._handleProducerKeyframeRequested = this._handleProducerKeyframeRequested.bind(this);
        this._destroyed = false;
        this._activeShareSession = null;
        this._isStoppingCapture = false;
        this._shareStartGeneration = 0;
        this._captureFailureCleanupFunctions = [];
        this._nativeCaptureLifecycleState = null;
        // native lifecycle notifications arrive independently, so their
        // outbound broadcasts are tail-chained to preserve source order.
        this._nativeCaptureLifecycleTail = Promise.resolve();
        this._lifecycleListeners = new Set();
        this._ownerRevision = 0;
        this._lifecycleSnapshot = null;
        this._phase = 'idle';
        this._pendingOperation = null;
        this._publicationRecord = null;
        this._previewChild = null;
        this._retainedRetirements = new Map();
        this._lastRetiredRecord = null;
        this._lastTerminalGeneration = 0;
        this._lastTerminal = null;
        this._operationSequence = 0;
        this._operationOwner = crypto.randomUUID();
        this._publicationByNativeInstance = new WeakMap();

        // Check native sender availability on construction
        this._checkNativeSenderAvailability();
        this._setupCaptureFailureListeners();

        this.addGlobalEventListener('screen-share-bitrate-policy', this._handleScreenSharePolicyEvent);
        this.addGlobalEventListener('screenShareBitratePolicyApplied', this._handleScreenSharePolicyEvent);
        this.addGlobalEventListener('producer-keyframe-requested', this._handleProducerKeyframeRequested);
    }

    _getActiveRoomClient() {
        const roomClient = this.getActiveVoiceSession();
        return roomClient && typeof roomClient === 'object' ? roomClient : null;
    }

    _getActiveSocket() {
        const socket = this.getSocket();
        return socket && typeof socket === 'object' ? socket : null;
    }

    _assertNotDestroyed(command) {
        if (this._destroyed) {
            throw new CaptureProviderDestroyedError(command);
        }
    }

    _nextOperationId() {
        return `${this._operationOwner}:${++this._operationSequence}`;
    }

    _voiceIdentity() { return this.getRealtimeSession().getLifecycleSnapshot().session; }

    _publicPublication(record) {
        return record?.publication || null;
    }

    _normalizeExpectedPublication(publication) {
        if (publication === null) return null;
        if (!publication || typeof publication !== 'object' || Reflect.ownKeys(publication).length !== PUBLICATION_FIELDS.length) {
            throw new TypeError('Expected publication must have the canonical public shape');
        }
        for (const field of PUBLICATION_STRING_FIELDS) {
            if (!Object.hasOwn(publication, field)) throw new TypeError(`Missing publication ${field}`);
            const value = publication[field];
            if (value !== null && (typeof value !== 'string' || !value)) throw new TypeError(`Invalid publication ${field}`);
        }
        for (const field of PUBLICATION_NUMBER_FIELDS) {
            if (!Object.hasOwn(publication, field)) throw new TypeError(`Missing publication ${field}`);
            const value = publication[field];
            if (value !== null && (!Number.isSafeInteger(value) || value < 0)) throw new TypeError(`Invalid publication ${field}`);
        }
        if (!publication.operationId || publication.shareStartGeneration === null) throw new TypeError('Publication command identity is required');
        return Object.isFrozen(publication) ? publication : Object.freeze({ ...publication });
    }

    _matchesPublication(record, publication) {
        if (!record || publication.operationId !== record.operationId
            || publication.shareStartGeneration !== record.shareStartGeneration) return false;
        const identity = record.expectedSessionIdentity;
        const earlierUnboundIdentity = record.expectedSessionIdentity === null
            && publication.requestOwner === null && publication.connectionGeneration === null;
        if (!earlierUnboundIdentity && (publication.requestOwner !== identity?.requestOwner
            || publication.connectionGeneration !== identity?.connectionGeneration)) return false;
        const current = record.publication;
        for (const field of PUBLICATION_FIELDS) {
            if (field === 'operationId' || field === 'shareStartGeneration' || field === 'requestOwner' || field === 'connectionGeneration') continue;
            if (publication[field] !== null && publication[field] !== current[field]) return false;
        }
        return true;
    }

    _refreshPublication(record) {
        if (!record) return;
        if (record.retirementReceipt) return;
        const context = record.context;
        const nativePublication = record.provider === 'native-sender';
        const native = record.nativeProducer;
        const screen = context?.roomClient?.screenProducer;
        if (!record.retirement && screen) {
            if (screen.shareVideoProducer) record.videoProducer = screen.shareVideoProducer;
            if (screen.shareAudioProducer) record.audioProducer = screen.shareAudioProducer;
        }
        const previous = record.publication;
        const video = record.videoProducer;
        const metadata = nativePublication ? native?._mediaMetadata : video?.appData;
        const identity = record.expectedSessionIdentity;
        const publication = {
            operationId: record.operationId,
            requestOwner: identity?.requestOwner ?? null,
            connectionGeneration: identity?.connectionGeneration ?? null,
            shareStartGeneration: record.shareStartGeneration,
            provider: record.provider,
            roomId: context?.roomId ?? null,
            mediaRoomId: context?.mediaRoomId ?? null,
            peerId: context?.peerId ?? null,
            producerId: previous?.producerId ?? (nativePublication ? native?.producerId : video?.id) ?? null,
            audioProducerId: previous?.audioProducerId ?? (nativePublication ? native?.audioProducerId : record.audioProducer?.id) ?? null,
            mediaSurfaceId: previous?.mediaSurfaceId ?? (nativePublication ? native?._mediaSurfaceId : metadata?.mediaSurfaceId) ?? null,
            nativeCaptureAttemptId: record.nativeCaptureAttemptId ?? null,
            nativeProducerGeneration: record.nativeProducerGeneration ?? null
        };
        if (!previous || PUBLICATION_FIELDS.some(field => publication[field] !== previous[field])) record.publication = Object.freeze(publication);
    }

    async _acquirePublicationStream(record, acquire, scope) {
        return scope.run('capture-source-acquire', async scope => {
        const stream = await scope.wait('capture-source', () => acquire(scope), acquired => {
            if (record.stream === acquired) return;
            const errors = [];
            for (const track of acquired.getTracks()) { try { track.stop(); } catch (error) { errors.push(error); } }
            if (errors.length) throw new AggregateError(errors, 'Late capture source disposal failed');
        });
        scope.commit('capture-source-publication', () => { record.stream = stream; });
        return stream;
        });
    }

    _bindPublicationRetirement(record, producer, browserOwnership = null) {
        if (record.retirementProducer) throw new Error('Publication retirement owner already bound');
        record.retirementProducer = producer;
        record.browserOwnership = browserOwnership;
        const changed = owner => {
            if (browserOwnership !== null && owner !== browserOwnership) return;
            this._refreshRetirement(record);
        };
        producer.on('retirementChanged', changed);
        record.unsubscribeProducerRetirement = () => producer.off('retirementChanged', changed);
        this._refreshRetirement(record);
    }

    _retirementReceiptFields(record) {
        const observation = record.retirementObservation;
        return { local: observation.local, cleanup: observation.cleanup, pending: observation.pending };
    }

    _refreshRetirement(record) {
        if (record.retirementReceipt) {
            record.retirementObservation = freezeJsonValue({ ...record.retirementObservation, revision: record.retirementObservation.revision + 1 });
            if (record.lateFailures.length) {
                record.retirementObservation = freezeJsonValue({ ...record.retirementObservation, local: 'failed', cleanup: 'failed' });
                record.lateFailures.length = 0;
            }
            this._publishLifecycleSnapshot();
            return;
        }
        this._refreshPublication(record);
        if (!record.retirement) { if (this._publicationRecord === record) this._publishLifecycleSnapshot(); return; }
        const snapshot = record.owner.scope.snapshot();
        const local = record.local === 'failed' || record.lateFailures.length || record.stopFailures.length ? 'failed' : record.local;
        record.retirementObservation = freezeJsonValue({ operationId: record.operationId, publication: record.publication,
            revision: (record.retirementObservation?.revision ?? 0) + 1, local,
            cleanup: local === 'failed' ? 'failed' : local === 'complete' && snapshot.pendingAcquisitions.length === 0 ? 'complete' : 'pending',
            pending: snapshot.pendingAcquisitions.map(value => ({ kind: value.owner, id: null, stage: value.stage, code: null })) });
        this._publishLifecycleSnapshot();
        this._releaseCompletedPublicationGraph(record);
    }

    _releaseCompletedPublicationGraph(record) {
        if (record.retirementReceipt || !record.startSettled || !record.stopSettled || record.resolveStop) return;
        const snapshot = record.owner.scope.snapshot();
        if (snapshot.pendingAcquisitions.length || !record.stopReceipt.mediaStopped) return;
        const unsubscribe = record.unsubscribeProducerRetirement;
        record.unsubscribeProducerRetirement = null;
        try { unsubscribe?.(); } catch (error) {
            this.getRealtimeSession().reportSessionFailure(record.expectedSessionIdentity, { owner: 'capture', stage: 'retirement-listener', error });
            record.retirementObservation = freezeJsonValue({ ...record.retirementObservation, local: 'failed', cleanup: 'failed' });
        }
        record.retirementReceipt = record.retirementObservation;
        record.scopeSnapshot = snapshot;
        record.mediaStopped = true;
        if (record.nativeStopReceipt) {
            const stop = record.nativeStopReceipt;
            record.nativeStopReceipt = { completion: Promise.resolve(stop.result), settled: stop.settled, result: stop.result,
                failure: stop.failure ? Object.freeze({ name: stop.failure.name, code: stop.failure.code ?? null }) : null,
                acknowledgement: stop.acknowledgement ?? null };
        }
        for (const field of ['authority', 'context', 'stream', 'videoProducer', 'audioProducer', 'nativeProducer', 'owner', 'nativeOwner',
            'retirementProducer', 'browserOwnership', 'browserEndedBinding', 'retireOutcome', 'startFailure']) record[field] = null;
        record.lateFailures.length = 0;
        record.stopFailures.length = 0;
        record.acquisitionCleanupErrors.length = 0;
    }

    _reconcileRetirementsForCaptureStart() {
        let admitted = true;
        for (const record of this._retainedRetirements.values()) {
            this._refreshRetirement(record);
            if (!record.stopReceipt.mediaStopped) admitted = false;
        }
        return admitted;
    }

    _settleReceipt(record, operation, status, details = {}) {
        this._ownerRevision += 1;
        const receipt = freezeJsonValue({
            version: 1,
            operationId: operation === 'start' ? record.operationId : record.stopOperationId,
            operation,
            ownerRevision: this._ownerRevision,
            status,
            publication: this._publicPublication(record),
            ...(record.sourceInvalid ? { sourceInvalid: record.sourceInvalid } : {}),
            ...details
        });
        if (record.shareStartGeneration >= this._lastTerminalGeneration && (operation === 'stop' || !record.stopSettled)) {
            this._lastTerminalGeneration = record.shareStartGeneration;
            this._lastTerminal = receipt;
        }
        this._publishLifecycleSnapshot();
        return receipt;
    }

    async _runCaptureStart(options, selectProvider, start) {
        this._assertNotDestroyed('screen share start');
        const requestedIdentity = options.expectedSessionIdentity === undefined
            ? this._voiceIdentity() : options.expectedSessionIdentity;
        if (requestedIdentity !== null && (typeof requestedIdentity?.requestOwner !== 'string'
            || !requestedIdentity.requestOwner || typeof requestedIdentity.roomId !== 'string' || !requestedIdentity.roomId || !Number.isSafeInteger(requestedIdentity.connectionGeneration))) {
            throw new TypeError('Expected voice session identity is invalid');
        }
        const expectedSessionIdentity = requestedIdentity === null ? null : Object.freeze({
            requestOwner: requestedIdentity.requestOwner,
            roomId: requestedIdentity.roomId,
            connectionGeneration: requestedIdentity.connectionGeneration
        });
        const operationId = this._nextOperationId();
        const refusal = this._isStoppingCapture || this._publicationRecord?.local === 'failed' ? 'publisher-stopping'
            : this._phase === 'starting' ? 'publisher-starting'
                : this._publicationRecord ? 'publisher-active' : null;
        if (refusal) {
            const receipt = freezeJsonValue({
                version: 1, operationId, operation: 'start', ownerRevision: ++this._ownerRevision,
                status: 'refused', publication: this._publicPublication(this._publicationRecord),
                reason: refusal, expectedSessionIdentity, currentSessionIdentity: this._voiceIdentity()
            });
            if (this._phase !== 'fenced') this._lastTerminal = receipt;
            this._publishLifecycleSnapshot();
            return Promise.resolve(receipt);
        }
        const record = {
            operationId, expectedSessionIdentity, shareStartGeneration: ++this._shareStartGeneration,
            provider: null, context: null, publication: null, retirement: null,
            stream: null, videoProducer: null, audioProducer: null, nativeProducer: null,
            nativeCaptureAttemptId: null, nativeProducerGeneration: null, stopPromise: null,
            stopOperationId: null, replaces: options.replaces ?? null,
            retirementProducer: null, browserOwnership: null, browserEndedBinding: null,
            local: 'pending', startSettled: false, stopSettled: false, retirementObservation: null,
            owner: null, nativeOwner: null, nativeStopReceipt: null, lateFailures: [], stopFailures: [], retireOutcome: null,
            stopReceipt: null, resolveStop: null, acquisitionCleanupErrors: []
        };
        const admission = this.getRealtimeSession().capturePublicationContext({ provider: null, expectedSessionIdentity });
        if (admission.disposition !== 'applied') return freezeJsonValue({ version: 1, operationId,
            operation: 'start', ownerRevision: ++this._ownerRevision, status: 'refused', publication: null,
            reason: admission.reason, expectedSessionIdentity, currentSessionIdentity: this._voiceIdentity() });
        record.authority = admission.value;
        record.expectedSessionIdentity = admission.value.sessionIdentity;
        record.owner = admission.value.sessionScope.child(`capture-${operationId}`, {
            stop: reason => { this._beginPublicationStop(record, reason); },
            onLateDisposal: event => {
                if (event.failure) record.lateFailures.push(event.failure);
                this._refreshRetirement(record);
                if (event.failure) this.getRealtimeSession().reportSessionFailure(record.expectedSessionIdentity, event.failure);
            }
        });
        const completion = new Promise(resolve => { record.resolveStop = resolve; });
        record.stopReceipt = Object.freeze({ completion,
            get mediaStopped() {
                if (record.retirementReceipt) return record.mediaStopped;
                const tracksStopped = !record.stream || record.stream.getTracks().every(track => track.readyState === 'ended');
                const nativeStopped = !record.nativeProducer || record.nativeProducer._localClosed === true;
                const pendingNative = record.owner.scope.snapshot().pendingAcquisitions.some(entry => (entry.owner.includes('native') || entry.stage === 'native-capture-start') && !['native-produce-answer', 'native-server-transport'].includes(entry.stage));
                return tracksStopped && nativeStopped && !pendingNative;
            },
            get scopeSnapshot() { return record.retirementReceipt ? record.scopeSnapshot : record.owner.scope.snapshot(); }
        });
        record.owner.scope.adopt('capture-stop-completion', record, resource => this._performStopCapture(resource));
        admission.value.retainCaptureStopReceipt(record.stopReceipt);
        this._publicationRecord = record;
        this.isStartingShare = true;
        this._phase = 'starting';
        this._pendingOperation = { operationId, operation: 'start', expectedSessionIdentity, stage: 'admission' };
        this._publishLifecycleSnapshot();
        const startPromise = record.owner.scope.run('capture-start', async scope => {
            if (options.prepare) await scope.run('capture-preparation', () => options.prepare());
            scope.commit('capture-start-admission', () => {});
            if (!scope.commit('capture-retirement-admission', () => this._reconcileRetirementsForCaptureStart())) {
                return mediaResult('refused', 'publisher-stopping');
            }
            const provider = await scope.run('capture-provider-selection', current => selectProvider(current));
            scope.commit('capture-start-admission', () => {});
            const admitted = scope.commit('capture-start-context', () => this._createShareStartContext(record, provider));
            if (admitted.disposition !== 'applied') return admitted;
            const context = admitted.value;
            this._assertShareStartContext(context);
            scope.commit('capture-publishing-stage', () => {
                this._pendingOperation = { ...this._pendingOperation, stage: 'publishing' };
                this._publishLifecycleSnapshot();
            });
            const started = await scope.run('capture-provider-start', current => start(context, current));
            if (record.startFailure) throw record.startFailure;
            if (!started || Object.keys(started).length !== 4
                || !['disposition', 'reason', 'value', 'failure'].every(field => Object.hasOwn(started, field))
                || !['applied', 'refused', 'target-gone', 'cancelled', 'already-retired', 'failed'].includes(started.disposition)) throw new TypeError('Publisher start returned an invalid media outcome');
            if (started.disposition === 'failed') throw started.failure;
            if (started.disposition === 'applied') this._assertShareStartContext(context);
            return started;
        });
        try {
            const started = await startPromise;
            if (started.disposition !== 'applied') {
                if (started.disposition === 'refused' && started.reason === 'source-invalid') {
                    const evidence = started.value;
                    if (!evidence || Reflect.ownKeys(evidence).length !== 8 ||
                        !['operationId', 'attemptId', 'captureGeneration', 'captureIdentity', 'sourceIdentity', 'width', 'height', 'reason'].every(field => Object.hasOwn(evidence, field)) ||
                        evidence.operationId !== record.operationId || evidence.attemptId !== record.nativeCaptureAttemptId ||
                        !Number.isSafeInteger(evidence.captureGeneration) || evidence.captureGeneration < 1 ||
                        !Number.isSafeInteger(evidence.captureIdentity) || evidence.captureIdentity < 1 ||
                        typeof evidence.sourceIdentity !== 'string' || !evidence.sourceIdentity ||
                        ![evidence.width, evidence.height].every(value => Number.isSafeInteger(value) && value >= 0) ||
                        !['window-minimized', 'empty-item-size', 'placeholder-dimensions'].includes(evidence.reason)) {
                        throw new TypeError('Publisher source-invalid evidence is invalid');
                    }
                    record.sourceInvalid = freezeJsonValue(evidence);
                }
                const stop = this.beginStopCapture({ expectedPublication: this._publicPublication(record), reason: started.reason });
                await stop.completion;
                if (record.startFailure) throw record.startFailure;
                if (record.local === 'failed') throw new AggregateError([
                    ...record.retireOutcome.disposerFailures, ...record.retireOutcome.bodyFailures, ...record.lateFailures
                ].map(failure => failure.error), 'Publisher refusal retirement failed');
                return this._settleReceipt(record, 'start', started.disposition, { reason: started.reason,
                    ...(record.sourceInvalid ? this._retirementReceiptFields(record) : {}),
                    ...(started.disposition === 'refused' && started.value && !record.sourceInvalid ? { refusal: started.value } : {}) });
            }
            if (record.retirement) {
                await record.stopReceipt.completion;
                if (record.startFailure) throw record.startFailure;
                return this._settleReceipt(record, 'start', 'cancelled', {
                    retirement: record.retirement, ...this._retirementReceiptFields(record)
                });
            }
            return record.owner.scope.commit('capture-start-publication', () => {
                this._refreshPublication(record);
                this._assertShareStartContext(record.context);
                this._phase = 'active';
                this._pendingOperation = null;
                const receipt = this._settleReceipt(record, 'start', 'started');
                if (!this._destroyed) this.screenShareModal?.onShareStarted?.();
                return receipt;
            });
        } catch (error) {
            if (error?.retirementReceipt) throw error;
            if (record.startFailure) error = record.startFailure;
            const cancelled = record.owner.scope.isCancellation(error);
            if (!cancelled) {
                record.startFailure = error;
                this.getRealtimeSession().reportSessionFailure(record.expectedSessionIdentity, { owner: 'capture', stage: 'start', error });
            }
            await this._stopCapture({ expectedPublication: this._publicPublication(record), reason: cancelled ? 'publisher-retired' : 'start-failed' });
            if (cancelled && !record.startFailure) return this._settleReceipt(record, 'start', 'cancelled', {
                retirement: record.retirement, ...this._retirementReceiptFields(record)
            });
            error = record.startFailure ?? error;
            this._settleReceipt(record, 'start', 'failed', {
                ...this._retirementReceiptFields(record), stage: 'publishing',
                code: typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code)
                    ? error.code : 'PUBLISHER_START_FAILED'
            });
            throw error;
        } finally {
            record.startSettled = true;
            if (record.retirement) this._refreshRetirement(record);
        }
    }

    _fenceCleanupFailure(record, errors, stage) {
        if (record.stopError) return record.stopError;
        record.local = 'failed';
        if (this._publicationRecord === record) {
            this._phase = 'fenced';
            this._isStoppingCapture = false;
            this._pendingOperation = null;
        }
        this._refreshRetirement(record);
        const retirementReceipt = this._settleReceipt(record, 'stop', 'fenced', {
            fencedAtRevision: record.retirement.fencedAtRevision,
            ...this._retirementReceiptFields(record),
            evidence: errors.map(error => ({
                stage,
                code: typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code)
                    ? error.code : 'PUBLISHER_CLEANUP_FAILED'
            }))
        });
        const error = new AggregateError(errors, 'Publisher retirement cleanup failed', { cause: errors[0] });
        error.retirementReceipt = retirementReceipt;
        record.stopError = error;
        return error;
    }

    _createShareStartContext(record, provider) {
        const admitted = this.getRealtimeSession().capturePublicationContext({ provider, expectedSessionIdentity: record.expectedSessionIdentity });
        if (admitted.disposition !== 'applied') return admitted;
        const roomClient = this.getRealtimeSession().getActiveVoiceSession();
        const context = Object.freeze({ generation: record.shareStartGeneration, roomClient,
            roomId: roomClient.roomId, mediaRoomId: roomClient.mediaRoomId, peerId: roomClient.peerId,
            socket: admitted.value.socket, authority: admitted.value, record });
        record.context = context;
        record.provider = provider;
        return mediaResult('applied', null, context);
    }

    _assertShareStartContext(context) {
        if (!context?.record?.owner) throw new TypeError('Capture context is required');
        if (context.record.startFailure) throw context.record.startFailure;
        return context.record.owner.scope.commit('capture-publication-admission', () => {});
    }

    _isCurrentNativeProducer(producer) {
        return Boolean(producer) && this.nativeScreenProducer === producer;
    }

    _clearNativeProducerReference(producer) {
        if (this.nativeScreenProducer === producer) {
            this.nativeScreenProducer = null;
        }
    }

    async _disposeNativeProducerSafely(producer) {
        if (producer) await this._stopNativeScreenShare(producer);
    }

    _getShareMediaStream() {
        return this.mediaStreamStore.getStream();
    }

    _setShareMediaStream(stream) {
        this.mediaStreamStore.setStream(stream);
        if (this._publicationRecord) this._publicationRecord.stream = stream;
    }

    _setShareButtonLabel(label) {
        const button = this.elements?.shareScreenBtn;
        if (!button) {
            return;
        }

        const labelElement = typeof button.querySelector === 'function'
            ? (button.querySelector('#share_screen_status') || button.querySelector('.status-text'))
            : null;

        if (labelElement) {
            labelElement.textContent = String(label ?? '');
            return;
        }

        button.textContent = String(label ?? '');
    }

    _clearShareMediaStream() {
        this.mediaStreamStore.clearStream();
    }

    _isPreviewPausedState() {
        return Boolean(this.mediaStreamStore.getPreviewPaused());
    }

    _setPreviewPausedState(paused) {
        this.mediaStreamStore.setPreviewPaused(Boolean(paused));
    }

    _getCurrentScreenSharePolicy() {
        return this.getScreenSharePolicy();
    }

    _getScreenShareFeatureFlags() {
        const flags = this.getFeatureFlags();
        return flags && typeof flags === 'object' ? flags : {};
    }

    _getScreenShareEncodingResolver() {
        return this.getScreenShareEncodingConfig();
    }

    async _refreshRoomsAfterShareUpdate(startContext, scope) {
        return scope.run('capture-directory-refresh', async scope => {
        this._assertShareStartContext(startContext);
        await scope.wait('capture-directory-observation', () => this.refreshRooms(startContext.socket, startContext.peerId));
        });
    }

    _cleanupLocalPreviewForNativeSenderStart() {
        try {
            if (typeof this.electronBridge?.removeCaptureDataListeners === 'function') {
                this.electronBridge.removeCaptureDataListeners();
            }
        } catch (error) {
            this.logger.client.warn('[CaptureProviderLifecycleOwner] Failed to remove capture-data listeners before native sender start:', error);
        }

        try {
            if (this.elements.localVideo) {
                this.elements.localVideo.pause();
                this.elements.localVideo.srcObject = null;
                this.elements.localVideo.src = '';
                this.elements.localVideo.load();
            }
        } catch (error) {
            this.logger.client.warn('[CaptureProviderLifecycleOwner] Failed to clear local preview element before native sender start:', error);
        }

        this._clearShareMediaStream();

        if (this.elements.togglePreviewBtn) {
            this.elements.togglePreviewBtn.disabled = true;
            this.elements.togglePreviewBtn.textContent = 'Pause Preview';
        }
        this._setPreviewPausedState(false);
    }

    /**
     * Check if native MediaSoup sender addon is available
     * This enables the high-performance native screen share path
     */
    async _checkNativeSenderAvailability(options = {}) {
        const showError = options?.showError === true;
        try {
            if (this.electronBridge?.nativeSender?.isAvailable) {
                const availability = await this.electronBridge.nativeSender.isAvailable();
                this._applyNativeSenderAvailability(availability, showError);
            }
        } catch (error) {
            this.logger.client.debug('[CaptureProviderLifecycleOwner] Native sender check failed:', error.message);
            this.useNativeSender = false;
            this.nativeSenderAvailability = {
                ok: false,
                code: 'NATIVE_SENDER_AVAILABILITY_CHECK_FAILED',
                message: error.message
            };
        }
        if (!this._destroyed) this._publishLifecycleSnapshot();
    }

    /**
     * Check if native sender path is currently enabled and available
     */
    _applyNativeSenderAvailability(availability, showError) {
        const normalizedAvailability = typeof availability === 'boolean'
            ? { ok: availability }
            : (availability && typeof availability === 'object' ? availability : { ok: false });
        this.nativeSenderAvailability = normalizedAvailability;
        this.logger.client.debug(
            `[CaptureProviderLifecycleOwner] Native sender available: ${normalizedAvailability.ok === true}`
        );

        // Native sender is the only supported Windows screen share path.
        this.useNativeSender = normalizedAvailability.ok === true;
        this.logger.client.info(`[CaptureProviderLifecycleOwner] Native sender path ${this.useNativeSender ? 'enabled' : 'unavailable'}`);
        if (!this.useNativeSender && showError) {
            this._reportNativeSenderAvailabilityFailure(normalizedAvailability);
        }
    }

    isNativeSenderEnabled() {
        return this.useNativeSender && !!this.electronBridge?.nativeSender;
    }

    _safeCloneJson(value, defaultValue = null) {
        if (value === null || value === undefined) {
            return defaultValue;
        }

        try {
            return JSON.parse(JSON.stringify(value));
        } catch (_) {
            return defaultValue;
        }
    }

    _setActiveShareSession(sessionContext = null) {
        this._activeShareSession = sessionContext
            ? this._safeCloneJson(sessionContext, sessionContext)
            : null;
        if (!this._activeShareSession || this._activeShareSession.provider !== 'native-sender') {
            this._nativeCaptureLifecycleState = null;
        }
    }

    _isNativeResizeInProgress() {
        return this._nativeCaptureLifecycleState?.state === 'resizing';
    }

    async _broadcastScreenShareLifecycle(lifecycleState, record) {
        if (this._publicationRecord !== record || record.retirement) return false;
        const roomClient = record.context.roomClient;
        const producerId = record.nativeProducer?.producerId || null;
        const roomId = record.context.roomId;
        if (!roomClient?.sendRequest || !producerId || !roomId) {
            return false;
        }

        await roomClient.sendRequest('updateScreenShareLifecycle', {
            roomId,
            producerId,
            state: lifecycleState.state,
            reason: lifecycleState.reason || '',
            width: lifecycleState.width || 0,
            height: lifecycleState.height || 0,
            occurredAtMs: lifecycleState.occurredAtMs || Date.now()
        });
        return true;
    }

    async _shareAgainAfterDeviceLoss() {
        const receipt = await this.screenShareModal.show();
        if (receipt.status === 'refused' && (receipt.reason === 'voice-unavailable' || receipt.reason === 'voice-not-active')) {
            this.screenShareModal.showScreenShareError('Join a voice channel to share your screen again.', 'Screen share stopped');
        }
        return receipt;
    }

    async _handleNativeCaptureLifecycle(payload, record) {
        if (!this._matchesNativeCaptureEvent(payload, record)) return;
        if (payload?.state === 'ended') {
            if (record.deviceLostOutcome) return;
            record.deviceLostOutcome = payload;
            if (this._isStoppingCapture) return;
            let stopped = false;
            try {
                await this.stopCapture({ expectedPublication: this._publicPublication(record), reason: 'device-lost' });
                stopped = true;
            } finally {
                this._reportScreenShareFailure('device-lost', {
                    message: 'Your graphics driver reset, so your screen share stopped.',
                    code: 'NATIVE_CAPTURE_DEVICE_LOST',
                    title: 'Screen share stopped',
                    ...(stopped && this.getLifecycleSnapshot().isScreenShareActive !== true
                        ? { action: { label: 'Share again', onSelect: () => this._shareAgainAfterDeviceLoss() } }
                        : {})
                });
            }
            return;
        }
        if (
            this._isStoppingCapture ||
            !this.isCurrentlySharing ||
            this.currentCaptureProvider !== 'native-sender'
        ) {
            return;
        }

        const state = typeof payload?.state === 'string' ? payload.state.trim().toLowerCase() : '';
        if (state !== 'resizing' && state !== 'ready') {
            return;
        }

        const normalized = {
            state,
            reason: typeof payload?.reason === 'string' ? payload.reason : '',
            width: Number.isFinite(Number(payload?.width)) ? Math.max(0, Math.round(Number(payload.width))) : 0,
            height: Number.isFinite(Number(payload?.height)) ? Math.max(0, Math.round(Number(payload.height))) : 0,
            occurredAtMs: Number.isFinite(Number(payload?.occurredAtMs))
                ? Math.max(0, Math.round(Number(payload.occurredAtMs)))
                : Date.now()
        };

        const previous = this._nativeCaptureLifecycleState;
        const unchanged = previous &&
            previous.state === normalized.state &&
            previous.reason === normalized.reason &&
            previous.width === normalized.width &&
            previous.height === normalized.height;
        if (unchanged) {
            return;
        }

        this._nativeCaptureLifecycleState = normalized;
        this._publishLifecycleSnapshot();
        this.logger.client.info('[CaptureProviderLifecycleOwner] Native capture lifecycle update', normalized);
        let dispatchError = null;
        try {
            this.dispatchGlobalEvent(new CustomEvent('screenShareLifecycle', {
                detail: normalized
            }));
        } catch (error) {
            dispatchError = error;
        }

        try {
            await this._broadcastScreenShareLifecycle(normalized, record);
        } catch (error) {
            // a torn-down or reconnecting socket is an expected precondition
            // on this path, not a product bug, so it must not log above debug.
            const failureDetail = {
                state: normalized.state,
                error: error?.message || error
            };
            if (isExpectedPreconditionError(error)) {
                this.logger.client.debug('[CaptureProviderLifecycleOwner] Failed to broadcast screen share lifecycle', failureDetail);
            } else {
                this.logger.client.warn('[CaptureProviderLifecycleOwner] Failed to broadcast screen share lifecycle', failureDetail);
            }
        }
        if (dispatchError) throw dispatchError;
    }

    _setupCaptureFailureListeners() {
        if (!this.electronBridge) {
            return;
        }

        if (typeof this.electronBridge.nativeSender?.on === 'function') {
            const cleanupNativeCaptureStopped = this.electronBridge.nativeSender.on('capture-stopped', (payload) => {
                this._observeNativeStopAcknowledgement(payload);
                this._handleUnexpectedCaptureStop('native-sender', payload);
            });
            if (typeof cleanupNativeCaptureStopped === 'function') {
                this._captureFailureCleanupFunctions.push(cleanupNativeCaptureStopped);
            }

            const cleanupNativeCaptureLifecycle = this.electronBridge.nativeSender.on('capture-lifecycle', (payload) => {
                const record = this._publicationRecord;
                this._nativeCaptureLifecycleTail = this._nativeCaptureLifecycleTail
                    .then(() => this._handleNativeCaptureLifecycle(payload, record))
                    .catch((error) => {
                        // The chain must survive one failed entry, or every later
                        // lifecycle update would be dropped with it.
                        reportOwnerFailure(this.logger, { owner: 'capture', stage: 'native-lifecycle', error });
                    });
            });
            if (typeof cleanupNativeCaptureLifecycle === 'function') {
                this._captureFailureCleanupFunctions.push(cleanupNativeCaptureLifecycle);
            }

            const cleanupNativeSenderError = this.electronBridge.nativeSender.on('error', (payload) => {
                if (payload?.code === 'LINUX_MEDIA_DEPENDENCIES_MISSING') {
                    this._reportNativeSenderAvailabilityFailure(payload);
                }
            });
            if (typeof cleanupNativeSenderError === 'function') {
                this._captureFailureCleanupFunctions.push(cleanupNativeSenderError);
            }
        }

        if (typeof this.electronBridge.onDiagnosticsStall === 'function') {
            const cleanupStallListener = this.electronBridge.onDiagnosticsStall((stall) => {
                this._handleDiagnosticsStallFailure(stall);
            });
            if (typeof cleanupStallListener === 'function') {
                this._captureFailureCleanupFunctions.push(cleanupStallListener);
            }
        }

    }

    _reportScreenShareFailure(reason, payload = null) {
        const provider = this.currentCaptureProvider || null;
        const detail = { reason, provider, payload };

        const payloadMessage = typeof payload?.message === 'string' && payload.message.trim()
            ? payload.message.trim()
            : '';
        const message = payloadMessage ? payloadMessage : `Screen share failed: ${reason}`;
        const failure = new Error(message);
        if (typeof payload?.code === 'string') failure.code = payload.code;
        if (isExpectedPreconditionError(failure)) markExpectedPrecondition(failure);
        reportOwnerFailure(this.logger, { owner: 'capture', stage: 'screen-share', error: failure });

        if (this.screenShareModal?.showScreenShareError) {
            if (payload?.title !== undefined || payload?.action !== undefined) {
                this.screenShareModal.showScreenShareError(message, payload.title, payload.action);
            } else {
                this.screenShareModal.showScreenShareError(message);
            }
        } else if (this.screenShareModal?.showPolicyWarning) {
            this.screenShareModal.showPolicyWarning(message);
        }

        try {
            this.dispatchGlobalEvent(new CustomEvent('screenShareFailure', { detail }));
        } catch (error) {
            reportOwnerFailure(this.logger, { owner: 'capture', stage: 'failure-event', error });
        }
    }

    _formatNativeSenderDependencyMessage(payload = null) {
        const message = typeof payload?.message === 'string' && payload.message.trim()
            ? payload.message.trim()
            : 'Linux native screen share dependencies are missing.';
        const installCommand = typeof payload?.installCommand === 'string' && payload.installCommand.trim()
            ? payload.installCommand.trim()
            : '';
        return installCommand ? `${message}\n\n${installCommand}` : message;
    }

    _reportNativeSenderAvailabilityFailure(payload = null) {
        if (payload?.code === 'LINUX_MEDIA_DEPENDENCIES_MISSING') {
            this._reportScreenShareFailure('linux-media-dependencies-missing', {
                ...payload,
                message: this._formatNativeSenderDependencyMessage(payload)
            });
            return;
        }

        if (payload?.message) {
            this._reportScreenShareFailure('native-sender-unavailable', payload);
        }
    }

    _matchesNativeCaptureEvent(payload, record = this._publicationRecord) {
        if (!record || record !== this._publicationRecord || (record.retirement && payload?.state !== 'ended') || payload?.operationId !== record.operationId) return false;
        if (record.captureRequested && record.nativeCaptureAttemptId === null && typeof payload.attemptId === 'string') {
            record.nativeCaptureAttemptId = payload.attemptId;
            this._publishLifecycleSnapshot();
        }
        return payload?.attemptId === record.nativeCaptureAttemptId;
    }

    _observeNativeStopAcknowledgement(payload) {
        const record = this._retainedRetirements.get(payload?.operationId);
        if (!record?.nativeStopReceipt || payload.attemptId !== record.nativeCaptureAttemptId) return;
        const snapshot = payload.captureStopSnapshot;
        if (!snapshot || !Number.isSafeInteger(snapshot.bridgeOfferedSequence)
            || snapshot.bridgeOfferedSequence !== snapshot.bridgeCompletedSequence
            || !Array.isArray(snapshot.branches) || snapshot.branches.some(branch => {
                const sequencesPending = branch.bridgeOfferedSequence !== branch.bridgeCompletedSequence;
                const payloadPending = branch.bridgePendingFrames !== 0 || branch.bridgePendingAccessUnitPayloadBytes !== 0;
                return sequencesPending || payloadPending;
            })) return;
        record.nativeStopReceipt.acknowledgement = payload;
        record.nativeStopReceipt.settled = true;
        this._refreshRetirement(record);
    }

    _handleUnexpectedCaptureStop(source, payload = null) {
        const record = this._publicationRecord;
        if (!record || (source === 'native-sender' && !this._matchesNativeCaptureEvent(payload, record))) return;
        if (payload?.shutdownInitiated === true) {
            // Main-process quit/suspend teardown stops capture before any
            // renderer stop intent exists — an expected stop, not a failure.
            this.logger.client.debug('[CaptureProviderLifecycleOwner] Capture stopped by app shutdown/suspend teardown', {
                source,
                reason: payload?.reason || null
            });
            return;
        }
        if (this._isStoppingCapture || (!this.isCurrentlySharing && !this.isStartingShare)) {
            return;
        }

        if (this.currentCaptureProvider && source !== this.currentCaptureProvider) {
            return;
        }

        const reason = `unexpected-${source}-stop`;
        this._reportScreenShareFailure(reason, payload);
        this.stopCapture({ expectedPublication: this._publicPublication(record), reason }).catch((error) => {
            reportOwnerFailure(this.logger, { owner: 'capture', stage: 'failure-stop', error });
        });
    }

    _handleDiagnosticsStallFailure(stall = null) {
        const record = this._publicationRecord;
        if (!this._matchesNativeCaptureEvent(stall, record)) return;
        if (!this.isCurrentlySharing || this._isStoppingCapture || !this.currentCaptureProvider) {
            return;
        }

        if (this.currentCaptureProvider !== 'native-sender') {
            return;
        }

        if (this._isNativeResizeInProgress()) {
            this.logger.client.debug('[CaptureProviderLifecycleOwner] Ignoring diagnostics stall during native resize lifecycle.', {
                stall,
                lifecycle: this._nativeCaptureLifecycleState
            });
            return;
        }

        this._reportScreenShareFailure('diagnostics-stall', stall);
        this.stopCapture({ expectedPublication: this._publicPublication(record), reason: 'diagnostics-stall' }).catch((error) => {
            reportOwnerFailure(this.logger, { owner: 'capture', stage: 'stall-stop', error });
        });
    }

    _resolveNativeCaptureBackend(sourceMetadata = null) {
        if (sourceMetadata && typeof sourceMetadata.backend === 'string' && sourceMetadata.backend.trim()) {
            return sourceMetadata.backend.trim().toLowerCase();
        }

        const platform = this._getRuntimePlatform();
        if (platform === 'win32') {
            return 'win32';
        }
        if (platform === 'linux') {
            return 'portal';
        }
        return platform;
    }

    _buildNativeCaptureStartRequest(type, handle, captureParams = {}, captureOptions = {}, sourceMetadata = null) {
        const resolver = this._getScreenShareEncodingResolver();
        if (typeof resolver?.buildNativeCaptureStartOptions !== 'function') {
            throw new Error('[CaptureProviderLifecycleOwner] buildNativeCaptureStartOptions is required');
        }
        const sourceBackend = this._resolveNativeCaptureBackend(sourceMetadata);
        const isX11MonitorSource = sourceBackend === 'x11' && type === 'monitor';
        const sourceHandle = sourceBackend === 'portal' || isX11MonitorSource ? null : handle;
        const source = {
            backend: sourceBackend,
            kind: type,
            handle: sourceHandle
        };
        if (isX11MonitorSource) {
            const geometry = sourceMetadata?.geometry;
            if (!geometry || typeof geometry !== 'object' || Array.isArray(geometry)) {
                throw new TypeError('source.geometry must be an object');
            }
            for (const key of Object.keys(geometry)) {
                if (!['x', 'y', 'width', 'height'].includes(key)) {
                    throw new TypeError(`source.geometry contains unsupported field "${key}"`);
                }
            }
            source.geometry = {
                x: Math.trunc(Number(geometry?.x)),
                y: Math.trunc(Number(geometry?.y)),
                width: Math.trunc(Number(geometry?.width)),
                height: Math.trunc(Number(geometry?.height))
            };
        }
        const startOptions = resolver.buildNativeCaptureStartOptions(type, captureParams, captureOptions);
        return {
            source,
            capture: startOptions.capture,
            audio: startOptions.audio
        };
    }

    _applyLinuxTopologyTemporalLayerDefaults(captureParams = {}, nativeProduceOptions = {}, sourceMetadata = null) {
        const sourceBackend = this._resolveNativeCaptureBackend(sourceMetadata);
        const isLinuxNativeCapture =
            this._getRuntimePlatform() === 'linux' &&
            ['portal', 'x11'].includes(sourceBackend);
        if (!isLinuxNativeCapture) {
            return {
                captureParams,
                nativeProduceOptions
            };
        }
        if (captureParams?.pipelineMode !== 'topology') {
            throw new Error('Linux native screen share requires hardware topology capture.');
        }

        const encoderRequirement = readLinuxCaptureEncoderRequirement(captureParams);
        const temporalLayerCount = LINUX_HARDWARE_CAPTURE_TEMPORAL_LAYER_COUNT;
        const resolvedCaptureParams = {
            ...captureParams,
            temporalLayerCount,
            encoderRequirement
        };
        const resolver = this._getScreenShareEncodingResolver();
        const nativeProduceOptionsForResolver = {
            ...nativeProduceOptions,
            temporalLayerCount: 3,
            scalabilityMode: LINUX_HARDWARE_SENDER_SCALABILITY_MODE,
            simulcastLayers: []
        };
        const resolvedNativeProduceOptions = typeof resolver?.buildNativeSenderProduceOptions === 'function'
            ? resolver.buildNativeSenderProduceOptions(nativeProduceOptionsForResolver, resolvedCaptureParams)
            : nativeProduceOptionsForResolver;

        return {
            captureParams: resolvedCaptureParams,
            nativeProduceOptions: resolvedNativeProduceOptions
        };
    }


    _isLinuxHardwareSimulcastFpsCaptureStats(captureStats = null) {
        if (!captureStats ||
            captureStats.providerTier !== 'hardware-simulcast-fps' ||
            captureStats.hardwareParityMode !== 'simulcast-fps-presets' ||
            captureStats.hardwareSimulcastFpsSatisfied !== true ||
            !Array.isArray(captureStats.branchStats) ||
            captureStats.branchStats.length !== 3) {
            return false;
        }

        return captureStats.branchStats.every((branch) => (
            Number(branch?.encodedFrames) > 0 &&
            Number(branch?.keyframes) > 0
        ));
    }

    async _readNativeSenderCaptureStats(scope) {
        return scope.run('native-stats-read', async scope => {
        const getCaptureStats = this.electronBridge?.nativeSender?.getCaptureStats;
        if (typeof getCaptureStats !== 'function') {
            throw new Error('Native sender capture stats bridge is unavailable');
        }
        return await scope.wait('native-capture-stats', () => getCaptureStats());
        });
    }

    async _waitForLinuxHardwareSimulcastFpsCaptureStats(scope, timeoutMs = LINUX_HARDWARE_SIMULCAST_CAPTURE_STATS_TIMEOUT_MS) {
        return scope.run('native-stats-poll', async scope => {
        const startedAt = Date.now();
        let lastStats = null;
        while (Date.now() - startedAt <= timeoutMs) {
            lastStats = await this._readNativeSenderCaptureStats(scope);
            if (this._isLinuxHardwareSimulcastFpsCaptureStats(lastStats)) {
                return lastStats;
            }
            await scope.wait('native-capture-stats-poll', () => delay(100));
        }
        const branchCount = Array.isArray(lastStats?.branchStats) ? lastStats.branchStats.length : 0;
        const encodedBranchCount = Array.isArray(lastStats?.branchStats)
            ? lastStats.branchStats.filter((branch) => Number(branch?.encodedFrames) > 0).length
            : 0;
        const keyframeBranchCount = Array.isArray(lastStats?.branchStats)
            ? lastStats.branchStats.filter((branch) => Number(branch?.keyframes) > 0).length
            : 0;
        throw new Error(
            'Timed out waiting for Linux hardware simulcast FPS capture branch stats ' +
            `after ${timeoutMs}ms ` +
            `(providerTier=${lastStats?.providerTier || 'none'}, ` +
            `hardwareParityMode=${lastStats?.hardwareParityMode || 'none'}, ` +
            `hardwareSimulcastFpsSatisfied=${lastStats?.hardwareSimulcastFpsSatisfied === true ? 'true' : 'false'}, ` +
            `branchStats=${branchCount}, ` +
            `encodedBranches=${encodedBranchCount}, ` +
            `keyframeBranches=${keyframeBranchCount}, ` +
            `capturing=${lastStats?.capturing === true ? 'true' : 'false'})`
        );
        });
    }

    _getRuntimePlatform() {
        const fromBridge = this.electronBridge?.platform;
        if (typeof fromBridge === 'string' && fromBridge.trim()) {
            return fromBridge.trim().toLowerCase();
        }

        if (typeof this.electronBridge?.getPlatform === 'function') {
            const value = this.electronBridge.getPlatform();
            if (typeof value === 'string' && value.trim()) {
                return value.trim().toLowerCase();
            }
        }

        return '';
    }

    async _selectScreenShareProvider(sourceId, scope) {
        return scope.run('capture-provider-select', async scope => {
        const platform = this._getRuntimePlatform();
        if (platform === 'web') {
            return 'browser-display-media';
        }

        if (platform === 'win32') {
            if (!this.isNativeSenderEnabled()) {
                const availability = await scope.wait('native-availability', () => this.electronBridge.nativeSender.isAvailable());
                scope.commit('native-availability-publication', () => this._applyNativeSenderAvailability(availability, true));
            }
            if (this.isNativeSenderEnabled()) {
                return 'native-sender';
            }
            throw new Error('Native screen share is unavailable on this client.');
        }

        if (platform === 'linux') {
            if (!this.isNativeSenderEnabled()) {
                const availability = await scope.wait('native-availability', () => this.electronBridge.nativeSender.isAvailable());
                scope.commit('native-availability-publication', () => this._applyNativeSenderAvailability(availability, true));
            }
            if (this.isNativeSenderEnabled()) {
                return 'native-sender';
            }
            throw new Error(
                this.nativeSenderAvailability?.message ||
                'Linux native screen share is unavailable: native sender addon is not available.'
            );
        }

        if (platform === 'darwin') {
            if (!sourceId || typeof sourceId !== 'string') {
                throw new Error('Desktop source ID is required for macOS screen share.');
            }
            return 'desktop-capturer';
        }

        if (platform) {
            throw new Error(`Screen share is unsupported on runtime platform: ${platform}`);
        }

        throw new Error('Screen share is unavailable because the runtime platform is unknown.');
        });
    }

    startBrowserDisplayMediaShare(resolvedEncoding = null, options = {}) {
        return this._runCaptureStart(
            options,
            (_scope) => 'browser-display-media',
            (context, scope) => this._startBrowserDisplayMediaShareCancellable(context, resolvedEncoding, scope)
        );
    }

    async _startBrowserDisplayMediaShareCancellable(startContext, resolvedEncoding, scope) {
        return scope.run('browser-share-start', async scope => {
        const getDisplayMedia = navigator?.mediaDevices?.getDisplayMedia;
        let acquiredStream = null;

        try {
            this._assertShareStartContext(startContext);
            const isResolvedEnvelope = hasResolvedEncodingEnvelope(resolvedEncoding);
            const encodingInput =
                !isResolvedEnvelope &&
                resolvedEncoding &&
                typeof resolvedEncoding === 'object' &&
                resolvedEncoding.captureParams
                    ? resolvedEncoding.captureParams
                    : resolvedEncoding;
            const initialEncoding = isResolvedEnvelope
                ? resolvedEncoding
                : this._resolveScreenShareEncodingSettings(encodingInput || {});
            const targetFps = Number(initialEncoding?.captureParams?.fps);
            const targetWidth = Number(initialEncoding?.captureParams?.width);
            const targetHeight = Number(initialEncoding?.captureParams?.height);
            const videoConstraints = {};
            if (Number.isFinite(targetWidth) && targetWidth > 0) {
                videoConstraints.width = { ideal: Math.round(targetWidth), max: Math.round(targetWidth) };
            }
            if (Number.isFinite(targetHeight) && targetHeight > 0) {
                videoConstraints.height = { ideal: Math.round(targetHeight), max: Math.round(targetHeight) };
            }
            if (Number.isFinite(targetFps) && targetFps > 0) {
                videoConstraints.frameRate = { ideal: Math.round(targetFps), max: Math.round(targetFps) };
            }

            acquiredStream = await this._acquirePublicationStream(startContext.record, _scope => getDisplayMedia.call(navigator.mediaDevices, {
                video: Object.keys(videoConstraints).length > 0 ? videoConstraints : true,
                audio: false
            }), scope);
            this._assertShareStartContext(startContext);

            if (!acquiredStream || acquiredStream.getVideoTracks().length === 0) {
                throw new Error('Browser screen share returned no video track.');
            }

            const videoTrack = acquiredStream.getVideoTracks()[0];
            if (typeof videoTrack.applyConstraints === 'function' && Object.keys(videoConstraints).length > 0) {
                await scope.wait('capture-video-constraints', () => videoTrack.applyConstraints(videoConstraints));
                this._assertShareStartContext(startContext);
            }

            const selectedVideoSettings = videoTrack.getSettings();
            if (
                ((Number.isFinite(targetWidth) && targetWidth > 0) ||
                    (Number.isFinite(targetHeight) && targetHeight > 0)) &&
                (!Number.isFinite(Number(selectedVideoSettings?.width)) ||
                    !Number.isFinite(Number(selectedVideoSettings?.height)))
            ) {
                throw new Error('Browser screen share did not report selected source dimensions required by the encoding profile.');
            }
            const effectiveEncoding = scope.commit('browser-source-encoding', () => this._resolveScreenShareEncodingSettings(
                initialEncoding,
                selectedVideoSettings
            ));

            scope.commit('display-source-bindings', () => {
            const onEnded = () => {
                if (!this.isCurrentlySharing && !this.isStartingShare) {
                    return;
                }
                this.logger.client.info('[CaptureProviderLifecycleOwner] Browser display track ended; stopping share.');
                this.stopCapture({ expectedPublication: this._publicPublication(startContext.record), reason: 'track-ended' }).catch((stopError) => {
                    this.logger.client.warn(
                        '[CaptureProviderLifecycleOwner] Failed to stop share after browser display track ended:',
                        stopError?.message || stopError
                    );
                });
            };
            startContext.record.browserEndedBinding = { track: videoTrack, listener: onEnded };
            videoTrack.onended = onEnded;

            this._setShareMediaStream(acquiredStream);
            this.currentCaptureProvider = 'browser-display-media';
            this.currentScreenShareEncoding = effectiveEncoding;
            });

            const enabled = await this.shareScreenFromModal(effectiveEncoding, startContext, scope);
            if (enabled.disposition !== 'applied') return enabled;
            this._assertShareStartContext(startContext);
            scope.commit('browser-share-active', () => {
            this.isCurrentlySharing = true;
            this.isStartingShare = false;
            this._setActiveShareSession({
                provider: 'browser-display-media',
                type: 'browser',
                handle: null,
                name: 'Browser screen share',
                sourceId: null,
                captureOptions: { audioMode: 'none' },
                resolvedEncoding: effectiveEncoding
            });
            this.logger.client.info('[CaptureProviderLifecycleOwner] Started browser display media share');
            this._publishLifecycleSnapshot();
            });
            return enabled;
        } catch (error) {
            if (!scope.retired && this._publicationRecord === startContext.record) scope.commit('browser-start-failure', () => {
                this._clearShareMediaStream();
                this.currentCaptureProvider = null;
                this.currentScreenShareEncoding = null;
                this.isCurrentlySharing = false;
                this.isStartingShare = false;
                this._publishLifecycleSnapshot();
            });
            throw error;
        }
        });
    }

    _shouldAttemptDesktopCapturerAudio(captureType, captureOptions = {}) {
        const mode = typeof captureOptions.audioMode === 'string'
            ? captureOptions.audioMode.trim().toLowerCase()
            : 'auto';

        if (mode === 'none' || mode === 'process') {
            return false;
        }
        if (mode === 'system') {
            return true;
        }

        return captureType === 'monitor';
    }

    async startDesktopCapturerShare(type, sourceId, resolvedEncoding, captureOptions, startContext, scope) {
        return scope.run('desktop-share-start', async scope => {
        this._assertNotDestroyed('startDesktopCapturerShare');
        const effectiveStartContext = startContext;
        this._assertShareStartContext(effectiveStartContext);
        if (!sourceId || typeof sourceId !== 'string') {
            throw new Error('Desktop source ID is required for desktopCapturer screen share.');
        }

        const getUserMedia = navigator?.mediaDevices?.getUserMedia;
        if (typeof getUserMedia !== 'function') {
            throw new Error('desktopCapturer screen share is unavailable: mediaDevices.getUserMedia is not supported.');
        }

        const isResolvedEnvelope = hasResolvedEncodingEnvelope(resolvedEncoding);
        const encodingInput =
            !isResolvedEnvelope &&
            resolvedEncoding &&
            typeof resolvedEncoding === 'object' &&
            resolvedEncoding.captureParams
                ? resolvedEncoding.captureParams
                : resolvedEncoding;
        const effectiveEncoding = isResolvedEnvelope
            ? resolvedEncoding
            : this._resolveScreenShareEncodingSettings(encodingInput);
        const targetFps = Number(effectiveEncoding?.captureParams?.fps);
        const videoConstraints = {
            mandatory: {
                chromeMediaSource: 'desktop',
                chromeMediaSourceId: sourceId,
                ...(Number.isFinite(targetFps) && targetFps > 0 ? { maxFrameRate: Math.round(targetFps) } : {})
            }
        };

        const mediaConstraints = {
            audio: false,
            video: videoConstraints
        };
        if (this._shouldAttemptDesktopCapturerAudio(type, captureOptions)) {
            mediaConstraints.audio = {
                mandatory: {
                    chromeMediaSource: 'desktop',
                    chromeMediaSourceId: sourceId
                }
            };
        }

        const mediaStream = await this._acquirePublicationStream(effectiveStartContext.record,
            _scope => getUserMedia.call(navigator.mediaDevices, mediaConstraints), scope);
        try {
            this._assertShareStartContext(effectiveStartContext);
            if (!mediaStream || mediaStream.getVideoTracks().length === 0) {
                throw new Error('desktopCapturer screen share returned no video track.');
            }

            const videoTrack = mediaStream.getVideoTracks()[0];
            scope.commit('display-source-bindings', () => {
            const onEnded = () => {
                if (!this.isCurrentlySharing && !this.isStartingShare) {
                    return;
                }
                this.logger.client.info('[CaptureProviderLifecycleOwner] desktopCapturer source ended; stopping share.');
                this.stopCapture({ expectedPublication: this._publicPublication(effectiveStartContext.record), reason: 'track-ended' }).catch((stopError) => {
                    this.logger.client.warn(
                        '[CaptureProviderLifecycleOwner] Failed to stop share after desktopCapturer source ended:',
                        stopError?.message || stopError
                    );
                });
            };
            effectiveStartContext.record.browserEndedBinding = { track: videoTrack, listener: onEnded };
            videoTrack.onended = onEnded;

            this._setShareMediaStream(mediaStream);
            this.currentCaptureProvider = 'desktop-capturer';
            this.currentScreenShareEncoding = effectiveEncoding;
            });
            const enabled = await this.shareScreenFromModal(effectiveEncoding, effectiveStartContext, scope);
            if (enabled.disposition !== 'applied') return enabled;
            this._assertShareStartContext(effectiveStartContext);
            scope.commit('desktop-share-active', () => { this.isCurrentlySharing = true; });
            this.logger.client.info('[CaptureProviderLifecycleOwner] Started non-Windows desktopCapturer share', {
                captureType: type,
                sourceId
            });
            return enabled;
        } catch (error) {
            if (!scope.retired && this._publicationRecord === effectiveStartContext.record) scope.commit('desktop-start-failure', () => {
                this._clearShareMediaStream();
                this.currentCaptureProvider = null;
                this.currentScreenShareEncoding = null;
                this.isCurrentlySharing = false;
            });
            throw error;
        }
        });
    }


    stopCapture({ expectedPublication = null, reason = 'user-stop' } = {}) {
        if (this._destroyed) return Promise.reject(new CaptureProviderDestroyedError('stopCapture'));
        try {
            return this._stopCapture({ expectedPublication, reason });
        } catch (error) {
            return Promise.reject(error);
        }
    }

    async retireProducerFromServer(producerId, { expectedPublication } = {}) {
        const normalizedProducerId = (producerId ?? '');
        if (!normalizedProducerId) throw new Error('retireProducerFromServer requires producerId');
        if (!expectedPublication) throw new TypeError('Server retirement requires expectedPublication');
        expectedPublication = this._normalizeExpectedPublication(expectedPublication);
        const record = this._publicationRecord;
        if (!this._matchesPublication(record, expectedPublication)) return mediaResult('target-gone', 'publication-replaced');
        this._refreshPublication(record);
        const publication = record.publication;
        const native = record.nativeProducer;
        const screen = record.context?.roomClient.screenProducer;
        const producer = native || screen;
        if (!producer) return mediaResult('target-gone', 'publication-producer-absent');
        const retired = await producer.retireProducerFromServer(normalizedProducerId);
        if (retired.disposition !== 'applied' || this._publicationRecord !== record) return retired;
        this._publishLifecycleSnapshot();
        const hasProducer = native
            ? Boolean(native.producerId || native.audioProducerId)
            : Boolean(screen.shareVideoProducer || screen.shareAudioProducer);
        if (!hasProducer) {
            await this.stopCapture({ expectedPublication: publication, reason: 'server-retirement' });
        }
        return retired;
    }

    _stopCapture(options) { return this.beginStopCapture(options).completion; }

    beginStopCapture({ expectedPublication = null, reason = 'user-stop' } = {}) {
        expectedPublication = this._normalizeExpectedPublication(expectedPublication);
        let record = this._publicationRecord;
        if (expectedPublication && !this._matchesPublication(record, expectedPublication)) record = this._retainedRetirements.get(expectedPublication.operationId);
        if (!record || (expectedPublication && !this._matchesPublication(record, expectedPublication))) {
            const receipt = freezeJsonValue({ version: 1, operationId: this._nextOperationId(), operation: 'stop',
                ownerRevision: ++this._ownerRevision, status: 'already-retired', publication: expectedPublication,
                fencedAtRevision: null, local: 'not-applicable', cleanup: 'not-applicable', pending: [] });
            if (this._retainedRetirements.size === 0) this._lastTerminal = receipt;
            this._publishLifecycleSnapshot();
            return Object.freeze({ completion: Promise.resolve(receipt), mediaStopped: true, scopeSnapshot: null });
        }
        this._observePublicationRetirement(record, reason);
        return record.stopReceipt;
    }

    _observePublicationRetirement(record, reason) {
        if (!record.stopPromise) {
            const outcome = record.owner.retire(reason);
            record.stopPromise = outcome.then(result => {
                record.retireOutcome = result;
                record.stopSettled = true;
                record.local = result.disposerFailures.length || result.bodyFailures.length || record.lateFailures.length ? 'failed' : 'complete';
                for (const failure of [...result.disposerFailures, ...result.bodyFailures]) this.getRealtimeSession().reportSessionFailure(record.expectedSessionIdentity, failure);
                this._clearNativeProducerReference(record.nativeProducer);
                const current = this._publicationRecord === record;
                if (current) {
                    this._publicationRecord = null;
                    this._phase = record.local === 'failed' ? 'fenced' : 'idle';
                    this._pendingOperation = null;
                    this._isStoppingCapture = false;
                    this.currentCaptureProvider = null;
                    this.currentScreenShareEncoding = null;
                    this._setActiveShareSession(null);
                }
                this._refreshRetirement(record);
                if (current) {
                    this.notifyModalShareStopped();
                    if (record.local === 'failed') this._showFailedStopError();
                }
                const receipt = this._settleReceipt(record, 'stop', record.local === 'failed' ? 'fenced' : 'retired', {
                    fencedAtRevision: record.retirement.fencedAtRevision, ...this._retirementReceiptFields(record)
                });
                record.resolveStop(receipt);
                record.resolveStop = null;
                this._releaseCompletedPublicationGraph(record);
                return receipt;
            });
        }
    }

    _beginPublicationStop(record, reason) {
        if (record.retirement) return;
        record.stopOperationId = this._nextOperationId();
        record.retirement = Object.freeze({ reason, shareStartGeneration: record.shareStartGeneration, fencedAtRevision: ++this._ownerRevision });
        this._retainedRetirements.set(record.operationId, record);
        this.logger?.client?.debug?.('[CaptureProviderLifecycleOwner] Publication stop', {
            reason,
            operationId: record.operationId,
            stopOperationId: record.stopOperationId,
            provider: record.provider
        });
        this._isStoppingCapture = true;
        this._phase = 'stopping';
        const failures = record.stopFailures;
        const stop = operation => { try { operation(); } catch (error) { failures.push(error); } };
        stop(() => this.stopTelemetry('ended'));
        if (record.browserEndedBinding) stop(() => {
            const { track, listener } = record.browserEndedBinding;
            if (track.onended === listener) track.onended = null;
            record.browserEndedBinding = null;
        });
        for (const track of record.stream?.getTracks() ?? []) stop(() => track.stop());
        if (this._publicationRecord === record) {
            stop(() => this.mseManager?.cleanup());
            stop(() => {
                this.elements.localVideo?.pause();
                if (this.elements.localVideo) this.elements.localVideo.srcObject = null;
                this._clearShareMediaStream();
                this.isStartingShare = false;
                this.isCurrentlySharing = false;
            });
        }
        if (record.nativeProducer) stop(() => this._beginNativeStop(record));
        this._publishLifecycleSnapshot();
        queueMicrotask(() => this._observePublicationRetirement(record, reason));
        if (failures.length) {
            for (const error of failures) this.getRealtimeSession().reportSessionFailure(record.expectedSessionIdentity, {
                owner: 'capture', stage: 'capture-stop', error
            });
            const failure = new AggregateError(failures, 'Capture synchronous stop failed');
            claimOwnerFailureReport(failure);
            throw failure;
        }
    }

    _beginNativeStop(record) {
        if (record.nativeStopReceipt) return record.nativeStopReceipt;
        const receipt = { completion: null, settled: false, result: null, failure: null };
        record.nativeStopReceipt = receipt;
        let raw;
        try { raw = record.captureRequested ? this.electronBridge.nativeSender.stopCapture({
            operationId: record.operationId, attemptId: record.nativeCaptureAttemptId
        }) : Promise.resolve(null); } catch (error) { raw = Promise.reject(error); }
        receipt.completion = Promise.resolve(raw).then(result => {
            if (record.captureRequested && (!result || result.operationId !== record.operationId
                || (record.nativeCaptureAttemptId && result.attemptId !== record.nativeCaptureAttemptId)
                || !['stopped', 'alreadyStopped', 'superseded'].includes(result.status))) throw new Error('Native stop acknowledgement did not confirm original capture');
            receipt.result = result;
            receipt.settled = true;
            this._refreshRetirement(record);
            return result;
        }).catch(error => {
            receipt.failure = error;
            this.getRealtimeSession().reportSessionFailure(record.expectedSessionIdentity, { owner: 'capture', stage: 'native-stop', error });
            this._refreshRetirement(record);
            throw error;
        });
        receipt.completion.catch(() => {});
        return receipt;
    }

    async _performStopCapture(record) {
        if (record.nativeStopReceipt) await record.nativeStopReceipt.completion;
        if (record.nativeProducer) {
            const outcome = await record.nativeOwner.retire('capture-stopped');
            if (outcome.disposerFailures.length || outcome.bodyFailures.length) throw new AggregateError([
                ...outcome.disposerFailures, ...outcome.bodyFailures
            ].map(failure => failure.error), 'Native endpoint retirement failed');
            this._lastSealedNativeProducerStats = record.nativeProducer._terminalStats;
        }
    }

    async togglePreview() {
        this._assertNotDestroyed('togglePreview');
        const record = this._publicationRecord;
        if (!record) return mediaResult('refused', 'publisher-absent');
        const element = this.elements.localVideo;
        if (!this._isPreviewPausedState()) {
            let retirement;
            record.owner.scope.commit('preview-pause', () => {
                if (record.previewChild) retirement = record.previewChild.retire('preview-paused');
                const errors = [];
                if (!record.previewChild) {
                    try { element.pause(); } catch (error) { errors.push(error); }
                    try { element.srcObject = null; } catch (error) { errors.push(error); }
                }
                this._setPreviewPausedState(true);
                this.elements.togglePreviewBtn.textContent = 'Resume Preview';
                this.logger.client.debug('[CaptureProviderLifecycleOwner] Local preview paused.');
                if (errors.length) throw new AggregateError(errors, 'Preview synchronous pause failed');
            });
            if (retirement) {
                const outcome = await retirement;
                const errors = [...outcome.bodyFailures, ...outcome.disposerFailures].map(failure => failure.error);
                if (errors.length) throw new AggregateError(errors, 'Preview retirement failed');
            }
            return mediaResult('applied');
        }
        const previous = this._previewChild;
        if (previous && previous.scope.snapshot().mediaDispositions.some(row => row.pendingOperationIds.length)) {
            return mediaResult('refused', 'preview-retirement-pending');
        }
        const shareStream = this._getShareMediaStream();
        if (!shareStream) return mediaResult('refused', 'preview-stream-absent');
        const child = record.owner.scope.child('capture-preview', { stop: () => {
            const errors = [];
            try { element.pause(); } catch (error) { errors.push(error); }
            try { element.srcObject = null; } catch (error) { errors.push(error); }
            if (errors.length) throw new AggregateError(errors, 'Preview synchronous stop failed');
        } });
        this._previewChild = child;
        record.previewChild = child;
        try {
            child.scope.bindMedia({ resource: element, logger: this.logger,
                report: failure => this.getRealtimeSession().reportSessionFailure(record.expectedSessionIdentity, failure) });
            return await child.scope.run('preview-resume', async scope => {
                scope.commit('preview-attach', () => {
                    this._setPreviewPausedState(false);
                    this.elements.togglePreviewBtn.textContent = 'Pause Preview';
                    element.srcObject = shareStream;
                });
                await scope.waitMedia({ site: 'playback-element-play', operation: 'play', resource: element,
                    start: () => element.play() });
                return scope.commit('preview-playing', () => {
                    this.logger.client.debug('[CaptureProviderLifecycleOwner] Local preview resumed.');
                    return mediaResult('applied');
                });
            });
        } catch (error) {
            const cancelled = child.scope.isCancellation(error);
            const outcome = await child.retire('preview-resume-ended');
            const errors = [...outcome.bodyFailures, ...outcome.disposerFailures].map(failure => failure.error).filter(failure => failure !== error);
            if (errors.length) throw new AggregateError(cancelled ? errors : [error, ...errors], 'Preview resume retirement failed');
            if (cancelled) return mediaResult('cancelled', 'owner-retired');
            throw error;
        }
    }

    _normalizeCaptureStartSettings(captureType, rawSettings) {
        const settings = (rawSettings && typeof rawSettings === 'object') ? { ...rawSettings } : {};
        const captureOptions = {};
        const normalizedCaptureType = typeof captureType === 'string'
            ? captureType.trim().toLowerCase()
            : '';
        let normalizedAudioMode = null;

        if (typeof settings.audioMode === 'string' && settings.audioMode.trim() !== '') {
            const normalizedMode = settings.audioMode.trim().toLowerCase();
            if (['auto', 'system', 'process', 'none'].includes(normalizedMode)) {
                captureOptions.audioMode = normalizedMode;
                normalizedAudioMode = normalizedMode;
            } else {
                throw new Error(`Unsupported screen share audio mode: ${settings.audioMode}`);
            }
            delete settings.audioMode;
        }

        if (!normalizedAudioMode) {
            normalizedAudioMode = normalizedCaptureType === 'monitor'
                ? 'system'
                : (this._getRuntimePlatform() === 'linux' ? 'process' : 'auto');
            captureOptions.audioMode = normalizedAudioMode;
        }

        if (normalizedAudioMode === 'process' && Array.isArray(settings.audioProcessIds) && settings.audioProcessIds.length > 0) {
            captureOptions.audioProcessIds = settings.audioProcessIds;
        }
        delete settings.audioProcessIds;

        return {
            encoderParams: Object.keys(settings).length > 0 ? settings : null,
            captureOptions
        };
    }

    // === Telemetry Methods ===

    /**
     * Start telemetry collection for screen share diagnostics
     * @param {Object} captureInfo - Capture configuration info
     */
    startTelemetry(captureInfo = {}) {
        const socket = this._getActiveSocket();
        const TelemetryCollector = this.createTelemetryCollector;

        // Only start if we have a socket connection
        if (!socket || socket.readyState !== this.webSocketOpenState) {
            this.logger.client.warn('[CaptureProviderLifecycleOwner] Cannot start telemetry: socket not ready');
            return;
        }

        try {
            if (this.telemetryCollector) {
                this.telemetryCollector.endSession('ended');
            }

            this.telemetryCollector = TelemetryCollector(socket);

            // Start the session
            this.logger.client.debug('[CaptureProviderLifecycleOwner] Starting telemetry session', {
                captureResolution: captureInfo.resolution || 'unknown',
                captureFps: captureInfo.fps || 30,
                encoderType: captureInfo.encoderType || 'hardware'
            });

            this.telemetryCollector.startSession({
                captureResolution: captureInfo.resolution || 'unknown',
                captureFps: captureInfo.fps || 30,
                encoderType: captureInfo.encoderType || 'hardware'
            });

            this.logger.client.debug('[CaptureProviderLifecycleOwner] Telemetry session started');
        } catch (error) {
            this.logger.client.warn('[CaptureProviderLifecycleOwner] TelemetryCollector not available');
        }
    }

    /**
     * Stop telemetry collection
     * @param {string} status - End status ('ended', 'crashed', 'timeout')
     */
    stopTelemetry(status = 'ended') {
        // End the telemetry session
        if (this.telemetryCollector) {
            this.telemetryCollector.endSession(status);
            this.telemetryCollector = null;
            this.logger.client.debug('[CaptureProviderLifecycleOwner] Telemetry session ended:', status);
        }
    }

    // Public methods
    isCapturing() {
        return !!this._getShareMediaStream();
    }

    isScreenShareActive() {
        return Boolean(
            this.isCurrentlySharing ||
            this.currentCaptureProvider ||
            this.nativeScreenProducer ||
            this.isCapturing()  
        );
    }


    getLifecycleSnapshot() {
        if (!this._lifecycleSnapshot) this._lifecycleSnapshot = this._buildLifecycleSnapshot();
        return this._lifecycleSnapshot;
    }

    _buildLifecycleSnapshot() {
        const screenProducer = this._publicationRecord?.context?.roomClient.screenProducer || null;
        const browserVideoProducerId = (screenProducer?.shareVideoProducer?.id ?? '') || null;
        const browserAudioProducerId = (screenProducer?.shareAudioProducer?.id ?? '') || null;
        const nativeProducerId = (this.nativeScreenProducer?.producerId ?? '') || null;
        const nativeAudioProducerId = (this.nativeScreenProducer?.audioProducerId ?? '') || null;
        const usesNativeSender = this.currentCaptureProvider === 'native-sender' || this.nativeScreenProducer !== null;

        return Object.freeze({
            version: 1,
            ownerRevision: this._ownerRevision,
            phase: this._phase,
            pendingOperation: this._pendingOperation ? Object.freeze({ ...this._pendingOperation }) : null,
            publication: this._publicPublication(this._publicationRecord),
            lastTerminal: this._lastTerminal,
            pendingRetirements: Object.freeze([...this._retainedRetirements.values()]
                .map(record => record.retirementObservation).filter(observation => observation && observation.cleanup !== 'complete')),
            replaces: this._publicationRecord?.replaces ?? null,
            provider: this.currentCaptureProvider || null,
            isStartingShare: this.isStartingShare,
            isCurrentlySharing: this.isCurrentlySharing,
            isStoppingCapture: this._isStoppingCapture,
            isScreenShareActive: this.isScreenShareActive(),
            isCapturing: this.isCapturing(),
            producerId: usesNativeSender ? nativeProducerId : browserVideoProducerId,
            audioProducerId: usesNativeSender ? nativeAudioProducerId : browserAudioProducerId,
            nativeProducerId,
            nativeAudioProducerId,
            hasActiveNativeProducer: this.nativeScreenProducer !== null,
            nativeCaptureAudioMode: String(this.nativeScreenProducer?._captureAudioMode ?? '').trim() || null,
            nativeSenderEnabled: this.isNativeSenderEnabled(),
            nativeSenderAvailability: freezeJsonValue(this._safeCloneJson(this.nativeSenderAvailability, null)),
            resolvedEncoding: freezeJsonValue(this._safeCloneJson(this.currentScreenShareEncoding, null)),
            nativeLifecycleState: freezeJsonValue(this._safeCloneJson(this._nativeCaptureLifecycleState, null))
        });
    }

    subscribeLifecycle(listener) {
        if (typeof listener !== 'function') {
            throw new Error('CaptureProviderLifecycleOwner.subscribeLifecycle requires a function');
        }

        this._lifecycleListeners.add(listener);
        listener(this.getLifecycleSnapshot());
        return () => this._lifecycleListeners.delete(listener);
    }

    _publishLifecycleSnapshot() {
        this._refreshPublication(this._publicationRecord);
        const candidate = this._buildLifecycleSnapshot();
        if (equalLifecycleValue(candidate, this._lifecycleSnapshot)) return;
        if (this._lifecycleSnapshot?.ownerRevision === this._ownerRevision) this._ownerRevision += 1;
        this._lifecycleSnapshot = Object.freeze({ ...candidate, ownerRevision: this._ownerRevision });
        const snapshot = this._lifecycleSnapshot;
        for (const listener of this._lifecycleListeners) {
            try {
                listener(snapshot);
            } catch (error) {
                this.logger?.client?.warn?.(
                    '[CaptureProviderLifecycleOwner] Lifecycle listener failed:',
                    error
                );
            }
        }
    }

    getActiveNativeProducer() {
        return this.nativeScreenProducer;
    }

    getTelemetryCollector() {
        return this.telemetryCollector;
    }

    getScreenShareModal() {
        return this.screenShareModal || null;
    }

    // === Screen Share Modal Integration ===

    /**
     * Set reference to the ScreenShareModal for callback notifications
     * @param {ScreenShareModal} modal - The modal instance
     */
    setScreenShareModal(modal) {
        if (modal !== null) {
            this._assertNotDestroyed('setScreenShareModal');
        }
        this.screenShareModal = modal;
    }

    /**
     * Start screen share with a specific source (called from ScreenShareModal)
     * @param {string} type - 'window' or 'monitor'
     * @param {?number} handle - The native handle (HWND or HMONITOR) when using Windows native capture
     * @param {string} name - Display name of the source
     * @param {Object} encoderSettings - Encoder settings from modal
     * @param {?string} sourceId - Electron desktopCapturer source ID for non-Windows capture
     */
    startShareWithSource(type, handle, name, encoderSettings = null, sourceId = null, sourceMetadata = null, options = {}) {
        return this._runCaptureStart(
            options,
            scope => this._selectScreenShareProvider(sourceId, scope),
            (context, scope) => this._startShareWithSourceCancellable(
                context, type, handle, name, encoderSettings, sourceId, sourceMetadata, scope
            )
        );
    }

    async _startShareWithSourceCancellable(startContext, type, handle, name, encoderSettings, sourceId, sourceMetadata, scope) {
        return scope.run('capture-source-start', async scope => {
        await scope.wait('capture-policy-observation', () => this.refreshScreenSharePolicy());
        this._assertShareStartContext(startContext);

        // Split capture/source options (audio routing) from encoder params first, then resolve preset/advanced encoding.
        const inputSettings = (encoderSettings && typeof encoderSettings === 'object') ? encoderSettings : {};
        const isResolvedEnvelope = hasResolvedEncodingEnvelope(inputSettings);
        const captureOptionInput = isResolvedEnvelope
            ? {
                audioMode: inputSettings.audioMode,
                audioProcessIds: inputSettings.audioProcessIds
            }
            : inputSettings;
        const { encoderParams, captureOptions } = scope.commit('capture-source-settings', () => this._normalizeCaptureStartSettings(type, captureOptionInput));
        const resolvedEncoding = scope.commit('capture-source-encoding-resolution', () => this._resolveScreenShareEncodingSettings(
            isResolvedEnvelope ? inputSettings : (encoderParams || {})
        ));
        const normalizedHandle = handle === null ? null : Number(handle);
        scope.commit('capture-source-encoding', () => { this.currentScreenShareEncoding = resolvedEncoding; });
        if (resolvedEncoding.adminCapApplied && resolvedEncoding.adminCapWarning) {
            this.logger.client.info('[CaptureProviderLifecycleOwner] ' + resolvedEncoding.adminCapWarning, {
                effectiveCapBitrateBps: resolvedEncoding.adminPolicy?.effectiveCapBitrateBps,
                mode: resolvedEncoding.mode,
                preset: resolvedEncoding.preset
            });
        }

        try {
            const provider = startContext.record.provider;
            this._assertShareStartContext(startContext);
            this.logger.client.info(`[CaptureProviderLifecycleOwner] Screen share provider selected: ${provider}`);

            if (provider === 'desktop-capturer') {
                const result = await this.startDesktopCapturerShare(type, sourceId, resolvedEncoding, captureOptions, startContext, scope);
                if (result.disposition !== 'applied') return result;
                scope.commit('desktop-session-publication', () => {
                this._setActiveShareSession({
                    provider: 'desktop-capturer',
                    type,
                    handle: Number.isFinite(normalizedHandle) ? normalizedHandle : null,
                    name: name || '',
                    sourceId: sourceId || null,
                    captureOptions,
                    resolvedEncoding
                });

                this.isStartingShare = false;

                this._publishLifecycleSnapshot();
                });
                return result;
            }

            if (provider === 'browser-display-media') {
                return await this._startBrowserDisplayMediaShareCancellable(startContext, resolvedEncoding, scope);
            }

            const sourceBackend = this._resolveNativeCaptureBackend(sourceMetadata);
            const portalSourceSelected = sourceBackend === 'portal';
            const x11MonitorSourceSelected = sourceBackend === 'x11' && type === 'monitor';
            if (!portalSourceSelected && !x11MonitorSourceSelected && !Number.isFinite(normalizedHandle)) {
                throw new Error('Native capture handle unavailable for selected source.');
            }

            // ========== NATIVE MEDIASOUP SENDER PATH ==========
            // Native path bypasses Chromium's VideoEncoder entirely
            if (provider === 'native-sender') {
                this.logger.client.info('[CaptureProviderLifecycleOwner] Using NATIVE MediaSoup sender path (bypassing WebCodecs)');
                scope.commit('native-preview-cleanup', () => this._cleanupLocalPreviewForNativeSenderStart());

                const nativeShareSession = {
                    provider: 'native-sender',
                    type,
                    handle: portalSourceSelected || x11MonitorSourceSelected ? null : normalizedHandle,
                    name: name || '',
                    sourceId: sourceId || null,
                    sourceMetadata,
                    captureOptions,
                    resolvedEncoding
                };
                const result = await this.startNativeScreenShare(
                    type,
                    portalSourceSelected || x11MonitorSourceSelected ? null : normalizedHandle,
                    resolvedEncoding,
                    captureOptions,
                    sourceMetadata,
                    startContext,
                    nativeShareSession,
                    scope
                );
                if (result.disposition !== 'applied') return result;
                this._assertShareStartContext(startContext);

                scope.commit('native-session-publication', () => {
                this.currentCaptureProvider = 'native-sender';
                this._setActiveShareSession(nativeShareSession);

                this.isStartingShare = false;

                this._publishLifecycleSnapshot();
                });
                return result;
            }

            throw new Error(`Unsupported screen share provider selected: ${provider}`);
        } catch (e) {
            if (startContext.record.owner.scope.isCancellation(e)) {
                this.logger.client.debug('[CaptureProviderLifecycleOwner] Share start cancelled by stop request; cleaning up start state');
            }
            if (!scope.retired && this._publicationRecord === startContext.record) scope.commit('source-start-failure', () => {
                this._clearShareMediaStream();
                this.isStartingShare = false;
                this.currentCaptureProvider = null;
                this.currentScreenShareEncoding = null;
                this._setActiveShareSession(null);
                startContext.roomClient?.setScreenShareEncodingProfile?.(null);
                this._publishLifecycleSnapshot();
                if (!this._destroyed) this.screenShareModal?.onShareStopped();
            });

            throw e;
        }
        });
    }

    /**
     * Internal method to publish a prepared desktop-capturer stream.
     */
    async shareScreenFromModal(resolvedEncoding, startContext, scope) {
        return scope.run('capture-share-publish', async scope => {
        const shareStream = this._getShareMediaStream();
        if (!shareStream) {
            throw new Error('Cannot start screen share: media stream is not available.');
        }

        this._assertShareStartContext(startContext);
        const roomClient = startContext.roomClient;
        try {
            roomClient.setScreenShareEncodingProfile?.(resolvedEncoding?.transportEncoding || null);
            const enabling = roomClient.enableShare(shareStream, { publicationScope: startContext.record.owner.scope,
                identity: this._publicPublication(startContext.record),
                retirePublication: reason => this.beginStopCapture({ expectedPublication: this._publicPublication(startContext.record), reason }) });
            const ownership = roomClient.screenProducer.captureShareOwnership();
            this._bindPublicationRetirement(startContext.record, roomClient.screenProducer, ownership);
            const enabled = await scope.run('capture-share-enable', () => enabling);
            if (enabled.disposition !== 'applied') {
                if (enabled.disposition === 'failed') throw enabled.failure;
                return enabled;
            }
            this._assertShareStartContext(startContext);
            scope.commit('capture-producer-publication', () => {
            startContext.record.videoProducer = roomClient.screenProducer.shareVideoProducer || null;
            startContext.record.audioProducer = roomClient.screenProducer.shareAudioProducer || null;
            this._refreshPublication(startContext.record);
            this._assertShareStartContext(startContext);
            });
            await this._refreshRoomsAfterShareUpdate(startContext, scope);
            this._assertShareStartContext(startContext);

            scope.commit('capture-share-telemetry', () => {
            this.startTelemetry({
                resolution: `${shareStream?.getVideoTracks()[0]?.getSettings()?.width || 'unknown'}x${shareStream?.getVideoTracks()[0]?.getSettings()?.height || 'unknown'}`,
                fps: resolveTelemetryFps([
                    resolvedEncoding?.captureParams?.fps,
                    resolvedEncoding?.transportEncoding?.maxFramerate
                ]),
                encoderType: 'hardware'
            });
            roomClient.startScreenShareRtpTelemetrySnapshots();
            this.isCurrentlySharing = true;
            this.logger.client.debug('[CaptureProviderLifecycleOwner] Screen share started successfully');
            });
            return enabled;
        } catch (error) { throw error; }
        });
    }

    _showFailedStopError() {
        if (!this._destroyed && this.screenShareModal) {
            this.screenShareModal.showScreenShareError('Screen sharing stopped, but it did not shut down cleanly. You can share again.', 'Screen share stopped');
        }
    }

    notifyModalShareStopped() {
        if (!this._destroyed && this.screenShareModal) {
            this.screenShareModal.onShareStopped();
        }
    }

    _resolveScreenShareEncodingSettings(inputSettings = null, videoSettings = null) {
        const resolver = this._getScreenShareEncodingResolver();
        if (typeof resolver?.resolveScreenShareEncodingSettings !== 'function') {
            throw new Error('[CaptureProviderLifecycleOwner] screen share encoding resolver module is required');
        }
        const featureFlags = this._getScreenShareFeatureFlags();
        const adminPolicyStoreValue = this._getCurrentScreenSharePolicy() || null;
        const featureEnabled = resolver.normalizeFeatureFlag(featureFlags?.encodingPresetsV2, true);

        const isResolvedEnvelope = Boolean(
            inputSettings &&
            typeof inputSettings === 'object' &&
            isResolvedEncodingEnvelopeMode(inputSettings.mode) &&
            inputSettings.captureParams &&
            Number.isFinite(Number(inputSettings.captureParams?.fps)) &&
            Number.isFinite(Number(inputSettings.captureParams?.bitrate)) &&
            Number.isFinite(Number(inputSettings.captureParams?.maxBitrate)) &&
            inputSettings.transportEncoding &&
            Number.isFinite(Number(inputSettings.transportEncoding?.maxBitrate)) &&
            inputSettings.nativeSenderProduceOptions &&
            Number.isFinite(Number(inputSettings.nativeSenderProduceOptions?.maxBitrate))
        );
        if (isResolvedEnvelope) {
            // Envelopes are always re-resolved from their mode/preset/advanced
            // inputs against the CURRENT kernel policy so the cap fetched at
            // share start is the single resolution authority.
            const effectiveVideoSettings = videoSettings ?? inputSettings.videoSettings ?? null;
            const resolved = resolver.resolveScreenShareEncodingSettings({
                featureEnabled: resolver.normalizeFeatureFlag(inputSettings.featureEnabled, featureEnabled),
                mode: inputSettings.mode,
                preset: resolveEncodingPreset(inputSettings, resolver),
                advanced: resolveAdvancedEncodingSettings(inputSettings),
                adminPolicy: adminPolicyStoreValue,
                videoSettings: effectiveVideoSettings
            });
                resolved.videoSettings = effectiveVideoSettings;
            return resolved;
        }

        const mode = inputSettings?.mode === 'advanced'
            ? 'overrides'
            : (inputSettings?.mode || 'preset');
        const preset = resolveEncodingPreset(inputSettings, resolver);
        const advanced = { ...resolveCaptureSource(inputSettings?.advancedSettings ?? inputSettings) };
        delete advanced.mode;
        delete advanced.preset;

        const resolved = resolver.resolveScreenShareEncodingSettings({
            featureEnabled,
            mode,
            preset,
            advanced,
            adminPolicy: adminPolicyStoreValue,
            videoSettings
        });
        resolved.videoSettings = videoSettings || null;
        return resolved;
    }

    _handleProducerKeyframeRequested(event) {
        const producerId = (event?.detail?.producerId ?? '');
        if (!producerId) {
            return;
        }

        const producer = this.nativeScreenProducer;
        if (!producer || producer.producerId !== producerId) {
            // Not our native share (browser-path shares answer RTCP PLI
            // directly; a stale request after share stop is expected flow).
            return;
        }

        this.logger.client.debug('[CaptureProviderLifecycleOwner] Watcher keyframe request bridged to native sender', {
            producerId
        });
        producer.requestKeyframe();
    }

    _handleScreenSharePolicyEvent(event) {
        const rawPolicy = event?.detail && typeof event.detail === 'object' ? event.detail : event;
        const policy = this._normalizeScreenSharePolicy(rawPolicy);
        if (!policy) {
            return;
        }

        this.setScreenSharePolicy(policy);

        if (policy.clamped && policy.warning) {
            if (this._lastPolicyWarningMessage !== policy.warning) {
                this._lastPolicyWarningMessage = policy.warning;
                this.logger.client.warn('[CaptureProviderLifecycleOwner] ' + policy.warning, {
                    effectiveCapBitrateBps: policy.effectiveCapBitrateBps,
                    clampedEncodingCount: policy.encodingCount
                });
                if (this.isCurrentlySharing && this.screenShareModal?.showPolicyWarning) {
                    this.screenShareModal.showPolicyWarning(policy.warning);
                }
            }
            return;
        }

        if (policy.enabled) {
            this.logger.client.debug('[CaptureProviderLifecycleOwner] Active screen share bitrate cap policy detected', {
                effectiveCapBitrateBps: policy.effectiveCapBitrateBps
            });
        }
    }

    _normalizeScreenSharePolicy(policy) {
        if (!policy || typeof policy !== 'object') {
            return null;
        }

        const normalizeFromConfig = this._getScreenShareEncodingResolver()?.normalizeAdminPolicy;
        if (typeof normalizeFromConfig === 'function') {
            return {
                ...policy,
                ...normalizeFromConfig(policy)
            };
        }

        const effectiveCapBitrateBps = Number(policy.effectiveCapBitrateBps);
        const hasCap = Number.isFinite(effectiveCapBitrateBps) && effectiveCapBitrateBps > 0;
        const maxBitrateKbps = hasCap ? Math.round(effectiveCapBitrateBps / 1000) : null;
        const warning = typeof policy.warning === 'string' && policy.warning.trim()
            ? policy.warning.trim()
            : (policy.clamped && maxBitrateKbps
                ? `Screen share bitrate capped at ${maxBitrateKbps} kbps by server policy.`
                : '');

        return {
            ...policy,
            enabled: policy.enabled !== false && hasCap,
            effectiveCapBitrateBps: hasCap ? Math.round(effectiveCapBitrateBps) : null,
            maxBitrateKbps,
            warning,
            clamped: Boolean(policy.clamped),
            encodingCount: Number.isFinite(Number(policy.encodingCount)) ? Math.round(Number(policy.encodingCount)) : 0
        };
    }

    // ============================================================
    // Native MediaSoup Sender Integration
    // ============================================================

    async startNativeScreenShare(
        type,
        handle,
        resolvedEncoding = null,
        captureOptions = {},
        sourceMetadata = null,
        startContext,
        nativeShareSession,
        scope
    ) {
        let producer = null;
        const nativeOwner = scope.child('native-instance', { stop: () => { producer?.stopMedia(); } });
        const retireInstance = reason => nativeOwner.retire(reason);
        scope.commit('native-instance-owner', () => { startContext.record.nativeOwner = nativeOwner; });
        return scope.run('native-share-start', async scope => {
        this._assertNotDestroyed('startNativeScreenShare');
        const effectiveStartContext = startContext;
        this._assertShareStartContext(effectiveStartContext);
        if (!this.isNativeSenderEnabled()) {
            throw new Error('Native screen share is unavailable on this client.');
        }

        const roomClient = effectiveStartContext.roomClient;

        // The single caller passes the envelope already resolved against the
        // freshly fetched admin policy (and carrying real source dimensions);
        // re-resolving here would drop the dimension provenance and revert the
        // topology branch ladder to placeholder preset dims.
        const effectiveEncoding = hasResolvedEncodingEnvelope(resolvedEncoding)
            ? resolvedEncoding
            : this._resolveScreenShareEncodingSettings(resolvedEncoding);
        const linuxTopologyTemporalDefaults = this._applyLinuxTopologyTemporalLayerDefaults(
            effectiveEncoding.captureParams || {},
            effectiveEncoding.nativeSenderProduceOptions || {},
            sourceMetadata
        );
        effectiveEncoding.captureParams = linuxTopologyTemporalDefaults.captureParams;
        effectiveEncoding.nativeSenderProduceOptions = linuxTopologyTemporalDefaults.nativeProduceOptions;
        const captureParams = effectiveEncoding.captureParams || {};
        const nativeProduceOptions = effectiveEncoding.nativeSenderProduceOptions || {};

        this.logger.client.info('[CaptureProviderLifecycleOwner] Starting native screen share path');


        try {
            if (typeof NativeScreenProducer !== 'function') {
                throw new Error('NativeScreenProducer module import did not provide a constructor');
            }

            const socket = effectiveStartContext.socket;
            const sendRequest = roomClient.sendRequest.bind(roomClient);
            const roomId = effectiveStartContext.roomId;
            const mediaRoomId = effectiveStartContext.mediaRoomId;
            const peerId = effectiveStartContext.peerId;
            const mediaEncryptionManager = roomClient.mediaEncryptionManager;
            const mediaTransformController = roomClient.mediaTransformController;
            // Router RTP capabilities are stored in DeviceManager
            const routerRtpCapabilities = roomClient.deviceManager?.routerRtpCapabilities;

            this.logger.client.debug('[CaptureProviderLifecycleOwner] Preparing native screen share session');

            if (!routerRtpCapabilities) {
                throw new Error('Router RTP capabilities not available - ensure room is joined first');
            }

            // Create native screen producer
            producer = new NativeScreenProducer({
                ownerScope: nativeOwner.scope,
                retireInstance,
                retirePublication: reason => this.beginStopCapture({ expectedPublication: effectiveStartContext.record.publication, reason }),
                getCaptureStopReceipt: () => effectiveStartContext.record.nativeStopReceipt,
                registerRemoteResource: effectiveStartContext.authority.registerRemoteResource,
                reportOwnerFailure: createRoomMediaCommandReporter({ mediaEncryptionManager, roomId: mediaRoomId, logger: this.logger, report: failure => {
                    if (!effectiveStartContext.record.startSettled) effectiveStartContext.record.startFailure ??= failure.error;
                    this.getRealtimeSession().reportSessionFailure(effectiveStartContext.authority.sessionIdentity, failure);
                } }),
                captureOperationId: effectiveStartContext.record.operationId,
                requestOwner: effectiveStartContext.authority.sessionIdentity.requestOwner,
                socket,
                sendRequest,
                logger: this.logger,
                electronBridge: this.electronBridge,
                mediaEncryptionManager,
                mediaTransformController,
                captureAudioMode: captureOptions.audioMode,
                screenShareEncodingConfigApi: this._getScreenShareEncodingResolver(),
                normalizeScreenSharePolicy: (policy) => {
                    const resolver = this._getScreenShareEncodingResolver();
                    if (typeof resolver?.normalizeAdminPolicy === 'function') {
                        return resolver.normalizeAdminPolicy(policy);
                    }
                    return null;
                },
                applyScreenSharePolicy: (policy) => {
                    this.setScreenSharePolicy(policy || null);
                    this.dispatchGlobalEvent(new CustomEvent('screen-share-bitrate-policy', {
                        detail: policy
                    }));
                    this.dispatchGlobalEvent(new CustomEvent('screenShareBitratePolicyApplied', {
                        detail: policy
                    }));
                },
                isDetailedScreenShareDiagnosticsEnabled: () => this.isHiddenVideoDiagnosticsEnabled(),
                isAudioProduceSuppressed: () => false
            });
            this.nativeScreenProducer = producer;
            effectiveStartContext.record.nativeProducer = producer;
            this._publicationByNativeInstance.set(producer, effectiveStartContext.record);
            this._bindPublicationRetirement(effectiveStartContext.record, producer);
            producer.on('encryptionContextUpdated', () => {
                if (this._publicationRecord !== effectiveStartContext.record
                    || effectiveStartContext.record.retirement
                    || !this._isCurrentNativeProducer(producer)) return;
                this._publishLifecycleSnapshot();
            });

            // Set up event handlers
            producer.on('enabled', () => {
                try {
                    this._assertShareStartContext(effectiveStartContext);
                } catch (error) {
                    if (effectiveStartContext.record.owner.scope.isCancellation(error)) return;
                    throw error;
                }
                if (!this._isCurrentNativeProducer(producer)) {
                    return;
                }
                this.logger.client.info('[CaptureProviderLifecycleOwner] Native screen share enabled');
                this.isCurrentlySharing = true;
                this._publishLifecycleSnapshot();
            });

            producer.on('disabled', () => {
                if (this._isCurrentNativeProducer(producer)) {
                    this.logger.client.info('[CaptureProviderLifecycleOwner] Native screen share disabled');
                    this.isCurrentlySharing = false;
                    this._publishLifecycleSnapshot();
                } else {
                    this.logger.client.debug('[CaptureProviderLifecycleOwner] Stale native screen producer disabled');
                }
            });

            producer.on('producerCreated', () => {
                try {
                    this._assertShareStartContext(effectiveStartContext);
                } catch (error) {
                    if (effectiveStartContext.record.owner.scope.isCancellation(error)) return;
                    throw error;
                }
                if (!this._isCurrentNativeProducer(producer)) {
                    return;
                }
                this.logger.client.info('[CaptureProviderLifecycleOwner] Native producer created');
                this._publishLifecycleSnapshot();
                this.startTelemetry({
                    resolution: 'native',
                    fps: resolveTelemetryFps([captureParams.fps, nativeProduceOptions.maxFramerate]),
                    encoderType: 'native-hardware'
                });
            });

            const startRequest = this._buildNativeCaptureStartRequest(
                type,
                handle,
                captureParams,
                captureOptions,
                sourceMetadata
            );
            const prepared = await scope.run('native-prepare', () => producer.prepare({
                roomId,
                mediaRoomId,
                peerId,
                routerRtpCapabilities,
                videoEncodingOptions: nativeProduceOptions
            }));
            if (effectiveStartContext.record.startFailure) throw effectiveStartContext.record.startFailure;
            if (prepared.disposition !== 'applied') return prepared;
            this._assertShareStartContext(effectiveStartContext);

            if (!this._isCurrentNativeProducer(producer)) {
                this._assertShareStartContext(effectiveStartContext);
            }
            if (this._getRuntimePlatform() === 'win32') {
                const registered = await scope.run('native-video-register', () => producer.registerVideoProducer());
                if (effectiveStartContext.record.startFailure) throw effectiveStartContext.record.startFailure;
                if (registered.disposition !== 'applied') return registered;
                this._assertShareStartContext(effectiveStartContext);
            }

            if (!this._isCurrentNativeProducer(producer)) {
                this._assertShareStartContext(effectiveStartContext);
            }

            this.logger.client.info('[CaptureProviderLifecycleOwner] Starting integrated capture in sender process');
            scope.commit('native-capture-requested', () => { effectiveStartContext.record.captureRequested = true; });
            const captureStarted = await scope.wait('native-capture-start', () => this.electronBridge.nativeSender.startCapture({
                operationId: effectiveStartContext.record.operationId,
                captureRequest: startRequest
            }), () => this._beginNativeStop(effectiveStartContext.record).completion);
            if (captureStarted?.started !== true || captureStarted.operationId !== effectiveStartContext.record.operationId
                || typeof captureStarted.attemptId !== 'string' || !captureStarted.attemptId) {
                throw new Error('Native capture start returned invalid publication authority');
            }
            scope.commit('native-capture-authority', () => {
            effectiveStartContext.record.nativeCaptureAttemptId = captureStarted.attemptId;
            producer.bindCaptureStart({ operationId: captureStarted.operationId, attemptId: captureStarted.attemptId,
                sourceIdentity: String(startRequest.source.handle) });
            this._publishLifecycleSnapshot();
            });
            this._assertShareStartContext(effectiveStartContext);

            this._assertShareStartContext(effectiveStartContext);


            if (this._getRuntimePlatform() === 'linux') {
                const captureStats = readLinuxCaptureEncoderRequirement(captureParams) === 'hardware'
                    ? await this._waitForLinuxHardwareSimulcastFpsCaptureStats(scope)
                    : await this._readNativeSenderCaptureStats(scope);
                this._assertShareStartContext(effectiveStartContext);
                const clampedNativeProduceOptions = buildLinuxHardwareSimulcastFpsProduceOptions(
                    nativeProduceOptions,
                    captureStats
                );
                if (
                    readLinuxCaptureEncoderRequirement(captureParams) === 'hardware' &&
                    clampedNativeProduceOptions === nativeProduceOptions
                ) {
                    throw new Error('Linux hardware simulcast FPS capture stats did not produce clamped RTP encodings');
                }
                if (clampedNativeProduceOptions !== nativeProduceOptions) {
                    scope.commit('native-capture-encoding', () => {
                    producer.updateVideoEncodingOptions(clampedNativeProduceOptions);
                    effectiveEncoding.nativeSenderProduceOptions = clampedNativeProduceOptions;
                    });
                }
            }

            const producingStarted = await scope.run('native-producing-start', () => producer.startProducing());
            if (effectiveStartContext.record.startFailure) throw effectiveStartContext.record.startFailure;
            if (producingStarted.disposition !== 'applied') return producingStarted;
            this._assertShareStartContext(effectiveStartContext);

            const producerStartState = await scope.run('native-producing-start-state', () => producer.getProducerStartState());
            const producerGeneration = producerStartState.producerGeneration;
            if (!Number.isSafeInteger(producerGeneration) || producerGeneration < 1) {
                throw new Error('Native producer generation discovery failed');
            }
            scope.commit('native-generation-publication', () => {
            this._activeNativeProducerGeneration = producerGeneration;
            effectiveStartContext.record.nativeProducerGeneration = producerGeneration;
            const sealedGeneration = this._lastSealedNativeProducerStats?.video?.producerGeneration;
            if (Number.isSafeInteger(sealedGeneration) && producerGeneration > sealedGeneration) {
                this._lastSealedNativeProducerStats = null;
            }
            });

            this._assertShareStartContext(effectiveStartContext);
            this.logger.client.info('[CaptureProviderLifecycleOwner] Native screen share started successfully with integrated capture');
            return producingStarted;

        } catch (error) {
            throw error;
        }
        });
    }

    stopNativeScreenShare(options = {}) {
        this._assertNotDestroyed('stopNativeScreenShare');
        return this.stopCapture(options);
    }

    _stopNativeScreenShare(producer = this.nativeScreenProducer) {
        const record = this._publicationByNativeInstance.get(producer);
        if (!record) return Promise.resolve(mediaResult('already-retired', 'native-publication-absent'));
        return this.beginStopCapture({ expectedPublication: record.publication, reason: 'native-stop' }).completion;
    }

    getLastSealedNativeProducerStats(request) {
        const snapshot = this._lastSealedNativeProducerStats;
        if (!snapshot) {
            return null;
        }
        const nativeSender = this.electronBridge?.nativeSender;
        if (typeof nativeSender?.normalizeStatsRequest !== 'function') {
            throw new Error('Native sender stats request validator is unavailable');
        }
        const normalizedRequest = arguments.length > 0
            ? nativeSender.normalizeStatsRequest(request)
            : nativeSender.normalizeStatsRequest();
        const result = structuredClone(snapshot);
        const journal = result.video.rateControlJournal;
        if (normalizedRequest === undefined) {
            journal.requestedProducerGeneration = null;
            journal.requestedRateControlCursor = null;
            journal.cursorGenerationMatches = false;
            journal.events = [];
            return result;
        }
        if (normalizedRequest.producerGeneration !== result.video.producerGeneration) {
            journal.requestedProducerGeneration = normalizedRequest.producerGeneration;
            journal.requestedRateControlCursor = normalizedRequest.rateControlCursor;
            journal.cursorGenerationMatches = false;
            journal.events = [];
            return result;
        }
        const rateControlCursor = normalizedRequest.rateControlCursor;
        if (
            !Number.isSafeInteger(journal.retiredThroughSequence) ||
            rateControlCursor < journal.retiredThroughSequence ||
            rateControlCursor > journal.latestSequence
        ) {
            throw new Error('Sealed native producer stats cursor is outside retained journal coverage');
        }
        journal.requestedProducerGeneration = normalizedRequest.producerGeneration;
        journal.requestedRateControlCursor = rateControlCursor;
        journal.cursorGenerationMatches = true;
        journal.events = journal.events.filter((event) => event.sequence > rateControlCursor);
        journal.retiredThroughSequence = rateControlCursor;
        journal.oldestSequence = journal.events[0]?.sequence ?? journal.latestSequence + 1;
        return result;
    }

    /**
     * Final teardown: fences in-flight share starts, releases media resources
     * via the canonical stop path, and removes every construction listener.
     */
    async destroy() {
        if (this._destroyed) return this._destroyPromise;
        this._destroyed = true;
        this.screenShareModal = null;
        const stop = this._stopCapture({ reason: 'destroy' });
        this._destroyPromise = (async () => {
            const errors = [];
            try { await stop; } catch (error) { errors.push(error); }
            for (const cleanup of this._captureFailureCleanupFunctions) {
                try { cleanup(); } catch (error) { errors.push(error); }
            }
            this._captureFailureCleanupFunctions = [];
            for (const record of this._retainedRetirements.values()) {
                const cleanup = record.unsubscribeProducerRetirement;
                record.unsubscribeProducerRetirement = null;
                try { cleanup?.(); } catch (error) { errors.push(error); }
            }
            for (const [event, listener] of [
                ['screen-share-bitrate-policy', this._handleScreenSharePolicyEvent],
                ['screenShareBitratePolicyApplied', this._handleScreenSharePolicyEvent],
                ['producer-keyframe-requested', this._handleProducerKeyframeRequested]
            ]) {
                try { this.removeGlobalEventListener(event, listener); } catch (error) { errors.push(error); }
            }
            this._publishLifecycleSnapshot();
            this._lifecycleListeners.clear();
            if (errors.length === 1) throw errors[0];
            if (errors.length > 1) {
                const error = new AggregateError(errors, 'Capture owner destruction failed');
                error.retirementReceipt = errors.find(value => value?.retirementReceipt)?.retirementReceipt;
                throw error;
            }
        })();
        return this._destroyPromise;
    }
}

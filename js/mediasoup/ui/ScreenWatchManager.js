import { claimOwnerFailureReport } from '../../client-v2/shared/createOwnerScope.js';
import { mediaResult } from '../voiceOwnerResults.js';
import { isWatchRetirementReason, watchRetirementCleanup } from '../shared/watchRetirementReasons.js';
import { mediaRefusalMessage } from '../../../shared/mediaOperationRefusalContract.mjs';
import { EventEmitter } from '../core/EventEmitter.js';
import { WATCH_CLEANUP_FAILED_CODE } from '../../../shared/ghostConsumerDtoContract.mjs';

function hasPendingBackendWithdrawal(session) {
    return session.backendSession?.stopObligation?.state === 'pending' || session.backendSession?.remoteConsumerRefusals?.size > 0;
}

const SOURCE_HANDLE_READY_TIMEOUT_MS = 20000;

function normalizeString(value) {
    const normalized = (value ?? '');
    return normalized || null;
}

function firstNonEmptyString(values, defaultValue = null) {
    for (const value of values) {
        const normalized = normalizeString(value);
        if (normalized) {
            return normalized;
        }
    }

    return defaultValue;
}

function normalizeDiagnosticError(error) {
    return {
        name: error?.name || 'Error',
        message: error?.message || String(error),
        code: error?.code || null
    };
}
function freezeLifecycleValue(value) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
    for (const child of Object.values(value)) freezeLifecycleValue(child);
    return Object.freeze(value);
}
function cloneLifecycleValue(value) {
    if (Array.isArray(value)) return value.map(cloneLifecycleValue);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, cloneLifecycleValue(child)]));
}



function requireRequestedVideoLayers(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('requestedVideoLayers must be an object');
    }
    const keys = Object.keys(value).sort();
    if (keys.length !== 2 || keys[0] !== 'spatialLayer' || keys[1] !== 'temporalLayer') {
        throw new Error('requestedVideoLayers must contain exactly spatialLayer and temporalLayer');
    }
    if (!Number.isSafeInteger(value.spatialLayer) || value.spatialLayer < 0 || value.spatialLayer > 2) {
        throw new Error('requestedVideoLayers.spatialLayer must be 0, 1, or 2');
    }
    if (!Number.isSafeInteger(value.temporalLayer) || value.temporalLayer < 0 || value.temporalLayer > 2) {
        throw new Error('requestedVideoLayers.temporalLayer must be 0, 1, or 2');
    }
    return Object.freeze({
        spatialLayer: value.spatialLayer,
        temporalLayer: value.temporalLayer
    });
}

export class ScreenWatchManager extends EventEmitter {
    constructor(dependencies = {}, nowMonoMs = () => performance.now()) {
        super();

        const requiredFunctions = [
            'getCurrentRoomId',
            'getConnectionGeneration',
            'captureConnectionLease',
            'createRemoteStreamElement',
            'getMultiRoomManager',
            'createCustomEvent',
            'dispatchGlobalEvent'
        ];

        for (const dependencyName of requiredFunctions) {
            if (typeof dependencies[dependencyName] !== 'function') {
                throw new Error(`ScreenWatchManager requires function dependency: ${dependencyName}`);
            }
        }

        if (!dependencies.renderer) {
            throw new Error('ScreenWatchManager requires renderer');
        }

        this._nowMonoMs = nowMonoMs;
        this.logger = dependencies.logger || console;
        this.getCurrentRoomId = dependencies.getCurrentRoomId;
        this.getConnectionGeneration = dependencies.getConnectionGeneration;
        this.captureConnectionLease = dependencies.captureConnectionLease;
        this.createRemoteStreamElement = dependencies.createRemoteStreamElement;
        this.renderer = dependencies.renderer;
        this.getMultiRoomManager = dependencies.getMultiRoomManager;
        this.createCustomEvent = dependencies.createCustomEvent;
        this.dispatchGlobalEvent = dependencies.dispatchGlobalEvent;
        this._sessions = new Map();
        this._watchAdmissionTail = Promise.resolve();
        this._pendingWatchAdmissions = new Map();
        this._watchAdmissionRecords = new Set();
        this._waitingWatchAdmissions = new Set();
        this._watchCollection = null;
        this._watchRetirements = new WeakMap();
        this._retiringWatches = new Set();
        this._presentationOwners = new WeakMap();
        this._renderingModeTail = Promise.resolve();
        this._toastTimer = null;
        this._watchStartupGeneration = 0;
        this._watchDiagnostics = {
            source: 'ScreenWatchManager.watchStartup',
            eventCount: 0,
            startCount: 0,
            successCount: 0,
            errorCount: 0,
            staleProducerGoneCount: 0,
            abortedMidConnectCount: 0,
            releasedQuarantines: [],
            releasedQuarantineCount: 0,
            lastEvent: null,
            recentEvents: []
        };
        this._recoveryDiagnostics = {
            sequence: 0,
            restartCount: 0,
            events: []
        };
        this._lifecycleRevision = 0;
        this._lifecycleSnapshot = null;
        this._lifecycleSignature = null;
        this._lifecycleListeners = new Set();
        this._lastLifecycleTerminal = null;
    }

    get activeSessions() {
        return this._sessions;
    }

    isWatching(producerId) {
        return this._sessions.has(producerId);
    }
    _buildLifecycleSnapshot() {
        const projectOperation = (record, queueIndex) => ({
            operationId: record.operationId,
            kind: record.kind,
            producerId: record.producerId,
            roomId: record.roomId,
            connectionGeneration: record.connectionGeneration,
            startupGeneration: record.startupGeneration,
            stage: queueIndex === null ? 'waiting-retirement' : record.startedAtMonoMs === null ? 'accepted' : 'running',
            queueIndex,
            acceptedAtMonoMs: record.acceptedAtMonoMs,
            startedAtMonoMs: record.startedAtMonoMs,
            retirementReason: record.reason
        });
        const pendingOperations = [...this._watchAdmissionRecords].map(projectOperation);
        const waitingOperations = [...this._waitingWatchAdmissions].map(record => projectOperation(record, null));
        const retirements = [...this._retiringWatches].map(session => ({
            producerId: session.producerId,
            roomId: session.roomId,
            connectionGeneration: session.connectionGeneration,
            startupGeneration: session.startupGeneration,
            watchSessionGeneration: session.backendSession?.watchSessionGeneration ?? null,
            reason: session.retirementReason,
            disposition: session.lateRetirementFailure || session.retirementOutcome?.bodyFailures.length ? 'disposal-failed' : session.retirementOutcome?.disposition ?? 'pending',
            pendingAcquisitionCount: session.watchScope.snapshot().pendingAcquisitions.length
        }));
        const sessions = [...this._sessions.values()]
            .map(session => ({
                producerId: session.producerId,
                roomId: session.roomId,
                mediaRoomId: session.mediaRoomId,
                connectionGeneration: session.connectionGeneration,
                startupGeneration: session.startupGeneration,
                watchSessionGeneration: session.backendSession?.watchSessionGeneration ?? null,
                phase: session.state,
                attached: session.attached === true,
                presentationStalled: session.presentationStalled ?? null,
                receipt: cloneLifecycleValue(session.receipt)
            }))
            .sort((left, right) => left.producerId.localeCompare(right.producerId));
        return freezeLifecycleValue({
            version: 1,
            ownerRevision: this._lifecycleRevision,
            pendingOperations,
            waitingOperations,
            retirements,
            sessions,
            lastTerminal: cloneLifecycleValue(this._lastLifecycleTerminal)
        });
    }

    getLifecycleSnapshot() {
        if (this._retiringWatches.size > 0) this._publishLifecycle();
        if (!this._lifecycleSnapshot) this._lifecycleSnapshot = this._buildLifecycleSnapshot();
        const sampledAtMonoMs = this._nowMonoMs();
        const pendingOperations = this._lifecycleSnapshot.pendingOperations.map(record => ({
            ...record, ageMs: sampledAtMonoMs - record.acceptedAtMonoMs
        }));
        const waitingOperations = this._lifecycleSnapshot.waitingOperations.map(record => ({
            ...record, ageMs: sampledAtMonoMs - record.acceptedAtMonoMs
        }));
        const head = pendingOperations[0];
        return freezeLifecycleValue({ ...this._lifecycleSnapshot, pendingOperations, waitingOperations, queue: {
            depth: pendingOperations.length, headOperationId: head?.operationId ?? null,
            headAgeMs: head?.ageMs ?? null, sampledAtMonoMs
        } });
    }

    subscribeLifecycle(listener) {
        if (typeof listener !== 'function') throw new TypeError('Screen watch lifecycle listener is required');
        this._lifecycleListeners.add(listener);
        listener(this.getLifecycleSnapshot());
        return () => this._lifecycleListeners.delete(listener);
    }

    _publishLifecycle() {
        for (const session of this._retiringWatches) {
            if (session.retirementOutcome?.disposition === 'disposal-pending' && !session.lateRetirementFailure && !session.retirementOutcome.bodyFailures.length
                && !hasPendingBackendWithdrawal(session) && session.watchScope.snapshot().pendingAcquisitions.length === 0) this._retiringWatches.delete(session);
        }
        const candidate = this._buildLifecycleSnapshot();
        const signature = JSON.stringify({ ...candidate, ownerRevision: 0 });
        if (signature === this._lifecycleSignature) return;
        this._lifecycleSignature = signature;
        this._lifecycleRevision += 1;
        this._lifecycleSnapshot = freezeLifecycleValue({ ...candidate, ownerRevision: this._lifecycleRevision });
        for (const listener of this._lifecycleListeners) listener(this.getLifecycleSnapshot());
    }

    _recordLifecycleTerminal(record, receipt, error = null) {
        this._lastLifecycleTerminal = freezeLifecycleValue({
            operation: 'watch',
            producerId: record.producerId,
            connectionGeneration: record.connectionGeneration,
            startupGeneration: record.startupGeneration,
            status: error ? 'failed' : receipt.status,
            reason: error?.code || null,
            receipt: receipt ?? null
        });
    }


    _recordWatchDiagnostic(stage, details = {}) {
        const event = {
            sequence: this._watchDiagnostics.eventCount + 1,
            capturedAt: new Date().toISOString(),
            stage,
            ...details
        };
        const recentEvents = this._watchDiagnostics.recentEvents.concat(event).slice(-60);
        this._watchDiagnostics = {
            ...this._watchDiagnostics,
            eventCount: event.sequence,
            lastEvent: event,
            recentEvents
        };
        this.logger?.client?.debug?.('[ScreenWatchManager] watch diagnostic', event);
    }

    _recordWatchError(stage, error, details = {}) {
        this._recordWatchDiagnostic(stage, {
            ...details,
            error: normalizeDiagnosticError(error)
        });
    }

    _recordRecoveryDiagnostic(type, details = {}) {
        const eventIdentity = this.renderer.getDiagnosticEventIdentity?.(details.producerId || '') || {};
        const event = {
            sequence: this._recoveryDiagnostics.sequence + 1,
            capturedAt: new Date().toISOString(),
            epochMs: Date.now(),
            monoMs: performance.now(),
            type,
            ...eventIdentity,
            ...details
        };
        this._recoveryDiagnostics.sequence = event.sequence;
        if (type === 'restart-watch-completion') {
            this._recoveryDiagnostics.restartCount += 1;
        }
        this._recoveryDiagnostics.events = this._recoveryDiagnostics.events.concat(event).slice(-120);
        return event;
    }

    _describeSession(session) {
        if (!session) {
            return null;
        }
        return {
            producerId: session.producerId,
            roomId: session.roomId,
            state: session.state || null,
            startupGeneration: session.startupGeneration || null,
            attached: session.attached === true,
            hasHandle: Boolean(session.handle),
            handleClosed: session.handle?.closed === true,
            hasHandleBinding: Boolean(session.handleBinding),
            hasVideoTrack: Boolean(session.latestTracks?.videoTrack),
            hasAudioTrack: Boolean(session.latestTracks?.audioTrack),
            lifecycleState: session.lifecycleState?.state || null,
            requestedVideoLayers: session.requestedVideoLayers || null,
            wrapperConnected: session.wrapper?.isConnected === true,
            videoElementConnected: session.videoElement?.isConnected === true
        };
    }

    _isWatchStartupCurrent(session) {
        return Boolean(session && this._sessions.get(session.producerId) === session && !session.watchScope.retired);
    }

    _reportOwnerFailures(session, outcome) {
        for (const failure of [...outcome.disposerFailures, ...outcome.bodyFailures]) {
            const claimed = claimOwnerFailureReport(failure);
            const original = claimOwnerFailureReport(failure.error);
            if (!claimed || !original) continue;
            this._recordWatchError('watch-owner-failed', failure.error, { producerId: session.producerId, stage: failure.stage });
            this.logger?.client?.error?.('[ScreenWatchManager] Watch owner failed', failure.error);
        }
    }

    _ensureWatchCollection() {
        const connectionGeneration = this.getConnectionGeneration();
        if (!Number.isSafeInteger(connectionGeneration)) throw new Error('Watch requires a connection owner');
        const previous = this._watchCollection;
        if (previous?.connectionGeneration === connectionGeneration && !previous.scope.retired) return previous;
        if (previous && !previous.scope.retired) this._observeCollectionRetirement(previous, 'connection-retired').catch(error => {
            this._recordWatchError('previous-collection-retirement-failed', error);
        });
        const connectionLease = this.captureConnectionLease(connectionGeneration);
        const owner = connectionLease.child('screen-watches', {
            stop: () => {
                for (const session of this._sessions.values()) {
                    if (session.modeTransitionIntent?.disposition === 'failed' && session.modeTransitionIntent.collectionScope === owner.scope) {
                        session.modeTransitionIntent.disposition = connectionLease.retired ? 'disconnected' : 'stopped';
                        this._finalizeStoppedWatchSession(session.producerId, session, session.retirementReason);
                    }
                }
            },
            onLateDisposal: ({ acquisition, failure }) => {
                if (failure) {
                    for (const session of this._retiringWatches) {
                        if (session.retirementOutcome?.pendingAcquisitions.includes(acquisition)) session.lateRetirementFailure = failure;
                    }
                }
                const claimed = failure && claimOwnerFailureReport(failure);
                const original = failure && claimOwnerFailureReport(failure.error);
                if (claimed && original) {
                    this._recordWatchError('watch-late-disposal-failed', failure.error, { stage: acquisition.stage });
                    this.logger?.client?.error?.('[ScreenWatchManager] Late watch disposal failed', failure.error);
                }
                this._publishLifecycle();
            }
        });
        const collection = { connectionGeneration, connectionLease, scope: owner.scope, retire: owner.retire };
        this._watchCollection = collection;
        return collection;
    }

    _observeCollectionRetirement(collection, reason) {
        return collection.retire(reason).then(outcome => {
            this._reportOwnerFailures({ producerId: null }, outcome);
            if ((outcome.disposerFailures.length || outcome.bodyFailures.length)) {
                const error = new AggregateError([...outcome.disposerFailures, ...outcome.bodyFailures].map(failure => failure.error), 'Watch collection retirement failed');
                claimOwnerFailureReport(error);
                throw error;
            }
            return outcome;
        });
    }

    _acceptWatchIntent(params, collection, { predecessor = null, kind = 'watch', expectedPresentationMode = null, recoveryEpisode = null, modeTransitionIntent = null } = {}) {
        const session = {
            ...params, connectionLease: collection.connectionLease, connectionGeneration: collection.connectionGeneration,
            startupGeneration: ++this._watchStartupGeneration, state: 'starting', retirementReason: null,
            retirementOutcome: null, retirementFailure: null, stopPromise: null, receipt: null, backendSession: null,
            backendOwner: this.getMultiRoomManager(), wrapper: null, videoElement: null,
            handle: null, handleBinding: null, attached: false,
            latestTracks: { videoTrack: null, audioTrack: null }, lifecycleState: null, presentationStalled: null,
            recoveryEpisode: recoveryEpisode ?? { stableSinceMonoMs: null, lastObservationMonoMs: null },
            expectedPresentationMode, modeTransitionIntent
        };
        if (modeTransitionIntent) modeTransitionIntent.collectionScope = collection.scope;
        const watch = collection.scope.child(`watch-${session.producerId}-${session.startupGeneration}`, {
            stop: reason => {
                session.state = 'stopping';
                session.retirementReason = session.connectionLease.retired ? 'connection-retired'
                    : isWatchRetirementReason(reason) ? reason : 'watch-replaced';
                session.admissionRecord.reason = session.retirementReason;
                if (session.admissionRecord.startedAtMonoMs === null) this._watchAdmissionRecords.delete(session.admissionRecord);
                this._waitingWatchAdmissions.delete(session.admissionRecord);
                this._publishLifecycle();
                queueMicrotask(() => this._observeStoppedWatch(session));
            }
        });
        session.watchScope = watch.scope;
        this._watchRetirements.set(session, watch.retire);
        session.admissionScope = watch.scope.child('admission').scope;
        const record = {
            producerId: session.producerId, roomId: session.roomId, connectionGeneration: session.connectionGeneration,
            startupGeneration: session.startupGeneration, kind, reason: null,
            operationId: crypto.randomUUID(), acceptedAtMonoMs: this._nowMonoMs(), startedAtMonoMs: null
        };
        session.admissionRecord = record;
        this._sessions.set(session.producerId, session);
        if (predecessor) {
            this._waitingWatchAdmissions.add(record);
            session.startupOperation = session.admissionScope.run('predecessor-retirement', () => predecessor).then(() => {
                let startup;
                session.admissionScope.commit('predecessor-retired', () => {
                    this._waitingWatchAdmissions.delete(record);
                    this._publishLifecycle();
                    startup = this._serializeWatchAdmission(session);
                });
                return startup;
            });
        } else session.startupOperation = this._serializeWatchAdmission(session);
        session.completionPromise = this._completeWatchAdmission(session, session.startupOperation);
        this._publishLifecycle();
        return session;
    }

    async _completeWatchAdmission(session, startup) {
        try {
            const receipt = await this._completeWatchPresentation(session, startup);
            this._recordLifecycleTerminal(session.admissionRecord, receipt);
            return receipt;
        } catch (error) {
            this._recordLifecycleTerminal(session.admissionRecord, null, error);
            throw error;
        } finally {
            this._waitingWatchAdmissions.delete(session.admissionRecord);
            this._watchAdmissionRecords.delete(session.admissionRecord);
            this._publishLifecycle();
        }
    }

    _serializeWatchAdmission(session) {
        const record = session.admissionRecord;
        session.admissionScope.commit('watch-admission-accepted', () => {
            this._watchAdmissionRecords.add(record);
            this._publishLifecycle();
        });
        const previous = this._watchAdmissionTail;
        const admission = session.admissionScope.run('watch-admission', async operation => {
            await operation.run('admission-turn', () => previous);
            let presentationStartup;
            operation.commit('watch-admission-started', () => {
                record.startedAtMonoMs = this._nowMonoMs();
                this._publishLifecycle();
                presentationStartup = this._watchScreenShare(session, operation);
            });
            return presentationStartup;
        });
        const body = Promise.allSettled([admission]);
        const tail = Promise.allSettled([previous, body]);
        this._watchAdmissionTail = tail;
        return this._settleWatchAdmission(session, admission);
    }

    async _settleWatchAdmission(session, admission) {
        try { return await admission; }
        finally {
            this._watchAdmissionRecords.delete(session.admissionRecord);
            this._publishLifecycle();
        }
    }

    _queuedCancellation(session) {
        return Object.freeze({ version: 1, requestId: null, connectionGeneration: session.connectionGeneration,
            status: 'cancelled', result: null, retirement: Object.freeze({
                startupGeneration: session.startupGeneration, reason: session.retirementReason,
                cleanup: watchRetirementCleanup(session.retirementOutcome.disposition)
            }) });
    }

    watchScreenShare(params = {}) {
        const collection = this._ensureWatchCollection();
        const roomId = firstNonEmptyString([params.roomId, this.getCurrentRoomId()]);
        const producerId = normalizeString(params.producerId);
        if (!producerId || !roomId) throw new Error('watchScreenShare requires producerId and room context');
        const normalized = { roomId, producerId, mediaRoomId: firstNonEmptyString([params.mediaRoomId, roomId]),
            roomName: firstNonEmptyString([params.roomName, roomId], ''), peerDisplayName: params.peerDisplayName || 'Unknown User',
            requestedVideoLayers: params.requestedVideoLayers == null ? null : requireRequestedVideoLayers(params.requestedVideoLayers) };
        const key = JSON.stringify([collection.connectionGeneration, ...Object.values(normalized)]);
        const pending = this._pendingWatchAdmissions.get(key);
        if (pending && !pending.watchScope.retired) return pending.completionPromise;
        const existing = this._sessions.get(producerId);
        if (existing && !existing.watchScope.retired && existing.connectionGeneration === collection.connectionGeneration) return existing.completionPromise;
        const quarantined = [...this._retiringWatches].find(session => session.producerId === producerId && session.retirementFailure);
        if (quarantined) return Promise.reject(this._watchCleanupQuarantine(quarantined, quarantined.retirementFailure));
        if (existing) {
            if (existing.modeTransitionIntent) existing.modeTransitionIntent.disposition = 'replaced';
            this._retireWatch(existing, 'connection-retired');
        }
        const predecessor = this._watchRetirementPrerequisite(producerId);
        const session = this._acceptWatchIntent(normalized, collection, { predecessor });
        this._pendingWatchAdmissions.set(key, session);
        const clear = () => {
            if (this._pendingWatchAdmissions.get(key) === session) this._pendingWatchAdmissions.delete(key);
        };
        session.completionPromise.then(clear, clear);
        return session.completionPromise;
    }

    retireConnectionWatches({ connectionGeneration, reason = 'connection-retired' }) {
        const collection = this._watchCollection;
        const retirement = collection?.connectionGeneration === connectionGeneration
            ? this._observeCollectionRetirement(collection, reason) : Promise.resolve();
        return Promise.allSettled([retirement]).then(async ([local]) => {
            const [backend] = await Promise.allSettled([this.getMultiRoomManager().retireConnectionWatches({ connectionGeneration })]);
            this._releaseConnectionQuarantine(connectionGeneration);
            this._publishLifecycle();
            const errors = [local, backend].filter(result => result.status === 'rejected').map(result => result.reason);
            if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'Connection watch retirement failed');
            return Object.freeze({ local: 'complete' });
        });
    }

    _watchScreenShare(session, operation) {
        operation.commit('watch-presentation-allocated', () => {
            const { producerId } = session;
            const videoElement = this.createRemoteStreamElement(`${session.peerDisplayName}'s Screen Share`, producerId);
            const wrapper = videoElement?.closest?.('.remote-item');
            if (!videoElement || !wrapper) throw new Error('Failed to create remote stream wrapper for screen watch');
            session.videoElement = videoElement;
            session.wrapper = wrapper;
            const presentation = session.watchScope.child('presentation', {
                stop: () => {
                    presentationState.quiescence = this.renderer.cleanup(producerId);
                }
            });
            const presentationState = { scope: presentation.scope, binding: null, quiescence: null };
            this._presentationOwners.set(session, presentationState);
            session.presentationScope = presentation.scope;
            presentation.scope.adopt('wrapper', wrapper, resource => resource.remove());
            presentation.scope.adopt('renderer-quiescence', session, () => presentationState.quiescence);
            const onCleanupFailed = event => {
                if (event.backendSession !== session.backendSession) return;
                this._recordWatchError('watch-lifecycle-cleanup-failed', event.error, { producerId, reason: event.reason });
            };
            const onRetiring = event => {
                if (event.backendSession !== session.backendSession) return;
                const startupOutcome = event.backendSession.startupOutcome;
                if (startupOutcome?.status === 'rejected' && !event.backendSession.backend.isCancellation(startupOutcome.reason)
                    && !session.connectionLease.isCancellation(startupOutcome.reason) && session.modeTransitionIntent?.disposition === 'pending') {
                    session.modeTransitionIntent.disposition = 'failed';
                }
                this._observeStoppedWatch(session, event.reason);
            };
            session.backendOwner.on('watchCleanupFailed', onCleanupFailed);
            presentation.scope.adopt('cleanup-listener', onCleanupFailed, listener => session.backendOwner.off('watchCleanupFailed', listener));
            session.backendOwner.on('watchRetiring', onRetiring);
            presentation.scope.adopt('retirement-listener', onRetiring, listener => session.backendOwner.off('watchRetiring', listener));
            const onAudioRefused = event => {
                if (event.backendSession !== session.backendSession) return;
                presentation.scope.commit('watch-audio-feedback', () => {
                    session.audioFeedback?.remove();
                    const feedback = session.wrapper.ownerDocument.createElement('p');
                    feedback.className = 'screen-watch-audio-feedback';
                    feedback.setAttribute('role', 'status');
                    feedback.textContent = mediaRefusalMessage(event.refusal);
                    session.wrapper.appendChild(feedback);
                    session.audioFeedback = feedback;
                    presentation.scope.adopt('audio-feedback', feedback, element => element.remove());
                });
            };
            session.backendOwner.on('watchAudioRefused', onAudioRefused);
            presentation.scope.adopt('audio-refusal-listener', onAudioRefused, listener => session.backendOwner.off('watchAudioRefused', listener));
            let resolveLayerReady;
            session.layerReady = new Promise(resolve => { resolveLayerReady = resolve; });
            const onLayerChanged = event => {
                if (event.producerId !== producerId || presentation.scope.retired || event.currentLayers === null) return;
                const contract = { availableLayers: event.availableLayers, currentLayers: event.currentLayers, consumerId: event.consumerId };
                this.renderer.resolveSelectedRate(contract);
                presentation.scope.commit('confirmed-layer-changed', () => {
                    session.layerContract = structuredClone(contract);
                    resolveLayerReady();
                    if (session.attached) {
                        const ready = this.renderer.updateLayerContract(producerId, contract);
                        session.presentationReady = Promise.resolve(ready);
                        this._observePresentationReady(session, session.handle, session.latestTracks, session.presentationReady);
                    } else if (session.handle) {
                        this._onTracksChanged(producerId, session.handle, session.latestTracks);
                    }
                });
            };
            session.backendOwner.on('screenViewLayersChanged', onLayerChanged);
            presentation.scope.adopt('layer-authority-listener', onLayerChanged, listener => session.backendOwner.off('screenViewLayersChanged', listener));
            this.renderer.setVisualState(producerId, 'loading', 'Connecting...');
            this._watchDiagnostics.startCount += 1;
            this._recordWatchDiagnostic('watch-session-created', { producerId, roomId: session.roomId, session: this._describeSession(session) });
            this._publishLifecycle();
        });
        return session.presentationScope.run('watch-presentation', operation => this._startWatchPresentation(session, operation)).catch(error => {
            if (session.presentationScope.isCancellation(error)) return mediaResult('cancelled', 'presentation-retired');
            throw error;
        });
    }

    async _startWatchPresentation(session, operation) {
        const handle = await this._acquireWatchHandle(session, operation);
        if (!handle) return null;
        await operation.wait('confirmed-layer-ready', () => session.layerReady);
        operation.commit('confirmed-layer-attach', () => {
            if (!session.attached) this._onTracksChanged(session.producerId, handle, session.latestTracks);
        });
        await operation.wait('presentation-readiness', () => session.presentationReady);
        if (session.expectedPresentationMode) {
            await operation.wait('presentation-mode', () => this.renderer.waitForPresentationMode(session.producerId, session.expectedPresentationMode));
        }
        return operation.commit('watch-started', () => {
            session.state = 'active';
            this._watchDiagnostics.successCount += 1;
            this._recordWatchDiagnostic('watch-handle-bound', { producerId: session.producerId, session: this._describeSession(session) });
            this._publishLifecycle();
            this.emit('screenWatchUpdated', { reason: 'watch-started', producerId: session.producerId });
            return session.receipt;
        });
    }

    async _completeWatchPresentation(session, startupOperation) {
        try {
            const receipt = await startupOperation;
            if (session.presentationFailure) throw session.presentationFailure;
            if (receipt?.disposition === 'cancelled') {
                await this._retireWatch(session, session.retirementReason);
                if (session.modeTransitionIntent?.disposition === 'pending') session.modeTransitionIntent.disposition = session.connectionLease.retired ? 'disconnected' : 'retired';
                session.receipt = session.backendSession ? this._createCancelledReceipt(session) : this._queuedCancellation(session);
                return session.receipt;
            }
            if (receipt) {
                if (session.modeTransitionIntent?.disposition === 'pending') session.modeTransitionIntent.disposition = 'admitted';
                return receipt;
            }
            await this._retireWatch(session, 'target-unavailable');
            const result = await session.backendSession.completionPromise;
            session.receipt = result.receipt;
            return result.receipt;
        } catch (error) {
            if (session.presentationFailure) error = session.presentationFailure;
            const cancelled = session.watchScope.isCancellation(error) || session.backendSession?.backend.isCancellation(error);
            if (!cancelled && session.modeTransitionIntent?.disposition === 'pending') session.modeTransitionIntent.disposition = 'failed';
            if (cancelled && session.modeTransitionIntent?.disposition === 'pending') {
                session.modeTransitionIntent.disposition = session.connectionLease.retired ? 'disconnected' : 'retired';
            }
            this._watchDiagnostics.errorCount += cancelled ? 0 : 1;
            if (!cancelled) this._recordWatchError('watch-error', error, { producerId: session.producerId });
            await this._retireWatch(session, session.retirementReason ?? 'watch-replaced');
            if (!cancelled) throw error;
            if (session.backendSession) {
                const result = await session.backendSession.completionPromise;
                session.receipt = ['retired-target', 'refused'].includes(result.receipt.status) ? result.receipt : this._createCancelledReceipt(session);
            } else session.receipt = this._queuedCancellation(session);
            return session.receipt;
        }
    }

    _createCancelledReceipt(session) {
        if (!session.retirementReason || !session.retirementOutcome) throw new Error('Watch cancellation requires original owner retirement');
        const original = session.receipt || session.backendSession.receipt;
        return Object.freeze({ version: 1, requestId: original.requestId, connectionGeneration: session.connectionGeneration,
            status: 'cancelled', result: null, retirement: Object.freeze({ startupGeneration: session.startupGeneration,
                reason: session.retirementReason, cleanup: watchRetirementCleanup(session.retirementOutcome.bodyFailures.length ? 'disposal-failed' : session.retirementOutcome.disposition) }) });
    }

    _retireWatch(session, reason) {
        if (session.stopPromise) return session.stopPromise;
        let resolveStop;
        let rejectStop;
        session.stopPromise = new Promise((resolve, reject) => { resolveStop = resolve; rejectStop = reject; });
        this._retiringWatches.add(session);
        this._watchRetirements.get(session)(reason).then(outcome => {
            session.retirementOutcome = outcome.disposition === 'disposed' && hasPendingBackendWithdrawal(session)
                ? Object.freeze({ ...outcome, disposition: 'disposal-pending' }) : outcome;
            if (outcome.disposerFailures.length || outcome.bodyFailures.length) this._publishLifecycle();
            this._reportOwnerFailures(session, outcome);
            if (outcome.disposerFailures.length) {
                const error = new AggregateError(outcome.disposerFailures.map(failure => failure.error), 'Watch retirement cleanup failed');
                claimOwnerFailureReport(error);
                throw error;
            }
            if (session.retirementOutcome.disposition === 'disposed' && !outcome.bodyFailures.length) this._retiringWatches.delete(session);
            this._finalizeStoppedWatchSession(session.producerId, session, session.retirementReason);
            this._publishLifecycle();
            return session.retirementOutcome;
        }).then(resolveStop, error => { session.retirementFailure = error; rejectStop(error); });
        return session.stopPromise;
    }

    _watchCleanupQuarantine(session, error) {
        const outcome = session.retirementOutcome;
        const failures = outcome ? [...outcome.disposerFailures, ...outcome.bodyFailures] : [];
        if (session.lateRetirementFailure) failures.push(session.lateRetirementFailure);
        if (!failures.length) failures.push({ owner: 'watch', stage: 'retirement', error });
        return Object.assign(new Error('The previous view of this screen did not close on this connection', { cause: error }), {
            code: WATCH_CLEANUP_FAILED_CODE,
            details: freezeLifecycleValue({ producerId: session.producerId, connectionGeneration: session.connectionGeneration,
                startupGeneration: session.startupGeneration, failures: failures.flatMap(function describe(failure) {
                    if (failure.error instanceof AggregateError && failure.error.errors.length) {
                        return failure.error.errors.flatMap(error => describe({ ...failure, error }));
                    }
                    return [{ owner: failure.owner, stage: failure.stage, error: normalizeDiagnosticError(failure.error) }];
                }) })
        });
    }

    _watchRetirementPrerequisite(producerId) {
        const retirements = [...this._retiringWatches].filter(session => session.producerId === producerId);
        return retirements.length ? Promise.all(retirements.map(session => session.stopPromise.catch(error => {
            throw this._watchCleanupQuarantine(session, error);
        }))) : null;
    }

    _releaseConnectionQuarantine(connectionGeneration) {
        for (const session of this._retiringWatches) {
            if (session.connectionGeneration !== connectionGeneration || !session.connectionLease.retired
                || !(session.retirementFailure || session.lateRetirementFailure || session.retirementOutcome?.bodyFailures.length)) continue;
            const record = freezeLifecycleValue({ producerId: session.producerId, roomId: session.roomId,
                connectionGeneration, startupGeneration: session.startupGeneration,
                watchSessionGeneration: session.backendSession?.watchSessionGeneration ?? null,
                reason: session.retirementReason,
                failures: this._watchCleanupQuarantine(session, session.retirementFailure).details.failures,
                releasedAtMonoMs: this._nowMonoMs() });
            this._watchDiagnostics.releasedQuarantines = [...this._watchDiagnostics.releasedQuarantines, record].slice(-20);
            this._watchDiagnostics.releasedQuarantineCount += 1;
            this._recordWatchDiagnostic('watch-quarantine-released', record);
            this._retiringWatches.delete(session);
            this._finalizeStoppedWatchSession(session.producerId, session, 'connection-retired');
        }
    }

    _observeStoppedWatch(session, reason = session.retirementReason) {
        this._retireWatch(session, reason).catch(error => {
            this._recordWatchError('watch-retirement-failed', error, { producerId: session.producerId });
        });
    }

    _finalizeStoppedWatchSession(producerId, session, reason) {
        session.handleBinding = null;
        session.handle = null;
        session.latestTracks = { videoTrack: null, audioTrack: null };
        if (this._sessions.get(producerId) !== session) return;
        if (session.modeTransitionIntent?.disposition === 'failed' && !session.modeTransitionIntent.collectionScope.retired
            && !session.connectionLease.retired) return;
        this._lastLifecycleTerminal = freezeLifecycleValue({ operation: 'stop', producerId,
            connectionGeneration: session.connectionGeneration, startupGeneration: session.startupGeneration,
            status: 'stopped', reason, receipt: session.receipt });
        this._sessions.delete(producerId);
        this._publishLifecycle();
        this.emit('screenWatchUpdated', { reason: 'watch-stopped', producerId, stopReason: reason });
    }

    stopWatchingScreenShare(producerId, { expectedSession = null, reason = 'user-stop' } = {}) {
        const session = expectedSession || this._sessions.get(producerId);
        if (!session) return Promise.resolve();
        if (session.producerId !== producerId) throw new Error('Watch stop session identity mismatch');
        if (session.modeTransitionIntent) session.modeTransitionIntent.disposition = 'stopped';
        const stopping = this._retireWatch(session, reason);
        if (session.retirementOutcome) this._finalizeStoppedWatchSession(producerId, session, reason);
        return stopping;
    }

    observeWatchdogProgress(producerId, { stableFlow, renderProgress, stalledReason, observedAtMonoMs, assertOperationLease }) {
        assertOperationLease('watch-recovery progress');
        if (typeof stableFlow !== 'boolean' || typeof renderProgress !== 'boolean' || !Number.isFinite(observedAtMonoMs)
            || (stalledReason !== null && (typeof stalledReason !== 'string' || !stalledReason))) {
            throw new Error('Watch recovery progress is invalid');
        }
        const session = this._sessions.get(producerId);
        if (!session || session.state === 'stopping') return false;
        const episode = session.recoveryEpisode;
        if (episode.lastObservationMonoMs !== null && observedAtMonoMs < episode.lastObservationMonoMs) throw new Error('Watch recovery clock regressed');
        episode.lastObservationMonoMs = observedAtMonoMs;
        if (!stableFlow) episode.stableSinceMonoMs = null;
        else episode.stableSinceMonoMs ??= observedAtMonoMs;
        if (renderProgress && session.presentationStalled !== null) {
            session.presentationStalled = null;
            this.renderer.clearVisualState(producerId, 'stalled');
        } else if (stalledReason !== null) {
            session.presentationStalled ??= Object.freeze({ reason: stalledReason, sinceMonoMs: observedAtMonoMs });
            this.renderer.setVisualStateIfUnowned(producerId, 'stalled', 'Not receiving video');
        }
        this._publishLifecycle();
        return true;
    }

    restartWatch(producerId, reason = 'watch-restart', options = {}) {
        const session = this._sessions.get(producerId);
        if (!session || session.connectionLease.retired || (options.expectedSession && options.expectedSession !== session)) return Promise.resolve(null);
        if (session.watchScope.retired && (session.modeTransitionIntent?.disposition !== 'failed'
            || session.modeTransitionIntent.collectionScope.retired)) return Promise.resolve(null);
        if (session.modeTransitionIntent) session.modeTransitionIntent.disposition = 'replaced';
        const authority = this.renderer.getDiagnosticEventIdentity?.(producerId) || {};
        const params = this._captureWatchParams(session);
        this._retireWatch(session, 'watch-replaced');
        const predecessor = this._watchRetirementPrerequisite(producerId);
        const successor = this._acceptWatchIntent(params, this._ensureWatchCollection(), { predecessor, kind: 'restart',
            expectedPresentationMode: options.expectedPresentationMode ?? null, recoveryEpisode: session.recoveryEpisode,
            modeTransitionIntent: options.modeTransitionIntent ?? null });
        this._recordRecoveryDiagnostic('restart-watch-attempt', { ...authority, producerId, reason,
            attemptedAction: 'restartWatch', completionResult: 'pending', actionDisposition: 'attempted', error: null });
        return successor.completionPromise.then(receipt => {
            this._recordRecoveryDiagnostic('restart-watch-completion', { ...authority, producerId, reason,
                attemptedAction: 'restartWatch', completionResult: receipt.status === 'admitted' ? 'completed' : receipt.status,
                actionDisposition: receipt.status === 'admitted' ? 'watch-restarted' : 'watch-retired', error: null, receipt });
            return receipt.status === 'admitted' ? successor : null;
        }, error => {
            this._recordRecoveryDiagnostic('restart-watch-completion', { ...authority, producerId, reason,
                attemptedAction: 'restartWatch', completionResult: 'failed', actionDisposition: 'watch-restart-failed', error: error.message });
            throw error;
        });
    }

    _captureWatchParams(session) {
        return { roomId: session.roomId, mediaRoomId: session.mediaRoomId, roomName: session.roomName,
            producerId: session.producerId, peerDisplayName: session.peerDisplayName, requestedVideoLayers: session.requestedVideoLayers };
    }

    restartActiveWatchesForRenderingMode(mode, getPreferredMode, updatePreferredMode, reason = 'receive-rendering-mode-change') {
        const transition = this._renderingModeTail.catch(() => {}).then(() => this._restartActiveWatchesForRenderingMode(
            mode, getPreferredMode, updatePreferredMode, reason));
        this._renderingModeTail = transition;
        return transition;
    }

    async _restartActiveWatchesForRenderingMode(mode, getPreferredMode, updatePreferredMode, reason) {
        if (!['worker', 'video'].includes(mode) || typeof getPreferredMode !== 'function' || typeof updatePreferredMode !== 'function') {
            throw new Error('Rendering mode transition requires worker/video mode and preference functions');
        }
        const previousMode = await getPreferredMode();
        if (!['worker', 'video'].includes(previousMode)) throw new Error('Preferred rendering mode must be worker or video');
        if (mode === previousMode) return mode;
        const errors = [];
        try { await updatePreferredMode(mode); } catch (error) { errors.push(error); }
        const captured = [...this._sessions.values()].filter(session => !session.watchScope.retired);
        const targetResults = await Promise.allSettled(captured.map(session => {
            const modeTransitionIntent = { disposition: 'pending', collectionScope: null };
            const completion = this.restartWatch(session.producerId, reason, { expectedSession: session, expectedPresentationMode: mode, modeTransitionIntent });
            return completion;
        }));
        errors.push(...targetResults.filter(result => result.status === 'rejected').map(result => result.reason));
        if (!errors.length) return mode;
        try { await updatePreferredMode(previousMode); } catch (error) { errors.push(error); }
        const rollbackCandidates = [...this._sessions.values()].filter(session => !session.watchScope.retired
            || session.modeTransitionIntent?.disposition === 'failed' && !session.modeTransitionIntent.collectionScope.retired && !session.connectionLease.retired);
        const rollback = await Promise.allSettled(rollbackCandidates.map(session => this.restartWatch(session.producerId, `${reason}-rollback`, {
            expectedSession: session, expectedPresentationMode: previousMode
        })));
        for (const session of this._sessions.values()) {
            if (session.modeTransitionIntent?.disposition === 'failed') {
                session.modeTransitionIntent.disposition = 'retired';
                this._finalizeStoppedWatchSession(session.producerId, session, session.retirementReason);
            }
        }
        throw new AggregateError([...errors, ...rollback.filter(result => result.status === 'rejected').map(result => result.reason)],
            `Failed to transition screen watches to ${mode} mode`);
    }

    async setWatchedProducerVideoLayers(producerId, requestedVideoLayers) {
        const session = this._sessions.get(producerId);
        if (!session || session.state === 'stopping') {
            throw new Error(`No active screen watch session for producerId "${producerId}"`);
        }
        const multiRoomManager = this.getMultiRoomManager();
        if (!multiRoomManager || typeof multiRoomManager.setWatchedProducerVideoLayers !== 'function') {
            throw new Error('setWatchedProducerVideoLayers requires MultiRoomManager.setWatchedProducerVideoLayers');
        }
        const normalizedLayers = requireRequestedVideoLayers(requestedVideoLayers);
        session.requestedVideoLayers = normalizedLayers;
        this._recordWatchDiagnostic('watch-requested-video-layers-updated', {
            producerId,
            requestedVideoLayers: normalizedLayers
        });
        return await multiRoomManager.setWatchedProducerVideoLayers(producerId, normalizedLayers);
    }

    stopAllWatchingScreenShares({ reason = 'user-stop' } = {}) {
        const collection = this._watchCollection;
        return collection ? this._observeCollectionRetirement(collection, reason) : Promise.resolve();
    }

    async updateAudioOutputDevice(deviceId) {
        return await this.renderer.updateAudioOutputDevice(deviceId);
    }

    async _acquireWatchHandle(session, operation) {
        const backend = session.backendOwner;
        let settleHandle;
        const handleReady = new Promise(resolve => { settleHandle = resolve; });
        const attach = candidate => {
            if (!candidate || candidate.closed || !this._isWatchStartupCurrent(session)) return;
            const binding = operation.run('source-binding', operation => this._bindPrimaryHandle(session, candidate, operation));
            binding.then(() => settleHandle({ handle: candidate, error: null }), error => {
                settleHandle({ handle: null, error });
                if (!session.presentationScope.isCancellation(error) && !session.presentationScope.retired) {
                    operation.commit('source-binding-failed', () => {
                        session.presentationFailure = error;
                        this._recordWatchError('source-binding-failed', error, { producerId: session.producerId });
                        this._observeStoppedWatch(session, 'watch-replaced');
                    });
                }
            });
        };
        const onSourceHandleReady = ({ producerId, handle: candidate }) => {
            if (producerId === session.producerId) attach(candidate);
        };
        backend.on('sourceHandleReady', onSourceHandleReady);
        operation.adopt('source-ready-listener', onSourceHandleReady, listener => backend.off('sourceHandleReady', listener));
        backend.watchScreenShare({
            ...this._captureWatchParams(session), startupGeneration: session.startupGeneration,
            watchScope: session.watchScope, connectionLease: session.connectionLease, connectionGeneration: session.connectionGeneration,
            onSessionAllocated: backendSession => operation.commit('watch-backend-allocated', () => {
                session.backendSession = backendSession;
                session.watchScope.adopt('backend-retirement-completion', backendSession, retired => retired.teardownPromise);
                this._publishLifecycle();
            })
        });
        const result = await operation.run('backend-startup', () => session.backendSession.startupOperation.catch(error => {
            if (session.backendSession.backend.isCancellation(error)) return null;
            throw error;
        }));
        if (!result) return null;
        operation.commit('backend-receipt', () => {
            session.receipt = result.receipt;
            if (result.handle) attach(result.handle);
            this._publishLifecycle();
        });
        operation.adopt('source-ready-timer', setTimeout(() => {
            settleHandle({ handle: null, error: new Error('Screen share source handle readiness timed out') });
        }, SOURCE_HANDLE_READY_TIMEOUT_MS), timer => clearTimeout(timer));
        const attachment = await operation.wait('source-handle-readiness', () => handleReady);
        if (attachment.error) throw attachment.error;
        return attachment.handle;
    }

    async _bindPrimaryHandle(session, handle, operation) {
        const presentation = this._presentationOwners.get(session);
        if (session.handle === handle) return;
        while (presentation.binding) {
            const previous = presentation.binding;
            await previous.retire('binding-replaced');
            operation.commit('previous-binding-retired', () => {
                if (presentation.binding === previous) presentation.binding = null;
            });
        }
        operation.commit('source-handle-bound', () => {
            const binding = session.presentationScope.child('source-binding');
            presentation.binding = binding;
            session.handle = handle;
            const onTracksChanged = tracks => this._onTracksChanged(session.producerId, handle, tracks);
            const onEnded = context => this._handleSessionEnded(session.producerId, handle, context);
            const onLifecycleChanged = lifecycle => this._onLifecycleChanged(session.producerId, handle, lifecycle);
            for (const [event, listener] of [['tracksChanged', onTracksChanged], ['ended', onEnded], ['lifecycleChanged', onLifecycleChanged]]) {
                handle.on(event, listener);
                binding.scope.adopt(`source-${event}-listener`, listener, owned => handle.off(event, owned));
            }
            session.handleBinding = { handle };
            this._onTracksChanged(session.producerId, handle, handle.getTracks());
            const lifecycle = handle.getLifecycleState?.();
            if (lifecycle) this._onLifecycleChanged(session.producerId, handle, lifecycle);
            this._publishLifecycle();
        });
    }

    _observePresentationReady(session, handle, tracks, ready) {
        const renderGeneration = this.renderer.getPresentationState?.(session.producerId)?.presentationGeneration;
        const body = session.presentationScope.run('presentation-ready', async operation => {
            await operation.wait('renderer-ready', () => ready);
            operation.commit('presentation-ready-publish', () => {
                if (this._sessions.get(session.producerId) !== session || session.handle !== handle
                    || this.renderer.getPresentationState?.(session.producerId)?.presentationGeneration !== renderGeneration) return;
                if (tracks.videoTrack && session.lifecycleState?.state !== 'resizing') this.renderer.setVisualState(session.producerId, 'ready');
            });
        });
        body.catch(error => {
            if (!session.presentationScope.isCancellation(error) && !session.presentationScope.retired) {
                session.presentationScope.commit('presentation-ready-failed', () => {
                    session.presentationFailure = error;
                    this._recordWatchError('presentation-ready-failed', error, { producerId: session.producerId });
                    this._observeStoppedWatch(session, 'watch-replaced');
                });
            }
        });
    }

    _onTracksChanged(producerId, handle, tracks = {}) {
        const session = this._sessions.get(producerId);
        if (!session || session.handle !== handle || session.presentationScope.retired) return;
        session.presentationScope.commit('tracks-changed', () => {
            const previousVideoTrack = session.latestTracks.videoTrack;
            const normalizedTracks = { videoTrack: tracks.videoTrack || null, audioTrack: tracks.audioTrack || null };
            if (normalizedTracks.audioTrack) { session.audioFeedback?.remove(); session.audioFeedback = null; }
            session.latestTracks = normalizedTracks;
            if (!normalizedTracks.videoTrack && !normalizedTracks.audioTrack) return;
            if (!session.layerContract) return;
            const firstAttachment = !session.attached;
            const ready = Promise.resolve(session.attached ? this.renderer.updateTracks(producerId, normalizedTracks)
                : this.renderer.attach(producerId, session.wrapper, normalizedTracks, { ownerScope: session.presentationScope, layerContract: session.layerContract }));
            session.presentationReady = ready;
            if (normalizedTracks.videoTrack && (firstAttachment || previousVideoTrack !== normalizedTracks.videoTrack)) handle._bindVideoPresentationOwner({
                ready, firstDraw: this.renderer.waitForFirstVisibleDraw(producerId)
            });
            session.attached = true;
            this._observePresentationReady(session, handle, normalizedTracks, ready);
            this._publishLifecycle();
        });
    }

    _onLifecycleChanged(producerId, handle, lifecycleState = null) {
        const session = this._sessions.get(producerId);
        if (!session || session.handle !== handle || session.presentationScope.retired) return;
        session.presentationScope.commit('lifecycle-changed', () => {
            session.lifecycleState = lifecycleState;
            if (lifecycleState?.state === 'resizing') {
                session.state = 'resizing';
                this.renderer.setVisualState(producerId, 'loading', 'Resizing...');
            } else {
                session.state = session.receipt?.status === 'admitted' ? 'active' : 'starting';
                if (session.latestTracks.videoTrack) this.renderer.setVisualState(producerId, 'ready');
            }
            this._publishLifecycle();
        });
    }

    _handleSessionEnded(producerId, handle) {
        const session = this._sessions.get(producerId);
        if (!session || session.handle !== handle || session.watchScope.retired) return;
        this._observeStoppedWatch(session, session.backendSession?.retirementReason ?? 'target-unavailable');
    }

    getDebugInfo() {
        return {
            source: 'ScreenWatchManager.debug',
            sessionCount: this._sessions.size,
            sessions: Array.from(this._sessions.values()).map((session) => this._describeSession(session)),
            watchDiagnostics: {
                ...this._watchDiagnostics,
                lastEvent: this._watchDiagnostics.lastEvent
                    ? { ...this._watchDiagnostics.lastEvent }
                    : null,
                recentEvents: this._watchDiagnostics.recentEvents.map((event) => ({ ...event })),
                releasedQuarantines: this._watchDiagnostics.releasedQuarantines.map(cloneLifecycleValue)
            }
        };
    }

    async getPresentationDiagnosticSnapshot(producerId) {
        const session = this._sessions.get(producerId) || null;
        if (!session || session.state === 'stopping') {
            throw new Error(`No active screen watch session for producerId "${producerId}"`);
        }
        if (typeof this.renderer.readPresentationAggregate !== 'function') {
            throw new Error('Screen watch renderer presentation aggregate access is unavailable');
        }
        const aggregate = await this.renderer.readPresentationAggregate(producerId);
        if (this._sessions.get(producerId) !== session) {
            throw new Error('Screen watch presentation ownership changed during diagnostic sampling');
        }
        return aggregate;
    }

    getRecoveryDiagnostics(producerId) {
        const renderer = typeof this.renderer.getRecoveryDiagnostics === 'function'
            ? this.renderer.getRecoveryDiagnostics(producerId)
            : null;
        return {
            producerId,
            episode: this._sessions.get(producerId)?.recoveryEpisode
                ? { ...this._sessions.get(producerId).recoveryEpisode }
                : null,
            restartCount: this._recoveryDiagnostics.events.filter((event) => (
                event.type === 'restart-watch-completion' && event.producerId === producerId &&
                event.completionResult === 'completed'
            )).length,
            restartEvents: this._recoveryDiagnostics.events
                .filter((event) => event.producerId === producerId)
                .map((event) => ({ ...event })),
            watchdog: renderer
        };
    }
}

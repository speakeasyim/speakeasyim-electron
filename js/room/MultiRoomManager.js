/**
 * MultiRoomManager - Central coordinator for voice rooms, text channels,
 * and producer-keyed ghost screen watching.
 */
import { ScreenWatchSourceHandle } from '../mediasoup/consumers/ScreenWatchSourceHandle.js';
import { isMediaOperationRefusal, MEDIA_OPERATION_REFUSED_EVENT, decodeMediaOperationRefusalEnvelope } from '../../shared/mediaOperationRefusalContract.mjs';
import { DeviceManager } from '../mediasoup/core/DeviceManager.js';
import { normalizeNegotiatedH264 } from '../e2ee/mediaEncryption/negotiatedH264.js';
import {
    GHOST_WATCH_OPERATIONS, assertExactScreenWatchStopResult, decodeGhostWatchOperationEnvelope, decodeScreenWatchAdmissionEnvelope
} from '../../shared/ghostConsumerDtoContract.mjs';
import { consumeOnTransport } from '../mediasoup/shared/consumeOnTransport.js';
import { admitTransportContinuation, normalizeMediaSdkOutcome } from '../mediasoup/voiceOwnerResults.js';
import { claimOwnerFailureReport } from '../client-v2/shared/createOwnerScope.js';
import { isWatchRetirementReason, watchRetirementCleanup } from '../mediasoup/shared/watchRetirementReasons.js';

const RESIZE_TEAR_DOWN_SUPPRESSION_REASONS = new Set([
    'producer stopped',
    'consumer ended',
    'consumerclosed event',
    'ghost consumer closed',
    'server closed consumer',
    'video closed'
]);

const SERVER_RETIRED_GHOST_CONSUMER = Promise.resolve();

function isResizeTeardownSuppressionReason(normalizedReason) {
    return RESIZE_TEAR_DOWN_SUPPRESSION_REASONS.has(normalizedReason);
}

function resolveSessionConsumerId(session, kind, consumer) {
    if (consumer?.id) {
        return consumer.id;
    }
    if (kind === 'video') {
        return session.videoConsumerId || null;
    }
    return session.audioConsumerId || null;
}

function resolveTargetConsumer(consumer, activeConsumer) {
    if (consumer) {
        return consumer;
    }
    if (activeConsumer) {
        return activeConsumer;
    }
    return null;
}

function resolveEventConsumerId(consumerId, session) {
    if (consumerId) {
        return consumerId;
    }
    if (session?.videoConsumerId) {
        return session.videoConsumerId;
    }
    return null;
}

function resolveRequestedVideoLayers(session, requestedLayers, normalizeLayerState) {
    if (requestedLayers !== undefined) {
        return normalizeLayerState(requestedLayers);
    }
    if (session?.requestedVideoLayers) {
        return session.requestedVideoLayers;
    }
    if (session?.preferredVideoLayers) {
        return session.preferredVideoLayers;
    }
    return null;
}

function resolveProducerDisplayName(session) {
    return session?.producerName || 'Unknown User';
}


function resolveDeviceManagerRtpCapabilities(deviceManager) {
    if (!deviceManager) {
        return null;
    }
    if (typeof deviceManager.getRtpCapabilities !== 'function') {
        return null;
    }
    const rtpCapabilities = deviceManager.getRtpCapabilities();
    if (rtpCapabilities) {
        return rtpCapabilities;
    }
    return null;
}

function resolveGhostConsumerTargetProducerId(consumerInfo) {
    return consumerInfo.targetProducerId || null;
}

function resolveGhostConsumerPeerId(consumerInfo) {
    return consumerInfo.ghostPeerId || null;
}

function resolveWatchedPeerDisplayName(session) {
    return session?.producerName || null;
}

function normalizeDiagnosticError(error) {
    return {
        name: error?.name || 'Error',
        message: error?.message || String(error),
        code: error?.code || null
    };
}

function summarizeConsumerTrack(track) {
    if (!track) {
        return null;
    }

    return {
        id: track.id || null,
        kind: track.kind || null,
        enabled: track.enabled === true,
        muted: track.muted === true,
        readyState: track.readyState || null,
        contentHint: track.contentHint || null
    };
}

export class MultiRoomManager {
    constructor(activeVoiceSession, logger, dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('MultiRoomManager requires a dependencies object');
        }

        const requiredFunctions = [
            'addWindowEventListener',
            'removeWindowEventListener',
            'dispatchWindowEvent',
            'createCustomEvent',
            'getConnectionSocket',
            'getConnectionGeneration',
            'getMediaEncryptionManager',
            'getMediaTransformController',
            'requestSocket',
            'isVerboseGhostConsumerLoggingEnabled',
            'getServerMediaStatsOwner'
        ];
        for (const dependencyName of requiredFunctions) {
            if (typeof dependencies[dependencyName] !== 'function') {
                throw new Error(`MultiRoomManager requires function dependency: ${dependencyName}`);
            }
        }
        if (typeof dependencies.webSocketOpenState !== 'number') {
            throw new Error('MultiRoomManager requires numeric webSocketOpenState dependency');
        }

        this.activeVoiceSession = activeVoiceSession;
        this.logger = logger;
        this.addWindowEventListener = dependencies.addWindowEventListener;
        this.removeWindowEventListener = dependencies.removeWindowEventListener;
        this.dispatchWindowEvent = dependencies.dispatchWindowEvent;
        this.createCustomEvent = dependencies.createCustomEvent;
        this.createRemoteStreamElement = dependencies.createRemoteStreamElement || null;
        this.getSelectedAudioOutput = dependencies.getSelectedAudioOutput || (() => null);
        this.getMediaEncryptionManager = dependencies.getMediaEncryptionManager;
        this.getMediaTransformController = dependencies.getMediaTransformController;
        this.getConnectionSocket = dependencies.getConnectionSocket;
        this.getConnectionGeneration = dependencies.getConnectionGeneration;
        this.requestSocket = dependencies.requestSocket;
        this.isVerboseGhostConsumerLoggingEnabled = dependencies.isVerboseGhostConsumerLoggingEnabled;
        this.getServerMediaStatsOwner = dependencies.getServerMediaStatsOwner;
        this.webSocketOpenState = dependencies.webSocketOpenState;

        this._autoExpandSingleWatchedShareEnabled = activeVoiceSession?.options?.autoExpandSingleWatchedShareEnabled !== false;
        this._lastScreenViewLayoutPreferenceSignature = null;

        this.activeVoiceRoom = null;

        this._pendingWatchRetirements = new Set();
        this._watchSessions = new Map(); // producerId -> session
        this._watchSessionGeneration = 0;
        this._pendingGhostConsumers = new Map(); // producerId / room fallback -> consumerInfo[]
        this.eventHandlers = new Map();
        this._watcherDevicesByCapabilitiesKey = new Map();
        this._watcherDeviceStarts = new WeakMap();
        this._watchStartupDiagnostics = {
            source: 'MultiRoomManager.watchStartup',
            eventCount: 0,
            watchStartCount: 0,
            ghostConnectionStartCount: 0,
            ghostConnectionSuccessCount: 0,
            ghostConnectionErrorCount: 0,
            lastEvent: null,
            recentEvents: []
        };
        this._watchBackendRetirements = new WeakMap();
        this._destroyPromise = null;
        this._destroyed = false;

        this._onUnsubscribeShare = (event) => {
            this.handleVideoClose(event?.detail?.producerId);
        };
        this.addWindowEventListener('unsubscribe-share', this._onUnsubscribeShare);

        this.logger?.client?.debug?.('[MultiRoomManager] Initialized');
        this._dispatchScreenViewLayoutPreference('screen-watch-initialized');
    }

    _describeWatchSession(session) {
        if (!session) {
            return null;
        }
        return {
            producerId: session.producerId || null,
            watchSessionGeneration: session.watchSessionGeneration,
            videoConsumerGeneration: session.videoConsumerGeneration,
            phase: session.tearingDown === true
                ? 'unwatching'
                : (session.videoConsumerId ? 'attached' : 'attaching'),
            roomId: session.roomId || null,
            ghostPeerId: session.ghostPeerId || null,
            authenticatedSenderUserId: session.authenticatedSenderUserId || null,
            watchStarting: session.watchStarting === true,
            hasTransport: Boolean(session.transport),
            transportClosed: session.transport?.closed === true,
            consumerCount: session.consumers?.size || 0,
            pendingConsumerCount: Array.isArray(session.pendingConsumers) ? session.pendingConsumers.length : 0,
            hasSourceHandle: Boolean(session.sourceHandle),
            sourceHandleClosed: session.sourceHandle?.closed === true,
            hasVideoTrack: Boolean(session.videoTrack),
            hasAudioTrack: Boolean(session.audioTrack),
            videoConsumerId: session.videoConsumerId || null,
            audioConsumerId: session.audioConsumerId || null,
            lifecycleState: session.lifecycleState?.state || null,
            availableVideoLayers: session.availableVideoLayers || null,
            requestedVideoLayers: session.requestedVideoLayers || null,
            preferredVideoLayers: session.preferredVideoLayers || null,
            currentVideoLayers: session.currentVideoLayers || null,
            lastVideoLayersEvent: session.lastVideoLayersEvent || null,
            videoLayersEventCount: session.videoLayersEventCount || 0
        };
    }

    _recordWatchStartupDiagnostic(stage, details = {}) {
        const event = {
            sequence: this._watchStartupDiagnostics.eventCount + 1,
            capturedAt: new Date().toISOString(),
            stage,
            ...details
        };
        const recentEvents = this._watchStartupDiagnostics.recentEvents.concat(event).slice(-80);
        this._watchStartupDiagnostics = {
            ...this._watchStartupDiagnostics,
            eventCount: event.sequence,
            lastEvent: event,
            recentEvents
        };
        this.logger?.client?.debug?.('[MultiRoomManager] watch startup diagnostic', event);
    }

    _recordWatchStartupError(stage, error, details = {}) {
        this._recordWatchStartupDiagnostic(stage, {
            ...details,
            error: normalizeDiagnosticError(error)
        });
    }

    isSocketOpen(socket) {
        return socket?.readyState === this.webSocketOpenState;
    }

    _requestWatchSocket(operation, event, data, options) {
        const reject = error => {
            if (options.connectionLease.isCancellation(error)) operation.commit('watch-connection-retired', () => {});
            throw error;
        };
        try {
            return this.requestSocket(event, data, options).catch(reject);
        } catch (error) {
            return reject(error);
        }
    }

    async _requestRouterRtpCapabilities(roomId, connectionLease, operation) {
        const requestData = { roomId };
        this._recordWatchStartupDiagnostic('rtp-capabilities-request-start', {
            roomId,
            via: 'socket'
        });
        const response = await operation.wait('router-capabilities', () => this._requestWatchSocket(operation, 'getRtpCapabilities', requestData, { connectionLease }));
        if (response.event === MEDIA_OPERATION_REFUSED_EVENT) return decodeMediaOperationRefusalEnvelope(response, 'getRtpCapabilities', requestData);

        const routerRtpCapabilities = response?.data;
        if (!routerRtpCapabilities || typeof routerRtpCapabilities !== 'object') {
            throw new Error('Server did not provide routerRtpCapabilities');
        }
        this._recordWatchStartupDiagnostic('rtp-capabilities-request-complete', {
            roomId,
            hasCodecs: Array.isArray(routerRtpCapabilities.codecs)
        });
        return routerRtpCapabilities;
    }

    async _ensureWatcherDevice(roomId, session, operation) {
        this._recordWatchStartupDiagnostic('watcher-device-ensure-start', {
            roomId,
            cachedCapabilitiesCount: this._watcherDevicesByCapabilitiesKey.size
        });
        const routerRtpCapabilities = await this._requestRouterRtpCapabilities(roomId, session.connectionLease, operation);
        if (isMediaOperationRefusal(routerRtpCapabilities)) return routerRtpCapabilities;
        const capabilitiesKey = DeviceManager._buildSharedDeviceKey(
            routerRtpCapabilities,
            undefined
        );
        const cached = this._watcherDevicesByCapabilitiesKey.get(capabilitiesKey);
        if (cached) return { device: cached.manager.device, rtpCapabilities: cached.manager.getRtpCapabilities() };
        const starts = operation.commit('watcher-device-admission', () => {
            let starts = this._watcherDeviceStarts.get(operation);
            if (!starts) { starts = new Map(); this._watcherDeviceStarts.set(operation, starts); }
            if (starts.has(capabilitiesKey)) return starts;
            const manager = new DeviceManager({ logger: this.logger, handlerName: undefined, useSharedDevice: false });
            const entry = { manager, work: null };
            operation.adopt('watcher-device-start', entry, value => {
                if (starts.get(capabilitiesKey) === value) starts.delete(capabilitiesKey);
                if (starts.size === 0) this._watcherDeviceStarts.delete(operation);
            });
            starts.set(capabilitiesKey, entry);
            entry.work = operation.run('watcher-device-initialize', () => manager.initialize(routerRtpCapabilities, operation));
            return starts;
        });
        const entry = starts.get(capabilitiesKey);
        const device = await operation.run('watcher-device-observe', () => entry.work);
        const manager = entry.manager;
        return operation.commit('watcher-device-ready', () => {
            const rtpCapabilities = resolveDeviceManagerRtpCapabilities(manager);
            if (!device.loaded || !rtpCapabilities) throw new Error('watchScreenShare requires watcher rtpCapabilities');
            this._watcherDevicesByCapabilitiesKey.set(capabilitiesKey, { manager });
            starts.delete(capabilitiesKey);
            if (starts.size === 0) this._watcherDeviceStarts.delete(operation);
            this._recordWatchStartupDiagnostic('watcher-device-ensure-complete', {
                roomId, deviceLoaded: device.loaded, hasRtpCapabilities: Boolean(rtpCapabilities),
                cachedCapabilitiesCount: this._watcherDevicesByCapabilitiesKey.size
            });
            return { device, rtpCapabilities };
        });
    }

    _shouldVerboseGhostConsumerLogging() {
        return this.isVerboseGhostConsumerLoggingEnabled({
            activeVoiceSession: this.activeVoiceSession
        }) === true;
    }

    _debugGhostConsumer(...args) {
        if (!this._shouldVerboseGhostConsumerLogging()) {
            return;
        }
        this.logger?.client?.debug?.(...args);
    }

    _normalizeAvailableVideoLayers(layers) {
        if (!layers || typeof layers !== 'object') {
            return null;
        }

        const spatialLayers = Number(layers.spatialLayers);
        const temporalLayers = Number(layers.temporalLayers);
        const temporalLayerCounts = Array.isArray(layers.temporalLayerCounts)
            ? layers.temporalLayerCounts.map((value) => Number(value))
            : [];

        if (!Number.isInteger(spatialLayers) || spatialLayers < 1) {
            return null;
        }

        if (!Number.isInteger(temporalLayers) || temporalLayers < 1) {
            return null;
        }

        if (
            temporalLayerCounts.length !== spatialLayers
            || temporalLayerCounts.some((count) => !Number.isInteger(count) || count < 1 || count > temporalLayers)  
        ) {
            return null;
        }

        return {
            spatialLayers,
            temporalLayers,
            temporalLayerCounts,
            configuredMaxFpsBySpatialLayer: layers.configuredMaxFpsBySpatialLayer
        };
    }

    _getTemporalLayerCountForSpatialLayer(availableVideoLayers, spatialLayer) {
        const normalizedAvailableVideoLayers = this._normalizeAvailableVideoLayers(availableVideoLayers);
        if (!normalizedAvailableVideoLayers || !Number.isInteger(spatialLayer)) {
            return null;
        }

        const clampedSpatialLayer = Math.min(
            Math.max(0, spatialLayer),
            Math.max(0, normalizedAvailableVideoLayers.spatialLayers - 1)
        );
        return normalizedAvailableVideoLayers.temporalLayerCounts[clampedSpatialLayer] || null;
    }

    _derivePreferredLayersFromAvailableVideoLayers(availableVideoLayers) {
        const normalizedAvailableVideoLayers = this._normalizeAvailableVideoLayers(availableVideoLayers);
        if (!normalizedAvailableVideoLayers) {
            return null;
        }

        const spatialLayer = Math.max(0, normalizedAvailableVideoLayers.spatialLayers - 1);
        const temporalLayerCount = this._getTemporalLayerCountForSpatialLayer(
            normalizedAvailableVideoLayers,
            spatialLayer
        );

        return {
            spatialLayer,
            temporalLayer: Math.max(0, (temporalLayerCount || 1) - 1)
        };
    }

    _normalizeLayerState(layers) {
        if (!layers || typeof layers !== 'object') {
            return null;
        }

        const spatialLayer = Number.isInteger(layers.spatialLayer) ? layers.spatialLayer : null;
        const temporalLayer = Number.isInteger(layers.temporalLayer) ? layers.temporalLayer : null;

        if (spatialLayer == null && temporalLayer == null) {
            return null;
        }

        return { spatialLayer, temporalLayer };
    }

    _updateWatchSessionLayerState(session, updates = {}) {
        if (!session) {
            return;
        }

        if (Object.prototype.hasOwnProperty.call(updates, 'availableVideoLayers')) {
            session.availableVideoLayers = this._normalizeAvailableVideoLayers(updates.availableVideoLayers);
        }

        if (Object.prototype.hasOwnProperty.call(updates, 'requestedVideoLayers')) {
            session.requestedVideoLayers = this._normalizeLayerState(updates.requestedVideoLayers);
        }

        if (Object.prototype.hasOwnProperty.call(updates, 'preferredVideoLayers')) {
            session.preferredVideoLayers = this._normalizeLayerState(updates.preferredVideoLayers);
        }

        if (Object.prototype.hasOwnProperty.call(updates, 'currentVideoLayers')) {
            session.currentVideoLayers = this._normalizeLayerState(updates.currentVideoLayers);
        }
    }

    handleScreenShareLifecycle(data = {}) {
        const producerId = data?.producerId || null;
        const state = typeof data?.state === 'string' ? data.state.trim().toLowerCase() : '';
        if (!producerId || (state !== 'resizing' && state !== 'ready')) {
            return false;
        }

        const session = this._watchSessions.get(producerId);
        if (!session) {
            return false;
        }

        const lifecycleState = {
            roomId: data.roomId || session.roomId,
            producerId,
            state,
            reason: typeof data.reason === 'string' ? data.reason : '',
            width: Number.isFinite(Number(data.width)) ? Math.max(0, Math.round(Number(data.width))) : 0,
            height: Number.isFinite(Number(data.height)) ? Math.max(0, Math.round(Number(data.height))) : 0,
            occurredAtMs: Number.isFinite(Number(data.occurredAtMs))
                ? Math.max(0, Math.round(Number(data.occurredAtMs)))
                : Date.now()
        };

        session.lifecycleState = lifecycleState;
        if (session.sourceHandle && !session.sourceHandle.closed) {
            session.sourceHandle._updateLifecycle?.(lifecycleState);
        }

        if (state === 'ready' && session.videoConsumer && !session.videoConsumer.closed) {
            void this._requestGhostVideoConsumerKeyFrame(session.backend, session, session.videoConsumer, 'lifecycle-ready');
        }

        this.emit('screenShareLifecycle', lifecycleState);
        return true;
    }

    _isResizeLifecycleActive(session) {
        return session?.lifecycleState?.state === 'resizing';
    }

    _shouldSuppressResizeTeardown(session, reason = '') {
        if (!this._isResizeLifecycleActive(session)) {
            return false;
        }

        const normalizedReason = typeof reason === 'string'
            ? reason.trim().toLowerCase()
            : '';
        if (!normalizedReason) {
            return true;
        }

        return isResizeTeardownSuppressionReason(normalizedReason);
    }

    _detachSourceHandleConsumerBinding(session, kind, consumerId) {
        const consumerBindings = session?.sourceHandleConsumerBindings;
        if (!consumerBindings || typeof consumerBindings.get !== 'function' || !consumerId) {
            return false;
        }

        const bindingKey = `${kind}:${consumerId}`;
        const consumerBinding = consumerBindings.get(bindingKey);
        if (!consumerBinding) {
            return false;
        }

        const { consumer, onTransportClose, onTrackEnded } = consumerBinding;
        const failures = [];
        try {
            if (consumer?.off) consumer.off('transportclose', onTransportClose);
            else consumer?.removeListener?.('transportclose', onTransportClose);
        } catch (error) { failures.push(error); }
        try {
            consumer?.track?.removeEventListener?.('ended', onTrackEnded);
        } catch (error) { failures.push(error); }
        if (failures.length) throw new AggregateError(failures, 'Ghost consumer listener cleanup failed');
        consumerBindings.delete(bindingKey);
        return true;
    }

    _reportWatchFailures(session, reason, failures, errors = []) {
        const unreported = [...failures.filter(failure => {
            const record = claimOwnerFailureReport(failure);
            const original = claimOwnerFailureReport(failure.error);
            return record && original;
        }).map(failure => failure.error), ...errors.filter(claimOwnerFailureReport)];
        if (!unreported.length) return;
        const error = new AggregateError(unreported, 'Ghost watch retirement failed');
        this._recordWatchStartupError('watch-retirement-failed', error, { producerId: session.producerId, reason });
        this.logger?.client?.error?.('[MultiRoomManager] Ghost watch retirement failed', error);
        this.emit('watchCleanupFailed', { producerId: session.producerId, roomId: session.roomId, backendSession: session, reason, error });
    }

    _retireWatchConsumer(session, consumerId, reason) {
        const owner = session.consumerOwners.get(consumerId);
        if (!owner) return;
        session.consumerOwners.delete(consumerId);
        owner.retire(reason).then(({ disposerFailures, bodyFailures }) => this._reportWatchFailures(session, reason, [...disposerFailures, ...bodyFailures]));
    }

    _closeWatchConsumer(session, consumerId, reason) {
        const published = [...session.consumers].find(consumer => consumer.id === consumerId);
        if (published) this._clearWatchSessionConsumerState(session, published.kind, published, { updateHandle: true, clearOnlyIfCurrent: true, reason });
        else this._retireWatchConsumer(session, consumerId, reason);
    }

    _clearWatchSessionConsumerState(session, kind, consumer = null, options = {}) {
        if (!session || (kind !== 'video' && kind !== 'audio')) {
            return { wasCurrent: false, consumerId: null };
        }

        const {
            updateHandle = true,
            clearOnlyIfCurrent = false,
            reason
        } = options;

        const consumerId = resolveSessionConsumerId(session, kind, consumer);
        const activeConsumer = kind === 'video' ? session.videoConsumer : session.audioConsumer;
        const targetConsumer = resolveTargetConsumer(consumer, activeConsumer);
        const wasCurrent = Boolean(targetConsumer) && activeConsumer === targetConsumer;
        if (targetConsumer) {
            session.consumers.delete(targetConsumer);
            this._retireWatchConsumer(session, targetConsumer.id, reason);
        }

        if (wasCurrent || (!clearOnlyIfCurrent && (!consumer || targetConsumer === activeConsumer))) {
            if (kind === 'video') {
                session.videoTrack = null;
                session.videoConsumer = null;
                session.videoConsumerId = null;
                session.currentVideoLayers = null;
                session.videoRtpProgressBaseline = null;
            } else {
                session.audioTrack = null;
                session.audioConsumer = null;
                session.audioConsumerId = null;
            }

            if (updateHandle && session.sourceHandle && !session.sourceHandle.closed) {
                session.sourceHandle._updateTracks({
                    videoTrack: session.videoTrack || null,
                    audioTrack: session.audioTrack || null
                });
            }
        }

        return { wasCurrent, consumerId };
    }

    _preserveWatchSessionDuringResize(session, reason = 'resize', consumer = null) {
        if (!session) {
            return false;
        }

        this._clearWatchSessionConsumerState(session, 'video', consumer, {
            updateHandle: true,
            clearOnlyIfCurrent: true,
            reason
        });
        this._updateWatchSessionLayerState(session, {
            currentVideoLayers: null
        });
        this._emitScreenViewLayersChanged(session);

        this.logger?.client?.info?.('[MultiRoomManager] Preserving watched screen share session during resize', {
            producerId: session.producerId,
            roomId: session.roomId,
            reason,
            hasAudioConsumer: Boolean(session.audioConsumerId),
            hasVideoConsumer: Boolean(session.videoConsumerId)
        });

        return true;
    }

    async _requestGhostVideoConsumerKeyFrame(scope, session, consumer, reason, options = {}) {
        return scope.run('_requestGhostVideoConsumerKeyFrame', async operation => {
            if (!session || consumer?.kind !== 'video' || !consumer?.id || consumer?.closed) {
                return false;
            }

            const now = Date.now();
            const lastRequestAtMs = Number(session.lastVideoKeyFrameRequestAtMs || 0);
            if (options.force !== true && (now - lastRequestAtMs) < 750) {
                return false;
            }

            session.lastVideoKeyFrameRequestAtMs = now;
            session.lastVideoKeyFrameRequestReason = reason || 'unknown';

                const requestData = {
                roomId: session.roomId,
                consumerId: consumer.id
            };

            try {
                const response = await operation.wait('_requestGhostVideoConsumerKeyFrame', () => this._requestWatchSocket(operation, 'requestConsumerKeyFrame', requestData, {
                    connectionLease: session.connectionLease
                }));
                if (response.event === MEDIA_OPERATION_REFUSED_EVENT) return decodeMediaOperationRefusalEnvelope(response, 'requestConsumerKeyFrame', requestData);
                this.logger?.client?.debug?.('[MultiRoomManager] Requested keyframe for watched video consumer', {
                    producerId: session.producerId,
                    consumerId: consumer.id,
                    reason
                });
                return true;
            } catch (error) {
                if (scope.isCancellation(error)) return false;
                throw error;
            }

        });
    }

    async _resumeGhostConsumer(scope, session, consumer) {
        return scope.run('_resumeGhostConsumer', async operation => {
            if (!session || !['audio', 'video'].includes(consumer?.kind) || !consumer?.id || consumer?.closed) {
                throw new Error('Watched media resume requires a live audio or video consumer');
            }
            const requestData = {
                roomId: session.roomId,
                consumerId: consumer.id,
                ghostPeerId: session.ghostPeerId,
                targetProducerId: session.producerId
            };
            const response = await operation.wait('_resumeGhostConsumer', () => this._requestWatchSocket(operation, GHOST_WATCH_OPERATIONS.resume.request, requestData, {
                connectionLease: session.connectionLease
            }));
            const result = decodeGhostWatchOperationEnvelope('resume', response, requestData);
            return result;

        });
    }

    async _promoteGhostVideoConsumer(scope, session, consumer) {
        return scope.run('_promoteGhostVideoConsumer', async operation => {
            if (!session || consumer?.kind !== 'video' || consumer?.closed) {
                return;
            }

            if (typeof consumer.setPriority === 'function') {
                try {
                    await operation.wait('_promoteGhostVideoConsumer', () => consumer.setPriority(1));
                } catch (error) {
                    if (operation.isCancellation(error)) throw error;
                    this.logger?.client?.warn?.('[MultiRoomManager] Could not set watched video consumer priority', {
                        producerId: session.producerId,
                        consumerId: consumer.id,
                        error: error?.message || error
                    });
                }
            }

            await this._requestGhostVideoConsumerKeyFrame(operation, session, consumer, 'consumer-attached');

        });
    }

    _emitScreenViewLayersChanged(session, consumerId = null) {
        if (!session) {
            return;
        }

        this.emit('screenViewLayersChanged', {
            producerId: session.producerId,
            consumerId: resolveEventConsumerId(consumerId, session),
            availableLayers: session.availableVideoLayers || null,
            currentLayers: session.currentVideoLayers,
            requestedLayers: session.requestedVideoLayers,
            preferredLayers: session.preferredVideoLayers
        }, error => {
            session.sourceHandle?._failVideoPresentationOwnerBinding(error);
            throw error;
        });
    }

    _resolveGhostVideoLayerSelection(session, consumer, rtpParameters = null, requestedLayers = undefined) {
        const availableVideoLayers = this._normalizeAvailableVideoLayers(session?.availableVideoLayers);
        if (!availableVideoLayers) {
            throw new Error('Ghost video layer selection requires producer-declared availableVideoLayers');
        }
        const normalizedRequestedLayers = resolveRequestedVideoLayers(
            session,
            requestedLayers,
            (layers) => this._normalizeLayerState(layers)
        );
        const derivedLayers = this._derivePreferredLayersFromAvailableVideoLayers(availableVideoLayers);
        const resolvedLayers = {
            spatialLayer: normalizedRequestedLayers?.spatialLayer ?? derivedLayers?.spatialLayer,
            temporalLayer: normalizedRequestedLayers?.temporalLayer ?? derivedLayers?.temporalLayer
        };

        if (availableVideoLayers) {
            if (Number.isInteger(resolvedLayers.spatialLayer)) {
                resolvedLayers.spatialLayer = Math.min(
                    Math.max(0, resolvedLayers.spatialLayer),
                    Math.max(0, availableVideoLayers.spatialLayers - 1)
                );
            }
            if (Number.isInteger(resolvedLayers.temporalLayer)) {
                const temporalLayerCount = this._getTemporalLayerCountForSpatialLayer(
                    availableVideoLayers,
                    resolvedLayers.spatialLayer
                );
                resolvedLayers.temporalLayer = Math.min(
                    Math.max(0, resolvedLayers.temporalLayer),
                    Math.max(0, (temporalLayerCount || 1) - 1)
                );
            }
        }

        if (!Number.isInteger(resolvedLayers.spatialLayer) || resolvedLayers.spatialLayer < 0) {
            throw new Error('Ghost video layer selection requires a non-negative spatialLayer');
        }

        if (!Number.isInteger(resolvedLayers.temporalLayer) || resolvedLayers.temporalLayer < 0) {
            throw new Error('Ghost video layer selection requires a non-negative temporalLayer');
        }

        return resolvedLayers;
    }

    async _requestGhostVideoLayerSelection(scope, session, consumer, requestedLayers, rtpParameters = null) {
        return scope.run('_requestGhostVideoLayerSelection', async operation => {
            if (!session) {
                throw new Error('Ghost video layer selection requires an active watch session');
            }

            if (consumer?.kind !== 'video' || !consumer?.id) {
                throw new Error('Ghost video layer selection requires a valid video consumer');
            }

            if (!session.roomId) {
                throw new Error('Ghost video layer selection requires session.roomId');
            }

            if (!session.ghostPeerId) {
                throw new Error('Ghost video layer selection requires session.ghostPeerId');
            }

            const resolvedLayers = this._resolveGhostVideoLayerSelection(
                session,
                consumer,
                rtpParameters,
                requestedLayers
            );

            const requestData = {
                roomId: session.roomId,
                ghostPeerId: session.ghostPeerId,
                consumerId: consumer.id,
                spatialLayer: resolvedLayers.spatialLayer,
                temporalLayer: resolvedLayers.temporalLayer
            };

            const response = await operation.wait('_requestGhostVideoLayerSelection', () => this._requestWatchSocket(operation, 'setConsumerPreferredLayers', requestData, {
                connectionLease: session.connectionLease
            }));
            if (response.event === MEDIA_OPERATION_REFUSED_EVENT) return decodeMediaOperationRefusalEnvelope(response, 'setConsumerPreferredLayers', requestData);
            const applied = response.data;
            if (applied?.consumerId !== consumer.id || applied.spatialLayer !== resolvedLayers.spatialLayer ||
                applied.temporalLayer !== resolvedLayers.temporalLayer) {
                throw new Error('Ghost video layer selection acknowledgement differs from the request');
            }
            operation.commit('video-layer-selection-request-complete', () => {
                this._updateWatchSessionLayerState(session, {
                    requestedVideoLayers: resolvedLayers,
                    preferredVideoLayers: resolvedLayers
                });
                this._emitScreenViewLayersChanged(session, consumer.id);
            });
            return resolvedLayers;

        });
    }

    async _applyGhostVideoLayerPreferences(scope, session, consumer) {
        return scope.run('_applyGhostVideoLayerPreferences', async operation => {
            if (consumer?.kind !== 'video') {
                return null;
            }

            const preferredLayers = resolveRequestedVideoLayers(
                session,
                session?.requestedVideoLayers,
                (layers) => this._normalizeLayerState(layers)
            ) || this._derivePreferredLayersFromAvailableVideoLayers(session?.availableVideoLayers);
            if (!preferredLayers) {
                throw new Error('Watched screen share video layer selection requires producer-declared availableVideoLayers');
            }

            return await this._requestGhostVideoLayerSelection(operation, session, consumer, preferredLayers, consumer.rtpParameters);

        });
    }

    handleGhostConsumerLayersChanged({ consumerId, spatialLayer, temporalLayer } = {}) {
        if (!consumerId) {
            return false;
        }

        const session = this._findSessionByConsumerId(consumerId);
        if (!session || session.videoConsumerId !== consumerId) {
            return false;
        }

        session.lastVideoLayersEvent = {
            spatialLayer: Number.isInteger(spatialLayer) ? spatialLayer : null,
            temporalLayer: Number.isInteger(temporalLayer) ? temporalLayer : null,
            receivedAtMs: Date.now()
        };
        session.videoLayersEventCount += 1;

        this._updateWatchSessionLayerState(session, {
            currentVideoLayers: { spatialLayer, temporalLayer }
        });

        this._emitScreenViewLayersChanged(session, consumerId);
        return true;
    }

    handleGhostConsumerPaused(context = {}) {
        return this._setWatchedProducerPaused(context, true);
    }

    handleGhostConsumerResumed(context = {}) {
        return this._setWatchedProducerPaused(context, false);
    }

    _setWatchedProducerPaused({
        consumerId,
        producerId,
        targetProducerId,
        roomId,
        ghostPeerId
    } = {}, producerPaused) {
        if (!consumerId || !producerId) {
            return false;
        }

        const session = this._resolveWatchSession(targetProducerId, roomId, ghostPeerId);
        const consumer = session?.videoConsumer || null;
        if (
            !session
            || session.videoConsumerId !== consumerId
            || consumer?.id !== consumerId
            || consumer?.producerId !== producerId
        ) {
            return false;
        }

        session.producerPaused = producerPaused;
        this.logger?.client?.debug?.('[MultiRoomManager] Watched screen producer paused state changed', {
            roomId: session.roomId,
            producerId: session.producerId,
            consumerId,
            producerPaused
        });
        this.emit('watchedProducerPausedStateChanged', {
            producerId: session.producerId,
            consumerId,
            producerPaused
        });
        return true;
    }

    // RTP-delivery diagnostics for a stalled watch. The producer-side
    // journal proves keyframes are emitted; this is the only client-side view
    // of whether they left the sender (server producer packets), traversed
    // the SFU (server consumer packets), and arrived/decoded locally
    // (inbound-rtp). Debug level — expected flow during stall recovery.
    async logWatchedVideoRtpDiagnostics(producerId, context) {
        const session = this._watchSessions.get(producerId);
        const consumer = session?.videoConsumer;
        if (!session || !consumer) {
            return null;
        }

        const transport = session.transport;
        let inboundVideoRtp = null;
        try {
            const statsReport = await normalizeMediaSdkOutcome(consumer.getStats(), transport, transport);
            if (statsReport?.disposition) {
                this.logger.client.debug('[MultiRoomManager] Watch diagnostics owner retired');
                return statsReport;
            }
            statsReport.forEach((report) => {
                if (report?.type !== 'inbound-rtp' || report.kind !== 'video') {
                    return;
                }
                inboundVideoRtp = {
                    packetsReceived: report.packetsReceived ?? null,
                    packetsLost: report.packetsLost ?? null,
                    bytesReceived: report.bytesReceived ?? null,
                    framesReceived: report.framesReceived ?? null,
                    framesDecoded: report.framesDecoded ?? null,
                    keyFramesDecoded: report.keyFramesDecoded ?? null,
                    framesDropped: report.framesDropped ?? null,
                    pliCount: report.pliCount ?? null,
                    nackCount: report.nackCount ?? null,
                    decoderImplementation: report.decoderImplementation ?? null,
                    lastPacketReceivedTimestamp: report.lastPacketReceivedTimestamp ?? null
                };
            });
        } catch (error) {
            inboundVideoRtp = { statsError: error?.message || String(error) };
        }

        const diagnostics = {
            context,
            producerId: session.producerId,
            consumerId: consumer.id,
            consumerPaused: consumer.paused === true,
            consumerClosed: consumer.closed === true,
            transportConnectionState: session.transport?.connectionState ?? null,
            inboundVideoRtp,
            serverMedia: this.getServerMediaStatsOwner()?.getLatestServerMediaSnapshot?.(producerId) ?? null
        };
        this.logger?.client?.debug?.('[MultiRoomManager] Watched video RTP diagnostics', diagnostics);
        return diagnostics;
    }

    captureWatchedVideoRtpProgressBaseline(producerId, { assertOperationLease }) {
        if (typeof assertOperationLease !== 'function') throw new Error('Watch baseline capture requires an operation lease');
        const session = this._watchSessions.get(producerId);
        return this._captureWatchedVideoRtpProgressBaseline(session, 'stall-rearm', assertOperationLease);
    }

    async _captureWatchedVideoRtpProgressBaseline(session, context, assertOperationLease = (stage) => session.backend.commit(stage, () => {})) {
        assertOperationLease('RTP baseline entry');
        session.backend.commit('RTP baseline entry', () => {});
        const consumer = session?.videoConsumer;
        if (!consumer || typeof consumer.getStats !== 'function') {
            throw new Error('Watch baseline capture requires an active video consumer');
        }
        const capture = {};
        session.videoRtpBaselineCapture = capture;
        session.videoRtpProgressBaseline = null;
        const transport = session.transport;
        const statsReport = await normalizeMediaSdkOutcome(consumer.getStats(), transport, transport);
        if (statsReport?.disposition) {
            this.logger.client.debug('[MultiRoomManager] Watch RTP baseline owner retired');
            return statsReport;
        }
        assertOperationLease('RTP baseline read complete');
        if (session.videoConsumer !== consumer || session.videoRtpBaselineCapture !== capture) {
            return false;
        }
        const reports = [];
        statsReport.forEach((report) => {
            if (report?.type === 'inbound-rtp' && report.kind === 'video') reports.push(report);
        });
        if (reports.length === 0) return false;
        if (reports.length !== 1 || ![reports[0].bytesReceived, reports[0].framesReceived].every((value) => Number.isFinite(value) && value >= 0)) {
            throw new Error(`Watch baseline capture requires one numeric inbound video report; count=${reports.length}, bytesType=${typeof reports[0]?.bytesReceived}, framesType=${typeof reports[0]?.framesReceived}`);
        }
        session.backend.commit('RTP baseline read complete', () => {
            session.videoRtpProgressBaseline = {
                atMs: Date.now(), bytesReceived: reports[0].bytesReceived, framesReceived: reports[0].framesReceived, context
            };
        });
        return true;
    }

    recoverStalledWatchVideo(producerId, options = {}) {
        const session = this._watchSessions.get(producerId);
        return this._recoverStalledWatchVideo(session, producerId, options).catch(error => {
            if (!session?.backend.isCancellation(error)) throw error;
            return { recovered: false, cancelled: true, reason: 'stale-operation-lease' };
        });
    }

    async _recoverStalledWatchVideo(session, producerId, {
        delayMs = 0,
        reason = '',
        assertOperationLease
    }) {
        if (!session || !session.videoConsumer) {
            return { recovered: false, reason: 'no-session-or-video-consumer' };
        }
        if (typeof assertOperationLease !== 'function') {
            throw new Error('recoverStalledWatchVideo requires assertOperationLease');
        }
        const assertRecoveryLease = (stage) => {
            assertOperationLease(`multi-room-recovery:${stage}`);
            session.backend.commit(`stall-recovery-${stage}`, () => {});
        };
        assertRecoveryLease('entry');

        const diagnostics = await this.logWatchedVideoRtpDiagnostics(
            producerId,
            `render-watchdog-stall-${delayMs}ms`
        );
        assertRecoveryLease('diagnostics-complete');
        const isLayerSwitchRecovery = reason === 'layer-switch';
        const frameProgressCheckpointMs = isLayerSwitchRecovery ? 3500 : 8000;
        const minimumFrameProgressBaselineAgeMs = isLayerSwitchRecovery ? 2500 : 6500;
        if (delayMs >= frameProgressCheckpointMs) {
            const baseline = session.videoRtpProgressBaseline;
            const bytesNow = Number(diagnostics?.inboundVideoRtp?.bytesReceived);
            const framesNow = Number(diagnostics?.inboundVideoRtp?.framesReceived);
            const baselineAgeMs = baseline ? Date.now() - baseline.atMs : 0;
            const minimumStalledByteDelta = Math.min(50000, Math.max(15000, Math.round(baselineAgeMs * (50000 / 6500))));
            const frameProgressStalled = baseline && (reason === 'stall-rearm'
                ? framesNow >= baseline.framesReceived && (framesNow - baseline.framesReceived) * 1000 <= baselineAgeMs * 5
                : (framesNow - baseline.framesReceived) === 0);
            const bytesWithoutFrames = Boolean(baseline) &&
                baselineAgeMs >= minimumFrameProgressBaselineAgeMs &&
                Number.isFinite(bytesNow) && Number.isFinite(framesNow) &&
                (bytesNow - baseline.bytesReceived) >= minimumStalledByteDelta &&
                frameProgressStalled;
            if (bytesWithoutFrames) {
                return {
                    recovered: false,
                    reason: framesNow === baseline.framesReceived ? 'bytes-without-frames' : 'bytes-with-low-frame-progress'
                };
            }
        }
        if (delayMs >= 15000) {
            const rtpNeverArrived = diagnostics?.inboundVideoRtp === null;
            const lastPacketAtMs = Number(diagnostics?.inboundVideoRtp?.lastPacketReceivedTimestamp);
            const rtpWentSilent = Number.isFinite(lastPacketAtMs) && (Date.now() - lastPacketAtMs) >= 6000;
            if (rtpNeverArrived || rtpWentSilent) {
                return {
                    recovered: false,
                    reason: rtpNeverArrived ? 'no-inbound-rtp' : 'inbound-rtp-silent'
                };
            }
        }

        const videoConsumer = session.videoConsumer;
        assertRecoveryLease('before-keyframe-request');
        const keyFrameRequested = await this._requestGhostVideoConsumerKeyFrame(
            session.backend,
            session,
            videoConsumer,
            `render-watchdog-stall-${delayMs}ms`,
            { force: reason !== 'stall-rearm' }
        );
        assertRecoveryLease('keyframe-request-complete');
        if (isMediaOperationRefusal(keyFrameRequested)) return { recovered: false, reason: keyFrameRequested.reason, refusal: keyFrameRequested };
        assertRecoveryLease('complete');
        return { recovered: keyFrameRequested, keyFrameRequested };
    }

    async setWatchedProducerVideoLayers(producerId, requestedLayers) {
        const session = this._watchSessions.get(producerId);
        if (!session) {
            throw new Error(`No watched producer session for producerId "${producerId}"`);
        }

        return await this._enqueueWatchSessionOperation(producerId, session, async (activeSession, operation) => {
            const resolvedLayers = this._resolveGhostVideoLayerSelection(
                activeSession,
                activeSession.videoConsumer,
                activeSession.videoConsumer?.rtpParameters,
                requestedLayers
            );


            if (activeSession.videoConsumer) {
                const selectionResult = await this._requestGhostVideoLayerSelection(
                    operation,
                    activeSession,
                    activeSession.videoConsumer,
                    resolvedLayers
                );
                operation.commit('layer-switch-baseline', () => void this._captureWatchedVideoRtpProgressBaseline(activeSession, 'layer-switch').catch((error) => {
                    this.logger?.client?.debug?.('[MultiRoomManager] Watched video RTP baseline capture failed', {
                        producerId: activeSession.producerId, context: 'layer-switch', error: error.message
                    });
                }));
                return selectionResult;
            }

            this._updateWatchSessionLayerState(activeSession, {
                requestedVideoLayers: resolvedLayers,
                preferredVideoLayers: resolvedLayers
            });
            this._emitScreenViewLayersChanged(activeSession);
            return resolvedLayers;
        }, session.backend);
    }

    setActiveVoiceSession(activeVoiceSession) {
        const previousAutoExpand = this._autoExpandSingleWatchedShareEnabled;
        this.activeVoiceSession = activeVoiceSession;
        this._autoExpandSingleWatchedShareEnabled = activeVoiceSession?.options?.autoExpandSingleWatchedShareEnabled !== false;

        if (previousAutoExpand !== this._autoExpandSingleWatchedShareEnabled) {
            this._dispatchScreenViewLayoutPreference('active-voice-session-updated');
        }
    }

    _dispatchScreenViewLayoutPreference(reason = 'unknown') {
        const watchedCount = this._watchSessions.size;
        const activeSession = watchedCount === 1
            ? Array.from(this._watchSessions.values())[0]
            : null;
        const payload = {
            reason,
            watchedCount,
            activeRoomId: activeSession?.roomId || null,
            activeProducerId: activeSession?.producerId || null,
            shouldAutoExpand: this._autoExpandSingleWatchedShareEnabled && watchedCount === 1,
            featureEnabled: this._autoExpandSingleWatchedShareEnabled,
            occurredAt: new Date().toISOString()
        };

        const signature = [
            payload.watchedCount,
            payload.activeRoomId || '',
            payload.activeProducerId || '',
            payload.shouldAutoExpand ? '1' : '0',
            payload.featureEnabled ? '1' : '0'
        ].join(':');

        if (signature === this._lastScreenViewLayoutPreferenceSignature) {
            return;
        }

        this._lastScreenViewLayoutPreferenceSignature = signature;
        this.emit('screenViewLayoutPreference', payload);

        try {
            const event = this.createCustomEvent('screenShareAutoExpandPreference', {
                detail: payload
            });
            this.dispatchWindowEvent(event);
        } catch (error) {
            this.logger?.client?.warn?.('[MultiRoomManager] Failed to dispatch layout preference', error);
        }
    }

    _getPendingGhostConsumerKey(targetProducerId, roomId) {
        if (targetProducerId) {
            return `producer:${targetProducerId}`;
        }
        return `room:${roomId || 'unknown'}`;
    }

    _queuePendingGhostConsumer(roomId, consumerInfo) {
        const key = this._getPendingGhostConsumerKey(consumerInfo?.targetProducerId, roomId);
        const queued = this._pendingGhostConsumers.get(key) || [];
        queued.push(consumerInfo);
        this._pendingGhostConsumers.set(key, queued);
    }

    _takePendingGhostConsumers(producerId, roomId) {
        const pending = [];
        const keys = [
            this._getPendingGhostConsumerKey(producerId, roomId),
            this._getPendingGhostConsumerKey(null, roomId)
        ];

        for (const key of keys) {
            const queued = this._pendingGhostConsumers.get(key);
            if (Array.isArray(queued) && queued.length > 0) {
                pending.push(...queued);
            }
            this._pendingGhostConsumers.delete(key);
        }
        return pending;
    }

    _isWatchSessionCurrent(session) {
        return Boolean(
            session
            && this._watchSessions.get(session.producerId) === session
            && session.tearingDown !== true
            && !session.backend.retired
        );
    }

    _resolveWatchSession(targetProducerId, roomId, ghostPeerId = null) {
        const normalizedProducerId = typeof targetProducerId === 'string'
            ? targetProducerId
            : '';
        const normalizedRoomId = typeof roomId === 'string' ? roomId : '';
        const normalizedGhostPeerId = typeof ghostPeerId === 'string'
            ? ghostPeerId
            : '';
        if (!normalizedProducerId || !normalizedRoomId || !normalizedGhostPeerId) {
            return null;
        }

        const session = this._watchSessions.get(normalizedProducerId) || null;
        if (
            !this._isWatchSessionCurrent(session)
            || session.roomId !== normalizedRoomId
            || session.ghostPeerId !== normalizedGhostPeerId
        ) {
            this.logger?.client?.debug?.('[MultiRoomManager] Ignoring ghost event outside the active watch context', {
                targetProducerId: normalizedProducerId,
                roomId: normalizedRoomId,
                ghostPeerId: normalizedGhostPeerId,
                expectedRoomId: session?.roomId || null,
                expectedGhostPeerId: session?.ghostPeerId || null
            });
            return null;
        }

        return session;
    }
    _resolveIncomingGhostConsumerSession(targetProducerId, roomId, ghostPeerId) {
        const normalizedProducerId = typeof targetProducerId === 'string'
            ? targetProducerId
            : '';
        const normalizedRoomId = typeof roomId === 'string' ? roomId : '';
        const normalizedGhostPeerId = typeof ghostPeerId === 'string'
            ? ghostPeerId
            : '';
        if (!normalizedProducerId || !normalizedRoomId || !normalizedGhostPeerId) {
            return null;
        }

        const session = this._watchSessions.get(normalizedProducerId) || null;
        if (
            !this._isWatchSessionCurrent(session)
            || session.roomId !== normalizedRoomId
            || (
                session.ghostPeerId
                && session.ghostPeerId !== normalizedGhostPeerId
            )
            || (
                !session.ghostPeerId
                && session.watchStarting !== true
            )
        ) {
            this.logger?.client?.debug?.('[MultiRoomManager] Ignoring ghost consumer outside the active watch context', {
                targetProducerId: normalizedProducerId,
                roomId: normalizedRoomId,
                ghostPeerId: normalizedGhostPeerId,
                expectedRoomId: session?.roomId || null,
                expectedGhostPeerId: session?.ghostPeerId || null
            });
            return null;
        }

        if (!session.ghostPeerId) {
            session.ghostPeerId = normalizedGhostPeerId;
        }
        return session;
    }


    _enqueueWatchSessionOperation(producerId, session, operation, scope) {
        const previous = session.consumeOperationChain || Promise.resolve();
        const current = previous
            .catch(() => {})
            .then(async () => {
                const latestSession = this._watchSessions.get(producerId);
                if (!latestSession || latestSession !== session) {
                    return null;
                }
                return scope.run('ghost-consumer', owner => operation(latestSession, owner));
            });

        session.consumeOperationChain = current;

        return current.finally(() => {
            if (!scope.retired && session.consumeOperationChain === current) {
                scope.commit('ghost-consumer-complete', () => { session.consumeOperationChain = null; });
            }
        });
    }

    _buildProducerName(session) {
        return resolveProducerDisplayName(session);
    }

    _ensureSourceHandle(producerId, session) {
        if (!session?.videoConsumer && !session?.videoTrack) {
            return { handle: null, created: false };
        }

        if (session.sourceHandle && !session.sourceHandle.closed) {
            return {
                handle: session.sourceHandle,
                created: false
            };
        }

        const handle = new ScreenWatchSourceHandle({
            producerId,
            roomId: session.roomId,
            roomName: session.roomName,
            peerDisplayName: resolveProducerDisplayName(session),
            backend: 'watch',
            onClose: (reason = 'closed') => {
                this._observeWatchLifecycleCleanup(session, reason, () => this._teardownGhostBackend(producerId, reason, {
                    emitStopped: true, expectedSession: session
                }));
            }
        });

        session.sourceHandle = handle;
        if (session.lifecycleState) {
            handle._updateLifecycle?.(session.lifecycleState);
        }
        return {
            handle,
            created: true
        };
    }

    async _notifySourceHandleTrackUpdate(scope, session, handle) {
        return scope.run('source-handle-track-update', async () => {
            if (!handle || handle.closed) {
                return;
            }

            session.videoTrack = session.videoConsumer?.track || null;
            session.audioTrack = session.audioConsumer?.track || null;

            this._bindSourceHandleConsumer(session, handle, session.videoConsumer || null, 'video');
            this._bindSourceHandleConsumer(session, handle, session.audioConsumer || null, 'audio');

            handle._updateTracks({
                videoTrack: session.videoTrack,
                audioTrack: session.audioTrack
            });
        });
    }

    _applyGhostVideoPlaybackHints(consumer) {
        if (!consumer?.rtpReceiver || consumer.kind !== 'video') {
            return;
        }

        try {
            consumer.rtpReceiver.playoutDelayHint = 0.05;
        } catch (error) {
            this.logger?.client?.warn?.('[MultiRoomManager] Could not set watch playoutDelayHint', error?.message || error);
        }

        try {
            consumer.rtpReceiver.jitterBufferTarget = 50;
        } catch (error) {
            this.logger?.client?.warn?.('[MultiRoomManager] Could not set watch jitterBufferTarget', error?.message || error);
        }
    }

    _applyGhostVideoTrackHints(consumer) {
        if (!consumer?.track || consumer.kind !== 'video') {
            return;
        }

        try {
            consumer.track.contentHint = 'detail';
        } catch (error) {
            this.logger?.client?.warn?.('[MultiRoomManager] Could not set watch video contentHint', error?.message || error);
        }
    }

    _bindSourceHandleConsumer(session, handle, consumer, kind) {
        if (!session || !handle || handle.closed || !consumer) {
            return;
        }

        const consumerBindings = session.sourceHandleConsumerBindings || new Map();
        const bindingKey = `${kind}:${consumer.id}`;
        if (consumerBindings.has(bindingKey)) {
            session.sourceHandleConsumerBindings = consumerBindings;
            return;
        }

        const endReason = kind === 'audio'
            ? 'audio consumer ended'
            : 'consumer ended';
        const retire = (reason) => {
            if (!this._isWatchSessionCurrent(session)) return;
            const terminal = kind !== 'audio' && !this._shouldSuppressResizeTeardown(session, reason);
            this._observeWatchLifecycleCleanup(session, reason, () => {
                if (terminal) return this._cleanupGhostSession(session.producerId, reason, session);
                return this._clearWatchSessionConsumerState(session, kind, consumer, {
                    updateHandle: true, clearOnlyIfCurrent: true, reason
                });
            }, { terminal });
        };
        const onTransportClose = () => retire('transport closed');
        const onTrackEnded = () => retire(endReason);

        consumer.on?.('transportclose', onTransportClose);
        consumer.track?.addEventListener?.('ended', onTrackEnded);

        consumerBindings.set(bindingKey, {
            consumer,
            onTransportClose,
            onTrackEnded
        });
        session.sourceHandleConsumerBindings = consumerBindings;
        session.consumerOwners.get(consumer.id).scope.adopt('binding', bindingKey, () => this._detachSourceHandleConsumerBinding(session, kind, consumer.id));
    }

    async _dischargeWatchStop(session, obligation) {
        if (isMediaOperationRefusal(session.admissionResult)) {
            obligation.state = 'not-admitted';
            return;
        }
        const data = {
            roomId: session.roomId,
            producerId: session.producerId,
            watchRequestId: session.requestId,
            ghostPeerId: session.ghostPeerId
        };
        try {
            const response = await this.requestSocket('stopWatchingScreen', data, { connectionLease: session.connectionLease });
            const ack = response?.data;
            if (response.event === MEDIA_OPERATION_REFUSED_EVENT) {
                obligation.state = 'pending';
                obligation.ack = decodeMediaOperationRefusalEnvelope(response, 'stopWatchingScreen', data);
                return;
            }
            assertExactScreenWatchStopResult(ack);
            if (response?.event !== 'stopWatchingScreenAck'
                || !ack || Object.keys(ack).length !== 5
                || Object.entries(data).some(([key, value]) => ack[key] !== value)
                || !['stopped', 'already-retired', 'superseded'].includes(ack.outcome)) {
                throw new Error('stopWatchingScreen acknowledgement identity is invalid');
            }
            obligation.state = 'acknowledged';
            obligation.ack = ack;
            session.remoteConsumerRefusals.clear();
            this._pendingWatchRetirements.delete(session);
            if (session.retirementDisposition === 'disposal-pending' && session.backend.snapshot().pendingAcquisitions.length === 0) session.retirementDisposition = 'disposed';
        } catch (error) {
            obligation.state = session.connectionLease.isCancellation(error) ? 'connection-lost' : 'failed';
            if (obligation.state === 'failed') {
                obligation.error = error;
                throw error;
            }
        }
    }
    _observeWatchLifecycleCleanup(session, reason, operation, { terminal = true } = {}) {
        if (!session) return Promise.resolve(false);
        if (terminal && session.lifecycleRetirementPromise) return session.lifecycleRetirementPromise;
        let promise;
        try { promise = Promise.resolve(operation()); } catch (error) { promise = Promise.reject(error); }
        if (terminal) session.lifecycleRetirementPromise = promise;
        session.lifecycleCleanupTasks ||= new Set();
        session.lifecycleCleanupTasks.add(promise);
        const observed = promise.then(() => {
            session.lifecycleCleanupTasks.delete(promise);
        }, error => {
            session.lifecycleCleanupFailure = error;
            this._recordWatchStartupError('watch-lifecycle-cleanup-failed', error, {
                producerId: session.producerId, roomId: session.roomId,
                startupGeneration: session.startupGeneration, reason
            });
            if (!claimOwnerFailureReport(error)) return;
            this.logger?.client?.error?.('[MultiRoomManager] Watch lifecycle cleanup failed', error);
            this.emit('watchCleanupFailed', {
                producerId: session.producerId, roomId: session.roomId, backendSession: session,
                startupGeneration: session.startupGeneration, reason, error
            });
        });
        observed.catch(error => {
            session.lifecycleFailureReportingError = error;
            this.logger?.client?.error?.('[MultiRoomManager] Watch cleanup failure reporting failed', error);
        });
        return promise;
    }


    _openWatchBackend(session) {
        const backend = session.watchScope.child('watch-backend', {
            stop: reason => this._stopWatchPresentation(session, reason)
        });
        this._watchBackendRetirements.set(backend.scope, backend.retire);
        session.backend = backend.scope;
        session.consumerOwners = new Map();
        backend.scope.adopt('watch-local-media', session, () => this._disposeWatchLocalMedia(session));
        return session;
    }

    _stopWatchPresentation(session, reason) {
        session.consumeOperationChain = null;
        if (!session.teardownPromise) {
            this._observeWatchLifecycleCleanup(session, reason, () => this._teardownGhostBackend(session.producerId, session.connectionLease.retired ? 'connection-retired' : reason, {
                expectedSession: session, emitStopped: session.receipt?.status === 'admitted'
            }));
        }
        this.emit('watchRetiring', { backendSession: session, reason: session.retirementReason ?? 'watch-replaced' });
        if (session.sourceHandle && !session.sourceHandle.closed) session.sourceHandle._end(session.teardownReason);
    }

    _disposeWatchLocalMedia(session) {
        const failures = [];
        session.consumerOwners.clear();
        for (const field of ['unregisterRoomKeyEndpoint', 'unregisterRoomOperation']) {
            try { session[field]?.(); } catch (error) { failures.push(error); }
            session[field] = null;
        }
        try { session.transport?.close(); } catch (error) { failures.push(error); }
        if (failures.length) throw new AggregateError(failures, `Ghost watch local media retirement failed for producer ${session.producerId}`);
    }

    _retireWatchTarget(session) {
        return this._observeWatchLifecycleCleanup(session, 'target-unavailable', () => this._teardownGhostBackend(session.producerId, 'target-unavailable', {
            expectedSession: session, emitStopped: session.receipt?.status === 'admitted'
        }));
    }

    async _completeRetiredWatchTarget(session) {
        await this._retireWatchTarget(session);
        const refusal = session.refusal ?? session.admissionResult;
        return { receipt: this._createWatchReceipt(session, refusal?.disposition === 'refused' || (isMediaOperationRefusal(refusal) && refusal.reason !== 'target-unavailable') ? 'refused' : 'retired-target', refusal), handle: null };
    }

    _handleWatchRoomKeysEnded(session, cause) {
        this.logger?.client?.debug?.('[MultiRoomManager] Watch room media keys ended', {
            producerId: session.producerId, roomId: session.roomId, cause
        });
        this._teardownGhostBackend(session.producerId, cause === 'removed' ? 'access-revoked' : 'room-retired', {
            expectedSession: session
        }).catch(error => {
            if (claimOwnerFailureReport(error)) this.logger?.client?.error?.('[MultiRoomManager] Watch teardown after room media keys ended failed', error);
        });
    }

    _teardownGhostBackend(producerId, reason = 'unknown', options = {}) {
        const { emitStopped = true, expectedSession = null } = options;
        const session = expectedSession || this._watchSessions.get(producerId);
        if (!session) return Promise.resolve(false);
        if (session.teardownPromise) return session.teardownPromise;
        session.tearingDown = true;
        if (isWatchRetirementReason(reason)) session.retirementReason ||= reason;
        if (reason === 'connection-reset') session.retirementReason ||= 'connection-retired';
        session.teardownReason = reason;
        const failures = [];
        if (session.lifecycleCleanupFailure) failures.push(session.lifecycleCleanupFailure);
        let resolveTeardown;
        let rejectTeardown;
        session.teardownPromise = new Promise((resolve, reject) => { resolveTeardown = resolve; rejectTeardown = reject; });
        const backendRetirement = this._watchBackendRetirements.get(session.backend)(session.retirementReason || reason);
        (async () => {
            const [{ disposition, bodyFailures, disposerFailures }, remoteConsumers] = await Promise.all([backendRetirement,
                Promise.allSettled([...session.remoteConsumers.keys()].map(id => this._retireGhostConsumer(session, id, reason)))]);
            for (const failure of bodyFailures.filter(failure => {
                const record = claimOwnerFailureReport(failure);
                const original = claimOwnerFailureReport(failure.error);
                return record && original;
            })) {
                this._recordWatchStartupError('watch-backend-work-failed', failure.error, { producerId, operation: failure.stage });
                this.logger?.client?.error?.('[MultiRoomManager] Watch backend work failed during retirement', failure.error);
            }
            const remoteFailures = remoteConsumers.filter(result => result.status === 'rejected').map(result => result.reason);
            this._reportWatchFailures(session, reason, disposerFailures, remoteFailures);
            failures.push(...disposerFailures.map(failure => failure.error), ...remoteFailures);
            if (failures.length) {
                session.localRetirementFailure = new AggregateError(failures, `Ghost watch teardown failed for producer ${producerId}`);
                claimOwnerFailureReport(session.localRetirementFailure);
                throw session.localRetirementFailure;
            }
            if (session.stopObligation?.state === 'acknowledged') session.remoteConsumerRefusals.clear();
            const pending = session.stopObligation?.state === 'pending' || session.remoteConsumerRefusals.size > 0;
            session.retirementDisposition = pending ? 'disposal-pending' : disposition;
            if (pending) this._pendingWatchRetirements.add(session);
            if (this._watchSessions.get(producerId) === session) {
                this._watchSessions.delete(producerId);
                this._pendingGhostConsumers.delete(this._getPendingGhostConsumerKey(producerId, session.roomId));
                this._dispatchScreenViewLayoutPreference(`screen-watch-stopped:${reason}`);
                if (emitStopped) this.emit('screenViewStopped', {
                    roomId: session.roomId, roomName: session.roomName, producerId, reason
                });
            }
            return true;
        })().then(resolveTeardown, rejectTeardown);
        return session.teardownPromise;
    }

    _createWatchReceipt(session, status, result = null) {
        const receipt = Object.freeze({
            version: 1,
            requestId: session.requestId,
            connectionGeneration: session.connectionGeneration,
            status,
            result,
            retirement: status === 'admitted' ? null : Object.freeze({
                startupGeneration: session.startupGeneration,
                reason: isMediaOperationRefusal(result) ? result.reason : status === 'retired-target' ? 'target-unavailable' : session.retirementReason,
                cleanup: watchRetirementCleanup(session.retirementDisposition)
            })
        });
        session.receipt = receipt;
        return receipt;
    }

    async _cleanupGhostSession(producerId, reason = 'unknown', expectedSession = null) {
        const session = this._watchSessions.get(producerId) || null;
        if (!session || (expectedSession && session !== expectedSession)) {
            return false;
        }
        if (this._shouldSuppressResizeTeardown(session, reason)) {
            return this._preserveWatchSessionDuringResize(session, reason);
        }

        return this._teardownGhostBackend(producerId, reason, {
            emitStopped: true,
            expectedSession: session
        });
    }

    _findSessionByConsumerId(consumerId) {
        if (!consumerId) {
            return null;
        }

        for (const session of this._watchSessions.values()) {
            for (const consumer of session.consumers || []) {
                if (consumer?.id === consumerId) {
                    return session;
                }
            }
        }

        return null;
    }

    async createGhostConnection(session, operation) {
        const { roomId, producerId } = session;
        this._watchStartupDiagnostics = {
            ...this._watchStartupDiagnostics,
            ghostConnectionStartCount: this._watchStartupDiagnostics.ghostConnectionStartCount + 1
        };
        this._recordWatchStartupDiagnostic('ghost-connection-start', {
            roomId,
            producerId,
            hasActiveVoiceSession: Boolean(this.activeVoiceSession)
        });
        let transport = null;
        let ghostPeerId = null;

        try {
            const watcherDevice = await this._ensureWatcherDevice(roomId, session, operation);
            if (isMediaOperationRefusal(watcherDevice)) {
                operation.commit('watch-capabilities-refused', () => { session.admissionResult = watcherDevice; });
                return { transport: null, ghostPeerId: null };
            }
            if (!watcherDevice.rtpCapabilities || typeof watcherDevice.rtpCapabilities !== 'object') {
                throw new Error('watchScreenShare requires watcher rtpCapabilities');
            }
            const mediaEncryptionManager = this.getMediaEncryptionManager();
            if (!mediaEncryptionManager || typeof mediaEncryptionManager.enterRoom !== 'function'
                || typeof mediaEncryptionManager.registerRoomEndpoint !== 'function') {
                throw new Error('watchScreenShare requires MediaEncryptionManager');
            }
            const watcherDeviceId = mediaEncryptionManager.getLocalDeviceId();
            this._recordWatchStartupDiagnostic('media-room-keys-start', {
                roomId,
                producerId,
                watcherDeviceId
            });
            const roomKeys = await operation.wait('createGhostConnection-2', () => mediaEncryptionManager.enterRoom(session.mediaRoomId));
            if (roomKeys.disposition === 'refused') {
                operation.commit('watch-room-keys-refused', () => { session.admissionResult = roomKeys; });
                return { transport: null, ghostPeerId: null };
            }
            session.unregisterRoomKeyEndpoint = operation.commit('media-room-keys-ready', () => mediaEncryptionManager.registerRoomEndpoint({
                roomId: session.mediaRoomId,
                roomIncarnationId: roomKeys.roomIncarnationId,
                mlsGroupId: roomKeys.mlsGroupId,
                close: cause => this._handleWatchRoomKeysEnded(session, cause)
            }));
            this._recordWatchStartupDiagnostic('media-room-keys-ready', {
                roomId,
                producerId,
                watcherDeviceId
            });
            const requestData = { roomId, producerId, watcherDeviceId, rtpCapabilities: watcherDevice.rtpCapabilities };
            this._recordWatchStartupDiagnostic('watch-screen-share-request-start', {
                roomId,
                producerId,
                via: 'socket'
            });
            const requestOptions = {
                connectionLease: session.connectionLease,
                onRegistered: requestId => operation.commit('watch-request-registered', () => {
                    session.requestId = requestId;
                    session.stopObligation = operation.adopt('stop-watching', { state: 'owed', ack: null, error: null },
                        obligation => this._dischargeWatchStop(session, obligation));
                })
            };
            const response = await operation.wait('createGhostConnection-3', () => this._requestWatchSocket(operation, 'watchScreenShare', requestData, requestOptions).then(response => {
                const decoded = decodeScreenWatchAdmissionEnvelope(response, {
                    roomId, producerId, watcherDeviceId, connectionGeneration: session.connectionGeneration
                });
                if (decoded.requestId !== session.requestId) throw new Error('Watch response request identity mismatch');
                if (!isMediaOperationRefusal(decoded.result) && session.ghostPeerId && session.ghostPeerId !== decoded.result.ghostPeerId) {
                    throw new Error('Ghost consumer identity does not match the watch startup response');
                }
                operation.commit('watch-admission-answer', () => {
                    session.admissionResult = decoded.result;
                    session.ghostPeerId = isMediaOperationRefusal(decoded.result) ? session.ghostPeerId : decoded.result.ghostPeerId;
                });
                return response;
            }));
            ghostPeerId = session.ghostPeerId;
            if (isMediaOperationRefusal(session.admissionResult)) return { transport: null, ghostPeerId };
            this._recordWatchStartupDiagnostic('watch-screen-share-request-complete', {
                roomId,
                producerId,
                hasTransport: Boolean(response?.data?.transport),
                ghostPeerId: ghostPeerId || null
            });

            if (!response?.data?.transport) {
                throw new Error('Server did not provide transport options for ghost peer connection');
            }
            if (!ghostPeerId) {
                throw new Error('Server did not provide a ghostPeerId for ghost peer connection');
            }

            const transportOptions = response.data.transport;
            const device = watcherDevice.device;
            if (!device?.loaded) {
                throw new Error('watchScreenShare requires an initialized watcher MediaSoup device');
            }

            transport = operation.commit('ghost-transport-created', () => {
                session.transport = device.createRecvTransport({
                    id: transportOptions.id,
                    roomId,
                    iceParameters: transportOptions.iceParameters,
                    iceCandidates: transportOptions.iceCandidates,
                    dtlsParameters: {
                        ...(transportOptions.dtlsParameters || {}),
                        role: 'auto'
                    },
                    iceServers: [],
                    operationScope: operation,
                    additionalSettings: {
                        encodedInsertableStreams: true
                    }
                });
                return session.transport;
            });

            transport.on('connect', ({ dtlsParameters }, callback, errback) => {
                const connectData = { roomId, ghostPeerId, targetProducerId: producerId, transportId: transport.id, dtlsParameters };

                try {
                    const connecting = operation.run('ghost-transport-connect', async operation => {
                        if (session.transport !== transport || session.ghostPeerId !== ghostPeerId) {
                            throw new Error('Ghost transport connect context does not match its live watch');
                        }
                        const response = await operation.wait('createGhostConnection-4', () => this._requestWatchSocket(operation, GHOST_WATCH_OPERATIONS.connect.request, connectData, {
                            connectionLease: session.connectionLease
                        }));
                        const result = decodeGhostWatchOperationEnvelope('connect', response, connectData);
                        if (isMediaOperationRefusal(result)) return result;
                        if (session.transport !== transport || session.ghostPeerId !== ghostPeerId) {
                            throw new Error('Ghost transport connect result does not match its live watch');
                        }
                        operation.commit('ghost-transport-connect-complete', () => callback());
                        return result;
                    });
                    connecting.then(result => {
                        if (!isMediaOperationRefusal(result)) return;
                        try {
                            operation.commit('watch-connect-refused', () => {
                                session.refusal = result;
                                this._retireWatchTarget(session);
                            });
                            operation.commit('watch-connect-refused-retired', () => { throw new TypeError('Refused watch transport owner remained active'); });
                        } catch (error) {
                            if (operation.isCancellation(error)) this.logger.client.debug('[MultiRoomManager] Watch connect owner retired', { reason: result.reason });
                            errback(error);
                        }
                    }, error => {
                        if (operation.isCancellation(error)) this.logger.client.debug('[MultiRoomManager] Watch connect owner retired');
                        errback(error);
                    });
                } catch (error) {
                    errback(error);
                }
            });

            transport.on('connectionstatechange', (state) => {
                this._recordWatchStartupDiagnostic('ghost-transport-connection-state', {
                    roomId,
                    producerId,
                    transportId: transport.id,
                    state
                });
                if (
                    state !== 'failed'
                    || !this._isWatchSessionCurrent(session)
                    || session.transport !== transport
                    || session.ghostPeerId !== ghostPeerId
                ) {
                    return;
                }
                this._observeWatchLifecycleCleanup(session, 'ICE failed', () => this._cleanupGhostSession(session.producerId, 'ICE failed', session));
            });

            this._watchStartupDiagnostics = {
                ...this._watchStartupDiagnostics,
                ghostConnectionSuccessCount: this._watchStartupDiagnostics.ghostConnectionSuccessCount + 1
            };
            this._recordWatchStartupDiagnostic('ghost-connection-complete', {
                roomId,
                producerId,
                ghostPeerId,
                transportId: transport.id
            });
            return { transport, ghostPeerId };
        } catch (error) {
            if (operation.isCancellation(error)) {
                this.logger.client.debug('[MultiRoomManager] Ghost connection owner retired');
                throw error;
            }
            this._watchStartupDiagnostics = {
                ...this._watchStartupDiagnostics,
                ghostConnectionErrorCount: this._watchStartupDiagnostics.ghostConnectionErrorCount + 1
            };
            this._recordWatchStartupError('ghost-connection-error', error, {
                roomId,
                producerId
            });
            throw error;
        }
    }

    async _notifyServerGhostConsumerClosed(consumerId, reason, requestOptions) {
        try {
            const response = await this.requestSocket('closeConsumer', { consumerId }, requestOptions);
            if (response.event === MEDIA_OPERATION_REFUSED_EVENT) return decodeMediaOperationRefusalEnvelope(response, 'closeConsumer', { consumerId });
        } catch (error) {
            if (requestOptions.connectionLease?.isCancellation(error)) return;
            throw error;
        }
        this._recordWatchStartupDiagnostic('discarded-ghost-consumer-closed', { consumerId, reason });
    }

    async _createEncryptedGhostConsumerOptions(consumerOptions, attachState, activeSession, claimedUserIds, operation) {
        const mediaEncryptionManager = this.getMediaEncryptionManager();
        const mediaTransformController = this.getMediaTransformController();
        if (
            !mediaEncryptionManager ||
            typeof mediaEncryptionManager.requireMetadataFromAppData !== 'function' ||
            typeof mediaEncryptionManager.whenRoomKeysReady !== 'function'
        ) {
            throw new Error('Ghost screen watch requires MediaEncryptionManager');
        }
        if (!mediaTransformController || typeof mediaTransformController.attachReceiverTransform !== 'function'
            || typeof mediaTransformController.whenTransformWorkerReady !== 'function') {
            throw new Error('Ghost screen watch requires MediaTransformController');
        }
        const metadata = mediaEncryptionManager.requireMetadataFromAppData(consumerOptions.appData);
        if (
            metadata.mediaSurfaceType !== 'screen_share'
            || metadata.mediaSurfaceId !== activeSession.producerId
            || metadata.roomId !== activeSession.mediaRoomId
        ) {
            throw new Error('Ghost consumer media binding does not match the requested screen watch');
        }

        const normalizedClaimedUserIds = claimedUserIds
            .filter((userId) => typeof userId === 'string' && userId.trim() !== '')
            .map((userId) => userId);
        const producerOwnerUserId = normalizedClaimedUserIds[0] ?? '';
        if (!producerOwnerUserId || normalizedClaimedUserIds.some((userId) => userId !== producerOwnerUserId)) {
            throw new Error('Ghost consumer producer owner identity is missing or inconsistent');
        }
        await operation.wait('_createEncryptedGhostConsumerOptions-1', () => mediaEncryptionManager.whenRoomKeysReady(activeSession.mediaRoomId));
        await operation.wait('ghost-consumer-transform-worker-ready', () => mediaTransformController.whenTransformWorkerReady());
        operation.commit('ghost-consumer-room-keys-ready', () => { activeSession.authenticatedSenderUserId = producerOwnerUserId; });

        const codec = this._resolveGhostConsumerCodec(consumerOptions.rtpParameters, consumerOptions.kind);
        const negotiatedH264 = codec.mimeType.toLowerCase() === 'video/h264'
            ? normalizeNegotiatedH264(codec, consumerOptions.rtpParameters.encodings)
            : null;
        return {
            ...consumerOptions,
            onRtpReceiver: (receiver) => {
                attachState.pending = (async () => {
                try {
                    operation.commit('watch-session-receiver-transform-attach', () => operation.adopt('transform', mediaTransformController.attachReceiverTransform({
                        receiver,
                        metadata,
                        onTerminal: outcome => {
                            if (this._watchSessions.get(activeSession.producerId) !== activeSession || activeSession.authenticationTerminal) return Promise.resolve(false);
                            activeSession.authenticationTerminal = outcome;
                            return this._retireWatchTarget(activeSession);
                        },
                        producerOwnerUserId,
                        negotiatedH264,
                        producerId: activeSession.producerId,
                        kind: consumerOptions.kind,
                        codec,
                        surfaceType: metadata.mediaSurfaceType,
                        consumerId: consumerOptions.id,
                        roomId: activeSession.roomId
                    }), attachmentId => mediaTransformController.detachTransform(attachmentId, 'consumer-retired')));
                } catch (error) {
                    if (!operation.isCancellation(error)) attachState.error = error;
                }
                })();
                return attachState.pending;
            }
        };
    }

    _resolveGhostConsumerCodec(rtpParameters, kind) {
        if (!rtpParameters || typeof rtpParameters !== 'object') {
            throw new Error('Ghost consumer RTP parameters are required for media encryption');
        }
        if (!Array.isArray(rtpParameters.codecs) || rtpParameters.codecs.length === 0) {
            throw new Error('Ghost consumer codec parameters are required for media encryption');
        }
        const primaryCodec = rtpParameters.codecs.find((codec) => {
            const mimeType = typeof codec?.mimeType === 'string' ? codec.mimeType.toLowerCase() : '';
            return mimeType && !mimeType.endsWith('/rtx');
        });
        if (!primaryCodec) {
            throw new Error('Ghost consumer primary codec is required for media encryption');
        }
        if (kind === 'audio' && primaryCodec.mimeType.toLowerCase() !== 'audio/opus') {
            throw new Error('Encrypted ghost audio consumers require Opus');
        }
        return primaryCodec;
    }

    _retireGhostConsumer(session, consumerId, reason) {
        let retirement = session.remoteConsumers.get(consumerId);
        if (!retirement) {
            retirement = this._notifyServerGhostConsumerClosed(consumerId, reason, { connectionLease: session.connectionLease }).then(result => {
                if (isMediaOperationRefusal(result)) session.remoteConsumerRefusals.set(consumerId, result);
                return result;
            });
            session.remoteConsumers.set(consumerId, retirement);
        }
        return retirement;
    }

    async handleGhostConsumer(roomId, consumerInfo) {
        const connectionSocket = this.getConnectionSocket();
        const connectionGeneration = this.getConnectionGeneration();
        const targetProducerId = consumerInfo?.targetProducerId || null;
        const incomingGhostPeerId = typeof consumerInfo?.ghostPeerId === 'string'
            ? consumerInfo.ghostPeerId
            : '';
        const session = this._resolveIncomingGhostConsumerSession(
            targetProducerId,
            roomId,
            incomingGhostPeerId
        );
        this._debugGhostConsumer('[MultiRoomManager] handleGhostConsumer', {
            roomId,
            targetProducerId,
            ghostPeerId: incomingGhostPeerId || null,
            consumerId: consumerInfo?.id,
            kind: consumerInfo?.kind,
            hasSession: !!session
        });
        this._recordWatchStartupDiagnostic('ghost-consumer-received', {
            roomId,
            targetProducerId,
            ghostPeerId: incomingGhostPeerId || null,
            consumerId: consumerInfo?.id || null,
            kind: consumerInfo?.kind || null,
            hasSession: Boolean(session)
        });
        if (!session) {
            this.logger?.client?.debug?.('[MultiRoomManager] Dropping ghost consumer outside the active watch context', {
                roomId,
                targetProducerId,
                ghostPeerId: incomingGhostPeerId || null,
                consumerId: consumerInfo?.id || null
            });
            this._recordWatchStartupDiagnostic('ghost-consumer-dropped-context-mismatch', {
                roomId,
                targetProducerId,
                ghostPeerId: incomingGhostPeerId || null,
                consumerId: consumerInfo?.id || null
            });
            if (consumerInfo?.id && connectionSocket === this.getConnectionSocket()
                && connectionGeneration === this.getConnectionGeneration() && this.isSocketOpen(connectionSocket)) {
                await this._notifyServerGhostConsumerClosed(consumerInfo.id, 'ghost consumer watch context mismatch', {
                    expectedConnectionGeneration: connectionGeneration
                });
            }
            return null;
        }

        if (!session.remoteConsumers.has(consumerInfo.id)) session.remoteConsumers.set(consumerInfo.id, null);
        if (!session.transport) {
            session.pendingConsumers.push(consumerInfo);
            this._recordWatchStartupDiagnostic('ghost-consumer-pending-transport', {
                roomId,
                targetProducerId,
                producerId: session.producerId,
                consumerId: consumerInfo?.id || null,
                kind: consumerInfo?.kind || null,
                pendingConsumerCount: session.pendingConsumers.length
            });
            return null;
        }

        return this._startGhostConsumer(session, consumerInfo).completionPromise;
    }

    _startGhostConsumer(session, consumerInfo) {
        if (session.remoteConsumers.get(consumerInfo.id) === SERVER_RETIRED_GHOST_CONSUMER) {
            const completed = Promise.resolve(null);
            return { startupOperation: completed, completionPromise: completed };
        }
        const owner = session.backend.child(`consumer-${consumerInfo.id}`);
        session.consumerOwners.set(consumerInfo.id, owner);
        const attachState = { error: null };
        const startupOperation = this._enqueueWatchSessionOperation(session.producerId, session, async (activeSession, operation) => {
            if (!consumerInfo.appData.share) {
                operation.commit('ghost-consumer-ignored', () => this._recordWatchStartupDiagnostic('ghost-consumer-ignored-non-share', {
                    roomId: session.roomId, targetProducerId: consumerInfo.targetProducerId,
                    producerId: session.producerId, consumerId: consumerInfo.id, kind: consumerInfo.kind
                }));
                return null;
            }
            const isVideoConsumer = consumerInfo?.kind === 'video';
            if (consumerInfo?.consumerPaused !== true) {
                throw new Error('Ghost consumer pause state does not match its media kind');
            }
            const availableVideoLayers = isVideoConsumer
                ? this._normalizeAvailableVideoLayers(consumerInfo?.availableVideoLayers)
                : null;
            if (isVideoConsumer && !availableVideoLayers) {
                this.logger.client.error('[MultiRoomManager] Missing producer-declared videoLayerCapabilities for watched screen share', {
                    producerId: activeSession.producerId,
                    consumerId: consumerInfo?.id || null
                });
            }

            if (isVideoConsumer && availableVideoLayers) {
                this._updateWatchSessionLayerState(activeSession, {
                    availableVideoLayers
                });
            }

            // Attach failures inside onRtpReceiver are captured instead of thrown:
            // mediasoup-client batches pending consumers, and a synchronous throw
            // inside its onRtpReceiver callback rejects every pending consumer in
            // that tick.
            const encryptedGhostConsumerOptions = await this._createEncryptedGhostConsumerOptions({
                id: consumerInfo.id,
                producerId: consumerInfo.producerId,
                kind: consumerInfo.kind,
                rtpParameters: consumerInfo.rtpParameters,
                roomId: activeSession.roomId,
                appData: {
                    ...consumerInfo.appData,
                    peerId: consumerInfo.peerId,
                    userId: consumerInfo.userId
                }
            }, attachState, activeSession, [
                consumerInfo.userId,
                consumerInfo.appData?.userId
            ], operation);
            const consumingTransport = activeSession.transport;
            const consumer = await consumeOnTransport(consumingTransport, encryptedGhostConsumerOptions, operation, consumingTransport);
            if (consumer.disposition) {
                if (attachState.pending) await operation.wait('ghost-receiver-binding-complete', () => attachState.pending);
                if (attachState.error) throw attachState.error;
                return null;
            }
            const retiredAfterConsume = this._admitTransportContinuation(operation, consumingTransport, 'ghost-consumer-acquired');
            if (retiredAfterConsume) return retiredAfterConsume;
            await operation.wait('handleGhostConsumer-4', () => attachState.pending);
            const retiredAfterBinding = this._admitTransportContinuation(operation, consumingTransport, 'ghost-consumer-binding');
            if (retiredAfterBinding) return retiredAfterBinding;
            if (attachState.error) throw attachState.error;

            const producerContextMismatch = consumer.producerId !== consumerInfo.producerId;
            if (
                producerContextMismatch
                || !this._isWatchSessionCurrent(activeSession)
                || activeSession.transport !== consumingTransport
            ) {
                this.logger?.client?.debug?.(
                    '[MultiRoomManager] Ghost consumer creation discarded after operation lease changed',
                    {
                        stage: 'watch-session-consume',
                        consumerId: consumer.id,
                        producerId: consumer.producerId,
                        roomId: activeSession.roomId
                    }
                );
                return null;
            }

            if (consumer.kind === 'audio') {
                const audioResume = await this._resumeGhostConsumer(operation, activeSession, consumer);
                const retiredAfterAudioResume = this._admitTransportContinuation(operation, consumingTransport, 'ghost-audio-ready');
                if (retiredAfterAudioResume) return retiredAfterAudioResume;
                if (isMediaOperationRefusal(audioResume)) {
                    if (audioResume.reason === 'consumer-unavailable') {
                        operation.commit('ghost-companion-unavailable', () => {
                            activeSession.remoteConsumers.set(consumer.id, SERVER_RETIRED_GHOST_CONSUMER);
                            this.emit('watchAudioRefused', { backendSession: activeSession, refusal: audioResume });
                            this._closeWatchConsumer(activeSession, consumer.id, 'consumer-unavailable');
                        });
                    } else operation.commit('watch-audio-refused', () => {
                        activeSession.refusal = audioResume;
                        this._retireWatchTarget(activeSession);
                    });
                    return null;
                }
                operation.commit('ghost-audio-resume-complete', () => {});
            }

            this.logger?.client?.info?.('[MultiRoomManager] Watched screen consumer created', {
                roomId: activeSession.roomId,
                producerId: activeSession.producerId,
                consumerId: consumer.id,
                kind: consumer.kind,
                paused: consumer.paused === true,
                closed: consumer.closed === true,
                producerPaused: consumer.producerPaused === true,
                track: summarizeConsumerTrack(consumer.track)
            });

            const sourceHandleState = operation.commit('ghost-consumer-published', () => {
                activeSession.consumers.add(consumer);
                if (consumer.kind === 'video') {
                    if (activeSession.videoConsumer && activeSession.videoConsumer !== consumer) {
                        this._clearWatchSessionConsumerState(activeSession, 'video', activeSession.videoConsumer, {
                            updateHandle: false,
                            clearOnlyIfCurrent: false,
                            reason: 'consumer-replaced'
                        });
                    }
                    activeSession.videoConsumerGeneration += 1;
                    activeSession.videoConsumer = consumer;
                    activeSession.videoConsumerId = consumer.id;
                    // inbound-rtp counters for a fresh consumer start at
                    // zero, so the frame-progress baseline is exactly zero here —
                    // no getStats() race with the first packets.
                    activeSession.videoRtpProgressBaseline = {
                        atMs: Date.now(),
                        bytesReceived: 0,
                        framesReceived: 0,
                        context: 'consumer-created'
                    };
                    activeSession.videoProducerId = activeSession.producerId;
                    activeSession.producerName = this._buildProducerName(activeSession);
                    activeSession.producerPaused = consumerInfo.producerPaused === true;
                    if (activeSession.producerPaused) {
                        // The watch attached to an already-paused producer: surface
                        // the paused state the same way a live pause push would.
                        this.emit('watchedProducerPausedStateChanged', {
                            producerId: activeSession.producerId,
                            consumerId: consumer.id,
                            producerPaused: true
                        });
                    }
                } else if (consumer.kind === 'audio') {
                    if (activeSession.audioConsumer && activeSession.audioConsumer !== consumer) {
                        this._clearWatchSessionConsumerState(activeSession, 'audio', activeSession.audioConsumer, {
                            updateHandle: false,
                            clearOnlyIfCurrent: false,
                            reason: 'consumer-replaced'
                        });
                    }
                    activeSession.audioConsumer = consumer;
                    activeSession.audioConsumerId = consumer.id;
                }
                return this._ensureSourceHandle(activeSession.producerId, activeSession);
            });
            if (sourceHandleState.handle) {
                await this._notifySourceHandleTrackUpdate(operation, activeSession, sourceHandleState.handle);
                const retiredAfterTrackUpdate = this._admitTransportContinuation(operation, consumingTransport, 'ghost-track-update');
                if (retiredAfterTrackUpdate) return retiredAfterTrackUpdate;
                if (!this._isWatchSessionCurrent(activeSession)) {
                    return null;
                }
                if (sourceHandleState.created && !sourceHandleState.handle.closed) {
                    this._recordWatchStartupDiagnostic('source-handle-ready', {
                        roomId: activeSession.roomId,
                        producerId: activeSession.producerId,
                        kind: consumer.kind,
                        consumerId: consumer.id,
                        session: this._describeWatchSession(activeSession)
                    });
                    operation.commit('source-handle-ready', () => this.emit('sourceHandleReady', {
                        producerId: activeSession.producerId,
                        handle: sourceHandleState.handle
                    }));
                }
            }

            if (consumer.kind === 'video') {
                operation.commit('ghost-video-hints', () => {
                    this._applyGhostVideoPlaybackHints(consumer);
                    this._applyGhostVideoTrackHints(consumer);
                });
                if (!sourceHandleState.handle) {
                    throw new Error('Watched video consumer requires a source handle');
                }
                const videoResume = await this._resumeGhostConsumer(operation, activeSession, consumer);
                const retiredAfterVideoResume = this._admitTransportContinuation(operation, consumingTransport, 'ghost-video-ready');
                if (retiredAfterVideoResume) return retiredAfterVideoResume;
                if (isMediaOperationRefusal(videoResume)) {
                    operation.commit('watch-video-refused', () => {
                        activeSession.refusal = videoResume;
                        this._retireWatchTarget(activeSession);
                    });
                    return null;
                }
                if (!this._isWatchSessionCurrent(activeSession)) {
                    return null;
                }
                await operation.wait('handleGhostConsumer-11', () => sourceHandleState.handle.waitForVideoPresentationOwnerReady());
                const retiredAfterPresentation = this._admitTransportContinuation(operation, consumingTransport, 'ghost-presentation-ready');
                if (retiredAfterPresentation) return retiredAfterPresentation;
                if (!this._isWatchSessionCurrent(activeSession)) {
                    return null;
                }
                await this._promoteGhostVideoConsumer(operation, activeSession, consumer);
                const retiredAfterVideoPromotion = this._admitTransportContinuation(operation, consumingTransport, 'ghost-video-promotion');
                if (retiredAfterVideoPromotion) return retiredAfterVideoPromotion;
                if (!this._isWatchSessionCurrent(activeSession)) {
                    return null;
                }
                await this._applyGhostVideoLayerPreferences(operation, activeSession, consumer);
                const retiredAfterLayers = this._admitTransportContinuation(operation, consumingTransport, 'ghost-layer-ready');
                if (retiredAfterLayers) return retiredAfterLayers;
                if (!this._isWatchSessionCurrent(activeSession)) {
                    return null;
                }
            }


            this._recordWatchStartupDiagnostic('ghost-consumer-attached', {
                roomId: activeSession.roomId,
                producerId: activeSession.producerId,
                kind: consumer.kind,
                consumerId: consumer.id,
                session: this._describeWatchSession(activeSession)
            });
            this._debugGhostConsumer('[MultiRoomManager] ghost consumer attached', {
                producerId: activeSession.producerId,
                kind: consumer.kind,
                consumerId: consumer.id
            });
            operation.commit('ghost-consumer-added', () => this.emit('ghostConsumerAdded', {
                roomId: activeSession.roomId,
                consumerId: consumerInfo.id,
                targetProducerId: resolveGhostConsumerTargetProducerId(consumerInfo),
                ghostPeerId: resolveGhostConsumerPeerId(consumerInfo)
            }));

            return consumer;
        }, owner.scope).catch(error => {
            if (!owner.scope.isCancellation(error)) throw error;
            this._recordWatchStartupDiagnostic('ghost-consumer-cancelled', {
                producerId: session.producerId, consumerId: consumerInfo.id, cancelledStage: error.stage
            });
            return null;
        });
        const completionPromise = this._completeGhostConsumer(session, consumerInfo, startupOperation);
        session.consumerTasks.add(completionPromise);
        const release = () => session.consumerTasks.delete(completionPromise);
        completionPromise.then(release, release);
        return { startupOperation, completionPromise };
    }

    async _completeGhostConsumer(session, consumerInfo, startupOperation) {
        const [body] = await Promise.allSettled([startupOperation]);
        const consumer = body.status === 'fulfilled' ? body.value : null;
        if (!consumer || consumer.disposition === 'target-gone') {
            this._closeWatchConsumer(session, consumerInfo.id, 'ghost consumer discarded');
            try {
                await this._retireGhostConsumer(session, consumerInfo.id, 'ghost consumer discarded');
            } catch (cleanupError) {
                if (body.status === 'rejected') throw new AggregateError([body.reason, cleanupError], 'Ghost consumer creation and retirement failed', { cause: body.reason });
                throw cleanupError;
            }
        }
        if (body.status === 'rejected') throw body.reason;
        return consumer;
    }

    async handleGhostConsumerClosed(roomId, consumerId, reason, targetProducerId, ghostPeerId, producerId) {
        const session = this._resolveWatchSession(targetProducerId, roomId, ghostPeerId)
            ?? [...this._pendingWatchRetirements].find(retired => retired.roomId === roomId
                && retired.producerId === targetProducerId && retired.ghostPeerId === ghostPeerId);
        if (!session || !session.remoteConsumers.has(consumerId)) return false;
        session.remoteConsumerRefusals.delete(consumerId);
        session.remoteConsumers.set(consumerId, SERVER_RETIRED_GHOST_CONSUMER);
        if (producerId === session.producerId) {
            this._recordWatchStartupDiagnostic('watch-target-closed', { producerId, consumerId, reason });
            await this._retireWatchTarget(session);
            return true;
        }
        this._closeWatchConsumer(session, consumerId, reason);
        return true;
    }

    handleVideoClose(producerId) {
        const session = this._watchSessions.get(producerId) || null;
        if (!this._shouldSuppressResizeTeardown(session, 'video closed')) return this._retireWatchTarget(session);
        return this._observeWatchLifecycleCleanup(session, 'video closed',
            () => this._preserveWatchSessionDuringResize(session, 'video closed'), { terminal: false });
    }

    setActiveVoiceRoom(roomId, roomName = '') {
        const normalizedRoomId = roomId ? String(roomId) : null;
        const normalizedRoomName = roomName || '';
        const previousRoomId = this.activeVoiceRoom?.roomId || null;

        if (previousRoomId && previousRoomId !== normalizedRoomId) {
            this.emit('voiceRoomLeft', {
                roomId: previousRoomId,
                roomName: this.activeVoiceRoom?.roomName || ''
            });
        }

        if (!normalizedRoomId) {
            this.activeVoiceRoom = null;
            return;
        }

        this.activeVoiceRoom = {
            roomId: normalizedRoomId,
            roomName: normalizedRoomName,
            joined: true
        };

        if (previousRoomId !== normalizedRoomId) {
            this.emit('voiceRoomJoined', {
                roomId: normalizedRoomId,
                roomName: normalizedRoomName
            });
        }
    }

    _admitTransportContinuation(operation, transport, stage) {
        return admitTransportContinuation(operation, transport, stage, this.logger);
    }

    watchScreenShare({ roomId, mediaRoomId, roomName, producerId = null, peerDisplayName = null, requestedVideoLayers = null, startupGeneration, onSessionAllocated, watchScope, connectionLease, connectionGeneration } = {}) {
        if (!Number.isSafeInteger(startupGeneration) || startupGeneration < 0) throw new TypeError('watchScreenShare requires startupGeneration');
        if (!producerId) {
            throw new Error('watchScreenShare requires producerId');
        }
        if (typeof mediaRoomId !== 'string' || !mediaRoomId) {
            throw new Error('watchScreenShare requires mediaRoomId');
        }
        if (this._destroyed) {
            throw new Error('MultiRoomManager is destroyed');
        }
        if (!watchScope || !connectionLease || !Number.isSafeInteger(connectionGeneration)) throw new TypeError('Watch admission requires watchScope, connectionLease and connectionGeneration');
        watchScope.commit('watch-backend-admission', () => {});
        connectionLease.commit('watch-connection-admission', () => {});

        this._watchStartupDiagnostics = {
            ...this._watchStartupDiagnostics,
            watchStartCount: this._watchStartupDiagnostics.watchStartCount + 1
        };
        this._recordWatchStartupDiagnostic('watch-start', {
            roomId,
            producerId,
            hasPeerDisplayName: Boolean(peerDisplayName),
            requestedVideoLayers: requestedVideoLayers || null
        });

        const existingSession = this._watchSessions.get(producerId);
        if (existingSession) {
            if (existingSession.lifecycleCleanupFailure) throw existingSession.lifecycleCleanupFailure;
            if (existingSession.tearingDown || existingSession.watchScope !== watchScope
                || existingSession.startupGeneration !== startupGeneration || existingSession.roomId !== roomId || existingSession.mediaRoomId !== mediaRoomId) {
                throw new Error('Watch backend admission requires the predecessor to be retired');
            }
            existingSession.backend.commit('duplicate-watch', () => {});
            onSessionAllocated?.(existingSession);
            return existingSession.completionPromise;
        }

        const initialRequestedVideoLayers = requestedVideoLayers == null
            ? null
            : this._normalizeLayerState(requestedVideoLayers);
        if (requestedVideoLayers != null && !initialRequestedVideoLayers) {
            throw new Error('watchScreenShare requestedVideoLayers must include at least one valid layer index');
        }

        const session = this._openWatchBackend({
            producerId,
            watchScope, connectionLease, connectionGeneration,
            startupGeneration,
            startupOutcome: null,
            requestId: null,
            admissionResult: null,
            retirementReason: null,
            retirementDisposition: null,
            receipt: null,
            consumerTasks: new Set(),
            remoteConsumers: new Map(),
            remoteConsumerRefusals: new Map(),
            unregisterRoomKeyEndpoint: null,
            unregisterRoomOperation: null,
            watchSessionGeneration: ++this._watchSessionGeneration,
            videoConsumerGeneration: 0,
            roomId,
            mediaRoomId,
            roomName,
            producerName: null,
            transport: null,
            ghostPeerId: null,
            consumers: new Set(),
            consumeOperationChain: null,
            pendingConsumers: [],
            watchStarting: true,
            videoTrack: null,
            audioTrack: null,
            videoConsumer: null,
            audioConsumer: null,
            videoConsumerId: null,
            audioConsumerId: null,
            videoProducerId: producerId,
            sourceHandle: null,
            sourceHandleConsumerBindings: new Map(),
            tearingDown: false,
            teardownPromise: null,
            lifecycleState: null,
            availableVideoLayers: null,
            requestedVideoLayers: initialRequestedVideoLayers,
            preferredVideoLayers: initialRequestedVideoLayers,
            currentVideoLayers: null,
            lastVideoLayersEvent: null,
            videoLayersEventCount: 0,
            producerPaused: false,
            authenticatedSenderUserId: null,
            videoRtpProgressBaseline: null
        });
        session.startupOperation = session.backend.run('watch-startup', operation => this._startWatchSession(session, operation));
        session.completionPromise = this._completeWatchStartup(session, session.startupOperation);
        session.completionPromise.catch(() => {});
        this._watchSessions.set(producerId, session);
        this._recordWatchStartupDiagnostic('watch-session-created', {
            roomId,
            producerId,
            session: this._describeWatchSession(session)
        });


        onSessionAllocated?.(session);
        return session.completionPromise;
    }

    async _startWatchSession(session, operation) {
        session.unregisterRoomOperation = this.getMediaEncryptionManager().registerRoomOperation({
            roomId: session.mediaRoomId, close: cause => this._handleWatchRoomKeysEnded(session, cause)
        });
        const { producerId, roomId, roomName } = session;
        const ghostConnection = await this.createGhostConnection(session, operation);
        if (session.admissionResult?.disposition === 'refused' || isMediaOperationRefusal(session.admissionResult)) return null;
        const pendingConsumers = operation.commit('watch-ghost-connection-commit', () => {
            session.transport = ghostConnection.transport;
            session.ghostPeerId = ghostConnection.ghostPeerId;
            session.watchStarting = false;
            this._dispatchScreenViewLayoutPreference('screen-watch-started');
            return session.pendingConsumers.splice(0, session.pendingConsumers.length);
        });
        for (const queuedConsumer of pendingConsumers) {
            const consumer = operation.commit('startup-consumer-allocated', () => this._startGhostConsumer(session, queuedConsumer));
            await operation.run('startup-consumer', () => consumer.startupOperation);
        }

        return operation.commit('screen-view-started-emit', () => {
            this.emit('screenViewStarted', { roomId, roomName, producerId });
            this._recordWatchStartupDiagnostic('watch-session-started', {
                roomId,
                producerId,
                session: this._describeWatchSession(session)
            });
            return { receipt: this._createWatchReceipt(session, 'admitted', session.admissionResult), handle: session.sourceHandle || null };
        });
    }

    async _completeWatchStartup(session, startupOperation) {
        const { producerId, roomId } = session;
        try {
            session.startupOutcome = Object.freeze({ status: 'fulfilled', value: await startupOperation });
            return session.startupOutcome.value || await this._completeRetiredWatchTarget(session);
        } catch (error) {
            if (session.startupOutcome === null) session.startupOutcome = Object.freeze({ status: 'rejected', reason: error });
            if (session.retirementReason === 'target-unavailable' && session.backend.isCancellation(error)) {
                try { return await this._completeRetiredWatchTarget(session); }
                catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Retired watch target cleanup failed', { cause: error }); }
            }
            const connectionRetired = session.connectionLease.retired
                && (session.backend.isCancellation(error) || session.connectionLease.isCancellation(error));
            if (connectionRetired) session.retirementReason ||= 'connection-retired';
            let propagatedError = error;
            const failedWhileCurrent = this._watchSessions.get(producerId) === session;
            if (failedWhileCurrent) {
                try {
                    await this._teardownGhostBackend(producerId, 'watch-start-failed', {
                        emitStopped: false,
                        expectedSession: session
                    });
                } catch (cleanupError) {
                    propagatedError = new AggregateError(
                        [error, cleanupError],
                        'Screen share watch startup and rollback failed',
                        { cause: error }
                    );
                }
                this._dispatchScreenViewLayoutPreference('screen-watch-start-failed');
            }
            if (session.retirementReason && (connectionRetired || session.backend.isCancellation(error)) && propagatedError === error) {
                try {
                    await this._teardownGhostBackend(producerId, session.retirementReason, {
                        expectedSession: session, emitStopped: false
                    });
                    const result = { receipt: this._createWatchReceipt(session, 'cancelled'), handle: null };
                    return result;
                } catch (cleanupError) {
                    propagatedError = new AggregateError([error, cleanupError], 'Cancelled watch cleanup failed', { cause: error });
                }
            }
            this._recordWatchStartupError(
                failedWhileCurrent ? 'watch-start-error' : 'watch-start-stale-error',
                propagatedError,
                {
                    roomId,
                    producerId,
                    session: this._describeWatchSession(session)
                }
            );
            throw propagatedError;
        }
    }

    stopWatchingProducer(producerId, { expectedSession = null, reason = 'user-stop' } = {}) {
        if (expectedSession && expectedSession.producerId !== producerId) throw new Error('Watch stop session identity mismatch');
        if (reason === null && expectedSession?.tearingDown && expectedSession.teardownPromise) {
            return expectedSession.teardownPromise;
        }
        if (!isWatchRetirementReason(reason)) throw new TypeError('Watch stop requires an owner retirement reason');
        return this._teardownGhostBackend(producerId, reason, {
            expectedSession,
            emitStopped: true
        });
    }

    isWatchingProducer(producerId) {
        return this._watchSessions.has(producerId);
    }

    getWatchedProducerIds() {
        return Array.from(this._watchSessions.keys());
    }

    getActiveWatchTargets() {
        const targets = [];
        for (const session of this._watchSessions.values()) {
            if (session.producerId && session.videoConsumerId) {
                targets.push({ producerId: session.producerId, videoConsumerId: session.videoConsumerId });
            }
        }
        return targets;
    }

    getWatchedProducerState(producerId) {
        const session = this._watchSessions.get(producerId);
        if (!session) {
            return null;
        }

        return {
            roomId: session.roomId,
            roomName: session.roomName,
            producerId: session.producerId,
            watchSessionGeneration: session.watchSessionGeneration,
            videoConsumerGeneration: session.videoConsumerGeneration,
            phase: session.tearingDown === true
                ? 'unwatching'
                : (session.videoConsumerId ? 'attached' : 'attaching'),
            ghostPeerId: session.ghostPeerId || null,
            peerDisplayName: resolveWatchedPeerDisplayName(session),
            watchStarting: session.watchStarting === true,
            sourceHandle: session.sourceHandle || null,
            lifecycleState: session.lifecycleState || null,
            availableVideoLayers: session.availableVideoLayers || null,
            requestedVideoLayers: session.requestedVideoLayers || null,
            preferredVideoLayers: session.preferredVideoLayers || null,
            currentVideoLayers: session.currentVideoLayers || null,
            lastVideoLayersEvent: session.lastVideoLayersEvent || null,
            videoLayersEventCount: session.videoLayersEventCount || 0,
            videoConsumerId: session.videoConsumerId || null,
            audioConsumerId: session.audioConsumerId || null,
            producerPaused: session.producerPaused === true,
            tearingDown: session.tearingDown === true
        };
    }

    getWatchedProducersForRoom(roomId) {
        const watchedProducerIds = [];

        for (const session of this._watchSessions.values()) {
            if (session.roomId === roomId) {
                watchedProducerIds.push(session.producerId);
            }
        }

        return watchedProducerIds;
    }

    isWatchingAnyInRoom(roomId) {
        return this.getWatchedProducersForRoom(roomId).length > 0;
    }

    findWatchedScreenRoomIdByProducerId(producerId) {
        return this._watchSessions.get(producerId)?.roomId || null;
    }

    findWatchedScreenRoomByConsumerId(consumerId) {
        const session = this._findSessionByConsumerId(consumerId);
        if (!session) {
            return null;
        }

        return {
            roomId: session.roomId,
            ghostRoom: session,
            consumer: Array.from(session.consumers).find((entry) => entry.id === consumerId) || null
        };
    }

    getGhostPeerCount() {
        return this._watchSessions.size;
    }

    isInVoiceRoom(roomId = null) {
        if (roomId) {
            return this.activeVoiceRoom?.roomId === roomId;
        }
        return this.activeVoiceRoom !== null;
    }

    getActiveVoiceRoom() {
        return this.activeVoiceRoom;
    }

    getMembershipSummary() {
        return {
            voiceRoom: this.activeVoiceRoom,
            watchedRooms: Array.from(new Set(
                Array.from(this._watchSessions.values())
                    .map((session) => session.roomId)
                    .filter(Boolean)
            )),
            watchedProducerIds: Array.from(this._watchSessions.keys())
        };
    }

    getDebugInfo() {
        const pendingGhostConsumers = {};
        for (const [key, consumers] of this._pendingGhostConsumers.entries()) {
            pendingGhostConsumers[key] = Array.isArray(consumers) ? consumers.length : 0;
        }
        return {
            source: 'MultiRoomManager.debug',
            hasActiveVoiceSession: Boolean(this.activeVoiceSession),
            activeVoiceRoom: this.activeVoiceRoom ? { ...this.activeVoiceRoom } : null,
            watchedSessionCount: this._watchSessions.size,
            watchedSessions: Array.from(this._watchSessions.values()).map((session) => this._describeWatchSession(session)),
            pendingWatchRetirements: Array.from(this._pendingWatchRetirements, session => ({
                roomId: session.roomId, producerId: session.producerId, watchRequestId: session.requestId, ghostPeerId: session.ghostPeerId,
                refusal: session.stopObligation?.state === 'pending' ? session.stopObligation.ack : null,
                consumerRefusals: Array.from(session.remoteConsumerRefusals.values())
            })),
            pendingGhostConsumers,
            watcherDeviceEntryCount: this._watcherDevicesByCapabilitiesKey.size,
            watcherDeviceLoadedCount: Array.from(this._watcherDevicesByCapabilitiesKey.values())
                .filter((entry) => entry.manager?.device?.loaded === true)
                .length,
            destroyed: this._destroyed,
            watchStartupDiagnostics: {
                ...this._watchStartupDiagnostics,
                lastEvent: this._watchStartupDiagnostics.lastEvent
                    ? { ...this._watchStartupDiagnostics.lastEvent }
                    : null,
                recentEvents: this._watchStartupDiagnostics.recentEvents.map((event) => ({ ...event }))
            }
        };
    }

    on(event, handler) {
        if (!this.eventHandlers.has(event)) {
            this.eventHandlers.set(event, new Set());
        }
        this.eventHandlers.get(event).add(handler);
    }

    off(event, handler) {
        const handlers = this.eventHandlers.get(event);
        if (handlers) {
            handlers.delete(handler);
        }
    }

    emit(event, data, onHandlerFailure = null) {
        const handlers = this.eventHandlers.get(event);
        if (handlers) {
            handlers.forEach((handler) => {
                try {
                    handler(data);
                } catch (error) {
                    if (onHandlerFailure) onHandlerFailure(error);
                    this.logger?.client?.error?.(`[MultiRoomManager] Error in handler for ${event}`, error);
                }
            });
        }
    }

    async retireConnectionWatches({ connectionGeneration }) {
        const sessions = [...new Set([...this._watchSessions.values(), ...this._pendingWatchRetirements])]
            .filter(session => session.connectionGeneration === connectionGeneration && session.connectionLease.retired);
        const reported = new Set(sessions.map(session => session.localRetirementFailure).filter(Boolean));
        const results = await Promise.allSettled(sessions.map(async session => {
            await this._teardownGhostBackend(session.producerId, 'connection-retired', { expectedSession: session, emitStopped: false });
            if (session.stopObligation?.state === 'pending') session.stopObligation.state = 'connection-lost';
            session.remoteConsumerRefusals.clear();
            this._pendingWatchRetirements.delete(session);
            if (session.backend.snapshot().pendingAcquisitions.length === 0) session.retirementDisposition = 'disposed';
        }));
        this._releaseConnectionQuarantine(sessions.filter((session, index) => results[index].status === 'rejected'));
        const errors = results.filter(result => result.status === 'rejected' && !reported.has(result.reason)).map(result => result.reason);
        if (errors.length) throw new AggregateError(errors, 'Retired connection watch cleanup failed');
    }

    _releaseConnectionQuarantine(sessions) {
        for (const session of sessions) {
            if (this._watchSessions.get(session.producerId) === session) {
                this._watchSessions.delete(session.producerId);
                this._pendingGhostConsumers.delete(this._getPendingGhostConsumerKey(session.producerId, session.roomId));
            }
            this._pendingWatchRetirements.delete(session);
            session.remoteConsumerRefusals.clear();
            const error = session.localRetirementFailure;
            this._recordWatchStartupDiagnostic('watch-quarantine-released', {
                producerId: session.producerId, roomId: session.roomId, connectionGeneration: session.connectionGeneration,
                startupGeneration: session.startupGeneration, watchSessionGeneration: session.watchSessionGeneration,
                error: { name: error?.name || 'Error', message: error?.message || String(error), code: error?.code || null }
            });
        }
    }

    async _performConnectionStateReset() {
        this.setActiveVoiceRoom(null);
        this.setActiveVoiceSession(null);
        const errors = [];
        const sessions = [...new Set([...this._watchSessions.values(), ...this._pendingWatchRetirements])];
        for (const session of sessions) {
            try {
                await this._teardownGhostBackend(session.producerId, 'connection-reset', {
                    emitStopped: false,
                    expectedSession: session
                });
            } catch (error) {
                errors.push(error);
            }
        }
        for (const connectionGeneration of new Set(sessions.map(session => session.connectionGeneration))) {
            try { await this.retireConnectionWatches({ connectionGeneration }); }
            catch (error) { errors.push(error); }
        }
        this._pendingGhostConsumers.clear();
        if (errors.length > 0) {
            throw new AggregateError(errors, `Failed to reset ${errors.length} watched screen share session(s)`);
        }
    }

    async destroy() {
        if (this._destroyPromise) {
            return await this._destroyPromise;
        }

        this._destroyed = true;
        for (const session of this._watchSessions.values()) {
            session.retirementReason ||= 'connection-retired';
            session.tearingDown = true;
        }
        this._destroyPromise = Promise.resolve().then(async () => {
            try {
                await this._performConnectionStateReset();
            } finally {
                if (this._onUnsubscribeShare) {
                    this.removeWindowEventListener('unsubscribe-share', this._onUnsubscribeShare);
                    this._onUnsubscribeShare = null;
                }
                this.eventHandlers.clear();
                this._pendingGhostConsumers.clear();
                this._watcherDevicesByCapabilitiesKey.clear();
                this.activeVoiceSession = null;
            }
        });
        return await this._destroyPromise;
    }
}

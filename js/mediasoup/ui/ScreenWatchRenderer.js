import { assertExactScreenShareVideoLayers } from '../../../shared/ghostConsumerDtoContract.mjs';
import {
    normalizeAudioOutputDeviceId,
    routeMediaElementSink,
    registerMediaSinkTarget,
    MediaSinkRoutingError,
    routeMediaSinks
} from '../../audio/MediaSinkRouter.js';
import { mediaResult, reportOwnerFailure, runMediaCommand } from '../voiceOwnerResults.js';
import { SCREEN_WATCH_FRAME_DIMENSIONS_EXCEEDED } from './screenWatchFrameDimensions.js';

const VIDEO_DIAGNOSTIC_EVENT_LEVELS = Object.freeze({
    loadedmetadata: 'debug',
    loadeddata: 'debug',
    canplay: 'debug',
    canplaythrough: 'debug',
    play: 'debug',
    playing: 'debug',
    pause: 'warn',
    waiting: 'debug',
    stalled: 'warn',
    suspend: 'debug',
    // 'emptied' fires on every srcObject replacement (tracks-updated,
    // stall-recovery re-attach) — expected flow; real render stalls are
    // caught by the 25s watchdog verification instead.
    emptied: 'debug',
    resize: 'debug',
    ended: 'warn'
});
const PRESENTATION_CADENCE_UNAVAILABLE_CODE = 'SCREEN_WATCH_PRESENTATION_CADENCE_UNAVAILABLE';
function createPresentationCadenceUnavailableError(message) {
    const error = new Error(message);
    error.code = PRESENTATION_CADENCE_UNAVAILABLE_CODE;
    return error;
}

function resolveErrorReason(error) {
    if (typeof error?.code === 'string' && error.code) {
        return error.code;
    }
    if (typeof error?.message === 'string' && error.message) {
        return error.message;
    }
    return String(error);
}

function summarizeTrack(track) {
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

function summarizeVideoElement(videoElement) {
    if (!videoElement) {
        return null;
    }

    return {
        readyState: videoElement.readyState,
        networkState: videoElement.networkState,
        paused: videoElement.paused === true,
        ended: videoElement.ended === true,
        muted: videoElement.muted === true,
        currentTime: Number.isFinite(videoElement.currentTime)
            ? Number(videoElement.currentTime.toFixed(3))
            : null,
        videoWidth: videoElement.videoWidth || 0,
        videoHeight: videoElement.videoHeight || 0,
        hasSrcObject: Boolean(videoElement.srcObject)
    };
}

function summarizeCanvasElement(canvasElement) {
    if (!canvasElement) {
        return null;
    }

    return {
        width: canvasElement.width || 0,
        height: canvasElement.height || 0,
        connected: canvasElement.isConnected === true
    };
}

function summarizeWorkerStats(stats) {
    if (!stats) {
        return null;
    }

    return {
        totalFrames: Number.isFinite(Number(stats.totalFrames)) ? Number(stats.totalFrames) : null,
        fps: stats.fps ?? null,
        resolution: stats.resolution || null,
        renderGapCount: Number.isFinite(Number(stats.renderGapCount)) ? Number(stats.renderGapCount) : null,
        maxRenderGapMs: Number.isFinite(Number(stats.maxRenderGapMs)) ? Number(stats.maxRenderGapMs) : null,
        lastRenderGapMs: Number.isFinite(Number(stats.lastRenderGapMs)) ? Number(stats.lastRenderGapMs) : null
    };
}

export class ScreenWatchRenderer {
    constructor(dependencies = {}) {
        const requiredFunctions = [
            'getSelectedAudioOutput',
            'createWorkerRenderManager',
            'getScreenShareReceiveRenderingMode',
            'onRenderStalled',
            'captureWatchedVideoRtpProgressBaseline',
            'onWatchdogProgress',
            'onUnsafeFrameDimensions',
            'isWatchedProducerPaused',
            'logWatchedVideoRtpDiagnostics',
            'getDiagnosticEvidenceIdentity'
        ];

        for (const dependencyName of requiredFunctions) {
            if (typeof dependencies[dependencyName] !== 'function') {
                throw new Error(`ScreenWatchRenderer requires function dependency: ${dependencyName}`);
            }
        }

        this.logger = dependencies.logger || console;
        this.getSelectedAudioOutput = dependencies.getSelectedAudioOutput;
        this.createWorkerRenderManager = dependencies.createWorkerRenderManager;
        this.getScreenShareReceiveRenderingMode = dependencies.getScreenShareReceiveRenderingMode;
        this.onRenderStalled = dependencies.onRenderStalled;
        this.captureWatchedVideoRtpProgressBaseline = dependencies.captureWatchedVideoRtpProgressBaseline;
        this.onWatchdogProgress = dependencies.onWatchdogProgress;
        this.onUnsafeFrameDimensions = dependencies.onUnsafeFrameDimensions;
        this.isWatchedProducerPaused = dependencies.isWatchedProducerPaused;
        this.logWatchedVideoRtpDiagnostics = dependencies.logWatchedVideoRtpDiagnostics;
        this.getDiagnosticEvidenceIdentity = dependencies.getDiagnosticEvidenceIdentity;
        this.getRuntimePlatform = typeof dependencies.getRuntimePlatform === 'function'
            ? dependencies.getRuntimePlatform
            : () => '';
        this._sessions = new Map();
        this._workerRenderManager = null;
        this._renderWatchdogTimers = new Map();
        this._presentationGenerationCounters = new Map();
        this._watchdogDiagnosticsByProducer = new Map();
    }

    attach(producerId, wrapper, tracks = {}, { ownerScope, layerContract } = {}) {
        if (!producerId || !wrapper) {
            throw new Error('ScreenWatchRenderer.attach() requires producerId and wrapper');
        }

        if (typeof ownerScope?.child !== 'function') throw new TypeError('Screen watch presentation requires its enclosing owner');
        const selectedRate = this.resolveSelectedRate(layerContract);
        const videoElement = wrapper.querySelector('video');
        if (!videoElement) {
            throw new Error('ScreenWatchRenderer.attach() could not find wrapper video element');
        }

        const existingSession = this._sessions.get(producerId);
        if (existingSession && existingSession.wrapper !== wrapper) {
            this.cleanup(producerId);
        }

        const watchdogDiagnostics = this._watchdogDiagnosticsByProducer.get(producerId) || {
            sequence: 0,
            checkpointCount: 0,
            unhealthyCount: 0,
            recoveryCount: 0,
            events: []
        };
        this._watchdogDiagnosticsByProducer.set(producerId, watchdogDiagnostics);
        const session = this._sessions.get(producerId) || {
            wrapper,
            videoElement,
            watchdogProducerPaused: this.isWatchedProducerPaused(producerId) === true,
            canvasElement: null,
            audioElement: null,
            audioPlaybackBlocked: false,
            workerActive: false,
            encodedVideoOwner: null,
            firstVisibleDrawPromise: Promise.resolve(),
            resolveFirstVisibleDraw: null,
            rejectFirstVisibleDraw: null,
            pendingCanvasElement: null,
            teardownReason: null,
            presentationState: 'starting',
            presentationGeneration: this._presentationGenerationCounters.get(producerId) ?? 0,
            actualMode: null,
            failureCode: null,
            presentationPromise: Promise.resolve(),
            predecessorPresentationOutcome: null,
            renderProgressBaseline: null,
            renderWatchdogGeneration: 0,
            watchdogDiagnostics,
            tracks: {
                videoTrack: null,
                audioTrack: null
            }
        };

        session.ownerScope = ownerScope;
        session.layerContract = layerContract;
        session.selectedRate = selectedRate;
        session.presentationChild ??= null;
        session.wrapper = wrapper;
        session.videoElement = videoElement;
        session.tracks = {
            videoTrack: tracks.videoTrack || null,
            audioTrack: tracks.audioTrack || null
        };

        this._sessions.set(producerId, session);
        session.audioSyncPromise = this._syncAudioElement(producerId, session, session.tracks.audioTrack);
        this._logSessionState('attach', producerId, session);
        const presentationPromise = this._startPresentationTransition(producerId, session, 'attach');
        this._replaceMediaDiagnostics(producerId, session);
        this._scheduleRenderWatchdogs(producerId, session, 'attach');
        return presentationPromise;
    }

    updateTracks(producerId, tracks = {}) {
        const session = this._sessions.get(producerId);
        if (!session || session.teardownReason !== null) {
            return false;
        }

        const previousVideoTrackId = session.tracks.videoTrack?.id || null;
        const previousAudioTrackId = session.tracks.audioTrack?.id || null;
        const nextVideoTrackId = tracks.videoTrack?.id || null;
        const nextAudioTrackId = tracks.audioTrack?.id || null;
        const videoTrackChanged = previousVideoTrackId !== nextVideoTrackId;
        const audioTrackChanged = session.tracks.audioTrack !== (tracks.audioTrack || null);
        session.tracks = {
            videoTrack: tracks.videoTrack || null,
            audioTrack: tracks.audioTrack || null
        };

        this._logSessionState('tracks-updated', producerId, session);

        if (audioTrackChanged || previousAudioTrackId !== nextAudioTrackId || (!nextAudioTrackId && session.audioElement)) {
            session.audioSyncPromise = this._syncAudioElement(producerId, session, session.tracks.audioTrack);
        }

        const presentationPromise = videoTrackChanged
            ? this._startPresentationTransition(producerId, session, 'video-track-replaced')
            : session.presentationPromise;

        this._replaceMediaDiagnostics(producerId, session);
        // Preserve watchdog progress across repeated attachments.
        if (videoTrackChanged) {
            this._scheduleRenderWatchdogs(producerId, session, 'tracks-updated');
        }
        return presentationPromise;
    }

    beginTeardown(producerId, reason = 'teardown') {
        const session = this._sessions.get(producerId);
        if (!session) {
            return;
        }

        session.teardownReason = reason;
        this._clearRenderWatchdogs(producerId, session);
        this._logSessionState('teardown-begin', producerId, session);

        // Quiesce the frame pump before backend teardown synchronously closes
        // the consumer track. The stopped generation then owns and closes
        // pending or drained frames instead of transferring them.
        return this._beginPresentationStop(producerId, session);
    }

    reattach(producerId, reason = 'manual-refresh') {
        const session = this._sessions.get(producerId);
        if (!session || !session.tracks?.videoTrack) {
            return false;
        }

        this.logger?.client?.debug?.('[ScreenWatchRenderer] Reattaching session', {
            producerId,
            reason,
            workerActive: session.workerActive
        });

        const presentation = this._startPresentationTransition(producerId, session, reason);
        if (presentation === false) {
            return false;
        }
        this._scheduleRenderWatchdogs(producerId, session, 'stall-rearm');
        return presentation;
    }

    setVisualState(producerId, state, message = '') {
        const session = this._sessions.get(producerId);
        const wrapper = session?.wrapper || document.querySelector(`.remote-item[data-producer-id="${producerId}"]`);
        if (!wrapper) {
            return;
        }

        let overlay = wrapper.querySelector('.screen-watch-overlay');
        if (!overlay) {
            overlay = document.createElement('div');
            overlay.className = 'screen-watch-overlay';
            overlay.style.cssText = [
                'position:absolute',
                'inset:0',
                'display:flex',
                'align-items:center',
                'justify-content:center',
                'padding:16px',
                'background:rgba(0,0,0,0.58)',
                'color:#fff',
                'font-size:14px',
                'font-weight:600',
                'z-index:4',
                'text-align:center',
                'pointer-events:none'
            ].join(';');
            wrapper.appendChild(overlay);
        }

        if (state === 'ready') {
            overlay.remove();
            return;
        }

        overlay.textContent = message || (state === 'error' ? 'Unable to connect' : 'Connecting...');
        overlay.dataset.state = state;
    }

    setVisualStateIfUnowned(producerId, state, message) {
        const session = this._sessions.get(producerId);
        const wrapper = session?.wrapper || document.querySelector(`.remote-item[data-producer-id="${producerId}"]`);
        const owner = wrapper?.querySelector?.('.screen-watch-overlay')?.dataset?.state;
        if (owner === undefined || owner === state) this.setVisualState(producerId, state, message);
    }

    clearVisualState(producerId, state) {
        const session = this._sessions.get(producerId);
        const wrapper = session?.wrapper || document.querySelector(`.remote-item[data-producer-id="${producerId}"]`);
        const overlay = wrapper?.querySelector?.('.screen-watch-overlay');
        if (overlay?.dataset?.state === state) overlay.remove();
    }

    setWatchedProducerPaused(producerId, producerPaused) {
        const session = this._sessions.get(producerId);
        const paused = producerPaused === true;
        if (session && !session.teardownReason && session.watchdogProducerPaused !== paused) {
            session.watchdogProducerPaused = paused;
            const record = this._renderWatchdogTimers.get(producerId);
            const active = this.onWatchdogProgress(producerId, {
                stableFlow: false,
                renderProgress: false,
                stalledReason: null,
                observedAtMonoMs: performance.now(),
                assertOperationLease: (stage) => record.child.scope.commit(stage, () => true)
            });
            if (active === true) this._scheduleRenderWatchdogs(producerId, session, 'stall-rearm');
        }
        if (producerPaused) {
            this.setVisualState(producerId, 'paused', 'Screen share paused');
            return;
        }

        this.clearVisualState(producerId, 'paused');
    }

    cleanup(producerId) {
        const session = this._sessions.get(producerId);
        if (!session) {
            return;
        }

        const quiescencePromise = this._beginPresentationStop(producerId, session);
        const audioRetirement = this._cleanupAudioElement(session);
        this._clearRenderWatchdogs(producerId, session);
        this._clearMediaDiagnostics(session);

        this._detachVideoElementPlayback(session.videoElement);

        session.wrapper?.querySelector?.('.screen-watch-overlay')?.remove?.();
        this._sessions.delete(producerId);
        return Promise.all([quiescencePromise, audioRetirement]).then(([presentation]) => presentation);
    }

    cleanupAll() {
        for (const producerId of Array.from(this._sessions.keys())) {
            this.cleanup(producerId);
        }

        if (this._workerRenderManager) {
            this._workerRenderManager.cleanupAll();
        }
    }

    async updateAudioOutputDevice(deviceId) {
        const normalizedDeviceId = normalizeAudioOutputDeviceId(deviceId);
        const targets = Array.from(this._sessions.entries()).flatMap(([producerId, session]) => {
            const record = session.audioChild;
            return record ? [{ element: record.element, scope: record.child.scope, label: `screen watch audio ${producerId}` }] : [];
        });
        const results = [];
        const failures = [];
        for (const target of targets) {
            try {
                const routed = await target.scope.run('watch-output-routing', scope =>
                    routeMediaSinks([target], normalizedDeviceId, { scope }));
                results.push(...routed.results);
            } catch (error) {
                if (target.scope.isCancellation(error)) {
                    results.push({ applied: false, skipped: true, reason: 'owner-retired', label: target.label });
                } else if (error instanceof MediaSinkRoutingError) {
                    failures.push(...error.failures);
                } else {
                    throw error;
                }
            }
        }
        if (failures.length) throw new MediaSinkRoutingError(`Failed to route ${failures.length} media sinks`, failures);
        return { deviceId: normalizedDeviceId, results };
    }

    getAudioElement(producerId) {
        return this._sessions.get(producerId)?.audioElement || null;
    }

    getVideoElement(producerId) {
        return this._sessions.get(producerId)?.videoElement || null;
    }

    getCanvasElement(producerId) {
        return this._sessions.get(producerId)?.canvasElement || null;
    }

    isWorkerActive(producerId) {
        return this._workerRenderManager?.isActive?.(producerId) === true;
    }

    getPresentationState(producerId) {
        const session = this._sessions.get(producerId) || null;
        if (!session) {
            return null;
        }
        const preferredMode = this._getPreferredMode(session);
        const videoTrack = session.tracks?.videoTrack || null;
        const videoTracks = session.videoElement?.srcObject?.getVideoTracks?.() || [];
        const videoTrackAttached = Boolean(
            videoTrack
            && videoTracks.length === 1
            && videoTracks[0] === videoTrack
        );
        const workerTrackAttached = this._workerRenderManager?.isTrackAttached?.(
            producerId,
            videoTrack
        ) === true;
        const workerActive = this._workerRenderManager?.isActive?.(producerId) === true;
        const canvas = session.canvasElement || null;
        const canvasAttached = Boolean(
            canvas
            && [
                canvas.isConnected === true,
                canvas.parentNode === session.wrapper,
                Array.from(session.wrapper?.children || []).includes(canvas)
            ].includes(true)
        );
        return {
            preferredMode,
            configuredFps: session.selectedRate,
            transitionReason: session.presentationTransitionReason,
            videoTrackId: videoTrack?.id ?? null,
            nominalIntervalMs: 1000 / session.selectedRate,
            currentLayers: structuredClone(session.layerContract.currentLayers),
            consumerId: session.layerContract.consumerId,
            actualMode: session.presentationState === 'active' ? session.actualMode : null,
            presentationState: session.presentationState,
            presentationGeneration: session.presentationGeneration,
            videoTrackAttached,
            workerTrackAttached,
            workerActive,
            canvasAttached,
            failureCode: session.presentationState === 'failed' ? session.failureCode : null
        };
    }

    _recordWatchdogEvent(session, type, details = {}) {
        const diagnostics = session.watchdogDiagnostics;
        const eventIdentity = this.getDiagnosticEventIdentity(details.producerId || '');
        const event = {
            sequence: diagnostics.sequence + 1,
            epochMs: Date.now(),
            monoMs: performance.now(),
            type,
            ...eventIdentity,
            ...details
        };
        diagnostics.sequence = event.sequence;
        if (type === 'checkpoint') {
            diagnostics.checkpointCount += 1;
        }
        if (type === 'unhealthy') {
            diagnostics.unhealthyCount += 1;
        }
        if (type === 'recovery-completion') {
            diagnostics.recoveryCount += 1;
        }
        diagnostics.events = diagnostics.events.concat(event).slice(-120);
        return event;
    }

    getDiagnosticEventIdentity(producerId) {
        const session = this._sessions.get(producerId) || null;
        const externalIdentity = this.getDiagnosticEvidenceIdentity(producerId) || {};
        const workerStats = this._workerRenderManager?.getStats?.(producerId) || null;
        return {
            watchId: externalIdentity.watchId ?? null,
            watchSessionGeneration: externalIdentity.watchSessionGeneration ?? null,
            consumerId: externalIdentity.consumerId ?? null,
            consumerGeneration: externalIdentity.consumerGeneration ?? null,
            attachmentId: externalIdentity.attachmentId ?? null,
            trackId: session?.tracks?.videoTrack?.id ?? null,
            presentationGeneration: session?.presentationGeneration ?? null,
            workerGeneration: workerStats?.workerGeneration ?? null
        };
    }

    getRecoveryDiagnostics(producerId) {
        const session = this._sessions.get(producerId) || null;
        if (!session) {
            return null;
        }
        const diagnostics = session.watchdogDiagnostics;
        return {
            producerId,
            checkpointCount: diagnostics.checkpointCount,
            unhealthyCount: diagnostics.unhealthyCount,
            recoveryCount: diagnostics.recoveryCount,
            layerFallbackCount: 0,
            events: diagnostics.events.map((event) => ({ ...event }))
        };
    }

    async waitForPresentationMode(producerId, mode) {
        while (true) {
            const session = this._sessions.get(producerId);
            if (!session) {
                throw new Error(`No screen watch presentation session for producerId "${producerId}"`);
            }
            await session.presentationPromise.catch(() => {});
            const presentation = this.getPresentationState(producerId);
            if (
                presentation?.presentationState === 'active'
                && this.getScreenShareReceiveRenderingMode() === mode
                && presentation.actualMode === presentation.preferredMode
            ) {
                return presentation;
            }
            if (presentation?.presentationState === 'failed') {
                const error = new Error(`Screen watch presentation did not reach ${mode} mode for producerId "${producerId}"`);
                error.code = presentation.failureCode || 'SCREEN_WATCH_PRESENTATION_MODE_MISMATCH';
                throw error;
            }
            await new Promise((resolve) => {
                session.presentationWaiters ||= new Set();
                session.presentationWaiters.add(resolve);
            });
        }
    }

    async waitForFirstVisibleDraw(producerId) {
        const session = this._sessions.get(producerId);
        if (!session) {
            throw new Error(`No screen watch presentation session for producerId "${producerId}"`);
        }
        return await session.firstVisibleDrawPromise;
    }

    getRenderStats(producerId) {
        const encodedSnapshot = this._sessions.get(producerId)?.encodedVideoOwner?.getSnapshot?.() || null;
        if (encodedSnapshot) {
            return {
                totalFrames: encodedSnapshot.drawnFrames,
                fps: null,
                resolution: encodedSnapshot.configuredWidth && encodedSnapshot.configuredHeight
                    ? `${encodedSnapshot.configuredWidth}x${encodedSnapshot.configuredHeight}`
                    : null,
                presentationSequence: encodedSnapshot.presentationSequence,
                encodedTimestamp: encodedSnapshot.encodedTimestamp,
                receiveToDrawLatencyMs: encodedSnapshot.receiveToDrawLatencyMs,
                capacitySkipCount: encodedSnapshot.capacitySkipCount,
                workerGeneration: encodedSnapshot.generation
            };
        }
        return this._workerRenderManager?.getStats?.(producerId) || null;
    }

    _requireStablePresentationLease(producerId, expectedLease = null) {
        const session = this._sessions.get(producerId) || null;
        const presentation = this.getPresentationState(producerId);
        const mode = presentation?.actualMode || null;
        const commonValid = Boolean(
            session
            && presentation
            && session.teardownReason === null
            && presentation.presentationState === 'active'
            && presentation.preferredMode === mode
            && ['worker', 'video'].includes(mode)
            && Number.isSafeInteger(presentation.presentationGeneration)
        );
        const workerValid = mode === 'worker'
            && presentation.videoTrackAttached === false
            && presentation.workerTrackAttached === true
            && presentation.workerActive === true
            && presentation.canvasAttached === true
            && session?.videoElement?.paused === true
            && session?.videoElement?.srcObject === null;
        const videoValid = mode === 'video'
            && presentation.videoTrackAttached === true
            && presentation.workerTrackAttached === false
            && presentation.workerActive === false
            && presentation.canvasAttached === false
            && session?.videoElement?.paused === false;
        const webCodecsValid = mode === 'webcodecs'
            && presentation.videoTrackAttached === false
            && presentation.workerTrackAttached === false
            && presentation.workerActive === false
            && presentation.canvasAttached === true
            && session?.videoElement?.paused === true
            && session?.videoElement?.srcObject === null
            && Boolean(session?.encodedVideoOwner);
        const expectedValid = !expectedLease || (
            expectedLease.session === session
            && expectedLease.actualMode === mode
            && expectedLease.presentationGeneration === presentation?.presentationGeneration
        );
        if (!commonValid || (!workerValid && !videoValid && !webCodecsValid) || !expectedValid) {
            throw createPresentationCadenceUnavailableError('Selected screen watch presentation lease is unavailable');
        }
        return {
            session,
            actualMode: mode,
            presentationGeneration: presentation.presentationGeneration
        };
    }

    async readPresentationAggregate(producerId) {
        const lease = this._requireStablePresentationLease(producerId);
        const session = lease.session;
        const presentation = this.getPresentationState(producerId);
        const videoElement = session.videoElement || null;
        const videoTrack = session.tracks?.videoTrack || null;
        const rect = session.wrapper?.getBoundingClientRect?.() || null;
        const visible = Boolean(
            session.wrapper?.isConnected
            && rect
            && rect.width > 0
            && rect.height > 0
        );
        let worker = null;
        let video = null;
        let encodedVideo = null;
        let presentationSequence = 0;
        if (lease.actualMode === 'worker') {
            worker = await this._workerRenderManager.readPresentationAggregate(producerId);
            presentationSequence = worker.presentationSequence;
        } else if (lease.actualMode === 'video') {
            const playbackQuality = typeof videoElement?.getVideoPlaybackQuality === 'function'
                ? videoElement.getVideoPlaybackQuality()
                : null;
            const totalVideoFrames = Number(playbackQuality?.totalVideoFrames);
            presentationSequence = Number.isSafeInteger(totalVideoFrames) && totalVideoFrames >= 0 ? totalVideoFrames : 0;
            video = {
                totalVideoFrames: Number.isSafeInteger(totalVideoFrames) && totalVideoFrames >= 0
                    ? totalVideoFrames
                    : null,
                droppedVideoFrames: Number.isSafeInteger(Number(playbackQuality?.droppedVideoFrames))
                    ? Number(playbackQuality.droppedVideoFrames)
                    : null,
                currentTime: Number.isFinite(videoElement?.currentTime) ? videoElement.currentTime : null,
                readyState: Number.isSafeInteger(videoElement?.readyState) ? videoElement.readyState : null,
                paused: videoElement?.paused === true,
                playing: videoElement?.paused === false && videoElement?.ended !== true,
                visible,
                streamLive: videoTrack?.readyState === 'live'
            };
        } else {
            const snapshot = session.encodedVideoOwner.getSnapshot();
            presentationSequence = snapshot.presentationSequence;
            encodedVideo = {
                state: snapshot.state,
                receiveStrategy: snapshot.receiveStrategy,
                admittedFrames: snapshot.admittedFrames,
                decodedFrames: snapshot.decodedFrames,
                drawnFrames: snapshot.drawnFrames,
                outstandingFrames: snapshot.outstandingFrames,
                encodedTimestamp: snapshot.encodedTimestamp,
                receiveToDrawLatencyMs: snapshot.receiveToDrawLatencyMs,
                capacitySkipCount: snapshot.capacitySkipCount,
                width: snapshot.configuredWidth,
                height: snapshot.configuredHeight
            };
        }
        this._requireStablePresentationLease(producerId, lease);
        return {
            sampledAtMs: performance.now(),
            producerId,
            requestedRenderingMode: presentation.preferredMode,
            actualRenderingMode: presentation.actualMode,
            presentationGeneration: presentation.presentationGeneration,
            workerGeneration: worker?.workerGeneration ?? session.encodedVideoOwner?.getSnapshot?.()?.generation ?? null,
            presentationSequence,
            videoElementHasSrcObject: videoElement?.srcObject !== null,
            trackProcessorAttached: this._workerRenderManager?.isTrackAttached?.(producerId, videoTrack) === true,
            exclusiveOwnership: lease.actualMode === 'worker'
                ? presentation.workerTrackAttached
                    && presentation.workerActive
                    && presentation.canvasAttached
                    && !presentation.videoTrackAttached
                : lease.actualMode === 'video'
                    ? presentation.videoTrackAttached
                    && !presentation.workerTrackAttached
                    && !presentation.workerActive
                    && !presentation.canvasAttached
                    : presentation.canvasAttached
                        && !presentation.videoTrackAttached
                        && !presentation.workerTrackAttached
                        && !presentation.workerActive,
            videoTrackId: videoTrack?.id || null,
            videoTrackEnabled: videoTrack?.enabled === true,
            streamLive: videoTrack?.readyState === 'live',
            visible,
            playing: lease.actualMode === 'video' ? video.playing : true,
            worker,
            video,
            encodedVideo
        };
    }

    getAllMediaElements() {
        return {
            videoElements: Array.from(this._sessions.values())
                .map((session) => session.videoElement)
                .filter(Boolean),
            audioElements: Array.from(this._sessions.values())
                .map((session) => session.audioElement)
                .filter(Boolean)
        };
    }

    _getWorkerRenderManager() {
        if (this._workerRenderManager) {
            return this._workerRenderManager;
        }

        const manager = this.createWorkerRenderManager(this.logger);
        if (!manager) {
            return null;
        }

        this._workerRenderManager = manager;
        if (typeof manager.addMessageListener === 'function') {
            manager.addMessageListener((producerId, message) => {
                if (message?.type === 'resize') {
                    this._applyWorkerCanvasAspect(producerId, message.width, message.height);
                }
            });
        }
        return manager;
    }

    // The worker resizes its offscreen buffer to the real frame dimensions and
    // reports them here. The placeholder canvas cannot have its width/height
    // attributes set after transferControlToOffscreen(), so the source aspect
    // ratio is enforced through layout instead: an absolutely centered box
    // with a fixed aspect-ratio and max constraints (CSS constraint transfer
    // makes this behave like object-fit: contain) — otherwise the canvas
    // letterboxes against the wrong box shape when the source is not the same
    // aspect as the tile.
    _applyWorkerCanvasAspect(producerId, width, height) {
        const session = this._sessions.get(producerId);
        const canvas = session?.pendingCanvasElement || session?.canvasElement;
        const frameWidth = Number(width);
        const frameHeight = Number(height);
        if (!canvas || !Number.isFinite(frameWidth) || !Number.isFinite(frameHeight) || frameWidth <= 0 || frameHeight <= 0) {
            return;
        }
        canvas.style.position = 'absolute';
        canvas.style.left = '0';
        canvas.style.right = '0';
        canvas.style.top = '0';
        canvas.style.bottom = '24px';
        canvas.style.margin = 'auto';
        canvas.style.width = 'auto';
        canvas.style.height = 'auto';
        canvas.style.maxWidth = '100%';
        canvas.style.maxHeight = '100%';
        canvas.style.aspectRatio = `${frameWidth} / ${frameHeight}`;
    }

    resolveSelectedRate(contract) {
        assertExactScreenShareVideoLayers(contract?.availableLayers);
        const { spatialLayer, temporalLayer } = contract.currentLayers ?? {};
        const layers = contract.availableLayers;
        if (!Number.isSafeInteger(spatialLayer) || spatialLayer < 0 || spatialLayer >= layers.spatialLayers
            || !Number.isSafeInteger(temporalLayer) || temporalLayer < 0
            || temporalLayer >= layers.temporalLayerCounts[spatialLayer]
            || typeof contract.consumerId !== 'string' || !contract.consumerId) {
            throw new TypeError('Screen watch confirmed layer identity is missing or invalid');
        }
        return layers.configuredMaxFpsBySpatialLayer[spatialLayer] / 2 ** (layers.temporalLayerCounts[spatialLayer] - temporalLayer - 1);
    }

    updateLayerContract(producerId, contract) {
        const selectedRate = this.resolveSelectedRate(contract);
        const session = this._sessions.get(producerId);
        if (!session || session.teardownReason !== null) return false;
        if (JSON.stringify(session.layerContract) === JSON.stringify(contract)) return session.presentationPromise;
        session.layerContract = structuredClone(contract);
        session.selectedRate = selectedRate;
        const target = session.presentationTarget;
        const mode = this._getPreferredMode(session);
        const unchanged = target?.consumerId === contract.consumerId
            && target.videoTrack === session.tracks?.videoTrack && target.mode === mode;
        const transition = unchanged ? session.presentationPromise
            : this._startPresentationTransition(producerId, session,
                target?.mode !== mode ? 'configured-rate-changed' : 'confirmed-layer-changed');
        if (transition !== false) this._scheduleRenderWatchdogs(producerId, session, 'layer-switch');
        return transition;
    }

    _requireRetirementComplete(outcome, observedFailure = null) {
        const failures = [...outcome.bodyFailures.filter(failure => failure.error !== observedFailure), ...outcome.disposerFailures];
        if (failures.length) throw new AggregateError(failures.map(failure => failure.error ?? failure), 'Screen watch presentation retirement failed');
        if (outcome.disposition !== 'disposed') throw new Error('Screen watch presentation retirement remains pending');
    }

    _getPreferredMode(session = null) {
        const mode = this.getScreenShareReceiveRenderingMode();
        if (mode !== 'worker' && mode !== 'video') {
            throw new Error('ScreenWatchRenderer receive rendering mode must be "worker" or "video"');
        }
        if (session !== null) {
            if (!Number.isFinite(session.selectedRate) || session.selectedRate <= 0) throw new TypeError('Screen watch selected rate authority is missing');
            if (session.selectedRate < 10) return 'worker';
        }
        return mode;
    }

    _isPresentationCurrent(producerId, session, generation, videoTrack) {
        return this._sessions.get(producerId) === session
            && session.presentationGeneration === generation
            && session.tracks?.videoTrack === videoTrack
            && session.teardownReason === null;
    }

    _notifyPresentationWaiters(session) {
        for (const resolve of session.presentationWaiters || []) {
            resolve();
        }
        session.presentationWaiters?.clear?.();
    }

    _retirePresentation(producerId, session, record, reason) {
        if (record.retirement) return record.retirement;
        session.presentationRetirements ??= [];
        session.presentationRetirements.push(record);
        record.retirement = record.child.retire(reason).then(outcome => {
            record.outcome = outcome;
            this._requireRetirementComplete(outcome, record.failure ?? null);
            return outcome;
        });
        record.retirement.catch(() => {});
        return record.retirement;
    }

    _startPresentationTransition(producerId, session, reason) {
        if (session.teardownReason !== null) return false;
        const generation = Math.max(session.presentationGeneration, this._presentationGenerationCounters.get(producerId) ?? 0) + 1;
        const videoTrack = session.tracks?.videoTrack || null;
        const mode = this._getPreferredMode(session);
        const previousPromise = session.presentationPromise ?? Promise.resolve();
        const predecessorOutcome = previousPromise.then(() => ({ disposition: 'adopted', error: null }),
            error => ({ disposition: 'failed', error }));
        const active = session.activePresentation ?? null;
        const pending = session.pendingPresentation ?? null;
        if (pending) this._retirePresentation(producerId, session, pending, 'superseded');
        session.pendingPresentation = null;
        session.presentationGeneration = generation;
        this._presentationGenerationCounters.set(producerId, generation);
        session.presentationTarget = { consumerId: session.layerContract.consumerId, videoTrack, mode };
        session.presentationTransitionReason = reason;
        session.failureCode = null;
        session.presentationWaiters ||= new Set();
        session.firstVisibleDrawPromise = new Promise((resolve, reject) => {
            session.resolveFirstVisibleDraw = resolve;
            session.rejectFirstVisibleDraw = reject;
        });
        session.firstVisibleDrawPromise.catch(() => {});
        if (pending && active && !active.child.scope.retired && active.mode === mode && active.videoTrack === videoTrack) {
            session.presentationChild = active.child;
            session.presentationGeneration = active.generation;
            session.presentationState = 'active';
            session.resolveFirstVisibleDraw(this.getPresentationState(producerId));
            const restored = Promise.all((session.presentationRetirements ?? []).map(record => record.retirement))
                .then(() => this.getPresentationState(producerId));
            session.presentationPromise = restored;
            restored.catch(() => {});
            return restored;
        }
        session.presentationState = 'starting';
        const record = { generation, mode, videoTrack, videoElement: null, canvasElement: null,
            workerStarted: false, workerHandle: null, encodedVideoOwner: null, retirement: null,
            readyCallback: null, stopPromise: null, outcome: null };
        record.rejectDraw = session.rejectFirstVisibleDraw;
        record.resolveDraw = session.resolveFirstVisibleDraw;
        record.ready = new Promise(resolve => { record.resolveReady = resolve; });
        record.child = session.ownerScope.child('decoded-presentation', {
            stop: () => { record.stopPromise ??= this._stopPresentationRecord(producerId, session, record); }
        });
        record.child.scope.adopt('presentation-resources', record, () => record.stopPromise);
        session.pendingPresentation = record;
        session.presentationChild = record.child;
        const transition = record.child.scope.run('presentation-start', async operation => {
            predecessorOutcome.then(outcome => { record.predecessorOutcome = Object.freeze(outcome); });
            if (mode === 'worker' || mode === 'webcodecs') {
                if (active?.mode === 'worker' || active?.mode === 'webcodecs') {
                    await operation.run('previous-worker-retirement', () => this._retirePresentation(producerId, session, active, reason));
                }
                await operation.run('worker-retirements', () => Promise.all(
                    (session.presentationRetirements ?? []).filter(previous => previous.workerStarted)
                        .map(previous => previous.retirement)));
            }
            if (mode === 'video') {
                await operation.run('video-retirements', () => Promise.all(
                    (session.presentationRetirements ?? []).filter(previous => previous.mode === 'video')
                        .map(previous => previous.retirement)));
            }
            if (!videoTrack) return null;
            if (mode === 'worker') {
                await this._presentWorker(producerId, session, generation, videoTrack, operation, record);
            } else {
                await this._presentVideo(producerId, session, generation, videoTrack, operation, record);
            }
            operation.commit('select-ready-presentation', () => {
                if (record.workerFailure) throw record.workerFailure.error ?? record.workerFailure;
                const previousVideoElement = session.videoElement;
                if (record.videoElement) session.videoElement = record.videoElement;
                session.canvasElement = record.canvasElement;
                session.pendingCanvasElement = null;
                session.encodedVideoOwner = record.encodedVideoOwner;
                session.workerActive = mode === 'worker';
                session.actualMode = mode;
                session.activePresentation = record;
                session.pendingPresentation = null;
                const element = record.canvasElement ?? record.videoElement;
                if (element) element.style.zIndex = '1';
                if (active) {
                    const predecessor = active.canvasElement ?? active.videoElement;
                    if (predecessor) predecessor.style.zIndex = '0';
                }
                session.presentationState = 'ready';
                if (session.videoElement !== previousVideoElement) this._replaceMediaDiagnostics(producerId, session);
                record.resolveDraw(this.getPresentationState(producerId));
                session.resolveFirstVisibleDraw = null;
                session.rejectFirstVisibleDraw = null;
            });
            if (active) await operation.run('predecessor-retirement', () => this._retirePresentation(producerId, session, active, reason));
            return operation.commit('presentation-ready', () => {
                if (!this._isPresentationCurrent(producerId, session, generation, videoTrack)) return null;
                session.presentationState = 'active';
                session.predecessorPresentationOutcome = record.predecessorOutcome ?? null;
                this._notifyPresentationWaiters(session);
                return this.getPresentationState(producerId);
            });
        }).catch(async error => {
            if (record.child.scope.isCancellation(error)) return null;
            if (record.child.scope.retired) {
                try { record.child.scope.commit('presentation-start-settled', () => {}); }
                catch (cancellation) {
                    if (record.child.scope.isCancellation(cancellation)) return null;
                    throw cancellation;
                }
            }
            record.failure = error;
            if (!this._isPresentationCurrent(producerId, session, generation, videoTrack)) throw error;
            if (session.activePresentation === record) {
                session.presentationState = 'ready';
                session.failureCode = 'SCREEN_WATCH_PRESENTATION_RETIREMENT_FAILED';
                session.rejectFirstVisibleDraw?.(error);
                this._notifyPresentationWaiters(session);
            } else if (session.activePresentation && !session.activePresentation.child.scope.retired) {
                await this._retirePresentation(producerId, session, record, 'candidate-failed');
                if (!this._isPresentationCurrent(producerId, session, generation, videoTrack)) return null;
                session.pendingPresentation = null;
                session.presentationChild = session.activePresentation.child;
                session.presentationState = 'active';
                session.failureCode = error.code ?? 'SCREEN_WATCH_PRESENTATION_FAILED';
                session.rejectFirstVisibleDraw?.(error);
                this._notifyPresentationWaiters(session);
            } else {
                await this._completePresentationFailure(producerId, session, generation, videoTrack, error, null);
            }
            throw error;
        });
        session.presentationPromise = transition;
        transition.catch(() => {});
        return transition;
    }

    _retainWorkerQuiescence(record, quiescencePromise) {
        if (!quiescencePromise || record.workerQuiescencePromise === quiescencePromise) return;
        record.workerQuiescencePromise = quiescencePromise;
        const settlement = Promise.allSettled([quiescencePromise]);
        try {
            record.child.scope.adopt('worker-quiescence', settlement, async pending => {
                const [result] = await pending;
                if (result.status === 'rejected') throw result.reason;
            });
        } catch (error) {
            if (!record.child.scope.isCancellation(error)) throw error;
        }
    }

    _presentWorker(producerId, session, generation, videoTrack, presentationScope, record) {
        return presentationScope.run('presentWorker', async operation => {
            const workerManager = this._getWorkerRenderManager();
            if (!workerManager) throw Object.assign(new Error('Worker screen share rendering is unavailable on this device'),
                { code: 'SCREEN_WATCH_WORKER_UNSUPPORTED' });
            const canvas = session.wrapper.ownerDocument.createElement('canvas');
            canvas.style.zIndex = '0';
            canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:calc(100% - 24px);background:black;border-radius:4px;object-fit:contain;z-index:0;';
            record.canvasElement = canvas;
            session.pendingCanvasElement = canvas;
            session.wrapper.insertBefore(canvas, session.videoElement);
            record.workerStarted = true;
            const handle = await operation.run('worker-start', () => workerManager.setupWorkerRendering(producerId, videoTrack, canvas, {
                onFirstFrame: receipt => record.resolveReady(receipt),
                onFailure: failure => {
                    record.workerFailure = failure;
                    this._retainWorkerQuiescence(record, failure.quiescencePromise);
                    if (session.pendingPresentation === record) record.resolveReady({ failure });
                    else this._beginRuntimeWorkerFailure(producerId, session, session.presentationGeneration, videoTrack, canvas, failure);
                }
            }).catch(error => {
                this._retainWorkerQuiescence(record, error.quiescencePromise);
                operation.commit('worker-startup-settled', () => {});
                error.code ||= 'SCREEN_WATCH_WORKER_STARTUP_FAILED';
                throw error;
            }));
            operation.commit('worker-handle-adopted', () => { record.workerHandle = handle; });
            const receipt = await operation.wait('worker-first-draw', () => record.ready);
            operation.commit('worker-draw-ready', () => {
                const failure = record.workerFailure ?? receipt?.failure;
                if (failure) throw failure.error ?? failure;
            });
        });
    }


    _presentVideo(producerId, session, generation, videoTrack, presentationScope, record) {
        return presentationScope.run('presentVideo', async operation => {
            const videoElement = session.activePresentation?.mode === 'video'
                ? session.videoElement.cloneNode(false) : session.videoElement;
            record.videoElement = videoElement;
            videoElement.style.position = 'absolute';
            videoElement.style.zIndex = '0';
            if (videoElement !== session.videoElement) session.wrapper.insertBefore(videoElement, session.videoElement);
            const schedule = () => {
                record.readyCallback = videoElement.requestVideoFrameCallback((now, metadata) => {
                    record.readyCallback = null;
                    if (record.child.scope.retired) return;
                    if (Number.isFinite(now) && Number.isFinite(metadata?.presentationTime)
                        && Number.isSafeInteger(metadata?.presentedFrames) && metadata.presentedFrames > 0) {
                        record.resolveReady(metadata);
                    } else schedule();
                });
            };
            schedule();
            operation.bindMedia({ resource: videoElement, logger: this.logger, report: failure => reportOwnerFailure(this.logger, failure) });
            this._attachPlainVideoStream(videoElement, videoTrack);
            try {
                await operation.waitMedia({ site: 'playback-element-play', operation: 'play', resource: videoElement,
                    start: () => videoElement.play() });
            } catch (error) {
                if (operation.isCancellation(error)) throw error;
                operation.commit('video-playback-failed', () => { error.code ||= 'SCREEN_WATCH_VIDEO_PLAYBACK_FAILED'; });
                throw error;
            }
            await operation.wait('video-first-draw', () => record.ready);
        });
    }

    _beginRuntimeWorkerFailure(producerId, session, generation, videoTrack, canvas, failure) {
        if (
            !this._isPresentationCurrent(producerId, session, generation, videoTrack)
            || (session.canvasElement !== canvas && session.pendingCanvasElement !== canvas)
        ) {
            return false;
        }
        const nextGeneration = Math.max(generation, this._presentationGenerationCounters.get(producerId) ?? 0) + 1;
        session.presentationGeneration = nextGeneration;
        this._presentationGenerationCounters.set(producerId, nextGeneration);
        const error = failure?.error
            ? failure.error
            : (failure || new Error('Worker screen share rendering failed'));
        error.code ||= failure?.source === 'worker-runtime'
            ? 'SCREEN_WATCH_WORKER_RUNTIME_FAILED'
            : 'SCREEN_WATCH_WORKER_RENDER_FAILED';
        const transition = this._completePresentationFailure(
            producerId,
            session,
            nextGeneration,
            videoTrack,
            error,
            failure?.quiescencePromise || null
        ).then(() => {
            throw error;
        });
        session.presentationPromise = transition;
        transition.catch(() => {});
        return true;
    }

    _completePresentationFailure(
        producerId,
        session,
        generation,
        videoTrack,
        error,
        failureQuiescencePromise
    ) {
        if (
            this._sessions.get(producerId) !== session
            || session.presentationGeneration !== generation
            || session.tracks?.videoTrack !== videoTrack
        ) {
            return Promise.resolve(false);
        }
        session.presentationState = 'stopping';
        session.actualMode = null;
        this._clearRenderWatchdogs(producerId, session);
        const cleanupPromise = this._stopPresentationResources(producerId, session);
        const quiescencePromise = Promise.allSettled([failureQuiescencePromise, cleanupPromise]);
        session.ownerScope.adopt('presentation-failure-quiescence', quiescencePromise, async pending => {
            const settled = await pending;
            const failures = settled.filter(result => result.status === 'rejected').map(result => result.reason);
            if (failures.length) throw new AggregateError(failures, 'Screen watch failure quiescence failed');
        });
        return session.ownerScope.run('presentation-failure', async operation => {
            const settled = await operation.run('failure-quiescence', () => quiescencePromise);
            if (
                this._sessions.get(producerId) !== session
                || session.presentationGeneration !== generation
                || session.tracks?.videoTrack !== videoTrack
            ) {
                return false;
            }
            const quiescenceFailure = settled.find((result) => result.status === 'rejected');
            operation.commit('presentation-failed', () => {
                session.presentationState = 'failed';
                session.actualMode = null;
                session.failureCode = error?.code || 'SCREEN_WATCH_PRESENTATION_FAILED';
                session.workerActive = false;
                session.rejectFirstVisibleDraw?.(error);
                session.resolveFirstVisibleDraw = null;
                session.rejectFirstVisibleDraw = null;
                this.setVisualState(
                    producerId,
                    'error',
                    this._getPreferredMode() === 'webcodecs'
                        ? 'Unable to decode this screen share.'
                        : 'Unable to render this screen share. Choose another receive rendering mode and try again.'
                );
                this._notifyPresentationWaiters(session);
                this.logger?.client?.error?.('[ScreenWatchRenderer] Screen watch presentation failed', {
                    producerId,
                    preferredMode: this._getPreferredMode(),
                    presentationGeneration: generation,
                    failureCode: session.failureCode,
                    error: error?.message || String(error),
                    quiescenceError: quiescenceFailure?.reason?.message || null
                });
            });
            if (error?.code === SCREEN_WATCH_FRAME_DIMENSIONS_EXCEEDED) {
                Promise.resolve(this.onUnsafeFrameDimensions(producerId, error)).catch((stopError) => {
                    this.logger?.client?.error?.('[ScreenWatchRenderer] Unsafe screen share stop failed', {
                        producerId,
                        code: error.code,
                        error: stopError
                    });
                });
            }
            return true;
        });
    }

    _attachPlainVideoStream(videoElement, videoTrack) {
        if (!videoElement || !videoTrack) {
            throw new Error('Plain video presentation requires a video element and track');
        }

        videoElement.style.display = '';
        videoElement.muted = true;
        videoElement.autoplay = true;
        videoElement.playsInline = true;
        videoElement.srcObject = new MediaStream([videoTrack]);
    }

    _replaceMediaDiagnostics(producerId, session) {
        this._clearMediaDiagnostics(session);

        const cleanup = [];
        const videoElement = session.videoElement || null;
        if (videoElement) {
            for (const [eventType, level] of Object.entries(VIDEO_DIAGNOSTIC_EVENT_LEVELS)) {
                const handler = () => {
                    const activeLevel = session.teardownReason ? 'debug' : level;
                    this.logger?.client?.[activeLevel]?.(`[ScreenWatchRenderer] video ${eventType}`, {
                        producerId,
                        teardownReason: session.teardownReason || null,
                        workerActive: session.workerActive === true,
                        video: summarizeVideoElement(videoElement),
                        canvas: summarizeCanvasElement(session.canvasElement),
                        workerStats: summarizeWorkerStats(this.getRenderStats(producerId))
                    });
                };
                videoElement.addEventListener(eventType, handler);
                cleanup.push(() => videoElement.removeEventListener(eventType, handler));
            }

            const errorHandler = (event) => {
                this.logger?.client?.error?.('[ScreenWatchRenderer] video element error', {
                    producerId,
                    errorCode: videoElement.error?.code ?? null,
                    errorMessage: videoElement.error?.message ?? null,
                    eventType: event?.type || null,
                    video: summarizeVideoElement(videoElement)
                });
            };
            videoElement.addEventListener('error', errorHandler);
            cleanup.push(() => videoElement.removeEventListener('error', errorHandler));
        }

        for (const track of [session.tracks?.videoTrack, session.tracks?.audioTrack].filter(Boolean)) {
            const logTrackEvent = (eventType) => {
                const level = eventType === 'unmute' ? 'debug' : 'warn';
                this.logger?.client?.[level]?.(`[ScreenWatchRenderer] ${track.kind} track ${eventType}`, {
                    producerId,
                    track: summarizeTrack(track),
                    video: summarizeVideoElement(videoElement),
                    workerActive: session.workerActive === true
                });
            };
            const onMute = () => logTrackEvent('mute');
            const onUnmute = () => {
                logTrackEvent('unmute');
                if (track.kind !== 'audio') {
                    return;
                }
                const audioElement = session.audioElement || null;
                const needsLinuxRetry = this.getRuntimePlatform() === 'linux' && [
                    session.audioPlaybackBlocked === true,
                    audioElement?.muted === true,
                    audioElement?.paused === true
                ].includes(true);
                if (!needsLinuxRetry) {
                    return;
                }
                session.audioSyncPromise = this._syncAudioElement(producerId, session, track);
            };
            const onEnded = () => logTrackEvent('ended');
            track.addEventListener?.('mute', onMute);
            track.addEventListener?.('unmute', onUnmute);
            track.addEventListener?.('ended', onEnded);
            cleanup.push(() => track.removeEventListener?.('mute', onMute));
            cleanup.push(() => track.removeEventListener?.('unmute', onUnmute));
            cleanup.push(() => track.removeEventListener?.('ended', onEnded));
        }

        session.diagnosticCleanup = cleanup;
    }

    _clearMediaDiagnostics(session) {
        for (const cleanup of session?.diagnosticCleanup || []) {
            try {
                cleanup();
            } catch (error) {}
        }
        if (session) {
            session.diagnosticCleanup = [];
        }
    }

    async _readWatchdogProgress(producerId, scope) {
        return scope.run('watchdog-progress-read', async operation => {
            this._requireStablePresentationLease(producerId);
            const aggregate = await operation.run('presentation-aggregate', async () => {
                try {
                    return await this.readPresentationAggregate(producerId);
                } catch (error) {
                    operation.commit('presentation-aggregate settlement', () => null);
                    throw error;
                }
            });
            return {
                actualMode: aggregate.actualRenderingMode,
                presentationGeneration: aggregate.presentationGeneration,
                presentationSequence: aggregate.presentationSequence,
                aggregate
            };
        });
    }

    _scheduleRenderWatchdogs(producerId, session, reason) {
        this._clearRenderWatchdogs(producerId, session);
        const generation = session.renderWatchdogGeneration;
        const presentationGeneration = session.presentationGeneration;
        const presentationTransition = session.presentationPromise;
        const renderProgressBaseline = {
            atMs: Date.now(),
            atMonoMs: performance.now(),
            actualMode: null,
            presentationGeneration,
            presentationSequence: null,
            unavailableReason: null
        };
        const record = { session, generation, presentationGeneration, presentationTransition,
            baseline: renderProgressBaseline, timers: [], child: null, baselinePromise: null };
        record.child = session.ownerScope.child('render-watchdog', {
            stop: () => {
                for (const timer of record.timers) clearTimeout(timer);
            }
        });
        const scope = record.child.scope;
        const assertOperationLease = stage => scope.commit(stage, () => true);
        const disposed = () => ({ disposition: 'disposed', reason: 'presentation-retired' });
        session.renderProgressBaseline = renderProgressBaseline;
        record.baselinePromise = scope.run('render-progress-baseline', async operation => {
            await operation.wait('presentation-ready', () => presentationTransition);
            if (this._getPreferredMode() === 'webcodecs') {
                await operation.wait('first-visible-draw', () => session.firstVisibleDrawPromise);
            }
            assertOperationLease('before cadence baseline');
            const lease = this._requireStablePresentationLease(producerId);
            const cadence = await this._readWatchdogProgress(producerId, operation);
            assertOperationLease('cadence baseline completion');
            if (lease.session !== session || lease.presentationGeneration !== presentationGeneration
                || cadence.actualMode !== lease.actualMode || cadence.presentationGeneration !== presentationGeneration) {
                throw createPresentationCadenceUnavailableError('Render watchdog cadence baseline lease changed');
            }
            operation.commit('publish cadence baseline', () => {
                renderProgressBaseline.actualMode = lease.actualMode;
                renderProgressBaseline.presentationSequence = cadence.presentationSequence;
            });
            if (reason === 'stall-rearm' || reason === 'layer-switch') {
                await operation.run('RTP baseline', () => this.captureWatchedVideoRtpProgressBaseline(producerId, { assertOperationLease }));
                assertOperationLease('RTP baseline completion');
            }
            operation.commit('publish baseline', () => {
                renderProgressBaseline.atMs = Date.now();
                renderProgressBaseline.atMonoMs = performance.now();
            });
        }).catch(error => {
            if (scope.isCancellation(error)) return disposed();
            renderProgressBaseline.unavailableReason = resolveErrorReason(error);
        });
        session.renderProgressBaselinePromise = record.baselinePromise;
        this._renderWatchdogTimers.set(producerId, record);
        for (const delayMs of [3500, 8000, 15000, 25000]) {
            record.timers.push(setTimeout(() => {
                this._runRenderWatchdog(producerId, session, generation, reason, delayMs, record)
                    .catch(error => {
                        this.logger?.client?.debug?.('[ScreenWatchRenderer] Render watchdog checkpoint failed', {
                            producerId, delayMs, error: error?.message || error
                        });
                    }).finally(() => {
                        if (delayMs === 25000) this._scheduleWatchdogRearm(producerId, session, generation);
                    });
            }, delayMs));
        }
    }

    _scheduleWatchdogRearm(producerId, session, generation) {
        const record = this._renderWatchdogTimers.get(producerId);
        if (!record || record.session !== session || record.generation !== generation || record.rearmTimer !== undefined) return;
        const isCurrent = () => this._sessions.get(producerId) === session
            && session.renderWatchdogGeneration === generation
            && session.presentationGeneration === record.presentationGeneration
            && session.presentationPromise === record.presentationTransition
            && !session.teardownReason;
        if (!isCurrent()) return;
        record.rearmTimer = setTimeout(() => {
            if (!isCurrent()) return;
            this._scheduleRenderWatchdogs(producerId, session, 'stall-rearm');
        }, 5000);
        record.timers.push(record.rearmTimer);
    }

    _clearRenderWatchdogs(producerId, session = this._sessions.get(producerId) || null) {
        const timerRecord = this._renderWatchdogTimers.get(producerId);
        if (timerRecord) {
            timerRecord.retirement = timerRecord.child.retire('watchdog-replaced');
        }
        if (this._renderWatchdogTimers.get(producerId) === timerRecord) {
            this._renderWatchdogTimers.delete(producerId);
        }
        if (session) {
            const previousGeneration = Number.isSafeInteger(session.renderWatchdogGeneration)
                ? session.renderWatchdogGeneration
                : 0;
            session.renderWatchdogGeneration = previousGeneration + 1;
        }
    }

    async _runRenderWatchdog(producerId, session, generation, reason, delayMs, capturedRecord = this._renderWatchdogTimers.get(producerId)) {
        if (!capturedRecord || capturedRecord.generation !== generation) {
            return { disposition: 'disposed', reason: 'presentation-retired' };
        }
        const scope = capturedRecord.child.scope;
        try {
            return await scope.run('render-watchdog-checkpoint', operation =>
                this._observeRenderWatchdog(producerId, session, reason, delayMs, capturedRecord, operation));
        } catch (error) {
            if (scope.isCancellation(error)) return { disposition: 'disposed', reason: 'presentation-retired' };
            throw error;
        }
    }

    async _observeRenderWatchdog(producerId, session, reason, delayMs, record, operation) {
        const assertOperationLease = stage => record.child.scope.commit(stage, () => true);
        assertOperationLease('watchdog callback entry');
        if (!session.pendingPresentation && session.presentationState === 'active') await operation.run('baseline completion', () => record.baselinePromise);
        assertOperationLease('after render progress baseline');
        const videoTrack = session.tracks?.videoTrack || null;
        const videoElement = session.videoElement || null;
        const workerStats = this.getRenderStats(producerId);
        const progressBaseline = record.baseline;
        let selectedCadence = null;
        let selectedActualMode = null;
        let presentationCadenceError = null;
        try {
            if (
                progressBaseline.unavailableReason
                || !Number.isSafeInteger(progressBaseline.presentationSequence)
                || progressBaseline.presentationSequence < 0
            ) {
                throw createPresentationCadenceUnavailableError(
                    `Render watchdog baseline is unavailable: ${progressBaseline.unavailableReason || 'invalid-sequence'}`
                );
            }
            const presentation = this.getPresentationState(producerId);
            if (
                presentation?.presentationState !== 'active'
                || presentation.preferredMode !== presentation.actualMode
                || (
                    progressBaseline.actualMode !== null
                    && presentation.actualMode !== progressBaseline.actualMode
                )
                || presentation.presentationGeneration !== progressBaseline.presentationGeneration
            ) {
                throw createPresentationCadenceUnavailableError('Render watchdog presentation lease changed');
            }
            selectedActualMode = presentation.actualMode;
            selectedCadence = await this._readWatchdogProgress(producerId, operation);
        } catch (error) {
            if (record.child.scope.retired) throw error;
            presentationCadenceError = error;
        }
        assertOperationLease('after selected presentation cadence read');
        const hasAnyRenderProgress = Boolean(
            selectedCadence
            && selectedCadence.actualMode === selectedActualMode
            && selectedCadence.presentationGeneration === progressBaseline.presentationGeneration
            && selectedCadence.presentationSequence > progressBaseline.presentationSequence
        );
        const observedAtMonoMs = performance.now();
        const intervalMs = observedAtMonoMs - progressBaseline.atMonoMs;
        const presentedFps = hasAnyRenderProgress && intervalMs > 0
            ? (selectedCadence.presentationSequence - progressBaseline.presentationSequence) * 1000 / intervalMs
            : 0;
        const producerPaused = this.isWatchedProducerPaused(producerId) === true;
        const stableFlow = presentedFps > 5 && !producerPaused;
        const hasRenderProgress = reason === 'stall-rearm' ? stableFlow : hasAnyRenderProgress;
        const stalledReason = !hasRenderProgress && !producerPaused && delayMs >= 25000 ? reason : null;
        if (operation.commit('watchdog publication', () => this.onWatchdogProgress(producerId, {
            stableFlow, renderProgress: hasRenderProgress, stalledReason, observedAtMonoMs, assertOperationLease
        })) !== true) return;
        operation.commit('watchdog publication', () => this._recordWatchdogEvent(session, 'checkpoint', {
            producerId,
            reason,
            delayMs,
            healthy: hasRenderProgress,
            presentedFps,
            presentationGeneration: progressBaseline.presentationGeneration,
            baselineSequence: progressBaseline.presentationSequence,
            observedSequence: selectedCadence?.presentationSequence ?? null,
            attemptedAction: 'none',
            completionResult: 'not-attempted',
            actionDisposition: hasRenderProgress ? 'healthy-no-action' : 'unhealthy-observed',
            error: presentationCadenceError?.message || null
        }));

        if (hasRenderProgress) {
            operation.commit('healthy cadence baseline', () => {
                progressBaseline.atMs = Date.now();
                progressBaseline.presentationSequence = selectedCadence.presentationSequence;
                progressBaseline.atMonoMs = observedAtMonoMs;
            });
            if (reason === 'stall-rearm' || reason === 'layer-switch') {
                await operation.run('healthy RTP baseline', () => this.captureWatchedVideoRtpProgressBaseline(producerId, { assertOperationLease }));
                assertOperationLease('healthy checkpoint RTP baseline');
            }
            if (delayMs === 3500) {
                this.logger?.client?.debug?.('[ScreenWatchRenderer] Remote screen watch render path is producing frames', {
                    producerId,
                    reason,
                    delayMs,
                    selectedCadence,
                    workerActive: session.workerActive === true,
                    video: summarizeVideoElement(videoElement),
                    canvas: summarizeCanvasElement(session.canvasElement),
                    workerStats: summarizeWorkerStats(workerStats)
                });
            }
            return;
        }
        operation.commit('watchdog publication', () => this._recordWatchdogEvent(session, 'unhealthy', {
            producerId,
            reason,
            delayMs,
            presentationGeneration: progressBaseline.presentationGeneration,
            baselineSequence: progressBaseline.presentationSequence,
            observedSequence: selectedCadence?.presentationSequence ?? null,
            attemptedAction: 'none',
            completionResult: 'not-attempted',
            actionDisposition: 'recovery-pending',
            error: presentationCadenceError?.message || null
        }));

        // A paused watched producer legitimately delivers no frames: black is
        // expected, so a paused watch never warns and never runs recovery.
        const stillStalledAfterRecovery = delayMs >= 25000;
        if (stillStalledAfterRecovery && !producerPaused) {
            // recovery already ran at 8s/15s — capture the RTP receive
            // picture alongside the warn so the stall is attributable.
            try {
                assertOperationLease('before stall RTP diagnostics');
                await operation.run('stall RTP diagnostics', () => this.logWatchedVideoRtpDiagnostics(producerId, `render-watchdog-warn-${delayMs}ms`));
            } catch (error) {
                if (record.child.scope.retired) throw error;
                this.logger?.client?.debug?.('[ScreenWatchRenderer] RTP diagnostics collection failed', {
                    producerId, delayMs, error: error?.message || error
                });
            }
            assertOperationLease('after stall RTP diagnostics');
        }

        this.logger?.client?.debug?.(
            stillStalledAfterRecovery
                ? '[ScreenWatchRenderer] Remote screen watch still has no video frame after stall recovery'
                : '[ScreenWatchRenderer] Remote screen watch has not rendered a video frame',
            {
                producerId,
                reason,
                delayMs,
                producerPaused,
                workerActive: session.workerActive === true,
                renderProgressBaseline: progressBaseline || null,
                presentationCadenceError: presentationCadenceError?.message || null,
                selectedCadence,
                videoTrack: summarizeTrack(videoTrack),
                audioTrack: summarizeTrack(session.tracks?.audioTrack || null),
                video: summarizeVideoElement(videoElement),
                canvas: summarizeCanvasElement(session.canvasElement),
                workerStats: summarizeWorkerStats(workerStats)
            }
        );
        const recoveryCheckpointMs = reason === 'layer-switch' ? 3500 : 8000;
        if (delayMs >= recoveryCheckpointMs && !stillStalledAfterRecovery && !producerPaused) {
            const recoveryAuthority = this.getDiagnosticEventIdentity(producerId);
            try {
                assertOperationLease('before render-stall recovery hook');
                operation.commit('watchdog publication', () => this._recordWatchdogEvent(session, 'recovery-attempt', {
                    ...recoveryAuthority,
                    producerId,
                    reason,
                    delayMs,
                    attemptedAction: 'onRenderStalled',
                    completionResult: 'pending',
                    actionDisposition: 'attempted',
                    error: null
                }));
                const recovery = await operation.run('stall recovery', () => this.onRenderStalled(producerId, {
                    delayMs, reason, assertOperationLease
                }));
                assertOperationLease('render-stall recovery completion');
                operation.commit('watchdog publication', () => this._recordWatchdogEvent(session, 'recovery-completion', {
                    ...recoveryAuthority, producerId, reason, delayMs,
                    presentationGeneration: progressBaseline.presentationGeneration,
                    recovered: recovery?.recovered === true,
                    recoveryReason: recovery?.reason || null,
                    attemptedAction: 'onRenderStalled', completionResult: 'completed',
                    actionDisposition: recovery?.recovered === true ? 'recovered' : 'recovery-no-action',
                    error: null
                }));
            } catch (error) {
                if (record.child.scope.retired) throw error;
                operation.commit('watchdog publication', () => this._recordWatchdogEvent(session, 'recovery-completion', {
                    ...recoveryAuthority,
                    producerId,
                    reason,
                    delayMs,
                    attemptedAction: 'onRenderStalled',
                    completionResult: 'failed',
                    actionDisposition: 'recovery-failed',
                    error: error?.message || String(error)
                }));
                this.logger?.client?.debug?.('[ScreenWatchRenderer] Render-stall recovery hook failed', {
                    producerId,
                    delayMs,
                    error: error?.message || error
                });
            }
        }
    }

    _logSessionState(stage, producerId, session) {
        this.logger?.client?.debug?.(`[ScreenWatchRenderer] ${stage}`, {
            producerId,
            teardownReason: session.teardownReason || null,
            workerActive: session.workerActive === true,
            hasCanvas: Boolean(session.canvasElement),
            videoTrack: summarizeTrack(session.tracks?.videoTrack || null),
            audioTrack: summarizeTrack(session.tracks?.audioTrack || null),
            video: summarizeVideoElement(session.videoElement)
        });
    }

    _syncAudioElement(producerId, session, audioTrack) {
        if (!audioTrack) {
            return this._cleanupAudioElement(session).then(() => mediaResult('applied'));
        }
        let record = session.audioChild;
        try {
            session.ownerScope.commit('audio-admission', () => {
                if (record?.track === audioTrack && !record.child.scope.retired) return;
                this._cleanupAudioElement(session);
                const element = document.createElement('audio');
                record = { element, track: audioTrack, child: null, promise: null, result: null };
                record.child = session.ownerScope.child('watch-audio', {
                    stop: () => this._stopAudioElement(session, record)
                });
                session.audioChild = record;
                session.audioElement = element;
                record.child.scope.bindMedia({ resource: element, logger: this.logger,
                    report: failure => reportOwnerFailure(this.logger, failure) });
                registerMediaSinkTarget(element, record.child.scope);
                element.autoplay = true;
                element.playsInline = true;
                element.style.display = 'none';
                element.dataset.screenWatchAudioTrackId = audioTrack.id;
                element.srcObject = new MediaStream([audioTrack]);
                document.body.appendChild(element);
            });
        } catch (error) {
            if (session.ownerScope.isCancellation(error)) return Promise.resolve(mediaResult('cancelled', 'owner-retired'));
            reportOwnerFailure(this.logger, { owner: 'watch-audio', stage: 'audio-admission', error });
            this._cleanupAudioElement(session);
            return Promise.resolve(mediaResult('failed', 'audio-admission-failed', null, error));
        }
        if (record.promise) return record.promise;
        const { element, child } = record;
        const command = runMediaCommand(child.scope, 'audio-sync', async operation => {
            const selectedAudioOutput = this.getSelectedAudioOutput();
            if (selectedAudioOutput) {
                await operation.run('watch-sink-routing', () => routeMediaElementSink(element, selectedAudioOutput, { scope: operation, label: 'screen watch audio' }));
            }
            operation.commit('audio-unmute', () => { element.muted = false; });
            try {
                await operation.waitMedia({ site: 'playback-element-play', operation: 'play', resource: element,
                    start: () => element.play() });
                return operation.commit('audio-playing', () => {
                    session.audioPlaybackBlocked = false;
                    return mediaResult('applied');
                });
            } catch (error) {
                if (operation.isCancellation(error)) throw error;
                if (error.name !== 'NotAllowedError') throw error;
                if (this.getRuntimePlatform() === 'linux') {
                    return operation.commit('audio-blocked', () => {
                        session.audioPlaybackBlocked = true;
                        element.muted = false;
                        return mediaResult('refused', 'autoplay-blocked', null, error);
                    });
                }
                operation.commit('audio-muted-retry', () => { element.muted = true; });
                await operation.waitMedia({ site: 'playback-element-play', operation: 'play', resource: element,
                    start: () => element.play() });
                return operation.commit('audio-muted-playing', () => mediaResult('applied'));
            }
        }, failure => reportOwnerFailure(this.logger, failure));
        record.promise = command.then(result => {
            record.result = result;
            record.promise = null;
            return result;
        });
        return record.promise;
    }

    _stopAudioElement(session, record) {
        const failures = [];
        for (const stop of [() => record.element.pause(), () => { record.element.srcObject = null; }, () => record.element.remove()]) {
            try { stop(); } catch (error) { failures.push(error); }
        }
        if (session.audioElement === record.element) {
            session.audioElement = null;
            session.audioPlaybackBlocked = false;
        }
        if (failures.length) throw new AggregateError(failures, 'Screen watch audio stop failed');
    }

    _detachVideoElementPlayback(videoElement) {
        if (!videoElement) {
            return;
        }

        try {
            videoElement.pause?.();
        } catch (error) {}
        try {
            videoElement.srcObject = null;
        } catch (error) {}
        videoElement.muted = true;
    }

    _stopPresentationRecord(producerId, session, record) {
        record.resolveReady(null);
        if (record.child.scope.retired) {
            try { record.child.scope.commit('first-draw-retired', () => {}); }
            catch (error) { record.rejectDraw(error); }
        }
        const failures = [];
        const attempt = stop => { try { stop(); } catch (error) { failures.push(error); } };
        if (record.readyCallback !== null) attempt(() => record.videoElement.cancelVideoFrameCallback(record.readyCallback));
        if (record.videoElement) {
            attempt(() => record.videoElement.pause());
            attempt(() => { record.videoElement.srcObject = null; });
            if (record.videoElement !== session.videoElement) attempt(() => record.videoElement.remove());
        }
        attempt(() => record.canvasElement?.remove());
        if (session.canvasElement === record.canvasElement) session.canvasElement = null;
        if (session.pendingCanvasElement === record.canvasElement) session.pendingCanvasElement = null;
        const stops = [];
        if (record.workerStarted) attempt(() => stops.push(this._workerRenderManager.cleanup(producerId)));
        if (record.encodedVideoOwner) attempt(() => stops.push(record.encodedVideoOwner.stop('presentation stopped')));
        return Promise.allSettled(stops).then(results => {
            failures.push(...results.filter(result => result.status === 'rejected').map(result => result.reason));
            if (failures.length) throw new AggregateError(failures, 'Screen watch presentation cleanup failed');
        });
    }

    _joinPresentationStops(stops) {
        return Promise.allSettled(stops).then(results => {
            const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
            if (failures.length === 1) throw failures[0];
            if (failures.length > 1) throw new AggregateError(failures, 'Screen watch presentation stop failed');
            return results.map(result => result.value);
        });
    }

    _stopPresentationResources(producerId, session) {
        const records = new Set([session.activePresentation, session.pendingPresentation].filter(Boolean));
        for (const record of records) this._retirePresentation(producerId, session, record, 'presentation-failed');
        session.presentationChild = null;
        session.activePresentation = null;
        session.pendingPresentation = null;
        const stops = (session.presentationRetirements ?? []).map(record => record.retirement);
        session.canvasElement = null;
        session.pendingCanvasElement = null;
        session.workerActive = false;
        session.encodedVideoOwner = null;
        return this._joinPresentationStops(stops);
    }

    _beginPresentationStop(producerId, session) {
        this._clearRenderWatchdogs(producerId, session);
        session.presentationGeneration = Math.max(session.presentationGeneration, this._presentationGenerationCounters.get(producerId) ?? 0) + 1;
        this._presentationGenerationCounters.set(producerId, session.presentationGeneration);
        session.presentationState = 'stopping';
        session.actualMode = null;
        session.failureCode = null;
        session.rejectFirstVisibleDraw?.(new Error('Screen watch presentation stopped before first draw'));
        session.resolveFirstVisibleDraw = null;
        session.rejectFirstVisibleDraw = null;
        const records = new Set([session.activePresentation, session.pendingPresentation].filter(Boolean));
        for (const record of records) this._retirePresentation(producerId, session, record, 'presentation-stopped');
        session.presentationChild = null;
        session.activePresentation = null;
        session.pendingPresentation = null;
        const stops = (session.presentationRetirements ?? []).map(record => record.retirement);
        const transition = this._joinPresentationStops(stops);
        session.presentationPromise = transition;
        transition.catch(() => {});
        this._notifyPresentationWaiters(session);
        return transition;
    }

    _cleanupAudioElement(session) {
        const record = session?.audioChild;
        if (!record) return Promise.resolve(null);
        session.audioChild = null;
        session.audioRetirements ??= [];
        const retirement = { record, outcome: null, promise: null };
        session.audioRetirements.push(retirement);
        retirement.promise = record.child.retire('watch audio stopped').then(outcome => {
            retirement.outcome = outcome;
            for (const failure of [...outcome.bodyFailures, ...outcome.disposerFailures]) reportOwnerFailure(this.logger, failure);
            return outcome;
        });
        return retirement.promise;
    }
}

import {
    SCREEN_WATCH_FRAME_POLICY,
    validateScreenWatchFrameDimensions
} from './screenWatchFrameDimensions.js';
import { hasExactObjectKeys } from './screenWatchContractValidation.js';

/**
 * WorkerRenderManager.js
 *
 * Manager for off-main-thread video rendering using Web Workers.
 * Uses MediaStreamTrackProcessor to read VideoFrames from a video track
 * and transfers them to a Web Worker for rendering on an OffscreenCanvas.
 *
 * This architecture moves frame display off the main thread, preventing
 * JS execution from causing frame drops during high-FPS video playback.
 *
 * @requires Chrome 94+ (MediaStreamTrackProcessor, VideoFrame, OffscreenCanvas)
 */

// while stopping, transferred VideoFrames may still sit in the worker's
// incoming message queue; worker.terminate() discards that queue and strands
// them (GC-without-close). The worker self-closes 250ms after its delivery
// barrier is met, so main-thread termination is only a last resort for a
// wedged worker — terminating an already-self-closed worker is a no-op.
const WORKER_TERMINATE_LAST_RESORT_MS = 10000;
const WORKER_READY_TIMEOUT_MS = 5000;
const WORKER_CADENCE_TIMEOUT_MS = 3000;
const WORKER_CADENCE_UNAVAILABLE_CODE = 'SCREEN_WATCH_PRESENTATION_CADENCE_UNAVAILABLE';
function createWorkerCadenceUnavailableError(message) {
    const error = new Error(message);
    error.code = WORKER_CADENCE_UNAVAILABLE_CODE;
    return error;
}

function normalizeWorkerUrl(workerUrl) {
    if (typeof workerUrl !== 'string' || !workerUrl.trim()) {
        throw new Error('[WorkerRender] workerUrl dependency is required');
    }
    return workerUrl.trim();
}

function hasSupportedWorkerRendering(dependencies) {
    if (!dependencies || typeof dependencies !== 'object') {
        return false;
    }

    const {
        WorkerClass,
        MediaStreamTrackProcessorClass,
        HTMLCanvasElementClass,
        OffscreenCanvasClass
    } = dependencies;

    return typeof WorkerClass === 'function'
        && typeof MediaStreamTrackProcessorClass === 'function'
        && typeof OffscreenCanvasClass === 'function'
        && typeof HTMLCanvasElementClass === 'function'
        && typeof HTMLCanvasElementClass.prototype?.transferControlToOffscreen === 'function';
}

function validateWorkerRenderingDependencies(dependencies) {
    if (!dependencies || typeof dependencies !== 'object') {
        throw new Error('[WorkerRender] browser runtime dependencies are required');
    }

    const normalized = {
        workerUrl: normalizeWorkerUrl(dependencies.workerUrl),
        WorkerClass: dependencies.WorkerClass,
        MediaStreamTrackProcessorClass: dependencies.MediaStreamTrackProcessorClass,
        HTMLCanvasElementClass: dependencies.HTMLCanvasElementClass,
        OffscreenCanvasClass: dependencies.OffscreenCanvasClass
    };

    if (!hasSupportedWorkerRendering(normalized)) {
        throw new Error('[WorkerRender] worker rendering browser dependencies are unavailable');
    }

    return normalized;
}

export class WorkerRenderManager {
    constructor(logger, dependencies) {
        this.logger = logger;
        const normalizedDependencies = validateWorkerRenderingDependencies(dependencies);
        this._workerUrl = normalizedDependencies.workerUrl;
        this._WorkerClass = normalizedDependencies.WorkerClass;
        this._MediaStreamTrackProcessorClass = normalizedDependencies.MediaStreamTrackProcessorClass;
        this._HTMLCanvasElementClass = normalizedDependencies.HTMLCanvasElementClass;
        this._OffscreenCanvasClass = normalizedDependencies.OffscreenCanvasClass;
        this._workers = new Map();      // producerId → Worker
        this._processors = new Map();   // producerId → MediaStreamTrackProcessor
        this._readers = new Map();       
                this._pumpSessions = new Map();
        this._stats = new Map();        // producerId → latest stats
        this._messageListeners = new Set();
        this._workerStates = new WeakMap(); // Worker -> lifecycle state for async shutdown
        this._firstFrameTimers = new Map(); // producerId -> { worker, timer }
        this._firstFrameTransferred = new Set();
        this._firstFrameRendered = new Set();
        this._generationCounter = 0;
        this._aggregateRequestCounter = 0;
    }

    /**
     * Check if worker-based rendering is supported in this browser
     * @returns {boolean}
     */
    static isSupported(dependencies) {
        return hasSupportedWorkerRendering(dependencies);
    }

    /**
     * Set up worker-based rendering for a video track
     *
     * @param {string} producerId - The producer ID for tracking
     * @param {MediaStreamTrack} videoTrack - The video track to render
     * @param {HTMLCanvasElement} canvasElement - The canvas element to render to
     * @param {{onFirstFrame?: Function, onFailure?: Function}} [options]
     * @returns {Promise<{worker: Worker, processor: MediaStreamTrackProcessor}>}
     */
    async setupWorkerRendering(producerId, videoTrack, canvasElement, options = {}) {
        if (!WorkerRenderManager.isSupported({
            WorkerClass: this._WorkerClass,
            MediaStreamTrackProcessorClass: this._MediaStreamTrackProcessorClass,
            HTMLCanvasElementClass: this._HTMLCanvasElementClass,
            OffscreenCanvasClass: this._OffscreenCanvasClass
        })) {
            throw new Error('Worker rendering not supported in this browser');
        }

        if (!videoTrack || videoTrack.kind !== 'video') {
            throw new Error('Invalid video track');
        }

        const canvasClass = canvasElement?.ownerDocument?.defaultView?.HTMLCanvasElement;
        if (typeof canvasClass !== 'function' || !(canvasElement instanceof canvasClass)) {
            throw new Error('Invalid canvas element');
        }

        if (this._workers.has(producerId)) {
            this.logger?.client?.warn(`[WorkerRender] Already set up for ${producerId.substring(0, 8)}, cleaning up first`);
            await this.cleanup(producerId);
        }

        this.logger?.client?.debug?.(`[WorkerRender] Setting up ${producerId.substring(0, 8)}`, {
            workerUrl: this._workerUrl,
            trackId: videoTrack.id || null,
            trackReadyState: videoTrack.readyState || null,
            trackMuted: videoTrack.muted === true,
            trackEnabled: videoTrack.enabled === true
        });

        let offscreenCanvas;
        try {
            offscreenCanvas = canvasElement.transferControlToOffscreen();
        } catch (error) {
            throw new Error(`Failed to transfer canvas control: ${error.message}`);
        }

        const worker = new this._WorkerClass(this._workerUrl, { type: 'module' });
        let resolveReady;
        let rejectReady;
        const readyPromise = new Promise((resolve, reject) => {
            resolveReady = resolve;
            rejectReady = reject;
        });
        // A synchronous init failure can reject before setup reaches its await.
        // The setup catch still rethrows the same error to the caller.
        readyPromise.catch(() => {});

        let resolveReaderRelease;
        let rejectReaderRelease;
        const readerReleasePromise = new Promise((resolve, reject) => {
            resolveReaderRelease = resolve;
            rejectReaderRelease = reject;
        });
        readerReleasePromise.catch(() => {});
        let resolveDeliveryBarrier;
        let rejectDeliveryBarrier;
        const deliveryBarrierPromise = new Promise((resolve, reject) => {
            resolveDeliveryBarrier = resolve;
            rejectDeliveryBarrier = reject;
        });
        deliveryBarrierPromise.catch(() => {});
        const quiescencePromise = Promise.allSettled([
            readerReleasePromise,
            deliveryBarrierPromise
        ]).then((results) => {
            const failures = results
                .filter((result) => result.status === 'rejected')
                .map((result) => result.reason);
            if (failures.length === 1) {
                throw failures[0];
            }
            if (failures.length > 1) {
                throw new AggregateError(failures, 'Worker reader release and delivery barrier failed');
            }
        });
        quiescencePromise.catch(() => {});

        const workerState = {
            generation: ++this._generationCounter,
            producerId,
            worker,
            videoTrack,
            processorTrack: null,
            processor: null,
            reader: null,
            pumpSession: null,
            pumpStarted: false,
            setupCommitted: false,
            readerDrainStarted: false,
            phase: 'starting',
            stopping: false,
            terminated: false,
            stopPosted: false,
            readySettled: false,
            readyTimer: null,
            resolveReady,
            rejectReady,
            readerReleaseSettled: false,
            resolveReaderRelease,
            rejectReaderRelease,
            readerReleasePromise,
            deliveryBarrierSettled: false,
            resolveDeliveryBarrier,
            rejectDeliveryBarrier,
            deliveryBarrierPromise,
            quiescencePromise,
            failure: null,
            failureNotified: false,
            onFirstFrame: typeof options.onFirstFrame === 'function' ? options.onFirstFrame : null,
            onFailure: typeof options.onFailure === 'function' ? options.onFailure : null,
            finalStats: null,
            frameDisposition: null,
            retiredFrameCount: 0,
            aggregateRequests: new Map()
        };

        // Register the provisional generation before any fallible init work so
        // every post-construction failure has an exact worker owner to roll back.
        this._workers.set(producerId, worker);
        this._workerStates.set(worker, workerState);
        workerState.readyTimer = setTimeout(() => {
            if (
                !this._isCurrentWorkerGeneration(workerState)
                || workerState.phase !== 'starting'
                || workerState.readySettled
            ) {
                return;
            }
            this._failWorkerGeneration(
                workerState,
                new Error(`[WorkerRender] Worker ready timeout for ${producerId.substring(0, 8)}`),
                { source: 'worker-ready-timeout', finalize: true }
            );
        }, WORKER_READY_TIMEOUT_MS);

        worker.onmessage = (event) => {
            this._handleWorkerMessage(producerId, worker, event.data);
        };
        worker.onerror = (error) => {
            this.logger?.client?.error(`[WorkerRender] Worker error for ${producerId.substring(0, 8)}:`, error);
            const currentState = this._workerStates.get(worker);
            if (!currentState || currentState.terminated) {
                return;
            }
            if (currentState.stopping) {
                this._finalizeWorkerCleanup(producerId, worker);
                return;
            }
            this._failWorkerGeneration(currentState, error, {
                source: 'worker-runtime',
                finalize: true
            });
        };

        try {
            worker.postMessage(
                {
                    type: 'init',
                    data: {
                        canvas: offscreenCanvas,
                        generation: workerState.generation,
                        ...SCREEN_WATCH_FRAME_POLICY
                    }
                },
                [offscreenCanvas]
            );

            await readyPromise;
            if (!this._isCurrentWorkerGeneration(workerState) || workerState.stopping) {
                throw workerState.failure || new Error(
                    `[WorkerRender] Worker setup superseded for ${producerId.substring(0, 8)}`
                );
            }

            workerState.phase = 'preparing';
            workerState.processorTrack = videoTrack.clone();
            const processor = new this._MediaStreamTrackProcessorClass({ track: workerState.processorTrack });
            workerState.processor = processor;
            this._processors.set(producerId, processor);

            const reader = processor.readable.getReader();
            workerState.reader = reader;
            this._readers.set(producerId, reader);

            const pumpSession = {
                running: true,
                transferredFrameCount: 0,
                lastRendererReadAtMs: null,
                lastRendererTransferAtMs: null
            };
            pumpSession.stopReading = null;
            workerState.pumpSession = pumpSession;
            this._pumpSessions.set(producerId, pumpSession);
            this._firstFrameTransferred.delete(producerId);
            this._firstFrameRendered.delete(producerId);
            workerState.phase = 'active';
            this._scheduleFirstFrameWatchdog(producerId, videoTrack, worker);

            workerState.pumpStarted = true;
            workerState.pumpPromise = this._pumpFrames(producerId, reader, worker, pumpSession);
            workerState.pumpPromise.then(
                () => this._settleReaderRelease(workerState),
                (error) => this._settleReaderRelease(workerState, error)
            );
            if (!this._isCurrentWorkerGeneration(workerState) || workerState.stopping) {
                throw workerState.failure || new Error(
                    `[WorkerRender] Worker setup failed for ${producerId.substring(0, 8)}`
                );
            }

            workerState.setupCommitted = true;
            this.logger?.client?.debug(`[WorkerRender] Setup complete for ${producerId.substring(0, 8)}`);
            return { worker, processor, generation: workerState.generation };
        } catch (error) {
            const failure = workerState.stopping && workerState.phase === 'stopping'
                ? workerState.failure || error
                : this._failWorkerGeneration(workerState, error, {
                    source: workerState.phase === 'starting' || workerState.phase === 'preparing'
                        ? 'worker-startup'
                        : 'worker-setup',
                    finalize: true
                });
            failure.quiescencePromise = workerState.quiescencePromise;
            throw failure;
        }
    }

    /**
     * Handle messages from the worker
     * @private
     */
    _handleWorkerMessage(producerId, worker, message) {
        const { type, ...data } = message || {};
        const shortId = producerId.substring(0, 8);
        const workerState = this._workerStates.get(worker);

        if (type === 'frameClosed' && workerState) {
            const pending = workerState.frameDisposition;
            if (!hasExactObjectKeys(data, ['generation', 'transferSequence'])
                || data.generation !== workerState.generation || !pending
                || data.transferSequence !== pending.transferSequence) {
                this._failWorkerGeneration(workerState, new Error('Worker frame disposition identity mismatch'), { source: 'frame-disposition' });
                return;
            }
            workerState.frameDisposition = null;
            pending.resolve();
            return;
        }
        if (type === 'stopped') {
            if (!workerState) {
                return;
            }
            this.logger?.client?.debug(`[WorkerRender] Worker stopped for ${shortId}`);
            const closureFailure = data.failedFrameCloseCount > 0 ? new Error('Worker frame closure failed during retirement') : null;
            this._settleDeliveryBarrier(workerState, closureFailure);
            this._finalizeWorkerCleanup(producerId, worker, { drained: true });
            return;
        }

        const isCurrentGeneration = this._isCurrentWorkerGeneration(workerState)
            && workerState.stopping !== true
            && workerState.terminated !== true;
        if (!isCurrentGeneration) {
            if (type === 'detailedStats' && workerState) {
                workerState.finalStats = { ...data };
                this.logger?.client?.info(
                    `[WorkerRender] ${shortId} final stats: ` +
                    `${data.totalFrames} frames, ${data.totalDropped} dropped, ${data.resolution}`
                );
            }
            return;
        }

        if (type === 'ready') {
            if (workerState.phase !== 'starting' || workerState.readySettled) {
                return;
            }
            this._settleWorkerReadiness(workerState);
            this.logger?.client?.debug(`[WorkerRender] Worker ready for ${shortId}`);
        } else if (type === 'error') {
            this.logger?.client?.error(`[WorkerRender] ${shortId} error: ${data.message}`);
            const workerError = new Error(data.message || `[WorkerRender] Worker reported an error for ${shortId}`);
            if (typeof data.code === 'string' && data.code) {
                workerError.code = data.code;
            }
            this._failWorkerGeneration(
                workerState,
                workerError,
                { source: 'worker-message' }
            );
            return;
        } else {
            if (workerState.phase !== 'active') {
                return;
            }

            switch (type) {
                case 'resize':
                    try {
                        validateScreenWatchFrameDimensions(data.width, data.height);
                    } catch (error) {
                        this._failWorkerGeneration(workerState, error, { source: 'worker-resize' });
                        return;
                    }
                    break;

                case 'detailedStats':
                    this._stats.set(producerId, {
                        ...(this._stats.get(producerId) || {}),
                        ...data
                    });
                    this.logger?.client?.info(
                        `[WorkerRender] ${shortId} final stats: ` +
                        `${data.totalFrames} frames, ${data.totalDropped} dropped, ${data.resolution}`
                    );
                    break;

                case 'frameRendered':
                    if (!this._firstFrameRendered.has(producerId)) {
                        this._firstFrameRendered.add(producerId);
                        workerState.onFirstFrame?.({ ...data, generation: workerState.generation });
                        this.logger?.client?.info?.(`[WorkerRender] First frame rendered for ${shortId}`, {
                            totalFrames: data.totalFrames ?? null,
                            gapMs: data.gapMs ?? null,
                            phase: data.phase || null
                        });
                    }
                    this._stats.set(producerId, {
                        ...(this._stats.get(producerId) || {}),
                        ...data
                    });
                    break;

                case 'presentationAggregate':
                    this._settlePresentationAggregateResponse(workerState, data);
                    break;
            }
        }

        for (const listener of this._messageListeners) {
            try {
                listener(producerId, { type, ...data });
            } catch (error) {
                this.logger?.client?.warn(`[WorkerRender] Listener failed for ${shortId}: ${error.message}`);
            }
        }
    }

    _isCurrentWorkerGeneration(workerState) {
        return Boolean(
            workerState
            && this._workerStates.get(workerState.worker) === workerState
            && this._workers.get(workerState.producerId) === workerState.worker
        );
    }

    _settleWorkerReadiness(workerState, error = null) {
        if (!workerState || workerState.readySettled) {
            return false;
        }

        workerState.readySettled = true;
        if (workerState.readyTimer) {
            clearTimeout(workerState.readyTimer);
            workerState.readyTimer = null;
        }
        if (error) {
            workerState.rejectReady(error);
        } else {
            workerState.resolveReady();
        }
        return true;
    }

    _settleReaderRelease(workerState, error = null) {
        if (!workerState || workerState.readerReleaseSettled) {
            return false;
        }
        workerState.readerReleaseSettled = true;
        if (error) {
            workerState.rejectReaderRelease(error);
        } else {
            workerState.resolveReaderRelease();
        }
        return true;
    }

    _settleDeliveryBarrier(workerState, error = null) {
        if (!workerState || workerState.deliveryBarrierSettled) {
            return false;
        }
        workerState.deliveryBarrierSettled = true;
        if (error) {
            workerState.rejectDeliveryBarrier(error);
        } else {
            workerState.resolveDeliveryBarrier();
        }
        return true;
    }

    _settlePresentationAggregateResponse(workerState, data) {
        const requestId = typeof data?.requestId === 'string' ? data.requestId : null;
        const request = requestId ? workerState?.aggregateRequests?.get(requestId) || null : null;
        if (!request) {
            return false;
        }
        workerState.aggregateRequests.delete(requestId);
        clearTimeout(request.timer);
        const expectedKeys = [
            'canvasHeight',
            'canvasWidth',
            'drawnFrameCount',
            'generation',
            'lastDrawGapMs',
            'lastReceiptGapMs',
            'maxDrawGapMs',
            'maxReceiptGapMs',
            'presentationSequence',
            'receivedFrameCount',
            'requestId',
            'sampledAtMs'
        ];
        const countFields = [
            data.receivedFrameCount,
            data.drawnFrameCount,
            data.presentationSequence
        ];
        const gapFields = [
            data.lastReceiptGapMs,
            data.maxReceiptGapMs,
            data.lastDrawGapMs,
            data.maxDrawGapMs
        ];
        if (
            !hasExactObjectKeys(data, expectedKeys)
            || !this._isCurrentWorkerGeneration(workerState)
            || workerState.phase !== 'active'
            || workerState.stopping
            || data.generation !== workerState.generation
            || !Number.isFinite(data.sampledAtMs)
            || data.sampledAtMs < 0
            || countFields.some((value) => !Number.isSafeInteger(value) || value < 0)
            || gapFields.some((value) => !Number.isFinite(value) || value < 0)
            || data.presentationSequence !== data.drawnFrameCount
            || data.drawnFrameCount > data.receivedFrameCount
        ) {
            request.reject(createWorkerCadenceUnavailableError('Worker presentation aggregate response is invalid'));
            return true;
        }
        try {
            validateScreenWatchFrameDimensions(data.canvasWidth, data.canvasHeight);
        } catch (error) {
            request.reject(createWorkerCadenceUnavailableError(`Worker presentation aggregate dimensions are invalid: ${error.message}`));
            return true;
        }
        const pumpSession = workerState.pumpSession;
        request.resolve({
            canvasWidth: data.canvasWidth,
            canvasHeight: data.canvasHeight,
            workerGeneration: data.generation,
            sampledAtMs: data.sampledAtMs,
            rendererReadCount: pumpSession?.transferredFrameCount ?? 0,
            rendererTransferCount: pumpSession?.transferredFrameCount ?? 0,
            lastRendererReadAtMs: pumpSession?.lastRendererReadAtMs ?? null,
            lastRendererTransferAtMs: pumpSession?.lastRendererTransferAtMs ?? null,
            receivedFrameCount: data.receivedFrameCount,
            drawnFrameCount: data.drawnFrameCount,
            presentationSequence: data.presentationSequence,
            lastReceiptGapMs: data.lastReceiptGapMs,
            maxReceiptGapMs: data.maxReceiptGapMs,
            lastDrawGapMs: data.lastDrawGapMs,
            maxDrawGapMs: data.maxDrawGapMs
        });
        return true;
    }

    _rejectPresentationAggregateRequests(workerState, message) {
        if (!workerState?.aggregateRequests) {
            return;
        }
        for (const request of workerState.aggregateRequests.values()) {
            clearTimeout(request.timer);
            request.reject(createWorkerCadenceUnavailableError(message));
        }
        workerState.aggregateRequests.clear();
    }

    _stopWorkerGeneration(workerState, {
        error,
        source = 'worker-stop',
        notifyFailure = false
    } = {}) {
        if (
            !workerState
            || workerState.terminated
            || workerState.stopping
            || !this._isCurrentWorkerGeneration(workerState)
        ) {
            return false;
        }

        const {
            producerId,
            worker,
            processor,
            reader,
            pumpSession
        } = workerState;
        const shortId = producerId.substring(0, 8);
        const wasActive = workerState.phase === 'active' && workerState.setupCommitted === true;
        const failure = error instanceof Error
            ? error
            : new Error(error?.message || String(error || `[WorkerRender] ${source}`));
        workerState.failure = failure;
        workerState.stopping = true;
        workerState.phase = notifyFailure ? 'failed' : 'stopping';
        this._rejectPresentationAggregateRequests(workerState, 'Worker presentation aggregate stopped');
        if (pumpSession) {
            pumpSession.running = false;
        }
        workerState.processorTrack?.stop();
        pumpSession?.stopReading?.();
        workerState.frameDisposition?.resolve();
        this._settleWorkerReadiness(workerState, failure);

        const wasCurrentWorker = this._workers.get(producerId) === worker;
        if (wasCurrentWorker) {
            this._workers.delete(producerId);
        }
        if (processor && this._processors.get(producerId) === processor) {
            this._processors.delete(producerId);
        }
        if (reader && this._readers.get(producerId) === reader) {
            this._readers.delete(producerId);
        }
        if (pumpSession && this._pumpSessions.get(producerId) === pumpSession) {
            this._pumpSessions.delete(producerId);
        }
        if (wasCurrentWorker) {
            this._stats.delete(producerId);
            this._clearFirstFrameWatchdog(producerId, worker);
            this._firstFrameTransferred.delete(producerId);
            this._firstFrameRendered.delete(producerId);
        }

        if (!workerState.stopPosted) {
            workerState.stopPosted = true;
            try {
                worker.postMessage({
                    type: 'stop',
                    data: {
                        expectedFrameCount: pumpSession?.transferredFrameCount || 0
                    }
                });
            } catch (stopError) {
                this.logger?.client?.debug?.(`[WorkerRender] ${shortId} stop post failed`, stopError);
                this._settleDeliveryBarrier(workerState, stopError);
                this._finalizeWorkerCleanup(producerId, worker);
            }
        }

        if (reader && !workerState.pumpStarted && !workerState.readerDrainStarted) {
            workerState.readerDrainStarted = true;
            const drainPromise = this._drainAndReleaseReader(shortId, reader);
            drainPromise.then(
                () => this._settleReaderRelease(workerState),
                (drainError) => {
                    this.logger?.client?.debug?.(`[WorkerRender] ${shortId} unstarted reader drain failed`, drainError);
                    this._settleReaderRelease(workerState, drainError);
                }
            );
        } else if (!reader) {
            this._settleReaderRelease(workerState);
        }

        if (
            notifyFailure
            && wasActive
            && !workerState.failureNotified
            && workerState.onFailure
        ) {
            workerState.failureNotified = true;
            try {
                workerState.onFailure({
                    type: 'error',
                    source,
                    message: failure.message,
                    error: failure,
                    quiescencePromise: workerState.quiescencePromise
                });
            } catch (callbackError) {
                this.logger?.client?.warn?.(`[WorkerRender] Runtime failure callback failed for ${shortId}`, callbackError);
            }
        }

        return true;
    }

    _failWorkerGeneration(workerState, error, {
        source = 'worker-failure',
        finalize = false
    } = {}) {
        const failure = error instanceof Error
            ? error
            : new Error(error?.message || String(error || `[WorkerRender] ${source}`));

        if (!workerState) {
            return failure;
        }
        if (!workerState.failure) {
            workerState.failure = failure;
        }

        if (!workerState.stopping && !workerState.terminated) {
            this._stopWorkerGeneration(workerState, {
                error: workerState.failure,
                source,
                notifyFailure: true
            });
        }
        if (finalize && workerState.stopping && !workerState.terminated) {
            this._finalizeWorkerCleanup(workerState.producerId, workerState.worker);
        }
        return workerState.failure;
    }
    _finalizeWorkerCleanup(producerId, worker, { drained = false } = {}) {
        const workerState = this._workerStates.get(worker);
        if (!workerState || workerState.terminated) {
            return;
        }

        workerState.terminated = true;
        this._rejectPresentationAggregateRequests(workerState, 'Worker presentation aggregate generation finalized');
        if (!drained) {
            const failure = workerState.failure || new Error(
                `[WorkerRender] Worker delivery barrier failed for ${producerId.substring(0, 8)}`
            );
            this._settleDeliveryBarrier(workerState, failure);
        }
        if (!workerState.reader) {
            this._settleReaderRelease(workerState);
        }

        const terminateWorker = () => {
            try {
                worker.terminate();
            } catch (e) {
                // Ignore termination errors during shutdown.
            }
        };
        if (workerState.stopping) {
            // a drained worker (it sent 'stopped', delivery barrier met)
            // keeps a short grace so its own self.close() lands first. An
            // error/handshake disruption mid-drain must NOT terminate promptly
            // — queued transferred frames would be discarded unclosed — so it
            // gets the long last-resort watchdog instead.
            setTimeout(terminateWorker, drained ? 750 : WORKER_TERMINATE_LAST_RESORT_MS);
        } else {
            terminateWorker();
        }

        this._workerStates.delete(worker);

        if (this._workers.get(producerId) === worker) {
            this._workers.delete(producerId);
        }

        if (this._pumpSessions.get(producerId)?.running !== true) {
            this.logger?.client?.debug(`[WorkerRender] Finalized cleanup for ${producerId.substring(0, 8)}`);
        }
    }

    /**
     * Pump frames from the MediaStreamTrackProcessor to the worker
     * @private
     */
    async _pumpFrames(producerId, reader, worker, pumpSession) {
        const shortId = producerId.substring(0, 8);
        const workerState = this._workerStates.get(worker);
        let pendingRead = null;

        try {
            while (pumpSession.running) {
                const stopped = new Promise(resolve => { pumpSession.stopReading = resolve; });
                pendingRead = reader.read();
                const result = await Promise.race([pendingRead, stopped]);
                pumpSession.stopReading = null;
                if (!result) break;
                pendingRead = null;
                const { done, value: videoFrame } = result;

                if (done) {
                    this.logger?.client?.debug(`[WorkerRender] ${shortId} stream ended`);
                    break;
                }

                let transferred = false;
                try {
                    if (!pumpSession.running || this._workerStates.get(worker)?.stopping) {
                        break;
                    }
                    const readCompletedAtRendererMs = performance.now();
                    const transferSequence = pumpSession.transferredFrameCount + 1;
                    let resolveDisposition;
                    const frameClosed = new Promise(resolve => { resolveDisposition = resolve; });
                    workerState.frameDisposition = { transferSequence, resolve: resolveDisposition };
                    try {
                        worker.postMessage(
                            { type: 'frame', data: { frame: videoFrame, transferSequence } },
                            [videoFrame]
                        );
                        transferred = true;
                    } catch (error) {
                        workerState.frameDisposition = null;
                        if (pumpSession.running) {
                            this.logger?.client?.warn(`[WorkerRender] ${shortId} frame transfer failed: ${error.message}`);
                            this._failWorkerGeneration(workerState, error, {
                                source: 'frame-transfer'
                            });
                        }
                        break;
                    }
                    pumpSession.transferredFrameCount += 1;
                    pumpSession.lastRendererReadAtMs = readCompletedAtRendererMs;
                    pumpSession.lastRendererTransferAtMs = readCompletedAtRendererMs;
                    if (!this._firstFrameTransferred.has(producerId)) {
                        this._markFirstFrameTransferred(producerId, worker);
                        this.logger?.client?.debug?.(`[WorkerRender] First frame transferred for ${shortId}`);
                    }
                    await frameClosed;
                } finally {
                    if (!transferred) videoFrame.close();
                }
            }
        } catch (error) {
            if (pumpSession.running) {
                this.logger?.client?.error(`[WorkerRender] ${shortId} frame pump error:`, error);
                this._failWorkerGeneration(workerState, error, {
                    source: 'frame-pump'
                });
            }
            throw error;
        } finally {
            pumpSession.running = false;
            if (workerState) {
                workerState.readerDrainStarted = true;
            }
            // Sole reader-release site — cleanup() must not cancel the
            // reader directly.
            await this._drainAndReleaseReader(shortId, reader, pendingRead);
        }
    }

    async _drainAndReleaseReader(shortId, reader, pendingRead = null) {
        let deadlineTimer;
        let cancelRequired = false;
        let reachedDone = false;
        let framesClosed = 0;
        const failures = [];
        const deadline = new Promise(resolve => { deadlineTimer = setTimeout(() => resolve(null), 500); });
        try {
            while (true) {
                pendingRead ??= reader.read();
                const result = await Promise.race([pendingRead, deadline]);
                if (result === null) {
                    cancelRequired = true;
                    break;
                }
                pendingRead = null;
                reachedDone = result.done === true;
                if (result.done) break;
                try {
                    result.value.close();
                    framesClosed += 1;
                } catch (error) { failures.push(error); }
            }
        } catch (error) {
            failures.push(error);
        } finally {
            clearTimeout(deadlineTimer);
            if (cancelRequired) {
                try { await reader.cancel(); } catch (error) { failures.push(error); }
                if (pendingRead) {
                    try {
                        const late = await pendingRead;
                        if (!late.done) { late.value.close(); framesClosed += 1; }
                    } catch (error) { if (!failures.includes(error)) failures.push(error); }
                }
            }
            try { reader.releaseLock(); } catch (error) { failures.push(error); }
            this.logger?.client?.debug?.(`[WorkerRender] ${shortId} reader drained`, { framesClosed, reachedDone, cancelRequired });
        }
        if (failures.length) throw new AggregateError(failures, 'Worker reader retirement failed');
    }

    _scheduleFirstFrameWatchdog(producerId, videoTrack, worker) {
        this._clearFirstFrameWatchdog(producerId);
        const shortId = producerId.substring(0, 8);
        const timer = setTimeout(() => {
            const workerState = this._workerStates.get(worker);
            if (
                !this._isCurrentWorkerGeneration(workerState)
                || workerState.phase !== 'active'
                || workerState.stopping
                || workerState.pumpSession?.running !== true
                || this._firstFrameTransferred.has(producerId)
            ) {
                return;
            }

            const trackMuted = videoTrack?.muted === true;
            this.logger?.client?.debug?.(`[WorkerRender] No video frames reached worker pump for ${shortId}`, {
                trackId: videoTrack?.id || null,
                trackReadyState: videoTrack?.readyState || null,
                trackMuted,
                trackEnabled: videoTrack?.enabled === true,
                workerActive: this._workers.get(producerId) === worker
            });
        }, 4000);
        this._firstFrameTimers.set(producerId, { worker, timer });
    }

    _markFirstFrameTransferred(producerId, worker) {
        if (this._workers.get(producerId) !== worker) {
            return;
        }
        this._firstFrameTransferred.add(producerId);
        this._clearFirstFrameWatchdog(producerId, worker);
    }

    _clearFirstFrameWatchdog(producerId, worker = null) {
        const entry = this._firstFrameTimers.get(producerId);
        if (!entry || (worker && entry.worker !== worker)) {
            return;
        }
        clearTimeout(entry.timer);
        if (this._firstFrameTimers.get(producerId) === entry) {
            this._firstFrameTimers.delete(producerId);
        }
    }

    /**
     * Get the latest stats for a producer
     * @param {string} producerId
     * @returns {Object|null}
     */
    getStats(producerId) {
        return this._stats.get(producerId) || null;
    }

    async readPresentationAggregate(producerId) {
        const worker = this._workers.get(producerId) || null;
        const workerState = worker ? this._workerStates.get(worker) : null;
        if (
            !workerState
            || !this._isCurrentWorkerGeneration(workerState)
            || workerState.phase !== 'active'
            || workerState.stopping
            || workerState.terminated
        ) {
            throw createWorkerCadenceUnavailableError('Worker presentation aggregate has no active generation');
        }
        const requestId = `${workerState.generation}:aggregate:${++this._aggregateRequestCounter}`;
        return await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                const request = workerState.aggregateRequests.get(requestId);
                if (!request) {
                    return;
                }
                workerState.aggregateRequests.delete(requestId);
                reject(createWorkerCadenceUnavailableError('Worker presentation aggregate request timed out'));
            }, WORKER_CADENCE_TIMEOUT_MS);
            workerState.aggregateRequests.set(requestId, { timer, resolve, reject });
            try {
                worker.postMessage({
                    type: 'getPresentationAggregate',
                    data: { requestId }
                });
            } catch (error) {
                clearTimeout(timer);
                workerState.aggregateRequests.delete(requestId);
                reject(createWorkerCadenceUnavailableError(
                    `Worker presentation aggregate request failed: ${error?.message || error}`
                ));
            }
        });
    }

    getGeneration(producerId) {
        const worker = this._workers.get(producerId) || null;
        const workerState = worker ? this._workerStates.get(worker) : null;
        return this._isCurrentWorkerGeneration(workerState) ? workerState.generation : null;
    }

    addMessageListener(listener) {
        if (typeof listener !== 'function') {
            return () => {};
        }
        this._messageListeners.add(listener);
        return () => {
            this._messageListeners.delete(listener);
        };
    }

    /**
     * Check if a producer is using worker rendering
     * @param {string} producerId
     * @returns {boolean}
     */
    isActive(producerId) {
        return this._pumpSessions.get(producerId)?.running === true;
    }

    isTrackAttached(producerId, videoTrack) {
        const worker = this._workers.get(producerId);
        const workerState = worker ? this._workerStates.get(worker) : null;
        return Boolean(
            workerState
            && workerState.phase === 'active'
            && workerState.stopping !== true
            && workerState.processor
            && workerState.reader
            && workerState.videoTrack === videoTrack
        );
    }

    /**
     * Clean up worker rendering for a producer
     * @param {string} producerId
     */
    cleanup(producerId) {
        const shortId = producerId.substring(0, 8);
        const worker = this._workers.get(producerId);
        const workerState = worker ? this._workerStates.get(worker) : null;

        if (workerState) {
            this._stopWorkerGeneration(workerState, {
                error: new Error(`[WorkerRender] Worker rendering cleaned up for ${shortId}`),
                source: 'cleanup',
                notifyFailure: false
            });
        } else {
            this._stats.delete(producerId);
            this._clearFirstFrameWatchdog(producerId);
            this._firstFrameTransferred.delete(producerId);
            this._firstFrameRendered.delete(producerId);
        }

        this.logger?.client?.debug(`[WorkerRender] Cleanup requested for ${shortId}`);
        return workerState?.quiescencePromise || Promise.resolve();
    }

    /**
     * Clean up all active worker renderings
     */
    cleanupAll() {
        const producerIds = Array.from(this._workers.keys());
        const quiescencePromises = [];
        for (const producerId of producerIds) {
            quiescencePromises.push(this.cleanup(producerId));
        }
        this.logger?.client?.debug(`[WorkerRender] Cleaned up all (${producerIds.length} workers)`);
        return Promise.all(quiescencePromises).then(() => undefined);
    }
}

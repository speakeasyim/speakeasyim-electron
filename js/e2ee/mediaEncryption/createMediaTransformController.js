import {
    normalizeAuthenticationTerminalDiagnostics,
    normalizeEpochTransitionFrameDropDiagnostics,
    normalizeNonDecryptableH264FrameDropDiagnostics,
    normalizeReceiveLagFrameDropDiagnostics,
    normalizeReceiveLagUnavailableDiagnostics,
    normalizeReplayFrameDropDiagnostics,
    normalizeStaleFrameDropDiagnostics,
    normalizeTransformFailureDiagnostics,
    normalizeTransformFrameDiagnostics,
    normalizeTransformTimingFinalDiagnostics,
    normalizeTransformWorkerHealth,
    normalizeUnauthenticatedFrameDropDiagnostics,
    sumH264FrameStatsByAttachment
} from './diagnostics.js';
import {
    normalizeMediaMetadata,
    requireExactApiInput,
    requireSafeInteger,
    requireString,
    requireSupportedCodec,
    requireSurfaceType
} from './wireValidation.js';

export function createBrowserTransformWorker(url) {
    return new Worker(url, { type: 'module' });
}

export function createBrowserMessageChannel() {
    return new MessageChannel();
}

export function resolveRtcRtpScriptTransformClass() {
    return globalThis.RTCRtpScriptTransform || null;
}

const RECENT_TRANSFORM_FAILURE_HISTORY_LIMIT = 64;
const TRANSFORM_WORKER_HEALTH_HISTORY_LIMIT = 5;
const TRANSFORM_TIMING_BATCH_LIMIT = 32;

const REQUIRED_FUNCTION_DEPENDENCIES = Object.freeze([
    'getRoomKeyRing',
    'consumeProducerBinding',
    'verifyReceiverAttachment',
    'requestConsumerKeyFrame',
    'createWorker',
    'createMessageChannel',
    'setLastError',
    'recordMediaKeyDiagnostic'
]);

function requireDependencies(dependencies) {
    if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) {
        throw new Error('[MediaTransformController] dependencies object is required');
    }
    if (!dependencies.logger?.client) {
        throw new Error('[MediaTransformController] logger.client is required');
    }
    for (const name of REQUIRED_FUNCTION_DEPENDENCIES) {
        if (typeof dependencies[name] !== 'function') {
            throw new Error(`[MediaTransformController] ${name} is required`);
        }
    }
    if (!Object.hasOwn(dependencies, 'RTCRtpScriptTransformClass')) {
        throw new Error('[MediaTransformController] RTCRtpScriptTransformClass dependency is required');
    }
    if (typeof dependencies.transformWorkerUrl !== 'string' || dependencies.transformWorkerUrl.trim() === '') {
        throw new Error('[MediaTransformController] transformWorkerUrl is required');
    }
    if (dependencies.transformFactory !== null && typeof dependencies.transformFactory !== 'function') {
        throw new Error('[MediaTransformController] transformFactory must be a function or null');
    }
    return dependencies;
}

function createInitialDiagnostics() {
    return Object.freeze({
        attachedSenderTransformCount: 0,
        attachedReceiverTransformCount: 0,
        detachedTransformCount: 0,
        transformFailureCount: 0,
        futureEpochReportCount: 0,
        transformActionSequence: 0,
        transformActionEvents: Object.freeze([]),
        staleFrameDropCount: 0,
        replayFrameDropCount: 0,
        epochTransitionFrameDropCount: 0,
        nonDecryptableH264FrameDropCount: 0,
        unauthenticatedFrameDropCount: 0,
        receiveLagFrameDropCount: 0,
        receiveLagKeyFrameRequestCount: 0,
        receiveLagUnavailableCount: 0,
        transformFrameReportCount: 0,
        inactiveTransformFrameReportCount: 0,
        transformFrameIdentityMismatchCount: 0,
        h264KeyFrameReportCount: 0,
        h264MarkedKeyFrameReportCount: 0,
        h264NonIdrMarkedKeyFrameCount: 0,
        h264IdrMarkedDeltaFrameCount: 0,
        lastTransformFrame: null,
        lastInactiveTransformFrameReport: null,
        lastTransformFrameIdentityMismatch: null,
        lastH264Frame: null,
        lastH264KeyFrame: null,
        activeReceiverTransformsByAttachmentId: Object.freeze({}),
        transformTimingBatchesByAttachment: Object.freeze({}),
        transformFrameSamplesByAttachment: Object.freeze({}),
        transformCounterSamplesByAttachment: Object.freeze({}),
        attachmentCountersByAttachment: Object.freeze({}),
        h264KeyFrameSamplesByAttachment: Object.freeze({}),
        h264FrameStatsByAttachment: Object.freeze({}),
        lastDetachedTransform: null,
        detachedTransformsByAttachmentId: Object.freeze({}),
        workerDetachAckCount: 0,
        lastWorkerDetachAck: null,
        workerDetachAckRetentionLimit: 64,
        workerDetachAcksByAttachmentId: Object.freeze({}),
        detachStagesByAttachmentId: Object.freeze({}),
        lastTransformFailure: null,
        lastFutureEpochReport: null,
        lastStaleFrameDrop: null,
        lastReplayFrameDrop: null,
        lastEpochTransitionFrameDrop: null,
        lastNonDecryptableH264FrameDrop: null,
        lastUnauthenticatedFrameDrop: null,
        lastReceiveLagFrameDrop: null
    });
}


function cloneBinaryOption(value, fieldName) {
    if (value instanceof ArrayBuffer) {
        return value.slice(0);
    }
    if (ArrayBuffer.isView(value)) {
        return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
    }
    throw new Error(`[MediaTransformController] ${fieldName} must be binary data`);
}

function requireNegotiatedH264Authority(value, codec) {
    if (codec !== 'video/h264') {
        if (value !== null) {
            throw new Error('[MediaTransformController] negotiatedH264 must be null for non-H264 receivers');
        }
        return null;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('[MediaTransformController] negotiatedH264 is required for H264 receivers');
    }
    const fields = ['profileLevelId', 'levelAsymmetryAllowed', 'packetizationMode', 'scalabilityMode'];
    const keys = Object.keys(value);
    if (keys.length !== fields.length || keys.some((key) => !fields.includes(key))) {
        throw new Error('[MediaTransformController] negotiatedH264 has unexpected fields');
    }
    if (typeof value.profileLevelId !== 'string' || !/^[0-9a-f]{6}$/.test(value.profileLevelId)) {
        throw new Error('[MediaTransformController] negotiatedH264.profileLevelId is invalid');
    }
    if (
        typeof value.levelAsymmetryAllowed !== 'boolean'
        || (value.packetizationMode !== 0 && value.packetizationMode !== 1)
        || (value.scalabilityMode !== null && (
            typeof value.scalabilityMode !== 'string' || value.scalabilityMode.length === 0
        ))
    ) {
        throw new Error('[MediaTransformController] negotiatedH264 is invalid');
    }
    return Object.freeze({ ...value });
}

function exactNegotiatedH264Equals(left, right) {
    if (left === null || right === null) {
        return left === right;
    }
    return left.profileLevelId === right.profileLevelId
        && left.levelAsymmetryAllowed === right.levelAsymmetryAllowed
        && left.packetizationMode === right.packetizationMode
        && left.scalabilityMode === right.scalabilityMode;
}

function freezeScalarTree(value, fieldName) {
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
        return value;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || ArrayBuffer.isView(value)) {
        throw new Error(`[MediaTransformController] ${fieldName} must contain only scalar objects`);
    }
    return Object.freeze(Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, freezeScalarTree(entry, `${fieldName}.${key}`)])
    ));
}


function requireExactFields(value, fields, fieldName) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`[MediaTransformController] ${fieldName} must be an object`);
    }
    const actual = Object.keys(value).sort();
    const expected = [...fields].sort();
    if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
        throw new Error(`[MediaTransformController] ${fieldName} has unexpected fields`);
    }
}






class MediaTransformController {
    constructor(dependencies) {
        const deps = requireDependencies(dependencies);
        this.logger = deps.logger;
        this.getRoomKeyRing = deps.getRoomKeyRing;
        this.consumeProducerBinding = deps.consumeProducerBinding;
        this.verifyReceiverAttachment = deps.verifyReceiverAttachment;
        this.requestConsumerKeyFrame = deps.requestConsumerKeyFrame;
        this.createWorker = deps.createWorker;
        this.createMessageChannel = deps.createMessageChannel;
        this.RTCRtpScriptTransformClass = deps.RTCRtpScriptTransformClass;
        this.transformWorkerUrl = deps.transformWorkerUrl;
        this.transformFactory = deps.transformFactory;
        this.setLastError = deps.setLastError;
        this.recordMediaKeyDiagnostic = deps.recordMediaKeyDiagnostic;

        this._transformWorker = null;
        this._transformWorkerReadiness = null;
        this._transformWorkerListeners = null;
        this._transformWorkerReady = false;
        this._transformWorkerUsesEventListener = false;
        this._transformTimingConfigured = false;
        this._transformTimingEnabled = false;
        this._attachedTransforms = new Map();
        this._authenticationTerminalsByAttachment = new Map();
        this._recentTransformFailures = [];
        this._transformFrameSamplesByAttachment = new Map();
        this._transformTimingBatchesByAttachment = new Map();
        this._transformCounterSamplesByAttachment = new Map();
        this._attachmentCountersByAttachment = new Map();
        this._h264KeyFrameSamplesByAttachment = new Map();
        this._h264FrameStatsByAttachment = new Map();
        this._transformWorkerHealth = null;
        this._transformWorkerHealthHistory = [];
        this._receiverDiagnosticEventAuthorityByAttachmentId = new Map();
        this._detachedTransformAuthorityByAttachmentId = new Map();
        this._transformDiagnostics = createInitialDiagnostics();
    }

    isSupported() {
        if (typeof this.transformFactory === 'function') {
            return true;
        }
        return Boolean(
            this.RTCRtpScriptTransformClass &&
            globalThis.crypto?.subtle
        );
    }

    assertTransformSupport() {
        if (!this.isSupported()) {
            throw new Error('[MediaTransformController] WebRTC encoded transform support is required');
        }
    }

    getDiagnostics() {
        const activeReceiverTransformsByAttachmentId = Object.freeze(Object.fromEntries(
            Array.from(this._attachedTransforms.entries())
                .filter(([, attachment]) => attachment.direction === 'recv')
                .map(([attachmentId, attachment]) => [attachmentId, Object.freeze({
                    attachmentId,
                    mlsGroupId: attachment.mlsGroupId,
                    mediaStreamId: attachment.mediaStreamId,
                    producerId: attachment.producerId,
                    consumerId: attachment.consumerId,
                    roomId: attachment.roomId,
                    kind: attachment.kind,
                    codec: attachment.codec,
                    negotiatedH264: attachment.negotiatedH264 === null
                        ? null
                        : Object.freeze({ ...attachment.negotiatedH264 }),
                    direction: attachment.direction
                })])
        ));
        return Object.freeze({
            ...this._transformDiagnostics,
            transformWorkerHealth: this._transformWorkerHealth,
            activeReceiverTransformsByAttachmentId,
            authenticationTerminalsByAttachmentId: Object.freeze(Object.fromEntries(this._authenticationTerminalsByAttachment)),
            transformTimingBatchesByAttachment: Object.freeze(
                Object.fromEntries(this._transformTimingBatchesByAttachment)
            ),
            attachmentCountersByAttachment: Object.freeze(
                Object.fromEntries(this._attachmentCountersByAttachment)
            )
        });
    }

    getAttachedTransformCount() {
        return this._attachedTransforms.size;
    }

    setTransformTimingEnabled(enabled) {
        if (typeof enabled !== 'boolean') {
            throw new Error('[MediaTransformController] transform timing enabled must be boolean');
        }
        if (this._transformTimingConfigured && this._transformTimingEnabled === enabled) return;
        this._transformTimingConfigured = true;
        this._transformTimingEnabled = enabled;
        if (this._transformWorker) {
            this._transformWorker.postMessage({
                type: 'media-e2ee-transform-timing',
                enabled
            });
        }
    }

    _recordTransformAttached(direction) {
        const updates = direction === 'sender'
            ? { attachedSenderTransformCount: this._transformDiagnostics.attachedSenderTransformCount + 1 }
            : { attachedReceiverTransformCount: this._transformDiagnostics.attachedReceiverTransformCount + 1 };
        this._transformDiagnostics = Object.freeze({
            ...this._transformDiagnostics,
            ...updates
        });
        this.setLastError(null);
    }
    _recordTransformDetached(detachedTransform) {
        this._receiverDiagnosticEventAuthorityByAttachmentId.delete(detachedTransform?.attachmentId);
        this._detachedTransformAuthorityByAttachmentId.set(
            detachedTransform.attachmentId,
            detachedTransform
        );
        while (this._detachedTransformAuthorityByAttachmentId.size > 64) {
            const evictedAttachmentId = this._detachedTransformAuthorityByAttachmentId.keys().next().value;
            this._detachedTransformAuthorityByAttachmentId.delete(evictedAttachmentId);
            this._transformTimingBatchesByAttachment.delete(evictedAttachmentId);
        }
        this._transformDiagnostics = Object.freeze({
            ...this._transformDiagnostics,
            detachedTransformCount: this._transformDiagnostics.detachedTransformCount + 1,
            lastDetachedTransform: detachedTransform,
            transformFrameSamplesByAttachment: Object.freeze(Object.fromEntries(this._transformFrameSamplesByAttachment)),
            detachedTransformsByAttachmentId: Object.freeze(
                Object.fromEntries(this._detachedTransformAuthorityByAttachmentId)
            ),
            transformCounterSamplesByAttachment: Object.freeze(
                Object.fromEntries(this._transformCounterSamplesByAttachment)
            ),
            h264KeyFrameSamplesByAttachment: Object.freeze(Object.fromEntries(this._h264KeyFrameSamplesByAttachment)),
            h264FrameStatsByAttachment: Object.freeze(Object.fromEntries(this._h264FrameStatsByAttachment))
        });
        this.setLastError(null);
    }

    _recordDetachStage(attachmentId, stage, epochMs = Date.now(), identity = null) {
        const retained = this._transformDiagnostics.detachStagesByAttachmentId;
        const previous = retained[attachmentId];
        if (!previous && !identity) return;
        if (previous?.stages.some((entry) => entry.stage === stage)) return;
        const authority = previous || identity;
        const stages = Object.freeze([
            ...(previous?.stages || []),
            Object.freeze({ stage, epochMs })
        ].slice(-16));
        const row = Object.freeze({
            attachmentId,
            mlsGroupId: authority.mlsGroupId,
            producerId: authority.producerId,
            direction: authority.direction,
            stages
        });
        const entries = Object.entries(retained).filter(([key]) => key !== attachmentId);
        entries.push([attachmentId, row]);
        this._transformDiagnostics = Object.freeze({
            ...this._transformDiagnostics,
            detachStagesByAttachmentId: Object.freeze(Object.fromEntries(entries.slice(-64)))
        });
    }

    _recordWorkerDetachStage(message) {
        const expected = ['type', 'attachmentId', 'mlsGroupId', 'producerId', 'direction', 'stage', 'epochMs'];
        const authority = this._transformDiagnostics.detachStagesByAttachmentId[message.attachmentId];
        if (
            Object.keys(message).length !== expected.length ||
            expected.some((key) => !Object.hasOwn(message, key)) ||
            !authority ||
            message.mlsGroupId !== authority.mlsGroupId ||
            message.producerId !== authority.producerId ||
            message.direction !== authority.direction ||
            !['worker-received', 'worker-drain-started', 'worker-drain-completed'].includes(message.stage) ||
            !Number.isSafeInteger(message.epochMs) || message.epochMs < 1
        ) throw new Error('[MediaTransformController] transform detach stage is invalid');
        this._recordDetachStage(message.attachmentId, message.stage, message.epochMs);
    }

    _recordWorkerDetachAck(message) {
        this._recordDetachStage(message.attachmentId, 'acknowledgement-received');
        const detached = this._detachedTransformAuthorityByAttachmentId.get(message.attachmentId) || null;
        const finalCounters = Object.freeze({
            decryptedFrames: Number(message.finalCounters?.decryptedFrames),
            decryptedBytes: Number(message.finalCounters?.decryptedBytes),
            enqueuedToWebRtcFrames: Number(message.finalCounters?.enqueuedToWebRtcFrames),
            enqueuedToWebRtcBytes: Number(message.finalCounters?.enqueuedToWebRtcBytes),
            decryptFailedFrames: Number(message.finalCounters?.decryptFailedFrames),
            decryptFailedBytes: Number(message.finalCounters?.decryptFailedBytes),
            enqueueFailedFrames: Number(message.finalCounters?.enqueueFailedFrames),
            enqueueFailedBytes: Number(message.finalCounters?.enqueueFailedBytes)
        });
        const acknowledgement = Object.freeze({
            sequence: Number(message.sequence),
            attachmentId: String(message.attachmentId || ''),
            reason: String(message.reason || ''),
            contextPresent: message.contextPresent === true,
            mlsGroupId: message.mlsGroupId == null ? null : String(message.mlsGroupId),
            producerId: message.producerId == null ? null : String(message.producerId),
            direction: message.direction == null ? null : String(message.direction),
            drained: message.drained === true,
            acknowledgedAtEpochMs: Number(message.acknowledgedAtEpochMs),
            receivedAtEpochMs: Date.now(),
            finalCounters
        });
        const countersValid = Object.values(finalCounters).every(
            (value) => Number.isSafeInteger(value) && value >= 0
        );
        if (
            !Number.isSafeInteger(acknowledgement.sequence) ||
            acknowledgement.sequence < 1 ||
            !acknowledgement.attachmentId ||
            !acknowledgement.reason ||
            acknowledgement.contextPresent !== true ||
            !acknowledgement.mlsGroupId ||
            !acknowledgement.producerId ||
            !['send', 'recv'].includes(acknowledgement.direction) ||
            acknowledgement.drained !== true ||
            !Number.isSafeInteger(acknowledgement.acknowledgedAtEpochMs) ||
            detached?.attachmentId !== acknowledgement.attachmentId ||
            detached?.mlsGroupId !== acknowledgement.mlsGroupId ||
            detached?.producerId !== acknowledgement.producerId ||
            detached?.direction !== acknowledgement.direction ||
            !countersValid
        ) {
            this._recordDetachStage(message.attachmentId, 'validation-failed');
            throw new Error('[MediaTransformController] transform detach acknowledgement is invalid');
        }
        this._recordDetachStage(message.attachmentId, 'validation-succeeded');
        const entries = [
            ...Object.entries(this._transformDiagnostics.workerDetachAcksByAttachmentId),
            [acknowledgement.attachmentId, acknowledgement]
        ].slice(-this._transformDiagnostics.workerDetachAckRetentionLimit);
        this._transformDiagnostics = Object.freeze({
            ...this._transformDiagnostics,
            workerDetachAckCount: this._transformDiagnostics.workerDetachAckCount + 1,
            lastWorkerDetachAck: acknowledgement,
            workerDetachAcksByAttachmentId: Object.freeze(Object.fromEntries(entries))
        });
    }


    _recordTransformAction(type, identity, actionDisposition) {
        const authority = this._receiverDiagnosticEventAuthorityByAttachmentId.get(identity?.attachmentId) || {};
        const event = Object.freeze({
            sequence: this._transformDiagnostics.transformActionSequence + 1,
            sourceSequence: Number.isSafeInteger(identity?.sequence) ? identity.sequence : null,
            type,
            epochMs: Date.now(),
            monoMs: performance.now(),
            attachmentId: identity?.attachmentId ?? null,
            newAttachmentId: identity?.newAttachmentId ?? null,
            consumerId: identity?.consumerId ?? null,
            producerId: identity?.producerId ?? null,
            mlsGroupId: identity?.mlsGroupId ?? null,
            mediaStreamId: identity?.mediaStreamId ?? null,
            roomId: identity?.roomId ?? null,
            watchId: authority.watchId ?? null,
            watchSessionGeneration: authority.watchSessionGeneration ?? null,
            consumerGeneration: authority.consumerGeneration ?? null,
            trackId: authority.trackId ?? null,
            presentationGeneration: authority.presentationGeneration ?? null,
            workerGeneration: authority.workerGeneration ?? null,
            attemptedAction: type,
            completionResult: 'recorded',
            error: identity?.error ?? null,
            actionDisposition
        });
        this._transformDiagnostics = Object.freeze({
            ...this._transformDiagnostics,
            transformActionSequence: event.sequence,
            transformActionEvents: Object.freeze(
                [...this._transformDiagnostics.transformActionEvents, event].slice(-256)
            )
        });
        return event;
    }

    setReceiverDiagnosticEventAuthority(attachmentId, authority) {
        const normalizedAttachmentId = requireString(attachmentId, 'attachmentId');
        const fields = [
            'watchId', 'watchSessionGeneration', 'consumerGeneration', 'trackId',
            'presentationGeneration', 'workerGeneration'
        ];
        if (
            !authority || typeof authority !== 'object' || Array.isArray(authority) ||
            Object.keys(authority).some((field) => !fields.includes(field)) ||
            typeof authority.watchId !== 'string' || !authority.watchId ||
            typeof authority.trackId !== 'string' || !authority.trackId ||
            ['watchSessionGeneration', 'consumerGeneration', 'presentationGeneration', 'workerGeneration']
                .some((field) => !Number.isSafeInteger(authority[field]) || authority[field] < 1)
        ) throw new Error('[MediaTransformController] receiver diagnostic event authority is invalid');
        this._receiverDiagnosticEventAuthorityByAttachmentId.set(
            normalizedAttachmentId,
            Object.freeze({ ...authority })
        );
    }














    _recordTransformFailure(failure) {
        this._recordTransformAction('failure', failure, 'failure-recorded');
        this._recentTransformFailures.push(failure);
        while (this._recentTransformFailures.length > RECENT_TRANSFORM_FAILURE_HISTORY_LIMIT) {
            this._recentTransformFailures.shift();
        }
        const attachment = this._attachedTransforms.get(failure.attachmentId);
        if (
            attachment &&
            attachment.direction === failure.direction &&
            attachment.consumerId === failure.consumerId &&
            attachment.mlsGroupId === failure.mlsGroupId &&
            attachment.mediaStreamId === failure.mediaStreamId &&
            attachment.roomId === failure.roomId &&
            attachment.kind === failure.kind &&
            attachment.producerId === failure.producerId &&
            attachment.codec === failure.codec
        ) {
            this._updateAttachmentCounters(failure.attachmentId, {
                transformFailureCount: 1,
                decryptFailedFrames: failure.decryptFailedFrames,
                decryptFailedBytes: failure.decryptFailedBytes,
                enqueueFailedFrames: failure.enqueueFailedFrames,
                enqueueFailedBytes: failure.enqueueFailedBytes
            }, true);
            this._transformCounterSamplesByAttachment.set(failure.attachmentId, Object.freeze({
                attachmentId: failure.attachmentId,
                consumerId: failure.consumerId,
                mlsGroupId: failure.mlsGroupId,
                mediaStreamId: failure.mediaStreamId,
                roomId: failure.roomId,
                kind: failure.kind,
                direction: failure.direction,
                codec: failure.codec,
                decryptedFrames: failure.decryptedFrames,
                decryptedBytes: failure.decryptedBytes,
                enqueuedToWebRtcFrames: failure.enqueuedToWebRtcFrames,
                enqueuedToWebRtcBytes: failure.enqueuedToWebRtcBytes,
                decryptFailedFrames: failure.decryptFailedFrames,
                decryptFailedBytes: failure.decryptFailedBytes,
                enqueueFailedFrames: failure.enqueueFailedFrames,
                enqueueFailedBytes: failure.enqueueFailedBytes
            }));
        }
        this._transformDiagnostics = Object.freeze({
            ...this._transformDiagnostics,
            transformFailureCount: this._transformDiagnostics.transformFailureCount + 1,
            lastTransformFailure: failure,
            transformCounterSamplesByAttachment: Object.freeze(
                Object.fromEntries(this._transformCounterSamplesByAttachment)
            )
        });
        this.recordMediaKeyDiagnostic('transform-failure', {
            transformFailureSequence: failure.sequence,
            transformStage: failure.stage,
            direction: failure.direction,
            attachmentId: failure.attachmentId,
            mlsGroupId: failure.mlsGroupId,
            producerId: failure.producerId,
            codec: failure.codec,
            acceptedEpoch: failure.acceptedEpoch,
            hasTransitionKey: failure.hasTransitionKey,
            frame: failure.frame,
            error: failure.error
        });
        this.setLastError(failure.error);
    }

    _updateAttachmentCounters(attachmentId, updates, absoluteFailures = false) {
        const current = this._attachmentCountersByAttachment.get(attachmentId);
        if (!current) return;
        const next = { ...current };
        for (const [field, value] of Object.entries(updates)) {
            if (!Number.isSafeInteger(value) || !Object.hasOwn(next, field)) continue;
            next[field] = absoluteFailures && /Failed(?:Frames|Bytes)$/u.test(field)
                ? Math.max(next[field], value)
                : Math.max(0, next[field] + value);
        }
        this._attachmentCountersByAttachment.set(attachmentId, Object.freeze(next));
    }

    _recordStaleFrameDrop(drop) {
        this._recordTransformAction('stale-frame-drop', drop, 'drop-recorded');
        this._updateAttachmentCounters(drop.attachmentId, { staleFrameDropCount: 1 });
        this._transformDiagnostics = Object.freeze({
            ...this._transformDiagnostics,
            staleFrameDropCount: this._transformDiagnostics.staleFrameDropCount + 1,
            lastStaleFrameDrop: drop
        });
    }

    _recordReplayFrameDrop(drop) {
        this._recordTransformAction('replay-frame-drop', drop, 'drop-recorded');
        this._updateAttachmentCounters(drop.attachmentId, { replayFrameDropCount: 1 });
        this._transformDiagnostics = Object.freeze({
            ...this._transformDiagnostics,
            replayFrameDropCount: this._transformDiagnostics.replayFrameDropCount + 1,
            lastReplayFrameDrop: drop
        });
    }

    _recordEpochTransitionFrameDrop(drop) {
        this._recordTransformAction('epoch-transition-frame-drop', drop, 'drop-recorded');
        this._updateAttachmentCounters(drop.attachmentId, { epochTransitionFrameDropCount: 1 });
        this._transformDiagnostics = Object.freeze({
            ...this._transformDiagnostics,
            epochTransitionFrameDropCount: this._transformDiagnostics.epochTransitionFrameDropCount + 1,
            lastEpochTransitionFrameDrop: drop
        });
    }

    _recordNonDecryptableH264FrameDrop(drop) {
        this._recordTransformAction('non-decryptable-h264-frame-drop', drop, 'drop-recorded');
        this._updateAttachmentCounters(drop.attachmentId, { nonDecryptableH264FrameDropCount: 1 });
        this._transformDiagnostics = Object.freeze({
            ...this._transformDiagnostics,
            nonDecryptableH264FrameDropCount: this._transformDiagnostics.nonDecryptableH264FrameDropCount + 1,
            lastNonDecryptableH264FrameDrop: drop
        });
        this.setLastError(null);
    }

    _recordReceiveLagFrameDrop(drop) {
        this._recordTransformAction('receive-lag-frame-drop', drop, 'drop-recorded');
        this._updateAttachmentCounters(drop.attachmentId, { receiveLagFrameDropCount: drop.droppedFrameDelta });
        this._transformDiagnostics = Object.freeze({
            ...this._transformDiagnostics,
            receiveLagFrameDropCount: this._transformDiagnostics.receiveLagFrameDropCount + drop.droppedFrameDelta,
            receiveLagKeyFrameRequestCount: this._transformDiagnostics.receiveLagKeyFrameRequestCount
                + (drop.keyFrameRequested ? 1 : 0),
            lastReceiveLagFrameDrop: drop
        });
    }

    _recordReceiveLagUnavailable(report) {
        this._recordTransformAction('receive-lag-unavailable', report, 'report-recorded');
        this._transformDiagnostics = Object.freeze({
            ...this._transformDiagnostics,
            receiveLagUnavailableCount: this._transformDiagnostics.receiveLagUnavailableCount + 1
        });
    }

    _recordUnauthenticatedFrameDrop(drop) {
        this._recordTransformAction('unauthenticated-frame-drop', drop, 'drop-recorded');
        this._updateAttachmentCounters(drop.attachmentId, { unauthenticatedFrameDropCount: 1 });
        this._transformDiagnostics = Object.freeze({
            ...this._transformDiagnostics,
            unauthenticatedFrameDropCount: this._transformDiagnostics.unauthenticatedFrameDropCount + 1,
            lastUnauthenticatedFrameDrop: drop
        });
    }

    _recordTransformTimingBatch(attachmentId, direction, timing) {
        if (timing === null) return;
        for (const outlier of Object.values(timing.phaseOutliers)) {
            if (outlier && (outlier.attachmentId !== attachmentId || outlier.direction !== direction)) {
                throw new Error('[MediaTransformController] transform timing outlier identity is invalid');
            }
        }
        const previous = this._transformTimingBatchesByAttachment.get(attachmentId);
        const duplicate = previous?.batches.find((batch) => batch.batchSequence === timing.batchSequence);
        if (duplicate) {
            if (JSON.stringify(duplicate) !== JSON.stringify(timing)) {
                throw new Error('[MediaTransformController] duplicate transform timing batch conflicts');
            }
            return;
        }
        if (previous && timing.batchSequence < previous.lastSequence) {
            throw new Error('[MediaTransformController] transform timing batch sequence regressed');
        }
        const previousLast = previous?.batches[previous.batches.length - 1];
        if (previousLast && timing.cumulativeSampleCount < previousLast.cumulativeSampleCount) {
            throw new Error('[MediaTransformController] transform timing cumulative sample count regressed');
        }
        const retainedBatches = [...(previous?.batches || []), timing];
        let evictedBatchCount = previous?.evictedBatchCount || 0;
        if (retainedBatches.length > TRANSFORM_TIMING_BATCH_LIMIT) {
            retainedBatches.shift();
            evictedBatchCount += 1;
        }
        const batches = Object.freeze(retainedBatches);
        this._transformTimingBatchesByAttachment.set(attachmentId, Object.freeze({
            batches,
            firstSequence: batches[0].batchSequence,
            lastSequence: batches[batches.length - 1].batchSequence,
            evictedBatchCount
        }));
    }

    _recordFinalTransformTiming(message) {
        const attachmentId = requireString(message.attachmentId, 'transformTimingFinal.attachmentId');
        const authority = this._attachedTransforms.get(attachmentId)
            || this._detachedTransformAuthorityByAttachmentId.get(attachmentId);
        if (!authority) {
            throw new Error('[MediaTransformController] transform timing final attachment authority is unavailable');
        }
        const normalized = normalizeTransformTimingFinalDiagnostics(message, authority.direction);
        this._recordTransformTimingBatch(normalized.attachmentId, authority.direction, normalized.timing);
    }

    _recordTransformFrame(frameDiagnostics) {
        const attachment = this._attachedTransforms.get(frameDiagnostics.attachmentId);
        if (!attachment) {
            this._transformDiagnostics = Object.freeze({
                ...this._transformDiagnostics,
                inactiveTransformFrameReportCount: this._transformDiagnostics.inactiveTransformFrameReportCount + 1,
                lastInactiveTransformFrameReport: Object.freeze({
                    attachmentId: frameDiagnostics.attachmentId,
                    direction: frameDiagnostics.direction,
                    producerId: frameDiagnostics.producerId,
                    codec: frameDiagnostics.codec,
                    stage: frameDiagnostics.frame.stage,
                    timestamp: Date.now()
                })
            });
            return;
        }
        const identityMatches = attachment.direction === frameDiagnostics.direction &&
            attachment.consumerId === frameDiagnostics.consumerId &&
            attachment.mlsGroupId === frameDiagnostics.mlsGroupId &&
            attachment.mediaStreamId === frameDiagnostics.mediaStreamId &&
            attachment.roomId === frameDiagnostics.roomId &&
            attachment.kind === frameDiagnostics.kind &&
            attachment.producerId === frameDiagnostics.producerId &&
            attachment.codec === frameDiagnostics.codec;
        if (!identityMatches) {
            this._transformDiagnostics = Object.freeze({
                ...this._transformDiagnostics,
                transformFrameIdentityMismatchCount: this._transformDiagnostics.transformFrameIdentityMismatchCount + 1,
                lastTransformFrameIdentityMismatch: Object.freeze({
                    attachmentId: frameDiagnostics.attachmentId,
                    expected: Object.freeze({
                        direction: attachment.direction,
                        mlsGroupId: attachment.mlsGroupId,
                        producerId: attachment.producerId,
                        codec: attachment.codec
                    }),
                    received: Object.freeze({
                        direction: frameDiagnostics.direction,
                        mlsGroupId: frameDiagnostics.mlsGroupId,
                        producerId: frameDiagnostics.producerId,
                        codec: frameDiagnostics.codec
                    }),
                    stage: frameDiagnostics.frame.stage,
                    timestamp: Date.now()
                })
            });
            return;
        }
        const acceptedFrameDiagnostics = Object.freeze({
            ...frameDiagnostics,
            consumerId: attachment.consumerId,
            roomId: attachment.roomId,
            kind: attachment.kind
        });
        this._recordTransformTimingBatch(
            acceptedFrameDiagnostics.attachmentId,
            acceptedFrameDiagnostics.direction,
            acceptedFrameDiagnostics.timing
        );
        this._transformFrameSamplesByAttachment.set(acceptedFrameDiagnostics.attachmentId, acceptedFrameDiagnostics);
        this._transformCounterSamplesByAttachment.set(acceptedFrameDiagnostics.attachmentId, Object.freeze({
            attachmentId: acceptedFrameDiagnostics.attachmentId,
            consumerId: acceptedFrameDiagnostics.consumerId,
            mlsGroupId: acceptedFrameDiagnostics.mlsGroupId,
            mediaStreamId: acceptedFrameDiagnostics.mediaStreamId,
            roomId: acceptedFrameDiagnostics.roomId,
            kind: acceptedFrameDiagnostics.kind,
            direction: acceptedFrameDiagnostics.direction,
            codec: acceptedFrameDiagnostics.codec,
            decryptedFrames: acceptedFrameDiagnostics.decryptedFrames,
            decryptedBytes: acceptedFrameDiagnostics.decryptedBytes,
            enqueuedToWebRtcFrames: acceptedFrameDiagnostics.enqueuedToWebRtcFrames,
            enqueuedToWebRtcBytes: acceptedFrameDiagnostics.enqueuedToWebRtcBytes,
            decryptFailedFrames: acceptedFrameDiagnostics.decryptFailedFrames,
            decryptFailedBytes: acceptedFrameDiagnostics.decryptFailedBytes,
            enqueueFailedFrames: acceptedFrameDiagnostics.enqueueFailedFrames,
            enqueueFailedBytes: acceptedFrameDiagnostics.enqueueFailedBytes
        }));
        this._updateAttachmentCounters(acceptedFrameDiagnostics.attachmentId, {
            decryptFailedFrames: acceptedFrameDiagnostics.decryptFailedFrames,
            decryptFailedBytes: acceptedFrameDiagnostics.decryptFailedBytes,
            enqueueFailedFrames: acceptedFrameDiagnostics.enqueueFailedFrames,
            enqueueFailedBytes: acceptedFrameDiagnostics.enqueueFailedBytes
        }, true);
        const isH264Frame = acceptedFrameDiagnostics.codec.toLowerCase() === 'video/h264';
        const isH264MarkedKeyFrame = isH264Frame && acceptedFrameDiagnostics.frame.frameType === 'key';
        const isH264KeyFrame = isH264Frame && acceptedFrameDiagnostics.frame.h264OutputSummary?.hasIdr === true;
        if (isH264Frame && acceptedFrameDiagnostics.frame.h264FrameStats) {
            this._h264FrameStatsByAttachment.set(
                acceptedFrameDiagnostics.attachmentId,
                acceptedFrameDiagnostics.frame.h264FrameStats
            );
        }
        if (isH264KeyFrame) {
            this._h264KeyFrameSamplesByAttachment.set(acceptedFrameDiagnostics.attachmentId, acceptedFrameDiagnostics);
        }
        const h264FrameStatsByAttachment = Object.freeze(Object.fromEntries(this._h264FrameStatsByAttachment));
        this._transformDiagnostics = Object.freeze({
            ...this._transformDiagnostics,
            transformFrameReportCount: this._transformDiagnostics.transformFrameReportCount + 1,
            h264KeyFrameReportCount: isH264KeyFrame
                ? this._transformDiagnostics.h264KeyFrameReportCount + 1
                : this._transformDiagnostics.h264KeyFrameReportCount,
            h264MarkedKeyFrameReportCount: isH264MarkedKeyFrame
                ? this._transformDiagnostics.h264MarkedKeyFrameReportCount + 1
                : this._transformDiagnostics.h264MarkedKeyFrameReportCount,
            h264NonIdrMarkedKeyFrameCount: sumH264FrameStatsByAttachment(
                h264FrameStatsByAttachment,
                'nonIdrMarkedKeyFrameCount'
            ),
            h264IdrMarkedDeltaFrameCount: sumH264FrameStatsByAttachment(
                h264FrameStatsByAttachment,
                'idrMarkedDeltaFrameCount'
            ),
            lastTransformFrame: acceptedFrameDiagnostics,
            lastH264Frame: isH264Frame ? acceptedFrameDiagnostics : this._transformDiagnostics.lastH264Frame,
            lastH264KeyFrame: isH264KeyFrame ? acceptedFrameDiagnostics : this._transformDiagnostics.lastH264KeyFrame,
            transformFrameSamplesByAttachment: Object.freeze(Object.fromEntries(this._transformFrameSamplesByAttachment)),
            transformCounterSamplesByAttachment: Object.freeze(
                Object.fromEntries(this._transformCounterSamplesByAttachment)
            ),
            h264KeyFrameSamplesByAttachment: Object.freeze(Object.fromEntries(this._h264KeyFrameSamplesByAttachment)),
            h264FrameStatsByAttachment
        });
        this.setLastError(null);
    }

    _recordTransformWorkerHealth(health) {
        this._transformWorkerHealthHistory.push(health);
        this._transformWorkerHealthHistory = this._transformWorkerHealthHistory.slice(
            -TRANSFORM_WORKER_HEALTH_HISTORY_LIMIT
        );
        this._transformWorkerHealth = Object.freeze({
            ...health,
            maxHeartbeatGapMs: Math.max(
                ...this._transformWorkerHealthHistory.map((sample) => sample.heartbeatGapMaxMs)
            ),
            recentMessages: Object.freeze([...this._transformWorkerHealthHistory])
        });
    }

    _handleTransformWorkerError(event) {
        const error = event?.error instanceof Error
            ? event.error
            : new Error('[MediaTransformController] transform worker failed');
    }

    _handleTransformWorkerErrorEvent(worker, event) {
        if (worker !== this._transformWorker) return;
        this._handleTransformWorkerError(event);
        if (!this._transformWorkerReady) {
            const message = event.message;
            const failure = `[MediaTransformController] transform worker failed to load: ${message}`;
            this._transformWorkerReadiness?.reject(new Error(
                "Encrypted audio/video couldn’t start. Try joining or sharing again.",
                { cause: new Error(failure) }
            ));
            this.setLastError(failure);
            this.logger.client.error(failure);
            this.clearAttachments();
        }
    }


    _handleTransformWorkerMessage(worker, event) {
        if (worker !== this._transformWorker) return;
        const message = event?.data;
        if (!message || typeof message !== 'object') {
            return;
        }
        if (message.type === 'media-e2ee-transform-worker-ready') {
            requireExactFields(message, ['type'], 'transform worker ready');
            if (this._transformWorkerReady) {
                throw new Error('[MediaTransformController] transform worker reported ready twice');
            }
            this._transformWorkerReady = true;
            this._transformWorkerReadiness?.resolve();
            return;
        }
        if (message.type === 'media-e2ee-transform-worker-health') {
            this._recordTransformWorkerHealth(normalizeTransformWorkerHealth(message));
            return;
        }
        if (message.type === 'media-e2ee-transform-detach-stage') {
            this._recordWorkerDetachStage(message);
            return;
        }
        if (message.type === 'media-e2ee-transform-detached-ack') {
            this._recordWorkerDetachAck(message);
            return;
        }
        if (message.type === 'media-e2ee-transform-timing-final') {
            this._recordFinalTransformTiming(message);
            return;
        }
        if (message.type === 'media-e2ee-transform-frame') {
            this._recordTransformFrame(normalizeTransformFrameDiagnostics(message));
            return;
        }
        if (message.type === 'media-e2ee-stale-frame-drop') {
            this._recordStaleFrameDrop(normalizeStaleFrameDropDiagnostics(message));
            return;
        }
        if (message.type === 'media-e2ee-replay-frame-drop') {
            this._recordReplayFrameDrop(normalizeReplayFrameDropDiagnostics(message));
            return;
        }
        if (message.type === 'media-e2ee-epoch-transition-frame-drop') {
            this._recordEpochTransitionFrameDrop(normalizeEpochTransitionFrameDropDiagnostics(message));
            return;
        }
        if (message.type === 'media-e2ee-non-decryptable-h264-frame-drop') {
            this._recordNonDecryptableH264FrameDrop(
                normalizeNonDecryptableH264FrameDropDiagnostics(message)
            );
            return;
        }
        if (message.type === 'media-e2ee-unauthenticated-frame-drop') {
            this._recordUnauthenticatedFrameDrop(
                normalizeUnauthenticatedFrameDropDiagnostics(message)
            );
            return;
        }
        if (message.type === 'media-e2ee-receive-lag-frame-drop') {
            this._recordReceiveLagFrameDrop(normalizeReceiveLagFrameDropDiagnostics(message));
            return;
        }
        if (message.type === 'media-e2ee-receive-lag-unavailable') {
            this._recordReceiveLagUnavailable(normalizeReceiveLagUnavailableDiagnostics(message));
            return;
        }
        if (message.type === 'media-e2ee-future-epoch') {
            this._recordFutureEpochReport(message);
            return;
        }
        if (message.type === 'media-e2ee-authentication-terminal') {
            const outcome = normalizeAuthenticationTerminalDiagnostics(message);
            const attachment = this._attachedTransforms.get(outcome.attachmentId);
            if (!attachment || attachment.authenticationTerminal) return;
            for (const field of ['consumerId', 'producerId', 'roomId', 'roomIncarnationId', 'mlsGroupId', 'mediaStreamId', 'kind', 'codec', 'direction']) {
                if (attachment[field] !== outcome[field]) throw new Error(`Authentication terminal ${field} identity mismatch`);
            }
            attachment.authenticationTerminal = outcome;
            this._authenticationTerminalsByAttachment.set(outcome.attachmentId, outcome);
            while (this._authenticationTerminalsByAttachment.size > 64) {
                this._authenticationTerminalsByAttachment.delete(this._authenticationTerminalsByAttachment.keys().next().value);
            }
            this.recordMediaKeyDiagnostic('authentication-terminal', outcome);
            this.logger.client.error('[MediaTransformController] Receiver authentication terminal', outcome);
            const reportCallbackFailure = error => {
                attachment.authenticationTerminalCleanupFailure = error;
                this.setLastError(error?.message || String(error));
                this.logger.client.error('[MediaTransformController] Authentication terminal cleanup failed', error);
            };
            try {
                Promise.resolve(attachment.onTerminal(outcome)).catch(reportCallbackFailure);
            } catch (error) {
                reportCallbackFailure(error);
            }
            return;
        }
        if (message.type === 'media-e2ee-transform-error') {
            this._recordTransformFailure(normalizeTransformFailureDiagnostics(message));
        }
    }

    whenTransformWorkerReady() {
        if (typeof this.transformFactory === 'function') return Promise.resolve();
        this._getTransformWorker();
        if (this._transformWorkerReady) return Promise.resolve();
        if (!this._transformWorkerReadiness) this._transformWorkerReadiness = Promise.withResolvers();
        return this._transformWorkerReadiness.promise;
    }

    _getTransformWorker() {
        if (this._transformWorker) {
            return this._transformWorker;
        }
        const worker = this.createWorker(this.transformWorkerUrl);
        if (!worker || typeof worker !== 'object' || typeof worker.postMessage !== 'function') {
            throw new Error('[MediaTransformController] createWorker must return a worker with postMessage');
        }
        const listeners = {
            message: event => this._handleTransformWorkerMessage(worker, event),
            error: event => this._handleTransformWorkerErrorEvent(worker, event)
        };
        if (typeof worker.addEventListener === 'function') {
            worker.addEventListener('message', listeners.message);
            worker.addEventListener('error', listeners.error);
            this._transformWorkerUsesEventListener = true;
        } else if ('onmessage' in worker && 'onerror' in worker) {
            worker.onmessage = listeners.message;
            worker.onerror = listeners.error;
            this._transformWorkerUsesEventListener = false;
        } else {
            throw new Error('[MediaTransformController] transform worker must support message and error listeners');
        }
        this._transformWorker = worker;
        this._transformWorkerListeners = listeners;
        this._transformWorkerReady = false;
        if (this._transformTimingConfigured) {
            worker.postMessage({
                type: 'media-e2ee-transform-timing',
                enabled: this._transformTimingEnabled
            });
        }
        return worker;
    }

    _recordFutureEpochReport(message) {
        requireExactFields(message, ['type', 'attachmentId', 'roomId', 'mlsGroupId', 'epoch'], 'future epoch report');
        const report = Object.freeze({
            attachmentId: requireString(message.attachmentId, 'futureEpoch.attachmentId'),
            roomId: requireString(message.roomId, 'futureEpoch.roomId'),
            mlsGroupId: requireString(message.mlsGroupId, 'futureEpoch.mlsGroupId'),
            epoch: requireSafeInteger(message.epoch, 'futureEpoch.epoch')
        });
        this._transformDiagnostics = Object.freeze({
            ...this._transformDiagnostics,
            futureEpochReportCount: this._transformDiagnostics.futureEpochReportCount + 1,
            lastFutureEpochReport: report
        });
        this.recordMediaKeyDiagnostic('future-epoch-frame', report);
    }

    _roomKeyMessage(ring) {
        return {
            type: 'media-e2ee-room-key',
            roomId: ring.roomId,
            roomIncarnationId: ring.roomIncarnationId,
            mlsGroupId: ring.mlsGroupId,
            current: { epoch: ring.current.epoch, keyBytes: ring.current.keyBytes },
            previous: ring.previous ? { epoch: ring.previous.epoch, keyBytes: ring.previous.keyBytes } : null
        };
    }

    installRoomKeys(ring) {
        if (this._transformWorker) {
            this._transformWorker.postMessage(this._roomKeyMessage(ring));
        }
    }

    leaveRoomKeys(roomId) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        if (this._transformWorker) {
            this._transformWorker.postMessage({ type: 'media-e2ee-room-left', roomId: normalizedRoomId });
        }
    }

    setReceiverVerification({ attachmentId, verifiedDeviceSignaturePublicKey, signingPublicKeyBytes }) {
        const attachment = this._attachedTransforms.get(requireString(attachmentId, 'attachmentId'));
        if (!attachment || attachment.direction !== 'recv') {
            return false;
        }
        const verified = verifiedDeviceSignaturePublicKey !== null;
        if (verified) {
            requireString(verifiedDeviceSignaturePublicKey, 'verifiedDeviceSignaturePublicKey');
        } else if (signingPublicKeyBytes !== null) {
            throw new Error('[MediaTransformController] a parked receiver carries no frame signing key');
        }
        if (!verified && attachment.verifiedDeviceSignaturePublicKey === null) {
            return true;
        }
        attachment.verifiedDeviceSignaturePublicKey = verifiedDeviceSignaturePublicKey;
        if (this._transformWorker) {
            this._transformWorker.postMessage({
                type: 'media-e2ee-receiver-verification',
                attachmentId,
                verified,
                signingPublicKeyBytes: verified ? cloneBinaryOption(signingPublicKeyBytes, 'signingPublicKeyBytes') : null
            });
        }
        return true;
    }

    listRoomAttachments(roomId) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        return Object.freeze([...this._attachedTransforms.entries()]
            .filter(([, attachment]) => attachment.roomId === normalizedRoomId)
            .map(([attachmentId, attachment]) => Object.freeze({
                attachmentId,
                direction: attachment.direction,
                metadata: attachment.metadata,
                producerOwnerUserId: attachment.producerOwnerUserId,
                verifiedDeviceSignaturePublicKey: attachment.verifiedDeviceSignaturePublicKey
            })));
    }

    _attachTransform({
        direction,
        endpoint,
        metadata,
        signingPrivateKeyBytes = null,
        producerId,
        kind,
        codec,
        surfaceType,
        consumerId = null,
        sfuRoomId = null,
        negotiatedH264 = null,
        producerOwnerUserId = null,
        onTerminal = null
    }) {
        this.assertTransformSupport();
        const normalizedMetadata = normalizeMediaMetadata(metadata);
        const normalizedProducerId = requireString(producerId, 'producerId');
        const normalizedKind = requireString(kind, 'kind');
        const normalizedSurfaceType = requireSurfaceType(surfaceType, 'surfaceType');
        const normalizedCodec = requireSupportedCodec({ codec, kind: normalizedKind });
        const normalizedConsumerId = direction === 'recv' ? requireString(consumerId, 'consumerId') : null;
        const normalizedSfuRoomId = direction === 'recv' ? requireString(sfuRoomId, 'roomId') : null;
        const normalizedProducerOwnerUserId = direction === 'recv'
            ? requireString(producerOwnerUserId, 'producerOwnerUserId')
            : null;
        const normalizedNegotiatedH264 = direction === 'recv'
            ? requireNegotiatedH264Authority(negotiatedH264, normalizedCodec)
            : null;
        if (normalizedSurfaceType !== normalizedMetadata.mediaSurfaceType) {
            throw new Error('[MediaTransformController] transform surfaceType does not match media metadata');
        }
        if (normalizedKind !== normalizedMetadata.kind || normalizedCodec !== normalizedMetadata.codec) {
            throw new Error('[MediaTransformController] transform kind or codec does not match media metadata');
        }
        for (const existing of this._attachedTransforms.values()) {
            if (existing.endpoint === endpoint) {
                throw new Error('[MediaTransformController] endpoint already owns an attached transform');
            }
        }
        const attachmentId = crypto.randomUUID();
        const options = {
            attachmentId,
            direction,
            serverProfileId: normalizedMetadata.serverProfileId,
            roomId: normalizedMetadata.roomId,
            roomIncarnationId: normalizedMetadata.roomIncarnationId,
            mlsGroupId: normalizedMetadata.mlsGroupId,
            producerId: normalizedProducerId,
            senderDeviceId: normalizedMetadata.senderDeviceId,
            mediaStreamId: normalizedMetadata.mediaStreamId,
            consumerId: normalizedConsumerId,
            kind: normalizedKind,
            codec: normalizedCodec,
            mediaSurfaceType: normalizedMetadata.mediaSurfaceType,
            mediaSurfaceId: normalizedMetadata.mediaSurfaceId,
            signingPrivateKeyBytes: direction === 'send'
                ? cloneBinaryOption(signingPrivateKeyBytes, 'signingPrivateKeyBytes')
                : null
        };
        const attachment = {
            endpoint,
            onTerminal,
            authenticationTerminal: null,
            mlsGroupId: normalizedMetadata.mlsGroupId,
            roomIncarnationId: normalizedMetadata.roomIncarnationId,
            producerId: normalizedProducerId,
            direction,
            metadata: normalizedMetadata,
            mediaStreamId: normalizedMetadata.mediaStreamId,
            kind: normalizedKind,
            codec: normalizedCodec,
            surfaceType: normalizedSurfaceType,
            consumerId: normalizedConsumerId,
            roomId: normalizedMetadata.roomId,
            sfuRoomId: normalizedSfuRoomId,
            negotiatedH264: normalizedNegotiatedH264,
            producerOwnerUserId: normalizedProducerOwnerUserId,
            verifiedDeviceSignaturePublicKey: null
        };
        const worker = typeof this.transformFactory === 'function' ? null : this._getTransformWorker();
        if (worker) {
            const ring = this.getRoomKeyRing(normalizedMetadata.roomId);
            if (ring) worker.postMessage(this._roomKeyMessage(ring));
        }
        this._attachedTransforms.set(attachmentId, attachment);
        try {
            if (worker) {
                endpoint.transform = new this.RTCRtpScriptTransformClass(worker, options);
            } else {
                this.transformFactory({ endpoint, options });
            }
        } catch (error) {
            this._attachedTransforms.delete(attachmentId);
            throw error;
        }
        this._attachmentCountersByAttachment.set(attachmentId, Object.freeze({
            staleFrameDropCount: 0,
            replayFrameDropCount: 0,
            epochTransitionFrameDropCount: 0,
            nonDecryptableH264FrameDropCount: 0,
            unauthenticatedFrameDropCount: 0,
            receiveLagFrameDropCount: 0,
            transformFailureCount: 0,
            decryptFailedFrames: 0,
            decryptFailedBytes: 0,
            enqueueFailedFrames: 0,
            enqueueFailedBytes: 0
        }));
        this._recordTransformAttached(direction === 'send' ? 'sender' : 'receiver');
        if (direction === 'recv') {
            this.verifyReceiverAttachment({
                attachmentId,
                roomId: normalizedMetadata.roomId,
                metadata: normalizedMetadata,
                producerOwnerUserId: normalizedProducerOwnerUserId
            });
        }
        return attachmentId;
    }

    attachSenderTransform(input) {
        requireExactApiInput(input, [
            'binding',
            'codec',
            'kind',
            'producerId',
            'sender',
            'surfaceType'
        ], 'attachSenderTransform input');
        const { sender, binding, producerId, kind, codec, surfaceType } = input;
        if (!sender || typeof sender !== 'object') {
            throw new Error('[MediaTransformController] RTCRtpSender is required');
        }
        const { metadata, signingPrivateKeyBytes } = this.consumeProducerBinding(binding);
        return this._attachTransform({
            direction: 'send',
            endpoint: sender,
            metadata,
            signingPrivateKeyBytes,
            producerId,
            kind,
            codec,
            surfaceType
        });
    }

    attachReceiverTransform(input) {
        requireExactApiInput(input, [
            'codec',
            'consumerId',
            'kind',
            'metadata',
            'negotiatedH264',
            'onTerminal',
            'producerId',
            'producerOwnerUserId',
            'receiver',
            'roomId',
            'surfaceType'
        ], 'attachReceiverTransform input');
        const { receiver } = input;
        if (typeof input.onTerminal !== 'function') throw new TypeError('Receiver transform requires onTerminal');
        if (!receiver || typeof receiver !== 'object') {
            throw new Error('[MediaTransformController] RTCRtpReceiver is required');
        }
        return this._attachTransform({
            direction: 'recv',
            endpoint: receiver,
            metadata: input.metadata,
            producerId: input.producerId,
            kind: input.kind,
            codec: input.codec,
            surfaceType: input.surfaceType,
            consumerId: input.consumerId,
            sfuRoomId: input.roomId,
            negotiatedH264: input.negotiatedH264,
            producerOwnerUserId: input.producerOwnerUserId,
            onTerminal: input.onTerminal
        });
    }

    detachTransform(attachmentId, reason = 'detached') {
        const normalizedAttachmentId = requireString(attachmentId, 'attachmentId');
        const attachment = this._attachedTransforms.get(normalizedAttachmentId);
        if (!attachment) {
            return Promise.resolve(false);
        }
        const detachReason = requireString(reason, 'transform detach reason');
        this._recordDetachStage(normalizedAttachmentId, 'requested', Date.now(), attachment);
        this._attachedTransforms.delete(normalizedAttachmentId);
        const postTransformDetach = () => {
            if (!this._transformWorker) {
                this._recordDetachStage(normalizedAttachmentId, 'post-unavailable');
                return;
            }
            try {
                this._transformWorker.postMessage({
                    type: 'media-e2ee-transform-detached',
                    attachmentId: normalizedAttachmentId,
                    reason: detachReason
                });
            } catch (error) {
                this._recordDetachStage(normalizedAttachmentId, 'post-failed');
                throw error;
            }
            this._recordDetachStage(normalizedAttachmentId, 'detach-posted');
        };
        let disposed = Promise.resolve();
        postTransformDetach();
        this._transformFrameSamplesByAttachment.delete(normalizedAttachmentId);
        this._transformCounterSamplesByAttachment.delete(normalizedAttachmentId);
        this._attachmentCountersByAttachment.delete(normalizedAttachmentId);
        this._h264KeyFrameSamplesByAttachment.delete(normalizedAttachmentId);
        this._h264FrameStatsByAttachment.delete(normalizedAttachmentId);
        this._recordTransformDetached(Object.freeze({
            attachmentId: normalizedAttachmentId,
            mlsGroupId: attachment.mlsGroupId,
            producerId: attachment.producerId,
            direction: attachment.direction,
            reason
        }));
        return disposed.then(() => true);
    }

    detachTransformsForProducer(producerId, options = {}) {
        const normalizedProducerId = requireString(producerId, 'producerId');
        const direction = typeof options.direction === 'string' && options.direction.trim() !== ''
            ? options.direction.trim()
            : null;
        if (direction && direction !== 'send' && direction !== 'recv') {
            throw new Error('[MediaTransformController] transform detach direction is not supported');
        }
        const reason = typeof options.reason === 'string' && options.reason.trim() !== ''
            ? options.reason.trim()
            : 'producer stopped';
        const detachedAttachmentIds = [];
        for (const [attachmentId, attachment] of Array.from(this._attachedTransforms.entries())) {
            if (attachment.producerId !== normalizedProducerId) {
                continue;
            }
            if (direction && attachment.direction !== direction) {
                continue;
            }
            this.detachTransform(attachmentId, reason);
            detachedAttachmentIds.push(attachmentId);
        }
        return Object.freeze({
            producerId: normalizedProducerId,
            direction,
            detachedAttachmentIds
        });
    }





    _terminateTransformWorker() {
        const worker = this._transformWorker;
        if (!worker) {
            return;
        }
        if (this._transformWorkerUsesEventListener && typeof worker.removeEventListener === 'function') {
            worker.removeEventListener('message', this._transformWorkerListeners.message);
            worker.removeEventListener('error', this._transformWorkerListeners.error);
        } else {
            if (worker.onmessage === this._transformWorkerListeners.message) {
                worker.onmessage = null;
            }
            if (worker.onerror === this._transformWorkerListeners.error) {
                worker.onerror = null;
            }
        }
        if (typeof worker.terminate !== 'function') {
            throw new Error('[MediaTransformController] transform worker terminate() is required');
        }
        this._transformWorkerReadiness?.reject(new Error(
            "Encrypted audio/video couldn’t start. Try joining or sharing again.",
            { cause: new Error('Transform worker retired before readiness') }
        ));
        this._transformWorkerReadiness = null;
        worker.terminate();
        this._transformWorker = null;
        this._transformWorkerListeners = null;
        this._transformWorkerReady = false;
        this._transformWorkerUsesEventListener = false;
    }

    clearAttachments() {
        this._attachedTransforms.clear();
        this._recentTransformFailures = [];
        this._transformFrameSamplesByAttachment.clear();
        this._transformTimingBatchesByAttachment.clear();
        this._transformCounterSamplesByAttachment.clear();
        this._attachmentCountersByAttachment.clear();
        this._detachedTransformAuthorityByAttachmentId.clear();
        this._h264KeyFrameSamplesByAttachment.clear();
        this._h264FrameStatsByAttachment.clear();
        this._receiverDiagnosticEventAuthorityByAttachmentId.clear();
        this._transformDiagnostics = Object.freeze({
            ...this._transformDiagnostics,
            activeReceiverTransformsByAttachmentId: Object.freeze({}),
            attachmentCountersByAttachment: Object.freeze({}),
            detachedTransformsByAttachmentId: Object.freeze({}),
            workerDetachAcksByAttachmentId: Object.freeze({}),
            detachStagesByAttachmentId: Object.freeze({}),
            transformTimingBatchesByAttachment: Object.freeze({}),
            lastDetachedTransform: null,
            lastWorkerDetachAck: null,
            transformCounterSamplesByAttachment: Object.freeze({}),
            transformFrameSamplesByAttachment: Object.freeze({}),
            h264KeyFrameSamplesByAttachment: Object.freeze({}),
            h264FrameStatsByAttachment: Object.freeze({})
        });
        this._terminateTransformWorker();
    }

    destroy() {
        this.clearAttachments();
    }
}

export function createMediaTransformController(dependencies) {
    return new MediaTransformController(dependencies);
}

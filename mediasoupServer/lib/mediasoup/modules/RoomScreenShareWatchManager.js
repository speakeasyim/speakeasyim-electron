import { projectPublicProducerAppData } from '../../../../shared/mediaProduceContract.mjs';
import { createMediaOperationRefusal } from '../../../../shared/mediaOperationRefusalContract.mjs';
import { randomUUID } from 'node:crypto';
import { errors } from 'mediasoup';
import { RoomTransportRetiredError } from './RoomTransportManager.js';
import { CONSUMER_TARGET_GONE_ERROR_CODE } from './RoomMediaConsumer.js';
import Logger from '../../Logger.js';
import config from '../../../config.js';
import { ScreenShareWatcherRoster } from './ScreenShareWatcherRoster.js';
import { deriveScreenShareWatcherLifecycleEvents } from './ScreenShareWatcherLifecycle.js';
import { derivePreferredConsumerLayersFromAvailableLayers } from './RtpLayerPreferences.js';
import { getPeerSocket, getPeerUser } from '../peerManager.js';
import { normalizeConsumerRtpParametersForPeer } from './H264RtpParameterNormalizer.js';
import { attachConsumerFreezeTraceDiagnostics } from './ConsumerFreezeTrace.js';
import { sendSocketMessage, sendSocketOutcome } from '../../socketMessageUtils.js';
import { getRuntimeConfigValue } from '../../runtimeConfig.js';
import { assertExactScreenShareVideoLayers, assertExactGhostConsumerDTO, assertExactScreenWatchAdmissionResult, WATCH_CLEANUP_FAILED_CODE } from '../../../../shared/ghostConsumerDtoContract.mjs';
import { assertTemporalLayerRtpContract } from '../../../../shared/temporalLayerRtpContract.mjs';

const logger = new Logger('RoomScreenShareWatchManager');

const WATCH_TARGET_RETIRED = Symbol('watch-target-retired');
const WATCH_ATTEMPT_RETIRED = Symbol('watch-attempt-retired');

export class WatchRoomRetiredError extends Error {
    constructor(owner) {
        super('Watch room retired');
        this.code = 'WATCH_CONNECTION_RETIRED';
        Object.defineProperty(this, 'owner', { value: owner });
    }
}

function watchError(code, message, cause) {
    return Object.assign(new Error(message, cause ? { cause } : undefined), { code });
}

function onlyReported(error, reported) {
    return reported.has(error) || error instanceof AggregateError && error.errors.length > 0
        && error.errors.every(child => onlyReported(child, reported));
}

function describeWatchFailure(error) {
    return Object.freeze({ name: error?.name || 'Error', message: error?.message || String(error), code: error?.code ?? null,
        ...(error?.cause ? { cause: describeWatchFailure(error.cause) } : {}),
        ...(error instanceof AggregateError ? { errors: Object.freeze(error.errors.map(describeWatchFailure)) } : {}) });
}

function formatGhostPeerQueueError(error) {
    if (error instanceof Error && typeof error.stack === 'string' && error.stack.trim() !== '') {
        return error.stack;
    }
    if (error instanceof Error && typeof error.message === 'string' && error.message.trim() !== '') {
        return error.message;
    }
    return String(error);
}

function requireLayerSelection(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError('Ghost consumer layer selection must be an object');
    }
    const keys = Object.keys(value).sort();
    if (keys.length !== 2 || keys[0] !== 'spatialLayer' || keys[1] !== 'temporalLayer') {
        throw new TypeError('Ghost consumer layer selection has unexpected fields');
    }
    for (const field of keys) {
        if (!Number.isSafeInteger(value[field]) || value[field] < 0 || value[field] > 2) {
            throw new RangeError(`Ghost consumer ${field} must be an integer from 0 through 2`);
        }
    }
    return Object.freeze({ ...value });
}

function requireScreenShareProducerOwnerPeerId(producer, producerId) {
    const ownerPeerId = (producer?.appData?.peerId ?? '');
    if (!ownerPeerId) {
        throw new Error(`Screen share producer "${producerId}" is missing canonical appData.peerId`);
    }

    return ownerPeerId;
}

function requirePeerProducerAppData(peer, producer) {
    const producerAppData = peer?.data?.producerAppDataMap?.get(producer.id) ?? null;
    if (!producerAppData || typeof producerAppData !== 'object') {
        throw new Error(`Producer "${producer.id}" is missing canonical peer producer appData`);
    }

    return producerAppData;
}

export class RoomScreenShareWatchManager {
    constructor({ core, peerManager, transportManager, mediaConsumer }) {
        if (!core) {
            throw new Error('RoomScreenShareWatchManager requires core');
        }
        if (!peerManager) {
            throw new Error('RoomScreenShareWatchManager requires peerManager');
        }
        if (!transportManager) {
            throw new Error('RoomScreenShareWatchManager requires transportManager');
        }
        if (!mediaConsumer) {
            throw new Error('RoomScreenShareWatchManager requires mediaConsumer');
        }

        this._core = core;
        this._peerManager = peerManager;
        this._transportManager = transportManager;
        this._mediaConsumer = mediaConsumer;

        this._ghostPeers = new Map(); // socket -> Map<producerId, ghostPeer>
        this._ghostConsumerCloseNotifications = new WeakMap();
        this._screenShareWatcherNotificationsEnabled = process.env.DISABLE_SCREEN_SHARE_WATCHER_NOTIFICATIONS !== 'true';
        this._screenShareWatcherRoster = new ScreenShareWatcherRoster();
        this._screenShareOwnerByProducerId = new Map(); // producerId -> ownerPeerId
        this._ghostPeerOpQueueBySocket = new Map(); // socket -> { tail: Promise, pending: number }
        this._screenShareLifecycleQueueByProducerId = new Map();
        this._screenShareLifecycleSequenceByProducerId = new Map();
        this._screenShareProducerCloseTasks = new Map();
        this._watchAttemptsBySocket = new Map();
        this._releasedWatchFailures = [];
        this._ghostConsumerResumePromisesById = new Map();
        this._closed = false;
    }

    async onScreenShareProducerCreated(producer, peerId) {
        this._screenShareWatcherRoster.ensureProducer(producer.id);
        const producerOwnerPeerId = producer.appData?.peerId || peerId;
        this._screenShareOwnerByProducerId.set(producer.id, producerOwnerPeerId);

        producer.observer.once('close', () => {
            this._handleScreenShareProducerClosed(producer.id, producerOwnerPeerId).catch((error) => {
                logger.error('Screen share producer close cleanup failed', {
                    roomId: this._core.roomId,
                    producerId: producer.id,
                    error: error instanceof Error ? error.message : String(error)
                });
            });
        });

        await this._notifyScreenShareWatcherSnapshot(producer.id, 'producer-created', {
            ownerPeerId: producerOwnerPeerId
        });
    }

    forgetScreenShareOwner(producerId) {
        this._screenShareOwnerByProducerId.delete(producerId);
    }

    async runScreenShareLifecycleOperation(producerId, operation) {
        if (typeof producerId !== 'string' || producerId.trim() !== producerId || producerId.length === 0) {
            throw new TypeError('screen share lifecycle producerId must be canonical');
        }
        if (typeof operation !== 'function') {
            throw new TypeError('screen share lifecycle operation must be a function');
        }
        const previous = this._screenShareLifecycleQueueByProducerId.get(producerId) || Promise.resolve();
        const current = previous.catch(() => undefined).then(() => operation(() => {
            const sequence = (this._screenShareLifecycleSequenceByProducerId.get(producerId) || 0) + 1;
            if (!Number.isSafeInteger(sequence)) {
                throw new Error(`Screen share lifecycle sequence exhausted for producer ${producerId}`);
            }
            this._screenShareLifecycleSequenceByProducerId.set(producerId, sequence);
            return sequence;
        }));
        this._screenShareLifecycleQueueByProducerId.set(producerId, current);
        try {
            return await current;
        } finally {
            if (this._screenShareLifecycleQueueByProducerId.get(producerId) === current) {
                this._screenShareLifecycleQueueByProducerId.delete(producerId);
            }
        }
    }

    async broadcastScreenShareLifecycle(producerId, payload, options = {}) {
        if (!producerId || !payload || typeof payload !== 'object') {
            return;
        }

        const ownerPeerId = options.ownerPeerId || this.getScreenShareOwnerPeerId(producerId);
        const producer = this._core.producers.get(producerId);
        if (!producer || producer.appData?.share !== true || producer.kind !== 'video') {
            return;
        }

        const message = {
            event: 'screenShareLifecycle',
            data: {
                roomId: this._core.roomId,
                producerId,
                state: payload.state,
                reason: payload.reason || '',
                width: Number.isFinite(Number(payload.width)) ? Math.max(0, Math.round(Number(payload.width))) : 0,
                height: Number.isFinite(Number(payload.height)) ? Math.max(0, Math.round(Number(payload.height))) : 0,
                occurredAtMs: Number.isFinite(Number(payload.occurredAtMs))
                    ? Math.max(0, Math.round(Number(payload.occurredAtMs)))
                    : Date.now(),
                sequence: payload.sequence,
                ownerPeerId: ownerPeerId || null
            }
        };

        const sentSockets = new Set();
        const sendTasks = [];
        const queueSocketSend = (socket) => {
            if (!socket || sentSockets.has(socket)) {
                return;
            }
            sentSockets.add(socket);
            sendTasks.push(
                sendSocketMessage(socket, message).catch((error) => {
                    logger.warn(
                        `Failed to send screenShareLifecycle for producer ${producerId}: ${error?.message || error}`
                    );
                })
            );
        };

        for (const peer of this._peerManager.getJoinedPeers()) {
            queueSocketSend(getPeerSocket(peer.id));
        }

        for (const [socket, socketGhostPeers] of this._ghostPeers.entries()) {
            if (!socketGhostPeers?.has(producerId)) {
                continue;
            }
            queueSocketSend(socket);
        }

        await Promise.all(sendTasks);
    }

    getScreenShareOwnerPeerId(producerId, fallbackPeerId = null) {
        const mappedOwnerPeerId = this._screenShareOwnerByProducerId.get(producerId);
        if (mappedOwnerPeerId) {
            return mappedOwnerPeerId;
        }

        const producer = this._core.producers.get(producerId);
        if (producer?.appData?.share === true) {
            return requireScreenShareProducerOwnerPeerId(producer, producerId);
        }
        return fallbackPeerId;
    }

    async _notifyScreenShareWatcherSnapshot(producerId, reason = 'snapshot', options = {}) {
        const ownerPeerId = options.ownerPeerId || this.getScreenShareOwnerPeerId(producerId);
        if (!ownerPeerId) {
            logger.warn(`Skipping screenShareWatcherRoster (${reason}) for producer ${producerId}: owner peer not found`);
            return;
        }

        const snapshot = options.snapshot || this._screenShareWatcherRoster.getSnapshot(producerId, reason);
        await this._peerManager.notifyPeer(ownerPeerId, 'screenShareWatcherRoster', {
            roomId: this._core.roomId,
            ...snapshot
        }).catch((error) => {
            logger.warn(`Failed to send screenShareWatcherRoster to ${ownerPeerId}: ${error.message}`);
        });
    }

    async _notifyScreenShareWatcherDelta(producerId, delta, ownerPeerId = null) {
        const recipientPeerId = ownerPeerId || this.getScreenShareOwnerPeerId(producerId);
        if (!recipientPeerId) {
            logger.warn(`Skipping screenShareWatcherDelta for producer ${producerId}: owner peer not found`);
            return;
        }
        if (!delta) {
            return;
        }

        await this._peerManager.notifyPeer(recipientPeerId, 'screenShareWatcherDelta', {
            roomId: this._core.roomId,
            ...delta
        }).catch((error) => {
            logger.warn(`Failed to send screenShareWatcherDelta to ${recipientPeerId}: ${error.message}`);
        });
    }

    _getWatcherSnapshotForLifecycle(producerId, reason = 'watcher-lifecycle') {
        if (!this._screenShareWatcherNotificationsEnabled) {
            return null;
        }

        return this._screenShareWatcherRoster.getSnapshot(producerId, reason);
    }

    async _notifyScreenShareWatcherLifecycle(previousSnapshot, nextSnapshot, reason = null, ownerPeerId = null) {
        if (!this._screenShareWatcherNotificationsEnabled || !nextSnapshot?.producerId) {
            return;
        }

        const events = deriveScreenShareWatcherLifecycleEvents({
            beforeSnapshot: previousSnapshot,
            afterSnapshot: nextSnapshot,
            reason
        });

        if (!Array.isArray(events) || events.length === 0) {
            return;
        }

        const recipientPeerId = ownerPeerId || this.getScreenShareOwnerPeerId(nextSnapshot.producerId);
        if (!recipientPeerId) {
            logger.warn(`Skipping screenShareWatcherLifecycle for producer ${nextSnapshot.producerId}: owner peer not found`);
            return;
        }

        const sharerUserId = getPeerUser(recipientPeerId)?.id || null;
        const notifyTasks = [];

        for (const event of events) {
            notifyTasks.push(this._peerManager.notifyPeer(recipientPeerId, 'screenShareWatcherLifecycle', {
                roomId: this._core.roomId,
                producerId: nextSnapshot.producerId,
                sharerPeerId: recipientPeerId,
                sharerUserId,
                sequence: Number.isInteger(event.sequence) ? event.sequence : null,
                reason: event.reason,
                eventType: event.eventType,
                watcherUserId: event.watcherUserId,
                watcherPeerId: event.watcherPeerId || null,
                watcherDisplayName: event.watcherDisplayName || null,
                watcherJoinedAt: event.watcherJoinedAt || null,
                occurredAt: event.occurredAt,
                idempotencyKey: event.idempotencyKey || null
            }).catch((error) => {
                logger.warn(
                    `Failed to send screenShareWatcherLifecycle to ${recipientPeerId} for producer ${nextSnapshot.producerId}: ${error.message}`
                );
            }));
        }

        await Promise.all(notifyTasks);
    }

    async _registerScreenShareWatcher(producerId, ghostPeer, options = {}) {
        const previousSnapshot = options.previousSnapshot || this._getWatcherSnapshotForLifecycle(producerId, 'watcher-before-join');
        const update = this._screenShareWatcherRoster.addOrUpdateWatcher({
            producerId,
            ghostPeerId: ghostPeer.id,
            watcherUserId: ghostPeer.userId,
            watcherDisplayName: ghostPeer.userDisplayName,
            watcherPeerId: ghostPeer.watcherPeerId || null
        });

        if (!update.changed) {
            return update;
        }

        const ownerPeerId = this.getScreenShareOwnerPeerId(producerId);
        await this._notifyScreenShareWatcherDelta(producerId, update.delta, ownerPeerId);
        await this._assertWatchAccess(ghostPeer.accessContext);
        await this._notifyScreenShareWatcherSnapshot(producerId, update.reason, {
            ownerPeerId,
            snapshot: update.snapshot
        });
        await this._assertWatchAccess(ghostPeer.accessContext);
        await this._notifyScreenShareWatcherLifecycle(previousSnapshot, update.snapshot, update.reason, ownerPeerId);
        await this._assertWatchAccess(ghostPeer.accessContext);
        return update;
    }

    async _unregisterScreenShareWatcherByGhostPeer(ghostPeer, reason = 'watch-stopped', options = {}) {
        const notify = options.notify !== false;
        if (!ghostPeer?.id) {
            return { changed: false, reason: 'missing-ghost-peer' };
        }

        const previousSnapshot = notify
            ? this._getWatcherSnapshotForLifecycle(ghostPeer.targetProducerId, 'watcher-before-leave')
            : null;
        const update = this._screenShareWatcherRoster.removeWatcherByGhostPeer(ghostPeer.id, reason);
        if (!update.changed) {
            return update;
        }

        if (notify) {
            const ownerPeerId = this.getScreenShareOwnerPeerId(update.producerId);
            await this._notifyScreenShareWatcherDelta(update.producerId, update.delta, ownerPeerId);
            await this._notifyScreenShareWatcherSnapshot(update.producerId, reason, {
                ownerPeerId,
                snapshot: update.snapshot
            });
            await this._notifyScreenShareWatcherLifecycle(previousSnapshot, update.snapshot, reason, ownerPeerId);
        }

        return update;
    }

    _handleScreenShareProducerClosed(producerId, ownerPeerId = null) {
        this._fenceWatchAttempts((attempt) => attempt.targetProducerId === producerId, 'target-unavailable');
        const existingTask = this._screenShareProducerCloseTasks.get(producerId);
        if (existingTask) {
            return existingTask;
        }
        if (this._closed) {
            return Promise.resolve();
        }
        const task = this._closeScreenShareProducer(producerId, ownerPeerId).finally(() => {
            if (this._screenShareProducerCloseTasks.get(producerId) === task) {
                this._screenShareProducerCloseTasks.delete(producerId);
            }
        });
        this._screenShareProducerCloseTasks.set(producerId, task);
        return task;
    }

    _notifyGhostConsumerClosed(socket, ghostPeer, consumer) {
        const existing = this._ghostConsumerCloseNotifications.get(consumer);
        if (existing) return existing;
        const notification = sendSocketOutcome(socket, {
            event: 'ghostConsumerClosed',
            data: {
                consumerId: consumer.id,
                producerId: consumer.producerId,
                targetProducerId: ghostPeer.targetProducerId,
                ghostPeerId: ghostPeer.id,
                roomId: this._core.roomId,
                reason: 'producer closed'
            }
        });
        this._ghostConsumerCloseNotifications.set(consumer, notification);
        ghostPeer.pendingConsumerCloseNotifications.add(notification);
        notification.then(
            () => ghostPeer.pendingConsumerCloseNotifications.delete(notification),
            error => {
                ghostPeer.pendingConsumerCloseNotifications.delete(notification);
                ghostPeer.consumerCloseNotificationFailures.add(error);
                this._ghostConsumerCloseNotifications.delete(consumer);
            }
        );
        return notification;
    }

    async _closeScreenShareProducer(producerId, ownerPeerId) {
        const failures = [];
        const pendingAttempts = Array.from(this._watchAttemptsBySocket.values())
            .flatMap((attempts) => Array.from(attempts.values()))
            .filter((attempt) => attempt.targetProducerId === producerId && (!attempt.admitted || attempt.cleanupFailure));
        const hasRoster = this._screenShareWatcherRoster.hasProducer(producerId);
        const sequenceBaselineSnapshot = hasRoster
            ? this._screenShareWatcherRoster.getSnapshot(producerId, 'watcher-before-producer-closed')
            : null;
        const previousSnapshot = this._screenShareWatcherNotificationsEnabled
            ? sequenceBaselineSnapshot
            : null;
        const removals = [];
        const notifications = [];
        for (const [socket, socketGhostPeers] of this._ghostPeers.entries()) {
            const ghostPeer = socketGhostPeers?.get(producerId);
            if (ghostPeer?.id) {
                removals.push({ socket, expectedGhostPeerId: ghostPeer.id });
                const consumers = this._core.peers.get(ghostPeer.id)?.data?.consumers;
                for (const consumer of consumers?.values() ?? []) {
                    if (consumer.producerId === producerId) {
                        notifications.push(this._notifyGhostConsumerClosed(socket, ghostPeer, consumer));
                    }
                }
            }
        }
        try {
            const notified = await Promise.allSettled(notifications);
            failures.push(...notified.filter(entry => entry.status === 'rejected').map(entry => entry.reason));
            const settled = await Promise.allSettled(removals.map(({ socket, expectedGhostPeerId }) => (
                this.removeGhostPeerForProducer(socket, producerId, 'producer-closed', {
                    expectedGhostPeerId,
                    notifyWatcherUpdate: false
                })
            )));
            failures.push(...settled
                .filter((entry) => entry.status === 'rejected')
                .map((entry) => entry.reason));
            const pendingResults = await Promise.allSettled(pendingAttempts.map((attempt) => attempt.settled));
            failures.push(...pendingAttempts.filter((attempt) => attempt.cleanupFailure).map((attempt) => attempt.cleanupFailure));
            failures.push(...pendingResults.filter((entry, index) => entry.status === 'rejected'
                && entry.reason?.[WATCH_ATTEMPT_RETIRED] !== pendingAttempts[index]).map((entry) => entry.reason));

            if (sequenceBaselineSnapshot) {
                const closedSnapshot = {
                    producerId,
                    sequence: Number.isInteger(sequenceBaselineSnapshot.sequence)
                        ? sequenceBaselineSnapshot.sequence + 1
                        : 1,
                    reason: 'producer-closed',
                    watchers: [],
                    totalWatchers: 0,
                    timestamp: new Date().toISOString()
                };

                try {
                    await this._notifyScreenShareWatcherSnapshot(producerId, 'producer-closed', {
                        ownerPeerId,
                        snapshot: closedSnapshot
                    });
                    if (previousSnapshot) {
                        await this._notifyScreenShareWatcherLifecycle(
                            previousSnapshot,
                            closedSnapshot,
                            'producer-closed',
                            ownerPeerId
                        );
                    }
                } catch (error) {
                    failures.push(error);
                }
            }
        } finally {
            this._screenShareWatcherRoster.clearProducer(producerId);
            this._screenShareOwnerByProducerId.delete(producerId);
            const lifecycleTail = this._screenShareLifecycleQueueByProducerId.get(producerId);
            if (lifecycleTail) {
                await lifecycleTail.catch(() => undefined);
            }
            this._screenShareLifecycleQueueByProducerId.delete(producerId);
            this._screenShareLifecycleSequenceByProducerId.delete(producerId);
        }
        if (failures.length > 0) {
            throw new AggregateError(failures, `Failed to close screen share producer ${producerId}`);
        }
    }

    async _queueGhostPeerOperation(socket, operation) {
        if (!socket) {
            return operation();
        }

        const queueState = this._ghostPeerOpQueueBySocket.get(socket) || {
            tail: Promise.resolve(),
            pending: 0
        };

        const current = queueState.tail
            .catch((prevErr) => {
                logger.warn(`Previous ghost peer op failed (continuing queue): ${formatGhostPeerQueueError(prevErr)}`);
            })
            .then(async () => operation());

        queueState.tail = current;
        queueState.pending += 1;
        this._ghostPeerOpQueueBySocket.set(socket, queueState);

        try {
            return await current;
        } finally {
            queueState.pending = Math.max(queueState.pending - 1, 0);
            if (queueState.pending === 0 && this._ghostPeerOpQueueBySocket.get(socket) === queueState) {
                this._ghostPeerOpQueueBySocket.delete(socket);
            }
        }
    }

    getGhostPeerCount() {
        let count = 0;
        for (const innerMap of this._ghostPeers.values()) {
            count += innerMap?.size || 0;
        }
        return count;
    }

    captureRevocationRuntimeTargets(userId) {
        const ghosts = [];
        for (const [socket, peers] of this._ghostPeers) {
            for (const ghostPeer of peers.values()) {
                if (ghostPeer.userId === userId) ghosts.push({ socket, ghostPeer });
            }
        }
        const attempts = Array.from(this._watchAttemptsBySocket.values())
            .flatMap((entries) => Array.from(entries.values())).filter((attempt) => attempt.userId === userId);
        return { ghosts, attempts };
    }

    captureDeviceRevocationRuntimeTargets(userId, deviceId) {
        const ghosts = [];
        for (const [socket, peers] of this._ghostPeers) {
            if (socket.e2eeDeviceId !== deviceId) continue;
            for (const ghostPeer of peers.values()) {
                if (ghostPeer.userId === userId) ghosts.push({ socket, ghostPeer });
            }
        }
        const attempts = Array.from(this._watchAttemptsBySocket.values())
            .flatMap((entries) => Array.from(entries.values()))
            .filter((attempt) => attempt.userId === userId && attempt.deviceId === deviceId);
        return { ghosts, attempts };
    }

    async removeCapturedGhostPeers({ ghosts, attempts }, reason) {
        const selected = new Set(attempts);
        this._fenceWatchAttempts((attempt) => selected.has(attempt), 'access-revoked');
        let removedGhostPeerCount = 0;
        const results = await Promise.allSettled(ghosts.map(async ({ socket, ghostPeer }) => {
            if (await this.removeGhostPeerForProducer(socket, ghostPeer.targetProducerId, reason, { expectedGhostPeerId: ghostPeer.id })) {
                removedGhostPeerCount += 1;
            }
        }));
        const pending = attempts.filter((attempt) => !attempt.admitted || attempt.cleanupFailure);
        const settlements = await Promise.allSettled(pending.map((attempt) => attempt.settled));
        const failures = results.filter((entry) => entry.status === 'rejected').map((entry) => entry.reason);
        failures.push(...pending.filter((attempt) => attempt.cleanupFailure).map((attempt) => attempt.cleanupFailure));
        for (const entry of settlements) {
            if (entry.status === 'rejected' && !pending.some((attempt) => entry.reason?.[WATCH_ATTEMPT_RETIRED] === attempt)) failures.push(entry.reason);
        }
        if (failures.length) throw new AggregateError(failures, 'Captured watch retirement failed');
        return removedGhostPeerCount;
    }

    getGhostPeerById(socket, peerId) {
        const innerMap = this._ghostPeers.get(socket);
        if (!innerMap || !peerId) {
            return null;
        }

        for (const ghostPeer of innerMap.values()) {
            if (ghostPeer?.id === peerId) {
                return ghostPeer;
            }
        }

        return null;
    }

    _isLiveWatchTarget(producerId) {
        const producer = this._core.producers.get(producerId);
        return !this._closed && Boolean(producer) && producer.closed !== true;
    }

    _ghostOperationRetirement(ghostPeer, targetProducerId) {
        if (ghostPeer?.accessContext.fence === 'socket-closed') return 'connection-retired';
        return this._isLiveWatchTarget(targetProducerId) ? null : 'retired';
    }

    _requireGhostWatchTarget(socket, ghostPeerId, targetProducerId) {
        const ghostPeer = this._ghostPeers.get(socket)?.get(targetProducerId) ?? null;
        if (ghostPeer && ghostPeer.id !== ghostPeerId) throw watchError('FORBIDDEN', 'Invalid ghost peer for this socket');
        if (!this._ghostOperationRetirement(ghostPeer, targetProducerId) && (!ghostPeer || ghostPeer.closing === true)) {
            throw watchError('FORBIDDEN', 'Invalid ghost peer for this socket');
        }
        return ghostPeer;
    }

    async connectGhostTransport(socket, { ghostPeerId, targetProducerId, transportId, dtlsParameters }) {
        const ghostPeer = this._requireGhostWatchTarget(socket, ghostPeerId, targetProducerId);
        const retirement = this._ghostOperationRetirement(ghostPeer, targetProducerId);
        if (retirement) return retirement;
        const result = await this._transportManager.connectWebRtcTransport(ghostPeerId, transportId, dtlsParameters);
        return this._ghostOperationRetirement(ghostPeer, targetProducerId) ?? (result === 'retired' ? 'retired' : 'connected');
    }

    admissionDisposal(socket, requestId) {
        return this._watchAttemptsBySocket.get(socket)?.get(requestId)?.cleanupFailure ? 'failed' : 'complete';
    }

    getGhostPeerByConsumerId(socket, consumerId) {
        const innerMap = this._ghostPeers.get(socket);
        if (!innerMap || !consumerId) {
            return null;
        }

        for (const ghostPeer of innerMap.values()) {
            const peerRecord = this._core.peers.get(ghostPeer?.id);
            if (peerRecord?.data?.consumers?.has(consumerId)) {
                return ghostPeer;
            }
        }

        return null;
    }

    _isCurrentGhostConsumer(socket, ghostPeer, peerRecord, consumer) {
        return ghostPeer.closing !== true && this._ghostPeers.get(socket)?.get(ghostPeer.targetProducerId) === ghostPeer
            && Boolean(peerRecord) && this._core.peers.get(ghostPeer.id) === peerRecord && peerRecord.data?.isGhost === true
            && Boolean(consumer) && peerRecord.data.consumers.get(consumer.id) === consumer
            && this._core.consumers.get(consumer.id) === consumer && consumer.closed !== true;
    }

    _retiredOrMissingGhostConsumer(targetProducerId) {
        if (!this._isLiveWatchTarget(targetProducerId)) return 'retired';
        return 'consumer-unavailable';
    }

    async resumeGhostConsumer(socket, { consumerId, ghostPeerId, targetProducerId }) {
        const ghostPeer = this._requireGhostWatchTarget(socket, ghostPeerId, targetProducerId);
        const retirement = this._ghostOperationRetirement(ghostPeer, targetProducerId);
        if (retirement) return retirement;
        const peerRecord = this._core.peers.get(ghostPeer.id);
        const consumer = peerRecord?.data?.consumers?.get(consumerId) || null;
        if (!this._isCurrentGhostConsumer(socket, ghostPeer, peerRecord, consumer)) {
            return this._retiredOrMissingGhostConsumer(targetProducerId);
        }
        const existing = this._ghostConsumerResumePromisesById.get(consumerId);
        if (existing) {
            return await existing;
        }
        const resumePromise = (async () => {
            try {
                await this._assertWatchAccess(ghostPeer.accessContext);
            } catch (error) {
                if (error?.[WATCH_TARGET_RETIRED] === ghostPeer.accessContext) return 'retired';
                if (error?.[WATCH_ATTEMPT_RETIRED] === ghostPeer.accessContext) {
                    const settledRetirement = this._ghostOperationRetirement(ghostPeer, targetProducerId);
                    if (settledRetirement) return settledRetirement;
                }
                throw error;
            }
            if (!this._isCurrentGhostConsumer(socket, ghostPeer, peerRecord, consumer)) {
                return this._retiredOrMissingGhostConsumer(targetProducerId);
            }
            if (consumer.paused !== true) {
                return 'resumed';
            }
            try {
                await consumer.resume();
            } catch (error) {
                if (error instanceof errors.NotFoundError || error instanceof errors.WorkerClosedError) {
                    const settledRetirement = this._ghostOperationRetirement(ghostPeer, targetProducerId);
                    if (settledRetirement) return settledRetirement;
                    if (!this._isCurrentGhostConsumer(socket, ghostPeer, peerRecord, consumer)) return 'consumer-unavailable';
                }
                throw error;
            }
            const settledRetirement = this._ghostOperationRetirement(ghostPeer, targetProducerId);
            if (settledRetirement) return settledRetirement;
            this._assertWatchAttempt(ghostPeer.accessContext, { allowRetiredTarget: true });
            if (!this._isCurrentGhostConsumer(socket, ghostPeer, peerRecord, consumer)) {
                return this._retiredOrMissingGhostConsumer(targetProducerId);
            }
            return 'resumed';
        })();
        this._ghostConsumerResumePromisesById.set(consumerId, resumePromise);
        try {
            return await resumePromise;
        } finally {
            if (this._ghostConsumerResumePromisesById.get(consumerId) === resumePromise) {
                this._ghostConsumerResumePromisesById.delete(consumerId);
            }
        }
    }

    fenceRoomAdmission() {
        this._closed = true;
        this._fenceWatchAttempts(() => true, 'room-closing');
    }

    fenceSocketAdmission(socket) {
        this._fenceWatchAttempts((attempt) => attempt.socket === socket, 'socket-closed');
    }

    _fenceWatchAttempts(matches, reason) {
        for (const attempts of this._watchAttemptsBySocket.values()) {
            for (const attempt of attempts.values()) {
                if (matches(attempt) && (!attempt.fence || attempt.fence === 'target-unavailable')) attempt.fence = reason;
            }
        }
    }

    _assertWatchAttempt(attempt, { allowRetiredTarget = false } = {}) {
        if (this._closed || !attempt.socket || (
            attempt.socket.readyState !== attempt.socket.OPEN && attempt.socket.readyState !== 1
        ) || attempt.socket.id !== attempt.connectionId || attempt.socket.e2eeDeviceId !== attempt.deviceId
            || attempt.socket.e2eeUserId !== attempt.userId
            || attempt.fence === 'socket-closed' || attempt.fence === 'room-closing') {
            throw Object.assign(watchError('WATCH_CONNECTION_RETIRED', 'Watch connection or room retired'), { [WATCH_ATTEMPT_RETIRED]: attempt });
        }
        if (attempt.fence === 'access-revoked') {
            throw Object.assign(watchError('FORBIDDEN', 'Watch authorization retired'), { [WATCH_ATTEMPT_RETIRED]: attempt });
        }
        if (attempt.fence && attempt.fence !== 'target-unavailable') {
            throw Object.assign(watchError('WATCH_CANCELLED', 'Watch request retired'), { [WATCH_ATTEMPT_RETIRED]: attempt });
        }
        if (allowRetiredTarget) return;
        const producer = this._core.producers.get(attempt.targetProducerId);
        if (producer && attempt.producer && producer !== attempt.producer) {
            throw watchError('WATCH_TARGET_MISMATCH', 'Watch target identity changed');
        }
        if (!producer || producer.closed || attempt.fence === 'target-unavailable') {
            const error = new Error('Authorized watch target retired');
            error[WATCH_TARGET_RETIRED] = attempt;
            throw error;
        }
        if (producer.kind !== 'video' || producer.appData?.share !== true) {
            throw watchError('WATCH_TARGET_INVALID', 'Watch target is not screen video');
        }
        const metadata = producer.appData;
        if (metadata.mediaSurfaceType !== 'screen_share' || metadata.mediaSurfaceId !== attempt.targetProducerId
            || typeof metadata.mediaStreamId !== 'string' || !metadata.mediaStreamId
            || typeof metadata.peerId !== 'string' || !metadata.peerId) {
            throw watchError('WATCH_TARGET_MISMATCH', 'Watch target publication identity is invalid');
        }
        const owner = this._core.peers.get(metadata.peerId);
        if (!owner || owner.data?.producers?.get(producer.id) !== producer) {
            throw watchError('WATCH_TARGET_MISMATCH', 'Watch target publisher ownership changed');
        }
        const ownerMetadata = owner.data.producerAppDataMap?.get(producer.id);
        if (!ownerMetadata || ownerMetadata.mediaStreamId !== metadata.mediaStreamId
            || ownerMetadata.mediaSurfaceId !== metadata.mediaSurfaceId
            || ownerMetadata.mediaSurfaceType !== metadata.mediaSurfaceType) {
            throw watchError('WATCH_TARGET_MISMATCH', 'Watch target publisher metadata changed');
        }
        if (attempt.producer && (attempt.mediaStreamId !== metadata.mediaStreamId
            || attempt.ownerPeer !== owner || attempt.ownerPeerId !== metadata.peerId)) {
            throw watchError('WATCH_TARGET_MISMATCH', 'Watch target publication changed');
        }
        attempt.producer = producer;
        attempt.mediaStreamId = metadata.mediaStreamId;
        attempt.ownerPeer = owner;
        attempt.ownerPeerId = metadata.peerId;
    }

    async _assertWatchAccess(attempt, options = {}) {
        this._assertWatchAttempt(attempt, { allowRetiredTarget: true });
        try {
            await attempt.requireCurrentAccess();
        } catch (error) {
            if (error instanceof WatchRoomRetiredError && error.owner === this) error[WATCH_ATTEMPT_RETIRED] = attempt;
            throw error;
        }
        this._assertWatchAttempt(attempt, options);
    }

    async _allocateWatchResource(attempt, allocate) {
        try {
            return await allocate();
        } catch (error) {
            if (!(error instanceof errors.NotFoundError || error instanceof errors.WorkerClosedError
                || error instanceof RoomTransportRetiredError)) throw error;
            try {
                await this._assertWatchAccess(attempt);
            } catch (authorityError) {
                if (authorityError?.[WATCH_TARGET_RETIRED] === attempt || authorityError?.[WATCH_ATTEMPT_RETIRED] === attempt) {
                    authorityError.cause = error;
                    throw authorityError;
                }
                throw new AggregateError([error, authorityError], 'Watch allocation and authority check failed', { cause: error });
            }
            throw error;
        }
    }

    createGhostWatchSession({
        socket, userId, userDisplayName, targetProducerId, watcherPeerId,
        rtpCapabilities, requireCurrentAccess, watchRequestId, completeAdmission
    }) {
        if (!socket || ![userId, userDisplayName, targetProducerId, watchRequestId]
            .every((value) => typeof value === 'string' && value.length > 0 && value.trim() === value)
            || !rtpCapabilities || typeof rtpCapabilities !== 'object' || Array.isArray(rtpCapabilities)
            || typeof requireCurrentAccess !== 'function' || typeof completeAdmission !== 'function') {
            throw watchError('BAD_REQUEST', 'Watch request authority and capabilities are required');
        }
        let attempts = this._watchAttemptsBySocket.get(socket);
        if (!attempts) {
            attempts = new Map();
            this._watchAttemptsBySocket.set(socket, attempts);
        }
        const requestId = watchRequestId;
        if (attempts.has(requestId)) throw watchError('BAD_REQUEST', 'Watch request is already registered');
        for (const previous of attempts.values()) {
            if (previous.targetProducerId === targetProducerId && previous.cleanupFailure) {
                throw watchError(WATCH_CLEANUP_FAILED_CODE, 'Previous watch cleanup failed on this connection', previous.cleanupFailure);
            }
        }
        this._fenceWatchAttempts((attempt) => attempt.socket === socket && attempt.targetProducerId === targetProducerId, 'watch-replaced');
        const attempt = {
            socket, connectionId: socket.id, userId, targetProducerId, requestId,
            deviceId: socket.e2eeDeviceId,
            requireCurrentAccess, producer: null, ownerPeer: null, ownerPeerId: null,
            mediaStreamId: null, ghostPeer: null, ghostPeerId: null,
            fence: null, admitted: false, settled: null, cleanupFailure: null
        };
        attempts.set(requestId, attempt);
        const operation = this._queueGhostPeerOperation(socket, async () => {
            const common = {
                version: 1, roomId: this._core.roomId, producerId: targetProducerId,
                connectionId: attempt.connectionId
            };
            try {
                await this._assertWatchAccess(attempt);
                const ghostPeer = await this.createGhostPeer(socket, userId, userDisplayName, targetProducerId, watcherPeerId, {
                    rtpCapabilities, skipLock: true, watchRequestId, accessContext: attempt
                });
                await this._assertWatchAccess(attempt);
                const transportResult = await ghostPeer.createRecvTransport();
                for (const producer of this.getScreenShareProducersForWatcher(targetProducerId)) {
                    await this._assertWatchAccess(attempt);
                    await ghostPeer.createConsumer(producer);
                    await this._assertWatchAccess(attempt);
                }
                await this._assertWatchAccess(attempt);
                const result = assertExactScreenWatchAdmissionResult({
                    ...common, outcome: 'admitted',
                    ghostPeerId: ghostPeer.id, transport: transportResult.options,
                    routerRtpCapabilities: this._core.mediasoupRouter.rtpCapabilities
                });
                await completeAdmission(result, () => this._assertWatchAccess(attempt));
                attempt.admitted = true;
                return result;
            } catch (error) {
                if (error instanceof AggregateError) attempt.cleanupFailure = error;
                const failures = [error];
                if (attempt.ghostPeer) {
                    try {
                        const owned = attempt.ghostPeer;
                        if (!owned.cleanupPromise) {
                            owned.closing = true;
                            owned.cleanupPromise = this._finishRemoveGhostPeer(socket, targetProducerId, owned, 'watch-setup-failed', false);
                        }
                        await owned.cleanupPromise;
                    } catch (cleanupError) {
                        failures.push(cleanupError);
                        attempt.cleanupFailure = cleanupError;
                    }
                }
                if (failures.length > 1) {
                    throw new AggregateError(failures, 'Screen share watch setup and rollback failed', { cause: error });
                }
                if (error[WATCH_TARGET_RETIRED] !== attempt) throw error;
                await this._assertWatchAccess(attempt, { allowRetiredTarget: true });
                const result = createMediaOperationRefusal('watchScreenShare', { roomId: this._core.roomId, producerId: targetProducerId, watcherDeviceId: attempt.deviceId }, 'target-unavailable');
                await completeAdmission(result, () => this._assertWatchAccess(attempt, { allowRetiredTarget: true }));
                return result;
            } finally {
                if (!attempt.admitted && !attempt.cleanupFailure && attempts.get(requestId) === attempt) attempts.delete(requestId);
                if (!attempts.size && this._watchAttemptsBySocket.get(socket) === attempts) this._watchAttemptsBySocket.delete(socket);
            }
        });
        attempt.settled = operation;
        return operation;
    }

    async stopGhostWatchSession(socket, { producerId, watchRequestId, ghostPeerId }) {
        const attempt = this._watchAttemptsBySocket.get(socket)?.get(watchRequestId);
        const ghost = this._ghostPeers.get(socket)?.get(producerId);
        if ((attempt && attempt.targetProducerId !== producerId)
            || (attempt && ghostPeerId !== null && attempt.ghostPeerId !== ghostPeerId)
            || (!attempt && ghost && (ghost.watchRequestId !== watchRequestId
                || (ghostPeerId !== null && ghost.id !== ghostPeerId)))) return 'superseded';
        if (!attempt && !ghost) {
            for (const current of this._watchAttemptsBySocket.get(socket)?.values() || []) {
                if (current.targetProducerId === producerId) return 'superseded';
            }
            return 'already-retired';
        }
        const initiated = Boolean(attempt && (!attempt.fence || attempt.fence === 'target-unavailable'))
            || Boolean(ghost && !ghost.closing && !ghost.cleanupPromise);
        if (attempt && (!attempt.fence || attempt.fence === 'target-unavailable')) attempt.fence = 'watch-stopped';
        return this._queueGhostPeerOperation(socket, async () => {
            if (attempt) {
                try {
                    await attempt.settled;
                    if (attempt.cleanupFailure) throw attempt.cleanupFailure;
                } catch (error) {
                    if (error?.[WATCH_ATTEMPT_RETIRED] !== attempt) throw error;
                }
            }
            const current = this._ghostPeers.get(socket)?.get(producerId);
            if (current && current.watchRequestId !== watchRequestId) return 'superseded';
            if (!current) return initiated ? 'stopped' : 'already-retired';
            await this.removeGhostPeerForProducer(socket, producerId, 'watch-stopped', {
                expectedGhostPeerId: current.id, skipLock: true
            });
            return initiated ? 'stopped' : 'already-retired';
        });
    }

    // Ghost peer functionality for cross-room screen viewing
    async createGhostPeer(socket, userId, userDisplayName, targetProducerId = null, watcherPeerId = null, options = {}) {
        if (this._closed) {
            throw new Error('Screen share watch manager is closed');
        }
        const skipLock = options.skipLock === true;
        if (!skipLock) {
            return this._queueGhostPeerOperation(socket, () =>
                this.createGhostPeer(socket, userId, userDisplayName, targetProducerId, watcherPeerId, {
                    ...options,
                    skipLock: true
                })
            );
        }

        if (!targetProducerId) {
            throw new Error('targetProducerId is required for ghost peers');
        }

        const attempt = options.accessContext;
        if (!attempt || attempt.socket !== socket || attempt.targetProducerId !== targetProducerId) {
            throw watchError('BAD_REQUEST', 'Ghost allocation requires its watch attempt');
        }
        await this._assertWatchAccess(attempt);

        let suppressedReplacementUpdate = false;
        let replacementProducerId = null;
        let replacementLifecycleSnapshot = null;
        const socketGhostPeers = this._ghostPeers.get(socket) || null;
        const existingGhostPeer = socketGhostPeers?.get(targetProducerId) || null;
        const isSameProducerReplacement = existingGhostPeer?.targetProducerId === targetProducerId;

        if (isSameProducerReplacement) {
            replacementProducerId = existingGhostPeer.targetProducerId;
            replacementLifecycleSnapshot = this._getWatcherSnapshotForLifecycle(
                targetProducerId,
                'watch-replaced-baseline'
            );

            await this.removeGhostPeerForProducer(socket, targetProducerId, 'watch-replaced', {
                notifyWatcherUpdate: false,
                skipLock: true
            });
            await this._assertWatchAccess(attempt);

            suppressedReplacementUpdate = true;
        }

        if (!isSameProducerReplacement) {
            const maxGhostPeersPerSocket = await getRuntimeConfigValue('rateLimit.ws.screenShare.watch.maxConcurrentPerSocket', 100);
            await this._assertWatchAccess(attempt);
            if ((socketGhostPeers?.size || 0) >= maxGhostPeersPerSocket) {
                const error = new Error(`Cannot watch more than ${maxGhostPeersPerSocket} concurrent screen shares per connection`);
                error.code = 'RATE_LIMIT_EXCEEDED';
                throw error;
            }
        }

        const ghostPeerId = `ghost_${userId}_${randomUUID()}`;
        let ghostPeer = null;

        try {
            const referenceRtpCapabilities = (options.rtpCapabilities && typeof options.rtpCapabilities === 'object')
                ? options.rtpCapabilities
                : null;
            if (!referenceRtpCapabilities) {
                throw new Error('Ghost peer requires explicit watcher RTP capabilities');
            }

            // Create ghost peer with proper parameters
            await this._allocateWatchResource(attempt, () => this._peerManager.createGhostPeer(ghostPeerId, socket));
            attempt.ghostPeerId = ghostPeerId;
            await this._assertWatchAccess(attempt);

            // Set up ghost peer with proper capabilities
            const ghostPeerObj = this._core.peers.get(ghostPeerId);
            if (ghostPeerObj) {
                ghostPeerObj.data.rtpCapabilities = referenceRtpCapabilities;
                ghostPeerObj.data.consume = true;  // Ghost peers can consume
                ghostPeerObj.data.joined = true;   // Mark as joined
                ghostPeerObj.data.mediaConnectionId = socket.id;
                ghostPeerObj.data.isGhost = true;
                ghostPeerObj.data.displayName = userDisplayName;
                logger.debug(`Set up ghost peer ${ghostPeerId} with proper capabilities`);
            }

            const roomContext = this;

            ghostPeer = {
            id: ghostPeerId,
            userId,
            userDisplayName,
            watcherPeerId,
            targetProducerId,
            socket,
            transport: null,
            closing: false,
            closePromise: null,
            cleanupPromise: null,
            accessContext: attempt,
            consumers: new Map(),
            pendingConsumerCloseNotifications: new Set(),
            consumerCloseNotificationFailures: new Set(),
            startupMinOutgoingBitrate: 0,
            watchRequestId: options.watchRequestId,
            isGhost: true,
            async createRecvTransport() {
                const transportOptions = await roomContext._allocateWatchResource(this.accessContext, () => (
                    roomContext._transportManager.createWebRtcTransport(ghostPeerId, false, false, true)
                ));
                const peerRecord = roomContext._core.peers.get(ghostPeerId);
                this.transport = peerRecord?.data?.transports?.get(transportOptions.id) || null;
                await roomContext._assertWatchAccess(this.accessContext);
                return {
                    options: {
                        id: transportOptions.id,
                        iceParameters: transportOptions.iceParameters,
                        iceCandidates: transportOptions.iceCandidates,
                        dtlsParameters: transportOptions.dtlsParameters,
                        roomId: roomContext._core.roomId
                    }
                };
            },
            async createConsumer(producer) {
                await roomContext._assertWatchAccess(this.accessContext);
                if (!roomContext._producerMatchesGhostTarget(producer, this)
                    || roomContext._core.producers.get(producer.id) !== producer || producer.closed) {
                    throw watchError('WATCH_TARGET_MISMATCH', 'Companion publication identity changed');
                }
                if (!this.transport) {
                    throw new Error('No transport available for ghost peer');
                }
                
                const assertConsumerAuthority = async () => {
                    await roomContext._assertWatchAccess(this.accessContext);
                    if (roomContext._core.producers.get(producer.id) !== producer || producer.closed
                        || !roomContext._producerMatchesGhostTarget(producer, this)
                        || this.accessContext.ownerPeer.data.producers.get(producer.id) !== producer) {
                        throw watchError('WATCH_TARGET_MISMATCH', 'Consumer publication identity changed');
                    }
                };
                
                let consumer = null;
                let lifecycle = null;
                try {
                    if (!this.accessContext) {
                        throw new Error('Ghost watch session is missing authorization context');
                    }
                    await roomContext._assertWatchAccess(this.accessContext);
                    const ghostPeerObj = roomContext._core.peers.get(ghostPeerId);
                    if (!ghostPeerObj) {
                        throw new Error('Ghost peer record not found');
                    }
                    if (!ghostPeerObj.data?.rtpCapabilities) {
                        throw new Error('Ghost peer RTP capabilities are unavailable');
                    }
                    
                    const realProducerPeer = this.accessContext.ownerPeer;
                    if (realProducerPeer.data.producers.get(producer.id) !== producer) {
                        throw watchError('WATCH_TARGET_MISMATCH', 'Consumer publisher ownership changed');
                    }

                    const producerAppData = requirePeerProducerAppData(realProducerPeer, producer);
                    if (producerAppData.mediaSurfaceType !== 'screen_share'
                        || producerAppData.mediaSurfaceId !== this.targetProducerId) {
                        throw watchError('WATCH_TARGET_MISMATCH', 'Consumer publisher metadata changed');
                    }
                    
                    // For ghost peers, we need to handle consumer creation differently
                    // because they need special client-side handling
                    
                    const transport = this.transport;
                    
                    if (!transport) {
                        throw new Error('No consuming transport found for ghost peer');
                    }

                    const canConsume = roomContext._core.mediasoupRouter.canConsume({
                        producerId: producer.id,
                        rtpCapabilities: ghostPeerObj.data.rtpCapabilities
                    });
                    if (!canConsume) {
                        throw watchError('UNSUPPORTED_CAPABILITY', 'Ghost peer cannot consume the requested media format');
                    }
                    
                    const availableVideoLayers = producer.kind === 'video'
                        ? producerAppData.videoLayerCapabilities
                        : null;
                    if (producer.kind === 'video') {
                        assertExactScreenShareVideoLayers(availableVideoLayers);
                        assertTemporalLayerRtpContract(
                            producer.rtpParameters,
                            'Screen share watch producer RTP parameters'
                        );
                    }
                    const preferredLayers = producer.kind === 'video'
                        ? derivePreferredConsumerLayersFromAvailableLayers(availableVideoLayers)
                        : null;

                    if (producer.kind === 'video' && this.startupMinOutgoingBitrate === 0) {
                        const startupMinOutgoingBitrate = Number(
                            config.mediasoup.webRtcTransportOptions.screenShareStartupMinOutgoingBitrate
                        );
                        if (!Number.isSafeInteger(startupMinOutgoingBitrate) || startupMinOutgoingBitrate < 100000) {
                            throw new Error('Screen share startup minimum outgoing bitrate is invalid');
                        }
                        await transport.setMinOutgoingBitrate(startupMinOutgoingBitrate);
                        await assertConsumerAuthority();
                        this.startupMinOutgoingBitrate = startupMinOutgoingBitrate;
                    }

                    consumer = await roomContext._allocateWatchResource(this.accessContext, () => transport.consume({
                        producerId: producer.id,
                        rtpCapabilities: ghostPeerObj.data.rtpCapabilities,
                        enableRtx: process.env.MEDIASOUP_DISABLE_VIDEO_NACK !== '1',
                        paused: true,
                        ...(preferredLayers ? { preferredLayers } : {})
                    }));
                    await assertConsumerAuthority();
                    if (
                        transport.closed
                        || consumer.closed
                        || producer.closed
                        || roomContext._core.peers.get(ghostPeerId) !== ghostPeerObj
                    ) {
                        throw new Error('Ghost consumer ownership changed during creation');
                    }

                    lifecycle = roomContext._mediaConsumer.registerConsumer({
                        consumer,
                        consumerPeer: ghostPeerObj,
                        producerPeerId: realProducerPeer.id,
                        transportId: transport.id,
                        notificationMode: 'ghost'
                    });

                    roomContext._mediaConsumer._logConsumerEvidence(consumer, 'preferred-layers-applied', {
                        requested: preferredLayers, effective: consumer.preferredLayers ?? null
                    });

                    consumer.on('producerclose', async () => {
                        logger.debug(`Ghost consumer ${consumer.id} producer closed - notifying ghost peer`);

                        try {
                            await roomContext._notifyGhostConsumerClosed(socket, this, consumer);
                            logger.debug(`Notified ghost peer of consumer ${consumer.id} closure`);
                        } catch (err) {
                            logger.warn(`Failed to notify ghost peer of consumer closure: ${err.message}`);
                        }
                    });

                    // Also handle transport close
                    consumer.on('transportclose', () => {
                        logger.debug(`Ghost consumer ${consumer.id} transport closed`);
                    });

                    consumer.on('producerpause', async () => {
                        logger.debug(`Ghost consumer ${consumer.id} producer paused - notifying ghost peer`);
                        try {
                            await sendSocketMessage(socket, JSON.stringify({
                                event: 'ghostConsumerPaused',
                                data: {
                                    roomId: roomContext._core.roomId,
                                    consumerId: consumer.id,
                                    producerId: producer.id,
                                    targetProducerId: this.targetProducerId,
                                    ghostPeerId: this.id
                                }
                            }));
                        } catch (err) {
                            logger.warn(`Failed to notify ghost peer of producer pause: ${err.message}`);
                        }
                    });

                    consumer.on('producerresume', async () => {
                        logger.debug(`Ghost consumer ${consumer.id} producer resumed - notifying ghost peer`);
                        try {
                            await sendSocketMessage(socket, JSON.stringify({
                                event: 'ghostConsumerResumed',
                                data: {
                                    roomId: roomContext._core.roomId,
                                    consumerId: consumer.id,
                                    producerId: producer.id,
                                    targetProducerId: this.targetProducerId,
                                    ghostPeerId: this.id
                                }
                            }));
                        } catch (err) {
                            logger.warn(`Failed to notify ghost peer of producer resume: ${err.message}`);
                        }
                    });

                    consumer.on('layerschange', async (layers) => {
                        const normalizedLayers = {
                            spatialLayer: Number.isInteger(layers?.spatialLayer) ? layers.spatialLayer : null,
                            temporalLayer: Number.isInteger(layers?.temporalLayer) ? layers.temporalLayer : null
                        };

                        try {
                            if (
                                this.startupMinOutgoingBitrate > 0 &&
                                normalizedLayers.spatialLayer === preferredLayers?.spatialLayer &&
                                normalizedLayers.temporalLayer === preferredLayers?.temporalLayer
                            ) {
                                this.startupMinOutgoingBitrate = 0;
                                await transport.setMinOutgoingBitrate(0);
                            }
                            await sendSocketMessage(socket, JSON.stringify({
                                event: 'consumerLayersChanged',
                                data: {
                                    roomId: roomContext._core.roomId,
                                    consumerId: consumer.id,
                                    ...normalizedLayers
                                }
                            }));
                        } catch (err) {
                            logger.warn(`Failed to notify ghost peer of layer change: ${err.message}`);
                        }
                    });

                    await attachConsumerFreezeTraceDiagnostics(consumer, roomContext._core, ghostPeerId);
                    await assertConsumerAuthority('diagnostics');

                    const producerPeerName = realProducerPeer.data.displayName || 'Unknown User';
                    const producerPeerId = realProducerPeer.id;
                    const producerUserId = getPeerUser(producerPeerId)?.id || null;

                    // Send special ghost consumer info to client
                    const normalizedConsumerRtp = normalizeConsumerRtpParametersForPeer(
                        consumer.rtpParameters,
                        ghostPeerObj.data.rtpCapabilities
                    );

                    if (normalizedConsumerRtp.changed) {
                        logger.debug(
                            `Normalized ghost H264 RTP parameters for peer ${ghostPeerId} ` +
                            `[consumerId:${consumer.id}, producerId:${producer.id}, details:${JSON.stringify(normalizedConsumerRtp.details)}]`
                        );
                    }

                    await assertConsumerAuthority();
                    const ghostConsumerDto = assertExactGhostConsumerDTO({
                        roomId: roomContext._core.roomId,
                        consumerId: consumer.id,
                        producerId: producer.id,
                        targetProducerId: this.targetProducerId,
                        ghostPeerId: this.id,
                        peerId: producerPeerId,
                        userId: producerUserId,
                        producerPeerName,
                        kind: consumer.kind,
                        rtpParameters: normalizedConsumerRtp.rtpParameters,
                        type: consumer.type,
                        availableVideoLayers,
                        appData: projectPublicProducerAppData(producerAppData),
                        producerPaused: consumer.producerPaused,
                        consumerPaused: consumer.paused === true
                    });
                    await sendSocketMessage(socket, JSON.stringify({
                        event: 'ghostConsumer',
                        data: ghostConsumerDto
                    }));
                    await assertConsumerAuthority();
                    
                    logger.debug(`Created ghost consumer ${consumer.id} for producer ${producer.id} for ghost peer ${ghostPeerId}`);
                    
                    return consumer;
                } catch (error) {
                    const failures = [error];
                    if (consumer) {
                        try {
                            await roomContext._notifyGhostConsumerClosed(socket, this, consumer);
                        } catch (notificationError) {
                            failures.push(notificationError);
                        }
                        try {
                            if (!consumer.closed) {
                                consumer.close();
                            }
                            lifecycle?.finalize();
                        } catch (cleanupError) {
                            failures.push(cleanupError);
                        }
                    }
                    if (failures.length > 1) {
                        throw new AggregateError(failures, 'Ghost consumer creation and rollback failed', {
                            cause: error
                        });
                    }
                    throw error;
                }
            },
            async applyGhostConsumerLayers(consumerId, expectedLayers, applyPreferredLayers) {
                if (
                    typeof consumerId !== 'string'
                    || consumerId.trim() !== consumerId
                    || consumerId.length === 0
                ) {
                    throw new TypeError('Ghost consumer ID must be canonical');
                }
                requireLayerSelection(expectedLayers);
                if (typeof applyPreferredLayers !== 'function') {
                    throw new TypeError('Ghost consumer layer selection requires a mutation callback');
                }
                if (this.closing) {
                    return { outcome: 'refused', code: CONSUMER_TARGET_GONE_ERROR_CODE };
                }
                const target = roomContext._mediaConsumer.resolveConsumerTarget(this.id, consumerId);
                if (target.outcome === 'refused') return target;
                const { peer: canonicalPeer, consumer } = target;
                const resolveSelectionTarget = () => {
                    if (this.closing) {
                        return { outcome: 'refused', code: CONSUMER_TARGET_GONE_ERROR_CODE };
                    }
                    const currentTarget = roomContext._mediaConsumer.resolveConsumerTarget(this.id, consumerId);
                    if (currentTarget.outcome === 'refused') return currentTarget;
                    if (currentTarget.peer !== canonicalPeer || currentTarget.consumer !== consumer) {
                        return { outcome: 'refused', code: CONSUMER_TARGET_GONE_ERROR_CODE };
                    }
                    return currentTarget;
                };
                const result = await applyPreferredLayers();
                if (result?.outcome === 'refused') return result;
                const currentTarget = resolveSelectionTarget();
                if (currentTarget.outcome === 'refused') return currentTarget;
                return null;
            },
            async close() {
                if (!this.closePromise) {
                    this.closing = true;
                    this.closePromise = this._finishClose();
                }
                return await this.closePromise;
            },
            async _finishClose() {
                const failures = [];
                const consumers = ghostPeerObj?.data?.consumers;
                if (consumers) {
                    for (const consumer of consumers.values()) {
                        try {
                            await roomContext._notifyGhostConsumerClosed(socket, this, consumer);
                        } catch (error) {
                            failures.push(error);
                        }
                        try {
                            consumer.close();
                        } catch (error) {
                            failures.push(error);
                        }
                    }
                }
                while (this.pendingConsumerCloseNotifications.size) {
                    await Promise.allSettled(this.pendingConsumerCloseNotifications);
                }
                for (const error of this.consumerCloseNotificationFailures) {
                    if (!failures.includes(error)) failures.push(error);
                }

                if (this.transport) {
                    try {
                        this.transport.close();
                    } catch (error) {
                        failures.push(error);
                    } finally {
                        this.transport = null;
                    }
                }

                logger.debug(`Ghost peer ${ghostPeerId} closed`);
                if (failures.length > 0) {
                    throw new AggregateError(failures, `Failed to close ghost peer ${ghostPeerId}`);
                }
            }
            };

            attempt.ghostPeer = ghostPeer;
            await this._assertWatchAccess(attempt);

            let activeSocketGhostPeers = this._ghostPeers.get(socket);
            if (!activeSocketGhostPeers) {
                activeSocketGhostPeers = new Map();
                this._ghostPeers.set(socket, activeSocketGhostPeers);
            }
            activeSocketGhostPeers.set(targetProducerId, ghostPeer);
            await this._registerScreenShareWatcher(targetProducerId, ghostPeer, {
                previousSnapshot: replacementLifecycleSnapshot
            });
            await this._assertWatchAccess(attempt);
            logger.debug(`Created ghost peer ${ghostPeerId} for user ${userDisplayName}`);

            return ghostPeer;
        } catch (error) {
            if (this._core.peers.has(ghostPeerId)) attempt.ghostPeerId = ghostPeerId;
            const failures = [error];
            const activeGhostPeer = this._ghostPeers.get(socket)?.get(targetProducerId);
            if (activeGhostPeer?.id === ghostPeerId) {
                try {
                    await this.removeGhostPeerForProducer(socket, targetProducerId, 'watch-setup-failed', {
                        expectedGhostPeerId: ghostPeerId,
                        notifyWatcherUpdate: false,
                        skipLock: true
                    });
                } catch (cleanupError) {
                    failures.push(cleanupError);
                }
            } else if (this._core.peers.has(ghostPeerId)) {
                try {
                    await this._peerManager.closePeer(ghostPeerId);
                } catch (cleanupError) {
                    failures.push(cleanupError);
                }
            }

            if (suppressedReplacementUpdate) {
                const producerToResync = replacementProducerId || targetProducerId;
                if (this._screenShareWatcherRoster.hasProducer(producerToResync)) {
                    const replacementOwnerPeerId = this.getScreenShareOwnerPeerId(producerToResync);
                    const replacementAfterSnapshot = this._screenShareWatcherRoster.getSnapshot(
                        producerToResync,
                        'watch-replace-failed'
                    );
                    try {
                        await this._notifyScreenShareWatcherSnapshot(producerToResync, 'watch-replace-failed', {
                            ownerPeerId: replacementOwnerPeerId,
                            snapshot: replacementAfterSnapshot
                        });
                        await this._notifyScreenShareWatcherLifecycle(
                            replacementLifecycleSnapshot,
                            replacementAfterSnapshot,
                            'watch-replace-failed',
                            replacementOwnerPeerId
                        );
                    } catch (notifyError) {
                        failures.push(notifyError);
                    }
                }
            }

            if (failures.length > 1) {
                throw new AggregateError(failures, 'Ghost peer creation and rollback failed', { cause: error });
            }
            throw error;
        }
    }

    async retireSocketWatches(socket) {
        const reported = new Set([...(this._watchAttemptsBySocket.get(socket)?.values() ?? [])]
            .map(attempt => attempt.cleanupFailure).filter(Boolean));
        const [removal] = await Promise.allSettled([this.removeGhostPeer(socket, 'socket-closed')]);
        this._releaseSocketQuarantine(socket, 'socket-closed');
        if (removal.status === 'rejected' && !onlyReported(removal.reason, reported)) throw removal.reason;
        return removal.value;
    }

    _releaseSocketQuarantine(socket, reason) {
        const attempts = this._watchAttemptsBySocket.get(socket);
        const ghosts = this._ghostPeers.get(socket);
        for (const [requestId, attempt] of attempts ?? []) {
            if (!attempt.cleanupFailure) continue;
            const error = attempt.cleanupFailure;
            const record = Object.freeze({ connectionId: attempt.connectionId, userId: attempt.userId, deviceId: attempt.deviceId,
                targetProducerId: attempt.targetProducerId, requestId, ghostPeerId: attempt.ghostPeerId,
                ghostPeerRetained: this._core.peers.has(attempt.ghostPeerId), reason,
                error: describeWatchFailure(error) });
            this._releasedWatchFailures = [...this._releasedWatchFailures, record].slice(-50);
            attempts.delete(requestId);
            if (ghosts?.get(attempt.targetProducerId)?.accessContext === attempt) ghosts.delete(attempt.targetProducerId);
            logger.debug('Released connection watch quarantine', record);
        }
        if (attempts?.size === 0) this._watchAttemptsBySocket.delete(socket);
        if (ghosts?.size === 0) this._ghostPeers.delete(socket);
    }

    getReleasedWatchFailures() {
        return Object.freeze(this._releasedWatchFailures.map(record => Object.freeze({ ...record, error: Object.freeze({ ...record.error }) })));
    }

    async removeGhostPeer(socket, reason = 'watch-stopped', options = {}) {
        const skipLock = options.skipLock === true;
        if (!skipLock) {
            this._fenceWatchAttempts((attempt) => attempt.socket === socket, reason);
            const pending = Array.from(this._watchAttemptsBySocket.get(socket)?.values() || [])
                .filter((attempt) => !attempt.admitted || attempt.cleanupFailure);
            return this._queueGhostPeerOperation(socket, async () => {
                const results = await Promise.allSettled(pending.map((attempt) => attempt.settled));
                const failures = results.filter((entry, index) => entry.status === 'rejected'
                    && entry.reason?.[WATCH_ATTEMPT_RETIRED] !== pending[index]).map((entry) => entry.reason);
                failures.push(...pending.filter((attempt) => attempt.cleanupFailure).map((attempt) => attempt.cleanupFailure));
                let removed = false;
                try {
                    removed = await this.removeGhostPeer(socket, reason, { ...options, skipLock: true });
                } catch (error) {
                    failures.push(error);
                }
                if (failures.length) throw new AggregateError(failures, 'Socket watch cleanup failed');
                return removed;
            });
        }

        const notifyWatcherUpdate = options.notifyWatcherUpdate !== false;
        const socketGhostPeers = this._ghostPeers.get(socket);
        if (!socketGhostPeers || socketGhostPeers.size === 0) {
            return false;
        }
        const snapshot = Array.from(socketGhostPeers.entries()).map(([producerId, ghostPeer]) => ({
            producerId,
            expectedGhostPeerId: ghostPeer.id
        }));
        const failures = [];
        for (const entry of snapshot) {
            try {
                await this.removeGhostPeerForProducer(socket, entry.producerId, reason, {
                    expectedGhostPeerId: entry.expectedGhostPeerId,
                    notifyWatcherUpdate,
                    skipLock: true
                });
            } catch (error) {
                failures.push(error);
            }
        }
        if (failures.length > 0) {
            throw new AggregateError(failures, 'Failed to remove ghost peers for socket');
        }
        logger.debug(`Removed ${snapshot.length} ghost peer(s) for socket ${socket.id || 'unknown'}`);
        return true;
    }

    async removeGhostPeerForProducer(socket, producerId, reason = 'watch-stopped', options = {}) {
        const skipLock = options.skipLock === true;
        if (!skipLock) {
            const expected = options.expectedGhostPeerId || this._ghostPeers.get(socket)?.get(producerId)?.id;
            this._fenceWatchAttempts((attempt) => attempt.socket === socket
                && attempt.targetProducerId === producerId
                && (!expected || attempt.ghostPeerId === expected), reason === 'producer-closed' ? 'target-unavailable' : reason);
            if (!expected) return false;
            return this._queueGhostPeerOperation(socket, () =>
                this.removeGhostPeerForProducer(socket, producerId, reason, { ...options, expectedGhostPeerId: expected, skipLock: true })
            );
        }

        const notifyWatcherUpdate = options.notifyWatcherUpdate !== false;
        const socketGhostPeers = this._ghostPeers.get(socket);
        const ghostPeer = socketGhostPeers?.get(producerId) || null;
        if (!ghostPeer) {
            return false;
        }

        const expectedGhostPeerId = typeof options.expectedGhostPeerId === 'string'
            ? options.expectedGhostPeerId
            : '';
        if (expectedGhostPeerId && ghostPeer.id !== expectedGhostPeerId) {
            logger.debug(
                `Skipped stale ghost peer removal for producer ${producerId}: expected ${expectedGhostPeerId}, active ${ghostPeer.id}`
            );
            return false;
        }
        if (ghostPeer.cleanupPromise) return await ghostPeer.cleanupPromise;
        ghostPeer.closing = true;
        const attempt = ghostPeer.accessContext;
        if (attempt.admitted && !attempt.fence) attempt.fence = reason;
        ghostPeer.cleanupPromise = this._finishRemoveGhostPeer(socket, producerId, ghostPeer, reason, notifyWatcherUpdate);
        return await ghostPeer.cleanupPromise;
    }

    async _finishRemoveGhostPeer(socket, producerId, ghostPeer, reason, notifyWatcherUpdate) {
        const socketGhostPeers = this._ghostPeers.get(socket);

        const failures = [];
        const notifications = await Promise.allSettled(Array.from(
            this._core.peers.get(ghostPeer.id)?.data?.consumers?.values() || []
        ).map((consumer) => this._notifyGhostConsumerClosed(socket, ghostPeer, consumer)));
        failures.push(...notifications.filter((entry) => entry.status === 'rejected').map((entry) => entry.reason));
        try {
            await this._unregisterScreenShareWatcherByGhostPeer(ghostPeer, reason, {
                notify: notifyWatcherUpdate
            });
        } catch (error) {
            failures.push(error);
        }
        try {
            await ghostPeer.close();
        } catch (error) {
            failures.push(error);
        }
        try {
            if (this._core.peers.has(ghostPeer.id)) {
                await this._peerManager.closePeer(ghostPeer.id);
            }
        } catch (error) {
            failures.push(error);
        }

        if (!this._core.peers.has(ghostPeer.id)) {
            if (socketGhostPeers?.get(producerId) === ghostPeer) {
                socketGhostPeers.delete(producerId);
            }
            if (socketGhostPeers?.size === 0 && this._ghostPeers.get(socket) === socketGhostPeers) {
                this._ghostPeers.delete(socket);
            }
        }

        logger.debug(`Removed ghost peer ${ghostPeer.id} for user ${ghostPeer.userDisplayName}`);
        if (failures.length > 0) {
            ghostPeer.accessContext.cleanupFailure = new AggregateError(failures, `Failed to remove ghost peer ${ghostPeer.id}`);
            throw ghostPeer.accessContext.cleanupFailure;
        }
        const attempts = this._watchAttemptsBySocket.get(socket);
        if (attempts?.get(ghostPeer.watchRequestId) === ghostPeer.accessContext
            && ghostPeer.accessContext.admitted) {
            attempts.delete(ghostPeer.watchRequestId);
            if (!attempts.size) this._watchAttemptsBySocket.delete(socket);
        }
        return true;
    }

    getScreenShareProducers() {
        const screenProducers = [];
        for (const producer of this._core.producers.values()) {
            // Include both video and audio producers for screen shares
            if (producer.appData?.share === true) {
                screenProducers.push(producer);
            }
        }
        return screenProducers;
    }

    getScreenShareProducersForWatcher(targetProducerId) {
        const targetProducer = this._core.producers.get(targetProducerId);
        if (!targetProducer || targetProducer.appData?.share !== true || targetProducer.kind !== 'video') {
            return [];
        }

        const producers = [targetProducer];
        const targetPeerId = targetProducer.appData?.peerId;

        if (!targetPeerId) {
            return producers;
        }

        for (const producer of this._core.producers.values()) {
            if (producer.id === targetProducer.id) {
                continue;
            }

            if (producer.appData?.share === true && producer.kind === 'audio' && producer.appData?.peerId === targetPeerId
                && producer.appData.mediaSurfaceType === targetProducer.appData.mediaSurfaceType
                && producer.appData.mediaSurfaceId === targetProducer.appData.mediaSurfaceId) {
                producers.push(producer);
            }
        }

        return producers;
    }

    _producerMatchesGhostTarget(producer, ghostPeer) {
        if (!producer || producer.appData?.share !== true || !ghostPeer?.targetProducerId) {
            return false;
        }

        if (producer.id === ghostPeer.targetProducerId) {
            return true;
        }

        const targetProducer = this._core.producers.get(ghostPeer.targetProducerId);
        if (!targetProducer || targetProducer.appData?.share !== true || targetProducer.kind !== 'video') {
            return false;
        }

        const targetPeerId = targetProducer.appData?.peerId;
        return producer.kind === 'audio' && !!targetPeerId && producer.appData?.peerId === targetPeerId
            && producer.appData.mediaSurfaceType === targetProducer.appData.mediaSurfaceType
            && producer.appData.mediaSurfaceId === targetProducer.appData.mediaSurfaceId;
    }

    // Notify ghost peers when new screen share producer is created
    async notifyGhostPeersOfNewScreenShare(producer) {
        if (producer.appData?.share !== true) {
            return; // Not a screen share
        }

        logger.debug(`Notifying ${this.getGhostPeerCount()} ghost peers of new screen share`);

        // Queue per-socket so we never consume against a ghost peer that a
        // concurrent queued create/remove operation is mutating; re-fetch the
        // socket's map inside the queued callback to observe post-queue state.
        const sockets = Array.from(this._ghostPeers.keys());
        await Promise.all(sockets.map((socket) => this._queueGhostPeerOperation(socket, async () => {
            const innerMap = this._ghostPeers.get(socket);
            if (!innerMap) {
                return;
            }
            for (const ghostPeer of innerMap.values()) {
                if (!this._producerMatchesGhostTarget(producer, ghostPeer)) {
                    continue;
                }
                try {
                    await ghostPeer.createConsumer(producer);
                } catch (error) {
                    logger.error(`Failed to create consumer for ghost peer ${ghostPeer.id}:`, error);
                }
            }
        })));
    }

    async close() {
        this.fenceRoomAdmission();
        const failures = [];
        const ghostPeerSockets = Array.from(new Set([...this._ghostPeers.keys(), ...this._watchAttemptsBySocket.keys()]));
        const ghostResults = await Promise.allSettled(ghostPeerSockets.map((socket) => (
            this.removeGhostPeer(socket, 'room-closing')
        )));
        failures.push(...ghostResults
            .filter((entry) => entry.status === 'rejected')
            .map((entry) => entry.reason));
        while (this._screenShareProducerCloseTasks.size > 0) {
            const closeResults = await Promise.allSettled(Array.from(this._screenShareProducerCloseTasks.values()));
            failures.push(...closeResults
                .filter((entry) => entry.status === 'rejected')
                .map((entry) => entry.reason));
        }
        while (this._screenShareLifecycleQueueByProducerId.size > 0 || this._ghostPeerOpQueueBySocket.size > 0
            || this._ghostConsumerResumePromisesById.size > 0) {
            await Promise.allSettled([
                ...this._screenShareLifecycleQueueByProducerId.values(),
                ...Array.from(this._ghostPeerOpQueueBySocket.values(), (queue) => queue.tail),
                ...this._ghostConsumerResumePromisesById.values()
            ]);
        }
        for (const producerId of Array.from(this._core.producers.keys())) {
            this._screenShareWatcherRoster.clearProducer(producerId);
            this._screenShareOwnerByProducerId.delete(producerId);
        }
        this._screenShareOwnerByProducerId.clear();
        this._screenShareLifecycleSequenceByProducerId.clear();
        if (failures.length > 0) {
            throw new AggregateError(failures, 'Failed to close screen share watch manager');
        }
    }
}

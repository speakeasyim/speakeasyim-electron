import { workerLossLogLevel } from '../../client-v2/shared/preconditionErrorCodes.js';
import { isUnverifiedUserRootChangeError } from './errors.js';
import {
    RESPONSE_EVENTS,
    ROOM_DELIVERY_GAP_POLL_INTERVAL_MS,
    requireSafeInteger,
    requireString
} from './contracts.js';

export class DeliveryGapMonitor {
    constructor({
        logger,
        diagnosticsRecorder,
        getIdentity,
        getDeviceIdentityManager,
        getLatestSequence,
        getLatestSequenceEntries,
        requestReadOnly,
        replayDeliveredRoomEvents,
        captureSessionLease,
        assertSessionLease
    } = {}) {
        for (const [name, value] of Object.entries({
            getIdentity,
            getDeviceIdentityManager,
            getLatestSequence,
            getLatestSequenceEntries,
            requestReadOnly,
            replayDeliveredRoomEvents,
            captureSessionLease,
            assertSessionLease
        })) {
            if (typeof value !== 'function') {
                throw new Error(`[DeliveryGapMonitor] ${name} is required`);
            }
        }
        if (!logger?.client) {
            throw new Error('[DeliveryGapMonitor] logger.client is required');
        }
        if (!diagnosticsRecorder) {
            throw new Error('[DeliveryGapMonitor] diagnosticsRecorder is required');
        }
        this.logger = logger;
        this._diagnosticsRecorder = diagnosticsRecorder;
        this._getIdentity = getIdentity;
        this._getDeviceIdentityManager = getDeviceIdentityManager;
        this._getLatestSequence = getLatestSequence;
        this._getLatestSequenceEntries = getLatestSequenceEntries;
        this._requestReadOnly = requestReadOnly;
        this._replayDeliveredRoomEvents = replayDeliveredRoomEvents;
        this._captureSessionLease = captureSessionLease;
        this._assertSessionLease = assertSessionLease;
        this._deliveryGapPollIntervalId = null;
        this._deliveryGapPollInFlight = false;
        this._deliveryGapSuspectByRoomId = new Map();
    }

    start() {
        if (this._deliveryGapPollIntervalId !== null) {
            return;
        }
        this._deliveryGapPollIntervalId = setInterval(() => {
            if (this._deliveryGapPollInFlight) {
                return;
            }
            this._deliveryGapPollInFlight = true;
            this._runPollTick()
                .catch((error) => {
                    this.logger.client.debug('[ConversationCryptoManager] delivery-gap poll tick failed', {
                        error: error?.message || String(error)
                    });
                })
                .finally(() => {
                    this._deliveryGapPollInFlight = false;
                });
        }, ROOM_DELIVERY_GAP_POLL_INTERVAL_MS);
        if (typeof this._deliveryGapPollIntervalId?.unref === 'function') {
            this._deliveryGapPollIntervalId.unref();
        }
    }

    stop() {
        if (this._deliveryGapPollIntervalId !== null) {
            clearInterval(this._deliveryGapPollIntervalId);
            this._deliveryGapPollIntervalId = null;
        }
        this._deliveryGapPollInFlight = false;
        this._deliveryGapSuspectByRoomId.clear();
    }

    async _runPollTick() {
        const lease = this._captureSessionLease();
        await this._pollRoomDeliveryGaps(lease);
    }

    clearSessionState() {
        this._deliveryGapPollInFlight = false;
        this._deliveryGapSuspectByRoomId.clear();
    }

    retireRoomStateForRuntimeReset({ roomId }) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        this._deliveryGapSuspectByRoomId.delete(normalizedRoomId);
    }

    recordPushGap({ roomId, localAfterReplay, event }) {
        if (localAfterReplay >= event.groupSequence - 1) {
            return;
        }
        this.logger.client.debug('[DeliveryGapMonitor] push gap remains after replay', {
            roomId,
            localSequence: localAfterReplay,
            serverSequence: event.groupSequence,
            epoch: event.epoch
        });
        this._diagnosticsRecorder.recordDeliveryGapDetected({
            roomId,
            localSequence: localAfterReplay,
            serverSequence: event.groupSequence,
            epoch: event.epoch
        });
    }

    async _fetchRoomGroupSequenceHighWaterMark(roomId, scope) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const normalizedScope = scope || this._getIdentity().scope;
        const data = await this._requestReadOnly('e2eeGetRoomGroupSequenceHighWaterMark', {
            serverProfileId: requireString(normalizedScope.serverProfileId, 'scope.serverProfileId'),
            roomId: normalizedRoomId,
            requesterDeviceId: requireString(normalizedScope.deviceId, 'scope.deviceId')
        }, RESPONSE_EVENTS.roomGroupSequenceHighWaterMark);
        if (
            data.serverProfileId !== normalizedScope.serverProfileId ||
            data.roomId !== normalizedRoomId ||
            data.requesterDeviceId !== normalizedScope.deviceId
        ) {
            throw new Error('[ConversationCryptoManager] room group sequence high-water-mark response does not match request');
        }
        requireSafeInteger(data.epoch, 'room group sequence high-water-mark epoch');
        requireSafeInteger(data.latestSequence, 'room group sequence high-water-mark latestSequence');
        return data;
    }

    async _pollRoomDeliveryGaps(lease) {
        const roomSequences = this._getLatestSequenceEntries();
        if (roomSequences.length === 0) {
            return;
        }
        const identityManager = this._getDeviceIdentityManager();
        if (
            !identityManager ||
            typeof identityManager.getDiagnostics !== 'function' ||
            identityManager.getDiagnostics().status !== 'ready'
        ) {
            this.logger.client.debug('[ConversationCryptoManager] delivery-gap poll skipped because device identity is not ready');
            return;
        }
        const { scope } = this._getIdentity();
        for (const [roomId] of roomSequences) {
            const roomLease = this._captureSessionLease(roomId);
            let data;
            try {
                data = await this._fetchRoomGroupSequenceHighWaterMark(roomId, scope);
            } catch (error) {
                this.logger.client.debug('[ConversationCryptoManager] delivery-gap high-water-mark read failed', {
                    roomId,
                    error: error?.message || String(error)
                });
                continue;
            }
            this._assertSessionLease(lease, 'after delivery-gap high-water-mark read');
            this._assertSessionLease(roomLease, 'after room delivery-gap high-water-mark read');
            const serverSequence = data.latestSequence;
            const localNow = Number(this._getLatestSequence(roomId) || 0);
            if (serverSequence <= localNow) {
                this._deliveryGapSuspectByRoomId.delete(roomId);
                continue;
            }
            const suspect = this._deliveryGapSuspectByRoomId.get(roomId);
            if (!suspect || localNow >= suspect.serverSequence) {
                this._deliveryGapSuspectByRoomId.set(roomId, {
                    serverSequence,
                    epoch: data.epoch,
                    replayedThroughSequence: 0
                });
                continue;
            }
            if (suspect.replayedThroughSequence >= serverSequence) {
                continue;
            }
            try {
                const replay = await this._replayDeliveredRoomEvents(roomId, {
                    reason: 'delivery-gap-poll-recovery',
                    publish: true
                });
                if (replay.outcome === 'cancelled') {
                    continue;
                }
                if (replay.outcome === 'refused') {
                    this._deliveryGapSuspectByRoomId.delete(roomId);
                    continue;
                }
                suspect.replayedThroughSequence = serverSequence;
            } catch (error) {
                this._assertSessionLease(lease, 'after failed delivery-gap replay recovery', error);
                this._assertSessionLease(roomLease, 'after failed room delivery-gap replay recovery', error);
                const logReplayFailure = this.logger.client[isUnverifiedUserRootChangeError(error) ? 'debug' : workerLossLogLevel(error)];
                logReplayFailure.call(this.logger.client, '[ConversationCryptoManager] delivery-gap replay recovery failed', {
                    roomId,
                    error: error?.message || String(error)
                });
            }
            this._assertSessionLease(lease, 'after delivery-gap replay recovery');
            this._assertSessionLease(roomLease, 'after room delivery-gap replay recovery');
            const localAfterReplay = Number(this._getLatestSequence(roomId) || 0);
            if (localAfterReplay >= suspect.serverSequence) {
                this._deliveryGapSuspectByRoomId.delete(roomId);
                continue;
            }
            this.logger.client.debug('[DeliveryGapMonitor] delivery gap remains after poll replay', {
                roomId,
                localSequence: localAfterReplay,
                serverSequence: suspect.serverSequence,
                epoch: suspect.epoch
            });
            this._diagnosticsRecorder.recordDeliveryGapDetected({
                roomId,
                localSequence: localAfterReplay,
                serverSequence: suspect.serverSequence,
                epoch: suspect.epoch
            });
        }
        this._diagnosticsRecorder.recordDeliveryGapPoll({ roomCount: roomSequences.length });
    }
}

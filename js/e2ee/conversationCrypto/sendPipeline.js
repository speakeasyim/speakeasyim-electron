import { NON_COMMIT_PROOF_REFUSAL_CODES, MESSAGE_HIDE_EVENT_TYPE } from '../../../shared/e2eeDeliveryContract.mjs';
import {
    APPLICATION_AUTHENTICATED_DATA_FIELDS,
    MLS_SENDER_GENERATION_BUDGET_REACHED,
    APPLICATION_EVENT_KIND,
    APPLICATION_EVENT_PLAINTEXT_VERSION,
    RESPONSE_EVENTS,
    canonicalBase64UrlJson,
    canonicalJson,
    requireSafeInteger,
    requireString
} from './contracts.js';
import { normalizeStoredEvent, normalizeApplicationEventSequenceReservation } from './normalizers.js';
import {
    isTerminalRoomMlsLocalReadError,
    roomMlsLocalStateLostFrom
} from './errors.js';
import { finiteRoundedMs, operationDuration } from './diagnostics.js';
import { inspectChatDtoStructure } from '../../../shared/chatDtoContract.mjs';

export const SEQUENCE_RESERVATION_REPLY_DEADLINE_MS = 10_000;
export const SEQUENCE_RESERVATION_REPLY_DEADLINE_CODE = 'E2EE_SEQUENCE_RESERVATION_REPLY_DEADLINE';
export const ROOM_AUTHORITY_SEND_WAIT_MS = 10_000;
export const ROOM_AUTHORITY_SEND_WAIT_CODE = 'E2EE_ROOM_AUTHORITY_SEND_WAITING';

const TARGET_EVENT_TYPES = new Set([
    'message.edit',
    'message.delete',
    MESSAGE_HIDE_EVENT_TYPE,
    'reaction.add',
    'reaction.remove',
    'poll.vote',
    'attachment.add',
    'attachment.delete'
]);
const ATTACHMENT_EVENT_TYPES = new Set(['attachment.add', 'attachment.delete']);
const COMMIT_INDETERMINATE_CODES = new Set(['CLIENT_V2_SOCKET_CONNECTION_STALE', 'SOCKET_SEND_UNAVAILABLE', 'E2EE_COMMIT_ACK_UNCONFIRMED']);
const PROVEN_UNCOMMITTED_COMMIT_CODE = 'E2EE_APP_EVENT_RESERVATION_EXPIRED';

function markDeliveryTrace(trace, fieldName) {
    if (!trace || typeof trace !== 'object' || Array.isArray(trace)) {
        return;
    }
    trace[fieldName] = Date.now();
}

export class ConversationSendPipeline {
    constructor({
        logger,
        diagnosticsRecorder,
        request,
        roomContextResolver,
        getMLSGroupManager,
        rememberEvent,
        currentUser,
        captureSessionLease,
        assertSessionLease,
        readSenderCustody,
        persistSenderCustody,
        replaceSenderCustody,
        readSenderCustodyProvenUncommitted,
        recordSenderCustodyProvenUncommitted,
        socketGateway,
        wakeRoomOutbox
    } = {}) {
        for (const [name, value] of Object.entries({
            request,
            wakeRoomOutbox,
            getMLSGroupManager,
            rememberEvent,
            currentUser,
            readSenderCustody,
            persistSenderCustody,
            replaceSenderCustody,
            readSenderCustodyProvenUncommitted,
            recordSenderCustodyProvenUncommitted,
        })) {
            if (typeof value !== 'function') {
                throw new Error(`[ConversationSendPipeline] ${name} is required`);
            }
        }
        if (!logger?.client) {
            throw new Error('[ConversationSendPipeline] logger.client is required');
        }
        if (!diagnosticsRecorder) {
            throw new Error('[ConversationSendPipeline] diagnosticsRecorder is required');
        }
        if (!roomContextResolver || typeof roomContextResolver.resolveSend !== 'function') {
            throw new Error('[ConversationSendPipeline] roomContextResolver is required');
        }
        if (
            !socketGateway
            || typeof socketGateway.getState !== 'function'
            || typeof socketGateway.subscribe !== 'function'
        ) {
            throw new Error('[ConversationSendPipeline] socketGateway state subscription is required');
        }
        this.logger = logger;
        this._diagnosticsRecorder = diagnosticsRecorder;
        this._request = request;
        this._roomContextResolver = roomContextResolver;
        this._getMLSGroupManager = getMLSGroupManager;
        this._rememberEvent = rememberEvent;
        this._currentUser = currentUser;
        this._readSenderCustody = readSenderCustody;
        this._persistSenderCustody = persistSenderCustody;
        this._replaceSenderCustody = replaceSenderCustody;
        this._readSenderCustodyProvenUncommitted = readSenderCustodyProvenUncommitted;
        this._recordSenderCustodyProvenUncommitted = recordSenderCustodyProvenUncommitted;
        this._captureSessionLease = typeof captureSessionLease === 'function'
            ? captureSessionLease
            : () => Object.freeze({ generation: 1 });
        this._assertSessionLease = typeof assertSessionLease === 'function'
            ? assertSessionLease
            : () => {};
        this._socketGateway = socketGateway;
        this._wakeRoomOutbox = wakeRoomOutbox;
        this._roomSendChains = new Map();
    }

    _logSendEvidence(stage, detail) {
        this.logger.client.debug('[ConversationSendPipeline] send evidence', {
            version: 1, stage, atMs: Date.now(), ...detail
        });
    }

    clear() {
        // Active chains remain authoritative until their raw operation settles.
        // Session leases invalidate their effects; clearing this map would let
        // a retry overlap work that still owns the room queue.
    }

    enqueue(roomId, operation) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        if (typeof operation !== 'function') {
            throw new Error('[ConversationCryptoManager] room send operation must be a function');
        }
        const sessionLease = this._captureSessionLease(normalizedRoomId);
        const previous = this._roomSendChains.get(normalizedRoomId) || Promise.resolve();
        const queued = previous.catch(() => undefined).then(() => {
            this._assertSessionLease(sessionLease, 'queued room operation start');
            return operation();
        });
        this._roomSendChains.set(normalizedRoomId, queued);
        queued.finally(() => {
            if (this._roomSendChains.get(normalizedRoomId) === queued) {
                this._roomSendChains.delete(normalizedRoomId);
            }
        }).catch(() => {});
        return queued;
    }

    _aad({
        base,
        roomId,
        group,
        scope,
        groupSequence,
        clientEventId,
        createdAt,
        visibleEventType,
        visibleTargetEventId,
        visibleTargetAttachmentId
    }) {
        return Object.freeze({
            protocol: base.protocol,
            serverProfileId: base.serverProfileId,
            roomId,
            mlsGroupId: group.mlsGroupId,
            groupSequence,
            epoch: requireSafeInteger(group.epoch, 'group.epoch'),
            eventKind: APPLICATION_EVENT_KIND,
            visibleEventType: requireString(visibleEventType, 'visibleEventType'),
            visibleTargetEventId,
            visibleTargetAttachmentId,
            senderUserId: requireString(scope.userId, 'scope.userId'),
            senderDeviceId: requireString(scope.deviceId, 'scope.deviceId'),
            clientEventId,
            createdAt
        });
    }

    async _raceRoomAuthority(roomId, stage, task, assertCurrent) {
        const pending = Promise.resolve(task);
        let timer = null;
        const waiting = Symbol('room-authority-waiting');
        const deadline = new Promise(resolve => {
            timer = setTimeout(() => resolve(waiting), ROOM_AUTHORITY_SEND_WAIT_MS);
        });
        let result;
        try {
            result = await Promise.race([pending, deadline]);
        } finally {
            clearTimeout(timer);
        }
        if (result !== waiting) return result;
        assertCurrent();
        this._logSendEvidence('room-authority-waiting', { roomId, authorityStage: stage, waitMs: ROOM_AUTHORITY_SEND_WAIT_MS });
        pending.then(() => this._wakeRoomOutbox(roomId), error => {
            this._logSendEvidence('room-authority-wait-rejected', { roomId, authorityStage: stage, errorCode: error?.code ?? null });
            if (error?.code === undefined) this._diagnosticsRecorder.recordError(error);
        });
        return Object.freeze({ outcome: 'refused', code: ROOM_AUTHORITY_SEND_WAIT_CODE });
    }

    awaitRoomAuthority(roomId, stage, task, { sessionLease, connectionLease }) {
        return this._raceRoomAuthority(roomId, stage, task, () => {
            this._assertSessionLease(sessionLease, `prepare after ${stage} wait`);
            this._socketGateway.assertConnectionLease(connectionLease, `prepare after ${stage} wait`);
        });
    }

    awaitOutboxRoomReadiness(roomId, task, sessionLease) {
        return this._raceRoomAuthority(roomId, 'outbox-readiness', task,
            () => this._assertSessionLease(sessionLease, 'outbox readiness after room wait'));
    }

    async prepare(
        roomId,
        visibleEventType,
        payload,
        clientEventId,
        operationAttemptTiming = null,
        deliveryTrace = null,
        options = {}
    ) {
        requireString(clientEventId, 'clientEventId');
        const payloadInspection = inspectChatDtoStructure(payload);
        if (!payloadInspection.accepted) {
            const error = new Error('[ConversationCryptoManager] application payload exceeds structural contract');
            error.code = 'E2EE_APPLICATION_PAYLOAD_STRUCTURE_INVALID';
            error.context = {
                visibleEventType: String(visibleEventType || ''),
                reason: payloadInspection.reason,
                path: payloadInspection.violation?.path ?? payloadInspection.forbiddenAliases[0] ?? null
            };
            this._diagnosticsRecorder.recordError(error);
            throw error;
        }
        markDeliveryTrace(deliveryTrace, 'mlsPrepareStartedAtMs');
        const reason = `encrypted-room-send:${visibleEventType}`;
        const sessionLease = options.sessionLease || this._captureSessionLease(roomId);
        const connectionLease = options.requestOptions?.connectionLease
            ?? this._socketGateway.captureConnectionLease(this._socketGateway.getState().connectionGeneration);
        this._socketGateway.assertConnectionLease(connectionLease, 'prepare before room context');
        this._assertSessionLease(sessionLease, 'prepare before room context');
        let contextResult = await this.awaitRoomAuthority(roomId, 'room-context', this._roomContextResolver.resolveSend(roomId, reason, deliveryTrace, { connectionLease }), { sessionLease, connectionLease });
        if (contextResult.outcome === 'refused') return contextResult;
        let context = contextResult.value;
        this._assertSessionLease(sessionLease, 'prepare after room context');
        this._socketGateway.assertConnectionLease(connectionLease, 'prepare after room context');
        const createdAt = new Date().toISOString();
        markDeliveryTrace(deliveryTrace, 'sequenceReservationStartedAtMs');
        let reservationData;
        while (true) {
            try {
                reservationData = await this._request('e2eeReserveEncryptedRoomEventSequence', {
                    ...context.base,
                    roomId: context.roomId,
                    mlsGroupId: context.group.mlsGroupId,
                    senderDeviceId: context.scope.deviceId,
                    clientEventId
                }, RESPONSE_EVENTS.sequenceReserved, {
                    ...options.requestOptions,
                    connectionLease,
                    timeoutMs: SEQUENCE_RESERVATION_REPLY_DEADLINE_MS
                });
                break;
            } catch (error) {
                if (error?.code !== SEQUENCE_RESERVATION_REPLY_DEADLINE_CODE) throw error;
                this._assertSessionLease(sessionLease, 'prepare after sequence reservation deadline');
                this._socketGateway.assertConnectionLease(connectionLease, 'prepare after sequence reservation deadline');
                this._logSendEvidence('reservation-reasked', { roomId: context.roomId, clientEventId, deadlineMs: SEQUENCE_RESERVATION_REPLY_DEADLINE_MS });
            }
        }
        this._assertSessionLease(sessionLease, 'prepare after sequence reservation');
        markDeliveryTrace(deliveryTrace, 'sequenceReservationFinishedAtMs');
        const reservation = normalizeApplicationEventSequenceReservation(reservationData, {
            serverProfileId: context.base.serverProfileId,
            roomId: context.roomId,
            mlsGroupId: context.group.mlsGroupId,
            senderDeviceId: context.scope.deviceId,
            clientEventId
        });
        if (reservation.epoch !== context.group.epoch) {
            const catchUp = await this.awaitRoomAuthority(context.roomId, 'reserved-epoch-catch-up', context.mlsGroupManager.catchUpRoomConversationMls(context.roomId, {
                reason: `encrypted-room-send-reserved-epoch:${visibleEventType}`,
                connectionLease
            }), { sessionLease, connectionLease });
            if (catchUp.outcome === 'refused') return catchUp;
            this._assertSessionLease(sessionLease, 'prepare after reserved epoch catch-up');
            contextResult = await this.awaitRoomAuthority(roomId, 'reserved-epoch-room-context', this._roomContextResolver.resolveSend(roomId, reason, deliveryTrace, { connectionLease }), { sessionLease, connectionLease });
            if (contextResult.outcome === 'refused') return contextResult;
            context = contextResult.value;
            this._assertSessionLease(sessionLease, 'prepare after reserved epoch room context');
        }
        const groupSequence = reservation.groupSequence;
        const reservedGroup = {
            ...context.group,
            mlsGroupId: reservation.mlsGroupId,
            epoch: reservation.epoch
        };
        const aad = this._aad({
            ...context,
            group: reservedGroup,
            groupSequence,
            clientEventId,
            createdAt,
            visibleEventType,
            visibleTargetEventId: options.visibleTargetEventId ?? null,
            visibleTargetAttachmentId: options.visibleTargetAttachmentId ?? null,
        });
        this._socketGateway.assertConnectionLease(connectionLease, 'prepare before MLS encryption');
        const sendEvidence = {
            roomId: context.roomId,
            mlsGroupId: reservation.mlsGroupId,
            senderDeviceId: context.scope.deviceId,
            clientEventId,
            attempt: operationAttemptTiming?.attempt ?? null,
            epoch: reservation.epoch,
            groupSequence,
            sessionGeneration: sessionLease.generation,
            roomGeneration: sessionLease.roomGeneration ?? null
        };
        if (options.sendEvidence) Object.assign(options.sendEvidence, sendEvidence);
        this._logSendEvidence('reserved', { ...sendEvidence });
        const plaintextJson = canonicalJson({
            version: APPLICATION_EVENT_PLAINTEXT_VERSION,
            visibleEventType,
            payload
        }, ['version', 'visibleEventType', 'payload']);
        markDeliveryTrace(deliveryTrace, 'mlsPrepareFinishedAtMs');
        if (operationAttemptTiming) {
            operationAttemptTiming.encryptEnqueuedAtMs = Date.now();
            operationAttemptTiming.encryptStartedAtMs = operationAttemptTiming.encryptEnqueuedAtMs;
        }
        markDeliveryTrace(deliveryTrace, 'mlsEncryptStartedAtMs');
        let encrypted = null;
        try {
            encrypted = await context.worker.encryptApplicationEvent({
                deviceId: context.scope.deviceId,
                roomId: context.roomId,
                mlsGroupId: reservation.mlsGroupId,
                plaintextJson,
                aad,
                identityAuthority: reservation.replayPreparedContext.identityAuthority
            }, {
                priority: options.workerPriority === 'normal' ? 'normal' : 'high'
            });
            this._assertSessionLease(sessionLease, 'prepare after MLS encryption');
            this._socketGateway.assertConnectionLease(connectionLease, 'prepare after MLS encryption');
        } catch (error) {
            this._logSendEvidence('attempt-failed', {
                ...sendEvidence, boundary: 'encryption', errorCode: error?.code ?? null,
                commitOutcome: 'not-attempted'
            });
            if (error?.code === MLS_SENDER_GENERATION_BUDGET_REACHED && options.senderRotationAttempted !== true) {
                const rotated = await this.awaitRoomAuthority(context.roomId, 'sender-rotation', context.mlsGroupManager.rotateRoomConversationEpoch(context.roomId, { observedEpoch: reservation.epoch, connectionLease }), { sessionLease, connectionLease });
                if (rotated.outcome === 'refused') return rotated;
                this._assertSessionLease(sessionLease, 'prepare after sender rotation', error);
                return await this.prepare(roomId, visibleEventType, payload, clientEventId, operationAttemptTiming, deliveryTrace, { ...options, senderRotationAttempted: true });
            }
            if (context.sendContextSource === 'cache' && isTerminalRoomMlsLocalReadError(error)) {
                throw roomMlsLocalStateLostFrom(error, {
                    roomId: context.roomId,
                    mlsGroupId: reservation.mlsGroupId,
                    reason: `cached-send-context:${visibleEventType}`
                });
            }
            throw error;
        }
        if (operationAttemptTiming) {
            operationAttemptTiming.encryptFinishedAtMs = Date.now();
        }
        markDeliveryTrace(deliveryTrace, 'mlsEncryptFinishedAtMs');
        const aadEpoch = requireSafeInteger(aad.epoch, 'aad.epoch');
        const encryptedEpoch = requireSafeInteger(encrypted.epoch, 'encrypted.epoch');
        this._diagnosticsRecorder.recordPreparedApplicationEvent({
            roomId: context.roomId,
            mlsGroupId: reservation.mlsGroupId,
            visibleEventType,
            groupSequence,
            aadEpoch,
            encryptedEpoch
        });
        if (encryptedEpoch !== aadEpoch) {
            const error = new Error('[ConversationCryptoManager] encrypted application event epoch must match AAD epoch');
            error.code = 'E2EE_CONVERSATION_ENCRYPTED_EPOCH_MISMATCH';
            error.context = {
                roomId: context.roomId,
                mlsGroupId: context.group.mlsGroupId,
                visibleEventType,
                groupSequence,
                aadEpoch,
                encryptedEpoch
            };
            this._diagnosticsRecorder.recordError(error);
            this._logSendEvidence('attempt-failed', {
                ...sendEvidence, boundary: 'encrypted-epoch', errorCode: error.code,
                commitOutcome: 'not-attempted'
            });
            throw error;
        }
        if (encrypted.senderRotationDue === true) context.mlsGroupManager.requestRoomEpochRotation(context.roomId, { observedEpoch: encryptedEpoch, connectionLease });
        this._logSendEvidence('prepared', sendEvidence);
        return {
            ...context,
            reservationId: reservation.reservationId,
            groupSequence,
            epoch: reservation.epoch,
            clientEventId,
            createdAt,
            aad,
            authenticatedData: canonicalBase64UrlJson(aad, APPLICATION_AUTHENTICATED_DATA_FIELDS),
            replayPreparedContext: reservation.replayPreparedContext,
            sessionLease,
            mlsMessage: requireString(encrypted.mlsMessage, 'encrypted.mlsMessage')
        };
    }

    recordOperationApplicationTiming(timing) {
        if (!timing || typeof timing !== 'object') {
            return null;
        }
        const entry = this._diagnosticsRecorder.recordOperationApplicationTiming(timing);
        this._logMessageTiming(timing, entry);
        return entry;
    }

    _logMessageTiming(timing, entry) {
        if (!entry || entry.operationType !== 'message.create') {
            return;
        }
        const actorRole = entry.actorRole === 'receiver' ? 'receiver' : 'sender';
        const totalMs = actorRole === 'receiver'
            ? entry.durationsMs.inboundHandleTotal
            : operationDuration(timing.queuedAtMs, timing.localPublishFinishedAtMs || timing.operationFinishedAtMs);
        const serverTiming = timing.serverTimingDiagnostics && typeof timing.serverTimingDiagnostics === 'object'
            ? {
                transactionTotalMs: finiteRoundedMs(timing.serverTimingDiagnostics.transactionTotalMs),
                mailboxTargetSelectMs: finiteRoundedMs(timing.serverTimingDiagnostics.mailboxTargetSelectMs),
                mailboxBulkInsertMs: finiteRoundedMs(timing.serverTimingDiagnostics.mailboxBulkInsertMs),
                mailboxTargetDeviceCount: Number.isFinite(Number(timing.serverTimingDiagnostics.mailboxTargetDeviceCount))
                    ? Number(timing.serverTimingDiagnostics.mailboxTargetDeviceCount)
                    : null,
                mailboxDeliveryRowCount: Number.isFinite(Number(timing.serverTimingDiagnostics.mailboxDeliveryRowCount))
                    ? Number(timing.serverTimingDiagnostics.mailboxDeliveryRowCount)
                    : null
            }
            : null;
        this.logger.client.debug(`[ConversationCryptoManager] message ${actorRole === 'receiver' ? 'receive' : 'send'} timing`, {
            roomId: entry.roomId,
            eventId: entry.eventId,
            clientEventId: entry.clientEventId,
            status: entry.status,
            errorCode: entry.errorCode,
            messageLength: entry.messageLength,
            totalMs,
            durationsMs: entry.durationsMs,
            counters: entry.counters,
            serverTimingDiagnostics: serverTiming
        });
    }

    async send(roomId, visibleEventType, payload, options = {}) {
        const recipientDeviceId = options.recipientDeviceId ?? null;
        const deliveryTrace = options.deliveryTrace || null;
        const hasTargetEvent = TARGET_EVENT_TYPES.has(visibleEventType);
        const hasTargetAttachment = ATTACHMENT_EVENT_TYPES.has(visibleEventType);
        const targetEventValue = options.visibleTargetEventId
            ?? (hasTargetEvent ? (payload?.targetEventId ?? payload?.messageId) : null);
        const visibleTargetEventId = targetEventValue === null
            ? null
            : requireSafeInteger(Number(targetEventValue), `${visibleEventType} visibleTargetEventId`, { min: 1 });
        const targetAttachmentValue = options.visibleTargetAttachmentId
            ?? (hasTargetAttachment ? payload?.attachmentId : null);
        const visibleTargetAttachmentId = targetAttachmentValue === null
            ? null
            : requireString(targetAttachmentValue, `${visibleEventType} visibleTargetAttachmentId`);
        if ((visibleTargetEventId !== null) !== hasTargetEvent) {
            throw new Error(`[ConversationCryptoManager] ${visibleEventType} authenticated target event contract is invalid`);
        }
        if ((visibleTargetAttachmentId !== null) !== hasTargetAttachment) {
            throw new Error(`[ConversationCryptoManager] ${visibleEventType} authenticated attachment target contract is invalid`);
        }
        const clientEventId = requireString(options.clientEventId, 'clientEventId');
        const sessionLease = this._captureSessionLease(roomId);
        const operationTiming = {
            actorRole: 'sender',
            operationType: visibleEventType,
            roomId: requireString(roomId, 'roomId'),
            targetEventId: payload?.targetEventId ? String(payload.targetEventId) : null,
            clientEventId,
            queuedAtMs: Date.now(),
            attempts: [],
            status: 'PASS',
            errorCode: null
        };
        return await this.enqueue(roomId, async () => {
            this._assertSessionLease(sessionLease, 'queued send start');
            operationTiming.operationStartedAtMs = Date.now();
            const attemptTiming = { attempt: 1, prepareStartedAtMs: Date.now() };
            operationTiming.attempts.push(attemptTiming);
            const failSend = (error) => {
                attemptTiming.errorCode = error?.code || null;
                operationTiming.operationFinishedAtMs = Date.now();
                operationTiming.status = 'FAIL';
                operationTiming.errorCode = error?.code || null;
                this.recordOperationApplicationTiming(operationTiming);
                return error;
            };
            const sendEvidence = {
                roomId, clientEventId, attempt: 1, mlsGroupId: null,
                sessionGeneration: sessionLease.generation,
                roomGeneration: sessionLease.roomGeneration ?? null
            };
            let prepared = null;
            let custody = null;
            let provenUncommitted = false;
            const intent = structuredClone({ visibleEventType, visibleTargetEventId, visibleTargetAttachmentId, recipientDeviceId, payload });
            try {
                custody = await this._readSenderCustody(roomId, clientEventId, intent, sessionLease);
                this._assertSessionLease(sessionLease, 'send after custody lookup');
                provenUncommitted = custody !== null
                    && await this._readSenderCustodyProvenUncommitted(roomId, clientEventId, custody.commitData, sessionLease);
                this._assertSessionLease(sessionLease, 'send after custody proof lookup');
                prepared = custody === null ? await this.prepare(
                    roomId,
                    visibleEventType,
                    intent.payload,
                    clientEventId,
                    attemptTiming,
                    deliveryTrace,
                    {
                        workerPriority: options.workerPriority || 'high',
                        sendEvidence,
                        sessionLease,
                        visibleTargetEventId,
                        visibleTargetAttachmentId,
                    }
                ) : {
                    base: { serverProfileId: custody.serverProfileId }, roomId: custody.roomId,
                    group: { mlsGroupId: custody.commitData.mlsGroupId },
                    scope: { userId: custody.userId, deviceId: custody.deviceId },
                    groupSequence: custody.commitData.groupSequence, epoch: custody.commitData.epoch,
                    mlsMessage: custody.commitData.mlsMessage, authenticatedData: custody.commitData.authenticatedData,
                    createdAt: custody.createdAt, reservationId: custody.commitData.reservationId
                };
                if (prepared.outcome === 'refused') {
                    operationTiming.operationFinishedAtMs = Date.now();
                    operationTiming.status = 'REFUSED';
                    operationTiming.errorCode = prepared.code;
                    this.recordOperationApplicationTiming(operationTiming);
                    return prepared;
                }
                this._assertSessionLease(sessionLease, 'send after prepare');
            } catch (error) {
                this._logSendEvidence('attempt-failed', {
                    ...sendEvidence, boundary: 'prepare', errorCode: error?.code ?? null,
                    commitOutcome: 'not-attempted'
                });
                throw failSend(error);
            }
            attemptTiming.prepareFinishedAtMs = Date.now();
            let data = null;
            let commitUnconfirmed = false;
            const buildCommitData = source => ({
                ...source.base,
                roomId: source.roomId,
                mlsGroupId: source.group.mlsGroupId,
                groupSequence: source.groupSequence,
                epoch: source.epoch,
                eventKind: APPLICATION_EVENT_KIND,
                visibleEventType,
                visibleTargetEventId,
                visibleTargetAttachmentId,
                senderDeviceId: source.scope.deviceId,
                recipientDeviceId,
                clientEventId,
                reservationId: source.reservationId,
                mlsMessage: source.mlsMessage,
                authenticatedData: source.authenticatedData
            });
            const commitStored = async commitData => {
                try {
                    if (visibleEventType === 'attachment.delete') {
                        return await this._request('e2eeDeleteEncryptedRoomFileAttachment', {
                            protocol: commitData.protocol, serverProfileId: commitData.serverProfileId,
                            ciphersuite: commitData.ciphersuite, mlsProtocolVersion: commitData.mlsProtocolVersion,
                            roomId, attachmentId: visibleTargetAttachmentId,
                            deleterDeviceId: commitData.senderDeviceId, encryptedAttachmentEvent: commitData
                        }, RESPONSE_EVENTS.fileDeleted);
                    }
                    return await this._request('e2eeSendEncryptedRoomEvent', commitData, RESPONSE_EVENTS.eventCommitted);
                } catch (error) {
                    commitUnconfirmed = COMMIT_INDETERMINATE_CODES.has(error?.code);
                    if (NON_COMMIT_PROOF_REFUSAL_CODES.includes(error?.code)) {
                        await this._recordSenderCustodyProvenUncommitted({ roomId, clientEventId, intent, commitData }, sessionLease);
                    }
                    throw error;
                }
            };
            try {
                attemptTiming.outboundStartedAtMs = Date.now();
                markDeliveryTrace(deliveryTrace, 'socketRequestStartedAtMs');
                const commitData = custody?.commitData ?? buildCommitData(prepared);
                if (custody === null) {
                    custody = await this._persistSenderCustody({ roomId, clientEventId, createdAt: prepared.createdAt,
                        intent, commitData }, sessionLease);
                }
                this._assertSessionLease(sessionLease, 'send after custody persistence');
                if (!provenUncommitted) {
                    try {
                        data = await commitStored(commitData);
                    } catch (error) {
                        if (error?.code !== PROVEN_UNCOMMITTED_COMMIT_CODE) throw error;
                        provenUncommitted = true;
                    }
                }
                if (provenUncommitted) {
                    this._assertSessionLease(sessionLease, 'send after proven-uncommitted commit');
                    this._logSendEvidence('attempt-failed', {
                        ...sendEvidence, boundary: 'commit-request', errorCode: PROVEN_UNCOMMITTED_COMMIT_CODE,
                        commitOutcome: 'proven-uncommitted'
                    });
                    await this._recordSenderCustodyProvenUncommitted({ roomId, clientEventId, intent, commitData }, sessionLease);
                    this._assertSessionLease(sessionLease, 'send after custody proof persistence');
                    prepared = await this.prepare(
                        roomId,
                        visibleEventType,
                        intent.payload,
                        clientEventId,
                        attemptTiming,
                        deliveryTrace,
                        {
                            workerPriority: options.workerPriority || 'high',
                            sendEvidence,
                            sessionLease,
                            visibleTargetEventId,
                            visibleTargetAttachmentId,
                        }
                    );
                    if (prepared.outcome === 'refused') {
                        operationTiming.operationFinishedAtMs = Date.now();
                        operationTiming.status = 'REFUSED';
                        operationTiming.errorCode = prepared.code;
                        this.recordOperationApplicationTiming(operationTiming);
                        return prepared;
                    }
                    this._assertSessionLease(sessionLease, 'send after proven-uncommitted prepare');
                    const resentCommitData = buildCommitData(prepared);
                    custody = await this._replaceSenderCustody({ roomId, clientEventId, createdAt: prepared.createdAt,
                        intent, commitData: resentCommitData, abandonedCommitData: commitData }, sessionLease);
                    this._assertSessionLease(sessionLease, 'send after custody replacement');
                    commitUnconfirmed = false;
                    data = await commitStored(resentCommitData);
                }
                this._assertSessionLease(sessionLease, 'send after commit request');
                attemptTiming.outboundFinishedAtMs = Date.now();
                markDeliveryTrace(deliveryTrace, 'socketRequestFinishedAtMs');
            } catch (error) {
                this._assertSessionLease(sessionLease, 'send after commit failure', error);
                this._logSendEvidence('attempt-failed', {
                    ...sendEvidence, boundary: 'commit-request', errorCode: error?.code ?? null,
                    commitOutcome: NON_COMMIT_PROOF_REFUSAL_CODES.includes(error?.code) ? 'proven-uncommitted' : 'indeterminate'
                });
                attemptTiming.outboundFinishedAtMs = Date.now();
                markDeliveryTrace(deliveryTrace, 'socketRequestFinishedAtMs');
                if (COMMIT_INDETERMINATE_CODES.has(error?.code)) {
                    operationTiming.status = 'INDETERMINATE';
                    operationTiming.operationFinishedAtMs = Date.now();
                    this.recordOperationApplicationTiming(operationTiming);
                    return { status: 'indeterminate', roomId, clientEventId };
                }
                if (commitUnconfirmed) {
                    error.sendOutcome = { status: 'indeterminate', roomId, clientEventId };
                }
                throw failSend(error);
            }
            this._assertSessionLease(sessionLease, 'send before local event remember');
            let event;
            try {
                event = normalizeStoredEvent(data.event);
                for (const [field, expectedValue] of Object.entries({
                    serverProfileId: prepared.base.serverProfileId,
                    roomId: prepared.roomId,
                    mlsGroupId: prepared.group.mlsGroupId,
                    groupSequence: prepared.groupSequence,
                    epoch: prepared.epoch,
                    eventKind: APPLICATION_EVENT_KIND,
                    visibleEventType,
                    visibleTargetEventId,
                    visibleTargetAttachmentId,
                    senderUserId: prepared.scope.userId,
                    senderDeviceId: prepared.scope.deviceId,
                    recipientDeviceId,
                    clientEventId,
                    mlsMessage: prepared.mlsMessage,
                    authenticatedData: prepared.authenticatedData,
                    createdAt: prepared.createdAt
                })) {
                    if (event[field] !== expectedValue) {
                        this._logSendEvidence('attempt-failed', {
                            ...sendEvidence, boundary: 'authenticated-equality',
                            mismatchedField: field, commitOutcome: 'unvalidated'
                        });
                        throw new Error(`[ConversationCryptoManager] committed event.${field} does not match authenticated send`);
                    }
                }
            } catch (error) {
                this._assertSessionLease(sessionLease, 'after commit validation failure', error);
                error.sendOutcome = { status: 'indeterminate', roomId, clientEventId };
                throw failSend(error);
            }
            this._logSendEvidence('accepted', {
                ...sendEvidence, eventId: String(event.eventId), groupSequence: event.groupSequence
            });
            this._rememberEvent(event);
            operationTiming.eventId = String(event.eventId);
            if (deliveryTrace) {
                deliveryTrace.encryptedEventId = String(event.eventId);
                deliveryTrace.cryptoAttemptCount = operationTiming.attempts.length;
                deliveryTrace.serverTimingDiagnostics = data.timingDiagnostics || null;
            }
            operationTiming.serverTimingDiagnostics = data.timingDiagnostics || null;
            operationTiming.operationFinishedAtMs = Date.now();
            return { status: 'committed', value: {
                event,
                payload: custody.application.payload,
                currentUser: this._currentUser(),
                operationTiming,
                sessionLease
            } };
        });
    }
}

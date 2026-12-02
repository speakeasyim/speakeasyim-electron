import { applicationOutcome, currentUnavailableEvents } from './mlsGroup/retainedDrain.js';
import { DECRYPTED_EVENT_CACHE_SCHEMA_VERSION } from './conversationCrypto/contracts.js';
import { RETAINED_HISTORY_UNAVAILABLE_PREFIX } from './conversationCacheRecordContract.js';
import { conversationCacheSetAsideError } from './conversationCrypto/conversationCacheEntries.js';
import { ValidationRefusal } from './clientRecordContract.js';
import { isWorkerLossError } from './E2eeMlsWorkerClient.js';
import { isRoomCatchUpServerRefusal, isExpectedRoomCatchUpFailure } from './mlsGroup/errors.js';
import { markExpectedPrecondition, isExpectedPreconditionError, isReportedWorkerLossError } from '../client-v2/shared/preconditionErrorCodes.js';
import { ATTACHMENT_MLS_METADATA_VERSION_V2, assertAttachmentStreamMetadata } from './conversationCrypto/attachmentStreamCrypto.js';
import { createStaleSessionOperationError, staleLeaseRejection } from './conversationCrypto/staleSessionLease.js';
import { requireRoomSecurityNotice } from './mlsGroup/normalizers/notices.js';
import { buildSenderRowData, projectSenderMessageRow, validateSenderEnvelope } from './conversationCrypto/senderRowProjection.js';
import { ROOM_EPOCH_CHANGED_FIELDS, ROOM_LEFT_FIELDS, ROOM_LEFT_CAUSES } from './mlsGroup/roomMediaEpoch.js';
import { buildE2eeFileDownloadPath } from '../utils/AuthenticatedAssetPath.js';
import { ENCRYPTED_ROOM_HISTORY_PAGE_LIMIT, CONVERSATION_ACCESS_DENIED_CODE, assertRoomMlsStateResult, isRoomMlsStateRefusalCode, readUndeliverableRoomEvent, ROOM_HISTORY_PAGE_EVENT_KINDS, MESSAGE_HIDE_EVENT_TYPE } from '../../shared/e2eeDeliveryContract.mjs';
import { inspectChatDtoStructure, normalizePollMetadataDTO } from '../../shared/chatDtoContract.mjs';
import {
    E2EE_PROTOCOL, E2EE_CIPHERSUITE, E2EE_MLS_PROTOCOL_VERSION, SOURCE, APPLICATION_EVENT_KIND,
    ROOM_MLS_KEY_CHANGE_NOTICE_EVENT_KIND,
    USER_DEVICE_IDENTITY_CHANGED_EVENT, SNAPSHOT_LIMIT,
    ENCRYPTED_ROOM_HISTORY_OPERATION_TIMEOUT_MS, IDENTITY_CHANGE_REPLAY_LIMIT,
    ROOM_MLS_LOCAL_STATE_LOST_CODE, MLS_SENDER_REMOVED_CODE,
    APPLICATION_EVENT_PLAINTEXT_VERSION, ATTACHMENT_MLS_METADATA_VERSION, ATTACHMENT_MLS_METADATA_FIELDS, ATTACHMENT_MLS_METADATA_FIELDS_V2,
    RESPONSE_EVENTS, isPlainObject, requirePlainObject, requireExactPlainObject,
    requireString, requireSafeInteger, requireArray, requireBase64UrlBytes,
    withOperationTimeout
} from './conversationCrypto/contracts.js';
import {
    normalizeCurrentUser, normalizeStoredEvent, parseJson,
    normalizeKeyChangeNoticePlaintext,
    normalizeProtocolControlAuthenticatedData, normalizeUserDeviceIdentityChangedData, decodeBase64UrlJson,
    normalizeCommitStoredAuthenticatedData,
    rehydrateHistoryPageEvents, normalizeHistoryPageReadState,
    parseStoredAuthenticatedData
} from './conversationCrypto/normalizers.js';
import {
    isTerminalRoomMlsLocalReadError, isHistoricalApplicationForwardSecrecyLoss,
    isSetAsideApplicationReceipt,
    unavailableSenderCode, createSenderMismatchError, isSenderMismatchApplicationError, MLS_SENDER_MISMATCH_CODE,
    isOutOfOrderRoomMlsIngressError,
    isUnverifiedUserRootChangeError, getUnverifiedUserRootChangeClaim,
    roomMlsLocalStateLostFrom, createRoomMlsLocalStateLostError
} from './conversationCrypto/errors.js';
import {
    requirePollOptionTexts, buildSenderRowIdentity, buildMessageDto, buildProtocolControlMessageDto,
    buildRoomSecurityNoticeMessageDto, serverRoomSecurityNoticeRow, localRootChangeNoticeRow, localRootChangeNoticeId,
    buildRetractedMessageTombstoneDto, buildSenderRemovedMessageDto, SENDER_REMOVED_ROW_EVENT_TYPES,
    SENDER_REMOVED_DECRYPTION_STATE, SENDER_MISMATCH_DECRYPTION_STATE,
    pageFromEvents, senderMessageMetadata
} from './conversationCrypto/messageDto.js';
import { DiagnosticsRecorder, compactDecryptWorkerDiagnostics } from './conversationCrypto/diagnostics.js';
import { OutboxRoomOwner } from './conversationCrypto/outboxRoomOwner.js';
import { readConversationCacheEntries, availableConversationCacheRecord } from './conversationCrypto/conversationCacheEntries.js';
import { DecryptedEventCache } from './conversationCrypto/decryptedEventCache.js';
import { RoomContextResolver } from './conversationCrypto/roomContext.js';
import { AttachmentUploads } from './conversationCrypto/attachmentUploads.js';
import { EphemeralRoomEvents } from './conversationCrypto/ephemeral.js';
import { DeliveryGapMonitor } from './conversationCrypto/deliveryGapMonitor.js';
import { ConversationSendPipeline, SEQUENCE_RESERVATION_REPLY_DEADLINE_CODE } from './conversationCrypto/sendPipeline.js';
import { deriveUserRootFingerprint } from './userRootFingerprint.js';

const SOCKET_REPLY_DEADLINE_CODES = Object.freeze({
    e2eeSendEncryptedRoomEvent: 'E2EE_COMMIT_ACK_UNCONFIRMED',
    e2eeReserveEncryptedRoomEventSequence: SEQUENCE_RESERVATION_REPLY_DEADLINE_CODE
});

const REPLAY_ABORT_SIGNAL = Symbol('delivered replay abort signal');
const CURRENT_ROOT_TRUST_STATES = new Set(['trusted', 'replacement_pending']);

function successorRootCandidates(identityAuthority, localUserId) {
    const highestByUser = new Map();
    for (const device of requireArray(identityAuthority.devices, 'identityAuthority.devices')) {
        if (device.userId === localUserId || !CURRENT_ROOT_TRUST_STATES.has(device.trustState)) continue;
        const rootGeneration = requireSafeInteger(device.userIdentityGeneration, 'identityAuthority.devices[].userIdentityGeneration', { min: 1 });
        const rootPublicKey = requireString(device.userIdentityPublicKey, 'identityAuthority.devices[].userIdentityPublicKey');
        const highest = highestByUser.get(device.userId);
        if (!highest || rootGeneration > highest.rootGeneration) {
            highestByUser.set(device.userId, { rootGeneration, rootPublicKeys: new Set([rootPublicKey]) });
        } else if (rootGeneration === highest.rootGeneration) {
            highest.rootPublicKeys.add(rootPublicKey);
        }
    }
    return [...highestByUser.entries()]
        .filter(([, highest]) => highest.rootPublicKeys.size === 1)
        .map(([userId, highest]) => Object.freeze({
            userId,
            rootGeneration: highest.rootGeneration,
            rootPublicKey: [...highest.rootPublicKeys][0]
        }));
}


function throwIfAborted(signal, operation) {
    if (signal?.aborted !== true) {
        return;
    }
    if (signal.reason?.code === 'CLIENT_V2_OPERATION_CANCELLED') {
        throw signal.reason;
    }
    const error = new Error(`[ConversationCryptoManager] ${operation} was cancelled`);
    error.code = 'CLIENT_V2_OPERATION_CANCELLED';
    error[REPLAY_ABORT_SIGNAL] = signal;
    throw error;
}



const NON_READY_ENCRYPTED_PUSH_DROP_CODES = new Set([
    'E2EE_STALE_SESSION_OPERATION',
    'E2EE_DEVICE_IDENTITY_NOT_READY',
    'E2EE_DEVICE_REVOKED',
    'E2EE_DEVICE_NOT_TRUSTED',
    'e2ee_worker_closed'
]);

function requireExactDecryptString(value, fieldName) {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(`[ConversationCryptoManager] ${fieldName} must be a non-empty string`);
    }
    return value;
}

function requireExactDecryptEpoch(value, fieldName) {
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error(`[ConversationCryptoManager] ${fieldName} must be a non-negative safe integer`);
    }
    return value;
}

function normalizeExactDecryptOutcomes(value, requestedEventIds, fieldName) {
    const result = requireExactPlainObject(value, ['outcomes'], fieldName);
    const outcomes = requireArray(result.outcomes, `${fieldName}.outcomes`);
    const expectedEventIds = requestedEventIds.map((eventId, index) =>
        requireExactDecryptString(eventId, `${fieldName}.requestedEventIds[${index}]`));
    if (new Set(expectedEventIds).size !== expectedEventIds.length) {
        throw new Error(`[ConversationCryptoManager] ${fieldName} requested eventIds must be unique`);
    }
    if (outcomes.length !== expectedEventIds.length) {
        throw new Error(`[ConversationCryptoManager] ${fieldName}.outcomes must contain one outcome per requested eventId`);
    }
    const byEventId = new Map();
    for (let index = 0; index < outcomes.length; index += 1) {
        const label = `${fieldName}.outcomes[${index}]`;
        const candidate = requirePlainObject(outcomes[index], label);
        const status = requireExactDecryptString(candidate.status, `${label}.status`);
        const outcome = requireExactPlainObject(
            candidate,
            status === 'decrypted'
                ? ['eventId', 'status', 'decrypted']
                : ['eventId', 'status', 'error'],
            label
        );
        const eventId = requireExactDecryptString(outcome.eventId, `${label}.eventId`);
        if (eventId !== expectedEventIds[index]) {
            throw new Error(`[ConversationCryptoManager] ${fieldName}.outcomes must preserve requested eventId order`);
        }
        if (byEventId.has(eventId)) {
            throw new Error(`[ConversationCryptoManager] ${fieldName}.outcomes contains a duplicate eventId`);
        }
        if (status === 'decrypted') {
            const decrypted = requireExactPlainObject(
                outcome.decrypted,
                ['mlsGroupId', 'epoch', 'plaintextJson'],
                `${label}.decrypted`
            );
            byEventId.set(eventId, Object.freeze({
                eventId,
                status,
                decrypted: Object.freeze({
                    mlsGroupId: requireExactDecryptString(decrypted.mlsGroupId, `${label}.decrypted.mlsGroupId`),
                    epoch: requireExactDecryptEpoch(decrypted.epoch, `${label}.decrypted.epoch`),
                    plaintextJson: requireExactDecryptString(decrypted.plaintextJson, `${label}.decrypted.plaintextJson`)
                })
            }));
            continue;
        }
        if (status !== 'failed') {
            throw new Error(`[ConversationCryptoManager] ${label}.status is not supported`);
        }
        const failure = requireExactPlainObject(outcome.error, ['code', 'message'], `${label}.error`);
        byEventId.set(eventId, Object.freeze({
            eventId,
            status,
            error: Object.freeze({
                code: requireExactDecryptString(failure.code, `${label}.error.code`),
                message: requireExactDecryptString(failure.message, `${label}.error.message`)
            })
        }));
    }
    return byEventId;
}

function errorFromDecryptOutcome(outcome) {
    const error = new Error(outcome.error.message);
    error.code = outcome.error.code;
    error.eventId = outcome.eventId;
    return error;
}

export class ConversationCryptoManager {
    constructor(dependencies = {}) {
        if (!isPlainObject(dependencies)) {
            throw new Error('[ConversationCryptoManager] dependencies must be an object');
        }
        if (!dependencies.logger?.client) {
            throw new Error('[ConversationCryptoManager] logger.client is required');
        }
        if (!dependencies.socketGateway || typeof dependencies.socketGateway.request !== 'function') {
            throw new Error('[ConversationCryptoManager] socketGateway.request is required');
        }
        if (typeof dependencies.getMLSGroupManager !== 'function') {
            throw new Error('[ConversationCryptoManager] getMLSGroupManager is required');
        }
        if (typeof dependencies.getDeviceIdentityManager !== 'function') {
            throw new Error('[ConversationCryptoManager] getDeviceIdentityManager is required');
        }
        if (typeof dependencies.getCurrentUser !== 'function') {
            throw new Error('[ConversationCryptoManager] getCurrentUser is required');
        }

        if (typeof dependencies.ensureOutboxExecutionReady !== 'function') throw new TypeError('Outbox execution readiness is required');
        this.ensureOutboxExecutionReady = dependencies.ensureOutboxExecutionReady;
        this.source = SOURCE;
        this.logger = dependencies.logger;
        this.socketGateway = dependencies.socketGateway;
        this.getMLSGroupManager = dependencies.getMLSGroupManager;
        this.getDeviceIdentityManager = dependencies.getDeviceIdentityManager;
        this.getCurrentUser = dependencies.getCurrentUser;
        if (typeof this.socketGateway.subscribeInboundEvents !== 'function') {
            throw new Error('[ConversationCryptoManager] socketGateway.subscribeInboundEvents is required');
        }
        this._removeListeners = [];
        this._deliveryProgressByRoomId = new Map();
        this._roomMemberNamesByRoomId = new Map();
        this._publishedRoomSecurityNoticeIds = new Map();
        this._roomHistoryOperationChains = new Map();
        this._recoveryHistoryImports = new Map();
        this._deliveredRoomReplayOperations = new Map();
        this._sessionGeneration = 1;
        this._roomGenerations = new Map();
        this._roomRetirementSubscriptions = new Map();
        this._pinAuthorityChains = new Map();
        this._verificationRequiredUserRoots = new Map();
        this._unverifiedRootHoldsByRoomId = new Map();
        this._diagnosticsRecorder = new DiagnosticsRecorder({ source: this.source });
        this._deliveryGapMonitor = new DeliveryGapMonitor({
            logger: this.logger,
            diagnosticsRecorder: this._diagnosticsRecorder,
            getIdentity: () => this._identity(),
            getDeviceIdentityManager: () => this.getDeviceIdentityManager(),
            getLatestSequence: (roomId) => {
                const progress = this._deliveryProgressByRoomId.get(roomId);
                return progress?.replayAfterSequence ?? progress?.observedSequence;
            },
            getLatestSequenceEntries: () => Array.from(this._deliveryProgressByRoomId,
                ([roomId, progress]) => [roomId, progress.replayAfterSequence ?? progress.observedSequence]),
            requestReadOnly: (event, data, expectedEvent) => this._request(event, data, expectedEvent),
            replayDeliveredRoomEvents: (roomId, options) => this.replayDeliveredRoomEvents(roomId, options),
            captureSessionLease: (roomId) => this._captureSessionLease(roomId),
            assertSessionLease: (lease, stage, cause) => this._assertSessionLease(lease, stage, cause)
        });
        this._decryptedEventCache = new DecryptedEventCache({
            logger: this.logger,
            getIdentity: () => this._identity(),
            rememberEvent: (event) => this._rememberEvent(event),
            recordRejectedApplicationStructure: (detail) =>
                this._recordRejectedApplicationStructure(detail),
            currentUser: () => this._currentUser(),
            applicationToConversationEnvelope: (application, direction) =>
                this._applicationToConversationEnvelope(application, direction)
        });
        this._roomContextResolver = new RoomContextResolver({
            getMLSGroupManager: () => this._mlsGroupManager(),
            getIdentity: () => this._identity(),
            buildBase: (scope) => this._base(scope)
        });
        this._outboxRetired = false;
        this._outboxListeners = new Set();
        this._roomAccessDeniedListeners = new Set();
        this._durableApplicationListeners = new Set();
        this._outboxAttachmentAdmissions = new Set();
        this._outboxRoomOwners = new Map();
        this._outboxResumes = new Set();
        this._outboxRetirementJoins = new Set();
        this._outboxAdmission = Promise.resolve();
        this._deliveryTracesByClientEventId = new Map();
        this._sendPipeline = new ConversationSendPipeline({
            wakeRoomOutbox: roomId => { this._outboxRoomOwners.get(roomId)?.wake('room-ready'); },
            logger: this.logger,
            diagnosticsRecorder: this._diagnosticsRecorder,
            request: (event, data, expectedEvent, requestOptions) =>
                this._request(event, data, expectedEvent, requestOptions),
            roomContextResolver: this._roomContextResolver,
            getMLSGroupManager: () => this._mlsGroupManager(),
            rememberEvent: (event) => this._rememberEvent(event),
            currentUser: () => this._currentUser(),
            captureSessionLease: (roomId) => this._captureSessionLease(roomId),
            assertSessionLease: (lease, stage, cause) => this._assertSessionLease(lease, stage, cause),
            readSenderCustody: (roomId, clientEventId, intent, lease) => this._decryptedEventCache.readSenderCustody(
                roomId, clientEventId, intent, this._leasePersistenceContext(lease)
            ),
            persistSenderCustody: (record, lease) => this._decryptedEventCache.persistSenderCustody(
                record, this._leasePersistenceContext(lease)
            ),
            replaceSenderCustody: (record, lease) => this._decryptedEventCache.replaceSenderCustody(
                record, this._leasePersistenceContext(lease)
            ),
            readSenderCustodyProvenUncommitted: (roomId, clientEventId, commitData, lease) => this._decryptedEventCache.readSenderCustodyProvenUncommitted(
                roomId, clientEventId, commitData, this._leasePersistenceContext(lease)
            ),
            recordSenderCustodyProvenUncommitted: (record, lease) => this._decryptedEventCache.recordSenderCustodyProvenUncommitted(
                record, this._leasePersistenceContext(lease)
            ),
            socketGateway: this.socketGateway
        });
        this._attachmentUploads = new AttachmentUploads({
            wakeCapacity: (releasedRoomId) => {
                for (const [roomId, owner] of this._outboxRoomOwners) {
                    if (roomId !== releasedRoomId) owner.wake('session-capacity');
                }
            },
            source: this.source,
            logger: this.logger,
            socketGateway: this.socketGateway,
            request: (event, data, expected, requestOptions) => this._request(event, data, expected, requestOptions),
            enqueueRoomSend: (roomId, operation) => this._sendPipeline.enqueue(roomId, operation),
            prepareApplicationEvent: (...args) => this._sendPipeline.prepare(...args),
            getIdentity: () => this._identity(),
            captureSessionLease: (roomId) => this._captureSessionLease(roomId),
            assertSessionLease: (lease, stage, cause) => this._assertSessionLease(lease, stage, cause),
            leasePersistenceContext: (lease) => this._leasePersistenceContext(lease),
            buildBase: (scope) => this._base(scope),
            currentUser: () => this._currentUser(),
            cache: this._decryptedEventCache,
            publishApplication: (...args) => this._publishApplication(...args),
            publishConversationEvent: (...args) => this._publishConversationEvent(...args),
            applicationToConversationEnvelope: (application, direction) =>
                this._applicationToConversationEnvelope(application, direction),
            diagnosticsRecorder: this._diagnosticsRecorder
        });
        this._ephemeralRoomEvents = new EphemeralRoomEvents({
            logger: this.logger,
            getIdentity: () => this._identity(),
            getMLSGroupManager: () => this._mlsGroupManager(),
            localTypingContext: (roomId) => this._roomContextResolver.localTyping(roomId),
            request: (event, data, expected) => this._request(event, data, expected),
            captureSessionLease: (roomId) => this._captureSessionLease(roomId),
            assertSessionLease: (lease, stage, cause) => this._assertSessionLease(lease, stage, cause),
            publishConversationEvent: (...args) => this._publishConversationEvent(...args)
        });
        this._onInboundEvent = (envelope = {}) => {
            const eventName = String(envelope.event || '').trim();
            if (eventName === USER_DEVICE_IDENTITY_CHANGED_EVENT) {
                return this._handleUserDeviceIdentityChanged(envelope.data).catch((error) => {
                    this._recordError(error);
                    throw error;
                });
            }
            if (eventName === RESPONSE_EVENTS.eventAvailable) {
                this._recordInboundEncryptedEvent();
                return this._runRoomPush(envelope.data?.event?.roomId, () =>
                    this._handleEncryptedEventAvailable(envelope.data, envelope.connectionGeneration)).catch((error) => {
                    return this._handleEncryptedPushFailure(eventName, error);
                });
            }
            if (eventName === RESPONSE_EVENTS.ephemeralEvent) {
                return this._runRoomPush(envelope.data?.event?.roomId, () =>
                    this._ephemeralRoomEvents.handle(envelope.data)).catch((error) => {
                    return this._handleEncryptedPushFailure(eventName, error);
                });
            }
            if (eventName === RESPONSE_EVENTS.protocolControlEventStored) {
                this._recordInboundProtocolControlEvent();
                return this._runRoomPush(envelope.data?.event?.roomId, () =>
                    this._handleEncryptedProtocolControlEventStored(envelope.data)).catch((error) => {
                    return this._handleEncryptedPushFailure(eventName, error);
                });
            }
            if (eventName === RESPONSE_EVENTS.fileUploaded) {
                this._recordInboundEncryptedFileUpload();
                return this._runRoomPush(envelope.data?.event?.roomId, () =>
                    this._attachmentUploads.handleFileUploaded(envelope.data)).catch((error) => {
                    return this._handleEncryptedPushFailure(eventName, error);
                });
            }
            if (eventName === RESPONSE_EVENTS.fileChunkStored) return this._attachmentUploads.handleFileChunkStored(envelope.data);
            if (eventName === RESPONSE_EVENTS.fileBinaryStored) {
                return this._runRoomPush(envelope.data?.roomId, () =>
                    this._attachmentUploads.handleFileBinaryStored(envelope.data));
            }
            if (eventName === 'error') {
                return this._attachmentUploads.handleSocketError(envelope.data);
            }
            return undefined;
        };
    }

    async _runRoomPush(roomId, operation) {
        const lease = this.captureRoomOperationLease({ roomId });
        try {
            return await operation();
        } catch (error) {
            const stale = staleLeaseRejection(error);
            if (stale?.kind === 'superseded' && !error.cause && stale.sessionGeneration === lease.sessionGeneration
                && (lease.sessionGeneration !== this._sessionGeneration || lease.generation !== (this._roomGenerations.get(lease.roomId) || 0))) {
                this.logger.client.debug('[ConversationCryptoManager] Encrypted push scope retired', { roomId: lease.roomId, code: error.code });
                return null;
            }
            throw error;
        }
    }

    _handleEncryptedPushFailure(eventName, error) {
        if (isWorkerLossError(error) || isReportedWorkerLossError(error)) {
            this.logger.client[isExpectedPreconditionError(error) ? 'debug' : 'error']?.('[ConversationCryptoManager] Dropped encrypted push ended by a worker loss; the identity-ready resync re-reads it', { event: eventName, code: error.code });
            return null;
        }
        const identityStatus = this.getDeviceIdentityManager()?.getDiagnostics?.().status || null;
        if (
            typeof identityStatus === 'string'
            && identityStatus !== 'ready'
            && NON_READY_ENCRYPTED_PUSH_DROP_CODES.has(error?.code)
        ) {
            this.logger.client.debug?.('[ConversationCryptoManager] Dropped encrypted push from retired identity scope', {
                event: eventName,
                code: error.code,
                identityStatus
            });
            return null;
        }
        this._recordError(error);
        throw error;
    }

    setupEventHandlers() {
        if (this._removeListeners.length > 0) {
            return;
        }
        this._removeListeners.push(this.socketGateway.subscribeInboundEvents(this._onInboundEvent, {
            owner: 'client-v2-e2ee-conversation-crypto-manager'
        }));
        this._deliveryGapMonitor.start();
    }

    teardown() {
        this._outboxRetired = true;
        this._unsubscribeRoomRetirement();
        this._sessionGeneration += 1;
        this._deliveryGapMonitor.stop();
        while (this._removeListeners.length > 0) {
            this._removeListeners.pop()();
        }
        this._attachmentUploads.rejectAll('conversation crypto manager torn down');
        this._verificationRequiredUserRoots.clear();
        this._unverifiedRootHoldsByRoomId.clear();
        // Active history operations retain queue ownership until settlement.
        this._sendPipeline.clear();
        this._deliveryTracesByClientEventId.clear();
        this._attachmentUploads.clear();
        this._ephemeralRoomEvents.clear();
        for (const owner of this._outboxRoomOwners.values()) this._retireOutboxRoom(owner);
        return Promise.allSettled([this._outboxAdmission, this.joinOutboxRooms(), ...this._outboxAttachmentAdmissions]);
    }

    getSessionStateSnapshot() {
        return Object.freeze({
            source: this.source,
            ...this._decryptedEventCache.snapshot(),
            publishedRoomSecurityNoticeCount: this._publishedRoomSecurityNoticeIds.size,
            ...this._attachmentUploads.snapshot(),
            latestSequenceRoomCount: this._deliveryProgressByRoomId.size,
            verificationRequiredUserRootCount: this._verificationRequiredUserRoots.size,
            verificationRequiredUserRoots: Object.freeze([...this._verificationRequiredUserRoots.values()])
        });
    }

    _ensureRoomRetirementSubscription(roomId) {
        if (this._roomRetirementSubscriptions.has(roomId)) return;
        const record = { incarnation: null, hasKeys: false, superseded: new Set(), unsubscribe: null };
        const validate = (event, fields) => {
            requireExactPlainObject(event, fields, 'room actor event');
            if (requireString(event.roomId, 'room actor roomId') !== roomId) {
                throw new Error('Room actor event delivered to another crypto room');
            }
            return event.roomIncarnationId === null ? null : requireString(event.roomIncarnationId, 'room actor roomIncarnationId');
        };
        this._roomRetirementSubscriptions.set(roomId, record);
        try {
            record.unsubscribe = this.getMLSGroupManager().subscribeRoomEvents(roomId, Object.freeze({
                RoomEpochChanged: event => {
                    const incarnation = validate(event, ROOM_EPOCH_CHANGED_FIELDS);
                    if (incarnation === null) throw new Error('RoomEpochChanged requires roomIncarnationId');
                    if (this._roomRetirementSubscriptions.get(roomId) !== record || record.superseded.has(incarnation)) return;
                    if (record.incarnation !== null && record.incarnation !== incarnation) {
                        record.superseded.add(record.incarnation);
                        this.retireRoomStateForRuntimeReset({ roomId });
                    }
                    record.incarnation = incarnation;
                    record.hasKeys = true;
                },
                RoomLeft: event => {
                    const incarnation = validate(event, ROOM_LEFT_FIELDS);
                    if (!ROOM_LEFT_CAUSES.includes(event.cause)) throw new Error('Unsupported room actor cause');
                    if ((event.cause === 'removed') !== (event.refusalCode !== null) || (event.refusalCode !== null && !isRoomMlsStateRefusalCode(event.refusalCode))) throw new TypeError('Invalid RoomLeft refusal');
                    if (this._roomRetirementSubscriptions.get(roomId) !== record
                        || (incarnation !== null && record.superseded.has(incarnation))) return;
                    if (event.cause === 'join-failed' && record.hasKeys) return;
                    record.hasKeys = false;
                    if (event.cause !== 'resync') this.retireRoomStateForRuntimeReset({ roomId });
                    if (event.cause === 'removed') this._resumeOutboxAfterRoomRemoval(roomId);
                    if (event.cause === 'removed' && event.refusalCode === CONVERSATION_ACCESS_DENIED_CODE) {
                        for (const listener of this._roomAccessDeniedListeners) listener(Object.freeze({ roomId }));
                    }
                }
            }));
            if (typeof record.unsubscribe !== 'function') throw new TypeError('Room event unsubscribe is required');
        } catch (error) {
            this._roomRetirementSubscriptions.delete(roomId);
            throw error;
        }
    }

    _unsubscribeRoomRetirement() {
        const records = [...this._roomRetirementSubscriptions.values()];
        this._roomRetirementSubscriptions.clear();
        for (const record of records) record.unsubscribe();
    }

    captureRoomOperationLease({ roomId }) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        this._ensureRoomRetirementSubscription(normalizedRoomId);
        return Object.freeze({
            roomId: normalizedRoomId,
            generation: this._roomGenerations.get(normalizedRoomId) || 0,
            sessionGeneration: this._sessionGeneration
        });
    }

    assertRoomOperationLease(lease, stage = 'continuation', cause) {
        if (!lease) throw createStaleSessionOperationError(stage, { kind: 'identity', sessionGeneration: null, roomId: null, roomGeneration: null }, cause);
        if (lease.sessionGeneration !== this._sessionGeneration
            || lease.generation !== (this._roomGenerations.get(lease.roomId) || 0)) {
            throw createStaleSessionOperationError(stage, { kind: 'superseded', sessionGeneration: lease.sessionGeneration,
                roomId: lease.roomId, roomGeneration: lease.generation }, cause);
        }
        return lease;
    }

    retireRoomStateForRuntimeReset({ roomId }) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const outboxOwner = this._outboxRoomOwners.get(normalizedRoomId);
        if (outboxOwner) this._retireOutboxRoom(outboxOwner);
        this._roomGenerations.set(normalizedRoomId, (this._roomGenerations.get(normalizedRoomId) || 0) + 1);
        this._deliveryProgressByRoomId.delete(normalizedRoomId);
        this._unverifiedRootHoldsByRoomId.delete(normalizedRoomId);
        this._deliveryGapMonitor.retireRoomStateForRuntimeReset({ roomId: normalizedRoomId });
        this._attachmentUploads.retireRoomStateForRuntimeReset({ roomId: normalizedRoomId });
        this._decryptedEventCache.retireRoomStateForRuntimeReset({ roomId: normalizedRoomId });
        this._ephemeralRoomEvents.retireRoomStateForRuntimeReset({ roomId: normalizedRoomId });
        for (const index of [this._publishedRoomSecurityNoticeIds]) {
            for (const [eventId, eventRoomId] of index) {
                if (eventRoomId === normalizedRoomId) {
                    index.delete(eventId);
                }
            }
        }
    }

    _captureSessionLease(roomId = null) {
        const { scope, worker } = this._identity();
        return Object.freeze({
            generation: this._sessionGeneration,
            serverProfileId: requireString(scope.serverProfileId, 'scope.serverProfileId'),
            userId: requireString(scope.userId, 'scope.userId'),
            deviceId: requireString(scope.deviceId, 'scope.deviceId'),
            worker,
            roomLease: roomId === null ? null : this.captureRoomOperationLease({ roomId })
        });
    }

    _assertSessionLease(lease, stage = 'continuation', cause) {
        if (!lease) throw createStaleSessionOperationError(stage, { kind: 'identity', sessionGeneration: null, roomId: null, roomGeneration: null }, cause);
        const leaseGenerations = { sessionGeneration: lease.generation, roomId: lease.roomLease?.roomId ?? null,
            roomGeneration: lease.roomLease?.generation ?? null };
        if (lease.generation !== this._sessionGeneration) {
            throw createStaleSessionOperationError(stage, { kind: 'superseded', ...leaseGenerations }, cause);
        }
        if (lease.roomLease) {
            this.assertRoomOperationLease(lease.roomLease, stage, cause);
        }
        let identity;
        try {
            identity = this._identity();
        } catch (error) {
            const failure = cause === undefined || cause === error ? error
                : new AggregateError([cause, error], 'Operation and identity lease check failed');
            throw createStaleSessionOperationError(stage, { kind: 'identity', ...leaseGenerations }, failure);
        }
        if (
            identity.worker !== lease.worker
            || identity.scope.serverProfileId !== lease.serverProfileId
            || identity.scope.userId !== lease.userId
            || identity.scope.deviceId !== lease.deviceId
        ) {
            throw createStaleSessionOperationError(stage, { kind: 'identity', ...leaseGenerations }, cause);
        }
        return lease;
    }

    _leasePersistenceContext(lease, signal = null) {
        return Object.freeze({
            worker: lease.worker,
            assertCurrent: (stage, cause) => {
                throwIfAborted(signal, stage);
                this._assertSessionLease(lease, stage, cause);
            }
        });
    }

    clearSessionState() {
        this._unsubscribeRoomRetirement();
        this._sessionGeneration += 1;
        this._roomGenerations.clear();
        // Sign-out teardown: drop all decrypted plaintext and per-room
        // session state held in memory. Persisted records stay in the encrypted
        // record store, which the next session cannot read without that
        // profile's storage key.
        this._deliveryProgressByRoomId.clear();
        this._deliveryGapMonitor.clearSessionState();
        this._decryptedEventCache.clear();
        this._publishedRoomSecurityNoticeIds.clear();
        this._verificationRequiredUserRoots.clear();
        this._unverifiedRootHoldsByRoomId.clear();
        this._attachmentUploads.rejectAll('session state cleared');
        this._attachmentUploads.clear();
        // Active raw history/send ownership is retained until settlement.
        this._sendPipeline.clear();
        this._deliveryTracesByClientEventId.clear();
        this._ephemeralRoomEvents.clear();
        for (const owner of this._outboxRoomOwners.values()) this._retireOutboxRoom(owner);
        return Promise.allSettled([this._outboxAdmission, this.joinOutboxRooms(), ...this._outboxAttachmentAdmissions]);
    }

    handleDeviceIdentityFailed(failure) {
        if (isWorkerLossError(failure)) this.clearSessionState();
    }

    _enqueueRoomHistoryOperation(roomId, operationName, operation) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const normalizedOperationName = requireString(operationName, 'operationName');
        if (typeof operation !== 'function') {
            throw new Error('[ConversationCryptoManager] room history operation must be a function');
        }

        const previous = this._roomHistoryOperationChains.get(normalizedRoomId) || Promise.resolve();
        const queued = previous.catch(() => undefined).then(() => operation());
        this._roomHistoryOperationChains.set(normalizedRoomId, queued);
        queued.finally(() => {
            if (this._roomHistoryOperationChains.get(normalizedRoomId) === queued) {
                this._roomHistoryOperationChains.delete(normalizedRoomId);
            }
        }).catch(() => {});
        this._diagnosticsRecorder.recordRoomHistoryOperationQueued({
            roomId: normalizedRoomId,
            operationName: normalizedOperationName,
            queueDepth: this._roomHistoryOperationChains.size
        });
        return queued;
    }

    _recordError(error, context = null) {
        this._diagnosticsRecorder.recordError(error, context);
    }

    _recordScopedRoomMlsPushFailure(error, { event, operation, reason }) {
        const scopedError = error?.code === ROOM_MLS_LOCAL_STATE_LOST_CODE
            ? error
            : createRoomMlsLocalStateLostError({
                roomId: event.roomId,
                mlsGroupId: event.mlsGroupId,
                reason,
                cause: error
            });
        this._recordError(scopedError, {
            scopedRoomMlsFailure: true,
            operation,
            roomId: event.roomId,
            mlsGroupId: event.mlsGroupId,
            eventId: String(event.eventId),
            eventKind: event.eventKind,
            visibleEventType: event.visibleEventType,
            reason
        });
        return scopedError;
    }

    async _flagVerificationRequiredUserRoot({ serverProfileId, userId, claimedRoot, reason }) {
        const key = `${serverProfileId}:${userId}`;
        const existing = this._verificationRequiredUserRoots.get(key) || null;
        const incomingRootPublicKey = String(claimedRoot?.rootPublicKey ?? '').trim();
        const claimedRootPublicKey = incomingRootPublicKey !== ''
            ? incomingRootPublicKey
            : (existing?.claimedRootPublicKey ?? null);
        const claimedRootGeneration = Number.isSafeInteger(Number(claimedRoot?.generation))
            ? Number(claimedRoot.generation)
            : (existing?.claimedRootGeneration ?? null);
        const claimedRootFingerprint = claimedRootPublicKey === null
            ? null
            : (claimedRootPublicKey === existing?.claimedRootPublicKey
                ? existing.claimedRootFingerprint
                : await deriveUserRootFingerprint(claimedRootPublicKey));
        this._verificationRequiredUserRoots.set(key, Object.freeze({
            serverProfileId,
            userId,
            claimedRootPublicKey,
            claimedRootGeneration,
            claimedRootFingerprint,
            reason,
            flaggedAt: new Date().toISOString()
        }));
    }

    async _recordUnverifiedUserRootChange(error, { event, operation, reason }) {
        const claim = getUnverifiedUserRootChangeClaim(error);
        if (claim) {
            const sessionLease = this._captureSessionLease(event.roomId);
            const { scope } = this._identity();
            await this._flagVerificationRequiredUserRoot({
                serverProfileId: scope.serverProfileId,
                userId: claim.userId,
                claimedRoot: { rootPublicKey: claim.rootPublicKey, generation: claim.rootGeneration },
                reason
            });
            this._assertSessionLease(sessionLease, 'after unverified root hold');
            this._unverifiedRootHoldsByRoomId.set(event.roomId, { claim, event, sessionLease });
        }
        this._recordError(error, {
            unverifiedUserRootChange: true,
            ...(claim ? { affectedUserId: claim.userId } : {}),
            operation,
            roomId: event.roomId,
            mlsGroupId: event.mlsGroupId,
            eventId: String(event.eventId),
            eventKind: event.eventKind,
            senderUserId: event.senderUserId,
            reason
        });
    }

    _recordPublished() {
        this._diagnosticsRecorder.recordPublished();
    }

    _recordSkippedSelfAuthoredHistoryEvent(event) {
        this._diagnosticsRecorder.recordSkippedSelfAuthoredHistoryEvent();
        this._rememberEvent(event);
    }

    _skipRemovedSenderProtocolControl(event, sessionLease) {
        this.logger.client.debug?.('[ConversationCryptoManager] skipped a protocol-control event whose sender could not be verified', {
            roomId: event.roomId, eventId: String(event.eventId), epoch: event.epoch
        });
        this._rememberEvent(event, sessionLease);
    }

    async _hasRemovedSenderEvidence(event, lease) {
        const recordKey = RETAINED_HISTORY_UNAVAILABLE_PREFIX + [event.roomId, event.mlsGroupId, String(event.eventId)].join(':');
        const [entry] = await readConversationCacheEntries(lease.worker, [recordKey]);
        this._assertSessionLease(lease, 'after removed-sender evidence read');
        return entry.status === 'found' && [MLS_SENDER_REMOVED_CODE, MLS_SENDER_MISMATCH_CODE].includes(entry.record.code) ? entry.record.code : null;
    }

    async _publishRemovedSenderLiveEvent(event, error, sessionLease) {
        this.logger.client.debug?.('[ConversationCryptoManager] live room event sender could not be verified', {
            roomId: event.roomId, eventId: String(event.eventId), epoch: event.epoch, code: error.code
        });
        const code = unavailableSenderCode(error);
        await this._recordUnavailableHistoryEvent(event, code, sessionLease);
        this._rememberEvent(event, sessionLease);
        const row = this._senderRemovedRow(event, code);
        if (row) await this._publishConversationEvent('newChatMessage', row, 'response', sessionLease);
    }

    _senderRemovedRow(event, code) {
        if (!SENDER_REMOVED_ROW_EVENT_TYPES.has(event.visibleEventType)) {
            this.logger?.client?.debug?.('[ConversationCryptoManager] dropped a mutation from a removed sender device', {
                roomId: event.roomId, eventId: String(event.eventId), visibleEventType: event.visibleEventType
            });
            return null;
        }
        const decryptionState = code === MLS_SENDER_MISMATCH_CODE ? SENDER_MISMATCH_DECRYPTION_STATE : SENDER_REMOVED_DECRYPTION_STATE;
        const row = buildSenderRemovedMessageDto({ event, decryptionState });
        const validation = validateSenderEnvelope('newChatMessage', row);
        if (!validation.accepted) {
            throw new Error(`[ConversationCryptoManager] removed-sender row failed the ChatMessageDTO contract: ${validation.reason}`);
        }
        return row;
    }

    _recordSkippedHistoricalForwardSecrecyLossEvent(event, error) {
        this._diagnosticsRecorder.recordSkippedHistoricalForwardSecrecyLossEvent(event, error);
        this._rememberEvent(event);
    }

    _rememberProtocolControlNoticeDiagnostic(notice) {
        this._diagnosticsRecorder.rememberProtocolControlNoticeDiagnostic(notice);
    }

    _rememberRoomSecurityNoticeDiagnostic(notice) {
        this._diagnosticsRecorder.rememberRoomSecurityNoticeDiagnostic(notice);
    }

    _recordInboundEncryptedEvent() {
        this._diagnosticsRecorder.recordInboundEncryptedEvent();
    }

    _recordInboundProtocolControlEvent() {
        this._diagnosticsRecorder.recordInboundProtocolControlEvent();
    }

    _recordInboundEncryptedFileUpload() {
        this._diagnosticsRecorder.recordInboundEncryptedFileUpload();
    }

    _recordIdentityChangeReplay(summary) {
        this._diagnosticsRecorder.recordIdentityChangeReplay(summary);
    }

    _identity() {
        const manager = this.getDeviceIdentityManager();
        if (!manager || typeof manager.getReadyScope !== 'function' || typeof manager.getWorkerClient !== 'function') {
            throw new Error('[ConversationCryptoManager] DeviceIdentityManager is unavailable');
        }
        const scope = manager.getReadyScope();
        const worker = manager.getWorkerClient();
        if (
            !worker ||
            typeof worker.encryptApplicationEvent !== 'function' ||
            typeof worker.decryptApplicationEvents !== 'function'
        ) {
            throw new Error('[ConversationCryptoManager] E2EE MLS worker is unavailable');
        }
        return { scope, worker };
    }

    _mlsGroupManager() {
        const manager = this.getMLSGroupManager();
        if (!manager || typeof manager.ensureRoomConversationGroup !== 'function') {
            throw new Error('[ConversationCryptoManager] MLSGroupManager is unavailable');
        }
        return manager;
    }

    _currentUser() {
        return normalizeCurrentUser(this.getCurrentUser());
    }

    _base(scope) {
        return Object.freeze({
            serverProfileId: requireString(scope.serverProfileId, 'scope.serverProfileId'),
            protocol: E2EE_PROTOCOL,
            ciphersuite: E2EE_CIPHERSUITE,
            mlsProtocolVersion: E2EE_MLS_PROTOCOL_VERSION
        });
    }




















    async _request(event, data, expectedEvent, requestOptions = {}) {
        let response = null;
        try {
            response = await this.socketGateway.request(event, data, {
                owner: this.source,
                ...requestOptions
            });
        } catch (error) {
            if (requestOptions.connectionLease !== undefined && this.socketGateway.isOwnedConnectionCancellation(error, requestOptions.connectionLease)) {
                throw markExpectedPrecondition(error);
            }
            const roomId = data?.roomId ?? data?.groupContext?.roomId ?? data?.authenticatedData?.roomId ?? '(missing)';
            const wrapped = new Error(`[ConversationCryptoManager] ${event} failed for roomId=${String(roomId)}: ${error?.message || String(error)}`);
            wrapped.cause = error;
            if (typeof error?.code === 'string' && error.code) {
                wrapped.code = error.code;
            } else {
                const timeout = /^WebSocket callback timed out after [1-9][0-9]*ms \(id: [^,)]+, event: ([A-Za-z0-9]+)\)$/u.exec(error?.message ?? '');
                if (timeout?.[1] === event && Object.hasOwn(SOCKET_REPLY_DEADLINE_CODES, event)) {
                    wrapped.code = SOCKET_REPLY_DEADLINE_CODES[event];
                }
            }
            if (error?.details !== undefined && error?.details !== null) {
                wrapped.details = error.details;
            }
            if (requestOptions.connectionLease && isRoomCatchUpServerRefusal(error)
                && this.socketGateway.isOwnedRequestRejection(error, requestOptions.connectionLease, event)) markExpectedPrecondition(wrapped);
            throw wrapped;
        }
        requirePlainObject(response, 'socket response');
        if (requireString(response.event, 'socket response.event') !== expectedEvent) {
            throw new Error(`[ConversationCryptoManager] expected ${expectedEvent} response`);
        }
        return requirePlainObject(response.data, 'socket response.data');
    }

    async _publishConversationEvent(event, data, direction = 'push', sessionLease = null) {
        if (sessionLease) {
            this._assertSessionLease(sessionLease, 'before conversation publication');
        }
        if (typeof this.socketGateway.publishInboundEvent !== 'function') {
            throw new Error('[ConversationCryptoManager] socketGateway.publishInboundEvent is required');
        }
        const connectionGeneration = this.socketGateway.getState().connectionGeneration;
        await this.socketGateway.publishInboundEvent({
            event,
            direction,
            data,
            receivedAt: new Date().toISOString(),
            source: this.source,
            sourceDomain: 'conversation'
        }, {
            connectionGeneration
        });
        if (sessionLease) {
            this._assertSessionLease(sessionLease, 'after conversation publication');
        }
        this._recordPublished();
    }









    _rememberRoomSequence(roomId, mlsGroupId, sequence) {
        this._ensureRoomRetirementSubscription(roomId);
        let progress = this._deliveryProgressByRoomId.get(roomId);
        if (!progress || progress.mlsGroupId !== mlsGroupId) {
            progress = { mlsGroupId, observedSequence: 0, replayAfterSequence: null };
            this._deliveryProgressByRoomId.set(roomId, progress);
        }
        if (sequence > progress.observedSequence) {
            if (progress.observedSequence > 0 && sequence > progress.observedSequence + 1
                && progress.replayAfterSequence === null) {
                progress.replayAfterSequence = progress.observedSequence;
            }
            progress.observedSequence = sequence;
        }
        return progress;
    }

    _rememberEvent(event, sessionLease = null) {
        if (sessionLease) {
            this._assertSessionLease(sessionLease, 'before sequence effect');
        }
        const cachedGroup = this._mlsGroupManager().getCachedRoomConversationMlsState(event.roomId)?.group;
        if (cachedGroup && cachedGroup.mlsGroupId !== event.mlsGroupId) return;
        const progress = this._deliveryProgressByRoomId.get(event.roomId);
        if (!cachedGroup && progress && progress.mlsGroupId !== event.mlsGroupId) return;
        this._rememberRoomSequence(event.roomId, event.mlsGroupId, event.groupSequence);
    }

    // The envelope columns (groupSequence above all) are server-mutable; the
    // AAD copy is what the sender authenticated. Pinning the envelope to the
    // AAD makes envelope tampering a hard failure instead of silently skewed
    // sequence bookkeeping — for application events the AAD is additionally
    // AEAD-verified by decrypt, and for mls_commit events the engine
    // byte-compares it against the commit's signed FramedContent
    // authenticated_data at apply, so a forged AAD cannot pass either.
    _assertEventMatchesAuthenticatedData(stored, aad, label) {
        for (const field of [
            'serverProfileId',
            'roomId',
            'mlsGroupId',
            'groupSequence',
            'epoch',
            'eventKind',
            'visibleEventType',
            'visibleTargetEventId',
            'visibleTargetAttachmentId',
            'senderUserId',
            'senderDeviceId',
            'clientEventId',
            'createdAt'
        ]) {
            if (aad[field] !== stored[field]) {
                if (field === 'senderUserId' || field === 'senderDeviceId') {
                    throw createSenderMismatchError(`[ConversationCryptoManager] ${label} authenticatedData.${field} does not match event`);
                }
                throw new Error(`[ConversationCryptoManager] ${label} authenticatedData.${field} does not match event`);
            }
        }
    }
    _assertApplicationMatchesAuthenticatedData(application, aad, label) {
        if (application.visibleEventType !== aad.visibleEventType) {
            throw new Error(`[ConversationCryptoManager] ${label} decrypted visibleEventType does not match authenticatedData`);
        }
        const payload = requirePlainObject(application.payload, `${label}.payload`);
        const targetEventValue = application.visibleEventType === 'attachment.add'
            || application.visibleEventType === 'attachment.delete'
            ? payload.messageId
            : payload.targetEventId;
        const targetEventId = targetEventValue === null || targetEventValue === undefined
            ? null
            : requireSafeInteger(Number(targetEventValue), `${label}.targetEventId`, { min: 1 });
        if (targetEventId !== aad.visibleTargetEventId) {
            throw new Error(`[ConversationCryptoManager] ${label} decrypted target event does not match authenticatedData`);
        }
        const targetAttachmentId = application.visibleEventType === 'attachment.add'
            || application.visibleEventType === 'attachment.delete'
            ? requireString(payload.attachmentId, `${label}.attachmentId`)
            : null;
        if (targetAttachmentId !== aad.visibleTargetAttachmentId) {
            throw new Error(`[ConversationCryptoManager] ${label} decrypted attachment target does not match authenticatedData`);
        }
    }


    _recordRejectedApplicationStructure({ event, source, inspection }) {
        this._diagnosticsRecorder.recordRejectedApplicationStructure({ event, source, inspection });
        this.logger?.client?.debug?.('[ConversationCryptoManager] rejected structurally invalid decrypted application', {
            roomId: event?.roomId || null,
            eventId: event?.eventId === null || event?.eventId === undefined ? null : String(event.eventId),
            groupSequence: event?.groupSequence ?? null,
            source,
            reason: inspection.reason,
            path: inspection.violation?.path ?? inspection.forbiddenAliases[0] ?? null
        });
    }

    _acceptDecryptedApplicationPayload(payload, event, source) {
        const inspection = inspectChatDtoStructure(payload);
        if (inspection.accepted) {
            return true;
        }
        this._recordRejectedApplicationStructure({ event, source, inspection });
        return false;
    }

    async _decryptStoredEvent(event, options = {}) {
        const stored = normalizeStoredEvent(event);
        if (stored.eventKind !== APPLICATION_EVENT_KIND || !stored.visibleEventType) {
            return null;
        }
        const sessionLease = options.sessionLease || this._captureSessionLease(stored.roomId);
        this._assertSessionLease(sessionLease, 'before single event envelope validation');
        if (stored.recipientDeviceId !== null && stored.recipientDeviceId !== sessionLease.deviceId) {
            throw new Error('[ConversationCryptoManager] encrypted application recipient does not own this event');
        }
        const aad = parseStoredAuthenticatedData(stored.authenticatedData, 'event.authenticatedData');
        this._assertEventMatchesAuthenticatedData(stored, aad, 'event');
        const persistenceContext = this._leasePersistenceContext(sessionLease, options.signal || null);
        const result = await this._decryptedEventCache.runSingleFlight(stored, persistenceContext, async () => {
            persistenceContext.assertCurrent('single decrypt operation start');
            const restored = await this._decryptedEventCache.restoreApplication(stored, persistenceContext);
            if (restored) {
                this._assertApplicationMatchesAuthenticatedData(restored, aad, 'restored application');
                return restored;
            }
            const context = options.context || this._roomContextResolver.local(stored.roomId);
            const { scope, worker } = context;
            let localGroupState = null;
            if (typeof worker.hasGroupState === 'function') {
                localGroupState = await worker.hasGroupState({
                    deviceId: scope.deviceId,
                    mlsGroupId: stored.mlsGroupId
                }, { roomId: stored.roomId });
                this._assertSessionLease(sessionLease, 'after single decrypt group-state read');
            }
            let decrypted = null;
            try {
                if (options.operationTiming) {
                    options.operationTiming.decryptStartedAtMs = Date.now();
                }
                const decryptResult = await worker.decryptApplicationEvents({
                    events: [{
                        eventId: String(stored.eventId),
                        deviceId: scope.deviceId,
                        roomId: stored.roomId,
                        mlsGroupId: stored.mlsGroupId,
                        mlsMessage: stored.mlsMessage,
                        aad,
                        identityAuthority: requirePlainObject(
                            stored.replayPreparedContext.identityAuthority,
                            'event.replayPreparedContext.identityAuthority'
                        )
                    }]
                });
                this._assertSessionLease(sessionLease, 'after single event decrypt');
                const outcome = normalizeExactDecryptOutcomes(
                    decryptResult,
                    [String(stored.eventId)],
                    'single decrypt result'
                ).get(String(stored.eventId));
                if (outcome.status === 'failed') {
                    throw errorFromDecryptOutcome(outcome);
                }
                decrypted = outcome.decrypted;
                if (options.operationTiming) {
                    options.operationTiming.decryptFinishedAtMs = Date.now();
                    options.operationTiming.status = 'PASS';
                    options.operationTiming.errorCode = null;
                }
            } catch (error) {
                if (options.operationTiming) {
                    options.operationTiming.decryptFinishedAtMs = Date.now();
                    options.operationTiming.status = 'FAIL';
                    options.operationTiming.errorCode = error?.code || null;
                }
                const decryptError = error instanceof Error ? error : new Error(String(error), { cause: error });
                decryptError.context = {
                    eventId: stored.eventId,
                    roomId: stored.roomId,
                    eventEpoch: stored.epoch,
                    aadEpoch: Number(aad.epoch),
                    serverGroupEpoch: context.group ? Number(context.group.epoch) : null,
                    localGroupEpoch: localGroupState?.epoch ?? null,
                    hasLocalGroupState: localGroupState?.hasGroupState === true
                };
                throw decryptError;
            }
            const plaintext = parseJson(requireString(decrypted.plaintextJson, 'decrypted.plaintextJson'), 'decrypted.plaintextJson');
            requirePlainObject(plaintext, 'decrypted application event');
            if (requireString(plaintext.version, 'decrypted.version') !== APPLICATION_EVENT_PLAINTEXT_VERSION) {
                throw new Error('[ConversationCryptoManager] decrypted application event version is not supported');
            }
            const payload = requirePlainObject(plaintext.payload, 'decrypted.payload');
            if (!this._acceptDecryptedApplicationPayload(payload, stored, 'fresh-single-decrypt')) {
                return null;
            }
            const application = Object.freeze({
                event: stored,
                visibleEventType: requireString(plaintext.visibleEventType, 'decrypted.visibleEventType'),
                payload
            });
            this._assertApplicationMatchesAuthenticatedData(application, aad, 'decrypted application');
            if (options.operationTiming) {
                options.operationTiming.inboundPersistStartedAtMs = Date.now();
            }
            const remembered = await this._decryptedEventCache.rememberAndPersistApplication(application, persistenceContext);
            if (options.operationTiming) {
                options.operationTiming.inboundPersistFinishedAtMs = Date.now();
            }
            this._diagnosticsRecorder.recordDecryptedEvents(1);
            return remembered;
        });
        if (result) {
            this._assertApplicationMatchesAuthenticatedData(result, aad, 'single decrypt result');
        }
        return result;
    }

    async decryptRoomCatchUpApplications({ roomId, mlsGroupId, scope, worker, events, retainedHistory = false }) {
        const sessionLease = this._captureSessionLease(requireString(roomId, 'roomId'));
        if (scope.deviceId !== sessionLease.deviceId || worker !== sessionLease.worker) throw createStaleSessionOperationError('room catch-up decrypt scope', { kind: 'identity', sessionGeneration: sessionLease.generation, roomId: sessionLease.roomLease.roomId, roomGeneration: sessionLease.roomLease.generation });
        const addressed = requireArray(events, 'room catch-up events').map(event => normalizeStoredEvent(event));
        const applications = addressed.filter(stored => !this._attachmentUploads.isRetiredEvent(stored));
        for (const stored of applications) {
            if (stored.eventKind !== APPLICATION_EVENT_KIND || stored.roomId !== roomId || stored.mlsGroupId !== mlsGroupId || stored.retractedAt !== null) {
                throw new Error('[ConversationCryptoManager] room catch-up decrypt received a non-application event');
            }
        }
        const cached = retainedHistory && applications.length > 0
            ? await this._decryptedEventCache.readApplicationRecords(applications, this._leasePersistenceContext(sessionLease)) : [];
        const { results, failures } = applications.length === 0 ? { results: new Map(), failures: new Map() }
            : await this._decryptStoredEvents(applications, { roomId, scope, worker }, sessionLease, null);
        const reported = [];
        for (const [eventId, error] of failures) {
            if (!retainedHistory && !isHistoricalApplicationForwardSecrecyLoss(error) && isTerminalRoomMlsLocalReadError(error)) throw roomMlsLocalStateLostFrom(error, { roomId, mlsGroupId, reason: `room-catch-up-decrypt-event-${eventId}` });
            reported.push(Object.freeze({ eventId, epoch: applications.find(stored => String(stored.eventId) === eventId).epoch,
                code: String(error?.code ?? 'decrypt_failed'), message: String(error?.message ?? error) }));
        }
        const result = { decryptedCount: [...results.values()].filter(Boolean).length, failures: Object.freeze(reported) };
        if (retainedHistory) result.outcomes = Object.freeze(addressed.map(stored => applicationOutcome({ eventId: stored.eventId,
            application: results.get(String(stored.eventId)), failure: failures.get(String(stored.eventId)),
            settled: this._attachmentUploads.isRetiredEvent(stored) ? 'retired-attachment' : results.get(String(stored.eventId)) && cached[applications.indexOf(stored)].status === 'found' ? 'durable-decrypted-cache' : null
        })));
        return Object.freeze(result);
    }

    async _decryptStoredEvents(events, context, sessionLease = null, signal = null) {
        const lease = sessionLease || this._captureSessionLease(context.roomId ?? events[0]?.roomId ?? null);
        const persistenceContext = this._leasePersistenceContext(lease, signal);
        const results = new Map();
        const failures = new Map();
        const candidates = [];
        const authenticatedDataByEventId = new Map();
        const decryptSources = { memoryHits: 0, diskHits: 0, freshDecrypts: 0 };
        const durableEventIds = [];
        let adoptedSenderCustody = false;
        for (const event of events) {
            this._assertSessionLease(lease, 'before batch event envelope validation');
            const stored = normalizeStoredEvent(event);
            const eventKey = String(stored.eventId);
            if (stored.eventKind !== APPLICATION_EVENT_KIND || !stored.visibleEventType) {
                results.set(eventKey, null);
                continue;
            }
            if (stored.recipientDeviceId !== null && stored.recipientDeviceId !== lease.deviceId) {
                throw new Error('[ConversationCryptoManager] encrypted batch application recipient does not own this event');
            }
            const aad = parseStoredAuthenticatedData(stored.authenticatedData, 'event.authenticatedData');
            try {
                this._assertEventMatchesAuthenticatedData(stored, aad, 'event');
            } catch (error) {
                if (!isSenderMismatchApplicationError(error)) throw error;
                failures.set(eventKey, error);
                continue;
            }
            authenticatedDataByEventId.set(eventKey, aad);
            if (this._decryptedEventCache.getApplicationForEvent(stored)) {
                decryptSources.memoryHits += 1;
            }
            candidates.push(stored);
        }
        const claimedResults = await this._decryptedEventCache.runBatchSingleFlight(
            candidates,
            persistenceContext,
            async (claimedEvents) => {
                const applications = new Map();
                const claimFailures = new Map();
                const records = await this._decryptedEventCache.readApplicationRecords(
                    claimedEvents,
                    persistenceContext
                );
                const toDecrypt = [];
                for (let index = 0; index < claimedEvents.length; index += 1) {
                    const stored = claimedEvents[index];
                    const envelope = requirePlainObject(
                        records[index],
                        `decrypted application conversation cache records[${index}]`
                    );
                    if (this._decryptedEventCache.ownsSenderApplication(stored)) {
                        let adopted = null;
                        try {
                            adopted = await this._decryptedEventCache.adoptSenderCustody(stored, persistenceContext);
                            if (adopted) {
                                this._assertApplicationMatchesAuthenticatedData(
                                    adopted, authenticatedDataByEventId.get(String(stored.eventId)), 'batch sender custody application'
                                );
                                applications.set(String(stored.eventId), adopted);
                                durableEventIds.push(stored.eventId);
                                adoptedSenderCustody = true;
                                decryptSources.diskHits += 1;
                            }
                        } catch (error) {
                            if (isWorkerLossError(error) || isReportedWorkerLossError(error)) throw error;
                            this._assertSessionLease(lease, 'after batch sender custody failure', error);
                            claimFailures.set(String(stored.eventId), error);
                            continue;
                        }
                        if (adopted) continue;
                    }
                    if (envelope.status === 'set-aside') {
                        claimFailures.set(String(stored.eventId), conversationCacheSetAsideError());
                        continue;
                    }
                    if (envelope.record === null) {
                        toDecrypt.push(stored);
                        continue;
                    }
                    decryptSources.diskHits += 1;
                    const adopted = await this._decryptedEventCache.adoptApplicationRecord(
                        stored,
                        envelope.record,
                        persistenceContext
                    );
                    if (!adopted) {
                        toDecrypt.push(stored);
                        continue;
                    }
                    this._assertApplicationMatchesAuthenticatedData(
                        adopted,
                        authenticatedDataByEventId.get(String(stored.eventId)),
                        'batch restored application'
                    );
                    applications.set(String(stored.eventId), adopted);
                }
                if (toDecrypt.length === 0) {
                    return { applications, failures: claimFailures };
                }
                decryptSources.freshDecrypts += toDecrypt.length;
                const { scope, worker } = context;
                this._assertSessionLease(lease, 'before batch application decrypt');
                const requestedEventIds = toDecrypt.map((stored) => String(stored.eventId));
                const decryptResult = await worker.decryptApplicationEvents({
                    events: toDecrypt.map((stored) => ({
                        eventId: String(stored.eventId),
                        deviceId: scope.deviceId,
                        roomId: stored.roomId,
                        mlsGroupId: stored.mlsGroupId,
                        mlsMessage: stored.mlsMessage,
                        aad: authenticatedDataByEventId.get(String(stored.eventId)),
                        identityAuthority: requirePlainObject(
                            stored.replayPreparedContext.identityAuthority,
                            'event.replayPreparedContext.identityAuthority'
                        )
                    }))
                });
                this._assertSessionLease(lease, 'after batch application decrypt');
                const outcomes = normalizeExactDecryptOutcomes(
                    decryptResult,
                    requestedEventIds,
                    'batch decrypt result'
                );
                const freshApplications = [];
                for (const stored of toDecrypt) {
                    const eventId = String(stored.eventId);
                    const outcome = outcomes.get(eventId);
                    if (outcome.status === 'failed') {
                        claimFailures.set(eventId, errorFromDecryptOutcome(outcome));
                        continue;
                    }
                    try {
                        const decrypted = outcome.decrypted;
                        const plaintext = parseJson(
                            decrypted.plaintextJson,
                            'decrypted.plaintextJson'
                        );
                        requirePlainObject(plaintext, 'decrypted application event');
                        if (requireString(plaintext.version, 'decrypted.version') !== APPLICATION_EVENT_PLAINTEXT_VERSION) {
                            throw new Error('[ConversationCryptoManager] decrypted application event version is not supported');
                        }
                        const payload = requirePlainObject(plaintext.payload, 'decrypted.payload');
                        if (!this._acceptDecryptedApplicationPayload(payload, stored, 'fresh-batch-decrypt')) {
                            continue;
                        }
                        const application = Object.freeze({
                            event: stored,
                            visibleEventType: requireString(plaintext.visibleEventType, 'decrypted.visibleEventType'),
                            payload
                        });
                        this._assertApplicationMatchesAuthenticatedData(
                            application,
                            authenticatedDataByEventId.get(eventId),
                            'batch decrypted application'
                        );
                        freshApplications.push(application);
                    } catch (error) {
                        claimFailures.set(eventId, error);
                    }
                }
                const remembered = freshApplications.length > 0
                    ? await this._decryptedEventCache.rememberAndPersistApplications(
                        freshApplications,
                        persistenceContext
                    )
                    : new Map();
                for (const application of remembered.values()) {
                    applications.set(String(application.event.eventId), application);
                    durableEventIds.push(application.event.eventId);
                }
                this._diagnosticsRecorder.recordDecryptedEvents(freshApplications.length);
                return { applications, failures: claimFailures };
            }
        );
        for (const [eventKey, failure] of claimedResults.failures) {
            failures.set(eventKey, failure);
        }
        for (const [eventKey, application] of claimedResults.results) {
            results.set(eventKey, application);
            if (application) {
                this._assertApplicationMatchesAuthenticatedData(
                    application,
                    authenticatedDataByEventId.get(eventKey),
                    'batch decrypt result'
                );
            }
        }
        if (adoptedSenderCustody) await this._publishOutboxState(lease, [candidates[0].roomId]);
        if (durableEventIds.length > 0) this._notifyDurableApplications(candidates[0].roomId, Math.min(...durableEventIds));
        this.logger?.client?.debug?.('[ConversationCryptoManager] stored event decrypt sources', {
            roomId: candidates[0]?.roomId || null,
            eventCount: events.length,
            ...decryptSources
        });
        return { results, failures };
    }

    async _decryptProtocolControlEvent(event, options = {}) {
        const stored = normalizeStoredEvent(event);
        if (stored.eventKind !== ROOM_MLS_KEY_CHANGE_NOTICE_EVENT_KIND || stored.visibleEventType !== null) {
            return null;
        }
        const sessionLease = options.sessionLease || this._captureSessionLease(stored.roomId);
        const persistenceContext = this._leasePersistenceContext(sessionLease, options.signal || null);
        this._assertSessionLease(sessionLease, 'before protocol-control envelope validation');
        const claimedSender = decodeBase64UrlJson(stored.authenticatedData, 'protocolControlEvent.authenticatedData');
        if (claimedSender.senderUserId !== stored.senderUserId || claimedSender.senderDeviceId !== stored.senderDeviceId) {
            throw createSenderMismatchError('[ConversationCryptoManager] protocol-control notice AAD sender does not match the stored event');
        }
        const aad = normalizeProtocolControlAuthenticatedData(stored);
        const cached = this._decryptedEventCache.getProtocolControlForEvent(stored);
        if (cached) {
            return cached;
        }
        const context = options.context || this._roomContextResolver.local(stored.roomId);
        const restored = await this._decryptedEventCache.restoreProtocolControl(stored, persistenceContext);
        if (restored) {
            return restored;
        }
        let plaintext = null;
        if (stored.senderDeviceId === context.scope.deviceId) {
            if (typeof context.mlsGroupManager.getLocalRoomMlsDeviceNoticePlaintextForEvent !== 'function') {
                throw new Error('[ConversationCryptoManager] MLSGroupManager.getLocalRoomMlsDeviceNoticePlaintextForEvent is required for self-authored device_notice');
            }
            plaintext = context.mlsGroupManager.getLocalRoomMlsDeviceNoticePlaintextForEvent(stored);
            if (plaintext) {
                plaintext = normalizeKeyChangeNoticePlaintext(plaintext, 'cached protocol-control event');
            }
        }
        if (!plaintext) {
            const decryptResult = await context.worker.decryptApplicationEvents({
                events: [{
                    eventId: String(stored.eventId),
                    deviceId: context.scope.deviceId,
                    roomId: stored.roomId,
                    mlsGroupId: stored.mlsGroupId,
                    mlsMessage: stored.mlsMessage,
                    aad,
                    identityAuthority: requirePlainObject(
                        stored.replayPreparedContext.identityAuthority,
                        'event.replayPreparedContext.identityAuthority'
                    )
                }]
            });
            this._assertSessionLease(sessionLease, 'after protocol-control decrypt');
            const outcome = normalizeExactDecryptOutcomes(
                decryptResult,
                [String(stored.eventId)],
                'protocol-control decrypt result'
            ).get(String(stored.eventId));
            if (outcome.status === 'failed') {
                throw errorFromDecryptOutcome(outcome);
            }
            plaintext = normalizeKeyChangeNoticePlaintext(
                parseJson(outcome.decrypted.plaintextJson, 'decrypted.plaintextJson'),
                'decrypted protocol-control event'
            );
        }
        if (plaintext.payload.senderUserId !== stored.senderUserId || plaintext.payload.senderDeviceId !== stored.senderDeviceId) {
            throw createSenderMismatchError('[ConversationCryptoManager] protocol-control notice payload sender does not match the stored event');
        }
        if (
            plaintext.payload.serverProfileId !== stored.serverProfileId ||
            plaintext.payload.roomId !== stored.roomId ||
            plaintext.payload.mlsGroupId !== stored.mlsGroupId
        ) {
            throw new Error('[ConversationCryptoManager] protocol-control notice payload does not match stored event');
        }
        const protocolControl = Object.freeze({
            event: stored,
            reason: plaintext.reason,
            visibleNotice: plaintext.visibleNotice,
            payload: plaintext.payload
        });
        const remembered = await this._decryptedEventCache.rememberAndPersistProtocolControl(
            protocolControl,
            persistenceContext
        );
        this._assertSessionLease(sessionLease, 'before protocol-control diagnostic effect');
        this._rememberProtocolControlNoticeDiagnostic(Object.freeze({
            roomId: stored.roomId,
            eventId: String(stored.eventId),
            reason: plaintext.reason,
            userIdentityGeneration: plaintext.payload.userIdentityGeneration
        }));
        return remembered;
    }


    async _fetchRoomSecurityNotices({ roomId, scope, afterNoticeId = null, limit = 100 }) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const normalizedScope = scope || this._identity().scope;
        const notices = [];
        let cursor = afterNoticeId === null ? null : requireString(afterNoticeId, 'afterNoticeId');
        let hasMore = false;
        do {
            const data = await this._request('e2eeGetRoomSecurityNotices', {
                serverProfileId: requireString(normalizedScope.serverProfileId, 'scope.serverProfileId'),
                roomId: normalizedRoomId,
                requesterDeviceId: requireString(normalizedScope.deviceId, 'scope.deviceId'),
                afterNoticeId: cursor,
                limit
            }, RESPONSE_EVENTS.roomSecurityNotices);
            if (
                data.serverProfileId !== normalizedScope.serverProfileId ||
                data.roomId !== normalizedRoomId ||
                data.requesterDeviceId !== normalizedScope.deviceId
            ) {
                throw new Error('[ConversationCryptoManager] room security notices response does not match request');
            }
            const page = requireArray(data.notices, 'room security notices');
            for (const [index, notice] of page.entries()) {
                notices.push(requireRoomSecurityNotice(notice, `roomSecurityNotices[${index}]`));
            }
            if (typeof data.hasMore !== 'boolean') {
                throw new Error('[ConversationCryptoManager] room security notices hasMore must be boolean');
            }
            hasMore = data.hasMore;
            if (hasMore && page.length === 0) {
                throw new Error('[ConversationCryptoManager] room security notice pagination cannot continue from an empty page');
            }
            cursor = page.length > 0 ? page[page.length - 1].noticeId : cursor;
        } while (hasMore);
        return Object.freeze(notices);
    }

    async _publishRoomSecurityNotice(notice, direction = 'push', sessionLease = null) {
        if (sessionLease) {
            this._assertSessionLease(sessionLease, 'before security notice publication');
        }
        const normalized = requireRoomSecurityNotice(notice, 'roomSecurityNotice');
        this._rememberRoomSecurityNoticeDiagnostic(normalized);
        if (this._publishedRoomSecurityNoticeIds.has(normalized.noticeId)) {
            return false;
        }
        this._publishedRoomSecurityNoticeIds.set(normalized.noticeId, normalized.roomId);
        await this._publishConversationEvent(
            'newChatMessage',
            buildRoomSecurityNoticeMessageDto(serverRoomSecurityNoticeRow(normalized)),
            direction,
            sessionLease
        );
        return true;
    }

    async _publishProtocolControlNotice(protocolControl, direction = 'push', sessionLease = null) {
        const dto = buildProtocolControlMessageDto(protocolControl);
        await this._publishConversationEvent(
            protocolControl.event.senderDeviceId === this._identity().scope.deviceId ? 'chatMessageSent' : 'newChatMessage',
            dto,
            direction,
            sessionLease
        );
    }

    _recordSetAsideSenderRow({ event, eventName, direction, setAside }) {
        this._diagnosticsRecorder.recordSetAsideSenderRow({ event, eventName, direction, setAside });
        this.logger.client.warn('[ConversationCryptoManager] Conversation row set aside', {
            roomId: event.roomId,
            rowId: String(event.eventId),
            eventName,
            direction,
            reason: setAside.reason
        });
    }

    _recordSetAsideSenderMutation({ event, eventName, direction, setAside }) {
        this._diagnosticsRecorder.recordSetAsideSenderMutation({ event, eventName, direction, setAside });
        this.logger.client.warn('[ConversationCryptoManager] Conversation mutation set aside', {
            roomId: event.roomId,
            mutationId: String(event.eventId),
            targetEventId: event.visibleTargetEventId === null ? null : String(event.visibleTargetEventId),
            eventName,
            direction,
            reason: setAside.reason
        });
    }

    _projectSenderMutation({ event, eventName, built, direction }) {
        const validation = built.status === 'refused'
            ? { accepted: false, reason: 'payload-refused', errors: [built.refusal.message] }
            : validateSenderEnvelope(eventName, built.data);
        if (validation.accepted) return { eventName, data: built.data };
        const setAside = Object.freeze({ reason: validation.reason, errors: validation.errors });
        this._recordSetAsideSenderMutation({ event, eventName, direction, setAside });
        return { eventName, data: null, setAside };
    }

    _ownCommittedDto(application) {
        const envelope = this._applicationToConversationEnvelope(application, 'response');
        if (envelope.data === null) {
            throw new Error(`[ConversationCryptoManager] own ${application.visibleEventType} failed the chat DTO contract`);
        }
        return envelope.data;
    }

    _withRoomMemberDisplayName(event, payload) {
        const memberName = this._roomMemberNamesByRoomId.get(event.roomId)?.get(event.senderUserId);
        return memberName === undefined ? payload : { ...payload, userDisplayName: memberName };
    }

    async _loadRoomMemberNames(roomId) {
        try {
            const data = await this._request('listRoomMembers', { roomId }, 'roomMembersListed');
            this._roomMemberNamesByRoomId.set(roomId, new Map(requireArray(data.members, 'roomMembersListed.members')
                .map(member => [requireString(member.userId, 'room member userId'), requireString(member.userDisplayName, 'room member userDisplayName')])));
        } catch (error) {
            this.logger.client[isExpectedPreconditionError(error) ? 'debug' : 'warn']('[ConversationCryptoManager] room member list could not be loaded; rows keep the sender-supplied name', {
                roomId, code: error?.code ?? null, message: error?.message ?? String(error)
            });
        }
    }

    _applicationToConversationEnvelope(application, direction) {
        const { event, visibleEventType, payload } = application;
        const aad = parseStoredAuthenticatedData(event.authenticatedData, 'application.event.authenticatedData');
        this._assertEventMatchesAuthenticatedData(event, aad, 'application.event');
        this._assertApplicationMatchesAuthenticatedData(application, aad, 'application');
        const currentDeviceId = this._identity().scope.deviceId;
        if (event.recipientDeviceId !== null && event.recipientDeviceId !== currentDeviceId) {
            throw new Error('[ConversationCryptoManager] application recipient does not own this event');
        }
        const targetEventId = event.visibleTargetEventId === null ? null : String(event.visibleTargetEventId);
        if (visibleEventType === 'message.create') {
            const currentUser = this._currentUser();
            const eventName = event.senderUserId === currentUser.id ? 'chatMessageSent' : 'newChatMessage';
            const rowPayload = this._withRoomMemberDisplayName(event, payload);
            const projection = projectSenderMessageRow(eventName,
                buildSenderRowData(() => buildMessageDto({ event, payload: rowPayload, currentUser })),
                buildSenderRowIdentity({ event, payload: rowPayload, currentUser }));
            if (projection.setAside) this._recordSetAsideSenderRow({ event, eventName, direction, setAside: projection.setAside });
            return { eventName, data: projection.data };
        }
        if (visibleEventType === 'message.edit') {
            return this._projectSenderMutation({
                event,
                direction,
                eventName: 'chatMessageEdited',
                built: buildSenderRowData(() => ({
                    messageId: targetEventId,
                    roomId: event.roomId,
                    message: requireString(payload.message, 'message.edit message'),
                    editedAt: event.createdAt,
                    editedBy: event.senderUserId
                }))
            });
        }
        if (visibleEventType === 'message.delete') {
            return this._projectSenderMutation({
                event,
                direction,
                eventName: 'chatMessageDeleted',
                built: buildSenderRowData(() => ({
                    messageId: targetEventId,
                    roomId: event.roomId,
                    deletedBy: event.senderUserId,
                    deletedAt: event.createdAt
                }))
            });
        }
        if (visibleEventType === MESSAGE_HIDE_EVENT_TYPE) {
            return this._projectSenderMutation({
                event,
                direction,
                eventName: 'chatMessageHidden',
                built: buildSenderRowData(() => {
                    if (event.senderUserId !== this._currentUser().id) {
                        throw new ValidationRefusal('record_invalid', '[ConversationCryptoManager] message.hide is accepted only from this user');
                    }
                    return { messageId: targetEventId, roomId: event.roomId, hiddenBy: event.senderUserId, reason: 'deleted-for-me', hiddenAt: event.createdAt };
                })
            });
        }
        if (visibleEventType === 'poll.create') {
            const currentUser = this._currentUser();
            const eventName = event.senderUserId === currentUser.id ? 'chatMessageSent' : 'newChatMessage';
            const built = buildSenderRowData(() => {
                const question = requireString(payload.question, 'poll.create question');
                const optionTexts = requirePollOptionTexts(payload.options, 'poll.create options');
                const baseDto = buildMessageDto({
                    event,
                    payload: {
                        ...this._withRoomMemberDisplayName(event, payload),
                        message: question,
                        type: 'poll'
                    },
                    currentUser
                });
                return {
                    ...baseDto,
                    pollMetadata: normalizePollMetadataDTO({
                        question,
                        options: optionTexts,
                        multiChoice: payload.multiChoice === true,
                        anonymous: false,
                        hiddenResults: false,
                        expiresAt: typeof payload.expiresAt === 'string' && payload.expiresAt ? payload.expiresAt : null,
                        closed: false,
                        closedAt: null
                    }),
                    pollResults: this._decryptedEventCache.computePollResultsForTarget(event.roomId, String(event.eventId), {
                        optionTexts,
                        multiChoice: payload.multiChoice === true
                    })
                };
            });
            const projection = projectSenderMessageRow(eventName, built,
                buildSenderRowIdentity({ event, payload: { ...payload, message: payload.question }, currentUser }));
            if (projection.setAside) this._recordSetAsideSenderRow({ event, eventName, direction, setAside: projection.setAside });
            return { eventName, data: projection.data };
        }
        if (visibleEventType === 'poll.vote') {
            return this._projectSenderMutation({
                event,
                direction,
                eventName: 'pollVoteUpdate',
                built: buildSenderRowData(() => ({
                    messageId: targetEventId,
                    roomId: event.roomId,
                    forumThreadId: null,
                    success: true,
                    action: 'vote',
                    voterId: event.senderUserId,
                    optionIndex: requireSafeInteger(payload.optionIndex, 'poll.vote optionIndex', { min: 0 }),
                    results: this._decryptedEventCache.computePollResultsForTarget(event.roomId, targetEventId),
                    closedAt: null
                }))
            });
        }
        if (visibleEventType === 'reaction.add' || visibleEventType === 'reaction.remove') {
            return this._projectSenderMutation({
                event,
                direction,
                eventName: visibleEventType === 'reaction.add' ? 'reactionAdded' : 'reactionRemoved',
                built: buildSenderRowData(() => ({
                    messageId: targetEventId,
                    roomId: event.roomId,
                    forumThreadId: null,
                    reaction: requireString(payload.reaction, 'reaction'),
                    userId: event.senderUserId,
                    userDisplayName: requireString(payload.userDisplayName, 'reaction userDisplayName'),
                    count: 1,
                    success: true
                }))
            });
        }
        if (visibleEventType === 'attachment.add') {
            return this._projectSenderMutation({
                event,
                direction,
                eventName: 'messageFileAttached',
                built: buildSenderRowData(() => {
                    const attachmentMetadata = requireExactPlainObject(
                        payload.e2ee,
                        payload.e2ee?.version === ATTACHMENT_MLS_METADATA_VERSION_V2 ? ATTACHMENT_MLS_METADATA_FIELDS_V2 : ATTACHMENT_MLS_METADATA_FIELDS,
                        'attachment.add e2ee'
                    );
                    if (requireString(attachmentMetadata.version, 'attachment.add e2ee.version') !== ATTACHMENT_MLS_METADATA_VERSION
                        && attachmentMetadata.version !== ATTACHMENT_MLS_METADATA_VERSION_V2) {
                        throw new ValidationRefusal('record_invalid', '[ConversationCryptoManager] attachment.add e2ee.version is unsupported');
                    }
                    const attachmentId = requireString(payload.attachmentId, 'attachment.add attachmentId');
                    const messageId = targetEventId;
                    if (requireString(attachmentMetadata.attachmentId, 'attachment.add e2ee.attachmentId') !== attachmentId) {
                        throw new ValidationRefusal('record_invalid', '[ConversationCryptoManager] attachment.add e2ee.attachmentId does not match attachmentId');
                    }
                    if (Number(requireString(attachmentMetadata.messageId, 'attachment.add e2ee.messageId')) !== event.visibleTargetEventId) {
                        throw new ValidationRefusal('record_invalid', '[ConversationCryptoManager] attachment.add e2ee.messageId does not match messageId');
                    }
                    const filename = requireString(attachmentMetadata.filename, 'attachment.add e2ee.filename');
                    const mimeType = requireString(attachmentMetadata.mimeType, 'attachment.add e2ee.mimeType');
                    const plaintextSize = requireSafeInteger(attachmentMetadata.plaintextSize, 'attachment.add e2ee.plaintextSize');
                    requireBase64UrlBytes(attachmentMetadata.attachmentKey, 'attachment.add e2ee.attachmentKey', 32);
                    if (attachmentMetadata.version === ATTACHMENT_MLS_METADATA_VERSION_V2) assertAttachmentStreamMetadata(attachmentMetadata);
                    else requireBase64UrlBytes(attachmentMetadata.fileNonce, 'attachment.add e2ee.fileNonce', 12);
                    const ciphertextSize = requireSafeInteger(attachmentMetadata.ciphertextSize, 'attachment.add e2ee.ciphertextSize', { min: 1 });
                    if (attachmentMetadata.version === ATTACHMENT_MLS_METADATA_VERSION) requireBase64UrlBytes(attachmentMetadata.ciphertextSha256, 'attachment.add e2ee.ciphertextSha256', 32);
                    return {
                        messageId,
                        roomId: event.roomId,
                        uploadedBy: event.senderUserId,
                        uploadedAt: event.createdAt,
                        file: {
                            id: attachmentId,
                            roomId: event.roomId,
                            filename,
                            mimeType,
                            size: plaintextSize,
                            uploadedBy: event.senderUserId,
                            uploadedAt: event.createdAt,
                            hasThumbnail: false,
                            downloadUrl: buildE2eeFileDownloadPath(attachmentId),
                            e2ee: {
                                ...attachmentMetadata,
                                messageId,
                                ciphertextSize,
                                plaintextSize
                            }
                        }
                    };
                })
            });
        }
        if (visibleEventType === 'attachment.delete') {
            return this._projectSenderMutation({
                event,
                direction,
                eventName: 'fileAttachmentDeleted',
                built: buildSenderRowData(() => ({
                    fileId: requireString(payload.attachmentId, 'attachment.delete attachmentId'),
                    filename: requireString(payload.filename, 'attachment.delete filename'),
                    messageId: targetEventId,
                    roomId: event.roomId,
                    deletedBy: event.senderUserId,
                    deletedByName: requireString(payload.deletedByName, 'attachment.delete deletedByName'),
                    deletedAt: event.createdAt,
                }))
            });
        }
        throw new Error(`[ConversationCryptoManager] unsupported encrypted event type: ${visibleEventType}`);
    }

    async _publishApplication(application, direction = 'push', sessionLease = null, wakeOutbox = true) {
        if (sessionLease) {
            this._assertSessionLease(sessionLease, 'before application envelope');
        }
        this._notifyDurableApplications(application.event.roomId, application.event.eventId);
        const envelope = this._applicationToConversationEnvelope(application, direction);
        if (envelope.data === null) return;
        await this._publishConversationEvent(envelope.eventName, envelope.data, direction, sessionLease);
        if (sessionLease && application.event.senderDeviceId === sessionLease.deviceId) {
            await this._publishOutboxState(sessionLease, [application.event.roomId]);
            const records = wakeOutbox
                ? await this._decryptedEventCache.listOutbox(this._leasePersistenceContext(sessionLease), { roomId: application.event.roomId }) : [];
            if (records.some(record => record.disposition === 'pending' && record.intent.parentClientEventId === application.event.clientEventId)) {
                this.resumeOutbox({ roomId: application.event.roomId }).catch(error => {
                    if (sessionLease.generation === this._sessionGeneration) this._recordError(error);
                });
            }
        }
    }

      



    async _deferredPushCatchUp(event, options, run = request => this._mlsGroupManager().catchUpRoomConversationMls(event.roomId, request)) {
        let result;
        try {
            result = await run(options);
            if (result.outcome === 'refused') assertRoomMlsStateResult(result);
            else if (result.outcome !== 'cancelled') return null;
        } catch (error) {
            if (!isExpectedRoomCatchUpFailure(error) && !(staleLeaseRejection(error) && !error.cause)) throw error;
            result = { outcome: 'deferred', code: error.code };
        }
        this.logger.client.debug('[ConversationCryptoManager] Encrypted push catch-up deferred', {
            roomId: event.roomId, eventId: event.eventId, reason: options.reason, code: result.code ?? result.outcome
        });
        return result;
    }

    _readEncryptedEventPush(data) {
        const event = normalizeStoredEvent(requirePlainObject(data, 'e2eeEncryptedRoomEventAvailable.data').event);
        let senderMismatch = null;
        if (event.eventKind === APPLICATION_EVENT_KIND) {
            const aad = parseStoredAuthenticatedData(event.authenticatedData, 'liveEvent.authenticatedData');
            try {
                this._assertEventMatchesAuthenticatedData(event, aad, 'liveEvent');
            } catch (error) {
                if (!isSenderMismatchApplicationError(error)) throw error;
                senderMismatch = error;
            }
        } else if (event.eventKind === 'mls_commit') {
            normalizeCommitStoredAuthenticatedData(event, 'liveCommit.authenticatedData');
        } else if (event.eventKind === ROOM_MLS_KEY_CHANGE_NOTICE_EVENT_KIND) {
            normalizeProtocolControlAuthenticatedData(event);
        } else {
            throw new Error('[ConversationCryptoManager] unsupported encrypted push event kind');
        }
        return { event, senderMismatch };
    }

    _rejectEncryptedEventPush(error, connectionGeneration) {
        if (connectionGeneration !== undefined) this.socketGateway.markIngressFatal(error, {
            source: this.source, operation: 'validate-encrypted-event', eventName: RESPONSE_EVENTS.eventAvailable,
            direction: 'push', connectionGeneration, reason: 'invalid-encrypted-event'
        });
        throw error;
    }

    async _handleEncryptedEventAvailable(data, connectionGeneration) {
        let push;
        try {
            push = this._readEncryptedEventPush(data);
            if (connectionGeneration !== undefined && data.serverProfileId !== push.event.serverProfileId) {
                throw new Error('[ConversationCryptoManager] live event server profile does not match its envelope');
            }
        } catch (error) {
            this._rejectEncryptedEventPush(error, connectionGeneration);
        }
        const { event, senderMismatch } = push;
        const sessionLease = this._captureSessionLease(event.roomId);
        this._assertSessionLease(sessionLease, 'live event start');
        if (event.eventKind === APPLICATION_EVENT_KIND && event.recipientDeviceId !== null && event.recipientDeviceId !== sessionLease.deviceId) {
            this._rejectEncryptedEventPush(new Error('[ConversationCryptoManager] live application recipient does not own this event'), connectionGeneration);
        }
        if (this._attachmentUploads.isRetiredEvent(event)) {
            return null;
        }
        const operationTiming = event.eventKind === APPLICATION_EVENT_KIND && event.visibleEventType
            ? {
                actorRole: 'receiver',
                operationType: event.visibleEventType,
                roomId: event.roomId,
                eventId: String(event.eventId),
                targetEventId: event.visibleTargetEventId ? String(event.visibleTargetEventId) : null,
                clientEventId: event.clientEventId ? String(event.clientEventId) : null,
                inboundHandleStartedAtMs: Date.now(),
                attempts: [],
                status: 'PASS',
                errorCode: null
            }
            : null;
        const progress = this._deliveryProgressByRoomId.get(event.roomId);
        const knownSequence = progress?.mlsGroupId === event.mlsGroupId ? progress.observedSequence : 0;
        if (knownSequence > 0 && (event.groupSequence > knownSequence + 1 || progress.replayAfterSequence !== null)) {
            try {
                const deferred = await this._deferredPushCatchUp(event, { reason: `push-gap-recovery-${event.eventId}`, publish: true },
                    options => this.replayDeliveredRoomEvents(event.roomId, options));
                if (deferred) return deferred;
            } catch (error) {
                if (isUnverifiedUserRootChangeError(error)) {
                    await this._recordUnverifiedUserRootChange(error, {
                        event,
                        operation: 'replayDeliveredRoomEvents',
                        reason: `push-gap-recovery-${String(event.eventId)}`
                    });
                    return;
                }
                if (isTerminalRoomMlsLocalReadError(error) || isOutOfOrderRoomMlsIngressError(error)) {
                    this._recordScopedRoomMlsPushFailure(error, {
                        event,
                        operation: 'replayDeliveredRoomEvents',
                        reason: `push-gap-recovery-${String(event.eventId)}`
                    });
                    return;
                }
                throw error;
            }
            this._assertSessionLease(sessionLease, 'after live gap replay');
            const localAfterReplay = this._deliveryProgressByRoomId.get(event.roomId)?.observedSequence ?? 0;
            this._deliveryGapMonitor.recordPushGap({
                roomId: event.roomId,
                localAfterReplay,
                event
            });
        }
        if (event.eventKind === 'mls_commit') {
            try {
                const deferred = await this._deferredPushCatchUp(event, { reason: `live-mls-commit-${event.eventId}` });
                if (deferred) return deferred;
            } catch (recoveryError) {
                if (isUnverifiedUserRootChangeError(recoveryError)) {
                    await this._recordUnverifiedUserRootChange(recoveryError, { event, operation: 'catchUpRoomConversationMls', reason: `live-mls-commit-${String(event.eventId)}` });
                    return;
                }
                if (!isTerminalRoomMlsLocalReadError(recoveryError)) {
                    throw recoveryError;
                }
                this._recordScopedRoomMlsPushFailure(recoveryError, { event, operation: 'catchUpRoomConversationMls', reason: `live-mls-commit-${String(event.eventId)}` });
                return;
            }
            this._assertSessionLease(sessionLease, 'after live MLS commit catch-up');
            if (this._roomMemberNamesByRoomId.has(event.roomId)) await this._loadRoomMemberNames(event.roomId);
            this._rememberEvent(event, sessionLease);
            this._releaseAwaitingInvitation(event.roomId, sessionLease);
            return;
        }
        if (senderMismatch === null && event.senderDeviceId === sessionLease.deviceId) {
            const completedAttachmentUpload = await this._attachmentUploads.handleEventAvailable(event, 'push');
            this._assertSessionLease(sessionLease, 'after live attachment confirmation');
            if (completedAttachmentUpload || this._decryptedEventCache.getApplicationForEvent(event)) {
                this._rememberEvent(event, sessionLease);
                return;
            }
        }
        if (event.eventKind === APPLICATION_EVENT_KIND && knownSequence === 0) {
            try {
                const deferred = await this._deferredPushCatchUp(event, { reason: `live-first-event-drain-${event.eventId}`, includeCurrentEpoch: true });
                if (deferred) return deferred;
            } catch (recoveryError) {
                if (isUnverifiedUserRootChangeError(recoveryError)) {
                    await this._recordUnverifiedUserRootChange(recoveryError, { event, operation: 'catchUpRoomConversationMls', reason: `live-first-event-drain-${String(event.eventId)}` });
                    return;
                }
                if (!isTerminalRoomMlsLocalReadError(recoveryError)) {
                    throw recoveryError;
                }
                this._recordScopedRoomMlsPushFailure(recoveryError, { event, operation: 'catchUpRoomConversationMls', reason: `live-first-event-drain-${String(event.eventId)}` });
                return;
            }
            this._assertSessionLease(sessionLease, 'after live first-event drain');
        }
        if (senderMismatch !== null) {
            await this._publishRemovedSenderLiveEvent(event, senderMismatch, sessionLease);
            return null;
        }
        let application = null;
        try {
            application = await this._decryptStoredEvent(event, {
                reason: 'encrypted-room-live-event',
                operationTiming,
                sessionLease
            });
        } catch (error) {
            if (error?.code === 'E2EE_STALE_SESSION_OPERATION' || error?.code === 'E2EE_SENDER_CUSTODY_INTEGRITY_FAILED' || isWorkerLossError(error) || isReportedWorkerLossError(error)) {
                throw error;
            }
            if (isUnverifiedUserRootChangeError(error)) {
                await this._recordUnverifiedUserRootChange(error, {
                    event,
                    operation: 'decryptStoredEvent',
                    reason: `live-decrypt-event-${String(event.eventId)}`
                });
                return;
            }
            if (isSetAsideApplicationReceipt(error)) {
                this._rememberEvent(event, sessionLease);
                return;
            }
            if (unavailableSenderCode(error)) {
                await this._publishRemovedSenderLiveEvent(event, error, sessionLease);
                return;
            }
            if (isTerminalRoomMlsLocalReadError(error)) {
                this._recordScopedRoomMlsPushFailure(error, {
                    event,
                    operation: 'decryptStoredEvent',
                    reason: `live-decrypt-event-${String(event.eventId)}`
                });
                return;
            }
            try {
                const deferred = await this._deferredPushCatchUp(event, { reason: `live-decrypt-recovery-${event.eventId}` });
                if (deferred) return deferred;
                this._assertSessionLease(sessionLease, 'after live decrypt recovery', error);
                application = await this._decryptStoredEvent(event, {
                    reason: 'encrypted-room-live-event-retry',
                    operationTiming,
                    sessionLease
                });
            } catch (recoveryError) {
                if (isUnverifiedUserRootChangeError(recoveryError)) {
                    await this._recordUnverifiedUserRootChange(recoveryError, {
                        event,
                        operation: 'decryptStoredEventRecovery',
                        reason: `live-decrypt-recovery-${String(event.eventId)}`
                    });
                    return;
                }
                if (unavailableSenderCode(recoveryError)) {
                    await this._publishRemovedSenderLiveEvent(event, recoveryError, sessionLease);
                    return;
                }
                if (isHistoricalApplicationForwardSecrecyLoss(recoveryError)) {
                    this.logger.client.warn('[ConversationCryptoManager] live room event could not be decrypted', { roomId: event.roomId, eventId: String(event.eventId), epoch: event.epoch });
                    this._recordSkippedHistoricalForwardSecrecyLossEvent(event, recoveryError);
                    return;
                }
                if (!isTerminalRoomMlsLocalReadError(recoveryError)) {
                    throw recoveryError;
                }
                this._recordScopedRoomMlsPushFailure(recoveryError, {
                    event,
                    operation: 'decryptStoredEventRecovery',
                    reason: `live-decrypt-recovery-${String(event.eventId)}`
                });
                return;
            }
        }
        this._rememberEvent(event, sessionLease);
        if (application) {
            if (operationTiming && application.visibleEventType === 'message.create') {
                operationTiming.messageLength = String(application.payload?.message ?? '').length;
            }
            if (operationTiming) {
                operationTiming.inboundPublishStartedAtMs = Date.now();
            }
            await this._publishApplication(application, 'push', sessionLease);
            if (operationTiming) {
                operationTiming.inboundPublishFinishedAtMs = Date.now();
            }
        }
        if (operationTiming) {
            operationTiming.inboundHandleFinishedAtMs = Date.now();
            this._sendPipeline.recordOperationApplicationTiming(operationTiming);
        }
    }

    async _handleEncryptedProtocolControlEventStored(data) {
        const storedEvent = requirePlainObject(data, 'e2eeEncryptedRoomProtocolControlEventStored.data').event;
        const event = normalizeStoredEvent(storedEvent);
        const sessionLease = this._captureSessionLease(event.roomId);
        if (event.eventKind === 'owner_role_transition') {
            const manager = this._mlsGroupManager();
            if (typeof manager.applyOwnerRoleTransitionEvent !== 'function') {
                throw new Error('[ConversationCryptoManager] MLS owner-role transition replay is unavailable');
            }
            try {
                const applied = await manager.applyOwnerRoleTransitionEvent(storedEvent);
                if (applied?.outcome === 'refused') return applied;
                this._assertSessionLease(sessionLease, 'after owner transition apply');
            } catch (error) {
                if (isUnverifiedUserRootChangeError(error)) {
                    await this._recordUnverifiedUserRootChange(error, {
                        event,
                        operation: 'applyOwnerRoleTransitionEvent',
                        reason: `live-owner-transition-${String(event.eventId)}`
                    });
                    return;
                }
                throw error;
            }
            this._rememberEvent(event, sessionLease);
            return;
        }
        let protocolControl = null;
        try {
            protocolControl = await this._decryptProtocolControlEvent(event, {
                reason: 'encrypted-room-protocol-control-live-event',
                allowStaleLocalEpoch: true,
                sessionLease
            });
        } catch (error) {
            if (isUnverifiedUserRootChangeError(error)) {
                await this._recordUnverifiedUserRootChange(error, {
                    event,
                    operation: 'decryptProtocolControlEvent',
                    reason: `live-decrypt-protocol-control-event-${String(event.eventId)}`
                });
                return;
            }
            if (unavailableSenderCode(error)) {
                this._skipRemovedSenderProtocolControl(event, sessionLease);
                return;
            }
            if (isTerminalRoomMlsLocalReadError(error)) {
                this._recordScopedRoomMlsPushFailure(error, {
                    event,
                    operation: 'decryptProtocolControlEvent',
                    reason: `live-decrypt-protocol-control-event-${String(event.eventId)}`
                });
                return;
            }
            throw error;
        }
        this._rememberEvent(event, sessionLease);
        if (protocolControl) {
            await this._publishProtocolControlNotice(protocolControl, 'push', sessionLease);
            this._assertSessionLease(sessionLease, 'after protocol-control publication');
        }
    }

    async _serializePinAuthority(serverProfileId, userId, operation) {
        const key = `${requireString(serverProfileId, 'serverProfileId')}:${requireString(userId, 'userId')}`;
        const previous = this._pinAuthorityChains.get(key) || Promise.resolve();
        const queued = previous.catch(() => undefined).then(operation);
        this._pinAuthorityChains.set(key, queued);
        try {
            return await queued;
        } finally {
            if (this._pinAuthorityChains.get(key) === queued) {
                this._pinAuthorityChains.delete(key);
            }
        }
    }

    async _handleUserDeviceIdentityChanged(data) {
        const change = normalizeUserDeviceIdentityChangedData(data);
        if (change.localUser && this.getDeviceIdentityManager().getDiagnostics().status !== 'ready') {
            // Self-echo of this device's own in-flight replacement: the server
            // pushes e2eeUserDeviceIdentityChanged (localUser) right after the
            // completion RPC, but the client still has socket round-trips left
            // before its scope flips to ready (DeviceIdentityManager documents
            // the same race for its own _activeScope swap). The device minted
            // this root itself moments ago — there is no pin to advance and no
            // peer notice work for a local-user event, so this echo is a no-op.
            return null;
        }
        const identity = this._identity();
        const sessionLease = this._captureSessionLease();
        if (identity.scope.serverProfileId !== change.serverProfileId) {
            throw new Error('[ConversationCryptoManager] identity-change serverProfileId does not match ready scope');
        }
        await this._serializePinAuthority(change.serverProfileId, change.userId, async () => {
            this._assertSessionLease(sessionLease, 'before unsigned identity-change invalidation');
            // This push is only a server assertion. It may require user
            // verification, but it can never advance a pinned root.
            await this._flagVerificationRequiredUserRoot({
                serverProfileId: change.serverProfileId,
                userId: change.userId,
                claimedRoot: change.activeUserIdentityRoot,
                reason: 'user-device-identity-changed'
            });
            this._assertSessionLease(sessionLease, 'after unsigned identity-change invalidation');
        });
        if (change.localUser || change.affectedRoomIds.length === 0) {
            return null;
        }
        const { scope } = identity;
        if (scope.serverProfileId !== change.serverProfileId) {
            throw new Error('[ConversationCryptoManager] identity-change serverProfileId does not match ready scope');
        }
        const roomIds = [...new Set(change.affectedRoomIds)].sort();
        const roomSummaries = [];
        for (const roomId of roomIds) {
            const roomSessionLease = this._captureSessionLease(roomId);
            if (!this._unverifiedRootHoldsByRoomId.has(roomId)) {
                this._unverifiedRootHoldsByRoomId.set(roomId, {
                    claim: {
                        userId: change.userId,
                        rootPublicKey: change.activeUserIdentityRoot.rootPublicKey,
                        rootGeneration: change.activeUserIdentityRoot.generation
                    },
                    event: null,
                    sessionLease: roomSessionLease
                });
            }
            const notices = await this._fetchRoomSecurityNotices({
                roomId,
                scope
            });
            let publishedSecurityNoticeCount = 0;
            for (const notice of notices) {
                if (notice.affectedUserId !== change.userId) {
                    continue;
                }
                if (await this._publishRoomSecurityNotice(notice, 'push', roomSessionLease)) {
                    publishedSecurityNoticeCount += 1;
                }
            }
            roomSummaries.push(Object.freeze({
                roomId,
                noticeCount: notices.length,
                publishedSecurityNoticeCount
            }));
        }
        const summary = Object.freeze({
            source: this.source,
            changedUserId: change.userId,
            roomIds: Object.freeze(roomIds),
            replayedRoomCount: 0,
            processedEventCount: 0,
            publishedApplicationCount: 0,
            publishedProtocolControlCount: 0,
            publishedSecurityNoticeCount: roomSummaries.reduce((total, room) => total + room.publishedSecurityNoticeCount, 0)
        });
        this._recordIdentityChangeReplay(summary);
        return summary;
    }

    async _flagUnacceptedSuccessorRoots(context, sessionLease) {
        const { scope, worker } = context;
        const claims = [];
        for (const candidate of successorRootCandidates(context.identityAuthority, scope.userId)) {
            const claim = await this._serializePinAuthority(scope.serverProfileId, candidate.userId, async () => {
                const pin = await worker.getPinnedUserRoot({ userId: candidate.userId });
                this._assertSessionLease(sessionLease, 'after successor root pin read');
                if (pin === null || candidate.rootGeneration <= pin.rootGeneration) return null;
                const key = `${scope.serverProfileId}:${candidate.userId}`;
                const existing = this._verificationRequiredUserRoots.get(key) || null;
                if (existing?.claimedRootPublicKey !== candidate.rootPublicKey || existing?.claimedRootGeneration !== candidate.rootGeneration) {
                    await this._flagVerificationRequiredUserRoot({
                        serverProfileId: scope.serverProfileId,
                        userId: candidate.userId,
                        claimedRoot: { rootPublicKey: candidate.rootPublicKey, generation: candidate.rootGeneration },
                        reason: 'room-identity-authority-successor-root'
                    });
                    this._assertSessionLease(sessionLease, 'after successor root flag');
                }
                return this._verificationRequiredUserRoots.get(key);
            });
            if (claim) claims.push(claim);
        }
        return Object.freeze(claims);
    }

    async _localRootChangeNoticeMessages({ context, successorClaims, roomSecurityNotices }) {
        const messages = [];
        for (const claim of successorClaims) {
            if (roomSecurityNotices.some((notice) => (
                notice.affectedUserId === claim.userId && notice.userIdentityGeneration === claim.claimedRootGeneration
            ))) continue;
            const noticeId = await localRootChangeNoticeId({
                serverProfileId: claim.serverProfileId,
                roomId: context.roomId,
                userId: claim.userId,
                rootGeneration: claim.claimedRootGeneration,
                rootPublicKey: claim.claimedRootPublicKey
            });
            messages.push(buildRoomSecurityNoticeMessageDto(localRootChangeNoticeRow({
                noticeId,
                roomId: context.roomId,
                mlsGroupId: context.group.mlsGroupId,
                userId: claim.userId,
                rootGeneration: claim.claimedRootGeneration,
                createdAt: claim.flaggedAt
            })));
        }
        return messages;
    }

    getVerificationRequiredUserRoots() {
        return Object.freeze([...this._verificationRequiredUserRoots.values()]);
    }

    async acceptUnverifiedUserRoot({ serverProfileId, userId, rootPublicKey, rootGeneration }) {
        const normalizedServerProfileId = requireString(serverProfileId, 'acceptUnverifiedUserRoot.serverProfileId');
        const normalizedUserId = requireString(userId, 'acceptUnverifiedUserRoot.userId');
        const normalizedRootPublicKey = requireString(rootPublicKey, 'acceptUnverifiedUserRoot.rootPublicKey');
        const normalizedRootGeneration = requireSafeInteger(rootGeneration, 'acceptUnverifiedUserRoot.rootGeneration', 1);
        const sessionLease = this._captureSessionLease();
        const acceptance = await this._serializePinAuthority(normalizedServerProfileId, normalizedUserId, async () => {
            const { scope, worker } = this._identity();
            this._assertSessionLease(sessionLease, 'before user-confirmed root acceptance');
            if (scope.serverProfileId !== normalizedServerProfileId) {
                throw new Error('[ConversationCryptoManager] root acceptance serverProfileId does not match ready scope');
            }
            const key = `${normalizedServerProfileId}:${normalizedUserId}`;
            const flagged = this._verificationRequiredUserRoots.get(key) || null;
            if (!flagged) {
                throw new Error('[ConversationCryptoManager] root acceptance requires a verification-required user root');
            }
            if (flagged.claimedRootPublicKey !== normalizedRootPublicKey) {
                throw new Error('[ConversationCryptoManager] root acceptance rootPublicKey does not match the flagged claim');
            }
            if (flagged.claimedRootGeneration !== normalizedRootGeneration) {
                throw new Error('[ConversationCryptoManager] root acceptance rootGeneration does not match the flagged claim');
            }
            if (typeof worker.replacePinnedUserRoot !== 'function') {
                throw new Error('[ConversationCryptoManager] E2EE MLS worker replacePinnedUserRoot is unavailable');
            }
            await worker.replacePinnedUserRoot({
                userId: normalizedUserId,
                rootPublicKey: normalizedRootPublicKey,
                rootGeneration: normalizedRootGeneration
            });
            this._assertSessionLease(sessionLease, 'after user-confirmed root acceptance');
            this._verificationRequiredUserRoots.delete(key);
            return Object.freeze({
                userId: normalizedUserId,
                rootGeneration: normalizedRootGeneration,
                accepted: true,
                flaggedReason: flagged.reason
            });
        });
        this._assertSessionLease(sessionLease, 'before accepted root replay');
        for (const [roomId, hold] of this._unverifiedRootHoldsByRoomId) {
            if (hold.sessionLease.serverProfileId !== normalizedServerProfileId
                || hold.claim.userId !== normalizedUserId
                || hold.claim.rootPublicKey !== normalizedRootPublicKey
                || hold.claim.rootGeneration !== normalizedRootGeneration) continue;
            this._resumeAcceptedRootRoom(roomId, hold).catch(error => {
                this._recordError(error, { operation: 'replayDeliveredRoomEvents', roomId, reason: 'user-confirmed-root-acceptance' });
            });
        }
        return acceptance;
    }

    async _resumeAcceptedRootRoom(roomId, hold) {
        const reason = 'user-confirmed-root-acceptance';
        try {
            this._assertSessionLease(hold.sessionLease, 'before held room replay');
            const result = await this.replayDeliveredRoomEvents(roomId, { reason, publish: true });
            if (result.outcome === 'refused' || result.outcome === 'cancelled') return;
            this._assertSessionLease(hold.sessionLease, 'after held room replay');
            if (this._unverifiedRootHoldsByRoomId.get(roomId) === hold) {
                this._unverifiedRootHoldsByRoomId.delete(roomId);
            }
        } catch (error) {
            this._assertSessionLease(hold.sessionLease, 'after failed held room replay', error);
            if (isUnverifiedUserRootChangeError(error)) {
                if (hold.event === null) {
                    this._recordError(error, { unverifiedUserRootChange: true, operation: 'replayDeliveredRoomEvents', roomId, reason });
                    return;
                }
                await this._recordUnverifiedUserRootChange(error, {
                    event: hold.event, operation: 'replayDeliveredRoomEvents', reason
                });
                return;
            }
            throw error;
        }
    }
    // Interleaved commits/notices flush the application batch, which would
    // otherwise fragment the decrypted-event disk-cache reads into one worker
    // round-trip per event. Warm the memory cache with a single batched read
    // up front; ordering stays intact because only already-persisted plaintext
    // is adopted — fresh decrypts still happen in replay order after their
    // preceding commits apply.

    async _replayStoredRoomEventsInOrder({
        events,
        context,
        reason,
        setStage,
        strictAfterSequence = null,
        sequenceErrorMessage = '[ConversationCryptoManager] encrypted room replay sequence must strictly increase',
        countUndecryptableHistoryEvents = false,
        onBeforeApplicationDecrypt = null,
        onApplication = null,
        onRetractedApplication = null,
        onRemovedSenderApplication = null,
        onProtocolControl = null,
        sessionLease = null,
        signal = null
    }) {
        requireArray(events, 'ordered replay events');
        const lease = sessionLease || this._captureSessionLease(context.roomId ?? events[0]?.roomId ?? null);
        const persistenceContext = this._leasePersistenceContext(lease, signal);
        this._assertSessionLease(lease, 'ordered replay start');
        const senderMismatchEventIds = new Set();
        for (const input of events) {
            const stored = normalizeStoredEvent(input);
            try {
                if (stored.eventKind === APPLICATION_EVENT_KIND) {
                    const aad = parseStoredAuthenticatedData(stored.authenticatedData, 'replayEvent.authenticatedData');
                    this._assertEventMatchesAuthenticatedData(stored, aad, 'replayEvent');
                    if (stored.recipientDeviceId !== null && stored.recipientDeviceId !== lease.deviceId) {
                        throw new Error('[ConversationCryptoManager] replay application recipient does not own this event');
                    }
                } else if (stored.eventKind === 'mls_commit') {
                    normalizeCommitStoredAuthenticatedData(stored, 'replayCommit.authenticatedData');
                } else if (stored.eventKind === ROOM_MLS_KEY_CHANGE_NOTICE_EVENT_KIND) {
                    normalizeProtocolControlAuthenticatedData(stored);
                }
            } catch (error) {
                if (!isSenderMismatchApplicationError(error) || stored.eventKind === 'mls_commit') throw error;
                senderMismatchEventIds.add(String(stored.eventId));
            }
        }
        const replayEvents = events.some((event) => this._attachmentUploads.isRetiredEvent(event))
            ? events.filter((event) => !this._attachmentUploads.isRetiredEvent(event))
            : events;
        const warmed = await this._decryptedEventCache.warmApplications(
            replayEvents.filter((event) => !senderMismatchEventIds.has(String(event.eventId))), persistenceContext);
        this._assertSessionLease(lease, 'after replay cache warm');
        throwIfAborted(signal, 'ordered replay after cache warm');
        if (warmed.candidateCount > 0) {
            this.logger?.client?.debug?.('[ConversationCryptoManager] warmed decrypted event cache for replay', warmed);
        }
        const normalizedReason = requireString(reason, 'ordered replay reason');
        const updateStage = typeof setStage === 'function' ? setStage : () => {};
        let lastSequence = strictAfterSequence === null || strictAfterSequence === undefined
            ? null
            : requireSafeInteger(strictAfterSequence, 'strictAfterSequence', { min: 1 });
        let newestGroupSequence = null;
        let processedEventCount = 0;
        let catchUpCount = 0;
        let decryptedApplicationCount = 0;
        let decryptedProtocolControlCount = 0;
        let undecryptableHistoryEventCount = 0;
        let pendingApplicationEvents = [];

        const processDecryptedApplications = async (applicationEvents, decrypted) => {
            for (const stored of applicationEvents) {
                const application = decrypted.results.get(String(stored.eventId)) || null;
                if (application) {
                    decryptedApplicationCount += 1;
                    if (typeof onApplication === 'function') {
                        this._assertSessionLease(lease, 'before replay application callback');
                        await onApplication(application, stored);
                        this._assertSessionLease(lease, 'after replay application callback');
                    }
                }
            }
        };


        const flushApplicationEvents = async (reasonSuffix = null) => {
            if (pendingApplicationEvents.length === 0) {
                return;
            }
            const applicationEvents = pendingApplicationEvents;
            pendingApplicationEvents = [];
            const firstEventId = String(applicationEvents[0].eventId);
            const lastEventId = String(applicationEvents[applicationEvents.length - 1].eventId);
            const suffix = reasonSuffix || (applicationEvents.length === 1
                ? `decrypt-event:${firstEventId}`
                : `decrypt-events:${firstEventId}-${lastEventId}`);
            updateStage(suffix);
            let decrypted;
            try {
                decrypted = await this._decryptStoredEvents(applicationEvents, context, lease, signal);
            } catch (error) {
                if (isTerminalRoomMlsLocalReadError(error)) {
                    throw roomMlsLocalStateLostFrom(error, {
                        roomId: applicationEvents[0].roomId,
                        mlsGroupId: applicationEvents[0].mlsGroupId,
                        reason: `${normalizedReason}-${suffix.replace(/:/g, '-')}`
                    });
                }
                throw error;
            }
            await processDecryptedApplications(applicationEvents, decrypted);
            for (const stored of applicationEvents) {
                const failure = decrypted.failures.get(String(stored.eventId));
                if (!failure) {
                    continue;
                }
                if (countUndecryptableHistoryEvents && isSetAsideApplicationReceipt(failure)) {
                    await this._recordUnavailableHistoryEvent(stored, failure.code ?? 'decrypt_failed', lease);
                    this._assertSessionLease(lease, 'after set-aside history evidence');
                    this._rememberEvent(stored, lease);
                    undecryptableHistoryEventCount += 1;
                    continue;
                }
                const removedSender = countUndecryptableHistoryEvents && (unavailableSenderCode(failure)
                    || (isHistoricalApplicationForwardSecrecyLoss(failure) && await this._hasRemovedSenderEvidence(stored, lease)));
                if (removedSender) {
                    await this._recordUnavailableHistoryEvent(stored, removedSender, lease);
                    this._assertSessionLease(lease, 'after removed-sender history evidence');
                    this._rememberEvent(stored, lease);
                    undecryptableHistoryEventCount += 1;
                    const row = this._senderRemovedRow(stored, removedSender);
                    if (row && typeof onRemovedSenderApplication === 'function') {
                        await onRemovedSenderApplication(row, stored);
                        this._assertSessionLease(lease, 'after removed-sender row callback');
                    }
                    continue;
                }
                if (
                    countUndecryptableHistoryEvents
                    && isHistoricalApplicationForwardSecrecyLoss(failure)
                ) {
                    await this._recordUnavailableHistoryEvent(stored, failure.code ?? 'decrypt_failed', lease);
                    this._assertSessionLease(lease, 'after unavailable history evidence');
                    this._recordSkippedHistoricalForwardSecrecyLossEvent(stored, failure);
                    undecryptableHistoryEventCount += 1;
                    continue;
                }
                if (isTerminalRoomMlsLocalReadError(failure)) {
                    throw roomMlsLocalStateLostFrom(failure, {
                        roomId: stored.roomId,
                        mlsGroupId: stored.mlsGroupId,
                        reason: `${normalizedReason}-decrypt-event-${String(stored.eventId)}`
                    });
                }
                throw failure;
            }
        };

        for (const event of events) {
            this._assertSessionLease(lease, 'before replay event processing');
            throwIfAborted(signal, 'ordered replay event processing');
            const stored = normalizeStoredEvent(event);
            if (lastSequence !== null && stored.groupSequence <= lastSequence) {
                throw new Error(sequenceErrorMessage);
            }
            lastSequence = stored.groupSequence;
            if (this._attachmentUploads.isRetiredEvent(stored)) {
                continue;
            }
            newestGroupSequence = Math.max(Number(newestGroupSequence || 0), stored.groupSequence);
            processedEventCount += 1;
            if (senderMismatchEventIds.has(String(stored.eventId))) {
                await flushApplicationEvents();
                if (stored.eventKind === ROOM_MLS_KEY_CHANGE_NOTICE_EVENT_KIND) {
                    this._skipRemovedSenderProtocolControl(stored, lease);
                    continue;
                }
                await this._recordUnavailableHistoryEvent(stored, MLS_SENDER_MISMATCH_CODE, lease);
                this._rememberEvent(stored, lease);
                if (countUndecryptableHistoryEvents) undecryptableHistoryEventCount += 1;
                const row = this._senderRemovedRow(stored, MLS_SENDER_MISMATCH_CODE);
                if (row && typeof onRemovedSenderApplication === 'function') {
                    await onRemovedSenderApplication(row, stored);
                    this._assertSessionLease(lease, 'after forged-sender row callback');
                }
                continue;
            }

            if (stored.eventKind === 'mls_commit') {
                await flushApplicationEvents();
                if (!context.mlsGroupManager.isRoomMailboxDrainedThrough(stored.roomId, stored.mlsGroupId, stored.groupSequence)) {
                    let historical;
                    try {
                        historical = await context.mlsGroupManager.hasAppliedRoomCommitLocally(stored.roomId, stored.mlsGroupId, stored.epoch);
                    } catch (error) {
                        if (isTerminalRoomMlsLocalReadError(error)) throw roomMlsLocalStateLostFrom(error, { roomId: stored.roomId, mlsGroupId: stored.mlsGroupId, reason: `${normalizedReason}-historical-mls-commit-${String(stored.eventId)}` });
                        throw error;
                    }
                    this._assertSessionLease(lease, 'after replay historical commit check');
                    if (historical) continue;
                    updateStage(`catch-up-through-mls-commit:${String(stored.eventId)}`);
                    let caughtUp;
                    try {
                        caughtUp = await context.mlsGroupManager.catchUpRoomConversationMls(stored.roomId, { reason: `${normalizedReason}-mls-commit-${String(stored.eventId)}` });
                    } catch (error) {
                        if (isTerminalRoomMlsLocalReadError(error)) throw roomMlsLocalStateLostFrom(error, { roomId: stored.roomId, mlsGroupId: stored.mlsGroupId, reason: `${normalizedReason}-catch-up-mls-commit-${String(stored.eventId)}` });
                        throw error;
                    }
                    if (caughtUp.outcome === 'refused' || caughtUp.outcome === 'cancelled') return caughtUp;
                    this._assertSessionLease(lease, 'after replay catch-up');
                    if (!context.mlsGroupManager.isRoomMailboxDrainedThrough(stored.roomId, stored.mlsGroupId, stored.groupSequence)) {
                        throw new Error('[ConversationCryptoManager] ordered room replay commit is ahead of the caught-up room mailbox');
                    }
                    catchUpCount += 1;
                }
                continue;
            }

            if (stored.eventKind === ROOM_MLS_KEY_CHANGE_NOTICE_EVENT_KIND) {
                await flushApplicationEvents();
                updateStage(`decrypt-protocol-control-event:${String(stored.eventId)}`);
                let protocolControl = null;
                try {
                    protocolControl = await this._decryptProtocolControlEvent(stored, {
                        context,
                        sessionLease: lease,
                        signal
                    });
                } catch (error) {
                    if (isSetAsideApplicationReceipt(error)) {
                        this._rememberEvent(stored, lease);
                        continue;
                    }
                    if (unavailableSenderCode(error)) {
                        this._skipRemovedSenderProtocolControl(stored, lease);
                        continue;
                    }
                    if (isTerminalRoomMlsLocalReadError(error)) {
                        throw roomMlsLocalStateLostFrom(error, {
                            roomId: stored.roomId,
                            mlsGroupId: stored.mlsGroupId,
                            reason: `${normalizedReason}-decrypt-protocol-control-event-${String(stored.eventId)}`
                        });
                    }
                    throw error;
                }
                if (protocolControl) {
                    decryptedProtocolControlCount += 1;
                    if (typeof onProtocolControl === 'function') {
                        this._assertSessionLease(lease, 'before replay protocol callback');
                        await onProtocolControl(protocolControl, stored);
                        this._assertSessionLease(lease, 'after replay protocol callback');
                    }
                }
                continue;
            }

            if (stored.eventKind !== APPLICATION_EVENT_KIND) {
                await flushApplicationEvents();
                throw new Error(`[ConversationCryptoManager] ordered room replay returned unsupported event kind: ${stored.eventKind}`);
            }

            if (stored.retractedAt !== null) {
                await flushApplicationEvents();
                this._assertSessionLease(lease, 'before retracted replay callback');
                if (stored.visibleEventType !== 'message.create') {
                    throw new Error('[ConversationCryptoManager] ordered room replay returned a retracted non-message event');
                }
                decryptedApplicationCount += 1;
                if (typeof onRetractedApplication === 'function') {
                    await onRetractedApplication(stored);
                    this._assertSessionLease(lease, 'after retracted replay callback');
                }
                continue;
            }

            if (typeof onBeforeApplicationDecrypt === 'function') {
                // The callback receives the flush so it can preserve publish
                // order when it actually handles an event; unhandled events
                // stay buffered so batch decryption is not defeated.
                const beforeDecrypt = await onBeforeApplicationDecrypt(stored, flushApplicationEvents);
                this._assertSessionLease(lease, 'after pre-decrypt replay callback');
                if (beforeDecrypt?.handled === true) {
                    continue;
                }
            }

            pendingApplicationEvents.push(stored);
        }
        await flushApplicationEvents();

        this._assertSessionLease(lease, 'ordered replay completion');
        return Object.freeze({
            lastSequence,
            newestGroupSequence,
            processedEventCount,
            catchUpCount,
            decryptedApplicationCount,
            decryptedProtocolControlCount,
            undecryptableHistoryEventCount
        });
    }




    async listLocalHistoryRooms() {
        const lease = this._captureSessionLease();
        const rooms = await this._decryptedEventCache.listLocalHistoryRooms(this._leasePersistenceContext(lease));
        this._assertSessionLease(lease, 'local room discovery');
        const outbox = await this.listOutbox();
        const unavailable = await this._readRetainedRoomUnavailableEvents(null, lease);
        return [...new Set([...rooms, ...unavailable.map(event => event.roomId), ...outbox.filter(record => record.disposition === 'pending').map(record => record.roomId)])].sort();
    }

    async loadLocalHistoryPage(request) {
        requireExactPlainObject(request, ['roomId', 'limit', 'anchorSequence'], 'local history page');
        const { roomId, limit, anchorSequence } = request;
        requireSafeInteger(anchorSequence, 'anchorSequence', { min: 1 });
        return await this._loadLocalHistory(roomId, limit, anchorSequence);
    }

    async loadLocalSnapshot(roomId, limit = SNAPSHOT_LIMIT) {
        return await this._loadLocalHistory(roomId, limit, null);
    }

    async _loadLocalHistory(roomId, limit, anchorSequence) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const lease = this._captureSessionLease();
        const local = await this._decryptedEventCache.readLocalHistoryPage({
            roomId: normalizedRoomId,
            limit: requireSafeInteger(limit, 'limit', { min: 1 }),
            anchorSequence,
            persistenceContext: this._leasePersistenceContext(lease)
        });
        this._assertSessionLease(lease, 'local snapshot projection');
        const messages = local.entries.map(({ application, protocolControl, event }) => this._decryptedEventCache.applyIndexedMutationsToMessage(
            protocolControl ? buildProtocolControlMessageDto(protocolControl)
                : event.retractedAt !== null ? buildRetractedMessageTombstoneDto({ event, currentUser: this._currentUser() })
                    : this._applicationToConversationEnvelope(application, 'history').data
        ));
        const events = local.entries.map(({ event }) => event);
        return {
            roomId: normalizedRoomId,
            messages,
            undecryptableHistoryEventCount: await this._retainedRoomUnavailableCount(normalizedRoomId, lease),
            readState: null,
            page: {
                direction: anchorSequence === null ? 'latest' : 'before',
                hasMoreBefore: local.hasMore,
                hasMoreAfter: false,
                oldestMessageId: events.length ? String(events[0].eventId) : null,
                newestMessageId: events.length ? String(events.at(-1).eventId) : null,
                oldestGroupSequence: events.length ? Math.min(...events.map((event) => event.groupSequence)) : null,
                newestGroupSequence: events.length ? Math.max(...events.map((event) => event.groupSequence)) : null
            }
        };
    }

    async loadSnapshot(roomId, limit = SNAPSHOT_LIMIT, options = {}) {
        const sessionLease = this._captureSessionLease(roomId);
        const page = await this.loadHistoryPage(roomId, limit, null, {
            pageDirection: 'latest',
            preferCachedRoomContext: options.preferCachedRoomContext === true
        });
        if (page.outcome === 'refused') return page;
        this._assertSessionLease(sessionLease, 'snapshot after history page');
        return {
            roomId: page.roomId,
            messages: page.messages,
            undecryptableHistoryEventCount: page.undecryptableHistoryEventCount,
            // Server-authoritative per-device read state, computed in the same
            // transaction as the page (see getEncryptedRoomHistoryPage).
            readState: page.readState === null ? null : {
                lastReadMessageId: page.readState.lastReadEventId,
                unreadCount: page.readState.unreadCount,
                unreadCountAsOfMessageId: page.page.newestMessageId
            },
            page: {
                direction: 'latest',
                hasMoreBefore: page.page.hasMoreBefore,
                hasMoreAfter: false,
                oldestMessageId: page.page.oldestMessageId,
                newestMessageId: page.page.newestMessageId,
                oldestGroupSequence: page.page.oldestGroupSequence,
                newestGroupSequence: page.page.newestGroupSequence
            }
        };
    }

    async runRecoveryHistoryImport({ serverProfileId, userId, deviceId, owner }, operation, restored) {
        const key = JSON.stringify([
            requireString(serverProfileId, 'recovery history serverProfileId'),
            requireString(userId, 'recovery history userId'),
            requireString(deviceId, 'recovery history deviceId')
        ]);
        if (owner.serverProfileId !== serverProfileId || owner.userId !== userId) throw new Error('Recovery history owner scope mismatch');
        const existing = this._recoveryHistoryImports.get(key);
        const preceding = existing?.owner === owner ? existing.completion : undefined;
        const completion = Promise.resolve().then(operation);
        const pending = { owner, completion: Promise.all([preceding, Promise.race([restored, completion])]) };
        this._recoveryHistoryImports.set(key, pending);
        try {
            await pending.completion;
            return await completion;
        } finally {
            if (this._recoveryHistoryImports.get(key) === pending) this._recoveryHistoryImports.delete(key);
        }
    }

    async loadHistoryPage(roomId, limit = SNAPSHOT_LIMIT, anchorMessageId = null, options = {}) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const pageDirection = options.pageDirection || (anchorMessageId === null ? 'latest' : 'before');
        const preferCachedRoomContext = options.preferCachedRoomContext === true;
        const sessionLease = this._captureSessionLease(normalizedRoomId);
        const abortController = new AbortController();
        const rawOperation = this._enqueueRoomHistoryOperation(
            normalizedRoomId,
            'loadHistoryPage',
            () => this._loadHistoryPage(normalizedRoomId, limit, anchorMessageId, {
                pageDirection,
                preferCachedRoomContext,
                sessionLease,
                signal: abortController.signal
            })
        );
        return await withOperationTimeout(
            rawOperation,
            ENCRYPTED_ROOM_HISTORY_OPERATION_TIMEOUT_MS,
            `encrypted history page for roomId=${normalizedRoomId}`,
            null,
            () => abortController.abort()
        );
    }

    async _loadHistoryPage(normalizedRoomId, limit = SNAPSHOT_LIMIT, anchorMessageId = null, options = {}) {
        const pageDirection = options.pageDirection || 'latest';
        const preferCachedRoomContext = options.preferCachedRoomContext === true;
        const sessionLease = options.sessionLease || this._captureSessionLease(normalizedRoomId);
        const signal = options.signal || null;
        this._assertSessionLease(sessionLease, 'history operation start');
        throwIfAborted(signal, 'encrypted history page');
        const recoveryImport = this._recoveryHistoryImports.get(JSON.stringify([sessionLease.serverProfileId, sessionLease.userId, sessionLease.deviceId]));
        if (recoveryImport) {
            await recoveryImport.completion;
            this._assertSessionLease(sessionLease, 'history after recovery import');
            throwIfAborted(signal, 'encrypted history page recovery import');
        }
        const startedAtMs = Date.now();
        const timings = {};
        const markTiming = (fieldName, stageStartedAtMs) => {
            timings[fieldName] = Date.now() - stageStartedAtMs;
        };
        if (!['after', 'before', 'latest'].includes(pageDirection)) {
            throw new Error('[ConversationCryptoManager] pageDirection must be after, before, or latest');
        }
        {
            let context = null;
            try {
                const contextStartedAtMs = Date.now();
                context = preferCachedRoomContext
                    ? this._roomContextResolver.cachedForRead(normalizedRoomId)
                    : null;
                if (!context) {
                    const result = await this._roomContextResolver.resolve(normalizedRoomId, {
                        reason: 'encrypted-room-history', includeCurrentEpoch: true
                    });
                    if (result.outcome === 'refused' || result.outcome === 'cancelled') return result;
                    context = result.value;
                }
                this._assertSessionLease(sessionLease, 'history after room context');
                throwIfAborted(signal, 'encrypted history page room context');
                markTiming('roomContextMs', contextStartedAtMs);
            } catch (error) {
                if (isTerminalRoomMlsLocalReadError(error)) {
                    throw roomMlsLocalStateLostFrom(error, {
                        roomId: normalizedRoomId,
                        reason: 'history-room-context'
                    });
                }
                throw error;
            }
            const successorClaims = await this._flagUnacceptedSuccessorRoots(context, sessionLease);
            const progress = this._rememberRoomSequence(normalizedRoomId, context.group.mlsGroupId, 0);
            const historyRequestStartedAtMs = Date.now();
            // The notices and history requests are independent: overlap them
            // instead of paying two serial server round trips per open.
            const [roomSecurityNotices, data] = await Promise.all([
                this._fetchRoomSecurityNotices({
                    roomId: normalizedRoomId,
                    scope: context.scope
                }),
                this._request('e2eeGetEncryptedRoomHistoryPage', {
                    ...context.base,
                    roomId: context.roomId,
                    mlsGroupId: context.group.mlsGroupId,
                    requesterDeviceId: context.scope.deviceId,
                    pageDirection,
                    afterSequence: anchorMessageId === null ? null : requireSafeInteger(anchorMessageId, 'anchorMessageId', { min: 1 }),
                    limit: Math.max(1, Math.min(ENCRYPTED_ROOM_HISTORY_PAGE_LIMIT, Number(limit || SNAPSHOT_LIMIT)))
                }, RESPONSE_EVENTS.historyPage),
                this._roomMemberNamesByRoomId.has(normalizedRoomId) ? null : this._loadRoomMemberNames(normalizedRoomId)
            ]);
            markTiming('roomSecurityNoticesMs', historyRequestStartedAtMs);
            markTiming('historyRequestMs', historyRequestStartedAtMs);
            const applicationEvents = [];
            const retractedTombstoneEvents = [];
            const removedSenderEvents = [];
            const protocolControlMessages = [];
            this._assertSessionLease(sessionLease, 'history after requests');
            throwIfAborted(signal, 'encrypted history page requests');
            let newestGroupSequence = progress.observedSequence;
            const rawPageEvents = rehydrateHistoryPageEvents(data);
            const undeliverable = readUndeliverableRoomEvent(data, ROOM_HISTORY_PAGE_EVENT_KINDS, 'historyPage');
            // the cursor must span every event returned, not just rendered rows.
            let rawPageOldestGroupSequence = null;
            let rawPageNewestGroupSequence = null;
            for (const rawEvent of rawPageEvents) {
                const rawSequence = Number(rawEvent.groupSequence);
                if (!Number.isSafeInteger(rawSequence)) {
                    continue;
                }
                if (rawPageOldestGroupSequence === null || rawSequence < rawPageOldestGroupSequence) {
                    rawPageOldestGroupSequence = rawSequence;
                }
                if (rawPageNewestGroupSequence === null || rawSequence > rawPageNewestGroupSequence) {
                    rawPageNewestGroupSequence = rawSequence;
                }
            }
            if (undeliverable !== null) {
                rawPageOldestGroupSequence = rawPageOldestGroupSequence === null ? undeliverable.groupSequence : Math.min(rawPageOldestGroupSequence, undeliverable.groupSequence);
                rawPageNewestGroupSequence = rawPageNewestGroupSequence === null ? undeliverable.groupSequence : Math.max(rawPageNewestGroupSequence, undeliverable.groupSequence);
                if (undeliverable.eventKind === 'application') {
                    await this._recordUnavailableHistoryEvent({
                        ...undeliverable, roomId: normalizedRoomId, mlsGroupId: context.group.mlsGroupId
                    }, 'mailbox_event_undeliverable', sessionLease);
                    this._assertSessionLease(sessionLease, 'after undeliverable history evidence');
                    this.logger?.client?.warn?.('[ConversationCryptoManager] history page skipped an undeliverable event', { roomId: normalizedRoomId, eventId: undeliverable.eventId, groupSequence: undeliverable.groupSequence, byteLength: undeliverable.byteLength });
                }
            }
            if (rawPageNewestGroupSequence !== null && !context.mlsGroupManager.isRoomMailboxDrainedThrough(normalizedRoomId, context.group.mlsGroupId, rawPageNewestGroupSequence)) {
                try {
                    const drained = await context.mlsGroupManager.catchUpRoomConversationMls(normalizedRoomId, { reason: 'encrypted-room-history-drain', includeCurrentEpoch: true });
                    if (drained.outcome === 'refused' || drained.outcome === 'cancelled') return drained;
                    this._assertSessionLease(sessionLease, 'history after mailbox drain');
                    throwIfAborted(signal, 'encrypted history page mailbox drain');
                } catch (error) {
                    if (isTerminalRoomMlsLocalReadError(error)) throw roomMlsLocalStateLostFrom(error, { roomId: normalizedRoomId, reason: 'history-mailbox-drain' });
                    throw error;
                }
            }
            const replayStartedAtMs = Date.now();
            const replay = await this._replayStoredRoomEventsInOrder({
                signal,
                events: rawPageEvents,
                context,
                reason: 'history',
                sessionLease,
                sequenceErrorMessage: '[ConversationCryptoManager] encrypted history page sequence must strictly increase',
                countUndecryptableHistoryEvents: true,
                onApplication: async (application) => {
                    applicationEvents.push(application);
                },
                onRetractedApplication: async (stored) => {
                    retractedTombstoneEvents.push(stored);
                },
                onRemovedSenderApplication: async (row, stored) => {
                    removedSenderEvents.push({ row, stored });
                },
                onProtocolControl: async (protocolControl) => {
                    protocolControlMessages.push(buildProtocolControlMessageDto(protocolControl));
                }
            });
            if (replay.outcome === 'refused' || replay.outcome === 'cancelled') return replay;
            this._assertSessionLease(sessionLease, 'history after replay');
            markTiming('decryptReplayMs', replayStartedAtMs);
            for (const application of applicationEvents) {
                if (application.visibleEventType === MESSAGE_HIDE_EVENT_TYPE) await this._publishApplication(application, 'response', sessionLease);
            }
            if (replay.newestGroupSequence !== null) {
                newestGroupSequence = Math.max(newestGroupSequence, replay.newestGroupSequence);
            }
            const applications = applicationEvents
                .filter((application) => (
                    application.visibleEventType === 'message.create'
                    || application.visibleEventType === 'poll.create'
                ));
            const currentUser = this._currentUser();
            const localRootChangeNotices = await this._localRootChangeNoticeMessages({ context, successorClaims, roomSecurityNotices });
            const messages = [
                ...localRootChangeNotices,
                ...roomSecurityNotices.map((notice) => {
                    this._rememberRoomSecurityNoticeDiagnostic(notice);
                    this._publishedRoomSecurityNoticeIds.set(notice.noticeId, notice.roomId);
                    return buildRoomSecurityNoticeMessageDto(serverRoomSecurityNoticeRow(notice));
                }),
                // Base rows go through the same envelope dispatch as live
                // pushes (byte-identical to buildMessageDto for
                // message.create; carries pollMetadata for poll.create).
                ...applications.map((application) => this._applicationToConversationEnvelope(application, 'history').data),
                ...retractedTombstoneEvents.map((event) => buildRetractedMessageTombstoneDto({ event, currentUser })),
                ...removedSenderEvents.map(({ row }) => row),
                ...protocolControlMessages
            ].sort((left, right) => {
                const leftTime = new Date(left.createdAt || 0).getTime();
                const rightTime = new Date(right.createdAt || 0).getTime();
                if (leftTime !== rightTime) {
                    return leftTime - rightTime;
                }
                // Deterministic same-millisecond tiebreak by event id, matching
                // the renderer sort.
                const leftId = Number(left.id);
                const rightId = Number(right.id);
                if (Number.isFinite(leftId) && Number.isFinite(rightId)) {
                    return leftId - rightId;
                }
                return String(left.id || '').localeCompare(String(right.id || ''));
            });
            const messagesWithMutations = messages.map((message) => this._decryptedEventCache.applyIndexedMutationsToMessage(message));
            const pageEvents = [
                ...applications,
                ...retractedTombstoneEvents.map((event) => ({ event })),
                ...removedSenderEvents.map(({ stored }) => ({ event: stored }))
            ].sort((left, right) => left.event.groupSequence - right.event.groupSequence);
            if (this._deliveryProgressByRoomId.get(normalizedRoomId) === progress) {
                this._rememberRoomSequence(normalizedRoomId, context.group.mlsGroupId, newestGroupSequence);
            }
            this.logger?.client?.debug?.('[ConversationCryptoManager] encrypted history page timing', {
                roomId: normalizedRoomId,
                pageDirection,
                preferCachedRoomContext,
                usedCachedRoomContext: context.sendContextSource === 'cache',
                eventCount: Array.isArray(data.events) ? data.events.length : null,
                messageCount: messagesWithMutations.length,
                totalMs: Date.now() - startedAtMs,
                ...timings
            });
            const undecryptableHistoryEventCount = await this._retainedRoomUnavailableCount(normalizedRoomId, sessionLease);
            this._assertSessionLease(sessionLease, 'history before result');
            return {
                ...pageFromEvents(context.roomId, pageEvents, {
                    direction: pageDirection,
                    hasMore: data.hasMore === true,
                    // from the RAW page, so mutation-only pages still advance.
                    oldestGroupSequence: rawPageOldestGroupSequence,
                    newestGroupSequence: rawPageNewestGroupSequence
                }),
                messages: messagesWithMutations,
                undecryptableHistoryEventCount,
                readState: normalizeHistoryPageReadState(data.readState)
            };
        }
    }

    async replayDeliveredRoomEvents(roomId, options = {}) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const sessionLease = this._captureSessionLease(normalizedRoomId);
        const connectionLease = this.socketGateway.captureConnectionLease(this.socketGateway.getState().connectionGeneration);
        const timeoutController = new AbortController();
        const signal = options.signal
            ? AbortSignal.any([options.signal, timeoutController.signal])
            : timeoutController.signal;
        const rawOperation = this._enqueueRoomHistoryOperation(
            normalizedRoomId,
            'replayDeliveredRoomEvents',
            () => this._replayDeliveredRoomEvents(normalizedRoomId, {
                ...options,
                signal,
                sessionLease,
                connectionLease
            }).catch((error) => {
                if (options.signal?.aborted === true
                    && (error?.[REPLAY_ABORT_SIGNAL] === signal
                        || this.socketGateway.isOwnedConnectionCancellation(error?.cause ?? error, connectionLease))) {
                    throw options.signal.reason;
                }
                throw error;
            })
        );
        if (options.signal) {
            let operations = this._deliveredRoomReplayOperations.get(options.signal);
            if (!operations) {
                operations = new Set();
                this._deliveredRoomReplayOperations.set(options.signal, operations);
            }
            operations.add(rawOperation);
            const settled = () => {
                operations.delete(rawOperation);
                if (operations.size === 0) {
                    this._deliveredRoomReplayOperations.delete(options.signal);
                }
            };
            rawOperation.then(settled, settled);
        }
        return await withOperationTimeout(
            rawOperation,
            ENCRYPTED_ROOM_HISTORY_OPERATION_TIMEOUT_MS,
            `delivered room event replay for roomId=${normalizedRoomId}`,
            null,
            () => timeoutController.abort()
        );
    }

    async drainDeliveredRoomReplays(ownerSignal) {
        if (!(ownerSignal instanceof AbortSignal) || ownerSignal.aborted !== true) {
            throw new Error('[ConversationCryptoManager] an aborted replay owner signal is required');
        }
        return await Promise.allSettled(this._deliveredRoomReplayOperations.get(ownerSignal) || []);
    }

    async _replayDeliveredRoomEvents(normalizedRoomId, options = {}) {
        const reason = requireString(options.reason || 'delivered-room-event-replay', 'delivered room replay reason');
        const publish = options.publish !== false;
        const signal = options.signal || null;
        const sessionLease = options.sessionLease || this._captureSessionLease(normalizedRoomId);
        throwIfAborted(signal, 'delivered room replay');
        this._assertSessionLease(sessionLease, 'delivered room replay start');
        {
            let context = null;
            try {
                const result = await this._roomContextResolver.resolve(normalizedRoomId, {
                    reason,
                    includeCurrentEpoch: true,
                    connectionLease: options.connectionLease
                });
                if (result.outcome === 'refused' || result.outcome === 'cancelled') return result;
                context = result.value;
            } catch (error) {
                if (isTerminalRoomMlsLocalReadError(error)) {
                    throw roomMlsLocalStateLostFrom(error, {
                        roomId: normalizedRoomId,
                        reason: `${reason}-room-context`
                    });
                }
                throw error;
            }
            throwIfAborted(signal, 'delivered room replay room context');
            this._assertSessionLease(sessionLease, 'delivered replay after room context');
            const progress = this._rememberRoomSequence(normalizedRoomId, context.group.mlsGroupId, 0);
            if (progress.observedSequence === 0) progress.replayAfterSequence = 0;
            const knownSequence = progress.replayAfterSequence ?? progress.observedSequence;
            let afterSequence = knownSequence > 0 ? knownSequence : null;
            let lastPageSequence = afterSequence;
            let hasMore = false;
            let processedEventCount = 0;
            let catchUpCount = 0;
            let decryptedApplicationCount = 0;
            let decryptedProtocolControlCount = 0;
            let publishedApplicationCount = 0;
            let publishedProtocolControlCount = 0;
            do {
                const data = await this._request('e2eeGetEncryptedRoomHistoryPage', {
                    ...context.base,
                    roomId: context.roomId,
                    mlsGroupId: context.group.mlsGroupId,
                    requesterDeviceId: context.scope.deviceId,
                    pageDirection: 'after',
                    afterSequence,
                    limit: IDENTITY_CHANGE_REPLAY_LIMIT
                }, RESPONSE_EVENTS.historyPage, { connectionLease: options.connectionLease });
                this._assertSessionLease(sessionLease, 'after delivered replay history request');
                throwIfAborted(signal, 'delivered room replay history request');
                const events = rehydrateHistoryPageEvents(data);
                const undeliverable = readUndeliverableRoomEvent(data, ROOM_HISTORY_PAGE_EVENT_KINDS, 'historyPage');
                hasMore = data.hasMore === true;
                if (hasMore && events.length === 0 && undeliverable === null) {
                    throw new Error('[ConversationCryptoManager] delivered room replay cannot continue from an empty page');
                }
                const replay = await this._replayStoredRoomEventsInOrder({
                    events,
                    context,
                    reason,
                    sessionLease,
                    signal,
                    strictAfterSequence: lastPageSequence,
                    countUndecryptableHistoryEvents: true,
                    sequenceErrorMessage: '[ConversationCryptoManager] delivered room replay sequence must strictly increase',
                    // Replayed events are requested backfill, not live pushes:
                    // publish as 'response' so notifications stay silent and
                    // unread counts (already server-counted) do not double.
                    onBeforeApplicationDecrypt: publish
                        ? async (stored, flushApplicationEvents) => {
                            throwIfAborted(signal, 'delivered room replay attachment confirmation');
                            if (!this._attachmentUploads.matchesPendingEvent(stored)) {
                                return { handled: false };
                            }
                            // Publish buffered events first so this out-of-band
                            // confirmation keeps the room's event order.
                            await flushApplicationEvents();
                            this._assertSessionLease(sessionLease, 'after delivered replay attachment flush');
                            throwIfAborted(signal, 'delivered room replay attachment publication');
                            const confirmedPendingAttachmentUpload = await this._attachmentUploads.handleEventAvailable(stored, 'response');
                            this._assertSessionLease(sessionLease, 'after delivered replay attachment confirmation');
                            if (confirmedPendingAttachmentUpload) {
                                publishedApplicationCount += 1;
                                return { handled: true };
                            }
                            return { handled: false };
                        }
                        : null,
                    onApplication: async (application) => {
                        throwIfAborted(signal, 'delivered room replay application publication');
                        if (publish) {
                            await this._publishApplication(application, 'response', sessionLease);
                            publishedApplicationCount += 1;
                        }
                    },
                    onRetractedApplication: async (stored) => {
                        throwIfAborted(signal, 'delivered room replay tombstone publication');
                        if (publish) {
                            await this._publishConversationEvent(
                                'newChatMessage',
                                buildRetractedMessageTombstoneDto({ event: stored, currentUser: this._currentUser() }),
                                'response',
                                sessionLease
                            );
                            publishedApplicationCount += 1;
                        }
                    },
                    onRemovedSenderApplication: async (row) => {
                        throwIfAborted(signal, 'delivered room replay unavailable row publication');
                        if (publish) {
                            await this._publishConversationEvent('newChatMessage', row, 'response', sessionLease);
                            publishedApplicationCount += 1;
                        }
                    },
                    onProtocolControl: async (protocolControl) => {
                        throwIfAborted(signal, 'delivered room replay protocol publication');
                        if (publish) {
                            await this._publishProtocolControlNotice(protocolControl, 'response', sessionLease);
                            publishedProtocolControlCount += 1;
                        }
                    }
                });
                if (replay.outcome === 'refused' || replay.outcome === 'cancelled') return replay;
                this._assertSessionLease(sessionLease, 'after delivered replay page');
                throwIfAborted(signal, 'delivered room replay page completion');
                lastPageSequence = replay.lastSequence;
                processedEventCount += replay.processedEventCount;
                catchUpCount += replay.catchUpCount;
                decryptedApplicationCount += replay.decryptedApplicationCount;
                decryptedProtocolControlCount += replay.decryptedProtocolControlCount;
                if (undeliverable !== null) {
                    if (lastPageSequence !== null && undeliverable.groupSequence <= lastPageSequence) throw new Error('[ConversationCryptoManager] delivered room replay sequence must strictly increase');
                    if (undeliverable.eventKind === 'application') {
                        await this._recordUnavailableHistoryEvent({
                            ...undeliverable, roomId: normalizedRoomId, mlsGroupId: context.group.mlsGroupId
                        }, 'mailbox_event_undeliverable', sessionLease);
                        this._assertSessionLease(sessionLease, 'after undeliverable replay evidence');
                        this.logger?.client?.warn?.('[ConversationCryptoManager] history page skipped an undeliverable event', { roomId: normalizedRoomId, eventId: undeliverable.eventId, groupSequence: undeliverable.groupSequence, byteLength: undeliverable.byteLength });
                    } else if (!context.mlsGroupManager.isRoomMailboxDrainedThrough(normalizedRoomId, context.group.mlsGroupId, undeliverable.groupSequence)) {
                        try {
                            const drained = await context.mlsGroupManager.catchUpRoomConversationMls(normalizedRoomId, { reason: `${reason}-undeliverable-commit` });
                            if (drained.outcome === 'refused' || drained.outcome === 'cancelled') return drained;
                            this._assertSessionLease(sessionLease, 'delivered replay after mailbox drain');
                            throwIfAborted(signal, 'delivered replay mailbox drain');
                        } catch (error) {
                            if (isTerminalRoomMlsLocalReadError(error)) throw roomMlsLocalStateLostFrom(error, { roomId: normalizedRoomId, reason: 'history-mailbox-drain' });
                            throw error;
                        }
                    }
                    lastPageSequence = undeliverable.groupSequence;
                }
                afterSequence = events.length > 0 || undeliverable !== null ? lastPageSequence : afterSequence;
                if (hasMore && afterSequence === null) {
                    throw new Error('[ConversationCryptoManager] delivered room replay pagination did not advance');
                }
                if (this._deliveryProgressByRoomId.get(normalizedRoomId) === progress) {
                    if (replay.newestGroupSequence !== null) {
                        this._rememberRoomSequence(normalizedRoomId, context.group.mlsGroupId, replay.newestGroupSequence);
                    }
                    if (afterSequence !== null) {
                        progress.replayAfterSequence = progress.observedSequence > afterSequence ? afterSequence : null;
                    }
                }
            } while (hasMore);
            this._assertSessionLease(sessionLease, 'delivered replay before result');
            this._releaseAwaitingInvitation(normalizedRoomId, sessionLease);
            return Object.freeze({
                source: this.source,
                roomId: normalizedRoomId,
                reason,
                processedEventCount,
                catchUpCount,
                decryptedApplicationCount,
                decryptedProtocolControlCount,
                publishedApplicationCount,
                publishedProtocolControlCount,
                hasMore
            });
        }
    }

    async transferPrivateRoomOwnership({ roomId, successorUserId } = {}) {
        const lease = this._captureSessionLease(roomId);
        const manager = this._mlsGroupManager();
        if (typeof manager.transferPrivateRoomOwnership !== 'function') {
            throw new Error('[ConversationCryptoManager] MLS owner-role transition is unavailable');
        }
        const result = await manager.transferPrivateRoomOwnership({ roomId, successorUserId });
        if (result.outcome === 'refused' || result.outcome === 'cancelled') return result;
        this._assertSessionLease(lease, 'after owner-role transition');
        this._rememberEvent(result.event);
        return result;
    }

    subscribeRoomAccessDenied(listener) {
        if (typeof listener !== 'function') throw new TypeError('Room access denied listener required');
        this._roomAccessDeniedListeners.add(listener);
        return () => this._roomAccessDeniedListeners.delete(listener);
    }

    subscribeOutbox(listener) {
        if (typeof listener !== 'function') throw new TypeError('Outbox listener required');
        this._outboxListeners.add(listener);
        return () => this._outboxListeners.delete(listener);
    }

    async _recordUnavailableHistoryEvent(event, code, lease) {
        this._assertSessionLease(lease, 'before unavailable history evidence');
        await this.recordRetainedRoomDrain({
            roomId: event.roomId, status: 'draining', code: null, unavailableEvents: [{
                eventId: String(event.eventId), mlsGroupId: event.mlsGroupId, epoch: event.epoch,
                groupSequence: event.groupSequence, eventKind: event.eventKind, code
            }]
        });
        this._assertSessionLease(lease, 'after unavailable history evidence');
    }

    async recordRetainedRoomDrain({ roomId, unavailableEvents, status, code }) {
        requireString(roomId, 'roomId');
        if (!['draining', 'pending', 'complete'].includes(status)) throw new TypeError('Invalid retained drain state');
        if (code !== null) requireString(code, 'retained drain code');
        const lease = this._captureSessionLease();
        const records = requireArray(unavailableEvents, 'unavailableEvents').map(event => {
            requireExactPlainObject(event, ['eventId', 'mlsGroupId', 'epoch', 'groupSequence', 'eventKind', 'code'], 'unavailable history event');
            requireString(event.eventId, 'unavailable eventId');
            requireString(event.mlsGroupId, 'unavailable mlsGroupId');
            requireSafeInteger(event.epoch, 'unavailable epoch', { min: 0 });
            requireSafeInteger(event.groupSequence, 'unavailable groupSequence', { min: 1 });
            requireString(event.eventKind, 'unavailable eventKind');
            requireString(event.code, 'unavailable code');
            return {
                recordKey: RETAINED_HISTORY_UNAVAILABLE_PREFIX + [roomId, event.mlsGroupId, event.eventId].join(':'),
                record: { roomId, serverProfileId: lease.serverProfileId, ...event }
            };
        });
        this._assertSessionLease(lease, 'before unavailable history write');
        if (records.length) await lease.worker.writeEncryptedConversationCacheRecords({ records });
        this._assertSessionLease(lease, 'after unavailable history write');
    }

    async _retainedRoomUnavailableCount(roomId, lease) {
        const records = await this._readRetainedRoomUnavailableEvents(roomId, lease);
        const readableIds = new Set();
        const applications = records.filter(record => record.eventKind === 'application');
        for (let offset = 0; offset < applications.length; offset += 1000) {
            const page = applications.slice(offset, offset + 1000);
            const entries = await readConversationCacheEntries(lease.worker, page.map(record => `${DECRYPTED_EVENT_CACHE_SCHEMA_VERSION}:${record.roomId}:${record.eventId}`));
            this._assertSessionLease(lease, 'after unavailable history recovery read');
            for (const [index, entry] of entries.entries()) {
                const restored = entry.status === 'found' ? entry.record : null;
                if (restored?.event?.mlsGroupId === page[index].mlsGroupId && String(restored.event.eventId) === page[index].eventId
                    && restored.event.roomId === page[index].roomId) readableIds.add(page[index].eventId);
            }
        }
        return currentUnavailableEvents(records, readableIds).length;
    }

    async _readRetainedRoomUnavailableEvents(roomId, lease) {
        const prefix = roomId === null ? RETAINED_HISTORY_UNAVAILABLE_PREFIX
            : RETAINED_HISTORY_UNAVAILABLE_PREFIX + requireString(roomId, 'roomId') + ':';
        const listed = await lease.worker.listEncryptedConversationCacheRecordKeys({ keyPrefix: prefix });
        this._assertSessionLease(lease, 'after unavailable history enumeration');
        const records = [];
        const keys = requireArray(listed.recordKeys, 'unavailable history keys');
        for (let offset = 0; offset < keys.length; offset += 1000) {
            const page = keys.slice(offset, offset + 1000);
            if (page.some(key => !key.startsWith(prefix))) throw new Error('Unavailable history key escaped its room');
            const entries = await readConversationCacheEntries(lease.worker, page);
            this._assertSessionLease(lease, 'after unavailable history read');
            for (const entry of entries) {
                const record = availableConversationCacheRecord(entry);
                if (!record || (roomId !== null && record.roomId !== roomId) || record.serverProfileId !== lease.serverProfileId
                    || entry.recordKey !== RETAINED_HISTORY_UNAVAILABLE_PREFIX + [record.roomId, record.mlsGroupId, record.eventId].join(':')) {
                    throw new Error('Unavailable history evidence does not match its key');
                }
                records.push(record);
            }
        }
        return records;
    }

    async retryRetainedRoomMailbox(roomId) {
        return await this._mlsGroupManager().retryRetainedRoomMailbox(roomId);
    }

    subscribeDurableApplications(listener) {
        if (typeof listener !== 'function') throw new TypeError('Durable application listener required');
        this._durableApplicationListeners.add(listener);
        return () => this._durableApplicationListeners.delete(listener);
    }

    _notifyDurableApplications(roomId, eventId) {
        for (const listener of this._durableApplicationListeners) listener(Object.freeze({ roomId, eventId }));
    }

    async _publishOutboxState(lease, roomIds) {
        if (!Array.isArray(roomIds) || roomIds.length === 0) throw new TypeError('Outbox publication requires its rooms');
        if (this._outboxListeners.size === 0) return;
        for (const roomId of new Set(roomIds)) {
            const rows = await this.readUnresolvedMessages(roomId);
            this._emitOutboxRows(lease, roomId, rows);
        }
    }

    _emitOutboxRows(lease, roomId, rows) {
        this._assertSessionLease(lease, 'outbox projection');
        for (const listener of this._outboxListeners) listener({ roomId, rows });
    }

    _publishOutboxRecords(lease, roomId, records) {
        this._emitOutboxRows(lease, roomId, this._buildUnresolvedMessages(roomId, records));
    }

    async listOutbox(options = {}) {
        const lease = this._captureSessionLease();
        return await this._decryptedEventCache.listOutbox(this._leasePersistenceContext(lease), options);
    }

    async listAcceptedOutbox({ roomId }) {
        const lease = this._captureSessionLease();
        return await this._decryptedEventCache.listAcceptedOutbox(this._leasePersistenceContext(lease), { roomId });
    }

    async admitOperation({ roomId, clientEventId, intent, parent = null }, { signal = null, onCommitStart = null } = {}) {
        if (this._outboxRetired) throw createStaleSessionOperationError('outbox admission after retirement', { kind: 'identity', sessionGeneration: null, roomId: null, roomGeneration: null });
        const identityRefusal = this.getDeviceIdentityManager().sendAdmissionRefusal();
        if (identityRefusal) return identityRefusal;
        const lease = this._captureSessionLease();
        const admission = this._outboxAdmission.then(async () => {
            this._assertSessionLease(lease, 'outbox admission');
            signal?.throwIfAborted();
            onCommitStart?.();
            try {
                await this._decryptedEventCache.admitOperation({ roomId, clientEventId, intent, parent }, this._leasePersistenceContext(lease));
            } catch (error) {
                this._assertSessionLease(lease, 'outbox admission failure', error);
                if (error.code !== 'OUTBOX_STORAGE_FULL') this._recordError(error);
                return { outcome: 'refused', code: error.code === 'OUTBOX_STORAGE_FULL' ? 'OUTBOX_STORAGE_FULL' : 'OUTBOX_WRITE_FAILED',
                    message: error.code === 'OUTBOX_STORAGE_FULL'
                        ? "Couldn't save this message to send later — free up space or remove the attachment."
                        : 'Could not save on this device. Your text has not been cleared.', cause: error };
            }
            try { await this._publishOutboxState(lease, [roomId]); }
            catch (error) {
                this._assertSessionLease(lease, 'after admission projection', error);
                this._recordError(error);
            }
            this.resumeOutbox({ roomId }).catch(error => { if (lease.generation === this._sessionGeneration) this._recordError(error); });
            return { status: 'queued', roomId, clientEventId };
        });
        this._outboxAdmission = admission.then(() => undefined, () => undefined);
        return await admission;
    }

    async _queueOperation(roomId, visibleEventType, payload, options = {}) {
        const clientEventId = options.clientEventId ?? crypto.randomUUID();
        try {
            const result = await this.admitOperation({ roomId, clientEventId,
                intent: { operationType: visibleEventType, visibleEventType, payload,
                    visibleTargetEventId: payload.targetEventId == null ? (payload.messageId == null ? null : Number(payload.messageId)) : Number(payload.targetEventId),
                    visibleTargetAttachmentId: options.visibleTargetAttachmentId ?? null,
                    parentClientEventId: null, attachment: null } });
            if (result.outcome === 'refused') this._deliveryTracesByClientEventId.delete(clientEventId);
            return result;
        } catch (error) {
            this._deliveryTracesByClientEventId.delete(clientEventId);
            throw error;
        }
    }

    async retryOperation({ roomId, clientEventId }) {
        const identityRefusal = this.getDeviceIdentityManager().sendAdmissionRefusal();
        if (identityRefusal) return identityRefusal;
        return await this._outboxOwner(roomId).retry(clientEventId);
    }

    async discardOperation({ roomId, clientEventId }) {
        const identityRefusal = this.getDeviceIdentityManager().sendAdmissionRefusal();
        if (identityRefusal) return identityRefusal;
        return await this._outboxOwner(roomId).discard(clientEventId, 'user');
    }

    _resumeOutboxAfterRoomRemoval(roomId) {
        const generation = this._sessionGeneration;
        this.resumeOutbox({ roomId }).catch(error => {
            if (generation === this._sessionGeneration && !isExpectedPreconditionError(error)) this._recordError(error);
        });
    }

    _releaseAwaitingInvitation(roomId, lease) {
        this._assertSessionLease(lease, 'release awaiting acceptance');

        this.resumeOutbox({ roomId, reason: 'invitation' }).catch(error => {
            if (lease.generation === this._sessionGeneration) this._recordError(error);
        });
    }

    joinOutboxRooms() {
        const retirements = [...this._outboxRetirementJoins];
        return Promise.allSettled([...this._outboxResumes, ...retirements,
            ...[...this._outboxRoomOwners.values()].flatMap(owner => [owner.controls, owner.drain])]).then(outcomes => {
            const failed = outcomes.find(outcome => outcome.status === 'rejected');
            if (failed) throw failed.reason;
            for (const retirement of retirements) this._outboxRetirementJoins.delete(retirement);
        });
    }

    resumeOutbox({ roomId = null, reason = 'room-ready' } = {}) {
        if (this._outboxRetired) return Promise.reject(createStaleSessionOperationError('outbox resume after retirement', { kind: 'identity', sessionGeneration: null, roomId: null, roomGeneration: null }));
        let lease;
        try {
            lease = this._captureSessionLease();
        } catch (error) {
            return Promise.reject(error);
        }
        const resume = (async () => {
            let records;
            try {
                records = roomId === null ? await this._decryptedEventCache.listOutbox(this._leasePersistenceContext(lease)) : [];
                this._assertSessionLease(lease, 'outbox resume');
            } catch (error) {
                const rejection = staleLeaseRejection(error);
                if (rejection?.kind === 'superseded' && rejection.sessionGeneration === lease.generation
                    && lease.generation !== this._sessionGeneration) return;
                throw error;
            }
            const rooms = roomId === null ? new Set(records.map(record => record.roomId)) : new Set([roomId]);
            await Promise.all([...rooms].map(id => this._outboxOwner(id).wake(reason)));
        })();
        this._outboxResumes.add(resume);
        resume.then(() => this._outboxResumes.delete(resume), () => this._outboxResumes.delete(resume));
        return resume;
    }

    _retireOutboxRoom(owner) {
        const join = owner.retire();
        this._outboxRetirementJoins.add(join);
        return join;
    }

    _outboxOwner(roomId) {
        const lease = this._captureSessionLease(roomId);
        let owner = this._outboxRoomOwners.get(roomId);
        let predecessorJoin = Promise.resolve();
        if (owner && (owner.retired || owner.lease.roomLease.generation !== lease.roomLease.generation
            || ['generation', 'worker', 'serverProfileId', 'userId', 'deviceId'].some(field => owner.lease[field] !== lease[field]))) {
            predecessorJoin = this._retireOutboxRoom(owner);
            owner = null;
        }
        if (!owner) {
            owner = new OutboxRoomOwner(this, roomId, lease, predecessorJoin);
            this._outboxRoomOwners.set(roomId, owner);
        }
        return owner;
    }

    _outboxSuccessor(owner) {
        if (owner.lease.generation !== this._sessionGeneration) return null;
        const successor = this._outboxOwner(owner.roomId);
        return ['serverProfileId', 'userId', 'deviceId'].every(field => successor.lease[field] === owner.lease[field]) ? successor : null;
    }

    async readUnresolvedMessages(roomId) {
        return this._buildUnresolvedMessages(roomId, await this.listOutbox({ roomId }));
    }

    _buildUnresolvedMessages(roomId, records) {
        const currentUser = this._currentUser();
        return records.filter(record => record.disposition === 'pending').map(record => {
            const payload = record.intent.payload;
            const create = record.intent.visibleEventType === 'message.create';
            const target = record.intent.visibleTargetEventId !== null ? `message #${record.intent.visibleTargetEventId}`
                : record.intent.visibleTargetAttachmentId !== null ? `attachment ${record.intent.visibleTargetAttachmentId}` : 'this conversation';
            return {
                id: `pending:${record.clientEventId}`, roomId, forumThreadId: null, clientEventId: record.clientEventId, userId: record.userId,
                userDisplayName: payload.userDisplayName ?? currentUser.displayName, avatarUrl: currentUser.avatarUrl ?? null,
                message: create ? (payload.metadata?.type === 'attachment' ? 'Attachment waiting to send' : payload.message) : record.intent.attachment !== null ? `Attachment waiting to send: ${record.intent.attachment.filename}`
                    : record.intent.visibleEventType === 'message.edit' ? `Edit to ${target} waiting to send` : `Change to ${target} waiting to send`,
                type: 'text', createdAt: record.admittedAt, editedAt: null, editedBy: null,
                replyToId: create ? payload.replyToId : null, replyTo: create ? payload.replyTo : null,
                metadata: senderMessageMetadata(payload.metadata), mentions: payload.mentions ?? [], reactions: [], attachments: [],
                linkPreviews: [], isOwn: true,
                sendStatus: record.failure === null ? 'sending' : record.failure.kind === 'unconfirmed' ? 'indeterminate' : 'failed',
                sendUnconfirmed: record.prepared !== null, sendError: null, outboxFailure: record.failure,
                outboxDiscardable: this._decryptedEventCache.canDiscardOutbox(record),
                outboxTargetEventId: record.intent.visibleTargetEventId, outboxTargetAttachmentId: record.intent.visibleTargetAttachmentId,
                outboxOperation: true, source: 'client-v2-conversation-history-owner', owner: 'client-v2-conversation-history-owner'
            };
        });
    }

    async sendMessage(roomId, message, metadata = {}, clientEventId, deliveryTrace = null) {
        const currentUser = this._currentUser();
        if (deliveryTrace) this._deliveryTracesByClientEventId.set(clientEventId, deliveryTrace);
        try {
            return await this._queueOperation(roomId, 'message.create', {
                message: requireString(message, 'message'), type: 'text', metadata,
                replyToId: metadata.replyToId ?? null, replyTo: metadata.replyTo ?? null,
                mentions: metadata.mentions ?? [], userDisplayName: currentUser.displayName
            }, { clientEventId: requireString(clientEventId, 'clientEventId') });
        } catch (error) {
            this._deliveryTracesByClientEventId.delete(clientEventId);
            throw error;
        }
    }

    async editMessage(messageId, message, metadata = {}) {
        return await this._queueOperation(requireString(metadata.roomId, 'roomId'), 'message.edit', {
            targetEventId: requireString(messageId, 'messageId'), message: requireString(message, 'message'), metadata
        });
    }

    async hideMessageForMe(messageId, metadata = {}) {
        return await this._queueOperation(requireString(metadata.roomId, 'roomId'), MESSAGE_HIDE_EVENT_TYPE, { targetEventId: requireString(messageId, 'messageId') });
    }

    async deleteMessage(messageId, metadata = {}) {
        return await this._queueOperation(requireString(metadata.roomId, 'roomId'), 'message.delete', { targetEventId: requireString(messageId, 'messageId') });
    }

    async addReaction(messageId, reaction, metadata = {}, deliveryTrace = null) {
        const roomId = requireString(metadata.roomId, 'roomId');
        const payload = {
            targetEventId: requireString(messageId, 'messageId'), reaction: requireString(reaction, 'reaction'), userDisplayName: this._currentUser().displayName
        };
        const clientEventId = crypto.randomUUID();
        if (deliveryTrace) this._deliveryTracesByClientEventId.set(clientEventId, deliveryTrace);
        return await this._queueOperation(roomId, 'reaction.add', payload, { clientEventId });
    }

    async removeReaction(messageId, reaction, metadata = {}) {
        return await this._queueOperation(requireString(metadata.roomId, 'roomId'), 'reaction.remove', {
            targetEventId: requireString(messageId, 'messageId'), reaction: requireString(reaction, 'reaction'), userDisplayName: this._currentUser().displayName
        });
    }

    async createPoll(roomId, poll = {}) {
        const timeLimitHours = Number(poll.timeLimitHours ?? 24);
        if (!Number.isFinite(timeLimitHours) || timeLimitHours <= 0) throw new Error('Poll timeLimitHours must be positive');
        return await this._queueOperation(roomId, 'poll.create', { question: requireString(poll.question, 'question'),
            options: requirePollOptionTexts(poll.options, 'options'), multiChoice: poll.multiChoice === true,
            expiresAt: new Date(Date.now() + timeLimitHours * 3600000).toISOString(), userDisplayName: this._currentUser().displayName });
    }

    async votePoll(messageId, optionIndex, metadata = {}) {
        return await this._queueOperation(requireString(metadata.roomId, 'roomId'), 'poll.vote', {
            targetEventId: requireString(messageId, 'messageId'), optionIndex: requireSafeInteger(Number(optionIndex), 'optionIndex', { min: 0 }), userDisplayName: this._currentUser().displayName
        });
    }

    // Ephemeral events (typing) are encrypted with an MLS exporter secret for
    // the current epoch instead of an MLS application message. Application
    // messages consume sender-ratchet generations; high-frequency ephemeral
    // traffic through that ratchet would advance receivers past undecrypted
    // history generations and permanently break their decryption.


    async sendEphemeralEvent(roomId, visibleEventType, payload) {
        return await this._ephemeralRoomEvents.send(roomId, visibleEventType, payload);
    }


    async sendTypingState(roomId, isTyping) {
        try {
            const sent = await this.sendEphemeralEvent(roomId, 'typing', {
                isTyping: isTyping === true,
                userDisplayName: this._currentUser().displayName
            });
            this.logger?.client?.debug?.('[ConversationCryptoManager] typing state sent', {
                roomId,
                isTyping: isTyping === true
            });
            return sent;
        } catch (error) {
            // Typing is best-effort presence signaling: rooms without usable
            // local MLS state (lost-state recovery, pending join) cannot signal
            // typing, and that is an expected condition, not a failure.
            this.logger?.client?.debug?.('[ConversationCryptoManager] Skipped typing state send', {
                roomId,
                isTyping: isTyping === true,
                error: error?.message || String(error)
            });
            return null;
        }
    }

    async markAsRead(roomId, lastReadMessageId) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const sessionLease = this._captureSessionLease(normalizedRoomId);
        const scope = Object.freeze({
            serverProfileId: sessionLease.serverProfileId,
            userId: sessionLease.userId,
            deviceId: sessionLease.deviceId
        });
        const eventId = requireSafeInteger(lastReadMessageId, 'lastReadMessageId', { min: 1 });
        const application = this._decryptedEventCache.getApplication(String(eventId)) || null;
        const event = application?.event || null;
        const mlsGroupManager = this._mlsGroupManager();
        const state = typeof mlsGroupManager.getCachedRoomConversationMlsState === 'function'
            ? mlsGroupManager.getCachedRoomConversationMlsState(normalizedRoomId)
            : null;
        const membership = state?.requesterMembership;
        const readableTarget = application === null || (
            event?.roomId === normalizedRoomId &&
            event?.mlsGroupId === state?.group?.mlsGroupId &&
            event?.eventKind === 'application' &&
            (event?.visibleEventType === 'message.create' || event?.visibleEventType === 'poll.create') &&
            Number.isSafeInteger(event?.epoch) &&
            membership?.memberState === 'active' &&
            Number.isSafeInteger(membership?.addedEpoch) &&
            event.epoch >= membership.addedEpoch &&
            state?.requesterDeviceId === scope.deviceId
        );
        if (!readableTarget) {
            const error = new Error('[ConversationCryptoManager] read target is stale for the current room MLS access generation');
            error.code = 'E2EE_READ_TARGET_STALE';
            throw error;
        }
        const eventIds = [eventId];
        const data = await this._request('e2eeMarkEncryptedRoomEventsRead', {
            ...this._base(scope),
            roomId: normalizedRoomId,
            readerDeviceId: scope.deviceId,
            eventIds
        }, RESPONSE_EVENTS.eventsRead);
        this._assertSessionLease(sessionLease, 'after encrypted read request');
        const dto = {
            roomId: normalizedRoomId,
            lastReadMessageId: String(eventId),
            readAt: requireString(data.readAt, 'readAt'),
            unreadCount: 0
        };
        await this._publishConversationEvent('messagesRead', dto, 'response', sessionLease);
        return dto;
    }

    async getUnreadCounts(roomIds, options = {}) {
        const ids = requireArray(roomIds, 'roomIds').map((roomId, index) => requireString(roomId, `roomIds[${index}]`));
        if (ids.length === 0) {
            return {};
        }
        const signal = options.signal || null;
        const sessionLease = this._captureSessionLease();
        const roomLeases = ids.map((roomId) => this.captureRoomOperationLease({ roomId }));
        throwIfAborted(signal, 'unread count request');
        const scope = Object.freeze({
            serverProfileId: sessionLease.serverProfileId,
            userId: sessionLease.userId,
            deviceId: sessionLease.deviceId
        });
        const data = await this._request('e2eeGetEncryptedRoomUnreadCounts', {
            ...this._base(scope),
            requesterDeviceId: scope.deviceId,
            roomIds: ids
        }, RESPONSE_EVENTS.unreadCounts);
        this._assertSessionLease(sessionLease, 'after unread count request');
        for (const lease of roomLeases) {
            this.assertRoomOperationLease(lease, 'after unread count request');
        }
        throwIfAborted(signal, 'unread count response');
        return requirePlainObject(data.counts, 'unread counts');
    }

    uploadFileAttachment(upload) {
        if (this._outboxRetired) return Promise.reject(createStaleSessionOperationError('attachment admission after retirement', { kind: 'identity', sessionGeneration: null, roomId: null, roomGeneration: null }));
        const identityRefusal = this.getDeviceIdentityManager().sendAdmissionRefusal();
        if (identityRefusal) return Promise.resolve(identityRefusal);
        const admission = this._attachmentUploads.admit(upload, operation => this.admitOperation(operation, upload));
        this._outboxAttachmentAdmissions.add(admission);
        admission.finally(() => this._outboxAttachmentAdmissions.delete(admission)).catch(() => {});
        return admission;
    }

    async deleteAttachment(attachmentId, metadata = {}) {
        return await this._queueOperation(requireString(metadata.roomId, 'roomId'), 'attachment.delete', {
            attachmentId: requireString(attachmentId, 'attachmentId'), messageId: requireString(metadata.messageId, 'messageId'),
            filename: requireString(metadata.filename, 'filename'), deletedByName: this._currentUser().displayName
        }, { visibleTargetAttachmentId: attachmentId });
    }

    async createEncryptedAttachmentDownloadAuthorization(attachmentId, metadata = {}) {
        return await this._attachmentUploads.createDownloadAuthorization(attachmentId, metadata);
    }

    publishLocalApplicationEvent(applicationEvent) {
        requirePlainObject(applicationEvent, 'applicationEvent');
        const sessionLease = this._captureSessionLease(applicationEvent.event.roomId);
        return this._publishApplication(applicationEvent, 'response', sessionLease);
    }

    async exportDecryptedApplicationEventRecordPage({ roomId, startEventId, endEventId, afterEventId, limit }) {
        const sessionLease = this._captureSessionLease(roomId);
        this._assertSessionLease(sessionLease, 'before decrypted cache export');
        const page = await this._decryptedEventCache.exportApplicationRecordPage({
            roomId,
            startEventId,
            endEventId,
            afterEventId,
            limit,
            persistenceContext: this._leasePersistenceContext(sessionLease)
        });
        this._assertSessionLease(sessionLease, 'after decrypted cache export');
        return page;
    }

    async importDecryptedApplicationEventRecords({ roomId, records, provenance } = {}) {
        const sessionLease = this._captureSessionLease(roomId);
        const normalizedRecords = requireArray(records, 'records');
        for (const [index, record] of normalizedRecords.entries()) {
            const normalizedRecord = requirePlainObject(record, `records[${index}]`);
            const event = normalizeStoredEvent(
                requirePlainObject(normalizedRecord.event, `records[${index}].event`)
            );
            const aad = parseStoredAuthenticatedData(
                event.authenticatedData,
                `records[${index}].event.authenticatedData`
            );
            this._assertEventMatchesAuthenticatedData(event, aad, `records[${index}].event`);
            if (event.recipientDeviceId !== null && event.recipientDeviceId !== sessionLease.deviceId) {
                throw new Error('[ConversationCryptoManager] imported application recipient does not own this event');
            }
            this._assertApplicationMatchesAuthenticatedData({
                event,
                visibleEventType: requireString(
                    normalizedRecord.visibleEventType,
                    `records[${index}].visibleEventType`
                ),
                payload: requirePlainObject(normalizedRecord.payload, `records[${index}].payload`)
            }, aad, `records[${index}]`);
        }
        const imported = await this._decryptedEventCache.importApplicationRecords({
            roomId,
            records: normalizedRecords,
            provenance,
            persistenceContext: this._leasePersistenceContext(sessionLease)
        });
        if (normalizedRecords.length > 0) {
            this._notifyDurableApplications(roomId, Math.min(...normalizedRecords.map(record => record.event.eventId)));
        }
        return imported;
    }

    getDiagnostics() {
        const identityManager = this.getDeviceIdentityManager();
        const worker = identityManager && typeof identityManager.getWorkerClient === 'function'
            ? identityManager.getWorkerClient()
            : null;
        const attachmentSnapshot = this._attachmentUploads.snapshot();
        return Object.freeze({
            ...this._diagnosticsRecorder.snapshot(),
            pendingEncryptedAttachmentUploadCount: attachmentSnapshot.pendingUploadCount,
            completedEncryptedAttachmentUploadCount: attachmentSnapshot.completedUploadCount,
            decryptWorker: compactDecryptWorkerDiagnostics(worker)
        });
    }
}

export default ConversationCryptoManager;

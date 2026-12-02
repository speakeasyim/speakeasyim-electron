import { STATES as DRAIN_STATES, EVENTS as DRAIN_EVENTS, OUTCOMES as DRAIN_OUTCOMES, createDrain, transition as transitionDrain, mayDetach, outcome as drainOutcome, planApplications, classifyFailure as classifyDrainFailure, presentation as drainPresentation } from './mlsGroup/retainedDrain.js';
import { markExpectedPrecondition, RETAINED_ROOM_HISTORY_PENDING_CODE, isExpectedPreconditionError, workerLossLogLevel } from '../client-v2/shared/preconditionErrorCodes.js';
import { MLS_SENDER_GENERATION_BUDGET_REACHED } from './conversationCrypto/contracts.js';
import { createUnverifiedUserRootChangeError, isUnverifiedUserRootChangeError, isHistoricalApplicationForwardSecrecyLoss, unavailableSenderCode, isSetAsideApplicationReceipt, isTerminalRoomMlsLocalReadError } from './conversationCrypto/errors.js';
import { rehydrateHistoryPageEvents, parseStoredAuthenticatedData } from './conversationCrypto/normalizers.js';
import { RoomAuthorityTurn, roomAuthorityPreparation, isRoomAuthorityTerminalRefusalCode } from './mlsGroup/authorityTurns.js';
import { assertAuthorityTransitionResponse, assertAuthorityTransitionChanged, isRoomCaptureCancellation, assertRoomAuthorityPrepareRefusal, isRoomAuthorityPrepareRefusalCode } from '../../shared/roomAuthorityTransitionContract.mjs';
import { canonicalAuthorityJson } from '../../shared/authorityValueContract.mjs';
import {
    readUndeliverableRoomEvent,
    ROOM_CATCH_UP_PAGE_EVENT_KINDS,
    ENCRYPTED_ROOM_HISTORY_PAGE_LIMIT,
    E2EE_ROOM_MLS_STATE_ROSTER_PAGE_LIMIT,
    ROOM_ADMISSION_AUTHENTICATED_DATA_FIELDS,
    ROOM_ADMISSION_AUTHORIZATION_FIELDS,
    ROOM_ADMISSION_OWNER_AUTHORITY_CHAIN_ENTRY_FIELDS,
    isRoomMlsStateRefusalCode,
    roomMlsStateAvailable,
    roomMlsStateRefused,
    assertResyncLeafIndex,
    ROOM_EXTERNAL_JOIN_PUBLICATION_COMMITTED_STATUS,
    CONVERSATION_ACCESS_DENIED_CODE
} from '../../shared/e2eeDeliveryContract.mjs';
import {
    PRIVATE_ROOM_ADMISSION_BATCH_MAX,
    PRIVATE_ROOM_PURGE_CONFIRMATION_PAYLOAD_FIELDS,
    assertPrivateRoomPurgeConfirmationPayload
} from '../../shared/roomDtoContract.mjs';
import { createHighPriorityWorkerFacade, failuresBeyondWorkerLoss, getMlsWorkerAuthorityIdentity } from './E2eeMlsWorkerClient.js';
import { isOwnedWorkerPoolCancellation } from './E2eeMlsWorkerPool.js';
import {
    CREATE_PREPARED_FIELDS, RESPONSE_EVENTS
} from './mlsGroup/wireContracts.js';
import {
    isPlainObject, requireArray, requireExactObject, requireInteger, requireWireInteger,
    requireNullableString, requirePlainObject, requireString
} from './mlsGroup/wireValidation.js';
import {
    base64UrlDecode, canonicalBase64UrlJson, canonicalJson, decodeAuthenticatedDataJson,
    describeAuthorityDevice, describeObjectKeys, deviceCredentialSignaturePayload, sha256Base64Url
} from './mlsGroup/encoding.js';
import {
    ROOM_HISTORY_ROOT_UNVERIFIABLE_CODE, ROOM_MLS_KEY_CHANGE_NOTICE_EVENT_KIND, ROOM_MLS_MAILBOX_TARGETS_EMPTY_CODE,
    createExternalJoinDiscardAggregateError, createLocalRoomMlsStateLostError,
    createRoomMlsEnrollmentParkedError, createRoomMlsError, createRoomMlsContextError, isRoomCatchUpServerRefusal,
    createRoomMlsOperationStaleError, createRoomMlsResetRequiredError,
    createRoomMlsUnauthorizedAdmissionError,
    isLocalRoomMlsStateLostError, isTrustedRootPinStaleOutcome
} from './mlsGroup/errors.js';
import {
    activeMemberRosterProjection, normalizeExternalJoinInfo, normalizeGroup,
    normalizeGroupContext, normalizeLocalGroupContextComparison, normalizeLocalRoomMlsMembers, normalizePreparedContext,
    rosterSignature
} from './mlsGroup/normalizers/group.js';
import {
    PROTOCOL_CONTROL_EVENT_KINDS, ROOM_MLS_IDENTITY_REPLACEMENT_NOTICE_REASON, localDeviceNoticeClientEventKey,
    localDeviceNoticeComparableRecord, localDeviceNoticeMetadataKey,
    normalizeLocalRoomMlsDeviceNoticeEvent,
    requireEncryptedRoomProtocolControlEvent, requireRoomSecurityNotice
} from './mlsGroup/normalizers/notices.js';
import {
    assembleRoomStatePages, normalizeIdentityReplacementRoom, normalizePublishedExternalJoinInfoResponse,
    normalizeResponseData, normalizeRoomMlsCommitEvent,
    normalizeRoomStatePage
} from './mlsGroup/normalizers/roomState.js';
import {
    normalizeRoomOwnerAuthority,
    normalizePreparedRoomAdmissionAuthorization,
    normalizeRoomAdmissionJoinPreparedResponse
} from './mlsGroup/normalizers/roomAdmissionAuthorization.js';
import { createLocalDeviceNoticeCache } from './mlsGroup/deviceNoticeCache.js';
import {
    parkedEnrollmentMatchesState, parkedEnrollmentRecord, readVerifiedCurrentMarker,
    verifiedCurrentMarkerMatchesState, writeVerifiedCurrentMarker
} from './mlsGroup/markers.js';
import { verifyActiveMembersAgainstIdentityAuthority } from './mlsGroup/activeMemberAuthority.js';
import { verifyRoomAdmissionAuthorizationEvidence } from './mlsGroup/roomAdmissionAuthorization.js';
import { exportRoomMediaEpoch } from './mlsGroup/roomMediaEpoch.js';
import { ROOM_RESET_LIFECYCLE_EVENTS, RoomActorRegistry, roomActorConnection } from './mlsGroup/roomActor.js';

const ROOM_LEAF_COMMIT_EXECUTION_KINDS = Object.freeze(['room_member_remove', 'room_device_remove', 'room_drain_remove', 'room_identity_replace_remove']);

const E2EE_PROTOCOL = 'speakeasy-e2ee-v1';
const E2EE_CIPHERSUITE = 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519';
const E2EE_MLS_PROTOCOL_VERSION = 'mls-1.0';
const DEVICE_IDENTITY_READY_EVENT = 'e2ee-device-identity-ready';
const OWNER_ROLE_TRANSITION_GENESIS_HASH = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const OWNER_ROLE_TRANSITION_FIELDS = Object.freeze([
    'protocol',
    'operationKind',
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'eventKind',
    'priorOwnerUserId',
    'priorOwnerDeviceId',
    'priorOwnerMembershipGeneration',
    'priorOwnerRoleEpoch',
    'successorUserId',
    'nextOwnerRoleEpoch',
    'priorTransitionHash',
    'nonce',
    'issuedAt',
    'expiresAt'
]);

function ownerRoleTransitionMlsAad(transition, transitionHash) {
    return Object.freeze({
        protocol: transition.protocol,
        serverProfileId: transition.serverProfileId,
        roomId: transition.roomId,
        mlsGroupId: transition.mlsGroupId,
        groupSequence: transition.groupSequence,
        epoch: transition.epoch,
        eventKind: 'application',
        senderUserId: transition.priorOwnerUserId,
        senderDeviceId: transition.priorOwnerDeviceId,
        clientEventId: transition.nonce,
        // The native application-encryption API accepts the fixed MLS AAD
        // envelope. Commit its final field to the complete canonical owner
        // transition so every authority field remains MLS-authenticated.
        createdAt: transitionHash
    });
}

function normalizeRoomAdmissionAuthenticatedData(authenticatedData, expected, evidence) {
    const aad = decodeAuthenticatedDataJson(authenticatedData, 'roomAdmission.authenticatedData');
    requireExactObject(aad, ROOM_ADMISSION_AUTHENTICATED_DATA_FIELDS, 'roomAdmission.authenticatedData');
    const normalized = Object.freeze({
        protocol: requireString(aad.protocol, 'roomAdmission.authenticatedData.protocol'),
        serverProfileId: requireString(aad.serverProfileId, 'roomAdmission.authenticatedData.serverProfileId'),
        roomId: requireString(aad.roomId, 'roomAdmission.authenticatedData.roomId'),
        mlsGroupId: requireString(aad.mlsGroupId, 'roomAdmission.authenticatedData.mlsGroupId'),
        groupSequence: requireInteger(aad.groupSequence, 'roomAdmission.authenticatedData.groupSequence'),
        epoch: requireInteger(aad.epoch, 'roomAdmission.authenticatedData.epoch'),
        eventKind: requireString(aad.eventKind, 'roomAdmission.authenticatedData.eventKind'),
        senderUserId: requireString(aad.senderUserId, 'roomAdmission.authenticatedData.senderUserId'),
        senderDeviceId: requireString(aad.senderDeviceId, 'roomAdmission.authenticatedData.senderDeviceId'),
        clientEventId: requireString(aad.clientEventId, 'roomAdmission.authenticatedData.clientEventId'),
        admissionAuthorizationId: requireString(
            aad.admissionAuthorizationId,
            'roomAdmission.authenticatedData.admissionAuthorizationId'
        ),
        admissionAuthorizationHash: requireString(
            aad.admissionAuthorizationHash,
            'roomAdmission.authenticatedData.admissionAuthorizationHash'
        ),
        createdAt: requireString(aad.createdAt, 'roomAdmission.authenticatedData.createdAt')
    });
    for (const fieldName of [
        'serverProfileId',
        'roomId',
        'mlsGroupId',
        'groupSequence',
        'epoch',
        'senderUserId',
        'senderDeviceId',
        'clientEventId'
    ]) {
        if (normalized[fieldName] !== expected[fieldName]) {
            throw createRoomMlsError(`room admission authenticated data ${fieldName} does not match`);
        }
    }
    if (normalized.protocol !== E2EE_PROTOCOL || normalized.eventKind !== 'mls_commit') {
        throw createRoomMlsError('room admission authenticated data protocol or event kind is invalid');
    }
    const normalizedEvidence = requirePlainObject(evidence, 'roomAdmissionAuthorization');
    if (
        normalized.admissionAuthorizationId
            !== requireString(normalizedEvidence.authorizationId, 'roomAdmissionAuthorization.authorizationId')
        || normalized.admissionAuthorizationHash
            !== requireString(normalizedEvidence.canonicalHash, 'roomAdmissionAuthorization.canonicalHash')
    ) {
        throw createRoomMlsError('room admission authenticated data does not bind its authorization evidence');
    }
    return normalized;
}

function freezeRoomAdmissionOwnerAuthorityChain(evidence, fieldName = 'roomAdmissionAuthorization') {
    return Object.freeze(requireArray(
        requirePlainObject(evidence, fieldName).ownerAuthorityChain,
        `${fieldName}.ownerAuthorityChain`
    ).map((entry, index) => {
        const entryLabel = `${fieldName}.ownerAuthorityChain[${index}]`;
        requireExactObject(entry, ROOM_ADMISSION_OWNER_AUTHORITY_CHAIN_ENTRY_FIELDS, entryLabel);
        return Object.freeze({
            transition: Object.freeze({
                ...requirePlainObject(entry.transition, `${entryLabel}.transition`)
            }),
            canonicalBytes: requireString(entry.canonicalBytes, `${entryLabel}.canonicalBytes`),
            transitionHash: requireString(entry.transitionHash, `${entryLabel}.transitionHash`),
            signature: requireString(entry.signature, `${entryLabel}.signature`),
            signerCertificateChain: Object.freeze(requireArray(
                entry.signerCertificateChain,
                `${entryLabel}.signerCertificateChain`
            ).map((certificateEntry, certificateIndex) => Object.freeze({
                ...requirePlainObject(
                    certificateEntry,
                    `${entryLabel}.signerCertificateChain[${certificateIndex}]`
                )
            })))
        });
    }));
}

function ownerAuthorityChainForks(left, right) {
    const shared = Math.min(left.length, right.length);
    for (let index = 0; index < shared; index += 1) {
        if (left[index].transitionHash !== right[index].transitionHash) return true;
    }
    return false;
}

function ownerAuthorityChainEndsAt(chain, transitionHash) {
    return transitionHash === OWNER_ROLE_TRANSITION_GENESIS_HASH
        ? chain.length === 0
        : chain.length > 0 && chain[chain.length - 1].transitionHash === transitionHash;
}

function readyRoomActorScope(deviceIdentityManager) {
    try {
        return deviceIdentityManager.getReadyScope();
    } catch (error) {
        if (error?.code === 'E2EE_DEVICE_IDENTITY_NOT_READY') return null;
        throw error;
    }
}

function authorityTurnDiagnostics(turn) {
    return Object.freeze({
        roomId: turn.lease.roomId, operationId: turn.operationId,
        transitionId: turn.transition?.transitionId ?? null, state: turn.transition?.state ?? null,
        transitionRevision: turn.transition?.transitionRevision ?? null,
        intentKind: turn.intentKind, executionKind: turn.transition?.executionKind ?? null,
        nativeInvocationCount: turn.nativeInvocationCount
    });
}

const ROOM_MLS_AUTHORITY_REFRESH_REQUIRED = Symbol('room-mls-authority-refresh-required');
const ROOM_MLS_PUBLICATION_UNREPAIRED = Symbol('room-mls-publication-unrepaired');
const ROOM_MLS_PUBLICATION_DEFERRED_CODES = new Set(['E2EE_ROOM_MLS_PUBLICATION_RATE_LIMITED', 'E2EE_ROOM_MLS_PUBLICATION_STALE']);

export class MLSGroupManager {
    #roomEpochRotations = new Map();
    #roomAuthorityTurns = new Map();
    #retiredRoomAuthorityTurns = new Map();
    #leafRemovalDemand = new Map();
    #appliedRoomEpochs = new Map();
    #roomCatchUpCursors = new Map();
    #retainedRoomDrains = new Map();
    #roomActors = null;
    #roomSessionSettlement = null;
    #identityReadySessionSettlement = null;
    #identityReadyRoomSessionReset = null;

    _publishOwnerAuthorityHead(roomId, { mlsGroupId, genesisOwnerUserId, chain }) {
        const currentHead = this._ownerAuthorityHeadsByRoomId.get(roomId);
        const current = currentHead?.mlsGroupId === mlsGroupId
            ? (this._ownerAuthorityChainsByRoomId.get(roomId) ?? Object.freeze([])) : Object.freeze([]);
        if (ownerAuthorityChainForks(current, chain)) {
            throw createRoomMlsError('room owner authority chain forks from the locally verified chain');
        }
        if (currentHead?.mlsGroupId === mlsGroupId && current.length >= chain.length) return currentHead;
        const tip = chain.length === 0 ? null : chain[chain.length - 1];
        const head = Object.freeze({
            roomId, mlsGroupId,
            ownerUserId: tip === null ? genesisOwnerUserId : tip.transition.successorUserId,
            ownerMembershipGeneration: tip === null ? 1 : null,
            ownerRoleEpoch: tip === null ? 1 : tip.transition.nextOwnerRoleEpoch,
            transitionHash: tip === null ? OWNER_ROLE_TRANSITION_GENESIS_HASH : tip.transitionHash
        });
        this._ownerAuthorityHeadsByRoomId.set(roomId, head);
        this._ownerAuthorityChainsByRoomId.set(roomId, chain);
        return head;
    }

    _invalidateOwnerAuthorityHead(roomId) {
        this._ownerAuthorityHeadsByRoomId.delete(roomId);
    }

    subscribeRoomEvents(roomId, listener) {
        return this.#roomActors.subscribe(requireString(roomId, 'roomId'), listener);
    }

    roomActor(serverProfileId, roomId) {
        const readyScope = readyRoomActorScope(this.getDeviceIdentityManager());
        if (!readyScope) return null;
        if (readyScope.serverProfileId !== serverProfileId) {
            throw Object.assign(createRoomMlsError('Room authority server profile does not match the ready E2EE scope'), {
                code: 'E2EE_ROOM_AUTHORITY_SCOPE_MISMATCH'
            });
        }
        return this.#roomActors.actor(serverProfileId, requireString(roomId, 'roomId'));
    }

    _roomActor(roomId) {
        return this.#roomActors.actor(requireString(this._identity().scope.serverProfileId, 'scope.serverProfileId'), roomId);
    }

    _existingRoomActor(roomId) {
        const readyScope = readyRoomActorScope(this.getDeviceIdentityManager());
        return readyScope ? this.#roomActors.existing(readyScope.serverProfileId, roomId) : null;
    }

    observeConnectionChanged({ connectionGeneration, ready }) {
        for (const actor of this.#roomActors.actors()) actor.post({ type: 'ConnectionChanged', connectionGeneration, ready });
        if (ready) for (const drain of this.#retainedRoomDrains.values()) {
            Promise.resolve(drain.task).then(() => {
                if (this.#retainedRoomDrains.get(drain.state.request.roomId) === drain) return this.drainRetainedRoomMailbox(drain.state.request);
            }).catch(error => {
                this._recordError(error);
                const level = isExpectedPreconditionError(error) ? 'debug' : 'error';
                this.logger.client[level]('[MLSGroupManager] retained room reconnect failed', { error: error.message, code: error.code });
            });
        }
    }

    requestRoomLocalStateResync(roomId) {
        const readyScope = readyRoomActorScope(this.getDeviceIdentityManager());
        if (!readyScope) return false;
        this.roomActor(readyScope.serverProfileId, requireString(roomId, 'roomId')).post({ type: 'LocalStateResyncRequested' });
        return true;
    }

    openRoomResetGate(roomId) {
        this._existingRoomActor(requireString(roomId, 'roomId'))?.post({ type: 'ResetGateOpened' });
    }

    getRoomActorSnapshot(roomId) {
        return this._existingRoomActor(requireString(roomId, 'roomId'))?.snapshot() ?? null;
    }

    _assertRoomAuthorityIncarnation(roomId, roomIncarnationId) {
        const actor = this._existingRoomActor(roomId);
        if (!actor || actor.acceptsIncarnation(roomIncarnationId)) return;
        actor.post({ type: 'IncarnationObserved', roomIncarnationId });
        throw createRoomMlsOperationStaleError({ roomId, reason: 'server room incarnation changed' });
    }

    _createRoomActorEffects({ serverProfileId, roomId }) {
        return Object.freeze({
            run: (kind, input) => this._runRoomActorOp(kind, { ...input, roomId }),
            capture: connectionLease => {
                const { scope, worker } = this._identity();
                return this._createRoomOperationLease(roomId, { scope, worker, connectionLease });
            },
            captureRetirement: () => this._createRoomRetirementLease(roomId),
            leafRemovalReady: () => readyRoomActorScope(this.getDeviceIdentityManager())?.serverProfileId === serverProfileId,
            isOwnedConnectionCancellation: (error, lease) => lease.connectionLease !== null && this.socketGateway.isOwnedConnectionCancellation(error, lease.connectionLease),
            reobserveRetirement: lease => this._reobserveRoomAuthorityTurns(lease.actor),
            fence: lease => {
                const fetch = this._roomStateFetchPromises.get(roomId);
                const advance = this._roomMlsAdvanceLocksByRoomId.get(roomId);
                this._fenceRoomAuthorityTurnWaiters(lease);
                this._clearRoomState(roomId, null, false);
                return [fetch?.lease.tenure === lease.tenure ? fetch.promise : null, advance].filter(Boolean);
            },
            settleTurns: lease => this._settleRoomMembershipAuthorityTurns(lease),
            retire: lease => lease.worker.retireRoomConversationMlsStateForMembershipLoss({ deviceId: lease.deviceId, roomId }),
            detach: async (lease, ownMailbox = null) => {
                if (ownMailbox !== null) {
                    const drainLease = this._createOwnMailboxDrainLease(roomId, { scope: lease.scope, worker: lease.worker });
                    const result = await this._drainOwnRoomMailbox({ roomId, ...ownMailbox, scope: lease.scope, worker: lease.worker, lease: drainLease });
                    if (result.outcome === 'refused') throw createRoomMlsOperationStaleError({ roomId, reason: 'own mailbox drain refused before detach' });
                    if (result.outcome !== 'drained') throw Object.assign(new Error('Earlier messages are still downloading. Try again.'), { code: RETAINED_ROOM_HISTORY_PENDING_CODE });
                }
                return await this._detachRoomConversationMlsState({ worker: lease.worker, deviceId: lease.deviceId, roomId, reason: 'room-reset' });
            },
            leafRemoval: lease => this.runRoomLeafRemovalOp(serverProfileId, roomId, lease),
            resetGate: key => this.roomResetGate(key),
            emit: (eventName, event, recipients) => {
                if (ROOM_RESET_LIFECYCLE_EVENTS.includes(eventName)) {
                    this.roomResetListener[eventName](event);
                    return;
                }
                this.#roomActors.deliver(roomId, eventName, event, recipients);
            },
            appliedEpoch: appliedRoomId => this.#appliedRoomEpochs.get(appliedRoomId) ?? null,
            cachedGroup: cachedRoomId => {
                const lease = this._groupLeasesByRoomId.get(cachedRoomId);
                return this._isRoomOperationLeaseCurrent(lease) && this.getCachedRoomConversationMlsState(cachedRoomId)
                    ? this._groupsByRoomId.get(cachedRoomId) ?? null
                    : null;
            }
        });
    }

    async _runRoomActorOp(kind, input) {
        if (kind === 'reset') return await input.retirement;
        const lease = input.lease;
        const owner = this._createRoomOperationOwner(lease);
        if (owner.outcome === 'refused') return owner;
        const operation = { scope: lease.scope, worker: lease.worker, lease, owner };
        const running = (async () => {
            if (kind === 'resume') return await this._readRoomAuthoritySnapshot(input.roomId, operation);
            const reason = input.options.find(options => typeof options.reason === 'string')?.reason;
            if (kind === 'catchUp') return await this._catchUpRoomConversationMls(input.roomId, {
                ...(reason ? { reason } : {}),
                ...(input.options.some(requested => requested.includeCurrentEpoch === true) ? { includeCurrentEpoch: true } : {}),
                connectionLease: lease.connectionLease
            }, operation);
            if (kind !== 'join') throw new TypeError(`[MLSGroupManager] unknown room actor op ${kind}`);
            const options = {
                ...(reason ? { reason } : {}),
                ...(input.options.every(requested => requested.allowStaleLocalEpoch === true) ? { allowStaleLocalEpoch: true } : {}),
                ...(input.localStateLost === true ? { localStateLost: true } : {}),
                ...(input.options.some(requested => requested.priority === 'foreground') ? { priority: 'foreground' } : {}),
                connectionLease: lease.connectionLease
            };
            const result = await this._ensureRoomConversationGroup(input.roomId, options, operation);
            if (result.outcome === 'refused') return result;
            if (input.options.some(requested => requested.reason === 'media')) await this._redeliverAppliedRoomEpoch(input.roomId, result.value);
            return result;
        })();
        try {
            return await this._trackRoomOperationRoot(owner, running);
        } finally {
            await owner.rawSettlement;
        }
    }

    async _readRoomAuthoritySnapshot(roomId, operation) {
        const { scope, lease, owner } = operation;
        const result = await this._request('e2eeGetRoomConversationMlsState', Object.freeze({
            ...this._base(scope),
            roomId,
            requesterDeviceId: scope.deviceId,
            rosterPageOffset: 0,
            rosterPageLimit: E2EE_ROOM_MLS_STATE_ROSTER_PAGE_LIMIT
        }), RESPONSE_EVENTS.state, lease, owner);
        if (result.outcome === 'refused') return await this._settleRoomStateRefusal(result, lease);
        {
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
        }
        const page = result.value;
        return roomMlsStateAvailable(Object.freeze({ authorityScope: page.authorityScope, group: page.group, requesterMembership: page.requesterMembership }));
    }

    async _redeliverAppliedRoomEpoch(roomId, group) {
        const lease = this._createRoomOperationLease(roomId);
        await this._withRoomMlsAdvanceLock(roomId, async () => {
            {
                const disposition = this._assertRoomOperationLease(lease);
                if (disposition) return disposition;
            }
            const recorded = this.#appliedRoomEpochs.get(roomId);
            if (recorded?.mlsGroupId !== group.mlsGroupId) {
                throw createRoomMlsError('media room join has no applied room epoch');
            }
            await this._recordAppliedRoomEpoch({
                roomId,
                mlsGroupId: recorded.mlsGroupId,
                epoch: recorded.epoch,
                worker: lease.worker,
                deviceId: lease.deviceId,
                identityAuthority: recorded.identityAuthority,
                assertCurrent: () => this._assertRoomOperationLease(lease)
            });
        });
    }

    async _recordAppliedRoomEpoch({ roomId, mlsGroupId, epoch, worker, deviceId, identityAuthority, assertCurrent }) {
        {
            const disposition = assertCurrent();
            if (disposition) return disposition;
        }
        const recorded = this.#appliedRoomEpochs.get(roomId);
        if (recorded?.mlsGroupId === mlsGroupId && recorded.epoch > epoch) return;
        const applied = Object.freeze({ mlsGroupId, epoch, identityAuthority });
        this.#appliedRoomEpochs.set(roomId, applied);
        if (!this.#roomActors.hasListeners(roomId)) return;
        const actor = this._roomActor(roomId);
        if (!actor.scope) {
            this.logger.client.debug?.('[MLSGroupManager] room epoch applied before its room authority scope; resuming the room', { epoch });
            actor.post({ type: 'ScopeRequired' });
            return;
        }
        const roomIncarnationId = actor.scope.roomIncarnationId;
        const recipients = this.#roomActors.undeliveredListeners(roomId, JSON.stringify([roomIncarnationId, mlsGroupId, epoch]));
        if (!recipients.length) return;
        const mediaEpoch = await exportRoomMediaEpoch(worker, { deviceId, roomId, roomIncarnationId, identityAuthority, mlsGroupId });
        if (mediaEpoch.mlsGroupId !== mlsGroupId || mediaEpoch.epoch !== epoch) {
            throw createRoomMlsError('room media epoch export does not match the applied room epoch');
        }
        {
            const disposition = assertCurrent();
            if (disposition) return disposition;
        }
        if (this.#appliedRoomEpochs.get(roomId) !== applied) {
            this.logger.client.debug?.('[MLSGroupManager] room epoch superseded during its export', { roomIncarnationId, epoch });
            return;
        }
        actor.post({
            type: 'EpochApplied', roomIncarnationId, mlsGroupId, epoch, recipients,
            mediaEpoch: Object.freeze({ baseKey: mediaEpoch.baseKey, roster: mediaEpoch.roster })
        });
    }

    async _recordVerifiedRoomEpoch({ state, worker, scope, assertCurrent }) {
        await this._withRoomMlsAdvanceLock(state.roomId, () => this._recordAppliedRoomEpoch({
            roomId: state.roomId,
            mlsGroupId: state.group.mlsGroupId,
            epoch: state.group.epoch,
            worker,
            deviceId: scope.deviceId,
            identityAuthority: state.preparedContext.identityAuthority,
            assertCurrent
        }));
    }

    async _finalizeRoomMlsPendingStateAndRecordEpoch(args) {
        return await this._withRoomMlsAdvanceLock(args.finalize.roomId,
            () => this._finalizeRoomMlsPendingStateAndRecordEpochExclusive(args));
    }

    async _finalizeRoomMlsPendingStateAndRecordEpochExclusive({ worker, finalize, identityAuthority, assertCurrent, onFinalized = () => undefined, adopt = true, commitContext = 'room-state' }) {
        const turns = [...this.#roomAuthorityTurns.values()].filter(turn =>
            turn.nativeResult?.pendingStateId === finalize.pendingStateId &&
            getMlsWorkerAuthorityIdentity(turn.lease.worker) === getMlsWorkerAuthorityIdentity(worker));
        for (const turn of turns) {
            if (this._validateRoomAuthorityNative(turn) !== finalize.acceptedEpoch) {
                throw turn.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
            }
        }
        await worker.finalizeRoomConversationMlsPendingState(finalize);
        for (const turn of this.#roomAuthorityTurns.values()) {
            if (turn.nativeResult?.pendingStateId === finalize.pendingStateId &&
                getMlsWorkerAuthorityIdentity(turn.lease.worker) === getMlsWorkerAuthorityIdentity(worker)) {
                turn.nativeDisposition = 'finalized';
            }
        }
        onFinalized();
        if (commitContext === 'room-state') await this._recordAppliedRoomEpoch({
            roomId: finalize.roomId,
            mlsGroupId: finalize.mlsGroupId,
            epoch: finalize.acceptedEpoch,
            worker,
            deviceId: finalize.deviceId,
            identityAuthority,
            assertCurrent
        });
        if (adopt) for (const turn of turns) {
            const verified = await this._readLocalGroupState({ worker, deviceId: finalize.deviceId,
                roomId: finalize.roomId, mlsGroupId: finalize.mlsGroupId });
            if (!verified?.hasGroupState || verified.epoch !== finalize.acceptedEpoch) {
                throw turn.error('E2EE_AUTHORITY_TRANSITION_UNRESOLVED');
            }
            this._completeRoomAuthorityNativeAdoption(turn.operationId);
        }
    }

    async _settleRoomStateRefusal(result, lease) {
        return await lease.actor.adoptStateRefusal(lease, result);
    }

    _fenceRoomAuthorityTurnWaiters(lease) {
        const disposition = lease.actor.retirementDispositionFor(lease.tenure);
        if (!disposition?.result) return;
        for (const turn of this.#roomAuthorityTurns.values()) {
            if (turn.lease.actor === lease.actor && turn.lease.tenure === lease.tenure) {
                turn.waiter?.refuse(disposition.result);
            }
        }
    }

    async _settleRoomMembershipAuthorityTurns(lease) {
        const turns = [...this.#roomAuthorityTurns.values()].filter(turn => turn.lease.actor === lease.actor && turn.lease.tenure === lease.tenure);
        if (turns.some(turn => !this._isRoomOperationConnectionCurrent(turn.lease))) {
            await lease.actor.reconcileAuthorityTurns().settled;
        }
        const settlements = await Promise.allSettled(turns.map(async turn => ({ turn, disposition: await this._settleRetiredRoomAuthorityTurn(turn) })));
        const failures = settlements.filter(settlement => settlement.status === 'rejected').map(settlement => settlement.reason);
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) throw new AggregateError(failures, '[MLSGroupManager] room authority turn retirement failed');
        const settled = settlements.map(settlement => settlement.value);
        const pending = settled.find(({ disposition }) => disposition?.outcome === 'pending');
        if (pending) return Object.freeze({ outcome: 'pending', error: pending.turn.error('E2EE_AUTHORITY_TRANSITION_UNRESOLVED') });
        return settled.find(({ disposition }) => disposition?.outcome === 'refused')?.disposition;
    }

    async _settleOriginalRoomAuthorityTurn(turn) {
        if (!turn.outcomeSettlement) {
            const connectionLease = turn.lease.connectionLease;
            turn.outcomeSettlement = this._readOriginalRoomAuthorityOutcome(turn).then(disposition => {
                if (disposition?.outcome === 'pending') turn.outcomeSettlement = null;
                return disposition;
            }).catch(error => {
                if (turn.terminalRefusal === error) return;
                if (!this.socketGateway.isOwnedConnectionCancellation(error, connectionLease)) throw error;
                turn.outcomeSettlement = null;
                return Object.freeze({ outcome: 'pending' });
            });
        }
        return await turn.outcomeSettlement;
    }

    async _settleRetiredRoomAuthorityTurn(turn) {
        if (!turn || this.#roomAuthorityTurns.get(turn.operationId) !== turn) return;
        this._fenceRoomAuthorityTurnWaiters(turn.lease);
        if (!turn.nativeStarted && !turn.transition && turn.failure &&
            turn.lease.actor.retirementDispositionFor(turn.lease.tenure)?.kind === 'session' &&
            !turn.lease.actor.isRequestDisposition(turn.failure)) {
            throw turn.failure;
        }
        if (turn.reconciliation && (!turn.owner || (turn.owner.rawRootSettled && !turn.owner.rawTasks.size))) return await turn.reconciliation;
        const disposition = await this._settleOriginalRoomAuthorityTurn(turn);
        if (turn.nativeFailure) throw turn.nativeFailure;
        if (disposition?.outcome === 'pending' && turn.failure &&
            !turn.lease.actor.isRequestDisposition(turn.failure) &&
            !this.socketGateway.isOwnedConnectionCancellation(turn.failure, turn.lease.connectionLease)) {
            throw turn.failure;
        }
        if (disposition?.outcome === 'pending') return disposition;
        const completion = await this._disposeRoomAuthorityNative(turn);
        if (completion?.outcome === 'refused') return completion;
        if (turn.transition?.state === 'committed' && turn.nativeStarted && turn.nativeDisposition === 'finalized') {
            this._completeRoomAuthorityNativeAdoption(turn.operationId);
        }
        if (this.#roomAuthorityTurns.get(turn.operationId) === turn) {
            this.#roomAuthorityTurns.delete(turn.operationId);
        }
    }

    _completeRoomAuthorityNativeAdoption(operationId, retainCatchUp = false) {
        const turn = this.#roomAuthorityTurns.get(operationId);
        if (!turn) return;
        if (turn.transition?.state !== 'committed' || turn.nativeDisposition !== 'finalized') {
            throw turn.error('E2EE_AUTHORITY_TRANSITION_UNRESOLVED');
        }
        this._validateRoomAuthorityNative(turn);
        turn.nativeDisposition = 'adopted';
        if (!retainCatchUp) this.#roomAuthorityTurns.delete(operationId);
    }

    async _adoptRoomAuthorityAcknowledgement(operationId) {
        const turn = this.#roomAuthorityTurns.get(operationId);
        if (!turn || turn.transition?.state !== 'committed' || this._validateRoomAuthorityNative(turn) !== null) {
            throw turn?.error('E2EE_AUTHORITY_TRANSITION_UNRESOLVED') ?? createRoomMlsError('missing room authority acknowledgement');
        }
        const completed = await this._completeRoomAuthorityAcknowledgement(turn);
        if (completed?.outcome === 'refused') return completed;
        turn.nativeDisposition = 'finalized';
        this._completeRoomAuthorityNativeAdoption(operationId);
        return completed;
    }

    async _completeRoomAuthorityAcknowledgement(turn, lease = turn.lease) {
        this._validateRoomAuthorityNative(turn, lease);
        const target = turn.transition.preparedTarget;
        if (turn.transition.executionKind === 'room_protocol_control' && target.ownerRoleTransition) {
            const transition = target.ownerRoleTransition;
            const canonicalBytes = canonicalBase64UrlJson(transition, OWNER_ROLE_TRANSITION_FIELDS);
            const plaintext = canonicalJson(transition, OWNER_ROLE_TRANSITION_FIELDS);
            const transitionHash = await sha256Base64Url(new TextEncoder().encode(plaintext));
            const chain = this._ownerAuthorityChainsByRoomId.get(lease.roomId) || Object.freeze([]);
            if (!chain.some(entry => entry.transitionHash === transitionHash)) {
                if (ownerAuthorityChainEndsAt(chain, transition.priorTransitionHash)) {
                    const entry = Object.freeze({
                        transition: Object.freeze({ ...transition }), canonicalBytes, transitionHash,
                        signature: requireString(turn.nativeInput.ownerRoleTransitionSignature, 'ownerRoleTransition.signature'),
                        signerCertificateChain: requireArray(turn.nativeInput.ownerRoleTransitionSignerCertificateChain, 'ownerRoleTransition.signerCertificateChain')
                    });
                    this._publishOwnerAuthorityHead(lease.roomId, {
                        mlsGroupId: target.mlsGroupId,
                        genesisOwnerUserId: chain[0]?.transition.priorOwnerUserId ?? transition.priorOwnerUserId,
                        chain: Object.freeze([...chain, entry])
                    });
                } else {
                    this._invalidateOwnerAuthorityHead(lease.roomId);
                    this._ownerAuthorityChainsByRoomId.delete(lease.roomId);
                }
            }
        }
        if (turn.transition.executionKind !== 'room_external_join_publish') return;
        const { scope, worker } = lease;
        const local = turn.nativeResult;
        const published = turn.transition.acceptedReceipt.result.externalJoinInfo;
        const preparedContext = normalizePreparedContext(target.preparedContext);
        const localObserved = await worker.observeRoomConversationMlsGroup({
            groupInfo: local.externalJoinGroupInfo, ratchetTree: local.ratchetTree,
            groupContext: preparedContext.groupContext, identityAuthority: preparedContext.identityAuthority
        });
        {
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
        }
        const publishedObserved = await this._validateExternalJoinInfo({
            worker, externalJoinInfo: published, preparedContext,
            expectedGroup: { roomId: lease.roomId, mlsGroupId: target.mlsGroupId, epoch: target.epoch }
        });
        {
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
        }
        if (requireString(localObserved.externalPub, 'localObserved.externalPub') !== requireString(publishedObserved.externalPub, 'publishedObserved.externalPub')) {
            throw createRoomMlsError('replacement external join publication external pub mismatch');
        }
        const refreshedReadResult = await this._fetchAndCacheRoomConversationMlsState(lease.roomId, { scope, worker, lease, owner: turn.owner });
        if (refreshedReadResult.outcome === 'refused') return refreshedReadResult;
        {
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
        }
        const refreshed = refreshedReadResult.value;
        if (!refreshed.group || refreshed.externalJoinInfo?.externalJoinId !== published.externalJoinId) {
            throw createRoomMlsError('replacement external join publication did not refresh canonical room MLS state');
        }
        return refreshed;
    }

    _validateRoomAuthorityNative(turn, lease = turn.lease) {
        const conflict = () => { throw turn.error('E2EE_AUTHORITY_TRANSITION_CONFLICT'); };
        const validEpoch = epoch => Number.isSafeInteger(epoch) && epoch >= 0;
        const transition = turn.transition;
        const local = turn.nativeResult;
        const target = transition?.preparedTarget;
        const accepted = transition?.acceptedReceipt?.result;
        const kind = transition?.executionKind;
        const targetEpoch = kind === 'room_bootstrap' ? 0 : target?.epoch;
        if (transition?.state !== 'committed' || !local || !target || !accepted ||
            target.serverProfileId !== lease.serverProfileId || target.roomId !== lease.roomId ||
            target.clientEventId !== turn.operationId || local.mlsGroupId !== target.mlsGroupId ||
            !validEpoch(targetEpoch)) conflict();
        const nativeDeviceId = kind === 'room_bootstrap' ? local.creatorDeviceId : local.deviceId;
        if (kind !== 'room_protocol_control' &&
            (nativeDeviceId !== lease.deviceId || local.roomId !== lease.roomId)) conflict();
        const nullGroup = kind === 'room_self_remove' || kind === 'room_external_join_publish';
        if (nullGroup) {
            if (accepted.group !== null || accepted.event !== null) conflict();
        } else if (!accepted.group || accepted.group.roomId !== lease.roomId ||
            accepted.group.mlsGroupId !== target.mlsGroupId || accepted.group.serverProfileId !== lease.serverProfileId ||
            !validEpoch(accepted.group.epoch)) conflict();
        if (kind === 'room_self_remove') {
            const proposals = turn.nativeResults;
            const ack = accepted.selfRemove;
            if (!Array.isArray(proposals) || proposals.length !== target.targetLeafIndexes.length ||
                new Set(target.targetLeafIndexes).size !== proposals.length || !ack || ack.status !== 'pending' ||
                ack.roomId !== lease.roomId || ack.mlsGroupId !== target.mlsGroupId ||
                ack.leaverDeviceId !== lease.deviceId || ack.userId !== lease.userId ||
                !Array.isArray(ack.pendingSelfRemoves) || ack.pendingSelfRemoves.length !== proposals.length) conflict();
            const removed = new Set();
            const references = ack.pendingSelfRemoves.map(row => row.proposalRef);
            if (references.some(reference => typeof reference !== 'string' || !reference) ||
                new Set(references).size !== proposals.length) conflict();
            for (const proposal of proposals) {
                if (proposal.deviceId !== lease.deviceId || proposal.roomId !== lease.roomId ||
                    proposal.mlsGroupId !== target.mlsGroupId || proposal.expectedEpoch !== target.epoch ||
                    !validEpoch(proposal.expectedEpoch) || proposal.authenticatedData !== target.authenticatedData ||
                    proposal.senderUserId !== lease.userId || proposal.senderDeviceId !== lease.deviceId ||
                    proposal.removedUserId !== lease.userId || proposal.proposalType !== 'remove' ||
                    !target.targetLeafIndexes.includes(proposal.removedLeafIndex) || removed.has(proposal.removedLeafIndex) ||
                    !proposal.mlsMessage || !proposal.proposalMessageBytesHash) conflict();
                removed.add(proposal.removedLeafIndex);
                const matches = ack.pendingSelfRemoves.filter(row => row.removedLeafIndex === proposal.removedLeafIndex &&
                    row.removedDeviceId === proposal.removedDeviceId);
                if (matches.length !== 1) conflict();
            }
            return null;
        }
        if (kind === 'room_external_join_publish') {
            const publication = accepted.publication;
            const info = accepted.externalJoinInfo;
            if (!publication || !info || !validEpoch(local.epoch) || local.epoch !== target.epoch ||
                publication.epoch !== target.epoch || publication.roomId !== lease.roomId ||
                publication.mlsGroupId !== target.mlsGroupId || publication.requesterUserId !== lease.userId ||
                publication.requesterDeviceId !== lease.deviceId || publication.clientEventId !== turn.operationId ||
                publication.previousExternalJoinId !== target.externalJoinId || publication.publicationStatus !== ROOM_EXTERNAL_JOIN_PUBLICATION_COMMITTED_STATUS ||
                publication.groupSequence !== target.groupSequence || info.externalJoinId !== publication.nextExternalJoinId ||
                info.roomId !== lease.roomId || info.mlsGroupId !== target.mlsGroupId || info.epoch !== local.epoch ||
                info.createdByDeviceId !== lease.deviceId || info.groupInfo !== local.externalJoinGroupInfo ||
                info.ratchetTree !== local.ratchetTree) conflict();
            return null;
        }
        let event;
        try {
            event = kind === 'room_protocol_control'
                ? requireEncryptedRoomProtocolControlEvent(accepted.event, 'room authority protocol control event')
                : normalizeRoomMlsCommitEvent(accepted.event);
        } catch (cause) {
            const error = turn.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
            error.cause = cause;
            throw error;
        }
        if (!validEpoch(event.epoch) || event.serverProfileId !== lease.serverProfileId ||
            event.clientEventId !== turn.operationId || event.roomId !== lease.roomId ||
            event.mlsGroupId !== target.mlsGroupId || event.authenticatedData !== target.authenticatedData ||
            event.senderUserId !== lease.userId || event.senderDeviceId !== lease.deviceId ||
            event.groupSequence !== (kind === 'room_bootstrap' ? 1 : target.groupSequence) || event.epoch !== targetEpoch) conflict();
        if (kind === 'room_protocol_control') {
            if (!validEpoch(local.epoch) || local.epoch !== target.epoch || accepted.group.epoch !== event.epoch ||
                event.mlsMessage !== local.mlsMessage || event.eventKind !== target.eventKind ||
                event.recipientDeviceId !== target.recipientDeviceId) conflict();
            if (target.ownerRoleTransition &&
                (target.ownerRoleTransition.nonce !== turn.operationId ||
                    event.ownerRoleTransitionSignature !== turn.nativeInput.ownerRoleTransitionSignature ||
                    canonicalAuthorityJson(event.ownerRoleTransitionSignerCertificateChain) !==
                        canonicalAuthorityJson(turn.nativeInput.ownerRoleTransitionSignerCertificateChain))) conflict();
            return null;
        }
        let message;
        switch (kind) {
            case 'room_bootstrap': message = local.bootstrapCommit; break;
            case 'room_external_join':
            case 'room_pending_add':
            case 'room_identity_replace_join': message = local.externalCommit; break;
            case 'room_member_remove':
            case 'room_device_remove':
            case 'room_drain_remove':
            case 'room_self_update':
            case 'room_identity_replace_remove': message = local.mlsMessage; break;
            default: conflict();
        }
        if (!local.pendingStateId || !message || event.mlsMessage !== message ||
            !validEpoch(local.expectedEpoch) || !validEpoch(local.nextEpoch) ||
            local.expectedEpoch !== event.epoch || local.nextEpoch !== event.epoch + 1 ||
            (kind === 'room_bootstrap' ? event.epoch !== 0 || accepted.group.epoch !== local.nextEpoch
                : accepted.group.epoch !== event.epoch)) conflict();
        return local.nextEpoch;
    }

    async _discardRoomAuthorityPendingState(turn) {
        if (!turn.nativeResult?.pendingStateId || turn.nativeDisposition === 'discarded') return;
        if (turn.nativeDisposition === 'finalized') throw turn.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
        if (!turn.nativeDisposal) {
            turn.nativeDisposal = turn.lease.worker.discardRoomConversationMlsPendingState({
                pendingStateId: turn.nativeResult.pendingStateId,
                deviceId: turn.lease.deviceId,
                roomId: turn.lease.roomId
            }).then(() => { turn.nativeDisposition = 'discarded'; });
        }
        await turn.nativeDisposal;
    }

    async _disposeRoomAuthorityNative(turn, lease = turn.lease) {
        if (turn.nativeDisposition === 'adopted') return;
        if (turn.nativeFailure) throw turn.nativeFailure;
        const transition = turn.transition;
        if (turn.serverRefusedTerminal() || ['cancelled', 'expired', 'rejected'].includes(transition?.state)) {
            await this._discardRoomAuthorityPendingState(turn);
            return;
        }
        if (transition?.state !== 'committed') {
            if (turn.nativeStarted) throw turn.error('E2EE_AUTHORITY_TRANSITION_UNRESOLVED');
            return;
        }
        if (!turn.nativeStarted) return;
        const local = turn.nativeResult;
        const target = transition.preparedTarget;
        const acceptedEpoch = this._validateRoomAuthorityNative(turn, lease);
        if (acceptedEpoch === null) {
            const completed = await this._completeRoomAuthorityAcknowledgement(turn, lease);
            if (completed?.outcome === 'refused') return completed;
            turn.nativeDisposition = 'finalized';
            return;
        }
        if (turn.nativeDisposition !== 'finalized') {
            if (!turn.nativeDisposal) {
                turn.nativeDisposal = this._finalizeRoomMlsPendingStateAndRecordEpoch({
                    worker: lease.worker,
                    finalize: { pendingStateId: local.pendingStateId, deviceId: lease.deviceId,
                        roomId: lease.roomId, mlsGroupId: local.mlsGroupId, acceptedEpoch },
                    identityAuthority: normalizePreparedContext(target.preparedContext).identityAuthority,
                    assertCurrent: () => this._assertRoomOperationLease(lease),
                    adopt: false
                });
            }
            await turn.nativeDisposal;
        }
        const verified = await this._readLocalGroupState({ worker: lease.worker, deviceId: lease.deviceId,
            roomId: lease.roomId, mlsGroupId: local.mlsGroupId });
        if (!verified?.hasGroupState || verified.epoch !== acceptedEpoch) {
            throw turn.error('E2EE_AUTHORITY_TRANSITION_UNRESOLVED');
        }
    }

    async _reobserveRoomAuthorityTurns(actor) {
        const turns = [...this.#roomAuthorityTurns.values()].filter(turn => turn.lease.actor === actor);
        const results = await Promise.all(turns.map(async turn => {
            await Promise.allSettled([...turn.rawTasks]);
            if (turn.owner) await turn.owner.rawSettlement;
            if (this.#roomAuthorityTurns.get(turn.operationId) !== turn) return;
            if (!readyRoomActorScope(this.getDeviceIdentityManager())) return Object.freeze({ outcome: 'pending' });
            if (actor.connection.awaitingReady) return Object.freeze({ outcome: 'pending' });
            const { scope, worker } = this._identity();
            const current = Object.freeze({ ...turn.lease, scope, worker,
                serverProfileId: scope.serverProfileId, userId: scope.userId, deviceId: scope.deviceId,
                profileStorageId: scope.profileStorageId,
                connectionLease: this.socketGateway.captureConnectionLease(this.socketGateway.getState().connectionGeneration) });
            if (['serverProfileId', 'userId', 'deviceId', 'profileStorageId', 'worker'].some(field => current[field] !== turn.lease[field])) {
                throw turn.error('E2EE_AUTHORITY_TRANSITION_OWNER_MISMATCH');
            }
            turn.outcomeSettlement = null;
            const reconciliation = (async () => {
                const outcome = await this._observeRoomAuthorityOutcome(turn, current);
                if (outcome?.outcome === 'pending') return;
                const completion = await this._disposeRoomAuthorityNative(turn, current);
                if (completion?.outcome === 'refused') return completion;
                if (turn.failure && !actor.isRequestDisposition(turn.failure) &&
                    !this.socketGateway.isOwnedConnectionCancellation(turn.failure, turn.lease.connectionLease)) throw turn.failure;
                if (turn.transition?.state === 'committed' && turn.nativeStarted && this._validateRoomAuthorityNative(turn, current) !== null) {
                    if (turn.nativeDisposition !== 'adopted') this._completeRoomAuthorityNativeAdoption(turn.operationId, true);
                    const refreshed = await this._fetchAndCacheRoomConversationMlsState(current.roomId, {
                        scope: current.scope, worker: current.worker, lease: current
                    });
                    if (refreshed.outcome === 'refused') throw turn.error(refreshed.code);
                    const installed = await this._readLocalGroupState({ worker: current.worker, deviceId: current.deviceId,
                        roomId: current.roomId, mlsGroupId: turn.nativeResult.mlsGroupId });
                    if (!installed?.hasGroupState) throw turn.error('E2EE_AUTHORITY_TRANSITION_UNRESOLVED');
                    if (installed.epoch < refreshed.value.group.epoch) {
                        const caughtUp = await this._walkRoomMailbox({ commitContext: 'room-state',
                            roomId: current.roomId, mlsGroupId: turn.nativeResult.mlsGroupId,
                            scope: current.scope, fromEpoch: installed.epoch, throughEpoch: refreshed.value.group.epoch - 1, lease: current
                        });
                        if (caughtUp?.outcome === 'refused') throw turn.error(caughtUp.code);
                    }
                }
                if (turn.transition?.state === 'committed' && turn.nativeStarted && turn.nativeDisposition === 'finalized') {
                    this._completeRoomAuthorityNativeAdoption(turn.operationId);
                }
                if (this.#roomAuthorityTurns.get(turn.operationId) === turn) this.#roomAuthorityTurns.delete(turn.operationId);
            })();
            turn.reconciliation = reconciliation;
            try { return await reconciliation; }
            catch (error) {
                if (!this.socketGateway.isOwnedConnectionCancellation(error, current.connectionLease)) throw error;
                if (turn.nativeDisposition === 'finalized') turn.nativeDisposal = null;
            }
            finally { if (turn.reconciliation === reconciliation) turn.reconciliation = null; }
        }));
        return results.find(result => result?.outcome === 'refused');
    }

    _observeRoomAuthorityOutcome(turn, lease) {
        return new Promise((resolve, reject) => {
            let reading = false;
            let scheduled = false;
            let settled = false;
            let unsubscribe = null;
            let unsubscribeConnection = null;
            const undiscoveredNotifications = new Set();
            const finish = (error, result) => {
                if (settled) return;
                settled = true;
                unsubscribe?.();
                unsubscribeConnection?.();
                turn.observer = null;
                if (error) reject(error); else resolve(result);
            };
            const read = async () => {
                if (settled) return;
                if (reading) { scheduled = true; return; }
                reading = true;
                try {
                    const outcome = this._requestOriginalRoomAuthorityTransition(turn, 'e2eeGetAuthorityTransition', {}, lease);
                    turn.outcomeSettlement = outcome;
                    const observed = await outcome;
                    if (undiscoveredNotifications.has(observed.transitionId)) scheduled = true;
                    undiscoveredNotifications.clear();
                    if (['committed', 'cancelled', 'expired', 'rejected', 'not_found'].includes(observed.state)) {
                        if (observed.state === 'not_found' && turn.nativeStarted) throw turn.error('E2EE_AUTHORITY_TRANSITION_UNRESOLVED');
                        finish(null, observed);
                    }
                } catch (error) {
                    if (this.socketGateway.isOwnedConnectionCancellation(error, lease.connectionLease)) finish(null, Object.freeze({ outcome: 'pending' }));
                    else finish(error);
                } finally {
                    turn.outcomeSettlement = null;
                    reading = false;
                    if (scheduled && !settled) { scheduled = false; queueMicrotask(read); }
                }
            };
            turn.observer = { cancel: () => finish(null, Object.freeze({ outcome: 'pending' })) };
            try {
                unsubscribe = this.socketGateway.subscribeInboundEvents(envelope => {
                    if (envelope.event !== 'e2eeAuthorityTransitionChanged') return;
                    const notification = assertAuthorityTransitionChanged(envelope.data);
                    if (notification.serverProfileId !== lease.serverProfileId || notification.operationId !== turn.operationId) return;
                    if (!turn.transition?.transitionId) undiscoveredNotifications.add(notification.transitionId);
                    else if (notification.transitionId === turn.transition.transitionId) void read();
                }, { owner: this.source });
                unsubscribeConnection = this.socketGateway.subscribe(() => {
                    try { this.socketGateway.assertConnectionLease(lease.connectionLease, 'room outcome observer'); }
                    catch (error) {
                        if (this.socketGateway.isOwnedConnectionCancellation(error, lease.connectionLease)) finish(null, Object.freeze({ outcome: 'pending' }));
                        else finish(error);
                    }
                });
                void read();
            } catch (error) { finish(error); }
        });
    }

    _isRoomOperationConnectionCurrent(lease) {
        try {
            this.socketGateway.assertConnectionLease(lease.connectionLease, 'room authority turn');
            return true;
        } catch (error) {
            if (this.socketGateway.isOwnedConnectionCancellation(error, lease.connectionLease)) return false;
            throw error;
        }
    }

    async _settleFailedRoomAuthorityTurn(operationId, failure) {
        const turn = this.#roomAuthorityTurns.get(operationId);
        if (!turn) return;
        if (failure?.outcome === 'refused' && Object.hasOwn(failure, 'authorityTransition')) {
            turn.acceptPrepareRefusal(failure);
            if (this.#roomAuthorityTurns.get(operationId) === turn) this.#roomAuthorityTurns.delete(operationId);
            this.logger.client.debug?.('[MLSGroupManager] room authority prepare refusal settled locally', {
                operationId, transitionId: failure.authorityTransition.transitionId, code: failure.code
            });
            return failure;
        }
        if (turn.outcomeSettlement && this._isRoomOperationConnectionCurrent(turn.lease)) return;
        try {
            await this._settleRetiredRoomAuthorityTurn(turn);
        } catch (settlementError) {
            if (settlementError === failure || settlementError === failure?.cause) return;
            throw new AggregateError([failure, settlementError], '[MLSGroupManager] failed room authority turn could not be settled');
        }
    }

    async _settleOwnedRoomAuthorityPrepareRejection(turn, error, event) {
        if (!isRoomAuthorityPrepareRefusalCode(error?.code) ||
            !this.socketGateway.isOwnedRequestRejection(error, turn.lease.connectionLease, event)) throw error;
        const refusal = assertRoomAuthorityPrepareRefusal(error.details);
        if (refusal.code !== error.code) throw turn.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
        if (this.#roomAuthorityTurns.get(turn.operationId) !== turn) throw turn.error('E2EE_AUTHORITY_TRANSITION_OWNER_MISMATCH');
        await this._settleFailedRoomAuthorityTurn(turn.operationId, refusal);
        if (isRoomMlsStateRefusalCode(error.code)) return roomMlsStateRefused(error.code);
        throw error;
    }

    async _requestOriginalRoomAuthorityTransition(turn, event, fields = {}, lease = turn.lease) {
        if (!['e2eeGetAuthorityTransition', 'e2eeCancelAuthorityTransition'].includes(event)) {
            throw new TypeError('Original room authority settlement only permits Get or Cancel');
        }
        if (event === 'e2eeCancelAuthorityTransition' && lease.connectionLease !== turn.lease.connectionLease) {
            throw turn.error('E2EE_AUTHORITY_TRANSITION_OWNER_MISMATCH');
        }
        this.socketGateway.assertConnectionLease(lease.connectionLease, 'room turn settlement');
        const request = this.socketGateway.request(event, {
            serverProfileId: turn.lease.serverProfileId,
            requesterDeviceId: turn.lease.deviceId,
            operationId: turn.operationId,
            ...fields
        }, { owner: this.source, connectionLease: lease.connectionLease });
        return await turn.trackRequest(Promise.resolve(request).then(response => {
            this.socketGateway.assertConnectionLease(lease.connectionLease, 'room turn settlement response');
            return turn.acceptResponse(normalizeResponseData(response, 'e2eeAuthorityTransition'));
        }, error => {
            if (isRoomAuthorityTerminalRefusalCode(error?.code)) this._recordRoomRequestDisposition(error, turn.lease, event, turn.nativeStarted, turn);
            throw error;
        }));
    }

    async _readOriginalRoomAuthorityOutcome(turn) {
        await Promise.allSettled([...turn.rawTasks]);
        if (!turn.nativeStarted && !turn.transition && turn.failure && turn.lease.actor.isRequestRefusal(turn.failure)) return;
        if (turn.serverRefusedTerminal()) return;
        if (['committed', 'cancelled', 'expired', 'rejected'].includes(turn.transition?.state)) return;
        if (turn.lease.actor.connection.awaitingReady &&
            turn.lease.actor.retirementDispositionFor(turn.lease.tenure)?.kind === 'session') {
            return Object.freeze({ outcome: 'pending' });
        }
        await this._settleObservedRoomAuthorityTransition(
            turn, await this._requestOriginalRoomAuthorityTransition(turn, 'e2eeGetAuthorityTransition'));
    }

    async _settleObservedRoomAuthorityTransition(turn, observed) {
        let settled = observed;
        if (!['not_found', 'committed', 'cancelled', 'expired', 'rejected'].includes(observed.state)) {
            try {
                settled = await this._requestOriginalRoomAuthorityTransition(turn, 'e2eeCancelAuthorityTransition', {
                    transitionId: observed.transitionId,
                    expectedTransitionRevision: observed.transitionRevision,
                    stage: 'room-authority-outcome'
                });
            } catch (error) {
                if (turn.terminalRefusal === error) return;
                if (error?.code !== 'E2EE_AUTHORITY_TRANSITION_REVISION_MISMATCH') throw error;
                return await this._settleObservedRoomAuthorityTransition(
                    turn, await this._requestOriginalRoomAuthorityTransition(turn, 'e2eeGetAuthorityTransition'));
            }
            if (!['committed', 'cancelled', 'expired', 'rejected'].includes(settled.state)) {
                throw turn.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
            }
        }
        if (settled.state === 'not_found' && turn.nativeStarted) {
            throw turn.error('E2EE_AUTHORITY_TRANSITION_UNRESOLVED');
        }
    }

    _sameRoomOperationIncarnation(left, right) {
        if (!['roomId', 'actor', 'tenure', 'serverProfileId', 'userId',
            'deviceId', 'profileStorageId', 'worker'].every(key => left[key] === right[key])) return false;
        try {
            this.socketGateway.assertConnectionLease(left.connectionLease, 'room state read join');
            this.socketGateway.assertConnectionLease(right.connectionLease, 'room state read join');
            return true;
        } catch (error) {
            if (this.socketGateway.isOwnedConnectionCancellation(error, left.connectionLease) ||
                this.socketGateway.isOwnedConnectionCancellation(error, right.connectionLease)) return false;
            throw error;
        }
    }
    constructor(dependencies = {}) {
        if (!isPlainObject(dependencies)) {
            throw new Error('[MLSGroupManager] dependencies must be an object');
        }
        if (!dependencies.logger?.client) {
            throw new Error('[MLSGroupManager] logger.client is required');
        }
        if (!dependencies.socketGateway || typeof dependencies.socketGateway.request !== 'function') {
            throw new Error('[MLSGroupManager] socketGateway.request is required');
        }
        if (typeof dependencies.socketGateway.subscribeInboundEvents !== 'function') {
            throw new Error('[MLSGroupManager] socketGateway.subscribeInboundEvents is required');
        }
        if (typeof dependencies.socketGateway.subscribe !== 'function') {
            throw new Error('[MLSGroupManager] socketGateway.subscribe is required');
        }
        if (typeof dependencies.getDeviceIdentityManager !== 'function') {
            throw new Error('[MLSGroupManager] getDeviceIdentityManager is required');
        }
        if (typeof dependencies.roomResetGate !== 'function') {
            throw new Error('[MLSGroupManager] roomResetGate is required');
        }
        if (!dependencies.roomResetListener || [...ROOM_RESET_LIFECYCLE_EVENTS, 'RoomSessionResetStarted'].some(name => typeof dependencies.roomResetListener[name] !== 'function')) {
            throw new Error('[MLSGroupManager] roomResetListener must handle every room reset lifecycle event');
        }

        if (typeof dependencies.decryptRoomCatchUpApplications !== 'function') {
            throw new Error('[MLSGroupManager] decryptRoomCatchUpApplications is required');
        }
        this.decryptRoomCatchUpApplications = dependencies.decryptRoomCatchUpApplications;
        if (typeof dependencies.recordRetainedRoomDrain !== 'function') {
            throw new Error('[MLSGroupManager] recordRetainedRoomDrain is required');
        }
        this.recordRetainedRoomDrain = dependencies.recordRetainedRoomDrain;

        this.source = 'client-v2-e2ee-mls-group-manager';
        this.logger = dependencies.logger;
        this.socketGateway = dependencies.socketGateway;
        this.getDeviceIdentityManager = dependencies.getDeviceIdentityManager;
        this.roomResetGate = dependencies.roomResetGate;
        this.roomResetListener = dependencies.roomResetListener;
        this.#roomActors = new RoomActorRegistry({
            logger: this.logger.client,
            createEffects: key => this._createRoomActorEffects(key),
            getConnection: () => roomActorConnection(this.socketGateway.getState())
        });
        this.addGlobalEventListener = dependencies.addGlobalEventListener || (() => {});
        this.removeGlobalEventListener = dependencies.removeGlobalEventListener || (() => {});
        this._groupsByRoomId = new Map();
        this._groupLeasesByRoomId = new Map();
        this._statesByRoomId = new Map();
        this._stateLeasesByRoomId = new Map();
        // parked external joins are session state, not durable state — the
        // server's mailbox eligibility can change without moving this tuple.
        this._parkedEnrollmentsByRoomId = new Map();
        this._roomEnsurePromises = new Map();
        this._roomStateFetchPromises = new Map();
        this._roomMlsAdvanceLocksByRoomId = new Map();
        this._lastBootstrapByRoomId = new Map();
        this._ownerAuthorityHeadsByRoomId = new Map();
        this._ownerAuthorityChainsByRoomId = new Map();
        this._drainedKeyChangeNoticeKeys = new Set();
        this._deviceNoticeCache = createLocalDeviceNoticeCache();
        this._removeIdentityReadyListener = null;
        this._identityReadyScopeKey = null;
        this._onDeviceIdentityReady = () => {
            this._handleDeviceIdentityReady();
        };
        this._diagnostics = Object.freeze({
            source: this.source,
            accessStatus: 'ready',
            e2eeReadiness: 'room-mls-external-join',
            groupCount: 0,
            externalJoinValidationCount: 0,
            externalJoinRepairCount: 0,
            bootstrapCount: 0,
            roomMlsStateDetachCount: 0,
            lastRoomMlsStateDetach: null,
            roomCatchUpCount: 0,
            roomCatchUpAppliedCommitCount: 0,
            roomCatchUpDecryptedApplicationCount: 0,
            roomCatchUpProtocolControlAppliedCount: 0,
            roomCatchUpProtocolControlRetiredCount: 0,
            roomCatchUpProtocolControlFailedCount: 0,
            roomCatchUpUndecryptableApplicationCount: 0,
            roomEpochRotationCommittedCount: 0,
            roomEpochRotationSatisfiedCount: 0,
            roomEpochRotationFailedCount: 0,
            localDeviceNoticeCacheCount: 0,
            localDeviceNoticeCacheHitCount: 0,
            localDeviceNoticeCacheMissCount: 0,
            identityReadyRepairResult: null,
            lastRoomCatchUp: null,
            lastLocalDeviceNoticeCache: null,
            lastRepairReason: null,
            lastError: null
        });
    }

    setupEventHandlers() {
        if (this._removeIdentityReadyListener) {
            return;
        }
        this.addGlobalEventListener(DEVICE_IDENTITY_READY_EVENT, this._onDeviceIdentityReady);
        this._removeIdentityReadyListener = () => {
            this.removeGlobalEventListener(DEVICE_IDENTITY_READY_EVENT, this._onDeviceIdentityReady);
        };
    }

    async teardown() {
        const actors = this.#roomActors.actors();
        const [retirement] = await Promise.all([this.clearSessionState(), this.#identityReadySessionSettlement]);
        await Promise.all(actors.map(actor => actor.waitForOperations()));
        if (this._removeIdentityReadyListener) {
            this._removeIdentityReadyListener();
            this._removeIdentityReadyListener = null;
        }
        return retirement;
    }

    getSessionStateSnapshot() {
        return Object.freeze({
            source: this.source,
            groupCount: this._groupsByRoomId.size,
            stateCount: this._statesByRoomId.size,
            ensurePromiseCount: this._roomEnsurePromises.size,
            drainedNoticeKeyCount: this._drainedKeyChangeNoticeKeys.size,
            localDeviceNoticeCount: this._deviceNoticeCache.eventIdSize()
        });
    }

    clearSessionState() {
        return this._clearRoomSession('session-cleared');
    }

    retireRevokedDeviceScope() {
        return this._clearRoomSession('removed');
    }

    _clearRoomSession(roomLeftCause) {
        if (!this.#roomActors.actors().length && this.#retainedRoomDrains.size === 0 && this.#roomSessionSettlement) return this.#roomSessionSettlement;
        const drains = [...this.#retainedRoomDrains.values()];
        this.#retainedRoomDrains.clear();
        const turns = [...this.#roomAuthorityTurns.values()];
        const actors = this.#roomActors.actors();
        const settled = this.#roomActors.clear(createRoomMlsOperationStaleError({ reason: 'session state cleared' }), roomLeftCause);
        this.#appliedRoomEpochs.clear();
        this.#roomCatchUpCursors.clear();
        this._groupsByRoomId.clear();
        this._groupLeasesByRoomId.clear();
        this._statesByRoomId.clear();
        this._stateLeasesByRoomId.clear();
        this._parkedEnrollmentsByRoomId.clear();
        this._roomStateFetchPromises.clear();
        this._roomMlsAdvanceLocksByRoomId.clear();
        this._lastBootstrapByRoomId.clear();
        this._ownerAuthorityHeadsByRoomId.clear();
        this._ownerAuthorityChainsByRoomId.clear();
        this._drainedKeyChangeNoticeKeys.clear();
        this._deviceNoticeCache.clear();
        this._identityReadyScopeKey = null;
        const settlement = Promise.allSettled([settled, this.#identityReadySessionSettlement, ...drains.map(drain => drain.task), ...turns.flatMap(turn => [...turn.rawTasks, ...(turn.outcomeSettlement ? [turn.outcomeSettlement] : [])])]).then(async outcomes => {
            const failures = outcomes.filter(outcome => outcome.status === 'rejected'
                && !actors.some(actor => actor.isRequestDisposition(outcome.reason))).map(outcome => outcome.reason);
            const pending = [];
            for (const turn of turns) {
                if (this.#roomAuthorityTurns.get(turn.operationId) !== turn) continue;
                try {
                    const disposition = await this._settleRetiredRoomAuthorityTurn(turn);
                    if (disposition?.outcome === 'pending') {
                        turn.observer?.cancel();
                        pending.push(Object.freeze({
                            roomId: turn.lease.roomId, operationId: turn.operationId, intentKind: turn.intentKind,
                            transitionId: turn.transition?.transitionId ?? null, state: turn.transition?.state ?? null,
                            nativeStarted: turn.nativeStarted
                        }));
                        this._retainRetiredRoomAuthorityTurn(turn);
                    }
                } catch (error) {
                    failures.push(error);
                    this._retainRetiredRoomAuthorityTurn(turn);
                }
            }
            const uniqueFailures = [...new Set(failures)];
            if (uniqueFailures.length === 1) throw uniqueFailures[0];
            if (uniqueFailures.length) throw new AggregateError(uniqueFailures, '[MLSGroupManager] session authority work failed');
            if (!pending.length) return Object.freeze({ outcome: 'retired' });
            const retirement = Object.freeze({ outcome: 'retirement-pending', pending: Object.freeze(pending) });
            this.logger.client.debug?.('[MLSGroupManager] room session retirement pending', { cause: roomLeftCause, pending: retirement.pending });
            return retirement;
        });
        this.#roomSessionSettlement = settlement;
        const release = () => {
            if (this.#roomSessionSettlement === settlement) this.#roomSessionSettlement = null;
        };
        settlement.then(release, release);
        return settlement;
    }

    _retainRetiredRoomAuthorityTurn(turn) {
        if (this.#roomAuthorityTurns.get(turn.operationId) !== turn) return;
        this.#roomAuthorityTurns.delete(turn.operationId);
        this.#retiredRoomAuthorityTurns.set(turn.operationId, authorityTurnDiagnostics(turn));
    }

    getDiagnostics() {
        return Object.freeze({
            ...this._diagnostics,
            authorityTransitions: Object.freeze([
                ...[...this.#roomAuthorityTurns.values()].map(authorityTurnDiagnostics),
                ...this.#retiredRoomAuthorityTurns.values()
            ]),
            rooms: Object.freeze([...this.#appliedRoomEpochs].map(([roomId, applied]) => Object.freeze({ roomId, epoch: applied.epoch })))
        });
    }

    clearRoomState(roomId) {
        return this._clearRoomState(roomId, { type: 'LocalStateReset' });
    }

    _clearRoomState(roomId, leaveEvent, cancelAuthorityWaiters = true) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const cleared = Object.freeze({ roomId: normalizedRoomId, cleared: true, reason: 'room-mls-cache-clear' });
        if (leaveEvent?.type === 'AccessLost' || leaveEvent?.type === 'LocalLeafRemoved') {
            const actor = this._existingRoomActor(normalizedRoomId);
            if (actor) {
                actor.post(leaveEvent);
                return cleared;
            }
        }
        this.#appliedRoomEpochs.delete(normalizedRoomId);
        this.#roomCatchUpCursors.delete(normalizedRoomId);
        for (const turn of this.#roomAuthorityTurns.values()) {
            if (turn.lease.roomId !== normalizedRoomId) continue;
            if (cancelAuthorityWaiters) turn.waiter?.cancel(turn.error('E2EE_AUTHORITY_TRANSITION_CANCELLED'));
        }
        this._groupsByRoomId.delete(normalizedRoomId);
        this._groupLeasesByRoomId.delete(normalizedRoomId);
        this._statesByRoomId.delete(normalizedRoomId);
        this._stateLeasesByRoomId.delete(normalizedRoomId);
         this._parkedEnrollmentsByRoomId.delete(normalizedRoomId);
        this._roomStateFetchPromises.delete(normalizedRoomId);
        this._lastBootstrapByRoomId.delete(normalizedRoomId);
        this._invalidateOwnerAuthorityHead(normalizedRoomId);
        this._ownerAuthorityChainsByRoomId.delete(normalizedRoomId);
        for (const key of [...this._drainedKeyChangeNoticeKeys]) {
            if (key.startsWith(`${normalizedRoomId}:`)) {
                this._drainedKeyChangeNoticeKeys.delete(key);
            }
        }
        this._deviceNoticeCache.clearRoom(normalizedRoomId);
        this._updateDiagnostics();
        if (leaveEvent !== null) this._existingRoomActor(normalizedRoomId)?.post(leaveEvent);
        return cleared;
    }

    retireRoomStateForMembershipLoss({ roomId, membershipGeneration = null } = {}) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const normalizedMembershipGeneration = membershipGeneration === null || membershipGeneration === undefined
            ? null
            : requireInteger(membershipGeneration, 'membershipGeneration');
        const actor = this._roomActor(normalizedRoomId);
        const lease = actor.captureRetirementLease();
        actor.retireMembership(lease);
        const summary = Object.freeze({ source: this.source, roomId: normalizedRoomId, membershipGeneration: normalizedMembershipGeneration, deviceId: lease.deviceId, localGroupState: 'kept' });
        this._updateDiagnostics({
            lastRoomMembershipLossRetirement: summary,
            lastError: null
        });
        return summary;
    }

    _identity({ replacementScope = null } = {}) {
        const manager = this.getDeviceIdentityManager();
        if (!manager) {
            throw createRoomMlsError('DeviceIdentityManager is unavailable');
        }
        const scope = replacementScope
            ? Object.freeze({
                serverProfileId: requireString(replacementScope.serverProfileId, 'replacementScope.serverProfileId'),
                userId: requireString(replacementScope.userId, 'replacementScope.userId'),
                profileStorageId: requireString(replacementScope.profileStorageId, 'replacementScope.profileStorageId'),
                deviceId: requireString(replacementScope.deviceId, 'replacementScope.deviceId'),
                protocol: requireString(replacementScope.protocol, 'replacementScope.protocol'),
                ciphersuite: requireString(replacementScope.ciphersuite, 'replacementScope.ciphersuite'),
                mlsProtocolVersion: requireString(replacementScope.mlsProtocolVersion, 'replacementScope.mlsProtocolVersion')
            })
            : null;
        const worker = replacementScope
            ? (
                typeof manager.getInitializedWorkerClient === 'function'
                    ? manager.getInitializedWorkerClient()
                    : null
            )
            : (
                typeof manager.getWorkerClient === 'function'
                    ? manager.getWorkerClient()
                    : null
            );
        const resolvedScope = scope || (
            typeof manager.getReadyScope === 'function'
                ? manager.getReadyScope()
                : null
        );
        if (
            !worker ||
            typeof worker.prepareRoomConversationMlsBootstrap !== 'function' ||
            typeof worker.applyRoomConversationMlsCommit !== 'function' ||
            typeof worker.prepareRoomConversationMlsRemovalCommit !== 'function' ||
            typeof worker.discardRoomConversationMlsPendingState !== 'function' ||
            typeof worker.encryptApplicationEvent !== 'function' ||
            typeof worker.decryptApplicationEvents !== 'function'
        ) {
            throw createRoomMlsError('E2EE MLS worker is unavailable');
        }
        if (!resolvedScope) {
            throw createRoomMlsError('DeviceIdentityManager scope is unavailable');
        }
        return { scope: resolvedScope, worker };
    }

    _roomOperationTenure(serverProfileId, roomId) {
        const actor = this.#roomActors.actor(serverProfileId, roomId);
        return Object.freeze({ actor, tenure: actor.tenure });
    }

    _isRoomTenureCurrent({ actor, tenure }) {
        return this.#roomActors.existing(actor.serverProfileId, actor.roomId) === actor && actor.admitsTenure(tenure);
    }

    _createRoomOperationLease(roomId, identity = null) {
        return this._roomLease(roomId, identity, () => identity?.connectionLease
            ?? this.socketGateway.captureConnectionLease(this.socketGateway.getState().connectionGeneration));
    }

    _createOwnMailboxDrainLease(roomId, identity) {
        return Object.freeze({ ...this._createRoomOperationLease(roomId, identity), kind: 'own-mailbox-drain' });
    }

    _createRoomRetirementLease(roomId) {
        return this._roomLease(roomId, null, () => null);
    }

    _roomLease(roomId, identity, connectionLease) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const { scope, worker } = identity || this._identity();
        const replacementScope = identity?.replacementScope ?? null;
        const replacementId = identity?.replacementId ?? null;
        if ((replacementScope === null) !== (replacementId === null)) {
            throw createRoomMlsError('room operation lease requires replacementScope and replacementId together');
        }
        return Object.freeze({
            roomId: normalizedRoomId,
            scope,
            ...this._roomOperationTenure(requireString(scope.serverProfileId, 'scope.serverProfileId'), normalizedRoomId),
            serverProfileId: requireString(scope.serverProfileId, 'scope.serverProfileId'),
            userId: requireString(scope.userId, 'scope.userId'),
            deviceId: requireString(scope.deviceId, 'scope.deviceId'),
            profileStorageId: requireString(scope.profileStorageId, 'scope.profileStorageId'),
            connectionLease: connectionLease(),
            replacementScope,
            replacementId,
            worker
        });
    }

    _isRoomOperationIdentityCurrent(lease) {
        if (!lease || this.#roomActors.existing(lease.actor.serverProfileId, lease.roomId) !== lease.actor) return false;
        const { scope, worker } = this._identity({ replacementScope: lease.replacementScope });
        return worker === lease.worker &&
            scope.serverProfileId === lease.serverProfileId &&
            scope.userId === lease.userId &&
            scope.deviceId === lease.deviceId &&
            scope.profileStorageId === lease.profileStorageId;
    }

    _isRoomOperationLeaseCurrent(lease, onFailure = null) {
        if (!lease || !this._isRoomTenureCurrent(lease)) return false;
        try {
            return this._isRoomOperationIdentityCurrent(lease);
        } catch (error) {
            onFailure?.(error);
            return false;
        }
    }

    _assertRoomStateReadLease(lease) {
        lease.actor.assertActive();
        this.socketGateway.assertConnectionLease(lease.connectionLease, 'room state read');
        if (!this._isRoomOperationIdentityCurrent(lease)) {
            throw createRoomMlsOperationStaleError({
                roomId: lease.roomId,
                reason: 'session, room, identity, or worker changed'
            });
        }
        return lease;
    }

    _assertRoomOperationLease(lease, cause) {
        if (lease?.kind === 'own-mailbox-drain') {
            lease.actor.assertActive();
            this.socketGateway.assertConnectionLease(lease.connectionLease, 'own mailbox drain');
            if (!readyRoomActorScope(this.getDeviceIdentityManager()) || !this._isRoomOperationIdentityCurrent(lease)) {
                const error = createRoomMlsOperationStaleError({ roomId: lease.roomId, reason: 'session, room, identity, or worker changed' });
                lease.actor.recordRequestCancellation(lease, error);
                throw error;
            }
            return null;
        }
        const disposition = this._roomOperationDisposition(lease);
        if (disposition) return disposition;
        lease?.actor.assertActive();
        if (lease?.connectionLease) this.socketGateway.assertConnectionLease(lease.connectionLease, 'room operation');
        if (!this._isRoomOperationLeaseCurrent(lease, error => {
            cause = cause === undefined || cause === error ? error
                : new AggregateError([cause, error], 'Operation and room identity lease check failed');
        })) {
            throw createRoomMlsOperationStaleError({
                roomId: lease?.roomId,
                reason: 'session, room, identity, or worker changed',
                cause
            });
        }
        return null;
    }

    _roomOperationDisposition(lease) {
        const disposition = lease?.actor.retirementDispositionFor(lease.tenure);
        if (disposition?.state === 'failed') throw disposition.error;
        return disposition?.result ?? null;
    }

    _roomCreatorAdmission(roomId) {
        const actor = this._roomActor(requireString(roomId, 'roomId'));
        const admission = actor.waitForAdmission();
        if (!admission) return null;
        return Promise.resolve(admission).then(result => {
            if (result) return result;
            return this._roomCreatorAdmission(roomId);
        });
    }

    _createRoomOperationOwner(lease) {
        {
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
        }
        let resolveRawSettlement;
        const rawSettlement = new Promise((resolve) => {
            resolveRawSettlement = resolve;
        });
        const owner = {
            lease,
            rawTasks: new Set(),
            rawFailures: [],
            rawRootSettled: false,
            rawSettlement,
            resolveRawSettlement
        };
        lease.actor.admitOperationOwner(owner);
        return owner;
    }

    _trackRoomOperationTask(owner, task) {
        const rawTask = Promise.resolve(task);
        owner.rawTasks.add(rawTask);
        rawTask.then(
            () => {
                owner.rawTasks.delete(rawTask);
                this._maybeSettleRoomOperationOwner(owner);
            },
            (error) => {
                const connectionCancelled = this.socketGateway.isOwnedConnectionCancellation(error, owner.lease.connectionLease);
                if (connectionCancelled) markExpectedPrecondition(error);
                if (connectionCancelled || isOwnedWorkerPoolCancellation(getMlsWorkerAuthorityIdentity(owner.lease.worker), error)) {
                    owner.lease.actor.recordRequestCancellation(owner.lease, error);
                }
                owner.rawFailures.push(error);
                owner.rawTasks.delete(rawTask);
                this._maybeSettleRoomOperationOwner(owner);
            }
        );
        return rawTask;
    }

    _trackRoomOperationRoot(owner, task) {
        const rawTask = this._trackRoomOperationTask(owner, task);
        const settleRoot = () => {
            owner.rawRootSettled = true;
            this._maybeSettleRoomOperationOwner(owner);
        };
        rawTask.then(settleRoot, settleRoot);
        return rawTask;
    }

    _maybeSettleRoomOperationOwner(owner) {
        if (!owner.rawRootSettled || owner.rawTasks.size !== 0) {
            return;
        }
        if (owner.resolveRawSettlement) {
            const resolve = owner.resolveRawSettlement;
            owner.resolveRawSettlement = null;
            resolve();
        }
    }

    getCurrentDeviceId() {
        return requireString(this._identity().scope.deviceId, 'scope.deviceId');
    }

    getCurrentUserId() {
        return requireString(this._identity().scope.userId, 'scope.userId');
    }

    async signPrivateRoomPurgeConfirmation({ roomId, purgeOperationId, confirmationPayload } = {}) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const normalizedOperationId = requireString(purgeOperationId, 'purgeOperationId');
        const normalizedCanonicalPayload = requireString(confirmationPayload, 'confirmationPayload');
        let payload;
        try {
            payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(
                normalizedCanonicalPayload,
                'confirmationPayload'
            )));
            assertPrivateRoomPurgeConfirmationPayload(payload);
        } catch (error) {
            throw createRoomMlsError(`private room purge confirmation payload is invalid: ${error.message}`);
        }
        const { scope, worker } = this._identity();
        if (
            payload.roomId !== normalizedRoomId
            || payload.purgeOperationId !== normalizedOperationId
            || payload.actorUserId !== scope.userId
            || payload.actorDeviceId !== scope.deviceId
            || canonicalBase64UrlJson(payload, PRIVATE_ROOM_PURGE_CONFIRMATION_PAYLOAD_FIELDS) !== normalizedCanonicalPayload
        ) {
            throw createRoomMlsError('private room purge confirmation payload does not match local intent and identity');
        }
        if (typeof worker.signDevicePayload !== 'function') {
            throw createRoomMlsError('E2EE MLS worker signDevicePayload is unavailable');
        }
        const signed = await worker.signDevicePayload({
            deviceId: scope.deviceId,
            payload: normalizedCanonicalPayload
        });
        if (requireString(signed?.deviceId, 'signed.deviceId') !== scope.deviceId) {
            throw createRoomMlsError('private room purge signer device does not match local identity');
        }
        return Object.freeze({
            canonicalPayload: normalizedCanonicalPayload,
            deviceSignature: requireString(signed?.signature, 'signed.signature')
        });
    }

    async createReservedPrivateConversationBootstrap({ roomId, mlsGroupId, authorizationId } = {}) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const normalizedMlsGroupId = requireString(mlsGroupId, 'mlsGroupId');
        const normalizedAuthorizationId = requireString(authorizationId, 'authorizationId');
        const admission = this._roomCreatorAdmission(normalizedRoomId);
        if (admission) {
            const disposition = await admission;
            if (disposition) return disposition;
        }
        const { scope, worker } = this._identity();
        this._lastBootstrapByRoomId.delete(normalizedRoomId);
        const lease = this._createRoomOperationLease(normalizedRoomId, { scope, worker });
        const owner = this._createRoomOperationOwner(lease);
        if (owner.outcome === 'refused') return owner;
        const rawBootstrap = (async () => {
        const group = await this._bootstrapRoomConversationGroup({
            roomId: normalizedRoomId,
            scope,
            worker,
            admissionAuthorizationRequired: true,
            expectedMlsGroupId: normalizedMlsGroupId,
            admissionAuthorizationId: normalizedAuthorizationId,
            operationOwner: owner
        });
        if (group.outcome === 'refused') return group;
        if (requireString(group.mlsGroupId, 'group.mlsGroupId') !== normalizedMlsGroupId) {
            throw createRoomMlsError('reserved private conversation bootstrap returned another MLS group');
        }
        const bootstrap = this._lastBootstrapByRoomId.get(normalizedRoomId) || null;
        if (!bootstrap) {
            throw new Error('[MLSGroupManager] reserved private conversation bootstrap did not produce a create event');
        }
        this._publishOwnerAuthorityHead(normalizedRoomId, {
            mlsGroupId: requireString(group.mlsGroupId, 'group.mlsGroupId'),
            genesisOwnerUserId: requireString(scope.userId, 'scope.userId'), chain: Object.freeze([])
        });
        return Object.freeze({
            roomId: normalizedRoomId,
            creatorDeviceId: scope.deviceId,
            creatorUserId: scope.userId,
            group,
            bootstrapEventId: bootstrap.eventId,
            bootstrapCanonicalDeltaHash: bootstrap.canonicalDeltaHash
        });
        })();
        return await this._trackRoomOperationRoot(owner, rawBootstrap);
    }

    async _trustedRootForUser(worker, userId) {
        let pinnedRoot = await worker.getPinnedUserRoot({ userId });
        if (!pinnedRoot || typeof pinnedRoot !== 'object' || Array.isArray(pinnedRoot)) {
            const identityManager = this.getDeviceIdentityManager();
            const localActiveRoot = typeof identityManager?.getDeviceLinkingState === 'function'
                ? identityManager.getDeviceLinkingState()?.activeUserIdentityRoot
                : null;
            if (localActiveRoot?.userId === userId) {
                const activeRoot = requirePlainObject(
                    localActiveRoot,
                    'roomAdmissionAuthorization.localActiveUserIdentityRoot'
                );
                pinnedRoot = Object.freeze({
                    userId: requireString(
                        activeRoot.userId,
                        'roomAdmissionAuthorization.localActiveUserIdentityRoot.userId'
                    ),
                    rootPublicKey: requireString(
                        activeRoot.rootPublicKey,
                        'roomAdmissionAuthorization.localActiveUserIdentityRoot.rootPublicKey'
                    ),
                    rootGeneration: requireInteger(
                        activeRoot.generation,
                        'roomAdmissionAuthorization.localActiveUserIdentityRoot.generation'
                    )
                });
            }
        }
        return pinnedRoot;
    }

    async _assertGenesisCreatorRootBinding({
        worker,
        userId,
        rootPublicKey,
        rootGeneration,
        excludeDeviceId,
        identityAuthority,
        continuityCredentials = [],
        operation = null,
        requirePinnedRoot = false
    }) {
        const assertLease = () => operation ? this._assertRoomOperationLease(operation.lease) : null;
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        const creatorUserId = requireString(userId, 'genesisCreator.userId');
        const creatorRootPublicKey = requireString(rootPublicKey, 'genesisCreator.rootPublicKey');
        const creatorRootGeneration = requireInteger(rootGeneration, 'genesisCreator.rootGeneration');
        if (typeof worker?.getPinnedUserRoot !== 'function') {
            throw createRoomMlsError('E2EE MLS worker getPinnedUserRoot is unavailable');
        }
        const pinnedRoot = await this._trustedRootForUser(worker, creatorUserId);
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        if (pinnedRoot === null || pinnedRoot === undefined) {
            if (requirePinnedRoot) {
                throw createRoomMlsError('room genesis owner root is not pinned locally');
            }
            return;
        }
        const normalizedPinnedRoot = requirePlainObject(pinnedRoot, 'genesisCreator.pinnedRoot');
        if (requirePinnedRoot && normalizedPinnedRoot.userId !== creatorUserId) {
            throw createRoomMlsError('room genesis owner pinned root belongs to another user');
        }
        const pinnedRootPublicKey = requireString(normalizedPinnedRoot.rootPublicKey, 'genesisCreator.pinnedRoot.rootPublicKey');
        const pinnedRootGeneration = requireInteger(normalizedPinnedRoot.rootGeneration, 'genesisCreator.pinnedRoot.rootGeneration');
        if (pinnedRootPublicKey === creatorRootPublicKey && pinnedRootGeneration === creatorRootGeneration) {
            return;
        }
        if (creatorRootGeneration >= pinnedRootGeneration) {
            throw createRoomMlsError('room genesis owner root is not anchored to the local pin');
        }
        const archivedContinuity = requireArray(
            continuityCredentials,
            'genesisCreator.continuityCredentials'
        );
        const liveContinuity = requireArray(
            identityAuthority.devices,
            'genesisCreator.identityAuthority.devices'
        ).filter((device) => device.deviceId !== excludeDeviceId && device.userId === creatorUserId)
            .map((device) => device.credential);
        const candidates = [...archivedContinuity, ...liveContinuity];
        const verifiedGenerations = new Set();
        for (const [index, credential] of candidates.entries()) {
            if (credential.userId !== creatorUserId || verifiedGenerations.has(credential.userIdentityGeneration)) {
                continue;
            }
            const issuerCertificateChain = requireArray(
                credential.issuerCertificateChain,
                `genesisCreator.continuityCredentials[${index}].issuerCertificateChain`
            );
            let signerPublicKey = credential.userIdentityPublicKey;
            if (issuerCertificateChain.length === 1) {
                const certificate = requirePlainObject(
                    issuerCertificateChain[0]?.certificate,
                    `genesisCreator.continuityCredentials[${index}].issuerCertificateChain[0].certificate`
                );
                signerPublicKey = requireString(
                    certificate.subjectDevicePublicKey,
                    `genesisCreator.continuityCredentials[${index}].issuerCertificateChain[0].certificate.subjectDevicePublicKey`
                );
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                await worker.verifyRootDelegationChain({
                    payloadSignerDevicePublicKey: signerPublicKey,
                    certificateChain: issuerCertificateChain,
                    expectedRootPublicKey: credential.userIdentityPublicKey,
                    requiredCapability: 'device-link-approval',
                    now: credential.createdAt,
                    subjectIssuedAt: credential.createdAt,
                    revokedCertificates: [],
                    revokedDeviceIds: []
                });
            } else if (issuerCertificateChain.length !== 0) {
                throw createRoomMlsError('room genesis continuity credential issuer chain is too deep');
            }
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            const signatureResult = await worker.verifyDeviceSignature({
                devicePublicKey: signerPublicKey,
                payload: deviceCredentialSignaturePayload(credential),
                signature: credential.deviceSignatureByUserIdentityKey
            });
            if (signatureResult?.verified !== true) {
                throw createRoomMlsError('room genesis continuity credential signature verification failed');
            }
            verifiedGenerations.add(credential.userIdentityGeneration);
        }
        const hasCreatorCredential = candidates.some((credential) => (
            credential.userIdentityPublicKey === creatorRootPublicKey
            && credential.userIdentityGeneration === creatorRootGeneration
        ));
        const hasPinnedCredential = candidates.some((credential) => (
            credential.userIdentityPublicKey === pinnedRootPublicKey
            && credential.userIdentityGeneration === pinnedRootGeneration
        ));
        if (!hasCreatorCredential || !verifiedGenerations.has(creatorRootGeneration)) {
            throw createRoomMlsError('room genesis credential generation is absent from verified continuity');
        }
        if (!hasPinnedCredential || !verifiedGenerations.has(pinnedRootGeneration)) {
            throw createRoomMlsError('locally pinned root generation is absent from verified genesis continuity');
        }
    }

    async _reconcileOwnerAuthority(roomId, { operation = null } = {}) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        if (!operation) {
            return await this._readRoomStateIndependently(normalizedRoomId,
                admitted => this._reconcileOwnerAuthority(normalizedRoomId, { operation: admitted }));
        }
        const { scope, worker } = operation;
        const assertLease = () => this._assertRoomOperationLease(operation.lease);
        const cachedState = this.getCachedRoomConversationMlsState(normalizedRoomId);
        const read = cachedState ? roomMlsStateAvailable(cachedState)
            : await this.getRoomConversationMlsState(normalizedRoomId, operation);
        if (read.outcome === 'refused') return read;
        const state = read.value;
        const mlsGroupId = requireString(requirePlainObject(state.group, 'roomState.group').mlsGroupId, 'group.mlsGroupId');
        const genesis = await this._ownerAuthorityGenesis({ roomId: normalizedRoomId, state, operation });
        if (genesis.outcome === 'refused') return genesis;
        const data = await this._request('e2eeGetRoomOwnerAuthority', {
            ...this._base(scope), roomId: normalizedRoomId, mlsGroupId, requesterDeviceId: scope.deviceId
        }, RESPONSE_EVENTS.roomOwnerAuthority, operation.lease, operation.owner);
        if (data.outcome === 'refused') return data;
        { const disposition = assertLease(); if (disposition) return disposition; }
        const authority = normalizeRoomOwnerAuthority(data, { roomId: normalizedRoomId, mlsGroupId, scope });
        const served = authority.ownerAuthorityChain;
        const servedTip = served.length === 0 ? null : served[served.length - 1].transition;
        if (authority.owner !== null && (
            authority.owner.userId !== (servedTip === null ? genesis.ownerUserId : servedTip.successorUserId)
            || authority.owner.ownerRoleEpoch !== (servedTip === null ? 1 : servedTip.nextOwnerRoleEpoch))) {
            throw createRoomMlsError('room owner row does not match the served owner authority chain');
        }
        const localHead = this._ownerAuthorityHeadsByRoomId.get(normalizedRoomId);
        const local = localHead?.mlsGroupId === mlsGroupId
            ? (this._ownerAuthorityChainsByRoomId.get(normalizedRoomId) ?? Object.freeze([])) : Object.freeze([]);
        if (ownerAuthorityChainForks(local, served)) {
            throw createRoomMlsError('room owner authority chain forks from the locally verified chain');
        }
        const chain = served.length > local.length
            ? await this._verifyOwnerAuthorityChainEntries({ worker, scope, roomId: normalizedRoomId, mlsGroupId, genesis,
                verifiedChain: local, entries: served.slice(local.length), assertLease })
            : local;
        if (chain.outcome === 'refused') return chain;
        { const disposition = assertLease(); if (disposition) return disposition; }
        const head = this._publishOwnerAuthorityHead(normalizedRoomId, { mlsGroupId, genesisOwnerUserId: genesis.ownerUserId, chain });
        return Object.freeze({ head, owner: authority.owner });
    }

    async _ownerAuthorityGenesis({ roomId, state, operation }) {
        const group = requirePlainObject(state.group, 'roomState.group');
        const identityAuthority = requirePlainObject(state.preparedContext?.identityAuthority, 'roomState.preparedContext.identityAuthority');
        const genesisCreatorDevice = state.genesisCreatorDevice ?? null;
        const assertLease = () => this._assertRoomOperationLease(operation.lease);
        if (requireString(group.roomId, 'group.roomId') !== roomId) {
            throw createRoomMlsError('owner authority group does not match room');
        }
        const authorityCreatorDevice = requireArray(
            identityAuthority.devices,
            'ownerAuthority.identityAuthority.devices'
        ).find((device) => device.deviceId === group.createdByDeviceId);
        const archivedCreatorDevice = genesisCreatorDevice?.deviceId === group.createdByDeviceId
            ? genesisCreatorDevice
            : null;
        const creatorDevice = authorityCreatorDevice
            || archivedCreatorDevice;
        if (!creatorDevice) {
            throw createRoomMlsError('room MLS creator is absent from the locally verified identity authority');
        }
        await this._assertGenesisCreatorRootBinding({
            worker: operation.worker,
            userId: creatorDevice.userId,
            rootPublicKey: creatorDevice.userIdentityPublicKey,
            rootGeneration: creatorDevice.userIdentityGeneration,
            excludeDeviceId: creatorDevice.deviceId,
            identityAuthority,
            operation,
            continuityCredentials: archivedCreatorDevice?.continuityCredentials || creatorDevice.continuityCredentials,
            requirePinnedRoot: true
        });
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        return Object.freeze({
            ownerUserId: requireString(creatorDevice.userId, 'creatorDevice.userId'),
            rootPublicKey: requireString(creatorDevice.userIdentityPublicKey, 'creatorDevice.userIdentityPublicKey'),
            rootGeneration: requireInteger(creatorDevice.userIdentityGeneration, 'creatorDevice.userIdentityGeneration')
        });
    }

    _roomAdmissionEvidenceAtGroupSequence(evidence, groupSequence) {
        const ownerAuthorityChain = freezeRoomAdmissionOwnerAuthorityChain(evidence);
        const priorTransitionCount = ownerAuthorityChain.findIndex((entry) => requireInteger(
            entry.transition.groupSequence,
            'roomAdmissionAuthorization.ownerAuthorityChain.transition.groupSequence'
        ) >= groupSequence);
        if (priorTransitionCount === -1) {
            return evidence;
        }
        return Object.freeze({
            ...requirePlainObject(evidence, 'roomAdmissionAuthorization'),
            ownerAuthorityChain: Object.freeze(ownerAuthorityChain.slice(0, priorTransitionCount))
        });
    }

    async _roomAdmissionAuthorizationVerificationContext({
        worker,
        roomId,
        group,
        identityAuthority,
        evidence,
        genesisCreatorDevice = null,
        operation = null
    }) {
        const assertLease = () => operation ? this._assertRoomOperationLease(operation.lease) : null;
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        const normalizedRoomId = requireString(roomId, 'roomId');
        const normalizedGroup = requirePlainObject(group, 'roomAdmissionAuthorization.group');
        const normalizedIdentityAuthority = requirePlainObject(
            identityAuthority,
            'roomAdmissionAuthorization.identityAuthority'
        );
        if (
            requireString(normalizedGroup.roomId, 'roomAdmissionAuthorization.group.roomId')
                !== normalizedRoomId
        ) {
            throw createRoomMlsError('room admission owner authority group does not match room');
        }
        const creatorDeviceId = requireString(
            normalizedGroup.createdByDeviceId,
            'roomAdmissionAuthorization.group.createdByDeviceId'
        );
        const activeCreatorAuthorityDevice = requireArray(
            normalizedIdentityAuthority.devices,
            'roomAdmissionAuthorization.identityAuthority.devices'
        ).find((device) => device.deviceId === creatorDeviceId);
        const archivedCreatorAuthorityDevice = genesisCreatorDevice?.deviceId === creatorDeviceId
            ? genesisCreatorDevice
            : null;
        const creatorAuthorityDevice = activeCreatorAuthorityDevice
            || archivedCreatorAuthorityDevice;
        let genesisSignerDeviceId = creatorDeviceId;
        const ownerAuthorityChain = freezeRoomAdmissionOwnerAuthorityChain(evidence);
        let creatorUserId;
        let ownerRootPublicKey;
        let ownerRootGeneration;
        let ownerMembershipGeneration = 1;
        let ownerRoleEpoch = 1;
        let transitionHash = OWNER_ROLE_TRANSITION_GENESIS_HASH;
        if (ownerAuthorityChain.length > 0) {
            const firstEntry = requirePlainObject(
                ownerAuthorityChain[0],
                'roomAdmissionAuthorization.ownerAuthorityChain[0]'
            );
            const firstTransition = requirePlainObject(
                firstEntry.transition,
                'roomAdmissionAuthorization.ownerAuthorityChain[0].transition'
            );
            creatorUserId = requireString(
                firstTransition.priorOwnerUserId,
                'roomAdmissionAuthorization.ownerAuthorityChain[0].transition.priorOwnerUserId'
            );
            genesisSignerDeviceId = requireString(
                firstTransition.priorOwnerDeviceId,
                'roomAdmissionAuthorization.ownerAuthorityChain[0].transition.priorOwnerDeviceId'
            );
            if (genesisSignerDeviceId !== creatorDeviceId) {
                if (
                    !creatorAuthorityDevice
                    || requireString(
                        creatorAuthorityDevice.userId,
                        'roomAdmissionAuthorization.genesisCreatorDevice.userId'
                    ) !== creatorUserId
                ) {
                    throw createRoomMlsError('room admission owner chain does not begin at the MLS creator device');
                }
            }
            ownerMembershipGeneration = requireInteger(
                firstTransition.priorOwnerMembershipGeneration,
                'roomAdmissionAuthorization.ownerAuthorityChain[0].transition.priorOwnerMembershipGeneration'
            );
            ownerRoleEpoch = requireInteger(
                firstTransition.priorOwnerRoleEpoch,
                'roomAdmissionAuthorization.ownerAuthorityChain[0].transition.priorOwnerRoleEpoch'
            );
            transitionHash = requireString(
                firstTransition.priorTransitionHash,
                'roomAdmissionAuthorization.ownerAuthorityChain[0].transition.priorTransitionHash'
            );
            if (
                ownerMembershipGeneration !== 1
                || ownerRoleEpoch !== 1
                || transitionHash !== OWNER_ROLE_TRANSITION_GENESIS_HASH
            ) {
                throw createRoomMlsError('room admission owner chain does not begin at the genesis authority');
            }
            const firstSignerCertificateChain = requireArray(
                firstEntry.signerCertificateChain,
                'roomAdmissionAuthorization.ownerAuthorityChain[0].signerCertificateChain'
            );
            if (firstSignerCertificateChain.length === 0) {
                throw createRoomMlsError('room admission genesis owner signer certificate chain is missing');
            }
            const leafCertificate = requirePlainObject(
                firstSignerCertificateChain[firstSignerCertificateChain.length - 1]?.certificate,
                'roomAdmissionAuthorization.ownerAuthorityChain[0].leafCertificate'
            );
            const rootCertificate = requirePlainObject(
                firstSignerCertificateChain[0]?.certificate,
                'roomAdmissionAuthorization.ownerAuthorityChain[0].rootCertificate'
            );
            if (
                requireString(
                    leafCertificate.subjectUserId,
                    'roomAdmissionAuthorization.ownerAuthorityChain[0].leafCertificate.subjectUserId'
                ) !== creatorUserId
                || requireString(
                    leafCertificate.subjectDeviceId,
                    'roomAdmissionAuthorization.ownerAuthorityChain[0].leafCertificate.subjectDeviceId'
                ) !== genesisSignerDeviceId
            ) {
                throw createRoomMlsError('room admission genesis signer certificate does not match owner chain');
            }
            ownerRootPublicKey = requireString(
                rootCertificate.rootPublicKey,
                'roomAdmissionAuthorization.ownerAuthorityChain[0].rootCertificate.rootPublicKey'
            );
            ownerRootGeneration = requireInteger(
                rootCertificate.rootGeneration,
                'roomAdmissionAuthorization.ownerAuthorityChain[0].rootCertificate.rootGeneration'
            );
        } else {
            if (!creatorAuthorityDevice) {
                throw createRoomMlsError('room admission creator device is absent from local identity authority');
            }
            creatorUserId = requireString(
                creatorAuthorityDevice.userId,
                'roomAdmissionAuthorization.creatorDevice.userId'
            );
            ownerRootPublicKey = requireString(
                creatorAuthorityDevice.userIdentityPublicKey,
                'roomAdmissionAuthorization.creatorDevice.userIdentityPublicKey'
            );
            ownerRootGeneration = requireInteger(
                creatorAuthorityDevice.userIdentityGeneration,
                'roomAdmissionAuthorization.creatorDevice.userIdentityGeneration'
            );
        }
        const admissionAuthorization = requirePlainObject(
            requirePlainObject(evidence, 'roomAdmissionAuthorization').authorization,
            'roomAdmissionAuthorization.authorization'
        );
        if (
            ownerAuthorityChain.length === 0
            && (
                admissionAuthorization.authorizingOwnerUserId !== creatorUserId
                || requireInteger(
                    admissionAuthorization.authorizingOwnerRoleEpoch,
                    'roomAdmissionAuthorization.authorization.authorizingOwnerRoleEpoch'
                ) !== 1
            )
        ) {
            throw createRoomMlsError('historical room admission authorization is missing its owner authority chain');
        }
        if (typeof worker?.getPinnedUserRoot !== 'function') {
            throw createRoomMlsError('E2EE MLS worker getPinnedUserRoot is unavailable');
        }
        const pinnedRoot = await this._trustedRootForUser(worker, creatorUserId);
        { const disposition = assertLease(); if (disposition) return disposition; }
        let creatorRootIsBoundHistorical = false;
        if (pinnedRoot !== null && pinnedRoot !== undefined) {
            const normalizedPinnedRoot = requirePlainObject(
                pinnedRoot,
                'roomAdmissionAuthorization.creatorPinnedRoot'
            );
            const pinnedUserId = requireString(
                normalizedPinnedRoot.userId,
                'roomAdmissionAuthorization.creatorPinnedRoot.userId'
            );
            const pinnedRootPublicKey = requireString(
                normalizedPinnedRoot.rootPublicKey,
                'roomAdmissionAuthorization.creatorPinnedRoot.rootPublicKey'
            );
            const pinnedRootGeneration = requireInteger(
                normalizedPinnedRoot.rootGeneration,
                'roomAdmissionAuthorization.creatorPinnedRoot.rootGeneration'
            );
            if (ownerRootGeneration < 1 || pinnedUserId !== creatorUserId) {
                throw createRoomMlsError('room admission genesis authority does not match its local root pin');
            }
            if (pinnedRootPublicKey !== ownerRootPublicKey || pinnedRootGeneration !== ownerRootGeneration) {
                if (ownerRootGeneration >= pinnedRootGeneration) {
                    throw createUnverifiedUserRootChangeError({
                        userId: creatorUserId,
                        rootPublicKey: ownerRootPublicKey,
                        rootGeneration: ownerRootGeneration
                    });
                }
                await this._assertGenesisCreatorRootBinding({
                    operation,
                    worker,
                    userId: creatorUserId,
                    rootPublicKey: ownerRootPublicKey,
                    rootGeneration: ownerRootGeneration,
                    excludeDeviceId: genesisSignerDeviceId,
                    identityAuthority: normalizedIdentityAuthority,
                    continuityCredentials: archivedCreatorAuthorityDevice
                        ? archivedCreatorAuthorityDevice.continuityCredentials
                        : (creatorAuthorityDevice?.continuityCredentials ?? [])
                });
                creatorRootIsBoundHistorical = true;
            }
        }
        const authorizingOwnerUserId = requireString(
            requirePlainObject(
                requirePlainObject(evidence, 'roomAdmissionAuthorization').authorization,
                'roomAdmissionAuthorization.authorization'
            ).authorizingOwnerUserId,
            'roomAdmissionAuthorization.authorization.authorizingOwnerUserId'
        );
        const authorizingOwnerPinnedRoot = authorizingOwnerUserId === creatorUserId
            ? pinnedRoot
            : await worker.getPinnedUserRoot({ userId: authorizingOwnerUserId });
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        let expectedRootPublicKey = null;
        if (authorizingOwnerUserId === creatorUserId && creatorRootIsBoundHistorical) {
            expectedRootPublicKey = ownerRootPublicKey;
        } else if (authorizingOwnerPinnedRoot !== null && authorizingOwnerPinnedRoot !== undefined) {
            const normalizedAuthorizingOwnerPinnedRoot = requirePlainObject(
                authorizingOwnerPinnedRoot,
                'roomAdmissionAuthorization.authorizingOwnerPinnedRoot'
            );
            if (
                requireString(
                    normalizedAuthorizingOwnerPinnedRoot.userId,
                    'roomAdmissionAuthorization.authorizingOwnerPinnedRoot.userId'
                ) !== authorizingOwnerUserId
            ) {
                throw createRoomMlsError('room admission authorizing owner root pin belongs to another user');
            }
            expectedRootPublicKey = requireString(
                normalizedAuthorizingOwnerPinnedRoot.rootPublicKey,
                'roomAdmissionAuthorization.authorizingOwnerPinnedRoot.rootPublicKey'
            );
        }
        const mlsGroupId = requireString(
            normalizedGroup.mlsGroupId,
            'roomAdmissionAuthorization.group.mlsGroupId'
        );
        let authorityHead = this._ownerAuthorityHeadsByRoomId.get(normalizedRoomId) || null;
        if (authorityHead && authorityHead.mlsGroupId !== mlsGroupId) {
            authorityHead = null;
        }
        let evidenceTipHead = null;
        if (ownerAuthorityChain.length > 0) {
            const finalEntry = requirePlainObject(
                ownerAuthorityChain[ownerAuthorityChain.length - 1],
                `roomAdmissionAuthorization.ownerAuthorityChain[${ownerAuthorityChain.length - 1}]`
            );
            const finalTransition = requirePlainObject(
                finalEntry.transition,
                `roomAdmissionAuthorization.ownerAuthorityChain[${ownerAuthorityChain.length - 1}].transition`
            );
            evidenceTipHead = Object.freeze({
                roomId: normalizedRoomId,
                mlsGroupId,
                ownerUserId: requireString(
                    finalTransition.successorUserId,
                    'roomAdmissionAuthorization.ownerAuthorityChain.final.transition.successorUserId'
                ),
                ownerMembershipGeneration: null,
                ownerRoleEpoch: requireInteger(
                    finalTransition.nextOwnerRoleEpoch,
                    'roomAdmissionAuthorization.ownerAuthorityChain.final.transition.nextOwnerRoleEpoch'
                ),
                transitionHash: requireString(
                    finalEntry.transitionHash,
                    'roomAdmissionAuthorization.ownerAuthorityChain.final.transitionHash'
                )
            });
        }
        if (authorityHead) {
            const evidenceTipHash = evidenceTipHead === null
                ? OWNER_ROLE_TRANSITION_GENESIS_HASH
                : evidenceTipHead.transitionHash;
            if (evidenceTipHash !== authorityHead.transitionHash) {
                const verifiedChain = this._ownerAuthorityChainsByRoomId.get(normalizedRoomId)
                    || Object.freeze([]);
                const reachesAncestor = evidenceTipHash === OWNER_ROLE_TRANSITION_GENESIS_HASH
                    || verifiedChain.some((entry, index) => (
                        index < verifiedChain.length - 1
                        && entry.transitionHash === evidenceTipHash
                    ));
                const verifiedChainTipHash = verifiedChain.length === 0
                    ? OWNER_ROLE_TRANSITION_GENESIS_HASH
                    : verifiedChain[verifiedChain.length - 1].transitionHash;
                const extendsVerifiedHead = authorityHead.transitionHash === verifiedChainTipHash
                    && ownerAuthorityChain.length > verifiedChain.length
                    && verifiedChain.every((entry, index) => (
                        entry.transitionHash === ownerAuthorityChain[index].transitionHash
                    ));
                if (reachesAncestor || extendsVerifiedHead) {
                    authorityHead = evidenceTipHead;
                }
            }
        }
        if (!authorityHead) {
            authorityHead = evidenceTipHead;
        }
        authorityHead ||= Object.freeze({
            roomId: normalizedRoomId,
            mlsGroupId,
            ownerUserId: creatorUserId,
            ownerMembershipGeneration,
            ownerRoleEpoch,
            transitionHash
        });
        const ownerAuthorityAnchor = Object.freeze({
            ownerUserId: creatorUserId,
            ownerRootPublicKey,
            ownerRootGeneration,
            ownerMembershipGeneration,
            ownerRoleEpoch,
            transitionHash
        });
        const expectedOwnerAuthorityHead = Object.freeze({
            ownerUserId: requireString(
                authorityHead.ownerUserId,
                'roomAdmissionAuthorization.ownerAuthorityHead.ownerUserId'
            ),
            ownerMembershipGeneration: authorityHead.ownerMembershipGeneration === null
                ? null
                : requireInteger(
                    authorityHead.ownerMembershipGeneration,
                    'roomAdmissionAuthorization.ownerAuthorityHead.ownerMembershipGeneration'
                ),
            ownerRoleEpoch: requireInteger(
                authorityHead.ownerRoleEpoch,
                'roomAdmissionAuthorization.ownerAuthorityHead.ownerRoleEpoch'
            ),
            transitionHash: requireString(
                authorityHead.transitionHash,
                'roomAdmissionAuthorization.ownerAuthorityHead.transitionHash'
            )
        });
        return Object.freeze({
            expectedRootPublicKey,
            verificationContext: Object.freeze({
                ownerAuthorityAnchor,
                expectedOwnerAuthorityHead,
                revokedCertificates: Object.freeze([...normalizedIdentityAuthority.revokedCertificates]),
                revokedDeviceIds: Object.freeze(requireArray(
                    normalizedIdentityAuthority.revokedDeviceIds,
                    'roomAdmissionAuthorization.identityAuthority.revokedDeviceIds'
                ).map((deviceId, index) => requireString(
                    deviceId,
                    `roomAdmissionAuthorization.identityAuthority.revokedDeviceIds[${index}]`
                )))
            })
        });
    }

    async signRoomAdmissionAuthorizationChallenges({
        roomId,
        expectedMlsGroupId,
        ownerUserId,
        ownerDeviceId,
        expectedTargets,
        challenges,
        initialOwnerAuthority = false
    } = {}) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const normalizedMlsGroupId = requireString(expectedMlsGroupId, 'expectedMlsGroupId');
        const normalizedOwnerUserId = requireString(ownerUserId, 'ownerUserId');
        const normalizedOwnerDeviceId = requireString(ownerDeviceId, 'ownerDeviceId');
        if (!Array.isArray(expectedTargets) || !Array.isArray(challenges) || challenges.length === 0) {
            throw new Error(
                '[MLSGroupManager] signRoomAdmissionAuthorizationChallenges requires exact target intent and challenges'
            );
        }
        if (
            expectedTargets.length > PRIVATE_ROOM_ADMISSION_BATCH_MAX
            || challenges.length > PRIVATE_ROOM_ADMISSION_BATCH_MAX
        ) {
            const error = new Error(
                `[MLSGroupManager] room admission signing accepts at most ${PRIVATE_ROOM_ADMISSION_BATCH_MAX} targets`
            );
            error.code = 'PRIVATE_ROOM_ADMISSION_BATCH_LIMIT_EXCEEDED';
            throw error;
        }
        const targetIntent = expectedTargets.map((target, index) =>
            requireString(target, `expectedTargets[${index}]`));
        const expectedTargetSet = new Set(targetIntent);
        if (
            expectedTargetSet.size !== targetIntent.length
            || expectedTargetSet.size !== challenges.length
        ) {
            throw new Error('[MLSGroupManager] room admission signing requires unique exact local intent');
        }
        const { scope, worker } = this._identity();
        if (normalizedOwnerUserId !== scope.userId || normalizedOwnerDeviceId !== scope.deviceId) {
            throw createRoomMlsError('room admission signer does not match the local identity');
        }
        if (typeof worker.signDevicePayload !== 'function') {
            throw createRoomMlsError('E2EE MLS worker signDevicePayload is unavailable');
        }
        if (typeof worker.canonicalizeRoomAdmissionAuthorization !== 'function') {
            throw createRoomMlsError('E2EE MLS worker canonicalizeRoomAdmissionAuthorization is unavailable');
        }
        if (typeof worker.getOwnRoomAdmissionAuthorizationSignerCertificateChain !== 'function') {
            throw createRoomMlsError(
                'E2EE MLS worker getOwnRoomAdmissionAuthorizationSignerCertificateChain is unavailable'
            );
        }
        const signerChain = await worker.getOwnRoomAdmissionAuthorizationSignerCertificateChain({
            deviceId: scope.deviceId
        });
        if (requireString(signerChain?.deviceId, 'signerChain.deviceId') !== scope.deviceId) {
            throw createRoomMlsError('room admission signer certificate chain device does not match local device');
        }
        const signerCertificateChain = Object.freeze(requireArray(
            signerChain?.signerCertificateChain,
            'signerCertificateChain'
        ).map((entry, index) => Object.freeze({
            ...requirePlainObject(entry, `signerCertificateChain[${index}]`)
        })));
        if (signerCertificateChain.length === 0) {
            throw createRoomMlsError('room admission signer certificate chain is missing');
        }
        const leafCertificate = requirePlainObject(
            signerCertificateChain[signerCertificateChain.length - 1]?.certificate,
            'signerCertificateChain.leafCertificate'
        );
        if (
            requireString(leafCertificate.subjectUserId, 'signerCertificateChain.leafCertificate.subjectUserId')
                !== scope.userId
            || requireString(
                leafCertificate.subjectDeviceId,
                'signerCertificateChain.leafCertificate.subjectDeviceId'
            ) !== scope.deviceId
        ) {
            throw createRoomMlsError('room admission signer certificate chain does not identify the local device');
        }
        const localDevicePublicKey = requireString(
            leafCertificate.subjectDevicePublicKey,
            'signerCertificateChain.leafCertificate.subjectDevicePublicKey'
        );
    let authorityHead;
    if (initialOwnerAuthority === true) {
        const existingHead = this._ownerAuthorityHeadsByRoomId.get(normalizedRoomId) || null;
        if (existingHead && (existingHead.mlsGroupId !== normalizedMlsGroupId || existingHead.ownerUserId !== scope.userId
            || existingHead.ownerMembershipGeneration !== 1 || existingHead.ownerRoleEpoch !== 1
            || existingHead.transitionHash !== OWNER_ROLE_TRANSITION_GENESIS_HASH)) {
            throw createRoomMlsError('initial room admission authority conflicts with local owner state');
        }
        if (!expectedTargetSet.has(scope.userId)) throw createRoomMlsError('initial room admission intent omits the owner self-grant');
        authorityHead = this._publishOwnerAuthorityHead(normalizedRoomId, {
            mlsGroupId: normalizedMlsGroupId, genesisOwnerUserId: scope.userId, chain: Object.freeze([])
        });
    } else {
        const reconciled = await this._reconcileOwnerAuthority(normalizedRoomId);
        if (reconciled.outcome === 'refused') return reconciled;
        authorityHead = reconciled.head;
    }
    if (authorityHead.mlsGroupId !== normalizedMlsGroupId || authorityHead.ownerUserId !== scope.userId) {
        throw createRoomMlsError('room admission signer is not the locally verified room owner');
    }
        const ownerAuthorityChain = this._ownerAuthorityChainsByRoomId.get(normalizedRoomId)
            || Object.freeze([]);
        if (
            (authorityHead.transitionHash === OWNER_ROLE_TRANSITION_GENESIS_HASH
                && ownerAuthorityChain.length !== 0)
            || (authorityHead.transitionHash !== OWNER_ROLE_TRANSITION_GENESIS_HASH
                && (
                    ownerAuthorityChain.length === 0
                    || ownerAuthorityChain[ownerAuthorityChain.length - 1]?.transitionHash
                        !== authorityHead.transitionHash
                ))
        ) {
            throw createRoomMlsError('room admission signer lacks the verified owner authority chain');
        }
        const seenTargets = new Set();
        const seenAuthorizationIds = new Set();
        const localCanonicalChallenges = [];
        let adoptedOwnerMembershipGeneration = authorityHead.ownerMembershipGeneration;
        for (const [index, challenge] of challenges.entries()) {
            const label = `challenges[${index}]`;
            const challengeFields = Object.keys(requirePlainObject(challenge, label)).sort();
            const expectedChallengeFields = [
                'authorization',
                'authorizationId',
                'canonicalBytes',
                'canonicalHash',
                'targetMembershipGeneration',
                'targetUserId'
            ];
            if (
                challengeFields.length !== expectedChallengeFields.length
                || challengeFields.some((field, fieldIndex) => field !== expectedChallengeFields[fieldIndex])
            ) {
                throw createRoomMlsError(`${label} shape is invalid`);
            }
            const authorization = requirePlainObject(challenge.authorization, `${label}.authorization`);
            const authorizationFields = Object.keys(authorization).sort();
            const expectedAuthorizationFields = [...ROOM_ADMISSION_AUTHORIZATION_FIELDS].sort();
            if (
                authorizationFields.length !== expectedAuthorizationFields.length
                || authorizationFields.some((field, fieldIndex) => field !== expectedAuthorizationFields[fieldIndex])
            ) {
                throw createRoomMlsError(`${label}.authorization shape is invalid`);
            }
            const targetUserId = requireString(challenge.targetUserId, `${label}.targetUserId`);
            const authorizationId = requireString(challenge.authorizationId, `${label}.authorizationId`);
            const targetMembershipGeneration = requireInteger(
                authorization.targetMembershipGeneration,
                `${label}.authorization.targetMembershipGeneration`
            );
            const challengeTargetMembershipGeneration = requireInteger(
                challenge.targetMembershipGeneration,
                `${label}.targetMembershipGeneration`
            );
            const authorizingDeviceTrustEpoch = requireInteger(
                authorization.authorizingDeviceTrustEpoch,
                `${label}.authorization.authorizingDeviceTrustEpoch`
            );
            const authorizingOwnerMembershipGeneration = requireInteger(
                authorization.authorizingOwnerMembershipGeneration,
                `${label}.authorization.authorizingOwnerMembershipGeneration`
            );
            const authorizingOwnerRoleEpoch = requireInteger(
                authorization.authorizingOwnerRoleEpoch,
                `${label}.authorization.authorizingOwnerRoleEpoch`
            );
            requireString(authorization.authorizedAt, `${label}.authorization.authorizedAt`);
            if (
                !expectedTargetSet.has(targetUserId)
                || seenTargets.has(targetUserId)
                || seenAuthorizationIds.has(authorizationId)
                || authorization.protocol !== E2EE_PROTOCOL
                || authorization.authorizationKind !== 'private_room_admission_v1'
                || authorization.roomId !== normalizedRoomId
                || authorization.mlsGroupId !== normalizedMlsGroupId
                || authorization.targetUserId !== targetUserId
                || authorization.authorizationId !== authorizationId
                || targetMembershipGeneration !== challengeTargetMembershipGeneration
                || authorization.authorizingOwnerUserId !== authorityHead.ownerUserId
                || authorization.authorizingOwnerDeviceId !== scope.deviceId
                || authorization.authorizingDevicePublicKey !== localDevicePublicKey
                || targetMembershipGeneration < 1
                || authorizingDeviceTrustEpoch < 1
                || authorizingOwnerMembershipGeneration < 1
                || authorizingOwnerRoleEpoch < 1
                || (authorityHead.ownerMembershipGeneration !== null
                    && authorizingOwnerMembershipGeneration !== authorityHead.ownerMembershipGeneration)
                || (adoptedOwnerMembershipGeneration !== null
                    && authorizingOwnerMembershipGeneration !== adoptedOwnerMembershipGeneration)
                || authorizingOwnerRoleEpoch !== authorityHead.ownerRoleEpoch
            ) {
                throw createRoomMlsError(
                    `${label} does not match local room admission intent and verified owner authority`
                );
            }
            adoptedOwnerMembershipGeneration = authorizingOwnerMembershipGeneration;
            const canonical = await worker.canonicalizeRoomAdmissionAuthorization({ authorization });
            const localCanonicalBytes = requireString(canonical?.canonicalBytes, `${label}.localCanonicalBytes`);
            const localCanonicalHash = requireString(canonical?.canonicalHash, `${label}.localCanonicalHash`);
            if (
                localCanonicalBytes !== requireString(challenge.canonicalBytes, `${label}.canonicalBytes`)
                || localCanonicalHash !== requireString(challenge.canonicalHash, `${label}.canonicalHash`)
            ) {
                throw createRoomMlsError(`${label} canonical bytes/hash do not match locally derived authorization`);
            }
            seenTargets.add(targetUserId);
            seenAuthorizationIds.add(authorizationId);
            localCanonicalChallenges.push(Object.freeze({
                authorizationId,
                authorization,
                canonicalBytes: localCanonicalBytes,
                canonicalHash: localCanonicalHash
            }));
        }
        if (seenTargets.size !== expectedTargetSet.size) {
            throw createRoomMlsError('room admission challenges omit local target intent');
        }
        const signed = [];
        for (const [index, challenge] of localCanonicalChallenges.entries()) {
            const signature = await worker.signDevicePayload({
                deviceId: scope.deviceId,
                payload: challenge.canonicalBytes
            });
            signed.push(Object.freeze({
                authorizationId: challenge.authorizationId,
                authorization: challenge.authorization,
                canonicalBytes: challenge.canonicalBytes,
                canonicalHash: challenge.canonicalHash,
                signature: requireString(signature?.signature, `challenges[${index}].signature`),
                signerCertificateChain,
                ownerAuthorityChain
            }));
        }
        return Object.freeze(signed);
    }

    async _verifyOwnerAuthorityChainEntries({ worker, scope, roomId, mlsGroupId, genesis, verifiedChain, entries, assertLease }) {
        if (typeof worker.verifyRootDelegationChain !== 'function' || typeof worker.verifyDeviceSignature !== 'function') {
            throw createRoomMlsError('E2EE MLS worker root delegation verification is unavailable');
        }
        let chain = verifiedChain;
        for (const entry of entries) {
            const transition = decodeAuthenticatedDataJson(entry.canonicalBytes, 'ownerAuthorityChain.canonicalBytes');
            requireExactObject(transition, OWNER_ROLE_TRANSITION_FIELDS, 'ownerAuthorityChain.transition');
            if (canonicalBase64UrlJson(transition, OWNER_ROLE_TRANSITION_FIELDS) !== entry.canonicalBytes
                || canonicalBase64UrlJson(entry.transition, OWNER_ROLE_TRANSITION_FIELDS) !== entry.canonicalBytes) {
                throw createRoomMlsError('owner-role transition authenticated data is not canonical');
            }
            const transitionHash = await sha256Base64Url(new TextEncoder().encode(canonicalJson(transition, OWNER_ROLE_TRANSITION_FIELDS)));
            const prior = chain.length === 0 ? null : chain[chain.length - 1];
            const priorOwnerUserId = prior === null ? genesis.ownerUserId : prior.transition.successorUserId;
            const priorRoleEpoch = prior === null ? 1 : prior.transition.nextOwnerRoleEpoch;
            if (transitionHash !== entry.transitionHash
                || transition.protocol !== E2EE_PROTOCOL
                || transition.operationKind !== 'owner_role_transition_v1'
                || transition.eventKind !== 'owner_role_transition'
                || transition.serverProfileId !== scope.serverProfileId
                || transition.roomId !== roomId
                || transition.mlsGroupId !== mlsGroupId
                || transition.priorOwnerUserId !== priorOwnerUserId
                || transition.priorOwnerRoleEpoch !== priorRoleEpoch
                || transition.nextOwnerRoleEpoch !== priorRoleEpoch + 1
                || transition.priorTransitionHash !== (prior === null ? OWNER_ROLE_TRANSITION_GENESIS_HASH : prior.transitionHash)
                || transition.successorUserId === priorOwnerUserId
                || (prior === null && transition.priorOwnerMembershipGeneration !== 1)
                || (prior !== null && transition.groupSequence <= prior.transition.groupSequence)) {
                throw createRoomMlsError('owner-role transition does not extend the verified owner chain');
            }
            const certificates = requireArray(entry.signerCertificateChain, 'ownerAuthorityChain.signerCertificateChain');
            if (certificates.length === 0 || certificates.length > 2) {
                throw createRoomMlsError('owner-role transition signer certificate chain length is invalid');
            }
            const leaf = requirePlainObject(certificates[certificates.length - 1].certificate, 'ownerAuthorityChain.leafCertificate');
            if (leaf.subjectUserId !== transition.priorOwnerUserId || leaf.subjectDeviceId !== transition.priorOwnerDeviceId) {
                throw createRoomMlsError('owner-role transition signer certificate does not match the signing device');
            }
            const signerKey = requireString(leaf.subjectDevicePublicKey, 'ownerAuthorityChain.leafCertificate.subjectDevicePublicKey');
            const expectedRootPublicKey = await this._ownerTransitionSignerRoot({ worker, transition, certificates, genesis });
            { const disposition = assertLease(); if (disposition) return disposition; }
            const chainVerdict = await worker.verifyRootDelegationChain({
                payloadSignerDevicePublicKey: signerKey, certificateChain: certificates, expectedRootPublicKey,
                requiredCapability: 'membership-authorization', now: transition.issuedAt, subjectIssuedAt: null,
                revokedCertificates: [], revokedDeviceIds: []
            });
            if (chainVerdict?.verified !== true) throw createRoomMlsError('owner-role transition signer certificate chain verification failed');
            const signatureVerdict = await worker.verifyDeviceSignature({ devicePublicKey: signerKey, payload: entry.canonicalBytes, signature: entry.signature });
            if (signatureVerdict?.verified !== true) throw createRoomMlsError('owner-role transition detached signature verification failed');
            { const disposition = assertLease(); if (disposition) return disposition; }
            chain = Object.freeze([...chain, entry]);
        }
        return chain;
    }

    async _ownerTransitionSignerRoot({ worker, transition, certificates, genesis }) {
        const root = requirePlainObject(certificates[0].certificate, 'ownerAuthorityChain.rootCertificate');
        const claimedKey = requireString(root.rootPublicKey, 'ownerAuthorityChain.rootCertificate.rootPublicKey');
        const claimedGeneration = requireInteger(root.rootGeneration, 'ownerAuthorityChain.rootCertificate.rootGeneration');
        if (transition.priorTransitionHash === OWNER_ROLE_TRANSITION_GENESIS_HASH
            && claimedKey === genesis.rootPublicKey && claimedGeneration === genesis.rootGeneration) {
            return claimedKey;
        }
        const trusted = await this._trustedRootForUser(worker, transition.priorOwnerUserId);
        if (trusted === null || trusted === undefined) throw createRoomMlsError('owner-role transition signer root is not pinned locally');
        const normalized = requirePlainObject(trusted, 'ownerAuthorityChain.signerTrustedRoot');
        if (normalized.userId !== transition.priorOwnerUserId) throw createRoomMlsError('owner-role transition signer pinned root belongs to another user');
        if (normalized.rootPublicKey === claimedKey && normalized.rootGeneration === claimedGeneration) return claimedKey;
        if (claimedGeneration > normalized.rootGeneration) {
            throw createUnverifiedUserRootChangeError({ userId: transition.priorOwnerUserId, rootPublicKey: claimedKey, rootGeneration: claimedGeneration });
        }
        throw createRoomMlsError('owner-role transition signer root is not the trusted root of the prior owner');
    }

    async _adoptOwnerRoleTransition(event, operation = null) {
        const transition = decodeAuthenticatedDataJson(event.authenticatedData, 'ownerRoleTransition.authenticatedData');
        requireExactObject(transition, OWNER_ROLE_TRANSITION_FIELDS, 'ownerRoleTransition.authenticatedData');
        if (canonicalBase64UrlJson(transition, OWNER_ROLE_TRANSITION_FIELDS) !== event.authenticatedData) {
            throw createRoomMlsError('owner-role transition authenticated data is not canonical');
        }
        const transitionHash = await sha256Base64Url(new TextEncoder().encode(canonicalJson(transition, OWNER_ROLE_TRANSITION_FIELDS)));
        const holds = () => (this._ownerAuthorityChainsByRoomId.get(event.roomId) ?? []).some(entry => entry.transitionHash === transitionHash);
        if (holds()) return Object.freeze({ head: this._ownerAuthorityHeadsByRoomId.get(event.roomId), applied: false });
        const reconciled = await this._reconcileOwnerAuthority(event.roomId, { operation });
        if (reconciled.outcome === 'refused') return reconciled;
        if (!holds()) throw createRoomMlsError('owner-role transition is absent from the durable owner chain');
        return Object.freeze({ head: reconciled.head, applied: true });
    }

    async applyOwnerRoleTransitionEvent(event) {
        const normalized = requireEncryptedRoomProtocolControlEvent(event, 'ownerRoleTransitionEvent');
        if (normalized.eventKind !== 'owner_role_transition') {
            throw createRoomMlsError('applyOwnerRoleTransitionEvent requires owner_role_transition');
        }
        const adopted = await this._adoptOwnerRoleTransition(normalized);
        return adopted.outcome === 'refused' ? adopted : adopted.head;
    }

    async transferPrivateRoomOwnership({ roomId, successorUserId } = {}) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const normalizedSuccessorUserId = requireString(successorUserId, 'successorUserId');
        const { scope, worker } = this._identity();
        if (typeof worker.signDevicePayload !== 'function') {
            throw createRoomMlsError('E2EE MLS worker signDevicePayload is unavailable');
        }
        if (typeof worker.getOwnRoomAdmissionAuthorizationSignerCertificateChain !== 'function') {
            throw createRoomMlsError(
                'E2EE MLS worker getOwnRoomAdmissionAuthorizationSignerCertificateChain is unavailable'
            );
        }
        const transitionSigner = await worker.getOwnRoomAdmissionAuthorizationSignerCertificateChain({
            deviceId: scope.deviceId
        });
        if (requireString(transitionSigner?.deviceId, 'ownerTransitionSigner.deviceId') !== scope.deviceId) {
            throw createRoomMlsError('owner-role transition signer chain does not match local device');
        }
        const ownerRoleTransitionSignerCertificateChain = Object.freeze(requireArray(
            transitionSigner?.signerCertificateChain,
            'ownerTransitionSigner.signerCertificateChain'
        ).map((entry, index) => Object.freeze({
            ...requirePlainObject(entry, `ownerTransitionSigner.signerCertificateChain[${index}]`)
        })));
        if (ownerRoleTransitionSignerCertificateChain.length === 0) {
            throw createRoomMlsError('owner-role transition signer certificate chain is missing');
        }
    const reconciled = await this._reconcileOwnerAuthority(normalizedRoomId);
    if (reconciled.outcome === 'refused') return reconciled;
    const { head: authorityHead, owner } = reconciled;
    if (authorityHead.ownerUserId !== scope.userId || owner === null || owner.userId !== scope.userId
        || owner.ownerRoleEpoch !== authorityHead.ownerRoleEpoch
        || authorityHead.ownerUserId === normalizedSuccessorUserId
        || (authorityHead.ownerMembershipGeneration !== null && authorityHead.ownerMembershipGeneration !== owner.membershipGeneration)) {
        throw createRoomMlsError('owner transfer requires the locally verified current owner authority head');
    }
        const turn = await this._acquireRoomAuthorityTurn({
            roomId: normalizedRoomId, operationId: crypto.randomUUID(), intentKind: 'room_protocol_control',
            target: { eventKind: 'owner_role_transition' }
        });
        if (turn.outcome === 'refused') return turn;
        {
            const stateReadResult = await this.getRoomConversationMlsState(normalizedRoomId);
            if (stateReadResult.outcome === 'refused') return stateReadResult;
            const state = stateReadResult.value;
            const group = requirePlainObject(state.group, 'roomState.group');
            if (group.mlsGroupId !== authorityHead.mlsGroupId) {
                throw createRoomMlsError('owner transfer authority head does not match the live MLS group');
            }
            const nonce = turn.operationId;
            const issuedAt = new Date();
            const transition = Object.freeze({
                protocol: E2EE_PROTOCOL,
                operationKind: 'owner_role_transition_v1',
                serverProfileId: requireString(scope.serverProfileId, 'scope.serverProfileId'),
                roomId: normalizedRoomId,
                mlsGroupId: requireString(group.mlsGroupId, 'group.mlsGroupId'),
                groupSequence: requireInteger(group.latestSequence, 'group.latestSequence') + 1,
                epoch: requireInteger(group.epoch, 'group.epoch'),
                eventKind: 'owner_role_transition',
                priorOwnerUserId: authorityHead.ownerUserId,
                priorOwnerDeviceId: scope.deviceId,
                priorOwnerMembershipGeneration: owner.membershipGeneration,
                priorOwnerRoleEpoch: authorityHead.ownerRoleEpoch,
                successorUserId: normalizedSuccessorUserId,
                nextOwnerRoleEpoch: authorityHead.ownerRoleEpoch + 1,
                priorTransitionHash: authorityHead.transitionHash,
                nonce,
                issuedAt: issuedAt.toISOString(),
                expiresAt: turn.transition.expiresAt
            });
            const authenticatedData = canonicalBase64UrlJson(transition, OWNER_ROLE_TRANSITION_FIELDS);
            const sealed = await turn.seal({
                ...turn.transition.preparation.result, authenticatedData, ownerRoleTransition: transition
            });
            if (sealed.outcome === 'refused') return sealed;
            const transitionSignature = await worker.signDevicePayload({
                deviceId: scope.deviceId,
                payload: authenticatedData
            });
            const ownerRoleTransitionSignature = requireString(
                transitionSignature?.signature,
                'ownerRoleTransition.signature'
            );
            const plaintextJson = canonicalJson(transition, OWNER_ROLE_TRANSITION_FIELDS);
            const transitionHash = await sha256Base64Url(new TextEncoder().encode(plaintextJson));
            let encrypted;
            try {
                encrypted = await this._invokeRoomAuthorityNative(turn.operationId, worker, 'encryptApplicationEvent', {
                    deviceId: scope.deviceId,
                    roomId: normalizedRoomId,
                    mlsGroupId: transition.mlsGroupId,
                    plaintextJson,
                    aad: ownerRoleTransitionMlsAad(transition, transitionHash),
                    identityAuthority: requirePlainObject(
                        state.preparedContext?.identityAuthority,
                        'roomState.preparedContext.identityAuthority'
                    )
                });
            } catch (error) {
                if (error?.code !== MLS_SENDER_GENERATION_BUDGET_REACHED) throw error;
                await this._settleFailedRoomAuthorityTurn(turn.operationId, error);
                if (!['cancelled', 'expired', 'rejected'].includes(turn.transition?.state)) {
                    throw turn.error('E2EE_AUTHORITY_TRANSITION_UNRESOLVED');
                }
                const rotated = await this.rotateRoomConversationEpoch(normalizedRoomId, { observedEpoch: transition.epoch });
                if (rotated.outcome === 'refused') return rotated;
                return await this.transferPrivateRoomOwnership({ roomId: normalizedRoomId, successorUserId: normalizedSuccessorUserId });
            }
            turn.nativeInput = { ...turn.nativeInput, ownerRoleTransitionSignature, ownerRoleTransitionSignerCertificateChain };
            const data = await this._request('e2eeSendEncryptedRoomProtocolControlEvent', {
                ...this._base(scope),
                roomId: normalizedRoomId,
                mlsGroupId: transition.mlsGroupId,
                groupSequence: transition.groupSequence,
                epoch: transition.epoch,
                eventKind: transition.eventKind,
                visibleEventType: null,
                visibleTargetEventId: null,
                senderDeviceId: scope.deviceId,
                recipientDeviceId: null,
                clientEventId: nonce,
                mlsMessage: requireString(encrypted.mlsMessage, 'encrypted.mlsMessage'),
                authenticatedData,
                ownerRoleTransitionSignature,
                ownerRoleTransitionSignerCertificateChain
            }, RESPONSE_EVENTS.protocolControlEventStored);
            if (data.outcome === 'refused') return data;
            const event = requireEncryptedRoomProtocolControlEvent(
                requirePlainObject(data.event, 'owner transition stored event'),
                'owner transition stored event'
            );
            if (
                event.ownerRoleTransitionSignature !== ownerRoleTransitionSignature
                || JSON.stringify(event.ownerRoleTransitionSignerCertificateChain)
                    !== JSON.stringify(ownerRoleTransitionSignerCertificateChain)
            ) {
                throw createRoomMlsError('stored owner-role transition detached proof does not match local proof');
            }
            this._validateRoomAuthorityNative(turn);
            await this._adoptRoomAuthorityAcknowledgement(turn.operationId);
            return Object.freeze({
                roomId: normalizedRoomId,
                previousOwnerId: authorityHead.ownerUserId,
                newOwnerId: normalizedSuccessorUserId,
                ownerRoleEpoch: transition.nextOwnerRoleEpoch,
                transitionHash,
                event
            });

        }
    }

    _base(scope) {
        return Object.freeze({
            serverProfileId: requireString(scope.serverProfileId, 'scope.serverProfileId'),
            protocol: E2EE_PROTOCOL,
            ciphersuite: E2EE_CIPHERSUITE,
            mlsProtocolVersion: E2EE_MLS_PROTOCOL_VERSION
        });
    }

    async _invokeRoomAuthorityNative(operationId, worker, method, input) {
        const turn = this.#roomAuthorityTurns.get(operationId);
        if (!turn || turn.transition?.state !== 'sealed'
            || getMlsWorkerAuthorityIdentity(turn.lease.worker) !== getMlsWorkerAuthorityIdentity(worker)) {
            throw createRoomMlsError('room native mutation requires its sealed authority turn');
        }
        {
            const disposition = turn.assertCurrent();
            if (disposition) return disposition;
        }
        const target = turn.transition.preparedTarget;
        if (input.roomId !== turn.lease.roomId || (input.deviceId ?? input.creatorDeviceId) !== turn.lease.deviceId ||
            (input.mlsGroupId !== undefined && input.mlsGroupId !== target.mlsGroupId) ||
            (input.expectedEpoch !== undefined && input.expectedEpoch !== target.epoch) ||
            (input.authenticatedData !== undefined && input.authenticatedData !== target.authenticatedData) ||
            (input.aad?.clientEventId !== undefined && input.aad.clientEventId !== operationId) ||
            (input.externalJoinGroupInfo !== undefined && input.externalJoinGroupInfo !== target.externalJoinInfo?.groupInfo) ||
            (input.ratchetTree !== undefined && input.ratchetTree !== target.externalJoinInfo?.ratchetTree) ||
            (input.resyncLeafIndex !== undefined && input.resyncLeafIndex !== (target.resyncLeafIndex ?? null)) ||
            canonicalAuthorityJson(input.identityAuthority) !== canonicalAuthorityJson(normalizePreparedContext(target.preparedContext).identityAuthority)) {
            throw turn.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
        }
        if (turn.nativeInvocationCount !== 0 && method !== 'proposeRoomConversationMlsSelfRemove') {
            throw turn.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
        }
        const methods = {
            room_bootstrap: 'prepareRoomConversationMlsBootstrap',
            room_external_join: 'prepareRoomConversationMlsExternalJoin',
            room_pending_add: 'prepareRoomConversationMlsExternalJoin',
            room_identity_replace_join: 'prepareRoomConversationMlsExternalJoin',
            room_identity_replace_remove: 'prepareRoomConversationMlsRemovalCommit',
            room_member_remove: 'stageRoomConversationMlsDirectRemoveNoCache',
            room_device_remove: 'stageRoomConversationMlsDirectRemoveNoCache',
            room_self_update: 'stageRoomConversationMlsSelfUpdate',
            room_drain_remove: 'stageRoomConversationMlsDirectRemoveNoCache',
            room_self_remove: 'proposeRoomConversationMlsSelfRemove',
            room_protocol_control: 'encryptApplicationEvent',
            room_external_join_publish: 'publishRoomConversationMlsExternalJoinInfo'
        };
        if (methods[turn.transition.executionKind] !== method) throw turn.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
        turn.nativeInput = input;
        turn.nativeStarted = true;
        turn.nativeInvocationCount += 1;
        const request = turn.trackRequest(Promise.resolve().then(() => worker[method](input)).then(result => {
            turn.nativeResult = result;
            if (method === 'proposeRoomConversationMlsSelfRemove') {
                turn.nativeResults ??= [];
                turn.nativeResults.push(result);
            }
            turn.nativeDisposition = result.pendingStateId ? 'pending' : 'none';
            return result;
        }, error => {
            if (!isTrustedRootPinStaleOutcome(error)
                && (method !== 'encryptApplicationEvent' || error?.code !== MLS_SENDER_GENERATION_BUDGET_REACHED)) turn.nativeFailure = error;
            throw error;
        }));
        try {
            return await request;
        } catch (error) {
            if (isTrustedRootPinStaleOutcome(error)) {
                turn.nativeDisposition = 'discarded';
                await this._settleFailedRoomAuthorityTurn(operationId, error);
            }
            throw error;
        }
    }

    _recordRoomRequestDisposition(error, lease, event, nativeStarted, turn) {
        if (lease && this.socketGateway.isOwnedConnectionCancellation(error, lease.connectionLease)) {
            lease.actor.recordRequestCancellation(lease, error);
            return;
        }
        if (!lease) return;
        if (!isRoomCatchUpServerRefusal(error) || !this.socketGateway.isOwnedRequestRejection(error, lease.connectionLease, event)) return;
        markExpectedPrecondition(error);
        const terminal = turn?.lease === lease && isRoomAuthorityTerminalRefusalCode(error.code);
        if (!terminal && (nativeStarted || !isRoomAuthorityPrepareRefusalCode(error.code))) return;
        if (terminal) turn.terminalRefusal = error;
        const result = roomMlsStateRefused(isRoomMlsStateRefusalCode(error.code) ? error.code : 'E2EE_ROOM_AUTHORITY_RETIRED');
        lease.actor.recordRequestRefusal(lease, error, result);
    }

    async _requestAuthorityWire(event, data, lease, owner, retainResponse = null) {
        {
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
        }
        const request = this.socketGateway.request(event, data, {
            owner: this.source, connectionLease: lease.connectionLease
        });
        const admitted = Promise.resolve(request).catch(error => {
            const turn = this.#roomAuthorityTurns.get(data.operationId) ?? null;
            this._recordRoomRequestDisposition(error, lease, event, turn?.nativeStarted === true, turn);
            throw error;
        });
        const response = await (owner ? this._trackRoomOperationTask(owner, admitted) : admitted);
        if (retainResponse) {
            this.socketGateway.assertConnectionLease(lease.connectionLease, 'room authority response');
            retainResponse(normalizeResponseData(response, 'e2eeAuthorityTransition'));
        }
        const disposition = lease.actor.retirementDispositionFor(lease.tenure);
        if (disposition?.result) return disposition.result;
        {
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
        }
        return normalizeResponseData(response, 'e2eeAuthorityTransition');
    }

    async _acquireRoomAuthorityTurn({ roomId, operationId, intentKind, target, lease = null, owner = null }) {
        if (lease) {
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
        }
        lease = lease || this._createRoomOperationLease(roomId);
        const turn = new RoomAuthorityTurn({ manager: this, lease, owner, operationId, intentKind, target });
        if (this.#roomAuthorityTurns.has(operationId)) throw turn.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
        const concurrentDeviceRemoves = intentKind === 'room_device_remove' && owner
            ? [...this.#roomAuthorityTurns.values()].filter(prior => prior.lease.actor === lease.actor
                && prior.intentKind === intentKind && prior.owner && prior.owner !== owner
                && canonicalAuthorityJson(prior.target) === canonicalAuthorityJson(target)
                && this._isRoomOperationLeaseCurrent(prior.lease))
            : [];
        if (concurrentDeviceRemoves.length) {
            await Promise.all(concurrentDeviceRemoves.map(prior => prior.owner.rawSettlement));
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
        }
        for (const prior of this.#roomAuthorityTurns.values()) {
            if (prior.lease.actor === lease.actor && prior.intentKind === intentKind
                && (intentKind === 'room_enrollment'
                    || canonicalAuthorityJson(prior.target) === canonicalAuthorityJson(target))) {
                if (['committed', 'rejected', 'cancelled', 'expired'].includes(prior.transition?.state)
                    && this._isRoomOperationConnectionCurrent(prior.lease)) {
                    const disposition = await this._settleRetiredRoomAuthorityTurn(prior);
                    if (disposition?.outcome === 'refused') return disposition;
                    continue;
                }
                if (!this._isRoomOperationConnectionCurrent(prior.lease)) {
                    const reconciliation = prior.lease.actor.reconcileAuthorityTurns();
                    if (reconciliation.error) throw reconciliation.error;
                    return roomMlsStateRefused('E2EE_ROOM_AUTHORITY_RETIRED');
                }
                if (this._isRoomOperationLeaseCurrent(prior.lease)) {
                    if (prior.refusedTerminal()) {
                        await this._settleRetiredRoomAuthorityTurn(prior);
                        continue;
                    }
                    throw prior.failure ?? prior.error('E2EE_AUTHORITY_TRANSITION_UNRESOLVED');
                }
                await this._settleRetiredRoomAuthorityTurn(prior);
                {
                    const disposition = this._assertRoomOperationLease(lease);
                    if (disposition) return disposition;
                }
            }
        }
        this.#roomAuthorityTurns.set(operationId, turn);
        try {
            const acquired = await turn.acquire();
            if (acquired.outcome === 'refused') return acquired;
        } catch (error) {
            turn.failure = error;
            throw error;
        }
        if (turn.transition.state === 'committed'
            && ['room_enrollment_satisfied', 'room_device_remove_satisfied', 'room_drain_remove_satisfied'].includes(turn.transition.executionKind)) {
            turn.nativeDisposition = 'adopted';
            this.#roomAuthorityTurns.delete(operationId);
            return turn;
        }
        if (!['room_bootstrap', 'room_external_join', 'room_pending_add', 'room_identity_replace_join', 'room_enrollment_satisfied', 'room_device_remove_satisfied', 'room_drain_remove_satisfied'].includes(turn.transition.executionKind)) {
            const { scope, worker } = this._identity({ replacementScope: lease.replacementScope });
            const baseline = turn.transition.baseline;
            const local = await this._readLocalGroupState({
                worker, deviceId: scope.deviceId, roomId, mlsGroupId: baseline.roomMlsGroupId
            });
            {
                const disposition = turn.assertCurrent();
                if (disposition) return disposition;
            }
            if (!local?.hasGroupState || local.epoch > baseline.roomMlsEpoch) {
                throw turn.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
            }
            const throughEpoch = ROOM_LEAF_COMMIT_EXECUTION_KINDS.includes(turn.transition.executionKind) ? baseline.roomMlsEpoch : baseline.roomMlsEpoch - 1;
            if (local.epoch <= throughEpoch) {
                const commits = await this._walkRoomMailbox({ commitContext: 'room-state',
                    roomId, mlsGroupId: baseline.roomMlsGroupId, scope,
                    fromEpoch: local.epoch, throughEpoch, lease, operationOwner: owner
                });
                if (commits.outcome === 'refused') return commits;
                {
                    const disposition = turn.assertCurrent();
                    if (disposition) return disposition;
                }
            }
        }
        return turn;
    }

    async _request(event, data, expectedEvent, lease = null, operationOwner = null) {
        const stateRead = event === 'e2eeGetRoomConversationMlsState';
        if (stateRead && !lease?.connectionLease) {
            throw new TypeError('[MLSGroupManager] room MLS state read requires its admitted connection lease');
        }
        const preparation = roomAuthorityPreparation(event, data);
        let turn = this.#roomAuthorityTurns.get(data.clientEventId);
        const createsTurn = preparation !== null && !turn;
        if (createsTurn) {
            turn = await this._acquireRoomAuthorityTurn({
                roomId: data.roomId, operationId: data.clientEventId, ...preparation, lease, owner: operationOwner
            });
            if (turn.outcome === 'refused') return turn;
            lease = turn.lease;
        }
        if (turn) lease = turn.lease;
        if (turn) data = { ...data, ...turn.binding() };
        if (stateRead) this._assertRoomStateReadLease(lease);
        else if (lease) {
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
        }
        let responseReceived = false;
        try {
            const request = this.socketGateway.request(event, data, {
                owner: this.source,
                ...(lease?.connectionLease ? { connectionLease: lease.connectionLease } : {})
            });
            const responseTask = Promise.resolve(request).then(response => {
                responseReceived = true;
                if (lease?.connectionLease) {
                    this.socketGateway.assertConnectionLease(lease.connectionLease, 'original room mutation response');
                }
                const result = normalizeResponseData(response, expectedEvent);
                if (stateRead) {
                    const page = normalizeRoomStatePage(result, data.roomId, data.requesterDeviceId, data.rosterPageOffset);
                    if (page.serverProfileId !== data.serverProfileId) {
                        throw new Error('[MLSGroupManager] state serverProfileId does not match request');
                    }
                    return roomMlsStateAvailable(page);
                }
                if (turn) {
                    const transition = assertAuthorityTransitionResponse(result.authorityTransition);
                    if (preparation) {
                        if (transition.state !== 'prepared') throw turn.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
                        const target = transition.preparation.result;
                        const supplied = Object.fromEntries(Object.keys(target).map(field => [field, result[field]]));
                        if (canonicalAuthorityJson(supplied) !== canonicalAuthorityJson(target)) {
                            throw turn.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
                        }
                    } else if (transition.state !== 'committed' ||
                        canonicalAuthorityJson(transition.preparedTarget) !== canonicalAuthorityJson(turn.transition.preparedTarget)) {
                        throw turn.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
                    }
                    turn.acceptResponse(transition);
                }
                return result;
            });
            const result = await (turn ? turn.trackRequest(responseTask) : responseTask);
            if (turn && !preparation) return result;
            if (lease) {
                const disposition = this._assertRoomOperationLease(lease);
                if (disposition) return disposition;
            }
            if (preparation) {
                const sealed = await turn.seal();
                if (sealed.outcome === 'refused') return sealed;
            }
            return result;
        } catch (error) {
            if (preparation && isRoomAuthorityPrepareRefusalCode(error?.code) &&
                this.socketGateway.isOwnedRequestRejection(error, lease.connectionLease, event)) {
                const refusal = assertRoomAuthorityPrepareRefusal(error.details);
                if (refusal.code !== error.code) throw turn.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
                this._recordRoomRequestDisposition(error, lease, event, false, turn);
                if (createsTurn) return await this._settleOwnedRoomAuthorityPrepareRejection(turn, error, event);
                throw error;
            }
            this._recordRoomRequestDisposition(error, lease, event, turn?.nativeStarted === true, turn ?? null);
            if (stateRead && isRoomMlsStateRefusalCode(error?.code) &&
                this.socketGateway.isOwnedRequestRejection(error, lease.connectionLease, event)) {
                return roomMlsStateRefused(error.code);
            }
            if (turn && !turn.nativeStarted) turn.failure = error;
            if (!turn?.nativeStarted || preparation || responseReceived) throw error;
            if (turn.serverRefusedTerminal()) throw error;
            try {
                const preparedTarget = turn.transition.preparedTarget;
                const disposition = await this._settleOriginalRoomAuthorityTurn(turn);
                if (disposition?.outcome === 'pending') throw error;
                if (turn.transition.state !== 'committed' ||
                    canonicalAuthorityJson(turn.transition.preparedTarget) !== canonicalAuthorityJson(preparedTarget)) {
                    throw turn.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
                }
                const accepted = turn.transition.acceptedReceipt;
                const metadata = {
                    serverProfileId: accepted.serverProfileId, roomId: accepted.roomId,
                    mlsGroupId: turn.transition.preparedTarget.mlsGroupId,
                    authorityTransition: turn.transition, roomIncarnationId: turn.transition.roomIncarnationId,
                    serverAuthorityRevision: turn.transition.serverAuthorityRevision,
                    expectedTransitionRevision: turn.transition.transitionRevision
                };
                if (turn.intentKind === 'room_external_join_publish') return {
                    ...metadata, externalJoinInfo: accepted.result.externalJoinInfo, publication: accepted.result.publication
                };
                return { ...metadata, ...accepted.result, ...accepted.result.selfRemove };
            } catch (statusError) {
                if (['rejected', 'cancelled', 'expired'].includes(turn.transition?.state)) throw error;
                if (this.socketGateway.isOwnedConnectionCancellation(error, turn.lease.connectionLease) &&
                    this.socketGateway.isOwnedConnectionCancellation(statusError, turn.lease.connectionLease)) {
                    throw error;
                }
                const unresolved = new AggregateError([error, statusError], '[MLSGroupManager] room authority outcome unresolved');
                unresolved.code = 'E2EE_AUTHORITY_TRANSITION_UNRESOLVED';
                throw unresolved;
            }
        }
    }

    _recordError(error) {
        this._diagnostics = Object.freeze({
            ...this._diagnostics,
            lastError: {
                name: error?.name || 'Error',
                message: error?.message || String(error),
                code: error?.code || null
            }
        });
    }

    _handleDeviceIdentityReady() {
        const readyScope = this.getDeviceIdentityManager().getReadyScope();
        const scopeKey = JSON.stringify([readyScope.serverProfileId, readyScope.profileStorageId, readyScope.deviceId]);
        const retained = scopeKey === this._identityReadyScopeKey;
        const pendingDrains = [...this.#retainedRoomDrains.values()].filter(drain => drain.task === null).map(drain => drain.state.request);
        if (!retained) {
            this.#identityReadySessionSettlement = this._clearRoomSession('reset').catch(error => {
                if (failuresBeyondWorkerLoss(error).length === 0) {
                    this.logger.client.debug?.('[MLSGroupManager] identity-ready session work ended with a crashed worker', { code: error.code ?? null });
                    return Object.freeze({ outcome: 'retired' });
                }
                this._recordError(error);
                this.logger.client[workerLossLogLevel(error)]('[MLSGroupManager] identity-ready session retirement failed', {
                    error: error.message,
                    code: error.code
                });
                return Object.freeze({ outcome: 'retirement-failed', error });
            });
        }
        this._identityReadyScopeKey = scopeKey;
        for (const room of pendingDrains) this.drainRetainedRoomMailbox(room);
        this._postRoomLeafRemovalDemand();
        if (!retained) this.roomResetListener.RoomSessionResetStarted(Object.freeze({ settled: this.#identityReadySessionSettlement }));
        if (!retained) this.#identityReadyRoomSessionReset = Object.freeze({ settlement: this.#identityReadySessionSettlement });
        this._updateDiagnostics({
            identityReadyRepairResult: Object.freeze({
                status: retained ? 'retained' : 'deferred',
                reason: 'device-identity-ready',
                deviceId: readyScope.deviceId,
                recordedAt: new Date().toISOString()
            })
        });
        this.logger.client.debug?.(retained
            ? '[MLSGroupManager] device identity ready for the unchanged device scope; room actors kept'
            : '[MLSGroupManager] device identity ready; cleared cached room MLS state for foreground repair', {
            deviceId: readyScope.deviceId
        });
        return this.#identityReadySessionSettlement;
    }

    identityReadyRoomSessionReset() { return this.#identityReadyRoomSessionReset; }

    _updateDiagnostics(patch = {}) {
        this._diagnostics = Object.freeze({
            ...this._diagnostics,
            groupCount: this._groupsByRoomId.size,
            ...patch
        });
    }

    _cacheGroup(group, lease = null) {
        if (!group) {
            return null;
        }
        const cacheLease = lease || this._createRoomOperationLease(group.roomId);
        {
            const disposition = this._assertRoomOperationLease(cacheLease);
            if (disposition) return disposition;
        }
        this._groupsByRoomId.set(group.roomId, group);
        this._groupLeasesByRoomId.set(group.roomId, cacheLease);
        this._updateDiagnostics();
        return group;
    }

    async _resetRoomDeviceMlsState({ worker, scope, roomId, mlsGroupId, reason, lease = null, operationOwner = null }) {
        const assertLease = () => lease ? this._assertRoomOperationLease(lease) : null;
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        await this._detachRoomConversationMlsState({ worker, deviceId: scope.deviceId, roomId, reason });
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        await this.clearRoomState(roomId);
        this._updateDiagnostics({
            lastRoomDeviceMlsReset: Object.freeze({
                roomId,
                mlsGroupId,
                deviceId: scope.deviceId,
                reason,
                resetAt: new Date().toISOString()
            })
        });
    }

    async _detachRoomConversationMlsState({ worker, deviceId, roomId, reason }) {
        const drain = this.#retainedRoomDrains.get(roomId);
        if (!mayDetach(drain?.state ?? null)) throw Object.assign(new Error('Earlier messages are still downloading. Try again.'), { code: RETAINED_ROOM_HISTORY_PENDING_CODE });
        const result = await worker.detachRoomConversationMlsState({ deviceId, roomId });
        requireExactObject(result, ['deviceId', 'roomId', 'detachedGroupCount', 'detachedStateIds', 'detachedMlsGroupIds', 'danglingMlsGroupIds'], 'detachRoomConversationMlsState');
        this._updateDiagnostics({
            roomMlsStateDetachCount: this._diagnostics.roomMlsStateDetachCount + 1,
            lastRoomMlsStateDetach: Object.freeze({ roomId, deviceId, reason, detachedGroupCount: result.detachedGroupCount, detachedStateIds: result.detachedStateIds, detachedAt: new Date().toISOString() })
        });
        this.logger.client.debug?.('[MLSGroupManager] detached room MLS state', { roomId, deviceId, reason, detachedGroupCount: result.detachedGroupCount });
        return result;
    }

    async _listOwnRoomMlsPendingStates({ worker, scope, roomId, mlsGroupId, lease }) {
        const pendingList = await worker.listPendingRoomConversationMlsStates({ deviceId: scope.deviceId, roomId, mlsGroupId });
        const disposition = this._assertRoomOperationLease(lease);
        if (disposition) return disposition;
        requireExactObject(pendingList, ['deviceId', 'roomId', 'mlsGroupId', 'pendingStates'], 'pendingList');
        if (requireString(pendingList.deviceId, 'pendingList.deviceId') !== scope.deviceId
            || requireString(pendingList.roomId, 'pendingList.roomId') !== roomId
            || requireString(pendingList.mlsGroupId, 'pendingList.mlsGroupId') !== mlsGroupId) {
            throw createRoomMlsError('room MLS pending list scope does not match');
        }
        return requireArray(pendingList.pendingStates, 'pendingList.pendingStates').map(pending => {
            requireExactObject(pending, ['pendingStateId', 'operation', 'deviceId', 'roomId', 'mlsGroupId',
                'expectedEpoch', 'nextEpoch', 'authenticatedData', 'commitHash'], 'pendingState');
            for (const field of ['pendingStateId', 'operation', 'deviceId', 'roomId', 'mlsGroupId', 'authenticatedData', 'commitHash']) {
                requireString(pending[field], `pendingState.${field}`);
            }
            requireWireInteger(pending.expectedEpoch, 'pendingState.expectedEpoch');
            requireWireInteger(pending.nextEpoch, 'pendingState.nextEpoch');
            const aad = decodeAuthenticatedDataJson(pending.authenticatedData, 'pendingState.authenticatedData');
            if (pending.deviceId !== scope.deviceId || pending.roomId !== roomId || pending.mlsGroupId !== mlsGroupId
                || pending.nextEpoch !== pending.expectedEpoch + 1 || aad.senderDeviceId !== scope.deviceId
                || aad.serverProfileId !== scope.serverProfileId || aad.roomId !== roomId
                || aad.mlsGroupId !== mlsGroupId || aad.epoch !== pending.expectedEpoch) {
                throw createRoomMlsError('room MLS pending state binding does not match');
            }
            return { ...pending, clientEventId: requireString(aad.clientEventId, 'pendingState.clientEventId') };
        });
    }

    async _finalizeOwnAcceptedRoomCommitExclusive({ commit, scope, worker, lease, operationOwner, commitContext }) {
        const liveTurn = this.#roomAuthorityTurns.get(commit.clientEventId);
        if (liveTurn) throw liveTurn.error('E2EE_AUTHORITY_TRANSITION_UNRESOLVED');
        const pendingStates = await this._listOwnRoomMlsPendingStates({ worker, scope,
            roomId: commit.roomId, mlsGroupId: commit.mlsGroupId, lease });
        if (pendingStates.outcome === 'refused') return pendingStates;
        if (pendingStates.length === 0) {
            throw createLocalRoomMlsStateLostError({ roomId: commit.roomId, mlsGroupId: commit.mlsGroupId,
                reason: `self-authored-commit-local-epoch-${commit.epoch}-commit-epoch-${commit.epoch}` });
        }
        const commitHash = await sha256Base64Url(base64UrlDecode(commit.mlsMessage, 'commit.mlsMessage'));
        const disposition = this._assertRoomOperationLease(lease);
        if (disposition) return disposition;
        const matches = pendingStates.filter(pending => pending.expectedEpoch === commit.epoch
            && pending.clientEventId === commit.clientEventId && pending.authenticatedData === commit.authenticatedData
            && pending.commitHash === commitHash);
        if (matches.length !== 1) {
            throw Object.assign(createRoomMlsError('room MLS pending commit conflicts with the accepted commit'), {
                code: 'E2EE_AUTHORITY_TRANSITION_CONFLICT'
            });
        }
        const result = commitContext === 'event-replay'
            ? roomMlsStateAvailable({ group: { mlsGroupId: commit.mlsGroupId, epoch: null }, preparedContext: commit.replayPreparedContext, genesisCreatorDevice: null })
            : await this.getRoomConversationMlsState(commit.roomId, { scope, worker, lease, owner: operationOwner });
        if (result.outcome === 'refused') return result;
        const state = result.value;
        if (!state.group || state.group.mlsGroupId !== commit.mlsGroupId) {
            throw Object.assign(createRoomMlsError('room MLS accepted commit group conflicts with authority'), {
                code: 'E2EE_AUTHORITY_TRANSITION_CONFLICT'
            });
        }
        const currentTurn = this.#roomAuthorityTurns.get(commit.clientEventId);
        if (currentTurn) throw currentTurn.error('E2EE_AUTHORITY_TRANSITION_UNRESOLVED');
        const acceptedEpoch = commit.epoch + 1;
        const finalized = await this._finalizeRoomMlsPendingStateAndRecordEpochExclusive({ worker,
            finalize: { pendingStateId: matches[0].pendingStateId, deviceId: scope.deviceId,
                roomId: commit.roomId, mlsGroupId: commit.mlsGroupId, acceptedEpoch },
            identityAuthority: requirePlainObject(state.preparedContext.identityAuthority, 'pendingRecovery.identityAuthority'),
            assertCurrent: () => this._assertRoomOperationLease(lease), commitContext });
        if (finalized?.outcome === 'refused') return finalized;
        const local = await this._readLocalGroupState({ worker, deviceId: scope.deviceId,
            roomId: commit.roomId, mlsGroupId: commit.mlsGroupId });
        const afterRead = this._assertRoomOperationLease(lease);
        if (afterRead) return afterRead;
        if (!local?.hasGroupState || local.epoch !== acceptedEpoch) {
            throw createRoomMlsError('room MLS pending finalize did not adopt the accepted epoch');
        }
        if (commitContext === 'room-state') {
            const completed = await this._completeAppliedRoomEpochVerificationExclusive({ worker, scope, state, lease, appliedEpoch: acceptedEpoch });
            if (completed?.outcome === 'refused') return completed;
        }
        return Object.freeze({ roomId: commit.roomId, mlsGroupId: commit.mlsGroupId,
            applied: true, epoch: acceptedEpoch, reason: 'local-sender-orphan-finalized' });
    }

    async _reconcileOrphanRoomMlsPendingStates({ worker, scope, state, lease, operationOwner }) {
        const roomId = state.roomId;
        const mlsGroupId = state.group.mlsGroupId;
        const pendingStates = await this._listOwnRoomMlsPendingStates({ worker, scope, roomId, mlsGroupId, lease });
        if (pendingStates.outcome === 'refused') return pendingStates;
        if (pendingStates.length === 0) return null;
        const candidates = [];
        const disposable = [];
        let unresolved = false;
        for (const pending of pendingStates) {
            if (this.#roomAuthorityTurns.has(pending.clientEventId)) {
                unresolved = true;
                continue;
            }
            const transition = await this._requestAuthorityWire('e2eeGetAuthorityTransition', {
                serverProfileId: scope.serverProfileId, requesterDeviceId: scope.deviceId,
                operationId: pending.clientEventId
            }, lease, operationOwner);
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
            if (transition.outcome === 'refused') return transition;
            if (transition.serverProfileId !== scope.serverProfileId || transition.operationId !== pending.clientEventId) {
                throw Object.assign(createRoomMlsError('room MLS pending outcome scope does not match'), {
                    code: 'E2EE_AUTHORITY_TRANSITION_CONFLICT'
                });
            }
            if (['cancelled', 'rejected', 'expired'].includes(transition.state)) {
                disposable.push(pending);
            } else if (transition.state === 'committed') {
                const commit = normalizeRoomMlsCommitEvent(transition.acceptedReceipt.result.event);
                const commitHash = await sha256Base64Url(base64UrlDecode(commit.mlsMessage, 'acceptedCommit.mlsMessage'));
                const afterHash = this._assertRoomOperationLease(lease);
                if (afterHash) return afterHash;
                if (commit.serverProfileId !== scope.serverProfileId || commit.senderDeviceId !== scope.deviceId || commit.roomId !== roomId || commit.mlsGroupId !== mlsGroupId
                    || commit.epoch !== pending.expectedEpoch || commit.clientEventId !== pending.clientEventId
                    || commit.authenticatedData !== pending.authenticatedData || commitHash !== pending.commitHash
                    || pending.nextEpoch < state.requesterMembership.addedEpoch || pending.nextEpoch > state.group.epoch) {
                    throw Object.assign(createRoomMlsError('room MLS pending receipt conflicts with its snapshot'), {
                        code: 'E2EE_AUTHORITY_TRANSITION_CONFLICT'
                    });
                }
                candidates.push(pending);
            } else {
                unresolved = true;
            }
        }
        if (candidates.length > 1) {
            throw Object.assign(createRoomMlsError('room MLS pending recovery has multiple accepted snapshots'), {
                code: 'E2EE_AUTHORITY_TRANSITION_CONFLICT'
            });
        }
        for (const pending of disposable) {
            await worker.discardRoomConversationMlsPendingState({ pendingStateId: pending.pendingStateId,
                deviceId: scope.deviceId, roomId });
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
        }
        if (candidates.length === 0) {
            if (unresolved) throw createRoomMlsError('room MLS pending commit outcome is unresolved');
            return null;
        }
        const pending = candidates[0];
        const finalized = await this._withRoomMlsAdvanceLock(roomId, async () => {
            const beforeRead = this._assertRoomOperationLease(lease);
            if (beforeRead) return beforeRead;
            const local = await this._readLocalGroupState({ worker, deviceId: scope.deviceId, roomId, mlsGroupId });
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
            if (local?.hasGroupState) {
                throw Object.assign(createRoomMlsError('room MLS local state appeared before orphan adoption'), {
                    code: 'E2EE_AUTHORITY_TRANSITION_CONFLICT'
                });
            }
            if (this.#roomAuthorityTurns.has(pending.clientEventId)) {
                throw this.#roomAuthorityTurns.get(pending.clientEventId).error('E2EE_AUTHORITY_TRANSITION_UNRESOLVED');
            }
            return await this._finalizeRoomMlsPendingStateAndRecordEpochExclusive({ worker,
                finalize: { pendingStateId: pending.pendingStateId, deviceId: scope.deviceId,
                    roomId, mlsGroupId, acceptedEpoch: pending.nextEpoch },
                identityAuthority: requirePlainObject(state.preparedContext.identityAuthority, 'pendingRecovery.identityAuthority'),
                assertCurrent: () => this._assertRoomOperationLease(lease) });
        });
        if (finalized?.outcome === 'refused') return finalized;
        if (pending.nextEpoch < state.group.epoch) {
            const walk = await this._walkRoomMailbox({ commitContext: 'room-state', roomId, mlsGroupId, scope, fromEpoch: pending.nextEpoch,
                throughEpoch: state.group.epoch - 1, lease, operationOwner });
            if (walk.outcome === 'refused') return walk;
            if (walk.localDeviceMember === false) return roomMlsStateRefused(CONVERSATION_ACCESS_DENIED_CODE);
        }
        const current = await this.getRoomConversationMlsState(roomId, { scope, worker, lease, owner: operationOwner });
        if (current.outcome === 'refused') return current;
        const local = await this._readLocalGroupState({ worker, deviceId: scope.deviceId, roomId, mlsGroupId });
        const afterRead = this._assertRoomOperationLease(lease);
        if (afterRead) return afterRead;
        if (!current.value.group || current.value.group.mlsGroupId !== mlsGroupId
            || !local?.hasGroupState || local.epoch < state.group.epoch) {
            throw createRoomMlsError('room MLS catch-up stopped before the observed epoch');
        }
        if (local.epoch < current.value.group.epoch) {
            throw Object.assign(createRoomMlsError('Room authority advanced during room open'), {
                code: 'E2EE_ROOM_STATE_PAGE_CHANGED'
            });
        }
        return Object.freeze({ outcome: 'recovered' });
    }

    async _finalizeMatchingPendingRoomConversationMlsState({
        worker,
        scope,
        state,
        reason,
        verifyLocalState = null,
        operationOwner = null,
        lease: providedLease = null
    }) {
        if (typeof worker.listPendingRoomConversationMlsStates !== 'function') {
            return null;
        }
        const group = normalizeGroup(state.group);
        const lease = operationOwner?.lease ?? providedLease ?? this._createRoomOperationLease(state.roomId);
        if (lease) {
            {
                const disposition = this._assertRoomOperationLease(lease);
                if (disposition) return disposition;
            }
        }
        const pendingList = await worker.listPendingRoomConversationMlsStates({
            deviceId: scope.deviceId,
            roomId: state.roomId,
            mlsGroupId: group.mlsGroupId
        });
        if (lease) {
            {
                const disposition = this._assertRoomOperationLease(lease);
                if (disposition) return disposition;
            }
        }
        requireExactObject(pendingList, [
            'deviceId',
            'roomId',
            'mlsGroupId',
            'pendingStates'
        ], 'listPendingRoomConversationMlsStates result');
        if (!state.latestCommit) {
            return null;
        }
        const latestCommit = normalizeRoomMlsCommitEvent(state.latestCommit);
        const latestCommitHash = await sha256Base64Url(base64UrlDecode(latestCommit.mlsMessage, 'latestCommit.mlsMessage'));
        if (lease) {
            {
                const disposition = this._assertRoomOperationLease(lease);
                if (disposition) return disposition;
            }
        }
        if (requireString(pendingList.deviceId, 'pendingList.deviceId') !== scope.deviceId) {
            throw new Error('[MLSGroupManager] pending-state recovery deviceId does not match local device');
        }
        if (requireString(pendingList.roomId, 'pendingList.roomId') !== state.roomId) {
            throw new Error('[MLSGroupManager] pending-state recovery roomId does not match state');
        }
        if (requireString(pendingList.mlsGroupId, 'pendingList.mlsGroupId') !== group.mlsGroupId) {
            throw new Error('[MLSGroupManager] pending-state recovery mlsGroupId does not match state');
        }
        if (!Array.isArray(pendingList.pendingStates)) {
            throw new Error('[MLSGroupManager] pending-state recovery pendingStates must be an array');
        }
        const matching = [];
        const sameRoomGroupEpochPending = [];
        pendingList.pendingStates.forEach((pending, index) => {
            requireExactObject(pending, [
                'pendingStateId',
                'operation',
                'deviceId',
                'roomId',
                'mlsGroupId',
                'expectedEpoch',
                'nextEpoch',
                'authenticatedData',
                'commitHash'
            ], `pendingStates[${index}]`);
            const sameRoomGroupEpoch = (
                requireString(pending.deviceId, `pendingStates[${index}].deviceId`) === scope.deviceId &&
                requireString(pending.roomId, `pendingStates[${index}].roomId`) === state.roomId &&
                requireString(pending.mlsGroupId, `pendingStates[${index}].mlsGroupId`) === group.mlsGroupId &&
                requireInteger(pending.expectedEpoch, `pendingStates[${index}].expectedEpoch`) === latestCommit.epoch &&
                requireInteger(pending.nextEpoch, `pendingStates[${index}].nextEpoch`) === group.epoch
            );
            if (!sameRoomGroupEpoch) {
                return;
            }
            sameRoomGroupEpochPending.push(pending);
            if (
                requireString(pending.authenticatedData, `pendingStates[${index}].authenticatedData`) === latestCommit.authenticatedData &&
                requireString(pending.commitHash, `pendingStates[${index}].commitHash`) === latestCommitHash
            ) {
                matching.push(pending);
            }
        });
        if (matching.length === 0) {
            if (sameRoomGroupEpochPending.length > 0) {
                await this._resetRoomDeviceMlsState({
                    worker,
                    scope,
                    lease,
                    operationOwner,
                    roomId: state.roomId,
                    mlsGroupId: group.mlsGroupId,
                    reason: 'pending-summary-server-commit-mismatch'
                });
                throw createRoomMlsResetRequiredError({
                    roomId: state.roomId,
                    mlsGroupId: group.mlsGroupId,
                    reason: 'pending-summary-server-commit-mismatch'
                });
            }
            return null;
        }
        if (matching.length !== 1) {
            throw new Error('[MLSGroupManager] pending-state recovery found multiple matching pending MLS states');
        }
        const pending = matching[0];
        if (lease) {
            {
                const disposition = this._assertRoomOperationLease(lease);
                if (disposition) return disposition;
            }
        }
        await this._finalizeRoomMlsPendingStateAndRecordEpoch({
            worker,
            finalize: {
                pendingStateId: requireString(pending.pendingStateId, 'matchingPending.pendingStateId'),
                deviceId: scope.deviceId,
                roomId: state.roomId,
                mlsGroupId: group.mlsGroupId,
                acceptedEpoch: group.epoch
            },
            identityAuthority: requirePlainObject(state.preparedContext?.identityAuthority, 'pendingRecovery.identityAuthority'),
            assertCurrent: () => lease ? this._assertRoomOperationLease(lease) : null
        });
        if (lease) {
            {
                const disposition = this._assertRoomOperationLease(lease);
                if (disposition) return disposition;
            }
        }
        const hasState = await this._readLocalGroupState({
            worker,
            deviceId: scope.deviceId,
            roomId: state.roomId,
            mlsGroupId: group.mlsGroupId
        });
        if (lease) {
            {
                const disposition = this._assertRoomOperationLease(lease);
                if (disposition) return disposition;
            }
        }
        if (hasState?.hasGroupState !== true || requireInteger(hasState.epoch, 'recovered.hasGroupState.epoch') !== group.epoch) {
            throw new Error('[MLSGroupManager] pending-state recovery finalized but local room MLS state is still unavailable');
        }
        const completeRecovery = (currentGroup) => {
            if (lease) {
                {
                    const disposition = this._assertRoomOperationLease(lease);
                    if (disposition) return disposition;
                }
            }
            this.logger.client.debug?.('[MLSGroupManager] Recovered room MLS local state from pending state after committed membership', {
                roomId: state.roomId,
                mlsGroupId: currentGroup.mlsGroupId,
                operation: requireString(pending.operation, 'matchingPending.operation'),
                reason
            });
            return this._cacheGroup(currentGroup, lease);
        };
        if (typeof verifyLocalState === 'function') {
            await verifyLocalState(hasState);
            return completeRecovery(group);
        }
        return await this._withRoomMlsAdvanceLock(state.roomId, async () => {
            const currentState = await this._verifyLocalMlsRsGroupEpochExclusive({
                worker, scope, state, lease, operationOwner
            });
            return completeRecovery(currentState.group);
        });
    }

    _storeLocalRoomMlsDeviceNoticeRecord(record) {
        const metadataKey = localDeviceNoticeMetadataKey(record);
        const clientEventKey = localDeviceNoticeClientEventKey(record);
        const comparable = localDeviceNoticeComparableRecord(record);
        const existingByMetadata = this._deviceNoticeCache.getByMetadataKey(metadataKey);
        if (existingByMetadata && localDeviceNoticeComparableRecord(existingByMetadata) !== comparable) {
            throw new Error('[MLSGroupManager] local device notice cache metadata collision');
        }
        const existingByClientEvent = this._deviceNoticeCache.getByClientEventKey(clientEventKey);
        if (existingByClientEvent && localDeviceNoticeComparableRecord(existingByClientEvent) !== comparable) {
            throw new Error('[MLSGroupManager] local device notice cache metadata/AAD mismatch');
        }
        const existingEventId = record.eventId === null ? null : this._deviceNoticeCache.getByEventId(String(record.eventId));
        if (existingEventId && localDeviceNoticeComparableRecord(existingEventId) !== comparable) {
            throw new Error('[MLSGroupManager] local device notice cache event id collision');
        }
        const merged = Object.freeze({
            ...(existingByMetadata || record),
            eventId: existingByMetadata?.eventId ?? record.eventId
        });
        this._deviceNoticeCache.setByMetadataKey(metadataKey, merged);
        this._deviceNoticeCache.setByClientEventKey(clientEventKey, merged);
        if (merged.eventId !== null) {
            this._deviceNoticeCache.setByEventId(String(merged.eventId), merged);
        }
        this._updateDiagnostics({
            localDeviceNoticeCacheCount: this._deviceNoticeCache.metadataSize(),
            lastLocalDeviceNoticeCache: Object.freeze({
                roomId: merged.roomId,
                mlsGroupId: merged.mlsGroupId,
                eventId: merged.eventId === null ? null : String(merged.eventId),
                clientEventId: merged.clientEventId,
                groupSequence: merged.groupSequence,
                epoch: merged.epoch,
                reason: merged.plaintext.reason
            }),
            lastError: null
        });
        return merged;
    }

    getLocalRoomMlsDeviceNoticePlaintextForEvent(event) {
        const normalized = normalizeLocalRoomMlsDeviceNoticeEvent(event, 'local device notice lookup event');
        if (normalized.eventKind !== ROOM_MLS_KEY_CHANGE_NOTICE_EVENT_KIND || normalized.visibleEventType !== null) {
            throw new Error('[MLSGroupManager] local device notice lookup requires canonical device_notice event metadata');
        }
        const metadataKey = localDeviceNoticeMetadataKey(normalized);
        const clientEventKey = localDeviceNoticeClientEventKey(normalized);
        const recordByEventId = this._deviceNoticeCache.getByEventId(String(normalized.eventId));
        const recordByMetadata = this._deviceNoticeCache.getByMetadataKey(metadataKey);
        const recordByClientEvent = this._deviceNoticeCache.getByClientEventKey(clientEventKey);
        const record = recordByEventId || recordByMetadata || null;  
        if (!record) {
            if (recordByClientEvent) {
                throw new Error('[MLSGroupManager] local device notice cache metadata/AAD mismatch');
            }
            this._updateDiagnostics({
                localDeviceNoticeCacheMissCount: this._diagnostics.localDeviceNoticeCacheMissCount + 1,
                lastLocalDeviceNoticeCache: Object.freeze({
                    roomId: normalized.roomId,
                    mlsGroupId: normalized.mlsGroupId,
                    eventId: String(normalized.eventId),
                    clientEventId: normalized.clientEventId,
                    groupSequence: normalized.groupSequence,
                    epoch: normalized.epoch,
                    reason: 'cache-miss'
                })
            });
            return null;
        }
        if (recordByClientEvent && localDeviceNoticeComparableRecord(recordByClientEvent) !== localDeviceNoticeComparableRecord(record)) {
            throw new Error('[MLSGroupManager] local device notice cache clientEventId collision');
        }
        for (const field of [
            'serverProfileId',
            'roomId',
            'mlsGroupId',
            'groupSequence',
            'epoch',
            'eventKind',
            'senderUserId',
            'senderDeviceId',
            'clientEventId',
            'authenticatedData'
        ]) {
            if (record[field] !== normalized[field]) {
                throw new Error(`[MLSGroupManager] local device notice cached ${field} does not match event`);
            }
        }
        if (record.eventId !== null && record.eventId !== normalized.eventId) {
            throw new Error('[MLSGroupManager] local device notice cached eventId does not match event');
        }
        if (record.eventId === null) {
            this._storeLocalRoomMlsDeviceNoticeRecord(Object.freeze({
                ...record,
                eventId: normalized.eventId
            }));
        }
        this._updateDiagnostics({
            localDeviceNoticeCacheHitCount: this._diagnostics.localDeviceNoticeCacheHitCount + 1,
            lastLocalDeviceNoticeCache: Object.freeze({
                roomId: normalized.roomId,
                mlsGroupId: normalized.mlsGroupId,
                eventId: String(normalized.eventId),
                clientEventId: normalized.clientEventId,
                groupSequence: normalized.groupSequence,
                epoch: normalized.epoch,
                reason: record.plaintext.reason
            }),
            lastError: null
        });
        return record.plaintext;
    }

    async _readLocalGroupState({ worker, deviceId, roomId, mlsGroupId }) {
        try {
            // The payload carries no roomId (the worker contract keys local
            // state by mlsGroupId), so the routing hint rides options: a
            // claimed room's local-state read must hit the worker that owns
            // its resident group state.
            return await worker.hasGroupState({ deviceId, mlsGroupId }, { roomId });
        } catch (error) {
            if (!isLocalRoomMlsStateLostError(error)) {
                throw error;
            }
            this._recordError(error);
            throw createLocalRoomMlsStateLostError({ roomId, mlsGroupId, reason: 'local-state-read-failed' });
        }
    }

    async _compareLocalGroupContext({ worker, deviceId, roomId, mlsGroupId, groupInfo }) {
        try {
            const result = await worker.compareRoomConversationMlsGroupContext({ deviceId, mlsGroupId, groupInfo }, { roomId });
            return normalizeLocalGroupContextComparison(result, 'compareRoomConversationMlsGroupContext');
        } catch (error) {
            if (!isLocalRoomMlsStateLostError(error)) throw error;
            this._recordError(error);
            throw createLocalRoomMlsStateLostError({ roomId, mlsGroupId, reason: 'local-state-read-failed' });
        }
    }

    _verifyActiveMembersAgainstIdentityAuthority(state) {
        return verifyActiveMembersAgainstIdentityAuthority(state);
    }

    async _verifyRoomAdmissionAuthorizationEvidence({
        worker,
        evidence,
        identityAuthority,
        expectedRoomId,
        expectedMlsGroupId,
        expectedAuthorizationId,
        expectedTargetUserId,
        expectedTargetMembershipGeneration = null,
        expectedAuthorizationHash = null,
        expectedOwnerAuthorityGroup,
        genesisCreatorDevice = null,
        operation = null
    }) {
        const assertLease = () => operation ? this._assertRoomOperationLease(operation.lease) : null;
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        const {
            verificationContext,
            expectedRootPublicKey
        } = await this._roomAdmissionAuthorizationVerificationContext({
            worker,
            operation,
            roomId: expectedRoomId,
            group: expectedOwnerAuthorityGroup,
            identityAuthority,
            evidence,
            genesisCreatorDevice
        });
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        const verified = await verifyRoomAdmissionAuthorizationEvidence({
            worker,
            evidence,
            identityAuthority,
            ownerAuthorityAnchor: verificationContext.ownerAuthorityAnchor,
            expectedOwnerAuthorityHead: verificationContext.expectedOwnerAuthorityHead,
            expectedRootPublicKey,
            expectedRoomId,
            expectedMlsGroupId,
            expectedAuthorizationId,
            expectedTargetUserId,
            expectedTargetMembershipGeneration,
            expectedAuthorizationHash,
            revokedDeviceIds: verificationContext.revokedDeviceIds,
        });
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        return Object.freeze({ verified, verificationContext });
    }

    async _assertLocalMlsRsGroupCurrent({ worker, scope, state, local = null, lease = null, operationOwner = null }) {
        const assertLease = () => lease ? this._assertRoomOperationLease(lease) : null;
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        if (!state.group || !state.preparedContext?.identityAuthority) {
            throw createRoomMlsError('local mls-rs epoch verification requires current group and identity authority');
        }
        this._verifyActiveMembersAgainstIdentityAuthority(state);
        if (local === null) {
            local = await this._readLocalGroupState({
                worker,
                deviceId: scope.deviceId,
                roomId: state.roomId,
                mlsGroupId: state.group.mlsGroupId
            });
        }
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        if (local?.hasGroupState !== true) {
            throw createLocalRoomMlsStateLostError({
                roomId: state.roomId,
                mlsGroupId: state.group.mlsGroupId,
                reason: 'final-local-group-state-missing'
            });
        }
        const localEpoch = requireInteger(local.epoch, 'hasGroupState.epoch');
        if (localEpoch !== state.group.epoch) {
            throw createLocalRoomMlsStateLostError({
                roomId: state.roomId,
                mlsGroupId: state.group.mlsGroupId,
                reason: `final-local-epoch-${localEpoch}-server-epoch-${state.group.epoch}`
            });
        }
        if (!Array.isArray(local.members)) {
            throw createLocalRoomMlsStateLostError({
                roomId: state.roomId,
                mlsGroupId: state.group.mlsGroupId,
                reason: 'final-local-roster-missing'
            });
        }
        const localRoster = normalizeLocalRoomMlsMembers(local.members, 'hasGroupState.members');
        const requiredRoster = activeMemberRosterProjection(state.activeMembers);
        if (rosterSignature(localRoster) !== rosterSignature(requiredRoster)) {
            throw createLocalRoomMlsStateLostError({
                roomId: state.roomId,
                mlsGroupId: state.group.mlsGroupId,
                reason: 'final-local-roster-diverged-from-active-members'
            });
        }
        if (state.externalJoinInfo === null) {
            throw createLocalRoomMlsStateLostError({ roomId: state.roomId, mlsGroupId: state.group.mlsGroupId, reason: 'final-group-info-missing' });
        }
        if (state.externalJoinInfo.epoch !== state.group.epoch) throw createRoomMlsError('room MLS state page GroupInfo epoch does not match the group epoch');
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        const comparison = await this._compareLocalGroupContext({ worker, deviceId: scope.deviceId, roomId: state.roomId, mlsGroupId: state.group.mlsGroupId, groupInfo: state.externalJoinInfo.groupInfo });
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        if (comparison.contextMatches !== true || comparison.localEpoch !== state.group.epoch || comparison.groupInfoEpoch !== state.group.epoch) {
            throw createLocalRoomMlsStateLostError({ roomId: state.roomId, mlsGroupId: state.group.mlsGroupId, reason: 'final-local-group-context-diverged-from-group-info' });
        }
        return local;
    }

    async _verifyLocalMlsRsGroupEpochExclusive({ worker, scope, state, lease, operationOwner = null, allowAuthorityRefresh = false, afterAuthorityRefresh = false }) {
        const assertLease = () => this._assertRoomOperationLease(lease);
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        if (!state.group || !state.preparedContext?.identityAuthority) {
            throw createRoomMlsError('local mls-rs epoch verification requires current group and identity authority');
        }
        const local = await this._readLocalGroupState({
            worker, deviceId: scope.deviceId, roomId: state.roomId, mlsGroupId: state.group.mlsGroupId
        });
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        if (allowAuthorityRefresh && local?.hasGroupState === true &&
            requireInteger(local.epoch, 'hasGroupState.epoch') > state.group.epoch) {
            return ROOM_MLS_AUTHORITY_REFRESH_REQUIRED;
        }
        if (afterAuthorityRefresh && local?.hasGroupState === true &&
            requireInteger(local.epoch, 'hasGroupState.epoch') < state.group.epoch) {
            throw Object.assign(createRoomMlsError('Room advanced past the local epoch while the local group was verified'), {
                code: 'E2EE_ROOM_STATE_PAGE_CHANGED',
                details: { roomId: state.roomId, reason: 'server-advanced-during-authority-refresh' }
            });
        }
        await this._assertLocalMlsRsGroupCurrent({ worker, scope, state, local, lease, operationOwner });
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        return state;
    }

    async _verifyLocalMlsRsGroupEpoch({ worker, scope, state, reason, lease, operationOwner = null }) {
        const verifyAndPublish = async () => {
            const assertLease = () => this._assertRoomOperationLease(lease);
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            const marker = await readVerifiedCurrentMarker({ worker, roomId: state.roomId });
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            const verified = await this._verifyLocalMlsRsGroupEpochExclusive({
                worker, scope, state, lease, operationOwner, marker, allowAuthorityRefresh: true
            });
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            if (verified === ROOM_MLS_AUTHORITY_REFRESH_REQUIRED) {
                const comparedGroup = state.group;
                const refreshedStateResult = await this._fetchAndCacheRoomConversationMlsState(state.roomId, {
                    scope, lease, owner: operationOwner
                });
                if (refreshedStateResult.outcome === 'refused') return refreshedStateResult;
                state = refreshedStateResult.value;
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                if (!state.group || state.group.mlsGroupId !== comparedGroup.mlsGroupId) {
                    throw createLocalRoomMlsStateLostError({
                        roomId: state.roomId, mlsGroupId: comparedGroup.mlsGroupId,
                        reason: 'local-epoch-ahead-server-group-changed-after-refresh'
                    });
                }
                state = await this._verifyLocalMlsRsGroupEpochExclusive({
                    worker, scope, state, lease, operationOwner, marker, afterAuthorityRefresh: true
                });
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
            } else {
                state = verified;
            }
            if (!verifiedCurrentMarkerMatchesState(marker, state)) {
                const repairedState = await this._repairExternalJoinInfoIfNeeded({
                    worker, scope, state, reason, lease, operationOwner
                });
                if (repairedState?.outcome === 'refused') return repairedState;
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                const publicationUnrepaired = repairedState === ROOM_MLS_PUBLICATION_UNREPAIRED;
                if (repairedState && !publicationUnrepaired) state = repairedState;
                await this._assertLocalMlsRsGroupCurrent({ worker, scope, state, lease, operationOwner });
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                if (!publicationUnrepaired) {
                    await writeVerifiedCurrentMarker({ worker, state });
                    {
                        const disposition = assertLease();
                        if (disposition) return disposition;
                    }
                }
            }
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            await this._recordVerifiedRoomEpoch({ state, worker, scope, assertCurrent: assertLease });
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            this._cacheGroup(state.group, lease);
            this._statesByRoomId.set(state.roomId, state);
            this._stateLeasesByRoomId.set(state.roomId, lease);
            return state;
        };
        return await verifyAndPublish();
    }

    async _verifyIdentityReplacementLocalMlsState({ worker, scope, state, localState = null, lease }) {
        const group = normalizeGroup(requirePlainObject(state.group, 'replacementMlsState.group'));
        const replacementRoom = normalizeIdentityReplacementRoom(
            requirePlainObject(state.replacementRoom, 'replacementMlsState.replacementRoom')
        );
        const local = localState || await this._readLocalGroupState({
            worker,
            deviceId: scope.deviceId,
            roomId: state.roomId,
            mlsGroupId: group.mlsGroupId
        });
        if (local?.hasGroupState !== true) {
            throw createRoomMlsResetRequiredError({
                roomId: state.roomId,
                mlsGroupId: group.mlsGroupId,
                reason: 'identity-replacement-local-group-state-missing'
            });
        }
        const localEpoch = requireInteger(local.epoch, 'replacementLocalState.epoch');
        if (localEpoch !== group.epoch) {
            throw createRoomMlsResetRequiredError({
                roomId: state.roomId,
                mlsGroupId: group.mlsGroupId,
                reason: `identity-replacement-local-epoch-${localEpoch}-server-epoch-${group.epoch}`
            });
        }
        if (!Array.isArray(local.members)) {
            throw createRoomMlsResetRequiredError({
                roomId: state.roomId,
                mlsGroupId: group.mlsGroupId,
                reason: 'identity-replacement-local-roster-missing'
            });
        }
        const localRoster = normalizeLocalRoomMlsMembers(local.members, 'replacementLocalState.members');
        const localByDeviceId = new Map(localRoster.map((member) => [member.deviceId, member]));
        const localByLeafIndex = new Map(localRoster.map((member) => [member.leafIndex, member]));
        const replacementMember = localByDeviceId.get(scope.deviceId);
        if (!replacementMember) {
            throw createRoomMlsResetRequiredError({
                roomId: state.roomId,
                mlsGroupId: group.mlsGroupId,
                reason: 'identity-replacement-local-roster-missing-replacement-device'
            });
        }
        if (replacementRoom.oldDeviceIds.length !== replacementRoom.oldLeafIndexes.length) {
            throw createRoomMlsResetRequiredError({
                roomId: state.roomId,
                mlsGroupId: group.mlsGroupId,
                reason: 'identity-replacement-old-device-leaf-snapshot-mismatch'
            });
        }
        const oldDeviceIdSet = new Set(replacementRoom.oldDeviceIds);
        const localOldDeviceIds = [];
        for (const leafIndex of replacementRoom.oldLeafIndexes) {
            if (leafIndex === replacementMember.leafIndex) {
                throw createRoomMlsResetRequiredError({
                    roomId: state.roomId,
                    mlsGroupId: group.mlsGroupId,
                    reason: 'identity-replacement-old-leaf-points-at-replacement-device'
                });
            }
            const oldMember = localByLeafIndex.get(leafIndex);
            if (!oldMember) {
                throw createRoomMlsResetRequiredError({
                    roomId: state.roomId,
                    mlsGroupId: group.mlsGroupId,
                    reason: 'identity-replacement-local-roster-missing-old-leaf'
                });
            }
            localOldDeviceIds.push(oldMember.deviceId);
        }
        const localOldDeviceIdSet = new Set(localOldDeviceIds);
        if (
            localOldDeviceIdSet.size !== oldDeviceIdSet.size ||
            [...oldDeviceIdSet].some((deviceId) => !localOldDeviceIdSet.has(deviceId))
        ) {
            throw createRoomMlsResetRequiredError({
                roomId: state.roomId,
                mlsGroupId: group.mlsGroupId,
                reason: 'identity-replacement-local-old-leaf-device-mismatch'
            });
        }
        const externalJoinInfo = normalizeExternalJoinInfo(state.externalJoinInfo ?? null);
        if (externalJoinInfo === null) {
            throw createRoomMlsResetRequiredError({ roomId: state.roomId, mlsGroupId: group.mlsGroupId, reason: 'identity-replacement-group-info-missing' });
        }
        if (externalJoinInfo.epoch !== group.epoch) throw createRoomMlsError('room MLS state page GroupInfo epoch does not match the group epoch');
        {
            const disposition = lease ? this._assertRoomOperationLease(lease) : null;
            if (disposition) return disposition;
        }
        const comparison = await this._compareLocalGroupContext({ worker, deviceId: scope.deviceId, roomId: state.roomId, mlsGroupId: group.mlsGroupId, groupInfo: externalJoinInfo.groupInfo });
        {
            const disposition = lease ? this._assertRoomOperationLease(lease) : null;
            if (disposition) return disposition;
        }
        if (comparison.contextMatches !== true || comparison.localEpoch !== group.epoch || comparison.groupInfoEpoch !== group.epoch) {
            throw createRoomMlsResetRequiredError({ roomId: state.roomId, mlsGroupId: group.mlsGroupId, reason: 'identity-replacement-local-group-context-diverged-from-group-info' });
        }
        if (Array.isArray(state.activeMembers)) {
            const activeRoster = activeMemberRosterProjection(state.activeMembers);
            if (rosterSignature(localRoster) !== rosterSignature(activeRoster)) {
                this.logger.client.warn?.('[MLSGroupManager] replacement local MLS roster differs from server active-member projection; using replacement leaf proof', {
                    roomId: state.roomId,
                    mlsGroupId: group.mlsGroupId,
                    localMemberCount: localRoster.length,
                    activeMemberCount: activeRoster.length,
                    oldLeafCount: replacementRoom.oldLeafIndexes.length
                });
            }
        }
        this._cacheGroup(group, lease);
        return group;
    }

    async _publishReplacementExternalJoinInfo({ state, scope, worker, reason, lease = null, operationOwner = null }) {
        lease = lease || this._createRoomOperationLease(state.roomId);
        const assertLease = () => this._assertRoomOperationLease(lease);
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        if (!state.group || !state.externalJoinInfo || !state.preparedContext?.identityAuthority) {
            throw createRoomMlsError('replacement external join publication requires current group, join info, and identity authority');
        }
        const turn = await this._acquireRoomAuthorityTurn({
            roomId: state.roomId, operationId: crypto.randomUUID(),
            intentKind: 'room_external_join_publish', target: {}, lease, owner: operationOwner
        });
        if (turn.outcome === 'refused') return turn;
        const sealed = await turn.seal();
        if (sealed.outcome === 'refused') return sealed;
        const stateResult = await this._fetchAndCacheRoomConversationMlsState(state.roomId, { scope, worker, lease, owner: operationOwner });
        if (stateResult.outcome === 'refused') return stateResult;
        state = stateResult.value;
        if (state.group?.mlsGroupId !== turn.transition.preparedTarget.mlsGroupId ||
            state.group?.epoch !== turn.transition.preparedTarget.epoch ||
            state.externalJoinInfo?.externalJoinId !== turn.transition.preparedTarget.externalJoinId) {
            throw turn.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
        }
        const group = state.group;
        const currentJoinInfo = state.externalJoinInfo;
        const local = await this._invokeRoomAuthorityNative(turn.operationId, worker, 'publishRoomConversationMlsExternalJoinInfo', {
            deviceId: scope.deviceId,
            roomId: state.roomId,
            mlsGroupId: group.mlsGroupId,
            expectedEpoch: group.epoch,
            identityAuthority: state.preparedContext.identityAuthority
        });
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        if (requireString(local.deviceId, 'replacement.deviceId') !== scope.deviceId) {
            throw createRoomMlsError('replacement external join publication local device mismatch');
        }
        if (requireString(local.roomId, 'replacement.roomId') !== state.roomId) {
            throw createRoomMlsError('replacement external join publication local room mismatch');
        }
        if (requireString(local.mlsGroupId, 'replacement.mlsGroupId') !== group.mlsGroupId) {
            throw createRoomMlsError('replacement external join publication local MLS group mismatch');
        }
        if (requireInteger(local.epoch, 'replacement.epoch') !== group.epoch) {
            throw createRoomMlsError('replacement external join publication local epoch mismatch');
        }
        normalizePublishedExternalJoinInfoResponse(
            await this._request('e2eePublishRoomConversationExternalJoinInfo', {
                ...this._base(scope),
                roomId: state.roomId,
                requesterDeviceId: scope.deviceId,
                mlsGroupId: group.mlsGroupId,
                externalJoinId: currentJoinInfo.externalJoinId,
                clientEventId: turn.operationId,
                externalJoinGroupInfo: requireString(local.externalJoinGroupInfo, 'replacement.externalJoinGroupInfo'),
                ratchetTree: requireString(local.ratchetTree, 'replacement.ratchetTree')
            }, RESPONSE_EVENTS.joinInfoPublished, lease, operationOwner),
            state.roomId,
            group.mlsGroupId
        );
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        const refreshed = await this._adoptRoomAuthorityAcknowledgement(turn.operationId);
        if (refreshed?.outcome === 'refused') return refreshed;
        this._updateDiagnostics({
            externalJoinRepairCount: this._diagnostics.externalJoinRepairCount + 1,
            lastRepairReason: requireString(reason, 'repair reason'),
            lastError: null
        });
        return refreshed;
    }

    async _fetchRoomConversationMlsState({ roomId, scope, lease = null, operationOwner = null }) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const requesterDeviceId = requireString(scope.deviceId, 'scope.deviceId');
        const pages = [];
        let rosterPageOffset = 0;
        while (rosterPageOffset !== null) {
            if (lease) {
                this._assertRoomStateReadLease(lease);
            }
            const requestData = Object.freeze({
                ...this._base(scope),
                roomId: normalizedRoomId,
                requesterDeviceId,
                rosterPageOffset,
                rosterPageLimit: E2EE_ROOM_MLS_STATE_ROSTER_PAGE_LIMIT
            });
            const result = await this._request(
                'e2eeGetRoomConversationMlsState',
                requestData,
                RESPONSE_EVENTS.state,
                lease,
                operationOwner
            );
            if (result.outcome === 'refused') return result;
            if (lease) {
                {
                    const disposition = this._assertRoomOperationLease(lease);
                    if (disposition) return disposition;
                }
            }
            const page = result.value;
            if (pages.length && (canonicalAuthorityJson(page.authorityScope) !== canonicalAuthorityJson(pages[0].authorityScope)
                || canonicalAuthorityJson(page.group) !== canonicalAuthorityJson(pages[0].group))) {
                throw Object.assign(createRoomMlsError('Room authority changed during pagination'), { code: 'E2EE_ROOM_STATE_PAGE_CHANGED' });
            }
            pages.push(page);
            rosterPageOffset = page.rosterPage.nextOffset;
        }
        const state = assembleRoomStatePages(pages, normalizedRoomId, requesterDeviceId);
        if (this._existingRoomActor(normalizedRoomId)?.observeSnapshot(state.authorityScope) === 'historical') {
            throw Object.assign(createRoomMlsError('Room state scope is older than observed authority'), { code: 'E2EE_ROOM_STATE_PAGE_CHANGED' });
        }
        return roomMlsStateAvailable(state);
    }

    // Always issues a fresh server fetch. Refresh-after-server-write sites
    // (external join finalize, member remove, self-remove drain, replacement
    // join-info publish, join retry refresh) call this directly: they must
    // never adopt an in-flight response whose request may predate the write.
    async _fetchAndCacheRoomConversationMlsState(roomId, operation = null) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        if (!operation) return await this._readRoomStateIndependently(normalizedRoomId,
            admitted => this._fetchAndCacheRoomConversationMlsState(normalizedRoomId, admitted));
        const disposition = this._roomOperationDisposition(operation.lease);
        if (disposition) return disposition;
        const identity = { scope: operation.scope, worker: operation.lease.worker };
        const lease = operation.lease;
        const operationOwner = operation.owner;
        this._assertRoomStateReadLease(lease);
        const fetch = (async () => {
            const result = await this._fetchRoomConversationMlsState({
                roomId: normalizedRoomId,
                scope: identity.scope,
                lease,
                operationOwner
            });
            if (result.outcome === 'refused') return await this._settleRoomStateRefusal(result, lease);
            const state = result.value;
            {
                const disposition = this._assertRoomOperationLease(lease);
                if (disposition) return disposition;
            }
            this._cacheGroup(state.group, lease);
            {
                const disposition = this._assertRoomOperationLease(lease);
                if (disposition) return disposition;
            }
            this._statesByRoomId.set(normalizedRoomId, state);
            this._stateLeasesByRoomId.set(normalizedRoomId, lease);
            return result;
        })();
        lease.actor.trackRoomStateFetch(lease, fetch);
        return await fetch;
    }

    async getRoomConversationMlsState(roomId, operation = null) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        if (!operation) return await this._readRoomStateIndependently(normalizedRoomId,
            admitted => this.getRoomConversationMlsState(normalizedRoomId, admitted));
        const disposition = this._roomOperationDisposition(operation.lease);
        if (disposition) return disposition;
        const requestedLease = operation.lease;
        const inFlightFetch = this._roomStateFetchPromises.get(normalizedRoomId);
        if (
            inFlightFetch
            && this._isRoomOperationLeaseCurrent(inFlightFetch.lease)
            && this._sameRoomOperationIncarnation(requestedLease, inFlightFetch.lease)
        ) {
            return await inFlightFetch.promise;
        }
        if (inFlightFetch) {
            this._roomStateFetchPromises.delete(normalizedRoomId);
        }
        const identity = { scope: operation.scope, worker: operation.lease.worker };
        const lease = requestedLease;
        const fetchPromise = this._fetchAndCacheRoomConversationMlsState(normalizedRoomId, {
            scope: identity.scope,
            lease,
            owner: operation.owner
        });
        const fetchOwner = Object.freeze({ lease, promise: fetchPromise });
        this._roomStateFetchPromises.set(normalizedRoomId, fetchOwner);
        const clearInFlightFetch = () => {
            if (this._roomStateFetchPromises.get(normalizedRoomId) === fetchOwner) {
                this._roomStateFetchPromises.delete(normalizedRoomId);
            }
        };
        fetchPromise.then(clearInFlightFetch, clearInFlightFetch);
        return await fetchPromise;
    }

    async _readRoomStateIndependently(roomId, read) {
        const admission = this._roomCreatorAdmission(roomId);
        if (admission) {
            const disposition = await admission;
            if (disposition) return disposition;
        }
        const { scope, worker } = this._identity();
        const lease = this._createRoomOperationLease(roomId, { scope, worker });
        const owner = this._createRoomOperationOwner(lease);
        if (owner.outcome === 'refused') return owner;
        const result = await this._trackRoomOperationRoot(owner, read({ scope, worker, lease, owner }));
        if (lease.actor.retirementDispositionFor(lease.tenure)?.kind === 'reset') {
            return await this._readRoomStateIndependently(roomId, read);
        }
        return result;
    }

    getCachedRoomConversationMlsState(roomId) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const lease = this._stateLeasesByRoomId.get(normalizedRoomId);
        if (!this._isRoomOperationLeaseCurrent(lease)) {
            this._statesByRoomId.delete(normalizedRoomId);
            this._stateLeasesByRoomId.delete(normalizedRoomId);
            return null;
        }
        return this._statesByRoomId.get(normalizedRoomId) || null;
    }

    async ensureRoomConversationGroup(roomId, options = {}) {
        if (options.onRetired !== undefined && typeof options.onRetired !== 'function') {
            throw new TypeError('[MLSGroupManager] onRetired must be a function');
        }
        const actor = this._roomActor(requireString(roomId, 'roomId'));
        try {
            return await actor.requestJoin(Object.freeze({ ...options }));
        } catch (error) {
            if (actor.isRetirement(error) && options.onRetired) options.onRetired(error);
            throw error;
        }
    }

    async _ensureRoomConversationGroup(roomId, options = {}, retainedOperation = null) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        if (!retainedOperation) {
            const admission = this._roomCreatorAdmission(normalizedRoomId);
            if (admission) {
                const disposition = await admission;
                if (disposition) return disposition;
            }
        } else {
            const disposition = this._roomOperationDisposition(retainedOperation.lease);
            if (disposition) return disposition;
        }
        if (retainedOperation) {
            const disposition = this._assertRoomOperationLease(retainedOperation.lease);
            if (disposition) return disposition;
        }
        const identity = retainedOperation || this._identity();
        const { scope, worker } = identity;
        const lease = retainedOperation?.lease || this._createRoomOperationLease(normalizedRoomId, {
            scope,
            worker,
            connectionLease: options.connectionLease ?? null
        });
        const existingEnsure = this._roomEnsurePromises.get(normalizedRoomId);
        if (existingEnsure && existingEnsure.owner !== retainedOperation?.owner) {
            const result = await existingEnsure.promise;
            if (result.outcome === 'refused') return result;
            return await this._ensureRoomConversationGroup(normalizedRoomId, options, retainedOperation);
        }
        let ensureStage = 'created';
        const ensureStartedAtMs = Date.now();
        const stageTransitions = [];
        const setEnsureStage = (stage) => {
            ensureStage = stage;
            stageTransitions.push(Object.freeze({ stage, atMs: Date.now() - ensureStartedAtMs }));
        };
        const formatStageTransitions = () => stageTransitions
            .slice(-12)
            .map((transition) => `${transition.stage}@${transition.atMs}ms`)
            .join(' -> ');
        {
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
        }
        const owner = retainedOperation?.owner || this._createRoomOperationOwner(lease);
        if (owner.outcome === 'refused') return owner;
        const assertLease = () => this._assertRoomOperationLease(lease);
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        if (options.priority === 'foreground') {
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            if (worker.claimRoomForInteractiveWorker(normalizedRoomId)) {
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                this.logger?.client?.debug?.('[MLSGroupManager] foreground room open claimed the interactive MLS worker', {
                    roomId: normalizedRoomId,
                    reason: options.reason || null
                });
            }
        }
        const ensureWorker = options.priority === 'foreground'
            ? createHighPriorityWorkerFacade(worker)
            : worker;
        const operation = { ...retainedOperation, scope, worker, lease, owner };
        const runEnsure = async (activeWorker) => {
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            const enrollmentTurns = [...this.#roomAuthorityTurns.values()].filter(turn =>
                turn.lease.actor === lease.actor && turn.intentKind === 'room_enrollment' && turn.owner !== owner);
            if (enrollmentTurns.length) {
                setEnsureStage('await-room-enrollment-turn-owner');
                await Promise.all(enrollmentTurns.map(turn => turn.owner?.rawSettlement));
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                const retained = enrollmentTurns.filter(turn => this.#roomAuthorityTurns.get(turn.operationId) === turn);
                const unresolved = retained.find(turn => !turn.refusedTerminal() || !this._isRoomOperationConnectionCurrent(turn.lease));
                if (unresolved) throw unresolved.error('E2EE_AUTHORITY_TRANSITION_UNRESOLVED');
                for (const turn of retained) await this._settleRetiredRoomAuthorityTurn(turn);
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
            }
            setEnsureStage('get-room-mls-state');
            const stateReadResult = await this.getRoomConversationMlsState(normalizedRoomId, operation);
            if (stateReadResult.outcome === 'refused') return stateReadResult;
            let state = stateReadResult.value;
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            if (!state.group) {
                setEnsureStage('bootstrap-room-group');
                const group = await this._bootstrapRoomConversationGroup({
                    roomId: normalizedRoomId,
                    scope,
                    worker: activeWorker,
                    operationOwner: owner,
                    onStage: (stage) => setEnsureStage(`bootstrap-room-group:${stage}`)
                });
                if (group.outcome === 'refused') return group;
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                return group;
            }
            setEnsureStage('has-local-group-state');
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            const hasState = await this._readLocalGroupState({
                worker: activeWorker,
                deviceId: scope.deviceId,
                roomId: normalizedRoomId,
                mlsGroupId: state.group.mlsGroupId
            });
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            const staleLocalGroupOfRemovedRequester = hasState?.hasGroupState === true
                && options.allowStaleLocalEpoch !== true
                && state.requesterMembership === null
                && requireInteger(hasState.epoch, 'hasGroupState.epoch') < state.group.epoch;
            if (staleLocalGroupOfRemovedRequester) {
                setEnsureStage('drain-own-mailbox-before-rejoin');
                const drained = await this._drainOwnRoomMailbox({ roomId: normalizedRoomId, mlsGroupId: state.group.mlsGroupId,
                    throughEpoch: state.group.epoch - 1, scope, worker: activeWorker, lease, operationOwner: owner });
                if (drained.outcome === 'refused') return drained;
                if (drained.outcome !== 'drained') throw Object.assign(new Error('Earlier messages are still downloading. Try again.'), { code: RETAINED_ROOM_HISTORY_PENDING_CODE });
            }
            if (hasState?.hasGroupState === true && !staleLocalGroupOfRemovedRequester) {
                const storedEpoch = requireInteger(hasState.epoch, 'hasGroupState.epoch');
                if (storedEpoch < state.group.epoch) {
                    if (options.allowStaleLocalEpoch === true) {
                        setEnsureStage('allow-stale-local-epoch-for-history');
                        {
                            const disposition = assertLease();
                            if (disposition) return disposition;
                        }
                        return this._cacheGroup(state.group, lease);
                    }
                    setEnsureStage('catch-up-local-stale-epoch');
                    {
                        const disposition = assertLease();
                        if (disposition) return disposition;
                    }
                    const targetGroupId = state.group.mlsGroupId;
                    const targetEpoch = state.group.epoch;
                    const commits = await this._walkRoomMailbox({ commitContext: 'room-state',
                        roomId: normalizedRoomId,
                        mlsGroupId: state.group.mlsGroupId,
                        scope,
                        fromEpoch: storedEpoch,
                        throughEpoch: targetEpoch - 1,
                        lease,
                        operationOwner: owner
                    });
                    if (commits.outcome === 'refused') return commits;
                    {
                        const disposition = assertLease();
                        if (disposition) return disposition;
                    }
                    const caughtUpStateReadResult = await this.getRoomConversationMlsState(normalizedRoomId, operation);
                    if (caughtUpStateReadResult.outcome === 'refused') return caughtUpStateReadResult;
                    const caughtUpState = caughtUpStateReadResult.value;
                    {
                        const disposition = assertLease();
                        if (disposition) return disposition;
                    }
                    if (!caughtUpState.group) {
                        throw createRoomMlsError('room MLS group is unavailable after stale local epoch catch-up');
                    }
                    const caughtUpLocal = await this._readLocalGroupState({
                        worker: activeWorker,
                        deviceId: scope.deviceId,
                        roomId: normalizedRoomId,
                        mlsGroupId: caughtUpState.group.mlsGroupId
                    });
                    {
                        const disposition = assertLease();
                        if (disposition) return disposition;
                    }
                    if (caughtUpLocal?.hasGroupState === true) {
                        const caughtUpEpoch = requireInteger(caughtUpLocal.epoch, 'caughtUpLocal.epoch');
                        if (caughtUpEpoch >= caughtUpState.group.epoch) {
                            setEnsureStage('verify-caught-up-local-mls-rs-roster');
                            const currentState = await this._verifyLocalMlsRsGroupEpoch({
                                worker: activeWorker, scope, state: caughtUpState, lease, operationOwner: owner,
                                reason: options.reason || 'room-open-stale-epoch-catch-up'
                            });
                            if (currentState?.outcome === 'refused') return currentState;
                            {
                                const disposition = assertLease();
                                if (disposition) return disposition;
                            }
                            return currentState.group;
                        }
                        if (caughtUpLocal.mlsGroupId === targetGroupId && caughtUpEpoch >= targetEpoch
                            && caughtUpState.group.epoch > targetEpoch) {
                            throw Object.assign(createRoomMlsError('Room authority advanced during room open'), {
                                code: 'E2EE_ROOM_STATE_PAGE_CHANGED'
                            });
                        }
                        throw createRoomMlsError('room MLS catch-up stopped before the observed epoch');
                    }
                    setEnsureStage('local-state-lost-stale-epoch');
                    throw createLocalRoomMlsStateLostError({
                        roomId: normalizedRoomId,
                        mlsGroupId: state.group.mlsGroupId,
                        reason: `local-epoch-${storedEpoch}-server-epoch-${state.group.epoch}`
                    });
                }
                setEnsureStage('verify-local-mls-rs-roster');
                const currentState = await this._verifyLocalMlsRsGroupEpoch({
                    worker: activeWorker, scope, state, lease, operationOwner: owner,
                    reason: options.reason || 'room-open'
                });
                if (currentState?.outcome === 'refused') return currentState;
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                return currentState.group;
            }
            if (state.requesterMembership?.memberState === 'active') {
                setEnsureStage('recover-local-state-from-pending');
                const recovery = await this._reconcileOrphanRoomMlsPendingStates({
                    worker: activeWorker,
                    scope,
                    state,
                    lease,
                    operationOwner: owner
                });
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                if (recovery?.outcome === 'refused') return recovery;
                if (recovery?.outcome === 'recovered') return await runEnsure(activeWorker);
                if (options.localStateLost !== true) {
                    setEnsureStage('local-state-lost-active-server-member');
                    throw createLocalRoomMlsStateLostError({
                        roomId: normalizedRoomId,
                        mlsGroupId: state.group.mlsGroupId,
                        reason: 'active-server-membership-without-local-state'
                    });
                }
            }
            setEnsureStage('read-enrollment-parked-marker');
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            const parkedEnrollment = this._parkedEnrollmentsByRoomId.get(normalizedRoomId) ?? null;
            if (parkedEnrollmentMatchesState(parkedEnrollment, state)) {
                setEnsureStage('join-room-group-parked');
                throw createRoomMlsEnrollmentParkedError({
                    roomId: normalizedRoomId,
                    mlsGroupId: state.group.mlsGroupId,
                    parkedAt: parkedEnrollment.parkedAt
                });
            }
            setEnsureStage('join-room-group');
            try {
                const joined = await this._joinRoomConversationGroupOwned({
                    state,
                    scope,
                    worker: activeWorker,
                    operationOwner: owner,
                    localStateLost: options.localStateLost === true || staleLocalGroupOfRemovedRequester,
                    onStage: (stage) => setEnsureStage(`join-room-group:${stage}`)
                });
                if (joined.outcome === 'refused') return joined;
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                return joined;
            } catch (error) {
                if (error?.code === ROOM_MLS_MAILBOX_TARGETS_EMPTY_CODE && this._isRoomOperationLeaseCurrent(lease)) {
                    setEnsureStage('write-enrollment-parked-marker');
                    this._parkedEnrollmentsByRoomId.set(normalizedRoomId, parkedEnrollmentRecord(state));
                }
                throw error;
            }
        };
        const rawEnsure = runEnsure(ensureWorker);
        if (!existingEnsure) {
            const ensureEntry = Object.freeze({ owner, promise: rawEnsure });
            this._roomEnsurePromises.set(normalizedRoomId, ensureEntry);
            const clearEnsure = () => {
                if (this._roomEnsurePromises.get(normalizedRoomId) === ensureEntry) {
                    this._roomEnsurePromises.delete(normalizedRoomId);
                }
            };
            rawEnsure.then(clearEnsure, clearEnsure);
        }
        const ensurePromise = retainedOperation?.owner
            ? this._trackRoomOperationTask(owner, rawEnsure)
            : this._trackRoomOperationRoot(owner, rawEnsure);
        try {
            const ensuredGroup = await ensurePromise;
            if (ensuredGroup.outcome === 'refused') return ensuredGroup;
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            this.logger?.client?.debug?.('[MLSGroupManager] ensureRoomConversationGroup stage timings', {
                roomId: normalizedRoomId,
                reason: options.reason || null,
                elapsedMs: Date.now() - ensureStartedAtMs,
                stageTransitions: formatStageTransitions()
            });
            return roomMlsStateAvailable(ensuredGroup);
        } catch (error) {
            if (this._isRoomOperationLeaseCurrent(lease)) {
                this._updateDiagnostics({
                    lastRoomEnsureFailure: Object.freeze({
                        roomId: normalizedRoomId,
                        stage: ensureStage,
                        elapsedMs: Date.now() - ensureStartedAtMs,
                        stageTransitions: Object.freeze(stageTransitions.slice(-12))
                    })
                });
                this._recordError(error);
            }
            throw error;
        }
    }

    // Local group-state advancement for one room must be mutually exclusive:
    // the epoch read and the worker apply are separate awaits, and concurrent
    // appliers (ensure catch-up, room catch-up, history replay, live pushes)
    // that interleave them apply the same commit twice — mls-rs rejects the
    // second apply with "plaintext message for incorrect epoch" and the whole
    // room open fails. Under the lock the duplicate resolves as a no-op via
    // the already-applied epoch check.
    async _withRoomMlsAdvanceLock(roomId, task) {
        const previous = this._roomMlsAdvanceLocksByRoomId.get(roomId) || Promise.resolve();
         const run = previous.then(task);
        const settled = run.then(() => {}, () => {});
        this._roomMlsAdvanceLocksByRoomId.set(roomId, settled);
        settled.then(() => {
            if (this._roomMlsAdvanceLocksByRoomId.get(roomId) === settled) {
                this._roomMlsAdvanceLocksByRoomId.delete(roomId);
            }
        });
        return await run;
    }

    // every legitimate room conversation admission is an external join in
    // which the committer adds its OWN leaf, so a commit that added any other
    // device is unauthorized no matter what its authenticated data claims.
    async _assertAppliedRoomMlsAdmissions({
        worker,
        scope,
        commit,
        applied,
        commitAad,
        admissionAuthorizationRequired,
        lease = null,
        operationOwner = null
    }) {
        if (lease) {
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
        }
        let admissionError = null;
        try {
            if (typeof admissionAuthorizationRequired !== 'boolean') {
                throw createRoomMlsError('applied commit admission authorization requirement is not boolean');
            }
            const addedLeafIndexes = requireArray(applied.addedLeafIndexes, 'applied.addedLeafIndexes')
                .map((leafIndex, index) => requireInteger(
                    leafIndex,
                    `applied.addedLeafIndexes[${index}]`
                ));
            const verifiedAuthorizationId = applied.verifiedAdmissionAuthorizationId === null
                ? null
                : requireString(
                    applied.verifiedAdmissionAuthorizationId,
                    'applied.verifiedAdmissionAuthorizationId'
                );
            const verifiedAuthorizationHash = applied.verifiedAdmissionAuthorizationHash === null
                ? null
                : requireString(
                    applied.verifiedAdmissionAuthorizationHash,
                    'applied.verifiedAdmissionAuthorizationHash'
                );
            const evidence = commit.roomAdmissionAuthorization;
            if (addedLeafIndexes.length === 0) {
                if (
                    evidence !== null
                    || verifiedAuthorizationId !== null
                    || verifiedAuthorizationHash !== null
                    || Object.hasOwn(commitAad, 'admissionAuthorizationId')
                    || Object.hasOwn(commitAad, 'admissionAuthorizationHash')
                ) {
                    throw createRoomMlsError(
                        'commit without an added-leaf delta must not carry room admission authorization'
                    );
                }
                return;
            }
            const membersByLeafIndex = new Map(
                normalizeLocalRoomMlsMembers(applied.members, 'applied.members')
                    .map((member) => [member.leafIndex, member])
            );
            const addedMembers = addedLeafIndexes.map((leafIndex) => {
                const member = membersByLeafIndex.get(leafIndex);
                if (!member) {
                    throw createRoomMlsError(
                        `applied commit added leaf ${leafIndex} that is absent from the applied roster`
                    );
                }
                return member;
            });
            const committerDeviceId = requireString(
                commitAad.senderDeviceId,
                'commit.authenticatedData.senderDeviceId'
            );
            if (
                addedMembers.length !== 1
                || addedMembers[0].deviceId !== committerDeviceId
            ) {
                throw createRoomMlsUnauthorizedAdmissionError({
                    roomId: commit.roomId,
                    mlsGroupId: commit.mlsGroupId,
                    addedDeviceIds: addedMembers.map((member) => member.deviceId),
                    committerDeviceId
                });
            }
            const committerUserId = requireString(
                commitAad.senderUserId,
                'commit.authenticatedData.senderUserId'
            );
            if (addedMembers[0].userId !== committerUserId) {
                throw createRoomMlsError(
                    'applied admission target user does not match authenticated committer user'
                );
            }
            if (admissionAuthorizationRequired) {
                if (evidence === null) {
                    throw createRoomMlsError('private-room admission is missing authorization evidence');
                }
                const admissionAad = normalizeRoomAdmissionAuthenticatedData(
                    commit.authenticatedData,
                    {
                        serverProfileId: commit.serverProfileId,
                        roomId: commit.roomId,
                        mlsGroupId: commit.mlsGroupId,
                        groupSequence: commit.groupSequence,
                        epoch: commit.epoch,
                        senderUserId: commit.senderUserId,
                        senderDeviceId: commit.senderDeviceId,
                        clientEventId: commit.clientEventId
                    },
                    evidence
                );
                const authorization = requirePlainObject(
                    evidence.authorization,
                    'commit.roomAdmissionAuthorization.authorization'
                );
                if (
                    authorization.targetUserId !== committerUserId
                    || authorization.authorizationId !== admissionAad.admissionAuthorizationId
                    || verifiedAuthorizationId !== admissionAad.admissionAuthorizationId
                    || verifiedAuthorizationHash !== admissionAad.admissionAuthorizationHash
                ) {
                    throw createRoomMlsError(
                        'applied private-room admission authorization binding is invalid'
                    );
                }
            } else if (
                evidence !== null
                || verifiedAuthorizationId !== null
                || verifiedAuthorizationHash !== null
                || Object.hasOwn(commitAad, 'admissionAuthorizationId')
                || Object.hasOwn(commitAad, 'admissionAuthorizationHash')
            ) {
                throw createRoomMlsError('public/RBAC admission must not carry private-room authorization');
            }
            return;
        } catch (error) {
            admissionError = error;
        }
        // Native admission verification runs before its write, but every
        // defensive rejection observed after a successful apply must still
        // retire the room state so this device never encrypts to that roster.
        try {
            await this._resetRoomDeviceMlsState({
                worker,
                scope,
                lease,
                operationOwner,
                roomId: commit.roomId,
                mlsGroupId: commit.mlsGroupId,
                reason: 'unauthorized-room-mls-admission'
            });
        } catch (resetError) {
            this._recordError(resetError);
            throw new AggregateError(
                [admissionError, resetError],
                '[MLSGroupManager] unauthorized room MLS admission and local state retirement both failed'
            );
        }
        throw admissionError;
    }

    async _completeAppliedRoomEpochVerificationExclusive({ worker, scope, state, lease, appliedEpoch }) {
        if (appliedEpoch === state.group.epoch) {
            const currentState = await this._verifyLocalMlsRsGroupEpochExclusive({ worker, scope, state, lease });
            {
                const disposition = this._assertRoomOperationLease(lease);
                if (disposition) return disposition;
            }
            if (typeof currentState.externalJoinInfo?.externalJoinId === 'string') {
                const comparison = await this._compareLocalGroupContext({
                    worker, deviceId: scope.deviceId, roomId: currentState.roomId,
                    mlsGroupId: currentState.group.mlsGroupId, groupInfo: currentState.externalJoinInfo.groupInfo
                });
                {
                    const disposition = this._assertRoomOperationLease(lease);
                    if (disposition) return disposition;
                }
                if (comparison.externalPubMatches === true) {
                    await writeVerifiedCurrentMarker({ worker, state: currentState });
                    {
                        const disposition = this._assertRoomOperationLease(lease);
                        if (disposition) return disposition;
                    }
                }
            }
            this._cacheGroup(currentState.group, lease);
        }
    }

    async _applyRoomConversationMlsCommitExclusive({ commit, scope, worker, lease = null, operationOwner = null, commitContext }) {
        if (!['room-state', 'event-replay'].includes(commitContext)) throw new TypeError('room commit commitContext is required');
        lease = lease || this._createRoomOperationLease(commit.roomId, { scope, worker });
        const assertLease = () => this._assertRoomOperationLease(lease);
        {
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
        }
        const stored = await this._readLocalGroupState({
            worker,
            deviceId: scope.deviceId,
            roomId: commit.roomId,
            mlsGroupId: commit.mlsGroupId
        });
        {
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
        }
        if (stored?.hasGroupState !== true) {
            throw createRoomMlsError('room MLS commit cannot apply without local group state');
        }
        const storedEpoch = requireInteger(stored.epoch, 'hasGroupState.epoch');
        const expectedAppliedEpoch = commit.epoch + 1;
        if (commit.senderDeviceId === scope.deviceId) {
            if (storedEpoch >= expectedAppliedEpoch) {
                return Object.freeze({
                    roomId: commit.roomId,
                    mlsGroupId: commit.mlsGroupId,
                    applied: false,
                    reason: 'local-sender-already-applied',
                    epoch: storedEpoch
                });
            }
            if (storedEpoch < commit.epoch) {
                throw createRoomMlsError(`room MLS local epoch is stale: local=${storedEpoch} commit=${commit.epoch}`);
            }
            return await this._finalizeOwnAcceptedRoomCommitExclusive({ commit, scope, worker, lease, operationOwner, commitContext });
        }
        if (storedEpoch >= expectedAppliedEpoch) {
            return Object.freeze({
                roomId: commit.roomId,
                mlsGroupId: commit.mlsGroupId,
                applied: false,
                reason: 'already-applied-historical-commit',
                epoch: storedEpoch
            });
        }
        if (storedEpoch !== commit.epoch) {
            throw createRoomMlsError(
                `room MLS local epoch is stale: local=${storedEpoch} commit=${commit.epoch}`
            );
        }
        const cachedState = this.getCachedRoomConversationMlsState(commit.roomId);
        const result = commitContext === 'event-replay'
            ? roomMlsStateAvailable({ group: { mlsGroupId: commit.mlsGroupId, epoch: null }, preparedContext: commit.replayPreparedContext, genesisCreatorDevice: null })
            : cachedState ? roomMlsStateAvailable(cachedState)
                : await this.getRoomConversationMlsState(commit.roomId, { scope, worker, lease, owner: operationOwner });
        if (result.outcome === 'refused') return result;
        const state = result.value;
        {
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
        }
        if (!state.group || state.group.mlsGroupId !== commit.mlsGroupId) {
            throw createRoomMlsError('room MLS commit does not match current room group');
        }
        // Admission evidence is supplied independently of the event-selected
        // AAD marker. Native derives the requirement from the authenticated
        // groupContext and the actual engine-added leaf delta before writing.
        const localPreparedContext = requirePlainObject(
            state.preparedContext,
            'roomState.preparedContext'
        );
        const localGroupContext = requirePlainObject(
            localPreparedContext.groupContext,
            'roomState.preparedContext.groupContext'
        );
        const admissionAuthorizationRequired = localGroupContext.admissionAuthorizationRequired;
        if (typeof admissionAuthorizationRequired !== 'boolean') {
            throw createRoomMlsError('room MLS group context omits admission authorization requirement');
        }
        const localIdentityAuthority = requirePlainObject(
            localPreparedContext.identityAuthority,
            'roomState.preparedContext.identityAuthority'
        );
        const roomAdmissionAuthorization = commit.roomAdmissionAuthorization;
        const commitAad = decodeAuthenticatedDataJson(commit.authenticatedData, 'commit.authenticatedData');
        const aadHasAdmissionAuthorizationId = Object.hasOwn(
            commitAad,
            'admissionAuthorizationId'
        );
        const aadHasAdmissionAuthorizationHash = Object.hasOwn(
            commitAad,
            'admissionAuthorizationHash'
        );
        if (aadHasAdmissionAuthorizationId !== aadHasAdmissionAuthorizationHash) {
            throw createRoomMlsError(
                'room admission authenticated data must carry both authorization binding fields'
            );
        }
        const aadHasAdmissionAuthorization = aadHasAdmissionAuthorizationId;
        if (aadHasAdmissionAuthorization && roomAdmissionAuthorization === null) {
            throw createRoomMlsError('private-room admission is missing authorization evidence');
        }
        if (!aadHasAdmissionAuthorization && roomAdmissionAuthorization !== null) {
            throw createRoomMlsError(
                'room admission authorization evidence is not bound by authenticated data'
            );
        }
        const admissionEvidence = roomAdmissionAuthorization === null
            ? null
            : this._roomAdmissionEvidenceAtGroupSequence(
                roomAdmissionAuthorization,
                requireInteger(commit.groupSequence, 'commit.groupSequence')
            );
        const admissionVerification = admissionEvidence === null
            ? null
            : await this._roomAdmissionAuthorizationVerificationContext({
                worker,
                operation: { scope, worker, lease, owner: operationOwner },
                roomId: commit.roomId,
                group: state.group,
                identityAuthority: localIdentityAuthority,
                evidence: admissionEvidence,
                genesisCreatorDevice: state.genesisCreatorDevice ?? null
            });
        const admissionVerificationContext = admissionVerification === null
            ? null
            : admissionVerification.verificationContext;
        // authenticated_data signed inside the commit's FramedContent, so a
        // server rewriting the stored copy (even consistently with the
        // envelope columns) hard-fails the apply.
        const applyArgs = {
            deviceId: scope.deviceId,
            roomId: commit.roomId,
            mlsGroupId: commit.mlsGroupId,
            mlsMessage: commit.mlsMessage,
            authenticatedData: commit.authenticatedData,
            groupContext: localGroupContext,
            identityAuthority: localIdentityAuthority,
            commitIdentityAuthority: requirePlainObject(commit.replayPreparedContext.identityAuthority, 'commit.replayPreparedContext.identityAuthority'),
            roomAdmissionAuthorization: admissionEvidence,
            roomAdmissionAuthorizationVerificationContext: admissionVerificationContext
        };
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        let applied;
        try {
            applied = await worker.applyRoomConversationMlsCommit(applyArgs);
        } catch (error) {
            if (error?.code !== ROOM_HISTORY_ROOT_UNVERIFIABLE_CODE) throw error;
            const stateLost = createLocalRoomMlsStateLostError({
                roomId: commit.roomId,
                mlsGroupId: commit.mlsGroupId,
                reason: `history-root-unverifiable-epoch-${commit.epoch}`
            });
            stateLost.cause = error;
            throw stateLost;
        }
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        await this._assertAppliedRoomMlsAdmissions({
            worker,
            scope,
            lease,
            operationOwner,
            commit,
            applied,
            commitAad,
            admissionAuthorizationRequired
        });
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        const appliedEpoch = requireInteger(applied.epoch, 'applied.epoch');
        if (appliedEpoch !== commit.epoch + 1) {
            throw createRoomMlsError('room MLS applied commit epoch does not match next commit epoch');
        }
        const localDeviceMember = applied.localDeviceMember !== false;
        this._updateDiagnostics({ lastError: null });
        if (!localDeviceMember) {
            if (commitContext === 'event-replay') throw createRoomMlsError('own-mailbox drain reached a commit that removes this device');
            this._clearRoomState(commit.roomId, { type: 'LocalLeafRemoved' });
            return Object.freeze({
                roomId: commit.roomId,
                mlsGroupId: commit.mlsGroupId,
                applied: true,
                epoch: appliedEpoch,
                localDeviceMember: false,
                reason: 'local-device-removed'
            });
        }
        if (commitContext === 'room-state') {
            await this._recordAppliedRoomEpoch({
                roomId: commit.roomId,
                mlsGroupId: commit.mlsGroupId,
                epoch: appliedEpoch,
                worker,
                deviceId: scope.deviceId,
                identityAuthority: localIdentityAuthority,
                assertCurrent: assertLease
            });
            const completed = await this._completeAppliedRoomEpochVerificationExclusive({ worker, scope, state, lease, appliedEpoch });
            if (completed?.outcome === 'refused') return completed;
        }
        return Object.freeze({
            roomId: commit.roomId,
            mlsGroupId: commit.mlsGroupId,
            applied: true,
            epoch: appliedEpoch,
            localDeviceMember: true
        });
    }

    isRoomMailboxDrainedThrough(roomId, mlsGroupId, groupSequence) {
        const cursor = this.#roomCatchUpCursors.get(requireString(roomId, 'roomId'));
        const { scope } = this._identity();
        return Boolean(cursor) && cursor.deviceId === scope.deviceId && cursor.mlsGroupId === requireString(mlsGroupId, 'mlsGroupId')
            && cursor.groupSequence >= requireInteger(groupSequence, 'groupSequence');
    }

    async hasAppliedRoomCommitLocally(roomId, mlsGroupId, commitEpoch) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const normalizedMlsGroupId = requireString(mlsGroupId, 'mlsGroupId');
        const expectedAppliedEpoch = requireInteger(commitEpoch, 'commitEpoch') + 1;
        const { scope, worker } = this._identity();
        const local = await this._readLocalGroupState({ worker, deviceId: scope.deviceId, roomId: normalizedRoomId, mlsGroupId: normalizedMlsGroupId });
        return local?.hasGroupState === true && requireInteger(local.epoch, 'hasGroupState.epoch') >= expectedAppliedEpoch;
    }

    async _decryptReplacementCatchUpApplications({ roomId, mlsGroupId, scope, worker, events }) {
        const result = await worker.decryptApplicationEvents({ events: events.map(event => ({
            eventId: String(event.eventId), deviceId: scope.deviceId, roomId, mlsGroupId,
            mlsMessage: event.mlsMessage, aad: parseStoredAuthenticatedData(event.authenticatedData, 'catchUpEvent.authenticatedData'),
            identityAuthority: requirePlainObject(event.replayPreparedContext.identityAuthority, 'catchUpEvent.identityAuthority')
        })) });
        let decryptedCount = 0;
        const failures = [];
        for (const outcome of requireArray(result.outcomes, 'catch-up decrypt outcomes')) {
            if (outcome.status === 'decrypted') decryptedCount += 1;
            else if (outcome.status === 'failed') failures.push(Object.freeze({
                eventId: outcome.eventId, epoch: events.find(event => String(event.eventId) === outcome.eventId).epoch,
                code: outcome.error.code, message: outcome.error.message
            }));
            else throw new Error('[MLSGroupManager] invalid catch-up decrypt outcome');
        }
        return Object.freeze({ decryptedCount, failures: Object.freeze(failures) });
    }

    async _settleWalkedOwnerTransition({ event, scope, lease, operationOwner }) {
        const result = (status, code = null, cause) => Object.freeze({ status, eventId: event.eventId, eventKind: event.eventKind, code, terminalFailure: true, cause });
        try {
            const adopted = await this._adoptOwnerRoleTransition(
                requireEncryptedRoomProtocolControlEvent(event, 'roomCatchUp.protocolControl'),
                Object.freeze({ scope, worker: lease.worker, lease, owner: operationOwner })
            );
            if (adopted.outcome === 'refused') return adopted;
            const afterAdopt = this._assertRoomOperationLease(lease);
            if (afterAdopt) return afterAdopt;
            return result(adopted.applied ? 'applied' : 'already_applied');
        } catch (error) {
            const disposition = this._assertRoomOperationLease(lease, error);
            if (disposition) return disposition;
            if (isUnverifiedUserRootChangeError(error)) return result('retired', 'owner_root_unverified', error);
            return result('failed', error.code ?? null, error);
        }
    }

    async _settleWalkedProtocolControlEvent({ event, scope, lease }) {
        const disposition = this._assertRoomOperationLease(lease);
        if (disposition) return disposition;
        const result = (status, code = null, terminalFailure = false) => Object.freeze({ status, eventId: event.eventId,
            eventKind: event.eventKind, code, terminalFailure });
        if (event.eventKind === 'history_request' || event.eventKind === 'history_grant') return result('retired', 'no_consumer');
        if (lease.replacementScope !== null) return result('retired', 'replacement_scope');
        return result('retired', 'no_consumer');
    }

    async _walkRoomMailbox({ commitContext, roomId, mlsGroupId, scope, fromEpoch, throughEpoch, lease, operationOwner = null, retainedDrain = null }) {
        const ownMailbox = retainedDrain !== null;
        const waiting = reason => {
            if (ownMailbox) retainedDrain.state = transitionDrain(retainedDrain.state, { type: DRAIN_EVENTS.WAIT, reason });
        };
        const address = events => {
            if (ownMailbox) retainedDrain.state = transitionDrain(retainedDrain.state, { type: DRAIN_EVENTS.ADDRESS, eventIds: events.map(event => String(event.eventId)) });
        };
        const settle = (event, disposition) => {
            if (ownMailbox) retainedDrain.state = transitionDrain(retainedDrain.state, { type: DRAIN_EVENTS.SETTLE, eventId: String(event.eventId), outcome: disposition });
        };
        if (!['room-state', 'event-replay'].includes(commitContext)) throw new TypeError('room mailbox commitContext is required');
        requireInteger(fromEpoch, 'fromEpoch');
        requireInteger(throughEpoch, 'throughEpoch');
        if (throughEpoch < fromEpoch) throw new Error('[MLSGroupManager] room catch-up range is empty');
        const sink = lease.replacementScope === null ? this.decryptRoomCatchUpApplications
            : input => this._decryptReplacementCatchUpApplications(input);
        const cursor = this.#roomCatchUpCursors.get(roomId);
        const resumed = Boolean(cursor) && cursor.deviceId === scope.deviceId && cursor.mlsGroupId === mlsGroupId && cursor.epoch === fromEpoch;
        let afterSequence = resumed ? cursor.groupSequence : null;
        let localEpoch = fromEpoch;
        let missingGroupState = false;
        const unavailable = async (event, code, eventOutcome = drainOutcome(DRAIN_OUTCOMES.UNAVAILABLE, code === 'group_state_missing' ? 'group-keys-missing-or-damaged' : 'terminal-decrypt-failure', code)) => {
            waiting('temporary-worker-failure');
            await this._recordRetainedRoomDrain({ roomId, status: 'draining', code: null, unavailableEvents: [{
                eventId: String(event.eventId), mlsGroupId, epoch: event.epoch, groupSequence: event.groupSequence, eventKind: event.eventKind, code
            }] }, lease, retainedDrain);
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) throw createRoomMlsOperationStaleError({ roomId, reason: 'unavailable history publication fenced' });
            settle(event, eventOutcome);
        };
        const heldEpochs = new Set();
        const skippedFailureEpochs = new Set(resumed ? cursor.skippedFailureEpochs : []);
        if (lease.replacementScope === null) {
            const beforeRead = this._assertRoomOperationLease(lease);
            if (beforeRead) return beforeRead;
            waiting('temporary-worker-failure');
            let local;
            try {
                local = await this._readLocalGroupState({ worker: lease.worker, deviceId: scope.deviceId, roomId, mlsGroupId });
            } catch (error) {
                if (!ownMailbox || !(isTerminalRoomMlsLocalReadError(error) || isSetAsideApplicationReceipt(error))) throw error;
                local = { hasGroupState: false };
            }
            const afterRead = this._assertRoomOperationLease(lease);
            if (afterRead) return afterRead;
            missingGroupState = local?.hasGroupState !== true;
            if (missingGroupState && !ownMailbox) throw createLocalRoomMlsStateLostError({ roomId, mlsGroupId, reason: 'catch-up-local-group-state-missing' });
            localEpoch = missingGroupState ? fromEpoch : requireInteger(local.epoch, 'hasGroupState.epoch');
            for (const epoch of missingGroupState ? [] : requireArray(local.retainedEpochs, 'hasGroupState.retainedEpochs')) {
                if (epoch < fromEpoch) heldEpochs.add(epoch);
            }
        }
        let pending = [];
        let commitCount = 0;
        let appliedCommitCount = 0;
        let decryptedApplicationCount = 0;
        let undecryptableApplicationCount = 0;
        let protocolControlAppliedCount = 0;
        let protocolControlRetiredCount = 0;
        let protocolControlFailedCount = 0;
        let latestEpoch = null;
        let hasMore = false;
        const advanceCursor = groupSequence => this.#roomCatchUpCursors.set(roomId, Object.freeze({ deviceId: scope.deviceId, mlsGroupId, epoch: localEpoch, groupSequence,
            skippedFailureEpochs: Object.freeze([...skippedFailureEpochs]) }));
        const summary = () => {
            const result = Object.freeze({ roomId, fromEpoch, throughEpoch, reachedEpoch: localEpoch, latestEpoch,
                commitCount, appliedCommitCount, decryptedApplicationCount, undecryptableApplicationCount,
                protocolControlAppliedCount, protocolControlRetiredCount, protocolControlFailedCount });
            this._updateDiagnostics({
                roomCatchUpCount: this._diagnostics.roomCatchUpCount + 1,
                roomCatchUpAppliedCommitCount: this._diagnostics.roomCatchUpAppliedCommitCount + appliedCommitCount,
                roomCatchUpDecryptedApplicationCount: this._diagnostics.roomCatchUpDecryptedApplicationCount + decryptedApplicationCount,
                roomCatchUpUndecryptableApplicationCount: this._diagnostics.roomCatchUpUndecryptableApplicationCount + undecryptableApplicationCount,
                roomCatchUpProtocolControlAppliedCount: this._diagnostics.roomCatchUpProtocolControlAppliedCount + protocolControlAppliedCount,
                roomCatchUpProtocolControlRetiredCount: this._diagnostics.roomCatchUpProtocolControlRetiredCount + protocolControlRetiredCount,
                roomCatchUpProtocolControlFailedCount: this._diagnostics.roomCatchUpProtocolControlFailedCount + protocolControlFailedCount,
                lastRoomCatchUp: result, lastError: null
            });
            return result;
        };
        const settledRetirementCeiling = ceiling => Math.min(ceiling, ...[...heldEpochs, ...skippedFailureEpochs].map(epoch => epoch - 1));
        const stopAtMissingCommit = async (event) => {
            const flushed = await this._withRoomMlsAdvanceLock(roomId, flush);
            if (flushed) return flushed;
            const local = await this._readLocalGroupState({ worker: lease.worker, deviceId: scope.deviceId, roomId, mlsGroupId });
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
            if (local?.hasGroupState === true) {
                localEpoch = requireInteger(local.epoch, 'hasGroupState.epoch');
                if (event.epoch <= localEpoch) return null;
            }
            throw createLocalRoomMlsStateLostError({ roomId, mlsGroupId,
                reason: `catch-up-${event.eventKind}-epoch-${event.epoch}-ahead-of-local-epoch-${localEpoch}` });
        };
        const flush = async () => {
            if (pending.length === 0) return null;
            const batch = pending;
            pending = [];
            waiting('temporary-worker-failure');
            const result = await sink({ roomId, mlsGroupId, scope, worker: lease.worker, events: batch, retainedHistory: ownMailbox });
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
            decryptedApplicationCount += requireInteger(result.decryptedCount, 'catch-up decryptedCount');
            if (ownMailbox) {
                const decision = planApplications(batch, result.outcomes);
                for (const { event, disposition } of decision.settlements) {
                    if (disposition.kind === DRAIN_OUTCOMES.UNAVAILABLE) await unavailable(event, disposition.code, disposition);
                    else settle(event, disposition);
                }
                if (decision.retry) throw Object.assign(new Error('Earlier messages are still downloading. Try again.'), { code: RETAINED_ROOM_HISTORY_PENDING_CODE });
            }
            for (const failure of requireArray(result.failures, 'catch-up failures')) {
                undecryptableApplicationCount += 1;
                if (isSetAsideApplicationReceipt(failure)) {
                    this.logger.client.debug?.('[MLSGroupManager] room catch-up left a set-aside mailbox application receipt in place', {
                        roomId, eventId: failure.eventId, epoch: failure.epoch
                    });
                    continue;
                }
                if (unavailableSenderCode(failure)) {
                    if (!ownMailbox) skippedFailureEpochs.add(requireInteger(failure.epoch, 'catch-up failure.epoch'));
                    this.logger.client.debug?.('[MLSGroupManager] room catch-up left a mailbox application whose sender could not be verified unread', {
                        roomId, eventId: failure.eventId, epoch: failure.epoch, code: failure.code
                    });
                    continue;
                }
                if (!ownMailbox && !isHistoricalApplicationForwardSecrecyLoss(failure)) skippedFailureEpochs.add(requireInteger(failure.epoch, 'catch-up failure.epoch'));
                this.logger.client.warn('[MLSGroupManager] room catch-up could not decrypt a mailbox application', {
                    roomId, eventId: failure.eventId, epoch: failure.epoch, code: failure.code
                });
            }
            advanceCursor(batch.at(-1).groupSequence);
            return null;
        };
        do {
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
            waiting('temporary-server-failure');
            const data = await this._request('e2eeGetEncryptedRoomCatchUpPage', {
                ...this._base(scope), roomId, mlsGroupId, requesterDeviceId: scope.deviceId,
                replacementId: lease.replacementId,
                fromEpoch, throughEpoch, afterSequence, limit: ENCRYPTED_ROOM_HISTORY_PAGE_LIMIT
            }, RESPONSE_EVENTS.catchUpPage, lease, operationOwner);
            if (data.outcome === 'refused') return data;
            const afterRequest = this._assertRoomOperationLease(lease);
            if (afterRequest) return afterRequest;
            waiting('temporary-worker-failure');
            if (ownMailbox && !missingGroupState) {
                try {
                    const local = await this._readLocalGroupState({ worker: lease.worker, deviceId: scope.deviceId, roomId, mlsGroupId });
                    missingGroupState = local?.hasGroupState !== true;
                } catch (error) {
                    if (!(isTerminalRoomMlsLocalReadError(error) || isSetAsideApplicationReceipt(error))) throw error;
                    missingGroupState = true;
                }
                const afterRead = this._assertRoomOperationLease(lease);
                if (afterRead) return afterRead;
            }
            const events = rehydrateHistoryPageEvents(data);
            address(events);
            const undeliverable = readUndeliverableRoomEvent(data, ROOM_CATCH_UP_PAGE_EVENT_KINDS, 'catchUpPage');
            hasMore = data.hasMore === true;
            latestEpoch = requireInteger(data.latestEpoch, 'catchUpPage.latestEpoch');
            if (hasMore && events.length === 0 && undeliverable === null) throw new Error('[MLSGroupManager] room catch-up cannot continue from an empty page');
            if (undeliverable !== null) {
                if (afterSequence !== null && undeliverable.groupSequence <= afterSequence) throw new Error('[MLSGroupManager] room catch-up sequence must strictly increase');
                const requiredEpoch = undeliverable.eventKind === 'mls_commit' ? undeliverable.epoch + 1 : undeliverable.epoch;
                if (!missingGroupState && requiredEpoch > localEpoch && (!ownMailbox || undeliverable.eventKind !== 'mls_commit')) {
                    const stopped = await stopAtMissingCommit({ eventKind: undeliverable.eventKind, epoch: requiredEpoch });
                    if (stopped) return stopped;
                }
                const flushed = await this._withRoomMlsAdvanceLock(roomId, flush);
                if (flushed) return flushed;
                const afterPendingFlush = this._assertRoomOperationLease(lease);
                if (afterPendingFlush) return afterPendingFlush;
                if (ownMailbox) {
                    address([undeliverable]);
                    await unavailable(undeliverable, 'mailbox_event_undeliverable',
                        drainOutcome(DRAIN_OUTCOMES.UNAVAILABLE, 'mailbox-event-undeliverable', 'mailbox_event_undeliverable'));
                    if (undeliverable.eventKind === 'mls_commit' && requiredEpoch > localEpoch) missingGroupState = true;
                }
                if (undeliverable.eventKind === 'application') {
                    undecryptableApplicationCount += 1;
                    this.logger.client.warn('[MLSGroupManager] room catch-up could not decrypt a mailbox application', { roomId, eventId: undeliverable.eventId, epoch: undeliverable.epoch, byteLength: undeliverable.byteLength });
                } else if (undeliverable.eventKind === 'owner_role_transition') {
                    protocolControlFailedCount += 1;
                    this.logger.client.warn('[MLSGroupManager] room catch-up could not settle a protocol-control event', { roomId, eventId: undeliverable.eventId, epoch: undeliverable.epoch, code: 'E2EE_ROOM_OWNER_TRANSITION_UNDELIVERABLE' });
                } else if (undeliverable.eventKind !== 'mls_commit') {
                    protocolControlRetiredCount += 1;
                    this.logger.client.debug?.('[MLSGroupManager] room catch-up skipped an undeliverable protocol-control event', { roomId, eventId: undeliverable.eventId });
                }
                afterSequence = undeliverable.groupSequence;
                advanceCursor(afterSequence);
            }
            for (const event of events) {
                const beforeEvent = this._assertRoomOperationLease(lease);
                if (beforeEvent) return beforeEvent;
                if (afterSequence !== null && event.groupSequence <= afterSequence) throw new Error('[MLSGroupManager] room catch-up sequence must strictly increase');
                afterSequence = event.groupSequence;
                if (event.eventKind === 'application') {
                    if (!missingGroupState && event.epoch > localEpoch) {
                        const stopped = await stopAtMissingCommit(event);
                        if (stopped) return stopped;
                    }
                    if (event.retractedAt !== null) {
                        settle(event, drainOutcome(DRAIN_OUTCOMES.SETTLED, 'retracted'));
                        continue;
                    }
                    pending.push(event);
                } else if (event.eventKind === 'mls_commit') {
                    if (missingGroupState) {
                        await unavailable(event, 'group_state_missing');
                        continue;
                    }
                    const commit = normalizeRoomMlsCommitEvent(event);
                    commitCount += 1;
                    const result = await this._withRoomMlsAdvanceLock(roomId, async () => {
                        const flushed = await flush();
                        if (flushed) return flushed;
                        try {
                            const applied = await this._applyRoomConversationMlsCommitExclusive({ commit, scope, worker: lease.worker, lease, operationOwner, commitContext });
                            if (applied?.outcome === 'refused') return applied;
                            const disposition = this._assertRoomOperationLease(lease);
                            if (disposition) return disposition;
                            if (lease.replacementScope === null && applied.localDeviceMember !== false) {
                                const through = settledRetirementCeiling(commit.epoch);
                                if (through >= 0) await lease.worker.retireRoomConversationMlsEpochs({
                                    deviceId: scope.deviceId, roomId, mlsGroupId, throughEpoch: through
                                });
                            }
                            return applied;
                        } catch (error) {
                            if (!ownMailbox) throw error;
                            const disposition = this._assertRoomOperationLease(lease);
                            if (disposition) return disposition;
                            if (lease.actor.isRetirement(error) || lease.actor.isRequestDisposition(error)
                                || this.socketGateway.isOwnedConnectionCancellation(error, lease.connectionLease)) throw error;
                            const failure = classifyDrainFailure(error);
                            if (failure.kind === DRAIN_OUTCOMES.RETRY) throw error;
                            await unavailable(event, failure.code, failure);
                            missingGroupState = true;
                            return failure;
                        }
                    });
                    if (result.kind === DRAIN_OUTCOMES.UNAVAILABLE) {
                        advanceCursor(event.groupSequence);
                        continue;
                    }
                    if (result?.outcome === 'refused') return result;
                    settle(event, drainOutcome(DRAIN_OUTCOMES.SETTLED, 'commit-applied'));
                    if (result.applied === true) appliedCommitCount += 1;
                    localEpoch = requireInteger(result.epoch, 'room catch-up applied epoch');
                    if (result.localDeviceMember === false) return Object.freeze({ ...summary(), localDeviceMember: false });
                    const afterApply = this._assertRoomOperationLease(lease);
                    if (afterApply) return afterApply;
                    advanceCursor(commit.groupSequence);
                } else if (PROTOCOL_CONTROL_EVENT_KINDS.has(event.eventKind)) {
                    if (!missingGroupState && event.epoch > localEpoch) {
                        const stopped = await stopAtMissingCommit(event);
                        if (stopped) return stopped;
                    }
                    const ownerSettlement = event.eventKind === 'owner_role_transition' && lease.replacementScope === null
                        ? await this._settleWalkedOwnerTransition({ event, scope, lease, operationOwner }) : null;
                    if (ownerSettlement?.outcome === 'refused') return ownerSettlement;
                    const result = await this._withRoomMlsAdvanceLock(roomId, async () => {
                        const flushed = await flush();
                        if (flushed) return flushed;
                        const settled = ownerSettlement ?? await this._settleWalkedProtocolControlEvent({ event, scope, lease });
                        if (settled?.outcome === 'refused') return settled;
                        if (settled.status === 'applied') protocolControlAppliedCount += 1;
                        if (settled.status === 'retired') protocolControlRetiredCount += 1;
                        if (settled.status === 'failed') {
                            if (!settled.terminalFailure) skippedFailureEpochs.add(event.epoch);
                            protocolControlFailedCount += 1;
                            this.logger.client.warn('[MLSGroupManager] room catch-up could not settle a protocol-control event', {
                                roomId, eventId: event.eventId, epoch: event.epoch, code: settled.code
                            });
                        }
                        if (ownMailbox && settled.status === 'failed') await unavailable(event, settled.code ?? 'profile_record_unavailable');
                        else settle(event, drainOutcome(DRAIN_OUTCOMES.SETTLED, settled.status));
                        advanceCursor(event.groupSequence);
                        return settled;
                    });
                    if (result?.outcome === 'refused') return result;
                } else {
                    throw new Error('[MLSGroupManager] room catch-up received an unsupported event kind');
                }
            }
        } while (hasMore);
        const flushed = await this._withRoomMlsAdvanceLock(roomId, async () => {
            const settled = await flush();
            if (settled) return settled;
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
            const through = settledRetirementCeiling(Math.min(throughEpoch, localEpoch - 1));
            if (!missingGroupState && lease.replacementScope === null && commitCount === 0 && through >= fromEpoch) await lease.worker.retireRoomConversationMlsEpochs({
                deviceId: scope.deviceId, roomId, mlsGroupId, throughEpoch: through
            });
            return null;
        });
        if (flushed) return flushed;
        const afterFlush = this._assertRoomOperationLease(lease);
        if (afterFlush) return afterFlush;
        if (afterSequence !== null) advanceCursor(afterSequence);
        return summary();
    }

    async _recordRetainedRoomDrain(input, lease, retainedDrain) {
        if (retainedDrain === null) throw new TypeError('Retained history publication requires its drain owner');
        await this.recordRetainedRoomDrain(input, () => this.#retainedRoomDrains.get(input.roomId) === retainedDrain
            && this._isRoomOperationIdentityCurrent(lease));
    }

    async _drainOwnRoomMailbox({ roomId, mlsGroupId, scope, worker, lease, throughEpoch, operationOwner = null, retainedDrain = null }) {
        const before = this._assertRoomOperationLease(lease);
        if (before) return before;
        if (retainedDrain === null) {
            const result = await this.drainRetainedRoomMailbox({ roomId, mlsGroupId, throughEpoch });
            return this._assertRoomOperationLease(lease) ?? result;
        }
        try {
            this.#roomCatchUpCursors.delete(roomId);
            const result = await this._walkRoomMailbox({ roomId, mlsGroupId, scope, fromEpoch: 0, throughEpoch, lease,
                operationOwner, commitContext: 'event-replay', retainedDrain });
            if (result.outcome === 'refused') return result;
            const afterWalk = this._assertRoomOperationLease(lease);
            if (afterWalk) return afterWalk;
            const completed = transitionDrain(retainedDrain.state, { type: DRAIN_EVENTS.FINISH });
            if (completed.status === DRAIN_STATES.WAITING) throw Object.assign(new Error('Earlier messages are still downloading. Try again.'), { code: RETAINED_ROOM_HISTORY_PENDING_CODE });
            await this._recordRetainedRoomDrain({ roomId, unavailableEvents: [], status: drainPresentation(completed).status, code: null }, lease, retainedDrain);
            const afterRecord = this._assertRoomOperationLease(lease);
            if (afterRecord) return afterRecord;
            retainedDrain.state = transitionDrain(retainedDrain.state, { type: DRAIN_EVENTS.FINISH });
            return Object.freeze({ ...result, outcome: 'drained' });
        } catch (error) {
            const disposition = this._assertRoomOperationLease(lease);
            if (disposition) return disposition;
            if (lease.actor.isRetirement(error) || lease.actor.isRequestDisposition(error)
                || this.socketGateway.isOwnedConnectionCancellation(error, lease.connectionLease)) throw error;
            const level = isExpectedPreconditionError(error) ? 'debug' : 'error';
            this.logger.client[level]('[MLSGroupManager] retained room mailbox drain failed', { roomId, code: error.code, error: error.message });
            retainedDrain.state = transitionDrain(retainedDrain.state, { type: DRAIN_EVENTS.FAIL, code: error.code });
            await this._recordRetainedRoomDrain({ roomId, unavailableEvents: [], status: drainPresentation(retainedDrain.state).status, code: error.code ?? RETAINED_ROOM_HISTORY_PENDING_CODE }, lease, retainedDrain);
            return Object.freeze({ outcome: 'pending', roomId, code: error.code ?? null, message: error.message });
        }
    }

    retryRetainedRoomMailbox(roomId) {
        const entry = this.#retainedRoomDrains.get(requireString(roomId, 'roomId'));
        if (!entry) return Promise.resolve(null);
        entry.state = transitionDrain(entry.state, { type: DRAIN_EVENTS.USER_ACTION });
        return this.drainRetainedRoomMailbox(entry.state.request);
    }

    drainRetainedRoomMailbox(room) {
        const request = Object.freeze({ roomId: requireString(room.roomId, 'roomId'), mlsGroupId: requireString(room.mlsGroupId, 'mlsGroupId'),
            throughEpoch: requireInteger(room.throughEpoch, 'throughEpoch'),
            historyEndEventId: room.historyEndEventId == null ? null : requireString(room.historyEndEventId, 'historyEndEventId') });
        let entry = this.#retainedRoomDrains.get(request.roomId);
        if (entry) entry.state = transitionDrain(entry.state, { type: DRAIN_EVENTS.QUEUE, request });
        else {
            entry = { state: createDrain(request), task: null };
            this.#retainedRoomDrains.set(request.roomId, entry);
        }
        if (entry.task) return entry.task;
        if (!readyRoomActorScope(this.getDeviceIdentityManager())) return Promise.resolve(Object.freeze({ outcome: 'pending', roomId: request.roomId }));
        entry.task = Promise.resolve().then(async () => {
            let result = Object.freeze({ outcome: 'refused', roomId: request.roomId });
            while (this.#retainedRoomDrains.get(request.roomId) === entry && entry.state.status === DRAIN_STATES.QUEUED) {
                const connection = this.socketGateway.getState();
                const admission = connection.connectionGeneration === 0
                    ? Object.freeze({ outcome: 'unavailable', reason: 'connection-unavailable' })
                    : this.socketGateway.tryCaptureConnectionLease(connection.connectionGeneration);
                if (admission.outcome === 'unavailable') {
                    entry.state = transitionDrain(entry.state, { type: DRAIN_EVENTS.FAIL, code: 'SOCKET_SEND_UNAVAILABLE', reason: 'temporary-server-failure' });
                    return Object.freeze({ outcome: 'pending', roomId: request.roomId, code: 'SOCKET_SEND_UNAVAILABLE' });
                }
                entry.state = transitionDrain(entry.state, { type: DRAIN_EVENTS.START });
                const next = entry.state.activeRequest;
                const { scope, worker } = this._identity();
                const lease = this._createOwnMailboxDrainLease(next.roomId, { scope, worker, connectionLease: admission.value });
                try {
                    result = await this._drainOwnRoomMailbox({ ...next, scope, worker, lease, retainedDrain: entry });
                } catch (error) {
                    if (lease.actor.isRetirement(error) || lease.actor.isRequestDisposition(error)
                        || this.socketGateway.isOwnedConnectionCancellation(error, lease.connectionLease)) {
                        result = Object.freeze({ outcome: 'refused', roomId: next.roomId });
                    } else throw error;
                }
                if (result.outcome === 'refused' && this.#retainedRoomDrains.get(request.roomId) === entry) {
                    entry.state = transitionDrain(entry.state, { type: DRAIN_EVENTS.FAIL, code: RETAINED_ROOM_HISTORY_PENDING_CODE });
                    await this._recordRetainedRoomDrain({ roomId: next.roomId, unavailableEvents: [], status: drainPresentation(entry.state).status, code: RETAINED_ROOM_HISTORY_PENDING_CODE }, lease, entry);
                    result = Object.freeze({ outcome: 'pending', roomId: next.roomId, code: RETAINED_ROOM_HISTORY_PENDING_CODE });
                }
                this._updateDiagnostics({ lastRetainedRoomDrain: result });
            }
            return result;
        }).catch(error => {
            if (this.#retainedRoomDrains.get(request.roomId) !== entry) return Object.freeze({ outcome: 'refused', roomId: request.roomId });
            entry.state = transitionDrain(entry.state, { type: DRAIN_EVENTS.FAIL, code: error.code });
            const result = Object.freeze({ outcome: 'pending', roomId: request.roomId, code: error.code ?? null, message: error.message });
            this._updateDiagnostics({ lastRetainedRoomDrain: result });
            const level = isExpectedPreconditionError(error) ? 'debug' : 'error';
            this.logger.client[level]('[MLSGroupManager] retained room drain owner failed', { roomId: request.roomId, code: error.code, error: error.message });
            return result;
        }).finally(() => {
            if (this.#retainedRoomDrains.get(request.roomId) === entry) {
                entry.task = null;
                if (mayDetach(entry.state)) this.#retainedRoomDrains.delete(request.roomId);
                else if (entry.state.status === DRAIN_STATES.QUEUED) return this.drainRetainedRoomMailbox(entry.state.request);
            }
        });
        return entry.task;
    }

    async catchUpRoomConversationMls(roomId, options = {}) {
        return await this._roomActor(requireString(roomId, 'roomId')).requestCatchUp(Object.freeze({ ...options }));
    }

    async _catchUpRoomConversationMls(roomId, options = {}, retainedOperation = null) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const disposition = this._roomOperationDisposition(retainedOperation?.lease);
        if (disposition) return disposition;
        const reason = requireString(options.reason || 'room-mls-catch-up', 'room MLS catch-up reason');
        this.logger.client.debug?.('[MLSGroupManager] room mailbox catch-up requested', { roomId: normalizedRoomId, reason });
        const { scope, worker } = retainedOperation || this._identity();
        const lease = retainedOperation?.lease || this._createRoomOperationLease(normalizedRoomId, { scope, worker, connectionLease: options.connectionLease });
        const operation = retainedOperation || { scope, worker, lease, owner: null };
        const assertLease = () => this._assertRoomOperationLease(lease);
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        const result = await this.getRoomConversationMlsState(normalizedRoomId, operation);
        if (result.outcome === 'refused') return result;
        let state = result.value;
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        let local = state.group
            ? await this._readLocalGroupState({
                worker,
                deviceId: scope.deviceId,
                roomId: normalizedRoomId,
                mlsGroupId: state.group.mlsGroupId
            })
            : null;
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        if (!state.group || local?.hasGroupState !== true) {
            const ensured = await this._ensureRoomConversationGroup(normalizedRoomId, { reason }, operation);
            if (ensured.outcome === 'refused') return ensured;
            state = this.getCachedRoomConversationMlsState(normalizedRoomId);
            if (!state?.group) {
                throw createRoomMlsError('room MLS group is unavailable after catch-up');
            }
            local = await this._readLocalGroupState({
                worker,
                deviceId: scope.deviceId,
                roomId: normalizedRoomId,
                mlsGroupId: state.group.mlsGroupId
            });
            if (local?.hasGroupState !== true) {
                throw createLocalRoomMlsStateLostError({
                    roomId: normalizedRoomId,
                    mlsGroupId: state.group.mlsGroupId,
                    reason: 'catch-up-local-group-state-missing'
                });
            }
        }
        const localEpoch = requireInteger(local.epoch, 'hasGroupState.epoch');
        const retained = requireArray(local.retainedEpochs, 'hasGroupState.retainedEpochs');
        const walkFromEpoch = retained.length > 0 ? Math.min(retained[0], localEpoch) : localEpoch;
        const throughEpoch = options.includeCurrentEpoch === true ? state.group.epoch : state.group.epoch - 1;
        if (walkFromEpoch <= throughEpoch) {
            const walk = await this._walkRoomMailbox({ commitContext: 'room-state',
                roomId: normalizedRoomId,
                mlsGroupId: state.group.mlsGroupId,
                scope,
                operationOwner: operation.owner,
                fromEpoch: walkFromEpoch,
                throughEpoch,
                lease
            });
            if (walk.outcome === 'refused') return walk;
            if (walk.reachedEpoch === localEpoch && Math.min(walk.latestEpoch, throughEpoch + 1) > localEpoch) {
                throw createLocalRoomMlsStateLostError({
                    roomId: normalizedRoomId,
                    mlsGroupId: state.group.mlsGroupId,
                    reason: `catch-up-leaf-not-active-at-epoch-${localEpoch}-server-epoch-${walk.latestEpoch}`
                });
            }
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
        }
        const currentState = await this._verifyLocalMlsRsGroupEpoch({ worker, scope, state, reason, lease, operationOwner: operation.owner });
        if (currentState?.outcome === 'refused') return currentState;
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        return roomMlsStateAvailable(Object.freeze({
            source: this.source,
            roomId: normalizedRoomId,
            reason,
            group: currentState.group,
            state: currentState
        }));
    }

    requestRoomLeafRemoval(serverProfileId, roomId) {
        const normalizedServerProfileId = requireString(serverProfileId, 'serverProfileId');
        const normalizedRoomId = requireString(roomId, 'roomId');
        if (!this.#leafRemovalDemand.has(normalizedServerProfileId)) this.#leafRemovalDemand.set(normalizedServerProfileId, new Map());
        this.#leafRemovalDemand.get(normalizedServerProfileId).set(normalizedRoomId, Object.freeze({ serverProfileId: normalizedServerProfileId, roomId: normalizedRoomId }));
        const readyScope = readyRoomActorScope(this.getDeviceIdentityManager());
        if (readyScope?.serverProfileId !== normalizedServerProfileId) {
            this.logger.client.debug?.('[MLSGroupManager] Room leaf removal waits for its device identity', {
                serverProfileId: normalizedServerProfileId, roomId: normalizedRoomId, readyServerProfileId: readyScope?.serverProfileId ?? null
            });
            return;
        }
        this.roomActor(normalizedServerProfileId, normalizedRoomId).post({ type: 'LeafRemovalRequired' });
    }

    _postRoomLeafRemovalDemand() {
        if (this.#leafRemovalDemand.size === 0) return;
        const { serverProfileId } = this.getDeviceIdentityManager().getReadyScope();
        const roomIds = [...(this.#leafRemovalDemand.get(serverProfileId)?.keys() ?? [])];
        for (const roomId of roomIds) this.roomActor(serverProfileId, roomId).post({ type: 'LeafRemovalRequired' });
    }

    _settleRoomLeafRemovalDemand(serverProfileId, roomId, demand) {
        const rooms = this.#leafRemovalDemand.get(serverProfileId);
        if (!demand || rooms?.get(roomId) !== demand) return;
        rooms.delete(roomId);
        if (rooms.size === 0) this.#leafRemovalDemand.delete(serverProfileId);
    }

    async runRoomLeafRemovalOp(serverProfileId, roomId, lease) {
        const demand = this.#leafRemovalDemand.get(serverProfileId)?.get(roomId) ?? null;
        const origin = lease;
        const connectionLease = lease.connectionLease;
        let result = null;
        let error = null;
        try {
            const owner = this._createRoomOperationOwner(lease);
            result = owner.outcome === 'refused' ? owner
                : await this._trackRoomOperationRoot(owner, this._runPendingRoomLeafRemovals(roomId, { lease, owner }));
        } catch (caught) {
            error = caught;
        }
        const disposition = lease.actor.retirementDispositionFor(lease.tenure);
        const outcome = error ? this._classifyPendingRoomLeafRemovalFailure(error, { connectionLease, origin, roomId })
            : disposition?.kind === 'membership' ? 'executor-access-lost'
            : disposition?.kind === 'reset' ? 'superseded'
            : result?.outcome === 'refused' ? 'executor-access-lost'
            : 'done';
        if (outcome === 'done' || outcome === 'executor-access-lost') this._settleRoomLeafRemovalDemand(serverProfileId, roomId, demand);
        const settled = Object.freeze({
            roomId,
            outcome,
            removedCount: result?.removedCount ?? null,
            satisfiedCount: result?.satisfiedCount ?? null,
            drainedCount: result?.drainedCount ?? null,
            code: result?.outcome === 'refused' ? result.code : error?.code ?? null,
            error: error ? (error.message || String(error)) : null,
            cause: error
        });
        return settled;
    }

    _classifyPendingRoomLeafRemovalFailure(error, { connectionLease, origin }) {
        if (isRoomCaptureCancellation(error)) return 'superseded';
        if (connectionLease && this.socketGateway.isOwnedConnectionCancellation(error, connectionLease)) return 'connection-cancelled';
        if (connectionLease && error?.code === 'E2EE_AUTHORITY_TRANSITION_UNRESOLVED' && this.socketGateway.isOwnedConnectionCancellation(error.cause, connectionLease)) return 'connection-cancelled';
        if (error?.code === 'E2EE_ROOM_STATE_PAGE_CHANGED') return 'page-changed';
        return 'failed';
    }

    async _runPendingRoomLeafRemovals(roomId, { lease, owner }) {
        const { scope, worker, connectionLease } = lease;
        let removedCount = 0;
        let satisfiedCount = 0;
        let drainedCount = 0;
        let previousPending = null;
        let previousAllSatisfied = false;
        while (true) {
            {
                const disposition = this._assertRoomOperationLease(lease);
                if (disposition) return disposition;
            }
            const stateReadResult = await this._fetchAndCacheRoomConversationMlsState(roomId, { scope, lease, owner });
            if (stateReadResult.outcome === 'refused') return stateReadResult;
            const state = stateReadResult.value;
            const pendingSelfLeaves = state.pendingSelfLeaves;
            const pending = state.pendingLeafRemovals.filter((entry) => entry.deviceId !== scope.deviceId);
            if (pending.length === 0 && pendingSelfLeaves.length === 0) return Object.freeze({ roomId, removedCount, satisfiedCount, drainedCount });
            const pendingKey = canonicalAuthorityJson({ pending, pendingSelfLeaves });
            if (previousAllSatisfied && pendingKey === previousPending) {
                throw Object.assign(createRoomMlsError('room leaf removal grant predicate disagrees with the pending list'), { code: 'E2EE_ROOM_LEAF_REMOVAL_INVARIANT' });
            }
            previousPending = pendingKey;
            previousAllSatisfied = true;
            for (const leave of pendingSelfLeaves) {
                const outcome = await this._drainRoomConversationMemberSelfRemove({ roomId, pendingSelfRemoveIds: leave.pendingSelfRemoveIds }, { scope, worker, lease, owner });
                if (outcome.outcome === 'refused') return outcome;
                if (outcome.satisfied) {
                    satisfiedCount += 1;
                } else {
                    drainedCount += 1;
                    previousAllSatisfied = false;
                }
            }
            for (const entry of pending) {
                const outcome = await this._removeRevokedDeviceFromRoomConversation({
                    roomId, targetDeviceId: entry.deviceId, connectionLease
                }, { scope, worker, lease, owner });
                if (outcome.outcome === 'refused') return outcome;
                if (outcome.satisfied) {
                    satisfiedCount += 1;
                } else {
                    removedCount += 1;
                    previousAllSatisfied = false;
                }
            }
        }
    }

    requestAccountDeletionRoomLeafRemoval({ roomId, targetUserId } = {}) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        requireString(targetUserId, 'targetUserId');
        this.requestRoomLeafRemoval(this._identity().scope.serverProfileId, normalizedRoomId);
    }

    async _bootstrapRoomConversationGroup({
        roomId,
        scope,
        worker,
        onStage = null,
        admissionAuthorizationRequired = false,
        expectedMlsGroupId = null,
        admissionAuthorizationId = null,
        operationOwner
    }) {
        if (typeof admissionAuthorizationRequired !== 'boolean') {
            throw createRoomMlsError('room MLS bootstrap admission authorization requirement must be boolean');
        }
        const normalizedExpectedMlsGroupId = expectedMlsGroupId === null
            ? null
            : requireString(expectedMlsGroupId, 'expectedMlsGroupId');
        const normalizedAdmissionAuthorizationId = admissionAuthorizationId === null
            ? null
            : requireString(admissionAuthorizationId, 'admissionAuthorizationId');
        if (
            (normalizedExpectedMlsGroupId === null) !== (normalizedAdmissionAuthorizationId === null)
            || (!admissionAuthorizationRequired && normalizedAdmissionAuthorizationId !== null)
        ) {
            throw createRoomMlsError('room MLS bootstrap authorization intent is inconsistent');
        }
        const lease = requirePlainObject(operationOwner, 'operationOwner').lease;
        const assertLease = () => this._assertRoomOperationLease(lease);
        const setStage = (stage) => {
            onStage?.(stage);
        };
        const turn = await this._acquireRoomAuthorityTurn({
            roomId, operationId: crypto.randomUUID(), intentKind: 'room_enrollment',
            target: { authorizationId: normalizedAdmissionAuthorizationId, localStateLost: false }, lease, owner: operationOwner
        });
        if (turn.outcome === 'refused') return turn;
        if (turn.transition.executionKind !== 'room_bootstrap') {
            const stateReadResult = await this._fetchAndCacheRoomConversationMlsState(roomId, { scope, worker, lease, owner: operationOwner });
            if (stateReadResult.outcome === 'refused') return stateReadResult;
            const state = stateReadResult.value;
            if (turn.transition.executionKind === 'room_external_join') {
                try {
                    return await this._joinRoomConversationGroup({ state, scope, worker, operationOwner, onStage, authorityTurn: turn });
                } catch (error) {
                    return await this._settleOwnedRoomAuthorityPrepareRejection(turn, error, 'e2eePrepareRoomConversationExternalJoin');
                }
            }
            if (turn.transition.executionKind !== 'room_enrollment_satisfied' || turn.transition.state !== 'committed') {
                throw turn.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
            }
            await this._assertLocalMlsRsGroupCurrent({ worker, scope, state, lease, operationOwner });
            await this._recordVerifiedRoomEpoch({ state, worker, scope, assertCurrent: assertLease });
            return this._cacheGroup(state.group, lease);
        }
        let prepared = null;
        try {
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            prepared = await this._request('e2eePrepareCreateRoomConversationMls', {
                ...this._base(scope),
                roomId,
                requesterDeviceId: scope.deviceId,
                authorizationId: normalizedAdmissionAuthorizationId,
                clientEventId: turn.operationId
            }, RESPONSE_EVENTS.createPrepared, lease, operationOwner);
            if (prepared.outcome === 'refused') return prepared;
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            requireExactObject(prepared, CREATE_PREPARED_FIELDS, 'e2eeRoomConversationMlsCreatePrepared');
            if (
                normalizedExpectedMlsGroupId !== null
                && requireString(prepared.mlsGroupId, 'createPrepared.mlsGroupId')
                    !== normalizedExpectedMlsGroupId
            ) {
                throw createRoomMlsError('room MLS create prepare changed the reserved MLS group');
            }
        } catch (error) {
            return await this._settleOwnedRoomAuthorityPrepareRejection(turn, error, 'e2eePrepareCreateRoomConversationMls');
        }
        const rawBootstrap = (async () => {
            let local = null;
            try {
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            setStage('verify-create-admission-authorization');
            const preparedAdmission = normalizePreparedRoomAdmissionAuthorization(prepared, {
                authorizationId: normalizedAdmissionAuthorizationId,
                fieldName: 'e2eeRoomConversationMlsCreatePrepared'
            });
            const preparedContext = preparedAdmission.preparedContext;
            if (
                preparedContext.groupContext.admissionAuthorizationRequired
                    !== admissionAuthorizationRequired
            ) {
                throw createRoomMlsError(
                    'prepared room MLS group admission authorization requirement does not match local create intent'
                );
            }
            let admissionVerification = null;
            if (admissionAuthorizationRequired) {
                const admissionAad = normalizeRoomAdmissionAuthenticatedData(
                    prepared.authenticatedData,
                    {
                        serverProfileId: scope.serverProfileId,
                        roomId,
                        mlsGroupId: preparedAdmission.mlsGroupId,
                        groupSequence: 1,
                        epoch: 0,
                        senderUserId: scope.userId,
                        senderDeviceId: scope.deviceId,
                        clientEventId: prepared.clientEventId
                    },
                    preparedAdmission.roomAdmissionAuthorization
                );
                admissionVerification = await this._verifyRoomAdmissionAuthorizationEvidence({
                    worker,
                    operation: { scope, worker, lease, owner: operationOwner },
                    evidence: preparedAdmission.roomAdmissionAuthorization,
                    identityAuthority: preparedContext.identityAuthority,
                    expectedRoomId: roomId,
                    expectedMlsGroupId: preparedAdmission.mlsGroupId,
                    expectedAuthorizationId: normalizedAdmissionAuthorizationId,
                    expectedTargetUserId: scope.userId,
                    expectedTargetMembershipGeneration: 1,
                    expectedAuthorizationHash: admissionAad.admissionAuthorizationHash,
                    expectedOwnerAuthorityGroup: {
                        roomId,
                        mlsGroupId: preparedAdmission.mlsGroupId,
                        createdByDeviceId: scope.deviceId
                    }
                });
                setStage('prepare-local-bootstrap');
            }
            const bootstrapInput = {
                creatorDeviceId: scope.deviceId,
                roomId,
                mlsGroupId: requireString(prepared.mlsGroupId, 'createPrepared.mlsGroupId'),
                groupContext: preparedContext.groupContext,
                identityAuthority: requirePlainObject(preparedContext.identityAuthority, 'preparedContext.identityAuthority'),
                authenticatedData: requireString(prepared.authenticatedData, 'createPrepared.authenticatedData'),
                roomAdmissionAuthorization: preparedAdmission.roomAdmissionAuthorization,
                roomAdmissionAuthorizationVerificationContext:
                    admissionVerification?.verificationContext ?? null
            };
            try {
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                local = await this._invokeRoomAuthorityNative(prepared.clientEventId, worker, 'prepareRoomConversationMlsBootstrap', bootstrapInput);
            } catch (error) {
                if (this.socketGateway.isOwnedConnectionCancellation(error, lease.connectionLease)) throw error;
                const wrapped = createRoomMlsContextError(
                    `[MLSGroupManager] prepareRoomConversationMlsBootstrap failed for roomId=${roomId} ` +
                    `keys=${describeObjectKeys(bootstrapInput)} identityAuthorityKeys=${describeObjectKeys(bootstrapInput.identityAuthority)}: ` +
                    `${describeAuthorityDevice(bootstrapInput.identityAuthority)}: ` +
                    `${error?.message || String(error)}`,
                    error
                );
                throw wrapped;
            }
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            setStage('commit-create');
            let created = null;
            try {
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                created = await this._request('e2eeCommitCreateRoomConversationMls', {
                    ...this._base(scope),
                    roomId,
                    creatorDeviceId: scope.deviceId,
                    authorizationId: normalizedAdmissionAuthorizationId,
                    mlsGroupId: requireString(local.mlsGroupId, 'bootstrap.mlsGroupId'),
                    groupInfo: requireString(local.groupInfo, 'bootstrap.groupInfo'),
                    ratchetTree: requireNullableString(local.ratchetTree, 'bootstrap.ratchetTree'),
                    clientEventId: requireString(prepared.clientEventId, 'createPrepared.clientEventId'),
                    bootstrapCommit: requireString(local.bootstrapCommit, 'bootstrap.bootstrapCommit'),
                    externalJoinGroupInfo: requireString(local.externalJoinGroupInfo, 'bootstrap.externalJoinGroupInfo'),
                    authenticatedData: requireString(prepared.authenticatedData, 'createPrepared.authenticatedData')
                }, RESPONSE_EVENTS.created, lease, operationOwner);
                if (created.outcome === 'refused') return created;
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
            } catch (error) {
                throw error;
            }
            const event = normalizeRoomMlsCommitEvent(created.event);
            if (
                event.roomId !== roomId
                || event.mlsGroupId !== requireString(local.mlsGroupId, 'bootstrap.mlsGroupId')
                || event.senderUserId !== scope.userId
                || event.senderDeviceId !== scope.deviceId
                || event.authenticatedData !== prepared.authenticatedData
            ) {
                throw createRoomMlsError('created room MLS event does not match the locally prepared bootstrap');
            }
            if (admissionAuthorizationRequired) {
                const createdAdmissionAad = normalizeRoomAdmissionAuthenticatedData(
                    event.authenticatedData,
                    {
                        serverProfileId: event.serverProfileId,
                        roomId: event.roomId,
                        mlsGroupId: event.mlsGroupId,
                        groupSequence: event.groupSequence,
                        epoch: event.epoch,
                        senderUserId: event.senderUserId,
                        senderDeviceId: event.senderDeviceId,
                        clientEventId: event.clientEventId
                    },
                    event.roomAdmissionAuthorization
                );
                if (
                    createdAdmissionAad.admissionAuthorizationId !== normalizedAdmissionAuthorizationId
                    || event.roomAdmissionAuthorization?.canonicalHash
                        !== preparedAdmission.roomAdmissionAuthorization.canonicalHash
                ) {
                    throw createRoomMlsError('created room MLS event changed its owner admission authorization');
                }
            } else if (event.roomAdmissionAuthorization !== null) {
                throw createRoomMlsError('public/RBAC room create must not carry private-room authorization');
            }
            setStage('finalize-create');
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            await this._finalizeRoomMlsPendingStateAndRecordEpoch({
                worker,
                finalize: {
                    pendingStateId: requireString(local.pendingStateId, 'bootstrap.pendingStateId'),
                    deviceId: scope.deviceId,
                    roomId,
                    mlsGroupId: requireString(local.mlsGroupId, 'bootstrap.mlsGroupId'),
                    acceptedEpoch: requireInteger(created.group?.epoch, 'created.group.epoch')
                },
                identityAuthority: preparedContext.identityAuthority,
                assertCurrent: assertLease
            });
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            this._updateDiagnostics({
                bootstrapCount: this._diagnostics.bootstrapCount + 1,
                lastError: null
            });
            const canonicalDeltaHash = await sha256Base64Url(
                base64UrlDecode(event.mlsMessage, 'created.event.mlsMessage')
            );
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            this._lastBootstrapByRoomId.set(roomId, Object.freeze({
                eventId: event.eventId,
                canonicalDeltaHash
            }));
            setStage('cache-created-group');
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            return this._cacheGroup(normalizeGroup(created.group), lease);
            } finally {
                await this._settleRetiredRoomAuthorityTurn(turn);
            }
        })();
        return await this._trackRoomOperationTask(operationOwner, rawBootstrap);
    }

    async _joinRoomConversationGroupOwned({
        state,
        scope,
        worker,
        onStage = null,
        operationOwner,
        localStateLost = false
    }) {
        const lease = requirePlainObject(operationOwner, 'operationOwner').lease;
        const assertLease = () => this._assertRoomOperationLease(lease);
        const setStage = (stage) => {
            onStage?.(stage);
        };
        const rawJoin = (async () => {
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            const joined = await this._joinRoomConversationGroup({
                state, scope, worker, operationOwner, onStage: setStage, localStateLost
            });
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            return joined;
        })();
        return await this._trackRoomOperationTask(operationOwner, rawJoin);
    }

    async preparePendingPrivateRoomInvite({ roomId, authorizationId } = {}, { lease, owner }) {
        const normalizedAuthorizationId = requireString(authorizationId, 'authorizationId');
        const { scope } = this._identity();
        let prepared;
        try {
            prepared = await this._request('e2eePrepareRoomConversationPendingAddExternalJoin', {
                ...this._base(scope),
                roomId: requireString(roomId, 'roomId'),
                authorizationId: normalizedAuthorizationId,
                joinerDeviceId: scope.deviceId,
                clientEventId: crypto.randomUUID()
            }, RESPONSE_EVENTS.pendingAddJoinPrepared, lease, owner);
        } catch (error) {
            if (error?.code !== CONVERSATION_ACCESS_DENIED_CODE || !lease.actor.isRequestRefusal(error)) throw error;
            return roomMlsStateRefused(error.code);
        }
        if (prepared.outcome === 'refused') return prepared;
        return normalizeRoomAdmissionJoinPreparedResponse(prepared, {
            authorizationId: normalizedAuthorizationId,
            joinerDeviceId: scope.deviceId
        });
    }

    async joinPendingPrivateRoomInvite({ roomId, authorizationId, onStage = null } = {}) {
        const normalizedAuthorizationId = requireString(authorizationId, 'authorizationId');
        const setStage = (stage) => {
            onStage?.(stage);
        };
        setStage('retire-local-membership-loss-state-before-room-admission');
        this.retireRoomStateForMembershipLoss({ roomId: requireString(roomId, 'roomId') });
        const admission = this._roomCreatorAdmission(roomId);
        if (admission) {
            const disposition = await admission;
            if (disposition) return disposition;
        }
        const { scope, worker } = this._identity();
        const lease = this._createRoomOperationLease(requireString(roomId, 'roomId'), { scope, worker });
        const owner = this._createRoomOperationOwner(lease);
        if (owner.outcome === 'refused') return owner;
        const assertLease = () => this._assertRoomOperationLease(lease);
        const rawJoin = (async () => {
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            const prepared = await this.preparePendingPrivateRoomInvite({
                roomId: requireString(roomId, 'roomId'), authorizationId: normalizedAuthorizationId
            }, { lease, owner });
            if (prepared.outcome === 'refused') return prepared;
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            const preparedGroup = normalizeGroup(prepared.group);
            const preparedContext = requirePlainObject(prepared.preparedContext, 'pendingAddPrepared.preparedContext');
            const normalizedPreparedContext = normalizePreparedContext(preparedContext);
            if (normalizedPreparedContext.groupContext.admissionAuthorizationRequired !== true) {
                throw createRoomMlsError('private-room invite prepared a group without admission authorization');
            }
            const admissionAad = normalizeRoomAdmissionAuthenticatedData(
                prepared.authenticatedData,
                {
                    serverProfileId: scope.serverProfileId,
                    roomId: prepared.roomId,
                    mlsGroupId: prepared.mlsGroupId,
                    groupSequence: prepared.groupSequence,
                    epoch: prepared.epoch,
                    senderUserId: scope.userId,
                    senderDeviceId: scope.deviceId,
                    clientEventId: prepared.clientEventId
                },
                prepared.roomAdmissionAuthorization
            );
            setStage('validate-room-admission-external-join-info');
            await this._validateExternalJoinInfo({
                worker,
                externalJoinInfo: normalizeExternalJoinInfo(prepared.externalJoinInfo),
                preparedContext: normalizedPreparedContext,
                expectedGroup: preparedGroup
            });
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            setStage('verify-room-admission-authorization');
            const admissionVerification = await this._verifyRoomAdmissionAuthorizationEvidence({
                worker,
                evidence: prepared.roomAdmissionAuthorization,
                identityAuthority: normalizedPreparedContext.identityAuthority,
                expectedRoomId: prepared.roomId,
                expectedMlsGroupId: prepared.mlsGroupId,
                expectedAuthorizationId: normalizedAuthorizationId,
                expectedTargetUserId: requireString(scope.userId, 'scope.userId'),
                expectedAuthorizationHash: admissionAad.admissionAuthorizationHash,
                expectedOwnerAuthorityGroup: preparedGroup,
                genesisCreatorDevice: prepared.genesisCreatorDevice ?? null
            });
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            setStage('detach-stale-local-group');
            const staleLocal = await this._readLocalGroupState({
                worker, deviceId: scope.deviceId, roomId: prepared.roomId, mlsGroupId: prepared.mlsGroupId
            });
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            if (staleLocal?.hasGroupState === true) {
                await this._detachRoomConversationMlsState({ worker, deviceId: scope.deviceId, roomId: prepared.roomId, reason: 'room-admission-stale-local-group' });
            }
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            const externalJoinInput = {
                deviceId: scope.deviceId,
                roomId: prepared.roomId,
                externalJoinGroupInfo: requireString(prepared.externalJoinInfo.groupInfo, 'pendingAddPrepared.externalJoinInfo.groupInfo'),
                ratchetTree: requireNullableString(prepared.externalJoinInfo.ratchetTree, 'pendingAddPrepared.externalJoinInfo.ratchetTree'),
                identityAuthority: requirePlainObject(preparedContext.identityAuthority, 'pendingAddPrepared.preparedContext.identityAuthority'),
                authenticatedData: requireString(prepared.authenticatedData, 'pendingAddPrepared.authenticatedData'),
                roomAdmissionAuthorization: prepared.roomAdmissionAuthorization,
                roomAdmissionAuthorizationVerificationContext:
                    admissionVerification.verificationContext,
                resyncLeafIndex: null
            };
            let local = null;
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            try {
                setStage('prepare-local-room-admission-external-join');
                local = await this._invokeRoomAuthorityNative(prepared.clientEventId, worker, 'prepareRoomConversationMlsExternalJoin', externalJoinInput);
            } catch (error) {
                const wrapped = createRoomMlsContextError(
                    `[MLSGroupManager] room admission prepareRoomConversationMlsExternalJoin failed ` +
                    `authorizationId=${normalizedAuthorizationId} roomId=${prepared.roomId}: ${error?.message || String(error)}`,
                    error
                );
                throw wrapped;
            }
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            try {
                setStage('commit-room-admission-external-join');
                await this._request('e2eeCommitRoomConversationPendingAddExternalJoin', {
                    ...this._base(scope),
                    roomId: prepared.roomId,
                    authorizationId: normalizedAuthorizationId,
                    joinerDeviceId: scope.deviceId,
                    mlsGroupId: requireString(prepared.mlsGroupId, 'pendingAddPrepared.mlsGroupId'),
                    groupSequence: requireInteger(prepared.groupSequence, 'pendingAddPrepared.groupSequence'),
                    epoch: requireInteger(prepared.epoch, 'pendingAddPrepared.epoch'),
                    clientEventId: requireString(prepared.clientEventId, 'pendingAddPrepared.clientEventId'),
                    mlsMessage: requireString(local.externalCommit, 'pendingAddExternalJoin.externalCommit'),
                    externalJoinGroupInfo: requireString(local.externalJoinGroupInfo, 'pendingAddExternalJoin.externalJoinGroupInfo'),
                    ratchetTree: requireString(local.ratchetTree, 'pendingAddExternalJoin.ratchetTree'),
                    authenticatedData: requireString(prepared.authenticatedData, 'pendingAddPrepared.authenticatedData')
                }, RESPONSE_EVENTS.pendingAddJoinCommitted, lease, owner);
            } catch (error) {
                if (error?.code === 'E2EE_AUTHORITY_TRANSITION_UNRESOLVED') throw error;
                setStage('discard-failed-room-admission-external-join');
                try {
                    await this._settleRetiredRoomAuthorityTurn(this.#roomAuthorityTurns.get(prepared.clientEventId));
                } catch (discardError) {
                    this._recordError(discardError);
                    throw createExternalJoinDiscardAggregateError({
                        roomId: prepared.roomId,
                        commitError: error,
                        discardError
                    });
                }
                throw error;
            }
            setStage('finalize-room-admission-external-join');
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            await this._finalizeRoomMlsPendingStateAndRecordEpoch({
                worker,
                finalize: {
                    pendingStateId: requireString(local.pendingStateId, 'pendingAddExternalJoin.pendingStateId'),
                    deviceId: scope.deviceId,
                    roomId: prepared.roomId,
                    mlsGroupId: requireString(local.mlsGroupId, 'pendingAddExternalJoin.mlsGroupId'),
                    acceptedEpoch: requireInteger(local.nextEpoch, 'pendingAddExternalJoin.nextEpoch')
                },
                identityAuthority: normalizedPreparedContext.identityAuthority,
                assertCurrent: assertLease
            });
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            this._updateDiagnostics({ lastError: null });
            setStage('refresh-after-room-admission-external-join');
            const refreshedReadResult = await this._fetchAndCacheRoomConversationMlsState(prepared.roomId, { scope, lease, owner });
            if (refreshedReadResult.outcome === 'refused') return refreshedReadResult;
            const refreshed = refreshedReadResult.value;
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            return this._cacheGroup(refreshed.group, lease);
        })();
        return await this._trackRoomOperationRoot(owner, rawJoin);
    }

    async removeRoomConversationMember({ roomId, targetUserId, onStage = null } = {}) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const normalizedTargetUserId = requireString(targetUserId, 'targetUserId');
        const admission = this._roomCreatorAdmission(normalizedRoomId);
        if (admission) {
            const disposition = await admission;
            if (disposition) return disposition;
        }
        const { scope, worker } = this._identity();
        const setStage = (stage) => {
            onStage?.(stage);
        };
        const lease = this._createRoomOperationLease(normalizedRoomId, { scope, worker });
        const owner = this._createRoomOperationOwner(lease);
        if (owner.outcome === 'refused') return owner;
        const assertLease = () => this._assertRoomOperationLease(lease);
        const rawRemove = (async () => {
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            const base = this._base(scope);
            let prepared = null;
            let preparedContext = null;
            let targetLeafIndexes = null;
            let local = null;
            {
                setStage('catch-up-before-member-remove');
                const caughtUp = await this.catchUpRoomConversationMls(normalizedRoomId, { reason: 'pre-member-remove', includeCurrentEpoch: true, operationOwner: owner });
                if (caughtUp.outcome === 'refused') return caughtUp;
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                setStage('prepare-member-remove');
                prepared = await this._request('e2eePrepareRoomConversationMemberRemove', {
                    ...base,
                    roomId: normalizedRoomId,
                    ownerDeviceId: scope.deviceId,
                    targetUserId: normalizedTargetUserId,
                    clientEventId: crypto.randomUUID()
                }, RESPONSE_EVENTS.memberRemovePrepared, lease, owner);
                if (prepared.outcome === 'refused') return prepared;
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                preparedContext = normalizePreparedContext(
                    requirePlainObject(prepared.preparedContext, 'memberRemovePrepared.preparedContext')
                );
                targetLeafIndexes = Array.isArray(prepared.targetLeafIndexes)
                    ? prepared.targetLeafIndexes.map((leafIndex, index) => requireInteger(leafIndex, `memberRemovePrepared.targetLeafIndexes[${index}]`))
                    : [];
                if (targetLeafIndexes.length === 0) {
                    throw createRoomMlsError('member remove prepare returned no target leaves');
                }
                try {
                    setStage('stage-local-member-remove');
                    local = await this._invokeRoomAuthorityNative(prepared.clientEventId, worker, 'stageRoomConversationMlsDirectRemoveNoCache', {
                        deviceId: scope.deviceId,
                        roomId: normalizedRoomId,
                        mlsGroupId: requireString(prepared.mlsGroupId, 'memberRemovePrepared.mlsGroupId'),
                        removeLeafIndexes: targetLeafIndexes,
                        authenticatedData: requireString(prepared.authenticatedData, 'memberRemovePrepared.authenticatedData'),
                        identityAuthority: preparedContext.identityAuthority
                    });
                } catch (error) {
                    const wrapped = createRoomMlsContextError(
                        `[MLSGroupManager] stageRoomConversationMlsDirectRemoveNoCache failed ` +
                        `roomId=${normalizedRoomId} targetUserId=${normalizedTargetUserId}: ${error?.message || String(error)}`,
                        error
                    );
                    throw wrapped;
                }
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                try {
                    setStage('commit-member-remove');
                    await this._request('e2eeCommitRoomConversationMemberRemove', {
                        ...base,
                        roomId: normalizedRoomId,
                        ownerDeviceId: scope.deviceId,
                        targetUserId: normalizedTargetUserId,
                        mlsGroupId: requireString(prepared.mlsGroupId, 'memberRemovePrepared.mlsGroupId'),
                        groupSequence: requireInteger(prepared.groupSequence, 'memberRemovePrepared.groupSequence'),
                        epoch: requireInteger(prepared.epoch, 'memberRemovePrepared.epoch'),
                        clientEventId: requireString(prepared.clientEventId, 'memberRemovePrepared.clientEventId'),
                        mlsMessage: requireString(local.mlsMessage, 'memberRemove.mlsMessage'),
                        externalJoinGroupInfo: requireString(local.externalJoinGroupInfo, 'memberRemove.externalJoinGroupInfo'),
                        ratchetTree: requireString(local.ratchetTree, 'memberRemove.ratchetTree'),
                        authenticatedData: requireString(prepared.authenticatedData, 'memberRemovePrepared.authenticatedData')
                    }, RESPONSE_EVENTS.memberRemoved, lease, owner);
                } catch (error) {
                    if (error?.code === 'E2EE_AUTHORITY_TRANSITION_UNRESOLVED') throw error;
                    setStage('discard-failed-member-remove');
                    try {
                        await this._settleRetiredRoomAuthorityTurn(this.#roomAuthorityTurns.get(prepared.clientEventId));
                    } catch (discardError) {
                        this._recordError(discardError);
                        throw new AggregateError([error, discardError], '[MLSGroupManager] member remove commit failed and pending-state discard failed');
                    }
                    throw error;
                }
            }
            setStage('finalize-member-remove');
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            await this._finalizeRoomMlsPendingStateAndRecordEpoch({
                worker,
                finalize: {
                    pendingStateId: requireString(local.pendingStateId, 'memberRemove.pendingStateId'),
                    deviceId: scope.deviceId,
                    roomId: normalizedRoomId,
                    mlsGroupId: requireString(local.mlsGroupId, 'memberRemove.mlsGroupId'),
                    acceptedEpoch: requireInteger(local.nextEpoch, 'memberRemove.nextEpoch')
                },
                identityAuthority: preparedContext.identityAuthority,
                assertCurrent: assertLease
            });
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            this._updateDiagnostics({
                lastError: null
            });
            setStage('refresh-after-member-remove');
            const refreshedReadResult = await this._fetchAndCacheRoomConversationMlsState(normalizedRoomId, { scope, lease, owner });
            if (refreshedReadResult.outcome === 'refused') return refreshedReadResult;
            const refreshed = refreshedReadResult.value;
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            return this._cacheGroup(refreshed.group, lease);
        })();
        return await this._trackRoomOperationRoot(owner, rawRemove);
    }

    async removeRevokedDeviceFromRoomConversation(options = {}) {
        const admission = this._roomCreatorAdmission(options.roomId);
        if (admission) {
            const disposition = await admission;
            if (disposition) return disposition;
        }
        return await this._removeRevokedDeviceFromRoomConversation(options);
    }

    async _catchUpBeforeDeviceRemoveTurn(roomId, operation) {
        const { lease } = operation;
        try {
            return await this._catchUpRoomConversationMls(roomId, { reason: 'pre-device-remove-drain', includeCurrentEpoch: true }, operation);
        } catch (error) {
            if (lease.actor.isRetirement(error) || lease.actor.isRequestDisposition(error)
                || this.socketGateway.isOwnedConnectionCancellation(error, lease.connectionLease)
                || isRoomCaptureCancellation(error)) throw error;
            this.logger.client.debug?.('[MLSGroupManager] device removal catch-up before its turn failed; the held turn repeats it', {
                roomId, code: error?.code ?? null, message: error?.message ?? String(error)
            });
            return null;
        }
    }

    async _removeRevokedDeviceFromRoomConversation({ roomId, targetDeviceId, onStage = null, onRawTask = null, connectionLease = null } = {}, operation = null) {
        if (onRawTask !== null && typeof onRawTask !== 'function') {
            throw new TypeError('onRawTask must be a function when supplied');
        }
        const normalizedRoomId = requireString(roomId, 'roomId');
        const normalizedTargetDeviceId = requireString(targetDeviceId, 'targetDeviceId');
        const { scope, worker } = operation || this._identity();
        const setStage = (stage) => {
            onStage?.(stage);
        };
        const lease = operation?.lease || this._createRoomOperationLease(normalizedRoomId, { scope, worker, connectionLease });
        const owner = operation?.owner || this._createRoomOperationOwner(lease);
        if (owner.outcome === 'refused') return owner;
        const assertLease = () => this._assertRoomOperationLease(lease);
        const operationId = crypto.randomUUID();
        let authorityTurn = null;
        const rawRemove = (async () => {
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            const base = this._base(scope);
            let prepared = null;
            let preparedContext = null;
            let targetLeafIndex = null;
            let local = null;
            let committed = null;
            {
                const drained = await this._catchUpBeforeDeviceRemoveTurn(normalizedRoomId, operation || { scope, worker, lease, owner });
                if (drained?.outcome === 'refused') return await this._settleRoomStateRefusal(drained, lease);
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                setStage('acquire-device-remove');
                const turn = await this._acquireRoomAuthorityTurn({
                    roomId: normalizedRoomId, operationId, intentKind: 'room_device_remove',
                    target: { targetDeviceId: normalizedTargetDeviceId }, lease, owner
                });
                if (turn.outcome === 'refused') return turn;
                authorityTurn = turn;
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                if (turn.transition.executionKind === 'room_device_remove_satisfied') {
                    return {
                        roomId: normalizedRoomId,
                        targetDeviceId: normalizedTargetDeviceId,
                        remainingRevocationRoomIds: [],
                        revocationFinalized: false,
                        satisfied: true
                    };
                }
                setStage('catch-up-before-device-remove');
                const caughtUp = await this._catchUpRoomConversationMls(normalizedRoomId, { reason: 'pre-device-remove' }, operation || { scope, worker, lease, owner });
                if (caughtUp.outcome === 'refused') return await this._settleRoomStateRefusal(caughtUp, lease);
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                setStage('prepare-device-remove');
                prepared = await this._request('e2eePrepareRoomConversationDeviceRemove', {
                    ...base,
                    roomId: normalizedRoomId,
                    committerDeviceId: scope.deviceId,
                    targetDeviceId: normalizedTargetDeviceId,
                    clientEventId: operationId
                }, RESPONSE_EVENTS.deviceRemovePrepared, lease, owner);
                if (prepared.outcome === 'refused') return prepared;
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                preparedContext = normalizePreparedContext(
                    requirePlainObject(prepared.preparedContext, 'deviceRemovePrepared.preparedContext')
                );
                targetLeafIndex = requireInteger(prepared.targetLeafIndex, 'deviceRemovePrepared.targetLeafIndex');
                try {
                    setStage('stage-local-device-remove');
                    local = await this._invokeRoomAuthorityNative(prepared.clientEventId, worker, 'stageRoomConversationMlsDirectRemoveNoCache', {
                        deviceId: scope.deviceId,
                        roomId: normalizedRoomId,
                        mlsGroupId: requireString(prepared.mlsGroupId, 'deviceRemovePrepared.mlsGroupId'),
                        removeLeafIndexes: [targetLeafIndex],
                        authenticatedData: requireString(prepared.authenticatedData, 'deviceRemovePrepared.authenticatedData'),
                        identityAuthority: preparedContext.identityAuthority
                    });
                } catch (error) {
                    const wrapped = createRoomMlsContextError(
                        `[MLSGroupManager] stageRoomConversationMlsDirectRemoveNoCache failed ` +
                        `roomId=${normalizedRoomId} targetDeviceId=${normalizedTargetDeviceId}: ${error?.message || String(error)}`,
                        error
                    );
                    throw wrapped;
                }
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                try {
                    setStage('commit-device-remove');
                    committed = await this._request('e2eeCommitRoomConversationDeviceRemove', {
                        ...base,
                        roomId: normalizedRoomId,
                        committerDeviceId: scope.deviceId,
                        targetDeviceId: normalizedTargetDeviceId,
                        mlsGroupId: requireString(prepared.mlsGroupId, 'deviceRemovePrepared.mlsGroupId'),
                        groupSequence: requireInteger(prepared.groupSequence, 'deviceRemovePrepared.groupSequence'),
                        epoch: requireInteger(prepared.epoch, 'deviceRemovePrepared.epoch'),
                        clientEventId: requireString(prepared.clientEventId, 'deviceRemovePrepared.clientEventId'),
                        mlsMessage: requireString(local.mlsMessage, 'deviceRemove.mlsMessage'),
                        externalJoinGroupInfo: requireString(local.externalJoinGroupInfo, 'deviceRemove.externalJoinGroupInfo'),
                        ratchetTree: requireString(local.ratchetTree, 'deviceRemove.ratchetTree'),
                        authenticatedData: requireString(prepared.authenticatedData, 'deviceRemovePrepared.authenticatedData')
                    }, RESPONSE_EVENTS.deviceRemoved, lease, owner);
                    if (committed.outcome === 'refused') return committed;
                } catch (error) {
                    if (error?.code === 'E2EE_AUTHORITY_TRANSITION_UNRESOLVED') throw error;
                    if (this.socketGateway.isOwnedConnectionCancellation(error?.cause ?? error, lease.connectionLease)) {
                        throw error;
                    }
                    setStage('discard-failed-device-remove');
                    try {
                        await this._settleRetiredRoomAuthorityTurn(this.#roomAuthorityTurns.get(prepared.clientEventId));
                    } catch (discardError) {
                        this._recordError(discardError);
                        throw new AggregateError([error, discardError], '[MLSGroupManager] device remove commit failed and pending-state discard failed');
                    }
                    throw error;
                }
            }
            setStage('finalize-device-remove');
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            await this._finalizeRoomMlsPendingStateAndRecordEpoch({
                worker,
                finalize: {
                    pendingStateId: requireString(local.pendingStateId, 'deviceRemove.pendingStateId'),
                    deviceId: scope.deviceId,
                    roomId: normalizedRoomId,
                    mlsGroupId: requireString(local.mlsGroupId, 'deviceRemove.mlsGroupId'),
                    acceptedEpoch: requireInteger(local.nextEpoch, 'deviceRemove.nextEpoch')
                },
                identityAuthority: preparedContext.identityAuthority,
                assertCurrent: assertLease
            });
            return {
                roomId: normalizedRoomId,
                targetDeviceId: normalizedTargetDeviceId,
                remainingRevocationRoomIds: Array.isArray(committed.remainingRevocationRoomIds)
                    ? committed.remainingRevocationRoomIds.map((remainingRoomId, index) => requireString(remainingRoomId, `deviceRemoved.remainingRevocationRoomIds[${index}]`))
                    : [],
                revocationFinalized: committed.revocationFinalized === true,
                satisfied: false
            };
        })().catch(async (error) => {
            await this._settleFailedRoomAuthorityTurn(operationId, error);
            const cause = error?.cause ?? error;
            if (this.socketGateway.isOwnedConnectionCancellation(cause, lease.connectionLease)) {
                if (authorityTurn?.nativeStarted) {
                    const unresolved = authorityTurn.error('E2EE_AUTHORITY_TRANSITION_UNRESOLVED');
                    unresolved.cause = error;
                    throw unresolved;
                }
                throw cause;
            }
            throw error;
        }).then(async (result) => {
            if (result.outcome === 'refused' || result.satisfied) return result;
            try {
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                this._updateDiagnostics({ lastError: null });
                setStage('refresh-after-device-remove');
                const refreshedReadResult = await this._fetchAndCacheRoomConversationMlsState(normalizedRoomId, { scope, lease, owner });
                if (refreshedReadResult.outcome === 'refused') return refreshedReadResult;
                const refreshed = refreshedReadResult.value;
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                this._cacheGroup(refreshed.group, lease);
            } catch (error) {
                await this._settleFailedRoomAuthorityTurn(operationId, error);
                if (!this.socketGateway.isOwnedConnectionCancellation(error?.cause ?? error, lease.connectionLease)) throw error;
            }
            return result;
        });
        const trackedRemove = operation?.owner
            ? this._trackRoomOperationTask(owner, rawRemove)
            : this._trackRoomOperationRoot(owner, rawRemove);
        onRawTask?.(trackedRemove, lease.connectionLease);
        return await trackedRemove;
    }

    requestRoomEpochRotation(roomId, { observedEpoch, connectionLease }) {
        if (this.#roomEpochRotations.has(roomId)) return;
        void this.rotateRoomConversationEpoch(roomId, { observedEpoch, connectionLease }).then(
            result => this._recordRoomEpochRotationOutcome(result),
            error => this._recordRoomEpochRotationFailure(error, connectionLease));
    }

    _recordRoomEpochRotationOutcome(result) {
        if (result.outcome === 'refused') this.logger.client.debug?.('[MLSGroupManager] room epoch rotation refused', { code: result.code });
    }

    _recordRoomEpochRotationFailure(error, connectionLease) {
        if (this.socketGateway.isOwnedConnectionCancellation(error?.cause ?? error, connectionLease)) {
            this.logger.client.debug?.('[MLSGroupManager] room epoch rotation cancelled with its connection');
            return;
        }
        this._updateDiagnostics({ roomEpochRotationFailedCount: this._diagnostics.roomEpochRotationFailedCount + 1 });
        this._recordError(error);
        this.logger.client[workerLossLogLevel(error, 'warn')]('[MLSGroupManager] room epoch rotation failed', { code: error?.code ?? null, message: error?.message });
    }

    async rotateRoomConversationEpoch(roomId, { observedEpoch, connectionLease = null }) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const running = this.#roomEpochRotations.get(normalizedRoomId);
        if (running) return await running;
        const task = this._rotateRoomConversationEpoch(normalizedRoomId, requireInteger(observedEpoch, 'observedEpoch'), connectionLease)
            .finally(() => this.#roomEpochRotations.delete(normalizedRoomId));
        this.#roomEpochRotations.set(normalizedRoomId, task);
        return await task;
    }

    async _rotateRoomConversationEpoch(roomId, observedEpoch, connectionLease) {
        const admission = this._roomCreatorAdmission(roomId);
        if (admission) {
            const disposition = await admission;
            if (disposition) return disposition;
        }
        const { scope, worker } = this._identity();
        const lease = this._createRoomOperationLease(roomId, { scope, worker, connectionLease });
        const owner = this._createRoomOperationOwner(lease);
        if (owner.outcome === 'refused') return owner;
        const assertLease = () => this._assertRoomOperationLease(lease);
        const operationId = crypto.randomUUID();
        let authorityTurn = null;
        const rawRotation = (async () => {
            const disposition = assertLease();
            if (disposition) return disposition;
            const turn = await this._acquireRoomAuthorityTurn({ roomId, operationId, intentKind: 'room_self_update', target: {}, lease, owner });
            if (turn.outcome === 'refused') return turn;
            authorityTurn = turn;
            if (turn.transition.baseline.roomMlsEpoch > observedEpoch) {
                await this._settleRetiredRoomAuthorityTurn(turn);
                this._updateDiagnostics({ roomEpochRotationSatisfiedCount: this._diagnostics.roomEpochRotationSatisfiedCount + 1 });
                return { roomId, satisfied: true };
            }
            const caughtUp = await this._catchUpRoomConversationMls(roomId, { reason: 'pre-self-update' }, { scope, worker, lease, owner });
            if (caughtUp.outcome === 'refused') return await this._settleRoomStateRefusal(caughtUp, lease);
            const prepared = await this._request('e2eePrepareRoomConversationSelfUpdate', {
                ...this._base(scope), roomId, committerDeviceId: scope.deviceId, clientEventId: operationId
            }, RESPONSE_EVENTS.selfUpdatePrepared, lease, owner);
            if (prepared.outcome === 'refused') return prepared;
            const preparedContext = normalizePreparedContext(requirePlainObject(prepared.preparedContext, 'selfUpdatePrepared.preparedContext'));
            const local = await this._invokeRoomAuthorityNative(prepared.clientEventId, worker, 'stageRoomConversationMlsSelfUpdate', {
                deviceId: scope.deviceId, roomId,
                mlsGroupId: requireString(prepared.mlsGroupId, 'selfUpdatePrepared.mlsGroupId'),
                authenticatedData: requireString(prepared.authenticatedData, 'selfUpdatePrepared.authenticatedData'),
                identityAuthority: preparedContext.identityAuthority
            });
            if (local.outcome === 'refused') return local;
            const committed = await this._request('e2eeCommitRoomConversationSelfUpdate', {
                ...this._base(scope), roomId, committerDeviceId: scope.deviceId,
                mlsGroupId: requireString(prepared.mlsGroupId, 'selfUpdatePrepared.mlsGroupId'),
                groupSequence: requireInteger(prepared.groupSequence, 'selfUpdatePrepared.groupSequence'),
                epoch: requireInteger(prepared.epoch, 'selfUpdatePrepared.epoch'), clientEventId: prepared.clientEventId,
                mlsMessage: requireString(local.mlsMessage, 'selfUpdate.mlsMessage'),
                externalJoinGroupInfo: requireString(local.externalJoinGroupInfo, 'selfUpdate.externalJoinGroupInfo'),
                ratchetTree: requireString(local.ratchetTree, 'selfUpdate.ratchetTree'), authenticatedData: prepared.authenticatedData
            }, RESPONSE_EVENTS.selfUpdated, lease, owner);
            if (committed.outcome === 'refused') return committed;
            const afterCommit = assertLease();
            if (afterCommit) return afterCommit;
            await this._finalizeRoomMlsPendingStateAndRecordEpoch({
                worker, finalize: {
                    pendingStateId: requireString(local.pendingStateId, 'selfUpdate.pendingStateId'), deviceId: scope.deviceId,
                    roomId, mlsGroupId: local.mlsGroupId, acceptedEpoch: requireInteger(local.nextEpoch, 'selfUpdate.nextEpoch')
                }, identityAuthority: preparedContext.identityAuthority, assertCurrent: assertLease
            });
            const refreshed = await this._fetchAndCacheRoomConversationMlsState(roomId, { scope, lease, owner });
            if (refreshed.outcome === 'refused') return refreshed;
            const afterRefresh = assertLease();
            if (afterRefresh) return afterRefresh;
            this._cacheGroup(refreshed.value.group, lease);
            this._updateDiagnostics({ lastError: null, roomEpochRotationCommittedCount: this._diagnostics.roomEpochRotationCommittedCount + 1 });
            return { roomId, satisfied: false };
        })().catch(async error => {
            await this._settleFailedRoomAuthorityTurn(operationId, error);
            const cause = error?.cause ?? error;
            if (this.socketGateway.isOwnedConnectionCancellation(cause, lease.connectionLease)) {
                if (authorityTurn?.nativeStarted) {
                    const unresolved = authorityTurn.error('E2EE_AUTHORITY_TRANSITION_UNRESOLVED');
                    unresolved.cause = error;
                    throw unresolved;
                }
                throw cause;
            }
            throw error;
        });
        return await this._trackRoomOperationRoot(owner, rawRotation);
    }

    async selfLeaveRoomConversation({ roomId, onStage = null } = {}) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const admission = this._roomCreatorAdmission(normalizedRoomId);
        if (admission) {
            const disposition = await admission;
            if (disposition) return disposition;
        }
        const { scope, worker } = this._identity();
        const setStage = (stage) => {
            onStage?.(stage);
        };
        const lease = this._createRoomOperationLease(normalizedRoomId, { scope, worker });
        const owner = this._createRoomOperationOwner(lease);
        if (owner.outcome === 'refused') return owner;
        const assertLease = () => this._assertRoomOperationLease(lease);
        const rawLeave = (async () => {
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            const base = this._base(scope);
            const prepared = await this._request('e2eePrepareRoomConversationMemberSelfRemove', {
                ...base,
                roomId: normalizedRoomId,
                leaverDeviceId: scope.deviceId,
                clientEventId: crypto.randomUUID()
            }, RESPONSE_EVENTS.memberSelfRemovePrepared, lease, owner);
            if (prepared.outcome === 'refused') return prepared;
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            const preparedContext = normalizePreparedContext(
                requirePlainObject(prepared.preparedContext, 'memberSelfRemovePrepared.preparedContext')
            );
            const targetLeafIndexes = Array.isArray(prepared.targetLeafIndexes)
                ? prepared.targetLeafIndexes.map((leafIndex, index) => requireInteger(leafIndex, `memberSelfRemovePrepared.targetLeafIndexes[${index}]`))
                : [];
            if (targetLeafIndexes.length === 0) {
                throw createRoomMlsError('self-remove prepare returned no target leaves');
            }
            setStage('propose-local-self-remove');
            const proposals = [];
            for (const leafIndex of targetLeafIndexes) {
                {
                    const disposition = assertLease();
                    if (disposition) return disposition;
                }
                const proposal = await this._invokeRoomAuthorityNative(prepared.clientEventId, worker, 'proposeRoomConversationMlsSelfRemove', {
                    deviceId: scope.deviceId,
                    roomId: normalizedRoomId,
                    mlsGroupId: requireString(prepared.mlsGroupId, 'memberSelfRemovePrepared.mlsGroupId'),
                    removeLeafIndex: leafIndex,
                    authenticatedData: requireString(prepared.authenticatedData, 'memberSelfRemovePrepared.authenticatedData'),
                    identityAuthority: preparedContext.identityAuthority
                });
                proposals.push({
                    mlsMessage: requireString(proposal.mlsMessage, `selfRemoveProposal[${proposals.length}].mlsMessage`),
                    authenticatedData: requireString(proposal.authenticatedData, `selfRemoveProposal[${proposals.length}].authenticatedData`)
                });
            }
            setStage('upload-self-remove');
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            const uploaded = await this._request('e2eeUploadRoomConversationMemberSelfRemove', {
                ...base,
                roomId: normalizedRoomId,
                leaverDeviceId: scope.deviceId,
                mlsGroupId: requireString(prepared.mlsGroupId, 'memberSelfRemovePrepared.mlsGroupId'),
                groupSequence: requireInteger(prepared.groupSequence, 'memberSelfRemovePrepared.groupSequence'),
                epoch: requireInteger(prepared.epoch, 'memberSelfRemovePrepared.epoch'),
                clientEventId: requireString(prepared.clientEventId, 'memberSelfRemovePrepared.clientEventId'),
                proposals
            }, RESPONSE_EVENTS.memberSelfRemoveUploaded, lease, owner);
            if (uploaded.outcome === 'refused') return uploaded;
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            this._updateDiagnostics({ lastError: null });
            await this._adoptRoomAuthorityAcknowledgement(prepared.clientEventId);
            setStage('self-remove-uploaded');
            return uploaded;
        })();
        return await this._trackRoomOperationRoot(owner, rawLeave);
    }

    async _drainRoomConversationMemberSelfRemove({ roomId, pendingSelfRemoveIds }, operation) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const { scope, worker, lease, owner } = requirePlainObject(operation, 'operation');
        if (!Array.isArray(pendingSelfRemoveIds) || pendingSelfRemoveIds.length === 0) {
            throw createRoomMlsError('pendingSelfRemoveIds must be a non-empty array');
        }
        const selectedIds = pendingSelfRemoveIds.map((pendingSelfRemoveId, index) => requireString(pendingSelfRemoveId, `pendingSelfRemoveIds[${index}]`)).sort();
        if (new Set(selectedIds).size !== selectedIds.length) {
            throw createRoomMlsError('pendingSelfRemoveIds must be unique');
        }
        const assertLease = () => this._assertRoomOperationLease(lease);
        const operationId = crypto.randomUUID();
        let authorityTurn = null;
        const rawDrain = (async () => {
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            const turn = await this._acquireRoomAuthorityTurn({
                roomId: normalizedRoomId, operationId, intentKind: 'room_drain_remove',
                target: { pendingSelfRemoveIds: selectedIds }, lease, owner
            });
            if (turn.outcome === 'refused') return turn;
            authorityTurn = turn;
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            if (turn.transition.executionKind === 'room_drain_remove_satisfied') {
                return { roomId: normalizedRoomId, satisfied: true };
            }
            const base = this._base(scope);
            const prepared = await this._request('e2eePrepareRoomConversationMemberSelfRemoveDrain', {
                ...base,
                roomId: normalizedRoomId,
                committerDeviceId: scope.deviceId,
                pendingSelfRemoveIds: selectedIds,
                clientEventId: operationId
            }, RESPONSE_EVENTS.memberSelfRemoveDrainPrepared, lease, owner);
            if (prepared.outcome === 'refused') return prepared;
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            const preparedContext = normalizePreparedContext(
                requirePlainObject(prepared.preparedContext, 'memberSelfRemoveDrainPrepared.preparedContext')
            );
            const pendingRows = Array.isArray(prepared.pendingSelfRemoves)
                ? prepared.pendingSelfRemoves
                : [];
            if (pendingRows.length === 0) {
                throw createRoomMlsError('self-remove drain prepare returned no proposals');
            }
            const removeLeafIndexes = pendingRows.map((row, index) => requireInteger(row.removedLeafIndex, `memberSelfRemoveDrainPrepared.pendingSelfRemoves[${index}].removedLeafIndex`)).sort((left, right) => left - right);
            if (new Set(removeLeafIndexes).size !== pendingRows.length) {
                throw createRoomMlsError('self-remove drain prepare returned duplicate leaf indexes');
            }
            let local = null;
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            try {

                local = await this._invokeRoomAuthorityNative(prepared.clientEventId, worker, 'stageRoomConversationMlsDirectRemoveNoCache', {
                    deviceId: scope.deviceId,
                    roomId: normalizedRoomId,
                    mlsGroupId: requireString(prepared.mlsGroupId, 'memberSelfRemoveDrainPrepared.mlsGroupId'),
                    removeLeafIndexes,
                    authenticatedData: requireString(prepared.authenticatedData, 'memberSelfRemoveDrainPrepared.authenticatedData'),
                    identityAuthority: preparedContext.identityAuthority
                });
            } catch (error) {
                const wrapped = createRoomMlsContextError(
                    `[MLSGroupManager] stageRoomConversationMlsDirectRemoveNoCache failed ` +
                    `roomId=${normalizedRoomId} pendingSelfRemoveCount=${selectedIds.length}: ${error?.message || String(error)}`,
                    error
                );
                throw wrapped;
            }
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            try {

                await this._request('e2eeCommitRoomConversationMemberSelfRemoveDrain', {
                    ...base,
                    roomId: normalizedRoomId,
                    committerDeviceId: scope.deviceId,
                    pendingSelfRemoveIds: selectedIds,
                    mlsGroupId: requireString(prepared.mlsGroupId, 'memberSelfRemoveDrainPrepared.mlsGroupId'),
                    groupSequence: requireInteger(prepared.groupSequence, 'memberSelfRemoveDrainPrepared.groupSequence'),
                    epoch: requireInteger(prepared.epoch, 'memberSelfRemoveDrainPrepared.epoch'),
                    clientEventId: requireString(prepared.clientEventId, 'memberSelfRemoveDrainPrepared.clientEventId'),
                    mlsMessage: requireString(local.mlsMessage, 'selfRemoveDrain.mlsMessage'),
                    externalJoinGroupInfo: requireString(local.externalJoinGroupInfo, 'selfRemoveDrain.externalJoinGroupInfo'),
                    ratchetTree: requireString(local.ratchetTree, 'selfRemoveDrain.ratchetTree'),
                    authenticatedData: requireString(prepared.authenticatedData, 'memberSelfRemoveDrainPrepared.authenticatedData')
                }, RESPONSE_EVENTS.memberSelfRemoveDrained, lease, owner);
            } catch (error) {
                if (error?.code === 'E2EE_AUTHORITY_TRANSITION_UNRESOLVED') throw error;
                if (this.socketGateway.isOwnedConnectionCancellation(error?.cause ?? error, lease.connectionLease)) throw error;

                try {
                    await this._settleRetiredRoomAuthorityTurn(this.#roomAuthorityTurns.get(prepared.clientEventId));
                } catch (discardError) {
                    this._recordError(discardError);
                    throw new AggregateError([error, discardError], '[MLSGroupManager] self-remove drain commit failed and pending-state discard failed');
                }
                throw error;
            }

            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            await this._finalizeRoomMlsPendingStateAndRecordEpoch({
                worker,
                finalize: {
                    pendingStateId: requireString(local.pendingStateId, 'selfRemoveDrain.pendingStateId'),
                    deviceId: scope.deviceId,
                    roomId: normalizedRoomId,
                    mlsGroupId: requireString(local.mlsGroupId, 'selfRemoveDrain.mlsGroupId'),
                    acceptedEpoch: requireInteger(local.nextEpoch, 'selfRemoveDrain.nextEpoch')
                },
                identityAuthority: preparedContext.identityAuthority,
                assertCurrent: assertLease
            });
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            this._updateDiagnostics({ lastError: null });

            const refreshedReadResult = await this._fetchAndCacheRoomConversationMlsState(normalizedRoomId, { scope, lease, owner });
            if (refreshedReadResult.outcome === 'refused') return refreshedReadResult;
            const refreshed = refreshedReadResult.value;
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            this._cacheGroup(refreshed.group, lease);
            return { roomId: normalizedRoomId, satisfied: false };
        })().catch(async (error) => {
            await this._settleFailedRoomAuthorityTurn(operationId, error);
            const cause = error?.cause ?? error;
            if (this.socketGateway.isOwnedConnectionCancellation(cause, lease.connectionLease)) {
                if (authorityTurn?.nativeStarted) {
                    const unresolved = authorityTurn.error('E2EE_AUTHORITY_TRANSITION_UNRESOLVED');
                    unresolved.cause = error;
                    throw unresolved;
                }
                throw cause;
            }
            throw error;
        });
        return await this._trackRoomOperationTask(owner, rawDrain);
    }

    async _joinRoomConversationGroup({
        state,
        scope,
        worker,
        onStage = null,
        operationOwner,
        authorityTurn = null,
        localStateLost = false
    }) {
        const lease = requirePlainObject(operationOwner, 'operationOwner').lease;
        const assertLease = () => this._assertRoomOperationLease(lease);
        const setStage = (stage) => {
            onStage?.(stage);
        };
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        const createsTurn = authorityTurn === null && localStateLost;
        if (createsTurn) {
            setStage('acquire-local-state-resync');
            authorityTurn = await this._acquireRoomAuthorityTurn({
                roomId: state.roomId, operationId: crypto.randomUUID(), intentKind: 'room_enrollment',
                target: { authorizationId: null, localStateLost: true }, lease, owner: operationOwner
            });
            if (authorityTurn.outcome === 'refused') return authorityTurn;
            if (authorityTurn.transition.executionKind !== 'room_external_join') {
                throw authorityTurn.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
            }
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
        }
        let preparedResponse;
        try {
            preparedResponse = await this._request('e2eePrepareRoomConversationExternalJoin', {
                ...this._base(scope),
                roomId: state.roomId,
                joinerDeviceId: scope.deviceId,
                clientEventId: authorityTurn?.operationId ?? crypto.randomUUID()
            }, RESPONSE_EVENTS.joinPrepared, lease, operationOwner);
        } catch (error) {
            if (!createsTurn) throw error;
            return await this._settleOwnedRoomAuthorityPrepareRejection(authorityTurn, error, 'e2eePrepareRoomConversationExternalJoin');
        }
        if (preparedResponse.outcome === 'refused') return preparedResponse;
        const prepared = normalizeRoomAdmissionJoinPreparedResponse(preparedResponse, {
            authorizationId: null,
            joinerDeviceId: scope.deviceId
        });
        const resyncLeafIndex = assertResyncLeafIndex(preparedResponse.resyncLeafIndex);
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        const preparedGroup = normalizeGroup(prepared.group);
        const preparedContext = requirePlainObject(prepared.preparedContext, 'joinPrepared.preparedContext');
        const normalizedPreparedContext = normalizePreparedContext(preparedContext);
        setStage('validate-external-join-info');
        await this._validateExternalJoinInfo({
            worker,
            externalJoinInfo: normalizeExternalJoinInfo(prepared.externalJoinInfo),
            preparedContext: normalizedPreparedContext,
            expectedGroup: preparedGroup
        });
        const admissionAuthorizationRequired =
            normalizedPreparedContext.groupContext.admissionAuthorizationRequired;
        let admissionVerification = null;
        if (admissionAuthorizationRequired === true) {
            setStage('verify-room-admission-authorization');
            const admissionAad = normalizeRoomAdmissionAuthenticatedData(
                prepared.authenticatedData,
                {
                    serverProfileId: scope.serverProfileId,
                    roomId: prepared.roomId,
                    mlsGroupId: prepared.mlsGroupId,
                    groupSequence: prepared.groupSequence,
                    epoch: prepared.epoch,
                    senderUserId: scope.userId,
                    senderDeviceId: scope.deviceId,
                    clientEventId: prepared.clientEventId
                },
                prepared.roomAdmissionAuthorization
            );
            admissionVerification = await this._verifyRoomAdmissionAuthorizationEvidence({
                worker,
                operation: { scope, worker, lease, owner: operationOwner },
                evidence: prepared.roomAdmissionAuthorization,
                identityAuthority: normalizedPreparedContext.identityAuthority,
                expectedRoomId: prepared.roomId,
                expectedMlsGroupId: prepared.mlsGroupId,
                expectedAuthorizationId: admissionAad.admissionAuthorizationId,
                expectedTargetUserId: requireString(scope.userId, 'scope.userId'),
                expectedAuthorizationHash: admissionAad.admissionAuthorizationHash,
                expectedOwnerAuthorityGroup: preparedGroup,
                genesisCreatorDevice: prepared.genesisCreatorDevice ?? null
            });
        } else if (admissionAuthorizationRequired === false) {
            if (prepared.roomAdmissionAuthorization !== null) {
                throw createRoomMlsError('public/RBAC external join must not carry room admission authorization');
            }
        } else {
            throw createRoomMlsError('external join group context omits admission authorization requirement');
        }
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        setStage('detach-stale-local-group');
        const staleLocal = await this._readLocalGroupState({
            worker, deviceId: scope.deviceId, roomId: state.roomId, mlsGroupId: prepared.mlsGroupId
        });
        if (staleLocal?.hasGroupState === true) {
            const drained = await this._drainOwnRoomMailbox({ roomId: state.roomId, mlsGroupId: prepared.mlsGroupId,
                throughEpoch: prepared.epoch - 1, scope, worker, lease, operationOwner });
            if (drained.outcome === 'refused') return drained;
            if (drained.outcome !== 'drained') throw Object.assign(new Error('Earlier messages are still downloading. Try again.'), { code: RETAINED_ROOM_HISTORY_PENDING_CODE });
            await this._detachRoomConversationMlsState({ worker, deviceId: scope.deviceId, roomId: state.roomId, reason: 'external-join-stale-local-group' });
        }
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        const externalJoinInput = {
            deviceId: scope.deviceId,
            roomId: state.roomId,
            externalJoinGroupInfo: requireString(prepared.externalJoinInfo.groupInfo, 'joinPrepared.externalJoinInfo.groupInfo'),
            ratchetTree: requireNullableString(prepared.externalJoinInfo.ratchetTree, 'joinPrepared.externalJoinInfo.ratchetTree'),
            identityAuthority: requirePlainObject(preparedContext.identityAuthority, 'joinPrepared.preparedContext.identityAuthority'),
            authenticatedData: requireString(prepared.authenticatedData, 'joinPrepared.authenticatedData'),
            roomAdmissionAuthorization: prepared.roomAdmissionAuthorization,
            roomAdmissionAuthorizationVerificationContext:
                admissionVerification?.verificationContext ?? null,
            resyncLeafIndex
        };
        let local = null;
        try {
            setStage('prepare-local-external-join');
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            local = await this._invokeRoomAuthorityNative(prepared.clientEventId, worker, 'prepareRoomConversationMlsExternalJoin', externalJoinInput);
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
        } catch (error) {
            const ownedCancellation = this.socketGateway.isOwnedConnectionCancellation(error, lease.connectionLease);
            const wrapped = ownedCancellation ? error : createRoomMlsContextError(
                `[MLSGroupManager] prepareRoomConversationMlsExternalJoin failed for roomId=${state.roomId} ` +
                `keys=${describeObjectKeys(externalJoinInput)} identityAuthorityKeys=${describeObjectKeys(externalJoinInput.identityAuthority)}: ` +
                `${describeAuthorityDevice(externalJoinInput.identityAuthority)}: ` +
                `${error?.message || String(error)}`,
                error
            );
            try {
                await authorityTurn?.cancel('prepare-local-external-join');
            } catch (cancelError) {
                if (ownedCancellation && this.socketGateway.isOwnedConnectionCancellation(cancelError, lease.connectionLease)) throw error;
                throw new AggregateError([wrapped, cancelError], '[MLSGroupManager] external join preparation and authority cancellation failed', { cause: wrapped });
            }
            throw wrapped;
        }
        setStage('commit-external-join');
        try {
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
            const committed = await this._request('e2eeCommitRoomConversationExternalJoin', {
                ...this._base(scope),
                roomId: state.roomId,
                joinerDeviceId: scope.deviceId,
                mlsGroupId: requireString(prepared.mlsGroupId, 'joinPrepared.mlsGroupId'),
                groupSequence: requireInteger(prepared.groupSequence, 'joinPrepared.groupSequence'),
                epoch: requireInteger(prepared.epoch, 'joinPrepared.epoch'),
                clientEventId: requireString(prepared.clientEventId, 'joinPrepared.clientEventId'),
                recipientDeviceId: null,
                mlsMessage: requireString(local.externalCommit, 'externalJoin.externalCommit'),
                externalJoinGroupInfo: requireString(local.externalJoinGroupInfo, 'externalJoin.externalJoinGroupInfo'),
                ratchetTree: requireString(local.ratchetTree, 'externalJoin.ratchetTree'),
                authenticatedData: requireString(prepared.authenticatedData, 'joinPrepared.authenticatedData')
            }, RESPONSE_EVENTS.joinCommitted, lease, operationOwner);
            if (committed.outcome === 'refused') return committed;
            {
                const disposition = assertLease();
                if (disposition) return disposition;
            }
        } catch (error) {
            setStage('discard-stale-external-join-pending-state');
            try {
                await this._settleRetiredRoomAuthorityTurn(this.#roomAuthorityTurns.get(prepared.clientEventId));
            } catch (discardError) {
                this._recordError(discardError);
                throw createExternalJoinDiscardAggregateError({
                    roomId: state.roomId,
                    commitError: error,
                    discardError
                });
            }
            throw error;
        }
        setStage('finalize-external-join');
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        await this._finalizeRoomMlsPendingStateAndRecordEpoch({
            worker,
            finalize: {
                pendingStateId: requireString(local.pendingStateId, 'externalJoin.pendingStateId'),
                deviceId: scope.deviceId,
                roomId: state.roomId,
                mlsGroupId: requireString(local.mlsGroupId, 'externalJoin.mlsGroupId'),
                acceptedEpoch: requireInteger(local.nextEpoch, 'externalJoin.nextEpoch')
            },
            identityAuthority: normalizedPreparedContext.identityAuthority,
            assertCurrent: assertLease
        });
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        this._updateDiagnostics({ lastError: null });
        setStage('refresh-after-external-join');
        const refreshedReadResult = await this._fetchAndCacheRoomConversationMlsState(
            state.roomId,
            lease ? { scope, lease, owner: operationOwner } : null
        );
        if (refreshedReadResult.outcome === 'refused') return refreshedReadResult;
        const refreshed = refreshedReadResult.value;
        {
            const disposition = assertLease();
            if (disposition) return disposition;
        }
        const group = this._cacheGroup(refreshed.group, lease);
        return group;
    }

    async _validateExternalJoinInfo({ worker, externalJoinInfo, preparedContext, expectedGroup }) {
        if (!externalJoinInfo || !preparedContext || !expectedGroup) {
            throw createRoomMlsError('external join validation requires group, join info, and prepared context');
        }
        const observed = await worker.observeRoomConversationMlsGroup({
            groupInfo: externalJoinInfo.groupInfo,
            ratchetTree: externalJoinInfo.ratchetTree,
            groupContext: preparedContext.groupContext,
            identityAuthority: preparedContext.identityAuthority
        });
        const observedGroupContext = normalizeGroupContext(
            requirePlainObject(observed.groupContext, 'observed.groupContext'),
            {},
            'observed.groupContext'
        );
        if (
            requireString(observed.mlsGroupId, 'observed.mlsGroupId') !== expectedGroup.mlsGroupId ||
            requireString(observed.roomId, 'observed.roomId') !== expectedGroup.roomId ||
            requireInteger(observed.epoch, 'observed.epoch') !== expectedGroup.epoch ||
            JSON.stringify(observedGroupContext) !== JSON.stringify(preparedContext.groupContext)
        ) {
            throw createRoomMlsError('external join GroupInfo does not match room MLS group');
        }
        requireString(observed.externalPub, 'observed.externalPub');
        this._updateDiagnostics({
            externalJoinValidationCount: this._diagnostics.externalJoinValidationCount + 1,
            lastError: null
        });
        return observed;
    }

    async _repairExternalJoinInfoIfNeeded({ state, scope, worker, reason, lease = null, operationOwner = null }) {
        if (state.externalJoinInfo === null || state.preparedContext === null) {
            throw createRoomMlsError('cannot repair external join info without current server join info and prepared context');
        }
        let invalidPublication = null;
        try {
            await this._validateExternalJoinInfo({
                worker,
                externalJoinInfo: state.externalJoinInfo,
                preparedContext: state.preparedContext,
                expectedGroup: state.group
            });
        } catch (error) {
            invalidPublication = error;
        }
        if (invalidPublication === null) {
            const comparison = await this._compareLocalGroupContext({
                worker, deviceId: scope.deviceId, roomId: state.roomId,
                mlsGroupId: state.group.mlsGroupId, groupInfo: state.externalJoinInfo.groupInfo
            });
            {
                const disposition = lease ? this._assertRoomOperationLease(lease) : null;
                if (disposition) return disposition;
            }
            if (comparison.externalPubMatches !== true) {
                invalidPublication = createRoomMlsError('external join GroupInfo ExternalPub does not match the local epoch external secret');
            }
        }
        if (invalidPublication !== null) {
            try {
                return await this._publishReplacementExternalJoinInfo({ state, scope, worker, reason, lease, operationOwner });
            } catch (publicationError) {
                if (ROOM_MLS_PUBLICATION_DEFERRED_CODES.has(publicationError?.code)) {
                    this._recordError(publicationError);
                    return ROOM_MLS_PUBLICATION_UNREPAIRED;
                }
                throw new AggregateError(
                    [invalidPublication, publicationError],
                    '[MLSGroupManager] external join validation failed and replacement publication failed'
                );
            }
        }
        this._updateDiagnostics({
            lastRepairReason: requireString(reason, 'repair reason')
        });
        return null;
    }

    async republishRoomConversationExternalJoinInfo({ roomId } = {}) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const admission = this._roomCreatorAdmission(normalizedRoomId);
        if (admission) {
            const disposition = await admission;
            if (disposition) return disposition;
        }
        const { scope, worker } = this._identity();
        const lease = this._createRoomOperationLease(normalizedRoomId, { scope, worker });
        const owner = this._createRoomOperationOwner(lease);
        if (owner.outcome === 'refused') return owner;
        const publication = (async () => {
            const caughtUp = await this.catchUpRoomConversationMls(normalizedRoomId, {
                reason: 'account-deletion-external-join-handoff', operationOwner: owner
            });
            if (caughtUp.outcome === 'refused') return caughtUp;
            {
                const disposition = this._assertRoomOperationLease(lease);
                if (disposition) return disposition;
            }
            return await this._publishReplacementExternalJoinInfo({
                state: caughtUp.value.state,
                scope,
                worker,
                lease,
                operationOwner: owner,
                reason: 'account-deletion-external-join-handoff'
            });
        })();
        return await this._trackRoomOperationRoot(owner, publication);
    }

    async _getIdentityReplacementRoomMlsState({ base, replacementId, roomId, replacementDeviceId }) {
        const state = await this._request('e2eeGetIdentityReplacementRoomMlsState', {
            ...base,
            replacementId,
            roomId,
            replacementDeviceId
        }, RESPONSE_EVENTS.replacementMlsState);
        if (state.outcome === 'refused') return state;
        requirePlainObject(state.replacementRoom, 'replacementMlsState.replacementRoom');
        const replacementRoom = normalizeIdentityReplacementRoom(state.replacementRoom);
        const replacementRoomState = replacementRoom.state;
        if (requireString(state.roomId, 'replacementMlsState.roomId') !== roomId) {
            throw createRoomMlsError('replacement MLS state roomId does not match');
        }
        if (requireString(state.replacementId, 'replacementMlsState.replacementId') !== replacementId) {
            throw createRoomMlsError('replacement MLS state replacementId does not match');
        }
        if (requireString(state.replacementDeviceId, 'replacementMlsState.replacementDeviceId') !== replacementDeviceId) {
            throw createRoomMlsError('replacement MLS state replacementDeviceId does not match');
        }
        return Object.freeze({
            ...state,
            replacementRoom,
            roomId,
            replacementRoomState
        });
    }

    async _ensureIdentityReplacementJoinedLocalState({ worker, scope, state, lease, reason }) {
        const group = normalizeGroup(requirePlainObject(state.group, 'replacementMlsState.group'));
        const preparedContext = normalizePreparedContext(requirePlainObject(state.preparedContext, 'replacementMlsState.preparedContext'));
        const recoveryState = Object.freeze({
            ...state,
            group,
            preparedContext
        });
        const local = await this._readLocalGroupState({
            worker,
            deviceId: scope.deviceId,
            roomId: state.roomId,
            mlsGroupId: group.mlsGroupId
        });
        if (local?.hasGroupState === true && requireInteger(local.epoch, 'replacement local epoch') === group.epoch) {
            return await this._verifyIdentityReplacementLocalMlsState({
                worker,
                scope,
                state: recoveryState,
                localState: local,
                lease
            });
        }
        if (local?.hasGroupState === true) {
            const localEpoch = requireInteger(local.epoch, 'replacement local epoch');
            if (localEpoch > group.epoch) {
                throw createRoomMlsResetRequiredError({
                    roomId: state.roomId,
                    mlsGroupId: group.mlsGroupId,
                    reason: `identity-replacement-local-epoch-${localEpoch}-ahead-of-server-epoch-${group.epoch}`
                });
            }
            if (localEpoch < group.epoch) {
                const commits = await this._walkRoomMailbox({ commitContext: 'room-state',
                    roomId: state.roomId,
                    mlsGroupId: group.mlsGroupId,
                    scope,
                    fromEpoch: localEpoch,
                    throughEpoch: group.epoch - 1,
                    lease
                });
                if (commits.outcome === 'refused') return commits;
            }
            const caughtUpLocal = await this._readLocalGroupState({
                worker,
                deviceId: scope.deviceId,
                roomId: state.roomId,
                mlsGroupId: group.mlsGroupId
            });
            return await this._verifyIdentityReplacementLocalMlsState({
                worker,
                scope,
                state: recoveryState,
                localState: caughtUpLocal,
                lease
            });
        }
        const recovered = await this._finalizeMatchingPendingRoomConversationMlsState({
            worker,
            scope,
            state: recoveryState,
            reason,
            lease,
            verifyLocalState: (localState) => this._verifyIdentityReplacementLocalMlsState({
                worker,
                scope,
                state: recoveryState,
                localState,
                lease
            })
        });
        if (recovered) {
            return normalizeGroup(recovered);
        }
        throw createRoomMlsResetRequiredError({
            roomId: state.roomId,
            mlsGroupId: group.mlsGroupId,
            reason
        });
    }

    async _commitIdentityReplacementJoin({ base, worker, scope, lease, replacementId, roomId }) {
        const stageStartedAt = performance.now();
        const joinPrepared = await this._request('e2eePrepareIdentityReplacementRoomJoin', {
            ...base,
            replacementId,
            roomId,
            replacementDeviceId: scope.deviceId,
            clientEventId: crypto.randomUUID()
        }, RESPONSE_EVENTS.replacementJoinPrepared, lease);
        if (joinPrepared.outcome === 'refused') return joinPrepared;
        this.logger.client.debug?.('[MLSGroupManager] Identity replacement join prepare completed', {
            replacementId,
            roomId,
            durationMs: Math.round(performance.now() - stageStartedAt)
        });
        const joinPreparedContext = normalizePreparedContext(
            requirePlainObject(joinPrepared.preparedContext, 'replacementJoinPrepared.preparedContext')
        );
        const admissionAuthorizationRequired =
            joinPreparedContext.groupContext.admissionAuthorizationRequired;
        let admissionVerification = null;
        if (admissionAuthorizationRequired === true) {
            const admissionAad = normalizeRoomAdmissionAuthenticatedData(
                joinPrepared.authenticatedData,
                {
                    serverProfileId: scope.serverProfileId,
                    roomId,
                    mlsGroupId: requireString(joinPrepared.mlsGroupId, 'replacementJoinPrepared.mlsGroupId'),
                    groupSequence: requireInteger(joinPrepared.groupSequence, 'replacementJoinPrepared.groupSequence'),
                    epoch: requireInteger(joinPrepared.epoch, 'replacementJoinPrepared.epoch'),
                    senderUserId: scope.userId,
                    senderDeviceId: scope.deviceId,
                    clientEventId: requireString(joinPrepared.clientEventId, 'replacementJoinPrepared.clientEventId')
                },
                joinPrepared.roomAdmissionAuthorization
            );
            admissionVerification = await this._verifyRoomAdmissionAuthorizationEvidence({
                worker,
                evidence: joinPrepared.roomAdmissionAuthorization,
                identityAuthority: joinPreparedContext.identityAuthority,
                expectedRoomId: roomId,
                expectedMlsGroupId: requireString(joinPrepared.mlsGroupId, 'replacementJoinPrepared.mlsGroupId'),
                expectedAuthorizationId: admissionAad.admissionAuthorizationId,
                expectedTargetUserId: requireString(scope.userId, 'scope.userId'),
                expectedAuthorizationHash: admissionAad.admissionAuthorizationHash,
                expectedOwnerAuthorityGroup: normalizeGroup(joinPrepared.group),
                genesisCreatorDevice: joinPrepared.genesisCreatorDevice ?? null
            });
        } else if (admissionAuthorizationRequired === false) {
            if (joinPrepared.roomAdmissionAuthorization !== null) {
                throw createRoomMlsError('identity replacement join must not carry room admission authorization for a non-private room');
            }
        } else {
            throw createRoomMlsError('identity replacement join group context omits admission authorization requirement');
        }
        const workerStartedAt = performance.now();
        const joinLocal = await this._invokeRoomAuthorityNative(joinPrepared.clientEventId, worker, 'prepareRoomConversationMlsExternalJoin', {
            deviceId: scope.deviceId,
            roomId,
            externalJoinGroupInfo: requireString(joinPrepared.externalJoinInfo?.groupInfo, 'replacementJoinPrepared.externalJoinInfo.groupInfo'),
            ratchetTree: requireNullableString(joinPrepared.externalJoinInfo?.ratchetTree, 'replacementJoinPrepared.externalJoinInfo.ratchetTree'),
            identityAuthority: joinPreparedContext.identityAuthority,
            authenticatedData: requireString(joinPrepared.authenticatedData, 'replacementJoinPrepared.authenticatedData'),
            roomAdmissionAuthorization: joinPrepared.roomAdmissionAuthorization,
            roomAdmissionAuthorizationVerificationContext:
                admissionVerification?.verificationContext ?? null,
            resyncLeafIndex: null
        });
        this.logger.client.debug?.('[MLSGroupManager] Identity replacement worker join completed', {
            replacementId,
            roomId,
            durationMs: Math.round(performance.now() - workerStartedAt)
        });
        const commitStartedAt = performance.now();
        let joinCommitted = null;
        try {
            joinCommitted = await this._request('e2eeCommitIdentityReplacementRoomJoin', {
                ...base,
                replacementId,
                roomId,
                replacementDeviceId: scope.deviceId,
                mlsGroupId: requireString(joinPrepared.mlsGroupId, 'replacementJoinPrepared.mlsGroupId'),
                groupSequence: requireInteger(joinPrepared.groupSequence, 'replacementJoinPrepared.groupSequence'),
                epoch: requireInteger(joinPrepared.epoch, 'replacementJoinPrepared.epoch'),
                clientEventId: requireString(joinPrepared.clientEventId, 'replacementJoinPrepared.clientEventId'),
                mlsMessage: requireString(joinLocal.externalCommit, 'replacementJoin.externalCommit'),
                externalJoinGroupInfo: requireString(joinLocal.externalJoinGroupInfo, 'replacementJoin.externalJoinGroupInfo'),
                ratchetTree: requireString(joinLocal.ratchetTree, 'replacementJoin.ratchetTree'),
                authenticatedData: requireString(joinPrepared.authenticatedData, 'replacementJoinPrepared.authenticatedData')
            }, RESPONSE_EVENTS.replacementJoinCommitted, lease);
            if (joinCommitted.outcome === 'refused') return joinCommitted;
        } catch (error) {
            if (error?.code === 'E2EE_AUTHORITY_TRANSITION_UNRESOLVED') throw error;
            try {
                await this._settleRetiredRoomAuthorityTurn(this.#roomAuthorityTurns.get(joinPrepared.clientEventId));
            } catch (discardError) {
                this._recordError(discardError);
                throw new AggregateError([error, discardError], '[MLSGroupManager] identity replacement join commit failed and pending-state discard failed');
            }
            throw error;
        }
        this.logger.client.debug?.('[MLSGroupManager] Identity replacement join commit completed', {
            replacementId,
            roomId,
            durationMs: Math.round(performance.now() - commitStartedAt)
        });
        const joinEvent = normalizeRoomMlsCommitEvent(requirePlainObject(joinCommitted.event, 'replacementJoinCommitted.event'));
        await this._finalizeRoomMlsPendingStateAndRecordEpoch({
            worker,
            finalize: {
                pendingStateId: requireString(joinLocal.pendingStateId, 'replacementJoin.pendingStateId'),
                deviceId: scope.deviceId,
                roomId,
                mlsGroupId: requireString(joinLocal.mlsGroupId, 'replacementJoin.mlsGroupId'),
                acceptedEpoch: requireInteger(joinLocal.nextEpoch, 'replacementJoin.nextEpoch')
            },
            identityAuthority: joinPreparedContext.identityAuthority,
            assertCurrent: () => lease ? this._assertRoomOperationLease(lease) : null
        });
        const group = Object.freeze({
            mlsGroupId: joinEvent.mlsGroupId,
            epoch: joinEvent.epoch + 1,
            latestSequence: joinEvent.groupSequence
        });
        return Object.freeze({
            group,
            preparedContext: joinPreparedContext
        });
    }

    async _storeIdentityReplacementNotice({ base, scope, replacementId, roomId, group }) {
        const noticeGroup = Object.freeze({
            mlsGroupId: requireString(group.mlsGroupId, 'replacementNotice.group.mlsGroupId')
        });
        const noticeStartedAt = performance.now();
        const noticeStored = await this._request('e2eeStoreIdentityReplacementRoomNotice', {
            ...base,
            replacementId,
            roomId,
            mlsGroupId: noticeGroup.mlsGroupId,
            replacementDeviceId: scope.deviceId,
            deviceSignature: null
        }, RESPONSE_EVENTS.replacementNoticeStored);
        if (noticeStored.outcome === 'refused') return noticeStored;
        const notice = requireRoomSecurityNotice(
            requirePlainObject(noticeStored.notice, 'replacementNoticeStored.notice'),
            'replacementNoticeStored.notice'
        );
        if (
            notice.serverProfileId !== base.serverProfileId ||
            notice.replacementId !== replacementId ||
            notice.roomId !== roomId ||
            notice.mlsGroupId !== noticeGroup.mlsGroupId ||
            notice.actorDeviceId !== scope.deviceId
        ) {
            throw createRoomMlsError('identity replacement room security notice does not match request');
        }
        this.logger.client.debug?.('[MLSGroupManager] Identity replacement notice stored', {
            replacementId,
            roomId,
            durationMs: Math.round(performance.now() - noticeStartedAt)
        });
        return notice;
    }

    async _commitIdentityReplacementRemove({ base, worker, scope, lease, replacementId, roomId }) {
        const prepareStartedAt = performance.now();
        const removePrepared = await this._request('e2eePrepareIdentityReplacementRoomRemove', {
            ...base,
            replacementId,
            roomId,
            replacementDeviceId: scope.deviceId,
            clientEventId: crypto.randomUUID()
        }, RESPONSE_EVENTS.replacementRemovePrepared, lease);
        if (removePrepared.outcome === 'refused') return removePrepared;
        this.logger.client.debug?.('[MLSGroupManager] Identity replacement remove prepare completed', {
            replacementId,
            roomId,
            durationMs: Math.round(performance.now() - prepareStartedAt)
        });
        const removePreparedContext = normalizePreparedContext(
            requirePlainObject(removePrepared.preparedContext, 'replacementRemovePrepared.preparedContext')
        );
        const workerStartedAt = performance.now();
        const removeLocal = await this._invokeRoomAuthorityNative(removePrepared.clientEventId, worker, 'prepareRoomConversationMlsRemovalCommit', {
            deviceId: scope.deviceId,
            roomId,
            mlsGroupId: requireString(removePrepared.mlsGroupId, 'replacementRemovePrepared.mlsGroupId'),
            removeLeafIndexes: requireArray(removePrepared.oldLeafIndexes, 'replacementRemovePrepared.oldLeafIndexes'),
            authenticatedData: requireString(removePrepared.authenticatedData, 'replacementRemovePrepared.authenticatedData'),
            identityAuthority: removePreparedContext.identityAuthority
        });
        this.logger.client.debug?.('[MLSGroupManager] Identity replacement worker remove completed', {
            replacementId,
            roomId,
            durationMs: Math.round(performance.now() - workerStartedAt)
        });
        const commitStartedAt = performance.now();
        let removeCommitted = null;
        try {
            removeCommitted = await this._request('e2eeCommitIdentityReplacementRoomRemove', {
                ...base,
                replacementId,
                roomId,
                replacementDeviceId: scope.deviceId,
                mlsGroupId: requireString(removePrepared.mlsGroupId, 'replacementRemovePrepared.mlsGroupId'),
                groupSequence: requireInteger(removePrepared.groupSequence, 'replacementRemovePrepared.groupSequence'),
                epoch: requireInteger(removePrepared.epoch, 'replacementRemovePrepared.epoch'),
                clientEventId: requireString(removePrepared.clientEventId, 'replacementRemovePrepared.clientEventId'),
                mlsMessage: requireString(removeLocal.mlsMessage, 'replacementRemove.mlsMessage'),
                externalJoinGroupInfo: requireString(removeLocal.externalJoinGroupInfo, 'replacementRemove.externalJoinGroupInfo'),
                ratchetTree: requireString(removeLocal.ratchetTree, 'replacementRemove.ratchetTree'),
                authenticatedData: requireString(removePrepared.authenticatedData, 'replacementRemovePrepared.authenticatedData')
            }, RESPONSE_EVENTS.replacementRemoveCommitted, lease);
            if (removeCommitted.outcome === 'refused') return removeCommitted;
        } catch (error) {
            if (error?.code === 'E2EE_AUTHORITY_TRANSITION_UNRESOLVED') throw error;
            try {
                await this._settleRetiredRoomAuthorityTurn(this.#roomAuthorityTurns.get(removePrepared.clientEventId));
            } catch (discardError) {
                this._recordError(discardError);
                throw new AggregateError([error, discardError], '[MLSGroupManager] identity replacement remove commit failed and pending-state discard failed');
            }
            throw error;
        }
        this.logger.client.debug?.('[MLSGroupManager] Identity replacement remove commit completed', {
            replacementId,
            roomId,
            durationMs: Math.round(performance.now() - commitStartedAt)
        });
        await this._finalizeRoomMlsPendingStateAndRecordEpoch({
            worker,
            finalize: {
                pendingStateId: requireString(removeLocal.pendingStateId, 'replacementRemove.pendingStateId'),
                deviceId: scope.deviceId,
                roomId,
                mlsGroupId: requireString(removeLocal.mlsGroupId, 'replacementRemove.mlsGroupId'),
                acceptedEpoch: requireInteger(removeLocal.nextEpoch, 'replacementRemove.nextEpoch')
            },
            identityAuthority: removePreparedContext.identityAuthority,
            assertCurrent: () => lease ? this._assertRoomOperationLease(lease) : null
        });
        this._cacheGroup(normalizeGroup(requirePlainObject(removeCommitted.externalJoinInfo ? {
            roomId,
            mlsGroupId: removeCommitted.mlsGroupId,
            serverProfileId: base.serverProfileId,
            ciphersuite: E2EE_CIPHERSUITE,
            mlsProtocolVersion: E2EE_MLS_PROTOCOL_VERSION,
            groupContext: removePreparedContext.groupContext,
            epoch: requireInteger(removeLocal.nextEpoch, 'replacementRemove.nextEpoch'),
            latestSequence: requireInteger(removePrepared.groupSequence, 'replacementRemovePrepared.groupSequence'),
            historyTransferEnabled: removePreparedContext.groupContext.historyTransferEnabled,
            externalJoinEpoch: requireInteger(removeLocal.nextEpoch, 'replacementRemove.nextEpoch'),
            createdByDeviceId: scope.deviceId,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        } : null, 'replacement remove group')), lease);
        return removeCommitted;
    }

    async performIdentityReplacementRoomRekey({
        replacementId,
        replacementScope,
        replacementDeviceId,
        room
    }) {
        const normalizedReplacementId = requireString(replacementId, 'replacementId');
        const normalizedReplacementDeviceId = requireString(replacementDeviceId, 'replacementDeviceId');
        const replacementRoom = normalizeIdentityReplacementRoom(room);
        const { roomId, oldLeafIndexes } = replacementRoom;
        let removeOldLeafIndexes = oldLeafIndexes;
        const { scope, worker } = this._identity({ replacementScope });
        if (scope.deviceId !== normalizedReplacementDeviceId) {
            throw createRoomMlsError('replacementScope.deviceId must match replacementDeviceId');
        }
        const lease = this._createRoomOperationLease(roomId, { scope, worker, replacementScope, replacementId: normalizedReplacementId });
        const base = this._base(scope);
        try {
            let currentState = replacementRoom.state;
            let noticeGroup = null;
            let noticePreparedContext = null;
            if (currentState === 'complete') {
                this._updateDiagnostics({ lastError: null });
                return Object.freeze({
                    replacementId: normalizedReplacementId,
                    roomId,
                    mlsGroupId: requireString(room.mlsGroupId, 'replacement room.mlsGroupId'),
                    noticeReason: ROOM_MLS_IDENTITY_REPLACEMENT_NOTICE_REASON,
                    removedLeafIndexes: Object.freeze([...oldLeafIndexes]),
                    complete: true,
                    skipped: true
                });
            }
            if (currentState === 'expired') {
                throw createRoomMlsResetRequiredError({
                    roomId,
                    mlsGroupId: requireString(room.mlsGroupId, 'replacement room.mlsGroupId'),
                    reason: 'identity-replacement-room-expired'
                });
            }
            if (currentState === 'pending_join') {
                const joined = await this._commitIdentityReplacementJoin({
                    base,
                    worker,
                    scope,
                    replacementId: normalizedReplacementId,
                    roomId,
                    lease
                });
                noticeGroup = joined.group;
                noticePreparedContext = joined.preparedContext;
                currentState = 'join_committed';
            }
            if (currentState === 'join_committed') {
                if (!noticeGroup || !noticePreparedContext) {
                    const state = await this._getIdentityReplacementRoomMlsState({
                        base,
                        replacementId: normalizedReplacementId,
                        roomId,
                        replacementDeviceId: scope.deviceId
                    });
                    if (state.replacementRoomState !== 'join_committed') {
                        currentState = state.replacementRoomState;
                    } else {
                        const group = await this._ensureIdentityReplacementJoinedLocalState({
                            worker,
                            scope,
                            state,
                            lease,
                            reason: 'identity-replacement-join-committed-missing-local-state'
                        });
                        noticeGroup = Object.freeze({
                            mlsGroupId: group.mlsGroupId,
                            epoch: group.epoch,
                            latestSequence: group.latestSequence
                        });
                        noticePreparedContext = normalizePreparedContext(requirePlainObject(state.preparedContext, 'replacementMlsState.preparedContext'));
                    }
                }
                if (currentState === 'join_committed') {
                    await this._storeIdentityReplacementNotice({
                        base,
                        scope,
                        replacementId: normalizedReplacementId,
                        roomId,
                        group: noticeGroup
                    });
                    currentState = 'notice_stored';
                }
            }
            if (currentState === 'complete') {
                this._updateDiagnostics({ lastError: null });
                return Object.freeze({
                    replacementId: normalizedReplacementId,
                    roomId,
                    mlsGroupId: requireString(room.mlsGroupId, 'replacement room.mlsGroupId'),
                    noticeReason: ROOM_MLS_IDENTITY_REPLACEMENT_NOTICE_REASON,
                    removedLeafIndexes: Object.freeze([...oldLeafIndexes]),
                    complete: true,
                    skipped: true
                });
            }
            if (currentState === 'expired') {
                throw createRoomMlsResetRequiredError({
                    roomId,
                    mlsGroupId: requireString(room.mlsGroupId, 'replacement room.mlsGroupId'),
                    reason: 'identity-replacement-room-expired'
                });
            }
            if (currentState === 'notice_stored') {
                const state = await this._getIdentityReplacementRoomMlsState({
                    base,
                    replacementId: normalizedReplacementId,
                    roomId,
                    replacementDeviceId: scope.deviceId
                });
                if (state.replacementRoomState === 'complete') {
                    this._updateDiagnostics({ lastError: null });
                    return Object.freeze({
                        replacementId: normalizedReplacementId,
                        roomId,
                        mlsGroupId: requireString(state.replacementRoom.mlsGroupId, 'replacementRoom.mlsGroupId'),
                        noticeReason: ROOM_MLS_IDENTITY_REPLACEMENT_NOTICE_REASON,
                        removedLeafIndexes: Object.freeze([...oldLeafIndexes]),
                        complete: true,
                        skipped: true
                    });
                }
                if (state.replacementRoomState !== 'notice_stored') {
                    throw createRoomMlsResetRequiredError({
                        roomId,
                        mlsGroupId: requireString(room.mlsGroupId, 'replacement room.mlsGroupId'),
                        reason: `identity-replacement-unexpected-room-state-${state.replacementRoomState}`
                    });
                }
                removeOldLeafIndexes = state.replacementRoom.oldLeafIndexes;
                await this._ensureIdentityReplacementJoinedLocalState({
                    worker,
                    scope,
                    state,
                    lease,
                    reason: 'identity-replacement-notice-stored-missing-local-state'
                });
                const removeCommitted = await this._commitIdentityReplacementRemove({
                    base,
                    worker,
                    scope,
                    lease,
                    replacementId: normalizedReplacementId,
                    roomId,
                    oldLeafIndexes: removeOldLeafIndexes
                });
                this._updateDiagnostics({ lastError: null });
                return Object.freeze({
                    replacementId: normalizedReplacementId,
                    roomId,
                    mlsGroupId: requireString(removeCommitted.mlsGroupId, 'replacementRemoveCommitted.mlsGroupId'),
                    noticeReason: ROOM_MLS_IDENTITY_REPLACEMENT_NOTICE_REASON,
                    removedLeafIndexes: Object.freeze([...removeOldLeafIndexes]),
                    complete: true
                });
            }
            throw createRoomMlsResetRequiredError({
                roomId,
                mlsGroupId: requireString(room.mlsGroupId, 'replacement room.mlsGroupId'),
                reason: `identity-replacement-unexpected-room-state-${currentState}`
            });
        } catch (error) {
            this._recordError(error);
            throw error;
        }
    }

}

export default MLSGroupManager;

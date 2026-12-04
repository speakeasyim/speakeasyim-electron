import { failuresBeyondWorkerLoss, isWorkerLossError, E2EE_WORKER_CRASHED_CODE, E2EE_WORKER_UNAVAILABLE_CODE, WORKER_LOSS_MESSAGE } from './E2eeMlsWorkerClient.js';
import { deriveSetup, projectSetup, SetupReconciler, SETUP_ACTIONS, ownCustodyDeviceIds, isRemedyPendingCustody, remedyStorageStage } from './deviceIdentity/setupReconciler.js';
import { linkComparisonCode } from './deviceIdentity/linkComparisonCode.js';
import { E2eeMlsWorkerPool, isOwnedWorkerPoolCancellation } from './E2eeMlsWorkerPool.js';
import { deriveUserRootFingerprint } from './userRootFingerprint.js';
import { E2EE_SETUP_WORKER_RESTART_PENDING_CODE, isExpectedPreconditionError, isReportedWorkerLossError, workerLossLogLevel, markReportedWorkerLoss } from '../client-v2/shared/preconditionErrorCodes.js';
import { describeConversationRefusal } from '../client-v2/shared/commandResultCopy.js';
import { isConnectionCancellation } from '../socketHandlers/socketMessages.js';
import { rootDelegationRefusalForError } from '../../shared/e2eeRootDelegationValidityContract.mjs';
import { E2EE_IDENTITY_RATE_LIMIT_POLICY_ID, RATE_LIMIT_EXCEEDED_CODE, rateLimitRetryAfterMs } from '../../shared/rateLimitContract.mjs';
import { isRoomAuthorityPrepareRefusalCode } from '../../shared/roomAuthorityTransitionContract.mjs';
import {
    PENDING_REVOCATION_ROOM_UNFINISHED_CODE,
    E2EE_PROTOCOL,
    E2EE_MLS_PROTOCOL_VERSION,
    E2EE_CIPHERSUITE,
    DEVICE_CREDENTIAL_FIELDS,
    APPROVAL_PAYLOAD_FIELDS,
    assertPlainObject,
    assertExactObject,
    requireString,
    validateBase64Url,
    encodeBase64UrlBytes,
    encodeBase64UrlJson,
    decodeBase64UrlJson,
    encodeCanonicalJsonBytes,
    normalizeIsoTimestamp,
    normalizeServerProfileReadyDetail,
    normalizeServerProfileReadyEventDetail,
    validateCreateDeviceOutput,
    normalizeSignedRootDelegationCertificate,
    activeCertificateForDevice,
    normalizeDeviceState,
    normalizeSendReadinessInput,
    normalizeRegisterFirstDeviceData,
    normalizeIdentityReplacementBegunData,
    normalizeIdentityReplacementCompletedData,
    normalizeIdentityReplacementAbandonedData,
    normalizeAccountReauthTokenData,
    normalizeLinkRequestCreatedData,
    normalizeApproveLinkData,
    normalizeRejectLinkData,
    normalizeLinkDecidedData,
    normalizeSocketResponse,
    identitySetupRefusal
} from './deviceIdentity/wireContracts.js';

export const DEVICE_IDENTITY_RATE_LIMIT_WAIT_CHANGED_EVENT = 'e2ee-device-identity-rate-limit-wait-changed';
const SETUP_ACTIONS_WITHOUT_RATE_LIMIT_WAIT = Object.freeze(new Set(['provision']));

const SERVER_PROFILE_READY_EVENT = 'e2ee-server-profile-ready';
const DEVICE_LINK_REQUEST_DECIDED_EVENT = 'e2eeDeviceLinkRequestDecided';
const DEVICE_IDENTITY_READY_EVENT = 'e2ee-device-identity-ready';
const DEVICE_IDENTITY_REPLACEMENT_BEGUN_EVENT = 'e2ee-device-identity-replacement-begun';
const DEVICE_IDENTITY_SCOPE_CUSTODY_LOST_EVENT = 'e2ee-device-identity-scope-custody-lost';
const DEVICE_IDENTITY_FAILED_EVENT = 'e2ee-device-identity-failed';
const DEVICE_LINKING_STATE_CHANGED_EVENT = 'e2ee-device-linking-state-changed';
const UNRECOVERABLE_CEREMONY_REASONS = new Set(['identity-replacement-join-committed-missing-local-state', 'identity-replacement-notice-stored-missing-local-state']);
const STORAGE_BACKEND = 'indexeddb';
const DEVICE_IDENTITY_OWNER = 'client-v2-e2ee-device-identity';
const IDENTITY_FORMAT_RESET_REQUIRED = 'e2ee_identity_format_reset_required';

function sameIdentityValue(left, right) {
    if (left === right) return true;
    if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
    if (Array.isArray(left) || Array.isArray(right)) {
        return Array.isArray(left) && Array.isArray(right) && left.length === right.length
            && left.every((value, index) => sameIdentityValue(value, right[index]));
    }
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length
        && keys.every(key => Object.hasOwn(right, key) && sameIdentityValue(left[key], right[key]));
}

function errorSummary(error, depth = 0) {
    if (!error) {
        return Object.freeze({
            name: 'Error',
            message: 'unknown error',
            code: null,
            cause: null
        });
    }
    return Object.freeze({
        name: error.name || 'Error',
        message: error.message || String(error),
        code: typeof error.code === 'string' ? error.code : null,
        cause: error.cause && depth < 4 ? errorSummary(error.cause, depth + 1) : null,
        ...(Array.isArray(error.errors) && depth < 4
            ? { errors: Object.freeze(error.errors.slice(0, 8).map((entry) => errorSummary(entry, depth + 1))) }
            : {})
    });
}

function localAccountAdmission({ serverProfileId, userId }) {
    return { offline: true, detail: { serverProfileId, userId, accountAccessMode: 'normal',
        protocol: E2EE_PROTOCOL, ciphersuite: E2EE_CIPHERSUITE, mlsProtocolVersion: E2EE_MLS_PROTOCOL_VERSION } };
}

function sanitizeFailure(error) {
    return Object.freeze({
        name: typeof error?.name === 'string' ? error.name : 'Error',
        message: typeof error?.message === 'string' ? error.message : String(error),
        code: typeof error?.code === 'string' ? error.code : null
    });
}

function unreadableSealError() {
    return Object.assign(new Error('Encrypted local storage could not be opened. Your data has been kept.'), { code: 'E2EE_SEALED_STORAGE_KEY_UNREADABLE' });
}

const E2EE_STALE_OPERATION_CODE = 'E2EE_STALE_OPERATION';
const LINK_ROOT_CONFIRMATION_REQUIRED = Object.freeze({ status: 'root-confirmation-required' });
const LINK_ROOT_CHANGED_REFUSAL = Object.freeze({ status: 'refused', code: 'E2EE_LINK_ROOT_CHANGED', message: 'This approval changed after you checked the identity key. Check the identity key on your other device again.' });
const LINK_REQUEST_DECLINED_REFUSAL = Object.freeze({ status: 'refused', code: 'rejected', message: 'Another of your devices declined this link request. Request linking again on the other device.' });
const SETUP_ACTION_UNAVAILABLE = Object.freeze({
    status: 'refused', code: 'E2EE_SETUP_ACTION_UNAVAILABLE', message: 'Refresh encrypted chat setup before continuing.'
});
const SETUP_DECISION_REFUSAL_COPY = Object.freeze({
    'not-found': 'This link request is no longer available. Request linking again on the other device.',
    expired: 'This link request expired. Request linking again on the other device.',
    'root-mismatch': 'This device belongs to a different encrypted identity. Link it again from a trusted device.',
    'authority-unavailable': 'This link approval is no longer trusted. Request linking again from a trusted device.',
    'certificate-not-yet-valid': 'This approval cannot be used yet. Check the clock on both devices and try again.'
});

function isLostPointerWithoutApprover({ storedDeviceId, storedDevices, state }) {
    if (storedDeviceId === null || state.activeUserIdentityRoot === null || storedDevices.some(device => device.deviceId === storedDeviceId)) return false;
    return state.trustedDevices.every(device => device.deviceId === storedDeviceId);
}

export class DeviceIdentityManager {
    constructor(dependencies = {}) {
        this._validateDependencies(dependencies);
        this.logger = dependencies.logger;
        this._localStateSetAsideNotice = dependencies.localStateSetAsideNotice;
        this._roomClassificationPinStore = dependencies.roomClassificationPinStore;
        this._encryptedRecordSetAsideCount = 0;
        this._scopeCustody = dependencies.scopeCustody;
        this._scopeLease = null;
        this._rateLimitWaits = new Set();
        this.addGlobalEventListener = dependencies.addGlobalEventListener;
        this.removeGlobalEventListener = dependencies.removeGlobalEventListener;
        this.createCustomEvent = dependencies.createCustomEvent;
        this.dispatchGlobalEvent = dependencies.dispatchGlobalEvent;
        this.getSocket = dependencies.getSocket;
        this.webSocketOpenState = dependencies.webSocketOpenState;
        this.sendSocketRequest = dependencies.sendSocketRequest;
        this.getCurrentUser = dependencies.getCurrentUser;
        this.getCurrentUserId = dependencies.getCurrentUserId;
        this.getAuthDisplayName = dependencies.getAuthDisplayName;
        this.ensureVerifiedSession = dependencies.ensureVerifiedSession;
        this.getConversationCryptoManager = dependencies.getConversationCryptoManager;
        this.getMLSGroupManager = typeof dependencies.getMLSGroupManager === 'function'
            ? dependencies.getMLSGroupManager
            : () => null;
        this.createWorkerClient = dependencies.createWorkerClient ?? ((options) => new E2eeMlsWorkerPool(options));

        this.source = 'client-v2-device-identity-manager';
        this._worker = null;
        this._workerNamespaces = new WeakMap();
        this._workerCloseObligations = new WeakMap();
        this._namespaceCloseObligations = new Map();
        this._namespaceCloseCandidates = new WeakMap();
        this._completedNamespaceRetirements = new WeakSet();
        this._namespaceWorkerObligations = new Map();
        this._activeScope = null;
        this._lastServerProfileReadyDetail = null;
        this._lastServerProfileReadyEventContext = null;
        this._sessionGeneration = 0;
        this._pendingRevocationResumeOwners = new Set();
        this._pendingRevocationResumesStopped = false;
        this._pendingRevocationResumeStopPromise = null;
        this._connection = Object.freeze({ connectionGeneration: 0, ready: false });
        this._setupOwner = this._createSetupOwner(Promise.resolve());
        this._onServerProfileReady = event => this.runOwnedSetupAction('admission', turn => {
            const detail = normalizeServerProfileReadyEventDetail(event?.detail);
            return this._handleServerProfileReady({
                detail: { accountAccessMode: detail.accountAccessMode, protocol: detail.protocol,
                    serverProfileId: detail.serverProfileId, ciphersuite: detail.ciphersuite,
                    mlsProtocolVersion: detail.mlsProtocolVersion, userId: detail.userId },
                eventContext: { clientProfileId: detail.clientProfileId, connectionGeneration: detail.connectionGeneration }
            }, turn);
        });
        this._onLinkRequestDecided = event => this.runOwnedSetupAction('link-decision', turn => this._handleLinkRequestDecided(event, turn), event?.detail?.serverProfileId);
        this._diagnostics = Object.freeze({
            source: this.source,
            status: 'created',
            serverProfileId: null,
            userId: null,
            profileStorageId: null,
            localProfileStorage: null,
            deviceId: null,
            activeUserIdentityRoot: null,
            sendReadiness: null,
            trustedDeviceCount: 0,
            pendingLinkRequestCount: 0,
            hasUserRootKey: false,
            lastError: null
        });
        this._setupReconciler = null;
        this._linkingState = Object.freeze({
            ...projectSetup(deriveSetup({})),
            source: this.source,
            heldElsewhere: false,
            identityFormatReset: false,

            serverProfileId: null,
            userId: null,
            deviceId: null,
            pendingLinkRequest: null,
            pendingLinkRequests: Object.freeze([]),
            trustedDevices: Object.freeze([]),
            pendingDeviceRevocations: Object.freeze([]),
            finishedDeviceRevocations: Object.freeze([]),
            activeUserIdentityRoot: null,
            activeUserIdentityRootFingerprint: null,
            hasUserRootKey: false,
            sendReadiness: null,

            lastDecision: null,
            lastError: null
        });

        this.addGlobalEventListener(SERVER_PROFILE_READY_EVENT, this._onServerProfileReady);
        this.addGlobalEventListener(DEVICE_LINK_REQUEST_DECIDED_EVENT, this._onLinkRequestDecided);
    }

    _validateDependencies(dependencies) {
        assertPlainObject(dependencies, 'dependencies');
        const requiredFunctions = [
            'addGlobalEventListener',
            'removeGlobalEventListener',
            'createCustomEvent',
            'dispatchGlobalEvent',
            'getSocket',
            'sendSocketRequest',
            'getCurrentUser',
            'getCurrentUserId',
            'getAuthDisplayName',
            'ensureVerifiedSession',
            'getConversationCryptoManager'
        ];
        for (const functionName of requiredFunctions) {
            if (typeof dependencies[functionName] !== 'function') {
                throw new Error(`[DeviceIdentityManager] dependency ${functionName} is required`);
            }
        }
        if (typeof dependencies.roomClassificationPinStore?.admitEncryptionState !== 'function'
            || typeof dependencies.roomClassificationPinStore.inventoryUnavailable !== 'function') throw new Error('[DeviceIdentityManager] roomClassificationPinStore is required');
        if (typeof dependencies.localStateSetAsideNotice?.publish !== 'function') throw new Error('[DeviceIdentityManager] localStateSetAsideNotice is required');
        if (typeof dependencies.scopeCustody?.acquire !== 'function') {
            throw new Error('[DeviceIdentityManager] scopeCustody is required');
        }
        if (!dependencies.logger?.client || typeof dependencies.logger.client.error !== 'function') {
            throw new Error('[DeviceIdentityManager] logger.client is required');
        }
        const bridge = dependencies.electronBridge;
        if (
            !bridge
            || typeof bridge.e2eeCreateProfileStorageKey !== 'function'
            || typeof bridge.e2eeOpenProfileStorageKey !== 'function'
        ) {
            throw new Error('[DeviceIdentityManager] E2EE secure storage Electron bridge is required');
        }
        if (!Number.isSafeInteger(dependencies.webSocketOpenState)) {
            throw new Error('[DeviceIdentityManager] webSocketOpenState is required');
        }
        if (
            dependencies.createWorkerClient !== undefined
            && typeof dependencies.createWorkerClient !== 'function'
        ) {
            throw new Error('[DeviceIdentityManager] createWorkerClient must be a function');
        }
    }

    openLocalAccount(scope) {
        return this.runOwnedSetupAction('admission', turn => {
            turn.localAdmission = true;
            if (this._activeScope?.scopeKey === `${scope.serverProfileId}:${scope.userId}` && this._diagnostics.status === 'ready') return this._diagnostics;
            return this._startScopeAdmission(localAccountAdmission(scope), turn);
        });
    }

    resumeAfterAuthPersistence({ clientProfileId, userId }) {
        return this.runOwnedSetupAction('admission', turn => {
            const detail = this._lastServerProfileReadyDetail;
            const eventContext = this._lastServerProfileReadyEventContext;
            if (!detail || eventContext?.clientProfileId !== clientProfileId || detail.userId !== userId
                || this._connection.ready !== true || eventContext.connectionGeneration !== this._connection.connectionGeneration
                || this.getCurrentUserId() !== userId || this._diagnostics.status !== 'failed'
                || this._diagnostics.lastError?.code !== 'AUTH_STORAGE_UNAVAILABLE') return null;
            return this._startScopeAdmission({ detail, eventContext }, turn);
        });
    }

    _acceptServerProfileReadyEvent(event) {
        const detail = normalizeServerProfileReadyDetail(event?.detail);
        if (event?.eventContext !== undefined) {
            assertExactObject(
                event.eventContext,
                ['clientProfileId', 'connectionGeneration'],
                'server profile ready event context'
            );
            const connectionGeneration = event.eventContext.connectionGeneration;
            if (!Number.isSafeInteger(connectionGeneration) || connectionGeneration <= 0) {
                throw new Error('[DeviceIdentityManager] server profile ready event context connectionGeneration must be a positive safe integer');
            }
            this._lastServerProfileReadyEventContext = Object.freeze({
                clientProfileId: requireString(event.eventContext.clientProfileId, 'eventContext.clientProfileId'),
                connectionGeneration
            });
        }
        return detail;
    }

    async _refreshAdmittedScope(detail, turn) {
        const owner = {
            eventContext: this._lastServerProfileReadyEventContext,
            socket: this.getSocket(),
            cancellation: new Error('[DeviceIdentityManager] ready refresh superseded')
        };
        const context = this._captureTurnContext({ readyRefreshOwner: owner, turn });
        return await this._refreshReadyScope(detail, context).then((result) => {
            this._assertOperationContext(context);
            return result;
        }, (error) => {
            if (error?.code !== 'E2EE_DEVICE_NOT_TRUSTED') throw error;
            this._assertOperationContext(context);
            return this._rebootstrapReplacedDeviceScope({
                revokedDeviceId: context.scope?.deviceId || null,
                replacementDeviceId: null,
                detail, turn
            });
        }).catch((error) => {
            if (error === owner.cancellation) return null;
            throw error;
        });
    }

    _admittedPointerLost(scopeKey) {
        const admission = this._profileStorageAdmission;
        return this._activeScope?.scopeKey === scopeKey && admission?.lease === this._scopeLease && admission.status === 'PointerLost';
    }

    _admissionIncompleteFor(detail) {
        const admitted = this._lastServerProfileReadyDetail;
        const failedSetup = this._diagnostics.status === 'failed' || this._linkingState.setup.kind === 'storageUnavailable';
        const inactiveUnreadable = !this._activeScope && this._profileStorageAdmission?.status === 'Unreadable';
        return (failedSetup || inactiveUnreadable)
            && admitted?.serverProfileId === detail.serverProfileId && admitted?.userId === detail.userId;
    }

    _firstAdmissionStopped() {
        return this._activeScope?.deviceId === null && this._scopeLease?.snapshot().active?.deviceId === null
            && this._admissionIncompleteFor(this._lastServerProfileReadyDetail);
    }

    async _handleServerProfileReady(event, turn) {
        const detail = this._acceptServerProfileReadyEvent(event);
        const scopeKey = `${detail.serverProfileId}:${detail.userId}`;
        const context = this._captureTurnContext({ turn });
        if (this._admittedPointerLost(scopeKey)) return this._startScopeAdmission(event, turn);
        if (this._activeScope?.scopeKey === scopeKey && this._diagnostics.status === 'ready') {
            this._lastServerProfileReadyDetail = detail;
            return this._refreshAdmittedScope(detail, turn);
        }
        if ((!this._activeScope && ['created', 'signed-out'].includes(this._diagnostics.status))
            || this._admissionIncompleteFor(detail)) {
            return this._startScopeAdmission(event, turn);
        }
        this._lastServerProfileReadyDetail = detail;
        if (this._activeScope?.scopeKey === scopeKey && this._profileStorageAdmission?.lease === this._scopeLease
            && this._profileStorageAdmission.status === 'Unreadable' && this._admittedUnreadableSeal(this._scopeLease)) {
            const state = await this._getDeviceState({ serverProfileId: detail.serverProfileId, deviceId: null }, context);
            return this._publishStorageUnreadableReadiness({ lease: this._scopeLease, error: unreadableSealError(), state, context, storedDeviceIds: [] });
        }
        if (this._activeScope?.scopeKey === scopeKey && this._profileStorageAdmission?.lease === this._scopeLease
            && this._profileStorageAdmission.status === 'Ready' && isRemedyPendingCustody(this._scopeLease.snapshot(), scopeKey)) {
            const stored = await context.worker.listStoredDevices({ userId: context.scope.userId });
            this._assertOperationContext(context);
            const state = await this._getDeviceState({ serverProfileId: detail.serverProfileId, deviceId: null }, context);
            const remedy = remedyStorageStage({ storedDevices: stored.devices, state });
            if (remedy.stage === 'offered') return this._publishStorageUnreadableReadiness({ lease: this._scopeLease,
                error: unreadableSealError(), state, context, storedDeviceIds: stored.devices.map(device => device.deviceId) });
            if (remedy.stage === 'progressed') return this._startScopeAdmission(event, turn);
        }
        if (this._activeScope?.scopeKey === scopeKey && this._profileStorageAdmission?.lease === this._scopeLease
            && this._profileStorageAdmission.status === 'Ready') {
            await this._refreshDeviceLinkingState(context);
            this._assertOperationContext(context, { allowScopeChange: true });
        }
        return this._diagnostics;
    }

    async _startScopeAdmission(event, turn) {
        this._requireSetupTurn(turn);
        turn.startedScopeAdmission = true;
        turn.localAdmission = event?.offline === true;
        const detail = this._acceptServerProfileReadyEvent(event);
        const scopeKey = `${detail.serverProfileId}:${detail.userId}`;
        if (this._activeScope?.scopeKey === scopeKey && this._diagnostics.status === 'ready') {
            return this._refreshAdmittedScope(detail, turn);
        }
        const previousCandidates = [
            ...this._namespaceWorkerObligations.values(),
            ...[...this._namespaceCloseObligations.values()]
                .filter(obligation => !this._completedNamespaceRetirements.has(obligation))
                .flatMap(obligation => this._namespaceCloseCandidates.get(obligation) ?? [])
        ]
            .filter(obligation => obligation.worker !== this._worker && (!obligation.retirementSettlement || obligation.initializationFailure));
        const eventContext = this._lastServerProfileReadyEventContext;
        const retirement = this._retireScope();
        this._lastServerProfileReadyDetail = detail;
        this._lastServerProfileReadyEventContext = eventContext;
        const context = this._captureTurnContext({ turn });
        const initPromise = (async () => {
            try {
                await retirement.settled;
            } catch (error) {
                const ownedFailure = previousCandidates.some(obligation => obligation.initializationFailure === error);
                const failures = !ownedFailure && error instanceof AggregateError ? error.errors : [error];
                if (!failures.length
                    || !failures.every(failure => previousCandidates.some(obligation => obligation.initializationFailure === failure))) {
                    throw error;
                }
                for (const obligation of this._namespaceCloseObligations.values()) {
                    const candidates = this._namespaceCloseCandidates.get(obligation) ?? [];
                    if (!candidates.length || !candidates.every(candidate => previousCandidates.includes(candidate))) continue;
                    await obligation;
                    this._assertOperationContext(context);
                    if (candidates.some(candidate => candidate.closeFailure)) {
                        throw error;
                    }
                    this._completedNamespaceRetirements.add(obligation);
                }
            }
            if (event?.takeOver === true) this._logScopeCustodyTransition('takeover-local-retirement-settled');
            this._assertOperationContext(context);
            try {
                this._pendingRevocationResumesStopped = false;
                this._pendingRevocationResumeStopPromise = null;
                return await this._initializeScope(detail, scopeKey, context, event?.takeOver === true, event?.offline === true);
            } catch (error) {
                this._assertOperationContext(context, { allowScopeChange: true, allowWorkerChange: true });
                throw error;
            }
        })();
        const result = await initPromise;
        this._assertOperationContext(context, { allowScopeChange: true, allowWorkerChange: true });
        return result;
    }

    async _initializeScope(detail, scopeKey, initialContext, takeOver, offline) {
        this._assertOperationContext(initialContext);
        const userId = this._resolveAuthenticatedUserId(detail.userId);
        const deviceLabel = this._resolveDeviceLabel();
        this._assertOperationContext(initialContext);
        this._setDiagnostics({
            status: 'initializing',
            serverProfileId: detail.serverProfileId,
            userId,
            profileStorageId: null,
            localProfileStorage: null,
            deviceId: null,
            activeUserIdentityRoot: null,
            sendReadiness: null,
            trustedDeviceCount: 0,
            pendingLinkRequestCount: 0,
            hasUserRootKey: false,
            lastError: null
        });

        this._setLinkingState(projectSetup(deriveSetup({})));
        this._logScopeCustodyTransition('acquire-requested', { takeOver });
        const acquired = await this._scopeCustody.acquire({ serverProfileId: detail.serverProfileId, userId, takeOver });
        this._logScopeCustodyTransition('acquire-outcome', { takeOver, status: acquired.status });
        try {
            this._assertOperationContext(initialContext);
        } catch (error) {
            if (acquired.status === 'held') await acquired.lease.release();
            throw error;
        }
        if (acquired.status === 'held-elsewhere') return this._transitionToHeldElsewhere(detail);
        if (acquired.status === 'record-invalid') {
            throw acquired.error;
        }
        const lease = acquired.lease;
        this._scopeLease = lease;
        this._createSetupReconciler();
        let retirementGeneration = initialContext.generation;
        lease.lost.then(async () => {
            const current = this._sessionGeneration === initialContext.generation && this._scopeLease === lease;
            this._logScopeCustodyTransition('custody-lost', { current });
            if (!current) return;
            const eventContext = this._lastServerProfileReadyEventContext;
            const retirement = this.retireSignedOutSession();
            this._lastServerProfileReadyDetail = detail;
            this._lastServerProfileReadyEventContext = eventContext;
            retirementGeneration = this._sessionGeneration;
            await retirement.settled;
            this._logScopeCustodyTransition('custody-loss-retirement-settled', { current: this._sessionGeneration === retirementGeneration });
            if (this._sessionGeneration !== retirementGeneration) return;
            await this.runOwnedSetupAction('held-elsewhere', () => {
                this._transitionToHeldElsewhere(detail);
                this.dispatchGlobalEvent(this.createCustomEvent(DEVICE_IDENTITY_SCOPE_CUSTODY_LOST_EVENT, {
                    detail: { serverProfileId: detail.serverProfileId, userId: detail.userId }
                }));
            });
        }).catch(error => {
            if (this._sessionGeneration === retirementGeneration) this._recordFailure(error, 'scope-custody-retirement');
            else this.logger.client.error('[DeviceIdentityManager] retired scope custody failed', sanitizeFailure(error));
        });
        this._setLinkingState({ heldElsewhere: false, });

        const admitted = await this.admitProfileStorage(lease, { detail, userId, scopeKey, context: initialContext });
        if (admitted.status === 'superseded') return admitted;
        if (admitted.status === 'VerifyUnavailable') {
            const error = Object.assign(new Error("Could not check this server's identity. Reconnect to try again. Your encrypted history is unchanged."),
                { code: 'profile_storage_verification_unavailable' });
            throw error;
        }
        if (admitted.status === 'Unreadable') {
            if (!this._admittedUnreadableSeal(lease)) {
                throw unreadableSealError();
            }
            this._assertOperationContext(initialContext);
            this._activeScope = Object.freeze({ scopeKey, serverProfileId: detail.serverProfileId, userId,
                profileStorageId: lease.candidates()[0].profileStorageId, deviceId: null });
            const context = this._captureTurnContext(initialContext);
            const state = offline ? null
                : await this._getDeviceState({ serverProfileId: detail.serverProfileId, deviceId: null }, context);
            return this._publishStorageUnreadableReadiness({ lease, error: unreadableSealError(), state, context, storedDeviceIds: [] });
        }
        const context = admitted.context;
        const profileStorage = admitted.profileStorage;
        const storedDeviceId = lease.snapshot().active?.deviceId ?? null;
        this._setDiagnostics({ profileStorageId: profileStorage.profileStorageId });
        if (admitted.status === 'Ready' && isRemedyPendingCustody(lease.snapshot(), scopeKey)) {
            const stored = await context.worker.listStoredDevices({ userId });
            this._assertOperationContext(context);
            const state = offline ? null
                : await this._getDeviceState({ serverProfileId: detail.serverProfileId, deviceId: null }, context);
            this._assertOperationContext(context);
            const remedy = remedyStorageStage({ storedDevices: stored.devices, state });
            if (remedy.stage !== 'progressed') {
                return this._publishStorageUnreadableReadiness({ lease, error: unreadableSealError(), state, context,
                    storedDeviceIds: stored.devices.map(device => device.deviceId) });
            }
            const resumed = await this._resumeRecordedRemedy({ remedy, context });
            if (resumed.status === 'ready') this._resumePendingDeviceRevocationsInBackground();
            return resumed;
        }
        if (offline) {
            if (admitted.status === 'Ready' && (storedDeviceId === null
                || (await this._assertLocalDeviceStored(storedDeviceId, context)).status === 'missing')) {
                this._profileStorageAdmission = Object.freeze({ lease, status: 'PointerLost', deviceId: storedDeviceId });
                this._setDiagnostics({ deviceId: storedDeviceId });
                await this.reconcileSetup('offline-admission', { turn: initialContext.turn });
                return Object.freeze({ ...admitted, status: 'PointerLost' });
            }
            this._setDiagnostics({ status: admitted.status === 'CoreUnavailable' ? 'recovery-required' : 'ready', deviceId: storedDeviceId });
            if (admitted.status === 'CoreUnavailable') await this.reconcileSetup('offline-admission', { turn: initialContext.turn });
            this._assertOperationContext(context, { allowScopeChange: true });
            if (admitted.status === 'Ready') this.dispatchGlobalEvent(this.createCustomEvent('e2ee-local-profile-ready', {
                detail: { serverProfileId: detail.serverProfileId, userId, deviceId: storedDeviceId }
            }));
            return admitted;
        }
        const state = await this._getDeviceState({ serverProfileId: detail.serverProfileId, deviceId: null }, context);
        this._assertOperationContext(context);
        if (admitted.status === 'CoreUnavailable') {
            const error = Object.assign(new Error('This device encryption data could not be read and has been kept.'), { code: 'profile_record_unavailable' });
            return this._publishCoreUnavailableReadiness({ storedDeviceId, state, error, context });
        }
        const trustResult = detail.accountAccessMode === 'account_deletion_cleanup'
            ? await this._admitDeletionCleanupDevice({ userId, state, storedDeviceId, context })
            : await this._ensureTrustedDevice({
                serverProfileId: detail.serverProfileId,
                userId,
                deviceLabel,
                state,
                storedDeviceId,
                selection: 'stored',
                startup: true,
                context
            });
        if (trustResult.status === 'superseded' || trustResult.status === 'refused') return trustResult;
        this._assertOperationContext(context);
        if (trustResult.status === 'missing-local-device') {
            this._activeScope = Object.freeze({ ...context.scope, deviceId: trustResult.deviceId });
            return this._transitionToMissingLocalDeviceState({ serverProfileId: detail.serverProfileId, userId,
                deviceId: trustResult.deviceId, state }, this._captureTurnContext(initialContext));
        }
        if (trustResult.status === 'pending-link') {
            const linkingState = trustResult.state;
            const pendingLinkRequests = linkingState.pendingLinkRequests.some(request => request.requestId === trustResult.linkRequest.requestId)
                ? linkingState.pendingLinkRequests : [...linkingState.pendingLinkRequests, trustResult.linkRequest];
            this._activeScope = Object.freeze({ ...context.scope, deviceId: trustResult.deviceId });
            this._setDiagnostics({
                status: 'pending-link',
                serverProfileId: detail.serverProfileId,
                userId,
                deviceId: trustResult.deviceId,
                activeUserIdentityRoot: linkingState.activeUserIdentityRoot,
                sendReadiness: null,
                trustedDeviceCount: linkingState.trustedDevices.length,
                pendingLinkRequestCount: pendingLinkRequests.length,
                lastError: null
            });
            this._setLinkingState({

                serverProfileId: detail.serverProfileId,
                userId,
                deviceId: trustResult.deviceId,
                pendingLinkRequest: trustResult.linkRequest,
                pendingLinkRequests,
                trustedDevices: linkingState.trustedDevices,
                activeUserIdentityRoot: linkingState.activeUserIdentityRoot,
                sendReadiness: null,

                lastDecision: null,
                lastError: null
            });
            await this.reconcileSetup('startup-pending', { turn: initialContext.turn });
            return this._diagnostics;
        }

        if (trustResult.status === 'recovery-required') {
            this._activeScope = Object.freeze({ ...context.scope, deviceId: trustResult.deviceId });
            const readiness = this._localRecoveryRequiredReadiness({ serverProfileId: detail.serverProfileId, userId,
                deviceId: trustResult.deviceId, state, recoveryRequired: trustResult.recoveryRequired });
            this._setDiagnostics({
                status: 'recovery-required',
                serverProfileId: detail.serverProfileId,
                userId,
                deviceId: trustResult.deviceId,
                activeUserIdentityRoot: state.activeUserIdentityRoot,
                sendReadiness: readiness,
                trustedDeviceCount: state.trustedDevices.length,
                pendingLinkRequestCount: state.pendingLinkRequests.length,
                lastError: null
            });
            this._setLinkingState({

                serverProfileId: detail.serverProfileId,
                userId,
                deviceId: trustResult.deviceId,
                pendingLinkRequest: null,
                pendingLinkRequests: state.pendingLinkRequests,
                trustedDevices: state.trustedDevices,
                activeUserIdentityRoot: state.activeUserIdentityRoot,
                sendReadiness: readiness,

                lastDecision: null,
                lastError: null
            });
            return this._diagnostics;
        }

        const activeDeviceId = trustResult.deviceId;
        const localDeviceStored = await this._assertLocalDeviceStored(activeDeviceId, context);
        this._assertOperationContext(context);
        this._activeScope = Object.freeze({ ...context.scope, deviceId: activeDeviceId });
        const readyContext = this._captureTurnContext(initialContext);
        if (localDeviceStored.status === 'missing') {
            return this._transitionToMissingLocalDeviceState({
                serverProfileId: detail.serverProfileId,
                userId,
                deviceId: activeDeviceId,
                state
            }, readyContext);
        }
        const readyState = await this._getDeviceState({
            serverProfileId: detail.serverProfileId,
            deviceId: activeDeviceId
        }, readyContext);
        this._assertOperationContext(readyContext);
        const readyEvaluation = this._evaluateSendReadinessFromDeviceState({
            roomId: null,
            state: readyState,
            deviceId: activeDeviceId
        });
        if (readyEvaluation.status === 'recovery-required') {
            return this._transitionToRecoveryRequiredFromEvaluation({
                serverProfileId: detail.serverProfileId,
                userId,
                deviceId: activeDeviceId,
                state: readyState,
                readiness: readyEvaluation
            }, readyContext);
        }
        await this._publishReadyIdentity({
            serverProfileId: detail.serverProfileId,
            userId,
            deviceId: activeDeviceId,
            state: readyState,
            readiness: readyEvaluation
        }, readyContext);
        this._resumePendingDeviceRevocationsInBackground();
        return this._diagnostics;
    }

    observeConnectionChanged({ connectionGeneration, ready }) {
        const becameReady = ready === true
            && (this._connection.ready !== true || this._connection.connectionGeneration !== connectionGeneration);
        this._connection = Object.freeze({ connectionGeneration, ready: ready === true });
        if (becameReady) this._resumePendingDeviceRevocationsInBackground();
    }

    // retry/offline handling: a device revocation interrupted mid-drain
    // (revoking device crashed or went offline between room remove-commits)
    // leaves the target 'revocation_pending'. Any of the user's trusted devices
    // resumes the drain once identity and connection are both ready.
    _resumePendingDeviceRevocationsInBackground() {
        if (this._pendingRevocationResumesStopped || this._connection.ready !== true) return;
        if (this._diagnostics.status !== 'ready' || this._lastServerProfileReadyDetail?.accountAccessMode !== 'normal') return;
        const connectionGeneration = this._connection.connectionGeneration;
        if ([...this._pendingRevocationResumeOwners].some((running) => running.connectionGeneration === connectionGeneration)) return;
        const owner = {
            context: this._captureOperationContext(),
            connectionGeneration,
            socket: this.getSocket(),
            cancellation: new Error('[DeviceIdentityManager] background revocation resume stopped'),
            rawTasks: [],
            ownedRoomFailures: new WeakSet(),
            promise: null
        };
        this._pendingRevocationResumeOwners.add(owner);
        owner.promise = this._runBackgroundRevocationResume(owner);
        owner.promise.then(
            () => this._pendingRevocationResumeOwners.delete(owner),
            (error) => {
                this._pendingRevocationResumeOwners.delete(owner);
                this.logger.client[workerLossLogLevel(error)]('[DeviceIdentityManager] Pending device revocation resume failed', {
                    error: errorSummary(error)
                });
            }
        );
    }

    _assertRevocationResumeOwner(owner, context) {
        this._assertOperationContext(context);
        if (owner && this._pendingRevocationResumesStopped) throw owner.cancellation;
    }

    async _runBackgroundRevocationResume(owner) {
        const failures = new Set();
        let result = null;
        try {
            result = await this._resumePendingDeviceRevocations(owner.context, owner);
        } catch (error) {
            if (error !== owner.cancellation && !isConnectionCancellation(error, owner.socket)) failures.add(error);
        }
        const outcomes = await Promise.all(owner.rawTasks);
        for (const outcome of outcomes) {
            if (outcome.status !== 'rejected' || owner.ownedRoomFailures.has(outcome.reason)) continue;
            if (outcome.connectionLease && this.getMLSGroupManager().socketGateway.isOwnedConnectionCancellation(
                outcome.reason, outcome.connectionLease
            )) failures.delete(outcome.reason);
            else failures.add(outcome.reason);
        }
        if (failures.size === 1) throw failures.values().next().value;
        if (failures.size > 1) {
            throw new AggregateError([...failures], '[DeviceIdentityManager] background revocation resume failed');
        }
        if (result?.revocations.length > 0) {
            this.logger.client.debug?.('[DeviceIdentityManager] Resumed pending device revocations', {
                resumedDeviceCount: result.revocations.length,
                pendingDeviceCount: result.pendingDeviceRevocations.length
            });
        }
    }

    stopPendingDeviceRevocationResumes() {
        this._pendingRevocationResumesStopped = true;
        if (!this._pendingRevocationResumeStopPromise) {
            const tasks = [...this._pendingRevocationResumeOwners].map((owner) => owner.promise);
            this._pendingRevocationResumeStopPromise = Promise.allSettled(tasks).then((outcomes) => {
                const failures = outcomes.filter((outcome) => outcome.status === 'rejected').map((outcome) => outcome.reason);
                if (failures.length > 0) {
                    throw new AggregateError(failures, '[DeviceIdentityManager] background revocation resume teardown failed');
                }
            });
        }
        return this._pendingRevocationResumeStopPromise;
    }

    async _storeActiveDeviceId(deviceId, context) {
        const result = await this._scopeLease.storeActiveDeviceId(deviceId);
        this._assertOperationContext(context);
        if (result.status === 'committed' && this._profileStorageAdmission?.lease === this._scopeLease
            && this._profileStorageAdmission.status === 'CoreUnavailable') {
            this._profileStorageAdmission = Object.freeze({ lease: this._scopeLease, status: 'Ready', deviceId });
        }
        return result;
    }

    async admitProfileStorage(lease, options) {
        const fresh = options.freshFor !== undefined;
        if (fresh && !(options.freshFor === 'storage-unreadable' && this._profileStorageAdmission?.lease === lease
            && this._profileStorageAdmission.status === 'Unreadable')) {
            throw new Error('[DeviceIdentityManager] fresh profile storage requires an unreadable seal');
        }
        const candidates = fresh ? [{ candidateId: null, deviceId: null }]
            : options.profileStorage ? [{ ...options.profileStorage, candidateId: null }] : [...lease.candidates()];
        const hadCandidates = !fresh && candidates.length > 0;
        if (candidates.length === 0) candidates.push({ candidateId: null, deviceId: null });
        let verificationUnavailable = false;
        let coreUnavailable = false;
        this._profileStorageAdmission = Object.freeze({ lease, status: 'Reading' });
        const initializeStorage = async (worker, serverProfileId, profileStorage) => {
            const result = await worker.initializeProfileStorage({ serverProfileId,
                profileStorageId: profileStorage.profileStorageId, storageBackend: STORAGE_BACKEND,
                sealedStorageKey: profileStorage.storageKey });
            coreUnavailable = profileStorage.deviceId
                ? result.unavailableRecordKeys.includes(`device:${profileStorage.deviceId}:core`)
                : result.unavailableRecordKeys.some(key => /^device:.*:core$/.test(key));
            return { setAsideCount: result.setAsideCount };
        };
        for (const candidate of candidates) {
            this._assertOperationContext(options.context);
            let storage;
            try {
                storage = options.profileStorage ?? (fresh ? await lease.createFresh({ reason: 'identity-replacement',
                    assertCurrent: () => this._assertOperationContext(options.context) })
                    : await lease.openOrCreate({ allowCreate: options.allowCreate !== false,
                        candidateId: candidate.candidateId, assertCurrent: () => this._assertOperationContext(options.context) }));
                if (storage.status === 'superseded') return storage;
                if (fresh && storage.status !== undefined) {
                    this._profileStorageAdmission = Object.freeze({ lease, status: 'Unreadable' });
                    return { status: 'FreshRefused', refusal: storage.status };
                }
                if (storage.status === 'VerifyUnavailable') { verificationUnavailable = true; continue; }
                if (storage.status === 'Unreadable') continue;
                this._setDiagnostics({ localProfileStorage: Object.freeze({
                    trustedDeviceCount: null, references: Object.freeze({ activePresent: hadCandidates && candidates[0].candidateId === null,
                        sealedStorageKeyPresent: hadCandidates && Boolean(candidates[0].sealedStorageKey), activeDeviceIdPresent: hadCandidates && candidates[0].deviceId !== null,
                        retainedRecordCount: candidates.filter(item => item.candidateId !== null).length, anyPresent: hadCandidates }),
                    storedProfileStorageId: hadCandidates ? candidates[0].profileStorageId : null,
                    attemptedProfileStorageId: storage.profileStorageId, sealSource: hadCandidates ? 'opened' : 'created-for-scope' }) });
                const beforePublish = async worker => {
                    let promoted;
                    try { promoted = candidate.candidateId === null ? { status: 'committed' } : await lease.promote(candidate.candidateId); }
                    catch (cause) {
                        throw Object.assign(new Error('Could not save the selected encryption profile. Your data has been kept.', { cause }),
                            { code: 'profile_storage_commit_failed' });
                    }
                    this._assertOperationContext(options.context);
                    if (promoted.status !== 'committed') throw Object.assign(new Error('Profile storage admission was superseded'), { code: E2EE_STALE_OPERATION_CODE });
                    let rooms;
                    try { rooms = await worker.listRoomEncryptionEvidence({}); }
                    catch (error) {
                        if (!['storage_read_failed', 'profile_storage_unavailable', E2EE_WORKER_CRASHED_CODE, E2EE_WORKER_UNAVAILABLE_CODE].includes(error?.code)) throw error;
                        this._assertOperationContext(options.context);
                        this._roomClassificationPinStore.inventoryUnavailable(options.detail.serverProfileId, error);
                        this.logger.client.debug('[DeviceIdentityManager] Local room privacy inventory is temporarily unavailable', { error });
                    }
                    this._assertOperationContext(options.context);
                    if (rooms) await this._roomClassificationPinStore.admitEncryptionState(options.detail.serverProfileId, rooms);
                    this._assertOperationContext(options.context);
                };
                const context = await this._initializeLocalProfileScope({ ...options,
                    initializeStorage, beforePublish, profileStorage: { ...storage, deviceId: candidate.deviceId } });
                const status = coreUnavailable ? 'CoreUnavailable' : 'Ready';
                this._profileStorageAdmission = Object.freeze({ lease, status, deviceId: candidate.deviceId });
                return { status, context, profileStorage: storage, hadCandidates };
            } catch (error) {
                if (fresh && error?.code === 'AUTH_STORAGE_UNAVAILABLE') {
                    this._assertOperationContext(options.context, { allowScopeChange: true, allowWorkerChange: true });
                    this._profileStorageAdmission = Object.freeze({ lease, status: 'Unreadable' });
                    return { status: 'FreshRefused', refusal: 'AuthUnavailable' };
                }
                if (error?.code !== IDENTITY_FORMAT_RESET_REQUIRED && error?.code !== 'profile_storage_unavailable'
                    && !isUnreadableSealedStorageKeyError(error) && error?.code !== 'E2EE_SEALED_STORAGE_KEY_MISSING') throw error;
                this._assertOperationContext(options.context, { allowScopeChange: true, allowWorkerChange: true });
                if (error?.code === IDENTITY_FORMAT_RESET_REQUIRED) {
                    await this._disposeFormatRefusedNamespace({ serverProfileId: options.detail.serverProfileId,
                        profileStorageId: candidate.profileStorageId, error, context: options.context });
                    throw error;
                }
                if (error.code !== 'profile_storage_unavailable' && !isUnreadableSealedStorageKeyError(error)
                    && error.code !== 'E2EE_SEALED_STORAGE_KEY_MISSING') throw error;
                const namespace = JSON.stringify([options.detail.serverProfileId, storage?.profileStorageId ?? candidate.profileStorageId]);
                const closing = this._namespaceCloseObligations.get(namespace);
                const obligation = this._namespaceWorkerObligations.get(namespace)
                    ?? this._namespaceCloseCandidates.get(closing)?.find(candidate => candidate.initializationFailure === error);
                if (obligation) {
                    await this._retainWorkerClose(obligation.worker);
                    this._assertOperationContext(options.context);
                    obligation.initializationFailure = null;
                    const retirement = this._namespaceCloseObligations.get(namespace);
                    if (retirement) this._completedNamespaceRetirements.add(retirement);
                }
            }
        }
        const status = verificationUnavailable ? 'VerifyUnavailable' : 'Unreadable';
        this._profileStorageAdmission = Object.freeze({ lease, status });
        return { status };
    }

    async _disposeFormatRefusedNamespace({ serverProfileId, profileStorageId, error, context }) {
        const namespace = JSON.stringify([serverProfileId, profileStorageId]);
        const closing = this._namespaceCloseObligations.get(namespace);
        const live = this._namespaceWorkerObligations.get(namespace);
        const obligation = live?.initializationFailure === error ? live
            : this._namespaceCloseCandidates.get(closing)?.find(candidate => candidate.initializationFailure === error);
        if (!obligation) throw new Error('[DeviceIdentityManager] format-refused worker namespace custody is missing');
        try {
            await this._retainWorkerClose(obligation.worker);
        } catch (closeFailure) {
            obligation.initializationFailure = closeFailure;
            throw closeFailure;
        }
        this._assertOperationContext(context);
        obligation.initializationFailure = null;
        const retirement = this._namespaceCloseObligations.get(namespace);
        if (retirement) this._completedNamespaceRetirements.add(retirement);
    }

    async _initializeLocalProfileScope({
        detail,
        userId,
        scopeKey,
        profileStorage,
        context,
        remediation = false,
        initializeStorage,
        beforePublish
    }) {
        const namespace = JSON.stringify([detail.serverProfileId, profileStorage.profileStorageId]);
        this._assertOperationContext(context);
        const previous = this._namespaceCloseObligations.get(namespace);
        if (previous && !this._completedNamespaceRetirements.has(previous)) {
            await previous;
            this._assertOperationContext(context);
            const candidates = this._namespaceCloseCandidates.get(previous) ?? [];
            const failures = [...new Set(candidates.map(candidate => candidate.closeFailure).filter(Boolean))];
            if (failures.length === 1) throw failures[0];
            if (failures.length) throw new AggregateError(failures, '[DeviceIdentityManager] namespace retirement failed');
            this._completedNamespaceRetirements.add(previous);
        }
        const admission = this._admitWorkerNamespace(namespace, context);
        const obligation = admission.obligation;
        if (admission.status === 'refused') {
            if (!this._sameOperationContext(obligation.context, context)
                && !(obligation.context.generation === context.generation
                    && obligation.worker === context.worker)) {
                throw new Error('[DeviceIdentityManager] worker namespace belongs to another operation context');
            }
            await obligation.initialization;
            this._assertOperationContext(context, { allowScopeChange: true, allowWorkerChange: true });
            if (obligation.retiring || this._worker !== obligation.worker) {
                throw new Error('[DeviceIdentityManager] worker namespace was retired during initialization');
            }
            return this._captureTurnContext(context);
        }
        obligation.remediation = remediation;
        this._initializeNamespaceWorker(obligation, { detail, userId, scopeKey, profileStorage, context, initializeStorage, beforePublish })
            .then(obligation.resolveInitialization, obligation.rejectInitialization);
        return await obligation.initialization;
    }

    _admitWorkerNamespace(namespace, context) {
        this._assertOperationContext(context);
        const previous = this._namespaceWorkerObligations.get(namespace);
        if (previous) {
            return { status: 'refused', reason: 'namespace-live', obligation: previous };
        }
        let settleRawInitialization;
        let resolveInitialization;
        let rejectInitialization;
        const obligation = {
            namespace,
            context,
            worker: null,
            retiring: false,
            retirementSettlement: null,
            workerUnavailableError: null,
            initializationFailure: null,
            closeFailure: null,
            rawInitializationSettled: new Promise((resolve) => { settleRawInitialization = resolve; }),
            initialization: new Promise((resolve, reject) => {
                resolveInitialization = resolve;
                rejectInitialization = reject;
            }),
            settleRawInitialization,
            resolveInitialization,
            rejectInitialization
        };
        this._namespaceWorkerObligations.set(namespace, obligation);
        return { status: 'admitted', obligation };
    }

    _publishEncryptedRecordSetAsideCount(count) {
        if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid encrypted record archive count');
        this._encryptedRecordSetAsideCount = Math.max(this._encryptedRecordSetAsideCount, count);
        this._localStateSetAsideNotice.publish('encrypted-records', this._encryptedRecordSetAsideCount);
    }

    async _initializeNamespaceWorker(obligation, { detail, userId, scopeKey, profileStorage, context, initializeStorage, beforePublish }) {
        try {
            obligation.worker = this.createWorkerClient({
                workerClientOptions: {
                    onSetAsideCount: count => this._publishEncryptedRecordSetAsideCount(count)
                },
                onWorkerCrashed: (error) => this._handleWorkerCrashed({ generation: context.generation, scopeKey, worker: obligation.worker }, error),
                onWorkerUnavailable: (error) => this._handleWorkerUnavailable({ generation: context.generation, scopeKey, worker: obligation.worker }, error)
            });
            this._workerNamespaces.set(obligation.worker, obligation.namespace);
            let restored;
            try {
                restored = await initializeStorage(obligation.worker, detail.serverProfileId, profileStorage);
            } catch (error) {
                if (!obligation.retiring || !isOwnedWorkerPoolCancellation(obligation.worker, error)) {
                    obligation.initializationFailure = error;
                }
                throw error;
            } finally {
                obligation.settleRawInitialization();
            }
            this._assertOperationContext(context);
            if (obligation.workerUnavailableError) throw obligation.workerUnavailableError;
            await beforePublish(obligation.worker);
            this._assertOperationContext(context);
            if (obligation.workerUnavailableError) throw obligation.workerUnavailableError;
            this._publishEncryptedRecordSetAsideCount(restored.setAsideCount);
            this._assertOperationContext(context);
            this._worker = obligation.worker;
            this._activeScope = Object.freeze({
                scopeKey,
                serverProfileId: detail.serverProfileId,
                userId,
                profileStorageId: profileStorage.profileStorageId,
                deviceId: profileStorage.deviceId ?? null
            });
            return this._captureTurnContext(context);
        } catch (error) {
            obligation.settleRawInitialization();
            if (obligation.worker) {
                this._retainWorkerClose(obligation.worker);
            } else if (this._namespaceWorkerObligations.get(obligation.namespace) === obligation) {
                this._namespaceWorkerObligations.delete(obligation.namespace);
            }
            throw error;
        }
    }

    async _provisionRemediationWorkerScope(activeScope, context) {
        if (context.worker) return context;
        const unreadable = this._profileStorageAdmission?.lease === this._scopeLease && this._profileStorageAdmission.status === 'Unreadable';
        const initialized = await this.admitProfileStorage(this._scopeLease, {
            detail: { serverProfileId: activeScope.serverProfileId }, userId: activeScope.userId,
            scopeKey: activeScope.scopeKey, context, remediation: true,
            ...(unreadable ? { freshFor: 'storage-unreadable' } : { allowCreate: false })
        });
        if (initialized.status === 'superseded') return initialized;
        if (initialized.status !== 'Ready' && initialized.status !== 'CoreUnavailable') {
            const outcome = initialized.status === 'FreshRefused' ? initialized.refusal : initialized.status;
            throw Object.assign(new Error('Encrypted local storage could not be opened. Your data has been kept.'),
                { code: ['VerifyUnavailable', 'AuthUnavailable'].includes(outcome) ? 'profile_storage_verification_unavailable' : 'E2EE_SEALED_STORAGE_KEY_UNREADABLE' });
        }
        return initialized.context;
    }

    async _refreshReadyScope(detail, context) {
        this._assertOperationContext(context);
        const activeScope = context.scope;
        const deviceId = activeScope?.deviceId;
        if (typeof deviceId !== 'string' || !deviceId) {
            throw new Error('[DeviceIdentityManager] ready E2EE scope is missing active deviceId');
        }
        const state = await this._getDeviceState({
            serverProfileId: detail.serverProfileId,
            deviceId
        }, context);
        this._assertOperationContext(context);
        const readiness = this._evaluateSendReadinessFromDeviceState({
            roomId: null,
            state,
            deviceId
        });
        if (readiness.status === 'recovery-required') {
            return this._transitionToRecoveryRequiredFromEvaluation({
                serverProfileId: detail.serverProfileId,
                userId: detail.userId,
                deviceId,
                state,
                readiness
            }, context);
        }
        await this._publishReadyIdentity({
            serverProfileId: detail.serverProfileId,
            userId: detail.userId,
            deviceId,
            state,
            readiness,
            lastDecision: this._linkingState.setup.decision?.linkRequest ?? null
        }, context);
        return this._diagnostics;
    }

    async _publishReadyIdentity({
        serverProfileId,
        userId,
        deviceId,
        state,
        readiness,
        lastDecision = null
    }, context) {
        this._assertOperationContext(context);
        const authority = await this._verifyOwnAuthority(deviceId, state, context);
        this._assertOperationContext(context);
        if (authority.status === 'recovery-required') {
            return this._transitionToRecoveryRequiredFromEvaluation({ serverProfileId, userId, deviceId, state,
                readiness: { ...readiness, status: 'recovery-required', recoveryRequired: authority.recoveryRequired } }, context);
        }
        await this.reconcileSetup('identity-publication', { turn: context.turn, snapshot: { state, deviceId, localDevices: [],
            decision: this._linkingState.setup.decision, intent: state.pendingIdentityReplacement, authorityMatches: true } });
        this._assertOperationContext(context);
        const activeUserIdentityRootFingerprint = state.activeUserIdentityRoot?.rootPublicKey
            ? await deriveUserRootFingerprint(state.activeUserIdentityRoot.rootPublicKey)
            : null;
        this._assertOperationContext(context);
        const readyEventContext = context.readyRefreshOwner
            ? context.readyRefreshOwner.eventContext : this._lastServerProfileReadyEventContext;
        if (!readyEventContext) {
            throw new Error('[DeviceIdentityManager] server profile ready event context is required before identity-ready publication');
        }
        this._setDiagnostics({
            status: 'ready',
            serverProfileId,
            userId,
            deviceId,
            activeUserIdentityRoot: state.activeUserIdentityRoot,
            sendReadiness: readiness,
            trustedDeviceCount: state.trustedDevices.length,
            pendingLinkRequestCount: state.pendingLinkRequests.length,
            lastError: null
        });
        this._assertOperationContext(context);
        this._setLinkingState({

            serverProfileId,
            userId,
            deviceId,
            pendingLinkRequest: null,
            pendingLinkRequests: state.pendingLinkRequests,
            trustedDevices: state.trustedDevices,
            activeUserIdentityRoot: state.activeUserIdentityRoot,
            activeUserIdentityRootFingerprint,
            sendReadiness: readiness,

            lastDecision,
            lastError: null
        });
        this._assertOperationContext(context);
        this.dispatchGlobalEvent(this.createCustomEvent(DEVICE_IDENTITY_READY_EVENT, {
            detail: {
                serverProfileId,
                userId,
                deviceId,
                clientProfileId: readyEventContext.clientProfileId,
                connectionGeneration: readyEventContext.connectionGeneration
            }
        }));
        this._assertOperationContext(context);
        this.logger.client.debug?.('[DeviceIdentityManager] E2EE device identity ready', {
            hasServerProfileId: true,
            hasDeviceId: true
        });
    }

    _evaluateSendReadinessFromDeviceState({ roomId, state, deviceId }) {
        const localDevice = state.trustedDevices.find((device) => device?.deviceId === deviceId) || null;
        const activeRoot = state.activeUserIdentityRoot;
        const localIdentity = localDevice
            ? Object.freeze({
                deviceId: requireString(localDevice.deviceId, 'localDevice.deviceId'),
                trustState: requireString(localDevice.trustState, 'localDevice.trustState'),
                identityEligibility: requireString(localDevice.identityEligibility, 'localDevice.identityEligibility'),
                userIdentityGeneration: Number(localDevice.userIdentityGeneration),
                userIdentityPublicKey: requireString(localDevice.userIdentityPublicKey, 'localDevice.userIdentityPublicKey')
            })
            : null;
        const base = {
            source: this.source,
            serverProfileId: state.serverProfileId,
            userId: this._activeScope?.userId || null,
            deviceId,
            roomId,
            activeUserIdentityRoot: activeRoot,
            localIdentity
        };

        if (!localIdentity) {
            return Object.freeze({
                ...base,
                status: 'recovery-required',
                recoveryRequired: Object.freeze({
                    reason: 'stale-local-device',
                    message: 'This device is no longer trusted for encrypted chat.'
                })
            });
        }
        if (localIdentity.trustState !== 'trusted') {
            return Object.freeze({
                ...base,
                status: 'recovery-required',
                recoveryRequired: Object.freeze({
                    reason: 'revoked-local-device',
                    message: 'This encrypted chat device was revoked.'
                })
            });
        }
        if (!activeRoot || localIdentity.identityEligibility === 'no-active-root') {
            return Object.freeze({
                ...base,
                status: 'recovery-required',
                recoveryRequired: Object.freeze({
                    reason: 'no-active-root',
                    message: 'Encrypted chat has no active user identity root.'
                })
            });
        }
        if (!Number.isSafeInteger(localIdentity.userIdentityGeneration)) {
            throw new Error('[DeviceIdentityManager] local device userIdentityGeneration must be an integer');
        }
        if (localIdentity.userIdentityGeneration !== activeRoot.generation) {
            return Object.freeze({
                ...base,
                status: 'recovery-required',
                recoveryRequired: Object.freeze({
                    reason: 'mismatched-generation',
                    message: 'This device uses a different encrypted chat identity generation.'
                })
            });
        }
        if (localIdentity.identityEligibility !== 'eligible') {
            return Object.freeze({
                ...base,
                status: 'recovery-required',
                recoveryRequired: Object.freeze({
                    reason: 'stale-local-device',
                    message: 'This device uses an old encrypted chat identity root.'
                })
            });
        }
        return Object.freeze({
            ...base,
            status: 'ready',
            recoveryRequired: null
        });
    }

    _cachedReadySendReadiness({ activeScope, roomId }) {
        if (this._diagnostics.status !== 'ready') {
            return null;
        }
        const cached = this._diagnostics.sendReadiness;
        if (!cached || cached.status !== 'ready') {
            return null;
        }
        if (
            cached.serverProfileId !== activeScope.serverProfileId ||
            cached.userId !== activeScope.userId ||
            cached.deviceId !== activeScope.deviceId
        ) {
            return null;
        }
        if (
            !cached.localIdentity ||
            cached.localIdentity.deviceId !== activeScope.deviceId ||
            cached.localIdentity.trustState !== 'trusted' ||
            cached.localIdentity.identityEligibility !== 'eligible' ||
            !cached.activeUserIdentityRoot
        ) {
            return null;
        }
        if (cached.localIdentity.userIdentityGeneration !== cached.activeUserIdentityRoot.generation) {
            return null;
        }
        return Object.freeze({
            ...cached,
            roomId
        });
    }

    async _transitionToRecoveryRequiredFromEvaluation({ readiness = null }, context = null) {
        if (context) this._assertOperationContext(context);
        await this.reconcileSetup('readiness-evaluation', { turn: context.turn, sendReadiness: readiness });
        return this._diagnostics;
    }

    _localRecoveryRequiredReadiness({ serverProfileId, userId, deviceId, state, recoveryRequired }) {
        return Object.freeze({
            source: this.source,
            status: 'recovery-required',
            serverProfileId,
            userId,
            deviceId,
            roomId: null,
            activeUserIdentityRoot: state.activeUserIdentityRoot,
            localIdentity: null,
            recoveryRequired: Object.freeze(recoveryRequired)
        });
    }

    async _transitionToMissingLocalDeviceState({ serverProfileId, userId, deviceId, state }, context = null) {
        const readiness = this._localRecoveryRequiredReadiness({ serverProfileId, userId, deviceId, state,
            recoveryRequired: this._ownAuthorityRefusal('missing-local-device-state', deviceId).recoveryRequired });
        if (context) {
            this._assertOperationContext(context);
        }
        this._setDiagnostics({
            status: 'recovery-required',
            serverProfileId,
            userId,
            deviceId,
            activeUserIdentityRoot: state.activeUserIdentityRoot,
            sendReadiness: readiness,
            trustedDeviceCount: state.trustedDevices.length,
            pendingLinkRequestCount: state.pendingLinkRequests.length,
            lastError: null
        });
        if (context) {
            this._assertOperationContext(context);
        }
        this._setLinkingState({

            serverProfileId,
            userId,
            deviceId,
            pendingLinkRequest: null,
            pendingLinkRequests: state.pendingLinkRequests,
            trustedDevices: state.trustedDevices,
            activeUserIdentityRoot: state.activeUserIdentityRoot,
            sendReadiness: readiness,

            lastDecision: null,
            lastError: null
        });
        await this.reconcileSetup('readiness-evaluation', { turn: context.turn });
        return this._diagnostics;
    }

    _transitionToHeldElsewhere(detail) {
        this._activeScope = Object.freeze({ scopeKey: `${detail.serverProfileId}:${detail.userId}`, serverProfileId: detail.serverProfileId, userId: detail.userId, profileStorageId: null, deviceId: null });
        this._lastServerProfileReadyDetail = detail;
        this._setDiagnostics({ status: 'held-elsewhere', serverProfileId: detail.serverProfileId, userId: detail.userId, profileStorageId: null, deviceId: null, lastError: null });
        this._setLinkingState({ ...projectSetup(deriveSetup({ heldElsewhere: true })), heldElsewhere: true,  pendingLinkRequest: null, sendReadiness: null });
        this.logger.client.debug('[DeviceIdentityManager] encrypted chat scope is held elsewhere');
        return this._diagnostics;
    }

    _logScopeCustodyTransition(transition, fields = {}) {
        this.logger.client.debug('[DeviceIdentityManager] scope custody transition', { transition, ...fields });
    }

    retryLocalRoomEncryptionEvidence() {
        return this.runOwnedSetupAction('admission', async turn => {
            if (!this._worker || !this._activeScope) {
                const detail = this._lastServerProfileReadyDetail;
                if (!detail) return { status: 'refused', reason: 'local-profile-not-opened' };
                return await this._startScopeAdmission(localAccountAdmission(detail), turn);
            }
            const context = this._captureTurnContext({ turn });
            let rooms;
            try { rooms = await context.worker.listRoomEncryptionEvidence({}); }
            catch (error) {
                this._assertOperationContext(context);
                this._roomClassificationPinStore.inventoryUnavailable(context.scope.serverProfileId, error);
                throw error;
            }
            this._assertOperationContext(context);
            await this._roomClassificationPinStore.admitEncryptionState(context.scope.serverProfileId, rooms);
            this._assertOperationContext(context);
            return { status: 'ready' };
        });
    }

    retryEncryptedChat() {
        return this.runOwnedSetupAction('admission', turn => {
            const detail = this._lastServerProfileReadyDetail;
            if (!detail || !this._admissionIncompleteFor(detail)) return { status: 'refused', reason: 'encrypted-chat-not-stopped' };
            const eventContext = this._lastServerProfileReadyEventContext;
            const online = this._connection.ready === true && eventContext?.connectionGeneration === this._connection.connectionGeneration;
            return this._startScopeAdmission(online ? { detail, eventContext } : localAccountAdmission(detail), turn);
        });
    }

    async takeOverScope() {
        const outcome = await this.runOwnedSetupAction('admission', turn => {
            if (this._diagnostics.status !== 'held-elsewhere' || !this._lastServerProfileReadyDetail) return { status: 'refused', reason: 'scope-not-held-elsewhere' };
            const detail = this._lastServerProfileReadyDetail;
            const eventContext = this._lastServerProfileReadyEventContext;
            const online = this._connection.ready === true && eventContext?.connectionGeneration === this._connection.connectionGeneration;
            return this._startScopeAdmission({ ...(online ? { detail, eventContext } : localAccountAdmission(detail)), takeOver: true }, turn);
        });
        this._logScopeCustodyTransition('takeover-settled', { disposition: outcome.disposition, reason: outcome.reason, refusal: outcome.refusal });
        return outcome;
    }

    async _publishCoreUnavailableReadiness({
        storedDeviceId,
        state,
        error,
        context
    }) {
        this._assertOperationContext(context);
        const { serverProfileId, userId, profileStorageId } = context.scope;
        const trustedStoredDeviceId = storedDeviceId !== null &&
            state.trustedDevices.some((device) => device?.deviceId === storedDeviceId)
            ? storedDeviceId
            : null;
        const failure = sanitizeFailure(error);
        const recoveryRequired = Object.freeze({
            reason: 'device-core-unavailable',
            message: "This device's encryption data could not be read. It has been kept. Link another device or restore a backup in Encryption settings.",
            error: failure
        });
        const readiness = Object.freeze({
            source: this.source,
            status: 'recovery-required',
            serverProfileId,
            userId,
            deviceId: trustedStoredDeviceId,
            roomId: null,
            activeUserIdentityRoot: state.activeUserIdentityRoot,
            localIdentity: null,
            recoveryRequired
        });

        this._assertOperationContext(context);
        this.logger.client.debug('[DeviceIdentityManager] device encryption data is unavailable; local data is retained', {
            serverProfileId,
            hasStoredDeviceId: storedDeviceId !== null,
            trustedStoredDevice: trustedStoredDeviceId !== null,
            error: failure
        });
        this._assertOperationContext(context);
        this._setDiagnostics({
            status: 'recovery-required',
            serverProfileId,
            userId,
            profileStorageId,
            deviceId: trustedStoredDeviceId,
            activeUserIdentityRoot: state.activeUserIdentityRoot,
            sendReadiness: readiness,
            trustedDeviceCount: state.trustedDevices.length,
            pendingLinkRequestCount: state.pendingLinkRequests.length,
            lastError: {
                ...failure,
                stage: 'profile-storage-admission',
                reason: 'device-core-unavailable'
            }
        });
        this._assertOperationContext(context);
        this._setLinkingState({

            serverProfileId,
            userId,
            deviceId: trustedStoredDeviceId,
            pendingLinkRequest: null,
            pendingLinkRequests: state.pendingLinkRequests,
            trustedDevices: state.trustedDevices,
            activeUserIdentityRoot: state.activeUserIdentityRoot,
            sendReadiness: readiness,

            lastDecision: null,
            lastError: {
                ...failure,
                stage: 'profile-storage-admission',
                reason: 'device-core-unavailable'
            }
        });
        await this.reconcileSetup('core-unavailable', { turn: context.turn, snapshot: { core: 'unavailable',
            deviceId: trustedStoredDeviceId, state, localDevices: [], intent: state.pendingIdentityReplacement } });
        return this._diagnostics;
    }

    _admittedUnreadableSeal(lease) {
        return lease.candidates().length > 0;
    }

    async _publishStorageUnreadableReadiness({ lease, error, state, context, storedDeviceIds }) {
        this._assertOperationContext(context);
        const { serverProfileId, userId, profileStorageId } = context.scope;
        const ownDeviceIds = [...ownCustodyDeviceIds(lease.snapshot()), ...storedDeviceIds];
        const failure = sanitizeFailure(error);
        const recoveryRequired = Object.freeze({ reason: 'local-secure-storage-unreadable',
            message: 'Encrypted chat local secure storage cannot be unlocked on this device. Your data has been kept. Link this device, restore from Recovery, or replace this identity.', error: failure });
        const readiness = Object.freeze({ source: this.source, status: 'recovery-required', serverProfileId, userId,
            deviceId: null, roomId: null, activeUserIdentityRoot: state === null ? null : state.activeUserIdentityRoot,
            localIdentity: null, recoveryRequired });
        const firstPublish = this._diagnostics.lastError?.reason !== 'local-secure-storage-unreadable';
        const serverFields = state === null ? {} : { activeUserIdentityRoot: state.activeUserIdentityRoot,
            trustedDeviceCount: state.trustedDevices.length, pendingLinkRequestCount: state.pendingLinkRequests.length };
        const lastError = { ...failure, stage: 'profile-storage-admission', reason: 'local-secure-storage-unreadable' };
        this._setDiagnostics({ status: 'recovery-required', serverProfileId, userId, profileStorageId, deviceId: null,
            sendReadiness: readiness, lastError, ...serverFields });
        this._setLinkingState({ serverProfileId, userId, deviceId: null, pendingLinkRequest: null, sendReadiness: readiness,
            lastDecision: null, lastError, ...(state === null ? {} : { pendingLinkRequests: state.pendingLinkRequests,
                trustedDevices: state.trustedDevices, activeUserIdentityRoot: state.activeUserIdentityRoot }) });
        this.logger.client[firstPublish ? 'error' : 'debug']('[DeviceIdentityManager] sealed E2EE storage key is unreadable; local E2EE storage is kept',
            { serverProfileId, online: state !== null, ownDeviceCount: ownDeviceIds.length, error: failure });
        await this.reconcileSetup('storage-unreadable', { turn: context.turn, snapshot: { storage: 'unreadable', ownDeviceIds, state } });
        return this._diagnostics;
    }

    async activateRecoveredDevice(restoredDevice, recoveryScope, turn) {
        assertPlainObject(restoredDevice, 'restoredDevice');
        const context = this._captureTurnContext({ turn });
        this._assertRecoveryScope(recoveryScope, context);
        const activeScope = context.scope;
        if (!activeScope?.serverProfileId || !activeScope?.userId || !activeScope?.profileStorageId) {
            throw new Error('[DeviceIdentityManager] recovery activation requires an initialized E2EE scope');
        }
        if (!context.worker) {
            throw new Error('[DeviceIdentityManager] recovery activation requires an initialized E2EE worker');
        }
        const deviceId = requireString(restoredDevice.deviceId, 'restoredDevice.deviceId');
        const state = await this._getDeviceState({
            serverProfileId: activeScope.serverProfileId,
            deviceId
        }, context);
        this._assertOperationContext(context);
        const trusted = state.trustedDevices.some((device) => device?.deviceId === deviceId);
        if (!trusted) {
            throw new Error('[DeviceIdentityManager] recovered device is not trusted after registration');
        }
        const readiness = this._evaluateSendReadinessFromDeviceState({
            roomId: null,
            state,
            deviceId
        });
        if (readiness.status === 'recovery-required') {
            throw this._sendReadinessError(readiness);
        }

        this._assertOperationContext(context);
        const custodyWrite = await this._storeActiveDeviceId(deviceId, context);
        if (custodyWrite.status === 'superseded') return custodyWrite;
        this._assertOperationContext(context);
        this._activeScope = Object.freeze({ ...activeScope, deviceId });
        const committedContext = this._captureTurnContext({ turn });
        await this._publishReadyIdentity({
            serverProfileId: activeScope.serverProfileId,
            userId: activeScope.userId,
            deviceId,
            state,
            readiness
        }, committedContext);
        await this._refreshLocalRootKeyStatus(committedContext);
        this._assertOperationContext(committedContext);
        return this._diagnostics;
    }

    _resolveAuthenticatedUserId(welcomeUserId) {
        const currentUserId = this.getCurrentUserId();
        if (typeof currentUserId === 'string' && currentUserId && currentUserId !== welcomeUserId) {
            throw new Error('[DeviceIdentityManager] welcome userId does not match authenticated user');
        }
        return welcomeUserId;
    }

    _resolveDeviceLabel() {
        const label = this.getAuthDisplayName();
        const normalizedLabel = typeof label === 'string' ? label.trim() : '';
        if (normalizedLabel) {
            return `${normalizedLabel} device`;
        }
        const currentUser = this.getCurrentUser();
        const userName = typeof currentUser?.name === 'string' ? currentUser.name.trim() : '';
        if (userName) {
            return `${userName} device`;
        }
        return 'Speakeasy device';
    }

    async _assertLocalDeviceStored(deviceId, context) {
        try {
            this._assertOperationContext(context);
            const asserted = await context.worker.assertDeviceStored({ deviceId });
            this._assertOperationContext(context);
            assertExactObject(asserted, ['deviceId', 'stored'], 'assertDeviceStored output');
            if (asserted.deviceId !== deviceId || asserted.stored !== true) {
                throw new Error('[DeviceIdentityManager] assertDeviceStored returned an invalid result');
            }
            return { status: 'stored' };
        } catch (error) {
            this._assertOperationContext(context);
            if (error?.code === 'device_missing') {
                return { status: 'missing' };
            }
            throw error;
        }
    }

    async refreshLocalRootKeyStatus() {
        const context = this._captureOperationContext();
        const result = await this._refreshLocalRootKeyStatus(context);
        this._assertOperationContext(context);
        return result;
    }

    async _refreshLocalRootKeyStatus(context) {
        this._assertOperationContext(context);
        const activeScope = context.scope;
        let rootKeyStatus = 'absent';
        if (
            activeScope?.deviceId
            && context.worker
            && typeof context.worker.getDeviceRootKeyStatus === 'function'
        ) {
            this._assertOperationContext(context);
            let status;
            try {
                status = await context.worker.getDeviceRootKeyStatus({ deviceId: activeScope.deviceId });
            } catch (error) {
                this._assertOperationContext(context);
                if (error?.code !== 'device_missing') throw error;
                rootKeyStatus = 'device-missing';
            }
            this._assertOperationContext(context);
            if (rootKeyStatus !== 'device-missing') {
                assertExactObject(status, ['deviceId', 'hasUserRootKey'], 'getDeviceRootKeyStatus output');
                if (status.deviceId !== activeScope.deviceId) {
                    throw new Error('[DeviceIdentityManager] root key status deviceId does not match the active device');
                }
                rootKeyStatus = status.hasUserRootKey === true ? 'held' : 'absent';
            }
        }
        const hasUserRootKey = rootKeyStatus === 'held';
        if (this._linkingState?.hasUserRootKey !== hasUserRootKey) {
            this._assertOperationContext(context);
            this._setDiagnostics({ hasUserRootKey });
            this._assertOperationContext(context);
            this._setLinkingState({ hasUserRootKey });
        }
        return rootKeyStatus;
    }

    async _findStoredTrustedDeviceId(trustedDevices, context) {
        for (const device of trustedDevices) {
            const deviceId = requireString(device?.deviceId, 'trustedDevice.deviceId');
            const localDeviceStored = await this._assertLocalDeviceStored(deviceId, context);
            this._assertOperationContext(context);
            if (localDeviceStored.status === 'stored') {
                return deviceId;
            }
        }
        return null;
    }

    async _getDeviceState({ serverProfileId, deviceId }, context) {
        const data = await this._sendSocketRequest(
            'e2eeGetDeviceState',
            {
                serverProfileId,
                deviceId
            },
            'e2eeDeviceState',
            context
        );
        this._assertOperationContext(context);
        return normalizeDeviceState(data, serverProfileId);
    }

    _createSetupReconciler() {
        const lease = this._scopeLease;
        this._setupReconciler = new SetupReconciler({
            readSnapshot: (_trigger, turn) => this._readSetupSnapshot(turn),
            assertCurrent: () => {
                if (this._scopeLease !== lease) throw new Error('Setup scope owner is retired');
            },
            publish: (setup, snapshot, sendReadiness) => {
                const state = snapshot.state;
                if (sendReadiness !== null && setup.kind === 'recoveryRequired') this._setDiagnostics({ sendReadiness });
                const status = { ready: this._diagnostics.sendReadiness?.status === 'ready' ? 'ready' : 'initializing',
                    linkable: 'pending-link', recoveryRequired: 'recovery-required',
                    coreUnavailable: 'recovery-required', storageUnavailable: isWorkerLossError(this._diagnostics.lastError) ? 'failed' : 'recovery-required',
                    storageUnreadable: 'recovery-required', lostAll: 'recovery-required', adoptable: 'initializing',
                    heldElsewhere: 'held-elsewhere', checking: snapshot.storage === 'unreadable' ? 'recovery-required' : 'initializing' }[setup.kind] ?? setup.kind;
                this._setDiagnostics({ status });
                this._setLinkingState({
                    ...projectSetup(setup, this._diagnostics.sendReadiness),
                    deviceId: setup.deviceId,
                    sendReadiness: this._diagnostics.sendReadiness,
                    lastError: this._diagnostics.lastError,
                    ...(state ? { trustedDevices: state.trustedDevices, pendingLinkRequests: state.pendingLinkRequests,
                        activeUserIdentityRoot: state.activeUserIdentityRoot } : {}),
                    pendingLinkRequest: setup.kind === 'ready' ? null : setup.decision?.linkRequest ?? null,
                    lastDecision: setup.decision?.linkRequest ?? null
                });
            }
        });
    }

    async _readSetupSnapshot(turn) {
        const context = this._captureTurnContext({ turn });
        if (this._diagnostics.status === 'held-elsewhere') return { heldElsewhere: true };
        const admission = this._profileStorageAdmission;
        if (admission?.lease === this._scopeLease) {
            if (admission.status === 'VerifyUnavailable') return { storage: 'unavailable' };
            if (admission.status === 'Unreadable') {
                if (!this._admittedUnreadableSeal(this._scopeLease)) return { storage: 'unavailable' };
                const state = await this._getDeviceState({ serverProfileId: context.scope.serverProfileId, deviceId: null }, context);
                return { storage: 'unreadable', ownDeviceIds: ownCustodyDeviceIds(this._scopeLease.snapshot()), state };
            }
            if (admission.status === 'CoreUnavailable') return { core: 'unavailable', deviceId: context.scope?.deviceId ?? null };
            if (admission.status !== 'Ready') return {};
        }
        if (!context.worker && isWorkerLossError(this._diagnostics.lastError)) return { storage: 'unavailable' };
        if (!context.scope || !context.worker) return {};
        const state = await this._getDeviceState({ serverProfileId: context.scope.serverProfileId, deviceId: null }, context);
        const stored = await context.worker.listStoredDevices({ userId: context.scope.userId });
        this._assertOperationContext(context);
        if (isRemedyPendingCustody(this._scopeLease.snapshot(), context.scope.scopeKey)) {
            const remedy = remedyStorageStage({ storedDevices: stored.devices, state });
            if (remedy.stage === 'offered') return { storage: 'unreadable', state,
                ownDeviceIds: [...ownCustodyDeviceIds(this._scopeLease.snapshot()), ...stored.devices.map(device => device.deviceId)] };
            if (remedy.via === 'trusted') return { remedy: 'adopt', deviceId: remedy.deviceId, state };
        }
        const deviceId = context.scope.deviceId ?? this._scopeLease?.snapshot().active?.deviceId ?? null;
        const decision = deviceId ? await this._getLinkDecision(deviceId, context) : null;
        this._assertOperationContext(context);
        const authority = deviceId && state.trustedDevices.some(device => device.deviceId === deviceId)
            ? await this._verifyOwnAuthority(deviceId, state, context) : null;
        this._assertOperationContext(context);
        return { deviceId, decision, state, localDevices: stored.devices, intent: state.pendingIdentityReplacement,
            registrationRefused: this._diagnostics.sendReadiness?.recoveryRequired?.reason === 'retained-local-state-empty-roster',
            authorityRefusal: authority?.status === 'recovery-required' ? authority.recoveryRequired : null,
            authorityMatches: authority?.status === 'verified' && context.scope.deviceId === deviceId };
    }

    async reconcileSetup(trigger, options = {}) {
        this._requireSetupTurn(options.turn);
        if (this._lastServerProfileReadyDetail?.accountAccessMode === 'account_deletion_cleanup') return this._linkingState.setup;
        if (options.turn.localAdmission === true && trigger.startsWith('reply:')) return this._linkingState.setup;
        if (options.snapshot === undefined && this._firstAdmissionStopped()) return this._linkingState.setup;
        if (!this._setupReconciler) this._createSetupReconciler();
        return this._setupReconciler.reconcile(trigger, options);
    }

    attestLostAllDevices() {
        return this.runOwnedSetupAction('attestLostAll', turn => this.reconcileSetup('attest-lost-all', { attestLostAll: true, turn }));
    }

    _createSetupOwner(predecessor, requestPredecessorClose = () => {}) {
        return { requestPredecessorClose, tail: predecessor, running: null, pendingRefreshes: new Map(), retired: false, lastDisposition: null };
    }

    _requireSetupTurn(turn) {
        if (turn?.retired) throw turn.cancellation;
        if (!turn || turn !== this._setupOwner.running) throw new Error('[DeviceIdentityManager] setup reconcile requires the running setup action');
    }

    getLastSetupDisposition() {
        return this._setupOwner.lastDisposition;
    }

    _setupDisposition(entry, disposition, { refusal = null, reason = null, result = null } = {}) {
        return Object.freeze({ disposition, action: entry.kind, setupKind: this._linkingState.setup.kind, refusal, reason, result });
    }

    runOwnedSetupAction(kind, body, workKey = null) {
        const owner = this._setupOwner;
        if (owner.retired) return Promise.resolve(this._setupDisposition({ kind }, 'retired'));
        const coalesces = ['refresh', 'worker-restart', 'link-decision'].includes(kind);
        const key = kind === 'worker-restart' ? workKey : JSON.stringify([kind, workKey]);
        if (coalesces && owner.pendingRefreshes.has(key)) return owner.pendingRefreshes.get(key).result;
        const entry = { kind, retired: false, cancellation: new Error('Setup action retired'),
            offline: new Error('Setup action is offline'), startedScopeAdmission: false };
        const forcedRetirement = new Promise(resolve => { entry.forceRetirement = () => resolve(this._setupDisposition(entry, 'retired', { result: entry.cancellation })); });
        entry.result = Promise.allSettled([owner.tail]).then(async () => {
            owner.pendingRefreshes.delete(key);
            if (owner.retired) return this._setupDisposition(entry, 'retired');
            owner.running = entry;
            try {
                const result = await Promise.race([this._performSetupAction(entry, body), forcedRetirement]);
                owner.lastDisposition = result;
                if (this._setupOwner === owner) this._setLinkingState({});
                return result;
            } finally {
                owner.running = null;
            }
        });
        owner.tail = entry.result;
        if (coalesces) owner.pendingRefreshes.set(key, entry);
        return entry.result;
    }

    async _performSetupAction(entry, body) {
        try {
            let result;
            const userAction = ['approve', 'reject', 'untrust', 'replace', 'requestAgain', 'createLink', 'abandon', 'importApproval'].includes(entry.kind);
            if (userAction && !SETUP_ACTIONS[this._linkingState.setup.kind].includes(entry.kind)) {
                return this._setupDisposition(entry, 'actionable', { refusal: SETUP_ACTION_UNAVAILABLE });
            }
            result = await body(entry);
            if (result?.status === 'superseded') return this._setupDisposition(entry, 'retired', { reason: 'superseded', result });
            if (entry.retired || (!this._activeScope && !entry.startedScopeAdmission && this._linkingState.setup.kind !== 'heldElsewhere')) return this._setupDisposition(entry, 'retired');
            const refusal = result?.status === 'refused' ? result : Object.hasOwn(SETUP_DECISION_REFUSAL_COPY, result?.outcome)
                ? Object.freeze({ status: 'refused', code: result.outcome, message: SETUP_DECISION_REFUSAL_COPY[result.outcome] })
                : result?.outcome === 'refused' ? Object.freeze({ status: 'refused', code: result.code, message: describeConversationRefusal(result).text }) : null;
            await this.reconcileSetup(`reply:${entry.kind}`, { refusal, turn: entry });
            if (entry.retired) return this._setupDisposition(entry, 'retired');
            if (refusal) this.logger.client.debug('[DeviceIdentityManager] Setup action refused', { action: entry.kind, refusal });
            if (this._lastServerProfileReadyDetail?.accountAccessMode === 'account_deletion_cleanup') return this._setupDisposition(entry, 'actionable', { refusal, result });
            if (this._diagnostics.status === 'ready') return this._setupDisposition(entry, 'ready', { refusal, result });
            const kind = this._linkingState.setup.kind;
            if (kind === 'storageUnavailable') return this._setupDisposition(entry, 'retry', { reason: 'storage-unavailable', refusal, result });
            if (kind === 'checking') {
                if (this._connection.ready !== true) return this._setupDisposition(entry, 'retry', { reason: 'offline', refusal, result });
                const error = new Error('Setup action ended while encrypted chat is still checking');
                if (entry.kind === 'worker-restart' && this._worker === null) error.code = E2EE_SETUP_WORKER_RESTART_PENDING_CODE;
                throw error;
            }
            return this._setupDisposition(entry, 'actionable', { refusal, result });
        } catch (error) {
            return this._setupFailureDisposition(entry, error);
        }
    }

    _setupFailureDisposition(entry, error) {
        let disposition = 'retry';
        let reason;
        let level = 'debug';
        if (error === entry.cancellation || entry.retired) disposition = 'retired';
        else if (error === entry.offline) reason = 'offline';
        else if (error?.code === RATE_LIMIT_EXCEEDED_CODE) reason = 'rate-limited';
        else if (isWorkerLossError(error) || error?.code === 'e2ee_worker_closed') reason = 'worker-unavailable';
        else {
            reason = error?.code === E2EE_SETUP_WORKER_RESTART_PENDING_CODE ? 'worker-restart-pending' : 'failed';
            level = isExpectedPreconditionError(error) ? 'debug' : 'error';
        }
        if (disposition === 'retry' && entry.startedScopeAdmission
            && !(error === entry.offline && this._diagnostics.status === 'ready')) {
            this._recordFailure(error, entry.kind, level);
            this._setLinkingState(projectSetup(deriveSetup({ storage: 'unavailable' })));
        }
        else this.logger.client[level]('[DeviceIdentityManager] Setup action ended', { action: entry.kind, reason, error: errorSummary(error) });
        return this._setupDisposition(entry, disposition, { reason: reason ?? null, result: error });
    }

    async _admitDeletionCleanupDevice({ userId, state, storedDeviceId, context }) {
        const stored = await context.worker.listStoredDevices({ userId });
        this._assertOperationContext(context);
        const trusted = stored.devices.filter(device => state.trustedDevices.some(remote => remote.deviceId === device.deviceId));
        const candidate = trusted.find(device => device.deviceId === storedDeviceId) ?? trusted[0];
        if (!candidate) return this._ownAuthorityRefusal('device-not-registrable', storedDeviceId);
        const custodyWrite = await this._storeActiveDeviceId(candidate.deviceId, context);
        if (custodyWrite.status === 'superseded') return custodyWrite;
        const decision = await this._getLinkDecision(candidate.deviceId, context);
        if (decision.outcome === 'approved') {
            await this._reconcileLinkDecision(decision, context, { publish: false, deviceId: candidate.deviceId });
        }
        const authority = await this._verifyOwnAuthority(candidate.deviceId, state, context);
        return authority.status === 'recovery-required' ? authority : { status: 'trusted', deviceId: candidate.deviceId };
    }

    async _ensureTrustedDevice(options) {
        const stored = await options.context.worker.listStoredDevices({ userId: options.userId });
        this._assertOperationContext(options.context);
        const pending = options.state.pendingIdentityReplacement;
        if (pending && stored.devices.some(device => device.deviceId === pending.device.deviceId)) {
            const resumed = await this._completeSetupCeremony(pending, options.context);
            if (resumed.status !== 'trusted') return resumed;
            return { status: 'trusted', deviceId: resumed.deviceId };
        }
        if (options.startup === true && isLostPointerWithoutApprover({ storedDeviceId: options.storedDeviceId, storedDevices: stored.devices, state: options.state })) {
            return { status: 'missing-local-device', deviceId: options.storedDeviceId };
        }
        const result = await this._ensureTrustedDeviceInternal(options);
        this._assertOperationContext(options.context);
        if (result.status === 'superseded' || result.status === 'refused') return result;
        if (result.status === 'recovery-required') {
            this._setDiagnostics({ sendReadiness: this._localRecoveryRequiredReadiness({ serverProfileId: options.serverProfileId, userId: options.userId,
                deviceId: result.deviceId, state: options.state, recoveryRequired: result.recoveryRequired }) });
        }
        await this.reconcileSetup('startup', { turn: options.context.turn });
        return result;
    }

    async _ensureTrustedDeviceInternal({
        serverProfileId,
        userId,
        deviceLabel,
        state,
        storedDeviceId,
        selection,
        context
    }) {
        if (!['stored', 'new'].includes(selection)) throw new Error('[DeviceIdentityManager] trusted device selection is required');
        let stored = await context.worker.listStoredDevices({ userId });
        this._assertOperationContext(context);
        assertExactObject(stored, ['devices'], 'listStoredDevices output');
        if (!Array.isArray(stored.devices)) throw new Error('Stored devices must be an array');
        let selectable = selection === 'stored' ? stored.devices : [];
        const root = state.activeUserIdentityRoot;
        const matchesRoot = (device) => root === null || device.credential.userIdentityPublicKey === root.rootPublicKey;
        let reconciledDecision = null;
        const pointed = selectable.find((device) => device.deviceId === storedDeviceId);
        if (pointed && !matchesRoot(pointed)) {
            const decision = await this._getLinkDecision(pointed.deviceId, context);
            if (decision.outcome === 'approved'
                && decision.device.userIdentityPublicKey === root.rootPublicKey
                && decision.device.userIdentityGeneration === root.generation) {
                const reconciled = await this._reconcileLinkDecision(decision, context, { publish: false, deviceId: pointed.deviceId });
                if (reconciled?.status === 'superseded') return reconciled;
                if (reconciled === LINK_ROOT_CONFIRMATION_REQUIRED) return { status: 'pending-link', deviceId: pointed.deviceId, linkRequest: decision.linkRequest, state };
                reconciledDecision = decision;
                stored = await context.worker.listStoredDevices({ userId });
                this._assertOperationContext(context);
                selectable = selection === 'stored' ? stored.devices : [];
            }
        }
        let candidate = selectable.find((device) => device.deviceId === storedDeviceId && matchesRoot(device))
            ?? selectable.find(matchesRoot)
            ?? (state.trustedDevices.length > 0 ? pointed ?? selectable[0] : undefined);
        if (!candidate && selectable.length > 0) return this._ownAuthorityRefusal('root-mismatch', storedDeviceId);
        if (!candidate) {
            candidate = await context.worker.createDevice({ serverProfileId, userId, deviceLabel,
                userIdentityGeneration: 1, certificateIssuedAt: new Date().toISOString() });
            this._assertOperationContext(context);
            validateCreateDeviceOutput(candidate);
            candidate = { ...candidate, deviceLabel, hasUserRootKey: true };
        }
        if (candidate.userId !== userId) throw new Error('Stored device belongs to another user');
        const custodyWrite = await this._storeActiveDeviceId(candidate.deviceId, context);
        if (custodyWrite.status === 'superseded') return custodyWrite;
        let serverDevice = state.trustedDevices.find((device) => device.deviceId === candidate.deviceId);
        const device = {
            deviceId: candidate.deviceId, deviceLabel: candidate.deviceLabel, identityPublicKey: candidate.devicePublicKey,
            hpkePublicKey: candidate.hpkePublicKey, publicCredential: encodeBase64UrlJson(candidate.credential),
            ciphersuite: candidate.ciphersuite, protocolVersion: candidate.protocolVersion
        };
        let decision = reconciledDecision ?? await this._getLinkDecision(candidate.deviceId, context);
        if (decision.outcome === 'approved') {
            if (!reconciledDecision) {
                const reconciled = await this._reconcileLinkDecision(decision, context, { publish: false, deviceId: candidate.deviceId });
                if (reconciled?.status === 'superseded') return reconciled;
                if (reconciled === LINK_ROOT_CONFIRMATION_REQUIRED) return { status: 'pending-link', deviceId: candidate.deviceId, linkRequest: decision.linkRequest, state };
            }
            const currentState = await this._getDeviceState({ serverProfileId, deviceId: candidate.deviceId }, context);
            const authority = await this._verifyOwnAuthority(candidate.deviceId, currentState, context);
            if (authority.status === 'recovery-required') return authority;
            return { status: 'trusted', deviceId: candidate.deviceId };
        }
        if (matchesRoot(candidate) && candidate.hasUserRootKey && (state.trustedDevices.length === 0 || serverDevice)) {
            const registered = await this._registerFirstDevice(candidate, context);
            if (registered.outcome === 'registered') return { status: 'trusted', deviceId: candidate.deviceId };
            state = await this._getDeviceState({ serverProfileId, deviceId: null }, context);
            this._assertOperationContext(context);
            if (state.trustedDevices.length === 0) {
                return this._ownAuthorityRefusal(registered.outcome === 'device-not-registrable' ? 'retained-local-state-empty-roster' : registered.outcome, candidate.deviceId);
            }
            serverDevice = state.trustedDevices.find((device) => device.deviceId === candidate.deviceId);
        }
        if (serverDevice) {
            const authority = await this._verifyOwnAuthority(candidate.deviceId, state, context);
            if (authority.status === 'recovery-required') return authority;
            return { status: 'trusted', deviceId: candidate.deviceId };
        }
        if (state.trustedDevices.length === 0) return { status: 'recovery-required', deviceId: candidate.deviceId,
            recoveryRequired: { reason: 'linked-credential-authority-unavailable', message: 'This linked device has no recoverable encrypted identity authority.' } };
        if (decision.outcome === 'not-found') {
            const verifierHash = await this._createVerifierHash({ serverProfileId, userId,
                deviceId: candidate.deviceId, devicePublicKey: candidate.devicePublicKey }, context);
            decision = normalizeLinkRequestCreatedData(await this._sendSocketRequest('e2eeCreateDeviceLinkRequest', {
                serverProfileId, device, verifierHash
            }, 'e2eeDeviceLinkRequestCreated', context), serverProfileId);
        }
        if (decision.outcome === 'approved') {
            const reconciled = await this._reconcileLinkDecision(decision, context, { publish: false, deviceId: candidate.deviceId });
            if (reconciled?.status === 'superseded') return reconciled;
            if (reconciled === LINK_ROOT_CONFIRMATION_REQUIRED) return { status: 'pending-link', deviceId: candidate.deviceId, linkRequest: decision.linkRequest, state };
            return { status: 'trusted', deviceId: candidate.deviceId };
        }
        return { status: 'pending-link', deviceId: candidate.deviceId, linkRequest: decision.linkRequest, state };
    }

    async _registerFirstDevice(candidate, context) {
        this._assertOperationContext(context);
        const { serverProfileId } = context.scope;
        const device = {
            deviceId: candidate.deviceId, deviceLabel: candidate.deviceLabel, identityPublicKey: candidate.devicePublicKey,
            hpkePublicKey: candidate.hpkePublicKey, publicCredential: encodeBase64UrlJson(candidate.credential),
            ciphersuite: candidate.ciphersuite, protocolVersion: candidate.protocolVersion
        };
        const registered = normalizeRegisterFirstDeviceData(await this._sendSocketRequest('e2eeRegisterFirstDevice', {
            serverProfileId, device, rootDelegationCertificate: candidate.rootDelegationCertificate
        }, 'e2eeFirstDeviceRegistered', context), serverProfileId, candidate);
        this._assertOperationContext(context);
        return registered;
    }

    async _getLinkDecision(requestingDeviceId, context) {
        return normalizeApproveLinkData(await this._sendSocketRequest('e2eeGetDeviceLinkDecision', {
            serverProfileId: context.scope.serverProfileId, requestingDeviceId
        }, 'e2eeDeviceLinkDecision', context), context.scope.serverProfileId);
    }

    _ownAuthorityRefusal(reason, deviceId) {
        const messages = {
            'retained-local-state-empty-roster': 'No trusted device remains for this account. Restore from your recovery key, or replace your encrypted identity.',
            'missing-local-device-state': 'This device no longer has its encrypted chat keys. Restore them from your recovery key, or replace your encrypted identity.',
            'root-mismatch': 'This device belongs to a different encrypted identity. Link this device from another trusted device.',
            'device-not-registrable': 'This device is no longer trusted. Link this device from another trusted device.',
            'roster-not-empty': 'Another device is already trusted. Link this device from that trusted device.',
            'linked-credential-authority-unavailable': 'This linked device has no recoverable encrypted identity authority.'
        };
        return { status: 'recovery-required', deviceId, recoveryRequired: { reason, message: messages[reason],
            ...(reason === 'retained-local-state-empty-roster' ? { localReferences: this._diagnostics.localProfileStorage.references } : {}) } };
    }

    async _verifyOwnAuthority(deviceId, state, context) {
        const stored = await context.worker.listStoredDevices({ userId: context.scope.userId });
        this._assertOperationContext(context);
        const local = stored.devices.find((device) => device.deviceId === deviceId);
        const remote = state.trustedDevices.find((device) => device.deviceId === deviceId);
        const root = state.activeUserIdentityRoot;
        if (!local) return this._ownAuthorityRefusal('missing-local-device-state', deviceId);
        if (!root || !local.rootDelegationCertificate) {
            return this._ownAuthorityRefusal('linked-credential-authority-unavailable', deviceId);
        }
        if (local.credential.userIdentityPublicKey !== root.rootPublicKey || local.credential.userIdentityGeneration !== root.generation) {
            return this._ownAuthorityRefusal('root-mismatch', deviceId);
        }
        if (!remote || remote.trustState !== 'trusted') return this._ownAuthorityRefusal('device-not-registrable', deviceId);
        if (local.devicePublicKey !== remote.identityPublicKey || local.hpkePublicKey !== remote.hpkePublicKey ||
            !sameIdentityValue(local.credential, decodeBase64UrlJson(remote.publicCredential, 'own device publicCredential')) ||
            !sameIdentityValue(local.rootDelegationCertificate, remote.rootDelegationCertificate)) {
            return this._ownAuthorityRefusal('linked-credential-authority-unavailable', deviceId);
        }
        await context.worker.verifyRootDelegationChain({ payloadSignerDevicePublicKey: local.devicePublicKey,
            certificateChain: [...local.credential.issuerCertificateChain, local.rootDelegationCertificate],
            expectedRootPublicKey: root.rootPublicKey, requiredCapability: 'device-link-approval', now: new Date().toISOString(),
            revokedCertificates: [], revokedDeviceIds: [], subjectIssuedAt: null });
        this._assertOperationContext(context);
        return { status: 'verified', deviceId };
    }

    async getLinkApprovalRootConfirmation() {
        const context = this._captureOperationContext();
        const { setup, trustedDevices } = this._linkingState;
        if (setup.kind !== 'linkable' || setup.decision?.outcome !== 'approved'
            || !trustedDevices.some(device => device.deviceId === setup.deviceId)) return null;
        const stored = await context.worker.listStoredDevices({ userId: context.scope.userId });
        this._assertOperationContext(context);
        const local = stored.devices.find(device => device.deviceId === setup.deviceId);
        if (!local) throw new Error('The retained linking device is unavailable');
        const credential = decodeBase64UrlJson(setup.decision.device.publicCredential, 'approved device publicCredential');
        if (credential.userIdentityPublicKey === local.credential.userIdentityPublicKey) return null;
        const fingerprint = await deriveUserRootFingerprint(credential.userIdentityPublicKey);
        this._assertOperationContext(context);
        return Object.freeze({ rootPublicKey: credential.userIdentityPublicKey, fingerprint });
    }

    finishLinkWithConfirmedRoot({ rootPublicKey }) {
        return this.runOwnedSetupAction('importApproval', turn => this._finishLinkWithConfirmedRoot(rootPublicKey, turn));
    }

    async _finishLinkWithConfirmedRoot(rootPublicKey, turn) {
        const context = this._captureTurnContext({ turn });
        validateBase64Url(rootPublicKey, 'rootPublicKey');
        return this._reconcileLinkDecision(this._linkingState.setup.decision, context, { confirmedRootPublicKey: rootPublicKey });
    }

    async getOwnLinkComparisonCode() {
        const context = this._captureOperationContext();
        const stored = await context.worker.listStoredDevices({ userId: context.scope.userId });
        this._assertOperationContext(context);
        const device = stored.devices.find((entry) => entry.deviceId === context.scope.deviceId);
        if (!device) throw new Error('The retained linking device is unavailable');
        const hash = await this._createVerifierHash({ serverProfileId: context.scope.serverProfileId, userId: context.scope.userId,
            deviceId: device.deviceId, devicePublicKey: device.devicePublicKey }, context);
        return linkComparisonCode(Uint8Array.from(atob(hash.replace(/-/g, '+').replace(/_/g, '/')), (character) => character.charCodeAt(0)));
    }

    async getLinkComparisonCode(request, context = this._captureOperationContext()) {
        const verifierHash = await this._createVerifierHash({ serverProfileId: context.scope.serverProfileId,
            userId: context.scope.userId, deviceId: request.requestingDeviceId,
            devicePublicKey: request.requestingDevice.identityPublicKey }, context);
        if (verifierHash !== request.verifierHash) {
            const error = new Error("This request's details don't match. Ask the other device to request again.");
            error.code = 'E2EE_LINK_VERIFIER_MISMATCH';
            throw error;
        }
        return linkComparisonCode(Uint8Array.from(atob(verifierHash.replace(/-/g, '+').replace(/_/g, '/')), (character) => character.charCodeAt(0)));
    }

    async requestDeviceLinkAgain() {
        const kind = this._linkingState.setup.kind;
        const action = ['coreUnavailable', 'storageUnreadable'].includes(kind) ? 'createLink' : 'requestAgain';
        return this.runOwnedSetupAction(action, turn => this._requestDeviceLinkAgain(turn));
    }

    async _requestDeviceLinkAgain(turn) {
        const kind = this._linkingState.setup.kind;
        let context = this._captureTurnContext({ turn });
        if (['coreUnavailable', 'storageUnreadable'].includes(kind)) {
            const provisioned = await this._provisionRemediationWorkerScope(context.scope, context);
            if (provisioned.status === 'superseded') return provisioned;
            context = provisioned;
            const state = await this._getDeviceState({ serverProfileId: context.scope.serverProfileId, deviceId: null }, context);
            const result = await this._ensureTrustedDevice({ serverProfileId: context.scope.serverProfileId,
                userId: context.scope.userId, deviceLabel: this._resolveDeviceLabel(), state,
                storedDeviceId: context.scope.deviceId, selection: kind === 'storageUnreadable' ? 'new' : 'stored', context });
            this._assertOperationContext(context);
            if (result.status === 'superseded' || result.status === 'refused' || result.status === 'recovery-required') return result;
            this._activeScope = Object.freeze({ ...context.scope, deviceId: result.deviceId });
            return result;
        }
        if (!context.worker || this._linkingState.setupDisposition !== 'linkable') {
            throw new Error('This device has no recoverable linking keys or server authority');
        }
        const deviceId = context.scope.deviceId;
        const decision = await this._getLinkDecision(deviceId, context);
        if (decision.outcome === 'approved' || decision.outcome === 'pending') {
            const reconciled = await this._reconcileLinkDecision(decision, context);
            if (reconciled?.status === 'superseded') return reconciled;
            return this._linkingState;
        }
        const stored = await context.worker.listStoredDevices({ userId: context.scope.userId });
        this._assertOperationContext(context);
        const candidate = stored.devices.find((device) => device.deviceId === deviceId);
        if (!candidate) throw new Error('The retained linking device is unavailable');
        const verifierHash = await this._createVerifierHash({ serverProfileId: context.scope.serverProfileId,
            userId: context.scope.userId, deviceId, devicePublicKey: candidate.devicePublicKey }, context);
        const created = normalizeLinkRequestCreatedData(await this._sendSocketRequest('e2eeCreateDeviceLinkRequest', {
            serverProfileId: context.scope.serverProfileId, device: { deviceId, deviceLabel: candidate.deviceLabel,
                identityPublicKey: candidate.devicePublicKey, hpkePublicKey: candidate.hpkePublicKey,
                publicCredential: encodeBase64UrlJson(candidate.credential), ciphersuite: candidate.ciphersuite,
                protocolVersion: candidate.protocolVersion }, verifierHash
        }, 'e2eeDeviceLinkRequestCreated', context), context.scope.serverProfileId);
        const reconciled = await this._reconcileLinkDecision(created, context);
        if (reconciled?.status === 'superseded') return reconciled;
        return this._linkingState;
    }

    async _createVerifierHash({ serverProfileId, userId, deviceId, devicePublicKey }, context) {
        const payloadBytes = encodeCanonicalJsonBytes({
            serverProfileId,
            userId,
            deviceId,
            devicePublicKey
        }, ['serverProfileId', 'userId', 'deviceId', 'devicePublicKey'], 'link verifier payload');
        const digest = await crypto.subtle.digest('SHA-256', payloadBytes);
        this._assertOperationContext(context);
        return encodeBase64UrlBytes(new Uint8Array(digest));
    }

    approveLinkRequest(options = {}) {
        return this.runOwnedSetupAction('approve', turn => this._approveLinkRequest(options, turn));
    }

    async _approveLinkRequest({ requestId, comparisonCode }, turn) {
        const activeScope = this._requireReadyScope();
        const context = this._captureTurnContext({ turn });
        const approvedAt = new Date().toISOString();
        normalizeIsoTimestamp(approvedAt, 'approvedAt');
        const normalizedRequestId = requireString(requestId, 'requestId');
        const linkRequest = this._linkingState.pendingLinkRequests.find((candidate) => (
            candidate.requestId === normalizedRequestId
        ));
        if (!linkRequest) {
            await this._refreshDeviceLinkingState(context);
            this._assertOperationContext(context);
            return { serverProfileId: activeScope.serverProfileId, outcome: 'not-found', linkRequest: null, device: null };
        }
        assertPlainObject(linkRequest.requestingDevice, 'linkRequest.requestingDevice');
        this._assertOperationContext(context);
        let expectedCode;
        try { expectedCode = await this.getLinkComparisonCode(linkRequest, context); }
        catch (error) {
            if (error.code !== 'E2EE_LINK_VERIFIER_MISMATCH') throw error;
            return Object.freeze({ status: 'refused', code: error.code, message: error.message });
        }
        if (expectedCode !== comparisonCode) return Object.freeze({ status: 'refused', code: 'E2EE_LINK_VERIFIER_MISMATCH', message: 'Compare the codes on both devices before approving.' });
        this._assertOperationContext(context);
        let linkedCredential;
        try {
            linkedCredential = await context.worker.createLinkedDeviceCredential({
                serverProfileId: activeScope.serverProfileId,
                signerDeviceId: activeScope.deviceId,
                userId: activeScope.userId,
                deviceId: requireString(linkRequest.requestingDeviceId, 'linkRequest.requestingDeviceId'),
                deviceLabel: requireString(linkRequest.requestingDevice.deviceLabel, 'linkRequest.requestingDevice.deviceLabel'),
                deviceIdentityPublicKey: validateBase64Url(
                    linkRequest.requestingDevice.identityPublicKey,
                    'linkRequest.requestingDevice.identityPublicKey'
                ),
                createdAt: approvedAt,
                certificateIssuedAt: approvedAt
            });
        } catch (error) {
            this._assertOperationContext(context);
            const outcome = rootDelegationRefusalForError(error);
            if (outcome === null) throw error;
            return normalizeApproveLinkData({
                serverProfileId: activeScope.serverProfileId,
                outcome,
                linkRequest,
                device: null
            }, activeScope.serverProfileId);
        }
        this._assertOperationContext(context);
        assertExactObject(
            linkedCredential,
            ['signerDeviceId', 'deviceId', 'credential', 'newDeviceRootDelegationCertificate'],
            'createLinkedDeviceCredential output'
        );
        if (linkedCredential.signerDeviceId !== activeScope.deviceId) {
            throw new Error('[DeviceIdentityManager] linked credential signerDeviceId does not match');
        }
        if (linkedCredential.deviceId !== linkRequest.requestingDeviceId) {
            throw new Error('[DeviceIdentityManager] linked credential deviceId does not match');
        }
        assertExactObject(linkedCredential.credential, DEVICE_CREDENTIAL_FIELDS, 'linked credential');
        normalizeSignedRootDelegationCertificate(
            linkedCredential.newDeviceRootDelegationCertificate,
            'createLinkedDeviceCredential.newDeviceRootDelegationCertificate'
        );
        const approvedCredential = encodeBase64UrlJson(linkedCredential.credential);
        const payload = {
            serverProfileId: activeScope.serverProfileId,
            requestId: normalizedRequestId,
            approverDeviceId: activeScope.deviceId,
            approvedAt,
            approvedCredential,
            rootDelegationCertificate: linkedCredential.newDeviceRootDelegationCertificate
        };
        const payloadBytes = encodeCanonicalJsonBytes(payload, APPROVAL_PAYLOAD_FIELDS, 'approval payload');
        this._assertOperationContext(context);
        const signature = await context.worker.signDevicePayload({
            deviceId: activeScope.deviceId,
            payload: encodeBase64UrlBytes(payloadBytes)
        });
        this._assertOperationContext(context);
        assertExactObject(signature, ['deviceId', 'signature'], 'signDevicePayload output');
        if (signature.deviceId !== activeScope.deviceId) {
            throw new Error('[DeviceIdentityManager] signDevicePayload deviceId does not match');
        }

        this._assertOperationContext(context);
        const data = await this._sendSocketRequest(
            'e2eeApproveDeviceLinkRequest',
            {
                ...payload,
                approvalSignature: validateBase64Url(signature.signature, 'approvalSignature')
            },
            'e2eeDeviceLinkRequestApproved',
            context
        );
        this._assertOperationContext(context);
        const normalized = normalizeApproveLinkData(data, activeScope.serverProfileId);
        const decided = await this._completeLinkDecision(normalized, context);
        if (decided.outcome === 'rejected') return LINK_REQUEST_DECLINED_REFUSAL;
        return decided;
    }

    async _completeLinkDecision(normalized, context) {
        if (normalized.outcome === 'certificate-not-yet-valid') return normalized;
        if (['approved', 'rejected', 'expired'].includes(normalized.outcome)) this.dispatchGlobalEvent(this.createCustomEvent(DEVICE_LINK_REQUEST_DECIDED_EVENT, {
            detail: {
                serverProfileId: normalized.serverProfileId,
                linkRequest: normalized.linkRequest,
                device: normalized.device
            }
        }));
        await this._refreshDeviceLinkingState(context);
        this._assertOperationContext(context);
        return normalized;
    }

    rejectLinkRequest(requestId) {
        return this.runOwnedSetupAction('reject', turn => this._rejectLinkRequest(requestId, turn));
    }

    async _rejectLinkRequest(requestId, turn) {
        const activeScope = this._requireReadyScope();
        const context = this._captureTurnContext({ turn });
        const data = await this._sendSocketRequest(
            'e2eeRejectDeviceLinkRequest',
            {
                serverProfileId: activeScope.serverProfileId,
                requestId: requireString(requestId, 'requestId'),
                rejectorDeviceId: activeScope.deviceId
            },
            'e2eeDeviceLinkRequestRejected',
            context
        );
        this._assertOperationContext(context);
        const normalized = normalizeRejectLinkData(data, activeScope.serverProfileId);
        return await this._completeLinkDecision(normalized, context);
    }

    async listOwnRootRevocations() {
        const activeScope = this._requireReadyScope();
        const context = this._captureOperationContext();
        const listed = await this._listRootDelegationCertificates(activeScope.serverProfileId, context);
        this._assertOperationContext(context);
        const revoked = listed.certificates.filter(certificate => certificate.revokedAt !== null);
        return {
            revokedCertificates: revoked.map(({ certificateHash, revokedAt }) => ({ certificateHash, revokedAt })),
            revokedDeviceIds: [...new Set(revoked.map(certificate => certificate.subjectDeviceId))]
        };
    }

    async _listRootDelegationCertificates(serverProfileId, context) {
        const data = await this._sendSocketRequest(
            'e2eeListRootDelegationCertificates',
            { serverProfileId },
            'e2eeRootDelegationCertificatesListed',
            context
        );
        this._assertOperationContext(context);
        requireString(data.serverProfileId, 'e2eeRootDelegationCertificatesListed.serverProfileId');
        requireString(data.userId, 'e2eeRootDelegationCertificatesListed.userId');
        if (!Number.isSafeInteger(data.activeRootGeneration) || data.activeRootGeneration < 1) {
            throw new Error('[DeviceIdentityManager] activeRootGeneration must be a positive integer');
        }
        if (!Array.isArray(data.certificates)) {
            throw new Error('[DeviceIdentityManager] e2eeRootDelegationCertificatesListed.certificates must be an array');
        }
        return data;
    }

    async _storeRootDelegationCertificate({
        serverProfileId,
        signedCertificate,
        certificateChain
    }, context) {
        normalizeSignedRootDelegationCertificate(signedCertificate, 'signedCertificate');
        if (!Array.isArray(certificateChain)) {
            throw new Error('[DeviceIdentityManager] certificateChain must be an array');
        }
        certificateChain.forEach((entry, index) => {
            normalizeSignedRootDelegationCertificate(entry, `certificateChain[${index}]`);
        });
        return await this._sendSocketRequest(
            'e2eeStoreRootDelegationCertificate',
            {
                serverProfileId,
                signedCertificate,
                certificateChain
            },
            'e2eeRootDelegationCertificateStored',
            context
        );
    }

    revokeDevice(targetDeviceId) {
        return this.runOwnedSetupAction('untrust', turn => this._revokeDevice(targetDeviceId, turn));
    }

    async _revokeDevice(targetDeviceId, turn) {
        const activeScope = this._requireReadyScope();
        const context = this._captureTurnContext({ turn });
        const normalizedTargetDeviceId = requireString(targetDeviceId, 'targetDeviceId');
        const listed = await this._listRootDelegationCertificates(activeScope.serverProfileId, context);
        this._assertOperationContext(context);
        const targetCertificate = activeCertificateForDevice(listed.certificates, normalizedTargetDeviceId);
        if (!targetCertificate) {
            const error = new Error(`[DeviceIdentityManager] device ${normalizedTargetDeviceId} has no active root delegation certificate`);
            error.code = 'E2EE_DEVICE_HAS_NO_ACTIVE_CERTIFICATE';
            throw error;
        }
        const signerCertificate = activeCertificateForDevice(listed.certificates, activeScope.deviceId);
        if (!signerCertificate) {
            const error = new Error(`[DeviceIdentityManager] active device ${activeScope.deviceId} has no active root delegation certificate`);
            error.code = 'E2EE_DEVICE_HAS_NO_ACTIVE_CERTIFICATE';
            throw error;
        }
        const state = await this._getDeviceState({
            serverProfileId: activeScope.serverProfileId,
            deviceId: activeScope.deviceId
        }, context);
        this._assertOperationContext(context);
        const ownDevice = state.trustedDevices.find((device) => device?.deviceId === activeScope.deviceId) || null;
        if (!ownDevice) {
            throw new Error('[DeviceIdentityManager] active device is not trusted in the current device state');
        }
        const revokedAt = new Date().toISOString();
        this._assertOperationContext(context);
        const revocationOutput = await context.worker.createRootRevocationWithDevice({
            signerDeviceId: activeScope.deviceId,
            revocation: {
                protocol: E2EE_PROTOCOL,
                revocationKind: 'root_revocation_v1',
                targetDeviceId: normalizedTargetDeviceId,
                targetCertificateHash: requireString(targetCertificate.certificateHash, 'target certificate hash'),
                reason: 'device-revoked-by-user',
                rootGeneration: listed.activeRootGeneration,
                revokedAt
            }
        });
        this._assertOperationContext(context);
        assertExactObject(revocationOutput, ['payload', 'signature', 'canonicalHash'], 'createRootRevocationWithDevice output');
        const signerChain = await context.worker.getOwnRoomAdmissionAuthorizationSignerCertificateChain({ deviceId: activeScope.deviceId });
        this._assertOperationContext(context);
        const revoked = await this._sendSocketRequest(
            'e2eeRevokeRootDelegationCertificate',
            {
                serverProfileId: activeScope.serverProfileId,
                signedRevocation: {
                    revocation: revocationOutput.payload,
                    signature: revocationOutput.signature
                },
                signerPublicKey: requireString(ownDevice.identityPublicKey, 'ownDevice.identityPublicKey'),
                signerCertificateChain: signerChain.signerCertificateChain
            },
            'e2eeRootDelegationCertificateRevoked',
            context
        );
        this._assertOperationContext(context);
        if (revoked.revocationPending !== true) {
            return revoked;
        }
        const drain = await this._drainPendingDeviceRevocations(context, null);
        this._assertOperationContext(context);
        const target = drain.revocations.find((revocation) => revocation.deviceId === normalizedTargetDeviceId) ?? null;
        return Object.freeze({
            ...revoked,
            revocationFinalized: !drain.pendingDeviceRevocations.some((pending) => pending.deviceId === normalizedTargetDeviceId),
            drainedRoomIds: target ? target.drainedRoomIds : Object.freeze([]),
            pendingRooms: target ? target.pendingRooms : Object.freeze([])
        });
    }

    async _listPendingDeviceRevocations(context, owner) {
        const activeScope = this._requireReadyScope();
        const listed = await this._sendSocketRequest(
            'e2eeListPendingDeviceRevocations',
            { serverProfileId: activeScope.serverProfileId },
            'e2eePendingDeviceRevocationsListed',
            context,
            owner ? owner.socket : this.getSocket()
        );
        this._assertRevocationResumeOwner(owner, context);
        return Object.freeze(listed.pendingRevocations.map((pending, index) => Object.freeze({
            deviceId: requireString(pending.deviceId, `pendingRevocations[${index}].deviceId`),
            pendingRemovalRoomIds: Object.freeze(pending.pendingRemovalRoomIds.map((roomId, roomIndex) => (
                requireString(roomId, `pendingRevocations[${index}].pendingRemovalRoomIds[${roomIndex}]`))))
        })));
    }

    async _drainPendingDeviceRevocations(context, owner) {
        const attempts = new Map();
        let listed = await this._listPendingDeviceRevocations(context, owner);
        for (;;) {
            const unattempted = listed
                .map((pending) => ({
                    targetDeviceId: pending.deviceId,
                    pendingRemovalRoomIds: pending.pendingRemovalRoomIds.filter((roomId) => !attempts.get(pending.deviceId)?.has(roomId))
                }))
                .filter((pending) => pending.pendingRemovalRoomIds.length > 0);
            if (unattempted.length === 0) break;
            for (const pending of unattempted) {
                const pass = await this._drainPendingDeviceRevocation(pending, context, owner);
                const recorded = attempts.get(pass.deviceId) ?? new Map();
                for (const roomId of pass.removedRoomIds) recorded.set(roomId, null);
                for (const refused of pass.refusedRooms) recorded.set(refused.roomId, refused.code);
                attempts.set(pass.deviceId, recorded);
            }
            listed = await this._listPendingDeviceRevocations(context, owner);
        }
        const pendingDeviceRevocations = Object.freeze(listed.map((pending) => Object.freeze({
            deviceId: pending.deviceId,
            pendingRooms: Object.freeze(pending.pendingRemovalRoomIds.map((roomId) => {
                const code = attempts.get(pending.deviceId).get(roomId);
                if (code === null) {
                    throw new Error(`[DeviceIdentityManager] room ${roomId} still lists revoked device ${pending.deviceId} after its removal`);
                }
                return Object.freeze({ roomId, code });
            }))
        })));
        this._assertRevocationResumeOwner(owner, context);
        const pendingIds = new Set(listed.map(pending => pending.deviceId));
        const finishedDeviceRevocations = Object.freeze([...new Set([
            ...this._linkingState.finishedDeviceRevocations,
            ...this._linkingState.pendingDeviceRevocations.map(pending => pending.deviceId),
            ...attempts.keys()
        ])].filter(deviceId => !pendingIds.has(deviceId)).sort());
        if (JSON.stringify(pendingDeviceRevocations) !== JSON.stringify(this._linkingState.pendingDeviceRevocations)
            || JSON.stringify(finishedDeviceRevocations) !== JSON.stringify(this._linkingState.finishedDeviceRevocations)) {
            this._setLinkingState({ pendingDeviceRevocations, finishedDeviceRevocations });
        }
        const revocations = Object.freeze([...attempts].map(([deviceId, recorded]) => Object.freeze({
            deviceId,
            drainedRoomIds: Object.freeze([...recorded].filter(([, code]) => code === null).map(([roomId]) => roomId)),
            pendingRooms: pendingDeviceRevocations.find((pending) => pending.deviceId === deviceId)?.pendingRooms ?? Object.freeze([])
        })));
        return Object.freeze({ revocations, pendingDeviceRevocations });
    }

    async _drainPendingDeviceRevocation({ targetDeviceId, pendingRemovalRoomIds }, context, owner = null) {
        const normalizedTargetDeviceId = requireString(targetDeviceId, 'targetDeviceId');
        const roomIds = pendingRemovalRoomIds.map((roomId, index) => requireString(roomId, `pendingRemovalRoomIds[${index}]`));
        this._assertRevocationResumeOwner(owner, context);
        const mlsGroupManager = this.getMLSGroupManager();
        if (!mlsGroupManager || typeof mlsGroupManager.removeRevokedDeviceFromRoomConversation !== 'function'
            || typeof mlsGroupManager.socketGateway?.isOwnedConnectionCancellation !== 'function') {
            throw new Error('[DeviceIdentityManager] MLS group manager with removeRevokedDeviceFromRoomConversation is required to drain a pending device revocation');
        }
        const removedRoomIds = [];
        const refusedRooms = [];
        for (const roomId of roomIds) {
            this._assertRevocationResumeOwner(owner, context);
            let removal;
            let removalLease = null;
            try {
                removal = await mlsGroupManager.removeRevokedDeviceFromRoomConversation({
                    roomId,
                    targetDeviceId: normalizedTargetDeviceId,
                    onRawTask: (task, connectionLease) => {
                        removalLease = connectionLease;
                        owner?.rawTasks.push(task.then(
                            (value) => ({ status: 'fulfilled', value }),
                            (reason) => ({ status: 'rejected', reason, connectionLease })
                        ));
                    }
                });
            } catch (error) {
                this._assertRevocationResumeOwner(owner, context);
                if (removalLease === null || isWorkerLossError(error)
                    || mlsGroupManager.socketGateway.isOwnedConnectionCancellation(error, removalLease)) throw error;
                owner?.ownedRoomFailures.add(error);
                this.logger.client.warn('[DeviceIdentityManager] Device revocation room did not finish', {
                    deviceId: normalizedTargetDeviceId, roomId, error: errorSummary(error)
                });
                refusedRooms.push(Object.freeze({ roomId, code: PENDING_REVOCATION_ROOM_UNFINISHED_CODE }));
                continue;
            }
            this._assertRevocationResumeOwner(owner, context);
            if (removal.outcome === 'refused') {
                if (!isRoomAuthorityPrepareRefusalCode(removal.code)) {
                    throw new TypeError(`[DeviceIdentityManager] device revocation room ${roomId} returned an untyped refusal ${removal.code}`);
                }
                refusedRooms.push(Object.freeze({ roomId, code: removal.code }));
                this.logger.client.debug?.('[DeviceIdentityManager] Device revocation room pending', {
                    deviceId: normalizedTargetDeviceId,
                    roomId,
                    code: removal.code
                });
                continue;
            }
            removedRoomIds.push(roomId);
        }
        return Object.freeze({
            deviceId: normalizedTargetDeviceId,
            removedRoomIds: Object.freeze(removedRoomIds),
            refusedRooms: Object.freeze(refusedRooms)
        });
    }

    async _resumePendingDeviceRevocations(context, owner = null) {
        this._assertRevocationResumeOwner(owner, context);
        return await this._drainPendingDeviceRevocations(context, owner);
    }

    replaceLostDeviceIdentity(options = {}) {
        return this.runOwnedSetupAction('replace', turn => this._replaceLostDeviceIdentityInternal(options, this._captureTurnContext({ turn })));
    }

    async _replaceLostDeviceIdentityInternal(options, context) {
        this._assertOperationContext(context);
        const activeScope = context.scope;
        if (!activeScope?.serverProfileId || !activeScope?.userId || !activeScope?.profileStorageId) {
            throw new Error('[DeviceIdentityManager] initialized E2EE scope is required for device replacement');
        }
        if (!['recoveryRequired', 'lostAll'].includes(this._linkingState.setup.kind)) {
            throw new Error('[DeviceIdentityManager] device replacement requires recovery-required setup');
        }
        if (options?.dangerConfirmation !== 'replace-e2ee-identity') {
            throw new Error('[DeviceIdentityManager] explicit E2EE identity replacement confirmation is required');
        }
        const currentPassword = requireString(options?.currentPassword, 'currentPassword');
        const accountReauth = await this._createAccountReauthToken({
            serverProfileId: activeScope.serverProfileId,
            password: currentPassword,
            purpose: 'replace-e2ee-identity'
        }, context);
        this._assertOperationContext(context);
        const replacementContext = await this._provisionRemediationWorkerScope(activeScope, context);
        if (replacementContext.status === 'superseded') return replacementContext;
        const replacementScope = replacementContext.scope;

        const startedAt = performance.now();
        const result = await this._replaceLostDeviceWithNewIdentity({
            serverProfileId: replacementScope.serverProfileId,
            userId: replacementScope.userId,
            deviceLabel: this._resolveDeviceLabel(),
            accountReauthToken: accountReauth.accountReauthToken,
            untrustDeviceIds: options.untrustDeviceIds,
            takeoverReplacementId: options.takeoverReplacementId
        }, replacementContext);
        this._assertOperationContext(replacementContext);
        if (result.status === 'refused') return result;
        this.logger.client.debug?.('[DeviceIdentityManager] Lost E2EE identity replacement completed', {
            durationMs: Math.round(performance.now() - startedAt),
            affectedRoomCount: Array.isArray(result.replaced?.affectedRoomIds) ? result.replaced.affectedRoomIds.length : null,
            revokedDeviceCount: Array.isArray(result.replaced?.revokedDeviceIds) ? result.replaced.revokedDeviceIds.length : null
        });

        const adoption = await this._adoptTrustedSetupDevice(result.deviceId, replacementContext);
        if (adoption.status === 'superseded') return adoption;
        return result.replaced;
    }

    async _adoptTrustedSetupDevice(deviceId, context) {
        this._assertOperationContext(context);
        const scope = context.scope;
        const state = await this._getDeviceState({ serverProfileId: scope.serverProfileId, deviceId }, context);
        this._assertOperationContext(context);
        const readiness = this._evaluateSendReadinessFromDeviceState({ roomId: null, state, deviceId });
        if (readiness.status === 'recovery-required') throw this._sendReadinessError(readiness);
        const custodyWrite = await this._storeActiveDeviceId(deviceId, context);
        if (custodyWrite.status === 'superseded') return custodyWrite;
        this._assertOperationContext(context);
        this._activeScope = Object.freeze({ ...scope, deviceId });
        this._setDiagnostics({ profileStorageId: scope.profileStorageId });
        const committedContext = this._captureTurnContext(context);
        await this._publishReadyIdentity({ serverProfileId: scope.serverProfileId, userId: scope.userId,
            deviceId, state, readiness }, committedContext);
        return this._diagnostics;
    }

    async _resumeRecordedRemedy({ remedy, context }) {
        if (remedy.trustedDeviceIds !== undefined && remedy.trustedDeviceIds.length > 1) {
            this.logger.client.error('[DeviceIdentityManager] several recorded remedy devices are trusted', { deviceIds: remedy.trustedDeviceIds, adopted: remedy.deviceId });
        }
        if (remedy.via === 'intent') {
            const completed = await this._completeSetupCeremony(remedy.intent, context);
            this._assertOperationContext(context);
            if (completed.status !== 'trusted') {
                await this.reconcileSetup('remedy-resume-refused', { turn: context.turn, refusal: completed });
                return completed;
            }
            return this._adoptTrustedSetupDevice(completed.deviceId, context);
        }
        return this._adoptTrustedSetupDevice(remedy.deviceId, context);
    }

    async _createAccountReauthToken({ serverProfileId, password, purpose }, context) {
        const data = await this._sendSocketRequest(
            'e2eeCreateAccountReauthToken',
            {
                serverProfileId,
                password,
                purpose
            },
            'e2eeAccountReauthTokenCreated',
            context
        );
        this._assertOperationContext(context);
        return normalizeAccountReauthTokenData(data, serverProfileId);
    }

    _nextReplacementIdentityGeneration() {
        const generation = this._diagnostics?.activeUserIdentityRoot?.generation;
        if (!Number.isSafeInteger(generation) || generation < 1) {
            throw new Error('[DeviceIdentityManager] active user identity generation is required for replacement');
        }
        return generation + 1;
    }

    async _replaceLostDeviceWithNewIdentity({ serverProfileId, userId, deviceLabel, accountReauthToken,
        untrustDeviceIds, takeoverReplacementId }, context) {
        this._assertOperationContext(context);
        const createdDevice = await context.worker.createDevice({ serverProfileId, userId, deviceLabel,
            userIdentityGeneration: this._nextReplacementIdentityGeneration(), certificateIssuedAt: new Date().toISOString() });
        this._assertOperationContext(context);
        validateCreateDeviceOutput(createdDevice);
        const begun = await this._sendSocketRequest('e2eeBeginIdentityReplacement', {
            serverProfileId, accountReauthToken, dangerConfirmation: 'replace-e2ee-identity', untrustDeviceIds,
            takeoverReplacementId,
            device: { deviceId: createdDevice.deviceId, deviceLabel, identityPublicKey: createdDevice.devicePublicKey,
                hpkePublicKey: createdDevice.hpkePublicKey, publicCredential: encodeBase64UrlJson(createdDevice.credential),
                ciphersuite: createdDevice.ciphersuite, protocolVersion: createdDevice.protocolVersion }
        }, 'e2eeIdentityReplacementBegun', context);
        this._assertOperationContext(context);
        if (begun.status === 'refused') return begun;
        await this.reconcileSetup('replacement-begun', { turn: context.turn });
        return this._completeSetupCeremony(begun, context);
    }

    abandonSetupCeremony() {
        return this.runOwnedSetupAction('abandon', turn => this._abandonSetupCeremony(turn));
    }

    async _abandonSetupCeremony(turn) {
        const context = this._captureTurnContext({ turn });
        const setup = this._linkingState.setup;
        if (setup.kind !== 'ceremony' || setup.refusal?.code !== 'E2EE_IDENTITY_REPLACEMENT_UNRECOVERABLE') return SETUP_ACTION_UNAVAILABLE;
        const serverProfileId = context.scope.serverProfileId;
        const replacementId = setup.intent.replacement.replacementId;
        const deviceId = setup.intent.device.deviceId;
        const data = await this._sendSocketRequest('e2eeAbandonIdentityReplacement', {
            serverProfileId, replacementId, deviceId, dangerConfirmation: 'abandon-e2ee-identity-replacement'
        }, 'e2eeIdentityReplacementAbandoned', context);
        this._assertOperationContext(context);
        if (data.status === 'refused') return data;
        normalizeIdentityReplacementAbandonedData(data, serverProfileId, replacementId, deviceId);
        return { status: 'abandoned', replacementId };
    }

    async _completeSetupCeremony(begun, context) {
        const { serverProfileId } = context.scope;
        normalizeIdentityReplacementBegunData(begun, serverProfileId);
        const replacementId = begun.replacement.replacementId;
        const replacementDeviceId = begun.device.deviceId;
        const stored = await context.worker.listStoredDevices({ userId: context.scope.userId });
        this._assertOperationContext(context);
        const local = stored.devices.find(device => device.deviceId === replacementDeviceId);
        if (!local) return { status: 'refused', code: 'E2EE_IDENTITY_AUTHORITY_UNAVAILABLE', message: 'The rotation keys are unavailable on this device.' };
        const replacementRoot = userRootFromCredential(local.credential);
        const signerChain = await context.worker.getOwnRoomAdmissionAuthorizationSignerCertificateChain({ deviceId: replacementDeviceId });
        this._assertOperationContext(context);
        assertExactObject(signerChain, ['deviceId', 'signerCertificateChain'], 'replacement signer chain');
        if (signerChain.deviceId !== replacementDeviceId || signerChain.signerCertificateChain.length !== 1) throw new Error('Replacement signer chain must identify one rooted device');
        const signedCertificate = normalizeSignedRootDelegationCertificate(signerChain.signerCertificateChain[0], 'replacement certificate');
        if (signedCertificate.certificate.subjectDeviceId !== replacementDeviceId
            || signedCertificate.certificate.subjectUserId !== context.scope.userId
            || signedCertificate.certificate.rootPublicKey !== replacementRoot.rootPublicKey
            || signedCertificate.certificate.rootGeneration !== replacementRoot.rootGeneration) throw new Error('Replacement certificate authority does not match');
        const replacementDiagnosis = { disposition: 'pending-rekey' };
        try {
            const completed = await this._performReplacementRoomRekeysAndComplete({ serverProfileId, replacementId,
                replacementDeviceId, replacementRoot, signedCertificate, rooms: begun.rooms, replacementDiagnosis }, context);
            this._assertOperationContext(context);
            if (completed.status === 'refused') return completed;
            return { status: 'trusted', deviceId: replacementDeviceId, replaced: completed };
        } catch (error) {
            this._assertOperationContext(context);
            if (error?.code === 'E2EE_CONVERSATION_RESET_REQUIRED' && UNRECOVERABLE_CEREMONY_REASONS.has(error.reason)) {
                this.logger.client.debug('[DeviceIdentityManager] Identity replacement requires owner cancellation', { replacementId, reason: error.reason });
                return { status: 'refused', code: 'E2EE_IDENTITY_REPLACEMENT_UNRECOVERABLE',
                    message: "This rotation can't finish on this device because its encrypted room state is missing. Cancel it to start again." };
            }
            throw error;
        }
    }

    async _pinReplacementUserRoot(userId, replacementRoot, context) {
        this._assertOperationContext(context);
        await context.worker.replacePinnedUserRoot({
            userId,
            rootPublicKey: replacementRoot.rootPublicKey,
            rootGeneration: replacementRoot.rootGeneration
        });
        this._assertOperationContext(context);
    }

    async _performReplacementRoomRekeysAndComplete(input, context) {
        return this._runReplacementRoomRekeysAndComplete(input, context);
    }

    async _runReplacementRoomRekeysAndComplete({
        serverProfileId,
        replacementId,
        replacementDeviceId,
        replacementRoot,
        signedCertificate,
        rooms,
        replacementDiagnosis
    }, context) {
        this._assertOperationContext(context);
        const mlsGroupManager = this.getMLSGroupManager();
        if (!mlsGroupManager || typeof mlsGroupManager.performIdentityReplacementRoomRekey !== 'function') {
            throw new Error('[DeviceIdentityManager] MLSGroupManager replacement rekey support is required');
        }
        const activeScope = context.scope;
        if (!activeScope?.serverProfileId || !activeScope?.userId || !activeScope?.profileStorageId) {
            throw new Error('[DeviceIdentityManager] initialized replacement scope is required');
        }
        const replacementScope = this._scopeResponse({
            ...activeScope,
            deviceId: replacementDeviceId
        });
        const totalStartedAt = performance.now();
        const roomCount = Array.isArray(rooms) ? rooms.length : 0;
        this._assertOperationContext(context);
        this.dispatchGlobalEvent(this.createCustomEvent(DEVICE_IDENTITY_REPLACEMENT_BEGUN_EVENT, {
            detail: {
                replacementId,
                replacementDeviceId,
                roomCount
            }
        }));
        await this._pinReplacementUserRoot(activeScope.userId, replacementRoot, context);
        let completed;
        for (const room of rooms) {
            const roomStartedAt = performance.now();
            const roomId = requireString(room?.roomId, 'replacement room.roomId');
            this._assertOperationContext(context);
            await mlsGroupManager.performIdentityReplacementRoomRekey({
                replacementId,
                replacementScope,
                replacementDeviceId,
                room
            });
            this._assertOperationContext(context);
            this.logger.client.debug?.('[DeviceIdentityManager] Identity replacement room rekey completed', {
                replacementId,
                replacementDeviceId,
                roomId,
                durationMs: Math.round(performance.now() - roomStartedAt)
            });
        }
        replacementDiagnosis.disposition = 'completion-unconfirmed';
        completed = await this._sendSocketRequest(
            'e2eeCompleteIdentityReplacement',
            {
                serverProfileId,
                replacementId,
                deviceId: replacementDeviceId,
                signedCertificate
            },
            'e2eeIdentityReplacementCompleted',
            context
        );
        this._assertOperationContext(context);
        if (completed.status === 'refused') return completed;
        completed = normalizeIdentityReplacementCompletedData(completed, serverProfileId);
        this._assertOperationContext(context);
        this.logger.client.debug?.('[DeviceIdentityManager] Identity replacement room rekeys complete', {
            replacementId,
            replacementDeviceId,
            roomCount,
            durationMs: Math.round(performance.now() - totalStartedAt)
        });
        return completed;
    }

    async completeRecoveredDeviceReplacement({
        serverProfileId,
        replacementId,
        replacementDeviceId,
        replacementCredential,
        signedCertificate,
        rooms
    }, recoveryScope, turn) {
        const context = this._captureTurnContext({ turn });
        this._assertRecoveryScope(recoveryScope, context);
        const normalizedReplacementId = requireString(replacementId, 'replacementId');
        const normalizedReplacementDeviceId = requireString(replacementDeviceId, 'replacementDeviceId');
        const normalizedSignedCertificate = normalizeSignedRootDelegationCertificate(
            signedCertificate, 'recovered root delegation certificate'
        );
        if (!Array.isArray(rooms)) {
            throw new Error('[DeviceIdentityManager] recovered device replacement rooms must be an array');
        }
        const replacementRoot = userRootFromCredential(replacementCredential);
        try {
            const completed = await this._performReplacementRoomRekeysAndComplete({
                serverProfileId: requireString(serverProfileId, 'serverProfileId'),
                replacementId: normalizedReplacementId,
                replacementDeviceId: normalizedReplacementDeviceId,
                replacementRoot,
                signedCertificate: normalizedSignedCertificate,
                rooms,
                replacementDiagnosis: { disposition: 'pending-rekey' }
            }, context);
            this._assertOperationContext(context);
            if (completed.status === 'refused') return completed;
            this.logger.client.debug?.('[DeviceIdentityManager] Completed lost-all-devices recovery identity replacement', {
                replacementId: normalizedReplacementId,
                revokedDeviceCount: completed.revokedDeviceIds.length,
                affectedRoomCount: completed.affectedRoomIds.length
            });
            return completed;
        } catch (error) {
            this._assertOperationContext(context);
            this.logger.client.debug?.('[DeviceIdentityManager] recovered device replacement room rekey stopped', {
                replacementId: normalizedReplacementId,
                replacementDeviceId: normalizedReplacementDeviceId,
                error: errorSummary(error)
            });
            throw error;
        }
    }

    applyExternalIdentityReplacement(data) {
        return this.runOwnedSetupAction('identity-changed', async turn => {
        const context = this._captureTurnContext({ turn });
        const activeScope = context.scope;
        if (data?.localUser !== true || !activeScope?.serverProfileId || !activeScope?.userId) {
            return false;
        }
        const revokedDeviceIds = data.revokedDeviceIds;
        if (!revokedDeviceIds.includes(String(activeScope.deviceId))) {
            return this._refreshDeviceLinkingState(context);
        }
        this._assertOperationContext(context);
        const detail = this._lastServerProfileReadyDetail;
        if (!detail || detail.serverProfileId !== activeScope.serverProfileId) {
            throw new Error('[DeviceIdentityManager] server profile ready detail is required to re-bootstrap a replaced device');
        }
        this._assertOperationContext(context);
        const replacementDeviceId = data?.device?.deviceId ? String(data.device.deviceId) : null;
        this.dispatchGlobalEvent(this.createCustomEvent(DEVICE_IDENTITY_REPLACEMENT_BEGUN_EVENT, {
            detail: {
                replacementId: null,
                replacementDeviceId,
                roomCount: Array.isArray(data?.affectedRoomIds) ? data.affectedRoomIds.length : 0
            }
        }));
        await this._rebootstrapReplacedDeviceScope({
                revokedDeviceId: activeScope.deviceId,
                replacementDeviceId,
                detail, turn
            });
        return true;
        });
    }

    async _rebootstrapReplacedDeviceScope({ revokedDeviceId, replacementDeviceId, detail = null, turn }) {
        const readyDetail = detail || this._lastServerProfileReadyDetail;
        if (!readyDetail) {
            throw new Error('[DeviceIdentityManager] server profile ready detail is required to re-bootstrap a replaced device');
        }
        const mlsGroupManager = this.getMLSGroupManager();
        if (!mlsGroupManager || typeof mlsGroupManager.retireRevokedDeviceScope !== 'function') {
            throw new Error('[DeviceIdentityManager] MLSGroupManager.retireRevokedDeviceScope() is required to re-bootstrap a revoked device');
        }
        const roomRetirement = mlsGroupManager.retireRevokedDeviceScope();
        this.logger.client.debug?.('[DeviceIdentityManager] This device was revoked by an identity replacement from another client; re-bootstrapping identity scope', {
            revokedDeviceId,
            replacementDeviceId
        });
        this._setDiagnostics({
            status: 'initializing',
            sendReadiness: null,
            lastError: null
        });
        const rebootstrapPromise = this._startScopeAdmission({ detail: readyDetail }, turn);
        const rebootstrapContext = this._captureTurnContext({ turn });
        const outcomes = await Promise.allSettled([roomRetirement, rebootstrapPromise]);
        const failures = [...new Set(outcomes.filter(outcome => outcome.status === 'rejected').map(outcome => outcome.reason))];
        if (failures.length === 1) throw failures[0];
        if (failures.length) throw new AggregateError(failures, '[DeviceIdentityManager] revoked device re-bootstrap failed');
        this._assertOperationContext(rebootstrapContext, { allowScopeChange: true, allowWorkerChange: true });
        return this._diagnostics;
    }

    refreshDeviceLinkingState() {
        return this.runOwnedSetupAction('refresh', turn => this._refreshDeviceLinkingState(this._captureTurnContext({ turn })));
    }

    async _refreshDeviceLinkingState(context) {
        this._requireSetupTurn(context.turn);
        this._assertOperationContext(context);
        return this._runSetupRefresh(context);
    }

    async _runSetupRefresh(context) {
        const result = await this._reconcileSetupRefresh(context);
        this._assertOperationContext(context, { allowScopeChange: true });
        return result;
    }

    async _reconcileSetupRefresh(context) {
        if (!context.scope?.serverProfileId || !context.scope?.userId) return this._linkingState;
        if (this._lastServerProfileReadyDetail?.accountAccessMode === 'account_deletion_cleanup') return this._linkingState;
        const wasReady = this._diagnostics.status === 'ready';
        const setup = await this.reconcileSetup('refresh', { turn: context.turn });
        this._assertOperationContext(context);
        if (setup.kind === 'resumable') {
            const stored = await context.worker.listStoredDevices({ userId: context.scope.userId });
            this._assertOperationContext(context);
            const candidate = stored.devices.find(device => device.deviceId === setup.deviceId);
            if (!candidate) throw new Error('Resumable registration is missing its stored device');
            const registered = await this._registerFirstDevice(candidate, context);
            if (registered.outcome !== 'registered') return registered;
            return this._adoptTrustedSetupDevice(candidate.deviceId, context);
        } else if (setup.kind === 'ceremony') {
            const completed = await this._completeSetupCeremony(setup.intent, context);
            this._assertOperationContext(context);
            if (completed.status !== 'trusted') return completed;
            return this._adoptTrustedSetupDevice(completed.deviceId, context);
        } else if (setup.kind === 'adoptable') {
            const result = await this._adoptTrustedSetupDevice(setup.deviceId, context);
            if (['superseded', 'refused'].includes(result.status)) return result;
            this._assertOperationContext(context, { allowScopeChange: true });
            return this._linkingState;
        } else if (setup.kind === 'linkable' && setup.decision?.outcome === 'approved') {
            const reconciled = await this._reconcileLinkDecision(setup.decision, context);
            if (reconciled?.status === 'superseded') return reconciled;
            if (reconciled === LINK_ROOT_CONFIRMATION_REQUIRED) return this._linkingState;
            this._assertOperationContext(context, { allowScopeChange: true });
            context = this._captureTurnContext(context);
            await this.reconcileSetup('approval-adopted', { turn: context.turn });
            return this._linkingState;
        }
        if (setup.kind === 'ready' && (!wasReady || this._diagnostics.sendReadiness?.status !== 'ready')) {
            await this._refreshReadyScope(this._lastServerProfileReadyDetail, context);
            this._assertOperationContext(context);
        }
        return this._linkingState;
    }

    requireSendReadiness(input) {
        return this._requireSendReadiness(input);
    }

    async _runReadinessTurn(input) {
        let failure;
        const outcome = await this.runOwnedSetupAction('readiness', async turn => {
            try { return await this._requireSendReadiness(input, turn); }
            catch (error) {
                if (!error.readiness) throw error;
                failure = error;
                return error.readiness;
            }
        });
        if (failure) throw failure;
        if (outcome.disposition === 'ready') return outcome.result;
        if (outcome.disposition !== 'retired' && outcome.result instanceof Error) throw outcome.result;
        throw this._sendReadinessError({
            status: outcome.disposition === 'retired' ? 'retired' : 'retry', setupDisposition: outcome,
            recoveryRequired: { message: outcome.refusal?.message ?? (outcome.disposition === 'retired'
                ? 'Encrypted chat setup ended before sending. Sign in again to continue.'
                : 'Encrypted chat setup stopped before sending. Try again.') }
        });
    }

    async _requireSendReadiness(input, turn) {
        const { roomId } = normalizeSendReadinessInput(input);
        const context = turn ? this._captureTurnContext({ turn }) : this._captureOperationContext();
        const activeScope = context.scope;
        if (!activeScope?.serverProfileId || !activeScope?.userId) {
            const error = new Error('[DeviceIdentityManager] initialized E2EE scope is required before encrypted send');
            error.code = 'E2EE_SEND_READINESS_REQUIRED';
            throw error;
        }
        if (this._diagnostics.status === 'pending-link') {
            if (!turn) return this._runReadinessTurn(input);
            const state = await this._getDeviceState({
                serverProfileId: activeScope.serverProfileId,
                deviceId: null
            }, context);
            this._assertOperationContext(context);
            const readiness = Object.freeze({
                source: this.source,
                status: 'recovery-required',
                serverProfileId: activeScope.serverProfileId,
                userId: activeScope.userId,
                deviceId: activeScope.deviceId,
                roomId,
                activeUserIdentityRoot: state.activeUserIdentityRoot,
                localIdentity: null,
                recoveryRequired: Object.freeze({
                    reason: 'pending-link',
                    message: 'This device must be linked before encrypted chat can send.'
                })
            });
            this._assertOperationContext(context);
            this._setDiagnostics({
                status: 'recovery-required',
                activeUserIdentityRoot: state.activeUserIdentityRoot,
                sendReadiness: readiness,
                trustedDeviceCount: state.trustedDevices.length,
                pendingLinkRequestCount: state.pendingLinkRequests.length,
                lastError: null
            });
            this._assertOperationContext(context);
            this._setLinkingState({

                pendingLinkRequest: this._linkingState.pendingLinkRequest,
                pendingLinkRequests: state.pendingLinkRequests,
                trustedDevices: state.trustedDevices,
                activeUserIdentityRoot: state.activeUserIdentityRoot,
                sendReadiness: readiness,

                lastError: null
            });
            throw this._sendReadinessError(readiness);
        }
        if (this._diagnostics.status === 'recovery-required') {
            throw this._sendReadinessError(this._diagnostics.sendReadiness || Object.freeze({
                source: this.source,
                status: 'recovery-required',
                serverProfileId: activeScope.serverProfileId,
                userId: activeScope.userId,
                deviceId: activeScope.deviceId,
                roomId,
                activeUserIdentityRoot: this._diagnostics.activeUserIdentityRoot,
                localIdentity: null,
                recoveryRequired: this._linkingState.recoveryRequired || Object.freeze({
                    reason: 'recovery-required',
                    message: 'Encrypted chat recovery is required before sending.'
                })
            }));
        }
        if (this._diagnostics.status !== 'ready') {
            if (this._diagnostics.status === 'failed' && isWorkerLossError(this._diagnostics.lastError)) throw Object.assign(new Error(WORKER_LOSS_MESSAGE, { cause: this._diagnostics.lastError }), { code: E2EE_WORKER_UNAVAILABLE_CODE });
            throw new Error(`[DeviceIdentityManager] encrypted send requires ready identity; status=${this._diagnostics.status}`);
        }
        const deviceId = requireString(activeScope.deviceId, 'activeScope.deviceId');
        const cachedReady = this._cachedReadySendReadiness({ activeScope, roomId });
        if (cachedReady) {
            this._assertOperationContext(context);
            this._setDiagnostics({
                sendReadiness: cachedReady,
                lastError: null
            });
            this._assertOperationContext(context);
            this._setLinkingState({
                sendReadiness: cachedReady,

                lastError: null
            });
            return cachedReady;
        }
        const state = await this._getDeviceState({
            serverProfileId: activeScope.serverProfileId,
            deviceId: null
        }, context);
        this._assertOperationContext(context);
        const readiness = this._evaluateSendReadinessFromDeviceState({
            roomId,
            state,
            deviceId
        });
        if (readiness.status !== 'ready') {
            if (!turn) return this._runReadinessTurn(input);
            await this._transitionToRecoveryRequiredFromEvaluation({
                serverProfileId: activeScope.serverProfileId,
                userId: activeScope.userId,
                deviceId,
                state,
                readiness
            }, context);
            throw this._sendReadinessError(readiness);
        }
        this._assertOperationContext(context);
        this._setDiagnostics({
            activeUserIdentityRoot: state.activeUserIdentityRoot,
            sendReadiness: readiness,
            trustedDeviceCount: state.trustedDevices.length,
            pendingLinkRequestCount: state.pendingLinkRequests.length,
            lastError: null
        });
        this._assertOperationContext(context);
        this._setLinkingState({
            activeUserIdentityRoot: state.activeUserIdentityRoot,
            sendReadiness: readiness,

            lastError: null
        });
        return readiness;
    }

    _sendReadinessError(readiness) {
        const message = readiness?.recoveryRequired?.message || 'Encrypted chat recovery is required before sending.';
        const error = new Error(`[DeviceIdentityManager] ${message}`);
        error.code = 'E2EE_SEND_READINESS_REQUIRED';
        error.readiness = readiness || null;
        return error;
    }

    sendAdmissionRefusal() {
        if (this._diagnostics.status !== 'pending-link') return null;
        const refusal = { outcome: 'refused', code: 'E2EE_DEVICE_PENDING_LINK' };
        return Object.freeze({ ...refusal, message: describeConversationRefusal(refusal).text });
    }

    _requireReadyScope() {
        if (this._diagnostics.status !== 'ready') {
            const cause = this._diagnostics.status === 'failed'
                ? this._diagnostics.lastError
                : undefined;
            const error = new Error('[DeviceIdentityManager] trusted device scope is not ready', { cause });
            error.code = 'E2EE_DEVICE_IDENTITY_NOT_READY';
            throw error;
        }
        if (!this._activeScope?.serverProfileId || !this._activeScope?.deviceId) {
            const error = new Error('[DeviceIdentityManager] active trusted device scope is required');
            error.code = 'E2EE_DEVICE_IDENTITY_NOT_READY';
            throw error;
        }
        return this._activeScope;
    }

    _scopeResponse(activeScope) {
        return Object.freeze({
            serverProfileId: activeScope.serverProfileId,
            userId: activeScope.userId,
            profileStorageId: activeScope.profileStorageId,
            deviceId: activeScope.deviceId,
            protocol: E2EE_PROTOCOL,
            ciphersuite: E2EE_CIPHERSUITE,
            mlsProtocolVersion: E2EE_MLS_PROTOCOL_VERSION
        });
    }

    async _handleLinkRequestDecided(event, turn) {
        const data = normalizeLinkDecidedData(event?.detail);
        const context = this._captureTurnContext({ turn });
        if (!context.scope || data.serverProfileId !== context.scope.serverProfileId) return;
        return this._refreshDeviceLinkingState(context);
    }

    async _reconcileLinkDecision(data, context, { publish = true, deviceId = context.scope.deviceId, confirmedRootPublicKey = null } = {}) {
        this._assertOperationContext(context);
        if (publish) {
            data = await this._getLinkDecision(deviceId, context);
            this._assertOperationContext(context);
        }
        const activeScope = { ...context.scope, deviceId };
        if (data.outcome !== 'approved') {
            if (publish) {
                await this.reconcileSetup('decision-observed', { turn: context.turn });
                this._assertOperationContext(context);
                this._setLinkingState({ pendingLinkRequest: data.linkRequest, lastDecision: data.linkRequest,
                     lastError: null });
            }
            return;
        }
        if (!data.device || data.device.deviceId !== deviceId) throw new Error('Link decision does not match the retained device');
        const stored = await context.worker.listStoredDevices({ userId: activeScope.userId });
        this._assertOperationContext(context);
        const local = stored.devices.find((device) => device.deviceId === deviceId);
        if (!local || data.device.identityPublicKey !== local.devicePublicKey || data.device.hpkePublicKey !== local.hpkePublicKey) {
            const error = new Error('Approved device keys do not match the retained local keys');
            error.code = 'E2EE_LINK_DEVICE_KEY_MISMATCH';
            throw error;
        }
        const approvedCredential = decodeBase64UrlJson(data.device.publicCredential, 'approved device publicCredential');
        assertExactObject(approvedCredential, DEVICE_CREDENTIAL_FIELDS, 'approved device credential');
        normalizeSignedRootDelegationCertificate(
            data.device.rootDelegationCertificate,
            'approved device rootDelegationCertificate'
        );
        this._assertOperationContext(context);
        const rootChanges = approvedCredential.userIdentityPublicKey !== local.credential.userIdentityPublicKey;
        if (confirmedRootPublicKey !== null && confirmedRootPublicKey !== approvedCredential.userIdentityPublicKey) return LINK_ROOT_CHANGED_REFUSAL;
        if (rootChanges && confirmedRootPublicKey === null) return LINK_ROOT_CONFIRMATION_REQUIRED;
        const importedCredential = await context.worker.importLinkedDeviceCredential({
            deviceId: activeScope.deviceId,
            credential: approvedCredential,
            ownRootDelegationCertificate: data.device.rootDelegationCertificate,
            confirmedRootPublicKey
        });
        this._assertOperationContext(context);
        assertExactObject(
            importedCredential,
            ['deviceId', 'imported'],
            'importLinkedDeviceCredential output'
        );
        if (importedCredential.deviceId !== activeScope.deviceId || importedCredential.imported !== true) {
            throw new Error('[DeviceIdentityManager] linked device credential import failed');
        }
        if (!publish) return;
        const state = await this._getDeviceState({
            serverProfileId: activeScope.serverProfileId,
            deviceId: activeScope.deviceId
        }, context);
        this._assertOperationContext(context);
        const readiness = this._evaluateSendReadinessFromDeviceState({
            roomId: null,
            state,
            deviceId: activeScope.deviceId
        });
        if (readiness.status === 'recovery-required') {
            await this._transitionToRecoveryRequiredFromEvaluation({
                serverProfileId: activeScope.serverProfileId,
                userId: activeScope.userId,
                deviceId: activeScope.deviceId,
                state,
                readiness
            }, context);
            return;
        }
        const custodyWrite = await this._storeActiveDeviceId(activeScope.deviceId, context);
        if (custodyWrite.status === 'superseded') return custodyWrite;
        this._assertOperationContext(context);
        await this._publishReadyIdentity({
            serverProfileId: activeScope.serverProfileId,
            userId: activeScope.userId,
            deviceId: activeScope.deviceId,
            state,
            readiness,
            lastDecision: data.linkRequest
        }, context);
    }

    async _sendSocketRequest(event, data, expectedEvent, context, socket = null) {
        const readyRefreshOwner = context.readyRefreshOwner;
        for (;;) {
            this._assertOperationContext(context);
            const requestSocket = readyRefreshOwner ? readyRefreshOwner.socket : socket === null ? this.getSocket() : socket;
            if (!requestSocket || requestSocket.readyState !== this.webSocketOpenState) {
                if (context.turn) throw context.turn.offline;
                if (readyRefreshOwner) throw readyRefreshOwner.cancellation;
                const error = new Error('[DeviceIdentityManager] WebSocket is not open');
                error.code = 'SOCKET_SEND_UNAVAILABLE';
                throw error;
            }
            let response;
            try {
                response = await this.sendSocketRequest(requestSocket, { event, data }, { owner: DEVICE_IDENTITY_OWNER });
            } catch (error) {
                if (context.turn && isConnectionCancellation(error, requestSocket)) throw context.turn.offline;
                const refusal = identitySetupRefusal(event, error);
                if (refusal) return refusal;
                if (readyRefreshOwner && isConnectionCancellation(error, readyRefreshOwner.socket)) throw readyRefreshOwner.cancellation;
                const retryAfterMs = rateLimitRetryAfterMs(error, E2EE_IDENTITY_RATE_LIMIT_POLICY_ID);
                if (retryAfterMs === null || SETUP_ACTIONS_WITHOUT_RATE_LIMIT_WAIT.has(context.turn?.kind)) throw error;
                this._assertOperationContext(context);
                this.logger.client.debug('[DeviceIdentityManager] Identity request waiting for the rate limit window',
                    { event, policyId: error.details.policyId, retryAfterMs, maxRequests: error.details.maxRequests, windowMs: error.details.windowMs });
                await this._waitForRateLimitWindow(retryAfterMs, event);
                continue;
            }
            this._assertOperationContext(context);
            return normalizeSocketResponse(response, expectedEvent);
        }
    }

    getRateLimitWait() {
        let longest = null;
        for (const wait of this._rateLimitWaits) {
            if (longest === null || wait.retryAfterMs > longest.retryAfterMs) longest = wait;
        }
        return longest === null ? null : Object.freeze({ event: longest.event, retryAfterMs: longest.retryAfterMs });
    }

    _waitForRateLimitWindow(retryAfterMs, event) {
        return new Promise(resolve => {
            const wait = { resolve, event, retryAfterMs, timer: setTimeout(() => {
                this._rateLimitWaits.delete(wait);
                this.dispatchGlobalEvent(this.createCustomEvent(DEVICE_IDENTITY_RATE_LIMIT_WAIT_CHANGED_EVENT, { detail: this.getRateLimitWait() }));
                resolve();
            }, retryAfterMs) };
            this._rateLimitWaits.add(wait);
            this.dispatchGlobalEvent(this.createCustomEvent(DEVICE_IDENTITY_RATE_LIMIT_WAIT_CHANGED_EVENT, { detail: this.getRateLimitWait() }));
        });
    }

    _wakeRateLimitWaits() {
        for (const wait of this._rateLimitWaits) {
            clearTimeout(wait.timer);
            wait.resolve();
        }
        this._rateLimitWaits.clear();
    }

    _setDiagnostics(patch) {
        this._diagnostics = Object.freeze({
            ...this._diagnostics,
            ...patch
        });
    }

    _setLinkingState(patch) {
        const next = { heldElsewhere: false, ...this._linkingState, ...patch };
        if (next.trustedDevices.length > 0 && next.finishedDeviceRevocations.length > 0) {
            const trustedIds = new Set(next.trustedDevices.map(device => device.deviceId));
            if (next.finishedDeviceRevocations.some(id => trustedIds.has(id))) {
                next.finishedDeviceRevocations = Object.freeze(next.finishedDeviceRevocations.filter(id => !trustedIds.has(id)));
            }
        }
        this._linkingState = Object.freeze({
            ...next,
            pendingLinkRequests: Object.freeze([...next.pendingLinkRequests]),
            trustedDevices: Object.freeze([...next.trustedDevices])
        });
        this.dispatchGlobalEvent(this.createCustomEvent(DEVICE_LINKING_STATE_CHANGED_EVENT, {
            detail: this._linkingState
        }));
    }

    _recordFailure(error, stage, level = 'error') {
        if ((error?.code === E2EE_WORKER_CRASHED_CODE && this._diagnostics.status === 'ready')
            || (error?.code === 'e2ee_worker_closed' && isWorkerLossError(this._diagnostics.lastError))) {
            this.logger.client.debug('[DeviceIdentityManager] Operation ended by a worker loss its owner already handled', { stage, code: error.code });
            return;
        }
        const failure = {
            ...sanitizeFailure(error),
            cause: isReportedWorkerLossError(error) ? error : undefined
        };
        this._setDiagnostics({
            status: 'failed',
            lastError: {
                ...failure,
                outcome: 'failed',
                stage
            }
        });
        const logFailure = this.logger.client[workerLossLogLevel(error, level)];
        const storage = this._diagnostics.localProfileStorage;
        const scopeKey = `${this._diagnostics.serverProfileId}:${this._diagnostics.userId}`;
        const profileStorageIdKind = (id) => {
            if (id === null) return null;
            if (id === scopeKey) return 'scope';
            return id.startsWith(`${scopeKey}:fresh:`) ? 'fresh' : 'foreign';
        };
        const localProfileStorage = storage === null ? null : {
            trustedDeviceCount: storage.trustedDeviceCount,
            references: storage.references,
            sealSource: storage.sealSource,
            attemptedProfileStorageIdKind: profileStorageIdKind(storage.attemptedProfileStorageId),
            storedProfileStorageIdKind: profileStorageIdKind(storage.storedProfileStorageId)
        };
        logFailure.call(this.logger.client, '[DeviceIdentityManager] E2EE device identity failed', {
            stage,
            error: failure.message,
            code: failure.code,
            localProfileStorage,
            serverProfileIdAvailable: Boolean(this._activeScope?.serverProfileId),
            deviceIdAvailable: Boolean(this._activeScope?.deviceId)
        });
        this._setLinkingState({
            lastError: {
                ...failure,
                outcome: 'failed',
                stage
            }
        });
        this.dispatchGlobalEvent(this.createCustomEvent(DEVICE_IDENTITY_FAILED_EVENT, {
            detail: this._diagnostics.lastError
        }));
    }

    _captureOperationContext(readyRefreshOwner = null) {
        const scope = this._activeScope
            ? Object.freeze({ ...this._activeScope })
            : null;
        return Object.freeze({
            generation: this._sessionGeneration,
            scope,
            worker: this._worker,
            readyRefreshOwner
        });
    }

    _captureTurnContext(context) {
        this._requireSetupTurn(context.turn);
        return Object.freeze({ ...this._captureOperationContext(context.readyRefreshOwner ?? null), turn: context.turn });
    }

    _sameOperationContext(left, right) {
        return left?.generation === right?.generation
            && left?.worker === right?.worker
            && this._sameScope(left?.scope, right?.scope);
    }

    _sameScope(left, right) {
        if (left === null || right === null) {
            return left === right;
        }
        return left?.scopeKey === right?.scopeKey
            && left?.serverProfileId === right?.serverProfileId
            && left?.userId === right?.userId
            && left?.profileStorageId === right?.profileStorageId
            && left?.deviceId === right?.deviceId;
    }

    _assertOperationContext(context, {
        allowScopeChange = false,
        allowWorkerChange = false
    } = {}) {
        if (context?.turn?.retired) throw context.turn.cancellation;
        const generationMatches = context?.generation === this._sessionGeneration;
        const scopeMatches = allowScopeChange || this._sameScope(context?.scope, this._activeScope);
        const workerMatches = allowWorkerChange || context?.worker === this._worker;
        if (!generationMatches || !scopeMatches || !workerMatches) {
            const error = new Error('[DeviceIdentityManager] stale identity operation');
            error.code = E2EE_STALE_OPERATION_CODE;
            throw error;
        }
        const owner = context.readyRefreshOwner;
        if (owner && (owner.eventContext !== this._lastServerProfileReadyEventContext
            || owner.eventContext.connectionGeneration !== this._connection.connectionGeneration)) {
            throw owner.cancellation;
        }
    }

    _assertRecoveryScope(recoveryScope, context) {
        assertPlainObject(recoveryScope, 'recoveryScope');
        const expected = context.scope;
        if (
            requireString(recoveryScope.serverProfileId, 'recoveryScope.serverProfileId') !== expected?.serverProfileId
            || requireString(recoveryScope.userId, 'recoveryScope.userId') !== expected?.userId
            || requireString(recoveryScope.profileStorageId, 'recoveryScope.profileStorageId') !== expected?.profileStorageId
        ) {
            const error = new Error('[DeviceIdentityManager] recovery scope is stale');
            error.code = E2EE_STALE_OPERATION_CODE;
            throw error;
        }
        this._assertOperationContext(context);
    }

    _detachWorker(worker = this._worker) {
        if (this._worker === worker) {
            this._worker = null;
        }
        return worker;
    }

    _retainWorkerClose(worker) {
        if (!worker) return null;
        let obligation = this._workerCloseObligations.get(worker);
        if (obligation) return obligation;
        const namespace = this._workerNamespaces.get(worker);
        if (!namespace) throw new Error('[DeviceIdentityManager] worker storage namespace is missing');
        const custody = this._namespaceWorkerObligations.get(namespace);
        if (!custody || custody.worker !== worker) {
            throw new Error('[DeviceIdentityManager] worker namespace custody is missing');
        }
        custody.retiring = true;
        let close;
        try {
            close = worker.close();
        } catch (error) {
            close = Promise.reject(error);
        }
        obligation = Promise.allSettled([custody.rawInitializationSettled, close]).then(outcomes => {
            const failures = outcomes.filter(outcome => outcome.status === 'rejected').map(outcome => outcome.reason);
            if (failures.length === 1) throw failures[0];
            if (failures.length) throw new AggregateError(failures, '[DeviceIdentityManager] worker close failed');
            const receipt = outcomes[1].value;
            if (this._namespaceWorkerObligations.get(namespace) === custody) {
                this._namespaceWorkerObligations.delete(namespace);
            }
            if (!custody.initializationFailure || receipt.failures.includes(custody.initializationFailure)) return receipt;
            return Object.freeze({
                outcome: receipt.outcome,
                failures: Object.freeze([...receipt.failures, custody.initializationFailure])
            });
        });
        this._workerCloseObligations.set(worker, obligation);
        obligation.catch(error => { custody.closeFailure = error; });
        const prior = this._namespaceCloseObligations.get(namespace);
        if (prior === custody.retirementSettlement) return obligation;
        const retained = prior && !this._completedNamespaceRetirements.has(prior)
            ? Promise.all([prior, obligation]).then((receipts) => Object.freeze({
            outcome: receipts.some((receipt) => receipt.outcome === 'crashed') ? 'crashed' : 'settled',
            failures: Object.freeze([...new Set(receipts.flatMap((receipt) => receipt.failures))])
        })) : obligation;
        if (retained !== obligation) retained.catch(error => { custody.closeFailure = error; });
        this._namespaceCloseCandidates.set(retained, [
            ...(retained === obligation ? [] : this._namespaceCloseCandidates.get(prior) ?? []), custody
        ]);
        this._namespaceCloseObligations.set(namespace, retained);
        return obligation;
    }

    _closeWorker(worker = this._worker) {
        this._detachWorker(worker);
        return this._retainWorkerClose(worker);
    }

    _invalidateOperationGeneration({ closeWorker = true } = {}) {
        const worker = this._detachWorker();
        this._sessionGeneration += 1;
        this._wakeRateLimitWaits();
        this._activeScope = null;
        for (const obligation of this._namespaceWorkerObligations.values()) {
            obligation.retiring = true;
            if (obligation.worker && !obligation.retirementSettlement
                && (closeWorker || obligation.worker !== worker)) {
                this._retainWorkerClose(obligation.worker);
            }
        }
        if (closeWorker) this._closeWorker(worker);
    }

    _roomRetirementFailures(owner, failure) {
        return failuresBeyondWorkerLoss(failure).filter((item) => !isOwnedWorkerPoolCancellation(owner.worker, item));
    }

    _retireRoomSessionState() {
        try {
            const manager = this.getMLSGroupManager();
            return Promise.resolve(manager === null ? null : manager.clearSessionState());
        } catch (error) {
            return Promise.reject(error);
        }
    }

    async _retireScopeSessions() {
        const roomRetirement = this._retireRoomSessionState();
        let conversationRetirement;
        try {
            const manager = this.getConversationCryptoManager();
            conversationRetirement = manager === null ? null : manager.clearSessionState();
        } catch (error) {
            conversationRetirement = Promise.reject(error);
        }
        const outcomes = await Promise.allSettled([roomRetirement, conversationRetirement]);
        const failures = outcomes.filter(outcome => outcome.status === 'rejected').map(outcome => outcome.reason);
        if (failures.length === 1) throw failures[0];
        if (failures.length) throw new AggregateError(failures, 'Encrypted session retirement failed');
        return outcomes[0].value;
    }

    _handleWorkerCrashed(owner, error) {
        if (!owner?.worker || !this._workerNamespaces.has(owner.worker)) return;
        this.logger.client.error('[DeviceIdentityManager] E2EE worker crashed; restarting from this device\'s encrypted storage',
            { reason: error.reason, method: error.method, outcome: error.outcome, culpritCount: error.culprits.length });
        markReportedWorkerLoss(error);
        if (!this._isCurrentWorkerOwner(owner)) return;
        const roomRetirement = this._retireRoomSessionState();
        roomRetirement.catch((failure) => {
            const genuine = this._roomRetirementFailures(owner, failure);
            if (genuine.length === 0) {
                this.logger.client.debug('[DeviceIdentityManager] Room session work ended with the crashed worker', { code: failure.code ?? null });
                return;
            }
            this.logger.client[workerLossLogLevel(failure)]('[DeviceIdentityManager] Room session retirement after a worker crash failed',
                genuine.length === 1 ? genuine[0] : new AggregateError(genuine, '[DeviceIdentityManager] room session retirement failed'));
        });
        if (this._diagnostics.status !== 'ready' || this._connection.ready !== true) return;
        const detail = this._lastServerProfileReadyDetail;
        return this.runOwnedSetupAction('worker-restart', async turn => {
            await Promise.allSettled([roomRetirement]);
            return this._isCurrentWorkerOwner(owner) ? this._refreshAdmittedScope(detail, turn) : null;
        }, owner.worker);
    }

    _handleWorkerUnavailable(owner, error) {
        if (!owner?.worker || !this._workerNamespaces.has(owner.worker)) return;
        this.logger.client.error('[DeviceIdentityManager] E2EE worker stopped; encrypted chat needs Try again', { cause: error.cause?.code ?? null });
        markReportedWorkerLoss(error);
        const namespace = this._workerNamespaces.get(owner.worker);
        const obligation = this._namespaceWorkerObligations.get(namespace);
        if (obligation?.worker === owner.worker) obligation.workerUnavailableError = error;
        if (!this._isCurrentWorkerOwner(owner)) { this._retainWorkerClose(owner.worker); return; }
        const roomRetirement = this._retireRoomSessionState();
        this._detachWorker(owner.worker);
        const setupPublication = this.runOwnedSetupAction('worker-unavailable', turn => {
            this._setDiagnostics({ sendReadiness: null });
            this._recordFailure(error, 'worker-unavailable', 'debug');
            return this.reconcileSetup('worker-unavailable', { snapshot: { storage: 'unavailable' }, turn });
        });
        const settled = Promise.allSettled([roomRetirement, setupPublication]).then(async (outcomes) => {
            const closed = await this._closeWorker(owner.worker);
            const failures = outcomes.filter((outcome) => outcome.status === 'rejected')
                .flatMap((outcome) => this._roomRetirementFailures(owner, outcome.reason));
            if (failures.length === 1) throw failures[0];
            if (failures.length) throw new AggregateError(failures, '[DeviceIdentityManager] worker retirement failed');
            return Object.freeze({ ...closed, roomRetirement: outcomes[0].value });
        });
        obligation.retirementSettlement = settled;
        this._namespaceCloseObligations.set(namespace, settled);
        settled.catch((failure) => this.logger.client[workerLossLogLevel(failure)]('[DeviceIdentityManager] Worker retirement failed', failure));
        return settled;
    }

    _isCurrentWorkerOwner(owner) {
        return this._worker === owner.worker && owner.generation === this._sessionGeneration && this._activeScope?.scopeKey === owner.scopeKey;
    }

    retireSignedOutSession() {
        const owner = this._setupOwner;
        owner.retired = true;
        if (owner.running) owner.running.retired = true;
        const running = owner.running;
        const retirement = this._retireScope(owner.tail, () => {
            owner.requestPredecessorClose();
            running?.forceRetirement();
        });
        this._setupOwner = this._createSetupOwner(retirement.settled, retirement.requestClose);
        return retirement;
    }

    _retireScope(running = null, forceRunning = () => {}) {
        const lease = this._scopeLease;
        this._setupReconciler?.retire();
        this._setupReconciler = null;
        const worker = this._worker;
        const custody = [...this._namespaceWorkerObligations.values()];
        const priorRetirements = custody.map(obligation => obligation.retirementSettlement);
        const retainedRetirements = [...this._namespaceCloseObligations.values()]
            .filter(obligation => !this._completedNamespaceRetirements.has(obligation));
        const retirementCandidates = [...new Set([
            ...custody,
            ...retainedRetirements.flatMap(obligation => this._namespaceCloseCandidates.get(obligation) ?? [])
        ])];
        this._invalidateOperationGeneration({ closeWorker: false });
        if (worker && !custody.some(obligation => obligation.worker === worker)) {
            throw new Error('[DeviceIdentityManager] retiring worker namespace custody is missing');
        }
        const roomRetirement = this._retireScopeSessions();
        const revocationRetirement = this.stopPendingDeviceRevocationResumes();
        this._handleSessionSignedOut();
        const namespaceRetirements = custody.map((obligation, index) => {
            if (priorRetirements[index]) return priorRetirements[index];
            if (obligation.worker === worker) return obligation.rawInitializationSettled;
            const closing = this._workerCloseObligations.get(obligation.worker);
            if (!closing) throw new Error('[DeviceIdentityManager] initializing worker close obligation is missing');
            return closing;
        });
        const sessionRetirements = [
            running, roomRetirement, revocationRetirement
        ];
        const retirement = Promise.allSettled([...sessionRetirements, ...namespaceRetirements, ...retainedRetirements]).then(async outcomes => {
            const [closed] = await Promise.allSettled([this._closeWorker(worker)]);
            const namespaceOutcomes = [...outcomes.slice(sessionRetirements.length), closed];
            if (lease) {
                const [released] = await Promise.allSettled([lease.release()]);
                namespaceOutcomes.push(released);
            }
            const rejected = list => list.filter(outcome => outcome.status === 'rejected').map(outcome => outcome.reason);
            const namespaceFailures = [...new Set([
                ...rejected(namespaceOutcomes),
                ...retirementCandidates.map(obligation => obligation.initializationFailure).filter(Boolean)
            ])];
            const receipts = [...outcomes, ...namespaceOutcomes].filter(outcome => outcome.status === 'fulfilled' && outcome.value)
                .map(outcome => outcome.value);
            const closure = worker ? closed.value : Object.freeze({
                outcome: receipts.some(receipt => receipt.outcome === 'crashed') ? 'crashed' : 'settled',
                failures: Object.freeze([])
            });
            return Object.freeze({
                failures: [...new Set([...rejected(outcomes.slice(0, sessionRetirements.length)), ...namespaceFailures])],
                namespaceFailures, closure
            });
        });
        const namespaceClosure = retirement.then(({ namespaceFailures, closure }) => {
            if (namespaceFailures.length === 1) throw namespaceFailures[0];
            if (namespaceFailures.length) throw new AggregateError(namespaceFailures, '[DeviceIdentityManager] signed-out namespace retirement failed');
            return closure;
        });
        const settled = Promise.allSettled([retirement, namespaceClosure]).then(async ([outcome]) => {
            if (outcome.status === 'rejected') throw outcome.reason;
            const { failures, closure } = outcome.value;
            if (failures.length === 1) throw failures[0];
            if (failures.length) throw new AggregateError(failures, '[DeviceIdentityManager] signed-out retirement failed');
            return Object.freeze({ ...closure, roomRetirement: await roomRetirement });
        });

        for (const [index, obligation] of custody.entries()) {
            if (!priorRetirements[index] && obligation.worker === worker) {
                obligation.retirementSettlement = namespaceClosure;
                this._namespaceCloseObligations.set(obligation.namespace, namespaceClosure);
            }
        }
        return Object.freeze({
            settled,
            requestClose: () => {
                forceRunning();
                for (const obligation of custody) this._retainWorkerClose(obligation.worker);
                return settled;
            }
        });
    }

    _handleSessionSignedOut() {
        this._scopeLease = null;
        this._lastServerProfileReadyDetail = null;
        this._lastServerProfileReadyEventContext = null;
        this._setDiagnostics({
            status: 'signed-out',
            serverProfileId: null,
            userId: null,
            profileStorageId: null,
            localProfileStorage: null,
            deviceId: null,
            activeUserIdentityRoot: null,
            sendReadiness: null,
            trustedDeviceCount: 0,
            pendingLinkRequestCount: 0,
            hasUserRootKey: false,
            lastError: null
        });
        this._setLinkingState({
            ...projectSetup(deriveSetup({})),
            heldElsewhere: false,
            identityFormatReset: false,

            serverProfileId: null,
            userId: null,
            deviceId: null,
            pendingLinkRequest: null,
            pendingLinkRequests: Object.freeze([]),
            trustedDevices: Object.freeze([]),
            pendingDeviceRevocations: Object.freeze([]),
            finishedDeviceRevocations: Object.freeze([]),
            activeUserIdentityRoot: null,
            activeUserIdentityRootFingerprint: null,
            hasUserRootKey: false,
            sendReadiness: null,

            lastDecision: null,
            lastError: null
        });
    }

    getDiagnostics() {
        return Object.freeze({
            ...this._diagnostics,
            setupDisposition: this._linkingState.setupDisposition,
            workerDiagnostics: this._worker && typeof this._worker.getDiagnostics === 'function'
                ? this._worker.getDiagnostics()
                : null
        });
    }

    getDeviceLinkingState() {
        return this._linkingState;
    }

    getReadyScope() {
        return this._scopeResponse(this._requireReadyScope());
    }

    hasInitializedAccountScope() {
        const activeScope = this._activeScope;
        return Boolean(activeScope?.serverProfileId && activeScope?.userId && activeScope?.profileStorageId);
    }

    getRecoveryScope() {
        const activeScope = this._activeScope;
        if (!activeScope?.serverProfileId || !activeScope?.userId || !activeScope?.profileStorageId) {
            throw new Error('[DeviceIdentityManager] initialized account recovery scope is required');
        }
        return Object.freeze({
            serverProfileId: activeScope.serverProfileId,
            userId: activeScope.userId,
            profileStorageId: activeScope.profileStorageId,
            deviceId: activeScope.deviceId,
            trusted: this._diagnostics.status === 'ready',
            protocol: E2EE_PROTOCOL,
            ciphersuite: E2EE_CIPHERSUITE,
            mlsProtocolVersion: E2EE_MLS_PROTOCOL_VERSION
        });
    }

    getWorkerClient() {
        this._requireReadyScope();
        return this._requireWorkerClient();
    }

    _requireWorkerClient() {
        if (this._worker) return this._worker;
        const namespace = JSON.stringify([this._activeScope?.serverProfileId, this._activeScope?.profileStorageId]);
        const obligation = this._namespaceWorkerObligations.get(namespace);
        if (obligation?.workerUnavailableError) throw obligation.workerUnavailableError;
        throw new Error('[DeviceIdentityManager] E2EE worker is not available', {
            cause: this._diagnostics.status === 'failed' ? this._diagnostics.lastError : undefined
        });
    }

    getInitializedWorkerClient() {
        if (!this._activeScope?.serverProfileId || !this._activeScope?.userId || !this._activeScope?.profileStorageId) {
            throw new Error('[DeviceIdentityManager] initialized E2EE scope is required');
        }
        return this._requireWorkerClient();
    }

    getRecoveryWorkerIdentity() {
        this.getRecoveryScope();
        return this._worker;
    }

    getRecoveryWorkerClient() {
        this.getRecoveryScope();
        if (!this._worker) {
            const error = new Error('[DeviceIdentityManager] E2EE worker is not available for recovery');
            error.code = 'E2EE_RECOVERY_WORKER_NOT_PROVISIONED';
            throw error;
        }
        return this._worker;
    }

    async ensureRemediationWorkerReady(turn) {
        if (turn === undefined) return this.runOwnedSetupAction('provision', entry => this.ensureRemediationWorkerReady(entry));
        const context = this._captureTurnContext({ turn });
        if (context.worker) {
            return;
        }
        const activeScope = context.scope;
        if (!activeScope?.serverProfileId || !activeScope?.userId || !activeScope?.profileStorageId) {
            throw new Error('[DeviceIdentityManager] initialized E2EE scope is required to provision a remediation worker');
        }
        if (!['recovery-required', 'pending-link'].includes(this._diagnostics.status)) {
            throw new Error('[DeviceIdentityManager] remediation worker provisioning requires recovery-required or pending-link status');
        }
        return this._provisionRemediationWorkerScope(activeScope, context);
    }

    destroy() {
        this._pendingRevocationResumesStopped = true;
        const retirement = this.retireSignedOutSession();
        this._setupOwner.retired = true;
        this._lastServerProfileReadyDetail = null;
        this._lastServerProfileReadyEventContext = null;
        this.removeGlobalEventListener(SERVER_PROFILE_READY_EVENT, this._onServerProfileReady);
        this.removeGlobalEventListener(DEVICE_LINK_REQUEST_DECIDED_EVENT, this._onLinkRequestDecided);
        this._setDiagnostics({
            status: 'destroyed',
            serverProfileId: null,
            userId: null,
            profileStorageId: null,
            localProfileStorage: null,
            deviceId: null,
            activeUserIdentityRoot: null,
            sendReadiness: null,
            trustedDeviceCount: 0,
            pendingLinkRequestCount: 0,
            hasUserRootKey: false,
            lastError: null
        });
        this._setLinkingState({
            ...projectSetup(deriveSetup({})),
            heldElsewhere: false,
            identityFormatReset: false,

            serverProfileId: null,
            userId: null,
            deviceId: null,
            pendingLinkRequest: null,
            pendingLinkRequests: Object.freeze([]),
            trustedDevices: Object.freeze([]),
            pendingDeviceRevocations: Object.freeze([]),
            finishedDeviceRevocations: Object.freeze([]),
            activeUserIdentityRoot: null,
            activeUserIdentityRootFingerprint: null,
            hasUserRootKey: false,
            sendReadiness: null,

            lastDecision: null,
            lastError: null
        });
        return retirement.settled;
    }
}

function isUnreadableSealedStorageKeyError(error) {
    return error?.code === 'E2EE_SEALED_STORAGE_KEY_UNREADABLE';
}

function userRootFromCredential(credential) {
    assertPlainObject(credential, 'replacement credential');
    if (!Number.isSafeInteger(credential.userIdentityGeneration) || credential.userIdentityGeneration < 1) {
        throw new Error('[DeviceIdentityManager] replacement credential userIdentityGeneration must be a positive integer');
    }
    return Object.freeze({
        rootPublicKey: validateBase64Url(credential.userIdentityPublicKey, 'credential.userIdentityPublicKey'),
        rootGeneration: credential.userIdentityGeneration
    });
}

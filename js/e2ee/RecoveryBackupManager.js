import { validatedRateLimitWait } from '../client-v2/shared/preconditionErrorCodes.js';
import { ACTIVE_USER_IDENTITY_ROOT_FIELDS, identitySetupRefusal } from './deviceIdentity/wireContracts.js';
import { RecoveryAttemptJournal, projectHistoryRestore } from './recoveryAttemptJournal.js';
import { base64UrlDecode, sha256Base64Url } from './mlsGroup/encoding.js';
import { RecoveryHistoryBackup } from './RecoveryHistoryBackup.js';
import { readRecoveryBackupInputs } from './recoveryBackupContents.js';
import { isOwnedWorkerPoolCancellation } from './E2eeMlsWorkerPool.js';
import {
    BASE_CONTRACT_FIELDS,
    DEVICE_IDENTITY_READY_EVENT,
    DEVICE_LINKING_STATE_CHANGED_EVENT,
    E2EE_CIPHERSUITE,
    E2EE_STALE_RECOVERY_OPERATION_CODE,
    E2EE_MLS_PROTOCOL_VERSION,
    E2EE_PROTOCOL,
    E2EE_RECOVERY_PAYLOAD_VERSION,
    E2EE_RECOVERY_PROTOCOL,
    RECOVERY_REGISTRATION_MISMATCH_CODE,
    RECOVERY_BACKUP_FIELDS,
    RECOVERY_BACKUP_IDLE_FLUSH_MS,
    RECOVERY_BACKUP_MAX_DELAY_MS,
    RECOVERY_BACKUP_UPLOAD_SIGNATURE_FIELDS,
    RECOVERY_INITIAL_BACKUP_REASON,
    RECOVERY_STATE_CHANGED_EVENT,
    SOURCE,
    assertExactObject,
    assertPlainObject,
    countRecoveryContentItems,
    createBackupNonce,
    encodeBase64UrlJson,
    normalizeBackup,
    normalizeConsentRequirement,
    normalizeMetadata,
    normalizeProviderAssertion,
    normalizeProviderCheck,
    normalizeRecord,
    normalizeResponseData,
    normalizeRestoreResult,
    normalizeThresholdRecoveryApproval,
    normalizeThresholdRecoveryRequest,
    recoveryBackupMismatch,
    requireArray,
    requireFunction,
    requirePlainObject,
    requireSafeInteger,
    requireString,
    validateBase64Url,
    validateBoundedBase64Url
} from './recoveryContracts.js';
import {
    RECOVERY_BACKUP_NONCE_BYTES,
    RECOVERY_ED25519_SIGNATURE_BYTES,
    RECOVERY_MAX_BACKUP_CIPHERTEXT_BYTES,
    RECOVERY_SHA256_BYTES
} from '../../shared/e2eeRecoveryBinaryContract.mjs';

const RECOVERY_UPLOAD_REFUSAL_CODES = Object.freeze(['E2EE_RECOVERY_UPLOAD_CONFLICT', 'E2EE_RECOVERY_RECORD_UNAVAILABLE']);
const RECOVERY_FINISH_REFUSAL_CODES = Object.freeze(['recovery_registration_expired', 'E2EE_RECOVERY_KEY_REPLACEMENT_ABANDONED', 'E2EE_RECOVERY_KEY_REPLACEMENT_UNAVAILABLE']);

async function rethrowAfterPendingRecoveryKeyAbort(worker, payload, primaryError, operation) {
    try {
        await worker.abortPendingRecoveryKey(payload);
    } catch (abortError) {
        const aggregate = new AggregateError(
            [primaryError, abortError],
            `[RecoveryBackupManager] ${operation} failed and aborting the pending recovery key also failed`
        );
        aggregate.code = primaryError?.code || 'recovery_finish_failed';
        throw aggregate;
    }
    throw primaryError;
}

function recoveryFailure(error) {
    return Object.freeze({
        message: error instanceof Error ? error.message : 'Recovery backup operation failed',
        code: typeof error?.code === 'string' ? error.code : 'recovery_backup_error'
    });
}

export class RecoveryBackupManager {
    constructor(dependencies = {}) {
        this.source = SOURCE;
        this.logger = dependencies.logger || console;
        this.socketGateway = dependencies.socketGateway;
        this.getDeviceIdentityManager = requireFunction(
            dependencies.getDeviceIdentityManager,
            'getDeviceIdentityManager'
        );
        this.addGlobalEventListener = requireFunction(dependencies.addGlobalEventListener, 'addGlobalEventListener');
        this.removeGlobalEventListener = requireFunction(
            dependencies.removeGlobalEventListener,
            'removeGlobalEventListener'
        );
        this.createCustomEvent = requireFunction(dependencies.createCustomEvent, 'createCustomEvent');
        this.dispatchGlobalEvent = requireFunction(dependencies.dispatchGlobalEvent, 'dispatchGlobalEvent');
        this.getRecoveryBackupContents = requireFunction(
            dependencies.getRecoveryBackupContents,
            'getRecoveryBackupContents'
        );
        this.getConversationCryptoManager = requireFunction(dependencies.getConversationCryptoManager, 'getConversationCryptoManager');
        this._journal = new RecoveryAttemptJournal(this);
        this._history = new RecoveryHistoryBackup(this);
        this._metadataRefresh = null;
        this._metadata = null;
        this._lastError = null;
        this._attemptFailure = null;
        this._idleFlushTimer = null;
        this._maxFlushTimer = null;
        this._lastEventDrivenBackupAt = null;
        this._staleCoverageReason = null;
        this._activeRecoveryKey = null;
        this._recoveryOwner = null;
        this._linkingBackupInputs = null;
        this._destroyed = false;
        this._onDeviceIdentityReady = () => {
            if (this._destroyed || !this.getDeviceIdentityManager().hasInitializedAccountScope()) {
                return;
            }
            const owner = this._captureRecoveryLease();
            this._runHistoryRestore(owner, this._recoveryScope().deviceId, () => this.refreshMetadata().then(() => {
                this._assertRecoveryLease(owner, 'identity ready');
                return this.resumeRecoveryAttempt();
            }).then(() => {
                this._assertRecoveryLease(owner, 'identity ready history');
                return this._history.admit(owner);
            })).catch((error) => {
                this._setError(error, owner);
            });
        };
        this._onDeviceLinkingStateChanged = () => {
            if (this._destroyed || !this.getDeviceIdentityManager().hasInitializedAccountScope()) {
                return;
            }
            const owner = this._captureRecoveryLease();
            if (this._linkingChangedBackupInputs(owner)) this.markRecoveryBackupDirty(DEVICE_LINKING_STATE_CHANGED_EVENT);
            this.refreshMetadata().then(() => {
                this._assertRecoveryLease(owner, 'identity ready');
                return this.resumeRecoveryAttempt();
            }).catch((error) => {
                this._setError(error, owner);
            });
        };
    }

    setupEventHandlers() {
        this.addGlobalEventListener(DEVICE_IDENTITY_READY_EVENT, this._onDeviceIdentityReady);
        this.addGlobalEventListener(DEVICE_LINKING_STATE_CHANGED_EVENT, this._onDeviceLinkingStateChanged);
    }

    destroy() {
        const identity = this.getDeviceIdentityManager();
        const target = this._isRecoveryLeaseCurrent(this._recoveryOwner) ? this._recoveryOwner : null;
        this._destroyed = true;
        this._recoveryOwner = null;
        this._linkingBackupInputs = null;
        this._activeRecoveryKey = null;
        this._history.retire();
        const retirement = this._journal.retire();
        this.removeGlobalEventListener(DEVICE_IDENTITY_READY_EVENT, this._onDeviceIdentityReady);
        this.removeGlobalEventListener(DEVICE_LINKING_STATE_CHANGED_EVENT, this._onDeviceLinkingStateChanged);
        this._clearEventDrivenBackupTimers();
        return retirement.then(async () => {
            if (target?.worker === null || target === null || identity.getRecoveryWorkerIdentity() !== target.worker) return { status: 'no-worker' };
            try {
                return await target.worker.destroyRecoveryKey({ serverProfileId: target.serverProfileId, userId: target.userId, reason: 'manager-destroy' });
            } catch (error) {
                if (isOwnedWorkerPoolCancellation(target.worker, error)) return { status: 'worker-closed' };
                throw error;
            }
        });
    }

    // sign-out teardown. The worker recovery key is already destroyed
    // by DeviceIdentityManager's sign-out worker close, so no worker call here.
    clearSessionState() {
        this._recoveryOwner = null;
        this._linkingBackupInputs = null;
        this._history.retire();
        const retirement = this._journal.retire();
        this._journal.record = null;
        this._activeRecoveryKey = null;
        this._clearEventDrivenBackupTimers();
        this._metadataRefresh = null;
        this._metadata = null;
        this._lastEventDrivenBackupAt = null;
        this._staleCoverageReason = null;
        this._lastError = null;
        this._attemptFailure = null;
        this._emitStateChanged();
        return retirement;
    }

    getState() {
        const attempt = this._journal.record;
        return Object.freeze({ metadata: this._metadata, activity: this._journal.getActivity(),
            custodyUnavailable: attempt?.status === 'custody-unavailable' ? attempt : null,
            attempt: attempt === null || attempt.status === 'custody-unavailable' ? null : { state: attempt.state, revision: attempt.revision, ackedRevision: attempt.ackedRevision, canResumeRegistration: attempt.state === 'key-shown' && attempt.registration !== null, failure: this._attemptFailure },
            dirtyReasons: attempt && attempt.revision > attempt.ackedRevision ? ['content-changed'] : [],
            dirtySince: null, lastEventDrivenBackupAt: this._lastEventDrivenBackupAt,
            historyRestore: projectHistoryRestore(attempt === null || attempt.status === 'custody-unavailable' ? null : attempt.restore, this._history.restoreStatus()),
            staleCoverageReason: this._staleCoverageReason, lastError: this._lastError, historyCoverage: this._history.snapshot(),
            pendingRegistration: attempt && ['pending-finish', 'unknown'].includes(attempt.state)
                ? { status: attempt.state } : null });
    }

    getSnapshot() {
        return this.getState();
    }

    async refreshMetadata() {
        const refresh = {};
        this._metadataRefresh = refresh;
        const owner = this._captureRecoveryLease();
        const scope = this._recoveryScope();
        const data = await this._request('e2eeGetRecoveryMetadata', this._baseContract(scope), 'e2eeRecoveryMetadata');
        this._assertRecoveryLease(owner, 'metadata response');
        const metadata = normalizeMetadata(data, scope.serverProfileId);
        const identity = this.getDeviceIdentityManager();
        if (typeof identity.refreshLocalRootKeyStatus === 'function') {
            await identity.refreshLocalRootKeyStatus();
            this._assertRecoveryLease(owner, 'metadata root status');
        }
        if (owner.worker !== null) {
            await this._journal.read(owner, { allowUnavailable: true });
            this._assertRecoveryLease(owner, 'metadata journal');
        }
        if (this._metadataRefresh !== refresh) return metadata;
        this._metadata = metadata;
        this._lastError = null;
        this._emitStateChanged();
        if (metadata.policy.defaultMode === 'disabled' && owner.worker !== null) {
            await this._journal.transition(owner, 'dispose-custody');
            this._assertRecoveryLease(owner, 'metadata custody disposed');
        }
        return metadata;
    }

    _retainActiveRecoveryKey(owner, activated, recordId) {
        this._assertRecoveryLease(owner, 'recovery key adoption');
        this._metadataRefresh = null;
        this._activeRecoveryKey = Object.freeze({
            owner,
            recoveryKeyHandle: requireString(activated.recoveryKeyHandle, 'recoveryKeyHandle'),
            recordId: requireString(recordId, 'recordId')
        });
    }

    async startRecoveryRegistration(options) {
        assertPlainObject(options, 'startRecoveryRegistration options');
        const owner = this._captureRecoveryLease();
        return await this._journal.enqueue(owner, async () => {
            const scope = this._readyScope();
            const recoverySecret = requireString(options.recoverySecret, 'recoverySecret');
            const secretKind = requireString(options.secretKind, 'secretKind');
            await this._assertRecoverySecretPolicy(secretKind, recoverySecret);
            this._assertRecoveryLease(owner, 'registration policy');
            const attempt = await this._journal.read(owner);
            this._assertRecoveryLease(owner, 'registration journal');
            if (attempt.registration !== null && !['usable', 'key-shown'].includes(attempt.state)) {
                throw new Error('Finish the existing recovery attempt first');
            }
            const clientStart = await owner.worker.startOpaqueRecoveryRegistration({ recoverySecret });
            this._assertRecoveryLease(owner, 'registration start worker');
            const data = await this._request('e2eeStartRecoveryRegistration', {
                ...this._baseContract(scope), recoveryMode: requireString(options.recoveryMode, 'recoveryMode'),
                providerId: options.providerId === null ? null : requireString(options.providerId, 'providerId'),
                providerTrust: requireString(options.providerTrust, 'providerTrust'), secretKind,
                failurePolicy: requireString(options.failurePolicy, 'failurePolicy'),
                authGate: requireString(options.authGate, 'authGate'), identityKeyMode: requireString(options.identityKeyMode, 'identityKeyMode'),
                rotationAccessBehavior: requireString(options.rotationAccessBehavior, 'rotationAccessBehavior'),
                backupQuotaBytes: requireSafeInteger(options.backupQuotaBytes, 'backupQuotaBytes', 1),
                registrationRequest: validateBase64Url(clientStart.registrationRequest, 'registrationRequest'),
                opaqueCredentialIdentifier: validateBase64Url(options.opaqueCredentialIdentifier, 'opaqueCredentialIdentifier'),
                setupDeviceId: scope.deviceId
            }, 'e2eeRecoveryRegistrationStarted');
            this._assertRecoveryLease(owner, 'registration start response');
            const result = { clientRegistrationState: clientStart.clientRegistrationState,
                registrationSessionId: requireString(data.registrationSessionId, 'registrationSessionId'),
                registrationResponse: validateBase64Url(data.registrationResponse, 'registrationResponse'),
                opaqueServerPublicKey: validateBase64Url(data.opaqueServerPublicKey, 'opaqueServerPublicKey'),
                opaqueCredentialIdentifier: validateBase64Url(data.opaqueCredentialIdentifier, 'opaqueCredentialIdentifier') };
            if (result.opaqueCredentialIdentifier !== options.opaqueCredentialIdentifier) throw new Error('Recovery credential identifier mismatch');
            await this._journal.transition(owner, 'start', result);
            this._assertRecoveryLease(owner, 'registration start persisted');
            return result;
        });
    }

    async finishRecoveryRegistration(options) {
        const owner = this._captureRecoveryLease();
        return await this._journal.enqueue(owner, async () => {
            let attempt = await this._journal.read(owner);
            this._assertRecoveryLease(owner, 'registration finish journal');
            const start = attempt.registration?.start;
            if (!start || start.registrationSessionId !== options.registrationSessionId
                || start.clientRegistrationState !== options.clientRegistrationState
                || start.registrationResponse !== options.registrationResponse) throw new Error('Recovery registration context mismatch');
            if (attempt.registration.request === null) {
                const clientFinish = await owner.worker.finishOpaqueRecoveryRegistration({ serverProfileId: owner.serverProfileId,
                    userId: owner.userId, recoverySecret: requireString(options.recoverySecret, 'recoverySecret'),
                    clientRegistrationState: start.clientRegistrationState, registrationResponse: start.registrationResponse });
                this._assertRecoveryLease(owner, 'registration finish worker');
                attempt = await this._journal.transition(owner, 'pending-finish', {
                    pendingRecoveryKeyHandle: clientFinish.pendingRecoveryKeyHandle,
                    request: { ...this._baseContract(owner), registrationSessionId: start.registrationSessionId,
                        registrationUpload: validateBase64Url(clientFinish.registrationUpload, 'registrationUpload') } });
                this._assertRecoveryLease(owner, 'registration finish persisted');
            }
            return await this._submitRecoveryFinish(owner, attempt);
        });
    }

    async _submitRecoveryFinish(owner, attempt) {
        this._attemptFailure = null;
        const pending = attempt.registration;
        if (!pending?.request) throw new Error('Recovery Finish has no durable request');
        let data;
        try {
            data = await this._request('e2eeFinishRecoveryRegistration', pending.request, 'e2eeRecoveryRegistrationFinished');
            this._assertRecoveryLease(owner, 'registration finish response');
        } catch (error) {
            this._assertRecoveryLease(owner, 'registration finish unknown', error);
            this._attemptFailure = recoveryFailure(error);
            await this._journal.transition(owner, RECOVERY_FINISH_REFUSAL_CODES.includes(error?.code) ? 'registration-refused' : 'unknown');
            this._assertRecoveryLease(owner, 'registration unknown persisted', error);
            throw error;
        }
        if (data.serverProfileId !== owner.serverProfileId) throw new Error('Recovery receipt scope mismatch');
        const record = normalizeRecord(data.record);
        if (record.opaqueCredentialIdentifier !== pending.start.opaqueCredentialIdentifier) throw new Error('Recovery receipt credential mismatch');
        const adopted = await this._journal.transition(owner, 'custody', record);
        this._assertRecoveryLease(owner, 'registration custody persisted');
        const status = await owner.worker.hasRecoveryKey({ serverProfileId: owner.serverProfileId, userId: owner.userId, recordId: record.recordId });
        this._assertRecoveryLease(owner, 'registration custody reopened');
        if (!status.available) throw new Error('Recovery custody is missing');
        this._retainActiveRecoveryKey(owner, status, record.recordId);
        return { record, recoveryKeyHandle: status.recoveryKeyHandle, exportKeyLength: adopted.registration.exportKeyLength };
    }

    async resumeRecoveryAttempt() {
        const owner = this._captureRecoveryLease();
        if (owner.worker === null) return null;
        return await this._journal.enqueue(owner, async () => {
            let attempt = await this._journal.read(owner);
            this._assertRecoveryLease(owner, 'resume journal');
            if (['pending-finish', 'unknown'].includes(attempt.state)) {
                await this._submitRecoveryFinish(owner, attempt);
                this._assertRecoveryLease(owner, 'resume finish');
                attempt = this._journal.record;
            }
            return await this._runEventDrivenRecoveryBackupFlush(null, owner, attempt);
        });
    }

    async unlockRecoveryBackup(options) {
        const outcome = await this._ensureRecoveryWorkerReady();
        const stopped = this._recoveryProvisioningStopped(outcome);
        if (stopped) return stopped;
        const owner = this._captureRecoveryLease();
        const start = await this.startRecoveryLogin(options);
        if (['superseded', 'setup-required'].includes(start.status)) return start;
        this._assertRecoveryLease(owner, 'unlock start');
        const result = await this.finishRecoveryLogin({ ...start, recoverySecret: options.recoverySecret });
        if (['superseded', 'setup-required'].includes(result.status)) return result;
        this._assertRecoveryLease(owner, 'unlock finish');
        const metadata = await this.refreshMetadata();
        this._assertRecoveryLease(owner, 'unlock metadata');
        if (metadata.latestBackup?.recordId !== result.recordId) {
            const record = metadata.records.find(record => record.recordId === result.recordId && record.state === 'active');
            if (!record) throw new Error('The unlocked recovery record cannot accept a backup');
            await this.uploadInitialRecoveryBackup({ record, recoveryKeyHandle: result.recoveryKeyHandle });
            this._assertRecoveryLease(owner, 'unlock first backup');
        } else if (this._recoveryScope().trusted === true) {
            this._history.backupAcknowledged(owner, result.recordId)?.then(() => {
                this._assertRecoveryLease(owner, 'unlock history settled');
                this.logger.client.debug('[RecoveryBackupManager] unlock-triggered history pass settled');
            }).catch(error => this._setError(error, owner));
        }
        return result;
    }

    async startRecoveryLogin(options) {
        assertPlainObject(options, 'startRecoveryLogin options');
        const outcome = await this._ensureRecoveryWorkerReady();
        const stopped = this._recoveryProvisioningStopped(outcome);
        if (stopped) return stopped;
        const scope = this._recoveryScope();
        const worker = this._recoveryWorkerClient();
        const owner = this._captureRecoveryLease();
        const clientStart = await worker.startOpaqueRecoveryLogin({
            recoverySecret: requireString(options.recoverySecret, 'recoverySecret')
        });
        this._assertRecoveryLease(owner, 'login worker start');
        const data = await this._request('e2eeStartRecoveryLogin', {
            ...this._baseContract(scope),
            recordId: requireString(options.recordId, 'recordId'),
            credentialRequest: validateBase64Url(clientStart.credentialRequest, 'credentialRequest')
        }, 'e2eeRecoveryLoginStarted');
        this._assertRecoveryLease(owner, 'login start response');
        return Object.freeze({
            recordId: requireString(data.recordId, 'recordId'),
            loginSessionId: requireString(data.loginSessionId, 'loginSessionId'),
            clientLoginState: validateBase64Url(clientStart.clientLoginState, 'clientLoginState'),
            credentialResponse: validateBase64Url(data.credentialResponse, 'credentialResponse')
        });
    }

    async finishRecoveryLogin(options) {
        assertPlainObject(options, 'finishRecoveryLogin options');
        const outcome = await this._ensureRecoveryWorkerReady();
        const stopped = this._recoveryProvisioningStopped(outcome);
        if (stopped) return stopped;
        const scope = this._recoveryScope();
        const worker = this._recoveryWorkerClient();
        const owner = this._captureRecoveryLease();
        const clientFinish = await worker.finishOpaqueRecoveryLogin({
            serverProfileId: scope.serverProfileId,
            userId: scope.userId,
            recoverySecret: requireString(options.recoverySecret, 'recoverySecret'),
            clientLoginState: validateBase64Url(options.clientLoginState, 'clientLoginState'),
            credentialResponse: validateBase64Url(options.credentialResponse, 'credentialResponse')
        });
        this._assertRecoveryLease(owner, 'login worker finish');
        const pendingRecoveryKeyHandle = requireString(
            clientFinish.pendingRecoveryKeyHandle,
            'pendingRecoveryKeyHandle'
        );
        let responseServerProfileId;
        let recordId;
        let loginSessionId;
        let recoveryLoginToken;
        try {
            const data = await this._request('e2eeFinishRecoveryLogin', {
                ...this._baseContract(scope),
                loginSessionId: requireString(options.loginSessionId, 'loginSessionId'),
                credentialFinalization: validateBase64Url(
                    clientFinish.credentialFinalization,
                    'credentialFinalization'
                )
            }, 'e2eeRecoveryLoginFinished');
            this._assertRecoveryLease(owner, 'login finish response');
            if (data.accepted !== true) {
                throw new Error('[RecoveryBackupManager] recovery login was not accepted');
            }
            responseServerProfileId = requireString(data.serverProfileId, 'serverProfileId');
            if (responseServerProfileId !== scope.serverProfileId) {
                throw new Error('[RecoveryBackupManager] recovery login response profile mismatch');
            }
            recordId = requireString(data.recordId, 'recordId');
            loginSessionId = requireString(data.loginSessionId, 'loginSessionId');
            // the single-use authorization for this recovery ceremony.
            recoveryLoginToken = requireString(data.recoveryLoginToken, 'recoveryLoginToken');
        } catch (error) {
            await rethrowAfterPendingRecoveryKeyAbort(worker, {
                pendingRecoveryKeyHandle,
                serverProfileId: scope.serverProfileId,
                userId: scope.userId
            }, error, 'recovery login finish');
        }
        const activated = await worker.activateRecoveryKey({
            pendingRecoveryKeyHandle,
            serverProfileId: responseServerProfileId,
            userId: scope.userId,
            recordId
        });
        this._assertRecoveryLease(owner, 'login custody activated');
        this._retainActiveRecoveryKey(owner, activated, recordId);
        return Object.freeze({
            recordId,
            loginSessionId,
            recoveryLoginToken,
            recoveryKeyHandle: requireString(activated.recoveryKeyHandle, 'recoveryKeyHandle'),
            exportKeyLength: requireSafeInteger(clientFinish.exportKeyLength, 'exportKeyLength', 1)
        });
    }

    async uploadRecoveryBackup(options) {
        const owner = this._captureRecoveryLease();
        return await this._journal.enqueue(owner, () => this._prepareRecoveryBackupUpload(options));
    }

    async _prepareRecoveryBackupUpload(options) {
        assertPlainObject(options, 'uploadRecoveryBackup options');
        const owner = this._captureRecoveryLease();
        const scope = this._readyScope();
        const worker = owner.worker;
        const attempt = await this._journal.read(owner);
        this._assertRecoveryLease(owner, 'upload journal');
        if (attempt.pendingUpload !== null) {
            const backup = await this._submitRecoveryUpload(owner, attempt.pendingUpload);
            this._assertRecoveryLease(owner, 'replayed backup complete');
            if (this._journal.record.revision > this._journal.record.ackedRevision) this._scheduleEventDrivenBackupFlush();
            return backup;
        }
        const revision = options.revision ?? attempt.revision;
        const backupMetadata = {
            recoveryProtocol: E2EE_RECOVERY_PROTOCOL,
            serverProfileId: scope.serverProfileId,
            recordId: requireString(options.recordId, 'recordId'),
            recoveryGeneration: requireSafeInteger(options.recoveryGeneration, 'recoveryGeneration', 1),
            recoveryMode: requireString(options.recoveryMode, 'recoveryMode'),
            backupNonce: options.backupNonce
                ? validateBoundedBase64Url(options.backupNonce, 'backupNonce', {
                    minBytes: RECOVERY_BACKUP_NONCE_BYTES,
                    maxBytes: RECOVERY_BACKUP_NONCE_BYTES
                })
                : createBackupNonce()
        };
        const backupPlaintext = {
            payloadVersion: E2EE_RECOVERY_PAYLOAD_VERSION,
            serverProfileId: scope.serverProfileId,
            userId: scope.userId,
            recoveryGeneration: backupMetadata.recoveryGeneration,
            sourceDeviceId: scope.deviceId,
            createdAt: new Date().toISOString(),
            contents: requirePlainObject(options.contents, 'contents')
        };
        const encrypted = await worker.encryptRecoveryBackup({
            serverProfileId: scope.serverProfileId,
            userId: scope.userId,
            backupPlaintext,
            backupMetadata,
            recoveryKeyHandle: requireString(options.recoveryKeyHandle, 'recoveryKeyHandle')
        });
        this._assertRecoveryLease(owner, 'upload encrypted');
        const uploadSignaturePayload = {
            recoveryProtocol: E2EE_RECOVERY_PROTOCOL,
            serverProfileId: scope.serverProfileId,
            userId: scope.userId,
            recordId: backupMetadata.recordId,
            recoveryGeneration: backupMetadata.recoveryGeneration,
            recoveryMode: backupMetadata.recoveryMode,
            backupNonce: backupMetadata.backupNonce,
            ciphertextSha256: validateBoundedBase64Url(encrypted.ciphertextSha256, 'ciphertextSha256', {
                minBytes: RECOVERY_SHA256_BYTES,
                maxBytes: RECOVERY_SHA256_BYTES
            }),
            aadSha256: validateBoundedBase64Url(encrypted.aadSha256, 'aadSha256', {
                minBytes: RECOVERY_SHA256_BYTES,
                maxBytes: RECOVERY_SHA256_BYTES
            })
        };
        assertExactObject(
            uploadSignaturePayload,
            RECOVERY_BACKUP_UPLOAD_SIGNATURE_FIELDS,
            'recovery backup upload signature payload'
        );
        const signed = await worker.signDevicePayload({
            deviceId: scope.deviceId,
            payload: encodeBase64UrlJson(uploadSignaturePayload)
        });
        this._assertRecoveryLease(owner, 'upload signed');
        const request = {
            ...this._baseContract(scope),
            recordId: backupMetadata.recordId,
            recoveryGeneration: backupMetadata.recoveryGeneration,
            recoveryMode: backupMetadata.recoveryMode,
            backupCiphertext: validateBoundedBase64Url(encrypted.backupCiphertext, 'backupCiphertext', {
                minBytes: 1,
                maxBytes: RECOVERY_MAX_BACKUP_CIPHERTEXT_BYTES
            }),
            ciphertextSha256: encrypted.ciphertextSha256,
            backupNonce: backupMetadata.backupNonce,
            aadSha256: encrypted.aadSha256,
            signedByDeviceId: scope.deviceId,
            backupSignature: validateBoundedBase64Url(signed.signature, 'backupSignature', {
                minBytes: RECOVERY_ED25519_SIGNATURE_BYTES,
                maxBytes: RECOVERY_ED25519_SIGNATURE_BYTES
            })
        };
        const prepared = await this._journal.transition(owner, 'uploading', { request, revision });
        this._assertRecoveryLease(owner, 'upload persisted');
        return await this._submitRecoveryUpload(owner, prepared.pendingUpload);
    }

    async _submitRecoveryUpload(owner, pending) {
        this._attemptFailure = null;
        let data;
        try {
            data = await this._request('e2eeUploadRecoveryBackup', pending.request, 'e2eeRecoveryBackupUploaded');
        } catch (error) {
            if (!RECOVERY_UPLOAD_REFUSAL_CODES.includes(error?.code)) {
                if (this._isRecoveryLeaseCurrent(owner)) {
                    this._attemptFailure = recoveryFailure(error);
                    this._emitStateChanged();
                }
                throw error;
            }
            this._assertRecoveryLease(owner, 'upload refusal', error);
            await this._journal.transition(owner, 'upload-refused', {
                recordId: pending.request.recordId, recoveryGeneration: pending.request.recoveryGeneration });
            this._assertRecoveryLease(owner, 'upload refusal persisted', error);
            await this.refreshMetadata();
            this._assertRecoveryLease(owner, 'upload refusal metadata', error);
            return null;
        }
        this._assertRecoveryLease(owner, 'upload response');
        const backup = normalizeBackup(data.backup);
        await this._journal.transition(owner, 'usable', backup);
        this._assertRecoveryLease(owner, 'upload acknowledged');
        this._lastEventDrivenBackupAt = backup.createdAt;
        this._staleCoverageReason = null;
        await this.refreshMetadata();
        this._assertRecoveryLease(owner, 'upload metadata');
        this._history.backupAcknowledged(owner, backup.recordId)?.catch(error => this._setError(error, owner));
        return backup;
    }

    async uploadInitialRecoveryBackup(options) {
        const owner = this._captureRecoveryLease();
        return await this._journal.enqueue(owner, async () => {
            const attempt = await this._journal.read(owner);
            this._assertRecoveryLease(owner, 'initial backup journal');
            const flushed = await this._runEventDrivenRecoveryBackupFlush(options, owner, attempt);
            this._assertRecoveryLease(owner, 'initial backup completed');
            const backup = flushed ?? (this._metadata?.latestBackup?.recordId === options.record.recordId ? this._metadata.latestBackup : null);
            if (!backup || backup.recordId !== options.record.recordId || backup.serverProfileId !== owner.serverProfileId
                || backup.recoveryMode !== options.record.recoveryMode) throw new Error('Initial recovery backup did not cover its record');
            const key = await owner.worker.hasRecoveryKey({ serverProfileId: owner.serverProfileId, userId: owner.userId, recordId: backup.recordId });
            this._assertRecoveryLease(owner, 'initial backup key');
            if (!key.available || key.recoveryKeyHandle !== options.recoveryKeyHandle) throw new Error('Initial recovery key does not match its record');
            this._history.backupAcknowledged(owner, backup.recordId)?.catch(error => this._setError(error, owner));
            return backup;
        });
    }

    _linkingChangedBackupInputs(owner) {
        if (owner.worker === null) return false;
        const { sourceDeviceId, activeUserIdentityRoot } = readRecoveryBackupInputs(this.getDeviceIdentityManager());
        const inputs = JSON.stringify([sourceDeviceId, activeUserIdentityRoot === null ? null
            : ACTIVE_USER_IDENTITY_ROOT_FIELDS.map(field => activeUserIdentityRoot[field])]);
        if (this._linkingBackupInputs?.owner === owner && this._linkingBackupInputs.inputs === inputs) return false;
        this._linkingBackupInputs = Object.freeze({ owner, inputs });
        return true;
    }

    markRecoveryBackupDirty(reason) {
        requireString(reason, 'dirtyReason');
        if (this._destroyed || !this.getDeviceIdentityManager().hasInitializedAccountScope()) {
            return;
        }
        const owner = this._captureRecoveryLease();
        if (owner.worker === null) return;
        const linkingInputs = reason === DEVICE_LINKING_STATE_CHANGED_EVENT ? this._linkingBackupInputs : null;
        const change = this._journal.transition(owner, 'dirty');
        this._journal.operations.add(change);
        change.then(() => {
            this._journal.operations.delete(change);
            if (this._isRecoveryLeaseCurrent(owner)) this._scheduleEventDrivenBackupFlush();
        }, error => {
            this._journal.operations.delete(change);
            if (linkingInputs !== null && this._linkingBackupInputs === linkingInputs) this._linkingBackupInputs = null;
            this._setError(error, owner);
        });
    }

    _scheduleEventDrivenBackupFlush() {
        const owner = this._captureRecoveryLease();
        const flush = () => {
            if (this._isRecoveryLeaseCurrent(owner)) this._flushEventDrivenRecoveryBackup().catch(error => this._setError(error, owner));
        };
        clearTimeout(this._idleFlushTimer);
        this._idleFlushTimer = setTimeout(flush, RECOVERY_BACKUP_IDLE_FLUSH_MS);
        if (this._maxFlushTimer === null) this._maxFlushTimer = setTimeout(flush, RECOVERY_BACKUP_MAX_DELAY_MS);
    }

    _clearEventDrivenBackupTimers() {
        clearTimeout(this._idleFlushTimer);
        clearTimeout(this._maxFlushTimer);
        this._idleFlushTimer = null;
        this._maxFlushTimer = null;
    }

    async _flushEventDrivenRecoveryBackup() {
        this._clearEventDrivenBackupTimers();
        const owner = this._captureRecoveryLease();
        const backup = await this.resumeRecoveryAttempt();
        this._assertRecoveryLease(owner, 'history flush');
        await this._history.reconcileDirty(owner);
        return backup;
    }

    async _runEventDrivenRecoveryBackupFlush(initial, owner, attempt) {
        if (attempt.pendingUpload !== null) {
            const backup = await this._submitRecoveryUpload(owner, attempt.pendingUpload);
            this._assertRecoveryLease(owner, 'replayed backup complete');
            if (this._journal.record.revision > this._journal.record.ackedRevision) this._scheduleEventDrivenBackupFlush();
            return backup;
        }
        if (!initial && attempt.revision <= attempt.ackedRevision && attempt.state !== 'custody') return null;
        const metadata = await this.refreshMetadata();
        this._assertRecoveryLease(owner, 'backup metadata');
        if (metadata.policy.defaultMode === 'disabled') return null;
        const recordId = initial?.record.recordId ?? attempt.registration?.record?.recordId;
        const record = metadata.records.find(candidate => candidate.state === 'active' && (!recordId || candidate.recordId === recordId));
        if (!record) return null;
        const keyStatus = await owner.worker.hasRecoveryKey({ serverProfileId: owner.serverProfileId, userId: owner.userId, recordId: record.recordId });
        this._assertRecoveryLease(owner, 'backup custody');
        if (!keyStatus.available) {
            this._staleCoverageReason = 'recovery-key-not-on-device';
            this._emitStateChanged();
            return null;
        }
        const latestBackup = metadata.latestBackup?.recordId === record.recordId ? metadata.latestBackup : null;
        if (initial && latestBackup && attempt.revision <= attempt.ackedRevision) return latestBackup;
        const contents = await this.getRecoveryBackupContents({ serverProfileId: owner.serverProfileId, recordId: record.recordId,
            dirtyReasons: [RECOVERY_INITIAL_BACKUP_REASON] });
        this._assertRecoveryLease(owner, 'backup contents');
        if (!initial && this._recoveryScope().trusted !== true) return null;
        const backup = await this._prepareRecoveryBackupUpload({ revision: attempt.revision, recordId: record.recordId, recoveryMode: record.recoveryMode,
            recoveryKeyHandle: keyStatus.recoveryKeyHandle, recoveryGeneration: latestBackup ? latestBackup.recoveryGeneration + 1 : 1, contents });
        this._assertRecoveryLease(owner, 'backup complete');
        if (this._journal.record.revision > this._journal.record.ackedRevision) this._scheduleEventDrivenBackupFlush();
        return backup;
    }

    async fetchRecoveryBackup(options) {
        assertPlainObject(options, 'fetchRecoveryBackup options');
        const scope = this._recoveryScope();
        const owner = this._captureRecoveryLease();
        const { record, latestBackup } = options;
        if (!latestBackup || latestBackup.retentionState !== 'latest'
            || latestBackup.recordId !== record.recordId || latestBackup.recoveryMode !== record.recoveryMode
            || latestBackup.serverProfileId !== scope.serverProfileId || record.serverProfileId !== scope.serverProfileId) {
            throw recoveryBackupMismatch();
        }
        const data = await this._request('e2eeFetchRecoveryBackup', {
            ...this._baseContract(scope),
            recordId: record.recordId,
            recoveryLoginToken: requireString(options.recoveryLoginToken, 'recoveryLoginToken')
        }, 'e2eeRecoveryBackupFetched');
        if (data.serverProfileId !== scope.serverProfileId || RECOVERY_BACKUP_FIELDS.some(field => data.backup?.[field] !== latestBackup[field])) {
            throw recoveryBackupMismatch();
        }
        const { backupCiphertext } = data;
        let backup;
        let ciphertext;
        try {
            backup = normalizeBackup(data.backup);
            const encoded = validateBoundedBase64Url(backupCiphertext, 'backupCiphertext', {
                minBytes: backup.ciphertextSizeBytes, maxBytes: backup.ciphertextSizeBytes
            });
            ciphertext = base64UrlDecode(encoded, 'backupCiphertext');
        } catch (error) {
            throw recoveryBackupMismatch(error);
        }
        const digest = await sha256Base64Url(ciphertext);
        this._assertRecoveryLease(owner, 'backup digest');
        if (digest !== latestBackup.ciphertextSha256) throw recoveryBackupMismatch();
        return Object.freeze({ backup, backupCiphertext });
    }

    async readRecoveryHistoryPage({ afterEventId }) {
        const owner = this._captureRecoveryLease();
        return await this._history.readHistoryPage({ owner, afterEventId });
    }

    async storeRootEscrowBlob({ registrationSessionId, rootGeneration, envelope, signedEnrollment }) {
        const owner = this._captureRecoveryLease();
        const scope = this._readyScope();
        const data = await this._request('e2eeStoreRootEscrowBlob', {
            serverProfileId: scope.serverProfileId,
            enrollingDeviceId: requireString(scope.deviceId, 'deviceId'),
            registrationSessionId: requireString(registrationSessionId, 'registrationSessionId'),
            rootGeneration: requireSafeInteger(rootGeneration, 'rootGeneration', 1),
            envelope: requirePlainObject(envelope, 'envelope'),
            signedEnrollment: requirePlainObject(signedEnrollment, 'signedEnrollment')
        }, 'e2eeRootEscrowBlobStored');
        this._assertRecoveryLease(owner, 'recovery mutation response');
        await this.refreshMetadata();
        this._assertRecoveryLease(owner, 'recovery mutation metadata');
        return Object.freeze({
            serverProfileId: requireString(data.serverProfileId, 'serverProfileId'),
            userId: requireString(data.userId, 'userId'),
            escrow: Object.freeze({ ...requirePlainObject(data.escrow, 'escrow') })
        });
    }

    // the root-escrow read goes through requireRecoveryRetrievalGateSatisfied,
    // so it must present the same single-use recovery-login token as the backup fetch.
    async fetchRootEscrowBlob({ recordId, rootGeneration, recoveryLoginToken }) {
        const scope = this._recoveryScope();
        const data = await this._request('e2eeFetchRootEscrowBlob', {
            serverProfileId: scope.serverProfileId,
            recordId: requireString(recordId, 'recordId'),
            rootGeneration: requireSafeInteger(rootGeneration, 'rootGeneration', 1),
            recoveryLoginToken: requireString(recoveryLoginToken, 'recoveryLoginToken')
        }, 'e2eeRootEscrowBlobFetched');
        return Object.freeze({
            serverProfileId: requireString(data.serverProfileId, 'serverProfileId'),
            userId: requireString(data.userId, 'userId'),
            escrow: Object.freeze({ ...requirePlainObject(data.escrow, 'escrow') })
        });
    }

    async submitRecoveryConsent(options) {
        assertPlainObject(options, 'submitRecoveryConsent options');
        const owner = this._captureRecoveryLease();
        const scope = this._readyScope();
        const data = await this._request('e2eeSubmitRecoveryConsent', {
            ...this._baseContract(scope),
            consentId: requireString(options.consentId, 'consentId'),
            consentState: requireString(options.consentState, 'consentState')
        }, 'e2eeRecoveryConsentSubmitted');
        this._assertRecoveryLease(owner, 'recovery mutation response');
        await this.refreshMetadata();
        this._assertRecoveryLease(owner, 'recovery mutation metadata');
        return Object.freeze({
            serverProfileId: requireString(data.serverProfileId, 'serverProfileId'),
            consent: normalizeConsentRequirement(data.consent)
        });
    }


    async createThresholdRecoveryRequest(options) {
        assertPlainObject(options, 'createThresholdRecoveryRequest options');
        const scope = this._recoveryScope();
        const data = await this._request('e2eeCreateThresholdRecoveryRequest', {
            ...this._baseContract(scope),
            recordId: requireString(options.recordId, 'recordId'),
            requestedApprovalTtlHours: requireSafeInteger(
                options.requestedApprovalTtlHours,
                'requestedApprovalTtlHours',
                1
            )
        }, 'e2eeThresholdRecoveryRequestCreated');
        await this.refreshMetadata();
        return Object.freeze({
            serverProfileId: requireString(data.serverProfileId, 'serverProfileId'),
            thresholdRequest: normalizeThresholdRecoveryRequest(data.thresholdRequest)
        });
    }

    async submitThresholdRecoveryApproval(options) {
        assertPlainObject(options, 'submitThresholdRecoveryApproval options');
        const owner = this._captureRecoveryLease();
        const scope = this._readyScope();
        const data = await this._request('e2eeSubmitThresholdRecoveryApproval', {
            ...this._baseContract(scope),
            requestId: requireString(options.requestId, 'requestId'),
            approvalState: requireString(options.approvalState, 'approvalState')
        }, 'e2eeThresholdRecoveryApprovalSubmitted');
        this._assertRecoveryLease(owner, 'recovery mutation response');
        return Object.freeze({
            serverProfileId: requireString(data.serverProfileId, 'serverProfileId'),
            thresholdRequest: normalizeThresholdRecoveryRequest(data.thresholdRequest),
            thresholdApproval: normalizeThresholdRecoveryApproval(data.thresholdApproval)
        });
    }

    async submitRecoveryProviderCheck(options) {
        assertPlainObject(options, 'submitRecoveryProviderCheck options');
        const owner = this._captureRecoveryLease();
        const scope = this._readyScope();
        const data = await this._request('e2eeSubmitRecoveryProviderCheck', {
            ...this._baseContract(scope),
            recordId: requireString(options.recordId, 'recordId'),
            providerAssertion: normalizeProviderAssertion(options.providerAssertion)
        }, 'e2eeRecoveryProviderCheckSubmitted');
        this._assertRecoveryLease(owner, 'provider check response');
        return Object.freeze({
            serverProfileId: requireString(data.serverProfileId, 'serverProfileId'),
            providerCheck: normalizeProviderCheck(data.providerCheck)
        });
    }

    async submitRecoveryProviderWarningOverride(options) {
        assertPlainObject(options, 'submitRecoveryProviderWarningOverride options');
        const scope = this._recoveryScope();
        const data = await this._request('e2eeSubmitRecoveryProviderWarningOverride', {
            ...this._baseContract(scope),
            recordId: requireString(options.recordId, 'recordId'),
            evidenceSha256: validateBase64Url(options.evidenceSha256, 'evidenceSha256')
        }, 'e2eeRecoveryProviderCheckSubmitted');
        return Object.freeze({
            serverProfileId: requireString(data.serverProfileId, 'serverProfileId'),
            providerCheck: normalizeProviderCheck(data.providerCheck)
        });
    }

    // account-scoped lease (never deviceId — recovery changes deviceId) so
    // a sign-out or profile switch between awaits cannot apply a stale identity.
    _captureRecoveryLease() {
        const scope = this._recoveryScope();
        if (!this._isRecoveryLeaseCurrent(this._recoveryOwner)) {
            this._linkingBackupInputs = null;
            this._recoveryOwner = Object.freeze({
                serverProfileId: scope.serverProfileId,
                userId: scope.userId,
                profileStorageId: scope.profileStorageId,
                worker: this.getDeviceIdentityManager().getRecoveryWorkerIdentity()
            });
        }
        return this._recoveryOwner;
    }

    _isRecoveryLeaseCurrent(lease) {
        if (!lease || this._destroyed || this._recoveryOwner !== lease) {
            return false;
        }
        const identity = this.getDeviceIdentityManager();
        if (!identity.hasInitializedAccountScope()) {
            return false;
        }
        const scope = this._recoveryScope();
        return lease.serverProfileId === scope.serverProfileId
            && lease.userId === scope.userId
            && lease.profileStorageId === scope.profileStorageId
            && lease.worker === this.getDeviceIdentityManager().getRecoveryWorkerIdentity();
    }

    _assertRecoveryLease(lease, stage, cause) {
        if (!this._isRecoveryLeaseCurrent(lease)) {
            const error = new Error(`[RecoveryBackupManager] recovery lease is stale at ${requireString(stage, 'stage')}`, { cause });
            error.code = E2EE_STALE_RECOVERY_OPERATION_CODE;
            throw error;
        }
        return lease;
    }

    getRestoreSetupRefusal() {
        const { setup } = this.getDeviceIdentityManager().getDeviceLinkingState();
        if (['lostAll', 'recoveryRequired', 'coreUnavailable', 'storageUnreadable'].includes(setup.kind)) return null;
        return { status: 'setup-required', setupDisposition: setup.kind,
            message: setup.kind === 'checking' ? 'Checking encrypted chat setup. Please wait.'
                : setup.kind === 'ready' ? 'This device is already set up. Restore is for a device that has lost access.'
                    : 'Continue encrypted chat setup in Trusted Devices before restoring.' };
    }

    async _runHistoryRestore(owner, deviceId, operation) {
        if (owner.worker === null) return operation();
        let observation = null;
        const prepared = this._journal.read(owner, { allowUnavailable: true });
        const restored = prepared.then(attempt => {
            this._assertRecoveryLease(owner, 'history restore admission');
            const restore = attempt.restore;
            if (restore == null || restore.state === 'complete') return;
            observation = this._history.observeRestoreCompletion(owner, restore.intent.recordId);
            return observation.completion;
        });
        try {
            return await this.getConversationCryptoManager().runRecoveryHistoryImport({
                serverProfileId: owner.serverProfileId, userId: owner.userId, deviceId, owner
            }, async () => {
                await prepared;
                this._assertRecoveryLease(owner, 'history restore prepared');
                return await operation();
            }, restored);
        } finally {
            observation?.dispose();
        }
    }

    async restoreReplacementDevice(options) {
        assertPlainObject(options, 'restoreReplacementDevice options');
        const admissionRefusal = this.getRestoreSetupRefusal();
        if (admissionRefusal) return admissionRefusal;
        const readiness = await this._ensureRecoveryWorkerReady(options.turn);
        if (readiness?.status === 'superseded') return readiness;
        const provisionedRefusal = this.getRestoreSetupRefusal();
        if (provisionedRefusal) return provisionedRefusal;
        const lease = this._captureRecoveryLease();
        const scope = this._recoveryScope();
        const deviceIdentityManager = this.getDeviceIdentityManager();
        const worker = this._recoveryWorkerClient();
        const backupPlaintext = requirePlainObject(options.backupPlaintext, 'backupPlaintext');
        const importedCounts = countRecoveryContentItems(backupPlaintext);
        const identityKeyMode = requireString(options.identityKeyMode, 'identityKeyMode');
        if (!['preserve_user_key', 'rotate_user_key'].includes(identityKeyMode)) throw new Error('Recovery identity mode is invalid');
        const expectedMode = identityKeyMode === 'preserve_user_key' ? 'preserve' : 'rotate';
        const restorePayload = {
            serverProfileId: scope.serverProfileId,
            userId: scope.userId,
            deviceLabel: requireString(options.deviceLabel, 'deviceLabel'),
            identityKeyMode,
            certificateIssuedAt: new Date().toISOString(),
            rotationAccessBehavior: requireString(
                options.rotationAccessBehavior,
                'rotationAccessBehavior'
            ),
            backupPlaintext
        };
        if (identityKeyMode === 'preserve_user_key') {
            Object.assign(restorePayload, {
                recoveryPhrase: requireString(options.recoveryPhrase, 'recoveryPhrase'),
                sealedRootEscrow: requirePlainObject(options.sealedRootEscrow, 'sealedRootEscrow')
            });
        } else if (options.recoveryPhrase !== undefined || options.sealedRootEscrow !== undefined) {
            throw new Error('[RecoveryBackupManager] root escrow recovery fields are only valid for preserve_user_key restore');
        }
        const restored = await worker.restoreReplacementDevice(restorePayload);
        this._assertRecoveryLease(lease, 'recovery restore after worker restore');
        const registration = {
            ...this._baseContract(scope),
            recordId: requireString(options.recordId, 'recordId'),
            recoveryGeneration: requireSafeInteger(options.recoveryGeneration, 'recoveryGeneration', 1),
            untrustDeviceIds: identityKeyMode === 'preserve_user_key' ? [] : requireArray(options.untrustDeviceIds, 'untrustDeviceIds'),
            rootDelegationCertificate: restored.rootDelegationCertificate,
            recoveryLoginToken: requireString(options.recoveryLoginToken, 'recoveryLoginToken'),
            device: {
                deviceId: requireString(restored.deviceId, 'restored.deviceId'),
                deviceLabel: requireString(options.deviceLabel, 'deviceLabel'),
                identityPublicKey: validateBase64Url(restored.devicePublicKey, 'restored.devicePublicKey'),
                hpkePublicKey: validateBase64Url(restored.hpkePublicKey, 'restored.hpkePublicKey'),
                publicCredential: encodeBase64UrlJson(restored.credential),
                ciphersuite: requireString(restored.ciphersuite, 'restored.ciphersuite'),
                protocolVersion: requireString(restored.protocolVersion, 'restored.protocolVersion')
            }
        };
        await this._journal.enqueue(lease, () => this._journal.transition(lease, 'restore', { state: 'registered', intent: { recordId: registration.recordId, afterEventId: null, rooms: [], outcome: null } }));
        this._assertRecoveryLease(lease, 'recovery restore history obligation');
        const releaseRestoreObligation = async () => {
            await this._journal.enqueue(lease, () => this._journal.transition(lease, 'restore', null));
            this._assertRecoveryLease(lease, 'recovery restore history obligation released');
        };
        let data;
        while (true) {
            const setupRefusal = this.getRestoreSetupRefusal();
            if (setupRefusal) {
                await releaseRestoreObligation();
                return setupRefusal;
            }
            try {
                data = await this._request('e2eeRegisterRecoveredDevice', registration, 'e2eeRecoveredDeviceRegistered');
                break;
            } catch (error) {
                this._assertRecoveryLease(lease, 'recovery restore registration failure', error);
                if (validatedRateLimitWait(error) !== null) {
                    await releaseRestoreObligation();
                    throw error;
                }
                const refusal = identitySetupRefusal('e2eeRegisterRecoveredDevice', error);
                if (!refusal) throw error;
                if (refusal.code !== 'E2EE_REPLACEMENT_UNTRUST_SET_CHANGED') {
                    await releaseRestoreObligation();
                    await deviceIdentityManager.reconcileSetup('recovery-registration-refused', { refusal, turn: options.turn });
                    return refusal;
                }
                const confirmedIds = await requireFunction(options.confirmChangedDeviceSet, 'confirmChangedDeviceSet')();
                this._assertRecoveryLease(lease, 'recovery restore after renewed confirmation', error);
                if (confirmedIds === null) {
                    await releaseRestoreObligation();
                    return refusal;
                }
                registration.untrustDeviceIds = requireArray(confirmedIds, 'untrustDeviceIds');
            }
        }
        this._assertRecoveryLease(lease, 'recovery restore after device registration');
        if (data.identityKeyMode !== expectedMode || data.serverProfileId !== registration.serverProfileId
            || data.recoveryRecordId !== registration.recordId || data.recoveryGeneration !== registration.recoveryGeneration) {
            throw Object.assign(new Error('Restore stopped because the server response did not match the recovery you confirmed. Refresh and review your devices before trying again.'), {
                code: RECOVERY_REGISTRATION_MISMATCH_CODE
            });
        }
        let replacementId = null;
        let completed = { affectedRoomIds: [], revokedDeviceIds: [] };
        if (expectedMode === 'preserve') {
            if (data.replacement !== null || data.replacementId !== null || data.revokedDeviceIds.length !== 0 || data.affectedRoomIds.length !== 0) {
                throw new Error('Preserve recovery must not untrust devices or create a replacement');
            }
        } else {
            const replacement = requirePlainObject(data.replacement, 'data.replacement');
            replacementId = requireString(replacement.replacementId, 'data.replacement.replacementId');
            if (requireString(replacement.replacementDeviceId, 'data.replacement.replacementDeviceId') !== restored.deviceId) {
                throw new Error('[RecoveryBackupManager] recovered replacement device does not match the registered intent');
            }
            const replacementRooms = requireArray(data.rooms, 'data.rooms');
            if (typeof deviceIdentityManager.completeRecoveredDeviceReplacement !== 'function') {
                throw new Error('[RecoveryBackupManager] DeviceIdentityManager recovered replacement completion is unavailable');
            }
            completed = await deviceIdentityManager.completeRecoveredDeviceReplacement({
                serverProfileId: scope.serverProfileId,
                replacementId,
                replacementDeviceId: restored.deviceId,
                replacementCredential: restored.credential,
                signedCertificate: restored.rootDelegationCertificate,
                rooms: replacementRooms
            }, scope, options.turn);
        }
        this._assertRecoveryLease(lease, 'recovery restore after replacement completion');
        if (completed.status === 'refused') return completed;
        if (typeof deviceIdentityManager.activateRecoveredDevice !== 'function') {
            throw new Error('[RecoveryBackupManager] DeviceIdentityManager recovery activation is unavailable');
        }
        const activation = await deviceIdentityManager.activateRecoveredDevice(restored, scope, options.turn);
        this._assertRecoveryLease(lease, 'recovery restore after device activation');
        if (activation?.status === 'superseded') return activation;
        try {
            await this.refreshMetadata();
        } catch (error) {
            this._setError(error, lease);
        }
        this._assertRecoveryLease(lease, 'recovery restore after metadata refresh');
        return normalizeRestoreResult({
            restoredDeviceId: restored.deviceId,
            recoveryGeneration: registration.recoveryGeneration,
            importedGroupCount: importedCounts.importedGroupCount,
            importedHistoryChunkCount: importedCounts.importedHistoryChunkCount,
            importedAttachmentKeyCount: importedCounts.importedAttachmentKeyCount,
            replacementId,
            identityKeyMode: expectedMode,
            rekeyedRoomIds: requireArray(completed.affectedRoomIds, 'completed.affectedRoomIds'),
            revokedDeviceIds: requireArray(completed.revokedDeviceIds, 'completed.revokedDeviceIds'),
            requiresPostRecoveryRekey: expectedMode === 'rotate' && (restored.requiresPostRecoveryRekey === true ||
                options.rotationAccessBehavior === 'restore_then_rekey'),
            requiresHistoryReadd: restored.requiresHistoryReadd === true
        });
    }

    _readyScope() {
        return this.getDeviceIdentityManager().getReadyScope();
    }

    _trustedScope() {
        return this.getDeviceIdentityManager().getReadyScope();
    }

    _recoveryScope() {
        return this.getDeviceIdentityManager().getRecoveryScope();
    }

    _recoveryWorkerClient() {
        return this.getDeviceIdentityManager().getRecoveryWorkerClient();
    }

    _recoveryProvisioningStopped(outcome) {
        if (outcome.result?.status === 'superseded') return outcome.result;
        if (outcome.disposition === 'retired') return { status: 'superseded' };
        if (outcome.disposition === 'retry' || outcome.refusal) {
            if (validatedRateLimitWait(outcome.result) !== null) throw outcome.result;
            return { status: 'setup-required', setupDisposition: outcome.setupKind, reason: outcome.reason,
                code: outcome.refusal?.code, message: outcome.refusal?.message ?? 'Encrypted chat setup stopped. Try again.' };
        }
        return null;
    }

    async _ensureRecoveryWorkerReady(turn) {
        return this.getDeviceIdentityManager().ensureRemediationWorkerReady(turn);
    }

    _baseContract(scope) {
        const contract = {
            serverProfileId: scope.serverProfileId,
            protocol: E2EE_PROTOCOL,
            ciphersuite: E2EE_CIPHERSUITE,
            mlsProtocolVersion: E2EE_MLS_PROTOCOL_VERSION
        };
        assertExactObject(contract, BASE_CONTRACT_FIELDS, 'recovery base contract');
        return contract;
    }

    async _assertRecoverySecretPolicy(secretKind, recoverySecret) {
        const metadata = this._metadata || await this.refreshMetadata();
        if (!metadata.allowedSecretKinds.includes(secretKind)) {
            throw new Error('[RecoveryBackupManager] secretKind is not allowed by recovery policy');
        }
        const policy = metadata.secretPolicies.find((candidate) => candidate.secretKind === secretKind);
        if (!policy) {
            throw new Error('[RecoveryBackupManager] secret policy is missing for secretKind');
        }
        if (recoverySecret.length < policy.minLength || recoverySecret.length > policy.maxLength) {
            throw new Error('[RecoveryBackupManager] recoverySecret length violates recovery policy');
        }
        if (policy.secretFormat === 'digits' && !/^[0-9]+$/.test(recoverySecret)) {
            throw new Error('[RecoveryBackupManager] numeric PIN recoverySecret must contain digits only');
        }
    }

    async _request(eventName, payload, expectedEvent, connectionLease = null) {
        if (!this.socketGateway || typeof this.socketGateway.request !== 'function') {
            throw new Error('[RecoveryBackupManager] socketGateway.request is required');
        }
        const owner = this._captureRecoveryLease();
        const response = await this.socketGateway.request(eventName, payload, {
            owner: this.source,
            expectedEvent,
            timeoutMs: 15000,
            ...(connectionLease ? { connectionLease } : {})
        });
        this._assertRecoveryLease(owner, 'socket response');
        return normalizeResponseData(response, expectedEvent);
    }

    _setError(error, owner) {
        if (!this._isRecoveryLeaseCurrent(owner)) {
            return { status: 'retired' };
        }
        this._lastError = recoveryFailure(error);
        this._emitStateChanged();
        return { status: 'published' };
    }

    _emitStateChanged() {
        this.dispatchGlobalEvent(this.createCustomEvent(RECOVERY_STATE_CHANGED_EVENT, {
            detail: this.getState()
        }));
    }
}

export default RecoveryBackupManager;

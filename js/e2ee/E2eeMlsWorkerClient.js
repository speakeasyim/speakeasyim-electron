export const WORKER_METHODS = Object.freeze([
    'initializeProfileStorage',
    'assertDeviceStored',
    'getDeviceRootKeyStatus',
    'listStoredDevices',
    'listRoomEncryptionEvidence',
    'getOwnRoomAdmissionAuthorizationSignerCertificateChain',
    'createDevice',
    'createLinkedDeviceCredential',
    'importLinkedDeviceCredential',
    'hasGroupState',
    'compareRoomConversationMlsGroupContext',
    'prepareRoomConversationMlsBootstrap',
    'prepareRoomConversationMlsExternalJoin',
    'prepareRoomConversationMlsRemovalCommit',
    'proposeRoomConversationMlsSelfRemove',
    'stageRoomConversationMlsSelectedProposalCommit',
    'stageRoomConversationMlsDirectRemoveNoCache',
    'stageRoomConversationMlsSelfUpdate',
    'finalizeRoomConversationMlsStagedCommit',
    'discardRoomConversationMlsStagedCommit',
    'finalizeRoomConversationMlsPendingState',
    'discardRoomConversationMlsPendingState',
    'listPendingRoomConversationMlsStates',
    'observeRoomConversationMlsGroup',
    'publishRoomConversationMlsExternalJoinInfo',
    'applyRoomConversationMlsCommit',
    'exportRoomConversationSecret',
    'exportRoomMediaEpoch',
    'encryptApplicationEvent',
    'decryptApplicationEvents',
    'readEncryptedProfileRecords',
    'writeEncryptedProfileRecords',
    'readEncryptedConversationCacheRecords',
    'setAsideEncryptedConversationCacheRecord',
    'listEncryptedConversationCacheRecordKeys',
    'writeEncryptedConversationCacheRecords',
    'sealToDevice',
    'openDeviceSeal',
    'signDevicePayload',
    'verifyDeviceSignature',
    'canonicalizeRoomAdmissionAuthorization',
    'verifyRoomAdmissionAuthorization',
    'getPinnedUserRoot',
    'pinUserRootIfAbsent',
    'applyVerifiedRootRotationToPin',
    'replacePinnedUserRoot',
    'generateUserRootIdentity',
    'createRootDelegationCertificate',
    'createRootDelegationCertificateWithStoredRoot',
    'verifyRootDelegationChain',
    'createRootRevocation',
    'createRootRevocationWithDevice',
    'verifyRootRevocation',
    'createRootRotation',
    'verifyRootRotation',
    'canonicalizeRootDelegationCertificate',
    'canonicalizeRootRevocation',
    'canonicalizeRootRotation',
    'generateRootRecoveryPhrase',
    'sealRootEscrow',
    'sealRootEscrowWithStoredRoot',
    'createRootEscrowEnrollment',
    'createRootEscrowEnrollmentWithStoredRoot',
    'verifyRootEscrowEnrollment',
    'canonicalizeRootEscrowEnvelope',
    'openRootEscrow',
    'retireRoomConversationMlsEpochs',
    'retireRoomConversationMlsStateForMembershipLoss',
    'detachRoomConversationMlsState',
    'readRecoveryAttempt',
    'transitionRecoveryAttempt',
    'startOpaqueRecoveryRegistration',
    'finishOpaqueRecoveryRegistration',
    'startOpaqueRecoveryLogin',
    'finishOpaqueRecoveryLogin',
    'activateRecoveryKey',
    'abortPendingRecoveryKey',
    'hasRecoveryKey',
    'destroyRecoveryKey',
    'encryptRecoveryBackup',
    'encryptRecoveryHistoryRecords',
    'decryptRecoveryHistoryRecords',
    'decryptRecoveryBackup',
    'compactRecoveryBackup',
    'restoreReplacementDevice',
    'prepareRecoveryUserKey'
]);

// Wraps a worker client (or pool) so every generated method call rides the
// high-priority client queue lane. Foreground room opens use this so their
// op chains outrank queued background warm-up work on the same worker
//.
const HIGH_PRIORITY_WORKER_TARGETS = new WeakMap();

export function getMlsWorkerAuthorityIdentity(worker) {
    return HIGH_PRIORITY_WORKER_TARGETS.get(worker) || worker;
}

export function createHighPriorityWorkerFacade(worker) {
    const facade = Object.create(null);
    for (const method of WORKER_METHODS) {
        facade[method] = (payload, options = {}) => worker[method](payload, { ...options, priority: 'high' });
    }
    facade.claimRoomForInteractiveWorker = (roomId) => worker.claimRoomForInteractiveWorker(roomId);
    HIGH_PRIORITY_WORKER_TARGETS.set(facade, worker);
    return Object.freeze(facade);
}

const MAX_DIAGNOSTIC_OPERATION_SAMPLES = 200;
const MAX_DIAGNOSTIC_RECENT_OPERATIONS = 50;
export const READ_ONLY_WORKER_METHODS = new Set([
    'assertDeviceStored',
    'getDeviceRootKeyStatus',
    'listStoredDevices',
    'listRoomEncryptionEvidence',
    'getOwnRoomAdmissionAuthorizationSignerCertificateChain',
    'hasGroupState',
    'compareRoomConversationMlsGroupContext',
    'listPendingRoomConversationMlsStates',
    'observeRoomConversationMlsGroup',
    'readEncryptedProfileRecords',
    'readEncryptedConversationCacheRecords',
    'listEncryptedConversationCacheRecordKeys',
    'sealToDevice',
    'openDeviceSeal',
    'signDevicePayload',
    'verifyDeviceSignature',
    'canonicalizeRoomAdmissionAuthorization',
    'getPinnedUserRoot',
    'generateUserRootIdentity',
    'createRootDelegationCertificate',
    'createRootDelegationCertificateWithStoredRoot',
    'verifyRootDelegationChain',
    'createRootRevocation',
    'createRootRevocationWithDevice',
    'verifyRootRevocation',
    'createRootRotation',
    'verifyRootRotation',
    'canonicalizeRootDelegationCertificate',
    'canonicalizeRootRevocation',
    'canonicalizeRootRotation',
    'generateRootRecoveryPhrase',
    'sealRootEscrow',
    'sealRootEscrowWithStoredRoot',
    'createRootEscrowEnrollment',
    'createRootEscrowEnrollmentWithStoredRoot',
    'verifyRootEscrowEnrollment',
    'canonicalizeRootEscrowEnvelope',
    'openRootEscrow',
    'encryptRecoveryBackup',
    'encryptRecoveryHistoryRecords',
    'decryptRecoveryHistoryRecords',
    'decryptRecoveryBackup',
    'compactRecoveryBackup'
]);

export const ROOM_SERIAL_MUTATING_METHODS = new Set([
    'prepareRoomConversationMlsBootstrap',
    'prepareRoomConversationMlsExternalJoin',
    'prepareRoomConversationMlsRemovalCommit',
    'proposeRoomConversationMlsSelfRemove',
    'stageRoomConversationMlsSelectedProposalCommit',
    'stageRoomConversationMlsDirectRemoveNoCache',
    'stageRoomConversationMlsSelfUpdate',
    'finalizeRoomConversationMlsStagedCommit',
    'discardRoomConversationMlsStagedCommit',
    'finalizeRoomConversationMlsPendingState',
    'discardRoomConversationMlsPendingState',
    'listPendingRoomConversationMlsStates',
    'observeRoomConversationMlsGroup',
    'publishRoomConversationMlsExternalJoinInfo',
    'applyRoomConversationMlsCommit',
    'encryptApplicationEvent',
    'retireRoomConversationMlsEpochs',
    'retireRoomConversationMlsStateForMembershipLoss',
    'detachRoomConversationMlsState'
]);
export const GLOBAL_EXCLUSIVE_MUTATING_METHODS = new Set([
    'initializeProfileStorage',
    'assertDeviceStored',
    'getDeviceRootKeyStatus',
    'createDevice',
    'createLinkedDeviceCredential',
    'importLinkedDeviceCredential',
    'verifyRoomAdmissionAuthorization',
    'pinUserRootIfAbsent',
    'applyVerifiedRootRotationToPin',
    'replacePinnedUserRoot',
    'createRootDelegationCertificateWithStoredRoot',
    'createRootRevocationWithDevice',
    'writeEncryptedProfileRecords',
    'writeEncryptedConversationCacheRecords',
    'readRecoveryAttempt',
    'transitionRecoveryAttempt',
    'hasRecoveryKey',
    'startOpaqueRecoveryRegistration',
    'finishOpaqueRecoveryRegistration',
    'startOpaqueRecoveryLogin',
    'finishOpaqueRecoveryLogin',
    'activateRecoveryKey',
    'abortPendingRecoveryKey',
    'destroyRecoveryKey',
    'encryptRecoveryBackup',
    'encryptRecoveryHistoryRecords',
    'decryptRecoveryHistoryRecords',
    'decryptRecoveryBackup',
    'compactRecoveryBackup',
    'restoreReplacementDevice',
    'prepareRecoveryUserKey'
]);
const CACHE_ONLY_METHODS = new Set([
    'hasGroupState',
    'compareRoomConversationMlsGroupContext',
    'readEncryptedProfileRecords',
    'readEncryptedConversationCacheRecords',
    'listEncryptedConversationCacheRecordKeys',
    'sealToDevice',
    'openDeviceSeal',
    'signDevicePayload',
    'verifyDeviceSignature',
    'canonicalizeRoomAdmissionAuthorization',
    'getPinnedUserRoot',
    'generateUserRootIdentity',
    'createRootDelegationCertificate',
    'verifyRootDelegationChain',
    'createRootRevocation',
    'verifyRootRevocation',
    'createRootRotation',
    'verifyRootRotation',
    'canonicalizeRootDelegationCertificate',
    'canonicalizeRootRevocation',
    'canonicalizeRootRotation',
    'generateRootRecoveryPhrase',
    'sealRootEscrow',
    'sealRootEscrowWithStoredRoot',
    'createRootEscrowEnrollment',
    'createRootEscrowEnrollmentWithStoredRoot',
    'verifyRootEscrowEnrollment',
    'canonicalizeRootEscrowEnvelope',
    'openRootEscrow',
    'getDeviceRootKeyStatus',
    'getOwnRoomAdmissionAuthorizationSignerCertificateChain'
]);

function createRequestId() {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function sanitizeWorkerError(error) {
    if (error && typeof error === 'object') {
        const code = typeof error.code === 'string' && error.code.length > 0
            ? error.code
            : 'e2ee_worker_error';
        const message = typeof error.message === 'string' && error.message.length > 0
            ? error.message
            : 'E2EE worker operation failed';
        return { code, message };
    }
    return {
        code: 'e2ee_worker_error',
        message: 'E2EE worker operation failed'
    };
}

function createWorkerClientError(error) {
    const sanitized = sanitizeWorkerError(error);
    const result = new Error(sanitized.message);
    result.code = sanitized.code;
    return result;
}
export const E2EE_WORKER_CRASHED_CODE = 'e2ee_worker_crashed';
export const E2EE_WORKER_UNAVAILABLE_CODE = 'e2ee_worker_unavailable';
export const WORKER_LOSS_MESSAGE = 'Encrypted chat stopped unexpectedly on this device. Your messages and keys are kept.';
const SLOW_WORKER_OPERATION_MS = 20000;
export function isWorkerLossError(error) {
    return error?.code === E2EE_WORKER_CRASHED_CODE || error?.code === E2EE_WORKER_UNAVAILABLE_CODE;
}
export function failuresBeyondWorkerLoss(failure) {
    const failures = failure instanceof AggregateError ? failure.errors.flatMap(failuresBeyondWorkerLoss) : [failure];
    return failures.filter((item) => !isWorkerLossError(item));
}
function createWorkerLossError(code, diagnostics, outcome) {
    const error = createWorkerClientError({ code, message: WORKER_LOSS_MESSAGE });
    error.method = diagnostics?.method ?? null;
    error.requestId = diagnostics?.requestId ?? null;
    error.roomId = diagnostics?.roomId ?? null;
    error.outcome = outcome;
    return error;
}
function createWorkerCrashedError(diagnostics, outcome, reason) {
    const error = createWorkerLossError(E2EE_WORKER_CRASHED_CODE, diagnostics, outcome);
    error.reason = reason;
    return error;
}
function createWorkerUnavailableError(diagnostics, outcome, cause) {
    const error = createWorkerLossError(E2EE_WORKER_UNAVAILABLE_CODE, diagnostics, outcome);
    error.cause = cause;
    return error;
}

function nowMs() {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
        return performance.now();
    }
    return Date.now();
}

function roundMs(value) {
    return Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null;
}

function percentile(values, percentileValue) {
    const finiteValues = values
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value))
        .sort((left, right) => left - right);
    if (finiteValues.length === 0) {
        return null;
    }
    const index = Math.min(
        finiteValues.length - 1,
        Math.max(0, Math.ceil((percentileValue / 100) * finiteValues.length) - 1)
    );
    return roundMs(finiteValues[index]);
}

function pushCapped(list, item, max) {
    list.push(item);
    while (list.length > max) {
        list.shift();
    }
}

export function inferRoomId(payload) {
    if (!payload || typeof payload !== 'object') {
        return null;
    }
    if (typeof payload.roomId === 'string' && payload.roomId) {
        return payload.roomId;
    }
    if (Array.isArray(payload.events)) {
        for (const event of payload.events) {
            if (typeof event?.roomId === 'string' && event.roomId) {
                return event.roomId;
            }
        }
    }
    if (typeof payload.event?.roomId === 'string' && payload.event.roomId) {
        return payload.event.roomId;
    }
    return null;
}

export function classifyOperation(method) {
    if (method === 'decryptApplicationEvents') {
        return 'room-serial-decrypt-unclassified';
    }
    if (ROOM_SERIAL_MUTATING_METHODS.has(method)) {
        return 'room-serial-mutating';
    }
    if (GLOBAL_EXCLUSIVE_MUTATING_METHODS.has(method)) {
        return 'global-exclusive-mutating';
    }
    if (CACHE_ONLY_METHODS.has(method)) {
        return 'cache-only';
    }
    return 'unclassified';
}

function createEmptyMetricBucket() {
    return {
        count: 0,
        errorCount: 0,
        clientQueueWaitSamples: [],
        workerQueueWaitSamples: [],
        workerExecuteSamples: [],
        totalSamples: [],
        storageReadCount: 0,
        storageWriteCount: 0,
        profileReadCount: 0,
        profileWriteCount: 0,
        encryptedRecordReadCount: 0,
        encryptedRecordWriteCount: 0,
        deferredStorageAccessCount: 0,
        memoryMutationCount: 0,
        lastErrorCode: null
    };
}

function summarizeBucket(bucket) {
    return Object.freeze({
        count: bucket.count,
        errorCount: bucket.errorCount,
        clientQueueWaitMs: Object.freeze({
            p50: percentile(bucket.clientQueueWaitSamples, 50),
            p95: percentile(bucket.clientQueueWaitSamples, 95)
        }),
        workerQueueWaitMs: Object.freeze({
            p50: percentile(bucket.workerQueueWaitSamples, 50),
            p95: percentile(bucket.workerQueueWaitSamples, 95)
        }),
        workerExecuteMs: Object.freeze({
            p50: percentile(bucket.workerExecuteSamples, 50),
            p95: percentile(bucket.workerExecuteSamples, 95)
        }),
        totalMs: Object.freeze({
            p50: percentile(bucket.totalSamples, 50),
            p95: percentile(bucket.totalSamples, 95)
        }),
        storageReadCount: bucket.storageReadCount,
        storageWriteCount: bucket.storageWriteCount,
        profileReadCount: bucket.profileReadCount,
        profileWriteCount: bucket.profileWriteCount,
        encryptedRecordReadCount: bucket.encryptedRecordReadCount,
        encryptedRecordWriteCount: bucket.encryptedRecordWriteCount,
        deferredStorageAccessCount: bucket.deferredStorageAccessCount,
        memoryMutationCount: bucket.memoryMutationCount,
        lastErrorCode: bucket.lastErrorCode
    });
}

export class E2eeMlsWorkerClient {
    constructor(options = {}) {
        if (options.onSetAsideCount !== undefined && typeof options.onSetAsideCount !== 'function') throw new Error('onSetAsideCount must be a function');
        this._onSetAsideCount = options.onSetAsideCount;
        if (options.onCrash !== undefined && typeof options.onCrash !== 'function') throw new Error('onCrash must be a function');
        if (options.onReplySucceeded !== undefined && typeof options.onReplySucceeded !== 'function') throw new Error('onReplySucceeded must be a function');
        this._onCrash = options.onCrash;
        this._onReplySucceeded = options.onReplySucceeded;
        const workerUrl = typeof options.workerUrl === 'string' && options.workerUrl.length > 0
            ? options.workerUrl
            : 'js/e2ee/E2eeMlsWorker.js';
        this._worker = new Worker(workerUrl, { type: 'module' });
        this._pending = new Map();
        this._posted = new Map();
        this._closePromise = null;
        this._closeFailures = [];
        this._terminationOutcome = 'settled';
        this._terminated = false;
        this._closed = false;
        this._retirementLoss = null;
        this._operationQueues = {
            high: [],
            normal: []
        };
        this._operationRunning = false;
        this._queuedOperationCount = 0;
        this._diagnostics = {
            source: 'client-v2-e2ee-mls-worker-client',
            createdAt: new Date().toISOString(),
            postedCount: 0,
            resolvedCount: 0,
            rejectedCount: 0,
            slowOperationCount: 0,
            lastSlowOperation: null,
            clientQueueDepthHighWatermark: 0,
            pendingRequestHighWatermark: 0,
            lastOperation: null,
            recentOperations: [],
            byMethod: new Map(),
            byClass: new Map(),
            decryptMutationVerdict: {
                observedCount: 0,
                storageWriteCount: 0,
                memoryMutationCount: 0,
                deferredStorageAccessCount: 0,
                verdict: 'not_observed'
            },
            crash: null
        };

        this._worker.onmessage = (event) => {
            this._handleWorkerMessage(event.data);
        };
        this._worker.onerror = () => this._crash('worker-error', null);
        this._worker.onmessageerror = () => this._crash('message-error', null);
    }

    request(method, payload, options = {}) {
        const diagnostics = {
            requestId: null,
            method,
            roomId: inferRoomId(payload),
            operationClass: classifyOperation(method),
            clientEnqueuedAt: nowMs(),
            clientQueueDepthAtEnqueue: this._queuedOperationCount + 1,
            clientPostedAt: null,
            clientResolvedAt: null
        };
        return this._enqueueOperation(
            () => this._sendRequest(method, payload, diagnostics),
            diagnostics,
            options.priority === 'high' ? 'high' : 'normal'
        );
    }

    claimRoomForInteractiveWorker() {
        return false;
    }

    runExclusive(task, options = {}) {
        if (typeof task !== 'function') {
            return Promise.reject(createWorkerClientError({
                code: 'invalid_request',
                message: 'exclusive worker task must be a function'
            }));
        }
        return this._enqueueOperation(() => this._runLockedTask(task), {
            requestId: null,
            method: 'runExclusive',
            roomId: null,
            operationClass: 'client-exclusive-task',
            clientEnqueuedAt: nowMs(),
            clientQueueDepthAtEnqueue: this._queuedOperationCount + 1,
            clientPostedAt: null,
            clientResolvedAt: null
        }, options.priority === 'high' ? 'high' : 'normal');
    }

    runPriority(task) {
        if (typeof task !== 'function') {
            return Promise.reject(createWorkerClientError({
                code: 'invalid_request',
                message: 'priority worker task must be a function'
            }));
        }
        return this._enqueueOperation(() => this._runLockedTask(task), {
            requestId: null,
            method: 'runPriority',
            roomId: null,
            operationClass: 'client-priority-task',
            clientEnqueuedAt: nowMs(),
            clientQueueDepthAtEnqueue: this._queuedOperationCount + 1,
            clientPostedAt: null,
            clientResolvedAt: null
        }, 'high');
    }

    _enqueueOperation(task, diagnostics, priority = 'normal') {
        if (this._closed) {
            return Promise.reject(createWorkerClientError({
                code: 'e2ee_worker_closed',
                message: 'E2EE worker is closed'
            }));
        }
        this._queuedOperationCount += 1;
        this._diagnostics.clientQueueDepthHighWatermark = Math.max(
            this._diagnostics.clientQueueDepthHighWatermark,
            this._queuedOperationCount
        );
        const queueName = priority === 'high' ? 'high' : 'normal';
        return new Promise((resolve, reject) => {
            this._operationQueues[queueName].push({ task, diagnostics, resolve, reject });
            this._drainOperationQueue();
        });
    }

    _drainOperationQueue() {
        if (this._operationRunning) {
            return;
        }
        this._operationRunning = true;
        Promise.resolve().then(async () => {
            while (!this._closed) {
                const operation = this._operationQueues.high.shift() || this._operationQueues.normal.shift() || null;  
                if (!operation) {
                    break;
                }
                this._queuedOperationCount -= 1;
                try {
                    operation.resolve(await operation.task());
                } catch (error) {
                    operation.reject(error);
                }
            }
        }).finally(() => {
            this._operationRunning = false;
            if (!this._closed && (this._operationQueues.high.length > 0 || this._operationQueues.normal.length > 0)) {
                this._drainOperationQueue();
            }
        });
    }

    _rejectQueuedOperations(createError) {
        for (const queue of [this._operationQueues.high, this._operationQueues.normal]) {
            while (queue.length > 0) {
                const operation = queue.shift();
                this._queuedOperationCount = Math.max(0, this._queuedOperationCount - 1);
                const error = createError(operation.diagnostics);
                this._recordOperationDiagnostics({
                    ...operation.diagnostics,
                    clientPostedAt: operation.diagnostics.clientPostedAt || nowMs(),
                    clientResolvedAt: nowMs(),
                    errorCode: error.code
                });
                operation.reject(error);
            }
        }
    }

    async _runLockedTask(task) {
        const children = [];
        let result;
        let failure = null;
        try {
            result = await task(this._createLockedWorker(children));
        } catch (error) {
            failure = error;
        }
        const settlements = await Promise.all(children);
        const failures = [...new Set([
            ...(failure ? [failure] : []),
            ...settlements.filter((entry) => entry.error).map((entry) => entry.error)
        ])];
        const fatal = failures.find((error) => error.code === E2EE_WORKER_CRASHED_CODE);
        if (fatal) {
            throw fatal;
        }
        if (failures.length === 1) {
            throw failures[0];
        }
        if (failures.length > 1) {
            throw new AggregateError(failures, 'Exclusive worker task failed');
        }
        return result;
    }

    _createLockedWorker(children) {
        const lockedWorker = Object.create(null);
        for (const method of WORKER_METHODS) {
            lockedWorker[method] = (payload) => {
                const diagnostics = {
                requestId: null,
                method,
                roomId: inferRoomId(payload),
                operationClass: classifyOperation(method),
                clientEnqueuedAt: nowMs(),
                clientQueueDepthAtEnqueue: 0,
                clientPostedAt: null,
                clientResolvedAt: null
                };
                const call = this._sendRequest(method, payload, diagnostics);
                const posted = this._posted.get(diagnostics.requestId);
                children.push(posted ? posted.rawSettlement : call.then(
                    (result) => ({ result }), (error) => ({ error })
                ));
                call.catch(() => {});
                return call;
            };
        }
        return Object.freeze(lockedWorker);
    }

    _sendRequest(method, payload, diagnostics) {
        if (this._closed) {
            return Promise.reject(createWorkerClientError({
                code: 'e2ee_worker_closed',
                message: 'E2EE worker is closed'
            }));
        }
        if (!WORKER_METHODS.includes(method)) {
            return Promise.reject(createWorkerClientError({
                code: 'invalid_request',
                message: 'method is not supported'
            }));
        }
        if (payload === null || typeof payload !== 'object' || Object.getPrototypeOf(payload) !== Object.prototype) {
            return Promise.reject(createWorkerClientError({
                code: 'invalid_request',
                message: 'payload must be an object'
            }));
        }

        const requestId = createRequestId();
        diagnostics.requestId = requestId;
        diagnostics.clientPostedAt = nowMs();
        return new Promise((resolve, reject) => {
            const slowTimer = setTimeout(() => this._recordSlowOperation(requestId), SLOW_WORKER_OPERATION_MS);
            let settleRaw;
            const rawSettlement = new Promise((settle) => { settleRaw = settle; });
            const pending = {
                resolve, reject, slowTimer, diagnostics, worker: this._worker, method, requestId,
                rawSettlement, settleRaw, possiblyMutating: !READ_ONLY_WORKER_METHODS.has(method)
            };
            this._pending.set(requestId, pending);
            this._posted.set(requestId, pending);
            this._diagnostics.postedCount += 1;
            this._diagnostics.pendingRequestHighWatermark = Math.max(
                this._diagnostics.pendingRequestHighWatermark,
                this._pending.size
            );
            try {
                this._worker.postMessage({ requestId, method, payload, clientDiagnostics: {
                    clientEnqueuedAt: diagnostics.clientEnqueuedAt,
                    clientPostedAt: diagnostics.clientPostedAt,
                    clientQueueDepthAtEnqueue: diagnostics.clientQueueDepthAtEnqueue,
                    roomId: diagnostics.roomId,
                    operationClass: diagnostics.operationClass
                } });
            } catch (error) {
                clearTimeout(slowTimer);
                this._pending.delete(requestId);
                pending.reject(error);
                this._settleRaw(pending, { error });
            }
        });
    }

    _settleRaw(pending, result) {
        if (!this._posted.delete(pending.requestId)) {
            return;
        }
        pending.rawResult = Object.freeze(result);
        if (result.error && !result.crashed) {
            this._closeFailures.push(result.error);
        }
        pending.settleRaw(pending.rawResult);
    }

    _terminate(outcome) {
        if (this._terminated) {
            return;
        }
        this._terminated = true;
        this._terminationOutcome = outcome;
        this._worker.onmessage = null;
        this._worker.onerror = null;
        this._worker.onmessageerror = null;
        this._worker.terminate();
    }

    _crash(reason, culpritRequestId) {
        if (this._terminated) return;
        const posted = [...this._posted.values()];
        this._closed = true;
        this._terminate('crashed');
        this._diagnostics.crash = Object.freeze({ reason, postedCount: posted.length, queuedCount: this._queuedOperationCount });
        const culprits = (culpritRequestId === null ? posted : posted.filter((entry) => entry.requestId === culpritRequestId))
            .map((entry) => Object.freeze({ method: entry.method, roomId: entry.diagnostics.roomId ?? null }));
        const notice = createWorkerCrashedError(posted[0]?.diagnostics ?? null, 'unknown', reason);
        notice.culprits = Object.freeze(culprits);
        this._rejectQueuedOperations((diagnostics) => createWorkerCrashedError(diagnostics, 'not-started', reason));
        for (const entry of posted) {
            this._pending.delete(entry.requestId);
            clearTimeout(entry.slowTimer);
            const error = createWorkerCrashedError(entry.diagnostics, 'unknown', reason);
            this._recordOperationDiagnostics({ ...entry.diagnostics, clientResolvedAt: nowMs(), errorCode: error.code });
            entry.reject(error);
            this._settleRaw(entry, { crashed: true, error });
        }
        this._onCrash?.(notice);
    }

    _recordSlowOperation(requestId) {
        const pending = this._posted.get(requestId);
        if (!pending) return;
        this._diagnostics.slowOperationCount += 1;
        this._diagnostics.lastSlowOperation = Object.freeze({ requestId, method: pending.method, roomId: pending.diagnostics.roomId,
            operationClass: pending.diagnostics.operationClass, thresholdMs: SLOW_WORKER_OPERATION_MS });
    }

    _terminateIfOnlyReadsPosted() {
        const posted = [...this._posted.values()];
        if (posted.length === 0 || posted.some((entry) => entry.possiblyMutating)) return;
        this._terminate('settled');
        for (const entry of posted) {
            this._pending.delete(entry.requestId);
            clearTimeout(entry.slowTimer);
            entry.reject(this._closedError(entry.diagnostics, 'unknown'));
            this._settleRaw(entry, { cancelled: true });
        }
    }

    _closedError(diagnostics, outcome) {
        return this._retirementLoss === null
            ? createWorkerClientError({ code: 'e2ee_worker_closed', message: 'E2EE worker is closed' })
            : createWorkerUnavailableError(diagnostics, outcome, this._retirementLoss);
    }

    retireAfterWorkerLoss(loss) {
        if (!isWorkerLossError(loss)) throw new Error('retireAfterWorkerLoss requires a worker-loss error');
        if (this._retirementLoss === null) this._retirementLoss = loss;
        const closing = this.close();
        this._terminateIfOnlyReadsPosted();
        return closing;
    }

    close() {
        if (this._closePromise) {
            return this._closePromise;
        }
        this._closed = true;
        this._rejectQueuedOperations((diagnostics) => this._closedError(diagnostics, 'not-started'));
        const obligations = [...this._posted.values()].map((entry) => entry.rawSettlement);
        this._closePromise = Promise.all(obligations).then(() => {
            this._terminate(this._terminationOutcome);
            return Object.freeze({
                outcome: this._terminationOutcome,
                failures: Object.freeze([...this._closeFailures])
            });
        });
        this._terminateIfOnlyReadsPosted();
        return this._closePromise;
    }

    _handleWorkerMessage(message) {
        if (!this._terminated && message?.type === 'worker-crashed') {
            if (Object.keys(message).sort().join(',') !== 'reason,requestId,type' || message.reason !== 'wasm-trap'
                || typeof message.requestId !== 'string') throw new Error('Invalid E2EE worker crash notice');
            this._crash('wasm-trap', message.requestId);
            return;
        }
        if (!this._terminated && message?.type === 'encrypted-records-set-aside') {
            if (Object.keys(message).sort().join(',') !== 'count,type' || !Number.isSafeInteger(message.count) || message.count < 0) throw new Error('Invalid encrypted record archive count');
            this._onSetAsideCount?.(message.count);
            return;
        }
        if (this._terminated || !message || typeof message !== 'object' || typeof message.requestId !== 'string') {
            return;
        }
        const pending = this._posted.get(message.requestId);
        if (!pending) {
            return;
        }
        this._pending.delete(message.requestId);
        clearTimeout(pending.slowTimer);
        pending.diagnostics.clientResolvedAt = nowMs();

        if (message.ok === true) {
            this._diagnostics.resolvedCount += 1;
            this._recordOperationDiagnostics({
                ...pending.diagnostics,
                workerDiagnostics: message.diagnostics || null,
                errorCode: null
            });
            pending.resolve(message.result);
            this._onReplySucceeded?.(Object.freeze({ method: pending.method, roomId: pending.diagnostics.roomId ?? null }));
            this._settleRaw(pending, { result: message.result });
            if (this._closed) this._terminateIfOnlyReadsPosted();
            return;
        }

        this._diagnostics.rejectedCount += 1;
        this._recordOperationDiagnostics({
            ...pending.diagnostics,
            workerDiagnostics: message.diagnostics || null,
            errorCode: sanitizeWorkerError(message.error).code
        });
        const error = createWorkerClientError(message.error);
        pending.reject(error);
        this._settleRaw(pending, { error });
        if (this._closed) this._terminateIfOnlyReadsPosted();
    }

    _recordOperationDiagnostics(operation) {
        const workerDiagnostics = operation.workerDiagnostics || {};
        const storage = workerDiagnostics.storage || {};
        const memory = workerDiagnostics.memory || {};
        const clientQueueWaitMs = roundMs(operation.clientPostedAt - operation.clientEnqueuedAt);
        const totalMs = roundMs(operation.clientResolvedAt - operation.clientEnqueuedAt);
        const workerQueueWaitMs = roundMs(workerDiagnostics.workerQueueWaitMs);
        const workerExecuteMs = roundMs(workerDiagnostics.workerExecuteMs);
        const summary = Object.freeze({
            requestId: operation.requestId,
            method: operation.method,
            roomId: operation.roomId,
            operationClass: operation.operationClass,
            clientQueueDepthAtEnqueue: operation.clientQueueDepthAtEnqueue,
            workerQueueDepthAtReceive: workerDiagnostics.workerQueueDepthAtReceive ?? null,
            clientQueueWaitMs,
            workerQueueWaitMs,
            workerExecuteMs,
            totalMs,
            errorCode: operation.errorCode,
            storage: Object.freeze({
                reads: Number(storage.reads || 0),
                writes: Number(storage.writes || 0),
                profileReads: Number(storage.profileReads || 0),
                profileWrites: Number(storage.profileWrites || 0),
                encryptedRecordReads: Number(storage.encryptedRecordReads || 0),
                encryptedRecordWrites: Number(storage.encryptedRecordWrites || 0),
                deferredAccesses: Number(storage.deferredAccesses || 0)
            }),
            memory: Object.freeze({
                activeProfileChanged: memory.activeProfileChanged === true,
                recoveryKeyHandleCountChanged: memory.recoveryKeyHandleCountChanged === true,
                mutationDetected: memory.mutationDetected === true
            })
        });
        this._diagnostics.lastOperation = summary;
        pushCapped(this._diagnostics.recentOperations, summary, MAX_DIAGNOSTIC_RECENT_OPERATIONS);
        this._recordBucket(this._diagnostics.byMethod, summary.method, summary);
        this._recordBucket(this._diagnostics.byClass, summary.operationClass, summary);
        if (summary.method === 'decryptApplicationEvents') {
            const verdict = this._diagnostics.decryptMutationVerdict;
            verdict.observedCount += 1;
            verdict.storageWriteCount += summary.storage.writes;
            verdict.memoryMutationCount += summary.memory.mutationDetected ? 1 : 0;
            verdict.deferredStorageAccessCount += summary.storage.deferredAccesses;
            verdict.verdict = verdict.storageWriteCount > 0 ||
                verdict.memoryMutationCount > 0 ||
                verdict.deferredStorageAccessCount > 0
                ? 'mutating'
                : 'no_mutation_observed';
        }
    }

    _recordBucket(map, key, summary) {
        const bucketKey = String(key || 'unknown');
        let bucket = map.get(bucketKey);
        if (!bucket) {
            bucket = createEmptyMetricBucket();
            map.set(bucketKey, bucket);
        }
        bucket.count += 1;
        if (summary.errorCode) {
            bucket.errorCount += 1;
            bucket.lastErrorCode = summary.errorCode;
        }
        pushCapped(bucket.clientQueueWaitSamples, summary.clientQueueWaitMs, MAX_DIAGNOSTIC_OPERATION_SAMPLES);
        pushCapped(bucket.workerQueueWaitSamples, summary.workerQueueWaitMs, MAX_DIAGNOSTIC_OPERATION_SAMPLES);
        pushCapped(bucket.workerExecuteSamples, summary.workerExecuteMs, MAX_DIAGNOSTIC_OPERATION_SAMPLES);
        pushCapped(bucket.totalSamples, summary.totalMs, MAX_DIAGNOSTIC_OPERATION_SAMPLES);
        bucket.storageReadCount += summary.storage.reads;
        bucket.storageWriteCount += summary.storage.writes;
        bucket.profileReadCount += summary.storage.profileReads;
        bucket.profileWriteCount += summary.storage.profileWrites;
        bucket.encryptedRecordReadCount += summary.storage.encryptedRecordReads;
        bucket.encryptedRecordWriteCount += summary.storage.encryptedRecordWrites;
        bucket.deferredStorageAccessCount += summary.storage.deferredAccesses;
        bucket.memoryMutationCount += summary.memory.mutationDetected ? 1 : 0;
    }

    getDiagnostics() {
        return Object.freeze({
            source: this._diagnostics.source,
            createdAt: this._diagnostics.createdAt,
            closed: this._closed,
            postedCount: this._diagnostics.postedCount,
            resolvedCount: this._diagnostics.resolvedCount,
            rejectedCount: this._diagnostics.rejectedCount,
            slowOperationCount: this._diagnostics.slowOperationCount,
            lastSlowOperation: this._diagnostics.lastSlowOperation,
            pendingCount: this._pending.size,
            rawPendingCount: this._posted.size,
            queuedOperationCount: this._queuedOperationCount,
            clientQueueDepthHighWatermark: this._diagnostics.clientQueueDepthHighWatermark,
            pendingRequestHighWatermark: this._diagnostics.pendingRequestHighWatermark,
            lastOperation: this._diagnostics.lastOperation,
            recentOperations: Object.freeze([...this._diagnostics.recentOperations]),
            byMethod: Object.freeze(Object.fromEntries(
                [...this._diagnostics.byMethod.entries()].map(([key, bucket]) => [key, summarizeBucket(bucket)])
            )),
            byClass: Object.freeze(Object.fromEntries(
                [...this._diagnostics.byClass.entries()].map(([key, bucket]) => [key, summarizeBucket(bucket)])
            )),
            decryptMutationVerdict: Object.freeze({ ...this._diagnostics.decryptMutationVerdict }),
            crash: this._diagnostics.crash
        });
    }



}

for (const method of WORKER_METHODS) {
    E2eeMlsWorkerClient.prototype[method] = function invokeWorkerMethod(payload, options = {}) {
        return this.request(method, payload, options);
    };
}

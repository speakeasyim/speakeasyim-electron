import { createTrustedRootPinStaleOutcome } from './mlsGroup/errors.js';
import {
    E2eeMlsWorkerClient,
    WORKER_METHODS,
    GLOBAL_EXCLUSIVE_MUTATING_METHODS,
    classifyOperation,
    E2EE_WORKER_CRASHED_CODE,
    E2EE_WORKER_UNAVAILABLE_CODE,
    WORKER_LOSS_MESSAGE,
    inferRoomId
} from './E2eeMlsWorkerClient.js';
import { isReportedWorkerLossError, markReportedWorkerLoss } from '../client-v2/shared/preconditionErrorCodes.js';

const BACKGROUND_RECOVERY_METHODS = new Set([
    'hasRecoveryKey',
    'readRecoveryAttempt',
    'transitionRecoveryAttempt',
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
    'compactRecoveryBackup'
]);
const NON_PROFILE_MEMORY_MUTATING_METHODS = new Set([
    'writeEncryptedConversationCacheRecords',
    'assertDeviceStored',
    ...BACKGROUND_RECOVERY_METHODS,
    'prepareRecoveryUserKey',
    'generateUserRootIdentity',
    'createRootDelegationCertificate',
    'createRootDelegationCertificateWithStoredRoot',
    'sealRootEscrowWithStoredRoot',
    'createRootEscrowEnrollment',
    'createRootEscrowEnrollmentWithStoredRoot',
    'verifyRootEscrowEnrollment',
    'canonicalizeRootEscrowEnvelope',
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
    'openRootEscrow',
    'getDeviceRootKeyStatus',
    'getPinnedUserRoot',
    'getOwnRoomAdmissionAuthorizationSignerCertificateChain'
]);
const PROFILE_MEMORY_MUTATING_METHODS = new Set(
    [...GLOBAL_EXCLUSIVE_MUTATING_METHODS].filter(
        (method) => !NON_PROFILE_MEMORY_MUTATING_METHODS.has(method)
    )
);

const ROOMLESS_ROOM_SERIAL_BACKGROUND_METHODS = new Set([
    'observeRoomConversationMlsGroup'
]);

const POOL_CANCELLATIONS = new WeakMap();

export function isOwnedWorkerPoolCancellation(pool, error) {
    return POOL_CANCELLATIONS.has(pool) && POOL_CANCELLATIONS.get(pool) === error;
}

function createPoolError(code, message, cause) {
    const error = new Error(message, { cause });
    error.code = code;
    return error;
}

const MAX_WORKER_CRASH_RESTARTS = 3;

function culpritKey({ method, roomId }) {
    return `${method}\u0000${roomId ?? ''}`;
}

const SUMMED_BUCKET_FIELDS = Object.freeze([
    'count',
    'errorCount',
    'storageReadCount',
    'storageWriteCount',
    'profileReadCount',
    'profileWriteCount',
    'encryptedRecordReadCount',
    'encryptedRecordWriteCount',
    'deferredStorageAccessCount',
    'memoryMutationCount'
]);

const WORKER_DIAGNOSTIC_IDS = new WeakMap();
let nextWorkerDiagnosticId = 1;

function workerDiagnosticId(client) {
    if (!WORKER_DIAGNOSTIC_IDS.has(client)) {
        WORKER_DIAGNOSTIC_IDS.set(client, nextWorkerDiagnosticId);
        nextWorkerDiagnosticId += 1;
    }
    return WORKER_DIAGNOSTIC_IDS.get(client);
}

function mergeBucketSummaries(left, right) {
    if (!left) {
        return right;
    }
    if (!right) {
        return left;
    }
    // Percentile fields cannot be recombined from summaries; keep the busier
    // side's latency picture and sum every counter.
    const merged = { ...(right.count > left.count ? right : left) };
    for (const field of SUMMED_BUCKET_FIELDS) {
        merged[field] = (left[field] || 0) + (right[field] || 0);
    }
    merged.lastErrorCode = right.lastErrorCode ?? left.lastErrorCode ?? null;
    return Object.freeze(merged);
}

function mergeBucketMaps(left, right) {
    const merged = {};
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
        merged[key] = mergeBucketSummaries(left[key], right[key]);
    }
    return Object.freeze(merged);
}

function mergeLastOperation(left, right) {
    if (!left) {
        return right;
    }
    if (!right) {
        return left;
    }
    return (right.clientResolvedAt || 0) >= (left.clientResolvedAt || 0) ? right : left;
}

function mergeDecryptMutationVerdicts(left, right) {
    const observedCount = left.observedCount + right.observedCount;
    const storageWriteCount = left.storageWriteCount + right.storageWriteCount;
    const memoryMutationCount = left.memoryMutationCount + right.memoryMutationCount;
    const deferredStorageAccessCount = left.deferredStorageAccessCount + right.deferredStorageAccessCount;
    return Object.freeze({
        observedCount,
        storageWriteCount,
        memoryMutationCount,
        deferredStorageAccessCount,
        verdict: observedCount === 0
            ? 'not_observed'
            : (storageWriteCount > 0 || memoryMutationCount > 0 || deferredStorageAccessCount > 0
                ? 'mutating'
                : 'no_mutation_observed')
    });
}

export class E2eeMlsWorkerPool {
    constructor(options = {}) {
        if (options.createWorkerClient !== undefined && typeof options.createWorkerClient !== 'function') {
            throw new Error('[E2eeMlsWorkerPool] createWorkerClient must be a function');
        }
        for (const name of ['onWorkerCrashed', 'onWorkerUnavailable']) {
            if (options[name] !== undefined && typeof options[name] !== 'function') {
                throw new Error(`[E2eeMlsWorkerPool] ${name} must be a function`);
            }
        }
        this._onWorkerCrashed = options.onWorkerCrashed;
        this._onWorkerUnavailable = options.onWorkerUnavailable;
        this._lostClients = new WeakSet();
        const createClient = options.createWorkerClient
            ?? ((clientOptions) => new E2eeMlsWorkerClient({ ...(options.workerClientOptions || {}), ...clientOptions }));
        this._createWorkerClient = () => {
            let client = null;
            client = createClient({ onCrash: (error) => this._handleClientCrash(client, error),
                onReplySucceeded: (call) => this._recordCallSuccess(call) });
            return client;
        };
        this._consecutiveCrashRestarts = 0;
        this._crashCulprits = new Set();
        this._background = this._createWorkerClient();
        this._backgroundRespawnPromise = Promise.resolve();
        this._backgroundNeedsRespawn = false;
        this._tierOperations = new Map();
        this._clientRespawns = new WeakMap();
        this._interactive = null;
        this._interactiveSpawnCandidates = new Set();
        // 'none' -> 'spawning' -> 'ready' (or 'failed'); profile mutations
        // cycle ready -> spawning -> ready. Claimed-room dispatches park on
        // the spawn promise while spawning and fail loudly on 'failed'.
        this._interactiveState = 'none';
        this._interactiveSpawnPromise = Promise.resolve();
        this._interactiveUnavailableReason = 'not-spawned';
        this._interactiveSpawnGeneration = 0;
        this._interactiveReadyGeneration = null;
        this._initializeProfileStoragePayload = null;
        this._initializeProfileStorageOptions = null;
        this._claimedRoomIds = new Set();
        this._backgroundMutatedRoomIds = new Set();
        this._outstandingInteractiveOps = new Set();
        this._cancellationError = createPoolError('e2ee_worker_closed', 'E2EE worker pool is closed');
        POOL_CANCELLATIONS.set(this, this._cancellationError);
        this._releaseActiveMutationRespawn = null;
        this._profileMutationChain = Promise.resolve();
        this._closed = false;
        this._clientCloseObligations = new Map();
        this._closePromise = null;
        this._poolDiagnostics = {
            claimCount: 0,
            claimRejectionCount: 0,
            lastClaimRejectionReason: null,
            interactiveSpawnCount: 0,
            interactiveSpawnFailureCount: 0,
            lastInteractiveSpawnReason: null,
            interactiveSpawnReasons: {},
            interactiveOpCount: 0,
            backgroundOpCount: 0,
            profileMutationRespawnCount: 0,
            interactiveParkCount: 0,
            interactiveParkWaitTotalMs: 0,
            interactiveParkWaitMaxMs: 0,
            workerCrashCount: 0,
            consecutiveCrashRestarts: 0,
            lastWorkerCrash: null,
            workerUnavailableCode: null,
            backgroundRespawnReasons: {}
        };
    }





    async _runTierOperation(client, tier, startOperation) {
        const operations = this._tierOperations.get(client) ?? new Set();
        this._tierOperations.set(client, operations);
        const operation = (async () => startOperation())();
        operations.add(operation);
        try {
            return await operation;
        } catch (error) {
            if (this._lostClients.has(client)) markReportedWorkerLoss(error);
            if (error?.code !== 'trusted_root_pin_conflict') throw error;
            operations.delete(operation);
            await this._respawnAfterPinConflict(client, tier);
            throw createTrustedRootPinStaleOutcome(error);
        } finally {
            operations.delete(operation);
        }
    }

    _respawnAfterPinConflict(client, tier) {
        if (tier === 'background') return this._respawnBackground(client, 'trusted-root-pin-conflict');
        const existing = this._clientRespawns.get(client);
        if (existing) return existing;
        const barrier = Promise.allSettled([...(this._tierOperations.get(client) ?? [])]);
        this._scheduleInteractiveSpawn('trusted-root-pin-conflict', barrier);
        const recovery = this._interactiveSpawnPromise.finally(() => this._clientRespawns.delete(client));
        this._clientRespawns.set(client, recovery);
        return recovery;
    }

    _respawnBackground(client, reason) {
        const existing = this._clientRespawns.get(client);
        if (existing) return existing;
        const barrier = Promise.allSettled([...(this._tierOperations.get(client) ?? [])]);
        this._backgroundNeedsRespawn = true;
        this._poolDiagnostics.backgroundRespawnReasons[reason] = (this._poolDiagnostics.backgroundRespawnReasons[reason] ?? 0) + 1;
        const recovery = this._backgroundRespawnPromise.then(async () => {
            await barrier;
            await this._closeClient(client);
            if (this._closed) throw this._cancellationError;
            const replacement = this._createWorkerClient();
            try {
                await this._initializeAdmittedProfileWorker(replacement,
                    { ...this._initializeProfileStoragePayload },
                    { ...this._initializeProfileStorageOptions }
                );
                if (this._closed) throw this._cancellationError;
                this._background = replacement;
                this._backgroundNeedsRespawn = false;
            } catch (error) {
                await this._closeClient(replacement);
                if (reason === 'worker-crashed' || error?.code === E2EE_WORKER_CRASHED_CODE) this._retireUnavailable(error);
                throw error;
            }
        }).finally(() => {
            this._clientRespawns.delete(client);
            this._backgroundRespawnPromise = Promise.resolve();
        });
        this._backgroundRespawnPromise = recovery;
        this._clientRespawns.set(client, recovery);
        return recovery;
    }

    async _runBackgroundOperation(startOperation) {
        for (;;) {
            try {
                if (this._backgroundNeedsRespawn) await this._respawnBackground(this._background, 'trusted-root-pin-conflict');
                else await this._backgroundRespawnPromise;
            } catch (error) {
                if (this._closed) throw this._cancellationError;
                throw error;
            }
            if (this._closed) throw this._cancellationError;
            if (!this._backgroundNeedsRespawn) break;
        }
        const client = this._background;
        return await this._runTierOperation(client, 'background', () => startOperation(client));
    }

    _handleClientCrash(client, error) {
        const tier = client === this._background ? 'background' : client === this._interactive ? 'interactive' : null;
        if (this._closed || tier === null) return;
        this._poolDiagnostics.workerCrashCount += 1;
        this._poolDiagnostics.lastWorkerCrash = Object.freeze({ tier, reason: error.reason, culpritCount: error.culprits.length });
        if (this._initializeProfileStoragePayload === null) {
            this._onWorkerCrashed?.(error);
            if (isReportedWorkerLossError(error)) this._lostClients.add(client);
            return;
        }
        this._consecutiveCrashRestarts += 1;
        this._crashCulprits = new Set(error.culprits.map(culpritKey));
        this._poolDiagnostics.consecutiveCrashRestarts = this._consecutiveCrashRestarts;
        if (this._consecutiveCrashRestarts > MAX_WORKER_CRASH_RESTARTS) { this._retireUnavailable(error); return; }
        if (tier === 'background') {
            this._respawnBackground(client, 'worker-crashed').catch((restartError) => this._retireUnavailable(restartError));
        } else {
            this._scheduleInteractiveSpawn('worker-crashed');
        }
        this._onWorkerCrashed?.(error);
        if (isReportedWorkerLossError(error)) this._lostClients.add(client);
    }

    _retireUnavailable(cause) {
        if (this._closed) return;
        const error = createPoolError(E2EE_WORKER_UNAVAILABLE_CODE, WORKER_LOSS_MESSAGE);
        error.cause = cause;
        this._closed = true;
        this._interactiveSpawnGeneration += 1;
        this._interactiveReadyGeneration = null;
        this._interactiveState = 'failed';
        this._interactiveUnavailableReason = 'worker-unavailable';
        this._poolDiagnostics.workerUnavailableCode = cause?.code ?? 'unknown';
        this._crashCulprits = new Set();
        const lostClients = [this._background, this._interactive, ...this._interactiveSpawnCandidates].filter(Boolean);
        for (const client of lostClients) this._retireLostClient(client, error);
        this._interactive = null;
        this._interactiveSpawnCandidates.clear();
        this._claimedRoomIds.clear();
        this._backgroundMutatedRoomIds.clear();
        this._retireParkedInteractiveOps(this._cancellationError);
        this._onWorkerUnavailable?.(error);
        if (isReportedWorkerLossError(error)) {
            markReportedWorkerLoss(this._cancellationError);
            for (const client of lostClients) this._lostClients.add(client);
        }
    }

    _recordCallSuccess({ method, roomId }) {
        if (method === 'initializeProfileStorage' || this._consecutiveCrashRestarts === 0) return;
        if (this._crashCulprits.size > 0 && !this._crashCulprits.has(culpritKey({ method, roomId }))) return;
        this._consecutiveCrashRestarts = 0;
        this._crashCulprits = new Set();
        this._poolDiagnostics.consecutiveCrashRestarts = 0;
    }

    async _dispatch(method, payload, options) {
        if (this._closed) {
            throw this._cancellationError;
        }
        if (method === 'initializeProfileStorage') {
            let result;
            try {
                result = await this._runBackgroundOperation((client) => this._initializeAdmittedProfileWorker(client, payload, options));
            } catch (error) {
                await this.close();
                throw error;
            }
            if (this._closed) throw this._cancellationError;
            this._initializeProfileStoragePayload = { ...payload };
            this._initializeProfileStorageOptions = { ...options };
            this._scheduleInteractiveSpawn('profile-storage-initialized');
            return result;
        }
        if (PROFILE_MEMORY_MUTATING_METHODS.has(method)) {
            return await this._runProfileMemoryMutation(method, payload, options);
        }
        if (BACKGROUND_RECOVERY_METHODS.has(method)) {
            this._poolDiagnostics.backgroundOpCount += 1;
            return await this._runBackgroundOperation((client) => client[method](payload, options));
        }
        const roomId = this._resolveRoomIdForRouting(method, payload, options);
        if (roomId !== null && this._claimedRoomIds.has(roomId)) {
            return await this._dispatchInteractive(method, payload, options);
        }
        if (roomId === null) {
            const operationClass = classifyOperation(method);
            const isRoomSerial = operationClass === 'room-serial-mutating'
                || operationClass === 'room-serial-decrypt-unclassified';
            if (isRoomSerial && !ROOMLESS_ROOM_SERIAL_BACKGROUND_METHODS.has(method)) {
                throw createPoolError(
                    'invalid_request',
                    `${method} requires a resolvable roomId (payload or options.roomId) for worker routing`
                );
            }
        } else if (classifyOperation(method) !== 'cache-only') {
            // The background worker's in-memory state for this room is now
            // ahead of any interactive snapshot: the room can never be
            // claimed this session.
            this._backgroundMutatedRoomIds.add(roomId);
        }
        this._poolDiagnostics.backgroundOpCount += 1;
        return await this._runBackgroundOperation((client) => client[method](payload, options));
    }

    _resolveRoomIdForRouting(method, payload, options) {
        const optionRoomId = typeof options.roomId === 'string' && options.roomId
            ? options.roomId
            : null;
        const inferredRoomId = inferRoomId(payload);
        if (method === 'decryptApplicationEvents' && Array.isArray(payload?.events) && payload.events.length > 0) {
            const first = payload.events[0];
            for (const event of payload.events) {
                if (
                    event?.deviceId !== first?.deviceId
                    || event?.roomId !== first?.roomId
                    || event?.mlsGroupId !== first?.mlsGroupId
                    || (optionRoomId !== null && event?.roomId !== optionRoomId)
                ) {
                    throw createPoolError(
                        'invalid_request',
                        'decryptApplicationEvents batches must share one deviceId, roomId, and mlsGroupId'
                    );
                }
            }
        }
        return optionRoomId || inferredRoomId;
    }

    _dispatchInteractive(method, payload, options) {
        const record = { phase: 'parked', rejectPark: null, promise: null };
        let resolveDispatch;
        let rejectDispatch;
        record.promise = new Promise((resolve, reject) => {
            resolveDispatch = resolve;
            rejectDispatch = reject;
        });
        this._outstandingInteractiveOps.add(record);
        this._runInteractiveDispatch(record, method, payload, options).then((result) => {
            this._outstandingInteractiveOps.delete(record);
            resolveDispatch(result);
        }, (error) => {
            this._outstandingInteractiveOps.delete(record);
            rejectDispatch(error);
        });
        return record.promise;
    }

    async _runInteractiveDispatch(record, method, payload, options) {
        // Claimed-room work parks while the latest interactive generation is
        // spawning. A dispatch proceeds only with one jointly-current
        // generation, ready state, and published client.
        let parkStartedAtMs = null;
        let client = null;
        for (;;) {
            if (this._closed) {
                throw this._cancellationError;
            }
            const generation = this._interactiveSpawnGeneration;
            const candidate = this._interactive;
            if (
                this._interactiveState === 'ready' &&
                candidate !== null &&
                this._interactiveReadyGeneration === generation
            ) {
                client = candidate;
                break;
            }
            if (this._interactiveState !== 'spawning') {
                throw createPoolError(
                    'e2ee_worker_error',
                    `interactive MLS worker is unavailable (${this._interactiveUnavailableReason || 'unknown'})`
                );
            }
            if (parkStartedAtMs === null) {
                parkStartedAtMs = Date.now();
            }
            const spawnPromise = this._interactiveSpawnPromise;
            try {
                await new Promise((resolve, reject) => {
                    record.rejectPark = reject;
                    spawnPromise.then(resolve, reject);
                });
            } finally {
                record.rejectPark = null;
            }
        }
        if (parkStartedAtMs !== null) {
            const parkWaitMs = Date.now() - parkStartedAtMs;
            this._poolDiagnostics.interactiveParkCount += 1;
            this._poolDiagnostics.interactiveParkWaitTotalMs += parkWaitMs;
            this._poolDiagnostics.interactiveParkWaitMaxMs = Math.max(
                this._poolDiagnostics.interactiveParkWaitMaxMs,
                parkWaitMs
            );
        }
        this._poolDiagnostics.interactiveOpCount += 1;
        record.phase = 'running';
        return await this._runTierOperation(client, 'interactive', () => client[method](payload, options));
    }

    _releaseMutationRespawn() {
        const release = this._releaseActiveMutationRespawn;
        this._releaseActiveMutationRespawn = null;
        release?.();
    }

    _retireParkedInteractiveOps(error) {
        for (const record of this._outstandingInteractiveOps) {
            record.rejectPark?.(error);
        }
        this._releaseMutationRespawn();
    }

    _runProfileMemoryMutation(method, payload, options) {
        const run = this._profileMutationChain.then(() => {}, () => {}).then(async () => {
            if (this._closed) {
                throw this._cancellationError;
            }
            if (this._interactiveState === 'ready' || this._interactiveState === 'spawning') {
                const mutationDone = new Promise((resolve) => {
                    this._releaseActiveMutationRespawn = resolve;
                });
                this._poolDiagnostics.profileMutationRespawnCount += 1;
                this._scheduleInteractiveSpawn(`profile-mutation:${method}`, mutationDone);
            }
            try {
                // Barrier: no interactive op may straddle a profile-level
                // mutation, so the interactive worker's storage flushes are
                // durable before the mutation runs on the background worker.
                await Promise.allSettled([...this._outstandingInteractiveOps]
                    .filter((record) => record.phase === 'running')
                    .map((record) => record.promise));
                const retiring = [this._interactive, ...this._interactiveSpawnCandidates].filter(Boolean);
                await Promise.all(retiring.map((client) => this._closeClient(client)));
                this._interactive = null;
                if (this._closed) {
                    throw this._cancellationError;
                }
                if (this._claimedRoomIds.size > 0) {
                    await this._reloadBackgroundProfileStorage();
                }
                this._poolDiagnostics.backgroundOpCount += 1;
                return await this._runBackgroundOperation((client) => client[method](payload, options));
            } finally {
                this._releaseMutationRespawn();
            }
        });
        this._profileMutationChain = run;
        run.then(() => {}, () => {});
        return run;
    }

    async _initializeAdmittedProfileWorker(client, payload, options) {
        if (this._closed) throw this._cancellationError;
        return await client.initializeProfileStorage(payload, options);
    }

    async _reloadBackgroundProfileStorage() {
        try {
            await this._runBackgroundOperation((client) => this._initializeAdmittedProfileWorker(client,
                { ...this._initializeProfileStoragePayload },
                { ...this._initializeProfileStorageOptions }
            ));
        } catch (error) {
            this._backgroundNeedsRespawn = true;
            await this._closeClient(this._background);
            throw error;
        }
    }

    _scheduleInteractiveSpawn(reason, waitFor = null) {
        if (this._closed || this._initializeProfileStoragePayload === null) {
            return;
        }
        const generation = this._interactiveSpawnGeneration + 1;
        this._interactiveSpawnGeneration = generation;
        this._interactiveReadyGeneration = null;
        const previousSpawn = this._interactiveSpawnPromise;
        const initializePayload = { ...this._initializeProfileStoragePayload };
        const initializeOptions = { ...this._initializeProfileStorageOptions };
        this._interactiveState = 'spawning';
        this._interactiveUnavailableReason = `spawning:${reason}`;
        this._poolDiagnostics.lastInteractiveSpawnReason = reason;
        this._poolDiagnostics.interactiveSpawnReasons[reason] =
            (this._poolDiagnostics.interactiveSpawnReasons[reason] || 0) + 1;
        const isCurrent = () => (
            !this._closed &&
            this._interactiveSpawnGeneration === generation
        );
        // Never rejects: only the current generation may publish a client,
        // state, or failure reason. Superseded candidates close locally.
        this._interactiveSpawnPromise = previousSpawn
            .then(() => (waitFor || Promise.resolve()))
            .then(async () => {
                if (!isCurrent()) {
                    return;
                }
                if (this._interactive) {
                    await this._closeClient(this._interactive);
                    this._interactive = null;
                }
                if (!isCurrent()) return;
                let client = null;
                try {
                    client = this._createWorkerClient();
                    this._interactiveSpawnCandidates.add(client);
                    await this._initializeAdmittedProfileWorker(client, initializePayload, initializeOptions);
                } catch (error) {
                    if (client) {
                        this._interactiveSpawnCandidates.delete(client);
                        await this._closeClient(client);
                    }
                    if (reason === 'worker-crashed' || error?.code === E2EE_WORKER_CRASHED_CODE) {
                        this._retireUnavailable(error);
                        return;
                    }
                    if (isCurrent()) {
                        this._poolDiagnostics.interactiveSpawnFailureCount += 1;
                        this._interactiveState = 'failed';
                        this._interactiveUnavailableReason =
                            `spawn-failed:${error?.code || 'unknown'}`;
                    }
                    return;
                }
                this._interactiveSpawnCandidates.delete(client);
                if (!isCurrent()) {
                    await this._closeClient(client);
                    return;
                }
                this._interactive = client;
                this._interactiveReadyGeneration = generation;
                this._interactiveState = 'ready';
                this._interactiveUnavailableReason = null;
                this._poolDiagnostics.interactiveSpawnCount += 1;
            });
    }

    claimRoomForInteractiveWorker(roomId) {
        const normalizedRoomId = typeof roomId === 'string' ? roomId : '';
        if (!normalizedRoomId) {
            throw createPoolError('invalid_request', 'claimRoomForInteractiveWorker requires roomId');
        }
        if (this._closed) {
            return this._rejectClaim('pool-closed');
        }
        if (this._claimedRoomIds.has(normalizedRoomId)) {
            return true;
        }
        if (
            this._interactiveState !== 'ready' ||
            this._interactive === null ||
            this._interactiveReadyGeneration !== this._interactiveSpawnGeneration
        ) {
            return this._rejectClaim(this._interactiveUnavailableReason || `interactive-${this._interactiveState}`);
        }
        if (this._backgroundMutatedRoomIds.has(normalizedRoomId)) {
            return this._rejectClaim('room-mutated-on-background-worker');
        }
        this._claimedRoomIds.add(normalizedRoomId);
        this._poolDiagnostics.claimCount += 1;
        return true;
    }

    _rejectClaim(reason) {
        this._poolDiagnostics.claimRejectionCount += 1;
        this._poolDiagnostics.lastClaimRejectionReason = reason;
        return false;
    }

    getRoomRoutingDiagnostics(roomId) {
        if (typeof roomId !== 'string' || !roomId) {
            throw createPoolError('invalid_request', 'getRoomRoutingDiagnostics requires roomId');
        }
        const interactiveReady = this._interactiveState === 'ready' && this._interactive !== null
            && this._interactiveReadyGeneration === this._interactiveSpawnGeneration;
        const tier = (client) => {
            const diagnostics = client.getDiagnostics();
            return Object.freeze({
                workerId: workerDiagnosticId(client),
                queuedOperationCount: diagnostics.queuedOperationCount,
                pendingCount: diagnostics.pendingCount,
                completedCount: diagnostics.resolvedCount + diagnostics.rejectedCount,
                roomOperations: Object.freeze(diagnostics.recentOperations.filter((operation) => operation.roomId === roomId)),
                roomlessRequestIds: Object.freeze(diagnostics.recentOperations
                    .filter((operation) => operation.roomId === null)
                    .map((operation) => operation.requestId))
            });
        };
        return Object.freeze({
            roomId,
            claimed: this._claimedRoomIds.has(roomId),
            backgroundMutated: this._backgroundMutatedRoomIds.has(roomId),
            interactiveState: this._interactiveState,
            interactiveReady,
            lastClaimRejectionReason: this._poolDiagnostics.lastClaimRejectionReason,
            background: tier(this._background),
            interactive: interactiveReady ? tier(this._interactive) : null
        });
    }

    runExclusive(task, options = {}) {
        // Exclusive tasks receive the background client's locked direct-send
        // facade (media/voice paths); voice rooms are never claimed.
        if (this._closed) {
            return Promise.reject(this._cancellationError);
        }
        return this._runBackgroundOperation((client) => client.runExclusive(this._classifyLockedTask(client, task), options));
    }

    runPriority(task) {
        if (this._closed) {
            return Promise.reject(this._cancellationError);
        }
        return this._runBackgroundOperation((client) => client.runPriority(this._classifyLockedTask(client, task)));
    }

    _classifyLockedTask(client, task) {
        if (typeof task !== 'function') return task;
        return locked => {
            const worker = Object.create(null);
            for (const method of WORKER_METHODS) worker[method] = payload => {
                const operation = locked[method](payload);
                operation.catch(error => {
                    if (this._lostClients.has(client)) markReportedWorkerLoss(error);
                });
                return operation;
            };
            return task(Object.freeze(worker));
        };
    }

        getDiagnostics() {
        const background = this._background.getDiagnostics();
        const interactive = (
            this._interactive &&
            this._interactiveState === 'ready' &&
            this._interactiveReadyGeneration === this._interactiveSpawnGeneration
        )
            ? this._interactive.getDiagnostics()
            : null;
        // Each recent operation carries which worker ran it so latency
        // investigations can attribute queue waits to the right worker.
        const tagWorker = (operations, workerLabel) => operations.map(
            (operation) => Object.freeze({ ...operation, worker: workerLabel })
        );
        const merged = interactive === null ? {
            ...background,
            recentOperations: Object.freeze(tagWorker(background.recentOperations, 'background'))
        } : {
            ...background,
            closed: this._closed,
            postedCount: background.postedCount + interactive.postedCount,
            resolvedCount: background.resolvedCount + interactive.resolvedCount,
            rejectedCount: background.rejectedCount + interactive.rejectedCount,
            slowOperationCount: background.slowOperationCount + interactive.slowOperationCount,
            pendingCount: background.pendingCount + interactive.pendingCount,
            queuedOperationCount: background.queuedOperationCount + interactive.queuedOperationCount,
            clientQueueDepthHighWatermark: Math.max(
                background.clientQueueDepthHighWatermark,
                interactive.clientQueueDepthHighWatermark
            ),
            pendingRequestHighWatermark: Math.max(
                background.pendingRequestHighWatermark,
                interactive.pendingRequestHighWatermark
            ),
            lastOperation: mergeLastOperation(background.lastOperation, interactive.lastOperation),
            recentOperations: Object.freeze(
                [
                    ...tagWorker(background.recentOperations, 'background'),
                    ...tagWorker(interactive.recentOperations, 'interactive')
                ].slice(-50)
            ),
            byMethod: mergeBucketMaps(background.byMethod, interactive.byMethod),
            byClass: mergeBucketMaps(background.byClass, interactive.byClass),
            decryptMutationVerdict: mergeDecryptMutationVerdicts(
                background.decryptMutationVerdict,
                interactive.decryptMutationVerdict
            )
        };
        return {
            ...merged,
            pool: {
                ...this._poolDiagnostics,
                claimedRoomCount: this._claimedRoomIds.size,
                backgroundMutatedRoomCount: this._backgroundMutatedRoomIds.size,
                interactiveState: this._interactiveState,
                interactiveReady: (
                    this._interactiveState === 'ready' &&
                    this._interactive !== null &&
                    this._interactiveReadyGeneration === this._interactiveSpawnGeneration
                ),
                interactiveUnavailableReason: this._interactiveUnavailableReason,
                interactiveSpawnGeneration: this._interactiveSpawnGeneration,
                interactiveReadyGeneration: this._interactiveReadyGeneration
            },
            interactiveWorkerDiagnostics: interactive
        };
    }

    _retireLostClient(client, loss) {
        const obligation = client.retireAfterWorkerLoss(loss);
        if (!this._clientCloseObligations.has(client)) this._clientCloseObligations.set(client, obligation);
        return this._clientCloseObligations.get(client);
    }

    _closeClient(client) {
        let obligation = this._clientCloseObligations.get(client);
        if (obligation) return obligation;
        obligation = client.close();
        this._clientCloseObligations.set(client, obligation);
        return obligation;
    }

    close() {
        if (this._closePromise) return this._closePromise;
        this._closed = true;
        this._interactiveSpawnGeneration += 1;
        this._interactiveReadyGeneration = null;
        this._closeClient(this._background);
        if (this._interactive) {
            this._closeClient(this._interactive);
            this._interactive = null;
        }
        for (const candidate of this._interactiveSpawnCandidates) {
            this._closeClient(candidate);
        }
        this._interactiveState = 'failed';
        this._interactiveUnavailableReason = this._poolDiagnostics.workerUnavailableCode !== null ? 'worker-unavailable' : 'pool-closed';
        this._claimedRoomIds.clear();
        this._backgroundMutatedRoomIds.clear();
        this._retireParkedInteractiveOps(this._cancellationError);
        this._closePromise = Promise.allSettled([
            ...[...this._outstandingInteractiveOps].map((record) => record.promise),
            this._profileMutationChain,
            this._backgroundRespawnPromise,
            this._interactiveSpawnPromise
        ]).then(async (settlements) => {
            const receipts = await Promise.all([...this._clientCloseObligations.values()]);
            const failures = settlements
                .filter((result) => result.status === 'rejected' && result.reason !== this._cancellationError)
                .map((result) => result.reason);
            return Object.freeze({
                outcome: receipts.some((receipt) => receipt.outcome === 'crashed') ? 'crashed' : 'settled',
                failures: Object.freeze([...new Set([
                    ...failures,
                    ...receipts.flatMap((receipt) => receipt.failures)
                ])])
            });
        });
        return this._closePromise;
    }
}

for (const method of WORKER_METHODS) {
    if (method === 'initializeProfileStorage') {
        continue;
    }
    E2eeMlsWorkerPool.prototype[method] = function (payload, options = {}) {
        return this._dispatch(method, payload, options);
    };
}
E2eeMlsWorkerPool.prototype.initializeProfileStorage = function (payload, options = {}) {
    return this._dispatch('initializeProfileStorage', payload, options);
};
